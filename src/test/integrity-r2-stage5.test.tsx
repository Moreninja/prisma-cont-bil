import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createAppQueryClient,
  getRouter,
  QUERY_STALE_TIME_MS,
  RoutePendingFallback,
} from "@/router";
import { Workbench } from "@/components/workbench/workbench";
import { PeriodProvider, resetPeriodStoreForTests } from "@/hooks/use-period";
import { iso } from "@/lib/books";

const today = iso();

const mockListChartAccounts = vi.fn();
const mockListBankAccounts = vi.fn();
const mockListCategories = vi.fn();
const mockListContacts = vi.fn();
const mockListBankTransactions = vi.fn();
const mockListBankTransactionsScoped = vi.fn();
const mockListFinancialTransactions = vi.fn();
const mockListFinancialTransactionsScoped = vi.fn();
const mockListFinancialSplits = vi.fn();
const mockListFinancialSplitsByTxnIds = vi.fn();
const mockListJournalEntries = vi.fn();
const mockListJournalEntriesInRange = vi.fn();
const mockListJournalEntryLines = vi.fn();
const mockListJournalEntryLinesByEntryIds = vi.fn();
const mockListJournalEntryLinesByAccount = vi.fn();
const mockControls = vi.fn();
const mockListControlsByKinds = vi.fn();
const mockLoadMonthlyAggregates = vi.fn();

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "u-cache", email: "cache@example.com" },
    entity: { id: "ent-cache", name: "Empresa Cache", functionalCurrency: "BRL", role: "owner" },
    canEdit: true,
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: "u-cache" }, authReady: true }),
}));

vi.mock("@tanstack/react-router", async () => {
  const actual =
    await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
  return {
    ...actual,
    Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
      <a href={to}>{children}</a>
    ),
    useSearch: () => ({}),
  };
});

vi.mock("@/integrations/firebase/db", () => ({
  listChartAccounts: (...args: unknown[]) => mockListChartAccounts(...args),
  listBankAccounts: (...args: unknown[]) => mockListBankAccounts(...args),
  listCategories: (...args: unknown[]) => mockListCategories(...args),
  listContacts: (...args: unknown[]) => mockListContacts(...args),
  listBankTransactions: (...args: unknown[]) => mockListBankTransactions(...args),
  listBankTransactionsScoped: (...args: unknown[]) => mockListBankTransactionsScoped(...args),
  listImportBatches: vi.fn().mockResolvedValue([]),
  saveContact: vi.fn(),
  toggleContactActive: vi.fn(),
}));

vi.mock("@/integrations/firebase/accounting-db", () => ({
  listFinancialTransactions: (...args: unknown[]) => mockListFinancialTransactions(...args),
  listFinancialTransactionsScoped: (...args: unknown[]) =>
    mockListFinancialTransactionsScoped(...args),
  listFinancialSplits: (...args: unknown[]) => mockListFinancialSplits(...args),
  listFinancialSplitsByTxnIds: (...args: unknown[]) => mockListFinancialSplitsByTxnIds(...args),
  listJournalEntries: (...args: unknown[]) => mockListJournalEntries(...args),
  listJournalEntriesInRange: (...args: unknown[]) => mockListJournalEntriesInRange(...args),
  listJournalEntryLines: (...args: unknown[]) => mockListJournalEntryLines(...args),
  listJournalEntryLinesByEntryIds: (...args: unknown[]) =>
    mockListJournalEntryLinesByEntryIds(...args),
  listJournalEntryLinesByAccount: (...args: unknown[]) =>
    mockListJournalEntryLinesByAccount(...args),
  listClassificationRules: vi.fn().mockResolvedValue([]),
  applyRuleMatchesInBatch: vi.fn(),
  createJournalEntryWithLines: vi.fn(),
}));

vi.mock("@/integrations/firebase/controls", () => ({
  controls: (...args: unknown[]) => mockControls(...args),
  listControlsByKinds: (...args: unknown[]) => mockListControlsByKinds(...args),
  saveControls: vi.fn(),
  controlRef: vi.fn(),
  writeControl: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/integrations/firebase/monthly-aggregates", () => ({
  loadMonthlyAggregates: (...args: unknown[]) => mockLoadMonthlyAggregates(...args),
  rebuildMonthlyAggregatesFromData: vi.fn().mockResolvedValue({
    meta: {
      id: "agg_meta",
      kind: "agg_meta",
      name: "Meta",
      date: "2026-12-01",
      amount: 0,
      data: {},
    },
    monthControls: [],
  }),
  safeApplyMonthlyAggregateDeltas: vi.fn().mockResolvedValue(null),
}));

