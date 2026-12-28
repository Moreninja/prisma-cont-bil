import type { InfiniteData, QueryClient, QueryKey } from "@tanstack/react-query";
import { writeCatalogCache, type CatalogKind } from "@/lib/catalog-cache";
import {
  applyDeltasToMonthControls,
  parseMonthlyControlData,
  type MonthlyAggregateDelta,
} from "@/lib/monthly-aggregates";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import type { MonthlyAggregatesSnapshot } from "@/integrations/firebase/monthly-aggregates";
import type { PageResult } from "@/integrations/firebase/query-utils";

export interface CatalogCacheMeta {
  uid: string;
  entityId: string;
  kind: CatalogKind;
}

/**
 * Surgically updates a cached catalog array in TanStack Query and mirrors the change to localStorage.
 */
export function patchCatalogList<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  updater: (prev: T[]) => T[],
  meta?: CatalogCacheMeta,
): void {
  const next = queryClient.setQueryData<T[]>(queryKey, (old) => {
    if (!old) return old;
    return updater(old);
  });
  if (meta && next) {
    writeCatalogCache(meta.uid, meta.entityId, meta.kind, next);
  }
}

export function upsertCatalogItem<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  item: T,
  sortFn?: (a: T, b: T) => number,
  meta?: CatalogCacheMeta,
): void {
  patchCatalogList<T>(
    queryClient,
    queryKey,
    (prev) => {
      const idx = prev.findIndex((x) => x.id === item.id);
      const list = idx >= 0 ? prev.map((x, i) => (i === idx ? item : x)) : [...prev, item];
      return sortFn ? [...list].sort(sortFn) : list;
    },
    meta,
  );
}

export function patchCatalogItemFields<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  id: string,
  patch: Partial<T>,
  sortFn?: (a: T, b: T) => number,
  meta?: CatalogCacheMeta,
): void {
  patchCatalogList<T>(
    queryClient,
    queryKey,
    (prev) => {
      const list = prev.map((item) => (item.id === id ? { ...item, ...patch } : item));
      return sortFn ? [...list].sort(sortFn) : list;
    },
    meta,
  );
}

export function removeCatalogItem<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  id: string,
  meta?: CatalogCacheMeta,
): void {
  patchCatalogList<T>(queryClient, queryKey, (prev) => prev.filter((item) => item.id !== id), meta);
}

/**
 * Surgically inserts or updates a chart account in TanStack Query + localStorage cache
 * sorted by accounting code, avoiding a full Firestore collection re-read.
 */
export function upsertAccountInCache<T extends { id: string; code: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  account: T,
  compareCodeFn: (a: string, b: string) => number,
  meta?: CatalogCacheMeta,
): void {
  upsertCatalogItem<T>(
    queryClient,
    queryKey,
    account,
    (a, b) => compareCodeFn(a.code, b.code),
    meta,
  );
}

/**
 * Surgically inserts or updates a financial category in TanStack Query + localStorage cache
 * sorted alphabetically by name, avoiding a full Firestore collection re-read.
 */
export function upsertCategoryInCache<T extends { id: string; name: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  category: T,
  meta?: CatalogCacheMeta,
): void {
  upsertCatalogItem<T>(
    queryClient,
    queryKey,
    category,
    (a, b) => a.name.localeCompare(b.name, "pt-BR"),
    meta,
  );
}

/**
 * Surgically inserts or updates a classification rule in TanStack Query + localStorage cache
 * sorted by priority then name, avoiding a full Firestore re-read.
 */
export function upsertRuleInCache<T extends { id: string; priority: number; name: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  rule: T,
  meta?: CatalogCacheMeta,
): void {
  upsertCatalogItem<T>(
    queryClient,
    queryKey,
    rule,
    (a, b) => a.priority - b.priority || a.name.localeCompare(b.name, "pt-BR"),
    meta,
  );
}

/**
 * Surgically removes a classification rule from TanStack Query + localStorage cache.
 */
export function removeRuleFromCache<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  id: string,
  meta?: CatalogCacheMeta,
): void {
  removeCatalogItem<T>(queryClient, queryKey, id, meta);
}

