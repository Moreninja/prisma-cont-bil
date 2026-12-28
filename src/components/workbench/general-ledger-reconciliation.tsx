import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  Landmark,
  Loader2,
  Lock,
  Search,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import { AccountCombobox } from "@/components/account-combobox";
import { QueryErrorState } from "@/components/query-error-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { financeiroKeys } from "@/hooks/use-financeiro";
import {
  fetchGeneralReconciliationSnapshot,
  type GeneralReconciliationSnapshot,
  type GeneralReconciliationSnapshotParams,
} from "@/integrations/firebase/general-reconciliation-snapshot";
import {
  runInternalAccountReconciliation,
  undoInternalAccountReconciliation,
} from "@/integrations/firebase/internal-reconciliation";
import type { MonthlyAggregatesSnapshot } from "@/integrations/firebase/monthly-aggregates";
import { compareCodes } from "@/lib/accounts";
import { iso, month } from "@/lib/books";
import { formatDate, formatDecimal } from "@/lib/format";
import {
  buildGeneralReconciliationCuts,
  buildSameDaySuggestionsForVisibleRows,
  filterGeneralReconciliationRows,
  formatDcCents,
  formatMovementDcCents,
  pruneSelectedIdsToVisibleRows,
  readSavedGeneralSelection,
  resolveDescendantAnalyticAccounts,
  rowToInternalLedgerItem,
  validateGeneralReconciliationSelection,
  writeSavedGeneralSelection,
  type GeneralReconciliationCut,
  type GeneralReconciliationRow,
  type GeneralReconciliationSelection,
  type GeneralReconciliationStatusFilter,
} from "@/lib/general-ledger-reconciliation";
import {
  collectActiveInternalMatchedLineIds,
  parseInternalMatchGroups,
  validateInternalReconciliationSelection,
  type InternalMatchGroup,
  type InternalMatchSuggestion,
} from "@/lib/internal-reconciliation";
import { patchControlsInCache } from "@/lib/query-cache-patch";
import { ConfirmDialog } from "./confirm-dialog";
import { money, type Books } from "./model";

export interface GeneralLedgerReconciliationProps {
  x: Books;
  /** Optional snapshot loader override for deterministic automated testing. */
  snapshotLoader?: (
    params: GeneralReconciliationSnapshotParams,
  ) => Promise<GeneralReconciliationSnapshot>;
}

function defaultPeriodRange(): { start: string; end: string } {
  const today = iso();
  return {
    start: `${today.slice(0, 7)}-01`,
    end: month(today, 0, 31),
  };
}

const STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: GeneralReconciliationStatusFilter;
  label: string;
}> = [
  { value: "all", label: "Todos" },
  { value: "reconciled", label: "Só conciliados" },
  { value: "pending", label: "Só não conciliados" },
];

