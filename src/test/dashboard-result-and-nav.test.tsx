import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import { ledger } from "@/lib/books";
import {
  buildMonthlyAggregatesFromLedger,
  summarizeResultFromAggregates,
} from "@/lib/monthly-aggregates";
import { buildMonthlyResultSeries, buildTopResultExpenses } from "@/lib/dashboard-result";
import {
  ensureActiveGroupOpen,
  findGroupIdForPathname,
  getInitialOpenGroupIds,
  NAV_ACCORDION_STORAGE_KEY,
  NAV_GROUPS,
  toggleGroupId,
} from "@/lib/nav";

let mockPathname = "/dashboard";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    className,
  }: {
    to: string;
    children: React.ReactNode | ((props: { isActive: boolean }) => React.ReactNode);
    className?: string;
  }) => {
    const isActive = mockPathname === to;
    return (
      <a href={to} className={className} data-active={isActive ? "true" : "false"}>
        {typeof children === "function" ? children({ isActive }) : children}
      </a>
    );
  },
  Outlet: () => <div data-testid="outlet-content">Conteúdo da tela</div>,
  useNavigate: () => vi.fn(),
  useRouterState: ({
    select,
  }: {
    select: (state: {
      status: string;
      location: { pathname: string };
      resolvedLocation?: { pathname: string };
    }) => unknown;
  }) =>
    select({
      status: "idle",
      location: { pathname: mockPathname },
      resolvedLocation: { pathname: mockPathname },
    }),
}));

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "u-test", email: "teste@prisma.app" },
    entity: {
      id: "ent-test",
      name: "Entidade Teste",
      role: "owner",
      functionalCurrency: "BRL",
    },
    entities: [
      {
        id: "ent-test",
        name: "Entidade Teste",
        role: "owner",
        functionalCurrency: "BRL",
      },
    ],
    setActiveEntity: vi.fn(),
    createEntity: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    signOut: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { AppShell } from "@/components/app-shell";
import { Dashboard } from "@/components/workbench/dashboard";
import type { Books } from "@/components/workbench/model";

