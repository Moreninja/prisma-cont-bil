import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  EyeOff,
  Flag,
  MessageSquare,
  MoreHorizontal,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEntity } from "@/hooks/use-entity";
import { usePeriod } from "@/hooks/use-period";
import { useAccounts, useBankAccounts } from "@/hooks/use-cadastros";
import {
  useBankTransactionsInfinite,
  useBankTransactionsScoped,
  useImportBatches,
  type BankTransaction,
} from "@/hooks/use-extratos";
import { deleteBankTransaction, updateBankTransaction } from "@/integrations/firebase/db";
import { DEFAULT_PAGE_SIZE } from "@/integrations/firebase/query-utils";
import { patchItemInFlatAndPagedCaches } from "@/lib/query-cache-patch";
import { cents } from "@/lib/posting";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { formatDate, formatMoney, friendlyError } from "@/lib/format";
import {
  getBankLedgerDisplayName,
  getBankSearchText,
  getBankSecondaryMeta,
  getBankSelectorLabel,
} from "@/lib/bank-display";
import { QueryErrorState } from "@/components/query-error-state";
import { PeriodFilterBar } from "@/components/period-filter-bar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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

const ALL = "__all__";
const PAGE_SIZE = DEFAULT_PAGE_SIZE;

const STATUS_META: Record<
  BankTransaction["processing_status"],
  { label: string; variant: "secondary" | "outline" | "destructive" }
> = {
  imported: { label: "Importado", variant: "secondary" },
  review: { label: "Revisão", variant: "outline" },
  duplicate: { label: "Duplicado", variant: "outline" },
  ignored: { label: "Ignorado", variant: "outline" },
};

interface BankStatementsPageProps {
  initialBatchId?: string;
  initialBankAccountId?: string;
}

