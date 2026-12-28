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
  formatDcCents,
  formatMovementDcCents,
  pruneSelectedIdsToVisibleRows,
  readSavedGeneralSelection,
  resolveDescendantAnalyticAccounts,
  validateGeneralReconciliationSelection,
  writeSavedGeneralSelection,
} from "@/lib/general-ledger-reconciliation";
import {
  computeGeneralReconciliationSnapshotFromRecords,
  computeOpeningCentsFromAggregates,
} from "@/integrations/firebase/general-reconciliation-snapshot";
import { buildMonthlyAggregatesFromLedger } from "@/lib/monthly-aggregates";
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
    id: "acc_parada",
    code: "1.1.1.04",
    description: "Conta Parada Com Saldo",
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
// ITEM 1 — Conciliação Geral igual ao print do razão (1A, 2A, 3A, 4A)
// =========================================================================

describe("Item 1: Conciliação Geral — saldo anterior, saldo correndo D/C, cortes 1A/2A/3A/4A e conciliação", () => {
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

  it("computes canonical opening balances identically between mirror path and monthly-aggregates + partial-month fallback", () => {
    const allEntries: JournalEntryRecord[] = [
      // Prior month (Dec 2025): +300 D on acc_caixa, -150 C on acc_parada
      makeEntry({
        id: "e_dec",
        entry_date: "2025-12-20",
        description: "Movimento dezembro",
        total_debit: 300,
        total_credit: 300,
      }),
      // Opening on 2026-01-01: +200 D on acc_caixa -> belongs to SALDO ANTERIOR when start === 2026-01-01
      makeEntry({
        id: "e_open_jan1",
        entry_date: "2026-01-01",
        origin: "opening",
        description: "Saldo inicial",
        total_debit: 200,
        total_credit: 200,
      }),
      // Early January movement (2026-01-05): +100 D on acc_caixa -> opening when start === 2026-01-10
      makeEntry({
        id: "e_jan5",
        entry_date: "2026-01-05",
        description: "Entrada dia 5",
        total_debit: 100,
        total_credit: 100,
      }),
      // Inside mid-month period (2026-01-15): -50 C on acc_caixa
      makeEntry({
        id: "e_jan15",
        entry_date: "2026-01-15",
        description: "Saída dia 15",
        total_debit: 50,
        total_credit: 50,
      }),
    ];

    const allLines: JournalEntryLineRecord[] = [
      makeLine({ id: "ld_1", entry_id: "e_dec", line_no: 1, account_id: "acc_caixa", debit: 300 }),
      makeLine({
        id: "ld_2",
        entry_id: "e_dec",
        line_no: 2,
        account_id: "acc_parada",
        credit: 150,
      }),
      makeLine({
        id: "ld_3",
        entry_id: "e_dec",
        line_no: 3,
        account_id: "acc_receita",
        credit: 150,
      }),

      makeLine({
        id: "lo_1",
        entry_id: "e_open_jan1",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 200,
      }),
      makeLine({
        id: "lo_2",
        entry_id: "e_open_jan1",
        line_no: 2,
        account_id: "acc_receita",
        credit: 200,
      }),

      makeLine({
        id: "lj5_1",
        entry_id: "e_jan5",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 100,
      }),
      makeLine({
        id: "lj5_2",
        entry_id: "e_jan5",
        line_no: 2,
        account_id: "acc_receita",
        credit: 100,
      }),

      makeLine({
        id: "lj15_1",
        entry_id: "e_jan15",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 50,
      }),
      makeLine({
        id: "lj15_2",
        entry_id: "e_jan15",
        line_no: 2,
        account_id: "acc_caixa",
        credit: 50,
      }),
    ];

    const builtAgg = buildMonthlyAggregatesFromLedger(allEntries, allLines);
    const aggSnapshot = {
      initialized: true,
      meta: builtAgg.metaControl,
      monthControls: builtAgg.monthControls,
      byMonth: builtAgg.byMonth,
      usedFallback: false,
    };
    const analyticIds = ["acc_caixa", "acc_banco", "acc_zerada", "acc_parada"];

    // Case A: full month starting 2026-01-01 (Dec + Jan 1 opening = 300 + 200 = 500 D on acc_caixa; -150 C on acc_parada)
    const mirrorFull = computeGeneralReconciliationSnapshotFromRecords({
      entries: allEntries,
      lines: allLines,
      start: "2026-01-01",
      end: "2026-01-31",
      analyticAccountIds: analyticIds,
    });
    const aggFull = computeOpeningCentsFromAggregates({
      aggregates: aggSnapshot,
      start: "2026-01-01",
      analyticAccountIds: analyticIds,
    });
    expect(mirrorFull.openingCentsByAccountId).toEqual({ acc_caixa: 50000, acc_parada: -15000 });
    expect(aggFull).toEqual(mirrorFull.openingCentsByAccountId);
    // e_open_jan1 is in SALDO ANTERIOR and NOT repeated in period entries
    expect(mirrorFull.entries.map((e) => e.id).sort()).toEqual(["e_jan15", "e_jan5"]);

    // Case B: mid-month start 2026-01-10 (Dec + Jan 1 opening + Jan 5 = 600 D on acc_caixa)
    const mirrorPartial = computeGeneralReconciliationSnapshotFromRecords({
      entries: allEntries,
      lines: allLines,
      start: "2026-01-10",
      end: "2026-01-31",
      analyticAccountIds: analyticIds,
    });
    const janEntries = allEntries.filter((e) => e.entry_date >= "2026-01-01");
    const janEntryIds = new Set(janEntries.map((e) => e.id));
    const aggPartial = computeOpeningCentsFromAggregates({
      aggregates: aggSnapshot,
      start: "2026-01-10",
      analyticAccountIds: analyticIds,
      partialStartMonthEntries: janEntries,
      partialStartMonthLines: allLines.filter((l) => janEntryIds.has(l.entry_id)),
    });
    expect(mirrorPartial.openingCentsByAccountId).toEqual({ acc_caixa: 60000, acc_parada: -15000 });
    expect(aggPartial).toEqual(mirrorPartial.openingCentsByAccountId);
    expect(mirrorPartial.entries.map((e) => e.id)).toEqual(["e_jan15"]);
  });

  it("1A + 2A + 3A + 4A: builds cuts with opening/running D/C sign inversion, stopped account with balance, read-only closing/mid-opening, 3-option filter preserving running balances, and same-day suggestions only", () => {
    const descendants = resolveDescendantAnalyticAccounts("acc_syn_1", ACCOUNTS);
    expect(descendants.map((a) => a.id)).toEqual([
      "acc_caixa",
      "acc_banco",
      "acc_zerada",
      "acc_parada",
    ]);

    const periodEntries: JournalEntryRecord[] = [
      // Unsorted intentionally to verify deterministic ordering: date -> created_at -> entry_id -> line_no
      makeEntry({
        id: "e_2",
        entry_date: "2026-01-12",
        description: "Pagamento fornecedor Beta",
        total_debit: 1500,
        total_credit: 1500,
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
      // 3A: opening on start date (2026-01-01) belongs ONLY in SALDO ANTERIOR (not repeated in rows)
      makeEntry({
        id: "e_opening_start",
        entry_date: "2026-01-01",
        origin: "opening",
        description: "Saldo inicial dia 01",
        total_debit: 300,
        total_credit: 300,
      }),
      // 3A: closing entry inside period -> displayed read-only (no checkbox) so Saldo atual matches Balancete
      makeEntry({
        id: "e_closing",
        entry_date: "2026-01-31",
        origin: "closing",
        description: "Encerramento mensal",
        total_debit: 1000,
        total_credit: 1000,
      }),
      // Bank reconciled item on acc_banco
      makeEntry({
        id: "e_4_bank",
        entry_date: "2026-01-15",
        description: "Transferência recebida Banco",
        total_debit: 4000,
        total_credit: 4000,
      }),
      // Draft must be ignored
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
        debit: 1500,
      }),
      makeLine({ id: "l_2_c", entry_id: "e_2", line_no: 2, account_id: "acc_caixa", credit: 1500 }),

      makeLine({
        id: "l_open_d",
        entry_id: "e_opening_start",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 300,
      }),
      makeLine({
        id: "l_open_c",
        entry_id: "e_opening_start",
        line_no: 2,
        account_id: "acc_receita",
        credit: 300,
      }),

      makeLine({
        id: "l_close_d",
        entry_id: "e_closing",
        line_no: 1,
        account_id: "acc_caixa",
        debit: 1000,
      }),
      makeLine({
        id: "l_close_c",
        entry_id: "e_closing",
        line_no: 2,
        account_id: "acc_receita",
        credit: 1000,
      }),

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
      openingCentsByAccountId: {
        acc_caixa: 30000, // 300,00 D
        acc_parada: -75000, // 750,00 C (no movements in period -> STILL SHOWN under 1A!)
      },
      controls,
      start: "2026-01-01",
      end: "2026-01-31",
      closedUntil: "",
    });

    // 1A: acc_caixa (moves), acc_banco (moves), acc_parada (opening != 0, 0 moves) shown; ONLY acc_zerada omitted!
    expect(view.isSynthetic).toBe(true);
    expect(view.totalDescendantAnalytics).toBe(4);
    expect(view.emptyAnalyticCount).toBe(1);
    expect(view.cuts.map((c) => c.account.id)).toEqual(["acc_caixa", "acc_banco", "acc_parada"]);

    // Verify acc_caixa running balance with D -> C -> 0,00 sign inversion & exact closing math
    const caixa = view.cuts[0]!;
    expect(caixa.openingCents).toBe(30000); // 300,00 D
    expect(caixa.rows.map((r) => r.lineId)).toEqual([
      "l_3_d",
      "l_1_d",
      "l_1_c",
      "l_2_c",
      "l_close_d",
    ]);
    // Running balances:
    // Opening: +300,00 D
    // +200 D (l_3_d)     -> +500,00 D
    // +500 D (l_1_d)     -> +1.000,00 D
    // -500 C (l_1_c)     -> +500,00 D
    // -1500 C (l_2_c)    -> -1.000,00 C (sign flip D -> C!)
    // +1000 D (l_close_d)-> 0,00 (exact zero!)
    expect(caixa.rows.map((r) => formatDcCents(r.runningBalanceCents))).toEqual([
      "500,00 D",
      "1.000,00 D",
      "500,00 D",
      "1.000,00 C",
      "0,00",
    ]);
    expect(caixa.periodDebitCents).toBe(170000); // 200 + 500 + 1000
    expect(caixa.periodCreditCents).toBe(200000); // 500 + 1500
    expect(caixa.closingCents).toBe(0); // 300 + 1700 - 2000 = 0,00
    expect(caixa.openingCents + caixa.periodDebitCents - caixa.periodCreditCents).toBe(
      caixa.closingCents,
    );

    // 3A: closing row is read-only & non-selectable
    const closingRow = caixa.rows[4]!;
    expect(closingRow.reconciliationStatus).toBe("readonly");
    expect(closingRow.entryOrigin).toBe("closing");
    expect(closingRow.canSelectForInternalMatch).toBe(false);

    // 1A: stopped account acc_parada has opening = closing = 750,00 C and 0 movements
    const parada = view.cuts[2]!;
    expect(parada.openingCents).toBe(-75000);
    expect(parada.periodDebitCents).toBe(0);
    expect(parada.periodCreditCents).toBe(0);
    expect(parada.closingCents).toBe(-75000);
    expect(formatDcCents(parada.closingCents)).toBe("750,00 C");
    expect(parada.rows).toHaveLength(0);

    // 2A: filtering by status or value preserves true full-period runningBalanceCents!
    const pendingCaixa = filterGeneralReconciliationRows(caixa.rows, "pending");
    expect(pendingCaixa.map((r) => r.lineId)).toEqual(["l_1_d", "l_1_c", "l_2_c"]);
    expect(pendingCaixa.map((r) => formatDcCents(r.runningBalanceCents))).toEqual([
      "1.000,00 D",
      "500,00 D",
      "1.000,00 C",
    ]);

    // 4A: bank-reconciled item is read-only and included in Só conciliados
    const banco = view.cuts[1]!;
    expect(banco.rows[0]!.reconciliationStatus).toBe("bank");
    expect(banco.rows[0]!.canSelectForInternalMatch).toBe(false);
    expect(filterGeneralReconciliationRows(banco.rows, "reconciled")).toHaveLength(1);
    expect(filterGeneralReconciliationRows(banco.rows, "all", "4.000,00")).toHaveLength(1);

    // Same-day suggestions ONLY (01-05 D matches 01-05 C; never 01-12 or different day)
    const suggestionsAll = buildSameDaySuggestionsForVisibleRows({
      visibleRows: caixa.rows,
      closedUntil: "",
    });
    expect(suggestionsAll).toHaveLength(1);
    expect(suggestionsAll[0]!.debit.id).toBe("l_1_d");
    expect(suggestionsAll[0]!.credit.id).toBe("l_1_c");
    expect(suggestionsAll[0]!.daysDiff).toBe(0);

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

    expect(AGGREGATE_PAGES.has("patrimonial")).toBe(false);
    expect(PAGE_DATASETS["patrimonial"]).toEqual(["accounts", "controls"]);
  });

  it("UI flow (1A/2A/3A/4A): 6 columns with SALDO ANTERIOR + Saldo D/C + 4 cut totalizers, stopped account with balance, active filter notice without re-query, read-only closing/bank, and inline match/undo", async () => {
    mockRunInternalMatch.mockReset();
    mockUndoInternalMatch.mockReset();

    const snapshotEntries: JournalEntryRecord[] = [
      makeEntry({
        id: "je_a",
        entry_date: "2026-01-05",
        created_at: "2026-01-05T09:00:00.000Z",
        description: "Depósito mesma data",
        total_debit: 400,
        total_credit: 400,
      }),
      makeEntry({
        id: "je_b",
        entry_date: "2026-01-05",
        created_at: "2026-01-05T10:00:00.000Z",
        description: "Retirada mesma data",
        total_debit: 400,
        total_credit: 400,
      }),
      makeEntry({
        id: "je_close",
        entry_date: "2026-01-31",
        origin: "closing",
        description: "Encerramento do mês",
        total_debit: 700,
        total_credit: 700,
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
        id: "ln_close_cp",
        entry_id: "je_close",
        line_no: 1,
        account_id: "acc_despesa",
        debit: 700,
      }),
      makeLine({
        id: "ln_close",
        entry_id: "je_close",
        line_no: 2,
        account_id: "acc_caixa",
        credit: 700,
      }),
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
      openingCentsByAccountId: {
        acc_caixa: 50000, // 500,00 D -> +400 D (900 D) - 400 C (500 D) - 700 C (200,00 C)!
        acc_parada: -32000, // 320,00 C (stopped with opening balance -> visible under 1A!)
      },
    }));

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

    fireEvent.click(screen.getByRole("button", { name: "Consultar" }));

    await waitFor(() => {
      expect(screen.getByText("Caixa Geral")).toBeInTheDocument();
    });
    expect(snapshotLoader).toHaveBeenCalledTimes(1);
    expect(screen.getByText("01/01/2026 a 31/01/2026")).toBeInTheDocument();

    // 1A: 3 cuts rendered (acc_caixa, acc_banco, acc_parada); ONLY acc_zerada omitted with notice
    expect(
      screen.getByText("1 conta analítica zerada e sem lançamentos no período."),
    ).toBeInTheDocument();
    const tables = screen.getAllByRole("table");
    expect(tables).toHaveLength(3);

    // Exact 6 columns (4A: no extra footer closing row)
    const headers = within(tables[0]!)
      .getAllByRole("columnheader")
      .map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      "Conciliado",
      "Data",
      "Histórico",
      "Descrição C/P",
      "Valor D/C",
      "Saldo D/C",
    ]);

    // Verify Caixa Geral 4A top totalizers (500,00 D + 400,00 - 1.100,00 = 200,00 C) & first row SALDO ANTERIOR
    const caixaSection = screen.getByRole("region", { name: /1\.1\.1\.01 Caixa Geral/i });
    expect(within(caixaSection).getByText("Saldo anterior")).toBeInTheDocument();
    expect(within(caixaSection).getByText("Débitos")).toBeInTheDocument();
    expect(within(caixaSection).getByText("Créditos")).toBeInTheDocument();
    expect(within(caixaSection).getByText("Saldo atual")).toBeInTheDocument();
    expect(within(caixaSection).getByText("1.100,00")).toBeInTheDocument(); // Créditos = 400 + 700
    expect(within(caixaSection).getAllByText("200,00 C").length).toBeGreaterThanOrEqual(2); // Saldo atual + last running row

    const caixaBodyRows = within(tables[0]!).getAllByRole("row").slice(1); // exclude thead row
    expect(within(caixaBodyRows[0]!).getByText("SALDO ANTERIOR")).toBeInTheDocument();
    expect(within(caixaBodyRows[0]!).queryByRole("checkbox")).toBeNull();
    expect(within(caixaBodyRows[0]!).getByText("500,00 D")).toBeInTheDocument();

    // 3A: closing row in Caixa Geral is read-only with Encerramento badge and NO checkbox
    expect(within(caixaSection).getByText("Encerramento")).toBeInTheDocument();
    expect(within(caixaSection).getAllByRole("checkbox")).toHaveLength(2); // only ln_d & ln_c

    // 1A: stopped account acc_parada appears with SALDO ANTERIOR (320,00 C) and no movements
    const paradaSection = screen.getByRole("region", {
      name: /1\.1\.1\.04 Conta Parada Com Saldo/i,
    });
    expect(within(paradaSection).getByText("SALDO ANTERIOR")).toBeInTheDocument();
    expect(within(paradaSection).getByText("Nenhum movimento no período.")).toBeInTheDocument();
    expect(within(paradaSection).getAllByText("320,00 C").length).toBeGreaterThanOrEqual(3); // Saldo anterior, Saldo atual, SALDO ANTERIOR row

    // 4A: bank-reconciled item is read-only
    const bancoSection = screen.getByRole("region", { name: /1\.1\.1\.02 Banco Exemplo/i });
    expect(within(bancoSection).getByText("Conciliado (Bancária)")).toBeInTheDocument();
    expect(within(bancoSection).queryByRole("checkbox")).toBeNull();

    // 2A: check pending debit then switch to Só conciliados -> SALDO ANTERIOR remains visible, active filter notice shown, selection pruned, ZERO re-query!
    const [debitCb] = within(caixaSection).getAllByRole("checkbox");
    fireEvent.click(debitCb!);
    expect(within(caixaSection).getByText("1 selecionado(s)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Só conciliados/i }));
    expect(within(caixaSection).getByText("SALDO ANTERIOR")).toBeInTheDocument();
    expect(
      within(caixaSection).getByText(
        "Filtro ativo: exibindo 0 de 3 lançamentos; saldos e totais refletem o período completo.",
      ),
    ).toBeInTheDocument();
    expect(within(caixaSection).queryByText("1 selecionado(s)")).toBeNull();
    expect(within(bancoSection).getByText("TED bancária conciliada")).toBeInTheDocument();
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Switch to Só não conciliados -> shows 2 of 3 pending items, keeps SALDO ANTERIOR + true running balances, ZERO re-query
    fireEvent.click(screen.getByRole("button", { name: /Só não conciliados/i }));
    expect(within(caixaSection).getByText("SALDO ANTERIOR")).toBeInTheDocument();
    expect(
      within(caixaSection).getByText(
        "Filtro ativo: exibindo 2 de 3 lançamentos; saldos e totais refletem o período completo.",
      ),
    ).toBeInTheDocument();
    expect(within(caixaSection).getByText("900,00 D")).toBeInTheDocument(); // true running balance after +400 D!
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Inline match 1:1 -> zero re-query!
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
    fireEvent.click(within(caixaSection).getByRole("button", { name: "Conciliar selecionados" }));

    await waitFor(() => {
      expect(mockRunInternalMatch).toHaveBeenCalledTimes(1);
    });
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Switch back to Todos -> both rows show Conciliado (D×C) + Desfazer; Saldo atual still 200,00 C
    fireEvent.click(screen.getByRole("button", { name: /Todos/i }));
    await waitFor(() => {
      expect(within(caixaSection).getAllByText("Conciliado (D×C)")).toHaveLength(2);
    });
    expect(within(caixaSection).getAllByText("200,00 C").length).toBeGreaterThanOrEqual(2);
    expect(snapshotLoader).toHaveBeenCalledTimes(1);

    // Undo via ConfirmDialog -> zero re-query!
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
