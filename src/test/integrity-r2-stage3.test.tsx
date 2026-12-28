import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { computePeriodPreset, evaluatePeriodInputs, periodStorageKey } from "@/lib/period";
import { PeriodProvider, resetPeriodStoreForTests } from "@/hooks/use-period";

const mockBankAccounts = [
  {
    id: "bank_1",
    entity_id: "ent_period",
    institution_name: "Banco Teste",
    name: "Conta Principal",
    ledger_account_id: "acc_bank",
    currency: "BRL",
    opening_balance: 0,
    opening_balance_date: "2026-01-01",
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

const mockBankTransactions = [
  {
    id: "bt_dec",
    entity_id: "ent_period",
    bank_account_id: "bank_1",
    batch_id: "imp_1",
    txn_date: "2026-12-15",
    sequence: 1,
    original_description: "MOVIMENTO VALIDO DEZEMBRO",
    original_history: null,
    complement: null,
    external_id: null,
    amount: -100,
    direction: "out" as const,
    bank_balance: null,
    currency: "BRL",
    source_ref: null,
    dedupe_hash: "h_dec",
    processing_status: "imported",
    notes: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
  },
  {
    id: "bt_nov",
    entity_id: "ent_period",
    bank_account_id: "bank_1",
    batch_id: "imp_1",
    txn_date: "2026-11-15",
    sequence: 2,
    original_description: "MOVIMENTO NOVEMBRO",
    original_history: null,
    complement: null,
    external_id: null,
    amount: -200,
    direction: "out" as const,
    bank_balance: null,
    currency: "BRL",
    source_ref: null,
    dedupe_hash: "h_nov",
    processing_status: "imported",
    notes: null,
    created_at: "2026-11-15T00:00:00.000Z",
    updated_at: "2026-11-15T00:00:00.000Z",
  },
];

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "u1", email: "dev@test.com" },
    entity: { id: "ent_period", name: "Empresa Período", functionalCurrency: "BRL", role: "owner" },
    canEdit: true,
  }),
}));

vi.mock("@/hooks/use-cadastros", () => ({
  useAccounts: () => ({ data: [], isPending: false, isError: false }),
  useBankAccounts: () => ({ data: mockBankAccounts, isPending: false, isError: false }),
  useCategories: () => ({ data: [], isPending: false, isError: false }),
}));

vi.mock("@/hooks/use-financeiro", () => ({
  financeiroKeys: {
    monthlyAggregates: (entityId: string) => ["monthly-aggregates", entityId],
  },
  useMonthlyAggregates: () => ({
    data: {
      initialized: true,
      meta: {
        id: "agg_meta",
        kind: "agg_meta",
        name: "Meta",
        date: "2026-12-01",
        amount: 0,
        data: {},
      },
      monthControls: [],
      byMonth: new Map(),
      usedFallback: false,
    },
    isPending: false,
    isError: false,
  }),
  rebuildEntityMonthlyAggregates: vi.fn().mockResolvedValue(undefined),
  useFinancialTransactions: () => ({ data: [], isPending: false, isError: false }),
  useFinancialTransactionsScoped: () => ({ data: [], isPending: false, isError: false }),
  useJournalEntries: () => ({ data: [], isPending: false, isError: false }),
  useJournalEntriesInRange: () => ({ data: [], isPending: false, isError: false }),
  useJournalEntryLines: () => ({ data: [], isPending: false, isError: false }),
  useJournalEntryLinesByEntryIds: () => ({ data: [], isPending: false, isError: false }),
  useJournalEntryLinesByAccount: () => ({ data: [], isPending: false, isError: false }),
  useFinancialSplits: () => ({ data: [], isPending: false, isError: false }),
  useFinancialSplitsByTxnIds: () => ({ data: [], isPending: false, isError: false }),
  useClassificationRules: () => ({ data: [], isPending: false, isError: false }),
}));

vi.mock("@/hooks/use-extratos", () => ({
  useBankTransactions: () => ({ data: mockBankTransactions, isPending: false, isError: false }),
  useBankTransactionsScoped: (
    _entityId: string,
    scope: { startDate?: string; endDate?: string },
  ) => ({
    data: mockBankTransactions.filter((t) => {
      if (scope.startDate && t.txn_date < scope.startDate) return false;
      if (scope.endDate && t.txn_date > scope.endDate) return false;
      return true;
    }),
    isPending: false,
    isError: false,
  }),
}));

vi.mock("@/integrations/firebase/controls", () => ({
  controls: async () => [],
  listControlsByKinds: async () => [],
  saveControls: async () => undefined,
}));

vi.mock("@/integrations/firebase/db", () => ({
  listContacts: async () => [],
}));

import { Workbench } from "@/components/workbench/workbench";

