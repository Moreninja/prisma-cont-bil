import type { EntityRecord } from "@/integrations/firebase/db";
import type { Control } from "@/integrations/firebase/controls";

export const MIRROR_DB_NAME = "prisma-contabil-mirror-v1";
export const MIRROR_DB_VERSION = 1;
export const MIRROR_SCHEMA_VERSION = 1;

export const SYNC_META_ID = "sync_meta";
export const SYNC_META_KIND = "sync_meta";
export const SYNC_DEL_KIND = "sync_del";

/** Default overlap safety window (60 seconds) subtracted from server updatedAt cursors on delta sync to absorb client/server clock skew. */
export const DELTA_CURSOR_SAFETY_WINDOW_MS = 60_000;

export const MIRROR_COLLECTIONS = [
  "chart_of_accounts",
  "bank_accounts",
  "financial_categories",
  "contacts",
  "classification_rules",
  "import_batches",
  "bank_transactions",
  "financial_transactions",
  "financial_splits",
  "journal_entries",
  "journal_entry_lines",
  "controls",
] as const;

export type MirrorCollection = (typeof MIRROR_COLLECTIONS)[number];

/**
 * Operational control kinds synced into the local mirror.
 * Excludes audit logs (`log`) which stay paginated on-demand in Auditoria,
 * and excludes internal sync markers (`sync_meta`, `sync_del`) from operational views.
 */
export const OPERATIONAL_CONTROL_KINDS = [
  "period",
  "policy",
  "accounts",
  "note",
  "groups",
  "flows",
  "checks",
  "review",
  "match",
  "lock",
  "account_match",
  "internal_lock",
  "auto_reconcile",
  "journal_import",
  "statement_mapping",
  "title",
  "payment",
  "paid",
  "center",
  "budget",
  "card",
  "card_invoice",
  "card_payment",
  "card_link",
  "card_layout",
  "card_state",
  "purchase",
  "opening",
  "access",
  "ui_pref",
  "agg_meta",
  "agg_month",
] as const;

export interface EntitiesMetaEntry {
  uid: string;
  entities: EntityRecord[];
  activeId: string | null;
  updatedAtMs: number;
}

export interface EntitySyncState {
  scopeKey: string;
  uid: string;
  entityId: string;
  schemaVersion: number;
  initialized: boolean;
  initializedAt: number | null;
  lastDeltaAt: number | null;
  metaRev: string | null;
  cursors: Partial<Record<MirrorCollection, number>>;
}

export interface SyncDeletionBatch {
  collection: MirrorCollection;
  ids: string[];
}

export interface ParsedSyncMeta {
  rev: string;
  revisionCount: number;
  collectionTimes: Partial<Record<MirrorCollection, number>>;
}

interface StoredRow {
  pk: string;
  scopeKey: string;
  uid: string;
  entityId: string;
  id: string;
  updatedAtMs: number;
  record: Record<string, unknown>;
  // Optional index helper fields
  idxDate?: string;
  idxAccount?: string;
  idxEntry?: string;
  idxTxn?: string;
  idxKind?: string;
}

const ENTITIES_META_STORE = "entities_meta";
const SYNC_STATE_STORE = "sync_state";

// ---- Pure scope, sync_meta, and sync_del helpers ----

export function makeScopeKey(uid: string, entityId: string): string {
  return `${uid}::${entityId}`;
}

export function isInternalSyncControlKind(kind: string): boolean {
  return kind === SYNC_META_KIND || kind === SYNC_DEL_KIND;
}

export function isOperationalControl(ctrl: Pick<Control, "kind">): boolean {
  return ctrl.kind !== "log" && !isInternalSyncControlKind(ctrl.kind);
}

export function computeDeltaCursorMs(
  lastCursorMs: number | undefined,
  safetyWindowMs: number = DELTA_CURSOR_SAFETY_WINDOW_MS,
): number {
  if (!lastCursorMs || !Number.isFinite(lastCursorMs) || lastCursorMs <= 0) return 0;
  return Math.max(0, lastCursorMs - Math.max(0, safetyWindowMs));
}

export function parseIsoToMs(iso: string | undefined | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

const VOLATILE_TIMESTAMP_KEYS = new Set(["updated", "updated_at"]);

function stableValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!stableValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!stableValuesEqual(objA[key], objB[key])) return false;
  }
  return true;
}

