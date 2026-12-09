import { useMemo, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useEntity } from "@/hooks/use-entity";
import { useCategories, useContacts, keys, type Contact } from "@/hooks/use-cadastros";
import { friendlyError, normalizeText, onlyDigits } from "@/lib/format";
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
import { MoreHorizontal, Pencil, Plus, Search, Users } from "lucide-react";

export const Route = createFileRoute("/_app/fornecedores-clientes")({
  component: ContactsPage,
});

const KINDS = [
  { value: "supplier", label: "Fornecedor" },
  { value: "customer", label: "Cliente" },
  { value: "both", label: "Fornecedor e cliente" },
];

interface FormState {
  id: string | null;
  legal_name: string;
  display_name: string;
  tax_id: string;
  person_type: string;
  kind: string;
  default_category_id: string;
  default_reference: string;
  notes: string;
  is_active: boolean;
}

const empty: FormState = {
  id: null,
  legal_name: "",
  display_name: "",
  tax_id: "",
  person_type: "pj",
  kind: "supplier",
  default_category_id: "",
  default_reference: "",
  notes: "",
  is_active: true,
};

function ContactsPage() {
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const { data: contacts = [], isLoading } = useContacts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);

  const [search, setSearch] = useState("");
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    const q = normalizeText(search);
    if (!q) return contacts;
    return contacts.filter(
      (c) =>
        normalizeText(c.legal_name).includes(q) ||
        normalizeText(c.display_name).includes(q) ||
        onlyDigits(c.tax_id).includes(onlyDigits(search) || q),
    );
  }, [contacts, search]);

  const possibleDuplicate = useMemo(() => {
    if (!form) return null;
    const norm = normalizeText(form.legal_name);
    const digits = onlyDigits(form.tax_id);
    return (
      contacts.find((c) => {
        if (c.id === form.id) return false;
        if (digits && onlyDigits(c.tax_id) === digits) return true;
        return norm.length >= 3 && normalizeText(c.legal_name) === norm;
      }) ?? null
    );
  }, [contacts, form]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    const payload = {
      entity_id: entity.id,
      legal_name: form.legal_name.trim(),
      display_name: form.display_name.trim() || null,
      tax_id: form.tax_id.trim() || null,
      person_type: form.person_type,
      kind: form.kind,
      default_category_id: form.default_category_id || null,
      default_reference: form.default_reference.trim() || null,
      notes: form.notes.trim() || null,
      is_active: form.is_active,
    };
    const { error } = form.id
      ? await supabase.from("contacts").update(payload).eq("id", form.id)
      : await supabase.from("contacts").insert(payload);
    setBusy(false);
    if (error) {
      toast.error(friendlyError(error));
      return;
    }
    toast.success(form.id ? "Cadastro atualizado." : "Cadastro criado.");
    setForm(null);
    void queryClient.invalidateQueries({ queryKey: keys.contacts(entity.id) });
  };

  const toggleActive = async (c: Contact) => {
    const { error } = await supabase
      .from("contacts")
      .update({ is_active: !c.is_active })
      .eq("id", c.id);
    if (error) toast.error(friendlyError(error));
    else {
      void queryClient.invalidateQueries({ queryKey: keys.contacts(entity.id) });
      toast.success(c.is_active ? "Cadastro inativado." : "Cadastro reativado.");
    }
  };

  return (
    <div className="mx-auto max-w-6xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Fornecedores e Clientes</h1>
          <p className="text-sm text-muted-foreground">{contacts.length} registro(s)</p>
        </div>
        {canEdit && (
          <Button onClick={() => setForm({ ...empty })}>
            <Plus className="size-4" /> Novo cadastro
          </Button>
        )}
      </div>

      <div className="mt-4 relative max-w-sm">
        <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
        <Input
          placeholder="Buscar por nome ou CPF/CNPJ"
          className="pl-8"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {isLoading ? (
        <p className="mt-6 text-sm text-muted-foreground">Carregando…</p>
      ) : filtered.length === 0 ? (
        <Card className="mt-4">
          <CardContent className="flex flex-col items-center gap-2 p-10 text-center">
            <Users className="size-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              Nenhum fornecedor ou cliente encontrado.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card className="mt-4">
          <CardContent className="divide-y p-0">
            {filtered.map((c) => (
              <div key={c.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <div className="min-w-0">
                  <p
                    className={`truncate font-medium ${c.is_active ? "" : "text-muted-foreground line-through"}`}
                  >
                    {c.display_name || c.legal_name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {c.legal_name}
                    {c.tax_id ? ` · ${c.tax_id}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="outline">
                    {KINDS.find((k) => k.value === c.kind)?.label ?? c.kind}
                  </Badge>
                  {!c.is_active && (
                    <Badge variant="outline" className="text-muted-foreground">
                      Inativo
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
                              legal_name: c.legal_name,
                              display_name: c.display_name ?? "",
                              tax_id: c.tax_id ?? "",
                              person_type: c.person_type,
                              kind: c.kind,
                              default_category_id: c.default_category_id ?? "",
                              default_reference: c.default_reference ?? "",
                              notes: c.notes ?? "",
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
            <DialogTitle>{form?.id ? "Editar cadastro" : "Novo fornecedor ou cliente"}</DialogTitle>
          </DialogHeader>
          {form && (
            <form className="grid gap-3" onSubmit={submit}>
              <div className="grid gap-1.5">
                <Label>Nome / Razão social *</Label>
                <Input
                  required
                  value={form.legal_name}
                  onChange={(e) => setForm({ ...form, legal_name: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label>Nome fantasia</Label>
                  <Input
                    value={form.display_name}
                    onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>CPF / CNPJ</Label>
                  <Input
                    value={form.tax_id}
                    onChange={(e) => setForm({ ...form, tax_id: e.target.value })}
                  />
                </div>
              </div>
              {possibleDuplicate && (
                <p className="text-xs text-warning">
                  Possível duplicidade com &ldquo;{possibleDuplicate.legal_name}&rdquo;.
                </p>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label>Tipo</Label>
                  <Select value={form.kind} onValueChange={(v) => setForm({ ...form, kind: v })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {KINDS.map((k) => (
                        <SelectItem key={k.value} value={k.value}>
                          {k.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label>Categoria padrão</Label>
                  <Select
                    value={form.default_category_id || "none"}
                    onValueChange={(v) =>
                      setForm({ ...form, default_category_id: v === "none" ? "" : v })
                    }
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Nenhuma" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Nenhuma</SelectItem>
                      {categories.map((cat) => (
                        <SelectItem key={cat.id} value={cat.id}>
                          {cat.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Button type="submit" disabled={busy}>
                {busy ? "Salvando…" : "Salvar"}
              </Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
