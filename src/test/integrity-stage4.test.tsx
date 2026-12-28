import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isValidIsoDate, month, months, iso } from "@/lib/books";

const mockRefetchBankAccounts = vi.fn();
const mockRefetchAccounts = vi.fn();
let mockBankAccountsState: {
  data: unknown[] | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => void;
} = {
  data: [],
  isLoading: false,
  isError: false,
  error: null,
  refetch: mockRefetchBankAccounts,
};
let mockAccountsState: {
  data: unknown[] | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => void;
} = {
  data: [],
  isLoading: false,
  isError: false,
  error: null,
  refetch: mockRefetchAccounts,
};

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "user-1", email: "teste@example.com" },
    entity: { id: "ent-1", name: "Entidade Teste", functionalCurrency: "BRL", role: "owner" },
    canEdit: true,
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: "user-1" }, authReady: true }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
  useSearch: () => ({}),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/hooks/use-cadastros", () => ({
  keys: {
    accounts: (id: string) => ["accounts", id],
    bankAccounts: (id: string) => ["bank-accounts", id],
    categories: (id: string) => ["categories", id],
  },
  useBankAccounts: () => mockBankAccountsState,
  useAccounts: () => mockAccountsState,
  useCategories: () => ({
    data: [],
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-financeiro", () => {
  const empty = () => ({
    data: [],
    isLoading: false,
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  });
  return {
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
      isLoading: false,
      isPending: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    }),
    rebuildEntityMonthlyAggregates: vi.fn().mockResolvedValue(undefined),
    useFinancialTransactions: empty,
    useFinancialTransactionsScoped: empty,
    useJournalEntries: empty,
    useJournalEntriesInRange: empty,
    useJournalEntryLines: empty,
    useJournalEntryLinesByEntryIds: empty,
    useJournalEntryLinesByAccount: empty,
    useFinancialSplits: empty,
    useFinancialSplitsByTxnIds: empty,
    useClassificationRules: empty,
  };
});

vi.mock("@/hooks/use-extratos", () => {
  const empty = () => ({
    data: [],
    isLoading: false,
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  });
  return {
    useBankTransactions: empty,
    useBankTransactionsScoped: empty,
  };
});

vi.mock("@/lib/firebase", () => ({
  db: {},
  auth: {},
  OperationType: {},
  handleFirestoreError: () => {
    throw Error("unexpected");
  },
}));

vi.mock("@/integrations/firebase/controls", () => ({
  controls: vi.fn(async () => []),
  listControlsByKinds: vi.fn(async () => []),
  saveControls: vi.fn(async () => {}),
}));

vi.mock("@/integrations/firebase/db", () => ({
  listContacts: vi.fn(async () => []),
  saveBankAccount: vi.fn(),
  toggleBankAccountActive: vi.fn(),
  createChartAccount: vi.fn(),
  deleteChartAccount: vi.fn(),
  importChartAccounts: vi.fn(),
  listChartAccounts: vi.fn(async () => []),
  toggleChartAccountActive: vi.fn(),
  updateChartAccount: vi.fn(),
}));

import { BankAccountsPage } from "@/components/bank-accounts-page";
import { ChartOfAccountsPage } from "@/components/chart-of-accounts-page";
import { Workbench } from "@/components/workbench/workbench";

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
}

