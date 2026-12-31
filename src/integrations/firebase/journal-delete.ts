import {
  doc,
  getDoc,
  runTransaction,
  serverTimestamp,
  writeBatch,
  type Transaction,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { cents } from "@/lib/posting";
import { formatDate } from "@/lib/format";
import { audit, controlRef, controls, writeControl, type Control } from "./controls";
import {
  listFinancialTransactions,
  listJournalEntries,
  listJournalEntryLines,
  type FinancialTransactionRecord,
  type JournalEntryLineRecord,
  type JournalEntryRecord,
} from "./accounting-db";
import { isDirectSettlementMovement } from "./titles";
import { buildDeltasFromEntriesAndLines } from "@/lib/monthly-aggregates";
import { safeApplyMonthlyAggregateDeltas } from "./monthly-aggregates";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { applyLocalMirrorMutation } from "./sync-engine";

export type JournalDeletionBlockerKind = "closed_period" | "reconciled";

export interface JournalDeletionBlocker {
  kind: JournalDeletionBlockerKind;
  title: string;
  detail: string;
  actionHint: string;
}

export interface JournalDeleteUnit {
  key: string;
  entries: JournalEntryRecord[];
  linesByEntryId: Map<string, JournalEntryLineRecord[]>;
  returnToPendingTxns: FinancialTransactionRecord[];
  directSettlementTxns: FinancialTransactionRecord[];
  affectedPayments: Control[];
  affectedTitles: Control[];
}

export interface JournalDeletionDataset {
  selectedEntryIds: readonly string[];
  allEntries: readonly JournalEntryRecord[];
  allLines: readonly JournalEntryLineRecord[];
  allFinancial: readonly FinancialTransactionRecord[];
  allControls: readonly Control[];
}

export interface JournalDeletionAnalysis {
  requestedEntryIds: string[];
  targetEntries: JournalEntryRecord[];
  autoIncludedPairEntries: JournalEntryRecord[];
  totalEntriesCount: number;
  totalLinesCount: number;
  /** Sum of total_debit (in integer cents) across all entries to be deleted */
  totalValueCents: number;
  returnToPendingTxns: FinancialTransactionRecord[];
  directSettlementTxns: FinancialTransactionRecord[];
  affectedPayments: Control[];
  affectedTitles: Control[];
  unlinkedProvisionTitlesCount: number;
  reopenedSettlementTitlesCount: number;
  requiresStrongConfirmation: boolean;
  blockers: JournalDeletionBlocker[];
  units: JournalDeleteUnit[];
}

export type JournalDeletionPhase = "validating" | "deleting" | "finalizing";

export interface JournalDeletionProgress {
  phase: JournalDeletionPhase;
  label: string;
  current: number;
  total: number;
}

export interface JournalDeletionResult {
  deletedEntriesCount: number;
  deletedLinesCount: number;
  skippedAlreadyDeletedCount: number;
  returnedMovementsCount: number;
  deletedDirectMovementsCount: number;
  unlinkedTitlesCount: number;
}

export class JournalDeletionBlockedError extends Error {
  readonly blockers: JournalDeletionBlocker[];
  constructor(blockers: JournalDeletionBlocker[]) {
    super(
      blockers[0]
        ? `${blockers[0].title}: ${blockers[0].detail}`
        : "Exclusão bloqueada por integridade contábil.",
    );
    this.name = "JournalDeletionBlockedError";
    this.blockers = blockers;
  }
}

function csvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Pure pre-flight analysis for individual or bulk permanent journal entry deletion.
 * Performs ZERO writes:
 * - Expands selected entries to include linked `pair_*` siblings and legacy paired records.
 * - Identifies financial movements returning to `pending` (preserved) vs synthetic direct-settlement movements.
 * - Identifies affected titles (provisions to unlink & settlements to reopen).
 * - Blocks upfront with an itemized list if any entry/movement/title is in a closed period or reconciled.
 */
export function evaluateJournalEntriesDeletion(
  dataset: JournalDeletionDataset,
): JournalDeletionAnalysis {
  const { selectedEntryIds, allEntries, allLines, allFinancial, allControls } = dataset;

  const entryById = new Map(allEntries.map((e) => [e.id, e]));
  const entriesByPairKey = new Map<string, JournalEntryRecord[]>();
  const entriesByReversalOf = new Map<string, JournalEntryRecord[]>();
  for (const e of allEntries) {
    if (e.idempotency_key?.startsWith("pair_")) {
      const list = entriesByPairKey.get(e.idempotency_key) ?? [];
      list.push(e);
      entriesByPairKey.set(e.idempotency_key, list);
    }
    if (e.reversal_of) {
      const list = entriesByReversalOf.get(e.reversal_of) ?? [];
      list.push(e);
      entriesByReversalOf.set(e.reversal_of, list);
    }
  }

  const requestedSet = new Set(selectedEntryIds.filter((id) => entryById.has(id)));
  const requestedEntryIds = [...requestedSet];

  // Expand pairs (competence/liquidation `pair_*` and legacy reversed/reversal partners)
  const targetMap = new Map<string, JournalEntryRecord>();
  const queue: JournalEntryRecord[] = requestedEntryIds.map((id) => entryById.get(id)!);
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (targetMap.has(curr.id)) continue;
    targetMap.set(curr.id, curr);

    if (curr.idempotency_key?.startsWith("pair_")) {
      for (const sibling of entriesByPairKey.get(curr.idempotency_key) ?? []) {
        if (!targetMap.has(sibling.id)) queue.push(sibling);
      }
    }
    if (curr.reversed_by) {
      const partner = entryById.get(curr.reversed_by);
      if (partner && !targetMap.has(partner.id)) queue.push(partner);
    }
    if (curr.reversal_of) {
      const partner = entryById.get(curr.reversal_of);
      if (partner && !targetMap.has(partner.id)) queue.push(partner);
    }
    for (const child of entriesByReversalOf.get(curr.id) ?? []) {
      if (!targetMap.has(child.id)) queue.push(child);
    }
  }

  const targetEntries = [...targetMap.values()].sort(
    (a, b) => a.entry_date.localeCompare(b.entry_date) || a.id.localeCompare(b.id),
  );
  const targetEntryIds = new Set(targetEntries.map((e) => e.id));
  const autoIncludedPairEntries = targetEntries.filter((e) => !requestedSet.has(e.id));

  const linesByEntryId = new Map<string, JournalEntryLineRecord[]>();
  let totalLinesCount = 0;
  for (const l of allLines) {
    if (!targetEntryIds.has(l.entry_id)) continue;
    const list = linesByEntryId.get(l.entry_id) ?? [];
    list.push(l);
    linesByEntryId.set(l.entry_id, list);
    totalLinesCount += 1;
  }
  for (const list of linesByEntryId.values()) {
    list.sort((a, b) => a.line_no - b.line_no);
  }

  const controlById = new Map(allControls.map((c) => [c.id, c]));
  const finById = new Map(allFinancial.map((f) => [f.id, f]));

  // Linked financial transactions (including transfer counterparties)
  const linkedFinMap = new Map<string, FinancialTransactionRecord>();
  for (const f of allFinancial) {
    if (f.journal_entry_id && targetEntryIds.has(f.journal_entry_id)) {
      linkedFinMap.set(f.id, f);
    }
  }
  for (const e of targetEntries) {
    if (e.financial_transaction_id) {
      const f = finById.get(e.financial_transaction_id);
      if (f) linkedFinMap.set(f.id, f);
    }
  }
  // If a transfer movement is linked, also include its transfer pair movement so both return to pending
  for (const f of [...linkedFinMap.values()]) {
    if (f.transfer_pair_txn_id) {
      const cp = finById.get(f.transfer_pair_txn_id);
      if (cp) linkedFinMap.set(cp.id, cp);
    }
  }

  // Find active payment controls linked to any target entry or linked financial txn
  const affectedPaymentMap = new Map<string, Control>();
  for (const ctrl of allControls) {
    if (ctrl.kind !== "payment" || ctrl.data["cancelled"] === "1") continue;
    const payEntryId = ctrl.data["entryId"] || ctrl.data["entry"] || "";
    const movId = ctrl.data["movement"] || "";
    if ((payEntryId && targetEntryIds.has(payEntryId)) || (movId && linkedFinMap.has(movId))) {
      affectedPaymentMap.set(ctrl.id, ctrl);
      if (movId) {
        const f = finById.get(movId);
        if (f) linkedFinMap.set(f.id, f);
      }
    }
  }

  // Classify linked financial txns: synthetic direct settlements vs regular/bank movements returning to pending
  const returnToPendingTxns: FinancialTransactionRecord[] = [];
  const directSettlementTxns: FinancialTransactionRecord[] = [];
  for (const f of linkedFinMap.values()) {
    const paidCtrl = controlById.get(`paid_${f.id}`);
    if (isDirectSettlementMovement(f, paidCtrl)) {
      directSettlementTxns.push(f);
      if (paidCtrl && paidCtrl.kind === "payment" && paidCtrl.data["cancelled"] !== "1") {
        affectedPaymentMap.set(paidCtrl.id, paidCtrl);
      }
    } else {
      returnToPendingTxns.push(f);
    }
  }

  const affectedPayments = [...affectedPaymentMap.values()];

  // Find affected title controls (provisions to unlink + settlements to reopen)
  const affectedTitleMap = new Map<string, Control>();
  const unlinkedProvisionTitleIds = new Set<string>();
  const reopenedSettlementTitleIds = new Set<string>();

  for (const ctrl of allControls) {
    if (ctrl.kind !== "title") continue;
    const provId = ctrl.data["provisionEntryId"] || "";
    const lastEntryId = ctrl.data["lastEntryId"] || "";
    if (provId && targetEntryIds.has(provId)) {
      affectedTitleMap.set(ctrl.id, ctrl);
      unlinkedProvisionTitleIds.add(ctrl.id);
    }
    if (lastEntryId && targetEntryIds.has(lastEntryId)) {
      affectedTitleMap.set(ctrl.id, ctrl);
      reopenedSettlementTitleIds.add(ctrl.id);
    }
  }
  for (const pay of affectedPayments) {
    for (const tid of csvIds(pay.data["rows"])) {
      const tCtrl = controlById.get(tid);
      if (tCtrl && tCtrl.kind === "title") {
        affectedTitleMap.set(tCtrl.id, tCtrl);
        reopenedSettlementTitleIds.add(tCtrl.id);
      }
    }
    const fallbackTitleId = pay.data["title"];
    if (fallbackTitleId) {
      const tCtrl = controlById.get(fallbackTitleId);
      if (tCtrl && tCtrl.kind === "title") {
        affectedTitleMap.set(tCtrl.id, tCtrl);
        reopenedSettlementTitleIds.add(tCtrl.id);
      }
    }
  }
  const affectedTitles = [...affectedTitleMap.values()];

  // ---- Upfront Blockers ----
  const blockers: JournalDeletionBlocker[] = [];

  // 1. Closed period checks
  const closedUntil = controlById.get("period")?.date ?? "";
  if (closedUntil) {
    const closedItems: string[] = [];
    for (const e of targetEntries) {
      if (e.entry_date <= closedUntil) {
        closedItems.push(`Lançamento ${formatDate(e.entry_date)} — ${e.description}`);
      }
    }
    for (const f of linkedFinMap.values()) {
      if (f.txn_date <= closedUntil) {
        closedItems.push(`Movimentação ${formatDate(f.txn_date)} — ${f.description}`);
      } else if (f.competence_date && f.competence_date <= closedUntil) {
        closedItems.push(`Competência ${formatDate(f.competence_date)} — ${f.description}`);
      }
    }
    for (const pay of affectedPayments) {
      if (pay.date && pay.date <= closedUntil) {
        closedItems.push(`Baixa de título ${formatDate(pay.date)} — ${pay.name}`);
      }
    }
    for (const tCtrl of affectedTitles) {
      if (tCtrl.date && tCtrl.date <= closedUntil) {
        closedItems.push(`Título ${formatDate(tCtrl.date)} — ${tCtrl.name}`);
      }
    }
    if (closedItems.length > 0) {
      const unique = [...new Set(closedItems)];
      const sample = unique.slice(0, 3).join("; ");
      const extra = unique.length > 3 ? ` e mais ${unique.length - 3}` : "";
      blockers.push({
        kind: "closed_period",
        title: `Período encerrado até ${formatDate(closedUntil)} (${unique.length} ocorrência(s))`,
        detail: `${sample}${extra}.`,
        actionHint:
          "Reabra o período contábil em Fechamento de Períodos antes de excluir estes lançamentos.",
      });
    }
  }

  // 2. Reconciled checks (line locks, active match controls, reconciled linked financial txns)
  const targetLineIds = new Set<string>();
  for (const list of linesByEntryId.values()) {
    for (const l of list) targetLineIds.add(l.id);
  }
  const reconciledItems: string[] = [];
  for (const c of allControls) {
    if (c.kind === "card_payment" && targetEntryIds.has(c.data["entry"] ?? ""))
      reconciledItems.push("Pagamento vinculado a uma fatura. Desvincule em Cartões.");
    if (c.kind === "card_invoice") {
      const b = JSON.parse(c.data["payload"]!) as import("@/lib/card-bills").Bill;
      if (
        b.items.some((i) => targetEntryIds.has(i.choice)) ||
        b.postings.some((p) => targetEntryIds.has(p.id))
      )
        reconciledItems.push("Lançamento vinculado à fatura " + c.name + ". Confira em Cartões.");
    }
  }
  for (const lineId of targetLineIds) {
    const lock = controlById.get(`lock_${lineId}`);
    if (lock && lock.data["match"]) {
      reconciledItems.push(`Partida conciliada (${lineId})`);
    }
    const internalLock = controlById.get(`ilock_${lineId}`);
    if (internalLock && internalLock.data["match"]) {
      reconciledItems.push(`Partida com conciliação interna (${lineId})`);
    }
  }
  for (const ctrl of allControls) {
    if (ctrl.kind === "match" && !ctrl.data["undone"]) {
      const matchLines = csvIds(ctrl.data["lines"]);
      if (matchLines.some((id) => targetLineIds.has(id))) {
        reconciledItems.push(`Conciliação ${ctrl.name || ctrl.id} (${formatDate(ctrl.date)})`);
      }
    }
    if (ctrl.kind === "account_match" && !ctrl.data["undone"]) {
      const internalLines = [...csvIds(ctrl.data["debits"]), ...csvIds(ctrl.data["credits"])];
      if (internalLines.some((id) => targetLineIds.has(id))) {
        reconciledItems.push(
          `Conciliação interna ${ctrl.name || ctrl.id} (${formatDate(ctrl.date)})`,
        );
      }
    }
  }
  for (const f of linkedFinMap.values()) {
    if (f.reconciliation_status === "reconciled") {
      reconciledItems.push(`Movimentação conciliada ${formatDate(f.txn_date)} — ${f.description}`);
    }
  }
  if (reconciledItems.length > 0) {
    const unique = [...new Set(reconciledItems)];
    const sample = unique.slice(0, 3).join("; ");
    const extra = unique.length > 3 ? ` e mais ${unique.length - 3}` : "";
    blockers.push({
      kind: "reconciled",
      title: `Lançamentos ou movimentações conciliadas (${unique.length})`,
      detail: `${sample}${extra}.`,
      actionHint: "Desconcilie esses itens na tela de Conciliação antes de excluir.",
    });
  }

  // ---- Build Connected Execution Units (Union-Find over entries so shared pairs/txns/titles stay atomic) ----
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let p = parent.get(x) ?? x;
    if (p !== x) {
      p = find(p);
      parent.set(x, p);
    }
    return p;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const e of targetEntries) parent.set(e.id, e.id);

  // Union paired entries
  for (const e of targetEntries) {
    if (e.idempotency_key?.startsWith("pair_")) {
      for (const s of entriesByPairKey.get(e.idempotency_key) ?? []) {
        if (targetEntryIds.has(s.id)) union(e.id, s.id);
      }
    }
    if (e.reversed_by && targetEntryIds.has(e.reversed_by)) union(e.id, e.reversed_by);
    if (e.reversal_of && targetEntryIds.has(e.reversal_of)) union(e.id, e.reversal_of);
  }

  // Union entries sharing a financial transaction or transfer pair
  const firstEntryByFinId = new Map<string, string>();
  const associateFin = (finId: string, entryId: string) => {
    const prev = firstEntryByFinId.get(finId);
    if (prev) union(prev, entryId);
    else firstEntryByFinId.set(finId, entryId);
  };
  for (const e of targetEntries) {
    if (e.financial_transaction_id) associateFin(e.financial_transaction_id, e.id);
  }
  for (const f of linkedFinMap.values()) {
    if (f.journal_entry_id && targetEntryIds.has(f.journal_entry_id)) {
      associateFin(f.id, f.journal_entry_id);
      if (f.transfer_pair_txn_id) associateFin(f.transfer_pair_txn_id, f.journal_entry_id);
    }
  }

  // Union entries sharing a title or payment control
  const firstEntryByTitleId = new Map<string, string>();
  const associateTitle = (titleId: string, entryId: string) => {
    const prev = firstEntryByTitleId.get(titleId);
    if (prev) union(prev, entryId);
    else firstEntryByTitleId.set(titleId, entryId);
  };
  for (const tCtrl of affectedTitles) {
    const provId = tCtrl.data["provisionEntryId"] || "";
    const lastId = tCtrl.data["lastEntryId"] || "";
    if (provId && targetEntryIds.has(provId)) associateTitle(tCtrl.id, provId);
    if (lastId && targetEntryIds.has(lastId)) associateTitle(tCtrl.id, lastId);
  }
  for (const pay of affectedPayments) {
    const movId = pay.data["movement"] || "";
    const payEntryId =
      pay.data["entryId"] ||
      pay.data["entry"] ||
      "" ||
      (movId ? (firstEntryByFinId.get(movId) ?? "") : "");
    if (payEntryId && targetEntryIds.has(payEntryId)) {
      for (const tid of csvIds(pay.data["rows"])) {
        associateTitle(tid, payEntryId);
      }
      if (pay.data["title"]) associateTitle(pay.data["title"], payEntryId);
    }
  }

  const groupedEntries = new Map<string, JournalEntryRecord[]>();
  for (const e of targetEntries) {
    const root = find(e.id);
    const list = groupedEntries.get(root) ?? [];
    list.push(e);
    groupedEntries.set(root, list);
  }

  const returnFinIdSet = new Set(returnToPendingTxns.map((f) => f.id));
  const directFinIdSet = new Set(directSettlementTxns.map((f) => f.id));

  const units: JournalDeleteUnit[] = [];
  for (const entries of groupedEntries.values()) {
    const unitEntryIds = new Set(entries.map((e) => e.id));
    const unitLines = new Map<string, JournalEntryLineRecord[]>();
    for (const e of entries) {
      unitLines.set(e.id, linesByEntryId.get(e.id) ?? []);
    }

    const unitFinIds = new Set<string>();
    for (const e of entries) {
      if (e.financial_transaction_id && linkedFinMap.has(e.financial_transaction_id)) {
        unitFinIds.add(e.financial_transaction_id);
      }
    }
    for (const f of linkedFinMap.values()) {
      if (f.journal_entry_id && unitEntryIds.has(f.journal_entry_id)) {
        unitFinIds.add(f.id);
        if (f.transfer_pair_txn_id && linkedFinMap.has(f.transfer_pair_txn_id)) {
          unitFinIds.add(f.transfer_pair_txn_id);
        }
      }
    }

    const unitPayments = affectedPayments.filter((p) => {
      const pEntry = p.data["entryId"] || p.data["entry"] || "";
      const pMov = p.data["movement"] || "";
      return (pEntry && unitEntryIds.has(pEntry)) || (pMov && unitFinIds.has(pMov));
    });
    for (const p of unitPayments) {
      const pMov = p.data["movement"] || "";
      if (pMov && linkedFinMap.has(pMov)) unitFinIds.add(pMov);
    }

    const unitPaymentTitleIds = new Set<string>();
    for (const p of unitPayments) {
      for (const tid of csvIds(p.data["rows"])) unitPaymentTitleIds.add(tid);
      if (p.data["title"]) unitPaymentTitleIds.add(p.data["title"]);
    }
    const unitTitles = affectedTitles.filter(
      (tCtrl) =>
        (tCtrl.data["provisionEntryId"] && unitEntryIds.has(tCtrl.data["provisionEntryId"])) ||
        (tCtrl.data["lastEntryId"] && unitEntryIds.has(tCtrl.data["lastEntryId"])) ||
        unitPaymentTitleIds.has(tCtrl.id),
    );

    const unitReturnTxns = [...unitFinIds]
      .filter((id) => returnFinIdSet.has(id))
      .map((id) => linkedFinMap.get(id)!);
    const unitDirectTxns = [...unitFinIds]
      .filter((id) => directFinIdSet.has(id))
      .map((id) => linkedFinMap.get(id)!);

    units.push({
      key: entries[0]!.id,
      entries,
      linesByEntryId: unitLines,
      returnToPendingTxns: unitReturnTxns,
      directSettlementTxns: unitDirectTxns,
      affectedPayments: unitPayments,
      affectedTitles: unitTitles,
    });
  }

  const totalValueCents = targetEntries.reduce((acc, e) => acc + cents(e.total_debit), 0);
  const requiresStrongConfirmation =
    targetEntries.length > 1 ||
    targetEntries.some((e) => e.status !== "draft") ||
    affectedTitles.length > 0 ||
    blockers.length > 0;

  return {
    requestedEntryIds,
    targetEntries,
    autoIncludedPairEntries,
    totalEntriesCount: targetEntries.length,
    totalLinesCount,
    totalValueCents,
    returnToPendingTxns,
    directSettlementTxns,
    affectedPayments,
    affectedTitles,
    unlinkedProvisionTitlesCount: unlinkedProvisionTitleIds.size,
    reopenedSettlementTitlesCount: reopenedSettlementTitleIds.size,
    requiresStrongConfirmation,
    blockers,
    units,
  };
}

