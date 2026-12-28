import { doc, getDoc, runTransaction, serverTimestamp, writeBatch } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { formatDate } from "@/lib/format";
import type { AutoReconcilePair } from "@/lib/auto-reconciliation";
import type { FinancialTransactionRecord, JournalEntryLineRecord } from "./accounting-db";
import { audit, controlRef, controls, writeControl, type Control } from "./controls";
import { applyLocalMirrorMutation } from "./sync-engine";

/**
 * 100 matched pairs per Firestore transaction (100 match + 200 locks + <= 100 financial_transactions = <= 400 writes,
 * safely below Firestore's 500-write limit and using only 2 cached security-rule reads: ownsEntity + periodOpen).
 */
export const AUTO_RECONCILE_CHUNK = 100;
export const AUTO_RECONCILE_CONCURRENCY = 4;

export const AUTO_RECONCILE_CONTROL_KIND = "auto_reconcile";

export interface AutoReconcileBatchRecord {
  id: string;
  bankId: string;
  bankName: string;
  periodStart: string;
  periodEnd: string;
  date: string;
  matchedCount: number;
  activeMatchCount: number;
  pendingStatementsCount: number;
  pendingLedgerCount: number;
  amountCents: number;
  absAmountCents: number;
  undone: boolean;
  updated: string;
}

export interface AutoReconcileProgress {
  phase: "validating" | "matching" | "undoing" | "finalizing";
  label: string;
  current: number;
  total: number;
}

export interface AutoReconcileChunkItem {
  matchControl: Control;
  lockIds: string[];
  linkedFinancialIds: string[];
}

export interface AutoReconcileCachePatch {
  controls: Control[];
  financialStatusUpdates: Array<{ id: string; reconciliation_status: "reconciled" | "pending" }>;
}

export interface AutoReconcileExecutionResult {
  batchId: string;
  matchedCount: number;
  skippedAlreadyLockedCount: number;
  failedCount: number;
  totalMatchedCents: number;
  totalMatchedAbsCents: number;
  patch: AutoReconcileCachePatch;
}

export interface AutoReconcileUndoResult {
  batchId: string;
  undoneMatchCount: number;
  revertedFinancialCount: number;
  patch: AutoReconcileCachePatch;
}