/**
 * Surgically patches updated Control rows into every cached `controls` query for the entity
 * without re-reading the entire `controls` collection from Firestore.
 */
export function patchControlsInCache(
  queryClient: QueryClient,
  entityId: string,
  rows: readonly Control[],
): void {
  if (rows.length === 0) return;
  const nowIso = new Date().toISOString();
  const normalized = rows.map((r) => ({ ...r, updated: r.updated || nowIso }));
  const byId = new Map(normalized.map((r) => [r.id, r]));

  queryClient.setQueriesData<Control[]>(
    {
      predicate: (q) =>
        (q.queryKey[0] === "controls" || q.queryKey[0] === "controls-by-kinds") &&
        q.queryKey[1] === entityId,
    },
    (old) => {
      if (!old) return old;
      const seen = new Set<string>();
      const updated = old.map((item) => {
        const replacement = byId.get(item.id);
        if (replacement) {
          seen.add(item.id);
          return replacement;
        }
        return item;
      });
      for (const row of normalized) {
        if (!seen.has(row.id)) {
          updated.push(row);
        }
      }
      return updated;
    },
  );
}

/**
 * Surgically patches a single item across both flat list queries and paginated InfiniteData queries.
 */
export function patchItemInFlatAndPagedCaches<T extends { id: string }>(
  queryClient: QueryClient,
  flatKeyPrefix: string,
  pagedKeyPrefix: string,
  entityId: string,
  id: string,
  updater: (item: T) => T | null,
): void {
  queryClient.setQueriesData<T[]>(
    {
      predicate: (q) => q.queryKey[0] === flatKeyPrefix && q.queryKey[1] === entityId,
    },
    (old) => {
      if (!old) return old;
      const out: T[] = [];
      for (const item of old) {
        if (item.id !== id) {
          out.push(item);
        } else {
          const next = updater(item);
          if (next) out.push(next);
        }
      }
      return out;
    },
  );

  queryClient.setQueriesData<InfiniteData<PageResult<T>>>(
    {
      predicate: (q) => q.queryKey[0] === pagedKeyPrefix && q.queryKey[1] === entityId,
    },
    (old) => {
      if (!old) return old;
      let removedDelta = 0;
      const pages = old.pages.map((page) => {
        const nextItems: T[] = [];
        for (const item of page.items) {
          if (item.id !== id) {
            nextItems.push(item);
          } else {
            const next = updater(item);
            if (next) nextItems.push(next);
            else removedDelta -= 1;
          }
        }
        return {
          ...page,
          items: nextItems,
          totalCount: page.totalCount !== null ? Math.max(0, page.totalCount + removedDelta) : null,
        };
      });
      return { ...old, pages };
    },
  );
}

const CATALOG_ROOT_KEYS = new Set([
  "accounts",
  "bank-accounts",
  "categories",
  "contacts",
  "classification-rules",
]);

/**
 * Invalidates ledger-derived queries (aggregates, journal entries/lines, financial txns, splits)
 * while preserving cached master-data catalogs (chart of accounts, bank accounts, categories).
 */
export async function invalidateLedgerDerivedCaches(
  queryClient: QueryClient,
  entityId: string,
  extraRootKeys: readonly string[] = [],
): Promise<void> {
  const targetRoots = new Set([
    "monthly-aggregates",
    "journal-entries",
    "journal-entries-page",
    "journal-entries-range",
    "journal-entries-by-account",
    "journal-entry-lines",
    "journal-entry-lines-by-ids",
    "journal-entry-lines-by-account",
    "financial-transactions",
    "financial-transactions-scoped",
    "financial-splits",
    "financial-splits-by-txns",
    ...extraRootKeys,
  ]);
  await queryClient.invalidateQueries({
    predicate: (q) => {
      const root = String(q.queryKey[0] ?? "");
      if (CATALOG_ROOT_KEYS.has(root)) return false;
      return targetRoots.has(root) && q.queryKey.includes(entityId);
    },
  });
}

