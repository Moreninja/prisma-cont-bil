import { useState, useMemo, useRef } from "react";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEntity } from "@/hooks/use-entity";
import { usePeriod } from "@/hooks/use-period";
import { useAccounts, useBankAccounts, useCategories } from "@/hooks/use-cadastros";
import {
  financeiroKeys,
  rebuildEntityMonthlyAggregates,
  useClassificationRules,
  useFinancialSplits,
  useFinancialTransactions,
  useFinancialTransactionsScoped,
  useJournalEntries,
  useJournalEntriesInRange,
  useJournalEntryLines,
  useJournalEntryLinesByEntryIds,
  useMonthlyAggregates,
} from "@/hooks/use-financeiro";
import { useBankTransactions, useBankTransactionsScoped } from "@/hooks/use-extratos";
import {
  controls,
  listControlsByKinds,
  saveControls,
  type Control,
} from "@/integrations/firebase/controls";
import { listContacts, type ContactRecord } from "@/integrations/firebase/db";
import {
  readContactsFromMirror,
  readControlsFromMirror,
} from "@/integrations/firebase/mirror-reads";
import { isBrowserOnline } from "@/lib/connectivity";
import {
  CATALOG_GC_TIME_MS,
  CATALOG_QUERY_STALE_TIME_MS,
  readCatalogCache,
  writeCatalogCache,
} from "@/lib/catalog-cache";
import { iso, ledger, balances, month, summarizeResult } from "@/lib/books";
import {
  balancesFromAggregates,
  getPartialBoundaryMonths,
  summarizeResultFromAggregates,
} from "@/lib/monthly-aggregates";
import { invalidateLedgerDerivedCaches, patchControlsInCache } from "@/lib/query-cache-patch";
import { cents } from "@/lib/posting";
import { formatDecimal, parseMoneyInput } from "@/lib/format";
import { toast } from "sonner";

export const money = (value: number) => formatDecimal(value / 100);
export const readAmount = (value: string) => {
  const v = parseMoneyInput(value);
  if (!v) throw Error("Informe um valor válido");
  return cents(Number(v));
};
export const field = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
export function record(
  kind: string,
  name: string,
  date = iso(),
  amount = 0,
  data: Record<string, string> = {},
  id = kind + "_" + crypto.randomUUID(),
): Control {
  return { kind, id, name, date, amount, data };
}
export type ActionOutcome =
  "done" | "cancelled" | { status: "done"; message?: string } | { status: "cancelled" } | void;
export type RunStatus = "done" | "cancelled" | "blocked" | "error";

export interface RunOptions {
  invalidate?: readonly QueryKey[];
  patchControls?: readonly Control[];
  ledgerChanged?: boolean;
  extraInvalidationRoots?: readonly string[];
  skipInvalidation?: boolean;
}

export type DatasetKey =
  | "accounts"
  | "banks"
  | "categories"
  | "financial"
  | "transactions"
  | "entries"
  | "lines"
  | "splits"
  | "controls"
  | "contacts"
  | "rules"
  | "aggregates";

const ALL_DATASETS: readonly DatasetKey[] = [
  "accounts",
  "banks",
  "categories",
  "financial",
  "transactions",
  "entries",
  "lines",
  "splits",
  "controls",
  "contacts",
  "rules",
];

/**
 * Pages powered by compact monthly aggregates (`agg_meta` + `agg_YYYY-MM`)
 * so they NEVER download the full `journal_entry_lines` collection.
 */
export const AGGREGATE_PAGES: ReadonlySet<string> = new Set([
  "dashboard",
  "pendencias",
  "balancete",
  "balanco",
  "dre",
  "evolucao",
  "resultado",
  "conciliacao",
]);

/**
 * Exact subset of Firestore collections required by each Workbench page.
 * Combined with monthly aggregates, scoped queries, and QueryClient's staleTime cache,
 * navigating between routes reuses cached catalogs and avoids full-collection reads.
 */
