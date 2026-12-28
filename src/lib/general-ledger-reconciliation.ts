import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import { compareCodes } from "@/lib/accounts";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { filterReversedPairs, isValidIsoDate, ledger as buildLedger, sum } from "@/lib/books";
import { formatDate, formatDecimal } from "@/lib/format";
import {
  ACCOUNT_MATCH_KIND,
  INTERNAL_LOCK_KIND,
  parseInternalMatchGroups,
  suggestExactOneToOneInternalMatches,
  type InternalLedgerItem,
  type InternalMatchSuggestion,
} from "@/lib/internal-reconciliation";

export interface GeneralReconciliationSelection {
  start: string;
  end: string;
  accountId: string;
}

export interface GeneralReconciliationValidation {
  valid: boolean;
  error: string | null;
}

export type GeneralReconciliationLineStatus = "internal" | "bank" | "pending" | "readonly";
export type GeneralReconciliationStatusFilter = "all" | "reconciled" | "pending";

export interface GeneralReconciliationRow {
  lineId: string;
  entryId: string;
  accountId: string;
  date: string;
  history: string;
  memo: string | null;
  counterpartDescription: string;
  debitCents: number;
  creditCents: number;
  side: "D" | "C";
  amountCents: number;
  /** True full-period cumulative debit-minus-credit integer cents after this movement (positive = D, negative = C, 0 = 0,00). */
  runningBalanceCents: number;
  reconciliationStatus: GeneralReconciliationLineStatus;
  internalMatchGroupId: string | null;
  bankMatchControlId: string | null;
  entryOrigin: JournalEntryRecord["origin"];
  entryStatus: JournalEntryRecord["status"];
  isClosedPeriod: boolean;
  /** True only for open-period pending posted regular items eligible for same-account D×C matching (excludes bank-reconciled 4A and opening/closing 3A). */
  canSelectForInternalMatch: boolean;
  createdAt: string;
  lineNo: number;
}

export interface GeneralReconciliationCutCounts {
  all: number;
  reconciled: number;
  pending: number;
}

export interface GeneralReconciliationCut {
  account: AccountRecord;
  /** Signed integer cents (debit - credit) prior to period start (including opening entries dated === start). */
  openingCents: number;
  /** Total integer cents of debits in the full period (before visual filter). */
  periodDebitCents: number;
  /** Total integer cents of credits in the full period (before visual filter). */
  periodCreditCents: number;
  /** Signed integer cents: openingCents + periodDebitCents - periodCreditCents. */
  closingCents: number;
  rows: GeneralReconciliationRow[];
  counts: GeneralReconciliationCutCounts;
}

export interface BuiltGeneralReconciliationView {
  selectedAccount: AccountRecord | null;
  isSynthetic: boolean;
  cuts: GeneralReconciliationCut[];
  totalDescendantAnalytics: number;
  /** Count of descendant analytic accounts with openingCents === 0 AND zero movements in the period (1A). */
  emptyAnalyticCount: number;
  totals: GeneralReconciliationCutCounts;
}

/**
 * Formats a signed balance in integer cents (debit - credit) with explicit D/C indicator:
 * - > 0 -> "1.250,00 D"
 * - < 0 -> "320,00 C"
 * - === 0 -> "0,00"
 */
export function formatDcCents(valueCents: number): string {
  if (!valueCents) return "0,00";
  return `${formatDecimal(Math.abs(valueCents) / 100)} ${valueCents > 0 ? "D" : "C"}`;
}

/**
 * Formats a single movement amount with explicit D or C marker.
 * Example: (400000, "D") -> "4.000,00 D", (400000, "C") -> "4.000,00 C".
 */
export function formatMovementDcCents(amountCents: number, side: "D" | "C"): string {
  return `${formatDecimal(Math.abs(amountCents) / 100)} ${side}`;
}

/**
 * Resolves all analytic descendant accounts for a given account ID (sorted by code).
 * If the account itself is analytic, returns [account].
 * If synthetic, returns all analytic descendants via `parent_id` (with code-prefix fallback).
 */
