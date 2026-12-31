import {
  collection,
  getDoc,
  query,
  runTransaction,
  where,
  writeBatch,
  type Transaction,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { controlRef, readAll, writeControl, type Control } from "@/integrations/firebase/controls";
import { runWithIndexFallback } from "@/integrations/firebase/query-utils";
import { applyLocalMirrorMutation } from "@/integrations/firebase/sync-engine";
import {
  AGG_META_ID,
  AGG_META_KIND,
  AGG_MONTH_KIND,
  AGG_VERSION,
  aggMonthControlId,
  applyDeltasToMonthControls,
  buildMonthlyAggregatesFromLedger,
  parseMonthlyControlData,
  type MonthlyAggregateDelta,
  type MonthlyAggregateMap,
  type MonthlyAggregatesDriftInfo,
} from "@/lib/monthly-aggregates";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

export const AGG_MAX_SHARDS_PER_MONTH = 5;

export interface MonthlyAggregatesSnapshot {
  initialized: boolean;
  meta: Control | null;
  monthControls: Control[];
  byMonth: MonthlyAggregateMap;
  usedFallback: boolean;
  drift?: MonthlyAggregatesDriftInfo | null | undefined;
}

function docToControl(id: string, data: Record<string, unknown>, updatedIso: string): Control {
  return {
    id,
    kind: String(data["kind"] ?? ""),
    name: String(data["name"] ?? ""),
    date: String(data["date"] ?? ""),
    amount: Number(data["amount"] ?? 0),
    data: (data["data"] as Record<string, string>) ?? {},
    updated: updatedIso,
  };
}

/**
 * Loads ONLY `agg_meta` (1 read) and `kind == "agg_month"` controls (~12-36 reads total),
 * avoiding reading `journal_entry_lines` or unrelated `controls` (logs/matches).
 */
export async function loadMonthlyAggregates(
  entityId: string,
  ownerId: string,
): Promise<MonthlyAggregatesSnapshot> {
  const metaSnap = await getDoc(controlRef(entityId, AGG_META_ID));
  const meta = metaSnap.exists()
    ? docToControl(
        metaSnap.id,
        metaSnap.data(),
        metaSnap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "",
      )
    : null;

  if (!meta || meta.data["version"] !== AGG_VERSION) {
    return {
      initialized: false,
      meta: null,
      monthControls: [],
      byMonth: new Map(),
      usedFallback: false,
    };
  }

  const controlsCol = collection(db, "entities", entityId, "controls");
  const { data: monthControls, usedFallback } = await runWithIndexFallback(
    "controls:ownerId+kind+__name__",
    async () => {
      const snap = await readAll(
        query(controlsCol, where("ownerId", "==", ownerId), where("kind", "==", AGG_MONTH_KIND)),
      );
      return snap.docs.map((d) =>
        docToControl(d.id, d.data(), d.get("updatedAt")?.toDate?.()?.toISOString?.() ?? ""),
      );
    },
    async () => {
      // Safe fallback before composite index is deployed: fetch exact month doc IDs listed in agg_meta
      const monthsList = (meta.data["months"] ?? "")
        .split(",")
        .map((m) => m.trim())
        .filter((m) => /^\d{4}-\d{2}$/.test(m));
      if (monthsList.length === 0) return [];
      const docs = await Promise.all(
        monthsList.map(async (ym) => {
          const out: Control[] = [];
          for (let shard = 0; shard < 5; shard++) {
            const snap = await getDoc(controlRef(entityId, aggMonthControlId(ym, shard)));
            if (!snap.exists()) break;
            out.push(
              docToControl(
                snap.id,
                snap.data(),
                snap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "",
              ),
            );
          }
          return out;
        }),
      );
      return docs.flat();
    },
  );

  return {
    initialized: true,
    meta,
    monthControls,
    byMonth: parseMonthlyControlData(monthControls),
    usedFallback,
  };
}

/**
 * One-time bootstrap or manual "Recalcular resumos": computes exact monthly aggregates from
 * all posted/reversed journal entries and lines, and persists compact `agg_YYYY-MM` + `agg_meta`
 * docs inside `controls` (zero changes to firestore.rules).
 */
export async function rebuildMonthlyAggregatesFromData(
  entityId: string,
  ownerId: string,
  entries: readonly JournalEntryRecord[],
  lines: readonly JournalEntryLineRecord[],
): Promise<MonthlyAggregatesSnapshot> {
  assertOnlineForWrite("recalcular resumos mensais");
  const { byMonth, monthControls, metaControl } = buildMonthlyAggregatesFromLedger(entries, lines);

  // Check if there were previously synced months that now have 0 entries, so we zero them out cleanly
  const prevMetaSnap = await getDoc(controlRef(entityId, AGG_META_ID));
  const prevMonths = prevMetaSnap.exists()
    ? String(prevMetaSnap.get("data.months") ?? "")
        .split(",")
        .map((m) => m.trim())
        .filter((m) => /^\d{4}-\d{2}$/.test(m))
    : [];
  const activeMonthSet = new Set(byMonth.keys());
  const clearedControls: Control[] = [];
  for (const oldYm of prevMonths) {
    if (!activeMonthSet.has(oldYm)) {
      clearedControls.push({
        id: aggMonthControlId(oldYm, 0),
        kind: AGG_MONTH_KIND,
        name: `Resumo mensal ${oldYm}`,
        date: `${oldYm}-01`,
        amount: 0,
        data: { _v: AGG_VERSION, _ym: oldYm, _shard: "0" },
      });
    }
  }

  const allDocsToWrite = [...monthControls, ...clearedControls, metaControl];
  // Firestore writeBatch supports up to 500 writes
  for (let i = 0; i < allDocsToWrite.length; i += 400) {
    const slice = allDocsToWrite.slice(i, i + 400);
    const wb = writeBatch(db);
    for (const ctrl of slice) {
      writeControl(wb, entityId, ownerId, ctrl);
    }
    await wb.commit();
  }

  const nowIso = new Date().toISOString();
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      {
        collection: "controls",
        records: allDocsToWrite.map((c) => ({ ...c, updated: nowIso })),
      },
    ],
  });

  return {
    initialized: true,
    meta: metaControl,
    monthControls,
    byMonth,
    usedFallback: false,
  };
}

