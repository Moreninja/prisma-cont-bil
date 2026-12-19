import { readAll, audit, controlRef } from "./controls";
import { cents } from "@/lib/posting";
import type { User } from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  runTransaction,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from "firebase/firestore";
import { auth, db, handleFirestoreError, OperationType } from "@/lib/firebase";
import { compareCodes, expectedLevel, type AccountType } from "@/lib/accounts";
import type { ImportAccount } from "@/lib/chart-import";

export interface EntityRecord {
  id: string;
  name: string;
  functionalCurrency: string;
  role: "owner" | "admin" | "editor" | "viewer";
}

export interface AccountRecord {
  id: string;
  entity_id: string;
  code: string;
  short_code: string | null;
  description: string;
  account_type: AccountType;
  parent_id: string | null;
  level: number;
  nature: number;
  currency: string | null;
  is_active: boolean;
  allow_classification: boolean;
  created_at: string;
  updated_at: string;
}

export interface BankAccountRecord {
  id: string;
  entity_id: string;
  institution_name: string;
  name: string;
  bank_code: string | null;
  branch: string | null;
  account_number: string | null;
  account_type: string;
  currency: string;
  ledger_account_id: string;
  opening_balance: number | null;
  opening_balance_date: string | null;
  is_active: boolean;
  color: string | null;
  icon: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContactRecord {
  id: string;
  entity_id: string;
  legal_name: string;
  display_name: string | null;
  tax_id: string | null;
  person_type: string;
  kind: string;
  default_category_id: string | null;
  default_reference: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CategoryRecord {
  id: string;
  entity_id: string;
  name: string;
  ledger_account_id: string;
  is_active: boolean;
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

function defaultEntityName(user: User): string {
  const base =
    (user.displayName ?? "").trim() || (user.email ?? "").split("@")[0] || "Minha entidade";
  return clip(`${base} — Pessoal`, 120);
}

// ---- Entities & User Settings ----

export async function loadUserEntities(
  user: User,
): Promise<{ entities: EntityRecord[]; activeId: string | null }> {
  const entitiesPath = "entities";
  let entities: EntityRecord[] = [];
  try {
    const q = query(collection(db, entitiesPath), where("ownerId", "==", user.uid));
    const snap = await readAll(q);
    entities = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        name: String(data["name"] ?? ""),
        functionalCurrency: String(data["functionalCurrency"] ?? "BRL"),
        role: (data["role"] as EntityRecord["role"]) ?? "owner",
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, entitiesPath);
  }

  if (entities.length === 0) {
    const created = await createUserEntity(user.uid, defaultEntityName(user));
    entities = [created];
  }

  entities.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));

  const settingsPath = `user_settings/${user.uid}`;
  let activeId: string | null = null;
  try {
    const snap = await getDoc(doc(db, "user_settings", user.uid));
    if (snap.exists()) {
      const val = snap.data()["activeEntityId"];
      activeId = typeof val === "string" && val.length > 0 ? val : null;
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, settingsPath);
  }

  return { entities, activeId };
}

export async function setActiveUserEntity(userId: string, entityId: string): Promise<void> {
  const settingsPath = `user_settings/${userId}`;
  const ref = doc(db, "user_settings", userId);
  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      await updateDoc(ref, {
        activeEntityId: entityId,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        userId,
        activeEntityId: entityId,
        theme: "system",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, settingsPath);
  }
}

