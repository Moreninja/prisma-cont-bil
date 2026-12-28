import { useMemo, useState } from "react";
import { Link, useSearch } from "@tanstack/react-router";
import {
  Grid,
  Metrics,
  money,
  PromptDialog,
  record,
  readAmount,
  type Props,
  type Books,
} from "./shared";
import { AccountCombobox } from "@/components/account-combobox";
import {
  filterReversedPairs,
  ledger,
  month,
  months,
  sum,
  summarizeResult,
  type Line,
} from "@/lib/books";
import {
  cumulativeBalancesThroughMonth,
  isMonthEnd,
  type TrialBalanceRow,
} from "@/lib/monthly-aggregates";
import { formatDate } from "@/lib/format";
import { SYNTHETIC_TABLE_ROW_CLASS } from "@/lib/account-styles";
import { createJournalEntryWithLines } from "@/integrations/firebase/accounting-db";
import {
  useFinancialTransactionsScoped,
  useJournalEntriesInRange,
  useJournalEntryLinesByAccount,
  useJournalEntryLinesByEntryIds,
} from "@/hooks/use-financeiro";

const dc = (n: number) => (n ? money(Math.abs(n)) + (n > 0 ? " D" : " C") : "0,00");
const percent = (v: number, n: number) => (n ? ((v / Math.abs(n)) * 100).toFixed(1) + "%" : "—");

export function Journal({
  x,
  rows,
  opening = 0,
  running = false,
  counterpartsByEntryId,
}: {
  x: Books;
  rows: Line[];
  opening?: number;
  running?: boolean;
  counterpartsByEntryId?: ReadonlyMap<string, string> | undefined;
}) {
  let balance = opening;
  const showCounterpart = Boolean(counterpartsByEntryId && counterpartsByEntryId.size > 0);
  const reversedCount = rows.filter(
    (l) => l.entry.status === "reversed" || l.entry.origin === "reversal",
  ).length;
  const distinctEntries = new Set(rows.map((l) => l.entry_id)).size;
  return (
    <>
      <Grid
        headers={[
          "Data",
          "Origem",
          "Conta",
          ...(showCounterpart ? ["Contrapartida"] : []),
          "Histórico",
          "Complemento",
          "Débito",
          "Crédito",
          ...(running ? ["Saldo"] : []),
        ]}
        rows={rows.map((l) => {
          const a = x.accountById.get(l.account_id);
          balance += l.value;
          return [
            formatDate(l.date),
            l.entry.origin,
            (a?.code ?? "") + " " + (a?.description ?? ""),
            ...(showCounterpart ? [counterpartsByEntryId?.get(l.entry_id) ?? "—"] : []),
            l.entry.description,
            l.memo,
            l.debit,
            l.credit,
            ...(running ? [dc(balance)] : []),
          ];
        })}
        action={(i) => (
          <Link to="/lancamentos" search={{ entryId: rows[i]!.entry_id }}>
            Abrir
          </Link>
        )}
      />
      <Metrics
        values={{
          Lançamentos:
            reversedCount > 0
              ? `${rows.length} (${distinctEntries} único(s) · ${reversedCount} estorno/estornado)`
              : rows.length === distinctEntries
                ? String(rows.length)
                : `${rows.length} partidas (${distinctEntries} lançamentos)`,
          ...(running ? { "Saldo anterior": dc(opening) } : {}),
          Débitos: money(sum(rows, (l) => l.debit)),
          Créditos: money(sum(rows, (l) => l.credit)),
          ...(running ? { "Saldo final": dc(balance) } : {}),
        }}
      />
    </>
  );
}

/**
 * On-demand ledger detail loader for a selected account in Trial/Balancete/Balanço/Review.
 * Never reads journal_entry_lines until the user explicitly selects an account.
 */
