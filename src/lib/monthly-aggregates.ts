import type { Control } from "@/integrations/firebase/controls";
import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import { compareCodes } from "@/lib/accounts";
import {
  filterReversedPairs,
  isValidIsoDate,
  month,
  type Line,
  type NetResultSummary,
} from "@/lib/books";
import { cents } from "@/lib/posting";

export const AGG_META_ID = "agg_meta";
export const AGG_META_KIND = "agg_meta";
export const AGG_MONTH_KIND = "agg_month";
export const AGG_VERSION = "1";
/** Stay well below firestore.rules controls `data.size() <= 1000` limit */
export const AGG_SHARD_KEY_LIMIT = 450;

export interface AccountMonthBucket {
  /** Normal entries (not opening on day 1, not closing) */
  normalDebit: number;
  normalCredit: number;
  /** Opening entries dated on day 01 (treated as opening balance when period starts on day 01) */
  openingDebit: number;
  openingCredit: number;
  /** Closing entries or non-day-01 opening entries (excluded from DRE/result, included in trial period) */
  closingDebit: number;
  closingCredit: number;
}

export type MonthlyAggregateMap = Map<string, Map<string, AccountMonthBucket>>;

export interface MonthlyAggregateDelta {
  month: string; // YYYY-MM
  entryDate: string; // YYYY-MM-DD
  accountId: string;
  origin: JournalEntryRecord["origin"];
  /** Signed integer cents (+ for create/post, - for permanent deletion) */
  debitCents: number;
  /** Signed integer cents (+ for create/post, - for permanent deletion) */
  creditCents: number;
}

export interface TrialBalanceRow {
  account: AccountRecord;
  opening: number;
  debit: number;
  credit: number;
  balance: number;
  ids: Set<string>;
}

function emptyBucket(): AccountMonthBucket {
  return {
    normalDebit: 0,
    normalCredit: 0,
    openingDebit: 0,
    openingCredit: 0,
    closingDebit: 0,
    closingCredit: 0,
  };
}

function isBucketZero(b: AccountMonthBucket): boolean {
  return (
    b.normalDebit === 0 &&
    b.normalCredit === 0 &&
    b.openingDebit === 0 &&
    b.openingCredit === 0 &&
    b.closingDebit === 0 &&
    b.closingCredit === 0
  );
}

function bucketKind(
  origin: JournalEntryRecord["origin"],
  entryDate: string,
): "normal" | "opening" | "closing" {
  if (origin === "opening" && entryDate.endsWith("-01")) return "opening";
  if (origin === "closing" || origin === "opening") return "closing";
  return "normal";
}

export function isMonthStart(isoDate: string): boolean {
  return isValidIsoDate(isoDate) && isoDate.endsWith("-01");
}

export function isMonthEnd(isoDate: string): boolean {
  if (!isValidIsoDate(isoDate)) return false;
  return month(isoDate, 0, 31) === isoDate;
}

export function isFullMonthRange(start: string, end: string): boolean {
  return isMonthStart(start) && isMonthEnd(end) && start <= end;
}

/**
 * Returns the 0, 1, or 2 boundary months (`YYYY-MM`) that are NOT covered completely
 * by `[start, end]`, meaning day-level lines only need to be fetched for those boundary months.
 */
export function getPartialBoundaryMonths(start: string, end: string): string[] {
  if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) return [];
  const startYm = start.slice(0, 7);
  const endYm = end.slice(0, 7);
  const partial: string[] = [];
  if (!isMonthStart(start)) partial.push(startYm);
  if (!isMonthEnd(end) && !partial.includes(endYm)) partial.push(endYm);
  return partial;
}

export function aggMonthControlId(ym: string, shardIndex = 0): string {
  const safeYm = ym.replace(/[^0-9-]/g, "");
  return shardIndex === 0 ? `agg_${safeYm}` : `agg_${safeYm}_p${shardIndex + 1}`;
}

export function parsePair(raw: string): [number, number] {
  const sep = raw.indexOf(":");
  if (sep < 0) return [0, 0];
  const d = Number.parseInt(raw.slice(0, sep), 10);
  const c = Number.parseInt(raw.slice(sep + 1), 10);
  return [Number.isFinite(d) ? d : 0, Number.isFinite(c) ? c : 0];
}

