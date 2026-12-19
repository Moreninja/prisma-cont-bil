import { useState } from "react";
import { runTransaction, doc, serverTimestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { controlRef, writeControl, audit, type Control } from "@/integrations/firebase/controls";
import { cents } from "@/lib/posting";
import { combination, sum } from "@/lib/books";
import { formatDate, normalizeText } from "@/lib/format";
import { Grid, money, record, type Props } from "./shared";
import { Journal } from "./reports";

export function Review({ x }: Props) {
  const [account, setAccount] = useState("");
  const rows = x.trial.filter(
    (r) =>
      r.account.account_type === "analytic" &&
      (x.byId.get("checks")?.data[r.account.id] ||
        (r.account.nature === 4 ? "Resultado" : r.account.nature <= 3 ? "Patrimonial" : "")) ===
        (x.page === "resultado" ? "Resultado" : "Patrimonial"),
  );
  const selected = rows.find((r) => r.account.id === account);
  const key = (id: string) => "rev_" + id + "_" + x.end.slice(0, 7);
  return (
    <>
      <p>Confira a composição de cada saldo e registre o valor documentado no fechamento.</p>
      <Grid
        headers={[
          "Conta",
          "Descrição",
          "Débito",
          "Crédito",
          "Contábil",
          "Documento",
          "Diferença",
          "Observação",
        ]}
        rows={rows.map((r) => {
          const check = x.byId.get(key(r.account.id));
          const v = x.page === "resultado" ? r.debit - r.credit : r.balance;
          return [
            r.account.code,
            r.account.description,
            r.debit,
            r.credit,
            v,
            check?.amount ?? null,
            check ? v - check.amount : "Pendente",
            check?.name ?? "",
          ];
        })}
        action={(i) => <button onClick={() => setAccount(rows[i]!.account.id)}>Conferir</button>}
      />
      {selected && (
        <section>
          <h2>{selected.account.description}</h2>
          <Journal x={x} rows={x.period.filter((l) => l.account_id === account)} />
          <form
            key={account}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void x.run(() =>
                x.save(
                  [
                    record(
                      "review",
                      String(f.get("note")),
                      x.end,
                      cents(Number(f.get("value"))),
                      {},
                      key(account),
                    ),
                  ],
                  "Conferência",
                ),
              );
            }}
          >
            <label>
              Documento (+ D / − C)
              <input
                required
                type="number"
                step=".01"
                name="value"
                defaultValue={(x.byId.get(key(account))?.amount ?? 0) / 100}
              />
            </label>
            <label>
              Composição e pendências
              <input name="note" required defaultValue={x.byId.get(key(account))?.name} />
            </label>
            <button>Registrar</button>
          </form>
        </section>
      )}
    </>
  );
}

