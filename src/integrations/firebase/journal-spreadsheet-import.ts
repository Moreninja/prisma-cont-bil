import { doc, serverTimestamp, writeBatch } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { formatDate } from "@/lib/format";
import {
  resolvePlanAccountsToCreate,
  type EvaluatedJournalRow,
  type ExistingAccountLike,
  type ExistingJournalImportBatch,
  type SpreadsheetPlanAccount,
} from "@/lib/journal-spreadsheet-import";
import { createChartAccount } from "./db";
import {
  listJournalEntries,
  type JournalEntryLineRecord,
  type JournalEntryRecord,
} from "./accounting-db";
import { audit, controls, writeControl, type Control } from "./controls";
import {
  createFirestoreJournalDeletionStore,
  evaluateJournalEntriesDeletion,
  executeJournalEntriesDeletion,
  JournalDeletionBlockedError,
  type JournalDeletionAnalysis,
  type JournalDeletionProgress,
  type JournalDeletionResult,
} from "./journal-delete";
import type { MonthlyAggregateDelta } from "@/lib/monthly-aggregates";
import { safeApplyMonthlyAggregateDeltas } from "./monthly-aggregates";
import { applyLocalMirrorMutation } from "./sync-engine";

/**
 * 3 journal entries + 6 lines per Firestore writeBatch.
 * Worst-case rule reads per batch:
 * 1 (ownsEntity) + 1 (periodOpen) + 3*2 (isJournalEntryDraft get + newJournal getAfter) + 6 (distinct accounts) = 14 <= 20.
 */
export const JOURNAL_IMPORT_CHUNK = 3;

export const JOURNAL_IMPORT_CONTROL_KIND = "journal_import";

export type JournalImportBatchStatus = "importing" | "confirmed" | "failed" | "undone";

export interface JournalImportBatchRecord extends ExistingJournalImportBatch {
  shortId: string;
  sheetName: string;
  totalRows: number;
  closingCount: number;
  dateStart: string;
  dateEnd: string;
  totalAmountCents: number;
  status: JournalImportBatchStatus;
  updated: string;
}

export interface JournalImportChunkEntry {
  entryId: string;
  idempotencyKey: string;
  debitLineId: string;
  creditLineId: string;
  entryDate: string;
  description: string;
  origin: "manual" | "closing";
  debitAccountId: string;
  creditAccountId: string;
  amountCents: number;
  currency: string;
}

export interface JournalImportProgress {
  phase: "validating" | "creating_accounts" | "importing" | "finalizing";
  label: string;
  current: number;
  total: number;
}

export interface JournalImportExecutionResult {
  batchId: string;
  shortId: string;
  importedCount: number;
  skippedExistingCount: number;
  closingCount: number;
  totalAmountCents: number;
  resumed: boolean;
}

export interface JournalImportUndoAnalysis {
  batch: JournalImportBatchRecord;
  deletionAnalysis: JournalDeletionAnalysis;
  entryIds: string[];
}

export interface JournalImportUndoResult {
  batchId: string;
  deletionResult: JournalDeletionResult;
}

export interface JournalSpreadsheetImportStore {
  loadControls(): Promise<Control[]>;
  loadExistingEntryKeys(): Promise<Set<string>>;
  upsertBatchControl(batch: Control): Promise<void>;
  writeJournalChunk(entries: readonly JournalImportChunkEntry[]): Promise<void>;
  writeAudit(title: string, details: Record<string, string>): Promise<void>;
  loadBatchEntries(shortId: string): Promise<JournalEntryRecord[]>;
  evaluateUndoDeletion(entryIds: readonly string[]): Promise<JournalDeletionAnalysis>;
  deleteEntriesPermanently(
    entryIds: readonly string[],
    onProgress?: (progress: JournalDeletionProgress) => void,
  ): Promise<JournalDeletionResult>;
}

