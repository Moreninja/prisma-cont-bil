import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Landmark,
  Loader2,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useBankAccounts } from "@/hooks/use-cadastros";
import { extratosKeys, useImportBatches } from "@/hooks/use-extratos";
import { invalidateLedgerDerivedCaches } from "@/lib/query-cache-patch";
import { listControlsByKinds } from "@/integrations/firebase/controls";
import {
  confirmStatementImport,
  listBankTransactionsScoped,
  type BankTransactionRecord,
  type ImportBatchRecord,
} from "@/integrations/firebase/db";
import {
  clearBankStatementMapping,
  evaluateStatementFileDuplicateLock,
  extractClosedPeriodDate,
  extractSavedBankMappings,
  findClosedPeriodStatementRows,
  saveBankStatementMapping,
  STATEMENT_MAPPING_CONTROL_KIND,
} from "@/integrations/firebase/statement-mappings";
import {
  analyzeImportBatchDeletion,
  BatchDeletionBlockedError,
  deleteImportBatchPermanently,
  type BatchDeletionAnalysis,
  type BatchDeletionProgress,
} from "@/integrations/firebase/batch-delete";
import { applyPdfColumnLayout, detectPdfColumnLayout, type PdfColumnLayout } from "@/lib/pdf-table";
import {
  readStatementFile,
  selectStatementSheet,
  type LoadedStatementFile,
} from "@/lib/read-statement-file";
import {
  guessStatementMapping,
  isMappingCompatibleWithGrid,
  parseStatementInput,
  type ColumnMapping,
  type ParsedStatementResult,
  type ParsedStatementRow,
} from "@/lib/statement-import";
import { formatDate, formatMoney, friendlyError } from "@/lib/format";
import { getBankLedgerDisplayName, getBankSelectorLabel } from "@/lib/bank-display";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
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
import { ConfirmDialog } from "@/components/workbench/confirm-dialog";
import { JournalImportTab } from "@/components/journal-import-tab";
import { StatementManualMappingPanel } from "@/components/statement-manual-mapping-panel";

type RowFilter = "all" | "new" | "duplicate" | "warning" | "errors";
type ImportSectionTab = "statements" | "journal";

const PARSER_LABELS: Record<string, string> = {
  inter_csv: "Banco Inter (CSV)",
  inter_pdf: "Banco Inter (PDF)",
  mercadopago_xlsx: "Mercado Pago (Planilha)",
  mercadopago_pdf: "Mercado Pago (PDF)",
  ofx: "OFX Bancário",
  manual_table: "Mapeamento Manual",
};

