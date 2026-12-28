import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ArrowLeft, Check, ChevronRight, Plus, Search, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { friendlyError } from "@/lib/format";
import {
  expectedLevel,
  expectedNatureForCode,
  NATURES,
  natureLabel,
  validateNewAccount,
  type AccountType,
} from "@/lib/accounts";
import { nextAvailableChildCode } from "@/lib/picker-search";
import { SYNTHETIC_PICKER_HEADER_CLASS, SYNTHETIC_PICKER_OPTION_CLASS } from "@/lib/account-styles";
import { createChartAccount, type AccountRecord } from "@/integrations/firebase/db";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface PickerEntityContext {
  entityId: string;
  ownerId: string;
  canEdit: boolean;
  currency?: string | undefined;
}

export interface PickerModalShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string | undefined;
  onBack?: (() => void) | undefined;
  headerAction?: ReactNode | undefined;
  onEscape?: ((e: KeyboardEvent | Event) => void) | undefined;
  children: ReactNode;
}

/**
 * Centered Mercury command-palette modal shell shared by Account and Category pickers.
 * Immune to clipping inside tables, scrollable panels, or parent dialogs.
 */
export function PickerModalShell({
  open,
  onOpenChange,
  title,
  description,
  onBack,
  headerAction,
  onEscape,
  children,
}: PickerModalShellProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-slate-950/35 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onEscapeKeyDown={(e) => {
            if (onEscape) {
              onEscape(e);
            }
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 flex max-h-[82vh] w-[calc(100vw-2rem)] max-w-[540px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-border/80 bg-card text-card-foreground shadow-2xl duration-150",
            "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          )}
        >
          {/* Fixed top header */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-card px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              {onBack && (
                <button
                  type="button"
                  onClick={onBack}
                  aria-label="Voltar para a lista"
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <ArrowLeft className="size-4" />
                </button>
              )}
              <div className="min-w-0">
                <DialogPrimitive.Title className="truncate font-display text-[15px] font-semibold tracking-tight text-foreground">
                  {title}
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className="sr-only">
                  {description ??
                    "Busque por nome ou código, navegue com o teclado ou crie um novo registro."}
                </DialogPrimitive.Description>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {headerAction}
              <DialogPrimitive.Close
                aria-label="Fechar"
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="size-4" />
              </DialogPrimitive.Close>
            </div>
          </div>

          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export interface PickerListItem {
  id: string;
  value: string;
  code?: string | undefined;
  primary: string;
  secondary?: string | undefined;
  trailing?: string | undefined;
  isClearOption?: boolean | undefined;
  /** Non-selectable full-row gray header representing the immediate superior synthetic account. */
  isSectionHeader?: boolean | undefined;
  /** Selectable synthetic account row (e.g. Razão filter or parent account selector). */
  isSynthetic?: boolean | undefined;
}

export interface PickerListViewProps {
  query: string;
  onQueryChange: (q: string) => void;
  searchPlaceholder: string;
  items: readonly PickerListItem[];
  totalCount: number;
  selectedValue: string;
  onSelect: (value: string) => void;
  emptyText: string;
  itemNoun: { singular: string; plural: string };
  createFromEmptyLabel?: string | undefined;
  onCreateFromEmpty?: (() => void) | undefined;
}

/**
 * Fixed top search + independently scrollable Mercury listbox with full keyboard navigation.
 */
const VISIBLE_CHUNK_SIZE = 80;

function isSelectablePickerItem(item: PickerListItem | undefined): boolean {
  return Boolean(item && !item.isSectionHeader);
}

function findFirstSelectableIndex(items: readonly PickerListItem[]): number {
  return items.findIndex((item) => !item.isSectionHeader);
}

function findLastSelectableIndex(items: readonly PickerListItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (!items[i]?.isSectionHeader) return i;
  }
  return -1;
}

function findNextSelectableIndex(
  items: readonly PickerListItem[],
  startIdx: number,
  delta: 1 | -1,
): number {
  const len = items.length;
  if (len === 0) return -1;
  let cursor = startIdx;
  for (let step = 0; step < len; step++) {
    cursor = (cursor + delta + len) % len;
    if (!items[cursor]?.isSectionHeader) return cursor;
  }
  return -1;
}

export function PickerListView({
  query,
  onQueryChange,
  searchPlaceholder,
  items,
  totalCount,
  selectedValue,
  onSelect,
  emptyText,
  itemNoun,
  createFromEmptyLabel,
  onCreateFromEmpty,
}: PickerListViewProps) {
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  const initialIdx = (() => {
    const idx = items.findIndex((item) => !item.isSectionHeader && item.value === selectedValue);
    return idx >= 0 ? idx : findFirstSelectableIndex(items);
  })();

  const [activeIndex, setActiveIndex] = useState<number>(initialIdx);
  const [visibleCount, setVisibleCount] = useState<number>(() =>
    Math.max(VISIBLE_CHUNK_SIZE, initialIdx + 20),
  );

  // Clamp active index to a selectable option whenever filtered items change
  const safeIndex = (() => {
    if (items.length === 0) return -1;
    if (
      activeIndex >= 0 &&
      activeIndex < items.length &&
      isSelectablePickerItem(items[activeIndex])
    ) {
      return activeIndex;
    }
    return findFirstSelectableIndex(items);
  })();
  const effectiveVisibleCount = Math.min(items.length, Math.max(visibleCount, safeIndex + 10));
  const renderedItems =
    effectiveVisibleCount < items.length ? items.slice(0, effectiveVisibleCount) : items;

  // Focus search input immediately when list view mounts
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, []);

  // Scroll keyboard-highlighted option into view smoothly
  useEffect(() => {
    if (safeIndex < 0) return;
    const node = itemRefs.current.get(safeIndex);
    node?.scrollIntoView?.({ block: "nearest" });
  }, [safeIndex]);

  function handleSearchChange(next: string) {
    onQueryChange(next);
    setActiveIndex(0);
    setVisibleCount(VISIBLE_CHUNK_SIZE);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (safeIndex < 0) {
      if (e.key === "Enter" && onCreateFromEmpty) {
        e.preventDefault();
        onCreateFromEmpty();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = findNextSelectableIndex(items, safeIndex, 1);
      if (next >= 0) {
        if (next >= visibleCount - 10) {
          setVisibleCount((v) => Math.max(v, next + VISIBLE_CHUNK_SIZE));
        }
        setActiveIndex(next);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = findNextSelectableIndex(items, safeIndex, -1);
      if (next >= 0) {
        if (next >= visibleCount - 10) {
          setVisibleCount((v) => Math.max(v, next + VISIBLE_CHUNK_SIZE));
        }
        setActiveIndex(next);
      }
    } else if (e.key === "Home") {
      e.preventDefault();
      const first = findFirstSelectableIndex(items);
      if (first >= 0) setActiveIndex(first);
    } else if (e.key === "End") {
      e.preventDefault();
      const last = findLastSelectableIndex(items);
      if (last >= 0) {
        setVisibleCount(items.length);
        setActiveIndex(last);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = items[safeIndex];
      if (chosen && !chosen.isSectionHeader) onSelect(chosen.value);
    }
  }

  const realItemsCount = items.filter((i) => !i.isClearOption && !i.isSectionHeader).length;
  const countText = query.trim()
    ? `${realItemsCount} de ${totalCount}`
    : `${totalCount} ${totalCount === 1 ? itemNoun.singular : itemNoun.plural}`;

  return (
    <>
      {/* Fixed search input */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border/60 bg-muted/20 px-4 py-2.5">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={true}
          aria-controls={listboxId}
          aria-activedescendant={safeIndex >= 0 ? `${listboxId}-opt-${safeIndex}` : undefined}
          aria-autocomplete="list"
          value={query}
          onChange={(e) => handleSearchChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={searchPlaceholder}
          autoComplete="off"
          spellCheck={false}
          className="h-7 w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground/80 focus:outline-hidden"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              handleSearchChange("");
              inputRef.current?.focus();
            }}
            aria-label="Limpar busca"
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>

      {/* Independently scrollable clean list */}
      <div
        id={listboxId}
        role="listbox"
        onScroll={(e) => {
          if (effectiveVisibleCount >= items.length) return;
          const el = e.currentTarget;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) {
            setVisibleCount((prev) => Math.min(items.length, prev + VISIBLE_CHUNK_SIZE));
          }
        }}
        className="flex-1 min-h-0 max-h-[54vh] overflow-y-auto overscroll-contain py-1"
      >
        {realItemsCount === 0 && !items.some((i) => i.isClearOption) ? (
          <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
            <p className="text-sm text-muted-foreground">{emptyText}</p>
            {onCreateFromEmpty && (
              <Button
                type="button"
                size="sm"
                onClick={onCreateFromEmpty}
                className="h-8 gap-1.5 text-xs whitespace-nowrap"
              >
                <Plus className="size-3.5" />
                {createFromEmptyLabel ?? (query.trim() ? `Criar "${query.trim()}"` : "Criar novo")}
              </Button>
            )}
          </div>
        ) : (
          <div>
            {renderedItems.map((item, idx) => {
              if (item.isSectionHeader) {
                return (
                  <div
                    key={item.id}
                    role="presentation"
                    data-synthetic-header="true"
                    className={cn(
                      "flex min-h-[34px] w-full items-center gap-3 px-4 py-1.5 text-left",
                      SYNTHETIC_PICKER_HEADER_CLASS,
                    )}
                  >
                    {item.code && (
                      <span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums text-neutral-900">
                        {item.code}
                      </span>
                    )}
                    <span className="truncate text-xs font-semibold text-neutral-950">
                      {item.primary}
                    </span>
                  </div>
                );
              }

              const isSelected = item.value === selectedValue;
              const isHighlighted = idx === safeIndex;
              return (
                <button
                  key={item.id}
                  id={`${listboxId}-opt-${idx}`}
                  ref={(el) => {
                    if (el) itemRefs.current.set(idx, el);
                    else itemRefs.current.delete(idx);
                  }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-highlighted={isHighlighted ? "true" : undefined}
                  data-synthetic={item.isSynthetic ? "true" : undefined}
                  onMouseMove={() => {
                    if (activeIndex !== idx) setActiveIndex(idx);
                  }}
                  onClick={() => onSelect(item.value)}
                  className={cn(
                    "group flex min-h-[40px] w-full cursor-pointer items-center gap-3 px-4 py-2 text-left transition-colors focus:outline-hidden",
                    isSelected
                      ? "bg-accent/85 text-accent-foreground ring-1 ring-inset ring-primary/25"
                      : item.isSynthetic
                        ? cn(
                            SYNTHETIC_PICKER_OPTION_CLASS,
                            isHighlighted && "ring-1 ring-inset ring-primary/20",
                          )
                        : isHighlighted
                          ? "bg-muted/65 text-foreground"
                          : "text-foreground hover:bg-muted/45",
                    item.isClearOption && "border-b border-border/50 mb-0.5",
                  )}
                >
                  {item.code && (
                    <span
                      className={cn(
                        "shrink-0 font-mono text-xs tabular-nums",
                        isSelected
                          ? "font-medium text-accent-foreground/90"
                          : item.isSynthetic
                            ? "font-semibold text-neutral-900"
                            : "text-muted-foreground",
                      )}
                    >
                      {item.code}
                    </span>
                  )}
                  <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                    <span
                      className={cn(
                        "truncate text-[13px]",
                        isSelected || item.isSynthetic ? "font-semibold" : "font-normal",
                        item.isClearOption && !isSelected && "text-muted-foreground",
                      )}
                    >
                      {item.primary}
                    </span>
                    {item.secondary && (
                      <span className="truncate text-xs text-muted-foreground">
                        · {item.secondary}
                      </span>
                    )}
                  </div>
                  {item.trailing && (
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/80">
                      {item.trailing}
                    </span>
                  )}
                  <Check
                    className={cn(
                      "size-4 shrink-0 text-primary transition-opacity",
                      isSelected ? "opacity-100" : "opacity-0",
                    )}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
            {effectiveVisibleCount < items.length && (
              <button
                type="button"
                onClick={() =>
                  setVisibleCount((prev) => Math.min(items.length, prev + VISIBLE_CHUNK_SIZE))
                }
                className="w-full cursor-pointer py-2 text-center text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                Mostrar mais ({items.length - effectiveVisibleCount} restantes)
              </button>
            )}
          </div>
        )}
      </div>

      {/* Quiet keyboard footer */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/15 px-4 py-2 text-[11px] text-muted-foreground">
        <span className="truncate">↑↓ navegar · Enter selecionar · Esc fechar</span>
        <span className="shrink-0 tabular-nums">{countText}</span>
      </div>
    </>
  );
}

export interface InlineCreateAccountFormState {
  parentId: string; // "__root__" or synthetic account id
  accountType: AccountType;
  code: string;
  description: string;
  nature: string;
  currency: string;
}

export function buildInitialAccountForm(params: {
  allAccounts: readonly AccountRecord[];
  initialQuery?: string | undefined;
  defaultCurrency?: string | undefined;
  forceAnalytic?: boolean | undefined;
}): InlineCreateAccountFormState {
  const synthetics = params.allAccounts
    .filter((a) => a.account_type === "synthetic" && a.is_active)
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  const defaultParent = synthetics[0] ?? null;
  const defaultType: AccountType =
    params.forceAnalytic && defaultParent ? "analytic" : defaultParent ? "analytic" : "synthetic";
  const defaultCode = nextAvailableChildCode(
    defaultParent?.code ?? null,
    params.allAccounts,
    defaultType,
  );
  const typed = (params.initialQuery ?? "").trim();
  return {
    parentId: defaultParent ? defaultParent.id : "__root__",
    accountType: defaultType,
    code: defaultCode,
    description: typed && !/^[\d.]+$/.test(typed) ? typed : "",
    nature: defaultParent ? String(defaultParent.nature) : "4",
    currency: params.defaultCurrency || "BRL",
  };
}

export interface InlineCreateAccountViewProps {
  form: InlineCreateAccountFormState;
  onChange: (next: InlineCreateAccountFormState) => void;
  allAccounts: readonly AccountRecord[];
  entityId: string;
  ownerId: string;
  defaultCurrency: string;
  /** When false, creating a synthetic account immediately preps creating an analytic child under it. */
  allowSyntheticSelection: boolean;
  onOpenParentPicker: () => void;
  onCancel: () => void;
  onCreated: (account: AccountRecord, shouldSelectAndClose: boolean) => void;
}

/**
 * Integrated inline form for creating a new chart of accounts entry inside the same modal.
 */
export function InlineCreateAccountView({
  form,
  onChange,
  allAccounts,
  entityId,
  ownerId,
  defaultCurrency,
  allowSyntheticSelection,
  onOpenParentPicker,
  onCancel,
  onCreated,
}: InlineCreateAccountViewProps) {
  const [saving, setSaving] = useState(false);

  const selectedParent =
    form.parentId !== "__root__" ? (allAccounts.find((a) => a.id === form.parentId) ?? null) : null;

  function handleTypeChange(nextType: AccountType) {
    const nextCode = nextAvailableChildCode(selectedParent?.code ?? null, allAccounts, nextType);
    onChange({
      ...form,
      accountType: nextType,
      code: nextCode,
    });
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    e.stopPropagation();

    const trimmedCode = form.code.trim();
    const trimmedDesc = form.description.trim();
    const currency =
      form.accountType === "analytic"
        ? form.currency.trim().toUpperCase() || defaultCurrency || "BRL"
        : null;

    const errors = validateNewAccount(
      {
        code: trimmedCode,
        description: trimmedDesc,
        accountType: form.accountType,
        nature: Number(form.nature),
        currency,
      },
      selectedParent
        ? {
            code: selectedParent.code,
            accountType: selectedParent.account_type,
            nature: selectedParent.nature,
          }
        : null,
      new Set(allAccounts.map((a) => a.code)),
    );
    if (errors.length > 0) {
      toast.error(errors[0]);
      return;
    }

    setSaving(true);
    try {
      const createdId = await createChartAccount(entityId, ownerId, {
        code: trimmedCode,
        description: trimmedDesc,
        account_type: form.accountType,
        nature: Number(form.nature),
        currency,
        parent_id: selectedParent ? selectedParent.id : null,
        is_active: true,
      });

      const nowIso = new Date().toISOString();
      const createdRecord: AccountRecord = {
        id: createdId,
        entity_id: entityId,
        code: trimmedCode,
        short_code: null,
        description: trimmedDesc,
        account_type: form.accountType,
        parent_id: selectedParent ? selectedParent.id : null,
        level: expectedLevel(trimmedCode),
        nature: Number(form.nature),
        currency,
        is_active: true,
        allow_classification: form.accountType === "analytic",
        created_at: nowIso,
        updated_at: nowIso,
      };

      const shouldSelect = form.accountType === "analytic" || allowSyntheticSelection;
      if (shouldSelect) {
        toast.success(`Conta ${trimmedCode} · ${trimmedDesc} criada e selecionada.`);
        onCreated(createdRecord, true);
      } else {
        const nextList = [...allAccounts, createdRecord];
        const nextChildCode = nextAvailableChildCode(trimmedCode, nextList, "analytic");
        toast.success(
          `Conta sintética ${trimmedCode} · ${trimmedDesc} criada. Agora você pode criar a filha analítica.`,
        );
        onCreated(createdRecord, false);
        onChange({
          parentId: createdId,
          accountType: "analytic",
          code: nextChildCode,
          description: "",
          nature: form.nature,
          currency: defaultCurrency || "BRL",
        });
      }
    } catch (error) {
      toast.error(friendlyError(error, "Erro ao criar conta contábil."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="flex flex-1 min-h-0 flex-col overflow-hidden"
    >
      <div className="flex-1 min-h-0 space-y-3.5 overflow-y-auto overscroll-contain px-4 py-4">
        <div className="space-y-1.5">
          <Label className="text-xs font-medium text-foreground">
            Conta sintética superior (pai)
          </Label>
          <button
            type="button"
            onClick={onOpenParentPicker}
            className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 text-left text-xs transition-colors hover:border-primary/40 hover:bg-muted/35 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/30"
          >
            <span className="flex min-w-0 items-center gap-2 truncate">
              {selectedParent ? (
                <>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    {selectedParent.code}
                  </span>
                  <span className="truncate text-foreground">{selectedParent.description}</span>
                </>
              ) : (
                <span className="text-muted-foreground">Nenhuma (criar conta raiz)</span>
              )}
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs font-medium text-foreground">Tipo da nova conta *</Label>
            <Select
              value={form.accountType}
              onValueChange={(v) => handleTypeChange(v as AccountType)}
            >
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="analytic">Analítica (aceita lançamentos)</SelectItem>
                <SelectItem value="synthetic">Sintética (agrupadora)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="mercury-acc-code" className="text-xs font-medium text-foreground">
              Código contábil *
            </Label>
            <Input
              id="mercury-acc-code"
              required
              value={form.code}
              onChange={(e) => {
                const nextCode = e.target.value;
                const inferred =
                  form.parentId === "__root__" ? expectedNatureForCode(nextCode) : null;
                onChange({
                  ...form,
                  code: nextCode,
                  nature: inferred !== null ? String(inferred) : form.nature,
                });
              }}
              className="h-9 font-mono text-xs tabular-nums"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="mercury-acc-desc" className="text-xs font-medium text-foreground">
            Descrição da conta *
          </Label>
          <Input
            id="mercury-acc-desc"
            required
            autoFocus
            value={form.description}
            onChange={(e) => onChange({ ...form, description: e.target.value })}
            placeholder="Ex.: Despesas com Software, Banco Inter c/c..."
            className="h-9 text-sm"
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs font-medium text-foreground">Natureza</Label>
            <Select
              value={form.nature}
              onValueChange={(v) => onChange({ ...form, nature: v })}
              disabled={selectedParent !== null}
            >
              <SelectTrigger className="h-9 text-xs">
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

          {form.accountType === "analytic" && (
            <div className="space-y-1.5">
              <Label htmlFor="mercury-acc-cur" className="text-xs font-medium text-foreground">
                Moeda
              </Label>
              <Input
                id="mercury-acc-cur"
                required
                maxLength={3}
                value={form.currency}
                onChange={(e) =>
                  onChange({
                    ...form,
                    currency: e.target.value.toUpperCase(),
                  })
                }
                placeholder="BRL"
                className="h-9 font-mono text-xs uppercase"
              />
            </div>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 bg-muted/15 px-4 py-3">
        <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={saving}>
          Voltar
        </Button>
        <Button type="submit" size="sm" disabled={saving}>
          {saving
            ? "Criando..."
            : form.accountType === "analytic" || allowSyntheticSelection
              ? "Criar e selecionar conta"
              : "Criar conta sintética"}
        </Button>
      </div>
    </form>
  );
}
