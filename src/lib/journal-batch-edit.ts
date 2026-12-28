import type { AccountRecord, BankAccountRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import { validateJournalEntryLines, type DraftJournalLine } from "@/lib/accounting";
import { isValidIsoDate } from "@/lib/books";
import { formatDate } from "@/lib/format";
import { buildLineReconciliationStatusMaps } from "@/lib/general-ledger-reconciliation";
import type { MonthlyAggregateDelta } from "@/lib/monthly-aggregates";
import { cents } from "@/lib/posting";

export interface JournalEditLineInput {
  /** Existing line ID when updating in place; null when creating a new line in single full edit. */
  lineId: string | null;
  account_id: string;
  debitCents: number;
  creditCents: number;
  memo: string | null;
  contact_id: string | null;
  currency: string | null;
}

export interface JournalEntryLineSnapshot {
  id: string;
  lineNo: number;
  accountId: string;
  debitCents: number;
  creditCents: number;
  memo: string | null;
  contactId: string | null;
  currency: string | null;
}

export interface JournalEntryEditSnapshot {
  entryId: string;
  entryDate: string;
  description: string;
  status: JournalEntryRecord["status"];
  origin: JournalEntryRecord["origin"];
  totalDebitCents: number;
  totalCreditCents: number;
  lines: JournalEntryLineSnapshot[];
}

export interface SingleJournalEditPlan {
  entryId: string;
  status: "draft" | "posted";
  origin: JournalEntryRecord["origin"];
  oldEntryDate: string;
  newEntryDate: string;
  oldDescription: string;
  newDescription: string;
  newTotalDebitCents: number;
  newTotalCreditCents: number;
  /** Lines updated in place (preserves document IDs for untouched locks/references). */
  updatedLines: Array<{
    lineId: string;
    lineNo: number;
    accountId: string;
    debitCents: number;
    creditCents: number;
    memo: string | null;
    contactId: string | null;
    currency: string | null;
  }>;
  /** Newly added lines (only when single edit adds more lines than existed previously). */
  createdLines: Array<{
    lineNo: number;
    accountId: string;
    debitCents: number;
    creditCents: number;
    memo: string | null;
    contactId: string | null;
    currency: string | null;
  }>;
  /** Existing line IDs removed (only when single edit reduces total number of lines). */
  deletedLineIds: string[];
  /** Exact monthly aggregate deltas (populated only when status === "posted"). */
  aggregateDeltas: MonthlyAggregateDelta[];
  /** Previous full snapshot for audit & undo. */
  beforeSnapshot: JournalEntryEditSnapshot;
  /** Changed field names for clear audit trail. */
  changedFields: string[];
}

export type SingleJournalEditPlanResult =
  { ok: true; plan: SingleJournalEditPlan } | { ok: false; error: string };

export interface EntryLockInspection {
  hasBankReconciliation: boolean;
  bankLockedLineIds: Set<string>;
  hasInternalReconciliation: boolean;
  internalLockedLineIds: Set<string>;
}

/**
 * Inspects active reconciliation locks (bank `match`/`lock` + linked reconciled financial txn,
 * and internal D×C `account_match`/`internal_lock`) for a journal entry.
 */
export function inspectEntryReconciliationLocks(params: {
  entry: JournalEntryRecord;
  lines: readonly JournalEntryLineRecord[];
  linkedTxn: FinancialTransactionRecord | null;
  bankAccounts: readonly BankAccountRecord[];
  controls: readonly Control[];
}): EntryLockInspection {
  const { entry, lines, linkedTxn, bankAccounts, controls } = params;
  const { internalMatchByLineId, bankMatchByLineId } = buildLineReconciliationStatusMaps(controls);

  const bankLedgerIds = new Set(bankAccounts.map((b) => b.ledger_account_id).filter(Boolean));
  const bankLockedLineIds = new Set<string>();
  const internalLockedLineIds = new Set<string>();

  const isFinancialBankLinked =
    linkedTxn?.reconciliation_status === "reconciled" ||
    Boolean(entry.financial_transaction_id && linkedTxn?.bank_transaction_id);

  for (const line of lines) {
    if (bankMatchByLineId.has(line.id)) {
      bankLockedLineIds.add(line.id);
    } else if (isFinancialBankLinked && bankLedgerIds.has(line.account_id)) {
      bankLockedLineIds.add(line.id);
    }
    if (internalMatchByLineId.has(line.id)) {
      internalLockedLineIds.add(line.id);
    }
  }

  return {
    hasBankReconciliation:
      bankLockedLineIds.size > 0 || linkedTxn?.reconciliation_status === "reconciled",
    bankLockedLineIds,
    hasInternalReconciliation: internalLockedLineIds.size > 0,
    internalLockedLineIds,
  };
}

/**
 * Computes exact signed monthly aggregate deltas when a posted entry changes date, accounts, or amounts.
 * Zero deltas for drafts; preserves `opening` origin semantics.
 */
export function computePostedEditAggregateDeltas(params: {
  origin: JournalEntryRecord["origin"];
  oldDate: string;
  newDate: string;
  oldLines: ReadonlyArray<{ accountId: string; debitCents: number; creditCents: number }>;
  newLines: ReadonlyArray<{ accountId: string; debitCents: number; creditCents: number }>;
}): MonthlyAggregateDelta[] {
  const { origin, oldDate, newDate, oldLines, newLines } = params;

  // Aggregate net delta by (entryDate, accountId, origin) to keep payload compact & preserve day-01 opening semantics
  const bucket = new Map<string, MonthlyAggregateDelta>();
  const add = (entryDate: string, accountId: string, dDelta: number, cDelta: number) => {
    const m = entryDate.slice(0, 7);
    const key = `${entryDate}|${accountId}|${origin}`;
    const cur = bucket.get(key) ?? {
      month: m,
      entryDate,
      accountId,
      origin,
      debitCents: 0,
      creditCents: 0,
    };
    cur.debitCents += dDelta;
    cur.creditCents += cDelta;
    bucket.set(key, cur);
  };

  for (const l of oldLines) {
    add(oldDate, l.accountId, -l.debitCents, -l.creditCents);
  }
  for (const l of newLines) {
    add(newDate, l.accountId, l.debitCents, l.creditCents);
  }

  return [...bucket.values()].filter((d) => d.debitCents !== 0 || d.creditCents !== 0);
}

/**
 * Validates and builds an atomic plan for editing a single journal entry (draft OR posted under 5B).
 * Enforces:
 * - Closed periods (old date & new date)
 * - No editing of reversed / reversal / transfer entries
 * - Reconciliation integrity (bank reconciled & internal D×C locked lines cannot change date/amount/locked account)
 * - Balanced double-entry in integer cents (`totalDebit === totalCredit > 0`) for posted entries
 * - Analytic active accounts only
 */
export function buildSingleJournalEditPlan(params: {
  entry: JournalEntryRecord;
  existingLines: readonly JournalEntryLineRecord[];
  nextDate: string;
  nextDescription: string;
  nextLines: readonly JournalEditLineInput[];
  accountsById: ReadonlyMap<string, AccountRecord>;
  bankAccounts: readonly BankAccountRecord[];
  linkedTxn: FinancialTransactionRecord | null;
  controls: readonly Control[];
  closedPeriodDate: string | null;
  canEdit: boolean;
  currency: string;
}): SingleJournalEditPlanResult {
  const {
    entry,
    existingLines,
    nextDate,
    nextDescription,
    nextLines,
    accountsById,
    bankAccounts,
    linkedTxn,
    controls,
    closedPeriodDate,
    canEdit,
    currency,
  } = params;

  if (!canEdit) {
    return { ok: false, error: "Seu perfil não possui permissão para editar lançamentos." };
  }
  if (entry.status === "reversed" || entry.origin === "reversal") {
    return { ok: false, error: "Lançamentos anulados (legado) não podem ser editados." };
  }
  if (entry.origin === "transfer" || linkedTxn?.is_transfer) {
    return {
      ok: false,
      error: "Lançamentos de transferência interna não podem ser editados diretamente.",
    };
  }
  if (closedPeriodDate && entry.entry_date <= closedPeriodDate) {
    return {
      ok: false,
      error: `Período fechado até ${formatDate(closedPeriodDate)}. Reabra o período para editar.`,
    };
  }
  if (!isValidIsoDate(nextDate)) {
    return { ok: false, error: "Informe uma data válida no formato AAAA-MM-DD." };
  }
  if (closedPeriodDate && nextDate <= closedPeriodDate) {
    return {
      ok: false,
      error: `A data ${formatDate(nextDate)} pertence ao período fechado até ${formatDate(closedPeriodDate)}.`,
    };
  }

  const trimmedDesc = nextDescription.trim();
  if (!trimmedDesc) {
    return { ok: false, error: "Informe o histórico do lançamento." };
  }
  if (trimmedDesc.length > 300) {
    return { ok: false, error: "O histórico deve ter no máximo 300 caracteres." };
  }
  if (nextLines.length < 2) {
    return { ok: false, error: "Um lançamento contábil deve possuir ao menos 2 partidas." };
  }

  const draftCheckLines: DraftJournalLine[] = nextLines.map((l) => ({
    account_id: l.account_id,
    debit: Number((l.debitCents / 100).toFixed(2)),
    credit: Number((l.creditCents / 100).toFixed(2)),
    memo: l.memo?.trim() ? l.memo.trim().slice(0, 240) : null,
    contact_id: l.contact_id ?? null,
    currency: l.currency ?? currency,
  }));

  if (entry.status === "posted") {
    const check = validateJournalEntryLines(draftCheckLines, new Map(accountsById));
    if (!check.valid) {
      return { ok: false, error: check.error ?? "Lançamento desequilibrado." };
    }
  } else {
    // Draft structural check
    for (const l of nextLines) {
      const acc = accountsById.get(l.account_id);
      if (!acc || acc.account_type !== "analytic" || !acc.is_active) {
        return {
          ok: false,
          error: "Todas as partidas devem usar contas analíticas ativas do plano de contas.",
        };
      }
      const xor =
        (l.debitCents > 0 && l.creditCents === 0) || (l.creditCents > 0 && l.debitCents === 0);
      if (!xor) {
        return {
          ok: false,
          error: "Cada partida deve informar apenas Débito ou Crédito com valor positivo.",
        };
      }
    }
  }

  const sortedExisting = [...existingLines].sort((a, b) => a.line_no - b.line_no);
  const existingById = new Map(sortedExisting.map((l) => [l.id, l]));

  // Check reconciliation locks on posted entries
  const locks = inspectEntryReconciliationLocks({
    entry,
    lines: sortedExisting,
    linkedTxn,
    bankAccounts,
    controls,
  });

  const dateChanged = nextDate !== entry.entry_date;
  const descChanged = trimmedDesc !== entry.description.trim();

  if (
    entry.status === "posted" &&
    (locks.hasBankReconciliation || locks.hasInternalReconciliation)
  ) {
    if (dateChanged) {
      return {
        ok: false,
        error: locks.hasBankReconciliation
          ? "Este lançamento está conciliado com extrato bancário. Desconcilie antes de alterar a data."
          : "Este lançamento possui conciliação interna D×C ativa. Desconcilie antes de alterar a data.",
      };
    }

    const lockedIds = new Set<string>([...locks.bankLockedLineIds, ...locks.internalLockedLineIds]);
    for (const lockedId of lockedIds) {
      const orig = existingById.get(lockedId);
      if (!orig) continue;
      const matchingNext = nextLines.find((nl) => nl.lineId === lockedId);
      if (!matchingNext) {
        return {
          ok: false,
          error:
            "Não é possível remover uma partida que possui conciliação ativa. Desconcilie antes.",
        };
      }
      if (
        matchingNext.account_id !== orig.account_id ||
        matchingNext.debitCents !== cents(orig.debit) ||
        matchingNext.creditCents !== cents(orig.credit)
      ) {
        return {
          ok: false,
          error: locks.bankLockedLineIds.has(lockedId)
            ? "A partida bancária conciliada está travada para conta e valor. Desconcilie antes de alterar esses campos."
            : "A partida conciliada internamente (D×C) está travada para conta e valor. Desconcilie antes de alterar esses campos.",
        };
      }
    }
  }

  // Pair updates in-place where lineId matches existing line; create extras; delete removed
  const keptExistingIds = new Set<string>();
  const updatedLines: SingleJournalEditPlan["updatedLines"] = [];
  const createdLines: SingleJournalEditPlan["createdLines"] = [];

  nextLines.forEach((nl, idx) => {
    const lineNo = idx + 1;
    const cleanMemo = nl.memo?.trim() ? nl.memo.trim().slice(0, 240) : null;
    if (nl.lineId && existingById.has(nl.lineId) && !keptExistingIds.has(nl.lineId)) {
      keptExistingIds.add(nl.lineId);
      updatedLines.push({
        lineId: nl.lineId,
        lineNo,
        accountId: nl.account_id,
        debitCents: nl.debitCents,
        creditCents: nl.creditCents,
        memo: cleanMemo,
        contactId: nl.contact_id ?? null,
        currency: nl.currency ?? currency,
      });
    } else {
      createdLines.push({
        lineNo,
        accountId: nl.account_id,
        debitCents: nl.debitCents,
        creditCents: nl.creditCents,
        memo: cleanMemo,
        contactId: nl.contact_id ?? null,
        currency: nl.currency ?? currency,
      });
    }
  });

  const deletedLineIds = sortedExisting.filter((l) => !keptExistingIds.has(l.id)).map((l) => l.id);

  const newTotalDebitCents = nextLines.reduce((acc, l) => acc + l.debitCents, 0);
  const newTotalCreditCents = nextLines.reduce((acc, l) => acc + l.creditCents, 0);

  // Detect changed fields
  const changedFields: string[] = [];
  if (dateChanged) changedFields.push("Data");
  if (descChanged) changedFields.push("Histórico");

  const linesChanged =
    createdLines.length > 0 ||
    deletedLineIds.length > 0 ||
    updatedLines.some((ul) => {
      const orig = existingById.get(ul.lineId);
      if (!orig) return true;
      return (
        ul.accountId !== orig.account_id ||
        ul.debitCents !== cents(orig.debit) ||
        ul.creditCents !== cents(orig.credit) ||
        (ul.memo ?? null) !== (orig.memo ?? null) ||
        ul.lineNo !== orig.line_no
      );
    });

  if (linesChanged) {
    const amountChanged =
      newTotalDebitCents !== cents(entry.total_debit) ||
      newTotalCreditCents !== cents(entry.total_credit) ||
      updatedLines.some((ul) => {
        const orig = existingById.get(ul.lineId);
        return orig
          ? ul.debitCents !== cents(orig.debit) || ul.creditCents !== cents(orig.credit)
          : true;
      });
    const accountChanged =
      createdLines.length > 0 ||
      deletedLineIds.length > 0 ||
      updatedLines.some((ul) => existingById.get(ul.lineId)?.account_id !== ul.accountId);

    if (accountChanged) changedFields.push("Contas");
    if (amountChanged) changedFields.push("Valor");
    if (!accountChanged && !amountChanged) changedFields.push("Partidas");
  }

  if (changedFields.length === 0) {
    return { ok: false, error: "Nenhuma alteração detectada para salvar." };
  }

  const aggregateDeltas =
    entry.status === "posted"
      ? computePostedEditAggregateDeltas({
          origin: entry.origin,
          oldDate: entry.entry_date,
          newDate: nextDate,
          oldLines: sortedExisting.map((l) => ({
            accountId: l.account_id,
            debitCents: cents(l.debit),
            creditCents: cents(l.credit),
          })),
          newLines: nextLines.map((l) => ({
            accountId: l.account_id,
            debitCents: l.debitCents,
            creditCents: l.creditCents,
          })),
        })
      : [];

  const beforeSnapshot: JournalEntryEditSnapshot = {
    entryId: entry.id,
    entryDate: entry.entry_date,
    description: entry.description,
    status: entry.status,
    origin: entry.origin,
    totalDebitCents: cents(entry.total_debit),
    totalCreditCents: cents(entry.total_credit),
    lines: sortedExisting.map((l) => ({
      id: l.id,
      lineNo: l.line_no,
      accountId: l.account_id,
      debitCents: cents(l.debit),
      creditCents: cents(l.credit),
      memo: l.memo ?? null,
      contactId: l.contact_id ?? null,
      currency: l.currency ?? currency,
    })),
  };

  return {
    ok: true,
    plan: {
      entryId: entry.id,
      status: entry.status,
      origin: entry.origin,
      oldEntryDate: entry.entry_date,
      newEntryDate: nextDate,
      oldDescription: entry.description,
      newDescription: trimmedDesc,
      newTotalDebitCents,
      newTotalCreditCents,
      updatedLines,
      createdLines,
      deletedLineIds,
      aggregateDeltas,
      beforeSnapshot,
      changedFields,
    },
  };
}

// ---- Batch field-selective editing (5B) ----

export interface BatchEditFieldSelection {
  updateDate: boolean;
  date: string;
  updateDebitAccount: boolean;
  debitAccountId: string;
  updateCreditAccount: boolean;
  creditAccountId: string;
  updateAmount: boolean;
  amountCents: number | null;
  updateDescription: boolean;
  description: string;
}

export interface BatchEditPreviewItem {
  plan: SingleJournalEditPlan;
  before: {
    date: string;
    debitAccountLabel: string;
    creditAccountLabel: string;
    amountCents: number;
    description: string;
  };
  after: {
    date: string;
    debitAccountLabel: string;
    creditAccountLabel: string;
    amountCents: number;
    description: string;
  };
}

export interface BatchEditBlockedItem {
  entryId: string;
  entryDate: string;
  description: string;
  reason: string;
}

export interface BatchEditPlanSummary {
  validSelection: boolean;
  selectionError: string | null;
  selectedFieldLabels: string[];
  editable: BatchEditPreviewItem[];
  blocked: BatchEditBlockedItem[];
  unchangedCount: number;
}

function accountLabel(acc: AccountRecord | undefined, fallbackId: string): string {
  return acc ? `${acc.code} · ${acc.description}` : fallbackId;
}

function sideSummaryLabel(
  lines: ReadonlyArray<{ accountId: string; amountCents: number }>,
  accountsById: ReadonlyMap<string, AccountRecord>,
): string {
  if (lines.length === 0) return "—";
  const first = lines[0]!;
  const label = accountLabel(accountsById.get(first.accountId), first.accountId);
  return lines.length === 1 ? label : `${label} (+${lines.length - 1})`;
}

/**
 * Evaluates a multi-entry field-selective batch edit before any write occurs.
 * ONLY fields explicitly enabled in `fields` are touched; every disabled field stays intact per entry.
 */
export function planJournalBatchEdit(params: {
  entries: readonly JournalEntryRecord[];
  linesByEntryId: ReadonlyMap<string, readonly JournalEntryLineRecord[]>;
  fields: BatchEditFieldSelection;
  accountsById: ReadonlyMap<string, AccountRecord>;
  bankAccounts: readonly BankAccountRecord[];
  linkedTxnById: ReadonlyMap<string, FinancialTransactionRecord>;
  controls: readonly Control[];
  closedPeriodDate: string | null;
  canEdit: boolean;
  currency: string;
}): BatchEditPlanSummary {
  const {
    entries,
    linesByEntryId,
    fields,
    accountsById,
    bankAccounts,
    linkedTxnById,
    controls,
    closedPeriodDate,
    canEdit,
    currency,
  } = params;

  const selectedFieldLabels: string[] = [];
  if (fields.updateDate) selectedFieldLabels.push("Data");
  if (fields.updateDebitAccount) selectedFieldLabels.push("Devedora");
  if (fields.updateCreditAccount) selectedFieldLabels.push("Credora");
  if (fields.updateAmount) selectedFieldLabels.push("Valor");
  if (fields.updateDescription) selectedFieldLabels.push("Histórico");

  if (!canEdit) {
    return {
      validSelection: false,
      selectionError: "Seu perfil não possui permissão para editar lançamentos.",
      selectedFieldLabels,
      editable: [],
      blocked: [],
      unchangedCount: 0,
    };
  }
  if (entries.length === 0) {
    return {
      validSelection: false,
      selectionError: "Selecione ao menos um lançamento na grade.",
      selectedFieldLabels,
      editable: [],
      blocked: [],
      unchangedCount: 0,
    };
  }
  if (selectedFieldLabels.length === 0) {
    return {
      validSelection: false,
      selectionError: "Marque ao menos um campo para alterar nos lançamentos selecionados.",
      selectedFieldLabels,
      editable: [],
      blocked: [],
      unchangedCount: 0,
    };
  }

  // Validate chosen field values globally first
  if (fields.updateDate) {
    if (!isValidIsoDate(fields.date)) {
      return {
        validSelection: false,
        selectionError: "Informe uma data válida para aplicar em lote.",
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
    if (closedPeriodDate && fields.date <= closedPeriodDate) {
      return {
        validSelection: false,
        selectionError: `A nova data ${formatDate(fields.date)} pertence ao período fechado até ${formatDate(closedPeriodDate)}.`,
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
  }
  if (fields.updateDebitAccount) {
    const acc = accountsById.get(fields.debitAccountId);
    if (!acc || acc.account_type !== "analytic" || !acc.is_active) {
      return {
        validSelection: false,
        selectionError: "Selecione uma conta Devedora analítica ativa.",
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
  }
  if (fields.updateCreditAccount) {
    const acc = accountsById.get(fields.creditAccountId);
    if (!acc || acc.account_type !== "analytic" || !acc.is_active) {
      return {
        validSelection: false,
        selectionError: "Selecione uma conta Credora analítica ativa.",
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
  }
  if (
    fields.updateDebitAccount &&
    fields.updateCreditAccount &&
    fields.debitAccountId === fields.creditAccountId
  ) {
    return {
      validSelection: false,
      selectionError: "A conta Devedora e a conta Credora não podem ser iguais.",
      selectedFieldLabels,
      editable: [],
      blocked: [],
      unchangedCount: 0,
    };
  }
  if (fields.updateAmount) {
    if (
      fields.amountCents === null ||
      !Number.isInteger(fields.amountCents) ||
      fields.amountCents <= 0
    ) {
      return {
        validSelection: false,
        selectionError: "Informe um valor positivo válido (maior que R$ 0,00).",
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
  }
  if (fields.updateDescription) {
    const trimmed = fields.description.trim();
    if (!trimmed) {
      return {
        validSelection: false,
        selectionError: "Informe o novo histórico a aplicar.",
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
    if (trimmed.length > 300) {
      return {
        validSelection: false,
        selectionError: "O histórico deve ter no máximo 300 caracteres.",
        selectedFieldLabels,
        editable: [],
        blocked: [],
        unchangedCount: 0,
      };
    }
  }

  const editable: BatchEditPreviewItem[] = [];
  const blocked: BatchEditBlockedItem[] = [];
  let unchangedCount = 0;

  for (const entry of entries) {
    const existingLines = [...(linesByEntryId.get(entry.id) ?? [])].sort(
      (a, b) => a.line_no - b.line_no,
    );
    const linkedTxn = entry.financial_transaction_id
      ? (linkedTxnById.get(entry.financial_transaction_id) ?? null)
      : null;

    if (existingLines.length < 2) {
      blocked.push({
        entryId: entry.id,
        entryDate: entry.entry_date,
        description: entry.description,
        reason: "Partidas do lançamento ainda não carregadas ou incompletas.",
      });
      continue;
    }

    const debitLines = existingLines.filter((l) => cents(l.debit) > 0);
    const creditLines = existingLines.filter((l) => cents(l.credit) > 0);

    // Reject ambiguous compound mutations cleanly
    if (fields.updateDebitAccount && debitLines.length !== 1) {
      blocked.push({
        entryId: entry.id,
        entryDate: entry.entry_date,
        description: entry.description,
        reason: `Lançamento composto com ${debitLines.length} partidas devedoras: edite individualmente para evitar ambiguidade.`,
      });
      continue;
    }
    if (fields.updateCreditAccount && creditLines.length !== 1) {
      blocked.push({
        entryId: entry.id,
        entryDate: entry.entry_date,
        description: entry.description,
        reason: `Lançamento composto com ${creditLines.length} partidas credoras: edite individualmente para evitar ambiguidade.`,
      });
      continue;
    }
    if (fields.updateAmount && (debitLines.length !== 1 || creditLines.length !== 1)) {
      blocked.push({
        entryId: entry.id,
        entryDate: entry.entry_date,
        description: entry.description,
        reason:
          "Lançamento composto (1:N ou N:M): alteração de valor em lote exige edição individual das partidas.",
      });
      continue;
    }

    const nextDate = fields.updateDate ? fields.date : entry.entry_date;
    const nextDescription = fields.updateDescription
      ? fields.description.trim()
      : entry.description;
    const nextLines: JournalEditLineInput[] = existingLines.map((line) => {
      const isDebit = cents(line.debit) > 0;
      const nextAccountId =
        isDebit && fields.updateDebitAccount
          ? fields.debitAccountId
          : !isDebit && fields.updateCreditAccount
            ? fields.creditAccountId
            : line.account_id;
      const nextDebitCents = isDebit
        ? fields.updateAmount && fields.amountCents !== null
          ? fields.amountCents
          : cents(line.debit)
        : 0;
      const nextCreditCents = !isDebit
        ? fields.updateAmount && fields.amountCents !== null
          ? fields.amountCents
          : cents(line.credit)
        : 0;
      return {
        lineId: line.id,
        account_id: nextAccountId,
        debitCents: nextDebitCents,
        creditCents: nextCreditCents,
        memo: line.memo ?? null,
        contact_id: line.contact_id ?? null,
        currency: line.currency ?? currency,
      };
    });

    // Guard against same debit & credit account on 1:1 entries
    const nextDebits = nextLines.filter((l) => l.debitCents > 0);
    const nextCredits = nextLines.filter((l) => l.creditCents > 0);
    if (
      nextDebits.length === 1 &&
      nextCredits.length === 1 &&
      nextDebits[0]!.account_id === nextCredits[0]!.account_id
    ) {
      blocked.push({
        entryId: entry.id,
        entryDate: entry.entry_date,
        description: entry.description,
        reason: "A conta Devedora e a conta Credora ficariam idênticas após a edição.",
      });
      continue;
    }

    const planResult = buildSingleJournalEditPlan({
      entry,
      existingLines,
      nextDate,
      nextDescription,
      nextLines,
      accountsById,
      bankAccounts,
      linkedTxn,
      controls,
      closedPeriodDate,
      canEdit,
      currency,
    });

    if (!planResult.ok) {
      if (planResult.error === "Nenhuma alteração detectada para salvar.") {
        unchangedCount += 1;
      } else {
        blocked.push({
          entryId: entry.id,
          entryDate: entry.entry_date,
          description: entry.description,
          reason: planResult.error,
        });
      }
      continue;
    }

    editable.push({
      plan: planResult.plan,
      before: {
        date: entry.entry_date,
        debitAccountLabel: sideSummaryLabel(
          debitLines.map((l) => ({ accountId: l.account_id, amountCents: cents(l.debit) })),
          accountsById,
        ),
        creditAccountLabel: sideSummaryLabel(
          creditLines.map((l) => ({ accountId: l.account_id, amountCents: cents(l.credit) })),
          accountsById,
        ),
        amountCents: cents(entry.total_debit),
        description: entry.description,
      },
      after: {
        date: planResult.plan.newEntryDate,
        debitAccountLabel: sideSummaryLabel(
          nextDebits.map((l) => ({ accountId: l.account_id, amountCents: l.debitCents })),
          accountsById,
        ),
        creditAccountLabel: sideSummaryLabel(
          nextCredits.map((l) => ({ accountId: l.account_id, amountCents: l.creditCents })),
          accountsById,
        ),
        amountCents: planResult.plan.newTotalDebitCents,
        description: planResult.plan.newDescription,
      },
    });
  }

  return {
    validSelection: true,
    selectionError: null,
    selectedFieldLabels,
    editable,
    blocked,
    unchangedCount,
  };
}
