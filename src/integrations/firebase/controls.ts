import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  documentId,
  query,
  startAfter,
  where,
  runTransaction,
  serverTimestamp,
  type Query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type DocumentReference,
  type DocumentData,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { isInternalSyncControlKind } from "@/lib/local-mirror";
import {
  chunkArray,
  DEFAULT_PAGE_SIZE,
  FIRESTORE_IN_LIMIT,
  runWithIndexFallback,
  safeServerCount,
  type FirestoreCursor,
  type PageResult,
} from "./query-utils";

// Stable cursor, including for accounts with more than one page of history.
// When the query includes a range filter (e.g. txnDate/entryDate >= / <=), callers pass
// `primaryOrder` so Firestore orders by that range field alone (never appending __name__ after it).
export async function readAll(
  q: Query,
  primaryOrder?: { field: string; direction?: "asc" | "desc" },
) {
  const docs: QueryDocumentSnapshot[] = [];
  const orderConstraint = primaryOrder
    ? orderBy(primaryOrder.field, primaryOrder.direction ?? "desc")
    : orderBy(documentId());
  for (;;) {
    const last = docs.at(-1);
    const page = await getDocs(
      query(q, orderConstraint, ...(last ? [startAfter(last)] : []), limit(500)),
    );
    docs.push(...page.docs);
    if (page.size < 500) return { docs, size: docs.length, empty: !docs.length };
  }
}

export interface Control {
  id: string;
  kind: string;
  name: string;
  date: string;
  amount: number; // integer cents
  data: Record<string, string>;
  updated?: string;
}
export function controlRef(entity: string, id: string) {
  return doc(db, "entities", entity, "controls", id);
}
function mapControlDoc(r: {
  id: string;
  data: () => DocumentData;
  get: (path: string) => unknown;
}): Control {
  const updatedAt = r.get("updatedAt") as { toDate?: () => Date } | undefined;
  return {
    ...(r.data() as Omit<Control, "id" | "updated">),
    id: r.id,
    updated: updatedAt?.toDate?.()?.toISOString?.() ?? "",
  };
}

export async function getControlById(entity: string, id: string): Promise<Control | null> {
  const snap = await getDoc(controlRef(entity, id));
  if (!snap.exists()) return null;
  return mapControlDoc(snap);
}

async function readAllControlsRaw(entity: string, uid: string): Promise<Control[]> {
  const rows = await readAll(
    query(collection(db, "entities", entity, "controls"), where("ownerId", "==", uid)),
  );
  return rows.docs.map((r) => mapControlDoc(r));
}

export async function controls(entity: string, uid: string) {
  const all = await readAllControlsRaw(entity, uid);
  return all.filter((c) => !isInternalSyncControlKind(c.kind));
}

/**
 * Loads only the requested control `kind`s (e.g., ["period", "policy", "accounts", "match", "lock"]),
 * skipping hundreds of `log` audit records until the user explicitly opens Auditoria.
 */
export async function listControlsByKinds(
  entity: string,
  uid: string,
  kinds: readonly string[],
): Promise<Control[]> {
  const uniqueKinds = [...new Set(kinds.filter(Boolean))];
  if (uniqueKinds.length === 0) return [];
  const col = collection(db, "entities", entity, "controls");
  const indexKey =
    uniqueKinds.length === 1
      ? `controls:ownerId+kind:${uniqueKinds[0]}`
      : "controls:ownerId+kind_in+__name__";

  const { data } = await runWithIndexFallback(
    indexKey,
    async () => {
      if (uniqueKinds.length === 1) {
        const snap = await readAll(
          query(col, where("ownerId", "==", uid), where("kind", "==", uniqueKinds[0]!)),
        );
        return snap.docs.map((r) => mapControlDoc(r));
      }
      const chunks = chunkArray(uniqueKinds, FIRESTORE_IN_LIMIT);
      const snaps = await Promise.all(
        chunks.map((chunk) =>
          readAll(query(col, where("ownerId", "==", uid), where("kind", "in", chunk))),
        ),
      );
      return snaps.flatMap((s) => s.docs.map((r) => mapControlDoc(r)));
    },
    async () => {
      const all = await readAllControlsRaw(entity, uid);
      const kindSet = new Set(uniqueKinds);
      return all.filter((c) => kindSet.has(c.kind));
    },
  );
  return data;
}

