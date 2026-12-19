import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryRecord,
  JournalEntryLineRecord,
} from "@/integrations/firebase/accounting-db";
import { cents } from "./posting";
import { compareCodes } from "./accounts";

export const iso = (date = new Date()) =>
  new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
export function month(date: string, n = 0, day?: number) {
  const d = new Date(date.slice(0, 7) + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n + 1, 0);
  d.setUTCDate(Math.min(d.getUTCDate(), day ?? Number(date.slice(8, 10))));
  return d.toISOString().slice(0, 10);
}
export function months(start: string, end: string) {
  const dates: string[] = [];
  for (let d = start.slice(0, 7) + "-01"; d <= end; d = month(d, 1)) dates.push(d.slice(0, 7));
  return dates;
}
export function sum<T>(rows: readonly T[], f: (item: T) => number) {
  return rows.reduce((a, b) => a + f(b), 0);
}
export function ledger(entries: JournalEntryRecord[], lines: JournalEntryLineRecord[]) {
  const byEntry = new Map(
    entries.filter((e) => e.status === "posted" || e.status === "reversed").map((e) => [e.id, e]),
  );
  const totals = new Map<string, [number, number]>();
  const rows = lines.flatMap((l) => {
    const e = byEntry.get(l.entry_id);
    if (!e) return [];
    const debit = cents(l.debit),
      credit = cents(l.credit);
    const totalsForEntry = totals.get(e.id) ?? [0, 0];
    totalsForEntry[0] += debit;
    totalsForEntry[1] += credit;
    totals.set(e.id, totalsForEntry);
    return [{ ...l, debit, credit, value: debit - credit, date: e.entry_date, entry: e }];
  });
  const invalid = [...byEntry.values()].filter((e) => {
    const [d, c] = totals.get(e.id) ?? [0, 0];
    return !d || d !== c || d !== cents(e.total_debit) || c !== cents(e.total_credit);
  });
  return {
    invalid,
    rows: rows.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.entry.id.localeCompare(b.entry.id) ||
        a.line_no - b.line_no,
    ),
  };
}
export type Line = ReturnType<typeof ledger>["rows"][number];
export function balances(accounts: AccountRecord[], lines: Line[], start: string, end: string) {
  const map = new Map(
    accounts.map((account) => [
      account.id,
      { account, opening: 0, debit: 0, credit: 0, balance: 0, ids: new Set([account.id]) },
    ]),
  );
  for (const l of lines) {
    const row = map.get(l.account_id);
    if (!row || l.date > end) continue;
    if (l.date < start || (l.entry.origin === "opening" && l.date === start))
      row.opening += l.value;
    else {
      row.debit += l.debit;
      row.credit += l.credit;
    }
    row.balance += l.value;
  }
  for (const row of map.values()) {
    if (row.account.account_type !== "analytic") continue;
    let parent = row.account.parent_id;
    const visited = new Set([row.account.id]);
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const group = map.get(parent);
      if (!group) break;
      group.ids.add(row.account.id);
      group.opening += row.opening;
      group.debit += row.debit;
      group.credit += row.credit;
      group.balance += row.balance;
      parent = group.account.parent_id;
    }
  }
  return [...map.values()].sort((a, b) => compareCodes(a.account.code, b.account.code));
}

// A bounded subset search for suggestions only. Larger groups remain selectable manually.
export function combination(items: { id: string; value: number }[], target: number) {
  const sums = new Map<number, string[]>([[0, []]]);
  if (target === 0) return [];
  for (const item of items.slice(0, 40)) {
    if (Math.sign(item.value) !== Math.sign(target)) continue;
    for (const [v, ids] of [...sums]) {
      const next = v + item.value;
      if (next === target) return [...ids, item.id];
      if (Math.abs(next) < Math.abs(target) && !sums.has(next) && sums.size < 12000)
        sums.set(next, [...ids, item.id]);
    }
  }
  return [];
}
