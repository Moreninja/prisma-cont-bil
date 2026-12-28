import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { balances, ledger } from "@/lib/books";
import type { Control } from "@/integrations/firebase/controls";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { AccountRecord, BankAccountRecord, CategoryRecord } from "@/integrations/firebase/db";

// ---- In-memory Firestore store mock for atomic cancelTitle tests ----
const store = new Map<string, Record<string, unknown>>();

function makeSnap(path: string) {
  const data = store.get(path);
  return {
    exists: () => data !== undefined,
    data: () => data,
    get: (fieldPath: string) => {
      if (!data) return undefined;
      return fieldPath.split(".").reduce<unknown>((acc, key) => {
        if (acc && typeof acc === "object" && key in (acc as Record<string, unknown>)) {
          return (acc as Record<string, unknown>)[key];
        }
        return undefined;
      }, data);
    },
  };
}

const writeLog: Array<{
  op: "set" | "update" | "delete";
  path: string;
  prev: Record<string, unknown> | undefined;
  next: Record<string, unknown> | null;
  patch?: Record<string, unknown>;
}> = [];

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  return {
    ...actual,
    doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join("/") }),
    getDoc: async (ref: { path: string }) => makeSnap(ref.path),
    serverTimestamp: () => ({ toDate: () => new Date("2026-12-19T12:00:00.000Z") }),
    runTransaction: async (_db: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const staged = new Map<string, Record<string, unknown> | null>();
      const txLog: typeof writeLog = [];
      let wrote = false;
      const tx = {
        get: async (ref: { path: string }) => {
          if (wrote) throw new Error("Firestore transaction: read after write");
          return makeSnap(ref.path);
        },
        set: (ref: { path: string }, value: Record<string, unknown>) => {
          wrote = true;
          const prev = staged.get(ref.path) ?? store.get(ref.path);
          staged.set(ref.path, value);
          txLog.push({ op: "set", path: ref.path, prev: prev ?? undefined, next: value });
        },
        update: (ref: { path: string }, patch: Record<string, unknown>) => {
          wrote = true;
          const prev = staged.get(ref.path) ?? store.get(ref.path) ?? {};
          const next = { ...prev, ...patch };
          staged.set(ref.path, next);
          txLog.push({ op: "update", path: ref.path, prev, next, patch });
        },
        delete: (ref: { path: string }) => {
          wrote = true;
          const prev = staged.get(ref.path) ?? store.get(ref.path);
          staged.set(ref.path, null);
          txLog.push({ op: "delete", path: ref.path, prev: prev ?? undefined, next: null });
        },
      };
      const result = await fn(tx);
      for (const [k, v] of staged.entries()) {
        if (v === null) store.delete(k);
        else store.set(k, v);
      }
      writeLog.push(...txLog);
      return result;
    },
  };
});

import { cancelTitle, evaluateTitleActions } from "@/integrations/firebase/titles";
import { Titles } from "@/components/workbench/planning";
import type { Books } from "@/components/workbench/model";

const E = "ent_1";
const U = "user_1";

const ACCOUNTS: AccountRecord[] = [
  {
    id: "acc_bank",
    entity_id: E,
    code: "1.01.01.0001",
    short_code: null,
    description: "Banco Principal",
    account_type: "analytic",
    parent_id: null,
    level: 4,
    nature: 1,
    currency: "BRL",
    is_active: true,
    allow_classification: true,
    created_at: "",
    updated_at: "",
  },
  {
    id: "acc_clear",
    entity_id: E,
    code: "2.01.01.0001",
    short_code: null,
    description: "Obrigações a Pagar",
    account_type: "analytic",
    parent_id: null,
    level: 4,
    nature: 2,
    currency: "BRL",
    is_active: true,
    allow_classification: true,
    created_at: "",
    updated_at: "",
  },
  {
    id: "acc_exp",
    entity_id: E,
    code: "3.02.01.0001",
    short_code: null,
    description: "Despesas de Teste",
    account_type: "analytic",
    parent_id: null,
    level: 4,
    nature: 4,
    currency: "BRL",
    is_active: true,
    allow_classification: true,
    created_at: "",
    updated_at: "",
  },
];

