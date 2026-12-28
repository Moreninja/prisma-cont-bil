import {
  doc,
  getDoc,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Transaction,
  type Timestamp,
} from "firebase/firestore";
import { db, handleFirestoreError, OperationType } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import {
  buildFinancialJournalLines,
  buildTransferJournalLines,
  validateJournalEntryLines,
  type BankAccountLike,
  type CategoryLike,
  type ChartAccountLike,
  type DraftJournalLine,
  type FinancialSplitLike,
} from "@/lib/accounting";
import { cents, schedule } from "@/lib/posting";
import { audit, controlRef, listControlsByKinds, writeControl, type Control } from "./controls";
import type { BankTransactionRecord } from "./db";
import {
  listFinancialSplitsByTxnIds,
  listFinancialTransactionsScoped,
  listJournalEntriesInRange,
  type FinancialSplitRecord,
  type FinancialTransactionRecord,
  type JournalEntryLineRecord,
  type JournalEntryRecord,
} from "./accounting-db";
import { deleteJournalEntriesPermanently } from "./journal-delete";
import { applyLocalMirrorMutation } from "./sync-engine";
import {
  evaluateUndoClassification,
  type BankTransferPairCandidate,
  type BulkUnreconcileMode,
  type BulkUnreconcilePlan,
  type RulePreviewItem,
} from "@/lib/reconciliation-classify";
import {
  buildDeltasFromDraftEntries,
  safeApplyMonthlyAggregateDeltas,
  type PostedDraftEntryForDelta,
} from "./monthly-aggregates";
import {
  createFirestoreRuleBatchApplyStore,
  executeRuleBatchApply,
  type BatchClassifyCachePatch,
  type BatchClassifyProgress,
  type BatchClassifyResult,
} from "./rule-batch-apply";

export type { BatchClassifyCachePatch, BatchClassifyProgress, BatchClassifyResult };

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

function tsToIso(value: unknown): string {
  if (
    value &&
    typeof value === "object" &&
    "toDate" in value &&
    typeof (value as Timestamp).toDate === "function"
  ) {
    return (value as Timestamp).toDate().toISOString();
  }
  return typeof value === "string" ? value : new Date().toISOString();
}

function parseFinancialSnap(
  entityId: string,
  id: string,
  data: Record<string, unknown>,
): FinancialTransactionRecord {
  return {
    id,
    entity_id: String(data["entityId"] ?? entityId),
    bank_transaction_id:
      typeof data["bankTransactionId"] === "string" ? data["bankTransactionId"] : null,
    bank_account_id: String(data["bankAccountId"] ?? ""),
    txn_date: String(data["txnDate"] ?? ""),
    competence_date: String(data["competenceDate"] ?? data["txnDate"] ?? ""),
    description: String(data["description"] ?? ""),
    contact_id: typeof data["contactId"] === "string" ? data["contactId"] : null,
    category_id: typeof data["categoryId"] === "string" ? data["categoryId"] : null,
    reference: typeof data["reference"] === "string" ? data["reference"] : null,
    amount: Number(data["amount"] ?? 0),
    currency: String(data["currency"] ?? "BRL"),
    classification_status:
      (data["classificationStatus"] as FinancialTransactionRecord["classification_status"]) ??
      "pending",
    accounting_status:
      (data["accountingStatus"] as FinancialTransactionRecord["accounting_status"]) ?? "pending",
    reconciliation_status:
      (data["reconciliationStatus"] as FinancialTransactionRecord["reconciliation_status"]) ??
      "pending",
    is_transfer: Boolean(data["isTransfer"] ?? false),
    transfer_pair_txn_id:
      typeof data["transferPairTxnId"] === "string" ? data["transferPairTxnId"] : null,
    journal_entry_id: typeof data["journalEntryId"] === "string" ? data["journalEntryId"] : null,
    has_splits: Boolean(data["hasSplits"] ?? false),
    ignore_reason: typeof data["ignoreReason"] === "string" ? data["ignoreReason"] : null,
    notes: typeof data["notes"] === "string" ? data["notes"] : null,
    created_at: tsToIso(data["createdAt"]),
    updated_at: tsToIso(data["updatedAt"]),
  };
}

