import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Reconciliation } from "@/components/workbench/reconciliation";
import type { Books } from "@/components/workbench/shared";
import type {
  BankAccountRecord,
  BankTransactionRecord,
  CategoryRecord,
} from "@/integrations/firebase/db";
import type { ClassificationRuleRecord } from "@/integrations/firebase/accounting-db";

const now = "2026-03-10T00:00:00.000Z";

const mockBankTxns: BankTransactionRecord[] = [
  {
    id: "bt-1",
    entity_id: "ent-1",
    bank_account_id: "bank-mp",
    batch_id: "b1",
    txn_date: "2026-03-10",
    sequence: 1,
    original_description: "TARIFA PIX",
    original_history: null,
    complement: null,
    external_id: null,
    amount: -15,
    direction: "out",
    currency: "BRL",
    bank_balance: null,
    source_ref: null,
    dedupe_hash: "h-1",
    processing_status: "imported",
    notes: null,
    created_at: now,
    updated_at: now,
  },
  {
    id: "bt-2",
    entity_id: "ent-1",
    bank_account_id: "bank-mp",
    batch_id: "b1",
    txn_date: "2026-03-11",
    sequence: 2,
    original_description: "PADARIA CENTRAL",
    original_history: null,
    complement: null,
    external_id: null,
    amount: -42,
    direction: "out",
    currency: "BRL",
    bank_balance: null,
    source_ref: null,
    dedupe_hash: "h-2",
    processing_status: "imported",
    notes: null,
    created_at: now,
    updated_at: now,
  },
];

const emptyArray: never[] = [];
const mockJournalEntries = [
  {
    id: "je-1",
    entity_id: "ent-1",
    entry_date: "2026-03-11",
    competence_date: "2026-03-11",
    description: "Padaria Central",
    reference: null,
    origin: "manual" as const,
    status: "posted" as const,
    is_reversal: false,
    reversed_entry_id: null,
    source_type: null,
    source_id: null,
    created_at: now,
    updated_at: now,
  },
];
const mockJournalLines = [
  {
    id: "jel-1",
    entity_id: "ent-1",
    entry_id: "je-1",
    account_id: "acc-mp",
    debit: 0,
    credit: 42,
    cost_center_id: null,
    contact_id: null,
    memo: null,
    currency: "BRL",
    created_at: now,
  },
];

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/use-extratos", () => ({
  useBankTransactionsScoped: () => ({ data: mockBankTxns, isPending: false }),
}));

const mockAllEntryLines = [
  ...mockJournalLines,
  {
    id: "jel-2",
    entity_id: "ent-1",
    entry_id: "je-1",
    account_id: "acc-alim",
    debit: 42,
    credit: 0,
    cost_center_id: null,
    contact_id: null,
    memo: null,
    currency: "BRL",
    created_at: now,
  },
];

vi.mock("@/hooks/use-financeiro", () => ({
  useFinancialTransactionsScoped: () => ({ data: emptyArray, isPending: false }),
  useFinancialSplitsByTxnIds: () => ({ data: emptyArray, isPending: false }),
  useJournalEntriesInRange: () => ({ data: mockJournalEntries, isPending: false }),
  useJournalEntriesByIds: () => ({ data: emptyArray, isPending: false }),
  useJournalEntryLinesByAccount: () => ({ data: mockJournalLines, isPending: false }),
  useJournalEntryLinesByEntryIds: () => ({ data: mockAllEntryLines, isPending: false }),
}));

