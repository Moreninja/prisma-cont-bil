import { useMemo, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { saveCategory, toggleCategoryActive } from "@/integrations/firebase/db";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useCategories, keys, type Category } from "@/hooks/use-cadastros";
import { clearCatalogCache } from "@/lib/catalog-cache";
import { patchCatalogItemFields } from "@/lib/query-cache-patch";
import { friendlyError } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AccountCombobox } from "@/components/account-combobox";
import { QueryErrorState } from "@/components/query-error-state";
import { toast } from "sonner";
import { MoreHorizontal, Pencil, Plus, Tags } from "lucide-react";

export const Route = createFileRoute("/_app/categorias")({
  component: CategoriesPage,
});

interface FormState {
  id: string | null;
  name: string;
  ledger_account_id: string;
  is_active: boolean;
}

const empty: FormState = { id: null, name: "", ledger_account_id: "", is_active: true };

function CategoriesPage() {
  const { user, entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const { data: categories = [], isLoading, isError, error, refetch } = useCategories(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);

  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);

  const analytic = useMemo(
    () => accounts.filter((a) => a.account_type === "analytic" && a.is_active),
    [accounts],
  );
  const accountLabel = (id: string) => {
    const a = accounts.find((x) => x.id === id);
    return a ? `${a.code} · ${a.description}` : "";
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    if (!form.ledger_account_id) {
      toast.error("Selecione a conta contábil vinculada (analítica).");
      return;
    }
    setBusy(true);
    try {
      await saveCategory(entity.id, user.uid, form.id, {
        name: form.name.trim(),
        ledger_account_id: form.ledger_account_id,
        is_active: form.is_active,
      });
      if (form.id) {
        patchCatalogItemFields<Category>(
          queryClient,
          keys.categories(entity.id),
          form.id,
          {
            name: form.name.trim(),
            ledger_account_id: form.ledger_account_id,
            is_active: form.is_active,
          },
          (a, b) => a.name.localeCompare(b.name, "pt-BR"),
          { uid: user.uid, entityId: entity.id, kind: "categories" },
        );
      } else {
        clearCatalogCache(user.uid, entity.id, "categories");
        void queryClient.invalidateQueries({ queryKey: keys.categories(entity.id) });
      }
      toast.success(form.id ? "Categoria atualizada." : "Categoria criada.");
      setForm(null);
    } catch (error) {
      toast.error(friendlyError(error));
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (c: Category) => {
    try {
      await toggleCategoryActive(entity.id, c.id, !c.is_active);
      patchCatalogItemFields<Category>(
        queryClient,
        keys.categories(entity.id),
        c.id,
        { is_active: !c.is_active },
        undefined,
        { uid: user.uid, entityId: entity.id, kind: "categories" },
      );
      toast.success(c.is_active ? "Categoria inativada." : "Categoria reativada.");
    } catch (error) {
      toast.error(friendlyError(error));
    }
  };

  return (
    <div className="mx-auto max-w-6xl">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">
            Categorias Financeiras
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {categories.length} categoria(s) cadastrada(s)
          </p>
        </div>
        {canEdit && (
          <Button onClick={() => setForm({ ...empty })}>
            <Plus className="size-4" /> Nova categoria
          </Button>
        )}
      </div>

      {isLoading ? (
        <p className="mt-6 text-sm text-muted-foreground">Carregando…</p>
      ) : isError ? (
        <QueryErrorState
          error={error}
          title="Não foi possível carregar as categorias financeiras"
          onRetry={() => void refetch()}
          className="mt-4"
        />
      ) : categories.length === 0 ? (
        <Card className="mt-4">
          <CardContent className="flex flex-col items-center gap-2 p-10 text-center">
            <Tags className="size-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              Nenhuma categoria financeira cadastrada.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card className="mt-4">
          <CardContent className="divide-y p-0">
            {categories.map((c) => (
              <div key={c.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <div className="min-w-0">
                  <p
                    className={`truncate font-medium ${c.is_active ? "" : "text-muted-foreground line-through"}`}
                  >
                    {c.name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {accountLabel(c.ledger_account_id)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!c.is_active && (
                    <Badge variant="outline" className="text-muted-foreground">
                      Inativa
                    </Badge>
                  )}
                  {canEdit && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button className="flex size-7 items-center justify-center rounded hover:bg-muted">
                          <MoreHorizontal className="size-4" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onClick={() =>
                            setForm({
                              id: c.id,
                              name: c.name,
                              ledger_account_id: c.ledger_account_id,
                              is_active: c.is_active,
                            })
                          }
                        >
                          <Pencil className="size-4" /> Editar
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => void toggleActive(c)}>
                          {c.is_active ? "Inativar" : "Reativar"}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Dialog open={form !== null} onOpenChange={(open) => !open && setForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{form?.id ? "Editar categoria" : "Nova categoria financeira"}</DialogTitle>
          </DialogHeader>
          {form && (
            <form className="grid gap-3" onSubmit={submit}>
              <div className="grid gap-1.5">
                <Label>Nome *</Label>
                <Input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Conta contábil vinculada (analítica) *</Label>
                <AccountCombobox
                  accounts={analytic}
                  value={form.ledger_account_id}
                  onValueChange={(v) => setForm({ ...form, ledger_account_id: v })}
                  placeholder="Selecione a conta contábil"
                />
              </div>
              <Button type="submit" disabled={busy || analytic.length === 0}>
                {analytic.length === 0
                  ? "Cadastre uma conta analítica antes"
                  : busy
                    ? "Salvando…"
                    : "Salvar"}
              </Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
