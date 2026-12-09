import { useMemo, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, useCategories, keys, type Category } from "@/hooks/use-cadastros";
import { friendlyError } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const { data: categories = [], isLoading } = useCategories(entity.id);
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
    setBusy(true);
    const payload = {
      entity_id: entity.id,
      name: form.name.trim(),
      ledger_account_id: form.ledger_account_id,
      is_active: form.is_active,
    };
    const { error } = form.id
      ? await supabase.from("financial_categories").update(payload).eq("id", form.id)
      : await supabase.from("financial_categories").insert(payload);
    setBusy(false);
    if (error) {
      toast.error(friendlyError(error));
      return;
    }
    toast.success(form.id ? "Categoria atualizada." : "Categoria criada.");
    setForm(null);
    void queryClient.invalidateQueries({ queryKey: keys.categories(entity.id) });
  };

  const toggleActive = async (c: Category) => {
    const { error } = await supabase
      .from("financial_categories")
      .update({ is_active: !c.is_active })
      .eq("id", c.id);
    if (error) toast.error(friendlyError(error));
    else {
      void queryClient.invalidateQueries({ queryKey: keys.categories(entity.id) });
      toast.success(c.is_active ? "Categoria inativada." : "Categoria reativada.");
    }
  };

  return (
    <div className="mx-auto max-w-6xl">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">Categorias Financeiras</h1>
          <p className="text-sm text-muted-foreground">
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
                <Select
                  required
                  value={form.ledger_account_id}
                  onValueChange={(v) => setForm({ ...form, ledger_account_id: v })}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Selecione a conta contábil" />
                  </SelectTrigger>
                  <SelectContent>
                    {analytic.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.code} · {a.description}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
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
