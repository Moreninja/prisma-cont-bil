// Money is handled as decimal text end to end; never as a binary float.
const CURRENCY_SYMBOL: Record<string, string> = { BRL: "R$", USD: "US$", EUR: "€" };

export function formatDecimal(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const text = typeof value === "number" ? value.toFixed(2) : String(value).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return text;
  const sign = match[1] ?? "";
  const int = match[2] ?? "0";
  const frac = `${match[3] ?? ""}00`.slice(0, 2);
  return `${sign}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${frac}`;
}

export function formatMoney(value: string | number | null | undefined, currency = "BRL"): string {
  const formatted = formatDecimal(value);
  if (!formatted) return "";
  const symbol = CURRENCY_SYMBOL[currency] ?? currency;
  return formatted.startsWith("-") ? `-${symbol} ${formatted.slice(1)}` : `${symbol} ${formatted}`;
}

/** Reads what a person types ("1.250,35", "R$ 79,90", "-10") into decimal text ("1250.35"), or null. */
export function parseMoneyInput(input: string): string | null {
  let text = input.replace(/\s|R\$|US\$/g, "");
  if (!text) return null;
  if (text.includes(",")) text = text.replace(/\./g, "").replace(",", ".");
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(text)) text = text.replace(/\./g, "");
  if (!/^-?\d+(\.\d{1,2})?$/.test(text)) return null;
  const [int = "0", frac = ""] = text.split(".");
  return `${int}.${`${frac}00`.slice(0, 2)}`;
}

/** "2026-01-10" or an ISO timestamp -> "10/01/2026". */
export function formatDate(value: string | null | undefined): string {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}

export function onlyDigits(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "");
}

export function normalizeText(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface DbError {
  code?: string;
  message?: string;
}

/** Turns a database refusal into a sentence the user can act on. */
export function friendlyError(
  error: unknown,
  fallback = "Não foi possível concluir a operação.",
): string {
  const e = (error ?? {}) as DbError;
  if (e.code === "23503")
    return "Este registro está em uso por outros cadastros ou lançamentos e não pode ser excluído. Inative-o.";
  if (e.code === "23505") return "Já existe um registro com esse código ou nome.";
  if (e.code === "42501") return "Você não tem permissão para esta operação.";
  return e.message && e.message.length < 240 ? e.message : fallback;
}
