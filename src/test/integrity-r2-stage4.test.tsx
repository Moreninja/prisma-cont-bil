import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

import {
  classifyCategoryDirection,
  filterCategoriesForTitle,
} from "@/integrations/firebase/titles";
import type { AccountRecord, CategoryRecord } from "@/integrations/firebase/db";
import { Titles } from "@/components/workbench/planning";
import type { Books } from "@/components/workbench/model";

const E = "ent_cat";

function acc(
  id: string,
  code: string,
  description: string,
  parent_id: string | null,
  type: "synthetic" | "analytic" = "analytic",
): AccountRecord {
  return {
    id,
    entity_id: E,
    code,
    short_code: null,
    description,
    account_type: type,
    parent_id,
    level: code.split(".").length,
    nature: 4,
    currency: type === "analytic" ? "BRL" : null,
    is_active: true,
    allow_classification: type === "analytic",
    created_at: "",
    updated_at: "",
  };
}

function cat(id: string, name: string, ledger_account_id: string): CategoryRecord {
  return {
    id,
    entity_id: E,
    name,
    ledger_account_id,
    is_active: true,
    created_at: "",
    updated_at: "",
  };
}

const ACCOUNTS: AccountRecord[] = [
  acc("r3", "3", "Resultado", null, "synthetic"),
  acc("r301", "3.01", "Receita Bruta", "r3", "synthetic"),
  acc("a_rev_explicit", "3.01.01", "Receita de Vendas", "r301", "analytic"),
  // Neutrally named category whose parent is "3.01 Receita Bruta" — MUST still be classified as revenue!
  acc("a_rev_neutral", "3.01.02", "Consultoria Mensal", "r301", "analytic"),
  // Expense subgroup nested under "3.01 Receita Bruta" (real-world chart edge case)
  acc("r301_exp", "3.01.03", "Despesas Operacionais", "r301", "synthetic"),
  acc("a_exp_nested", "3.01.03.01", "Material de Escritório", "r301_exp", "analytic"),
  // Standard expense group
  acc("r302", "3.02", "Despesas Administrativas", "r3", "synthetic"),
  acc("a_exp_std", "3.02.01", "Aluguel", "r302", "analytic"),
];

const ACCOUNTS_BY_ID = new Map(ACCOUNTS.map((a) => [a.id, a]));

const CATEGORIES: CategoryRecord[] = [
  cat("c_rev_explicit", "Receita de Vendas", "a_rev_explicit"),
  cat("c_rev_neutral", "Consultoria Mensal", "a_rev_neutral"),
  cat("c_exp_nested", "Material de Escritório", "a_exp_nested"),
  cat("c_exp_std", "Aluguel", "a_exp_std"),
];

function makeBooks(page: "pagar" | "receber"): Books {
  const policy = {
    id: "policy",
    kind: "policy",
    name: "Política",
    date: "",
    amount: 0,
    data: { mode: "accrual" },
  };
  return {
    e: E,
    u: "u1",
    entity: { id: E, name: "Entidade", functionalCurrency: "BRL", role: "owner" },
    user: { uid: "u1" } as Books["user"],
    page,
    canEdit: true,
    busy: false,
    run: vi.fn().mockResolvedValue("done"),
    save: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue([]),
    items: [policy],
    byId: new Map([[policy.id, policy]]),
    accounts: ACCOUNTS,
    banks: [],
    entries: [],
    lines: [],
    book: { invalid: [], rows: [] },
    boundaryRows: [],
    trial: [],
    start: "2026-12-01",
    end: "2026-12-31",
    startInput: "2026-12-01",
    endInput: "2026-12-31",
    dateError: null,
    activePreset: "current_month",
    setStart: vi.fn(),
    setEnd: vi.fn(),
    applyPreset: vi.fn(),
    restoreValid: vi.fn(),
    within: () => true,
    contacts: [],
    categories: CATEGORIES,
    transactions: [],
    financial: [],
    splits: [],
    rules: [],
    loading: false,
    error: undefined,
    analytic: ACCOUNTS.filter((a) => a.account_type === "analytic"),
    period: [],
    accountById: ACCOUNTS_BY_ID,
    aggregates: {
      initialized: true,
      meta: null,
      monthControls: [],
      byMonth: new Map(),
      usedFallback: false,
    },
    resultSummary: { revenue: 0, expense: 0, net: 0, byAccount: new Map(), lines: [] },
    rebuildingAggregates: false,
    rebuildAggregates: vi.fn().mockResolvedValue(undefined),
  };
}

