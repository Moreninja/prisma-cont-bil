import { useState } from "react";
import { doc, runTransaction } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { controlRef, writeControl, audit, type Control } from "@/integrations/firebase/controls";
import { field, Grid, Metrics, money, record, readAmount, type Props, type Books } from "./shared";
import { iso, sum, month } from "@/lib/books";
import { allocate, cents } from "@/lib/posting";
import { formatDate } from "@/lib/format";

import { available, openAmount, pending } from "./flow";
function Bank({ x }: Props) {
  return (
    <label>
      Conta bancária
      <select name="bank">
        <option value="">A definir</option>
        {x.banks.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
    </label>
  );
}
function Category({ x }: Props) {
  return (
    <label>
      Categoria
      <select name="category">
        <option value="">Sem categoria</option>
        {x.categories.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
    </label>
  );
}
async function settle(x: Books, rows: Control[], id: string) {
  const f = x.financial.find((f) => f.id === id);
  if (!f || !rows.length) throw Error("Escolha uma movimentação disponível");
  const amount = cents(f.amount);
  const total = sum(rows, openAmount);
  if (total * amount <= 0 || Math.abs(amount) > Math.abs(total))
    throw Error("O valor excede o saldo ou possui sinal incorreto.");
  if (
    !confirm(
      "Vincular " +
        money(amount) +
        " em " +
        formatDate(f.txn_date) +
        "? A contabilização permanece em Movimentações.",
    )
  )
    return;
  await runTransaction(db, async (t) => {
    const lock = await t.get(controlRef(x.e, "paid_" + f.id));
    const source = await t.get(doc(db, "entities", x.e, "financial_transactions", id));
    const docs = await Promise.all(rows.map((r) => t.get(controlRef(x.e, r.id))));
    if (
      lock.exists() ||
      !source.exists() ||
      source.get("isTransfer") ||
      source.get("classificationStatus") === "ignored"
    )
      throw Error("Movimentação indisponível");
    let rest = amount;
    // Credits on an invoice offset purchases before the cash settlement.
    for (const [i, r] of rows.entries()) {
      if (!rest) break;
      if (docs[i]!.get("updatedAt").toDate().toISOString() !== r.updated)
        throw Error("Saldo alterado. Atualize a tela.");
      const value = openAmount(r);
      const used =
        Math.sign(value) !== Math.sign(amount) || Math.abs(value) <= Math.abs(rest) ? value : rest;
      rest -= used;
      writeControl(t, x.e, x.u, {
        ...r,
        data: { ...r.data, paid: String(Number(r.data["paid"] ?? 0) + used), last: id },
      });
    }
    if (rest) throw Error("Liquidação incompleta");
    writeControl(
      t,
      x.e,
      x.u,
      record(
        "payment",
        f.description,
        f.txn_date,
        amount,
        { movement: id, rows: rows.map((r) => r.id).join(",") },
        "paid_" + id,
      ),
    );
    audit(t, x.e, x.u, "Baixa vinculada", { movimento: id });
  });
}
function Settlement({ x, rows }: { x: Books; rows: Control[] }) {
  const total = sum(rows, openAmount);
  const first = rows[0]!;
  const eligible = x.financial
    .filter(
      (f) =>
        !f.is_transfer &&
        f.classification_status !== "ignored" &&
        !x.byId.has("paid_" + f.id) &&
        (!first.data["bank"] || first.data["bank"] === f.bank_account_id) &&
        cents(f.amount) * total > 0 &&
        Math.abs(cents(f.amount)) <= Math.abs(total),
    )
    .sort(
      (a, b) =>
        Math.abs(cents(a.amount) - total) - Math.abs(cents(b.amount) - total) ||
        Math.abs(Date.parse(a.txn_date) - Date.parse(first.date)) -
          Math.abs(Date.parse(b.txn_date) - Date.parse(first.date)),
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const id = field(new FormData(e.currentTarget), "id");
        void x.run(() => settle(x, rows, id), "Vínculo processado");
      }}
    >
      <select aria-label="Movimentação da baixa" name="id" required>
        <option value="">Baixa parcial ou total</option>
        {eligible.map((f) => (
          <option key={f.id} value={f.id}>
            {cents(f.amount) === total ? "★ " : ""}
            {formatDate(f.txn_date)} · {money(cents(f.amount))} · {f.description}
          </option>
        ))}
      </select>
      <button disabled={x.busy}>Vincular</button>
    </form>
  );
}
export function Titles({ x }: Props) {
  const sign = x.page === "pagar" ? -1 : 1;
  const rows = x.items
    .filter((r) => r.kind === "title" && r.amount * sign > 0 && x.within(r.date))
    .sort((a, b) => a.date.localeCompare(b.date));
  const active = rows.filter((r) => !r.data["cancel"] && openAmount(r));
  const total = (r: Control[]) => money(Math.abs(sum(r, openAmount)));
  return (
    <>
      <Metrics
        values={{
          "Em aberto": total(active),
          Vencido: total(active.filter((r) => r.date < iso())),
          "Vence hoje": total(active.filter((r) => r.date === iso())),
          Títulos: String(rows.length),
        }}
      />
      <details>
        <summary>Novo título</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget,
              f = new FormData(form);
            void x.run(async () => {
              const n = Number(f.get("count")),
                value = readAmount(field(f, "amount"));
              if (value <= 0) throw Error("Valor precisa ser positivo");
              const parts = allocate(value, n);
              if (parts.includes(0)) throw Error("Quantidade de parcelas excessiva.");
              const recurring = f.get("repeat") !== null;
              const rows = parts.map((v, i) =>
                record(
                  "title",
                  field(f, "name") + (n > 1 ? " " + (i + 1) + "/" + n : ""),
                  month(field(f, "date"), i),
                  sign * (recurring ? value : v),
                  {
                    ...Object.fromEntries(
                      ["contact", "document", "issue", "category", "bank", "center", "link"].map(
                        (k) => [k, field(f, k)],
                      ),
                    ),
                    competence: month(field(f, "competence"), recurring ? i : 0),
                    original: String(recurring ? value : v),
                  },
                ),
              );
              await x.save(rows, "Inclusão de títulos");
              form.reset();
            });
          }}
        >
          <label>
            Descrição
            <input required name="name" />
          </label>
          <label>
            Cliente ou fornecedor
            <select name="contact">
              <option value="">Sem vínculo</option>
              {x.contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.legal_name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Documento
            <input name="document" />
          </label>
          <label>
            Emissão
            <input name="issue" type="date" required defaultValue={iso()} />
          </label>
          <label>
            Competência
            <input name="competence" type="date" required defaultValue={iso()} />
          </label>
          <label>
            Primeiro vencimento
            <input name="date" type="date" defaultValue={iso()} required />
          </label>
          <label>
            Valor total ou recorrente
            <input name="amount" required />
          </label>
          <label>
            Parcelas / meses
            <input name="count" type="number" defaultValue="1" min={1} max={360} required />
          </label>
          <label>
            <input name="repeat" type="checkbox" /> Repetir valor mensal
          </label>
          <Category x={x} />
          <Bank x={x} />
          <label>
            Centro de custo
            <select name="center">
              <option value="">Sem centro</option>
              {x.items
                .filter((r) => r.kind === "center")
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Link do documento
            <input type="url" name="link" pattern="https://.*" />
          </label>
          <button className="primary" disabled={x.busy}>
            Salvar
          </button>
        </form>
      </details>
      <p>
        Filtro por vencimento. A estrela indica uma movimentação do mesmo valor. A baixa associa o
        título ao financeiro sem duplicar lançamentos.
      </p>
      <Grid
        headers={[
          "Vencimento",
          "Descrição",
          "Contato",
          "Documento",
          "Competência",
          "Original",
          "Juros",
          "Multa",
          "Desconto",
          "Liquidado",
          "Saldo",
          "Situação",
          "Centro",
        ]}
        rows={rows.map((r) => [
          formatDate(r.date),
          r.name,
          x.contacts.find((c) => c.id === r.data["contact"])?.legal_name ?? "",
          r.data["document"] ?? "",
          formatDate(r.data["competence"]),
          Number(r.data["original"]),
          Number(r.data["interest"] ?? 0),
          Number(r.data["fine"] ?? 0),
          Number(r.data["discount"] ?? 0),
          Math.abs(Number(r.data["paid"] ?? 0)),
          r.data["cancel"] ? 0 : Math.abs(openAmount(r)),
          r.data["cancel"]
            ? "Cancelado"
            : !openAmount(r)
              ? "Liquidado"
              : r.date < iso()
                ? "Vencido"
                : "Aberto",
          x.byId.get(r.data["center"] ?? "")?.name ?? "",
        ])}
        action={(i) => {
          const r = rows[i]!;
          return (
            <>
              {r.data["link"]?.startsWith("https://") && (
                <a target="_blank" rel="noreferrer" href={r.data["link"]}>
                  Documento
                </a>
              )}
              {!!openAmount(r) && !r.data["cancel"] && (
                <>
                  <Settlement x={x} rows={[r]} />
                  <details>
                    <summary>Encargos e desconto</summary>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget);
                        void x.run(async () => {
                          const [interest = 0, fine = 0, discount = 0] = [
                            "interest",
                            "fine",
                            "discount",
                          ].map((k) => readAmount(field(f, k)));
                          const value = Number(r.data["original"]) + interest + fine - discount;
                          if (
                            Math.min(interest, fine, discount) < 0 ||
                            value <= Math.abs(Number(r.data["paid"] ?? 0))
                          )
                            throw Error("Confira os ajustes");
                          await x.save(
                            [
                              {
                                ...r,
                                amount: sign * value,
                                data: {
                                  ...r.data,
                                  interest: String(interest),
                                  fine: String(fine),
                                  discount: String(discount),
                                },
                              },
                            ],
                            "Ajuste de título",
                          );
                        });
                      }}
                    >
                      {["interest", "fine", "discount"].map((k, j) => (
                        <label key={k}>
                          {["Juros", "Multa", "Desconto"][j]}
                          <input name={k} defaultValue={money(Number(r.data[k] ?? 0))} />
                        </label>
                      ))}
                      <button>Atualizar</button>
                    </form>
                  </details>
                  {!r.data["paid"] && (
                    <button
                      onClick={() => {
                        if (confirm("Cancelar título?"))
                          void x.run(() =>
                            x.save(
                              [{ ...r, data: { ...r.data, cancel: "1" } }],
                              "Cancelamento de título",
                            ),
                          );
                      }}
                    >
                      Cancelar
                    </button>
                  )}
                </>
              )}
            </>
          );
        }}
      />
    </>
  );
}

