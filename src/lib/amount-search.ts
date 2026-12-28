import { normalizeText } from "./format";

export type AmountSignFilter = "any" | "positive" | "negative";
export type AmountSideFilter = "any" | "debit" | "credit";

export interface ParsedAmountQuery {
  /** Absolute monetary value in integer cents (always >= 0). */
  cents: number;
  /** Explicit sign filter when user typed + or - (otherwise "any"). */
  sign: AmountSignFilter;
  /** Explicit accounting side when user typed trailing D or C (otherwise "any"). */
  side: AmountSideFilter;
  /** True when query included +, -, R$, US$, € or trailing D/C (strict monetary mode). */
  strictMonetary: boolean;
}

export interface AmountSearchCandidates {
  /** Non-monetary searchable text (descriptions, accounts, codes, categories, references, dates). */
  text: string;
  /** Signed amounts in integer cents (e.g. bank statement -400000 / +400000, net balances). */
  signedCents?: readonly (number | null | undefined)[] | undefined;
  /** Unsigned/absolute amounts in integer cents (e.g. entry totals). */
  unsignedCents?: readonly (number | null | undefined)[] | undefined;
  /** Debit amounts in integer cents (>= 0). */
  debitCents?: readonly (number | null | undefined)[] | undefined;
  /** Credit amounts in integer cents (>= 0). */
  creditCents?: readonly (number | null | undefined)[] | undefined;
}

const MAX_INTEGER_DIGITS = 12;

/**
 * Parses a user search query into an exact monetary value in integer cents, or `null` if the
 * input is not a monetary value (e.g. plain text, dates like "02/01/2026", account codes like "1.1.01").
 *
 * Supported formats:
 * - "4000", "4.000", "4.000,00", "4000,00", "4000.00", "4,000.00"
 * - "4.000,5", "4000,5", "4000.5", "0,50", "0.50"
 * - "R$ 4.000,00", "R$4000", "-R$ 4.000,00", "R$ -4.000,00", "+4.000,00", "-4000"
 * - "4.000,00 D", "4000 C"
 */
export function parseAmountSearchQuery(raw: string | null | undefined): ParsedAmountQuery | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  let rest = trimmed.replace(/\u2212/g, "-");
  let sign: AmountSignFilter = "any";
  let side: AmountSideFilter = "any";
  let hasCurrency = false;

  // Optional trailing D / C side indicator (only when separated from a preceding digit)
  const sideMatch = /^(.*\d)\s+([dDcC])$/.exec(rest);
  if (sideMatch) {
    rest = sideMatch[1]!.trim();
    side = sideMatch[2]!.toUpperCase() === "D" ? "debit" : "credit";
  }

  // Optional leading sign, currency symbol, and/or sign after currency symbol
  const leadSign1 = /^([+-])\s*(.*)$/.exec(rest);
  if (leadSign1) {
    sign = leadSign1[1] === "-" ? "negative" : "positive";
    rest = leadSign1[2]!.trim();
  }

  const currMatch = /^(?:R\$|US\$|€)\s*(.*)$/i.exec(rest);
  if (currMatch) {
    hasCurrency = true;
    rest = currMatch[1]!.trim();
  }

  if (sign === "any") {
    const leadSign2 = /^([+-])\s*(.*)$/.exec(rest);
    if (leadSign2) {
      sign = leadSign2[1] === "-" ? "negative" : "positive";
      rest = leadSign2[2]!.trim();
    }
  }

  if (!rest) return null;

  let intStr: string | null = null;
  let fracStr = "00";

  if (/^\d{1,3}(?:,\d{3})+\.\d{1,2}$/.test(rest)) {
    // US format with thousands separator and decimal point: "4,000.00"
    const [i = "0", f = "00"] = rest.split(".");
    intStr = i.replace(/,/g, "");
    fracStr = f.padEnd(2, "0");
  } else if (/^(?:\d{1,3}(?:\.\d{3})+|\d+),\d{1,2}$/.test(rest)) {
    // Brazilian format with comma decimal: "4.000,00", "4000,00", "4.000,5"
    const [i = "0", f = "00"] = rest.split(",");
    intStr = i.replace(/\./g, "");
    fracStr = f.padEnd(2, "0");
  } else if (/^\d+\.\d{1,2}$/.test(rest)) {
    // Plain dot decimal: "4000.00", "4000.5", "0.50"
    const [i = "0", f = "00"] = rest.split(".");
    intStr = i;
    fracStr = f.padEnd(2, "0");
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(rest)) {
    // Brazilian thousands grouping without decimals: "4.000", "1.250.000"
    intStr = rest.replace(/\./g, "");
    fracStr = "00";
  } else if (/^\d+$/.test(rest)) {
    // Plain integer amount: "4000", "50", "0"
    intStr = rest;
    fracStr = "00";
  } else {
    return null;
  }

  if (!intStr || intStr.length > MAX_INTEGER_DIGITS) return null;

  const valueCents = Number(intStr) * 100 + Number(fracStr);
  if (!Number.isSafeInteger(valueCents) || valueCents < 0) return null;

  return {
    cents: valueCents,
    sign,
    side,
    strictMonetary: sign !== "any" || side !== "any" || hasCurrency,
  };
}

