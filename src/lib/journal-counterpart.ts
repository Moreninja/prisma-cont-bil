import { formatDate } from "@/lib/format";
import type { MonthlyAggregateDelta } from "@/lib/monthly-aggregates";
import type { AccountType } from "@/lib/accounts";

export interface CounterpartEntryLike {
  id: string;
  entry_date: string;
  description: string;
  origin: "manual" | "financial" | "transfer" | "opening" | "closing" | "adjustment" | "reversal";
  status: "draft" | "posted" | "reversed";
  financial_transaction_id: string | null;
}

export interface CounterpartLineLike {
  id: string;
  entry_id: string;
  line_no: number;
  account_id: string;
  debit: number;
  credit: number;
  memo: string | null;
}

export interface CounterpartFinancialTxnLike {
  id: string;
  bank_account_id: string;
  category_id: string | null;
  has_splits: boolean;
  is_transfer: boolean;
  reconciliation_status: "pending" | "reconciled";
  accounting_status: "pending" | "posted" | "reversed";
  txn_date: string;
  competence_date: string;
}

export interface CounterpartBankAccountLike {
  id: string;
  name: string;
  ledger_account_id: string;
}

export interface CounterpartAccountLike {
  id: string;
  code: string;
  description: string;
  account_type: AccountType;
  is_active: boolean;
}

export interface CounterpartCategoryLike {
  id: string;
  name: string;
  ledger_account_id: string;
  is_active: boolean;
}

export type CounterpartEligibility =
  | {
      allowed: false;
      reason: string;
    }
  | {
      allowed: true;
      lockedLineIds: ReadonlySet<string>;
      editableLineIds: ReadonlySet<string>;
      linkedBankAccount: CounterpartBankAccountLike | null;
      isReconciledLink: boolean;
    };

/**
 * Evaluates whether a journal entry supports "Editar contrapartida" and determines which lines
 * correspond to the reconciled bank/card side (locked, read-only) vs editable counterpart lines.
 *
 * Business invariants:
 * - Only `posted` entries are eligible (drafts already have full editing).
 * - Transfer entries (`origin === "transfer"`) are strictly blocked.
 * - Closed periods (`entry_date <= closedPeriodDate`) are strictly blocked.
 * - Any bank/card line tied to reconciliation is locked and cannot be edited here.
 */
export function evaluateCounterpartEditEligibility(params: {
  entry: CounterpartEntryLike;
  lines: readonly CounterpartLineLike[];
  linkedTxn: CounterpartFinancialTxnLike | null;
  bankAccounts: readonly CounterpartBankAccountLike[];
  closedPeriodDate: string | null;
  canEdit: boolean;
  isReconciledMatch?: boolean | undefined;
}): CounterpartEligibility {
  const { entry, lines, linkedTxn, bankAccounts, closedPeriodDate, canEdit, isReconciledMatch } =
    params;

  if (!canEdit) {
    return {
      allowed: false,
      reason: "Seu perfil não possui permissão para editar lançamentos contábeis.",
    };
  }
  if (entry.status !== "posted") {
    return {
      allowed: false,
      reason: "A edição de contrapartida está disponível apenas para lançamentos contabilizados.",
    };
  }
  if (entry.origin === "transfer" || linkedTxn?.is_transfer) {
    return {
      allowed: false,
      reason: "Lançamentos de transferência não podem ter a contrapartida editada.",
    };
  }
  if (closedPeriodDate && entry.entry_date <= closedPeriodDate) {
    return {
      allowed: false,
      reason: `Período fechado até ${formatDate(closedPeriodDate)}. Reabra o período para editar.`,
    };
  }
  if (lines.length === 0) {
    return {
      allowed: false,
      reason: "Este lançamento não possui partidas carregadas.",
    };
  }

  const bankById = new Map(bankAccounts.map((b) => [b.id, b]));
  const bankByLedgerId = new Map<string, CounterpartBankAccountLike>();
  for (const bank of bankAccounts) {
    if (bank.ledger_account_id) {
      bankByLedgerId.set(bank.ledger_account_id, bank);
    }
  }

  const linkedBank = linkedTxn?.bank_account_id
    ? (bankById.get(linkedTxn.bank_account_id) ?? null)
    : null;
  const isReconciledLink = Boolean(
    entry.origin === "financial" ||
    entry.financial_transaction_id ||
    linkedTxn ||
    isReconciledMatch,
  );

  const lockedLineIds = new Set<string>();
  const editableLineIds = new Set<string>();
  let resolvedBank: CounterpartBankAccountLike | null = linkedBank;

  for (const line of lines) {
    const matchesLinkedBank = Boolean(
      linkedBank?.ledger_account_id && line.account_id === linkedBank.ledger_account_id,
    );
    const matchedRegisteredBank = bankByLedgerId.get(line.account_id) ?? null;
    const isLockedBankLine =
      matchesLinkedBank || (isReconciledLink && matchedRegisteredBank !== null);

    if (isLockedBankLine) {
      lockedLineIds.add(line.id);
      if (!resolvedBank && matchedRegisteredBank) {
        resolvedBank = matchedRegisteredBank;
      }
    } else {
      editableLineIds.add(line.id);
    }
  }

  if (editableLineIds.size === 0) {
    return {
      allowed: false,
      reason: "Todas as partidas deste lançamento pertencem a contas de banco ou cartão travadas.",
    };
  }

  return {
    allowed: true,
    lockedLineIds,
    editableLineIds,
    linkedBankAccount: resolvedBank,
    isReconciledLink,
  };
}