function writeJournalEntryReturningLines(
  t: Transaction,
  entityId: string,
  ownerId: string,
  input: {
    entryDate: string;
    description: string;
    origin: JournalEntryRecord["origin"];
    lines: readonly DraftJournalLine[];
    accountsById: Map<string, ChartAccountLike>;
    idempotencyKey: string | null;
    financialTransactionId: string | null;
  },
): {
  entryId: string;
  entry: JournalEntryRecord;
  lines: JournalEntryLineRecord[];
  lineIdsByAccount: Array<{ lineId: string; accountId: string }>;
} {
  const check = validateJournalEntryLines(input.lines, input.accountsById);
  if (!check.valid) throw new Error(check.error ?? "Lançamento contábil inválido.");
  if (
    !input.entryDate ||
    new Date(input.entryDate).toISOString().slice(0, 10) !== input.entryDate
  ) {
    throw new Error("Data contábil inválida.");
  }

  const entryId = newDocId("jrn");
  const nowIso = new Date().toISOString();
  const common = {
    entityId,
    ownerId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  const totalDebit = input.lines.reduce((acc, l) => acc + cents(l.debit), 0) / 100;
  const totalCredit = input.lines.reduce((acc, l) => acc + cents(l.credit), 0) / 100;
  const entryDescription = clip(input.description, 300) || "Lançamento contábil";

  t.set(doc(db, "entities", entityId, "journal_entries", entryId), {
    ...common,
    entryDate: input.entryDate,
    description: entryDescription,
    origin: input.origin,
    status: "posted",
    totalDebit,
    totalCredit,
    idempotencyKey: input.idempotencyKey,
    reversalOf: null,
    reversedBy: null,
    financialTransactionId: input.financialTransactionId,
  });

  const entry: JournalEntryRecord = {
    id: entryId,
    entity_id: entityId,
    entry_date: input.entryDate,
    description: entryDescription,
    origin: input.origin,
    status: "posted",
    total_debit: totalDebit,
    total_credit: totalCredit,
    idempotency_key: input.idempotencyKey,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: input.financialTransactionId,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const lines: JournalEntryLineRecord[] = [];
  const lineIdsByAccount: Array<{ lineId: string; accountId: string }> = [];
  input.lines.forEach((line, idx) => {
    const lineId = newDocId("jln");
    const debitVal = cents(line.debit) / 100;
    const creditVal = cents(line.credit) / 100;
    const memoVal = clipNullable(line.memo, 240);
    const contactVal = line.contact_id || null;
    const currencyVal = line.currency ? sanitizeCurrency(line.currency) : null;
    lineIdsByAccount.push({ lineId, accountId: line.account_id });
    t.set(doc(db, "entities", entityId, "journal_entry_lines", lineId), {
      ...common,
      entryId,
      lineNo: idx + 1,
      accountId: line.account_id,
      debit: debitVal,
      credit: creditVal,
      debitCents: cents(line.debit),
      creditCents: cents(line.credit),
      memo: memoVal,
      contactId: contactVal,
      currency: currencyVal,
    });
    lines.push({
      id: lineId,
      entity_id: entityId,
      entry_id: entryId,
      line_no: idx + 1,
      account_id: line.account_id,
      debit: debitVal,
      credit: creditVal,
      memo: memoVal,
      contact_id: contactVal,
      currency: currencyVal,
      created_at: nowIso,
      updated_at: nowIso,
    });
  });

  audit(t, entityId, ownerId, input.description, {
    lancamento: entryId,
    origem: input.origin,
    data: input.entryDate,
  });

  return { entryId, entry, lines, lineIdsByAccount };
}

/**
 * Ensures `financial_transactions/ft_<bankTxn.id>` exists for an imported bank statement row.
 * Never alters existing posted/reconciled documents.
 */
export async function ensureFinancialTransactionForBankTxn(
  entityId: string,
  ownerId: string,
  bankTxn: BankTransactionRecord,
  initial?: {
    competenceDate?: string | undefined;
    description?: string | undefined;
    contactId?: string | null | undefined;
    categoryId?: string | null | undefined;
    reference?: string | null | undefined;
    notes?: string | null | undefined;
    classificationStatus?: FinancialTransactionRecord["classification_status"] | undefined;
    ignoreReason?: string | null | undefined;
  },
): Promise<FinancialTransactionRecord> {
  const finId = `ft_${bankTxn.id}`;
  const ref = doc(db, "entities", entityId, "financial_transactions", finId);
  const existing = await getDoc(ref);
  if (existing.exists()) {
    return parseFinancialSnap(entityId, existing.id, existing.data() as Record<string, unknown>);
  }
  assertOnlineForWrite("criar movimentação financeira");

  const categoryId = initial?.categoryId ?? null;
  const classificationStatus =
    initial?.classificationStatus ?? (categoryId ? "classified" : "pending");
  const competenceDate = initial?.competenceDate || bankTxn.txn_date;
  const description =
    clip(initial?.description || bankTxn.original_description, 300) || "Movimento bancário";
  const reference = clipNullable(
    initial?.reference !== undefined ? initial.reference : bankTxn.original_history,
    200,
  );
  const notes = clipNullable(initial?.notes !== undefined ? initial.notes : bankTxn.notes, 500);
  const ignoreReason = clipNullable(initial?.ignoreReason ?? null, 240);

  try {
    await setDoc(ref, {
      entityId,
      ownerId,
      bankTransactionId: bankTxn.id,
      bankAccountId: bankTxn.bank_account_id,
      txnDate: bankTxn.txn_date,
      competenceDate,
      description,
      contactId: initial?.contactId || null,
      categoryId,
      reference,
      amount: roundMoney(bankTxn.amount),
      amountCents: cents(bankTxn.amount),
      currency: sanitizeCurrency(bankTxn.currency),
      classificationStatus,
      accountingStatus: "pending",
      reconciliationStatus: "pending",
      isTransfer: false,
      transferPairTxnId: null,
      journalEntryId: null,
      hasSplits: false,
      ignoreReason,
      notes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `entities/${entityId}/financial_transactions/${finId}`,
    );
  }

  const created = await getDoc(ref);
  if (!created.exists()) {
    throw new Error("Não foi possível confirmar a criação da movimentação financeira.");
  }
  const parsed = parseFinancialSnap(
    entityId,
    created.id,
    created.data() as Record<string, unknown>,
  );
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [{ collection: "financial_transactions", records: [parsed] }],
  });
  return parsed;
}

async function createMatchAndMarkReconciled(params: {
  entityId: string;
  ownerId: string;
  bankAccount: BankAccountLike;
  bankTxnId: string;
  bankLineId: string;
  financialId: string;
  matchDate: string;
  amountCents: number;
  mode: "classify" | "transfer";
}): Promise<string> {
  const {
    entityId,
    ownerId,
    bankAccount,
    bankTxnId,
    bankLineId,
    financialId,
    matchDate,
    amountCents,
    mode,
  } = params;
  const matchId = newDocId(mode === "transfer" ? "match_trf" : "match_cls");
  const nowIso = new Date().toISOString();
  const bankLockControl: Control = {
    id: `lock_${bankTxnId}`,
    kind: "lock",
    name: "Vínculo",
    date: matchDate,
    amount: 0,
    data: { match: matchId },
    updated: nowIso,
  };
  const ledgerLockControl: Control = {
    id: `lock_${bankLineId}`,
    kind: "lock",
    name: "Vínculo",
    date: matchDate,
    amount: 0,
    data: { match: matchId },
    updated: nowIso,
  };
  const matchControl: Control = {
    id: matchId,
    kind: "match",
    name: bankAccount.name,
    date: matchDate,
    amount: amountCents,
    data: {
      bank: bankTxnId,
      ledger: bankLineId,
      account: bankAccount.id,
      mode,
    },
    updated: nowIso,
  };

  await runTransaction(db, async (t) => {
    const bankLockRef = controlRef(entityId, bankLockControl.id);
    const ledgerLockRef = controlRef(entityId, ledgerLockControl.id);
    const finRef = doc(db, "entities", entityId, "financial_transactions", financialId);

    const [bankLockSnap, ledgerLockSnap, finSnap] = await Promise.all([
      t.get(bankLockRef),
      t.get(ledgerLockRef),
      t.get(finRef),
    ]);

    if (bankLockSnap.get("data.match") || ledgerLockSnap.get("data.match")) {
      throw new Error("Este movimento já possui uma conciliação ativa. Atualize a tela.");
    }
    if (!finSnap.exists()) {
      throw new Error("Movimentação financeira não encontrada para conciliação.");
    }

    writeControl(t, entityId, ownerId, bankLockControl);
    writeControl(t, entityId, ownerId, ledgerLockControl);
    writeControl(t, entityId, ownerId, matchControl);

    // Branch 3 of firestore.rules (reconciliationStatus + updatedAt ONLY)
    t.update(finRef, {
      reconciliationStatus: "reconciled",
      updatedAt: serverTimestamp(),
    });

    audit(
      t,
      entityId,
      ownerId,
      mode === "transfer" ? "Transferência conciliada" : "Classificação e conciliação",
      {
        grupo: matchId,
        extrato: bankTxnId,
        partida: bankLineId,
      },
    );
  });

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      {
        collection: "controls",
        records: [bankLockControl, ledgerLockControl, matchControl],
      },
    ],
    patches: [
      {
        collection: "financial_transactions",
        ids: [financialId],
        patch: { reconciliation_status: "reconciled", updated_at: nowIso },
      },
    ],
  });

  return matchId;
}

/**
 * Classifies a bank statement row (single category OR splits), posts the double-entry journal entry,
 * and immediately reconciles the bank statement row 1:1 with its generated bank ledger line.
 */
