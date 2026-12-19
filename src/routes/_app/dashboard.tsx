import { createFileRoute, Link } from "@tanstack/react-router";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useBankAccounts, useCategories } from "@/hooks/use-cadastros";
import { useBankTransactions, useImportBatches } from "@/hooks/use-extratos";
import {
  useClassificationRules,
  useFinancialTransactions,
  useJournalEntries,
} from "@/hooks/use-financeiro";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  ArrowLeftRight,
  BookOpen,
  Building2,
  Landmark,
  ListTree,
  Tags,
  Upload,
  Wand2,
} from "lucide-react";

export const Route = createFileRoute("/_app/dashboard")({
  component: DashboardPage,
});

function DashboardPage() {
  const { entity } = useEntity();
  const { data: accounts = [] } = useAccounts(entity.id);
  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);
  const { data: transactions = [] } = useBankTransactions(entity.id);
  const { data: batches = [] } = useImportBatches(entity.id);
  const { data: financialTxns = [] } = useFinancialTransactions(entity.id);
  const { data: journalEntries = [] } = useJournalEntries(entity.id);
  const { data: rules = [] } = useClassificationRules(entity.id);

  const pendingFinancial = financialTxns.filter(
    (t) =>
      t.classification_status === "pending" ||
      t.classification_status === "partial" ||
      t.classification_status === "review",
  ).length;
  const postedEntries = journalEntries.filter((e) => e.status === "posted").length;

  const cards = [
    {
      title: "Movimentações Financeiras",
      value: financialTxns.length,
      subtitle: `${pendingFinancial} pendente(s) de classificação`,
      to: "/movimentacoes" as const,
      icon: ArrowLeftRight,
    },
    {
      title: "Lançamentos Contábeis",
      value: journalEntries.length,
      subtitle: `${postedEntries} contabilizado(s)`,
      to: "/lancamentos" as const,
      icon: BookOpen,
    },
    {
      title: "Regras de Classificação",
      value: rules.length,
      subtitle: `${rules.filter((r) => r.is_active).length} ativa(s)`,
      to: "/regras-classificacao" as const,
      icon: Wand2,
    },
    {
      title: "Extratos Bancários",
      value: transactions.length,
      subtitle: `${transactions.filter((t) => t.processing_status === "review").length} para revisão`,
      to: "/extratos" as const,
      icon: Landmark,
    },
    {
      title: "Importações",
      value: batches.length,
      subtitle: batches.length === 1 ? "1 lote importado" : `${batches.length} lotes importados`,
      to: "/importacoes" as const,
      icon: Upload,
    },
    {
      title: "Plano de Contas",
      value: accounts.length,
      subtitle: `${accounts.filter((a) => a.account_type === "analytic").length} analítica(s)`,
      to: "/plano-de-contas" as const,
      icon: ListTree,
    },
    {
      title: "Contas Bancárias",
      value: bankAccounts.length,
      subtitle: `${bankAccounts.filter((b) => b.is_active).length} ativa(s)`,
      to: "/contas-bancarias" as const,
      icon: Building2,
    },
    {
      title: "Categorias Financeiras",
      value: categories.length,
      subtitle: `${categories.filter((c) => c.is_active).length} ativa(s)`,
      to: "/categorias" as const,
      icon: Tags,
    },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Dashboard</h1>
          <p className="text-sm text-muted-foreground">
            {entity.name} · Moeda funcional {entity.functionalCurrency}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" asChild>
            <Link to="/movimentacoes">
              <ArrowLeftRight className="mr-1.5 size-4" />
              Classificar movimentações
            </Link>
          </Button>
          <Button size="sm" asChild>
            <Link to="/importacoes">
              <Upload className="mr-1.5 size-4" />
              Importar extrato
            </Link>
          </Button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((item) => (
          <Link key={item.to} to={item.to} className="block">
            <Card className="transition-colors hover:bg-accent/40">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">{item.title}</CardTitle>
                <item.icon className="size-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-semibold">{item.value}</div>
                <p className="text-xs text-muted-foreground">{item.subtitle}</p>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  );
}
