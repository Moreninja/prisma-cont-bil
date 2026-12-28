import { getCountFromServer, type Query, type QueryDocumentSnapshot } from "firebase/firestore";

export const DEFAULT_PAGE_SIZE = 50;
export const FIRESTORE_IN_LIMIT = 30;

export type FirestoreCursor = QueryDocumentSnapshot | string;

export interface PageResult<T> {
  items: T[];
  nextCursor: FirestoreCursor | null;
  hasMore: boolean;
  totalCount: number | null;
  usedFallback: boolean;
}

const missingIndexes = new Set<string>();
const warnedIndexes = new Set<string>();

export function isMissingIndexError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: unknown }).code ?? "").toLowerCase();
  const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return (
    code === "failed-precondition" ||
    message.includes("requires an index") ||
    message.includes("failed-precondition")
  );
}

/**
 * Executes an indexed Firestore query with automatic safe fallback when composite indexes
 * have not yet been deployed to the Firebase project.
 * Remembers missing indexes in memory for the current session to avoid redundant failed RPCs.
 */
export async function runWithIndexFallback<T>(
  indexKey: string,
  indexedFn: () => Promise<T>,
  fallbackFn: () => Promise<T>,
): Promise<{ data: T; usedFallback: boolean }> {
  if (missingIndexes.has(indexKey)) {
    return { data: await fallbackFn(), usedFallback: true };
  }
  try {
    return { data: await indexedFn(), usedFallback: false };
  } catch (error) {
    if (!isMissingIndexError(error)) throw error;
    missingIndexes.add(indexKey);
    if (!warnedIndexes.has(indexKey)) {
      warnedIndexes.add(indexKey);
      console.warn(
        `[Prisma] Índice composto ausente no Firestore para "${indexKey}". Usando fallback seguro até a publicação de firestore.indexes.json.`,
      );
    }
    return { data: await fallbackFn(), usedFallback: true };
  }
}

export async function safeServerCount(q: Query, indexKey: string): Promise<number | null> {
  if (missingIndexes.has(indexKey)) return null;
  try {
    const snap = await getCountFromServer(q);
    return snap.data().count;
  } catch (error) {
    if (isMissingIndexError(error)) {
      missingIndexes.add(indexKey);
      return null;
    }
    return null;
  }
}

export function chunkArray<T>(items: readonly T[], size = FIRESTORE_IN_LIMIT): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export function resetMissingIndexCacheForTests(): void {
  missingIndexes.clear();
  warnedIndexes.clear();
}
