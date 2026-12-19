import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  Grid,
  Metrics,
  money,
  record,
  readAmount,
  Accounts,
  type Props,
  type Books,
} from "./shared";
import { month, months, sum, type Line } from "@/lib/books";
import { formatDate } from "@/lib/format";
import { createJournalEntryWithLines } from "@/integrations/firebase/accounting-db";
import { useSearch } from "@tanstack/react-router";

const dc = (n: number) => (n ? money(Math.abs(n)) + (n > 0 ? " D" : " C") : "0,00");
const percent = (v: number, n: number) => (n ? ((v / Math.abs(n)) * 100).toFixed(1) + "%" : "—");
export function Journal({
  x,
  rows,
  opening = 0,
  running = false,
}: {
  x: Books;
  rows: Line[];
  opening?: number;
  running?: boolean;
}) {
  let balance = opening;
  return (
    <>
      <Grid
        headers={[
          "Data",
          "Origem",
          "Conta",
          "Histórico",
          "Complemento",
          "Débito",
          "Crédito",
          ...(running ? ["Saldo"] : []),
        ]}
        rows={rows.map((l) => {
          const a = x.accountById.get(l.account_id);
          balance += l.value;
          return [
            formatDate(l.date),
            l.entry.origin,
            (a?.code ?? "") + " " + (a?.description ?? ""),
            l.entry.description,
            l.memo,
            l.debit,
            l.credit,
            ...(running ? [dc(balance)] : []),
          ];
        })}
        action={(i) => (
          <Link to="/lancamentos" search={{ entryId: rows[i]!.entry_id }}>
            Abrir
          </Link>
        )}
      />
      <Metrics
        values={{
          ...(running ? { "Saldo anterior": dc(opening) } : {}),
          Débitos: money(sum(rows, (l) => l.debit)),
          Créditos: money(sum(rows, (l) => l.credit)),
          ...(running ? { "Saldo final": dc(balance) } : {}),
        }}
      />
    </>
  );
}
export function Trial({ x }: Props) {
  const params = useSearch({ strict: false });
  const [code, choose] = useState(params.account ?? "");
  const [level, setLevel] = useState(0);
  const [hide, zero] = useState(false),
    [movement, active] = useState(false);
  const [collapsed, collapse] = useState<string[]>([]);
  const [compare, setCompare] = useState(false);
  const isBalance = x.page === "balanco";
  const rows = x.trial.filter(
    ({ account: a, balance, debit, credit }) =>
      (!isBalance || a.nature <= 3) &&
      (!level || a.level <= level) &&
      (!hide || balance) &&
      (!movement || debit + credit) &&
      !collapsed.some(
        (id) =>
          (x.trial.find((r) => r.account.id === id)?.ids.has(a.id) && a.id !== id) ||
          a.code.startsWith((x.accountById.get(id)?.code ?? "") + "."),
      ),
  );
  const selected = x.trial.find((r) => r.account.id === code);
  const analytic = x.trial.filter((r) => r.account.account_type === "analytic");
  const group = (n: number) =>
    sum(
      analytic.filter((r) => r.account.nature === n),
      (r) => r.balance,
    );
  const key = (id: string) => "note_" + x.end.slice(0, 7) + "_" + id;
  const settings = x.byId.get("accounts")?.data ?? {};
  const prev = new Map<string, number>();
  if (compare)
    for (const l of x.book.rows)
      if (l.date <= month(x.end, -12))
        prev.set(l.account_id, (prev.get(l.account_id) ?? 0) + l.value);
  const gap = group(1) + group(2) + group(3) + group(4);
  return (
    <>
      {isBalance && (
        <Metrics
          values={{
            Ativo: money(group(1)),
            Passivo: money(-group(2)),
            "PL registrado": money(-group(3)),
            "Resultado não encerrado": money(-group(4)),
          }}
        />
      )}
      {isBalance && !!gap && (
        <strong role="alert">
          Diferença patrimonial de {money(gap)}. Verifique as contas auxiliares.
        </strong>
      )}
      <div className="tools">
        <select value={code} onChange={(e) => choose(e.target.value)}>
          <option value="">Selecione uma conta para o razão</option>
          {x.accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} · {a.description}
            </option>
          ))}
        </select>
        {x.page !== "razao" && (
          <>
            <label>
              Grau máximo{" "}
              <select value={level} onChange={(e) => setLevel(Number(e.target.value))}>
                <option value={0}>Todos</option>
                {[...new Set(x.accounts.map((a) => a.level))]
                  .sort((a, b) => a - b)
                  .map((n) => (
                    <option key={n}>{n}</option>
                  ))}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={hide} onChange={() => zero(!hide)} /> Ocultar zeradas
            </label>
            <label>
              <input type="checkbox" checked={movement} onChange={() => active(!movement)} /> Só com
              movimento
            </label>
            <label>
              <input type="checkbox" checked={compare} onChange={() => setCompare(!compare)} /> Ano
              anterior
            </label>
          </>
        )}
      </div>
      {selected && (
        <section>
          <h2>
            {selected.account.code} · {selected.account.description}
          </h2>
          <Journal
            x={x}
            rows={x.period.filter(
              (l) =>
                selected.ids.has(l.account_id) &&
                !(l.entry.origin === "opening" && l.date === x.start),
            )}
            opening={selected.opening}
            running
          />
        </section>
      )}
      {x.page !== "razao" && (
        <Grid
          headers={[
            "Código",
            "Descrição",
            "Saldo anterior",
            "Débitos",
            "Créditos",
            "Saldo final",
            "D/C",
            "Conferência",
            "Comentário",
            ...(compare ? ["Ano anterior"] : []),
          ]}
          rows={rows.map((r) => {
            const a = r.account;
            const nature = settings[a.id] || (["", "D", "C", "C"][a.nature] ?? "");
            const note = x.byId.get(key(a.id));
            return [
              a.code,
              a.description,
              r.opening,
              r.debit,
              r.credit,
              r.balance,
              !r.balance ? "—" : r.balance > 0 ? "D" : "C",
              r.balance && ((nature === "D" && r.balance < 0) || (nature === "C" && r.balance > 0))
                ? "⚠ Invertido"
                : note?.data["ok"] === String(r.balance)
                  ? "Conferido"
                  : "—",
              note?.name ?? "",
              ...(compare ? [sum([...r.ids], (id) => prev.get(id) ?? 0)] : []),
            ];
          })}
          action={(i) => {
            const { account: a, balance } = rows[i]!;
            return (
              <div className="flex gap-1">
                <button onClick={() => choose(a.id)}>Razão</button>
                {a.account_type === "synthetic" && (
                  <button
                    onClick={() =>
                      collapse(
                        collapsed.includes(a.id)
                          ? collapsed.filter((id) => id !== a.id)
                          : [...collapsed, a.id],
                      )
                    }
                  >
                    {collapsed.includes(a.id) ? "+" : "−"}
                  </button>
                )}
                <button
                  onClick={() => {
                    const id = key(a.id),
                      note = prompt(
                        "Comentário para " + x.end.slice(0, 7),
                        x.byId.get(id)?.name ?? "",
                      );
                    if (note !== null) {
                      const ok = confirm("Marcar saldo como conferido?");
                      void x.run(() =>
                        x.save(
                          [
                            record(
                              "note",
                              note,
                              x.end,
                              balance,
                              { ok: ok ? String(balance) : "" },
                              id,
                            ),
                          ],
                          "Revisão de saldo",
                        ),
                      );
                    }
                  }}
                >
                  Comentar
                </button>
              </div>
            );
          }}
        />
      )}
      <p>
        Valores positivos representam saldos devedores e negativos, credores. Aberturas no primeiro
        dia integram o saldo anterior.
      </p>
    </>
  );
}
export function Results({ x }: Props) {
  const [cash, toggle] = useState(false),
    [detail, open] = useState("");
  const groups = x.byId.get("groups")?.data ?? {};
  const dates = months(x.start, x.end);
  const linked = new Map(x.financial.map((f) => [f.id, f.txn_date]));
  const rows = x.book.rows
    .filter(
      (l) =>
        x.accountById.get(l.account_id)?.nature === 4 &&
        !["opening", "closing"].includes(l.entry.origin),
    )
    .map((l) => ({
      ...l,
      reportDate:
        cash && l.entry.origin === "financial"
          ? (linked.get(l.entry.financial_transaction_id ?? "") ?? l.date)
          : l.date,
    }));
  const accounts = x.analytic
    .concat(x.accounts.filter((a) => a.account_type === "analytic" && !a.is_active))
    .filter((a) => a.nature === 4);
  const names = [...new Set(accounts.map((a) => groups[a.id] || a.description))];
  const totals = names.map((name) => {
    const ids = new Set(
      accounts.filter((a) => (groups[a.id] || a.description) === name).map((a) => a.id),
    );
    const lines = rows.filter((l) => ids.has(l.account_id));
    const current = lines.filter((l) => x.within(l.reportDate));
    const prior = lines.filter(
      (l) => l.reportDate >= month(x.start, -12) && l.reportDate <= month(x.end, -12),
    );
    const budget = sum(
      x.items.filter(
        (r) =>
          r.kind === "budget" &&
          ids.has(r.data["account"] ?? "") &&
          dates.includes(r.date.slice(0, 7)),
      ),
      (r) => r.amount,
    );
    return {
      name,
      current,
      values: dates.map((d) =>
        sum(
          current.filter((l) => l.reportDate.startsWith(d)),
          (l) => -l.value,
        ),
      ),
      total: sum(current, (l) => -l.value),
      previous: sum(prior, (l) => -l.value),
      budget,
    };
  });
  const revenue = sum(totals, (t) => Math.max(0, t.total)),
    net = sum(totals, (t) => t.total);
  const shown = totals.find((t) => t.name === detail);
  return (
    <>
      <Metrics
        values={{
          "Grupos positivos": money(revenue),
          "Grupos negativos": money(net - revenue),
          Resultado: money(net),
          Margem: percent(net, revenue),
        }}
      />
      <div className="tools">
        <label>
          <input type="checkbox" checked={cash} onChange={() => toggle(!cash)} /> Visão financeira
          por data de pagamento
        </label>
      </div>
      {cash && (
        <p>
          Reclassifica a data de movimentos financeiros vinculados. Ajustes manuais e estornos
          conservam a data contábil.
        </p>
      )}
      <Grid
        headers={["Grupo", ...dates, "Realizado", "Orçado", "Desvio", "Ano anterior", "AH", "AV"]}
        rows={totals.map((t) => [
          t.name,
          ...t.values,
          t.total,
          t.budget,
          t.total - t.budget,
          t.previous,
          percent(t.total - t.previous, t.previous),
          percent(t.total, revenue),
        ])}
        action={(i) => <button onClick={() => open(totals[i]!.name)}>Detalhar</button>}
      />
      <Grid
        headers={["Total", ...dates, "Acumulado"]}
        rows={[["Resultado", ...dates.map((_, i) => sum(totals, (t) => t.values[i] ?? 0)), net]]}
      />
      {shown && (
        <>
          <h2>{shown.name}</h2>
          <Journal x={x} rows={shown.current} />
        </>
      )}
      <p>
        AV sobre a soma dos grupos positivos. O orçamento considera os meses inteiros selecionados.
      </p>
    </>
  );
}
export function Opening({ x }: Props) {
  const [rows, setRows] = useState([
    { account: "", value: "" },
    { account: "", value: "" },
  ]);
  const [date, setDate] = useState(x.start);
  const [paste, setPaste] = useState("");
  return (
    <>
      <p>
        Informe valores devedores positivos e credores negativos. A abertura deve fechar em zero.
      </p>
      <div className="tools">
        <label>
          Data <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <textarea
          placeholder="Cole do Excel código e valor separados por tabulação"
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
        />
        <button
          disabled={!paste}
          onClick={() =>
            setRows(
              paste
                .trim()
                .split(/\r?\n/)
                .map((line) => {
                  const [code, value] = line.split("\t");
                  return {
                    account: x.analytic.find((a) => a.code === code?.trim())?.id ?? "",
                    value: value ?? "",
                  };
                }),
            )
          }
        >
          Preencher
        </button>
      </div>
      {rows.map((row, i) => (
        <div className="tools" key={i}>
          <select
            value={row.account}
            onChange={(e) =>
              setRows(rows.map((r, j) => (i === j ? { ...r, account: e.target.value } : r)))
            }
          >
            <option value="">Conta</option>
            <Accounts x={x} />
          </select>
          <input
            value={row.value}
            placeholder="Valor"
            onChange={(e) =>
              setRows(rows.map((r, j) => (i === j ? { ...r, value: e.target.value } : r)))
            }
          />
          <button onClick={() => setRows(rows.filter((_, j) => i !== j))}>Remover</button>
        </div>
      ))}
      <div className="tools">
        <button onClick={() => setRows([...rows, { account: "", value: "" }])}>
          Adicionar partida
        </button>
        <button
          className="primary"
          disabled={x.busy}
          onClick={() =>
            void x.run(async () => {
              if (
                x.entries.some(
                  (e) => e.origin === "opening" && e.status === "posted" && e.entry_date === date,
                )
              )
                throw Error("Já existe uma abertura nesta data");
              await createJournalEntryWithLines(x.e, x.u, {
                entryDate: date,
                origin: "opening",
                description: "Saldos de abertura",
                postImmediately: true,
                accountsById: x.accountById,
                lines: rows.map((r) => {
                  const v = readAmount(r.value) / 100;
                  return {
                    account_id: r.account,
                    debit: Math.max(0, v),
                    credit: Math.max(0, -v),
                    currency: x.entity.functionalCurrency,
                    memo: null,
                    contact_id: null,
                  };
                }),
              });
              setRows([]);
            })
          }
        >
          Contabilizar abertura
        </button>
      </div>
      <Journal x={x} rows={x.book.rows.filter((l) => l.entry.origin === "opening")} />
    </>
  );
}
export function Evolution({ x }: Props) {
  const cash = new Set(x.banks.map((b) => b.ledger_account_id));
  const classes = x.byId.get("flows")?.data ?? {};
  if (x.page === "dfc") {
    const byEntry = new Map<string, Line[]>();
    for (const l of x.period) {
      const list = byEntry.get(l.entry_id) ?? [];
      list.push(l);
      byEntry.set(l.entry_id, list);
    }
    const flows = [...byEntry.values()]
      .filter((ls) => ls.some((l) => cash.has(l.account_id)) && ls[0]?.entry.origin !== "opening")
      .flatMap((ls) => ls.filter((l) => !cash.has(l.account_id)));
    const opening = sum(
      x.book.rows.filter(
        (l) =>
          cash.has(l.account_id) &&
          (l.date < x.start || (l.entry.origin === "opening" && x.within(l.date))),
      ),
      (l) => l.value,
    );
    return (
      <>
        <Metrics
          values={{
            "Caixa inicial e aberturas": money(opening),
            Variação: money(-sum(flows, (l) => l.value)),
            "Caixa final": money(opening - sum(flows, (l) => l.value)),
          }}
        />
        <Grid
          headers={["Atividade", "Entradas", "Saídas", "Líquido"]}
          rows={["Operacional", "Investimento", "Financiamento", "A classificar"].map((name) => {
            const ls = flows.filter((l) => (classes[l.account_id] || "A classificar") === name);
            return [
              name,
              sum(ls, (l) => Math.max(0, -l.value)),
              sum(ls, (l) => Math.min(0, -l.value)),
              -sum(ls, (l) => l.value),
            ];
          })}
        />
        <p>
          Caixa corresponde às contas contábeis dos bancos cadastrados. Classifique as
          contrapartidas em Parâmetros.
        </p>
        <Journal x={x} rows={flows} />
      </>
    );
  }
  return (
    <Grid
      headers={["Mês", "Ativo", "Passivo", "Patrimônio líquido com resultado"]}
      rows={months(x.start, x.end).map((m) => {
        const lines = x.book.rows.filter((l) => l.date <= x.end && l.date.slice(0, 7) <= m);
        const total = (n: number) =>
          sum(
            lines.filter((l) => x.accountById.get(l.account_id)?.nature === n),
            (l) => l.value,
          );
        return [m, total(1), -total(2), -total(3) - total(4)];
      })}
    />
  );
}
