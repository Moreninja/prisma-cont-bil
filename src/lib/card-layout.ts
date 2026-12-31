import type { PdfPositionedLine } from "./pdf-table";

export const types = {
  purchase: "Compra / parcela",
  payment: "Pagamento informado",
  refund: "Devolução",
  cashback: "Cashback",
  fee: "IOF / juros / multa / tarifa",
  adjust: "Ajuste",
  finance: "Parcelamento da fatura (principal)",
};
export type ItemType = keyof typeof types;
export interface CardItem {
  date: string;
  description: string;
  amount: number;
  number: number;
  count: number;
  type: ItemType;
  last4: string;
  page: number;
}
export interface Statement {
  bank: string;
  close: string;
  due: string;
  total: number;
  minimum: number;
  previous: number;
  items: CardItem[];
  hint?: number;
}
export const fields = {
  due: "Vencimento",
  close: "Fechamento",
  total: "Total da fatura",
  minimum: "Pagamento mínimo",
  previous: "Saldo anterior",
};
export type Header = keyof typeof fields;
export interface Anchor {
  label: string;
  offset: number;
  index: number;
}
export interface Layout {
  id: string;
  name: string;
  marker: string;
  from: number;
  to: number;
  start: string;
  end: string;
  left: number;
  right: number;
  valueAt: number;
  valueIndex: number;
  credit: string;
  exclude: string;
  flip: boolean;
  headers: Record<Header, Anchor>;
}
const anchor = (label: string, offset = 0, index = 1) => ({ label, offset, index });
export function newLayout(name = "", marker = ""): Layout {
  return {
    id: "",
    name,
    marker,
    from: 1,
    to: 0,
    left: 0,
    right: 100,
    valueAt: 0,
    valueIndex: -1,
    start: "",
    end: "",
    credit: "",
    exclude: "",
    flip: false,
    headers: {
      due: anchor("Vencimento"),
      close: anchor("Fechamento"),
      total: anchor("Total da fatura"),
      minimum: anchor("Pagamento mínimo"),
      previous: anchor("Fatura anterior"),
    },
  };
}
function preset(id: string, name: string, marker: string, opts: Partial<Layout>): Layout {
  return { ...newLayout(name, marker), id, ...opts };
}
export const builtins: Layout[] = [
  preset("inter", "Inter", "Despesas da fatura", {
    start: "Despesas da fatura",
    end: "Próxima fatura",
    headers: {
      due: anchor("Data de Vencimento", 1),
      close: anchor("Fechamento da fatura atual em"),
      total: anchor("Data de Vencimento"),
      minimum: anchor("Pagamento mínimo"),
      previous: anchor("Saldo anterior"),
    },
  }),
  preset("mp", "Mercado Pago", "app Mercado Pago", {
    start: "Movimentações na fatura",
    end: "Parcele a fatura do seu Cartão",
    headers: {
      due: anchor("Vence em", 1),
      close: anchor("Fechamento da fatura"),
      total: anchor("Vence em", 2),
      minimum: anchor("Pagamento mínimo", 1, 2),
      previous: anchor("Total da fatura de"),
    },
  }),
  preset("rico", "Rico", "Cartão Rico", {
    start: "Limite utilizado",
    end: "As informações deste demonstrativo",
    valueIndex: 1,
    headers: {
      due: anchor("Vencimento Pagamento total", 1),
      close: anchor("Fatura fechada em", 1),
      total: anchor("Valor total devido"),
      minimum: anchor("Vencimento Pagamento total", 1, 2),
      previous: anchor("Total da fatura anterior"),
    },
  }),
  preset("nu", "Nubank", "Nu Pagamentos", {
    start: "TRANSAÇÕES DE",
    end: "Em cumprimento",
    headers: {
      due: anchor("Data de vencimento"),
      close: anchor("Emissão e envio", 0, 2),
      total: anchor("Pagamento mínimo para não ficar", -1),
      minimum: anchor("Pagamento mínimo para não ficar"),
      previous: anchor("Fatura anterior"),
    },
  }),
];
const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
const has = (s: string, marker: string) => !!marker.trim() && norm(s).includes(norm(marker));
const any = (s: string, patterns: string) => patterns.split("|").some((p) => has(s, p));
export function detectLayout(lines: PdfPositionedLine[], custom: Layout[]) {
  const text = lines.map((l) => l.rawText).join(" ");
  return [...custom, ...builtins].find((l) => has(text, l.marker)) ?? newLayout();
}
const months = "jan fev mar abr mai jun jul ago set out nov dez".split(" ");
const datePattern =
  /\b(\d{1,2})(?:[./-](\d{1,2})(?:[./-](\d{4}|\d{2}))?|\s+(?:de\s+)?(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?(?:\s+(?:de\s+)?((?:19|20)\d{2})\b)?)(?!\d)/gi;
const amountPattern =
  /(?:[-−–+]\s*)?(?:R\s*\$\s*)?[-−–+]?\s*(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}(?!\d)(?:\s*(?:CR\b|C\b|-))?/gi;
function dateOf(s: string, ref: string) {
  const m = Array.from(s.matchAll(datePattern))[0];
  if (!m) return "";
  const mm = Number(m[2] || months.indexOf(norm(m[4] || "")) + 1);
  let year = m[3] || m[5];
  if (!year && ref) year = String(Number(ref.slice(0, 4)) - Number(mm > Number(ref.slice(5, 7))));
  if (!year) return "";
  return [
    year.length === 2 ? "20" + year : year,
    String(mm).padStart(2, "0"),
    m[1]!.padStart(2, "0"),
  ].join("-");
}
export function parseBR(s: string) {
  const v = s
    .trim()
    .replace(/[−–]/g, "-")
    .replace(/R\s*\$|\s/gi, "");
  if (!/^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?(?:CR?|[-])?$/i.test(v)) return NaN;
  const [whole, decimal = ""] = v.replace(/[.+C\-R]/gi, "").split(",");
  const n = Number(whole + decimal.padEnd(2, "0"));
  return Number.isSafeInteger(n) ? (/[-C]/i.test(v) ? -n : n) : NaN;
}
export function classify(description: string, amount: number): ItemType {
  const d = norm(description);
  if (/\b(?:pagamento|pagto|pgto|pag\. fatura|pag fatura|pag recebido)\b/.test(d)) return "payment";
  if (/cash\s?back/.test(d)) return "cashback";
  if (/estorno|devolucao|reembolso|cancelamento/.test(d)) return "refund";
  if (/\b(iof|juros|multa|anuidade|rotativo|encargos|tarifa|mora)\b/.test(d)) return "fee";
  if (/parcel(?:a|amento)? (?:da |de )?fatura/.test(d)) return "finance";
  return amount < 0 || /ajuste/.test(d) ? "adjust" : "purchase";
}
export function emptyItem(): CardItem {
  return {
    date: "",
    description: "",
    amount: 0,
    number: 1,
    count: 1,
    type: "purchase",
    last4: "",
    page: 0,
  };
}
export function parseInvoice(lines: PdfPositionedLine[], layout: Layout): Statement {
  const pick = (a: Anchor, isDate = false) => {
    const pos = lines.findIndex((l) => has(l.rawText, a.label));
    if (pos < 0) return "";
    const matches =
      lines[pos + a.offset]?.rawText.match(isDate ? datePattern : amountPattern) ?? [];
    return matches.at(a.index < 0 ? a.index : a.index - 1) ?? "";
  };
  const h = layout.headers,
    due = dateOf(pick(h.due, true), ""),
    close = dateOf(pick(h.close, true), due);
  const result: Statement = {
    bank: layout.name,
    due,
    close,
    total: parseBR(pick(h.total)),
    minimum: parseBR(pick(h.minimum)),
    previous: parseBR(pick(h.previous) || "0"),
    items: [],
  };
  let inside = !layout.start.trim(),
    last4 = "";
  for (const line of lines) {
    if (line.page < layout.from || (layout.to && line.page > layout.to)) continue;
    const mask = line.rawText.match(/[*•]{3,}\s*(\d{4})/);
    if (mask) last4 = mask[1]!;
    if (!inside) {
      if (has(line.rawText, layout.start)) inside = true;
      continue;
    }
    if (has(line.rawText, layout.end)) break;
    if (any(line.rawText, layout.exclude)) continue;
    const tokens = line.tokens.filter(
      (t) => t.xCenter * 100 >= layout.left && t.xCenter * 100 <= layout.right,
    );
    const text = (line.tokens.length ? tokens.map((t) => t.text).join(" ") : line.rawText).trim();
    const stamp = text.match(datePattern)?.[0];
    if (!stamp || !text.startsWith(stamp)) continue;
    const tail = text.slice(stamp.length).trim();
    const values = layout.valueAt
      ? tokens
          .filter((t) => t.xCenter * 100 >= layout.valueAt)
          .map((t) => t.text)
          .join(" ")
      : tail;
    const value = Array.from(values.matchAll(amountPattern)).at(
      layout.valueIndex < 0 ? layout.valueIndex : layout.valueIndex - 1,
    );
    if (!value) continue;
    // A standalone dash in Inter's beneficiary column is a placeholder.
    let amount =
      parseBR(value[0].replace(/^-\s+R/i, layout.marker === builtins[0]!.marker ? "R" : "- R")) *
      (layout.flip ? -1 : 1);
    let desc = tail
      .slice(0, layout.valueAt ? tail.lastIndexOf(value[0]) : value.index)
      .replace(/^[•*]+\s*\d{4}\s*/, "")
      .trim();
    const parts = desc.match(
      /(?:\(?\bparc(?:ela)?\.?\s*)?(\d{1,3})\s*(?:\/|\bde\b)\s*(\d{1,3})\)?\s*[-–]?\s*$/i,
    );
    if (parts) desc = desc.slice(0, parts.index).replace(/[-–( ]+$/, "");
    if (any(tail, layout.credit)) amount = -Math.abs(amount);
    const type = classify(desc, amount);
    if (["refund", "payment", "cashback"].includes(type)) amount = -Math.abs(amount);
    result.items.push({
      date: dateOf(stamp, close || due),
      description: desc,
      amount,
      type,
      number: Number(parts?.[1] ?? 1),
      count: Number(parts?.[2] ?? 1),
      last4,
      page: line.page,
    });
  }
  if (
    layout.id === "inter" &&
    result.items.length === 1 &&
    result.items[0]!.number === 1 &&
    result.items[0]!.count > 1
  ) {
    const future = parseBR(pick(anchor("Saldo em aberto total")));
    if (future > 0) result.hint = result.total + future;
  }
  return result;
}
export function pastedLines(text: string): PdfPositionedLine[] {
  return text
    .split(/\r?\n/)
    .filter((s) => s.trim())
    .map((rawText) => ({ rawText: rawText.trim(), tokens: [], page: 1, y: 0 }));
}