function isFiniteInt(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Checks whether a parsed exact monetary query matches any of the candidate cent values.
 * Matching is strictly exact in integer cents (zero partial/substring matching on numbers).
 */
export function matchesParsedAmount(
  parsed: ParsedAmountQuery,
  candidates: Omit<AmountSearchCandidates, "text">,
): boolean {
  const target = parsed.cents;
  const signed = candidates.signedCents ?? [];
  const unsigned = candidates.unsignedCents ?? [];
  const debits = candidates.debitCents ?? [];
  const credits = candidates.creditCents ?? [];

  if (parsed.side === "debit") {
    for (const d of debits) {
      if (isFiniteInt(d) && Math.round(d) === target && target > 0) return true;
      if (isFiniteInt(d) && target === 0 && Math.round(d) === 0) return true;
    }
    for (const s of signed) {
      if (isFiniteInt(s) && Math.round(s) === target) return true;
    }
    return false;
  }

  if (parsed.side === "credit") {
    for (const c of credits) {
      if (isFiniteInt(c) && Math.round(c) === target && target > 0) return true;
      if (isFiniteInt(c) && target === 0 && Math.round(c) === 0) return true;
    }
    for (const s of signed) {
      if (isFiniteInt(s) && Math.round(s) === -target) return true;
    }
    return false;
  }

  if (parsed.sign === "positive") {
    for (const s of signed) {
      if (isFiniteInt(s) && Math.round(s) === target && Math.round(s) >= 0) return true;
    }
    for (const d of debits) {
      if (isFiniteInt(d) && Math.round(d) === target && Math.round(d) > 0) return true;
    }
    return false;
  }

  if (parsed.sign === "negative") {
    for (const s of signed) {
      if (isFiniteInt(s) && Math.round(s) === -target && Math.round(s) <= 0) return true;
    }
    for (const c of credits) {
      if (isFiniteInt(c) && Math.round(c) === target && Math.round(c) > 0) return true;
    }
    return false;
  }

  // sign === "any" && side === "any": exact match on magnitude across all provided values
  for (const s of signed) {
    if (isFiniteInt(s) && Math.abs(Math.round(s)) === target) return true;
  }
  for (const u of unsigned) {
    if (isFiniteInt(u) && Math.abs(Math.round(u)) === target) return true;
  }
  for (const d of debits) {
    if (
      isFiniteInt(d) &&
      Math.abs(Math.round(d)) === target &&
      (target > 0 || Math.round(d) === 0)
    ) {
      return true;
    }
  }
  for (const c of credits) {
    if (
      isFiniteInt(c) &&
      Math.abs(Math.round(c)) === target &&
      (target > 0 || Math.round(c) === 0)
    ) {
      return true;
    }
  }
  return false;
}

export interface CompiledSearchQuery {
  raw: string;
  normalizedText: string;
  amount: ParsedAmountQuery | null;
}

/** Pre-compiles a search string once outside `.filter(...)` loops for fast rendering. */
export function compileSearchQuery(raw: string | null | undefined): CompiledSearchQuery {
  const clean = (raw ?? "").trim();
  return {
    raw: clean,
    normalizedText: normalizeText(clean),
    amount: parseAmountSearchQuery(clean),
  };
}

/**
 * Evaluates a search query against both monetary amounts (exact in cents) and non-monetary text.
 *
 * Rules:
 * - Empty query -> always matches (`true`).
 * - Exact monetary query -> matches if any candidate amount equals the parsed cents value.
 * - If the query has explicit sign/currency/side (e.g. "-4.000,00", "R$ 4000", "4000 C"), it is
 *   evaluated strictly as a monetary query so it never falls back to loose text matching.
 * - Otherwise (e.g. "4000", "1.100", "2026", or plain text), also checks `normalizeText(text)`
 *   so searching invoice numbers, years, or account codes continues to work seamlessly.
 */
export function matchesSearchQuery(
  compiled: CompiledSearchQuery,
  candidates: AmountSearchCandidates,
): boolean {
  if (!compiled.raw) return true;

  if (compiled.amount) {
    if (matchesParsedAmount(compiled.amount, candidates)) return true;
    if (compiled.amount.strictMonetary) return false;
  }

  if (!compiled.normalizedText) return false;
  return normalizeText(candidates.text).includes(compiled.normalizedText);
}
