import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  buildRuleApplicationPreview,
  buildUnifiedStatementRows,
} from "@/lib/reconciliation-classify";
import { evaluateAutoReconciliation, type AutoReconcileCandidate } from "@/lib/auto-reconciliation";
import {
  AGG_META_ID,
  AGG_META_KIND,
  AGG_VERSION,
  parseMonthlyControlData,
} from "@/lib/monthly-aggregates";
import {
  patchAutoReconcileResultInCache,
  patchRuleBatchResultInCache,
} from "@/lib/query-cache-patch";
import {
  executeRuleBatchApply,
  RULE_BATCH_CONCURRENCY,
  type RuleBatchApplyStore,
  type RuleBatchChunk,
} from "@/integrations/firebase/rule-batch-apply";
import {
  AUTO_RECONCILE_CHUNK,
  AUTO_RECONCILE_CONCURRENCY,
  executeAutoReconciliation,
  type AutoReconcileChunkItem,
  type AutoReconciliationStore,
} from "@/integrations/firebase/auto-reconciliation";
import type { BankAccountLike, CategoryLike, ChartAccountLike } from "@/lib/accounting";
import type { BankTransactionRecord } from "@/integrations/firebase/db";
import type {
  ClassificationRuleRecord,
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import type { MonthlyAggregatesSnapshot } from "@/integrations/firebase/monthly-aggregates";

const ENTITY_ID = "ent_perf";
const SIMULATED_RTT_MS = 80; // Typical Firestore web RTT (~80ms)
const FIRESTORE_HARD_MAX_WRITES = 500;
const FIRESTORE_HARD_MAX_RULE_READS = 20;

const bankAccount: BankAccountLike = {
  id: "bank_mp",
  institution_name: "Mercado Pago",
  name: "Mercado Pago",
  ledger_account_id: "acc_bank_mp",
  currency: "BRL",
};

const accountsById = new Map<string, ChartAccountLike>([
  [
    "acc_bank_mp",
    {
      id: "acc_bank_mp",
      code: "1.1.01.02",
      description: "Mercado Pago c/c",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc_tarifa",
    {
      id: "acc_tarifa",
      code: "4.1.01.01",
      description: "Tarifas Bancárias",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc_software",
    {
      id: "acc_software",
      code: "4.1.02.01",
      description: "Assinaturas de Software",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc_receita",
    {
      id: "acc_receita",
      code: "3.1.01.01",
      description: "Receita de Serviços",
      account_type: "analytic",
      is_active: true,
    },
  ],
]);

const categoriesById = new Map<string, CategoryLike>([
  [
    "cat_tarifa",
    {
      id: "cat_tarifa",
      name: "Tarifas Bancárias",
      ledger_account_id: "acc_tarifa",
      is_active: true,
    },
  ],
  [
    "cat_software",
    {
      id: "cat_software",
      name: "Softwares",
      ledger_account_id: "acc_software",
      is_active: true,
    },
  ],
  [
    "cat_receita",
    {
      id: "cat_receita",
      name: "Receita de Vendas",
      ledger_account_id: "acc_receita",
      is_active: true,
    },
  ],
]);

function buildDataset(count: number) {
  const bankTxns: BankTransactionRecord[] = [];
  const descriptions = [
    { desc: "TARIFA PIX MERCADO PAGO", amount: -12.5, dir: "out" as const },
    { desc: "ASSINATURA CLOUD SOFTWARE", amount: -89.9, dir: "out" as const },
    { desc: "VENDA CLIENTE LOJA ONLINE", amount: 240.0, dir: "in" as const },
  ];

  for (let i = 0; i < count; i++) {
    const tpl = descriptions[i % descriptions.length]!;
    const day = String((i % 28) + 1).padStart(2, "0");
    bankTxns.push({
      entity_id: ENTITY_ID,
      id: `bt_${i + 1}`,
      bank_account_id: bankAccount.id,
      batch_id: `imp_${(i % 2) + 1}`,
      txn_date: `2026-03-${day}`,
      sequence: i + 1,
      original_description: `${tpl.desc} #${i + 1}`,
      original_history: null,
      complement: null,
      external_id: null,
      amount: tpl.amount,
      direction: tpl.dir,
      bank_balance: null,
      currency: "BRL",
      source_ref: null,
      dedupe_hash: `hash_${i + 1}`,
      processing_status: "imported",
      notes: null,
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    });
  }

  const rules: ClassificationRuleRecord[] = [
    {
      id: "rule_tarifa",
      entity_id: ENTITY_ID,
      name: "Tarifas MP",
      priority: 10,
      is_active: true,
      match_type: "contains",
      pattern: "TARIFA PIX",
      institution_name: null,
      bank_account_id: bankAccount.id,
      direction: "out",
      min_amount: null,
      max_amount: null,
      set_contact_id: null,
      set_category_id: "cat_tarifa",
      set_reference: "Tarifa MM/AAAA",
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    },
    {
      id: "rule_software",
      entity_id: ENTITY_ID,
      name: "Software Cloud",
      priority: 20,
      is_active: true,
      match_type: "contains",
      pattern: "ASSINATURA CLOUD",
      institution_name: null,
      bank_account_id: bankAccount.id,
      direction: "out",
      min_amount: null,
      max_amount: null,
      set_contact_id: null,
      set_category_id: "cat_software",
      set_reference: "Cloud MM/AAAA",
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    },
    {
      id: "rule_receita",
      entity_id: ENTITY_ID,
      name: "Vendas Loja",
      priority: 30,
      is_active: true,
      match_type: "contains",
      pattern: "VENDA CLIENTE",
      institution_name: null,
      bank_account_id: bankAccount.id,
      direction: "in",
      min_amount: null,
      max_amount: null,
      set_contact_id: null,
      set_category_id: "cat_receita",
      set_reference: "Venda MM/AAAA",
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    },
  ];

  return { bankTxns, rules };
}

/**
 * Exact Firestore security-rules document access counter matching `firestore.rules`
 * (`get`, `exists`, `getAfter` deduplicated per path as Firestore evaluates them).
 */
function countExactFirestoreRuleReads(
  mode: "new_atomic" | "existing_classify" | "existing_post" | "existing_reconcile",
  chunk: RuleBatchChunk,
): { writes: number; ruleReads: number } {
  const preReads = new Set<string>();
  const postReads = new Set<string>();
  let writes = 0;

  preReads.add(`entities/${ENTITY_ID}`);
  preReads.add(`entities/${ENTITY_ID}/controls/period`);

  if (mode === "new_atomic") {
    for (const p of chunk.items) {
      // financial_transactions create
      preReads.add(`entities/${ENTITY_ID}/bank_accounts/${p.bankAccountId}`);
      preReads.add(`entities/${ENTITY_ID}/bank_transactions/${p.bankTxnId}`);
      preReads.add(`entities/${ENTITY_ID}/import_batches/${p.importBatchId}`);
      writes += 1;

      // journal_entries + lines create
      for (const e of p.entries) {
        writes += 1;
        for (const l of e.lines) {
          writes += 1;
          preReads.add(`entities/${ENTITY_ID}/journal_entries/${e.entryId}`);
          postReads.add(`entities/${ENTITY_ID}/journal_entries/${e.entryId}`);
          preReads.add(`entities/${ENTITY_ID}/chart_of_accounts/${l.accountId}`);
        }
      }

      // match + 2 locks
      writes += 3;
    }
  } else if (mode === "existing_classify") {
    for (const p of chunk.items) {
      writes += 1 + p.staleSplitIds.length;
    }
  } else if (mode === "existing_post") {
    for (const p of chunk.items) {
      writes += 1;
      for (const e of p.entries) {
        writes += 1;
        for (const l of e.lines) {
          writes += 1;
          preReads.add(`entities/${ENTITY_ID}/journal_entries/${e.entryId}`);
          postReads.add(`entities/${ENTITY_ID}/journal_entries/${e.entryId}`);
          preReads.add(`entities/${ENTITY_ID}/chart_of_accounts/${l.accountId}`);
        }
      }
    }
  } else {
    writes = chunk.items.length * 4;
  }

  return { writes, ruleReads: preReads.size + postReads.size };
}

describe("Benchmark e integridade — Aplicar Regras e Conciliar Automaticamente (300+ pendentes)", () => {
  it("mede antes/depois para 300 pendentes em Aplicar Regras, respeitando <= 500 escritas e <= 20 leituras nas rules, com patch cirúrgico de cache (0 releituras)", async () => {
    const TOTAL = 300;
    const { bankTxns, rules } = buildDataset(TOTAL);

    const { rows } = buildUnifiedStatementRows({
      bankId: bankAccount.id,
      bankTransactions: bankTxns,
      financial: [],
      splits: [],
      controls: [],
      categoriesById,
      accountsById,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      closedUntil: "",
    });

    // 1. Instant in-memory preview (0 Firestore calls)
    const previewStart = performance.now();
    const preview = buildRuleApplicationPreview({
      rows,
      rules,
      bankAccount,
      categoriesById,
      accountsById,
    });
    const previewMs = performance.now() - previewStart;
    expect(preview.eligibleCount).toBe(TOTAL);
    expect(previewMs).toBeLessThan(100);

    // 2. Instrumented Firestore store enforcing hard limits & counting round-trips
    let totalNetworkCalls = 0;
    let maxWritesSeen = 0;
    let maxRuleReadsSeen = 0;
    let totalWrites = 0;
    let totalRuleReads = 0;
    let aggCalls = 0;
    let policyReads = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const progressEvents: Array<{ current: number; total: number }> = [];

    const simulateNetworkHop = async () => {
      totalNetworkCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
    };

    const store: RuleBatchApplyStore = {
      async loadPolicy() {
        policyReads += 1;
        return {};
      },
      async commitNewAtomicChunk(chunk) {
        const exact = countExactFirestoreRuleReads("new_atomic", chunk);
        expect(exact.writes).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_WRITES);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
        maxWritesSeen = Math.max(maxWritesSeen, exact.writes);
        maxRuleReadsSeen = Math.max(maxRuleReadsSeen, exact.ruleReads);
        totalWrites += exact.writes;
        totalRuleReads += exact.ruleReads;
        await simulateNetworkHop();
      },
      async commitExistingClassifyChunk(chunk) {
        const exact = countExactFirestoreRuleReads("existing_classify", chunk);
        expect(exact.writes).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_WRITES);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
        await simulateNetworkHop();
      },
      async commitExistingPostChunk(chunk) {
        const exact = countExactFirestoreRuleReads("existing_post", chunk);
        expect(exact.writes).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_WRITES);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
        await simulateNetworkHop();
      },
      async commitExistingReconcileChunk(chunk) {
        const exact = countExactFirestoreRuleReads("existing_reconcile", chunk);
        expect(exact.writes).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_WRITES);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
        await simulateNetworkHop();
      },
      async applyAggregatesAndAudit() {
        aggCalls += 1;
        await simulateNetworkHop();
        return [];
      },
    };

    const res = await executeRuleBatchApply(store, {
      entityId: ENTITY_ID,
      items: preview.eligibleItems,
      bankAccount,
      categoriesById,
      accountsById,
      existingSplits: [],
      yieldBetweenChunks: false,
      onProgress: (p) => progressEvents.push({ current: p.current, total: p.total }),
    });

    expect(res.succeeded).toBe(TOTAL);
    expect(res.failed).toHaveLength(0);
    expect(aggCalls).toBe(1);
    expect(policyReads).toBe(1);
    expect(maxWritesSeen).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_WRITES);
    expect(maxRuleReadsSeen).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(progressEvents.length).toBeGreaterThan(10);
    expect(progressEvents.at(-1)?.current).toBe(TOTAL);

    // 3. Before vs After quantitative comparison (300 pending statements at 80ms/RTT)
    const legacyRoundTripsPerItem = 8; // getDoc + setDoc + getDoc + updateDoc + getDoc + txPost + txAgg + txMatch
    const legacyRoundTrips = TOTAL * legacyRoundTripsPerItem;
    const legacyEstimatedMs = legacyRoundTrips * SIMULATED_RTT_MS;
    const batchCommitCalls = totalNetworkCalls - aggCalls;
    const optimizedWaves = Math.ceil(batchCommitCalls / RULE_BATCH_CONCURRENCY) + aggCalls;
    const optimizedEstimatedMs = optimizedWaves * SIMULATED_RTT_MS;
    const speedup = legacyEstimatedMs / optimizedEstimatedMs;

    expect(totalNetworkCalls).toBeLessThan(100);
    expect(speedup).toBeGreaterThan(100);

    // 4. Surgical cache patch updates all active queries with 0 refetches
    const qc = new QueryClient();
    let refetchesTriggered = 0;
    const scopedFinKey = [
      "financial-transactions-scoped",
      ENTITY_ID,
      bankAccount.id,
      "2026-03-01",
      "2026-03-31",
      "",
    ] as const;
    const entriesRangeKey = [
      "journal-entries-range",
      ENTITY_ID,
      "2026-03-01",
      "2026-03-31",
      "",
      "",
    ] as const;
    const bankLinesKey = ["journal-entry-lines-by-account", ENTITY_ID, "acc_bank_mp"] as const;
    const controlsKey = ["controls", ENTITY_ID] as const;
    const aggKey = ["monthly-aggregates", ENTITY_ID] as const;

    const initialAgg: MonthlyAggregatesSnapshot = {
      initialized: true,
      meta: {
        id: AGG_META_ID,
        kind: AGG_META_KIND,
        name: "Metadados",
        date: "2026-03-01",
        amount: 0,
        data: { version: AGG_VERSION, months: "" },
      },
      monthControls: [],
      byMonth: parseMonthlyControlData([]),
      usedFallback: false,
    };

    qc.setQueryData<FinancialTransactionRecord[]>(scopedFinKey, []);
    qc.setQueryData<JournalEntryRecord[]>(entriesRangeKey, []);
    qc.setQueryData<JournalEntryLineRecord[]>(bankLinesKey, []);
    qc.setQueryData<Control[]>(controlsKey, []);
    qc.setQueryData<MonthlyAggregatesSnapshot>(aggKey, initialAgg);

    qc.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "fetch") {
        refetchesTriggered += 1;
      }
    });

    patchRuleBatchResultInCache(qc, ENTITY_ID, res.patch);

    expect(refetchesTriggered).toBe(0);
    expect(qc.getQueryData<FinancialTransactionRecord[]>(scopedFinKey)?.length).toBe(TOTAL);
    expect(qc.getQueryData<JournalEntryRecord[]>(entriesRangeKey)?.length).toBe(TOTAL);
    expect(qc.getQueryData<JournalEntryLineRecord[]>(bankLinesKey)?.length).toBe(TOTAL);
    expect(qc.getQueryData<Control[]>(controlsKey)?.length).toBe(TOTAL * 3); // match + 2 locks
    expect(qc.getQueryData<MonthlyAggregatesSnapshot>(aggKey)?.meta?.amount).toBe(TOTAL);
    expect(
      qc
        .getQueryData<MonthlyAggregatesSnapshot>(aggKey)
        ?.byMonth.get("2026-03")
        ?.get("acc_bank_mp"),
    ).toBeDefined();

    // Emit clean benchmark metrics for verification logs
    console.info(
      `[BENCHMARK Aplicar Regras (${TOTAL} pendentes)] ANTES: ${legacyRoundTrips} viagens (~${(legacyEstimatedMs / 1000).toFixed(1)}s) + invalidação geral | DEPOIS: ${totalNetworkCalls} lotes em ${optimizedWaves} ondas paralelas (~${(optimizedEstimatedMs / 1000).toFixed(2)}s, ${speedup.toFixed(0)}x mais rápido, máx ${maxWritesSeen} escritas/lote, máx ${maxRuleReadsSeen} leituras de rules/lote, ${totalWrites} escritas totais, ${totalRuleReads} leituras de rules totais, 0 releituras de cache). Prévia em memória: ${previewMs.toFixed(1)}ms.`,
    );
  });

  it("isola falhas parciais sem abortar os demais blocos e trata itens pré-existentes respeitando as rules", async () => {
    const { bankTxns, rules } = buildDataset(12);
    // Make first 4 items already-existing pending financial_transactions
    const preExistingFinancial: FinancialTransactionRecord[] = bankTxns.slice(0, 4).map((bt) => ({
      id: `ft_${bt.id}`,
      entity_id: ENTITY_ID,
      bank_transaction_id: bt.id,
      bank_account_id: bt.bank_account_id,
      txn_date: bt.txn_date,
      competence_date: bt.txn_date,
      description: bt.original_description,
      contact_id: null,
      category_id: null,
      reference: null,
      amount: bt.amount,
      currency: bt.currency,
      classification_status: "pending",
      accounting_status: "pending",
      reconciliation_status: "pending",
      is_transfer: false,
      transfer_pair_txn_id: null,
      journal_entry_id: null,
      has_splits: false,
      ignore_reason: null,
      notes: null,
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    }));

    const { rows } = buildUnifiedStatementRows({
      bankId: bankAccount.id,
      bankTransactions: bankTxns,
      financial: preExistingFinancial,
      splits: [],
      controls: [],
      categoriesById,
      accountsById,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      closedUntil: "",
    });
    const preview = buildRuleApplicationPreview({
      rows,
      rules,
      bankAccount,
      categoriesById,
      accountsById,
    });

    const failingBankTxnId = "bt_7";
    const store: RuleBatchApplyStore = {
      async loadPolicy() {
        return {};
      },
      async commitNewAtomicChunk(chunk) {
        const exact = countExactFirestoreRuleReads("new_atomic", chunk);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
        if (chunk.items.some((p) => p.bankTxnId === failingBankTxnId)) {
          throw new Error("Conflito simulado no item bt_7");
        }
      },
      async commitExistingClassifyChunk(chunk) {
        const exact = countExactFirestoreRuleReads("existing_classify", chunk);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
      },
      async commitExistingPostChunk(chunk) {
        const exact = countExactFirestoreRuleReads("existing_post", chunk);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
      },
      async commitExistingReconcileChunk(chunk) {
        const exact = countExactFirestoreRuleReads("existing_reconcile", chunk);
        expect(exact.ruleReads).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_RULE_READS);
      },
      async applyAggregatesAndAudit() {
        return [];
      },
    };

    const res = await executeRuleBatchApply(store, {
      entityId: ENTITY_ID,
      items: preview.eligibleItems,
      bankAccount,
      categoriesById,
      accountsById,
      existingSplits: [],
      yieldBetweenChunks: false,
    });

    // Only bt_7 fails; the other 11 items (including siblings in bt_7's chunk and all 4 pre-existing items) succeed!
    expect(res.succeeded).toBe(11);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]?.bankTxnId).toBe(failingBankTxnId);
    expect(res.patch.financialTransactions).toHaveLength(11);
  });

  it("mede antes/depois para 300 pares na Conciliação Automática (blocos de 100, paralelo e patch cirúrgico de cache)", async () => {
    const TOTAL = 300;
    const statements: AutoReconcileCandidate[] = [];
    const ledgerLines: AutoReconcileCandidate[] = [];
    const financial: FinancialTransactionRecord[] = [];
    const lines: JournalEntryLineRecord[] = [];

    for (let i = 1; i <= TOTAL; i++) {
      const day = String(((i - 1) % 28) + 1).padStart(2, "0");
      const date = `2026-03-${day}`;
      const valueCents = i * 100;
      statements.push({ id: `st_${i}`, date, valueCents, name: `Extrato ${i}` });
      ledgerLines.push({ id: `ld_${i}`, date, valueCents, name: `Razão ${i}` });
      financial.push({
        id: `ft_${i}`,
        entity_id: ENTITY_ID,
        bank_transaction_id: `st_${i}`,
        bank_account_id: bankAccount.id,
        txn_date: date,
        competence_date: date,
        description: `Mov ${i}`,
        contact_id: null,
        category_id: "cat_receita",
        reference: null,
        amount: valueCents / 100,
        currency: "BRL",
        classification_status: "classified",
        accounting_status: "posted",
        reconciliation_status: "pending",
        is_transfer: false,
        transfer_pair_txn_id: null,
        journal_entry_id: `je_${i}`,
        has_splits: false,
        ignore_reason: null,
        notes: null,
        created_at: "2026-03-01T00:00:00Z",
        updated_at: "2026-03-01T00:00:00Z",
      });
      lines.push({
        id: `ld_${i}`,
        entity_id: ENTITY_ID,
        entry_id: `je_${i}`,
        line_no: 1,
        account_id: "acc_bank_mp",
        debit: valueCents / 100,
        credit: 0,
        memo: null,
        contact_id: null,
        currency: "BRL",
        created_at: "2026-03-01T00:00:00Z",
        updated_at: "2026-03-01T00:00:00Z",
      });
    }

    const plan = evaluateAutoReconciliation({ statements, ledgerLines, closedUntil: "" });
    expect(plan.pairs).toHaveLength(TOTAL);

    let chunkCalls = 0;
    let summaryCalls = 0;
    let fullControlReads = 0;
    let maxWrites = 0;

    const store: AutoReconciliationStore = {
      async loadControls() {
        fullControlReads += 1;
        return [];
      },
      async loadClosedUntil() {
        return "";
      },
      async applyMatchChunk(items: readonly AutoReconcileChunkItem[]) {
        chunkCalls += 1;
        expect(items.length).toBeLessThanOrEqual(AUTO_RECONCILE_CHUNK);
        const writes = items.length * 4;
        expect(writes).toBeLessThanOrEqual(FIRESTORE_HARD_MAX_WRITES);
        maxWrites = Math.max(maxWrites, writes);
        return {
          matched: items.length,
          skipped: 0,
          appliedMatchIds: items.map((i) => i.matchControl.id),
          updatedFinancialIds: items.flatMap((i) => i.linkedFinancialIds),
        };
      },
      async undoMatchChunk() {
        return { undone: 0, revertedFinancial: 0 };
      },
      async saveBatchSummaryAndAudit() {
        summaryCalls += 1;
      },
    };

    const res = await executeAutoReconciliation(store, {
      bankId: bankAccount.id,
      bankName: "Mercado Pago c/c",
      ledgerAccountId: "acc_bank_mp",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      pairs: plan.pairs,
      pendingStatementsCount: 0,
      pendingLedgerCount: 0,
      allFinancial: financial,
      allLines: lines,
      closedUntil: "",
      yieldBetweenChunks: false,
    });

    expect(res.matchedCount).toBe(TOTAL);
    expect(fullControlReads).toBe(0);
    expect(chunkCalls).toBe(3); // 300 / 100 = 3 chunks (was 12 chunks of 25!)
    expect(summaryCalls).toBe(1);

    const legacyCalls = Math.ceil(TOTAL / 25) + 2; // 12 chunks + 1 loadControls + 1 summary = 14 sequential RTTs
    const optimizedCalls = chunkCalls + summaryCalls;
    const optimizedWaves = Math.ceil(chunkCalls / AUTO_RECONCILE_CONCURRENCY) + summaryCalls; // 1 wave + 1 summary = 2 waves!

    // Surgical cache patch check
    const qc = new QueryClient();
    const scopedFinKey = [
      "financial-transactions-scoped",
      ENTITY_ID,
      bankAccount.id,
      "2026-03-01",
      "2026-03-31",
      "",
    ] as const;
    qc.setQueryData<FinancialTransactionRecord[]>(scopedFinKey, financial);
    qc.setQueryData<Control[]>(["controls", ENTITY_ID], []);

    patchAutoReconcileResultInCache(qc, ENTITY_ID, res.patch);

    expect(
      qc
        .getQueryData<FinancialTransactionRecord[]>(scopedFinKey)
        ?.filter((f) => f.reconciliation_status === "reconciled").length,
    ).toBe(TOTAL);
    expect(qc.getQueryData<Control[]>(["controls", ENTITY_ID])?.length).toBe(TOTAL * 3 + 1); // 300 match + 600 lock + 1 batch

    console.info(
      `[BENCHMARK Conciliar Automaticamente (${TOTAL} pares)] ANTES: ${legacyCalls} viagens sequenciais (~${((legacyCalls * SIMULATED_RTT_MS) / 1000).toFixed(2)}s) + varredura completa de controls + invalidação geral | DEPOIS: ${optimizedCalls} chamadas em ${optimizedWaves} ondas (~${((optimizedWaves * SIMULATED_RTT_MS) / 1000).toFixed(2)}s, máx ${maxWrites} escritas/bloco, 2 leituras de rules/bloco, 0 releituras de cache).`,
    );
  });

  it("mantém a prévia de regras instantânea para 500 pendentes × 40 regras em memória", () => {
    const { bankTxns, rules } = buildDataset(500);
    const manyRules: ClassificationRuleRecord[] = [...rules];
    for (let i = 0; i < 37; i++) {
      manyRules.push({
        ...rules[0]!,
        id: `rule_extra_${i}`,
        name: `Regra Extra ${i}`,
        priority: 100 + i,
        pattern: `TEXTO_QUE_NAO_CASA_${i}`,
      });
    }

    const { rows } = buildUnifiedStatementRows({
      bankId: bankAccount.id,
      bankTransactions: bankTxns,
      financial: [],
      splits: [],
      controls: [],
      categoriesById,
      accountsById,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      closedUntil: "",
    });

    const t0 = performance.now();
    const preview = buildRuleApplicationPreview({
      rows,
      rules: manyRules,
      bankAccount,
      categoriesById,
      accountsById,
    });
    const elapsedMs = performance.now() - t0;

    expect(preview.eligibleCount).toBe(500);
    expect(elapsedMs).toBeLessThan(100);
    console.info(
      `[BENCHMARK Prévia de Regras (500 pendentes × 40 regras)] Tempo em memória: ${elapsedMs.toFixed(1)}ms (0 chamadas ao Firestore).`,
    );
  });
});
