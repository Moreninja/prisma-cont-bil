import { doc, getDoc, serverTimestamp, writeBatch } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import {
  buildFinancialJournalLines,
  validateJournalEntryLines,
  type BankAccountLike,
  type CategoryLike,
  type ChartAccountLike,
  type DraftJournalLine,
} from "@/lib/accounting";
import { cents, schedule } from "@/lib/posting";
import type { MonthlyAggregateDelta } from "@/lib/monthly-aggregates";
import type { RulePreviewItem } from "@/lib/reconciliation-classify";
import type {
  FinancialSplitRecord,
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "./accounting-db";
import { audit, controlRef, writeControl, type Control } from "./controls";
import {
  buildDeltasFromDraftEntries,
  safeApplyMonthlyAggregateDeltas,
  type PostedDraftEntryForDelta,
} from "./monthly-aggregates";

/**
 * Firestore hard limits per writeBatch / transaction:
 * - Max 500 writes
 * - Max 20 security-rule document access calls (get / exists / getAfter)
 * We enforce strict safety margins below both limits.
 */
export const RULE_BATCH_MAX_WRITES = 450;
export const RULE_BATCH_MAX_RULE_READS = 18;
export const RULE_BATCH_CONCURRENCY = 6;

export interface BatchClassifyProgress {
  current: number;
  total: number;
  label: string;
}

export interface BatchClassifyCachePatch {
  financialTransactions: FinancialTransactionRecord[];
  journalEntries: JournalEntryRecord[];
  journalEntryLines: JournalEntryLineRecord[];
  controls: Control[];
  updatedAggMonthControls: Control[];
  aggDeltas: MonthlyAggregateDelta[];
  postedEntryCountDelta: number;
  deletedSplitIds?: string[] | undefined;
}

export interface BatchClassifyResult {
  succeeded: number;
  failed: Array<{ bankTxnId: string; description: string; error: string }>;
  patch: BatchClassifyCachePatch;
}

export interface PreparedRuleEntry {
  entryId: string;
  entryDate: string;
  description: string;
  idempotencyKey: string;
  totalDebit: number;
  totalCredit: number;
  lines: Array<{
    lineId: string;
    lineNo: number;
    accountId: string;
    debit: number;
    credit: number;
    debitCents: number;
    creditCents: number;
    memo: string | null;
    contactId: string | null;
    currency: string | null;
  }>;
  draftLines: readonly DraftJournalLine[];
}

export interface PreparedRuleApplyItem {
  item: RulePreviewItem;
  bankTxnId: string;
  importBatchId: string;
  finId: string;
  existsInFirestore: boolean;
  staleSplitIds: string[];
  bankAccountId: string;
  bankLedgerAccountId: string;
  bankDisplayName: string;
  categoryId: string;
  counterpartyAccountIds: string[];
  contactId: string | null;
  reference: string | null;
  txnDate: string;
  competenceDate: string;
  description: string;
  notes: string | null;
  amount: number;
  amountCents: number;
  currency: string;
  entries: PreparedRuleEntry[];
  liquidationEntryId: string;
  bankLineId: string;
  matchControl: Control;
  bankLockControl: Control;
  ledgerLockControl: Control;
}

export interface RuleBatchChunk<T = PreparedRuleApplyItem> {
  items: T[];
  estimatedWrites: number;
  estimatedRuleReads: number;
}

export interface RuleBatchApplyStore {
  loadPolicy(): Promise<Record<string, string>>;
  commitNewAtomicChunk(chunk: RuleBatchChunk): Promise<void>;
  commitExistingClassifyChunk(chunk: RuleBatchChunk): Promise<void>;
  commitExistingPostChunk(chunk: RuleBatchChunk): Promise<void>;
  commitExistingReconcileChunk(chunk: RuleBatchChunk): Promise<void>;
  applyAggregatesAndAudit(params: {
    postedForAgg: readonly PostedDraftEntryForDelta[];
    auditTitle: string;
    auditDetails: Record<string, string>;
  }): Promise<Control[]>;
}

function newDocId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`.slice(0, 64);
}

function clip(value: string, maxLen: number): string {
  return value.trim().slice(0, maxLen);
}

function clipNullable(value: string | null | undefined, maxLen: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function sanitizeCurrency(value: string): string {
  const clean = value.trim().toUpperCase().slice(0, 3);
  return /^[A-Z]{3}$/.test(clean) ? clean : "BRL";
}

function roundMoney(n: number): number {
  return cents(n) / 100;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function estimateNewAtomicChunkCost(items: readonly PreparedRuleApplyItem[]): {
  writes: number;
  ruleReads: number;
} {
  // Base cached reads per batch:
  // 1. entities/{entityId} (ownsEntity)
  // 2. controls/period (periodOpen)
  // 3. bank_accounts/{bankAccountId} (bankAccountExists)
  // 4. chart_of_accounts/{bankLedgerAccountId} (isAnalyticActiveAccount)
  const uniqueImportBatches = new Set<string>();
  const uniqueCounterpartyAccounts = new Set<string>();
  let writes = 0;
  let totalEntries = 0;

  for (const p of items) {
    uniqueImportBatches.add(p.importBatchId);
    for (const accId of p.counterpartyAccountIds) {
      if (accId !== p.bankLedgerAccountId) {
        uniqueCounterpartyAccounts.add(accId);
      }
    }
    totalEntries += p.entries.length;
    const totalLines = p.entries.reduce((acc, e) => acc + e.lines.length, 0);
    // 1 ft_ + entries + lines + 1 match + 2 locks
    writes += 1 + p.entries.length + totalLines + 3;
  }

  // Per-item rule reads:
  // - 1 get(bank_transactions/{bankTxnId}) for financial_transactions create
  // - 2 per journal entry: get/exists(journal_entries/{entryId}) + getAfter(journal_entries/{entryId})
  const ruleReads =
    4 +
    uniqueImportBatches.size +
    uniqueCounterpartyAccounts.size +
    items.length +
    totalEntries * 2;

  return { writes, ruleReads };
}

function estimateExistingPostChunkCost(items: readonly PreparedRuleApplyItem[]): {
  writes: number;
  ruleReads: number;
} {
  // Base cached reads: entities/{e}, controls/period, chart_of_accounts/{bankLedgerId}
  const uniqueCounterpartyAccounts = new Set<string>();
  let writes = 0;
  let totalEntries = 0;

  for (const p of items) {
    for (const accId of p.counterpartyAccountIds) {
      if (accId !== p.bankLedgerAccountId) {
        uniqueCounterpartyAccounts.add(accId);
      }
    }
    totalEntries += p.entries.length;
    const totalLines = p.entries.reduce((acc, e) => acc + e.lines.length, 0);
    // entries + lines + 1 ft_ update (Branch 2)
    writes += p.entries.length + totalLines + 1;
  }

  const ruleReads = 3 + uniqueCounterpartyAccounts.size + totalEntries * 2;
  return { writes, ruleReads };
}

/**
 * Packs prepared items into chunks strictly obeying Firestore's <= 500 writes
 * and <= 20 security-rule document reads limits (with safety margins 450 / 18).
 * Sorting by category + importBatch maximizes Firestore rule-read caching.
 */
export function packRuleApplyChunks(
  items: readonly PreparedRuleApplyItem[],
  mode: "new_atomic" | "existing_classify" | "existing_post" | "existing_reconcile",
): RuleBatchChunk[] {
  if (items.length === 0) return [];

  const sorted = [...items].sort(
    (a, b) =>
      a.categoryId.localeCompare(b.categoryId) ||
      a.importBatchId.localeCompare(b.importBatchId) ||
      a.txnDate.localeCompare(b.txnDate),
  );

  const chunks: RuleBatchChunk[] = [];
  let current: PreparedRuleApplyItem[] = [];

  const computeCost = (list: readonly PreparedRuleApplyItem[]) => {
    if (mode === "new_atomic") return estimateNewAtomicChunkCost(list);
    if (mode === "existing_post") return estimateExistingPostChunkCost(list);
    if (mode === "existing_classify") {
      const writes = list.reduce((acc, p) => acc + 1 + p.staleSplitIds.length, 0);
      // ownsEntity + periodOpen = 2 fixed cached reads
      return { writes, ruleReads: 2 };
    }
    // existing_reconcile: 1 match + 2 locks + 1 ft_ update = 4 writes/item, 2 fixed cached reads
    return { writes: list.length * 4, ruleReads: 2 };
  };

  for (const item of sorted) {
    const candidate = [...current, item];
    const cost = computeCost(candidate);
    if (
      current.length > 0 &&
      (cost.writes > RULE_BATCH_MAX_WRITES || cost.ruleReads > RULE_BATCH_MAX_RULE_READS)
    ) {
      const prevCost = computeCost(current);
      chunks.push({
        items: current,
        estimatedWrites: prevCost.writes,
        estimatedRuleReads: prevCost.ruleReads,
      });
      current = [item];
    } else {
      current = candidate;
    }
  }

  if (current.length > 0) {
    const finalCost = computeCost(current);
    chunks.push({
      items: current,
      estimatedWrites: finalCost.writes,
      estimatedRuleReads: finalCost.ruleReads,
    });
  }

  return chunks;
}

function buildPreparedItems(params: {
  items: readonly RulePreviewItem[];
  bankAccount: BankAccountLike;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  existingSplits: readonly FinancialSplitRecord[];
  policyData: Record<string, string>;
}): {
  prepared: PreparedRuleApplyItem[];
  failed: BatchClassifyResult["failed"];
} {
  const { items, bankAccount, categoriesById, accountsById, existingSplits, policyData } = params;
  const splitsByFinId = new Map<string, string[]>();
  for (const s of existingSplits) {
    const list = splitsByFinId.get(s.financial_transaction_id) ?? [];
    list.push(s.id);
    splitsByFinId.set(s.financial_transaction_id, list);
  }

  const bankLedger = accountsById.get(bankAccount.ledger_account_id);
  const bankDisplayName = clip(bankLedger?.description?.trim() || bankAccount.name, 500);

  const prepared: PreparedRuleApplyItem[] = [];
  const failed: BatchClassifyResult["failed"] = [];

  for (const item of items) {
    const bankTxn = item.row.bankTxn;
    if (!item.eligible || !item.categoryId) {
      failed.push({
        bankTxnId: bankTxn.id,
        description: item.row.description,
        error: item.blockedReason ?? "Item bloqueado para aplicação automática.",
      });
      continue;
    }

    const existingFin = item.row.financial;
    if (existingFin?.accounting_status === "posted") {
      failed.push({
        bankTxnId: bankTxn.id,
        description: item.row.description,
        error: "Este movimento já está contabilizado.",
      });
      continue;
    }
    if (existingFin?.reconciliation_status === "reconciled" || item.row.isReconciled) {
      failed.push({
        bankTxnId: bankTxn.id,
        description: item.row.description,
        error: "Este movimento já está conciliado.",
      });
      continue;
    }

    try {
      const finId = existingFin?.id ?? `ft_${bankTxn.id}`;
      const description =
        clip(item.row.description || bankTxn.original_description, 300) || "Movimento bancário";
      const competenceDate = item.row.competenceDate || bankTxn.txn_date;
      const reference = clipNullable(item.reference ?? item.row.reference, 200);
      const notes = clipNullable(item.row.notes, 500);
      const amount = roundMoney(bankTxn.amount);
      const amountCents = cents(bankTxn.amount);
      const currency = sanitizeCurrency(bankTxn.currency);

      const syntheticFin = {
        id: finId,
        bank_account_id: bankTxn.bank_account_id,
        txn_date: bankTxn.txn_date,
        competence_date: competenceDate,
        description,
        contact_id: item.contactId,
        category_id: item.categoryId,
        reference,
        amount,
        currency,
        classification_status: "classified" as const,
        accounting_status: "pending" as const,
        is_transfer: false,
        has_splits: false,
      };

      const built = buildFinancialJournalLines({
        txn: syntheticFin,
        bankAccount,
        categoriesById,
        accountsById,
        splits: [],
      });

      const plan = schedule(
        built.lines,
        bankTxn.txn_date,
        competenceDate,
        [item.categoryId],
        policyData,
      );
      const idempotencyKey = plan.length === 2 ? newDocId("pair") : `fin_${finId}`;

      const entries: PreparedRuleEntry[] = [];
      const counterpartyAccountSet = new Set<string>();

      for (let idx = 0; idx < plan.length; idx++) {
        const p = plan[idx]!;
        const check = validateJournalEntryLines(p.lines, accountsById);
        if (!check.valid) {
          throw new Error(check.error ?? "Lançamento contábil inválido.");
        }
        if (!p.date || new Date(p.date).toISOString().slice(0, 10) !== p.date) {
          throw new Error("Data contábil inválida.");
        }

        const entryId = newDocId("jrn");
        const entryDesc =
          clip(
            (plan.length === 2 ? (idx ? "Liquidação • " : "Competência • ") : "") +
              description +
              (reference ? ` — ${reference}` : ""),
            300,
          ) || "Lançamento contábil";

        const totalDebit = p.lines.reduce((acc, l) => acc + cents(l.debit), 0) / 100;
        const totalCredit = p.lines.reduce((acc, l) => acc + cents(l.credit), 0) / 100;

        const lines = p.lines.map((line, lineIdx) => {
          counterpartyAccountSet.add(line.account_id);
          const dCents = cents(line.debit);
          const cCents = cents(line.credit);
          return {
            lineId: newDocId("jln"),
            lineNo: lineIdx + 1,
            accountId: line.account_id,
            debit: dCents / 100,
            credit: cCents / 100,
            debitCents: dCents,
            creditCents: cCents,
            memo: clipNullable(line.memo, 240),
            contactId: line.contact_id || null,
            currency: line.currency ? sanitizeCurrency(line.currency) : null,
          };
        });

        entries.push({
          entryId,
          entryDate: p.date,
          description: entryDesc,
          idempotencyKey,
          totalDebit,
          totalCredit,
          lines,
          draftLines: p.lines,
        });
      }

      const liquidation = entries.at(-1)!;
      const bankLine = liquidation.lines.find((l) => l.accountId === bankAccount.ledger_account_id);
      if (!bankLine) {
        throw new Error("Não foi possível localizar a partida bancária do lançamento gerado.");
      }

      const matchId = newDocId("match_cls");
      const matchControl: Control = {
        id: matchId,
        kind: "match",
        name: bankDisplayName,
        date: bankTxn.txn_date,
        amount: amountCents,
        data: {
          bank: bankTxn.id,
          ledger: bankLine.lineId,
          account: bankAccount.id,
          mode: "classify",
        },
      };
      const bankLockControl: Control = {
        id: `lock_${bankTxn.id}`,
        kind: "lock",
        name: "Vínculo",
        date: bankTxn.txn_date,
        amount: 0,
        data: { match: matchId },
      };
      const ledgerLockControl: Control = {
        id: `lock_${bankLine.lineId}`,
        kind: "lock",
        name: "Vínculo",
        date: bankTxn.txn_date,
        amount: 0,
        data: { match: matchId },
      };

      prepared.push({
        item,
        bankTxnId: bankTxn.id,
        importBatchId: bankTxn.batch_id,
        finId,
        existsInFirestore: Boolean(existingFin),
        staleSplitIds: existingFin ? (splitsByFinId.get(finId) ?? []) : [],
        bankAccountId: bankTxn.bank_account_id,
        bankLedgerAccountId: bankAccount.ledger_account_id,
        bankDisplayName,
        categoryId: item.categoryId,
        counterpartyAccountIds: [...counterpartyAccountSet],
        contactId: item.contactId,
        reference,
        txnDate: bankTxn.txn_date,
        competenceDate,
        description,
        notes,
        amount,
        amountCents,
        currency,
        entries,
        liquidationEntryId: liquidation.entryId,
        bankLineId: bankLine.lineId,
        matchControl,
        bankLockControl,
        ledgerLockControl,
      });
    } catch (err) {
      failed.push({
        bankTxnId: bankTxn.id,
        description: item.row.description,
        error: err instanceof Error ? err.message : "Erro ao preparar classificação pela regra.",
      });
    }
  }

  return { prepared, failed };
}

function materializeRecordsForCache(
  entityId: string,
  succeededItems: readonly PreparedRuleApplyItem[],
): Omit<
  BatchClassifyCachePatch,
  "updatedAggMonthControls" | "aggDeltas" | "postedEntryCountDelta"
> {
  const nowIso = new Date().toISOString();
  const financialTransactions: FinancialTransactionRecord[] = [];
  const journalEntries: JournalEntryRecord[] = [];
  const journalEntryLines: JournalEntryLineRecord[] = [];
  const controls: Control[] = [];

  for (const p of succeededItems) {
    financialTransactions.push({
      id: p.finId,
      entity_id: entityId,
      bank_transaction_id: p.bankTxnId,
      bank_account_id: p.bankAccountId,
      txn_date: p.txnDate,
      competence_date: p.competenceDate,
      description: p.description,
      contact_id: p.contactId,
      category_id: p.categoryId,
      reference: p.reference,
      amount: p.amount,
      currency: p.currency,
      classification_status: "classified",
      accounting_status: "posted",
      reconciliation_status: "reconciled",
      is_transfer: false,
      transfer_pair_txn_id: null,
      journal_entry_id: p.liquidationEntryId,
      has_splits: false,
      ignore_reason: null,
      notes: p.notes,
      created_at: p.item.row.financial?.created_at ?? nowIso,
      updated_at: nowIso,
    });

    for (const e of p.entries) {
      journalEntries.push({
        id: e.entryId,
        entity_id: entityId,
        entry_date: e.entryDate,
        description: e.description,
        origin: "financial",
        status: "posted",
        total_debit: e.totalDebit,
        total_credit: e.totalCredit,
        idempotency_key: e.idempotencyKey,
        reversal_of: null,
        reversed_by: null,
        financial_transaction_id: p.finId,
        created_at: nowIso,
        updated_at: nowIso,
      });

      for (const l of e.lines) {
        journalEntryLines.push({
          id: l.lineId,
          entity_id: entityId,
          entry_id: e.entryId,
          line_no: l.lineNo,
          account_id: l.accountId,
          debit: l.debit,
          credit: l.credit,
          memo: l.memo,
          contact_id: l.contactId,
          currency: l.currency,
          created_at: nowIso,
          updated_at: nowIso,
        });
      }
    }

    controls.push(
      { ...p.matchControl, updated: nowIso },
      { ...p.bankLockControl, updated: nowIso },
      { ...p.ledgerLockControl, updated: nowIso },
    );
  }

  return { financialTransactions, journalEntries, journalEntryLines, controls };
}

/**
 * Runs async tasks over a list with bounded concurrency so multiple disjoint
 * Firestore batches execute in parallel without overwhelming the client or rules.
 */
async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      await worker(items[idx]!);
    }
  });
  await Promise.all(workers);
}

export function createFirestoreRuleBatchApplyStore(
  entityId: string,
  ownerId: string,
  cachedPolicy?: Record<string, string>,
): RuleBatchApplyStore {
  return {
    async loadPolicy(): Promise<Record<string, string>> {
      if (cachedPolicy !== undefined) return cachedPolicy;
      const snap = await getDoc(controlRef(entityId, "policy"));
      return (snap.get("data") as Record<string, string> | undefined) ?? {};
    },

    async commitNewAtomicChunk(chunk: RuleBatchChunk): Promise<void> {
      assertOnlineForWrite("aplicar regras em lote");
      const wb = writeBatch(db);
      const common = {
        entityId,
        ownerId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      for (const p of chunk.items) {
        // 1. Create financial_transaction directly in final classified+posted+reconciled state
        wb.set(doc(db, "entities", entityId, "financial_transactions", p.finId), {
          ...common,
          bankTransactionId: p.bankTxnId,
          bankAccountId: p.bankAccountId,
          txnDate: p.txnDate,
          competenceDate: p.competenceDate,
          description: p.description,
          contactId: p.contactId,
          categoryId: p.categoryId,
          reference: p.reference,
          amount: p.amount,
          amountCents: p.amountCents,
          currency: p.currency,
          classificationStatus: "classified",
          accountingStatus: "posted",
          reconciliationStatus: "reconciled",
          isTransfer: false,
          transferPairTxnId: null,
          journalEntryId: p.liquidationEntryId,
          hasSplits: false,
          ignoreReason: null,
          notes: p.notes,
        });

        // 2. Create journal_entries + journal_entry_lines in the exact same batch (satisfies newJournal())
        for (const e of p.entries) {
          wb.set(doc(db, "entities", entityId, "journal_entries", e.entryId), {
            ...common,
            entryDate: e.entryDate,
            description: e.description,
            origin: "financial",
            status: "posted",
            totalDebit: e.totalDebit,
            totalCredit: e.totalCredit,
            idempotencyKey: e.idempotencyKey,
            reversalOf: null,
            reversedBy: null,
            financialTransactionId: p.finId,
          });
          for (const l of e.lines) {
            wb.set(doc(db, "entities", entityId, "journal_entry_lines", l.lineId), {
              ...common,
              entryId: e.entryId,
              lineNo: l.lineNo,
              accountId: l.accountId,
              debit: l.debit,
              credit: l.credit,
              debitCents: l.debitCents,
              creditCents: l.creditCents,
              memo: l.memo,
              contactId: l.contactId,
              currency: l.currency,
            });
          }
        }

        // 3. Create 1:1 match + bank lock + ledger lock controls
        writeControl(wb, entityId, ownerId, p.bankLockControl);
        writeControl(wb, entityId, ownerId, p.ledgerLockControl);
        writeControl(wb, entityId, ownerId, p.matchControl);
      }

      await wb.commit();
    },

    async commitExistingClassifyChunk(chunk: RuleBatchChunk): Promise<void> {
      assertOnlineForWrite("aplicar regras em lote");
      const wb = writeBatch(db);
      for (const p of chunk.items) {
        for (const splitId of p.staleSplitIds) {
          wb.delete(doc(db, "entities", entityId, "financial_splits", splitId));
        }
        // Branch 1 of firestore.rules (while accountingStatus == "pending")
        wb.update(doc(db, "entities", entityId, "financial_transactions", p.finId), {
          categoryId: p.categoryId,
          contactId: p.contactId,
          reference: p.reference,
          classificationStatus: "classified",
          hasSplits: false,
          ignoreReason: null,
          updatedAt: serverTimestamp(),
        });
      }
      await wb.commit();
    },

    async commitExistingPostChunk(chunk: RuleBatchChunk): Promise<void> {
      assertOnlineForWrite("contabilizar movimentos em lote");
      const wb = writeBatch(db);
      const common = {
        entityId,
        ownerId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      for (const p of chunk.items) {
        for (const e of p.entries) {
          wb.set(doc(db, "entities", entityId, "journal_entries", e.entryId), {
            ...common,
            entryDate: e.entryDate,
            description: e.description,
            origin: "financial",
            status: "posted",
            totalDebit: e.totalDebit,
            totalCredit: e.totalCredit,
            idempotencyKey: e.idempotencyKey,
            reversalOf: null,
            reversedBy: null,
            financialTransactionId: p.finId,
          });
          for (const l of e.lines) {
            wb.set(doc(db, "entities", entityId, "journal_entry_lines", l.lineId), {
              ...common,
              entryId: e.entryId,
              lineNo: l.lineNo,
              accountId: l.accountId,
              debit: l.debit,
              credit: l.credit,
              debitCents: l.debitCents,
              creditCents: l.creditCents,
              memo: l.memo,
              contactId: l.contactId,
              currency: l.currency,
            });
          }
        }
        // Branch 2 of firestore.rules
        wb.update(doc(db, "entities", entityId, "financial_transactions", p.finId), {
          classificationStatus: "classified",
          accountingStatus: "posted",
          journalEntryId: p.liquidationEntryId,
          updatedAt: serverTimestamp(),
        });
      }
      await wb.commit();
    },

    async commitExistingReconcileChunk(chunk: RuleBatchChunk): Promise<void> {
      assertOnlineForWrite("conciliar movimentos em lote");
      const wb = writeBatch(db);
      for (const p of chunk.items) {
        writeControl(wb, entityId, ownerId, p.bankLockControl);
        writeControl(wb, entityId, ownerId, p.ledgerLockControl);
        writeControl(wb, entityId, ownerId, p.matchControl);
        // Branch 3 of firestore.rules
        wb.update(doc(db, "entities", entityId, "financial_transactions", p.finId), {
          reconciliationStatus: "reconciled",
          updatedAt: serverTimestamp(),
        });
      }
      await wb.commit();
    },

    async applyAggregatesAndAudit(params): Promise<Control[]> {
      assertOnlineForWrite("atualizar saldos e auditoria");
      const deltas = buildDeltasFromDraftEntries(params.postedForAgg, 1);
      const [aggControls] = await Promise.all([
        safeApplyMonthlyAggregateDeltas(entityId, ownerId, deltas, params.postedForAgg.length),
        (async () => {
          const wb = writeBatch(db);
          audit(wb, entityId, ownerId, params.auditTitle, params.auditDetails);
          await wb.commit();
        })(),
      ]);
      return aggControls ?? [];
    },
  };
}

/**
 * Executes rule application in dynamically packed Firestore batches respecting both
 * the 500-write and 20-rule-read limits, with bounded parallelism, partial-failure
 * resilience, a single monthly-aggregate + audit commit at the end, and full cache
 * patch payload returned for 0 post-run Firestore re-reads.
 */
export async function executeRuleBatchApply(
  store: RuleBatchApplyStore,
  params: {
    entityId: string;
    items: readonly RulePreviewItem[];
    bankAccount: BankAccountLike;
    categoriesById: Map<string, CategoryLike>;
    accountsById: Map<string, ChartAccountLike>;
    existingSplits: readonly FinancialSplitRecord[];
    concurrency?: number | undefined;
    yieldBetweenChunks?: boolean | undefined;
    onProgress?: ((progress: BatchClassifyProgress) => void) | undefined;
  },
): Promise<BatchClassifyResult> {
  const {
    entityId,
    items,
    bankAccount,
    categoriesById,
    accountsById,
    existingSplits,
    concurrency = RULE_BATCH_CONCURRENCY,
    yieldBetweenChunks = true,
    onProgress,
  } = params;

  const total = items.length;
  if (total === 0) {
    return {
      succeeded: 0,
      failed: [],
      patch: {
        financialTransactions: [],
        journalEntries: [],
        journalEntryLines: [],
        controls: [],
        updatedAggMonthControls: [],
        aggDeltas: [],
        postedEntryCountDelta: 0,
        deletedSplitIds: [],
      },
    };
  }

  onProgress?.({
    current: 0,
    total,
    label: `Preparando ${total} movimento(s) para gravação em lote...`,
  });

  const policyData = await store.loadPolicy();
  const { prepared, failed } = buildPreparedItems({
    items,
    bankAccount,
    categoriesById,
    accountsById,
    existingSplits,
    policyData,
  });

  let processedCount = failed.length;
  const succeededItems: PreparedRuleApplyItem[] = [];

  const emitProgress = async (phaseLabel: string) => {
    onProgress?.({
      current: Math.min(processedCount, total),
      total,
      label: `${phaseLabel} (${Math.min(processedCount, total)} de ${total})`,
    });
    if (yieldBetweenChunks) {
      await yieldToUi();
    }
  };

  // Split into brand-new financial_transactions (1-step atomic batch) vs already-existing pending docs
  const newItems = prepared.filter((p) => !p.existsInFirestore);
  const existingItems = prepared.filter((p) => p.existsInFirestore);

  // Path 1: Brand-new items — 1 atomic batch per chunk (ft_ + journal + lines + match + locks)
  const newChunks = packRuleApplyChunks(newItems, "new_atomic");
  await runWithConcurrency(newChunks, concurrency, async (chunk) => {
    try {
      await store.commitNewAtomicChunk(chunk);
      succeededItems.push(...chunk.items);
      processedCount += chunk.items.length;
      await emitProgress("Aplicando regras em lote");
    } catch (chunkErr) {
      // If a multi-item chunk failed (e.g., 1 item modified concurrently), isolate item-by-item
      // so the other healthy items in the same chunk still succeed without aborting the batch.
      if (chunk.items.length > 1) {
        for (const single of chunk.items) {
          const singleChunk = packRuleApplyChunks([single], "new_atomic")[0]!;
          try {
            await store.commitNewAtomicChunk(singleChunk);
            succeededItems.push(single);
          } catch (singleErr) {
            failed.push({
              bankTxnId: single.bankTxnId,
              description: single.description,
              error: singleErr instanceof Error ? singleErr.message : "Erro ao aplicar regra.",
            });
          } finally {
            processedCount += 1;
          }
        }
        await emitProgress("Aplicando regras em lote");
      } else {
        const single = chunk.items[0]!;
        failed.push({
          bankTxnId: single.bankTxnId,
          description: single.description,
          error: chunkErr instanceof Error ? chunkErr.message : "Erro ao aplicar regra.",
        });
        processedCount += 1;
        await emitProgress("Aplicando regras em lote");
      }
    }
  });

  // Path 2: Already-existing pending financial_transactions — 3-phase batched updates respecting rules
  if (existingItems.length > 0) {
    const classifiedOk: PreparedRuleApplyItem[] = [];
    const classifyChunks = packRuleApplyChunks(existingItems, "existing_classify");
    await runWithConcurrency(classifyChunks, concurrency, async (chunk) => {
      try {
        await store.commitExistingClassifyChunk(chunk);
        classifiedOk.push(...chunk.items);
      } catch (chunkErr) {
        if (chunk.items.length > 1) {
          for (const single of chunk.items) {
            const singleChunk = packRuleApplyChunks([single], "existing_classify")[0]!;
            try {
              await store.commitExistingClassifyChunk(singleChunk);
              classifiedOk.push(single);
            } catch (singleErr) {
              failed.push({
                bankTxnId: single.bankTxnId,
                description: single.description,
                error:
                  singleErr instanceof Error ? singleErr.message : "Erro ao classificar movimento.",
              });
              processedCount += 1;
            }
          }
        } else {
          const single = chunk.items[0]!;
          failed.push({
            bankTxnId: single.bankTxnId,
            description: single.description,
            error: chunkErr instanceof Error ? chunkErr.message : "Erro ao classificar movimento.",
          });
          processedCount += 1;
        }
      }
    });

    const postedOk: PreparedRuleApplyItem[] = [];
    const postChunks = packRuleApplyChunks(classifiedOk, "existing_post");
    await runWithConcurrency(postChunks, concurrency, async (chunk) => {
      try {
        await store.commitExistingPostChunk(chunk);
        postedOk.push(...chunk.items);
      } catch (chunkErr) {
        if (chunk.items.length > 1) {
          for (const single of chunk.items) {
            const singleChunk = packRuleApplyChunks([single], "existing_post")[0]!;
            try {
              await store.commitExistingPostChunk(singleChunk);
              postedOk.push(single);
            } catch (singleErr) {
              failed.push({
                bankTxnId: single.bankTxnId,
                description: single.description,
                error:
                  singleErr instanceof Error
                    ? singleErr.message
                    : "Erro ao contabilizar movimento.",
              });
              processedCount += 1;
            }
          }
        } else {
          const single = chunk.items[0]!;
          failed.push({
            bankTxnId: single.bankTxnId,
            description: single.description,
            error: chunkErr instanceof Error ? chunkErr.message : "Erro ao contabilizar movimento.",
          });
          processedCount += 1;
        }
      }
    });

    const reconcileChunks = packRuleApplyChunks(postedOk, "existing_reconcile");
    await runWithConcurrency(reconcileChunks, concurrency, async (chunk) => {
      try {
        await store.commitExistingReconcileChunk(chunk);
        succeededItems.push(...chunk.items);
        processedCount += chunk.items.length;
        await emitProgress("Aplicando regras em lote");
      } catch (chunkErr) {
        if (chunk.items.length > 1) {
          for (const single of chunk.items) {
            const singleChunk = packRuleApplyChunks([single], "existing_reconcile")[0]!;
            try {
              await store.commitExistingReconcileChunk(singleChunk);
              succeededItems.push(single);
            } catch (singleErr) {
              failed.push({
                bankTxnId: single.bankTxnId,
                description: single.description,
                error:
                  singleErr instanceof Error ? singleErr.message : "Erro ao conciliar movimento.",
              });
            } finally {
              processedCount += 1;
            }
          }
          await emitProgress("Aplicando regras em lote");
        } else {
          const single = chunk.items[0]!;
          failed.push({
            bankTxnId: single.bankTxnId,
            description: single.description,
            error: chunkErr instanceof Error ? chunkErr.message : "Erro ao conciliar movimento.",
          });
          processedCount += 1;
          await emitProgress("Aplicando regras em lote");
        }
      }
    });
  }

  // Final single aggregate update + single consolidated audit log
  const postedForAgg: PostedDraftEntryForDelta[] = [];
  for (const p of succeededItems) {
    for (const e of p.entries) {
      postedForAgg.push({
        entryDate: e.entryDate,
        origin: "financial",
        lines: e.draftLines,
      });
    }
  }

  let updatedAggMonthControls: Control[] = [];
  if (succeededItems.length > 0) {
    onProgress?.({
      current: total,
      total,
      label: `Atualizando saldos e auditoria (${succeededItems.length} de ${total})...`,
    });
    const bankLabel = succeededItems[0]!.bankDisplayName;
    updatedAggMonthControls = await store.applyAggregatesAndAudit({
      postedForAgg,
      auditTitle: "Aplicação de regras em lote",
      auditDetails: {
        banco: bankLabel.slice(0, 120),
        processados: String(succeededItems.length),
        falhas: String(failed.length),
        lancamentos: String(postedForAgg.length),
      },
    });
  }

  const materialized = materializeRecordsForCache(entityId, succeededItems);
  const aggDeltas = buildDeltasFromDraftEntries(postedForAgg, 1);
  const deletedSplitIds = succeededItems.flatMap((p) => p.staleSplitIds);

  onProgress?.({ current: total, total, label: "Concluído." });

  return {
    succeeded: succeededItems.length,
    failed,
    patch: {
      ...materialized,
      updatedAggMonthControls,
      aggDeltas,
      postedEntryCountDelta: postedForAgg.length,
      deletedSplitIds,
    },
  };
}
