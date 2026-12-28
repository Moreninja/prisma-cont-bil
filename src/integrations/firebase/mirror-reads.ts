import { compareCodes } from "@/lib/accounts";
import {
  isEntityMirrorReady,
  isOperationalControl,
  readMirrorCollection,
} from "@/lib/local-mirror";
import {
  AGG_META_ID,
  AGG_MONTH_KIND,
  AGG_VERSION,
  buildMonthlyAggregatesFromLedger,
  detectMonthlyAggregatesDrift,
  parseMonthlyControlData,
} from "@/lib/monthly-aggregates";
import type {
  AccountRecord,
  BankAccountRecord,
  BankTransactionRecord,
  BankTransactionsFilterOptions,
  CategoryRecord,
  ContactRecord,
  ImportBatchRecord,
} from "@/integrations/firebase/db";
import type {
  ClassificationRuleRecord,
  FinancialSplitRecord,
  FinancialTransactionRecord,
  FinancialTransactionsScopeOptions,
  JournalEntriesFilterOptions,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import type { MonthlyAggregatesSnapshot } from "@/integrations/firebase/monthly-aggregates";
import {
  DEFAULT_PAGE_SIZE,
  type FirestoreCursor,
  type PageResult,
} from "@/integrations/firebase/query-utils";

/**
 * Local-mirror read adapters.
 * Each helper returns `null` when the local IndexedDB mirror is not yet initialized for `(uid, entityId)`
 * so callers can seamlessly fall back to Firestore (preserving compatibility with isolated unit tests).
 * When initialized, ALL reads are served from IndexedDB with ZERO Firestore reads!
 */

export async function readAccountsFromMirror(
  uid: string,
  entityId: string,
): Promise<AccountRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<AccountRecord>(uid, entityId, "chart_of_accounts");
  return [...rows].sort((a, b) => compareCodes(a.code, b.code));
}

export async function readBankAccountsFromMirror(
  uid: string,
  entityId: string,
): Promise<BankAccountRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<BankAccountRecord>(uid, entityId, "bank_accounts");
  return [...rows].sort(
    (a, b) =>
      a.institution_name.localeCompare(b.institution_name, "pt-BR") ||
      a.name.localeCompare(b.name, "pt-BR"),
  );
}

export async function readCategoriesFromMirror(
  uid: string,
  entityId: string,
): Promise<CategoryRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<CategoryRecord>(uid, entityId, "financial_categories");
  return [...rows].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

export async function readContactsFromMirror(
  uid: string,
  entityId: string,
): Promise<ContactRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<ContactRecord>(uid, entityId, "contacts");
  return [...rows].sort((a, b) => a.legal_name.localeCompare(b.legal_name, "pt-BR"));
}

export async function readClassificationRulesFromMirror(
  uid: string,
  entityId: string,
): Promise<ClassificationRuleRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<ClassificationRuleRecord>(
    uid,
    entityId,
    "classification_rules",
  );
  return [...rows].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name, "pt-BR"));
}

export async function readImportBatchesFromMirror(
  uid: string,
  entityId: string,
): Promise<ImportBatchRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<ImportBatchRecord>(uid, entityId, "import_batches");
  return [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function readBankTransactionsFromMirror(
  uid: string,
  entityId: string,
  options: BankTransactionsFilterOptions = {},
): Promise<BankTransactionRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const [rows, batches] = await Promise.all([
    readMirrorCollection<BankTransactionRecord>(uid, entityId, "bank_transactions"),
    options.batchId || options.confirmedBatchIds
      ? Promise.resolve<ImportBatchRecord[]>([])
      : readMirrorCollection<ImportBatchRecord>(uid, entityId, "import_batches"),
  ]);

  const validBatches = options.batchId
    ? null
    : (options.confirmedBatchIds ??
      new Set(batches.filter((b) => b.status === "confirmed").map((b) => b.id)));

  return rows
    .filter((t) => {
      if (options.batchId && t.batch_id !== options.batchId) return false;
      if (!options.batchId && validBatches && !validBatches.has(t.batch_id)) return false;
      if (options.bankAccountId && t.bank_account_id !== options.bankAccountId) return false;
      if (options.startDate && t.txn_date < options.startDate) return false;
      if (options.endDate && t.txn_date > options.endDate) return false;
      return true;
    })
    .sort(
      (a, b) =>
        b.txn_date.localeCompare(a.txn_date) || b.sequence - a.sequence || b.id.localeCompare(a.id),
    );
}