type Item = { id: string; date: string; value: number; name: string };
export function Reconciliation({ x }: Props) {
  const [bankId, select] = useState("");
  const [days, tolerance] = useState(3);
  const [a, left] = useState<string[]>([]),
    [b, right] = useState<string[]>([]);
  const bank = x.banks.find((bank) => bank.id === bankId);
  const matches = x.items.filter((r) => r.kind === "match" && !r.data["undone"]);
  const used = new Set(
    matches.flatMap((m) => [...m.data["bank"]!.split(","), ...m.data["ledger"]!.split(",")]),
  );
  const tx = x.transactions.filter((t) => !["ignored", "duplicate"].includes(t.processing_status));
  const statements = tx
    .filter((t) => t.bank_account_id === bankId && x.within(t.txn_date) && !used.has(t.id))
    .map((t) => ({
      id: t.id,
      date: t.txn_date,
      value: cents(t.amount),
      name: t.original_description,
    }));
  const ledger = x.period
    .filter(
      (l) =>
        l.account_id === bank?.ledger_account_id && !used.has(l.id) && l.entry.origin !== "opening",
    )
    .map((l) => ({ id: l.id, date: l.date, value: l.value, name: l.entry.description }));
  const sumOf = (rows: Item[], ids: string[]) =>
    sum(
      rows.filter((l) => ids.includes(l.id)),
      (l) => l.value,
    );
  const delta = sumOf(statements, a) - sumOf(ledger, b);
  const reset = () => {
    left([]);
    right([]);
  };
  const suggest = (source: Item[], target: Item[], ids: string[], set: (v: string[]) => void) => {
    const first = source.find((r) => ids.includes(r.id));
    if (!first) return;
    const options = target
      .filter((r) => Math.abs(Date.parse(r.date) - Date.parse(first.date)) <= days * 86400000)
      .sort(
        (l, r) =>
          Number(normalizeText(r.name).includes(normalizeText(first.name))) -
          Number(normalizeText(l.name).includes(normalizeText(first.name))),
      );
    set(combination(options, sumOf(source, ids)));
  };
  const post = async (m: Control, undo = false) => {
    const bankIds = m.data["bank"]!.split(","),
      ledgerIds = m.data["ledger"]!.split(",");
    const linked = x.financial.filter(
      (f) =>
        bankIds.includes(f.bank_transaction_id ?? "") ||
        x.lines.some(
          (l) =>
            l.entry_id === f.journal_entry_id &&
            ledgerIds.includes(l.id) &&
            l.account_id === bank?.ledger_account_id,
        ),
    );
    const ids = bankIds.concat(ledgerIds);
    if (ids.length > 200) throw Error("Divida a conciliação em grupos de até 200 itens.");
    await runTransaction(db, async (t) => {
      const locks = await Promise.all(ids.map((id) => t.get(controlRef(x.e, "lock_" + id))));
      const sources = await Promise.all(
        linked.map((f) => t.get(doc(db, "entities", x.e, "financial_transactions", f.id))),
      );
      locks.forEach((l) => {
        if ((l.get("data.match") ?? "") !== (undo ? m.id : ""))
          throw Error("Conciliação alterada. Atualize a página.");
        writeControl(
          t,
          x.e,
          x.u,
          record("lock", "Vínculo", m.date, 0, { match: undo ? "" : m.id }, l.id),
        );
      });
      sources.forEach((s) =>
        t.update(s.ref, {
          reconciliationStatus: undo ? "pending" : "reconciled",
          updatedAt: serverTimestamp(),
        }),
      );
      writeControl(t, x.e, x.u, undo ? { ...m, data: { ...m.data, undone: "1" } } : m);
      audit(t, x.e, x.u, undo ? "Desconciliação" : "Conciliação", { grupo: m.id });
    });
    reset();
  };
  const side = (title: string, items: Item[], ids: string[], set: (v: string[]) => void) => (
    <section className="min-w-0">
      <h2>
        {title} · {money(sumOf(items, ids))}
      </h2>
      <div className="max-h-96 overflow-auto">
        {items.map((r) => (
          <label key={r.id} className="flex gap-2 border-b py-2 text-xs">
            <input
              type="checkbox"
              checked={ids.includes(r.id)}
              onChange={(e) =>
                set(e.target.checked ? [...ids, r.id] : ids.filter((i) => i !== r.id))
              }
            />
            {formatDate(r.date)} {r.name}
            <b className="ml-auto">{money(r.value)}</b>
          </label>
        ))}
        {!items.length && "Sem pendências"}
      </div>
    </section>
  );
  const done = matches.filter((m) => m.data["account"] === bankId && x.within(m.date));
  return (
    <>
      <Grid
        headers={["Banco", "Extrato", "Razão", "Diferença", "A conferir"]}
        rows={x.banks.map((r) => {
          const rows = tx.filter(
            (t) =>
              t.bank_account_id === r.id &&
              t.txn_date <= x.end &&
              (!r.opening_balance_date || t.txn_date >= r.opening_balance_date),
          );
          const value =
            (r.opening_balance_date && r.opening_balance_date > x.end
              ? 0
              : cents(r.opening_balance ?? 0)) + sum(rows, (t) => cents(t.amount));
          const actual = x.trial.find((t) => t.account.id === r.ledger_account_id)?.balance ?? 0;
          return [
            r.name,
            value,
            actual,
            value - actual,
            String(rows.filter((t) => !used.has(t.id)).length),
          ];
        })}
        action={(i) => (
          <button
            onClick={() => {
              reset();
              select(x.banks[i]!.id);
            }}
          >
            Conciliar
          </button>
        )}
      />
      {bank && (
        <>
          <h2>{bank.name}</h2>
          <div className="grid gap-3 xl:grid-cols-2">
            {side("Extrato", statements, a, left)}
            {side("Razão", ledger, b, right)}
          </div>
          <div className="tools">
            <label>
              Dias de tolerância{" "}
              <input
                type="number"
                min="0"
                value={days}
                onChange={(e) => tolerance(+e.target.value)}
              />
            </label>
            <button
              onClick={() =>
                a.length
                  ? suggest(statements, ledger, a, right)
                  : suggest(ledger, statements, b, left)
              }
            >
              Sugerir combinação
            </button>
            <span>Diferença {money(delta)}</span>
            <button
              disabled={x.busy || !!delta || !a.length || !b.length}
              className="primary"
              onClick={() =>
                void x.run(() =>
                  post(
                    record("match", bank.name, x.end, sumOf(statements, a), {
                      bank: a.join(","),
                      ledger: b.join(","),
                      account: bankId,
                    }),
                  ),
                )
              }
            >
              Conciliar seleção
            </button>
          </div>
          <p>
            Selecione um ou mais itens. A sugestão examina até 40 candidatos do mesmo sinal e
            prioriza o histórico. Confira os valores antes de conciliar.
          </p>
          <Grid
            headers={["Fechamento", "Total", "Itens de extrato", "Partidas"]}
            rows={done.map((m) => [
              formatDate(m.date),
              m.amount,
              String(m.data["bank"]!.split(",").length),
              String(m.data["ledger"]!.split(",").length),
            ])}
            action={(i) => (
              <button onClick={() => void x.run(() => post(done[i]!, true))}>Desconciliar</button>
            )}
          />
        </>
      )}
    </>
  );
}