/**
 * Returns the single active category pointing to `accountId`, or `null` when zero or multiple
 * active categories share the same account (never guesses ambiguously).
 */
export function resolveUniqueCategoryForAccount<T extends CounterpartCategoryLike>(
  accountId: string,
  categories: readonly T[],
): T | null {
  let match: T | null = null;
  for (const category of categories) {
    if (!category.is_active || category.ledger_account_id !== accountId) continue;
    if (match !== null) return null;
    match = category;
  }
  return match;
}

export interface CounterpartLineChange {
  lineId: string;
  lineNo: number;
  oldAccountId: string;
  newAccountId: string;
  debit: number;
  credit: number;
}

export interface FinancialCategorySyncPlan {
  txnId: string;
  oldCategoryId: string | null;
  newCategoryId: string;
  categoryName: string;
}

export interface CounterpartUpdatePlan {
  entryId: string;
  entryDate: string;
  origin: CounterpartEntryLike["origin"];
  lineChanges: readonly CounterpartLineChange[];
  aggregateDeltas: readonly MonthlyAggregateDelta[];
  financialCategorySync: FinancialCategorySyncPlan | null;
}

export type CounterpartPlanResult =
  { ok: true; plan: CounterpartUpdatePlan } | { ok: false; error: string };

/**
 * Validates and builds a complete counterpart update plan (line diffs, exact monthly aggregate
 * deltas, and optional unique-category sync on the linked financial movement).
 */
