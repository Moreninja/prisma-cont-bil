import { doc, runTransaction, serverTimestamp, type Transaction } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import type { FinancialTransactionRecord, JournalEntryLineRecord } from "./accounting-db";
import { findLinkedFinancialForMatch, type AutoReconcileCachePatch } from "./auto-reconciliation";
import { audit, controlRef, writeControl, type Control } from "./controls";
import { applyLocalMirrorMutation } from "./sync-engine";

export interface ManualReconciliationParams {
  entityId: string;
  ownerId: string;
  matchControl: Control;
  undo?: boolean;
  ledgerAccountId: string;
  allFinancial: readonly FinancialTransactionRecord[];
  allLines: readonly JournalEntryLineRecord[];
}

export interface ManualReconciliationResult {
  matchControl: Control;
  updatedFinancialIds: string[];
  patch: AutoReconcileCachePatch;
}

function parseCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Executes a single manual bank reconciliation or unreconciliation atomically in Firestore,
 * then updates the scoped local IndexedDB mirror (+ `controls/sync_meta`) and returns the
 * exact React Query cache patch so the UI updates immediately without needing "Atualizar".
 *
 * If the Firestore transaction fails, nothing is mutated in the local mirror or cache.
 */
export async function runManualReconciliation(
  params: ManualReconciliationParams,
): Promise<ManualReconciliationResult> {
  const task = prepareManualReconciliation(params);
  return task.apply(await runTransaction(db, task.write));
}

// Allow a payment allocation to share the same commit, locks and audit trail.
export function prepareManualReconciliation(params: ManualReconciliationParams) {
  const {
    entityId,
    ownerId,
    matchControl,
    undo = false,
    ledgerAccountId,
    allFinancial,
    allLines,
  } = params;

  assertOnlineForWrite(undo ? "desconciliar movimento" : "conciliar seleção");

  const bankIds = parseCsvIds(matchControl.data["bank"]);
  const ledgerIds = parseCsvIds(matchControl.data["ledger"]);
  const ids = bankIds.concat(ledgerIds);

  if (ids.length === 0) {
    throw new Error("Conciliação sem itens vinculados.");
  }
  if (ids.length > 200) {
    throw new Error("Divida a conciliação em grupos de até 200 itens.");
  }

  const linked = findLinkedFinancialForMatch({
    bankIds,
    ledgerIds,
    ledgerAccountId,
    allFinancial,
    allLines,
  });

  const nextStatus: "pending" | "reconciled" = undo ? "pending" : "reconciled";
  const nextMatchData: Record<string, string> = undo
    ? { ...matchControl.data, undone: "1" }
    : { ...matchControl.data };

  const write = async (t: Transaction) => {
    const locks = await Promise.all(ids.map((id) => t.get(controlRef(entityId, `lock_${id}`))));
    const sources = await Promise.all(
      linked.map((f) => t.get(doc(db, "entities", entityId, "financial_transactions", f.id))),
    );

    locks.forEach((l) => {
      if ((l.get("data.match") ?? "") !== (undo ? matchControl.id : "")) {
        throw new Error("Conciliação alterada. Atualize a página.");
      }
      writeControl(t, entityId, ownerId, {
        id: l.id,
        kind: "lock",
        name: "Vínculo",
        date: matchControl.date,
        amount: 0,
        data: { match: undo ? "" : matchControl.id },
      });
    });

    const updatedFinIds: string[] = [];
    sources.forEach((s) => {
      if (!s.exists()) return;
      t.update(s.ref, {
        reconciliationStatus: nextStatus,
        updatedAt: serverTimestamp(),
      });
      updatedFinIds.push(s.id);
    });

    writeControl(t, entityId, ownerId, {
      ...matchControl,
      data: nextMatchData,
    });
    audit(t, entityId, ownerId, undo ? "Desconciliação" : "Conciliação", {
      grupo: matchControl.id,
    });

    return updatedFinIds;
  };

  const apply = async (updatedFinancialIds: string[]): Promise<ManualReconciliationResult> => {
    const nowIso = new Date().toISOString();
    const nextMatchControl: Control = {
      ...matchControl,
      data: nextMatchData,
      updated: nowIso,
    };
    const lockControls: Control[] = ids.map((id) => ({
      id: `lock_${id}`,
      kind: "lock",
      name: "Vínculo",
      date: matchControl.date,
      amount: 0,
      data: { match: undo ? "" : matchControl.id },
      updated: nowIso,
    }));
    const patchedControls: Control[] = [...lockControls, nextMatchControl];

    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [{ collection: "controls", records: patchedControls }],
      ...(updatedFinancialIds.length > 0
        ? {
            patches: [
              {
                collection: "financial_transactions",
                ids: updatedFinancialIds,
                patch: { reconciliation_status: nextStatus, updated_at: nowIso },
              },
            ],
          }
        : {}),
    });

    return {
      matchControl: nextMatchControl,
      updatedFinancialIds,
      patch: {
        controls: patchedControls,
        financialStatusUpdates: updatedFinancialIds.map((id) => ({
          id,
          reconciliation_status: nextStatus,
        })),
      },
    };
  };
  return { write, apply };
}