export function parseMonthlyControlData(controls: readonly Control[]): MonthlyAggregateMap {
  const byMonth: MonthlyAggregateMap = new Map();
  for (const ctrl of controls) {
    if (ctrl.kind !== AGG_MONTH_KIND) continue;
    const ym = ctrl.date.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    let accMap = byMonth.get(ym);
    if (!accMap) {
      accMap = new Map();
      byMonth.set(ym, accMap);
    }
    for (const [key, raw] of Object.entries(ctrl.data)) {
      if (key.startsWith("_")) continue;
      const prefix = key.slice(0, 2);
      const accountId = key.slice(2);
      if (!accountId) continue;
      if (prefix !== "a_" && prefix !== "o_" && prefix !== "c_") continue;
      const [d, c] = parsePair(raw);
      if (d === 0 && c === 0) continue;
      const bucket = accMap.get(accountId) ?? emptyBucket();
      if (prefix === "a_") {
        bucket.normalDebit += d;
        bucket.normalCredit += c;
      } else if (prefix === "o_") {
        bucket.openingDebit += d;
        bucket.openingCredit += c;
      } else {
        bucket.closingDebit += d;
        bucket.closingCredit += c;
      }
      accMap.set(accountId, bucket);
    }
  }
  return byMonth;
}

export function serializeMonthToControls(
  ym: string,
  accMap: ReadonlyMap<string, AccountMonthBucket>,
  existingShardCount = 1,
): Control[] {
  const entries: Array<[string, string]> = [];
  const sortedAccountIds = [...accMap.keys()].sort();
  for (const accountId of sortedAccountIds) {
    const b = accMap.get(accountId)!;
    if (b.normalDebit !== 0 || b.normalCredit !== 0) {
      entries.push([`a_${accountId}`, `${b.normalDebit}:${b.normalCredit}`]);
    }
    if (b.openingDebit !== 0 || b.openingCredit !== 0) {
      entries.push([`o_${accountId}`, `${b.openingDebit}:${b.openingCredit}`]);
    }
    if (b.closingDebit !== 0 || b.closingCredit !== 0) {
      entries.push([`c_${accountId}`, `${b.closingDebit}:${b.closingCredit}`]);
    }
  }

  const neededShards = Math.max(
    existingShardCount,
    Math.ceil(entries.length / AGG_SHARD_KEY_LIMIT),
    1,
  );
  const controlsOut: Control[] = [];
  for (let shard = 0; shard < neededShards; shard++) {
    const slice = entries.slice(shard * AGG_SHARD_KEY_LIMIT, (shard + 1) * AGG_SHARD_KEY_LIMIT);
    const data: Record<string, string> = {
      _v: AGG_VERSION,
      _ym: ym,
      _shard: String(shard),
    };
    for (const [k, v] of slice) {
      data[k] = v;
    }
    controlsOut.push({
      id: aggMonthControlId(ym, shard),
      kind: AGG_MONTH_KIND,
      name: `Resumo mensal ${ym}${shard > 0 ? ` (${shard + 1})` : ""}`,
      date: `${ym}-01`,
      amount: slice.length,
      data,
    });
  }
  return controlsOut;
}

export function buildDeltasFromEntriesAndLines(
  entries: readonly JournalEntryRecord[],
  lines: readonly JournalEntryLineRecord[],
  sign: 1 | -1,
): MonthlyAggregateDelta[] {
  const postedById = new Map<string, JournalEntryRecord>();
  for (const e of entries) {
    if (e.status === "posted" || e.status === "reversed") {
      postedById.set(e.id, e);
    }
  }
  const deltas: MonthlyAggregateDelta[] = [];
  for (const l of lines) {
    const entry = postedById.get(l.entry_id);
    if (!entry || !/^\d{4}-\d{2}-\d{2}$/.test(entry.entry_date)) continue;
    const d = cents(l.debit) * sign;
    const c = cents(l.credit) * sign;
    if (d === 0 && c === 0) continue;
    deltas.push({
      month: entry.entry_date.slice(0, 7),
      entryDate: entry.entry_date,
      accountId: l.account_id,
      origin: entry.origin,
      debitCents: d,
      creditCents: c,
    });
  }
  return deltas;
}