export interface AutoReconciliationStore {
  loadControls(): Promise<Control[]>;
  loadClosedUntil?(): Promise<string>;
  applyMatchChunk(items: readonly AutoReconcileChunkItem[]): Promise<{
    matched: number;
    skipped: number;
    appliedMatchIds?: string[] | undefined;
    updatedFinancialIds?: string[] | undefined;
  }>;
  undoMatchChunk(items: readonly AutoReconcileChunkItem[]): Promise<{
    undone: number;
    revertedFinancial: number;
    undoneMatchIds?: string[] | undefined;
    revertedFinancialIds?: string[] | undefined;
  }>;
  saveBatchSummaryAndAudit(
    batchControl: Control,
    auditTitle: string,
    auditDetails: Record<string, string>,
  ): Promise<void>;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function runPool<T>(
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

export function extractAutoReconcileBatches(
  allControls: readonly Control[],
  bankId?: string,
): AutoReconcileBatchRecord[] {
  const activeCountByBatch = new Map<string, number>();
  for (const ctrl of allControls) {
    if (ctrl.kind === "match" && !ctrl.data["undone"] && ctrl.data["autoBatch"]) {
      const bId = ctrl.data["autoBatch"]!;
      activeCountByBatch.set(bId, (activeCountByBatch.get(bId) ?? 0) + 1);
    }
  }

  return allControls
    .filter(
      (c) => c.kind === AUTO_RECONCILE_CONTROL_KIND && (!bankId || c.data["bankId"] === bankId),
    )
    .map((c): AutoReconcileBatchRecord => {
      const activeMatchCount = activeCountByBatch.get(c.id) ?? 0;
      const undoneFlag = c.data["undone"] === "1";
      return {
        id: c.id,
        bankId: c.data["bankId"] || "",
        bankName: c.data["bankName"] || c.name || "",
        periodStart: c.data["periodStart"] || "",
        periodEnd: c.data["periodEnd"] || c.date,
        date: c.date,
        matchedCount: Number(c.data["matchedCount"] ?? 0) || 0,
        activeMatchCount,
        pendingStatementsCount: Number(c.data["pendingStatementsCount"] ?? 0) || 0,
        pendingLedgerCount: Number(c.data["pendingLedgerCount"] ?? 0) || 0,
        amountCents: c.amount,
        absAmountCents: Number(c.data["absAmountCents"] ?? Math.abs(c.amount)) || 0,
        undone: undoneFlag || activeMatchCount === 0,
        updated: c.updated ?? "",
      };
    })
    .sort((a, b) => b.updated.localeCompare(a.updated) || b.date.localeCompare(a.date));
}

/**
 * Finds all `financial_transactions` linked to a bank statement item or a bank ledger line.
 */
export function findLinkedFinancialForMatch(params: {
  bankIds: readonly string[];
  ledgerIds: readonly string[];
  ledgerAccountId: string;
  allFinancial: readonly FinancialTransactionRecord[];
  allLines: readonly JournalEntryLineRecord[];
}): FinancialTransactionRecord[] {
  const { bankIds, ledgerIds, ledgerAccountId, allFinancial, allLines } = params;
  const bankSet = new Set(bankIds);
  const ledgerSet = new Set(ledgerIds);
  const matchedEntryIds = new Set<string>();
  for (const line of allLines) {
    if (ledgerSet.has(line.id) && line.account_id === ledgerAccountId) {
      matchedEntryIds.add(line.entry_id);
    }
  }
  return allFinancial.filter(
    (f) =>
      (f.bank_transaction_id !== null && bankSet.has(f.bank_transaction_id)) ||
      (f.journal_entry_id !== null && matchedEntryIds.has(f.journal_entry_id)),
  );
}

/**
 * Pre-indexed O(1) lookup for linked financial transactions across hundreds of pairs.
 */
function buildFinancialLookupIndex(
  ledgerAccountId: string,
  allFinancial: readonly FinancialTransactionRecord[],
  allLines: readonly JournalEntryLineRecord[],
) {
  const entryIdByLedgerLineId = new Map<string, string>();
  for (const line of allLines) {
    if (line.account_id === ledgerAccountId) {
      entryIdByLedgerLineId.set(line.id, line.entry_id);
    }
  }
  const finByBankTxnId = new Map<string, FinancialTransactionRecord[]>();
  const finByEntryId = new Map<string, FinancialTransactionRecord[]>();
  for (const f of allFinancial) {
    if (f.bank_transaction_id !== null) {
      const list = finByBankTxnId.get(f.bank_transaction_id) ?? [];
      list.push(f);
      finByBankTxnId.set(f.bank_transaction_id, list);
    }
    if (f.journal_entry_id !== null) {
      const list = finByEntryId.get(f.journal_entry_id) ?? [];
      list.push(f);
      finByEntryId.set(f.journal_entry_id, list);
    }
  }

  return (
    bankIds: readonly string[],
    ledgerIds: readonly string[],
  ): FinancialTransactionRecord[] => {
    const seen = new Set<string>();
    const out: FinancialTransactionRecord[] = [];
    for (const bId of bankIds) {
      for (const f of finByBankTxnId.get(bId) ?? []) {
        if (!seen.has(f.id)) {
          seen.add(f.id);
          out.push(f);
        }
      }
    }
    for (const lId of ledgerIds) {
      const entryId = entryIdByLedgerLineId.get(lId);
      if (!entryId) continue;
      for (const f of finByEntryId.get(entryId) ?? []) {
        if (!seen.has(f.id)) {
          seen.add(f.id);
          out.push(f);
        }
      }
    }
    return out;
  };
}

export function createFirestoreAutoReconciliationStore(
  entityId: string,
  ownerId: string,
): AutoReconciliationStore {
  return {
    async loadControls(): Promise<Control[]> {
      return controls(entityId, ownerId);
    },

    async loadClosedUntil(): Promise<string> {
      const snap = await getDoc(controlRef(entityId, "period"));
      return snap.exists() ? String(snap.get("date") ?? "") : "";
    },

    async applyMatchChunk(items: readonly AutoReconcileChunkItem[]): Promise<{
      matched: number;
      skipped: number;
      appliedMatchIds: string[];
      updatedFinancialIds: string[];
    }> {
      if (items.length === 0) {
        return { matched: 0, skipped: 0, appliedMatchIds: [], updatedFinancialIds: [] };
      }
      if (items.length > AUTO_RECONCILE_CHUNK) {
        throw new Error(
          `Bloco de conciliação automática excede o limite seguro (${AUTO_RECONCILE_CHUNK} pares).`,
        );
      }

      return runTransaction(db, async (t) => {
        const allLockIds = [...new Set(items.flatMap((i) => i.lockIds))];
        const allFinIds = [...new Set(items.flatMap((i) => i.linkedFinancialIds))];

        const [lockSnaps, finSnaps] = await Promise.all([
          Promise.all(allLockIds.map((id) => t.get(controlRef(entityId, `lock_${id}`)))),
          Promise.all(
            allFinIds.map((id) =>
              t.get(doc(db, "entities", entityId, "financial_transactions", id)),
            ),
          ),
        ]);

        const lockByItemId = new Map(allLockIds.map((id, idx) => [id, lockSnaps[idx]!]));
        const finById = new Map(allFinIds.map((id, idx) => [id, finSnaps[idx]!]));

        let matched = 0;
        let skipped = 0;
        const appliedMatchIds: string[] = [];
        const finToMark = new Set<string>();

        for (const item of items) {
          const alreadyLocked = item.lockIds.some((id) => {
            const snap = lockByItemId.get(id);
            return Boolean(snap?.exists() && snap.get("data.match"));
          });
          if (alreadyLocked) {
            skipped += 1;
            continue;
          }

          for (const id of item.lockIds) {
            writeControl(t, entityId, ownerId, {
              id: `lock_${id}`,
              kind: "lock",
              name: "Vínculo",
              date: item.matchControl.date,
              amount: 0,
              data: { match: item.matchControl.id },
            });
          }
          writeControl(t, entityId, ownerId, item.matchControl);
          appliedMatchIds.push(item.matchControl.id);
          for (const fId of item.linkedFinancialIds) {
            finToMark.add(fId);
          }
          matched += 1;
        }

        const updatedFinancialIds: string[] = [];
        for (const fId of finToMark) {
          const snap = finById.get(fId);
          if (!snap?.exists()) continue;
          if (snap.get("reconciliationStatus") === "reconciled") continue;
          t.update(snap.ref, {
            reconciliationStatus: "reconciled",
            updatedAt: serverTimestamp(),
          });
          updatedFinancialIds.push(fId);
        }

        return { matched, skipped, appliedMatchIds, updatedFinancialIds };
      });
    },

    async undoMatchChunk(items: readonly AutoReconcileChunkItem[]): Promise<{
      undone: number;
      revertedFinancial: number;
      undoneMatchIds: string[];
      revertedFinancialIds: string[];
    }> {
      if (items.length === 0) {
        return { undone: 0, revertedFinancial: 0, undoneMatchIds: [], revertedFinancialIds: [] };
      }
      if (items.length > AUTO_RECONCILE_CHUNK) {
        throw new Error(
          `Bloco de desfazimento excede o limite seguro (${AUTO_RECONCILE_CHUNK} pares).`,
        );
      }

      return runTransaction(db, async (t) => {
        const matchSnaps = await Promise.all(
          items.map((i) => t.get(controlRef(entityId, i.matchControl.id))),
        );
        const allLockIds = [...new Set(items.flatMap((i) => i.lockIds))];
        const allFinIds = [...new Set(items.flatMap((i) => i.linkedFinancialIds))];

        const [lockSnaps, finSnaps] = await Promise.all([
          Promise.all(allLockIds.map((id) => t.get(controlRef(entityId, `lock_${id}`)))),
          Promise.all(
            allFinIds.map((id) =>
              t.get(doc(db, "entities", entityId, "financial_transactions", id)),
            ),
          ),
        ]);

        const lockByItemId = new Map(allLockIds.map((id, idx) => [id, lockSnaps[idx]!]));
        const finById = new Map(allFinIds.map((id, idx) => [id, finSnaps[idx]!]));

        let undone = 0;
        const undoneMatchIds: string[] = [];
        const finToReset = new Set<string>();

        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx]!;
          const mSnap = matchSnaps[idx]!;
          if (!mSnap.exists()) continue;
          const currentData =
            (mSnap.get("data") as Record<string, string>) ?? item.matchControl.data;
          if (currentData["undone"] === "1") continue;

          for (const id of item.lockIds) {
            const lSnap = lockByItemId.get(id);
            if (lSnap?.exists() && (lSnap.get("data.match") ?? "") === item.matchControl.id) {
              writeControl(t, entityId, ownerId, {
                id: `lock_${id}`,
                kind: "lock",
                name: "Vínculo",
                date: item.matchControl.date,
                amount: 0,
                data: { match: "" },
              });
            }
          }

          writeControl(t, entityId, ownerId, {
            ...item.matchControl,
            data: {
              ...currentData,
              undone: "1",
            },
          });
          undoneMatchIds.push(item.matchControl.id);

          for (const fId of item.linkedFinancialIds) {
            finToReset.add(fId);
          }
          undone += 1;
        }

        let revertedFinancial = 0;
        const revertedFinancialIds: string[] = [];
        for (const fId of finToReset) {
          const snap = finById.get(fId);
          if (!snap?.exists()) continue;
          if (snap.get("reconciliationStatus") !== "reconciled") continue;
          t.update(snap.ref, {
            reconciliationStatus: "pending",
            updatedAt: serverTimestamp(),
          });
          revertedFinancial += 1;
          revertedFinancialIds.push(fId);
        }

        return { undone, revertedFinancial, undoneMatchIds, revertedFinancialIds };
      });
    },

    async saveBatchSummaryAndAudit(
      batchControl: Control,
      auditTitle: string,
      auditDetails: Record<string, string>,
    ): Promise<void> {
      const wb = writeBatch(db);
      writeControl(wb, entityId, ownerId, batchControl);
      audit(wb, entityId, ownerId, auditTitle, auditDetails);
      await wb.commit();
    },
  };
}