/**
 * Compares two mirrored records across all business fields, ignoring volatile
 * local-vs-server timestamp fields (`updated` / `updated_at`).
 * Used by delta sync so "Atualizar" accurately detects real state differences
 * without false positives from local vs Firestore serverTimestamp() millisecond drift.
 */
export function areMirrorRecordsEqual(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): boolean {
  const keys = new Set([...Object.keys(existing), ...Object.keys(incoming)]);
  for (const key of keys) {
    if (VOLATILE_TIMESTAMP_KEYS.has(key)) continue;
    if (!stableValuesEqual(existing[key], incoming[key])) return false;
  }
  return true;
}

/**
 * Encodes one or more collection deletion lists into compact Control.data payloads
 * respecting Firestore rules (`data.size() <= 1000`, strings compact, doc < 1MB).
 * Returns an array of `data` maps (usually 1 doc, chunked only for massive batch deletes).
 */
export function encodeSyncDeletionPayloads(
  deletions: readonly SyncDeletionBatch[],
  maxIdsPerChunk = 150,
): Array<{ data: Record<string, string>; totalIds: number }> {
  const normalized = new Map<MirrorCollection, Set<string>>();
  for (const item of deletions) {
    if (!MIRROR_COLLECTIONS.includes(item.collection)) continue;
    const set = normalized.get(item.collection) ?? new Set<string>();
    for (const rawId of item.ids) {
      const clean = rawId.trim();
      if (clean) set.add(clean);
    }
    if (set.size > 0) normalized.set(item.collection, set);
  }

  const flatChunks: Array<{ col: MirrorCollection; ids: string[] }> = [];
  for (const [col, idSet] of normalized.entries()) {
    const arr = [...idSet];
    for (let i = 0; i < arr.length; i += maxIdsPerChunk) {
      flatChunks.push({ col, ids: arr.slice(i, i + maxIdsPerChunk) });
    }
  }

  if (flatChunks.length === 0) return [];

  // Pack up to 40 pairs per control doc (~6,000 IDs max per doc, safely << 1MB and <= 80 keys)
  const MAX_PAIRS_PER_DOC = 40;
  const docs: Array<{ data: Record<string, string>; totalIds: number }> = [];
  for (let i = 0; i < flatChunks.length; i += MAX_PAIRS_PER_DOC) {
    const slice = flatChunks.slice(i, i + MAX_PAIRS_PER_DOC);
    const data: Record<string, string> = {};
    let totalIds = 0;
    slice.forEach((entry, idx) => {
      data[`c${idx}`] = entry.col;
      data[`i${idx}`] = entry.ids.join(",");
      totalIds += entry.ids.length;
    });
    docs.push({ data, totalIds });
  }
  return docs;
}

/**
 * Decodes `kind === "sync_del"` Control.data back into collection/id batches.
 */
export function decodeSyncDeletionPayload(
  data: Record<string, string> | undefined | null,
): SyncDeletionBatch[] {
  if (!data) return [];
  const byCol = new Map<MirrorCollection, Set<string>>();

  // Indexed pairs c0/i0, c1/i1, ...
  for (const key of Object.keys(data)) {
    if (!key.startsWith("c")) continue;
    const suffix = key.slice(1);
    if (!/^\d+$/.test(suffix)) continue;
    const col = data[key] as MirrorCollection | undefined;
    const rawIds = data[`i${suffix}`];
    if (!col || !MIRROR_COLLECTIONS.includes(col) || !rawIds) continue;
    const set = byCol.get(col) ?? new Set<string>();
    for (const id of rawIds.split(",")) {
      const clean = id.trim();
      if (clean) set.add(clean);
    }
    if (set.size > 0) byCol.set(col, set);
  }

  return [...byCol.entries()].map(([collection, ids]) => ({
    collection,
    ids: [...ids],
  }));
}

export function parseSyncMetaControl(ctrl: Control | null | undefined): ParsedSyncMeta | null {
  if (!ctrl || ctrl.kind !== SYNC_META_KIND) return null;
  const rev = String(ctrl.data["rev"] ?? "");
  if (!rev) return null;
  const collectionTimes: Partial<Record<MirrorCollection, number>> = {};
  for (const col of MIRROR_COLLECTIONS) {
    const raw = ctrl.data[`t_${col}`];
    if (raw) {
      const ms = Number(raw);
      if (Number.isFinite(ms) && ms > 0) {
        collectionTimes[col] = ms;
      }
    }
  }
  return {
    rev,
    revisionCount: Number.isSafeInteger(ctrl.amount) ? ctrl.amount : 0,
    collectionTimes,
  };
}