describe("Etapa 4 — Erro ≠ Vazio, Cards × Filtros e Data Inválida", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBankAccountsState = {
      data: [],
      isLoading: false,
      isError: false,
      error: null,
      refetch: mockRefetchBankAccounts,
    };
    mockAccountsState = {
      data: [],
      isLoading: false,
      isError: false,
      error: null,
      refetch: mockRefetchAccounts,
    };
  });

  it("exibe estado de erro com 'Tentar novamente' em vez de estado vazio quando consulta falha", () => {
    mockBankAccountsState = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error("Missing or insufficient permissions."),
      refetch: mockRefetchBankAccounts,
    };

    const client = makeClient();
    render(
      <QueryClientProvider client={client}>
        <BankAccountsPage />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/Não foi possível carregar as contas bancárias/i)).toBeInTheDocument();
    expect(screen.queryByText(/Nenhuma conta bancária/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Tentar novamente/i }));
    expect(mockRefetchBankAccounts).toHaveBeenCalledTimes(1);
  });

  it("exibe estado de erro no Plano de Contas em vez de 'Nenhuma conta encontrada'", () => {
    mockAccountsState = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error("network unavailable"),
      refetch: mockRefetchAccounts,
    };

    const client = makeClient();
    render(
      <QueryClientProvider client={client}>
        <ChartOfAccountsPage />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/Não foi possível carregar o plano de contas/i)).toBeInTheDocument();
    expect(screen.queryByText(/Nenhuma conta encontrada/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Tentar novamente/i }));
    expect(mockRefetchAccounts).toHaveBeenCalledTimes(1);
  });

  it("atualiza registros e filtro em /balancete quando a tabela é filtrada", async () => {
    const client = makeClient();
    mockAccountsState = {
      data: [
        {
          id: "acc-alfa",
          code: "1.1.01",
          description: "Conta Alfa",
          nature: 1,
          level: 3,
          account_type: "analytic",
          is_active: true,
        },
        {
          id: "acc-beta",
          code: "1.1.02",
          description: "Conta Beta",
          nature: 1,
          level: 3,
          account_type: "analytic",
          is_active: true,
        },
      ],
      isLoading: false,
      isError: false,
      error: null,
      refetch: mockRefetchAccounts,
    };
    client.setQueryData(["controls", "ent-1", "user-1"], []);

    const { container } = render(
      <QueryClientProvider client={client}>
        <Workbench page="balancete" title="Balancete" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("Conta Alfa");
      expect(container.textContent).toContain("Conta Beta");
      expect(container.textContent).toContain("2 registros");
    });

    const searchInput = screen.getByLabelText("Buscar na tabela");
    fireEvent.change(searchInput, { target: { value: "Alfa" } });

    await waitFor(() => {
      const tableText = container.querySelector("table")?.textContent ?? "";
      expect(tableText).toContain("Conta Alfa");
      expect(tableText).not.toContain("Conta Beta");
      expect(container.textContent).toContain("1 de 2 registros");
    });
  });

  it("valida datas ISO e protege month()/months() contra datas inválidas sem lançar RangeError", () => {
    expect(isValidIsoDate("2026-02-28")).toBe(true);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("")).toBe(false);
    expect(isValidIsoDate("invalido")).toBe(false);

    expect(month("2026-02-30", 1)).toBe("");
    expect(month("abc", 1)).toBe("");
    expect(months("2026-02-30", "2026-04-01")).toEqual([]);
    expect(months("2026-05-01", "2026-01-01")).toEqual([]);
    expect(months("2026-01-01", "2026-03-31")).toEqual(["2026-01", "2026-02", "2026-03"]);
  });

  it("mantém a tela renderizada e mostra erro inline quando o período tem data inválida ou invertida", async () => {
    const today = iso();
    const client = makeClient();
    client.setQueryData(["contacts", "ent-1", "user-1"], []);
    client.setQueryData(["controls", "ent-1", "user-1"], []);

    render(
      <QueryClientProvider client={client}>
        <Workbench page="evolucao" title="Evolução Mensal" />
      </QueryClientProvider>,
    );

    const deInput = screen.getByLabelText("De");
    const ateInput = screen.getByLabelText("Até");

    // Enter inverted dates (start > end) -> inline alert, no crash, page stays rendered
    fireEvent.change(deInput, { target: { value: "2026-12-31" } });
    fireEvent.change(ateInput, { target: { value: "2026-01-01" } });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/não pode ser maior que a data final/i);
    });
    expect(screen.getByText("Evolução Mensal")).toBeInTheDocument();

    // Clear date (invalid) -> inline alert, still rendered without throwing
    fireEvent.change(deInput, { target: { value: "" } });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Data inválida/i);
    });

    // Restore valid range -> alert disappears
    fireEvent.change(deInput, { target: { value: today } });
    fireEvent.change(ateInput, { target: { value: today } });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});