export function ImportsPage() {
  const { user } = useAuth();
  const { entity, canEdit } = useEntity();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const {
    data: batches = [],
    isLoading: loadingBatches,
    isError: batchesError,
    error: batchesErr,
    refetch: refetchBatches,
  } = useImportBatches(entity.id);
  const { data: controlList = [] } = useQuery({
    queryKey: [
      "controls-by-kinds",
      entity.id,
      user?.uid ?? "",
      "period",
      STATEMENT_MAPPING_CONTROL_KIND,
    ],
    queryFn: () =>
      listControlsByKinds(entity.id, user!.uid, ["period", STATEMENT_MAPPING_CONTROL_KIND]),
    enabled: Boolean(user?.uid),
    staleTime: 2 * 60 * 1000,
  });

  const savedMappingsByBank = useMemo(() => extractSavedBankMappings(controlList), [controlList]);
  const closedUntil = useMemo(() => extractClosedPeriodDate(controlList), [controlList]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastDedupeScopeRef = useRef<string>("");
  const activeBanks = useMemo(() => bankAccounts.filter((b) => b.is_active), [bankAccounts]);

  const [activeTab, setActiveTab] = useState<ImportSectionTab>("statements");
  const [selectedBankId, setSelectedBankId] = useState<string>("");
  const effectiveBankId = selectedBankId || activeBanks[0]?.id || "";
  const selectedBank = useMemo(
    () => bankAccounts.find((b) => b.id === effectiveBankId) ?? null,
    [bankAccounts, effectiveBankId],
  );
  const savedMappingForBank = useMemo(
    () => savedMappingsByBank.get(effectiveBankId) ?? null,
    [savedMappingsByBank, effectiveBankId],
  );

  const [loadedFile, setLoadedFile] = useState<LoadedStatementFile | null>(null);
  const [parsed, setParsed] = useState<ParsedStatementResult | null>(null);
  const [rows, setRows] = useState<ParsedStatementRow[]>([]);
  const [showManualMapping, setShowManualMapping] = useState(false);
  const [manualMapping, setManualMapping] = useState<ColumnMapping | null>(null);
  const [pdfLayout, setPdfLayout] = useState<PdfColumnLayout | null>(null);
  const [pdfLayoutSource, setPdfLayoutSource] = useState<"auto" | "saved" | "custom">("auto");
  const [savingPdfLayoutNow, setSavingPdfLayoutNow] = useState(false);
  const [clearingSavedMapping, setClearingSavedMapping] = useState(false);
  const [rowFilter, setRowFilter] = useState<RowFilter>("all");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingBatch, setDeletingBatch] = useState<ImportBatchRecord | null>(null);
  const [deleteAnalysis, setDeleteAnalysis] = useState<BatchDeletionAnalysis | null>(null);
  const [analyzingDelete, setAnalyzingDelete] = useState(false);
  const [deleteAnalyzeError, setDeleteAnalyzeError] = useState<string | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteConfirmWord, setDeleteConfirmWord] = useState("");
  const [deleteProgress, setDeleteProgress] = useState<BatchDeletionProgress | null>(null);
  const [deleteRunError, setDeleteRunError] = useState<string | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [confirmExtraOpen, setConfirmExtraOpen] = useState(false);

  const [scopedExistingTxns, setScopedExistingTxns] = useState<BankTransactionRecord[]>([]);

  const existingKeysForBank = useMemo(
    () =>
      scopedExistingTxns
        .filter((t) => t.bank_account_id === effectiveBankId)
        .map((t) => ({ dedupe_hash: t.dedupe_hash, external_id: t.external_id })),
    [scopedExistingTxns, effectiveBankId],
  );

  const duplicateFileLock = useMemo(() => {
    if (!loadedFile || !effectiveBankId) return null;
    return evaluateStatementFileDuplicateLock(batches, effectiveBankId, loadedFile.fileSha256);
  }, [batches, loadedFile, effectiveBankId]);

  const effectiveGrid = useMemo(
    () => parsed?.effectiveGrid ?? loadedFile?.grid ?? null,
    [parsed, loadedFile],
  );

  const bankLabel = (id: string) => {
    const b = bankAccounts.find((x) => x.id === id);
    return b ? getBankLedgerDisplayName(b, accountById) : "Conta removida";
  };

  const fetchScopedExistingForRange = async (
    bankId: string,
    startDate: string | null,
    endDate: string | null,
  ): Promise<BankTransactionRecord[]> => {
    if (!user?.uid || !bankId || !startDate || !endDate) return [];
    const scope = { bankAccountId: bankId, startDate, endDate };
    const found = await queryClient.fetchQuery({
      queryKey: extratosKeys.transactionsScoped(entity.id, scope),
      queryFn: () => listBankTransactionsScoped(entity.id, user.uid, scope),
      staleTime: 2 * 60 * 1000,
    });
    setScopedExistingTxns(found);
    return found;
  };

  const slicePdfFileWithLayout = (
    fileData: LoadedStatementFile,
    layout: PdfColumnLayout | null,
    markLayoutApplied: boolean,
  ): LoadedStatementFile => {
    if (
      fileData.format !== "pdf" ||
      !fileData.pdfPositionedLines ||
      fileData.pdfPositionedLines.length === 0 ||
      !layout
    ) {
      return fileData;
    }
    const { rows: slicedRows } = applyPdfColumnLayout(
      fileData.pdfPositionedLines,
      layout,
      fileData.pdfRepeatedLinesDropped ?? 0,
    );
    return {
      ...fileData,
      grid: slicedRows,
      pdfColumnLayoutApplied: markLayoutApplied,
    };
  };

  const runParse = (
    fileData: LoadedStatementFile,
    bankId: string,
    currency: string,
    opts?: {
      overrideMapping?: ColumnMapping | null;
      savedMapping?: ColumnMapping | null;
      usedSavedPdfLayout?: boolean;
      autoTogglePanel?: boolean;
      preserveRowFilter?: boolean;
      existingOverride?: readonly BankTransactionRecord[];
    },
  ) => {
    const sourceExisting = opts?.existingOverride ?? scopedExistingTxns;
    const keysForBank = sourceExisting
      .filter((t) => t.bank_account_id === bankId)
      .map((t) => ({ dedupe_hash: t.dedupe_hash, external_id: t.external_id }));

    const result = parseStatementInput(fileData, {
      bankAccountId: bankId,
      currency,
      existingKeys: keysForBank,
      manualMapping: opts?.overrideMapping ?? null,
      savedMapping: opts?.savedMapping ?? null,
      usedSavedPdfLayout: Boolean(opts?.usedSavedPdfLayout),
    });
    setParsed(result);
    setRows(result.rows);
    setManualMapping(result.mapping);
    if (!opts?.preserveRowFilter) {
      setRowFilter("all");
    }
    if (opts?.autoTogglePanel) {
      const hasGrid = Boolean(result.effectiveGrid && result.effectiveGrid.length > 0);
      setShowManualMapping(result.needsManualMapping || (hasGrid && result.rows.length === 0));
    }
    return result;
  };

  const runParseWithScopedDedupe = async (
    fileData: LoadedStatementFile,
    bankId: string,
    currency: string,
    opts?: {
      overrideMapping?: ColumnMapping | null;
      savedMapping?: ColumnMapping | null;
      usedSavedPdfLayout?: boolean;
      autoTogglePanel?: boolean;
      preserveRowFilter?: boolean;
    },
  ) => {
    const initial = runParse(fileData, bankId, currency, opts);
    if (initial.periodStart && initial.periodEnd) {
      const scopeKey = `${bankId}|${initial.periodStart}|${initial.periodEnd}`;
      if (scopeKey === lastDedupeScopeRef.current && scopedExistingTxns.length > 0) {
        return initial;
      }
      try {
        const existing = await fetchScopedExistingForRange(
          bankId,
          initial.periodStart,
          initial.periodEnd,
        );
        lastDedupeScopeRef.current = scopeKey;
        if (existing.length > 0) {
          return runParse(fileData, bankId, currency, {
            ...opts,
            existingOverride: existing,
          });
        }
      } catch {
        // Keep initial parse result if scoped dedupe read fails transiently
      }
    }
    return initial;
  };

  const prepareLoadedFileForBank = (
    fileData: LoadedStatementFile,
    bankId: string,
  ): {
    preparedFile: LoadedStatementFile;
    savedMapping: ColumnMapping | null;
    usedSavedPdfLayout: boolean;
  } => {
    const saved = savedMappingsByBank.get(bankId) ?? null;
    let fileForBank = fileData;

    if (
      fileForBank.format === "pdf" &&
      fileForBank.pdfPositionedLines &&
      fileForBank.pdfPositionedLines.length > 0
    ) {
      if (saved?.pdfLayout) {
        setPdfLayout(saved.pdfLayout);
        setPdfLayoutSource("saved");
        fileForBank = slicePdfFileWithLayout(fileForBank, saved.pdfLayout, true);
        return {
          preparedFile: fileForBank,
          savedMapping: saved.pdfMapping ?? saved.mapping,
          usedSavedPdfLayout: true,
        };
      }
      const autoLayout = detectPdfColumnLayout(fileForBank.pdfPositionedLines);
      setPdfLayout(autoLayout);
      setPdfLayoutSource("auto");
      fileForBank = slicePdfFileWithLayout(fileForBank, autoLayout, false);
      return {
        preparedFile: fileForBank,
        savedMapping: saved?.pdfMapping ?? saved?.mapping ?? null,
        usedSavedPdfLayout: false,
      };
    }

    setPdfLayout(null);
    setPdfLayoutSource("auto");
    if (saved?.sheetName && fileForBank.sheets?.some((s) => s.name === saved.sheetName)) {
      fileForBank = selectStatementSheet(fileForBank, saved.sheetName);
    }
    return {
      preparedFile: fileForBank,
      savedMapping: saved?.mapping ?? null,
      usedSavedPdfLayout: false,
    };
  };

  const handleBankChange = (newBankId: string) => {
    setSelectedBankId(newBankId);
    setScopedExistingTxns([]);
    lastDedupeScopeRef.current = "";
    if (loadedFile) {
      const bank = bankAccounts.find((b) => b.id === newBankId);
      const { preparedFile, savedMapping, usedSavedPdfLayout } = prepareLoadedFileForBank(
        loadedFile,
        newBankId,
      );
      setLoadedFile(preparedFile);
      void runParseWithScopedDedupe(
        preparedFile,
        newBankId,
        bank?.currency ?? entity.functionalCurrency,
        {
          savedMapping,
          usedSavedPdfLayout,
          autoTogglePanel: true,
        },
      );
    }
  };

  const handleFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!effectiveBankId) {
      toast.error("Cadastre e selecione uma conta bancária antes de importar um extrato.");
      return;
    }

    setReading(true);
    try {
      const loaded = await readStatementFile(file);
      lastDedupeScopeRef.current = "";
      const { preparedFile, savedMapping, usedSavedPdfLayout } = prepareLoadedFileForBank(
        loaded,
        effectiveBankId,
      );
      setLoadedFile(preparedFile);
      await runParseWithScopedDedupe(
        preparedFile,
        effectiveBankId,
        selectedBank?.currency ?? entity.functionalCurrency,
        {
          savedMapping,
          usedSavedPdfLayout,
          autoTogglePanel: true,
        },
      );
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível ler o arquivo de extrato."));
    } finally {
      setReading(false);
    }
  };

  const updateMappingField = (patch: Partial<ColumnMapping>) => {
    if (!loadedFile || !manualMapping || !effectiveBankId) return;
    const next: ColumnMapping = { ...manualMapping, ...patch };
    setManualMapping(next);
    const fileToParse =
      loadedFile.format === "pdf" && pdfLayout
        ? { ...loadedFile, pdfColumnLayoutApplied: true }
        : loadedFile;
    if (fileToParse !== loadedFile) setLoadedFile(fileToParse);
    void runParseWithScopedDedupe(
      fileToParse,
      effectiveBankId,
      selectedBank?.currency ?? entity.functionalCurrency,
      {
        overrideMapping: next,
        preserveRowFilter: true,
      },
    );
  };

  /**
   * Real-time in-memory re-slicing while dragging PDF start/end handles (mouse, touch, or keyboard).
   * Strictly 0 Firestore reads and 0 Firestore writes during drag.
   */
  const handleChangePdfLayout = (nextLayout: PdfColumnLayout) => {
    if (!loadedFile || !effectiveBankId) return;
    const colCountChanged = nextLayout.columns.length !== (pdfLayout?.columns.length ?? 0);
    setPdfLayout(nextLayout);
    setPdfLayoutSource("custom");

    const slicedFile = slicePdfFileWithLayout(loadedFile, nextLayout, true);
    setLoadedFile(slicedFile);

    const nextGrid = slicedFile.grid ?? [];
    const activeMapping =
      !colCountChanged && manualMapping && isMappingCompatibleWithGrid(manualMapping, nextGrid)
        ? manualMapping
        : guessStatementMapping(nextGrid);

    runParse(slicedFile, effectiveBankId, selectedBank?.currency ?? entity.functionalCurrency, {
      overrideMapping: activeMapping,
      usedSavedPdfLayout: false,
      preserveRowFilter: true,
    });
  };

  /** Runs scoped deduplication check once the user finishes a drag/keyboard adjustment (never writes to Firestore). */
  const handleCommitPdfLayout = (finalLayout: PdfColumnLayout) => {
    if (!loadedFile || !effectiveBankId) return;
    const slicedFile = slicePdfFileWithLayout(loadedFile, finalLayout, true);
    const nextGrid = slicedFile.grid ?? [];
    const activeMapping =
      manualMapping && isMappingCompatibleWithGrid(manualMapping, nextGrid)
        ? manualMapping
        : guessStatementMapping(nextGrid);
    void runParseWithScopedDedupe(
      slicedFile,
      effectiveBankId,
      selectedBank?.currency ?? entity.functionalCurrency,
      {
        overrideMapping: activeMapping,
        usedSavedPdfLayout: false,
        preserveRowFilter: true,
      },
    );
  };

  /** Explicit "Salvar layout agora" action (1A) — persists layout for the selected bank account without importing yet. */
  const handleSavePdfLayoutNow = async () => {
    if (!user || !effectiveBankId || !selectedBank || !pdfLayout || !manualMapping) return;
    if (!canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return;
    }
    setSavingPdfLayoutNow(true);
    try {
      await saveBankStatementMapping(
        entity.id,
        user.uid,
        effectiveBankId,
        getBankLedgerDisplayName(selectedBank, accountById),
        manualMapping,
        loadedFile?.activeSheetName ?? null,
        {
          pdfLayout,
          pdfMapping: manualMapping,
          existing: savedMappingForBank,
        },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["controls-by-kinds", entity.id] }),
        queryClient.invalidateQueries({ queryKey: ["controls", entity.id] }),
      ]);
      setPdfLayoutSource("saved");
      toast.success("Layout de colunas do PDF salvo para esta conta.");
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível salvar o layout do PDF."));
    } finally {
      setSavingPdfLayoutNow(false);
    }
  };

  const handleSelectSheet = (sheetName: string) => {
    if (!loadedFile || !effectiveBankId) return;
    const switched = selectStatementSheet(loadedFile, sheetName);
    setLoadedFile(switched);
    void runParseWithScopedDedupe(
      switched,
      effectiveBankId,
      selectedBank?.currency ?? entity.functionalCurrency,
      {
        savedMapping: null,
        autoTogglePanel: true,
      },
    );
  };

  const handleResetAutoDetect = () => {
    if (!loadedFile || !effectiveBankId) return;
    if (
      loadedFile.format === "pdf" &&
      loadedFile.pdfPositionedLines &&
      loadedFile.pdfPositionedLines.length > 0
    ) {
      const autoLayout = detectPdfColumnLayout(loadedFile.pdfPositionedLines);
      setPdfLayout(autoLayout);
      setPdfLayoutSource("auto");
      const autoFile = slicePdfFileWithLayout(loadedFile, autoLayout, false);
      setLoadedFile(autoFile);
      void runParseWithScopedDedupe(
        autoFile,
        effectiveBankId,
        selectedBank?.currency ?? entity.functionalCurrency,
        {
          savedMapping: null,
          usedSavedPdfLayout: false,
          preserveRowFilter: true,
        },
      );
      return;
    }
    if (!effectiveGrid) return;
    const guessed = guessStatementMapping(effectiveGrid);
    setManualMapping(guessed);
    void runParseWithScopedDedupe(
      loadedFile,
      effectiveBankId,
      selectedBank?.currency ?? entity.functionalCurrency,
      {
        overrideMapping: guessed,
      },
    );
  };

  const handleClearSavedMapping = async () => {
    if (!user || !effectiveBankId || !selectedBank) return;
    setClearingSavedMapping(true);
    try {
      await clearBankStatementMapping(
        entity.id,
        user.uid,
        effectiveBankId,
        getBankLedgerDisplayName(selectedBank, accountById),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["controls-by-kinds", entity.id] }),
        queryClient.invalidateQueries({ queryKey: ["controls", entity.id] }),
      ]);
      toast.success("Layout salvo removido para esta conta bancária.");
      if (
        loadedFile &&
        loadedFile.format === "pdf" &&
        loadedFile.pdfPositionedLines &&
        loadedFile.pdfPositionedLines.length > 0
      ) {
        const autoLayout = detectPdfColumnLayout(loadedFile.pdfPositionedLines);
        setPdfLayout(autoLayout);
        setPdfLayoutSource("auto");
        const autoFile = slicePdfFileWithLayout(loadedFile, autoLayout, false);
        setLoadedFile(autoFile);
        void runParseWithScopedDedupe(autoFile, effectiveBankId, selectedBank.currency, {
          savedMapping: null,
          usedSavedPdfLayout: false,
        });
      } else if (loadedFile && effectiveGrid) {
        const guessed = guessStatementMapping(effectiveGrid);
        setManualMapping(guessed);
        void runParseWithScopedDedupe(loadedFile, effectiveBankId, selectedBank.currency, {
          overrideMapping: guessed,
        });
      }
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível remover o layout salvo."));
    } finally {
      setClearingSavedMapping(false);
    }
  };

  const resetWizard = () => {
    setLoadedFile(null);
    setParsed(null);
    setRows([]);
    setScopedExistingTxns([]);
    lastDedupeScopeRef.current = "";
    setManualMapping(null);
    setPdfLayout(null);
    setPdfLayoutSource("auto");
    setShowManualMapping(false);
    setRowFilter("all");
    setConfirmExtraOpen(false);
  };

  const toggleRow = (tempId: string, checked: boolean) => {
    setRows((prev) => prev.map((r) => (r.tempId === tempId ? { ...r, selected: checked } : r)));
  };

  const selectOnlyNew = () => {
    setRows((prev) =>
      prev.map((r) => ({
        ...r,
        selected: !r.isDuplicate && (!closedUntil || r.txnDate > closedUntil),
      })),
    );
  };

  const uncheckClosedPeriodRows = () => {
    if (!closedUntil) return;
    setRows((prev) => prev.map((r) => (r.txnDate <= closedUntil ? { ...r, selected: false } : r)));
  };

  const selectAllRows = (checked: boolean) => {
    setRows((prev) => prev.map((r) => ({ ...r, selected: checked ? !r.isDuplicate : false })));
  };

  const stats = useMemo(() => {
    const total = rows.length;
    const duplicates = rows.filter((r) => r.isDuplicate).length;
    const warnings = rows.filter((r) => r.hasBalanceWarning).length;
    const selected = rows.filter((r) => r.selected);
    const selectedDuplicates = selected.filter((r) => r.isDuplicate).length;
    const selectedNew = selected.filter((r) => !r.isDuplicate).length;
    const newCount = total - duplicates;
    const closedSelected = findClosedPeriodStatementRows(selected, closedUntil);
    return {
      total,
      duplicates,
      warnings,
      newCount,
      selectedCount: selected.length,
      selectedDuplicates,
      closedSelectedCount: closedSelected.closedCount,
      closedEarliestDate: closedSelected.earliestDate,
      errorCount: parsed?.errorRows.length ?? 0,
      allNewSelected: newCount > 0 && selectedNew === newCount,
    };
  }, [rows, closedUntil, parsed]);

  const filteredRows = useMemo(() => {
    if (rowFilter === "new") return rows.filter((r) => !r.isDuplicate);
    if (rowFilter === "duplicate") return rows.filter((r) => r.isDuplicate);
    if (rowFilter === "warning") return rows.filter((r) => r.hasBalanceWarning);
    if (rowFilter === "errors") return [];
    return rows;
  }, [rows, rowFilter]);

  const hasBalanceMismatch = parsed?.balanceValidation.isBalanced === false;
  const requiresExtraConfirmation = hasBalanceMismatch || stats.selectedDuplicates > 0;
  const canConfirmImport =
    canEdit &&
    !saving &&
    stats.selectedCount > 0 &&
    !duplicateFileLock?.isHardLocked &&
    stats.closedSelectedCount === 0;

  const executeConfirmImport = async () => {
    if (!user || !loadedFile || !parsed || !effectiveBankId) return;
    if (duplicateFileLock?.isHardLocked) {
      toast.error(duplicateFileLock.message ?? "Este arquivo já foi importado nesta conta.");
      return;
    }
    const selectedRows = rows.filter((r) => r.selected);
    if (selectedRows.length === 0) {
      toast.error("Selecione pelo menos um lançamento para importar.");
      return;
    }
    if (stats.closedSelectedCount > 0) {
      toast.error(
        `Existem ${stats.closedSelectedCount} movimento(s) em período contábil encerrado. Desmarque essas linhas antes de confirmar.`,
      );
      return;
    }

    setSaving(true);
    try {
      const duplicateSkipped = rows.filter((r) => r.isDuplicate && !r.selected).length;
      const ignoredSkipped = rows.filter((r) => !r.isDuplicate && !r.selected).length;

      const { batchId, importedCount } = await confirmStatementImport(entity.id, user.uid, {
        bankAccountId: effectiveBankId,
        fileName: loadedFile.fileName,
        fileSha256: loadedFile.fileSha256,
        format: loadedFile.format,
        parserName: parsed.parserName,
        detectedInstitution: parsed.detectedInstitution,
        periodStart: parsed.periodStart,
        periodEnd: parsed.periodEnd,
        openingBalance: parsed.balanceValidation.openingBalance,
        closingBalance: parsed.balanceValidation.closingBalance,
        computedClosingBalance: parsed.balanceValidation.computedClosingBalance,
        balanceDiff: parsed.balanceValidation.balanceDiff,
        currency: parsed.currency,
        totalRows: rows.length,
        duplicateCount: duplicateSkipped,
        ignoredCount: ignoredSkipped,
        rows: selectedRows.map((r) => ({
          txnDate: r.txnDate,
          sequence: r.sequence,
          originalDescription: r.originalDescription,
          originalHistory: r.originalHistory,
          complement: r.complement,
          externalId: r.externalId,
          amount: r.amount,
          direction: r.direction,
          bankBalance: r.bankBalance,
          sourceRef: r.sourceRef,
          dedupeHash: r.dedupeHash,
          processingStatus: r.hasBalanceWarning ? "review" : "imported",
        })),
      });

      let mappingSaved = false;
      if (parsed.parserName === "manual_table" && manualMapping && selectedBank) {
        try {
          const isPdfWithLayout = loadedFile.format === "pdf" && Boolean(pdfLayout);
          await saveBankStatementMapping(
            entity.id,
            user.uid,
            effectiveBankId,
            getBankLedgerDisplayName(selectedBank, accountById),
            manualMapping,
            loadedFile.activeSheetName ?? null,
            isPdfWithLayout
              ? {
                  pdfLayout,
                  pdfMapping: manualMapping,
                  existing: savedMappingForBank,
                }
              : {
                  existing: savedMappingForBank,
                },
          );
          mappingSaved = true;
        } catch {
          // Batch is already confirmed; do not roll back or mask import success
        }
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: extratosKeys.batches(entity.id) }),
        invalidateLedgerDerivedCaches(queryClient, entity.id, [
          "bank-transactions",
          "bank-transactions-scoped",
          "bank-transactions-page",
          "controls",
          "controls-by-kinds",
        ]),
      ]);

      toast.success(
        mappingSaved
          ? `${importedCount} movimento(s) importado(s) e layout salvo para esta conta.`
          : `${importedCount} movimento(s) importado(s) com sucesso.`,
      );
      setConfirmExtraOpen(false);
      resetWizard();
      void navigate({ to: "/extratos", search: { batchId } });
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao gravar a importação."));
    } finally {
      setSaving(false);
    }
  };

  const confirmImport = () => {
    if (!canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return;
    }
    if (duplicateFileLock?.isHardLocked) {
      toast.error(duplicateFileLock.message ?? "Este arquivo já foi importado nesta conta.");
      return;
    }
    if (stats.closedSelectedCount > 0) {
      toast.error(
        `Desmarque os ${stats.closedSelectedCount} movimento(s) em período encerrado antes de confirmar.`,
      );
      return;
    }
    const selectedRows = rows.filter((r) => r.selected);
    if (selectedRows.length === 0) {
      toast.error("Selecione pelo menos um lançamento para importar.");
      return;
    }
    if (requiresExtraConfirmation) {
      setConfirmExtraOpen(true);
      return;
    }
    void executeConfirmImport();
  };

  const invalidateAfterBatchDelete = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: extratosKeys.batches(entity.id) }),
      invalidateLedgerDerivedCaches(queryClient, entity.id, [
        "bank-transactions",
        "bank-transactions-scoped",
        "bank-transactions-page",
        "controls",
        "controls-by-kinds",
      ]),
    ]);
  };

  const loadDeleteAnalysis = async (batch: ImportBatchRecord) => {
    if (!user) return;
    setAnalyzingDelete(true);
    setDeleteAnalyzeError(null);
    setDeleteAnalysis(null);
    try {
      const result = await analyzeImportBatchDeletion(entity.id, user.uid, batch);
      if (!result) {
        toast.info("Este lote já foi removido.");
        setDeletingBatch(null);
        await invalidateAfterBatchDelete();
        return;
      }
      setDeleteAnalysis(result);
    } catch (err) {
      setDeleteAnalyzeError(
        friendlyError(err, "Não foi possível analisar os vínculos deste lote."),
      );
    } finally {
      setAnalyzingDelete(false);
    }
  };

  const openDeleteDialog = (batch: ImportBatchRecord) => {
    setDeletingBatch(batch);
    setDeleteReason("");
    setDeleteConfirmWord("");
    setDeleteProgress(null);
    setDeleteRunError(null);
    void loadDeleteAnalysis(batch);
  };

  const closeDeleteDialog = () => {
    if (deletingBusy) return;
    setDeletingBatch(null);
    setDeleteAnalysis(null);
    setDeleteAnalyzeError(null);
    setDeleteReason("");
    setDeleteConfirmWord("");
    setDeleteProgress(null);
    setDeleteRunError(null);
  };

  const confirmDeleteBatch = async () => {
    if (!user || !deletingBatch || !deleteAnalysis) return;
    if (deleteAnalysis.blockers.length > 0) return;
    if (deleteAnalysis.requiresStrongConfirmation) {
      if (deleteReason.trim().length < 3) {
        toast.error("Informe o motivo da exclusão (mínimo 3 caracteres).");
        return;
      }
      if (deleteConfirmWord.trim() !== "EXCLUIR") {
        toast.error('Digite "EXCLUIR" em maiúsculas para confirmar.');
        return;
      }
    }
    setDeletingBusy(true);
    setDeleteRunError(null);
    try {
      const result = await deleteImportBatchPermanently(entity.id, user.uid, deletingBatch, {
        reason: deleteReason.trim(),
        onProgress: (p) => setDeleteProgress(p),
      });
      await invalidateAfterBatchDelete();
      const parts: string[] = [];
      if (result.unreconciledMatchesCount > 0) {
        parts.push(`${result.unreconciledMatchesCount} conciliação(ões) desfeita(s)`);
      }
      if (result.deletedEntriesCount > 0) {
        parts.push(
          `${result.deletedEntriesCount} lançamento(s) do extrato excluído(s) definitivamente`,
        );
      }
      if (result.preservedPreExistingEntriesCount > 0) {
        parts.push(
          `${result.preservedPreExistingEntriesCount} lançamento(s) pré-existente(s) preservado(s)`,
        );
      }
      if (result.resetCounterpartiesCount > 0) {
        parts.push(
          `${result.resetCounterpartiesCount} transferência(s) de outro banco devolvida(s) para pendente`,
        );
      }
      parts.push(`${result.deletedBankCount} movimento(s) removido(s)`);
      toast.success(`Lote excluído: ${parts.join(", ")}.`);
      setDeletingBatch(null);
      setDeleteAnalysis(null);
      setDeleteProgress(null);
    } catch (err) {
      await invalidateAfterBatchDelete();
      if (err instanceof BatchDeletionBlockedError) {
        setDeleteRunError(err.message);
        await loadDeleteAnalysis(deletingBatch);
      } else {
        const message = friendlyError(
          err,
          "A exclusão foi interrompida antes de concluir. Você pode retomar com segurança do ponto onde parou.",
        );
        setDeleteRunError(message);
        toast.error(message);
        await loadDeleteAnalysis({ ...deletingBatch, status: "deleting" });
      }
    } finally {
      setDeletingBusy(false);
    }
  };

  const currency = parsed?.currency ?? selectedBank?.currency ?? entity.functionalCurrency;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
            Importações
          </h1>
          <p className="text-sm text-muted-foreground">
            {activeTab === "statements"
              ? "Importe extratos de qualquer banco em CSV, XLSX/XLS, PDF ou OFX. Layouts do Banco Inter, Mercado Pago e OFX são reconhecidos automaticamente; outros formatos abrem mapeamento manual com prévia."
              : "Importe lançamentos contábeis a partir de planilhas Excel (.xlsx) com validação de plano de contas e prévia completa."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {activeTab === "statements" ? (
            <Button variant="outline" size="sm" asChild>
              <Link to="/extratos">
                <Landmark className="mr-1.5 size-4" />
                Ver extratos bancários
              </Link>
            </Button>
          ) : (
            <Button variant="outline" size="sm" asChild>
              <Link to="/lancamentos">
                <FileSpreadsheet className="mr-1.5 size-4" />
                Ver lançamentos (Diário)
              </Link>
            </Button>
          )}
        </div>
      </div>

      {/* Section Tab Switcher */}
      <div
        role="tablist"
        aria-label="Tipo de importação"
        className="inline-flex flex-wrap rounded-lg border bg-muted/40 p-1 text-sm"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "statements"}
          onClick={() => setActiveTab("statements")}
          className={`flex items-center gap-2 rounded-md px-3.5 py-1.5 font-medium transition-colors ${
            activeTab === "statements"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Landmark className="size-4" />
          Extratos bancários
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "journal"}
          onClick={() => setActiveTab("journal")}
          className={`flex items-center gap-2 rounded-md px-3.5 py-1.5 font-medium transition-colors ${
            activeTab === "journal"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <FileSpreadsheet className="size-4" />
          Lançamentos contábeis (Planilha)
        </button>
        <Link
          to="/cartoes"
          className="flex items-center gap-2 rounded-md px-3.5 py-1.5 font-medium text-muted-foreground hover:bg-background"
        >
          Faturas de cartão (PDF)
        </Link>
      </div>

      {activeTab === "journal" ? (
        <JournalImportTab />
      ) : (
        <>
          {/* Upload / Selection Card */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Nova importação de extrato</CardTitle>
              <CardDescription>
                O arquivo é lido localmente no seu navegador antes de confirmar. Duplicidades e
                saldos são conferidos automaticamente.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {activeBanks.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed p-4 text-sm">
                  <span className="text-muted-foreground">
                    Cadastre primeiro uma conta bancária para vincular os extratos importados.
                  </span>
                  <Button size="sm" asChild>
                    <Link to="/contas-bancarias">Cadastrar conta bancária</Link>
                  </Button>
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
                  <div className="space-y-1.5">
                    <Label htmlFor="import-bank-select">Conta bancária de destino</Label>
                    <Select value={effectiveBankId} onValueChange={handleBankChange}>
                      <SelectTrigger id="import-bank-select">
                        <SelectValue placeholder="Selecione a conta bancária" />
                      </SelectTrigger>
                      <SelectContent>
                        {activeBanks.map((b) => (
                          <SelectItem key={b.id} value={b.id}>
                            {getBankSelectorLabel(b, accountById)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".pdf,.csv,.xls,.xlsx,.ofx,.qfx,.txt"
                      onChange={handleFileSelected}
                      className="hidden"
                    />
                    <Button
                      type="button"
                      disabled={!canEdit || reading || !effectiveBankId}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload className="mr-1.5 size-4" />
                      {reading
                        ? "Lendo arquivo..."
                        : loadedFile
                          ? "Trocar arquivo"
                          : "Selecionar extrato"}
                    </Button>
                    {loadedFile && (
                      <Button type="button" variant="ghost" size="sm" onClick={resetWizard}>
                        <X className="mr-1 size-4" />
                        Limpar
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {loadedFile && parsed && (
                <div className="space-y-4 border-t pt-4">
                  {/* File metadata & parser detection — clean typographic metadata */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {loadedFile.format === "pdf" ? (
                        <FileText className="size-4 shrink-0 text-primary" />
                      ) : (
                        <FileSpreadsheet className="size-4 shrink-0 text-primary" />
                      )}
                      <span className="font-medium text-foreground">{loadedFile.fileName}</span>
                      <span className="text-xs text-muted-foreground" aria-hidden="true">
                        ·
                      </span>
                      <span className="font-mono text-xs uppercase text-muted-foreground">
                        {loadedFile.format}
                      </span>
                      <span className="text-xs text-muted-foreground" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-xs text-muted-foreground">{parsed.parserLabel}</span>
                      {parsed.periodStart && parsed.periodEnd && (
                        <>
                          <span className="text-xs text-muted-foreground" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono text-xs text-muted-foreground tabular-nums">
                            {formatDate(parsed.periodStart)} a {formatDate(parsed.periodEnd)}
                          </span>
                        </>
                      )}
                    </div>

                    {(effectiveGrid && effectiveGrid.length > 0) ||
                    (loadedFile.format === "pdf" &&
                      loadedFile.pdfPositionedLines &&
                      loadedFile.pdfPositionedLines.length > 0) ? (
                      <Button
                        type="button"
                        variant={showManualMapping ? "secondary" : "outline"}
                        size="sm"
                        className="whitespace-nowrap shrink-0"
                        onClick={() => setShowManualMapping((v) => !v)}
                      >
                        <SlidersHorizontal className="mr-1.5 size-3.5" />
                        {loadedFile.format === "pdf" &&
                        loadedFile.pdfPositionedLines &&
                        loadedFile.pdfPositionedLines.length > 0
                          ? showManualMapping
                            ? "Ocultar ajuste de colunas"
                            : "Ajustar colunas do PDF"
                          : showManualMapping
                            ? "Ocultar mapeamento"
                            : "Mapear colunas"}
                      </Button>
                    ) : null}
                  </div>

                  {/* Hard Duplicate File Lock OR Resumable Notice */}
                  {duplicateFileLock?.isHardLocked && duplicateFileLock.batch && (
                    <div
                      role="alert"
                      className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive"
                    >
                      <div className="flex items-start gap-2">
                        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                        <div className="space-y-0.5">
                          <div className="font-semibold">
                            Importação bloqueada: arquivo já importado nesta conta
                          </div>
                          <div className="text-xs text-foreground">
                            {duplicateFileLock.message} Lote anterior enviado em{" "}
                            <span className="font-mono tabular-nums">
                              {formatDate(duplicateFileLock.batch.created_at)}
                            </span>{" "}
                            ({duplicateFileLock.batch.imported_count} movimento(s)).
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="whitespace-nowrap shrink-0 border-destructive/40 bg-background text-xs text-foreground"
                        onClick={() =>
                          void navigate({
                            to: "/extratos",
                            search: { batchId: duplicateFileLock.batch!.id },
                          })
                        }
                      >
                        <ExternalLink className="mr-1.5 size-3.5" />
                        Ver lote anterior
                      </Button>
                    </div>
                  )}

                  {duplicateFileLock?.status === "resumable" && duplicateFileLock.batch && (
                    <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                      <div>
                        <strong>Importação anterior interrompida:</strong>{" "}
                        {duplicateFileLock.message}
                      </div>
                    </div>
                  )}

                  {/* Closed Period Blocker */}
                  {stats.closedSelectedCount > 0 && closedUntil && (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive"
                    >
                      <div className="flex items-start gap-2">
                        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                        <div>
                          <div className="font-semibold">
                            Período contábil encerrado até {formatDate(closedUntil)}
                          </div>
                          <div className="text-xs text-foreground">
                            {stats.closedSelectedCount} movimento(s) selecionado(s) caem em data
                            encerrada (a partir de{" "}
                            {stats.closedEarliestDate ? formatDate(stats.closedEarliestDate) : "—"}
                            ). Desmarque essas linhas ou reabra o período para gravar.
                          </div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="whitespace-nowrap shrink-0 border-destructive/40 bg-background text-xs text-foreground"
                        onClick={uncheckClosedPeriodRows}
                      >
                        Desmarcar movimentos em período fechado
                      </Button>
                    </div>
                  )}

                  {/* Manual Column Mapping Panel (+ Visual PDF Column Editor when format is PDF) */}
                  {showManualMapping && manualMapping && effectiveGrid && (
                    <StatementManualMappingPanel
                      grid={effectiveGrid}
                      mapping={manualMapping}
                      sheets={loadedFile.sheets}
                      activeSheetName={loadedFile.activeSheetName}
                      hasSavedMapping={Boolean(savedMappingForBank)}
                      usedSavedMapping={parsed.usedSavedMapping}
                      clearingSavedMapping={clearingSavedMapping}
                      onChangeMapping={updateMappingField}
                      onResetAutoDetect={handleResetAutoDetect}
                      onClearSavedMapping={() => void handleClearSavedMapping()}
                      onSelectSheet={handleSelectSheet}
                      pdfPositionedLines={loadedFile.pdfPositionedLines}
                      pdfLayout={pdfLayout}
                      pdfValidRowCount={stats.total}
                      pdfErrorRowCount={stats.errorCount}
                      hasSavedPdfLayout={Boolean(savedMappingForBank?.pdfLayout)}
                      usedSavedPdfLayout={pdfLayoutSource === "saved"}
                      canSavePdfLayoutNow={Boolean(
                        canEdit &&
                        user &&
                        effectiveBankId &&
                        selectedBank &&
                        pdfLayout &&
                        manualMapping,
                      )}
                      savingPdfLayoutNow={savingPdfLayoutNow}
                      onChangePdfLayout={handleChangePdfLayout}
                      onCommitPdfLayout={handleCommitPdfLayout}
                      onSavePdfLayoutNow={() => void handleSavePdfLayoutNow()}
                    />
                  )}

                  {/* Balance & Summary Strip */}
                  <div
                    className={`grid gap-3 sm:grid-cols-2 ${
                      stats.errorCount > 0 ? "lg:grid-cols-6" : "lg:grid-cols-5"
                    }`}
                  >
                    <div className="rounded-md border p-3">
                      <div className="text-xs text-muted-foreground">Movimentos válidos</div>
                      <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                        {stats.total}
                      </div>
                      <div className="text-[11px] text-muted-foreground tabular-nums">
                        {stats.selectedCount} marcado(s)
                      </div>
                    </div>

                    <div className="rounded-md border p-3">
                      <div className="flex items-center gap-1 text-xs text-muted-foreground">
                        <ArrowDownLeft className="size-3.5 text-emerald-600" />
                        Entradas
                      </div>
                      <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                        {formatMoney(parsed.balanceValidation.totalIn, currency)}
                      </div>
                    </div>

                    <div className="rounded-md border p-3">
                      <div className="flex items-center gap-1 text-xs text-muted-foreground">
                        <ArrowUpRight className="size-3.5 text-rose-600" />
                        Saídas
                      </div>
                      <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-rose-600 dark:text-rose-400">
                        {formatMoney(-parsed.balanceValidation.totalOut, currency)}
                      </div>
                    </div>

                    <div className="rounded-md border p-3">
                      <div className="text-xs text-muted-foreground">
                        {parsed.balanceValidation.closingBalance !== null
                          ? "Saldo final (extrato)"
                          : "Resultado líquido"}
                      </div>
                      <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                        {parsed.balanceValidation.closingBalance !== null
                          ? formatMoney(parsed.balanceValidation.closingBalance, currency)
                          : formatMoney(parsed.balanceValidation.netChange, currency)}
                      </div>
                      {parsed.balanceValidation.openingBalance !== null && (
                        <div className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          Inicial: {formatMoney(parsed.balanceValidation.openingBalance, currency)}
                        </div>
                      )}
                    </div>

                    <div className="rounded-md border p-3">
                      <div className="text-xs text-muted-foreground">Validação de saldo</div>
                      <div className="mt-1 flex items-center gap-1.5 text-sm font-medium">
                        {parsed.balanceValidation.isBalanced === true && (
                          <>
                            <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />
                            <span className="text-emerald-700 dark:text-emerald-400">
                              Saldos conferem
                            </span>
                          </>
                        )}
                        {parsed.balanceValidation.isBalanced === false && (
                          <>
                            <AlertTriangle className="size-4 shrink-0 text-amber-600" />
                            <span className="font-mono text-amber-700 dark:text-amber-300 tabular-nums">
                              Dif.{" "}
                              {formatMoney(parsed.balanceValidation.balanceDiff ?? 0, currency)}
                            </span>
                          </>
                        )}
                        {parsed.balanceValidation.isBalanced === null && (
                          <span className="text-muted-foreground">Sem saldo no arquivo</span>
                        )}
                      </div>
                    </div>

                    {stats.errorCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setRowFilter("errors")}
                        className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-left transition-colors hover:bg-destructive/10"
                      >
                        <div className="text-xs text-destructive">Linhas com erro</div>
                        <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-destructive">
                          {stats.errorCount}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          Ignoradas · clique p/ ver
                        </div>
                      </button>
                    )}
                  </div>

                  {/* Notes & Warnings */}
                  {(parsed.notes.length > 0 || parsed.warnings.length > 0) && (
                    <div className="space-y-1.5 text-xs">
                      {parsed.warnings.map((w, idx) => (
                        <div
                          key={`w-${idx}`}
                          className="flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-amber-900 dark:text-amber-200"
                        >
                          <AlertTriangle className="size-3.5 shrink-0" />
                          <span>{w}</span>
                        </div>
                      ))}
                      {parsed.notes.length > 0 && (
                        <p className="text-muted-foreground">{parsed.notes.join(" · ")}</p>
                      )}
                    </div>
                  )}

                  {/* Preview Table Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        className="whitespace-nowrap"
                        variant={rowFilter === "all" ? "secondary" : "ghost"}
                        onClick={() => setRowFilter("all")}
                      >
                        Todos ({stats.total})
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="whitespace-nowrap"
                        variant={rowFilter === "new" ? "secondary" : "ghost"}
                        onClick={() => setRowFilter("new")}
                      >
                        Novos ({stats.newCount})
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="whitespace-nowrap"
                        variant={rowFilter === "duplicate" ? "secondary" : "ghost"}
                        onClick={() => setRowFilter("duplicate")}
                      >
                        Duplicados ({stats.duplicates})
                      </Button>
                      {stats.warnings > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          className="whitespace-nowrap"
                          variant={rowFilter === "warning" ? "secondary" : "ghost"}
                          onClick={() => setRowFilter("warning")}
                        >
                          Revisar saldo ({stats.warnings})
                        </Button>
                      )}
                      {stats.errorCount > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          className={`whitespace-nowrap ${
                            rowFilter === "errors"
                              ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                              : "text-destructive hover:bg-destructive/10 hover:text-destructive"
                          }`}
                          variant={rowFilter === "errors" ? "default" : "ghost"}
                          onClick={() => setRowFilter("errors")}
                        >
                          Com erro ({stats.errorCount})
                        </Button>
                      )}
                    </div>

                    {rowFilter !== "errors" && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="whitespace-nowrap"
                          onClick={selectOnlyNew}
                        >
                          Somente novos
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="whitespace-nowrap"
                          onClick={() => selectAllRows(!stats.allNewSelected)}
                        >
                          {stats.allNewSelected ? "Desmarcar todos" : "Marcar todos"}
                        </Button>
                      </div>
                    )}
                  </div>

                  {/* Preview Table: Error Rows OR Valid Rows */}
                  {rowFilter === "errors" ? (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">
                        As linhas abaixo não puderam ser interpretadas com o mapeamento atual e{" "}
                        <strong>não serão gravadas</strong>. Você pode ajustar as colunas acima ou
                        prosseguir importando somente as <strong>{stats.selectedCount}</strong>{" "}
                        linha(s) válida(s) selecionada(s).
                      </p>
                      <div className="max-h-[420px] overflow-auto rounded-md border">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead className="w-20">Linha</TableHead>
                              <TableHead className="w-28">Data lida</TableHead>
                              <TableHead>Descrição / Conteúdo bruto</TableHead>
                              <TableHead className="w-36">Valor lido</TableHead>
                              <TableHead>Motivo do erro</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {parsed.errorRows.map((errRow) => (
                              <TableRow key={`err-${errRow.rowNumber}`}>
                                <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                                  L{errRow.rowNumber}
                                </TableCell>
                                <TableCell className="whitespace-nowrap font-mono text-xs">
                                  {errRow.rawDate || "—"}
                                </TableCell>
                                <TableCell className="max-w-xs text-xs">
                                  <div className="truncate font-medium">
                                    {errRow.rawDescription || "—"}
                                  </div>
                                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                                    {errRow.rawText}
                                  </div>
                                </TableCell>
                                <TableCell className="whitespace-nowrap font-mono text-xs">
                                  {errRow.rawAmount || "—"}
                                </TableCell>
                                <TableCell className="text-xs font-medium text-destructive">
                                  {errRow.reason}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </div>
                  ) : rows.length === 0 ? (
                    <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                      Nenhum movimento válido reconhecido com a configuração atual.
                      {effectiveGrid && effectiveGrid.length > 0 && (
                        <span>
                          {" "}
                          Ajuste a linha de cabeçalho, o formato do valor ou as colunas no{" "}
                          <strong>Mapeamento manual</strong> acima.
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="max-h-[420px] overflow-auto rounded-md border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-10" />
                            <TableHead className="w-28">Data</TableHead>
                            <TableHead>Descrição</TableHead>
                            <TableHead className="w-32 text-right">Valor</TableHead>
                            <TableHead className="w-32 text-right">Saldo</TableHead>
                            <TableHead className="w-32">Situação</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filteredRows.map((row) => {
                            const inClosedPeriod = Boolean(
                              closedUntil && row.txnDate <= closedUntil,
                            );
                            return (
                              <TableRow
                                key={row.tempId}
                                className={!row.selected ? "opacity-55" : undefined}
                              >
                                <TableCell>
                                  <Checkbox
                                    checked={row.selected}
                                    onCheckedChange={(v) => toggleRow(row.tempId, Boolean(v))}
                                    aria-label={`Selecionar ${row.originalDescription}`}
                                  />
                                </TableCell>
                                <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">
                                  {formatDate(row.txnDate)}
                                </TableCell>
                                <TableCell>
                                  <div className="text-sm font-medium leading-snug">
                                    {row.originalDescription}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                    {row.originalHistory && <span>{row.originalHistory}</span>}
                                    {row.externalId && (
                                      <span className="font-mono">ID {row.externalId}</span>
                                    )}
                                    {row.duplicateReason && (
                                      <span className="text-amber-700 dark:text-amber-300">
                                        {row.duplicateReason}
                                      </span>
                                    )}
                                  </div>
                                </TableCell>
                                <TableCell
                                  className={`whitespace-nowrap text-right font-mono text-xs font-medium tabular-nums ${
                                    row.direction === "in"
                                      ? "text-emerald-600 dark:text-emerald-400"
                                      : "text-rose-600 dark:text-rose-400"
                                  }`}
                                >
                                  {formatMoney(row.amount, currency)}
                                </TableCell>
                                <TableCell className="whitespace-nowrap text-right font-mono text-xs tabular-nums text-muted-foreground">
                                  {row.bankBalance !== null
                                    ? formatMoney(row.bankBalance, currency)
                                    : "—"}
                                </TableCell>
                                <TableCell className="whitespace-nowrap text-xs">
                                  {inClosedPeriod ? (
                                    <span className="font-medium text-destructive">
                                      Período fechado
                                    </span>
                                  ) : row.isDuplicate ? (
                                    <span className="font-medium text-amber-700 dark:text-amber-300">
                                      Duplicado
                                    </span>
                                  ) : row.hasBalanceWarning ? (
                                    <span className="font-medium text-amber-700 dark:text-amber-300">
                                      Revisar saldo
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground">Novo</span>
                                  )}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}

                  {/* Confirm Action Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                    <div className="text-sm text-muted-foreground">
                      <strong className="tabular-nums">{stats.selectedCount}</strong> de{" "}
                      <span className="tabular-nums">{stats.total}</span> lançamento(s) válido(s)
                      marcado(s) para importação em{" "}
                      <strong>
                        {selectedBank ? getBankLedgerDisplayName(selectedBank, accountById) : ""}
                      </strong>
                      .
                      {stats.errorCount > 0 && (
                        <span className="ml-1 text-destructive">
                          ({stats.errorCount} linha(s) com erro serão ignoradas.)
                        </span>
                      )}
                      {existingKeysForBank.length > 0 && (
                        <span className="ml-1">
                          ({existingKeysForBank.length} já existiam nesta conta.)
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={resetWizard}
                        disabled={saving}
                      >
                        Cancelar
                      </Button>
                      <Button type="button" disabled={!canConfirmImport} onClick={confirmImport}>
                        {saving
                          ? "Importando..."
                          : duplicateFileLock?.isHardLocked
                            ? "Arquivo já importado"
                            : `Confirmar importação (${stats.selectedCount})`}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Import History */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Histórico de importações</CardTitle>
              <CardDescription>
                {batches.length === 0
                  ? "Nenhum extrato importado ainda."
                  : `${batches.length} lote(s) importado(s) nesta entidade.`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {loadingBatches ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  Carregando histórico...
                </p>
              ) : batchesError ? (
                <QueryErrorState
                  error={batchesErr}
                  title="Não foi possível carregar o histórico de importações"
                  onRetry={() => void refetchBatches()}
                />
              ) : batches.length === 0 ? (
                <div className="rounded-md border border-dashed py-8 text-center text-sm text-muted-foreground">
                  Selecione uma conta bancária e um arquivo acima para realizar sua primeira
                  importação.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Arquivo</TableHead>
                        <TableHead>Conta bancária</TableHead>
                        <TableHead>Período</TableHead>
                        <TableHead className="text-right">Movimentos</TableHead>
                        <TableHead>Saldos</TableHead>
                        <TableHead className="w-28 text-right">Ações</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {batches.map((b) => {
                        const balanced =
                          b.balance_diff !== null ? Math.abs(b.balance_diff) <= 0.01 : null;
                        return (
                          <TableRow key={b.id}>
                            <TableCell>
                              <div className="font-medium text-sm">{b.file_name}</div>
                              <Badge variant="outline">
                                {b.status === "confirmed"
                                  ? b.balance_diff
                                    ? "Com ressalvas"
                                    : "Concluído"
                                  : b.status === "deleting"
                                    ? "Exclusão incompleta • repita a exclusão"
                                    : b.status === "cancelled"
                                      ? "Cancelado"
                                      : (b.status === "failed" ? "Falha" : "Processando") +
                                        " • reenvie a mesma seleção para retomar"}
                              </Badge>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <Badge variant="outline" className="text-[10px]">
                                  {b.format.toUpperCase()}
                                </Badge>
                                <span>{PARSER_LABELS[b.parser_name] ?? b.parser_name}</span>
                                <span>· {formatDate(b.created_at)}</span>
                              </div>
                            </TableCell>
                            <TableCell className="text-sm">
                              {bankLabel(b.bank_account_id)}
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                              {b.period_start && b.period_end
                                ? `${formatDate(b.period_start)} a ${formatDate(b.period_end)}`
                                : "—"}
                            </TableCell>
                            <TableCell className="text-right text-xs">
                              <div className="font-medium">{b.imported_count} importado(s)</div>
                              {b.duplicate_count > 0 && (
                                <div className="text-muted-foreground">
                                  {b.duplicate_count} duplicado(s)
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-xs">
                              {balanced === true ? (
                                <Badge
                                  variant="secondary"
                                  className="text-emerald-700 dark:text-emerald-400"
                                >
                                  Confere
                                </Badge>
                              ) : balanced === false ? (
                                <Badge
                                  variant="outline"
                                  className="text-amber-700 dark:text-amber-300"
                                >
                                  Dif. {formatMoney(b.balance_diff ?? 0, b.currency)}
                                </Badge>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex items-center justify-end gap-1">
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="size-8"
                                  title="Ver movimentos no extrato"
                                  onClick={() =>
                                    void navigate({ to: "/extratos", search: { batchId: b.id } })
                                  }
                                >
                                  <ExternalLink className="size-4" />
                                </Button>
                                {canEdit &&
                                  (b.status === "deleting" ? (
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      className="h-8 gap-1 px-2 text-xs"
                                      title="Retomar exclusão interrompida com segurança"
                                      onClick={() => openDeleteDialog(b)}
                                    >
                                      <RotateCcw className="size-3.5" />
                                      Retomar
                                    </Button>
                                  ) : (
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      className="size-8 text-destructive hover:text-destructive"
                                      title="Excluir lote e movimentos"
                                      onClick={() => openDeleteDialog(b)}
                                    >
                                      <Trash2 className="size-4" />
                                    </Button>
                                  ))}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>

          <AlertDialog
            open={Boolean(deletingBatch)}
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
                  ) : deleteAnalysis?.isResuming ? (
                    <>
                      <RotateCcw className="size-5 text-destructive" />
                      Retomar exclusão de lote interrompida
                    </>
                  ) : deleteAnalysis?.requiresStrongConfirmation ? (
                    <>
                      <AlertTriangle className="size-5 text-destructive" />
                      Excluir lote e lançamentos definitivamente?
                    </>
                  ) : (
                    "Excluir lote de importação?"
                  )}
                </AlertDialogTitle>

                {analyzingDelete ? (
                  <AlertDialogDescription asChild>
                    <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      Analisando movimentações, lançamentos contábeis e bloqueios do lote...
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
                        onClick={() => deletingBatch && void loadDeleteAnalysis(deletingBatch)}
                      >
                        Tentar analisar novamente
                      </Button>
                    </div>
                  </AlertDialogDescription>
                ) : deleteAnalysis && !deleteAnalysis.requiresStrongConfirmation ? (
                  <AlertDialogDescription>
                    Esta ação removerá permanentemente o lote{" "}
                    <strong>{deletingBatch?.file_name}</strong> (
                    {bankLabel(deletingBatch?.bank_account_id ?? "")}) e todos os{" "}
                    <strong>{deleteAnalysis.totalBankTxns}</strong> movimento(s) bancário(s)
                    importados por ele
                    {deleteAnalysis.syncedPendingCount > 0
                      ? `, incluindo ${deleteAnalysis.syncedPendingCount} movimentação(ões) pendente(s) ainda não contabilizada(s)`
                      : ""}
                    . Você poderá importar o arquivo novamente depois.
                  </AlertDialogDescription>
                ) : deleteAnalysis && deletingBatch ? (
                  <AlertDialogDescription asChild>
                    <div className="space-y-3 pt-1 text-sm text-foreground">
                      {/* Batch Impact Summary */}
                      <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/40 p-3 text-xs">
                        <div className="col-span-2">
                          <span className="text-muted-foreground">Arquivo:</span>{" "}
                          <strong className="break-all">{deletingBatch.file_name}</strong>
                        </div>
                        <div className="col-span-2">
                          <span className="text-muted-foreground">Conta bancária:</span>{" "}
                          <strong>{bankLabel(deletingBatch.bank_account_id)}</strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Total de movimentos:</span>{" "}
                          <strong className="tabular-nums">{deleteAnalysis.totalBankTxns}</strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Saldo líquido afetado:</span>{" "}
                          <strong className="tabular-nums">
                            {formatMoney(
                              deleteAnalysis.netAmountCents / 100,
                              deletingBatch.currency,
                            )}
                          </strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Serão desconciliados:</span>{" "}
                          <strong className="tabular-nums">
                            {deleteAnalysis.reconciledMovementsCount} movimento(s)
                          </strong>
                          {deleteAnalysis.reconciledMatchesCount > 0 && (
                            <span className="text-muted-foreground">
                              {" "}
                              ({deleteAnalysis.reconciledMatchesCount} concil.)
                            </span>
                          )}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Lançamentos a excluir:</span>{" "}
                          <strong className="tabular-nums text-destructive">
                            {deleteAnalysis.entriesToDeleteCount}
                          </strong>
                          <span className="text-muted-foreground"> (gerados pelo extrato)</span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Pendentes no extrato:</span>{" "}
                          <strong className="tabular-nums">{deleteAnalysis.pendingCount}</strong>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Lançamentos preservados:</span>{" "}
                          <strong className="tabular-nums text-positive">
                            {deleteAnalysis.preservedPreExistingEntriesCount}
                          </strong>
                          <span className="text-muted-foreground"> (pré-existentes)</span>
                        </div>
                        {deleteAnalysis.externalTransferCount > 0 && (
                          <div className="col-span-2 border-t pt-1.5 text-amber-800 dark:text-amber-200">
                            <strong>{deleteAnalysis.externalTransferCount}</strong> transferência(s)
                            pareada(s) com outro banco terão o lançamento excluído definitivamente e
                            voltarão para <strong>pendente</strong> na outra conta (sem apagar o
                            outro extrato).
                          </div>
                        )}
                      </div>

                      {/* Blockers OR Confirmation Inputs */}
                      {deleteAnalysis.blockers.length > 0 ? (
                        <div className="space-y-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs">
                          <div className="font-semibold text-destructive">
                            Resolva os itens abaixo antes de excluir este lote (nenhum dado foi
                            alterado):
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
                            <strong>Atenção:</strong> ao confirmar, o sistema desconciliará{" "}
                            <strong>{deleteAnalysis.reconciledMovementsCount}</strong> movimento(s)
                            (<strong>{deleteAnalysis.reconciledMatchesCount}</strong>{" "}
                            conciliação(ões)), excluirá <strong>definitivamente</strong>{" "}
                            <strong>{deleteAnalysis.entriesToDeleteCount}</strong> lançamento(s)
                            contábil(is) gerado(s) por este extrato e removerá os{" "}
                            <strong>{deleteAnalysis.totalBankTxns}</strong> movimento(s) do lote.
                            {deleteAnalysis.preservedPreExistingEntriesCount > 0 && (
                              <span className="mt-1 block">
                                Os{" "}
                                <strong>{deleteAnalysis.preservedPreExistingEntriesCount}</strong>{" "}
                                lançamento(s) pré-existente(s) (planilha/manuais) conciliados com
                                este extrato serão{" "}
                                <strong>apenas desconciliados e preservados</strong>.
                              </span>
                            )}
                            <span className="mt-1 block">Esta ação não pode ser desfeita.</span>
                            {deleteAnalysis.isResuming && (
                              <span className="mt-1 block">
                                Retomada segura: registros já desconciliados ou excluídos
                                anteriormente serão pulados automaticamente até concluir a remoção
                                do lote.
                              </span>
                            )}
                          </div>

                          <div className="space-y-2.5">
                            <div className="space-y-1">
                              <Label htmlFor="batch-delete-reason" className="text-xs font-medium">
                                Motivo da exclusão (obrigatório)
                              </Label>
                              <Input
                                id="batch-delete-reason"
                                value={deleteReason}
                                onChange={(e) => setDeleteReason(e.target.value)}
                                disabled={deletingBusy}
                                placeholder="Ex.: Extrato Mercado Pago importado na conta Banco Inter por engano"
                                maxLength={300}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor="batch-delete-confirm" className="text-xs font-medium">
                                Digite <strong>EXCLUIR</strong> para confirmar a exclusão definitiva
                              </Label>
                              <Input
                                id="batch-delete-confirm"
                                value={deleteConfirmWord}
                                onChange={(e) => setDeleteConfirmWord(e.target.value)}
                                disabled={deletingBusy}
                                placeholder="EXCLUIR"
                                autoComplete="off"
                              />
                            </div>
                          </div>
                        </>
                      )}

                      {/* Progress Indicator */}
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

                      {/* Honest Error Feedback */}
                      {deleteRunError && (
                        <div className="rounded-md border border-destructive/50 bg-destructive/10 p-2.5 text-xs text-destructive">
                          <strong>Operação interrompida:</strong> {deleteRunError}
                          {deleteAnalysis.isResuming && (
                            <div className="mt-1 text-foreground">
                              Você pode clicar novamente em confirmar para retomar do ponto onde
                              parou.
                            </div>
                          )}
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
                      void confirmDeleteBatch();
                    }}
                    disabled={
                      deletingBusy ||
                      analyzingDelete ||
                      !deleteAnalysis ||
                      (deleteAnalysis.requiresStrongConfirmation &&
                        (deleteReason.trim().length < 3 || deleteConfirmWord.trim() !== "EXCLUIR"))
                    }
                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  >
                    {deletingBusy
                      ? "Processando..."
                      : deleteAnalysis?.isResuming
                        ? "Retomar exclusão"
                        : deleteAnalysis?.requiresStrongConfirmation
                          ? "Excluir lote definitivamente"
                          : "Excluir lote"}
                  </AlertDialogAction>
                )}
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <ConfirmDialog
            open={confirmExtraOpen}
            title={
              hasBalanceMismatch && stats.selectedDuplicates > 0
                ? "Confirmar importação com divergência de saldo e duplicados"
                : hasBalanceMismatch
                  ? "Confirmar importação com divergência de saldo"
                  : "Confirmar importação com movimentos duplicados"
            }
            description={[
              hasBalanceMismatch && parsed
                ? `O saldo final informado no extrato (${formatMoney(parsed.balanceValidation.closingBalance ?? 0, currency)}) difere do saldo calculado (${formatMoney(parsed.balanceValidation.computedClosingBalance ?? 0, currency)}) em ${formatMoney(parsed.balanceValidation.balanceDiff ?? 0, currency)}.`
                : null,
              stats.selectedDuplicates > 0
                ? `Você marcou ${stats.selectedDuplicates} linha(s) identificada(s) como duplicada(s) (já existentes no extrato ou repetidas neste arquivo).`
                : null,
              "Deseja gravar os movimentos selecionados mesmo assim?",
            ]
              .filter(Boolean)
              .join(" ")}
            confirmLabel="Confirmar e gravar mesmo assim"
            destructive
            busy={saving}
            onCancel={() => setConfirmExtraOpen(false)}
            onConfirm={() => void executeConfirmImport()}
          />
        </>
      )}
    </div>
  );
}