function seedSpies() {
  mockListChartAccounts.mockResolvedValue([
    {
      id: "acc-bank",
      code: "1.01.01",
      description: "Banco Principal",
      nature: 1,
      account_type: "analytic",
      is_active: true,
      level: 3,
      parent_id: null,
      updated_at: today,
    },
    {
      id: "acc-exp",
      code: "3.02.01",
      description: "Despesa Geral",
      nature: 4,
      account_type: "analytic",
      is_active: true,
      level: 3,
      parent_id: null,
      updated_at: today,
    },
  ]);
  mockListBankAccounts.mockResolvedValue([
    {
      id: "bank-1",
      name: "Conta Corrente",
      ledger_account_id: "acc-bank",
      currency: "BRL",
      opening_balance: 1000,
      opening_balance_date: "2026-01-01",
      updated_at: today,
    },
  ]);
  mockListCategories.mockResolvedValue([
    {
      id: "cat-exp",
      name: "Fornecedores",
      ledger_account_id: "acc-exp",
      is_active: true,
      updated_at: today,
    },
  ]);
  mockListContacts.mockResolvedValue([]);
  const bankTxns = [
    {
      id: "btxn-1",
      bank_account_id: "bank-1",
      txn_date: today,
      amount: -100,
      original_description: "Pagamento",
      processing_status: "imported",
      updated_at: today,
    },
  ];
  mockListBankTransactions.mockResolvedValue(bankTxns);
  mockListBankTransactionsScoped.mockResolvedValue(bankTxns);
  mockListFinancialTransactions.mockResolvedValue([]);
  mockListFinancialTransactionsScoped.mockResolvedValue([]);
  mockListFinancialSplits.mockResolvedValue([]);
  mockListFinancialSplitsByTxnIds.mockResolvedValue([]);
  mockListJournalEntries.mockResolvedValue([]);
  mockListJournalEntriesInRange.mockResolvedValue([]);
  mockListJournalEntryLines.mockResolvedValue([]);
  mockListJournalEntryLinesByEntryIds.mockResolvedValue([]);
  mockListJournalEntryLinesByAccount.mockResolvedValue([]);
  const ctrlRows = [
    {
      id: "title-1",
      kind: "title",
      name: "Energia elétrica",
      date: today,
      amount: -25000,
      data: { original: "25000" },
    },
  ];
  mockControls.mockResolvedValue(ctrlRows);
  mockListControlsByKinds.mockResolvedValue(ctrlRows);
  mockLoadMonthlyAggregates.mockResolvedValue({
    initialized: true,
    meta: {
      id: "agg_meta",
      kind: "agg_meta",
      name: "Resumos mensais",
      date: today,
      amount: 0,
      data: { version: "1", syncedAt: today },
    },
    monthControls: [],
    byMonth: new Map(),
    usedFallback: false,
  });
}