export function buildNextSyncMetaControl(
  prev: Control | null,
  touchedCollections: readonly MirrorCollection[],
  nowMs: number = Date.now(),
): { control: Control; rev: string } {
  const prevCount = prev && Number.isSafeInteger(prev.amount) ? prev.amount : 0;
  const nextCount = prevCount + 1;
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  const rev = `${nextCount}_${nowMs}_${rand}`;
  const nextData: Record<string, string> = {
    ...(prev?.data ?? {}),
    rev,
    v: String(MIRROR_SCHEMA_VERSION),
  };
  for (const col of touchedCollections) {
    nextData[`t_${col}`] = String(nowMs);
  }
  return {
    rev,
    control: {
      id: SYNC_META_ID,
      kind: SYNC_META_KIND,
      name: "Metadados de sincronização local",
      date: new Date(nowMs).toISOString().slice(0, 10),
      amount: nextCount,
      data: nextData,
    },
  };
}

/**
 * Determines which collections need delta sync given server `sync_meta` and local `EntitySyncState`.
 * Returns `null` when server `sync_meta` is absent (caller should delta-check all collections).
 * Returns `[]` when revisions match (0 extra collection queries needed!).
 */
export function selectCollectionsNeedingDelta(
  serverMeta: ParsedSyncMeta | null,
  localState: EntitySyncState | null,
): MirrorCollection[] | null {
  if (!serverMeta) return null;
  if (!localState || !localState.initialized) return [...MIRROR_COLLECTIONS];
  if (localState.metaRev && localState.metaRev === serverMeta.rev) {
    return [];
  }
  const dirty: MirrorCollection[] = [];
  for (const col of MIRROR_COLLECTIONS) {
    const serverColMs = serverMeta.collectionTimes[col];
    if (!serverColMs) continue;
    const localCursorMs = localState.cursors[col] ?? 0;
    // If server touched this collection at/after our cursor (with small clock buffer), sync it
    if (serverColMs >= Math.max(0, localCursorMs - DELTA_CURSOR_SAFETY_WINDOW_MS)) {
      dirty.push(col);
    }
  }
  // If rev changed but no collection timestamp matched (e.g. clock skew), conservatively sync controls + any touched
  if (dirty.length === 0) {
    return [...MIRROR_COLLECTIONS];
  }
  return dirty;
}

// ---- Storage backend (IndexedDB with automatic in-memory fallback) ----

export type MirrorStorageMode = "indexeddb" | "memory";

let dbPromise: Promise<IDBDatabase | null> | null = null;
let storageDegradedReason: string | null = null;

// In-memory read-through cache AND fallback store when IndexedDB is unavailable (jsdom / restricted private mode)
const memoryEntitiesMeta = new Map<string, EntitiesMetaEntry>();
const memorySyncState = new Map<string, EntitySyncState>();
const memoryCollections = new Map<string, Map<string, StoredRow>>();

function memBucketKey(scopeKey: string, col: MirrorCollection): string {
  return `${scopeKey}::${col}`;
}

function getMemBucket(scopeKey: string, col: MirrorCollection): Map<string, StoredRow> {
  const key = memBucketKey(scopeKey, col);
  let bucket = memoryCollections.get(key);
  if (!bucket) {
    bucket = new Map<string, StoredRow>();
    memoryCollections.set(key, bucket);
  }
  return bucket;
}

export function isIndexedDbAvailable(): boolean {
  return (
    storageDegradedReason === null &&
    typeof window !== "undefined" &&
    typeof window.indexedDB !== "undefined" &&
    window.indexedDB !== null
  );
}

export function getMirrorStorageMode(): MirrorStorageMode {
  return isIndexedDbAvailable() ? "indexeddb" : "memory";
}

