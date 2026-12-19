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

export type Account = AccountRecord;
export type BankAccount = BankAccountRecord;
export type Category = CategoryRecord;

export const keys = {
  accounts: (entityId: string) => ["accounts", entityId] as const,
  bankAccounts: (entityId: string) => ["bank-accounts", entityId] as const,
  categories: (entityId: string) => ["categories", entityId] as const,
};

export function useAccounts(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: keys.accounts(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listChartAccounts(entityId, uid),
  });
}

export function useBankAccounts(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: keys.bankAccounts(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listBankAccounts(entityId, uid),
  });
}

export function useCategories(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: keys.categories(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listCategories(entityId, uid),
  });
}
