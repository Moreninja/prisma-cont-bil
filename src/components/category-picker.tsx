import { useContext, useMemo, useState, type FormEvent } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { ChevronRight, ChevronsUpDown, Plus } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { friendlyError, normalizeText } from "@/lib/format";
import { compareCodes, type AccountType } from "@/lib/accounts";
import {
  filterIndexedAccounts,
  filterIndexedCategories,
  getIndexedAccounts,
  getIndexedCategories,
  groupByImmediateSyntheticParent,
  nextAvailableChildCode,
  sortAccountsByCode,
} from "@/lib/picker-search";
import { upsertAccountInCache, upsertCategoryInCache } from "@/lib/query-cache-patch";
import { useEntity } from "@/hooks/use-entity";
import { keys, useAccounts, useCategories } from "@/hooks/use-cadastros";
import { saveCategory, type AccountRecord, type CategoryRecord } from "@/integrations/firebase/db";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  buildInitialAccountForm,
  InlineCreateAccountView,
  PickerListView,
  PickerModalShell,
  type InlineCreateAccountFormState,
  type PickerEntityContext,
  type PickerListItem,
} from "@/components/picker-modal";

export interface CategoryOption {
  id: string;
  name: string;
  ledger_account_id: string;
  is_active?: boolean | undefined;
}

export interface CategoryPickerProps {
  /** Selectable categories; if omitted, loads from cached entity categories. */
  categories?: readonly CategoryOption[] | undefined;
  /** Entity chart of accounts (synthetic + analytic); if omitted, loads from cached entity accounts. */
  accounts?: readonly AccountRecord[] | undefined;
  /** Optional pre-built map of accountId -> AccountRecord to avoid re-creating maps per trigger row. */
  accountByIdMap?: ReadonlyMap<string, AccountRecord> | undefined;
  value: string;
  onValueChange: (categoryId: string) => void;
  placeholder?: string | undefined;
  searchPlaceholder?: string | undefined;
  emptyText?: string | undefined;
  modalTitle?: string | undefined;
  clearOption?: { value: string; label: string } | undefined;
  disabled?: boolean | undefined;
  size?: "xs" | "sm" | "default" | undefined;
  className?: string | undefined;
  /** Enables the fixed top "+ Nova categoria" button when user can edit. Defaults to true. */
  allowCreate?: boolean | undefined;
  /** Hidden input name for native FormData forms. */
  name?: string | undefined;
  id?: string | undefined;
  ariaLabel?: string | undefined;
  /** Optional entity context fallback when used outside EntityProvider (e.g. unit tests). */
  entityContext?: PickerEntityContext | undefined;
  onCategoryCreated?: ((category: CategoryRecord) => void) | undefined;
}

type CategoryModalView =
  "list" | "create-category" | "pick-account" | "create-account" | "pick-parent";

function useSafeEntity() {
  try {
    return useEntity();
  } catch {
    return null;
  }
}

// WeakMap cache so repeated open/close or shared accountsProp arrays reuse one accountById Map
const accountMapCache = new WeakMap<readonly AccountRecord[], ReadonlyMap<string, AccountRecord>>();

function getAccountMap(accounts: readonly AccountRecord[]): ReadonlyMap<string, AccountRecord> {
  const hit = accountMapCache.get(accounts);
  if (hit) return hit;
  const map = new Map(accounts.map((acc) => [acc.id, acc]));
  accountMapCache.set(accounts, map);
  return map;
}

interface CategoryPickerModalProps {
  categoriesProp?: readonly CategoryOption[] | undefined;
  accountsProp?: readonly AccountRecord[] | undefined;
  accountByIdMap?: ReadonlyMap<string, AccountRecord> | undefined;
  localCategories: readonly CategoryRecord[];
  localAccounts: readonly AccountRecord[];
  value: string;
  onValueChange: (categoryId: string) => void;
  onClose: () => void;
  searchPlaceholder: string;
  emptyText: string;
  modalTitle: string;
  clearOption?: { value: string; label: string } | undefined;
  disabled: boolean;
  allowCreate: boolean;
  entityContext?: PickerEntityContext | undefined;
  onLocalCategoryCreated: (category: CategoryRecord) => void;
  onLocalAccountCreated: (account: AccountRecord) => void;
  onCategoryCreated?: ((category: CategoryRecord) => void) | undefined;
}