export function getMirrorDegradedReason(): string | null {
  return storageDegradedReason;
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = String((error as { name?: unknown }).name ?? "");
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

function handleIdbError(error: unknown): void {
  if (isQuotaError(error)) {
    storageDegradedReason = "Espaço de armazenamento local do navegador esgotado.";
    console.warn("[Prisma Mirror] QuotaExceededError no IndexedDB; operando em fallback memória.");
  } else {
    storageDegradedReason = "IndexedDB indisponível neste navegador.";
    console.warn("[Prisma Mirror] IndexedDB indisponível; usando fallback em memória.", error);
  }
}

function openMirrorDb(): Promise<IDBDatabase | null> {
  if (!isIndexedDbAvailable()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = window.indexedDB.open(MIRROR_DB_NAME, MIRROR_DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(ENTITIES_META_STORE)) {
          database.createObjectStore(ENTITIES_META_STORE, { keyPath: "uid" });
        }
        if (!database.objectStoreNames.contains(SYNC_STATE_STORE)) {
          const stateStore = database.createObjectStore(SYNC_STATE_STORE, {
            keyPath: "scopeKey",
          });
          stateStore.createIndex("by_uid", "uid", { unique: false });
        }
        for (const col of MIRROR_COLLECTIONS) {
          if (!database.objectStoreNames.contains(col)) {
            const store = database.createObjectStore(col, { keyPath: "pk" });
            store.createIndex("by_scope", "scopeKey", { unique: false });
            store.createIndex("by_uid", "uid", { unique: false });
            if (
              col === "journal_entries" ||
              col === "bank_transactions" ||
              col === "financial_transactions"
            ) {
              store.createIndex("by_scope_date", ["scopeKey", "idxDate"], { unique: false });
            }
            if (col === "bank_transactions" || col === "financial_transactions") {
              store.createIndex("by_scope_account", ["scopeKey", "idxAccount"], { unique: false });
            }
            if (col === "journal_entry_lines") {
              store.createIndex("by_scope_entry", ["scopeKey", "idxEntry"], { unique: false });
              store.createIndex("by_scope_account", ["scopeKey", "idxAccount"], { unique: false });
            }
            if (col === "financial_splits") {
              store.createIndex("by_scope_txn", ["scopeKey", "idxTxn"], { unique: false });
            }
            if (col === "controls") {
              store.createIndex("by_scope_kind", ["scopeKey", "idxKind"], { unique: false });
            }
          }
        }
      };
      req.onsuccess = () => {
        const database = req.result;
        database.onversionchange = () => {
          database.close();
          dbPromise = null;
        };
        resolve(database);
      };
      req.onerror = () => {
        handleIdbError(req.error);
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        console.warn("[Prisma Mirror] Abertura do IndexedDB bloqueada por outra aba.");
      };
    } catch (error) {
      handleIdbError(error);
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

function buildStoredRow(
  uid: string,
  entityId: string,
  col: MirrorCollection,
  record: Record<string, unknown> & { id: string },
  updatedAtMs?: number,
): StoredRow {
  const scopeKey = makeScopeKey(uid, entityId);
  const resolvedMs =
    updatedAtMs ??
    parseIsoToMs(
      typeof record["updated_at"] === "string"
        ? record["updated_at"]
        : typeof record["updated"] === "string"
          ? record["updated"]
          : null,
    );

  const row: StoredRow = {
    pk: `${scopeKey}::${record.id}`,
    scopeKey,
    uid,
    entityId,
    id: record.id,
    updatedAtMs: resolvedMs,
    record,
  };

  if (col === "journal_entries" && typeof record["entry_date"] === "string") {
    row.idxDate = record["entry_date"];
  }
  if (
    (col === "bank_transactions" || col === "financial_transactions") &&
    typeof record["txn_date"] === "string"
  ) {
    row.idxDate = record["txn_date"];
  }
  if (
    (col === "bank_transactions" || col === "financial_transactions") &&
    typeof record["bank_account_id"] === "string"
  ) {
    row.idxAccount = record["bank_account_id"];
  }
  if (col === "journal_entry_lines") {
    if (typeof record["entry_id"] === "string") row.idxEntry = record["entry_id"];
    if (typeof record["account_id"] === "string") row.idxAccount = record["account_id"];
  }
  if (col === "financial_splits" && typeof record["financial_transaction_id"] === "string") {
    row.idxTxn = record["financial_transaction_id"];
  }
  if (col === "controls" && typeof record["kind"] === "string") {
    row.idxKind = record["kind"];
  }

  return row;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Erro no IndexedDB"));
  });
}

function idbTxComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Transação IndexedDB falhou"));
    tx.onabort = () => reject(tx.error ?? new Error("Transação IndexedDB abortada"));
  });
}

// Track which (scopeKey, col) buckets have been hydrated from IndexedDB into memory mirror
const hydratedBuckets = new Set<string>();