export function buildCounterpartUpdatePlan(params: {
  entry: CounterpartEntryLike;
  lines: readonly CounterpartLineLike[];
  lockedLineIds: ReadonlySet<string>;
  nextAccountByLineId: ReadonlyMap<string, string>;
  accountsById: ReadonlyMap<string, CounterpartAccountLike>;
  linkedTxn: CounterpartFinancialTxnLike | null;
  categories: readonly CounterpartCategoryLike[];
  closedPeriodDate: string | null;
}): CounterpartPlanResult {
  const {
    entry,
    lines,
    lockedLineIds,
    nextAccountByLineId,
    accountsById,
    linkedTxn,
    categories,
    closedPeriodDate,
  } = params;

  if (entry.status !== "posted") {
    return {
      ok: false,
      error: "Apenas lançamentos contabilizados podem ter contrapartida editada.",
    };
  }
  if (entry.origin === "transfer" || linkedTxn?.is_transfer) {
    return { ok: false, error: "Lançamentos de transferência não podem ser editados nesta opção." };
  }
  if (closedPeriodDate && entry.entry_date <= closedPeriodDate) {
    return {
      ok: false,
      error: `Período fechado até ${formatDate(closedPeriodDate)}. Edição bloqueada.`,
    };
  }

  const lineChanges: CounterpartLineChange[] = [];
  for (const line of lines) {
    const proposed = nextAccountByLineId.get(line.id);
    if (proposed === undefined || proposed === line.account_id) continue;

    if (lockedLineIds.has(line.id)) {
      return {
        ok: false,
        error:
          "A conta de banco ou cartão vinculada à conciliação está travada e não pode ser alterada.",
      };
    }

    const nextAcc = accountsById.get(proposed);
    if (!nextAcc) {
      return { ok: false, error: "A conta contábil selecionada não foi encontrada." };
    }
    if (nextAcc.account_type !== "analytic") {
      return {
        ok: false,
        error: `A conta "${nextAcc.code} · ${nextAcc.description}" é sintética. Escolha uma conta analítica.`,
      };
    }
    if (!nextAcc.is_active) {
      return {
        ok: false,
        error: `A conta "${nextAcc.code} · ${nextAcc.description}" está inativa.`,
      };
    }

    lineChanges.push({
      lineId: line.id,
      lineNo: line.line_no,
      oldAccountId: line.account_id,
      newAccountId: proposed,
      debit: line.debit,
      credit: line.credit,
    });
  }

  if (lineChanges.length === 0) {
    return { ok: false, error: "Selecione uma nova conta contábil antes de salvar." };
  }

  const month = entry.entry_date.slice(0, 7);
  const aggregateDeltas: MonthlyAggregateDelta[] = [];
  if (/^\d{4}-\d{2}$/.test(month)) {
    for (const change of lineChanges) {
      const debitCents = Math.round(change.debit * 100);
      const creditCents = Math.round(change.credit * 100);
      if (debitCents === 0 && creditCents === 0) continue;
      aggregateDeltas.push({
        month,
        entryDate: entry.entry_date,
        accountId: change.oldAccountId,
        origin: entry.origin,
        debitCents: debitCents ? -debitCents : 0,
        creditCents: creditCents ? -creditCents : 0,
      });
      aggregateDeltas.push({
        month,
        entryDate: entry.entry_date,
        accountId: change.newAccountId,
        origin: entry.origin,
        debitCents,
        creditCents,
      });
    }
  }

  // Sync linked financial transaction category ONLY when it is a simple (non-split, non-transfer)
  // posted movement and there is a single unique active category for the new counterpart account.
  let financialCategorySync: FinancialCategorySyncPlan | null = null;
  if (
    linkedTxn &&
    linkedTxn.accounting_status === "posted" &&
    !linkedTxn.has_splits &&
    !linkedTxn.is_transfer &&
    lineChanges.length === 1
  ) {
    const txnDateOpen = !closedPeriodDate || linkedTxn.txn_date > closedPeriodDate;
    const compDateOpen = !closedPeriodDate || linkedTxn.competence_date > closedPeriodDate;
    if (txnDateOpen && compDateOpen) {
      const uniqueCategory = resolveUniqueCategoryForAccount(
        lineChanges[0]!.newAccountId,
        categories,
      );
      if (uniqueCategory && uniqueCategory.id !== linkedTxn.category_id) {
        financialCategorySync = {
          txnId: linkedTxn.id,
          oldCategoryId: linkedTxn.category_id,
          newCategoryId: uniqueCategory.id,
          categoryName: uniqueCategory.name,
        };
      }
    }
  }

  return {
    ok: true,
    plan: {
      entryId: entry.id,
      entryDate: entry.entry_date,
      origin: entry.origin,
      lineChanges,
      aggregateDeltas,
      financialCategorySync,
    },
  };
}
