import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  ArrowLeft,
  BookOpenCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  Landmark,
  Link2,
  Loader2,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { AccountCombobox } from "@/components/account-combobox";
import { QueryErrorState } from "@/components/query-error-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  useJournalEntriesInRange,
  useJournalEntryLinesByAccount,
  useJournalEntryLinesByEntryIds,
} from "@/hooks/use-financeiro";
import { compareCodes } from "@/lib/accounts";
import { isValidIsoDate, iso, month } from "@/lib/books";
import { formatDate } from "@/lib/format";
import {
  buildGeneralLedgerSections,
  filterGeneralLedgerRows,
  formatDcCents,
  formatMovementDcCents,
  readSavedGeneralSelection,
  resolveDescendantAnalyticAccounts,
  validateGeneralReconciliationSelection,
  writeSavedGeneralSelection,
  type GeneralLedgerAccountSection,
  type GeneralReconciliationSelection,
  type GeneralReconciliationStatusFilter,
} from "@/lib/general-ledger-reconciliation";
import type { Books } from "./model";

export interface GeneralLedgerReconciliationProps {
  x: Books;
  onOpenInternalReconciliation: (accountId: string) => void;
  onOpenBalanceCheck?: ((accountId: string) => void) | undefined;
}

export function GeneralLedgerReconciliation({
  x,
  onOpenInternalReconciliation,
  onOpenBalanceCheck,
}: GeneralLedgerReconciliationProps) {
  const savedInitial = useMemo(() => readSavedGeneralSelection(x.u, x.e), [x.u, x.e]);

  const [stage, setStage] = useState<"select" | "view">("select");
  const [draftStart, setDraftStart] = useState<string>(() => savedInitial?.start ?? x.start);
  const [draftEnd, setDraftEnd] = useState<string>(() => savedInitial?.end ?? x.end);
  const [draftAccountId, setDraftAccountId] = useState<string>(() => savedInitial?.accountId ?? "");
  const [validationError, setValidationError] = useState<string | null>(null);

  const [activeSelection, setActiveSelection] = useState<GeneralReconciliationSelection | null>(
    null,
  );
  const [includeZeroAccounts, setIncludeZeroAccounts] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<GeneralReconciliationStatusFilter>("all");

  // Keep draft dates aligned if global period changes while still on the selection screen with no manual override
  useEffect(() => {
    if (stage === "view" && activeSelection) {
      // If user changed period via the top Workbench PeriodFilterBar while viewing, keep active selection synced
      if (x.start !== activeSelection.start || x.end !== activeSelection.end) {
        const next: GeneralReconciliationSelection = {
          start: x.start,
          end: x.end,
          accountId: activeSelection.accountId,
        };
        setActiveSelection(next);
        setDraftStart(x.start);
        setDraftEnd(x.end);
        writeSavedGeneralSelection(x.u, x.e, next);
      }
    }
  }, [x.start, x.end, stage, activeSelection, x.u, x.e]);

  const selectableAccounts = useMemo(
    () => [...x.accounts].sort((a, b) => compareCodes(a.code, b.code)),
    [x.accounts],
  );

  const selectedDraftAccount = useMemo(
    () => selectableAccounts.find((a) => a.id === draftAccountId) ?? null,
    [selectableAccounts, draftAccountId],
  );

  const draftDescendantCount = useMemo(() => {
    if (!selectedDraftAccount || selectedDraftAccount.account_type !== "synthetic") return 0;
    return resolveDescendantAnalyticAccounts(selectedDraftAccount.id, x.accounts).length;
  }, [selectedDraftAccount, x.accounts]);

  function applyQuickPreset(preset: "thisMonth" | "lastMonth" | "ytd") {
    const today = iso();
    if (preset === "thisMonth") {
      setDraftStart(today.slice(0, 7) + "-01");
      setDraftEnd(month(today, 0, 31));
    } else if (preset === "lastMonth") {
      const prevEnd = month(today, -1, 31);
      setDraftStart(prevEnd.slice(0, 7) + "-01");
      setDraftEnd(prevEnd);
    } else {
      setDraftStart(today.slice(0, 4) + "-01-01");
      setDraftEnd(today);
    }
    setValidationError(null);
  }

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

    // Sync Workbench period so x.trial opening balances match the chosen period exactly
    if (x.start !== candidate.start) x.setStart(candidate.start);
    if (x.end !== candidate.end) x.setEnd(candidate.end);

    writeSavedGeneralSelection(x.u, x.e, candidate);
    setActiveSelection(candidate);
    setSearch("");
    setStatusFilter("all");
    setIncludeZeroAccounts(false);
    setStage("view");
  }

  // On-demand queries ONLY when viewing an active selection
  const viewStart = activeSelection?.start ?? x.start;
  const viewEnd = activeSelection?.end ?? x.end;
  const viewAccountId = activeSelection?.accountId ?? "";
  const isViewing = stage === "view" && Boolean(activeSelection);

  const activeAccount = useMemo(
    () => (viewAccountId ? (x.accountById.get(viewAccountId) ?? null) : null),
    [viewAccountId, x.accountById],
  );
  const isSingleAnalytic = activeAccount?.account_type === "analytic";

  const rangeScope = useMemo(
    () => ({ startDate: viewStart, endDate: viewEnd }),
    [viewStart, viewEnd],
  );

  const entriesQuery = useJournalEntriesInRange(x.e, rangeScope, {
    enabled: isViewing && isValidIsoDate(viewStart) && isValidIsoDate(viewEnd),
  });

  const singleAccountLinesQuery = useJournalEntryLinesByAccount(x.e, viewAccountId, {
    enabled: isViewing && Boolean(isSingleAnalytic) && Boolean(viewAccountId),
  });

  const periodEntryIds = useMemo(() => {
    if (!isViewing) return [];
    const entries = entriesQuery.data ?? [];
    if (isSingleAnalytic) {
      const accountEntryIds = new Set((singleAccountLinesQuery.data ?? []).map((l) => l.entry_id));
      return entries.filter((e) => accountEntryIds.has(e.id)).map((e) => e.id);
    }
    return entries.map((e) => e.id);
  }, [isViewing, isSingleAnalytic, entriesQuery.data, singleAccountLinesQuery.data]);

  const entryLinesQuery = useJournalEntryLinesByEntryIds(x.e, periodEntryIds, {
    enabled: isViewing && periodEntryIds.length > 0,
  });

  const ledgerLoading =
    isViewing &&
    (entriesQuery.isPending ||
      (isSingleAnalytic && singleAccountLinesQuery.isPending) ||
      (periodEntryIds.length > 0 && entryLinesQuery.isPending));

  const ledgerError =
    isViewing &&
    (entriesQuery.isError || singleAccountLinesQuery.isError || entryLinesQuery.isError)
      ? (entriesQuery.error ?? singleAccountLinesQuery.error ?? entryLinesQuery.error)
      : null;

  const mergedLines = useMemo(() => {
    if (!isViewing) return [];
    const byId = new Map<
      string,
      typeof entryLinesQuery.data extends readonly (infer T)[] | undefined ? T : never
    >();
    for (const l of singleAccountLinesQuery.data ?? []) byId.set(l.id, l);
    for (const l of entryLinesQuery.data ?? []) byId.set(l.id, l);
    return [...byId.values()];
  }, [isViewing, singleAccountLinesQuery.data, entryLinesQuery.data]);

  const builtView = useMemo(() => {
    if (!isViewing || !activeSelection) {
      return {
        selectedAccount: null,
        isSynthetic: false,
        sections: [] as GeneralLedgerAccountSection[],
        allSectionsCount: 0,
        hiddenZeroCount: 0,
      };
    }
    return buildGeneralLedgerSections({
      selectedAccountId: activeSelection.accountId,
      accounts: x.accounts,
      trialRows: x.trial,
      periodEntries: entriesQuery.data ?? [],
      periodLines: mergedLines,
      controls: x.items,
      start: viewStart,
      end: viewEnd,
      includeZeroAccounts,
    });
  }, [
    isViewing,
    activeSelection,
    x.accounts,
    x.trial,
    entriesQuery.data,
    mergedLines,
    x.items,
    viewStart,
    viewEnd,
    includeZeroAccounts,
  ]);

  const filteredSections = useMemo(() => {
    return builtView.sections.map((section) => ({
      section,
      visibleRows: filterGeneralLedgerRows(section.rows, search, statusFilter),
    }));
  }, [builtView.sections, search, statusFilter]);

  const hasActiveFilter = search.trim().length > 0 || statusFilter !== "all";
  const sectionsToRender = useMemo(() => {
    if (!hasActiveFilter || !builtView.isSynthetic) return filteredSections;
    return filteredSections.filter((s) => s.visibleRows.length > 0);
  }, [filteredSections, hasActiveFilter, builtView.isSynthetic]);

  // ---- STAGE 1: SELECTION SCREEN ----
  if (stage === "select") {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-5">
        <Card className="rounded-2xl border-border/80 bg-card shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
          <CardContent className="space-y-5 p-6">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-primary">
                <BookOpenCheck className="size-4" aria-hidden="true" />
                <span className="text-xs font-medium uppercase tracking-wider">
                  Conciliação Geral · Razão
                </span>
              </div>
              <h2 className="font-display text-lg font-semibold tracking-tight text-foreground">
                Selecione o período e a conta para conciliar
              </h2>
              <p className="text-xs text-muted-foreground">
                Escolha uma conta analítica para abrir diretamente seu razão com saldo correndo, ou
                uma conta sintética para abrir seções separadas por cada conta analítica filha.
              </p>
            </div>

            <form onSubmit={handleConsultSubmit} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="general-rec-start" className="text-xs font-medium">
                    Período inicial
                  </Label>
                  <Input
                    id="general-rec-start"
                    type="date"
                    value={draftStart}
                    onChange={(e) => {
                      setDraftStart(e.target.value);
                      setValidationError(null);
                    }}
                    className="h-9 tabular-nums"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="general-rec-end" className="text-xs font-medium">
                    Período final
                  </Label>
                  <Input
                    id="general-rec-end"
                    type="date"
                    value={draftEnd}
                    onChange={(e) => {
                      setDraftEnd(e.target.value);
                      setValidationError(null);
                    }}
                    className="h-9 tabular-nums"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">Atalhos:</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-[11px]"
                  onClick={() => applyQuickPreset("thisMonth")}
                >
                  Mês atual
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-[11px]"
                  onClick={() => applyQuickPreset("lastMonth")}
                >
                  Mês anterior
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-[11px]"
                  onClick={() => applyQuickPreset("ytd")}
                >
                  Ano atual
                </Button>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="general-rec-account" className="text-xs font-medium">
                  Conta contábil (sintética ou analítica)
                </Label>
                <AccountCombobox
                  id="general-rec-account"
                  ariaLabel="Selecionar conta contábil para Conciliação Geral"
                  accounts={selectableAccounts}
                  allAccountsOverride={x.accounts}
                  value={draftAccountId}
                  onValueChange={(nextId) => {
                    setDraftAccountId(nextId);
                    setValidationError(null);
                  }}
                  allowCreate={false}
                  allowSyntheticSelection={true}
                  modalTitle="Selecionar conta contábil"
                  placeholder="Selecione uma conta sintética ou analítica..."
                />
                {selectedDraftAccount && (
                  <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-muted-foreground">
                    <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                      {selectedDraftAccount.account_type === "synthetic"
                        ? "Conta sintética"
                        : "Conta analítica"}
                    </Badge>
                    {selectedDraftAccount.account_type === "synthetic" ? (
                      <span>
                        Abrirá cortes separados para até{" "}
                        <strong className="text-foreground">{draftDescendantCount}</strong> conta(s)
                        analítica(s) filha(s) com movimento ou saldo anterior.
                      </span>
                    ) : (
                      <span>Abrirá o razão individual desta conta analítica.</span>
                    )}
                  </div>
                )}
              </div>

              {validationError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
                >
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>{validationError}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-4">
                {savedInitial ? (
                  <span className="text-[11px] text-muted-foreground">
                    Última seleção restaurada automaticamente.
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    Saldo em valor absoluto com indicador D/C.
                  </span>
                )}
                <Button type="submit" size="sm" className="gap-1.5">
                  <BookOpenCheck className="size-4" aria-hidden="true" />
                  Consultar razão
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  // ---- STAGE 2: LEDGER-STYLE RECONCILIATION VIEW ----
  return (
    <div className="space-y-5">
      {/* Top context + search/filter bar */}
      <Card className="rounded-2xl border-border/80 bg-card shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 text-xs"
                onClick={() => setStage("select")}
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Alterar seleção
              </Button>
              {builtView.selectedAccount && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">
                    {builtView.selectedAccount.code}
                  </span>
                  <span className="text-sm font-semibold text-foreground">
                    {builtView.selectedAccount.description}
                  </span>
                  <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                    {builtView.isSynthetic
                      ? `Sintética · ${builtView.sections.length} de ${builtView.allSectionsCount} analítica(s)`
                      : "Analítica"}
                  </Badge>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span className="font-mono tabular-nums">
                Período: <strong className="text-foreground">{formatDate(viewStart)}</strong> a{" "}
                <strong className="text-foreground">{formatDate(viewEnd)}</strong>
              </span>
              {builtView.isSynthetic && (builtView.hiddenZeroCount > 0 || includeZeroAccounts) && (
                <label className="inline-flex cursor-pointer items-center gap-2 select-none">
                  <Switch
                    checked={includeZeroAccounts}
                    onCheckedChange={setIncludeZeroAccounts}
                    aria-label="Mostrar contas analíticas zeradas"
                  />
                  <span className="text-xs text-foreground">
                    Mostrar contas zeradas
                    {builtView.hiddenZeroCount > 0 ? ` (${builtView.hiddenZeroCount})` : ""}
                  </span>
                </label>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
            <div className="relative min-w-[240px] flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                aria-label="Buscar no razão por histórico, contrapartida ou valor exato"
                placeholder="Buscar histórico, descrição C/P ou valor exato (ex.: 4.000,00 ou 4.000,00 D)..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-9 pl-9 pr-8 text-xs"
              />
              {search && (
                <button
                  type="button"
                  aria-label="Limpar busca"
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>

            <div
              className="flex flex-wrap items-center gap-1"
              role="group"
              aria-label="Filtrar por conciliação"
            >
              {(
                [
                  { id: "all", label: "Todos" },
                  { id: "pending", label: "Pendentes" },
                  { id: "reconciled", label: "Conciliados" },
                  { id: "internal", label: "D×C" },
                  { id: "bank", label: "Bancária" },
                ] as const
              ).map((opt) => (
                <Button
                  key={opt.id}
                  type="button"
                  size="sm"
                  variant={statusFilter === opt.id ? "default" : "outline"}
                  className="h-8 px-2.5 text-xs"
                  onClick={() => setStatusFilter(opt.id)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>

          {hasActiveFilter && (
            <p className="rounded-lg border border-border/70 bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground">
              <SlidersHorizontal className="mr-1.5 inline size-3" aria-hidden="true" />
              Filtro ativo: a coluna <strong>Saldo</strong> mantém o saldo correndo contábil real de
              cada lançamento no período completo.
            </p>
          )}
        </CardContent>
      </Card>

      {/* Quick anchor navigation when synthetic has multiple analytic sections */}
      {builtView.isSynthetic && sectionsToRender.length > 1 && !ledgerLoading && !ledgerError && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">Contas analíticas:</span>
          {sectionsToRender.map(({ section }) => (
            <a
              key={section.account.id}
              href={`#ledger-sec-${section.account.id}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/60"
            >
              <span className="font-mono text-muted-foreground">{section.account.code}</span>
              <span className="max-w-[180px] truncate">{section.account.description}</span>
              <span className="tabular-nums text-muted-foreground">({section.rows.length})</span>
            </a>
          ))}
        </div>
      )}

      {ledgerLoading ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 rounded-2xl border border-border/80 bg-card py-12 text-xs text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          Carregando lançamentos do razão…
        </div>
      ) : ledgerError ? (
        <QueryErrorState
          error={ledgerError}
          title="Não foi possível carregar o razão da Conciliação Geral"
          onRetry={() => {
            void entriesQuery.refetch();
            void singleAccountLinesQuery.refetch();
            void entryLinesQuery.refetch();
          }}
        />
      ) : sectionsToRender.length === 0 ? (
        <Card className="rounded-2xl border-border/80 bg-card">
          <CardContent className="space-y-2 py-10 text-center">
            <p className="text-sm font-medium text-foreground">
              {hasActiveFilter
                ? "Nenhum lançamento corresponde aos filtros aplicados."
                : "Nenhuma conta analítica com saldo anterior ou movimentação neste período."}
            </p>
            <p className="text-xs text-muted-foreground">
              {hasActiveFilter
                ? "Limpe a busca ou altere o filtro de conciliação para ver todos os lançamentos."
                : builtView.hiddenZeroCount > 0
                  ? `Há ${builtView.hiddenZeroCount} conta(s) analítica(s) zerada(s) oculta(s). Ative "Mostrar contas zeradas" acima para visualizá-las.`
                  : "Altere o período ou escolha outra conta para consultar."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-6">
          {sectionsToRender.map(({ section, visibleRows }) => (
            <section
              key={section.account.id}
              id={`ledger-sec-${section.account.id}`}
              aria-label={`Razão da conta ${section.account.code} ${section.account.description}`}
              className="overflow-hidden rounded-2xl border border-border/80 bg-card shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
            >
              {/* Analytic section header */}
              <div className="space-y-3 border-b border-border/70 bg-muted/20 px-5 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-md bg-primary/10 px-2 py-0.5 font-mono text-xs font-semibold text-primary">
                        {section.account.code}
                      </span>
                      <h3 className="font-display text-base font-semibold tracking-tight text-foreground">
                        {section.account.description}
                      </h3>
                      <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                        {section.natureName}
                      </Badge>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      {section.rows.length}{" "}
                      {section.rows.length === 1 ? "lançamento" : "lançamentos"} no período ·{" "}
                      {section.reconciledInternalCount} D×C · {section.reconciledBankCount} bancária
                      · {section.pendingCount} pendente(s)
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 gap-1.5 text-xs"
                      onClick={() => onOpenInternalReconciliation(section.account.id)}
                    >
                      <Link2 className="size-3.5" aria-hidden="true" />
                      Conciliar D×C
                    </Button>
                    {onOpenBalanceCheck && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-8 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => onOpenBalanceCheck(section.account.id)}
                      >
                        Conferir saldo
                      </Button>
                    )}
                  </div>
                </div>

                {/* 4 Mercury-style summary KPIs */}
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-xl border border-border/70 bg-card px-3.5 py-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Saldo anterior
                    </div>
                    <div className="mt-1 font-display text-sm font-semibold tabular-nums text-foreground">
                      {formatDcCents(section.openingCents)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border/70 bg-card px-3.5 py-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Total de débitos
                    </div>
                    <div className="mt-1 font-display text-sm font-semibold tabular-nums text-foreground">
                      {formatMovementDcCents(section.periodDebitCents, "D")}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border/70 bg-card px-3.5 py-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Total de créditos
                    </div>
                    <div className="mt-1 font-display text-sm font-semibold tabular-nums text-foreground">
                      {formatMovementDcCents(section.periodCreditCents, "C")}
                    </div>
                  </div>
                  <div className="rounded-xl border border-primary/25 bg-primary/5 px-3.5 py-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">Saldo atual</div>
                    <div className="mt-1 font-display text-sm font-semibold tabular-nums text-foreground">
                      {formatDcCents(section.closingCents)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Ledger-style grid */}
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left text-xs tabular-nums">
                  <thead className="bg-muted/35 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="w-[140px] border-b border-border/60 px-4 py-2.5">
                        Conciliado
                      </th>
                      <th className="w-[96px] border-b border-border/60 px-3 py-2.5">Data</th>
                      <th className="border-b border-border/60 px-3 py-2.5">Histórico</th>
                      <th className="border-b border-border/60 px-3 py-2.5">Descrição C/P</th>
                      <th className="w-[148px] border-b border-border/60 px-3 py-2.5 text-right">
                        Valor D/C
                      </th>
                      <th className="w-[152px] border-b border-border/60 px-4 py-2.5 text-right">
                        Saldo
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {/* Mandatory first row: SALDO ANTERIOR */}
                    <tr className="bg-muted/25 font-medium">
                      <td className="px-4 py-2.5 text-muted-foreground">—</td>
                      <td className="px-3 py-2.5 font-mono text-muted-foreground">
                        {formatDate(viewStart)}
                      </td>
                      <td className="px-3 py-2.5 font-semibold tracking-wide text-foreground">
                        SALDO ANTERIOR
                      </td>
                      <td className="px-3 py-2.5 text-muted-foreground">
                        Transporte até o início do período
                      </td>
                      <td className="px-3 py-2.5 text-right text-muted-foreground">—</td>
                      <td className="px-4 py-2.5 text-right font-semibold text-foreground">
                        {formatDcCents(section.openingCents)}
                      </td>
                    </tr>

                    {section.rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-4 py-6 text-center text-xs text-muted-foreground"
                        >
                          Sem lançamentos no período para esta conta analítica.
                        </td>
                      </tr>
                    ) : visibleRows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-4 py-6 text-center text-xs text-muted-foreground"
                        >
                          Nenhum lançamento desta conta corresponde ao filtro atual.
                        </td>
                      </tr>
                    ) : (
                      visibleRows.map((row) => (
                        <tr key={row.lineId} className="transition-colors hover:bg-muted/25">
                          <td className="px-4 py-2.5 align-top">
                            {row.reconciliationStatus === "internal" ? (
                              <button
                                type="button"
                                onClick={() => onOpenInternalReconciliation(section.account.id)}
                                title="Ver na conciliação interna D×C"
                                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-400"
                              >
                                <CheckCircle2 className="size-3" aria-hidden="true" />
                                Conciliado (D×C)
                              </button>
                            ) : row.reconciliationStatus === "bank" ? (
                              <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-400">
                                <Landmark className="size-3" aria-hidden="true" />
                                Conciliado (Bancária)
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => onOpenInternalReconciliation(section.account.id)}
                                title="Abrir conciliação interna D×C para esta conta"
                                className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground"
                              >
                                <Clock className="size-3" aria-hidden="true" />
                                Pendente
                              </button>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono text-muted-foreground">
                            {formatDate(row.date)}
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="font-medium text-foreground">{row.history}</div>
                                {row.memo && (
                                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                                    {row.memo}
                                  </div>
                                )}
                              </div>
                              <Link
                                to="/lancamentos"
                                search={{ entryId: row.entryId }}
                                title="Abrir lançamento original"
                                aria-label={`Abrir lançamento ${row.history}`}
                                className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground/70 hover:bg-muted hover:text-foreground"
                              >
                                <ExternalLink className="size-3" />
                              </Link>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 align-top text-muted-foreground">
                            {row.counterpartDescription}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-medium">
                            <span
                              className={
                                row.side === "D" ? "text-foreground" : "text-muted-foreground"
                              }
                            >
                              {formatMovementDcCents(row.amountCents, row.side)}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right align-top font-semibold text-foreground">
                            {formatDcCents(row.runningBalanceCents)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