function upsertById<T extends { id: string }>(
  list: readonly T[],
  incoming: readonly T[],
  sortFn?: (a: T, b: T) => number,
): T[] {
  if (incoming.length === 0) return [...list];
  const byId = new Map(incoming.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const next: T[] = [];
  for (const item of list) {
    const replacement = byId.get(item.id);
    if (replacement) {
      seen.add(item.id);
      next.push(replacement);
    } else {
      next.push(item);
    }
  }
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      next.push(item);
    }
  }
  return sortFn ? next.sort(sortFn) : next;
}

export interface RuleBatchCachePatchInput {
  financialTransactions: readonly FinancialTransactionRecord[];
  journalEntries: readonly JournalEntryRecord[];
  journalEntryLines: readonly JournalEntryLineRecord[];
  controls: readonly Control[];
  updatedAggMonthControls: readonly Control[];
  aggDeltas: readonly MonthlyAggregateDelta[];
  postedEntryCountDelta: number;
}

/**
 * Surgically updates all reconciliation, ledger, financial, control, and monthly-aggregate
 * TanStack Query caches in a single synchronous pass after applying classification rules,
 * causing ZERO Firestore re-reads of statements, ledger lines, or balances.
 */
export function patchRuleBatchResultInCache(
  queryClient: QueryClient,
  entityId: string,
  patch: RuleBatchCachePatchInput,
): void {
  // 1. Controls (matches, locks, and any updated agg_YYYY-MM controls)
  if (patch.controls.length > 0 || patch.updatedAggMonthControls.length > 0) {
    patchControlsInCache(queryClient, entityId, [
      ...patch.controls,
      ...patch.updatedAggMonthControls,
    ]);
  }

  // 2. Financial transactions (flat + scoped queries)
  if (patch.financialTransactions.length > 0) {
    const incomingFin = patch.financialTransactions;
    const incomingIds = new Set(incomingFin.map((f) => f.id));

    queryClient.setQueriesData<FinancialTransactionRecord[]>(
      {
        predicate: (q) => q.queryKey[0] === "financial-transactions" && q.queryKey[1] === entityId,
      },
      (old) =>
        old ? upsertById(old, incomingFin, (a, b) => b.txn_date.localeCompare(a.txn_date)) : old,
    );

    for (const q of queryClient.getQueryCache().findAll({
      predicate: (query) =>
        query.queryKey[0] === "financial-transactions-scoped" && query.queryKey[1] === entityId,
    })) {
      const bankAccountId = String(q.queryKey[2] ?? "");
      const startDate = String(q.queryKey[3] ?? "");
      const endDate = String(q.queryKey[4] ?? "");
      const accountingStatus = String(q.queryKey[5] ?? "");

      queryClient.setQueryData<FinancialTransactionRecord[]>(q.queryKey, (old) => {
        if (!old) return old;
        const matching = incomingFin.filter((f) => {
          if (bankAccountId && f.bank_account_id !== bankAccountId) return false;
          if (startDate && f.txn_date < startDate) return false;
          if (endDate && f.txn_date > endDate) return false;
          if (accountingStatus && f.accounting_status !== accountingStatus) return false;
          return true;
        });
        const pruned = accountingStatus
          ? old.filter((f) => !incomingIds.has(f.id) || matching.some((m) => m.id === f.id))
          : old;
        return upsertById(pruned, matching, (a, b) => b.txn_date.localeCompare(a.txn_date));
      });
    }
  }

  // 3. Journal entries (flat + range queries)
  if (patch.journalEntries.length > 0) {
    const incomingEntries = patch.journalEntries;

    queryClient.setQueriesData<JournalEntryRecord[]>(
      {
        predicate: (q) => q.queryKey[0] === "journal-entries" && q.queryKey[1] === entityId,
      },
      (old) =>
        old
          ? upsertById(old, incomingEntries, (a, b) => b.entry_date.localeCompare(a.entry_date))
          : old,
    );

    for (const q of queryClient.getQueryCache().findAll({
      predicate: (query) =>
        query.queryKey[0] === "journal-entries-range" && query.queryKey[1] === entityId,
    })) {
      const startDate = String(q.queryKey[2] ?? "");
      const endDate = String(q.queryKey[3] ?? "");
      const status = String(q.queryKey[4] ?? "");
      const origin = String(q.queryKey[5] ?? "");

      queryClient.setQueryData<JournalEntryRecord[]>(q.queryKey, (old) => {
        if (!old) return old;
        const matching = incomingEntries.filter((e) => {
          if (startDate && e.entry_date < startDate) return false;
          if (endDate && e.entry_date > endDate) return false;
          if (status && e.status !== status) return false;
          if (origin && e.origin !== origin) return false;
          return true;
        });
        return upsertById(old, matching, (a, b) => b.entry_date.localeCompare(a.entry_date));
      });
    }
  }

  // 4. Journal entry lines (flat + per-account queries)
  if (patch.journalEntryLines.length > 0) {
    const incomingLines = patch.journalEntryLines;

    queryClient.setQueriesData<JournalEntryLineRecord[]>(
      {
        predicate: (q) => q.queryKey[0] === "journal-entry-lines" && q.queryKey[1] === entityId,
      },
      (old) => (old ? upsertById(old, incomingLines) : old),
    );

    for (const q of queryClient.getQueryCache().findAll({
      predicate: (query) =>
        query.queryKey[0] === "journal-entry-lines-by-account" && query.queryKey[1] === entityId,
    })) {
      const accountId = String(q.queryKey[2] ?? "");
      if (!accountId) continue;
      const matching = incomingLines.filter((l) => l.account_id === accountId);
      if (matching.length === 0) continue;
      queryClient.setQueryData<JournalEntryLineRecord[]>(q.queryKey, (old) =>
        old ? upsertById(old, matching) : old,
      );
    }
  }

  // 5. Monthly aggregates snapshot (update in-memory balances without re-reading controls)
  if (patch.aggDeltas.length > 0 || patch.updatedAggMonthControls.length > 0) {
    queryClient.setQueryData<MonthlyAggregatesSnapshot>(["monthly-aggregates", entityId], (old) => {
      if (!old || !old.initialized) return old;
      const nextMonthControls =
        patch.updatedAggMonthControls.length > 0
          ? upsertById(old.monthControls, patch.updatedAggMonthControls)
          : applyDeltasToMonthControls(old.monthControls, patch.aggDeltas).updatedControls.length >
              0
            ? upsertById(
                old.monthControls,
                applyDeltasToMonthControls(old.monthControls, patch.aggDeltas).updatedControls,
              )
            : old.monthControls;
      return {
        ...old,
        monthControls: nextMonthControls,
        byMonth: parseMonthlyControlData(nextMonthControls),
        meta: old.meta
          ? {
              ...old.meta,
              amount: Math.max(0, old.meta.amount + patch.postedEntryCountDelta),
              updated: new Date().toISOString(),
            }
          : old.meta,
      };
    });
  }

  // 6. Mark inactive paginated journal views stale without firing any network refetch now
  void queryClient.invalidateQueries({
    predicate: (q) => {
      const root = String(q.queryKey[0] ?? "");
      return (
        (root === "journal-entries-page" ||
          root === "journal-entries-by-account" ||
          root === "journal-entry-lines-by-ids") &&
        q.queryKey.includes(entityId)
      );
    },
    refetchType: "none",
  });
}

