import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

// ---- In-memory fake Firestore backend (100% isolated, ZERO real Firestore traffic) ----
const fakeStore = vi.hoisted(() => {
  const docs = new Map<string, Record<string, unknown>>();
  let failNextTransactionError: Error | null = null;
  let failControlsInQueryWithIndexError = false;
  let getDocsCalls = 0;
  let getDocCalls = 0;

  const makeTs = (isoOrMs: string | number) => {
    const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
    return {
      toDate: () => new Date(ms),
      toMillis: () => ms,
    };
  };

  const getNestedField = (obj: Record<string, unknown>, field: string): unknown => {
    if (field in obj) return obj[field];
    if (field.includes(".")) {
      const parts = field.split(".");
      let cur: unknown = obj;
      for (const p of parts) {
        if (cur && typeof cur === "object" && p in (cur as Record<string, unknown>)) {
          cur = (cur as Record<string, unknown>)[p];
        } else {
          return undefined;
        }
      }
      return cur;
    }
    return undefined;
  };

  const makeDocSnap = (path: string) => {
    const id = path.split("/").pop() ?? "";
    const raw = docs.get(path);
    return {
      id,
      ref: { path, id },
      exists: () => raw !== undefined,
      data: () => (raw ? { ...raw } : undefined),
      get: (field: string) => (raw ? getNestedField(raw, field) : undefined),
    };
  };

  const resolveValue = (val: unknown, nowMs: number): unknown => {
    if (val && typeof val === "object" && (val as { __serverTs?: boolean }).__serverTs) {
      return makeTs(nowMs);
    }
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = resolveValue(v, nowMs);
      }
      return out;
    }
    return val;
  };

  return {
    docs,
    makeTs,
    makeDocSnap,
    resolveValue,
    reset() {
      docs.clear();
      failNextTransactionError = null;
      failControlsInQueryWithIndexError = false;
      getDocsCalls = 0;
      getDocCalls = 0;
    },
    setFailNextTransaction(err: Error | null) {
      failNextTransactionError = err;
    },
    consumeFailNextTransaction() {
      const err = failNextTransactionError;
      failNextTransactionError = null;
      return err;
    },
    setFailControlsInQueryWithIndexError(v: boolean) {
      failControlsInQueryWithIndexError = v;
    },
    shouldFailControlsInQuery() {
      return failControlsInQueryWithIndexError;
    },
    incGetDocs() {
      getDocsCalls += 1;
    },
    incGetDoc() {
      getDocCalls += 1;
    },
    getReadCounts() {
      return { getDocCalls, getDocsCalls };
    },
    resetReadCounts() {
      getDocCalls = 0;
      getDocsCalls = 0;
    },
  };
});

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: toastSpies,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string }) => (
    <a href={to ?? "#"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "u_test", email: "teste@prisma.local" },
    authReady: true,
    loading: false,
    signInWithGoogle: vi.fn(),
    signOut: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "u_test", email: "teste@prisma.local" },
    entity: {
      id: "e_test",
      name: "Empresa Teste",
      functionalCurrency: "BRL",
      role: "owner",
    },
    entities: [
      {
        id: "e_test",
        name: "Empresa Teste",
        functionalCurrency: "BRL",
        role: "owner",
      },
    ],
    canEdit: true,
    loading: false,
    setActiveEntity: vi.fn(),
    createEntity: vi.fn(),
  }),
}));

vi.mock("@/lib/firebase", () => ({
  db: { __fakeDb: true },
  auth: { currentUser: { uid: "u_test" } },
}));

