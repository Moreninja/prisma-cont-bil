import { isValidIsoDate, month, sum, type Line } from "./books";
import { allocate } from "./posting";
import { normalizeText } from "./format";
import type { Control } from "@/integrations/firebase/controls";
import type { AccountRecord } from "@/integrations/firebase/db";
import type { CardItem, Statement } from "./card-layout";

export interface ReviewItem extends CardItem {
  // Blank = undecided, "new", "opening", "info", "plan:<id>", or a posted entry id.
  choice: string;
  account: string;
  category: string;
  full: number;
  confirmed: boolean;
}
export interface Review extends Omit<Statement, "items"> {
  items: ReviewItem[];
  fileHash: string;
}
export interface Plan {
  id: string;
  date: string;
  description: string;
  total: number;
  count: number;
  account: string;
  entry: string;
  installments: Part[];
}
export interface Part {
  number: number;
  due: string;
  amount: number;
}
export interface Posting {
  id: string;
  date: string;
  description: string;
  debit: string;
  credit: string;
  amount: number;
}
export interface Bill extends Review {
  id: string;
  card: string;
  liability: string;
  fingerprint: string;
  purchases: Plan[];
  postings: Posting[];
}
export interface Candidate {
  id: string;
  date: string;
  name: string;
  amount: number;
  counterpart: string;
  bank: boolean;
  opening: boolean;
}
export interface CardContext {
  card: Control;
  bills: Bill[];
  ledger: Candidate[];
  accounts: Map<string, AccountRecord>;
  closed: string;
  payments: Control[];
  bankAccounts?: Set<string>;
}
export const invoiceData = (c: Control) => JSON.parse(c.data["payload"]!) as Bill;
export function invoices(controls: Control[], card: string) {
  return controls
    .filter(
      (c) =>
        c.kind === "card_invoice" && c.data["card"] === card && c.data["status"] === "confirmed",
    )
    .map(invoiceData)
    .sort((a, b) => a.due.localeCompare(b.due));
}
export const paid = (controls: Control[], id: string) =>
  sum(
    controls.filter((p) => p.kind === "card_payment" && p.data["bill"] === id),
    (p) => p.amount,
  );