export const PAGE_DATASETS: Record<string, readonly DatasetKey[]> = {
  dashboard: ["accounts", "banks", "categories", "controls", "aggregates"],
  pendencias: ["accounts", "banks", "controls", "aggregates"],
  fluxo: ["accounts", "banks", "transactions", "controls"],
  pagar: [
    "accounts",
    "banks",
    "categories",
    "financial",
    "entries",
    "lines",
    "controls",
    "contacts",
  ],
  receber: [
    "accounts",
    "banks",
    "categories",
    "financial",
    "entries",
    "lines",
    "controls",
    "contacts",
  ],
  cartoes: [
    "accounts",
    "categories",
    "banks",
    "rules",
    "transactions",
    "financial",
    "entries",
    "lines",
    "controls",
  ],
  classificar: ["categories", "financial", "contacts"],
  balancete: ["accounts", "banks", "controls", "aggregates"],
  balanco: ["accounts", "banks", "controls", "aggregates"],
  razao: ["accounts", "banks", "entries", "lines", "controls"],
  diario: ["accounts", "banks", "entries", "lines"],
  "saldos-abertura": ["accounts"],
  dre: ["accounts", "banks", "controls", "aggregates"],
  dfc: ["accounts", "banks", "entries", "lines", "controls"],
  evolucao: ["accounts", "banks", "controls", "aggregates"],
  patrimonial: ["accounts", "controls"],
  resultado: ["accounts", "banks", "controls", "aggregates"],
  conciliacao: ["accounts", "banks", "categories", "controls", "contacts", "rules", "aggregates"],
  periodos: ["accounts", "banks", "financial", "transactions", "entries", "controls"],
  configuracoes: ["accounts", "categories", "controls", "aggregates"],
  contatos: ["categories", "contacts"],
  centros: ["controls"],
  orcamento: ["accounts", "entries", "lines", "controls"],
  historico: [],
  backup: [],
};

/**
 * Exact `controls.kind` values required by each page so audit logs (`log_*`)
 * and unrelated control documents are never downloaded unnecessarily.
 */
export const PAGE_CONTROL_KINDS: Record<string, readonly string[]> = {
  dashboard: ["period"],
  pendencias: ["period"],
  fluxo: ["title", "purchase", "period", "card", "card_invoice", "card_payment"],
  pagar: ["title", "payment", "paid", "center", "policy", "period", "match", "lock"],
  receber: ["title", "payment", "paid", "center", "policy", "period", "match", "lock"],
  cartoes: [
    "card",
    "card_state",
    "card_invoice",
    "card_layout",
    "card_payment",
    "match",
    "lock",
    "internal_lock",
    "payment",
    "paid",
    "purchase",
    "period",
    "policy",
  ],
  balancete: ["accounts", "note", "period"],
  balanco: ["accounts", "note", "period"],
  razao: ["period"],
  dre: ["groups", "budget", "period"],
  dfc: ["flows", "period"],
  evolucao: ["period"],
  patrimonial: ["period", "account_match", "internal_lock", "match", "lock"],
  resultado: ["checks", "review", "period"],
  conciliacao: ["period", "policy", "match", "lock", "auto_reconcile", "payment", "paid"],
  periodos: ["period"],
  configuracoes: ["policy", "accounts", "flows", "groups", "checks", "access"],
  centros: ["center", "title"],
  orcamento: ["budget", "period"],
};

export function datasetsForPage(page: string): ReadonlySet<DatasetKey> {
  return new Set(PAGE_DATASETS[page] ?? ALL_DATASETS);
}

