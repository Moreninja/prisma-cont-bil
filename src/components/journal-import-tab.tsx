import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Loader2,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { keys, useAccounts } from "@/hooks/use-cadastros";
import { clearCatalogCache } from "@/lib/catalog-cache";
import { invalidateLedgerDerivedCaches } from "@/lib/query-cache-patch";
import { listControlsByKinds } from "@/integrations/firebase/controls";
import {
  createAccountsFromSpreadsheetPlan,
  extractJournalImportBatches,
  inspectJournalImportBatchUndo,
  runJournalSpreadsheetImport,
  undoJournalImportBatchPermanently,
  type JournalImportBatchRecord,
  type JournalImportProgress,
  type JournalImportUndoAnalysis,
} from "@/integrations/firebase/journal-spreadsheet-import";
import {
  JournalDeletionBlockedError,
  type JournalDeletionProgress,
} from "@/integrations/firebase/journal-delete";
import {
  evaluateJournalSpreadsheetImport,
  readJournalSpreadsheetFile,
  type ParsedJournalWorkbook,
  type SpreadsheetPlanAccount,
} from "@/lib/journal-spreadsheet-import";
import { natureLabel } from "@/lib/accounts";
import { formatDate, formatMoney, friendlyError } from "@/lib/format";
import { AccountCombobox } from "@/components/account-combobox";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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

type PreviewRowFilter = "all" | "valid" | "closing" | "error";
type AccountFilter = "unresolved" | "all";

const ROWS_PER_PAGE = 50;