export function isJournalImportBatchControl(ctrl: Control): boolean {
  return ctrl.kind === JOURNAL_IMPORT_CONTROL_KIND;
}

export function parseJournalImportBatchControl(ctrl: Control): JournalImportBatchRecord {
  const shortId = ctrl.data["shortId"] || ctrl.id.replace(/^jimp_/, "");
  const rawStatus = ctrl.data["status"];
  const status: JournalImportBatchStatus =
    rawStatus === "importing" ||
    rawStatus === "confirmed" ||
    rawStatus === "failed" ||
    rawStatus === "undone"
      ? rawStatus
      : ctrl.data["undone"] === "1"
        ? "undone"
        : "confirmed";

  return {
    id: ctrl.id,
    shortId,
    fileName: ctrl.name || ctrl.data["fileName"] || "Planilha.xlsx",
    fileSha256: ctrl.data["fileSha256"] || "",
    sheetName: ctrl.data["sheetName"] || "Lançamentos",
    status,
    totalRows: Number(ctrl.data["totalRows"] ?? 0) || 0,
    importedCount: Number(ctrl.data["importedCount"] ?? 0) || 0,
    closingCount: Number(ctrl.data["closingCount"] ?? 0) || 0,
    dateStart: ctrl.data["dateStart"] || "",
    dateEnd: ctrl.data["dateEnd"] || "",
    totalAmountCents: ctrl.amount,
    date: ctrl.date,
    updated: ctrl.updated ?? "",
  };
}

export function extractJournalImportBatches(
  allControls: readonly Control[],
): JournalImportBatchRecord[] {
  return allControls
    .filter(isJournalImportBatchControl)
    .map(parseJournalImportBatchControl)
    .sort((a, b) => b.updated.localeCompare(a.updated) || b.date.localeCompare(a.date));
}

export function buildJournalImportEntryId(shortId: string, rowIndex: number): string {
  return `je_jimp_${shortId}_${rowIndex}`;
}

export function buildJournalImportIdempotencyKey(shortId: string, rowIndex: number): string {
  return `jimp_${shortId}_${rowIndex}`;
}

export function entryBelongsToJournalImportBatch(
  entry: Pick<JournalEntryRecord, "id" | "idempotency_key">,
  shortId: string,
): boolean {
  const idPrefix = `je_jimp_${shortId}_`;
  const keyPrefix = `jimp_${shortId}_`;
  return entry.id.startsWith(idPrefix) || Boolean(entry.idempotency_key?.startsWith(keyPrefix));
}

/**
 * Creates missing accounts (and any missing synthetic ancestors) top-down from the spreadsheet's
 * `Plano de Contas` tab.
 */
export async function createAccountsFromSpreadsheetPlan(params: {
  entityId: string;
  ownerId: string;
  targetPlanAccounts: readonly SpreadsheetPlanAccount[];
  allPlanAccounts: readonly SpreadsheetPlanAccount[];
  existingAccounts: readonly ExistingAccountLike[];
  onProgress?: (progress: JournalImportProgress) => void;
}): Promise<{ createdCount: number; createdByCode: Map<string, string> }> {
  const { entityId, ownerId, targetPlanAccounts, allPlanAccounts, existingAccounts, onProgress } =
    params;
  assertOnlineForWrite("criar contas do plano pela planilha");

  const toCreate = resolvePlanAccountsToCreate(
    targetPlanAccounts,
    allPlanAccounts,
    existingAccounts,
  );
  if (toCreate.length === 0) {
    return { createdCount: 0, createdByCode: new Map() };
  }

  const idByCode = new Map<string, string>();
  for (const acc of existingAccounts) {
    idByCode.set(acc.code.trim(), acc.id);
  }

  const createdByCode = new Map<string, string>();
  for (let i = 0; i < toCreate.length; i++) {
    const item = toCreate[i]!;
    onProgress?.({
      phase: "creating_accounts",
      label: `Criando conta ${item.code} · ${item.description} (${i + 1} de ${toCreate.length})...`,
      current: i,
      total: toCreate.length,
    });
    const parentId = item.parentCode ? (idByCode.get(item.parentCode) ?? null) : null;
    const newId = await createChartAccount(entityId, ownerId, {
      code: item.code,
      short_code: null,
      description: item.description,
      account_type: item.accountType,
      nature: item.nature,
      currency: item.currency,
      parent_id: parentId,
      is_active: true,
    });
    idByCode.set(item.code, newId);
    createdByCode.set(item.code, newId);
  }

  onProgress?.({
    phase: "creating_accounts",
    label: `${createdByCode.size} conta(s) criada(s) no plano de contas.`,
    current: toCreate.length,
    total: toCreate.length,
  });

  return { createdCount: createdByCode.size, createdByCode };
}

