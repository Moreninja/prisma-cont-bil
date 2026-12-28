import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { usePeriod } from "@/hooks/use-period";
import { useAccounts, useBankAccounts, useCategories } from "@/hooks/use-cadastros";
import {
  useFinancialSplitsByTxnIds,
  useFinancialTransactionsScoped,
  useJournalEntriesByAccountScoped,
  useJournalEntriesInRange,
  useJournalEntriesInfinite,
  useJournalEntryLinesByEntryIds,
  type JournalEntry,
} from "@/hooks/use-financeiro";
import { compareCodes } from "@/lib/accounts";
import {
  createJournalEntryWithLines,
  postDraftJournalEntry,
  updateDraftJournalEntry,
} from "@/integrations/firebase/accounting-db";
import { controlRef, listControlsByKinds, type Control } from "@/integrations/firebase/controls";
import { readControlsFromMirror } from "@/integrations/firebase/mirror-reads";
import { DEFAULT_PAGE_SIZE } from "@/integrations/firebase/query-utils";
import {
  invalidateLedgerDerivedCaches,
  patchJournalCounterpartInCache,
} from "@/lib/query-cache-patch";
import {
  createFirestoreJournalDeletionStore,
  deleteJournalEntriesPermanently,
  evaluateJournalEntriesDeletion,
  JournalDeletionBlockedError,
  type JournalDeletionAnalysis,
  type JournalDeletionProgress,
} from "@/integrations/firebase/journal-delete";
import {
  executeBatchJournalEdit,
  executeSingleJournalEdit,
  undoBatchJournalEdit,
} from "@/integrations/firebase/journal-edit";
import {
  loadJournalGridPreferences,
  saveJournalGridPreferences,
} from "@/integrations/firebase/journal-grid-prefs";
import {
  buildJournalEntryDisplayRows,
  validateJournalEntryLines,
  type DraftJournalLine,
} from "@/lib/accounting";
import { cents } from "@/lib/posting";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import {
  buildSingleJournalEditPlan,
  inspectEntryReconciliationLocks,
  type JournalEditLineInput,
  type JournalEntryEditSnapshot,
  type SingleJournalEditPlan,
} from "@/lib/journal-batch-edit";
import {
  areJournalGridPrefsEqual,
  DEFAULT_JOURNAL_GRID_PREFS,
  isDefaultJournalGridPrefs,
  JOURNAL_GRID_COLUMN_META,
  moveColumnOrder,
  nextSortState,
  readLocalJournalGridPrefs,
  reorderColumnOrder,
  sortJournalEntriesForGrid,
  writeLocalJournalGridPrefs,
  type JournalGridColumnId,
  type JournalGridPreferences,
  type JournalGridSortSummary,
} from "@/lib/journal-grid-prefs";
import { formatDate, formatMoney, friendlyError, parseMoneyInput } from "@/lib/format";
import { QueryErrorState } from "@/components/query-error-state";
import { PeriodFilterBar } from "@/components/period-filter-bar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AccountCombobox } from "@/components/account-combobox";
import { EditCounterpartDialog } from "@/components/edit-counterpart-dialog";
import { JournalViewDialog } from "@/components/journal-view-dialog";
import { JournalBatchEditDialog } from "@/components/journal-batch-edit-dialog";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns3,
  CopyPlus,
  Eye,
  GripVertical,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";

const PAGE_SIZE = DEFAULT_PAGE_SIZE;
const RECONCILIATION_LOCK_KINDS = ["match", "lock", "account_match", "internal_lock"] as const;

const ORIGIN_LABEL: Record<JournalEntry["origin"], string> = {
  manual: "Manual",
  financial: "Financeiro",
  transfer: "Transferência",
  opening: "Abertura",
  closing: "Encerramento",
  adjustment: "Ajuste",
  reversal: "Legado",
};

const STATUS_META: Record<
  JournalEntry["status"],
  { label: string; variant: "default" | "secondary" | "outline" | "destructive" }
> = {
  draft: { label: "Rascunho", variant: "outline" },
  posted: { label: "Contabilizado", variant: "default" },
  reversed: { label: "Anulado (legado)", variant: "secondary" },
};

interface LineDraftRow {
  key: string;
  lineId: string | null;
  account_id: string;
  debit: string;
  credit: string;
  memo: string;
  contact_id: string | null;
  currency: string | null;
}

interface EntryFormState {
  id: string | null;
  editingStatus: "draft" | "posted";
  fromTemplate?: boolean;
  entryDate: string;
  description: string;
  lines: LineDraftRow[];
}

interface LastBatchUndoState {
  batchId: string;
  beforeSnapshots: JournalEntryEditSnapshot[];
  updatedCount: number;
  fieldLabels: string[];
}

