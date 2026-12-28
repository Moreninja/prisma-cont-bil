import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import {
  listClassificationRules,
  listFinancialSplits,
  listFinancialSplitsByTxnIds,
  listFinancialTransactions,
  listFinancialTransactionsScoped,
  listJournalEntries,
  listJournalEntriesByAccountInRange,
  listJournalEntriesByIds,
  listJournalEntriesInRange,
  listJournalEntriesPage,
  listJournalEntryLines,
  listJournalEntryLinesByAccount,
  listJournalEntryLinesByEntryIds,
  type ClassificationRuleRecord,
  type FinancialSplitRecord,
  type FinancialTransactionRecord,
  type FinancialTransactionsScopeOptions,
  type JournalEntriesFilterOptions,
  type JournalEntryLineRecord,
  type JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import {
  loadMonthlyAggregates,
  rebuildMonthlyAggregatesFromData,
  type MonthlyAggregatesSnapshot,
} from "@/integrations/firebase/monthly-aggregates";
import { DEFAULT_PAGE_SIZE, type FirestoreCursor } from "@/integrations/firebase/query-utils";
import {
  readClassificationRulesFromMirror,
  readFinancialSplitsFromMirror,
  readFinancialTransactionsFromMirror,
  readJournalEntriesByAccountFromMirror,
  readJournalEntriesByIdsFromMirror,
  readJournalEntriesFromMirror,
  readJournalEntriesPageFromMirror,
  readJournalEntryLinesFromMirror,
  readMonthlyAggregatesFromMirror,
} from "@/integrations/firebase/mirror-reads";
import { isBrowserOnline } from "@/lib/connectivity";
import {
  CATALOG_GC_TIME_MS,
  CATALOG_QUERY_STALE_TIME_MS,
  readCatalogCache,
  writeCatalogCache,
} from "@/lib/catalog-cache";

export type ClassificationRule = ClassificationRuleRecord;
export type FinancialTransaction = FinancialTransactionRecord;
export type FinancialSplit = FinancialSplitRecord;
export type JournalEntry = JournalEntryRecord;
export type JournalEntryLine = JournalEntryLineRecord;

export const financeiroKeys = {
  rules: (entityId: string) => ["classification-rules", entityId] as const,
  financialTxns: (entityId: string) => ["financial-transactions", entityId] as const,
  financialTxnsScoped: (entityId: string, scope: FinancialTransactionsScopeOptions) =>
    [
      "financial-transactions-scoped",
      entityId,
      scope.bankAccountId ?? "",
      scope.startDate ?? "",
      scope.endDate ?? "",
      scope.accountingStatus ?? "",
    ] as const,
  splits: (entityId: string) => ["financial-splits", entityId] as const,
  splitsByTxns: (entityId: string, txnIdsKey: string) =>
    ["financial-splits-by-txns", entityId, txnIdsKey] as const,
  journalEntries: (entityId: string) => ["journal-entries", entityId] as const,
  journalEntriesRange: (entityId: string, scope: JournalEntriesFilterOptions) =>
    [
      "journal-entries-range",
      entityId,
      scope.startDate ?? "",
      scope.endDate ?? "",
      scope.status ?? "",
      scope.origin ?? "",
    ] as const,
  journalEntriesPage: (entityId: string, scope: JournalEntriesFilterOptions, pageSize: number) =>
    [
      "journal-entries-page",
      entityId,
      scope.startDate ?? "",
      scope.endDate ?? "",
      scope.status ?? "",
      scope.origin ?? "",
      pageSize,
    ] as const,
  journalEntriesByAccount: (
    entityId: string,
    accountId: string,
    scope: JournalEntriesFilterOptions,
  ) =>
    [
      "journal-entries-by-account",
      entityId,
      accountId,
      scope.startDate ?? "",
      scope.endDate ?? "",
      scope.status ?? "",
      scope.origin ?? "",
    ] as const,
  journalEntriesByIds: (entityId: string, idsKey: string) =>
    ["journal-entries-by-ids", entityId, idsKey] as const,
  journalLines: (entityId: string) => ["journal-entry-lines", entityId] as const,
  journalLinesByEntryIds: (entityId: string, idsKey: string) =>
    ["journal-entry-lines-by-ids", entityId, idsKey] as const,
  journalLinesByAccount: (entityId: string, accountId: string) =>
    ["journal-entry-lines-by-account", entityId, accountId] as const,
  monthlyAggregates: (entityId: string) => ["monthly-aggregates", entityId] as const,
};

type QueryToggle = { enabled?: boolean | undefined };

export function useClassificationRules(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const enabled = (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId);
  const cached = enabled
    ? readCatalogCache<ClassificationRuleRecord[]>(uid, entityId, "rules")
    : null;
  return useQuery({
    queryKey: financeiroKeys.rules(entityId),
    enabled,
    staleTime: CATALOG_QUERY_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    ...(cached ? { initialData: cached.data, initialDataUpdatedAt: cached.updatedAt } : {}),
    queryFn: async () => {
      const mirrored = await readClassificationRulesFromMirror(uid, entityId);
      if (mirrored !== null) {
        writeCatalogCache(uid, entityId, "rules", mirrored);
        return mirrored;
      }
      const data = await listClassificationRules(entityId, uid);
      writeCatalogCache(uid, entityId, "rules", data);
      return data;
    },
  });
}

export function useFinancialTransactions(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.financialTxns(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readFinancialTransactionsFromMirror(uid, entityId);
      if (mirrored !== null) return mirrored;
      return listFinancialTransactions(entityId, uid);
    },
  });
}