export async function classifyPostAndReconcileStatement(params: {
  entityId: string;
  ownerId: string;
  bankTxn: BankTransactionRecord;
  bankAccount: BankAccountLike;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  existingSplits: readonly FinancialSplitRecord[];
  categoryId?: string | null | undefined;
  splits?: readonly FinancialSplitLike[] | undefined;
  contactId?: string | null | undefined;
  reference?: string | null | undefined;
  competenceDate?: string | undefined;
  description?: string | undefined;
  notes?: string | null | undefined;
}): Promise<{ financialId: string; entryId: string; matchId: string }> {
  const {
    entityId,
    ownerId,
    bankTxn,
    bankAccount,
    categoriesById,
    accountsById,
    existingSplits,
    categoryId = null,
    splits,
    contactId,
    reference,
    competenceDate,
    description,
    notes,
  } = params;

  assertOnlineForWrite("classificar e conciliar movimento");
  const isSplitMode = Boolean(splits && splits.length > 0);
  if (!isSplitMode && !categoryId) {
    throw new Error("Selecione uma categoria para classificar o movimento.");
  }

  // Step 1: Ensure ft_<bankTxn.id> exists and save classification / splits while accountingStatus == "pending"
  let fin = await ensureFinancialTransactionForBankTxn(entityId, ownerId, bankTxn, {
    competenceDate,
    description,
    contactId,
    categoryId: isSplitMode ? null : categoryId,
    reference,
    notes,
    classificationStatus: isSplitMode ? "pending" : "classified",
  });

  if (fin.accounting_status === "posted") {
    throw new Error(
      "Este movimento já está contabilizado. Desfaça a classificação antes de alterar.",
    );
  }
  if (fin.reconciliation_status === "reconciled") {
    throw new Error("Este movimento já está conciliado. Desconcilie antes de classificar.");
  }

  const { saveFinancialSplits, updateFinancialClassification } = await import("./accounting-db");

  if (isSplitMode && splits) {
    // Update optional metadata first if changed
    if (
      competenceDate !== undefined ||
      description !== undefined ||
      contactId !== undefined ||
      reference !== undefined ||
      notes !== undefined
    ) {
      await updateFinancialClassification(entityId, fin.id, {
        ...(competenceDate !== undefined ? { competenceDate } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(contactId !== undefined ? { contactId } : {}),
        ...(reference !== undefined ? { reference } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ignoreReason: null,
      });
    }
    await saveFinancialSplits(entityId, ownerId, fin.id, existingSplits, splits);
  } else {
    // Clear stale splits if any existed on this pending movement
    const staleSplits = existingSplits.filter((s) => s.financial_transaction_id === fin.id);
    if (staleSplits.length > 0 || fin.has_splits) {
      await saveFinancialSplits(entityId, ownerId, fin.id, staleSplits, []);
    }
    await updateFinancialClassification(entityId, fin.id, {
      categoryId,
      classificationStatus: "classified",
      ignoreReason: null,
      ...(competenceDate !== undefined ? { competenceDate } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(contactId !== undefined ? { contactId } : {}),
      ...(reference !== undefined ? { reference } : {}),
      ...(notes !== undefined ? { notes } : {}),
    });
  }

  // Re-read fresh financial doc so timestamp & fields are 100% consistent
  const freshSnap = await getDoc(doc(db, "entities", entityId, "financial_transactions", fin.id));
  if (!freshSnap.exists()) {
    throw new Error("Movimentação financeira não encontrada após salvar classificação.");
  }
  fin = parseFinancialSnap(entityId, freshSnap.id, freshSnap.data() as Record<string, unknown>);

  const effectiveSplits: FinancialSplitLike[] = isSplitMode && splits ? [...splits] : [];

  const built = buildFinancialJournalLines({
    txn: fin,
    bankAccount,
    categoriesById,
    accountsById,
    splits: effectiveSplits,
  });

  // Step 2 (Transaction 1): Write journal entries + lines and mark financial_transaction as posted (Branch 2)
  const { entryId, bankLineId, postedForAgg, createdEntries, createdLines } = await runTransaction(
    db,
    async (t) => {
      const finRef = doc(db, "entities", entityId, "financial_transactions", fin.id);
      const snap = await t.get(finRef);
      if (
        !snap.exists() ||
        snap.get("accountingStatus") !== "pending" ||
        snap.get("journalEntryId") ||
        snap.get("classificationStatus") === "ignored"
      ) {
        throw new Error("Movimento alterado ou já contabilizado. Atualize a tela.");
      }

      const policySnap = await t.get(controlRef(entityId, "policy"));
      const plan = schedule(
        built.lines,
        fin.txn_date,
        fin.competence_date || fin.txn_date,
        fin.has_splits ? effectiveSplits.map((s) => s.category_id) : [fin.category_id ?? ""],
        (policySnap.get("data") as Record<string, string> | undefined) ?? {},
      );
      const key = plan.length === 2 ? newDocId("pair") : `fin_${fin.id}`;

      const written = plan.map((p, idx) =>
        writeJournalEntryReturningLines(t, entityId, ownerId, {
          entryDate: p.date,
          description:
            (plan.length === 2 ? (idx ? "Liquidação • " : "Competência • ") : "") +
            fin.description +
            (fin.reference ? ` — ${fin.reference}` : ""),
          origin: "financial",
          lines: p.lines,
          accountsById,
          idempotencyKey: key,
          financialTransactionId: fin.id,
        }),
      );

      const liquidation = written.at(-1)!;
      const bankLine = liquidation.lineIdsByAccount.find(
        (l) => l.accountId === bankAccount.ledger_account_id,
      );
      if (!bankLine) {
        throw new Error("Não foi possível localizar a partida bancária do lançamento gerado.");
      }

      // Branch 2 of firestore.rules (classificationStatus, accountingStatus, journalEntryId, updatedAt)
      t.update(finRef, {
        classificationStatus: "classified",
        accountingStatus: "posted",
        journalEntryId: liquidation.entryId,
        updatedAt: serverTimestamp(),
      });

      const entriesForAgg: PostedDraftEntryForDelta[] = plan.map((p) => ({
        entryDate: p.date,
        origin: "financial",
        lines: p.lines,
      }));

      return {
        entryId: liquidation.entryId,
        bankLineId: bankLine.lineId,
        postedForAgg: entriesForAgg,
        createdEntries: written.map((w) => w.entry),
        createdLines: written.flatMap((w) => w.lines),
      };
    },
  );

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "journal_entries", records: createdEntries },
      { collection: "journal_entry_lines", records: createdLines },
    ],
    patches: [
      {
        collection: "financial_transactions",
        ids: [fin.id],
        patch: {
          classification_status: "classified",
          accounting_status: "posted",
          journal_entry_id: entryId,
          updated_at: new Date().toISOString(),
        },
      },
    ],
  });

  await safeApplyMonthlyAggregateDeltas(
    entityId,
    ownerId,
    buildDeltasFromDraftEntries(postedForAgg, 1),
    postedForAgg.length,
  );

  // Step 3 (Transaction 2): Create 1:1 reconciliation match + locks + mark reconciled (Branch 3)
  const matchId = await createMatchAndMarkReconciled({
    entityId,
    ownerId,
    bankAccount,
    bankTxnId: bankTxn.id,
    bankLineId,
    financialId: fin.id,
    matchDate: bankTxn.txn_date,
    amountCents: cents(bankTxn.amount),
    mode: "classify",
  });

  return { financialId: fin.id, entryId, matchId };
}

/**
 * Posts a legacy classified (but not yet posted) financial transaction and auto-reconciles it.
 */
export async function postExistingClassifiedAndReconcile(params: {
  entityId: string;
  ownerId: string;
  bankTxn: BankTransactionRecord;
  financial: FinancialTransactionRecord;
  bankAccount: BankAccountLike;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  splits: readonly FinancialSplitRecord[];
}): Promise<{ financialId: string; entryId: string; matchId: string }> {
  const {
    entityId,
    ownerId,
    bankTxn,
    financial,
    bankAccount,
    categoriesById,
    accountsById,
    splits,
  } = params;
  assertOnlineForWrite("contabilizar e conciliar movimento");
  const txnSplits = splits.filter((s) => s.financial_transaction_id === financial.id);

  return classifyPostAndReconcileStatement({
    entityId,
    ownerId,
    bankTxn,
    bankAccount,
    categoriesById,
    accountsById,
    existingSplits: splits,
    categoryId: financial.has_splits ? null : financial.category_id,
    splits: financial.has_splits
      ? txnSplits.map((s) => ({
          category_id: s.category_id,
          contact_id: s.contact_id,
          reference: s.reference,
          amount: s.amount,
        }))
      : undefined,
    contactId: financial.contact_id,
    reference: financial.reference,
    competenceDate: financial.competence_date,
    description: financial.description,
    notes: financial.notes,
  });
}

/**
 * Classifies, posts, and auto-reconciles multiple selected bank statement rows with one category.
 */
