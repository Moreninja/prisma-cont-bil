import { doc, runTransaction, serverTimestamp, type Transaction } from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { audit, controlRef, type Control } from "@/integrations/firebase/controls";
import { safeApplyMonthlyAggregateDeltas } from "@/integrations/firebase/monthly-aggregates";
import { applyLocalMirrorMutation } from "@/integrations/firebase/sync-engine";
import { chunkArray } from "@/integrations/firebase/query-utils";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { JournalEntryEditSnapshot, SingleJournalEditPlan } from "@/lib/journal-batch-edit";
import { computePostedEditAggregateDeltas } from "@/lib/journal-batch-edit";
import { internalLockId } from "@/lib/internal-reconciliation";
import type { MonthlyAggregateDelta } from "@/lib/monthly-aggregates";

/** Keeps each Firestore transaction well under the 20-read security rule limit. */
export const BATCH_EDIT_CHUNK = 3;

export interface SingleJournalEditResult {
  entryId: string;
  changedFields: string[];
  beforeSnapshot: JournalEntryEditSnapshot;
  aggregateControls: Control[] | null;
}

export interface BatchJournalEditResult {
  batchId: string;
  updatedEntryIds: string[];
  failed: Array<{ entryId: string; reason: string }>;
  beforeSnapshots: JournalEntryEditSnapshot[];
  aggregateControls: Control[] | null;
}

function newLineDocId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `jel_${rand}`.slice(0, 64);
}

function toReais(c: number): number {
  return Number((c / 100).toFixed(2));
}

function mergeAggregateDeltas(deltas: readonly MonthlyAggregateDelta[]): MonthlyAggregateDelta[] {
  const map = new Map<string, MonthlyAggregateDelta>();
  for (const d of deltas) {
    const key = `${d.entryDate}|${d.accountId}|${d.origin}`;
    const cur = map.get(key) ?? { ...d, debitCents: 0, creditCents: 0 };
    cur.debitCents += d.debitCents;
    cur.creditCents += d.creditCents;
    map.set(key, cur);
  }
  return [...map.values()].filter((d) => d.debitCents !== 0 || d.creditCents !== 0);
}

