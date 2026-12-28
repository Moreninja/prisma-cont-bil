import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as TanStackRouter from "@tanstack/react-router";
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  History,
  Landmark,
  Layers,
  Plus,
  SlidersHorizontal,
  Trash2,
  Undo2,
  Wand2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type { Control } from "@/integrations/firebase/controls";
import {
  extractAutoReconcileBatches,
  runAutoReconciliation,
  runAutoReconciliationBatchUndo,
  type AutoReconcileBatchRecord,
  type AutoReconcileProgress,
} from "@/integrations/firebase/auto-reconciliation";
import { runManualReconciliation } from "@/integrations/firebase/manual-reconciliation";
import {
  applyRulePreviewAndReconcile,
  bulkUnreconcileStatements,
  classifyPostAndReconcileStatement,
  ignoreBankStatement,
  postExistingClassifiedAndReconcile,
  reopenBankStatement,
  undoStatementClassification,
  updateStatementDetails,
  type BatchClassifyProgress,
  type BulkUnreconcileProgress,
} from "@/integrations/firebase/reconciliation-classify";
import {
  evaluateAutoReconciliation,
  filterEligibleLedgerLinesForReconciliation,
  type AutoReconcileCandidate,
  type AutoReconciliationPlan,
} from "@/lib/auto-reconciliation";
import {
  buildRuleApplicationPreview,
  buildUnifiedStatementRows,
  evaluateBulkUnreconcile,
  evaluateUndoClassification,
  filterStatementRows,
  resolveReconciledCounterpart,
  type BulkUnreconcileMode,
  type ReconciliationStatementFilter,
  type ReconciliationStatementRow,
} from "@/lib/reconciliation-classify";
import type { FinancialSplitLike } from "@/lib/accounting";
import { cents } from "@/lib/posting";
import { combination, ledger as buildLedger, sum } from "@/lib/books";
import { getBankLedgerDisplayName, getBankSecondaryMeta } from "@/lib/bank-display";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { formatDate, normalizeText } from "@/lib/format";
import {
  patchAutoReconcileResultInCache,
  patchRuleBatchResultInCache,
} from "@/lib/query-cache-patch";
import { useBankTransactionsScoped } from "@/hooks/use-extratos";
import {
  useFinancialSplitsByTxnIds,
  useFinancialTransactionsScoped,
  useJournalEntriesByIds,
  useJournalEntriesInRange,
  useJournalEntryLinesByAccount,
  useJournalEntryLinesByEntryIds,
} from "@/hooks/use-financeiro";
import { DEFAULT_PAGE_SIZE } from "@/integrations/firebase/query-utils";
import type {
  ClassificationRuleRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { CategoryRecord } from "@/integrations/firebase/db";
import {
  buildBatchItemsFromQueue,
  buildManualQueueItem,
  buildRuleQueueItem,
  countSavedQueueItems,
  pruneQueueAgainstRows,
  readReconciliationQueue,
  removeQueueItem,
  upsertQueueItems,
  writeReconciliationQueue,
  type PendingApplyItem,
} from "@/lib/reconciliation-queue";
import { PeriodFilterBar } from "@/components/period-filter-bar";
import { CategoryPicker } from "@/components/category-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ConfirmDialog, PromptDialog } from "./confirm-dialog";
import {
  buildRuleSeedFromRow,
  ReconciliationRulesDialog,
  RulePreviewDialog,
  type RuleEditorSeed,
} from "./reconciliation-rules-dialog";
import {
  BulkUnreconcileDialog,
  EditStatementDetailsDialog,
  ManualTransactionDialog,
  QuickCategoryDialog,
  SplitStatementDialog,
} from "./reconciliation-dialogs";
import { Grid, money, record, type Props } from "./shared";
import { OnDemandAccountJournal } from "./reports";
import { InternalReconciliationPanel } from "./internal-reconciliation-panel";
import { GeneralLedgerReconciliation } from "./general-ledger-reconciliation";

export function Review({ x }: Props) {
  const [account, setAccount] = useState("");
  const isGeneralReconciliation = x.page === "patrimonial";
  const [reviewTab, setReviewTab] = useState<"ledger" | "internal" | "balances">(() =>
    x.page === "patrimonial" ? "ledger" : "balances",
  );
  const [internalAccountId, setInternalAccountId] = useState("");

  const rows = x.trial.filter(
    (r) =>
      r.account.account_type === "analytic" &&
      (x.byId.get("checks")?.data[r.account.id] ||
        (r.account.nature === 4 ? "Resultado" : r.account.nature <= 3 ? "Patrimonial" : "")) ===
        (x.page === "resultado" ? "Resultado" : "Patrimonial"),
  );
  const allAnalyticTrialRows = x.trial.filter((r) => r.account.account_type === "analytic");
  const selected = rows.find((r) => r.account.id === account);
  const key = (id: string) => "rev_" + id + "_" + x.end.slice(0, 7);

  return (
    <>
      {isGeneralReconciliation && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/70 pb-3">
          <button
            type="button"
            onClick={() => setReviewTab("ledger")}
            className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition-colors ${
              reviewTab === "ledger"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-card text-foreground hover:bg-muted"
            }`}
          >
            Razão por conta
          </button>
          <button
            type="button"
            onClick={() => setReviewTab("internal")}
            className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition-colors ${
              reviewTab === "internal"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-card text-foreground hover:bg-muted"
            }`}
          >
            Conciliação interna (Débito × Crédito)
          </button>
          <button
            type="button"
            onClick={() => setReviewTab("balances")}
            className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition-colors ${
              reviewTab === "balances"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-card text-foreground hover:bg-muted"
            }`}
          >
            Conferência de saldos
          </button>
        </div>
      )}

      {isGeneralReconciliation && reviewTab === "ledger" ? (
        <GeneralLedgerReconciliation
          x={x}
          onOpenInternalReconciliation={(accountId) => {
            setInternalAccountId(accountId);
            setReviewTab("internal");
          }}
          onOpenBalanceCheck={(accountId) => {
            setAccount(accountId);
            setReviewTab("balances");
          }}
        />
      ) : isGeneralReconciliation && reviewTab === "internal" ? (
        <InternalReconciliationPanel
          x={x}
          accountRows={allAnalyticTrialRows}
          selectedAccountId={internalAccountId}
          onSelectAccountId={setInternalAccountId}
        />
      ) : (
        <>
          <p>Confira a composição de cada saldo e registre o valor documentado no fechamento.</p>
          <Grid
            headers={[
              "Conta",
              "Descrição",
              "Débito",
              "Crédito",
              "Contábil",
              "Documento",
              "Diferença",
              "Observação",
            ]}
            rows={rows.map((r) => {
              const check = x.byId.get(key(r.account.id));
              const v = x.page === "resultado" ? r.debit - r.credit : r.balance;
              return [
                r.account.code,
                r.account.description,
                r.debit,
                r.credit,
                v,
                check?.amount ?? null,
                check ? v - check.amount : "Pendente",
                check?.name ?? "",
              ];
            })}
            action={(i) => (
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" onClick={() => setAccount(rows[i]!.account.id)}>
                  Conferir
                </button>
                {isGeneralReconciliation && (
                  <button
                    type="button"
                    onClick={() => {
                      setInternalAccountId(rows[i]!.account.id);
                      setReviewTab("internal");
                    }}
                  >
                    Conciliar D×C
                  </button>
                )}
              </div>
            )}
          />
          {selected && (
            <section>
              <h2>{selected.account.description}</h2>
              <OnDemandAccountJournal x={x} selected={selected} />
              <form
                key={account}
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void x.run(() =>
                    x.save(
                      [
                        record(
                          "review",
                          String(f.get("note")),
                          x.end,
                          cents(Number(f.get("value"))),
                          {},
                          key(account),
                        ),
                      ],
                      "Conferência",
                    ),
                  );
                }}
              >
                <label>
                  Documento (+ D / − C)
                  <input
                    required
                    type="number"
                    step=".01"
                    name="value"
                    defaultValue={(x.byId.get(key(account))?.amount ?? 0) / 100}
                  />
                </label>
                <label>
                  Composição e pendências
                  <input name="note" required defaultValue={x.byId.get(key(account))?.name} />
                </label>
                <button>Registrar</button>
              </form>
            </section>
          )}
        </>
      )}
    </>
  );
}

type Item = { id: string; date: string; value: number; name: string; entryId?: string };

interface AutoReconcileReport {
  bankId: string;
  bankName: string;
  periodStart: string;
  periodEnd: string;
  batchId: string;
  matchedCount: number;
  skippedCount: number;
  totalMatchedCents: number;
  totalMatchedAbsCents: number;
  planSnapshot: AutoReconciliationPlan;
}

function matchOriginLabel(mode: string | undefined): string {
  if (mode === "classify") return "Classificação";
  if (mode === "transfer") return "Transferência";
  if (mode === "auto") return "Automática";
  return "Manual";
}

interface RouterBlockerState {
  status: string;
  proceed?: (() => void) | undefined;
  reset?: (() => void) | undefined;
}

type OptionalUseBlockerFn = (opts: {
  shouldBlockFn: () => boolean;
  withResolver: boolean;
  enableBeforeUnload: boolean;
}) => RouterBlockerState;

const optionalUseBlocker: OptionalUseBlockerFn | undefined = (() => {
  try {
    const candidate = (TanStackRouter as unknown as Record<string, unknown>)["useBlocker"];
    return typeof candidate === "function" ? (candidate as OptionalUseBlockerFn) : undefined;
  } catch {
    return undefined;
  }
})();

/**
 * Safely attaches TanStack Router's useBlocker when running inside a real RouterProvider,
 * while remaining a no-op in isolated unit tests that mock only `<Link />`.
 */
function RouteLeaveGuard({
  active,
  queueCount,
  busy,
}: {
  active: boolean;
  queueCount: number;
  busy: boolean;
}) {
  if (typeof optionalUseBlocker !== "function") return null;
  return <ActiveRouteLeaveGuard active={active} queueCount={queueCount} busy={busy} />;
}

function ActiveRouteLeaveGuard({
  active,
  queueCount,
  busy,
}: {
  active: boolean;
  queueCount: number;
  busy: boolean;
}) {
  const blocker = optionalUseBlocker!({
    shouldBlockFn: () => active,
    withResolver: true,
    enableBeforeUnload: false,
  });

  if (blocker.status !== "blocked") return null;
  return (
    <ConfirmDialog
      open={true}
      title="Sair com itens pendentes de aplicação?"
      description={`Há ${queueCount} item(ns) na fila "Pendentes de aplicação" que ainda não foram gravados no banco. Se sair agora, a fila ficará salva localmente para esta conta e período até você retornar.`}
      confirmLabel="Sair (manter fila salva)"
      cancelLabel="Continuar na conciliação"
      busy={busy}
      onCancel={() => blocker.reset?.()}
      onConfirm={() => blocker.proceed?.()}
    />
  );
}

export function Reconciliation({ x, title = "Conciliação bancária" }: Props & { title?: string }) {
  const queryClient = useQueryClient();
  const [bankId, select] = useState("");
  const [days, tolerance] = useState(3);
  const [a, left] = useState<string[]>([]);
  const [b, right] = useState<string[]>([]);

  // Statement filters & rule application progress state
  const [stmtFilter, setStmtFilter] = useState<ReconciliationStatementFilter>("pending");
  const [stmtSearch, setStmtSearch] = useState("");
  const [stmtDirection, setStmtDirection] = useState<"all" | "in" | "out">("all");
  const [ledgerSearch, setLedgerSearch] = useState("");
  const [batchProgress, setBatchProgress] = useState<BatchClassifyProgress | null>(null);

  // Auto-reconcile state
  const [autoProgress, setAutoProgress] = useState<AutoReconcileProgress | null>(null);
  const [autoReport, setAutoReport] = useState<AutoReconcileReport | null>(null);
  const [undoTargetBatch, setUndoTargetBatch] = useState<AutoReconcileBatchRecord | null>(null);

  // History modal state
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<"matches" | "batches">("matches");

  // Dialogs state
  const [rulesDialogOpen, setRulesDialogOpen] = useState(false);
  const [ruleEditorSeed, setRuleEditorSeed] = useState<RuleEditorSeed | null>(null);
  const [rulePreviewRequest, setRulePreviewRequest] = useState<{
    singleRuleId: string | null;
    targetIds: string[] | null;
  } | null>(null);
  const [quickCatCallback, setQuickCatCallback] = useState<((id: string) => void) | null>(null);
  const [splitTarget, setSplitTarget] = useState<ReconciliationStatementRow | null>(null);
  const [detailsTarget, setDetailsTarget] = useState<ReconciliationStatementRow | null>(null);
  const [ignoreTarget, setIgnoreTarget] = useState<ReconciliationStatementRow | null>(null);
  const [undoClassifyTarget, setUndoClassifyTarget] = useState<ReconciliationStatementRow | null>(
    null,
  );
  const [manualOpen, setManualOpen] = useState(false);
  const [bulkUnreconcileOpen, setBulkUnreconcileOpen] = useState(false);
  const [bulkUnreconcileProgress, setBulkUnreconcileProgress] =
    useState<BulkUnreconcileProgress | null>(null);
  const [stmtLimit, setStmtLimit] = useState(DEFAULT_PAGE_SIZE);
  const [ledgerLimit, setLedgerLimit] = useState(DEFAULT_PAGE_SIZE);

  // Local pending-apply queue state (persisted per user + entity + bank + period)
  const [pendingQueue, setPendingQueue] = useState<PendingApplyItem[]>([]);
  const [queueExpanded, setQueueExpanded] = useState(true);
  const [confirmLeaveBankOpen, setConfirmLeaveBankOpen] = useState(false);
  const hydratedQueueKeyRef = useRef<string>("");

  const bank = x.banks.find((bItem) => bItem.id === bankId);
  const queueScope = useMemo(
    () => ({ uid: x.u, entityId: x.e, bankId, start: x.start, end: x.end }),
    [x.u, x.e, bankId, x.start, x.end],
  );
  const queueScopeKey = bankId ? `${x.u}:${x.e}:${bankId}:${x.start}:${x.end}` : "";

  useEffect(() => {
    if (!queueScopeKey) {
      hydratedQueueKeyRef.current = "";
      setPendingQueue([]);
      return;
    }
    const stored = readReconciliationQueue(queueScope);
    hydratedQueueKeyRef.current = queueScopeKey;
    setPendingQueue(stored);
  }, [queueScopeKey, queueScope]);

  useEffect(() => {
    if (!queueScopeKey || hydratedQueueKeyRef.current !== queueScopeKey) return;
    writeReconciliationQueue(queueScope, pendingQueue);
  }, [queueScopeKey, queueScope, pendingQueue]);

  useEffect(() => {
    if (pendingQueue.length === 0 || typeof window === "undefined") return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [pendingQueue.length]);
  const bankDisplayName = getBankLedgerDisplayName(bank, x.accountById);
  const bankSecondaryMeta = getBankSecondaryMeta(bank, x.accountById);
  const closedUntil = x.byId.get("period")?.date ?? "";
  const matches = useMemo(
    () => x.items.filter((r) => r.kind === "match" && !r.data["undone"]),
    [x.items],
  );
  const used = useMemo(
    () =>
      new Set(
        matches.flatMap((m) => [...m.data["bank"]!.split(","), ...m.data["ledger"]!.split(",")]),
      ),
    [matches],
  );
  const categoriesById = useMemo(() => new Map(x.categories.map((c) => [c.id, c])), [x.categories]);
  const activeCategories = useMemo(
    () =>
      x.categories
        .filter((c) => c.is_active)
        .sort((c1, c2) => c1.name.localeCompare(c2.name, "pt-BR")),
    [x.categories],
  );

  // Scoped Firestore queries: period-only bank txns + bank+period financial/splits/ledger
  const periodBankTxnsScope = useMemo(
    () => ({ startDate: x.start, endDate: x.end }),
    [x.start, x.end],
  );
  const periodBankTxnsQuery = useBankTransactionsScoped(x.e, periodBankTxnsScope);
  const scopedBankTxns = useMemo(() => periodBankTxnsQuery.data ?? [], [periodBankTxnsQuery.data]);

  const bankFinScope = useMemo(
    () => ({ bankAccountId: bankId || undefined, startDate: x.start, endDate: x.end }),
    [bankId, x.start, x.end],
  );
  const bankFinQuery = useFinancialTransactionsScoped(x.e, bankFinScope, {
    enabled: Boolean(bankId),
  });
  const scopedFinancial = useMemo(() => bankFinQuery.data ?? [], [bankFinQuery.data]);

  const splitTxnIds = useMemo(
    () => scopedFinancial.filter((f) => f.has_splits).map((f) => f.id),
    [scopedFinancial],
  );
  const scopedSplitsQuery = useFinancialSplitsByTxnIds(x.e, splitTxnIds, {
    enabled: Boolean(bankId) && splitTxnIds.length > 0,
  });
  const scopedSplits = useMemo(() => scopedSplitsQuery.data ?? [], [scopedSplitsQuery.data]);

  const periodEntriesQuery = useJournalEntriesInRange(x.e, periodBankTxnsScope, {
    enabled: Boolean(bankId),
  });
  const scopedEntries = useMemo(() => periodEntriesQuery.data ?? [], [periodEntriesQuery.data]);

  const bankLinesQuery = useJournalEntryLinesByAccount(x.e, bank?.ledger_account_id ?? "", {
    enabled: Boolean(bank?.ledger_account_id),
  });
  const scopedLines = useMemo(() => bankLinesQuery.data ?? [], [bankLinesQuery.data]);

  const bankLinesById = useMemo(
    () => new Map(scopedLines.map((line) => [line.id, line])),
    [scopedLines],
  );

  const scopedPeriodRows = useMemo(() => {
    const built = buildLedger(scopedEntries, scopedLines);
    return built.rows.filter((r) => x.within(r.date));
  }, [scopedEntries, scopedLines, x]);

  const bankScopedMatches = useMemo(
    () => matches.filter((m) => m.data["account"] === bankId),
    [matches, bankId],
  );

  // Entry IDs needed for counterpart display (matched items) + self-account eligibility guard
  const relevantEntryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of scopedPeriodRows) {
      ids.add(r.entry_id);
    }
    for (const f of scopedFinancial) {
      if (f.journal_entry_id) ids.add(f.journal_entry_id);
    }
    for (const m of bankScopedMatches) {
      for (const lid of (m.data["ledger"] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        const line = bankLinesById.get(lid);
        if (line?.entry_id) ids.add(line.entry_id);
      }
    }
    return [...ids];
  }, [scopedPeriodRows, scopedFinancial, bankScopedMatches, bankLinesById]);

  const counterpartLinesQuery = useJournalEntryLinesByEntryIds(x.e, relevantEntryIds, {
    enabled: Boolean(bankId) && relevantEntryIds.length > 0,
  });

  const scopedEntryIdSet = useMemo(
    () => new Set(scopedEntries.map((entry) => entry.id)),
    [scopedEntries],
  );

  // If a manual reconciliation matched an entry slightly outside [x.start, x.end], fetch its header too
  const extraMatchedEntryIds = useMemo(
    () => relevantEntryIds.filter((id) => !scopedEntryIdSet.has(id)),
    [relevantEntryIds, scopedEntryIdSet],
  );

  const extraMatchedEntriesQuery = useJournalEntriesByIds(x.e, extraMatchedEntryIds, {
    enabled: Boolean(bankId) && extraMatchedEntryIds.length > 0,
  });

  const allEntriesById = useMemo(() => {
    const map = new Map<string, JournalEntryRecord>();
    for (const entry of scopedEntries) map.set(entry.id, entry);
    for (const entry of extraMatchedEntriesQuery.data ?? []) map.set(entry.id, entry);
    return map;
  }, [scopedEntries, extraMatchedEntriesQuery.data]);

  const allLinesById = useMemo(() => {
    const map = new Map<string, JournalEntryLineRecord>();
    for (const line of scopedLines) map.set(line.id, line);
    for (const line of counterpartLinesQuery.data ?? []) map.set(line.id, line);
    return map;
  }, [scopedLines, counterpartLinesQuery.data]);

  const allLinesByEntryId = useMemo(() => {
    const map = new Map<string, JournalEntryLineRecord[]>();
    const seenByEntry = new Map<string, Set<string>>();
    const pushLine = (line: JournalEntryLineRecord) => {
      let seen = seenByEntry.get(line.entry_id);
      if (!seen) {
        seen = new Set<string>();
        seenByEntry.set(line.entry_id, seen);
      }
      if (seen.has(line.id)) return;
      seen.add(line.id);
      const list = map.get(line.entry_id) ?? [];
      list.push(line);
      map.set(line.entry_id, list);
    };
    for (const line of counterpartLinesQuery.data ?? []) pushLine(line);
    for (const line of scopedLines) pushLine(line);
    return map;
  }, [counterpartLinesQuery.data, scopedLines]);

  const counterpartDataReady =
    !bankLinesQuery.isPending &&
    !periodEntriesQuery.isPending &&
    (relevantEntryIds.length === 0 || !counterpartLinesQuery.isPending) &&
    (extraMatchedEntryIds.length === 0 || !extraMatchedEntriesQuery.isPending);

  const bankDataLoading =
    Boolean(bankId) &&
    (periodBankTxnsQuery.isPending ||
      bankFinQuery.isPending ||
      periodEntriesQuery.isPending ||
      bankLinesQuery.isPending ||
      (splitTxnIds.length > 0 && scopedSplitsQuery.isPending));

  const tx = useMemo(
    () => scopedBankTxns.filter((t) => !["ignored", "duplicate"].includes(t.processing_status)),
    [scopedBankTxns],
  );

  // Unified statement rows for selected bank
  const unified = useMemo(() => {
    if (!bankId) {
      return {
        rows: [] as ReconciliationStatementRow[],
        counts: { pending: 0, classified: 0, reconciled: 0, ignored: 0, total: 0 },
      };
    }
    return buildUnifiedStatementRows({
      bankId,
      bankLedgerAccountId: bank?.ledger_account_id ?? null,
      bankTransactions: scopedBankTxns,
      financial: scopedFinancial,
      splits: scopedSplits,
      controls: x.items,
      categoriesById,
      accountsById: x.accountById,
      journalEntriesById: counterpartDataReady ? allEntriesById : undefined,
      journalLinesById: counterpartDataReady ? allLinesById : undefined,
      journalLinesByEntryId: counterpartDataReady ? allLinesByEntryId : undefined,
      periodStart: x.start,
      periodEnd: x.end,
      closedUntil,
    });
  }, [
    bankId,
    bank?.ledger_account_id,
    scopedBankTxns,
    scopedFinancial,
    scopedSplits,
    x.items,
    categoriesById,
    x.accountById,
    counterpartDataReady,
    allEntriesById,
    allLinesById,
    allLinesByEntryId,
    x.start,
    x.end,
    closedUntil,
  ]);

  // Prune any queued item that became reconciled/ignored outside this session
  useEffect(() => {
    if (bankDataLoading || unified.rows.length === 0) return;
    setPendingQueue((prev) => {
      const pruned = pruneQueueAgainstRows(prev, unified.rows);
      return pruned.length === prev.length ? prev : pruned;
    });
  }, [bankDataLoading, unified.rows]);

  const queuedIdSet = useMemo(
    () => new Set(pendingQueue.map((item) => item.bankTxnId)),
    [pendingQueue],
  );

  const unifiedRowsById = useMemo(
    () => new Map(unified.rows.map((r) => [r.bankTxn.id, r])),
    [unified.rows],
  );

  const queuedPendingCount = useMemo(() => {
    let count = 0;
    for (const r of unified.rows) {
      if (r.isPending && queuedIdSet.has(r.bankTxn.id)) count += 1;
    }
    return count;
  }, [unified.rows, queuedIdSet]);

  const unqueuedPendingCount = Math.max(0, unified.counts.pending - queuedPendingCount);

  const visibleStatementRows = useMemo(() => {
    const filtered = filterStatementRows({
      rows: unified.rows,
      filter: stmtFilter,
      search: stmtSearch,
      direction: stmtDirection,
    });
    if (stmtFilter === "pending" && queuedIdSet.size > 0) {
      return filtered.filter((r) => !queuedIdSet.has(r.bankTxn.id));
    }
    return filtered;
  }, [unified.rows, stmtFilter, stmtSearch, stmtDirection, queuedIdSet]);

  const pagedStatementRows = useMemo(
    () => visibleStatementRows.slice(0, stmtLimit),
    [visibleStatementRows, stmtLimit],
  );

  const pendingStatementRows = useMemo(
    () => unified.rows.filter((r) => r.isPending && !queuedIdSet.has(r.bankTxn.id)),
    [unified.rows, queuedIdSet],
  );

  const queueTotalCents = useMemo(
    () => sum(pendingQueue, (item) => item.amountCents),
    [pendingQueue],
  );

  // Unreconciled statements for auto-reconciliation and manual ledger matching
  const statements: Item[] = useMemo(
    () =>
      unified.rows
        .filter((r) => !r.isReconciled && !r.isIgnored && !queuedIdSet.has(r.bankTxn.id))
        .map((r) => ({
          id: r.bankTxn.id,
          date: r.bankTxn.txn_date,
          value: r.amountCents,
          name: r.description,
        })),
    [unified.rows, queuedIdSet],
  );

  const ledger: Item[] = useMemo(
    () =>
      filterEligibleLedgerLinesForReconciliation({
        bankLedgerAccountId: bank?.ledger_account_id,
        periodRows: scopedPeriodRows,
        usedIds: used,
        allLinesByEntryId: counterpartDataReady ? allLinesByEntryId : undefined,
      }).map((l) => ({
        id: l.id,
        date: l.date,
        value: l.value,
        name: l.entry.description,
        entryId: l.entry_id,
      })),
    [scopedPeriodRows, bank?.ledger_account_id, used, counterpartDataReady, allLinesByEntryId],
  );

  const visibleLedger = useMemo(() => {
    const compiled = compileSearchQuery(ledgerSearch);
    if (!compiled.raw) return ledger;
    return ledger.filter((l) =>
      matchesSearchQuery(compiled, {
        text: `${formatDate(l.date)} ${l.name}`,
        signedCents: [l.value],
      }),
    );
  }, [ledger, ledgerSearch]);

  const pagedLedger = useMemo(
    () => visibleLedger.slice(0, ledgerLimit),
    [visibleLedger, ledgerLimit],
  );

  // Rule application preview when open (evaluates only unqueued pending rows)
  const activeRulePreview = useMemo(() => {
    if (!bank || !rulePreviewRequest) return null;
    const candidateRows = unified.rows.filter((r) => !queuedIdSet.has(r.bankTxn.id));
    return buildRuleApplicationPreview({
      rows: candidateRows,
      rules: x.rules,
      bankAccount: bank,
      categoriesById,
      accountsById: x.accountById,
      singleRuleId: rulePreviewRequest.singleRuleId,
      targetBankTxnIds: rulePreviewRequest.targetIds,
    });
  }, [bank, rulePreviewRequest, unified.rows, queuedIdSet, x.rules, categoriesById, x.accountById]);

  const rulePreviewLabel = useMemo(() => {
    const scopeSuffix = rulePreviewRequest?.targetIds
      ? ` em ${rulePreviewRequest.targetIds.length} item(ns) marcado(s)`
      : " em todos os pendentes do período";
    if (rulePreviewRequest?.singleRuleId) {
      const found = x.rules.find((r) => r.id === rulePreviewRequest.singleRuleId);
      return `${found ? `Regra: "${found.name}"` : "Regra selecionada"}${scopeSuffix}`;
    }
    const activeCount = x.rules.filter((r) => r.is_active).length;
    return `Todas as ${activeCount} regra(s) ativa(s)${scopeSuffix}`;
  }, [rulePreviewRequest, x.rules]);

  // Auto-reconcile plan (1:1 exact date + amount + sign)
  const financial = scopedFinancial;
  const autoPlan = useMemo(() => {
    if (!bank) return null;
    const finByBankTxnId = new Map<string, (typeof financial)[number]>();
    const finByEntryId = new Map<string, (typeof financial)[number][]>();
    for (const f of financial) {
      if (f.bank_transaction_id) finByBankTxnId.set(f.bank_transaction_id, f);
      if (f.journal_entry_id) {
        const list = finByEntryId.get(f.journal_entry_id) ?? [];
        list.push(f);
        finByEntryId.set(f.journal_entry_id, list);
      }
    }

    const stmtCandidates: AutoReconcileCandidate[] = statements.map((s) => {
      const f = finByBankTxnId.get(s.id);
      const linkedClosed =
        closedUntil && f && (f.txn_date <= closedUntil || f.competence_date <= closedUntil)
          ? `Movimentação vinculada com data/competência em período encerrado (até ${formatDate(closedUntil)})`
          : null;
      return {
        id: s.id,
        date: s.date,
        valueCents: s.value,
        name: s.name,
        linkedClosedReason: linkedClosed,
      };
    });

    const ledCandidates: AutoReconcileCandidate[] = ledger.map((l) => {
      const linkedFins = l.entryId ? (finByEntryId.get(l.entryId) ?? []) : [];
      const closedFin = closedUntil
        ? linkedFins.find((f) => f.txn_date <= closedUntil || f.competence_date <= closedUntil)
        : undefined;
      return {
        id: l.id,
        date: l.date,
        valueCents: l.value,
        name: l.name,
        linkedClosedReason: closedFin
          ? `Movimentação vinculada com competência em período encerrado (até ${formatDate(closedUntil)})`
          : null,
      };
    });

    return evaluateAutoReconciliation({
      statements: stmtCandidates,
      ledgerLines: ledCandidates,
      closedUntil,
    });
  }, [bank, statements, ledger, financial, closedUntil]);

  const activeAutoBatches = useMemo(() => {
    if (!bankId) return [];
    return extractAutoReconcileBatches(x.items, bankId).filter((bItem) => !bItem.undone);
  }, [x.items, bankId]);

  const selectableVisibleIds = useMemo(
    () =>
      visibleStatementRows.filter((r) => !r.isReconciled && !r.isIgnored).map((r) => r.bankTxn.id),
    [visibleStatementRows],
  );
  const allVisibleSelected =
    selectableVisibleIds.length > 0 && selectableVisibleIds.every((id) => a.includes(id));

  const sumOf = (rows: Item[], ids: string[]) =>
    sum(
      rows.filter((l) => ids.includes(l.id)),
      (l) => l.value,
    );
  const delta = sumOf(statements, a) - sumOf(ledger, b);
  const reset = () => {
    left([]);
    right([]);
  };

  const suggest = (source: Item[], target: Item[], ids: string[], set: (v: string[]) => void) => {
    const first = source.find((r) => ids.includes(r.id));
    if (!first) return;
    const options = target
      .filter((r) => Math.abs(Date.parse(r.date) - Date.parse(first.date)) <= days * 86400000)
      .sort(
        (l, r) =>
          Number(normalizeText(r.name).includes(normalizeText(first.name))) -
          Number(normalizeText(l.name).includes(normalizeText(first.name))),
      );
    set(combination(options, sumOf(source, ids)));
  };

  const post = async (m: Control, undo = false) => {
    const res = await runManualReconciliation({
      entityId: x.e,
      ownerId: x.u,
      matchControl: m,
      undo,
      ledgerAccountId: bank?.ledger_account_id ?? "",
      allFinancial: scopedFinancial,
      allLines: scopedLines,
    });
    patchAutoReconcileResultInCache(queryClient, x.e, res.patch);
    reset();
  };

  // Instant local enqueue on manual category selection (0 Firestore writes)
  const handleClassifySingle = (
    row: ReconciliationStatementRow,
    categoryId: string,
    createdCategory?: CategoryRecord,
  ) => {
    if (!bank || !categoryId) return;
    if (row.closedReason) {
      toast.error(row.closedReason);
      return;
    }

    const category = createdCategory ?? categoriesById.get(categoryId);
    if (!category) {
      toast.error("Categoria não encontrada no cadastro.");
      return;
    }

    const account = x.accountById.get(category.ledger_account_id);
    if (!account || account.account_type !== "analytic" || !account.is_active) {
      toast.error(
        `A categoria "${category.name}" precisa estar vinculada a uma conta contábil analítica ativa.`,
      );
      return;
    }
    if (account.id === bank.ledger_account_id) {
      toast.error("A conta contábil da categoria não pode ser igual à conta bancária.");
      return;
    }

    const queued = buildManualQueueItem({ row, category, account });
    setPendingQueue((prev) => upsertQueueItems(prev, [queued]));
    setQueueExpanded(true);
    left((prev) => prev.filter((id) => id !== row.bankTxn.id));
  };

  // Instant local enqueue on Rule Preview confirmation (0 Firestore writes)
  const handleConfirmRulePreview = (selectedBankTxnIds: string[]) => {
    if (!bank || !activeRulePreview || selectedBankTxnIds.length === 0) return;
    const idSet = new Set(selectedBankTxnIds);
    const chosenItems = activeRulePreview.eligibleItems.filter((i) => idSet.has(i.row.bankTxn.id));
    const nextQueued = chosenItems
      .map((item) => buildRuleQueueItem(item))
      .filter((item): item is PendingApplyItem => item !== null);
    if (nextQueued.length === 0) return;

    setRulePreviewRequest(null);
    setPendingQueue((prev) => upsertQueueItems(prev, nextQueued));
    setQueueExpanded(true);
    left((prev) => prev.filter((id) => !idSet.has(id)));
    toast.success(
      `${nextQueued.length} movimento(s) adicionados à fila "Pendentes de aplicação". Clique em "Aplicar tudo" para gravar.`,
    );
  };

  // After creating/saving a rule from Conciliação: immediately enqueue all matching pending rows locally
  const handleRuleSavedInReconciliation = (
    savedRule: ClassificationRuleRecord,
    meta: { wasNew: boolean; requestedApply: boolean },
  ) => {
    if (!bank) return;
    if (!savedRule.is_active || !savedRule.set_category_id) return;
    if (!meta.wasNew && !meta.requestedApply) return;

    const preview = buildRuleApplicationPreview({
      rows: pendingStatementRows,
      rules: [savedRule],
      bankAccount: bank,
      categoriesById,
      accountsById: x.accountById,
      singleRuleId: savedRule.id,
      targetBankTxnIds: null,
    });

    const nextQueued = preview.eligibleItems
      .map((item) => buildRuleQueueItem(item))
      .filter((item): item is PendingApplyItem => item !== null);

    if (nextQueued.length === 0) {
      toast.info(
        `Regra "${savedRule.name}" salva. Nenhum pendente disponível correspondeu neste período.`,
      );
      return;
    }

    const queuedIds = new Set(nextQueued.map((item) => item.bankTxnId));
    setPendingQueue((prev) => upsertQueueItems(prev, nextQueued));
    setQueueExpanded(true);
    left((prev) => prev.filter((id) => !queuedIds.has(id)));
    toast.success(
      `Regra "${savedRule.name}" salva e ${nextQueued.length} pendente(s) adicionados à fila "Pendentes de aplicação".`,
    );
  };

  // Batch commit entire local queue in parallel Firestore blocks with progress + surgical cache patch
  const handleApplyPendingQueue = () => {
    if (!bank || pendingQueue.length === 0) return;
    const queueSnapshot = [...pendingQueue];
    const { readyItems, immediateFailures } = buildBatchItemsFromQueue({
      queue: queueSnapshot,
      rowsById: unifiedRowsById,
      categoriesById,
      accountsById: x.accountById,
      bankAccount: bank,
    });

    if (readyItems.length === 0 && immediateFailures.length > 0) {
      const failMap = new Map(immediateFailures.map((f) => [f.bankTxnId, f.error]));
      setPendingQueue((prev) =>
        prev.map((item) => ({
          ...item,
          lastError: failMap.get(item.bankTxnId) ?? item.lastError,
        })),
      );
      toast.error(immediateFailures[0]!.error);
      return;
    }

    const cachedPolicyData = x.byId.get("policy")?.data ?? {};

    void x.run(
      async () => {
        try {
          const res = await applyRulePreviewAndReconcile({
            entityId: x.e,
            ownerId: x.u,
            items: readyItems,
            bankAccount: bank,
            categoriesById,
            accountsById: x.accountById,
            existingSplits: scopedSplits,
            policyData: cachedPolicyData,
            onProgress: setBatchProgress,
          });

          if (res.succeeded > 0) {
            patchRuleBatchResultInCache(queryClient, x.e, res.patch);
          }

          const allFailures = [...immediateFailures, ...res.failed];
          const failedMap = new Map(allFailures.map((f) => [f.bankTxnId, f.error]));
          const attemptedIds = new Set(queueSnapshot.map((q) => q.bankTxnId));

          setPendingQueue((prev) =>
            prev
              .filter((item) => !attemptedIds.has(item.bankTxnId) || failedMap.has(item.bankTxnId))
              .map((item) =>
                failedMap.has(item.bankTxnId)
                  ? { ...item, lastError: failedMap.get(item.bankTxnId) ?? "Erro ao gravar." }
                  : item,
              ),
          );

          if (allFailures.length > 0 && res.succeeded === 0) {
            throw new Error(allFailures[0]!.error);
          }

          const msg =
            allFailures.length > 0
              ? `${res.succeeded} movimento(s) gravados e conciliados; ${allFailures.length} permaneceram na fila com erro.`
              : `${res.succeeded} movimento(s) da fila classificados, contabilizados e conciliados.`;
          return { status: "done" as const, message: msg };
        } finally {
          setBatchProgress(null);
        }
      },
      "Fila aplicada.",
      { skipInvalidation: true },
    );
  };

  const handleConfirmUndoClassification = () => {
    const target = undoClassifyTarget;
    if (!target) return;
    setUndoClassifyTarget(null);

    void x.run(async () => {
      const res = await undoStatementClassification({
        entityId: x.e,
        ownerId: x.u,
        bankTxn: target.bankTxn,
      });
      reset();
      const parts: string[] = [];
      if (res.deletedEntriesCount > 0) {
        parts.push(`${res.deletedEntriesCount} lançamento(s) excluído(s) definitivamente`);
      }
      if (res.unreconciledCount > 0) {
        parts.push("conciliação desfeita");
      }
      return {
        status: "done" as const,
        message: `Classificação desfeita (${parts.join(" · ") || "movimento reaberto como pendente"}).`,
      };
    });
  };

  const handleConfirmSplit = (row: ReconciliationStatementRow, splits: FinancialSplitLike[]) => {
    if (!bank) return;
    void x
      .run(async () => {
        await classifyPostAndReconcileStatement({
          entityId: x.e,
          ownerId: x.u,
          bankTxn: row.bankTxn,
          bankAccount: bank,
          categoriesById,
          accountsById: x.accountById,
          existingSplits: scopedSplits,
          splits,
          contactId: row.contactId,
          reference: row.reference,
          competenceDate: row.competenceDate,
          description: row.description,
          notes: row.notes,
        });
        left((prev) => prev.filter((id) => id !== row.bankTxn.id));
        return {
          status: "done" as const,
          message: `Rateio (${splits.length} categorias) contabilizado e conciliado.`,
        };
      })
      .then((status) => {
        if (status === "done") setSplitTarget(null);
      });
  };

  const handleAutoReconcile = () => {
    if (!bank || !autoPlan) return;
    if (autoPlan.pairs.length === 0) {
      setAutoReport({
        bankId: bank.id,
        bankName: bankDisplayName,
        periodStart: x.start,
        periodEnd: x.end,
        batchId: "",
        matchedCount: 0,
        skippedCount: 0,
        totalMatchedCents: 0,
        totalMatchedAbsCents: 0,
        planSnapshot: autoPlan,
      });
      setHistoryTab("batches");
      setHistoryOpen(true);
      return;
    }

    const planSnapshot = autoPlan;
    const cachedClosedUntil = x.byId.get("period")?.date ?? "";
    void x.run(
      async () => {
        try {
          const res = await runAutoReconciliation({
            entityId: x.e,
            ownerId: x.u,
            bankId: bank.id,
            bankName: bankDisplayName,
            ledgerAccountId: bank.ledger_account_id,
            periodStart: x.start,
            periodEnd: x.end,
            pairs: planSnapshot.pairs,
            pendingStatementsCount: planSnapshot.pendingStatements.length,
            pendingLedgerCount: planSnapshot.pendingLedger.length,
            allFinancial: scopedFinancial,
            allLines: scopedLines,
            closedUntil: cachedClosedUntil,
            onProgress: setAutoProgress,
          });
          if (res.patch.controls.length > 0 || res.patch.financialStatusUpdates.length > 0) {
            patchAutoReconcileResultInCache(queryClient, x.e, res.patch);
          }
          reset();
          setAutoReport({
            bankId: bank.id,
            bankName: bankDisplayName,
            periodStart: x.start,
            periodEnd: x.end,
            batchId: res.batchId,
            matchedCount: res.matchedCount,
            skippedCount: res.skippedAlreadyLockedCount,
            totalMatchedCents: res.totalMatchedCents,
            totalMatchedAbsCents: res.totalMatchedAbsCents,
            planSnapshot,
          });
          const msg =
            res.failedCount > 0
              ? `Conciliação automática concluída: ${res.matchedCount} par(es) conciliado(s); ${res.failedCount} bloco(s)/par(es) falharam.`
              : `Conciliação automática concluída: ${res.matchedCount} par(es) conciliado(s).`;
          return {
            status: "done",
            message: msg,
          };
        } finally {
          setAutoProgress(null);
        }
      },
      "Conciliação automática concluída.",
      { skipInvalidation: true },
    );
  };

  const handleConfirmUndoAutoBatch = () => {
    if (!bank || !undoTargetBatch) return;
    const batch = undoTargetBatch;
    setUndoTargetBatch(null);
    void x.run(
      async () => {
        try {
          const res = await runAutoReconciliationBatchUndo({
            entityId: x.e,
            ownerId: x.u,
            batchId: batch.id,
            ledgerAccountId: bank.ledger_account_id,
            allFinancial: scopedFinancial,
            allLines: scopedLines,
            cachedControls: x.items,
            onProgress: setAutoProgress,
          });
          if (res.patch.controls.length > 0 || res.patch.financialStatusUpdates.length > 0) {
            patchAutoReconcileResultInCache(queryClient, x.e, res.patch);
          }
          if (autoReport?.batchId === batch.id) {
            setAutoReport(null);
          }
          reset();
          return {
            status: "done",
            message: `Conciliação automática desfeita: ${res.undoneMatchCount} par(es) reabertos.`,
          };
        } finally {
          setAutoProgress(null);
        }
      },
      "Conciliação automática desfeita.",
      { skipInvalidation: true },
    );
  };

  const undoPreviewPlan = useMemo(() => {
    if (!undoClassifyTarget) return null;
    return evaluateUndoClassification({
      bankTxn: undoClassifyTarget.bankTxn,
      allFinancial: scopedFinancial,
      allEntries: scopedEntries,
      allControls: x.items,
    });
  }, [undoClassifyTarget, scopedFinancial, scopedEntries, x.items]);

  const done = matches.filter((m) => m.data["account"] === bankId && x.within(m.date));

  const filteredReconciledRows = useMemo(
    () =>
      filterStatementRows({
        rows: unified.rows,
        filter: "reconciled",
        search: stmtSearch,
        direction: stmtDirection,
      }),
    [unified.rows, stmtSearch, stmtDirection],
  );

  const hasExtraBulkFilter = Boolean(stmtSearch.trim()) || stmtDirection !== "all";

  const bulkUnreconcilePlan = useMemo(() => {
    if (!bankId) return null;
    return evaluateBulkUnreconcile({
      bankId,
      filteredReconciledRows,
      periodMatchesForBank: done,
      hasExtraRowFilter: hasExtraBulkFilter,
      allFinancial: scopedFinancial,
      allEntries: scopedEntries,
      allLines: scopedLines,
      allControls: x.items,
      closedUntil,
    });
  }, [
    bankId,
    filteredReconciledRows,
    done,
    hasExtraBulkFilter,
    scopedFinancial,
    scopedEntries,
    scopedLines,
    x.items,
    closedUntil,
  ]);

  const bulkUnreconcileFilterSummary = useMemo(() => {
    const parts: string[] = [];
    if (stmtSearch.trim()) parts.push(`Busca: "${stmtSearch.trim()}"`);
    if (stmtDirection === "in") parts.push("Somente entradas");
    if (stmtDirection === "out") parts.push("Somente saídas");
    if (parts.length === 0) return "Todos os itens conciliados do banco no período ativo";
    return `Conciliados filtrados (${parts.join(" · ")})`;
  }, [stmtSearch, stmtDirection]);

  const handleConfirmBulkUnreconcile = (mode: BulkUnreconcileMode) => {
    if (!bank || !bulkUnreconcilePlan || bulkUnreconcilePlan.eligibleMatches.length === 0) return;
    void x.run(async () => {
      try {
        const res = await bulkUnreconcileStatements({
          entityId: x.e,
          ownerId: x.u,
          bankName: bankDisplayName,
          plan: bulkUnreconcilePlan,
          mode,
          onProgress: setBulkUnreconcileProgress,
        });
        setBulkUnreconcileOpen(false);
        reset();
        const parts: string[] = [`${res.undoneMatchesCount} conciliação(ões) desfeita(s)`];
        if (res.deletedEntriesCount > 0) {
          parts.push(
            `${res.deletedEntriesCount} lançamento(s) do extrato excluído(s) definitivamente`,
          );
        }
        if (
          mode === "unreconcile_and_delete_generated" &&
          res.preservedPreExistingEntriesCount > 0
        ) {
          parts.push(
            `${res.preservedPreExistingEntriesCount} lançamento(s) pré-existente(s) preservado(s)`,
          );
        }
        return {
          status: "done" as const,
          message: `Desconciliação em lote concluída: ${parts.join(", ")}.`,
        };
      } finally {
        setBulkUnreconcileProgress(null);
      }
    });
  };

  const bulkUnreconcileTotalCount =
    (bulkUnreconcilePlan?.eligibleMatches.length ?? 0) +
    (bulkUnreconcilePlan?.blockedMatches.length ?? 0);

  const currentBankReport = autoReport && autoReport.bankId === bankId ? autoReport : null;
  const activeReportBatch = currentBankReport?.batchId
    ? (activeAutoBatches.find((bItem) => bItem.id === currentBankReport.batchId) ?? null)
    : null;

  const bankCards = useMemo(
    () =>
      x.banks.map((r) => {
        const rows = tx.filter(
          (t) =>
            t.bank_account_id === r.id &&
            x.within(t.txn_date) &&
            (!r.opening_balance_date || t.txn_date >= r.opening_balance_date),
        );
        const periodNet = sum(rows, (t) => cents(t.amount));
        const actual = x.trial.find((t) => t.account.id === r.ledger_account_id)?.balance ?? 0;
        const pendingCount = rows.filter((t) => !used.has(t.id)).length;
        const savedQueueCount = countSavedQueueItems({
          uid: x.u,
          entityId: x.e,
          bankId: r.id,
          start: x.start,
          end: x.end,
        });
        return {
          bank: r,
          displayName: getBankLedgerDisplayName(r, x.accountById),
          secondaryMeta: getBankSecondaryMeta(r, x.accountById),
          actual,
          periodNet,
          pendingCount,
          savedQueueCount,
        };
      }),
    [x, tx, used],
  );

  const openBankWorkspace = (targetBankId: string) => {
    reset();
    setAutoReport(null);
    setHistoryOpen(false);
    setStmtSearch("");
    setLedgerSearch("");
    setStmtFilter("pending");
    setStmtDirection("all");
    setStmtLimit(DEFAULT_PAGE_SIZE);
    setLedgerLimit(DEFAULT_PAGE_SIZE);
    select(targetBankId);
  };

  const confirmAndLeaveBankWorkspace = () => {
    setConfirmLeaveBankOpen(false);
    reset();
    setAutoReport(null);
    setHistoryOpen(false);
    select("");
  };

  const leaveBankWorkspace = () => {
    if (pendingQueue.length > 0) {
      setConfirmLeaveBankOpen(true);
      return;
    }
    confirmAndLeaveBankWorkspace();
  };

  // ETAPA 1: Separate bank & period selection screen
  if (!bank) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-5">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-border/75 pb-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">
              {x.entity.name} · {x.entity.functionalCurrency}
            </p>
            <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
              {title}
            </h1>
            <p className="text-xs text-muted-foreground">
              Defina o período e escolha a conta bancária para abrir a tela de conciliação.
            </p>
          </div>
          <PeriodFilterBar
            variant="workbench"
            startInput={x.startInput}
            endInput={x.endInput}
            dateError={x.dateError}
            activePreset={x.activePreset}
            onStartChange={x.setStart}
            onEndChange={x.setEnd}
            onApplyPreset={x.applyPreset}
            onRestoreValid={x.restoreValid}
          />
        </div>

        {periodBankTxnsQuery.isPending ? (
          <div
            role="status"
            aria-live="polite"
            className="flex min-h-40 items-center justify-center text-sm text-muted-foreground"
          >
            Carregando contas bancárias e pendências do período…
          </div>
        ) : bankCards.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-2xl border border-border/80 bg-card p-6">
            <div className="flex items-center gap-2 text-foreground">
              <Landmark className="size-4 text-muted-foreground" />
              <h2 className="font-display text-base font-semibold">
                Nenhuma conta bancária cadastrada
              </h2>
            </div>
            <p className="text-xs text-muted-foreground">
              Cadastre ao menos uma conta bancária vinculada a uma conta contábil para iniciar a
              conciliação.
            </p>
            <Link
              to="/contas-bancarias"
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground no-underline hover:bg-primary/90 hover:no-underline"
            >
              Cadastrar conta bancária <ArrowRight className="size-3.5" />
            </Link>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {bankCards.map((card) => (
              <button
                key={card.bank.id}
                type="button"
                onClick={() => openBankWorkspace(card.bank.id)}
                className="group flex flex-col justify-between gap-4 rounded-2xl border border-border/80 bg-card p-5 text-left shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-all hover:border-primary/40 hover:bg-card hover:text-foreground hover:shadow-sm"
              >
                <div className="flex w-full items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: card.bank.color || "var(--color-primary)" }}
                        aria-hidden="true"
                      />
                      <span className="truncate font-display text-[15px] font-semibold text-foreground">
                        {card.displayName}
                      </span>
                    </div>
                    {card.secondaryMeta && (
                      <p className="truncate text-xs font-normal text-muted-foreground">
                        {card.secondaryMeta}
                      </p>
                    )}
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
                    Conciliar
                    <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </div>

                <div className="grid w-full grid-cols-3 gap-3 border-t border-border/60 pt-3.5">
                  <div className="min-w-0">
                    <div className="text-[11px] font-normal text-muted-foreground">
                      Razão (acum.)
                    </div>
                    <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">
                      {money(card.actual)}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] font-normal text-muted-foreground">
                      Mov. período
                    </div>
                    <div className="mt-0.5 truncate text-sm font-medium tabular-nums text-foreground/85">
                      {money(card.periodNet)}
                    </div>
                  </div>
                  <div className="min-w-0 text-right">
                    <div className="text-[11px] font-normal text-muted-foreground">A conferir</div>
                    <div
                      className={`mt-0.5 text-sm font-semibold tabular-nums ${
                        card.pendingCount > 0
                          ? "text-amber-700 dark:text-amber-400"
                          : "text-emerald-700 dark:text-emerald-400"
                      }`}
                    >
                      {card.pendingCount}
                    </div>
                    {card.savedQueueCount > 0 && (
                      <div className="mt-0.5 text-[11px] font-medium tabular-nums text-primary">
                        {card.savedQueueCount} na fila
                      </div>
                    )}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  // ETAPA 2: Focused single-viewport reconciliation workspace (fixed period, internal panel scrolling)
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 xl:h-full xl:overflow-hidden">
      {/* Compact Top Bar: Bank & Fixed Period (Left) + Highlighted Primary Actions, Histórico & Mais ações (Right) */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/75 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={leaveBankWorkspace}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
            title="Voltar para escolher outra conta bancária ou alterar o período"
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            Trocar conta
          </button>
          <div className="hidden h-6 w-px bg-border/80 sm:block" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-2">
              <h1 className="truncate font-display text-base font-semibold tracking-tight text-foreground">
                {bankDisplayName}
              </h1>
              {bankSecondaryMeta && (
                <span className="truncate text-xs text-muted-foreground">{bankSecondaryMeta}</span>
              )}
            </div>
            <p className="text-xs text-muted-foreground tabular-nums">
              Período fixo: {formatDate(x.start)} a {formatDate(x.end)}
              {!bankDataLoading && autoPlan && (
                <>
                  {" · "}
                  {unqueuedPendingCount} pendente(s)
                  {pendingQueue.length > 0 ? ` · ${pendingQueue.length} na fila` : ""}
                  {" · "}
                  {autoPlan.pairs.length} par(es) 1:1
                  {autoPlan.countsByReason.ambiguousStatements > 0
                    ? ` · ${autoPlan.countsByReason.ambiguousStatements} repetido(s)`
                    : ""}
                </>
              )}
            </p>
          </div>
        </div>

        {!bankDataLoading && autoPlan && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {/* Highlighted Primary Action 1: Aplicar regras (always enabled when editable) */}
            <button
              type="button"
              className="primary inline-flex items-center gap-1.5 whitespace-nowrap"
              disabled={x.busy || !x.canEdit}
              onClick={() =>
                setRulePreviewRequest({
                  singleRuleId: null,
                  targetIds: a.length > 0 ? [...a] : null,
                })
              }
              title={
                a.length > 0
                  ? `Avalia as regras ativas nos ${a.length} item(ns) marcado(s) e mostra a prévia antes de contabilizar`
                  : "Avalia as regras ativas em todos os itens pendentes do banco no período e mostra a prévia"
              }
            >
              <Wand2 className="size-3.5 shrink-0" />
              Aplicar regras{a.length > 0 ? ` (${a.length})` : ""}
            </button>

            {/* Highlighted Primary Action 2: Conciliar automaticamente */}
            <button
              type="button"
              className={`${
                autoPlan.pairs.length > 0 ? "primary " : ""
              }inline-flex items-center gap-1.5 whitespace-nowrap`}
              disabled={x.busy || !x.canEdit || (statements.length === 0 && ledger.length === 0)}
              onClick={handleAutoReconcile}
              title={
                autoPlan.pairs.length > 0
                  ? `Casa exatamente ${autoPlan.pairs.length} par(es) por data, valor e sinal idênticos`
                  : "Clique para ver por que nenhum par exato 1 para 1 foi encontrado neste período"
              }
            >
              <CheckCheck className="size-3.5 shrink-0" />
              Conciliar automaticamente
              {autoPlan.pairs.length > 0 ? ` (${autoPlan.pairs.length})` : ""}
            </button>

            {/* Discreet History Modal Trigger */}
            <button
              type="button"
              disabled={x.busy}
              onClick={() => {
                setHistoryTab("matches");
                setHistoryOpen(true);
              }}
              className="inline-flex items-center gap-1.5 whitespace-nowrap"
              title="Abrir histórico de conciliações realizadas e lotes automáticos"
            >
              <History className="size-3.5 shrink-0 text-muted-foreground" />
              Histórico{done.length > 0 ? ` (${done.length})` : ""}
            </button>

            {/* Secondary Actions Grouped in "Mais ações" Menu */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={x.busy}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  Mais ações
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56 rounded-xl">
                <DropdownMenuItem
                  className="rounded-lg"
                  onClick={() => {
                    setRuleEditorSeed(null);
                    setRulesDialogOpen(true);
                  }}
                >
                  <SlidersHorizontal className="size-4" />
                  Regras ({x.rules.length})
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="rounded-lg"
                  disabled={!x.canEdit}
                  onClick={() => setQuickCatCallback(() => () => {})}
                >
                  <Plus className="size-4" />
                  Nova categoria
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="rounded-lg"
                  disabled={!x.canEdit}
                  onClick={() => setManualOpen(true)}
                >
                  <Plus className="size-4" />
                  Movimento manual
                </DropdownMenuItem>
                {bulkUnreconcileTotalCount > 0 && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="rounded-lg text-destructive focus:text-destructive"
                      disabled={!x.canEdit}
                      onClick={() => setBulkUnreconcileOpen(true)}
                    >
                      <Undo2 className="size-4" />
                      Desconciliar em lote ({bulkUnreconcilePlan?.eligibleMatches.length ?? 0})
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {bankDataLoading && (
        <div
          role="status"
          aria-live="polite"
          className="flex min-h-40 flex-1 items-center justify-center text-xs text-muted-foreground"
        >
          Carregando extrato e partidas de {bankDisplayName} para o período selecionado…
        </div>
      )}

      {!bankDataLoading && autoPlan && (
        <>
          {/* Compact Progress Strip */}
          {(autoProgress || batchProgress || bulkUnreconcileProgress) && (
            <div
              role="status"
              aria-live="polite"
              className="shrink-0 space-y-1.5 rounded-xl border border-primary/25 bg-card px-3.5 py-2.5 text-xs shadow-xs"
            >
              {(() => {
                const prog = autoProgress ?? batchProgress ?? bulkUnreconcileProgress!;
                const pct =
                  prog.total > 0 ? Math.min(100, Math.round((prog.current / prog.total) * 100)) : 0;
                return (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">{prog.label}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {prog.current} / {prog.total} ({pct}%)
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-valuenow={prog.current}
                      aria-valuemin={0}
                      aria-valuemax={prog.total}
                      aria-label={prog.label}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className="h-full bg-primary transition-all duration-150"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          {/* Compact 1-line Auto-Reconcile Result Strip (full breakdown lives inside Histórico modal) */}
          {currentBankReport && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card px-3.5 py-2 text-xs">
              <div className="min-w-0 flex-1 text-foreground">
                <strong className="font-semibold">Conciliação automática:</strong>{" "}
                <span className="tabular-nums text-emerald-700 dark:text-emerald-400 font-medium">
                  {currentBankReport.matchedCount} par(es) casado(s) (
                  {money(currentBankReport.totalMatchedAbsCents)})
                </span>
                <span className="text-muted-foreground">
                  {" · "}
                  {currentBankReport.planSnapshot.pendingStatements.length} pendente(s) no extrato ·{" "}
                  {currentBankReport.planSnapshot.pendingLedger.length} no razão
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setHistoryTab("batches");
                    setHistoryOpen(true);
                  }}
                >
                  Ver detalhes
                </button>
                {activeReportBatch && (
                  <button
                    type="button"
                    disabled={x.busy || !x.canEdit}
                    onClick={() => setUndoTargetBatch(activeReportBatch)}
                  >
                    Desfazer lote
                  </button>
                )}
                <button type="button" onClick={() => setAutoReport(null)}>
                  Fechar
                </button>
              </div>
            </div>
          )}

          {/* Split-Pane Workspace: fills 100% of remaining viewport with independent panel scrollbars */}
          <div className="grid min-h-0 flex-1 gap-3 xl:grid-cols-12 xl:overflow-hidden">
            {/* LEFT PANEL: Bank Statement */}
            <div
              role="region"
              aria-label="Extrato bancário"
              className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-hidden rounded-2xl border border-border/80 bg-card p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] xl:col-span-7"
            >
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  Extrato bancário · Seleção{" "}
                  <span className="tabular-nums">{money(sumOf(statements, a))}</span>
                </h2>
                <div
                  role="tablist"
                  aria-label="Filtro de status do extrato"
                  className="inline-flex flex-wrap rounded-lg border border-border/80 bg-muted/40 p-0.5 text-xs"
                >
                  {(
                    [
                      ["pending", "Pendentes", unqueuedPendingCount],
                      ["classified", "Classificados", unified.counts.classified],
                      ["reconciled", "Conciliados", unified.counts.reconciled],
                      ["ignored", "Ignorados", unified.counts.ignored],
                    ] as const
                  ).map(([key, label, count]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={stmtFilter === key}
                      className={`rounded-md border-0 px-2.5 py-1 shadow-none transition-colors tabular-nums ${
                        stmtFilter === key
                          ? "bg-primary text-primary-foreground font-medium hover:bg-primary/90 hover:text-primary-foreground"
                          : "bg-transparent text-muted-foreground hover:bg-background/80 hover:text-foreground"
                      }`}
                      onClick={() => {
                        setStmtFilter(key);
                        setStmtLimit(DEFAULT_PAGE_SIZE);
                        left([]);
                      }}
                    >
                      {label} ({count})
                    </button>
                  ))}
                </div>
              </div>

              {/* Search, direction filter & select-all */}
              <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
                {selectableVisibleIds.length > 0 && (
                  <label className="inline-flex select-none items-center gap-1.5 pr-1 text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={(e) => {
                        if (e.target.checked) {
                          left([...new Set([...a, ...selectableVisibleIds])]);
                        } else {
                          const visSet = new Set(selectableVisibleIds);
                          left(a.filter((id) => !visSet.has(id)));
                        }
                      }}
                    />
                    Todos ({selectableVisibleIds.length})
                  </label>
                )}
                <input
                  type="search"
                  aria-label="Buscar no extrato"
                  placeholder="Filtrar histórico, referência, categoria ou valor..."
                  value={stmtSearch}
                  onChange={(e) => {
                    setStmtSearch(e.target.value);
                    setStmtLimit(DEFAULT_PAGE_SIZE);
                  }}
                  className="h-8 min-w-[180px] flex-1 rounded-lg border bg-background px-2.5 text-xs"
                />
                <select
                  aria-label="Filtrar direção do extrato"
                  value={stmtDirection}
                  onChange={(e) => {
                    setStmtDirection(e.target.value as "all" | "in" | "out");
                    setStmtLimit(DEFAULT_PAGE_SIZE);
                  }}
                  className="h-8 rounded-lg border bg-background px-2 text-xs"
                >
                  <option value="all">Entradas e saídas</option>
                  <option value="in">Somente entradas (+)</option>
                  <option value="out">Somente saídas (−)</option>
                </select>
              </div>

              {/* Independent Scrollable Statement Rows List */}
              <div className="min-h-0 flex-1 max-h-[26rem] overflow-y-auto rounded-xl border border-border/70 bg-background/30 divide-y divide-border/55 xl:max-h-none">
                {visibleStatementRows.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    {stmtFilter === "pending"
                      ? "Nenhum movimento pendente de classificação neste período."
                      : stmtFilter === "classified"
                        ? "Nenhum movimento classificado neste período."
                        : stmtFilter === "reconciled"
                          ? "Nenhum movimento conciliado neste período."
                          : "Nenhum movimento ignorado neste período."}
                  </div>
                ) : (
                  <>
                    {pagedStatementRows.map((row) => {
                      const checked = a.includes(row.bankTxn.id);
                      const canSelectCheckbox = !row.isReconciled && !row.isIgnored;
                      return (
                        <div
                          key={row.bankTxn.id}
                          className={`space-y-1.5 p-2.5 text-xs transition-colors ${
                            checked ? "bg-primary/5" : "hover:bg-muted/25"
                          }`}
                        >
                          {/* Top line: Checkbox, Date, Description, Amount */}
                          <div className="flex items-start gap-2">
                            {canSelectCheckbox ? (
                              <input
                                type="checkbox"
                                className="mt-0.5 shrink-0"
                                aria-label={`Selecionar ${row.description}`}
                                checked={checked}
                                onChange={(e) =>
                                  left(
                                    e.target.checked
                                      ? [...a, row.bankTxn.id]
                                      : a.filter((id) => id !== row.bankTxn.id),
                                  )
                                }
                              />
                            ) : (
                              <span className="w-3.5 shrink-0" />
                            )}

                            <div className="min-w-0 flex-1">
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="break-words font-medium text-foreground">
                                  <span className="mr-1.5 tabular-nums text-muted-foreground">
                                    {formatDate(row.bankTxn.txn_date)}
                                  </span>
                                  {row.description}
                                </span>
                                <span
                                  className={`shrink-0 font-semibold tabular-nums ${
                                    row.amountCents >= 0
                                      ? "text-emerald-700 dark:text-emerald-400"
                                      : "text-foreground"
                                  }`}
                                >
                                  {money(row.amountCents)}
                                </span>
                              </div>

                              {(row.reference ||
                                row.competenceDate !== row.bankTxn.txn_date ||
                                row.notes) && (
                                <div className="mt-0.5 flex flex-wrap gap-x-2.5 text-[11px] text-muted-foreground">
                                  {row.competenceDate !== row.bankTxn.txn_date && (
                                    <span>Competência: {formatDate(row.competenceDate)}</span>
                                  )}
                                  {row.reference && <span>Ref.: {row.reference}</span>}
                                  {row.notes && <span>Obs.: {row.notes}</span>}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Bottom action line depending on status */}
                          <div className="flex flex-wrap items-center gap-1.5 pl-5">
                            {row.isPending && (
                              <>
                                <CategoryPicker
                                  ariaLabel={`Categoria para ${row.description}`}
                                  size="xs"
                                  className="max-w-[230px]"
                                  placeholder="Associar categoria…"
                                  categories={activeCategories}
                                  accounts={x.accounts}
                                  accountByIdMap={x.accountById}
                                  entityContext={{
                                    entityId: x.e,
                                    ownerId: x.u,
                                    canEdit: x.canEdit,
                                  }}
                                  value=""
                                  disabled={x.busy || !x.canEdit || !row.canClassify}
                                  onCategoryCreated={(created) => {
                                    // Will immediately be followed by onValueChange(created.id); cache already patched
                                    categoriesById.set(created.id, created);
                                  }}
                                  onValueChange={(nextCatId) =>
                                    handleClassifySingle(
                                      row,
                                      nextCatId,
                                      categoriesById.get(nextCatId),
                                    )
                                  }
                                />

                                {row.suggestedCategoryId && row.suggestedCategoryName && (
                                  <button
                                    type="button"
                                    className="h-7 rounded-md border border-emerald-600/40 px-2 py-0 text-[11px] text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-400"
                                    disabled={x.busy || !x.canEdit || !row.canClassify}
                                    onClick={() =>
                                      handleClassifySingle(row, row.suggestedCategoryId!)
                                    }
                                    title="Sugestão baseada no histórico anterior com a mesma descrição"
                                  >
                                    Usar: {row.suggestedCategoryName}
                                  </button>
                                )}

                                <button
                                  type="button"
                                  className="h-7 px-2 py-0 text-[11px]"
                                  disabled={x.busy || !x.canEdit}
                                  onClick={() => {
                                    setRuleEditorSeed(buildRuleSeedFromRow(row, bank));
                                    setRulesDialogOpen(true);
                                  }}
                                  title="Criar regra de classificação a partir deste movimento"
                                >
                                  Regra
                                </button>

                                <button
                                  type="button"
                                  className="h-7 px-2 py-0 text-[11px]"
                                  disabled={x.busy || !x.canEdit || !row.canClassify}
                                  onClick={() => setSplitTarget(row)}
                                >
                                  Ratear
                                </button>

                                <button
                                  type="button"
                                  className="h-7 px-2 py-0 text-[11px]"
                                  disabled={x.busy || !x.canEdit || Boolean(row.closedReason)}
                                  onClick={() => setDetailsTarget(row)}
                                >
                                  Detalhes
                                </button>

                                <button
                                  type="button"
                                  className="h-7 px-2 py-0 text-[11px] text-muted-foreground hover:text-foreground"
                                  disabled={x.busy || !x.canEdit || !row.canIgnore}
                                  onClick={() => setIgnoreTarget(row)}
                                >
                                  Ignorar
                                </button>
                              </>
                            )}

                            {row.isLegacyPendingPost && row.financial && (
                              <>
                                <span className="font-medium text-foreground">
                                  {row.categoryName ?? "Classificado"}
                                  {row.ledgerAccountLabel && (
                                    <span className="font-normal text-muted-foreground">
                                      {" "}
                                      ({row.ledgerAccountLabel})
                                    </span>
                                  )}
                                </span>
                                <span className="text-[11px] text-amber-700 dark:text-amber-400">
                                  · Aguardando contabilização
                                </span>
                                <button
                                  type="button"
                                  className="primary ml-auto h-7 px-2 py-0 text-[11px]"
                                  disabled={x.busy || !x.canEdit || Boolean(row.closedReason)}
                                  onClick={() =>
                                    void x.run(async () => {
                                      await postExistingClassifiedAndReconcile({
                                        entityId: x.e,
                                        ownerId: x.u,
                                        bankTxn: row.bankTxn,
                                        financial: row.financial!,
                                        bankAccount: bank,
                                        categoriesById,
                                        accountsById: x.accountById,
                                        splits: scopedSplits,
                                      });
                                      return {
                                        status: "done" as const,
                                        message: "Movimento contabilizado e conciliado.",
                                      };
                                    })
                                  }
                                >
                                  Contabilizar e conciliar
                                </button>
                                <button
                                  type="button"
                                  className="h-7 px-2 py-0 text-[11px]"
                                  disabled={x.busy || !x.canEdit}
                                  onClick={() => setUndoClassifyTarget(row)}
                                >
                                  Desfazer
                                </button>
                              </>
                            )}

                            {!row.isPending && !row.isLegacyPendingPost && !row.isIgnored && (
                              <>
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                    <span className="font-medium text-foreground">
                                      {row.categoryName ??
                                        row.counterpartAccountLabel ??
                                        row.ledgerAccountLabel ??
                                        "Conciliado com o razão"}
                                    </span>
                                    {(row.counterpartAccountLabel ?? row.ledgerAccountLabel) &&
                                      (row.categoryName ||
                                        row.counterpartAccountLabel !== row.ledgerAccountLabel) && (
                                        <span className="font-normal text-muted-foreground">
                                          ({row.counterpartAccountLabel ?? row.ledgerAccountLabel})
                                        </span>
                                      )}
                                    {!row.categoryName &&
                                      row.counterpartCategoryName &&
                                      (row.counterpartCategoryStatus === "ambiguous_multiple" ||
                                        row.counterpartCategoryStatus === "unmapped") && (
                                        <span className="text-[11px] text-muted-foreground">
                                          · {row.counterpartCategoryName}
                                        </span>
                                      )}
                                    {row.matchMode && (
                                      <span className="text-[11px] text-muted-foreground">
                                        · {matchOriginLabel(row.matchMode)}
                                      </span>
                                    )}
                                  </div>

                                  {(row.matchedEntryDescription || row.matchedEntryMemo) && (
                                    <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                                      <span className="break-words">
                                        Lançamento:{" "}
                                        <span className="text-foreground/90">
                                          {row.matchedEntryDescription ?? row.matchedEntryMemo}
                                        </span>
                                        {row.matchedEntryDescription && row.matchedEntryMemo && (
                                          <span> · {row.matchedEntryMemo}</span>
                                        )}
                                        {row.matchedEntryDate &&
                                          row.matchedEntryDate !== row.bankTxn.txn_date && (
                                            <span> ({formatDate(row.matchedEntryDate)})</span>
                                          )}
                                      </span>
                                      {row.matchedEntryId && (
                                        <Link
                                          to="/lancamentos"
                                          search={{ entryId: row.matchedEntryId }}
                                          className="shrink-0 font-medium text-primary hover:underline"
                                        >
                                          Abrir lançamento
                                        </Link>
                                      )}
                                    </div>
                                  )}

                                  {row.reconciliationWarning && (
                                    <div
                                      role="status"
                                      className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-800 dark:text-amber-300"
                                    >
                                      <AlertTriangle className="h-3 w-3 shrink-0" />
                                      <span>{row.reconciliationWarning}</span>
                                    </div>
                                  )}
                                </div>

                                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                                  <button
                                    type="button"
                                    className="h-7 px-2 py-0 text-[11px]"
                                    disabled={x.busy || !x.canEdit}
                                    onClick={() => {
                                      setRuleEditorSeed(buildRuleSeedFromRow(row, bank));
                                      setRulesDialogOpen(true);
                                    }}
                                    title="Criar regra de classificação a partir deste movimento"
                                  >
                                    Regra
                                  </button>

                                  {row.canUndoClassification && (
                                    <button
                                      type="button"
                                      className="h-7 px-2 py-0 text-[11px] text-destructive hover:text-destructive"
                                      disabled={x.busy || !x.canEdit}
                                      onClick={() => setUndoClassifyTarget(row)}
                                    >
                                      Desfazer classificação
                                    </button>
                                  )}

                                  {!row.canUndoClassification && row.activeMatch && (
                                    <button
                                      type="button"
                                      className="h-7 px-2 py-0 text-[11px]"
                                      disabled={x.busy || !x.canEdit}
                                      onClick={() =>
                                        void x.run(
                                          () => post(row.activeMatch!, true),
                                          "Movimento desconciliado.",
                                          { skipInvalidation: true },
                                        )
                                      }
                                    >
                                      Desconciliar
                                    </button>
                                  )}
                                </div>
                              </>
                            )}

                            {row.isIgnored && row.financial && (
                              <>
                                <span className="text-muted-foreground">
                                  Motivo: {row.financial.ignore_reason || "Ignorado"}
                                </span>
                                <button
                                  type="button"
                                  className="ml-auto h-7 px-2 py-0 text-[11px]"
                                  disabled={x.busy || !x.canEdit}
                                  onClick={() =>
                                    void x.run(
                                      () =>
                                        reopenBankStatement({
                                          entityId: x.e,
                                          financial: row.financial!,
                                        }),
                                      "Movimento reaberto como pendente.",
                                    )
                                  }
                                >
                                  Reabrir
                                </button>
                              </>
                            )}

                            {row.closedReason && (
                              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                                {row.closedReason}
                              </span>
                            )}
                            {row.hasActiveTitlePayment && (
                              <span className="text-[11px] text-muted-foreground">
                                Vinculado a título (reabra o título para alterar)
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {visibleStatementRows.length > pagedStatementRows.length && (
                      <div className="flex items-center justify-between bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                        <span>
                          Mostrando {pagedStatementRows.length} de {visibleStatementRows.length}{" "}
                          item(ns)
                        </span>
                        <button
                          type="button"
                          onClick={() => setStmtLimit((n) => n + DEFAULT_PAGE_SIZE)}
                        >
                          Carregar mais (
                          {Math.min(
                            DEFAULT_PAGE_SIZE,
                            visibleStatementRows.length - pagedStatementRows.length,
                          )}
                          )
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Local Pending-Apply Queue Panel ("Pendentes de aplicação (N)") */}
              {pendingQueue.length > 0 && (
                <section
                  aria-label="Pendentes de aplicação"
                  className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-primary/30 bg-muted/20"
                >
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card/80 px-3 py-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setQueueExpanded((v) => !v)}
                      className="inline-flex min-w-0 items-center gap-1.5 border-0 bg-transparent p-0 font-semibold text-foreground shadow-none hover:bg-transparent hover:text-primary"
                    >
                      <Layers className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                      <span className="truncate tabular-nums">
                        Pendentes de aplicação ({pendingQueue.length})
                      </span>
                      <span className="font-normal tabular-nums text-muted-foreground">
                        · {money(queueTotalCents)}
                      </span>
                      {queueExpanded ? (
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={x.busy}
                        onClick={() => setPendingQueue([])}
                        className="inline-flex h-7 items-center gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                        title="Remover todos os itens da fila e devolvê-los para Pendentes"
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                        Limpar fila
                      </button>
                      <button
                        type="button"
                        className="primary inline-flex h-7 items-center gap-1.5 whitespace-nowrap px-3 text-xs"
                        disabled={x.busy || !x.canEdit}
                        onClick={handleApplyPendingQueue}
                      >
                        <CheckCheck className="size-3.5 shrink-0" aria-hidden="true" />
                        Aplicar tudo ({pendingQueue.length})
                      </button>
                    </div>
                  </div>

                  {queueExpanded && (
                    <div className="max-h-48 overflow-y-auto overscroll-contain divide-y divide-border/50 bg-card/45">
                      {pendingQueue.map((item) => (
                        <div
                          key={item.bankTxnId}
                          className="flex items-start justify-between gap-2.5 px-3 py-2 text-xs hover:bg-muted/30"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="truncate font-medium text-foreground">
                                <span className="mr-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                                  {formatDate(item.txnDate)}
                                </span>
                                {item.description}
                              </span>
                              <span
                                className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${
                                  item.amountCents >= 0
                                    ? "text-emerald-700 dark:text-emerald-400"
                                    : "text-foreground"
                                }`}
                              >
                                {money(item.amountCents)}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] text-muted-foreground">
                              <span className="font-medium text-foreground">
                                {item.categoryName}
                              </span>
                              {item.ledgerAccountLabel && (
                                <span className="font-mono text-[11px] tabular-nums">
                                  ({item.ledgerAccountLabel})
                                </span>
                              )}
                              <span aria-hidden="true">·</span>
                              <span>
                                {item.source === "rule" && item.ruleName
                                  ? `Regra: ${item.ruleName}`
                                  : "Manual"}
                              </span>
                            </div>

                            {item.lastError && (
                              <p role="alert" className="text-[11px] font-medium text-destructive">
                                Erro ao aplicar: {item.lastError}
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            disabled={x.busy}
                            aria-label={`Remover ${item.description} da fila`}
                            onClick={() =>
                              setPendingQueue((prev) => removeQueueItem(prev, item.bankTxnId))
                            }
                            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border-0 bg-transparent p-0 text-muted-foreground shadow-none hover:bg-muted hover:text-foreground"
                            title="Remover da fila e devolver para Pendentes"
                          >
                            <X className="size-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}
            </div>

            {/* RIGHT PANEL: Bank Ledger (unreconciled journal lines) */}
            <div
              role="region"
              aria-label="Razão contábil"
              className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-hidden rounded-2xl border border-border/80 bg-card p-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] xl:col-span-5"
            >
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  Razão contábil ({ledger.length}) · Seleção{" "}
                  <span className="tabular-nums">{money(sumOf(ledger, b))}</span>
                </h2>
              </div>

              <input
                type="search"
                aria-label="Buscar no razão"
                placeholder="Filtrar partidas do razão por histórico ou valor..."
                value={ledgerSearch}
                onChange={(e) => {
                  setLedgerSearch(e.target.value);
                  setLedgerLimit(DEFAULT_PAGE_SIZE);
                }}
                className="h-8 w-full shrink-0 rounded-lg border bg-background px-2.5 text-xs"
              />

              {/* Independent Scrollable Ledger Rows List */}
              <div className="min-h-0 flex-1 max-h-[26rem] overflow-y-auto rounded-xl border border-border/70 bg-background/30 divide-y divide-border/55 xl:max-h-none">
                {visibleLedger.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    Sem partidas pendentes no razão para este período.
                  </div>
                ) : (
                  <>
                    {pagedLedger.map((r) => (
                      <label
                        key={r.id}
                        className={`flex cursor-pointer items-start gap-2 p-2.5 text-xs transition-colors ${
                          b.includes(r.id) ? "bg-primary/5" : "hover:bg-muted/25"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="mt-0.5 shrink-0"
                          checked={b.includes(r.id)}
                          onChange={(e) =>
                            right(e.target.checked ? [...b, r.id] : b.filter((i) => i !== r.id))
                          }
                        />
                        <span className="min-w-0 flex-1 break-words">
                          <span className="mr-1.5 tabular-nums text-muted-foreground">
                            {formatDate(r.date)}
                          </span>
                          {r.name}
                        </span>
                        <b className="ml-auto shrink-0 tabular-nums">{money(r.value)}</b>
                      </label>
                    ))}
                    {visibleLedger.length > pagedLedger.length && (
                      <div className="flex items-center justify-between bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                        <span>
                          Mostrando {pagedLedger.length} de {visibleLedger.length} partida(s)
                        </span>
                        <button
                          type="button"
                          onClick={() => setLedgerLimit((n) => n + DEFAULT_PAGE_SIZE)}
                        >
                          Carregar mais (
                          {Math.min(DEFAULT_PAGE_SIZE, visibleLedger.length - pagedLedger.length)})
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Fixed Compact Manual Reconciliation Footer */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-card px-3.5 py-2 text-xs shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                Dias de tolerância
                <input
                  type="number"
                  min="0"
                  value={days}
                  onChange={(e) => tolerance(+e.target.value)}
                  className="h-8 w-16 rounded-lg border bg-background px-2 text-xs tabular-nums text-foreground"
                />
              </label>
              <button
                type="button"
                onClick={() =>
                  a.length
                    ? suggest(statements, ledger, a, right)
                    : suggest(ledger, statements, b, left)
                }
              >
                Sugerir combinação
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-muted-foreground">
                Diferença{" "}
                <strong
                  className={`tabular-nums ${
                    delta === 0 && (a.length > 0 || b.length > 0)
                      ? "text-emerald-700 dark:text-emerald-400"
                      : "text-foreground"
                  }`}
                >
                  {money(delta)}
                </strong>
              </span>
              <button
                type="button"
                disabled={x.busy || !!delta || !a.length || !b.length}
                className="primary"
                onClick={() =>
                  void x.run(
                    () =>
                      post(
                        record("match", bankDisplayName, x.end, sumOf(statements, a), {
                          bank: a.join(","),
                          ledger: b.join(","),
                          account: bankId,
                        }),
                      ),
                    "Seleção conciliada.",
                    { skipInvalidation: true },
                  )
                }
              >
                Conciliar seleção
              </button>
            </div>
          </div>

          {/* Modal: Histórico (Conciliações realizadas + Lotes automáticos + Relatório) */}
          <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
            <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-4xl">
              <DialogHeader>
                <DialogTitle>Histórico de conciliação — {bankDisplayName}</DialogTitle>
                <DialogDescription>
                  Período fixo: {formatDate(x.start)} a {formatDate(x.end)} · Consulte conciliações
                  realizadas ou desfaça lotes automáticos.
                </DialogDescription>
              </DialogHeader>

              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <div
                  role="tablist"
                  aria-label="Seções do histórico de conciliação"
                  className="inline-flex rounded-lg border border-border/80 bg-muted/40 p-0.5 text-xs"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "matches"}
                    onClick={() => setHistoryTab("matches")}
                    className={`rounded-md px-3 py-1.5 transition-colors tabular-nums ${
                      historyTab === "matches"
                        ? "bg-primary font-medium text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Conciliações realizadas ({done.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={historyTab === "batches"}
                    onClick={() => setHistoryTab("batches")}
                    className={`rounded-md px-3 py-1.5 transition-colors tabular-nums ${
                      historyTab === "batches"
                        ? "bg-primary font-medium text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Lotes automáticos ({activeAutoBatches.length})
                  </button>
                </div>

                {historyTab === "matches" && bulkUnreconcileTotalCount > 0 && (
                  <button
                    type="button"
                    disabled={x.busy || !x.canEdit}
                    onClick={() => {
                      setHistoryOpen(false);
                      setBulkUnreconcileOpen(true);
                    }}
                    className="rounded-lg border border-destructive/40 px-3 py-1.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                  >
                    Desconciliar {hasExtraBulkFilter ? "filtrados" : "todos"} (
                    {bulkUnreconcilePlan?.eligibleMatches.length ?? 0})
                  </button>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {historyTab === "matches" ? (
                  <Grid
                    headers={["Data", "Total", "Contrapartida", "Categoria", "Histórico", "Origem"]}
                    rows={done.map((m) => {
                      const summary = resolveReconciledCounterpart({
                        bankLedgerAccountId: bank?.ledger_account_id ?? null,
                        activeMatch: m,
                        categoriesById,
                        accountsById: x.accountById,
                        journalEntriesById: counterpartDataReady ? allEntriesById : undefined,
                        journalLinesById: counterpartDataReady ? allLinesById : undefined,
                        journalLinesByEntryId: counterpartDataReady ? allLinesByEntryId : undefined,
                      });
                      const historyText = summary.matchedEntryDescription
                        ? summary.matchedEntryMemo
                          ? `${summary.matchedEntryDescription} · ${summary.matchedEntryMemo}`
                          : summary.matchedEntryDescription
                        : (summary.matchedEntryMemo ?? "—");
                      return [
                        formatDate(m.date),
                        m.amount,
                        summary.counterpartAccountLabel ?? "—",
                        summary.counterpartCategoryName ?? "—",
                        historyText,
                        matchOriginLabel(m.data["mode"]),
                      ];
                    })}
                    action={(i) => (
                      <button
                        type="button"
                        disabled={x.busy || !x.canEdit}
                        className="rounded-md border border-border/75 bg-transparent px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground disabled:opacity-50"
                        onClick={() =>
                          void x.run(() => post(done[i]!, true), "Movimento desconciliado.", {
                            skipInvalidation: true,
                          })
                        }
                      >
                        Desconciliar
                      </button>
                    )}
                  />
                ) : (
                  <div className="space-y-4">
                    {activeAutoBatches.length === 0 ? (
                      <div className="rounded-xl border border-border/70 p-6 text-center text-xs text-muted-foreground">
                        Nenhum lote de conciliação automática ativo para esta conta.
                      </div>
                    ) : (
                      <Grid
                        headers={["Período", "Pares ativos", "Volume", "Status"]}
                        rows={activeAutoBatches.map((batch) => [
                          `${formatDate(batch.periodStart)} a ${formatDate(batch.periodEnd)}`,
                          `${batch.activeMatchCount} de ${batch.matchedCount}`,
                          batch.absAmountCents,
                          "Automática",
                        ])}
                        action={(i) => (
                          <button
                            type="button"
                            disabled={x.busy || !x.canEdit}
                            className="rounded-md border border-border/75 bg-transparent px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground disabled:opacity-50"
                            onClick={() => setUndoTargetBatch(activeAutoBatches[i]!)}
                          >
                            Desfazer lote
                          </button>
                        )}
                      />
                    )}

                    {currentBankReport && (
                      <div className="space-y-3 rounded-xl border border-border/80 bg-card p-4 text-xs">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <h3 className="text-sm font-semibold text-foreground">
                              Última execução automática — {currentBankReport.bankName}
                            </h3>
                            <p className="text-xs text-muted-foreground">
                              Regra estrita: mesma data, mesmo valor e mesmo sinal (1:1 exato).
                            </p>
                          </div>
                          {activeReportBatch && (
                            <button
                              type="button"
                              disabled={x.busy || !x.canEdit}
                              className="rounded-lg border border-destructive/40 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                              onClick={() => setUndoTargetBatch(activeReportBatch)}
                            >
                              Desfazer este lote
                            </button>
                          )}
                        </div>

                        <div className="grid gap-3 sm:grid-cols-3">
                          <div className="rounded-lg border p-2.5">
                            <div className="text-muted-foreground">Casados automaticamente</div>
                            <div className="mt-1 text-base font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                              {currentBankReport.matchedCount} par(es)
                            </div>
                            <div className="tabular-nums text-muted-foreground">
                              Volume: {money(currentBankReport.totalMatchedAbsCents)}
                            </div>
                          </div>
                          <div className="rounded-lg border p-2.5">
                            <div className="text-muted-foreground">Pendentes no extrato</div>
                            <div className="mt-1 text-base font-semibold tabular-nums">
                              {currentBankReport.planSnapshot.pendingStatements.length}
                            </div>
                            <div className="text-muted-foreground">
                              {currentBankReport.planSnapshot.countsByReason.ambiguousStatements}{" "}
                              repetido(s) ·{" "}
                              {currentBankReport.planSnapshot.countsByReason.unmatchedStatements}{" "}
                              sem par
                              {currentBankReport.planSnapshot.countsByReason.closedStatements > 0
                                ? ` · ${currentBankReport.planSnapshot.countsByReason.closedStatements} período encerrado`
                                : ""}
                            </div>
                          </div>
                          <div className="rounded-lg border p-2.5">
                            <div className="text-muted-foreground">Pendentes no razão</div>
                            <div className="mt-1 text-base font-semibold tabular-nums">
                              {currentBankReport.planSnapshot.pendingLedger.length}
                            </div>
                            <div className="text-muted-foreground">
                              {currentBankReport.planSnapshot.countsByReason.ambiguousLedger}{" "}
                              repetido(s) ·{" "}
                              {currentBankReport.planSnapshot.countsByReason.unmatchedLedger} sem
                              par
                              {currentBankReport.planSnapshot.countsByReason.closedLedger > 0
                                ? ` · ${currentBankReport.planSnapshot.countsByReason.closedLedger} período encerrado`
                                : ""}
                            </div>
                          </div>
                        </div>

                        {(currentBankReport.planSnapshot.pendingStatements.length > 0 ||
                          currentBankReport.planSnapshot.pendingLedger.length > 0) && (
                          <div className="grid gap-3 md:grid-cols-2">
                            <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border p-2.5">
                              <div className="font-semibold">
                                Extrato pendente (
                                {currentBankReport.planSnapshot.pendingStatements.length})
                              </div>
                              {currentBankReport.planSnapshot.pendingStatements.length === 0 ? (
                                <div className="text-muted-foreground">
                                  Sem pendências no extrato.
                                </div>
                              ) : (
                                currentBankReport.planSnapshot.pendingStatements.map((p) => (
                                  <div
                                    key={p.item.id}
                                    className="space-y-0.5 border-b pb-1.5 last:border-b-0"
                                  >
                                    <div className="flex justify-between gap-2">
                                      <span className="truncate">
                                        {formatDate(p.item.date)} · {p.item.name}
                                      </span>
                                      <b className="shrink-0 tabular-nums">
                                        {money(p.item.valueCents)}
                                      </b>
                                    </div>
                                    <div className="text-[11px] text-amber-700 dark:text-amber-400">
                                      Motivo: {p.reasonLabel}
                                    </div>
                                  </div>
                                ))
                              )}
                            </div>

                            <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border p-2.5">
                              <div className="font-semibold">
                                Razão pendente (
                                {currentBankReport.planSnapshot.pendingLedger.length})
                              </div>
                              {currentBankReport.planSnapshot.pendingLedger.length === 0 ? (
                                <div className="text-muted-foreground">
                                  Sem pendências no razão.
                                </div>
                              ) : (
                                currentBankReport.planSnapshot.pendingLedger.map((p) => (
                                  <div
                                    key={p.item.id}
                                    className="space-y-0.5 border-b pb-1.5 last:border-b-0"
                                  >
                                    <div className="flex justify-between gap-2">
                                      <span className="truncate">
                                        {formatDate(p.item.date)} · {p.item.name}
                                      </span>
                                      <b className="shrink-0 tabular-nums">
                                        {money(p.item.valueCents)}
                                      </b>
                                    </div>
                                    <div className="text-[11px] text-amber-700 dark:text-amber-400">
                                      Motivo: {p.reasonLabel}
                                    </div>
                                  </div>
                                ))
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </DialogContent>
          </Dialog>

          {/* Dialogs */}
          <ReconciliationRulesDialog
            open={rulesDialogOpen}
            x={x}
            bank={bank}
            pendingRows={pendingStatementRows}
            initialEditorSeed={ruleEditorSeed}
            onClose={() => {
              setRulesDialogOpen(false);
              setRuleEditorSeed(null);
            }}
            onOpenQuickCategory={(cb) => setQuickCatCallback(() => cb)}
            onRequestPreview={(singleId) =>
              setRulePreviewRequest({
                singleRuleId: singleId,
                targetIds: a.length > 0 ? [...a] : null,
              })
            }
            onRuleSaved={handleRuleSavedInReconciliation}
          />

          <RulePreviewDialog
            open={rulePreviewRequest !== null}
            bankName={bankDisplayName}
            preview={activeRulePreview}
            ruleLabel={rulePreviewLabel}
            selectionScoped={Boolean(rulePreviewRequest?.targetIds)}
            busy={x.busy}
            progress={batchProgress}
            onClose={() => setRulePreviewRequest(null)}
            onConfirm={handleConfirmRulePreview}
          />

          <QuickCategoryDialog
            open={quickCatCallback !== null}
            x={x}
            onClose={() => setQuickCatCallback(null)}
            onCreated={(newId) => {
              const cb = quickCatCallback;
              setQuickCatCallback(null);
              cb?.(newId);
            }}
          />

          <SplitStatementDialog
            open={splitTarget !== null}
            x={x}
            row={splitTarget}
            onClose={() => setSplitTarget(null)}
            onOpenQuickCategory={(cb) => setQuickCatCallback(() => cb)}
            onConfirm={handleConfirmSplit}
          />

          <EditStatementDetailsDialog
            open={detailsTarget !== null}
            x={x}
            row={detailsTarget}
            onClose={() => setDetailsTarget(null)}
            onSave={({ row, competenceDate, description, contactId, reference, notes }) => {
              void x
                .run(
                  () =>
                    updateStatementDetails({
                      entityId: x.e,
                      ownerId: x.u,
                      bankTxn: row.bankTxn,
                      competenceDate,
                      description,
                      contactId,
                      reference,
                      notes,
                    }),
                  "Detalhes do movimento salvos.",
                )
                .then((status) => {
                  if (status === "done") setDetailsTarget(null);
                });
            }}
          />

          <ManualTransactionDialog
            open={manualOpen}
            x={x}
            bank={bank}
            onClose={() => setManualOpen(false)}
            onOpenQuickCategory={(cb) => setQuickCatCallback(() => cb)}
          />

          <BulkUnreconcileDialog
            open={bulkUnreconcileOpen}
            bankName={bankDisplayName}
            periodStart={x.start}
            periodEnd={x.end}
            filterSummary={bulkUnreconcileFilterSummary}
            plan={bulkUnreconcilePlan}
            busy={x.busy}
            canEdit={x.canEdit}
            progress={bulkUnreconcileProgress}
            onClose={() => setBulkUnreconcileOpen(false)}
            onConfirm={handleConfirmBulkUnreconcile}
          />

          <PromptDialog
            open={ignoreTarget !== null}
            title="Ignorar movimento do extrato"
            description={
              ignoreTarget
                ? `${formatDate(ignoreTarget.bankTxn.txn_date)} · ${ignoreTarget.description} · ${money(ignoreTarget.amountCents)}`
                : undefined
            }
            label="Motivo para ignorar"
            placeholder="Ex.: Lançamento duplicado no banco / ajuste informativo"
            required
            confirmLabel="Ignorar movimento"
            busy={x.busy}
            onCancel={() => setIgnoreTarget(null)}
            onConfirm={(reason) => {
              const target = ignoreTarget;
              if (!target) return;
              void x
                .run(
                  () =>
                    ignoreBankStatement({
                      entityId: x.e,
                      ownerId: x.u,
                      bankTxn: target.bankTxn,
                      reason,
                    }),
                  "Movimento marcado como ignorado.",
                )
                .then((status) => {
                  if (status === "done") {
                    setIgnoreTarget(null);
                    left((prev) => prev.filter((id) => id !== target.bankTxn.id));
                  }
                });
            }}
          />

          <ConfirmDialog
            open={undoClassifyTarget !== null}
            title="Desfazer classificação e excluir lançamento"
            description={
              undoClassifyTarget
                ? undoPreviewPlan && !undoPreviewPlan.canUndo
                  ? (undoPreviewPlan.blockers[0]?.message ??
                    "Esta ação está bloqueada por integridade contábil.")
                  : `Esta ação desfará a conciliação e excluirá definitivamente ${
                      undoPreviewPlan?.targetEntryIds.length
                        ? `${undoPreviewPlan.targetEntryIds.length} lançamento(s) contábil(is) gerado(s)`
                        : "a classificação"
                    } de "${undoClassifyTarget.description}" (${money(undoClassifyTarget.amountCents)})${
                      undoPreviewPlan?.isTransfer
                        ? ", reabrindo também o outro lado da transferência"
                        : ""
                    }. O movimento voltará para Pendentes no extrato.`
                : ""
            }
            confirmLabel="Excluir lançamento e desfazer"
            destructive
            busy={x.busy}
            onCancel={() => setUndoClassifyTarget(null)}
            onConfirm={() => {
              if (undoPreviewPlan && !undoPreviewPlan.canUndo) {
                toast.error(
                  undoPreviewPlan.blockers[0]?.message ??
                    "Ação bloqueada por integridade contábil.",
                );
                setUndoClassifyTarget(null);
                return;
              }
              handleConfirmUndoClassification();
            }}
          />
        </>
      )}

      <ConfirmDialog
        open={undoTargetBatch !== null}
        title="Desfazer conciliação automática em lote"
        description={
          undoTargetBatch
            ? `Esta ação reabrirá ${undoTargetBatch.activeMatchCount} par(es) conciliado(s) automaticamente em ${undoTargetBatch.bankName} (${formatDate(undoTargetBatch.periodStart)} a ${formatDate(undoTargetBatch.periodEnd)}), devolvendo os itens para pendente.`
            : ""
        }
        confirmLabel="Desfazer lote"
        destructive
        busy={x.busy}
        onCancel={() => setUndoTargetBatch(null)}
        onConfirm={handleConfirmUndoAutoBatch}
      />

      <ConfirmDialog
        open={confirmLeaveBankOpen}
        title="Sair com itens pendentes de aplicação?"
        description={`Há ${pendingQueue.length} item(ns) na fila "Pendentes de aplicação" que ainda não foram gravados no banco. Se trocar de conta agora, a fila ficará salva localmente para ${bankDisplayName} neste período até você retornar.`}
        confirmLabel="Sair (manter fila salva)"
        cancelLabel="Continuar na conciliação"
        busy={x.busy}
        onCancel={() => setConfirmLeaveBankOpen(false)}
        onConfirm={confirmAndLeaveBankWorkspace}
      />

      <RouteLeaveGuard
        active={pendingQueue.length > 0}
        queueCount={pendingQueue.length}
        busy={x.busy}
      />
    </div>
  );
}