function buildMockBooks(): Books {
  const bankMp: BankAccountRecord = {
    id: "bank-mp",
    entity_id: "ent-1",
    institution_name: "Mercado Pago",
    name: "0001-998877",
    bank_code: "323",
    branch: "0001",
    account_number: "998877",
    account_type: "checking",
    currency: "BRL",
    ledger_account_id: "acc-mp",
    opening_balance: 0,
    opening_balance_date: "2026-01-01",
    is_active: true,
    color: "#2563eb",
    icon: null,
    created_at: now,
    updated_at: now,
  };

  const accounts = [
    {
      id: "acc-mp",
      entity_id: "ent-1",
      code: "1.1.1.02",
      description: "Mercado Pago c/c",
      nature: 1,
      account_type: "analytic" as const,
      is_active: true,
      parent_id: null,
      parent_code: "1.1.1",
      level: 4,
      created_at: now,
      updated_at: now,
    },
    {
      id: "acc-tarifa",
      entity_id: "ent-1",
      code: "4.1.1.01",
      description: "Tarifas bancárias",
      nature: 5,
      account_type: "analytic" as const,
      is_active: true,
      parent_id: null,
      parent_code: "4.1.1",
      level: 4,
      created_at: now,
      updated_at: now,
    },
  ];

  const categories: CategoryRecord[] = [
    {
      id: "cat-tarifa",
      entity_id: "ent-1",
      name: "Tarifas bancárias",
      ledger_account_id: "acc-tarifa",
      is_active: true,
      created_at: now,
      updated_at: now,
    },
  ];

  const rules: ClassificationRuleRecord[] = [
    {
      id: "rule-1",
      entity_id: "ent-1",
      name: "Tarifas PIX",
      priority: 10,
      is_active: true,
      match_type: "contains",
      pattern: "TARIFA",
      institution_name: null,
      bank_account_id: null,
      direction: "out",
      min_amount: null,
      max_amount: null,
      set_category_id: "cat-tarifa",
      set_reference: null,
      set_contact_id: null,
      created_at: now,
      updated_at: now,
    },
  ];

  const accountById = new Map(accounts.map((a) => [a.id, a]));

  return {
    page: "conciliacao",
    e: "ent-1",
    u: "user-1",
    entity: {
      id: "ent-1",
      name: "Empresa Exemplo",
      functionalCurrency: "BRL",
      role: "owner",
    },
    canEdit: true,
    busy: false,
    loading: false,
    error: null,
    retry: vi.fn(),
    start: "2026-03-01",
    end: "2026-03-31",
    startInput: "2026-03-01",
    endInput: "2026-03-31",
    dateError: null,
    activePreset: "month",
    setStart: vi.fn(),
    setEnd: vi.fn(),
    applyPreset: vi.fn(),
    restoreValid: vi.fn(),
    within: (d: string) => d >= "2026-03-01" && d <= "2026-03-31",
    accounts,
    accountById,
    banks: [bankMp],
    categories,
    contacts: [],
    centers: [],
    rules,
    items: [
      {
        id: "m-1",
        kind: "match",
        name: "Mercado Pago c/c",
        date: "2026-03-09",
        amount: -1000,
        data: {
          account: "bank-mp",
          bank: "bt-prev",
          ledger: "jel-prev",
          mode: "auto",
          autoBatch: "batch-1",
        },
      },
      {
        id: "batch-1",
        kind: "auto_reconcile",
        name: "Mercado Pago c/c",
        date: "2026-03-31",
        amount: -1000,
        data: {
          bankId: "bank-mp",
          bankName: "Mercado Pago c/c",
          periodStart: "2026-03-01",
          periodEnd: "2026-03-31",
          matchedCount: "1",
          absAmountCents: "1000",
        },
      },
    ],
    byId: new Map(),
    book: { rows: [], invalid: [] },
    trial: [
      {
        account: accounts[0]!,
        opening: 0,
        debit: 100000,
        credit: 4200,
        balance: 95800,
        period: 95800,
      },
    ],
    save: vi.fn(),
    run: vi.fn(),
  } as unknown as Books;
}

function renderReconciliation(books: Books) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <Reconciliation x={books} title="Conciliação bancária" />
    </QueryClientProvider>,
  );
}

