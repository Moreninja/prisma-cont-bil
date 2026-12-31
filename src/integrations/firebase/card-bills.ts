import { doc, runTransaction, type Transaction } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { audit, controlRef, getControlById, writeControl, type Control } from "./controls";
import {
  prepareManualReconciliation,
  type ManualReconciliationParams,
} from "./manual-reconciliation";
import { writeEntry, type JournalEntryLineRecord } from "./accounting-db";
import { applyLocalMirrorMutation, writeSyncDeletionMarkers } from "./sync-engine";
import { writeAggregateDeltas, buildDeltasFromDraftEntries } from "./monthly-aggregates";
import {
  invoiceData,
  prepare,
  type CardContext,
  type Review,
  type Bill,
  type Candidate,
} from "@/lib/card-bills";
import { cents } from "@/lib/posting";
import type { SyncDeletionBatch } from "@/lib/local-mirror";

export interface BillStore {
  entity: string;
  uid: string;
  ctx: CardContext;
  controls: Control[];
  lines: JournalEntryLineRecord[];
}
const stale = () =>
  Error("Dados alterados em outra sessão. Atualize a cópia local e confira novamente.");
function version(store: BillStore) {
  const id = "cs_" + store.ctx.card.id;
  return (
    store.controls.find((c) => c.id === id) ?? {
      id,
      kind: "card_state",
      amount: 0,
      date: "",
      name: "Controle de faturas",
      data: {} as Record<string, string>,
    }
  );
}
async function guard(t: Transaction, s: BillStore, expected: Control, dates: string[]) {
  const [state, period, card] = await Promise.all(
    [expected.id, "period", s.ctx.card.id].map((id) => t.get(controlRef(s.entity, id))),
  );
  if (
    (state!.get("data.rev") ?? "") !== (expected.data["rev"] ?? "") ||
    card!.get("data.liability") !== s.ctx.card.data["liability"]
  )
    throw stale();
  const closed = String(period!.get("date") ?? "");
  if (dates.some((d) => !d || d <= closed))
    throw Error("Período encerrado. Nenhum ajuste retroativo é permitido.");
}
async function verifyLedger(t: Transaction, s: BillStore, entries: Candidate[]) {
  const ids = new Set(entries.map((e) => e.id));
  const lines = s.lines.filter((l) => ids.has(l.entry_id));
  await Promise.all([
    ...entries.map(async (e) => {
      const snap = await t.get(doc(db, "entities", s.entity, "journal_entries", e.id));
      if (
        snap.get("status") !== "posted" ||
        snap.get("entryDate") !== e.date ||
        (!e.opening && cents(snap.get("totalDebit")) !== Math.abs(e.amount))
      )
        throw stale();
    }),
    ...lines.map(async (l) => {
      const snap = await t.get(doc(db, "entities", s.entity, "journal_entry_lines", l.id));
      if (
        snap.get("entryId") !== l.entry_id ||
        snap.get("accountId") !== l.account_id ||
        cents(snap.get("credit")) !== cents(l.credit) ||
        cents(snap.get("debit")) !== cents(l.debit)
      )
        throw stale();
    }),
  ]);
}
async function checkRemoval(
  t: Transaction,
  s: BillStore,
  bill: Bill,
  lines: JournalEntryLineRecord[],
  entries: Bill["postings"],
) {
  for (const p of entries) {
    const pair = lines.filter((l) => l.entry_id === p.id);
    if (
      !p.id.startsWith(bill.id + "_") ||
      pair.length !== 2 ||
      !pair.some((l) => l.account_id === p.debit && cents(l.debit) === p.amount) ||
      !pair.some((l) => l.account_id === p.credit && cents(l.credit) === p.amount)
    )
      throw stale();
  }
  await Promise.all(
    entries.map(async (p) => {
      const snap = await t.get(doc(db, "entities", s.entity, "journal_entries", p.id));
      if (
        snap.get("idempotencyKey") !== p.id ||
        snap.get("entryDate") !== p.date ||
        snap.get("status") !== "posted"
      )
        throw stale();
    }),
  );
  await Promise.all(
    lines.map(async (l) => {
      const [line, a, b] = await Promise.all([
        t.get(doc(db, "entities", s.entity, "journal_entry_lines", l.id)),
        t.get(controlRef(s.entity, "lock_" + l.id)),
        t.get(controlRef(s.entity, "ilock_" + l.id)),
      ]);
      if (
        line.get("entryId") !== l.entry_id ||
        line.get("accountId") !== l.account_id ||
        line.get("debit") !== l.debit ||
        line.get("credit") !== l.credit
      )
        throw stale();
      if (a.get("data.match") || b.get("data.match"))
        throw Error("Desfaça a conciliação antes de excluir o lote.");
    }),
  );
}
// Monthly totals, journal chunks and the resume cursor share a transaction.
// The bill contains immutable typed items and schedules; only progress changes between blocks.
export async function saveBill(
  s: BillStore,
  review: Review | Control,
  remove = false,
  progress?: (n: number, total: number) => void,
) {
  assertOnlineForWrite("gravar fatura");
  const { uid, entity, ctx } = s;
  const existing = "kind" in review ? review : null;
  let bill: Bill;
  if ("kind" in review) {
    if (review.kind !== "card_invoice" || review.data["card"] !== ctx.card.id) throw stale();
    bill = invoiceData(review);
    if (!remove && review.data["status"] === "confirmed") throw Error("Fatura já importada.");
  } else {
    const result = prepare(review, ctx, "ci_" + crypto.randomUUID());
    if (result.errors.length) throw Error(result.errors.join(" "));
    bill = result.bill;
  }
  const payload = JSON.stringify(bill);
  if (new TextEncoder().encode(payload).length > 850000)
    throw Error("Fatura muito extensa. O documento excede o tamanho seguro.");
  if (bill.liability !== ctx.card.data["liability"] || bill.id !== (existing?.id ?? bill.id))
    throw stale();
  let state = version(s);
  if (state.data["pending"] && state.data["pending"] !== bill.id)
    throw Error("Conclua o lote pendente antes de continuar.");
  if (
    remove &&
    (ctx.bills.some((b) => b.due > bill.due) ||
      ctx.payments.some((p) => p.data["bill"] === bill.id))
  )
    throw Error("Remova primeiro os vínculos de pagamentos e as faturas posteriores deste cartão.");
  if (!remove && existing?.data["status"] === "deleting")
    throw Error("Retome a exclusão interrompida.");
  const total = bill.postings.length;
  // Each existing purchase can belong to a single invoice. These controls
  // protect linked entries from concurrent edits without changing the journal.
  const linked = bill.items.filter(
    (i) =>
      i.choice &&
      !["info", "opening", "new", "finance"].includes(i.choice) &&
      !i.choice.startsWith("plan:"),
  );
  if (linked.length > 400) throw Error("Limite de 400 vínculos com o razão por fatura.");
  const locks: Control[] = linked.map((i) => ({
    id: "cp_" + i.choice,
    kind: "card_link",
    name: "Compra vinculada",
    date: bill.due,
    amount: 0,
    data: { bill: bill.id, entry: i.choice, card: bill.card },
  }));
  const createLocks = !existing && !remove;
  let cursor = Number(existing?.data["cursor"] ?? 0),
    first = true;
  const targets = new Set(bill.postings.slice(0, cursor).map((p) => p.id));
  const ownLines = s.lines.filter((l) => targets.has(l.entry_id));
  if (
    remove &&
    ownLines.some((l) =>
      s.controls.some(
        (c) => (c.id === "lock_" + l.id || c.id === "ilock_" + l.id) && c.data["match"],
      ),
    )
  )
    throw Error("Há lançamentos conciliados. Desfaça os vínculos antes de excluir.");
  do {
    const next = remove ? Math.max(cursor - 3, 0) : Math.min(cursor + 3, total);
    const done = remove ? next === 0 : next === total;
    const chunk = bill.postings.slice(Math.min(cursor, next), Math.max(cursor, next));
    const ids = chunk.map((p) => p.id);
    const lines = ownLines.filter((l) => ids.includes(l.entry_id));
    const operation: Control = {
      id: bill.id,
      kind: "card_invoice",
      name: bill.bank + " · " + bill.due,
      date: bill.due,
      amount: bill.total,
      data: {
        card: bill.card,
        payload,
        status: done ? "confirmed" : remove ? "deleting" : "importing",
        cursor: String(next),
      },
    };
    const stamp: Control = {
      ...state,
      amount: state.amount + 1,
      date: bill.due,
      data: { rev: crypto.randomUUID(), pending: done ? "" : bill.id },
    };
    const deletions: SyncDeletionBatch[] = remove
      ? [
          { collection: "journal_entries", ids },
          { collection: "journal_entry_lines", ids: lines.map((l) => l.id) },
          ...(done
            ? [{ collection: "controls" as const, ids: [bill.id, ...locks.map((l) => l.id)] }]
            : []),
        ]
      : [];
    const result = await runTransaction(db, async (t) => {
      await guard(t, s, state, [bill.close, bill.due, ...bill.postings.map((p) => p.date)]);
      if (first) {
        const current = await t.get(controlRef(entity, bill.id));
        if (
          existing
            ? current.get("data.payload") !== payload ||
              current.get("data.cursor") !== String(cursor)
            : current.exists()
        )
          throw stale();
        const claimed = await Promise.all(locks.map((l) => t.get(controlRef(entity, l.id))));
        if (claimed.some((c) => (existing ? c.get("data.bill") !== bill.id : c.exists())))
          throw stale();
        if (!remove) {
          const requested = new Set(bill.items.map((i) => i.choice));
          const verified = ctx.ledger.filter(
            (e) => requested.has(e.id) || (requested.has("opening") && e.opening),
          );
          if (locks.some((l) => !verified.some((e) => e.id === l.data["entry"]))) throw stale();
          await verifyLedger(t, s, verified);
        }
      }
      if (remove) await checkRemoval(t, s, bill, lines, chunk);
      const drafts = chunk.map((p) => ({
        entryDate: p.date,
        origin: "manual" as const,
        description: "Cartão · " + p.description,
        postImmediately: true,
        accountsById: ctx.accounts,
        idempotencyKey: p.id,
        lines: [p.debit, p.credit].map((account_id, k) => ({
          account_id,
          debit: k ? 0 : p.amount / 100,
          credit: k ? p.amount / 100 : 0,
          currency: "BRL",
          memo: null,
          contact_id: null,
        })),
      }));
      const sign = remove ? -1 : 1;
      const aggregates = await writeAggregateDeltas(
        t,
        entity,
        uid,
        buildDeltasFromDraftEntries(drafts, sign),
        sign * chunk.length,
      );
      const journals = remove
        ? []
        : drafts.map((d) => writeEntry(t, entity, uid, d, d.idempotencyKey));
      if (remove) {
        for (const group of deletions)
          for (const id of group.ids) t.delete(doc(db, "entities", entity, group.collection, id));
        writeSyncDeletionMarkers(t, entity, uid, deletions);
      }
      if (first && createLocks) for (const l of locks) writeControl(t, entity, uid, l);
      if (!(remove && done)) writeControl(t, entity, uid, operation);
      writeControl(t, entity, uid, stamp);
      if (done)
        audit(t, entity, uid, remove ? "Exclusão definitiva de fatura" : "Importação de fatura", {
          lote: bill.id,
        });
      return { aggregates, journals };
    });
    state = stamp;
    const records = [
      ...result.aggregates,
      stamp,
      ...(first && createLocks ? locks : []),
      ...(remove && done ? [] : [operation]),
    ];
    await applyLocalMirrorMutation({
      uid,
      entityId: entity,
      upserts: [
        { collection: "controls", records },
        { collection: "journal_entries", records: result.journals.map((j) => j.entry) },
        { collection: "journal_entry_lines", records: result.journals.flatMap((j) => j.lines) },
      ],
      deletes: deletions,
      recordServerDeletions: false,
    });
    cursor = next;
    first = false;
    progress?.(cursor, total);
  } while (remove ? cursor > 0 : cursor < total);
  const saved = await getControlById(entity, bill.id);
  if (remove ? saved !== null : saved?.data["status"] !== "confirmed") throw stale();
}

