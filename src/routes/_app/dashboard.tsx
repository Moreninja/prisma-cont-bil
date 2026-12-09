import { createFileRoute, Link } from "@tanstack/react-router";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useBankAccounts, useCategories, useContacts } from "@/hooks/use-cadastros";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Building2, ListTree, Tags, Users } from "lucide-react";

export const Route = createFileRoute("/_app/dashboard")({
  component: DashboardPage,
});

function DashboardPage() {
  const { entity } = useEntity();
  const { data: accounts = [] } = useAccounts(entity.id);
  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: contacts = [] } = useContacts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);

  const cards = [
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
      title: "Fornecedores e Clientes",
      value: contacts.length,
      subtitle: `${contacts.filter((c) => c.is_active).length} ativo(s)`,
      to: "/fornecedores-clientes" as const,
      icon: Users,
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
    <div className="mx-auto max-w-6xl">
      <div>
        <h1 className="text-lg font-semibold">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          {entity.name} · Moeda funcional {entity.functionalCurrency}
        </p>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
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