export function buildMonthlyAggregatesFromLedger(
  entries: readonly JournalEntryRecord[],
  lines: readonly JournalEntryLineRecord[],
  nowIso = new Date().toISOString(),
): {
  byMonth: MonthlyAggregateMap;
  monthControls: Control[];
  metaControl: Control;
} {
  const deltas = buildDeltasFromEntriesAndLines(entries, lines, 1);
  const byMonth: MonthlyAggregateMap = new Map();
  for (const delta of deltas) {
    let accMap = byMonth.get(delta.month);
    if (!accMap) {
      accMap = new Map();
      byMonth.set(delta.month, accMap);
    }
    const bucket = accMap.get(delta.accountId) ?? emptyBucket();
    const kind = bucketKind(delta.origin, delta.entryDate);
    if (kind === "opening") {
      bucket.openingDebit += delta.debitCents;
      bucket.openingCredit += delta.creditCents;
    } else if (kind === "closing") {
      bucket.closingDebit += delta.debitCents;
      bucket.closingCredit += delta.creditCents;
    } else {
      bucket.normalDebit += delta.debitCents;
      bucket.normalCredit += delta.creditCents;
    }
    if (isBucketZero(bucket)) {
      accMap.delete(delta.accountId);
    } else {
      accMap.set(delta.accountId, bucket);
    }
  }

  const monthsSorted = [...byMonth.keys()].sort();
  const monthControls: Control[] = [];
  for (const ym of monthsSorted) {
    const accMap = byMonth.get(ym)!;
    monthControls.push(...serializeMonthToControls(ym, accMap, 1));
  }

  const postedCount = entries.filter(
    (e) => e.status === "posted" || e.status === "reversed",
  ).length;

  const metaControl: Control = {
    id: AGG_META_ID,
    kind: AGG_META_KIND,
    name: "Metadados de saldos agregados",
    date: nowIso.slice(0, 10),
    amount: postedCount,
    data: {
      version: AGG_VERSION,
      syncedAt: nowIso,
      months: monthsSorted.join(","),
      monthDocCount: String(monthControls.length),
    },
  };

  return { byMonth, monthControls, metaControl };
}

/**
 * Applies signed integer-cent deltas onto existing `agg_month` controls and returns ONLY
 * the updated month control docs (plus updated `byMonth` map).
 */
export function applyDeltasToMonthControls(
  existingControls: readonly Control[],
  deltas: readonly MonthlyAggregateDelta[],
): {
  updatedControls: Control[];
  affectedMonths: string[];
  byMonth: MonthlyAggregateMap;
} {
  const byMonth = parseMonthlyControlData(existingControls);
  const existingShardsByMonth = new Map<string, number>();
  for (const ctrl of existingControls) {
    if (ctrl.kind !== AGG_MONTH_KIND) continue;
    const ym = ctrl.date.slice(0, 7);
    existingShardsByMonth.set(ym, (existingShardsByMonth.get(ym) ?? 0) + 1);
  }

  const touchedMonths = new Set<string>();
  for (const delta of deltas) {
    if (!/^\d{4}-\d{2}$/.test(delta.month)) continue;
    if (delta.debitCents === 0 && delta.creditCents === 0) continue;
    touchedMonths.add(delta.month);
    let accMap = byMonth.get(delta.month);
    if (!accMap) {
      accMap = new Map();
      byMonth.set(delta.month, accMap);
    }
    const bucket = accMap.get(delta.accountId) ?? emptyBucket();
    const kind = bucketKind(delta.origin, delta.entryDate);
    if (kind === "opening") {
      bucket.openingDebit += delta.debitCents;
      bucket.openingCredit += delta.creditCents;
    } else if (kind === "closing") {
      bucket.closingDebit += delta.debitCents;
      bucket.closingCredit += delta.creditCents;
    } else {
      bucket.normalDebit += delta.debitCents;
      bucket.normalCredit += delta.creditCents;
    }
    if (isBucketZero(bucket)) {
      accMap.delete(delta.accountId);
    } else {
      accMap.set(delta.accountId, bucket);
    }
  }

  const affectedMonths = [...touchedMonths].sort();
  const updatedControls: Control[] = [];
  for (const ym of affectedMonths) {
    const accMap = byMonth.get(ym) ?? new Map<string, AccountMonthBucket>();
    const shardCount = existingShardsByMonth.get(ym) ?? 1;
    updatedControls.push(...serializeMonthToControls(ym, accMap, shardCount));
  }

  return { updatedControls, affectedMonths, byMonth };
}

/**
 * Computes exact trial balance rows (matching `balances()` in `src/lib/books.ts` centavo-for-centavo)
 * from `MonthlyAggregateMap`, combining partial boundary months via `partialBoundaryLines` when needed.
 */
