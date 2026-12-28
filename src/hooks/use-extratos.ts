import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import {
  listBankTransactions,
  listBankTransactionsPage,
  listBankTransactionsScoped,
  listImportBatches,
  type BankTransactionRecord,
  type BankTransactionsFilterOptions,
  type ImportBatchRecord,
} from "@/integrations/firebase/db";
import { DEFAULT_PAGE_SIZE, type FirestoreCursor } from "@/integrations/firebase/query-utils";
import {
  readBankTransactionsFromMirror,
  readBankTransactionsPageFromMirror,
  readImportBatchesFromMirror,
} from "@/integrations/firebase/mirror-reads";

export type ImportBatch = ImportBatchRecord;
export type BankTransaction = BankTransactionRecord;

export const extratosKeys = {
  batches: (entityId: string) => ["import-batches", entityId] as const,
  transactions: (entityId: string) => ["bank-transactions", entityId] as const,
  transactionsScoped: (entityId: string, scope: BankTransactionsFilterOptions) =>
    [
      "bank-transactions-scoped",
      entityId,
      scope.bankAccountId ?? "",
      scope.batchId ?? "",
      scope.startDate ?? "",
      scope.endDate ?? "",
    ] as const,
  transactionsPage: (entityId: string, scope: BankTransactionsFilterOptions, pageSize: number) =>
    [
      "bank-transactions-page",
      entityId,
      scope.bankAccountId ?? "",
      scope.batchId ?? "",
      scope.startDate ?? "",
      scope.endDate ?? "",
      pageSize,
    ] as const,
};

type QueryToggle = { enabled?: boolean | undefined };

export function useImportBatches(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: extratosKeys.batches(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const mirrored = await readImportBatchesFromMirror(uid, entityId);
      if (mirrored !== null) return mirrored;
      return listImportBatches(entityId, uid);
    },
  });
}

export function useBankTransactions(entityId: string, options?: QueryToggle) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: extratosKeys.transactions(entityId),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readBankTransactionsFromMirror(uid, entityId);
      if (mirrored !== null) return mirrored;
      return listBankTransactions(entityId, uid);
    },
  });
}

export function useBankTransactionsScoped(
  entityId: string,
  scope: BankTransactionsFilterOptions,
  options?: QueryToggle,
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: extratosKeys.transactionsScoped(entityId, scope),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    queryFn: async () => {
      const mirrored = await readBankTransactionsFromMirror(uid, entityId, scope);
      if (mirrored !== null) return mirrored;
      return listBankTransactionsScoped(entityId, uid, scope);
    },
  });
}

export function useBankTransactionsInfinite(
  entityId: string,
  scope: BankTransactionsFilterOptions,
  options?: QueryToggle & { pageSize?: number | undefined },
) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  const pageSize = options?.pageSize ?? DEFAULT_PAGE_SIZE;
  return useInfiniteQuery({
    queryKey: extratosKeys.transactionsPage(entityId, scope, pageSize),
    enabled: (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId),
    initialPageParam: null as FirestoreCursor | null,
    queryFn: async ({ pageParam }: { pageParam: FirestoreCursor | null }) => {
      const mirrored = await readBankTransactionsPageFromMirror(uid, entityId, {
        ...scope,
        pageSize,
        cursor: pageParam,
      });
      if (mirrored !== null) return mirrored;
      return listBankTransactionsPage(entityId, uid, {
        ...scope,
        pageSize,
        cursor: pageParam,
        includeTotalCount: pageParam === null,
      });
    },
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
  });
}