/**
 * Incrementally updates affected `agg_YYYY-MM` control doc(s) and `agg_meta` using exact
 * signed integer-cent deltas. Only reads the 1-2 touched month docs + `agg_meta`.
 * Safe no-op if `agg_meta` has not been bootstrapped yet.
 */
export async function applyMonthlyAggregateDeltas(
  entityId: string,
  ownerId: string,
  deltas: readonly MonthlyAggregateDelta[],
  postedEntryCountDelta = 0,
): Promise<Control[] | null> {
  if (deltas.length === 0 && postedEntryCountDelta === 0) return null;

  const writtenControls = await runTransaction(db, (t) =>
    writeAggregateDeltas(t, entityId, ownerId, deltas, postedEntryCountDelta),
  );
  if (!writtenControls.length) return null;
  const nowIso = new Date().toISOString();
  const mirrorDocs: Control[] = writtenControls.map((c) => ({
    ...c,
    updated: nowIso,
  }));
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [{ collection: "controls", records: mirrorDocs }],
  });

  return writtenControls.filter((c) => c.id !== AGG_META_ID);
}

export interface PostedDraftEntryForDelta {
  entryDate: string;
  origin: JournalEntryRecord["origin"];
  lines: ReadonlyArray<{ account_id: string; debit: number; credit: number }>;
}

