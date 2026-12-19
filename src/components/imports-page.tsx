import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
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
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { useBankAccounts } from "@/hooks/use-cadastros";
import { extratosKeys, useBankTransactions, useImportBatches } from "@/hooks/use-extratos";
import {
  confirmStatementImport,
  deleteImportBatchWithTransactions,
  type ImportBatchRecord,
} from "@/integrations/firebase/db";
import { readStatementFile, type LoadedStatementFile } from "@/lib/read-statement-file";
import {
  parseStatementInput,
  type ColumnMapping,
  type ParsedStatementResult,
  type ParsedStatementRow,
} from "@/lib/statement-import";
import { formatDate, formatMoney, friendlyError } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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

type RowFilter = "all" | "new" | "duplicate" | "warning";

const NONE_COL = "__none__";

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
  const { data: batches = [], isLoading: loadingBatches } = useImportBatches(entity.id);
  const { data: existingTxns = [] } = useBankTransactions(entity.id);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeBanks = useMemo(() => bankAccounts.filter((b) => b.is_active), [bankAccounts]);

  const [selectedBankId, setSelectedBankId] = useState<string>("");
  const effectiveBankId = selectedBankId || activeBanks[0]?.id || "";
  const selectedBank = useMemo(
    () => bankAccounts.find((b) => b.id === effectiveBankId) ?? null,
    [bankAccounts, effectiveBankId],
  );

  const [loadedFile, setLoadedFile] = useState<LoadedStatementFile | null>(null);
  const [parsed, setParsed] = useState<ParsedStatementResult | null>(null);
  const [rows, setRows] = useState<ParsedStatementRow[]>([]);
  const [showManualMapping, setShowManualMapping] = useState(false);
  const [manualMapping, setManualMapping] = useState<ColumnMapping | null>(null);
  const [rowFilter, setRowFilter] = useState<RowFilter>("all");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingBatch, setDeletingBatch] = useState<ImportBatchRecord | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  const existingKeysForBank = useMemo(
    () =>
      existingTxns
        .filter((t) => t.bank_account_id === effectiveBankId)
        .map((t) => ({ dedupe_hash: t.dedupe_hash, external_id: t.external_id })),
    [existingTxns, effectiveBankId],
  );

  const duplicateFileBatch = useMemo(() => {
    if (!loadedFile) return null;
    return (
      batches.find(
        (b) => b.file_sha256 === loadedFile.fileSha256 && b.bank_account_id === effectiveBankId,
      ) ?? null
    );
  }, [batches, loadedFile, effectiveBankId]);

  const bankLabel = (id: string) => {
    const b = bankAccounts.find((x) => x.id === id);
    return b ? `${b.institution_name} · ${b.name}` : "Conta removida";
  };

  const runParse = (
    fileData: LoadedStatementFile,
    bankId: string,
    currency: string,
    overrideMapping?: ColumnMapping | null,
  ) => {
    const keysForBank = existingTxns
      .filter((t) => t.bank_account_id === bankId)
      .map((t) => ({ dedupe_hash: t.dedupe_hash, external_id: t.external_id }));

    const result = parseStatementInput(fileData, {
      bankAccountId: bankId,
      currency,
      existingKeys: keysForBank,
      manualMapping: overrideMapping ?? null,
    });
    setParsed(result);
    setRows(result.rows);
    setManualMapping(result.mapping);
    setRowFilter("all");
  };

  const handleBankChange = (newBankId: string) => {
    setSelectedBankId(newBankId);
    if (loadedFile) {
      const bank = bankAccounts.find((b) => b.id === newBankId);
      runParse(
        loadedFile,
        newBankId,
        bank?.currency ?? entity.functionalCurrency,
        showManualMapping ? manualMapping : null,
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
      setLoadedFile(loaded);
      setShowManualMapping(false);
      runParse(loaded, effectiveBankId, selectedBank?.currency ?? entity.functionalCurrency, null);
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
    runParse(
      loadedFile,
      effectiveBankId,
      selectedBank?.currency ?? entity.functionalCurrency,
      next,
    );
  };

  const resetWizard = () => {
    setLoadedFile(null);
    setParsed(null);
    setRows([]);
    setManualMapping(null);
    setShowManualMapping(false);
    setRowFilter("all");
  };

  const toggleRow = (tempId: string, checked: boolean) => {
    setRows((prev) => prev.map((r) => (r.tempId === tempId ? { ...r, selected: checked } : r)));
  };

  const selectOnlyNew = () => {
    setRows((prev) => prev.map((r) => ({ ...r, selected: !r.isDuplicate })));
  };

  const selectAllRows = (checked: boolean) => {
    setRows((prev) => prev.map((r) => ({ ...r, selected: checked })));
  };

  const stats = useMemo(() => {
    const total = rows.length;
    const duplicates = rows.filter((r) => r.isDuplicate).length;
    const warnings = rows.filter((r) => r.hasBalanceWarning).length;
    const selected = rows.filter((r) => r.selected);
    const newCount = total - duplicates;
    return {
      total,
      duplicates,
      warnings,
      newCount,
      selectedCount: selected.length,
    };
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (rowFilter === "new") return rows.filter((r) => !r.isDuplicate);
    if (rowFilter === "duplicate") return rows.filter((r) => r.isDuplicate);
    if (rowFilter === "warning") return rows.filter((r) => r.hasBalanceWarning);
    return rows;
  }, [rows, rowFilter]);

  const confirmImport = async () => {
    if (!user || !loadedFile || !parsed || !effectiveBankId) return;
    const selectedRows = rows.filter((r) => r.selected);
    if (selectedRows.length === 0) {
      toast.error("Selecione pelo menos um lançamento para importar.");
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

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: extratosKeys.batches(entity.id) }),
        queryClient.invalidateQueries({ queryKey: extratosKeys.transactions(entity.id) }),
      ]);

      toast.success(`${importedCount} movimento(s) importado(s) com sucesso.`);
      resetWizard();
      void navigate({ to: "/extratos", search: { batchId } });
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao gravar a importação."));
    } finally {
      setSaving(false);
    }
  };

  const confirmDeleteBatch = async () => {
    if (!user || !deletingBatch) return;
    setDeletingBusy(true);
    try {
      const removed = await deleteImportBatchWithTransactions(
        entity.id,
        user.uid,
        deletingBatch.id,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: extratosKeys.batches(entity.id) }),
        queryClient.invalidateQueries({ queryKey: extratosKeys.transactions(entity.id) }),
      ]);
      toast.success(`Lote excluído junto com ${removed} movimento(s) do extrato.`);
      setDeletingBatch(null);
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível excluir o lote."));
    } finally {
      setDeletingBusy(false);
    }
  };

  const columnOptions = useMemo(() => {
    const grid = loadedFile?.grid;
    if (!grid || grid.length === 0) return [];
    const maxCols = Math.max(...grid.slice(0, 30).map((r) => r.length));
    const headerRow =
      manualMapping && manualMapping.headerRowIndex >= 0
        ? (grid[manualMapping.headerRowIndex] ?? [])
        : [];
    return Array.from({ length: maxCols }, (_, i) => ({
      index: i,
      label: headerRow[i] ? `Col ${i + 1} — ${headerRow[i].slice(0, 36)}` : `Coluna ${i + 1}`,
    }));
  }, [loadedFile, manualMapping]);

  const currency = parsed?.currency ?? selectedBank?.currency ?? entity.functionalCurrency;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Importações</h1>
          <p className="text-sm text-muted-foreground">
            Importe extratos do Banco Inter (CSV, PDF), Mercado Pago (XLSX, PDF), OFX ou qualquer
            planilha com mapeamento manual.
          </p>
        </div>
        <Button variant="outline" size="sm" asChild>
          <Link to="/extratos">
            <Landmark className="mr-1.5 size-4" />
            Ver extratos bancários
          </Link>
        </Button>
      </div>

      {/* Upload / Selection Card */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Nova importação de extrato</CardTitle>
          <CardDescription>
            O arquivo é lido localmente no seu navegador antes de confirmar. Duplicidades e saldos
            são conferidos automaticamente.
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
                        {b.institution_name} · {b.name} ({b.currency})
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
              {/* File metadata & parser detection */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  {loadedFile.format === "pdf" ? (
                    <FileText className="size-4 text-primary" />
                  ) : (
                    <FileSpreadsheet className="size-4 text-primary" />
                  )}
                  <span className="font-medium">{loadedFile.fileName}</span>
                  <Badge variant="secondary">{loadedFile.format.toUpperCase()}</Badge>
                  <Badge variant="outline">{parsed.parserLabel}</Badge>
                  {parsed.periodStart && parsed.periodEnd && (
                    <span className="text-xs text-muted-foreground">
                      Período: {formatDate(parsed.periodStart)} a {formatDate(parsed.periodEnd)}
                    </span>
                  )}
                </div>

                {loadedFile.grid && loadedFile.grid.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowManualMapping((v) => !v)}
                  >
                    <SlidersHorizontal className="mr-1.5 size-3.5" />
                    {showManualMapping ? "Ocultar mapeamento" : "Mapear colunas"}
                  </Button>
                )}
              </div>

              {/* Duplicate file warning */}
              {duplicateFileBatch && (
                <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <div>
                    <strong>Arquivo já importado anteriormente</strong> em{" "}
                    {formatDate(duplicateFileBatch.created_at)} ({duplicateFileBatch.imported_count}{" "}
                    movimento(s)). As linhas já existentes foram marcadas como duplicadas e
                    desmarcadas automaticamente.
                  </div>
                </div>
              )}

              {/* Manual Column Mapping Panel */}
              {showManualMapping && manualMapping && loadedFile.grid && (
                <Card className="border-dashed">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Mapeamento manual de colunas</CardTitle>
                    <CardDescription className="text-xs">
                      Ajuste a linha de cabeçalho e quais colunas contêm data, descrição, valor e
                      saldo. A prévia abaixo atualiza automaticamente.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                      <div className="space-y-1">
                        <Label className="text-xs">Linha de cabeçalho</Label>
                        <Select
                          value={String(manualMapping.headerRowIndex)}
                          onValueChange={(v) => updateMappingField({ headerRowIndex: Number(v) })}
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="-1">Sem cabeçalho (linha 1 é dado)</SelectItem>
                            {loadedFile.grid.slice(0, 20).map((r, idx) => (
                              <SelectItem key={idx} value={String(idx)}>
                                Linha {idx + 1}:{" "}
                                {r.filter(Boolean).slice(0, 3).join(" · ").slice(0, 42)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label className="text-xs">Coluna Data</Label>
                        <Select
                          value={String(manualMapping.dateCol)}
                          onValueChange={(v) => updateMappingField({ dateCol: Number(v) })}
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {columnOptions.map((c) => (
                              <SelectItem key={c.index} value={String(c.index)}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label className="text-xs">Coluna Descrição</Label>
                        <Select
                          value={String(manualMapping.descriptionCol)}
                          onValueChange={(v) => updateMappingField({ descriptionCol: Number(v) })}
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {columnOptions.map((c) => (
                              <SelectItem key={c.index} value={String(c.index)}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label className="text-xs">Coluna Histórico (opcional)</Label>
                        <Select
                          value={
                            manualMapping.historyCol >= 0
                              ? String(manualMapping.historyCol)
                              : NONE_COL
                          }
                          onValueChange={(v) =>
                            updateMappingField({ historyCol: v === NONE_COL ? -1 : Number(v) })
                          }
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                            {columnOptions.map((c) => (
                              <SelectItem key={c.index} value={String(c.index)}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label className="text-xs">Coluna Valor (única com sinal)</Label>
                        <Select
                          value={
                            manualMapping.amountCol >= 0
                              ? String(manualMapping.amountCol)
                              : NONE_COL
                          }
                          onValueChange={(v) =>
                            updateMappingField({
                              amountCol: v === NONE_COL ? -1 : Number(v),
                            })
                          }
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE_COL}>
                              Usar Débito e Crédito separados
                            </SelectItem>
                            {columnOptions.map((c) => (
                              <SelectItem key={c.index} value={String(c.index)}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      {manualMapping.amountCol === -1 && (
                        <>
                          <div className="space-y-1">
                            <Label className="text-xs">Coluna Débito (Saída)</Label>
                            <Select
                              value={
                                manualMapping.debitCol >= 0
                                  ? String(manualMapping.debitCol)
                                  : NONE_COL
                              }
                              onValueChange={(v) =>
                                updateMappingField({ debitCol: v === NONE_COL ? -1 : Number(v) })
                              }
                            >
                              <SelectTrigger className="h-8 text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                                {columnOptions.map((c) => (
                                  <SelectItem key={c.index} value={String(c.index)}>
                                    {c.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>

                          <div className="space-y-1">
                            <Label className="text-xs">Coluna Crédito (Entrada)</Label>
                            <Select
                              value={
                                manualMapping.creditCol >= 0
                                  ? String(manualMapping.creditCol)
                                  : NONE_COL
                              }
                              onValueChange={(v) =>
                                updateMappingField({ creditCol: v === NONE_COL ? -1 : Number(v) })
                              }
                            >
                              <SelectTrigger className="h-8 text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                                {columnOptions.map((c) => (
                                  <SelectItem key={c.index} value={String(c.index)}>
                                    {c.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </>
                      )}

                      <div className="space-y-1">
                        <Label className="text-xs">Coluna ID da operação (opcional)</Label>
                        <Select
                          value={
                            manualMapping.externalIdCol >= 0
                              ? String(manualMapping.externalIdCol)
                              : NONE_COL
                          }
                          onValueChange={(v) =>
                            updateMappingField({ externalIdCol: v === NONE_COL ? -1 : Number(v) })
                          }
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                            {columnOptions.map((c) => (
                              <SelectItem key={c.index} value={String(c.index)}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1">
                        <Label className="text-xs">Coluna Saldo (opcional)</Label>
                        <Select
                          value={
                            manualMapping.balanceCol >= 0
                              ? String(manualMapping.balanceCol)
                              : NONE_COL
                          }
                          onValueChange={(v) =>
                            updateMappingField({ balanceCol: v === NONE_COL ? -1 : Number(v) })
                          }
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE_COL}>Nenhuma</SelectItem>
                            {columnOptions.map((c) => (
                              <SelectItem key={c.index} value={String(c.index)}>
                                {c.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* Balance Validation Summary */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">Saldo inicial</div>
                  <div className="mt-0.5 text-base font-semibold tabular-nums">
                    {parsed.balanceValidation.openingBalance !== null
                      ? formatMoney(parsed.balanceValidation.openingBalance, currency)
                      : "—"}
                  </div>
                </div>

                <div className="rounded-md border p-3">
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <ArrowDownLeft className="size-3.5 text-emerald-600" />
                    Entradas
                  </div>
                  <div className="mt-0.5 text-base font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatMoney(parsed.balanceValidation.totalIn, currency)}
                  </div>
                </div>

                <div className="rounded-md border p-3">
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <ArrowUpRight className="size-3.5 text-rose-600" />
                    Saídas
                  </div>
                  <div className="mt-0.5 text-base font-semibold tabular-nums text-rose-600 dark:text-rose-400">
                    {formatMoney(-parsed.balanceValidation.totalOut, currency)}
                  </div>
                </div>

                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">Saldo final (extrato)</div>
                  <div className="mt-0.5 text-base font-semibold tabular-nums">
                    {parsed.balanceValidation.closingBalance !== null
                      ? formatMoney(parsed.balanceValidation.closingBalance, currency)
                      : "—"}
                  </div>
                </div>

                <div className="rounded-md border p-3">
                  <div className="text-xs text-muted-foreground">Validação de saldo</div>
                  <div className="mt-1 flex items-center gap-1.5 text-sm font-medium">
                    {parsed.balanceValidation.isBalanced === true && (
                      <>
                        <CheckCircle2 className="size-4 text-emerald-600" />
                        <span className="text-emerald-700 dark:text-emerald-400">
                          Saldos conferem
                        </span>
                      </>
                    )}
                    {parsed.balanceValidation.isBalanced === false && (
                      <>
                        <AlertTriangle className="size-4 text-amber-600" />
                        <span className="text-amber-700 dark:text-amber-300 tabular-nums">
                          Dif. {formatMoney(parsed.balanceValidation.balanceDiff ?? 0, currency)}
                        </span>
                      </>
                    )}
                    {parsed.balanceValidation.isBalanced === null && (
                      <span className="text-muted-foreground">Sem saldo no arquivo</span>
                    )}
                  </div>
                </div>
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
                    variant={rowFilter === "all" ? "secondary" : "ghost"}
                    onClick={() => setRowFilter("all")}
                  >
                    Todos ({stats.total})
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={rowFilter === "new" ? "secondary" : "ghost"}
                    onClick={() => setRowFilter("new")}
                  >
                    Novos ({stats.newCount})
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={rowFilter === "duplicate" ? "secondary" : "ghost"}
                    onClick={() => setRowFilter("duplicate")}
                  >
                    Duplicados ({stats.duplicates})
                  </Button>
                  {stats.warnings > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant={rowFilter === "warning" ? "secondary" : "ghost"}
                      onClick={() => setRowFilter("warning")}
                    >
                      Alertas ({stats.warnings})
                    </Button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={selectOnlyNew}>
                    Somente novos
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => selectAllRows(stats.selectedCount < stats.total)}
                  >
                    {stats.selectedCount < stats.total ? "Marcar todos" : "Desmarcar todos"}
                  </Button>
                </div>
              </div>

              {/* Preview Rows Table */}
              {rows.length === 0 ? (
                <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                  Nenhum lançamento reconhecido com a configuração atual. Clique em{" "}
                  <strong>Mapear colunas</strong> acima para ajustar manualmente as colunas do
                  arquivo.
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
                        <TableHead className="w-28">Situação</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRows.map((row) => (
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
                          <TableCell className="whitespace-nowrap font-mono text-xs">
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
                          <TableCell>
                            {row.isDuplicate ? (
                              <Badge
                                variant="outline"
                                className="text-amber-700 dark:text-amber-300"
                              >
                                Duplicado
                              </Badge>
                            ) : row.hasBalanceWarning ? (
                              <Badge
                                variant="outline"
                                className="text-amber-700 dark:text-amber-300"
                              >
                                Revisar saldo
                              </Badge>
                            ) : (
                              <Badge variant="secondary">Novo</Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}

              {/* Confirm Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                <div className="text-sm text-muted-foreground">
                  <strong>{stats.selectedCount}</strong> de {stats.total} lançamento(s) marcado(s)
                  para importação em{" "}
                  <strong>
                    {selectedBank ? `${selectedBank.institution_name} · ${selectedBank.name}` : ""}
                  </strong>
                  .
                  {existingKeysForBank.length > 0 && (
                    <span className="ml-1">
                      ({existingKeysForBank.length} já existiam nesta conta.)
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" onClick={resetWizard} disabled={saving}>
                    Cancelar
                  </Button>
                  <Button
                    type="button"
                    disabled={!canEdit || saving || stats.selectedCount === 0}
                    onClick={confirmImport}
                  >
                    {saving ? "Importando..." : `Confirmar importação (${stats.selectedCount})`}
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
          ) : batches.length === 0 ? (
            <div className="rounded-md border border-dashed py-8 text-center text-sm text-muted-foreground">
              Selecione uma conta bancária e um arquivo acima para realizar sua primeira importação.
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
                        <TableCell className="text-sm">{bankLabel(b.bank_account_id)}</TableCell>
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
                            <Badge variant="outline" className="text-amber-700 dark:text-amber-300">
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
                            {canEdit && (
                              <Button
                                size="icon"
                                variant="ghost"
                                className="size-8 text-destructive hover:text-destructive"
                                title="Excluir lote e movimentos"
                                onClick={() => setDeletingBatch(b)}
                              >
                                <Trash2 className="size-4" />
                              </Button>
                            )}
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
        onOpenChange={(open) => !open && setDeletingBatch(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir lote de importação?</AlertDialogTitle>
            <AlertDialogDescription>
              Esta ação removerá permanentemente o lote <strong>{deletingBatch?.file_name}</strong>{" "}
              e todos os <strong>{deletingBatch?.imported_count}</strong> movimento(s) bancário(s)
              importados por ele. Você poderá importar o arquivo novamente depois.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingBusy}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void confirmDeleteBatch();
              }}
              disabled={deletingBusy}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deletingBusy ? "Excluindo..." : "Excluir lote"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