export function resolveDescendantAnalyticAccounts(
  accountId: string,
  accounts: readonly AccountRecord[],
): AccountRecord[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const target = byId.get(accountId);
  if (!target) return [];
  if (target.account_type === "analytic") return [target];

  const descendants = new Map<string, AccountRecord>();
  const prefix = `${target.code}.`;

  for (const acc of accounts) {
    if (acc.account_type !== "analytic") continue;

    let cursor = acc.parent_id;
    const visited = new Set<string>([acc.id]);
    let matchedByParent = false;
    while (cursor && !visited.has(cursor)) {
      if (cursor === target.id) {
        matchedByParent = true;
        break;
      }
      visited.add(cursor);
      cursor = byId.get(cursor)?.parent_id ?? null;
    }

    if (matchedByParent || acc.code.startsWith(prefix)) {
      descendants.set(acc.id, acc);
    }
  }

  return [...descendants.values()].sort((a, b) => compareCodes(a.code, b.code));
}

export function validateGeneralReconciliationSelection(
  selection: GeneralReconciliationSelection,
  accounts: readonly AccountRecord[],
): GeneralReconciliationValidation {
  if (!selection.start || !isValidIsoDate(selection.start)) {
    return { valid: false, error: "Informe uma data inicial válida." };
  }
  if (!selection.end || !isValidIsoDate(selection.end)) {
    return { valid: false, error: "Informe uma data final válida." };
  }
  if (selection.end < selection.start) {
    return {
      valid: false,
      error: "A data final não pode ser anterior à data inicial.",
    };
  }
  if (!selection.accountId) {
    return { valid: false, error: "Selecione uma conta contábil (sintética ou analítica)." };
  }
  const account = accounts.find((a) => a.id === selection.accountId);
  if (!account) {
    return { valid: false, error: "A conta selecionada não foi encontrada no plano de contas." };
  }
  if (account.account_type === "synthetic") {
    const children = resolveDescendantAnalyticAccounts(account.id, accounts);
    if (children.length === 0) {
      return {
        valid: false,
        error: "A conta sintética selecionada não possui contas analíticas vinculadas.",
      };
    }
  }
  return { valid: true, error: null };
}

function parseCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Collects active reconciliation maps by `lineId` from operational controls:
 * - Internal D×C reconciliation (`account_match` / `internal_lock`)
 * - Bank reconciliation (`match` / `lock`)
 *
 * Also consumed by `src/lib/journal-batch-edit.ts`.
 */
export function buildLineReconciliationStatusMaps(controls: readonly Control[]): {
  internalMatchByLineId: Map<string, string>;
  bankMatchByLineId: Map<string, string>;
} {
  const internalMatchByLineId = new Map<string, string>();
  const bankMatchByLineId = new Map<string, string>();

  for (const group of parseInternalMatchGroups(controls)) {
    if (group.undone) continue;
    for (const lid of group.debitIds) internalMatchByLineId.set(lid, group.id);
    for (const lid of group.creditIds) internalMatchByLineId.set(lid, group.id);
  }

  for (const ctrl of controls) {
    if (ctrl.kind === INTERNAL_LOCK_KIND) {
      const matchId = (ctrl.data["match"] ?? "").trim();
      const lineId = (ctrl.data["lineId"] ?? "").trim() || ctrl.id.replace(/^ilock_/, "");
      if (matchId && lineId && !internalMatchByLineId.has(lineId)) {
        internalMatchByLineId.set(lineId, matchId);
      }
      continue;
    }
    if (ctrl.kind === ACCOUNT_MATCH_KIND) continue;

    if (ctrl.kind === "match" && ctrl.data["undone"] !== "1") {
      for (const lid of parseCsvIds(ctrl.data["ledger"])) {
        bankMatchByLineId.set(lid, ctrl.id);
      }
    } else if (ctrl.kind === "lock") {
      const matchId = (ctrl.data["match"] ?? "").trim();
      if (matchId && ctrl.id.startsWith("lock_")) {
        const lid = ctrl.id.slice("lock_".length);
        if (lid && !bankMatchByLineId.has(lid)) {
          bankMatchByLineId.set(lid, matchId);
        }
      }
    }
  }

  return { internalMatchByLineId, bankMatchByLineId };
}

/**
 * Formats Descrição C/P: counterpart account(s) of a journal entry from the perspective of `accountId`.
 */
function buildCounterpartDescriptionForLine(params: {
  accountId: string;
  entryLines: readonly JournalEntryLineRecord[];
  accountById: ReadonlyMap<string, AccountRecord>;
}): string {
  const { accountId, entryLines, accountById } = params;
  const seen = new Set<string>();
  const labels: string[] = [];

  for (const line of entryLines) {
    if (line.account_id === accountId) continue;
    if (seen.has(line.account_id)) continue;
    seen.add(line.account_id);
    const acc = accountById.get(line.account_id);
    labels.push(acc ? `${acc.code} · ${acc.description}` : line.account_id);
  }

  if (labels.length === 0) {
    const selfAcc = accountById.get(accountId);
    return selfAcc ? `${selfAcc.code} · ${selfAcc.description} (mesma conta)` : "—";
  }
  if (labels.length <= 2) return labels.join(" / ");
  return `${labels.slice(0, 2).join(" / ")} (+${labels.length - 2})`;
}

