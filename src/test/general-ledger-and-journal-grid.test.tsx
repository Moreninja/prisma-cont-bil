import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import type { AccountRecord, BankAccountRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import {
  buildGeneralReconciliationCuts,
  buildSameDaySuggestionsForVisibleRows,
  filterGeneralReconciliationRows,
  formatMovementDcCents,
  pruneSelectedIdsToVisibleRows,
  readSavedGeneralSelection,
  resolveDescendantAnalyticAccounts,
  validateGeneralReconciliationSelection,
  writeSavedGeneralSelection,
} from "@/lib/general-ledger-reconciliation";
import { suggestExactOneToOneInternalMatches } from "@/lib/internal-reconciliation";
import { GeneralLedgerReconciliation } from "@/components/workbench/general-ledger-reconciliation";
import { AGGREGATE_PAGES, PAGE_DATASETS, type Books } from "@/components/workbench/model";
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

const mockRunInternalMatch = vi.fn();
const mockUndoInternalMatch = vi.fn();

vi.mock("@/integrations/firebase/internal-reconciliation", () => ({
  runInternalAccountReconciliation: (...args: unknown[]) => mockRunInternalMatch(...args),
  undoInternalAccountReconciliation: (...args: unknown[]) => mockUndoInternalMatch(...args),
}));

// =========================================================================
// ITEM 1 — Conciliação Geral (Tela 1 Seleção -> Tela 2 Só Conciliação)
// =========================================================================

describe("Item 1: Conciliação Geral — lógica pura (1A, 2A, 3A, 4A + filtro 3 opções + mesmo dia)", () => {
  it("validates selection period dates, required account, and synthetic descendants cleanly", () => {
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

  it("builds independent cuts per analytic with movement (2A), ascending chronological order (3A), read-only bank status (4A), 3-option filter, and same-day suggestions only", () => {
    const descendants = resolveDescendantAnalyticAccounts("acc_syn_1", ACCOUNTS);
    expect(descendants.map((a) => a.id)).toEqual(["acc_caixa", "acc_banco", "acc_zerada"]);

    const periodEntries: JournalEntryRecord[] = [
      // Unsorted intentionally to verify 3A ascending chronological sort
      makeEntry({
        id: "e_2",
        entry_date: "2026-01-12",
        description: "Pagamento fornecedor Beta",
        total_debit: 500,
        total_credit: 500,
      }),
      makeEntry({
        id: "e_1_d",
        entry_date: "2026-01-05",
        created_at: "2026-01-05T09:00:00.000Z",
        description: "Transferência entrada Caixa",
        total_debit: 500,
        total_credit: 500,
      }),
      makeEntry({
        id: "e_1_c",
        entry_date: "2026-01-05",
        created_at: "2026-01-05T10:00:00.000Z",
        description: "Transferência saída Caixa",
        total_debit: 500,
        total_credit: 500,
      }),
      makeEntry({
        id: "e_3_internal",
        entry_date: "2026-01-02",
        description: "Par já conciliado D×C",
        total_debit: 200,
        total_credit: 200,
      }),
      makeEntry({
        id: "e_4_bank",
        entry_date: "2026-01-15",
        description: "Transferência recebida Banco",
        total_debit: 4000,
        total_credit: 4000,
      }),
      // Ineligible entries must be ignored
      makeEntry({
        id: "e_opening",
        entry_date: "2026-01-01",
        origin: "opening",
        description: "Saldo inicial",
        total_debit: 1000,
        total_credit: 1000,
      }),
      makeEntry({
        id: "e_draft",
        entry_date: "2026-01-10",
        status: "draft",
        description: "Rascunho",
        total_debit: 300,
        total_credit: 300,
      }),
    ];

    const periodLines: JournalEntryLineRecord[] = [
      makeLine({
        id: "l_3_d",
        entry_id: "e_3_internal",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 200,
      }),
      makeLine({
        id: "l_3_c",
        entry_id: "e_3_internal",
        line_no: 2,
        account_id: "acc_receita",
        credit: 200,
      }),

      makeLine({
        id: "l_1_d",
        entry_id: "e_1_d",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 500,
        memo: "NF 101",
      }),
      makeLine({
        id: "l_1_d_cp",
        entry_id: "e_1_d",
        line_no: 2,
        account_id: "acc_receita",
        credit: 500,
      }),

      makeLine({
        id: "l_1_c_cp",
        entry_id: "e_1_c",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 500,
      }),
      makeLine({
        id: "l_1_c",
        entry_id: "e_1_c",
        line_no: 2,
        account_id: "acc_caixa",
        credit: 500,
      }),

      makeLine({
        id: "l_2_cp",
        entry_id: "e_2",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 500,
      }),
      makeLine({ id: "l_2_c", entry_id: "e_2", line_no: 2, account_id: "acc_caixa", credit: 500 }),

      makeLine({
        id: "l_4_d",
        entry_id: "e_4_bank",
        line_no: 1,
        account_id: "acc_banco",
        debit: 4000,
      }),
      makeLine({
        id: "l_4_c",
        entry_id: "e_4_bank",
        line_no: 2,
        account_id: "acc_receita",
        credit: 4000,
      }),

      makeLine({
        id: "l_open_d",
        entry_id: "e_opening",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 1000,
      }),
      makeLine({
        id: "l_open_c",
        entry_id: "e_opening",
        line_no: 2,
        account_id: "acc_receita",
        credit: 1000,
      }),

      makeLine({
        id: "l_draft_d",
        entry_id: "e_draft",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 300,
      }),
      makeLine({
        id: "l_draft_c",
        entry_id: "e_draft",
        line_no: 2,
        account_id: "acc_receita",
        credit: 300,
      }),
    ];

    const controls: Control[] = [
      {
        id: "am_1",
        kind: "account_match",
        name: "1.1.1.01 · Caixa Geral",
        date: "2026-01-02",
        amount: 20000,
        data: { accountId: "acc_caixa", debits: "l_3_d", credits: "l_other" },
      },
      {
        id: "lock_l_4_d",
        kind: "lock",
        name: "Trava bancária",
        date: "2026-01-15",
        amount: 400000,
        data: { match: "m_bank_1" },
      },
    ];

    const view = buildGeneralReconciliationCuts({
      selectedAccountId: "acc_syn_1",
      accounts: ACCOUNTS,
      periodEntries,
      periodLines,
      controls,
      start: "2026-01-01",
      end: "2026-01-31",
      closedUntil: "",
    });

    // 2A: only analytics with >= 1 eligible movement; acc_zerada counted in emptyAnalyticCount
    expect(view.isSynthetic).toBe(true);
    expect(view.totalDescendantAnalytics).toBe(3);
    expect(view.emptyAnalyticCount).toBe(1);
    expect(view.cuts.map((c) => c.account.id)).toEqual(["acc_caixa", "acc_banco"]);
    expect(view.totals).toEqual({ all: 5, reconciled: 2, pending: 3 });

    // 3A: ascending chronological order inside acc_caixa (opening & draft excluded)
    const caixa = view.cuts[0]!;
    expect(caixa.rows.map((r) => r.lineId)).toEqual(["l_3_d", "l_1_d", "l_1_c", "l_2_c"]);
    expect(caixa.rows.map((r) => r.date)).toEqual([
      "2026-01-02",
      "2026-01-05",
      "2026-01-05",
      "2026-01-12",
    ]);
    expect(caixa.rows[1]!.history).toBe("Transferência entrada Caixa");
    expect(caixa.rows[1]!.memo).toBe("NF 101");
    expect(caixa.rows[1]!.counterpartDescription).toBe("3.1.1.01 · Receita de Serviços");
    expect(formatMovementDcCents(caixa.rows[1]!.amountCents, caixa.rows[1]!.side)).toBe("500,00 D");
    expect(formatMovementDcCents(caixa.rows[2]!.amountCents, caixa.rows[2]!.side)).toBe("500,00 C");

    // 4A: bank-reconciled item is read-only and NOT selectable for D×C
    const banco = view.cuts[1]!;
    expect(banco.rows[0]!.reconciliationStatus).toBe("bank");
    expect(banco.rows[0]!.canSelectForInternalMatch).toBe(false);

    // 3-option status filter inside each cut
    expect(filterGeneralReconciliationRows(caixa.rows, "all")).toHaveLength(4);
    expect(filterGeneralReconciliationRows(caixa.rows, "reconciled").map((r) => r.lineId)).toEqual([
      "l_3_d",
    ]);
    expect(filterGeneralReconciliationRows(caixa.rows, "pending").map((r) => r.lineId)).toEqual([
      "l_1_d",
      "l_1_c",
      "l_2_c",
    ]);
    // Só conciliados includes bank-reconciled read-only items (4A)
    expect(filterGeneralReconciliationRows(banco.rows, "reconciled").map((r) => r.lineId)).toEqual([
      "l_4_d",
    ]);
    expect(filterGeneralReconciliationRows(banco.rows, "pending")).toHaveLength(0);

    // Exact monetary search (1A) works on 4.000,00
    expect(filterGeneralReconciliationRows(banco.rows, "all", "4.000,00")).toHaveLength(1);

    // Same-day suggestions ONLY: l_1_d (01-05) matches l_1_c (01-05), NEVER l_2_c (01-12)
    const suggestionsAll = buildSameDaySuggestionsForVisibleRows({
      visibleRows: caixa.rows,
      closedUntil: "",
    });
    expect(suggestionsAll).toHaveLength(1);
    expect(suggestionsAll[0]!.debit.id).toBe("l_1_d");
    expect(suggestionsAll[0]!.credit.id).toBe("l_1_c");
    expect(suggestionsAll[0]!.daysDiff).toBe(0);

    // Different-day equal values produce ZERO suggestions when sameDayOnly is true
    const diffDaySuggestions = suggestExactOneToOneInternalMatches({
      debits: [
        {
          id: "d1",
          entryId: "e1",
          accountId: "acc_caixa",
          date: "2026-01-05",
          side: "debit",
          amountCents: 50000,
          description: "D",
          memo: null,
          counterpartLabel: "—",
        },
      ],
      credits: [
        {
          id: "c1",
          entryId: "e2",
          accountId: "acc_caixa",
          date: "2026-01-12",
          side: "credit",
          amountCents: 50000,
          description: "C",
          memo: null,
          counterpartLabel: "—",
        },
      ],
      closedUntil: "",
      sameDayOnly: true,
    });
    expect(diffDaySuggestions).toHaveLength(0);

    // Filter coherence: switching to Só conciliados prunes hidden checked items & hides suggestions
    const reconciledVisible = filterGeneralReconciliationRows(caixa.rows, "reconciled");
    expect(pruneSelectedIdsToVisibleRows(["l_1_d", "l_1_c"], reconciledVisible)).toEqual([]);
    expect(
      buildSameDaySuggestionsForVisibleRows({ visibleRows: reconciledVisible, closedUntil: "" }),
    ).toEqual([]);
  });

  it("remembers last selection in localStorage per user and entity and keeps patrimonial off aggregates", () => {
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

    // Verify patrimonial avoids aggregate/bank queries in model.ts
    expect(AGGREGATE_PAGES.has("patrimonial")).toBe(false);
    expect(PAGE_DATASETS["patrimonial"]).toEqual(["accounts", "controls"]);
  });

  it("UI flow: pure selection -> 1 single query -> exact 5 columns without balances -> 3-option filter & mark/undo without re-query or reset", async () => {
    mockRunInternalMatch.mockReset();
    mockUndoInternalMatch.mockReset();

    const snapshotEntries: JournalEntryRecord[] = [
      makeEntry({
        id: "je_a",
        entry_date: "2026-01-05",
        description: "Depósito mesma data",
        total_debit: 400,
        total_credit: 400,
      }),
      makeEntry({
        id: "je_b",
        entry_date: "2026-01-05",
        description: "Retirada mesma data",
        total_debit: 400,
        total_credit: 400,
      }),
      makeEntry({
        id: "je_bank",
        entry_date: "2026-01-10",
        description: "TED bancária conciliada",
        total_debit: 1200,
        total_credit: 1200,
      }),
    ];
    const snapshotLines: JournalEntryLineRecord[] = [
      makeLine({ id: "ln_d", entry_id: "je_a", line_no: 1, account_id: "acc_caixa", debit: 400 }),
      makeLine({
        id: "ln_d_cp",
        entry_id: "je_a",
        line_no: 2,
        account_id: "acc_receita",
        credit: 400,
      }),
      makeLine({
        id: "ln_c_cp",
        entry_id: "je_b",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 400,
      }),
      makeLine({ id: "ln_c", entry_id: "je_b", line_no: 2, account_id: "acc_caixa", credit: 400 }),
      makeLine({
        id: "ln_bank",
        entry_id: "je_bank",
        line_no: 1,
        account_id: "acc_banco",
        debit: 1200,
      }),
      makeLine({
        id: "ln_bank_cp",
        entry_id: "je_bank",
        line_no: 2,
        account_id: "acc_receita",
        credit: 1200,
      }),
    ];

    const snapshotLoader = vi.fn(async () => ({
      entries: snapshotEntries,
      lines: snapshotLines,
    }));

    // Pre-save selection for acc_syn_1 to test Stage 1 -> Stage 2 cleanly
    writeSavedGeneralSelection("u_test", "ent_demo", {
      start: "2026-01-01",
      end: "2026-01-31",
      accountId: "acc_syn_1",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const initialControls: Control[] = [
      {
        id: "lock_ln_bank",
        kind: "lock",
        name: "Conciliação bancária",
        date: "2026-01-10",
        amount: 120000,
        data: { match: "m_bank_99" },
      },
    ];
    queryClient.setQueryData(["controls", "ent_demo", "u_test"], initialControls);

    function Harness() {
      const [items, setItems] = useState<Control[]>(initialControls);
      const byId = new Map(items.map((c) => [c.id, c]));
      const accountById = new Map(ACCOUNTS.map((a) => [a.id, a]));

      const books = {
        e: "ent_demo",
        u: "u_test",
        page: "patrimonial",
        canEdit: true,
        busy: false,
        items,
        byId,
        accounts: ACCOUNTS,
        accountById,
        start: "2026-01-01",
        end: "2026-12-31", // Deliberately different global year period to prove decoupling!
        run: async (fn: () => Promise<unknown>) => {
          await fn();
          const updated = queryClient.getQueryData<Control[]>(["controls", "ent_demo", "u_test"]);
          if (updated) setItems(updated);
          return "done" as const;
        },
      } as unknown as Books;

      return <GeneralLedgerReconciliation x={books} snapshotLoader={snapshotLoader} />;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );

    // Stage 1: ONLY period + account + Consultar; zero snapshot queries before submit
    expect(screen.getByLabelText("Data inicial")).toHaveValue("2026-01-01");
    expect(screen.getByLabelText("Data final")).toHaveValue("2026-01-31");
    expect(snapshotLoader).toHaveBeenCalledTimes(0);
    expect(screen.queryByText(/SALDO ANTERIOR/i)).toBeNull();
    expect(screen.queryByText(/Razão por conta/i)).toBeNull();
    expect(screen.queryByText(/Conferência de saldos/i)).toBeNull();

    // Submit Consultar -> triggers 1 single query
    fireEvent.click(screen.getByRole("button", { name: "Consultar" }));

    await waitFor(() => {
      expect(screen.getByText("Caixa Geral")).toBeInTheDocument();
    });
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Period stays locked to 01/01/2026 a 31/01/2026 (never reset to global 2026-12-31!)
    expect(screen.getByText("01/01/2026 a 31/01/2026")).toBeInTheDocument();

    // Synthetic notice (2A) for acc_zerada
    expect(screen.getByText("1 conta analítica sem lançamentos no período.")).toBeInTheDocument();

    // Exact 5 columns, NO Saldo, NO SALDO ANTERIOR
    const tables = screen.getAllByRole("table");
    expect(tables).toHaveLength(2);
    const headers = within(tables[0]!)
      .getAllByRole("columnheader")
      .map((th) => th.textContent?.trim());
    expect(headers).toEqual(["Conciliado", "Data", "Histórico", "Descrição C/P", "Valor D/C"]);
    expect(screen.queryByText(/SALDO ANTERIOR/i)).toBeNull();

    // Bank-reconciled item is read-only (4A): no checkbox and no Desfazer button on Banco cut
    const bancoSection = screen.getByRole("region", { name: /1\.1\.1\.02 Banco Exemplo/i });
    expect(within(bancoSection).getByText("Conciliado (Bancária)")).toBeInTheDocument();
    expect(within(bancoSection).queryByRole("checkbox")).toBeNull();
    expect(within(bancoSection).queryByRole("button", { name: /Desfazer/i })).toBeNull();

    // Filter opens in Todos (3) with Só conciliados (1) and Só não conciliados (2)
    const btnTodos = screen.getByRole("button", { name: /Todos\s*\(3\)/i });
    const btnConciliados = screen.getByRole("button", { name: /Só conciliados\s*\(1\)/i });
    const btnNaoConciliados = screen.getByRole("button", { name: /Só não conciliados\s*\(2\)/i });
    expect(btnTodos).toHaveAttribute("aria-pressed", "true");

    // Check one pending debit item, then switch to Só conciliados -> selection is pruned, zero re-query!
    const caixaSection = screen.getByRole("region", { name: /1\.1\.1\.01 Caixa Geral/i });
    const [debitCb] = within(caixaSection).getAllByRole("checkbox");
    fireEvent.click(debitCb!);
    expect(within(caixaSection).getByText("1 selecionado(s)")).toBeInTheDocument();

    fireEvent.click(btnConciliados);
    expect(btnConciliados).toHaveAttribute("aria-pressed", "true");
    expect(within(caixaSection).queryByText("1 selecionado(s)")).toBeNull();
    expect(within(caixaSection).queryByText(/sugestão de conciliação no mesmo dia/i)).toBeNull();
    expect(within(bancoSection).getByText("TED bancária conciliada")).toBeInTheDocument();
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Switch to Só não conciliados -> shows only pending items, zero re-query
    fireEvent.click(btnNaoConciliados);
    expect(within(caixaSection).getByText("Depósito mesma data")).toBeInTheDocument();
    expect(within(caixaSection).getByText("Retirada mesma data")).toBeInTheDocument();
    expect(within(bancoSection).queryByText("TED bancária conciliada")).toBeNull();
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Select both D and C (400 D x 400 C, diff 0) and reconcile inline -> zero re-query!
    const matchControl: Control = {
      id: "imatch_new",
      kind: "account_match",
      name: "1.1.1.01 · Caixa Geral",
      date: "2026-01-05",
      amount: 40000,
      data: { accountId: "acc_caixa", debits: "ln_d", credits: "ln_c", mode: "manual" },
    };
    mockRunInternalMatch.mockResolvedValueOnce({
      matchControl,
      lockControls: [],
      patchedControls: [matchControl],
    });

    const checkboxes = within(caixaSection).getAllByRole("checkbox");
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    const reconcileBtn = within(caixaSection).getByRole("button", {
      name: "Conciliar selecionados",
    });
    expect(reconcileBtn).not.toBeDisabled();
    fireEvent.click(reconcileBtn);

    await waitFor(() => {
      expect(mockRunInternalMatch).toHaveBeenCalledTimes(1);
    });
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Switch back to Todos -> both rows show Conciliado (D×C) with Desfazer button
    fireEvent.click(screen.getByRole("button", { name: /Todos\s*\(3\)/i }));
    await waitFor(() => {
      expect(within(caixaSection).getAllByText("Conciliado (D×C)")).toHaveLength(2);
    });
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Click Desfazer -> ConfirmDialog -> confirm -> reverts without re-query!
    const undoneControl: Control = {
      ...matchControl,
      data: { ...matchControl.data, undone: "1", undoneAt: "2026-01-06T00:00:00.000Z" },
    };
    mockUndoInternalMatch.mockResolvedValueOnce({
      matchControl: undoneControl,
      lockControls: [],
      patchedControls: [undoneControl],
    });

    const undoButtons = within(caixaSection).getAllByRole("button", { name: /Desfazer/i });
    fireEvent.click(undoButtons[0]!);
    const confirmUndoBtn = await screen.findByRole("button", { name: "Desfazer conciliação" });
    fireEvent.click(confirmUndoBtn);

    await waitFor(() => {
      expect(mockUndoInternalMatch).toHaveBeenCalledTimes(1);
      expect(within(caixaSection).getAllByRole("checkbox")).toHaveLength(2);
    });
    expect(snapshotLoader).toHaveBeenCalledTimes(1);
  }, 15_000);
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