export async function classifyPostAndReconcileBatch(params: {
  entityId: string;
  ownerId: string;
  bankTxns: readonly BankTransactionRecord[];
  bankAccount: BankAccountLike;
  categoryId: string;
  contactId?: string | null | undefined;
  reference?: string | null | undefined;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  existingSplits: readonly FinancialSplitRecord[];
  onProgress?: ((progress: BatchClassifyProgress) => void) | undefined;
}): Promise<BatchClassifyResult> {
  const {
    entityId,
    ownerId,
    bankTxns,
    bankAccount,
    categoryId,
    contactId,
    reference,
    categoriesById,
    accountsById,
    existingSplits,
    onProgress,
  } = params;

  assertOnlineForWrite("classificar movimentos em lote");
  let succeeded = 0;
  const failed: BatchClassifyResult["failed"] = [];
  const total = bankTxns.length;

  for (let i = 0; i < total; i += 1) {
    const bt = bankTxns[i]!;
    onProgress?.({
      current: i,
      total,
      label: `Classificando e conciliando ${i + 1} de ${total}: ${bt.original_description.slice(0, 48)}`,
    });
    try {
      await classifyPostAndReconcileStatement({
        entityId,
        ownerId,
        bankTxn: bt,
        bankAccount,
        categoriesById,
        accountsById,
        existingSplits,
        categoryId,
        ...(contactId !== undefined ? { contactId } : {}),
        ...(reference !== undefined ? { reference } : {}),
      });
      succeeded += 1;
    } catch (err) {
      failed.push({
        bankTxnId: bt.id,
        description: bt.original_description,
        error: err instanceof Error ? err.message : "Erro ao classificar movimento.",
      });
    }
  }

  onProgress?.({ current: total, total, label: "Concluído." });
  return {
    succeeded,
    failed,
    patch: {
      financialTransactions: [],
      journalEntries: [],
      journalEntryLines: [],
      controls: [],
      updatedAggMonthControls: [],
      aggDeltas: [],
      postedEntryCountDelta: 0,
    },
  };
}

/**
 * Applies confirmed preview items from Classification Rules in parallel atomic Firestore
 * batches respecting both the 500-write and 20-rule-read limits, updating monthly aggregates
 * once at the end and returning a complete cache patch payload.
 */
export async function applyRulePreviewAndReconcile(params: {
  entityId: string;
  ownerId: string;
  items: readonly RulePreviewItem[];
  bankAccount: BankAccountLike;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  existingSplits: readonly FinancialSplitRecord[];
  policyData?: Record<string, string> | undefined;
  onProgress?: ((progress: BatchClassifyProgress) => void) | undefined;
}): Promise<BatchClassifyResult> {
  const {
    entityId,
    ownerId,
    items,
    bankAccount,
    categoriesById,
    accountsById,
    existingSplits,
    policyData,
    onProgress,
  } = params;

  assertOnlineForWrite("aplicar regras em lote");
  const store = createFirestoreRuleBatchApplyStore(entityId, ownerId, policyData);
  const result = await executeRuleBatchApply(store, {
    entityId,
    items,
    bankAccount,
    categoriesById,
    accountsById,
    existingSplits,
    onProgress,
  });

  if (result.succeeded > 0) {
    const upserts: Array<{
      collection: "financial_transactions" | "journal_entries" | "journal_entry_lines" | "controls";
      records: ReadonlyArray<{ id: string }>;
    }> = [];
    if (result.patch.financialTransactions.length > 0) {
      upserts.push({
        collection: "financial_transactions",
        records: result.patch.financialTransactions,
      });
    }
    if (result.patch.journalEntries.length > 0) {
      upserts.push({ collection: "journal_entries", records: result.patch.journalEntries });
    }
    if (result.patch.journalEntryLines.length > 0) {
      upserts.push({ collection: "journal_entry_lines", records: result.patch.journalEntryLines });
    }
    const controlUpserts = [...result.patch.controls, ...result.patch.updatedAggMonthControls];
    if (controlUpserts.length > 0) {
      upserts.push({ collection: "controls", records: controlUpserts });
    }
    const deletedSplitIds = result.patch.deletedSplitIds ?? [];
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts,
      ...(deletedSplitIds.length > 0
        ? { deletes: [{ collection: "financial_splits", ids: deletedSplitIds }] }
        : {}),
    });
  }

  return result;
}

/**
 * Undoes classification on a bank statement row by:
 * 1. Validating upfront (open period, no active title payment) — zero writes if blocked.
 * 2. Un-reconciling active match(es) & releasing locks (Branch 3).
 * 3. Permanently deleting generated journal entry(ies) & lines via `deleteJournalEntriesPermanently` (ZERO reversals!).
 * 4. Clearing category / splits / classificationStatus back to "pending" (Branch 1).
 */
