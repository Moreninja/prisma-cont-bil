import { describe, expect, it } from "vitest";
import {
  JournalDeletionBlockedError,
  computeTitleUnlinkUpdates,
  evaluateJournalEntriesDeletion,
  executeJournalEntriesDeletion,
  type JournalDeleteUnit,
  type JournalDeletionDataset,
  type JournalDeletionProgress,
  type JournalDeletionStore,
} from "@/integrations/firebase/journal-delete";
import type { Control } from "@/integrations/firebase/controls";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

const TS = "2026-03-20T12:00:00.000Z";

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
    idempotency_key: null,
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

function makeFinTxn(
  id: string,
  overrides: Partial<FinancialTransactionRecord> = {},
): FinancialTransactionRecord {
  return {
    id,
    entity_id: "ent_1",
    bank_transaction_id: `bt_${id}`,
    bank_account_id: "bnk_1",
    txn_date: "2026-03-10",
    competence_date: "2026-03-10",
    amount: -250,
    currency: "BRL",
    description: "Movimentação",
    contact_id: null,
    category_id: "cat_1",
    reference: null,
    classification_status: "classified",
    accounting_status: "posted",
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

interface InMemoryJournalState {
  entries: Map<string, JournalEntryRecord>;
  lines: Map<string, JournalEntryLineRecord>;
  financial: Map<string, FinancialTransactionRecord>;
  controls: Map<string, Control>;
  audits: Array<{ title: string; details: Record<string, string> }>;
  batchSizes: number[];
  writeCount: number;
}

function createInMemoryJournalStore(
  state: InMemoryJournalState,
  options: { failOnSimpleBatchCall?: number } = {},
): JournalDeletionStore {
  let simpleCalls = 0;

  return {
    async loadDataset(selectedEntryIds: readonly string[]): Promise<JournalDeletionDataset> {
      return {
        selectedEntryIds,
        allEntries: [...state.entries.values()].map((e) => ({ ...e })),
        allLines: [...state.lines.values()].map((l) => ({ ...l })),
        allFinancial: [...state.financial.values()].map((f) => ({ ...f })),
        allControls: [...state.controls.values()].map((c) => ({ ...c, data: { ...c.data } })),
      };
    },

    async deleteSimpleBatch(units: readonly JournalDeleteUnit[]): Promise<{
      deletedEntries: number;
      deletedLines: number;
      skipped: number;
      returnedMovements: number;
    }> {
      simpleCalls += 1;
      const batchEntryCount = units.reduce((acc, u) => acc + u.entries.length, 0);
      state.batchSizes.push(batchEntryCount);
      if (batchEntryCount > 5) {
        throw new Error(`Rule read cap exceeded: ${batchEntryCount} entries in a single batch`);
      }
      if (
        options.failOnSimpleBatchCall !== undefined &&
        simpleCalls === options.failOnSimpleBatchCall
      ) {
        throw new Error("Simulated transient network error during bulk deletion");
      }

      const period = state.controls.get("period")?.date ?? "";
      let deletedEntries = 0;
      let deletedLines = 0;
      let skipped = 0;
      let returnedMovements = 0;

      for (const unit of units) {
        for (const entry of unit.entries) {
          const cur = state.entries.get(entry.id);
          if (!cur) {
            skipped += 1;
            continue;
          }
          if (period && cur.entry_date <= period) {
            throw new Error(`Rule violation: closed period for ${entry.id}`);
          }
          for (const line of unit.linesByEntryId.get(entry.id) ?? []) {
            if (state.lines.has(line.id)) {
              state.lines.delete(line.id);
              deletedLines += 1;
            }
          }
          state.entries.delete(entry.id);
          state.writeCount += 1;
          deletedEntries += 1;
        }
        for (const txn of unit.returnToPendingTxns) {
          const cur = state.financial.get(txn.id);
          if (!cur) continue;
          state.financial.set(txn.id, {
            ...cur,
            classification_status: "pending",
            accounting_status: "pending",
            is_transfer: false,
            transfer_pair_txn_id: null,
            journal_entry_id: null,
          });
          state.writeCount += 1;
          returnedMovements += 1;
        }
      }

      return { deletedEntries, deletedLines, skipped, returnedMovements };
    },

    async deleteTitleLinkedUnit(unit: JournalDeleteUnit): Promise<{
      deletedEntries: number;
      deletedLines: number;
      skipped: number;
      returnedMovements: number;
      deletedDirectMovements: number;
      unlinkedTitles: number;
    }> {
      const period = state.controls.get("period")?.date ?? "";
      const unitEntryIds = new Set(unit.entries.map((e) => e.id));
      let deletedEntries = 0;
      let deletedLines = 0;
      let skipped = 0;

      for (const entry of unit.entries) {
        const cur = state.entries.get(entry.id);
        if (!cur) {
          skipped += 1;
          continue;
        }
        if (period && cur.entry_date <= period) {
          throw new Error(`Rule violation: closed period for ${entry.id}`);
        }
        for (const line of unit.linesByEntryId.get(entry.id) ?? []) {
          if (state.lines.has(line.id)) {
            state.lines.delete(line.id);
            deletedLines += 1;
          }
        }
        state.entries.delete(entry.id);
        state.writeCount += 1;
        deletedEntries += 1;
      }

      const freshPayments: Control[] = [];
      for (const pay of unit.affectedPayments) {
        const cur = state.controls.get(pay.id);
        if (!cur) continue;
        freshPayments.push(cur);
        if (cur.data["cancelled"] !== "1") {
          state.controls.set(pay.id, {
            ...cur,
            data: { ...cur.data, cancelled: "1" },
          });
          state.writeCount += 1;
        }
      }

      const freshTitles = unit.affectedTitles
        .map((t) => state.controls.get(t.id))
        .filter((t): t is Control => Boolean(t));
      const titleUpdates = computeTitleUnlinkUpdates({
        unitEntryIds,
        payments: freshPayments,
        titles: freshTitles,
      });

      let unlinkedTitles = 0;
      for (const t of freshTitles) {
        const upd = titleUpdates.get(t.id);
        if (upd?.changed) {
          state.controls.set(t.id, { ...t, data: upd.nextData });
          state.writeCount += 1;
          unlinkedTitles += 1;
        }
      }

      let deletedDirectMovements = 0;
      for (const txn of unit.directSettlementTxns) {
        const cur = state.financial.get(txn.id);
        if (!cur) continue;
        // Enforce firestore.rules direct-settlement delete invariant: bank_transaction_id == null & paid_* cancelled
        if (cur.bank_transaction_id !== null) {
          throw new Error(`Rule violation: cannot delete bank-backed txn ${txn.id}`);
        }
        const paidCtrl = state.controls.get(`paid_${txn.id}`);
        if (!paidCtrl || paidCtrl.data["cancelled"] !== "1") {
          throw new Error(`Rule violation: paid_${txn.id} must be cancelled before delete`);
        }
        state.financial.delete(txn.id);
        state.writeCount += 1;
        deletedDirectMovements += 1;
      }

      let returnedMovements = 0;
      for (const txn of unit.returnToPendingTxns) {
        const cur = state.financial.get(txn.id);
        if (!cur) continue;
        state.financial.set(txn.id, {
          ...cur,
          classification_status: "pending",
          accounting_status: "pending",
          is_transfer: false,
          transfer_pair_txn_id: null,
          journal_entry_id: null,
        });
        state.writeCount += 1;
        returnedMovements += 1;
      }

      return {
        deletedEntries,
        deletedLines,
        skipped,
        returnedMovements,
        deletedDirectMovements,
        unlinkedTitles,
      };
    },

    async writeAuditSummary(auditTitle: string, auditDetails: Record<string, string>) {
      state.writeCount += 1;
      state.audits.push({ title: auditTitle, details: auditDetails });
    },
  };
}

function emptyState(): InMemoryJournalState {
  return {
    entries: new Map(),
    lines: new Map(),
    financial: new Map(),
    controls: new Map(),
    audits: [],
    batchSizes: [],
    writeCount: 0,
  };
}

describe("Permanent journal entry deletion (individual & bulk, pairs, movements, titles, blockers)", () => {
  it("permanently deletes an individual manual entry and its lines with zero reversals", async () => {
    const state = emptyState();
    state.entries.set(
      "j1",
      makeEntry("j1", "2026-03-10", "Ajuste manual", 420, { origin: "manual" }),
    );
    state.lines.set("j1_l1", makeLine("j1_l1", "j1", 1, "acc_exp", 420, 0));
    state.lines.set("j1_l2", makeLine("j1_l2", "j1", 2, "acc_bank", 0, 420));

    const store = createInMemoryJournalStore(state);
    const res = await executeJournalEntriesDeletion(store, ["j1"]);

    expect(res).toEqual({
      deletedEntriesCount: 1,
      deletedLinesCount: 2,
      skippedAlreadyDeletedCount: 0,
      returnedMovementsCount: 0,
      deletedDirectMovementsCount: 0,
      unlinkedTitlesCount: 0,
    });
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]?.title).toBe("Exclusão definitiva de lançamento");
  });

  it("bulk deletes 12 selected entries across safe chunks (<= 5 entries per batch) and emits progress", async () => {
    const state = emptyState();
    const ids: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const id = `j_${i}`;
      ids.push(id);
      state.entries.set(id, makeEntry(id, "2026-03-12", `Lançamento ${i}`, 100 + i));
      state.lines.set(`${id}_l1`, makeLine(`${id}_l1`, id, 1, "acc_exp", 100 + i, 0));
      state.lines.set(`${id}_l2`, makeLine(`${id}_l2`, id, 2, "acc_bank", 0, 100 + i));
    }

    const store = createInMemoryJournalStore(state);
    const progress: JournalDeletionProgress[] = [];
    const res = await executeJournalEntriesDeletion(store, ids, {
      onProgress: (p) => progress.push(p),
    });

    expect(res.deletedEntriesCount).toBe(12);
    expect(res.deletedLinesCount).toBe(24);
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
    // 12 entries split cleanly into chunks of <= 5 (5 + 5 + 2)
    expect(state.batchSizes).toEqual([5, 5, 2]);
    expect(progress.some((p) => p.phase === "deleting")).toBe(true);
    expect(progress.some((p) => p.phase === "finalizing")).toBe(true);
    expect(state.audits[0]?.title).toBe("Exclusão definitiva de lançamentos em lote");
  });

  it("automatically expands and deletes accrual pair_* siblings and legacy reversed/reversal partners", async () => {
    const state = emptyState();
    // Accrual pair
    state.entries.set(
      "j_comp",
      makeEntry("j_comp", "2026-02-28", "Competência", 800, { idempotency_key: "pair_x" }),
    );
    state.entries.set(
      "j_liq",
      makeEntry("j_liq", "2026-03-05", "Liquidação", 800, { idempotency_key: "pair_x" }),
    );
    state.lines.set("lc1", makeLine("lc1", "j_comp", 1, "acc_exp", 800, 0));
    state.lines.set("lc2", makeLine("lc2", "j_comp", 2, "acc_pay", 0, 800));
    state.lines.set("ll1", makeLine("ll1", "j_liq", 1, "acc_pay", 800, 0));
    state.lines.set("ll2", makeLine("ll2", "j_liq", 2, "acc_bank", 0, 800));

    // Legacy reversed pair
    state.entries.set(
      "j_old_orig",
      makeEntry("j_old_orig", "2026-03-08", "Original legado", 300, {
        status: "reversed",
        reversed_by: "j_old_rev",
      }),
    );
    state.entries.set(
      "j_old_rev",
      makeEntry("j_old_rev", "2026-03-08", "Legado", 300, {
        origin: "reversal",
        reversal_of: "j_old_orig",
      }),
    );
    state.lines.set("lo1", makeLine("lo1", "j_old_orig", 1, "acc_exp", 300, 0));
    state.lines.set("lo2", makeLine("lo2", "j_old_orig", 2, "acc_bank", 0, 300));
    state.lines.set("lr1", makeLine("lr1", "j_old_rev", 1, "acc_bank", 300, 0));
    state.lines.set("lr2", makeLine("lr2", "j_old_rev", 2, "acc_exp", 0, 300));

    const store = createInMemoryJournalStore(state);
    // Select ONLY ONE entry from each pair
    const dataset = await store.loadDataset(["j_comp", "j_old_orig"]);
    const analysis = evaluateJournalEntriesDeletion(dataset);

    expect(analysis.totalEntriesCount).toBe(4);
    expect(analysis.autoIncludedPairEntries.map((e) => e.id).sort()).toEqual([
      "j_liq",
      "j_old_rev",
    ]);

    const res = await executeJournalEntriesDeletion(store, ["j_comp", "j_old_orig"]);
    expect(res.deletedEntriesCount).toBe(4);
    expect(res.deletedLinesCount).toBe(8);
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
  });

  it("returns linked bank financial movement (and transfer counterparty) to pending WITHOUT deleting them", async () => {
    const state = emptyState();
    state.entries.set(
      "j_trf",
      makeEntry("j_trf", "2026-03-14", "Transferência entre bancos", 500, {
        origin: "transfer",
        financial_transaction_id: "ft_a",
      }),
    );
    state.lines.set("lt1", makeLine("lt1", "j_trf", 1, "acc_b2", 500, 0));
    state.lines.set("lt2", makeLine("lt2", "j_trf", 2, "acc_b1", 0, 500));

    state.financial.set(
      "ft_a",
      makeFinTxn("ft_a", {
        amount: -500,
        is_transfer: true,
        transfer_pair_txn_id: "ft_b",
        journal_entry_id: "j_trf",
      }),
    );
    state.financial.set(
      "ft_b",
      makeFinTxn("ft_b", {
        bank_account_id: "bnk_2",
        amount: 500,
        is_transfer: true,
        transfer_pair_txn_id: "ft_a",
        journal_entry_id: "j_trf",
      }),
    );

    const store = createInMemoryJournalStore(state);
    const res = await executeJournalEntriesDeletion(store, ["j_trf"]);

    expect(res.deletedEntriesCount).toBe(1);
    expect(res.returnedMovementsCount).toBe(2);
    expect(res.deletedDirectMovementsCount).toBe(0);
    expect(state.entries.size).toBe(0);
    // Both financial movements are preserved and returned to pending
    for (const id of ["ft_a", "ft_b"]) {
      const f = state.financial.get(id);
      expect(f).toBeDefined();
      expect(f?.accounting_status).toBe("pending");
      expect(f?.classification_status).toBe("pending");
      expect(f?.is_transfer).toBe(false);
      expect(f?.transfer_pair_txn_id).toBeNull();
      expect(f?.journal_entry_id).toBeNull();
    }
  });

  it("automatically unlinks titles when deleting provision, bank-linked settlement, or direct-settlement journal entries", async () => {
    const state = emptyState();
    // Title of R$ 1.000,00 with provision + 2 settlements (bank R$ 600 + direct R$ 400)
    state.controls.set("title_1", {
      id: "title_1",
      kind: "title",
      name: "Fornecedor Alpha",
      date: "2026-03-25",
      amount: -100000,
      data: {
        original: "100000",
        paid: "-100000",
        competence: "2026-03-10",
        provisionEntryId: "je_prov",
        last: "ft_direct",
        lastEntryId: "je_pay_direct",
      },
    });
    state.controls.set("paid_ft_bank", {
      id: "paid_ft_bank",
      kind: "payment",
      name: "Baixa extrato",
      date: "2026-03-15",
      amount: -60000,
      data: { movement: "ft_bank", rows: "title_1", entryId: "je_pay_bank" },
    });
    state.controls.set("paid_ft_direct", {
      id: "paid_ft_direct",
      kind: "payment",
      name: "Baixa direta",
      date: "2026-03-18",
      amount: -40000,
      data: { movement: "ft_direct", rows: "title_1", entryId: "je_pay_direct", direct: "1" },
    });

    state.financial.set(
      "ft_bank",
      makeFinTxn("ft_bank", {
        bank_transaction_id: "btx_1",
        amount: -600,
        journal_entry_id: "je_pay_bank",
      }),
    );
    state.financial.set(
      "ft_direct",
      makeFinTxn("ft_direct", {
        bank_transaction_id: null,
        amount: -400,
        journal_entry_id: "je_pay_direct",
        notes: "Baixa direta do título Fornecedor Alpha",
      }),
    );

    state.entries.set("je_prov", makeEntry("je_prov", "2026-03-10", "Provisão", 1000));
    state.entries.set("je_pay_bank", makeEntry("je_pay_bank", "2026-03-15", "Baixa banco", 600));
    state.entries.set(
      "je_pay_direct",
      makeEntry("je_pay_direct", "2026-03-18", "Baixa direta", 400),
    );
    state.lines.set("lp1", makeLine("lp1", "je_prov", 1, "acc_exp", 1000, 0));
    state.lines.set("lp2", makeLine("lp2", "je_prov", 2, "acc_clr", 0, 1000));
    state.lines.set("lb1", makeLine("lb1", "je_pay_bank", 1, "acc_clr", 600, 0));
    state.lines.set("lb2", makeLine("lb2", "je_pay_bank", 2, "acc_bank", 0, 600));
    state.lines.set("ld1", makeLine("ld1", "je_pay_direct", 1, "acc_clr", 400, 0));
    state.lines.set("ld2", makeLine("ld2", "je_pay_direct", 2, "acc_bank", 0, 400));

    const store = createInMemoryJournalStore(state);

    // 1) Delete only the direct settlement entry -> direct txn deleted, paid becomes -60000
    const res1 = await executeJournalEntriesDeletion(store, ["je_pay_direct"]);
    expect(res1.deletedEntriesCount).toBe(1);
    expect(res1.deletedDirectMovementsCount).toBe(1);
    expect(res1.returnedMovementsCount).toBe(0);
    expect(res1.unlinkedTitlesCount).toBe(1);
    expect(state.financial.has("ft_direct")).toBe(false);
    expect(state.controls.get("paid_ft_direct")?.data["cancelled"]).toBe("1");
    expect(state.controls.get("title_1")?.data["paid"]).toBe("-60000");

    // 2) Delete the bank settlement + provision -> bank txn returned to pending, title paid becomes 0 & provisionEntryId cleared
    const res2 = await executeJournalEntriesDeletion(store, ["je_pay_bank", "je_prov"]);
    expect(res2.deletedEntriesCount).toBe(2);
    expect(res2.returnedMovementsCount).toBe(1);
    expect(res2.deletedDirectMovementsCount).toBe(0);
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
    expect(state.financial.get("ft_bank")?.accounting_status).toBe("pending");
    expect(state.financial.get("ft_bank")?.journal_entry_id).toBeNull();
    expect(state.controls.get("paid_ft_bank")?.data["cancelled"]).toBe("1");
    expect(state.controls.get("title_1")?.data["paid"]).toBe("0");
    expect(state.controls.get("title_1")?.data["provisionEntryId"]).toBe("");
  });

  it("blocks upfront with ZERO writes when any selected entry or paired entry is in a closed period or reconciled", async () => {
    const state = emptyState();
    state.entries.set("j_open", makeEntry("j_open", "2026-03-15", "Em aberto", 100));
    state.entries.set("j_closed", makeEntry("j_closed", "2026-02-20", "Período fechado", 200));
    state.entries.set("j_rec", makeEntry("j_rec", "2026-03-16", "Conciliado", 300));
    state.lines.set("l_o1", makeLine("l_o1", "j_open", 1, "acc_exp", 100, 0));
    state.lines.set("l_o2", makeLine("l_o2", "j_open", 2, "acc_bank", 0, 100));
    state.lines.set("l_c1", makeLine("l_c1", "j_closed", 1, "acc_exp", 200, 0));
    state.lines.set("l_c2", makeLine("l_c2", "j_closed", 2, "acc_bank", 0, 200));
    state.lines.set("l_r1", makeLine("l_r1", "j_rec", 1, "acc_exp", 300, 0));
    state.lines.set("l_r2", makeLine("l_r2", "j_rec", 2, "acc_bank", 0, 300));

    state.controls.set("period", {
      id: "period",
      kind: "period",
      name: "Fechamento",
      date: "2026-02-28",
      amount: 0,
      data: {},
    });
    state.controls.set("lock_l_r2", {
      id: "lock_l_r2",
      kind: "lock",
      name: "Conciliado",
      date: "2026-03-16",
      amount: 0,
      data: { match: "m_1" },
    });

    const store = createInMemoryJournalStore(state);
    let caught: unknown;
    try {
      await executeJournalEntriesDeletion(store, ["j_open", "j_closed", "j_rec"]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(JournalDeletionBlockedError);
    const blockers = (caught as JournalDeletionBlockedError).blockers;
    expect(blockers.some((b) => b.kind === "closed_period")).toBe(true);
    expect(blockers.some((b) => b.kind === "reconciled")).toBe(true);
    // ZERO writes occurred — not even j_open was touched!
    expect(state.writeCount).toBe(0);
    expect(state.entries.size).toBe(3);
  });

  it("resumes cleanly after a mid-way bulk interruption without failing on already-deleted entries", async () => {
    const state = emptyState();
    const ids: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const id = `j_${i}`;
      ids.push(id);
      state.entries.set(id, makeEntry(id, "2026-03-10", `Mov ${i}`, 50));
      state.lines.set(`${id}_1`, makeLine(`${id}_1`, id, 1, "acc_exp", 50, 0));
      state.lines.set(`${id}_2`, makeLine(`${id}_2`, id, 2, "acc_bank", 0, 50));
    }

    // Attempt 1 fails on 2nd chunk (after first 5 entries deleted)
    const failingStore = createInMemoryJournalStore(state, { failOnSimpleBatchCall: 2 });
    await expect(executeJournalEntriesDeletion(failingStore, ids)).rejects.toThrow(
      "Simulated transient network error",
    );
    expect(state.entries.size).toBe(3);

    // Attempt 2 retries the exact same ID list -> cleanly finishes remaining 3 entries
    const healthyStore = createInMemoryJournalStore(state);
    const resumed = await executeJournalEntriesDeletion(healthyStore, ids);
    expect(resumed.deletedEntriesCount).toBe(3);
    expect(resumed.deletedLinesCount).toBe(6);
    expect(state.entries.size).toBe(0);
    expect(state.lines.size).toBe(0);
  });
});
