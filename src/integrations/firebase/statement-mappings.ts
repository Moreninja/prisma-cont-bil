import { runTransaction } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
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

/** Extracts saved per-bank manual column mappings from the entity controls list. */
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
    const parsed = deserializeColumnMapping(ctrl.data);
    if (!parsed) continue;
    map.set(bankAccountId, {
      bankAccountId,
      mapping: parsed.mapping,
      sheetName: parsed.sheetName,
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

/** Saves the last manual column mapping used for a bank account into entity controls. */
export async function saveBankStatementMapping(
  entityId: string,
  ownerId: string,
  bankAccountId: string,
  bankName: string,
  mapping: ColumnMapping,
  sheetName?: string | null,
): Promise<void> {
  assertOnlineForWrite("salvar mapeamento de extrato");
  const id = statementMappingControlId(bankAccountId);
  const serialized = serializeColumnMapping(mapping, sheetName);
  serialized["bankAccountId"] = bankAccountId;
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

/** Clears a previously saved manual column mapping without deleting the control document. */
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
