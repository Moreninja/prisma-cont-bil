import type { JournalEntryLineRecord } from "@/integrations/firebase/accounting-db";
import { filterReversedPairs, type Line } from "./books";
import { formatDate } from "./format";

export interface AutoReconcileCandidate {
  id: string;
  date: string;
  /** Signed integer cents (+ inflow / debit on bank asset, - outflow / credit on bank asset) */
  valueCents: number;
  name: string;
  /** Optional linked financial transaction date/competence checks for closed-period safety */
  linkedClosedReason?: string | null;
}

export type AutoReconcilePendingReason = "ambiguous_duplicate" | "closed_period" | "no_match";

export interface AutoReconcilePair {
  statement: AutoReconcileCandidate;
  ledger: AutoReconcileCandidate;
  date: string;
  valueCents: number;
}

export interface AutoReconcilePendingItem {
  side: "statement" | "ledger";
  item: AutoReconcileCandidate;
  reason: AutoReconcilePendingReason;
  reasonLabel: string;
}

export interface AutoReconciliationPlan {
  pairs: AutoReconcilePair[];
  pendingStatements: AutoReconcilePendingItem[];
  pendingLedger: AutoReconcilePendingItem[];
  totalMatchedCents: number;
  totalMatchedAbsCents: number;
  countsByReason: {
    ambiguousStatements: number;
    ambiguousLedger: number;
    closedStatements: number;
    closedLedger: number;
    unmatchedStatements: number;
    unmatchedLedger: number;
  };
}

export const PENDING_REASON_LABELS: Record<AutoReconcilePendingReason, string> = {
  ambiguous_duplicate: "Valor repetido na mesma data — requer decisão manual",
  closed_period: "Período encerrado — reabra o período para conciliar",
  no_match: "Sem correspondência exata de data, valor e sinal",
};

/**
 * Filters bank-account ledger lines eligible for bank reconciliation (auto and manual):
 * - Must belong to `bankLedgerAccountId` and not be already matched (`usedIds`)
 * - Must belong to an active `status === "posted"` entry (never `reversed` or `draft`)
 * - Must not be `opening`, `closing`, or `reversal` (and removes any reversed/reversal pair)
 * - When full entry lines are known (`allLinesByEntryId`), requires at least one real
 *   counterpart line on a different account (`account_id !== bankLedgerAccountId`), preventing
 *   self-referencing entries from matching statement items without an external counterpart.
 */
export function filterEligibleLedgerLinesForReconciliation(params: {
  bankLedgerAccountId: string | null | undefined;
  periodRows: readonly Line[];
  usedIds: ReadonlySet<string>;
  allLinesByEntryId?: ReadonlyMap<string, readonly JournalEntryLineRecord[]> | undefined;
}): Line[] {
  const { bankLedgerAccountId, periodRows, usedIds, allLinesByEntryId } = params;
  if (!bankLedgerAccountId) return [];

  const bankRows = periodRows.filter((l) => l.account_id === bankLedgerAccountId);
  const withoutReversedPairs = filterReversedPairs(bankRows);

  const seenLineIds = new Set<string>();
  return withoutReversedPairs.filter((l) => {
    if (seenLineIds.has(l.id)) return false;
    seenLineIds.add(l.id);
    if (usedIds.has(l.id)) return false;
    if (l.entry.status !== "posted") return false;
    if (
      l.entry.origin === "opening" ||
      l.entry.origin === "closing" ||
      l.entry.origin === "reversal"
    ) {
      return false;
    }
    if (allLinesByEntryId) {
      const entryLines = allLinesByEntryId.get(l.entry_id);
      if (entryLines && entryLines.length >= 2) {
        const hasExternalCounterpart = entryLines.some(
          (other) => other.account_id !== bankLedgerAccountId,
        );
        if (!hasExternalCounterpart) return false;
      }
    }
    return true;
  });
}

function matchKey(date: string, valueCents: number): string {
  return `${date}|${valueCents}`;
}

/**
 * Pure strict 1-to-1 automatic bank reconciliation matcher.
 * - Matches unreconciled bank statement transactions against unreconciled bank ledger lines
 *   by EXACT date and EXACT signed value (integer cents).
 * - Matches ONLY when there is strictly 1 candidate on the statement side AND 1 candidate on
 *   the ledger side for that `(date, valueCents)` key.
 * - Deduplicates repeated candidate IDs defensively so no line can ever be matched twice.
 * - Repeated values on the same date (on either side!) remain pending for manual decision so
 *   transactions are never paired incorrectly.
 * - Items in closed periods (`date <= closedUntil` or linked financial transaction in closed period)
 *   are never matched and receive a clear `closed_period` reason.
 */
