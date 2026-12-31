import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CardReader } from "./card-reader";
import { CardPreview } from "./card-preview";
import { ConfirmDialog, Metrics, record, money, type Books } from "./shared";
import { formatDate, normalizeText } from "@/lib/format";
import { compileClassificationRules, findCompiledMatchingRule } from "@/lib/accounting";
import { sum } from "@/lib/books";
import { cents } from "@/lib/posting";
import { getControlById, type Control } from "@/integrations/firebase/controls";
import type { Statement } from "@/lib/card-layout";
import { types } from "@/lib/card-layout";
import {
  invoices,
  paid,
  collectLedger,
  projected,
  remainingParts,
  propose,
  type Bill,
  type Review,
} from "@/lib/card-bills";
import { saveBill, linkPayment, type BillStore } from "@/integrations/firebase/card-bills";

function Payments({ x, store, bill }: { x: Books; store: BillStore; bill: Bill }) {
  const { ledger, payments } = store.ctx;
  const client = useQueryClient();
  const [selected, select] = useState(""),
    [txn, choose] = useState("");
  const [ask, setAsk] = useState(false);
  const assigned = payments.filter((p) => p.data["bill"] === bill.id);
  const balance = bill.total - paid(payments, bill.id);
  const candidates = ledger
    .filter(
      (e) =>
        e.bank && !e.opening && e.amount < 0 && !payments.some((p) => p.data["entry"] === e.id),
    )
    .sort(
      (a, b) =>
        Math.abs(a.amount + balance) - Math.abs(b.amount + balance) ||
        Math.abs(Date.parse(a.date) - Date.parse(bill.due)) -
          Math.abs(Date.parse(b.date) - Date.parse(bill.due)),
    );
  const current = candidates.find((e) => e.id === selected);
  const bankLine = x.lines.find(
    (l) => l.entry_id === selected && l.account_id === current?.counterpart,
  );
  const locked = (id: string) => x.byId.get("lock_" + id)?.data["match"];
  const bank = x.banks.find((b) => b.ledger_account_id === current?.counterpart);
  const matches =
    current && bank && bankLine && !locked(bankLine.id)
      ? x.transactions.filter(
          (t) =>
            t.bank_account_id === bank.id &&
            t.txn_date === current.date &&
            cents(t.amount) === current.amount &&
            !["duplicate", "ignored"].includes(t.processing_status) &&
            !locked(t.id) &&
            !x.financial.some(
              (f) =>
                f.bank_transaction_id === t.id &&
                f.journal_entry_id &&
                f.journal_entry_id !== selected,
            ),
        )
      : [];
  const match = matches.find((t) => t.id === txn);
  async function apply() {
    if (!current) return;
    setAsk(false);
    const status = await x.run(async () => {
      await linkPayment(
        store,
        bill,
        current,
        false,
        bank && bankLine && match
          ? {
              entityId: x.e,
              ownerId: x.u,
              ledgerAccountId: bank.ledger_account_id,
              allFinancial: x.financial,
              allLines: x.lines,
              matchControl: record("match", bank.name, current.date, current.amount, {
                account: bank.id,
                bank: match.id,
                ledger: bankLine.id,
                mode: "manual",
              }),
            }
          : undefined,
      );
    }, "Pagamento vinculado à fatura");
    if (status === "done") {
      select("");
      choose("");
    } else if (status === "error")
      await client.invalidateQueries({ predicate: (q) => q.queryKey.includes(x.e) });
  }
  return (
    <div className="space-y-2">
      <h2>
        Pagamento · {balance < 0 ? "Crédito de " : "Saldo de "}R$ {money(Math.abs(balance))}
      </h2>
      <p>
        Use a partida já contabilizada a débito do cartão e crédito do banco. Se ainda não existir,
        classifique a saída pela conta do passivo em{" "}
        <Link to="/conciliacao">Conciliação bancária</Link>.
      </p>
      {assigned.map((p) => (
        <div key={p.id} className="tools">
          {formatDate(p.date)} · {p.name} · R$ {money(p.amount)}
          <button
            disabled={x.busy}
            onClick={() =>
              void x.run(async () => {
                const entry = ledger.find((e) => e.id === p.data["entry"]);
                if (!entry) throw Error("Lançamento ausente. Confira o razão.");
                await linkPayment(store, bill, entry, true);
              }, "Vínculo removido. A partida e a conciliação foram preservadas.")
            }
          >
            Desvincular da fatura
          </button>
        </div>
      ))}
      <div className="tools">
        <select
          aria-label="Pagamento contabilizado"
          value={selected}
          onChange={(e) => {
            select(e.target.value);
            choose("");
          }}
        >
          <option value="">Selecionar baixa no razão…</option>
          {candidates.map((e) => (
            <option key={e.id} value={e.id}>
              {formatDate(e.date)} · R$ {money(-e.amount)} · {e.name} ·{" "}
              {x.accountById.get(e.counterpart)?.description}
            </option>
          ))}
        </select>
        {matches.length > 0 && (
          <select
            aria-label="Saída correspondente no extrato"
            value={txn}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">Sem nova conciliação</option>
            {matches.map((t) => (
              <option key={t.id} value={t.id}>
                {formatDate(t.txn_date)} · {t.original_description} · R$ {money(-cents(t.amount))}
              </option>
            ))}
          </select>
        )}
        <button disabled={!current || x.busy} onClick={() => setAsk(true)}>
          {match ? "Vincular e conciliar" : "Vincular pagamento"}
        </button>
      </div>
      {current && balance + current.amount < 0 && (
        <p>
          Crédito de R$ {money(-balance - current.amount)} disponível para abater o próximo ciclo.
        </p>
      )}
      <ConfirmDialog
        open={ask}
        busy={x.busy}
        title="Vincular pagamento?"
        description={
          "R$ " +
          money(-(current?.amount ?? 0)) +
          " em " +
          formatDate(current?.date) +
          " · " +
          (match ? "Conciliar com " + match.original_description + ". " : "") +
          "Nenhuma nova despesa será criada."
        }
        onConfirm={() => void apply()}
        onCancel={() => setAsk(false)}
      />
    </div>
  );
}