export function balancesFromAggregates(
  accounts: readonly AccountRecord[],
  byMonth: MonthlyAggregateMap,
  start: string,
  end: string,
  partialBoundaryLines: readonly Line[] = [],
): TrialBalanceRow[] {
  const map = new Map<string, TrialBalanceRow>(
    accounts.map((account) => [
      account.id,
      { account, opening: 0, debit: 0, credit: 0, balance: 0, ids: new Set([account.id]) },
    ]),
  );

  if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) {
    return [...map.values()].sort((a, b) => compareCodes(a.account.code, b.account.code));
  }

  const startYm = start.slice(0, 7);
  const endYm = end.slice(0, 7);
  const partialMonths = new Set(getPartialBoundaryMonths(start, end));

  for (const [ym, accMap] of byMonth.entries()) {
    if (ym > endYm) continue;
    if (partialMonths.has(ym)) continue;

    for (const [accountId, b] of accMap.entries()) {
      const row = map.get(accountId);
      if (!row) continue;

      const totalDebit = b.normalDebit + b.openingDebit + b.closingDebit;
      const totalCredit = b.normalCredit + b.openingCredit + b.closingCredit;
      const totalVal = totalDebit - totalCredit;

      if (ym < startYm) {
        row.opening += totalVal;
        row.balance += totalVal;
      } else if (ym === startYm) {
        // startYm is guaranteed to start on day 01 here (otherwise it's in partialMonths)
        const openingVal = b.openingDebit - b.openingCredit;
        row.opening += openingVal;
        row.debit += b.normalDebit + b.closingDebit;
        row.credit += b.normalCredit + b.closingCredit;
        row.balance += totalVal;
      } else {
        // ym > startYm && ym <= endYm (and full month)
        row.debit += totalDebit;
        row.credit += totalCredit;
        row.balance += totalVal;
      }
    }
  }

  // Exact day-level lines for any partial boundary months
  if (partialMonths.size > 0) {
    for (const l of partialBoundaryLines) {
      const ym = l.date.slice(0, 7);
      if (!partialMonths.has(ym) || l.date > end) continue;
      const row = map.get(l.account_id);
      if (!row) continue;
      if (l.date < start || (l.entry.origin === "opening" && l.date === start)) {
        row.opening += l.value;
      } else {
        row.debit += l.debit;
        row.credit += l.credit;
      }
      row.balance += l.value;
    }
  }

  // Synthetic parent rollups (identical to books.balances)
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

/**
 * Computes net Revenues, Expenses, and Result matching `summarizeResult()` centavo-for-centavo
 * using monthly aggregates (plus exact day-level lines for any partial boundary months).
 */
export function summarizeResultFromAggregates(
  accountById: ReadonlyMap<string, AccountRecord>,
  byMonth: MonthlyAggregateMap,
  start: string,
  end: string,
  partialBoundaryLines: readonly Line[] = [],
): Omit<NetResultSummary, "lines"> & { lines: Line[] } {
  const byAccount = new Map<string, number>();
  if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) {
    return { revenue: 0, expense: 0, net: 0, byAccount, lines: [] };
  }

  const startYm = start.slice(0, 7);
  const endYm = end.slice(0, 7);
  const partialMonths = new Set(getPartialBoundaryMonths(start, end));

  for (const [ym, accMap] of byMonth.entries()) {
    if (ym < startYm || ym > endYm || partialMonths.has(ym)) continue;
    for (const [accountId, b] of accMap.entries()) {
      if (accountById.get(accountId)?.nature !== 4) continue;
      // Only normal bucket (excludes opening & closing; reversed+reversal pairs cancel to 0)
      const deltaCreditMinusDebit = b.normalCredit - b.normalDebit;
      if (deltaCreditMinusDebit !== 0) {
        byAccount.set(accountId, (byAccount.get(accountId) ?? 0) + deltaCreditMinusDebit);
      }
    }
  }

  let effectivePartialLines: Line[] = [];
  if (partialMonths.size > 0) {
    const partialResultLines = partialBoundaryLines.filter(
      (l) =>
        partialMonths.has(l.date.slice(0, 7)) &&
        l.date >= start &&
        l.date <= end &&
        accountById.get(l.account_id)?.nature === 4 &&
        !["opening", "closing"].includes(l.entry.origin),
    );
    effectivePartialLines = filterReversedPairs(partialResultLines);
    for (const l of effectivePartialLines) {
      byAccount.set(l.account_id, (byAccount.get(l.account_id) ?? 0) - l.value);
    }
  }

  let revenue = 0;
  let expense = 0;
  for (const [accId, bal] of [...byAccount.entries()]) {
    if (bal === 0) {
      byAccount.delete(accId);
    } else if (bal > 0) {
      revenue += bal;
    } else {
      expense += -bal;
    }
  }

  return {
    revenue,
    expense,
    net: revenue - expense,
    byAccount,
    lines: effectivePartialLines,
  };
}

