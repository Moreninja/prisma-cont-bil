import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AccountRecord, CategoryRecord } from "@/integrations/firebase/db";
import { keys } from "@/hooks/use-cadastros";
import {
  matchesAccountQuery,
  matchesCategoryQuery,
  sortAccountsByCode,
  sortCategoriesByAccountCode,
} from "@/lib/picker-search";
import { AccountCombobox } from "@/components/account-combobox";
import { CategoryPicker } from "@/components/category-picker";

const { createChartAccountMock, saveCategoryMock } = vi.hoisted(() => ({
  createChartAccountMock: vi.fn(),
  saveCategoryMock: vi.fn(),
}));

vi.mock("@/integrations/firebase/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/integrations/firebase/db")>();
  return {
    ...actual,
    createChartAccount: createChartAccountMock,
    saveCategory: saveCategoryMock,
  };
});

const ENTITY_ID = "ent_mercury";
const OWNER_ID = "user_mercury";

function makeAccount(
  id: string,
  code: string,
  description: string,
  account_type: "synthetic" | "analytic",
  parent_id: string | null,
  nature: number,
  short_code: string | null = null,
): AccountRecord {
  return {
    id,
    entity_id: ENTITY_ID,
    code,
    short_code,
    description,
    account_type,
    parent_id,
    level: code.split(".").length,
    nature,
    currency: account_type === "analytic" ? "BRL" : null,
    is_active: true,
    allow_classification: account_type === "analytic",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function makeCategory(id: string, name: string, ledger_account_id: string): CategoryRecord {
  return {
    id,
    entity_id: ENTITY_ID,
    name,
    ledger_account_id,
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

const ALL_ACCOUNTS: AccountRecord[] = [
  makeAccount("s_4", "4", "Despesas", "synthetic", null, 4),
  makeAccount("s_401", "4.01", "Despesas Operacionais", "synthetic", "s_4", 4),
  makeAccount("a_401_10", "4.01.10", "Serviços de Telefonia", "analytic", "s_401", 4, "410"),
  makeAccount("a_401_02", "4.01.02", "Energia Elétrica", "analytic", "s_401", 4, "402"),
  makeAccount("a_401_01", "4.01.01", "Tarifas Bancárias", "analytic", "s_401", 4, "401"),
  makeAccount("s_3", "3", "Receitas", "synthetic", null, 4),
  makeAccount("s_301", "3.01", "Receita Bruta", "synthetic", "s_3", 4),
  makeAccount("a_301_01", "3.01.01", "Prestação de Serviços", "analytic", "s_301", 4, "301"),
];

const ANALYTIC_ACCOUNTS = ALL_ACCOUNTS.filter((a) => a.account_type === "analytic");

const ALL_CATEGORIES: CategoryRecord[] = [
  makeCategory("cat_tel", "Telefonia Móvel", "a_401_10"),
  makeCategory("cat_rec", "Honorários Mensais", "a_301_01"),
  makeCategory("cat_ene", "Energia Elétrica", "a_401_02"),
  makeCategory("cat_tar", "Tarifas Bancárias", "a_401_01"),
];

describe("Seletores Mercury — Conta Contábil e Categoria Financeira", () => {
  beforeEach(() => {
    createChartAccountMock.mockReset();
    saveCategoryMock.mockReset();
  });

  it("filtra sem acento, múltiplos termos e código com ou sem pontos; ordena lista única por código contábil", () => {
    const sortedAccs = sortAccountsByCode(ANALYTIC_ACCOUNTS);
    expect(sortedAccs.map((a) => a.code)).toEqual(["3.01.01", "4.01.01", "4.01.02", "4.01.10"]);

    const accById = new Map(ALL_ACCOUNTS.map((a) => [a.id, a]));
    const sortedCats = sortCategoriesByAccountCode(ALL_CATEGORIES, accById);
    expect(sortedCats.map((c) => c.id)).toEqual(["cat_rec", "cat_tar", "cat_ene", "cat_tel"]);

    // Accent-insensitive + dot-insensitive + multi-token
    expect(matchesAccountQuery(ALL_ACCOUNTS[3]!, "energia eletrica")).toBe(true);
    expect(matchesAccountQuery(ALL_ACCOUNTS[3]!, "40102")).toBe(true);
    expect(matchesAccountQuery(ALL_ACCOUNTS[3]!, "4.01 eletrica")).toBe(true);
    expect(matchesAccountQuery(ALL_ACCOUNTS[4]!, "tarifa banc")).toBe(true);
    expect(matchesAccountQuery(ALL_ACCOUNTS[4]!, "telefonia")).toBe(false);

    // Category matches by category name, linked account code (with/without dots), and linked account description
    expect(matchesCategoryQuery(ALL_CATEGORIES[0]!, accById.get("a_401_10"), "movel 40110")).toBe(
      true,
    );
    expect(
      matchesCategoryQuery(ALL_CATEGORIES[1]!, accById.get("a_301_01"), "prestacao 3.01"),
    ).toBe(true);
  });

  it("AccountCombobox: abre modal centralizado, filtra sem acento, navega por teclado e cria nova conta inline já selecionando e atualizando o cache sem releitura", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData<AccountRecord[]>(keys.accounts(ENTITY_ID), ALL_ACCOUNTS);

    let refetches = 0;
    qc.getQueryCache().subscribe((e) => {
      if (e.type === "updated" && e.action.type === "fetch") refetches += 1;
    });

    const onValueChange = vi.fn();
    createChartAccountMock.mockResolvedValue("acc_new_software");

    render(
      <QueryClientProvider client={qc}>
        <AccountCombobox
          ariaLabel="Conta contábil"
          accounts={ANALYTIC_ACCOUNTS}
          allAccountsOverride={ALL_ACCOUNTS}
          entityContext={{ entityId: ENTITY_ID, ownerId: OWNER_ID, canEdit: true, currency: "BRL" }}
          value="a_401_01"
          onValueChange={onValueChange}
        />
      </QueryClientProvider>,
    );

    // Open centered Mercury modal
    fireEvent.click(screen.getByRole("combobox", { name: "Conta contábil" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Selecionar conta contábil")).toBeTruthy();

    // Fixed top button "+ Nova conta" is visible immediately
    const newBtn = screen.getByRole("button", { name: /Nova conta/i });
    expect(newBtn).toBeTruthy();

    // Single list sorted by accounting code; selected item highlighted
    const listbox = screen.getByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("3.01.01"),
      expect.stringContaining("4.01.01"),
      expect.stringContaining("4.01.02"),
      expect.stringContaining("4.01.10"),
    ]);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");

    // Live accent-insensitive + dot-insensitive search + keyboard selection (Enter)
    const searchInput = screen.getByPlaceholderText(/Buscar por código ou nome/i);
    fireEvent.change(searchInput, { target: { value: "eletrica" } });
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("a_401_02");

    // Re-open and test inline creation inside the SAME modal (zero stacked second dialog)
    onValueChange.mockClear();
    fireEvent.click(screen.getByRole("combobox", { name: "Conta contábil" }));
    fireEvent.click(screen.getByRole("button", { name: /Nova conta/i }));

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Nova conta contábil")).toBeTruthy();

    // Pick synthetic parent inline (still 1 single dialog!)
    fireEvent.click(screen.getByRole("button", { name: /3\s*Receitas/i }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Conta sintética superior")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /4\.01.*Despesas Operacionais/i }));

    // Code auto-suggested under 4.01 -> 4.01.11
    const codeInput = screen.getByLabelText(/Código contábil/i) as HTMLInputElement;
    expect(codeInput.value).toBe("4.01.11");

    fireEvent.change(screen.getByLabelText(/Descrição da conta/i), {
      target: { value: "Software em Nuvem" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Criar e selecionar conta/i }));

    await waitFor(() => {
      expect(createChartAccountMock).toHaveBeenCalledWith(
        ENTITY_ID,
        OWNER_ID,
        expect.objectContaining({
          code: "4.01.11",
          description: "Software em Nuvem",
          account_type: "analytic",
          parent_id: "s_401",
          nature: 4,
          currency: "BRL",
        }),
      );
      expect(onValueChange).toHaveBeenCalledWith("acc_new_software");
    });

    // Surgical cache patch (0 extra Firestore fetches)
    expect(refetches).toBe(0);
    const cachedAccounts = qc.getQueryData<AccountRecord[]>(keys.accounts(ENTITY_ID));
    expect(cachedAccounts?.some((a) => a.id === "acc_new_software")).toBe(true);
  });

  it("CategoryPicker: ordena por código contábil, filtra sem acento e permite criar categoria + nova conta analítica dentro do mesmo modal já selecionando a categoria", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData<AccountRecord[]>(keys.accounts(ENTITY_ID), ALL_ACCOUNTS);
    qc.setQueryData<CategoryRecord[]>(keys.categories(ENTITY_ID), ALL_CATEGORIES);

    let refetches = 0;
    qc.getQueryCache().subscribe((e) => {
      if (e.type === "updated" && e.action.type === "fetch") refetches += 1;
    });

    const onValueChange = vi.fn();
    createChartAccountMock.mockResolvedValue("acc_new_cloud");
    saveCategoryMock.mockResolvedValue("cat_new_cloud");

    render(
      <QueryClientProvider client={qc}>
        <CategoryPicker
          ariaLabel="Categoria financeira"
          categories={ALL_CATEGORIES}
          accounts={ALL_ACCOUNTS}
          entityContext={{ entityId: ENTITY_ID, ownerId: OWNER_ID, canEdit: true, currency: "BRL" }}
          value="cat_tar"
          onValueChange={onValueChange}
        />
      </QueryClientProvider>,
    );

    // Open modal
    fireEvent.click(screen.getByRole("combobox", { name: "Categoria financeira" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Selecionar categoria")).toBeTruthy();

    // Single list sorted by linked account code
    const options = within(screen.getByRole("listbox")).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("3.01.01"),
      expect.stringContaining("4.01.01"),
      expect.stringContaining("4.01.02"),
      expect.stringContaining("4.01.10"),
    ]);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");

    // Search for non-existent category -> empty state offers direct create prefilling the typed term
    const searchInput = screen.getByPlaceholderText(/Buscar por nome ou código/i);
    fireEvent.change(searchInput, { target: { value: "Hospedagem AWS" } });
    expect(screen.getByText("Nenhuma categoria encontrada.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Criar categoria "Hospedagem AWS"/i }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Nova categoria financeira")).toBeTruthy();
    expect((screen.getByLabelText(/Nome da categoria/i) as HTMLInputElement).value).toBe(
      "Hospedagem AWS",
    );

    // Open analytic account picker INSIDE the same modal and create a brand-new analytic account
    fireEvent.click(screen.getByRole("button", { name: /Selecionar ou criar conta analítica/i }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Selecionar conta contábil analítica")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Nova conta/i }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("Nova conta contábil")).toBeTruthy();

    // Pick parent 4.01 and submit new analytic account
    fireEvent.click(screen.getByRole("button", { name: /3\s*Receitas/i }));
    fireEvent.click(screen.getByRole("option", { name: /4\.01.*Despesas Operacionais/i }));
    fireEvent.click(screen.getByRole("button", { name: /Criar e selecionar conta/i }));

    // Automatically returns to Nova categoria financeira with the new account selected!
    await waitFor(() => {
      expect(screen.getByText("Nova categoria financeira")).toBeTruthy();
      expect(screen.getByText("4.01.11")).toBeTruthy();
    });

    // Save category -> selects it immediately and patches cache with 0 refetches
    fireEvent.click(screen.getByRole("button", { name: /Criar e selecionar categoria/i }));
    await waitFor(() => {
      expect(saveCategoryMock).toHaveBeenCalledWith(ENTITY_ID, OWNER_ID, null, {
        name: "Hospedagem AWS",
        ledger_account_id: "acc_new_cloud",
        is_active: true,
      });
      expect(onValueChange).toHaveBeenCalledWith("cat_new_cloud");
    });

    expect(refetches).toBe(0);
    expect(
      qc
        .getQueryData<CategoryRecord[]>(keys.categories(ENTITY_ID))
        ?.some((c) => c.id === "cat_new_cloud"),
    ).toBe(true);
  });
});