/**
 * Executes chunked automatic bank reconciliation for pre-validated 1-to-1 pairs,
 * using 100-pair chunks, bounded parallel execution, minimal period validation reads,
 * and returning an exact cache patch payload for 0 post-run Firestore re-reads.
 */
export async function executeAutoReconciliation(
  store: AutoReconciliationStore,
  params: {
    bankId: string;
    bankName: string;
    ledgerAccountId: string;
    periodStart: string;
    periodEnd: string;
    pairs: readonly AutoReconcilePair[];
    pendingStatementsCount: number;
    pendingLedgerCount: number;
    allFinancial: readonly FinancialTransactionRecord[];
    allLines: readonly JournalEntryLineRecord[];
    closedUntil?: string | undefined;
    concurrency?: number | undefined;
    yieldBetweenChunks?: boolean | undefined;
    onProgress?: (progress: AutoReconcileProgress) => void;
  },
): Promise<AutoReconcileExecutionResult> {
  const {
    bankId,
    bankName,
    ledgerAccountId,
    periodStart,
    periodEnd,
    pairs,
    pendingStatementsCount,
    pendingLedgerCount,
    allFinancial,
    allLines,
    closedUntil: cachedClosedUntil,
    concurrency = AUTO_RECONCILE_CONCURRENCY,
    yieldBetweenChunks = true,
    onProgress,
  } = params;

  onProgress?.({
    phase: "validating",
    label: "Validando período aberto e pares exatos...",
    current: 0,
    total: pairs.length || 1,
  });

  if (pairs.length === 0) {
    throw new Error("Não há pares exatos 1 para 1 disponíveis para conciliar automaticamente.");
  }

  let closedUntil: string;
  if (cachedClosedUntil !== undefined) {
    closedUntil = cachedClosedUntil;
  } else if (store.loadClosedUntil) {
    closedUntil = await store.loadClosedUntil();
  } else {
    const allControls = await store.loadControls();
    closedUntil = allControls.find((c) => c.id === "period")?.date ?? "";
  }

  const shortBatch = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const batchId = `arec_${shortBatch}`;
  const findLinked = buildFinancialLookupIndex(ledgerAccountId, allFinancial, allLines);

  const seenStatementIds = new Set<string>();
  const seenLedgerIds = new Set<string>();
  const chunkItems: AutoReconcileChunkItem[] = [];
  for (let idx = 0; idx < pairs.length; idx++) {
    const pair = pairs[idx]!;
    if (seenStatementIds.has(pair.statement.id)) {
      throw new Error(
        `O item de extrato "${pair.statement.name}" apareceu duplicado no plano de conciliação automática.`,
      );
    }
    if (seenLedgerIds.has(pair.ledger.id)) {
      throw new Error(
        `A partida contábil "${pair.ledger.name}" apareceu duplicada no plano de conciliação automática.`,
      );
    }
    seenStatementIds.add(pair.statement.id);
    seenLedgerIds.add(pair.ledger.id);

    if (closedUntil && pair.date <= closedUntil) {
      throw new Error(
        `O par da data ${formatDate(pair.date)} está em período encerrado (até ${formatDate(closedUntil)}).`,
      );
    }
    const linked = findLinked([pair.statement.id], [pair.ledger.id]);
    for (const f of linked) {
      if (closedUntil && (f.txn_date <= closedUntil || f.competence_date <= closedUntil)) {
        throw new Error(
          `A movimentação financeira "${f.description}" possui data ou competência em período encerrado (até ${formatDate(closedUntil)}).`,
        );
      }
    }

    const matchId = `match_auto_${shortBatch}_${idx + 1}`;
    chunkItems.push({
      matchControl: {
        id: matchId,
        kind: "match",
        name: bankName.slice(0, 500),
        date: pair.date,
        amount: pair.valueCents,
        data: {
          bank: pair.statement.id,
          ledger: pair.ledger.id,
          account: bankId,
          mode: "auto",
          autoBatch: batchId,
        },
      },
      lockIds: [pair.statement.id, pair.ledger.id],
      linkedFinancialIds: linked.map((f) => f.id),
    });
  }

  const slices: AutoReconcileChunkItem[][] = [];
  for (let i = 0; i < chunkItems.length; i += AUTO_RECONCILE_CHUNK) {
    slices.push(chunkItems.slice(i, i + AUTO_RECONCILE_CHUNK));
  }

  let matchedCount = 0;
  let skippedAlreadyLockedCount = 0;
  let failedCount = 0;
  let processedPairs = 0;
  const nowIso = new Date().toISOString();
  const patchedControls: Control[] = [];
  const reconciledFinIds = new Set<string>();

  await runPool(slices, concurrency, async (slice) => {
    try {
      const out = await store.applyMatchChunk(slice);
      matchedCount += out.matched;
      skippedAlreadyLockedCount += out.skipped;
      const appliedSet = out.appliedMatchIds ? new Set(out.appliedMatchIds) : null;
      for (const item of slice) {
        if (appliedSet && !appliedSet.has(item.matchControl.id)) continue;
        patchedControls.push({ ...item.matchControl, updated: nowIso });
        for (const id of item.lockIds) {
          patchedControls.push({
            id: `lock_${id}`,
            kind: "lock",
            name: "Vínculo",
            date: item.matchControl.date,
            amount: 0,
            data: { match: item.matchControl.id },
            updated: nowIso,
          });
        }
        if (!out.updatedFinancialIds) {
          for (const fId of item.linkedFinancialIds) reconciledFinIds.add(fId);
        }
      }
      if (out.updatedFinancialIds) {
        for (const fId of out.updatedFinancialIds) reconciledFinIds.add(fId);
      }
    } catch {
      failedCount += slice.length;
    } finally {
      processedPairs += slice.length;
      onProgress?.({
        phase: "matching",
        label: `Conciliando pares automaticamente (${Math.min(processedPairs, chunkItems.length)} de ${chunkItems.length})...`,
        current: Math.min(processedPairs, chunkItems.length),
        total: chunkItems.length,
      });
      if (yieldBetweenChunks) {
        await yieldToUi();
      }
    }
  });

  if (matchedCount === 0 && failedCount > 0) {
    throw new Error(
      "Não foi possível gravar os blocos da conciliação automática. Tente novamente.",
    );
  }

  const totalMatchedCents = pairs.reduce((acc, p) => acc + p.valueCents, 0);
  const totalMatchedAbsCents = pairs.reduce((acc, p) => acc + Math.abs(p.valueCents), 0);

  if (matchedCount > 0) {
    onProgress?.({
      phase: "finalizing",
      label: "Registrando lote de conciliação automática e auditoria...",
      current: chunkItems.length,
      total: chunkItems.length,
    });
    const batchControl: Control = {
      id: batchId,
      kind: AUTO_RECONCILE_CONTROL_KIND,
      name: bankName.slice(0, 500),
      date: periodEnd,
      amount: totalMatchedCents,
      data: {
        bankId,
        bankName: bankName.slice(0, 120),
        periodStart,
        periodEnd,
        matchedCount: String(matchedCount),
        pendingStatementsCount: String(pendingStatementsCount),
        pendingLedgerCount: String(pendingLedgerCount),
        absAmountCents: String(totalMatchedAbsCents),
        undone: "",
      },
      updated: new Date().toISOString(),
    };
    await store.saveBatchSummaryAndAudit(batchControl, "Conciliação bancária automática", {
      lote: batchId,
      banco: bankName.slice(0, 120),
      periodo: `${periodStart} a ${periodEnd}`,
      casados: String(matchedCount),
      pendentes_extrato: String(pendingStatementsCount),
      pendentes_razao: String(pendingLedgerCount),
    });
    patchedControls.push(batchControl);
  }

  onProgress?.({
    phase: "finalizing",
    label: "Conciliação automática concluída.",
    current: chunkItems.length,
    total: chunkItems.length,
  });

  return {
    batchId,
    matchedCount,
    skippedAlreadyLockedCount,
    failedCount,
    totalMatchedCents,
    totalMatchedAbsCents,
    patch: {
      controls: patchedControls,
      financialStatusUpdates: [...reconciledFinIds].map((id) => ({
        id,
        reconciliation_status: "reconciled",
      })),
    },
  };
}

