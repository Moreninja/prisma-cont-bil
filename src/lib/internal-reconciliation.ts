import { filterReversedPairs, type Line } from "./books";
import type { Control } from "@/integrations/firebase/controls";

export const ACCOUNT_MATCH_KIND = "account_match" as const;
export const INTERNAL_LOCK_KIND = "internal_lock" as const;

export type InternalMatchMode = "manual" | "suggested";

export interface InternalLedgerItem {
  id: string;
  entryId: string;
  accountId: string;
  date: string;
  side: "debit" | "credit";
  amountCents: number;
  description: string;
  memo: string | null;
  counterpartLabel: string;
}

export interface InternalMatchSuggestion {
  debit: InternalLedgerItem;
  credit: InternalLedgerItem;
  amountCents: number;
  daysDiff: number;
}

export interface InternalMatchGroup {
  control: Control;
  id: string;
  accountId: string;
  accountName: string;
  date: string;
  amountCents: number;
  debitIds: string[];
  creditIds: string[];
  mode: InternalMatchMode;
  undone: boolean;
  undoneAt: string | null;
}

export interface InternalMatchValidation {
  ok: boolean;
  error: string | null;
  debitTotalCents: number;
  creditTotalCents: number;
  diffCents: number;
  latestDate: string;
}

export function internalLockId(lineId: string): string {
  return `ilock_${lineId}`;
}

export function parseInternalCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** Parses all `account_match` controls (both active and undone) for a given account (or all accounts). */
export function parseInternalMatchGroups(
  controls: readonly Control[],
  accountId?: string | null | undefined,
): InternalMatchGroup[] {
  const groups: InternalMatchGroup[] = [];
  for (const c of controls) {
    if (c.kind !== ACCOUNT_MATCH_KIND) continue;
    const accId = (c.data["accountId"] ?? "").trim();
    if (accountId && accId !== accountId) continue;
    const debitIds = parseInternalCsvIds(c.data["debits"]);
    const creditIds = parseInternalCsvIds(c.data["credits"]);
    const mode: InternalMatchMode = c.data["mode"] === "suggested" ? "suggested" : "manual";
    const undone = Boolean(c.data["undone"]);
    const undoneAt = (c.data["undoneAt"] ?? "").trim() || null;
    groups.push({
      control: c,
      id: c.id,
      accountId: accId,
      accountName: c.name,
      date: c.date,
      amountCents: c.amount,
      debitIds,
      creditIds,
      mode,
      undone,
      undoneAt,
    });
  }
  groups.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return groups;
}

/** Returns the set of ledger line IDs locked by active (not undone) internal account matches. */
export function collectActiveInternalMatchedLineIds(
  controls: readonly Control[],
  accountId?: string | null | undefined,
): Set<string> {
  const used = new Set<string>();
  for (const g of parseInternalMatchGroups(controls, accountId)) {
    if (g.undone) continue;
    for (const id of g.debitIds) used.add(id);
    for (const id of g.creditIds) used.add(id);
  }
  for (const c of controls) {
    if (c.kind !== INTERNAL_LOCK_KIND) continue;
    const matchId = (c.data["match"] ?? "").trim();
    if (!matchId) continue;
    if (accountId && c.data["accountId"] && c.data["accountId"] !== accountId) continue;
    if (c.id.startsWith("ilock_")) {
      used.add(c.id.slice("ilock_".length));
    }
  }
  return used;
}

/**
 * Filters ledger rows for same-account internal reconciliation strictly within `[periodStart, periodEnd]`.
 *
 * Eligibility rules (approved 4B + 5A):
 * - Same `accountId`
 * - Date strictly within `[periodStart, periodEnd]` (no prior-period items)
 * - Entry `status === "posted"` only (excludes `draft`, `reversed`)
 * - Excludes `origin` in `["reversal", "opening", "closing"]` and reversed pairs via `filterReversedPairs`
 * - Excludes line IDs already matched in an active `account_match`
 * - Deduplicates line IDs
 */
