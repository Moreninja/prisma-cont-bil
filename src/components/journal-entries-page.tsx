import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useCategories } from "@/hooks/use-cadastros";
import {
  financeiroKeys,
  useFinancialSplits,
  useFinancialTransactions,
  useJournalEntries,
  useJournalEntryLines,
  type JournalEntry,
} from "@/hooks/use-financeiro";
import {
  createJournalEntryWithLines,
  deleteDraftJournalEntry,
  postDraftJournalEntry,
  reversePostedJournalEntry,
  updateDraftJournalEntry,
} from "@/integrations/firebase/accounting-db";
import {
  buildJournalEntryDisplayRows,
  validateJournalEntryLines,
  type DraftJournalLine,
} from "@/lib/accounting";
import {
  formatDate,
  formatMoney,
  friendlyError,
  normalizeText,
  parseMoneyInput,
} from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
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
import { toast } from "sonner";
import {
  BookOpen,
  CheckCircle2,
  Layers,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react";

const PAGE_SIZE = 50;

const ORIGIN_LABEL: Record<JournalEntry["origin"], string> = {
  manual: "Manual",
  financial: "Financeiro",
  transfer: "Transferência",
  opening: "Abertura",
  closing: "Encerramento",
  adjustment: "Ajuste",
  reversal: "Estorno",
};

const STATUS_META: Record<
  JournalEntry["status"],
  { label: string; variant: "default" | "secondary" | "outline" | "destructive" }
> = {
  draft: { label: "Rascunho", variant: "outline" },
  posted: { label: "Contabilizado", variant: "default" },
  reversed: { label: "Estornado", variant: "secondary" },
};

interface LineDraftRow {
  key: string;
  account_id: string;
  debit: string;
  credit: string;
  memo: string;
}

interface EntryFormState {
  id: string | null;
  entryDate: string;
  description: string;
  lines: LineDraftRow[];
}

function todayYmd(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function JournalEntriesPage({ initialEntryId }: { initialEntryId?: string | undefined }) {
  const { user } = useAuth();
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();

  const { data: entries = [], isLoading } = useJournalEntries(entity.id);
  const { data: allLines = [], isLoading: linesLoading } = useJournalEntryLines(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);
  const { data: financialTxns = [] } = useFinancialTransactions(entity.id);
  const { data: financialSplits = [] } = useFinancialSplits(entity.id);

  // Filters
  const [search, setSearch] = useState("");
  const [originFilter, setOriginFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [accountFilter, setAccountFilter] = useState("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [focusedEntryId, setFocusedEntryId] = useState<string | null>(initialEntryId ?? null);
  const [page, setPage] = useState(0);

  // Dialogs
  const [form, setForm] = useState<EntryFormState | null>(null);
  const [reverseDate, setReverseDate] = useState(todayYmd());
  const [reverseTarget, setReverseTarget] = useState<JournalEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<JournalEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [postingEntryId, setPostingEntryId] = useState<string | null>(null);
  const [savingMode, setSavingMode] = useState<"draft" | "post" | null>(null);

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
        .sort((a, b) => a.code.localeCompare(b.code, "pt-BR")),
    [accounts],
  );

  const linesByEntryId = useMemo(() => {
    const map = new Map<string, typeof allLines>();
    for (const line of allLines) {
      const list = map.get(line.entry_id) ?? [];
      list.push(line);
      map.set(line.entry_id, list);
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
      const reversedOrig = entry.reversal_of ? entryById.get(entry.reversal_of) : undefined;
      const txnId =
        entry.financial_transaction_id ?? reversedOrig?.financial_transaction_id ?? null;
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

  const filtered = useMemo(() => {
    const q = normalizeText(search);
    return entries.filter((entry) => {
      if (focusedEntryId && entry.id !== focusedEntryId) return false;
      if (originFilter !== "all" && entry.origin !== originFilter) return false;
      if (statusFilter !== "all" && entry.status !== statusFilter) return false;
      if (fromDate && entry.entry_date < fromDate) return false;
      if (toDate && entry.entry_date > toDate) return false;

      const entryLines = linesByEntryId.get(entry.id) ?? [];
      if (accountFilter !== "all" && !entryLines.some((l) => l.account_id === accountFilter)) {
        return false;
      }

      if (!q) return true;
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
      const hay = normalizeText(
        `${entry.description} ${ORIGIN_LABEL[entry.origin]} ${lineText} ${displayText}`,
      );
      return hay.includes(q);
    });
  }, [
    entries,
    focusedEntryId,
    originFilter,
    statusFilter,
    accountFilter,
    fromDate,
    toDate,
    search,
    linesByEntryId,
    displayByEntryId,
    accountById,
  ]);

  const summary = useMemo(() => {
    let postedCount = 0;
    let totalDebit = 0;
    let totalCredit = 0;
    for (const e of filtered) {
      if (e.status === "posted") postedCount++;
      totalDebit += e.total_debit;
      totalCredit += e.total_credit;
    }
    return {
      totalCount: filtered.length,
      postedCount,
      totalDebit,
      totalCredit,
    };
  }, [filtered]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: financeiroKeys.journalEntries(entity.id) }),
      queryClient.invalidateQueries({ queryKey: financeiroKeys.journalLines(entity.id) }),
      queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) }),
    ]);
  }

  function openNewEntry() {
    const now = Date.now();
    setForm({
      id: null,
      entryDate: todayYmd(),
      description: "",
      lines: [
        {
          key: `l1_${now}`,
          account_id: "",
          debit: "",
          credit: "",
          memo: "",
        },
        {
          key: `l2_${now}`,
          account_id: "",
          debit: "",
          credit: "",
          memo: "",
        },
      ],
    });
  }

  function openEditDraft(entry: JournalEntry) {
    const entryLines = linesByEntryId.get(entry.id) ?? [];
    setForm({
      id: entry.id,
      entryDate: entry.entry_date,
      description: entry.description,
      lines:
        entryLines.length >= 2
          ? entryLines.map((l) => ({
              key: l.id,
              account_id: l.account_id,
              debit: l.debit > 0 ? l.debit.toFixed(2).replace(".", ",") : "",
              credit: l.credit > 0 ? l.credit.toFixed(2).replace(".", ",") : "",
              memo: l.memo ?? "",
            }))
          : [
              {
                key: `e1_${Date.now()}`,
                account_id: "",
                debit: "",
                credit: "",
                memo: "",
              },
              {
                key: `e2_${Date.now()}`,
                account_id: "",
                debit: "",
                credit: "",
                memo: "",
              },
            ],
    });
  }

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
        contact_id: null,
        currency: entity.functionalCurrency,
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
    return { draftLines, check, linesStructurallyValid };
  }, [form, accountById, entity.functionalCurrency]);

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

  async function handleReverseEntry() {
    if (!reverseTarget || !user) return;
    const origLines = linesByEntryId.get(reverseTarget.id) ?? [];
    if (origLines.length === 0) {
      toast.error("Não foram encontradas partidas para estornar.");
      return;
    }
    setBusy(true);
    try {
      await reversePostedJournalEntry(
        entity.id,
        user.uid,
        reverseTarget,
        allLines,
        accountById,
        financialTxns,
        entries,
        reverseDate,
      );
      await refreshAll();
      toast.success("Lançamento estornado com partidas inversas.");
      setReverseTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao estornar lançamento."));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteDraft() {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await deleteDraftJournalEntry(entity.id, deleteTarget.id, allLines);
      await refreshAll();
      toast.success("Rascunho excluído.");
      setDeleteTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao excluir rascunho."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Lançamentos Contábeis</h1>
          <p className="text-sm text-muted-foreground">
            Livro diário por partidas dobradas (Débito = Crédito), lançamentos automáticos, manuais
            e estornos auditáveis.
          </p>
        </div>
        {canEdit && (
          <Button size="sm" onClick={openNewEntry} disabled={analyticActiveAccounts.length < 2}>
            <Plus className="mr-1.5 size-4" />
            Novo lançamento manual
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
                  setPage(0);
                }}
                placeholder="Buscar histórico, conta, código, categoria ou referência..."
                className="pl-8"
              />
            </div>
            <Select
              value={originFilter}
              onValueChange={(v) => {
                setOriginFilter(v);
                setPage(0);
              }}
            >
              <SelectTrigger className="w-[155px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Origem: Todas</SelectItem>
                <SelectItem value="financial">Financeiro</SelectItem>
                <SelectItem value="transfer">Transferência</SelectItem>
                <SelectItem value="manual">Manual</SelectItem>
                <SelectItem value="reversal">Estorno</SelectItem>
                <SelectItem value="opening">Abertura</SelectItem>
                <SelectItem value="adjustment">Ajuste</SelectItem>
                <SelectItem value="closing">Encerramento</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={statusFilter}
              onValueChange={(v) => {
                setStatusFilter(v);
                setPage(0);
              }}
            >
              <SelectTrigger className="w-[155px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Status: Todos</SelectItem>
                <SelectItem value="posted">Contabilizado</SelectItem>
                <SelectItem value="draft">Rascunho</SelectItem>
                <SelectItem value="reversed">Estornado</SelectItem>
              </SelectContent>
            </Select>
            <AccountCombobox
              accounts={analyticActiveAccounts}
              value={accountFilter}
              onValueChange={(v) => {
                setAccountFilter(v);
                setPage(0);
              }}
              clearOption={{ value: "all", label: "Todas as contas analíticas" }}
              placeholder="Filtrar por conta..."
              className="w-[240px]"
            />
            <Input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(0);
              }}
              className="w-[140px]"
              aria-label="Data inicial"
            />
            <Input
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(0);
              }}
              className="w-[140px]"
              aria-label="Data final"
            />
          </div>

          {isLoading || linesLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Carregando lançamentos contábeis...
            </div>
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
              <div className="overflow-x-auto pb-1">
                <div className="min-w-[960px] space-y-2.5">
                  {/* Shared column header aligned with all entry blocks */}
                  <div className="grid grid-cols-[92px_minmax(195px,1.25fr)_minmax(195px,1.25fr)_124px_minmax(135px,0.9fr)_minmax(150px,1fr)] gap-3 rounded-md border bg-muted/45 px-3 py-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    <div>Data</div>
                    <div>Débito</div>
                    <div>Crédito</div>
                    <div className="text-right">Valor</div>
                    <div>Categoria</div>
                    <div>Referência</div>
                  </div>

                  {/* Grouped blocks — one block per journal entry */}
                  {pageItems.map((entry) => {
                    const display = displayByEntryId.get(entry.id);
                    const rows = display?.rows ?? [];
                    const isCompound = Boolean(display?.isCompound);
                    const isUnpaired = Boolean(display?.isUnpaired);
                    const linkedTxn = display?.linkedTxn ?? null;
                    const statusMeta = STATUS_META[entry.status];
                    const headerTitle = linkedTxn?.description || entry.description;
                    const isPostingThis = postingEntryId === entry.id;

                    return (
                      <div
                        key={entry.id}
                        className={`overflow-hidden rounded-lg border bg-card transition-colors ${
                          isCompound
                            ? "border-primary/35 border-l-4 border-l-primary shadow-xs"
                            : "border-border"
                        } ${entry.status === "reversed" ? "opacity-70" : ""}`}
                      >
                        {/* Compact entry block header: histórico, badges, and actions */}
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/25 px-3 py-1.5">
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <span
                              className="truncate text-xs font-medium text-foreground"
                              title={headerTitle}
                            >
                              {headerTitle}
                            </span>
                            <Badge
                              variant="outline"
                              className="h-5 px-1.5 py-0 text-[10px] shrink-0"
                            >
                              {ORIGIN_LABEL[entry.origin]}
                            </Badge>
                            <Badge
                              variant={statusMeta.variant}
                              className="h-5 px-1.5 py-0 text-[10px] shrink-0"
                            >
                              {statusMeta.label}
                            </Badge>
                            {isCompound && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-primary shrink-0">
                                <Layers className="size-3" />
                                Mesmo lançamento ({rows.length} linhas) · Total{" "}
                                {formatMoney(entry.total_debit, entity.functionalCurrency)}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {canEdit && entry.status === "draft" && (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-6.5 px-2 text-[11px]"
                                  disabled={busy}
                                  onClick={() => openEditDraft(entry)}
                                >
                                  <Pencil className="mr-1 size-3" />
                                  Editar
                                </Button>
                                <Button
                                  size="sm"
                                  className="h-6.5 px-2.5 text-[11px] bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-90"
                                  disabled={busy}
                                  onClick={() => handlePostDraft(entry)}
                                >
                                  {isPostingThis ? (
                                    <>
                                      <Loader2 className="mr-1 size-3 animate-spin" />
                                      Contabilizando...
                                    </>
                                  ) : (
                                    <>
                                      <CheckCircle2 className="mr-1 size-3" />
                                      Contabilizar
                                    </>
                                  )}
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="size-6.5 text-destructive"
                                  disabled={busy}
                                  onClick={() => setDeleteTarget(entry)}
                                >
                                  <Trash2 className="size-3.5" />
                                </Button>
                              </>
                            )}
                            {canEdit &&
                              entry.status === "posted" &&
                              entry.origin !== "reversal" && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-6.5 px-2 text-[11px]"
                                  disabled={busy}
                                  onClick={() => setReverseTarget(entry)}
                                >
                                  <RotateCcw className="mr-1 size-3" />
                                  Estornar
                                </Button>
                              )}
                          </div>
                        </div>

                        {/* Entry rows */}
                        {rows.length === 0 ? (
                          <div className="grid grid-cols-[92px_minmax(195px,1.25fr)_minmax(195px,1.25fr)_124px_minmax(135px,0.9fr)_minmax(150px,1fr)] gap-3 px-3 py-2.5 text-xs text-muted-foreground">
                            <div className="font-mono tabular-nums">
                              {formatDate(entry.entry_date)}
                            </div>
                            <div className="col-span-2 italic">Sem partidas registradas</div>
                            <div className="text-right font-semibold tabular-nums text-foreground">
                              {formatMoney(entry.total_debit, entity.functionalCurrency)}
                            </div>
                            <div>—</div>
                            <div>—</div>
                          </div>
                        ) : (
                          <div className="divide-y divide-border/60">
                            {rows.map((row, idx) => {
                              const debitAcc = row.debitAccountId
                                ? accountById.get(row.debitAccountId)
                                : null;
                              const creditAcc = row.creditAccountId
                                ? accountById.get(row.creditAccountId)
                                : null;
                              const rowCurrency = row.currency ?? entity.functionalCurrency;

                              return (
                                <div
                                  key={row.key}
                                  className={`grid grid-cols-[92px_minmax(195px,1.25fr)_minmax(195px,1.25fr)_124px_minmax(135px,0.9fr)_minmax(150px,1fr)] gap-3 items-start px-3 py-2.5 text-xs ${
                                    idx % 2 === 1 ? "bg-muted/15" : ""
                                  }`}
                                >
                                  {/* Data */}
                                  <div
                                    className={`font-mono tabular-nums whitespace-nowrap ${
                                      idx === 0
                                        ? "text-foreground font-medium"
                                        : "text-muted-foreground/75"
                                    }`}
                                  >
                                    {formatDate(entry.entry_date)}
                                  </div>

                                  {/* Débito */}
                                  <div className="min-w-0 leading-snug">
                                    {debitAcc ? (
                                      <div
                                        className={
                                          row.debitShared
                                            ? "text-muted-foreground"
                                            : "text-foreground"
                                        }
                                      >
                                        <span className="font-mono text-[11px] text-muted-foreground mr-1.5">
                                          {debitAcc.code}
                                        </span>
                                        <span className={row.debitShared ? "" : "font-medium"}>
                                          {debitAcc.description}
                                        </span>
                                      </div>
                                    ) : row.debitAccountId ? (
                                      <span className="text-muted-foreground">
                                        {row.debitAccountId}
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground/50">—</span>
                                    )}
                                  </div>

                                  {/* Crédito */}
                                  <div className="min-w-0 leading-snug">
                                    {creditAcc ? (
                                      <div
                                        className={
                                          row.creditShared
                                            ? "text-muted-foreground"
                                            : "text-foreground"
                                        }
                                      >
                                        <span className="font-mono text-[11px] text-muted-foreground mr-1.5">
                                          {creditAcc.code}
                                        </span>
                                        <span className={row.creditShared ? "" : "font-medium"}>
                                          {creditAcc.description}
                                        </span>
                                      </div>
                                    ) : row.creditAccountId ? (
                                      <span className="text-muted-foreground">
                                        {row.creditAccountId}
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground/50">—</span>
                                    )}
                                  </div>

                                  {/* Valor */}
                                  <div className="text-right font-semibold tabular-nums whitespace-nowrap">
                                    {row.side === "debit" && (
                                      <span className="mr-1.5 inline-block rounded bg-blue-500/10 px-1 py-0.5 text-[10px] font-semibold text-blue-700 dark:text-blue-400">
                                        D
                                      </span>
                                    )}
                                    {row.side === "credit" && (
                                      <span className="mr-1.5 inline-block rounded bg-emerald-500/10 px-1 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                                        C
                                      </span>
                                    )}
                                    {formatMoney(row.amount, rowCurrency)}
                                  </div>

                                  {/* Categoria */}
                                  <div className="min-w-0 leading-snug">
                                    {row.categoryName ? (
                                      <span className="text-foreground">{row.categoryName}</span>
                                    ) : (
                                      <span className="text-muted-foreground/50">—</span>
                                    )}
                                  </div>

                                  {/* Referência */}
                                  <div className="min-w-0 leading-snug break-words">
                                    {row.reference ? (
                                      <span className="text-muted-foreground">{row.reference}</span>
                                    ) : (
                                      <span className="text-muted-foreground/50">—</span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Footer total for N:M compound / unbalanced blocks */}
                        {isCompound && isUnpaired && (
                          <div className="flex items-center justify-between border-t bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
                            <span>
                              Partidas múltiplas no mesmo lançamento ({rows.length} linhas)
                            </span>
                            <div className="flex items-center gap-3">
                              <span>
                                Total Débitos:{" "}
                                <strong className="text-foreground">
                                  {formatMoney(entry.total_debit, entity.functionalCurrency)}
                                </strong>
                              </span>
                              <span>
                                Total Créditos:{" "}
                                <strong className="text-foreground">
                                  {formatMoney(entry.total_credit, entity.functionalCurrency)}
                                </strong>
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {totalPages > 1 && (
                <div className="flex items-center justify-between pt-2 text-xs text-muted-foreground">
                  <span>
                    Mostrando {safePage * PAGE_SIZE + 1}–
                    {Math.min((safePage + 1) * PAGE_SIZE, filtered.length)} de {filtered.length}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={safePage === 0}
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                    >
                      Anterior
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={safePage >= totalPages - 1}
                      onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                    >
                      Próxima
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Dialog: Lançamento manual (Criar ou editar rascunho) */}
      <Dialog open={form !== null} onOpenChange={(o) => !o && setForm(null)}>
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {form?.id ? "Editar rascunho de lançamento" : "Novo lançamento contábil manual"}
            </DialogTitle>
          </DialogHeader>
          {form && parsedFormCheck && (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="je-date">Data contábil</Label>
                  <Input
                    id="je-date"
                    type="date"
                    value={form.entryDate}
                    onChange={(e) => setForm({ ...form, entryDate: e.target.value })}
                  />
                </div>
                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="je-desc">Histórico geral</Label>
                  <Input
                    id="je-desc"
                    value={form.description}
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
                    onClick={() =>
                      setForm({
                        ...form,
                        lines: [
                          ...form.lines,
                          {
                            key: `l_${Date.now()}_${form.lines.length}`,
                            account_id: "",
                            debit: "",
                            credit: "",
                            memo: "",
                          },
                        ],
                      })
                    }
                  >
                    <Plus className="mr-1.5 size-3.5" />
                    Adicionar partida
                  </Button>
                </div>

                {form.lines.map((row, idx) => (
                  <div
                    key={row.key}
                    className="grid gap-2 sm:grid-cols-12 items-end rounded-md border p-2.5"
                  >
                    <div className="sm:col-span-4 space-y-1">
                      <Label className="text-xs">Conta analítica</Label>
                      <AccountCombobox
                        size="sm"
                        accounts={analyticActiveAccounts}
                        value={row.account_id}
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
                        onChange={(e) => {
                          const v = e.target.value;
                          setForm({
                            ...form,
                            lines: form.lines.map((l, i) =>
                              i === idx ? { ...l, debit: v, credit: v.trim() ? "" : l.credit } : l,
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
                      {form.lines.length > 2 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8"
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
                ))}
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

              {parsedFormCheck.check.error && (
                <p className="text-xs text-destructive">{parsedFormCheck.check.error}</p>
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <Button type="button" variant="outline" onClick={() => setForm(null)}>
                  Cancelar
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy || !parsedFormCheck.linesStructurallyValid}
                  onClick={() => handleSaveEntry(false)}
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
                  onClick={() => handleSaveEntry(true)}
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
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* AlertDialog: Estornar lançamento */}
      <AlertDialog open={reverseTarget !== null} onOpenChange={(o) => !o && setReverseTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Estornar lançamento contábil?</AlertDialogTitle>
            <AlertDialogDescription>
              Lançamentos contabilizados são imutáveis. O estorno criará um novo lançamento inverso
              para &ldquo;{reverseTarget?.description}&rdquo; e reabrirá eventuais movimentações
              financeiras vinculadas para reclassificação. Competência e liquidação vinculadas serão
              estornadas juntas.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label>
            Data do estorno
            <Input
              type="date"
              value={reverseDate}
              onChange={(e) => setReverseDate(e.target.value)}
            />
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={handleReverseEntry} disabled={busy}>
              Confirmar estorno
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* AlertDialog: Excluir rascunho */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir rascunho?</AlertDialogTitle>
            <AlertDialogDescription>
              O rascunho &ldquo;{deleteTarget?.description}&rdquo; e todas as suas partidas serão
              removidos permanentemente.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteDraft} disabled={busy}>
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