export function useBooks(page: string) {
  const { user, entity, canEdit } = useEntity();
  const e = entity.id,
    u = user.uid;
  const client = useQueryClient();
  const needed = datasetsForPage(page);
  const need = (key: DatasetKey) => needed.has(key);
  const useAggregates = AGGREGATE_PAGES.has(page);
  const isDashboard = page === "dashboard";
  const isPendencias = page === "pendencias";
  const isOpeningPage = page === "saldos-abertura";

  const [busy, setBusy] = useState(false);
  const [rebuildingAggregates, setRebuildingAggregates] = useState(false);
  const savedControlsInRunRef = useRef(false);

  const {
    start,
    end,
    startInput,
    endInput,
    dateError,
    activePreset,
    setStart,
    setEnd,
    applyPreset,
    restoreValid,
  } = usePeriod(e);

  // 1. Long-cached master-data catalogs (30 min staleTime + localStorage hydration)
  const a = useAccounts(e, { enabled: need("accounts") }),
    b = useBankAccounts(e, { enabled: need("banks") }),
    c = useCategories(e, { enabled: need("categories") }),
    r = useClassificationRules(e, { enabled: need("rules") });

  // 2. Monthly aggregates (`agg_meta` + `agg_YYYY-MM` — replaces full journal_entry_lines scans)
  const agg = useMonthlyAggregates(e, {
    enabled: need("aggregates"),
    autoBootstrap: useAggregates,
  });

  // 3. Partial-month boundary entries & lines (ONLY fetched when period isn't full calendar months)
  const partialMonths = useMemo(
    () => (useAggregates ? getPartialBoundaryMonths(start, end) : []),
    [useAggregates, start, end],
  );
  const pm0 = partialMonths[0] ?? "";
  const pm1 = partialMonths[1] ?? "";
  const pm0Scope = useMemo(
    () =>
      pm0
        ? { startDate: `${pm0}-01`, endDate: month(`${pm0}-01`, 0, 31) }
        : { startDate: "", endDate: "" },
    [pm0],
  );
  const pm1Scope = useMemo(
    () =>
      pm1
        ? { startDate: `${pm1}-01`, endDate: month(`${pm1}-01`, 0, 31) }
        : { startDate: "", endDate: "" },
    [pm1],
  );
  const partialEntries0 = useJournalEntriesInRange(e, pm0Scope, {
    enabled: useAggregates && Boolean(pm0),
  });
  const partialEntries1 = useJournalEntriesInRange(e, pm1Scope, {
    enabled: useAggregates && Boolean(pm1),
  });
  const partialEntries = useMemo(() => {
    const out = [...(partialEntries0.data ?? [])];
    if (pm1 && partialEntries1.data) out.push(...partialEntries1.data);
    return out;
  }, [partialEntries0.data, partialEntries1.data, pm1]);
  const partialEntryIds = useMemo(
    () =>
      partialEntries
        .filter((entry) => entry.status === "posted" || entry.status === "reversed")
        .map((entry) => entry.id),
    [partialEntries],
  );
  const partialLines = useJournalEntryLinesByEntryIds(e, partialEntryIds, {
    enabled: useAggregates && partialEntryIds.length > 0,
  });

  // 4. Scoped queries for Dashboard & Pendências (date-bounded to active period in Firestore)
  const scopedFinScope = useMemo(() => ({ startDate: start, endDate: end }), [start, end]);
  const scopedFinancial = useFinancialTransactionsScoped(e, scopedFinScope, {
    enabled: isDashboard || isPendencias,
  });
  const scopedTxnScope = useMemo(() => ({ startDate: start, endDate: end }), [start, end]);
  const scopedBankTxns = useBankTransactionsScoped(e, scopedTxnScope, {
    enabled: isDashboard || isPendencias,
  });
  const scopedDraftScope = useMemo(
    () => ({ startDate: start, endDate: end, status: "draft" as const }),
    [start, end],
  );
  const scopedDraftEntries = useJournalEntriesInRange(e, scopedDraftScope, {
    enabled: isDashboard || isPendencias,
  });

  // 5. Scoped opening entries for `saldos-abertura` (origin === "opening" only)
  const openingScope = useMemo(() => ({ origin: "opening" as const }), []);
  const openingEntries = useJournalEntriesInRange(e, openingScope, {
    enabled: isOpeningPage,
  });
  const openingEntryIds = useMemo(
    () => (openingEntries.data ?? []).map((entry) => entry.id),
    [openingEntries.data],
  );
  const openingLines = useJournalEntryLinesByEntryIds(e, openingEntryIds, {
    enabled: isOpeningPage && openingEntryIds.length > 0,
  });

  // 6. Legacy full-collection queries (only enabled on pages that explicitly need them, e.g. DFC/Periodos)
  const f = useFinancialTransactions(e, { enabled: need("financial") }),
    t = useBankTransactions(e, { enabled: need("transactions") }),
    h = useJournalEntries(e, { enabled: need("entries") }),
    l = useJournalEntryLines(e, { enabled: need("lines") }),
    s = useFinancialSplits(e, { enabled: need("splits") });

  // 7. Scoped `controls` by kind (excludes log_* audit records & agg_* unless requested)
  const controlKinds = PAGE_CONTROL_KINDS[page];
  const extra = useQuery({
    queryKey: controlKinds ? ["controls-by-kinds", e, u, ...controlKinds] : ["controls", e, u],
    enabled: need("controls") && Boolean(e) && Boolean(u),
    staleTime: 2 * 60 * 1000,
    queryFn: async () => {
      const mirrored = await readControlsFromMirror(u, e, controlKinds);
      if (mirrored !== null) return mirrored;
      return controlKinds ? listControlsByKinds(e, u, controlKinds) : controls(e, u);
    },
  });

  const contactsEnabled = need("contacts") && Boolean(e) && Boolean(u);
  const cachedContacts = contactsEnabled
    ? readCatalogCache<ContactRecord[]>(u, e, "contacts")
    : null;
  const contacts = useQuery({
    queryKey: ["contacts", e, u],
    enabled: contactsEnabled,
    staleTime: CATALOG_QUERY_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    ...(cachedContacts
      ? { initialData: cachedContacts.data, initialDataUpdatedAt: cachedContacts.updatedAt }
      : {}),
    queryFn: async () => {
      const mirrored = await readContactsFromMirror(u, e);
      if (mirrored !== null) {
        writeCatalogCache(u, e, "contacts", mirrored);
        return mirrored;
      }
      const data = await listContacts(e, u);
      writeCatalogCache(u, e, "contacts", data);
      return data;
    },
  });

  type ActiveQueryLike = {
    isPending: boolean;
    isError: boolean;
    error: Error | null;
    refetch: () => Promise<unknown>;
  };

  const activeQueries: ActiveQueryLike[] = [];
  if (need("accounts")) activeQueries.push(a);
  if (need("banks")) activeQueries.push(b);
  if (need("categories")) activeQueries.push(c);
  if (need("financial")) activeQueries.push(f);
  if (need("transactions")) activeQueries.push(t);
  if (need("entries")) activeQueries.push(h);
  if (need("lines")) activeQueries.push(l);
  if (need("splits")) activeQueries.push(s);
  if (need("controls")) activeQueries.push(extra);
  if (need("contacts")) activeQueries.push(contacts);
  if (need("rules")) activeQueries.push(r);
  if (need("aggregates")) activeQueries.push(agg);
  if (useAggregates && Boolean(pm0)) activeQueries.push(partialEntries0);
  if (useAggregates && Boolean(pm1)) activeQueries.push(partialEntries1);
  if (useAggregates && partialEntryIds.length > 0) activeQueries.push(partialLines);
  if (isDashboard || isPendencias) {
    activeQueries.push(scopedFinancial, scopedBankTxns, scopedDraftEntries);
  }
  if (isOpeningPage) {
    activeQueries.push(openingEntries);
    if (openingEntryIds.length > 0) activeQueries.push(openingLines);
  }

  const items = extra.data ?? [];
  const byId = useMemo(() => new Map(items.map((rItem) => [rItem.id, rItem])), [items]);
  const accounts = useMemo(() => a.data ?? [], [a.data]);
  const banks = useMemo(() => b.data ?? [], [b.data]);
  const accountById = useMemo(() => new Map(accounts.map((acc) => [acc.id, acc])), [accounts]);

  const entries = useMemo(() => {
    if (isOpeningPage) return openingEntries.data ?? [];
    if (isDashboard || isPendencias) return scopedDraftEntries.data ?? [];
    return h.data ?? [];
  }, [
    isOpeningPage,
    openingEntries.data,
    isDashboard,
    isPendencias,
    scopedDraftEntries.data,
    h.data,
  ]);

  const lines = useMemo(() => {
    if (isOpeningPage) return openingLines.data ?? [];
    return l.data ?? [];
  }, [isOpeningPage, openingLines.data, l.data]);

  const book = useMemo(() => ledger(entries, lines), [entries, lines]);
  const boundaryBook = useMemo(
    () =>
      useAggregates && partialMonths.length > 0
        ? ledger(partialEntries, partialLines.data ?? [])
        : null,
    [useAggregates, partialMonths.length, partialEntries, partialLines.data],
  );

  const aggregates = agg.data ?? null;

  const trial = useMemo(() => {
    if (useAggregates && aggregates?.initialized) {
      return balancesFromAggregates(
        accounts,
        aggregates.byMonth,
        start,
        end,
        boundaryBook?.rows ?? [],
      );
    }
    return balances(accounts, book.rows, start, end);
  }, [useAggregates, aggregates, accounts, start, end, boundaryBook, book.rows]);

  const within = (d: string) => d >= start && d <= end;
  const period = useMemo(
    () => book.rows.filter((row) => within(row.date)),
    [book.rows, start, end],
  );

  const resultSummary = useMemo(() => {
    if (useAggregates && aggregates?.initialized) {
      return summarizeResultFromAggregates(
        accountById,
        aggregates.byMonth,
        start,
        end,
        boundaryBook?.rows ?? [],
      );
    }
    return summarizeResult(period, accountById);
  }, [useAggregates, aggregates, accountById, start, end, boundaryBook, period]);

  const financial = useMemo(
    () => (isDashboard || isPendencias ? (scopedFinancial.data ?? []) : (f.data ?? [])),
    [isDashboard, isPendencias, scopedFinancial.data, f.data],
  );

  const transactions = useMemo(
    () => (isDashboard || isPendencias ? (scopedBankTxns.data ?? []) : (t.data ?? [])),
    [isDashboard, isPendencias, scopedBankTxns.data, t.data],
  );

  const splits = useMemo(() => s.data ?? [], [s.data]);

  const retry = () => Promise.all(activeQueries.filter((q) => q.isError).map((q) => q.refetch()));

  const rebuildAggregates = async () => {
    if (rebuildingAggregates || busy) {
      toast.info("Já existe uma operação em andamento. Aguarde a conclusão.");
      return;
    }
    if (!canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return;
    }
    setRebuildingAggregates(true);
    try {
      const rebuilt = await rebuildEntityMonthlyAggregates(e, u);
      client.setQueryData(financeiroKeys.monthlyAggregates(e), rebuilt);
      const monthCount = rebuilt.byMonth.size;
      const entryCount = rebuilt.meta?.amount ?? 0;
      toast.success(
        `Resumos mensais recalculados (${monthCount} mês(es), ${entryCount} lançamento(s)).`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao recalcular resumos mensais.");
    } finally {
      setRebuildingAggregates(false);
    }
  };

  const run = async (
    fn: () => Promise<ActionOutcome | unknown>,
    message = "Alterações salvas",
    options?: RunOptions,
  ): Promise<RunStatus> => {
    if (busy) {
      toast.info("Já existe uma operação em andamento. Aguarde a conclusão.");
      return "blocked";
    }
    if (!canEdit) {
      toast.error("Você não tem permissão de edição nesta entidade.");
      return "blocked";
    }
    if (!isBrowserOnline()) {
      toast.error(
        "Sem conexão com a internet. As consultas continuam disponíveis, mas gravações ficam bloqueadas até reconectar.",
      );
      return "blocked";
    }
    setBusy(true);
    savedControlsInRunRef.current = false;
    try {
      const outcome = await fn();
      const cancelled =
        outcome === "cancelled" ||
        (typeof outcome === "object" &&
          outcome !== null &&
          "status" in outcome &&
          (outcome as { status?: unknown }).status === "cancelled");
      if (cancelled) return "cancelled";

      if (options?.patchControls && options.patchControls.length > 0) {
        patchControlsInCache(client, e, options.patchControls);
      }

      if (options?.skipInvalidation) {
        // Cache already updated surgically
      } else if (options?.invalidate && options.invalidate.length > 0) {
        await Promise.all(
          options.invalidate.map((queryKey) => client.invalidateQueries({ queryKey })),
        );
      } else if (options?.ledgerChanged) {
        await invalidateLedgerDerivedCaches(client, e, options.extraInvalidationRoots);
      } else if (page === "backup") {
        await client.invalidateQueries({ queryKey: ["entities"] });
      } else if (savedControlsInRunRef.current) {
        // Pure control save (`x.save(...)`): already patched in cache surgically with 0 re-reads
      } else {
        await invalidateLedgerDerivedCaches(client, e, [
          "bank-transactions",
          "bank-transactions-scoped",
          "bank-transactions-page",
          "controls",
          "controls-by-kinds",
          "classification-rules",
          "contacts",
        ]);
      }

      const customMessage =
        typeof outcome === "object" &&
        outcome !== null &&
        "message" in outcome &&
        typeof (outcome as { message?: unknown }).message === "string"
          ? (outcome as { message: string }).message
          : message;
      toast.success(customMessage);
      return "done";
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao salvar");
      return "error";
    } finally {
      setBusy(false);
    }
  };

  const save = async (rows: Control[], action: string) => {
    const normalized = rows.map((row) => ({
      ...row,
      updated: row.updated ?? byId.get(row.id)?.updated ?? "",
    }));
    await saveControls(e, u, normalized, action);
    patchControlsInCache(client, e, normalized);
    savedControlsInRunRef.current = true;
  };

  return {
    e,
    u,
    entity,
    user,
    page,
    canEdit,
    busy,
    run,
    save,
    retry,
    items,
    byId,
    accounts,
    banks,
    entries,
    lines,
    book,
    boundaryRows: boundaryBook?.rows ?? [],
    trial,
    aggregates,
    resultSummary,
    rebuildingAggregates,
    rebuildAggregates,
    start,
    end,
    startInput,
    endInput,
    dateError,
    activePreset,
    setStart,
    setEnd,
    applyPreset,
    restoreValid,
    within,
    contacts: contacts.data ?? [],
    categories: c.data ?? [],
    transactions,
    financial,
    splits,
    rules: r.data ?? [],
    loading: activeQueries.some((q) => q.isPending),
    error: activeQueries.find((q) => q.isError)?.error,
    analytic: accounts.filter((acc) => acc.account_type === "analytic" && acc.is_active),
    period,
    accountById,
  };
}
export type Books = ReturnType<typeof useBooks>;
export type Props = { x: Books };
