import {
  collection,
  getDoc,
  orderBy,
  query,
  runTransaction,
  Timestamp,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { compareCodes, type AccountType } from "@/lib/accounts";
import { writeCatalogCache } from "@/lib/catalog-cache";
import { assertOnlineForWrite, isBrowserOnline } from "@/lib/connectivity";
import {
  areMirrorRecordsEqual,
  buildNextSyncMetaControl,
  clearEntityMirror,
  computeDeltaCursorMs,
  decodeSyncDeletionPayload,
  deleteMirrorRecords,
  encodeSyncDeletionPayloads,
  isEntityMirrorReady,
  isOperationalControl,
  makeScopeKey,
  MIRROR_COLLECTIONS,
  MIRROR_SCHEMA_VERSION,
  OPERATIONAL_CONTROL_KINDS,
  parseSyncMetaControl,
  patchMirrorRecordsById,
  readMirrorCollection,
  readSyncState,
  replaceMirrorCollection,
  selectCollectionsNeedingDelta,
  SYNC_DEL_KIND,
  SYNC_META_ID,
  upsertMirrorRecords,
  writeSyncState,
  type EntitySyncState,
  type MirrorCollection,
  type SyncDeletionBatch,
} from "@/lib/local-mirror";
import {
  controlRef,
  listControlsByKinds,
  readAll,
  writeControl,
  type Control,
} from "@/integrations/firebase/controls";
import { runWithIndexFallback } from "@/integrations/firebase/query-utils";
import type {
  AccountRecord,
  BankAccountRecord,
  BankTransactionRecord,
  CategoryRecord,
  ContactRecord,
  ImportBatchRecord,
} from "@/integrations/firebase/db";
import type {
  ClassificationRuleRecord,
  FinancialSplitRecord,
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

export interface SyncRunResult {
  mode: "bootstrap" | "delta-noop" | "delta" | "local-offline";
  firestoreReadsEstimate: number;
  changedCollections: MirrorCollection[];
  upsertedCount: number;
  deletedCount: number;
  usedIndexFallback: boolean;
  metaRev: string | null;
}

const inFlightSyncs = new Map<string, Promise<SyncRunResult>>();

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

function tsToMs(value: unknown): number {
  if (
    value &&
    typeof value === "object" &&
    "toMillis" in value &&
    typeof (value as Timestamp).toMillis === "function"
  ) {
    return (value as Timestamp).toMillis();
  }
  if (
    value &&
    typeof value === "object" &&
    "toDate" in value &&
    typeof (value as Timestamp).toDate === "function"
  ) {
    return (value as Timestamp).toDate().getTime();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

// ---- Document Mappers (matching db.ts, accounting-db.ts, controls.ts) ----

function mapRawDoc(
  col: MirrorCollection,
  entityId: string,
  id: string,
  data: DocumentData,
): { record: { id: string }; updatedAtMs: number; rawKind?: string } {
  const updatedAtMs = tsToMs(data["updatedAt"]);

  switch (col) {
    case "chart_of_accounts": {
      const rec: AccountRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        code: String(data["code"] ?? ""),
        short_code: typeof data["shortCode"] === "string" ? data["shortCode"] : null,
        description: String(data["description"] ?? ""),
        account_type: (data["accountType"] as AccountType) ?? "analytic",
        parent_id: typeof data["parentId"] === "string" ? data["parentId"] : null,
        level: Number(data["level"] ?? 1),
        nature: Number(data["nature"] ?? 1),
        currency: typeof data["currency"] === "string" ? data["currency"] : null,
        is_active: Boolean(data["isActive"] ?? true),
        allow_classification: Boolean(data["allowClassification"] ?? false),
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "bank_accounts": {
      const rec: BankAccountRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        institution_name: String(data["institutionName"] ?? ""),
        name: String(data["name"] ?? ""),
        bank_code: typeof data["bankCode"] === "string" ? data["bankCode"] : null,
        branch: typeof data["branch"] === "string" ? data["branch"] : null,
        account_number: typeof data["accountNumber"] === "string" ? data["accountNumber"] : null,
        account_type: String(data["accountType"] ?? "checking"),
        currency: String(data["currency"] ?? "BRL"),
        ledger_account_id: String(data["ledgerAccountId"] ?? ""),
        opening_balance: typeof data["openingBalance"] === "number" ? data["openingBalance"] : null,
        opening_balance_date:
          typeof data["openingBalanceDate"] === "string" ? data["openingBalanceDate"] : null,
        is_active: Boolean(data["isActive"] ?? true),
        color: typeof data["color"] === "string" ? data["color"] : null,
        icon: typeof data["icon"] === "string" ? data["icon"] : null,
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "financial_categories": {
      const rec: CategoryRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        name: String(data["name"] ?? ""),
        ledger_account_id: String(data["ledgerAccountId"] ?? ""),
        is_active: Boolean(data["isActive"] ?? true),
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "contacts": {
      const rec: ContactRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        legal_name: String(data["legalName"] ?? ""),
        display_name: typeof data["displayName"] === "string" ? data["displayName"] : null,
        tax_id: typeof data["taxId"] === "string" ? data["taxId"] : null,
        person_type: String(data["personType"] ?? "pj"),
        kind: String(data["kind"] ?? "supplier"),
        default_category_id:
          typeof data["defaultCategoryId"] === "string" ? data["defaultCategoryId"] : null,
        default_reference:
          typeof data["defaultReference"] === "string" ? data["defaultReference"] : null,
        notes: typeof data["notes"] === "string" ? data["notes"] : null,
        is_active: Boolean(data["isActive"] ?? true),
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "classification_rules": {
      const rec: ClassificationRuleRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        name: String(data["name"] ?? ""),
        priority: Number(data["priority"] ?? 100),
        is_active: Boolean(data["isActive"] ?? true),
        match_type: (data["matchType"] as ClassificationRuleRecord["match_type"]) ?? "contains",
        pattern: typeof data["pattern"] === "string" ? data["pattern"] : null,
        institution_name:
          typeof data["institutionName"] === "string" ? data["institutionName"] : null,
        bank_account_id: typeof data["bankAccountId"] === "string" ? data["bankAccountId"] : null,
        direction:
          data["direction"] === "in" || data["direction"] === "out" ? data["direction"] : null,
        min_amount: typeof data["minAmount"] === "number" ? data["minAmount"] : null,
        max_amount: typeof data["maxAmount"] === "number" ? data["maxAmount"] : null,
        set_contact_id: typeof data["setContactId"] === "string" ? data["setContactId"] : null,
        set_category_id: typeof data["setCategoryId"] === "string" ? data["setCategoryId"] : null,
        set_reference: typeof data["setReference"] === "string" ? data["setReference"] : null,
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "import_batches": {
      const rec: ImportBatchRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        bank_account_id: String(data["bankAccountId"] ?? ""),
        file_name: String(data["fileName"] ?? ""),
        file_sha256: String(data["fileSha256"] ?? ""),
        format: (data["format"] as ImportBatchRecord["format"]) ?? "csv",
        parser_name: String(data["parserName"] ?? "manual_table"),
        detected_institution:
          typeof data["detectedInstitution"] === "string" ? data["detectedInstitution"] : null,
        period_start: typeof data["periodStart"] === "string" ? data["periodStart"] : null,
        period_end: typeof data["periodEnd"] === "string" ? data["periodEnd"] : null,
        opening_balance: typeof data["openingBalance"] === "number" ? data["openingBalance"] : null,
        closing_balance: typeof data["closingBalance"] === "number" ? data["closingBalance"] : null,
        computed_closing_balance:
          typeof data["computedClosingBalance"] === "number"
            ? data["computedClosingBalance"]
            : null,
        balance_diff: typeof data["balanceDiff"] === "number" ? data["balanceDiff"] : null,
        currency: String(data["currency"] ?? "BRL"),
        total_rows: Number(data["totalRows"] ?? 0),
        imported_count: Number(data["importedCount"] ?? 0),
        duplicate_count: Number(data["duplicateCount"] ?? 0),
        ignored_count: Number(data["ignoredCount"] ?? 0),
        status: (data["status"] as ImportBatchRecord["status"]) ?? "confirmed",
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "bank_transactions": {
      const rec: BankTransactionRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        bank_account_id: String(data["bankAccountId"] ?? ""),
        batch_id: String(data["batchId"] ?? ""),
        txn_date: String(data["txnDate"] ?? ""),
        sequence: Number(data["sequence"] ?? 0),
        original_description: String(data["originalDescription"] ?? ""),
        original_history:
          typeof data["originalHistory"] === "string" ? data["originalHistory"] : null,
        complement: typeof data["complement"] === "string" ? data["complement"] : null,
        external_id: typeof data["externalId"] === "string" ? data["externalId"] : null,
        amount: Number(data["amount"] ?? 0),
        direction: data["direction"] === "out" ? "out" : "in",
        bank_balance: typeof data["bankBalance"] === "number" ? data["bankBalance"] : null,
        currency: String(data["currency"] ?? "BRL"),
        source_ref: typeof data["sourceRef"] === "string" ? data["sourceRef"] : null,
        dedupe_hash: String(data["dedupeHash"] ?? ""),
        processing_status:
          (data["processingStatus"] as BankTransactionRecord["processing_status"]) ?? "imported",
        notes: typeof data["notes"] === "string" ? data["notes"] : null,
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "financial_transactions": {
      const rec: FinancialTransactionRecord = {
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
          (data["accountingStatus"] as FinancialTransactionRecord["accounting_status"]) ??
          "pending",
        reconciliation_status:
          (data["reconciliationStatus"] as FinancialTransactionRecord["reconciliation_status"]) ??
          "pending",
        is_transfer: Boolean(data["isTransfer"] ?? false),
        transfer_pair_txn_id:
          typeof data["transferPairTxnId"] === "string" ? data["transferPairTxnId"] : null,
        journal_entry_id:
          typeof data["journalEntryId"] === "string" ? data["journalEntryId"] : null,
        has_splits: Boolean(data["hasSplits"] ?? false),
        ignore_reason: typeof data["ignoreReason"] === "string" ? data["ignoreReason"] : null,
        notes: typeof data["notes"] === "string" ? data["notes"] : null,
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "financial_splits": {
      const rec: FinancialSplitRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        financial_transaction_id: String(data["financialTransactionId"] ?? ""),
        category_id: String(data["categoryId"] ?? ""),
        contact_id: typeof data["contactId"] === "string" ? data["contactId"] : null,
        reference: typeof data["reference"] === "string" ? data["reference"] : null,
        amount: Number(data["amount"] ?? 0),
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "journal_entries": {
      const rec: JournalEntryRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        entry_date: String(data["entryDate"] ?? ""),
        description: String(data["description"] ?? ""),
        origin: (data["origin"] as JournalEntryRecord["origin"]) ?? "manual",
        status: (data["status"] as JournalEntryRecord["status"]) ?? "draft",
        total_debit: Number(data["totalDebit"] ?? 0),
        total_credit: Number(data["totalCredit"] ?? 0),
        idempotency_key: typeof data["idempotencyKey"] === "string" ? data["idempotencyKey"] : null,
        reversal_of: typeof data["reversalOf"] === "string" ? data["reversalOf"] : null,
        reversed_by: typeof data["reversedBy"] === "string" ? data["reversedBy"] : null,
        financial_transaction_id:
          typeof data["financialTransactionId"] === "string"
            ? data["financialTransactionId"]
            : null,
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "journal_entry_lines": {
      const rec: JournalEntryLineRecord = {
        id,
        entity_id: String(data["entityId"] ?? entityId),
        entry_id: String(data["entryId"] ?? ""),
        line_no: Number(data["lineNo"] ?? 1),
        account_id: String(data["accountId"] ?? ""),
        debit: Number(data["debit"] ?? 0),
        credit: Number(data["credit"] ?? 0),
        memo: typeof data["memo"] === "string" ? data["memo"] : null,
        contact_id: typeof data["contactId"] === "string" ? data["contactId"] : null,
        currency: typeof data["currency"] === "string" ? data["currency"] : null,
        created_at: tsToIso(data["createdAt"]),
        updated_at: tsToIso(data["updatedAt"]),
      };
      return { record: rec, updatedAtMs };
    }
    case "controls": {
      const kind = String(data["kind"] ?? "");
      const rec: Control = {
        id,
        kind,
        name: String(data["name"] ?? ""),
        date: String(data["date"] ?? ""),
        amount: Number(data["amount"] ?? 0),
        data: (data["data"] as Record<string, string>) ?? {},
        updated: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : "",
      };
      return { record: rec, updatedAtMs, rawKind: kind };
    }
  }
}

// ---- Sync Deletion Markers (`sync_del`) & `sync_meta` Writers ----

function newSyncDelId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `sdel_${rand}`.slice(0, 64);
}

/**
 * Adds lightweight `kind: "sync_del"` control marker(s) to an existing Firestore Transaction or WriteBatch.
 * 100% compatible with current `firestore.rules` (zero rules changes).
 */
export function writeSyncDeletionMarkers(
  writer: { set: (r: DocumentReference, data: DocumentData) => unknown },
  entityId: string,
  ownerId: string,
  deletions: readonly SyncDeletionBatch[],
): void {
  const payloads = encodeSyncDeletionPayloads(deletions);
  const today = new Date().toISOString().slice(0, 10);
  for (const payload of payloads) {
    writeControl(writer, entityId, ownerId, {
      id: newSyncDelId(),
      kind: SYNC_DEL_KIND,
      name: "Exclusão sincronizada",
      date: today,
      amount: payload.totalIds,
      data: payload.data,
    });
  }
}

/**
 * Best-effort records `controls/sync_meta` (and optional `sync_del` markers if not already batched)
 * immediately after a Firestore mutation commits, and updates local `sync_state.metaRev`
 * so this browser skips unnecessary re-reads on its next delta check.
 */
export async function safeTouchSyncMeta(
  entityId: string,
  ownerId: string | undefined,
  touchedCollections: readonly MirrorCollection[],
  extraDeletions?: readonly SyncDeletionBatch[],
): Promise<string | null> {
  if (!ownerId || !entityId) return null;
  if (touchedCollections.length === 0 && (!extraDeletions || extraDeletions.length === 0)) {
    return null;
  }

  const allTouched = new Set<MirrorCollection>(touchedCollections);
  const deletionPayloads = extraDeletions ? encodeSyncDeletionPayloads(extraDeletions) : [];
  if (deletionPayloads.length > 0) {
    allTouched.add("controls");
  }

  try {
    let nextRev: string | null = null;
    const nowMs = Date.now();
    await runTransaction(db, async (t) => {
      const metaRef = controlRef(entityId, SYNC_META_ID);
      const snap = await t.get(metaRef);
      const prev: Control | null = snap.exists()
        ? {
            id: snap.id,
            kind: String(snap.get("kind") ?? SYNC_DEL_KIND),
            name: String(snap.get("name") ?? ""),
            date: String(snap.get("date") ?? ""),
            amount: Number(snap.get("amount") ?? 0),
            data: (snap.get("data") as Record<string, string>) ?? {},
          }
        : null;
      const built = buildNextSyncMetaControl(prev, [...allTouched], nowMs);
      nextRev = built.rev;
      writeControl(t, entityId, ownerId, built.control);
      if (deletionPayloads.length > 0) {
        const today = new Date(nowMs).toISOString().slice(0, 10);
        for (const payload of deletionPayloads) {
          writeControl(t, entityId, ownerId, {
            id: newSyncDelId(),
            kind: SYNC_DEL_KIND,
            name: "Exclusão sincronizada",
            date: today,
            amount: payload.totalIds,
            data: payload.data,
          });
        }
      }
    });

    // Advance local sync_state revision while preserving pure server-timestamp cursors
    // (never advance collection cursors with client Date.now(), avoiding clock-skew misses)
    const localState = await readSyncState(ownerId, entityId);
    if (localState && localState.initialized && nextRev) {
      await writeSyncState({
        ...localState,
        metaRev: nextRev,
        lastDeltaAt: nowMs,
      });
    }

    return nextRev;
  } catch (error) {
    // Best-effort: never fail an already-committed accounting mutation
    console.warn("[Prisma Sync] Não foi possível atualizar sync_meta:", error);
    return null;
  }
}

/**
 * Convenience helper for writing standalone `sync_del` markers via WriteBatch if needed.
 */
export async function safeWriteStandaloneDeletionMarkers(
  entityId: string,
  ownerId: string | undefined,
  deletions: readonly SyncDeletionBatch[],
): Promise<void> {
  if (!ownerId || !entityId || deletions.length === 0) return;
  const payloads = encodeSyncDeletionPayloads(deletions);
  if (payloads.length === 0) return;
  try {
    const wb = writeBatch(db);
    writeSyncDeletionMarkers(wb, entityId, ownerId, deletions);
    await wb.commit();
  } catch (error) {
    console.warn("[Prisma Sync] Falha ao gravar marcador sync_del:", error);
  }
}

// ---- Sync Catalog Mirror to localStorage (keeps synchronous modal initialData instant) ----

async function syncCatalogsToLocalStorage(
  uid: string,
  entityId: string,
  collections: readonly MirrorCollection[],
): Promise<void> {
  for (const col of collections) {
    if (col === "chart_of_accounts") {
      const rows = (await readMirrorCollection<AccountRecord>(uid, entityId, col)).sort((a, b) =>
        compareCodes(a.code, b.code),
      );
      writeCatalogCache(uid, entityId, "accounts", rows);
    } else if (col === "bank_accounts") {
      const rows = (await readMirrorCollection<BankAccountRecord>(uid, entityId, col)).sort(
        (a, b) =>
          a.institution_name.localeCompare(b.institution_name, "pt-BR") ||
          a.name.localeCompare(b.name, "pt-BR"),
      );
      writeCatalogCache(uid, entityId, "bank-accounts", rows);
    } else if (col === "financial_categories") {
      const rows = (await readMirrorCollection<CategoryRecord>(uid, entityId, col)).sort((a, b) =>
        a.name.localeCompare(b.name, "pt-BR"),
      );
      writeCatalogCache(uid, entityId, "categories", rows);
    } else if (col === "contacts") {
      const rows = (await readMirrorCollection<ContactRecord>(uid, entityId, col)).sort((a, b) =>
        a.legal_name.localeCompare(b.legal_name, "pt-BR"),
      );
      writeCatalogCache(uid, entityId, "contacts", rows);
    } else if (col === "classification_rules") {
      const rows = (await readMirrorCollection<ClassificationRuleRecord>(uid, entityId, col)).sort(
        (a, b) => a.priority - b.priority || a.name.localeCompare(b.name, "pt-BR"),
      );
      writeCatalogCache(uid, entityId, "rules", rows);
    }
  }
}

// ---- Bootstrap & Incremental Delta Execution ----

async function fetchServerSyncMeta(entityId: string): Promise<Control | null> {
  const snap = await getDoc(controlRef(entityId, SYNC_META_ID));
  if (!snap.exists()) return null;
  const mapped = mapRawDoc("controls", entityId, snap.id, snap.data());
  return mapped.record as Control;
}

async function runFullBootstrap(uid: string, entityId: string): Promise<SyncRunResult> {
  assertOnlineForWrite("sincronização inicial");

  const metaCtrl = await fetchServerSyncMeta(entityId);
  const parsedMeta = parseSyncMetaControl(metaCtrl);
  let reads = 1;
  let upsertedCount = 0;
  const cursors: Partial<Record<MirrorCollection, number>> = {};

  const nonControlCollections = MIRROR_COLLECTIONS.filter((c) => c !== "controls");

  // Fetch all non-control collections in parallel batches (3 at a time to stay gentle on browser/network)
  for (let i = 0; i < nonControlCollections.length; i += 3) {
    const batchCols = nonControlCollections.slice(i, i + 3);
    await Promise.all(
      batchCols.map(async (col) => {
        const snap = await readAll(
          query(collection(db, "entities", entityId, col), where("ownerId", "==", uid)),
        );
        reads += snap.docs.length || 1;
        let maxMs = 0;
        const records: Array<{ id: string }> = [];
        for (const d of snap.docs) {
          const mapped = mapRawDoc(col, entityId, d.id, d.data());
          if (mapped.updatedAtMs > maxMs) maxMs = mapped.updatedAtMs;
          records.push(mapped.record);
        }
        await replaceMirrorCollection(uid, entityId, col, records);
        cursors[col] = maxMs;
        upsertedCount += records.length;
      }),
    );
  }

  // Fetch ONLY operational controls (skipping historical audit `log_*` records)
  const opControls = await listControlsByKinds(entityId, uid, OPERATIONAL_CONTROL_KINDS);
  reads += opControls.length || 1;
  const filteredControls = opControls.filter((c) => isOperationalControl(c));
  let maxControlMs = 0;
  for (const c of filteredControls) {
    const ms = c.updated ? Date.parse(c.updated) : 0;
    if (Number.isFinite(ms) && ms > maxControlMs) maxControlMs = ms;
  }
  await replaceMirrorCollection(uid, entityId, "controls", filteredControls);
  cursors.controls = maxControlMs;
  upsertedCount += filteredControls.length;

  await syncCatalogsToLocalStorage(uid, entityId, [
    "chart_of_accounts",
    "bank_accounts",
    "financial_categories",
    "contacts",
    "classification_rules",
  ]);

  const nowMs = Date.now();
  const nextState: EntitySyncState = {
    scopeKey: makeScopeKey(uid, entityId),
    uid,
    entityId,
    schemaVersion: MIRROR_SCHEMA_VERSION,
    initialized: true,
    initializedAt: nowMs,
    lastDeltaAt: nowMs,
    metaRev: parsedMeta?.rev ?? null,
    cursors,
  };
  await writeSyncState(nextState);

  return {
    mode: "bootstrap",
    firestoreReadsEstimate: reads,
    changedCollections: [...MIRROR_COLLECTIONS],
    upsertedCount,
    deletedCount: 0,
    usedIndexFallback: false,
    metaRev: nextState.metaRev,
  };
}

async function runDeltaSync(
  uid: string,
  entityId: string,
  localState: EntitySyncState,
  options: { forceVerify?: boolean } = {},
): Promise<SyncRunResult> {
  const forceVerify = Boolean(options.forceVerify);
  const metaCtrl = await fetchServerSyncMeta(entityId);
  const parsedMeta = parseSyncMetaControl(metaCtrl);
  let reads = 1;

  const targetCollections = selectCollectionsNeedingDelta(parsedMeta, localState);
  if (!forceVerify && targetCollections !== null && targetCollections.length === 0) {
    const nowMs = Date.now();
    await writeSyncState({
      ...localState,
      lastDeltaAt: nowMs,
    });
    return {
      mode: "delta-noop",
      firestoreReadsEstimate: 1,
      changedCollections: [],
      upsertedCount: 0,
      deletedCount: 0,
      usedIndexFallback: false,
      metaRev: localState.metaRev,
    };
  }

  // On manual "Atualizar" (`forceVerify: true`), always verify every operational collection
  // via incremental `updatedAt >= cursorMs` deltas (excluding `log_*`) even if `sync_meta` didn't change,
  // catching any external/direct write or missed `sync_meta` bump.
  const colsToCheck: MirrorCollection[] = forceVerify
    ? [...MIRROR_COLLECTIONS]
    : (targetCollections ?? [...MIRROR_COLLECTIONS]);
  // Always include controls if any other collection changed or if meta was absent, to pick up `sync_del` markers
  if (!colsToCheck.includes("controls")) {
    colsToCheck.push("controls");
  }

  const nextCursors: Partial<Record<MirrorCollection, number>> = { ...localState.cursors };
  const changedCollections = new Set<MirrorCollection>();
  let upsertedCount = 0;
  let deletedCount = 0;
  let usedIndexFallback = false;

  for (const col of colsToCheck) {
    const cursorMs = computeDeltaCursorMs(localState.cursors[col]);
    const indexKey = `delta:${col}:ownerId+updatedAt`;

    const { data: deltaDocs, usedFallback } = await runWithIndexFallback(
      indexKey,
      async () => {
        const colRef = collection(db, "entities", entityId, col);
        const q =
          cursorMs > 0
            ? query(
                colRef,
                where("ownerId", "==", uid),
                where("updatedAt", ">=", Timestamp.fromMillis(cursorMs)),
              )
            : query(colRef, where("ownerId", "==", uid));
        const snap = await readAll(
          q,
          cursorMs > 0 ? { field: "updatedAt", direction: "asc" } : undefined,
        );
        return snap.docs.map((d) => ({ id: d.id, data: d.data() }));
      },
      async () => {
        if (col === "controls") {
          const ops = await listControlsByKinds(entityId, uid, [
            ...OPERATIONAL_CONTROL_KINDS,
            SYNC_DEL_KIND,
          ]);
          return ops.map((c) => ({
            id: c.id,
            data: {
              entityId,
              ownerId: uid,
              kind: c.kind,
              name: c.name,
              date: c.date,
              amount: c.amount,
              data: c.data,
              updatedAt: c.updated ?? "",
            },
          }));
        }
        const snap = await readAll(
          query(collection(db, "entities", entityId, col), where("ownerId", "==", uid)),
        );
        return snap.docs.map((d) => ({ id: d.id, data: d.data() }));
      },
    );

    if (usedFallback) usedIndexFallback = true;
    reads += deltaDocs.length;

    let maxMs = nextCursors[col] ?? 0;
    const incomingRecords: Array<{ id: string } & Record<string, unknown>> = [];
    const deletionBatches: SyncDeletionBatch[] = [];

    for (const rawDoc of deltaDocs) {
      const mapped = mapRawDoc(col, entityId, rawDoc.id, rawDoc.data);
      if (mapped.updatedAtMs > maxMs) maxMs = mapped.updatedAtMs;

      if (col === "controls") {
        const kind = mapped.rawKind ?? "";
        if (kind === SYNC_DEL_KIND) {
          const ctrl = mapped.record as Control;
          deletionBatches.push(...decodeSyncDeletionPayload(ctrl.data));
          continue;
        }
        if (!isOperationalControl({ kind })) {
          continue;
        }
      }

      incomingRecords.push(mapped.record as { id: string } & Record<string, unknown>);
    }

    if (incomingRecords.length > 0) {
      const existingRows = await readMirrorCollection<{ id: string } & Record<string, unknown>>(
        uid,
        entityId,
        col,
      );
      const existingById = new Map(existingRows.map((r) => [r.id, r]));

      const actuallyChanged: Array<{ id: string } & Record<string, unknown>> = [];
      const timestampNormalized: Array<{ id: string } & Record<string, unknown>> = [];

      for (const incoming of incomingRecords) {
        const existing = existingById.get(incoming.id);
        if (!existing || !areMirrorRecordsEqual(existing, incoming)) {
          actuallyChanged.push(incoming);
        } else if (
          existing["updated"] !== incoming["updated"] ||
          existing["updated_at"] !== incoming["updated_at"]
        ) {
          // Keep canonical server updated timestamp in IndexedDB without reporting a false diff
          timestampNormalized.push(incoming);
        }
      }

      const toPersist = [...actuallyChanged, ...timestampNormalized];
      if (toPersist.length > 0) {
        await upsertMirrorRecords(uid, entityId, col, toPersist);
      }
      if (actuallyChanged.length > 0) {
        upsertedCount += actuallyChanged.length;
        changedCollections.add(col);
      }
    }

    if (deletionBatches.length > 0) {
      for (const batch of deletionBatches) {
        if (batch.ids.length === 0) continue;
        const targetExisting = await readMirrorCollection<{ id: string }>(
          uid,
          entityId,
          batch.collection,
        );
        const existingIdSet = new Set(targetExisting.map((r) => r.id));
        const presentIds = batch.ids.filter((id) => existingIdSet.has(id));
        if (presentIds.length === 0) continue;
        await deleteMirrorRecords(uid, entityId, batch.collection, presentIds);
        deletedCount += presentIds.length;
        changedCollections.add(batch.collection);
      }
    }

    if (maxMs > 0) {
      nextCursors[col] = maxMs;
    }
  }

  const changedList = [...changedCollections];
  if (changedList.length > 0) {
    await syncCatalogsToLocalStorage(uid, entityId, changedList);
  }

  const nowMs = Date.now();
  await writeSyncState({
    ...localState,
    lastDeltaAt: nowMs,
    metaRev: parsedMeta?.rev ?? localState.metaRev,
    cursors: nextCursors,
  });

  return {
    mode: "delta",
    firestoreReadsEstimate: reads,
    changedCollections: changedList,
    upsertedCount,
    deletedCount,
    usedIndexFallback,
    metaRev: parsedMeta?.rev ?? localState.metaRev,
  };
}

/**
 * Main entry point for synchronizing the local IndexedDB mirror for `(uid, entityId)`.
 * - `"auto"`: uses local copy if offline; bootstraps once if empty; runs 1-read `sync_meta` delta check if initialized.
 * - `"delta"`: explicitly triggers incremental delta check (e.g. "Atualizar" button).
 * - `"full"`: clears local copy of this entity and downloads a fresh clean copy ("Ressincronizar tudo").
 */
export async function ensureEntityMirrorSynced(
  uid: string,
  entityId: string,
  options: { mode?: "auto" | "delta" | "full" } = {},
): Promise<SyncRunResult> {
  const mode = options.mode ?? "auto";
  const scopeKey = makeScopeKey(uid, entityId);
  const flightKey = `${scopeKey}:${mode}`;

  const existing = inFlightSyncs.get(flightKey);
  if (existing) return existing;

  const promise = (async (): Promise<SyncRunResult> => {
    const localState = await readSyncState(uid, entityId);
    const ready = Boolean(
      localState?.initialized && localState.schemaVersion === MIRROR_SCHEMA_VERSION,
    );

    if (!isBrowserOnline()) {
      if (ready && mode !== "full") {
        return {
          mode: "local-offline",
          firestoreReadsEstimate: 0,
          changedCollections: [],
          upsertedCount: 0,
          deletedCount: 0,
          usedIndexFallback: false,
          metaRev: localState?.metaRev ?? null,
        };
      }
      throw new Error(
        "Sem conexão com a internet e sem cópia local sincronizada para esta entidade. Conecte-se para carregar os dados iniciais.",
      );
    }

    if (mode === "full") {
      await clearEntityMirror(uid, entityId);
      return runFullBootstrap(uid, entityId);
    }

    if (!ready || !localState) {
      return runFullBootstrap(uid, entityId);
    }

    return runDeltaSync(uid, entityId, localState, { forceVerify: mode === "delta" });
  })();

  inFlightSyncs.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    inFlightSyncs.delete(flightKey);
  }
}

/**
 * Updates local IndexedDB mirror immediately after a confirmed Firestore mutation
 * (upserts, partial patches, and deletes), refreshes local catalog caches, and
 * updates `controls/sync_meta` (+ optional `sync_del` deletion markers) when the
 * entity mirror is active.
 */
export async function applyLocalMirrorMutation(params: {
  uid: string | undefined;
  entityId: string;
  upserts?: ReadonlyArray<{
    collection: MirrorCollection;
    records: ReadonlyArray<
      { readonly id: string; readonly [key: string]: unknown } | { readonly id: string }
    >;
  }>;
  patches?: ReadonlyArray<{
    collection: MirrorCollection;
    ids: readonly string[];
    patch: Record<string, unknown>;
  }>;
  deletes?: readonly SyncDeletionBatch[];
  touchedCollections?: readonly MirrorCollection[];
  touchServerMeta?: boolean;
  recordServerDeletions?: boolean;
}): Promise<void> {
  const {
    uid,
    entityId,
    upserts = [],
    patches = [],
    deletes = [],
    touchedCollections = [],
    touchServerMeta = true,
    recordServerDeletions = true,
  } = params;
  if (!uid || !entityId) return;

  const ready = await isEntityMirrorReady(uid, entityId);
  if (!ready) return;

  const touched = new Set<MirrorCollection>(touchedCollections);
  const nowMs = Date.now();

  for (const u of upserts) {
    if (u.records.length === 0) continue;
    const filtered =
      u.collection === "controls"
        ? u.records.filter((r) => isOperationalControl(r as unknown as Control))
        : u.records;
    if (filtered.length > 0) {
      await upsertMirrorRecords(uid, entityId, u.collection, filtered, nowMs);
    }
    touched.add(u.collection);
  }

  for (const p of patches) {
    if (p.ids.length === 0) continue;
    await patchMirrorRecordsById(
      uid,
      entityId,
      p.collection,
      p.ids.map((id) => ({ id, patch: p.patch })),
    );
    touched.add(p.collection);
  }

  const nonEmptyDeletes = deletes.filter((d) => d.ids.length > 0);
  for (const d of nonEmptyDeletes) {
    await deleteMirrorRecords(uid, entityId, d.collection, d.ids);
    touched.add(d.collection);
  }

  if (touched.size > 0) {
    await syncCatalogsToLocalStorage(uid, entityId, [...touched]);
  }

  if (touchServerMeta && (touched.size > 0 || nonEmptyDeletes.length > 0)) {
    await safeTouchSyncMeta(
      entityId,
      uid,
      [...touched],
      recordServerDeletions && nonEmptyDeletes.length > 0 ? nonEmptyDeletes : undefined,
    );
  }
}

export function resetInFlightSyncsForTests(): void {
  inFlightSyncs.clear();
}

// Re-export orderBy usage check for delta queries when needed by tests
export { orderBy };
