import { runTransaction } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import {
  ACCOUNT_MATCH_KIND,
  INTERNAL_LOCK_KIND,
  internalLockId,
  validateInternalReconciliationSelection,
  type InternalLedgerItem,
  type InternalMatchGroup,
  type InternalMatchMode,
} from "@/lib/internal-reconciliation";
import { audit, controlRef, writeControl, type Control } from "./controls";
import { applyLocalMirrorMutation } from "./sync-engine";

export interface RunInternalReconciliationParams {
  entityId: string;
  ownerId: string;
  accountId: string;
  accountLabel: string;
  debits: readonly InternalLedgerItem[];
  credits: readonly InternalLedgerItem[];
  usedLineIds: ReadonlySet<string>;
  closedUntil: string;
  mode?: InternalMatchMode;
}

export interface InternalReconciliationMutationResult {
  matchControl: Control;
  lockControls: Control[];
  patchedControls: Control[];
}

export interface UndoInternalReconciliationParams {
  entityId: string;
  ownerId: string;
  group: InternalMatchGroup;
  closedUntil: string;
}

function makeInternalMatchId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `imatch_${rand}`.slice(0, 64);
}

/**
 * Atomically reconciles opposite-side ledger lines (debits x credits) within the same ledger account.
 *
 * Guarantees:
 * - Writes ONLY to `controls` (`account_match`, `internal_lock`, `log`).
 * - NEVER creates, modifies, or reverses any journal entry or financial transaction (zero estorno).
 * - Checks all `ilock_<lineId>` docs and `controls/period` inside the same Firestore transaction
 *   to prevent duplicate matches or closed-period writes.
 * - Updates the local IndexedDB mirror immediately after commit; on failure, leaves mirror untouched.
 */
export async function runInternalAccountReconciliation(
  params: RunInternalReconciliationParams,
): Promise<InternalReconciliationMutationResult> {
  const {
    entityId,
    ownerId,
    accountId,
    accountLabel,
    debits,
    credits,
    usedLineIds,
    closedUntil,
    mode = "manual",
  } = params;

  assertOnlineForWrite("conciliar lançamentos na mesma conta");

  const check = validateInternalReconciliationSelection({
    accountId,
    debits,
    credits,
    usedLineIds,
    closedUntil,
  });
  if (!check.ok) {
    throw new Error(check.error ?? "Seleção inválida para conciliação interna.");
  }

  const debitIds = debits.map((d) => d.id);
  const creditIds = credits.map((c) => c.id);
  const allLineIds = [...debitIds, ...creditIds];

  if (allLineIds.length > 200) {
    throw new Error("Divida a conciliação interna em grupos de até 200 partidas.");
  }

  const matchId = makeInternalMatchId();
  const cleanAccountLabel = accountLabel.trim().slice(0, 500) || accountId;
  const matchData: Record<string, string> = {
    accountId,
    debits: debitIds.join(","),
    credits: creditIds.join(","),
    mode,
  };

  await runTransaction(db, async (t) => {
    const periodSnap = await t.get(controlRef(entityId, "period"));
    const serverClosedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    const effectiveClosed =
      serverClosedUntil && (!closedUntil || serverClosedUntil > closedUntil)
        ? serverClosedUntil
        : closedUntil;

    if (effectiveClosed) {
      const closedHit = [...debits, ...credits].find((item) => item.date <= effectiveClosed);
      if (closedHit) {
        throw new Error(
          `A partida de ${closedHit.date} pertence a período fechado (até ${effectiveClosed}).`,
        );
      }
    }

    const lockSnaps = await Promise.all(
      allLineIds.map((lineId) => t.get(controlRef(entityId, internalLockId(lineId)))),
    );

    for (const snap of lockSnaps) {
      const currentMatch = String(snap.get("data.match") ?? "").trim();
      if (currentMatch) {
        throw new Error(
          "Uma ou mais partidas selecionadas já estão conciliadas em outra sessão. Atualize a tela.",
        );
      }
    }

    for (const lineId of allLineIds) {
      writeControl(t, entityId, ownerId, {
        id: internalLockId(lineId),
        kind: INTERNAL_LOCK_KIND,
        name: "Vínculo interno",
        date: check.latestDate,
        amount: 0,
        data: { match: matchId, accountId },
      });
    }

    writeControl(t, entityId, ownerId, {
      id: matchId,
      kind: ACCOUNT_MATCH_KIND,
      name: cleanAccountLabel,
      date: check.latestDate,
      amount: check.debitTotalCents,
      data: matchData,
    });

    audit(t, entityId, ownerId, "Conciliação interna (mesma conta)", {
      grupo: matchId,
      conta: cleanAccountLabel,
      contaId: accountId,
      debitos: String(debitIds.length),
      creditos: String(creditIds.length),
      valorCentavos: String(check.debitTotalCents),
      modo: mode,
    });
  });

  const nowIso = new Date().toISOString();
  const matchControl: Control = {
    id: matchId,
    kind: ACCOUNT_MATCH_KIND,
    name: cleanAccountLabel,
    date: check.latestDate,
    amount: check.debitTotalCents,
    data: matchData,
    updated: nowIso,
  };
  const lockControls: Control[] = allLineIds.map((lineId) => ({
    id: internalLockId(lineId),
    kind: INTERNAL_LOCK_KIND,
    name: "Vínculo interno",
    date: check.latestDate,
    amount: 0,
    data: { match: matchId, accountId },
    updated: nowIso,
  }));
  const patchedControls: Control[] = [...lockControls, matchControl];

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [{ collection: "controls", records: patchedControls }],
  });

  return { matchControl, lockControls, patchedControls };
}

