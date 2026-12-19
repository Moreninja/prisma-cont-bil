import { useState, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useBankAccounts, useCategories } from "@/hooks/use-cadastros";
import {
  useFinancialTransactions,
  useJournalEntries,
  useJournalEntryLines,
  useFinancialSplits,
} from "@/hooks/use-financeiro";
import { useBankTransactions } from "@/hooks/use-extratos";
import { controls, saveControls, type Control } from "@/integrations/firebase/controls";
import { listContacts } from "@/integrations/firebase/db";
import { iso, ledger, balances, month } from "@/lib/books";
import { cents } from "@/lib/posting";
import { formatDecimal, parseMoneyInput } from "@/lib/format";
import { toast } from "sonner";

export const money = (value: number) => formatDecimal(value / 100);
export const readAmount = (value: string) => {
  const v = parseMoneyInput(value);
  if (!v) throw Error("Informe um valor válido");
  return cents(Number(v));
};
export const field = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
export function record(
  kind: string,
  name: string,
  date = iso(),
  amount = 0,
  data: Record<string, string> = {},
  id = kind + "_" + crypto.randomUUID(),
): Control {
  return { kind, id, name, date, amount, data };
}
export function useBooks(page: string) {
  const { user, entity, canEdit } = useEntity();
  const e = entity.id,
    u = user.uid;
  const client = useQueryClient();
  const a = useAccounts(e),
    b = useBankAccounts(e),
    c = useCategories(e),
    f = useFinancialTransactions(e),
    t = useBankTransactions(e),
    h = useJournalEntries(e),
    l = useJournalEntryLines(e),
    s = useFinancialSplits(e);
  const extra = useQuery({ queryKey: ["controls", e, u], queryFn: () => controls(e, u) });
  const contacts = useQuery({ queryKey: ["contacts", e, u], queryFn: () => listContacts(e, u) });
  const queries = [a, b, c, f, t, h, l, s, extra, contacts];
  const [busy, setBusy] = useState(false);
  const [start, setStart] = useState(
    iso().slice(0, page === "evolucao" || page === "dre" ? 4 : 7) +
      (page === "evolucao" || page === "dre" ? "-01-01" : "-01"),
  );
  const [end, setEnd] = useState(month(iso(), 0, 31));
  const items = extra.data ?? [];
  const byId = new Map(items.map((r) => [r.id, r]));
  const accounts = useMemo(() => a.data ?? [], [a.data]),
    banks = b.data ?? [],
    entries = useMemo(() => h.data ?? [], [h.data]),
    lines = useMemo(() => l.data ?? [], [l.data]);
  const book = useMemo(() => ledger(entries, lines), [entries, lines]);
  const trial = useMemo(
    () => balances(accounts, book.rows, start, end),
    [accounts, book, start, end],
  );
  const within = (d: string) => d >= start && d <= end;
  const run = async (fn: () => Promise<unknown>, message = "Alterações salvas") => {
    if (busy || !canEdit) return false;
    setBusy(true);
    try {
      await fn();
      toast.success(message);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao salvar");
      return false;
    } finally {
      await client.invalidateQueries();
      setBusy(false);
    }
  };
  const save = (rows: Control[], action: string) =>
    saveControls(
      e,
      u,
      rows.map((row) => ({ ...row, updated: row.updated ?? byId.get(row.id)?.updated ?? "" })),
      action,
    );
  return {
    e,
    u,
    entity,
    user,
    page,
    canEdit,
    busy,
    run,
    save,
    items,
    byId,
    accounts,
    banks,
    entries,
    lines,
    book,
    trial,
    start,
    end,
    setStart,
    setEnd,
    within,
    contacts: contacts.data ?? [],
    categories: c.data ?? [],
    transactions: t.data ?? [],
    financial: f.data ?? [],
    splits: s.data ?? [],
    loading: queries.some((q) => q.isPending),
    error: queries.find((q) => q.isError)?.error,
    analytic: accounts.filter((a) => a.account_type === "analytic" && a.is_active),
    period: book.rows.filter((r) => within(r.date)),
    accountById: new Map(accounts.map((a) => [a.id, a])),
  };
}
export type Books = ReturnType<typeof useBooks>;
export type Props = { x: Books };
