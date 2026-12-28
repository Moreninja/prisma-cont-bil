import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  buildCounterpartUpdatePlan,
  evaluateCounterpartEditEligibility,
  resolveUniqueCategoryForAccount,
  type CounterpartAccountLike,
  type CounterpartBankAccountLike,
  type CounterpartCategoryLike,
  type CounterpartEntryLike,
  type CounterpartFinancialTxnLike,
  type CounterpartLineLike,
} from "@/lib/journal-counterpart";
import {
  findImmediateSyntheticParent,
  groupByImmediateSyntheticParent,
  sortAccountsByCode,
} from "@/lib/picker-search";
import { SYNTHETIC_TABLE_ROW_CLASS } from "@/lib/account-styles";
import { AccountCombobox } from "@/components/account-combobox";
import { CategoryPicker } from "@/components/category-picker";
import { EditCounterpartDialog } from "@/components/edit-counterpart-dialog";
import { Grid } from "@/components/workbench/grid";
import type { AccountRecord, BankAccountRecord, CategoryRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

const NOW = "2026-04-10T12:00:00.000Z";

function makeAccount(
  id: string,
  code: string,
  description: string,
  accountType: "synthetic" | "analytic",
  parentId: string | null = null,
  nature = 4,
  isActive = true,
): AccountRecord {
  return {
    id,
    entity_id: "ent-1",
    code,
    short_code: null,
    description,
    account_type: accountType,
    parent_id: parentId,
    level: code.split(".").length,
    nature,
    currency: accountType === "analytic" ? "BRL" : null,
    is_active: isActive,
    allow_classification: accountType === "analytic",
    created_at: NOW,
    updated_at: NOW,
  };
}

const SAMPLE_ACCOUNTS: AccountRecord[] = [
  makeAccount("syn-1", "1", "Ativo", "synthetic", null, 1),
  makeAccount("syn-1-01", "1.01", "Disponibilidades", "synthetic", "syn-1", 1),
  makeAccount("acc-bank", "1.01.001", "Banco Itaú c/c", "analytic", "syn-1-01", 1),
  makeAccount("syn-4", "4", "Resultado", "synthetic", null, 4),
  makeAccount("syn-4-01", "4.01", "Despesas Operacionais", "synthetic", "syn-4", 4),
  makeAccount("syn-4-01-01", "4.01.01", "Moradia e Utilidades", "synthetic", "syn-4-01", 4),
  makeAccount("acc-energia", "4.01.01.001", "Energia Elétrica", "analytic", "syn-4-01-01", 4),
  makeAccount("acc-agua", "4.01.01.002", "Água e Esgoto", "analytic", "syn-4-01-01", 4),
  makeAccount("syn-4-01-02", "4.01.02", "Alimentação", "synthetic", "syn-4-01", 4),
  makeAccount("acc-mercado", "4.01.02.001", "Supermercado", "analytic", "syn-4-01-02", 4),
  makeAccount("acc-rest", "4.01.02.002", "Restaurantes", "analytic", "syn-4-01-02", 4),
  makeAccount("acc-inativa", "4.01.02.099", "Conta Antiga", "analytic", "syn-4-01-02", 4, false),
];

const SAMPLE_BANKS: BankAccountRecord[] = [
  {
    id: "bank-1",
    entity_id: "ent-1",
    name: "Itaú Principal",
    institution_name: "Itaú Unibanco",
    bank_code: "341",
    branch: "0001",
    account_number: "12345-6",
    account_type: "checking",
    currency: "BRL",
    ledger_account_id: "acc-bank",
    opening_balance: 0,
    opening_balance_date: null,
    color: null,
    icon: null,
    is_active: true,
    created_at: NOW,
    updated_at: NOW,
  },
];

const SAMPLE_CATEGORIES: CategoryRecord[] = [
  {
    id: "cat-energia",
    entity_id: "ent-1",
    name: "Conta de Luz",
    ledger_account_id: "acc-energia",
    is_active: true,
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: "cat-mercado",
    entity_id: "ent-1",
    name: "Compras de Supermercado",
    ledger_account_id: "acc-mercado",
    is_active: true,
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: "cat-rest-1",
    entity_id: "ent-1",
    name: "Almoço",
    ledger_account_id: "acc-rest",
    is_active: true,
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: "cat-rest-2",
    entity_id: "ent-1",
    name: "Jantar",
    ledger_account_id: "acc-rest",
    is_active: true,
    created_at: NOW,
    updated_at: NOW,
  },
];

describe("journal-counterpart pure logic", () => {
  const postedFinancialEntry: CounterpartEntryLike = {
    id: "je-1",
    entry_date: "2026-04-05",
    description: "ENEL ENERGIA",
    origin: "financial",
    status: "posted",
    financial_transaction_id: "ft-1",
  };

  const lines: CounterpartLineLike[] = [
    {
      id: "l-debit",
      entry_id: "je-1",
      line_no: 1,
      account_id: "acc-energia",
      debit: 250.5,
      credit: 0,
      memo: null,
    },
    {
      id: "l-credit",
      entry_id: "je-1",
      line_no: 2,
      account_id: "acc-bank",
      debit: 0,
      credit: 250.5,
      memo: null,
    },
  ];

  const linkedTxn: CounterpartFinancialTxnLike = {
    id: "ft-1",
    bank_account_id: "bank-1",
    category_id: "cat-energia",
    has_splits: false,
    is_transfer: false,
    reconciliation_status: "reconciled",
    accounting_status: "posted",
    txn_date: "2026-04-05",
    competence_date: "2026-04-05",
  };

  const accountsById = new Map<string, CounterpartAccountLike>(
    SAMPLE_ACCOUNTS.map((a) => [a.id, a]),
  );

  it("locks the reconciled bank/card line and allows editing only the counterpart line", () => {
    const res = evaluateCounterpartEditEligibility({
      entry: postedFinancialEntry,
      lines,
      linkedTxn,
      bankAccounts: SAMPLE_BANKS as CounterpartBankAccountLike[],
      closedPeriodDate: "2026-03-31",
      canEdit: true,
    });

    expect(res.allowed).toBe(true);
    if (!res.allowed) return;
    expect([...res.lockedLineIds]).toEqual(["l-credit"]);
    expect([...res.editableLineIds]).toEqual(["l-debit"]);
    expect(res.linkedBankAccount?.id).toBe("bank-1");
  });

  it("blocks transfers, drafts, closed periods, and read-only users", () => {
    const transfer = evaluateCounterpartEditEligibility({
      entry: { ...postedFinancialEntry, origin: "transfer" },
      lines,
      linkedTxn: null,
      bankAccounts: SAMPLE_BANKS,
      closedPeriodDate: null,
      canEdit: true,
    });
    expect(transfer.allowed).toBe(false);

    const draft = evaluateCounterpartEditEligibility({
      entry: { ...postedFinancialEntry, status: "draft" },
      lines,
      linkedTxn,
      bankAccounts: SAMPLE_BANKS,
      closedPeriodDate: null,
      canEdit: true,
    });
    expect(draft.allowed).toBe(false);

    const closed = evaluateCounterpartEditEligibility({
      entry: postedFinancialEntry,
      lines,
      linkedTxn,
      bankAccounts: SAMPLE_BANKS,
      closedPeriodDate: "2026-04-30",
      canEdit: true,
    });
    expect(closed.allowed).toBe(false);

    const readOnly = evaluateCounterpartEditEligibility({
      entry: postedFinancialEntry,
      lines,
      linkedTxn,
      bankAccounts: SAMPLE_BANKS,
      closedPeriodDate: null,
      canEdit: false,
    });
    expect(readOnly.allowed).toBe(false);
  });

  it("allows editing all lines of a manual posted entry without bank reconciliation link", () => {
    const manualEntry: CounterpartEntryLike = {
      id: "je-manual",
      entry_date: "2026-04-10",
      description: "Reclassificação manual",
      origin: "manual",
      status: "posted",
      financial_transaction_id: null,
    };
    const manualLines: CounterpartLineLike[] = [
      {
        id: "ml-1",
        entry_id: "je-manual",
        line_no: 1,
        account_id: "acc-energia",
        debit: 100,
        credit: 0,
        memo: null,
      },
      {
        id: "ml-2",
        entry_id: "je-manual",
        line_no: 2,
        account_id: "acc-agua",
        debit: 0,
        credit: 100,
        memo: null,
      },
    ];
    const res = evaluateCounterpartEditEligibility({
      entry: manualEntry,
      lines: manualLines,
      linkedTxn: null,
      bankAccounts: SAMPLE_BANKS,
      closedPeriodDate: null,
      canEdit: true,
    });
    expect(res.allowed).toBe(true);
    if (!res.allowed) return;
    expect(res.lockedLineIds.size).toBe(0);
    expect([...res.editableLineIds]).toEqual(["ml-1", "ml-2"]);
  });

  it("resolves unique active category and returns null when 0 or 2+ categories share an account", () => {
    expect(
      resolveUniqueCategoryForAccount("acc-mercado", SAMPLE_CATEGORIES as CounterpartCategoryLike[])
        ?.id,
    ).toBe("cat-mercado");
    expect(
      resolveUniqueCategoryForAccount("acc-rest", SAMPLE_CATEGORIES as CounterpartCategoryLike[]),
    ).toBeNull();
    expect(
      resolveUniqueCategoryForAccount("acc-agua", SAMPLE_CATEGORIES as CounterpartCategoryLike[]),
    ).toBeNull();
  });

  it("builds balanced monthly aggregate deltas and syncs unique financial category when applicable", () => {
    const planRes = buildCounterpartUpdatePlan({
      entry: postedFinancialEntry,
      lines,
      lockedLineIds: new Set(["l-credit"]),
      nextAccountByLineId: new Map([
        ["l-debit", "acc-mercado"],
        ["l-credit", "acc-bank"],
      ]),
      accountsById,
      linkedTxn,
      categories: SAMPLE_CATEGORIES,
      closedPeriodDate: "2026-03-31",
    });

    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    expect(planRes.plan.lineChanges).toHaveLength(1);
    expect(planRes.plan.lineChanges[0]).toMatchObject({
      lineId: "l-debit",
      oldAccountId: "acc-energia",
      newAccountId: "acc-mercado",
      debit: 250.5,
      credit: 0,
    });
    expect(planRes.plan.aggregateDeltas).toEqual([
      {
        month: "2026-04",
        entryDate: "2026-04-05",
        accountId: "acc-energia",
        origin: "financial",
        debitCents: -25050,
        creditCents: 0,
      },
      {
        month: "2026-04",
        entryDate: "2026-04-05",
        accountId: "acc-mercado",
        origin: "financial",
        debitCents: 25050,
        creditCents: 0,
      },
    ]);
    expect(planRes.plan.financialCategorySync).toEqual({
      txnId: "ft-1",
      oldCategoryId: "cat-energia",
      newCategoryId: "cat-mercado",
      categoryName: "Compras de Supermercado",
    });
  });

  it("skips category sync when multiple categories map to the new account and rejects locked/synthetic/inactive targets", () => {
    const multiCat = buildCounterpartUpdatePlan({
      entry: postedFinancialEntry,
      lines,
      lockedLineIds: new Set(["l-credit"]),
      nextAccountByLineId: new Map([["l-debit", "acc-rest"]]),
      accountsById,
      linkedTxn,
      categories: SAMPLE_CATEGORIES,
      closedPeriodDate: null,
    });
    expect(multiCat.ok).toBe(true);
    if (multiCat.ok) {
      expect(multiCat.plan.financialCategorySync).toBeNull();
    }

    const lockedAttempt = buildCounterpartUpdatePlan({
      entry: postedFinancialEntry,
      lines,
      lockedLineIds: new Set(["l-credit"]),
      nextAccountByLineId: new Map([["l-credit", "acc-mercado"]]),
      accountsById,
      linkedTxn,
      categories: SAMPLE_CATEGORIES,
      closedPeriodDate: null,
    });
    expect(lockedAttempt.ok).toBe(false);

    const syntheticAttempt = buildCounterpartUpdatePlan({
      entry: postedFinancialEntry,
      lines,
      lockedLineIds: new Set(["l-credit"]),
      nextAccountByLineId: new Map([["l-debit", "syn-4-01-02"]]),
      accountsById,
      linkedTxn,
      categories: SAMPLE_CATEGORIES,
      closedPeriodDate: null,
    });
    expect(syntheticAttempt.ok).toBe(false);

    const inactiveAttempt = buildCounterpartUpdatePlan({
      entry: postedFinancialEntry,
      lines,
      lockedLineIds: new Set(["l-credit"]),
      nextAccountByLineId: new Map([["l-debit", "acc-inativa"]]),
      accountsById,
      linkedTxn,
      categories: SAMPLE_CATEGORIES,
      closedPeriodDate: null,
    });
    expect(inactiveAttempt.ok).toBe(false);
  });
});

describe("picker synthetic parent grouping and full-row gray styling", () => {
  it("resolves immediate superior synthetic account via parent_id or hierarchical code prefix", () => {
    const energia = SAMPLE_ACCOUNTS.find((a) => a.id === "acc-energia")!;
    expect(findImmediateSyntheticParent(energia, SAMPLE_ACCOUNTS)?.code).toBe("4.01.01");

    // Fallback by code prefix even when parent_id is null
    const orphanAnalytic = { code: "4.01.02.005", parent_id: null };
    expect(findImmediateSyntheticParent(orphanAnalytic, SAMPLE_ACCOUNTS)?.code).toBe("4.01.02");
  });

  it("groups sorted analytic accounts under immediate superior synthetic headers without duplicating selectable synthetics", () => {
    const analytics = sortAccountsByCode(
      SAMPLE_ACCOUNTS.filter((a) => a.account_type === "analytic" && a.is_active),
    );
    const grouped = groupByImmediateSyntheticParent(analytics, (a) => a, SAMPLE_ACCOUNTS);
    expect(
      grouped.map((n) => (n.kind === "section" ? `H:${n.parent.code}` : `A:${n.entry.code}`)),
    ).toEqual([
      "H:1.01",
      "A:1.01.001",
      "H:4.01.01",
      "A:4.01.01.001",
      "A:4.01.01.002",
      "H:4.01.02",
      "A:4.01.02.001",
      "A:4.01.02.002",
    ]);

    // When all accounts (synthetic + analytic) are listed together (e.g. Razão), do not duplicate header
    const mixed = sortAccountsByCode(SAMPLE_ACCOUNTS.filter((a) => a.is_active));
    const mixedGrouped = groupByImmediateSyntheticParent(mixed, (a) => a, SAMPLE_ACCOUNTS);
    expect(mixedGrouped.filter((n) => n.kind === "section")).toHaveLength(0);
  });

  it("AccountCombobox renders non-selectable gray synthetic headers, keeps them during search, and skips them on keyboard nav", async () => {
    const onChange = vi.fn();
    const analyticActive = SAMPLE_ACCOUNTS.filter(
      (a) => a.account_type === "analytic" && a.is_active,
    );

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AccountCombobox
          accounts={analyticActive}
          allAccountsOverride={SAMPLE_ACCOUNTS}
          value=""
          onValueChange={onChange}
          allowCreate={false}
          placeholder="Escolher conta"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");

    // Non-selectable synthetic headers are rendered with data-synthetic-header and #A6A6A6 fill
    const headers = listbox.querySelectorAll('[data-synthetic-header="true"]');
    expect(headers.length).toBe(3);
    expect(headers[0]?.className).toContain("bg-[#A6A6A6]");
    expect(headers[0]?.textContent).toContain("Disponibilidades");
    expect(headers[1]?.textContent).toContain("Moradia e Utilidades");
    expect(headers[2]?.textContent).toContain("Alimentação");

    // Clicking a synthetic header does NOT select or close
    fireEvent.click(headers[1]!);
    expect(onChange).not.toHaveBeenCalled();

    // Keyboard Enter selects first selectable analytic item (not the header!)
    const searchInput = screen.getByPlaceholderText(/Buscar por código ou nome/i);
    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("acc-energia");
  });

  it("CategoryPicker orders by accounting code and preserves non-selectable synthetic headers during search", async () => {
    const onChange = vi.fn();

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CategoryPicker
          categories={SAMPLE_CATEGORIES}
          accounts={SAMPLE_ACCOUNTS}
          value=""
          onValueChange={onChange}
          allowCreate={false}
          placeholder="Escolher categoria"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");

    const headers = listbox.querySelectorAll('[data-synthetic-header="true"]');
    expect(headers.length).toBe(2);
    expect(headers[0]?.textContent).toContain("4.01.01");
    expect(headers[0]?.textContent).toContain("Moradia e Utilidades");
    expect(headers[1]?.textContent).toContain("4.01.02");
    expect(headers[1]?.textContent).toContain("Alimentação");

    // Search keeps the immediate superior synthetic header above filtered matches
    const searchInput = screen.getByPlaceholderText(/Buscar por nome ou código/i);
    fireEvent.change(searchInput, { target: { value: "Supermercado" } });

    const filteredHeaders = listbox.querySelectorAll('[data-synthetic-header="true"]');
    expect(filteredHeaders.length).toBe(1);
    expect(filteredHeaders[0]?.textContent).toContain("Alimentação");

    // Clicking the synthetic header does nothing; pressing Enter selects the filtered category
    fireEvent.click(filteredHeaders[0]!);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("cat-mercado");
  });

  it("EditCounterpartDialog locks bank/card line and saves only the updated counterpart account", async () => {
    const saveMock = vi.fn().mockResolvedValue({
      entryId: "je-1",
      updatedLines: [
        { lineId: "l-debit", oldAccountId: "acc-energia", newAccountId: "acc-mercado" },
      ],
      syncedFinancialCategory: {
        txnId: "ft-1",
        categoryId: "cat-mercado",
        categoryName: "Compras de Supermercado",
      },
      aggregateControls: null,
    });
    const onSaved = vi.fn();
    const onClose = vi.fn();

    const entry: JournalEntryRecord = {
      id: "je-1",
      entity_id: "ent-1",
      entry_date: "2026-04-05",
      description: "ENEL ENERGIA",
      origin: "financial",
      status: "posted",
      financial_transaction_id: "ft-1",
      reversal_of: null,
      reversed_by: null,
      idempotency_key: null,
      total_debit: 250.5,
      total_credit: 250.5,
      created_at: NOW,
      updated_at: NOW,
    };

    const lines: JournalEntryLineRecord[] = [
      {
        id: "l-debit",
        entity_id: "ent-1",
        entry_id: "je-1",
        line_no: 1,
        account_id: "acc-energia",
        debit: 250.5,
        credit: 0,
        memo: null,
        contact_id: null,
        currency: "BRL",
        created_at: NOW,
        updated_at: NOW,
      },
      {
        id: "l-credit",
        entity_id: "ent-1",
        entry_id: "je-1",
        line_no: 2,
        account_id: "acc-bank",
        debit: 0,
        credit: 250.5,
        memo: null,
        contact_id: null,
        currency: "BRL",
        created_at: NOW,
        updated_at: NOW,
      },
    ];

    const linkedTxn: FinancialTransactionRecord = {
      id: "ft-1",
      entity_id: "ent-1",
      bank_transaction_id: "bt-1",
      bank_account_id: "bank-1",
      txn_date: "2026-04-05",
      competence_date: "2026-04-05",
      description: "ENEL ENERGIA",
      contact_id: null,
      category_id: "cat-energia",
      reference: null,
      amount: -250.5,
      currency: "BRL",
      classification_status: "classified",
      accounting_status: "posted",
      reconciliation_status: "reconciled",
      is_transfer: false,
      transfer_pair_txn_id: null,
      journal_entry_id: "je-1",
      has_splits: false,
      ignore_reason: null,
      notes: null,
      created_at: NOW,
      updated_at: NOW,
    };

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <EditCounterpartDialog
          open={true}
          entry={entry}
          lines={lines}
          linkedTxn={linkedTxn}
          bankAccounts={SAMPLE_BANKS}
          accounts={SAMPLE_ACCOUNTS}
          analyticActiveAccounts={SAMPLE_ACCOUNTS.filter(
            (a) => a.account_type === "analytic" && a.is_active,
          )}
          categories={SAMPLE_CATEGORIES}
          closedPeriodDate="2026-03-31"
          canEdit={true}
          entityId="ent-1"
          ownerId="user-1"
          currency="BRL"
          onClose={onClose}
          onSaved={onSaved}
          saveCounterparts={saveMock}
        />
      </QueryClientProvider>,
    );

    // Locked bank line has no combobox and shows locked label
    const lockedBox = screen.getByTestId("locked-line-l-credit");
    expect(lockedBox.textContent).toContain("travado");
    expect(lockedBox.textContent).toContain("Banco Itaú c/c");
    expect(within(lockedBox).queryByRole("combobox")).toBeNull();

    // Editable counterpart line uses AccountCombobox modal
    const editableBox = screen.getByTestId("editable-line-l-debit");
    const combo = within(editableBox).getByRole("combobox");
    fireEvent.click(combo);

    const option = await screen.findByRole("option", { name: /Supermercado/i });
    fireEvent.click(option);

    // Category sync preview message appears for unique category
    expect(screen.getByText(/Compras de Supermercado/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Salvar contrapartida/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(saveMock.mock.calls[0]![2].lineChanges).toEqual([
      {
        lineId: "l-debit",
        lineNo: 1,
        oldAccountId: "acc-energia",
        newAccountId: "acc-mercado",
        debit: 250.5,
        credit: 0,
      },
    ]);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Grid applies full-row gray styling to synthetic rows via rowClassName", () => {
    const sampleRows = [
      { isSynthetic: true, cells: ["4.01", "Despesas Operacionais", 1000] },
      { isSynthetic: false, cells: ["4.01.01.001", "Energia Elétrica", 1000] },
    ];
    const { container } = render(
      <Grid
        headers={["Código", "Descrição", "Saldo"]}
        rows={sampleRows.map((r) => r.cells)}
        rowClassName={(i) => (sampleRows[i]?.isSynthetic ? SYNTHETIC_TABLE_ROW_CLASS : undefined)}
      />,
    );

    const bodyRows = container.querySelectorAll("tbody tr");
    expect(bodyRows).toHaveLength(2);
    expect(bodyRows[0]?.getAttribute("data-synthetic-row")).toBe("true");
    expect(bodyRows[0]?.className).toContain("bg-[#A6A6A6]");
    expect(bodyRows[1]?.getAttribute("data-synthetic-row")).toBeNull();
  });
});
