import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import {
  listBankTransactions,
  listImportBatches,
  type BankTransactionRecord,
  type ImportBatchRecord,
} from "@/integrations/firebase/db";

export type ImportBatch = ImportBatchRecord;
export type BankTransaction = BankTransactionRecord;

export const extratosKeys = {
  batches: (entityId: string) => ["import-batches", entityId] as const,
  transactions: (entityId: string) => ["bank-transactions", entityId] as const,
};

export function useImportBatches(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: extratosKeys.batches(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listImportBatches(entityId, uid),
  });
}

export function useBankTransactions(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: extratosKeys.transactions(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listBankTransactions(entityId, uid),
  });
}