export interface JournalDeletionStore {
  loadDataset(selectedEntryIds: readonly string[]): Promise<JournalDeletionDataset>;
  deleteSimpleBatch(units: readonly JournalDeleteUnit[]): Promise<{
    deletedEntries: number;
    deletedLines: number;
    skipped: number;
    returnedMovements: number;
  }>;
  deleteTitleLinkedUnit(unit: JournalDeleteUnit): Promise<{
    deletedEntries: number;
    deletedLines: number;
    skipped: number;
    returnedMovements: number;
    deletedDirectMovements: number;
    unlinkedTitles: number;
  }>;
  writeAuditSummary(auditTitle: string, auditDetails: Record<string, string>): Promise<void>;
}

// Keep <= 5 distinct journal entries per batch so `isJournalEntryDeletable` (`get(entry)` + `ownsEntity` + `periodOpen`) stays <= 7 rule reads (limit 20).
const SIMPLE_BATCH_MAX_ENTRIES = 5;
const SIMPLE_BATCH_MAX_LINES = 150;
const PRE_DELETE_LINES_CHUNK = 200;

/**
 * Pure helper to compute updated `paid` values for titles affected by unlinking a payment control.
 */
export function computeTitleUnlinkUpdates(params: {
  unitEntryIds: ReadonlySet<string>;
  payments: readonly Control[];
  titles: readonly Control[];
}): Map<string, { nextData: Record<string, string>; changed: boolean }> {
  const { unitEntryIds, payments, titles } = params;
  const titleState = new Map<
    string,
    { title: Control; paid: number; data: Record<string, string>; changed: boolean }
  >();
  for (const t of titles) {
    titleState.set(t.id, {
      title: t,
      paid: Number(t.data["paid"] ?? 0),
      data: { ...t.data },
      changed: false,
    });
  }

  // 1) Unlink deleted provision entries & lastEntryId pointers
  for (const state of titleState.values()) {
    const provId = state.data["provisionEntryId"] || "";
    if (provId && unitEntryIds.has(provId)) {
      state.data["provisionEntryId"] = "";
      state.changed = true;
    }
    const lastEntryId = state.data["lastEntryId"] || "";
    if (lastEntryId && unitEntryIds.has(lastEntryId)) {
      state.data["lastEntryId"] = "";
      state.changed = true;
    }
  }

  // 2) Reopen title balances for every cancelled payment control
  for (const pay of payments) {
    if (pay.data["cancelled"] === "1") continue;
    const rowIds = csvIds(pay.data["rows"]);
    const targetIds =
      rowIds.length > 0
        ? rowIds
        : pay.data["title"]
          ? [pay.data["title"]]
          : [...titleState.values()]
              .filter((s) => s.data["last"] === pay.data["movement"])
              .map((s) => s.title.id);

    let remainingAbs = Math.abs(pay.amount);
    const paySign = pay.amount < 0 ? -1 : 1;

    // Reverse order mirrors settlement allocation when multiple titles were settled together
    for (const tid of [...targetIds].reverse()) {
      if (remainingAbs <= 0) break;
      const state = titleState.get(tid);
      if (!state) continue;
      const paidAbs = Math.abs(state.paid);
      if (paidAbs <= 0) continue;
      const deductionAbs = Math.min(paidAbs, remainingAbs);
      const nextPaidAbs = paidAbs - deductionAbs;
      const titleSign = state.title.amount < 0 ? -1 : paySign;
      state.paid = nextPaidAbs === 0 ? 0 : titleSign * nextPaidAbs;
      state.data["paid"] = String(state.paid);
      if (state.paid === 0) {
        if (state.data["last"] === pay.data["movement"]) {
          state.data["last"] = "";
        }
        state.data["lastEntryId"] = "";
      }
      state.changed = true;
      remainingAbs -= deductionAbs;
    }
  }

  const out = new Map<string, { nextData: Record<string, string>; changed: boolean }>();
  for (const [id, state] of titleState.entries()) {
    out.set(id, { nextData: state.data, changed: state.changed });
  }
  return out;
}

