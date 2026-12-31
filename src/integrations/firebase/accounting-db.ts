import { readAll, audit, controlRef, writeControl, type Control } from "./controls";
import { cents, schedule } from "@/lib/posting";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { applyLocalMirrorMutation } from "./sync-engine";
import {
  collection,
  deleteDoc,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  runTransaction,
  startAfter,
  type QueryConstraint,
  type Transaction,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from "firebase/firestore";
import { auth, db, handleFirestoreError, OperationType } from "@/lib/firebase";
import {
  buildFinancialJournalLines,
  buildTransferJournalLines,
  validateJournalEntryLines,
  type BankAccountLike,
  type CategoryLike,
  type ChartAccountLike,
  type DraftJournalLine,
  type FinancialSplitLike,
} from "@/lib/accounting";
import type { BankTransactionRecord } from "./db";
import {
  chunkArray,
  DEFAULT_PAGE_SIZE,
  FIRESTORE_IN_LIMIT,
  runWithIndexFallback,
  safeServerCount,
  type FirestoreCursor,
  type PageResult,
} from "./query-utils";
import {
  buildDeltasFromDraftEntries,
  safeApplyMonthlyAggregateDeltas,
  type PostedDraftEntryForDelta,
} from "./monthly-aggregates";

export interface ClassificationRuleRecord {
  id: string;
  entity_id: string;
  name: string;
  priority: number;
  is_active: boolean;
  match_type: "contains" | "starts_with" | "equals";
  pattern: string | null;
  institution_name: string | null;
  bank_account_id: string | null;
  direction: "in" | "out" | null;
  min_amount: number | null;
  max_amount: number | null;
  set_contact_id: string | null;
  set_category_id: string | null;
  set_reference: string | null;
  created_at: string;
  updated_at: string;
}

export interface FinancialTransactionRecord {
  id: string;
  entity_id: string;
  bank_transaction_id: string | null;
  bank_account_id: string;
  txn_date: string;
  competence_date: string;
  description: string;
  contact_id: string | null;
  category_id: string | null;
  reference: string | null;
  amount: number;
  currency: string;
  classification_status: "pending" | "partial" | "classified" | "review" | "ignored";
  accounting_status: "pending" | "posted";
  reconciliation_status: "pending" | "reconciled";
  is_transfer: boolean;
  transfer_pair_txn_id: string | null;
  journal_entry_id: string | null;
  has_splits: boolean;
  ignore_reason: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface FinancialSplitRecord {
  id: string;
  entity_id: string;
  financial_transaction_id: string;
  category_id: string;
  contact_id: string | null;
  reference: string | null;
  amount: number;
  created_at: string;
  updated_at: string;
}

export interface JournalEntryRecord {
  id: string;
  entity_id: string;
  entry_date: string;
  description: string;
  origin: "manual" | "financial" | "transfer" | "opening" | "closing" | "adjustment" | "reversal";
  status: "draft" | "posted" | "reversed";
  total_debit: number;
  total_credit: number;
  idempotency_key: string | null;
  reversal_of: string | null;
  reversed_by: string | null;
  financial_transaction_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface JournalEntryLineRecord {
  id: string;
  entity_id: string;
  entry_id: string;
  line_no: number;
  account_id: string;
  debit: number;
  credit: number;
  memo: string | null;
  contact_id: string | null;
  currency: string | null;
  created_at: string;
  updated_at: string;
}

function newDocId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`.slice(0, 64);
}

function tsToIso(value: unknown): string {
  if (
    value &&
    typeof value === "object" &&
    "toDate" in value &&
    typeof (value as Timestamp).toDate === "function"
  ) {
    return (value as Timestamp).toDate().toISOString();
  }
  return typeof value === "string" ? value : new Date().toISOString();
}

function clip(value: string, maxLen: number): string {
  return value.trim().slice(0, maxLen);
}

function clipNullable(value: string | null | undefined, maxLen: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function sanitizeCurrency(value: string): string {
  const clean = value.trim().toUpperCase().slice(0, 3);
  return /^[A-Z]{3}$/.test(clean) ? clean : "BRL";
}

function roundMoney(n: number): number {
  return cents(n) / 100;
}

// ---- Classification Rules ----

export async function listClassificationRules(
  entityId: string,
  ownerId: string,
): Promise<ClassificationRuleRecord[]> {
  const path = `entities/${entityId}/classification_rules`;
  try {
    const q = query(
      collection(db, "entities", entityId, "classification_rules"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          entity_id: String(data["entityId"] ?? entityId),
          name: String(data["name"] ?? ""),
          priority: Number(data["priority"] ?? 100),
          is_active: Boolean(data["isActive"] ?? true),
          match_type: (data["matchType"] as ClassificationRuleRecord["match_type"]) ?? "contains",
          pattern: typeof data["pattern"] === "string" ? data["pattern"] : null,
          institution_name:
            typeof data["institutionName"] === "string" ? data["institutionName"] : null,
          bank_account_id: typeof data["bankAccountId"] === "string" ? data["bankAccountId"] : null,
          direction:
            data["direction"] === "in" || data["direction"] === "out" ? data["direction"] : null,
          min_amount: typeof data["minAmount"] === "number" ? data["minAmount"] : null,
          max_amount: typeof data["maxAmount"] === "number" ? data["maxAmount"] : null,
          set_contact_id: typeof data["setContactId"] === "string" ? data["setContactId"] : null,
          set_category_id: typeof data["setCategoryId"] === "string" ? data["setCategoryId"] : null,
          set_reference: typeof data["setReference"] === "string" ? data["setReference"] : null,
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name, "pt-BR"));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveClassificationRule(
  entityId: string,
  ownerId: string,
  id: string | null,
  input: {
    name: string;
    priority: number;
    is_active: boolean;
    match_type: "contains" | "starts_with" | "equals";
    pattern: string | null;
    institution_name: string | null;
    bank_account_id: string | null;
    direction: "in" | "out" | null;
    min_amount: number | null;
    max_amount: number | null;
    set_contact_id: string | null;
    set_category_id: string | null;
    set_reference: string | null;
  },
): Promise<ClassificationRuleRecord> {
  assertOnlineForWrite("salvar regra de classificação");
  const fields = {
    name: clip(input.name, 120) || "Regra",
    priority: Math.min(10000, Math.max(1, Math.trunc(input.priority || 100))),
    isActive: input.is_active,
    matchType: input.match_type,
    pattern: clipNullable(input.pattern, 160),
    institutionName: clipNullable(input.institution_name, 120),
    bankAccountId: input.bank_account_id || null,
    direction: input.direction,
    minAmount: input.min_amount !== null ? roundMoney(input.min_amount) : null,
    maxAmount: input.max_amount !== null ? roundMoney(input.max_amount) : null,
    setContactId: input.set_contact_id || null,
    setCategoryId: input.set_category_id || null,
    setReference: clipNullable(input.set_reference, 160),
    updatedAt: serverTimestamp(),
  };

  let savedId: string;
  if (id) {
    savedId = id;
    const path = `entities/${entityId}/classification_rules/${id}`;
    try {
      await updateDoc(doc(db, "entities", entityId, "classification_rules", id), fields);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    savedId = newDocId("rul");
    const path = `entities/${entityId}/classification_rules/${savedId}`;
    try {
      await setDoc(doc(db, "entities", entityId, "classification_rules", savedId), {
        entityId,
        ownerId,
        ...fields,
        createdAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }

  const nowIso = new Date().toISOString();
  const saved: ClassificationRuleRecord = {
    id: savedId,
    entity_id: entityId,
    name: fields.name,
    priority: fields.priority,
    is_active: fields.isActive,
    match_type: fields.matchType,
    pattern: fields.pattern,
    institution_name: fields.institutionName,
    bank_account_id: fields.bankAccountId,
    direction: fields.direction,
    min_amount: fields.minAmount,
    max_amount: fields.maxAmount,
    set_contact_id: fields.setContactId,
    set_category_id: fields.setCategoryId,
    set_reference: fields.setReference,
    created_at: nowIso,
    updated_at: nowIso,
  };
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [{ collection: "classification_rules", records: [saved] }],
  });
  return saved;
}

export async function toggleClassificationRuleActive(
  entityId: string,
  ruleId: string,
  isActive: boolean,
): Promise<void> {
  assertOnlineForWrite("alterar status da regra");
  const path = `entities/${entityId}/classification_rules/${ruleId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "classification_rules", ruleId), {
      isActive,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
  await applyLocalMirrorMutation({
    uid: auth.currentUser?.uid,
    entityId,
    patches: [
      {
        collection: "classification_rules",
        ids: [ruleId],
        patch: { is_active: isActive, updated_at: new Date().toISOString() },
      },
    ],
  });
}

export async function deleteClassificationRule(entityId: string, ruleId: string): Promise<void> {
  assertOnlineForWrite("excluir regra de classificação");
  const path = `entities/${entityId}/classification_rules/${ruleId}`;
  try {
    await deleteDoc(doc(db, "entities", entityId, "classification_rules", ruleId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
  await applyLocalMirrorMutation({
    uid: auth.currentUser?.uid,
    entityId,
    deletes: [{ collection: "classification_rules", ids: [ruleId] }],
  });
}

// ---- Financial Transactions & Splits ----

function mapFinancialTxnDoc(
  entityId: string,
  d: { id: string; data: () => Record<string, unknown> },
): FinancialTransactionRecord {
  const data = d.data();
  return {
    id: d.id,
    entity_id: String(data["entityId"] ?? entityId),
    bank_transaction_id:
      typeof data["bankTransactionId"] === "string" ? data["bankTransactionId"] : null,
    bank_account_id: String(data["bankAccountId"] ?? ""),
    txn_date: String(data["txnDate"] ?? ""),
    competence_date: String(data["competenceDate"] ?? data["txnDate"] ?? ""),
    description: String(data["description"] ?? ""),
    contact_id: typeof data["contactId"] === "string" ? data["contactId"] : null,
    category_id: typeof data["categoryId"] === "string" ? data["categoryId"] : null,
    reference: typeof data["reference"] === "string" ? data["reference"] : null,
    amount: Number(data["amount"] ?? 0),
    currency: String(data["currency"] ?? "BRL"),
    classification_status:
      (data["classificationStatus"] as FinancialTransactionRecord["classification_status"]) ??
      "pending",
    accounting_status:
      (data["accountingStatus"] as FinancialTransactionRecord["accounting_status"]) ?? "pending",
    reconciliation_status:
      (data["reconciliationStatus"] as FinancialTransactionRecord["reconciliation_status"]) ??
      "pending",
    is_transfer: Boolean(data["isTransfer"] ?? false),
    transfer_pair_txn_id:
      typeof data["transferPairTxnId"] === "string" ? data["transferPairTxnId"] : null,
    journal_entry_id: typeof data["journalEntryId"] === "string" ? data["journalEntryId"] : null,
    has_splits: Boolean(data["hasSplits"] ?? false),
    ignore_reason: typeof data["ignoreReason"] === "string" ? data["ignoreReason"] : null,
    notes: typeof data["notes"] === "string" ? data["notes"] : null,
    created_at: tsToIso(data["createdAt"]),
    updated_at: tsToIso(data["updatedAt"]),
  };
}

function mapFinancialSplitDoc(
  entityId: string,
  d: { id: string; data: () => Record<string, unknown> },
): FinancialSplitRecord {
  const data = d.data();
  return {
    id: d.id,
    entity_id: String(data["entityId"] ?? entityId),
    financial_transaction_id: String(data["financialTransactionId"] ?? ""),
    category_id: String(data["categoryId"] ?? ""),
    contact_id: typeof data["contactId"] === "string" ? data["contactId"] : null,
    reference: typeof data["reference"] === "string" ? data["reference"] : null,
    amount: Number(data["amount"] ?? 0),
    created_at: tsToIso(data["createdAt"]),
    updated_at: tsToIso(data["updatedAt"]),
  };
}

export async function listFinancialTransactions(
  entityId: string,
  ownerId: string,
): Promise<FinancialTransactionRecord[]> {
  const path = `entities/${entityId}/financial_transactions`;
  try {
    const q = query(
      collection(db, "entities", entityId, "financial_transactions"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => mapFinancialTxnDoc(entityId, d))
      .sort(
        (a, b) => b.txn_date.localeCompare(a.txn_date) || b.created_at.localeCompare(a.created_at),
      );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface FinancialTransactionsScopeOptions {
  bankAccountId?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
  accountingStatus?: "pending" | "posted" | undefined;
}

export async function listFinancialTransactionsScoped(
  entityId: string,
  ownerId: string,
  options: FinancialTransactionsScopeOptions = {},
): Promise<FinancialTransactionRecord[]> {
  const path = `entities/${entityId}/financial_transactions`;
  try {
    const col = collection(db, "entities", entityId, "financial_transactions");
    const constraints: QueryConstraint[] = [where("ownerId", "==", ownerId)];
    if (options.bankAccountId) {
      constraints.push(where("bankAccountId", "==", options.bankAccountId));
    } else if (options.accountingStatus) {
      constraints.push(where("accountingStatus", "==", options.accountingStatus));
    }
    if (options.startDate) constraints.push(where("txnDate", ">=", options.startDate));
    if (options.endDate) constraints.push(where("txnDate", "<=", options.endDate));

    const indexKey = [
      "financial_transactions:ownerId",
      options.bankAccountId ? "bankAccountId" : options.accountingStatus ? "accountingStatus" : "",
      options.startDate || options.endDate ? "txnDate" : "",
    ]
      .filter(Boolean)
      .join("+");

    const { data } = await runWithIndexFallback(
      indexKey,
      async () => {
        const hasDateRange = Boolean(options.startDate || options.endDate);
        const snap = await readAll(
          query(col, ...constraints),
          hasDateRange ? { field: "txnDate", direction: "desc" } : undefined,
        );
        return snap.docs.map((d) => mapFinancialTxnDoc(entityId, d));
      },
      async () => {
        const all = await listFinancialTransactions(entityId, ownerId);
        return all.filter((f) => {
          if (options.bankAccountId && f.bank_account_id !== options.bankAccountId) return false;
          if (options.accountingStatus && f.accounting_status !== options.accountingStatus)
            return false;
          if (options.startDate && f.txn_date < options.startDate) return false;
          if (options.endDate && f.txn_date > options.endDate) return false;
          return true;
        });
      },
    );

    return data
      .filter((f) => {
        if (options.accountingStatus && f.accounting_status !== options.accountingStatus)
          return false;
        return true;
      })
      .sort(
        (a, b) => b.txn_date.localeCompare(a.txn_date) || b.created_at.localeCompare(a.created_at),
      );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listFinancialSplits(
  entityId: string,
  ownerId: string,
): Promise<FinancialSplitRecord[]> {
  const path = `entities/${entityId}/financial_splits`;
  try {
    const q = query(
      collection(db, "entities", entityId, "financial_splits"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs.map((d) => mapFinancialSplitDoc(entityId, d));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listFinancialSplitsByTxnIds(
  entityId: string,
  ownerId: string,
  txnIds: readonly string[],
): Promise<FinancialSplitRecord[]> {
  const uniqueIds = [...new Set(txnIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const path = `entities/${entityId}/financial_splits`;
  try {
    const col = collection(db, "entities", entityId, "financial_splits");
    const { data } = await runWithIndexFallback(
      "financial_splits:ownerId+financialTransactionId_in",
      async () => {
        const chunks = chunkArray(uniqueIds, FIRESTORE_IN_LIMIT);
        const snaps = await Promise.all(
          chunks.map((chunk) =>
            getDocs(
              query(
                col,
                where("ownerId", "==", ownerId),
                where("financialTransactionId", "in", chunk),
              ),
            ),
          ),
        );
        return snaps.flatMap((s) => s.docs.map((d) => mapFinancialSplitDoc(entityId, d)));
      },
      async () => {
        const idSet = new Set(uniqueIds);
        const all = await listFinancialSplits(entityId, ownerId);
        return all.filter((s) => idSet.has(s.financial_transaction_id));
      },
    );
    return data;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function syncBankTransactionsToFinancial(
  entityId: string,
  ownerId: string,
  bankTxns: readonly BankTransactionRecord[],
  existingFinancial: readonly FinancialTransactionRecord[],
): Promise<number> {
  assertOnlineForWrite("sincronizar movimentos do extrato");
  const linkedIds = new Set(
    existingFinancial.map((f) => f.bank_transaction_id).filter((id): id is string => Boolean(id)),
  );
  const toCreate = bankTxns.filter(
    (b) =>
      b.processing_status !== "ignored" &&
      b.processing_status !== "duplicate" &&
      !linkedIds.has(b.id),
  );
  if (toCreate.length === 0) return 0;

  const nowIso = new Date().toISOString();
  const createdRecords: FinancialTransactionRecord[] = [];
  const CHUNK = 6;
  for (let i = 0; i < toCreate.length; i += CHUNK) {
    const slice = toCreate.slice(i, i + CHUNK);
    const wb = writeBatch(db);
    const sliceRecords: FinancialTransactionRecord[] = [];
    for (const b of slice) {
      const id = "ft_" + b.id;
      const description = clip(b.original_description, 300) || "Movimento bancário";
      const reference = clipNullable(b.original_history, 200);
      const amount = roundMoney(b.amount);
      const currency = sanitizeCurrency(b.currency);
      const classificationStatus = b.processing_status === "review" ? "review" : "pending";
      const notes = clipNullable(b.notes, 500);

      wb.set(doc(db, "entities", entityId, "financial_transactions", id), {
        entityId,
        ownerId,
        bankTransactionId: b.id,
        bankAccountId: b.bank_account_id,
        txnDate: b.txn_date,
        competenceDate: b.txn_date,
        description,
        contactId: null,
        categoryId: null,
        reference,
        amount,
        amountCents: cents(b.amount),
        currency,
        classificationStatus,
        accountingStatus: "pending",
        reconciliationStatus: "pending",
        isTransfer: false,
        transferPairTxnId: null,
        journalEntryId: null,
        hasSplits: false,
        ignoreReason: null,
        notes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      sliceRecords.push({
        id,
        entity_id: entityId,
        bank_transaction_id: b.id,
        bank_account_id: b.bank_account_id,
        txn_date: b.txn_date,
        competence_date: b.txn_date,
        description,
        contact_id: null,
        category_id: null,
        reference,
        amount,
        currency,
        classification_status: classificationStatus,
        accounting_status: "pending",
        reconciliation_status: "pending",
        is_transfer: false,
        transfer_pair_txn_id: null,
        journal_entry_id: null,
        has_splits: false,
        ignore_reason: null,
        notes,
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    try {
      await wb.commit();
      createdRecords.push(...sliceRecords);
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.WRITE,
        `entities/${entityId}/financial_transactions`,
      );
    }
  }

  if (createdRecords.length > 0) {
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [{ collection: "financial_transactions", records: createdRecords }],
    });
  }

  return toCreate.length;
}

export async function createManualFinancialTransaction(
  entityId: string,
  ownerId: string,
  input: {
    bank_account_id: string;
    txn_date: string;
    competence_date: string;
    description: string;
    contact_id: string | null;
    category_id: string | null;
    reference: string | null;
    amount: number;
    currency: string;
    notes: string | null;
  },
): Promise<string> {
  assertOnlineForWrite("criar movimentação financeira");
  const id = newDocId("ftx");
  const path = `entities/${entityId}/financial_transactions/${id}`;
  const classified = Boolean(input.category_id);
  const competenceDate = input.competence_date || input.txn_date;
  const description = clip(input.description, 300) || "Movimentação financeira";
  const reference = clipNullable(input.reference, 200);
  const amount = roundMoney(input.amount);
  const currency = sanitizeCurrency(input.currency);
  const notes = clipNullable(input.notes, 500);
  try {
    await setDoc(doc(db, "entities", entityId, "financial_transactions", id), {
      entityId,
      ownerId,
      bankTransactionId: null,
      bankAccountId: input.bank_account_id,
      txnDate: input.txn_date,
      competenceDate,
      description,
      contactId: input.contact_id || null,
      categoryId: input.category_id || null,
      reference,
      amount,
      amountCents: cents(input.amount),
      currency,
      classificationStatus: classified ? "classified" : "pending",
      accountingStatus: "pending",
      reconciliationStatus: "pending",
      isTransfer: false,
      transferPairTxnId: null,
      journalEntryId: null,
      hasSplits: false,
      ignoreReason: null,
      notes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const nowIso = new Date().toISOString();
    const created: FinancialTransactionRecord = {
      id,
      entity_id: entityId,
      bank_transaction_id: null,
      bank_account_id: input.bank_account_id,
      txn_date: input.txn_date,
      competence_date: competenceDate,
      description,
      contact_id: input.contact_id || null,
      category_id: input.category_id || null,
      reference,
      amount,
      currency,
      classification_status: classified ? "classified" : "pending",
      accounting_status: "pending",
      reconciliation_status: "pending",
      is_transfer: false,
      transfer_pair_txn_id: null,
      journal_entry_id: null,
      has_splits: false,
      ignore_reason: null,
      notes,
      created_at: nowIso,
      updated_at: nowIso,
    };
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [{ collection: "financial_transactions", records: [created] }],
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateFinancialClassification(
  entityId: string,
  txnId: string,
  patch: {
    competenceDate?: string;
    description?: string;
    contactId?: string | null;
    categoryId?: string | null;
    reference?: string | null;
    classificationStatus?: FinancialTransactionRecord["classification_status"];
    ignoreReason?: string | null;
    notes?: string | null;
  },
): Promise<void> {
  assertOnlineForWrite("atualizar classificação");
  const path = `entities/${entityId}/financial_transactions/${txnId}`;
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  const mirrorPatch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.competenceDate !== undefined) {
    payload["competenceDate"] = patch.competenceDate;
    mirrorPatch["competence_date"] = patch.competenceDate;
  }
  if (patch.description !== undefined) {
    const cleanDesc = clip(patch.description, 300);
    payload["description"] = cleanDesc;
    mirrorPatch["description"] = cleanDesc;
  }
  if (patch.contactId !== undefined) {
    payload["contactId"] = patch.contactId || null;
    mirrorPatch["contact_id"] = patch.contactId || null;
  }
  if (patch.categoryId !== undefined) {
    payload["categoryId"] = patch.categoryId || null;
    mirrorPatch["category_id"] = patch.categoryId || null;
  }
  if (patch.reference !== undefined) {
    const cleanRef = clipNullable(patch.reference, 200);
    payload["reference"] = cleanRef;
    mirrorPatch["reference"] = cleanRef;
  }
  if (patch.classificationStatus !== undefined) {
    payload["classificationStatus"] = patch.classificationStatus;
    mirrorPatch["classification_status"] = patch.classificationStatus;
  }
  if (patch.ignoreReason !== undefined) {
    const cleanIgnore = clipNullable(patch.ignoreReason, 240);
    payload["ignoreReason"] = cleanIgnore;
    mirrorPatch["ignore_reason"] = cleanIgnore;
  }
  if (patch.notes !== undefined) {
    const cleanNotes = clipNullable(patch.notes, 500);
    payload["notes"] = cleanNotes;
    mirrorPatch["notes"] = cleanNotes;
  }

  try {
    await updateDoc(doc(db, "entities", entityId, "financial_transactions", txnId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }

  await applyLocalMirrorMutation({
    uid: auth.currentUser?.uid,
    entityId,
    patches: [{ collection: "financial_transactions", ids: [txnId], patch: mirrorPatch }],
  });
}

export async function applyRuleMatchesInBatch(
  entityId: string,
  matches: Array<{
    txnId: string;
    contactId: string | null;
    categoryId: string | null;
    reference: string | null;
    classificationStatus: FinancialTransactionRecord["classification_status"];
  }>,
): Promise<number> {
  assertOnlineForWrite("aplicar regras em lote");
  if (matches.length === 0) return 0;
  const CHUNK = 400;
  for (let i = 0; i < matches.length; i += CHUNK) {
    const slice = matches.slice(i, i + CHUNK);
    const wb = writeBatch(db);
    for (const m of slice) {
      wb.update(doc(db, "entities", entityId, "financial_transactions", m.txnId), {
        contactId: m.contactId,
        categoryId: m.categoryId,
        reference: clipNullable(m.reference, 200),
        classificationStatus: m.classificationStatus,
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await wb.commit();
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.UPDATE,
        `entities/${entityId}/financial_transactions`,
      );
    }
  }
  const nowIso = new Date().toISOString();
  await applyLocalMirrorMutation({
    uid: auth.currentUser?.uid,
    entityId,
    patches: matches.map((m) => ({
      collection: "financial_transactions" as const,
      ids: [m.txnId],
      patch: {
        contact_id: m.contactId,
        category_id: m.categoryId,
        reference: clipNullable(m.reference, 200),
        classification_status: m.classificationStatus,
        updated_at: nowIso,
      },
    })),
  });
  return matches.length;
}

export async function saveFinancialSplits(
  entityId: string,
  ownerId: string,
  txnId: string,
  existingSplits: readonly FinancialSplitRecord[],
  newSplits: readonly FinancialSplitLike[],
): Promise<void> {
  assertOnlineForWrite("salvar rateio financeiro");
  const wb = writeBatch(db);
  const oldSplitIds: string[] = [];
  const createdSplits: FinancialSplitRecord[] = [];
  const nowIso = new Date().toISOString();

  for (const old of existingSplits) {
    if (old.financial_transaction_id === txnId) {
      wb.delete(doc(db, "entities", entityId, "financial_splits", old.id));
      oldSplitIds.push(old.id);
    }
  }

  for (const s of newSplits) {
    const splitId = newDocId("spl");
    const ref = clipNullable(s.reference, 160);
    const amount = roundMoney(s.amount);
    wb.set(doc(db, "entities", entityId, "financial_splits", splitId), {
      entityId,
      ownerId,
      financialTransactionId: txnId,
      categoryId: s.category_id,
      contactId: s.contact_id || null,
      reference: ref,
      amount,
      amountCents: cents(s.amount),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    createdSplits.push({
      id: splitId,
      entity_id: entityId,
      financial_transaction_id: txnId,
      category_id: s.category_id,
      contact_id: s.contact_id || null,
      reference: ref,
      amount,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  wb.update(doc(db, "entities", entityId, "financial_transactions", txnId), {
    categoryId: null,
    hasSplits: newSplits.length > 0,
    classificationStatus: newSplits.length > 0 ? "classified" : "pending",
    updatedAt: serverTimestamp(),
  });

  try {
    await wb.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `entities/${entityId}/financial_splits`);
  }

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    ...(createdSplits.length > 0
      ? { upserts: [{ collection: "financial_splits" as const, records: createdSplits }] }
      : {}),
    ...(oldSplitIds.length > 0
      ? { deletes: [{ collection: "financial_splits" as const, ids: oldSplitIds }] }
      : {}),
    patches: [
      {
        collection: "financial_transactions",
        ids: [txnId],
        patch: {
          category_id: null,
          has_splits: newSplits.length > 0,
          classification_status: newSplits.length > 0 ? "classified" : "pending",
          updated_at: nowIso,
        },
      },
    ],
  });
}

export async function deleteFinancialTransaction(
  entityId: string,
  txnId: string,
  existingSplits: readonly FinancialSplitRecord[],
): Promise<void> {
  assertOnlineForWrite("excluir movimentação financeira");
  const wb = writeBatch(db);
  const deletedSplitIds: string[] = [];
  for (const s of existingSplits) {
    if (s.financial_transaction_id === txnId) {
      wb.delete(doc(db, "entities", entityId, "financial_splits", s.id));
      deletedSplitIds.push(s.id);
    }
  }
  wb.delete(doc(db, "entities", entityId, "financial_transactions", txnId));
  try {
    await wb.commit();
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.DELETE,
      `entities/${entityId}/financial_transactions/${txnId}`,
    );
  }
  await applyLocalMirrorMutation({
    uid: auth.currentUser?.uid,
    entityId,
    deletes: [
      ...(deletedSplitIds.length > 0
        ? [{ collection: "financial_splits" as const, ids: deletedSplitIds }]
        : []),
      { collection: "financial_transactions", ids: [txnId] },
    ],
  });
}

// ---- Journal Entries & Double-Entry Lines ----

function mapJournalEntryDoc(
  entityId: string,
  d: { id: string; data: () => Record<string, unknown> },
): JournalEntryRecord {
  const data = d.data();
  return {
    id: d.id,
    entity_id: String(data["entityId"] ?? entityId),
    entry_date: String(data["entryDate"] ?? ""),
    description: String(data["description"] ?? ""),
    origin: (data["origin"] as JournalEntryRecord["origin"]) ?? "manual",
    status: (data["status"] as JournalEntryRecord["status"]) ?? "draft",
    total_debit: Number(data["totalDebit"] ?? 0),
    total_credit: Number(data["totalCredit"] ?? 0),
    idempotency_key: typeof data["idempotencyKey"] === "string" ? data["idempotencyKey"] : null,
    reversal_of: typeof data["reversalOf"] === "string" ? data["reversalOf"] : null,
    reversed_by: typeof data["reversedBy"] === "string" ? data["reversedBy"] : null,
    financial_transaction_id:
      typeof data["financialTransactionId"] === "string" ? data["financialTransactionId"] : null,
    created_at: tsToIso(data["createdAt"]),
    updated_at: tsToIso(data["updatedAt"]),
  };
}

function mapJournalEntryLineDoc(
  entityId: string,
  d: { id: string; data: () => Record<string, unknown> },
): JournalEntryLineRecord {
  const data = d.data();
  return {
    id: d.id,
    entity_id: String(data["entityId"] ?? entityId),
    entry_id: String(data["entryId"] ?? ""),
    line_no: Number(data["lineNo"] ?? 1),
    account_id: String(data["accountId"] ?? ""),
    debit: Number(data["debit"] ?? 0),
    credit: Number(data["credit"] ?? 0),
    memo: typeof data["memo"] === "string" ? data["memo"] : null,
    contact_id: typeof data["contactId"] === "string" ? data["contactId"] : null,
    currency: typeof data["currency"] === "string" ? data["currency"] : null,
    created_at: tsToIso(data["createdAt"]),
    updated_at: tsToIso(data["updatedAt"]),
  };
}

export async function listJournalEntries(
  entityId: string,
  ownerId: string,
): Promise<JournalEntryRecord[]> {
  const path = `entities/${entityId}/journal_entries`;
  try {
    const q = query(
      collection(db, "entities", entityId, "journal_entries"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => mapJournalEntryDoc(entityId, d))
      .sort(
        (a, b) =>
          b.entry_date.localeCompare(a.entry_date) || b.created_at.localeCompare(a.created_at),
      );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface JournalEntriesFilterOptions {
  startDate?: string | undefined;
  endDate?: string | undefined;
  status?: JournalEntryRecord["status"] | undefined;
  origin?: JournalEntryRecord["origin"] | undefined;
}

export async function listJournalEntriesInRange(
  entityId: string,
  ownerId: string,
  options: JournalEntriesFilterOptions = {},
): Promise<JournalEntryRecord[]> {
  const path = `entities/${entityId}/journal_entries`;
  try {
    const col = collection(db, "entities", entityId, "journal_entries");
    const constraints: QueryConstraint[] = [where("ownerId", "==", ownerId)];
    if (options.status) constraints.push(where("status", "==", options.status));
    else if (options.origin) constraints.push(where("origin", "==", options.origin));
    if (options.startDate) constraints.push(where("entryDate", ">=", options.startDate));
    if (options.endDate) constraints.push(where("entryDate", "<=", options.endDate));

    const indexKey = [
      "journal_entries_range:ownerId",
      options.status ? "status" : options.origin ? "origin" : "",
      options.startDate || options.endDate ? "entryDate" : "",
    ]
      .filter(Boolean)
      .join("+");

    const { data } = await runWithIndexFallback(
      indexKey,
      async () => {
        const hasDateRange = Boolean(options.startDate || options.endDate);
        const snap = await readAll(
          query(col, ...constraints),
          hasDateRange ? { field: "entryDate", direction: "desc" } : undefined,
        );
        return snap.docs.map((d) => mapJournalEntryDoc(entityId, d));
      },
      async () => {
        const all = await listJournalEntries(entityId, ownerId);
        return all.filter((e) => {
          if (options.status && e.status !== options.status) return false;
          if (options.origin && e.origin !== options.origin) return false;
          if (options.startDate && e.entry_date < options.startDate) return false;
          if (options.endDate && e.entry_date > options.endDate) return false;
          return true;
        });
      },
    );

    return data
      .filter((e) => {
        if (options.origin && e.origin !== options.origin) return false;
        return true;
      })
      .sort(
        (a, b) =>
          b.entry_date.localeCompare(a.entry_date) || b.created_at.localeCompare(a.created_at),
      );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listJournalEntriesPage(
  entityId: string,
  ownerId: string,
  options: JournalEntriesFilterOptions & {
    pageSize?: number | undefined;
    cursor?: FirestoreCursor | null | undefined;
    includeTotalCount?: boolean | undefined;
  } = {},
): Promise<PageResult<JournalEntryRecord>> {
  const path = `entities/${entityId}/journal_entries`;
  const pageSize = Math.max(1, Math.min(200, options.pageSize ?? DEFAULT_PAGE_SIZE));
  try {
    const col = collection(db, "entities", entityId, "journal_entries");
    const baseConstraints: QueryConstraint[] = [where("ownerId", "==", ownerId)];
    if (options.status) baseConstraints.push(where("status", "==", options.status));
    if (options.origin) baseConstraints.push(where("origin", "==", options.origin));
    if (options.startDate) baseConstraints.push(where("entryDate", ">=", options.startDate));
    if (options.endDate) baseConstraints.push(where("entryDate", "<=", options.endDate));

    const indexKey = [
      "journal_entries_page:ownerId",
      options.status ? "status" : "",
      options.origin ? "origin" : "",
      "entryDate_desc",
    ]
      .filter(Boolean)
      .join("+");

    const { data, usedFallback } = await runWithIndexFallback<
      Omit<PageResult<JournalEntryRecord>, "usedFallback">
    >(
      indexKey,
      async () => {
        const constraints: QueryConstraint[] = [...baseConstraints, orderBy("entryDate", "desc")];
        if (options.cursor && typeof options.cursor !== "string") {
          constraints.push(startAfter(options.cursor));
        }
        constraints.push(limit(pageSize + 1));

        const [snap, totalCount] = await Promise.all([
          getDocs(query(col, ...constraints)),
          options.includeTotalCount
            ? safeServerCount(query(col, ...baseConstraints), indexKey)
            : Promise.resolve(null),
        ]);
        const hasMore = snap.docs.length > pageSize;
        const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
        const items = pageDocs
          .map((d) => mapJournalEntryDoc(entityId, d))
          .sort(
            (a, b) =>
              b.entry_date.localeCompare(a.entry_date) ||
              b.created_at.localeCompare(a.created_at) ||
              b.id.localeCompare(a.id),
          );
        return {
          items,
          nextCursor: hasMore ? (pageDocs.at(-1) ?? null) : null,
          hasMore,
          totalCount,
        };
      },
      async () => {
        const all = await listJournalEntriesInRange(entityId, ownerId, options);
        const startIndex =
          typeof options.cursor === "string"
            ? Math.max(0, all.findIndex((e) => e.id === options.cursor) + 1)
            : 0;
        const slice = all.slice(startIndex, startIndex + pageSize);
        const hasMore = startIndex + pageSize < all.length;
        return {
          items: slice,
          nextCursor: hasMore ? (slice.at(-1)?.id ?? null) : null,
          hasMore,
          totalCount: all.length,
        };
      },
    );

    return {
      items: data.items,
      nextCursor: data.nextCursor,
      hasMore: data.hasMore,
      totalCount: data.totalCount,
      usedFallback,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listJournalEntryLines(
  entityId: string,
  ownerId: string,
): Promise<JournalEntryLineRecord[]> {
  const path = `entities/${entityId}/journal_entry_lines`;
  try {
    const q = query(
      collection(db, "entities", entityId, "journal_entry_lines"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => mapJournalEntryLineDoc(entityId, d))
      .sort((a, b) => a.line_no - b.line_no);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listJournalEntryLinesByEntryIds(
  entityId: string,
  ownerId: string,
  entryIds: readonly string[],
): Promise<JournalEntryLineRecord[]> {
  const uniqueIds = [...new Set(entryIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const path = `entities/${entityId}/journal_entry_lines`;
  try {
    const col = collection(db, "entities", entityId, "journal_entry_lines");
    const { data } = await runWithIndexFallback(
      "journal_entry_lines:ownerId+entryId_in",
      async () => {
        const chunks = chunkArray(uniqueIds, FIRESTORE_IN_LIMIT);
        const snaps = await Promise.all(
          chunks.map((chunk) =>
            getDocs(query(col, where("ownerId", "==", ownerId), where("entryId", "in", chunk))),
          ),
        );
        return snaps
          .flatMap((s) => s.docs.map((d) => mapJournalEntryLineDoc(entityId, d)))
          .sort((a, b) => a.line_no - b.line_no);
      },
      async () => {
        const idSet = new Set(uniqueIds);
        const all = await listJournalEntryLines(entityId, ownerId);
        return all.filter((l) => idSet.has(l.entry_id));
      },
    );
    return data;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listJournalEntryLinesByAccount(
  entityId: string,
  ownerId: string,
  accountId: string,
): Promise<JournalEntryLineRecord[]> {
  if (!accountId) return [];
  const path = `entities/${entityId}/journal_entry_lines`;
  try {
    const col = collection(db, "entities", entityId, "journal_entry_lines");
    const { data } = await runWithIndexFallback(
      "journal_entry_lines:ownerId+accountId+__name__",
      async () => {
        const snap = await readAll(
          query(col, where("ownerId", "==", ownerId), where("accountId", "==", accountId)),
        );
        return snap.docs
          .map((d) => mapJournalEntryLineDoc(entityId, d))
          .sort((a, b) => a.line_no - b.line_no);
      },
      async () => {
        const all = await listJournalEntryLines(entityId, ownerId);
        return all.filter((l) => l.account_id === accountId);
      },
    );
    return data;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listJournalEntriesByIds(
  entityId: string,
  ownerId: string,
  entryIds: readonly string[],
  fallbackScope: JournalEntriesFilterOptions = {},
): Promise<JournalEntryRecord[]> {
  const uniqueIds = [...new Set(entryIds.filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const path = `entities/${entityId}/journal_entries`;
  try {
    const col = collection(db, "entities", entityId, "journal_entries");
    const chunks = chunkArray(uniqueIds, FIRESTORE_IN_LIMIT);
    const { data } = await runWithIndexFallback(
      "journal_entries:ownerId+__name___in",
      async () => {
        const snaps = await Promise.all(
          chunks.map((chunk) =>
            getDocs(query(col, where("ownerId", "==", ownerId), where(documentId(), "in", chunk))),
          ),
        );
        return snaps.flatMap((s) => s.docs.map((d) => mapJournalEntryDoc(entityId, d)));
      },
      async () => {
        try {
          const out: JournalEntryRecord[] = [];
          for (const chunk of chunks) {
            const snaps = await Promise.all(chunk.map((id) => getDoc(doc(col, id))));
            for (const snap of snaps) {
              if (!snap.exists()) continue;
              const raw = snap.data() as Record<string, unknown>;
              if (raw["ownerId"] && raw["ownerId"] !== ownerId) continue;
              out.push(mapJournalEntryDoc(entityId, { id: snap.id, data: () => raw }));
            }
          }
          return out;
        } catch (err) {
          const code = String((err as { code?: unknown })?.code ?? "");
          if (code === "permission-denied" || code.includes("permission-denied")) {
            const idSet = new Set(uniqueIds);
            const scoped = await listJournalEntriesInRange(entityId, ownerId, fallbackScope);
            return scoped.filter((e) => idSet.has(e.id));
          }
          throw err;
        }
      },
    );
    return data.sort(
      (a, b) =>
        b.entry_date.localeCompare(a.entry_date) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id),
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listJournalEntriesByAccountInRange(
  entityId: string,
  ownerId: string,
  accountId: string,
  options: JournalEntriesFilterOptions = {},
): Promise<JournalEntryRecord[]> {
  if (!accountId) return [];
  const accountLines = await listJournalEntryLinesByAccount(entityId, ownerId, accountId);
  const uniqueEntryIds = [...new Set(accountLines.map((l) => l.entry_id).filter(Boolean))];
  if (uniqueEntryIds.length === 0) return [];
  const matched = await listJournalEntriesByIds(entityId, ownerId, uniqueEntryIds, options);
  return matched
    .filter((e) => {
      if (options.startDate && e.entry_date < options.startDate) return false;
      if (options.endDate && e.entry_date > options.endDate) return false;
      if (options.status && e.status !== options.status) return false;
      if (options.origin && e.origin !== options.origin) return false;
      return true;
    })
    .sort(
      (a, b) =>
        b.entry_date.localeCompare(a.entry_date) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id),
    );
}

interface Posting {
  entryDate: string;
  description: string;
  origin: JournalEntryRecord["origin"];
  lines: readonly DraftJournalLine[];
  accountsById: Map<string, ChartAccountLike>;
  postImmediately: boolean;
  idempotencyKey?: string | null;
  reversalOf?: string | null;
  financialTransactionId?: string | null;
}
export function writeEntry(
  t: Transaction,
  entityId: string,
  ownerId: string,
  input: Posting,
  entryId = newDocId("jrn"),
): { entryId: string; entry: JournalEntryRecord; lines: JournalEntryLineRecord[] } {
  const check = validateJournalEntryLines(input.lines, input.accountsById);
  if (input.postImmediately && !check.valid) throw Error(check.error ?? "Lançamento inválido");
  if (!input.entryDate || new Date(input.entryDate).toISOString().slice(0, 10) !== input.entryDate)
    throw Error("Data inválida");
  const common = { entityId, ownerId, createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
  const total = (key: "debit" | "credit") =>
    input.lines.reduce((a, l) => a + cents(l[key]), 0) / 100;
  const totalDebit = total("debit");
  const totalCredit = total("credit");
  const description = clip(input.description, 300) || "Lançamento contábil";
  const status: JournalEntryRecord["status"] = input.postImmediately ? "posted" : "draft";
  const nowIso = new Date().toISOString();

  t.set(doc(db, "entities", entityId, "journal_entries", entryId), {
    ...common,
    entryDate: input.entryDate,
    description,
    origin: input.origin,
    status,
    totalDebit,
    totalCredit,
    idempotencyKey: input.idempotencyKey ?? null,
    reversalOf: input.reversalOf ?? null,
    reversedBy: null,
    financialTransactionId: input.financialTransactionId ?? null,
  });

  const writtenLines: JournalEntryLineRecord[] = [];
  input.lines.forEach((l, i) => {
    const lineId = newDocId("jln");
    const debitVal = cents(l.debit) / 100;
    const creditVal = cents(l.credit) / 100;
    const memo = clipNullable(l.memo, 240);
    const contactId = l.contact_id || null;
    const currency = l.currency ? sanitizeCurrency(l.currency) : null;
    t.set(doc(db, "entities", entityId, "journal_entry_lines", lineId), {
      ...common,
      entryId,
      lineNo: i + 1,
      accountId: l.account_id,
      debit: debitVal,
      credit: creditVal,
      debitCents: cents(l.debit),
      creditCents: cents(l.credit),
      memo,
      contactId,
      currency,
    });
    writtenLines.push({
      id: lineId,
      entity_id: entityId,
      entry_id: entryId,
      line_no: i + 1,
      account_id: l.account_id,
      debit: debitVal,
      credit: creditVal,
      memo,
      contact_id: contactId,
      currency,
      created_at: nowIso,
      updated_at: nowIso,
    });
  });

  audit(t, entityId, ownerId, input.description, {
    lancamento: entryId,
    origem: input.origin,
    data: input.entryDate,
  });

  const entry: JournalEntryRecord = {
    id: entryId,
    entity_id: entityId,
    entry_date: input.entryDate,
    description,
    origin: input.origin,
    status,
    total_debit: totalDebit,
    total_credit: totalCredit,
    idempotency_key: input.idempotencyKey ?? null,
    reversal_of: input.reversalOf ?? null,
    reversed_by: null,
    financial_transaction_id: input.financialTransactionId ?? null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  return { entryId, entry, lines: writtenLines };
}
export async function createJournalEntryWithLines(
  entityId: string,
  ownerId: string,
  input: Posting,
) {
  assertOnlineForWrite("criar lançamento contábil");
  const id = newDocId("jrn");
  const { written, openingControl } = await runTransaction(db, async (t) => {
    let openingCtrl: Control | null = null;
    if (input.origin === "opening") {
      const key = controlRef(entityId, "opening_" + input.entryDate);
      const existing = await t.get(key);
      if (existing.exists()) {
        const original = await t.get(
          doc(db, "entities", entityId, "journal_entries", existing.get("data.entry")),
        );
        if (original.exists() && original.get("status") !== "reversed")
          throw Error("Abertura já registrada nesta data");
      }
      openingCtrl = {
        id: key.id,
        name: "Abertura",
        kind: "opening",
        date: input.entryDate,
        amount: 0,
        data: { entry: id },
        updated: new Date().toISOString(),
      };
      writeControl(t, entityId, ownerId, openingCtrl);
    }
    return {
      written: writeEntry(t, entityId, ownerId, input, id),
      openingControl: openingCtrl,
    };
  });

  if (input.postImmediately) {
    await safeApplyMonthlyAggregateDeltas(
      entityId,
      ownerId,
      buildDeltasFromDraftEntries(
        [{ entryDate: input.entryDate, origin: input.origin, lines: input.lines }],
        1,
      ),
      1,
    );
  }

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "journal_entries", records: [written.entry] },
      { collection: "journal_entry_lines", records: written.lines },
      ...(openingControl ? [{ collection: "controls" as const, records: [openingControl] }] : []),
    ],
  });

  return written.entryId;
}
export async function updateDraftJournalEntry(
  entityId: string,
  ownerId: string,
  entryId: string,
  existingLines: readonly JournalEntryLineRecord[],
  input: {
    entryDate: string;
    description: string;
    lines: readonly DraftJournalLine[];
    accountsById: Map<string, ChartAccountLike>;
    postNow: boolean;
  },
): Promise<void> {
  assertOnlineForWrite("editar rascunho de lançamento");
  const validation = validateJournalEntryLines(input.lines, input.accountsById);
  if (input.postNow && !validation.valid) {
    throw new Error(validation.error ?? "Lançamento contábil inválido.");
  }

  const totalDebit = roundMoney(input.lines.reduce((acc, l) => acc + Math.max(0, l.debit), 0));
  const totalCredit = roundMoney(input.lines.reduce((acc, l) => acc + Math.max(0, l.credit), 0));
  const cleanDescription = clip(input.description, 300) || "Lançamento contábil";
  const nowIso = new Date().toISOString();

  // Replace lines while entry is still draft
  const wb = writeBatch(db);
  const oldLineIds: string[] = [];
  for (const old of existingLines) {
    if (old.entry_id === entryId) {
      wb.delete(doc(db, "entities", entityId, "journal_entry_lines", old.id));
      oldLineIds.push(old.id);
    }
  }
  const newLines: JournalEntryLineRecord[] = [];
  input.lines.forEach((line, idx) => {
    const lineId = newDocId("jln");
    const debitVal = roundMoney(line.debit);
    const creditVal = roundMoney(line.credit);
    const memo = clipNullable(line.memo, 240);
    const contactId = line.contact_id || null;
    const currency = line.currency ? sanitizeCurrency(line.currency) : null;
    wb.set(doc(db, "entities", entityId, "journal_entry_lines", lineId), {
      entityId,
      ownerId,
      entryId,
      lineNo: idx + 1,
      accountId: line.account_id,
      debit: debitVal,
      debitCents: cents(line.debit),
      creditCents: cents(line.credit),
      credit: creditVal,
      memo,
      contactId,
      currency,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    newLines.push({
      id: lineId,
      entity_id: entityId,
      entry_id: entryId,
      line_no: idx + 1,
      account_id: line.account_id,
      debit: debitVal,
      credit: creditVal,
      memo,
      contact_id: contactId,
      currency,
      created_at: nowIso,
      updated_at: nowIso,
    });
  });

  wb.update(doc(db, "entities", entityId, "journal_entries", entryId), {
    entryDate: input.entryDate,
    description: cleanDescription,
    status: input.postNow ? "posted" : "draft",
    totalDebit,
    totalCredit,
    updatedAt: serverTimestamp(),
  });
  await wb.commit();

  if (input.postNow) {
    await safeApplyMonthlyAggregateDeltas(
      entityId,
      ownerId,
      buildDeltasFromDraftEntries(
        [{ entryDate: input.entryDate, origin: "manual", lines: input.lines }],
        1,
      ),
      1,
    );
  }

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [{ collection: "journal_entry_lines", records: newLines }],
    ...(oldLineIds.length > 0
      ? { deletes: [{ collection: "journal_entry_lines" as const, ids: oldLineIds }] }
      : {}),
    patches: [
      {
        collection: "journal_entries",
        ids: [entryId],
        patch: {
          entry_date: input.entryDate,
          description: cleanDescription,
          status: input.postNow ? "posted" : "draft",
          total_debit: totalDebit,
          total_credit: totalCredit,
          updated_at: nowIso,
        },
      },
    ],
  });
}

export async function postDraftJournalEntry(
  entityId: string,
  entry: JournalEntryRecord,
  lines: readonly JournalEntryLineRecord[],
  accountsById: Map<string, ChartAccountLike>,
  ownerId?: string,
): Promise<void> {
  assertOnlineForWrite("efetivar lançamento contábil");
  const check = validateJournalEntryLines(
    lines.map((l) => ({
      account_id: l.account_id,
      debit: l.debit,
      credit: l.credit,
      memo: l.memo,
      contact_id: l.contact_id,
      currency: l.currency,
    })),
    accountsById,
  );
  if (!check.valid) throw new Error(check.error ?? "Lançamento desequilibrado.");

  const path = `entities/${entityId}/journal_entries/${entry.id}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "journal_entries", entry.id), {
      status: "posted",
      totalDebit: check.totalDebit,
      totalCredit: check.totalCredit,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }

  const effectiveOwner = ownerId ?? auth.currentUser?.uid;
  await safeApplyMonthlyAggregateDeltas(
    entityId,
    effectiveOwner,
    buildDeltasFromDraftEntries([{ entryDate: entry.entry_date, origin: entry.origin, lines }], 1),
    1,
  );

  await applyLocalMirrorMutation({
    uid: effectiveOwner,
    entityId,
    patches: [
      {
        collection: "journal_entries",
        ids: [entry.id],
        patch: {
          status: "posted",
          total_debit: check.totalDebit,
          total_credit: check.totalCredit,
          updated_at: new Date().toISOString(),
        },
      },
    ],
  });
}

export async function deleteDraftJournalEntry(
  entityId: string,
  entryId: string,
  lines: readonly JournalEntryLineRecord[],
): Promise<void> {
  assertOnlineForWrite("excluir rascunho de lançamento");
  const linked = lines.filter((l) => l.entry_id === entryId);
  const wb = writeBatch(db);
  for (const l of linked) wb.delete(doc(db, "entities", entityId, "journal_entry_lines", l.id));
  wb.delete(doc(db, "entities", entityId, "journal_entries", entryId));
  await wb.commit();
  await applyLocalMirrorMutation({
    uid: auth.currentUser?.uid,
    entityId,
    deletes: [
      ...(linked.length > 0
        ? [{ collection: "journal_entry_lines" as const, ids: linked.map((l) => l.id) }]
        : []),
      { collection: "journal_entries", ids: [entryId] },
    ],
  });
}

async function lockSource(t: Transaction, entity: string, f: FinancialTransactionRecord) {
  const snap = await t.get(doc(db, "entities", entity, "financial_transactions", f.id));
  if (
    snap.get("accountingStatus") !== "pending" ||
    snap.get("journalEntryId") ||
    tsToIso(snap.get("updatedAt")) !== f.updated_at ||
    snap.get("classificationStatus") === "ignored"
  )
    throw Error("Movimento alterado ou já contabilizado. Atualize a tela.");
  return snap.ref;
}
export async function postFinancialTransactionToLedger(
  entityId: string,
  ownerId: string,
  params: {
    txn: FinancialTransactionRecord;
    bankAccount: BankAccountLike;
    categoriesById: Map<string, CategoryLike>;
    accountsById: Map<string, ChartAccountLike>;
    splits: readonly FinancialSplitRecord[];
  },
): Promise<string> {
  assertOnlineForWrite("contabilizar movimentação");
  const txnSplits = params.splits.filter((s) => s.financial_transaction_id === params.txn.id);
  const built = buildFinancialJournalLines({
    txn: params.txn,
    bankAccount: params.bankAccount,
    categoriesById: params.categoriesById,
    accountsById: params.accountsById,
    splits: txnSplits,
  });

  const f = params.txn;
  const { id, postedForAgg, writtenEntries, writtenLines } = await runTransaction(db, async (t) => {
    const ref = await lockSource(t, entityId, f);
    const settings = await t.get(controlRef(entityId, "policy"));
    const plan = schedule(
      built.lines,
      f.txn_date,
      f.competence_date || f.txn_date,
      f.has_splits ? txnSplits.map((s) => s.category_id) : [f.category_id ?? ""],
      settings.get("data") ?? {},
    );
    const key = plan.length === 2 ? newDocId("pair") : "fin_" + f.id;
    const written = plan.map((p, i) =>
      writeEntry(t, entityId, ownerId, {
        entryDate: p.date,
        description:
          (plan.length === 2 ? (i ? "Liquidação • " : "Competência • ") : "") +
          f.description +
          (f.reference ? " — " + f.reference : ""),
        origin: "financial",
        lines: p.lines,
        accountsById: params.accountsById,
        postImmediately: true,
        idempotencyKey: key,
        financialTransactionId: f.id,
      }),
    );
    const entryId = written.at(-1)!.entryId;
    t.update(ref, {
      accountingStatus: "posted",
      journalEntryId: entryId,
      updatedAt: serverTimestamp(),
    });
    const entriesForAgg: PostedDraftEntryForDelta[] = plan.map((p) => ({
      entryDate: p.date,
      origin: "financial",
      lines: p.lines,
    }));
    return {
      id: entryId,
      postedForAgg: entriesForAgg,
      writtenEntries: written.map((w) => w.entry),
      writtenLines: written.flatMap((w) => w.lines),
    };
  });

  await safeApplyMonthlyAggregateDeltas(
    entityId,
    ownerId,
    buildDeltasFromDraftEntries(postedForAgg, 1),
    postedForAgg.length,
  );

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "journal_entries", records: writtenEntries },
      { collection: "journal_entry_lines", records: writtenLines },
    ],
    patches: [
      {
        collection: "financial_transactions",
        ids: [f.id],
        patch: {
          accounting_status: "posted",
          journal_entry_id: id,
          updated_at: new Date().toISOString(),
        },
      },
    ],
  });

  return id;
}
export async function confirmTransferPairToLedger(
  entityId: string,
  ownerId: string,
  params: {
    outgoing: FinancialTransactionRecord;
    incoming: FinancialTransactionRecord;
    outgoingBank: BankAccountLike;
    incomingBank: BankAccountLike;
    accountsById: Map<string, ChartAccountLike>;
  },
): Promise<string> {
  assertOnlineForWrite("confirmar transferência entre contas");
  const built = buildTransferJournalLines(params);

  const { id, postedForAgg, writtenEntries, writtenLines } = await runTransaction(db, async (t) => {
    const { outgoing: a, incoming: b } = params;
    const refs = await Promise.all([lockSource(t, entityId, a), lockSource(t, entityId, b)]);
    if (
      a.amount >= 0 ||
      b.amount <= 0 ||
      a.currency !== b.currency ||
      a.id === b.id ||
      params.incomingBank.ledger_account_id === params.outgoingBank.ledger_account_id
    )
      throw Error("Confira as contas, sinais e moedas da transferência.");
    const split = a.txn_date !== b.txn_date;
    const transit = split
      ? (await t.get(controlRef(entityId, "policy"))).get("data.transit")
      : null;
    if (split && (!transit || built.lines.some((l) => l.account_id === transit)))
      throw Error("Configure a conta de trânsito para transferências entre datas diferentes.");
    const key = split ? newDocId("pair") : "trf_" + a.id + "_" + b.id;
    const post = (entryDate: string, lines: DraftJournalLine[]) =>
      writeEntry(t, entityId, ownerId, {
        entryDate,
        description: built.description,
        origin: "transfer",
        lines,
        accountsById: params.accountsById,
        postImmediately: true,
        idempotencyKey: key,
        financialTransactionId: a.id,
      });
    const firstLines = split
      ? [{ ...built.lines[0]!, account_id: transit }, built.lines[1]!]
      : built.lines;
    const firstWritten = post(a.txn_date, firstLines);
    const entryId = firstWritten.entryId;
    const allWritten = [firstWritten];
    const entriesForAgg: PostedDraftEntryForDelta[] = [
      { entryDate: a.txn_date, origin: "transfer", lines: firstLines },
    ];
    if (split) {
      const secondLines = [built.lines[0]!, { ...built.lines[1]!, account_id: transit }];
      allWritten.push(post(b.txn_date, secondLines));
      entriesForAgg.push({ entryDate: b.txn_date, origin: "transfer", lines: secondLines });
    }
    refs.forEach((ref, i) =>
      t.update(ref, {
        classificationStatus: "classified",
        accountingStatus: "posted",
        isTransfer: true,
        transferPairTxnId: i ? a.id : b.id,
        journalEntryId: entryId,
        updatedAt: serverTimestamp(),
      }),
    );
    return {
      id: entryId,
      postedForAgg: entriesForAgg,
      writtenEntries: allWritten.map((w) => w.entry),
      writtenLines: allWritten.flatMap((w) => w.lines),
    };
  });

  await safeApplyMonthlyAggregateDeltas(
    entityId,
    ownerId,
    buildDeltasFromDraftEntries(postedForAgg, 1),
    postedForAgg.length,
  );

  const nowIso = new Date().toISOString();
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "journal_entries", records: writtenEntries },
      { collection: "journal_entry_lines", records: writtenLines },
    ],
    patches: [
      {
        collection: "financial_transactions",
        ids: [params.outgoing.id],
        patch: {
          classification_status: "classified",
          accounting_status: "posted",
          is_transfer: true,
          transfer_pair_txn_id: params.incoming.id,
          journal_entry_id: id,
          updated_at: nowIso,
        },
      },
      {
        collection: "financial_transactions",
        ids: [params.incoming.id],
        patch: {
          classification_status: "classified",
          accounting_status: "posted",
          is_transfer: true,
          transfer_pair_txn_id: params.outgoing.id,
          journal_entry_id: id,
          updated_at: nowIso,
        },
      },
    ],
  });

  return id;
}