export function OnDemandAccountJournal({
  x,
  selected,
  running = false,
}: {
  x: Books;
  selected: TrialBalanceRow;
  running?: boolean;
}) {
  const needsOnDemand = x.book.rows.length === 0 && Boolean(x.aggregates?.initialized);
  const isSingleAnalytic = selected.ids.size === 1;

  const rangeScope = useMemo(() => ({ startDate: x.start, endDate: x.end }), [x.start, x.end]);
  const entriesQuery = useJournalEntriesInRange(x.e, rangeScope, { enabled: needsOnDemand });

  const singleLinesQuery = useJournalEntryLinesByAccount(x.e, selected.account.id, {
    enabled: needsOnDemand && isSingleAnalytic,
  });

  const periodEntryIds = useMemo(
    () => (entriesQuery.data ?? []).map((e) => e.id),
    [entriesQuery.data],
  );
  const multiLinesQuery = useJournalEntryLinesByEntryIds(x.e, periodEntryIds, {
    enabled: needsOnDemand && !isSingleAnalytic && periodEntryIds.length > 0,
  });

  const onDemandRows = useMemo(() => {
    if (!needsOnDemand) return [];
    const rawLines = isSingleAnalytic
      ? (singleLinesQuery.data ?? [])
      : (multiLinesQuery.data ?? []);
    const built = ledger(entriesQuery.data ?? [], rawLines);
    return built.rows.filter(
      (l) =>
        x.within(l.date) &&
        selected.ids.has(l.account_id) &&
        !(l.entry.origin === "opening" && l.date === x.start),
    );
  }, [
    needsOnDemand,
    isSingleAnalytic,
    singleLinesQuery.data,
    multiLinesQuery.data,
    entriesQuery.data,
    selected.ids,
    x,
  ]);

  const displayedRows = useMemo(
    () =>
      needsOnDemand
        ? onDemandRows
        : x.period.filter(
            (l) =>
              selected.ids.has(l.account_id) &&
              !(l.entry.origin === "opening" && l.date === x.start),
          ),
    [needsOnDemand, onDemandRows, x.period, selected.ids, x.start],
  );

  const displayedEntryIds = useMemo(
    () => [...new Set(displayedRows.map((l) => l.entry_id))],
    [displayedRows],
  );

  const counterpartLinesQuery = useJournalEntryLinesByEntryIds(x.e, displayedEntryIds, {
    enabled: needsOnDemand && isSingleAnalytic && displayedEntryIds.length > 0,
  });

  const counterpartsByEntryId = useMemo(() => {
    const sourceLines = needsOnDemand
      ? isSingleAnalytic
        ? (counterpartLinesQuery.data ?? [])
        : (multiLinesQuery.data ?? [])
      : x.book.rows;
    if (sourceLines.length === 0) return undefined;

    const labelsByEntry = new Map<string, string[]>();
    const seenByEntry = new Map<string, Set<string>>();
    for (const line of sourceLines) {
      if (selected.ids.has(line.account_id)) continue;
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
  }, [
    needsOnDemand,
    isSingleAnalytic,
    counterpartLinesQuery.data,
    multiLinesQuery.data,
    x.book.rows,
    selected.ids,
    x.accountById,
  ]);

  const loading =
    needsOnDemand &&
    (entriesQuery.isPending ||
      (isSingleAnalytic
        ? singleLinesQuery.isPending
        : periodEntryIds.length > 0 && multiLinesQuery.isPending));

  if (loading) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Carregando movimentações da conta…
      </p>
    );
  }

  const periodDebit = sum(displayedRows, (l) => l.debit);
  const periodCredit = sum(displayedRows, (l) => l.credit);
  const periodDelta = periodDebit - periodCredit;
  const trialMismatch =
    running &&
    (periodDebit !== selected.debit ||
      periodCredit !== selected.credit ||
      selected.opening + periodDelta !== selected.balance);

  return (
    <>
      {trialMismatch && (
        <div
          role="status"
          className="mb-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
        >
          Divergência detectada entre o resumo mensal do Balancete e os lançamentos reais do Razão
          desta conta no período (Razão: D {money(periodDebit)} / C {money(periodCredit)};
          Balancete: D {money(selected.debit)} / C {money(selected.credit)}).
        </div>
      )}
      <Journal
        x={x}
        rows={displayedRows}
        opening={selected.opening}
        running={running}
        counterpartsByEntryId={counterpartsByEntryId}
      />
    </>
  );
}

