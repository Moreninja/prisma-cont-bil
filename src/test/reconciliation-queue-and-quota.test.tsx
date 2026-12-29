import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Reconciliation } from "@/components/workbench/reconciliation";
import { AccountCombobox } from "@/components/account-combobox";
import { CategoryPicker } from "@/components/category-picker";
import { ImportsPage } from "@/components/imports-page";
import { JournalImportTab } from "@/components/journal-import-tab";
import { ClassificationRulesPage } from "@/components/classification-rules-page";
import { FinancialTransactionsPage } from "@/components/financial-transactions-page";
import type { Books } from "@/components/workbench/shared";
import type {
  AccountRecord,
  BankAccountRecord,
  BankTransactionRecord,
  CategoryRecord,
} from "@/integrations/firebase/db";
import type { ClassificationRuleRecord } from "@/integrations/firebase/accounting-db";
import { resetCatalogMemoryMirror, writeCatalogCache } from "@/lib/catalog-cache";
import { readReconciliationQueue } from "@/lib/reconciliation-queue";

const now = "2026-03-10T00:00:00.000Z";

// Spies for Firestore reads & writes
const classifySingleSpy = vi.fn();
const applyBatchSpy = vi.fn();
const saveRuleSpy = vi.fn();
const fullControlsSpy = vi.fn();
const controlsByKindsSpy = vi.fn();
const fullBankTxnsSpy = vi.fn();
const scopedBankTxnsSpy = vi.fn();
const fullFinancialTxnsSpy = vi.fn();
const scopedFinancialTxnsSpy = vi.fn();
const fullSplitsSpy = vi.fn();
const splitsByTxnsSpy = vi.fn();
const listAccountsSpy = vi.fn();
const listCategoriesSpy = vi.fn();
const listBankAccountsSpy = vi.fn();
const listRulesSpy = vi.fn();
const listContactsSpy = vi.fn();
const listImportBatchesSpy = vi.fn();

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
  {
    id: "bt-3",
    entity_id: "ent-1",
    bank_account_id: "bank-mp",
    batch_id: "b1",
    txn_date: "2026-03-12",
    sequence: 3,
    original_description: "TARIFA TED",
    original_history: null,
    complement: null,
    external_id: null,
    amount: -10,
    direction: "out",
    currency: "BRL",
    bank_balance: null,
    source_ref: null,
    dedupe_hash: "h-3",
    processing_status: "imported",
    notes: null,
    created_at: now,
    updated_at: now,
  },
];

const mockAccounts: AccountRecord[] = [
  {
    id: "acc-mp",
    entity_id: "ent-1",
    code: "1.1.1.02",
    short_code: null,
    description: "Mercado Pago c/c",
    nature: 1,
    account_type: "analytic",
    currency: "BRL",
    allow_classification: true,
    is_active: true,
    parent_id: null,
    level: 4,
    created_at: now,
    updated_at: now,
  },
  {
    id: "acc-tarifa",
    entity_id: "ent-1",
    code: "4.1.1.01",
    short_code: null,
    description: "Tarifas bancárias",
    nature: 5,
    account_type: "analytic",
    currency: "BRL",
    allow_classification: true,
    is_active: true,
    parent_id: null,
    level: 4,
    created_at: now,
    updated_at: now,
  },
  {
    id: "acc-refeicao",
    entity_id: "ent-1",
    code: "4.1.2.01",
    short_code: null,
    description: "Refeições e Lanches",
    nature: 5,
    account_type: "analytic",
    currency: "BRL",
    allow_classification: true,
    is_active: true,
    parent_id: null,
    level: 4,
    created_at: now,
    updated_at: now,
  },
];

const mockBankMp: BankAccountRecord = {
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

const mockCategories: CategoryRecord[] = [
  {
    id: "cat-tarifa",
    entity_id: "ent-1",
    name: "Tarifas bancárias",
    ledger_account_id: "acc-tarifa",
    is_active: true,
    created_at: now,
    updated_at: now,
  },
  {
    id: "cat-refeicao",
    entity_id: "ent-1",
    name: "Refeições e Lanches",
    ledger_account_id: "acc-refeicao",
    is_active: true,
    created_at: now,
    updated_at: now,
  },
];

const mockRules: ClassificationRuleRecord[] = [
  {
    id: "rule-1",
    entity_id: "ent-1",
    name: "Tarifas bancárias",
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

const emptyArray: never[] = [];

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "user-1", email: "user@example.com" },
    authReady: true,
  }),
}));

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "user-1", email: "user@example.com" },
    entity: {
      id: "ent-1",
      name: "Empresa Exemplo",
      functionalCurrency: "BRL",
      role: "owner",
    },
    canEdit: true,
  }),
}));