export function createFirestoreJournalSpreadsheetImportStore(
  entityId: string,
  ownerId: string,
): JournalSpreadsheetImportStore {
  const deletionStore = createFirestoreJournalDeletionStore(entityId, ownerId);
  const pendingAggDeltas: MonthlyAggregateDelta[] = [];
  let pendingAggCount = 0;

  const flushPendingAgg = async () => {
    if (pendingAggDeltas.length === 0 && pendingAggCount === 0) return;
    const deltas = pendingAggDeltas.splice(0, pendingAggDeltas.length);
    const countDelta = pendingAggCount;
    pendingAggCount = 0;
    await safeApplyMonthlyAggregateDeltas(entityId, ownerId, deltas, countDelta);
  };

  return {
    async loadControls(): Promise<Control[]> {
      return controls(entityId, ownerId);
    },

    async loadExistingEntryKeys(): Promise<Set<string>> {
      const entries = await listJournalEntries(entityId, ownerId);
      const keys = new Set<string>();
      for (const e of entries) {
        keys.add(e.id);
        if (e.idempotency_key) keys.add(e.idempotency_key);
      }
      return keys;
    },

    async upsertBatchControl(batch: Control): Promise<void> {
      const status = batch.data["status"];
      if (status === "confirmed" || status === "failed") {
        await flushPendingAgg();
      }
      const wb = writeBatch(db);
      writeControl(wb, entityId, ownerId, batch);
      await wb.commit();
      const shouldTouchMeta = status === "confirmed" || status === "failed" || status === "undone";
      await applyLocalMirrorMutation({
        uid: ownerId,
        entityId,
        upserts: [
          {
            collection: "controls",
            records: [{ ...batch, updated: new Date().toISOString() }],
          },
        ],
        touchServerMeta: shouldTouchMeta,
        ...(status === "confirmed" || status === "failed"
          ? {
              touchedCollections: ["controls", "journal_entries", "journal_entry_lines"],
            }
          : {}),
      });
    },

    async writeJournalChunk(entries: readonly JournalImportChunkEntry[]): Promise<void> {
      if (entries.length === 0) return;
      if (entries.length > JOURNAL_IMPORT_CHUNK) {
        throw new Error(
          `Bloco de importação excede o limite seguro (${JOURNAL_IMPORT_CHUNK} lançamentos por lote).`,
        );
      }
      const wb = writeBatch(db);
      for (const item of entries) {
        const amount = item.amountCents / 100;
        const common = {
          entityId,
          ownerId,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        wb.set(doc(db, "entities", entityId, "journal_entries", item.entryId), {
          ...common,
          entryDate: item.entryDate,
          description: item.description.trim().slice(0, 300) || "Lançamento importado",
          origin: item.origin,
          status: "posted",
          totalDebit: amount,
          totalCredit: amount,
          idempotencyKey: item.idempotencyKey,
          reversalOf: null,
          reversedBy: null,
          financialTransactionId: null,
        });
        wb.set(doc(db, "entities", entityId, "journal_entry_lines", item.debitLineId), {
          ...common,
          entryId: item.entryId,
          lineNo: 1,
          accountId: item.debitAccountId,
          debit: amount,
          credit: 0,
          debitCents: item.amountCents,
          creditCents: 0,
          memo: null,
          contactId: null,
          currency: item.currency,
        });
        wb.set(doc(db, "entities", entityId, "journal_entry_lines", item.creditLineId), {
          ...common,
          entryId: item.entryId,
          lineNo: 2,
          accountId: item.creditAccountId,
          debit: 0,
          credit: amount,
          debitCents: 0,
          creditCents: item.amountCents,
          memo: null,
          contactId: null,
          currency: item.currency,
        });
      }
      await wb.commit();
      const nowIso = new Date().toISOString();
      const mirroredEntries: JournalEntryRecord[] = [];
      const mirroredLines: JournalEntryLineRecord[] = [];
      for (const item of entries) {
        const amount = item.amountCents / 100;
        const desc = item.description.trim().slice(0, 300) || "Lançamento importado";
        mirroredEntries.push({
          id: item.entryId,
          entity_id: entityId,
          entry_date: item.entryDate,
          description: desc,
          origin: item.origin,
          status: "posted",
          total_debit: amount,
          total_credit: amount,
          idempotency_key: item.idempotencyKey,
          reversal_of: null,
          reversed_by: null,
          financial_transaction_id: null,
          created_at: nowIso,
          updated_at: nowIso,
        });
        mirroredLines.push(
          {
            id: item.debitLineId,
            entity_id: entityId,
            entry_id: item.entryId,
            line_no: 1,
            account_id: item.debitAccountId,
            debit: amount,
            credit: 0,
            memo: null,
            contact_id: null,
            currency: item.currency,
            created_at: nowIso,
            updated_at: nowIso,
          },
          {
            id: item.creditLineId,
            entity_id: entityId,
            entry_id: item.entryId,
            line_no: 2,
            account_id: item.creditAccountId,
            debit: 0,
            credit: amount,
            memo: null,
            contact_id: null,
            currency: item.currency,
            created_at: nowIso,
            updated_at: nowIso,
          },
        );
      }
      await applyLocalMirrorMutation({
        uid: ownerId,
        entityId,
        upserts: [
          { collection: "journal_entries", records: mirroredEntries },
          { collection: "journal_entry_lines", records: mirroredLines },
        ],
        touchServerMeta: false,
      });
      for (const item of entries) {
        const month = item.entryDate.slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(month) || item.amountCents <= 0) continue;
        pendingAggDeltas.push(
          {
            month,
            entryDate: item.entryDate,
            accountId: item.debitAccountId,
            origin: item.origin,
            debitCents: item.amountCents,
            creditCents: 0,
          },
          {
            month,
            entryDate: item.entryDate,
            accountId: item.creditAccountId,
            origin: item.origin,
            debitCents: 0,
            creditCents: item.amountCents,
          },
        );
        pendingAggCount += 1;
      }
    },

    async writeAudit(title: string, details: Record<string, string>): Promise<void> {
      const wb = writeBatch(db);
      audit(wb, entityId, ownerId, title, details);
      await wb.commit();
    },

    async loadBatchEntries(shortId: string): Promise<JournalEntryRecord[]> {
      const entries = await listJournalEntries(entityId, ownerId);
      return entries.filter((e) => entryBelongsToJournalImportBatch(e, shortId));
    },

    async evaluateUndoDeletion(entryIds: readonly string[]): Promise<JournalDeletionAnalysis> {
      const dataset = await deletionStore.loadDataset(entryIds);
      return evaluateJournalEntriesDeletion(dataset);
    },

    async deleteEntriesPermanently(
      entryIds: readonly string[],
      onProgress?: (progress: JournalDeletionProgress) => void,
    ): Promise<JournalDeletionResult> {
      return executeJournalEntriesDeletion(
        deletionStore,
        entryIds,
        onProgress ? { onProgress } : {},
      );
    },
  };
}