export function JournalImportTab() {
  const { user } = useAuth();
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const accountsQuery = useAccounts(entity.id);
  const controlsQuery = useQuery({
    queryKey: ["controls-by-kinds", entity.id, user?.uid ?? "", "period", "journal_import"],
    enabled: Boolean(entity.id) && Boolean(user?.uid),
    staleTime: 2 * 60 * 1000,
    queryFn: () => listControlsByKinds(entity.id, user!.uid, ["period", "journal_import"]),
  });

  const accounts = useMemo(() => accountsQuery.data ?? [], [accountsQuery.data]);
  const allControls = useMemo(() => controlsQuery.data ?? [], [controlsQuery.data]);

  const analyticActiveAccounts = useMemo(
    () => accounts.filter((a) => a.account_type === "analytic" && a.is_active),
    [accounts],
  );

  const closedUntil = useMemo(
    () => allControls.find((c) => c.id === "period")?.date ?? "",
    [allControls],
  );

  const importedBatches = useMemo(() => extractJournalImportBatches(allControls), [allControls]);

  const [workbook, setWorkbook] = useState<ParsedJournalWorkbook | null>(null);
  const [manualMappings, setManualMappings] = useState<Record<string, string>>({});
  const [reading, setReading] = useState(false);
  const [creatingAccounts, setCreatingAccounts] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<JournalImportProgress | null>(null);
  const [rowFilter, setRowFilter] = useState<PreviewRowFilter>("all");
  const [accountFilter, setAccountFilter] = useState<AccountFilter>("unresolved");
  const [page, setPage] = useState(1);

  // Undo batch modal state
  const [undoBatch, setUndoBatch] = useState<JournalImportBatchRecord | null>(null);
  const [undoAnalysis, setUndoAnalysis] = useState<JournalImportUndoAnalysis | null>(null);
  const [analyzingUndo, setAnalyzingUndo] = useState(false);
  const [undoAnalyzeError, setUndoAnalyzeError] = useState<string | null>(null);
  const [undoConfirmWord, setUndoConfirmWord] = useState("");
  const [undoProgress, setUndoProgress] = useState<JournalDeletionProgress | null>(null);
  const [undoRunError, setUndoRunError] = useState<string | null>(null);
  const [undoingBusy, setUndoingBusy] = useState(false);

  const evaluation = useMemo(() => {
    if (!workbook) return null;
    return evaluateJournalSpreadsheetImport({
      workbook,
      existingAccounts: accounts,
      manualMappings,
      closedUntil,
      existingBatches: importedBatches,
    });
  }, [workbook, accounts, manualMappings, closedUntil, importedBatches]);

  const invalidateAfterChanges = async () => {
    if (user?.uid) {
      clearCatalogCache(user.uid, entity.id, "accounts");
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: keys.accounts(entity.id) }),
      invalidateLedgerDerivedCaches(queryClient, entity.id, ["controls", "controls-by-kinds"]),
    ]);
  };

  const resetPreview = () => {
    setWorkbook(null);
    setManualMappings({});
    setRowFilter("all");
    setAccountFilter("unresolved");
    setPage(1);
    setProgress(null);
  };

  const handleFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    setReading(true);
    try {
      const parsed = await readJournalSpreadsheetFile(file);
      setWorkbook(parsed);
      setManualMappings({});
      setRowFilter("all");
      setAccountFilter("unresolved");
      setPage(1);
      setProgress(null);
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível ler a planilha de lançamentos."));
    } finally {
      setReading(false);
    }
  };

  const handleCreatePlanAccounts = async (targets: readonly SpreadsheetPlanAccount[]) => {
    if (!user || !workbook || !canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return;
    }
    if (targets.length === 0 || creatingAccounts || importing) return;

    setCreatingAccounts(true);
    setProgress({
      phase: "creating_accounts",
      label: "Preparando criação das contas no plano...",
      current: 0,
      total: targets.length,
    });
    try {
      const result = await createAccountsFromSpreadsheetPlan({
        entityId: entity.id,
        ownerId: user.uid,
        targetPlanAccounts: targets,
        allPlanAccounts: workbook.planAccounts,
        existingAccounts: accounts,
        onProgress: setProgress,
      });
      await queryClient.refetchQueries({ queryKey: keys.accounts(entity.id) });
      toast.success(
        result.createdCount === 1
          ? "1 conta criada no plano de contas."
          : `${result.createdCount} contas criadas no plano de contas (incluindo contas superiores necessárias).`,
      );
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao criar contas a partir da planilha."));
    } finally {
      setCreatingAccounts(false);
      setProgress(null);
    }
  };

  const handleConfirmImport = async () => {
    if (!user || !workbook || !evaluation) return;
    if (!canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return;
    }
    if (!evaluation.canImport) {
      toast.error("Resolva todas as pendências ou bloqueios antes de importar.");
      return;
    }
    if (importing || creatingAccounts) {
      toast.info("Já existe uma operação em andamento. Aguarde a conclusão.");
      return;
    }

    setImporting(true);
    setProgress({
      phase: "validating",
      label: "Iniciando importação em blocos...",
      current: 0,
      total: evaluation.validRows.length,
    });
    try {
      const result = await runJournalSpreadsheetImport({
        entityId: entity.id,
        ownerId: user.uid,
        fileName: workbook.fileName,
        fileSha256: workbook.fileSha256,
        sheetName: workbook.entriesSheetName,
        currency: entity.functionalCurrency || "BRL",
        rows: evaluation.validRows,
        onProgress: setProgress,
      });
      await invalidateAfterChanges();
      toast.success(
        result.resumed
          ? `Importação retomada e concluída: ${result.importedCount} lançamento(s) confirmados no lote.`
          : `${result.importedCount} lançamento(s) importado(s) com sucesso (${result.closingCount} de encerramento).`,
      );
      resetPreview();
    } catch (err) {
      await invalidateAfterChanges();
      toast.error(
        friendlyError(
          err,
          "A importação foi interrompida. Você pode retomar com o mesmo arquivo sem duplicar lançamentos.",
        ),
      );
    } finally {
      setImporting(false);
      setProgress(null);
    }
  };

  const openUndoDialog = async (batch: JournalImportBatchRecord) => {
    if (!user) return;
    if (!canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return;
    }
    setUndoBatch(batch);
    setUndoAnalysis(null);
    setUndoAnalyzeError(null);
    setUndoConfirmWord("");
    setUndoProgress(null);
    setUndoRunError(null);
    setAnalyzingUndo(true);
    try {
      const analysis = await inspectJournalImportBatchUndo(entity.id, user.uid, batch);
      setUndoAnalysis(analysis);
    } catch (err) {
      setUndoAnalyzeError(friendlyError(err, "Erro ao analisar o lote para exclusão."));
    } finally {
      setAnalyzingUndo(false);
    }
  };

  const handleConfirmUndo = async () => {
    if (!user || !undoBatch || !undoAnalysis || undoingBusy) return;
    if (undoAnalysis.deletionAnalysis.blockers.length > 0) return;
    if (undoConfirmWord.trim().toUpperCase() !== "EXCLUIR") return;

    setUndoingBusy(true);
    setUndoRunError(null);
    setUndoProgress({
      phase: "validating",
      label: "Verificando integridade do lote...",
      current: 0,
      total: 1,
    });
    try {
      const result = await undoJournalImportBatchPermanently(entity.id, user.uid, undoBatch, {
        onProgress: setUndoProgress,
      });
      await invalidateAfterChanges();
      toast.success(
        `Lote desfeito definitivamente: ${result.deletionResult.deletedEntriesCount} lançamento(s) e ${result.deletionResult.deletedLinesCount} partida(s) excluídos.`,
      );
      setUndoBatch(null);
      setUndoAnalysis(null);
      setUndoProgress(null);
    } catch (err) {
      await invalidateAfterChanges();
      const message =
        err instanceof JournalDeletionBlockedError
          ? err.message
          : friendlyError(err, "Erro ao desfazer o lote de lançamentos.");
      setUndoRunError(message);
      toast.error(message);
    } finally {
      setUndoingBusy(false);
    }
  };

  const filteredAccounts = useMemo(() => {
    if (!evaluation) return [];
    if (accountFilter === "all") return evaluation.accounts;
    return evaluation.accounts.filter((a) => a.status !== "matched" && a.status !== "mapped");
  }, [evaluation, accountFilter]);

  const filteredRows = useMemo(() => {
    if (!evaluation) return [];
    switch (rowFilter) {
      case "valid":
        return evaluation.rows.filter((r) => r.valid);
      case "closing":
        return evaluation.rows.filter((r) => r.isClosing);
      case "error":
        return evaluation.rows.filter((r) => !r.valid);
      default:
        return evaluation.rows;
    }
  }, [evaluation, rowFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / ROWS_PER_PAGE));
  const safePage = Math.min(page, totalPages);
  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * ROWS_PER_PAGE;
    return filteredRows.slice(start, start + ROWS_PER_PAGE);
  }, [filteredRows, safePage]);

  const currency = entity.functionalCurrency || "BRL";

  if (accountsQuery.isError || controlsQuery.isError) {
    return (
      <QueryErrorState
        title="Não foi possível carregar os dados para importação de lançamentos"
        error={accountsQuery.error ?? controlsQuery.error}
        onRetry={() => {
          void accountsQuery.refetch();
          void controlsQuery.refetch();
        }}
      />
    );
  }

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <div className="space-y-5">
      {/* Upload & Preview Card */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="text-base">
                Importar lançamentos contábeis por planilha (.xlsx)
              </CardTitle>
              <CardDescription>
                Lê localmente a aba <strong>Lançamentos</strong> (Data, Débito, Crédito, Valor,
                Histórico, Documento, Encerramento?) e usa a aba <strong>Plano de Contas</strong>{" "}
                para criar contas ausentes.
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls"
                onChange={handleFileSelected}
                className="hidden"
              />
              <Button
                type="button"
                disabled={!canEdit || reading || importing || creatingAccounts}
                onClick={() => fileInputRef.current?.click()}
              >
                {reading ? (
                  <Loader2 className="mr-1.5 size-4 animate-spin" />
                ) : (
                  <Upload className="mr-1.5 size-4" />
                )}
                {reading
                  ? "Lendo planilha..."
                  : workbook
                    ? "Trocar planilha"
                    : "Selecionar planilha (.xlsx)"}
              </Button>
              {workbook && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={importing || creatingAccounts}
                  onClick={resetPreview}
                >
                  <X className="mr-1 size-4" />
                  Limpar
                </Button>
              )}
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {!workbook && (
            <div className="rounded-md border border-dashed p-5 text-sm text-muted-foreground space-y-1.5">
              <p className="font-medium text-foreground">Formato suportado</p>
              <p>
                Planilhas Excel (.xlsx / .xls) com aba <strong>Lançamentos</strong> contendo as
                colunas <code>Data</code>, <code>Débito</code>, <code>Crédito</code>,{" "}
                <code>Valor</code>, <code>Histórico</code>, <code>Documento</code> e{" "}
                <code>Encerramento?</code>. A coluna <code>Parcelas</code> é ignorada (importação 1
                para 1).
              </p>
              <p>
                Contas são reconhecidas pelo nome sem diferenciar maiúsculas/minúsculas ou acentos.
                Lançamentos marcados com <code>Encerramento? = SIM</code> são mantidos no Diário e
                Balanço e desconsiderados na DRE e Dashboard.
              </p>
            </div>
          )}

          {workbook && evaluation && (
            <>
              {/* File header & notes */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <FileSpreadsheet className="size-4 shrink-0 text-primary" />
                  <span className="font-medium truncate">{workbook.fileName}</span>
                  <span className="text-muted-foreground">·</span>
                  <span className="text-muted-foreground">Aba {workbook.entriesSheetName}</span>
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">
                  SHA-256: {workbook.fileSha256.slice(0, 12)}…
                </span>
              </div>

              {/* Duplicate file blocker */}
              {evaluation.duplicateBatch && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-md border border-destructive/40 bg-destructive/5 p-3.5 text-sm text-destructive"
                >
                  <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-medium">Este arquivo já foi importado anteriormente</p>
                    <p className="text-xs text-destructive/90">
                      O lote &ldquo;{evaluation.duplicateBatch.fileName}&rdquo; (
                      {evaluation.duplicateBatch.importedCount} lançamentos em{" "}
                      {formatDate(evaluation.duplicateBatch.date)}) possui o mesmo conteúdo. Para
                      evitar duplicidade, desfaça o lote anterior na lista abaixo antes de
                      reimportar.
                    </p>
                  </div>
                </div>
              )}

              {/* Resumable interrupted batch notice */}
              {evaluation.resumableBatch && (
                <div className="flex items-start gap-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-3.5 text-sm text-amber-900 dark:text-amber-200">
                  <RotateCcw className="mt-0.5 size-4 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-medium">Importação anterior interrompida detectada</p>
                    <p className="text-xs opacity-90">
                      O lote anterior gravou {evaluation.resumableBatch.importedCount} de{" "}
                      {evaluation.totalRows} lançamentos. Ao confirmar, o sistema retomará
                      exatamente do ponto onde parou sem duplicar os lançamentos já gravados.
                    </p>
                  </div>
                </div>
              )}

              {/* Closed period blocker */}
              {evaluation.closedPeriodRowsCount > 0 && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-md border border-destructive/40 bg-destructive/5 p-3.5 text-sm text-destructive"
                >
                  <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                  <div className="space-y-0.5">
                    <p className="font-medium">
                      Período encerrado até {formatDate(evaluation.closedUntil)}
                    </p>
                    <p className="text-xs text-destructive/90">
                      {evaluation.closedPeriodRowsCount} lançamento(s) da planilha estão em data
                      encerrada. Reabra o período em{" "}
                      <Link to="/periodos" className="underline font-medium">
                        Fechamento de Períodos
                      </Link>{" "}
                      antes de confirmar a importação.
                    </p>
                  </div>
                </div>
              )}

              {/* 4-Metric Preview Strip */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-md border p-3.5">
                  <p className="text-xs text-muted-foreground">Lançamentos lidos</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums">
                    {evaluation.validRowsCount}{" "}
                    <span className="text-sm font-normal text-muted-foreground">
                      / {evaluation.totalRows}
                    </span>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {evaluation.closingRowsCount > 0
                      ? `${evaluation.closingRowsCount} de encerramento (apuração)`
                      : "Sem linhas de encerramento"}
                  </p>
                </div>

                <div className="rounded-md border p-3.5">
                  <p className="text-xs text-muted-foreground">Período</p>
                  <p className="mt-1 text-base font-semibold tabular-nums">
                    {evaluation.dateStart && evaluation.dateEnd
                      ? `${formatDate(evaluation.dateStart)} a ${formatDate(evaluation.dateEnd)}`
                      : "—"}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {evaluation.errorRowsCount > 0
                      ? `${evaluation.errorRowsCount} linha(s) com erro`
                      : "Todas as linhas válidas"}
                  </p>
                </div>

                <div className="rounded-md border p-3.5">
                  <p className="text-xs text-muted-foreground">Soma dos lançamentos</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums">
                    {formatMoney(evaluation.totalAmountCents / 100, currency)}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Débito = Crédito (partidas dobradas)
                  </p>
                </div>

                <div className="rounded-md border p-3.5">
                  <p className="text-xs text-muted-foreground">Contas da planilha</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums">
                    {evaluation.matchedAccountsCount}{" "}
                    <span className="text-sm font-normal text-muted-foreground">
                      / {evaluation.accounts.length}
                    </span>
                  </p>
                  <p
                    className={`mt-0.5 text-xs ${
                      evaluation.unresolvedAccountsCount > 0
                        ? "text-amber-700 dark:text-amber-400 font-medium"
                        : "text-emerald-700 dark:text-emerald-400"
                    }`}
                  >
                    {evaluation.unresolvedAccountsCount > 0
                      ? `${evaluation.unresolvedAccountsCount} conta(s) para criar ou mapear`
                      : "Todas as contas resolvidas"}
                  </p>
                </div>
              </div>

              {/* Account Resolution & Creation Section */}
              <div className="rounded-md border">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/20 px-4 py-3">
                  <div>
                    <h3 className="text-sm font-semibold">Mapeamento de contas</h3>
                    <p className="text-xs text-muted-foreground">
                      Contas ausentes podem ser criadas direto da aba Plano de Contas da planilha ou
                      mapeadas para uma conta analítica ativa já cadastrada.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex rounded-md border bg-background p-0.5 text-xs">
                      <button
                        type="button"
                        onClick={() => setAccountFilter("unresolved")}
                        className={`rounded px-2.5 py-1 font-medium transition-colors ${
                          accountFilter === "unresolved"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        Pendentes ({evaluation.unresolvedAccountsCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => setAccountFilter("all")}
                        className={`rounded px-2.5 py-1 font-medium transition-colors ${
                          accountFilter === "all"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        Todas ({evaluation.accounts.length})
                      </button>
                    </div>
                    {evaluation.creatableMissingAccounts.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={!canEdit || creatingAccounts || importing}
                        onClick={() =>
                          void handleCreatePlanAccounts(evaluation.creatableMissingAccounts)
                        }
                      >
                        {creatingAccounts ? (
                          <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                        ) : (
                          <Plus className="mr-1.5 size-3.5" />
                        )}
                        Criar todas da planilha ({evaluation.creatableMissingAccounts.length})
                      </Button>
                    )}
                  </div>
                </div>

                {filteredAccounts.length === 0 ? (
                  <div className="flex items-center gap-2 px-4 py-3 text-xs text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="size-4 shrink-0" />
                    Todas as {evaluation.accounts.length} contas referenciadas na planilha estão
                    mapeadas para contas analíticas ativas.
                  </div>
                ) : (
                  <div className="max-h-80 overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Conta na planilha</TableHead>
                          <TableHead className="w-20 text-right">Usos</TableHead>
                          <TableHead>Situação</TableHead>
                          <TableHead className="w-[340px]">Ação (criar ou mapear)</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredAccounts.map((acc) => {
                          const isOk = acc.status === "matched" || acc.status === "mapped";
                          return (
                            <TableRow key={acc.normalizedName}>
                              <TableCell className="font-medium text-xs">
                                {acc.displayName}
                              </TableCell>
                              <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                                {acc.occurrences}
                              </TableCell>
                              <TableCell className="text-xs">
                                <span
                                  className={
                                    isOk
                                      ? "text-emerald-700 dark:text-emerald-400"
                                      : "text-amber-700 dark:text-amber-400"
                                  }
                                >
                                  {acc.message}
                                </span>
                              </TableCell>
                              <TableCell>
                                <div className="flex flex-wrap items-center gap-2">
                                  {acc.creatablePlanAccount && !isOk && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-8 text-xs"
                                      disabled={!canEdit || creatingAccounts || importing}
                                      onClick={() =>
                                        void handleCreatePlanAccounts([acc.creatablePlanAccount!])
                                      }
                                      title={`Código ${acc.creatablePlanAccount.code} · Natureza ${natureLabel(acc.creatablePlanAccount.nature)}`}
                                    >
                                      <Plus className="mr-1 size-3" />
                                      Criar {acc.creatablePlanAccount.code}
                                    </Button>
                                  )}
                                  {!acc.creatablePlanAccount &&
                                    acc.planCandidates.length > 1 &&
                                    !isOk &&
                                    acc.planCandidates.map((cand) => (
                                      <Button
                                        key={cand.code}
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="h-8 text-xs"
                                        disabled={!canEdit || creatingAccounts || importing}
                                        onClick={() => void handleCreatePlanAccounts([cand])}
                                      >
                                        <Plus className="mr-1 size-3" />
                                        Criar {cand.code}
                                      </Button>
                                    ))}
                                  <div className="min-w-[210px] flex-1">
                                    <AccountCombobox
                                      size="sm"
                                      accounts={analyticActiveAccounts}
                                      value={
                                        manualMappings[acc.normalizedName] ??
                                        acc.resolvedAccount?.id ??
                                        ""
                                      }
                                      onValueChange={(nextId) => {
                                        setManualMappings((prev) => {
                                          const copy = { ...prev };
                                          if (!nextId || nextId === "__auto__") {
                                            delete copy[acc.normalizedName];
                                          } else {
                                            copy[acc.normalizedName] = nextId;
                                          }
                                          return copy;
                                        });
                                      }}
                                      {...(manualMappings[acc.normalizedName]
                                        ? {
                                            clearOption: {
                                              value: "__auto__",
                                              label: "Usar correspondência automática",
                                            },
                                          }
                                        : {})}
                                      placeholder="Mapear para conta existente..."
                                      disabled={!canEdit || creatingAccounts || importing}
                                    />
                                  </div>
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>

              {/* Preview Table */}
              <div className="rounded-md border">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {(
                      [
                        ["all", `Todos (${evaluation.totalRows})`],
                        ["valid", `Válidos (${evaluation.validRowsCount})`],
                        ["closing", `Encerramento (${evaluation.closingRowsCount})`],
                        ["error", `Com erro (${evaluation.errorRowsCount})`],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setRowFilter(key);
                          setPage(1);
                        }}
                        className={`rounded px-2.5 py-1 font-medium transition-colors ${
                          rowFilter === key
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>
                      Página {safePage} de {totalPages}
                    </span>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="size-7"
                      disabled={safePage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="size-7"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    >
                      <ChevronRight className="size-3.5" />
                    </Button>
                  </div>
                </div>

                <div className="max-h-[420px] overflow-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-14">Linha</TableHead>
                        <TableHead className="w-24">Data</TableHead>
                        <TableHead>Débito</TableHead>
                        <TableHead>Crédito</TableHead>
                        <TableHead className="w-28 text-right">Valor</TableHead>
                        <TableHead>Histórico</TableHead>
                        <TableHead className="w-44">Validação</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pagedRows.length === 0 ? (
                        <TableRow>
                          <TableCell
                            colSpan={7}
                            className="py-8 text-center text-xs text-muted-foreground"
                          >
                            Nenhuma linha encontrada neste filtro.
                          </TableCell>
                        </TableRow>
                      ) : (
                        pagedRows.map((r) => (
                          <TableRow
                            key={r.rowIndex}
                            className={!r.valid ? "bg-destructive/5" : undefined}
                          >
                            <TableCell className="font-mono text-xs text-muted-foreground">
                              {r.excelRowNo}
                            </TableCell>
                            <TableCell className="text-xs tabular-nums whitespace-nowrap">
                              {r.entryDate ? formatDate(r.entryDate) : "Inválida"}
                            </TableCell>
                            <TableCell className="text-xs">
                              <div>{r.debitName || "—"}</div>
                              {r.debitAccountCode && (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {r.debitAccountCode}
                                </span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs">
                              <div>{r.creditName || "—"}</div>
                              {r.creditAccountCode && (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {r.creditAccountCode}
                                </span>
                              )}
                            </TableCell>
                            <TableCell className="text-right text-xs font-medium tabular-nums whitespace-nowrap">
                              {r.amountCents !== null
                                ? formatMoney(r.amountCents / 100, currency)
                                : "Inválido"}
                            </TableCell>
                            <TableCell className="text-xs max-w-[260px]">
                              <p className="truncate" title={r.description}>
                                {r.description}
                              </p>
                              {r.isClosing && (
                                <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
                                  Encerramento (apuração)
                                </span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs">
                              {r.valid ? (
                                <span className="text-emerald-700 dark:text-emerald-400">
                                  Pronto
                                </span>
                              ) : (
                                <span className="text-destructive">{r.errors.join(" ")}</span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>

              {/* Progress bar */}
              {progress && (
                <div className="space-y-1.5 rounded-md border bg-muted/20 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium flex items-center gap-1.5">
                      <Loader2 className="size-3.5 animate-spin" />
                      {progress.label}
                    </span>
                    <span className="tabular-nums text-muted-foreground">{progressPct}%</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full bg-primary transition-all duration-150"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Confirm CTA */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                <div className="text-xs text-muted-foreground space-y-0.5">
                  {workbook.notes.map((note, idx) => (
                    <p key={idx}>{note}</p>
                  ))}
                </div>
                <Button
                  type="button"
                  disabled={!canEdit || !evaluation.canImport || importing || creatingAccounts}
                  onClick={() => void handleConfirmImport()}
                >
                  {importing ? (
                    <Loader2 className="mr-1.5 size-4 animate-spin" />
                  ) : (
                    <BookOpen className="mr-1.5 size-4" />
                  )}
                  {importing
                    ? "Importando lançamentos..."
                    : evaluation.resumableBatch
                      ? `Retomar importação (${evaluation.validRowsCount} lançamentos)`
                      : `Importar ${evaluation.validRowsCount} lançamento(s)`}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Imported Journal Batches History */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Lotes de lançamentos importados</CardTitle>
          <CardDescription>
            Cada planilha importada gera um lote identificável. Desfazer um lote exclui
            definitivamente todos os lançamentos e partidas vinculados a ele.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {controlsQuery.isLoading ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              Carregando lotes importados...
            </div>
          ) : importedBatches.length === 0 ? (
            <div className="rounded-md border border-dashed py-8 text-center text-sm text-muted-foreground">
              Nenhuma planilha de lançamentos importada ainda.
            </div>
          ) : (
            <div className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Arquivo</TableHead>
                    <TableHead>Período</TableHead>
                    <TableHead className="text-right">Lançamentos</TableHead>
                    <TableHead className="text-right">Soma</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-36 text-right">Ações</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {importedBatches.map((batch) => {
                    const statusText =
                      batch.status === "confirmed"
                        ? "Confirmado"
                        : batch.status === "undone"
                          ? "Desfeito (excluído)"
                          : batch.status === "importing"
                            ? "Em andamento / incompleto"
                            : "Interrompido — pode retomar ou desfazer";
                    const statusColor =
                      batch.status === "confirmed"
                        ? "text-emerald-700 dark:text-emerald-400"
                        : batch.status === "undone"
                          ? "text-muted-foreground"
                          : "text-amber-700 dark:text-amber-400";
                    return (
                      <TableRow key={batch.id}>
                        <TableCell className="text-xs">
                          <div className="font-medium">{batch.fileName}</div>
                          <div className="text-[11px] text-muted-foreground">
                            Importado em {formatDate(batch.date)}
                            {batch.closingCount > 0
                              ? ` · ${batch.closingCount} encerramento(s)`
                              : ""}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs tabular-nums whitespace-nowrap">
                          {batch.dateStart && batch.dateEnd
                            ? `${formatDate(batch.dateStart)} a ${formatDate(batch.dateEnd)}`
                            : "—"}
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums">
                          {batch.importedCount} / {batch.totalRows}
                        </TableCell>
                        <TableCell className="text-right text-xs font-medium tabular-nums whitespace-nowrap">
                          {formatMoney(batch.totalAmountCents / 100, currency)}
                        </TableCell>
                        <TableCell className={`text-xs font-medium ${statusColor}`}>
                          {statusText}
                        </TableCell>
                        <TableCell className="text-right">
                          {batch.status !== "undone" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-8 text-xs text-destructive hover:text-destructive"
                              disabled={!canEdit || importing || undoingBusy}
                              onClick={() => void openUndoDialog(batch)}
                            >
                              <Trash2 className="mr-1 size-3.5" />
                              Desfazer lote
                            </Button>
                          )}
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

      {/* Undo Batch Strong Confirmation Dialog */}
      <AlertDialog
        open={undoBatch !== null}
        onOpenChange={(open) => {
          if (!open && !undoingBusy) {
            setUndoBatch(null);
            setUndoAnalysis(null);
            setUndoProgress(null);
            setUndoRunError(null);
          }
        }}
      >
        <AlertDialogContent className="max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Desfazer lote de lançamentos definitivamente</AlertDialogTitle>
            <AlertDialogDescription>
              Esta ação excluirá permanentemente todos os lançamentos e partidas do lote{" "}
              <strong>{undoBatch?.fileName}</strong>. Após desfazer, o arquivo poderá ser
              reimportado.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="space-y-3 text-sm">
            {analyzingUndo && (
              <div className="flex items-center gap-2 py-4 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Verificando lançamentos, períodos e conciliações do lote...
              </div>
            )}

            {undoAnalyzeError && (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
              >
                {undoAnalyzeError}
              </div>
            )}

            {undoAnalysis && (
              <>
                <div className="grid grid-cols-3 gap-2 rounded-md border bg-muted/20 p-3 text-xs">
                  <div>
                    <p className="text-muted-foreground">Lançamentos</p>
                    <p className="font-semibold tabular-nums">
                      {undoAnalysis.deletionAnalysis.totalEntriesCount}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Partidas</p>
                    <p className="font-semibold tabular-nums">
                      {undoAnalysis.deletionAnalysis.totalLinesCount}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Valor total</p>
                    <p className="font-semibold tabular-nums">
                      {formatMoney(undoAnalysis.deletionAnalysis.totalValueCents / 100, currency)}
                    </p>
                  </div>
                </div>

                {undoAnalysis.deletionAnalysis.blockers.length > 0 ? (
                  <div
                    role="alert"
                    className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
                  >
                    <div className="flex items-center gap-1.5 font-semibold">
                      <AlertTriangle className="size-4 shrink-0" />
                      Desfazimento bloqueado ({undoAnalysis.deletionAnalysis.blockers.length}{" "}
                      impedimento(s))
                    </div>
                    <ul className="space-y-1.5 pl-5 list-disc">
                      {undoAnalysis.deletionAnalysis.blockers.map((b, i) => (
                        <li key={i}>
                          <span className="font-medium">{b.title}:</span> {b.detail}{" "}
                          <span className="text-muted-foreground">{b.actionHint}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor="undo-journal-batch-confirm" className="text-xs">
                      Digite <strong>EXCLUIR</strong> para confirmar a exclusão definitiva deste
                      lote
                    </Label>
                    <Input
                      id="undo-journal-batch-confirm"
                      value={undoConfirmWord}
                      onChange={(e) => setUndoConfirmWord(e.target.value)}
                      placeholder="EXCLUIR"
                      disabled={undoingBusy}
                    />
                  </div>
                )}
              </>
            )}

            {undoProgress && (
              <div className="space-y-1 rounded-md border bg-muted/20 p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-medium">
                    <Loader2 className="size-3.5 animate-spin" />
                    {undoProgress.label}
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    {undoProgress.total > 0
                      ? `${Math.min(100, Math.round((undoProgress.current / undoProgress.total) * 100))}%`
                      : ""}
                  </span>
                </div>
              </div>
            )}

            {undoRunError && (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
              >
                {undoRunError}
              </div>
            )}
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={undoingBusy}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={
                undoingBusy ||
                analyzingUndo ||
                !undoAnalysis ||
                undoAnalysis.deletionAnalysis.blockers.length > 0 ||
                undoConfirmWord.trim().toUpperCase() !== "EXCLUIR"
              }
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                void handleConfirmUndo();
              }}
            >
              {undoingBusy ? "Excluindo lote..." : "Excluir lote definitivamente"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
