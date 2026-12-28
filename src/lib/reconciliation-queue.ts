import type { BankAccountLike, CategoryLike, ChartAccountLike } from "@/lib/accounting";
import type { ReconciliationStatementRow, RulePreviewItem } from "@/lib/reconciliation-classify";

const QUEUE_STORAGE_PREFIX = "prisma:recon-queue:v1";

export interface ReconciliationQueueScope {
  uid: string;
  entityId: string;
  bankId: string;
  start: string;
  end: string;
}

export interface PendingApplyItem {
  bankTxnId: string;
  txnDate: string;
  description: string;
  amountCents: number;
  categoryId: string;
  categoryName: string;
  ledgerAccountLabel: string | null;
  contactId: string | null;
  reference: string | null;
  competenceDate: string;
  notes: string | null;
  source: "manual" | "rule";
  ruleId: string | null;
  ruleName: string | null;
  queuedAt: number;
  lastError: string | null;
}

interface StoredQueueEnvelope {
  v: 1;
  updatedAt: number;
  items: PendingApplyItem[];
}

function canUseStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

export function buildReconciliationQueueKey(scope: ReconciliationQueueScope): string {
  return `${QUEUE_STORAGE_PREFIX}:${scope.uid}:${scope.entityId}:${scope.bankId}:${scope.start}:${scope.end}`;
}

export function readReconciliationQueue(scope: ReconciliationQueueScope): PendingApplyItem[] {
  if (!scope.uid || !scope.entityId || !scope.bankId || !scope.start || !scope.end) return [];
  if (!canUseStorage()) return [];
  try {
    const raw = window.localStorage.getItem(buildReconciliationQueueKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<StoredQueueEnvelope>;
    if (parsed.v !== 1 || !Array.isArray(parsed.items)) return [];
    return parsed.items.filter(
      (item): item is PendingApplyItem =>
        Boolean(item) &&
        typeof item.bankTxnId === "string" &&
        typeof item.categoryId === "string" &&
        item.bankTxnId.length > 0 &&
        item.categoryId.length > 0,
    );
  } catch {
    return [];
  }
}

export function writeReconciliationQueue(
  scope: ReconciliationQueueScope,
  items: readonly PendingApplyItem[],
): void {
  if (!scope.uid || !scope.entityId || !scope.bankId || !scope.start || !scope.end) return;
  if (!canUseStorage()) return;
  const key = buildReconciliationQueueKey(scope);
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    const envelope: StoredQueueEnvelope = {
      v: 1,
      updatedAt: Date.now(),
      items: [...items],
    };
    window.localStorage.setItem(key, JSON.stringify(envelope));
  } catch {
    // Ignore storage quota or private-mode errors silently
  }
}

/**
 * Counts how many queued items exist in localStorage for a given bank & period (useful for Step 1 bank cards).
 */
export function countSavedQueueItems(scope: ReconciliationQueueScope): number {
  return readReconciliationQueue(scope).length;
}

/**
 * Merges incoming items into the local queue by `bankTxnId` (replacing older staged choice for the same row).
 */
export function upsertQueueItems(
  current: readonly PendingApplyItem[],
  incoming: readonly PendingApplyItem[],
): PendingApplyItem[] {
  if (incoming.length === 0) return [...current];
  const incomingById = new Map(incoming.map((item) => [item.bankTxnId, item]));
  const next: PendingApplyItem[] = [];
  const seen = new Set<string>();
  for (const item of current) {
    const replacement = incomingById.get(item.bankTxnId);
    if (replacement) {
      seen.add(item.bankTxnId);
      next.push(replacement);
    } else {
      next.push(item);
    }
  }
  for (const item of incoming) {
    if (!seen.has(item.bankTxnId)) {
      next.push(item);
    }
  }
  return next;
}

export function removeQueueItem(
  current: readonly PendingApplyItem[],
  bankTxnId: string,
): PendingApplyItem[] {
  return current.filter((item) => item.bankTxnId !== bankTxnId);
}

/**
 * Removes queued items that are no longer pending in the loaded statement rows
 * (e.g. already reconciled or ignored in another session), keeping order intact.
 */
export function pruneQueueAgainstRows(
  current: readonly PendingApplyItem[],
  rows: readonly ReconciliationStatementRow[],
): PendingApplyItem[] {
  if (current.length === 0 || rows.length === 0) return [...current];
  const pendingIds = new Set<string>();
  for (const r of rows) {
    if (r.isPending) pendingIds.add(r.bankTxn.id);
  }
  const filtered = current.filter((item) => pendingIds.has(item.bankTxnId));
  return filtered.length === current.length ? [...current] : filtered;
}

export function formatLedgerAccountLabel(
  account: Pick<ChartAccountLike, "code" | "description"> | undefined,
): string | null {
  if (!account) return null;
  return `${account.code} · ${account.description}`;
}

/**
 * Creates a `PendingApplyItem` from a manual category selection on a pending statement row.
 */
