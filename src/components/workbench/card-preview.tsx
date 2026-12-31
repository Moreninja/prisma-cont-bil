import { useState } from "react";
import { emptyItem, fields, parseBR, types, type Header, type ItemType } from "@/lib/card-layout";
import {
  availableEntries,
  candidates,
  difference,
  outstanding,
  prepare,
  type CardContext,
  type Review,
  type ReviewItem,
} from "@/lib/card-bills";
import { formatDate } from "@/lib/format";
import { sum } from "@/lib/books";
import { ConfirmDialog, Metrics, money, type Books } from "./shared";

function Currency({
  value,
  label,
  onChange,
}: {
  value: number;
  label: string;
  onChange: (v: number) => void;
}) {
  const formatted = Number.isFinite(value) ? money(value) : "";
  const [text, setText] = useState(formatted);
  const [focused, focus] = useState(false);
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={label}
      placeholder="0,00"
      className="w-32"
      value={focused ? text : formatted}
      onFocus={() => {
        setText(formatted);
        focus(true);
      }}
      onBlur={() => focus(false)}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseBR(e.target.value));
      }}
    />
  );
}
const br = (n: number) => (Number.isSafeInteger(n) ? "R$ " + money(n) : "A confirmar");
const actions: Record<string, string> = {
  new: "Nova partida",
  opening: "Saldo de abertura",
  info: "Conferência de pagamento",
  finance: "Renegociação",
  "": "Decidir vínculo",
};
function treatment(r: ReviewItem) {
  return (
    actions[r.choice] ?? (r.choice.startsWith("plan:") ? "Parcela prevista" : "Já contabilizado")
  );
}
export function CardPreview({
  x,
  ctx,
  s,
  change,
  confirm,
  cancel,
  progress,
}: {
  x: Books;
  ctx: CardContext;
  s: Review;
  change: (s: Review) => void;
  confirm: () => void;
  cancel: () => void;
  progress: string;
}) {
  const [selected, select] = useState(-1),
    [filter, setFilter] = useState(""),
    [ask, setAsk] = useState(false);
  const { bill, issues, errors, opening, assigned } = prepare(s, ctx, "preview");
  const accounts = x.analytic.filter(
    (a) => [1, 4].includes(a.nature) && !ctx.bankAccounts?.has(a.id),
  );
  const entries = availableEntries(ctx);
  const linked = new Set(s.items.map((i) => i.choice));
  const unmatched = entries.filter(
    (e) =>
      !linked.has(e.id) &&
      e.date <= s.close &&
      e.date > (ctx.bills.at(-1)?.close ?? "") &&
      e.amount > 0,
  );
  const planned = outstanding(ctx, s.due);
  const visible = s.items
    .map((r, i) => ({ r, i }))
    .filter(
      ({ r, i }) =>
        !filter ||
        (filter === "issues" && issues.has(i)) ||
        (filter === "new" && r.choice === "new") ||
        (filter === "linked" && entries.some((e) => e.id === r.choice)) ||
        (filter === "forecast" && (r.number > 1 || r.type === "payment")) ||
        (filter === "credits" && r.amount < 0),
    );
  const patch = (index: number, d: Partial<ReviewItem>) =>
    change({ ...s, items: s.items.map((r, i) => (i === index ? { ...r, ...d } : r)) });
  const gross = sum(
    s.items.filter((i) => i.amount > 0),
    (i) => i.amount,
  );
  const months = new Map<string, number>();
  for (const p of bill.postings) {
    const ym = p.date.slice(0, 7),
      a = x.accountById.get(p.debit),
      b = x.accountById.get(p.credit);
    months.set(
      ym,
      (months.get(ym) ?? 0) + (a?.nature === 4 ? p.amount : b?.nature === 4 ? -p.amount : 0),
    );
  }
  const dateLabel = (v: string) => (v ? formatDate(v) : "—");
  const accountLabel = (id: string) => {
    if (id === "split") return "Rateio no razão";
    const a = x.accountById.get(id);
    return a ? a.code + " · " + a.description : "—";
  };
  const unused = (r: ReviewItem) => entries.filter((e) => e.id === r.choice || !linked.has(e.id));
  return (
    <section className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2>Conferir fatura · {ctx.card.name}</h2>
        <button disabled={x.busy} onClick={cancel}>
          Descartar prévia
        </button>
      </div>
      <fieldset className="space-y-4" disabled={x.busy}>
        <div className="tools">
          <label>
            Banco
            <br />
            <input value={s.bank} onChange={(e) => change({ ...s, bank: e.target.value })} />
          </label>
          {(Object.keys(fields) as Header[]).map((k) => (
            <label key={k}>
              {fields[k]}
              <br />
              {k === "close" || k === "due" ? (
                <input
                  type="date"
                  value={s[k]}
                  onChange={(e) => change({ ...s, [k]: e.target.value })}
                />
              ) : (
                <Currency
                  label={fields[k]}
                  value={s[k]}
                  onChange={(v) => change({ ...s, [k]: v })}
                />
              )}
            </label>
          ))}
        </div>
        <Metrics
          values={{
            "Débitos do ciclo": br(gross),
            "Créditos e pagamentos": br(
              sum(
                s.items.filter((i) => i.amount < 0),
                (i) => i.amount,
              ),
            ),
            "Soma com saldo anterior": br(s.total + difference(s)),
            Diferença: br(difference(s)),
          }}
        />
        {s.items.some((r) => r.type === "finance") && (
          <p>
            Separe os juros do principal renegociado. Se o saldo anterior inclui o principal,
            informe também a transferência negativa do mesmo valor. O principal já reconhecido não
            gera nova despesa.
          </p>
        )}
        {!s.close && (
          <p role="alert">
            O fechamento atual não foi identificado. Confirme a data do ciclo acima.
          </p>
        )}
        {s.hint && (
          <p>
            Estimativa pelo saldo futuro mais a parcela atual de {br(s.hint)}. Confirme no
            comprovante da compra.
          </p>
        )}
        <div className="tools">
          <select
            aria-label="Filtrar itens"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              select(-1);
            }}
          >
            <option value="">Todos ({s.items.length})</option>
            <option value="issues">Revisar ({issues.size})</option>
            <option value="linked">Já contabilizados</option>
            <option value="new">Novos lançamentos</option>
            <option value="forecast">Parcelas e pagamentos</option>
            <option value="credits">Créditos</option>
          </select>
          <button
            onClick={() => {
              setFilter("");
              select(s.items.length);
              change({
                ...s,
                items: [
                  ...s.items,
                  {
                    ...emptyItem(),
                    choice: "",
                    category: "",
                    account: "",
                    full: 0,
                    confirmed: false,
                  },
                ],
              });
            }}
          >
            Adicionar item
          </button>
        </div>
        <p>
          Confira os vínculos sugeridos por valor, data e conta de passivo. A seleção de um
          lançamento existente preserva a partida original. Para rateios, confira o total lançado no
          cartão. Lançamentos com várias linhas do mesmo passivo exigem conferência no razão. Clique
          em uma linha para editar.
        </p>
        <div className="max-h-[32rem] overflow-auto rounded-xl border">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 z-10 bg-muted">
              <tr>
                {[
                  "Data",
                  "Descrição",
                  "Parcela",
                  "Cobrança",
                  "Tratamento",
                  "Contrapartida",
                  "",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            {visible.map(({ r, i }) => {
              const existing = entries.find((e) => e.id === r.choice);
              const plan = planned.find((t) => "plan:" + t.p.id === r.choice);
              const options = selected === i ? candidates(r, unused(r), s.close) : [];
              const auto = r.type === "payment";
              const update = (d: Partial<ReviewItem>) => patch(i, { confirmed: false, ...d });
              return (
                <tbody key={i} className="border-t">
                  <tr
                    className={
                      "cursor-pointer hover:bg-muted/40 " + (issues.has(i) ? "bg-amber-400/10" : "")
                    }
                    onClick={() => select(selected === i ? -1 : i)}
                  >
                    <td>{dateLabel(r.date)}</td>
                    <td className="max-w-64 whitespace-normal">
                      {r.description || "Novo item"}
                      <div className="text-muted-foreground">
                        {types[r.type]} {r.last4 ? " · final " + r.last4 : ""}{" "}
                        {r.page ? " · p. " + r.page : ""}
                      </div>
                    </td>
                    <td>{r.count > 1 ? r.number + "/" + r.count : "—"}</td>
                    <td>{br(r.amount)}</td>
                    <td>
                      {treatment(r)}
                      {existing && (
                        <div>
                          {dateLabel(existing.date)} · {existing.name}
                        </div>
                      )}
                      {r.choice === "new" && (
                        <div>
                          {br(r.full)} · {dateLabel(r.type === "fee" ? s.close : r.date)}
                        </div>
                      )}
                      {issues.has(i) && (
                        <div className="max-w-56 whitespace-normal text-amber-800 dark:text-amber-300">
                          {issues.get(i)}
                        </div>
                      )}
                    </td>
                    <td className="max-w-48 whitespace-normal">
                      {accountLabel(
                        existing?.counterpart ??
                          plan?.p.account ??
                          (r.choice === "new" ? r.account : ""),
                      )}
                    </td>
                    <td>
                      <button aria-expanded={selected === i} aria-label={"Editar item " + (i + 1)}>
                        {selected === i ? "Fechar" : "Editar"}
                      </button>
                    </td>
                  </tr>
                  {selected === i && (
                    <tr>
                      <td colSpan={7} className="whitespace-normal bg-muted/30">
                        <div className="tools">
                          <label>
                            Data
                            <br />
                            <input
                              type="date"
                              value={r.date}
                              onChange={(e) =>
                                update({ date: e.target.value, choice: auto ? "info" : "" })
                              }
                            />
                          </label>
                          <label>
                            Descrição
                            <br />
                            <input
                              value={r.description}
                              onChange={(e) => update({ description: e.target.value })}
                            />
                          </label>
                          <label>
                            Tipo
                            <br />
                            <select
                              value={r.type}
                              onChange={(e) =>
                                update({
                                  type: e.target.value as ItemType,
                                  choice: e.target.value === "payment" ? "info" : "",
                                  category: "",
                                  account: "",
                                })
                              }
                            >
                              {Object.entries(types).map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            Valor com sinal
                            <br />
                            <Currency
                              label="Valor cobrado"
                              value={r.amount}
                              onChange={(amount) =>
                                update({
                                  amount,
                                  full: r.count === 1 ? amount : r.full,
                                  choice: auto ? "info" : "",
                                })
                              }
                            />
                          </label>
                          {(["number", "count"] as const).map((k) => (
                            <label key={k}>
                              {k === "number" ? "Atual" : "Parcelas"}
                              <br />
                              <input
                                type="number"
                                min={1}
                                max={360}
                                className="w-20"
                                value={r[k]}
                                onChange={(e) =>
                                  update({
                                    [k]: Number(e.target.value),
                                    choice: "",
                                    full:
                                      k === "count" && +e.target.value === 1 ? r.amount : r.full,
                                  })
                                }
                              />
                            </label>
                          ))}
                          {!auto && r.count > 1 && !plan && (
                            <label>
                              {r.number > 1
                                ? "Saldo incluindo esta parcela"
                                : "Valor integral da compra"}
                              <br />
                              <Currency
                                label="Valor integral ou saldo"
                                value={r.full}
                                onChange={(full) => update({ full, choice: "" })}
                              />
                            </label>
                          )}
                        </div>
                        {!auto && (
                          <div className="tools mt-3">
                            <label>
                              Destino do item
                              <br />
                              <select
                                aria-label="Destino do item"
                                value={r.choice}
                                onChange={(e) => update({ choice: e.target.value })}
                              >
                                <option value="">Escolha…</option>
                                {r.number === 1 && r.type !== "finance" && (
                                  <option value="new">Criar lançamento na competência</option>
                                )}
                                <option value="opening">Abertura já lançada · {br(opening)}</option>
                                {r.type === "finance" && (
                                  <option value="finance">
                                    {r.amount < 0
                                      ? "Transferência de saldo para parcelamento"
                                      : "Principal já reconhecido · só cronograma"}
                                  </option>
                                )}
                                {planned
                                  .filter((t) => t.i.number === r.number && t.p.count === r.count)
                                  .map(({ p, i: part }) => (
                                    <option key={p.id} value={"plan:" + p.id}>
                                      Cronograma · {p.description} · {br(part.amount)}
                                    </option>
                                  ))}
                                {options.map((e) => (
                                  <option key={e.id} value={e.id}>
                                    {dateLabel(e.date)} · {e.name} · {br(e.amount)} ·{" "}
                                    {accountLabel(e.counterpart)}
                                  </option>
                                ))}
                              </select>
                            </label>
                            {r.choice === "new" && (
                              <>
                                <label>
                                  Categoria
                                  <br />
                                  <select
                                    value={r.category}
                                    onChange={(e) =>
                                      update({
                                        category: e.target.value,
                                        account:
                                          x.categories.find((c) => c.id === e.target.value)
                                            ?.ledger_account_id ?? "",
                                      })
                                    }
                                  >
                                    <option value="">Conta direta</option>
                                    {x.categories
                                      .filter(
                                        (c) =>
                                          c.is_active &&
                                          accounts.some((a) => a.id === c.ledger_account_id),
                                      )
                                      .map((c) => (
                                        <option key={c.id} value={c.id}>
                                          {c.name}
                                        </option>
                                      ))}
                                  </select>
                                </label>
                                <label>
                                  Conta de débito ou crédito
                                  <br />
                                  <select
                                    value={r.account}
                                    onChange={(e) =>
                                      update({ account: e.target.value, category: "" })
                                    }
                                  >
                                    <option value="">Classifique…</option>
                                    {accounts.map((a) => (
                                      <option key={a.id} value={a.id}>
                                        {accountLabel(a.id)}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              </>
                            )}
                            {(!plan || plan.i.amount !== r.amount) && (
                              <label>
                                <input
                                  type="checkbox"
                                  checked={r.confirmed}
                                  onChange={(e) => patch(i, { confirmed: e.target.checked })}
                                />{" "}
                                {plan
                                  ? "Confirmo a redistribuição da diferença nas parcelas futuras"
                                  : "Conferi valor, data e vínculo"}
                                {r.choice === "new" ? " e quero criar uma partida" : ""}
                              </label>
                            )}
                          </div>
                        )}
                        {options.length > 0 && (
                          <p>
                            {options.length} lançamento(s) compatível(is) no razão. Confira o
                            histórico antes de confirmar.
                          </p>
                        )}
                        <div className="mt-3 flex gap-2">
                          <button onClick={() => select(-1)}>Concluir ajuste</button>
                          <button
                            className="text-destructive"
                            onClick={() => {
                              select(-1);
                              change({ ...s, items: s.items.filter((_, k) => k !== i) });
                            }}
                          >
                            Remover da prévia
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
              );
            })}
          </table>
        </div>
        <details>
          <summary>Lançamentos no passivo sem vínculo nesta prévia ({unmatched.length})</summary>
          <p>
            Inclui compras que podem pertencer a outro ciclo e lançamentos semanais sem
            correspondência. Confira no razão antes de criar novas despesas.
          </p>
          {unmatched.map((e) => (
            <div key={e.id}>
              {dateLabel(e.date)} · {e.name} · {br(e.amount)} · {accountLabel(e.counterpart)}
            </div>
          ))}
        </details>
        <h2>Impacto previsto</h2>
        <p>
          {bill.postings.length} nova(s) partida(s) ·{" "}
          {s.items.filter((r) => entries.some((e) => e.id === r.choice)).length} vínculo(s) ao razão
          · {br(assigned)} de {br(opening)} em abertura alocados.
        </p>
        {[...months].map(([k, v]) => (
          <div key={k}>
            Despesa líquida adicional em {k} · {br(v)}
          </div>
        ))}
        <p>
          Fluxo em {dateLabel(s.due)} · {br(s.total)}. Parcelas futuras geradas nesta prévia ·{" "}
          {br(
            sum(
              bill.purchases.flatMap((p) => p.installments.slice(1)),
              (p) => p.amount,
            ),
          )}
          .
        </p>
        {errors.length > 0 && (
          <div role="alert" className="rounded-lg border border-amber-500/50 bg-amber-400/10 p-3">
            {errors.map((e, i) => (
              <div key={i}>{e}</div>
            ))}
          </div>
        )}
        <button
          className="primary"
          disabled={!!errors.length || x.busy}
          onClick={() => setAsk(true)}
        >
          Confirmar importação
        </button>
        {progress && <p role="status">{progress}</p>}
      </fieldset>
      <ConfirmDialog
        open={ask}
        busy={x.busy}
        title="Confirmar fatura?"
        description={
          ctx.card.name +
          " · " +
          br(s.total) +
          " em " +
          dateLabel(s.due) +
          ". Serão criados " +
          bill.postings.length +
          " lançamentos. Os vínculos selecionados não geram nova despesa."
        }
        onCancel={() => setAsk(false)}
        onConfirm={() => {
          setAsk(false);
          confirm();
        }}
      />
    </section>
  );
}