/**
 * Builds ledger-style reconciliation cuts per analytic account for Conciliação Geral:
 * - Integer-cent `openingCents`, `periodDebitCents`, `periodCreditCents`, `closingCents`
 *   and per-row `runningBalanceCents` (`openingCents + Débitos - Créditos = closingCents`).
 * - Single chronological ascending list per analytic cut: `date ASC -> createdAt ASC -> entryId ASC -> lineNo ASC`.
 * - 1A (synthetic selection): includes analytic children with >= 1 period movement OR `openingCents !== 0`;
 *   totally zeroed children (`openingCents === 0 && rows.length === 0`) are excluded and counted in `emptyAnalyticCount`.
 * - 3A (exact Balancete/Razão closing): `opening` on `start` belongs solely to `SALDO ANTERIOR`;
 *   `opening` after `start` and `closing` inside `[start, end]` are included as read-only rows (no checkbox)
 *   so totals and running balances close centavo-for-centavo with Balancete/Razão.
 * - Matched cancelled pairs inside `[start, end]` are removed cleanly via `filterReversedPairs`.
 * - Bank-reconciled items are flagged `"bank"` and read-only (`canSelectForInternalMatch: false`).
 */
export function buildGeneralReconciliationCuts(params: {
  selectedAccountId: string;
  accounts: readonly AccountRecord[];
  periodEntries: readonly JournalEntryRecord[];
  periodLines: readonly JournalEntryLineRecord[];
  openingCentsByAccountId?: Readonly<Record<string, number>> | undefined;
  controls: readonly Control[];
  start: string;
  end: string;
  closedUntil: string;
}): BuiltGeneralReconciliationView {
  const {
    selectedAccountId,
    accounts,
    periodEntries,
    periodLines,
    openingCentsByAccountId = {},
    controls,
    start,
    end,
    closedUntil,
  } = params;

  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const selectedAccount = accountById.get(selectedAccountId) ?? null;
  if (!selectedAccount) {
    return {
      selectedAccount: null,
      isSynthetic: false,
      cuts: [],
      totalDescendantAnalytics: 0,
      emptyAnalyticCount: 0,
      totals: { all: 0, reconciled: 0, pending: 0 },
    };
  }

  const isSynthetic = selectedAccount.account_type === "synthetic";
  const analytics = resolveDescendantAnalyticAccounts(selectedAccount.id, accounts);
  const analyticIdSet = new Set(analytics.map((a) => a.id));

  const { internalMatchByLineId, bankMatchByLineId } = buildLineReconciliationStatusMaps(controls);

  const rawLinesByEntryId = new Map<string, JournalEntryLineRecord[]>();
  for (const line of periodLines) {
    const list = rawLinesByEntryId.get(line.entry_id) ?? [];
    list.push(line);
    rawLinesByEntryId.set(line.entry_id, list);
  }

  const builtLedger = buildLedger([...periodEntries], [...periodLines]);
  const activeRows = filterReversedPairs(builtLedger.rows);

  const linesByAccountId = new Map<string, typeof activeRows>();
  const seenLineIds = new Set<string>();

  for (const row of activeRows) {
    if (!analyticIdSet.has(row.account_id)) continue;
    if (row.date < start || row.date > end) continue;
    // 3A: opening entry on period start date belongs exclusively to SALDO ANTERIOR
    if (row.entry.origin === "opening" && row.date === start) continue;
    if (row.debit <= 0 && row.credit <= 0) continue;
    if (seenLineIds.has(row.id)) continue;
    seenLineIds.add(row.id);

    const list = linesByAccountId.get(row.account_id) ?? [];
    list.push(row);
    linesByAccountId.set(row.account_id, list);
  }

  const allCuts: GeneralReconciliationCut[] = analytics.map((acc) => {
    const openingCents = openingCentsByAccountId[acc.id] ?? 0;

    // Deterministic ascending chronological order: date -> created_at -> entry_id -> line_no
    const accountLines = [...(linesByAccountId.get(acc.id) ?? [])].sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.entry.created_at ?? "").localeCompare(b.entry.created_at ?? "") ||
        a.entry_id.localeCompare(b.entry_id) ||
        a.line_no - b.line_no,
    );

    let running = openingCents;
    let reconciledCount = 0;
    let pendingCount = 0;

    const rows: GeneralReconciliationRow[] = accountLines.map((line) => {
      running += line.debit - line.credit;
      const side: "D" | "C" = line.debit > 0 ? "D" : "C";
      const amountCents = line.debit > 0 ? line.debit : line.credit;
      const internalMatchGroupId = internalMatchByLineId.get(line.id) ?? null;
      const bankMatchControlId = bankMatchByLineId.get(line.id) ?? null;

      // 3A: opening (> start), closing, or non-posted / unpaired reversal rows are strictly read-only
      const isSpecialReadOnly =
        line.entry.status !== "posted" ||
        line.entry.origin === "opening" ||
        line.entry.origin === "closing" ||
        line.entry.origin === "reversal";

      const reconciliationStatus: GeneralReconciliationLineStatus = internalMatchGroupId
        ? "internal"
        : bankMatchControlId
          ? "bank"
          : isSpecialReadOnly
            ? "readonly"
            : "pending";

      if (reconciliationStatus === "internal" || reconciliationStatus === "bank") {
        reconciledCount += 1;
      } else if (reconciliationStatus === "pending") {
        pendingCount += 1;
      }

      const isClosedPeriod = Boolean(closedUntil && line.date <= closedUntil);
      const canSelectForInternalMatch = reconciliationStatus === "pending" && !isClosedPeriod;

      const entryDesc = (line.entry.description ?? "").trim();
      const rawMemo = (line.memo ?? "").trim();
      const distinctMemo =
        rawMemo && rawMemo.toLowerCase() !== entryDesc.toLowerCase() ? rawMemo : null;

      return {
        lineId: line.id,
        entryId: line.entry_id,
        accountId: acc.id,
        date: line.date,
        history: entryDesc || "(Sem histórico)",
        memo: distinctMemo,
        counterpartDescription: buildCounterpartDescriptionForLine({
          accountId: acc.id,
          entryLines: rawLinesByEntryId.get(line.entry_id) ?? [],
          accountById,
        }),
        debitCents: line.debit,
        creditCents: line.credit,
        side,
        amountCents,
        runningBalanceCents: running,
        reconciliationStatus,
        internalMatchGroupId,
        bankMatchControlId,
        entryOrigin: line.entry.origin,
        entryStatus: line.entry.status,
        isClosedPeriod,
        canSelectForInternalMatch,
        createdAt: line.entry.created_at ?? "",
        lineNo: line.line_no,
      };
    });

    const periodDebitCents = sum(rows, (r) => r.debitCents);
    const periodCreditCents = sum(rows, (r) => r.creditCents);
    const closingCents = openingCents + periodDebitCents - periodCreditCents;

    return {
      account: acc,
      openingCents,
      periodDebitCents,
      periodCreditCents,
      closingCents,
      rows,
      counts: {
        all: rows.length,
        reconciled: reconciledCount,
        pending: pendingCount,
      },
    };
  });

  // 1A — For synthetic accounts, include analytic children with >= 1 period movement OR openingCents !== 0
  const visibleCuts = isSynthetic
    ? allCuts.filter((cut) => cut.rows.length > 0 || cut.openingCents !== 0)
    : allCuts;
  const emptyAnalyticCount = isSynthetic ? allCuts.length - visibleCuts.length : 0;

  const totals = visibleCuts.reduce<GeneralReconciliationCutCounts>(
    (acc, cut) => ({
      all: acc.all + cut.counts.all,
      reconciled: acc.reconciled + cut.counts.reconciled,
      pending: acc.pending + cut.counts.pending,
    }),
    { all: 0, reconciled: 0, pending: 0 },
  );

  return {
    selectedAccount,
    isSynthetic,
    cuts: visibleCuts,
    totalDescendantAnalytics: analytics.length,
    emptyAnalyticCount,
    totals,
  };
}

