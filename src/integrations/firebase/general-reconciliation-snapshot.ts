import {
  listJournalEntriesInRange,
  listJournalEntryLinesByEntryIds,
  type JournalEntryLineRecord,
  type JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import {
  readJournalEntriesFromMirror,
  readJournalEntryLinesFromMirror,
} from "@/integrations/firebase/mirror-reads";
import {
  loadMonthlyAggregates,
  type MonthlyAggregatesSnapshot,
} from "@/integrations/firebase/monthly-aggregates";
import { isMonthStart } from "@/lib/monthly-aggregates";
import { cents } from "@/lib/posting";

export interface GeneralReconciliationSnapshotParams {
  uid: string;
  entityId: string;
  start: string;
  end: string;
  analyticAccountIds: readonly string[];
  /** Optional already-cached monthly aggregates to avoid extra Firestore reads in cold-mirror fallback. */
  cachedAggregates?: MonthlyAggregatesSnapshot | null | undefined;
}

export interface GeneralReconciliationSnapshot {
  entries: JournalEntryRecord[];
  lines: JournalEntryLineRecord[];
  /** Signed integer cents (debit - credit) prior to period start (including opening entries on start), per analytic account ID. */
  openingCentsByAccountId: Record<string, number>;
}

function isLedgerActiveStatus(status: JournalEntryRecord["status"]): boolean {
  return status === "posted" || status === "reversed";
}

function addOpeningCents(map: Record<string, number>, accountId: string, deltaCents: number): void {
  if (deltaCents === 0) return;
  const next = (map[accountId] ?? 0) + deltaCents;
  if (next === 0) {
    delete map[accountId];
  } else {
    map[accountId] = next;
  }
}

/**
 * Pure canonical snapshot extractor matching `books.balances()` centavo-for-centavo:
 * - Opening balance per target analytic account = sum(debit - credit) for all active entries
 *   (`posted` | `reversed`) with `entry_date < start` OR (`origin === "opening"` && `entry_date === start`).
 * - Period rows = all active entries in `[start, end]` (excluding `opening` on `start`) that touch
 *   at least one target analytic account, returning ALL lines of those entries for `Descrição C/P`.
 */
export function computeGeneralReconciliationSnapshotFromRecords(params: {
  entries: readonly JournalEntryRecord[];
  lines: readonly JournalEntryLineRecord[];
  start: string;
  end: string;
  analyticAccountIds: readonly string[];
}): GeneralReconciliationSnapshot {
  const { entries, lines, start, end, analyticAccountIds } = params;
  const targetAccountSet = new Set(analyticAccountIds.filter(Boolean));
  const openingCentsByAccountId: Record<string, number> = {};

  if (targetAccountSet.size === 0 || entries.length === 0) {
    return { entries: [], lines: [], openingCentsByAccountId };
  }

  const activeEntryById = new Map<string, JournalEntryRecord>();
  for (const entry of entries) {
    if (!isLedgerActiveStatus(entry.status)) continue;
    if (entry.entry_date > end) continue;
    activeEntryById.set(entry.id, entry);
  }

  const matchedPeriodEntryIds = new Set<string>();

  for (const line of lines) {
    if (!targetAccountSet.has(line.account_id)) continue;
    const entry = activeEntryById.get(line.entry_id);
    if (!entry) continue;

    if (entry.entry_date < start || (entry.origin === "opening" && entry.entry_date === start)) {
      const delta = cents(line.debit) - cents(line.credit);
      addOpeningCents(openingCentsByAccountId, line.account_id, delta);
    } else if (entry.entry_date >= start && entry.entry_date <= end) {
      matchedPeriodEntryIds.add(entry.id);
    }
  }

  if (matchedPeriodEntryIds.size === 0) {
    return { entries: [], lines: [], openingCentsByAccountId };
  }

  return {
    entries: entries.filter((entry) => matchedPeriodEntryIds.has(entry.id)),
    lines: lines.filter((line) => matchedPeriodEntryIds.has(line.entry_id)),
    openingCentsByAccountId,
  };
}

/**
 * Computes opening balances per target analytic account from monthly aggregates + optional partial start-month lines.
 * Mirrors `balancesFromAggregates()` centavo-for-centavo without scanning full ledger history.
 */
export function computeOpeningCentsFromAggregates(params: {
  aggregates: MonthlyAggregatesSnapshot;
  start: string;
  analyticAccountIds: readonly string[];
  partialStartMonthEntries?: readonly JournalEntryRecord[] | undefined;
  partialStartMonthLines?: readonly JournalEntryLineRecord[] | undefined;
}): Record<string, number> {
  const {
    aggregates,
    start,
    analyticAccountIds,
    partialStartMonthEntries = [],
    partialStartMonthLines = [],
  } = params;

  const targetAccountSet = new Set(analyticAccountIds.filter(Boolean));
  const openingCentsByAccountId: Record<string, number> = {};
  if (targetAccountSet.size === 0 || !aggregates.initialized) return openingCentsByAccountId;

  const startYm = start.slice(0, 7);
  const partialStartMonth = !isMonthStart(start);

  for (const [ym, accMap] of aggregates.byMonth.entries()) {
    if (ym > startYm) continue;
    if (ym < startYm) {
      for (const accountId of targetAccountSet) {
        const b = accMap.get(accountId);
        if (!b) continue;
        const delta =
          b.normalDebit +
          b.openingDebit +
          b.closingDebit -
          (b.normalCredit + b.openingCredit + b.closingCredit);
        addOpeningCents(openingCentsByAccountId, accountId, delta);
      }
    } else if (!partialStartMonth) {
      // Full start month (starts on day 01): day-01 opening entries belong to SALDO ANTERIOR
      for (const accountId of targetAccountSet) {
        const b = accMap.get(accountId);
        if (!b) continue;
        addOpeningCents(openingCentsByAccountId, accountId, b.openingDebit - b.openingCredit);
      }
    }
  }

  if (partialStartMonth && partialStartMonthEntries.length > 0) {
    const entryById = new Map<string, JournalEntryRecord>();
    for (const entry of partialStartMonthEntries) {
      if (!isLedgerActiveStatus(entry.status)) continue;
      if (entry.entry_date.slice(0, 7) !== startYm) continue;
      entryById.set(entry.id, entry);
    }
    for (const line of partialStartMonthLines) {
      if (!targetAccountSet.has(line.account_id)) continue;
      const entry = entryById.get(line.entry_id);
      if (!entry) continue;
      if (entry.entry_date < start || (entry.origin === "opening" && entry.entry_date === start)) {
        addOpeningCents(
          openingCentsByAccountId,
          line.account_id,
          cents(line.debit) - cents(line.credit),
        );
      }
    }
  }

  return openingCentsByAccountId;
}

/**
 * Loads the complete period + opening-balance snapshot for Conciliação Geral in a single logical query:
 * 1. Mirror-first (IndexedDB): 0 Firestore reads when local mirror is ready; computes canonical
 *    opening balances and period entries/lines in a single in-memory pass.
 * 2. Scoped Firestore fallback: reuses monthly aggregates (`agg_meta` + `agg_YYYY-MM`) for prior months
 *    plus a single date-bounded range query for `[startOfMonthIfPartial, end]` (never downloads full ledger history).
 */
export async function fetchGeneralReconciliationSnapshot(
  params: GeneralReconciliationSnapshotParams,
): Promise<GeneralReconciliationSnapshot> {
  const { uid, entityId, start, end, analyticAccountIds, cachedAggregates } = params;
  if (!uid || !entityId || !start || !end || analyticAccountIds.length === 0) {
    return { entries: [], lines: [], openingCentsByAccountId: {} };
  }

  // Path 1: Local IndexedDB mirror ready -> 0 Firestore reads, 100% drift-free
  const [mirroredEntries, mirroredLines] = await Promise.all([
    readJournalEntriesFromMirror(uid, entityId),
    readJournalEntryLinesFromMirror(uid, entityId),
  ]);

  if (mirroredEntries !== null && mirroredLines !== null) {
    return computeGeneralReconciliationSnapshotFromRecords({
      entries: mirroredEntries,
      lines: mirroredLines,
      start,
      end,
      analyticAccountIds,
    });
  }

  // Path 2: Scoped Firestore fallback using monthly aggregates + bounded period range
  const startYm = start.slice(0, 7);
  const partialStartMonth = !isMonthStart(start);
  const queryStart = partialStartMonth ? `${startYm}-01` : start;

  const [aggregates, rangeEntries] = await Promise.all([
    cachedAggregates?.initialized
      ? Promise.resolve(cachedAggregates)
      : loadMonthlyAggregates(entityId, uid),
    listJournalEntriesInRange(entityId, uid, {
      startDate: queryStart,
      endDate: end,
    }),
  ]);

  const activeRangeEntries = rangeEntries.filter((entry) => isLedgerActiveStatus(entry.status));

  if (aggregates.initialized) {
    const rangeLines =
      activeRangeEntries.length > 0
        ? await listJournalEntryLinesByEntryIds(
            entityId,
            uid,
            activeRangeEntries.map((entry) => entry.id),
          )
        : [];

    const openingCentsByAccountId = computeOpeningCentsFromAggregates({
      aggregates,
      start,
      analyticAccountIds,
      partialStartMonthEntries: partialStartMonth ? activeRangeEntries : [],
      partialStartMonthLines: partialStartMonth ? rangeLines : [],
    });

    const periodSnapshot = computeGeneralReconciliationSnapshotFromRecords({
      entries: activeRangeEntries,
      lines: rangeLines,
      start,
      end,
      analyticAccountIds,
    });

    return {
      entries: periodSnapshot.entries,
      lines: periodSnapshot.lines,
      openingCentsByAccountId,
    };
  }

  // Fallback when aggregates are not yet initialized in Firestore: bounded to entries <= end
  const priorAndPeriodEntries = await listJournalEntriesInRange(entityId, uid, {
    endDate: end,
  });
  const activeEntries = priorAndPeriodEntries.filter((entry) => isLedgerActiveStatus(entry.status));
  if (activeEntries.length === 0) {
    return { entries: [], lines: [], openingCentsByAccountId: {} };
  }
  const allLines = await listJournalEntryLinesByEntryIds(
    entityId,
    uid,
    activeEntries.map((entry) => entry.id),
  );

  return computeGeneralReconciliationSnapshotFromRecords({
    entries: activeEntries,
    lines: allLines,
    start,
    end,
    analyticAccountIds,
  });
}
