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
    | "/cartoes"
    | "/fluxo"
    | "/importacoes"
    | "/lancamentos"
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
    | "/categorias"
    | "/centros"
    | "/regras-classificacao"
    | "/configuracoes"
    | "/historico"
    | "/backup";
}

export interface NavGroup {
  id: string;
  label: string;
  collapsible: boolean;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: "principal",
    label: "Principal",
    collapsible: false,
    items: [
      { to: "/dashboard", title: "Visão Geral", icon: LayoutDashboard },
      { to: "/pendencias", title: "Pendências", icon: Flag },
    ],
  },
  {
    id: "financeiro",
    label: "Financeiro",
    collapsible: true,
    items: [
      { to: "/extratos", title: "Extratos Bancários", icon: Landmark },
      { to: "/cartoes", title: "Cartões de Crédito", icon: CreditCard },
      { to: "/fluxo", title: "Fluxo de Caixa", icon: ArrowLeftRight },
      { to: "/importacoes", title: "Importações", icon: Upload },
    ],
  },
  {
    id: "contabilidade",
    label: "Contabilidade",
    collapsible: true,
    items: [
      { to: "/conciliacao", title: "Conciliação Bancária", icon: Scale },
      { to: "/patrimonial", title: "Conciliação Geral", icon: Scale },
      { to: "/resultado", title: "Conciliação do Resultado", icon: Scale },
      { to: "/lancamentos", title: "Lançamentos", icon: BookOpen },
      { to: "/saldos-abertura", title: "Saldos de Abertura", icon: Flag },
    ],
  },
  {
    id: "relatorios",
    label: "Relatórios",
    collapsible: true,
    items: [
      { to: "/balancete", title: "Balancete", icon: Table2 },
      { to: "/balanco", title: "Balanço Patrimonial", icon: Scale },
      { to: "/dre", title: "DRE", icon: LineChart },
      { to: "/dfc", title: "DFC", icon: ArrowLeftRight },
      { to: "/evolucao", title: "Evolução Patrimonial", icon: LineChart },
    ],
  },
  {
    id: "utilitarios",
    label: "Utilitários",
    collapsible: true,
    items: [
      { to: "/periodos", title: "Encerramento de Períodos", icon: CalendarRange },
      { to: "/configuracoes", title: "Parâmetros e Acesso", icon: Settings },
      { to: "/historico", title: "Histórico", icon: History },
      { to: "/backup", title: "Backup e Restauração", icon: Archive },
    ],
  },
  {
    id: "cadastros",
    label: "Cadastros",
    collapsible: true,
    items: [
      { to: "/plano-de-contas", title: "Plano de Contas", icon: ListTree },
      { to: "/contas-bancarias", title: "Contas Bancárias", icon: Building2 },
      { to: "/categorias", title: "Categorias", icon: Tags },
      { to: "/centros", title: "Centros de Custo", icon: Tags },
      { to: "/regras-classificacao", title: "Regras de Classificação", icon: Wand2 },
    ],
  },
];

export const NAV_ACCORDION_STORAGE_KEY = "prisma_sidebar_open_groups_v1";

const COLLAPSIBLE_GROUP_IDS = new Set(NAV_GROUPS.filter((g) => g.collapsible).map((g) => g.id));

export function findGroupIdForPathname(pathname: string): string | null {
  for (const group of NAV_GROUPS) {
    if (group.items.some((item) => item.to === pathname)) {
      return group.collapsible ? group.id : null;
    }
  }
  return null;
}

export function getInitialOpenGroupIds(
  pathname: string,
  storedIds?: readonly string[] | null,
): string[] {
  const activeGroupId = findGroupIdForPathname(pathname);
  if (Array.isArray(storedIds)) {
    const valid = storedIds.filter((id) => COLLAPSIBLE_GROUP_IDS.has(id));
    if (activeGroupId && !valid.includes(activeGroupId)) {
      return [...valid, activeGroupId];
    }
    return [...new Set(valid)];
  }
  return activeGroupId ? [activeGroupId] : [];
}

export function toggleGroupId(openIds: readonly string[], groupId: string): string[] {
  if (!COLLAPSIBLE_GROUP_IDS.has(groupId)) return [...openIds];
  return openIds.includes(groupId) ? openIds.filter((id) => id !== groupId) : [...openIds, groupId];
}

export function ensureActiveGroupOpen(openIds: readonly string[], pathname: string): string[] {
  const activeGroupId = findGroupIdForPathname(pathname);
  if (!activeGroupId || openIds.includes(activeGroupId)) return [...openIds];
  return [...openIds, activeGroupId];
}

export function readStoredOpenGroupIds(): string[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(NAV_ACCORDION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return null;
  }
}

export function writeStoredOpenGroupIds(openIds: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(NAV_ACCORDION_STORAGE_KEY, JSON.stringify(openIds));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}