export function createFirestoreJournalDeletionStore(
  entityId: string,
  ownerId: string,
): JournalDeletionStore {
  return {
    async loadDataset(selectedEntryIds: readonly string[]): Promise<JournalDeletionDataset> {
      const [allEntries, allLines, allFinancial, allControls] = await Promise.all([
        listJournalEntries(entityId, ownerId),
        listJournalEntryLines(entityId, ownerId),
        listFinancialTransactions(entityId, ownerId),
        controls(entityId, ownerId),
      ]);
      return {
        selectedEntryIds,
        allEntries,
        allLines,
        allFinancial,
        allControls,
      };
    },

    async deleteSimpleBatch(units: readonly JournalDeleteUnit[]): Promise<{
      deletedEntries: number;
      deletedLines: number;
      skipped: number;
      returnedMovements: number;
    }> {
      const entries = units.flatMap((u) => u.entries);
      const allUnitLines = units.flatMap((u) =>
        u.entries.flatMap((e) => u.linesByEntryId.get(e.id) ?? []),
      );
      const returnTxns = units.flatMap((u) => u.returnToPendingTxns);

      // Pre-delete excess lines if any unit has > PRE_DELETE_LINES_CHUNK lines while parent entries still exist
      let preDeletedLines = 0;
      const txLineIds = new Set<string>();
      const preDeleteLines: JournalEntryLineRecord[] = [];
      if (allUnitLines.length > PRE_DELETE_LINES_CHUNK) {
        const splitAt = allUnitLines.length - PRE_DELETE_LINES_CHUNK;
        preDeleteLines.push(...allUnitLines.slice(0, splitAt));
        for (const l of allUnitLines.slice(splitAt)) txLineIds.add(l.id);
      } else {
        for (const l of allUnitLines) txLineIds.add(l.id);
      }

      if (preDeleteLines.length > 0) {
        const lockChecks = await Promise.all(
          allUnitLines.flatMap((l) => [
            getDoc(controlRef(entityId, `lock_${l.id}`)),
            getDoc(controlRef(entityId, `ilock_${l.id}`)),
          ]),
        );
        if (lockChecks.some((s) => s.exists() && Boolean(s.get("data.match")))) {
          throw new Error("Uma partida selecionada está conciliada. Desconcilie antes de excluir.");
        }
        for (let i = 0; i < preDeleteLines.length; i += PRE_DELETE_LINES_CHUNK) {
          const slice = preDeleteLines.slice(i, i + PRE_DELETE_LINES_CHUNK);
          const wb = writeBatch(db);
          for (const line of slice) {
            wb.delete(doc(db, "entities", entityId, "journal_entry_lines", line.id));
          }
          await wb.commit();
          preDeletedLines += slice.length;
        }
      }

      const txLines = allUnitLines.filter((l) => txLineIds.has(l.id));

      const res = await runTransaction(db, async (t: Transaction) => {
        const cardLocks = await Promise.all(
          entries
            .filter((e) => e.id.length <= 125)
            .map((e) => t.get(controlRef(entityId, "cp_" + e.id))),
        );
        if (cardLocks.some((c) => c.get("data.bill")))
          throw Error("Desvincule o lançamento da fatura antes de excluir.");
        const entrySnaps = await Promise.all(
          entries.map((e) => t.get(doc(db, "entities", entityId, "journal_entries", e.id))),
        );
        const lockSnaps = await Promise.all(
          txLines.flatMap((l) => [
            t.get(controlRef(entityId, `lock_${l.id}`)),
            t.get(controlRef(entityId, `ilock_${l.id}`)),
          ]),
        );
        if (lockSnaps.some((s) => s.exists() && Boolean(s.get("data.match")))) {
          throw new Error("Uma partida selecionada está conciliada. Desconcilie antes de excluir.");
        }

        const uniqueReturnIds = [...new Set(returnTxns.map((f) => f.id))];
        const finSnaps = await Promise.all(
          uniqueReturnIds.map((id) =>
            t.get(doc(db, "entities", entityId, "financial_transactions", id)),
          ),
        );
        for (const snap of finSnaps) {
          if (snap.exists() && snap.get("reconciliationStatus") === "reconciled") {
            throw new Error(
              "Uma movimentação financeira vinculada está conciliada. Desconcilie antes de excluir.",
            );
          }
        }

        let deletedEntries = 0;
        let deletedLines = 0;
        let skipped = 0;
        const deletedPostedEntries: JournalEntryRecord[] = [];
        const deletedPostedLines: JournalEntryLineRecord[] = [];
        const deletedEntryIds: string[] = [];
        const deletedTxLineIds: string[] = [];

        for (let idx = 0; idx < entries.length; idx++) {
          const entry = entries[idx]!;
          const snap = entrySnaps[idx]!;
          if (!snap.exists()) {
            skipped += 1;
            continue;
          }
          const linesForEntry = txLines.filter((l) => l.entry_id === entry.id);
          for (const line of linesForEntry) {
            t.delete(doc(db, "entities", entityId, "journal_entry_lines", line.id));
            deletedLines += 1;
            deletedTxLineIds.push(line.id);
          }
          t.delete(snap.ref);
          deletedEntries += 1;
          deletedEntryIds.push(entry.id);
          if (entry.status !== "draft") {
            deletedPostedEntries.push(entry);
            deletedPostedLines.push(...allUnitLines.filter((l) => l.entry_id === entry.id));
          }
        }

        let returnedMovements = 0;
        const returnedFinIds: string[] = [];
        for (const snap of finSnaps) {
          if (!snap.exists()) continue;
          const needsReset =
            snap.get("accountingStatus") !== "pending" ||
            snap.get("journalEntryId") !== null ||
            snap.get("isTransfer") === true ||
            snap.get("transferPairTxnId") !== null;
          if (!needsReset) continue;
          t.update(snap.ref, {
            accountingStatus: "pending",
            journalEntryId: null,
            isTransfer: false,
            transferPairTxnId: null,
            updatedAt: serverTimestamp(),
          });
          returnedMovements += 1;
          returnedFinIds.push(snap.id);
        }

        return {
          deletedEntries,
          deletedLines,
          skipped,
          returnedMovements,
          deletedPostedEntries,
          deletedPostedLines,
          deletedEntryIds,
          deletedTxLineIds,
          returnedFinIds,
        };
      });

      if (res.deletedPostedEntries.length > 0) {
        const deltas = buildDeltasFromEntriesAndLines(
          res.deletedPostedEntries,
          res.deletedPostedLines,
          -1,
        );
        await safeApplyMonthlyAggregateDeltas(
          entityId,
          ownerId,
          deltas,
          -res.deletedPostedEntries.length,
        );
      }

      const allDeletedLineIds = [...preDeleteLines.map((l) => l.id), ...res.deletedTxLineIds];
      await applyLocalMirrorMutation({
        uid: ownerId,
        entityId,
        deletes: [
          ...(allDeletedLineIds.length > 0
            ? [{ collection: "journal_entry_lines" as const, ids: allDeletedLineIds }]
            : []),
          ...(res.deletedEntryIds.length > 0
            ? [{ collection: "journal_entries" as const, ids: res.deletedEntryIds }]
            : []),
        ],
        ...(res.returnedFinIds.length > 0
          ? {
              patches: [
                {
                  collection: "financial_transactions" as const,
                  ids: res.returnedFinIds,
                  patch: {
                    accounting_status: "pending",
                    journal_entry_id: null,
                    is_transfer: false,
                    transfer_pair_txn_id: null,
                    updated_at: new Date().toISOString(),
                  },
                },
              ],
            }
          : {}),
      });

      return {
        deletedEntries: res.deletedEntries,
        deletedLines: res.deletedLines + preDeletedLines,
        skipped: res.skipped,
        returnedMovements: res.returnedMovements,
      };
    },

    async deleteTitleLinkedUnit(unit: JournalDeleteUnit): Promise<{
      deletedEntries: number;
      deletedLines: number;
      skipped: number;
      returnedMovements: number;
      deletedDirectMovements: number;
      unlinkedTitles: number;
    }> {
      const unitEntryIds = new Set(unit.entries.map((e) => e.id));
      const allUnitLines = unit.entries.flatMap((e) => unit.linesByEntryId.get(e.id) ?? []);

      const txResult = await runTransaction(db, async (t: Transaction) => {
        // 1) All reads first
        const cardLocks = await Promise.all(
          unit.entries
            .filter((e) => e.id.length <= 125)
            .map((e) => t.get(controlRef(entityId, "cp_" + e.id))),
        );
        if (cardLocks.some((c) => c.get("data.bill")))
          throw Error("Desvincule o lançamento da fatura antes de excluir.");
        const entrySnaps = await Promise.all(
          unit.entries.map((e) => t.get(doc(db, "entities", entityId, "journal_entries", e.id))),
        );
        const lockSnaps = await Promise.all(
          allUnitLines.flatMap((l) => [
            t.get(controlRef(entityId, `lock_${l.id}`)),
            t.get(controlRef(entityId, `ilock_${l.id}`)),
          ]),
        );
        const returnSnaps = await Promise.all(
          unit.returnToPendingTxns.map((f) =>
            t.get(doc(db, "entities", entityId, "financial_transactions", f.id)),
          ),
        );
        const directSnaps = await Promise.all(
          unit.directSettlementTxns.map((f) =>
            t.get(doc(db, "entities", entityId, "financial_transactions", f.id)),
          ),
        );
        const paySnaps = await Promise.all(
          unit.affectedPayments.map((p) => t.get(controlRef(entityId, p.id))),
        );
        const titleSnaps = await Promise.all(
          unit.affectedTitles.map((tc) => t.get(controlRef(entityId, tc.id))),
        );

        // 2) Validations
        if (lockSnaps.some((s) => s.exists() && Boolean(s.get("data.match")))) {
          throw new Error("Uma partida selecionada está conciliada. Desconcilie antes de excluir.");
        }
        for (const snap of [...returnSnaps, ...directSnaps]) {
          if (snap.exists() && snap.get("reconciliationStatus") === "reconciled") {
            throw new Error(
              "Uma movimentação financeira vinculada está conciliada. Desconcilie antes de excluir.",
            );
          }
        }

        // Build fresh snapshots of active payments and titles for accurate recalculation
        const freshPayments: Control[] = [];
        for (let i = 0; i < unit.affectedPayments.length; i++) {
          const orig = unit.affectedPayments[i]!;
          const snap = paySnaps[i]!;
          if (!snap.exists()) continue;
          const data = (snap.get("data") as Record<string, string>) ?? orig.data;
          if (data["cancelled"] === "1") continue;
          freshPayments.push({
            ...orig,
            amount: Number(snap.get("amount") ?? orig.amount),
            date: String(snap.get("date") ?? orig.date),
            name: String(snap.get("name") ?? orig.name),
            data,
          });
        }

        const freshTitles: Control[] = [];
        for (let i = 0; i < unit.affectedTitles.length; i++) {
          const orig = unit.affectedTitles[i]!;
          const snap = titleSnaps[i]!;
          if (!snap.exists()) continue;
          const data = (snap.get("data") as Record<string, string>) ?? orig.data;
          freshTitles.push({
            ...orig,
            amount: Number(snap.get("amount") ?? orig.amount),
            date: String(snap.get("date") ?? orig.date),
            name: String(snap.get("name") ?? orig.name),
            data,
          });
        }

        const titleUpdates = computeTitleUnlinkUpdates({
          unitEntryIds,
          payments: freshPayments,
          titles: freshTitles,
        });

        // 3) All writes
        let deletedEntries = 0;
        let deletedLines = 0;
        let skipped = 0;
        const deletedPostedEntries: JournalEntryRecord[] = [];
        const deletedPostedLines: JournalEntryLineRecord[] = [];
        const deletedEntryIds: string[] = [];
        const deletedLineIds: string[] = [];
        const deletedDirectFinIds: string[] = [];
        const returnedFinIds: string[] = [];
        const updatedControls: Control[] = [];
        const nowIso = new Date().toISOString();

        for (let idx = 0; idx < unit.entries.length; idx++) {
          const entry = unit.entries[idx]!;
          const snap = entrySnaps[idx]!;
          if (!snap.exists()) {
            skipped += 1;
            continue;
          }
          const eLines = unit.linesByEntryId.get(entry.id) ?? [];
          for (const line of eLines) {
            t.delete(doc(db, "entities", entityId, "journal_entry_lines", line.id));
            deletedLines += 1;
            deletedLineIds.push(line.id);
          }
          t.delete(snap.ref);
          deletedEntries += 1;
          deletedEntryIds.push(entry.id);
          if (entry.status !== "draft") {
            deletedPostedEntries.push(entry);
            deletedPostedLines.push(...eLines);
          }
        }

        // Cancel payment controls atomically before/alongside deleting direct settlement movements
        for (const pay of freshPayments) {
          const cancelledPay: Control = {
            ...pay,
            data: {
              ...pay.data,
              cancelled: "1",
            },
            updated: nowIso,
          };
          writeControl(t, entityId, ownerId, cancelledPay);
          updatedControls.push(cancelledPay);
        }

        let deletedDirectMovements = 0;
        for (const snap of directSnaps) {
          if (!snap.exists()) continue;
          t.delete(snap.ref);
          deletedDirectMovements += 1;
          deletedDirectFinIds.push(snap.id);
        }

        let returnedMovements = 0;
        for (const snap of returnSnaps) {
          if (!snap.exists()) continue;
          const needsReset =
            snap.get("accountingStatus") !== "pending" ||
            snap.get("journalEntryId") !== null ||
            snap.get("isTransfer") === true ||
            snap.get("transferPairTxnId") !== null;
          if (!needsReset) continue;
          t.update(snap.ref, {
            accountingStatus: "pending",
            journalEntryId: null,
            isTransfer: false,
            transferPairTxnId: null,
            updatedAt: serverTimestamp(),
          });
          returnedMovements += 1;
          returnedFinIds.push(snap.id);
        }

        let unlinkedTitles = 0;
        for (const titleCtrl of freshTitles) {
          const upd = titleUpdates.get(titleCtrl.id);
          if (!upd || !upd.changed) continue;
          const nextTitle: Control = {
            ...titleCtrl,
            data: upd.nextData,
            updated: nowIso,
          };
          writeControl(t, entityId, ownerId, nextTitle);
          updatedControls.push(nextTitle);
          unlinkedTitles += 1;
        }

        return {
          deletedEntries,
          deletedLines,
          skipped,
          returnedMovements,
          deletedDirectMovements,
          unlinkedTitles,
          deletedPostedEntries,
          deletedPostedLines,
          deletedEntryIds,
          deletedLineIds,
          deletedDirectFinIds,
          returnedFinIds,
          updatedControls,
        };
      });

      if (txResult.deletedPostedEntries.length > 0) {
        const deltas = buildDeltasFromEntriesAndLines(
          txResult.deletedPostedEntries,
          txResult.deletedPostedLines,
          -1,
        );
        await safeApplyMonthlyAggregateDeltas(
          entityId,
          ownerId,
          deltas,
          -txResult.deletedPostedEntries.length,
        );
      }

      await applyLocalMirrorMutation({
        uid: ownerId,
        entityId,
        ...(txResult.updatedControls.length > 0
          ? { upserts: [{ collection: "controls" as const, records: txResult.updatedControls }] }
          : {}),
        deletes: [
          ...(txResult.deletedLineIds.length > 0
            ? [{ collection: "journal_entry_lines" as const, ids: txResult.deletedLineIds }]
            : []),
          ...(txResult.deletedEntryIds.length > 0
            ? [{ collection: "journal_entries" as const, ids: txResult.deletedEntryIds }]
            : []),
          ...(txResult.deletedDirectFinIds.length > 0
            ? [{ collection: "financial_transactions" as const, ids: txResult.deletedDirectFinIds }]
            : []),
        ],
        ...(txResult.returnedFinIds.length > 0
          ? {
              patches: [
                {
                  collection: "financial_transactions" as const,
                  ids: txResult.returnedFinIds,
                  patch: {
                    accounting_status: "pending",
                    journal_entry_id: null,
                    is_transfer: false,
                    transfer_pair_txn_id: null,
                    updated_at: new Date().toISOString(),
                  },
                },
              ],
            }
          : {}),
      });

      return {
        deletedEntries: txResult.deletedEntries,
        deletedLines: txResult.deletedLines,
        skipped: txResult.skipped,
        returnedMovements: txResult.returnedMovements,
        deletedDirectMovements: txResult.deletedDirectMovements,
        unlinkedTitles: txResult.unlinkedTitles,
      };
    },

    async writeAuditSummary(
      auditTitle: string,
      auditDetails: Record<string, string>,
    ): Promise<void> {
      const wb = writeBatch(db);
      audit(wb, entityId, ownerId, auditTitle, auditDetails);
      await wb.commit();
    },
  };
}

