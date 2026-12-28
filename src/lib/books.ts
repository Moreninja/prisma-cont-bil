import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryRecord,
  JournalEntryLineRecord,
} from "@/integrations/firebase/accounting-db";
import { cents } from "./posting";
import { compareCodes } from "./accounts";

export const iso = (date = new Date()) =>
  new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const monthNum = Number(value.slice(5, 7));
  const dayNum = Number(value.slice(8, 10));
  if (year < 1900 || year > 2200 || monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, monthNum - 1, dayNum));
  return (
    dt.getUTCFullYear() === year && dt.getUTCMonth() === monthNum - 1 && dt.getUTCDate() === dayNum
  );
}
export function month(date: string, n = 0, day?: number) {
  if (!isValidIsoDate(date)) return "";
  const year = Number(date.slice(0, 4));
  const monthNum = Number(date.slice(5, 7));
  const dayNum = Number(date.slice(8, 10));
  const d = new Date(Date.UTC(year, monthNum - 1, 1));
  d.setUTCMonth(d.getUTCMonth() + n + 1, 0);
  d.setUTCDate(Math.min(d.getUTCDate(), day ?? dayNum));
  return d.toISOString().slice(0, 10);
}
export function months(start: string, end: string) {
  if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) return [];
  const dates: string[] = [];
  for (let d = start.slice(0, 7) + "-01"; d && d <= end && dates.length < 1200; d = month(d, 1)) {
    dates.push(d.slice(0, 7));
  }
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

/**
 * Excludes matched reversed + reversal entry pairs when BOTH sides are present in `rows`.
 * Preserves unpaired entries (e.g. a cross-period reversal) so period totals stay accurate.
 */
export function filterReversedPairs<T extends Line>(rows: readonly T[]): T[] {
  const entriesById = new Map<string, JournalEntryRecord>();
  for (const row of rows) {
    entriesById.set(row.entry.id, row.entry);
  }
  const cancelledPairIds = new Set<string>();
  for (const entry of entriesById.values()) {
    if (entry.status === "reversed" && entry.reversed_by && entriesById.has(entry.reversed_by)) {
      cancelledPairIds.add(entry.id);
      cancelledPairIds.add(entry.reversed_by);
    } else if (entry.origin === "reversal" && entry.reversal_of) {
      const orig = entriesById.get(entry.reversal_of);
      if (orig && orig.status === "reversed") {
        cancelledPairIds.add(entry.id);
        cancelledPairIds.add(orig.id);
      }
    }
  }
  return rows.filter((row) => !cancelledPairIds.has(row.entry.id));
}

export interface NetResultSummary {
  /** Net revenue (integer cents >= 0): sum of analytic result accounts with net credit balance */
  revenue: number;
  /** Net expenses (integer cents >= 0): sum of absolute values of analytic result accounts with net debit balance */
  expense: number;
  /** Net accounting result (integer cents): revenue - expense */
  net: number;
  /** Net balance per analytic result account (credit - debit in integer cents) */
  byAccount: Map<string, number>;
  /** Effective result lines after excluding matched reversed+reversal pairs */
  lines: Line[];
}

/**
 * Computes net Revenues, Expenses, and Result for Dashboard and DRE:
 * 1. Filters to result accounts (`nature === 4`), excluding opening/closing entries.
 * 2. Excludes matched reversed+reversal pairs within the period.
 * 3. Aggregates net balance per analytic account so credits/refunds on expense accounts
 *    reduce expenses instead of inflating revenue (and vice versa).
 */
export function summarizeResult(
  rows: readonly Line[],
  accountById: ReadonlyMap<string, AccountRecord>,
): NetResultSummary {
  const resultRows = rows.filter(
    (l) =>
      accountById.get(l.account_id)?.nature === 4 &&
      !["opening", "closing"].includes(l.entry.origin),
  );
  const effectiveLines = filterReversedPairs(resultRows);
  const byAccount = new Map<string, number>();
  for (const l of effectiveLines) {
    byAccount.set(l.account_id, (byAccount.get(l.account_id) ?? 0) - l.value);
  }
  let revenue = 0;
  let expense = 0;
  for (const balance of byAccount.values()) {
    if (balance > 0) revenue += balance;
    else if (balance < 0) expense += -balance;
  }
  return {
    revenue,
    expense,
    net: revenue - expense,
    byAccount,
    lines: effectiveLines,
  };
}