export function buildDeltasFromDraftEntries(
  entries: readonly PostedDraftEntryForDelta[],
  sign: 1 | -1,
): MonthlyAggregateDelta[] {
  const deltas: MonthlyAggregateDelta[] = [];
  for (const e of entries) {
    const month = e.entryDate.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    for (const l of e.lines) {
      const d = Math.round(l.debit * 100);
      const c = Math.round(l.credit * 100);
      if (d === 0 && c === 0) continue;
      deltas.push({
        month,
        entryDate: e.entryDate,
        accountId: l.account_id,
        origin: e.origin,
        debitCents: sign * d,
        creditCents: sign * c,
      });
    }
  }
  return deltas;
}

/**
 * Best-effort incremental aggregate updater called right after a ledger write commits.
 * Never throws so an already-committed accounting transaction cannot appear failed.
 */
export async function safeApplyMonthlyAggregateDeltas(
  entityId: string,
  ownerId: string | undefined,
  deltas: readonly MonthlyAggregateDelta[],
  postedEntryCountDelta = 0,
): Promise<Control[] | null> {
  if (!ownerId || (deltas.length === 0 && postedEntryCountDelta === 0)) return null;
  try {
    return await applyMonthlyAggregateDeltas(entityId, ownerId, deltas, postedEntryCountDelta);
  } catch (err) {
    console.warn(
      "[monthly-aggregates] Incremental update skipped; use Recalcular resumos if needed.",
      err,
    );
    return null;
  }
}

/** Call after all other transaction reads. Invoice progress and accounting totals commit together. */
export async function writeAggregateDeltas(
  t: Transaction,
  entityId: string,
  ownerId: string,
  deltas: readonly MonthlyAggregateDelta[],
  postedEntryCountDelta: number,
): Promise<Control[]> {
  const touchedMonths = [
    ...new Set(deltas.map((d) => d.month).filter((m) => /^\d{4}-\d{2}$/.test(m))),
  ].sort();
  if (touchedMonths.length === 0) return [];

  assertOnlineForWrite("atualizar resumos mensais");

  const metaSnap = await t.get(controlRef(entityId, AGG_META_ID));
  if (!metaSnap.exists() || metaSnap.get("data.version") !== AGG_VERSION) {
    // Not initialized yet; next dashboard load will bootstrap cleanly from ledger
    return [];
  }

  const meta = docToControl(
    metaSnap.id,
    metaSnap.data(),
    metaSnap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "",
  );

  // Read all existing shards (0..AGG_MAX_SHARDS_PER_MONTH-1) for only the touched months
  const existingForTouched: Control[] = [];
  for (const ym of touchedMonths) {
    for (let shard = 0; shard < AGG_MAX_SHARDS_PER_MONTH; shard++) {
      const snap = await t.get(controlRef(entityId, aggMonthControlId(ym, shard)));
      if (snap.exists()) {
        existingForTouched.push(docToControl(snap.id, snap.data(), ""));
      } else if (shard > 0) {
        break;
      }
    }
  }

  const { updatedControls } = applyDeltasToMonthControls(existingForTouched, deltas);
  for (const ctrl of updatedControls) {
    writeControl(t, entityId, ownerId, ctrl);
  }

  // Ensure touched months are listed in agg_meta.data.months
  const monthSet = new Set(
    (meta.data["months"] ?? "")
      .split(",")
      .map((m) => m.trim())
      .filter((m) => /^\d{4}-\d{2}$/.test(m)),
  );
  for (const ym of touchedMonths) monthSet.add(ym);
  const nowIso = new Date().toISOString();
  const nextMeta: Control = {
    id: AGG_META_ID,
    kind: AGG_META_KIND,
    name: meta.name || "Metadados de saldos agregados",
    date: nowIso.slice(0, 10),
    amount: Math.max(0, meta.amount + postedEntryCountDelta),
    data: {
      ...meta.data,
      version: AGG_VERSION,
      syncedAt: nowIso,
      months: [...monthSet].sort().join(","),
    },
  };
  writeControl(t, entityId, ownerId, nextMeta);
  return [...updatedControls, nextMeta];
}
