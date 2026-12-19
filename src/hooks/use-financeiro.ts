import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import {
  listClassificationRules,
  listFinancialSplits,
  listFinancialTransactions,
  listJournalEntries,
  listJournalEntryLines,
  type ClassificationRuleRecord,
  type FinancialSplitRecord,
  type FinancialTransactionRecord,
  type JournalEntryLineRecord,
  type JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

export type ClassificationRule = ClassificationRuleRecord;
export type FinancialTransaction = FinancialTransactionRecord;
export type FinancialSplit = FinancialSplitRecord;
export type JournalEntry = JournalEntryRecord;
export type JournalEntryLine = JournalEntryLineRecord;

export const financeiroKeys = {
  rules: (entityId: string) => ["classification-rules", entityId] as const,
  financialTxns: (entityId: string) => ["financial-transactions", entityId] as const,
  splits: (entityId: string) => ["financial-splits", entityId] as const,
  journalEntries: (entityId: string) => ["journal-entries", entityId] as const,
  journalLines: (entityId: string) => ["journal-entry-lines", entityId] as const,
};

export function useClassificationRules(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.rules(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listClassificationRules(entityId, uid),
  });
}

export function useFinancialTransactions(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.financialTxns(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listFinancialTransactions(entityId, uid),
  });
}

export function useFinancialSplits(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.splits(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listFinancialSplits(entityId, uid),
  });
}

export function useJournalEntries(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalEntries(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listJournalEntries(entityId, uid),
  });
}

export function useJournalEntryLines(entityId: string) {
  const { user, authReady } = useAuth();
  const uid = user?.uid ?? "";
  return useQuery({
    queryKey: financeiroKeys.journalLines(entityId),
    enabled: authReady && Boolean(uid) && Boolean(entityId),
    queryFn: () => listJournalEntryLines(entityId, uid),
  });
}
