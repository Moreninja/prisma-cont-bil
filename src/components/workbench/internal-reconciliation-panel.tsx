import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCheck, History, Link2, Sparkles, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { ledger as buildLedger, sum } from "@/lib/books";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { formatDate, friendlyError } from "@/lib/format";
import {
  buildInternalReconciliationItems,
  collectActiveInternalMatchedLineIds,
  parseInternalMatchGroups,
  suggestExactOneToOneInternalMatches,
  validateInternalReconciliationSelection,
  type InternalLedgerItem,
  type InternalMatchGroup,
  type InternalMatchSuggestion,
} from "@/lib/internal-reconciliation";
import { patchAutoReconcileResultInCache } from "@/lib/query-cache-patch";
import {
  runInternalAccountReconciliation,
  undoInternalAccountReconciliation,
} from "@/integrations/firebase/internal-reconciliation";
import {
  useJournalEntriesInRange,
  useJournalEntryLinesByAccount,
  useJournalEntryLinesByEntryIds,
} from "@/hooks/use-financeiro";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConfirmDialog } from "./confirm-dialog";
import { money, type Books } from "./shared";

type InternalTab = "pending" | "reconciled" | "history";

export function InternalReconciliationPanel({
  x,
  accountRows,
  selectedAccountId,
  onSelectAccountId,
}: {
  x: Books;
  accountRows: readonly Books["trial"][number][];
  selectedAccountId: string;
  onSelectAccountId: (accountId: string) => void;
}) {
  const closedUntil = x.byId.get("period")?.date ?? "";
  const queryClient = useQueryClient();
  const [subTab, setSubTab] = useState<InternalTab>("pending");
  const [selectedDebitIds, setSelectedDebitIds] = useState<string[]>([]);
  const [selectedCreditIds, setSelectedCreditIds] = useState<string[]>([]);
  const [debitSearch, setDebitSearch] = useState("");
  const [creditSearch, setCreditSearch] = useState("");
  const [groupSearch, setGroupSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [confirmSuggestion, setConfirmSuggestion] = useState<InternalMatchSuggestion | null>(null);
  const [undoTarget, setUndoTarget] = useState<InternalMatchGroup | null>(null);

  const selectedRow = useMemo(
    () => accountRows.find((r) => r.account.id === selectedAccountId) ?? null,
    [accountRows, selectedAccountId],
  );

  const selectedAccountLabel = selectedRow
    ? `${selectedRow.account.code} · ${selectedRow.account.description}`
    : "";

  const rangeScope = useMemo(() => ({ startDate: x.start, endDate: x.end }), [x.start, x.end]);
  const hasSelectedAccount = Boolean(selectedRow);

  const entriesQuery = useJournalEntriesInRange(x.e, rangeScope, {
    enabled: hasSelectedAccount,
  });
  const accountLinesQuery = useJournalEntryLinesByAccount(x.e, selectedAccountId, {
    enabled: hasSelectedAccount,
  });

  const periodBuilt = useMemo(
    () => buildLedger(entriesQuery.data ?? [], accountLinesQuery.data ?? []),
    [entriesQuery.data, accountLinesQuery.data],
  );

  const periodEntryIds = useMemo(() => {
    if (!selectedAccountId) return [];
    return [
      ...new Set(
        periodBuilt.rows
          .filter((r) => r.account_id === selectedAccountId && r.date >= x.start && r.date <= x.end)
          .map((r) => r.entry_id),
      ),
    ];
  }, [periodBuilt.rows, selectedAccountId, x.start, x.end]);

  const counterpartLinesQuery = useJournalEntryLinesByEntryIds(x.e, periodEntryIds, {
    enabled: hasSelectedAccount && periodEntryIds.length > 0,
  });

  const counterpartsByEntryId = useMemo(() => {
    const sourceLines = counterpartLinesQuery.data ?? [];
    const labelsByEntry = new Map<string, string[]>();
    const seenByEntry = new Map<string, Set<string>>();

    for (const line of sourceLines) {
      if (line.account_id === selectedAccountId) continue;
      let seen = seenByEntry.get(line.entry_id);
      if (!seen) {
        seen = new Set<string>();
        seenByEntry.set(line.entry_id, seen);
      }
      if (seen.has(line.account_id)) continue;
      seen.add(line.account_id);
      const acc = x.accountById.get(line.account_id);
      const label = acc ? `${acc.code} ${acc.description}` : line.account_id;
      const list = labelsByEntry.get(line.entry_id) ?? [];
      list.push(label);
      labelsByEntry.set(line.entry_id, list);
    }

    const out = new Map<string, string>();
    for (const [eid, labels] of labelsByEntry.entries()) {
      out.set(
        eid,
        labels.length <= 2
          ? labels.join(", ")
          : `${labels.slice(0, 2).join(", ")} (+${labels.length - 2})`,
      );
    }
    return out;
  }, [counterpartLinesQuery.data, selectedAccountId, x.accountById]);

  const allGroupsForAccount = useMemo(
    () => parseInternalMatchGroups(x.items, selectedAccountId || undefined),
    [x.items, selectedAccountId],
  );
  const activeGroups = useMemo(
    () => allGroupsForAccount.filter((g) => !g.undone),
    [allGroupsForAccount],
  );
  const usedLineIds = useMemo(
    () => collectActiveInternalMatchedLineIds(x.items, selectedAccountId || undefined),
    [x.items, selectedAccountId],
  );

  const allLinesById = useMemo(
    () => new Map(periodBuilt.rows.map((r) => [r.id, r])),
    [periodBuilt.rows],
  );

  const { debits, credits } = useMemo(() => {
    if (!selectedAccountId) return { debits: [], credits: [] };
    return buildInternalReconciliationItems({
      accountId: selectedAccountId,
      rows: periodBuilt.rows,
      periodStart: x.start,
      periodEnd: x.end,
      usedLineIds,
      counterpartsByEntryId,
    });
  }, [selectedAccountId, periodBuilt.rows, x.start, x.end, usedLineIds, counterpartsByEntryId]);

  const debitById = useMemo(() => new Map(debits.map((d) => [d.id, d])), [debits]);
  const creditById = useMemo(() => new Map(credits.map((c) => [c.id, c])), [credits]);

  const activeDebitIds = useMemo(
    () => selectedDebitIds.filter((id) => debitById.has(id)),
    [selectedDebitIds, debitById],
  );
  const activeCreditIds = useMemo(
    () => selectedCreditIds.filter((id) => creditById.has(id)),
    [selectedCreditIds, creditById],
  );

  const selectedDebits = useMemo(
    () => activeDebitIds.map((id) => debitById.get(id)!),
    [activeDebitIds, debitById],
  );
  const selectedCredits = useMemo(
    () => activeCreditIds.map((id) => creditById.get(id)!),
    [activeCreditIds, creditById],
  );

  const validation = useMemo(
    () =>
      validateInternalReconciliationSelection({
        accountId: selectedAccountId,
        debits: selectedDebits,
        credits: selectedCredits,
        usedLineIds,
        closedUntil,
      }),
    [selectedAccountId, selectedDebits, selectedCredits, usedLineIds, closedUntil],
  );

  const suggestions = useMemo(
    () =>
      suggestExactOneToOneInternalMatches({
        debits,
        credits,
        closedUntil,
      }),
    [debits, credits, closedUntil],
  );

  const compiledDebitQuery = useMemo(() => compileSearchQuery(debitSearch), [debitSearch]);
  const compiledCreditQuery = useMemo(() => compileSearchQuery(creditSearch), [creditSearch]);
  const compiledGroupQuery = useMemo(() => compileSearchQuery(groupSearch), [groupSearch]);

  const visibleDebits = useMemo(() => {
    if (!compiledDebitQuery.raw) return debits;
    return debits.filter((d) =>
      matchesSearchQuery(compiledDebitQuery, {
        text: `${formatDate(d.date)} ${d.description} ${d.memo ?? ""} ${d.counterpartLabel}`,
        debitCents: [d.amountCents],
        signedCents: [d.amountCents],
      }),
    );
  }, [debits, compiledDebitQuery]);

  const visibleCredits = useMemo(() => {
    if (!compiledCreditQuery.raw) return credits;
    return credits.filter((c) =>
      matchesSearchQuery(compiledCreditQuery, {
        text: `${formatDate(c.date)} ${c.description} ${c.memo ?? ""} ${c.counterpartLabel}`,
        creditCents: [c.amountCents],
        signedCents: [-c.amountCents],
      }),
    );
  }, [credits, compiledCreditQuery]);

  const filterGroups = (groups: readonly InternalMatchGroup[]) => {
    if (!compiledGroupQuery.raw) return groups;
    return groups.filter((g) => {
      const lineDetails = [...g.debitIds, ...g.creditIds]
        .map((id) => {
          const row = allLinesById.get(id);
          if (!row) return id;
          return `${formatDate(row.date)} ${row.entry.description} ${row.memo ?? ""} ${counterpartsByEntryId.get(row.entry_id) ?? ""}`;
        })
        .join(" ");
      return matchesSearchQuery(compiledGroupQuery, {
        text: `${formatDate(g.date)} ${g.accountName} ${g.mode === "suggested" ? "sugerida" : "manual"} ${g.undone ? "desfeita" : "ativa"} ${lineDetails}`,
        unsignedCents: [g.amountCents],
      });
    });
  };

  const visibleActiveGroups = useMemo(
    () => filterGroups(activeGroups),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeGroups, compiledGroupQuery, allLinesById, counterpartsByEntryId],
  );
  const visibleHistoryGroups = useMemo(
    () => filterGroups(allGroupsForAccount),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allGroupsForAccount, compiledGroupQuery, allLinesById, counterpartsByEntryId],
  );

  const pendingDebitTotal = useMemo(() => sum(debits, (d) => d.amountCents), [debits]);
  const pendingCreditTotal = useMemo(() => sum(credits, (c) => c.amountCents), [credits]);
  const pendingNet = pendingDebitTotal - pendingCreditTotal;

  const isLoadingAccountData =
    hasSelectedAccount && (entriesQuery.isPending || accountLinesQuery.isPending);

  const toggleId = (list: string[], setter: (next: string[]) => void, id: string) => {
    setter(list.includes(id) ? list.filter((xId) => xId !== id) : [...list, id]);
  };

  const handleConfirmMatch = async (
    targetDebits: readonly InternalLedgerItem[],
    targetCredits: readonly InternalLedgerItem[],
    mode: "manual" | "suggested",
  ) => {
    if (!x.canEdit) {
      toast.error("Você não tem permissão para editar esta entidade.");
      return;
    }
    if (!selectedRow) return;
    setBusy(true);
    try {
      const res = await runInternalAccountReconciliation({
        entityId: x.e,
        ownerId: x.u,
        accountId: selectedRow.account.id,
        accountLabel: selectedAccountLabel,
        debits: targetDebits,
        credits: targetCredits,
        usedLineIds,
        closedUntil,
        mode,
      });
      patchAutoReconcileResultInCache(queryClient, x.e, {
        controls: res.patchedControls,
        financialStatusUpdates: [],
      });
      const matchedDebitSet = new Set(targetDebits.map((d) => d.id));
      const matchedCreditSet = new Set(targetCredits.map((c) => c.id));
      setSelectedDebitIds((prev) => prev.filter((id) => !matchedDebitSet.has(id)));
      setSelectedCreditIds((prev) => prev.filter((id) => !matchedCreditSet.has(id)));
      setConfirmSuggestion(null);
      toast.success(
        `Conciliação interna concluída (${targetDebits.length}D × ${targetCredits.length}C · ${money(res.matchControl.amount)}).`,
      );
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível concluir a conciliação interna."));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmUndo = async () => {
    if (!undoTarget) return;
    if (!x.canEdit) {
      toast.error("Você não tem permissão para editar esta entidade.");
      return;
    }
    setBusy(true);
    try {
      const res = await undoInternalAccountReconciliation({
        entityId: x.e,
        ownerId: x.u,
        group: undoTarget,
        closedUntil,
      });
      patchAutoReconcileResultInCache(queryClient, x.e, {
        controls: res.patchedControls,
        financialStatusUpdates: [],
      });
      setUndoTarget(null);
      toast.success("Conciliação interna desfeita. As partidas voltaram para Pendentes.");
    } catch (err) {
      toast.error(friendlyError(err, "Não foi possível desfazer a conciliação interna."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header controls: Account selector + summary + sub-tabs */}
      <div className="rounded-2xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-end gap-3 flex-1 min-w-[260px]">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground min-w-[280px] flex-1 max-w-xl">
              Conta contábil (mesma conta: Débito × Crédito)
              <select
                aria-label="Conta para conciliação interna"
                value={selectedAccountId}
                onChange={(e) => {
                  onSelectAccountId(e.target.value);
                  setSelectedDebitIds([]);
                  setSelectedCreditIds([]);
                  setDebitSearch("");
                  setCreditSearch("");
                }}
                className="h-9 rounded-lg border border-border bg-background px-2.5 text-sm font-normal text-foreground"
              >
                <option value="">Selecione uma conta analítica…</option>
                {accountRows.map((r) => (
                  <option key={r.account.id} value={r.account.id}>
                    {r.account.code} · {r.account.description} (Saldo: {money(r.balance)})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSubTab("pending")}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === "pending"
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-foreground hover:bg-muted"
              }`}
            >
              Pendentes ({debits.length}D / {credits.length}C)
            </button>
            <button
              type="button"
              onClick={() => setSubTab("reconciled")}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === "reconciled"
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-foreground hover:bg-muted"
              }`}
            >
              Conciliados ({activeGroups.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab("history")}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === "history"
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-foreground hover:bg-muted"
              }`}
            >
              <History className="size-3.5" />
              Histórico ({allGroupsForAccount.length})
            </button>
          </div>
        </div>

        <p className="text-xs text-muted-foreground">
          Casa partidas de <strong>débito e crédito dentro da mesma conta</strong> estritamente no
          período filtrado ({formatDate(x.start)} a {formatDate(x.end)}), sem criar estorno nem
          alterar saldos contábeis. Permite 1:1 e múltiplos (1:N / N:M) com diferença exata de R$
          0,00.
        </p>

        {selectedRow && (
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 pt-1">
            <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Débitos pendentes</div>
              <div className="font-semibold tabular-nums text-foreground">
                {money(pendingDebitTotal)}{" "}
                <span className="text-xs font-normal text-muted-foreground">({debits.length})</span>
              </div>
            </div>
            <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Créditos pendentes</div>
              <div className="font-semibold tabular-nums text-foreground">
                {money(pendingCreditTotal)}{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  ({credits.length})
                </span>
              </div>
            </div>
            <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Saldo pendente (D − C)</div>
              <div className="font-semibold tabular-nums text-foreground">{money(pendingNet)}</div>
            </div>
            <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">Conciliados na conta</div>
              <div className="font-semibold tabular-nums text-foreground">
                {activeGroups.length} grupo(s) · {money(sum(activeGroups, (g) => g.amountCents))}
              </div>
            </div>
          </div>
        )}
      </div>

      {!selectedRow && subTab === "pending" && (
        <div className="rounded-2xl border border-dashed border-border/80 bg-card/60 p-8 text-center text-sm text-muted-foreground">
          Selecione uma conta contábil acima para visualizar e conciliar débitos e créditos da
          própria conta no período filtrado.
        </div>
      )}

      {selectedRow && isLoadingAccountData && subTab === "pending" && (
        <p role="status" className="text-xs text-muted-foreground">
          Carregando partidas da conta…
        </p>
      )}

      {selectedRow && !isLoadingAccountData && subTab === "pending" && (
        <>
          {/* Selection & Match Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/80 bg-card px-4 py-3 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <div>
                <span className="text-muted-foreground">Débitos:</span>{" "}
                <strong className="tabular-nums text-foreground">
                  {money(validation.debitTotalCents)}
                </strong>{" "}
                <span className="text-muted-foreground">({selectedDebits.length})</span>
              </div>
              <div>
                <span className="text-muted-foreground">Créditos:</span>{" "}
                <strong className="tabular-nums text-foreground">
                  {money(validation.creditTotalCents)}
                </strong>{" "}
                <span className="text-muted-foreground">({selectedCredits.length})</span>
              </div>
              <div>
                <span className="text-muted-foreground">Diferença:</span>{" "}
                <strong
                  className={`tabular-nums ${
                    validation.ok
                      ? "text-emerald-600 dark:text-emerald-400"
                      : validation.diffCents !== 0
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-foreground"
                  }`}
                >
                  {money(validation.diffCents)}
                </strong>
              </div>
              {!validation.ok &&
                (selectedDebits.length > 0 || selectedCredits.length > 0) &&
                validation.error && (
                  <span className="text-amber-700 dark:text-amber-400">{validation.error}</span>
                )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy || suggestions.length === 0}
                onClick={() => setSuggestionsOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
              >
                <Sparkles className="size-3.5" />
                Sugerir pares 1:1 ({suggestions.length})
              </button>
              {(activeDebitIds.length > 0 || activeCreditIds.length > 0) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setSelectedDebitIds([]);
                    setSelectedCreditIds([]);
                  }}
                  className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                >
                  Limpar seleção
                </button>
              )}
              <button
                type="button"
                disabled={busy || !x.canEdit || !validation.ok}
                onClick={() => void handleConfirmMatch(selectedDebits, selectedCredits, "manual")}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                <CheckCheck className="size-3.5" />
                Conciliar selecionados
              </button>
            </div>
          </div>

          {/* Side-by-side Debits x Credits */}
          <div className="grid gap-4 lg:grid-cols-2">
            {/* Left: Debits */}
            <div className="flex flex-col rounded-2xl border border-border/80 bg-card p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  Débitos em aberto ({visibleDebits.length}
                  {visibleDebits.length !== debits.length ? ` de ${debits.length}` : ""})
                </h3>
                <span className="text-xs font-medium tabular-nums text-muted-foreground">
                  {money(sum(visibleDebits, (d) => d.amountCents))}
                </span>
              </div>
              <input
                type="search"
                aria-label="Buscar débitos"
                placeholder="Buscar débito por histórico, contrapartida ou valor (ex.: 4.000,00)..."
                value={debitSearch}
                onChange={(e) => setDebitSearch(e.target.value)}
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs"
              />
              <div className="max-h-[28rem] overflow-y-auto rounded-xl border border-border/70 bg-background/30 divide-y divide-border/55">
                {visibleDebits.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    Nenhum débito pendente encontrado neste período.
                  </div>
                ) : (
                  visibleDebits.map((item) => {
                    const checked = activeDebitIds.includes(item.id);
                    const isClosed = Boolean(closedUntil && item.date <= closedUntil);
                    return (
                      <label
                        key={item.id}
                        className={`flex items-start gap-2.5 px-3 py-2.5 text-xs transition-colors cursor-pointer ${
                          checked ? "bg-primary/5" : "hover:bg-muted/40"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy || isClosed}
                          onChange={() => toggleId(activeDebitIds, setSelectedDebitIds, item.id)}
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground truncate">
                              {item.description}
                            </span>
                            <span className="shrink-0 font-semibold tabular-nums text-foreground">
                              {money(item.amountCents)} D
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                            <span>{formatDate(item.date)}</span>
                            <span>·</span>
                            <span className="truncate">Contrapartida: {item.counterpartLabel}</span>
                            {item.memo && (
                              <>
                                <span>·</span>
                                <span className="truncate">{item.memo}</span>
                              </>
                            )}
                            {isClosed && (
                              <span className="text-amber-600 dark:text-amber-400">
                                (Período fechado)
                              </span>
                            )}
                            <Link
                              to="/lancamentos"
                              search={{ entryId: item.entryId }}
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-0.5 text-primary hover:underline ml-auto"
                            >
                              <Link2 className="size-3" />
                              Abrir
                            </Link>
                          </div>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right: Credits */}
            <div className="flex flex-col rounded-2xl border border-border/80 bg-card p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  Créditos em aberto ({visibleCredits.length}
                  {visibleCredits.length !== credits.length ? ` de ${credits.length}` : ""})
                </h3>
                <span className="text-xs font-medium tabular-nums text-muted-foreground">
                  {money(sum(visibleCredits, (c) => c.amountCents))}
                </span>
              </div>
              <input
                type="search"
                aria-label="Buscar créditos"
                placeholder="Buscar crédito por histórico, contrapartida ou valor (ex.: 4.000,00)..."
                value={creditSearch}
                onChange={(e) => setCreditSearch(e.target.value)}
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs"
              />
              <div className="max-h-[28rem] overflow-y-auto rounded-xl border border-border/70 bg-background/30 divide-y divide-border/55">
                {visibleCredits.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    Nenhum crédito pendente encontrado neste período.
                  </div>
                ) : (
                  visibleCredits.map((item) => {
                    const checked = activeCreditIds.includes(item.id);
                    const isClosed = Boolean(closedUntil && item.date <= closedUntil);
                    return (
                      <label
                        key={item.id}
                        className={`flex items-start gap-2.5 px-3 py-2.5 text-xs transition-colors cursor-pointer ${
                          checked ? "bg-primary/5" : "hover:bg-muted/40"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy || isClosed}
                          onChange={() => toggleId(activeCreditIds, setSelectedCreditIds, item.id)}
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground truncate">
                              {item.description}
                            </span>
                            <span className="shrink-0 font-semibold tabular-nums text-foreground">
                              {money(item.amountCents)} C
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                            <span>{formatDate(item.date)}</span>
                            <span>·</span>
                            <span className="truncate">Contrapartida: {item.counterpartLabel}</span>
                            {item.memo && (
                              <>
                                <span>·</span>
                                <span className="truncate">{item.memo}</span>
                              </>
                            )}
                            {isClosed && (
                              <span className="text-amber-600 dark:text-amber-400">
                                (Período fechado)
                              </span>
                            )}
                            <Link
                              to="/lancamentos"
                              search={{ entryId: item.entryId }}
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-0.5 text-primary hover:underline ml-auto"
                            >
                              <Link2 className="size-3" />
                              Abrir
                            </Link>
                          </div>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {/* Reconciled / History Tabs */}
      {(subTab === "reconciled" || subTab === "history") && (
        <div className="rounded-2xl border border-border/80 bg-card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {subTab === "reconciled"
                  ? "Conciliações internas ativas"
                  : "Histórico de conciliações internas (ativas e desfeitas)"}
              </h3>
              <p className="text-xs text-muted-foreground">
                Todos os eventos de conciliar e desfazer também ficam gravados em{" "}
                <Link to="/historico" className="text-primary hover:underline">
                  Auditoria
                </Link>
                .
              </p>
            </div>
            <input
              type="search"
              aria-label="Buscar conciliações internas"
              placeholder="Buscar por conta, histórico ou valor (ex.: 4.000,00)..."
              value={groupSearch}
              onChange={(e) => setGroupSearch(e.target.value)}
              className="h-8 w-full sm:w-72 rounded-lg border border-border bg-background px-2.5 text-xs"
            />
          </div>

          {(subTab === "reconciled" ? visibleActiveGroups : visibleHistoryGroups).length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 p-6 text-center text-xs text-muted-foreground">
              {subTab === "reconciled"
                ? "Nenhuma conciliação interna ativa encontrada."
                : "Nenhum registro de conciliação interna encontrado."}
            </div>
          ) : (
            <div className="space-y-2.5">
              {(subTab === "reconciled" ? visibleActiveGroups : visibleHistoryGroups).map((g) => {
                const isClosed = Boolean(closedUntil && g.date <= closedUntil);
                return (
                  <div
                    key={g.id}
                    className={`rounded-xl border p-3 text-xs space-y-2 ${
                      g.undone
                        ? "border-border/60 bg-muted/25 opacity-80"
                        : "border-border/80 bg-background/50"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-foreground">{g.accountName}</span>
                        <span className="text-muted-foreground">· {formatDate(g.date)}</span>
                        <span className="font-semibold tabular-nums text-foreground">
                          {money(g.amountCents)}
                        </span>
                        <span className="text-muted-foreground">
                          ({g.debitIds.length}D × {g.creditIds.length}C ·{" "}
                          {g.mode === "suggested" ? "Sugerida" : "Manual"})
                        </span>
                        {g.undone ? (
                          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            Desfeita
                          </span>
                        ) : (
                          <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            Ativa
                          </span>
                        )}
                      </div>

                      {!g.undone && (
                        <button
                          type="button"
                          disabled={busy || !x.canEdit || isClosed}
                          onClick={() => setUndoTarget(g)}
                          title={
                            isClosed
                              ? `Período fechado até ${formatDate(closedUntil)}`
                              : "Desfazer esta conciliação interna (sem estorno)"
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
                        >
                          <Undo2 className="size-3.5" />
                          Desfazer conciliação
                        </button>
                      )}
                    </div>

                    <div className="grid gap-2 md:grid-cols-2 pt-1 border-t border-border/50">
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          Débitos ({g.debitIds.length})
                        </div>
                        {g.debitIds.map((id) => {
                          const line = allLinesById.get(id);
                          return (
                            <div
                              key={id}
                              className="flex items-center justify-between gap-2 text-[11px]"
                            >
                              <span className="truncate text-foreground">
                                {line
                                  ? `${formatDate(line.date)} · ${line.entry.description}`
                                  : `Partida ${id}`}
                              </span>
                              <span className="shrink-0 tabular-nums text-muted-foreground">
                                {line ? `${money(line.debit)} D` : ""}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          Créditos ({g.creditIds.length})
                        </div>
                        {g.creditIds.map((id) => {
                          const line = allLinesById.get(id);
                          return (
                            <div
                              key={id}
                              className="flex items-center justify-between gap-2 text-[11px]"
                            >
                              <span className="truncate text-foreground">
                                {line
                                  ? `${formatDate(line.date)} · ${line.entry.description}`
                                  : `Partida ${id}`}
                              </span>
                              <span className="shrink-0 tabular-nums text-muted-foreground">
                                {line ? `${money(line.credit)} C` : ""}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 1:1 Suggestions Modal (always explicit confirmation) */}
      <Dialog open={suggestionsOpen} onOpenChange={setSuggestionsOpen}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Sugestões de conciliação interna (1:1 exato)</DialogTitle>
            <DialogDescription>
              Pares de débito e crédito de mesmo valor exato dentro de {selectedAccountLabel} no
              período filtrado. Nenhuma conciliação é gravada sem sua confirmação.
            </DialogDescription>
          </DialogHeader>

          {suggestions.length === 0 ? (
            <p className="text-xs text-muted-foreground py-4">
              Nenhum par 1:1 exato disponível neste período.
            </p>
          ) : (
            <div className="space-y-2">
              {suggestions.map((sug) => (
                <div
                  key={`${sug.debit.id}_${sug.credit.id}`}
                  className="rounded-xl border border-border/80 bg-background/60 p-3 text-xs space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold tabular-nums text-foreground">
                      {money(sug.amountCents)}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {sug.daysDiff === 0 ? "Mesma data" : `${sug.daysDiff} dia(s) de diferença`}
                    </span>
                    <div className="flex items-center gap-1.5 ml-auto">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDebitIds([sug.debit.id]);
                          setSelectedCreditIds([sug.credit.id]);
                          setSuggestionsOpen(false);
                        }}
                        className="rounded-lg border border-border bg-background px-2.5 py-1 text-xs hover:bg-muted"
                      >
                        Selecionar na tela
                      </button>
                      <button
                        type="button"
                        disabled={busy || !x.canEdit}
                        onClick={() => setConfirmSuggestion(sug)}
                        className="rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                      >
                        Conciliar par
                      </button>
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2 text-[11px] text-muted-foreground">
                    <div>
                      <strong className="text-foreground">Débito:</strong>{" "}
                      {formatDate(sug.debit.date)} · {sug.debit.description} (
                      {sug.debit.counterpartLabel})
                    </div>
                    <div>
                      <strong className="text-foreground">Crédito:</strong>{" "}
                      {formatDate(sug.credit.date)} · {sug.credit.description} (
                      {sug.credit.counterpartLabel})
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Explicit Confirmation Dialog for Suggested 1:1 Pair */}
      <ConfirmDialog
        open={Boolean(confirmSuggestion)}
        title="Confirmar conciliação interna do par 1:1?"
        description={
          confirmSuggestion
            ? `Conciliar o débito de ${formatDate(confirmSuggestion.debit.date)} (${confirmSuggestion.debit.description}) com o crédito de ${formatDate(confirmSuggestion.credit.date)} (${confirmSuggestion.credit.description}) no valor de ${money(confirmSuggestion.amountCents)} em ${selectedAccountLabel}. Nenhum estorno ou alteração de lançamento será criado.`
            : ""
        }
        confirmLabel="Confirmar conciliação"
        busy={busy}
        onCancel={() => setConfirmSuggestion(null)}
        onConfirm={() => {
          if (!confirmSuggestion) return;
          void handleConfirmMatch(
            [confirmSuggestion.debit],
            [confirmSuggestion.credit],
            "suggested",
          );
        }}
      />

      {/* Explicit Confirmation Dialog for Undo */}
      <ConfirmDialog
        open={Boolean(undoTarget)}
        title="Desfazer conciliação interna?"
        description={
          undoTarget
            ? `Desfazer o vínculo interno de ${money(undoTarget.amountCents)} em ${undoTarget.accountName} (${undoTarget.debitIds.length}D × ${undoTarget.creditIds.length}C)? As partidas voltarão para Pendentes, o evento ficará registrado na Auditoria e nenhum estorno ou alteração de lançamento será gerado.`
            : ""
        }
        confirmLabel="Desfazer conciliação"
        busy={busy}
        onCancel={() => setUndoTarget(null)}
        onConfirm={() => void handleConfirmUndo()}
      />
    </div>
  );
}