/**
 * Atomically undoes an active same-account internal reconciliation (`account_match`).
 *
 * Guarantees:
 * - Marks `data.undone = "1"` (preserving audit history) and releases every `ilock_<lineId>`.
 * - NEVER creates, alters, or reverses any journal entry (zero estorno).
 * - Updates the local IndexedDB mirror immediately after commit; on failure, leaves mirror untouched.
 */
export async function undoInternalAccountReconciliation(
  params: UndoInternalReconciliationParams,
): Promise<InternalReconciliationMutationResult> {
  const { entityId, ownerId, group, closedUntil } = params;

  assertOnlineForWrite("desfazer conciliação interna");

  if (group.undone) {
    throw new Error("Esta conciliação interna já foi desfeita.");
  }
  if (closedUntil && group.date <= closedUntil) {
    throw new Error(
      `Conciliação de ${group.date} pertence a período fechado (até ${closedUntil}).`,
    );
  }

  const allLineIds = [...new Set([...group.debitIds, ...group.creditIds])];
  if (allLineIds.length === 0) {
    throw new Error("Conciliação interna sem partidas vinculadas.");
  }

  const nowIso = new Date().toISOString();
  const nextData: Record<string, string> = {
    ...group.control.data,
    undone: "1",
    undoneAt: nowIso,
  };

  await runTransaction(db, async (t) => {
    const [periodSnap, matchSnap, ...lockSnaps] = await Promise.all([
      t.get(controlRef(entityId, "period")),
      t.get(controlRef(entityId, group.id)),
      ...allLineIds.map((lineId) => t.get(controlRef(entityId, internalLockId(lineId)))),
    ]);

    const serverClosedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    const effectiveClosed =
      serverClosedUntil && (!closedUntil || serverClosedUntil > closedUntil)
        ? serverClosedUntil
        : closedUntil;
    if (effectiveClosed && group.date <= effectiveClosed) {
      throw new Error(
        `Conciliação de ${group.date} pertence a período fechado (até ${effectiveClosed}).`,
      );
    }

    if (!matchSnap.exists()) {
      throw new Error("Conciliação interna não encontrada. Atualize a tela.");
    }
    if (String(matchSnap.get("data.undone") ?? "")) {
      throw new Error("Esta conciliação interna já foi desfeita em outra sessão.");
    }

    for (const snap of lockSnaps) {
      const currentMatch = String(snap.get("data.match") ?? "").trim();
      if (currentMatch !== group.id) {
        throw new Error(
          "Vínculo interno alterado em outra sessão. Atualize a tela antes de desfazer.",
        );
      }
    }

    for (const lineId of allLineIds) {
      writeControl(t, entityId, ownerId, {
        id: internalLockId(lineId),
        kind: INTERNAL_LOCK_KIND,
        name: "Vínculo interno",
        date: group.date,
        amount: 0,
        data: { match: "", accountId: group.accountId },
      });
    }

    writeControl(t, entityId, ownerId, {
      ...group.control,
      data: nextData,
    });

    audit(t, entityId, ownerId, "Desconciliação interna (mesma conta)", {
      grupo: group.id,
      conta: group.accountName,
      contaId: group.accountId,
      debitos: String(group.debitIds.length),
      creditos: String(group.creditIds.length),
      valorCentavos: String(group.amountCents),
    });
  });

  const matchControl: Control = {
    ...group.control,
    data: nextData,
    updated: nowIso,
  };
  const lockControls: Control[] = allLineIds.map((lineId) => ({
    id: internalLockId(lineId),
    kind: INTERNAL_LOCK_KIND,
    name: "Vínculo interno",
    date: group.date,
    amount: 0,
    data: { match: "", accountId: group.accountId },
    updated: nowIso,
  }));
  const patchedControls: Control[] = [...lockControls, matchControl];

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [{ collection: "controls", records: patchedControls }],
  });

  return { matchControl, lockControls, patchedControls };
}