/**
 * Lazy-mounted modal body: only runs indexing, filtering, and dialog rendering when open === true.
 */
function CategoryPickerModal({
  categoriesProp,
  accountsProp,
  accountByIdMap,
  localCategories,
  localAccounts,
  value,
  onValueChange,
  onClose,
  searchPlaceholder,
  emptyText,
  modalTitle,
  clearOption,
  disabled,
  allowCreate,
  entityContext,
  onLocalCategoryCreated,
  onLocalAccountCreated,
  onCategoryCreated,
}: CategoryPickerModalProps) {
  const ctx = useSafeEntity();
  const queryClient = useContext(QueryClientContext);

  const entityId = ctx?.entity.id ?? entityContext?.entityId ?? "";
  const ownerId = ctx?.user.uid ?? entityContext?.ownerId ?? "";
  const canEdit = ctx?.canEdit ?? entityContext?.canEdit ?? false;
  const defaultCurrency = ctx?.entity.functionalCurrency ?? entityContext?.currency ?? "BRL";

  // Hits infinite-staleTime session cache (0 Firestore reads once loaded)
  const { data: fetchedCategories = [] } = useCategories(entityId, {
    enabled: Boolean(entityId) && !categoriesProp,
  });
  const { data: fetchedAccounts = [] } = useAccounts(entityId, {
    enabled: Boolean(entityId) && !accountsProp,
  });

  const [view, setView] = useState<CategoryModalView>("list");
  const [query, setQuery] = useState("");
  const [accountQuery, setAccountQuery] = useState("");
  const [parentQuery, setParentQuery] = useState("");

  // Inline create category form state
  const [catName, setCatName] = useState("");
  const [catLedgerId, setCatLedgerId] = useState("");
  const [savingCat, setSavingCat] = useState(false);

  // Inline create account form state (nested cleanly in the same modal)
  const [accForm, setAccForm] = useState<InlineCreateAccountFormState | null>(null);

  const showCreateButton = allowCreate && canEdit && !disabled && Boolean(entityId && ownerId);

  const allAccounts = useMemo(() => {
    const base = accountsProp ?? fetchedAccounts;
    if (localAccounts.length === 0) return base;
    const byId = new Map<string, AccountRecord>();
    for (const acc of base) byId.set(acc.id, acc);
    for (const acc of localAccounts) byId.set(acc.id, acc);
    return sortAccountsByCode([...byId.values()]);
  }, [accountsProp, fetchedAccounts, localAccounts]);

  const accountById = useMemo<ReadonlyMap<string, AccountRecord>>(() => {
    if (localAccounts.length === 0 && accountByIdMap) return accountByIdMap;
    return getAccountMap(allAccounts);
  }, [allAccounts, localAccounts.length, accountByIdMap]);

  const baseCategories = useMemo(() => {
    const base = categoriesProp ?? fetchedCategories.filter((c) => c.is_active);
    if (localCategories.length === 0) return base;
    const byId = new Map<string, CategoryOption>();
    for (const c of base) byId.set(c.id, c);
    for (const c of localCategories) {
      if (!byId.has(c.id)) byId.set(c.id, c);
    }
    return [...byId.values()];
  }, [categoriesProp, fetchedCategories, localCategories]);

  // WeakMap-cached pre-sorted & pre-normalized category search index
  const indexedCategories = useMemo(
    () => getIndexedCategories(baseCategories, accountById),
    [baseCategories, accountById],
  );

  const analyticActiveAccounts = useMemo(
    () =>
      view === "pick-account"
        ? allAccounts.filter((a) => a.account_type === "analytic" && a.is_active)
        : [],
    [allAccounts, view],
  );
  const indexedAnalyticAccounts = useMemo(
    () => getIndexedAccounts(analyticActiveAccounts),
    [analyticActiveAccounts],
  );

  const syntheticActiveAccounts = useMemo(
    () =>
      view === "pick-parent"
        ? allAccounts.filter((a) => a.account_type === "synthetic" && a.is_active)
        : [],
    [allAccounts, view],
  );
  const indexedSyntheticAccounts = useMemo(
    () => getIndexedAccounts(syntheticActiveAccounts),
    [syntheticActiveAccounts],
  );

  const filteredCategoryItems = useMemo<PickerListItem[]>(() => {
    if (view !== "list") return [];
    const matches = filterIndexedCategories(indexedCategories, query);
    const items: PickerListItem[] = [];
    if (clearOption && !query.trim()) {
      items.push({
        id: `__clear__${clearOption.value}`,
        value: clearOption.value,
        primary: clearOption.label,
        isClearOption: true,
      });
    }
    const grouped = groupByImmediateSyntheticParent(
      matches,
      (entry) => entry.linkedAccount,
      allAccounts,
    );
    let sectionSeq = 0;
    for (const node of grouped) {
      if (node.kind === "section") {
        sectionSeq += 1;
        items.push({
          id: `__syn_hdr__${node.parent.id}__${sectionSeq}`,
          value: `__syn_hdr__${node.parent.id}`,
          code: node.parent.code,
          primary: node.parent.description,
          isSectionHeader: true,
        });
        continue;
      }
      const c = node.entry.item;
      const acc = node.entry.linkedAccount;
      const showSecondaryAccount =
        acc && normalizeText(acc.description) !== normalizeText(c.name)
          ? acc.description
          : undefined;
      items.push({
        id: c.id,
        value: c.id,
        ...(acc?.code ? { code: acc.code } : {}),
        primary: c.name,
        ...(showSecondaryAccount ? { secondary: showSecondaryAccount } : {}),
      });
    }
    return items;
  }, [indexedCategories, query, clearOption, view, allAccounts]);

  const filteredAnalyticItems = useMemo<PickerListItem[]>(() => {
    if (view !== "pick-account") return [];
    const matches = filterIndexedAccounts(indexedAnalyticAccounts, accountQuery);
    const grouped = groupByImmediateSyntheticParent(matches, (entry) => entry.item, allAccounts);
    const items: PickerListItem[] = [];
    let sectionSeq = 0;
    for (const node of grouped) {
      if (node.kind === "section") {
        sectionSeq += 1;
        items.push({
          id: `__syn_hdr__${node.parent.id}__${sectionSeq}`,
          value: `__syn_hdr__${node.parent.id}`,
          code: node.parent.code,
          primary: node.parent.description,
          isSectionHeader: true,
        });
        continue;
      }
      const a = node.entry.item;
      items.push({
        id: a.id,
        value: a.id,
        code: a.code,
        primary: a.description,
        ...(a.short_code && a.short_code !== a.code ? { trailing: a.short_code } : {}),
      });
    }
    return items;
  }, [indexedAnalyticAccounts, accountQuery, view, allAccounts]);

  const filteredParentItems = useMemo<PickerListItem[]>(() => {
    if (view !== "pick-parent") return [];
    const matches = filterIndexedAccounts(indexedSyntheticAccounts, parentQuery);
    const items: PickerListItem[] = [];
    if (!parentQuery.trim()) {
      items.push({
        id: "__root__",
        value: "__root__",
        primary: "Nenhuma (criar conta raiz)",
        isClearOption: true,
      });
    }
    for (const { item: a } of matches) {
      items.push({
        id: a.id,
        value: a.id,
        code: a.code,
        primary: a.description,
        isSynthetic: true,
      });
    }
    return items;
  }, [indexedSyntheticAccounts, parentQuery, view]);

  function enterCreateCategoryView() {
    const typed = query.trim();
    setCatName(typed && !/^[\d.]+$/.test(typed) ? typed : "");
    setCatLedgerId("");
    setView("create-category");
  }

  function enterCreateAccountView() {
    setAccForm(
      buildInitialAccountForm({
        allAccounts,
        initialQuery: accountQuery || catName,
        defaultCurrency,
        forceAnalytic: true,
      }),
    );
    setView("create-account");
  }

  function handleParentSelected(nextParentId: string) {
    if (!accForm) return;
    const parent =
      nextParentId === "__root__" ? null : (allAccounts.find((a) => a.id === nextParentId) ?? null);
    const nextType: AccountType = parent === null ? "synthetic" : accForm.accountType;
    const nextCode = nextAvailableChildCode(parent?.code ?? null, allAccounts, nextType);
    setAccForm({
      ...accForm,
      parentId: nextParentId,
      accountType: nextType,
      code: nextCode,
      nature: parent ? String(parent.nature) : accForm.nature || "4",
    });
    setParentQuery("");
    setView("create-account");
  }

  function handleInlineAccountCreated(created: AccountRecord, shouldSelectAndReturn: boolean) {
    onLocalAccountCreated(created);
    if (queryClient && entityId) {
      upsertAccountInCache<AccountRecord>(
        queryClient,
        keys.accounts(entityId),
        created,
        compareCodes,
        ownerId ? { uid: ownerId, entityId, kind: "accounts" } : undefined,
      );
    }
    if (shouldSelectAndReturn) {
      setCatLedgerId(created.id);
      if (!catName.trim()) {
        setCatName(created.description);
      }
      setAccForm(null);
      setAccountQuery("");
      setView("create-category");
    }
  }

  async function handleSaveCategory(e: FormEvent) {
    e.preventDefault();
    e.stopPropagation();

    const trimmedName = catName.trim();
    if (!trimmedName) {
      toast.error("Informe o nome da categoria.");
      return;
    }
    if (!catLedgerId) {
      toast.error("Selecione a conta contábil analítica vinculada.");
      return;
    }

    setSavingCat(true);
    try {
      const createdId = await saveCategory(entityId, ownerId, null, {
        name: trimmedName,
        ledger_account_id: catLedgerId,
        is_active: true,
      });

      const nowIso = new Date().toISOString();
      const createdCategory: CategoryRecord = {
        id: createdId,
        entity_id: entityId,
        name: trimmedName,
        ledger_account_id: catLedgerId,
        is_active: true,
        created_at: nowIso,
        updated_at: nowIso,
      };

      onLocalCategoryCreated(createdCategory);
      if (queryClient && entityId) {
        upsertCategoryInCache<CategoryRecord>(
          queryClient,
          keys.categories(entityId),
          createdCategory,
          ownerId ? { uid: ownerId, entityId, kind: "categories" } : undefined,
        );
      }

      onCategoryCreated?.(createdCategory);
      onValueChange(createdId);
      toast.success(`Categoria "${trimmedName}" criada e selecionada.`);
      onClose();
    } catch (error) {
      toast.error(friendlyError(error, "Erro ao criar categoria financeira."));
    } finally {
      setSavingCat(false);
    }
  }

  const chosenCatAccount = catLedgerId ? accountById.get(catLedgerId) : undefined;

  const modalTitleText =
    view === "create-category"
      ? "Nova categoria financeira"
      : view === "pick-account"
        ? "Selecionar conta contábil analítica"
        : view === "create-account"
          ? "Nova conta contábil"
          : view === "pick-parent"
            ? "Conta sintética superior"
            : modalTitle;

  const handleBack =
    view === "pick-parent"
      ? () => {
          setParentQuery("");
          setView("create-account");
        }
      : view === "create-account"
        ? () => setView("pick-account")
        : view === "pick-account"
          ? () => {
              setAccountQuery("");
              setView("create-category");
            }
          : view === "create-category"
            ? () => setView("list")
            : undefined;

  return (
    <PickerModalShell
      open={true}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={modalTitleText}
      onBack={handleBack}
      onEscape={(e) => {
        if (handleBack) {
          e.preventDefault();
          handleBack();
        }
      }}
      headerAction={
        view === "list" && showCreateButton ? (
          <button
            type="button"
            onClick={enterCreateCategoryView}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Nova categoria
          </button>
        ) : view === "pick-account" && showCreateButton ? (
          <button
            type="button"
            onClick={enterCreateAccountView}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Nova conta
          </button>
        ) : undefined
      }
    >
      {view === "list" && (
        <PickerListView
          query={query}
          onQueryChange={setQuery}
          searchPlaceholder={searchPlaceholder}
          items={filteredCategoryItems}
          totalCount={indexedCategories.length}
          selectedValue={value}
          onSelect={(selectedId) => {
            onValueChange(selectedId);
            onClose();
          }}
          emptyText={emptyText}
          itemNoun={{ singular: "categoria", plural: "categorias" }}
          createFromEmptyLabel={
            query.trim() ? `Criar categoria "${query.trim()}"` : "Criar nova categoria"
          }
          onCreateFromEmpty={showCreateButton ? enterCreateCategoryView : undefined}
        />
      )}

      {view === "create-category" && (
        <form
          onSubmit={(e) => void handleSaveCategory(e)}
          className="flex flex-1 min-h-0 flex-col overflow-hidden"
        >
          <div className="flex-1 min-h-0 space-y-4 overflow-y-auto overscroll-contain px-4 py-4">
            <div className="space-y-1.5">
              <Label htmlFor="mercury-cat-name" className="text-xs font-medium text-foreground">
                Nome da categoria *
              </Label>
              <Input
                id="mercury-cat-name"
                required
                autoFocus
                value={catName}
                onChange={(e) => setCatName(e.target.value)}
                placeholder="Ex.: Tarifas Bancárias, Energia Elétrica, Vendas..."
                className="h-9 text-sm"
              />
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-medium text-foreground">
                Conta contábil analítica *
              </Label>
              <button
                type="button"
                onClick={() => {
                  setAccountQuery("");
                  setView("pick-account");
                }}
                className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 text-left text-xs transition-colors hover:border-primary/40 hover:bg-muted/35 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/30"
              >
                <span className="flex min-w-0 items-center gap-2 truncate">
                  {chosenCatAccount ? (
                    <>
                      <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                        {chosenCatAccount.code}
                      </span>
                      <span className="truncate text-foreground">
                        {chosenCatAccount.description}
                      </span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">
                      Selecionar ou criar conta analítica...
                    </span>
                  )}
                </span>
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
              <p className="text-[11px] text-muted-foreground">
                A contabilização imediata usará esta conta analítica como contrapartida.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 bg-muted/15 px-4 py-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setView("list")}
              disabled={savingCat}
            >
              Voltar
            </Button>
            <Button type="submit" size="sm" disabled={savingCat || !catLedgerId || !catName.trim()}>
              {savingCat ? "Salvando..." : "Criar e selecionar categoria"}
            </Button>
          </div>
        </form>
      )}

      {view === "pick-account" && (
        <PickerListView
          query={accountQuery}
          onQueryChange={setAccountQuery}
          searchPlaceholder="Buscar conta analítica por código ou nome..."
          items={filteredAnalyticItems}
          totalCount={indexedAnalyticAccounts.length}
          selectedValue={catLedgerId}
          onSelect={(accId) => {
            setCatLedgerId(accId);
            if (!catName.trim()) {
              const chosen = accountById.get(accId);
              if (chosen) setCatName(chosen.description);
            }
            setAccountQuery("");
            setView("create-category");
          }}
          emptyText="Nenhuma conta analítica encontrada."
          itemNoun={{ singular: "conta", plural: "contas" }}
          createFromEmptyLabel={
            accountQuery.trim() ? `Criar conta "${accountQuery.trim()}"` : "Criar nova conta"
          }
          onCreateFromEmpty={showCreateButton ? enterCreateAccountView : undefined}
        />
      )}

      {view === "create-account" && accForm && (
        <InlineCreateAccountView
          form={accForm}
          onChange={setAccForm}
          allAccounts={allAccounts}
          entityId={entityId}
          ownerId={ownerId}
          defaultCurrency={defaultCurrency}
          allowSyntheticSelection={false}
          onOpenParentPicker={() => {
            setParentQuery("");
            setView("pick-parent");
          }}
          onCancel={() => setView("pick-account")}
          onCreated={handleInlineAccountCreated}
        />
      )}

      {view === "pick-parent" && accForm && (
        <PickerListView
          query={parentQuery}
          onQueryChange={setParentQuery}
          searchPlaceholder="Buscar conta sintética por código ou nome..."
          items={filteredParentItems}
          totalCount={indexedSyntheticAccounts.length}
          selectedValue={accForm.parentId}
          onSelect={handleParentSelected}
          emptyText="Nenhuma conta sintética encontrada."
          itemNoun={{ singular: "sintética", plural: "sintéticas" }}
        />
      )}
    </PickerModalShell>
  );
}