/**
 * Executes chunked, resumable, idempotent journal entry import from validated spreadsheet rows.
 * - Blocks duplicate file re-import while an active confirmed batch exists for the same SHA-256.
 * - Blocks closed periods before writing any document.
 * - Resumes automatically if a previous attempt for the same SHA-256 was interrupted (`importing`/`failed`).
 */
export async function executeJournalSpreadsheetImport(
  store: JournalSpreadsheetImportStore,
  params: {
    fileName: string;
    fileSha256: string;
    sheetName: string;
    currency: string;
    rows: readonly EvaluatedJournalRow[];
    onProgress?: (progress: JournalImportProgress) => void;
  },
): Promise<JournalImportExecutionResult> {
  const { fileName, fileSha256, sheetName, currency, rows, onProgress } = params;
  const cleanCurrency = /^[A-Z]{3}$/.test(currency.trim().toUpperCase())
    ? currency.trim().toUpperCase()
    : "BRL";

  onProgress?.({
    phase: "validating",
    label: "Validando períodos, duplicidade de arquivo e integridade...",
    current: 0,
    total: 1,
  });

  if (rows.length === 0) {
    throw new Error("Não há lançamentos válidos para importar.");
  }

  for (const row of rows) {
    if (
      !row.valid ||
      !row.entryDate ||
      !row.debitAccountId ||
      !row.creditAccountId ||
      !row.amountCents ||
      row.amountCents <= 0 ||
      row.debitAccountId === row.creditAccountId
    ) {
      throw new Error(
        `A linha ${row.excelRowNo} possui pendências de validação (${row.errors[0] ?? "dados inválidos"}). Corrija antes de importar.`,
      );
    }
  }

  const allControls = await store.loadControls();
  const closedUntil = allControls.find((c) => c.id === "period")?.date ?? "";
  if (closedUntil) {
    const closedRows = rows.filter((r) => r.entryDate! <= closedUntil);
    if (closedRows.length > 0) {
      throw new Error(
        `Importação bloqueada: ${closedRows.length} lançamento(s) estão em período encerrado (até ${formatDate(closedUntil)}). Reabra o período antes de importar.`,
      );
    }
  }

  const existingBatches = extractJournalImportBatches(allControls);
  const activeConfirmed = existingBatches.find(
    (b) => b.fileSha256 === fileSha256 && b.status === "confirmed",
  );
  if (activeConfirmed) {
    throw new Error(
      `Este arquivo já foi importado no lote "${activeConfirmed.fileName}" (${formatDate(activeConfirmed.date)}). Desfaça o lote anterior se desejar reimportar.`,
    );
  }

  const resumable = existingBatches.find(
    (b) => b.fileSha256 === fileSha256 && (b.status === "importing" || b.status === "failed"),
  );

  const shortId = resumable?.shortId ?? crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const batchId = resumable?.id ?? `jimp_${shortId}`;
  const resumed = Boolean(resumable);

  const dateStart = rows.reduce(
    (min, r) => (r.entryDate! < min ? r.entryDate! : min),
    rows[0]!.entryDate!,
  );
  const dateEnd = rows.reduce(
    (max, r) => (r.entryDate! > max ? r.entryDate! : max),
    rows[0]!.entryDate!,
  );
  const closingCount = rows.filter((r) => r.isClosing).length;
  const totalAmountCents = rows.reduce((acc, r) => acc + r.amountCents!, 0);
  const todayIso = new Date().toISOString().slice(0, 10);

  const existingKeys = await store.loadExistingEntryKeys();

  const prepared: JournalImportChunkEntry[] = rows.map((row) => ({
    entryId: buildJournalImportEntryId(shortId, row.rowIndex),
    idempotencyKey: buildJournalImportIdempotencyKey(shortId, row.rowIndex),
    debitLineId: `jl_jimp_${shortId}_${row.rowIndex}_1`,
    creditLineId: `jl_jimp_${shortId}_${row.rowIndex}_2`,
    entryDate: row.entryDate!,
    description: row.description,
    origin: row.isClosing ? "closing" : "manual",
    debitAccountId: row.debitAccountId!,
    creditAccountId: row.creditAccountId!,
    amountCents: row.amountCents!,
    currency: cleanCurrency,
  }));

  const pendingEntries = prepared.filter(
    (item) => !existingKeys.has(item.entryId) && !existingKeys.has(item.idempotencyKey),
  );
  const skippedExistingCount = prepared.length - pendingEntries.length;

  const makeBatchControl = (status: JournalImportBatchStatus, importedCount: number): Control => ({
    id: batchId,
    kind: JOURNAL_IMPORT_CONTROL_KIND,
    name: fileName.slice(0, 500),
    date: resumable?.date || todayIso,
    amount: totalAmountCents,
    data: {
      shortId,
      fileName: fileName.slice(0, 255),
      fileSha256,
      sheetName: sheetName.slice(0, 120),
      status,
      totalRows: String(prepared.length),
      importedCount: String(importedCount),
      closingCount: String(closingCount),
      dateStart,
      dateEnd,
      undone: status === "undone" ? "1" : "",
    },
  });

  await store.upsertBatchControl(makeBatchControl("importing", skippedExistingCount));

  let writtenNow = 0;
  try {
    for (let i = 0; i < pendingEntries.length; i += JOURNAL_IMPORT_CHUNK) {
      const slice = pendingEntries.slice(i, i + JOURNAL_IMPORT_CHUNK);
      const completedSoFar = skippedExistingCount + writtenNow;
      onProgress?.({
        phase: "importing",
        label: `Gravando lançamentos (${completedSoFar} de ${prepared.length})...`,
        current: completedSoFar,
        total: prepared.length,
      });
      await store.writeJournalChunk(slice);
      writtenNow += slice.length;
    }
  } catch (err) {
    try {
      await store.upsertBatchControl(makeBatchControl("failed", skippedExistingCount + writtenNow));
    } catch {
      // Preserve original failure error
    }
    throw err;
  }

  onProgress?.({
    phase: "finalizing",
    label: "Confirmando lote e gravando auditoria...",
    current: prepared.length,
    total: prepared.length,
  });

  const finalImportedCount = skippedExistingCount + writtenNow;
  await store.upsertBatchControl(makeBatchControl("confirmed", finalImportedCount));
  await store.writeAudit("Importação de lançamentos por planilha", {
    lote: batchId,
    arquivo: fileName.slice(0, 200),
    lancamentos: String(finalImportedCount),
    encerramento: String(closingCount),
    periodo: `${dateStart} a ${dateEnd}`,
  });

  // Verify persisted batch control
  const refreshedControls = await store.loadControls();
  const confirmedCtrl = refreshedControls.find((c) => c.id === batchId);
  if (!confirmedCtrl || confirmedCtrl.data["status"] !== "confirmed") {
    throw new Error("Não foi possível confirmar a gravação do lote de lançamentos no servidor.");
  }

  onProgress?.({
    phase: "finalizing",
    label: "Importação concluída.",
    current: prepared.length,
    total: prepared.length,
  });

  return {
    batchId,
    shortId,
    importedCount: finalImportedCount,
    skippedExistingCount,
    closingCount,
    totalAmountCents,
    resumed,
  };
}