export async function readBankTransactionsPageFromMirror(
  uid: string,
  entityId: string,
  options: BankTransactionsFilterOptions & {
    pageSize?: number | undefined;
    cursor?: FirestoreCursor | null | undefined;
  } = {},
): Promise<PageResult<BankTransactionRecord> | null> {
  const all = await readBankTransactionsFromMirror(uid, entityId, options);
  if (all === null) return null;
  const pageSize = Math.max(1, Math.min(200, options.pageSize ?? DEFAULT_PAGE_SIZE));
  const startIndex =
    typeof options.cursor === "string"
      ? Math.max(0, all.findIndex((t) => t.id === options.cursor) + 1)
      : 0;
  const slice = all.slice(startIndex, startIndex + pageSize);
  const hasMore = startIndex + pageSize < all.length;
  return {
    items: slice,
    nextCursor: hasMore ? (slice.at(-1)?.id ?? null) : null,
    hasMore,
    totalCount: all.length,
    usedFallback: false,
  };
}

export async function readFinancialTransactionsFromMirror(
  uid: string,
  entityId: string,
  options: FinancialTransactionsScopeOptions = {},
): Promise<FinancialTransactionRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<FinancialTransactionRecord>(
    uid,
    entityId,
    "financial_transactions",
  );
  return rows
    .filter((f) => {
      if (options.bankAccountId && f.bank_account_id !== options.bankAccountId) return false;
      if (options.accountingStatus && f.accounting_status !== options.accountingStatus) {
        return false;
      }
      if (options.startDate && f.txn_date < options.startDate) return false;
      if (options.endDate && f.txn_date > options.endDate) return false;
      return true;
    })
    .sort(
      (a, b) => b.txn_date.localeCompare(a.txn_date) || b.created_at.localeCompare(a.created_at),
    );
}

export async function readFinancialSplitsFromMirror(
  uid: string,
  entityId: string,
  txnIds?: readonly string[],
): Promise<FinancialSplitRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<FinancialSplitRecord>(uid, entityId, "financial_splits");
  if (!txnIds) return rows;
  const idSet = new Set(txnIds.filter(Boolean));
  if (idSet.size === 0) return [];
  return rows.filter((s) => idSet.has(s.financial_transaction_id));
}

export async function readJournalEntriesFromMirror(
  uid: string,
  entityId: string,
  options: JournalEntriesFilterOptions = {},
): Promise<JournalEntryRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<JournalEntryRecord>(uid, entityId, "journal_entries");
  return rows
    .filter((e) => {
      if (options.status && e.status !== options.status) return false;
      if (options.origin && e.origin !== options.origin) return false;
      if (options.startDate && e.entry_date < options.startDate) return false;
      if (options.endDate && e.entry_date > options.endDate) return false;
      return true;
    })
    .sort(
      (a, b) =>
        b.entry_date.localeCompare(a.entry_date) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id),
    );
}

export async function readJournalEntriesByIdsFromMirror(
  uid: string,
  entityId: string,
  entryIds: readonly string[],
): Promise<JournalEntryRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const idSet = new Set(entryIds.filter(Boolean));
  if (idSet.size === 0) return [];
  const rows = await readMirrorCollection<JournalEntryRecord>(uid, entityId, "journal_entries");
  return rows.filter((e) => idSet.has(e.id));
}

