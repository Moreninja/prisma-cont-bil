import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Workbench } from "@/components/workbench/workbench";
import { iso } from "@/lib/books";
import { deleteTitle, linkMovementToTitles } from "@/integrations/firebase/titles";
import type { Control } from "@/integrations/firebase/controls";
import type { AccountRecord, BankAccountRecord } from "@/integrations/firebase/db";
import type { FinancialTransactionRecord } from "@/integrations/firebase/accounting-db";

const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastInfo = vi.fn();

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    info: (...args: unknown[]) => toastInfo(...args),
  },
}));

let mockCanEdit = true;
vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "user1", email: "teste@example.com" },
    entity: { id: "ent1", name: "Entidade Teste", functionalCurrency: "BRL", role: "owner" },
    canEdit: mockCanEdit,
  }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: "user1" }, authReady: true }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to?: string }) => (
    <a href={to}>{children}</a>
  ),
  useSearch: () => ({}),
}));

type DocStore = Map<string, Record<string, unknown>>;
const store: DocStore = new Map();

function makeSnap(path: string) {
  const data = store.get(path);
  return {
    id: path.split("/").at(-1) ?? "",
    exists: () => data !== undefined,
    data: () => (data ? { ...data } : undefined),
    get: (field: string) => {
      if (!data) return undefined;
      return field.split(".").reduce<unknown>((acc, key) => {
        if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
        return undefined;
      }, data);
    },
  };
}

vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join("/") }),
  collection: (_db: unknown, ...segments: string[]) => ({ path: segments.join("/") }),
  query: (
    q: { path?: string; filters?: Array<{ field: string; value: unknown }> },
    ...args: unknown[]
  ) => {
    const filters = [...(q.filters ?? [])];
    for (const a of args) {
      if (a && typeof a === "object" && "__where" in a) {
        filters.push(a as unknown as { field: string; value: unknown });
      }
    }
    return { path: q.path ?? "", filters };
  },
  where: (field: string, _op: string, value: unknown) => ({ __where: true, field, value }),
  orderBy: () => ({}),
  documentId: () => "__name__",
  startAfter: () => ({}),
  limit: () => ({}),
  serverTimestamp: () => ({ toDate: () => new Date("2026-12-19T12:00:00.000Z") }),
  getDoc: async (ref: { path: string }) => makeSnap(ref.path),
  getDocs: async (q: { path: string; filters?: Array<{ field: string; value: unknown }> }) => {
    const prefix = `${q.path}/`;
    const docs = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(prefix)) continue;
      if (path.slice(prefix.length).includes("/")) continue;
      const matches = (q.filters ?? []).every((f) => data[f.field] === f.value);
      if (matches) docs.push(makeSnap(path));
    }
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
  runTransaction: async (
    _db: unknown,
    fn: (t: {
      get: (ref: { path: string }) => Promise<ReturnType<typeof makeSnap>>;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
      update: (ref: { path: string }, patch: Record<string, unknown>) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<unknown>,
  ) => {
    const writes: Array<() => void> = [];
    const tx = {
      get: async (ref: { path: string }) => makeSnap(ref.path),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        writes.push(() => {
          store.set(ref.path, {
            ...data,
            updatedAt: { toDate: () => new Date("2026-12-19T12:00:01.000Z") },
          });
        });
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        writes.push(() => {
          const prev = store.get(ref.path) ?? {};
          store.set(ref.path, {
            ...prev,
            ...patch,
            updatedAt: { toDate: () => new Date("2026-12-19T12:00:01.000Z") },
          });
        });
      },
      delete: (ref: { path: string }) => {
        writes.push(() => {
          store.delete(ref.path);
        });
      },
    };
    const res = await fn(tx);
    for (const w of writes) w();
    return res;
  },
}));