export function buildInternalReconciliationItems(params: {
  accountId: string;
  rows: readonly Line[];
  periodStart: string;
  periodEnd: string;
  usedLineIds: ReadonlySet<string>;
  counterpartsByEntryId?: ReadonlyMap<string, string> | undefined;
}): { debits: InternalLedgerItem[]; credits: InternalLedgerItem[] } {
  const { accountId, rows, periodStart, periodEnd, usedLineIds, counterpartsByEntryId } = params;
  const activeRows = filterReversedPairs(rows);
  const seen = new Set<string>();
  const debits: InternalLedgerItem[] = [];
  const credits: InternalLedgerItem[] = [];

  for (const r of activeRows) {
    if (r.account_id !== accountId) continue;
    if (r.date < periodStart || r.date > periodEnd) continue;
    if (r.entry.status !== "posted") continue;
    if (
      r.entry.origin === "reversal" ||
      r.entry.origin === "opening" ||
      r.entry.origin === "closing"
    ) {
      continue;
    }
    if (usedLineIds.has(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);

    const counterpartLabel = counterpartsByEntryId?.get(r.entry_id) ?? "—";
    if (r.debit > 0 && r.credit === 0) {
      debits.push({
        id: r.id,
        entryId: r.entry_id,
        accountId: r.account_id,
        date: r.date,
        side: "debit",
        amountCents: r.debit,
        description: r.entry.description,
        memo: r.memo,
        counterpartLabel,
      });
    } else if (r.credit > 0 && r.debit === 0) {
      credits.push({
        id: r.id,
        entryId: r.entry_id,
        accountId: r.account_id,
        date: r.date,
        side: "credit",
        amountCents: r.credit,
        description: r.entry.description,
        memo: r.memo,
        counterpartLabel,
      });
    }
  }

  const byDateDesc = (a: InternalLedgerItem, b: InternalLedgerItem) =>
    b.date.localeCompare(a.date) || b.id.localeCompare(a.id);
  debits.sort(byDateDesc);
  credits.sort(byDateDesc);

  return { debits, credits };
}

/**
 * Validates a manual or suggested internal reconciliation selection (1:1 or N:M):
 * - At least 1 debit and 1 credit
 * - All lines belong to the same `accountId`, have valid opposite sides, and no duplicate IDs
 * - None of the lines are already locked in an active internal match
 * - Exact balance: `sum(debits) === sum(credits)` (tolerance R$ 0,00; no partial reconciliation)
 * - Every line date is strictly after `closedUntil` (when a closed period exists)
 */
export function validateInternalReconciliationSelection(params: {
  accountId: string;
  debits: readonly InternalLedgerItem[];
  credits: readonly InternalLedgerItem[];
  usedLineIds: ReadonlySet<string>;
  closedUntil: string;
}): InternalMatchValidation {
  const { accountId, debits, credits, usedLineIds, closedUntil } = params;

  const debitTotalCents = debits.reduce((acc, d) => acc + d.amountCents, 0);
  const creditTotalCents = credits.reduce((acc, c) => acc + c.amountCents, 0);
  const diffCents = debitTotalCents - creditTotalCents;

  const allDates = [...debits.map((d) => d.date), ...credits.map((c) => c.date)].sort();
  const latestDate = allDates.at(-1) ?? "";

  if (debits.length === 0 || credits.length === 0) {
    return {
      ok: false,
      error: "Selecione ao menos um débito e um crédito da mesma conta.",
      debitTotalCents,
      creditTotalCents,
      diffCents,
      latestDate,
    };
  }

  const seenIds = new Set<string>();
  for (const d of debits) {
    if (d.accountId !== accountId || d.side !== "debit" || d.amountCents <= 0) {
      return {
        ok: false,
        error: "Todas as partidas à esquerda devem ser débitos válidos da conta selecionada.",
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
    if (seenIds.has(d.id)) {
      return {
        ok: false,
        error: "Há uma partida duplicada na seleção.",
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
    seenIds.add(d.id);
    if (usedLineIds.has(d.id)) {
      return {
        ok: false,
        error: "Uma das partidas de débito selecionadas já está conciliada.",
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
    if (closedUntil && d.date <= closedUntil) {
      return {
        ok: false,
        error: `A partida de ${d.date} pertence a período fechado (até ${closedUntil}).`,
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
  }

  for (const c of credits) {
    if (c.accountId !== accountId || c.side !== "credit" || c.amountCents <= 0) {
      return {
        ok: false,
        error: "Todas as partidas à direita devem ser créditos válidos da conta selecionada.",
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
    if (seenIds.has(c.id)) {
      return {
        ok: false,
        error: "A mesma partida não pode ser conciliada consigo mesma.",
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
    seenIds.add(c.id);
    if (usedLineIds.has(c.id)) {
      return {
        ok: false,
        error: "Uma das partidas de crédito selecionadas já está conciliada.",
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
    if (closedUntil && c.date <= closedUntil) {
      return {
        ok: false,
        error: `A partida de ${c.date} pertence a período fechado (até ${closedUntil}).`,
        debitTotalCents,
        creditTotalCents,
        diffCents,
        latestDate,
      };
    }
  }

  if (debitTotalCents <= 0 || diffCents !== 0) {
    return {
      ok: false,
      error:
        "A soma dos débitos deve ser exatamente igual à soma dos créditos (diferença R$ 0,00).",
      debitTotalCents,
      creditTotalCents,
      diffCents,
      latestDate,
    };
  }

  return {
    ok: true,
    error: null,
    debitTotalCents,
    creditTotalCents,
    diffCents: 0,
    latestDate,
  };
}

function daysBetweenIso(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 999999;
  return Math.round(Math.abs(ta - tb) / 86_400_000);
}

/**
 * Generates deterministic 1:1 exact-value suggestions (debit === credit, tolerance R$ 0,00)
 * within the same account, preferring closest dates and never reusing any line.
 * When `sameDayOnly` is true, only pairs with identical date (`d.date === c.date`) are suggested.
 * Items in a closed period (`date <= closedUntil`) are skipped so suggestions are always actionable.
 */
export function suggestExactOneToOneInternalMatches(params: {
  debits: readonly InternalLedgerItem[];
  credits: readonly InternalLedgerItem[];
  closedUntil: string;
  sameDayOnly?: boolean | undefined;
}): InternalMatchSuggestion[] {
  const { debits, credits, closedUntil, sameDayOnly = false } = params;

  const openDebits = debits.filter((d) => !closedUntil || d.date > closedUntil);
  const openCredits = credits.filter((c) => !closedUntil || c.date > closedUntil);

  const candidates: InternalMatchSuggestion[] = [];
  for (const d of openDebits) {
    for (const c of openCredits) {
      if (d.amountCents !== c.amountCents) continue;
      if (d.id === c.id) continue;
      if (sameDayOnly && d.date !== c.date) continue;
      candidates.push({
        debit: d,
        credit: c,
        amountCents: d.amountCents,
        daysDiff: sameDayOnly ? 0 : daysBetweenIso(d.date, c.date),
      });
    }
  }

  candidates.sort(
    (a, b) =>
      a.daysDiff - b.daysDiff ||
      a.debit.date.localeCompare(b.debit.date) ||
      a.credit.date.localeCompare(b.credit.date) ||
      a.debit.id.localeCompare(b.debit.id) ||
      a.credit.id.localeCompare(b.credit.id),
  );

  const usedDebits = new Set<string>();
  const usedCredits = new Set<string>();
  const suggestions: InternalMatchSuggestion[] = [];

  for (const cand of candidates) {
    if (usedDebits.has(cand.debit.id) || usedCredits.has(cand.credit.id)) continue;
    usedDebits.add(cand.debit.id);
    usedCredits.add(cand.credit.id);
    suggestions.push(cand);
  }

  return suggestions;
}