export interface AutoReconcileCachePatchInput {
  controls: readonly Control[];
  financialStatusUpdates: ReadonlyArray<{
    id: string;
    reconciliation_status: "reconciled" | "pending";
  }>;
}

/**
 * Surgically patches controls and financial reconciliation_status in cache after
 * automatic reconciliation (or batch undo), causing ZERO post-run Firestore re-reads.
 */
export function patchAutoReconcileResultInCache(
  queryClient: QueryClient,
  entityId: string,
  patch: AutoReconcileCachePatchInput,
): void {
  if (patch.controls.length > 0) {
    patchControlsInCache(queryClient, entityId, patch.controls);
  }
  if (patch.financialStatusUpdates.length > 0) {
    const statusById = new Map(
      patch.financialStatusUpdates.map((u) => [u.id, u.reconciliation_status]),
    );
    const nowIso = new Date().toISOString();
    queryClient.setQueriesData<FinancialTransactionRecord[]>(
      {
        predicate: (q) =>
          (q.queryKey[0] === "financial-transactions" ||
            q.queryKey[0] === "financial-transactions-scoped") &&
          q.queryKey[1] === entityId,
      },
      (old) => {
        if (!old) return old;
        let changed = false;
        const next = old.map((f) => {
          const nextStatus = statusById.get(f.id);
          if (!nextStatus || f.reconciliation_status === nextStatus) return f;
          changed = true;
          return { ...f, reconciliation_status: nextStatus, updated_at: nowIso };
        });
        return changed ? next : old;
      },
    );
  }
}

