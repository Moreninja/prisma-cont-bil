import {
  compileClassificationRules,
  detectTransferPairs,
  findCompiledMatchingRule,
  type BankAccountLike,
  type CategoryLike,
  type ChartAccountLike,
  type FinancialTxnLike,
} from "./accounting";
import { formatDate, normalizeText } from "./format";
import { compileSearchQuery, matchesSearchQuery } from "./amount-search";
import { cents } from "./posting";
import type { BankTransactionRecord } from "@/integrations/firebase/db";
import type {
  ClassificationRuleRecord,
  FinancialSplitRecord,
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";

export type ReconciliationStatementFilter = "pending" | "classified" | "reconciled" | "ignored";

export type CounterpartCategoryStatus =
  "explicit" | "splits" | "transfer" | "derived_unique" | "ambiguous_multiple" | "unmapped";

export interface ReconciledCounterpartSummary {
  matchedEntryIds: string[];
  matchedEntryId: string | null;
  matchedEntryDate: string | null;
  matchedEntryDescription: string | null;
  matchedEntryMemo: string | null;
  matchedEntryOrigin: JournalEntryRecord["origin"] | null;
  matchedEntryStatus: JournalEntryRecord["status"] | null;
  counterpartAccountIds: string[];
  counterpartAccountLabel: string | null;
  counterpartCategoryId: string | null;
  counterpartCategoryName: string | null;
  counterpartCategoryStatus: CounterpartCategoryStatus | null;
  reconciliationWarning: string | null;
}

export interface ReconciliationStatementRow {
  bankTxn: BankTransactionRecord;
  financial: FinancialTransactionRecord | null;
  splits: FinancialSplitRecord[];
  activeMatch: Control | null;
  hasActiveTitlePayment: boolean;
  amountCents: number;
  categoryId: string | null;
  categoryName: string | null;
  ledgerAccountLabel: string | null;
  matchedEntryId: string | null;
  matchedEntryDate: string | null;
  matchedEntryDescription: string | null;
  matchedEntryMemo: string | null;
  matchedEntryOrigin: JournalEntryRecord["origin"] | null;
  matchedEntryStatus: JournalEntryRecord["status"] | null;
  counterpartAccountLabel: string | null;
  counterpartCategoryName: string | null;
  counterpartCategoryStatus: CounterpartCategoryStatus | null;
  reconciliationWarning: string | null;
  contactId: string | null;
  reference: string | null;
  competenceDate: string;
  description: string;
  notes: string | null;
  isIgnored: boolean;
  isReconciled: boolean;
  isClassified: boolean;
  isPosted: boolean;
  isPending: boolean;
  isLegacyPendingPost: boolean;
  isTransfer: boolean;
  hasSplits: boolean;
  matchMode: "classify" | "transfer" | "auto" | "manual" | null;
  suggestedCategoryId: string | null;
  suggestedCategoryName: string | null;
  closedReason: string | null;
  canClassify: boolean;
  canIgnore: boolean;
  canUndoClassification: boolean;
}

export interface StatementFilterCounts {
  pending: number;
  classified: number;
  reconciled: number;
  ignored: number;
  total: number;
}

export interface RulePreviewItem {
  row: ReconciliationStatementRow;
  rule: ClassificationRuleRecord;
  categoryId: string | null;
  categoryName: string | null;
  ledgerAccountLabel: string | null;
  contactId: string | null;
  reference: string | null;
  blockedReason: string | null;
  eligible: boolean;
}

export interface RuleApplicationPreview {
  items: RulePreviewItem[];
  eligibleItems: RulePreviewItem[];
  blockedItems: RulePreviewItem[];
  eligibleCount: number;
  blockedCount: number;
  evaluatedCount: number;
  unmatchedCount: number;
  totalAbsCents: number;
}

export interface BankTransferPairCandidate {
  key: string;
  outgoing: FinancialTxnLike;
  incoming: FinancialTxnLike;
  outgoingBankTxn: BankTransactionRecord | null;
  incomingBankTxn: BankTransactionRecord | null;
  outgoingFinancial: FinancialTransactionRecord | null;
  incomingFinancial: FinancialTransactionRecord | null;
  outgoingBank: BankAccountLike;
  incomingBank: BankAccountLike;
  amount: number;
  amountCents: number;
  daysDiff: number;
  closedReason: string | null;
}

export interface UndoClassificationBlocker {
  kind: "closed_period" | "title_linked" | "not_classified";
  message: string;
}

export interface UndoClassificationPlan {
  canUndo: boolean;
  blockers: UndoClassificationBlocker[];
  financial: FinancialTransactionRecord | null;
  counterpartyFinancial: FinancialTransactionRecord | null;
  targetEntryIds: string[];
  activeMatches: Control[];
  isTransfer: boolean;
  hasJournalEntry: boolean;
}

export function substituteReferenceTokens(
  template: string | null | undefined,
  txnDate: string,
): string | null {
  if (!template) return null;
  const trimmed = template.trim();
  if (!trimmed) return null;
  const parts = /^(\d{4})-(\d{2})-\d{2}$/.exec(txnDate);
  if (!parts) return trimmed;
  return trimmed.replace(/MM\/AAAA/gi, `${parts[2]}/${parts[1]}`);
}

export function computeHistoricalCategorySuggestions(params: {
  financial: readonly FinancialTransactionRecord[];
  categoriesById: Map<string, CategoryLike>;
}): Map<string, string> {
  const { financial, categoriesById } = params;
  const byKey = new Map<string, Set<string>>();

  for (const f of financial) {
    if (!f.category_id || f.has_splits || f.is_transfer || f.classification_status === "ignored") {
      continue;
    }
    const cat = categoriesById.get(f.category_id);
    if (!cat || !cat.is_active) continue;
    const normDesc = normalizeText(f.description);
    if (!normDesc) continue;
    const sign = f.amount >= 0 ? "in" : "out";
    const key = `${sign}:${normDesc}`;
    const set = byKey.get(key) ?? new Set<string>();
    set.add(f.category_id);
    byKey.set(key, set);
  }

  const unique = new Map<string, string>();
  for (const [key, cats] of byKey.entries()) {
    if (cats.size === 1) {
      unique.set(key, [...cats][0]!);
    }
  }
  return unique;
}

/**
 * Resolves the real accounting counterpart (ledger account(s), derived category, matched entry
 * history/memo, and read-only integrity warning) for a reconciled bank statement item or match
 * control. Never mutates persisted data.
 */
export function resolveReconciledCounterpart(params: {
  bankLedgerAccountId?: string | null | undefined;
  activeMatch: Control | null;
  financial?: FinancialTransactionRecord | null | undefined;
  splits?: readonly FinancialSplitRecord[] | undefined;
  categoriesById: ReadonlyMap<string, CategoryLike>;
  activeCategoriesByLedgerAccountId?: ReadonlyMap<string, readonly CategoryLike[]> | undefined;
  accountsById: ReadonlyMap<string, ChartAccountLike>;
  journalEntriesById?: ReadonlyMap<string, JournalEntryRecord> | undefined;
  journalLinesById?: ReadonlyMap<string, JournalEntryLineRecord> | undefined;
  journalLinesByEntryId?: ReadonlyMap<string, readonly JournalEntryLineRecord[]> | undefined;
  duplicateMatchWarning?: string | null | undefined;
}): ReconciledCounterpartSummary {
  const {
    bankLedgerAccountId,
    activeMatch,
    financial,
    splits = [],
    categoriesById,
    activeCategoriesByLedgerAccountId,
    accountsById,
    journalEntriesById,
    journalLinesById,
    journalLinesByEntryId,
    duplicateMatchWarning,
  } = params;

  const empty: ReconciledCounterpartSummary = {
    matchedEntryIds: [],
    matchedEntryId: null,
    matchedEntryDate: null,
    matchedEntryDescription: null,
    matchedEntryMemo: null,
    matchedEntryOrigin: null,
    matchedEntryStatus: null,
    counterpartAccountIds: [],
    counterpartAccountLabel: null,
    counterpartCategoryId: null,
    counterpartCategoryName: null,
    counterpartCategoryStatus: null,
    reconciliationWarning: duplicateMatchWarning ?? null,
  };

  const matchLedgerIds = activeMatch ? splitCsvIds(activeMatch.data["ledger"]) : [];
  const hasLedgerLookup = Boolean(journalLinesById && journalEntriesById);
  const warnings: string[] = [];
  if (duplicateMatchWarning) warnings.push(duplicateMatchWarning);

  const matchedEntryIdSet = new Set<string>();
  const matchedLedgerLines: JournalEntryLineRecord[] = [];
  let missingLedgerLineCount = 0;

  if (matchLedgerIds.length > 0 && journalLinesById) {
    for (const lid of matchLedgerIds) {
      const line = journalLinesById.get(lid);
      if (line) {
        matchedLedgerLines.push(line);
        matchedEntryIdSet.add(line.entry_id);
      } else {
        missingLedgerLineCount += 1;
      }
    }
  }

  if (matchedEntryIdSet.size === 0 && financial?.journal_entry_id) {
    matchedEntryIdSet.add(financial.journal_entry_id);
  }

  const matchedEntryIds = [...matchedEntryIdSet];

  if (
    !activeMatch &&
    financial?.reconciliation_status === "reconciled" &&
    matchedEntryIds.length === 0
  ) {
    warnings.push("Marcado como conciliado sem vínculo de conciliação ativo.");
    return { ...empty, reconciliationWarning: warnings.join(" ") };
  }

  if (hasLedgerLookup && matchLedgerIds.length > 0 && missingLedgerLineCount > 0) {
    warnings.push("Vínculo aponta para partida contábil ausente ou excluída.");
  }

  const matchedEntries: JournalEntryRecord[] = [];
  if (journalEntriesById) {
    for (const eid of matchedEntryIds) {
      const entry = journalEntriesById.get(eid);
      if (entry) matchedEntries.push(entry);
    }
  }

  if (hasLedgerLookup && matchedEntryIds.length > 0 && matchedEntries.length === 0) {
    warnings.push("Lançamento contábil vinculado não encontrado.");
  }

  const primaryEntry = matchedEntries[0] ?? null;

  for (const entry of matchedEntries) {
    if (entry.status === "reversed" || entry.origin === "reversal") {
      warnings.push("Conciliado com lançamento estornado ou de estorno — revise este vínculo.");
      break;
    }
    if (entry.status === "draft") {
      warnings.push("Conciliado com lançamento em rascunho.");
      break;
    }
  }

  // Collect counterpart lines (lines on matched entries whose account differs from the bank account)
  const matchedLineIdSet = new Set(matchLedgerIds);
  const counterpartLines: JournalEntryLineRecord[] = [];
  let inspectedAnyEntryLines = false;

  if (journalLinesByEntryId) {
    for (const eid of matchedEntryIds) {
      const entryLines = journalLinesByEntryId.get(eid);
      if (!entryLines || entryLines.length === 0) continue;
      inspectedAnyEntryLines = true;
      for (const l of entryLines) {
        if (bankLedgerAccountId) {
          if (l.account_id !== bankLedgerAccountId) counterpartLines.push(l);
        } else if (!matchedLineIdSet.has(l.id)) {
          counterpartLines.push(l);
        }
      }
    }
  }

  if (inspectedAnyEntryLines && counterpartLines.length === 0 && matchedEntries.length > 0) {
    warnings.push("Lançamento casado sem contrapartida externa à conta bancária.");
  }

  const counterpartAccountIdSet = new Set<string>();
  const counterpartAccountLabels: string[] = [];
  for (const l of counterpartLines) {
    if (counterpartAccountIdSet.has(l.account_id)) continue;
    counterpartAccountIdSet.add(l.account_id);
    const acc = accountsById.get(l.account_id);
    counterpartAccountLabels.push(acc ? `${acc.code} ${acc.description}` : l.account_id);
  }
  const counterpartAccountIds = [...counterpartAccountIdSet];
  let counterpartAccountLabel: string | null = null;
  if (counterpartAccountLabels.length === 1) {
    counterpartAccountLabel = counterpartAccountLabels[0]!;
  } else if (counterpartAccountLabels.length > 1) {
    const shown = counterpartAccountLabels.slice(0, 2).join(", ");
    const remaining = counterpartAccountLabels.length - 2;
    counterpartAccountLabel = remaining > 0 ? `${shown} (+${remaining})` : shown;
  }

  // Resolve category with clear precedence:
  // 1) Explicit financial category_id  2) Splits  3) Transfer  4) Derived from counterpart account
  let counterpartCategoryId: string | null = null;
  let counterpartCategoryName: string | null = null;
  let counterpartCategoryStatus: CounterpartCategoryStatus | null = null;

  const explicitCategoryId = financial && !financial.has_splits ? financial.category_id : null;
  const explicitCat = explicitCategoryId ? (categoriesById.get(explicitCategoryId) ?? null) : null;

  if (financial?.has_splits && splits.length > 0) {
    counterpartCategoryName = `Rateio (${splits.length} categorias)`;
    counterpartCategoryStatus = "splits";
  } else if (explicitCat) {
    counterpartCategoryId = explicitCat.id;
    counterpartCategoryName = explicitCat.name;
    counterpartCategoryStatus = "explicit";
  } else if (financial?.is_transfer) {
    counterpartCategoryName = "Transferência entre contas";
    counterpartCategoryStatus = "transfer";
  } else if (counterpartAccountIds.length > 0) {
    const lookupActiveForAccount = (accountId: string): readonly CategoryLike[] => {
      if (activeCategoriesByLedgerAccountId) {
        return activeCategoriesByLedgerAccountId.get(accountId) ?? [];
      }
      const list: CategoryLike[] = [];
      for (const c of categoriesById.values()) {
        if (c.is_active && c.ledger_account_id === accountId) list.push(c);
      }
      return list;
    };

    if (counterpartAccountIds.length === 1) {
      const candidates = lookupActiveForAccount(counterpartAccountIds[0]!);
      if (candidates.length === 1) {
        counterpartCategoryId = candidates[0]!.id;
        counterpartCategoryName = candidates[0]!.name;
        counterpartCategoryStatus = "derived_unique";
      } else if (candidates.length > 1) {
        counterpartCategoryName = "Múltiplas categorias";
        counterpartCategoryStatus = "ambiguous_multiple";
      } else {
        counterpartCategoryName = "Sem categoria vinculada";
        counterpartCategoryStatus = "unmapped";
      }
    } else {
      const derivedNames = new Set<string>();
      for (const accId of counterpartAccountIds) {
        const candidates = lookupActiveForAccount(accId);
        if (candidates.length === 1) {
          derivedNames.add(candidates[0]!.name);
        }
      }
      if (derivedNames.size === 1) {
        counterpartCategoryName = [...derivedNames][0]!;
        counterpartCategoryStatus = "derived_unique";
      } else if (derivedNames.size > 1) {
        const arr = [...derivedNames];
        counterpartCategoryName =
          arr.length <= 2 ? arr.join(", ") : `${arr.slice(0, 2).join(", ")} (+${arr.length - 2})`;
        counterpartCategoryStatus = "ambiguous_multiple";
      } else {
        counterpartCategoryName = "Sem categoria vinculada";
        counterpartCategoryStatus = "unmapped";
      }
    }
  }

  // Matched entry history (description + distinct memo)
  let matchedEntryDescription: string | null = null;
  if (matchedEntries.length === 1) {
    matchedEntryDescription = primaryEntry!.description?.trim() || null;
  } else if (matchedEntries.length > 1) {
    const uniqueDescs = [
      ...new Set(matchedEntries.map((e) => e.description?.trim()).filter(Boolean)),
    ] as string[];
    if (uniqueDescs.length === 1) {
      matchedEntryDescription = `${uniqueDescs[0]!} (${matchedEntries.length} lançamentos)`;
    } else if (uniqueDescs.length > 1) {
      matchedEntryDescription = `${uniqueDescs[0]!} (+${uniqueDescs.length - 1})`;
    }
  }

  const candidateMemos = [
    ...counterpartLines.map((l) => l.memo?.trim()),
    ...matchedLedgerLines.map((l) => l.memo?.trim()),
  ].filter((m): m is string => Boolean(m));
  const uniqueMemos = [...new Set(candidateMemos)].filter((m) => m !== matchedEntryDescription);
  const matchedEntryMemo = uniqueMemos.length > 0 ? uniqueMemos.slice(0, 2).join(" · ") : null;

  return {
    matchedEntryIds,
    matchedEntryId: primaryEntry?.id ?? matchedEntryIds[0] ?? null,
    matchedEntryDate: primaryEntry?.entry_date ?? null,
    matchedEntryDescription,
    matchedEntryMemo,
    matchedEntryOrigin: primaryEntry?.origin ?? null,
    matchedEntryStatus: primaryEntry?.status ?? null,
    counterpartAccountIds,
    counterpartAccountLabel,
    counterpartCategoryId,
    counterpartCategoryName,
    counterpartCategoryStatus,
    reconciliationWarning: warnings.length > 0 ? warnings.join(" ") : null,
  };
}

export function buildUnifiedStatementRows(params: {
  bankId: string;
  bankLedgerAccountId?: string | null | undefined;
  bankTransactions: readonly BankTransactionRecord[];
  financial: readonly FinancialTransactionRecord[];
  splits: readonly FinancialSplitRecord[];
  controls: readonly Control[];
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  journalEntriesById?: ReadonlyMap<string, JournalEntryRecord> | undefined;
  journalLinesById?: ReadonlyMap<string, JournalEntryLineRecord> | undefined;
  journalLinesByEntryId?: ReadonlyMap<string, readonly JournalEntryLineRecord[]> | undefined;
  periodStart: string;
  periodEnd: string;
  closedUntil: string;
}): {
  rows: ReconciliationStatementRow[];
  counts: StatementFilterCounts;
} {
  const {
    bankId,
    bankLedgerAccountId,
    bankTransactions,
    financial,
    splits,
    controls,
    categoriesById,
    accountsById,
    journalEntriesById,
    journalLinesById,
    journalLinesByEntryId,
    periodStart,
    periodEnd,
    closedUntil,
  } = params;

  const activeMatches = controls.filter((c) => c.kind === "match" && !c.data["undone"]);
  const matchByBankTxnId = new Map<string, Control>();
  const matchCountByBankTxnId = new Map<string, number>();
  const matchCountByLedgerLineId = new Map<string, number>();
  for (const m of activeMatches) {
    const bankIds = splitCsvIds(m.data["bank"]);
    const ledgerIds = splitCsvIds(m.data["ledger"]);
    for (const id of bankIds) {
      matchCountByBankTxnId.set(id, (matchCountByBankTxnId.get(id) ?? 0) + 1);
      if (!matchByBankTxnId.has(id)) matchByBankTxnId.set(id, m);
    }
    for (const lid of ledgerIds) {
      matchCountByLedgerLineId.set(lid, (matchCountByLedgerLineId.get(lid) ?? 0) + 1);
    }
  }

  // Pre-index active categories by ledger account ID for O(1) counterpart category lookup
  const activeCategoriesByLedgerAccountId = new Map<string, CategoryLike[]>();
  for (const cat of categoriesById.values()) {
    if (!cat.is_active) continue;
    const list = activeCategoriesByLedgerAccountId.get(cat.ledger_account_id) ?? [];
    list.push(cat);
    activeCategoriesByLedgerAccountId.set(cat.ledger_account_id, list);
  }

  const activePaidFinIds = new Set<string>();
  for (const c of controls) {
    if (c.kind === "paid" && c.data["cancelled"] !== "1") {
      const finId = c.data["movement"] || (c.id.startsWith("paid_") ? c.id.slice(5) : "");
      if (finId) activePaidFinIds.add(finId);
    }
  }

  const finByBankTxnId = new Map<string, FinancialTransactionRecord>();
  for (const f of financial) {
    if (f.bank_transaction_id) {
      finByBankTxnId.set(f.bank_transaction_id, f);
    }
  }

  const splitsByFinId = new Map<string, FinancialSplitRecord[]>();
  for (const s of splits) {
    const list = splitsByFinId.get(s.financial_transaction_id) ?? [];
    list.push(s);
    splitsByFinId.set(s.financial_transaction_id, list);
  }

  const suggestions = computeHistoricalCategorySuggestions({ financial, categoriesById });

  const eligibleBankTxns = bankTransactions.filter(
    (t) =>
      t.bank_account_id === bankId &&
      t.txn_date >= periodStart &&
      t.txn_date <= periodEnd &&
      t.processing_status !== "ignored" &&
      t.processing_status !== "duplicate",
  );

  const rows: ReconciliationStatementRow[] = eligibleBankTxns.map((bankTxn) => {
    const fin = finByBankTxnId.get(bankTxn.id) ?? null;
    const rowSplits = fin ? (splitsByFinId.get(fin.id) ?? []) : [];
    const activeMatch = matchByBankTxnId.get(bankTxn.id) ?? null;
    const hasActiveTitlePayment = fin ? activePaidFinIds.has(fin.id) : false;

    const isIgnored = fin?.classification_status === "ignored";
    const isReconciled =
      !isIgnored && (Boolean(activeMatch) || fin?.reconciliation_status === "reconciled");
    const isPosted = !isIgnored && fin?.accounting_status === "posted";
    const isTransfer = Boolean(fin?.is_transfer);
    const hasSplits = Boolean(fin?.has_splits && rowSplits.length > 0);
    const isClassified =
      !isIgnored &&
      Boolean(
        fin &&
        (fin.accounting_status === "posted" ||
          fin.classification_status === "classified" ||
          fin.category_id ||
          fin.has_splits ||
          fin.is_transfer),
      );
    const isLegacyPendingPost = isClassified && !isPosted;
    const isPending = !isIgnored && !isReconciled && !isClassified;

    const duplicateBankMatch = (matchCountByBankTxnId.get(bankTxn.id) ?? 0) > 1;
    const duplicateLedgerMatch = activeMatch
      ? splitCsvIds(activeMatch.data["ledger"]).some(
          (lid) => (matchCountByLedgerLineId.get(lid) ?? 0) > 1,
        )
      : false;
    const duplicateMatchWarning =
      duplicateBankMatch || duplicateLedgerMatch
        ? "Mais de uma conciliação ativa referencia este mesmo item ou partida contábil."
        : null;

    const counterpart = isReconciled
      ? resolveReconciledCounterpart({
          bankLedgerAccountId,
          activeMatch,
          financial: fin,
          splits: rowSplits,
          categoriesById,
          activeCategoriesByLedgerAccountId,
          accountsById,
          journalEntriesById,
          journalLinesById,
          journalLinesByEntryId,
          duplicateMatchWarning,
        })
      : null;

    const categoryId = fin && !fin.has_splits ? fin.category_id : null;
    const cat = categoryId ? (categoriesById.get(categoryId) ?? null) : null;
    const ledgerAcc = cat ? (accountsById.get(cat.ledger_account_id) ?? null) : null;

    let categoryName: string | null = null;
    let ledgerAccountLabel: string | null = null;
    if (isTransfer) {
      categoryName = "Transferência entre contas";
      ledgerAccountLabel = counterpart?.counterpartAccountLabel ?? "Transferência interna";
    } else if (hasSplits) {
      categoryName = `Rateio (${rowSplits.length} categorias)`;
      ledgerAccountLabel =
        counterpart?.counterpartAccountLabel ??
        rowSplits
          .map((s) => categoriesById.get(s.category_id)?.name ?? "Categoria")
          .slice(0, 3)
          .join(", ");
    } else if (cat) {
      categoryName = cat.name;
      ledgerAccountLabel =
        counterpart?.counterpartAccountLabel ??
        (ledgerAcc ? `${ledgerAcc.code} ${ledgerAcc.description}` : null);
    } else if (counterpart) {
      if (counterpart.counterpartCategoryStatus === "derived_unique") {
        categoryName = counterpart.counterpartCategoryName;
      }
      ledgerAccountLabel = counterpart.counterpartAccountLabel;
    }

    const description = fin?.description || bankTxn.original_description;
    const competenceDate = fin?.competence_date || bankTxn.txn_date;
    const reference = fin?.reference ?? bankTxn.original_history ?? null;

    let closedReason: string | null = null;
    if (closedUntil) {
      if (bankTxn.txn_date <= closedUntil) {
        closedReason = `Data do extrato em período encerrado (até ${formatDate(closedUntil)})`;
      } else if (fin && (fin.txn_date <= closedUntil || fin.competence_date <= closedUntil)) {
        closedReason = `Competência/data em período encerrado (até ${formatDate(closedUntil)})`;
      }
    }

    const sign = bankTxn.amount >= 0 ? "in" : "out";
    const suggestionKey = `${sign}:${normalizeText(description)}`;
    const suggestedCategoryId = isPending ? (suggestions.get(suggestionKey) ?? null) : null;
    const suggestedCategoryName = suggestedCategoryId
      ? (categoriesById.get(suggestedCategoryId)?.name ?? null)
      : null;

    const rawMode = activeMatch?.data["mode"];
    const matchMode: ReconciliationStatementRow["matchMode"] = activeMatch
      ? rawMode === "classify" || rawMode === "transfer" || rawMode === "auto"
        ? rawMode
        : "manual"
      : null;

    const canClassify =
      !isIgnored && !isReconciled && (!fin || fin.accounting_status === "pending") && !closedReason;
    const canIgnore =
      !isIgnored && !isReconciled && !isPosted && !hasActiveTitlePayment && !closedReason;
    const canUndoClassification = isClassified && !hasActiveTitlePayment;

    return {
      bankTxn,
      financial: fin,
      splits: rowSplits,
      activeMatch,
      hasActiveTitlePayment,
      amountCents: cents(bankTxn.amount),
      categoryId,
      categoryName,
      ledgerAccountLabel,
      matchedEntryId: counterpart?.matchedEntryId ?? null,
      matchedEntryDate: counterpart?.matchedEntryDate ?? null,
      matchedEntryDescription: counterpart?.matchedEntryDescription ?? null,
      matchedEntryMemo: counterpart?.matchedEntryMemo ?? null,
      matchedEntryOrigin: counterpart?.matchedEntryOrigin ?? null,
      matchedEntryStatus: counterpart?.matchedEntryStatus ?? null,
      counterpartAccountLabel: counterpart?.counterpartAccountLabel ?? null,
      counterpartCategoryName: counterpart?.counterpartCategoryName ?? null,
      counterpartCategoryStatus: counterpart?.counterpartCategoryStatus ?? null,
      reconciliationWarning: counterpart?.reconciliationWarning ?? null,
      contactId: fin?.contact_id ?? null,
      reference,
      competenceDate,
      description,
      notes: fin?.notes ?? bankTxn.notes ?? null,
      isIgnored,
      isReconciled,
      isClassified,
      isPosted,
      isPending,
      isLegacyPendingPost,
      isTransfer,
      hasSplits,
      matchMode,
      suggestedCategoryId,
      suggestedCategoryName,
      closedReason,
      canClassify,
      canIgnore,
      canUndoClassification,
    };
  });

  const counts: StatementFilterCounts = {
    pending: 0,
    classified: 0,
    reconciled: 0,
    ignored: 0,
    total: rows.length,
  };
  for (const r of rows) {
    if (r.isPending) counts.pending += 1;
    if (r.isClassified) counts.classified += 1;
    if (r.isReconciled) counts.reconciled += 1;
    if (r.isIgnored) counts.ignored += 1;
  }

  return { rows, counts };
}

export function filterStatementRows(params: {
  rows: readonly ReconciliationStatementRow[];
  filter: ReconciliationStatementFilter;
  search: string;
  direction: "all" | "in" | "out";
}): ReconciliationStatementRow[] {
  const { rows, filter, search, direction } = params;
  const compiled = compileSearchQuery(search);
  return rows.filter((r) => {
    if (filter === "pending" && !r.isPending) return false;
    if (filter === "classified" && !r.isClassified) return false;
    if (filter === "reconciled" && !r.isReconciled) return false;
    if (filter === "ignored" && !r.isIgnored) return false;

    if (direction === "in" && r.amountCents < 0) return false;
    if (direction === "out" && r.amountCents > 0) return false;

    if (compiled.raw) {
      const text = `${formatDate(r.bankTxn.txn_date)} ${r.description} ${r.bankTxn.original_description} ${r.reference ?? ""} ${r.categoryName ?? ""} ${r.ledgerAccountLabel ?? ""} ${r.counterpartAccountLabel ?? ""} ${r.counterpartCategoryName ?? ""} ${r.matchedEntryDescription ?? ""} ${r.matchedEntryMemo ?? ""}`;
      if (
        !matchesSearchQuery(compiled, {
          text,
          signedCents: [r.amountCents],
        })
      ) {
        return false;
      }
    }
    return true;
  });
}

export function buildRuleApplicationPreview(params: {
  rows: readonly ReconciliationStatementRow[];
  rules: readonly ClassificationRuleRecord[];
  bankAccount: BankAccountLike;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  singleRuleId?: string | null | undefined;
  targetBankTxnIds?: ReadonlySet<string> | readonly string[] | null | undefined;
}): RuleApplicationPreview {
  const { rows, rules, bankAccount, categoriesById, accountsById, singleRuleId, targetBankTxnIds } =
    params;

  const targetIdSet =
    targetBankTxnIds == null
      ? null
      : targetBankTxnIds instanceof Set
        ? targetBankTxnIds
        : new Set(targetBankTxnIds);

  const compiledRules = compileClassificationRules(
    singleRuleId ? rules.filter((r) => r.id === singleRuleId) : rules,
    {
      includeInactive: Boolean(singleRuleId),
      bankAccount,
    },
  );
  const normalizedBankInst = normalizeText(bankAccount.institution_name);

  const bankLedger = accountsById.get(bankAccount.ledger_account_id);
  const bankLabel = bankLedger?.description?.trim() || bankAccount.name;
  const bankLedgerError =
    !bankLedger || bankLedger.account_type !== "analytic" || !bankLedger.is_active
      ? `A conta contábil do banco "${bankLabel}" precisa ser analítica e ativa.`
      : null;

  const items: RulePreviewItem[] = [];
  let evaluatedCount = 0;

  for (const row of rows) {
    if (targetIdSet && !targetIdSet.has(row.bankTxn.id)) continue;
    if (!row.isPending) {
      if (targetIdSet) evaluatedCount += 1;
      continue;
    }
    evaluatedCount += 1;

    const candidateTxn = {
      bank_account_id: row.bankTxn.bank_account_id,
      description: row.description,
      reference: row.reference,
      amount: row.bankTxn.amount,
    };

    const matchedRule = findCompiledMatchingRule(compiledRules, candidateTxn, normalizedBankInst);

    if (!matchedRule) continue;

    const cat = matchedRule.set_category_id
      ? (categoriesById.get(matchedRule.set_category_id) ?? null)
      : null;
    const ledgerAcc = cat ? (accountsById.get(cat.ledger_account_id) ?? null) : null;

    let blockedReason: string | null = null;
    if (row.closedReason) {
      blockedReason = row.closedReason;
    } else if (bankLedgerError) {
      blockedReason = bankLedgerError;
    } else if (!matchedRule.set_category_id || !cat) {
      blockedReason = `A regra "${matchedRule.name}" não define uma categoria válida para contabilização.`;
    } else if (!cat.is_active) {
      blockedReason = `A categoria "${cat.name}" está inativa.`;
    } else if (!ledgerAcc || ledgerAcc.account_type !== "analytic" || !ledgerAcc.is_active) {
      blockedReason = `A conta contábil da categoria "${cat.name}" precisa ser analítica e ativa.`;
    } else if (row.amountCents === 0) {
      blockedReason = "Movimento com valor zerado não pode ser contabilizado.";
    }

    const resolvedRef =
      substituteReferenceTokens(matchedRule.set_reference, row.bankTxn.txn_date) ?? row.reference;

    items.push({
      row,
      rule: matchedRule,
      categoryId: cat?.id ?? null,
      categoryName: cat?.name ?? null,
      ledgerAccountLabel: ledgerAcc ? `${ledgerAcc.code} ${ledgerAcc.description}` : null,
      contactId: matchedRule.set_contact_id ?? row.contactId,
      reference: resolvedRef,
      blockedReason,
      eligible: blockedReason === null,
    });
  }

  const eligibleItems = items.filter((i) => i.eligible);
  const blockedItems = items.filter((i) => !i.eligible);
  const totalAbsCents = eligibleItems.reduce((acc, i) => acc + Math.abs(i.row.amountCents), 0);
  const unmatchedCount = Math.max(0, evaluatedCount - items.length);

  return {
    items,
    eligibleItems,
    blockedItems,
    eligibleCount: eligibleItems.length,
    blockedCount: blockedItems.length,
    evaluatedCount,
    unmatchedCount,
    totalAbsCents,
  };
}

export function detectBankTransferPairs(params: {
  bankTransactions: readonly BankTransactionRecord[];
  financial: readonly FinancialTransactionRecord[];
  banks: readonly BankAccountLike[];
  controls: readonly Control[];
  closedUntil: string;
  focusBankId?: string | undefined;
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
  maxDaysDiff?: number | undefined;
}): BankTransferPairCandidate[] {
  const {
    bankTransactions,
    financial,
    banks,
    controls,
    closedUntil,
    focusBankId,
    periodStart,
    periodEnd,
    maxDaysDiff = 2,
  } = params;

  const bankById = new Map(banks.map((b) => [b.id, b]));
  const activeMatches = controls.filter((c) => c.kind === "match" && !c.data["undone"]);
  const reconciledBankTxnIds = new Set<string>();
  for (const m of activeMatches) {
    for (const id of (m.data["bank"] ?? "").split(",")) {
      const clean = id.trim();
      if (clean) reconciledBankTxnIds.add(clean);
    }
  }

  const finByBankTxnId = new Map<string, FinancialTransactionRecord>();
  for (const f of financial) {
    if (f.bank_transaction_id) finByBankTxnId.set(f.bank_transaction_id, f);
  }

  type UnifiedTransferItem = FinancialTxnLike & {
    _bankTxn: BankTransactionRecord | null;
    _financial: FinancialTransactionRecord | null;
  };

  const pool: UnifiedTransferItem[] = [];
  const seenFinIds = new Set<string>();

  for (const bt of bankTransactions) {
    if (bt.processing_status === "ignored" || bt.processing_status === "duplicate") continue;
    if (reconciledBankTxnIds.has(bt.id)) continue;
    if (!bankById.has(bt.bank_account_id)) continue;

    const fin = finByBankTxnId.get(bt.id) ?? null;
    if (fin) {
      seenFinIds.add(fin.id);
      if (
        fin.accounting_status !== "pending" ||
        fin.reconciliation_status === "reconciled" ||
        fin.classification_status === "ignored" ||
        fin.is_transfer ||
        fin.has_splits
      ) {
        continue;
      }
      pool.push({
        ...fin,
        _bankTxn: bt,
        _financial: fin,
      });
    } else {
      pool.push({
        id: `ft_${bt.id}`,
        bank_account_id: bt.bank_account_id,
        txn_date: bt.txn_date,
        competence_date: bt.txn_date,
        description: bt.original_description,
        contact_id: null,
        category_id: null,
        reference: bt.original_history,
        amount: bt.amount,
        currency: bt.currency,
        classification_status: "pending",
        accounting_status: "pending",
        is_transfer: false,
        has_splits: false,
        _bankTxn: bt,
        _financial: null,
      });
    }
  }

  // Also include unposted manual financial transactions not linked to a bank statement
  for (const fin of financial) {
    if (seenFinIds.has(fin.id) || fin.bank_transaction_id) continue;
    if (!bankById.has(fin.bank_account_id)) continue;
    if (
      fin.accounting_status !== "pending" ||
      fin.reconciliation_status === "reconciled" ||
      fin.classification_status === "ignored" ||
      fin.is_transfer ||
      fin.has_splits
    ) {
      continue;
    }
    pool.push({
      ...fin,
      _bankTxn: null,
      _financial: fin,
    });
  }

  const rawPairs = detectTransferPairs(pool, maxDaysDiff);

  const candidates: BankTransferPairCandidate[] = [];
  for (const pair of rawPairs) {
    const outBank = bankById.get(pair.outgoing.bank_account_id);
    const inBank = bankById.get(pair.incoming.bank_account_id);
    if (!outBank || !inBank) continue;
    if (outBank.ledger_account_id === inBank.ledger_account_id) continue;

    if (
      focusBankId &&
      pair.outgoing.bank_account_id !== focusBankId &&
      pair.incoming.bank_account_id !== focusBankId
    ) {
      continue;
    }

    if (periodStart && periodEnd) {
      const outIn = pair.outgoing.txn_date >= periodStart && pair.outgoing.txn_date <= periodEnd;
      const inIn = pair.incoming.txn_date >= periodStart && pair.incoming.txn_date <= periodEnd;
      if (!outIn && !inIn) continue;
    }

    let closedReason: string | null = null;
    if (closedUntil) {
      if (pair.outgoing.txn_date <= closedUntil || pair.incoming.txn_date <= closedUntil) {
        closedReason = `Uma das datas está em período encerrado (até ${formatDate(closedUntil)})`;
      }
    }

    candidates.push({
      key: `${pair.outgoing.id}_${pair.incoming.id}`,
      outgoing: pair.outgoing,
      incoming: pair.incoming,
      outgoingBankTxn: pair.outgoing._bankTxn,
      incomingBankTxn: pair.incoming._bankTxn,
      outgoingFinancial: pair.outgoing._financial,
      incomingFinancial: pair.incoming._financial,
      outgoingBank: outBank,
      incomingBank: inBank,
      amount: pair.amount,
      amountCents: cents(pair.amount),
      daysDiff: pair.daysDiff,
      closedReason,
    });
  }

  return candidates;
}

export function evaluateUndoClassification(params: {
  bankTxn: BankTransactionRecord;
  allFinancial: readonly FinancialTransactionRecord[];
  allEntries: readonly JournalEntryRecord[];
  allControls: readonly Control[];
}): UndoClassificationPlan {
  const { bankTxn, allFinancial, allEntries, allControls } = params;
  const closedUntil = allControls.find((c) => c.id === "period")?.date ?? "";

  const fin = allFinancial.find((f) => f.bank_transaction_id === bankTxn.id) ?? null;
  if (
    !fin ||
    (fin.accounting_status === "pending" &&
      !fin.category_id &&
      !fin.has_splits &&
      !fin.is_transfer &&
      fin.classification_status !== "classified")
  ) {
    return {
      canUndo: false,
      blockers: [
        {
          kind: "not_classified",
          message: "Este movimento não possui classificação ativa para desfazer.",
        },
      ],
      financial: fin,
      counterpartyFinancial: null,
      targetEntryIds: [],
      activeMatches: [],
      isTransfer: false,
      hasJournalEntry: false,
    };
  }

  const counterparty =
    fin.is_transfer && fin.transfer_pair_txn_id
      ? (allFinancial.find((f) => f.id === fin.transfer_pair_txn_id) ?? null)
      : null;

  const affectedFins = counterparty ? [fin, counterparty] : [fin];
  const affectedFinIds = new Set(affectedFins.map((f) => f.id));
  const affectedBankIds = new Set<string>([bankTxn.id]);
  for (const f of affectedFins) {
    if (f.bank_transaction_id) affectedBankIds.add(f.bank_transaction_id);
  }

  const blockers: UndoClassificationBlocker[] = [];

  // Check active title payments
  for (const ctrl of allControls) {
    if (ctrl.kind === "paid" && ctrl.data["cancelled"] !== "1") {
      const movId = ctrl.data["movement"] || (ctrl.id.startsWith("paid_") ? ctrl.id.slice(5) : "");
      if (affectedFinIds.has(movId)) {
        blockers.push({
          kind: "title_linked",
          message:
            "Este movimento está vinculado à baixa de um título legado. Remova o vínculo do título antes de desfazer a classificação.",
        });
        break;
      }
    }
  }

  // Collect target journal entries (including pair_* siblings)
  const entryById = new Map(allEntries.map((e) => [e.id, e]));
  const targetEntries = new Map<string, JournalEntryRecord>();
  for (const f of affectedFins) {
    if (f.journal_entry_id) {
      const e = entryById.get(f.journal_entry_id);
      if (e) targetEntries.set(e.id, e);
    }
  }
  // Expand pair_* siblings and entries pointing to affected financial_transaction_id
  for (const e of allEntries) {
    if (e.financial_transaction_id && affectedFinIds.has(e.financial_transaction_id)) {
      targetEntries.set(e.id, e);
    }
  }
  const pairKeys = new Set<string>();
  for (const e of targetEntries.values()) {
    if (e.idempotency_key?.startsWith("pair_")) pairKeys.add(e.idempotency_key);
  }
  if (pairKeys.size > 0) {
    for (const e of allEntries) {
      if (e.idempotency_key && pairKeys.has(e.idempotency_key)) {
        targetEntries.set(e.id, e);
      }
    }
  }

  // Collect active reconciliation matches touching affected bank txns
  const activeMatches = allControls.filter((c) => {
    if (c.kind !== "match" || c.data["undone"]) return false;
    const bankIds = (c.data["bank"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return bankIds.some((id) => affectedBankIds.has(id));
  });

  // Closed-period validation across every involved date
  if (closedUntil) {
    const closedDates: string[] = [];
    if (bankTxn.txn_date <= closedUntil) closedDates.push(formatDate(bankTxn.txn_date));
    for (const f of affectedFins) {
      if (f.txn_date <= closedUntil) closedDates.push(formatDate(f.txn_date));
      if (f.competence_date <= closedUntil) closedDates.push(formatDate(f.competence_date));
    }
    for (const e of targetEntries.values()) {
      if (e.entry_date <= closedUntil) closedDates.push(formatDate(e.entry_date));
    }
    for (const m of activeMatches) {
      if (m.date <= closedUntil) closedDates.push(formatDate(m.date));
    }
    if (closedDates.length > 0) {
      blockers.push({
        kind: "closed_period",
        message: `Não é possível desfazer a classificação porque há data em período encerrado (até ${formatDate(closedUntil)}). Reabra o período antes de continuar.`,
      });
    }
  }

  return {
    canUndo: blockers.length === 0,
    blockers,
    financial: fin,
    counterpartyFinancial: counterparty,
    targetEntryIds: [...targetEntries.keys()],
    activeMatches,
    isTransfer: Boolean(fin.is_transfer),
    hasJournalEntry: targetEntries.size > 0 || Boolean(fin.journal_entry_id),
  };
}

export type BulkUnreconcileMode = "unreconcile_only" | "unreconcile_and_delete_generated";

export interface BulkUnreconcileBlockedMatch {
  matchId: string;
  date: string;
  reason: string;
}

export interface BulkUnreconcilePlan {
  /** Active matches eligible for unreconciling in the current bank/period/filter */
  eligibleMatches: Control[];
  /** Additional counterparty matches (from other banks) that must also be unreconciled if deleting transfer entries */
  transferCounterpartyMatches: Control[];
  /** Matches skipped/blocked due to closed period */
  blockedMatches: BulkUnreconcileBlockedMatch[];
  /** Number of bank statement items in this bank that will be unreconciled */
  reconciledStatementsCount: number;
  /** Financial transactions whose reconciliationStatus will be reset to pending (mode: unreconcile_only) */
  unreconcileOnlyFinancialIds: string[];
  /** Financial transactions (including external transfer counterparties) whose reconciliationStatus will be reset if deleting generated entries */
  deleteModeFinancialReconcileIds: string[];
  /** Journal entries generated by statement classification/transfer that will be permanently deleted in delete mode */
  generatedEntryIdsToDelete: string[];
  /** Financial transactions (including transfer counterparties) whose classification/splits will be cleared in delete mode */
  generatedFinancialIdsToReset: string[];
  /** Number of pre-existing journal entries (spreadsheet/manual) matched to these items that will ONLY be unreconciled and preserved */
  preservedPreExistingEntriesCount: number;
  /** Number of transfer counterparties in other banks affected in delete mode */
  externalTransferCounterpartiesCount: number;
  /** Number of statement-generated entries skipped from deletion due to closed period or active legacy title link */
  skippedGeneratedEntriesCount: number;
}

function splitCsvIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Pure pre-flight planner for bulk unreconciliation in Conciliação Bancária.
 * Computes exact counts for BOTH modes:
 * 1) `unreconcile_only`: undoes matches & locks, preserves all journal entries.
 * 2) `unreconcile_and_delete_generated`: undoes matches & locks, permanently deletes ONLY journal entries
 *    generated from statement classification/transfer (returning statements to pending), while preserving
 *    all pre-existing journal entries (spreadsheet/manual).
 */
export function evaluateBulkUnreconcile(params: {
  bankId: string;
  filteredReconciledRows: readonly ReconciliationStatementRow[];
  periodMatchesForBank: readonly Control[];
  hasExtraRowFilter: boolean;
  allFinancial: readonly FinancialTransactionRecord[];
  allEntries: readonly JournalEntryRecord[];
  allLines: readonly JournalEntryLineRecord[];
  allControls: readonly Control[];
  closedUntil: string;
}): BulkUnreconcilePlan {
  const {
    filteredReconciledRows,
    periodMatchesForBank,
    hasExtraRowFilter,
    allFinancial,
    allEntries,
    allLines,
    allControls,
    closedUntil,
  } = params;

  const finById = new Map(allFinancial.map((f) => [f.id, f]));
  const finByBankTxnId = new Map<string, FinancialTransactionRecord>();
  for (const f of allFinancial) {
    if (f.bank_transaction_id) finByBankTxnId.set(f.bank_transaction_id, f);
  }
  const entryById = new Map(allEntries.map((e) => [e.id, e]));
  const lineById = new Map(allLines.map((l) => [l.id, l]));
  const rowByBankTxnId = new Map(filteredReconciledRows.map((r) => [r.bankTxn.id, r]));

  // Active legacy title payments (cannot delete generated entry while active)
  const activePaidFinIds = new Set<string>();
  for (const ctrl of allControls) {
    if ((ctrl.kind === "paid" || ctrl.kind === "payment") && ctrl.data["cancelled"] !== "1") {
      const movId = ctrl.data["movement"] || (ctrl.id.startsWith("paid_") ? ctrl.id.slice(5) : "");
      if (movId) activePaidFinIds.add(movId);
    }
  }

  // Gather candidate active matches in scope
  const candidateMatchMap = new Map<string, Control>();
  for (const row of filteredReconciledRows) {
    if (row.activeMatch && !row.activeMatch.data["undone"]) {
      candidateMatchMap.set(row.activeMatch.id, row.activeMatch);
    }
  }
  if (!hasExtraRowFilter) {
    for (const m of periodMatchesForBank) {
      if (m.kind === "match" && !m.data["undone"]) {
        candidateMatchMap.set(m.id, m);
      }
    }
  }

  const candidateMatches = [...candidateMatchMap.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
  );

  const eligibleMatches: Control[] = [];
  const blockedMatches: BulkUnreconcileBlockedMatch[] = [];
  const reconciledStmtIds = new Set<string>();
  const unreconcileOnlyFinIds = new Set<string>();

  for (const match of candidateMatches) {
    const bankIds = splitCsvIds(match.data["bank"]);
    const ledgerIds = splitCsvIds(match.data["ledger"]);

    // Find linked financial_transactions for this match
    const matchFins: FinancialTransactionRecord[] = [];
    const seenFin = new Set<string>();
    for (const bId of bankIds) {
      const f = finByBankTxnId.get(bId) ?? finById.get(`ft_${bId}`);
      if (f && !seenFin.has(f.id)) {
        seenFin.add(f.id);
        matchFins.push(f);
      }
    }
    const matchAccountId = match.data["account"] ?? "";
    for (const lId of ledgerIds) {
      const line = lineById.get(lId);
      if (!line) continue;
      for (const f of allFinancial) {
        if (
          f.journal_entry_id === line.entry_id &&
          (!matchAccountId || f.bank_account_id === matchAccountId) &&
          !seenFin.has(f.id)
        ) {
          seenFin.add(f.id);
          matchFins.push(f);
        }
      }
    }

    // Check closed period for unreconciling this match
    let closedReason: string | null = null;
    if (closedUntil) {
      if (match.date && match.date <= closedUntil) {
        closedReason = `Conciliação em ${formatDate(match.date)} dentro do período encerrado (até ${formatDate(closedUntil)}).`;
      } else {
        for (const f of matchFins) {
          if (
            f.txn_date <= closedUntil ||
            (f.competence_date && f.competence_date <= closedUntil)
          ) {
            closedReason = `Movimento "${f.description}" possui data em período encerrado (até ${formatDate(closedUntil)}).`;
            break;
          }
        }
      }
    }

    if (closedReason) {
      blockedMatches.push({ matchId: match.id, date: match.date, reason: closedReason });
      continue;
    }

    eligibleMatches.push(match);
    for (const bId of bankIds) {
      if (rowByBankTxnId.has(bId) || !hasExtraRowFilter) {
        reconciledStmtIds.add(bId);
      }
    }
    for (const f of matchFins) {
      if (f.reconciliation_status === "reconciled") {
        unreconcileOnlyFinIds.add(f.id);
      }
    }
  }

  // ---- Mode 2 Analysis: identify statement-generated entries vs pre-existing entries ----
  const eligibleMatchIdSet = new Set(eligibleMatches.map((m) => m.id));
  const eligibleBankIds = new Set<string>();
  const allMatchedLedgerEntryIds = new Set<string>();
  for (const m of eligibleMatches) {
    for (const bId of splitCsvIds(m.data["bank"])) eligibleBankIds.add(bId);
    for (const lId of splitCsvIds(m.data["ledger"])) {
      const line = lineById.get(lId);
      if (line) allMatchedLedgerEntryIds.add(line.entry_id);
    }
  }

  const entriesByPairKey = new Map<string, JournalEntryRecord[]>();
  for (const e of allEntries) {
    if (e.idempotency_key?.startsWith("pair_")) {
      const list = entriesByPairKey.get(e.idempotency_key) ?? [];
      list.push(e);
      entriesByPairKey.set(e.idempotency_key, list);
    }
  }

  const generatedEntryIdsToDelete = new Set<string>();
  const generatedFinancialIdsToReset = new Set<string>();
  const externalCounterpartyFinIds = new Set<string>();
  const transferCounterpartyMatchMap = new Map<string, Control>();
  const deleteModeFinancialReconcileIds = new Set<string>(unreconcileOnlyFinIds);
  let skippedGeneratedEntriesCount = 0;

  // Check each statement financial_transaction in eligibleBankIds
  const processedSeedFinIds = new Set<string>();
  for (const bId of eligibleBankIds) {
    const fin = finByBankTxnId.get(bId) ?? finById.get(`ft_${bId}`);
    if (!fin || processedSeedFinIds.has(fin.id)) continue;
    processedSeedFinIds.add(fin.id);

    // Collect entries strictly generated by this statement movement (and its transfer counterparty if any)
    const cp = fin.transfer_pair_txn_id ? (finById.get(fin.transfer_pair_txn_id) ?? null) : null;
    const groupFins = cp ? [fin, cp] : [fin];
    const groupFinIds = new Set(groupFins.map((f) => f.id));

    const groupEntryMap = new Map<string, JournalEntryRecord>();
    for (const f of groupFins) {
      if (f.journal_entry_id) {
        const e = entryById.get(f.journal_entry_id);
        if (e) groupEntryMap.set(e.id, e);
      }
    }
    for (const e of allEntries) {
      if (e.financial_transaction_id && groupFinIds.has(e.financial_transaction_id)) {
        groupEntryMap.set(e.id, e);
      }
    }
    for (const e of [...groupEntryMap.values()]) {
      if (e.idempotency_key?.startsWith("pair_")) {
        for (const sibling of entriesByPairKey.get(e.idempotency_key) ?? []) {
          groupEntryMap.set(sibling.id, sibling);
        }
      }
    }

    if (groupEntryMap.size === 0) {
      // Matched against a pre-existing journal entry (spreadsheet/manual) — nothing generated to delete!
      continue;
    }

    // Verify no legacy title payment or closed period blocks deleting this generated unit
    const hasTitleBlock = groupFins.some((f) => activePaidFinIds.has(f.id));
    let hasClosedBlock = false;
    if (closedUntil) {
      for (const f of groupFins) {
        if (f.txn_date <= closedUntil || (f.competence_date && f.competence_date <= closedUntil)) {
          hasClosedBlock = true;
          break;
        }
      }
      if (!hasClosedBlock) {
        for (const e of groupEntryMap.values()) {
          if (e.entry_date <= closedUntil) {
            hasClosedBlock = true;
            break;
          }
        }
      }
    }

    // Find any counterparty active match controls (on the other bank) for transfer pairs
    const cpMatches: Control[] = [];
    if (cp?.bank_transaction_id) {
      for (const ctrl of allControls) {
        if (ctrl.kind === "match" && !ctrl.data["undone"] && !eligibleMatchIdSet.has(ctrl.id)) {
          const mBanks = splitCsvIds(ctrl.data["bank"]);
          if (mBanks.includes(cp.bank_transaction_id)) {
            if (closedUntil && ctrl.date && ctrl.date <= closedUntil) {
              hasClosedBlock = true;
            }
            cpMatches.push(ctrl);
          }
        }
      }
    }

    if (hasTitleBlock || hasClosedBlock) {
      skippedGeneratedEntriesCount += groupEntryMap.size;
      continue;
    }

    for (const eId of groupEntryMap.keys()) {
      generatedEntryIdsToDelete.add(eId);
    }
    for (const f of groupFins) {
      generatedFinancialIdsToReset.add(f.id);
      if (f.reconciliation_status === "reconciled") {
        deleteModeFinancialReconcileIds.add(f.id);
      }
      if (
        cp &&
        f.id === cp.id &&
        (!cp.bank_transaction_id || !eligibleBankIds.has(cp.bank_transaction_id))
      ) {
        externalCounterpartyFinIds.add(cp.id);
      }
    }
    for (const cm of cpMatches) {
      transferCounterpartyMatchMap.set(cm.id, cm);
    }
  }

  // Count unique pre-existing journal entries matched to eligibleMatches that will NOT be deleted
  let preservedPreExistingEntriesCount = 0;
  for (const entryId of allMatchedLedgerEntryIds) {
    if (!generatedEntryIdsToDelete.has(entryId)) {
      preservedPreExistingEntriesCount += 1;
    }
  }

  return {
    eligibleMatches,
    transferCounterpartyMatches: [...transferCounterpartyMatchMap.values()],
    blockedMatches,
    reconciledStatementsCount: reconciledStmtIds.size,
    unreconcileOnlyFinancialIds: [...unreconcileOnlyFinIds],
    deleteModeFinancialReconcileIds: [...deleteModeFinancialReconcileIds],
    generatedEntryIdsToDelete: [...generatedEntryIdsToDelete],
    generatedFinancialIdsToReset: [...generatedFinancialIdsToReset],
    preservedPreExistingEntriesCount,
    externalTransferCounterpartiesCount: externalCounterpartyFinIds.size,
    skippedGeneratedEntriesCount,
  };
}
