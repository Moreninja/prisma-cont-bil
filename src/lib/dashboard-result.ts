import type { AccountRecord } from "@/integrations/firebase/db";
import { compareCodes } from "@/lib/accounts";
import { summarizeResult, type Line } from "@/lib/books";
import { summarizeResultFromAggregates, type MonthlyAggregateMap } from "@/lib/monthly-aggregates";

export interface TopResultExpenseItem {
  id: string;
  code: string;
  name: string;
  /** Net expense in integer cents (`debit - credit > 0`) for the active period only */
  value: number;
}

export interface MonthlyResultPoint {
  ym: string;
  /** Net revenues in integer cents for that calendar month (clamped to `endDate`) */
  revenue: number;
  /** Net expenses in integer cents for that calendar month (clamped to `endDate`) */
  expense: number;
  /** Net result (`revenue - expense`) in integer cents */
  net: number;
}

function monthEndClamped(ym: string, clampEnd: string): string {
  const [yStr, mStr] = ym.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  if (!y || !m) return clampEnd;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const candidate = `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`;
  return candidate > clampEnd ? clampEnd : candidate;
}

/**
 * Builds the "Maiores despesas" ranking strictly from the period's accounting result (`nature === 4`),
 * using net movement `debit - credit` (no prior balance, no opening/closing entries, no transfers).
 *
 * `resultByAccount` follows the convention of `summarizeResult` / `summarizeResultFromAggregates`:
 * `credit - debit` in integer cents, so net expenses have negative entries (`-bal > 0`).
 */
export function buildTopResultExpenses(
  resultByAccount: ReadonlyMap<string, number>,
  accountById: ReadonlyMap<string, AccountRecord>,
): TopResultExpenseItem[] {
  const items: TopResultExpenseItem[] = [];
  for (const [accountId, creditMinusDebit] of resultByAccount.entries()) {
    const netExpense = -creditMinusDebit;
    if (netExpense <= 0) continue;
    const acc = accountById.get(accountId);
    if (!acc || acc.nature !== 4) continue;
    items.push({
      id: acc.id,
      code: acc.code,
      name: acc.description,
      value: netExpense,
    });
  }
  return items.sort((a, b) => b.value - a.value || compareCodes(a.code, b.code));
}

/**
 * Builds monthly net revenues and net expenses for each `YYYY-MM` in `monthKeys`,
 * strictly from accounting result accounts (`nature === 4`, normal entries only —
 * excluding prior balances, opening/closing entries, and inter-account transfers).
 */
export function buildMonthlyResultSeries(params: {
  monthKeys: readonly string[];
  endDate: string;
  accountById: ReadonlyMap<string, AccountRecord>;
  aggByMonth: MonthlyAggregateMap | null;
  bookRows: readonly Line[];
  boundaryRows?: readonly Line[];
}): MonthlyResultPoint[] {
  const { monthKeys, endDate, accountById, aggByMonth, bookRows, boundaryRows = [] } = params;

  return monthKeys.map((ym) => {
    const monthStart = `${ym}-01`;
    const monthEnd = monthEndClamped(ym, endDate);
    if (monthEnd < monthStart) {
      return { ym, revenue: 0, expense: 0, net: 0 };
    }

    if (aggByMonth) {
      const summary = summarizeResultFromAggregates(
        accountById,
        aggByMonth,
        monthStart,
        monthEnd,
        boundaryRows,
      );
      return {
        ym,
        revenue: summary.revenue,
        expense: summary.expense,
        net: summary.net,
      };
    }

    const monthLines = bookRows.filter((l) => l.date >= monthStart && l.date <= monthEnd);
    const summary = summarizeResult(monthLines, accountById);
    return {
      ym,
      revenue: summary.revenue,
      expense: summary.expense,
      net: summary.net,
    };
  });
}