export async function undoStatementClassification(params: {
  entityId: string;
  ownerId: string;
  bankTxn: BankTransactionRecord;
}): Promise<{
  deletedEntriesCount: number;
  unreconciledCount: number;
  isTransfer: boolean;
}> {
  const { entityId, ownerId, bankTxn } = params;
  assertOnlineForWrite("desfazer classificação");

  // Step 1: Scoped fresh reads + upfront validation (zero full-collection scans, zero writes if blocked)
  const [scopedControls, dayFinancial] = await Promise.all([
    listControlsByKinds(entityId, ownerId, ["period", "match", "lock", "paid"]),
    listFinancialTransactionsScoped(entityId, ownerId, {
      bankAccountId: bankTxn.bank_account_id,
      startDate: bankTxn.txn_date,
      endDate: bankTxn.txn_date,
    }),
  ]);

  let allFinancial: FinancialTransactionRecord[] = dayFinancial;
  let primaryFin = allFinancial.find((f) => f.bank_transaction_id === bankTxn.id) ?? null;

  // Fallback for rare manual date mismatch: scope to just this bank account
  if (!primaryFin) {
    allFinancial = await listFinancialTransactionsScoped(entityId, ownerId, {
      bankAccountId: bankTxn.bank_account_id,
    });
    primaryFin = allFinancial.find((f) => f.bank_transaction_id === bankTxn.id) ?? null;
  }

  // If this is a transfer, also fetch the single counterparty financial_transaction doc by ID
  if (
    primaryFin?.is_transfer &&
    primaryFin.transfer_pair_txn_id &&
    !allFinancial.some((f) => f.id === primaryFin.transfer_pair_txn_id)
  ) {
    const pairSnap = await getDoc(
      doc(db, "entities", entityId, "financial_transactions", primaryFin.transfer_pair_txn_id),
    );
    if (pairSnap.exists()) {
      allFinancial = [
        ...allFinancial,
        parseFinancialSnap(entityId, pairSnap.id, pairSnap.data() as Record<string, unknown>),
      ];
    }
  }

  // Scope journal entry reads to only the involved dates + explicit journal_entry_id docs
  const candidateFins = primaryFin
    ? [
        primaryFin,
        ...(primaryFin.transfer_pair_txn_id
          ? allFinancial.filter((f) => f.id === primaryFin.transfer_pair_txn_id)
          : []),
      ]
    : [];
  const relevantDates = [
    bankTxn.txn_date,
    ...candidateFins.flatMap((f) => [f.txn_date, f.competence_date]),
  ].filter(Boolean);
  const minEntryDate =
    relevantDates.length > 0 ? relevantDates.slice().sort()[0]! : bankTxn.txn_date;
  const maxEntryDate =
    relevantDates.length > 0
      ? relevantDates.slice().sort()[relevantDates.length - 1]!
      : bankTxn.txn_date;

  const rangedEntries =
    candidateFins.length > 0
      ? await listJournalEntriesInRange(entityId, ownerId, {
          startDate: minEntryDate,
          endDate: maxEntryDate,
        })
      : [];
  const entriesMap = new Map<string, JournalEntryRecord>(rangedEntries.map((e) => [e.id, e]));

  for (const fin of candidateFins) {
    if (fin.journal_entry_id && !entriesMap.has(fin.journal_entry_id)) {
      const entrySnap = await getDoc(
        doc(db, "entities", entityId, "journal_entries", fin.journal_entry_id),
      );
      if (entrySnap.exists()) {
        const d = entrySnap.data() as Record<string, unknown>;
        entriesMap.set(entrySnap.id, {
          id: entrySnap.id,
          entity_id: String(d["entityId"] ?? entityId),
          entry_date: String(d["entryDate"] ?? ""),
          description: String(d["description"] ?? ""),
          origin: (d["origin"] as JournalEntryRecord["origin"]) ?? "manual",
          status: (d["status"] as JournalEntryRecord["status"]) ?? "posted",
          total_debit: Number(d["totalDebit"] ?? 0),
          total_credit: Number(d["totalCredit"] ?? 0),
          idempotency_key: typeof d["idempotencyKey"] === "string" ? d["idempotencyKey"] : null,
          reversal_of: typeof d["reversalOf"] === "string" ? d["reversalOf"] : null,
          reversed_by: typeof d["reversedBy"] === "string" ? d["reversedBy"] : null,
          financial_transaction_id:
            typeof d["financialTransactionId"] === "string" ? d["financialTransactionId"] : null,
          created_at: tsToIso(d["createdAt"]),
          updated_at: tsToIso(d["updatedAt"]),
        });
      }
    }
  }

  const allEntries = [...entriesMap.values()];
  const plan = evaluateUndoClassification({
    bankTxn,
    allFinancial,
    allEntries,
    allControls: scopedControls,
  });

  if (!plan.canUndo || !plan.financial) {
    throw new Error(
      plan.blockers[0]?.message ?? "Não foi possível desfazer a classificação deste movimento.",
    );
  }

  const splitAffectedIds = (
    plan.counterpartyFinancial ? [plan.financial, plan.counterpartyFinancial] : [plan.financial]
  )
    .filter((f) => f.has_splits)
    .map((f) => f.id);
  const allSplits: FinancialSplitRecord[] =
    splitAffectedIds.length > 0
      ? await listFinancialSplitsByTxnIds(entityId, ownerId, splitAffectedIds)
      : [];

  // Step 2: Un-reconcile any active matches touching this statement (and transfer counterparty)
  let unreconciledCount = 0;
  const affectedFins = plan.counterpartyFinancial
    ? [plan.financial, plan.counterpartyFinancial]
    : [plan.financial];

  for (const matchCtrl of plan.activeMatches) {
    const bankIds = (matchCtrl.data["bank"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ledgerIds = (matchCtrl.data["ledger"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const lockIds = bankIds.concat(ledgerIds);

    const linkedFinIds = allFinancial
      .filter((f) => f.bank_transaction_id && bankIds.includes(f.bank_transaction_id))
      .map((f) => f.id);

    await runTransaction(db, async (t) => {
      const [lockSnaps, finSnaps] = await Promise.all([
        Promise.all(lockIds.map((id) => t.get(controlRef(entityId, `lock_${id}`)))),
        Promise.all(
          linkedFinIds.map((id) =>
            t.get(doc(db, "entities", entityId, "financial_transactions", id)),
          ),
        ),
      ]);

      for (const lockSnap of lockSnaps) {
        if ((lockSnap.get("data.match") ?? "") !== matchCtrl.id) {
          throw new Error(
            "Conciliação alterada por outra ação. Atualize a tela e tente novamente.",
          );
        }
        writeControl(t, entityId, ownerId, {
          id: lockSnap.id,
          kind: "lock",
          name: "Vínculo",
          date: matchCtrl.date,
          amount: 0,
          data: { match: "" },
        });
      }

      for (const finSnap of finSnaps) {
        if (!finSnap.exists()) continue;
        // Branch 3 of firestore.rules
        t.update(finSnap.ref, {
          reconciliationStatus: "pending",
          updatedAt: serverTimestamp(),
        });
      }

      writeControl(t, entityId, ownerId, {
        ...matchCtrl,
        data: { ...matchCtrl.data, undone: "1" },
      });
    });

    const step2NowIso = new Date().toISOString();
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [
        {
          collection: "controls",
          records: [
            ...lockIds.map((id) => ({
              id: `lock_${id}`,
              kind: "lock",
              name: "Vínculo",
              date: matchCtrl.date,
              amount: 0,
              data: { match: "" },
              updated: step2NowIso,
            })),
            {
              ...matchCtrl,
              data: { ...matchCtrl.data, undone: "1" },
              updated: step2NowIso,
            },
          ],
        },
      ],
      ...(linkedFinIds.length > 0
        ? {
            patches: [
              {
                collection: "financial_transactions",
                ids: linkedFinIds,
                patch: { reconciliation_status: "pending", updated_at: step2NowIso },
              },
            ],
          }
        : {}),
    });

    unreconciledCount += 1;
  }

  // Step 3: Permanently delete journal entry(ies) and lines (ZERO reversals!)
  let deletedEntriesCount = 0;
  if (plan.targetEntryIds.length > 0) {
    const delResult = await deleteJournalEntriesPermanently(entityId, ownerId, plan.targetEntryIds);
    deletedEntriesCount = delResult.deletedEntriesCount;
  }

  // Step 4: Clear classification & splits on affected financial_transactions (now accountingStatus == "pending")
  const { saveFinancialSplits } = await import("./accounting-db");
  for (const fin of affectedFins) {
    const finSplits = allSplits.filter((s) => s.financial_transaction_id === fin.id);
    if (finSplits.length > 0 || fin.has_splits) {
      await saveFinancialSplits(entityId, ownerId, fin.id, finSplits, []);
    }
    const wb = writeBatch(db);
    // Branch 1 of firestore.rules (while accountingStatus == "pending")
    wb.update(doc(db, "entities", entityId, "financial_transactions", fin.id), {
      categoryId: null,
      hasSplits: false,
      classificationStatus: "pending",
      ignoreReason: null,
      updatedAt: serverTimestamp(),
    });
    audit(wb, entityId, ownerId, "Classificação desfeita", {
      movimento: fin.id,
      extrato: fin.bank_transaction_id ?? "",
      lancamentos_excluidos: String(deletedEntriesCount),
    });
    await wb.commit();
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      patches: [
        {
          collection: "financial_transactions",
          ids: [fin.id],
          patch: {
            category_id: null,
            has_splits: false,
            classification_status: "pending",
            ignore_reason: null,
            updated_at: new Date().toISOString(),
          },
        },
      ],
    });
  }

  return {
    deletedEntriesCount,
    unreconciledCount,
    isTransfer: plan.isTransfer,
  };
}

/**
 * Confirms an own-account transfer pair detected from bank statements (or manual financial rows),
 * posts the transfer journal entry(ies), and auto-reconciles both bank statement sides.
 */
