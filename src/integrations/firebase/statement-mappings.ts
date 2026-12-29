import { runTransaction } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import {
  deserializePdfColumnLayout,
  serializePdfColumnLayout,
  type PdfColumnLayout,
} from "@/lib/pdf-table";
import {
  deserializeColumnMapping,
  serializeColumnMapping,
  type ColumnMapping,
} from "@/lib/statement-import";
import { writeControl, type Control } from "./controls";
import { applyLocalMirrorMutation } from "./sync-engine";
import type { ImportBatchRecord } from "./db";

export const STATEMENT_MAPPING_CONTROL_KIND = "statement_mapping";

export interface SavedBankMapping {
  bankAccountId: string;
  mapping: ColumnMapping;
  sheetName: string | null;
  /** Optional saved normalized column bounds for PDF statements on this bank account. */
  pdfLayout: PdfColumnLayout | null;
  /** Optional column-role mapping dedicated to the saved PDF layout (prevents clashing with CSV/XLSX). */
  pdfMapping: ColumnMapping | null;
  updatedAt: string;
}

export interface DuplicateFileLockState {
  batch: ImportBatchRecord | null;
  status: "none" | "locked_confirmed" | "locked_deleting" | "resumable";
  isHardLocked: boolean;
  message: string | null;
}

export function statementMappingControlId(bankAccountId: string): string {
  const safe = bankAccountId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `stmt_map_${safe}`.slice(0, 128);
}

function deserializeEmbeddedPdfMapping(raw: string | undefined): ColumnMapping | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, string>;
    if (!obj || typeof obj !== "object") return null;
    return deserializeColumnMapping(obj)?.mapping ?? null;
  } catch {
    return null;
  }
}

/**
 * Serializes a complete per-bank statement mapping payload (v3, backward-compatible with v2)
 * including optional normalized PDF column layout and PDF column-role mapping.
 */
export function buildBankStatementMappingData(params: {
  bankAccountId: string;
  mapping: ColumnMapping;
  sheetName?: string | null | undefined;
  pdfLayout?: PdfColumnLayout | null | undefined;
  pdfMapping?: ColumnMapping | null | undefined;
  existing?: SavedBankMapping | null | undefined;
}): Record<string, string> {
  const isPdfSave = Boolean(params.pdfLayout);
  const tabularMapping = isPdfSave ? (params.existing?.mapping ?? params.mapping) : params.mapping;
  const effectiveSheetName = isPdfSave
    ? (params.existing?.sheetName ?? params.sheetName ?? null)
    : (params.sheetName ?? null);

  const data = serializeColumnMapping(tabularMapping, effectiveSheetName);
  data["v"] = "3";
  data["bankAccountId"] = params.bankAccountId;

  const pdfLayout =
    params.pdfLayout !== undefined ? params.pdfLayout : (params.existing?.pdfLayout ?? null);
  const pdfMapping =
    params.pdfLayout !== undefined
      ? (params.pdfMapping ?? params.mapping)
      : (params.existing?.pdfMapping ?? null);

  if (pdfLayout) {
    data["pdfLayoutV"] = "1";
    data["pdfColsJson"] = serializePdfColumnLayout(pdfLayout);
    if (pdfMapping) {
      data["pdfMappingJson"] = JSON.stringify(serializeColumnMapping(pdfMapping, null));
    }
  }

  return data;
}

/** Extracts saved per-bank manual column mappings (and optional PDF column layouts) from controls. */
export function extractSavedBankMappings(
  controlList: readonly Control[],
): Map<string, SavedBankMapping> {
  const map = new Map<string, SavedBankMapping>();
  for (const ctrl of controlList) {
    if (ctrl.kind !== STATEMENT_MAPPING_CONTROL_KIND) continue;
    const bankAccountId =
      ctrl.data["bankAccountId"] ||
      (ctrl.id.startsWith("stmt_map_") ? ctrl.id.slice("stmt_map_".length) : "");
    if (!bankAccountId) continue;
    if (ctrl.data["cleared"] === "1") continue;

    const parsed = deserializeColumnMapping(ctrl.data);
    const pdfLayout = deserializePdfColumnLayout(ctrl.data["pdfColsJson"]);
    const pdfMapping = deserializeEmbeddedPdfMapping(ctrl.data["pdfMappingJson"]);

    if (!parsed && !pdfLayout) continue;
    const fallbackMapping: ColumnMapping = parsed?.mapping ??
      pdfMapping ?? {
        headerRowIndex: 0,
        dateCol: 0,
        descriptionCol: 1,
        historyCol: -1,
        externalIdCol: -1,
        amountCol: 2,
        debitCol: -1,
        creditCol: -1,
        balanceCol: -1,
        amountMode: "signed",
        typeCol: -1,
        invertSign: false,
      };

    map.set(bankAccountId, {
      bankAccountId,
      mapping: fallbackMapping,
      sheetName: parsed?.sheetName ?? null,
      pdfLayout,
      pdfMapping: pdfMapping ?? (pdfLayout ? fallbackMapping : null),
      updatedAt: ctrl.updated ?? "",
    });
  }
  return map;
}