export async function listAuditLogsPage(
  entity: string,
  uid: string,
  options: {
    startDate?: string | undefined;
    endDate?: string | undefined;
    pageSize?: number | undefined;
    cursor?: FirestoreCursor | null | undefined;
    includeTotalCount?: boolean | undefined;
  } = {},
): Promise<PageResult<Control>> {
  const pageSize = Math.max(1, Math.min(200, options.pageSize ?? DEFAULT_PAGE_SIZE));
  const col = collection(db, "entities", entity, "controls");
  const baseConstraints: QueryConstraint[] = [
    where("ownerId", "==", uid),
    where("kind", "==", "log"),
  ];
  if (options.startDate) baseConstraints.push(where("date", ">=", options.startDate));
  if (options.endDate) baseConstraints.push(where("date", "<=", options.endDate));

  const indexKey = "controls:ownerId+kind+date_desc";

  const { data, usedFallback } = await runWithIndexFallback<
    Omit<PageResult<Control>, "usedFallback">
  >(
    indexKey,
    async () => {
      const constraints: QueryConstraint[] = [...baseConstraints, orderBy("date", "desc")];
      if (options.cursor && typeof options.cursor !== "string") {
        constraints.push(startAfter(options.cursor));
      }
      constraints.push(limit(pageSize + 1));

      const [snap, totalCount] = await Promise.all([
        getDocs(query(col, ...constraints)),
        options.includeTotalCount
          ? safeServerCount(query(col, ...baseConstraints), indexKey)
          : Promise.resolve(null),
      ]);
      const hasMore = snap.docs.length > pageSize;
      const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
      const items = pageDocs
        .map((d) => mapControlDoc(d))
        .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
      return {
        items,
        nextCursor: hasMore ? (pageDocs.at(-1) ?? null) : null,
        hasMore,
        totalCount,
      };
    },
    async () => {
      const all = (await controls(entity, uid))
        .filter((c) => {
          if (c.kind !== "log") return false;
          if (options.startDate && c.date < options.startDate) return false;
          if (options.endDate && c.date > options.endDate) return false;
          return true;
        })
        .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
      const startIndex =
        typeof options.cursor === "string"
          ? Math.max(0, all.findIndex((c) => c.id === options.cursor) + 1)
          : 0;
      const slice = all.slice(startIndex, startIndex + pageSize);
      const hasMore = startIndex + pageSize < all.length;
      return {
        items: slice,
        nextCursor: hasMore ? (slice.at(-1)?.id ?? null) : null,
        hasMore,
        totalCount: all.length,
      };
    },
  );

  return {
    items: data.items,
    nextCursor: data.nextCursor,
    hasMore: data.hasMore,
    totalCount: data.totalCount,
    usedFallback,
  };
}
export function writeControl(
  t: { set: (r: DocumentReference, data: DocumentData) => unknown },
  entity: string,
  uid: string,
  row: Control,
) {
  const { id, kind, name, date, amount, data } = row;
  if (!Number.isSafeInteger(amount)) throw Error("Valor inválido");
  t.set(controlRef(entity, id), {
    entityId: entity,
    ownerId: uid,
    kind,
    name,
    date,
    amount,
    data,
    updatedAt: serverTimestamp(),
  });
}
export function audit(
  t: { set: (r: DocumentReference, data: DocumentData) => unknown },
  entity: string,
  uid: string,
  name: string,
  details: Record<string, string> = {},
) {
  writeControl(t, entity, uid, {
    id: "log_" + crypto.randomUUID(),
    kind: "log",
    name,
    date: new Date().toISOString().slice(0, 10),
    amount: 0,
    data: { ...details, usuario: uid },
  });
}
export async function saveControls(entity: string, uid: string, rows: Control[], action: string) {
  assertOnlineForWrite("salvar registros");
  if (!rows.length || rows.length > 450) throw Error("Selecione de 1 a 450 registros.");
  await runTransaction(db, async (t) => {
    const snapshots = await Promise.all(rows.map((r) => t.get(controlRef(entity, r.id))));
    rows.forEach((row, i) => {
      const old = snapshots[i]!;
      if ((old.get("updatedAt")?.toDate()?.toISOString() ?? "") !== (row.updated ?? ""))
        throw Error("Registro atualizado em outra sessão. Recarregue a página.");
      writeControl(t, entity, uid, row);
    });
    audit(t, entity, uid, action, { itens: String(rows.length), registro: rows[0]!.id });
  });
  const nowIso = new Date().toISOString();
  const { applyLocalMirrorMutation } = await import("./sync-engine");
  await applyLocalMirrorMutation({
    uid,
    entityId: entity,
    upserts: [
      {
        collection: "controls",
        records: rows.map((r) => ({ ...r, updated: nowIso })),
      },
    ],
  });
}
