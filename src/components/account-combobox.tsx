import { useMemo, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { friendlyError, normalizeText } from "@/lib/format";
import {
  codeSegments,
  compareCodes,
  NATURES,
  natureLabel,
  suggestNextChildCode,
  validateNewAccount,
  type AccountType,
} from "@/lib/accounts";
import { useEntity } from "@/hooks/use-entity";
import { keys, useAccounts } from "@/hooks/use-cadastros";
import { createChartAccount } from "@/integrations/firebase/db";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";

export interface AccountOption {
  id: string;
  code: string;
  short_code?: string | null;
  description: string;
}

interface AccountComboboxProps {
  accounts: readonly AccountOption[];
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  clearOption?: { value: string; label: string };
  disabled?: boolean;
  size?: "default" | "sm";
  className?: string;
  /** Allows opening an inline modal to create a new chart account (default: true). */
  allowCreate?: boolean;
}

interface QuickAccountForm {
  parentId: string; // "__root__" or synthetic account id
  accountType: AccountType;
  code: string;
  description: string;
  nature: string;
  currency: string;
}

function nextAvailableChildCode(
  parentCode: string | null,
  allAccounts: readonly { code: string }[],
  type: AccountType,
): string {
  const siblings = allAccounts
    .filter((a) => {
      const p = codeSegments(a.code).slice(0, -1).join(".");
      return p === (parentCode ?? "");
    })
    .map((a) => a.code);

  const existing = new Set(allAccounts.map((a) => a.code));
  let candidate = suggestNextChildCode(parentCode, siblings, type);
  let guard = 0;
  while (existing.has(candidate) && guard < 1000) {
    siblings.push(candidate);
    candidate = suggestNextChildCode(parentCode, siblings, type);
    guard++;
  }
  return candidate;
}

export function AccountCombobox({
  accounts,
  value,
  onValueChange,
  placeholder = "Selecione a conta contábil...",
  searchPlaceholder = "Pesquisar por código ou nome...",
  emptyText = "Nenhuma conta contábil encontrada.",
  clearOption,
  disabled = false,
  size = "default",
  className,
  allowCreate = true,
}: AccountComboboxProps) {
  const { entity, user, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const { data: allEntityAccounts = [] } = useAccounts(entity.id);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [createForm, setCreateForm] = useState<QuickAccountForm | null>(null);
  const [saving, setSaving] = useState(false);

  const showCreateButton = allowCreate && canEdit && !disabled;

  const syntheticActiveAccounts = useMemo(
    () =>
      allEntityAccounts
        .filter((a) => a.account_type === "synthetic" && a.is_active)
        .sort((a, b) => compareCodes(a.code, b.code)),
    [allEntityAccounts],
  );

  const selected = useMemo(() => accounts.find((a) => a.id === value) ?? null, [accounts, value]);

  const filtered = useMemo(() => {
    const raw = query.trim().toLowerCase();
    if (!raw) return accounts.slice(0, 120);

    const normalizedQuery = normalizeText(raw);
    const digitsOnly = raw.replace(/\D/g, "");

    return accounts
      .filter((a) => {
        if (a.code.toLowerCase().includes(raw)) return true;
        if (a.short_code && a.short_code.toLowerCase().includes(raw)) return true;
        if (digitsOnly && a.code.replace(/\D/g, "").includes(digitsOnly)) return true;
        if (
          normalizedQuery &&
          normalizeText(`${a.code} ${a.description}`).includes(normalizedQuery)
        ) {
          return true;
        }
        return false;
      })
      .slice(0, 120);
  }, [accounts, query]);

  const triggerLabel = selected
    ? `${selected.code} · ${selected.description}`
    : clearOption && value === clearOption.value
      ? clearOption.label
      : placeholder;

  const isPlaceholder = !selected && !(clearOption && value === clearOption.value);

  function openCreateModal() {
    const typed = query.trim();
    const defaultParent = syntheticActiveAccounts[0] ?? null;
    const defaultType: AccountType = defaultParent ? "analytic" : "synthetic";
    const defaultCode = nextAvailableChildCode(
      defaultParent?.code ?? null,
      allEntityAccounts,
      defaultType,
    );
    setOpen(false);
    setCreateForm({
      parentId: defaultParent ? defaultParent.id : "__root__",
      accountType: defaultType,
      code: defaultCode,
      description: typed && !/^\d[\d.]*$/.test(typed) ? typed : "",
      nature: defaultParent ? String(defaultParent.nature) : "4",
      currency: entity.functionalCurrency || "BRL",
    });
  }

  function handleParentChange(nextParentId: string) {
    if (!createForm) return;
    const parent =
      nextParentId === "__root__"
        ? null
        : (allEntityAccounts.find((a) => a.id === nextParentId) ?? null);
    const nextType: AccountType = parent === null ? "synthetic" : createForm.accountType;
    const nextCode = nextAvailableChildCode(parent?.code ?? null, allEntityAccounts, nextType);
    setCreateForm({
      ...createForm,
      parentId: nextParentId,
      accountType: nextType,
      code: nextCode,
      nature: parent ? String(parent.nature) : createForm.nature || "4",
    });
  }

  function handleTypeChange(nextType: AccountType) {
    if (!createForm) return;
    const parent =
      createForm.parentId === "__root__"
        ? null
        : (allEntityAccounts.find((a) => a.id === createForm.parentId) ?? null);
    const nextCode = nextAvailableChildCode(parent?.code ?? null, allEntityAccounts, nextType);
    setCreateForm({
      ...createForm,
      accountType: nextType,
      code: nextCode,
    });
  }

  async function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (!createForm) return;

    const parent =
      createForm.parentId === "__root__"
        ? null
        : (allEntityAccounts.find((a) => a.id === createForm.parentId) ?? null);

    const trimmedCode = createForm.code.trim();
    const trimmedDesc = createForm.description.trim();
    const currency =
      createForm.accountType === "analytic"
        ? createForm.currency.trim().toUpperCase() || entity.functionalCurrency || "BRL"
        : null;

    const errors = validateNewAccount(
      {
        code: trimmedCode,
        description: trimmedDesc,
        accountType: createForm.accountType,
        nature: Number(createForm.nature),
        currency,
      },
      parent ? { code: parent.code, accountType: parent.account_type } : null,
      new Set(allEntityAccounts.map((a) => a.code)),
    );
    if (errors.length > 0) {
      toast.error(errors[0]);
      return;
    }

    setSaving(true);
    try {
      const createdId = await createChartAccount(entity.id, user.uid, {
        code: trimmedCode,
        description: trimmedDesc,
        account_type: createForm.accountType,
        nature: Number(createForm.nature),
        currency,
        parent_id: parent ? parent.id : null,
        is_active: true,
      });

      await queryClient.refetchQueries({ queryKey: keys.accounts(entity.id) });

      if (createForm.accountType === "analytic") {
        onValueChange(createdId);
        toast.success(`Conta ${trimmedCode} · ${trimmedDesc} criada e selecionada.`);
        setCreateForm(null);
        setQuery("");
      } else {
        // Synthetic account created: immediately offer creating an analytic child under it
        const nextAccountsList = [...allEntityAccounts, { code: trimmedCode }];
        const nextChildCode = nextAvailableChildCode(trimmedCode, nextAccountsList, "analytic");
        toast.success(
          `Conta sintética ${trimmedCode} · ${trimmedDesc} criada. Você já pode criar uma filha dentro dela.`,
        );
        setCreateForm({
          parentId: createdId,
          accountType: "analytic",
          code: nextChildCode,
          description: "",
          nature: createForm.nature,
          currency: entity.functionalCurrency || "BRL",
        });
      }
    } catch (error) {
      toast.error(friendlyError(error, "Erro ao criar conta contábil."));
    } finally {
      setSaving(false);
    }
  }

  const selectedParentForForm =
    createForm && createForm.parentId !== "__root__"
      ? (allEntityAccounts.find((a) => a.id === createForm.parentId) ?? null)
      : null;

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
        modal={true}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className={cn(
              "w-full justify-between font-normal",
              size === "sm" ? "h-8 px-2.5 text-xs" : "h-9 px-3 text-sm",
              isPlaceholder && "text-muted-foreground",
              className,
            )}
          >
            <span className="truncate text-left">{triggerLabel}</span>
            <ChevronsUpDown className="ml-2 size-3.5 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-[--radix-popover-trigger-width] min-w-[320px] p-0"
        >
          <Command shouldFilter={false}>
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={searchPlaceholder}
              className="h-9 text-xs"
            />
            <CommandList>
              <CommandEmpty className="py-4 text-center text-xs text-muted-foreground">
                {emptyText}
              </CommandEmpty>
              <CommandGroup>
                {clearOption && !query.trim() && (
                  <CommandItem
                    value={clearOption.value}
                    onSelect={() => {
                      onValueChange(clearOption.value);
                      setOpen(false);
                      setQuery("");
                    }}
                    className="text-xs"
                  >
                    <Check
                      className={cn(
                        "mr-1.5 size-3.5 shrink-0",
                        value === clearOption.value ? "opacity-100" : "opacity-0",
                      )}
                    />
                    <span className="truncate">{clearOption.label}</span>
                  </CommandItem>
                )}
                {filtered.map((a) => (
                  <CommandItem
                    key={a.id}
                    value={a.id}
                    onSelect={() => {
                      onValueChange(a.id);
                      setOpen(false);
                      setQuery("");
                    }}
                    className="text-xs"
                  >
                    <Check
                      className={cn(
                        "mr-1.5 size-3.5 shrink-0",
                        value === a.id ? "opacity-100" : "opacity-0",
                      )}
                    />
                    <span className="font-mono text-[11px] text-muted-foreground shrink-0">
                      {a.code}
                    </span>
                    <span className="truncate">{a.description}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
            {showCreateButton && (
              <div className="border-t p-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 w-full justify-start text-xs font-medium text-primary hover:text-primary"
                  onClick={openCreateModal}
                >
                  <Plus className="mr-1.5 size-3.5" />
                  Criar nova conta contábil
                </Button>
              </div>
            )}
          </Command>
        </PopoverContent>
      </Popover>

      {showCreateButton && (
        <Dialog open={createForm !== null} onOpenChange={(v) => !v && setCreateForm(null)}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Nova conta contábil</DialogTitle>
              <DialogDescription>
                Escolha a conta sintética superior para gerar automaticamente o próximo código
                disponível.
              </DialogDescription>
            </DialogHeader>
            {createForm && (
              <form className="space-y-3" onSubmit={handleCreateSubmit}>
                <div className="space-y-1.5">
                  <Label>Conta sintética superior (pai)</Label>
                  <AccountCombobox
                    allowCreate={false}
                    accounts={syntheticActiveAccounts}
                    value={createForm.parentId}
                    onValueChange={handleParentChange}
                    clearOption={{ value: "__root__", label: "Nenhuma (criar conta raiz)" }}
                    placeholder="Pesquisar conta sintética..."
                    searchPlaceholder="Pesquisar conta sintética por código ou nome..."
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label>Tipo da nova conta *</Label>
                    <Select
                      value={createForm.accountType}
                      onValueChange={(v) => handleTypeChange(v as AccountType)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="analytic">Analítica (aceita lançamentos)</SelectItem>
                        <SelectItem value="synthetic">Sintética (agrupadora)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="quick-acc-code">Próximo código disponível</Label>
                    <Input
                      id="quick-acc-code"
                      required
                      value={createForm.code}
                      onChange={(e) => setCreateForm({ ...createForm, code: e.target.value })}
                      className="font-mono"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="quick-acc-desc">Descrição da conta *</Label>
                  <Input
                    id="quick-acc-desc"
                    required
                    value={createForm.description}
                    onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
                    placeholder="Ex.: Despesas com Software, Banco Inter..."
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label>Natureza</Label>
                    <Select
                      value={createForm.nature}
                      onValueChange={(v) => setCreateForm({ ...createForm, nature: v })}
                      disabled={selectedParentForForm !== null}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {NATURES.map((n) => (
                          <SelectItem key={n.value} value={String(n.value)}>
                            {natureLabel(n.value)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {createForm.accountType === "analytic" && (
                    <div className="space-y-1.5">
                      <Label htmlFor="quick-acc-cur">Moeda</Label>
                      <Input
                        id="quick-acc-cur"
                        required
                        maxLength={3}
                        value={createForm.currency}
                        onChange={(e) =>
                          setCreateForm({
                            ...createForm,
                            currency: e.target.value.toUpperCase(),
                          })
                        }
                        placeholder="BRL"
                      />
                    </div>
                  )}
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <Button type="button" variant="outline" onClick={() => setCreateForm(null)}>
                    Fechar
                  </Button>
                  <Button type="submit" disabled={saving}>
                    {saving
                      ? "Criando..."
                      : createForm.accountType === "analytic"
                        ? "Criar e selecionar conta"
                        : "Criar conta sintética"}
                  </Button>
                </div>
              </form>
            )}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