vi.mock("@/integrations/firebase/controls", () => ({
  controls: (...args: unknown[]) => fullControlsSpy(...args),
  listControlsByKinds: (...args: unknown[]) => controlsByKindsSpy(...args),
  saveControls: vi.fn(),
  controlRef: vi.fn(),
  audit: vi.fn(),
  writeControl: vi.fn(),
}));

vi.mock("@/integrations/firebase/db", () => ({
  listChartAccounts: (...args: unknown[]) => listAccountsSpy(...args),
  listBankAccounts: (...args: unknown[]) => listBankAccountsSpy(...args),
  listCategories: (...args: unknown[]) => listCategoriesSpy(...args),
  listContacts: (...args: unknown[]) => listContactsSpy(...args),
  listImportBatches: (...args: unknown[]) => listImportBatchesSpy(...args),
  listBankTransactions: (...args: unknown[]) => fullBankTxnsSpy(...args),
  listBankTransactionsScoped: (...args: unknown[]) => scopedBankTxnsSpy(...args),
  listBankTransactionsPage: vi
    .fn()
    .mockResolvedValue({ items: [], hasMore: false, nextCursor: null }),
  saveCategory: vi.fn().mockResolvedValue("cat-new"),
  saveChartAccount: vi.fn().mockResolvedValue("acc-new"),
  confirmStatementImport: vi.fn(),
}));

vi.mock("@/integrations/firebase/accounting-db", () => ({
  listClassificationRules: (...args: unknown[]) => listRulesSpy(...args),
  saveClassificationRule: (...args: unknown[]) => saveRuleSpy(...args),
  toggleClassificationRuleActive: vi.fn(),
  deleteClassificationRule: vi.fn(),
  listFinancialTransactions: (...args: unknown[]) => fullFinancialTxnsSpy(...args),
  listFinancialTransactionsScoped: (...args: unknown[]) => scopedFinancialTxnsSpy(...args),
  listFinancialSplits: (...args: unknown[]) => fullSplitsSpy(...args),
  listFinancialSplitsByTxnIds: (...args: unknown[]) => splitsByTxnsSpy(...args),
  listJournalEntries: vi.fn().mockResolvedValue([]),
  listJournalEntriesInRange: vi.fn().mockResolvedValue([]),
  listJournalEntryLines: vi.fn().mockResolvedValue([]),
  listJournalEntryLinesByAccount: vi.fn().mockResolvedValue([]),
  listJournalEntryLinesByEntryIds: vi.fn().mockResolvedValue([]),
  applyRuleMatchesInBatch: vi.fn().mockResolvedValue(0),
  confirmTransferPairToLedger: vi.fn(),
  createManualFinancialTransaction: vi.fn(),
  deleteFinancialTransaction: vi.fn(),
  postFinancialTransactionToLedger: vi.fn(),
  saveFinancialSplits: vi.fn(),
  syncBankTransactionsToFinancial: vi.fn().mockResolvedValue(0),
  updateFinancialClassification: vi.fn(),
}));

vi.mock("@/integrations/firebase/reconciliation-classify", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/integrations/firebase/reconciliation-classify")>();
  return {
    ...actual,
    classifyAndReconcileStatementRow: (...args: unknown[]) => classifySingleSpy(...args),
    applyRulePreviewAndReconcile: (...args: unknown[]) => applyBatchSpy(...args),
  };
});

function buildMockBooks(overrides?: Partial<Books>): Books {
  const accountById = new Map(mockAccounts.map((a) => [a.id, a]));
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
    accounts: mockAccounts,
    accountById,
    banks: [mockBankMp],
    categories: mockCategories,
    contacts: [],
    rules: mockRules,
    items: [],
    byId: new Map(),
    book: { rows: [], invalid: [] },
    trial: [
      {
        account: mockAccounts[0]!,
        opening: 0,
        debit: 100000,
        credit: 0,
        balance: 100000,
        period: 100000,
      },
    ],
    save: vi.fn(),
    run: vi.fn(async (fn: () => Promise<unknown>) => {
      await fn();
      return "done";
    }),
    ...overrides,
  } as unknown as Books;
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
}