// ---- Public Mirror API ----

export async function readEntitiesMeta(uid: string): Promise<EntitiesMetaEntry | null> {
  if (!uid) return null;
  const cached = memoryEntitiesMeta.get(uid);
  if (cached) return cached;

  const database = await openMirrorDb();
  if (!database) return null;

  try {
    const tx = database.transaction(ENTITIES_META_STORE, "readonly");
    const entry = (await idbRequest(tx.objectStore(ENTITIES_META_STORE).get(uid))) as
      EntitiesMetaEntry | undefined;
    if (entry) {
      memoryEntitiesMeta.set(uid, entry);
      return entry;
    }
    return null;
  } catch (error) {
    handleIdbError(error);
    return null;
  }
}

export async function writeEntitiesMeta(
  uid: string,
  entities: EntityRecord[],
  activeId: string | null,
): Promise<void> {
  if (!uid) return;
  const entry: EntitiesMetaEntry = {
    uid,
    entities,
    activeId,
    updatedAtMs: Date.now(),
  };
  memoryEntitiesMeta.set(uid, entry);

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction(ENTITIES_META_STORE, "readwrite");
    tx.objectStore(ENTITIES_META_STORE).put(entry);
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
  }
}

export async function readSyncState(
  uid: string,
  entityId: string,
): Promise<EntitySyncState | null> {
  if (!uid || !entityId) return null;
  const scopeKey = makeScopeKey(uid, entityId);
  const cached = memorySyncState.get(scopeKey);
  if (cached) return cached;

  const database = await openMirrorDb();
  if (!database) return null;

  try {
    const tx = database.transaction(SYNC_STATE_STORE, "readonly");
    const state = (await idbRequest(tx.objectStore(SYNC_STATE_STORE).get(scopeKey))) as
      EntitySyncState | undefined;
    if (state && state.schemaVersion === MIRROR_SCHEMA_VERSION) {
      memorySyncState.set(scopeKey, state);
      return state;
    }
    return null;
  } catch (error) {
    handleIdbError(error);
    return null;
  }
}

export async function writeSyncState(state: EntitySyncState): Promise<void> {
  memorySyncState.set(state.scopeKey, state);

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction(SYNC_STATE_STORE, "readwrite");
    tx.objectStore(SYNC_STATE_STORE).put(state);
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
  }
}

export async function isEntityMirrorReady(uid: string, entityId: string): Promise<boolean> {
  const state = await readSyncState(uid, entityId);
  return Boolean(state?.initialized && state.schemaVersion === MIRROR_SCHEMA_VERSION);
}

/**
 * Reads all mirrored records for `(uid, entityId, col)`.
 * Uses an in-memory read-through map after first hydration from IndexedDB for instant 0-latency access.
 */
export async function readMirrorCollection<T>(
  uid: string,
  entityId: string,
  col: MirrorCollection,
): Promise<T[]> {
  if (!uid || !entityId) return [];
  const scopeKey = makeScopeKey(uid, entityId);
  const bucketKey = memBucketKey(scopeKey, col);

  if (hydratedBuckets.has(bucketKey)) {
    const bucket = memoryCollections.get(bucketKey);
    if (!bucket) return [];
    const out: T[] = [];
    for (const row of bucket.values()) {
      out.push(row.record as T);
    }
    return out;
  }

  const database = await openMirrorDb();
  if (!database) {
    const bucket = memoryCollections.get(bucketKey);
    if (!bucket) return [];
    return [...bucket.values()].map((r) => r.record as T);
  }

  try {
    const tx = database.transaction(col, "readonly");
    const index = tx.objectStore(col).index("by_scope");
    const rows = (await idbRequest(index.getAll(IDBKeyRange.only(scopeKey)))) as StoredRow[];
    const bucket = getMemBucket(scopeKey, col);
    bucket.clear();
    const out: T[] = [];
    for (const row of rows) {
      bucket.set(row.id, row);
      out.push(row.record as T);
    }
    hydratedBuckets.add(bucketKey);
    return out;
  } catch (error) {
    handleIdbError(error);
    const bucket = memoryCollections.get(bucketKey);
    return bucket ? [...bucket.values()].map((r) => r.record as T) : [];
  }
}

/**
 * Atomically replaces an entire mirrored collection for `(uid, entityId)` (used during bootstrap).
 */