export function evaluateAutoReconciliation(params: {
  statements: readonly AutoReconcileCandidate[];
  ledgerLines: readonly AutoReconcileCandidate[];
  closedUntil: string;
}): AutoReconciliationPlan {
  const { statements, ledgerLines, closedUntil } = params;

  const isClosed = (item: AutoReconcileCandidate): boolean =>
    Boolean((closedUntil && item.date <= closedUntil) || item.linkedClosedReason);

  const closedLabel = (item: AutoReconcileCandidate): string => {
    if (item.linkedClosedReason) return item.linkedClosedReason;
    return closedUntil
      ? `Período encerrado até ${formatDate(closedUntil)}`
      : PENDING_REASON_LABELS.closed_period;
  };

  // Group ALL unique items by (date, signed valueCents) first so even a closed item sharing the same
  // date+value prevents mis-pairing an open duplicate on the same day.
  const stmtByKey = new Map<string, AutoReconcileCandidate[]>();
  const ledByKey = new Map<string, AutoReconcileCandidate[]>();
  const seenStmtIds = new Set<string>();
  const seenLedIds = new Set<string>();

  for (const s of statements) {
    if (!s.id || seenStmtIds.has(s.id)) continue;
    seenStmtIds.add(s.id);
    const k = matchKey(s.date, s.valueCents);
    const list = stmtByKey.get(k) ?? [];
    list.push(s);
    stmtByKey.set(k, list);
  }
  for (const l of ledgerLines) {
    if (!l.id || seenLedIds.has(l.id)) continue;
    seenLedIds.add(l.id);
    const k = matchKey(l.date, l.valueCents);
    const list = ledByKey.get(k) ?? [];
    list.push(l);
    ledByKey.set(k, list);
  }

  const allKeys = new Set<string>([...stmtByKey.keys(), ...ledByKey.keys()]);
  const pairs: AutoReconcilePair[] = [];
  const pendingStatements: AutoReconcilePendingItem[] = [];
  const pendingLedger: AutoReconcilePendingItem[] = [];

  for (const key of allKeys) {
    const stmts = stmtByKey.get(key) ?? [];
    const leds = ledByKey.get(key) ?? [];

    // Strict 1-to-1 exact match
    if (stmts.length === 1 && leds.length === 1) {
      const s = stmts[0]!;
      const l = leds[0]!;
      if (isClosed(s) || isClosed(l)) {
        const reasonText = isClosed(s) ? closedLabel(s) : closedLabel(l);
        pendingStatements.push({
          side: "statement",
          item: s,
          reason: "closed_period",
          reasonLabel: reasonText,
        });
        pendingLedger.push({
          side: "ledger",
          item: l,
          reason: "closed_period",
          reasonLabel: reasonText,
        });
      } else {
        pairs.push({
          statement: s,
          ledger: l,
          date: s.date,
          valueCents: s.valueCents,
        });
      }
      continue;
    }

    // Ambiguous: both sides have at least 1 candidate, and at least one side has > 1 candidate
    if (stmts.length > 0 && leds.length > 0) {
      const detail = `Valor repetido na mesma data (${stmts.length} no extrato × ${leds.length} no razão) — requer decisão manual`;
      for (const s of stmts) {
        pendingStatements.push({
          side: "statement",
          item: s,
          reason: isClosed(s) ? "closed_period" : "ambiguous_duplicate",
          reasonLabel: isClosed(s) ? closedLabel(s) : detail,
        });
      }
      for (const l of leds) {
        pendingLedger.push({
          side: "ledger",
          item: l,
          reason: isClosed(l) ? "closed_period" : "ambiguous_duplicate",
          reasonLabel: isClosed(l) ? closedLabel(l) : detail,
        });
      }
      continue;
    }

    // Unmatched on statement side
    for (const s of stmts) {
      pendingStatements.push({
        side: "statement",
        item: s,
        reason: isClosed(s) ? "closed_period" : "no_match",
        reasonLabel: isClosed(s) ? closedLabel(s) : PENDING_REASON_LABELS.no_match,
      });
    }

    // Unmatched on ledger side
    for (const l of leds) {
      pendingLedger.push({
        side: "ledger",
        item: l,
        reason: isClosed(l) ? "closed_period" : "no_match",
        reasonLabel: isClosed(l) ? closedLabel(l) : PENDING_REASON_LABELS.no_match,
      });
    }
  }

  pairs.sort(
    (a, b) => a.date.localeCompare(b.date) || a.statement.id.localeCompare(b.statement.id),
  );
  pendingStatements.sort(
    (a, b) => a.item.date.localeCompare(b.item.date) || a.item.id.localeCompare(b.item.id),
  );
  pendingLedger.sort(
    (a, b) => a.item.date.localeCompare(b.item.date) || a.item.id.localeCompare(b.item.id),
  );

  const totalMatchedCents = pairs.reduce((acc, p) => acc + p.valueCents, 0);
  const totalMatchedAbsCents = pairs.reduce((acc, p) => acc + Math.abs(p.valueCents), 0);

  return {
    pairs,
    pendingStatements,
    pendingLedger,
    totalMatchedCents,
    totalMatchedAbsCents,
    countsByReason: {
      ambiguousStatements: pendingStatements.filter((p) => p.reason === "ambiguous_duplicate")
        .length,
      ambiguousLedger: pendingLedger.filter((p) => p.reason === "ambiguous_duplicate").length,
      closedStatements: pendingStatements.filter((p) => p.reason === "closed_period").length,
      closedLedger: pendingLedger.filter((p) => p.reason === "closed_period").length,
      unmatchedStatements: pendingStatements.filter((p) => p.reason === "no_match").length,
      unmatchedLedger: pendingLedger.filter((p) => p.reason === "no_match").length,
    },
  };
}
