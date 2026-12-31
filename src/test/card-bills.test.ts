import { describe, expect, it } from "vitest";
import {
  builtins,
  detectLayout,
  emptyItem,
  newLayout,
  parseInvoice,
  pastedLines,
  parseBR,
  type Statement,
} from "@/lib/card-layout";
import {
  collectLedger,
  difference,
  dueDate,
  prepare,
  projected,
  propose,
  scheduleParts,
  type CardContext,
  type Review,
  type Candidate,
} from "@/lib/card-bills";
import type { Control } from "@/integrations/firebase/controls";
import type { AccountRecord } from "@/integrations/firebase/db";
import type { Line } from "@/lib/books";
const synthetic: Record<string, string> = {
  inter:
    "Inter\nR$ 23,45 Data de Vencimento\nPague até 05/07/2026\nPagamento mínimo R$ 4,50\nDespesas da fatura\n08 de jun. 2026 Loja (Parcela 01 de 03) - R$ 23,45\nPróxima fatura\n09 de jun. 2026 Loja (Parcela 02 de 03) - R$ 23,40\nSaldo em aberto total R$ 46,80",
  mp: "App Mercado Pago\nTotal a pagar Vence em\n06/07/2026 R$ 700,00\nR$ 23,45\nPagamento mínimo\nAté 1 + 15x R$ 5,00 R$ 4,50\nTotal da fatura de maio R$ 80,00\nMovimentações na fatura\n06/06 Pagamento da fatura R$ 80,00\nCartão [************1234]\n09/06 Loja Parcela 1 de 3 R$ 23,45\nParcele a fatura do seu Cartão\nFechamento da fatura 29/06/2026",
  rico: "Cartão Rico\nVencimento Pagamento total Pagamento mínimo\n05/12/2026 R$ 23,45 R$ 4,50\nTotal da fatura anterior 12,00\nValor total devido 23,45\nFatura fechada em\n26/11/2026 28/12/2026\nLimite utilizado 70,35\n07/11/26 Loja - Parcela 1/3 23,45 5,00\nSubtotal 23,45\nSubtotal 23,45\n09/11/26 Pagamento de fatura -12,00",
  nu: "Nu Pagamentos\nData de vencimento: 03 FEV 2026\nFATURA 03 FEV 2026 EMISSÃO E ENVIO 27 JAN 2026\nTotal a pagar R$ 30,00 R$ 40,00\nFatura anterior R$ 10,00\nTotal a pagar R$ 23,45\nPagamento mínimo para não ficar em atraso R$ 4,50\nTRANSAÇÕES DE 27 DEZ A 27 JAN\n27 DEZ •••• 1234 Loja - Parcela 1/3 R$ 23,45\n27 DEZ Pagamento em 27 DEZ −R$ 10,00",
};
describe("Leitores locais de fatura", () => {
  for (const l of builtins)
    it(l.name + " ignora subtotais, ofertas e parcelas futuras", () => {
      const lines = pastedLines(synthetic[l.id]!);
      expect(detectLayout(lines, []).id).toBe(l.id);
      const s = parseInvoice(lines, l);
      expect(s.total).toBe(2345);
      expect(s.minimum).toBe(450);
      expect(difference(s)).toBe(0);
      expect(s.items.filter((i) => i.type === "purchase")).toHaveLength(1);
      expect(s.items.find((i) => i.type === "purchase")).toMatchObject({
        number: 1,
        count: 3,
        amount: 2345,
        description: "Loja",
      });
      if (l.id === "nu") expect(s.items[0]!.date).toBe("2025-12-27");
      if (l.id === "inter") {
        expect(s.close).toBe("");
        expect(s.hint).toBe(7025);
      }
    });
  it("aceita layout do usuário, coluna de valor, marcador, sinal e limite de seção", () => {
    const l = {
      ...newLayout("Outra instituição", "MEU BANCO"),
      id: "custom",
      start: "Detalhes",
      end: "Próximo ciclo",
      valueIndex: 1,
      credit: "Bônus",
      exclude: "Simulação",
    };
    l.headers.total = { label: "Pagar", offset: 1, index: 2 };
    const lines = pastedLines(
      "MEU BANCO\nPagar\n1,00 36,00\nVencimento 10/03/2026\nDetalhes\n21/02 Loja 40,00 8,00\n22/02 Bônus 4,00\n22/02 Simulação 3,00\nPróximo ciclo\n25/02 Loja 12,00",
    );
    expect(detectLayout(lines, []).id).toBe("");
    const s = parseInvoice(lines, detectLayout(lines, [l]));
    expect(s.items.map((i) => i.amount)).toEqual([4000, -400]);
    expect(difference(s)).toBe(0);
    expect(parseBR("1.234,56")).toBe(123456);
    expect(parseBR("?,00")).toBeNaN();
  });
});
const card: Control = {
  kind: "card",
  id: "test",
  data: { liability: "passivo", due: "5", close: "25" },
  amount: 0,
  date: "",
  name: "Teste",
};
const weekly: Candidate = {
  id: "weekly",
  name: "Mercado",
  date: "2026-01-10",
  amount: 10000,
  opening: false,
  bank: false,
  counterpart: "despesa",
};
function context(): CardContext {
  return {
    card,
    closed: "",
    payments: [],
    ledger: [],
    bills: [],
    accounts: new Map(
      ["ativo", "passivo", "despesa"].map((id, i) => [
        id,
        { id, nature: [1, 2, 4][i], account_type: "analytic", is_active: true } as AccountRecord,
      ]),
    ),
  };
}
const sample: Statement = {
  bank: "Banco",
  close: "2026-01-25",
  due: "2026-02-05",
  total: 10000,
  minimum: 1500,
  previous: 0,
  items: [{ ...emptyItem(), description: "Mercado", date: "2026-01-10", amount: 10000 }],
};
function example(ctx: CardContext): Review {
  const review = propose(sample, ctx, "file");
  const row = review.items[0]!;
  Object.assign(row, {
    choice: "new",
    account: "despesa",
    count: 12,
    confirmed: true,
    full: 120000,
  });
  return review;
}
describe("Competência, conferência semanal e cronograma", () => {
  it("gera uma única despesa, baixa só o passivo e substitui parcela prevista", () => {
    const ctx = context(),
      r = example(ctx);
    const { bill, errors } = prepare(r, ctx, "a");
    expect(errors).toEqual([]);
    expect(bill.postings).toMatchObject([
      { date: "2026-01-10", amount: 120000, debit: "despesa", credit: "passivo" },
    ]);
    const first = {
      ...card,
      kind: "card_invoice",
      data: { card: card.id, status: "confirmed", payload: JSON.stringify(bill) },
    };
    const payment = {
      ...card,
      kind: "card_payment",
      amount: 10000,
      date: "2026-02-05",
      data: { bill: "a", card: card.id },
    };
    expect(projected([card, first]).map((c) => c.amount)).toEqual(Array(12).fill(-10000));
    expect(projected([card, first, payment])).toHaveLength(11);
    expect(projected([card, first, { ...payment, amount: 1500 }])[0]!.amount).toBe(-8500);
    expect(projected([card, first, { ...payment, amount: 11000 }])[0]!.amount).toBe(-9000);
    ctx.bills = [bill];
    ctx.payments = [payment];
    const second = propose(
      {
        ...sample,
        due: "2026-03-05",
        close: "2026-02-25",
        previous: 10000,
        items: [
          { ...sample.items[0]!, number: 2, count: 12 },
          { ...sample.items[0]!, date: payment.date, amount: -10000, type: "payment" },
        ],
      },
      ctx,
      "2",
    );
    const result = prepare(second, ctx, "b");
    expect(result.errors).toEqual([]);
    expect(result.bill.postings).toHaveLength(0);
    expect(
      projected([
        card,
        first,
        payment,
        { ...first, data: { ...first.data, payload: JSON.stringify(result.bill) } },
      ]),
    ).toHaveLength(11);
    expect(prepare(r, ctx, "dup").errors.join()).toContain("já importado");
  });
  it("respeita fechamento e distribui centavos sem arredondar a compra", () => {
    expect(dueDate("2026-01-26", card)).toBe("2026-03-05");
    const parts = scheduleParts(
      { ...example(context()).items[0]!, count: 3, amount: 3334, full: 10000 },
      "2026-01-31",
      31,
    );
    expect(parts.map((p) => p.amount)).toEqual([3334, 3333, 3333]);
    expect(parts[1]!.due).toBe("2026-02-28");
  });
  it("seleciona somente o passivo correto contra ativo ou despesa", () => {
    const ctx = context();
    const line = {
      entry_id: "weekly",
      entry: { status: "posted", origin: "manual", description: "Mercado" },
      date: "2026-01-10",
      account_id: "passivo",
      value: -10000,
    } as Line;
    const lines = [line, { ...line, account_id: "despesa", value: 10000 }];
    expect(collectLedger(lines, "outro", ctx.accounts, new Set())).toEqual([]);
    ctx.ledger = collectLedger(lines, "passivo", ctx.accounts, new Set());
    const r = propose(sample, ctx, "x");
    expect(r.items[0]!.choice).toBe("weekly");
    expect(prepare(r, ctx, "a").bill.postings).toHaveLength(0);
    ctx.ledger.push({ ...weekly, id: "another" });
    expect(propose(sample, ctx, "x").items[0]!.choice).toBe("");
    const repeated = { ...r, items: [...r.items, ...r.items], total: 20000 };
    expect(prepare(repeated, ctx, "a").issues.size).toBe(1);
  });
  it("não contabiliza a parcela intermediária. Exige abertura ou lançamento anterior verificável", () => {
    const ctx = context(),
      r = example(ctx),
      row = r.items[0]!;
    Object.assign(row, { number: 4, full: 90000 });
    expect(prepare(r, ctx, "a").issues.size).toBe(1);
    row.choice = "opening";
    expect(prepare(r, ctx, "a").issues.size).toBe(1);
    ctx.ledger = [{ ...weekly, opening: true, amount: 90000 }];
    const result = prepare(r, ctx, "a");
    expect(result.errors).toEqual([]);
    expect(result.bill.postings).toEqual([]);
    expect(result.bill.purchases[0]!.installments).toHaveLength(9);
    ctx.ledger = [{ ...weekly, amount: 120000, date: "2025-10-10" }];
    row.choice = "weekly";
    expect(prepare(r, ctx, "a").bill.purchases[0]).toMatchObject({
      total: 120000,
      entry: "weekly",
      date: "2025-10-10",
    });
  });
  it("bloqueia diferenças, classificação ausente, valor incerto e mês encerrado", () => {
    const ctx = context(),
      r = example(ctx);
    expect(prepare({ ...r, total: 10001 }, ctx, "a").errors.length).toBeGreaterThan(0);
    ctx.closed = "2026-01-10";
    expect(prepare(r, ctx, "a").issues.size).toBe(1);
    ctx.closed = "";
    r.items[0]!.confirmed = false;
    expect(prepare(r, ctx, "a").issues.size).toBe(1);
    expect(prepare(propose(sample, ctx, "file"), ctx, "a").issues.size).toBe(1);
  });
  it("devolução reduz despesa, encargos usam fechamento e aquisição de ativo não passa no resultado", () => {
    const ctx = context(),
      r = propose(sample, ctx, "x"),
      row = r.items[0]!;
    r.items = [
      { ...row, account: "ativo" },
      { ...row, account: "despesa", type: "fee", amount: 500 },
      { ...row, account: "despesa", type: "refund", amount: -500 },
    ];
    const result = prepare(r, ctx, "a");
    expect(result.errors).toEqual([]);
    expect(result.bill.postings).toMatchObject([
      { debit: "ativo" },
      { debit: "despesa", date: sample.close },
      { credit: "despesa", debit: "passivo", date: row.date },
    ]);
  });
});

