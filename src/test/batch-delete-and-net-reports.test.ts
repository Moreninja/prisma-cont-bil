import { describe, expect, it } from "vitest";
import {
  BatchDeletionBlockedError,
  evaluateBatchDeletion,
  executeBatchDeletion,
  type BatchDeletionDataset,
  type BatchDeletionProgress,
  type BatchDeletionStore,
  type BatchDeletionUnreconcileChunk,
  type JournalDeletionUnit,
} from "@/integrations/firebase/batch-delete";
import type { Control } from "@/integrations/firebase/controls";
import type {
  AccountRecord,
  BankTransactionRecord,
  ImportBatchRecord,
} from "@/integrations/firebase/db";
import type {
  FinancialSplitRecord,
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import { balances, filterReversedPairs, ledger, summarizeResult } from "@/lib/books";

const TS = "2026-03-20T12:00:00.000Z";

function makeAccount(
  id: string,
  code: string,
  description: string,
  nature: number,
  isActive = true,
): AccountRecord {
  return {
    id,
    entity_id: "ent_1",
    code,
    short_code: null,
    description,
    account_type: "analytic",
    parent_id: null,
    level: 3,
    nature,
    currency: "BRL",
    is_active: isActive,
    allow_classification: true,
    created_at: TS,
    updated_at: TS,
  };
}

function makeBatch(overrides: Partial<ImportBatchRecord> = {}): ImportBatchRecord {
  return {
    id: "bat_wrong",
    entity_id: "ent_1",
    bank_account_id: "bnk_inter",
    file_name: "account_statement-mercado-pago.xlsx",
    file_sha256: "abc123",
    format: "xlsx",
    parser_name: "mercadopago_xlsx",
    detected_institution: "Mercado Pago",
    status: "confirmed",
    period_start: "2026-03-01",
    period_end: "2026-03-31",
    currency: "BRL",
    opening_balance: 0,
    closing_balance: 1130,
    computed_closing_balance: 1130,
    balance_diff: 0,
    total_rows: 5,
    imported_count: 5,
    duplicate_count: 0,
    ignored_count: 0,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  };
}

function makeBankTxn(
  id: string,
  batchId: string,
  bankAccountId: string,
  txnDate: string,
  amount: number,
  description: string,
): BankTransactionRecord {
  return {
    id,
    entity_id: "ent_1",
    bank_account_id: bankAccountId,
    batch_id: batchId,
    txn_date: txnDate,
    sequence: 1,
    amount,
    direction: amount >= 0 ? "in" : "out",
    original_description: description,
    original_history: null,
    complement: null,
    external_id: null,
    bank_balance: null,
    currency: "BRL",
    source_ref: null,
    dedupe_hash: `hash_${id}`,
    processing_status: "imported",
    notes: null,
    created_at: TS,
    updated_at: TS,
  };
}

function makeFinTxn(
  id: string,
  bankTxnId: string | null,
  bankAccountId: string,
  txnDate: string,
  amount: number,
  description: string,
  overrides: Partial<FinancialTransactionRecord> = {},
): FinancialTransactionRecord {
  return {
    id,
    entity_id: "ent_1",
    bank_transaction_id: bankTxnId,
    bank_account_id: bankAccountId,
    txn_date: txnDate,
    competence_date: txnDate,
    amount,
    currency: "BRL",
    description,
    contact_id: null,
    category_id: "cat_1",
    reference: null,
    classification_status: "classified",
    accounting_status: "pending",
    reconciliation_status: "pending",
    is_transfer: false,
    transfer_pair_txn_id: null,
    has_splits: false,
    journal_entry_id: null,
    ignore_reason: null,
    notes: null,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  };
}

function makeEntry(
  id: string,
  entryDate: string,
  description: string,
  total: number,
  overrides: Partial<JournalEntryRecord> = {},
): JournalEntryRecord {
  return {
    id,
    entity_id: "ent_1",
    entry_date: entryDate,
    description,
    origin: "financial",
    status: "posted",
    total_debit: total,
    total_credit: total,
    idempotency_key: `fin_${id}`,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: null,
    created_at: TS,
    updated_at: TS,
    ...overrides,
  };
}

function makeLine(
  id: string,
  entryId: string,
  lineNo: number,
  accountId: string,
  debit: number,
  credit: number,
): JournalEntryLineRecord {
  return {
    id,
    entity_id: "ent_1",
    entry_id: entryId,
    line_no: lineNo,
    account_id: accountId,
    debit,
    credit,
    memo: null,
    contact_id: null,
    currency: "BRL",
    created_at: TS,
    updated_at: TS,
  };
}

interface InMemoryState {
  batches: Map<string, ImportBatchRecord>;
  bankTxns: Map<string, BankTransactionRecord>;
  financial: Map<string, FinancialTransactionRecord>;
  splits: Map<string, FinancialSplitRecord>;
  entries: Map<string, JournalEntryRecord>;
  lines: Map<string, JournalEntryLineRecord>;
  controls: Map<string, Control>;
  accounts: Map<string, AccountRecord>;
  audits: Array<{ title: string; details: Record<string, string> }>;
  writeCount: number;
}

/**
 * In-memory BatchDeletionStore enforcing the same invariants as firestore.rules:
 * - Chunk size caps (financial <= 6, bank <= 10)
 * - journal_entries & journal_entry_lines are permanently deleted (ZERO reversals created)
 * - financial_transactions can only be deleted when pending, unreconciled, and without an active paid_* lock
 * - bank_transactions can only be deleted when no ft_<id> financial_transaction remains
 * - Optional failOnDeleteJournalCall to simulate mid-way crash/interruption
 */
function createInMemoryStore(
  state: InMemoryState,
  options: { failOnDeleteJournalCall?: number } = {},
): BatchDeletionStore {
  let deleteJournalCalls = 0;

  return {
    async loadDataset(batch: ImportBatchRecord): Promise<BatchDeletionDataset | null> {
      const currentBatch = state.batches.get(batch.id);
      if (!currentBatch) return null;
      return {
        batch: { ...currentBatch },
        bankTxns: [...state.bankTxns.values()].filter((t) => t.batch_id === batch.id),
        allFinancial: [...state.financial.values()].map((f) => ({ ...f })),
        allSplits: [...state.splits.values()].map((s) => ({ ...s })),
        allEntries: [...state.entries.values()].map((e) => ({ ...e })),
        allLines: [...state.lines.values()].map((l) => ({ ...l })),
        allControls: [...state.controls.values()].map((c) => ({ ...c, data: { ...c.data } })),
        allAccounts: [...state.accounts.values()].map((a) => ({ ...a })),
      };
    },

    async markBatchDeleting(batchId: string): Promise<void> {
      const b = state.batches.get(batchId);
      if (!b) return;
      state.writeCount += 1;
      state.batches.set(batchId, { ...b, status: "deleting", updated_at: TS });
    },

    async unreconcileChunk(chunk: BatchDeletionUnreconcileChunk): Promise<{
      undoneMatches: number;
      clearedLocks: number;
      resetReconciledTxns: number;
    }> {
      const period = state.controls.get("period")?.date ?? "";
      let undoneMatches = 0;
      let clearedLocks = 0;
      let resetReconciledTxns = 0;

      for (const m of chunk.matches) {
        const cur = state.controls.get(m.id);
        if (!cur || cur.data["undone"] === "1") continue;
        if (period && cur.date <= period) {
          throw new Error(`Rule violation: match ${m.id} is in a closed period`);
        }
        state.writeCount += 1;
        state.controls.set(m.id, {
          ...cur,
          data: { ...cur.data, undone: "1" },
        });
        undoneMatches += 1;
      }

      for (const itemId of chunk.lockItemIds) {
        const lockId = `lock_${itemId}`;
        const cur = state.controls.get(lockId);
        if (!cur || !cur.data["match"]) continue;
        state.writeCount += 1;
        state.controls.set(lockId, {
          ...cur,
          data: { ...cur.data, match: "" },
        });
        clearedLocks += 1;
      }

      for (const ftId of chunk.financialTxnIds) {
        const cur = state.financial.get(ftId);
        if (!cur || cur.reconciliation_status !== "reconciled") continue;
        state.writeCount += 1;
        state.financial.set(ftId, {
          ...cur,
          reconciliation_status: "pending",
        });
        resetReconciledTxns += 1;
      }

      return { undoneMatches, clearedLocks, resetReconciledTxns };
    },

    async deleteJournalUnit(unit: JournalDeletionUnit): Promise<{
      deletedEntries: number;
      deletedLines: number;
      skipped: number;
      resetCounterparties: number;
    }> {
      deleteJournalCalls += 1;
      if (
        options.failOnDeleteJournalCall !== undefined &&
        deleteJournalCalls === options.failOnDeleteJournalCall
      ) {
        throw new Error("Simulated network interruption mid-deletion");
      }

      const period = state.controls.get("period")?.date ?? "";
      let deletedEntries = 0;
      let deletedLines = 0;
      let skipped = 0;

      for (const entry of unit.entries) {
        const orig = state.entries.get(entry.id);
        if (!orig) {
          skipped += 1;
          continue;
        }
        if (period && orig.entry_date <= period) {
          throw new Error(`Rule violation: journal_entry ${entry.id} is in a closed period`);
        }
        if (!["draft", "posted", "reversed"].includes(orig.status)) {
          throw new Error(`Rule violation: invalid status ${orig.status}`);
        }
        const entryLines = unit.linesByEntryId.get(entry.id) ?? [];
        for (const l of entryLines) {
          if (state.lines.has(l.id)) {
            state.lines.delete(l.id);
            deletedLines += 1;
          }
        }
        state.entries.delete(entry.id);
        state.writeCount += 1;
        deletedEntries += 1;
      }

      let resetCounterparties = 0;
      for (const f of unit.linkedFinancialTxns) {
        const cur = state.financial.get(f.id);
        if (!cur) continue;
        state.financial.set(f.id, {
          ...cur,
          classification_status: "pending",
          accounting_status: "pending",
          is_transfer: false,
          transfer_pair_txn_id: null,
          journal_entry_id: null,
        });
        resetCounterparties += 1;
      }

      return { deletedEntries, deletedLines, skipped, resetCounterparties };
    },

    async resetFinancialTxns(txnIds: string[]): Promise<void> {
      for (const id of txnIds) {
        const cur = state.financial.get(id);
        if (!cur) continue;
        state.writeCount += 1;
        state.financial.set(id, {
          ...cur,
          classification_status: "pending",
          accounting_status: "pending",
          is_transfer: false,
          transfer_pair_txn_id: null,
          journal_entry_id: null,
        });
      }
    },

    async deleteSplitsChunk(splitIds: string[]): Promise<void> {
      state.writeCount += splitIds.length;
      for (const id of splitIds) state.splits.delete(id);
    },

    async deleteFinancialTxnsChunk(txnIds: string[]): Promise<void> {
      if (txnIds.length > 6) {
        throw new Error("Chunk too large for Firestore 20-read rule limit");
      }
      for (const id of txnIds) {
        const cur = state.financial.get(id);
        if (!cur) continue;
        if (cur.accounting_status !== "pending") {
          throw new Error(`Rule violation: financial_transaction ${id} still posted`);
        }
        if (cur.reconciliation_status === "reconciled") {
          throw new Error(`Rule violation: financial_transaction ${id} is reconciled`);
        }
        const paid = state.controls.get(`paid_${id}`);
        if (paid && paid.data["cancelled"] !== "1") {
          throw new Error(`Rule violation: active title payment lock paid_${id}`);
        }
        state.writeCount += 1;
        state.financial.delete(id);
      }
    },

    async deleteBankTxnsChunk(bankTxnIds: string[]): Promise<void> {
      if (bankTxnIds.length > 10) {
        throw new Error("Chunk too large for Firestore 20-read rule limit");
      }
      for (const id of bankTxnIds) {
        if (state.financial.has(`ft_${id}`)) {
          throw new Error(`Rule violation: financial_transaction ft_${id} still exists`);
        }
        state.writeCount += 1;
        state.bankTxns.delete(id);
      }
    },

    async finalizeBatchDeletion(
      batchId: string,
      auditTitle: string,
      auditDetails: Record<string, string>,
    ): Promise<void> {
      state.writeCount += 1;
      state.batches.delete(batchId);
      state.audits.push({ title: auditTitle, details: auditDetails });
    },
  };
}

function buildRichMixedState(): { state: InMemoryState; batch: ImportBatchRecord } {
  const accInter = makeAccount("acc_inter", "1.01.01", "Banco Inter", 1);
  const accMp = makeAccount("acc_mp", "1.01.02", "Mercado Pago", 1);
  const accReceivable = makeAccount("acc_rec", "1.02.01", "Clientes a Receber", 1);
  const accRevenue = makeAccount("acc_rev", "3.01.01", "Receita de Serviços", 4);
  const accExpense = makeAccount("acc_exp", "3.02.01", "Despesa Operacional", 4);

  const batch = makeBatch();
  const otherBatch = makeBatch({
    id: "bat_mp",
    bank_account_id: "bnk_mp",
    file_name: "mp_correto.xlsx",
    imported_count: 1,
  });

  // 1. Posted simple expense (-500,00 on 2026-03-10)
  const bt1 = makeBankTxn("bt_1", batch.id, "bnk_inter", "2026-03-10", -500, "Fornecedor X");
  const ft1 = makeFinTxn("ft_bt_1", "bt_1", "bnk_inter", "2026-03-10", -500, "Fornecedor X", {
    accounting_status: "posted",
    journal_entry_id: "jrn_1",
  });
  const jrn1 = makeEntry("jrn_1", "2026-03-10", "Fornecedor X", 500, {
    financial_transaction_id: "ft_bt_1",
  });
  const l1a = makeLine("jln_1a", "jrn_1", 1, "acc_exp", 500, 0);
  const l1b = makeLine("jln_1b", "jrn_1", 2, "acc_inter", 0, 500);

  // 2. Posted accrual revenue (+2000,00: competence 2026-02-28 + settlement 2026-03-12)
  const bt2 = makeBankTxn("bt_2", batch.id, "bnk_inter", "2026-03-12", 2000, "Cliente Y");
  const ft2 = makeFinTxn("ft_bt_2", "bt_2", "bnk_inter", "2026-03-12", 2000, "Cliente Y", {
    competence_date: "2026-02-28",
    accounting_status: "posted",
    journal_entry_id: "jrn_2b",
  });
  const jrn2a = makeEntry("jrn_2a", "2026-02-28", "Competência • Cliente Y", 2000, {
    idempotency_key: "pair_2",
    financial_transaction_id: "ft_bt_2",
  });
  const jrn2b = makeEntry("jrn_2b", "2026-03-12", "Liquidação • Cliente Y", 2000, {
    idempotency_key: "pair_2",
    financial_transaction_id: "ft_bt_2",
  });
  const l2a1 = makeLine("jln_2a1", "jrn_2a", 1, "acc_rec", 2000, 0);
  const l2a2 = makeLine("jln_2a2", "jrn_2a", 2, "acc_rev", 0, 2000);
  const l2b1 = makeLine("jln_2b1", "jrn_2b", 1, "acc_inter", 2000, 0);
  const l2b2 = makeLine("jln_2b2", "jrn_2b", 2, "acc_rec", 0, 2000);

  // 3. Posted transfer (-300,00 on 2026-03-15) paired with OTHER bank (bnk_mp)
  const bt3 = makeBankTxn("bt_3", batch.id, "bnk_inter", "2026-03-15", -300, "TED p/ MP");
  const btOther = makeBankTxn(
    "bt_other",
    otherBatch.id,
    "bnk_mp",
    "2026-03-15",
    300,
    "TED de Inter",
  );
  const ft3 = makeFinTxn("ft_bt_3", "bt_3", "bnk_inter", "2026-03-15", -300, "TED p/ MP", {
    accounting_status: "posted",
    is_transfer: true,
    transfer_pair_txn_id: "ft_bt_other",
    journal_entry_id: "jrn_3",
  });
  const ftOther = makeFinTxn(
    "ft_bt_other",
    "bt_other",
    "bnk_mp",
    "2026-03-15",
    300,
    "TED de Inter",
    {
      accounting_status: "posted",
      is_transfer: true,
      transfer_pair_txn_id: "ft_bt_3",
      journal_entry_id: "jrn_3",
    },
  );
  const jrn3 = makeEntry("jrn_3", "2026-03-15", "Transferência Inter -> MP", 300, {
    origin: "transfer",
    financial_transaction_id: "ft_bt_3",
  });
  const l3a = makeLine("jln_3a", "jrn_3", 1, "acc_mp", 300, 0);
  const l3b = makeLine("jln_3b", "jrn_3", 2, "acc_inter", 0, 300);

  // 4. Pending synced movement with 2 splits (-120,00 on 2026-03-16)
  const bt4 = makeBankTxn("bt_4", batch.id, "bnk_inter", "2026-03-16", -120, "Compra Rateada");
  const ft4 = makeFinTxn("ft_bt_4", "bt_4", "bnk_inter", "2026-03-16", -120, "Compra Rateada", {
    accounting_status: "pending",
    has_splits: true,
  });
  const sp1: FinancialSplitRecord = {
    id: "spl_1",
    entity_id: "ent_1",
    financial_transaction_id: "ft_bt_4",
    category_id: "cat_1",
    contact_id: null,
    reference: null,
    amount: 70,
    created_at: TS,
    updated_at: TS,
  };
  const sp2: FinancialSplitRecord = {
    ...sp1,
    id: "spl_2",
    amount: 50,
  };

  // 5. Unsynced pending bank movement (+50,00 on 2026-03-17)
  const bt5 = makeBankTxn("bt_5", batch.id, "bnk_inter", "2026-03-17", 50, "Estorno Tarifa");

  const state: InMemoryState = {
    batches: new Map([
      [batch.id, batch],
      [otherBatch.id, otherBatch],
    ]),
    bankTxns: new Map([
      [bt1.id, bt1],
      [bt2.id, bt2],
      [bt3.id, bt3],
      [bt4.id, bt4],
      [bt5.id, bt5],
      [btOther.id, btOther],
    ]),
    financial: new Map([
      [ft1.id, ft1],
      [ft2.id, ft2],
      [ft3.id, ft3],
      [ft4.id, ft4],
      [ftOther.id, ftOther],
    ]),
    splits: new Map([
      [sp1.id, sp1],
      [sp2.id, sp2],
    ]),
    entries: new Map([
      [jrn1.id, jrn1],
      [jrn2a.id, jrn2a],
      [jrn2b.id, jrn2b],
      [jrn3.id, jrn3],
    ]),
    lines: new Map([
      [l1a.id, l1a],
      [l1b.id, l1b],
      [l2a1.id, l2a1],
      [l2a2.id, l2a2],
      [l2b1.id, l2b1],
      [l2b2.id, l2b2],
      [l3a.id, l3a],
      [l3b.id, l3b],
    ]),
    controls: new Map(),
    accounts: new Map([
      [accInter.id, accInter],
      [accMp.id, accMp],
      [accReceivable.id, accReceivable],
      [accRevenue.id, accRevenue],
      [accExpense.id, accExpense],
    ]),
    audits: [],
    writeCount: 0,
  };

  return { state, batch };
}

describe("Batch import permanent deletion (zero reversals, clean Diário)", () => {
  it("permanently deletes all posted entries & lines with zero reversals, returns transfer counterparty to pending, deletes batch/movements/splits, and leaves Diário clean", async () => {
    const { state, batch } = buildRichMixedState();
    const store = createInMemoryStore(state);
    const dataset = await store.loadDataset(batch);
    expect(dataset).not.toBeNull();

    const analysis = evaluateBatchDeletion(dataset!);
    expect(analysis.totalBankTxns).toBe(5);
    expect(analysis.postedCount).toBe(3);
    expect(analysis.pendingCount).toBe(2);
    expect(analysis.entriesToDeleteCount).toBe(4); // 1 simple + 2 accrual pair + 1 transfer
    expect(analysis.externalTransferCount).toBe(1);
    expect(analysis.netAmountCents).toBe(113000); // -500 + 2000 - 300 - 120 + 50 = 1130.00
    expect(analysis.requiresStrongConfirmation).toBe(true);
    expect(analysis.blockers).toEqual([]);

    const progressEvents: BatchDeletionProgress[] = [];
    const result = await executeBatchDeletion(store, batch, {
      reason: "Extrato Mercado Pago importado na conta Banco Inter por engano",
      onProgress: (p) => progressEvents.push(p),
    });

    expect(result).toEqual({
      batchId: batch.id,
      unreconciledMatchesCount: 0,
      unreconciledMovementsCount: 0,
      preservedPreExistingEntriesCount: 0,
      deletedEntriesCount: 4,
      deletedLinesCount: 8,
      skippedAlreadyDeletedCount: 0,
      resetCounterpartiesCount: 1,
      deletedSplitsCount: 2,
      deletedFinancialCount: 4,
      deletedBankCount: 5,
    });
    expect(progressEvents.some((p) => p.phase === "deleting_journal")).toBe(true);
    expect(progressEvents.some((p) => p.phase === "finalizing")).toBe(true);

    // Batch and its own bank/financial/splits docs are completely deleted
    expect(state.batches.has(batch.id)).toBe(false);
    expect([...state.bankTxns.values()].filter((t) => t.batch_id === batch.id)).toHaveLength(0);
    expect(state.splits.size).toBe(0);
    expect(state.financial.has("ft_bt_1")).toBe(false);
    expect(state.financial.has("ft_bt_2")).toBe(false);
    expect(state.financial.has("ft_bt_3")).toBe(false);
    expect(state.financial.has("ft_bt_4")).toBe(false);

    // Other bank's transfer movement is preserved and returned to pending
    expect(state.bankTxns.has("bt_other")).toBe(true);
    const cp = state.financial.get("ft_bt_other");
    expect(cp).toBeDefined();
    expect(cp?.accounting_status).toBe("pending");
    expect(cp?.classification_status).toBe("pending");
    expect(cp?.is_transfer).toBe(false);
    expect(cp?.transfer_pair_txn_id).toBeNull();
    expect(cp?.journal_entry_id).toBeNull();

    // ZERO journal entries, ZERO journal lines, ZERO reversal entries remain — Diário is 100% clean
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);

    const book = ledger([...state.entries.values()], [...state.lines.values()]);
    expect(book.rows).toHaveLength(0);
    expect(book.invalid).toHaveLength(0);
    const trial = balances([...state.accounts.values()], book.rows, "2026-01-01", "2026-12-31");
    for (const row of trial) {
      expect(row.balance).toBe(0);
    }

    const netSummary = summarizeResult(book.rows, state.accounts);
    expect(netSummary.revenue).toBe(0);
    expect(netSummary.expense).toBe(0);
    expect(netSummary.net).toBe(0);

    // Audit record saved with permanent deletion metadata and reason
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]?.title).toBe("Exclusão definitiva de lote, conciliações e lançamentos");
    expect(state.audits[0]?.details["motivo"]).toContain("Banco Inter");
    expect(state.audits[0]?.details["lancamentos_excluidos"]).toBe("4");
    expect(state.audits[0]?.details["contrapartes_devolvidas"]).toBe("1");
  });

  it("resumes cleanly after a mid-way interruption without errors and leaves Diário completely clean", async () => {
    const { state, batch } = buildRichMixedState();

    // Attempt 1: crash on the 2nd journal deletion unit (after 1st unit succeeded)
    const failingStore = createInMemoryStore(state, { failOnDeleteJournalCall: 2 });
    await expect(
      executeBatchDeletion(failingStore, batch, { reason: "Lote na conta errada" }),
    ).rejects.toThrow("Simulated network interruption");

    // Batch remains marked `deleting`, some entries deleted, ZERO reversals created
    expect(state.batches.get(batch.id)?.status).toBe("deleting");
    expect([...state.entries.values()].filter((e) => e.origin === "reversal")).toHaveLength(0);
    const remainingAfterCrash = state.entries.size;
    expect(remainingAfterCrash).toBeGreaterThanOrEqual(1);
    expect(remainingAfterCrash).toBeLessThan(4);

    // Attempt 2: resume with healthy store
    const resumeStore = createInMemoryStore(state);
    const resumedAnalysis = evaluateBatchDeletion((await resumeStore.loadDataset(batch))!);
    expect(resumedAnalysis.isResuming).toBe(true);
    expect(resumedAnalysis.requiresStrongConfirmation).toBe(true);

    const resumedResult = await executeBatchDeletion(resumeStore, batch, {
      reason: "Retomada: lote na conta errada",
    });

    expect(resumedResult.deletedEntriesCount).toBe(remainingAfterCrash);
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
    expect(state.batches.has(batch.id)).toBe(false);
    expect([...state.bankTxns.values()].filter((t) => t.batch_id === batch.id)).toHaveLength(0);
  });

  it("blocks upfront with zero writes when any movement or entry is in a closed period", async () => {
    const { state, batch } = buildRichMixedState();
    state.controls.set("period", {
      id: "period",
      kind: "period",
      name: "Fechamento",
      date: "2026-02-28", // covers jrn_2a competence date!
      amount: 0,
      data: {},
    });
    const store = createInMemoryStore(state);

    let caught: unknown;
    try {
      await executeBatchDeletion(store, batch, { reason: "Teste bloqueio período" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BatchDeletionBlockedError);
    expect(
      (caught as BatchDeletionBlockedError).blockers.some((b) => b.kind === "closed_period"),
    ).toBe(true);
    expect(state.writeCount).toBe(0);
    expect(state.batches.get(batch.id)?.status).toBe("confirmed");
  });

  it("cascade-unreconciles reconciled movements, deletes ONLY batch-generated entries, and preserves pre-existing manual/spreadsheet entries", async () => {
    const { state, batch } = buildRichMixedState();

    // Pre-existing manual/spreadsheet entry NOT generated by this batch
    const preExistingEntry = makeEntry("jrn_manual", "2026-03-18", "Planilha anterior", 120, {
      origin: "manual",
      financial_transaction_id: null,
    });
    const preLineA = makeLine("jln_man_a", "jrn_manual", 1, "acc_exp", 120, 0);
    const preLineB = makeLine("jln_man_b", "jrn_manual", 2, "acc_inter", 0, 120);
    state.entries.set(preExistingEntry.id, preExistingEntry);
    state.lines.set(preLineA.id, preLineA);
    state.lines.set(preLineB.id, preLineB);

    // Mark ft_bt_1 (batch-generated) and ft_bt_4 (matched to pre-existing manual entry) as reconciled
    const ft1 = state.financial.get("ft_bt_1")!;
    state.financial.set("ft_bt_1", { ...ft1, reconciliation_status: "reconciled" });
    const ft4 = state.financial.get("ft_bt_4")!;
    state.financial.set("ft_bt_4", { ...ft4, reconciliation_status: "reconciled" });

    // Match 1: bt_1 <-> jln_1b (batch-generated entry jrn_1)
    state.controls.set("match_1", {
      id: "match_1",
      kind: "match",
      name: "Conciliação gerada pelo extrato",
      date: "2026-03-10",
      amount: -50000,
      data: { bank: "bt_1", ledger: "jln_1b", account: "bnk_inter", mode: "classify" },
    });
    state.controls.set("lock_bt_1", {
      id: "lock_bt_1",
      kind: "lock",
      name: "Trava banco 1",
      date: "2026-03-10",
      amount: 0,
      data: { match: "match_1" },
    });
    state.controls.set("lock_jln_1b", {
      id: "lock_jln_1b",
      kind: "lock",
      name: "Trava contábil 1",
      date: "2026-03-10",
      amount: 0,
      data: { match: "match_1" },
    });

    // Match 2: bt_4 <-> jln_man_b (pre-existing manual entry jrn_manual)
    state.controls.set("match_2", {
      id: "match_2",
      kind: "match",
      name: "Conciliação com planilha existente",
      date: "2026-03-18",
      amount: -12000,
      data: { bank: "bt_4", ledger: "jln_man_b", account: "bnk_inter", mode: "manual" },
    });
    state.controls.set("lock_bt_4", {
      id: "lock_bt_4",
      kind: "lock",
      name: "Trava banco 4",
      date: "2026-03-18",
      amount: 0,
      data: { match: "match_2" },
    });
    state.controls.set("lock_jln_man_b", {
      id: "lock_jln_man_b",
      kind: "lock",
      name: "Trava contábil manual",
      date: "2026-03-18",
      amount: 0,
      data: { match: "match_2" },
    });

    const store = createInMemoryStore(state);
    const analysis = evaluateBatchDeletion((await store.loadDataset(batch))!);

    expect(analysis.blockers).toEqual([]);
    expect(analysis.reconciledMatchesCount).toBe(2);
    expect(analysis.reconciledMovementsCount).toBe(2);
    expect(analysis.entriesToDeleteCount).toBe(4); // only batch-generated entries
    expect(analysis.preservedPreExistingEntriesCount).toBe(1); // jrn_manual preserved!
    expect(analysis.requiresStrongConfirmation).toBe(true);

    const progressPhases: string[] = [];
    const result = await executeBatchDeletion(store, batch, {
      reason: "Reimportar extrato completo sem perder lançamentos da planilha",
      onProgress: (p) => progressPhases.push(p.phase),
    });

    expect(progressPhases).toContain("unreconciling");
    expect(result.unreconciledMatchesCount).toBe(2);
    expect(result.unreconciledMovementsCount).toBe(2);
    expect(result.preservedPreExistingEntriesCount).toBe(1);
    expect(result.deletedEntriesCount).toBe(4);
    expect(result.deletedBankCount).toBe(5);

    // Matches undone and locks cleared
    expect(state.controls.get("match_1")?.data["undone"]).toBe("1");
    expect(state.controls.get("match_2")?.data["undone"]).toBe("1");
    expect(state.controls.get("lock_bt_1")?.data["match"]).toBe("");
    expect(state.controls.get("lock_jln_1b")?.data["match"]).toBe("");
    expect(state.controls.get("lock_bt_4")?.data["match"]).toBe("");
    expect(state.controls.get("lock_jln_man_b")?.data["match"]).toBe("");

    // Batch docs deleted, batch-generated entries deleted, ZERO reversals
    expect(state.batches.has(batch.id)).toBe(false);
    expect([...state.entries.values()].filter((e) => e.origin === "reversal")).toHaveLength(0);

    // Pre-existing manual entry and its lines MUST be 100% preserved!
    expect(state.entries.has("jrn_manual")).toBe(true);
    expect(state.lines.has("jln_man_a")).toBe(true);
    expect(state.lines.has("jln_man_b")).toBe(true);
    expect(state.entries.size).toBe(1);
    expect(state.lines.size).toBe(2);

    // Audit records counts accurately
    expect(state.audits[0]?.details["conciliacoes_desfeitas"]).toBe("2");
    expect(state.audits[0]?.details["lancamentos_preservados"]).toBe("1");
  });

  it("blocks upfront with zero writes when a reconciled match touches a closed period", async () => {
    const { state, batch } = buildRichMixedState();
    state.controls.set("period", {
      id: "period",
      kind: "period",
      name: "Fechamento",
      date: "2026-02-15",
      amount: 0,
      data: {},
    });
    state.controls.set("match_closed", {
      id: "match_closed",
      kind: "match",
      name: "Conciliação antiga",
      date: "2026-02-10",
      amount: -50000,
      data: { bank: "bt_1", ledger: "jln_1b", account: "bnk_inter" },
    });
    const store = createInMemoryStore(state);

    let caught: unknown;
    try {
      await executeBatchDeletion(store, batch, { reason: "Teste match fechado" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BatchDeletionBlockedError);
    expect(
      (caught as BatchDeletionBlockedError).blockers.some((b) => b.kind === "closed_period"),
    ).toBe(true);
    expect(state.writeCount).toBe(0);
  });

  it("blocks upfront when linked to an active title, but allows deletion when that title payment lock was cancelled", async () => {
    const { state, batch } = buildRichMixedState();
    state.controls.set("paid_ft_bt_1", {
      id: "paid_ft_bt_1",
      kind: "payment",
      name: "Baixa Título Energia",
      date: "2026-03-10",
      amount: 50000,
      data: { title: "title_1", entry: "jrn_1" },
    });
    const store = createInMemoryStore(state);

    // Active title lock -> blocked with 0 writes
    await expect(
      executeBatchDeletion(store, batch, { reason: "Teste título ativo" }),
    ).rejects.toBeInstanceOf(BatchDeletionBlockedError);
    expect(state.writeCount).toBe(0);

    // Now mark that title payment lock as cancelled (`cancelled: "1"`) -> allowed!
    state.controls.set("paid_ft_bt_1", {
      id: "paid_ft_bt_1",
      kind: "payment",
      name: "Baixa Título Energia",
      date: "2026-03-10",
      amount: 50000,
      data: { title: "title_1", entry: "jrn_1", cancelled: "1" },
    });
    const result = await executeBatchDeletion(store, batch, { reason: "Título já cancelado" });
    expect(result.deletedBankCount).toBe(5);
    expect(state.batches.has(batch.id)).toBe(false);
    expect(state.entries.size).toBe(0);
  });

  it("allows permanent deletion even when an account on an old entry was deactivated (no new lines are created)", async () => {
    const { state, batch } = buildRichMixedState();
    const exp = state.accounts.get("acc_exp")!;
    state.accounts.set("acc_exp", { ...exp, is_active: false });
    const store = createInMemoryStore(state);

    const result = await executeBatchDeletion(store, batch, {
      reason: "Exclusão definitiva mesmo com conta inativa",
    });
    expect(result.deletedEntriesCount).toBe(4);
    expect(state.entries.size).toBe(0);
    expect(state.batches.has(batch.id)).toBe(false);
  });

  it("keeps simple deletion path (no strong confirmation or reason required) for batches without posted movements", async () => {
    const batch = makeBatch({ id: "bat_simple", imported_count: 2 });
    const bt1 = makeBankTxn("bt_s1", batch.id, "bnk_inter", "2026-03-05", -100, "Pendente 1");
    const bt2 = makeBankTxn("bt_s2", batch.id, "bnk_inter", "2026-03-06", 250, "Pendente 2");
    const state: InMemoryState = {
      batches: new Map([[batch.id, batch]]),
      bankTxns: new Map([
        [bt1.id, bt1],
        [bt2.id, bt2],
      ]),
      financial: new Map(),
      splits: new Map(),
      entries: new Map(),
      lines: new Map(),
      controls: new Map(),
      accounts: new Map(),
      audits: [],
      writeCount: 0,
    };
    const store = createInMemoryStore(state);
    const analysis = evaluateBatchDeletion((await store.loadDataset(batch))!);
    expect(analysis.postedCount).toBe(0);
    expect(analysis.requiresStrongConfirmation).toBe(false);
    expect(analysis.blockers).toEqual([]);

    const result = await executeBatchDeletion(store, batch);
    expect(result.deletedEntriesCount).toBe(0);
    expect(result.deletedLinesCount).toBe(0);
    expect(result.deletedBankCount).toBe(2);
    expect(state.batches.has(batch.id)).toBe(false);
    expect(state.bankTxns.size).toBe(0);
    expect(state.audits[0]?.title).toBe("Exclusão de lote");
  });

  it("resumes a large realistic batch (40 movements including legacy reversed pairs, accrual pair, paired transfer, cancelled paid_ lock, pending & unsynced) and removes ALL linked entries cleanly", async () => {
    const accInter = makeAccount("acc_inter", "1.01.01", "Banco Inter", 1);
    const accMp = makeAccount("acc_mp", "1.01.02", "Mercado Pago", 1);
    const accRec = makeAccount("acc_rec", "1.02.01", "Clientes a Receber", 1);
    const accRev = makeAccount("acc_rev", "3.01.01", "Receita", 4);
    const accExp = makeAccount("acc_exp", "3.02.01", "Despesa", 4);

    // Batch already stuck in `deleting` ("Exclusão incompleta • repita a exclusão")
    const batch = makeBatch({
      id: "bat_large",
      status: "deleting",
      total_rows: 40,
      imported_count: 40,
    });
    const otherBatch = makeBatch({
      id: "bat_other_bank",
      bank_account_id: "bnk_mp",
      total_rows: 1,
      imported_count: 1,
    });

    const state: InMemoryState = {
      batches: new Map([
        [batch.id, batch],
        [otherBatch.id, otherBatch],
      ]),
      bankTxns: new Map(),
      financial: new Map(),
      splits: new Map(),
      entries: new Map(),
      lines: new Map(),
      controls: new Map(),
      accounts: new Map([
        [accInter.id, accInter],
        [accMp.id, accMp],
        [accRec.id, accRec],
        [accRev.id, accRev],
        [accExp.id, accExp],
      ]),
      audits: [],
      writeCount: 0,
    };

    // 1..22: first 5 already had legacy reversals on disk, 6..22 still posted
    for (let i = 1; i <= 22; i++) {
      const day = String(((i - 1) % 28) + 1).padStart(2, "0");
      const date = `2026-03-${day}`;
      const isIncome = i % 2 === 0;
      const amount = isIncome ? 100 + i : -(80 + i);
      const abs = Math.abs(amount);
      const btId = `bt_${i}`;
      const ftId = `ft_${btId}`;
      const jrnId = `jrn_${i}`;

      state.bankTxns.set(btId, makeBankTxn(btId, batch.id, "bnk_inter", date, amount, `Mov ${i}`));
      const legacyReversed = i <= 5;
      state.financial.set(
        ftId,
        makeFinTxn(ftId, btId, "bnk_inter", date, amount, `Mov ${i}`, {
          accounting_status: legacyReversed ? "pending" : "posted",
          classification_status: legacyReversed ? "pending" : "classified",
          journal_entry_id: legacyReversed ? null : jrnId,
        }),
      );
      const legacyRevId = `rev_${jrnId}`;
      state.entries.set(
        jrnId,
        makeEntry(jrnId, date, `Mov ${i}`, abs, {
          status: legacyReversed ? "reversed" : "posted",
          reversed_by: legacyReversed ? legacyRevId : null,
          financial_transaction_id: ftId,
        }),
      );
      const l1 = isIncome
        ? makeLine(`l_${i}_1`, jrnId, 1, "acc_inter", abs, 0)
        : makeLine(`l_${i}_1`, jrnId, 1, "acc_exp", abs, 0);
      const l2 = isIncome
        ? makeLine(`l_${i}_2`, jrnId, 2, "acc_rev", 0, abs)
        : makeLine(`l_${i}_2`, jrnId, 2, "acc_inter", 0, abs);
      state.lines.set(l1.id, l1);
      state.lines.set(l2.id, l2);

      if (legacyReversed) {
        state.entries.set(
          legacyRevId,
          makeEntry(legacyRevId, date, `Legado • Mov ${i}`, abs, {
            origin: "reversal",
            status: "posted",
            reversal_of: jrnId,
            financial_transaction_id: ftId,
          }),
        );
        state.lines.set(
          `lr_${i}_1`,
          makeLine(`lr_${i}_1`, legacyRevId, 1, l1.account_id, l1.credit, l1.debit),
        );
        state.lines.set(
          `lr_${i}_2`,
          makeLine(`lr_${i}_2`, legacyRevId, 2, l2.account_id, l2.credit, l2.debit),
        );
      }
    }

    // 23: posted accrual pair (`pair_23`)
    state.bankTxns.set(
      "bt_23",
      makeBankTxn("bt_23", batch.id, "bnk_inter", "2026-03-20", 1500, "Comp 23"),
    );
    state.financial.set(
      "ft_bt_23",
      makeFinTxn("ft_bt_23", "bt_23", "bnk_inter", "2026-03-20", 1500, "Comp 23", {
        competence_date: "2026-02-25",
        accounting_status: "posted",
        journal_entry_id: "jrn_23b",
      }),
    );
    state.entries.set(
      "jrn_23a",
      makeEntry("jrn_23a", "2026-02-25", "Comp • 23", 1500, {
        idempotency_key: "pair_23",
        financial_transaction_id: "ft_bt_23",
      }),
    );
    state.entries.set(
      "jrn_23b",
      makeEntry("jrn_23b", "2026-03-20", "Liq • 23", 1500, {
        idempotency_key: "pair_23",
        financial_transaction_id: "ft_bt_23",
      }),
    );
    state.lines.set("l_23a_1", makeLine("l_23a_1", "jrn_23a", 1, "acc_rec", 1500, 0));
    state.lines.set("l_23a_2", makeLine("l_23a_2", "jrn_23a", 2, "acc_rev", 0, 1500));
    state.lines.set("l_23b_1", makeLine("l_23b_1", "jrn_23b", 1, "acc_inter", 1500, 0));
    state.lines.set("l_23b_2", makeLine("l_23b_2", "jrn_23b", 2, "acc_rec", 0, 1500));

    // 24: posted paired transfer with OTHER bank (`bnk_mp`)
    state.bankTxns.set(
      "bt_24",
      makeBankTxn("bt_24", batch.id, "bnk_inter", "2026-03-21", -400, "Transf MP"),
    );
    state.bankTxns.set(
      "bt_mp_cp",
      makeBankTxn("bt_mp_cp", otherBatch.id, "bnk_mp", "2026-03-21", 400, "Transf Inter"),
    );
    state.financial.set(
      "ft_bt_24",
      makeFinTxn("ft_bt_24", "bt_24", "bnk_inter", "2026-03-21", -400, "Transf MP", {
        accounting_status: "posted",
        is_transfer: true,
        transfer_pair_txn_id: "ft_bt_mp_cp",
        journal_entry_id: "jrn_24",
      }),
    );
    state.financial.set(
      "ft_bt_mp_cp",
      makeFinTxn("ft_bt_mp_cp", "bt_mp_cp", "bnk_mp", "2026-03-21", 400, "Transf Inter", {
        accounting_status: "posted",
        is_transfer: true,
        transfer_pair_txn_id: "ft_bt_24",
        journal_entry_id: "jrn_24",
      }),
    );
    state.entries.set(
      "jrn_24",
      makeEntry("jrn_24", "2026-03-21", "Transferência", 400, {
        origin: "transfer",
        financial_transaction_id: "ft_bt_24",
      }),
    );
    state.lines.set("l_24_1", makeLine("l_24_1", "jrn_24", 1, "acc_mp", 400, 0));
    state.lines.set("l_24_2", makeLine("l_24_2", "jrn_24", 2, "acc_inter", 0, 400));

    // 25: posted movement that previously had a title link, now cancelled (`cancelled: "1"`)
    state.bankTxns.set(
      "bt_25",
      makeBankTxn("bt_25", batch.id, "bnk_inter", "2026-03-22", -250, "Título Cancelado"),
    );
    state.financial.set(
      "ft_bt_25",
      makeFinTxn("ft_bt_25", "bt_25", "bnk_inter", "2026-03-22", -250, "Título Cancelado", {
        accounting_status: "posted",
        journal_entry_id: "jrn_25",
      }),
    );
    state.entries.set(
      "jrn_25",
      makeEntry("jrn_25", "2026-03-22", "Título Cancelado", 250, {
        financial_transaction_id: "ft_bt_25",
      }),
    );
    state.lines.set("l_25_1", makeLine("l_25_1", "jrn_25", 1, "acc_exp", 250, 0));
    state.lines.set("l_25_2", makeLine("l_25_2", "jrn_25", 2, "acc_inter", 0, 250));
    state.controls.set("paid_ft_bt_25", {
      id: "paid_ft_bt_25",
      kind: "payment",
      name: "Baixa cancelada",
      date: "2026-03-22",
      amount: 25000,
      data: { title: "title_old", cancelled: "1" },
    });

    // 26..35: 10 pending synced financial transactions (2 with splits)
    for (let i = 26; i <= 35; i++) {
      const btId = `bt_${i}`;
      const ftId = `ft_${btId}`;
      state.bankTxns.set(
        btId,
        makeBankTxn(btId, batch.id, "bnk_inter", "2026-03-24", -50, `Pend ${i}`),
      );
      state.financial.set(
        ftId,
        makeFinTxn(ftId, btId, "bnk_inter", "2026-03-24", -50, `Pend ${i}`, {
          accounting_status: "pending",
          has_splits: i <= 27,
        }),
      );
      if (i <= 27) {
        state.splits.set(`sp_${i}_1`, {
          id: `sp_${i}_1`,
          entity_id: "ent_1",
          financial_transaction_id: ftId,
          category_id: "cat_1",
          contact_id: null,
          reference: null,
          amount: 30,
          created_at: TS,
          updated_at: TS,
        });
        state.splits.set(`sp_${i}_2`, {
          id: `sp_${i}_2`,
          entity_id: "ent_1",
          financial_transaction_id: ftId,
          category_id: "cat_1",
          contact_id: null,
          reference: null,
          amount: 20,
          created_at: TS,
          updated_at: TS,
        });
      }
    }

    // 36..40: 5 unsynced bank transactions
    for (let i = 36; i <= 40; i++) {
      state.bankTxns.set(
        `bt_${i}`,
        makeBankTxn(`bt_${i}`, batch.id, "bnk_inter", "2026-03-25", 10, `Extrato ${i}`),
      );
    }

    const store = createInMemoryStore(state);
    const analysis = evaluateBatchDeletion((await store.loadDataset(batch))!);
    expect(analysis.isResuming).toBe(true);
    expect(analysis.blockers).toEqual([]);
    expect(analysis.totalBankTxns).toBe(40);
    // 5 legacy pairs (10 entries) + 17 simple + 2 accrual pair + 1 transfer + 1 cancelled-title = 31 entries to permanently delete
    expect(analysis.entriesToDeleteCount).toBe(31);
    expect(analysis.externalTransferCount).toBe(1);

    const result = await executeBatchDeletion(store, batch, {
      reason: "Retomada de exclusão definitiva de lote",
    });

    expect(result).toEqual({
      batchId: batch.id,
      unreconciledMatchesCount: 0,
      unreconciledMovementsCount: 0,
      preservedPreExistingEntriesCount: 0,
      deletedEntriesCount: 31,
      deletedLinesCount: 62,
      skippedAlreadyDeletedCount: 0,
      resetCounterpartiesCount: 1,
      deletedSplitsCount: 4,
      deletedFinancialCount: 35,
      deletedBankCount: 40,
    });

    // ZERO journal entries & lines remain, ZERO reversals created
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
    expect(state.batches.has(batch.id)).toBe(false);
    expect([...state.bankTxns.values()].filter((t) => t.batch_id === batch.id)).toHaveLength(0);
    expect(state.splits.size).toBe(0);

    // Other bank counterparty returned to pending & preserved
    expect(state.bankTxns.has("bt_mp_cp")).toBe(true);
    expect(state.financial.get("ft_bt_mp_cp")?.accounting_status).toBe("pending");
    expect(state.financial.get("ft_bt_mp_cp")?.is_transfer).toBe(false);

    const book = ledger([...state.entries.values()], [...state.lines.values()]);
    expect(book.rows).toHaveLength(0);
    expect(book.invalid).toHaveLength(0);
    const netSummary = summarizeResult(book.rows, state.accounts);
    expect(netSummary.revenue).toBe(0);
    expect(netSummary.expense).toBe(0);
    expect(netSummary.net).toBe(0);
  });
});

describe("Net Reports (Dashboard & DRE) — excluding reversed pairs and netting per account", () => {
  const accounts = new Map<string, AccountRecord>([
    ["acc_bank", makeAccount("acc_bank", "1.01.01", "Banco Inter", 1)],
    ["acc_rev", makeAccount("acc_rev", "3.01.01", "Receita de Vendas", 4)],
    ["acc_exp", makeAccount("acc_exp", "3.02.01", "Despesa Geral", 4)],
  ]);

  it("reports zero Revenue, zero Expense, and zero Result after a full cancellation reversal (preserving full Journal history)", () => {
    const orig = makeEntry("jrn_orig", "2026-03-10", "TESTE MEL RETESTE", 1254.56, {
      status: "reversed",
      reversed_by: "jrn_rev",
    });
    const rev = makeEntry("jrn_rev", "2026-03-10", "Estorno de TESTE MEL RETESTE", 1254.56, {
      origin: "reversal",
      status: "posted",
      reversal_of: "jrn_orig",
    });
    const lines = [
      makeLine("l1", "jrn_orig", 1, "acc_exp", 1254.56, 0),
      makeLine("l2", "jrn_orig", 2, "acc_bank", 0, 1254.56),
      makeLine("l3", "jrn_rev", 1, "acc_bank", 1254.56, 0),
      makeLine("l4", "jrn_rev", 2, "acc_exp", 0, 1254.56),
    ];

    const book = ledger([orig, rev], lines);
    // Diário still retains all 4 lines for auditability
    expect(book.rows).toHaveLength(4);

    // Dashboard & DRE net summary must be strictly zero on both sides
    const summary = summarizeResult(book.rows, accounts);
    expect(summary.revenue).toBe(0);
    expect(summary.expense).toBe(0);
    expect(summary.net).toBe(0);
    expect(summary.lines).toHaveLength(0);
  });

  it("nets active revenues, expenses, and refunds per account while ignoring reversed pairs", () => {
    const entries = [
      makeEntry("j_rev", "2026-03-05", "Venda", 5000),
      makeEntry("j_exp", "2026-03-06", "Aluguel", 1200),
      makeEntry("j_refund", "2026-03-07", "Desconto/Reembolso Aluguel", 200),
      makeEntry("j_cancel", "2026-03-08", "Despesa Cancelada", 1254.56, {
        status: "reversed",
        reversed_by: "j_cancel_rev",
      }),
      makeEntry("j_cancel_rev", "2026-03-08", "Estorno Despesa Cancelada", 1254.56, {
        origin: "reversal",
        reversal_of: "j_cancel",
      }),
    ];
    const lines = [
      makeLine("a1", "j_rev", 1, "acc_bank", 5000, 0),
      makeLine("a2", "j_rev", 2, "acc_rev", 0, 5000),
      makeLine("b1", "j_exp", 1, "acc_exp", 1200, 0),
      makeLine("b2", "j_exp", 2, "acc_bank", 0, 1200),
      // Credit on expense account reduces expense from 1200 to 1000 instead of inflating revenue
      makeLine("c1", "j_refund", 1, "acc_bank", 200, 0),
      makeLine("c2", "j_refund", 2, "acc_exp", 0, 200),
      makeLine("d1", "j_cancel", 1, "acc_exp", 1254.56, 0),
      makeLine("d2", "j_cancel", 2, "acc_bank", 0, 1254.56),
      makeLine("e1", "j_cancel_rev", 1, "acc_bank", 1254.56, 0),
      makeLine("e2", "j_cancel_rev", 2, "acc_exp", 0, 1254.56),
    ];

    const book = ledger(entries, lines);
    const summary = summarizeResult(book.rows, accounts);
    expect(summary.revenue).toBe(500000); // R$ 5.000,00
    expect(summary.expense).toBe(100000); // R$ 1.200,00 - R$ 200,00 = R$ 1.000,00
    expect(summary.net).toBe(400000); // R$ 4.000,00
  });

  it("preserves cross-period reversal when only one side falls inside the filtered window", () => {
    const origFeb = makeEntry("j_feb", "2026-02-25", "Despesa Fev", 300, {
      status: "reversed",
      reversed_by: "j_mar_rev",
    });
    const revMar = makeEntry("j_mar_rev", "2026-03-02", "Estorno em Mar", 300, {
      origin: "reversal",
      reversal_of: "j_feb",
    });
    const lines = [
      makeLine("f1", "j_feb", 1, "acc_exp", 300, 0),
      makeLine("f2", "j_feb", 2, "acc_bank", 0, 300),
      makeLine("m1", "j_mar_rev", 1, "acc_bank", 300, 0),
      makeLine("m2", "j_mar_rev", 2, "acc_exp", 0, 300),
    ];
    const book = ledger([origFeb, revMar], lines);
    const marchOnly = book.rows.filter((r) => r.date >= "2026-03-01" && r.date <= "2026-03-31");
    expect(filterReversedPairs(marchOnly)).toHaveLength(2);
    const summaryMarch = summarizeResult(marchOnly, accounts);
    expect(summaryMarch.net).toBe(30000); // +R$ 300,00 reversal recovery in March
  });
});
