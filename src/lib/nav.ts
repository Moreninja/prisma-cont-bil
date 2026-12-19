import {
  Archive,
  ArrowLeftRight,
  BookOpen,
  Building2,
  CalendarRange,
  CreditCard,
  Flag,
  History,
  Landmark,
  LayoutDashboard,
  LineChart,
  ListTree,
  Scale,
  Settings,
  Table2,
  Tags,
  Upload,
  Users,
  Wand2,
  type LucideIcon,
} from "lucide-react";
export interface NavItem {
  title: string;
  icon: LucideIcon;
  pendingPhase?: number;
  to:
    | "/dashboard"
    | "/pendencias"
    | "/extratos"
    | "/movimentacoes"
    | "/classificar"
    | "/pagar"
    | "/receber"
    | "/cartoes"
    | "/fluxo"
    | "/orcamento"
    | "/importacoes"
    | "/lancamentos"
    | "/diario"
    | "/razao"
    | "/saldos-abertura"
    | "/periodos"
    | "/conciliacao"
    | "/patrimonial"
    | "/resultado"
    | "/balancete"
    | "/balanco"
    | "/dre"
    | "/dfc"
    | "/evolucao"
    | "/plano-de-contas"
    | "/contas-bancarias"
    | "/contatos"
    | "/categorias"
    | "/centros"
    | "/regras-classificacao"
    | "/configuracoes"
    | "/historico"
    | "/backup";
}
export const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: "Visão geral",
    items: [
      { to: "/dashboard", title: "Visão geral", icon: LayoutDashboard },
      { to: "/pendencias", title: "Pendências", icon: Flag },
    ],
  },
  {
    label: "Financeiro",
    items: [
      { to: "/extratos", title: "Extratos bancários", icon: Landmark },
      { to: "/movimentacoes", title: "Movimentações", icon: ArrowLeftRight },
      { to: "/classificar", title: "Classificação em lote", icon: Wand2 },
      { to: "/pagar", title: "Contas a pagar", icon: CalendarRange },
      { to: "/receber", title: "Contas a receber", icon: CalendarRange },
      { to: "/cartoes", title: "Cartões de crédito", icon: CreditCard },
      { to: "/fluxo", title: "Fluxo projetado", icon: LineChart },
      { to: "/orcamento", title: "Orçamento", icon: Table2 },
      { to: "/importacoes", title: "Importações", icon: Upload },
    ],
  },
  {
    label: "Contabilidade",
    items: [
      { to: "/lancamentos", title: "Lançamentos", icon: BookOpen },
      { to: "/diario", title: "Livro Diário", icon: BookOpen },
      { to: "/razao", title: "Razão", icon: ListTree },
      { to: "/saldos-abertura", title: "Saldos de abertura", icon: Flag },
      { to: "/periodos", title: "Períodos contábeis", icon: CalendarRange },
    ],
  },
  {
    label: "Conciliação",
    items: [
      { to: "/conciliacao", title: "Bancária", icon: Scale },
      { to: "/patrimonial", title: "Patrimonial", icon: Scale },
      { to: "/resultado", title: "Conferência de resultado", icon: Scale },
    ],
  },
  {
    label: "Demonstrações",
    items: [
      { to: "/balancete", title: "Balancete", icon: Table2 },
      { to: "/balanco", title: "Balanço patrimonial", icon: Scale },
      { to: "/dre", title: "DRE", icon: LineChart },
      { to: "/dfc", title: "DFC", icon: ArrowLeftRight },
      { to: "/evolucao", title: "Evolução patrimonial", icon: LineChart },
    ],
  },
  {
    label: "Cadastros",
    items: [
      { to: "/plano-de-contas", title: "Plano de contas", icon: ListTree },
      { to: "/contas-bancarias", title: "Contas bancárias", icon: Building2 },
      { to: "/contatos", title: "Clientes e fornecedores", icon: Users },
      { to: "/categorias", title: "Categorias", icon: Tags },
      { to: "/centros", title: "Centros de custo", icon: Tags },
      { to: "/regras-classificacao", title: "Regras de classificação", icon: Wand2 },
    ],
  },
  {
    label: "Configurações",
    items: [
      { to: "/configuracoes", title: "Parâmetros e acesso", icon: Settings },
      { to: "/historico", title: "Histórico", icon: History },
      { to: "/backup", title: "Backup e restauração", icon: Archive },
    ],
  },
];