it("redistribui centavos após confirmação, impede saltar ciclos e não aceita saldo residual na última", () => {
  const ctx = context(),
    first = example(ctx);
  Object.assign(first.items[0]!, { count: 3, full: 29999 });
  const a = prepare(first, ctx, "a").bill;
  ctx.bills = [a];
  const next = propose(
    {
      ...sample,
      due: "2026-03-05",
      close: "2026-02-25",
      previous: 10000,
      total: 19999,
      items: [{ ...sample.items[0]!, number: 2, count: 3, amount: 9999 }],
    },
    ctx,
    "second",
  );
  next.items[0]!.choice = "plan:a_0";
  expect(prepare(next, ctx, "b").issues.size).toBe(1);
  next.items[0]!.confirmed = true;
  expect(prepare({ ...next, due: "2026-04-05" }, ctx, "skip").errors.join()).toContain("pendentes");
  const b = prepare(next, ctx, "b");
  expect(b.errors).toEqual([]);
  ctx.bills.push(b.bill);
  expect(
    projected([
      card,
      ...ctx.bills.map((bill) => ({
        ...card,
        kind: "card_invoice",
        data: { card: card.id, status: "confirmed", payload: JSON.stringify(bill) },
      })),
    ]).map((c) => c.amount),
  ).toEqual([-19999, -10000]);
  const last = propose(
    {
      ...sample,
      due: "2026-04-05",
      close: "2026-03-25",
      previous: 19999,
      total: 29998,
      items: [{ ...sample.items[0]!, number: 3, count: 3, amount: 9999 }],
    },
    ctx,
    "third",
  );
  Object.assign(last.items[0]!, { choice: "plan:a_0", confirmed: true });
  expect(prepare(last, ctx, "c").issues.size).toBe(1);
});
it("pede confirmação para repetir uma compra de ciclo anterior", () => {
  const ctx = context();
  const r = propose(sample, ctx, "x");
  r.items[0]!.account = "despesa";
  ctx.bills = [prepare(r, ctx, "a").bill];
  const next = propose(
    { ...sample, close: "2026-02-25", due: "2026-03-05", previous: 10000, total: 20000 },
    ctx,
    "y",
  );
  next.items[0]!.account = "despesa";
  expect(prepare(next, ctx, "b").issues.get(0)).toContain("duplicidade");
  next.items[0]!.confirmed = true;
  expect(prepare(next, ctx, "b").errors).toEqual([]);
});
it("trata o principal renegociado como transferência e reconhece apenas os encargos", () => {
  const ctx = context();
  const first = propose(sample, ctx, "x");
  first.items[0]!.account = "despesa";
  ctx.bills = [prepare(first, ctx, "a").bill];
  const r = propose(
    {
      ...sample,
      close: "2026-02-25",
      due: "2026-03-05",
      previous: 10000,
      total: 2700,
      items: [
        { ...sample.items[0]!, type: "finance", amount: -10000 },
        { ...sample.items[0]!, type: "finance", amount: 2500, count: 4 },
        { ...sample.items[0]!, type: "fee", amount: 200 },
      ],
    },
    ctx,
    "y",
  );
  r.items.slice(0, 2).forEach((i) => Object.assign(i, { choice: "finance", confirmed: true }));
  r.items[2]!.account = "despesa";
  const { bill, errors } = prepare(r, ctx, "b");
  expect(errors).toEqual([]);
  expect(bill.postings).toMatchObject([{ amount: 200, date: r.close }]);
  expect(bill.purchases[0]!.installments).toHaveLength(4);
  r.items[1]!.full = 10100;
  expect(prepare(r, ctx, "b").errors.join()).toContain("principal");
});
it("exige revisão de rateio entre contas, mantendo a partida completa", () => {
  const ctx = context();
  const line = {
    entry_id: "weekly",
    entry: { status: "posted", origin: "manual", description: "Loja" },
    date: "2026-01-10",
    account_id: "passivo",
    value: -10000,
  } as Line;
  const lines = [
    line,
    { ...line, account_id: "despesa", value: 6000 },
    { ...line, account_id: "ativo", value: 4000 },
  ];
  ctx.ledger = collectLedger(lines, "passivo", ctx.accounts, new Set());
  const r = propose(sample, ctx, "x");
  expect(r.items[0]!.choice).toBe("weekly");
  expect(prepare(r, ctx, "a").issues.size).toBe(1);
  r.items[0]!.confirmed = true;
  expect(prepare(r, ctx, "a")).toMatchObject({ errors: [], bill: { postings: [] } });
  expect(collectLedger(lines, "passivo", ctx.accounts, new Set(["ativo"]))).toHaveLength(0);
});
