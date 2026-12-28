import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import { compareCodes, natureLabel } from "@/lib/accounts";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { isValidIsoDate, ledger as buildLedger, sum } from "@/lib/books";
import { formatDate, formatDecimal } from "@/lib/format";
import {
  ACCOUNT_MATCH_KIND,
  INTERNAL_LOCK_KIND,
  parseInternalMatchGroups,
} from "@/lib/internal-reconciliation";
import type { TrialBalanceRow } from "@/lib/monthly-aggregates";

export interface GeneralReconciliationSelection {
  start: string;
  end: string;
  accountId: string;
}

export interface GeneralReconciliationValidation {
  valid: boolean;
  error: string | null;
}

export type GeneralReconciliationLineStatus = "internal" | "bank" | "pending";
export type GeneralReconciliationStatusFilter =
  "all" | "pending" | "reconciled" | "internal" | "bank";

export interface GeneralLedgerRow {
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
  /** Cumulative debit-minus-credit integer cents after this movement (positive = D, negative = C). */
  runningBalanceCents: number;
  reconciliationStatus: GeneralReconciliationLineStatus;
  internalMatchGroupId: string | null;
  bankMatchControlId: string | null;
  entryOrigin: JournalEntryRecord["origin"];
  entryStatus: JournalEntryRecord["status"];
  createdAt: string;
  lineNo: number;
}

export interface GeneralLedgerAccountSection {
  account: AccountRecord;
  natureName: string;
  /** Signed integer cents (debit - credit) prior to period start (including opening entries on start). */
  openingCents: number;
  periodDebitCents: number;
  periodCreditCents: number;
  /** Signed integer cents (openingCents + periodDebitCents - periodCreditCents). */
  closingCents: number;
  rows: GeneralLedgerRow[];
  isZeroAccount: boolean;
  reconciledInternalCount: number;
  reconciledBankCount: number;
  pendingCount: number;
}

export interface BuiltGeneralLedgerView {
  selectedAccount: AccountRecord | null;
  isSynthetic: boolean;
  sections: GeneralLedgerAccountSection[];
  allSectionsCount: number;
  hiddenZeroCount: number;
}

/**
 * Formats integer cents (debit - credit) in absolute value + explicit D/C indicator (1A).
 * Example: 125000 -> "1.250,00 D", -32000 -> "320,00 C", 0 -> "0,00".
 */
export function formatDcCents(valueCents: number): string {
  if (!valueCents) return "0,00";
  return `${formatDecimal(Math.abs(valueCents) / 100)} ${valueCents > 0 ? "D" : "C"}`;
}

/**
 * Formats a single movement amount with explicit D or C marker.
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
 * Formats Descrição C/P (2A): counterpart account(s) of a journal entry from the perspective of `accountId`.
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
 * Builds independent ledger-style sections per analytic account for Conciliação Geral:
 * - 1A: integer-cent running balance D/C starting from SALDO ANTERIOR
 * - 2A: Histórico = entry.description (+ distinct line.memo); Descrição C/P = counterpart account(s)
 * - 3A: synthetic selection splits into separate analytic sections, hiding zero accounts unless toggled
 * - 4A: differentiates Conciliado (D×C), Conciliado (Bancária), and Pendente
 */
