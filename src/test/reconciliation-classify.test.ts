import { describe, it, expect } from "vitest";
import { NAV_GROUPS } from "@/lib/nav";
import {
  buildRuleApplicationPreview,
  buildUnifiedStatementRows,
  detectBankTransferPairs,
  evaluateBulkUnreconcile,
  evaluateUndoClassification,
  filterStatementRows,
  substituteReferenceTokens,
} from "@/lib/reconciliation-classify";
import type { BankAccountLike, CategoryLike, ChartAccountLike } from "@/lib/accounting";
import type { BankTransactionRecord } from "@/integrations/firebase/db";
import type {
  ClassificationRuleRecord,
  FinancialSplitRecord,
  FinancialTransactionRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";

const bankInter: BankAccountLike = {
  id: "bank-inter",
  institution_name: "Banco Inter",
  name: "Inter PJ",
  ledger_account_id: "acc-inter",
  currency: "BRL",
};

const bankMp: BankAccountLike = {
  id: "bank-mp",
  institution_name: "Mercado Pago",
  name: "Mercado Pago",
  ledger_account_id: "acc-mp",
  currency: "BRL",
};

const accountsById = new Map<string, ChartAccountLike>([
  [
    "acc-inter",
    {
      id: "acc-inter",
      code: "1.01.01",
      description: "Banco Inter",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc-mp",
    {
      id: "acc-mp",
      code: "1.01.02",
      description: "Mercado Pago",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc-tarifa",
    {
      id: "acc-tarifa",
      code: "4.01.01",
      description: "Tarifas Bancárias",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc-vendas",
    {
      id: "acc-vendas",
      code: "3.01.01",
      description: "Receita de Serviços",
      account_type: "analytic",
      is_active: true,
    },
  ],
  [
    "acc-inactive",
    {
      id: "acc-inactive",
      code: "4.99.99",
      description: "Conta Inativa",
      account_type: "analytic",
      is_active: false,
    },
  ],
]);

const categoriesById = new Map<string, CategoryLike>([
  [
    "cat-tarifa",
    {
      id: "cat-tarifa",
      name: "Tarifas Bancárias",
      ledger_account_id: "acc-tarifa",
      is_active: true,
    },
  ],
  [
    "cat-vendas",
    {
      id: "cat-vendas",
      name: "Serviços Prestados",
      ledger_account_id: "acc-vendas",
      is_active: true,
    },
  ],
  [
    "cat-broken",
    { id: "cat-broken", name: "Quebrada", ledger_account_id: "acc-inactive", is_active: true },
  ],
]);

function makeBankTxn(
  overrides: Partial<BankTransactionRecord> & { id: string },
): BankTransactionRecord {
  return {
    entity_id: "ent-1",
    bank_account_id: bankInter.id,
    batch_id: "imp_1",
    txn_date: "2026-03-10",
    sequence: 1,
    original_description: "TARIFA PIX",
    original_history: null,
    complement: null,
    external_id: null,
    amount: -15,
    direction: "out",
    bank_balance: null,
    currency: "BRL",
    source_ref: null,
    dedupe_hash: "hash1234",
    processing_status: "imported",
    notes: null,
    created_at: "2026-03-10T00:00:00Z",
    updated_at: "2026-03-10T00:00:00Z",
    ...overrides,
  };
}

function makeFinTxn(
  overrides: Partial<FinancialTransactionRecord> & { id: string },
): FinancialTransactionRecord {
  return {
    entity_id: "ent-1",
    bank_transaction_id: null,
    bank_account_id: bankInter.id,
    txn_date: "2026-03-10",
    competence_date: "2026-03-10",
    description: "TARIFA PIX",
    contact_id: null,
    category_id: null,
    reference: null,
    amount: -15,
    currency: "BRL",
    classification_status: "pending",
    accounting_status: "pending",
    reconciliation_status: "pending",
    is_transfer: false,
    transfer_pair_txn_id: null,
    journal_entry_id: null,
    has_splits: false,
    ignore_reason: null,
    notes: null,
    created_at: "2026-03-10T00:00:00Z",
    updated_at: "2026-03-10T00:00:00Z",
    ...overrides,
  };
}

function makeRule(
  overrides: Partial<ClassificationRuleRecord> & { id: string; name: string },
): ClassificationRuleRecord {
  return {
    entity_id: "ent-1",
    priority: 100,
    is_active: true,
    match_type: "contains",
    pattern: "TARIFA",
    institution_name: null,
    bank_account_id: null,
    direction: null,
    min_amount: null,
    max_amount: null,
    set_contact_id: null,
    set_category_id: "cat-tarifa",
    set_reference: null,
    created_at: "2026-03-01T00:00:00Z",
    updated_at: "2026-03-01T00:00:00Z",
    ...overrides,
  };
}

describe("Conciliação Bancária unificada — domínio e filtros", () => {
  it("mantém o menu enxuto sem as 7 telas removidas, preservando Conciliação, Relatórios essenciais e Regras em Cadastros", () => {
    const allTos = NAV_GROUPS.flatMap((g) => g.items.map((i) => i.to));
    for (const removed of [
      "/movimentacoes",
      "/classificar",
      "/pagar",
      "/receber",
      "/fluxo",
      "/orcamento",
      "/diario",
      "/razao",
      "/contatos",
    ]) {
      expect(allTos).not.toContain(removed);
    }
    for (const kept of [
      "/dashboard",
      "/conciliacao",
      "/importacoes",
      "/lancamentos",
      "/plano-de-contas",
      "/categorias",
      "/contas-bancarias",
      "/balancete",
      "/dre",
      "/balanco",
      "/configuracoes",
      "/regras-classificacao",
    ]) {
      expect(allTos).toContain(kept);
    }
    const cadastros = NAV_GROUPS.find((g) => g.label === "Cadastros");
    expect(cadastros?.items.some((i) => i.to === "/regras-classificacao")).toBe(true);
  });

  it("classifica corretamente os filtros Pendentes, Classificados, Conciliados e Ignorados + sugestão histórica", () => {
    const bankTxns: BankTransactionRecord[] = [
      makeBankTxn({
        id: "bt-pending",
        txn_date: "2026-03-12",
        original_description: "TARIFA PIX",
        amount: -10,
      }),
      makeBankTxn({
        id: "bt-classified-rec",
        txn_date: "2026-03-11",
        original_description: "TARIFA PIX",
        amount: -12,
      }),
      makeBankTxn({
        id: "bt-legacy-cls",
        txn_date: "2026-03-13",
        original_description: "VENDA LOJA",
        amount: 250,
        direction: "in",
      }),
      makeBankTxn({
        id: "bt-ignored",
        txn_date: "2026-03-14",
        original_description: "AJUSTE INFO",
        amount: -5,
      }),
      makeBankTxn({
        id: "bt-closed",
        txn_date: "2026-03-05",
        original_description: "TARIFA ANTIGA",
        amount: -8,
      }),
    ];

    const financial: FinancialTransactionRecord[] = [
      makeFinTxn({
        id: "ft_bt-classified-rec",
        bank_transaction_id: "bt-classified-rec",
        txn_date: "2026-03-11",
        competence_date: "2026-03-11",
        description: "TARIFA PIX",
        category_id: "cat-tarifa",
        amount: -12,
        classification_status: "classified",
        accounting_status: "posted",
        reconciliation_status: "reconciled",
        journal_entry_id: "jrn-1",
      }),
      makeFinTxn({
        id: "ft_bt-legacy-cls",
        bank_transaction_id: "bt-legacy-cls",
        txn_date: "2026-03-13",
        competence_date: "2026-03-13",
        description: "VENDA LOJA",
        category_id: "cat-vendas",
        amount: 250,
        classification_status: "classified",
        accounting_status: "pending",
        reconciliation_status: "pending",
      }),
      makeFinTxn({
        id: "ft_bt-ignored",
        bank_transaction_id: "bt-ignored",
        txn_date: "2026-03-14",
        competence_date: "2026-03-14",
        description: "AJUSTE INFO",
        amount: -5,
        classification_status: "ignored",
        ignore_reason: "Informativo",
      }),
    ];

    const controls: Control[] = [
      {
        id: "match_cls_1",
        kind: "match",
        name: "Inter PJ",
        date: "2026-03-11",
        amount: -1200,
        data: {
          bank: "bt-classified-rec",
          ledger: "jln-1",
          account: bankInter.id,
          mode: "classify",
        },
      },
    ];

    const { rows, counts } = buildUnifiedStatementRows({
      bankId: bankInter.id,
      bankTransactions: bankTxns,
      financial,
      splits: [] as FinancialSplitRecord[],
      controls,
      categoriesById,
      accountsById,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      closedUntil: "2026-03-05",
    });

    expect(counts.pending).toBe(2); // bt-pending + bt-closed
    expect(counts.classified).toBe(2); // bt-classified-rec + bt-legacy-cls
    expect(counts.reconciled).toBe(1); // bt-classified-rec
    expect(counts.ignored).toBe(1); // bt-ignored

    const pendingRow = rows.find((r) => r.bankTxn.id === "bt-pending")!;
    expect(pendingRow.canClassify).toBe(true);
    expect(pendingRow.suggestedCategoryId).toBe("cat-tarifa");
    expect(pendingRow.suggestedCategoryName).toBe("Tarifas Bancárias");

    const closedRow = rows.find((r) => r.bankTxn.id === "bt-closed")!;
    expect(closedRow.canClassify).toBe(false);
    expect(closedRow.canIgnore).toBe(false);
    expect(closedRow.closedReason).toContain("período encerrado");

    const legacyRow = rows.find((r) => r.bankTxn.id === "bt-legacy-cls")!;
    expect(legacyRow.isLegacyPendingPost).toBe(true);

    const onlyOut = filterStatementRows({
      rows,
      filter: "classified",
      search: "tarifa",
      direction: "out",
    });
    expect(onlyOut.map((r) => r.bankTxn.id)).toEqual(["bt-classified-rec"]);
  });

  it("gera prévia de regras com substituição MM/AAAA, prioridade e bloqueios de período ou categoria inválida", () => {
    expect(substituteReferenceTokens("Tarifa MM/AAAA", "2026-03-15")).toBe("Tarifa 03/2026");

    const bankTxns: BankTransactionRecord[] = [
      makeBankTxn({
        id: "bt-1",
        txn_date: "2026-03-15",
        original_description: "TARIFA TED",
        amount: -18,
      }),
      makeBankTxn({
        id: "bt-2",
        txn_date: "2026-03-02",
        original_description: "TARIFA TED",
        amount: -18,
      }),
      makeBankTxn({
        id: "bt-3",
        txn_date: "2026-03-20",
        original_description: "ASSINATURA X",
        amount: -99,
      }),
    ];

    const { rows } = buildUnifiedStatementRows({
      bankId: bankInter.id,
      bankTransactions: bankTxns,
      financial: [],
      splits: [],
      controls: [],
      categoriesById,
      accountsById,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      closedUntil: "2026-03-05",
    });

    const rules: ClassificationRuleRecord[] = [
      makeRule({
        id: "r-tarifa",
        name: "Tarifas",
        priority: 10,
        pattern: "TARIFA",
        direction: "out",
        set_category_id: "cat-tarifa",
        set_reference: "Tarifa MM/AAAA",
      }),
      makeRule({
        id: "r-broken",
        name: "Assinatura sem conta ativa",
        priority: 20,
        pattern: "ASSINATURA",
        set_category_id: "cat-broken",
      }),
    ];

    const preview = buildRuleApplicationPreview({
      rows,
      rules,
      bankAccount: bankInter,
      categoriesById,
      accountsById,
    });

    expect(preview.eligibleCount).toBe(1);
    expect(preview.eligibleItems[0]!.row.bankTxn.id).toBe("bt-1");
    expect(preview.eligibleItems[0]!.reference).toBe("Tarifa 03/2026");
    expect(preview.blockedCount).toBe(2); // bt-2 (closed period) + bt-3 (inactive ledger account)
  });

  it("detecta transferências entre contas próprias diretamente a partir dos extratos importados", () => {
    const bankTxns: BankTransactionRecord[] = [
      makeBankTxn({
        id: "bt-out",
        bank_account_id: bankInter.id,
        txn_date: "2026-03-10",
        original_description: "PIX ENVIADO MERCADO PAGO",
        amount: -500,
        direction: "out",
      }),
      makeBankTxn({
        id: "bt-in",
        bank_account_id: bankMp.id,
        txn_date: "2026-03-11",
        original_description: "PIX RECEBIDO INTER",
        amount: 500,
        direction: "in",
      }),
    ];

    const pairs = detectBankTransferPairs({
      bankTransactions: bankTxns,
      financial: [],
      banks: [bankInter, bankMp],
      controls: [],
      closedUntil: "",
      focusBankId: bankInter.id,
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
    });

    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.outgoingBank.id).toBe(bankInter.id);
    expect(pairs[0]!.incomingBank.id).toBe(bankMp.id);
    expect(pairs[0]!.amountCents).toBe(50000);
    expect(pairs[0]!.daysDiff).toBe(1);
    expect(pairs[0]!.closedReason).toBeNull();
  });

  it("avalia desfazer classificação com exclusão definitiva (incluindo pares e transferências) e bloqueia período fechado ou título", () => {
    const bt = makeBankTxn({ id: "bt-x", txn_date: "2026-03-12", amount: -100 });
    const fin = makeFinTxn({
      id: "ft_bt-x",
      bank_transaction_id: "bt-x",
      txn_date: "2026-03-12",
      competence_date: "2026-02-28",
      category_id: "cat-tarifa",
      amount: -100,
      classification_status: "classified",
      accounting_status: "posted",
      reconciliation_status: "reconciled",
      journal_entry_id: "jrn-liq",
    });
    const entries: JournalEntryRecord[] = [
      {
        id: "jrn-comp",
        entity_id: "ent-1",
        entry_date: "2026-02-28",
        description: "Competência • TARIFA",
        origin: "financial",
        status: "posted",
        total_debit: 100,
        total_credit: 100,
        idempotency_key: "pair_abc",
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: "ft_bt-x",
        created_at: "2026-03-12T00:00:00Z",
        updated_at: "2026-03-12T00:00:00Z",
      },
      {
        id: "jrn-liq",
        entity_id: "ent-1",
        entry_date: "2026-03-12",
        description: "Liquidação • TARIFA",
        origin: "financial",
        status: "posted",
        total_debit: 100,
        total_credit: 100,
        idempotency_key: "pair_abc",
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: "ft_bt-x",
        created_at: "2026-03-12T00:00:00Z",
        updated_at: "2026-03-12T00:00:00Z",
      },
    ];
    const matchCtrl: Control = {
      id: "match_cls_x",
      kind: "match",
      name: "Inter PJ",
      date: "2026-03-12",
      amount: -10000,
      data: { bank: "bt-x", ledger: "jln-x", account: bankInter.id, mode: "classify" },
    };

    // Open period: includes BOTH pair_* entries and active match
    const okPlan = evaluateUndoClassification({
      bankTxn: bt,
      allFinancial: [fin],
      allEntries: entries,
      allControls: [matchCtrl],
    });
    expect(okPlan.canUndo).toBe(true);
    expect(okPlan.targetEntryIds.sort()).toEqual(["jrn-comp", "jrn-liq"]);
    expect(okPlan.activeMatches.map((m) => m.id)).toEqual(["match_cls_x"]);

    // Closed period covering competence date: blocked upfront
    const closedPlan = evaluateUndoClassification({
      bankTxn: bt,
      allFinancial: [fin],
      allEntries: entries,
      allControls: [
        matchCtrl,
        {
          id: "period",
          kind: "period",
          name: "Fechamento",
          date: "2026-02-28",
          amount: 0,
          data: {},
        },
      ],
    });
    expect(closedPlan.canUndo).toBe(false);
    expect(closedPlan.blockers.some((b) => b.kind === "closed_period")).toBe(true);

    // Active title settlement: blocked upfront
    const titlePlan = evaluateUndoClassification({
      bankTxn: bt,
      allFinancial: [fin],
      allEntries: entries,
      allControls: [
        matchCtrl,
        {
          id: "paid_ft_bt-x",
          kind: "paid",
          name: "Baixa",
          date: "2026-03-12",
          amount: -10000,
          data: { movement: "ft_bt-x" },
        },
      ],
    });
    expect(titlePlan.canUndo).toBe(false);
    expect(titlePlan.blockers.some((b) => b.kind === "title_linked")).toBe(true);
  });

  it("avalia desconciliação em lote (evaluateBulkUnreconcile) nos dois modos, preservando lançamentos pré-existentes e protegendo período fechado", () => {
    const btClassified = makeBankTxn({ id: "bt-cls", txn_date: "2026-03-12", amount: -100 });
    const btManual = makeBankTxn({ id: "bt-man", txn_date: "2026-03-14", amount: -250 });
    const btTransfer = makeBankTxn({ id: "bt-trf-out", txn_date: "2026-03-15", amount: -500 });
    const btTransferCp = makeBankTxn({
      id: "bt-trf-in",
      bank_account_id: bankMp.id,
      txn_date: "2026-03-15",
      amount: 500,
      direction: "in",
    });
    const btClosed = makeBankTxn({ id: "bt-closed", txn_date: "2026-02-20", amount: -80 });

    const financial: FinancialTransactionRecord[] = [
      makeFinTxn({
        id: "ft_bt-cls",
        bank_transaction_id: "bt-cls",
        txn_date: "2026-03-12",
        competence_date: "2026-03-12",
        category_id: "cat-tarifa",
        amount: -100,
        classification_status: "classified",
        accounting_status: "posted",
        reconciliation_status: "reconciled",
        journal_entry_id: "jrn-cls",
      }),
      makeFinTxn({
        id: "ft_bt-man",
        bank_transaction_id: "bt-man",
        txn_date: "2026-03-14",
        competence_date: "2026-03-14",
        amount: -250,
        classification_status: "pending",
        accounting_status: "pending",
        reconciliation_status: "reconciled",
        journal_entry_id: null,
      }),
      makeFinTxn({
        id: "ft_bt-trf-out",
        bank_transaction_id: "bt-trf-out",
        txn_date: "2026-03-15",
        competence_date: "2026-03-15",
        amount: -500,
        is_transfer: true,
        transfer_pair_txn_id: "ft_bt-trf-in",
        classification_status: "classified",
        accounting_status: "posted",
        reconciliation_status: "reconciled",
        journal_entry_id: "jrn-trf",
      }),
      makeFinTxn({
        id: "ft_bt-trf-in",
        bank_transaction_id: "bt-trf-in",
        bank_account_id: bankMp.id,
        txn_date: "2026-03-15",
        competence_date: "2026-03-15",
        amount: 500,
        is_transfer: true,
        transfer_pair_txn_id: "ft_bt-trf-out",
        classification_status: "classified",
        accounting_status: "posted",
        reconciliation_status: "reconciled",
        journal_entry_id: "jrn-trf",
      }),
      makeFinTxn({
        id: "ft_bt-closed",
        bank_transaction_id: "bt-closed",
        txn_date: "2026-02-20",
        competence_date: "2026-02-20",
        category_id: "cat-tarifa",
        amount: -80,
        classification_status: "classified",
        accounting_status: "posted",
        reconciliation_status: "reconciled",
        journal_entry_id: "jrn-closed",
      }),
    ];

    const entries: JournalEntryRecord[] = [
      {
        id: "jrn-cls",
        entity_id: "ent-1",
        entry_date: "2026-03-12",
        description: "Classificado na tela",
        origin: "financial",
        status: "posted",
        total_debit: 100,
        total_credit: 100,
        idempotency_key: null,
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: "ft_bt-cls",
        created_at: "2026-03-12T00:00:00Z",
        updated_at: "2026-03-12T00:00:00Z",
      },
      {
        id: "jrn-preexisting",
        entity_id: "ent-1",
        entry_date: "2026-03-14",
        description: "Lançamento da planilha",
        origin: "manual",
        status: "posted",
        total_debit: 250,
        total_credit: 250,
        idempotency_key: null,
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: null,
        created_at: "2026-03-14T00:00:00Z",
        updated_at: "2026-03-14T00:00:00Z",
      },
      {
        id: "jrn-trf",
        entity_id: "ent-1",
        entry_date: "2026-03-15",
        description: "Transferência",
        origin: "financial",
        status: "posted",
        total_debit: 500,
        total_credit: 500,
        idempotency_key: null,
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: "ft_bt-trf-out",
        created_at: "2026-03-15T00:00:00Z",
        updated_at: "2026-03-15T00:00:00Z",
      },
      {
        id: "jrn-closed",
        entity_id: "ent-1",
        entry_date: "2026-02-20",
        description: "Período fechado",
        origin: "financial",
        status: "posted",
        total_debit: 80,
        total_credit: 80,
        idempotency_key: null,
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: "ft_bt-closed",
        created_at: "2026-02-20T00:00:00Z",
        updated_at: "2026-02-20T00:00:00Z",
      },
    ];

    const lines = [
      {
        id: "jln-cls",
        entity_id: "ent-1",
        entry_id: "jrn-cls",
        line_no: 1,
        account_id: "acc-inter",
        debit: 0,
        credit: 100,
        currency: "BRL",
        memo: null,
        contact_id: null,
        created_at: "2026-03-12T00:00:00Z",
        updated_at: "2026-03-12T00:00:00Z",
      },
      {
        id: "jln-pre",
        entity_id: "ent-1",
        entry_id: "jrn-preexisting",
        line_no: 1,
        account_id: "acc-inter",
        debit: 0,
        credit: 250,
        currency: "BRL",
        memo: null,
        contact_id: null,
        created_at: "2026-03-14T00:00:00Z",
        updated_at: "2026-03-14T00:00:00Z",
      },
      {
        id: "jln-trf-1",
        entity_id: "ent-1",
        entry_id: "jrn-trf",
        line_no: 1,
        account_id: "acc-inter",
        debit: 0,
        credit: 500,
        currency: "BRL",
        memo: null,
        contact_id: null,
        created_at: "2026-03-15T00:00:00Z",
        updated_at: "2026-03-15T00:00:00Z",
      },
      {
        id: "jln-trf-2",
        entity_id: "ent-1",
        entry_id: "jrn-trf",
        line_no: 2,
        account_id: "acc-mp",
        debit: 500,
        credit: 0,
        currency: "BRL",
        memo: null,
        contact_id: null,
        created_at: "2026-03-15T00:00:00Z",
        updated_at: "2026-03-15T00:00:00Z",
      },
      {
        id: "jln-closed",
        entity_id: "ent-1",
        entry_id: "jrn-closed",
        line_no: 1,
        account_id: "acc-inter",
        debit: 0,
        credit: 80,
        currency: "BRL",
        memo: null,
        contact_id: null,
        created_at: "2026-02-20T00:00:00Z",
        updated_at: "2026-02-20T00:00:00Z",
      },
    ];

    const controls: Control[] = [
      {
        id: "period",
        kind: "period",
        name: "Fechamento",
        date: "2026-02-28",
        amount: 0,
        data: {},
      },
      {
        id: "m-cls",
        kind: "match",
        name: "Classificado",
        date: "2026-03-12",
        amount: -10000,
        data: { bank: "bt-cls", ledger: "jln-cls", account: bankInter.id, mode: "classify" },
      },
      {
        id: "m-man",
        kind: "match",
        name: "Manual",
        date: "2026-03-14",
        amount: -25000,
        data: { bank: "bt-man", ledger: "jln-pre", account: bankInter.id, mode: "manual" },
      },
      {
        id: "m-trf-out",
        kind: "match",
        name: "Transferência saída",
        date: "2026-03-15",
        amount: -50000,
        data: { bank: "bt-trf-out", ledger: "jln-trf-1", account: bankInter.id, mode: "transfer" },
      },
      {
        id: "m-trf-in",
        kind: "match",
        name: "Transferência entrada",
        date: "2026-03-15",
        amount: 50000,
        data: { bank: "bt-trf-in", ledger: "jln-trf-2", account: bankMp.id, mode: "transfer" },
      },
      {
        id: "m-closed",
        kind: "match",
        name: "Fechado",
        date: "2026-02-20",
        amount: -8000,
        data: { bank: "bt-closed", ledger: "jln-closed", account: bankInter.id, mode: "classify" },
      },
    ];

    const { rows } = buildUnifiedStatementRows({
      bankId: bankInter.id,
      bankTransactions: [btClassified, btManual, btTransfer, btTransferCp, btClosed],
      financial,
      splits: [],
      controls,
      categoriesById,
      accountsById,
      periodStart: "2026-02-01",
      periodEnd: "2026-03-31",
      closedUntil: "2026-02-28",
    });

    const filteredReconciledRows = rows.filter((r) => r.isReconciled);
    const periodMatchesForBank = controls.filter(
      (c) => c.kind === "match" && c.data["account"] === bankInter.id,
    );

    const plan = evaluateBulkUnreconcile({
      bankId: bankInter.id,
      filteredReconciledRows,
      periodMatchesForBank,
      hasExtraRowFilter: false,
      allFinancial: financial,
      allEntries: entries,
      allLines: lines,
      allControls: controls,
      closedUntil: "2026-02-28",
    });

    expect(plan.eligibleMatches.map((m) => m.id).sort()).toEqual(["m-cls", "m-man", "m-trf-out"]);
    expect(plan.transferCounterpartyMatches.map((m) => m.id)).toEqual(["m-trf-in"]);
    expect(plan.blockedMatches.map((b) => b.matchId)).toEqual(["m-closed"]);
    expect(plan.reconciledStatementsCount).toBe(3);
    expect(plan.generatedEntryIdsToDelete.sort()).toEqual(["jrn-cls", "jrn-trf"]);
    expect(plan.preservedPreExistingEntriesCount).toBe(1); // jrn-preexisting preserved!
    expect(plan.externalTransferCounterpartiesCount).toBe(1);
    expect(plan.generatedFinancialIdsToReset.sort()).toEqual([
      "ft_bt-cls",
      "ft_bt-trf-in",
      "ft_bt-trf-out",
    ]);
    expect(plan.unreconcileOnlyFinancialIds.sort()).toEqual([
      "ft_bt-cls",
      "ft_bt-man",
      "ft_bt-trf-out",
    ]);
  });
});