/** Extracts the active accounting closed-period cutoff date (YYYY-MM-DD) or empty string. */
export function extractClosedPeriodDate(controlList: readonly Control[]): string {
  const periodCtrl = controlList.find((c) => c.id === "period" && c.kind === "period");
  return periodCtrl?.date?.trim() ?? "";
}

/**
 * Evaluates the hard duplicate-file lock for a given (bankAccountId, fileSha256).
 * Confirmed or deleting batches hard-lock the file until permanently deleted;
 * failed/processing batches allow safe resumption.
 */
export function evaluateStatementFileDuplicateLock(
  batches: readonly ImportBatchRecord[],
  bankAccountId: string,
  fileSha256: string,
): DuplicateFileLockState {
  const matching = batches.filter(
    (b) =>
      b.bank_account_id === bankAccountId &&
      b.file_sha256 === fileSha256 &&
      b.status !== "cancelled",
  );
  if (matching.length === 0) {
    return { batch: null, status: "none", isHardLocked: false, message: null };
  }

  const confirmed = matching.find((b) => b.status === "confirmed");
  if (confirmed) {
    return {
      batch: confirmed,
      status: "locked_confirmed",
      isHardLocked: true,
      message:
        "Este arquivo já foi importado nesta conta bancária. Para importar novamente, exclua definitivamente o lote anterior no histórico.",
    };
  }

  const deleting = matching.find((b) => b.status === "deleting");
  if (deleting) {
    return {
      batch: deleting,
      status: "locked_deleting",
      isHardLocked: true,
      message:
        "Este arquivo possui um lote com exclusão incompleta nesta conta. Retome e conclua a exclusão no histórico antes de importar novamente.",
    };
  }

  const resumable = matching[0]!;
  return {
    batch: resumable,
    status: "resumable",
    isHardLocked: false,
    message:
      "Existe uma importação interrompida deste mesmo arquivo nesta conta. Confirmar com a mesma seleção retomará do ponto onde parou.",
  };
}

/** Finds how many rows fall on or before the accounting closed-period date. */
export function findClosedPeriodStatementRows(
  rows: readonly { txnDate: string }[],
  closedUntil: string,
): { closedCount: number; earliestDate: string | null } {
  if (!closedUntil) return { closedCount: 0, earliestDate: null };
  const closed = rows.filter((r) => r.txnDate <= closedUntil);
  if (closed.length === 0) return { closedCount: 0, earliestDate: null };
  const sorted = closed.map((r) => r.txnDate).sort();
  return { closedCount: closed.length, earliestDate: sorted[0] ?? null };
}

/**
 * Saves the manual column mapping (and optional normalized PDF column layout)
 * used for a bank account into entity controls without requiring any rules changes.
 */
export async function saveBankStatementMapping(
  entityId: string,
  ownerId: string,
  bankAccountId: string,
  bankName: string,
  mapping: ColumnMapping,
  sheetName?: string | null,
  options?: {
    pdfLayout?: PdfColumnLayout | null | undefined;
    pdfMapping?: ColumnMapping | null | undefined;
    existing?: SavedBankMapping | null | undefined;
  },
): Promise<void> {
  assertOnlineForWrite("salvar mapeamento de extrato");
  const id = statementMappingControlId(bankAccountId);
  const serialized = buildBankStatementMappingData({
    bankAccountId,
    mapping,
    sheetName: sheetName ?? null,
    pdfLayout: options?.pdfLayout,
    pdfMapping: options?.pdfMapping,
    existing: options?.existing,
  });
  const ctrl: Control = {
    id,
    kind: STATEMENT_MAPPING_CONTROL_KIND,
    name: `Mapeamento de extrato — ${bankName}`.slice(0, 500),
    date: "",
    amount: 0,
    data: serialized,
  };
  await runTransaction(db, async (t) => {
    writeControl(t, entityId, ownerId, ctrl);
  });
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "controls", records: [{ ...ctrl, updated: new Date().toISOString() }] },
    ],
  });
}

/** Clears a previously saved manual column mapping (including PDF layout) without deleting the document. */
export async function clearBankStatementMapping(
  entityId: string,
  ownerId: string,
  bankAccountId: string,
  bankName: string,
): Promise<void> {
  assertOnlineForWrite("limpar mapeamento de extrato");
  const id = statementMappingControlId(bankAccountId);
  const ctrl: Control = {
    id,
    kind: STATEMENT_MAPPING_CONTROL_KIND,
    name: `Mapeamento de extrato — ${bankName}`.slice(0, 500),
    date: "",
    amount: 0,
    data: { bankAccountId, cleared: "1" },
  };
  await runTransaction(db, async (t) => {
    writeControl(t, entityId, ownerId, ctrl);
  });
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "controls", records: [{ ...ctrl, updated: new Date().toISOString() }] },
    ],
  });
}
