import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { iso, month, sum } from "@/lib/books";
import { formatDate, normalizeText } from "@/lib/format";
import { cents } from "@/lib/posting";
import { applyRuleMatchesInBatch } from "@/integrations/firebase/accounting-db";
import { available, openAmount, pending } from "./flow";
import { Grid, Metrics, money, type Props } from "./shared";

export function Dashboard({ x }: Props) {
  const financial = x.financial.filter(
    (f) => x.within(f.txn_date) && !f.is_transfer && f.classification_status !== "ignored",
  );
  const unposted = financial.filter((f) => f.accounting_status === "pending");
  const synced = new Set(x.financial.map((f) => f.bank_transaction_id));
  const missing = x.transactions.filter(
    (t) =>
      x.within(t.txn_date) &&
      !synced.has(t.id) &&
      !["duplicate", "ignored"].includes(t.processing_status),
  );
  const due = pending(x).filter((r) => r.date <= x.end);
  const profit = x.period.filter(
    (l) =>
      x.accountById.get(l.account_id)?.nature === 4 &&
      !["opening", "closing"].includes(l.entry.origin),
  );
  const groups = x.trial.filter((r) => r.account.account_type === "analytic");
  const net = -sum(profit, (l) => l.value),
    revenue = sum(profit, (l) => l.credit);
  const equity = -sum(
    groups.filter((r) => [3, 4].includes(r.account.nature)),
    (r) => r.balance,
  );
  const moves = Array.from({ length: 6 }, (_, i) => {
    const d = month(x.end, i - 5).slice(0, 7);
    const rows = x.financial.filter(
      (f) =>
        f.txn_date.startsWith(d) &&
        f.txn_date <= x.end &&
        !f.is_transfer &&
        f.classification_status !== "ignored",
    );
    return {
      d,
      income: sum(rows, (r) => Math.max(0, cents(r.amount))),
      expense: -sum(rows, (r) => Math.min(0, cents(r.amount))),
    };
  });
  const max = Math.max(1, ...moves.flatMap((r) => [r.income, r.expense]));
  const bankRows = x.banks.map((b) => {
    const account = x.trial.find((r) => r.account.id === b.ledger_account_id);
    const value = available({ ...x, banks: [b] }, x.end);
    return [b.name, value, account?.balance ?? 0, value - (account?.balance ?? 0)] as const;
  });
  const expenses = x.categories
    .map((c) => ({
      name: c.name,
      value:
        -sum(
          financial.filter((f) => !f.has_splits && f.amount < 0 && f.category_id === c.id),
          (f) => cents(f.amount),
        ) +
        sum(
          x.splits.filter(
            (s) =>
              s.category_id === c.id &&
              financial.some((f) => f.id === s.financial_transaction_id && f.amount < 0),
          ),
          (s) => cents(s.amount),
        ),
    }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value);
  return (
    <>
      {x.page === "dashboard" && (
        <>
          <Metrics
            values={{
              "Disponível no fim do período": money(available(x, x.end)),
              "Receitas · créditos": money(revenue),
              "Despesas · débitos": money(revenue - net),
              "Resultado contábil": money(net),
              "PL com resultado": money(equity),
              "A pagar até o fim": money(-sum(due, (r) => Math.min(0, openAmount(r)))),
              "A receber até o fim": money(sum(due, (r) => Math.max(0, openAmount(r)))),
              "Bancos sem diferença":
                bankRows.filter((r) => !r[3]).length + " / " + bankRows.length,
              "Taxa de resultado": revenue ? ((net / revenue) * 100).toFixed(1) + "%" : "—",
              "Pendências financeiras": String(unposted.length + missing.length),
            }}
          />
          <div className="grid gap-4 lg:grid-cols-2">
            <section>
              <h2>Entradas e saídas financeiras</h2>
              <p>Seis meses até a data final · exclui transferências identificadas</p>
              {moves.map((m) => (
                <div
                  key={m.d}
                  className="mt-3 grid grid-cols-[4rem_1fr_7rem] items-center gap-2 text-xs"
                >
                  <span>{m.d}</span>
                  <div>
                    <div
                      className="mb-1 h-2 rounded bg-teal-500"
                      style={{ width: (m.income / max) * 100 + "%" }}
                    />
                    <div
                      className="h-2 rounded bg-amber-500"
                      style={{ width: (m.expense / max) * 100 + "%" }}
                    />
                  </div>
                  <div className="text-right tabular-nums">
                    <div>{money(m.income)}</div>
                    <div>{money(m.expense)}</div>
                  </div>
                </div>
              ))}
            </section>
            <section>
              <h2>Maiores saídas por categoria</h2>
              {!expenses.length && <p>Classifique os movimentos para visualizar o gráfico.</p>}
              {expenses.slice(0, 8).map((c, i) => (
                <div key={i} className="mt-3 text-xs">
                  <div className="flex justify-between">
                    <span>{c.name}</span>
                    <span>{money(c.value)}</span>
                  </div>
                  <div
                    className="mt-1 h-2 rounded bg-sky-500"
                    style={{ width: (c.value / expenses[0]!.value) * 100 + "%" }}
                  />
                </div>
              ))}
            </section>
          </div>
          <Grid
            headers={["Banco", "Extrato", "Contabilidade", "Diferença"]}
            rows={bankRows.map((r) => [...r])}
          />
        </>
      )}
      <h2>Central de pendências</h2>
      <div className="tools">
        <Link to="/movimentacoes">Sincronizar e contabilizar</Link>
        <Link to="/classificar">Classificar em lote</Link>
        <Link to="/conciliacao">Conciliar bancos</Link>
        <Link to="/fluxo">Fluxo projetado</Link>
      </div>
      <Grid
        headers={["Data", "Pendência", "Descrição", "Valor"]}
        rows={[
          ...missing.map((t) => [
            formatDate(t.txn_date),
            "Sincronizar",
            t.original_description,
            cents(t.amount),
          ]),
          ...unposted.map((f) => [
            formatDate(f.txn_date),
            f.classification_status === "classified" ? "Contabilizar" : "Classificar",
            f.description,
            cents(f.amount),
          ]),
          ...due
            .filter((r) => r.date < iso())
            .map((r) => [formatDate(r.date), "Vencido", r.name, openAmount(r)]),
          ...x.entries
            .filter((e) => x.within(e.entry_date) && e.status === "draft")
            .map((e) => [
              formatDate(e.entry_date),
              "Rascunho",
              e.description,
              cents(e.total_debit),
            ]),
        ]}
      />
    </>
  );
}

export function Classify({ x }: Props) {
  return <EditRows x={x} key={x.financial.map((f) => f.id + f.updated_at).join("|")} />;
}
function EditRows({ x }: Props) {
  const rows = x.financial.filter(
    (f) =>
      f.accounting_status === "pending" &&
      !f.is_transfer &&
      !f.has_splits &&
      f.classification_status !== "ignored" &&
      x.within(f.txn_date),
  );
  const [selected, set] = useState<number[]>([]),
    [category, choose] = useState(""),
    [contact, person] = useState("");
  const [draft, edit] = useState<Record<string, string>>({});
  const [history, undo] = useState<Record<string, string>[]>([]);
  const change = (next: Record<string, string>) => {
    undo([...history.slice(-19), draft]);
    edit(next);
  };
  const lookup = new Map<string, Set<string>>();
  const key = (s: string, n: number) => normalizeText(s).replace(/\d+/g, "").trim() + Math.sign(n);
  for (const f of x.financial)
    if (f.category_id && f.classification_status === "classified" && !f.is_transfer) {
      const k = key(f.description, f.amount),
        ids = lookup.get(k) ?? new Set<string>();
      ids.add(f.category_id);
      lookup.set(k, ids);
    }
  const suggested = rows.map((f) => {
    const ids = lookup.get(key(f.description, f.amount));
    return ids?.size === 1 ? [...ids][0] : undefined;
  });
  const cat = (id?: string | null) =>
    x.categories.find((c) => c.id === id && c.is_active)?.name ?? "";
  return (
    <>
      <p>
        Selecione as linhas e confirme. Sugestões usam históricos com uma única categoria conhecida
        e o mesmo sinal. Cole uma coluna do Excel no campo Referência, na ordem original das linhas.
      </p>
      <div className="tools">
        <select value={category} onChange={(e) => choose(e.target.value)}>
          <option value="">Sugestão ou categoria existente</option>
          {x.categories
            .filter((c) => c.is_active)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
        <select value={contact} onChange={(e) => person(e.target.value)}>
          <option value="">Manter contato</option>
          {x.contacts.map((c) => (
            <option key={c.id} value={c.id}>
              {c.legal_name}
            </option>
          ))}
        </select>
        <button
          disabled={!selected.length}
          onClick={() => {
            const first = rows[selected[0]!]!;
            change({
              ...draft,
              ...Object.fromEntries(
                selected.map((i) => [rows[i]!.id, draft[first.id] ?? first.reference ?? ""]),
              ),
            });
          }}
        >
          Preencher para baixo
        </button>
        <button
          disabled={!history.length}
          onClick={() => {
            edit(history.at(-1)!);
            undo(history.slice(0, -1));
          }}
        >
          Desfazer edição
        </button>
        <button
          disabled={x.busy || !selected.length}
          className="primary"
          onClick={() =>
            void x.run(async () => {
              const updates = selected.map((i) => {
                const f = rows[i]!,
                  categoryId = category || f.category_id || suggested[i];
                if (!categoryId || !cat(categoryId)) throw Error("Há linhas sem categoria válida.");
                return {
                  txnId: f.id,
                  contactId: contact || f.contact_id,
                  categoryId,
                  reference: draft[f.id] ?? f.reference,
                  classificationStatus: "classified" as const,
                };
              });
              await applyRuleMatchesInBatch(x.e, updates);
              edit({});
              undo([]);
            })
          }
        >
          Aplicar em {selected.length}
        </button>
      </div>
      <Grid
        onSelect={set}
        headers={["Data", "Histórico", "Valor", "Atual", "Sugerida"]}
        rows={rows.map((f, i) => [
          formatDate(f.txn_date),
          f.description,
          cents(f.amount),
          cat(f.category_id),
          cat(suggested[i]),
        ])}
        action={(i) => {
          const r = rows[i]!;
          return (
            <input
              aria-label={"Referência " + (i + 1)}
              placeholder="Referência"
              value={draft[r.id] ?? r.reference ?? ""}
              onChange={(e) => change({ ...draft, [r.id]: e.target.value })}
              onPaste={(e) => {
                const values = e.clipboardData.getData("text").trimEnd().split(/\r?\n/);
                if (values.length > 1) {
                  e.preventDefault();
                  change({
                    ...draft,
                    ...Object.fromEntries(
                      values
                        .slice(0, rows.length - i)
                        .map((v, j) => [rows[i + j]!.id, v.split("\t")[0] ?? ""]),
                    ),
                  });
                }
              }}
            />
          );
        }}
      />
    </>
  );
}
