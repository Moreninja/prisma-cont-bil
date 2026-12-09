import {
  LayoutDashboard,
  Landmark,
  ArrowLeftRight,
  Upload,
  BookOpen,
  Scale,
  Table2,
  LineChart,
  ListTree,
  Building2,
  Users,
  Tags,
  Wand2,
  Flag,
  CalendarRange,
  History,
  Settings,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  title: string;
  to:
    | "/dashboard"
    | "/extratos"
    | "/movimentacoes"
    | "/importacoes"
    | "/lancamentos"
    | "/conciliacao"
    | "/balancete"
    | "/dre"
    | "/plano-de-contas"
    | "/contas-bancarias"
    | "/fornecedores-clientes"
    | "/categorias"
    | "/regras-classificacao"
    | "/saldos-abertura"
    | "/periodos"
    | "/historico"
    | "/configuracoes";
  icon: LucideIcon;
  /** Phase in which the screen is built; absent when it already works. */
  pendingPhase?: number;
}

export const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: "Visão Geral",
    items: [{ title: "Dashboard", to: "/dashboard", icon: LayoutDashboard }],
  },
  {
    label: "Financeiro",
    items: [
      { title: "Extratos Bancários", to: "/extratos", icon: Landmark, pendingPhase: 2 },
      {
        title: "Movimentações Financeiras",
        to: "/movimentacoes",
        icon: ArrowLeftRight,
        pendingPhase: 3,
      },
      { title: "Importações", to: "/importacoes", icon: Upload, pendingPhase: 2 },
    ],
  },
  {
    label: "Contabilidade",
    items: [
      { title: "Lançamentos Contábeis", to: "/lancamentos", icon: BookOpen, pendingPhase: 3 },
      { title: "Conciliação de Saldos", to: "/conciliacao", icon: Scale, pendingPhase: 4 },
      { title: "Balancete", to: "/balancete", icon: Table2, pendingPhase: 4 },
      { title: "DRE", to: "/dre", icon: LineChart, pendingPhase: 4 },
    ],
  },
  {
    label: "Cadastros",
    items: [
      { title: "Plano de Contas", to: "/plano-de-contas", icon: ListTree },
      { title: "Contas Bancárias", to: "/contas-bancarias", icon: Building2 },
      { title: "Fornecedores e Clientes", to: "/fornecedores-clientes", icon: Users },
      { title: "Categorias Financeiras", to: "/categorias", icon: Tags },
      {
        title: "Regras de Classificação",
        to: "/regras-classificacao",
        icon: Wand2,
        pendingPhase: 3,
      },
    ],
  },
  {
    label: "Configurações",
    items: [
      { title: "Saldos de Abertura", to: "/saldos-abertura", icon: Flag, pendingPhase: 4 },
      { title: "Períodos Contábeis", to: "/periodos", icon: CalendarRange, pendingPhase: 5 },
      { title: "Histórico de Alterações", to: "/historico", icon: History, pendingPhase: 5 },
      { title: "Configurações Gerais", to: "/configuracoes", icon: Settings, pendingPhase: 5 },
    ],
  },
];
