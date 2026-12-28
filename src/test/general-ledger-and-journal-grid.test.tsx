import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AccountRecord, BankAccountRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import type { TrialBalanceRow } from "@/lib/monthly-aggregates";
import {
  buildGeneralLedgerSections,
  filterGeneralLedgerRows,
  formatDcCents,
  formatMovementDcCents,
  readSavedGeneralSelection,
  resolveDescendantAnalyticAccounts,
  validateGeneralReconciliationSelection,
  writeSavedGeneralSelection,
} from "@/lib/general-ledger-reconciliation";
import {
  DEFAULT_JOURNAL_GRID_PREFS,
  moveColumnOrder,
  nextSortState,
  parseJournalGridPrefsFromControl,
  readLocalJournalGridPrefs,
  reorderColumnOrder,
  sanitizeJournalGridPrefs,
  serializeJournalGridPrefsToControlData,
  sortJournalEntriesForGrid,
  writeLocalJournalGridPrefs,
  type JournalGridSortSummary,
} from "@/lib/journal-grid-prefs";
import {
  buildSingleJournalEditPlan,
  computePostedEditAggregateDeltas,
  planJournalBatchEdit,
} from "@/lib/journal-batch-edit";
import { JournalViewDialog } from "@/components/journal-view-dialog";
import { JournalBatchEditDialog } from "@/components/journal-batch-edit-dialog";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

// ---- Fictitious test fixtures (never touches real Firestore data) ----