vi.mock("@/lib/firebase", () => ({
  db: {},
  auth: { currentUser: { uid: "user1" } },
  OperationType: { LIST: "list", GET: "get", WRITE: "write", CREATE: "create", UPDATE: "update" },
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

vi.mock("@/integrations/firebase/controls", async () => {
  const actual = await vi.importActual<typeof import("@/integrations/firebase/controls")>(
    "@/integrations/firebase/controls",
  );
  return {
    ...actual,
    controls: async (entity: string) => {
      const prefix = `entities/${entity}/controls/`;
      const out = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(prefix)) continue;
        const id = path.slice(prefix.length);
        const ts = data["updatedAt"] as { toDate?: () => Date } | undefined;
        out.push({
          ...data,
          id,
          updated: ts?.toDate?.().toISOString() ?? "",
        });
      }
      return out;
    },
  };
});

let mockAccounts: AccountRecord[] = [];
const mockBanks: BankAccountRecord[] = [
  {
    id: "bank1",
    entity_id: "ent1",
    institution_name: "Inter",
    name: "Inter PJ",
    bank_code: null,
    branch: null,
    account_number: null,
    account_type: "checking",
    currency: "BRL",
    ledger_account_id: "acc_bank",
    opening_balance: 5000,
    opening_balance_date: "2026-01-01",
    is_active: true,
    color: null,
    icon: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

vi.mock("@/integrations/firebase/db", () => ({
  listChartAccounts: async () => [...mockAccounts],
  createChartAccount: async (
    entityId: string,
    _ownerId: string,
    input: {
      code: string;
      description: string;
      account_type: "synthetic" | "analytic";
      nature: number;
      currency: string | null;
      parent_id: string | null;
      is_active: boolean;
    },
  ) => {
    const id = `acc_created_${mockAccounts.length + 1}`;
    mockAccounts.push({
      id,
      entity_id: entityId,
      code: input.code,
      short_code: null,
      description: input.description,
      account_type: input.account_type,
      parent_id: input.parent_id,
      level: input.code.split(".").length,
      nature: input.nature,
      currency: input.currency,
      is_active: input.is_active,
      allow_classification: input.account_type === "analytic",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    return id;
  },
  listBankAccounts: async () => mockBanks,
  listCategories: async () => [
    {
      id: "cat_exp",
      entity_id: "ent1",
      name: "Despesa Teste",
      ledger_account_id: "acc_exp",
      is_active: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "cat_rev",
      entity_id: "ent1",
      name: "Receita de Serviços",
      ledger_account_id: "acc_rev",
      is_active: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
  ],
  listContacts: async () => [],
  listBankTransactions: async () => [],
  listImportBatches: async () => [],
}));

vi.mock("@/integrations/firebase/accounting-db", () => ({
  listFinancialTransactions: async (entityId: string) => {
    const prefix = `entities/${entityId}/financial_transactions/`;
    const list: FinancialTransactionRecord[] = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(prefix)) continue;
      const id = path.slice(prefix.length);
      list.push({
        id,
        entity_id: entityId,
        bank_transaction_id: (data["bankTransactionId"] as string | null) ?? null,
        bank_account_id: String(data["bankAccountId"] ?? "bank1"),
        txn_date: String(data["txnDate"] ?? iso()),
        competence_date: String(data["competenceDate"] ?? iso()),
        description: String(data["description"] ?? ""),
        contact_id: (data["contactId"] as string | null) ?? null,
        category_id: (data["categoryId"] as string | null) ?? null,
        reference: (data["reference"] as string | null) ?? null,
        amount: Number(data["amount"] ?? 0),
        currency: String(data["currency"] ?? "BRL"),
        classification_status:
          (data["classificationStatus"] as FinancialTransactionRecord["classification_status"]) ??
          "classified",
        accounting_status:
          (data["accountingStatus"] as FinancialTransactionRecord["accounting_status"]) ??
          "pending",
        reconciliation_status: "pending",
        is_transfer: Boolean(data["isTransfer"]),
        transfer_pair_txn_id: null,
        journal_entry_id: (data["journalEntryId"] as string | null) ?? null,
        has_splits: false,
        ignore_reason: null,
        notes: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
    }
    return list;
  },
  listFinancialSplits: async () => [],
  listJournalEntries: async (entityId: string) => {
    const prefix = `entities/${entityId}/journal_entries/`;
    const list = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(prefix)) continue;
      list.push({
        id: path.slice(prefix.length),
        entity_id: entityId,
        entry_date: String(data["entryDate"] ?? iso()),
        description: String(data["description"] ?? ""),
        origin: String(data["origin"] ?? "financial"),
        status: String(data["status"] ?? "posted"),
        total_debit: Number(data["totalDebit"] ?? 0),
        total_credit: Number(data["totalCredit"] ?? 0),
        idempotency_key: null,
        reversal_of: (data["reversalOf"] as string | null) ?? null,
        reversed_by: (data["reversedBy"] as string | null) ?? null,
        financial_transaction_id: (data["financialTransactionId"] as string | null) ?? null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
    }
    return list;
  },
  listJournalEntryLines: async (entityId: string) => {
    const prefix = `entities/${entityId}/journal_entry_lines/`;
    const list = [];
    for (const [path, data] of store.entries()) {
      if (!path.startsWith(prefix)) continue;
      list.push({
        id: path.slice(prefix.length),
        entity_id: entityId,
        entry_id: String(data["entryId"] ?? ""),
        line_no: Number(data["lineNo"] ?? 1),
        account_id: String(data["accountId"] ?? ""),
        debit: Number(data["debit"] ?? 0),
        credit: Number(data["credit"] ?? 0),
        memo: (data["memo"] as string | null) ?? null,
        contact_id: (data["contactId"] as string | null) ?? null,
        currency: String(data["currency"] ?? "BRL"),
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
    }
    return list;
  },
}));

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function resetAccounts() {
  mockAccounts = [
    {
      id: "acc_bank",
      entity_id: "ent1",
      code: "1.01.01",
      short_code: null,
      description: "Banco Inter",
      account_type: "analytic",
      parent_id: null,
      level: 3,
      nature: 1,
      currency: "BRL",
      is_active: true,
      allow_classification: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "acc_passivo_root",
      entity_id: "ent1",
      code: "2.01",
      short_code: null,
      description: "Passivo Circulante",
      account_type: "synthetic",
      parent_id: null,
      level: 2,
      nature: 2,
      currency: null,
      is_active: true,
      allow_classification: false,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "acc_exp",
      entity_id: "ent1",
      code: "4.02.01",
      short_code: null,
      description: "Despesas Gerais",
      account_type: "analytic",
      parent_id: null,
      level: 3,
      nature: 4,
      currency: "BRL",
      is_active: true,
      allow_classification: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "acc_rev",
      entity_id: "ent1",
      code: "4.01.01",
      short_code: null,
      description: "Receita de Serviços",
      account_type: "analytic",
      parent_id: null,
      level: 3,
      nature: 4,
      currency: "BRL",
      is_active: true,
      allow_classification: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
  ];
}

describe("Etapas 1 e 2 — Feedback honesto e títulos contabilizados", () => {
  const today = iso();

  beforeEach(() => {
    cleanup();
    toastSuccess.mockReset();
    toastError.mockReset();
    toastInfo.mockReset();
    mockCanEdit = true;
    resetAccounts();
    store.clear();
    store.set("entities/ent1/controls/title_mel", {
      entityId: "ent1",
      ownerId: "user1",
      kind: "title",
      name: "TESTE MEL",
      date: today,
      amount: -123456,
      data: {
        original: "123456",
        competence: today,
        category: "cat_exp",
      },
      updatedAt: { toDate: () => new Date("2026-12-19T10:00:00.000Z") },
    });
    store.set("entities/ent1/financial_transactions/ftx_1", {
      entityId: "ent1",
      ownerId: "user1",
      bankAccountId: "bank1",
      txnDate: today,
      competenceDate: today,
      description: "Pagamento parcial MEL",
      categoryId: "cat_exp",
      amount: -634.56,
      currency: "BRL",
      isTransfer: false,
      classificationStatus: "classified",
      accountingStatus: "pending",
      updatedAt: { toDate: () => new Date("2026-12-19T10:00:00.000Z") },
    });
  });

  it("não renderiza mais as 7 telas removidas no Workbench (pagar, receber, fluxo, orcamento, diario, razao, contatos)", async () => {
    const client = makeClient();
    for (const removedPage of [
      "pagar",
      "receber",
      "fluxo",
      "orcamento",
      "diario",
      "razao",
      "contatos",
    ]) {
      const { unmount } = render(
        <QueryClientProvider client={client}>
          <Workbench page={removedPage} title={removedPage} />
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          new RegExp(`Tela não reconhecida \\(${removedPage}\\)`),
        ),
      );
      unmount();
    }
  });

  it("bloqueia vínculo de movimentação já contabilizada a título provisionado", async () => {
    const accountsById = new Map(mockAccounts.map((a) => [a.id, a]));
    const provisionedTitle: Control = {
      id: "title_prov",
      kind: "title",
      name: "Serviço Contábil",
      date: today,
      amount: -50000,
      data: {
        original: "50000",
        competence: today,
        provisionEntryId: "je_prov_1",
        clearingAccountId: "acc_exp",
      },
      updated: "2026-12-19T10:00:00.000Z",
    };
    const postedMovement: FinancialTransactionRecord = {
      id: "ftx_posted",
      entity_id: "ent1",
      bank_transaction_id: null,
      bank_account_id: "bank1",
      txn_date: today,
      competence_date: today,
      description: "Pago já contabilizado",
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
      journal_entry_id: "je_other",
      has_splits: false,
      ignore_reason: null,
      notes: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };

    await expect(
      linkMovementToTitles({
        entityId: "ent1",
        ownerId: "user1",
        currency: "BRL",
        rows: [provisionedTitle],
        movement: postedMovement,
        banks: mockBanks,
        accountsById,
      }),
    ).rejects.toThrow(/já foi contabilizada de forma independente/i);
  });

  it("excluir título sem baixa remove o título e exclui definitivamente a provisão e suas partidas sem criar estorno", async () => {
    store.set("entities/ent1/controls/title_unpaid", {
      entityId: "ent1",
      ownerId: "user1",
      kind: "title",
      name: "Título Para Excluir",
      date: today,
      amount: -30000,
      data: {
        original: "30000",
        competence: today,
        provisionEntryId: "je_del_1",
        clearingAccountId: "acc_exp",
      },
      updatedAt: { toDate: () => new Date("2026-12-19T10:00:00.000Z") },
    });
    store.set("entities/ent1/journal_entries/je_del_1", {
      entityId: "ent1",
      ownerId: "user1",
      entryDate: today,
      description: "Provisão: Título Para Excluir",
      origin: "financial",
      status: "posted",
      totalDebit: 300,
      totalCredit: 300,
    });
    store.set("entities/ent1/journal_entry_lines/je_del_1_l1", {
      entityId: "ent1",
      ownerId: "user1",
      entryId: "je_del_1",
      lineNo: 1,
      accountId: "acc_exp",
      debitCents: 30000,
      debit: 300,
      creditCents: 0,
      credit: 0,
      currency: "BRL",
    });
    store.set("entities/ent1/journal_entry_lines/je_del_1_l2", {
      entityId: "ent1",
      ownerId: "user1",
      entryId: "je_del_1",
      lineNo: 2,
      accountId: "acc_bank",
      debitCents: 0,
      debit: 0,
      creditCents: 30000,
      credit: 300,
      currency: "BRL",
    });

    const unpaidControl: Control = {
      id: "title_unpaid",
      kind: "title",
      name: "Título Para Excluir",
      date: today,
      amount: -30000,
      data: {
        original: "30000",
        competence: today,
        provisionEntryId: "je_del_1",
        clearingAccountId: "acc_exp",
      },
      updated: "2026-12-19T10:00:00.000Z",
    };

    const res = await deleteTitle({
      entityId: "ent1",
      ownerId: "user1",
      title: unpaidControl,
    });
    expect(res.deletedProvisionEntryId).toBe("je_del_1");
    expect(store.get("entities/ent1/controls/title_unpaid")).toBeUndefined();
    expect(store.get("entities/ent1/journal_entries/je_del_1")).toBeUndefined();
    expect(store.get("entities/ent1/journal_entry_lines/je_del_1_l1")).toBeUndefined();
    expect(store.get("entities/ent1/journal_entry_lines/je_del_1_l2")).toBeUndefined();
    const remainingEntries = [...store.entries()].filter(([k]) =>
      k.startsWith("entities/ent1/journal_entries/"),
    );
    expect(remainingEntries).toHaveLength(0);
  });
});
