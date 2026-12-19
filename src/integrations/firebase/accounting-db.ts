import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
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
  return Number(n.toFixed(2));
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
      limit(500),
    );
    const snap = await getDocs(q);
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
      limit(5000),
    );
    const snap = await getDocs(q);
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
      limit(5000),
    );
    const snap = await getDocs(q);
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
    (b) => b.processing_status !== "ignored" && !linkedIds.has(b.id),
  );
  if (toCreate.length === 0) return 0;

  const CHUNK = 400;
  for (let i = 0; i < toCreate.length; i += CHUNK) {
    const slice = toCreate.slice(i, i + CHUNK);
    const wb = writeBatch(db);
    for (const b of slice) {
      const id = newDocId("ftx");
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
      limit(2000),
    );
    const snap = await getDocs(q);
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
      limit(10000),
    );
    const snap = await getDocs(q);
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

export async function createJournalEntryWithLines(
  entityId: string,
  ownerId: string,
  input: {
    entryDate: string;
    description: string;
    origin: JournalEntryRecord["origin"];
    lines: readonly DraftJournalLine[];
    accountsById: Map<string, ChartAccountLike>;
    postImmediately: boolean;
    idempotencyKey?: string | null;
    reversalOf?: string | null;
    financialTransactionId?: string | null;
  },
): Promise<string> {
  const validation = validateJournalEntryLines(input.lines, input.accountsById);
  if (input.postImmediately && !validation.valid) {
    throw new Error(validation.error ?? "Lançamento contábil inválido.");
  }

  const totalDebit = roundMoney(input.lines.reduce((acc, l) => acc + Math.max(0, l.debit), 0));
  const totalCredit = roundMoney(input.lines.reduce((acc, l) => acc + Math.max(0, l.credit), 0));

  const entryId = newDocId("jrn");
  const entryPath = `entities/${entityId}/journal_entries/${entryId}`;

  // Step 1: Create draft header so journal_entry_lines can verify parent is draft
  try {
    await setDoc(doc(db, "entities", entityId, "journal_entries", entryId), {
      entityId,
      ownerId,
      entryDate: input.entryDate,
      description: clip(input.description, 300) || "Lançamento contábil",
      origin: input.origin,
      status: "draft",
      totalDebit,
      totalCredit,
      idempotencyKey: clipNullable(input.idempotencyKey, 128),
      reversalOf: input.reversalOf ?? null,
      reversedBy: null,
      financialTransactionId: input.financialTransactionId ?? null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, entryPath);
  }

  // Step 2: Write all double-entry lines
  const wb = writeBatch(db);
  input.lines.forEach((line, idx) => {
    const lineId = newDocId("jln");
    wb.set(doc(db, "entities", entityId, "journal_entry_lines", lineId), {
      entityId,
      ownerId,
      entryId,
      lineNo: idx + 1,
      accountId: line.account_id,
      debit: roundMoney(line.debit),
      credit: roundMoney(line.credit),
      memo: clipNullable(line.memo, 240),
      contactId: line.contact_id || null,
      currency: line.currency ? sanitizeCurrency(line.currency) : null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  try {
    await wb.commit();
  } catch (error) {
    // Clean up orphaned draft header if line creation failed
    try {
      await deleteDoc(doc(db, "entities", entityId, "journal_entries", entryId));
    } catch {
      // ignore cleanup error
    }
    handleFirestoreError(error, OperationType.WRITE, `entities/${entityId}/journal_entry_lines`);
  }

  // Step 3: Post immediately if requested
  if (input.postImmediately) {
    try {
      await updateDoc(doc(db, "entities", entityId, "journal_entries", entryId), {
        status: "posted",
        totalDebit,
        totalCredit,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, entryPath);
    }
  }

  return entryId;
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
      credit: roundMoney(line.credit),
      memo: clipNullable(line.memo, 240),
      contactId: line.contact_id || null,
      currency: line.currency ? sanitizeCurrency(line.currency) : null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  try {
    await wb.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `entities/${entityId}/journal_entry_lines`);
  }

  const entryPath = `entities/${entityId}/journal_entries/${entryId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "journal_entries", entryId), {
      entryDate: input.entryDate,
      description: clip(input.description, 300) || "Lançamento contábil",
      status: input.postNow ? "posted" : "draft",
      totalDebit,
      totalCredit,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, entryPath);
  }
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
  if (linked.length > 0) {
    const wb = writeBatch(db);
    for (const l of linked) {
      wb.delete(doc(db, "entities", entityId, "journal_entry_lines", l.id));
    }
    try {
      await wb.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `entities/${entityId}/journal_entry_lines`);
    }
  }
  const path = `entities/${entityId}/journal_entries/${entryId}`;
  try {
    await deleteDoc(doc(db, "entities", entityId, "journal_entries", entryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function reversePostedJournalEntry(
  entityId: string,
  ownerId: string,
  entry: JournalEntryRecord,
  originalLines: readonly JournalEntryLineRecord[],
  accountsById: Map<string, ChartAccountLike>,
  linkedFinancialTxns: readonly FinancialTransactionRecord[],
): Promise<string> {
  const reversalLines = buildReversalLines(
    originalLines.map((l) => ({
      account_id: l.account_id,
      debit: l.debit,
      credit: l.credit,
      memo: l.memo,
      contact_id: l.contact_id,
      currency: l.currency,
    })),
  );

  const reversalId = await createJournalEntryWithLines(entityId, ownerId, {
    entryDate: entry.entry_date,
    description: `Estorno: ${entry.description}`.slice(0, 300),
    origin: "reversal",
    lines: reversalLines,
    accountsById,
    postImmediately: true,
    idempotencyKey: `rev_${entry.id}`,
    reversalOf: entry.id,
    financialTransactionId: entry.financial_transaction_id,
  });

  const origPath = `entities/${entityId}/journal_entries/${entry.id}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "journal_entries", entry.id), {
      status: "reversed",
      reversedBy: reversalId,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, origPath);
  }

  // Reopen any linked financial transactions so they can be reclassified/reposted
  const toReopen = linkedFinancialTxns.filter((t) => t.journal_entry_id === entry.id);
  if (toReopen.length > 0) {
    const wb = writeBatch(db);
    for (const t of toReopen) {
      wb.update(doc(db, "entities", entityId, "financial_transactions", t.id), {
        accountingStatus: "pending",
        journalEntryId: null,
        isTransfer: false,
        transferPairTxnId: null,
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

  return reversalId;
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

  const entryId = await createJournalEntryWithLines(entityId, ownerId, {
    entryDate: params.txn.competence_date || params.txn.txn_date,
    description: params.txn.reference
      ? `${params.txn.description} — ${params.txn.reference}`.slice(0, 300)
      : params.txn.description,
    origin: "financial",
    lines: built.lines,
    accountsById: params.accountsById,
    postImmediately: true,
    idempotencyKey: `fin_${params.txn.id}`,
    financialTransactionId: params.txn.id,
  });

  const txnPath = `entities/${entityId}/financial_transactions/${params.txn.id}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "financial_transactions", params.txn.id), {
      accountingStatus: "posted",
      journalEntryId: entryId,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, txnPath);
  }

  return entryId;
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
  const entryId = await createJournalEntryWithLines(entityId, ownerId, {
    entryDate: params.outgoing.txn_date,
    description: built.description,
    origin: "transfer",
    lines: built.lines,
    accountsById: params.accountsById,
    postImmediately: true,
    idempotencyKey: `trf_${params.outgoing.id}_${params.incoming.id}`.slice(0, 128),
    financialTransactionId: params.outgoing.id,
  });

  const wb = writeBatch(db);
  wb.update(doc(db, "entities", entityId, "financial_transactions", params.outgoing.id), {
    classificationStatus: "classified",
    accountingStatus: "posted",
    isTransfer: true,
    transferPairTxnId: params.incoming.id,
    journalEntryId: entryId,
    updatedAt: serverTimestamp(),
  });
  wb.update(doc(db, "entities", entityId, "financial_transactions", params.incoming.id), {
    classificationStatus: "classified",
    accountingStatus: "posted",
    isTransfer: true,
    transferPairTxnId: params.outgoing.id,
    journalEntryId: entryId,
    updatedAt: serverTimestamp(),
  });

  try {
    await wb.commit();
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `entities/${entityId}/financial_transactions`,
    );
  }

  return entryId;
}