export function useFinancialTransactionsScoped(
  entityId: string,
  scope: FinancialTransactionsScopeOptions,
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.financialTxnsScoped(entityId, scope),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readFinancialTransactionsFromMirror(uid, entityId, scope);
      if (mirrored !== null) return mirrored;
      return listFinancialTransactionsScoped(entityId, uid, scope);
    },
  });
}

export function useFinancialSplits(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.splits(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readFinancialSplitsFromMirror(uid, entityId);
      if (mirrored !== null) return mirrored;
      return listFinancialSplits(entityId, uid);
    },
  });
}

export function useFinancialSplitsByTxnIds(
  entityId: string,
  txnIds: readonly string[],
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const sortedIds = [...new Set(txnIds.filter(Boolean))].sort();
  const key = sortedIds.join(",");
  return useQuery({
    queryKey: financeiroKeys.splitsByTxns(entityId, key),
    enabled:
      (options?.enabled ?? true) &&
      authReady &&
      Boolean(uid) &&
      Boolean(entityId) &&
      sortedIds.length > 0,
    queryFn: async () => {
      const mirrored = await readFinancialSplitsFromMirror(uid, entityId, sortedIds);
      if (mirrored !== null) return mirrored;
      return listFinancialSplitsByTxnIds(entityId, uid, sortedIds);
    },
  });
}

export function useJournalEntries(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalEntries(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readJournalEntriesFromMirror(uid, entityId);
      if (mirrored !== null) return mirrored;
      return listJournalEntries(entityId, uid);
    },
  });
}

export function useJournalEntriesInRange(
  entityId: string,
  scope: JournalEntriesFilterOptions,
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalEntriesRange(entityId, scope),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readJournalEntriesFromMirror(uid, entityId, scope);
      if (mirrored !== null) return mirrored;
      return listJournalEntriesInRange(entityId, uid, scope);
    },
  });
}

export function useJournalEntriesInfinite(
  entityId: string,
  scope: JournalEntriesFilterOptions,
  options?: QueryToggle & { pageSize?: number | undefined },
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const pageSize = options?.pageSize ?? DEFAULT_PAGE_SIZE;
  return useInfiniteQuery({
    queryKey: financeiroKeys.journalEntriesPage(entityId, scope, pageSize),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    initialPageParam: null as FirestoreCursor | null,
    queryFn: async ({ pageParam }: { pageParam: FirestoreCursor | null }) => {
      const mirrored = await readJournalEntriesPageFromMirror(uid, entityId, {
        ...scope,
        pageSize,
        cursor: pageParam,
      });
      if (mirrored !== null) return mirrored;
      return listJournalEntriesPage(entityId, uid, {
        ...scope,
        pageSize,
        cursor: pageParam,
        includeTotalCount: pageParam === null,
      });
    },
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
  });
}

export function useJournalEntriesByAccountScoped(
  entityId: string,
  accountId: string,
  scope: JournalEntriesFilterOptions,
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalEntriesByAccount(entityId, accountId, scope),
    enabled:
      (options?.enabled ?? true) &&
      authReady &&
      Boolean(uid) &&
      Boolean(entityId) &&
      Boolean(accountId),
    queryFn: async () => {
      const mirrored = await readJournalEntriesByAccountFromMirror(uid, entityId, accountId, scope);
      if (mirrored !== null) return mirrored;
      return listJournalEntriesByAccountInRange(entityId, uid, accountId, scope);
    },
  });
}

export function useJournalEntriesByIds(
  entityId: string,
  entryIds: readonly string[],
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const sortedIds = [...new Set(entryIds.filter(Boolean))].sort();
  const idsKey = sortedIds.join(",");
  return useQuery({
    queryKey: financeiroKeys.journalEntriesByIds(entityId, idsKey),
    enabled:
      (options?.enabled ?? true) &&
      authReady &&
      Boolean(uid) &&
      Boolean(entityId) &&
      sortedIds.length > 0,
    queryFn: async () => {
      const mirrored = await readJournalEntriesByIdsFromMirror(uid, entityId, sortedIds);
      if (mirrored !== null) return mirrored;
      return listJournalEntriesByIds(entityId, uid, sortedIds);
    },
  });
}

export function useJournalEntryLines(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalLines(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readJournalEntryLinesFromMirror(uid, entityId);
      if (mirrored !== null) return mirrored;
      return listJournalEntryLines(entityId, uid);
    },
  });
}

