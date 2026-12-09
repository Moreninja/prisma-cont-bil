import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";
import { compareCodes } from "@/lib/accounts";

export type Account = Tables<"chart_of_accounts">;
export type BankAccount = Tables<"bank_accounts">;
export type Contact = Tables<"contacts">;
export type Category = Tables<"financial_categories">;

export const keys = {
  accounts: (entityId: string) => ["accounts", entityId] as const,
  bankAccounts: (entityId: string) => ["bank-accounts", entityId] as const,
  contacts: (entityId: string) => ["contacts", entityId] as const,
  categories: (entityId: string) => ["categories", entityId] as const,
};

const PAGE = 1000;

export function useAccounts(entityId: string) {
  return useQuery({
    queryKey: keys.accounts(entityId),
    queryFn: async () => {
      const all: Account[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("chart_of_accounts")
          .select("*")
          .eq("entity_id", entityId)
          .order("code")
          .range(from, from + PAGE - 1);
        if (error) throw error;
        all.push(...data);
        if (data.length < PAGE) break;
      }
      return all.sort((a, b) => compareCodes(a.code, b.code));
    },
  });
}

export function useBankAccounts(entityId: string) {
  return useQuery({
    queryKey: keys.bankAccounts(entityId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("bank_accounts")
        .select("*")
        .eq("entity_id", entityId)
        .order("institution_name")
        .order("name")
        .range(0, PAGE - 1);
      if (error) throw error;
      return data;
    },
  });
}

export function useContacts(entityId: string) {
  return useQuery({
    queryKey: keys.contacts(entityId),
    queryFn: async () => {
      const all: Contact[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("contacts")
          .select("*")
          .eq("entity_id", entityId)
          .order("legal_name")
          .range(from, from + PAGE - 1);
        if (error) throw error;
        all.push(...data);
        if (data.length < PAGE) break;
      }
      return all;
    },
  });
}

export function useCategories(entityId: string) {
  return useQuery({
    queryKey: keys.categories(entityId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("financial_categories")
        .select("*")
        .eq("entity_id", entityId)
        .order("name")
        .range(0, PAGE - 1);
      if (error) throw error;
      return data;
    },
  });
}
