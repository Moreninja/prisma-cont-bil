import { describe, expect, it } from "vitest";
import { evaluateAutoReconciliation, type AutoReconcileCandidate } from "@/lib/auto-reconciliation";
import {
  AUTO_RECONCILE_CHUNK,
  executeAutoReconciliation,
  executeAutoReconciliationBatchUndo,
  extractAutoReconcileBatches,
  type AutoReconcileChunkItem,
  type AutoReconciliationStore,
} from "@/integrations/firebase/auto-reconciliation";
import type { Control } from "@/integrations/firebase/controls";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
} from "@/integrations/firebase/accounting-db";

function makeFinTxn(
  id: string,
  overrides: Partial<FinancialTransactionRecord> = {},
): FinancialTransactionRecord {
  return {
    id,
    entity_id: "ent_1",
    bank_transaction_id: null,
    bank_account_id: "bank_1",
    txn_date: "2026-03-10",
    competence_date: "2026-03-10",
    description: "Movimentação",
    contact_id: null,
    category_id: null,
    reference: null,
    amount: 100,
    currency: "BRL",
    classification_status: "classified",
    accounting_status: "posted",
    reconciliation_status: "pending",
    is_transfer: false,
    transfer_pair_txn_id: null,
    journal_entry_id: null,
    has_splits: false,
    ignore_reason: null,
    notes: null,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function makeLine(id: string, entryId: string, accountId = "acc_bank"): JournalEntryLineRecord {
  return {
    id,
    entity_id: "ent_1",
    entry_id: entryId,
    line_no: 1,
    account_id: accountId,
    debit: 100,
    credit: 0,
    memo: null,
    contact_id: null,
    currency: "BRL",
    created_at: "",
    updated_at: "",
  };
}

function createInMemoryAutoReconcileStore(initial?: {
  controls?: Control[];
  financial?: FinancialTransactionRecord[];
}) {
  const controlsMap = new Map<string, Control>(
    (initial?.controls ?? []).map((c) => [c.id, { ...c, data: { ...c.data } }]),
  );
  const financialMap = new Map<string, FinancialTransactionRecord>(
    (initial?.financial ?? []).map((f) => [f.id, { ...f }]),
  );
  const audits: Array<{ title: string; details: Record<string, string> }> = [];
  const applyChunkSizes: number[] = [];
  const undoChunkSizes: number[] = [];

  const store: AutoReconciliationStore = {
    async loadControls() {
      return [...controlsMap.values()];
    },
    async applyMatchChunk(items: readonly AutoReconcileChunkItem[]) {
      expect(items.length).toBeLessThanOrEqual(AUTO_RECONCILE_CHUNK);
      applyChunkSizes.push(items.length);
      let matched = 0;
      let skipped = 0;
      for (const item of items) {
        const locked = item.lockIds.some((id) =>
          Boolean(controlsMap.get(`lock_${id}`)?.data["match"]),
        );
        if (locked) {
          skipped += 1;
          continue;
        }
        for (const id of item.lockIds) {
          controlsMap.set(`lock_${id}`, {
            id: `lock_${id}`,
            kind: "lock",
            name: "Vínculo",
            date: item.matchControl.date,
            amount: 0,
            data: { match: item.matchControl.id },
          });
        }
        controlsMap.set(item.matchControl.id, {
          ...item.matchControl,
          data: { ...item.matchControl.data },
          updated: new Date().toISOString(),
        });
        for (const fId of item.linkedFinancialIds) {
          const fin = financialMap.get(fId);
          if (fin) {
            financialMap.set(fId, { ...fin, reconciliation_status: "reconciled" });
          }
        }
        matched += 1;
      }
      return { matched, skipped };
    },
    async undoMatchChunk(items: readonly AutoReconcileChunkItem[]) {
      expect(items.length).toBeLessThanOrEqual(AUTO_RECONCILE_CHUNK);
      undoChunkSizes.push(items.length);
      let undone = 0;
      let revertedFinancial = 0;
      for (const item of items) {
        const existing = controlsMap.get(item.matchControl.id);
        if (!existing || existing.data["undone"] === "1") continue;
        for (const id of item.lockIds) {
          const lock = controlsMap.get(`lock_${id}`);
          if (lock && lock.data["match"] === item.matchControl.id) {
            controlsMap.set(`lock_${id}`, { ...lock, data: { match: "" } });
          }
        }
        controlsMap.set(item.matchControl.id, {
          ...existing,
          data: { ...existing.data, undone: "1" },
        });
        for (const fId of item.linkedFinancialIds) {
          const fin = financialMap.get(fId);
          if (fin && fin.reconciliation_status === "reconciled") {
            financialMap.set(fId, { ...fin, reconciliation_status: "pending" });
            revertedFinancial += 1;
          }
        }
        undone += 1;
      }
      return { undone, revertedFinancial };
    },
    async saveBatchSummaryAndAudit(batchControl, auditTitle, auditDetails) {
      controlsMap.set(batchControl.id, {
        ...batchControl,
        data: { ...batchControl.data },
        updated: new Date().toISOString(),
      });
      audits.push({ title: auditTitle, details: auditDetails });
    },
  };

  return { store, controlsMap, financialMap, audits, applyChunkSizes, undoChunkSizes };
}

describe("Automatic bank reconciliation — strict 1-to-1 matching rules", () => {
  it("matches exact date + signed value 1-to-1 only, leaves repeated same-day values pending, rejects opposite sign, and skips closed periods", () => {
    const statements: AutoReconcileCandidate[] = [
      // Exact 1-to-1 inflow (+150,00)
      { id: "st_1", date: "2026-03-10", valueCents: 15000, name: "PIX Recebido Cliente A" },
      // Exact 1-to-1 outflow (-89,90)
      { id: "st_2", date: "2026-03-11", valueCents: -8990, name: "Assinatura Software" },
      // Repeated value on same day (2 statements x 2 ledger = ambiguous -> MUST NOT match!)
      { id: "st_dup1", date: "2026-03-12", valueCents: -5000, name: "Uber 1" },
      { id: "st_dup2", date: "2026-03-12", valueCents: -5000, name: "Uber 2" },
      // 1 statement vs 2 ledger on same day (ambiguous -> MUST NOT match!)
      { id: "st_dup3", date: "2026-03-13", valueCents: -2500, name: "Café" },
      // Opposite sign on same day (+200 vs -200 -> MUST NOT match!)
      { id: "st_sign", date: "2026-03-14", valueCents: 20000, name: "Estorno entrada" },
      // Closed period item (2026-02-20 <= 2026-02-28 -> MUST NOT match!)
      { id: "st_closed", date: "2026-02-20", valueCents: 30000, name: "Mês fechado" },
      // No counterpart
      { id: "st_none", date: "2026-03-15", valueCents: -1234, name: "Tarifa não lançada" },
    ];

    const ledgerLines: AutoReconcileCandidate[] = [
      { id: "ld_1", date: "2026-03-10", valueCents: 15000, name: "Recebimento Cliente A" },
      { id: "ld_2", date: "2026-03-11", valueCents: -8990, name: "Despesa Software" },
      { id: "ld_dup1", date: "2026-03-12", valueCents: -5000, name: "Transporte 1" },
      { id: "ld_dup2", date: "2026-03-12", valueCents: -5000, name: "Transporte 2" },
      { id: "ld_dup3a", date: "2026-03-13", valueCents: -2500, name: "Lanche A" },
      { id: "ld_dup3b", date: "2026-03-13", valueCents: -2500, name: "Lanche B" },
      { id: "ld_sign", date: "2026-03-14", valueCents: -20000, name: "Saída 200" },
      { id: "ld_closed", date: "2026-02-20", valueCents: 30000, name: "Lançamento mês fechado" },
    ];

    const plan = evaluateAutoReconciliation({
      statements,
      ledgerLines,
      closedUntil: "2026-02-28",
    });

    // Only st_1/ld_1 and st_2/ld_2 should match
    expect(plan.pairs.map((p) => [p.statement.id, p.ledger.id])).toEqual([
      ["st_1", "ld_1"],
      ["st_2", "ld_2"],
    ]);
    expect(plan.totalMatchedCents).toBe(15000 - 8990);
    expect(plan.totalMatchedAbsCents).toBe(15000 + 8990);

    // Check explicit pending reasons
    expect(plan.countsByReason.ambiguousStatements).toBe(3); // st_dup1, st_dup2, st_dup3
    expect(plan.countsByReason.ambiguousLedger).toBe(4); // ld_dup1, ld_dup2, ld_dup3a, ld_dup3b
    expect(plan.countsByReason.closedStatements).toBe(1); // st_closed
    expect(plan.countsByReason.closedLedger).toBe(1); // ld_closed
    expect(plan.countsByReason.unmatchedStatements).toBe(2); // st_sign, st_none
    expect(plan.countsByReason.unmatchedLedger).toBe(1); // ld_sign

    const dupItem = plan.pendingStatements.find((p) => p.item.id === "st_dup1");
    expect(dupItem?.reason).toBe("ambiguous_duplicate");
    expect(dupItem?.reasonLabel).toContain("Valor repetido na mesma data");
  });
});

describe("Automatic bank reconciliation — chunked execution & batch undo", () => {
  it("executes > 100 pairs in safe chunks, updates locks and financial_transactions, and undoes the entire batch cleanly even if one pair was manually un-reconciled earlier", async () => {
    const totalPairs = 132; // > AUTO_RECONCILE_CHUNK (100) -> 2 chunks (100 + 32)
    const statements: AutoReconcileCandidate[] = [];
    const ledgerLines: AutoReconcileCandidate[] = [];
    const financial: FinancialTransactionRecord[] = [];
    const lines: JournalEntryLineRecord[] = [];

    for (let i = 1; i <= totalPairs; i++) {
      const day = String(((i - 1) % 28) + 1).padStart(2, "0");
      const date = `2026-03-${day}`;
      const valueCents = i * 1000; // unique amount per item
      statements.push({ id: `st_${i}`, date, valueCents, name: `Extrato ${i}` });
      ledgerLines.push({ id: `ld_${i}`, date, valueCents, name: `Razão ${i}` });
      financial.push(
        makeFinTxn(`ft_${i}`, {
          bank_transaction_id: `st_${i}`,
          journal_entry_id: `je_${i}`,
          txn_date: date,
          competence_date: date,
          amount: valueCents / 100,
        }),
      );
      lines.push(makeLine(`ld_${i}`, `je_${i}`, "acc_bank"));
    }

    const plan = evaluateAutoReconciliation({ statements, ledgerLines, closedUntil: "" });
    expect(plan.pairs.length).toBe(totalPairs);

    const { store, controlsMap, financialMap, applyChunkSizes, undoChunkSizes } =
      createInMemoryAutoReconcileStore({ financial });

    const execRes = await executeAutoReconciliation(store, {
      bankId: "bank_1",
      bankName: "Nubank",
      ledgerAccountId: "acc_bank",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      pairs: plan.pairs,
      pendingStatementsCount: 0,
      pendingLedgerCount: 0,
      allFinancial: financial,
      allLines: lines,
      concurrency: 1,
      yieldBetweenChunks: false,
    });

    expect(execRes.matchedCount).toBe(132);
    expect(applyChunkSizes).toEqual([100, 32]);
    expect(
      [...financialMap.values()].filter((f) => f.reconciliation_status === "reconciled").length,
    ).toBe(132);

    const batches = extractAutoReconcileBatches([...controlsMap.values()], "bank_1");
    expect(batches.length).toBe(1);
    expect(batches[0]?.activeMatchCount).toBe(132);
    expect(batches[0]?.undone).toBe(false);

    // Simulate user manually un-reconciling the very first match before undoing the whole batch
    const firstMatch = [...controlsMap.values()].find(
      (c) => c.kind === "match" && c.data["autoBatch"] === execRes.batchId,
    )!;
    controlsMap.set(firstMatch.id, {
      ...firstMatch,
      data: { ...firstMatch.data, undone: "1" },
    });
    controlsMap.set(`lock_${firstMatch.data["bank"]}`, {
      id: `lock_${firstMatch.data["bank"]}`,
      kind: "lock",
      name: "Vínculo",
      date: firstMatch.date,
      amount: 0,
      data: { match: "" },
    });
    controlsMap.set(`lock_${firstMatch.data["ledger"]}`, {
      id: `lock_${firstMatch.data["ledger"]}`,
      kind: "lock",
      name: "Vínculo",
      date: firstMatch.date,
      amount: 0,
      data: { match: "" },
    });
    const firstFinId = `ft_${firstMatch.data["bank"]!.replace("st_", "")}`;
    financialMap.set(firstFinId, {
      ...financialMap.get(firstFinId)!,
      reconciliation_status: "pending",
    });

    // Now undo the entire auto-reconciliation batch
    const undoRes = await executeAutoReconciliationBatchUndo(store, {
      batchId: execRes.batchId,
      ledgerAccountId: "acc_bank",
      allFinancial: [...financialMap.values()],
      allLines: lines,
      concurrency: 1,
      yieldBetweenChunks: false,
    });

    expect(undoRes.undoneMatchCount).toBe(131);
    expect(undoRes.revertedFinancialCount).toBe(131);
    expect(undoChunkSizes).toEqual([100, 31]);

    // Every single lock is released and every financial txn is back to pending
    expect(
      [...controlsMap.values()].filter((c) => c.kind === "lock" && Boolean(c.data["match"])).length,
    ).toBe(0);
    expect(
      [...financialMap.values()].filter((f) => f.reconciliation_status === "reconciled").length,
    ).toBe(0);

    const batchesAfterUndo = extractAutoReconcileBatches([...controlsMap.values()], "bank_1");
    expect(batchesAfterUndo[0]?.undone).toBe(true);
    expect(batchesAfterUndo[0]?.activeMatchCount).toBe(0);
  });
});