function makeAccount(
  id: string,
  code: string,
  description: string,
  nature: 1 | 2 | 3 | 4,
): AccountRecord {
  return {
    id,
    entity_id: "ent-test",
    code,
    short_code: null,
    description,
    nature,
    account_type: "analytic",
    parent_id: null,
    level: code.split(".").length,
    currency: null,
    is_active: true,
    allow_classification: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function makeEntry(
  id: string,
  entry_date: string,
  origin: JournalEntryRecord["origin"] = "manual",
): JournalEntryRecord {
  return {
    id,
    entity_id: "ent-test",
    entry_date,
    description: id,
    origin,
    status: "posted",
    total_debit: 0,
    total_credit: 0,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: null,
    created_at: `${entry_date}T00:00:00Z`,
    updated_at: `${entry_date}T00:00:00Z`,
  };
}

function makeLine(
  id: string,
  entry_id: string,
  account_id: string,
  debit: number,
  credit: number,
): JournalEntryLineRecord {
  return {
    id,
    entity_id: "ent-test",
    entry_id,
    line_no: 1,
    account_id,
    debit,
    credit,
    memo: null,
    contact_id: null,
    currency: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

describe("Dashboard — Maiores despesas e Entradas/saídas mensais pelo resultado do período", () => {
  const bankA = makeAccount("acc-bank-a", "1.1.01", "Banco A", 1);
  const bankB = makeAccount("acc-bank-b", "1.1.02", "Banco B", 1);
  const revenueSales = makeAccount("acc-rev-sales", "4.1.01", "Receita de Serviços", 4);
  const expFood = makeAccount("acc-exp-food", "4.2.01", "Alimentação", 4);
  const expRent = makeAccount("acc-exp-rent", "4.2.02", "Aluguel", 4);
  const expRefunded = makeAccount("acc-exp-ref", "4.2.03", "Viagens", 4);
  const accountById = new Map<string, AccountRecord>([
    [bankA.id, bankA],
    [bankB.id, bankB],
    [revenueSales.id, revenueSales],
    [expFood.id, expFood],
    [expRent.id, expRent],
    [expRefunded.id, expRefunded],
  ]);

  const entries: JournalEntryRecord[] = [
    // Prior month (Feb 2026): should NOT leak into March period
    makeEntry("e-feb-food", "2026-02-10", "manual"),
    makeEntry("e-feb-rev", "2026-02-15", "manual"),
    // Opening entry on Mar 1: should NOT count as period result
    makeEntry("e-mar-open", "2026-03-01", "opening"),
    // March Alimentação: debit 1.000, credit 100 => net expense 900
    makeEntry("e-mar-food-d", "2026-03-05", "manual"),
    makeEntry("e-mar-food-c", "2026-03-12", "manual"),
    // March Aluguel: debit 1.500
    makeEntry("e-mar-rent", "2026-03-08", "manual"),
    // March Receita: credit 3.000, debit 200 (dedução) => net revenue 2.800
    makeEntry("e-mar-rev-c", "2026-03-10", "manual"),
    makeEntry("e-mar-rev-d", "2026-03-11", "manual"),
    // March Viagens: debit 100, credit 100 => net 0 (excluded)
    makeEntry("e-mar-zero", "2026-03-14", "manual"),
    // March Transfer between Bank A and Bank B: 5.000 (excluded from result)
    makeEntry("e-mar-transfer", "2026-03-20", "transfer"),
    // March closing entry: should NOT count as period result
    makeEntry("e-mar-close", "2026-03-31", "closing"),
  ];

  const lines: JournalEntryLineRecord[] = [
    // Feb
    makeLine("l1", "e-feb-food", expFood.id, 500, 0),
    makeLine("l2", "e-feb-food", bankA.id, 0, 500),
    makeLine("l3", "e-feb-rev", bankA.id, 1200, 0),
    makeLine("l4", "e-feb-rev", revenueSales.id, 0, 1200),
    // Opening
    makeLine("l5", "e-mar-open", expFood.id, 777, 0),
    makeLine("l6", "e-mar-open", bankA.id, 0, 777),
    // Mar Food debit 1000, credit 100 => 900
    makeLine("l7", "e-mar-food-d", expFood.id, 1000, 0),
    makeLine("l8", "e-mar-food-d", bankA.id, 0, 1000),
    makeLine("l9", "e-mar-food-c", bankA.id, 100, 0),
    makeLine("l10", "e-mar-food-c", expFood.id, 0, 100),
    // Mar Rent debit 1500
    makeLine("l11", "e-mar-rent", expRent.id, 1500, 0),
    makeLine("l12", "e-mar-rent", bankA.id, 0, 1500),
    // Mar Revenue credit 3000, debit 200 => 2800
    makeLine("l13", "e-mar-rev-c", bankA.id, 3000, 0),
    makeLine("l14", "e-mar-rev-c", revenueSales.id, 0, 3000),
    makeLine("l15", "e-mar-rev-d", revenueSales.id, 200, 0),
    makeLine("l16", "e-mar-rev-d", bankA.id, 0, 200),
    // Mar Viagens net 0
    makeLine("l17", "e-mar-zero", expRefunded.id, 100, 100),
    // Mar Transfer Bank A -> Bank B: 5000
    makeLine("l18", "e-mar-transfer", bankB.id, 5000, 0),
    makeLine("l19", "e-mar-transfer", bankA.id, 0, 5000),
    // Mar Closing
    makeLine("l20", "e-mar-close", expFood.id, 0, 900),
    makeLine("l21", "e-mar-close", revenueSales.id, 900, 0),
  ];

  it("calcula Maiores despesas pelo movimento líquido D - C do período (Alimentação 1.000 D - 100 C = 900), sem saldo anterior e sem transferências", () => {
    const { byMonth } = buildMonthlyAggregatesFromLedger(entries, lines);
    const summary = summarizeResultFromAggregates(accountById, byMonth, "2026-03-01", "2026-03-31");
    const top = buildTopResultExpenses(summary.byAccount, accountById);

    expect(top).toEqual([
      { id: expRent.id, code: "4.2.02", name: "Aluguel", value: 150_000 },
      { id: expFood.id, code: "4.2.01", name: "Alimentação", value: 90_000 },
    ]);
  });

  it("calcula Entradas e saídas mensais exclusivamente pelo resultado líquido mensal (receitas e despesas), sem saldo anterior e sem transferências", () => {
    const { byMonth } = buildMonthlyAggregatesFromLedger(entries, lines);
    const book = ledger(entries, lines);
    const monthKeys = ["2026-01", "2026-02", "2026-03"];

    const fromAgg = buildMonthlyResultSeries({
      monthKeys,
      endDate: "2026-03-31",
      accountById,
      aggByMonth: byMonth,
      bookRows: [],
    });

    const fromBook = buildMonthlyResultSeries({
      monthKeys,
      endDate: "2026-03-31",
      accountById,
      aggByMonth: null,
      bookRows: book.rows,
    });

    const expected = [
      { ym: "2026-01", revenue: 0, expense: 0, net: 0 },
      { ym: "2026-02", revenue: 120_000, expense: 50_000, net: 70_000 },
      { ym: "2026-03", revenue: 280_000, expense: 240_000, net: 40_000 },
    ];

    expect(fromAgg).toEqual(expected);
    expect(fromBook).toEqual(expected);
  });

  it("respeita recorte parcial no último mês usando boundaryRows sem somar lançamentos após a data final", () => {
    const { byMonth } = buildMonthlyAggregatesFromLedger(entries, lines);
    const book = ledger(entries, lines);
    const marchRows = book.rows.filter((r) => r.date.startsWith("2026-03"));

    // Até 2026-03-10: Aluguel 1.500 (08/03), Alimentação D 1.000 (05/03, antes do crédito de 12/03), Receita C 3.000 (10/03, antes da dedução de 11/03)
    const series = buildMonthlyResultSeries({
      monthKeys: ["2026-02", "2026-03"],
      endDate: "2026-03-10",
      accountById,
      aggByMonth: byMonth,
      bookRows: [],
      boundaryRows: marchRows,
    });

    expect(series).toEqual([
      { ym: "2026-02", revenue: 120_000, expense: 50_000, net: 70_000 },
      { ym: "2026-03", revenue: 300_000, expense: 250_000, net: 50_000 },
    ]);
  });

  it("renderiza Maiores despesas com Alimentação 900,00 e Entradas e saídas mensais pelo resultado líquido no DOM", () => {
    const { byMonth } = buildMonthlyAggregatesFromLedger(entries, lines);
    const resultSummary = summarizeResultFromAggregates(
      accountById,
      byMonth,
      "2026-03-01",
      "2026-03-31",
    );
    const mockBooks: Books = {
      e: "ent-test",
      u: "u-test",
      entity: { id: "ent-test", name: "Entidade Teste", functionalCurrency: "BRL", role: "owner" },
      user: { uid: "u-test", email: "teste@prisma.app" } as Books["user"],
      page: "dashboard",
      canEdit: true,
      busy: false,
      run: vi.fn().mockResolvedValue("done"),
      save: vi.fn().mockResolvedValue(undefined),
      retry: vi.fn().mockResolvedValue([]),
      items: [],
      byId: new Map(),
      accounts: [...accountById.values()],
      banks: [],
      entries: [],
      lines: [],
      book: { invalid: [], rows: [] },
      boundaryRows: [],
      trial: [],
      aggregates: {
        initialized: true,
        meta: null,
        byMonth,
        monthControls: [],
        usedFallback: false,
      },
      resultSummary,
      rebuildingAggregates: false,
      rebuildAggregates: vi.fn().mockResolvedValue(undefined),
      start: "2026-03-01",
      end: "2026-03-31",
      startInput: "2026-03-01",
      endInput: "2026-03-31",
      dateError: null,
      activePreset: "current_month",
      setStart: vi.fn(),
      setEnd: vi.fn(),
      applyPreset: vi.fn(),
      restoreValid: vi.fn(),
      within: (d: string) => d >= "2026-03-01" && d <= "2026-03-31",
      contacts: [],
      categories: [],
      transactions: [],
      financial: [],
      splits: [],
      rules: [],
      loading: false,
      error: undefined,
      analytic: [...accountById.values()],
      period: [],
      accountById,
    };

    render(<Dashboard x={mockBooks} />);
    expect(screen.getByRole("heading", { name: "Maiores despesas" })).toBeInTheDocument();
    expect(screen.getByText("Alimentação")).toBeInTheDocument();
    expect(screen.getByText("900,00")).toBeInTheDocument();
    expect(screen.getByText("Aluguel")).toBeInTheDocument();
    expect(screen.getByText("1.500,00")).toBeInTheDocument();
    expect(screen.queryByText("Viagens")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Entradas e saídas mensais" })).toBeInTheDocument();
    expect(screen.getAllByText("2.800,00").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2.400,00").length).toBeGreaterThan(0);
    cleanup();
  });
});

describe("Menu lateral reorganizado em grupos sanfona", () => {
  beforeEach(() => {
    mockPathname = "/dashboard";
    window.localStorage.removeItem(NAV_ACCORDION_STORAGE_KEY);
  });

  afterEach(() => {
    cleanup();
  });

  it("preserva todas as 25 telas nos grupos corretos com os novos nomes", () => {
    const groupsByLabel = new Map(NAV_GROUPS.map((g) => [g.label, g]));
    expect(NAV_GROUPS.map((g) => g.label)).toEqual([
      "Principal",
      "Financeiro",
      "Contabilidade",
      "Relatórios",
      "Utilitários",
      "Cadastros",
    ]);

    expect(groupsByLabel.get("Principal")?.collapsible).toBe(false);
    expect(groupsByLabel.get("Principal")?.items.map((i) => i.title)).toEqual([
      "Visão Geral",
      "Pendências",
    ]);

    expect(groupsByLabel.get("Financeiro")?.items.map((i) => i.title)).toEqual([
      "Extratos Bancários",
      "Cartões de Crédito",
      "Fluxo de Caixa",
      "Importações",
    ]);

    expect(groupsByLabel.get("Contabilidade")?.items.map((i) => i.title)).toEqual([
      "Conciliação Bancária",
      "Conciliação Geral",
      "Conciliação do Resultado",
      "Lançamentos",
      "Saldos de Abertura",
    ]);

    expect(groupsByLabel.get("Relatórios")?.items.map((i) => i.title)).toEqual([
      "Balancete",
      "Balanço Patrimonial",
      "DRE",
      "DFC",
      "Evolução Patrimonial",
    ]);

    expect(groupsByLabel.get("Utilitários")?.items.map((i) => i.title)).toEqual([
      "Encerramento de Períodos",
      "Parâmetros e Acesso",
      "Histórico",
      "Backup e Restauração",
    ]);

    expect(groupsByLabel.get("Cadastros")?.items.map((i) => i.title)).toEqual([
      "Plano de Contas",
      "Contas Bancárias",
      "Categorias",
      "Centros de Custo",
      "Regras de Classificação",
    ]);

    const allItems = NAV_GROUPS.flatMap((g) => g.items);
    expect(allItems).toHaveLength(25);
  });

  it("gerencia estado dos grupos sanfona (inicia só no grupo ativo, alterna múltiplos grupos, auto-expande rota ativa)", () => {
    expect(findGroupIdForPathname("/dashboard")).toBeNull();
    expect(findGroupIdForPathname("/patrimonial")).toBe("contabilidade");
    expect(findGroupIdForPathname("/periodos")).toBe("utilitarios");

    expect(getInitialOpenGroupIds("/dashboard", null)).toEqual([]);
    expect(getInitialOpenGroupIds("/patrimonial", null)).toEqual(["contabilidade"]);
    expect(getInitialOpenGroupIds("/periodos", ["financeiro"])).toEqual([
      "financeiro",
      "utilitarios",
    ]);

    const opened = toggleGroupId(["financeiro"], "relatorios");
    expect(opened).toEqual(["financeiro", "relatorios"]);
    expect(toggleGroupId(opened, "financeiro")).toEqual(["relatorios"]);
    expect(ensureActiveGroupOpen(["relatorios"], "/categorias")).toEqual([
      "relatorios",
      "cadastros",
    ]);
  });

  it("abre e fecha grupos sanfona ao clicar na barra lateral mantendo Visão Geral sempre visível", () => {
    render(<AppShell />);

    // Topo fixo sempre visível
    expect(screen.getAllByText("Visão Geral").length).toBeGreaterThan(0);
    expect(screen.getByText("Pendências")).toBeInTheDocument();

    // Na rota /dashboard, grupos sanfona iniciam fechados
    const btnFinanceiro = screen.getByRole("button", { name: "Financeiro" });
    const btnContabilidade = screen.getByRole("button", { name: "Contabilidade" });
    const btnUtilitarios = screen.getByRole("button", { name: "Utilitários" });

    expect(btnFinanceiro).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Extratos Bancários")).not.toBeInTheDocument();

    // Abre Financeiro
    fireEvent.click(btnFinanceiro);
    expect(btnFinanceiro).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Extratos Bancários")).toBeInTheDocument();
    expect(screen.getByText("Cartões de Crédito")).toBeInTheDocument();
    expect(screen.getByText("Importações")).toBeInTheDocument();

    // Abre Contabilidade mantendo Financeiro aberto (múltiplos grupos abertos)
    fireEvent.click(btnContabilidade);
    expect(btnFinanceiro).toHaveAttribute("aria-expanded", "true");
    expect(btnContabilidade).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Conciliação Geral")).toBeInTheDocument();
    expect(screen.getByText("Conciliação do Resultado")).toBeInTheDocument();

    // Abre Utilitários e verifica Encerramento de Períodos
    fireEvent.click(btnUtilitarios);
    expect(screen.getByText("Encerramento de Períodos")).toBeInTheDocument();

    // Fecha Financeiro novamente
    fireEvent.click(btnFinanceiro);
    expect(btnFinanceiro).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Extratos Bancários")).not.toBeInTheDocument();
  });
});

describe("Segurança de .env e padronização de lockfile npm", () => {
  const rootDir = process.cwd();

  it("garante .gitignore com .env* e exceção !.env.example e ausência de .env versionável", () => {
    const gitignore = fs.readFileSync(path.join(rootDir, ".gitignore"), "utf8");
    const lines = gitignore.split(/\r?\n/).map((line) => line.trim());
    expect(lines).toContain(".env*");
    expect(lines).toContain("!.env.example");
    expect(fs.existsSync(path.join(rootDir, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, ".env.example"))).toBe(true);
  });

  it("mantém somente package-lock.json sem bun.lock", () => {
    expect(fs.existsSync(path.join(rootDir, "package-lock.json"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "bun.lock"))).toBe(false);
  });
});