export function collectLedger(
  lines: Line[],
  liability: string,
  accounts: Map<string, AccountRecord>,
  banks: Set<string>,
): Candidate[] {
  const groups = new Map<string, Line[]>();
  for (const l of lines) {
    if (l.entry.status !== "posted" || ["closing", "reversal"].includes(l.entry.origin)) continue;
    const ls = groups.get(l.entry_id) ?? [];
    ls.push(l);
    groups.set(l.entry_id, ls);
  }
  const out: Candidate[] = [];
  for (const [id, ls] of groups) {
    const legs = ls.filter((l) => l.account_id === liability);
    if (legs.length !== 1) continue;
    const leg = legs[0]!,
      other = ls.find((l) => l !== leg);
    if (!other || sum(ls, (l) => l.value) !== 0) continue;
    const opening = leg.entry.origin === "opening";
    if (
      !opening &&
      ls.some(
        (l) =>
          l !== leg &&
          (![1, 4].includes(accounts.get(l.account_id)?.nature ?? 0) ||
            Math.sign(l.value) !== -Math.sign(leg.value) ||
            (ls.length > 2 && banks.has(l.account_id))),
      )
    )
      continue;
    out.push({
      id,
      name: leg.entry.description,
      date: leg.date,
      amount: -leg.value,
      bank: banks.has(other.account_id),
      counterpart: ls.length > 2 ? "split" : other.account_id,
      opening,
    });
  }
  return out;
}
export function dueDate(date: string, card: Control) {
  const close = Number(card.data["close"]),
    due = Number(card.data["due"]);
  return month(date, Number(Number(date.slice(-2)) > close) + Number(due <= close), due);
}
export function scheduleParts(item: ReviewItem, due: string, day: number) {
  const remaining = item.count - item.number;
  if (!remaining) return [{ number: item.number, amount: item.amount, due }];
  const rest = allocate(item.full - item.amount, remaining);
  return [
    { number: item.number, due, amount: item.amount },
    ...rest.map((amount, i) => ({
      number: item.number + i + 1,
      amount,
      due: month(due, i + 1, day),
    })),
  ];
}
export function fingerprint(s: Statement) {
  return JSON.stringify([
    normalizeText(s.bank),
    s.due,
    s.total,
    s.previous,
    s.items
      .map((i) =>
        JSON.stringify([
          i.date,
          normalizeText(i.description),
          i.amount,
          i.number,
          i.count,
          i.last4,
        ]),
      )
      .sort(),
  ]);
}
// Rebuild only the unpaid schedule. A confirmed difference changes subsequent
// estimates, never the original purchase or a previously confirmed invoice.
export function remainingParts(bills: Bill[]) {
  const used = new Map<string, number>();
  for (const b of bills)
    for (const i of b.items)
      if (i.choice.startsWith("plan:")) used.set(i.choice + "#" + i.number, i.amount);
  return bills.flatMap((b) =>
    b.purchases.flatMap((p) => {
      const future = p.installments.slice(1);
      let balance = sum(future, (i) => i.amount);
      const pending = future.filter((i) => {
        const actual = used.get("plan:" + p.id + "#" + i.number);
        if (actual == null) return true;
        balance -= actual;
        return false;
      });
      if (!pending.length) return [];
      const values = allocate(balance, pending.length);
      return pending.map((part, index) => ({
        p,
        i: { ...part, amount: values[index]! },
        balance,
        remaining: pending.length,
      }));
    }),
  );
}
export function outstanding(ctx: CardContext, due: string) {
  return remainingParts(ctx.bills).filter(({ i }) => i.due.slice(0, 7) === due.slice(0, 7));
}
function itemKey(i: CardItem) {
  return JSON.stringify([i.date, normalizeText(i.description), i.amount, i.number, i.count]);
}
export function availableEntries(ctx: CardContext) {
  const reserved = new Set(
    ctx.bills.flatMap((b) => [...b.items.map((i) => i.choice), ...b.postings.map((p) => p.id)]),
  );
  return ctx.ledger.filter((e) => !e.bank && !e.opening && !reserved.has(e.id));
}
export function candidates(row: ReviewItem, entries: Candidate[], close: string) {
  const target = row.type === "fee" ? close : row.date;
  const exact = entries.filter((e) =>
    row.number > 1
      ? e.amount >= row.full + row.number - 1 && e.date <= close
      : e.amount === row.full,
  );
  const words = normalizeText(row.description)
    .split(" ")
    .filter((w) => w.length >= 4);
  return exact.sort((a, b) => {
    const score = (e: Candidate) =>
      Number(e.date === target) * 10 + Number(words.some((w) => normalizeText(e.name).includes(w)));
    return score(b) - score(a);
  });
}
export function propose(s: Statement, ctx: CardContext, fileHash: string): Review {
  const entries = availableEntries(ctx),
    plans = outstanding(ctx, s.due);
  const items = s.items.map((i): ReviewItem => {
    const row = {
      ...i,
      choice: "",
      account: "",
      category: "",
      full: i.count > 1 ? i.amount * (i.count - i.number + 1) : i.amount,
      confirmed: false,
    };
    if (i.type === "payment") return { ...row, choice: "info" };
    if (i.type === "finance" && i.number === 1) return row;
    if (i.number > 1) {
      const matches = plans.filter(
        ({ p, i: part }) =>
          part.number === i.number &&
          part.amount === i.amount &&
          p.count === i.count &&
          normalizeText(p.description) === normalizeText(i.description),
      );
      if (matches.length === 1) row.choice = "plan:" + matches[0]!.p.id;
      return row;
    }
    if (i.count > 1 && s.hint) row.full = s.hint;
    const matches = candidates(row, entries, s.close);
    const exact = matches.filter((e) => e.date === (i.type === "fee" ? s.close : i.date));
    if (exact.length === 1 && i.count === 1 && exact[0]!.date <= s.close) row.choice = exact[0]!.id;
    else if (matches.length === 0 && i.count === 1 && i.type !== "adjust") row.choice = "new";
    return row;
  });
  // Use each real posting at most once, including duplicate PDF lines.
  const choices = items.map((i) => i.choice);
  for (const i of items)
    if (
      i.choice !== "new" &&
      i.choice !== "info" &&
      choices.indexOf(i.choice) !== choices.lastIndexOf(i.choice)
    )
      i.choice = "";
  return { ...s, items, fileHash };
}
export function difference(s: Statement) {
  return s.previous + sum(s.items, (r) => r.amount) - s.total;
}
export function prepare(review: Review, ctx: CardContext, id: string) {
  const errors: string[] = [],
    issues = new Map<number, string>();
  const { card, bills, accounts, closed } = ctx;
  const liability = card.data["liability"] ?? "";
  const { due, close, minimum, total, previous } = review;
  const valid = (n: number) => Number.isSafeInteger(n);
  const active = (account: string) =>
    accounts.get(account)?.account_type === "analytic" && accounts.get(account)?.is_active;
  const key = fingerprint(review);
  const bill: Bill = {
    ...review,
    id,
    card: card.id,
    liability,
    purchases: [],
    postings: [],
    fingerprint: key,
  };
  const paymentDay = Number(card.data["due"]);
  if (!Number.isInteger(paymentDay) || paymentDay < 1 || paymentDay > 31)
    errors.push("Confira o dia de vencimento do cartão.");
  if (!active(liability) || accounts.get(liability)?.nature !== 2)
    errors.push("Selecione uma conta analítica de passivo ativa para o cartão.");
  if (!review.bank.trim() || !isValidIsoDate(close) || !isValidIsoDate(due) || close > due)
    errors.push("Confirme banco, fechamento e vencimento.");
  if (closed && (close <= closed || due <= closed)) errors.push("Fatura em período encerrado.");
  if (
    !review.items.length ||
    ![minimum, total, previous].every(valid) ||
    minimum < 0 ||
    minimum > Math.max(total, 0)
  )
    errors.push("Confira os itens, total, saldo anterior e pagamento mínimo.");
  if (difference(review) !== 0)
    errors.push("A composição da fatura não fecha com o total impresso.");
  if (
    bills.some(
      (b) =>
        (review.fileHash && b.fileHash === review.fileHash) ||
        b.fingerprint === key ||
        b.due.slice(0, 7) === due.slice(0, 7),
    )
  )
    errors.push("Arquivo ou ciclo já importado para este cartão. Confira o histórico.");
  if (bills.some((b) => b.due > due))
    errors.push("Importe em ordem cronológica. Já existe uma fatura posterior.");
  const entries = availableEntries(ctx);
  const expected = outstanding(ctx, due);
  const reserved = new Set<string>();
  const seen = new Set(bills.flatMap((b) => b.items.map(itemKey)));
  if (remainingParts(bills).some(({ i }) => i.due.slice(0, 7) < due.slice(0, 7)))
    errors.push("Confira as parcelas pendentes de ciclos anteriores antes de avançar.");
  const opening = sum(
    ctx.ledger.filter((e) => e.opening && e.date <= close),
    (e) => e.amount,
  );
  let assigned = sum(
    bills.flatMap((b) => b.items).filter((i) => i.choice === "opening"),
    (i) => i.full,
  );
  const last = bills.at(-1);
  const principal = review.items.filter((i) => i.type === "finance" && i.choice === "finance");
  const transferred = -sum(
    principal.filter((i) => i.amount < 0),
    (i) => i.amount,
  );
  const renegotiated = sum(
    principal.filter((i) => i.amount > 0),
    (i) => (i.count > 1 ? i.full : i.amount),
  );
  if (transferred && transferred !== renegotiated)
    errors.push("O crédito de renegociação deve corresponder ao principal parcelado, sem juros.");
  if (last) {
    const paidBefore = sum(
      ctx.payments.filter((p) => p.data["bill"] === last.id && p.date <= close),
      (p) => p.amount,
    );
    const reported = -sum(
      review.items.filter((i) => i.type === "payment"),
      (i) => i.amount,
    );
    if (
      previous - reported - transferred + renegotiated !== last.total - paidBefore ||
      renegotiated > Math.max(0, last.total - paidBefore)
    )
      errors.push(
        "Saldo anterior e pagamentos não correspondem à fatura anterior. Confira as baixas até o fechamento.",
      );
  }
  for (const [index, row] of review.items.entries()) {
    const { date, number, count, amount, type, choice, description } = row;
    const error = (message: string) => issues.set(index, message);
    if (
      !isValidIsoDate(date) ||
      date > close ||
      !description.trim() ||
      !valid(amount) ||
      !amount ||
      !valid(count) ||
      count < 1 ||
      count > 360 ||
      !valid(number) ||
      number < 1 ||
      number > count
    ) {
      error("Confira data, valor, descrição e parcela.");
      continue;
    }
    if (["payment", "refund", "cashback"].includes(type) && amount >= 0) {
      error("O crédito deve ser negativo.");
      continue;
    }
    if (type === "payment") {
      if (choice !== "info") error("Confira o pagamento informado.");
      continue;
    }
    if (!choice || choice === "info") {
      error("Escolha o tratamento.");
      continue;
    }
    if (choice.startsWith("plan:")) {
      const found = expected.find(
        ({ p, i }) => "plan:" + p.id === choice && i.number === number && p.count === count,
      );
      if (!found || !["purchase", "finance"].includes(type) || amount <= 0 || reserved.has(choice))
        error("Parcela incompatível ou já vinculada.");
      else if (
        found.balance - amount < found.remaining - 1 ||
        (found.remaining === 1 && amount !== found.balance)
      )
        error("A parcela não fecha com o saldo restante da compra.");
      else if (found.i.amount !== amount && !row.confirmed)
        error("Confirme o ajuste. A diferença será redistribuída nas próximas parcelas.");
      else reserved.add(choice);
      continue;
    }
    const duplicate = seen.has(itemKey(row));
    seen.add(itemKey(row));
    const historical = choice === "opening";
    const financing = type === "finance" && choice === "finance";
    const full = count === 1 ? amount : row.full;
    if (financing && amount < 0) {
      if (!row.confirmed || count !== 1)
        error("Confirme a transferência do principal sem juros em linha única.");
      continue;
    }
    if ((number > 1 && choice === "new") || (type === "finance" && !financing && !historical)) {
      error("Vincule à compra existente, à abertura ou ao principal renegociado.");
      continue;
    }
    if (
      count > 1 &&
      (!valid(full) ||
        full < amount + count - number ||
        amount <= 0 ||
        !row.confirmed ||
        (number === count && full !== amount))
    ) {
      error("Confirme o valor das parcelas restantes, incluindo esta.");
      continue;
    }

    if (
      (type === "purchase" && amount < 0) ||
      (!["purchase", "finance"].includes(type) && count > 1)
    ) {
      error("Separe o crédito ou encargo da compra parcelada.");
      continue;
    }
    const eventDate = type === "fee" ? close : date;
    const entryId = id + "_" + index;
    let account = row.account,
      originalDate = date,
      originalAmount = full;
    if (choice === "new") {
      if (eventDate <= closed) {
        error("Competência encerrada.");
        continue;
      }
      if (
        !active(account) ||
        ctx.bankAccounts?.has(account) ||
        ![1, 4].includes(accounts.get(account)?.nature ?? 0) ||
        (type === "fee" && accounts.get(account)?.nature !== 4)
      ) {
        error("Classifique em uma conta válida de ativo ou resultado.");
        continue;
      }
      if ((duplicate || candidates({ ...row, full }, entries, close).length) && !row.confirmed) {
        error("Possível duplicidade. Confirme que é uma nova compra.");
        continue;
      }
      bill.postings.push({
        id: entryId,
        date: eventDate,
        description,
        debit: full > 0 ? account : liability,
        credit: full > 0 ? liability : account,
        amount: Math.abs(full),
      });
    } else if (historical) {
      if (
        !["purchase", "finance"].includes(type) ||
        !row.confirmed ||
        full <= 0 ||
        assigned + full > opening
      ) {
        error("Confira a abertura disponível e confirme a utilização.");
        continue;
      }
      assigned += full;
    } else if (financing) {
      if (!row.confirmed || amount <= 0 || (last && number > 1)) {
        error("Confirme que o principal já foi reconhecido.");
        continue;
      }
    } else {
      const entry = candidates({ ...row, full }, entries, close).find(
        (e) => e.id === choice && e.date <= close,
      );
      if (!entry || reserved.has(choice)) {
        error("Lançamento incompatível ou repetido.");
        continue;
      }
      if (
        (entry.date !== eventDate || (entry.counterpart === "split" && !entry.opening)) &&
        !row.confirmed
      ) {
        error("Confirme a data e a distribuição do lançamento.");
        continue;
      }
      originalDate = entry.date;
      originalAmount = entry.amount;
      account = entry.counterpart;
      reserved.add(choice);
    }
    if (type === "purchase" || type === "finance")
      bill.purchases.push({
        id: entryId,
        date: originalDate,
        description,
        total: originalAmount,
        count,
        account,
        entry: choice === "new" ? entryId : choice,
        installments: scheduleParts({ ...row, full }, due, paymentDay || 1),
      });
  }
  for (const { p, i } of expected)
    if (!reserved.has("plan:" + p.id))
      errors.push(
        "Parcela prevista sem vínculo: " + p.description + " " + i.number + "/" + p.count,
      );
  if (issues.size) errors.push(issues.size + " item(ns) exigem conferência.");
  return { bill, errors, issues, opening, assigned };
}

// A confirmed cycle replaces its prediction. Carried balances only survive in the newest bill.
export function projected(controls: Control[]) {
  const results: Control[] = [];
  for (const card of controls.filter((r) => r.kind === "card")) {
    const bills = invoices(controls, card.id),
      last = bills.at(-1);
    const dates = new Map<string, number>();
    for (const { i } of remainingParts(bills)) dates.set(i.due, (dates.get(i.due) ?? 0) + i.amount);
    let credit = 0;
    if (last) {
      const due = last.total - paid(controls, last.id);
      if (due > 0) dates.set(last.due, due);
      else credit = -due;
    }
    for (const [date, value] of [...dates].sort(([a], [b]) => a.localeCompare(b))) {
      const amount = Math.max(0, value - credit);
      credit = Math.max(0, credit - value);
      if (amount)
        results.push({
          id: card.id + date,
          name: "Fatura · " + card.name,
          kind: "forecast",
          amount: -amount,
          date,
          data: { card: card.id },
        });
    }
  }
  return results;
}