export interface JournalCounterpartCachePatchInput {
  updatedLines: ReadonlyArray<{
    lineId: string;
    oldAccountId: string;
    newAccountId: string;
  }>;
  syncedFinancialCategory: {
    txnId: string;
    categoryId: string;
  } | null;
  aggDeltas: readonly MonthlyAggregateDelta[];
  updatedAggMonthControls: readonly Control[] | null;
}

/**
 * Surgically patches journal entry lines, linked financial transaction category (if synced),
 * and monthly aggregate balances after a counterpart-only edit with ZERO redundant Firestore reads.
 */
export function patchJournalCounterpartInCache(
  queryClient: QueryClient,
  entityId: string,
  patch: JournalCounterpartCachePatchInput,
): void {
  const nowIso = new Date().toISOString();

  if (patch.updatedLines.length > 0) {
    const newAccountByLineId = new Map(patch.updatedLines.map((u) => [u.lineId, u.newAccountId]));
    const applyLines = (old: JournalEntryLineRecord[] | undefined) => {
      if (!old) return old;
      let changed = false;
      const next = old.map((line) => {
        const nextAcc = newAccountByLineId.get(line.id);
        if (!nextAcc || line.account_id === nextAcc) return line;
        changed = true;
        return { ...line, account_id: nextAcc, updated_at: nowIso };
      });
      return changed ? next : old;
    };

    queryClient.setQueriesData<JournalEntryLineRecord[]>(
      {
        predicate: (q) =>
          (q.queryKey[0] === "journal-entry-lines" ||
            q.queryKey[0] === "journal-entry-lines-by-ids") &&
          q.queryKey[1] === entityId,
      },
      applyLines,
    );
  }

  if (patch.syncedFinancialCategory) {
    const { txnId, categoryId } = patch.syncedFinancialCategory;
    queryClient.setQueriesData<FinancialTransactionRecord[]>(
      {
        predicate: (q) =>
          (q.queryKey[0] === "financial-transactions" ||
            q.queryKey[0] === "financial-transactions-scoped") &&
          q.queryKey[1] === entityId,
      },
      (old) => {
        if (!old) return old;
        let changed = false;
        const next = old.map((f) => {
          if (f.id !== txnId || f.category_id === categoryId) return f;
          changed = true;
          return { ...f, category_id: categoryId, updated_at: nowIso };
        });
        return changed ? next : old;
      },
    );
  }

  const controls = patch.updatedAggMonthControls ?? [];
  if (controls.length > 0) {
    patchControlsInCache(queryClient, entityId, controls);
  }

  if (patch.aggDeltas.length > 0 || controls.length > 0) {
    queryClient.setQueryData<MonthlyAggregatesSnapshot>(["monthly-aggregates", entityId], (old) => {
      if (!old || !old.initialized) return old;
      const nextMonthControls =
        controls.length > 0
          ? upsertById(old.monthControls, controls)
          : applyDeltasToMonthControls(old.monthControls, patch.aggDeltas).updatedControls.length >
              0
            ? upsertById(
                old.monthControls,
                applyDeltasToMonthControls(old.monthControls, patch.aggDeltas).updatedControls,
              )
            : old.monthControls;
      return {
        ...old,
        monthControls: nextMonthControls,
        byMonth: parseMonthlyControlData(nextMonthControls),
        meta: old.meta ? { ...old.meta, updated: nowIso } : old.meta,
      };
    });
  }

  // Mark per-account queries stale without triggering immediate background reads
  void queryClient.invalidateQueries({
    predicate: (q) => {
      const root = String(q.queryKey[0] ?? "");
      return (
        (root === "journal-entries-by-account" || root === "journal-entry-lines-by-account") &&
        q.queryKey.includes(entityId)
      );
    },
    refetchType: "none",
  });
}
