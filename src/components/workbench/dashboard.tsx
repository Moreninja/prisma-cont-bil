import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Landmark,
  Layers,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { month, sum } from "@/lib/books";
import { buildMonthlyResultSeries, buildTopResultExpenses } from "@/lib/dashboard-result";
import { cumulativeBalancesThroughMonth } from "@/lib/monthly-aggregates";
import { formatDate } from "@/lib/format";
import { cents } from "@/lib/posting";
import { getBankLedgerDisplayName, getBankSecondaryMeta } from "@/lib/bank-display";
import { available } from "./flow";
import { Grid, money, type Props } from "./shared";

const PT_MONTHS = [
  "Jan",
  "Fev",
  "Mar",
  "Abr",
  "Mai",
  "Jun",
  "Jul",
  "Ago",
  "Set",
  "Out",
  "Nov",
  "Dez",
];

function shortMonthLabel(ym: string): string {
  const [year, m] = ym.split("-");
  const idx = Number(m) - 1;
  if (!year || Number.isNaN(idx) || idx < 0 || idx > 11) return ym;
  return `${PT_MONTHS[idx]}/${year.slice(2)}`;
}

function monthEndDate(ym: string, clampEnd: string): string {
  const [yStr, mStr] = ym.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  if (!y || !m) return clampEnd;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const candidate = `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`;
  return candidate > clampEnd ? clampEnd : candidate;
}

interface SmoothAreaPoint {
  key: string;
  label: string;
  valueCents: number;
}

function buildSmoothPaths(points: { x: number; y: number }[], baselineY: number) {
  if (points.length === 0) return { line: "", area: "" };
  if (points.length === 1) {
    const p = points[0]!;
    return {
      line: `M ${p.x} ${p.y}`,
      area: `M ${p.x} ${baselineY} L ${p.x} ${p.y} L ${p.x} ${baselineY} Z`,
    };
  }
  let line = `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[Math.min(points.length - 1, i + 2)]!;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    line += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const area = `${line} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
  return { line, area };
}