export function Trial({ x }: Props) {
  const params = useSearch({ strict: false });
  const [code, choose] = useState(params.account ?? "");
  const [level, setLevel] = useState(0);
  const [hide, zero] = useState(false),
    [movement, active] = useState(false);
  const [collapsed, collapse] = useState<string[]>([]);
  const [compare, setCompare] = useState(false);
  const [noteTarget, setNoteTarget] = useState<{
    id: string;
    accountLabel: string;
    balance: number;
    currentNote: string;
    currentOk: boolean;
  } | null>(null);
  const isBalance = x.page === "balanco";
  const rows = x.trial.filter(
    ({ account: a, balance, debit, credit }) =>
      (!isBalance || a.nature <= 3) &&
      (!level || a.level <= level) &&
      (!hide || balance) &&
      (!movement || debit + credit) &&
      !collapsed.some(
        (id) =>
          (x.trial.find((r) => r.account.id === id)?.ids.has(a.id) && a.id !== id) ||
          a.code.startsWith((x.accountById.get(id)?.code ?? "") + "."),
      ),
  );
  const selected = x.trial.find((r) => r.account.id === code);
  const analytic = x.trial.filter((r) => r.account.account_type === "analytic");
  const group = (n: number) =>
    sum(
      analytic.filter((r) => r.account.nature === n),
      (r) => r.balance,
    );
  const key = (id: string) => "note_" + x.end.slice(0, 7) + "_" + id;
  const settings = x.byId.get("accounts")?.data ?? {};
  const prev = useMemo(() => {
    if (!compare) return new Map<string, number>();
    if (x.aggregates?.initialized) {
      return cumulativeBalancesThroughMonth(x.aggregates.byMonth, month(x.end, -12).slice(0, 7));
    }
    const map = new Map<string, number>();
    for (const l of x.book.rows)
      if (l.date <= month(x.end, -12))
        map.set(l.account_id, (map.get(l.account_id) ?? 0) + l.value);
    return map;
  }, [compare, x.aggregates, x.end, x.book.rows]);

  const gap = group(1) + group(2) + group(3) + group(4);
  const aggregateDrift = x.aggregates?.drift ?? null;
  return (
    <>
      {isBalance && (
        <Metrics
          values={{
            Ativo: money(group(1)),
            Passivo: money(-group(2)),
            "PL registrado": money(-group(3)),
            "Resultado não encerrado": money(-group(4)),
          }}
        />
      )}
      {isBalance && !!gap && (
        <strong role="alert">
          Diferença patrimonial de {money(gap)}. Verifique as contas auxiliares.
        </strong>
      )}
      {aggregateDrift && (
        <div
          role="status"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300"
        >
          Defasagem detectada nos resumos mensais anteriores em{" "}
          <strong>{aggregateDrift.driftedMonths.length}</strong> mês(es) (
          {aggregateDrift.driftedAccountCount} conta(s):{" "}
          {aggregateDrift.driftedMonths.slice(0, 6).join(", ")}
          {aggregateDrift.driftedMonths.length > 6 ? "…" : ""}). Os valores exibidos acima e abaixo
          já foram calculados diretamente a partir dos lançamentos reais sincronizados, sem alterar
          seus dados.
        </div>
      )}
      <div className="tools">
        <div className="min-w-[260px] max-w-sm flex-1">
          <AccountCombobox
            accounts={x.accounts}
            allAccountsOverride={x.accounts}
            entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
            value={code}
            onValueChange={choose}
            allowCreate={false}
            clearOption={{ value: "", label: "Selecione uma conta para o razão" }}
            placeholder="Selecione uma conta para o razão"
            size="sm"
          />
        </div>
        {x.page !== "razao" && (
          <>
            <label>
              Grau máximo{" "}
              <select value={level} onChange={(e) => setLevel(Number(e.target.value))}>
                <option value={0}>Todos</option>
                {[...new Set(x.accounts.map((a) => a.level))]
                  .sort((a, b) => a - b)
                  .map((n) => (
                    <option key={n}>{n}</option>
                  ))}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={hide} onChange={() => zero(!hide)} /> Ocultar zeradas
            </label>
            <label>
              <input type="checkbox" checked={movement} onChange={() => active(!movement)} /> Só com
              movimento
            </label>
            <label>
              <input type="checkbox" checked={compare} onChange={() => setCompare(!compare)} /> Ano
              anterior
            </label>
          </>
        )}
      </div>
      {selected && (
        <section>
          <h2>
            {selected.account.code} · {selected.account.description}
          </h2>
          <OnDemandAccountJournal x={x} selected={selected} running />
        </section>
      )}
      {x.page !== "razao" && (
        <Grid
          headers={[
            "Código",
            "Descrição",
            "Saldo anterior",
            "Débitos",
            "Créditos",
            "Saldo final",
            "D/C",
            "Conferência",
            "Comentário",
            ...(compare ? ["Ano anterior"] : []),
          ]}
          rows={rows.map((r) => {
            const a = r.account;
            const nature = settings[a.id] || (["", "D", "C", "C"][a.nature] ?? "");
            const note = x.byId.get(key(a.id));
            return [
              a.code,
              a.description,
              r.opening,
              r.debit,
              r.credit,
              r.balance,
              !r.balance ? "—" : r.balance > 0 ? "D" : "C",
              r.balance && ((nature === "D" && r.balance < 0) || (nature === "C" && r.balance > 0))
                ? "⚠ Invertido"
                : note?.data["ok"] === String(r.balance)
                  ? "Conferido"
                  : "—",
              note?.name ?? "",
              ...(compare ? [sum([...r.ids], (id) => prev.get(id) ?? 0)] : []),
            ];
          })}
          rowClassName={(i) =>
            rows[i]?.account.account_type === "synthetic" ? SYNTHETIC_TABLE_ROW_CLASS : undefined
          }
          action={(i) => {
            const { account: a, balance } = rows[i]!;
            return (
              <div className="flex gap-1">
                <button onClick={() => choose(a.id)}>Razão</button>
                {a.account_type === "synthetic" && (
                  <button
                    onClick={() =>
                      collapse(
                        collapsed.includes(a.id)
                          ? collapsed.filter((id) => id !== a.id)
                          : [...collapsed, a.id],
                      )
                    }
                  >
                    {collapsed.includes(a.id) ? "+" : "−"}
                  </button>
                )}
                <button
                  onClick={() => {
                    const id = key(a.id);
                    const existingNote = x.byId.get(id);
                    setNoteTarget({
                      id,
                      accountLabel: `${a.code} · ${a.description}`,
                      balance,
                      currentNote: existingNote?.name ?? "",
                      currentOk: existingNote?.data["ok"] === String(balance),
                    });
                  }}
                >
                  Comentar
                </button>
              </div>
            );
          }}
        />
      )}
      <PromptDialog
        open={noteTarget !== null}
        title="Revisão de saldo"
        description={
          noteTarget
            ? `Registre um comentário de conferência para ${noteTarget.accountLabel} na competência ${x.end.slice(0, 7)}.`
            : undefined
        }
        label="Comentário"
        placeholder="Observação da conferência"
        initialValue={noteTarget?.currentNote ?? ""}
        checkboxLabel="Marcar saldo atual como conferido"
        initialChecked={noteTarget?.currentOk ?? false}
        confirmLabel="Salvar revisão"
        busy={x.busy}
        onCancel={() => setNoteTarget(null)}
        onConfirm={(note, ok) => {
          const target = noteTarget;
          if (!target) return;
          void x
            .run(
              () =>
                x.save(
                  [
                    record(
                      "note",
                      note,
                      x.end,
                      target.balance,
                      { ok: ok ? String(target.balance) : "" },
                      target.id,
                    ),
                  ],
                  "Revisão de saldo",
                ),
              "Revisão de saldo gravada",
            )
            .then((status) => {
              if (status === "done") setNoteTarget(null);
            });
        }}
      />
      <p>
        Valores positivos representam saldos devedores e negativos, credores. Aberturas no primeiro
        dia integram o saldo anterior.
      </p>
    </>
  );
}