export function Cards({ x }: Props) {
  const cards = x.items.filter((r) => r.kind === "card");
  const [id, select] = useState("");
  const [csv, paste] = useState("");
  const card = cards.find((r) => r.id === id) ?? cards[0];
  const purchases = x.items.filter((r) => r.kind === "purchase" && r.data["card"] === card?.id);
  const statement = purchases.filter((r) => x.within(r.date));
  const bills = [...new Set(statement.map((r) => r.date))].sort();
  const add = (date: string, name: string, value: number, n: number, category: string) => {
    if (!card || !name || !value) throw Error("Preencha data, descrição e valor");
    const close = Number(card.data["close"]),
      due = Number(card.data["due"]);
    const offset = Number(date.slice(8)) > close ? 1 : 0;
    return allocate(value, n).map((v, i) =>
      record(
        "purchase",
        name + (n > 1 ? " " + (i + 1) + "/" + n : ""),
        month(date, i + offset + (due <= close ? 1 : 0), due),
        -v,
        { card: card.id, date, category },
      ),
    );
  };
  return (
    <>
      <details open={!card}>
        <summary>Cadastrar cartão</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void x.run(async () => {
              const row = record("card", field(f, "name"), iso(), readAmount(field(f, "amount")), {
                due: field(f, "due"),
                close: field(f, "close"),
              });
              if (row.amount <= 0) throw Error("Limite inválido");
              await x.save([row], "Novo cartão");
              select(row.id);
            });
          }}
        >
          <label>
            Nome
            <input required name="name" />
          </label>
          <label>
            Limite
            <input required name="amount" />
          </label>
          <label>
            Dia de fechamento
            <input name="close" min="1" max="31" type="number" required />
          </label>
          <label>
            Dia de vencimento
            <input name="due" min="1" max="31" type="number" required />
          </label>
          <button>Adicionar</button>
        </form>
      </details>
      {card && (
        <>
          <select value={card.id} onChange={(e) => select(e.target.value)}>
            {cards.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <Metrics
            values={{
              Limite: money(card.amount),
              Disponível: money(card.amount + sum(purchases, openAmount)),
              Fechamento: "Dia " + card.data["close"],
              Vencimento: "Dia " + card.data["due"],
            }}
          />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget,
                f = new FormData(form);
              void x.run(async () => {
                await x.save(
                  add(
                    field(f, "date"),
                    field(f, "name"),
                    readAmount(field(f, "amount")),
                    Number(f.get("count")),
                    field(f, "category"),
                  ),
                  "Compra ou estorno",
                );
                form.reset();
              });
            }}
          >
            <label>
              Data da compra
              <input type="date" name="date" required defaultValue={iso()} />
            </label>
            <label>
              Descrição
              <input name="name" required />
            </label>
            <label>
              Valor (− para estorno)
              <input name="amount" required />
            </label>
            <label>
              Parcelas
              <input name="count" required type="number" min="1" max="360" defaultValue={1} />
            </label>
            <Category x={x} />
            <button>Lançar</button>
          </form>
          <details>
            <summary>Importar fatura CSV</summary>
            <p>
              Sem cabeçalho. Uma compra por linha, no formato AAAA-MM-DD;Descrição;Valor. Confira
              antes de importar.
            </p>
            <input
              type="file"
              accept=".csv"
              onChange={async (e) => paste((await e.target.files?.[0]?.text()) ?? "")}
            />
            <textarea value={csv} onChange={(e) => paste(e.target.value)} />
            <button
              disabled={!csv || x.busy}
              onClick={() =>
                void x.run(async () => {
                  const rows = csv
                    .trim()
                    .split(/\r?\n/)
                    .flatMap((line) => {
                      const [d = "", name = "", v = ""] = line.split(";");
                      return add(d, name, readAmount(v), 1, "");
                    });
                  if (
                    rows.some((r) =>
                      purchases.some(
                        (p) =>
                          p.data["date"] === r.data["date"] &&
                          p.amount === r.amount &&
                          p.name === r.name,
                      ),
                    )
                  )
                    throw Error("Possível duplicidade. Confira as compras existentes.");
                  await x.save(rows, "Importação de fatura");
                  paste("");
                })
              }
            >
              Importar
            </button>
          </details>
          <h2>Faturas por vencimento</h2>
          {bills.map((d) => {
            const rows = statement
              .filter((s) => s.date === d && openAmount(s))
              .sort((a, b) => b.amount - a.amount);
            return (
              <section key={d}>
                <h2>
                  {formatDate(d)} · Saldo {money(-sum(rows, openAmount))}
                </h2>
                {sum(rows, openAmount) < 0 && <Settlement x={x} rows={rows} />}
              </section>
            );
          })}
          <Grid
            headers={["Compra", "Vencimento", "Histórico", "Categoria", "Valor", "Em aberto"]}
            rows={statement.map((r) => [
              formatDate(r.data["date"]),
              formatDate(r.date),
              r.name,
              x.categories.find((c) => c.id === r.data["category"])?.name ?? "",
              -r.amount,
              -openAmount(r),
            ])}
          />
          <p>
            Compras alimentam a projeção das faturas. A baixa vincula pagamentos já existentes.
            Somente os lançamentos contábeis alimentam a DRE.
          </p>
        </>
      )}
    </>
  );
}
export function Cashflow({ x }: Props) {
  const [days, set] = useState(90);
  const today = iso();
  const until = new Date(today + "T12:00:00Z");
  until.setUTCDate(until.getUTCDate() + days);
  const rows = pending(x)
    .filter((r) => r.date <= until.toISOString().slice(0, 10))
    .sort((a, b) => a.date.localeCompare(b.date));
  let running = available(x, today);
  const initial = running;
  const result = rows.map((r) => [
    formatDate(r.date),
    r.name,
    openAmount(r),
    (running += openAmount(r)),
    running < 0 ? "Déficit" : "",
  ]);
  return (
    <>
      <div className="tools">
        {[30, 60, 90].map((n) => (
          <button className={n === days ? "primary" : ""} key={n} onClick={() => set(n)}>
            {n} dias
          </button>
        ))}
      </div>
      <Metrics
        values={{
          "Disponível hoje": money(initial),
          Recebimentos: money(sum(rows, (r) => Math.max(openAmount(r), 0))),
          Pagamentos: money(sum(rows, (r) => Math.min(openAmount(r), 0))),
          "Saldo projetado": money(running),
        }}
      />
      <p>
        Inclui títulos vencidos em aberto e parcelas de cartão. Confira as baixas antes de usar a
        projeção.
      </p>
      <Grid headers={["Vencimento", "Descrição", "Fluxo", "Acumulado", "Alerta"]} rows={result} />
    </>
  );
}