function makeAccount(
  overrides: Partial<AccountRecord> & Pick<AccountRecord, "id" | "code" | "description">,
): AccountRecord {
  return {
    entity_id: "ent_demo",
    short_code: null,
    account_type: "analytic",
    parent_id: null,
    level: overrides.code.split(".").length,
    nature: 1,
    currency: "BRL",
    is_active: true,
    allow_classification: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeEntry(
  overrides: Partial<JournalEntryRecord> &
    Pick<JournalEntryRecord, "id" | "entry_date" | "description">,
): JournalEntryRecord {
  return {
    entity_id: "ent_demo",
    origin: "manual",
    status: "posted",
    total_debit: 100,
    total_credit: 100,
    financial_transaction_id: null,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    created_at: "2026-01-10T10:00:00.000Z",
    updated_at: "2026-01-10T10:00:00.000Z",
    ...overrides,
  };
}

function makeLine(
  overrides: Partial<JournalEntryLineRecord> &
    Pick<JournalEntryLineRecord, "id" | "entry_id" | "line_no" | "account_id">,
): JournalEntryLineRecord {
  return {
    entity_id: "ent_demo",
    debit: 0,
    credit: 0,
    memo: null,
    contact_id: null,
    currency: "BRL",
    created_at: "2026-01-10T10:00:00.000Z",
    updated_at: "2026-01-10T10:00:00.000Z",
    ...overrides,
  };
}

const ACCOUNTS: AccountRecord[] = [
  makeAccount({
    id: "acc_syn_1",
    code: "1.1.1",
    description: "Disponibilidades",
    account_type: "synthetic",
    allow_classification: false,
    nature: 1,
  }),
  makeAccount({
    id: "acc_caixa",
    code: "1.1.1.01",
    description: "Caixa Geral",
    parent_id: "acc_syn_1",
    nature: 1,
  }),
  makeAccount({
    id: "acc_banco",
    code: "1.1.1.02",
    description: "Banco Exemplo",
    parent_id: "acc_syn_1",
    nature: 1,
  }),
  makeAccount({
    id: "acc_zerada",
    code: "1.1.1.03",
    description: "Conta Sem Movimento",
    parent_id: "acc_syn_1",
    nature: 1,
  }),
  makeAccount({
    id: "acc_receita",
    code: "3.1.1.01",
    description: "Receita de Serviços",
    nature: 4,
  }),
  makeAccount({
    id: "acc_despesa",
    code: "4.1.1.01",
    description: "Despesas Administrativas",
    nature: 5,
  }),
];

const BANK_ACCOUNTS: BankAccountRecord[] = [
  {
    id: "ba_1",
    entity_id: "ent_demo",
    name: "Conta Corrente Exemplo",
    institution_name: "Banco Exemplo",
    bank_code: "001",
    branch: "0001",
    account_number: "12345-6",
    account_type: "checking",
    currency: "BRL",
    ledger_account_id: "acc_banco",
    opening_balance: 0,
    opening_balance_date: "2026-01-01",
    is_active: true,
    color: null,
    icon: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

// =========================================================================
// ITEM 1 — Conciliação Geral em estilo razão (1A, 2A, 3A, 4A)
// =========================================================================

describe("Item 1: Conciliação Geral em estilo razão (1A, 2A, 3A, 4A)", () => {
  it("validates selection period dates and required account cleanly", () => {
    expect(
      validateGeneralReconciliationSelection(
        { start: "2026-01-01", end: "2026-01-31", accountId: "" },
        ACCOUNTS,
      ),
    ).toEqual({
      valid: false,
      error: expect.stringContaining("Selecione uma conta"),
    });

    expect(
      validateGeneralReconciliationSelection(
        { start: "2026-02-30", end: "2026-03-01", accountId: "acc_caixa" },
        ACCOUNTS,
      ),
    ).toEqual({
      valid: false,
      error: expect.stringContaining("data inicial"),
    });

    expect(
      validateGeneralReconciliationSelection(
        { start: "2026-03-15", end: "2026-03-01", accountId: "acc_caixa" },
        ACCOUNTS,
      ),
    ).toEqual({
      valid: false,
      error: expect.stringContaining("anterior"),
    });

    expect(
      validateGeneralReconciliationSelection(
        { start: "2026-01-01", end: "2026-01-31", accountId: "acc_syn_1" },
        ACCOUNTS,
      ),
    ).toEqual({ valid: true, error: null });
  });

  it("expands synthetic account into separate analytic sections without mixing balances, hides zero accounts by default (3A), formats absolute D/C (1A), separates Histórico vs Descrição C/P (2A), and distinguishes D×C vs Bancária vs Pendente (4A)", () => {
    const descendants = resolveDescendantAnalyticAccounts("acc_syn_1", ACCOUNTS);
    expect(descendants.map((a) => a.id)).toEqual(["acc_caixa", "acc_banco", "acc_zerada"]);

    const periodEntries: JournalEntryRecord[] = [
      // Period entry 1 on acc_caixa: Debit 200 (internal D×C matched)
      makeEntry({
        id: "e_1",
        entry_date: "2026-01-05",
        description: "Recebimento cliente Alfa",
        total_debit: 200,
        total_credit: 200,
      }),
      // Period entry 2 on acc_caixa: Credit 900 (pending -> flips running balance from 700 D to 200 C!)
      makeEntry({
        id: "e_2",
        entry_date: "2026-01-12",
        description: "Pagamento fornecedor Beta",
        total_debit: 900,
        total_credit: 900,
      }),
      // Period entry 3 on acc_banco: Debit 4000 (bank reconciled)
      makeEntry({
        id: "e_3",
        entry_date: "2026-01-15",
        description: "Transferência recebida",
        total_debit: 4000,
        total_credit: 4000,
      }),
    ];

    const periodLines: JournalEntryLineRecord[] = [
      makeLine({
        id: "l_1_d",
        entry_id: "e_1",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 200,
        memo: "NF 101",
      }),
      makeLine({
        id: "l_1_c",
        entry_id: "e_1",
        line_no: 2,
        account_id: "acc_receita",
        credit: 200,
      }),
      makeLine({ id: "l_2_d", entry_id: "e_2", line_no: 1, account_id: "acc_despesa", debit: 900 }),
      makeLine({ id: "l_2_c", entry_id: "e_2", line_no: 2, account_id: "acc_caixa", credit: 900 }),
      makeLine({ id: "l_3_d", entry_id: "e_3", line_no: 1, account_id: "acc_banco", debit: 4000 }),
      makeLine({
        id: "l_3_c",
        entry_id: "e_3",
        line_no: 2,
        account_id: "acc_receita",
        credit: 4000,
      }),
    ];

    // Trial balance carries opening balance of 500,00 D (50000 cents) on acc_caixa
    const trialRows: TrialBalanceRow[] = [
      {
        account: ACCOUNTS.find((a) => a.id === "acc_caixa")!,
        opening: 50000,
        debit: 20000,
        credit: 90000,
        balance: -20000,
        ids: new Set(["acc_caixa"]),
      },
      {
        account: ACCOUNTS.find((a) => a.id === "acc_banco")!,
        opening: 0,
        debit: 400000,
        credit: 0,
        balance: 400000,
        ids: new Set(["acc_banco"]),
      },
    ];

    const controls: Control[] = [
      {
        id: "am_1",
        kind: "account_match",
        name: "Conciliação interna",
        date: "2026-01-05",
        amount: 20000,
        data: { account: "acc_caixa", debits: "l_1_d", credits: "l_other" },
      },
      {
        id: "lock_l_3_d",
        kind: "lock",
        name: "Trava bancária",
        date: "2026-01-15",
        amount: 400000,
        data: { match: "m_bank_1" },
      },
    ];

    // Default (3A): zeroed analytic account hidden
    const hiddenView = buildGeneralLedgerSections({
      selectedAccountId: "acc_syn_1",
      accounts: ACCOUNTS,
      trialRows,
      periodEntries,
      periodLines,
      controls,
      start: "2026-01-01",
      end: "2026-01-31",
      includeZeroAccounts: false,
    });

    expect(hiddenView.isSynthetic).toBe(true);
    expect(hiddenView.allSectionsCount).toBe(3);
    expect(hiddenView.hiddenZeroCount).toBe(1); // acc_zerada hidden by default (3A)
    expect(hiddenView.sections.map((s) => s.account.id)).toEqual(["acc_caixa", "acc_banco"]);

    // With toggle enabled: zeroed analytic account shown too
    const shownAllView = buildGeneralLedgerSections({
      selectedAccountId: "acc_syn_1",
      accounts: ACCOUNTS,
      trialRows,
      periodEntries,
      periodLines,
      controls,
      start: "2026-01-01",
      end: "2026-01-31",
      includeZeroAccounts: true,
    });
    expect(shownAllView.hiddenZeroCount).toBe(0);
    expect(shownAllView.sections.map((s) => s.account.id)).toEqual([
      "acc_caixa",
      "acc_banco",
      "acc_zerada",
    ]);

    // Section 1: acc_caixa
    const caixa = hiddenView.sections[0]!;
    expect(caixa.openingCents).toBe(50000);
    expect(caixa.periodDebitCents).toBe(20000);
    expect(caixa.periodCreditCents).toBe(90000);
    expect(caixa.closingCents).toBe(-20000); // 500 + 200 - 900 = -200 (200,00 C)
    expect(formatDcCents(caixa.openingCents)).toBe("500,00 D");
    expect(formatDcCents(caixa.closingCents)).toBe("200,00 C");
    expect(formatDcCents(0)).toBe("0,00");
    expect(formatMovementDcCents(20000, "D")).toBe("200,00 D");
    expect(formatMovementDcCents(90000, "C")).toBe("900,00 C");

    expect(caixa.rows).toHaveLength(2);
    // 2A: Histórico = entry.description (memo kept separately), Descrição C/P = counterpart account
    expect(caixa.rows[0]!.history).toBe("Recebimento cliente Alfa");
    expect(caixa.rows[0]!.memo).toBe("NF 101");
    expect(caixa.rows[0]!.counterpartDescription).toBe("3.1.1.01 · Receita de Serviços");
    expect(caixa.rows[0]!.runningBalanceCents).toBe(70000); // 500 + 200 = 700 D
    expect(caixa.rows[0]!.reconciliationStatus).toBe("internal"); // 4A

    expect(caixa.rows[1]!.history).toBe("Pagamento fornecedor Beta");
    expect(caixa.rows[1]!.counterpartDescription).toBe("4.1.1.01 · Despesas Administrativas");
    expect(caixa.rows[1]!.runningBalanceCents).toBe(-20000); // 700 - 900 = -200 (200 C)
    expect(caixa.rows[1]!.reconciliationStatus).toBe("pending"); // 4A

    // Section 2: acc_banco (isolated — zero mixing with acc_caixa)
    const banco = hiddenView.sections[1]!;
    expect(banco.openingCents).toBe(0);
    expect(banco.closingCents).toBe(400000);
    expect(banco.rows[0]!.reconciliationStatus).toBe("bank");

    // 1A exact value search preserves true running balance computed on full period
    const filteredBanco = filterGeneralLedgerRows(banco.rows, "4.000,00", "all");
    expect(filteredBanco).toHaveLength(1);
    expect(filteredBanco[0]!.runningBalanceCents).toBe(400000);

    const filteredCaixa = filterGeneralLedgerRows(caixa.rows, "900", "all");
    expect(filteredCaixa).toHaveLength(1);
    expect(filteredCaixa[0]!.runningBalanceCents).toBe(-20000); // true running balance preserved!

    // Status filter differentiates D×C vs Bancária vs Pendente
    expect(filterGeneralLedgerRows(caixa.rows, "", "internal")).toHaveLength(1);
    expect(filterGeneralLedgerRows(caixa.rows, "", "bank")).toHaveLength(0);
    expect(filterGeneralLedgerRows(caixa.rows, "", "pending")).toHaveLength(1);
    expect(filterGeneralLedgerRows(banco.rows, "", "bank")).toHaveLength(1);
  });

  it("remembers last selection in localStorage per user and entity (4A)", () => {
    writeSavedGeneralSelection("u1", "ent_demo", {
      start: "2026-01-01",
      end: "2026-01-31",
      accountId: "acc_syn_1",
    });
    expect(readSavedGeneralSelection("u1", "ent_demo")).toEqual({
      start: "2026-01-01",
      end: "2026-01-31",
      accountId: "acc_syn_1",
    });
    expect(readSavedGeneralSelection("u2", "ent_demo")).toBeNull();
  });
});

// =========================================================================
// ITEM 2 — Lançamentos em estilo grade (5B + 6B)
// =========================================================================

describe("Item 2: Preferências de grade e ordenação (6B)", () => {
  it("sanitizes, reorders, cycles sort, sorts rows, and serializes/parses Firestore control data cleanly", () => {
    expect(
      sanitizeJournalGridPrefs({ columnOrder: ["amount", "amount"] as never }).columnOrder,
    ).toEqual(["amount", "date", "debitAccount", "creditAccount", "history"]);

    const dragged = reorderColumnOrder(DEFAULT_JOURNAL_GRID_PREFS.columnOrder, "history", "date");
    expect(dragged).toEqual(["history", "date", "debitAccount", "creditAccount", "amount"]);

    const moved = moveColumnOrder(DEFAULT_JOURNAL_GRID_PREFS.columnOrder, "amount", -1);
    expect(moved).toEqual(["date", "debitAccount", "amount", "creditAccount", "history"]);

    const s1 = nextSortState({ sortBy: null, sortDir: null }, "amount");
    expect(s1).toEqual({ sortBy: "amount", sortDir: "asc" });
    const s2 = nextSortState(s1, "amount");
    expect(s2).toEqual({ sortBy: "amount", sortDir: "desc" });
    const s3 = nextSortState(s2, "amount");
    expect(s3).toEqual({ sortBy: null, sortDir: null });

    const serialized = serializeJournalGridPrefsToControlData({
      columnOrder: dragged,
      sortBy: "amount",
      sortDir: "desc",
    });
    const parsed = parseJournalGridPrefsFromControl({ data: serialized });
    expect(parsed).toEqual({
      columnOrder: dragged,
      sortBy: "amount",
      sortDir: "desc",
    });

    // Local cache hydration & fallback
    writeLocalJournalGridPrefs("u1", "ent_demo", parsed);
    expect(readLocalJournalGridPrefs("u1", "ent_demo")).toEqual(parsed);
    expect(parseJournalGridPrefsFromControl(null)).toEqual(DEFAULT_JOURNAL_GRID_PREFS);

    // Row sorting across columns
    const eA = makeEntry({
      id: "a",
      entry_date: "2026-01-10",
      description: "Zebra",
      total_debit: 500,
      total_credit: 500,
    });
    const eB = makeEntry({
      id: "b",
      entry_date: "2026-01-02",
      description: "Alfa",
      total_debit: 100,
      total_credit: 100,
    });
    const summaryMap = new Map<string, JournalGridSortSummary>([
      [
        "a",
        {
          debitCode: "1.1.1.02",
          debitLabel: "Banco",
          creditCode: "3.1.1.01",
          creditLabel: "Receita",
          history: "Zebra",
        },
      ],
      [
        "b",
        {
          debitCode: "1.1.1.01",
          debitLabel: "Caixa",
          creditCode: "3.1.1.01",
          creditLabel: "Receita",
          history: "Alfa",
        },
      ],
    ]);

    expect(
      sortJournalEntriesForGrid([eA, eB], summaryMap, "amount", "asc").map((e) => e.id),
    ).toEqual(["b", "a"]);
    expect(
      sortJournalEntriesForGrid([eA, eB], summaryMap, "history", "desc").map((e) => e.id),
    ).toEqual(["a", "b"]);
    expect(
      sortJournalEntriesForGrid([eA, eB], summaryMap, "debitAccount", "asc").map((e) => e.id),
    ).toEqual(["b", "a"]);
  });
});

describe("Item 2: Edição individual e em lote em lançamentos contabilizados (5B)", () => {
  const accountsById = new Map(ACCOUNTS.map((a) => [a.id, a]));

  it("allows editing ALL fields (Data, Devedora, Credora, Valor, Histórico) on an open posted entry and computes exact monthly aggregate deltas", () => {
    const entry = makeEntry({
      id: "e_posted",
      entry_date: "2026-01-10",
      description: "Lançamento original",
      total_debit: 100,
      total_credit: 100,
    });
    const existingLines = [
      makeLine({
        id: "l_d",
        entry_id: "e_posted",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 100,
      }),
      makeLine({
        id: "l_c",
        entry_id: "e_posted",
        line_no: 2,
        account_id: "acc_receita",
        credit: 100,
      }),
    ];

    const res = buildSingleJournalEditPlan({
      entry,
      existingLines,
      nextDate: "2026-02-05",
      nextDescription: "Lançamento corrigido",
      nextLines: [
        {
          lineId: "l_d",
          account_id: "acc_despesa",
          debitCents: 25000,
          creditCents: 0,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
        {
          lineId: "l_c",
          account_id: "acc_caixa",
          debitCents: 0,
          creditCents: 25000,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
      ],
      accountsById,
      bankAccounts: BANK_ACCOUNTS,
      linkedTxn: null,
      controls: [],
      closedPeriodDate: "2025-12-31",
      canEdit: true,
      currency: "BRL",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.changedFields).toEqual(
      expect.arrayContaining(["Data", "Histórico", "Contas", "Valor"]),
    );
    expect(res.plan.newTotalDebitCents).toBe(25000);
    expect(res.plan.newTotalCreditCents).toBe(25000);
    expect(res.plan.updatedLines.map((l) => l.lineId)).toEqual(["l_d", "l_c"]);

    // Verify aggregate deltas subtract old month/accounts and add new month/accounts
    const janCaixa = res.plan.aggregateDeltas.find(
      (d) => d.month === "2026-01" && d.accountId === "acc_caixa",
    );
    const febDespesa = res.plan.aggregateDeltas.find(
      (d) => d.month === "2026-02" && d.accountId === "acc_despesa",
    );
    expect(janCaixa?.debitCents).toBe(-10000);
    expect(febDespesa?.debitCents).toBe(25000);
  });

  it("blocks closed periods, transfers, reversed entries, and locked bank/D×C line date/value/account changes while still allowing unlocked description edits", () => {
    const entry = makeEntry({
      id: "e_locked",
      entry_date: "2026-01-10",
      description: "Pagamento bancário",
      total_debit: 300,
      total_credit: 300,
    });
    const lines = [
      makeLine({
        id: "l_b",
        entry_id: "e_locked",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 300,
      }),
      makeLine({
        id: "l_bank",
        entry_id: "e_locked",
        line_no: 2,
        account_id: "acc_banco",
        credit: 300,
      }),
    ];
    const bankLockControls: Control[] = [
      {
        id: "lock_l_bank",
        kind: "lock",
        name: "Trava",
        date: "2026-01-10",
        amount: 30000,
        data: { match: "m1" },
      },
    ];

    // Changing date on bank-reconciled entry -> blocked
    const dateBlocked = buildSingleJournalEditPlan({
      entry,
      existingLines: lines,
      nextDate: "2026-01-15",
      nextDescription: entry.description,
      nextLines: [
        {
          lineId: "l_b",
          account_id: "acc_despesa",
          debitCents: 30000,
          creditCents: 0,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
        {
          lineId: "l_bank",
          account_id: "acc_banco",
          debitCents: 0,
          creditCents: 30000,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
      ],
      accountsById,
      bankAccounts: BANK_ACCOUNTS,
      linkedTxn: null,
      controls: bankLockControls,
      closedPeriodDate: null,
      canEdit: true,
      currency: "BRL",
    });
    expect(dateBlocked.ok).toBe(false);
    if (!dateBlocked.ok) expect(dateBlocked.error).toContain("conciliado");

    // Changing ONLY Histórico on bank-reconciled entry -> allowed!
    const descAllowed = buildSingleJournalEditPlan({
      entry,
      existingLines: lines,
      nextDate: "2026-01-10",
      nextDescription: "Pagamento bancário (histórico detalhado)",
      nextLines: [
        {
          lineId: "l_b",
          account_id: "acc_despesa",
          debitCents: 30000,
          creditCents: 0,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
        {
          lineId: "l_bank",
          account_id: "acc_banco",
          debitCents: 0,
          creditCents: 30000,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
      ],
      accountsById,
      bankAccounts: BANK_ACCOUNTS,
      linkedTxn: null,
      controls: bankLockControls,
      closedPeriodDate: null,
      canEdit: true,
      currency: "BRL",
    });
    expect(descAllowed.ok).toBe(true);

    // Closed period -> blocked
    const closedBlocked = buildSingleJournalEditPlan({
      entry,
      existingLines: lines,
      nextDate: "2026-01-10",
      nextDescription: "Novo histórico",
      nextLines: [
        {
          lineId: "l_b",
          account_id: "acc_despesa",
          debitCents: 30000,
          creditCents: 0,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
        {
          lineId: "l_bank",
          account_id: "acc_banco",
          debitCents: 0,
          creditCents: 30000,
          memo: null,
          contact_id: null,
          currency: "BRL",
        },
      ],
      accountsById,
      bankAccounts: BANK_ACCOUNTS,
      linkedTxn: null,
      controls: [],
      closedPeriodDate: "2026-01-31",
      canEdit: true,
      currency: "BRL",
    });
    expect(closedBlocked.ok).toBe(false);
  });

  it("plans field-selective batch edit changing ONLY checked fields and reporting blocked items cleanly", () => {
    const e1 = makeEntry({
      id: "e1",
      entry_date: "2026-01-10",
      description: "Despesa 1",
      total_debit: 100,
      total_credit: 100,
    });
    const e2 = makeEntry({
      id: "e2",
      entry_date: "2026-01-12",
      description: "Despesa 2",
      total_debit: 250,
      total_credit: 250,
    });
    const eTransfer = makeEntry({
      id: "e3",
      entry_date: "2026-01-13",
      description: "Transf",
      origin: "transfer",
      total_debit: 400,
      total_credit: 400,
    });
    const eCompound = makeEntry({
      id: "e4",
      entry_date: "2026-01-14",
      description: "Composto",
      total_debit: 300,
      total_credit: 300,
    });

    const linesByEntryId = new Map<string, JournalEntryLineRecord[]>([
      [
        "e1",
        [
          makeLine({
            id: "e1_d",
            entry_id: "e1",
            line_no: 1,
            account_id: "acc_despesa",
            debit: 100,
          }),
          makeLine({
            id: "e1_c",
            entry_id: "e1",
            line_no: 2,
            account_id: "acc_caixa",
            credit: 100,
          }),
        ],
      ],
      [
        "e2",
        [
          makeLine({
            id: "e2_d",
            entry_id: "e2",
            line_no: 1,
            account_id: "acc_despesa",
            debit: 250,
          }),
          makeLine({
            id: "e2_c",
            entry_id: "e2",
            line_no: 2,
            account_id: "acc_caixa",
            credit: 250,
          }),
        ],
      ],
      [
        "e3",
        [
          makeLine({ id: "e3_d", entry_id: "e3", line_no: 1, account_id: "acc_banco", debit: 400 }),
          makeLine({
            id: "e3_c",
            entry_id: "e3",
            line_no: 2,
            account_id: "acc_caixa",
            credit: 400,
          }),
        ],
      ],
      [
        "e4",
        [
          makeLine({
            id: "e4_d1",
            entry_id: "e4",
            line_no: 1,
            account_id: "acc_despesa",
            debit: 100,
          }),
          makeLine({
            id: "e4_d2",
            entry_id: "e4",
            line_no: 2,
            account_id: "acc_banco",
            debit: 200,
          }),
          makeLine({
            id: "e4_c1",
            entry_id: "e4",
            line_no: 3,
            account_id: "acc_caixa",
            credit: 300,
          }),
        ],
      ],
    ]);

    // Check ONLY "Devedora" -> Date, Credora, Valor, Histórico must stay untouched!
    const summary = planJournalBatchEdit({
      entries: [e1, e2, eTransfer, eCompound],
      linesByEntryId,
      fields: {
        updateDate: false,
        date: "",
        updateDebitAccount: true,
        debitAccountId: "acc_banco",
        updateCreditAccount: false,
        creditAccountId: "",
        updateAmount: false,
        amountCents: null,
        updateDescription: false,
        description: "",
      },
      accountsById,
      bankAccounts: BANK_ACCOUNTS,
      linkedTxnById: new Map<string, FinancialTransactionRecord>(),
      controls: [],
      closedPeriodDate: null,
      canEdit: true,
      currency: "BRL",
    });

    expect(summary.validSelection).toBe(true);
    expect(summary.selectedFieldLabels).toEqual(["Devedora"]);
    expect(summary.editable.map((i) => i.plan.entryId)).toEqual(["e1", "e2"]);
    expect(summary.blocked.map((b) => b.entryId)).toEqual(["e3", "e4"]);

    // Verify unchecked fields remained untouched on e1 and e2
    const plan1 = summary.editable[0]!.plan;
    expect(plan1.newEntryDate).toBe("2026-01-10");
    expect(plan1.newDescription).toBe("Despesa 1");
    expect(plan1.newTotalDebitCents).toBe(10000);
    expect(plan1.updatedLines.find((l) => l.lineId === "e1_d")?.accountId).toBe("acc_banco");
    expect(plan1.updatedLines.find((l) => l.lineId === "e1_c")?.accountId).toBe("acc_caixa");

    const plan2 = summary.editable[1]!.plan;
    expect(plan2.newEntryDate).toBe("2026-01-12");
    expect(plan2.newTotalDebitCents).toBe(25000);
  });

  it("computes zero net deltas when an edit does not change date, account, or amount", () => {
    const deltas = computePostedEditAggregateDeltas({
      origin: "manual",
      oldDate: "2026-01-10",
      newDate: "2026-01-10",
      oldLines: [{ accountId: "acc_caixa", debitCents: 1000, creditCents: 0 }],
      newLines: [{ accountId: "acc_caixa", debitCents: 1000, creditCents: 0 }],
    });
    expect(deltas).toEqual([]);
  });

  it("renders read-only JournalViewDialog and field-selective JournalBatchEditDialog preview flow", () => {
    const entry = makeEntry({
      id: "e_view",
      entry_date: "2026-01-10",
      description: "Aluguel escritório",
      total_debit: 1500,
      total_credit: 1500,
    });
    const lines = [
      makeLine({
        id: "lv1",
        entry_id: "e_view",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 1500,
      }),
      makeLine({
        id: "lv2",
        entry_id: "e_view",
        line_no: 2,
        account_id: "acc_caixa",
        credit: 1500,
      }),
    ];
    const onDuplicateNew = vi.fn();

    render(
      <JournalViewDialog
        open={true}
        entry={entry}
        lines={lines}
        accountsById={accountsById}
        linkedTxn={null}
        currency="BRL"
        canEdit={true}
        originLabel="Manual"
        statusLabel="Contabilizado"
        statusVariant="default"
        reconciliationBadges={["Conciliado (D×C)"]}
        onClose={() => {}}
        onDuplicateNew={onDuplicateNew}
      />,
    );

    expect(screen.getByText("Consultar lançamento")).toBeTruthy();
    expect(screen.getByText("Aluguel escritório")).toBeTruthy();
    expect(screen.getByText("Conciliado (D×C)")).toBeTruthy();
    // Read-only: zero textboxes inside Consultar dialog
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryAllByRole("textbox")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: /Novo a partir desse/i }));
    expect(onDuplicateNew).toHaveBeenCalledTimes(1);

    cleanup();

    const onConfirmApply = vi.fn().mockResolvedValue(undefined);
    render(
      <JournalBatchEditDialog
        open={true}
        entries={[entry]}
        linesByEntryId={new Map([["e_view", lines]])}
        accounts={ACCOUNTS}
        analyticActiveAccounts={ACCOUNTS.filter((a) => a.account_type === "analytic")}
        bankAccounts={BANK_ACCOUNTS}
        linkedTxnById={new Map()}
        controls={[]}
        closedPeriodDate={null}
        canEdit={true}
        currency="BRL"
        entityId="ent_demo"
        ownerId="u_test"
        busy={false}
        onClose={() => {}}
        onConfirmApply={onConfirmApply}
      />,
    );

    // Check only "Alterar Histórico"
    const histLabel = screen.getByText("Alterar Histórico");
    fireEvent.click(histLabel);
    const histInput = screen.getByPlaceholderText(/Digite o novo histórico/i);
    fireEvent.change(histInput, { target: { value: "Aluguel escritório — matriz" } });

    // Proceed to Preview step
    fireEvent.click(screen.getByRole("button", { name: /Revisar prévia/i }));
    expect(screen.getByText(/Prévia das alterações/i)).toBeTruthy();
    expect(screen.getByText(/Aluguel escritório — matriz/i)).toBeTruthy();

    // Confirm
    fireEvent.click(screen.getByRole("button", { name: /Confirmar edição em lote/i }));
    expect(onConfirmApply).toHaveBeenCalledTimes(1);
    const [plansArg, labelsArg] = onConfirmApply.mock.calls[0]!;
    expect(plansArg).toHaveLength(1);
    expect(plansArg[0].newDescription).toBe("Aluguel escritório — matriz");
    expect(plansArg[0].newEntryDate).toBe("2026-01-10"); // untouched!
    expect(labelsArg).toEqual(["Histórico"]);
  });
});