function ResultGroupDetail({
  x,
  groupName,
  accountIds,
  existingRows,
}: {
  x: Books;
  groupName: string;
  accountIds: ReadonlySet<string>;
  existingRows: Line[] | null;
}) {
  const needsFetch = existingRows === null;
  const rangeScope = useMemo(() => ({ startDate: x.start, endDate: x.end }), [x.start, x.end]);
  const entriesQuery = useJournalEntriesInRange(x.e, rangeScope, { enabled: needsFetch });
  const entryIds = useMemo(
    () =>
      (entriesQuery.data ?? [])
        .filter(
          (e) =>
            (e.status === "posted" || e.status === "reversed") &&
            !["opening", "closing"].includes(e.origin),
        )
        .map((e) => e.id),
    [entriesQuery.data],
  );
  const linesQuery = useJournalEntryLinesByEntryIds(x.e, entryIds, {
    enabled: needsFetch && entryIds.length > 0,
  });

  const rows = useMemo(() => {
    if (!needsFetch) return existingRows;
    const built = ledger(entriesQuery.data ?? [], linesQuery.data ?? []);
    return filterReversedPairs(
      built.rows.filter(
        (l) =>
          x.within(l.date) &&
          accountIds.has(l.account_id) &&
          !["opening", "closing"].includes(l.entry.origin),
      ),
    );
  }, [needsFetch, existingRows, entriesQuery.data, linesQuery.data, accountIds, x]);

  const loading =
    needsFetch && (entriesQuery.isPending || (entryIds.length > 0 && linesQuery.isPending));

  return (
    <>
      <h2>{groupName}</h2>
      {loading ? (
        <p role="status" className="text-xs text-muted-foreground">
          Carregando lançamentos do grupo…
        </p>
      ) : (
        <Journal x={x} rows={rows} />
      )}
    </>
  );
}