/**
 * Analyzes permanent deletion (undo) of an imported journal batch with ZERO writes.
 */
export async function analyzeJournalImportBatchUndo(
  store: JournalSpreadsheetImportStore,
  batch: JournalImportBatchRecord,
): Promise<JournalImportUndoAnalysis> {
  const entries = await store.loadBatchEntries(batch.shortId);
  const entryIds = entries.map((e) => e.id);
  const deletionAnalysis = await store.evaluateUndoDeletion(entryIds);
  return { batch, deletionAnalysis, entryIds };
}

/**
 * Undoes a journal spreadsheet import batch via permanent deletion of all its entries & lines
 * (zero accounting reversals). Blocks upfront if any entry is reconciled or in a closed period.
 */
export async function executeJournalImportBatchUndo(
  store: JournalSpreadsheetImportStore,
  batch: JournalImportBatchRecord,
  options: { onProgress?: (progress: JournalDeletionProgress) => void } = {},
): Promise<JournalImportUndoResult> {
  const analysis = await analyzeJournalImportBatchUndo(store, batch);
  if (analysis.deletionAnalysis.blockers.length > 0) {
    throw new JournalDeletionBlockedError(analysis.deletionAnalysis.blockers);
  }

  const deletionResult = await store.deleteEntriesPermanently(
    analysis.entryIds,
    options.onProgress,
  );

  // Mark batch control as undone (frees duplicate file lock)
  const allControls = await store.loadControls();
  const existingCtrl = allControls.find((c) => c.id === batch.id);
  const nextControl: Control = existingCtrl
    ? {
        ...existingCtrl,
        data: {
          ...existingCtrl.data,
          status: "undone",
          undone: "1",
          undoneAt: new Date().toISOString(),
        },
      }
    : {
        id: batch.id,
        kind: JOURNAL_IMPORT_CONTROL_KIND,
        name: batch.fileName,
        date: batch.date,
        amount: batch.totalAmountCents,
        data: {
          shortId: batch.shortId,
          fileName: batch.fileName,
          fileSha256: batch.fileSha256,
          sheetName: batch.sheetName,
          status: "undone",
          totalRows: String(batch.totalRows),
          importedCount: String(batch.importedCount),
          closingCount: String(batch.closingCount),
          dateStart: batch.dateStart,
          dateEnd: batch.dateEnd,
          undone: "1",
          undoneAt: new Date().toISOString(),
        },
      };

  await store.upsertBatchControl(nextControl);
  await store.writeAudit("Desfazimento de lote de lançamentos (exclusão definitiva)", {
    lote: batch.id,
    arquivo: batch.fileName.slice(0, 200),
    lancamentos_excluidos: String(deletionResult.deletedEntriesCount),
    partidas_excluidas: String(deletionResult.deletedLinesCount),
  });

  return { batchId: batch.id, deletionResult };
}