async function applyPlanInsideTransaction(params: {
  t: Transaction;
  entityId: string;
  ownerId: string;
  plan: SingleJournalEditPlan;
  closedUntil: string;
}): Promise<{
  createdLineRecords: JournalEntryLineRecord[];
  updatedEntryRecord: JournalEntryRecord;
  updatedLineRecords: JournalEntryLineRecord[];
  deletedLineIds: string[];
}> {
  const { t, entityId, ownerId, plan, closedUntil } = params;
  if (plan.entryId.startsWith("ci_"))
    throw Error("Corrija a compra pela importação da fatura em Cartões.");
  const entryRef = doc(db, "entities", entityId, "journal_entries", plan.entryId);
  if (
    plan.entryId.length <= 125 &&
    (await t.get(controlRef(entityId, "cp_" + plan.entryId))).get("data.bill")
  )
    throw Error("Lançamento vinculado a uma fatura. Desvincule em Cartões antes de editar.");
  const entrySnap = await t.get(entryRef);
  if (!entrySnap.exists()) {
    throw new Error("Lançamento contábil não encontrado.");
  }

  const entryData = entrySnap.data() as Record<string, unknown>;
  const liveStatus = String(entryData["status"] ?? "");
  const liveOrigin = String(entryData["origin"] ?? "");
  const liveDate = String(entryData["entryDate"] ?? "");

  if (liveStatus === "reversed" || liveOrigin === "reversal") {
    throw new Error("Lançamento anulado (legado) não pode ser editado.");
  }
  if (liveOrigin === "transfer") {
    throw new Error("Lançamentos de transferência interna não podem ser editados diretamente.");
  }
  if (closedUntil && (liveDate <= closedUntil || plan.newEntryDate <= closedUntil)) {
    throw new Error(`Período fechado até ${closedUntil}. Edição bloqueada.`);
  }

  // Read all existing target lines + active reconciliation lock controls before any write
  const existingLineIds = [...plan.updatedLines.map((l) => l.lineId), ...plan.deletedLineIds];
  const lineRefs = existingLineIds.map((id) =>
    doc(db, "entities", entityId, "journal_entry_lines", id),
  );
  const bankLockRefs = existingLineIds.map((id) => controlRef(entityId, `lock_${id}`));
  const internalLockRefs = existingLineIds.map((id) => controlRef(entityId, internalLockId(id)));

  const [lineSnaps, bankLockSnaps, internalLockSnaps] = await Promise.all([
    Promise.all(lineRefs.map((ref) => t.get(ref))),
    Promise.all(bankLockRefs.map((ref) => t.get(ref))),
    Promise.all(internalLockRefs.map((ref) => t.get(ref))),
  ]);

  const liveLineMap = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < existingLineIds.length; i++) {
    const id = existingLineIds[i]!;
    const snap = lineSnaps[i]!;
    if (!snap.exists()) {
      throw new Error("Uma partida do lançamento foi removida em outra sessão. Atualize a página.");
    }
    const data = snap.data() as Record<string, unknown>;
    if (String(data["entryId"] ?? "") !== plan.entryId) {
      throw new Error("Partida não pertence ao lançamento informado.");
    }
    liveLineMap.set(id, data);

    const hasBankLock = Boolean(bankLockSnaps[i]?.exists() && bankLockSnaps[i]?.get("data.match"));
    const hasInternalLock = Boolean(
      internalLockSnaps[i]?.exists() && internalLockSnaps[i]?.get("data.match"),
    );

    if (liveStatus === "posted" && (hasBankLock || hasInternalLock)) {
      if (plan.newEntryDate !== liveDate) {
        throw new Error(
          hasBankLock
            ? "Lançamento conciliado com extrato bancário: desconcilie antes de alterar a data."
            : "Partida com conciliação interna D×C ativa: desconcilie antes de alterar a data.",
        );
      }
      if (plan.deletedLineIds.includes(id)) {
        throw new Error("Não é possível remover partida com conciliação ativa.");
      }
      const nextLine = plan.updatedLines.find((ul) => ul.lineId === id);
      const liveAcc = String(data["accountId"] ?? "");
      const liveDebitCents = Math.round(Number(data["debit"] ?? 0) * 100);
      const liveCreditCents = Math.round(Number(data["credit"] ?? 0) * 100);
      if (
        nextLine &&
        (nextLine.accountId !== liveAcc ||
          nextLine.debitCents !== liveDebitCents ||
          nextLine.creditCents !== liveCreditCents)
      ) {
        throw new Error(
          hasBankLock
            ? "Partida bancária conciliada está travada para conta e valor. Desconcilie antes."
            : "Partida conciliada internamente (D×C) está travada para conta e valor. Desconcilie antes.",
        );
      }
    }
  }

  const nowIso = new Date().toISOString();
  const tsToIso = (v: unknown): string => {
    if (!v) return nowIso;
    if (typeof v === "string") return v;
    if (typeof (v as { toDate?: () => Date }).toDate === "function") {
      return (v as { toDate: () => Date }).toDate().toISOString();
    }
    return nowIso;
  };

  // Write header update (strictly allowed keys per firestore.rules)
  const totalDebit = toReais(plan.newTotalDebitCents);
  const totalCredit = toReais(plan.newTotalCreditCents);
  t.update(entryRef, {
    entryDate: plan.newEntryDate,
    description: plan.newDescription,
    totalDebit,
    totalCredit,
    updatedAt: serverTimestamp(),
  });

  // Update existing lines in place (keeping debitCents/creditCents synced with debit/credit)
  const updatedLineRecords: JournalEntryLineRecord[] = [];
  for (const ul of plan.updatedLines) {
    const prev = liveLineMap.get(ul.lineId)!;
    const debit = toReais(ul.debitCents);
    const credit = toReais(ul.creditCents);
    const updatePayload: Record<string, unknown> = {
      lineNo: ul.lineNo,
      accountId: ul.accountId,
      debit,
      credit,
      memo: ul.memo,
      contactId: ul.contactId,
      currency: ul.currency,
      updatedAt: serverTimestamp(),
    };
    if (liveStatus === "posted" || "debitCents" in prev || "creditCents" in prev) {
      updatePayload["debitCents"] = ul.debitCents;
      updatePayload["creditCents"] = ul.creditCents;
    }
    t.update(doc(db, "entities", entityId, "journal_entry_lines", ul.lineId), updatePayload);
    updatedLineRecords.push({
      id: ul.lineId,
      entity_id: entityId,
      entry_id: plan.entryId,
      line_no: ul.lineNo,
      account_id: ul.accountId,
      debit,
      credit,
      memo: ul.memo,
      contact_id: ul.contactId,
      currency: ul.currency,
      created_at: tsToIso(prev["createdAt"]),
      updated_at: nowIso,
    });
  }

  // Create any newly added lines
  const createdLineRecords: JournalEntryLineRecord[] = [];
  for (const cl of plan.createdLines) {
    const newId = newLineDocId();
    const debit = toReais(cl.debitCents);
    const credit = toReais(cl.creditCents);
    t.set(doc(db, "entities", entityId, "journal_entry_lines", newId), {
      entityId,
      ownerId,
      entryId: plan.entryId,
      lineNo: cl.lineNo,
      accountId: cl.accountId,
      debitCents: cl.debitCents,
      debit,
      creditCents: cl.creditCents,
      credit,
      memo: cl.memo,
      contactId: cl.contactId,
      currency: cl.currency,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    createdLineRecords.push({
      id: newId,
      entity_id: entityId,
      entry_id: plan.entryId,
      line_no: cl.lineNo,
      account_id: cl.accountId,
      debit,
      credit,
      memo: cl.memo,
      contact_id: cl.contactId,
      currency: cl.currency,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  // Delete any removed lines
  for (const delId of plan.deletedLineIds) {
    t.delete(doc(db, "entities", entityId, "journal_entry_lines", delId));
  }

  const updatedEntryRecord: JournalEntryRecord = {
    id: plan.entryId,
    entity_id: entityId,
    entry_date: plan.newEntryDate,
    description: plan.newDescription,
    origin: liveOrigin as JournalEntryRecord["origin"],
    status: liveStatus as JournalEntryRecord["status"],
    total_debit: totalDebit,
    total_credit: totalCredit,
    idempotency_key: (entryData["idempotencyKey"] as string | null) ?? null,
    reversal_of: (entryData["reversalOf"] as string | null) ?? null,
    reversed_by: (entryData["reversedBy"] as string | null) ?? null,
    financial_transaction_id: (entryData["financialTransactionId"] as string | null) ?? null,
    created_at: tsToIso(entryData["createdAt"]),
    updated_at: nowIso,
  };

  return {
    createdLineRecords,
    updatedEntryRecord,
    updatedLineRecords,
    deletedLineIds: plan.deletedLineIds,
  };
}

/**
 * Atomically edits a single journal entry (draft OR posted under 5B) with zero reversals,
 * recording an audit log inside the transaction, applying monthly aggregate deltas,
 * and updating the local IndexedDB mirror immediately after commit.
 */
export async function executeSingleJournalEdit(
  entityId: string,
  ownerId: string,
  plan: SingleJournalEditPlan,
): Promise<SingleJournalEditResult> {
  assertOnlineForWrite("editar lançamento contábil");

  const periodRef = controlRef(entityId, "period");
  let committedEntry: JournalEntryRecord | null = null;
  let committedLines: JournalEntryLineRecord[] = [];
  let committedDeletes: string[] = [];

  try {
    await runTransaction(db, async (t) => {
      const periodSnap = await t.get(periodRef);
      const closedUntil = periodSnap.exists()
        ? String((periodSnap.data() as Record<string, unknown>)["date"] ?? "")
        : "";

      const res = await applyPlanInsideTransaction({
        t,
        entityId,
        ownerId,
        plan,
        closedUntil,
      });

      committedEntry = res.updatedEntryRecord;
      committedLines = [...res.updatedLineRecords, ...res.createdLineRecords];
      committedDeletes = res.deletedLineIds;

      audit(
        t,
        entityId,
        ownerId,
        plan.status === "posted"
          ? "Edição de lançamento contabilizado"
          : "Edição de rascunho de lançamento",
        {
          lancamento: plan.entryId,
          campos: plan.changedFields.join(", "),
          dataAnterior: plan.oldEntryDate,
          dataNova: plan.newEntryDate,
          valorAnterior: String(plan.beforeSnapshot.totalDebitCents),
          valorNovo: String(plan.newTotalDebitCents),
        },
      );
    });
  } catch (error) {
    if (error instanceof Error && !("code" in error)) {
      throw error;
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `entities/${entityId}/journal_entries/${plan.entryId}`,
    );
  }

  const aggregateControls =
    plan.aggregateDeltas.length > 0
      ? await safeApplyMonthlyAggregateDeltas(entityId, ownerId, plan.aggregateDeltas, 0)
      : null;

  if (committedEntry) {
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [
        { collection: "journal_entries", records: [committedEntry] },
        ...(committedLines.length > 0
          ? [{ collection: "journal_entry_lines" as const, records: committedLines }]
          : []),
      ],
      deletes:
        committedDeletes.length > 0
          ? [{ collection: "journal_entry_lines" as const, ids: committedDeletes }]
          : [],
    });
  }

  return {
    entryId: plan.entryId,
    changedFields: plan.changedFields,
    beforeSnapshot: plan.beforeSnapshot,
    aggregateControls,
  };
}

/**
 * Executes a multi-entry field-selective batch edit in atomic chunks (<= 3 entries per tx),
 * updating monthly aggregates and the local IndexedDB mirror, and writing an auditable batch log.
 * Zero reversals are ever created.
 */
export async function executeBatchJournalEdit(
  entityId: string,
  ownerId: string,
  plans: readonly SingleJournalEditPlan[],
  selectedFieldLabels: readonly string[],
): Promise<BatchJournalEditResult> {
  assertOnlineForWrite("editar lançamentos em lote");
  if (plans.length === 0) {
    throw new Error("Nenhum lançamento elegível para edição em lote.");
  }

  const batchId = `bedit_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const periodRef = controlRef(entityId, "period");

  const updatedEntryIds: string[] = [];
  const failed: Array<{ entryId: string; reason: string }> = [];
  const beforeSnapshots: JournalEntryEditSnapshot[] = [];
  const allMirrorEntries: JournalEntryRecord[] = [];
  const allMirrorLines: JournalEntryLineRecord[] = [];
  const allDeletedLineIds: string[] = [];
  const appliedDeltas: MonthlyAggregateDelta[] = [];

  const chunks = chunkArray(plans, BATCH_EDIT_CHUNK);

  for (const chunk of chunks) {
    try {
      await runTransaction(db, async (t) => {
        const periodSnap = await t.get(periodRef);
        const closedUntil = periodSnap.exists()
          ? String((periodSnap.data() as Record<string, unknown>)["date"] ?? "")
          : "";

        const chunkEntries: JournalEntryRecord[] = [];
        const chunkLines: JournalEntryLineRecord[] = [];
        const chunkDeleted: string[] = [];

        for (const plan of chunk) {
          const res = await applyPlanInsideTransaction({
            t,
            entityId,
            ownerId,
            plan,
            closedUntil,
          });
          chunkEntries.push(res.updatedEntryRecord);
          chunkLines.push(...res.updatedLineRecords, ...res.createdLineRecords);
          chunkDeleted.push(...res.deletedLineIds);
        }

        audit(t, entityId, ownerId, "Edição em lote de lançamentos", {
          lote: batchId,
          itens: String(chunk.length),
          campos: selectedFieldLabels.join(", "),
          lancamentos: chunk
            .map((p) => p.entryId)
            .join(",")
            .slice(0, 400),
        });

        // Commit chunk bookkeeping after transaction succeeds
        for (const plan of chunk) {
          updatedEntryIds.push(plan.entryId);
          beforeSnapshots.push(plan.beforeSnapshot);
          appliedDeltas.push(...plan.aggregateDeltas);
        }
        allMirrorEntries.push(...chunkEntries);
        allMirrorLines.push(...chunkLines);
        allDeletedLineIds.push(...chunkDeleted);
      });
    } catch (chunkErr) {
      // If a multi-entry chunk failed because of one conflicting entry, retry individually so valid entries aren't lost silently or report exact reasons
      for (const plan of chunk) {
        try {
          const singleRes = await executeSingleJournalEdit(entityId, ownerId, plan);
          updatedEntryIds.push(singleRes.entryId);
          beforeSnapshots.push(singleRes.beforeSnapshot);
        } catch (singleErr) {
          failed.push({
            entryId: plan.entryId,
            reason:
              singleErr instanceof Error
                ? singleErr.message
                : chunkErr instanceof Error
                  ? chunkErr.message
                  : "Erro ao atualizar lançamento.",
          });
        }
      }
    }
  }

  const mergedDeltas = mergeAggregateDeltas(appliedDeltas);
  const aggregateControls =
    mergedDeltas.length > 0
      ? await safeApplyMonthlyAggregateDeltas(entityId, ownerId, mergedDeltas, 0)
      : null;

  if (allMirrorEntries.length > 0 || allMirrorLines.length > 0 || allDeletedLineIds.length > 0) {
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [
        ...(allMirrorEntries.length > 0
          ? [{ collection: "journal_entries" as const, records: allMirrorEntries }]
          : []),
        ...(allMirrorLines.length > 0
          ? [{ collection: "journal_entry_lines" as const, records: allMirrorLines }]
          : []),
      ],
      deletes:
        allDeletedLineIds.length > 0
          ? [{ collection: "journal_entry_lines" as const, ids: allDeletedLineIds }]
          : [],
    });
  }

  return {
    batchId,
    updatedEntryIds,
    failed,
    beforeSnapshots,
    aggregateControls,
  };
}

/**
 * Restores a previously applied batch edit using its captured `beforeSnapshots` (zero reversals).
 */
export async function undoBatchJournalEdit(
  entityId: string,
  ownerId: string,
  batchId: string,
  beforeSnapshots: readonly JournalEntryEditSnapshot[],
  currentEntriesById: ReadonlyMap<string, JournalEntryRecord>,
  currentLinesByEntryId: ReadonlyMap<string, readonly JournalEntryLineRecord[]>,
): Promise<{ restoredCount: number; failed: Array<{ entryId: string; reason: string }> }> {
  assertOnlineForWrite("desfazer edição em lote");
  const restorePlans: SingleJournalEditPlan[] = [];
  const failed: Array<{ entryId: string; reason: string }> = [];

  for (const snap of beforeSnapshots) {
    const curEntry = currentEntriesById.get(snap.entryId);
    const curLines = currentLinesByEntryId.get(snap.entryId) ?? [];
    if (!curEntry) {
      failed.push({ entryId: snap.entryId, reason: "Lançamento não encontrado para restauração." });
      continue;
    }
    if (curEntry.status === "reversed") {
      failed.push({ entryId: snap.entryId, reason: "Lançamento anulado não pode ser restaurado." });
      continue;
    }

    const deltas =
      curEntry.status === "posted"
        ? computePostedEditAggregateDeltas({
            origin: curEntry.origin,
            oldDate: curEntry.entry_date,
            newDate: snap.entryDate,
            oldLines: curLines.map((l) => ({
              accountId: l.account_id,
              debitCents: Math.round(l.debit * 100),
              creditCents: Math.round(l.credit * 100),
            })),
            newLines: snap.lines.map((l) => ({
              accountId: l.accountId,
              debitCents: l.debitCents,
              creditCents: l.creditCents,
            })),
          })
        : [];

    restorePlans.push({
      entryId: snap.entryId,
      status: curEntry.status,
      origin: curEntry.origin,
      oldEntryDate: curEntry.entry_date,
      newEntryDate: snap.entryDate,
      oldDescription: curEntry.description,
      newDescription: snap.description,
      newTotalDebitCents: snap.totalDebitCents,
      newTotalCreditCents: snap.totalCreditCents,
      updatedLines: snap.lines.map((l) => ({
        lineId: l.id,
        lineNo: l.lineNo,
        accountId: l.accountId,
        debitCents: l.debitCents,
        creditCents: l.creditCents,
        memo: l.memo,
        contactId: l.contactId,
        currency: l.currency,
      })),
      createdLines: [],
      deletedLineIds: [],
      aggregateDeltas: deltas,
      beforeSnapshot: snap,
      changedFields: [`Desfazer lote ${batchId}`],
    });
  }

  if (restorePlans.length === 0) {
    return { restoredCount: 0, failed };
  }

  const res = await executeBatchJournalEdit(entityId, ownerId, restorePlans, [
    `Desfazer lote ${batchId}`,
  ]);
  return {
    restoredCount: res.updatedEntryIds.length,
    failed: [...failed, ...res.failed],
  };
}