export async function replaceMirrorCollection<T extends { id: string }>(
  uid: string,
  entityId: string,
  col: MirrorCollection,
  records: readonly T[],
): Promise<void> {
  if (!uid || !entityId) return;
  const scopeKey = makeScopeKey(uid, entityId);
  const bucketKey = memBucketKey(scopeKey, col);
  const bucket = getMemBucket(scopeKey, col);
  bucket.clear();

  const rows: StoredRow[] = [];
  for (const rec of records) {
    const row = buildStoredRow(
      uid,
      entityId,
      col,
      rec as unknown as Record<string, unknown> & { id: string },
    );
    bucket.set(row.id, row);
    rows.push(row);
  }
  hydratedBuckets.add(bucketKey);

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction(col, "readwrite");
    const store = tx.objectStore(col);
    const index = store.index("by_scope");
    const existingKeys = (await idbRequest(
      index.getAllKeys(IDBKeyRange.only(scopeKey)),
    )) as IDBValidKey[];
    for (const key of existingKeys) {
      store.delete(key);
    }
    for (const row of rows) {
      store.put(row);
    }
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
  }
}

/**
 * Upserts one or more records into `(uid, entityId, col)` in both memory and IndexedDB.
 */
export async function upsertMirrorRecords<T extends { id: string }>(
  uid: string,
  entityId: string,
  col: MirrorCollection,
  records: readonly T[],
  updatedAtMs?: number,
): Promise<void> {
  if (!uid || !entityId || records.length === 0) return;
  const scopeKey = makeScopeKey(uid, entityId);
  const bucketKey = memBucketKey(scopeKey, col);

  const rows: StoredRow[] = records.map((rec) =>
    buildStoredRow(
      uid,
      entityId,
      col,
      rec as unknown as Record<string, unknown> & { id: string },
      updatedAtMs,
    ),
  );

  // Only update memory bucket if already hydrated or in memory-only mode
  if (hydratedBuckets.has(bucketKey) || !isIndexedDbAvailable()) {
    const bucket = getMemBucket(scopeKey, col);
    for (const row of rows) {
      bucket.set(row.id, row);
    }
  }

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction(col, "readwrite");
    const store = tx.objectStore(col);
    for (const row of rows) {
      store.put(row);
    }
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
    const bucket = getMemBucket(scopeKey, col);
    for (const row of rows) {
      bucket.set(row.id, row);
    }
  }
}

/**
 * Patches specific fields of existing mirrored records by ID without needing the full object.
 */
export async function patchMirrorRecordsById<T extends { id: string }>(
  uid: string,
  entityId: string,
  col: MirrorCollection,
  patches: ReadonlyArray<{ id: string; patch: Partial<T> }>,
): Promise<void> {
  if (!uid || !entityId || patches.length === 0) return;
  const existing = await readMirrorCollection<T>(uid, entityId, col);
  const byId = new Map(existing.map((r) => [r.id, r]));
  const updated: T[] = [];
  for (const { id, patch } of patches) {
    const current = byId.get(id);
    if (!current) continue;
    updated.push({ ...current, ...patch });
  }
  if (updated.length > 0) {
    await upsertMirrorRecords(uid, entityId, col, updated, Date.now());
  }
}

/**
 * Removes records by ID from `(uid, entityId, col)` in both memory and IndexedDB.
 */
export async function deleteMirrorRecords(
  uid: string,
  entityId: string,
  col: MirrorCollection,
  ids: readonly string[],
): Promise<void> {
  if (!uid || !entityId || ids.length === 0) return;
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const scopeKey = makeScopeKey(uid, entityId);
  const bucketKey = memBucketKey(scopeKey, col);
  const bucket = memoryCollections.get(bucketKey);
  if (bucket) {
    for (const id of uniqueIds) {
      bucket.delete(id);
    }
  }

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction(col, "readwrite");
    const store = tx.objectStore(col);
    for (const id of uniqueIds) {
      store.delete(`${scopeKey}::${id}`);
    }
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
  }
}

/**
 * Clears ALL mirrored collections and sync state for a single `(uid, entityId)` scope.
 * Used by "Ressincronizar tudo".
 */