describe("Rodada 2 — Etapa 3: período global persistente e proteção contra período inválido", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPeriodStoreForTests();
  });

  it("calcula corretamente todos os atalhos de período (Mês atual, Mês anterior, 30 dias, 90 dias, Ano atual)", () => {
    expect(computePeriodPreset("current_month", "2026-12-19")).toEqual({
      start: "2026-12-01",
      end: "2026-12-31",
    });
    expect(computePeriodPreset("previous_month", "2026-12-19")).toEqual({
      start: "2026-11-01",
      end: "2026-11-30",
    });
    expect(computePeriodPreset("previous_month", "2026-01-10")).toEqual({
      start: "2025-12-01",
      end: "2025-12-31",
    });
    expect(computePeriodPreset("last_30_days", "2026-12-19")).toEqual({
      start: "2026-11-20",
      end: "2026-12-19",
    });
    expect(computePeriodPreset("last_90_days", "2026-12-19")).toEqual({
      start: "2026-09-21",
      end: "2026-12-19",
    });
    expect(computePeriodPreset("current_year", "2026-12-19")).toEqual({
      start: "2026-01-01",
      end: "2026-12-31",
    });
  });

  it("preserva o último período válido quando intervalo é invertido ou inválido", () => {
    const valid = { start: "2026-12-01", end: "2026-12-31" };
    const inverted = evaluatePeriodInputs("2026-12-31", "2026-12-01", valid);
    expect(inverted.validRange).toEqual(valid);
    expect(inverted.dateError).toContain("01/12/2026 a 31/12/2026");

    const empty = evaluatePeriodInputs("", "2026-12-31", valid);
    expect(empty.validRange).toEqual(valid);
    expect(empty.dateError).toContain("01/12/2026 a 31/12/2026");
  });

  it("persiste período selecionado ao trocar de aba e após recarregar a página", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent_period">
          <Workbench page="dashboard" title="Visão geral" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Data inicial")).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText("Data inicial"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("Data final"), { target: { value: "2026-11-30" } });

    expect(window.localStorage.getItem(periodStorageKey("ent_period"))).toBe(
      JSON.stringify({ start: "2026-11-01", end: "2026-11-30" }),
    );

    // Switch to active tab (/conciliacao) — must keep Nov/2026 and show MOVIMENTO NOVEMBRO
    view.rerender(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent_period">
          <Workbench page="pendencias" title="Central de pendências" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText("MOVIMENTO NOVEMBRO")).toBeInTheDocument());
    expect((screen.getByLabelText("Data inicial") as HTMLInputElement).value).toBe("2026-11-01");
    expect((screen.getByLabelText("Data final") as HTMLInputElement).value).toBe("2026-11-30");
    expect(screen.queryByText("MOVIMENTO VALIDO DEZEMBRO")).toBeNull();

    // Simulate full page reload (clear in-memory store, keep localStorage)
    view.unmount();
    resetPeriodStoreForTests();

    render(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent_period">
          <Workbench page="pendencias" title="Central de pendências" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText("MOVIMENTO NOVEMBRO")).toBeInTheDocument());
    expect((screen.getByLabelText("Data inicial") as HTMLInputElement).value).toBe("2026-11-01");
    expect((screen.getByLabelText("Data final") as HTMLInputElement).value).toBe("2026-11-30");
  });

  it("em período inválido exibe aviso e mantém as linhas do último período válido sem zerar a tabela", async () => {
    window.localStorage.setItem(
      periodStorageKey("ent_period"),
      JSON.stringify({ start: "2026-12-01", end: "2026-12-31" }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent_period">
          <Workbench page="pendencias" title="Central de pendências" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText("MOVIMENTO VALIDO DEZEMBRO")).toBeInTheDocument());

    // Enter inverted end date (Até < De)
    fireEvent.change(screen.getByLabelText("Data final"), { target: { value: "2026-11-01" } });

    expect(screen.getByRole("alert")).toHaveTextContent(/01\/12\/2026 a 31\/12\/2026/);
    // Table MUST NOT zero out!
    expect(screen.getByText("MOVIMENTO VALIDO DEZEMBRO")).toBeInTheDocument();

    // Also test clearing start date
    fireEvent.change(screen.getByLabelText("Data inicial"), { target: { value: "" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/01\/12\/2026 a 31\/12\/2026/);
    expect(screen.getByText("MOVIMENTO VALIDO DEZEMBRO")).toBeInTheDocument();

    // Clicking "Restaurar válido" snaps inputs back and clears alert
    fireEvent.click(screen.getByRole("button", { name: "Restaurar válido" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText("Data inicial") as HTMLInputElement).value).toBe("2026-12-01");
    expect((screen.getByLabelText("Data final") as HTMLInputElement).value).toBe("2026-12-31");
  });
});
