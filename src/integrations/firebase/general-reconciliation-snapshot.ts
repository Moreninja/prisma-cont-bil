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

export interface GeneralReconciliationSnapshotParams {
  uid: string;
  entityId: string;
  start: string;
  end: string;
  analyticAccountIds: readonly string[];
}

export interface GeneralReconciliationSnapshot {
  entries: JournalEntryRecord[];
  lines: JournalEntryLineRecord[];
}

function isEligibleEntryOrigin(origin: JournalEntryRecord["origin"]): boolean {
  return origin !== "reversal" && origin !== "opening" && origin !== "closing";
}

function filterSnapshotToTargetAccounts(
  entries: readonly JournalEntryRecord[],
  allLines: readonly JournalEntryLineRecord[],
  analyticAccountIds: readonly string[],
): GeneralReconciliationSnapshot {
  const targetAccountSet = new Set(analyticAccountIds.filter(Boolean));
  if (targetAccountSet.size === 0 || entries.length === 0) {
    return { entries: [], lines: [] };
  }

  const eligibleEntries = entries.filter(
    (entry) => entry.status === "posted" && isEligibleEntryOrigin(entry.origin),
  );
  if (eligibleEntries.length === 0) {
    return { entries: [], lines: [] };
  }

  const eligibleEntryIdSet = new Set(eligibleEntries.map((entry) => entry.id));
  const matchedEntryIds = new Set<string>();

  for (const line of allLines) {
    if (!eligibleEntryIdSet.has(line.entry_id)) continue;
    if (targetAccountSet.has(line.account_id)) {
      matchedEntryIds.add(line.entry_id);
    }
  }

  if (matchedEntryIds.size === 0) {
    return { entries: [], lines: [] };
  }

  return {
    entries: eligibleEntries.filter((entry) => matchedEntryIds.has(entry.id)),
    lines: allLines.filter((line) => matchedEntryIds.has(line.entry_id)),
  };
}

/**
 * Loads the complete period + account snapshot for Conciliação Geral in a single logical query:
 * 1. Mirror-first (IndexedDB): zero Firestore reads when local mirror is ready.
 * 2. Scoped Firestore fallback: reads ONLY posted entries inside `[start, end]` and lines for those entry IDs
 *    (never downloads full collections).
 * Returns ALL lines of matched entries so counterpart descriptions (`Descrição C/P`) are complete.
 */
export async function fetchGeneralReconciliationSnapshot(
  params: GeneralReconciliationSnapshotParams,
): Promise<GeneralReconciliationSnapshot> {
  const { uid, entityId, start, end, analyticAccountIds } = params;
  if (!uid || !entityId || !start || !end || analyticAccountIds.length === 0) {
    return { entries: [], lines: [] };
  }

  const [mirroredEntries, mirroredLines] = await Promise.all([
    readJournalEntriesFromMirror(uid, entityId, {
      startDate: start,
      endDate: end,
      status: "posted",
    }),
    readJournalEntryLinesFromMirror(uid, entityId),
  ]);

  if (mirroredEntries !== null && mirroredLines !== null) {
    return filterSnapshotToTargetAccounts(mirroredEntries, mirroredLines, analyticAccountIds);
  }

  const entries = await listJournalEntriesInRange(entityId, uid, {
    startDate: start,
    endDate: end,
    status: "posted",
  });
  const eligibleEntries = entries.filter((entry) => isEligibleEntryOrigin(entry.origin));
  if (eligibleEntries.length === 0) {
    return { entries: [], lines: [] };
  }

  const lines = await listJournalEntryLinesByEntryIds(
    entityId,
    uid,
    eligibleEntries.map((entry) => entry.id),
  );

  return filterSnapshotToTargetAccounts(eligibleEntries, lines, analyticAccountIds);
}