vi.mock("firebase/firestore", () => {
  type Constraint =
    | { type: "where"; field: string; op: string; value: unknown }
    | { type: "orderBy"; field: string; dir?: string }
    | { type: "limit"; n: number }
    | { type: "startAfter"; cursor: unknown };

  const collection = (_db: unknown, ...segments: string[]) => ({
    path: segments.join("/"),
    constraints: [] as Constraint[],
  });
  const doc = (_db: unknown, ...segments: string[]) => ({
    path: segments.join("/"),
    id: segments[segments.length - 1] ?? "",
  });
  const where = (field: string, op: string, value: unknown): Constraint => ({
    type: "where",
    field,
    op,
    value,
  });
  const orderBy = (field: string, dir?: string): Constraint => ({
    type: "orderBy",
    field,
    ...(dir ? { dir } : {}),
  });
  const limit = (n: number): Constraint => ({ type: "limit", n });
  const startAfter = (cursor: unknown): Constraint => ({ type: "startAfter", cursor });
  const documentId = () => "__name__";
  const serverTimestamp = () => ({ __serverTs: true });
  const Timestamp = {
    fromMillis: (ms: number) => ({ toMillis: () => ms, toDate: () => new Date(ms) }),
  };

  const query = (base: { path: string; constraints?: Constraint[] }, ...more: Constraint[]) => ({
    path: base.path,
    constraints: [...(base.constraints ?? []), ...more],
  });

  const getDoc = async (ref: { path: string }) => {
    fakeStore.incGetDoc();
    return fakeStore.makeDocSnap(ref.path);
  };

  const getDocs = async (q: { path: string; constraints?: Constraint[] }) => {
    fakeStore.incGetDocs();
    const constraints = q.constraints ?? [];
    const hasInFilter = constraints.some((c) => c.type === "where" && c.op === "in");
    if (q.path.endsWith("/controls") && hasInFilter && fakeStore.shouldFailControlsInQuery()) {
      const err = new Error("The query requires an index.") as Error & { code?: string };
      err.code = "failed-precondition";
      throw err;
    }

    const prefix = `${q.path}/`;
    const matched: ReturnType<typeof fakeStore.makeDocSnap>[] = [];

    for (const [docPath, data] of fakeStore.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const rest = docPath.slice(prefix.length);
      if (rest.includes("/")) continue;

      let passes = true;
      for (const c of constraints) {
        if (c.type !== "where") continue;
        const val = data[c.field];
        const cmpVal =
          val && typeof val === "object" && "toMillis" in (val as Record<string, unknown>)
            ? (val as { toMillis: () => number }).toMillis()
            : val;
        const rhs =
          c.value &&
          typeof c.value === "object" &&
          "toMillis" in (c.value as Record<string, unknown>)
            ? (c.value as { toMillis: () => number }).toMillis()
            : c.value;

        if (c.op === "==" && cmpVal !== rhs) passes = false;
        if (c.op === ">=" && !(Number(cmpVal) >= Number(rhs))) passes = false;
        if (c.op === "<=" && !(Number(cmpVal) <= Number(rhs))) passes = false;
        if (c.op === "in" && Array.isArray(rhs) && !rhs.includes(cmpVal)) passes = false;
        if (!passes) break;
      }
      if (passes) {
        matched.push(fakeStore.makeDocSnap(docPath));
      }
    }

    matched.sort((a, b) => a.id.localeCompare(b.id));
    return {
      docs: matched,
      size: matched.length,
      empty: matched.length === 0,
    };
  };

  const runTransaction = async (
    _db: unknown,
    fn: (tx: {
      get: (ref: { path: string }) => Promise<ReturnType<typeof fakeStore.makeDocSnap>>;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
      update: (ref: { path: string }, patch: Record<string, unknown>) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<unknown>,
  ) => {
    const forcedErr = fakeStore.consumeFailNextTransaction();
    if (forcedErr) {
      throw forcedErr;
    }

    const stagedWrites: Array<() => void> = [];
    const nowMs = Date.now();
    const tx = {
      get: async (ref: { path: string }) => fakeStore.makeDocSnap(ref.path),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        stagedWrites.push(() => {
          fakeStore.docs.set(
            ref.path,
            fakeStore.resolveValue(data, nowMs) as Record<string, unknown>,
          );
        });
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        stagedWrites.push(() => {
          const prev = fakeStore.docs.get(ref.path);
          if (!prev) throw new Error(`Document not found: ${ref.path}`);
          fakeStore.docs.set(ref.path, {
            ...prev,
            ...(fakeStore.resolveValue(patch, nowMs) as Record<string, unknown>),
          });
        });
      },
      delete: (ref: { path: string }) => {
        stagedWrites.push(() => {
          fakeStore.docs.delete(ref.path);
        });
      },
    };

    const result = await fn(tx);
    // Commit atomically only if fn() did not throw
    for (const apply of stagedWrites) apply();
    return result;
  };

  const writeBatch = () => {
    const ops: Array<() => void> = [];
    const nowMs = Date.now();
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() =>
          fakeStore.docs.set(
            ref.path,
            fakeStore.resolveValue(data, nowMs) as Record<string, unknown>,
          ),
        );
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        ops.push(() => {
          const prev = fakeStore.docs.get(ref.path) ?? {};
          fakeStore.docs.set(ref.path, {
            ...prev,
            ...(fakeStore.resolveValue(patch, nowMs) as Record<string, unknown>),
          });
        });
      },
      delete: (ref: { path: string }) => {
        ops.push(() => fakeStore.docs.delete(ref.path));
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  };

  return {
    collection,
    doc,
    where,
    orderBy,
    limit,
    startAfter,
    documentId,
    query,
    getDoc,
    getDocs,
    runTransaction,
    writeBatch,
    serverTimestamp,
    Timestamp,
  };
});

import { setOnlineOverrideForTests } from "@/lib/connectivity";
import {
  DELTA_CURSOR_SAFETY_WINDOW_MS,
  MIRROR_COLLECTIONS,
  MIRROR_SCHEMA_VERSION,
  OPERATIONAL_CONTROL_KINDS,
  SYNC_DEL_KIND,
  SYNC_META_ID,
  SYNC_META_KIND,
  areMirrorRecordsEqual,
  encodeSyncDeletionPayloads,
  makeScopeKey,
  readMirrorCollection,
  readSyncState,
  replaceMirrorCollection,
  resetMirrorForTests,
  writeSyncState,
} from "@/lib/local-mirror";
import { resetMissingIndexCacheForTests } from "@/integrations/firebase/query-utils";
import { listControlsByKinds, type Control } from "@/integrations/firebase/controls";
import { runManualReconciliation } from "@/integrations/firebase/manual-reconciliation";
import {
  ensureEntityMirrorSynced,
  resetInFlightSyncsForTests,
} from "@/integrations/firebase/sync-engine";
import { LocalSyncProvider, useLocalSync } from "@/hooks/use-local-sync";
import { PeriodProvider } from "@/hooks/use-period";
import { useBooks } from "@/components/workbench/model";
import { Reconciliation } from "@/components/workbench/reconciliation";
import type {
  AccountRecord,
  BankAccountRecord,
  BankTransactionRecord,
  CategoryRecord,
  ImportBatchRecord,
} from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