describe("Rodada 2 — Etapa 5: Cache entre rotas e transição limpa", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    resetPeriodStoreForTests();
    seedSpies();
  });

  it("reaproveita cache do QueryClient em dashboard → balancete → dre → dashboard sem ler journal_entry_lines nem refazer cadastros", async () => {
    const qc = createAppQueryClient();

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="dashboard" title="Visão geral" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Caixa disponível consolidado")).toBeInTheDocument();
    });

    // Dashboard lê cadastros, resumos mensais agregados e extratos do período — ZERO leituras de journal_entry_lines!
    expect(mockListChartAccounts).toHaveBeenCalledTimes(1);
    expect(mockListBankAccounts).toHaveBeenCalledTimes(1);
    expect(mockListCategories).toHaveBeenCalledTimes(1);
    expect(mockLoadMonthlyAggregates).toHaveBeenCalledTimes(1);
    expect(mockListBankTransactionsScoped).toHaveBeenCalledTimes(1);
    expect(mockListJournalEntryLines).toHaveBeenCalledTimes(0);
    expect(mockListJournalEntries).toHaveBeenCalledTimes(0);
    expect(mockListContacts).toHaveBeenCalledTimes(0);

    // Troca de período no Dashboard: 0 novas consultas de cadastros ou resumos mensais
    fireEvent.click(screen.getByRole("button", { name: "Últimos 30 dias" }));
    fireEvent.click(screen.getByRole("button", { name: "Ano atual" }));
    expect(mockListChartAccounts).toHaveBeenCalledTimes(1);
    expect(mockListBankAccounts).toHaveBeenCalledTimes(1);
    expect(mockListCategories).toHaveBeenCalledTimes(1);
    expect(mockLoadMonthlyAggregates).toHaveBeenCalledTimes(1);
    expect(mockListJournalEntryLines).toHaveBeenCalledTimes(0);

    // Navega para /balancete: exibe Balancete (NUNCA conteúdo do Dashboard) com 0 novos fetches em cadastros/resumos
    rerender(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="balancete" title="Balancete" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Balancete" })).toBeInTheDocument();
      expect(screen.getAllByText(/Banco Principal/).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("Caixa disponível consolidado")).not.toBeInTheDocument();
    expect(screen.queryByText("Maiores despesas")).not.toBeInTheDocument();

    expect(mockListChartAccounts).toHaveBeenCalledTimes(1);
    expect(mockListBankAccounts).toHaveBeenCalledTimes(1);
    expect(mockLoadMonthlyAggregates).toHaveBeenCalledTimes(1);
    expect(mockListJournalEntryLines).toHaveBeenCalledTimes(0);
    expect(mockListContacts).toHaveBeenCalledTimes(0);

    // Navega para /dre: 0 refetch em cadastros e resumos mensais
    rerender(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="dre" title="DRE" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "DRE" })).toBeInTheDocument();
    });
    expect(screen.queryByText("Caixa disponível consolidado")).not.toBeInTheDocument();

    expect(mockListContacts).toHaveBeenCalledTimes(0);
    expect(mockListChartAccounts).toHaveBeenCalledTimes(1);
    expect(mockListBankAccounts).toHaveBeenCalledTimes(1);
    expect(mockListCategories).toHaveBeenCalledTimes(1);
    expect(mockLoadMonthlyAggregates).toHaveBeenCalledTimes(1);
    expect(mockListJournalEntryLines).toHaveBeenCalledTimes(0);

    // Volta para /dashboard e depois /balancete: 0 novas consultas de cadastros/resumos/linhas
    rerender(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="dashboard" title="Visão geral" />
        </PeriodProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText("Caixa disponível consolidado")).toBeInTheDocument();
    });

    rerender(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="balancete" title="Balancete" />
        </PeriodProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Balancete" })).toBeInTheDocument();
    });

    expect(mockListChartAccounts).toHaveBeenCalledTimes(1);
    expect(mockListBankAccounts).toHaveBeenCalledTimes(1);
    expect(mockListCategories).toHaveBeenCalledTimes(1);
    expect(mockLoadMonthlyAggregates).toHaveBeenCalledTimes(1);
    expect(mockListJournalEntryLines).toHaveBeenCalledTimes(0);
    expect(mockListContacts).toHaveBeenCalledTimes(0);
  });

  it("carrega apenas resumos e cadastros essenciais ao abrir /balancete diretamente sem ler journal_entry_lines", async () => {
    const qc = createAppQueryClient();

    render(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="balancete" title="Balancete" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Balancete" })).toBeInTheDocument();
      expect(screen.getAllByText(/Banco Principal/).length).toBeGreaterThan(0);
    });

    expect(screen.queryByText("Caixa disponível consolidado")).not.toBeInTheDocument();
    expect(screen.queryByText("Central de pendências")).not.toBeInTheDocument();

    // Coleções que /balancete usa
    expect(mockListChartAccounts).toHaveBeenCalledTimes(1);
    expect(mockListBankAccounts).toHaveBeenCalledTimes(1);
    expect(mockLoadMonthlyAggregates).toHaveBeenCalledTimes(1);
    expect(mockListControlsByKinds).toHaveBeenCalledTimes(1);

    // Coleções que /balancete NÃO lê mais linha por linha
    expect(mockListJournalEntryLines).toHaveBeenCalledTimes(0);
    expect(mockListJournalEntries).toHaveBeenCalledTimes(0);
    expect(mockListBankTransactions).toHaveBeenCalledTimes(0);
    expect(mockListBankTransactionsScoped).toHaveBeenCalledTimes(0);
    expect(mockListCategories).toHaveBeenCalledTimes(0);
    expect(mockListFinancialTransactions).toHaveBeenCalledTimes(0);
    expect(mockListFinancialSplits).toHaveBeenCalledTimes(0);
    expect(mockListContacts).toHaveBeenCalledTimes(0);
  });

  it("configura cache padrão no router e transição imediata sem fallback silencioso para Dashboard", () => {
    const router = getRouter();
    const queryDefaults = router.options.context.queryClient.getDefaultOptions().queries;

    expect(queryDefaults?.staleTime).toBe(QUERY_STALE_TIME_MS);
    expect(queryDefaults?.refetchOnWindowFocus).toBe(false);
    expect(queryDefaults?.refetchOnReconnect).toBe(false);
    expect(router.options.defaultPendingMs).toBe(0);
    expect(router.options.defaultPendingComponent).toBe(RoutePendingFallback);

    const qc = createAppQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <PeriodProvider entityId="ent-cache">
          <Workbench page="tela-inexistente" title="Tela inexistente" />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByText("Caixa disponível consolidado")).not.toBeInTheDocument();
  });
});