export async function createUserEntity(userId: string, name: string): Promise<EntityRecord> {
  const cleanName = clip(name, 120) || "Minha entidade";
  const id = newDocId("ent");
  const path = `entities/${id}`;
  try {
    await setDoc(doc(db, "entities", id), {
      ownerId: userId,
      name: cleanName,
      functionalCurrency: "BRL",
      role: "owner",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
  await setActiveUserEntity(userId, id);
  return { id, name: cleanName, functionalCurrency: "BRL", role: "owner" };
}

// ---- Chart of Accounts ----

export async function listChartAccounts(
  entityId: string,
  ownerId: string,
): Promise<AccountRecord[]> {
  const path = `entities/${entityId}/chart_of_accounts`;
  try {
    const q = query(
      collection(db, "entities", entityId, "chart_of_accounts"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    const all: AccountRecord[] = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        entity_id: String(data["entityId"] ?? entityId),
        code: String(data["code"] ?? ""),
        short_code: typeof data["shortCode"] === "string" ? data["shortCode"] : null,
        description: String(data["description"] ?? ""),
        account_type: (data["accountType"] as AccountType) ?? "analytic",
        parent_id: typeof data["parentId"] === "string" ? data["parentId"] : null,
        level: Number(data["level"] ?? 1),
        nature: Number(data["nature"] ?? 1),
        currency: typeof data["currency"] === "string" ? data["currency"] : null,
        is_active: Boolean(data["isActive"] ?? true),
        allow_classification: Boolean(data["allowClassification"] ?? false),
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
    });
    return all.sort((a, b) => compareCodes(a.code, b.code));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createChartAccount(
  entityId: string,
  ownerId: string,
  input: {
    code: string;
    short_code?: string | null;
    description: string;
    account_type: AccountType;
    nature: number;
    currency: string | null;
    parent_id: string | null;
    is_active: boolean;
  },
): Promise<string> {
  const id = newDocId("acc");
  const path = `entities/${entityId}/chart_of_accounts/${id}`;
  const code = clip(input.code, 64);
  try {
    await setDoc(doc(db, "entities", entityId, "chart_of_accounts", id), {
      entityId,
      ownerId,
      code,
      shortCode: input.short_code ?? null,

      description: clip(input.description, 200),
      accountType: input.account_type,
      parentId: input.parent_id,
      level: expectedLevel(code),
      nature: input.nature,
      currency:
        input.account_type === "analytic" ? clipNullable(input.currency?.toUpperCase(), 3) : null,
      isActive: input.is_active,
      allowClassification: input.account_type === "analytic",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateChartAccount(
  entityId: string,
  accountId: string,
  input: {
    code: string;
    short_code?: string | null;
    description: string;
    account_type: AccountType;
    currency: string | null;
    is_active: boolean;
  },
): Promise<void> {
  const path = `entities/${entityId}/chart_of_accounts/${accountId}`;
  const code = clip(input.code, 64);
  try {
    await updateDoc(doc(db, "entities", entityId, "chart_of_accounts", accountId), {
      code,
      shortCode: input.short_code ?? null,
      description: clip(input.description, 200),
      level: expectedLevel(code),
      currency:
        input.account_type === "analytic" ? clipNullable(input.currency?.toUpperCase(), 3) : null,
      isActive: input.is_active,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function toggleChartAccountActive(
  entityId: string,
  accountId: string,
  isActive: boolean,
): Promise<void> {
  const path = `entities/${entityId}/chart_of_accounts/${accountId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "chart_of_accounts", accountId), {
      isActive,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteChartAccount(
  entityId: string,
  ownerId: string,
  accountId: string,
): Promise<void> {
  const [accounts, banks, categories] = await Promise.all([
    listChartAccounts(entityId, ownerId),
    listBankAccounts(entityId, ownerId),
    listCategories(entityId, ownerId),
  ]);
  const hasChild = accounts.some((a) => a.parent_id === accountId);
  const usedByBank = banks.some((b) => b.ledger_account_id === accountId);
  const usedByCategory = categories.some((c) => c.ledger_account_id === accountId);
  const used = await readAll(
    query(
      collection(db, "entities", entityId, "journal_entry_lines"),
      where("ownerId", "==", ownerId),
      where("accountId", "==", accountId),
    ),
  );
  if (!used.empty || hasChild || usedByBank || usedByCategory) {
    throw new Error("Esta conta possui subcontas ou vínculos e não pode ser excluída. Inative-a.");
  }
  const path = `entities/${entityId}/chart_of_accounts/${accountId}`;
  try {
    await deleteDoc(doc(db, "entities", entityId, "chart_of_accounts", accountId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function importChartAccounts(
  entityId: string,
  ownerId: string,
  incoming: readonly ImportAccount[],
): Promise<number> {
  const existing = await listChartAccounts(entityId, ownerId);
  const codeToId = new Map<string, string>(existing.map((a) => [a.code, a.id]));
  const sorted = [...incoming].sort((a, b) => a.level - b.level || compareCodes(a.code, b.code));

  const toWrite: Array<{ id: string; data: Record<string, unknown> }> = [];
  for (const item of sorted) {
    if (codeToId.has(item.code)) continue;
    const id = newDocId("acc");
    const parentId = item.parent_code ? (codeToId.get(item.parent_code) ?? null) : null;
    codeToId.set(item.code, id);
    toWrite.push({
      id,
      data: {
        entityId,
        ownerId,
        code: clip(item.code, 64),
        shortCode: null,
        description: clip(item.description, 200),
        accountType: item.account_type,
        parentId,
        level: item.level,
        nature: item.nature,
        currency:
          item.account_type === "analytic" ? clipNullable(item.currency?.toUpperCase(), 3) : null,
        isActive: true,
        allowClassification: item.account_type === "analytic",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      },
    });
  }

  const CHUNK = 400;
  for (let i = 0; i < toWrite.length; i += CHUNK) {
    const slice = toWrite.slice(i, i + CHUNK);
    const batch = writeBatch(db);
    for (const entry of slice) {
      batch.set(doc(db, "entities", entityId, "chart_of_accounts", entry.id), entry.data);
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `entities/${entityId}/chart_of_accounts`);
    }
  }
  return toWrite.length;
}

// ---- Bank Accounts ----

export async function listBankAccounts(
  entityId: string,
  ownerId: string,
): Promise<BankAccountRecord[]> {
  const path = `entities/${entityId}/bank_accounts`;
  try {
    const q = query(
      collection(db, "entities", entityId, "bank_accounts"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          entity_id: String(data["entityId"] ?? entityId),
          institution_name: String(data["institutionName"] ?? ""),
          name: String(data["name"] ?? ""),
          bank_code: typeof data["bankCode"] === "string" ? data["bankCode"] : null,
          branch: typeof data["branch"] === "string" ? data["branch"] : null,
          account_number: typeof data["accountNumber"] === "string" ? data["accountNumber"] : null,
          account_type: String(data["accountType"] ?? "checking"),
          currency: String(data["currency"] ?? "BRL"),
          ledger_account_id: String(data["ledgerAccountId"] ?? ""),
          opening_balance:
            typeof data["openingBalance"] === "number" ? data["openingBalance"] : null,
          opening_balance_date:
            typeof data["openingBalanceDate"] === "string" ? data["openingBalanceDate"] : null,
          is_active: Boolean(data["isActive"] ?? true),
          color: typeof data["color"] === "string" ? data["color"] : null,
          icon: typeof data["icon"] === "string" ? data["icon"] : null,
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort(
        (a, b) =>
          a.institution_name.localeCompare(b.institution_name, "pt-BR") ||
          a.name.localeCompare(b.name, "pt-BR"),
      );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveBankAccount(
  entityId: string,
  ownerId: string,
  id: string | null,
  input: {
    institution_name: string;
    name: string;
    bank_code: string | null;
    branch: string | null;
    account_number: string | null;
    account_type: string;
    currency: string;
    ledger_account_id: string;
    opening_balance: number | null;
    opening_balance_date: string | null;
    color: string | null;
    is_active: boolean;
  },
): Promise<void> {
  const fields = {
    institutionName: clip(input.institution_name, 120),
    name: clip(input.name, 120),
    bankCode: clipNullable(input.bank_code, 20),
    branch: clipNullable(input.branch, 20),
    accountNumber: clipNullable(input.account_number, 40),
    accountType: input.account_type,
    currency: clip(input.currency.toUpperCase(), 3) || "BRL",
    ledgerAccountId: input.ledger_account_id,
    openingBalance: input.opening_balance,
    openingBalanceDate: clipNullable(input.opening_balance_date, 20),
    color: clipNullable(input.color, 32),
    icon: null,
    isActive: input.is_active,
    updatedAt: serverTimestamp(),
  };

  if (id) {
    const path = `entities/${entityId}/bank_accounts/${id}`;
    try {
      await updateDoc(doc(db, "entities", entityId, "bank_accounts", id), fields);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    const newId = newDocId("bank");
    const path = `entities/${entityId}/bank_accounts/${newId}`;
    try {
      await setDoc(doc(db, "entities", entityId, "bank_accounts", newId), {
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

export async function toggleBankAccountActive(
  entityId: string,
  bankId: string,
  isActive: boolean,
): Promise<void> {
  const path = `entities/${entityId}/bank_accounts/${bankId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "bank_accounts", bankId), {
      isActive,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// ---- Contacts ----

export async function listContacts(entityId: string, ownerId: string): Promise<ContactRecord[]> {
  const path = `entities/${entityId}/contacts`;
  try {
    const q = query(
      collection(db, "entities", entityId, "contacts"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          entity_id: String(data["entityId"] ?? entityId),
          legal_name: String(data["legalName"] ?? ""),
          display_name: typeof data["displayName"] === "string" ? data["displayName"] : null,
          tax_id: typeof data["taxId"] === "string" ? data["taxId"] : null,
          person_type: String(data["personType"] ?? "pj"),
          kind: String(data["kind"] ?? "supplier"),
          default_category_id:
            typeof data["defaultCategoryId"] === "string" ? data["defaultCategoryId"] : null,
          default_reference:
            typeof data["defaultReference"] === "string" ? data["defaultReference"] : null,
          notes: typeof data["notes"] === "string" ? data["notes"] : null,
          is_active: Boolean(data["isActive"] ?? true),
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort((a, b) => a.legal_name.localeCompare(b.legal_name, "pt-BR"));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveContact(
  entityId: string,
  ownerId: string,
  id: string | null,
  input: {
    legal_name: string;
    display_name: string | null;
    tax_id: string | null;
    person_type: string;
    kind: string;
    default_category_id: string | null;
    default_reference: string | null;
    notes: string | null;
    is_active: boolean;
  },
): Promise<void> {
  const fields = {
    legalName: clip(input.legal_name, 160),
    displayName: clipNullable(input.display_name, 160),
    taxId: clipNullable(input.tax_id, 32),
    personType: input.person_type === "pf" ? "pf" : "pj",
    kind: input.kind,
    defaultCategoryId: input.default_category_id || null,
    defaultReference: clipNullable(input.default_reference, 160),
    notes: clipNullable(input.notes, 1000),
    isActive: input.is_active,
    updatedAt: serverTimestamp(),
  };

  if (id) {
    const path = `entities/${entityId}/contacts/${id}`;
    try {
      await updateDoc(doc(db, "entities", entityId, "contacts", id), fields);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    const newId = newDocId("cnt");
    const path = `entities/${entityId}/contacts/${newId}`;
    try {
      await setDoc(doc(db, "entities", entityId, "contacts", newId), {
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

export async function toggleContactActive(
  entityId: string,
  contactId: string,
  isActive: boolean,
): Promise<void> {
  const path = `entities/${entityId}/contacts/${contactId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "contacts", contactId), {
      isActive,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// ---- Financial Categories ----

export async function listCategories(entityId: string, ownerId: string): Promise<CategoryRecord[]> {
  const path = `entities/${entityId}/financial_categories`;
  try {
    const q = query(
      collection(db, "entities", entityId, "financial_categories"),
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
          ledger_account_id: String(data["ledgerAccountId"] ?? ""),
          is_active: Boolean(data["isActive"] ?? true),
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCategory(
  entityId: string,
  ownerId: string,
  id: string | null,
  input: {
    name: string;
    ledger_account_id: string;
    is_active: boolean;
  },
): Promise<string> {
  const fields = {
    name: clip(input.name, 120),
    ledgerAccountId: input.ledger_account_id,
    isActive: input.is_active,
    updatedAt: serverTimestamp(),
  };

  if (id) {
    const path = `entities/${entityId}/financial_categories/${id}`;
    try {
      await updateDoc(doc(db, "entities", entityId, "financial_categories", id), fields);
      return id;
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    const newId = newDocId("cat");
    const path = `entities/${entityId}/financial_categories/${newId}`;
    try {
      await setDoc(doc(db, "entities", entityId, "financial_categories", newId), {
        entityId,
        ownerId,
        ...fields,
        createdAt: serverTimestamp(),
      });
      return newId;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }
}

export async function toggleCategoryActive(
  entityId: string,
  categoryId: string,
  isActive: boolean,
): Promise<void> {
  const path = `entities/${entityId}/financial_categories/${categoryId}`;
  try {
    await updateDoc(doc(db, "entities", entityId, "financial_categories", categoryId), {
      isActive,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

// ---- Phase 2: Import Batches & Bank Transactions ----

export interface ImportBatchRecord {
  id: string;
  entity_id: string;
  bank_account_id: string;
  file_name: string;
  file_sha256: string;
  format: "pdf" | "csv" | "xls" | "xlsx" | "ofx";
  parser_name: string;
  detected_institution: string | null;
  period_start: string | null;
  period_end: string | null;
  opening_balance: number | null;
  closing_balance: number | null;
  computed_closing_balance: number | null;
  balance_diff: number | null;
  currency: string;
  total_rows: number;
  imported_count: number;
  duplicate_count: number;
  ignored_count: number;
  status: "confirmed" | "cancelled" | "processing" | "failed" | "deleting";
  created_at: string;
  updated_at: string;
}

export interface BankTransactionRecord {
  id: string;
  entity_id: string;
  bank_account_id: string;
  batch_id: string;
  txn_date: string;
  sequence: number;
  original_description: string;
  original_history: string | null;
  complement: string | null;
  external_id: string | null;
  amount: number;
  direction: "in" | "out";
  bank_balance: number | null;
  currency: string;
  source_ref: string | null;
  dedupe_hash: string;
  processing_status: "imported" | "review" | "duplicate" | "ignored";
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function sanitizeCurrency(value: string): string {
  const clean = value.trim().toUpperCase().slice(0, 3);
  return /^[A-Z]{3}$/.test(clean) ? clean : "BRL";
}

function sanitizeHex(value: string): string {
  const hex = value.replace(/[^a-fA-F0-9]/g, "").slice(0, 128);
  return hex.length >= 16 ? hex : hex.padEnd(16, "0");
}

function sanitizeDedupeHash(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 128);
  return clean.length >= 8 ? clean : clean.padEnd(8, "0");
}

export async function listImportBatches(
  entityId: string,
  ownerId: string,
): Promise<ImportBatchRecord[]> {
  const path = `entities/${entityId}/import_batches`;
  try {
    const q = query(
      collection(db, "entities", entityId, "import_batches"),
      where("ownerId", "==", ownerId),
    );
    const snap = await readAll(q);
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          entity_id: String(data["entityId"] ?? entityId),
          bank_account_id: String(data["bankAccountId"] ?? ""),
          file_name: String(data["fileName"] ?? ""),
          file_sha256: String(data["fileSha256"] ?? ""),
          format: (data["format"] as ImportBatchRecord["format"]) ?? "csv",
          parser_name: String(data["parserName"] ?? "manual_table"),
          detected_institution:
            typeof data["detectedInstitution"] === "string" ? data["detectedInstitution"] : null,
          period_start: typeof data["periodStart"] === "string" ? data["periodStart"] : null,
          period_end: typeof data["periodEnd"] === "string" ? data["periodEnd"] : null,
          opening_balance:
            typeof data["openingBalance"] === "number" ? data["openingBalance"] : null,
          closing_balance:
            typeof data["closingBalance"] === "number" ? data["closingBalance"] : null,
          computed_closing_balance:
            typeof data["computedClosingBalance"] === "number"
              ? data["computedClosingBalance"]
              : null,
          balance_diff: typeof data["balanceDiff"] === "number" ? data["balanceDiff"] : null,
          currency: String(data["currency"] ?? "BRL"),
          total_rows: Number(data["totalRows"] ?? 0),
          imported_count: Number(data["importedCount"] ?? 0),
          duplicate_count: Number(data["duplicateCount"] ?? 0),
          ignored_count: Number(data["ignoredCount"] ?? 0),
          status: (data["status"] as ImportBatchRecord["status"]) ?? "confirmed",
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listBankTransactions(
  entityId: string,
  ownerId: string,
  batch?: string,
): Promise<BankTransactionRecord[]> {
  const path = `entities/${entityId}/bank_transactions`;
  try {
    const q = query(
      collection(db, "entities", entityId, "bank_transactions"),
      where("ownerId", "==", ownerId),
    );
    const [snap, batches] = await Promise.all([
      readAll(batch ? query(q, where("batchId", "==", batch)) : q),
      batch ? Promise.resolve([]) : listImportBatches(entityId, ownerId),
    ]);
    const valid = new Set(batches.filter((b) => b.status === "confirmed").map((b) => b.id));
    return snap.docs
      .filter((d) => batch || valid.has(d.get("batchId")))
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          entity_id: String(data["entityId"] ?? entityId),
          bank_account_id: String(data["bankAccountId"] ?? ""),
          batch_id: String(data["batchId"] ?? ""),
          txn_date: String(data["txnDate"] ?? ""),
          sequence: Number(data["sequence"] ?? 0),
          original_description: String(data["originalDescription"] ?? ""),
          original_history:
            typeof data["originalHistory"] === "string" ? data["originalHistory"] : null,
          complement: typeof data["complement"] === "string" ? data["complement"] : null,
          external_id: typeof data["externalId"] === "string" ? data["externalId"] : null,
          amount: Number(data["amount"] ?? 0),
          direction: (data["direction"] === "out" ? "out" : "in") as "in" | "out",
          bank_balance: typeof data["bankBalance"] === "number" ? data["bankBalance"] : null,
          currency: String(data["currency"] ?? "BRL"),
          source_ref: typeof data["sourceRef"] === "string" ? data["sourceRef"] : null,
          dedupe_hash: String(data["dedupeHash"] ?? ""),
          processing_status:
            (data["processingStatus"] as BankTransactionRecord["processing_status"]) ?? "imported",
          notes: typeof data["notes"] === "string" ? data["notes"] : null,
          created_at: tsToIso(data["createdAt"]),
          updated_at: tsToIso(data["updatedAt"]),
        };
      })
      .sort((a, b) => b.txn_date.localeCompare(a.txn_date) || b.sequence - a.sequence);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export interface ConfirmStatementImportInput {
  bankAccountId: string;
  fileName: string;
  fileSha256: string;
  format: "pdf" | "csv" | "xls" | "xlsx" | "ofx";
  parserName: string;
  detectedInstitution: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  computedClosingBalance: number | null;
  balanceDiff: number | null;
  currency: string;
  totalRows: number;
  duplicateCount: number;
  ignoredCount: number;
  rows: Array<{
    txnDate: string;
    sequence: number;
    originalDescription: string;
    originalHistory: string | null;
    complement: string | null;
    externalId: string | null;
    amount: number;
    direction: "in" | "out";
    bankBalance: number | null;
    sourceRef: string | null;
    dedupeHash: string;
    processingStatus: "imported" | "review" | "duplicate" | "ignored";
  }>;
}

export async function confirmStatementImport(
  entityId: string,
  ownerId: string,
  input: ConfirmStatementImportInput,
): Promise<{ batchId: string; importedCount: number }> {
  if (!input.rows.length) throw Error("Selecione movimentos");
  const currency = sanitizeCurrency(input.currency);
  const key = JSON.stringify([
    input.bankAccountId,
    input.fileSha256,
    input.rows.map((r) => [r.sequence, r.dedupeHash, r.amount, r.txnDate]),
  ]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const batchId =
    "imp_" + Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, "0")).join("");
  const ref = doc(db, "entities", entityId, "import_batches", batchId);
  await runTransaction(db, async (t) => {
    const existing = await t.get(ref);
    if (existing.exists()) {
      if (!["failed", "processing"].includes(existing.get("status")))
        throw Error("Este lote já existe. Confira o histórico.");
      t.update(ref, { status: "processing", updatedAt: serverTimestamp() });
    } else
      t.set(ref, {
        entityId,
        ownerId,
        bankAccountId: input.bankAccountId,
        fileName: clip(input.fileName, 255) || "extrato",
        fileSha256: sanitizeHex(input.fileSha256),
        format: input.format,
        parserName: clip(input.parserName, 64) || "manual_table",
        detectedInstitution: clipNullable(input.detectedInstitution, 120),
        periodStart: clipNullable(input.periodStart, 20),
        periodEnd: clipNullable(input.periodEnd, 20),
        openingBalance: input.openingBalance,
        closingBalance: input.closingBalance,
        computedClosingBalance: input.computedClosingBalance,
        balanceDiff: input.balanceDiff,
        currency,
        totalRows: Math.max(0, Math.trunc(input.totalRows)),
        importedCount: 0,
        duplicateCount: Math.max(0, Math.trunc(input.duplicateCount)),
        ignoredCount: Math.max(0, Math.trunc(input.ignoredCount)),
        status: "processing",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
  });
  try {
    let offset = 0;
    while (offset < input.rows.length) {
      offset = await runTransaction(db, async (wb) => {
        const state = await wb.get(ref);
        if (state.get("status") === "confirmed") return input.rows.length;
        if (state.get("status") !== "processing") throw Error("Processamento interrompido");
        const start = Number(state.get("importedCount"));
        const slice = input.rows.slice(start, start + 300);
        for (const [index, row] of slice.entries()) {
          const txnId = batchId + "_" + (start + index);
          wb.set(doc(db, "entities", entityId, "bank_transactions", txnId), {
            entityId,
            ownerId,
            bankAccountId: input.bankAccountId,
            batchId,
            txnDate: row.txnDate,
            sequence: Math.max(0, Math.trunc(row.sequence)),
            originalDescription: clip(row.originalDescription, 300) || "Movimento bancário",
            originalHistory: clipNullable(row.originalHistory, 200),
            complement: clipNullable(row.complement, 300),
            externalId: clipNullable(row.externalId, 120),
            amount: cents(row.amount) / 100,
            amountCents: cents(row.amount),
            direction: row.direction,
            bankBalance: row.bankBalance !== null ? Number(row.bankBalance.toFixed(2)) : null,
            currency,
            sourceRef: clipNullable(row.sourceRef, 120),
            dedupeHash: sanitizeDedupeHash(row.dedupeHash),
            processingStatus: row.processingStatus,
            notes: null,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        const next = start + slice.length;
        wb.update(ref, {
          status: next === input.rows.length ? "confirmed" : "processing",
          importedCount: next,
          updatedAt: serverTimestamp(),
        });
        if (next === input.rows.length)
          audit(wb, entityId, ownerId, "Importação concluída", { lote: batchId });
        return next;
      });
    }
  } catch (err) {
    await runTransaction(db, async (t) => {
      const prev = await t.get(ref);
      if (prev.get("status") === "processing")
        t.update(ref, { status: "failed", updatedAt: serverTimestamp() });
    }).catch(() => {});
    throw err;
  }
  return { batchId, importedCount: input.rows.length };
}

export async function updateBankTransaction(
  entityId: string,
  txnId: string,
  input: {
    processingStatus?: "imported" | "review" | "duplicate" | "ignored";
    notes?: string | null;
  },
): Promise<void> {
  const path = `entities/${entityId}/bank_transactions/${txnId}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (input.processingStatus !== undefined) {
    payload["processingStatus"] = input.processingStatus;
  }
  if (input.notes !== undefined) {
    payload["notes"] = clipNullable(input.notes, 500);
  }
  try {
    await updateDoc(doc(db, "entities", entityId, "bank_transactions", txnId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

async function checkLinks(entityId: string, ownerId: string, ids: Set<string>) {
  const matches = await readAll(
    query(
      collection(db, "entities", entityId, "controls"),
      where("ownerId", "==", ownerId),
      where("kind", "==", "match"),
    ),
  );
  if (
    matches.docs.some(
      (m) =>
        !m.get("data.undone") &&
        String(m.get("data.bank"))
          .split(",")
          .some((id) => ids.has(id)),
    )
  )
    throw Error("Desconcilie o extrato antes da exclusão.");
  const links = await readAll(
    query(
      collection(db, "entities", entityId, "financial_transactions"),
      where("ownerId", "==", ownerId),
    ),
  );
  for (const row of links.docs) {
    if (!ids.has(row.get("bankTransactionId"))) continue;
    if (row.get("reconciliationStatus") === "reconciled")
      throw Error("Desconcilie o movimento antes de excluir.");
    if (row.get("accountingStatus") === "posted")
      throw Error("Estorne o lançamento antes de excluir.");
    throw Error(
      "Remova primeiro o vínculo em Movimentações financeiras. A classificação será perdida.",
    );
  }
}
export async function deleteBankTransaction(entityId: string, txnId: string) {
  const uid = auth.currentUser?.uid;
  if (!uid) throw Error("Sessão expirada");
  await checkLinks(entityId, uid, new Set([txnId]));
  const batch = writeBatch(db);
  batch.delete(doc(db, "entities", entityId, "bank_transactions", txnId));
  audit(batch, entityId, uid, "Exclusão de extrato", { movimento: txnId });
  await batch.commit();
}
export async function deleteImportBatchWithTransactions(
  entityId: string,
  ownerId: string,
  batchId: string,
) {
  const linked = await listBankTransactions(entityId, ownerId, batchId);
  await checkLinks(entityId, ownerId, new Set(linked.map((t) => t.id)));
  const ref = doc(db, "entities", entityId, "import_batches", batchId);
  const cutoff = await getDoc(controlRef(entityId, "period"));
  if (linked.some((l) => l.txn_date <= (cutoff.get("date") ?? "")))
    throw Error("Há movimentos em período encerrado");
  await runTransaction(db, async (t) => {
    const b = await t.get(ref);
    if (b.get("status") === "processing" && Date.now() - b.get("updatedAt").toMillis() < 120000)
      throw Error("Aguarde o processamento");
    t.update(ref, { status: "deleting", updatedAt: serverTimestamp() });
  });
  for (let i = 0; i < linked.length; i += 10) {
    const batch = writeBatch(db);
    for (const tx of linked.slice(i, i + 10))
      batch.delete(doc(db, "entities", entityId, "bank_transactions", tx.id));
    await batch.commit();
  }
  const batch = writeBatch(db);
  batch.delete(ref);
  audit(batch, entityId, ownerId, "Exclusão de lote", { lote: batchId });
  await batch.commit();
  return linked.length;
}
