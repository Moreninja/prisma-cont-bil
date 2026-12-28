import { useEffect, useState } from "react";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { useEntity } from "@/hooks/use-entity";
import { useAuth } from "@/hooks/use-auth";
import { useOptionalLocalSync } from "@/hooks/use-local-sync";
import { ConfirmDialog } from "@/components/workbench/confirm-dialog";
import { toast } from "sonner";
import {
  ensureActiveGroupOpen,
  getInitialOpenGroupIds,
  NAV_GROUPS,
  readStoredOpenGroupIds,
  toggleGroupId,
  writeStoredOpenGroupIds,
} from "@/lib/nav";
import { applyTheme, readTheme, type Theme } from "@/lib/theme";
import {
  Check,
  ChevronDown,
  ChevronRight,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  UserRound,
  WifiOff,
} from "lucide-react";

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme());
  return (
    <button
      type="button"
      className="inline-flex size-8 items-center justify-center rounded-lg border border-transparent text-muted-foreground transition-colors hover:border-border/80 hover:bg-card hover:text-foreground"
      onClick={() => {
        const next: Theme = theme === "dark" ? "light" : "dark";
        setTheme(next);
        applyTheme(next);
      }}
      title={theme === "dark" ? "Alternar para modo claro" : "Alternar para modo escuro"}
      aria-label={theme === "dark" ? "Modo claro" : "Modo escuro"}
    >
      {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </button>
  );
}

function BrandMark() {
  return (
    <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs">
      <svg viewBox="0 0 20 20" fill="none" className="size-4" aria-hidden="true">
        <path
          d="M10 2.75L16.75 14.75H3.25L10 2.75Z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <path d="M10 2.75V14.75" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.65" />
      </svg>
    </div>
  );
}