export function Results({ x }: Props) {
  const [cash, toggle] = useState(false),
    [detail, open] = useState("");
  const groups = x.byId.get("groups")?.data ?? {};
  const dates = useMemo(() => months(x.start, x.end), [x.start, x.end]);

  // On-demand scoped data ONLY when cash-basis toggle is enabled
  const cashRangeScope = useMemo(
    () => ({ startDate: month(x.start, -12), endDate: x.end }),
    [x.start, x.end],
  );
  const cashFinScope = useMemo(
    () => ({ startDate: month(x.start, -13), endDate: month(x.end, 1) }),
    [x.start, x.end],
  );
  const cashEntriesQuery = useJournalEntriesInRange(x.e, cashRangeScope, { enabled: cash });
  const cashEntryIds = useMemo(
    () =>
      (cashEntriesQuery.data ?? [])
        .filter(
          (e) =>
            (e.status === "posted" || e.status === "reversed") &&
            !["opening", "closing"].includes(e.origin),
        )
        .map((e) => e.id),
    [cashEntriesQuery.data],
  );
  const cashLinesQuery = useJournalEntryLinesByEntryIds(x.e, cashEntryIds, {
    enabled: cash && cashEntryIds.length > 0,
  });
  const cashFinancialQuery = useFinancialTransactionsScoped(x.e, cashFinScope, { enabled: cash });

  const useAggregateFastPath = !cash && Boolean(x.aggregates?.initialized);

  const accounts = useMemo(
    () =>
      x.analytic
        .concat(x.accounts.filter((a) => a.account_type === "analytic" && !a.is_active))
        .filter((a) => a.nature === 4),
    [x.analytic, x.accounts],
  );
  const names = useMemo(
    () => [...new Set(accounts.map((a) => groups[a.id] || a.description))],
    [accounts, groups],
  );

  // Cash or fallback line-based calculation
  const lineBased = useMemo(() => {
    if (useAggregateFastPath) return null;
    const rawRows = cash
      ? ledger(cashEntriesQuery.data ?? [], cashLinesQuery.data ?? []).rows
      : x.book.rows;
    const finList = cash ? (cashFinancialQuery.data ?? []) : x.financial;
    const linked = new Map(finList.map((f) => [f.id, f.txn_date]));
    const rows = rawRows
      .filter(
        (l) =>
          x.accountById.get(l.account_id)?.nature === 4 &&
          !["opening", "closing"].includes(l.entry.origin),
      )
      .map((l) => ({
        ...l,
        reportDate:
          cash && l.entry.origin === "financial"
            ? (linked.get(l.entry.financial_transaction_id ?? "") ?? l.date)
            : l.date,
      }));
    const currentRows = filterReversedPairs(rows.filter((l) => x.within(l.reportDate)));
    const priorRows = filterReversedPairs(
      rows.filter((l) => l.reportDate >= month(x.start, -12) && l.reportDate <= month(x.end, -12)),
    );
    return { currentRows, priorRows, summary: summarizeResult(currentRows, x.accountById) };
  }, [
    useAggregateFastPath,
    cash,
    cashEntriesQuery.data,
    cashLinesQuery.data,
    cashFinancialQuery.data,
    x,
  ]);

  const totals = useMemo(() => {
    const byMonth = x.aggregates?.byMonth;
    const partialLinesByYm = new Map<string, Line[]>();
    if (useAggregateFastPath) {
      for (const l of x.resultSummary.lines) {
        const ym = l.date.slice(0, 7);
        const arr = partialLinesByYm.get(ym) ?? [];
        arr.push(l);
        partialLinesByYm.set(ym, arr);
      }
    }

    return names.map((name) => {
      const ids = new Set(
        accounts.filter((a) => (groups[a.id] || a.description) === name).map((a) => a.id),
      );
      const budget = sum(
        x.items.filter(
          (r) =>
            r.kind === "budget" &&
            ids.has(r.data["account"] ?? "") &&
            dates.includes(r.date.slice(0, 7)),
        ),
        (r) => r.amount,
      );

      if (useAggregateFastPath && byMonth) {
        const values = dates.map((ym) => {
          const partialForYm = partialLinesByYm.get(ym);
          if (partialForYm) {
            return sum(
              partialForYm.filter((l) => ids.has(l.account_id)),
              (l) => -l.value,
            );
          }
          const accMap = byMonth.get(ym);
          if (!accMap) return 0;
          let val = 0;
          for (const id of ids) {
            const b = accMap.get(id);
            if (b) val += b.normalCredit - b.normalDebit;
          }
          return val;
        });
        const total = sum(values, (v) => v);
        const priorDates = months(month(x.start, -12), month(x.end, -12));
        let previous = 0;
        for (const pym of priorDates) {
          const accMap = byMonth.get(pym);
          if (!accMap) continue;
          for (const id of ids) {
            const b = accMap.get(id);
            if (b) previous += b.normalCredit - b.normalDebit;
          }
        }
        return {
          name,
          ids,
          current: null as Line[] | null,
          values,
          total,
          previous,
          budget,
        };
      }

      const current = (lineBased?.currentRows ?? []).filter((l) => ids.has(l.account_id));
      const prior = (lineBased?.priorRows ?? []).filter((l) => ids.has(l.account_id));
      return {
        name,
        ids,
        current,
        values: dates.map((d) =>
          sum(
            current.filter((l) => l.reportDate.startsWith(d)),
            (l) => -l.value,
          ),
        ),
        total: sum(current, (l) => -l.value),
        previous: sum(prior, (l) => -l.value),
        budget,
      };
    });
  }, [
    useAggregateFastPath,
    x.aggregates,
    x.resultSummary.lines,
    x.items,
    x.start,
    x.end,
    names,
    accounts,
    groups,
    dates,
    lineBased,
  ]);

  const summary = useAggregateFastPath ? x.resultSummary : (lineBased?.summary ?? x.resultSummary);
  const { revenue, expense, net } = summary;
  const shown = totals.find((t) => t.name === detail);
  const cashLoading =
    cash &&
    (cashEntriesQuery.isPending ||
      cashFinancialQuery.isPending ||
      (cashEntryIds.length > 0 && cashLinesQuery.isPending));

  return (
    <>
      <Metrics
        values={{
          "Receitas líquidas": money(revenue),
          "Despesas líquidas": money(expense),
          Resultado: money(net),
          Margem: percent(net, revenue),
        }}
      />
      <div className="tools">
        <label>
          <input type="checkbox" checked={cash} onChange={() => toggle(!cash)} /> Visão financeira
          por data de pagamento
        </label>
      </div>
      {cash && (
        <p>
          Reclassifica a data de movimentos financeiros vinculados. Ajustes manuais e lançamentos
          diretos conservam a data contábil.
        </p>
      )}
      {cashLoading ? (
        <p role="status" className="text-xs text-muted-foreground">
          Carregando visão financeira por data de pagamento…
        </p>
      ) : (
        <>
          <Grid
            headers={[
              "Grupo",
              ...dates,
              "Realizado",
              "Orçado",
              "Desvio",
              "Ano anterior",
              "AH",
              "AV",
            ]}
            rows={totals.map((t) => [
              t.name,
              ...t.values,
              t.total,
              t.budget,
              t.total - t.budget,
              t.previous,
              percent(t.total - t.previous, t.previous),
              percent(t.total, revenue),
            ])}
            action={(i) => <button onClick={() => open(totals[i]!.name)}>Detalhar</button>}
          />
          <Grid
            headers={["Total", ...dates, "Acumulado"]}
            rows={[
              ["Resultado", ...dates.map((_, i) => sum(totals, (t) => t.values[i] ?? 0)), net],
            ]}
          />
          {shown && (
            <ResultGroupDetail
              x={x}
              groupName={shown.name}
              accountIds={shown.ids}
              existingRows={shown.current}
            />
          )}
        </>
      )}
      <p>
        AV sobre a soma dos grupos positivos. O orçamento considera os meses inteiros selecionados.
      </p>
    </>
  );
}

