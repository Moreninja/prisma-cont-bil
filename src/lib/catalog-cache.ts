const CACHE_PREFIX = "prisma:catalog:v1";

/** 24 hours — localStorage TTL for master data (chart of accounts, bank accounts, categories, rules, contacts). */
export const CATALOG_STALE_TIME_MS = 24 * 60 * 60 * 1000;

/**
 * In-memory TanStack Query staleTime for master-data catalogs:
 * never re-fetch on modal open or route switch; only update via surgical cache patches on create/edit/delete
 * or explicit user refresh.
 */
export const CATALOG_QUERY_STALE_TIME_MS = Number.POSITIVE_INFINITY;

/** Keep in TanStack Query memory for the full session across route switches. */
export const CATALOG_GC_TIME_MS = 24 * 60 * 60 * 1000;

export type CatalogKind = "accounts" | "bank-accounts" | "categories" | "rules" | "contacts";

interface StoredCatalogEnvelope<T> {
  v: 1;
  updatedAt: number;
  data: T;
}

const ALL_KINDS: readonly CatalogKind[] = [
  "accounts",
  "bank-accounts",
  "categories",
  "rules",
  "contacts",
];

// In-memory decoded mirror keyed by raw JSON so repeated hook renders skip JSON.parse
// while remaining automatically consistent if localStorage is cleared or updated externally
const memoryMirror = new Map<string, { raw: string; data: unknown; updatedAt: number }>();

function buildKey(uid: string, entityId: string, kind: CatalogKind): string {
  return `${CACHE_PREFIX}:${uid}:${entityId}:${kind}`;
}

function canUseStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

/**
 * Reads a cached master-data catalog from memory/localStorage if present and younger than maxAgeMs.
 */
export function readCatalogCache<T>(
  uid: string,
  entityId: string,
  kind: CatalogKind,
  maxAgeMs: number = CATALOG_STALE_TIME_MS,
): { data: T; updatedAt: number } | null {
  if (!uid || !entityId) return null;
  const key = buildKey(uid, entityId, kind);

  if (!canUseStorage()) {
    const hit = memoryMirror.get(key);
    if (!hit) return null;
    if (Date.now() - hit.updatedAt > maxAgeMs) {
      memoryMirror.delete(key);
      return null;
    }
    return { data: hit.data as T, updatedAt: hit.updatedAt };
  }

  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) {
      memoryMirror.delete(key);
      return null;
    }
    const cached = memoryMirror.get(key);
    if (cached && cached.raw === raw) {
      if (Date.now() - cached.updatedAt > maxAgeMs) {
        memoryMirror.delete(key);
        return null;
      }
      return { data: cached.data as T, updatedAt: cached.updatedAt };
    }
    const parsed = JSON.parse(raw) as Partial<StoredCatalogEnvelope<T>>;
    if (parsed.v !== 1 || typeof parsed.updatedAt !== "number" || parsed.data === undefined) {
      memoryMirror.delete(key);
      return null;
    }
    if (Date.now() - parsed.updatedAt > maxAgeMs) {
      memoryMirror.delete(key);
      return null;
    }
    memoryMirror.set(key, { raw, data: parsed.data, updatedAt: parsed.updatedAt });
    return { data: parsed.data, updatedAt: parsed.updatedAt };
  } catch {
    return null;
  }
}

/**
 * Persists a fresh or surgically patched master-data catalog to memory and localStorage.
 */
export function writeCatalogCache<T>(
  uid: string,
  entityId: string,
  kind: CatalogKind,
  data: T,
  updatedAt: number = Date.now(),
): void {
  if (!uid || !entityId) return;
  const key = buildKey(uid, entityId, kind);
  const envelope: StoredCatalogEnvelope<T> = { v: 1, updatedAt, data };
  const raw = JSON.stringify(envelope);
  memoryMirror.set(key, { raw, data, updatedAt });
  if (!canUseStorage()) return;
  try {
    window.localStorage.setItem(key, raw);
  } catch {
    // Ignore localStorage quota or private-mode errors silently
  }
}

/**
 * Clears one or all cached catalogs for the given user & entity.
 */
export function clearCatalogCache(uid: string, entityId: string, kind?: CatalogKind): void {
  if (!uid || !entityId) return;
  const kinds: readonly CatalogKind[] = kind ? [kind] : ALL_KINDS;
  for (const k of kinds) {
    const key = buildKey(uid, entityId, k);
    memoryMirror.delete(key);
    if (canUseStorage()) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore storage errors
      }
    }
  }
}

/**
 * Clears the in-memory decoded mirror (useful in unit tests when localStorage is reset directly).
 */
export function resetCatalogMemoryMirror(): void {
  memoryMirror.clear();
}