export function buildManualQueueItem(params: {
  row: ReconciliationStatementRow;
  category: CategoryLike;
  account: ChartAccountLike | undefined;
}): PendingApplyItem {
  const { row, category, account } = params;
  return {
    bankTxnId: row.bankTxn.id,
    txnDate: row.bankTxn.txn_date,
    description: row.description,
    amountCents: row.amountCents,
    categoryId: category.id,
    categoryName: category.name,
    ledgerAccountLabel: formatLedgerAccountLabel(account),
    contactId: row.contactId,
    reference: row.reference,
    competenceDate: row.competenceDate,
    notes: row.notes,
    source: "manual",
    ruleId: null,
    ruleName: null,
    queuedAt: Date.now(),
    lastError: null,
  };
}

/**
 * Creates a `PendingApplyItem` from an eligible `RulePreviewItem`.
 */
export function buildRuleQueueItem(item: RulePreviewItem): PendingApplyItem | null {
  if (!item.eligible || !item.categoryId) return null;
  return {
    bankTxnId: item.row.bankTxn.id,
    txnDate: item.row.bankTxn.txn_date,
    description: item.row.description,
    amountCents: item.row.amountCents,
    categoryId: item.categoryId,
    categoryName: item.categoryName ?? "Categoria",
    ledgerAccountLabel: item.ledgerAccountLabel,
    contactId: item.contactId,
    reference: item.reference,
    competenceDate: item.row.competenceDate,
    notes: item.row.notes,
    source: "rule",
    ruleId: item.rule.id,
    ruleName: item.rule.name,
    queuedAt: Date.now(),
    lastError: null,
  };
}

/**
 * Converts local queue items into `RulePreviewItem[]` so the unified parallel Firestore
 * batch engine (`applyRulePreviewAndReconcile`) can commit both manual and rule-based
 * classifications together in atomic batches.
 */
export function buildBatchItemsFromQueue(params: {
  queue: readonly PendingApplyItem[];
  rowsById: ReadonlyMap<string, ReconciliationStatementRow>;
  categoriesById: ReadonlyMap<string, CategoryLike>;
  accountsById: ReadonlyMap<string, ChartAccountLike>;
  bankAccount: BankAccountLike;
}): {
  readyItems: RulePreviewItem[];
  immediateFailures: Array<{ bankTxnId: string; description: string; error: string }>;
} {
  const { queue, rowsById, categoriesById, accountsById, bankAccount } = params;
  const readyItems: RulePreviewItem[] = [];
  const immediateFailures: Array<{ bankTxnId: string; description: string; error: string }> = [];

  for (const qItem of queue) {
    const row = rowsById.get(qItem.bankTxnId);
    if (!row) {
      immediateFailures.push({
        bankTxnId: qItem.bankTxnId,
        description: qItem.description,
        error: "Movimento não encontrado no período atual.",
      });
      continue;
    }
    if (!row.isPending) {
      immediateFailures.push({
        bankTxnId: qItem.bankTxnId,
        description: qItem.description,
        error: "Movimento já foi classificado, conciliado ou ignorado.",
      });
      continue;
    }
    if (row.closedReason) {
      immediateFailures.push({
        bankTxnId: qItem.bankTxnId,
        description: qItem.description,
        error: row.closedReason,
      });
      continue;
    }
    const category = categoriesById.get(qItem.categoryId);
    if (!category) {
      immediateFailures.push({
        bankTxnId: qItem.bankTxnId,
        description: qItem.description,
        error: `Categoria "${qItem.categoryName}" não encontrada no cadastro.`,
      });
      continue;
    }
    const account = accountsById.get(category.ledger_account_id);
    if (!account || account.account_type !== "analytic" || !account.is_active) {
      immediateFailures.push({
        bankTxnId: qItem.bankTxnId,
        description: qItem.description,
        error: `A categoria "${category.name}" não está vinculada a uma conta contábil analítica ativa.`,
      });
      continue;
    }
    if (account.id === bankAccount.ledger_account_id) {
      immediateFailures.push({
        bankTxnId: qItem.bankTxnId,
        description: qItem.description,
        error: "A conta contábil da categoria não pode ser igual à conta bancária.",
      });
      continue;
    }

    const nowIso = new Date().toISOString();
    const syntheticRule = {
      id: qItem.ruleId ?? "__manual_queue__",
      entity_id: row.bankTxn.entity_id,
      name: qItem.ruleName ?? "Classificação manual",
      priority: 1,
      is_active: true,
      match_type: "contains" as const,
      pattern: null,
      institution_name: null,
      bank_account_id: bankAccount.id,
      direction: null,
      min_amount: null,
      max_amount: null,
      set_contact_id: qItem.contactId,
      set_category_id: category.id,
      set_reference: qItem.reference,
      created_at: nowIso,
      updated_at: nowIso,
    };

    readyItems.push({
      row,
      rule: syntheticRule,
      categoryId: category.id,
      categoryName: category.name,
      ledgerAccountLabel: formatLedgerAccountLabel(account),
      contactId: qItem.contactId,
      reference: qItem.reference,
      eligible: true,
      blockedReason: null,
    });
  }

  return { readyItems, immediateFailures };
}
