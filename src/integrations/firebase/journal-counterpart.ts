import { doc, runTransaction, serverTimestamp } from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { audit, controlRef, type Control } from "@/integrations/firebase/controls";
import { safeApplyMonthlyAggregateDeltas } from "@/integrations/firebase/monthly-aggregates";
import { applyLocalMirrorMutation } from "@/integrations/firebase/sync-engine";
import type { CounterpartUpdatePlan } from "@/lib/journal-counterpart";

export interface CounterpartUpdateResult {
  entryId: string;
  updatedLines: ReadonlyArray<{
    lineId: string;
    oldAccountId: string;
    newAccountId: string;
  }>;
  syncedFinancialCategory: {
    txnId: string;
    categoryId: string;
    categoryName: string;
  } | null;
  aggregateControls: Control[] | null;
}

/**
 * Atomically updates ONLY `accountId` (+ `updatedAt`) on the counterpart line(s) of a posted
 * non-transfer journal entry in an open period, optionally syncing `categoryId` on a simple
 * linked financial movement when a unique active category exists for the new account.
 *
 * Preserves the journal entry ID, amounts, dates, description, and locked bank/card line(s).
 * Updates monthly aggregates (`agg_YYYY-MM`) by exact delta immediately after commit.
 */
export async function updateJournalEntryCounterparts(
  entityId: string,
  ownerId: string,
  plan: CounterpartUpdatePlan,
  accountLabelsById?: ReadonlyMap<string, string>,
): Promise<CounterpartUpdateResult> {
  assertOnlineForWrite("editar contrapartida");
  if (plan.lineChanges.length === 0) {
    throw new Error("Nenhuma alteração de contrapartida para gravar.");
  }

  if (plan.entryId.startsWith("ci_"))
    throw Error("Corrija a compra pela importação da fatura em Cartões.");
  const entryRef = doc(db, "entities", entityId, "journal_entries", plan.entryId);
  const periodRef = controlRef(entityId, "period");
  let syncedFinancialCategory: CounterpartUpdateResult["syncedFinancialCategory"] = null;

  try {
    await runTransaction(db, async (t) => {
      // 1. Read period lock + parent journal entry + all target lines (+ optional financial txn)
      if (
        plan.entryId.length <= 125 &&
        (await t.get(controlRef(entityId, "cp_" + plan.entryId))).get("data.bill")
      )
        throw Error("Lançamento vinculado a uma fatura. Desvincule em Cartões antes de editar.");
      const [periodSnap, entrySnap] = await Promise.all([t.get(periodRef), t.get(entryRef)]);
      if (!entrySnap.exists()) {
        throw new Error("Lançamento contábil não encontrado.");
      }

      const entryData = entrySnap.data() as Record<string, unknown>;
      const status = String(entryData["status"] ?? "");
      const origin = String(entryData["origin"] ?? "");
      const entryDate = String(entryData["entryDate"] ?? "");

      if (status !== "posted") {
        throw new Error("Apenas lançamentos contabilizados podem ter a contrapartida editada.");
      }
      if (origin === "transfer") {
        throw new Error("Lançamentos de transferência não podem ser editados nesta opção.");
      }

      const closedUntil = periodSnap.exists()
        ? String((periodSnap.data() as Record<string, unknown>)["date"] ?? "")
        : "";
      if (closedUntil && entryDate <= closedUntil) {
        throw new Error(`Período fechado até ${closedUntil}. Edição bloqueada.`);
      }

      const lineRefs = plan.lineChanges.map((change) =>
        doc(db, "entities", entityId, "journal_entry_lines", change.lineId),
      );
      const lineSnaps = await Promise.all(lineRefs.map((ref) => t.get(ref)));

      let finRef: ReturnType<typeof doc> | null = null;
      let canSyncCategory = false;
      if (plan.financialCategorySync) {
        finRef = doc(
          db,
          "entities",
          entityId,
          "financial_transactions",
          plan.financialCategorySync.txnId,
        );
        const finSnap = await t.get(finRef);
        if (finSnap.exists()) {
          const finData = finSnap.data() as Record<string, unknown>;
          const finStatus = String(finData["accountingStatus"] ?? "");
          const isTransfer = Boolean(finData["isTransfer"]);
          const hasSplits = Boolean(finData["hasSplits"]);
          const txnDate = String(finData["txnDate"] ?? "");
          const compDate = String(finData["competenceDate"] ?? "");
          const datesOpen = !closedUntil || (txnDate > closedUntil && compDate > closedUntil);
          canSyncCategory = finStatus === "posted" && !isTransfer && !hasSplits && datesOpen;
        }
      }

      for (let i = 0; i < plan.lineChanges.length; i++) {
        const change = plan.lineChanges[i]!;
        const snap = lineSnaps[i]!;
        if (!snap.exists()) {
          throw new Error("Uma das partidas do lançamento não foi encontrada.");
        }
        const lineData = snap.data() as Record<string, unknown>;
        if (String(lineData["entryId"] ?? "") !== plan.entryId) {
          throw new Error("A partida selecionada não pertence a este lançamento.");
        }
        if (String(lineData["accountId"] ?? "") !== change.oldAccountId) {
          throw new Error(
            "Este lançamento foi alterado recentemente. Atualize a tela e tente novamente.",
          );
        }
      }

      // 2. Write ONLY `accountId` + `updatedAt` on each changed counterpart line
      for (let i = 0; i < plan.lineChanges.length; i++) {
        const change = plan.lineChanges[i]!;
        t.update(lineRefs[i]!, {
          accountId: change.newAccountId,
          updatedAt: serverTimestamp(),
        });
      }

      // 3. Optionally sync `categoryId` + `updatedAt` on simple linked financial movement
      if (canSyncCategory && finRef && plan.financialCategorySync) {
        t.update(finRef, {
          categoryId: plan.financialCategorySync.newCategoryId,
          updatedAt: serverTimestamp(),
        });
        syncedFinancialCategory = {
          txnId: plan.financialCategorySync.txnId,
          categoryId: plan.financialCategorySync.newCategoryId,
          categoryName: plan.financialCategorySync.categoryName,
        };
      }

      // 4. Audit log entry inside the same transaction
      const first = plan.lineChanges[0]!;
      const oldLabel = accountLabelsById?.get(first.oldAccountId) ?? first.oldAccountId;
      const newLabel = accountLabelsById?.get(first.newAccountId) ?? first.newAccountId;
      audit(t, entityId, ownerId, "Edição de contrapartida", {
        lancamento: plan.entryId,
        linhas: String(plan.lineChanges.length),
        de: oldLabel,
        para: newLabel,
        ...(syncedFinancialCategory ? { categoria: syncedFinancialCategory.categoryName } : {}),
      });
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

  // 5. Apply exact monthly aggregate deltas (0 entry count delta)
  const aggregateControls = await safeApplyMonthlyAggregateDeltas(
    entityId,
    ownerId,
    plan.aggregateDeltas,
    0,
  );

  // 6. Keep local IndexedDB mirror consistent immediately after commit
  const nowIso = new Date().toISOString();
  const patches: Array<{
    collection: "journal_entry_lines" | "financial_transactions";
    ids: readonly string[];
    patch: Record<string, unknown>;
  }> = plan.lineChanges.map((c) => ({
    collection: "journal_entry_lines" as const,
    ids: [c.lineId],
    patch: { account_id: c.newAccountId, updated_at: nowIso },
  }));
  const synced = syncedFinancialCategory as CounterpartUpdateResult["syncedFinancialCategory"];
  if (synced) {
    patches.push({
      collection: "financial_transactions",
      ids: [synced.txnId],
      patch: { category_id: synced.categoryId, updated_at: nowIso },
    });
  }
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    patches,
    touchedCollections: synced
      ? ["journal_entry_lines", "financial_transactions"]
      : ["journal_entry_lines"],
  });

  return {
    entryId: plan.entryId,
    updatedLines: plan.lineChanges.map((c) => ({
      lineId: c.lineId,
      oldAccountId: c.oldAccountId,
      newAccountId: c.newAccountId,
    })),
    syncedFinancialCategory,
    aggregateControls,
  };
}