const BANKS: BankAccountRecord[] = [
  {
    id: "bank_1",
    entity_id: E,
    institution_name: "Banco",
    name: "Conta Corrente",
    bank_code: "001",
    branch: "0001",
    account_number: "123",
    account_type: "checking",
    currency: "BRL",
    ledger_account_id: "acc_bank",
    opening_balance: 0,
    opening_balance_date: null,
    color: null,
    icon: null,
    is_active: true,
    created_at: "",
    updated_at: "",
  },
];

const CATEGORIES: CategoryRecord[] = [
  {
    id: "cat_exp",
    entity_id: E,
    name: "Despesas Gerais",
    ledger_account_id: "acc_exp",
    is_active: true,
    created_at: "",
    updated_at: "",
  },
];

function makeJournalEntry(id: string, date: string, amount: number): JournalEntryRecord {
  return {
    id,
    entity_id: E,
    entry_date: date,
    description: "Teste",
    origin: "financial",
    status: "posted",
    total_debit: amount,
    total_credit: amount,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: null,
    created_at: "",
    updated_at: "",
  };
}

function makeFtx(overrides: Partial<FinancialTransactionRecord> = {}): FinancialTransactionRecord {
  return {
    id: "ftx_1",
    entity_id: E,
    bank_transaction_id: null,
    bank_account_id: "bank_1",
    txn_date: "2026-12-10",
    competence_date: "2026-12-10",
    description: "Pagamento: TESTE MEL RETESTE",
    contact_id: null,
    category_id: "cat_exp",
    reference: null,
    amount: -500,
    currency: "BRL",
    classification_status: "classified",
    accounting_status: "posted",
    reconciliation_status: "pending",
    is_transfer: false,
    transfer_pair_txn_id: null,
    journal_entry_id: "je_pay_1",
    has_splits: false,
    ignore_reason: null,
    notes: "Baixa direta do título TESTE MEL RETESTE",
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

function seedDirectSettledTitle() {
  store.clear();
  const updatedTs = { toDate: () => new Date("2026-12-10T10:00:00.000Z") };
  const updatedIso = "2026-12-10T10:00:00.000Z";

  const title: Control = {
    id: "title_1",
    kind: "title",
    name: "TESTE MEL RETESTE",
    date: "2026-12-10",
    amount: -50000,
    updated: updatedIso,
    data: {
      original: "50000",
      paid: "-50000",
      competence: "2026-12-10",
      provisionEntryId: "je_prov_1",
      clearingAccountId: "acc_clear",
      last: "ftx_1",
      lastEntryId: "je_pay_1",
    },
  };
  const payment: Control = {
    id: "paid_ftx_1",
    kind: "payment",
    name: "Pagamento: TESTE MEL RETESTE",
    date: "2026-12-10",
    amount: -50000,
    updated: updatedIso,
    data: { movement: "ftx_1", rows: "title_1", entryId: "je_pay_1" },
  };

  store.set(`entities/${E}/controls/title_1`, {
    entityId: E,
    ownerId: U,
    kind: "title",
    name: title.name,
    date: title.date,
    amount: title.amount,
    data: title.data,
    updatedAt: updatedTs,
  });
  store.set(`entities/${E}/controls/paid_ftx_1`, {
    entityId: E,
    ownerId: U,
    kind: "payment",
    name: payment.name,
    date: payment.date,
    amount: payment.amount,
    data: payment.data,
    updatedAt: updatedTs,
  });
  store.set(`entities/${E}/financial_transactions/ftx_1`, {
    entityId: E,
    ownerId: U,
    bankTransactionId: null,
    bankAccountId: "bank_1",
    txnDate: "2026-12-10",
    competenceDate: "2026-12-10",
    description: "Pagamento: TESTE MEL RETESTE",
    amount: -500,
    currency: "BRL",
    classificationStatus: "classified",
    accountingStatus: "posted",
    reconciliationStatus: "pending",
    isTransfer: false,
    journalEntryId: "je_pay_1",
    hasSplits: false,
    notes: "Baixa direta do título TESTE MEL RETESTE",
  });
  store.set(`entities/${E}/journal_entries/je_prov_1`, {
    entityId: E,
    ownerId: U,
    entryDate: "2026-12-10",
    description: "Provisão: TESTE MEL RETESTE",
    origin: "financial",
    status: "posted",
    totalDebit: 500,
    totalCredit: 500,
  });
  store.set(`entities/${E}/journal_entries/je_pay_1`, {
    entityId: E,
    ownerId: U,
    entryDate: "2026-12-10",
    description: "Pagamento: TESTE MEL RETESTE",
    origin: "financial",
    status: "posted",
    totalDebit: 500,
    totalCredit: 500,
  });

  const cachedLines: JournalEntryLineRecord[] = [
    {
      id: "je_prov_1_l1",
      entity_id: E,
      entry_id: "je_prov_1",
      line_no: 1,
      account_id: "acc_exp",
      debit: 500,
      credit: 0,
      memo: "Provisão",
      contact_id: null,
      currency: "BRL",
      created_at: "",
      updated_at: "",
    },
    {
      id: "je_prov_1_l2",
      entity_id: E,
      entry_id: "je_prov_1",
      line_no: 2,
      account_id: "acc_clear",
      debit: 0,
      credit: 500,
      memo: "Provisão",
      contact_id: null,
      currency: "BRL",
      created_at: "",
      updated_at: "",
    },
    {
      id: "je_pay_1_l1",
      entity_id: E,
      entry_id: "je_pay_1",
      line_no: 1,
      account_id: "acc_clear",
      debit: 500,
      credit: 0,
      memo: "Pagamento",
      contact_id: null,
      currency: "BRL",
      created_at: "",
      updated_at: "",
    },
    {
      id: "je_pay_1_l2",
      entity_id: E,
      entry_id: "je_pay_1",
      line_no: 2,
      account_id: "acc_bank",
      debit: 0,
      credit: 500,
      memo: "Pagamento",
      contact_id: null,
      currency: "BRL",
      created_at: "",
      updated_at: "",
    },
  ];

  for (const l of cachedLines) {
    store.set(`entities/${E}/journal_entry_lines/${l.id}`, {
      entityId: E,
      ownerId: U,
      entryId: l.entry_id,
      lineNo: l.line_no,
      accountId: l.account_id,
      debit: l.debit,
      credit: l.credit,
      currency: l.currency,
    });
  }

  return { title, payment, cachedLines };
}

describe("Rodada 2 — Etapa 1: ações e cancelamento de títulos com exclusão definitiva de lançamentos", () => {
  beforeEach(() => {
    store.clear();
    writeLog.length = 0;
  });

  it("cancelar título liquidado por baixa direta exclui definitivamente provisão, baixa e movimentação direta sem criar estorno", async () => {
    const { title, payment, cachedLines } = seedDirectSettledTitle();
    const ftx = makeFtx();

    const res = await cancelTitle({
      entityId: E,
      ownerId: U,
      title,
      allControls: [title, payment],
      financialById: new Map([[ftx.id, ftx]]),
      cachedLines,
    });

    expect(res.deletedProvisionEntryId).toBe("je_prov_1");
    expect(res.deletedPaymentEntryIds).toEqual(["je_pay_1"]);
    expect(res.deletedDirectMovements).toBe(1);
    expect(res.returnedMovements).toBe(0);

    // Title marked cancelled, paid zeroed, hadPayment preserved (so Excluir stays blocked)
    const savedTitle = store.get(`entities/${E}/controls/title_1`) as {
      data: Record<string, string>;
    };
    expect(savedTitle.data["cancel"]).toBe("1");
    expect(savedTitle.data["paid"]).toBe("0");
    expect(savedTitle.data["hadPayment"]).toBe("1");
    expect(savedTitle.data["provisionEntryId"]).toBe("");
    expect(savedTitle.data["lastEntryId"]).toBe("");

    // Payment control marked cancelled
    const savedPay = store.get(`entities/${E}/controls/paid_ftx_1`) as {
      data: Record<string, string>;
    };
    expect(savedPay.data["cancelled"]).toBe("1");

    // Direct manual settlement movement permanently deleted
    expect(store.get(`entities/${E}/financial_transactions/ftx_1`)).toBeUndefined();

    // Provision, settlement journal entries, and ALL their lines permanently deleted — ZERO reversals created
    const remainingEntries = [...store.keys()].filter((k) =>
      k.startsWith(`entities/${E}/journal_entries/`),
    );
    const remainingLines = [...store.keys()].filter((k) =>
      k.startsWith(`entities/${E}/journal_entry_lines/`),
    );
    expect(remainingEntries).toHaveLength(0);
    expect(remainingLines).toHaveLength(0);

    const book = ledger([], []);
    const trial = balances(ACCOUNTS, book.rows, "2026-12-01", "2026-12-31");
    for (const row of trial) {
      expect(row.balance).toBe(0);
    }
  });

  it("cancelar título baixado via extrato exclui os lançamentos e devolve a movimentação do extrato para pendente sem apagá-la", async () => {
    const { title, payment, cachedLines } = seedDirectSettledTitle();
    store.set(`entities/${E}/financial_transactions/ftx_1`, {
      ...store.get(`entities/${E}/financial_transactions/ftx_1`)!,
      bankTransactionId: "btx_99",
      notes: null,
    });
    const ftx = makeFtx({ bank_transaction_id: "btx_99", notes: null });

    const res = await cancelTitle({
      entityId: E,
      ownerId: U,
      title,
      allControls: [title, payment],
      financialById: new Map([[ftx.id, ftx]]),
      cachedLines,
    });

    expect(res.deletedProvisionEntryId).toBe("je_prov_1");
    expect(res.deletedPaymentEntryIds).toEqual(["je_pay_1"]);
    expect(res.returnedMovements).toBe(1);
    expect(res.deletedDirectMovements).toBe(0);

    const savedFtx = store.get(`entities/${E}/financial_transactions/ftx_1`)!;
    expect(savedFtx["classificationStatus"]).toBe("pending");
    expect(savedFtx["accountingStatus"]).toBe("pending");
    expect(savedFtx["journalEntryId"]).toBeNull();
    expect(savedFtx["bankTransactionId"]).toBe("btx_99");

    expect(store.get(`entities/${E}/journal_entries/je_prov_1`)).toBeUndefined();
    expect(store.get(`entities/${E}/journal_entries/je_pay_1`)).toBeUndefined();
  });

  it("bloqueia cancelamento em período fechado e em movimentação conciliada com motivo explícito e zero escritas", async () => {
    const { title, payment, cachedLines } = seedDirectSettledTitle();
    const ftx = makeFtx();

    // Closed period check
    const evalClosed = evaluateTitleActions(title, {
      canEdit: true,
      closedUntil: "2026-12-31",
      controls: [title, payment],
      financialById: new Map([[ftx.id, ftx]]),
      entriesById: new Map([
        ["je_prov_1", makeJournalEntry("je_prov_1", "2026-12-10", 500)],
        ["je_pay_1", makeJournalEntry("je_pay_1", "2026-12-10", 500)],
      ]),
    });
    expect(evalClosed.cancel.allowed).toBe(false);
    expect(evalClosed.cancel.mode).toBe("cancel_with_settlements");
    expect(evalClosed.cancel.reason).toContain("Período fechado até");
    expect(evalClosed.remove.allowed).toBe(false);

    // Reconciled movement check
    const reconciledFtx = makeFtx({ reconciliation_status: "reconciled" });
    const evalRec = evaluateTitleActions(title, {
      canEdit: true,
      closedUntil: "",
      controls: [title, payment],
      financialById: new Map([[reconciledFtx.id, reconciledFtx]]),
      entriesById: new Map(),
    });
    expect(evalRec.cancel.allowed).toBe(false);
    expect(evalRec.cancel.reason).toContain("conciliada");

    // Backend enforcement on closed period -> zero writes
    store.set(`entities/${E}/controls/period`, {
      entityId: E,
      ownerId: U,
      kind: "period",
      name: "Período",
      date: "2026-12-31",
      amount: 0,
      data: {},
    });
    writeLog.length = 0;
    await expect(
      cancelTitle({
        entityId: E,
        ownerId: U,
        title,
        allControls: [title, payment],
        financialById: new Map([[ftx.id, ftx]]),
        cachedLines,
      }),
    ).rejects.toThrow(/Período encerrado/);
    expect(writeLog).toHaveLength(0);
  });

  it("renderiza ações em Titles sem célula vazia para Liquidado, período fechado e Cancelado (sem opção de estorno)", () => {
    const { title: liquidated, payment } = seedDirectSettledTitle();
    const closedLiquidated: Control = {
      ...liquidated,
      id: "title_closed",
      name: "TITULO FECHADO",
      date: "2026-11-15",
      data: { ...liquidated.data, competence: "2026-11-15", last: "ftx_closed" },
    };
    const cancelledReversed: Control = {
      ...liquidated,
      id: "title_canc",
      name: "TITULO ESTORNADO",
      date: "2026-12-12",
      data: { original: "50000", paid: "0", cancel: "1", hadPayment: "1" },
    };
    const periodCtrl: Control = {
      id: "period",
      kind: "period",
      name: "Fechamento",
      date: "2026-11-30",
      amount: 0,
      data: {},
    };
    const policyCtrl: Control = {
      id: "policy",
      kind: "policy",
      name: "Política",
      date: "",
      amount: 0,
      data: { mode: "accrual", payable: "acc_clear" },
    };

    const items = [
      liquidated,
      closedLiquidated,
      cancelledReversed,
      payment,
      periodCtrl,
      policyCtrl,
    ];
    const mockBooks: Books = {
      e: E,
      u: U,
      entity: { id: E, name: "Entidade", functionalCurrency: "BRL", role: "owner" },
      user: { uid: U } as Books["user"],
      page: "pagar",
      canEdit: true,
      busy: false,
      run: vi.fn().mockResolvedValue("done"),
      save: vi.fn().mockResolvedValue(undefined),
      retry: vi.fn().mockResolvedValue([]),
      items,
      byId: new Map(items.map((c) => [c.id, c])),
      accounts: ACCOUNTS,
      banks: BANKS,
      entries: [
        makeJournalEntry("je_prov_1", "2026-12-10", 500),
        makeJournalEntry("je_pay_1", "2026-12-10", 500),
      ],
      lines: [],
      book: { invalid: [], rows: [] },
      boundaryRows: [],
      trial: [],
      start: "2026-11-01",
      end: "2026-12-31",
      startInput: "2026-11-01",
      endInput: "2026-12-31",
      dateError: null,
      activePreset: null,
      setStart: vi.fn(),
      setEnd: vi.fn(),
      applyPreset: vi.fn(),
      restoreValid: vi.fn(),
      within: (d: string) => d >= "2026-11-01" && d <= "2026-12-31",
      contacts: [],
      categories: CATEGORIES,
      transactions: [],
      financial: [makeFtx()],
      splits: [],
      rules: [],
      loading: false,
      error: undefined,
      analytic: ACCOUNTS,
      period: [],
      accountById: new Map(ACCOUNTS.map((a) => [a.id, a])),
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

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <Titles x={mockBooks} />
      </QueryClientProvider>,
    );

    const rows = screen.getAllByRole("row").slice(1); // skip header
    expect(rows).toHaveLength(3);

    // Row 0: closedLiquidated (2026-11-15) -> disabled "Cancelar" + visible reason
    const closedBtn = within(rows[0]!).getByRole("button", { name: "Cancelar" });
    expect(closedBtn).toBeDisabled();
    expect(within(rows[0]!).getByText(/Período fechado até/)).toBeInTheDocument();

    // Row 1: liquidated (2026-12-10) -> enabled "Cancelar", NO "Excluir"
    const openCancelBtn = within(rows[1]!).getByRole("button", { name: "Cancelar" });
    expect(openCancelBtn).not.toBeDisabled();
    expect(within(rows[1]!).queryByRole("button", { name: "Excluir" })).toBeNull();

    // Row 2: cancelled (2026-12-12) -> non-empty indicator, NO "Excluir"
    expect(within(rows[2]!).getByText("Cancelado (baixas excluídas)")).toBeInTheDocument();
    expect(within(rows[2]!).queryByRole("button", { name: "Excluir" })).toBeNull();
  });

  it("cancela título liquidado de R$ 1.234,56 com 2 baixas (extrato R$ 634,56 + direta R$ 600,00) excluindo lançamentos e baixa direta e devolvendo extrato", async () => {
    const title: Control = {
      id: "title_mel",
      kind: "title",
      name: "TESTE MEL RETESTE",
      date: "2026-12-18",
      amount: -123456,
      updated: "2026-12-19T12:00:00.000Z",
      data: {
        original: "123456",
        paid: "-123456",
        competence: "2026-12-18",
        category: "cat_exp",
        provisionEntryId: "je_prov_mel",
        clearingAccountId: "acc_clear",
        last: "ftx_direct_600",
        lastEntryId: "je_pay_direct",
      },
    };
    // Baixa 1: vínculo com movimentação do extrato (R$ 634,56)
    const payBank: Control = {
      id: "paid_ft_bank_63456",
      kind: "payment",
      name: "Saída extrato 634,56",
      date: "2026-12-18",
      amount: -63456,
      data: { movement: "ft_bank_63456", rows: "title_mel", entryId: "je_pay_bank" },
    };
    // Baixa 2: baixa direta da Rodada 1 (sem flag direct:"1", identificada por bankTransactionId == null + notes)
    const payDirect: Control = {
      id: "paid_ftx_direct_600",
      kind: "payment",
      name: "Pagamento: TESTE MEL RETESTE",
      date: "2026-12-19",
      amount: -60000,
      data: { movement: "ftx_direct_600", rows: "title_mel", entryId: "je_pay_direct" },
    };

    const ts = { toDate: () => new Date("2026-12-19T12:00:00.000Z") };
    store.set(`entities/${E}/controls/title_mel`, {
      entityId: E,
      ownerId: U,
      kind: "title",
      name: title.name,
      date: title.date,
      amount: title.amount,
      data: { ...title.data },
      updatedAt: ts,
    });
    store.set(`entities/${E}/controls/${payBank.id}`, {
      entityId: E,
      ownerId: U,
      kind: "payment",
      name: payBank.name,
      date: payBank.date,
      amount: payBank.amount,
      data: { ...payBank.data },
      updatedAt: ts,
    });
    store.set(`entities/${E}/controls/${payDirect.id}`, {
      entityId: E,
      ownerId: U,
      kind: "payment",
      name: payDirect.name,
      date: payDirect.date,
      amount: payDirect.amount,
      data: { ...payDirect.data },
      updatedAt: ts,
    });
    store.set(`entities/${E}/financial_transactions/ft_bank_63456`, {
      entityId: E,
      ownerId: U,
      bankTransactionId: "btx_63456",
      bankAccountId: "bank_1",
      txnDate: "2026-12-18",
      competenceDate: "2026-12-18",
      description: "Saída extrato 634,56",
      amountCents: -63456,
      amount: -634.56,
      currency: "BRL",
      classificationStatus: "classified",
      accountingStatus: "posted",
      reconciliationStatus: "pending",
      isTransfer: false,
      hasSplits: false,
      journalEntryId: "je_pay_bank",
      ignoreReason: null,
      notes: null,
      createdAt: ts,
      updatedAt: ts,
    });
    store.set(`entities/${E}/financial_transactions/ftx_direct_600`, {
      entityId: E,
      ownerId: U,
      bankTransactionId: null,
      bankAccountId: "bank_1",
      txnDate: "2026-12-19",
      competenceDate: "2026-12-19",
      description: "Pagamento: TESTE MEL RETESTE",
      amountCents: -60000,
      amount: -600,
      currency: "BRL",
      classificationStatus: "classified",
      accountingStatus: "posted",
      reconciliationStatus: "pending",
      isTransfer: false,
      hasSplits: false,
      journalEntryId: "je_pay_direct",
      ignoreReason: null,
      notes: "Baixa direta do título TESTE MEL RETESTE",
      createdAt: ts,
      updatedAt: ts,
    });
    for (const [id, date, total] of [
      ["je_prov_mel", "2026-12-18", 1234.56],
      ["je_pay_bank", "2026-12-18", 634.56],
      ["je_pay_direct", "2026-12-19", 600],
    ] as const) {
      store.set(`entities/${E}/journal_entries/${id}`, {
        entityId: E,
        ownerId: U,
        entryDate: date,
        description: id,
        origin: "financial",
        status: "posted",
        totalDebit: total,
        totalCredit: total,
        reversalOf: null,
        reversedBy: null,
        financialTransactionId: null,
        createdAt: ts,
        updatedAt: ts,
      });
    }

    const cachedLines: JournalEntryLineRecord[] = [
      {
        id: "l_p1",
        entity_id: E,
        entry_id: "je_prov_mel",
        line_no: 1,
        account_id: "acc_exp",
        debit: 1234.56,
        credit: 0,
        memo: "Provisão",
        contact_id: null,
        currency: "BRL",
        created_at: "",
        updated_at: "",
      },
      {
        id: "l_p2",
        entity_id: E,
        entry_id: "je_prov_mel",
        line_no: 2,
        account_id: "acc_clear",
        debit: 0,
        credit: 1234.56,
        memo: "Provisão",
        contact_id: null,
        currency: "BRL",
        created_at: "",
        updated_at: "",
      },
      {
        id: "l_b1",
        entity_id: E,
        entry_id: "je_pay_bank",
        line_no: 1,
        account_id: "acc_clear",
        debit: 634.56,
        credit: 0,
        memo: "Baixa extrato",
        contact_id: null,
        currency: "BRL",
        created_at: "",
        updated_at: "",
      },
      {
        id: "l_b2",
        entity_id: E,
        entry_id: "je_pay_bank",
        line_no: 2,
        account_id: "acc_bank",
        debit: 0,
        credit: 634.56,
        memo: "Baixa extrato",
        contact_id: null,
        currency: "BRL",
        created_at: "",
        updated_at: "",
      },
      {
        id: "l_d1",
        entity_id: E,
        entry_id: "je_pay_direct",
        line_no: 1,
        account_id: "acc_clear",
        debit: 600,
        credit: 0,
        memo: "Baixa direta",
        contact_id: null,
        currency: "BRL",
        created_at: "",
        updated_at: "",
      },
      {
        id: "l_d2",
        entity_id: E,
        entry_id: "je_pay_direct",
        line_no: 2,
        account_id: "acc_bank",
        debit: 0,
        credit: 600,
        memo: "Baixa direta",
        contact_id: null,
        currency: "BRL",
        created_at: "",
        updated_at: "",
      },
    ];

    for (const l of cachedLines) {
      store.set(`entities/${E}/journal_entry_lines/${l.id}`, {
        entityId: E,
        ownerId: U,
        entryId: l.entry_id,
        lineNo: l.line_no,
        accountId: l.account_id,
        debit: l.debit,
        credit: l.credit,
        currency: l.currency,
      });
    }

    const ftxBank = makeFtx({
      id: "ft_bank_63456",
      bank_transaction_id: "btx_63456",
      amount: -634.56,
      journal_entry_id: "je_pay_bank",
      notes: null,
    });
    const ftxDirect = makeFtx({
      id: "ftx_direct_600",
      bank_transaction_id: null,
      amount: -600,
      journal_entry_id: "je_pay_direct",
      notes: "Baixa direta do título TESTE MEL RETESTE",
    });

    const res = await cancelTitle({
      entityId: E,
      ownerId: U,
      title,
      allControls: [title, payBank, payDirect],
      financialById: new Map([
        [ftxBank.id, ftxBank],
        [ftxDirect.id, ftxDirect],
      ]),
      cachedLines,
    });

    expect(res.deletedProvisionEntryId).toBe("je_prov_mel");
    expect(res.deletedPaymentEntryIds).toEqual(["je_pay_bank", "je_pay_direct"]);
    expect(res.returnedMovements).toBe(1);
    expect(res.deletedDirectMovements).toBe(1);

    // Validate financial_transactions writes against firestore.rules:
    // 1) Bank movement updated to pending (allowed keys)
    const ftxUpdates = writeLog.filter(
      (w) => w.op === "update" && w.path.includes("/financial_transactions/"),
    );
    expect(ftxUpdates).toHaveLength(1);
    expect(ftxUpdates[0]!.path).toContain("ft_bank_63456");
    const allowedPostedKeys = new Set([
      "classificationStatus",
      "accountingStatus",
      "isTransfer",
      "transferPairTxnId",
      "journalEntryId",
      "updatedAt",
    ]);
    for (const k of Object.keys(ftxUpdates[0]!.patch ?? {})) {
      expect(allowedPostedKeys.has(k)).toBe(true);
    }

    // 2) Direct settlement movement deleted atomically with paid_ftx_direct_600 marked cancelled: "1"
    const ftxDeletes = writeLog.filter(
      (w) => w.op === "delete" && w.path.includes("/financial_transactions/"),
    );
    expect(ftxDeletes).toHaveLength(1);
    expect(ftxDeletes[0]!.path).toContain("ftx_direct_600");
    expect(ftxDeletes[0]!.prev?.["bankTransactionId"]).toBeNull();
    expect(
      (store.get(`entities/${E}/controls/paid_ftx_direct_600`) as { data: Record<string, string> })
        .data["cancelled"],
    ).toBe("1");

    // Bank movement returned to pending & preserved; direct movement deleted
    const savedBankFtx = store.get(`entities/${E}/financial_transactions/ft_bank_63456`)!;
    expect(savedBankFtx["classificationStatus"]).toBe("pending");
    expect(savedBankFtx["accountingStatus"]).toBe("pending");
    expect(savedBankFtx["journalEntryId"]).toBeNull();
    expect(store.get(`entities/${E}/financial_transactions/ftx_direct_600`)).toBeUndefined();

    // Title stays cancelled with zeroed paid and cleared entry pointers
    const savedTitle = store.get(`entities/${E}/controls/title_mel`) as {
      data: Record<string, string>;
    };
    expect(savedTitle.data["cancel"]).toBe("1");
    expect(savedTitle.data["paid"]).toBe("0");
    expect(savedTitle.data["hadPayment"]).toBe("1");
    expect(savedTitle.data["provisionEntryId"]).toBe("");
    expect(savedTitle.data["lastEntryId"]).toBe("");

    // ALL 3 journal entries and ALL 6 journal entry lines permanently deleted — ZERO reversals created
    const remainingEntries = [...store.keys()].filter((k) =>
      k.startsWith(`entities/${E}/journal_entries/`),
    );
    const remainingLines = [...store.keys()].filter((k) =>
      k.startsWith(`entities/${E}/journal_entry_lines/`),
    );
    expect(remainingEntries).toHaveLength(0);
    expect(remainingLines).toHaveLength(0);
  });
});