export function CardCenter({ x, card }: { x: Books; card: Control }) {
  const [review, setReview] = useState<Review | null>(null),
    [dirty, setDirty] = useState(false);
  const [deleting, setDeleting] = useState<Control | null>(null);
  const [progress, setProgress] = useState(""),
    [readerKey, reset] = useState(0);
  const client = useQueryClient();
  const liability = card.data["liability"] ?? "";
  const account = x.accountById.get(liability);
  const bills = useMemo(() => invoices(x.items, card.id), [x.items, card.id]);
  const ledger = useMemo(
    () =>
      collectLedger(
        x.book.rows,
        liability,
        x.accountById,
        new Set(x.banks.map((b) => b.ledger_account_id)),
      ),
    [x.book.rows, x.accountById, x.banks, liability],
  );
  const ctx = {
    card,
    bills,
    ledger,
    accounts: x.accountById,
    bankAccounts: new Set(x.banks.map((b) => b.ledger_account_id)),
    closed: x.byId.get("period")?.date ?? "",
    payments: x.items.filter((c) => c.kind === "card_payment" && c.data["card"] === card.id),
  };
  const store = { entity: x.e, uid: x.u, ctx, controls: x.items, lines: x.lines };
  const pending = x.items.find(
    (c) =>
      c.kind === "card_invoice" && c.data["card"] === card.id && c.data["status"] !== "confirmed",
  );
  const forecast = projected(x.items).filter((i) => i.data["card"] === card.id);
  const balance = sum(
    x.book.rows.filter((l) => l.account_id === liability),
    (l) => -l.value,
  );
  const last = bills.at(-1);
  const open = last ? last.total - paid(ctx.payments, last.id) : 0;
  const scheduled = sum(forecast, (i) => -i.amount);
  const planned = open + sum(remainingParts(bills), ({ i }) => i.amount);
  const clear = () => {
    setReview(null);
    setDirty(false);
    reset((n) => n + 1);
  };
  function load(statement: Statement, hash: string) {
    const parsed = propose(statement, ctx, hash);
    const rules = compileClassificationRules(x.rules.filter((r) => !r.bank_account_id));
    for (const row of parsed.items) {
      if (row.type === "payment" || row.type === "finance") continue;
      const rule = findCompiledMatchingRule(
        rules,
        {
          description: row.description,
          bank_account_id: "",
          reference: null,
          amount: -row.full / 100,
        },
        normalizeText(statement.bank),
      );
      const prior = bills
        .flatMap((b) => b.items)
        .filter(
          (i) =>
            i.type === row.type &&
            normalizeText(i.description) === normalizeText(row.description) &&
            i.category,
        )
        .at(-1);
      const cat = x.categories.find(
        (c) => c.id === (rule?.set_category_id ?? prior?.category) && c.is_active,
      );
      if (cat) {
        row.category = cat.id;
        row.account = cat.ledger_account_id;
      }
    }
    setReview(parsed);
    setDirty(false);
  }
  async function execute(source: Review | Control, remove = false) {
    setDeleting(null);
    const status = await x.run(
      () =>
        saveBill(store, source, remove, (n, total) =>
          setProgress(n + " / " + total + " lançamentos"),
        ),
      remove ? "Fatura excluída definitivamente" : "Fatura importada e conferida",
    );
    setProgress("");
    if (status === "done") clear();
    else await client.invalidateQueries({ predicate: (q) => q.queryKey.includes(x.e) });
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4">
      <section>
        <h2>Conta do cartão · {card.name}</h2>
        {account ? (
          <p>
            {account.code} · {account.description}
          </p>
        ) : (
          <p>
            Vincule a conta individual do cartão já existente no passivo para iniciar a conferência.
          </p>
        )}
        {!bills.length && !pending && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const id = String(new FormData(e.currentTarget).get("account"));
              void x
                .run(async () => {
                  if (
                    !id ||
                    x.items.some(
                      (c) => c.kind === "card" && c.id !== card.id && c.data["liability"] === id,
                    )
                  )
                    throw Error("Selecione uma conta de passivo disponível.");
                  const latest = await getControlById(x.e, card.id);
                  if (!latest || (latest.data["liability"] ?? "") !== liability)
                    throw Error("Cartão alterado. Atualize antes de vincular.");
                  await x.save(
                    [{ ...latest, data: { ...latest.data, liability: id } }],
                    "Conta do cartão",
                  );
                }, "Conta vinculada")
                .then((status) => {
                  if (status === "done") clear();
                });
            }}
          >
            <select aria-label="Passivo do cartão" name="account" required defaultValue={liability}>
              <option value="">Selecione o passivo…</option>
              {x.analytic
                .filter((a) => a.nature === 2)
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.description}
                  </option>
                ))}
            </select>
            <button disabled={x.busy}>Vincular conta</button>
          </form>
        )}
        {account && (
          <>
            <Metrics
              values={{
                "Passivo no razão": money(balance),
                "Última fatura em aberto": money(open),
                "Previsão líquida": money(scheduled),
                "A compor no razão": money(balance - planned),
              }}
            />
            <p>
              Composição geral do cartão, incluindo parcelas futuras. A diferença pode incluir
              compras ainda sem fatura ou pagamentos por vincular.
            </p>
            {forecast.length > 0 && (
              <details>
                <summary>Vencimentos e parcelas futuras</summary>
                {forecast.map((i) => (
                  <div key={i.id}>
                    {formatDate(i.date)} · R$ {money(-i.amount)}
                  </div>
                ))}
              </details>
            )}
          </>
        )}
      </section>
      {pending ? (
        <section role="alert">
          <h2>Operação incompleta · {pending.name}</h2>
          <p>
            Confira e retome do último bloco gravado. Lançamentos concluídos já constam do razão.{" "}
            {progress}
          </p>
          <div className="tools">
            {pending.data["status"] !== "deleting" && (
              <button disabled={x.busy} onClick={() => void execute(pending)}>
                Retomar importação
              </button>
            )}
            <button disabled={x.busy} onClick={() => setDeleting(pending)}>
              Excluir lote incompleto
            </button>
          </div>
        </section>
      ) : (
        account && (
          <>
            <CardReader key={readerKey} x={x} dirty={dirty} onRead={load} />
            {review && (
              <CardPreview
                key={review.fileHash}
                x={x}
                ctx={ctx}
                s={review}
                change={(s) => {
                  setReview(s);
                  setDirty(true);
                }}
                cancel={clear}
                confirm={() => void execute(review)}
                progress={progress}
              />
            )}
          </>
        )
      )}
      {bills.length > 0 && (
        <section>
          <h2>Faturas importadas · {card.name}</h2>
          <p>
            As datas abaixo são de vencimento. O saldo de ciclos anteriores é transportado para a
            última fatura.
          </p>
          {bills
            .slice()
            .reverse()
            .map((b) => {
              const c = x.byId.get(b.id)!;
              return (
                <details key={b.id}>
                  <summary>
                    {formatDate(b.due)} · R$ {money(b.total)} · {b.items.length} itens
                  </summary>
                  <p>
                    Fechamento {formatDate(b.close)} · Mínimo R$ {money(b.minimum)} ·{" "}
                    {b.postings.length} lançamentos criados
                  </p>
                  <div className="max-h-64 overflow-auto">
                    {b.items.map((i, k) => (
                      <div className="border-b py-2" key={k}>
                        {formatDate(i.date)} · {i.description} · {types[i.type]}{" "}
                        {i.count > 1 ? i.number + "/" + i.count : ""} · R$ {money(i.amount)} ·{" "}
                        {i.choice === "new"
                          ? "Reconhecido"
                          : i.choice === "info"
                            ? "Informativo"
                            : i.choice === "opening"
                              ? "Abertura"
                              : "Vinculado"}
                      </div>
                    ))}
                  </div>
                  {b === last && !pending && (
                    <>
                      <Payments x={x} store={store} bill={b} />
                      <button disabled={x.busy} onClick={() => setDeleting(c)}>
                        Excluir importação
                      </button>
                    </>
                  )}
                </details>
              );
            })}
        </section>
      )}
      <ConfirmDialog
        open={!!deleting}
        destructive
        title="Excluir definitivamente a importação?"
        description={
          deleting
            ? deleting.name +
              " · Serão apagados os itens, o cronograma e " +
              deleting.data["cursor"] +
              " lançamentos gerados pelo lote. Os lançamentos semanais preexistentes serão preservados."
            : ""
        }
        confirmLabel="Excluir definitivamente"
        busy={x.busy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) void execute(deleting, true);
        }}
      />
    </div>
  );
}