describe("Redesenho da Conciliação Bancária — 2 etapas, tela única, Aplicar regras e Histórico", () => {
  it("exibe Etapa 1 com filtro de período e cartões bancários; ao escolher conta entra na Etapa 2 com período fixo, sem Transferências e sem lotes inline", () => {
    const books = buildMockBooks();
    renderReconciliation(books);

    // Etapa 1: PeriodFilterBar visible + bank card with linked accounting account name
    expect(screen.getByRole("heading", { name: "Conciliação bancária" })).toBeTruthy();
    expect(screen.getByLabelText("Data inicial")).toBeTruthy();
    expect(screen.getByText("Mercado Pago c/c")).toBeTruthy();
    expect(screen.getByText("A conferir")).toBeTruthy();

    // Click bank card to enter Etapa 2
    fireEvent.click(screen.getByRole("button", { name: /Mercado Pago c\/c/i }));

    // Etapa 2: Period is fixed (no editable PeriodFilterBar), Trocar conta button present
    expect(screen.queryByLabelText("Data inicial")).toBeNull();
    expect(screen.getByText(/Período fixo: 01\/03\/2026 a 31\/03\/2026/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Trocar conta/i })).toBeTruthy();

    // Transferências button removed; lotes and conciliações history are NOT inline
    expect(screen.queryByRole("button", { name: /Transferências/i })).toBeNull();
    expect(screen.queryByText(/Lotes de conciliação automática ativos/i)).toBeNull();
    expect(screen.queryByText(/Conciliações realizadas no período/i)).toBeNull();

    // Highlighted primary actions: Aplicar regras (always enabled!) & Conciliar automaticamente (1 exact pair)
    const applyRulesBtn = screen.getByRole("button", { name: /^Aplicar regras$/i });
    expect(applyRulesBtn).not.toBeDisabled();
    expect(applyRulesBtn.className).toContain("primary");

    const autoReconcileBtn = screen.getByRole("button", {
      name: /Conciliar automaticamente \(1\)/i,
    });
    expect(autoReconcileBtn).not.toBeDisabled();
    expect(autoReconcileBtn.className).toContain("primary");

    // Histórico modal button & Mais ações menu button
    expect(screen.getByRole("button", { name: /Histórico \(1\)/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Mais ações/i })).toBeTruthy();

    // Return to Etapa 1 via Trocar conta
    fireEvent.click(screen.getByRole("button", { name: /Trocar conta/i }));
    expect(screen.getByLabelText("Data inicial")).toBeTruthy();
  });

  it("permite clicar em Aplicar regras sem marcar nada (todos os pendentes) ou com itens marcados, sempre avisando quantos ficaram sem regra", () => {
    const books = buildMockBooks();
    renderReconciliation(books);

    fireEvent.click(screen.getByRole("button", { name: /Mercado Pago c\/c/i }));

    // 1. Click Aplicar regras with NO items selected -> evaluates all 2 pending items (1 matched, 1 unmatched)
    fireEvent.click(screen.getByRole("button", { name: /^Aplicar regras$/i }));
    expect(screen.getByText(/Prévia de aplicação de regras — Mercado Pago c\/c/i)).toBeTruthy();
    expect(
      screen.getByText(
        /item pendente não correspondeu a nenhuma regra ativa e permanecerá pendente/i,
      ),
    ).toBeTruthy();

    // Close preview
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));

    // 2. Check both statement items -> button shows (2), preview warns about unmatched selected item
    fireEvent.click(screen.getByLabelText("Selecionar TARIFA PIX"));
    fireEvent.click(screen.getByLabelText("Selecionar PADARIA CENTRAL"));

    const scopedBtn = screen.getByRole("button", { name: /Aplicar regras \(2\)/i });
    expect(scopedBtn).not.toBeDisabled();
    fireEvent.click(scopedBtn);
    expect(
      screen.getByText(
        /item marcado não correspondeu a nenhuma regra ativa e permanecerá sem alteração/i,
      ),
    ).toBeTruthy();
  });

  it("abre o modal Histórico com abas de Conciliações realizadas e Lotes automáticos", () => {
    const books = buildMockBooks();
    renderReconciliation(books);

    fireEvent.click(screen.getByRole("button", { name: /Mercado Pago c\/c/i }));
    fireEvent.click(screen.getByRole("button", { name: /Histórico \(1\)/i }));

    expect(screen.getByText(/Histórico de conciliação — Mercado Pago c\/c/i)).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Conciliações realizadas \(1\)/i })).toBeTruthy();

    const batchesTab = screen.getByRole("tab", { name: /Lotes automáticos \(1\)/i });
    fireEvent.click(batchesTab);
    expect(screen.getByRole("button", { name: /Desfazer lote/i })).toBeTruthy();
  });
});