export function BankStatementsPage({
  initialBatchId,
  initialBankAccountId,
}: BankStatementsPageProps) {
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();

  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);
  const { data: batches = [], isFetched: batchesFetched } = useImportBatches(entity.id);

  const [bankFilter, setBankFilter] = useState<string>(initialBankAccountId || ALL);
  const [batchFilter, setBatchFilter] = useState<string>(initialBatchId || ALL);
  const [directionFilter, setDirectionFilter] = useState<string>(ALL);
  const [statusFilter, setStatusFilter] = useState<string>(ALL);
  const period = usePeriod(entity.id);
  const [searchText, setSearchText] = useState<string>("");

  const confirmedBatchIds = useMemo(
    () =>
      batchesFetched
        ? new Set(batches.filter((b) => b.status === "confirmed").map((b) => b.id))
        : undefined,
    [batches, batchesFetched],
  );

  const queryScope = useMemo(
    () => ({
      bankAccountId: bankFilter !== ALL ? bankFilter : undefined,
      batchId: batchFilter !== ALL ? batchFilter : undefined,
      startDate: period.start,
      endDate: period.end,
      confirmedBatchIds,
    }),
    [bankFilter, batchFilter, period.start, period.end, confirmedBatchIds],
  );

  const isFullPeriodSearch = searchText.trim().length > 0;
  const [searchVisibleLimit, setSearchVisibleLimit] = useState(PAGE_SIZE);

  const {
    data: pagedData,
    isLoading: pagedLoading,
    isError: pagedError,
    error: pagedErr,
    refetch: refetchPaged,
    hasNextPage: pagedHasNextPage,
    fetchNextPage: fetchPagedNextPage,
    isFetchingNextPage: pagedFetchingNext,
  } = useBankTransactionsInfinite(entity.id, queryScope, {
    pageSize: PAGE_SIZE,
    enabled: batchesFetched && !isFullPeriodSearch,
  });

  const {
    data: scopedSearchData = [],
    isLoading: scopedLoading,
    isError: scopedError,
    error: scopedErr,
    refetch: refetchScoped,
  } = useBankTransactionsScoped(entity.id, queryScope, {
    enabled: batchesFetched && isFullPeriodSearch,
  });

  const isLoading = isFullPeriodSearch ? scopedLoading : pagedLoading;
  const isError = isFullPeriodSearch ? scopedError : pagedError;
  const error = isFullPeriodSearch ? scopedErr : pagedErr;
  const refetch = isFullPeriodSearch ? refetchScoped : refetchPaged;

  const transactions = useMemo(
    () =>
      isFullPeriodSearch ? scopedSearchData : (pagedData?.pages.flatMap((p) => p.items) ?? []),
    [isFullPeriodSearch, scopedSearchData, pagedData],
  );
  const serverTotalCount = isFullPeriodSearch
    ? scopedSearchData.length
    : (pagedData?.pages[0]?.totalCount ?? null);

  const [editingNoteTxn, setEditingNoteTxn] = useState<BankTransaction | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);

  const [deletingTxn, setDeletingTxn] = useState<BankTransaction | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const bankById = useMemo(() => new Map(bankAccounts.map((b) => [b.id, b])), [bankAccounts]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const hasActiveFilter =
    bankFilter !== ALL ||
    batchFilter !== ALL ||
    directionFilter !== ALL ||
    statusFilter !== ALL ||
    Boolean(searchText.trim());

  const clearFilters = () => {
    setBankFilter(ALL);
    setBatchFilter(ALL);
    setDirectionFilter(ALL);
    setStatusFilter(ALL);
    setSearchText("");
    setSearchVisibleLimit(PAGE_SIZE);
  };

  const filtered = useMemo(() => {
    const compiled = compileSearchQuery(searchText);
    return transactions.filter((t) => {
      if (bankFilter !== ALL && t.bank_account_id !== bankFilter) return false;
      if (batchFilter !== ALL && t.batch_id !== batchFilter) return false;
      if (directionFilter !== ALL && t.direction !== directionFilter) return false;
      if (statusFilter !== ALL && t.processing_status !== statusFilter) return false;
      if (t.txn_date < period.start || t.txn_date > period.end) return false;
      if (compiled.raw) {
        const bankSearch = getBankSearchText(bankById.get(t.bank_account_id), accountById);
        const text = `${formatDate(t.txn_date)} ${t.original_description} ${t.original_history ?? ""} ${t.complement ?? ""} ${t.external_id ?? ""} ${t.notes ?? ""} ${bankSearch}`;
        const signedCents =
          t.bank_balance !== null ? [cents(t.amount), cents(t.bank_balance)] : [cents(t.amount)];
        if (!matchesSearchQuery(compiled, { text, signedCents })) return false;
      }
      return true;
    });
  }, [
    transactions,
    bankFilter,
    batchFilter,
    directionFilter,
    statusFilter,
    period.start,
    period.end,
    searchText,
    bankById,
    accountById,
  ]);

  const summary = useMemo(() => {
    let inCents = 0;
    let outCents = 0;
    for (const t of filtered) {
      if (t.processing_status === "ignored") continue;
      const amtCents = Math.round(t.amount * 100);
      if (amtCents >= 0) inCents += amtCents;
      else outCents += Math.abs(amtCents);
    }
    const latestWithBalance = filtered.find((t) => t.bank_balance !== null);
    return {
      count: filtered.length,
      totalIn: inCents / 100,
      totalOut: outCents / 100,
      net: (inCents - outCents) / 100,
      latestBalance: latestWithBalance?.bank_balance ?? null,
      latestBalanceDate: latestWithBalance?.txn_date ?? null,
      currency:
        (bankFilter !== ALL ? bankById.get(bankFilter)?.currency : undefined) ??
        entity.functionalCurrency,
    };
  }, [filtered, bankFilter, bankById, entity.functionalCurrency]);

  const pageRows = useMemo(
    () => (isFullPeriodSearch ? filtered.slice(0, searchVisibleLimit) : filtered),
    [isFullPeriodSearch, filtered, searchVisibleLimit],
  );
  const hasNextPage = isFullPeriodSearch
    ? searchVisibleLimit < filtered.length
    : Boolean(pagedHasNextPage);
  const isFetchingNextPage = isFullPeriodSearch ? false : pagedFetchingNext;
  const fetchNextPage = () => {
    if (isFullPeriodSearch) {
      setSearchVisibleLimit((prev) => prev + PAGE_SIZE);
      return Promise.resolve();
    }
    return fetchPagedNextPage();
  };

  const patchTxnInCaches = (
    txnId: string,
    updater: (item: BankTransaction) => BankTransaction | null,
  ) => {
    patchItemInFlatAndPagedCaches<BankTransaction>(
      queryClient,
      "bank-transactions",
      "bank-transactions-page",
      entity.id,
      txnId,
      updater,
    );
    patchItemInFlatAndPagedCaches<BankTransaction>(
      queryClient,
      "bank-transactions-scoped",
      "bank-transactions-page",
      entity.id,
      txnId,
      updater,
    );
  };

  const changeStatus = async (
    txn: BankTransaction,
    processingStatus: BankTransaction["processing_status"],
  ) => {
    try {
      await updateBankTransaction(entity.id, txn.id, { processingStatus });
      patchTxnInCaches(txn.id, (item) => ({ ...item, processing_status: processingStatus }));
      toast.success(`Situação alterada para ${STATUS_META[processingStatus].label}.`);
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível atualizar a situação."));
    }
  };

  const openNoteDialog = (txn: BankTransaction) => {
    setEditingNoteTxn(txn);
    setNoteDraft(txn.notes ?? "");
  };

  const saveNote = async () => {
    if (!editingNoteTxn) return;
    setNoteBusy(true);
    try {
      await updateBankTransaction(entity.id, editingNoteTxn.id, { notes: noteDraft });
      const trimmed = noteDraft.trim() || null;
      patchTxnInCaches(editingNoteTxn.id, (item) => ({ ...item, notes: trimmed }));
      toast.success("Observação salva.");
      setEditingNoteTxn(null);
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível salvar a observação."));
    } finally {
      setNoteBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deletingTxn) return;
    setDeleteBusy(true);
    try {
      await deleteBankTransaction(entity.id, deletingTxn.id);
      patchTxnInCaches(deletingTxn.id, () => null);
      toast.success("Movimento removido do extrato.");
      setDeletingTxn(null);
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível excluir o movimento."));
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
            Extratos Bancários
          </h1>
          <p className="text-sm text-muted-foreground">
            {transactions.length === 0
              ? "Nenhum movimento bancário encontrado no período."
              : serverTotalCount !== null && serverTotalCount > transactions.length
                ? `${filtered.length} exibido(s) · ${transactions.length} carregado(s) de ${serverTotalCount} no período.`
                : `${filtered.length} de ${transactions.length} movimento(s) exibido(s).`}
          </p>
        </div>
        <Button size="sm" asChild>
          <Link to="/importacoes">
            <Upload className="mr-1.5 size-4" />
            Importar extrato
          </Link>
        </Button>
      </div>

      {/* Summary Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <ArrowDownLeft className="size-3.5 text-emerald-600" />
              Entradas (no recorte)
            </div>
            <div className="mt-1 text-xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              {formatMoney(summary.totalIn, summary.currency)}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <ArrowUpRight className="size-3.5 text-rose-600" />
              Saídas (no recorte)
            </div>
            <div className="mt-1 text-xl font-semibold tabular-nums text-rose-600 dark:text-rose-400">
              {formatMoney(-summary.totalOut, summary.currency)}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="text-xs text-muted-foreground">Resultado líquido</div>
            <div className="mt-1 text-xl font-semibold tabular-nums">
              {formatMoney(summary.net, summary.currency)}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="text-xs text-muted-foreground">
              Último saldo no extrato
              {summary.latestBalanceDate ? ` (${formatDate(summary.latestBalanceDate)})` : ""}
            </div>
            <div className="mt-1 text-xl font-semibold tabular-nums">
              {summary.latestBalance !== null
                ? formatMoney(summary.latestBalance, summary.currency)
                : "—"}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Filters */}
      <Card>
        <CardContent className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-6">
          <div className="sm:col-span-2">
            <Label className="text-xs text-muted-foreground">Buscar</Label>
            <div className="relative mt-1">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setSearchVisibleLimit(PAGE_SIZE);
                }}
                placeholder="Descrição, histórico, ID ou valor (ex.: 4.000,00)..."
                className="pl-8"
              />
            </div>
          </div>

          <div>
            <Label className="text-xs text-muted-foreground">Conta bancária</Label>
            <Select value={bankFilter} onValueChange={setBankFilter}>
              <SelectTrigger className="mt-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Todas as contas</SelectItem>
                {bankAccounts.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {getBankSelectorLabel(b, accountById)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div>
            <Label className="text-xs text-muted-foreground">Tipo</Label>
            <Select value={directionFilter} onValueChange={setDirectionFilter}>
              <SelectTrigger className="mt-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Entradas e saídas</SelectItem>
                <SelectItem value="in">Somente entradas</SelectItem>
                <SelectItem value="out">Somente saídas</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="sm:col-span-2 lg:col-span-3">
            <Label className="text-xs text-muted-foreground">Período</Label>
            <PeriodFilterBar
              variant="toolbar"
              className="mt-1"
              startInput={period.startInput}
              endInput={period.endInput}
              dateError={period.dateError}
              activePreset={period.activePreset}
              onStartChange={period.setStart}
              onEndChange={period.setEnd}
              onApplyPreset={period.applyPreset}
              onRestoreValid={period.restoreValid}
            />
          </div>

          <div className="sm:col-span-2 lg:col-span-3">
            <Label className="text-xs text-muted-foreground">Lote de importação</Label>
            <Select value={batchFilter} onValueChange={setBatchFilter}>
              <SelectTrigger className="mt-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Todos os lotes</SelectItem>
                {batches.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.file_name} ({formatDate(b.created_at)})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="lg:col-span-2">
            <Label className="text-xs text-muted-foreground">Situação</Label>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="mt-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>Todas</SelectItem>
                <SelectItem value="imported">Importado</SelectItem>
                <SelectItem value="review">Revisão</SelectItem>
                <SelectItem value="ignored">Ignorado</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-end">
            {hasActiveFilter && (
              <Button variant="ghost" size="sm" onClick={clearFilters} className="w-full">
                <X className="mr-1 size-4" />
                Limpar filtros
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Transactions Table */}
      {isLoading ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Carregando extratos...
          </CardContent>
        </Card>
      ) : isError ? (
        <QueryErrorState
          error={error}
          title="Não foi possível carregar os extratos bancários"
          onRetry={() => void refetch()}
        />
      ) : transactions.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <p className="text-sm text-muted-foreground">
              Você ainda não importou nenhum extrato bancário nesta entidade.
            </p>
            <Button size="sm" asChild>
              <Link to="/importacoes">
                <Upload className="mr-1.5 size-4" />
                Importar primeiro extrato
              </Link>
            </Button>
          </CardContent>
        </Card>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Nenhum movimento encontrado para os filtros aplicados.
          </CardContent>
        </Card>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-28">Data</TableHead>
                  <TableHead className="w-44">Conta</TableHead>
                  <TableHead>Descrição</TableHead>
                  <TableHead className="w-32 text-right">Valor</TableHead>
                  <TableHead className="w-32 text-right">Saldo</TableHead>
                  <TableHead className="w-28">Situação</TableHead>
                  <TableHead className="w-12" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {pageRows.map((txn) => {
                  const bank = bankById.get(txn.bank_account_id);
                  const statusInfo = STATUS_META[txn.processing_status] ?? STATUS_META.imported;
                  return (
                    <TableRow
                      key={txn.id}
                      className={txn.processing_status === "ignored" ? "opacity-55" : undefined}
                    >
                      <TableCell className="whitespace-nowrap font-mono text-xs">
                        {formatDate(txn.txn_date)}
                      </TableCell>
                      <TableCell className="text-xs">
                        <div className="flex items-center gap-1.5">
                          {bank?.color && (
                            <span
                              className="inline-block size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: bank.color }}
                            />
                          )}
                          <span
                            className="truncate font-medium"
                            title={getBankSecondaryMeta(bank, accountById) ?? undefined}
                          >
                            {getBankLedgerDisplayName(bank, accountById)}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-sm font-medium leading-snug">
                          {txn.original_description}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {txn.original_history && <span>{txn.original_history}</span>}
                          {txn.complement && <span>{txn.complement}</span>}
                          {txn.external_id && (
                            <span className="font-mono">ID {txn.external_id}</span>
                          )}
                          {txn.notes && <span className="text-primary">Obs: {txn.notes}</span>}
                        </div>
                      </TableCell>
                      <TableCell
                        className={`whitespace-nowrap text-right font-mono text-xs font-medium tabular-nums ${
                          txn.direction === "in"
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-rose-600 dark:text-rose-400"
                        }`}
                      >
                        {formatMoney(txn.amount, txn.currency)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {txn.bank_balance !== null
                          ? formatMoney(txn.bank_balance, txn.currency)
                          : "—"}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={statusInfo.variant}
                          className={
                            txn.processing_status === "review"
                              ? "text-amber-700 dark:text-amber-300"
                              : undefined
                          }
                        >
                          {statusInfo.label}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        {canEdit && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" className="size-8">
                                <MoreHorizontal className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onClick={() => openNoteDialog(txn)}>
                                <MessageSquare className="mr-2 size-4" />
                                Observação
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              {txn.processing_status !== "imported" && (
                                <DropdownMenuItem
                                  onClick={() => void changeStatus(txn, "imported")}
                                >
                                  <CheckCircle2 className="mr-2 size-4" />
                                  Marcar como importado
                                </DropdownMenuItem>
                              )}
                              {txn.processing_status !== "review" && (
                                <DropdownMenuItem onClick={() => void changeStatus(txn, "review")}>
                                  <Flag className="mr-2 size-4" />
                                  Marcar para revisão
                                </DropdownMenuItem>
                              )}
                              {txn.processing_status !== "ignored" && (
                                <DropdownMenuItem onClick={() => void changeStatus(txn, "ignored")}>
                                  <EyeOff className="mr-2 size-4" />
                                  Ignorar movimento
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                className="text-destructive focus:text-destructive"
                                onClick={() => setDeletingTxn(txn)}
                              >
                                <Trash2 className="mr-2 size-4" />
                                Excluir movimento
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-xs text-muted-foreground">
            <span>
              Carregados {transactions.length}
              {serverTotalCount !== null ? ` de ${serverTotalCount}` : ""} movimento(s) no período
              {filtered.length !== transactions.length ? ` (${filtered.length} no filtro)` : ""}
            </span>
            {hasNextPage && (
              <Button
                size="sm"
                variant="outline"
                disabled={isFetchingNextPage}
                onClick={() => void fetchNextPage()}
              >
                {isFetchingNextPage ? "Carregando mais..." : `Carregar mais (${PAGE_SIZE})`}
              </Button>
            )}
          </div>
        </Card>
      )}

      {/* Notes Dialog */}
      <Dialog
        open={Boolean(editingNoteTxn)}
        onOpenChange={(open) => !open && setEditingNoteTxn(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Observação do movimento</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              {editingNoteTxn
                ? `${formatDate(editingNoteTxn.txn_date)} · ${editingNoteTxn.original_description}`
                : ""}
            </p>
            <Textarea
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Adicione uma anotação para conciliação ou classificação futura..."
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingNoteTxn(null)} disabled={noteBusy}>
              Cancelar
            </Button>
            <Button onClick={() => void saveNote()} disabled={noteBusy}>
              {noteBusy ? "Salvando..." : "Salvar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <AlertDialog
        open={Boolean(deletingTxn)}
        onOpenChange={(open) => !open && setDeletingTxn(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir movimento do extrato?</AlertDialogTitle>
            <AlertDialogDescription>
              Remover{" "}
              <strong>
                {deletingTxn
                  ? `${formatDate(deletingTxn.txn_date)} — ${deletingTxn.original_description}`
                  : ""}
              </strong>
              ? Esta ação não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteBusy}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void confirmDelete();
              }}
              disabled={deleteBusy}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteBusy ? "Excluindo..." : "Excluir"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