export async function confirmBankTransferPairAndReconcile(params: {
  entityId: string;
  ownerId: string;
  pair: BankTransferPairCandidate;
  accountsById: Map<string, ChartAccountLike>;
}): Promise<{ entryId: string; reconciledSides: number }> {
  const { entityId, ownerId, pair, accountsById } = params;
  assertOnlineForWrite("confirmar transferência bancária");

  if (pair.closedReason) {
    throw new Error(pair.closedReason);
  }

  // Ensure both financial_transactions exist
  const outFin = pair.outgoingBankTxn
    ? await ensureFinancialTransactionForBankTxn(entityId, ownerId, pair.outgoingBankTxn)
    : pair.outgoingFinancial;
  const inFin = pair.incomingBankTxn
    ? await ensureFinancialTransactionForBankTxn(entityId, ownerId, pair.incomingBankTxn)
    : pair.incomingFinancial;

  if (!outFin || !inFin) {
    throw new Error("Não foi possível preparar as movimentações da transferência.");
  }

  const built = buildTransferJournalLines({
    outgoing: outFin,
    incoming: inFin,
    outgoingBank: pair.outgoingBank,
    incomingBank: pair.incomingBank,
    accountsById,
  });

  // Transaction 1: Write transfer journal entry(ies) & update both financial_transactions (Branch 2)
  const { entryId, outBankLineId, inBankLineId, postedForAgg, createdEntries, createdLines } =
    await runTransaction(db, async (t) => {
      const outRef = doc(db, "entities", entityId, "financial_transactions", outFin.id);
      const inRef = doc(db, "entities", entityId, "financial_transactions", inFin.id);
      const [outSnap, inSnap] = await Promise.all([t.get(outRef), t.get(inRef)]);

      for (const snap of [outSnap, inSnap]) {
        if (
          !snap.exists() ||
          snap.get("accountingStatus") !== "pending" ||
          snap.get("journalEntryId") ||
          snap.get("classificationStatus") === "ignored"
        ) {
          throw new Error(
            "Um dos lados da transferência já foi contabilizado ou alterado. Atualize a tela.",
          );
        }
      }

      const splitDates = outFin.txn_date !== inFin.txn_date;
      let transitAccountId: string | null = null;
      if (splitDates) {
        const policySnap = await t.get(controlRef(entityId, "policy"));
        const raw = policySnap.get("data.transit");
        transitAccountId = typeof raw === "string" && raw.trim() ? raw.trim() : null;
        if (!transitAccountId || built.lines.some((l) => l.account_id === transitAccountId)) {
          throw new Error(
            "Configure a conta de trânsito em Configurações para transferências entre datas diferentes.",
          );
        }
      }

      const key = splitDates ? newDocId("pair") : `trf_${outFin.id}_${inFin.id}`;
      const firstLines: DraftJournalLine[] = splitDates
        ? [{ ...built.lines[0]!, account_id: transitAccountId! }, built.lines[1]!]
        : built.lines;

      const firstWritten = writeJournalEntryReturningLines(t, entityId, ownerId, {
        entryDate: outFin.txn_date,
        description: built.description,
        origin: "transfer",
        lines: firstLines,
        accountsById,
        idempotencyKey: key,
        financialTransactionId: outFin.id,
      });

      const entriesForAgg: PostedDraftEntryForDelta[] = [
        { entryDate: outFin.txn_date, origin: "transfer", lines: firstLines },
      ];
      const writtenEntries: JournalEntryRecord[] = [firstWritten.entry];
      const writtenLines: JournalEntryLineRecord[] = [...firstWritten.lines];

      const outLine = firstWritten.lineIdsByAccount.find(
        (l) => l.accountId === pair.outgoingBank.ledger_account_id,
      );

      let inLine: { lineId: string; accountId: string } | undefined;
      if (splitDates) {
        const secondLines: DraftJournalLine[] = [
          built.lines[0]!,
          { ...built.lines[1]!, account_id: transitAccountId! },
        ];
        const secondWritten = writeJournalEntryReturningLines(t, entityId, ownerId, {
          entryDate: inFin.txn_date,
          description: built.description,
          origin: "transfer",
          lines: secondLines,
          accountsById,
          idempotencyKey: key,
          financialTransactionId: inFin.id,
        });
        entriesForAgg.push({ entryDate: inFin.txn_date, origin: "transfer", lines: secondLines });
        writtenEntries.push(secondWritten.entry);
        writtenLines.push(...secondWritten.lines);
        inLine = secondWritten.lineIdsByAccount.find(
          (l) => l.accountId === pair.incomingBank.ledger_account_id,
        );
      } else {
        inLine = firstWritten.lineIdsByAccount.find(
          (l) => l.accountId === pair.incomingBank.ledger_account_id,
        );
      }

      if (!outLine || !inLine) {
        throw new Error("Não foi possível identificar as partidas bancárias da transferência.");
      }

      // Branch 2 of firestore.rules
      t.update(outRef, {
        classificationStatus: "classified",
        accountingStatus: "posted",
        isTransfer: true,
        transferPairTxnId: inFin.id,
        journalEntryId: firstWritten.entryId,
        updatedAt: serverTimestamp(),
      });
      t.update(inRef, {
        classificationStatus: "classified",
        accountingStatus: "posted",
        isTransfer: true,
        transferPairTxnId: outFin.id,
        journalEntryId: firstWritten.entryId,
        updatedAt: serverTimestamp(),
      });

      return {
        entryId: firstWritten.entryId,
        outBankLineId: outLine.lineId,
        inBankLineId: inLine.lineId,
        postedForAgg: entriesForAgg,
        createdEntries: writtenEntries,
        createdLines: writtenLines,
      };
    });

  const transferNowIso = new Date().toISOString();
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "journal_entries", records: createdEntries },
      { collection: "journal_entry_lines", records: createdLines },
    ],
    patches: [
      {
        collection: "financial_transactions",
        ids: [outFin.id],
        patch: {
          classification_status: "classified",
          accounting_status: "posted",
          is_transfer: true,
          transfer_pair_txn_id: inFin.id,
          journal_entry_id: entryId,
          updated_at: transferNowIso,
        },
      },
      {
        collection: "financial_transactions",
        ids: [inFin.id],
        patch: {
          classification_status: "classified",
          accounting_status: "posted",
          is_transfer: true,
          transfer_pair_txn_id: outFin.id,
          journal_entry_id: entryId,
          updated_at: transferNowIso,
        },
      },
    ],
  });

  await safeApplyMonthlyAggregateDeltas(
    entityId,
    ownerId,
    buildDeltasFromDraftEntries(postedForAgg, 1),
    postedForAgg.length,
  );

  // Auto-reconcile each side that came from a bank statement
  let reconciledSides = 0;
  if (pair.outgoingBankTxn) {
    await createMatchAndMarkReconciled({
      entityId,
      ownerId,
      bankAccount: pair.outgoingBank,
      bankTxnId: pair.outgoingBankTxn.id,
      bankLineId: outBankLineId,
      financialId: outFin.id,
      matchDate: pair.outgoingBankTxn.txn_date,
      amountCents: cents(pair.outgoingBankTxn.amount),
      mode: "transfer",
    });
    reconciledSides += 1;
  }
  if (pair.incomingBankTxn) {
    await createMatchAndMarkReconciled({
      entityId,
      ownerId,
      bankAccount: pair.incomingBank,
      bankTxnId: pair.incomingBankTxn.id,
      bankLineId: inBankLineId,
      financialId: inFin.id,
      matchDate: pair.incomingBankTxn.txn_date,
      amountCents: cents(pair.incomingBankTxn.amount),
      mode: "transfer",
    });
    reconciledSides += 1;
  }

  return { entryId, reconciledSides };
}

/**
 * Ignores a pending bank statement movement with a mandatory reason.
 * Strictly blocked if already reconciled, posted, or linked to an active title payment.
 */