function SmoothBalanceChart({ series, currency }: { series: SmoothAreaPoint[]; currency: string }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const width = 640;
  const height = 200;
  const padTop = 18;
  const padBottom = 30;
  const padX = 18;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBottom;
  const baselineY = padTop + plotH;

  const vals = series.map((s) => s.valueCents);
  const rawMin = vals.length ? Math.min(...vals) : 0;
  const rawMax = vals.length ? Math.max(...vals) : 100;
  const span = rawMax - rawMin;
  const padVal = span === 0 ? Math.max(100, Math.abs(rawMax) * 0.15) : span * 0.18;
  const minVal = rawMin - padVal;
  const maxVal = rawMax + padVal;
  const range = Math.max(1, maxVal - minVal);

  const coords = series.map((pt, idx) => {
    const x = series.length > 1 ? padX + (idx / (series.length - 1)) * plotW : padX + plotW / 2;
    const y = padTop + (1 - (pt.valueCents - minVal) / range) * plotH;
    return { x, y, pt };
  });

  const { line, area } = buildSmoothPaths(
    coords.map((c) => ({ x: c.x, y: c.y })),
    baselineY,
  );

  const activeIdx = hoveredIdx ?? series.length - 1;
  const activeCoord = coords[activeIdx];
  const gradientId = "mercury-balance-gradient";

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>Evolução nos últimos 6 meses</span>
        {activeCoord && (
          <span className="font-medium tabular-nums text-foreground">
            {activeCoord.pt.label}: {currency} {money(activeCoord.pt.valueCents)}
          </span>
        )}
      </div>
      <div className="relative w-full">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-48 w-full overflow-visible"
          role="img"
          aria-label="Gráfico de evolução do saldo nos últimos 6 meses"
          onMouseLeave={() => setHoveredIdx(null)}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.2" />
              <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {[0.15, 0.5, 0.85].map((ratio) => {
            const y = padTop + ratio * plotH;
            return (
              <line
                key={ratio}
                x1={padX}
                x2={width - padX}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeOpacity="0.65"
                strokeDasharray="3 4"
                strokeWidth="1"
              />
            );
          })}

          {area && <path d={area} fill={`url(#${gradientId})`} />}
          {line && (
            <path
              d={line}
              fill="none"
              stroke="var(--primary)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {activeCoord && (
            <line
              x1={activeCoord.x}
              x2={activeCoord.x}
              y1={padTop}
              y2={baselineY}
              stroke="var(--primary)"
              strokeOpacity="0.28"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          )}

          {coords.map((c, idx) => {
            const isSelected = idx === activeIdx;
            const slotWidth = series.length > 1 ? plotW / (series.length - 1) : plotW;
            return (
              <g key={c.pt.key}>
                <rect
                  x={Math.max(0, c.x - slotWidth / 2)}
                  y={0}
                  width={slotWidth}
                  height={height}
                  fill="transparent"
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredIdx(idx)}
                />
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={isSelected ? 5 : 3}
                  fill={isSelected ? "var(--primary)" : "var(--card)"}
                  stroke="var(--primary)"
                  strokeWidth={isSelected ? 2.5 : 1.75}
                />
                <text
                  x={c.x}
                  y={height - 6}
                  textAnchor="middle"
                  className="fill-muted-foreground text-[11px] font-medium"
                >
                  {c.pt.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

const BANK_DOT_COLORS = [
  "bg-indigo-500",
  "bg-emerald-500",
  "bg-sky-500",
  "bg-amber-500",
  "bg-violet-500",
  "bg-rose-500",
];

export function Dashboard({ x }: Props) {
  const [heroMode, setHeroMode] = useState<"cash" | "networth">("cash");

  const financial = x.financial.filter(
    (f) => x.within(f.txn_date) && !f.is_transfer && f.classification_status !== "ignored",
  );
  const unposted = financial.filter((f) => f.accounting_status === "pending");
  const synced = new Set(x.financial.map((f) => f.bank_transaction_id));
  const missing = x.transactions.filter(
    (t) =>
      x.within(t.txn_date) &&
      !synced.has(t.id) &&
      !["duplicate", "ignored"].includes(t.processing_status),
  );
  const draftEntries = x.entries.filter((e) => x.within(e.entry_date) && e.status === "draft");

  const { net, revenue, expense } = x.resultSummary;
  const groups = x.trial.filter((r) => r.account.account_type === "analytic");
  const trialByAccountId = useMemo(() => new Map(x.trial.map((r) => [r.account.id, r])), [x.trial]);

  const assets = sum(
    groups.filter((r) => r.account.nature === 1),
    (r) => r.balance,
  );
  const liabilities = -sum(
    groups.filter((r) => r.account.nature === 2),
    (r) => r.balance,
  );
  const equity = -sum(
    groups.filter((r) => [3, 4].includes(r.account.nature)),
    (r) => r.balance,
  );

  const aggByMonth = x.aggregates?.initialized ? x.aggregates.byMonth : null;
  const hasLedgerAggregates = Boolean(aggByMonth && aggByMonth.size > 0);
  const endYm = x.end.slice(0, 7);

  const cashTotal = hasLedgerAggregates
    ? sum(x.banks, (b) => trialByAccountId.get(b.ledger_account_id)?.balance ?? 0)
    : available(x, x.end);

  const monthKeys = useMemo(
    () => Array.from({ length: 6 }, (_, i) => month(x.end, i - 5).slice(0, 7)),
    [x.end],
  );

  const cashSeries: SmoothAreaPoint[] = useMemo(
    () =>
      monthKeys.map((ym) => {
        if (hasLedgerAggregates && aggByMonth) {
          if (ym === endYm) {
            return { key: ym, label: shortMonthLabel(ym), valueCents: cashTotal };
          }
          const cum = cumulativeBalancesThroughMonth(aggByMonth, ym);
          const valueCents = sum(x.banks, (b) => cum.get(b.ledger_account_id) ?? 0);
          return { key: ym, label: shortMonthLabel(ym), valueCents };
        }
        return {
          key: ym,
          label: shortMonthLabel(ym),
          valueCents: available(x, monthEndDate(ym, x.end)),
        };
      }),
    [monthKeys, hasLedgerAggregates, aggByMonth, endYm, cashTotal, x],
  );

  const netWorthSeries: SmoothAreaPoint[] = useMemo(
    () =>
      monthKeys.map((ym) => {
        if (aggByMonth) {
          if (ym === endYm) {
            return { key: ym, label: shortMonthLabel(ym), valueCents: equity };
          }
          const cum = cumulativeBalancesThroughMonth(aggByMonth, ym);
          let valueCents = 0;
          for (const [accId, bal] of cum.entries()) {
            const acc = x.accountById.get(accId);
            if (acc && (acc.nature === 3 || acc.nature === 4)) {
              valueCents -= bal;
            }
          }
          return { key: ym, label: shortMonthLabel(ym), valueCents };
        }
        const cutoff = monthEndDate(ym, x.end);
        const valueCents = -sum(
          x.book.rows.filter((l) => {
            if (l.date > cutoff) return false;
            const acc = x.accountById.get(l.account_id);
            return acc ? acc.nature === 3 || acc.nature === 4 : false;
          }),
          (l) => l.value,
        );
        return {
          key: ym,
          label: shortMonthLabel(ym),
          valueCents,
        };
      }),
    [monthKeys, aggByMonth, endYm, equity, x.book.rows, x.accountById, x.end],
  );

  const activeSeries = heroMode === "cash" ? cashSeries : netWorthSeries;
  const heroValue = heroMode === "cash" ? cashTotal : equity;
  const firstPointVal = activeSeries[0]?.valueCents ?? heroValue;
  const heroDelta = heroValue - firstPointVal;
  const heroDeltaPct =
    firstPointVal !== 0 ? ((heroDelta / Math.abs(firstPointVal)) * 100).toFixed(1) : null;

  const moves = useMemo(
    () =>
      buildMonthlyResultSeries({
        monthKeys,
        endDate: x.end,
        accountById: x.accountById,
        aggByMonth,
        bookRows: x.book.rows,
        boundaryRows: x.boundaryRows,
      }).map((pt) => ({
        d: pt.ym,
        label: shortMonthLabel(pt.ym),
        income: pt.revenue,
        expense: pt.expense,
      })),
    [monthKeys, x.end, x.accountById, aggByMonth, x.book.rows, x.boundaryRows],
  );
  const maxMove = Math.max(1, ...moves.flatMap((r) => [r.income, r.expense]));

  const bankSummaries = x.banks.map((b, idx) => {
    const ledgerBalance = trialByAccountId.get(b.ledger_account_id)?.balance ?? 0;
    const pendingInPeriod =
      missing.filter((t) => t.bank_account_id === b.id).length +
      unposted.filter((f) => f.bank_account_id === b.id).length;
    const statementBalance = hasLedgerAggregates
      ? ledgerBalance
      : available({ ...x, banks: [b] }, x.end);
    const diff = hasLedgerAggregates ? 0 : statementBalance - ledgerBalance;
    return {
      id: b.id,
      name: getBankLedgerDisplayName(b, x.accountById),
      secondaryMeta: getBankSecondaryMeta(b, x.accountById),
      institution: b.institution_name,
      statementBalance,
      ledgerBalance,
      diff,
      pendingInPeriod,
      hasLedgerAggregates,
      dotClass: BANK_DOT_COLORS[idx % BANK_DOT_COLORS.length]!,
    };
  });
  const reconciledBanksCount = bankSummaries.filter((b) =>
    b.hasLedgerAggregates ? b.pendingInPeriod === 0 : b.diff === 0,
  ).length;

  const expenses = useMemo(
    () => buildTopResultExpenses(x.resultSummary.byAccount, x.accountById),
    [x.resultSummary.byAccount, x.accountById],
  );
  const totalResultExpense = Math.max(
    1,
    sum(expenses, (e) => e.value),
  );

  const pendingTotalCount = missing.length + unposted.length + draftEntries.length;
  const currency = x.entity.functionalCurrency;
  const grossPatrimony = Math.max(1, Math.abs(assets) + Math.abs(liabilities));
  const assetBarPct = Math.min(100, Math.round((Math.max(0, assets) / grossPatrimony) * 100));

  if (x.page === "pendencias") {
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/80 bg-card p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
          <div>
            <h2 className="font-display text-base font-semibold text-foreground">
              Central de pendências ({pendingTotalCount})
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Itens aguardando classificação, conciliação bancária ou confirmação de lançamento.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/conciliacao"
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium !text-primary-foreground !no-underline shadow-xs transition-colors hover:bg-primary/90"
            >
              Ir para Conciliação <ArrowUpRight className="size-3.5" />
            </Link>
            <Link
              to="/importacoes"
              className="inline-flex items-center gap-1.5 rounded-lg border border-input bg-card px-3 py-2 text-xs font-medium !text-foreground !no-underline transition-colors hover:bg-accent/70"
            >
              Importar extratos
            </Link>
            <Link
              to="/lancamentos"
              className="inline-flex items-center gap-1.5 rounded-lg border border-input bg-card px-3 py-2 text-xs font-medium !text-foreground !no-underline transition-colors hover:bg-accent/70"
            >
              Lançamentos
            </Link>
          </div>
        </div>

        <Grid
          headers={["Data", "Pendência", "Descrição", "Valor"]}
          rows={[
            ...missing.map((t) => [
              formatDate(t.txn_date),
              "Classificar / Conciliar",
              t.original_description,
              cents(t.amount),
            ]),
            ...unposted.map((f) => [
              formatDate(f.txn_date),
              f.classification_status === "classified" ? "Contabilizar" : "Classificar",
              f.description,
              cents(f.amount),
            ]),
            ...draftEntries.map((e) => [
              formatDate(e.entry_date),
              "Rascunho contábil",
              e.description,
              cents(e.total_debit),
            ]),
          ]}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* HERO ROW: Mercury Balance/Net Worth + Smooth Area Chart (Left) & Monarch Money Rail (Right) */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.72fr)_minmax(310px,1fr)]">
        {/* Left: Primary Hero Card */}
        <section className="!space-y-6 !p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                {heroMode === "cash"
                  ? "Caixa disponível consolidado"
                  : "Patrimônio líquido com resultado"}
              </div>
              <div className="flex flex-wrap items-baseline gap-3">
                <div className="font-display text-3xl font-semibold tracking-tight tabular-nums text-foreground sm:text-4xl">
                  <span className="mr-1.5 text-lg font-medium text-muted-foreground">
                    {currency}
                  </span>
                  {money(heroValue)}
                </div>
                <span
                  className={`text-xs font-medium tabular-nums ${
                    heroDelta >= 0 ? "text-positive" : "text-negative"
                  }`}
                >
                  {heroDelta >= 0 ? "+" : "−"}
                  {money(Math.abs(heroDelta))}
                  {heroDeltaPct !== null
                    ? ` (${heroDelta >= 0 ? "+" : ""}${heroDeltaPct}%)`
                    : ""}{" "}
                  em 6 meses
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {x.canEdit && (
                <button
                  type="button"
                  disabled={x.rebuildingAggregates || x.busy}
                  onClick={() => void x.rebuildAggregates()}
                  title="Recalcula os resumos mensais a partir dos lançamentos contabilizados"
                  className="inline-flex items-center gap-1.5 !rounded-xl !border-border/80 !bg-card !px-3 !py-1.5 !text-xs !font-medium !text-muted-foreground hover:!text-foreground"
                >
                  <RefreshCw
                    className={`size-3.5 ${x.rebuildingAggregates ? "animate-spin" : ""}`}
                  />
                  {x.rebuildingAggregates ? "Recalculando…" : "Recalcular resumos"}
                </button>
              )}
              <div className="inline-flex items-center rounded-xl border border-border/80 bg-muted/50 p-1">
                <button
                  type="button"
                  className={`!rounded-lg !border-transparent !px-3 !py-1.5 !text-xs !shadow-none ${
                    heroMode === "cash"
                      ? "!bg-card !text-foreground shadow-[0_1px_2px_rgba(15,23,42,0.06)]"
                      : "!bg-transparent !text-muted-foreground hover:!text-foreground"
                  }`}
                  onClick={() => setHeroMode("cash")}
                >
                  Caixa
                </button>
                <button
                  type="button"
                  className={`!rounded-lg !border-transparent !px-3 !py-1.5 !text-xs !shadow-none ${
                    heroMode === "networth"
                      ? "!bg-card !text-foreground shadow-[0_1px_2px_rgba(15,23,42,0.06)]"
                      : "!bg-transparent !text-muted-foreground hover:!text-foreground"
                  }`}
                  onClick={() => setHeroMode("networth")}
                >
                  Patrimônio
                </button>
              </div>
            </div>
          </div>

          <SmoothBalanceChart series={activeSeries} currency={currency} />

          {/* Clean Inline Result Strip */}
          <div className="grid gap-4 border-t border-border/70 pt-5 sm:grid-cols-3">
            <div className="space-y-1">
              <div className="text-xs text-muted-foreground">Receitas líquidas</div>
              <div className="font-display text-lg font-semibold tabular-nums text-positive">
                {money(revenue)}
              </div>
            </div>
            <div className="space-y-1 sm:border-l sm:border-border/60 sm:pl-4">
              <div className="text-xs text-muted-foreground">Despesas líquidas</div>
              <div className="font-display text-lg font-semibold tabular-nums text-foreground">
                {money(expense)}
              </div>
            </div>
            <div className="space-y-1 sm:border-l sm:border-border/60 sm:pl-4">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Resultado contábil</span>
                {revenue > 0 && (
                  <span className="tabular-nums font-medium">
                    {((net / revenue) * 100).toFixed(1)}%
                  </span>
                )}
              </div>
              <div
                className={`font-display text-lg font-semibold tabular-nums ${
                  net >= 0 ? "text-positive" : "text-negative"
                }`}
              >
                {money(net)}
              </div>
            </div>
          </div>
        </section>

        {/* Right: Monarch Money Summary Rail */}
        <div className="flex flex-col gap-5">
          {/* Accounts Card */}
          <section className="!space-y-4 !p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Landmark className="size-4 text-primary" />
                <h2 className="!text-sm">Contas bancárias</h2>
              </div>
              <Link
                to="/conciliacao"
                className="inline-flex items-center gap-1 text-xs font-medium text-primary !no-underline hover:underline"
              >
                Conciliar <ArrowUpRight className="size-3.5" />
              </Link>
            </div>

            {bankSummaries.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Nenhuma conta bancária cadastrada.{" "}
                <Link to="/contas-bancarias">Cadastrar conta</Link>
              </p>
            ) : (
              <div className="divide-y divide-border/60">
                {bankSummaries.map((b) => (
                  <div
                    key={b.id}
                    className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className={`size-2 shrink-0 rounded-full ${b.dotClass}`} />
                      <div className="min-w-0">
                        <div
                          className="truncate text-[13px] font-medium text-foreground"
                          title={b.secondaryMeta ? `${b.name} · ${b.secondaryMeta}` : b.name}
                        >
                          {b.name}
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          {b.hasLedgerAggregates ? (
                            b.pendingInPeriod === 0 ? (
                              <span className="text-positive">Em dia no período</span>
                            ) : (
                              <span className="text-warning">
                                {b.pendingInPeriod} pendência(s) no período
                              </span>
                            )
                          ) : b.diff === 0 ? (
                            <span className="text-positive">Conciliado com razão</span>
                          ) : (
                            <span className="text-warning">Dif. razão: {money(b.diff)}</span>
                          )}
                          {b.secondaryMeta && (
                            <span className="ml-1.5 opacity-75">· {b.secondaryMeta}</span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="text-right tabular-nums">
                      <div className="text-[13px] font-semibold text-foreground">
                        {money(b.statementBalance)}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {b.hasLedgerAggregates
                          ? "Saldo contábil"
                          : `Razão ${money(b.ledgerBalance)}`}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-border/70 pt-3 text-xs text-muted-foreground">
              <span>
                {hasLedgerAggregates ? "Contas em dia no período" : "Bancos sem diferença"}
              </span>
              <span className="font-semibold tabular-nums text-foreground">
                {reconciledBanksCount} / {bankSummaries.length}
              </span>
            </div>
          </section>

          {/* Monarch Money Net Worth Breakdown Card */}
          <section className="!space-y-4 !p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="size-4 text-primary" />
                <h2 className="!text-sm">Resumo patrimonial</h2>
              </div>
              <Link
                to="/balanco"
                className="inline-flex items-center gap-1 text-xs font-medium text-primary !no-underline hover:underline"
              >
                Balanço <ArrowUpRight className="size-3.5" />
              </Link>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-300"
                style={{ width: `${assetBarPct}%` }}
              />
            </div>

            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-muted-foreground">
                  <span className="size-2 rounded-full bg-primary" />
                  Ativos
                </span>
                <span className="font-semibold tabular-nums text-foreground">{money(assets)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-muted-foreground">
                  <span className="size-2 rounded-full bg-muted-foreground/45" />
                  Passivos
                </span>
                <span className="font-semibold tabular-nums text-foreground">
                  {money(liabilities)}
                </span>
              </div>
              <div className="flex items-center justify-between border-t border-border/70 pt-2.5">
                <span className="font-medium text-foreground">Patrimônio líquido</span>
                <span className="font-display text-sm font-semibold tabular-nums text-foreground">
                  {money(equity)}
                </span>
              </div>
            </div>
          </section>
        </div>
      </div>

      {/* SECONDARY ANALYTICS ROW */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="!space-y-4 !p-6">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2>Entradas e saídas mensais</h2>
              <p className="text-xs">
                Últimos 6 meses · receitas e despesas líquidas do resultado, sem saldo anterior e
                sem transferências
              </p>
            </div>
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-positive" /> Receitas
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-primary/70" /> Despesas
              </span>
            </div>
          </div>
          <div className="space-y-3 pt-1">
            {moves.map((m) => (
              <div
                key={m.d}
                className="grid grid-cols-[3.5rem_1fr_7rem] items-center gap-3 text-xs"
              >
                <span className="font-medium text-muted-foreground">{m.label}</span>
                <div className="space-y-1.5">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted/60">
                    <div
                      className="h-full rounded-full bg-positive transition-all duration-300"
                      style={{ width: `${Math.min(100, (m.income / maxMove) * 100)}%` }}
                    />
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted/60">
                    <div
                      className="h-full rounded-full bg-primary/70 transition-all duration-300"
                      style={{ width: `${Math.min(100, (m.expense / maxMove) * 100)}%` }}
                    />
                  </div>
                </div>
                <div className="text-right tabular-nums leading-tight">
                  <div className="font-medium text-positive">{money(m.income)}</div>
                  <div className="text-muted-foreground">{money(m.expense)}</div>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="!space-y-4 !p-6">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2>Maiores despesas</h2>
              <p className="text-xs">
                Despesas líquidas do resultado no período (débito menos crédito, sem saldo anterior)
              </p>
            </div>
            <Link
              to="/dre"
              className="inline-flex items-center gap-1 text-xs font-medium text-primary !no-underline hover:underline"
            >
              Ver DRE <ArrowUpRight className="size-3.5" />
            </Link>
          </div>
          {!expenses.length ? (
            <div className="flex min-h-36 flex-col items-center justify-center rounded-xl border border-dashed border-border/80 p-6 text-center text-xs text-muted-foreground">
              <Wallet className="mb-2 size-5 text-muted-foreground/60" />
              Contabilize despesas na Conciliação Bancária ou em Lançamentos para acompanhar o
              resultado do período.
            </div>
          ) : (
            <div className="space-y-3.5 pt-1">
              {expenses.slice(0, 6).map((c) => {
                const sharePct = Math.round((c.value / totalResultExpense) * 100);
                const widthPct = Math.max(4, Math.round((c.value / expenses[0]!.value) * 100));
                return (
                  <div key={c.id} className="space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="truncate font-medium text-foreground"
                        title={`${c.code} · ${c.name}`}
                      >
                        {c.name}
                      </span>
                      <span className="shrink-0 tabular-nums text-foreground">
                        <span className="mr-2 text-[11px] text-muted-foreground">{sharePct}%</span>
                        <strong>{money(c.value)}</strong>
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted/60">
                      <div
                        className="h-full rounded-full bg-primary/80 transition-all duration-300"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* ACTIONABLE PENDÊNCIAS FOOTER STRIP */}
      <section className="!p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {pendingTotalCount === 0 ? (
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-positive-muted text-positive">
                <CheckCircle2 className="size-4" />
              </span>
            ) : (
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
                <Clock className="size-4" />
              </span>
            )}
            <div>
              <h2 className="!text-sm">
                {pendingTotalCount === 0
                  ? "Tudo em dia no período"
                  : `${pendingTotalCount} pendência(s) aguardando revisão`}
              </h2>
              <p className="text-xs text-muted-foreground">
                {pendingTotalCount === 0
                  ? "Todos os extratos importados e lançamentos do período estão conciliados."
                  : `${missing.length + unposted.length} item(ns) bancário(s) para classificar/conciliar e ${draftEntries.length} rascunho(s) contábil(is).`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/conciliacao"
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium !text-primary-foreground !no-underline shadow-xs transition-colors hover:bg-primary/90"
            >
              Classificar e conciliar <ArrowUpRight className="size-3.5" />
            </Link>
            <Link
              to="/importacoes"
              className="inline-flex items-center gap-1.5 rounded-lg border border-input bg-card px-3 py-2 text-xs font-medium !text-foreground !no-underline transition-colors hover:bg-accent/70"
            >
              Importar extratos
            </Link>
            {pendingTotalCount > 0 && (
              <Link
                to="/pendencias"
                className="inline-flex items-center gap-1.5 rounded-lg border border-input bg-card px-3 py-2 text-xs font-medium !text-foreground !no-underline transition-colors hover:bg-accent/70"
              >
                Ver pendências ({pendingTotalCount})
              </Link>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