export function GeneralLedgerReconciliation({
  x,
  snapshotLoader = fetchGeneralReconciliationSnapshot,
}: GeneralLedgerReconciliationProps) {
  const queryClient = useQueryClient();
  const savedInitial = useMemo(() => readSavedGeneralSelection(x.u, x.e), [x.u, x.e]);
  const fallbackPeriod = useMemo(() => defaultPeriodRange(), []);

  const [stage, setStage] = useState<"select" | "view">("select");
  const [draftStart, setDraftStart] = useState<string>(
    () => savedInitial?.start ?? fallbackPeriod.start,
  );
  const [draftEnd, setDraftEnd] = useState<string>(() => savedInitial?.end ?? fallbackPeriod.end);
  const [draftAccountId, setDraftAccountId] = useState<string>(() => savedInitial?.accountId ?? "");
  const [validationError, setValidationError] = useState<string | null>(null);

  const [activeSelection, setActiveSelection] = useState<GeneralReconciliationSelection | null>(
    null,
  );
  const [statusFilter, setStatusFilter] = useState<GeneralReconciliationStatusFilter>("all");
  const [search, setSearch] = useState("");
  const [selectedByCut, setSelectedByCut] = useState<Record<string, string[]>>({});
  const [undoTargetGroup, setUndoTargetGroup] = useState<InternalMatchGroup | null>(null);

  const selectableAccounts = useMemo(
    () => [...x.accounts].sort((a, b) => compareCodes(a.code, b.code)),
    [x.accounts],
  );

  const targetAnalyticAccounts = useMemo(() => {
    if (!activeSelection) return [];
    return resolveDescendantAnalyticAccounts(activeSelection.accountId, x.accounts);
  }, [activeSelection, x.accounts]);

  const targetAnalyticIds = useMemo(
    () => targetAnalyticAccounts.map((acc) => acc.id),
    [targetAnalyticAccounts],
  );

  // Single logical query per consultation — never refetches on filter change, focus, or control patch
  const snapshotQuery = useQuery({
    queryKey: [
      "general-reconciliation-snapshot",
      x.e,
      activeSelection?.start ?? "",
      activeSelection?.end ?? "",
      activeSelection?.accountId ?? "",
    ],
    queryFn: () => {
      const cachedAggregates = queryClient.getQueryData<MonthlyAggregatesSnapshot>(
        financeiroKeys.monthlyAggregates(x.e),
      );
      return snapshotLoader({
        uid: x.u,
        entityId: x.e,
        start: activeSelection!.start,
        end: activeSelection!.end,
        analyticAccountIds: targetAnalyticIds,
        cachedAggregates: cachedAggregates ?? null,
      });
    },
    enabled: stage === "view" && Boolean(activeSelection) && targetAnalyticIds.length > 0,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
  });

  const closedUntil = x.byId.get("period")?.date ?? "";

  const activeGroupsById = useMemo(() => {
    const map = new Map<string, InternalMatchGroup>();
    for (const group of parseInternalMatchGroups(x.items)) {
      if (!group.undone) map.set(group.id, group);
    }
    return map;
  }, [x.items]);

  const builtView = useMemo(() => {
    if (!activeSelection || !snapshotQuery.data) return null;
    return buildGeneralReconciliationCuts({
      selectedAccountId: activeSelection.accountId,
      accounts: x.accounts,
      periodEntries: snapshotQuery.data.entries,
      periodLines: snapshotQuery.data.lines,
      openingCentsByAccountId: snapshotQuery.data.openingCentsByAccountId,
      controls: x.items,
      start: activeSelection.start,
      end: activeSelection.end,
      closedUntil,
    });
  }, [activeSelection, snapshotQuery.data, x.accounts, x.items, closedUntil]);

  // Precompute visible rows per cut under the active 3-option filter + optional search (pure in-memory)
  const visibleRowsByCutId = useMemo(() => {
    const map = new Map<string, GeneralReconciliationRow[]>();
    if (!builtView) return map;
    for (const cut of builtView.cuts) {
      map.set(cut.account.id, filterGeneralReconciliationRows(cut.rows, statusFilter, search));
    }
    return map;
  }, [builtView, statusFilter, search]);

  const isFilterActive = statusFilter !== "all" || search.trim().length > 0;

  // Prune any checked line that becomes hidden (filter/search) or reconciled — hidden items can never be matched
  useEffect(() => {
    setSelectedByCut((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const accountId of keys) {
        const currentIds = prev[accountId] ?? [];
        const visibleRows = visibleRowsByCutId.get(accountId) ?? [];
        const pruned = pruneSelectedIdsToVisibleRows(currentIds, visibleRows);
        if (pruned.length !== currentIds.length) changed = true;
        if (pruned.length > 0) next[accountId] = pruned;
      }
      return changed ? next : prev;
    });
  }, [visibleRowsByCutId]);

  function handleConsultSubmit(e: React.FormEvent) {
    e.preventDefault();
    const candidate: GeneralReconciliationSelection = {
      start: draftStart,
      end: draftEnd,
      accountId: draftAccountId,
    };
    const check = validateGeneralReconciliationSelection(candidate, x.accounts);
    if (!check.valid) {
      setValidationError(check.error);
      return;
    }
    setValidationError(null);
    writeSavedGeneralSelection(x.u, x.e, candidate);
    setActiveSelection(candidate);
    setStatusFilter("all");
    setSearch("");
    setSelectedByCut({});
    setStage("view");
  }

  function handleBackToSelection() {
    setStage("select");
    setValidationError(null);
  }

  function handleToggleRowSelection(accountId: string, lineId: string) {
    setSelectedByCut((prev) => {
      const current = prev[accountId] ?? [];
      const exists = current.includes(lineId);
      const updated = exists ? current.filter((id) => id !== lineId) : [...current, lineId];
      if (updated.length === 0) {
        const rest = { ...prev };
        delete rest[accountId];
        return rest;
      }
      return { ...prev, [accountId]: updated };
    });
  }

  function handleClearCutSelection(accountId: string) {
    setSelectedByCut((prev) => {
      if (!prev[accountId]) return prev;
      const rest = { ...prev };
      delete rest[accountId];
      return rest;
    });
  }

  function handleConfirmManualMatch(
    cut: GeneralReconciliationCut,
    visibleRows: GeneralReconciliationRow[],
  ) {
    const selectedIds = pruneSelectedIdsToVisibleRows(
      selectedByCut[cut.account.id] ?? [],
      visibleRows,
    );
    const visibleById = new Map(visibleRows.map((r) => [r.lineId, r]));
    const debits = selectedIds
      .map((id) => visibleById.get(id))
      .filter((r): r is GeneralReconciliationRow => Boolean(r && r.side === "D"))
      .map(rowToInternalLedgerItem);
    const credits = selectedIds
      .map((id) => visibleById.get(id))
      .filter((r): r is GeneralReconciliationRow => Boolean(r && r.side === "C"))
      .map(rowToInternalLedgerItem);

    const usedLineIds = collectActiveInternalMatchedLineIds(x.items, cut.account.id);
    const accountLabel = `${cut.account.code} · ${cut.account.description}`;

    void x.run(
      async () => {
        const res = await runInternalAccountReconciliation({
          entityId: x.e,
          ownerId: x.u,
          accountId: cut.account.id,
          accountLabel,
          debits,
          credits,
          usedLineIds,
          closedUntil,
          mode: "manual",
        });
        patchControlsInCache(queryClient, x.e, res.patchedControls);
        handleClearCutSelection(cut.account.id);
        return {
          status: "done" as const,
          message: `Conciliação registrada (${debits.length}D × ${credits.length}C · R$ ${money(res.matchControl.amount)}).`,
        };
      },
      "Conciliação registrada.",
      { skipInvalidation: true },
    );
  }

  function handleConfirmSameDaySuggestion(
    cut: GeneralReconciliationCut,
    suggestion: InternalMatchSuggestion,
  ) {
    const usedLineIds = collectActiveInternalMatchedLineIds(x.items, cut.account.id);
    const accountLabel = `${cut.account.code} · ${cut.account.description}`;

    void x.run(
      async () => {
        const res = await runInternalAccountReconciliation({
          entityId: x.e,
          ownerId: x.u,
          accountId: cut.account.id,
          accountLabel,
          debits: [suggestion.debit],
          credits: [suggestion.credit],
          usedLineIds,
          closedUntil,
          mode: "suggested",
        });
        patchControlsInCache(queryClient, x.e, res.patchedControls);
        setSelectedByCut((prev) => {
          const cur = prev[cut.account.id];
          if (!cur) return prev;
          const remaining = cur.filter(
            (id) => id !== suggestion.debit.id && id !== suggestion.credit.id,
          );
          if (remaining.length === 0) {
            const rest = { ...prev };
            delete rest[cut.account.id];
            return rest;
          }
          return { ...prev, [cut.account.id]: remaining };
        });
        return {
          status: "done" as const,
          message: `Par do mesmo dia conciliado (R$ ${money(suggestion.amountCents)}).`,
        };
      },
      "Par conciliado.",
      { skipInvalidation: true },
    );
  }

  function handleConfirmUndoGroup() {
    if (!undoTargetGroup) return;
    const group = undoTargetGroup;
    void x
      .run(
        async () => {
          const res = await undoInternalAccountReconciliation({
            entityId: x.e,
            ownerId: x.u,
            group,
            closedUntil,
          });
          patchControlsInCache(queryClient, x.e, res.patchedControls);
          return {
            status: "done" as const,
            message: `Conciliação desfeita (${group.debitIds.length}D × ${group.creditIds.length}C).`,
          };
        },
        "Conciliação desfeita.",
        { skipInvalidation: true },
      )
      .then((status) => {
        if (status === "done") setUndoTargetGroup(null);
      });
  }

  // ---- STAGE 1: Pure Selection Screen (ONLY Start Date, End Date, Account + Consult) ----
  if (stage === "select") {
    return (
      <Card className="mx-auto w-full max-w-2xl border-border/80 bg-card shadow-xs">
        <CardContent className="p-6">
          <form onSubmit={handleConsultSubmit} className="space-y-5" noValidate>
            <div className="space-y-1">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                Selecionar período e conta
              </h2>
              <p className="text-xs text-muted-foreground">
                Informe a data inicial, a data final e a conta contábil (sintética ou analítica).
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="general-rec-start" className="text-xs font-medium">
                  Data inicial
                </Label>
                <Input
                  id="general-rec-start"
                  type="date"
                  value={draftStart}
                  onChange={(e) => {
                    setDraftStart(e.target.value);
                    setValidationError(null);
                  }}
                  className="h-9 font-mono text-xs tabular-nums"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="general-rec-end" className="text-xs font-medium">
                  Data final
                </Label>
                <Input
                  id="general-rec-end"
                  type="date"
                  value={draftEnd}
                  onChange={(e) => {
                    setDraftEnd(e.target.value);
                    setValidationError(null);
                  }}
                  className="h-9 font-mono text-xs tabular-nums"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="general-rec-account" className="text-xs font-medium">
                Conta contábil
              </Label>
              <AccountCombobox
                id="general-rec-account"
                ariaLabel="Conta contábil"
                accounts={selectableAccounts}
                value={draftAccountId}
                onValueChange={(id) => {
                  setDraftAccountId(id);
                  setValidationError(null);
                }}
                placeholder="Selecione uma conta (sintética ou analítica)…"
                modalTitle="Selecionar conta contábil"
                allowSyntheticSelection={true}
                allowCreate={false}
                entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
              />
            </div>

            {validationError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span>{validationError}</span>
              </div>
            )}

            <div className="flex items-center justify-end border-t border-border/60 pt-4">
              <Button type="submit" size="sm" className="px-5">
                Consultar
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    );
  }

  // ---- STAGE 2: Ledger-Style Reconciliation Screen (6 Columns + SALDO ANTERIOR + 4 Cut Totals) ----
  const selectedAccount =
    builtView?.selectedAccount ?? x.accountById.get(activeSelection?.accountId ?? "") ?? null;

  return (
    <div className="space-y-4">
      {/* Compact Context + 3-Option Status Filter Bar */}
      <Card className="border-border/80 bg-card shadow-xs">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleBackToSelection}
                className="h-8 gap-1.5 text-xs"
              >
                <ArrowLeft className="size-3.5" />
                Alterar seleção
              </Button>
              {selectedAccount && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs font-semibold text-foreground">
                    {selectedAccount.code}
                  </span>
                  <span className="text-sm font-semibold text-foreground">
                    {selectedAccount.description}
                  </span>
                  <Badge variant="outline" className="h-5 px-1.5 text-[11px] font-normal">
                    {selectedAccount.account_type === "synthetic" ? "Sintética" : "Analítica"}
                  </Badge>
                </div>
              )}
              {activeSelection && (
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {formatDate(activeSelection.start)} a {formatDate(activeSelection.end)}
                </span>
              )}
            </div>

            {builtView && builtView.totals.all > 0 && (
              <div className="relative w-full sm:w-64">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filtrar histórico, conta ou valor…"
                  aria-label="Filtrar lançamentos por histórico, contrapartida ou valor"
                  className="h-8 pr-7 pl-8 text-xs"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    aria-label="Limpar busca"
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 3-Option Status Filter (in-memory only — never re-queries or resets selection/cut) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
            <div
              role="group"
              aria-label="Filtrar por situação da conciliação"
              className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border/80 bg-muted/40 p-0.5"
            >
              {STATUS_FILTER_OPTIONS.map((opt) => {
                const count = builtView
                  ? opt.value === "all"
                    ? builtView.totals.all
                    : opt.value === "reconciled"
                      ? builtView.totals.reconciled
                      : builtView.totals.pending
                  : null;
                const active = statusFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setStatusFilter(opt.value)}
                    className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "bg-card text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span>{opt.label}</span>
                    {count !== null && (
                      <span className="ml-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                        ({count})
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {builtView && builtView.isSynthetic && builtView.emptyAnalyticCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {builtView.emptyAnalyticCount === 1
                  ? "1 conta analítica zerada e sem lançamentos no período."
                  : `${builtView.emptyAnalyticCount} contas analíticas zeradas e sem lançamentos no período.`}
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Query Loading / Error / Empty / Cuts */}
      {snapshotQuery.isPending ? (
        <Card className="border-border/80 bg-card shadow-xs">
          <CardContent className="flex items-center justify-center gap-2.5 py-12 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>Carregando lançamentos do período…</span>
          </CardContent>
        </Card>
      ) : snapshotQuery.isError ? (
        <QueryErrorState
          error={snapshotQuery.error}
          onRetry={() => void snapshotQuery.refetch()}
          title="Não foi possível carregar os lançamentos da conciliação."
        />
      ) : !builtView || builtView.cuts.length === 0 ? (
        <Card className="border-border/80 bg-card shadow-xs">
          <CardContent className="space-y-3 py-10 text-center">
            <p className="text-sm font-medium text-foreground">
              Nenhum saldo anterior ou lançamento no período selecionado.
            </p>
            <p className="text-xs text-muted-foreground">
              {builtView?.isSynthetic
                ? "Todas as contas analíticas filhas desta sintética estão zeradas e sem movimentos no período informado."
                : "Esta conta está zerada e sem movimentos no período informado."}
            </p>
            <div>
              <Button type="button" variant="outline" size="sm" onClick={handleBackToSelection}>
                Alterar seleção
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-5">
          {builtView.cuts.map((cut) => (
            <GeneralReconciliationCutSection
              key={cut.account.id}
              cut={cut}
              periodStart={activeSelection?.start ?? ""}
              visibleRows={visibleRowsByCutId.get(cut.account.id) ?? []}
              isFilterActive={isFilterActive}
              selectedIds={selectedByCut[cut.account.id] ?? []}
              usedLineIds={collectActiveInternalMatchedLineIds(x.items, cut.account.id)}
              closedUntil={closedUntil}
              canEdit={x.canEdit}
              busy={x.busy}
              activeGroupsById={activeGroupsById}
              onToggleRow={(lineId) => handleToggleRowSelection(cut.account.id, lineId)}
              onClearSelection={() => handleClearCutSelection(cut.account.id)}
              onConfirmSelection={(visible) => handleConfirmManualMatch(cut, visible)}
              onConfirmSuggestion={(suggestion) => handleConfirmSameDaySuggestion(cut, suggestion)}
              onRequestUndo={(group) => setUndoTargetGroup(group)}
            />
          ))}
        </div>
      )}

      {/* Undo Confirmation Dialog (never window.confirm) */}
      <ConfirmDialog
        open={Boolean(undoTargetGroup)}
        title="Desfazer conciliação D×C?"
        description={
          undoTargetGroup
            ? `Esta ação reabrirá as partidas conciliadas em ${undoTargetGroup.accountName} (${undoTargetGroup.debitIds.length} débito(s) × ${undoTargetGroup.creditIds.length} crédito(s) · R$ ${money(undoTargetGroup.amountCents)}) sem alterar os lançamentos contábeis.`
            : ""
        }
        confirmLabel="Desfazer conciliação"
        cancelLabel="Cancelar"
        destructive={true}
        busy={x.busy}
        onCancel={() => setUndoTargetGroup(null)}
        onConfirm={handleConfirmUndoGroup}
      />
    </div>
  );
}

interface CutSectionProps {
  cut: GeneralReconciliationCut;
  periodStart: string;
  visibleRows: GeneralReconciliationRow[];
  isFilterActive: boolean;
  selectedIds: readonly string[];
  usedLineIds: ReadonlySet<string>;
  closedUntil: string;
  canEdit: boolean;
  busy: boolean;
  activeGroupsById: ReadonlyMap<string, InternalMatchGroup>;
  onToggleRow: (lineId: string) => void;
  onClearSelection: () => void;
  onConfirmSelection: (visibleRows: GeneralReconciliationRow[]) => void;
  onConfirmSuggestion: (suggestion: InternalMatchSuggestion) => void;
  onRequestUndo: (group: InternalMatchGroup) => void;
}

function GeneralReconciliationCutSection({
  cut,
  periodStart,
  visibleRows,
  isFilterActive,
  selectedIds,
  usedLineIds,
  closedUntil,
  canEdit,
  busy,
  activeGroupsById,
  onToggleRow,
  onClearSelection,
  onConfirmSelection,
  onConfirmSuggestion,
  onRequestUndo,
}: CutSectionProps) {
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const sameDaySuggestions = useMemo(
    () => buildSameDaySuggestionsForVisibleRows({ visibleRows, closedUntil }),
    [visibleRows, closedUntil],
  );

  const selectionValidation = useMemo(() => {
    if (selectedIds.length === 0) return null;
    const visibleById = new Map(visibleRows.map((r) => [r.lineId, r]));
    const debits = selectedIds
      .map((id) => visibleById.get(id))
      .filter((r): r is GeneralReconciliationRow => Boolean(r && r.side === "D"))
      .map(rowToInternalLedgerItem);
    const credits = selectedIds
      .map((id) => visibleById.get(id))
      .filter((r): r is GeneralReconciliationRow => Boolean(r && r.side === "C"))
      .map(rowToInternalLedgerItem);

    return validateInternalReconciliationSelection({
      accountId: cut.account.id,
      debits,
      credits,
      usedLineIds,
      closedUntil,
    });
  }, [selectedIds, visibleRows, cut.account.id, usedLineIds, closedUntil]);

  return (
    <section
      aria-label={`Corte da conta ${cut.account.code} ${cut.account.description}`}
      className="overflow-hidden rounded-xl border border-border/80 bg-card shadow-xs"
    >
      {/* Analytic Cut Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/25 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-xs font-semibold text-foreground">
            {cut.account.code}
          </span>
          <h3 className="text-sm font-semibold text-foreground">{cut.account.description}</h3>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono tabular-nums">{cut.counts.all} lançamento(s)</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">{cut.counts.reconciled} conciliado(s)</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">{cut.counts.pending} pendente(s)</span>
        </div>
      </div>

      {/* 4A — Compact 4-Totalizer Strip per Analytic Cut (full period: Saldo anterior + Débitos - Créditos = Saldo atual) */}
      <div className="grid grid-cols-2 divide-x divide-y divide-border/60 border-b border-border/70 bg-card sm:grid-cols-4 sm:divide-y-0">
        <div className="px-4 py-2.5">
          <div className="text-[11px] font-medium text-muted-foreground">Saldo anterior</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-foreground tabular-nums">
            {formatDcCents(cut.openingCents)}
          </div>
        </div>
        <div className="px-4 py-2.5">
          <div className="text-[11px] font-medium text-muted-foreground">Débitos</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-foreground tabular-nums">
            {formatDecimal(cut.periodDebitCents / 100)}
          </div>
        </div>
        <div className="px-4 py-2.5">
          <div className="text-[11px] font-medium text-muted-foreground">Créditos</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-foreground tabular-nums">
            {formatDecimal(cut.periodCreditCents / 100)}
          </div>
        </div>
        <div className="px-4 py-2.5">
          <div className="text-[11px] font-medium text-muted-foreground">Saldo atual</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-foreground tabular-nums">
            {formatDcCents(cut.closingCents)}
          </div>
        </div>
      </div>

      {/* 2A — Subtle Active Filter Notice (full-period balances/totals preserved) */}
      {isFilterActive && cut.rows.length > 0 && (
        <div className="flex items-center gap-2 border-b border-border/60 bg-muted/30 px-4 py-1.5 text-[11px] text-muted-foreground">
          <Info className="size-3.5 shrink-0" />
          <span>
            Filtro ativo: exibindo {visibleRows.length} de {cut.rows.length} lançamentos; saldos e
            totais refletem o período completo.
          </span>
        </div>
      )}

      {/* Same-Day 1:1 Suggestions Banner (only for currently visible pending open-period pairs) */}
      {sameDaySuggestions.length > 0 && (
        <div className="border-b border-border/70 bg-primary/5 px-4 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Sparkles className="size-3.5 text-primary" />
              <span>
                {sameDaySuggestions.length === 1
                  ? "1 sugestão de conciliação no mesmo dia"
                  : `${sameDaySuggestions.length} sugestões de conciliação no mesmo dia`}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSuggestionsOpen((v) => !v)}
              aria-expanded={suggestionsOpen}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {suggestionsOpen ? (
                <>
                  Ocultar
                  <ChevronUp className="size-3.5" />
                </>
              ) : (
                <>
                  Ver sugestões
                  <ChevronDown className="size-3.5" />
                </>
              )}
            </button>
          </div>

          {suggestionsOpen && (
            <div className="mt-2 space-y-1.5">
              {sameDaySuggestions.map((s) => (
                <div
                  key={`${s.debit.id}_${s.credit.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {formatDate(s.debit.date)}
                      </span>
                      <span className="font-mono font-semibold text-foreground tabular-nums">
                        R$ {money(s.amountCents)}
                      </span>
                    </div>
                    <p className="truncate text-muted-foreground">
                      <span className="font-medium text-foreground">D:</span> {s.debit.description}
                      {" · "}
                      <span className="font-medium text-foreground">C:</span> {s.credit.description}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!canEdit || busy}
                    onClick={() => onConfirmSuggestion(s)}
                    className="h-7 px-2.5 text-xs"
                  >
                    Confirmar par
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Contextual Selection Action Bar (only when >=1 pending row is checked in this cut) */}
      {selectionValidation && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-medium text-foreground">{selectedIds.length} selecionado(s)</span>
            <span className="font-mono text-muted-foreground tabular-nums">
              Débitos: R$ {money(selectionValidation.debitTotalCents)}
            </span>
            <span className="font-mono text-muted-foreground tabular-nums">
              Créditos: R$ {money(selectionValidation.creditTotalCents)}
            </span>
            <span
              className={`font-mono font-medium tabular-nums ${
                selectionValidation.ok
                  ? "text-emerald-700 dark:text-emerald-400"
                  : "text-amber-700 dark:text-amber-400"
              }`}
            >
              Diferença: R$ {money(Math.abs(selectionValidation.diffCents))}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClearSelection}
              disabled={busy}
              className="h-7 px-2.5 text-xs"
            >
              Limpar
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canEdit || busy || !selectionValidation.ok}
              title={selectionValidation.error ?? undefined}
              onClick={() => onConfirmSelection(visibleRows)}
              className="h-7 px-3 text-xs"
            >
              Conciliar selecionados
            </Button>
          </div>
        </div>
      )}

      {/* Exact 6-Column Single Chronological Ledger Table (no extra footer closing row — 4A) */}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-border/70 bg-muted/20 text-left text-[11px] font-medium text-muted-foreground">
              <th scope="col" className="w-44 px-3 py-2">
                Conciliado
              </th>
              <th scope="col" className="w-28 px-3 py-2">
                Data
              </th>
              <th scope="col" className="px-3 py-2">
                Histórico
              </th>
              <th scope="col" className="px-3 py-2">
                Descrição C/P
              </th>
              <th scope="col" className="w-36 px-3 py-2 text-right">
                Valor D/C
              </th>
              <th scope="col" className="w-36 px-3 py-2 text-right">
                Saldo D/C
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {/* First Row: ALWAYS SALDO ANTERIOR (no checkbox, always visible even under active filter — 2A) */}
            <tr className="bg-muted/25 font-medium">
              <td className="px-3 py-2 align-middle text-muted-foreground">—</td>
              <td className="px-3 py-2 align-middle font-mono text-muted-foreground tabular-nums">
                {periodStart ? formatDate(periodStart) : "—"}
              </td>
              <td className="px-3 py-2 align-middle font-semibold tracking-wide text-foreground uppercase">
                SALDO ANTERIOR
              </td>
              <td className="px-3 py-2 align-middle text-muted-foreground">—</td>
              <td className="px-3 py-2 text-right align-middle font-mono text-muted-foreground tabular-nums">
                —
              </td>
              <td className="px-3 py-2 text-right align-middle font-mono font-semibold text-foreground tabular-nums">
                {formatDcCents(cut.openingCents)}
              </td>
            </tr>

            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-xs text-muted-foreground">
                  {cut.rows.length === 0
                    ? "Nenhum movimento no período."
                    : "Nenhum lançamento neste corte corresponde ao filtro ativo."}
                </td>
              </tr>
            ) : (
              visibleRows.map((row) => {
                const checked = selectedSet.has(row.lineId);
                const internalGroup = row.internalMatchGroupId
                  ? (activeGroupsById.get(row.internalMatchGroupId) ?? null)
                  : null;

                return (
                  <tr
                    key={row.lineId}
                    className={`transition-colors ${
                      checked
                        ? "bg-primary/5"
                        : row.reconciliationStatus !== "pending"
                          ? "bg-muted/15"
                          : "hover:bg-muted/20"
                    }`}
                  >
                    {/* Column 1: Conciliado */}
                    <td className="px-3 py-2 align-middle">
                      {row.reconciliationStatus === "internal" ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 className="size-3.5 shrink-0" />
                            Conciliado (D×C)
                          </span>
                          {internalGroup && !row.isClosedPeriod && (
                            <button
                              type="button"
                              disabled={!canEdit || busy}
                              onClick={() => onRequestUndo(internalGroup)}
                              aria-label={`Desfazer conciliação de ${row.history} em ${formatDate(row.date)}`}
                              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                            >
                              <Undo2 className="size-3" />
                              Desfazer
                            </button>
                          )}
                        </div>
                      ) : row.reconciliationStatus === "bank" ? (
                        <span
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground"
                          title="Conciliado pela Conciliação Bancária (somente leitura nesta tela)"
                        >
                          <Landmark className="size-3.5 shrink-0" />
                          Conciliado (Bancária)
                        </span>
                      ) : row.reconciliationStatus === "readonly" ? (
                        <span
                          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
                          title="Lançamento contábil especial exibido somente leitura para fechamento do saldo"
                        >
                          <Lock className="size-3 shrink-0" />
                          {row.entryOrigin === "closing"
                            ? "Encerramento"
                            : row.entryOrigin === "opening"
                              ? "Abertura"
                              : "Somente leitura"}
                        </span>
                      ) : row.isClosedPeriod ? (
                        <span
                          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
                          title={`Período fechado até ${formatDate(closedUntil)}`}
                        >
                          <Lock className="size-3.5 shrink-0" />
                          Período fechado
                        </span>
                      ) : (
                        <label className="inline-flex cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!canEdit || busy}
                            onChange={() => onToggleRow(row.lineId)}
                            aria-label={`Selecionar ${row.side === "D" ? "débito" : "crédito"} de ${formatMovementDcCents(row.amountCents, row.side)} em ${formatDate(row.date)} — ${row.history}`}
                            className="size-3.5 rounded border-border accent-primary"
                          />
                          <span className="text-[11px] text-muted-foreground">Pendente</span>
                        </label>
                      )}
                    </td>

                    {/* Column 2: Data */}
                    <td className="px-3 py-2 align-middle font-mono text-muted-foreground tabular-nums">
                      {formatDate(row.date)}
                    </td>

                    {/* Column 3: Histórico */}
                    <td className="px-3 py-2 align-middle text-foreground">
                      <div className="font-medium leading-snug">{row.history}</div>
                      {row.memo && (
                        <div className="mt-0.5 text-[11px] text-muted-foreground">{row.memo}</div>
                      )}
                    </td>

                    {/* Column 4: Descrição C/P */}
                    <td className="px-3 py-2 align-middle text-muted-foreground">
                      {row.counterpartDescription}
                    </td>

                    {/* Column 5: Valor D/C */}
                    <td
                      className={`px-3 py-2 text-right align-middle font-mono font-medium tabular-nums ${
                        row.side === "D" ? "text-foreground" : "text-muted-foreground"
                      }`}
                    >
                      {formatMovementDcCents(row.amountCents, row.side)}
                    </td>

                    {/* Column 6: Saldo D/C (true full-period running balance) */}
                    <td className="px-3 py-2 text-right align-middle font-mono font-medium text-foreground tabular-nums">
                      {formatDcCents(row.runningBalanceCents)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
