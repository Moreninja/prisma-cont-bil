import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import {
  listBankAccounts,
  listCategories,
  listChartAccounts,
  type AccountRecord,
  type BankAccountRecord,
  type CategoryRecord,
} from "@/integrations/firebase/db";
import {
  readAccountsFromMirror,
  readBankAccountsFromMirror,
  readCategoriesFromMirror,
} from "@/integrations/firebase/mirror-reads";
import {
  CATALOG_GC_TIME_MS,
  CATALOG_QUERY_STALE_TIME_MS,
  readCatalogCache,
  writeCatalogCache,
} from "@/lib/catalog-cache";

export type Account = AccountRecord;
export type BankAccount = BankAccountRecord;
export type Category = CategoryRecord;

export const keys = {
  accounts: (entityId: string) => ["accounts", entityId] as const,
  bankAccounts: (entityId: string) => ["bank-accounts", entityId] as const,
  categories: (entityId: string) => ["categories", entityId] as const,
};

type QueryToggle = { enabled?: boolean | undefined };

function useSafeAuth() {
  try {
    return useAuth();
  } catch {
    return null;
  }
}

export function useAccounts(entityId: string, options?: QueryToggle) {
  const auth = useSafeAuth();
  const uid = auth?.user?.uid ?? "";
  const authReady = auth?.authReady ?? false;
  const enabled = (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId);
  const cached = enabled ? readCatalogCache<AccountRecord[]>(uid, entityId, "accounts") : null;
  return useQuery({
    queryKey: keys.accounts(entityId),
    enabled,
    staleTime: CATALOG_QUERY_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    ...(cached ? { initialData: cached.data, initialDataUpdatedAt: cached.updatedAt } : {}),
    queryFn: async () => {
      const mirrored = await readAccountsFromMirror(uid, entityId);
      if (mirrored !== null) {
        writeCatalogCache(uid, entityId, "accounts", mirrored);
        return mirrored;
      }
      const data = await listChartAccounts(entityId, uid);
      writeCatalogCache(uid, entityId, "accounts", data);
      return data;
    },
  });
}

export function useBankAccounts(entityId: string, options?: QueryToggle) {
  const auth = useSafeAuth();
  const uid = auth?.user?.uid ?? "";
  const authReady = auth?.authReady ?? false;
  const enabled = (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId);
  const cached = enabled
    ? readCatalogCache<BankAccountRecord[]>(uid, entityId, "bank-accounts")
    : null;
  return useQuery({
    queryKey: keys.bankAccounts(entityId),
    enabled,
    staleTime: CATALOG_QUERY_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    ...(cached ? { initialData: cached.data, initialDataUpdatedAt: cached.updatedAt } : {}),
    queryFn: async () => {
      const mirrored = await readBankAccountsFromMirror(uid, entityId);
      if (mirrored !== null) {
        writeCatalogCache(uid, entityId, "bank-accounts", mirrored);
        return mirrored;
      }
      const data = await listBankAccounts(entityId, uid);
      writeCatalogCache(uid, entityId, "bank-accounts", data);
      return data;
    },
  });
}

export function useCategories(entityId: string, options?: QueryToggle) {
  const auth = useSafeAuth();
  const uid = auth?.user?.uid ?? "";
  const authReady = auth?.authReady ?? false;
  const enabled = (options?.enabled ?? true) && authReady && Boolean(uid) && Boolean(entityId);
  const cached = enabled ? readCatalogCache<CategoryRecord[]>(uid, entityId, "categories") : null;
  return useQuery({
    queryKey: keys.categories(entityId),
    enabled,
    staleTime: CATALOG_QUERY_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    ...(cached ? { initialData: cached.data, initialDataUpdatedAt: cached.updatedAt } : {}),
    queryFn: async () => {
      const mirrored = await readCategoriesFromMirror(uid, entityId);
      if (mirrored !== null) {
        writeCatalogCache(uid, entityId, "categories", mirrored);
        return mirrored;
      }
      const data = await listCategories(entityId, uid);
      writeCatalogCache(uid, entityId, "categories", data);
      return data;
    },
  });
}
