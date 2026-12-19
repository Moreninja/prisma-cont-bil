import { useBooks, type Props } from "./shared";
import { Backup, History, Period, Registries, Settings } from "./admin";
import { Trial, Results, Opening, Journal, Evolution } from "./reports";
import { Review, Reconciliation } from "./reconciliation";
import { Titles, Cards, Cashflow } from "./planning";
import { Classify, Dashboard } from "./dashboard";
import { useEntity } from "@/hooks/use-entity";
import { formatDate } from "@/lib/format";
function Content({ x }: Props) {
  switch (x.page) {
    case "balancete":
    case "balanco":
    case "razao":
      return <Trial x={x} />;
    case "dre":
      return <Results x={x} />;
    case "diario":
      return <Journal x={x} rows={x.period} />;
    case "saldos-abertura":
      return <Opening x={x} />;
    case "dfc":
    case "evolucao":
      return <Evolution x={x} />;
    case "conciliacao":
      return <Reconciliation x={x} />;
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
    case "pagar":
    case "receber":
      return <Titles x={x} />;
    case "cartoes":
      return <Cards x={x} />;
    case "fluxo":
      return <Cashflow x={x} />;
    case "classificar":
      return <Classify x={x} />;
    case "contatos":
    case "centros":
    case "orcamento":
      return <Registries x={x} />;
    default:
      return <Dashboard x={x} />;
  }
}
type Page = { page: string; title: string };
export function Workbench(props: Page) {
  const { entity } = useEntity();
  return <Screen key={entity.id + props.page} {...props} />;
}
function Screen({ page, title }: Page) {
  const x = useBooks(page);
  const range = ![
    "configuracoes",
    "backup",
    "contatos",
    "centros",
    "periodos",
    "fluxo",
    "saldos-abertura",
  ].includes(page);
  const invalid =
    x.book.invalid.length || x.book.rows.some((r) => !x.accountById.has(r.account_id));
  const foreign =
    x.book.rows.some((l) => l.currency && l.currency !== x.entity.functionalCurrency) ||
    x.banks.some((b) => b.currency !== x.entity.functionalCurrency);
  return (
    <div className="prisma grid min-w-0 grid-cols-1 gap-5 text-sm">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p>
            {x.entity.name} · {x.entity.functionalCurrency}
          </p>
          <h1 className="text-2xl font-semibold">{title}</h1>
        </div>
        {range && (
          <div className="tools">
            <label>
              De <input type="date" value={x.start} onChange={(e) => x.setStart(e.target.value)} />
            </label>
            <label>
              Até <input type="date" value={x.end} onChange={(e) => x.setEnd(e.target.value)} />
            </label>
          </div>
        )}
      </div>
      <div className="hidden print:block">
        {formatDate(x.start)} — {formatDate(x.end)}
      </div>
      {x.loading ? (
        <p>Conferindo os registros…</p>
      ) : x.error ? (
        <p role="alert">
          Não foi possível carregar todos os dados. Verifique a conexão e as regras do Firestore.{" "}
          {x.error.message}
        </p>
      ) : !x.start || !x.end || x.start > x.end ? (
        <p>Selecione um intervalo válido.</p>
      ) : (invalid || foreign) &&
        [
          "diario",
          "razao",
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
          "fluxo",
        ].includes(page) ? (
        <p role="alert">
          {foreign
            ? "Moedas distintas. A consolidação exige conversão para a moeda funcional."
            : "Existem lançamentos sem partidas completas ou com contas ausentes. Confira o Diário antes de emitir relatórios."}
        </p>
      ) : (
        <Content key={x.start + x.end} x={x} />
      )}
    </div>
  );
}