/**
 * Filters rows strictly in memory over the loaded snapshot, preserving each row's true full-period
 * `runningBalanceCents` computed before filtering (2A):
 * - "all" (Todos): all rows in the cut
 * - "reconciled" (Só conciliados): internal D×C AND read-only bank-reconciled
 * - "pending" (Só não conciliados): pending rows only
 * - Plus exact monetary/text search
 */
export function filterGeneralReconciliationRows(
  rows: readonly GeneralReconciliationRow[],
  statusFilter: GeneralReconciliationStatusFilter,
  search = "",
): GeneralReconciliationRow[] {
  const compiled = compileSearchQuery(search);
  return rows.filter((row) => {
    if (
      statusFilter === "reconciled" &&
      row.reconciliationStatus !== "internal" &&
      row.reconciliationStatus !== "bank"
    ) {
      return false;
    }
    if (statusFilter === "pending" && row.reconciliationStatus !== "pending") return false;

    if (!compiled.raw) return true;
    const statusLabel =
      row.reconciliationStatus === "internal"
        ? "conciliado dxc"
        : row.reconciliationStatus === "bank"
          ? "conciliado bancaria"
          : row.reconciliationStatus === "readonly"
            ? row.entryOrigin === "closing"
              ? "encerramento somente leitura"
              : row.entryOrigin === "opening"
                ? "abertura somente leitura"
                : "somente leitura"
            : "pendente nao conciliado";

    return matchesSearchQuery(compiled, {
      text: `${formatDate(row.date)} ${row.date} ${row.history} ${row.memo ?? ""} ${row.counterpartDescription} ${statusLabel}`,
      debitCents: row.debitCents > 0 ? [row.debitCents] : [],
      creditCents: row.creditCents > 0 ? [row.creditCents] : [],
      signedCents: [row.runningBalanceCents],
    });
  });
}