export function buildGeneralLedgerSections(params: {
  selectedAccountId: string;
  accounts: readonly AccountRecord[];
  trialRows: readonly TrialBalanceRow[];
  periodEntries: readonly JournalEntryRecord[];
  periodLines: readonly JournalEntryLineRecord[];
  controls: readonly Control[];
  start: string;
  end: string;
  includeZeroAccounts?: boolean | undefined;
}): BuiltGeneralLedgerView {
  const {
    selectedAccountId,
    accounts,
    trialRows,
    periodEntries,
    periodLines,
    controls,
    start,
    end,
    includeZeroAccounts = false,
  } = params;

  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const selectedAccount = accountById.get(selectedAccountId) ?? null;
  if (!selectedAccount) {
    return {
      selectedAccount: null,
      isSynthetic: false,
      sections: [],
      allSectionsCount: 0,
      hiddenZeroCount: 0,
    };
  }

  const isSynthetic = selectedAccount.account_type === "synthetic";
  const analytics = resolveDescendantAnalyticAccounts(selectedAccount.id, accounts);
  const analyticIdSet = new Set(analytics.map((a) => a.id));
  const trialByAccountId = new Map(trialRows.map((r) => [r.account.id, r]));

  const { internalMatchByLineId, bankMatchByLineId } = buildLineReconciliationStatusMaps(controls);

  // Group all raw period lines by entry_id to compute Descrição C/P accurately
  const rawLinesByEntryId = new Map<string, JournalEntryLineRecord[]>();
  for (const line of periodLines) {
    const list = rawLinesByEntryId.get(line.entry_id) ?? [];
    list.push(line);
    rawLinesByEntryId.set(line.entry_id, list);
  }

  const builtLedger = buildLedger([...periodEntries], [...periodLines]);

  // Partition posted/reversed period movements by analytic account (excluding opening on start, which belongs to SALDO ANTERIOR)
  const linesByAccountId = new Map<string, typeof builtLedger.rows>();
  for (const row of builtLedger.rows) {
    if (!analyticIdSet.has(row.account_id)) continue;
    if (row.date < start || row.date > end) continue;
    if (row.entry.origin === "opening" && row.date === start) continue;
    const list = linesByAccountId.get(row.account_id) ?? [];
    list.push(row);
    linesByAccountId.set(row.account_id, list);
  }

  const allSections: GeneralLedgerAccountSection[] = analytics.map((acc) => {
    const trialRow = trialByAccountId.get(acc.id);
    const openingCents = trialRow ? trialRow.opening : 0;

    // Deterministic order: date ASC -> created_at ASC -> entry_id ASC -> line_no ASC
    const accountRows = [...(linesByAccountId.get(acc.id) ?? [])].sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.entry.created_at ?? "").localeCompare(b.entry.created_at ?? "") ||
        a.entry_id.localeCompare(b.entry_id) ||
        a.line_no - b.line_no,
    );

    let running = openingCents;
    let reconciledInternalCount = 0;
    let reconciledBankCount = 0;
    let pendingCount = 0;

    const ledgerRows: GeneralLedgerRow[] = accountRows.map((line) => {
      running += line.debit - line.credit;
      const side: "D" | "C" = line.debit > 0 ? "D" : "C";
      const amountCents = line.debit > 0 ? line.debit : line.credit;
      const internalMatchGroupId = internalMatchByLineId.get(line.id) ?? null;
      const bankMatchControlId = bankMatchByLineId.get(line.id) ?? null;
      const reconciliationStatus: GeneralReconciliationLineStatus = internalMatchGroupId
        ? "internal"
        : bankMatchControlId
          ? "bank"
          : "pending";

      if (reconciliationStatus === "internal") reconciledInternalCount += 1;
      else if (reconciliationStatus === "bank") reconciledBankCount += 1;
      else pendingCount += 1;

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
        createdAt: line.entry.created_at ?? "",
        lineNo: line.line_no,
      };
    });

    const periodDebitCents = sum(ledgerRows, (r) => r.debitCents);
    const periodCreditCents = sum(ledgerRows, (r) => r.creditCents);
    const closingCents = openingCents + periodDebitCents - periodCreditCents;
    const isZeroAccount = openingCents === 0 && ledgerRows.length === 0;

    return {
      account: acc,
      natureName: natureLabel(acc.nature),
      openingCents,
      periodDebitCents,
      periodCreditCents,
      closingCents,
      rows: ledgerRows,
      isZeroAccount,
      reconciledInternalCount,
      reconciledBankCount,
      pendingCount,
    };
  });

  if (!isSynthetic || includeZeroAccounts) {
    return {
      selectedAccount,
      isSynthetic,
      sections: allSections,
      allSectionsCount: allSections.length,
      hiddenZeroCount: 0,
    };
  }

  const visibleSections = allSections.filter((s) => !s.isZeroAccount);
  return {
    selectedAccount,
    isSynthetic,
    sections: visibleSections,
    allSectionsCount: allSections.length,
    hiddenZeroCount: allSections.length - visibleSections.length,
  };
}

/**
 * Filters ledger rows using the existing exact monetary search (1A) and reconciliation status filter,
 * preserving each row's true running balance calculated over the full period.
 */
export function filterGeneralLedgerRows(
  rows: readonly GeneralLedgerRow[],
  search: string,
  statusFilter: GeneralReconciliationStatusFilter,
): GeneralLedgerRow[] {
  const compiled = compileSearchQuery(search);
  return rows.filter((row) => {
    if (statusFilter === "pending" && row.reconciliationStatus !== "pending") return false;
    if (statusFilter === "reconciled" && row.reconciliationStatus === "pending") return false;
    if (statusFilter === "internal" && row.reconciliationStatus !== "internal") return false;
    if (statusFilter === "bank" && row.reconciliationStatus !== "bank") return false;

    if (!compiled.raw) return true;
    const statusLabel =
      row.reconciliationStatus === "internal"
        ? "conciliado dxc interna"
        : row.reconciliationStatus === "bank"
          ? "conciliado bancaria"
          : "pendente";

    return matchesSearchQuery(compiled, {
      text: `${formatDate(row.date)} ${row.date} ${row.history} ${row.memo ?? ""} ${row.counterpartDescription} ${statusLabel}`,
      debitCents: row.debitCents > 0 ? [row.debitCents] : [],
      creditCents: row.creditCents > 0 ? [row.creditCents] : [],
      signedCents: [row.runningBalanceCents],
    });
  });
}

// ---- Scoped selection persistence (4A — zero Firestore cost) ----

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
