import { useState } from "react";
import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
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
import { Badge } from "@/components/ui/badge";
import { useEntity } from "@/hooks/use-entity";
import { useAuth } from "@/hooks/use-auth";
import { NAV_GROUPS } from "@/lib/nav";
import { applyTheme, readTheme, type Theme } from "@/lib/theme";
import { ChevronDown, LogOut, Moon, Plus, Sun, UserRound } from "lucide-react";

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme());
  return (
    <button
      className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
      onClick={() => {
        const next: Theme = theme === "dark" ? "light" : "dark";
        setTheme(next);
        applyTheme(next);
      }}
      title={theme === "dark" ? "Modo claro" : "Modo escuro"}
    >
      {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </button>
  );
}

function EntityPicker() {
  const { entity, entities, setActiveEntity, createEntity } = useEntity();
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium transition-colors hover:bg-sidebar-accent">
          <span className="flex-1 truncate">{entity.name}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>Entidade contábil</DropdownMenuLabel>
        {entities.map((e) => (
          <DropdownMenuItem
            key={e.id}
            onClick={() => {
              void setActiveEntity(e.id);
              navigate({ to: "/dashboard" });
            }}
          >
            <span className="flex-1 truncate">{e.name}</span>
            {e.id === entity.id && <Badge variant="secondary">ativa</Badge>}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <Dialog>
          <DialogTrigger asChild>
            <DropdownMenuItem onSelect={(e) => e.preventDefault()}>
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppShell() {
  const { user, entity, canEdit } = useEntity();
  const { signOut } = useAuth();
  const navigate = useNavigate();

  return (
    <SidebarProvider>
      <Sidebar collapsible="offcanvas">
        <SidebarHeader className="gap-2 border-b">
          <div className="flex items-center justify-between px-2 pt-1">
            <span className="text-sm font-semibold">Prisma Contábil</span>
            <ThemeToggle />
          </div>
          <EntityPicker />
        </SidebarHeader>
        <SidebarContent>
          {NAV_GROUPS.map((group) => (
            <SidebarGroup key={group.label}>
              <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {group.items.map((item) => (
                    <SidebarMenuItem key={item.to}>
                      <Link to={item.to} className="block">
                        {({ isActive }) => (
                          <SidebarMenuButton isActive={isActive} asChild>
                            <span className="flex w-full items-center gap-2">
                              <item.icon className="size-4" />
                              <span className="flex-1">{item.title}</span>
                              {item.pendingPhase !== undefined && (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] font-normal text-muted-foreground"
                                >
                                  Fase {item.pendingPhase}
                                </Badge>
                              )}
                            </span>
                          </SidebarMenuButton>
                        )}
                      </Link>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </SidebarContent>
        <SidebarFooter className="border-t">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-sidebar-accent">
                <UserRound className="size-4 text-muted-foreground" />
                <span className="flex-1 truncate">{user.email}</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuLabel>{user.email}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => void signOut().then(() => navigate({ to: "/" }))}>
                <LogOut className="size-4" /> Sair
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header className="flex h-12 items-center gap-2 border-b px-4">
          <SidebarTrigger />
          <span className="text-sm font-medium text-muted-foreground">{entity.name}</span>
        </header>
        <main className="min-w-0 flex-1 overflow-auto p-4 md:p-6">
          <Outlet />
        </main>
      </SidebarInset>
    </SidebarProvider>
  );
}