/**
 * Converts a reconciliation row into an `InternalLedgerItem` for validation / atomic Firestore matching.
 */
export function rowToInternalLedgerItem(row: GeneralReconciliationRow): InternalLedgerItem {
  return {
    id: row.lineId,
    entryId: row.entryId,
    accountId: row.accountId,
    date: row.date,
    side: row.side === "D" ? "debit" : "credit",
    amountCents: row.amountCents,
    description: row.history,
    memo: row.memo,
    counterpartLabel: row.counterpartDescription,
  };
}

/**
 * Guarantees filter coherence: removes any checked line ID that is no longer visible
 * or no longer selectable for internal matching (so hidden items can never be matched).
 */
export function pruneSelectedIdsToVisibleRows(
  selectedIds: readonly string[],
  visibleRows: readonly GeneralReconciliationRow[],
): string[] {
  if (selectedIds.length === 0) return [];
  const selectableVisible = new Set(
    visibleRows.filter((r) => r.canSelectForInternalMatch).map((r) => r.lineId),
  );
  const next = selectedIds.filter((id) => selectableVisible.has(id));
  return next.length === selectedIds.length ? [...selectedIds] : next;
}

/**
 * Computes deterministic 1:1 SAME-DAY exact-value suggestions ONLY from currently visible
 * open-period pending rows within a single analytic cut.
 */
export function buildSameDaySuggestionsForVisibleRows(params: {
  visibleRows: readonly GeneralReconciliationRow[];
  closedUntil: string;
}): InternalMatchSuggestion[] {
  const { visibleRows, closedUntil } = params;
  const debits: InternalLedgerItem[] = [];
  const credits: InternalLedgerItem[] = [];

  for (const row of visibleRows) {
    if (!row.canSelectForInternalMatch) continue;
    const item = rowToInternalLedgerItem(row);
    if (item.side === "debit") debits.push(item);
    else credits.push(item);
  }

  if (debits.length === 0 || credits.length === 0) return [];

  return suggestExactOneToOneInternalMatches({
    debits,
    credits,
    closedUntil,
    sameDayOnly: true,
  });
}

// ---- Scoped selection persistence (zero Firestore cost, decoupled from global period) ----

function selectionStorageKey(uid: string, entityId: string): string {
  return `prisma:patrimonial:selection:v1:${uid}:${entityId}`;
}

export function readSavedGeneralSelection(
  uid: string,
  entityId: string,
): GeneralReconciliationSelection | null {
  if (!uid || !entityId || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(selectionStorageKey(uid, entityId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GeneralReconciliationSelection> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const start = typeof parsed.start === "string" ? parsed.start : "";
    const end = typeof parsed.end === "string" ? parsed.end : "";
    const accountId = typeof parsed.accountId === "string" ? parsed.accountId : "";
    if (!accountId || !isValidIsoDate(start) || !isValidIsoDate(end) || end < start) return null;
    return { start, end, accountId };
  } catch {
    return null;
  }
}

export function writeSavedGeneralSelection(
  uid: string,
  entityId: string,
  selection: GeneralReconciliationSelection,
): void {
  if (!uid || !entityId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(selectionStorageKey(uid, entityId), JSON.stringify(selection));
  } catch {
    // Ignore storage quota/private mode errors safely
  }
}