export async function runJournalSpreadsheetImport(params: {
  entityId: string;
  ownerId: string;
  fileName: string;
  fileSha256: string;
  sheetName: string;
  currency: string;
  rows: readonly EvaluatedJournalRow[];
  onProgress?: (progress: JournalImportProgress) => void;
}): Promise<JournalImportExecutionResult> {
  assertOnlineForWrite("importar planilha de lançamentos");
  const store = createFirestoreJournalSpreadsheetImportStore(params.entityId, params.ownerId);
  return executeJournalSpreadsheetImport(store, {
    fileName: params.fileName,
    fileSha256: params.fileSha256,
    sheetName: params.sheetName,
    currency: params.currency,
    rows: params.rows,
    ...(params.onProgress ? { onProgress: params.onProgress } : {}),
  });
}

export async function inspectJournalImportBatchUndo(
  entityId: string,
  ownerId: string,
  batch: JournalImportBatchRecord,
): Promise<JournalImportUndoAnalysis> {
  const store = createFirestoreJournalSpreadsheetImportStore(entityId, ownerId);
  return analyzeJournalImportBatchUndo(store, batch);
}

export async function undoJournalImportBatchPermanently(
  entityId: string,
  ownerId: string,
  batch: JournalImportBatchRecord,
  options: { onProgress?: (progress: JournalDeletionProgress) => void } = {},
): Promise<JournalImportUndoResult> {
  assertOnlineForWrite("desfazer lote de importação de lançamentos");
  const store = createFirestoreJournalSpreadsheetImportStore(entityId, ownerId);
  return executeJournalImportBatchUndo(store, batch, options);
}