describe("Rodada 2 — Etapa 4: filtro determinístico de categorias por tipo", () => {
  it("classifica categorias pela cadeia ancestral completa (receita neutra sob Receita Bruta vs despesa sob Despesas Operacionais)", () => {
    expect(classifyCategoryDirection(CATEGORIES[0]!, ACCOUNTS_BY_ID)).toBe("revenue");
    expect(classifyCategoryDirection(CATEGORIES[1]!, ACCOUNTS_BY_ID)).toBe("revenue");
    expect(classifyCategoryDirection(CATEGORIES[2]!, ACCOUNTS_BY_ID)).toBe("expense");
    expect(classifyCategoryDirection(CATEGORIES[3]!, ACCOUNTS_BY_ID)).toBe("expense");
  });

  it("filtra deterministicamente: pagar = somente despesas, receber = somente receitas, sem fallback inseguro", () => {
    const payableDefault = filterCategoriesForTitle(CATEGORIES, ACCOUNTS_BY_ID, -1, false);
    expect(payableDefault.map((c) => c.id)).toEqual(["c_exp_std", "c_exp_nested"]);

    const receivableDefault = filterCategoriesForTitle(CATEGORIES, ACCOUNTS_BY_ID, 1, false);
    expect(receivableDefault.map((c) => c.id)).toEqual(["c_rev_neutral", "c_rev_explicit"]);

    // Mesmo quando só há categorias de receita cadastradas, /pagar NÃO pode despejar receitas
    const onlyRevenue = CATEGORIES.slice(0, 2);
    expect(filterCategoriesForTitle(onlyRevenue, ACCOUNTS_BY_ID, -1, false)).toHaveLength(0);
    // Com "Mostrar todas" marcado, todas ficam disponíveis
    expect(filterCategoriesForTitle(onlyRevenue, ACCOUNTS_BY_ID, -1, true)).toHaveLength(2);
  });

  it("em /pagar, alternar 'Mostrar todas' e recarregar nunca reexibe receitas com o checkbox desmarcado", () => {
    const qc = new QueryClient();
    const view = render(
      <QueryClientProvider client={qc}>
        <Titles x={makeBooks("pagar")} />
      </QueryClientProvider>,
    );

    const openAndReadCategories = () => {
      const trigger = screen.getByRole("combobox", { name: "Categoria" });
      fireEvent.click(trigger);
      const listbox = screen.getByRole("listbox");
      const names = within(listbox)
        .getAllByRole("option")
        .map((o) => o.textContent ?? "");
      fireEvent.click(screen.getByRole("button", { name: "Fechar" }));
      return names;
    };

    const getHiddenCategoryValue = () => {
      const hidden = document.querySelector('input[type="hidden"][name="category"]');
      return hidden ? (hidden as HTMLInputElement).value : "";
    };

    // Estado inicial: somente despesas (ordenadas por código contábil: 3.01.03.01 depois 3.02.01)
    const initialOptions = openAndReadCategories();
    expect(initialOptions.some((t) => t.includes("Material de Escritório"))).toBe(true);
    expect(initialOptions.some((t) => t.includes("Aluguel"))).toBe(true);
    expect(initialOptions.some((t) => t.includes("Consultoria Mensal"))).toBe(false);
    expect(initialOptions.some((t) => t.includes("Receita de Vendas"))).toBe(false);

    // Marca "Mostrar todas" e seleciona uma categoria de receita
    const checkbox = screen.getByRole("checkbox", { name: /Mostrar todas as categorias/i });
    fireEvent.click(checkbox);
    const allOptions = openAndReadCategories();
    expect(allOptions.some((t) => t.includes("Consultoria Mensal"))).toBe(true);
    expect(allOptions.some((t) => t.includes("Receita de Vendas"))).toBe(true);

    fireEvent.click(screen.getByRole("combobox", { name: "Categoria" }));
    fireEvent.click(screen.getByRole("option", { name: /Consultoria Mensal/i }));
    expect(getHiddenCategoryValue()).toBe("c_rev_neutral");

    // Desmarca "Mostrar todas": receitas somem e seleção incompatível é limpa
    fireEvent.click(checkbox);
    const afterUncheck = openAndReadCategories();
    expect(afterUncheck.some((t) => t.includes("Consultoria Mensal"))).toBe(false);
    expect(afterUncheck.some((t) => t.includes("Receita de Vendas"))).toBe(false);
    expect(getHiddenCategoryValue()).toBe("");

    // Simula recarregar / remontar a tela
    view.unmount();
    render(
      <QueryClientProvider client={qc}>
        <Titles x={makeBooks("pagar")} />
      </QueryClientProvider>,
    );
    expect(
      (screen.getByRole("checkbox", { name: /Mostrar todas as categorias/i }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    const afterRemount = openAndReadCategories();
    expect(afterRemount.some((t) => t.includes("Material de Escritório"))).toBe(true);
    expect(afterRemount.some((t) => t.includes("Aluguel"))).toBe(true);
    expect(afterRemount.some((t) => t.includes("Consultoria Mensal"))).toBe(false);
  }, 15_000);
});