/**
 * Returns cumulative balance (`debit - credit` in integer cents) per analytic account
 * through the end of `targetYm` (`YYYY-MM`).
 */
export function cumulativeBalancesThroughMonth(
  byMonth: MonthlyAggregateMap,
  targetYm: string,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const [ym, accMap] of byMonth.entries()) {
    if (ym > targetYm) continue;
    for (const [accountId, b] of accMap.entries()) {
      const val =
        b.normalDebit +
        b.openingDebit +
        b.closingDebit -
        (b.normalCredit + b.openingCredit + b.closingCredit);
      if (val !== 0) {
        totals.set(accountId, (totals.get(accountId) ?? 0) + val);
      }
    }
  }
  return totals;
}

/**
 * Computes net cash flow (inflows & outflows in cents) on bank ledger accounts for a given month `ym`.
 * Note: reflects exact debit/credit totals on the bank ledger accounts for that month.
 */
export function monthBankMovementFromAggregates(
  byMonth: MonthlyAggregateMap,
  ym: string,
  bankLedgerAccountIds: ReadonlySet<string>,
): { inflows: number; outflows: number } {
  const accMap = byMonth.get(ym);
  if (!accMap) return { inflows: 0, outflows: 0 };
  let inflows = 0;
  let outflows = 0;
  for (const accId of bankLedgerAccountIds) {
    const b = accMap.get(accId);
    if (!b) continue;
    inflows += b.normalDebit;
    outflows += b.normalCredit;
  }
  return { inflows, outflows };
}

export interface MonthlyAggregatesDriftInfo {
  driftedMonths: string[];
  driftedAccountCount: number;
  source: "canonical_mirror";
}

function bucketsEqual(
  a: AccountMonthBucket | undefined,
  b: AccountMonthBucket | undefined,
): boolean {
  const zero = (x: AccountMonthBucket | undefined) =>
    !x ||
    (x.normalDebit === 0 &&
      x.normalCredit === 0 &&
      x.openingDebit === 0 &&
      x.openingCredit === 0 &&
      x.closingDebit === 0 &&
      x.closingCredit === 0);
  if (zero(a) && zero(b)) return true;
  if (!a || !b) return false;
  return (
    a.normalDebit === b.normalDebit &&
    a.normalCredit === b.normalCredit &&
    a.openingDebit === b.openingDebit &&
    a.openingCredit === b.openingCredit &&
    a.closingDebit === b.closingDebit &&
    a.closingCredit === b.closingCredit
  );
}

/**
 * Pure read-only comparison between canonical aggregates computed from `journal_entries` +
 * `journal_entry_lines` and stored `agg_YYYY-MM` control documents.
 * Returns `null` when both match centavo-for-centavo across every month and account.
 */
export function detectMonthlyAggregatesDrift(
  canonicalByMonth: MonthlyAggregateMap,
  storedByMonth: MonthlyAggregateMap,
): MonthlyAggregatesDriftInfo | null {
  const allMonths = new Set<string>([...canonicalByMonth.keys(), ...storedByMonth.keys()]);
  const driftedMonths: string[] = [];
  const driftedAccounts = new Set<string>();

  for (const ym of [...allMonths].sort()) {
    const canonAccs = canonicalByMonth.get(ym);
    const storedAccs = storedByMonth.get(ym);
    const allAccountIds = new Set<string>([
      ...(canonAccs ? canonAccs.keys() : []),
      ...(storedAccs ? storedAccs.keys() : []),
    ]);
    let monthDrifted = false;
    for (const accId of allAccountIds) {
      if (!bucketsEqual(canonAccs?.get(accId), storedAccs?.get(accId))) {
        monthDrifted = true;
        driftedAccounts.add(accId);
      }
    }
    if (monthDrifted) {
      driftedMonths.push(ym);
    }
  }

  if (driftedMonths.length === 0) return null;
  return {
    driftedMonths,
    driftedAccountCount: driftedAccounts.size,
    source: "canonical_mirror",
  };
}