/**
 * Undoes an entire automatic bank reconciliation batch in chunks of up to 100 pairs,
 * restoring locks and linked financial transaction reconciliation statuses to `pending`.
 */
export async function executeAutoReconciliationBatchUndo(
  store: AutoReconciliationStore,
  params: {
    batchId: string;
    ledgerAccountId: string;
    allFinancial: readonly FinancialTransactionRecord[];
    allLines: readonly JournalEntryLineRecord[];
    cachedControls?: readonly Control[] | undefined;
    concurrency?: number | undefined;
    yieldBetweenChunks?: boolean | undefined;
    onProgress?: (progress: AutoReconcileProgress) => void;
  },
): Promise<AutoReconcileUndoResult> {
  const {
    batchId,
    ledgerAccountId,
    allFinancial,
    allLines,
    cachedControls,
    concurrency = AUTO_RECONCILE_CONCURRENCY,
    yieldBetweenChunks = true,
    onProgress,
  } = params;

  onProgress?.({
    phase: "validating",
    label: "Verificando vínculos do lote de conciliação automática...",
    current: 0,
    total: 1,
  });

  const allControls = cachedControls ? [...cachedControls] : await store.loadControls();
  const closedUntil = allControls.find((c) => c.id === "period")?.date ?? "";
  const batchControl = allControls.find(
    (c) => c.id === batchId && c.kind === AUTO_RECONCILE_CONTROL_KIND,
  );

  const activeMatches = allControls.filter(
    (c) => c.kind === "match" && !c.data["undone"] && c.data["autoBatch"] === batchId,
  );
  const findLinked = buildFinancialLookupIndex(ledgerAccountId, allFinancial, allLines);

  const chunkItems: AutoReconcileChunkItem[] = [];
  for (const m of activeMatches) {
    if (closedUntil && m.date <= closedUntil) {
      throw new Error(
        `Não é possível desfazer o lote: a conciliação de ${formatDate(m.date)} pertence a período encerrado (até ${formatDate(closedUntil)}).`,
      );
    }
    const bankIds = (m.data["bank"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ledgerIds = (m.data["ledger"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const linked = findLinked(bankIds, ledgerIds);
    for (const f of linked) {
      if (closedUntil && (f.txn_date <= closedUntil || f.competence_date <= closedUntil)) {
        throw new Error(
          `Não é possível desfazer o lote: a movimentação "${f.description}" está em período encerrado (até ${formatDate(closedUntil)}).`,
        );
      }
    }

    chunkItems.push({
      matchControl: m,
      lockIds: [...bankIds, ...ledgerIds],
      linkedFinancialIds: linked.map((f) => f.id),
    });
  }

  const slices: AutoReconcileChunkItem[][] = [];
  for (let i = 0; i < chunkItems.length; i += AUTO_RECONCILE_CHUNK) {
    slices.push(chunkItems.slice(i, i + AUTO_RECONCILE_CHUNK));
  }

  let undoneMatchCount = 0;
  let revertedFinancialCount = 0;
  let processed = 0;
  const nowIso = new Date().toISOString();
  const patchedControls: Control[] = [];
  const revertedFinIds = new Set<string>();

  await runPool(slices, concurrency, async (slice) => {
    const out = await store.undoMatchChunk(slice);
    undoneMatchCount += out.undone;
    revertedFinancialCount += out.revertedFinancial;
    const undoneSet = out.undoneMatchIds ? new Set(out.undoneMatchIds) : null;
    for (const item of slice) {
      if (undoneSet && !undoneSet.has(item.matchControl.id)) continue;
      patchedControls.push({
        ...item.matchControl,
        data: { ...item.matchControl.data, undone: "1" },
        updated: nowIso,
      });
      for (const id of item.lockIds) {
        patchedControls.push({
          id: `lock_${id}`,
          kind: "lock",
          name: "Vínculo",
          date: item.matchControl.date,
          amount: 0,
          data: { match: "" },
          updated: nowIso,
        });
      }
      if (!out.revertedFinancialIds) {
        for (const fId of item.linkedFinancialIds) revertedFinIds.add(fId);
      }
    }
    if (out.revertedFinancialIds) {
      for (const fId of out.revertedFinancialIds) revertedFinIds.add(fId);
    }
    processed += slice.length;
    onProgress?.({
      phase: "undoing",
      label: `Desfazendo conciliação automática (${Math.min(processed, chunkItems.length)} de ${chunkItems.length})...`,
      current: Math.min(processed, chunkItems.length),
      total: chunkItems.length,
    });
    if (yieldBetweenChunks) {
      await yieldToUi();
    }
  });

  onProgress?.({
    phase: "finalizing",
    label: "Atualizando status do lote e auditoria...",
    current: chunkItems.length,
    total: chunkItems.length,
  });

  if (batchControl) {
    const updatedBatch: Control = {
      ...batchControl,
      data: {
        ...batchControl.data,
        undone: "1",
        undoneAt: new Date().toISOString(),
      },
      updated: new Date().toISOString(),
    };
    await store.saveBatchSummaryAndAudit(
      updatedBatch,
      "Desfazimento de conciliação bancária automática",
      {
        lote: batchId,
        banco: batchControl.data["bankName"] || batchControl.name,
        desfeitos: String(undoneMatchCount),
      },
    );
    patchedControls.push(updatedBatch);
  }

  return {
    batchId,
    undoneMatchCount,
    revertedFinancialCount,
    patch: {
      controls: patchedControls,
      financialStatusUpdates: [...revertedFinIds].map((id) => ({
        id,
        reconciliation_status: "pending",
      })),
    },
  };
}

export async function runAutoReconciliation(params: {
  entityId: string;
  ownerId: string;
  bankId: string;
  bankName: string;
  ledgerAccountId: string;
  periodStart: string;
  periodEnd: string;
  pairs: readonly AutoReconcilePair[];
  pendingStatementsCount: number;
  pendingLedgerCount: number;
  allFinancial: readonly FinancialTransactionRecord[];
  allLines: readonly JournalEntryLineRecord[];
  closedUntil?: string | undefined;
  onProgress?: (progress: AutoReconcileProgress) => void;
}): Promise<AutoReconcileExecutionResult> {
  assertOnlineForWrite("executar conciliação automática");
  const store = createFirestoreAutoReconciliationStore(params.entityId, params.ownerId);
  const result = await executeAutoReconciliation(store, {
    bankId: params.bankId,
    bankName: params.bankName,
    ledgerAccountId: params.ledgerAccountId,
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    pairs: params.pairs,
    pendingStatementsCount: params.pendingStatementsCount,
    pendingLedgerCount: params.pendingLedgerCount,
    allFinancial: params.allFinancial,
    allLines: params.allLines,
    ...(params.closedUntil !== undefined ? { closedUntil: params.closedUntil } : {}),
    ...(params.onProgress ? { onProgress: params.onProgress } : {}),
  });

  if (result.patch.controls.length > 0 || result.patch.financialStatusUpdates.length > 0) {
    const nowIso = new Date().toISOString();
    const reconciledIds = result.patch.financialStatusUpdates
      .filter((u) => u.reconciliation_status === "reconciled")
      .map((u) => u.id);
    await applyLocalMirrorMutation({
      uid: params.ownerId,
      entityId: params.entityId,
      ...(result.patch.controls.length > 0
        ? { upserts: [{ collection: "controls", records: result.patch.controls }] }
        : {}),
      ...(reconciledIds.length > 0
        ? {
            patches: [
              {
                collection: "financial_transactions",
                ids: reconciledIds,
                patch: { reconciliation_status: "reconciled", updated_at: nowIso },
              },
            ],
          }
        : {}),
    });
  }

  return result;
}

export async function runAutoReconciliationBatchUndo(params: {
  entityId: string;
  ownerId: string;
  batchId: string;
  ledgerAccountId: string;
  allFinancial: readonly FinancialTransactionRecord[];
  allLines: readonly JournalEntryLineRecord[];
  cachedControls?: readonly Control[] | undefined;
  onProgress?: (progress: AutoReconcileProgress) => void;
}): Promise<AutoReconcileUndoResult> {
  assertOnlineForWrite("desfazer conciliação automática");
  const store = createFirestoreAutoReconciliationStore(params.entityId, params.ownerId);
  const result = await executeAutoReconciliationBatchUndo(store, {
    batchId: params.batchId,
    ledgerAccountId: params.ledgerAccountId,
    allFinancial: params.allFinancial,
    allLines: params.allLines,
    ...(params.cachedControls ? { cachedControls: params.cachedControls } : {}),
    ...(params.onProgress ? { onProgress: params.onProgress } : {}),
  });

  if (result.patch.controls.length > 0 || result.patch.financialStatusUpdates.length > 0) {
    const nowIso = new Date().toISOString();
    const pendingIds = result.patch.financialStatusUpdates
      .filter((u) => u.reconciliation_status === "pending")
      .map((u) => u.id);
    await applyLocalMirrorMutation({
      uid: params.ownerId,
      entityId: params.entityId,
      ...(result.patch.controls.length > 0
        ? { upserts: [{ collection: "controls", records: result.patch.controls }] }
        : {}),
      ...(pendingIds.length > 0
        ? {
            patches: [
              {
                collection: "financial_transactions",
                ids: pendingIds,
                patch: { reconciliation_status: "pending", updated_at: nowIso },
              },
            ],
          }
        : {}),
    });
  }

  return result;
}