export function Opening({ x }: Props) {
  const [rows, setRows] = useState([
    { account: "", value: "" },
    { account: "", value: "" },
  ]);
  const [date, setDate] = useState(x.start);
  const [paste, setPaste] = useState("");
  return (
    <>
      <p>
        Informe valores devedores positivos e credores negativos. A abertura deve fechar em zero.
      </p>
      <div className="tools">
        <label>
          Data <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <textarea
          placeholder="Cole do Excel código e valor separados por tabulação"
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
        />
        <button
          disabled={!paste}
          onClick={() =>
            setRows(
              paste
                .trim()
                .split(/\r?\n/)
                .map((line) => {
                  const [code, value] = line.split("\t");
                  return {
                    account: x.analytic.find((a) => a.code === code?.trim())?.id ?? "",
                    value: value ?? "",
                  };
                }),
            )
          }
        >
          Preencher
        </button>
      </div>
      {rows.map((row, i) => (
        <div className="tools" key={i}>
          <div className="min-w-[260px] flex-1 max-w-sm">
            <AccountCombobox
              accounts={x.analytic}
              allAccountsOverride={x.accounts}
              entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
              value={row.account}
              onValueChange={(nextId) =>
                setRows(rows.map((r, j) => (i === j ? { ...r, account: nextId } : r)))
              }
              clearOption={{ value: "", label: "Conta" }}
              placeholder="Conta"
              size="sm"
            />
          </div>
          <input
            value={row.value}
            placeholder="Valor"
            onChange={(e) =>
              setRows(rows.map((r, j) => (i === j ? { ...r, value: e.target.value } : r)))
            }
          />
          <button onClick={() => setRows(rows.filter((_, j) => i !== j))}>Remover</button>
        </div>
      ))}
      <div className="tools">
        <button onClick={() => setRows([...rows, { account: "", value: "" }])}>
          Adicionar partida
        </button>
        <button
          className="primary"
          disabled={x.busy}
          onClick={() =>
            void x.run(
              async () => {
                if (
                  x.entries.some(
                    (e) => e.origin === "opening" && e.status === "posted" && e.entry_date === date,
                  )
                )
                  throw Error("Já existe uma abertura nesta data");
                await createJournalEntryWithLines(x.e, x.u, {
                  entryDate: date,
                  origin: "opening",
                  description: "Saldos de abertura",
                  postImmediately: true,
                  accountsById: x.accountById,
                  lines: rows.map((r) => {
                    const v = readAmount(r.value) / 100;
                    return {
                      account_id: r.account,
                      debit: Math.max(0, v),
                      credit: Math.max(0, -v),
                      currency: x.entity.functionalCurrency,
                      memo: null,
                      contact_id: null,
                    };
                  }),
                });
                setRows([]);
              },
              "Saldos de abertura contabilizados",
              { ledgerChanged: true },
            )
          }
        >
          Contabilizar abertura
        </button>
      </div>
      <Journal x={x} rows={x.book.rows.filter((l) => l.entry.origin === "opening")} />
    </>
  );
}

