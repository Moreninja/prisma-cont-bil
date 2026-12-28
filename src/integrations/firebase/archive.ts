import {
  collection,
  doc,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { isInternalSyncControlKind } from "@/lib/local-mirror";
import { readAll } from "./controls";
import { cents } from "@/lib/posting";

const tables = [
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
type Table = (typeof tables)[number];
type Item = { id: string; data: DocumentData };
export interface Archive {
  version: 2;
  entity: string;
  name: string;
  owner: string;
  created: string;
  collections: Record<Table, Item[]>;
}
export async function snapshot(entity: string, name: string, owner: string): Promise<Archive> {
  const collections = {} as Archive["collections"];
  for (const key of tables) {
    const rows = await readAll(
      query(collection(db, "entities", entity, key), where("ownerId", "==", owner)),
    );
    collections[key] = rows.docs
      .filter((d) => {
        if (key !== "controls") return true;
        const k = String(d.get("kind") ?? "");
        return k !== "access" && !isInternalSyncControlKind(k);
      })
      .map((d) => ({ id: d.id, data: d.data() }));
  }
  return { version: 2, entity, name, owner, created: new Date().toISOString(), collections };
}
export function checkArchive(a: Archive, uid: string) {
  if (a.version !== 2 || a.owner !== uid) throw Error("Versão ou titular incompatível");
  const c = a.collections;
  for (const k of tables) {
    const items = c[k];
    if (
      !Array.isArray(items) ||
      new Set(items.map((i) => i.id)).size !== items.length ||
      items.some(
        (i) =>
          !/^[a-zA-Z0-9_-]{1,128}$/.test(i.id) ||
          i.data["entityId"] !== a.entity ||
          i.data["ownerId"] !== uid,
      )
    )
      throw Error("Coleção inválida " + k);
  }
  if (c.import_batches.some((r) => r.data["status"] !== "confirmed"))
    throw Error("Conclua os lotes antes de criar o backup.");
  if (c.controls.some((r) => r.id.startsWith("access_") || r.data["kind"] === "access"))
    throw Error("Acessos não podem ser importados.");
  const accounts = new Set(c.chart_of_accounts.map((a) => a.id));
  const entries = new Set(c.journal_entries.map((r) => r.id));
  const totals = new Map<string, [number, number]>();
  for (const { data: l } of c.journal_entry_lines) {
    if (!accounts.has(l["accountId"]) || !entries.has(l["entryId"]))
      throw Error("Partida sem vínculo");
    const t = totals.get(l["entryId"]) ?? [0, 0];
    t[0] += cents(l["debit"]);
    t[1] += cents(l["credit"]);
    totals.set(l["entryId"], t);
  }
  for (const r of c.journal_entries) {
    const [d, credit] = totals.get(r.id) ?? [0, 0];
    if (
      r.data["status"] !== "draft" &&
      (!d ||
        d !== credit ||
        d !== cents(r.data["totalDebit"]) ||
        credit !== cents(r.data["totalCredit"]))
    )
      throw Error("Diário inconsistente. Gere nova cópia sem operações simultâneas.");
  }
}
export async function restore(a: Archive, uid: string) {
  assertOnlineForWrite("restaurar backup");
  checkArchive(a, uid);
  const e = "ent_" + crypto.randomUUID();
  const target = doc(db, "entities", e);
  const c = a.collections;
  const remap = new Map(
    c.financial_transactions
      .filter((r) => r.data["bankTransactionId"])
      .map((r) => [r.id, "ft_" + r.data["bankTransactionId"]]),
  );
  if (new Set(remap.values()).size !== remap.size)
    throw Error("Há movimentos duplicados. Confira a origem.");
  const ref = (k: Table, id: string) => doc(db, "entities", e, k, id);
  const common = { createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
  await setDoc(target, {
    ownerId: uid,
    name: "Restauração incompleta " + e.slice(-6),
    functionalCurrency: "BRL",
    role: "owner",
    ...common,
  });
  for (const k of tables) {
    const rows = c[k].filter((r) => k !== "controls" || r.id !== "period");
    for (let i = 0; i < rows.length; i += 6) {
      const batch = writeBatch(db);
      for (const r of rows.slice(i, i + 6)) {
        const data: DocumentData = { ...r.data, entityId: e, ...common };
        let id = r.id;
        if (k === "controls") {
          delete data["createdAt"];
          if (id.startsWith("paid_")) id = "paid_" + (remap.get(id.slice(5)) ?? id.slice(5));
          if (data["kind"] === "log") data["data"] = { ...data["data"], origem: a.created };
        }
        if (k === "financial_transactions") id = remap.get(id) ?? id;
        for (const key of ["financialTransactionId", "transferPairTxnId"])
          if (remap.has(data[key])) data[key] = remap.get(data[key]);
        if (k === "chart_of_accounts") data["isActive"] = true;
        if (k === "journal_entries") data["status"] = "draft";
        if (k === "import_batches") data["status"] = "processing";
        batch.set(ref(k, id), data);
      }
      await batch.commit();
    }
    if (k === "bank_transactions")
      for (const r of c.import_batches)
        await updateDoc(ref("import_batches", r.id), {
          status: "confirmed",
          updatedAt: serverTimestamp(),
        });
    if (k === "journal_entry_lines") {
      for (const r of c.journal_entries)
        if (r.data["status"] !== "draft") {
          await updateDoc(ref("journal_entries", r.id), {
            status: "posted",
            updatedAt: serverTimestamp(),
          });
          if (r.data["status"] === "reversed")
            await updateDoc(ref("journal_entries", r.id), {
              status: "reversed",
              updatedAt: serverTimestamp(),
            });
        }
      for (const r of c.chart_of_accounts)
        if (!r.data["isActive"])
          await updateDoc(ref("chart_of_accounts", r.id), {
            isActive: false,
            updatedAt: serverTimestamp(),
          });
    }
  }
  const period = c.controls.find((r) => r.id === "period");
  if (period)
    await setDoc(ref("controls", "period"), {
      ...period.data,
      entityId: e,
      updatedAt: serverTimestamp(),
    });
  const copy = await snapshot(e, a.name, uid);
  checkArchive(copy, uid);
  if (tables.some((k) => copy.collections[k].length !== c[k].length))
    throw Error("Contagem divergente na restauração");
  await updateDoc(target, {
    name: ("Cópia · " + a.name).slice(0, 120),
    updatedAt: serverTimestamp(),
  });
  return e;
}