export function useJournalEntryLinesByEntryIds(
  entityId: string,
  entryIds: readonly string[],
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const sortedIds = [...new Set(entryIds.filter(Boolean))].sort();
  const idsKey = sortedIds.join(",");
  return useQuery({
    queryKey: financeiroKeys.journalLinesByEntryIds(entityId, idsKey),
    enabled:
      (options?.enabled ?? true) &&
      authReady &&
      Boolean(uid) &&
      Boolean(entityId) &&
      sortedIds.length > 0,
    queryFn: async () => {
      const mirrored = await readJournalEntryLinesFromMirror(uid, entityId, {
        entryIds: sortedIds,
      });
      if (mirrored !== null) return mirrored;
      return listJournalEntryLinesByEntryIds(entityId, uid, sortedIds);
    },
  });
}

export function useJournalEntryLinesByAccount(
  entityId: string,
  accountId: string,
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalLinesByAccount(entityId, accountId),
    enabled:
      (options?.enabled ?? true) &&
      authReady &&
      Boolean(uid) &&
      Boolean(entityId) &&
      Boolean(accountId),
    queryFn: async () => {
      const mirrored = await readJournalEntryLinesFromMirror(uid, entityId, { accountId });
      if (mirrored !== null) return mirrored;
      return listJournalEntryLinesByAccount(entityId, uid, accountId);
    },
  });
}

/**
 * Loads monthly account balance aggregates (`agg_meta` + `agg_YYYY-MM` controls).
 * When the local IndexedDB mirror is initialized, reads with 0 Firestore requests.
 * If `agg_meta` does not exist yet on first visit, automatically runs a one-time bootstrap
 * from the ledger (or computes in-memory when offline / read-only viewer).
 */
export function useMonthlyAggregates(
  entityId: string,
  options?: QueryToggle & { autoBootstrap?: boolean | undefined },
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const autoBootstrap = options?.autoBootstrap ?? true;
  return useQuery<MonthlyAggregatesSnapshot>({
    queryKey: financeiroKeys.monthlyAggregates(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const mirrored = await readMonthlyAggregatesFromMirror(uid, entityId);
      if (mirrored !== null) {
        if (mirrored.initialized || !autoBootstrap) {
          return mirrored;
        }
        const [mirrorEntries, mirrorLines] = await Promise.all([
          readJournalEntriesFromMirror(uid, entityId),
          readJournalEntryLinesFromMirror(uid, entityId),
        ]);
        if (mirrorEntries && mirrorLines) {
          if (isBrowserOnline()) {
            try {
              return await rebuildMonthlyAggregatesFromData(
                entityId,
                uid,
                mirrorEntries,
                mirrorLines,
              );
            } catch (err) {
              console.warn("[monthly-aggregates] Auto-bootstrap write skipped:", err);
            }
          }
          const { buildMonthlyAggregatesFromLedger } = await import("@/lib/monthly-aggregates");
          const built = buildMonthlyAggregatesFromLedger(mirrorEntries, mirrorLines);
          return {
            initialized: true,
            meta: built.metaControl,
            monthControls: built.monthControls,
            byMonth: built.byMonth,
            usedFallback: true,
          };
        }
      }

      const snap = await loadMonthlyAggregates(entityId, uid);
      if (snap.initialized || !autoBootstrap) {
        return snap;
      }
      // One-time automatic bootstrap from existing posted entries & lines
      const [entries, lines] = await Promise.all([
        listJournalEntries(entityId, uid),
        listJournalEntryLines(entityId, uid),
      ]);
      try {
        return await rebuildMonthlyAggregatesFromData(entityId, uid, entries, lines);
      } catch (err) {
        // Fallback for read-only viewers who cannot write agg_* controls: compute in memory
        const { buildMonthlyAggregatesFromLedger } = await import("@/lib/monthly-aggregates");
        const built = buildMonthlyAggregatesFromLedger(entries, lines);
        console.warn("[monthly-aggregates] Auto-bootstrap write skipped (viewer/rules):", err);
        return {
          initialized: true,
          meta: built.metaControl,
          monthControls: built.monthControls,
          byMonth: built.byMonth,
          usedFallback: true,
        };
      }
    },
  });
}

export async function rebuildEntityMonthlyAggregates(
  entityId: string,
  ownerId: string,
): Promise<MonthlyAggregatesSnapshot> {
  const [mirrorEntries, mirrorLines] = await Promise.all([
    readJournalEntriesFromMirror(ownerId, entityId),
    readJournalEntryLinesFromMirror(ownerId, entityId),
  ]);
  const [entries, lines] =
    mirrorEntries !== null && mirrorLines !== null
      ? [mirrorEntries, mirrorLines]
      : await Promise.all([
          listJournalEntries(entityId, ownerId),
          listJournalEntryLines(entityId, ownerId),
        ]);
  return rebuildMonthlyAggregatesFromData(entityId, ownerId, entries, lines);
}