export async function ignoreBankStatement(params: {
  entityId: string;
  ownerId: string;
  bankTxn: BankTransactionRecord;
  reason: string;
}): Promise<void> {
  const { entityId, ownerId, bankTxn, reason } = params;
  assertOnlineForWrite("ignorar movimento do extrato");
  const cleanReason = reason.trim();
  if (!cleanReason) {
    throw new Error("Informe o motivo para ignorar este movimento.");
  }

  const [lockSnap, paidSnap] = await Promise.all([
    getDoc(controlRef(entityId, `lock_${bankTxn.id}`)),
    getDoc(controlRef(entityId, `paid_ft_${bankTxn.id}`)),
  ]);
  if (lockSnap.exists() && Boolean(lockSnap.get("data.match"))) {
    throw new Error("Este movimento está conciliado. Desconcilie antes de ignorar.");
  }

  const fin = await ensureFinancialTransactionForBankTxn(entityId, ownerId, bankTxn, {
    classificationStatus: "ignored",
    ignoreReason: cleanReason,
  });

  if (fin.reconciliation_status === "reconciled") {
    throw new Error("Este movimento está conciliado. Desconcilie antes de ignorar.");
  }
  if (fin.accounting_status === "posted") {
    throw new Error(
      "Este movimento já está contabilizado. Desfaça a classificação antes de ignorar.",
    );
  }

  const paidCheck =
    fin.id === `ft_${bankTxn.id}` ? paidSnap : await getDoc(controlRef(entityId, `paid_${fin.id}`));
  if (paidCheck.exists() && paidCheck.get("data.cancelled") !== "1") {
    throw new Error("Este movimento está vinculado a um título. Reabra o título antes de ignorar.");
  }

  if (fin.classification_status !== "ignored" || fin.ignore_reason !== cleanReason) {
    const clippedReason = clipNullable(cleanReason, 240);
    await updateDoc(doc(db, "entities", entityId, "financial_transactions", fin.id), {
      classificationStatus: "ignored",
      ignoreReason: clippedReason,
      updatedAt: serverTimestamp(),
    });
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      patches: [
        {
          collection: "financial_transactions",
          ids: [fin.id],
          patch: {
            classification_status: "ignored",
            ignore_reason: clippedReason,
            updated_at: new Date().toISOString(),
          },
        },
      ],
    });
  }
}

/**
 * Reopens an ignored bank statement movement back to pending.
 */
export async function reopenBankStatement(params: {
  entityId: string;
  financial: FinancialTransactionRecord;
}): Promise<void> {
  const { entityId, financial } = params;
  assertOnlineForWrite("reabrir movimento ignorado");
  if (financial.accounting_status === "posted") {
    throw new Error("Movimento contabilizado não pode ser reaberto desta forma.");
  }
  const { updateFinancialClassification } = await import("./accounting-db");
  await updateFinancialClassification(entityId, financial.id, {
    classificationStatus: financial.category_id || financial.has_splits ? "classified" : "pending",
    ignoreReason: null,
  });
}

/**
 * Updates editable details (competence date, description, contact, reference, notes) on a pending statement row.
 */
export async function updateStatementDetails(params: {
  entityId: string;
  ownerId: string;
  bankTxn: BankTransactionRecord;
  competenceDate: string;
  description: string;
  contactId: string | null;
  reference: string | null;
  notes: string | null;
}): Promise<void> {
  const { entityId, ownerId, bankTxn, competenceDate, description, contactId, reference, notes } =
    params;
  assertOnlineForWrite("atualizar detalhes do movimento");
  const fin = await ensureFinancialTransactionForBankTxn(entityId, ownerId, bankTxn, {
    competenceDate,
    description,
    contactId,
    reference,
    notes,
  });
  if (fin.accounting_status === "posted") {
    throw new Error(
      "Desfaça a classificação antes de alterar os detalhes de um movimento contabilizado.",
    );
  }
  const { updateFinancialClassification } = await import("./accounting-db");
  await updateFinancialClassification(entityId, fin.id, {
    competenceDate,
    description,
    contactId,
    reference,
    notes,
  });
}

export interface BulkUnreconcileProgress {
  current: number;
  total: number;
  label: string;
}

export interface BulkUnreconcileResult {
  mode: BulkUnreconcileMode;
  undoneMatchesCount: number;
  reopenedFinancialCount: number;
  deletedEntriesCount: number;
  resetClassificationsCount: number;
  preservedPreExistingEntriesCount: number;
}

const BULK_UNRECONCILE_MATCH_CHUNK = 15;
const BULK_UNRECONCILE_LOCK_CHUNK = 40;
const BULK_UNRECONCILE_FIN_CHUNK = 15;
const BULK_DELETE_ENTRIES_CHUNK = 10;

function parseMatchCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Bulk-unreconciles all eligible matches for the current bank/period/filter in Conciliação Bancária.
 * - `unreconcile_only`: undoes matches & clears locks, preserving all journal entries.
 * - `unreconcile_and_delete_generated`: undoes matches & clears locks, then permanently deletes ONLY
 *   journal entries generated by statement classification/transfer (returning those statements to pending),
 *   preserving all pre-existing (spreadsheet/manual) journal entries intact.
 */