describe("Fila local 'Pendentes de aplicação', modais instantâneos e economia de cota Firestore", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetCatalogMemoryMirror();
    vi.clearAllMocks();

    controlsByKindsSpy.mockResolvedValue([]);
    fullControlsSpy.mockResolvedValue([]);
    scopedBankTxnsSpy.mockResolvedValue(mockBankTxns);
    fullBankTxnsSpy.mockResolvedValue(mockBankTxns);
    scopedFinancialTxnsSpy.mockResolvedValue(emptyArray);
    fullFinancialTxnsSpy.mockResolvedValue(emptyArray);
    fullSplitsSpy.mockResolvedValue(emptyArray);
    splitsByTxnsSpy.mockResolvedValue(emptyArray);
    listAccountsSpy.mockResolvedValue(mockAccounts);
    listCategoriesSpy.mockResolvedValue(mockCategories);
    listBankAccountsSpy.mockResolvedValue([mockBankMp]);
    listRulesSpy.mockResolvedValue(mockRules);
    listContactsSpy.mockResolvedValue([]);
    listImportBatchesSpy.mockResolvedValue([]);
  });

  afterEach(() => {
    window.localStorage.clear();
    resetCatalogMemoryMirror();
  });

  it("enfileira classificação manual sem gravar no Firestore, oculta dos Pendentes, sobrevive a abas/F5, remove da fila e avisa ao trocar conta", async () => {
    const books = buildMockBooks();
    const qc = createQueryClient();
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <Reconciliation x={books} title="Conciliação bancária" />
      </QueryClientProvider>,
    );

    // Enter Step 2
    fireEvent.click(await screen.findByRole("button", { name: /Mercado Pago c\/c/i }));
    await waitFor(() => {
      expect(screen.getByText("PADARIA CENTRAL")).toBeTruthy();
    });

    // Click CategoryPicker on the PADARIA CENTRAL row
    const padariaPicker = screen.getByRole("combobox", { name: /Categoria para PADARIA CENTRAL/i });
    fireEvent.click(padariaPicker);

    // Pick "Refeições e Lanches" inside the Mercury modal
    const option = await screen.findByText("Refeições e Lanches");
    fireEvent.click(option);

    // ZERO Firestore writes happened!
    expect(classifySingleSpy).not.toHaveBeenCalled();
    expect(applyBatchSpy).not.toHaveBeenCalled();

    // Item disappeared from Pendentes and now lives in "Pendentes de aplicação (1)"
    expect(screen.getByText(/Pendentes de aplicação/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Aplicar tudo \(1\)/i })).toBeTruthy();

    // Persisted in localStorage for bank + period (survives F5)
    const persisted = readReconciliationQueue({
      uid: "user-1",
      entityId: "ent-1",
      bankId: "bank-mp",
      start: "2026-03-01",
      end: "2026-03-31",
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.bankTxnId).toBe("bt-2");
    expect(persisted[0]?.categoryId).toBe("cat-refeicao");

    // Survives switching statement tabs
    fireEvent.click(screen.getByRole("tab", { name: /Conciliados/i }));
    expect(screen.getByRole("button", { name: /Aplicar tudo \(1\)/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Pendentes/i }));
    expect(screen.getByRole("button", { name: /Aplicar tudo \(1\)/i })).toBeTruthy();

    // Clicking "Trocar conta" with items in queue opens confirmation warning dialog
    fireEvent.click(screen.getByRole("button", { name: /Trocar conta/i }));
    expect(await screen.findByText(/Sair com itens pendentes de aplicação\?/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Continuar na conciliação/i }));

    // Simulate page reload (F5): unmount and remount with fresh QueryClient
    unmount();
    const qc2 = createQueryClient();
    render(
      <QueryClientProvider client={qc2}>
        <Reconciliation x={books} title="Conciliação bancária" />
      </QueryClientProvider>,
    );

    // Step 1 shows saved queue badge ("1 na fila")
    expect(await screen.findByText(/1 na fila/i)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /Mercado Pago c\/c/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Aplicar tudo \(1\)/i })).toBeTruthy();
    });

    // Remove item from queue -> returns to Pendentes and queue panel hides
    fireEvent.click(screen.getByRole("button", { name: /Remover PADARIA CENTRAL da fila/i }));
    expect(screen.queryByRole("button", { name: /Aplicar tudo/i })).toBeNull();
    expect(screen.getByText("PADARIA CENTRAL")).toBeTruthy();
  }, 15_000);

  it("enfileira prévia de Aplicar regras e grava tudo em lote com Aplicar tudo, removendo sucessos e mantendo falhas com erro", async () => {
    const books = buildMockBooks();
    const qc = createQueryClient();

    applyBatchSpy.mockImplementationOnce(
      async (params: {
        items: Array<{ bankTxn: BankTransactionRecord; categoryId: string }>;
        onProgress?: (p: {
          processed: number;
          total: number;
          succeeded: number;
          failed: number;
          chunkIndex: number;
          totalChunks: number;
        }) => void;
      }) => {
        params.onProgress?.({
          processed: params.items.length,
          total: params.items.length,
          succeeded: 1,
          failed: 1,
          chunkIndex: 1,
          totalChunks: 1,
        });
        return {
          succeeded: 1,
          failed: [
            {
              bankTxnId: "bt-3",
              description: "TARIFA TED",
              error: "Movimento já alterado por outra sessão.",
            },
          ],
          patch: {
            financialTransactions: [],
            journalEntries: [],
            journalEntryLines: [],
            controls: [],
            updatedAggMonthControls: [],
            aggDeltas: [],
            postedEntryCountDelta: 0,
          },
        };
      },
    );

    render(
      <QueryClientProvider client={qc}>
        <Reconciliation x={books} title="Conciliação bancária" />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Mercado Pago c\/c/i }));
    await waitFor(() => {
      expect(screen.getByText("TARIFA PIX")).toBeTruthy();
    });

    // Open "Aplicar regras" preview -> 2 items match TARIFA (bt-1, bt-3)
    fireEvent.click(screen.getByRole("button", { name: /^Aplicar regras$/i }));
    const addQueueBtn = await screen.findByRole("button", { name: /Adicionar à fila \(2\)/i });
    fireEvent.click(addQueueBtn);

    // Still ZERO Firestore writes!
    expect(applyBatchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Aplicar tudo \(2\)/i })).toBeTruthy();

    // Now click "Aplicar tudo (2)" -> executes batch apply once
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Aplicar tudo \(2\)/i }));
    });

    await waitFor(() => {
      expect(applyBatchSpy).toHaveBeenCalledTimes(1);
    });

    // bt-1 succeeded (removed from queue), bt-3 failed (kept in queue with its reason!)
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Aplicar tudo \(1\)/i })).toBeTruthy();
      expect(screen.getByText(/Movimento já alterado por outra sessão\./i)).toBeTruthy();
    });
  });

  it("cria regra a partir da linha na Conciliação salvando apenas a regra e enfileirando todos os pendentes casados", async () => {
    const books = buildMockBooks({ rules: [] });
    const qc = createQueryClient();

    saveRuleSpy.mockResolvedValueOnce({
      id: "rule-new",
      entity_id: "ent-1",
      name: "Regra Tarifa",
      priority: 10,
      is_active: true,
      match_type: "contains",
      pattern: "TARIFA",
      institution_name: null,
      bank_account_id: "bank-mp",
      direction: "out",
      min_amount: null,
      max_amount: null,
      set_category_id: "cat-tarifa",
      set_reference: null,
      set_contact_id: null,
      created_at: now,
      updated_at: now,
    } satisfies ClassificationRuleRecord);

    render(
      <QueryClientProvider client={qc}>
        <Reconciliation x={books} title="Conciliação bancária" />
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Mercado Pago c\/c/i }));
    await waitFor(() => {
      expect(screen.getByText("TARIFA PIX")).toBeTruthy();
    });

    // Click "Regra" on first row (TARIFA PIX)
    const ruleBtns = screen.getAllByRole("button", { name: /^Regra$/i });
    fireEvent.click(ruleBtns[0]!);

    // Change pattern to "TARIFA" so both TARIFA PIX and TARIFA TED match
    const patternInput = await screen.findByPlaceholderText(/Trecho do histórico do extrato/i);
    fireEvent.change(patternInput, { target: { value: "TARIFA" } });

    // Choose category "Tarifas bancárias" inside rule editor
    const editorDialog = screen.getByRole("dialog");
    const catPickerInDialog = within(editorDialog).getByText("Selecione uma categoria");
    fireEvent.click(catPickerInDialog);
    const pickerDialogs = screen.getAllByRole("dialog");
    const catDialog = pickerDialogs[pickerDialogs.length - 1]!;
    fireEvent.click(await within(catDialog).findByText("Tarifas bancárias"));

    // Submit rule -> button says "Salvar e enfileirar (2)"
    const saveBtn = await screen.findByRole("button", { name: /Salvar e enfileirar \(2\)/i });
    await act(async () => {
      fireEvent.click(saveBtn);
    });

    await waitFor(() => {
      expect(saveRuleSpy).toHaveBeenCalledTimes(1);
    });
    // Zero movement writes, both matching rows auto-enqueued!
    expect(applyBatchSpy).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /Aplicar tudo \(2\)/i })).toBeTruthy();
  });

  it("modais Mercury de Conta e Categoria abrem instantaneamente do cache sem reler Firestore a cada abertura", async () => {
    // Seed localStorage catalog cache as if already fetched once in session
    writeCatalogCache("user-1", "ent-1", "accounts", mockAccounts);
    writeCatalogCache("user-1", "ent-1", "categories", mockCategories);
    const qc = createQueryClient();

    render(
      <QueryClientProvider client={qc}>
        <div>
          <AccountCombobox
            accounts={mockAccounts}
            value="acc-tarifa"
            onValueChange={vi.fn()}
            placeholder="Conta"
          />
          <CategoryPicker
            categories={mockCategories}
            accounts={mockAccounts}
            value="cat-refeicao"
            onValueChange={vi.fn()}
            placeholder="Categoria"
          />
        </div>
      </QueryClientProvider>,
    );

    // Open and close AccountCombobox twice, typing accent-insensitive search
    const accTrigger = screen.getByRole("combobox", { name: /4\.1\.1\.01/i });
    fireEvent.click(accTrigger);
    const accDialog = await screen.findByRole("dialog");
    const accSearch = await within(accDialog).findByPlaceholderText(/Buscar por código ou nome/i);
    fireEvent.change(accSearch, { target: { value: "refeicoes" } });
    const accOption = await within(accDialog).findByText("Refeições e Lanches");
    expect(accOption).toBeTruthy();
    fireEvent.click(accOption);

    // Re-open CategoryPicker
    const catTrigger = screen.getByRole("combobox", { name: /Refeições e Lanches/i });
    fireEvent.click(catTrigger);
    const catDialog = await screen.findByRole("dialog");
    const catSearch = await within(catDialog).findByPlaceholderText(
      /Buscar por nome ou código contábil/i,
    );
    fireEvent.change(catSearch, { target: { value: "tarifas" } });
    expect(await within(catDialog).findByText("Tarifas bancárias")).toBeTruthy();

    // ZERO Firestore reads triggered by modal opens or searches!
    expect(listAccountsSpy).not.toHaveBeenCalled();
    expect(listCategoriesSpy).not.toHaveBeenCalled();
  });

  it("telas auditadas (Importações, Diário, Regras e Movimentações) não disparam leituras de coleção inteira na abertura", async () => {
    // Seed catalog cache so master catalogs don't cloud read assertions
    writeCatalogCache("user-1", "ent-1", "accounts", mockAccounts);
    writeCatalogCache("user-1", "ent-1", "bank-accounts", [mockBankMp]);
    writeCatalogCache("user-1", "ent-1", "categories", mockCategories);
    writeCatalogCache("user-1", "ent-1", "rules", mockRules);
    writeCatalogCache("user-1", "ent-1", "contacts", []);

    const qc = createQueryClient();

    // 1. ImportsPage
    const r1 = render(
      <QueryClientProvider client={qc}>
        <ImportsPage />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(controlsByKindsSpy).toHaveBeenCalledWith("ent-1", "user-1", [
        "period",
        "statement_mapping",
      ]);
    });
    expect(fullControlsSpy).not.toHaveBeenCalled();
    expect(fullBankTxnsSpy).not.toHaveBeenCalled();
    expect(scopedBankTxnsSpy).not.toHaveBeenCalled();
    r1.unmount();

    // 2. JournalImportTab
    controlsByKindsSpy.mockClear();
    const r2 = render(
      <QueryClientProvider client={qc}>
        <JournalImportTab />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(controlsByKindsSpy).toHaveBeenCalledWith("ent-1", "user-1", [
        "period",
        "journal_import",
      ]);
    });
    expect(fullControlsSpy).not.toHaveBeenCalled();
    r2.unmount();

    // 3. ClassificationRulesPage
    const r3 = render(
      <QueryClientProvider client={qc}>
        <ClassificationRulesPage />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText(/Regras de Classificação/i)).toBeTruthy();
    });
    expect(fullFinancialTxnsSpy).not.toHaveBeenCalled();
    expect(scopedFinancialTxnsSpy).not.toHaveBeenCalled();
    expect(fullBankTxnsSpy).not.toHaveBeenCalled();
    expect(scopedBankTxnsSpy).not.toHaveBeenCalled();
    r3.unmount();

    // 4. FinancialTransactionsPage
    const r4 = render(
      <QueryClientProvider client={qc}>
        <FinancialTransactionsPage />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(scopedFinancialTxnsSpy).toHaveBeenCalled();
      expect(scopedBankTxnsSpy).toHaveBeenCalled();
    });
    expect(fullFinancialTxnsSpy).not.toHaveBeenCalled();
    expect(fullBankTxnsSpy).not.toHaveBeenCalled();
    expect(fullSplitsSpy).not.toHaveBeenCalled();
    expect(splitsByTxnsSpy).not.toHaveBeenCalled();
    r4.unmount();
  });
});
