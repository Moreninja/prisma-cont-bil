import {
  collection,
  doc,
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
  type QueryDocumentSnapshot,
  type DocumentReference,
  type DocumentData,
} from "firebase/firestore";
import { db } from "@/lib/firebase";

// Stable cursor, including for accounts with more than one page of history.
export async function readAll(q: Query) {
  const docs: QueryDocumentSnapshot[] = [];
  for (;;) {
    const last = docs.at(-1);
    const page = await getDocs(
      query(q, orderBy(documentId()), ...(last ? [startAfter(last)] : []), limit(500)),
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
export async function controls(entity: string, uid: string) {
  const rows = await readAll(
    query(collection(db, "entities", entity, "controls"), where("ownerId", "==", uid)),
  );
  return rows.docs.map(
    (r) =>
      ({
        ...r.data(),
        id: r.id,
        updated: r.get("updatedAt")?.toDate()?.toISOString() ?? "",
      }) as Control,
  );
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
}
