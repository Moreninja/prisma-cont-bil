import { readAll, audit, controlRef, writeControl } from "./controls";
import { cents, schedule } from "@/lib/posting";
import {
  collection,
  deleteDoc,
  doc,
  runTransaction,
  type Transaction,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "@/lib/firebase";
import {
  buildFinancialJournalLines,
  buildReversalLines,
  buildTransferJournalLines,
  validateJournalEntryLines,
  type BankAccountLike,
  type CategoryLike,
  type ChartAccountLike,
  type DraftJournalLine,
  type FinancialSplitLike,
} from "@/lib/accounting";
import type { BankTransactionRecord } from "./db";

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
): Promise<void> {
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

  if (id) {
    const path = `entities/${entityId}/classification_rules/${id}`;
    try {
      await updateDoc(doc(db, "entities", entityId, "classification_rules", id), fields);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    const newId = newDocId("rul");
    const path = `entities/${entityId}/classification_rules/${newId}`;
    try {
      await setDoc(doc(db, "entities", entityId, "classification_rules", newId), {
        entityId,
        ownerId,
        ...fields,
        createdAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }
}

export async function toggleClassificationRuleActive(
  entityId: string,
  ruleId: string,
  isActive: boolean,
): Promise<void> {
  const path = `entities/${entityId}/classification_rules/${ruleId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "classification_rules", ruleId), {
      isActive,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteClassificationRule(entityId: string, ruleId: string): Promise<void> {
  const path = `entities/${entityId}/classification_rules/${ruleId}`;
  try {
    await deleteDoc(doc(db, "entities", entityId, "classification_rules", ruleId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// ---- Financial Transactions & Splits ----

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
      .map((d) => {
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
            (data["accountingStatus"] as FinancialTransactionRecord["accounting_status"]) ??
            "pending",
          reconciliation_status:
            (data["reconciliationStatus"] as FinancialTransactionRecord["reconciliation_status"]) ??
            "pending",
          is_transfer: Boolean(data["isTransfer"] ?? false),
          transfer_pair_txn_id:
            typeof data["transferPairTxnId"] === "string" ? data["transferPairTxnId"] : null,
          journal_entry_id:
            typeof data["journalEntryId"] === "string" ? data["journalEntryId"] : null,
          has_splits: Boolean(data["hasSplits"] ?? false),
          ignore_reason: typeof data["ignoreReason"] === "string" ? data["ignoreReason"] : null,
          notes: typeof data["notes"] === "string" ? data["notes"] : null,
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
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
    return snap.docs.map((d) => {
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
    });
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

  const CHUNK = 6;
  for (let i = 0; i < toCreate.length; i += CHUNK) {
    const slice = toCreate.slice(i, i + CHUNK);
    const wb = writeBatch(db);
    for (const b of slice) {
      const id = "ft_" + b.id;
      wb.set(doc(db, "entities", entityId, "financial_transactions", id), {
        entityId,
        ownerId,
        bankTransactionId: b.id,
        bankAccountId: b.bank_account_id,
        txnDate: b.txn_date,
        competenceDate: b.txn_date,
        description: clip(b.original_description, 300) || "Movimento bancário",
        contactId: null,
        categoryId: null,
        reference: clipNullable(b.original_history, 200),
        amount: roundMoney(b.amount),
        amountCents: cents(b.amount),
        currency: sanitizeCurrency(b.currency),
        classificationStatus: b.processing_status === "review" ? "review" : "pending",
        accountingStatus: "pending",
        reconciliationStatus: "pending",
        isTransfer: false,
        transferPairTxnId: null,
        journalEntryId: null,
        hasSplits: false,
        ignoreReason: null,
        notes: clipNullable(b.notes, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await wb.commit();
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.WRITE,
        `entities/${entityId}/financial_transactions`,
      );
    }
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
  const id = newDocId("ftx");
  const path = `entities/${entityId}/financial_transactions/${id}`;
  const classified = Boolean(input.category_id);
  try {
    await setDoc(doc(db, "entities", entityId, "financial_transactions", id), {
      entityId,
      ownerId,
      bankTransactionId: null,
      bankAccountId: input.bank_account_id,
      txnDate: input.txn_date,
      competenceDate: input.competence_date || input.txn_date,
      description: clip(input.description, 300) || "Movimentação financeira",
      contactId: input.contact_id || null,
      categoryId: input.category_id || null,
      reference: clipNullable(input.reference, 200),
      amount: roundMoney(input.amount),
      amountCents: cents(input.amount),
      currency: sanitizeCurrency(input.currency),
      classificationStatus: classified ? "classified" : "pending",
      accountingStatus: "pending",
      reconciliationStatus: "pending",
      isTransfer: false,
      transferPairTxnId: null,
      journalEntryId: null,
      hasSplits: false,
      ignoreReason: null,
      notes: clipNullable(input.notes, 500),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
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
  const path = `entities/${entityId}/financial_transactions/${txnId}`;
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (patch.competenceDate !== undefined) payload["competenceDate"] = patch.competenceDate;
  if (patch.description !== undefined) payload["description"] = clip(patch.description, 300);
  if (patch.contactId !== undefined) payload["contactId"] = patch.contactId || null;
  if (patch.categoryId !== undefined) payload["categoryId"] = patch.categoryId || null;
  if (patch.reference !== undefined) payload["reference"] = clipNullable(patch.reference, 200);
  if (patch.classificationStatus !== undefined)
    payload["classificationStatus"] = patch.classificationStatus;
  if (patch.ignoreReason !== undefined)
    payload["ignoreReason"] = clipNullable(patch.ignoreReason, 240);
  if (patch.notes !== undefined) payload["notes"] = clipNullable(patch.notes, 500);

  try {
    await updateDoc(doc(db, "entities", entityId, "financial_transactions", txnId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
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
  return matches.length;
}

export async function saveFinancialSplits(
  entityId: string,
  ownerId: string,
  txnId: string,
  existingSplits: readonly FinancialSplitRecord[],
  newSplits: readonly FinancialSplitLike[],
): Promise<void> {
  const wb = writeBatch(db);

  for (const old of existingSplits) {
    if (old.financial_transaction_id === txnId) {
      wb.delete(doc(db, "entities", entityId, "financial_splits", old.id));
    }
  }

  for (const s of newSplits) {
    const splitId = newDocId("spl");
    wb.set(doc(db, "entities", entityId, "financial_splits", splitId), {
      entityId,
      ownerId,
      financialTransactionId: txnId,
      categoryId: s.category_id,
      contactId: s.contact_id || null,
      reference: clipNullable(s.reference, 160),
      amount: roundMoney(s.amount),
      amountCents: cents(s.amount),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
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
}

export async function deleteFinancialTransaction(
  entityId: string,
  txnId: string,
  existingSplits: readonly FinancialSplitRecord[],
): Promise<void> {
  const wb = writeBatch(db);
  for (const s of existingSplits) {
    if (s.financial_transaction_id === txnId) {
      wb.delete(doc(db, "entities", entityId, "financial_splits", s.id));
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
}

// ---- Journal Entries & Double-Entry Lines ----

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
      .map((d) => {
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
          idempotency_key:
            typeof data["idempotencyKey"] === "string" ? data["idempotencyKey"] : null,
          reversal_of: typeof data["reversalOf"] === "string" ? data["reversalOf"] : null,
          reversed_by: typeof data["reversedBy"] === "string" ? data["reversedBy"] : null,
          financial_transaction_id:
            typeof data["financialTransactionId"] === "string"
              ? data["financialTransactionId"]
              : null,
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort(
        (a, b) =>
          b.entry_date.localeCompare(a.entry_date) || b.created_at.localeCompare(a.created_at),
      );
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
      .map((d) => {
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
      })
      .sort((a, b) => a.line_no - b.line_no);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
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
function writeEntry(
  t: Transaction,
  entityId: string,
  ownerId: string,
  input: Posting,
  entryId = newDocId("jrn"),
) {
  const check = validateJournalEntryLines(input.lines, input.accountsById);
  if (input.postImmediately && !check.valid) throw Error(check.error ?? "Lançamento inválido");
  if (!input.entryDate || new Date(input.entryDate).toISOString().slice(0, 10) !== input.entryDate)
    throw Error("Data inválida");
  const common = { entityId, ownerId, createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
  const total = (key: "debit" | "credit") =>
    input.lines.reduce((a, l) => a + cents(l[key]), 0) / 100;
  t.set(doc(db, "entities", entityId, "journal_entries", entryId), {
    ...common,
    entryDate: input.entryDate,
    description: clip(input.description, 300) || "Lançamento contábil",
    origin: input.origin,
    status: input.postImmediately ? "posted" : "draft",
    totalDebit: total("debit"),
    totalCredit: total("credit"),
    idempotencyKey: input.idempotencyKey ?? null,
    reversalOf: input.reversalOf ?? null,
    reversedBy: null,
    financialTransactionId: input.financialTransactionId ?? null,
  });
  input.lines.forEach((l, i) =>
    t.set(doc(db, "entities", entityId, "journal_entry_lines", newDocId("jln")), {
      ...common,
      entryId,
      lineNo: i + 1,
      accountId: l.account_id,
      debit: cents(l.debit) / 100,
      credit: cents(l.credit) / 100,
      debitCents: cents(l.debit),
      creditCents: cents(l.credit),
      memo: clipNullable(l.memo, 240),
      contactId: l.contact_id || null,
      currency: l.currency ? sanitizeCurrency(l.currency) : null,
    }),
  );
  audit(t, entityId, ownerId, input.description, {
    lancamento: entryId,
    origem: input.origin,
    data: input.entryDate,
  });
  return entryId;
}
export async function createJournalEntryWithLines(
  entityId: string,
  ownerId: string,
  input: Posting,
) {
  const id = newDocId("jrn");
  return runTransaction(db, async (t) => {
    if (input.origin === "opening") {
      const key = controlRef(entityId, "opening_" + input.entryDate);
      const existing = await t.get(key);
      if (existing.exists()) {
        const original = await t.get(
          doc(db, "entities", entityId, "journal_entries", existing.get("data.entry")),
        );
        if (original.get("status") !== "reversed") throw Error("Abertura já registrada nesta data");
      }
      writeControl(t, entityId, ownerId, {
        id: key.id,
        name: "Abertura",
        kind: "opening",
        date: input.entryDate,
        amount: 0,
        data: { entry: id },
      });
    }
    return writeEntry(t, entityId, ownerId, input, id);
  });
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
  const validation = validateJournalEntryLines(input.lines, input.accountsById);
  if (input.postNow && !validation.valid) {
    throw new Error(validation.error ?? "Lançamento contábil inválido.");
  }

  const totalDebit = roundMoney(input.lines.reduce((acc, l) => acc + Math.max(0, l.debit), 0));
  const totalCredit = roundMoney(input.lines.reduce((acc, l) => acc + Math.max(0, l.credit), 0));

  // Replace lines while entry is still draft
  const wb = writeBatch(db);
  for (const old of existingLines) {
    if (old.entry_id === entryId) {
      wb.delete(doc(db, "entities", entityId, "journal_entry_lines", old.id));
    }
  }
  input.lines.forEach((line, idx) => {
    const lineId = newDocId("jln");
    wb.set(doc(db, "entities", entityId, "journal_entry_lines", lineId), {
      entityId,
      ownerId,
      entryId,
      lineNo: idx + 1,
      accountId: line.account_id,
      debit: roundMoney(line.debit),
      debitCents: cents(line.debit),
      creditCents: cents(line.credit),
      credit: roundMoney(line.credit),
      memo: clipNullable(line.memo, 240),
      contactId: line.contact_id || null,
      currency: line.currency ? sanitizeCurrency(line.currency) : null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  wb.update(doc(db, "entities", entityId, "journal_entries", entryId), {
    entryDate: input.entryDate,
    description: clip(input.description, 300) || "Lançamento contábil",
    status: input.postNow ? "posted" : "draft",
    totalDebit,
    totalCredit,
    updatedAt: serverTimestamp(),
  });
  await wb.commit();
}

export async function postDraftJournalEntry(
  entityId: string,
  entry: JournalEntryRecord,
  lines: readonly JournalEntryLineRecord[],
  accountsById: Map<string, ChartAccountLike>,
): Promise<void> {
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
}

export async function deleteDraftJournalEntry(
  entityId: string,
  entryId: string,
  lines: readonly JournalEntryLineRecord[],
): Promise<void> {
  const linked = lines.filter((l) => l.entry_id === entryId);
  const wb = writeBatch(db);
  for (const l of linked) wb.delete(doc(db, "entities", entityId, "journal_entry_lines", l.id));
  wb.delete(doc(db, "entities", entityId, "journal_entries", entryId));
  await wb.commit();
}

export async function reversePostedJournalEntry(
  entityId: string,
  ownerId: string,
  entry: JournalEntryRecord,
  allLines: readonly JournalEntryLineRecord[],
  accountsById: Map<string, ChartAccountLike>,
  financial: readonly FinancialTransactionRecord[],
  entries: readonly JournalEntryRecord[],
  date: string,
) {
  const group = entry.idempotency_key?.startsWith("pair_")
    ? entries.filter((e) => e.idempotency_key === entry.idempotency_key)
    : [entry];
  if (
    entry.origin === "reversal" ||
    group.some((e) => date < e.entry_date) ||
    (entry.idempotency_key?.startsWith("pair_") && group.length !== 2)
  )
    throw Error("Confira o grupo e a data. Estorne a partir da última partida do grupo.");
  const linked = financial.filter((f) => group.some((e) => e.id === f.journal_entry_id));
  if (entry.financial_transaction_id && !linked.length)
    throw Error("Recarregue as movimentações vinculadas");
  return runTransaction(db, async (t) => {
    const docs = await Promise.all(
      group.map((e) => t.get(doc(db, "entities", entityId, "journal_entries", e.id))),
    );
    const locks = await Promise.all(
      allLines
        .filter((l) => group.some((e) => e.id === l.entry_id))
        .map((l) => t.get(controlRef(entityId, "lock_" + l.id))),
    );
    if (locks.some((r) => r.get("data.match")))
      throw Error("Desconcilie as partidas antes do estorno.");
    const sources = await Promise.all(
      linked.map((f) => t.get(doc(db, "entities", entityId, "financial_transactions", f.id))),
    );
    sources.forEach((r, i) => {
      if (
        r.get("journalEntryId") !== linked[i]!.journal_entry_id ||
        r.get("reconciliationStatus") === "reconciled"
      )
        throw Error("Desconcilie ou atualize a movimentação antes do estorno");
      t.update(r.ref, {
        accountingStatus: "pending",
        journalEntryId: null,
        isTransfer: false,
        transferPairTxnId: null,
        updatedAt: serverTimestamp(),
      });
    });
    return group.map((e, i) => {
      const original = docs[i]!;
      if (original.get("status") !== "posted") throw Error("Lançamento já estornado ou pendente");
      const lines = buildReversalLines(allLines.filter((l) => l.entry_id === e.id));
      if (lines.reduce((a, l) => a + cents(l.credit), 0) !== cents(e.total_debit))
        throw Error("Partidas incompletas");
      const id = writeEntry(t, entityId, ownerId, {
        entryDate: date,
        description: "Estorno de " + e.description,
        origin: "reversal",
        lines,
        accountsById,
        postImmediately: true,
        idempotencyKey: "rev_" + e.id,
        reversalOf: e.id,
        financialTransactionId: e.financial_transaction_id,
      });
      t.update(original.ref, { status: "reversed", reversedBy: id, updatedAt: serverTimestamp() });
      return id;
    })[0]!;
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
  const txnSplits = params.splits.filter((s) => s.financial_transaction_id === params.txn.id);
  const built = buildFinancialJournalLines({
    txn: params.txn,
    bankAccount: params.bankAccount,
    categoriesById: params.categoriesById,
    accountsById: params.accountsById,
    splits: txnSplits,
  });

  const f = params.txn;
  return runTransaction(db, async (t) => {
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
    const entries = plan.map((p, i) =>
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
    const id = entries.at(-1)!;
    t.update(ref, { accountingStatus: "posted", journalEntryId: id, updatedAt: serverTimestamp() });
    return id;
  });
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
  const built = buildTransferJournalLines(params);

  return runTransaction(db, async (t) => {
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
    const id = post(
      a.txn_date,
      split ? [{ ...built.lines[0]!, account_id: transit }, built.lines[1]!] : built.lines,
    );
    if (split) post(b.txn_date, [built.lines[0]!, { ...built.lines[1]!, account_id: transit }]);
    refs.forEach((ref, i) =>
      t.update(ref, {
        classificationStatus: "classified",
        accountingStatus: "posted",
        isTransfer: true,
        transferPairTxnId: i ? a.id : b.id,
        journalEntryId: id,
        updatedAt: serverTimestamp(),
      }),
    );
    return id;
  });
}