export async function bulkUnreconcileStatements(params: {
  entityId: string;
  ownerId: string;
  bankName: string;
  plan: BulkUnreconcilePlan;
  mode: BulkUnreconcileMode;
  onProgress?: (p: BulkUnreconcileProgress) => void;
}): Promise<BulkUnreconcileResult> {
  const { entityId, ownerId, bankName, plan, mode, onProgress } = params;
  assertOnlineForWrite("desconciliar movimentos em lote");

  const targetMatches =
    mode === "unreconcile_and_delete_generated"
      ? [...plan.eligibleMatches, ...plan.transferCounterpartyMatches]
      : [...plan.eligibleMatches];

  if (targetMatches.length === 0) {
    return {
      mode,
      undoneMatchesCount: 0,
      reopenedFinancialCount: 0,
      deletedEntriesCount: 0,
      resetClassificationsCount: 0,
      preservedPreExistingEntriesCount: plan.preservedPreExistingEntriesCount,
    };
  }

  const lockIdsSet = new Set<string>();
  for (const m of targetMatches) {
    for (const id of parseMatchCsv(m.data["bank"])) lockIdsSet.add(id);
    for (const id of parseMatchCsv(m.data["ledger"])) lockIdsSet.add(id);
  }
  const lockIds = [...lockIdsSet];

  const finReconcileIds =
    mode === "unreconcile_and_delete_generated"
      ? plan.deleteModeFinancialReconcileIds
      : plan.unreconcileOnlyFinancialIds;

  const entryIdsToDelete =
    mode === "unreconcile_and_delete_generated" ? plan.generatedEntryIdsToDelete : [];
  const finIdsToReset =
    mode === "unreconcile_and_delete_generated" ? plan.generatedFinancialIdsToReset : [];

  const totalSteps =
    Math.ceil(targetMatches.length / BULK_UNRECONCILE_MATCH_CHUNK) +
    Math.ceil(lockIds.length / BULK_UNRECONCILE_LOCK_CHUNK) +
    Math.ceil(finReconcileIds.length / BULK_UNRECONCILE_FIN_CHUNK) +
    Math.ceil(entryIdsToDelete.length / BULK_DELETE_ENTRIES_CHUNK) +
    (finIdsToReset.length > 0 ? 1 : 0) +
    1;

  let step = 0;
  let undoneMatchesCount = 0;
  let reopenedFinancialCount = 0;
  const mirroredControls: Control[] = [];
  const mirroredReopenedFinIds: string[] = [];
  const mirroredResetFinIds: string[] = [];

  // Step 1a: Mark matches as undone
  for (let i = 0; i < targetMatches.length; i += BULK_UNRECONCILE_MATCH_CHUNK) {
    const slice = targetMatches.slice(i, i + BULK_UNRECONCILE_MATCH_CHUNK);
    onProgress?.({
      current: step,
      total: totalSteps,
      label: `Desfazendo conciliações (${Math.min(i + slice.length, targetMatches.length)} de ${targetMatches.length})...`,
    });
    const res = await runTransaction(db, async (t) => {
      const snaps = await Promise.all(slice.map((m) => t.get(controlRef(entityId, m.id))));
      const updatedMatches: Control[] = [];
      for (let idx = 0; idx < slice.length; idx++) {
        const m = slice[idx]!;
        const snap = snaps[idx]!;
        if (!snap.exists()) continue;
        const currentData = (snap.get("data") as Record<string, string>) ?? m.data;
        if (currentData["undone"] === "1") continue;
        const nextMatch: Control = {
          ...m,
          data: { ...currentData, undone: "1" },
          updated: new Date().toISOString(),
        };
        writeControl(t, entityId, ownerId, nextMatch);
        updatedMatches.push(nextMatch);
      }
      return updatedMatches;
    });
    mirroredControls.push(...res);
    undoneMatchesCount += res.length;
    step += 1;
  }

  // Step 1b: Clear locks on bank & ledger items
  for (let i = 0; i < lockIds.length; i += BULK_UNRECONCILE_LOCK_CHUNK) {
    const slice = lockIds.slice(i, i + BULK_UNRECONCILE_LOCK_CHUNK);
    onProgress?.({
      current: step,
      total: totalSteps,
      label: `Liberando vínculos (${Math.min(i + slice.length, lockIds.length)} de ${lockIds.length})...`,
    });
    const clearedLocks = await runTransaction(db, async (t) => {
      const snaps = await Promise.all(slice.map((id) => t.get(controlRef(entityId, `lock_${id}`))));
      const out: Control[] = [];
      for (let idx = 0; idx < slice.length; idx++) {
        const itemId = slice[idx]!;
        const snap = snaps[idx]!;
        if (!snap.exists()) continue;
        if (!snap.get("data.match")) continue;
        const lockCtrl: Control = {
          id: `lock_${itemId}`,
          kind: "lock",
          name: "Vínculo",
          date: String(snap.get("date") ?? ""),
          amount: 0,
          data: { match: "" },
          updated: new Date().toISOString(),
        };
        writeControl(t, entityId, ownerId, lockCtrl);
        out.push(lockCtrl);
      }
      return out;
    });
    mirroredControls.push(...clearedLocks);
    step += 1;
  }

  // Step 1c: Set reconciliationStatus back to pending on linked financial_transactions
  for (let i = 0; i < finReconcileIds.length; i += BULK_UNRECONCILE_FIN_CHUNK) {
    const slice = finReconcileIds.slice(i, i + BULK_UNRECONCILE_FIN_CHUNK);
    onProgress?.({
      current: step,
      total: totalSteps,
      label: `Atualizando movimentos (${Math.min(i + slice.length, finReconcileIds.length)} de ${finReconcileIds.length})...`,
    });
    const updatedIds = await runTransaction(db, async (t) => {
      const snaps = await Promise.all(
        slice.map((id) => t.get(doc(db, "entities", entityId, "financial_transactions", id))),
      );
      const out: string[] = [];
      for (const snap of snaps) {
        if (!snap.exists()) continue;
        if (snap.get("reconciliationStatus") !== "reconciled") continue;
        t.update(snap.ref, {
          reconciliationStatus: "pending",
          updatedAt: serverTimestamp(),
        });
        out.push(snap.id);
      }
      return out;
    });
    mirroredReopenedFinIds.push(...updatedIds);
    reopenedFinancialCount += updatedIds.length;
    step += 1;
  }

  // Step 2 (Delete Mode only): Permanently delete ONLY statement-generated journal entries + clear classifications
  let deletedEntriesCount = 0;
  let resetClassificationsCount = 0;

  if (mode === "unreconcile_and_delete_generated") {
    for (let i = 0; i < entryIdsToDelete.length; i += BULK_DELETE_ENTRIES_CHUNK) {
      const slice = entryIdsToDelete.slice(i, i + BULK_DELETE_ENTRIES_CHUNK);
      onProgress?.({
        current: step,
        total: totalSteps,
        label: `Excluindo lançamentos gerados pelo extrato (${Math.min(i + slice.length, entryIdsToDelete.length)} de ${entryIdsToDelete.length})...`,
      });
      const delRes = await deleteJournalEntriesPermanently(entityId, ownerId, slice);
      deletedEntriesCount += delRes.deletedEntriesCount;
      step += 1;
    }

    if (finIdsToReset.length > 0) {
      onProgress?.({
        current: step,
        total: totalSteps,
        label: `Reabrindo ${finIdsToReset.length} movimento(s) para classificação...`,
      });
      const [allSplits, { saveFinancialSplits }] = await Promise.all([
        listFinancialSplitsByTxnIds(entityId, ownerId, finIdsToReset),
        import("./accounting-db"),
      ]);
      const splitsByFinId = new Map<string, FinancialSplitRecord[]>();
      for (const s of allSplits) {
        const list = splitsByFinId.get(s.financial_transaction_id) ?? [];
        list.push(s);
        splitsByFinId.set(s.financial_transaction_id, list);
      }

      for (const finId of finIdsToReset) {
        const existingFinSplits = splitsByFinId.get(finId) ?? [];
        if (existingFinSplits.length > 0) {
          await saveFinancialSplits(entityId, ownerId, finId, existingFinSplits, []);
        }
      }

      for (let i = 0; i < finIdsToReset.length; i += BULK_UNRECONCILE_FIN_CHUNK) {
        const slice = finIdsToReset.slice(i, i + BULK_UNRECONCILE_FIN_CHUNK);
        const wb = writeBatch(db);
        for (const finId of slice) {
          wb.update(doc(db, "entities", entityId, "financial_transactions", finId), {
            categoryId: null,
            hasSplits: false,
            classificationStatus: "pending",
            ignoreReason: null,
            updatedAt: serverTimestamp(),
          });
          resetClassificationsCount += 1;
        }
        await wb.commit();
        mirroredResetFinIds.push(...slice);
      }
      step += 1;
    }
  }

  // Step 3: Record audit log
  onProgress?.({
    current: step,
    total: totalSteps,
    label: "Registrando auditoria...",
  });
  const wb = writeBatch(db);
  audit(
    wb,
    entityId,
    ownerId,
    mode === "unreconcile_and_delete_generated"
      ? "Desconciliação em lote com exclusão de lançamentos"
      : "Desconciliação em lote",
    {
      banco: bankName.slice(0, 120),
      modo: mode,
      conciliacoes_desfeitas: String(undoneMatchesCount),
      lancamentos_excluidos: String(deletedEntriesCount),
      lancamentos_preservados: String(plan.preservedPreExistingEntriesCount),
    },
  );
  await wb.commit();

  if (
    mirroredControls.length > 0 ||
    mirroredReopenedFinIds.length > 0 ||
    mirroredResetFinIds.length > 0
  ) {
    const nowIso = new Date().toISOString();
    const patches: Array<{
      collection: "financial_transactions";
      ids: readonly string[];
      patch: Record<string, unknown>;
    }> = [];
    if (mirroredReopenedFinIds.length > 0) {
      patches.push({
        collection: "financial_transactions",
        ids: mirroredReopenedFinIds,
        patch: { reconciliation_status: "pending", updated_at: nowIso },
      });
    }
    if (mirroredResetFinIds.length > 0) {
      patches.push({
        collection: "financial_transactions",
        ids: mirroredResetFinIds,
        patch: {
          category_id: null,
          has_splits: false,
          classification_status: "pending",
          ignore_reason: null,
          updated_at: nowIso,
        },
      });
    }
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      ...(mirroredControls.length > 0
        ? { upserts: [{ collection: "controls", records: mirroredControls }] }
        : {}),
      ...(patches.length > 0 ? { patches } : {}),
    });
  }

  onProgress?.({ current: totalSteps, total: totalSteps, label: "Concluído." });

  return {
    mode,
    undoneMatchesCount,
    reopenedFinancialCount,
    deletedEntriesCount,
    resetClassificationsCount,
    preservedPreExistingEntriesCount: plan.preservedPreExistingEntriesCount,
  };
}