function todayYmd(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function JournalEntriesPage({ initialEntryId }: { initialEntryId?: string | undefined }) {
  const { user } = useAuth();
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();

  // Filters
  const [search, setSearch] = useState("");
  const [originFilter, setOriginFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [accountFilter, setAccountFilter] = useState("all");
  const [accountVisibleLimit, setAccountVisibleLimit] = useState(PAGE_SIZE);
  const period = usePeriod(entity.id);
  const [focusedEntryId, setFocusedEntryId] = useState<string | null>(initialEntryId ?? null);

  // 6B — Column order + row sorting preferences (persisted in Firestore per user/entity)
  const [gridPrefs, setGridPrefs] = useState<JournalGridPreferences>(
    () =>
      (user?.uid ? readLocalJournalGridPrefs(user.uid, entity.id) : null) ??
      DEFAULT_JOURNAL_GRID_PREFS,
  );
  const lastSavedPrefsRef = useRef<JournalGridPreferences>(gridPrefs);
  const [draggedColId, setDraggedColId] = useState<JournalGridColumnId | null>(null);
  const [dragOverColId, setDragOverColId] = useState<JournalGridColumnId | null>(null);
  const [expandedEntryIds, setExpandedEntryIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    let active = true;
    if (!entity.id || !user?.uid) {
      setGridPrefs(DEFAULT_JOURNAL_GRID_PREFS);
      lastSavedPrefsRef.current = DEFAULT_JOURNAL_GRID_PREFS;
      return () => {
        active = false;
      };
    }

    const cached = readLocalJournalGridPrefs(user.uid, entity.id);
    if (cached) {
      setGridPrefs(cached);
      lastSavedPrefsRef.current = cached;
    } else {
      setGridPrefs(DEFAULT_JOURNAL_GRID_PREFS);
      lastSavedPrefsRef.current = DEFAULT_JOURNAL_GRID_PREFS;
    }

    void loadJournalGridPreferences(entity.id, user.uid).then((loaded) => {
      if (!active) return;
      setGridPrefs(loaded);
      lastSavedPrefsRef.current = loaded;
    });

    return () => {
      active = false;
    };
  }, [entity.id, user?.uid]);

  const commitGridPrefs = useCallback(
    (next: JournalGridPreferences) => {
      setGridPrefs(next);
      if (!entity.id || !user?.uid) return;
      writeLocalJournalGridPrefs(user.uid, entity.id, next);
      if (areJournalGridPrefsEqual(next, lastSavedPrefsRef.current)) return;
      lastSavedPrefsRef.current = next;
      void saveJournalGridPreferences(entity.id, user.uid, next).then((res) => {
        lastSavedPrefsRef.current = res.prefs;
      });
    },
    [entity.id, user?.uid],
  );

  const isAccountFiltered = !focusedEntryId && accountFilter !== "all";
  const hasSearchQuery = search.trim().length > 0;
  const isFullPeriodSearch = !focusedEntryId && !isAccountFiltered && hasSearchQuery;

  const queryScope = useMemo(
    () => ({
      startDate: period.start,
      endDate: period.end,
      status: statusFilter !== "all" ? (statusFilter as JournalEntry["status"]) : undefined,
      origin: originFilter !== "all" ? (originFilter as JournalEntry["origin"]) : undefined,
    }),
    [period.start, period.end, statusFilter, originFilter],
  );

  const {
    data: pagedEntries,
    isLoading: pagedLoading,
    isError: pagedError,
    error: pagedErr,
    refetch: refetchPaged,
    hasNextPage: pagedHasNextPage,
    fetchNextPage: fetchPagedNextPage,
    isFetchingNextPage: pagedFetchingNext,
  } = useJournalEntriesInfinite(entity.id, queryScope, {
    pageSize: PAGE_SIZE,
    enabled: !focusedEntryId && !isAccountFiltered && !isFullPeriodSearch,
  });

  const {
    data: searchPeriodEntries = [],
    isLoading: searchPeriodLoading,
    isError: searchPeriodError,
    error: searchPeriodErr,
    refetch: refetchSearchPeriod,
  } = useJournalEntriesInRange(entity.id, queryScope, {
    enabled: isFullPeriodSearch,
  });

  const {
    data: accountFilteredEntries = [],
    isLoading: accountEntriesLoading,
    isError: accountEntriesError,
    error: accountEntriesErr,
    refetch: refetchAccountEntries,
  } = useJournalEntriesByAccountScoped(entity.id, accountFilter, queryScope, {
    enabled: isAccountFiltered,
  });

  // Single-document lookup when opening a specific ?entryId=... link
  const focusedEntryQuery = useQuery<JournalEntry[]>({
    queryKey: ["journal-entry-single", entity.id, focusedEntryId ?? ""],
    enabled: Boolean(entity.id) && Boolean(focusedEntryId),
    queryFn: async () => {
      if (!focusedEntryId) return [];
      const snap = await getDoc(doc(db, "entities", entity.id, "journal_entries", focusedEntryId));
      if (!snap.exists()) return [];
      const d = snap.data();
      const ts = (v: unknown): string => {
        if (!v) return new Date().toISOString();
        if (typeof v === "string") return v;
        if (typeof (v as { toDate?: () => Date }).toDate === "function") {
          return (v as { toDate: () => Date }).toDate().toISOString();
        }
        return new Date().toISOString();
      };
      return [
        {
          id: snap.id,
          entity_id: entity.id,
          entry_date: String(d["entryDate"] ?? ""),
          origin: (d["origin"] ?? "manual") as JournalEntry["origin"],
          description: String(d["description"] ?? ""),
          status: (d["status"] ?? "draft") as JournalEntry["status"],
          total_debit: Number(d["totalDebit"] ?? 0),
          total_credit: Number(d["totalCredit"] ?? 0),
          financial_transaction_id: (d["financialTransactionId"] as string | null) ?? null,
          idempotency_key: (d["idempotencyKey"] as string | null) ?? null,
          reversal_of: (d["reversalOf"] as string | null) ?? null,
          reversed_by: (d["reversedBy"] as string | null) ?? null,
          created_at: ts(d["createdAt"]),
          updated_at: ts(d["updatedAt"]),
        },
      ];
    },
  });

  const entries = useMemo(() => {
    if (focusedEntryId) return focusedEntryQuery.data ?? [];
    if (isAccountFiltered) return accountFilteredEntries;
    if (isFullPeriodSearch) return searchPeriodEntries;
    return pagedEntries?.pages.flatMap((p) => p.items) ?? [];
  }, [
    focusedEntryId,
    focusedEntryQuery.data,
    isAccountFiltered,
    accountFilteredEntries,
    isFullPeriodSearch,
    searchPeriodEntries,
    pagedEntries,
  ]);

  const serverTotalCount = focusedEntryId
    ? entries.length
    : isAccountFiltered
      ? accountFilteredEntries.length
      : isFullPeriodSearch
        ? searchPeriodEntries.length
        : (pagedEntries?.pages[0]?.totalCount ?? null);

  const loadedEntryIds = useMemo(() => entries.map((e) => e.id), [entries]);
  const isLoading = focusedEntryId
    ? focusedEntryQuery.isLoading
    : isAccountFiltered
      ? accountEntriesLoading
      : isFullPeriodSearch
        ? searchPeriodLoading
        : pagedLoading;
  const isError = focusedEntryId
    ? focusedEntryQuery.isError
    : isAccountFiltered
      ? accountEntriesError
      : isFullPeriodSearch
        ? searchPeriodError
        : pagedError;
  const error = focusedEntryId
    ? focusedEntryQuery.error
    : isAccountFiltered
      ? accountEntriesErr
      : isFullPeriodSearch
        ? searchPeriodErr
        : pagedErr;
  const refetch = focusedEntryId
    ? focusedEntryQuery.refetch
    : isAccountFiltered
      ? refetchAccountEntries
      : isFullPeriodSearch
        ? refetchSearchPeriod
        : refetchPaged;

  const {
    data: allLines = [],
    isLoading: linesQueryLoading,
    isError: linesError,
    error: linesErr,
    refetch: refetchLines,
  } = useJournalEntryLinesByEntryIds(entity.id, loadedEntryIds, {
    enabled: loadedEntryIds.length > 0,
  });
  const linesLoading = loadedEntryIds.length > 0 && linesQueryLoading;

  const { data: accounts = [] } = useAccounts(entity.id);
  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);

  // Mirror-first reconciliation lock controls (0 Firestore reads when mirror is warm)
  const { data: reconciliationControls = [] } = useQuery<Control[]>({
    queryKey: ["controls-by-kinds", entity.id, "journal-locks"],
    enabled: Boolean(entity.id) && Boolean(user?.uid),
    staleTime: 2 * 60 * 1000,
    queryFn: async () => {
      if (!user?.uid) return [];
      const fromMirror = await readControlsFromMirror(
        user.uid,
        entity.id,
        RECONCILIATION_LOCK_KINDS,
      );
      if (fromMirror !== null) return fromMirror;
      return listControlsByKinds(entity.id, user.uid, RECONCILIATION_LOCK_KINDS);
    },
  });

  // Lightweight 1-document read for closed period lock (cached 10m; avoids reading all controls)
  const { data: closedPeriodDate = null } = useQuery({
    queryKey: ["period-lock", entity.id],
    enabled: Boolean(entity.id),
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const snap = await getDoc(controlRef(entity.id, "period"));
      if (!snap.exists()) return null;
      const d = String((snap.data() as Record<string, unknown>)["date"] ?? "");
      return d || null;
    },
  });

  const hasLinkedFinancial = useMemo(
    () => entries.some((e) => e.origin === "financial" || Boolean(e.financial_transaction_id)),
    [entries],
  );
  const finScope = useMemo(
    () => ({ startDate: period.start, endDate: period.end }),
    [period.start, period.end],
  );
  const { data: financialTxns = [] } = useFinancialTransactionsScoped(entity.id, finScope, {
    enabled: hasLinkedFinancial,
  });
  const splitTxnIds = useMemo(
    () => financialTxns.filter((t) => t.has_splits).map((t) => t.id),
    [financialTxns],
  );
  const { data: financialSplits = [] } = useFinancialSplitsByTxnIds(entity.id, splitTxnIds, {
    enabled: splitTxnIds.length > 0,
  });

  // Multi-selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  // Dialogs
  const [form, setForm] = useState<EntryFormState | null>(null);
  const [viewEntryId, setViewEntryId] = useState<string | null>(null);
  const [batchEditOpen, setBatchEditOpen] = useState(false);
  const [batchEditBusy, setBatchEditBusy] = useState(false);
  const [lastBatchUndo, setLastBatchUndo] = useState<LastBatchUndoState | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [counterpartEntryId, setCounterpartEntryId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [postingEntryId, setPostingEntryId] = useState<string | null>(null);
  const [savingMode, setSavingMode] = useState<"draft" | "post" | "edit-posted" | null>(null);

  // Unified Permanent Deletion Dialog (individual or bulk)
  const [deleteDialogIds, setDeleteDialogIds] = useState<string[] | null>(null);
  const [deleteAnalysis, setDeleteAnalysis] = useState<JournalDeletionAnalysis | null>(null);
  const [analyzingDelete, setAnalyzingDelete] = useState(false);
  const [deleteAnalyzeError, setDeleteAnalyzeError] = useState<string | null>(null);
  const [deleteConfirmWord, setDeleteConfirmWord] = useState("");
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<JournalDeletionProgress | null>(null);
  const [deleteRunError, setDeleteRunError] = useState<string | null>(null);

  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const categoryByLedgerAccountId = useMemo(() => {
    const map = new Map<string, (typeof categories)[number]>();
    for (const c of categories) {
      if (!map.has(c.ledger_account_id) || c.is_active) {
        map.set(c.ledger_account_id, c);
      }
    }
    return map;
  }, [categories]);

  const financialTxnById = useMemo(
    () => new Map(financialTxns.map((t) => [t.id, t])),
    [financialTxns],
  );
  const financialTxnByEntryId = useMemo(() => {
    const map = new Map<string, (typeof financialTxns)[number]>();
    for (const t of financialTxns) {
      if (t.journal_entry_id) map.set(t.journal_entry_id, t);
    }
    return map;
  }, [financialTxns]);

  const splitsByTxnId = useMemo(() => {
    const map = new Map<string, typeof financialSplits>();
    for (const s of financialSplits) {
      const list = map.get(s.financial_transaction_id) ?? [];
      list.push(s);
      map.set(s.financial_transaction_id, list);
    }
    return map;
  }, [financialSplits]);

  const entryById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);

  const analyticActiveAccounts = useMemo(
    () =>
      accounts
        .filter((a) => a.account_type === "analytic" && a.is_active)
        .sort((a, b) => compareCodes(a.code, b.code)),
    [accounts],
  );

  const filterAnalyticAccounts = useMemo(
    () =>
      accounts
        .filter((a) => a.account_type === "analytic")
        .sort((a, b) => compareCodes(a.code, b.code))
        .map((a) => ({
          ...a,
          description: a.is_active ? a.description : `${a.description} (inativa)`,
        })),
    [accounts],
  );

  const linesByEntryId = useMemo(() => {
    const map = new Map<string, typeof allLines>();
    for (const line of allLines) {
      const list = map.get(line.entry_id) ?? [];
      list.push(line);
      map.set(line.entry_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.line_no - b.line_no);
    }
    return map;
  }, [allLines]);

  const displayByEntryId = useMemo(() => {
    const map = new Map<
      string,
      ReturnType<typeof buildJournalEntryDisplayRows> & {
        linkedTxn: (typeof financialTxns)[number] | null;
      }
    >();
    for (const entry of entries) {
      const entryLines = linesByEntryId.get(entry.id) ?? [];
      const pairedOrig = entry.reversal_of ? entryById.get(entry.reversal_of) : undefined;
      const txnId = entry.financial_transaction_id ?? pairedOrig?.financial_transaction_id ?? null;
      const linkedTxn =
        (txnId ? financialTxnById.get(txnId) : undefined) ??
        financialTxnByEntryId.get(entry.id) ??
        null;
      const linkedSplits = linkedTxn ? (splitsByTxnId.get(linkedTxn.id) ?? []) : [];
      const built = buildJournalEntryDisplayRows({
        origin: entry.origin,
        lines: entryLines,
        linkedTxn,
        linkedSplits,
        categoriesById: categoryById,
        categoryByLedgerAccountId,
        fallbackCurrency: entity.functionalCurrency,
      });
      map.set(entry.id, { ...built, linkedTxn });
    }
    return map;
  }, [
    entries,
    linesByEntryId,
    entryById,
    financialTxnById,
    financialTxnByEntryId,
    splitsByTxnId,
    categoryById,
    categoryByLedgerAccountId,
    entity.functionalCurrency,
  ]);

  const locksByEntryId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof inspectEntryReconciliationLocks>>();
    for (const entry of entries) {
      const entryLines = linesByEntryId.get(entry.id) ?? [];
      const linkedTxn = displayByEntryId.get(entry.id)?.linkedTxn ?? null;
      map.set(
        entry.id,
        inspectEntryReconciliationLocks({
          entry,
          lines: entryLines,
          linkedTxn,
          bankAccounts,
          controls: reconciliationControls,
        }),
      );
    }
    return map;
  }, [entries, linesByEntryId, displayByEntryId, bankAccounts, reconciliationControls]);

  const gridSummaryByEntryId = useMemo(() => {
    const map = new Map<
      string,
      JournalGridSortSummary & {
        debitExtraCount: number;
        creditExtraCount: number;
        lineCount: number;
      }
    >();
    for (const entry of entries) {
      const entryLines = linesByEntryId.get(entry.id) ?? [];
      const debitLines = entryLines.filter((l) => cents(l.debit) > 0);
      const creditLines = entryLines.filter((l) => cents(l.credit) > 0);
      const firstDebit = debitLines[0] ? accountById.get(debitLines[0].account_id) : undefined;
      const firstCredit = creditLines[0] ? accountById.get(creditLines[0].account_id) : undefined;
      const linkedTxn = displayByEntryId.get(entry.id)?.linkedTxn ?? null;

      map.set(entry.id, {
        debitCode: firstDebit?.code ?? "",
        debitLabel: firstDebit
          ? `${firstDebit.code} · ${firstDebit.description}`
          : (debitLines[0]?.account_id ?? "—"),
        creditCode: firstCredit?.code ?? "",
        creditLabel: firstCredit
          ? `${firstCredit.code} · ${firstCredit.description}`
          : (creditLines[0]?.account_id ?? "—"),
        history: linkedTxn?.description || entry.description,
        debitExtraCount: Math.max(0, debitLines.length - 1),
        creditExtraCount: Math.max(0, creditLines.length - 1),
        lineCount: entryLines.length,
      });
    }
    return map;
  }, [entries, linesByEntryId, accountById, displayByEntryId]);

  const filtered = useMemo(() => {
    const compiled = compileSearchQuery(search);
    return entries.filter((entry) => {
      if (focusedEntryId) return entry.id === focusedEntryId;
      if (originFilter !== "all" && entry.origin !== originFilter) return false;
      if (statusFilter !== "all" && entry.status !== statusFilter) return false;
      if (entry.entry_date < period.start || entry.entry_date > period.end) return false;

      const entryLines = linesByEntryId.get(entry.id) ?? [];
      if (accountFilter !== "all" && !entryLines.some((l) => l.account_id === accountFilter)) {
        return false;
      }

      if (!compiled.raw) return true;
      const display = displayByEntryId.get(entry.id);
      const lineText = entryLines
        .map((l) => {
          const acc = accountById.get(l.account_id);
          return `${acc?.code ?? ""} ${acc?.description ?? ""} ${l.memo ?? ""}`;
        })
        .join(" ");
      const displayText = (display?.rows ?? [])
        .map((r) => `${r.categoryName ?? ""} ${r.reference ?? ""}`)
        .join(" ");
      const debitCents = entryLines.filter((l) => l.debit > 0).map((l) => cents(l.debit));
      const creditCents = entryLines.filter((l) => l.credit > 0).map((l) => cents(l.credit));

      return matchesSearchQuery(compiled, {
        text: `${formatDate(entry.entry_date)} ${entry.description} ${ORIGIN_LABEL[entry.origin]} ${lineText} ${displayText}`,
        unsignedCents: [cents(entry.total_debit), cents(entry.total_credit)],
        debitCents,
        creditCents,
      });
    });
  }, [
    entries,
    focusedEntryId,
    originFilter,
    statusFilter,
    accountFilter,
    period.start,
    period.end,
    search,
    linesByEntryId,
    displayByEntryId,
    accountById,
  ]);

  const sortedFiltered = useMemo(
    () =>
      sortJournalEntriesForGrid(
        filtered,
        gridSummaryByEntryId,
        gridPrefs.sortBy,
        gridPrefs.sortDir,
      ),
    [filtered, gridSummaryByEntryId, gridPrefs.sortBy, gridPrefs.sortDir],
  );

  const summary = useMemo(() => {
    let postedCount = 0;
    let totalDebit = 0;
    let totalCredit = 0;
    for (const e of sortedFiltered) {
      if (e.status === "posted") postedCount++;
      totalDebit += e.total_debit;
      totalCredit += e.total_credit;
    }
    return {
      totalCount: sortedFiltered.length,
      postedCount,
      totalDebit,
      totalCredit,
    };
  }, [sortedFiltered]);

  const isLocalSliced = isAccountFiltered || isFullPeriodSearch;
  const pageItems = useMemo(
    () => (isLocalSliced ? sortedFiltered.slice(0, accountVisibleLimit) : sortedFiltered),
    [isLocalSliced, sortedFiltered, accountVisibleLimit],
  );
  const hasNextPage = focusedEntryId
    ? false
    : isLocalSliced
      ? accountVisibleLimit < sortedFiltered.length
      : Boolean(pagedHasNextPage);
  const isFetchingNextPage = isLocalSliced ? false : pagedFetchingNext;
  const loadMoreEntries = () => {
    if (isLocalSliced) {
      setAccountVisibleLimit((prev) => prev + PAGE_SIZE);
    } else {
      void fetchPagedNextPage();
    }
  };

  // Selection restricted to currently filtered entries so hidden items are never modified unexpectedly
  const visibleSelectedEntries = useMemo(
    () => sortedFiltered.filter((e) => selectedIds.has(e.id)),
    [sortedFiltered, selectedIds],
  );
  const visibleSelectedIds = useMemo(
    () => visibleSelectedEntries.map((e) => e.id),
    [visibleSelectedEntries],
  );
  const selectedTotalValueCents = useMemo(
    () => visibleSelectedEntries.reduce((acc, e) => acc + cents(e.total_debit), 0),
    [visibleSelectedEntries],
  );
  const allPageSelected = pageItems.length > 0 && pageItems.every((e) => selectedIds.has(e.id));
  const somePageSelected = pageItems.some((e) => selectedIds.has(e.id)) && !allPageSelected;
  const allFilteredSelected =
    sortedFiltered.length > 0 && visibleSelectedIds.length === sortedFiltered.length;

  function toggleEntrySelection(entryId: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }

  function togglePageSelection(checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of pageItems) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  }

  function selectAllFiltered() {
    setSelectedIds(new Set(sortedFiltered.map((e) => e.id)));
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  function toggleRowExpand(entryId: string) {
    setExpandedEntryIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }

  async function refreshAll() {
    await invalidateLedgerDerivedCaches(queryClient, entity.id, [
      "journal-entry-single",
      "controls",
      "controls-by-kinds",
    ]);
  }

  async function loadDeleteAnalysis(ids: string[]) {
    if (!user) return;
    setAnalyzingDelete(true);
    setDeleteAnalyzeError(null);
    setDeleteAnalysis(null);
    try {
      const store = createFirestoreJournalDeletionStore(entity.id, user.uid);
      const dataset = await store.loadDataset(ids);
      setDeleteAnalysis(evaluateJournalEntriesDeletion(dataset));
    } catch (err) {
      setDeleteAnalyzeError(
        friendlyError(err, "Não foi possível analisar os lançamentos selecionados."),
      );
    } finally {
      setAnalyzingDelete(false);
    }
  }

  function openDeleteDialog(ids: string[]) {
    if (ids.length === 0) return;
    setDeleteDialogIds(ids);
    setDeleteConfirmWord("");
    setDeleteProgress(null);
    setDeleteRunError(null);
    void loadDeleteAnalysis(ids);
  }

  function closeDeleteDialog() {
    if (deletingBusy) return;
    setDeleteDialogIds(null);
    setDeleteAnalysis(null);
    setDeleteAnalyzeError(null);
    setDeleteConfirmWord("");
    setDeleteProgress(null);
    setDeleteRunError(null);
  }

  async function handleConfirmDeleteEntries() {
    if (!user || !deleteDialogIds || !deleteAnalysis) return;
    if (deleteAnalysis.blockers.length > 0) return;
    if (deleteAnalysis.requiresStrongConfirmation && deleteConfirmWord.trim() !== "EXCLUIR") {
      toast.error('Digite "EXCLUIR" em maiúsculas para confirmar.');
      return;
    }

    setDeletingBusy(true);
    setDeleteRunError(null);
    try {
      const deletedTargetIds = new Set(deleteAnalysis.targetEntries.map((e) => e.id));
      const result = await deleteJournalEntriesPermanently(entity.id, user.uid, deleteDialogIds, {
        onProgress: (p) => setDeleteProgress(p),
      });
      await refreshAll();
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of deletedTargetIds) next.delete(id);
        return next;
      });
      if (focusedEntryId && deletedTargetIds.has(focusedEntryId)) {
        setFocusedEntryId(null);
      }

      const parts: string[] = [
        `${result.deletedEntriesCount} lançamento(s) excluído(s) definitivamente`,
      ];
      if (result.returnedMovementsCount > 0) {
        parts.push(`${result.returnedMovementsCount} movimentação(ões) devolvida(s) para pendente`);
      }
      if (result.deletedDirectMovementsCount > 0) {
        parts.push(`${result.deletedDirectMovementsCount} baixa(s) direta(s) excluída(s)`);
      }
      if (result.unlinkedTitlesCount > 0) {
        parts.push(`${result.unlinkedTitlesCount} título(s) desvinculado(s)`);
      }
      toast.success(`${parts.join(", ")}.`);
      setDeleteDialogIds(null);
      setDeleteAnalysis(null);
      setDeleteProgress(null);
    } catch (err) {
      await refreshAll();
      if (err instanceof JournalDeletionBlockedError) {
        setDeleteRunError(err.message);
        await loadDeleteAnalysis(deleteDialogIds);
      } else {
        const message = friendlyError(
          err,
          "A exclusão foi interrompida antes de concluir. Você pode tentar novamente para remover os lançamentos restantes.",
        );
        setDeleteRunError(message);
        toast.error(message);
        await loadDeleteAnalysis(deleteDialogIds);
      }
    } finally {
      setDeletingBusy(false);
    }
  }

  function openNewEntry() {
    const now = Date.now();
    setForm({
      id: null,
      editingStatus: "draft",
      entryDate: todayYmd(),
      description: "",
      lines: [
        {
          key: `l1_${now}`,
          lineId: null,
          account_id: "",
          debit: "",
          credit: "",
          memo: "",
          contact_id: null,
          currency: entity.functionalCurrency,
        },
        {
          key: `l2_${now}`,
          lineId: null,
          account_id: "",
          debit: "",
          credit: "",
          memo: "",
          contact_id: null,
          currency: entity.functionalCurrency,
        },
      ],
    });
  }

  function openNewFromEntry(entry: JournalEntry) {
    const now = Date.now();
    const entryLines = linesByEntryId.get(entry.id) ?? [];
    setForm({
      id: null,
      editingStatus: "draft",
      fromTemplate: true,
      entryDate: entry.entry_date || todayYmd(),
      description: entry.description,
      lines:
        entryLines.length >= 2
          ? entryLines.map((l, idx) => ({
              key: `clone_${now}_${idx}`,
              lineId: null,
              account_id: l.account_id,
              debit: l.debit > 0 ? l.debit.toFixed(2).replace(".", ",") : "",
              credit: l.credit > 0 ? l.credit.toFixed(2).replace(".", ",") : "",
              memo: l.memo ?? "",
              contact_id: l.contact_id ?? null,
              currency: l.currency ?? entity.functionalCurrency,
            }))
          : [
              {
                key: `clone_${now}_1`,
                lineId: null,
                account_id: "",
                debit: "",
                credit: "",
                memo: "",
                contact_id: null,
                currency: entity.functionalCurrency,
              },
              {
                key: `clone_${now}_2`,
                lineId: null,
                account_id: "",
                debit: "",
                credit: "",
                memo: "",
                contact_id: null,
                currency: entity.functionalCurrency,
              },
            ],
    });
  }

  function openEditEntry(entry: JournalEntry) {
    if (!canEdit) {
      toast.error("Seu perfil não possui permissão para editar lançamentos.");
      return;
    }
    if (entry.status === "reversed" || entry.origin === "reversal") {
      toast.error("Lançamentos anulados (legado) não podem ser editados.");
      return;
    }
    if (entry.origin === "transfer") {
      toast.error("Lançamentos de transferência interna não podem ser editados diretamente.");
      return;
    }
    if (closedPeriodDate && entry.entry_date <= closedPeriodDate) {
      toast.error(
        `Período fechado até ${formatDate(closedPeriodDate)}. Reabra o período para editar.`,
      );
      return;
    }
    const entryLines = linesByEntryId.get(entry.id) ?? [];
    setForm({
      id: entry.id,
      editingStatus: entry.status === "posted" ? "posted" : "draft",
      entryDate: entry.entry_date,
      description: entry.description,
      lines:
        entryLines.length >= 2
          ? entryLines.map((l) => ({
              key: l.id,
              lineId: l.id,
              account_id: l.account_id,
              debit: l.debit > 0 ? l.debit.toFixed(2).replace(".", ",") : "",
              credit: l.credit > 0 ? l.credit.toFixed(2).replace(".", ",") : "",
              memo: l.memo ?? "",
              contact_id: l.contact_id ?? null,
              currency: l.currency ?? entity.functionalCurrency,
            }))
          : [
              {
                key: `e1_${Date.now()}`,
                lineId: null,
                account_id: "",
                debit: "",
                credit: "",
                memo: "",
                contact_id: null,
                currency: entity.functionalCurrency,
              },
              {
                key: `e2_${Date.now()}`,
                lineId: null,
                account_id: "",
                debit: "",
                credit: "",
                memo: "",
                contact_id: null,
                currency: entity.functionalCurrency,
              },
            ],
    });
  }

  const editingTargetEntry = useMemo(
    () => (form?.id ? (entryById.get(form.id) ?? null) : null),
    [form?.id, entryById],
  );
  const editingTargetLocks = useMemo(
    () => (form?.id ? (locksByEntryId.get(form.id) ?? null) : null),
    [form?.id, locksByEntryId],
  );

  const parsedFormCheck = useMemo(() => {
    if (!form) return null;
    const draftLines: DraftJournalLine[] = form.lines.map((row) => {
      const d = parseMoneyInput(row.debit);
      const c = parseMoneyInput(row.credit);
      return {
        account_id: row.account_id,
        debit: d !== null ? Number(d) : 0,
        credit: c !== null ? Number(c) : 0,
        memo: row.memo.trim() || null,
        contact_id: row.contact_id ?? null,
        currency: row.currency ?? entity.functionalCurrency,
      };
    });
    const check = validateJournalEntryLines(draftLines, accountById);
    const linesStructurallyValid =
      draftLines.length >= 2 &&
      draftLines.every((l) => {
        const acc = accountById.get(l.account_id);
        const xor = (l.debit > 0 && l.credit === 0) || (l.credit > 0 && l.debit === 0);
        return Boolean(acc && acc.account_type === "analytic" && acc.is_active && xor);
      });

    // Live 5B plan check when editing a posted entry
    let postedEditPlan: ReturnType<typeof buildSingleJournalEditPlan> | null = null;
    if (form.id && form.editingStatus === "posted" && editingTargetEntry) {
      const editLines: JournalEditLineInput[] = form.lines.map((row) => {
        const d = parseMoneyInput(row.debit);
        const c = parseMoneyInput(row.credit);
        return {
          lineId: row.lineId,
          account_id: row.account_id,
          debitCents: d !== null ? cents(Number(d)) : 0,
          creditCents: c !== null ? cents(Number(c)) : 0,
          memo: row.memo.trim() || null,
          contact_id: row.contact_id ?? null,
          currency: row.currency ?? entity.functionalCurrency,
        };
      });
      postedEditPlan = buildSingleJournalEditPlan({
        entry: editingTargetEntry,
        existingLines: linesByEntryId.get(editingTargetEntry.id) ?? [],
        nextDate: form.entryDate,
        nextDescription: form.description,
        nextLines: editLines,
        accountsById: accountById,
        bankAccounts,
        linkedTxn: displayByEntryId.get(editingTargetEntry.id)?.linkedTxn ?? null,
        controls: reconciliationControls,
        closedPeriodDate,
        canEdit,
        currency: entity.functionalCurrency,
      });
    }

    return { draftLines, check, linesStructurallyValid, postedEditPlan };
  }, [
    form,
    accountById,
    entity.functionalCurrency,
    editingTargetEntry,
    linesByEntryId,
    bankAccounts,
    displayByEntryId,
    reconciliationControls,
    closedPeriodDate,
    canEdit,
  ]);

  async function handleSaveEntry(postImmediately: boolean) {
    if (!form || !parsedFormCheck || !user) return;
    if (!form.entryDate) {
      toast.error("Informe a data do lançamento.");
      return;
    }
    if (!form.description.trim()) {
      toast.error("Informe o histórico/descrição do lançamento.");
      return;
    }

    // 5B — Full posted entry edit (Data, Devedora, Credora, Valor, Histórico)
    if (form.id && form.editingStatus === "posted") {
      const planRes = parsedFormCheck.postedEditPlan;
      if (!planRes || !planRes.ok) {
        toast.error(planRes?.error ?? "Não foi possível validar a edição do lançamento.");
        return;
      }
      setBusy(true);
      setSavingMode("edit-posted");
      try {
        await executeSingleJournalEdit(entity.id, user.uid, planRes.plan);
        await refreshAll();
        toast.success(`Lançamento atualizado (${planRes.plan.changedFields.join(", ")}).`);
        setForm(null);
      } catch (err) {
        toast.error(friendlyError(err, "Erro ao atualizar lançamento contabilizado."));
      } finally {
        setBusy(false);
        setSavingMode(null);
      }
      return;
    }

    if (postImmediately && !parsedFormCheck.check.valid) {
      toast.error(parsedFormCheck.check.error ?? "Lançamento desequilibrado.");
      return;
    }
    if (!postImmediately && !parsedFormCheck.linesStructurallyValid) {
      toast.error(
        "Para salvar rascunho, preencha contas analíticas ativas e somente Débito ou Crédito positivo em cada partida.",
      );
      return;
    }

    setBusy(true);
    setSavingMode(postImmediately ? "post" : "draft");
    try {
      if (form.id) {
        await updateDraftJournalEntry(entity.id, user.uid, form.id, allLines, {
          entryDate: form.entryDate,
          description: form.description,
          lines: parsedFormCheck.draftLines,
          accountsById: accountById,
          postNow: postImmediately,
        });
        toast.success(postImmediately ? "Lançamento contabilizado." : "Rascunho atualizado.");
      } else {
        await createJournalEntryWithLines(entity.id, user.uid, {
          entryDate: form.entryDate,
          description: form.description,
          origin: "manual",
          lines: parsedFormCheck.draftLines,
          accountsById: accountById,
          postImmediately,
        });
        toast.success(postImmediately ? "Lançamento contabilizado." : "Rascunho salvo.");
      }
      await refreshAll();
      setForm(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao salvar lançamento contábil."));
    } finally {
      setBusy(false);
      setSavingMode(null);
    }
  }

  async function handleConfirmBatchEdit(
    plans: readonly SingleJournalEditPlan[],
    fieldLabels: readonly string[],
  ) {
    if (!user || plans.length === 0) return;
    setBatchEditBusy(true);
    try {
      const res = await executeBatchJournalEdit(entity.id, user.uid, plans, fieldLabels);
      await refreshAll();
      if (res.updatedEntryIds.length > 0) {
        setLastBatchUndo({
          batchId: res.batchId,
          beforeSnapshots: res.beforeSnapshots,
          updatedCount: res.updatedEntryIds.length,
          fieldLabels: [...fieldLabels],
        });
      }
      setBatchEditOpen(false);
      clearSelection();
      if (res.failed.length === 0) {
        toast.success(
          `${res.updatedEntryIds.length} lançamento(s) atualizado(s) em lote (${fieldLabels.join(", ")}).`,
        );
      } else {
        toast.warning(
          `${res.updatedEntryIds.length} atualizado(s) e ${res.failed.length} não puderam ser alterados: ${res.failed[0]?.reason ?? ""}`,
        );
      }
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao aplicar edição em lote."));
    } finally {
      setBatchEditBusy(false);
    }
  }

  async function handleUndoLastBatchEdit() {
    if (!user || !lastBatchUndo) return;
    setUndoBusy(true);
    try {
      const res = await undoBatchJournalEdit(
        entity.id,
        user.uid,
        lastBatchUndo.batchId,
        lastBatchUndo.beforeSnapshots,
        entryById,
        linesByEntryId,
      );
      await refreshAll();
      setLastBatchUndo(null);
      if (res.failed.length === 0) {
        toast.success(
          `Edição em lote desfeita (${res.restoredCount} lançamento(s) restaurado(s)).`,
        );
      } else {
        toast.warning(
          `${res.restoredCount} restaurado(s) e ${res.failed.length} com pendência ao desfazer.`,
        );
      }
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível desfazer a edição em lote."));
    } finally {
      setUndoBusy(false);
    }
  }

  async function handlePostDraft(entry: JournalEntry) {
    const entryLines = linesByEntryId.get(entry.id) ?? [];
    setBusy(true);
    setPostingEntryId(entry.id);
    try {
      await postDraftJournalEntry(entity.id, entry, entryLines, accountById);
      await refreshAll();
      toast.success("Lançamento confirmado e contabilizado.");
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao confirmar lançamento."));
    } finally {
      setBusy(false);
      setPostingEntryId(null);
    }
  }

  // Viewed entry data for read-only Consultar modal
  const viewEntry = viewEntryId ? (entryById.get(viewEntryId) ?? null) : null;
  const viewEntryLines = viewEntryId ? (linesByEntryId.get(viewEntryId) ?? []) : [];
  const viewEntryLocks = viewEntryId ? (locksByEntryId.get(viewEntryId) ?? null) : null;
  const viewReconciliationBadges = useMemo(() => {
    if (!viewEntryLocks) return [] as string[];
    const list: string[] = [];
    if (viewEntryLocks.hasBankReconciliation) list.push("Conciliado (Bancária)");
    if (viewEntryLocks.hasInternalReconciliation) list.push("Conciliado (D×C)");
    return list;
  }, [viewEntryLocks]);

  const prefsCustomized = !isDefaultJournalGridPrefs(gridPrefs);

  function handleSortColumn(colId: JournalGridColumnId) {
    const nextSort = nextSortState({ sortBy: gridPrefs.sortBy, sortDir: gridPrefs.sortDir }, colId);
    commitGridPrefs({
      ...gridPrefs,
      sortBy: nextSort.sortBy,
      sortDir: nextSort.sortDir,
    });
  }

  function handleColumnDrop(targetCol: JournalGridColumnId) {
    if (!draggedColId || draggedColId === targetCol) {
      setDraggedColId(null);
      setDragOverColId(null);
      return;
    }
    const nextOrder = reorderColumnOrder(gridPrefs.columnOrder, draggedColId, targetCol);
    commitGridPrefs({ ...gridPrefs, columnOrder: nextOrder });
    setDraggedColId(null);
    setDragOverColId(null);
  }

  function renderCellContent(colId: JournalGridColumnId, entry: JournalEntry) {
    const info = gridSummaryByEntryId.get(entry.id);
    const locks = locksByEntryId.get(entry.id);
    const statusMeta = STATUS_META[entry.status];
    const isCompound = (info?.lineCount ?? 0) > 2;
    const isExpanded = expandedEntryIds.has(entry.id);

    if (colId === "date") {
      return (
        <span className="font-mono text-xs font-medium tabular-nums whitespace-nowrap text-foreground">
          {formatDate(entry.entry_date)}
        </span>
      );
    }

    if (colId === "debitAccount") {
      return (
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="truncate text-xs text-foreground" title={info?.debitLabel ?? "—"}>
            {info?.debitLabel ?? "—"}
          </span>
          {(info?.debitExtraCount ?? 0) > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleRowExpand(entry.id);
              }}
              className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/20"
              title="Expandir partidas"
            >
              +{info!.debitExtraCount}
            </button>
          )}
        </div>
      );
    }

    if (colId === "creditAccount") {
      return (
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="truncate text-xs text-foreground" title={info?.creditLabel ?? "—"}>
            {info?.creditLabel ?? "—"}
          </span>
          {(info?.creditExtraCount ?? 0) > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleRowExpand(entry.id);
              }}
              className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary hover:bg-primary/20"
              title="Expandir partidas"
            >
              +{info!.creditExtraCount}
            </button>
          )}
        </div>
      );
    }

    if (colId === "amount") {
      return (
        <div className="text-right font-mono text-xs font-semibold tabular-nums whitespace-nowrap text-foreground">
          {formatMoney(entry.total_debit, entity.functionalCurrency)}
        </div>
      );
    }

    // history
    const titleText = info?.history ?? entry.description;
    return (
      <div className="flex items-center gap-1.5 min-w-0">
        {isCompound && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleRowExpand(entry.id);
            }}
            aria-label={isExpanded ? "Recolher partidas" : "Expandir partidas"}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {isExpanded ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
          </button>
        )}
        <span className="truncate text-xs text-foreground" title={titleText}>
          {titleText}
        </span>
        {entry.status !== "posted" && (
          <Badge variant={statusMeta.variant} className="h-4.5 px-1.5 text-[10px] shrink-0">
            {statusMeta.label}
          </Badge>
        )}
        {entry.origin === "transfer" && (
          <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] shrink-0">
            Transferência
          </Badge>
        )}
        {(locks?.hasBankReconciliation || locks?.hasInternalReconciliation) && (
          <span
            className="inline-flex shrink-0 items-center text-muted-foreground"
            title={
              locks.hasBankReconciliation && locks.hasInternalReconciliation
                ? "Conciliado (Bancária e D×C)"
                : locks.hasBankReconciliation
                  ? "Conciliado (Bancária)"
                  : "Conciliado (D×C)"
            }
          >
            <Lock className="size-3" aria-hidden="true" />
          </span>
        )}
      </div>
    );
  }

  const totalTableColumns = gridPrefs.columnOrder.length + (canEdit ? 2 : 1);

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
            Lançamentos Contábeis
          </h1>
          <p className="text-sm text-muted-foreground">
            Grade de lançamentos contábeis de partidas dobradas (Débito = Crédito), com consulta,
            edição individual, edição em lote e ordenação personalizada.
          </p>
        </div>
        {canEdit && (
          <Button size="sm" onClick={openNewEntry} disabled={analyticActiveAccounts.length < 2}>
            <Plus className="mr-1.5 size-4" />
            Lançar novo
          </Button>
        )}
      </div>

      {focusedEntryId && (
        <Card className="border-primary/40 bg-primary/5">
          <CardContent className="flex items-center justify-between gap-3 py-2.5 text-xs">
            <span>Exibindo o lançamento vinculado à movimentação selecionada.</span>
            <Button variant="outline" size="sm" onClick={() => setFocusedEntryId(null)}>
              Mostrar todos os lançamentos
            </Button>
          </CardContent>
        </Card>
      )}

      {lastBatchUndo && (
        <Card className="border-emerald-500/40 bg-emerald-500/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
            <div className="flex items-center gap-2 text-foreground">
              <CheckCircle2 className="size-4 text-emerald-600 shrink-0" aria-hidden="true" />
              <span>
                Edição em lote concluída em <strong>{lastBatchUndo.updatedCount}</strong>{" "}
                lançamento(s) ({lastBatchUndo.fieldLabels.join(", ")}).
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={undoBusy}
                onClick={() => void handleUndoLastBatchEdit()}
              >
                {undoBusy ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Undo2 className="size-3.5" aria-hidden="true" />
                )}
                Desfazer edição em lote
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                disabled={undoBusy}
                aria-label="Dispensar aviso de edição em lote"
                onClick={() => setLastBatchUndo(null)}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Lançamentos no filtro</p>
            <p className="text-xl font-semibold tabular-nums">{summary.totalCount}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Contabilizados ativos</p>
            <p className="text-xl font-semibold tabular-nums">{summary.postedCount}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Total de Débitos</p>
            <p className="text-xl font-semibold tabular-nums">
              {formatMoney(summary.totalDebit, entity.functionalCurrency)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Total de Créditos</p>
            <p className="text-xl font-semibold tabular-nums">
              {formatMoney(summary.totalCredit, entity.functionalCurrency)}
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="pt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setAccountVisibleLimit(PAGE_SIZE);
                }}
                placeholder="Buscar histórico, conta, código, categoria, referência ou valor (ex.: 4.000,00)..."
                className="pl-8"
              />
            </div>
            <Select value={originFilter} onValueChange={setOriginFilter}>
              <SelectTrigger className="w-[155px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Origem: Todas</SelectItem>
                <SelectItem value="financial">Financeiro</SelectItem>
                <SelectItem value="transfer">Transferência</SelectItem>
                <SelectItem value="manual">Manual</SelectItem>
                <SelectItem value="opening">Abertura</SelectItem>
                <SelectItem value="adjustment">Ajuste</SelectItem>
                <SelectItem value="closing">Encerramento</SelectItem>
              </SelectContent>
            </Select>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="w-[155px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Status: Todos</SelectItem>
                <SelectItem value="posted">Contabilizado</SelectItem>
                <SelectItem value="draft">Rascunho</SelectItem>
              </SelectContent>
            </Select>
            <AccountCombobox
              accounts={filterAnalyticAccounts}
              value={accountFilter}
              onValueChange={(nextAccount) => {
                setAccountFilter(nextAccount);
                setAccountVisibleLimit(PAGE_SIZE);
              }}
              clearOption={{ value: "all", label: "Todas as contas analíticas" }}
              placeholder="Filtrar por conta..."
              allowCreate={false}
              className="w-[260px]"
            />
            <PeriodFilterBar
              variant="toolbar"
              startInput={period.startInput}
              endInput={period.endInput}
              dateError={period.dateError}
              activePreset={period.activePreset}
              onStartChange={period.setStart}
              onEndChange={period.setEnd}
              onApplyPreset={period.applyPreset}
              onRestoreValid={period.restoreValid}
            />

            {/* Accessible Columns Order & Reset Menu (6B) */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" size="sm" className="h-9 gap-1.5 text-xs">
                  <Columns3 className="size-3.5" aria-hidden="true" />
                  Colunas
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuLabel className="text-xs">
                  Ordem das colunas (ou arraste no cabeçalho)
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {gridPrefs.columnOrder.map((colId, idx) => (
                  <div
                    key={colId}
                    className="flex items-center justify-between gap-2 px-2 py-1 text-xs"
                  >
                    <span className="font-medium text-foreground">
                      {idx + 1}. {JOURNAL_GRID_COLUMN_META[colId].label}
                    </span>
                    <div className="flex items-center gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        disabled={idx === 0}
                        aria-label={`Mover coluna ${JOURNAL_GRID_COLUMN_META[colId].label} para esquerda`}
                        onClick={() =>
                          commitGridPrefs({
                            ...gridPrefs,
                            columnOrder: moveColumnOrder(gridPrefs.columnOrder, colId, -1),
                          })
                        }
                      >
                        <ArrowLeft className="size-3" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        disabled={idx === gridPrefs.columnOrder.length - 1}
                        aria-label={`Mover coluna ${JOURNAL_GRID_COLUMN_META[colId].label} para direita`}
                        onClick={() =>
                          commitGridPrefs({
                            ...gridPrefs,
                            columnOrder: moveColumnOrder(gridPrefs.columnOrder, colId, 1),
                          })
                        }
                      >
                        <ArrowRight className="size-3" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!prefsCustomized}
                  onSelect={() => commitGridPrefs(DEFAULT_JOURNAL_GRID_PREFS)}
                >
                  <RotateCcw className="mr-2 size-3.5" aria-hidden="true" />
                  Restaurar padrão
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {prefsCustomized && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-9 gap-1.5 px-2.5 text-xs text-muted-foreground"
                onClick={() => commitGridPrefs(DEFAULT_JOURNAL_GRID_PREFS)}
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                Restaurar padrão
              </Button>
            )}
          </div>

          {/* Bulk selection toolbar: Edição em lote (5B) + Excluir selecionados */}
          {canEdit && visibleSelectedIds.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/35 bg-primary/5 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="tabular-nums text-foreground">
                  {visibleSelectedIds.length} lançamento(s) selecionado(s)
                </strong>
                <span className="text-muted-foreground">·</span>
                <span className="tabular-nums text-muted-foreground">
                  Valor total:{" "}
                  <strong className="text-foreground">
                    {formatMoney(selectedTotalValueCents / 100, entity.functionalCurrency)}
                  </strong>
                </span>
                {!allFilteredSelected && sortedFiltered.length > visibleSelectedIds.length && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs"
                    onClick={selectAllFiltered}
                  >
                    Selecionar todos os {sortedFiltered.length} do filtro
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={busy || deletingBusy || batchEditBusy}
                  onClick={clearSelection}
                >
                  Limpar seleção
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5 px-2.5 text-xs"
                  disabled={busy || deletingBusy || batchEditBusy}
                  onClick={() => setBatchEditOpen(true)}
                >
                  <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                  Editar em lote ({visibleSelectedIds.length})
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="h-7 gap-1.5 px-2.5 text-xs"
                  disabled={busy || deletingBusy || batchEditBusy}
                  onClick={() => openDeleteDialog(visibleSelectedIds)}
                >
                  <Trash2 className="size-3.5" />
                  Excluir selecionados ({visibleSelectedIds.length})
                </Button>
              </div>
            </div>
          )}

          {isLoading || linesLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Carregando lançamentos contábeis...
            </div>
          ) : isError || linesError ? (
            <QueryErrorState
              error={error ?? linesErr}
              title="Não foi possível carregar os lançamentos contábeis"
              onRetry={() => {
                void refetch();
                void refetchLines();
              }}
            />
          ) : pageItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <BookOpen className="size-8 text-muted-foreground/60" />
              <p className="text-sm font-medium">Nenhum lançamento encontrado</p>
              <p className="max-w-md text-xs text-muted-foreground">
                Contabilize movimentações em Movimentações Financeiras ou registre um lançamento
                manual de partidas dobradas.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Mercury Tabular Grid */}
              <div className="overflow-x-auto rounded-xl border border-border/80">
                <table className="w-full min-w-[920px] border-collapse text-left text-xs">
                  <thead className="bg-muted/40 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    <tr>
                      {canEdit && (
                        <th className="w-10 border-b border-border/70 px-3 py-2.5 text-center">
                          <Checkbox
                            checked={
                              allPageSelected ? true : somePageSelected ? "indeterminate" : false
                            }
                            onCheckedChange={(checked) => togglePageSelection(Boolean(checked))}
                            aria-label="Selecionar todos os lançamentos desta página"
                          />
                        </th>
                      )}

                      {gridPrefs.columnOrder.map((colId) => {
                        const meta = JOURNAL_GRID_COLUMN_META[colId];
                        const isSorted = gridPrefs.sortBy === colId && gridPrefs.sortDir !== null;
                        const ariaSort = isSorted
                          ? gridPrefs.sortDir === "asc"
                            ? "ascending"
                            : "descending"
                          : "none";
                        const isDropTarget =
                          dragOverColId === colId &&
                          draggedColId !== null &&
                          draggedColId !== colId;

                        const widthClass =
                          colId === "date"
                            ? "w-[108px]"
                            : colId === "amount"
                              ? "w-[132px]"
                              : colId === "history"
                                ? "min-w-[230px]"
                                : "min-w-[185px]";

                        return (
                          <th
                            key={colId}
                            scope="col"
                            aria-sort={ariaSort}
                            draggable
                            onDragStart={(e) => {
                              setDraggedColId(colId);
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", colId);
                            }}
                            onDragOver={(e) => {
                              e.preventDefault();
                              if (dragOverColId !== colId) setDragOverColId(colId);
                            }}
                            onDragLeave={() => {
                              if (dragOverColId === colId) setDragOverColId(null);
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              handleColumnDrop(colId);
                            }}
                            onDragEnd={() => {
                              setDraggedColId(null);
                              setDragOverColId(null);
                            }}
                            className={`border-b border-border/70 px-3 py-2.5 select-none transition-colors ${widthClass} ${
                              meta.align === "right" ? "text-right" : "text-left"
                            } ${isDropTarget ? "bg-primary/10 ring-1 ring-inset ring-primary/50" : ""}`}
                          >
                            <div
                              className={`inline-flex items-center gap-1 ${
                                meta.align === "right" ? "justify-end" : "justify-start"
                              }`}
                            >
                              <GripVertical
                                className="size-3 shrink-0 cursor-grab text-muted-foreground/60"
                                aria-hidden="true"
                              />
                              <button
                                type="button"
                                onClick={() => handleSortColumn(colId)}
                                className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-foreground"
                                title={`Ordenar por ${meta.label} (arraste para reordenar coluna)`}
                              >
                                <span>{meta.label}</span>
                                {isSorted ? (
                                  gridPrefs.sortDir === "asc" ? (
                                    <ArrowUp className="size-3 text-primary" aria-hidden="true" />
                                  ) : (
                                    <ArrowDown className="size-3 text-primary" aria-hidden="true" />
                                  )
                                ) : (
                                  <ArrowUpDown className="size-3 opacity-45" aria-hidden="true" />
                                )}
                              </button>
                            </div>
                          </th>
                        );
                      })}

                      <th className="w-[108px] border-b border-border/70 px-3 py-2.5 text-right">
                        Ações
                      </th>
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-border/60 bg-card">
                    {pageItems.map((entry) => {
                      const isSelected = selectedIds.has(entry.id);
                      const isExpanded = expandedEntryIds.has(entry.id);
                      const entryLines = linesByEntryId.get(entry.id) ?? [];
                      const isEditable =
                        canEdit && entry.status !== "reversed" && entry.origin !== "transfer";
                      const isPostingThis = postingEntryId === entry.id;

                      return (
                        <Fragment key={entry.id}>
                          <tr
                            onDoubleClick={() => setViewEntryId(entry.id)}
                            className={`transition-colors hover:bg-muted/30 ${
                              isSelected ? "bg-primary/5" : ""
                            } ${entry.status === "reversed" ? "opacity-70" : ""}`}
                          >
                            {canEdit && (
                              <td className="px-3 py-2.5 text-center align-middle">
                                <Checkbox
                                  checked={isSelected}
                                  onCheckedChange={(checked) =>
                                    toggleEntrySelection(entry.id, Boolean(checked))
                                  }
                                  aria-label={`Selecionar lançamento ${entry.description}`}
                                />
                              </td>
                            )}

                            {gridPrefs.columnOrder.map((colId) => (
                              <td
                                key={colId}
                                className={`max-w-[260px] px-3 py-2.5 align-middle ${
                                  JOURNAL_GRID_COLUMN_META[colId].align === "right"
                                    ? "text-right"
                                    : "text-left"
                                }`}
                              >
                                {renderCellContent(colId, entry)}
                              </td>
                            ))}

                            <td className="px-2.5 py-2 text-right align-middle whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-0.5">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="size-7 text-muted-foreground hover:text-foreground"
                                  aria-label={`Consultar lançamento ${entry.description}`}
                                  title="Consultar"
                                  onClick={() => setViewEntryId(entry.id)}
                                >
                                  <Eye className="size-3.5" aria-hidden="true" />
                                </Button>

                                {isEditable && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="size-7 text-muted-foreground hover:text-foreground"
                                    aria-label={`Editar lançamento ${entry.description}`}
                                    title="Editar"
                                    disabled={busy || deletingBusy}
                                    onClick={() => openEditEntry(entry)}
                                  >
                                    <Pencil className="size-3.5" aria-hidden="true" />
                                  </Button>
                                )}

                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon"
                                      className="size-7 text-muted-foreground hover:text-foreground"
                                      aria-label={`Mais ações para ${entry.description}`}
                                      disabled={busy || deletingBusy}
                                    >
                                      {isPostingThis ? (
                                        <Loader2
                                          className="size-3.5 animate-spin"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <MoreHorizontal className="size-3.5" aria-hidden="true" />
                                      )}
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end" className="w-52">
                                    <DropdownMenuItem onSelect={() => setViewEntryId(entry.id)}>
                                      <Eye className="mr-2 size-3.5" aria-hidden="true" />
                                      Consultar
                                    </DropdownMenuItem>

                                    {isEditable && (
                                      <DropdownMenuItem onSelect={() => openEditEntry(entry)}>
                                        <Pencil className="mr-2 size-3.5" aria-hidden="true" />
                                        Editar lançamento
                                      </DropdownMenuItem>
                                    )}

                                    {canEdit && entry.status === "draft" && (
                                      <DropdownMenuItem
                                        onSelect={() => void handlePostDraft(entry)}
                                      >
                                        <CheckCircle2
                                          className="mr-2 size-3.5 text-emerald-600"
                                          aria-hidden="true"
                                        />
                                        Contabilizar rascunho
                                      </DropdownMenuItem>
                                    )}

                                    {canEdit &&
                                      entry.status === "posted" &&
                                      entry.origin !== "transfer" && (
                                        <DropdownMenuItem
                                          onSelect={() => {
                                            if (
                                              closedPeriodDate &&
                                              entry.entry_date <= closedPeriodDate
                                            ) {
                                              toast.error(
                                                `Período fechado até ${formatDate(closedPeriodDate)}. Reabra o período para editar a contrapartida.`,
                                              );
                                              return;
                                            }
                                            setCounterpartEntryId(entry.id);
                                          }}
                                        >
                                          <SlidersHorizontal
                                            className="mr-2 size-3.5"
                                            aria-hidden="true"
                                          />
                                          Editar contrapartida e categoria
                                        </DropdownMenuItem>
                                      )}

                                    {canEdit && (
                                      <DropdownMenuItem onSelect={() => openNewFromEntry(entry)}>
                                        <CopyPlus className="mr-2 size-3.5" aria-hidden="true" />
                                        Novo a partir desse
                                      </DropdownMenuItem>
                                    )}

                                    {canEdit && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem
                                          className="text-destructive focus:text-destructive"
                                          onSelect={() => openDeleteDialog([entry.id])}
                                        >
                                          <Trash2 className="mr-2 size-3.5" aria-hidden="true" />
                                          Excluir definitivamente
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            </td>
                          </tr>

                          {/* Inline compound-entry lines drawer */}
                          {isExpanded && entryLines.length > 0 && (
                            <tr className="bg-muted/20">
                              <td colSpan={totalTableColumns} className="px-6 py-2.5">
                                <div className="rounded-lg border border-border/70 bg-background/80 overflow-hidden">
                                  <table className="w-full border-collapse text-left text-[11px] tabular-nums">
                                    <thead className="bg-muted/35 text-[10px] uppercase tracking-wider text-muted-foreground">
                                      <tr>
                                        <th className="w-8 border-b border-border/50 px-2.5 py-1.5">
                                          #
                                        </th>
                                        <th className="border-b border-border/50 px-2.5 py-1.5">
                                          Conta contábil
                                        </th>
                                        <th className="border-b border-border/50 px-2.5 py-1.5">
                                          Complemento
                                        </th>
                                        <th className="w-28 border-b border-border/50 px-2.5 py-1.5 text-right">
                                          Débito
                                        </th>
                                        <th className="w-28 border-b border-border/50 px-2.5 py-1.5 text-right">
                                          Crédito
                                        </th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border/40">
                                      {entryLines.map((l) => {
                                        const acc = accountById.get(l.account_id);
                                        return (
                                          <tr key={l.id}>
                                            <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                                              {l.line_no}
                                            </td>
                                            <td className="px-2.5 py-1.5">
                                              {acc ? (
                                                <span>
                                                  <span className="font-mono text-muted-foreground mr-1.5">
                                                    {acc.code}
                                                  </span>
                                                  <span className="font-medium text-foreground">
                                                    {acc.description}
                                                  </span>
                                                </span>
                                              ) : (
                                                <span className="text-muted-foreground">
                                                  {l.account_id}
                                                </span>
                                              )}
                                            </td>
                                            <td className="px-2.5 py-1.5 text-muted-foreground">
                                              {l.memo || "—"}
                                            </td>
                                            <td className="px-2.5 py-1.5 text-right font-medium text-foreground">
                                              {l.debit > 0
                                                ? formatMoney(
                                                    l.debit,
                                                    l.currency ?? entity.functionalCurrency,
                                                  )
                                                : "—"}
                                            </td>
                                            <td className="px-2.5 py-1.5 text-right font-medium text-foreground">
                                              {l.credit > 0
                                                ? formatMoney(
                                                    l.credit,
                                                    l.currency ?? entity.functionalCurrency,
                                                  )
                                                : "—"}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
                <span>
                  Carregados {entries.length}
                  {serverTotalCount !== null ? ` de ${serverTotalCount}` : ""} lançamento(s) no
                  período
                  {sortedFiltered.length !== entries.length
                    ? ` (${sortedFiltered.length} no filtro)`
                    : ""}
                </span>
                {!focusedEntryId && hasNextPage && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isFetchingNextPage}
                    onClick={loadMoreEntries}
                  >
                    {isFetchingNextPage ? (
                      <>
                        <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                        Carregando mais...
                      </>
                    ) : (
                      `Carregar mais (${
                        isAccountFiltered
                          ? Math.min(PAGE_SIZE, accountFilteredEntries.length - entries.length)
                          : PAGE_SIZE
                      })`
                    )}
                  </Button>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Read-only Consultar Dialog */}
      <JournalViewDialog
        open={viewEntryId !== null}
        entry={viewEntry}
        lines={viewEntryLines}
        accountsById={accountById}
        linkedTxn={viewEntryId ? (displayByEntryId.get(viewEntryId)?.linkedTxn ?? null) : null}
        currency={entity.functionalCurrency}
        canEdit={canEdit}
        originLabel={viewEntry ? ORIGIN_LABEL[viewEntry.origin] : ""}
        statusLabel={viewEntry ? STATUS_META[viewEntry.status].label : ""}
        statusVariant={viewEntry ? STATUS_META[viewEntry.status].variant : "outline"}
        reconciliationBadges={viewReconciliationBadges}
        onClose={() => setViewEntryId(null)}
        onDuplicateNew={
          viewEntry && canEdit
            ? () => {
                const target = viewEntry;
                setViewEntryId(null);
                openNewFromEntry(target);
              }
            : undefined
        }
        onEdit={
          viewEntry && canEdit && viewEntry.status !== "reversed" && viewEntry.origin !== "transfer"
            ? () => {
                const target = viewEntry;
                setViewEntryId(null);
                openEditEntry(target);
              }
            : undefined
        }
      />

      {/* Batch Field-Selective Edit Dialog (5B) */}
      <JournalBatchEditDialog
        open={batchEditOpen}
        entries={visibleSelectedEntries}
        linesByEntryId={linesByEntryId}
        accounts={accounts}
        analyticActiveAccounts={analyticActiveAccounts}
        bankAccounts={bankAccounts}
        linkedTxnById={financialTxnById}
        controls={reconciliationControls}
        closedPeriodDate={closedPeriodDate}
        canEdit={canEdit}
        currency={entity.functionalCurrency}
        entityId={entity.id}
        ownerId={user?.uid ?? ""}
        busy={batchEditBusy}
        onClose={() => setBatchEditOpen(false)}
        onConfirmApply={handleConfirmBatchEdit}
      />

      {/* Dialog: Lançamento manual (Criar, Novo a partir desse, Editar rascunho ou Editar contabilizado 5B) */}
      <Dialog open={form !== null} onOpenChange={(o) => !o && !busy && setForm(null)}>
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {form?.id
                ? form.editingStatus === "posted"
                  ? "Editar lançamento contabilizado"
                  : "Editar rascunho de lançamento"
                : form?.fromTemplate
                  ? "Novo lançamento (a partir de existente)"
                  : "Novo lançamento contábil manual"}
            </DialogTitle>
          </DialogHeader>
          {form && parsedFormCheck && (
            <div className="space-y-4">
              {form.fromTemplate && (
                <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
                  Preenchido com os dados do lançamento escolhido como modelo. O lançamento original
                  não será alterado.
                </div>
              )}

              {form.id &&
                form.editingStatus === "posted" &&
                (editingTargetLocks?.hasBankReconciliation ||
                  editingTargetLocks?.hasInternalReconciliation) && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                    <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Este lançamento possui conciliação ativa (
                      {editingTargetLocks.hasBankReconciliation ? "Bancária" : "D×C"}). A data e a
                      conta/valor da partida conciliada permanecem protegidos até desconciliar; você
                      ainda pode alterar histórico e partidas não travadas.
                    </span>
                  </div>
                )}

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="je-date">Data contábil</Label>
                  <Input
                    id="je-date"
                    type="date"
                    value={form.entryDate}
                    disabled={busy}
                    onChange={(e) => setForm({ ...form, entryDate: e.target.value })}
                  />
                </div>
                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="je-desc">Histórico geral</Label>
                  <Input
                    id="je-desc"
                    value={form.description}
                    disabled={busy}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                    placeholder="Ex.: Provisão de impostos, ajuste de depreciação..."
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                    Partidas dobradas (somente contas analíticas ativas)
                  </Label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      setForm({
                        ...form,
                        lines: [
                          ...form.lines,
                          {
                            key: `l_${Date.now()}_${form.lines.length}`,
                            lineId: null,
                            account_id: "",
                            debit: "",
                            credit: "",
                            memo: "",
                            contact_id: null,
                            currency: entity.functionalCurrency,
                          },
                        ],
                      })
                    }
                  >
                    <Plus className="mr-1.5 size-3.5" />
                    Adicionar partida
                  </Button>
                </div>

                {form.lines.map((row, idx) => {
                  const isLineLocked =
                    form.editingStatus === "posted" &&
                    Boolean(
                      row.lineId &&
                      (editingTargetLocks?.bankLockedLineIds.has(row.lineId) ||
                        editingTargetLocks?.internalLockedLineIds.has(row.lineId)),
                    );

                  return (
                    <div
                      key={row.key}
                      className={`grid gap-2 sm:grid-cols-12 items-end rounded-md border p-2.5 ${
                        isLineLocked ? "bg-muted/30 border-amber-500/40" : ""
                      }`}
                    >
                      <div className="sm:col-span-4 space-y-1">
                        <Label className="text-xs flex items-center gap-1">
                          <span>Conta analítica</span>
                          {isLineLocked && (
                            <Lock
                              className="size-3 text-amber-600"
                              aria-label="Partida conciliada protegida"
                            />
                          )}
                        </Label>
                        <AccountCombobox
                          size="sm"
                          accounts={analyticActiveAccounts}
                          value={row.account_id}
                          disabled={busy || isLineLocked}
                          onValueChange={(v) =>
                            setForm({
                              ...form,
                              lines: form.lines.map((l, i) =>
                                i === idx ? { ...l, account_id: v } : l,
                              ),
                            })
                          }
                          placeholder="Pesquisar conta..."
                        />
                      </div>
                      <div className="sm:col-span-2 space-y-1">
                        <Label className="text-xs">Débito</Label>
                        <Input
                          className="h-8 text-xs tabular-nums"
                          placeholder="0,00"
                          value={row.debit}
                          disabled={busy || isLineLocked}
                          onChange={(e) => {
                            const v = e.target.value;
                            setForm({
                              ...form,
                              lines: form.lines.map((l, i) =>
                                i === idx
                                  ? { ...l, debit: v, credit: v.trim() ? "" : l.credit }
                                  : l,
                              ),
                            });
                          }}
                        />
                      </div>
                      <div className="sm:col-span-2 space-y-1">
                        <Label className="text-xs">Crédito</Label>
                        <Input
                          className="h-8 text-xs tabular-nums"
                          placeholder="0,00"
                          value={row.credit}
                          disabled={busy || isLineLocked}
                          onChange={(e) => {
                            const v = e.target.value;
                            setForm({
                              ...form,
                              lines: form.lines.map((l, i) =>
                                i === idx ? { ...l, credit: v, debit: v.trim() ? "" : l.debit } : l,
                              ),
                            });
                          }}
                        />
                      </div>
                      <div className="sm:col-span-3 space-y-1">
                        <Label className="text-xs">Complemento</Label>
                        <Input
                          className="h-8 text-xs"
                          placeholder="Histórico..."
                          value={row.memo}
                          disabled={busy}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              lines: form.lines.map((l, i) =>
                                i === idx ? { ...l, memo: e.target.value } : l,
                              ),
                            })
                          }
                        />
                      </div>
                      <div className="sm:col-span-1 flex justify-end">
                        {form.lines.length > 2 && !isLineLocked && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            disabled={busy}
                            onClick={() =>
                              setForm({
                                ...form,
                                lines: form.lines.filter((_, i) => i !== idx),
                              })
                            }
                          >
                            <Trash2 className="size-4 text-muted-foreground" />
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="rounded-md bg-muted/50 p-3 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
                <div>
                  Débitos:{" "}
                  <strong>
                    {formatMoney(parsedFormCheck.check.totalDebit, entity.functionalCurrency)}
                  </strong>
                </div>
                <div>
                  Créditos:{" "}
                  <strong>
                    {formatMoney(parsedFormCheck.check.totalCredit, entity.functionalCurrency)}
                  </strong>
                </div>
                <div>
                  Diferença:{" "}
                  <strong
                    className={
                      parsedFormCheck.check.diff === 0 && parsedFormCheck.check.totalDebit > 0
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-rose-600 dark:text-rose-400"
                    }
                  >
                    {formatMoney(parsedFormCheck.check.diff, entity.functionalCurrency)}
                  </strong>
                </div>
              </div>

              {form.id && form.editingStatus === "posted" ? (
                parsedFormCheck.postedEditPlan && !parsedFormCheck.postedEditPlan.ok ? (
                  <p className="text-xs text-destructive">{parsedFormCheck.postedEditPlan.error}</p>
                ) : null
              ) : (
                parsedFormCheck.check.error && (
                  <p className="text-xs text-destructive">{parsedFormCheck.check.error}</p>
                )
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setForm(null)}
                >
                  Cancelar
                </Button>

                {form.id && form.editingStatus === "posted" ? (
                  <Button
                    type="button"
                    disabled={
                      busy || !parsedFormCheck.postedEditPlan || !parsedFormCheck.postedEditPlan.ok
                    }
                    onClick={() => void handleSaveEntry(true)}
                  >
                    {savingMode === "edit-posted" ? (
                      <>
                        <Loader2 className="mr-1.5 size-4 animate-spin" />
                        Salvando alterações...
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="mr-1.5 size-4" />
                        Salvar alterações
                      </>
                    )}
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy || !parsedFormCheck.linesStructurallyValid}
                      onClick={() => void handleSaveEntry(false)}
                    >
                      {savingMode === "draft" ? (
                        <>
                          <Loader2 className="mr-1.5 size-4 animate-spin" />
                          Salvando rascunho...
                        </>
                      ) : (
                        "Salvar rascunho"
                      )}
                    </Button>
                    <Button
                      type="button"
                      className="bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-90"
                      disabled={busy || !parsedFormCheck.check.valid}
                      onClick={() => void handleSaveEntry(true)}
                    >
                      {savingMode === "post" ? (
                        <>
                          <Loader2 className="mr-1.5 size-4 animate-spin" />
                          Contabilizando...
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="mr-1.5 size-4" />
                          Contabilizar lançamento
                        </>
                      )}
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* AlertDialog: Excluir lançamento(s) definitivamente */}
      <AlertDialog
        open={deleteDialogIds !== null}
        onOpenChange={(open) => {
          if (!open) closeDeleteDialog();
        }}
      >
        <AlertDialogContent
          className={deleteAnalysis?.requiresStrongConfirmation ? "max-w-xl" : undefined}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              {deleteAnalysis?.blockers.length ? (
                <>
                  <ShieldAlert className="size-5 text-destructive" />
                  Exclusão bloqueada por integridade contábil
                </>
              ) : (
                <>
                  <AlertTriangle className="size-5 text-destructive" />
                  {deleteAnalysis && deleteAnalysis.totalEntriesCount > 1
                    ? `Excluir ${deleteAnalysis.totalEntriesCount} lançamentos definitivamente?`
                    : "Excluir lançamento definitivamente?"}
                </>
              )}
            </AlertDialogTitle>

            {analyzingDelete ? (
              <AlertDialogDescription asChild>
                <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  Verificando período, conciliação e vínculos dos lançamentos...
                </div>
              </AlertDialogDescription>
            ) : deleteAnalyzeError ? (
              <AlertDialogDescription asChild>
                <div className="space-y-3 py-2 text-sm">
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-destructive">
                    {deleteAnalyzeError}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => deleteDialogIds && void loadDeleteAnalysis(deleteDialogIds)}
                  >
                    Tentar analisar novamente
                  </Button>
                </div>
              </AlertDialogDescription>
            ) : deleteAnalysis ? (
              <AlertDialogDescription asChild>
                <div className="space-y-3 pt-1 text-sm text-foreground">
                  <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/40 p-3 text-xs">
                    <div>
                      <span className="text-muted-foreground">Lançamentos a excluir:</span>{" "}
                      <strong className="tabular-nums text-destructive">
                        {deleteAnalysis.totalEntriesCount}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Valor total:</span>{" "}
                      <strong className="tabular-nums">
                        {formatMoney(
                          deleteAnalysis.totalValueCents / 100,
                          entity.functionalCurrency,
                        )}
                      </strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Partidas (linhas):</span>{" "}
                      <strong className="tabular-nums">{deleteAnalysis.totalLinesCount}</strong>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Movimentações p/ pendente:</span>{" "}
                      <strong className="tabular-nums">
                        {deleteAnalysis.returnToPendingTxns.length}
                      </strong>
                    </div>

                    {deleteAnalysis.autoIncludedPairEntries.length > 0 && (
                      <div className="col-span-2 border-t pt-1.5 text-amber-800 dark:text-amber-200">
                        <strong>+{deleteAnalysis.autoIncludedPairEntries.length}</strong>{" "}
                        lançamento(s) pareado(s) vinculado(s) (competência/liquidação ou par legado)
                        foi(ram) incluído(s) automaticamente para manter o Diário íntegro.
                      </div>
                    )}

                    {deleteAnalysis.returnToPendingTxns.length > 0 && (
                      <div className="col-span-2 border-t pt-1.5 text-amber-800 dark:text-amber-200">
                        <strong>{deleteAnalysis.returnToPendingTxns.length}</strong>{" "}
                        movimentação(ões) financeira(s) vinculada(s) voltará(ão) para{" "}
                        <strong>pendente</strong> (as movimentações e o extrato bancário não serão
                        excluídos por aqui).
                      </div>
                    )}

                    {deleteAnalysis.directSettlementTxns.length > 0 && (
                      <div className="col-span-2 border-t pt-1.5 text-amber-800 dark:text-amber-200">
                        <strong>{deleteAnalysis.directSettlementTxns.length}</strong>{" "}
                        movimentação(ões) de baixa direta de título será(ão) excluída(s) junto com o
                        lançamento.
                      </div>
                    )}

                    {deleteAnalysis.affectedTitles.length > 0 && (
                      <div className="col-span-2 border-t pt-1.5 text-amber-800 dark:text-amber-200">
                        <strong>{deleteAnalysis.affectedTitles.length}</strong> título(s)
                        vinculado(s) terá(ão) o vínculo atualizado automaticamente (
                        {[
                          deleteAnalysis.reopenedSettlementTitlesCount > 0
                            ? `${deleteAnalysis.reopenedSettlementTitlesCount} com baixa desvinculada`
                            : "",
                          deleteAnalysis.unlinkedProvisionTitlesCount > 0
                            ? `${deleteAnalysis.unlinkedProvisionTitlesCount} com provisão desvinculada`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" e ")}
                        ).
                      </div>
                    )}
                  </div>

                  {deleteAnalysis.blockers.length > 0 ? (
                    <div className="space-y-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs">
                      <div className="font-semibold text-destructive">
                        Resolva os bloqueios abaixo antes de excluir (nenhum dado foi alterado):
                      </div>
                      <ul className="space-y-2">
                        {deleteAnalysis.blockers.map((blocker, idx) => (
                          <li key={`${blocker.kind}-${idx}`} className="space-y-0.5">
                            <div className="font-medium text-foreground">{blocker.title}</div>
                            <div className="text-muted-foreground">{blocker.detail}</div>
                            <div className="text-destructive">{blocker.actionHint}</div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <>
                      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-900 dark:text-amber-200">
                        <strong>Atenção:</strong> os lançamentos e todas as suas partidas serão{" "}
                        <strong>excluídos definitivamente</strong> do Diário, Razão e relatórios.
                        Esta ação não pode ser desfeita.
                      </div>

                      {deleteAnalysis.requiresStrongConfirmation && (
                        <div className="space-y-1">
                          <Label htmlFor="journal-delete-confirm" className="text-xs font-medium">
                            Digite <strong>EXCLUIR</strong> para confirmar a exclusão definitiva
                          </Label>
                          <Input
                            id="journal-delete-confirm"
                            value={deleteConfirmWord}
                            onChange={(e) => setDeleteConfirmWord(e.target.value)}
                            disabled={deletingBusy}
                            placeholder="EXCLUIR"
                            autoComplete="off"
                          />
                        </div>
                      )}
                    </>
                  )}

                  {deletingBusy && deleteProgress && (
                    <div className="space-y-1.5 rounded-md border bg-muted/40 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 font-medium">
                          <Loader2 className="size-3.5 animate-spin" />
                          {deleteProgress.label}
                        </span>
                        {deleteProgress.total > 0 && (
                          <span className="tabular-nums text-muted-foreground">
                            {Math.min(
                              100,
                              Math.round((deleteProgress.current / deleteProgress.total) * 100),
                            )}
                            %
                          </span>
                        )}
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full bg-destructive transition-all duration-200"
                          style={{
                            width: `${
                              deleteProgress.total > 0
                                ? Math.min(
                                    100,
                                    Math.round(
                                      (deleteProgress.current / deleteProgress.total) * 100,
                                    ),
                                  )
                                : 15
                            }%`,
                          }}
                        />
                      </div>
                    </div>
                  )}

                  {deleteRunError && (
                    <div className="rounded-md border border-destructive/50 bg-destructive/10 p-2.5 text-xs text-destructive">
                      <strong>Operação interrompida:</strong> {deleteRunError}
                    </div>
                  )}
                </div>
              </AlertDialogDescription>
            ) : null}
          </AlertDialogHeader>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingBusy} onClick={closeDeleteDialog}>
              {deleteAnalysis?.blockers.length ? "Fechar" : "Cancelar"}
            </AlertDialogCancel>
            {(!deleteAnalysis || deleteAnalysis.blockers.length === 0) && (
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault();
                  void handleConfirmDeleteEntries();
                }}
                disabled={
                  deletingBusy ||
                  analyzingDelete ||
                  !deleteAnalysis ||
                  deleteAnalysis.totalEntriesCount === 0 ||
                  (deleteAnalysis.requiresStrongConfirmation &&
                    deleteConfirmWord.trim() !== "EXCLUIR")
                }
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                {deletingBusy
                  ? "Excluindo..."
                  : deleteAnalysis && deleteAnalysis.totalEntriesCount > 1
                    ? `Excluir ${deleteAnalysis.totalEntriesCount} definitivamente`
                    : "Excluir definitivamente"}
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <EditCounterpartDialog
        open={counterpartEntryId !== null}
        entry={counterpartEntryId ? (entryById.get(counterpartEntryId) ?? null) : null}
        lines={counterpartEntryId ? (linesByEntryId.get(counterpartEntryId) ?? []) : []}
        linkedTxn={
          counterpartEntryId ? (displayByEntryId.get(counterpartEntryId)?.linkedTxn ?? null) : null
        }
        bankAccounts={bankAccounts}
        accounts={accounts}
        analyticActiveAccounts={analyticActiveAccounts}
        categories={categories}
        closedPeriodDate={closedPeriodDate}
        canEdit={canEdit}
        entityId={entity.id}
        ownerId={user?.uid ?? ""}
        currency={entity.functionalCurrency}
        onClose={() => setCounterpartEntryId(null)}
        onSaved={(result, plan) => {
          patchJournalCounterpartInCache(queryClient, entity.id, {
            updatedLines: result.updatedLines,
            syncedFinancialCategory: result.syncedFinancialCategory
              ? {
                  txnId: result.syncedFinancialCategory.txnId,
                  categoryId: result.syncedFinancialCategory.categoryId,
                }
              : null,
            aggDeltas: plan.aggregateDeltas,
            updatedAggMonthControls: result.aggregateControls,
          });
        }}
      />
    </div>
  );
}
