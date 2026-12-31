import { useBooks, type Props } from "./shared";
import { Backup, History, Period, Registries, Settings } from "./admin";
import { Trial, Results, Opening, Evolution } from "./reports";
import { Review, Reconciliation } from "./reconciliation";
import { Cards, Cashflow } from "./planning";
import { Dashboard } from "./dashboard";
import { useEntity } from "@/hooks/use-entity";
import { formatDate } from "@/lib/format";
import { PeriodFilterBar } from "@/components/period-filter-bar";
function Content({ x, title }: Props & { title: string }) {
  switch (x.page) {
    case "balancete":
    case "balanco":
      return <Trial x={x} />;
    case "dre":
      return <Results x={x} />;
    case "saldos-abertura":
      return <Opening x={x} />;
    case "dfc":
    case "evolucao":
      return <Evolution x={x} />;
    case "conciliacao":
      return <Reconciliation x={x} title={title} />;
    case "patrimonial":
    case "resultado":
      return <Review x={x} />;
    case "historico":
      return <History x={x} />;
    case "configuracoes":
      return <Settings x={x} />;
    case "backup":
      return <Backup x={x} />;
    case "periodos":
      return <Period x={x} />;
    case "fluxo":
      return <Cashflow x={x} />;
    case "cartoes":
      return <Cards x={x} />;
    case "centros":
      return <Registries x={x} />;
    case "dashboard":
    case "pendencias":
      return <Dashboard x={x} />;
    default:
      return (
        <div role="alert" className="rounded-xl border p-4 text-sm text-muted-foreground">
          Tela não reconhecida ({x.page}).
        </div>
      );
  }
}
type Page = { page: string; title: string };
export function Workbench(props: Page) {
  const { entity } = useEntity();
  return <Screen key={entity.id + props.page} {...props} />;
}
function Screen({ page, title }: Page) {
  const x = useBooks(page);
  const isReconciliation = page === "conciliacao";
  const range = ![
    "fluxo",
    "configuracoes",
    "backup",
    "centros",
    "periodos",
    "saldos-abertura",
    "patrimonial",
  ].includes(page);
  const invalid =
    x.book.invalid.length || x.book.rows.some((r) => !x.accountById.has(r.account_id));
  const foreign =
    x.book.rows.some((l) => l.currency && l.currency !== x.entity.functionalCurrency) ||
    x.banks.some((b) => b.currency !== x.entity.functionalCurrency);
  const showOuterHeader =
    !isReconciliation || x.loading || Boolean(x.error) || Boolean(invalid || foreign);

  return (
    <div
      className={
        isReconciliation
          ? "prisma flex min-h-0 min-w-0 flex-1 flex-col gap-4 text-sm"
          : "prisma grid min-w-0 grid-cols-1 gap-6 text-sm"
      }
    >
      {showOuterHeader && (
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-muted-foreground">
              {x.entity.name} · {x.entity.functionalCurrency}
            </p>
            <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
              {title}
            </h1>
          </div>
          {range && (
            <PeriodFilterBar
              variant="workbench"
              startInput={x.startInput}
              endInput={x.endInput}
              dateError={x.dateError}
              activePreset={x.activePreset}
              onStartChange={x.setStart}
              onEndChange={x.setEnd}
              onApplyPreset={x.applyPreset}
              onRestoreValid={x.restoreValid}
            />
          )}
        </div>
      )}
      <div className="hidden print:block">
        {formatDate(x.start)} — {formatDate(x.end)}
      </div>
      {x.loading ? (
        <p role="status" aria-live="polite" className="text-muted-foreground">
          Conferindo os registros…
        </p>
      ) : x.error ? (
        <div
          role="alert"
          className="space-y-2 rounded-2xl border border-destructive/30 bg-destructive/5 p-5"
        >
          <p>
            Não foi possível carregar todos os dados. Verifique a conexão e as regras do Firestore.{" "}
            {x.error.message}
          </p>
          <button type="button" onClick={() => void x.retry()}>
            Tentar novamente
          </button>
        </div>
      ) : (invalid || foreign) &&
        [
          "cartoes",
          "evolucao",
          "dre",
          "dfc",
          "balanco",
          "balancete",
          "periodos",
          "conciliacao",
          "patrimonial",
          "resultado",
          "dashboard",
        ].includes(page) ? (
        <p
          role="alert"
          className="rounded-2xl border border-destructive/30 bg-destructive/5 p-4 text-destructive"
        >
          {foreign
            ? "Moedas distintas. A consolidação exige conversão para a moeda funcional."
            : "Existem lançamentos sem partidas completas ou com contas ausentes. Confira os Lançamentos antes de emitir relatórios."}
        </p>
      ) : (
        <Content
          key={page === "patrimonial" ? "patrimonial" : x.start + x.end}
          x={x}
          title={title}
        />
      )}
    </div>
  );
}