function EntityPicker() {
  const { entity, entities, setActiveEntity, createEntity } = useEntity();
  const localSync = useOptionalLocalSync();
  const isOnline = localSync?.isOnline ?? true;
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2.5 rounded-xl border border-border/80 bg-card px-2.5 py-2 text-left text-sm font-medium text-foreground shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors hover:border-primary/30 hover:bg-card"
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/10 font-display text-xs font-semibold text-primary">
            {entity.name.trim().slice(0, 1).toUpperCase() || "P"}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium leading-tight">
              {entity.name}
            </span>
            <span className="block text-[11px] font-normal text-muted-foreground">
              {entity.functionalCurrency}
            </span>
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 rounded-xl">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
          Entidade contábil
        </DropdownMenuLabel>
        {entities.map((e) => (
          <DropdownMenuItem
            key={e.id}
            className="rounded-lg"
            onClick={() => {
              void (async () => {
                try {
                  await setActiveEntity(e.id);
                  navigate({ to: "/dashboard" });
                } catch (err) {
                  toast.error(
                    err instanceof Error ? err.message : "Não foi possível trocar de entidade.",
                  );
                }
              })();
            }}
          >
            <span className="flex-1 truncate">{e.name}</span>
            {e.id === entity.id && <Check className="size-3.5 text-primary" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {isOnline ? (
          <Dialog>
            <DialogTrigger asChild>
              <DropdownMenuItem className="rounded-lg" onSelect={(e) => e.preventDefault()}>
                <Plus className="size-4" /> Nova entidade
              </DropdownMenuItem>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Nova entidade contábil</DialogTitle>
              </DialogHeader>
              <form
                className="grid gap-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  try {
                    await createEntity(newName);
                    setNewName("");
                    navigate({ to: "/dashboard" });
                  } catch (err) {
                    toast.error(
                      err instanceof Error ? err.message : "Não foi possível criar a entidade.",
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <div className="grid gap-1.5">
                  <Label htmlFor="entity-name">Nome</Label>
                  <Input
                    id="entity-name"
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="Ex.: Empresa LTDA"
                  />
                </div>
                <Button type="submit" disabled={busy}>
                  {busy ? "Criando…" : "Criar"}
                </Button>
              </form>
            </DialogContent>
          </Dialog>
        ) : (
          <DropdownMenuItem
            className="rounded-lg text-muted-foreground"
            onClick={() =>
              toast.info("Sem internet: conecte-se para criar uma nova entidade contábil.")
            }
          >
            <Plus className="size-4" /> Nova entidade (offline)
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ALL_NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

export function AppShell() {
  const { user, entity } = useEntity();
  const { signOut } = useAuth();
  const localSync = useOptionalLocalSync();
  const [confirmResyncOpen, setConfirmResyncOpen] = useState(false);
  const navigate = useNavigate();
  const { isSwitchingRoute, currentPathname } = useRouterState({
    select: (state) => ({
      isSwitchingRoute:
        state.status === "pending" &&
        Boolean(state.resolvedLocation?.pathname) &&
        state.resolvedLocation?.pathname !== state.location.pathname,
      currentPathname: state.location.pathname,
    }),
  });

  const activeNavItem = ALL_NAV_ITEMS.find((item) => item.to === currentPathname);
  const isOnline = localSync?.isOnline ?? true;

  const [openGroupIds, setOpenGroupIds] = useState<string[]>(() =>
    getInitialOpenGroupIds(currentPathname, readStoredOpenGroupIds()),
  );

  useEffect(() => {
    setOpenGroupIds((prev) => {
      const next = ensureActiveGroupOpen(prev, currentPathname);
      if (next.length !== prev.length) {
        writeStoredOpenGroupIds(next);
        return next;
      }
      return prev;
    });
  }, [currentPathname]);

  const handleToggleGroup = (groupId: string) => {
    setOpenGroupIds((prev) => {
      const next = toggleGroupId(prev, groupId);
      writeStoredOpenGroupIds(next);
      return next;
    });
  };

  const isReconciliationRoute = currentPathname === "/conciliacao";

  return (
    <SidebarProvider className="h-svh max-h-svh overflow-hidden print:h-auto print:max-h-none print:overflow-visible">
      <Sidebar collapsible="offcanvas" className="border-r border-sidebar-border/80">
        <SidebarHeader className="gap-3 px-3.5 pt-4 pb-3">
          <div className="flex items-center justify-between px-0.5">
            <Link to="/dashboard" className="flex items-center gap-2.5 text-foreground">
              <BrandMark />
              <span className="font-display text-[15px] font-semibold tracking-tight">
                Prisma Contábil
              </span>
            </Link>
            <ThemeToggle />
          </div>
          <EntityPicker />
        </SidebarHeader>
        <SidebarContent className="px-2 pb-4">
          {NAV_GROUPS.map((group) => {
            if (!group.collapsible) {
              return (
                <SidebarGroup
                  key={group.id}
                  className="border-b border-sidebar-border/60 py-1.5 pb-2.5"
                >
                  <SidebarGroupContent>
                    <SidebarMenu className="gap-0.5">
                      {group.items.map((item) => (
                        <SidebarMenuItem key={item.to}>
                          <Link to={item.to} className="block">
                            {({ isActive }) => (
                              <SidebarMenuButton
                                isActive={isActive}
                                asChild
                                className="h-9 rounded-lg px-2.5 text-[13px] font-normal text-sidebar-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground"
                              >
                                <span className="flex w-full items-center gap-2.5">
                                  <item.icon
                                    className={`size-4 shrink-0 ${
                                      isActive ? "text-primary" : "text-muted-foreground/85"
                                    }`}
                                  />
                                  <span className="flex-1 truncate">{item.title}</span>
                                </span>
                              </SidebarMenuButton>
                            )}
                          </Link>
                        </SidebarMenuItem>
                      ))}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              );
            }

            const isOpen = openGroupIds.includes(group.id);
            const hasActiveChild = group.items.some((item) => item.to === currentPathname);
            const panelId = `sidebar-group-${group.id}`;

            return (
              <SidebarGroup key={group.id} className="py-1">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  onClick={() => handleToggleGroup(group.id)}
                  className={`flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-xs font-medium tracking-wide whitespace-nowrap transition-colors hover:bg-sidebar-accent/55 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40 ${
                    hasActiveChild ? "text-foreground" : "text-muted-foreground"
                  }`}
                >
                  <span className="truncate">{group.label}</span>
                  <ChevronRight
                    aria-hidden="true"
                    className={`size-3.5 shrink-0 text-muted-foreground/80 transition-transform duration-200 ${
                      isOpen ? "rotate-90" : ""
                    }`}
                  />
                </button>
                {isOpen && (
                  <SidebarGroupContent id={panelId} className="pt-1">
                    <SidebarMenu className="gap-0.5 pl-1">
                      {group.items.map((item) => (
                        <SidebarMenuItem key={item.to}>
                          <Link to={item.to} className="block">
                            {({ isActive }) => (
                              <SidebarMenuButton
                                isActive={isActive}
                                asChild
                                className="h-9 rounded-lg px-2.5 text-[13px] font-normal text-sidebar-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground"
                              >
                                <span className="flex w-full items-center gap-2.5">
                                  <item.icon
                                    className={`size-4 shrink-0 ${
                                      isActive ? "text-primary" : "text-muted-foreground/85"
                                    }`}
                                  />
                                  <span className="flex-1 truncate">{item.title}</span>
                                </span>
                              </SidebarMenuButton>
                            )}
                          </Link>
                        </SidebarMenuItem>
                      ))}
                    </SidebarMenu>
                  </SidebarGroupContent>
                )}
              </SidebarGroup>
            );
          })}
        </SidebarContent>
        <SidebarFooter className="border-t border-sidebar-border/70 p-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors hover:bg-sidebar-accent/70"
              >
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <UserRound className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground/85">
                  {user.email}
                </span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56 rounded-xl">
              <DropdownMenuLabel className="truncate text-xs text-muted-foreground">
                {user.email}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {localSync && (
                <DropdownMenuItem
                  className="rounded-lg"
                  disabled={!isOnline || localSync.syncing}
                  onClick={() => setConfirmResyncOpen(true)}
                >
                  <RefreshCw className="size-4" /> Ressincronizar tudo
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                className="rounded-lg"
                onClick={() => void signOut().then(() => navigate({ to: "/" }))}
              >
                <LogOut className="size-4" /> Sair
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="h-full min-h-0 overflow-hidden bg-background print:h-auto print:overflow-visible">
        <header className="z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-background/90 px-5 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2.5">
            <SidebarTrigger className="rounded-lg text-muted-foreground hover:bg-card hover:text-foreground" />
            <div className="h-4 w-px bg-border/80" />
            <span className="truncate font-display text-sm font-semibold tracking-tight text-foreground">
              {activeNavItem?.title ?? entity.name}
            </span>
            {activeNavItem && (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                · {entity.name}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {!isOnline && (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-800 dark:text-amber-300"
              >
                <WifiOff className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Sem internet · somente consulta</span>
              </span>
            )}
            {localSync && (
              <button
                type="button"
                disabled={!isOnline || localSync.syncing}
                onClick={() => void localSync.syncNow()}
                title={
                  !isOnline
                    ? "Sem internet — reconecte para buscar atualizações"
                    : "Buscar apenas o que mudou no servidor"
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-1.5 text-xs font-medium text-foreground shadow-[0_1px_1px_rgba(15,23,42,0.02)] transition-colors hover:border-primary/30 hover:text-primary disabled:cursor-not-allowed disabled:opacity-55"
              >
                <RefreshCw
                  className={`size-3.5 shrink-0 ${localSync.syncing ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">
                  {localSync.syncing ? "Atualizando…" : "Atualizar"}
                </span>
              </button>
            )}
            <Link
              to="/conciliacao"
              className="hidden rounded-lg border border-border/80 bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-[0_1px_1px_rgba(15,23,42,0.02)] transition-colors hover:border-primary/30 hover:text-primary sm:inline-flex"
            >
              Conciliação
            </Link>
            <Link
              to="/importacoes"
              className="hidden rounded-lg border border-border/80 bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-[0_1px_1px_rgba(15,23,42,0.02)] transition-colors hover:border-primary/30 hover:text-primary md:inline-flex"
            >
              Importar extrato
            </Link>
            <ThemeToggle />
          </div>
        </header>
        <div
          data-app-scroll-viewport
          className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto print:overflow-visible print:p-0 ${
            isReconciliationRoute ? "p-4 md:px-6 md:py-4" : "p-5 md:p-7"
          }`}
        >
          <div className="mx-auto flex min-h-0 w-full max-w-[1440px] flex-1 flex-col">
            {isSwitchingRoute ? (
              <div
                role="status"
                aria-live="polite"
                className="flex min-h-40 items-center justify-center text-sm text-muted-foreground"
              >
                Carregando tela…
              </div>
            ) : (
              <Outlet />
            )}
          </div>
        </div>
      </SidebarInset>
      {localSync && (
        <ConfirmDialog
          open={confirmResyncOpen}
          title="Ressincronizar cópia local por completo?"
          description={`Isso recarregará todas as coleções operacionais da entidade "${entity.name}" a partir do servidor, consumindo leituras adicionais da cota diária. Nenhum dado do servidor será alterado ou excluído.`}
          confirmLabel="Ressincronizar"
          busy={localSync.syncing}
          onCancel={() => setConfirmResyncOpen(false)}
          onConfirm={() => {
            setConfirmResyncOpen(false);
            void localSync.resyncAll();
          }}
        />
      )}
    </SidebarProvider>
  );
}