const UID = "u_test";
const ENTITY_ID = "e_test";
const BASE_MS = Date.parse("2026-04-10T12:00:00.000Z");
const BASE_ISO = new Date(BASE_MS).toISOString();

function seedScenario(options: { preReconciled?: boolean; classified?: boolean } = {}) {
  const { preReconciled = false, classified = true } = options;

  const accountBank: AccountRecord = {
    id: "acc_bank",
    entity_id: ENTITY_ID,
    code: "1.1.01",
    short_code: null,
    description: "Banco Cora",
    account_type: "analytic",
    level: 3,
    nature: 1,
    parent_id: null,
    currency: "BRL",
    is_active: true,
    allow_classification: true,
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const accountExpense: AccountRecord = {
    id: "acc_exp",
    entity_id: ENTITY_ID,
    code: "4.1.01",
    short_code: null,
    description: "Serviços de Internet",
    account_type: "analytic",
    level: 3,
    nature: 4,
    parent_id: null,
    currency: "BRL",
    is_active: true,
    allow_classification: true,
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const bankAcc: BankAccountRecord = {
    id: "ba_1",
    entity_id: ENTITY_ID,
    name: "Conta Cora",
    institution_name: "Cora",
    bank_code: "403",
    branch: "0001",
    account_number: "0001-9",
    account_type: "checking",
    currency: "BRL",
    ledger_account_id: "acc_bank",
    opening_balance: 0,
    opening_balance_date: "2026-01-01",
    is_active: true,
    color: "#000000",
    icon: "landmark",
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const category: CategoryRecord = {
    id: "cat_net",
    entity_id: ENTITY_ID,
    name: "Internet",
    ledger_account_id: "acc_exp",
    is_active: true,
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const batch: ImportBatchRecord = {
    id: "imp_1",
    entity_id: ENTITY_ID,
    bank_account_id: "ba_1",
    file_name: "extrato-abril.csv",
    file_sha256: "sha_1",
    format: "csv",
    parser_name: "cora_csv",
    detected_institution: "Cora",
    period_start: "2026-04-01",
    period_end: "2026-04-30",
    opening_balance: 0,
    closing_balance: -150,
    computed_closing_balance: -150,
    balance_diff: 0,
    currency: "BRL",
    total_rows: 1,
    imported_count: 1,
    duplicate_count: 0,
    ignored_count: 0,
    status: "confirmed",
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const bankTxn: BankTransactionRecord = {
    id: "bt_1",
    entity_id: ENTITY_ID,
    bank_account_id: "ba_1",
    batch_id: "imp_1",
    txn_date: "2026-04-10",
    sequence: 1,
    original_description: "PIX INTERNET FIBRA",
    original_history: "PIX INTERNET FIBRA",
    complement: null,
    external_id: null,
    amount: -150,
    direction: "out",
    bank_balance: -150,
    currency: "BRL",
    source_ref: null,
    dedupe_hash: "hash_bt_1",
    processing_status: "imported",
    notes: null,
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const finTxn: FinancialTransactionRecord = {
    id: "ft_bt_1",
    entity_id: ENTITY_ID,
    bank_transaction_id: "bt_1",
    bank_account_id: "ba_1",
    txn_date: "2026-04-10",
    competence_date: "2026-04-10",
    description: "PIX INTERNET FIBRA",
    contact_id: null,
    category_id: classified ? "cat_net" : null,
    reference: null,
    amount: -150,
    currency: "BRL",
    classification_status: classified ? "classified" : "pending",
    accounting_status: classified ? "posted" : "pending",
    reconciliation_status: preReconciled ? "reconciled" : "pending",
    is_transfer: false,
    transfer_pair_txn_id: null,
    journal_entry_id: classified ? "je_1" : null,
    has_splits: false,
    ignore_reason: null,
    notes: null,
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const entry: JournalEntryRecord = {
    id: "je_1",
    entity_id: ENTITY_ID,
    entry_date: "2026-04-10",
    description: "Internet Fibra Abril",
    origin: "manual",
    status: "posted",
    total_debit: 150,
    total_credit: 150,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: null,
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const bankLine: JournalEntryLineRecord = {
    id: "jl_bank_1",
    entity_id: ENTITY_ID,
    entry_id: "je_1",
    line_no: 1,
    account_id: "acc_bank",
    debit: 0,
    credit: 150,
    memo: "Pagamento internet",
    contact_id: null,
    currency: "BRL",
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };
  const expLine: JournalEntryLineRecord = {
    id: "jl_exp_1",
    entity_id: ENTITY_ID,
    entry_id: "je_1",
    line_no: 2,
    account_id: "acc_exp",
    debit: 150,
    credit: 0,
    memo: "Despesa internet",
    contact_id: null,
    currency: "BRL",
    created_at: BASE_ISO,
    updated_at: BASE_ISO,
  };

  const matchCtrl: Control = {
    id: "match_1",
    kind: "match",
    name: "1.1.01 — Banco Cora",
    date: "2026-04-10",
    amount: -15000,
    data: {
      bank: "bt_1",
      ledger: "jl_bank_1",
      account: "ba_1",
    },
    updated: BASE_ISO,
  };

  const controlsList: Control[] = [
    {
      id: "agg_meta",
      kind: "agg_meta",
      name: "Resumos mensais",
      date: "2026-04-10",
      amount: 1,
      data: { v: "1" },
      updated: BASE_ISO,
    },
  ];
  if (preReconciled) {
    controlsList.push(
      matchCtrl,
      {
        id: "lock_bt_1",
        kind: "lock",
        name: "Vínculo",
        date: "2026-04-10",
        amount: 0,
        data: { match: "match_1" },
        updated: BASE_ISO,
      },
      {
        id: "lock_jl_bank_1",
        kind: "lock",
        name: "Vínculo",
        date: "2026-04-10",
        amount: 0,
        data: { match: "match_1" },
        updated: BASE_ISO,
      },
    );
  }

  // Seed fake Firestore docs
  fakeStore.docs.set(`entities/${ENTITY_ID}/chart_of_accounts/acc_bank`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    code: accountBank.code,
    description: accountBank.description,
    accountType: "analytic",
    nature: "asset",
    parentId: null,
    currency: "BRL",
    isActive: true,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/chart_of_accounts/acc_exp`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    code: accountExpense.code,
    description: accountExpense.description,
    accountType: "analytic",
    nature: "expense",
    parentId: null,
    currency: "BRL",
    isActive: true,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/bank_accounts/ba_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    name: bankAcc.name,
    institutionName: bankAcc.institution_name,
    accountNumber: bankAcc.account_number,
    accountType: "checking",
    currency: "BRL",
    ledgerAccountId: bankAcc.ledger_account_id,
    openingBalance: 0,
    openingBalanceDate: "2026-01-01",
    isActive: true,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/financial_categories/cat_net`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    name: category.name,
    ledgerAccountId: category.ledger_account_id,
    kind: "expense",
    isActive: true,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/import_batches/imp_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    bankAccountId: "ba_1",
    fileName: batch.file_name,
    fileSha256: batch.file_sha256,
    format: "csv",
    parserName: "cora_csv",
    detectedInstitution: "Cora",
    periodStart: "2026-04-01",
    periodEnd: "2026-04-30",
    openingBalance: 0,
    closingBalance: -150,
    computedClosingBalance: -150,
    balanceDiff: 0,
    currency: "BRL",
    totalRows: 1,
    importedCount: 1,
    duplicateCount: 0,
    ignoredCount: 0,
    status: "confirmed",
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/bank_transactions/bt_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    bankAccountId: "ba_1",
    batchId: "imp_1",
    txnDate: "2026-04-10",
    sequence: 1,
    originalDescription: bankTxn.original_description,
    originalHistory: bankTxn.original_history,
    complement: null,
    externalId: null,
    amount: -150,
    direction: "out",
    bankBalance: -150,
    currency: "BRL",
    sourceRef: null,
    dedupeHash: "hash_bt_1",
    processingStatus: "imported",
    notes: null,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    bankTransactionId: "bt_1",
    bankAccountId: "ba_1",
    txnDate: "2026-04-10",
    competenceDate: "2026-04-10",
    description: finTxn.description,
    contactId: null,
    categoryId: classified ? "cat_net" : null,
    reference: null,
    amount: -150,
    currency: "BRL",
    classificationStatus: classified ? "classified" : "pending",
    accountingStatus: classified ? "posted" : "pending",
    reconciliationStatus: preReconciled ? "reconciled" : "pending",
    isTransfer: false,
    transferPairTxnId: null,
    journalEntryId: classified ? "je_1" : null,
    hasSplits: false,
    ignoreReason: null,
    notes: null,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/journal_entries/je_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    entryDate: "2026-04-10",
    description: entry.description,
    origin: "manual",
    status: "posted",
    totalDebit: 150,
    totalCredit: 150,
    idempotencyKey: null,
    reversalOf: null,
    reversedBy: null,
    financialTransactionId: null,
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/journal_entry_lines/jl_bank_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    entryId: "je_1",
    lineNo: 1,
    accountId: "acc_bank",
    debit: 0,
    credit: 150,
    memo: "Pagamento internet",
    contactId: null,
    currency: "BRL",
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/journal_entry_lines/jl_exp_1`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    entryId: "je_1",
    lineNo: 2,
    accountId: "acc_exp",
    debit: 150,
    credit: 0,
    memo: "Despesa internet",
    contactId: null,
    currency: "BRL",
    createdAt: fakeStore.makeTs(BASE_MS),
    updatedAt: fakeStore.makeTs(BASE_MS),
  });
  fakeStore.docs.set(`entities/${ENTITY_ID}/controls/${SYNC_META_ID}`, {
    entityId: ENTITY_ID,
    ownerId: UID,
    kind: SYNC_META_KIND,
    name: "Metadados de sincronização local",
    date: "2026-04-10",
    amount: 1,
    data: { rev: "rev_seed_1", v: "1" },
    updatedAt: fakeStore.makeTs(BASE_MS),
  });

  for (const ctrl of controlsList) {
    fakeStore.docs.set(`entities/${ENTITY_ID}/controls/${ctrl.id}`, {
      entityId: ENTITY_ID,
      ownerId: UID,
      kind: ctrl.kind,
      name: ctrl.name,
      date: ctrl.date,
      amount: ctrl.amount,
      data: ctrl.data,
      updatedAt: fakeStore.makeTs(BASE_MS),
    });
  }

  return {
    accountBank,
    accountExpense,
    bankAcc,
    category,
    batch,
    bankTxn,
    finTxn,
    entry,
    bankLine,
    expLine,
    matchCtrl,
    controlsList,
  };
}

async function seedMirrorFromScenario(s: ReturnType<typeof seedScenario>) {
  await replaceMirrorCollection(UID, ENTITY_ID, "chart_of_accounts", [
    s.accountBank,
    s.accountExpense,
  ]);
  await replaceMirrorCollection(UID, ENTITY_ID, "bank_accounts", [s.bankAcc]);
  await replaceMirrorCollection(UID, ENTITY_ID, "financial_categories", [s.category]);
  await replaceMirrorCollection(UID, ENTITY_ID, "contacts", []);
  await replaceMirrorCollection(UID, ENTITY_ID, "classification_rules", []);
  await replaceMirrorCollection(UID, ENTITY_ID, "import_batches", [s.batch]);
  await replaceMirrorCollection(UID, ENTITY_ID, "bank_transactions", [s.bankTxn]);
  await replaceMirrorCollection(UID, ENTITY_ID, "financial_transactions", [s.finTxn]);
  await replaceMirrorCollection(UID, ENTITY_ID, "financial_splits", []);
  await replaceMirrorCollection(UID, ENTITY_ID, "journal_entries", [s.entry]);
  await replaceMirrorCollection(UID, ENTITY_ID, "journal_entry_lines", [s.bankLine, s.expLine]);
  await replaceMirrorCollection(UID, ENTITY_ID, "controls", s.controlsList);

  await writeSyncState({
    scopeKey: makeScopeKey(UID, ENTITY_ID),
    uid: UID,
    entityId: ENTITY_ID,
    schemaVersion: MIRROR_SCHEMA_VERSION,
    initialized: true,
    initializedAt: BASE_MS,
    lastDeltaAt: BASE_MS,
    metaRev: "rev_seed_1",
    cursors: Object.fromEntries(MIRROR_COLLECTIONS.map((c) => [c, BASE_MS])),
  });
}

function ReconciliationHarness() {
  const x = useBooks("conciliacao");
  return <Reconciliation x={x} />;
}

function SyncButtonHarness() {
  const sync = useLocalSync();
  const x = useBooks("conciliacao");
  const activeMatchCount = x.items.filter((c) => c.kind === "match" && !c.data["undone"]).length;
  return (
    <div>
      <span data-testid="active-matches">{activeMatchCount}</span>
      <button type="button" onClick={() => void sync.syncNow()}>
        Atualizar
      </button>
    </div>
  );
}

describe("Conciliação Bancária + Cópia Local + Botão Atualizar (correção na origem)", () => {
  beforeEach(() => {
    fakeStore.reset();
    resetMirrorForTests();
    resetInFlightSyncsForTests();
    resetMissingIndexCacheForTests();
    setOnlineOverrideForTests(true);
    toastSpies.success.mockReset();
    toastSpies.error.mockReset();
    toastSpies.info.mockReset();
    window.localStorage.clear();
    // Fix active period to April 2026 so our fictional fixtures appear in the Reconciliation period
    window.localStorage.setItem(
      `prisma:period:${ENTITY_ID}`,
      JSON.stringify({ start: "2026-04-01", end: "2026-04-30", preset: "custom" }),
    );
  });

  afterEach(() => {
    cleanup();
    setOnlineOverrideForTests(null);
  });

  it("runManualReconciliation: concilia e desconcilia gravando no Firestore, atualizando a cópia local e avançando sync_meta sem criar estorno", async () => {
    const s = seedScenario({ preReconciled: false });
    await seedMirrorFromScenario(s);

    // 1) Conciliar manualmente
    const reconcileRes = await runManualReconciliation({
      entityId: ENTITY_ID,
      ownerId: UID,
      matchControl: s.matchCtrl,
      undo: false,
      ledgerAccountId: "acc_bank",
      allFinancial: [s.finTxn],
      allLines: [s.bankLine, s.expLine],
    });

    expect(reconcileRes.updatedFinancialIds).toEqual(["ft_bt_1"]);

    // Firestore atualizado
    expect(fakeStore.docs.get(`entities/${ENTITY_ID}/controls/match_1`)?.["data"]).toMatchObject({
      bank: "bt_1",
      ledger: "jl_bank_1",
      account: "ba_1",
    });
    expect(fakeStore.docs.get(`entities/${ENTITY_ID}/controls/lock_bt_1`)?.["data"]).toEqual({
      match: "match_1",
    });
    expect(
      fakeStore.docs.get(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`)?.[
        "reconciliationStatus"
      ],
    ).toBe("reconciled");

    // Cópia local (IndexedDB mirror) atualizada imediatamente no mesmo fluxo
    const mirrorControlsAfterRec = await readMirrorCollection<Control>(UID, ENTITY_ID, "controls");
    expect(mirrorControlsAfterRec.find((c) => c.id === "match_1")?.data["undone"]).toBeUndefined();
    expect(mirrorControlsAfterRec.find((c) => c.id === "lock_bt_1")?.data["match"]).toBe("match_1");
    const mirrorFinAfterRec = await readMirrorCollection<FinancialTransactionRecord>(
      UID,
      ENTITY_ID,
      "financial_transactions",
    );
    expect(mirrorFinAfterRec.find((f) => f.id === "ft_bt_1")?.reconciliation_status).toBe(
      "reconciled",
    );

    // sync_meta avançou e cursors continuam usando apenas timestamps de servidor (não Date.now)
    const stateAfterRec = await readSyncState(UID, ENTITY_ID);
    expect(stateAfterRec?.metaRev).not.toBe("rev_seed_1");
    expect(stateAfterRec?.cursors.controls).toBe(BASE_MS);

    // Zero estorno: nenhum novo journal_entry criado
    const journalKeys = [...fakeStore.docs.keys()].filter((k) => k.includes("/journal_entries/"));
    expect(journalKeys).toEqual([`entities/${ENTITY_ID}/journal_entries/je_1`]);

    // 2) Desconciliar manualmente
    const undoRes = await runManualReconciliation({
      entityId: ENTITY_ID,
      ownerId: UID,
      matchControl: reconcileRes.matchControl,
      undo: true,
      ledgerAccountId: "acc_bank",
      allFinancial: [{ ...s.finTxn, reconciliation_status: "reconciled" }],
      allLines: [s.bankLine, s.expLine],
    });

    expect(undoRes.updatedFinancialIds).toEqual(["ft_bt_1"]);
    expect(fakeStore.docs.get(`entities/${ENTITY_ID}/controls/match_1`)?.["data"]).toMatchObject({
      undone: "1",
    });
    expect(fakeStore.docs.get(`entities/${ENTITY_ID}/controls/lock_bt_1`)?.["data"]).toEqual({
      match: "",
    });
    expect(
      fakeStore.docs.get(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`)?.[
        "reconciliationStatus"
      ],
    ).toBe("pending");

    const mirrorControlsAfterUndo = await readMirrorCollection<Control>(UID, ENTITY_ID, "controls");
    expect(mirrorControlsAfterUndo.find((c) => c.id === "match_1")?.data["undone"]).toBe("1");
    expect(mirrorControlsAfterUndo.find((c) => c.id === "lock_bt_1")?.data["match"]).toBe("");
    const mirrorFinAfterUndo = await readMirrorCollection<FinancialTransactionRecord>(
      UID,
      ENTITY_ID,
      "financial_transactions",
    );
    expect(mirrorFinAfterUndo.find((f) => f.id === "ft_bt_1")?.reconciliation_status).toBe(
      "pending",
    );
  });

  it("runManualReconciliation: em caso de falha na gravação do Firestore, não altera a cópia local nem gera divergência", async () => {
    const s = seedScenario({ preReconciled: true });
    await seedMirrorFromScenario(s);

    fakeStore.setFailNextTransaction(new Error("Falha simulada de rede no Firestore"));

    await expect(
      runManualReconciliation({
        entityId: ENTITY_ID,
        ownerId: UID,
        matchControl: s.matchCtrl,
        undo: true,
        ledgerAccountId: "acc_bank",
        allFinancial: [s.finTxn],
        allLines: [s.bankLine, s.expLine],
      }),
    ).rejects.toThrow("Falha simulada de rede no Firestore");

    // Backend e cópia local permanecem 100% idênticos (conciliados)
    expect(
      fakeStore.docs.get(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`)?.[
        "reconciliationStatus"
      ],
    ).toBe("reconciled");
    const mirrorControls = await readMirrorCollection<Control>(UID, ENTITY_ID, "controls");
    expect(mirrorControls.find((c) => c.id === "match_1")?.data["undone"]).toBeUndefined();
    const mirrorFin = await readMirrorCollection<FinancialTransactionRecord>(
      UID,
      ENTITY_ID,
      "financial_transactions",
    );
    expect(mirrorFin.find((f) => f.id === "ft_bt_1")?.reconciliation_status).toBe("reconciled");
    expect((await readSyncState(UID, ENTITY_ID))?.metaRev).toBe("rev_seed_1");
  });

  it("tela Conciliação Bancária: conciliar seleção e desconciliar atualizam backend, cópia local e visão imediatamente sem clicar em Atualizar (e revertem/preservam estado em caso de falha)", async () => {
    const s = seedScenario({ preReconciled: false, classified: false });
    await seedMirrorFromScenario(s);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PeriodProvider entityId={ENTITY_ID}>
          <ReconciliationHarness />
        </PeriodProvider>
      </QueryClientProvider>,
    );

    // Etapa 1: abre a conta bancária Cora
    const bankBtn = await screen.findByRole("button", { name: /Banco Cora/i });
    fireEvent.click(bankBtn);

    // Verifica que o movimento está na aba Pendentes (1) e Razão contábil (1), Conciliados (0)
    await screen.findByRole("tab", { name: /Conciliados \(0\)/i });
    expect(screen.getByRole("tab", { name: /Pendentes \(1\)/i })).toBeTruthy();

    // Marca extrato e partida do razão correspondentes (-150,00)
    const stmtCheckbox = await screen.findByRole("checkbox", {
      name: /Selecionar PIX INTERNET FIBRA/i,
    });
    fireEvent.click(stmtCheckbox);

    const ledgerLabel = await screen.findByText(/Internet Fibra Abril/i);
    fireEvent.click(ledgerLabel);

    // Clica em Conciliar seleção
    const reconcileBtn = screen.getByRole("button", { name: /Conciliar seleção/i });
    await waitFor(() => expect(reconcileBtn).not.toBeDisabled());
    fireEvent.click(reconcileBtn);

    // Tela atualiza imediatamente SEM clicar em Atualizar: Conciliados (1) e Razão contábil (0)
    await screen.findByRole("tab", { name: /Conciliados \(1\)/i });
    expect(screen.getByText(/Razão contábil \(0\)/i)).toBeTruthy();

    // Confirma que a cópia local e o Firestore estão ambos conciliados
    const mirrorFinRec = await readMirrorCollection<FinancialTransactionRecord>(
      UID,
      ENTITY_ID,
      "financial_transactions",
    );
    expect(mirrorFinRec[0]?.reconciliation_status).toBe("reconciled");
    expect(
      fakeStore.docs.get(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`)?.[
        "reconciliationStatus"
      ],
    ).toBe("reconciled");

    // Abre a aba Conciliados (1)
    fireEvent.click(screen.getByRole("tab", { name: /Conciliados \(1\)/i }));

    // 1) Simula falha no Firestore ao tentar Desconciliar -> erro claro e ZERO divergência na tela/espelho
    fakeStore.setFailNextTransaction(new Error("Erro simulado ao desconciliar"));
    const unreconcileBtnFail = await screen.findByRole("button", { name: /^Desconciliar$/i });
    fireEvent.click(unreconcileBtnFail);

    await waitFor(() => {
      expect(toastSpies.error).toHaveBeenCalledWith("Erro simulado ao desconciliar");
    });
    expect(screen.getByRole("tab", { name: /Conciliados \(1\)/i })).toBeTruthy();
    expect(
      (
        await readMirrorCollection<FinancialTransactionRecord>(
          UID,
          ENTITY_ID,
          "financial_transactions",
        )
      )[0]?.reconciliation_status,
    ).toBe("reconciled");

    // 2) Agora executa Desconciliar com sucesso -> atualiza Firestore, cópia local e visão imediatamente SEM Atualizar
    const unreconcileBtnOk = screen.getByRole("button", { name: /^Desconciliar$/i });
    fireEvent.click(unreconcileBtnOk);

    await screen.findByRole("tab", { name: /Conciliados \(0\)/i });
    expect(screen.getByText(/Razão contábil \(1\)/i)).toBeTruthy();
    expect(
      (
        await readMirrorCollection<FinancialTransactionRecord>(
          UID,
          ENTITY_ID,
          "financial_transactions",
        )
      )[0]?.reconciliation_status,
    ).toBe("pending");
    expect(
      fakeStore.docs.get(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`)?.[
        "reconciliationStatus"
      ],
    ).toBe("pending");
  });

  it("botão Atualizar sincroniza mudança externa real mesmo quando sync_meta não mudou, redesenha a visão e só depois informa que os dados já estão atualizados", async () => {
    const s = seedScenario({ preReconciled: true });
    await seedMirrorFromScenario(s);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PeriodProvider entityId={ENTITY_ID}>
          <LocalSyncProvider uid={UID} entityId={ENTITY_ID}>
            <SyncButtonHarness />
          </LocalSyncProvider>
        </PeriodProvider>
      </QueryClientProvider>,
    );

    // Inicialmente a visão mostra 1 conciliação ativa vinda da cópia local
    await waitFor(() => {
      expect(screen.getByTestId("active-matches").textContent).toBe("1");
    });

    // Simula alteração externa no Firestore SEM atualizar controls/sync_meta (ex.: desconciliação feita em outra aba/sessão)
    const externalMs = BASE_MS + 30_000;
    fakeStore.docs.set(`entities/${ENTITY_ID}/controls/match_1`, {
      entityId: ENTITY_ID,
      ownerId: UID,
      kind: "match",
      name: s.matchCtrl.name,
      date: s.matchCtrl.date,
      amount: s.matchCtrl.amount,
      data: { ...s.matchCtrl.data, undone: "1" },
      updatedAt: fakeStore.makeTs(externalMs),
    });
    fakeStore.docs.set(`entities/${ENTITY_ID}/controls/lock_bt_1`, {
      entityId: ENTITY_ID,
      ownerId: UID,
      kind: "lock",
      name: "Vínculo",
      date: s.matchCtrl.date,
      amount: 0,
      data: { match: "" },
      updatedAt: fakeStore.makeTs(externalMs),
    });
    fakeStore.docs.set(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`, {
      ...fakeStore.docs.get(`entities/${ENTITY_ID}/financial_transactions/ft_bt_1`)!,
      reconciliationStatus: "pending",
      updatedAt: fakeStore.makeTs(externalMs),
    });

    // 1º clique em Atualizar: DEVE consultar o Firestore de verdade, aplicar na cópia local e redesenhar a visão para 0
    fakeStore.resetReadCounts();
    fireEvent.click(screen.getByRole("button", { name: /^Atualizar$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("active-matches").textContent).toBe("0");
    });
    expect(fakeStore.getReadCounts().getDocsCalls).toBeGreaterThan(0);
    expect(toastSpies.success).toHaveBeenCalledWith(
      expect.stringContaining("Cópia local atualizada"),
    );

    const mirrorFinAfterSync = await readMirrorCollection<FinancialTransactionRecord>(
      UID,
      ENTITY_ID,
      "financial_transactions",
    );
    expect(mirrorFinAfterSync[0]?.reconciliation_status).toBe("pending");

    // 2º clique em Atualizar (agora que o espelho bate 100% com o Firestore, mesmo com variação de milissegundos no updated):
    toastSpies.success.mockClear();
    fakeStore.resetReadCounts();
    // Altera apenas o updatedAt no servidor em +500ms sem mudar nenhum campo de negócio
    fakeStore.docs.set(`entities/${ENTITY_ID}/controls/match_1`, {
      ...fakeStore.docs.get(`entities/${ENTITY_ID}/controls/match_1`)!,
      updatedAt: fakeStore.makeTs(externalMs + 500),
    });

    fireEvent.click(screen.getByRole("button", { name: /^Atualizar$/i }));

    await waitFor(() => {
      expect(toastSpies.success).toHaveBeenCalledWith("Dados já estão atualizados.");
    });
    // Confirmou no Firestore antes de exibir "Dados já estão atualizados."
    expect(fakeStore.getReadCounts().getDocsCalls).toBeGreaterThan(0);
  });

  it("preserva marcadores sync_del no fallback de controls e ignora diferenças só de timestamp em areMirrorRecordsEqual", async () => {
    const s = seedScenario({ preReconciled: false });
    await seedMirrorFromScenario(s);

    // Adiciona um marcador sync_del e um log de auditoria no Firestore
    const delPayload = encodeSyncDeletionPayloads([
      { collection: "financial_categories", ids: ["cat_net"] },
    ])[0]!.data;
    fakeStore.docs.set(`entities/${ENTITY_ID}/controls/sdel_fallback_1`, {
      entityId: ENTITY_ID,
      ownerId: UID,
      kind: SYNC_DEL_KIND,
      name: "Exclusão sincronizada",
      date: "2026-04-10",
      amount: 1,
      data: delPayload,
      updatedAt: fakeStore.makeTs(BASE_MS + 10_000),
    });
    fakeStore.docs.set(`entities/${ENTITY_ID}/controls/log_audit_1`, {
      entityId: ENTITY_ID,
      ownerId: UID,
      kind: "log",
      name: "Auditoria",
      date: "2026-04-10",
      amount: 0,
      data: { usuario: UID },
      updatedAt: fakeStore.makeTs(BASE_MS + 10_000),
    });

    // Força fallback de índice composto em listControlsByKinds
    fakeStore.setFailControlsInQueryWithIndexError(true);
    const fetched = await listControlsByKinds(ENTITY_ID, UID, [
      ...OPERATIONAL_CONTROL_KINDS,
      SYNC_DEL_KIND,
    ]);
    expect(fetched.some((c) => c.id === "sdel_fallback_1" && c.kind === SYNC_DEL_KIND)).toBe(true);
    expect(fetched.some((c) => c.kind === "log")).toBe(false);
    expect(fetched.some((c) => c.kind === SYNC_META_KIND)).toBe(false);

    // Confirma que ensureEntityMirrorSynced(mode: "delta") aplica a exclusão sync_del e usa janela de 60s
    expect(DELTA_CURSOR_SAFETY_WINDOW_MS).toBe(60_000);
    const syncRes = await ensureEntityMirrorSynced(UID, ENTITY_ID, { mode: "delta" });
    expect(syncRes.deletedCount).toBe(1);
    expect(await readMirrorCollection(UID, ENTITY_ID, "financial_categories")).toEqual([]);

    // areMirrorRecordsEqual: ignora só updated/updated_at, mas detecta qualquer mudança real
    expect(
      areMirrorRecordsEqual(
        { id: "m1", data: { undone: "" }, updated: "2026-04-10T10:00:00.000Z" },
        { id: "m1", data: { undone: "" }, updated: "2026-04-10T10:00:01.234Z" },
      ),
    ).toBe(true);
    expect(
      areMirrorRecordsEqual(
        { id: "m1", data: { undone: "" }, updated: "2026-04-10T10:00:00.000Z" },
        { id: "m1", data: { undone: "1" }, updated: "2026-04-10T10:00:01.234Z" },
      ),
    ).toBe(false);
  });
});