export interface ExecuteJournalDeletionOptions {
  onProgress?: (progress: JournalDeletionProgress) => void;
}

/**
 * Chunked, safe permanent deletion engine for individual or bulk journal entries.
 * - Fails fast with zero writes if any entry/movement/title is in a closed period or reconciled.
 * - Automatically includes paired entries (`pair_*` and legacy partners).
 * - Preserves bank/financial movements by returning them to `pending`.
 * - Automatically unlinks affected titles (provisions and settlements).
 */
export async function executeJournalEntriesDeletion(
  store: JournalDeletionStore,
  selectedEntryIds: readonly string[],
  options: ExecuteJournalDeletionOptions = {},
): Promise<JournalDeletionResult> {
  const report = options.onProgress ?? (() => {});
  report({
    phase: "validating",
    label: "Verificando período, conciliação e vínculos dos lançamentos...",
    current: 0,
    total: 1,
  });

  const dataset = await store.loadDataset(selectedEntryIds);
  const analysis = evaluateJournalEntriesDeletion(dataset);
  if (analysis.blockers.length > 0) {
    throw new JournalDeletionBlockedError(analysis.blockers);
  }
  if (analysis.targetEntries.length === 0) {
    return {
      deletedEntriesCount: 0,
      deletedLinesCount: 0,
      skippedAlreadyDeletedCount: 0,
      returnedMovementsCount: 0,
      deletedDirectMovementsCount: 0,
      unlinkedTitlesCount: 0,
    };
  }

  const titleUnits: JournalDeleteUnit[] = [];
  const simpleUnits: JournalDeleteUnit[] = [];
  for (const unit of analysis.units) {
    if (
      unit.affectedTitles.length > 0 ||
      unit.affectedPayments.length > 0 ||
      unit.directSettlementTxns.length > 0
    ) {
      titleUnits.push(unit);
    } else {
      simpleUnits.push(unit);
    }
  }

  // Group simple units into safe chunks respecting Firestore's 20 rule-read limit and write limits
  const simpleBatches: JournalDeleteUnit[][] = [];
  let currentBatch: JournalDeleteUnit[] = [];
  let currentEntries = 0;
  let currentLines = 0;
  for (const unit of simpleUnits) {
    const unitEntryCount = unit.entries.length;
    const unitLineCount = [...unit.linesByEntryId.values()].reduce((a, l) => a + l.length, 0);
    if (
      currentBatch.length > 0 &&
      (currentEntries + unitEntryCount > SIMPLE_BATCH_MAX_ENTRIES ||
        currentLines + unitLineCount > SIMPLE_BATCH_MAX_LINES)
    ) {
      simpleBatches.push(currentBatch);
      currentBatch = [];
      currentEntries = 0;
      currentLines = 0;
    }
    currentBatch.push(unit);
    currentEntries += unitEntryCount;
    currentLines += unitLineCount;
  }
  if (currentBatch.length > 0) simpleBatches.push(currentBatch);

  const totalSteps = simpleBatches.length + titleUnits.length;
  let stepIdx = 0;

  let deletedEntriesCount = 0;
  let deletedLinesCount = 0;
  let skippedAlreadyDeletedCount = 0;
  let returnedMovementsCount = 0;
  let deletedDirectMovementsCount = 0;
  let unlinkedTitlesCount = 0;

  for (const batchUnits of simpleBatches) {
    stepIdx += 1;
    report({
      phase: "deleting",
      label: `Excluindo lançamentos definitivamente (bloco ${stepIdx} de ${totalSteps})...`,
      current: stepIdx - 1,
      total: totalSteps,
    });
    const out = await store.deleteSimpleBatch(batchUnits);
    deletedEntriesCount += out.deletedEntries;
    deletedLinesCount += out.deletedLines;
    skippedAlreadyDeletedCount += out.skipped;
    returnedMovementsCount += out.returnedMovements;
  }

  for (const unit of titleUnits) {
    stepIdx += 1;
    report({
      phase: "deleting",
      label: `Excluindo lançamentos e desvinculando títulos (bloco ${stepIdx} de ${totalSteps})...`,
      current: stepIdx - 1,
      total: totalSteps,
    });
    const out = await store.deleteTitleLinkedUnit(unit);
    deletedEntriesCount += out.deletedEntries;
    deletedLinesCount += out.deletedLines;
    skippedAlreadyDeletedCount += out.skipped;
    returnedMovementsCount += out.returnedMovements;
    deletedDirectMovementsCount += out.deletedDirectMovements;
    unlinkedTitlesCount += out.unlinkedTitles;
  }

  report({
    phase: "finalizing",
    label: "Gravando registro de auditoria...",
    current: totalSteps,
    total: totalSteps,
  });

  if (deletedEntriesCount > 0) {
    const auditTitle =
      deletedEntriesCount === 1
        ? "Exclusão definitiva de lançamento"
        : "Exclusão definitiva de lançamentos em lote";
    const auditDetails: Record<string, string> = {
      lancamentos_excluidos: String(deletedEntriesCount),
      partidas_excluidas: String(deletedLinesCount),
    };
    if (returnedMovementsCount > 0) {
      auditDetails["movimentacoes_devolvidas"] = String(returnedMovementsCount);
    }
    if (deletedDirectMovementsCount > 0) {
      auditDetails["baixas_diretas_excluidas"] = String(deletedDirectMovementsCount);
    }
    if (unlinkedTitlesCount > 0) {
      auditDetails["titulos_desvinculados"] = String(unlinkedTitlesCount);
    }
    await store.writeAuditSummary(auditTitle, auditDetails);
  }

  report({
    phase: "finalizing",
    label: "Exclusão concluída.",
    current: totalSteps,
    total: totalSteps,
  });

  return {
    deletedEntriesCount,
    deletedLinesCount,
    skippedAlreadyDeletedCount,
    returnedMovementsCount,
    deletedDirectMovementsCount,
    unlinkedTitlesCount,
  };
}

export async function deleteJournalEntriesPermanently(
  entityId: string,
  ownerId: string,
  selectedEntryIds: readonly string[],
  options: ExecuteJournalDeletionOptions = {},
): Promise<JournalDeletionResult> {
  assertOnlineForWrite("excluir lançamentos contábeis");
  const store = createFirestoreJournalDeletionStore(entityId, ownerId);
  return executeJournalEntriesDeletion(store, selectedEntryIds, options);
}