export function CategoryPicker({
  categories: categoriesProp,
  accounts: accountsProp,
  accountByIdMap,
  value,
  onValueChange,
  placeholder = "Selecionar categoria...",
  searchPlaceholder = "Buscar por nome ou código contábil...",
  emptyText = "Nenhuma categoria encontrada.",
  modalTitle = "Selecionar categoria",
  clearOption,
  disabled = false,
  size = "default",
  className,
  allowCreate = true,
  name,
  id,
  ariaLabel,
  entityContext,
  onCategoryCreated,
}: CategoryPickerProps) {
  const ctx = useSafeEntity();
  const entityId = ctx?.entity.id ?? entityContext?.entityId ?? "";

  // Only read from cached queries when parent didn't pass categories/accounts AND a value needs label resolution
  const needCatsForLabel = Boolean(value) && !categoriesProp;
  const needAccsForLabel = Boolean(value) && !accountsProp && !accountByIdMap;

  const { data: fetchedCategories = [] } = useCategories(entityId, {
    enabled: Boolean(entityId) && needCatsForLabel,
  });
  const { data: fetchedAccounts = [] } = useAccounts(entityId, {
    enabled: Boolean(entityId) && needAccsForLabel,
  });

  const [open, setOpen] = useState(false);
  const [localCategories, setLocalCategories] = useState<CategoryRecord[]>([]);
  const [localAccounts, setLocalAccounts] = useState<AccountRecord[]>([]);

  const selected = useMemo<CategoryOption | null>(() => {
    if (!value) return null;
    for (const c of localCategories) {
      if (c.id === value) return c;
    }
    const source = categoriesProp ?? fetchedCategories;
    for (const c of source) {
      if (c.id === value) return c;
    }
    return null;
  }, [value, localCategories, categoriesProp, fetchedCategories]);

  const selectedLinkedAccount = useMemo<AccountRecord | undefined>(() => {
    if (!selected) return undefined;
    for (const acc of localAccounts) {
      if (acc.id === selected.ledger_account_id) return acc;
    }
    if (accountByIdMap) return accountByIdMap.get(selected.ledger_account_id);
    const accSource = accountsProp ?? fetchedAccounts;
    return getAccountMap(accSource).get(selected.ledger_account_id);
  }, [selected, localAccounts, accountByIdMap, accountsProp, fetchedAccounts]);

  const triggerLabel = selected
    ? selectedLinkedAccount
      ? `${selected.name} (${selectedLinkedAccount.code})`
      : selected.name
    : clearOption && value === clearOption.value
      ? clearOption.label
      : placeholder;

  const isPlaceholder = !selected && !(clearOption && value === clearOption.value);

  return (
    <>
      {name && <input type="hidden" name={name} value={value} />}
      <button
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        disabled={disabled}
        title={triggerLabel}
        onClick={() => setOpen(true)}
        className={cn(
          "inline-flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-input bg-card font-normal text-foreground shadow-[0_1px_1px_rgba(15,23,42,0.02)] transition-colors",
          "hover:border-primary/35 hover:bg-accent/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:border-primary/60",
          "disabled:cursor-not-allowed disabled:opacity-50",
          size === "xs"
            ? "h-7 px-2 text-xs"
            : size === "sm"
              ? "h-8 px-2.5 text-xs"
              : "h-9 px-3 text-sm",
          isPlaceholder && "text-muted-foreground",
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate text-left">
          {selected ? (
            <>
              <span className="truncate">{selected.name}</span>
              {selectedLinkedAccount && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {selectedLinkedAccount.code}
                </span>
              )}
            </>
          ) : (
            <span className="truncate">{triggerLabel}</span>
          )}
        </span>
        <ChevronsUpDown className="size-3.5 shrink-0 opacity-55" aria-hidden="true" />
      </button>

      {open && (
        <CategoryPickerModal
          categoriesProp={categoriesProp}
          accountsProp={accountsProp}
          accountByIdMap={accountByIdMap}
          localCategories={localCategories}
          localAccounts={localAccounts}
          value={value}
          onValueChange={onValueChange}
          onClose={() => setOpen(false)}
          searchPlaceholder={searchPlaceholder}
          emptyText={emptyText}
          modalTitle={modalTitle}
          clearOption={clearOption}
          disabled={disabled}
          allowCreate={allowCreate}
          entityContext={entityContext}
          onLocalCategoryCreated={(created) =>
            setLocalCategories((prev) => [...prev.filter((c) => c.id !== created.id), created])
          }
          onLocalAccountCreated={(created) =>
            setLocalAccounts((prev) => [...prev.filter((a) => a.id !== created.id), created])
          }
          onCategoryCreated={onCategoryCreated}
        />
      )}
    </>
  );
}