export function Evolution({ x }: Props) {
  const cash = new Set(x.banks.map((b) => b.ledger_account_id));
  const classes = x.byId.get("flows")?.data ?? {};
  if (x.page === "dfc") {
    const byEntry = new Map<string, Line[]>();
    for (const l of filterReversedPairs(x.period)) {
      const list = byEntry.get(l.entry_id) ?? [];
      list.push(l);
      byEntry.set(l.entry_id, list);
    }
    const flows = [...byEntry.values()]
      .filter((ls) => ls.some((l) => cash.has(l.account_id)) && ls[0]?.entry.origin !== "opening")
      .flatMap((ls) => ls.filter((l) => !cash.has(l.account_id)));
    const opening = sum(
      x.book.rows.filter(
        (l) =>
          cash.has(l.account_id) &&
          (l.date < x.start || (l.entry.origin === "opening" && x.within(l.date))),
      ),
      (l) => l.value,
    );
    return (
      <>
        <Metrics
          values={{
            "Caixa inicial e aberturas": money(opening),
            Variação: money(-sum(flows, (l) => l.value)),
            "Caixa final": money(opening - sum(flows, (l) => l.value)),
          }}
        />
        <Grid
          headers={["Atividade", "Entradas", "Saídas", "Líquido"]}
          rows={["Operacional", "Investimento", "Financiamento", "A classificar"].map((name) => {
            const ls = flows.filter((l) => (classes[l.account_id] || "A classificar") === name);
            return [
              name,
              sum(ls, (l) => Math.max(0, -l.value)),
              sum(ls, (l) => Math.min(0, -l.value)),
              -sum(ls, (l) => l.value),
            ];
          })}
        />
        <p>
          Caixa corresponde às contas contábeis dos bancos cadastrados. Classifique as
          contrapartidas em Parâmetros.
        </p>
        <Journal x={x} rows={flows} />
      </>
    );
  }

  const endYm = x.end.slice(0, 7);
  const analyticTrial = x.trial.filter((r) => r.account.account_type === "analytic");

  return (
    <Grid
      headers={["Mês", "Ativo", "Passivo", "Patrimônio líquido com resultado"]}
      rows={months(x.start, x.end).map((m) => {
        if (x.aggregates?.initialized) {
          if (m === endYm && !isMonthEnd(x.end)) {
            const total = (n: number) =>
              sum(
                analyticTrial.filter((r) => r.account.nature === n),
                (r) => r.balance,
              );
            return [m, total(1), -total(2), -total(3) - total(4)];
          }
          const cum = cumulativeBalancesThroughMonth(x.aggregates.byMonth, m);
          const total = (n: number) => {
            let accSum = 0;
            for (const [accId, bal] of cum.entries()) {
              if (x.accountById.get(accId)?.nature === n) accSum += bal;
            }
            return accSum;
          };
          return [m, total(1), -total(2), -total(3) - total(4)];
        }
        const lines = x.book.rows.filter((l) => l.date <= x.end && l.date.slice(0, 7) <= m);
        const total = (n: number) =>
          sum(
            lines.filter((l) => x.accountById.get(l.account_id)?.nature === n),
            (l) => l.value,
          );
        return [m, total(1), -total(2), -total(3) - total(4)];
      })}
    />
  );
}