// A ledger payment already debits the liability and credits the bank.
// Allocation and optional matching share one atomic commit. No new journal entry.
export async function linkPayment(
  s: BillStore,
  bill: Bill,
  entry: Candidate,
  remove = false,
  match?: ManualReconciliationParams,
) {
  assertOnlineForWrite("vincular pagamento");
  const { uid, entity } = s;
  const state = version(s);
  if (
    state.data["pending"] ||
    entry.amount >= 0 ||
    !entry.bank ||
    entry.opening ||
    bill.card !== s.ctx.card.id
  )
    throw stale();
  const payment: Control = {
    id: "cp_" + entry.id,
    kind: "card_payment",
    name: entry.name,
    date: entry.date,
    amount: -entry.amount,
    data: { card: bill.card, bill: bill.id, entry: entry.id },
  };
  const next = {
    ...state,
    amount: state.amount + 1,
    date: entry.date,
    data: { rev: crypto.randomUUID(), pending: "" },
  };
  const deletes: SyncDeletionBatch[] = remove
    ? [{ collection: "controls", ids: [payment.id] }]
    : [];
  if (
    match &&
    (remove ||
      match.undo ||
      match.entityId !== entity ||
      match.ownerId !== uid ||
      match.ledgerAccountId !== entry.counterpart ||
      !s.lines.some(
        (l) =>
          l.entry_id === entry.id &&
          l.id === match.matchControl.data["ledger"] &&
          l.account_id === entry.counterpart,
      ))
  )
    throw stale();
  const task = match && prepareManualReconciliation(match);
  const linked = await runTransaction(db, async (t) => {
    await guard(t, s, state, [entry.date]);
    const snap = await t.get(controlRef(entity, payment.id));
    const target = await t.get(controlRef(entity, bill.id));
    if (
      target.get("data.status") !== "confirmed" ||
      (remove ? snap.get("data.bill") !== bill.id : snap.exists())
    )
      throw stale();
    let updated: string[] = [];
    if (remove) {
      t.delete(snap.ref);
      writeSyncDeletionMarkers(t, entity, uid, deletes);
    } else {
      await verifyLedger(t, s, [entry]);
      if (match && task) {
        const bank = await t.get(
          doc(db, "entities", entity, "bank_transactions", match.matchControl.data["bank"]!),
        );
        if (
          bank.get("bankAccountId") !== match.matchControl.data["account"] ||
          bank.get("txnDate") !== entry.date ||
          cents(bank.get("amount")) !== entry.amount ||
          ["duplicate", "ignored"].includes(bank.get("processingStatus"))
        )
          throw stale();
        updated = await task.write(t);
      }
      writeControl(t, entity, uid, payment);
    }
    writeControl(t, entity, uid, next);
    audit(t, entity, uid, remove ? "Pagamento desvinculado" : "Pagamento de fatura vinculado", {
      fatura: bill.id,
      lancamento: entry.id,
    });
    return updated;
  });
  if (task) await task.apply(linked);
  await applyLocalMirrorMutation({
    uid,
    entityId: entity,
    upserts: [{ collection: "controls", records: remove ? [next] : [payment, next] }],
    deletes,
    recordServerDeletions: false,
  });
}