export async function clearEntityMirror(uid: string, entityId: string): Promise<void> {
  if (!uid || !entityId) return;
  const scopeKey = makeScopeKey(uid, entityId);
  memorySyncState.delete(scopeKey);
  for (const col of MIRROR_COLLECTIONS) {
    const bucketKey = memBucketKey(scopeKey, col);
    memoryCollections.delete(bucketKey);
    hydratedBuckets.delete(bucketKey);
  }

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction([SYNC_STATE_STORE, ...MIRROR_COLLECTIONS], "readwrite");
    tx.objectStore(SYNC_STATE_STORE).delete(scopeKey);
    for (const col of MIRROR_COLLECTIONS) {
      const store = tx.objectStore(col);
      const keys = (await idbRequest(
        store.index("by_scope").getAllKeys(IDBKeyRange.only(scopeKey)),
      )) as IDBValidKey[];
      for (const k of keys) store.delete(k);
    }
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
  }
}

/**
 * Clears ALL local mirrored data for a specific user (called on logout or user switch).
 */
export async function clearUserMirror(uid: string): Promise<void> {
  if (!uid) return;
  memoryEntitiesMeta.delete(uid);
  for (const [scopeKey, state] of memorySyncState.entries()) {
    if (state.uid === uid || scopeKey.startsWith(`${uid}::`)) {
      memorySyncState.delete(scopeKey);
    }
  }
  for (const key of [...memoryCollections.keys()]) {
    if (key.startsWith(`${uid}::`)) {
      memoryCollections.delete(key);
      hydratedBuckets.delete(key);
    }
  }

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction(
      [ENTITIES_META_STORE, SYNC_STATE_STORE, ...MIRROR_COLLECTIONS],
      "readwrite",
    );
    tx.objectStore(ENTITIES_META_STORE).delete(uid);
    const stateStore = tx.objectStore(SYNC_STATE_STORE);
    const stateKeys = (await idbRequest(
      stateStore.index("by_uid").getAllKeys(IDBKeyRange.only(uid)),
    )) as IDBValidKey[];
    for (const k of stateKeys) stateStore.delete(k);

    for (const col of MIRROR_COLLECTIONS) {
      const store = tx.objectStore(col);
      const keys = (await idbRequest(
        store.index("by_uid").getAllKeys(IDBKeyRange.only(uid)),
      )) as IDBValidKey[];
      for (const k of keys) store.delete(k);
    }
    await idbTxComplete(tx);
  } catch (error) {
    handleIdbError(error);
  }
}

/**
 * Removes any mirrored data belonging to users OTHER than `activeUid` (privacy isolation on shared browsers).
 */
export async function clearOtherUsersMirror(activeUid: string): Promise<void> {
  for (const uid of [...memoryEntitiesMeta.keys()]) {
    if (uid !== activeUid) memoryEntitiesMeta.delete(uid);
  }
  for (const [scopeKey, state] of memorySyncState.entries()) {
    if (state.uid !== activeUid) memorySyncState.delete(scopeKey);
  }
  for (const key of [...memoryCollections.keys()]) {
    if (!key.startsWith(`${activeUid}::`)) {
      memoryCollections.delete(key);
      hydratedBuckets.delete(key);
    }
  }

  const database = await openMirrorDb();
  if (!database) return;

  try {
    const tx = database.transaction([ENTITIES_META_STORE, SYNC_STATE_STORE], "readonly");
    const allMeta = (await idbRequest(
      tx.objectStore(ENTITIES_META_STORE).getAllKeys(),
    )) as string[];
    const allStates = (await idbRequest(
      tx.objectStore(SYNC_STATE_STORE).getAll(),
    )) as EntitySyncState[];
    const foreignUids = new Set<string>();
    for (const uid of allMeta) {
      if (uid && uid !== activeUid) foreignUids.add(uid);
    }
    for (const st of allStates) {
      if (st.uid && st.uid !== activeUid) foreignUids.add(st.uid);
    }
    for (const foreignUid of foreignUids) {
      await clearUserMirror(foreignUid);
    }
  } catch (error) {
    handleIdbError(error);
  }
}

/**
 * Resets all in-memory mirror state (and closes DB handle) for isolated unit tests.
 */
export async function resetMirrorForTests(): Promise<void> {
  memoryEntitiesMeta.clear();
  memorySyncState.clear();
  memoryCollections.clear();
  hydratedBuckets.clear();
  storageDegradedReason = null;
  if (dbPromise) {
    try {
      const database = await dbPromise;
      database?.close();
    } catch {
      // ignore
    }
    dbPromise = null;
  }
}