export async function readJournalEntriesPageFromMirror(
  uid: string,
  entityId: string,
  options: JournalEntriesFilterOptions & {
    pageSize?: number | undefined;
    cursor?: FirestoreCursor | null | undefined;
  } = {},
): Promise<PageResult<JournalEntryRecord> | null> {
  const all = await readJournalEntriesFromMirror(uid, entityId, options);
  if (all === null) return null;
  const pageSize = Math.max(1, Math.min(200, options.pageSize ?? DEFAULT_PAGE_SIZE));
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
    usedFallback: false,
  };
}

export async function readJournalEntryLinesFromMirror(
  uid: string,
  entityId: string,
  filter?: { entryIds?: readonly string[]; accountId?: string },
): Promise<JournalEntryLineRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<JournalEntryLineRecord>(
    uid,
    entityId,
    "journal_entry_lines",
  );
  if (!filter) {
    return [...rows].sort((a, b) => a.line_no - b.line_no);
  }
  if (filter.entryIds) {
    const idSet = new Set(filter.entryIds.filter(Boolean));
    if (idSet.size === 0) return [];
    return rows.filter((l) => idSet.has(l.entry_id)).sort((a, b) => a.line_no - b.line_no);
  }
  if (filter.accountId) {
    return rows
      .filter((l) => l.account_id === filter.accountId)
      .sort((a, b) => a.line_no - b.line_no);
  }
  return [...rows].sort((a, b) => a.line_no - b.line_no);
}

export async function readJournalEntriesByAccountFromMirror(
  uid: string,
  entityId: string,
  accountId: string,
  options: JournalEntriesFilterOptions = {},
): Promise<JournalEntryRecord[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  if (!accountId) return [];
  const [lines, entries] = await Promise.all([
    readJournalEntryLinesFromMirror(uid, entityId, { accountId }),
    readJournalEntriesFromMirror(uid, entityId, options),
  ]);
  if (!lines || !entries) return null;
  const matchedEntryIds = new Set(lines.map((l) => l.entry_id));
  return entries.filter((e) => matchedEntryIds.has(e.id));
}

export async function readControlsFromMirror(
  uid: string,
  entityId: string,
  kinds?: readonly string[],
): Promise<Control[] | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const rows = await readMirrorCollection<Control>(uid, entityId, "controls");
  const operational = rows.filter((c) => isOperationalControl(c));
  if (!kinds || kinds.length === 0) return operational;
  const kindSet = new Set(kinds);
  return operational.filter((c) => kindSet.has(c.kind));
}

export async function readMonthlyAggregatesFromMirror(
  uid: string,
  entityId: string,
): Promise<MonthlyAggregatesSnapshot | null> {
  if (!(await isEntityMirrorReady(uid, entityId))) return null;
  const [entries, lines, controls] = await Promise.all([
    readMirrorCollection<JournalEntryRecord>(uid, entityId, "journal_entries"),
    readMirrorCollection<JournalEntryLineRecord>(uid, entityId, "journal_entry_lines"),
    readMirrorCollection<Control>(uid, entityId, "controls"),
  ]);

  // Compute canonical, 100% drift-free monthly aggregates directly from mirrored ledger records
  // (0 Firestore reads, 0 writes).
  const built = buildMonthlyAggregatesFromLedger(entries, lines);
  const storedMeta = controls.find((c) => c.id === AGG_META_ID) ?? null;
  let drift = null;

  if (storedMeta && storedMeta.data["version"] === AGG_VERSION) {
    const storedMonthControls = controls.filter((c) => c.kind === AGG_MONTH_KIND);
    const storedByMonth = parseMonthlyControlData(storedMonthControls);
    drift = detectMonthlyAggregatesDrift(built.byMonth, storedByMonth);
  }

  return {
    initialized: true,
    meta: storedMeta && storedMeta.data["version"] === AGG_VERSION ? storedMeta : built.metaControl,
    monthControls: built.monthControls,
    byMonth: built.byMonth,
    usedFallback: false,
    drift,
  };
}
