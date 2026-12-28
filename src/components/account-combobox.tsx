import { useContext, useMemo, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { ChevronsUpDown, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { compareCodes, type AccountType } from "@/lib/accounts";
import {
  filterIndexedAccounts,
  getIndexedAccounts,
  groupByImmediateSyntheticParent,
  nextAvailableChildCode,
  sortAccountsByCode,
} from "@/lib/picker-search";
import { upsertAccountInCache } from "@/lib/query-cache-patch";
import { useEntity } from "@/hooks/use-entity";
import { keys, useAccounts } from "@/hooks/use-cadastros";
import type { AccountRecord } from "@/integrations/firebase/db";
import {
  buildInitialAccountForm,
  InlineCreateAccountView,
  PickerListView,
  PickerModalShell,
  type InlineCreateAccountFormState,
  type PickerEntityContext,
  type PickerListItem,
} from "@/components/picker-modal";

export interface AccountOption {
  id: string;
  code: string;
  short_code?: string | null | undefined;
  description: string;
  account_type?: AccountType | undefined;
  parent_id?: string | null | undefined;
}

export interface AccountComboboxProps {
  accounts: readonly AccountOption[];
  value: string;
  onValueChange: (accountId: string) => void;
  placeholder?: string | undefined;
  searchPlaceholder?: string | undefined;
  emptyText?: string | undefined;
  modalTitle?: string | undefined;
  clearOption?: { value: string; label: string } | undefined;
  disabled?: boolean | undefined;
  size?: "xs" | "sm" | "default" | undefined;
  className?: string | undefined;
  /** Enables the fixed top "+ Nova conta" button inside the modal when user can edit. Defaults to true. */
  allowCreate?: boolean | undefined;
  /** Whether creating a synthetic account is allowed for immediate selection (defaults to auto-detect from accounts). */
  allowSyntheticSelection?: boolean | undefined;
  /** Hidden input name for native FormData forms. */
  name?: string | undefined;
  id?: string | undefined;
  ariaLabel?: string | undefined;
  /** Full entity chart of accounts (synthetic + analytic) for parent selection; falls back to cached entity accounts. */
  allAccountsOverride?: readonly AccountRecord[] | undefined;
  /** Optional entity context fallback when rendered outside EntityProvider (e.g. unit tests). */
  entityContext?: PickerEntityContext | undefined;
  onAccountCreated?: ((account: AccountRecord) => void) | undefined;
}

type AccountModalView = "list" | "create" | "pick-parent";

function useSafeEntity() {
  try {
    return useEntity();
  } catch {
    return null;
  }
}

interface AccountPickerModalProps {
  accounts: readonly AccountOption[];
  localCreated: readonly AccountRecord[];
  value: string;
  onValueChange: (accountId: string) => void;
  onClose: () => void;
  searchPlaceholder: string;
  emptyText: string;
  modalTitle: string;
  clearOption?: { value: string; label: string } | undefined;
  allowCreate: boolean;
  allowSyntheticSelection?: boolean | undefined;
  disabled: boolean;
  allAccountsOverride?: readonly AccountRecord[] | undefined;
  entityContext?: PickerEntityContext | undefined;
  onLocalCreated: (created: AccountRecord) => void;
  onAccountCreated?: ((account: AccountRecord) => void) | undefined;
}

/**
 * Lazy-mounted modal body: only runs indexing, filtering, and dialog rendering when open === true.
 */
function AccountPickerModal({
  accounts,
  localCreated,
  value,
  onValueChange,
  onClose,
  searchPlaceholder,
  emptyText,
  modalTitle,
  clearOption,
  allowCreate,
  allowSyntheticSelection,
  disabled,
  allAccountsOverride,
  entityContext,
  onLocalCreated,
  onAccountCreated,
}: AccountPickerModalProps) {
  const ctx = useSafeEntity();
  const queryClient = useContext(QueryClientContext);

  const entityId = ctx?.entity.id ?? entityContext?.entityId ?? "";
  const ownerId = ctx?.user.uid ?? entityContext?.ownerId ?? "";
  const canEdit = ctx?.canEdit ?? entityContext?.canEdit ?? false;
  const defaultCurrency = ctx?.entity.functionalCurrency ?? entityContext?.currency ?? "BRL";

  // Hits infinite-staleTime session cache (0 Firestore reads once loaded)
  const { data: fetchedEntityAccounts = [] } = useAccounts(entityId, {
    enabled: Boolean(entityId) && !allAccountsOverride,
  });

  const [view, setView] = useState<AccountModalView>("list");
  const [query, setQuery] = useState("");
  const [parentQuery, setParentQuery] = useState("");
  const [createForm, setCreateForm] = useState<InlineCreateAccountFormState | null>(null);

  const showCreateButton = allowCreate && canEdit && !disabled && Boolean(entityId && ownerId);

  const allEntityAccounts = useMemo(() => {
    const base = allAccountsOverride ?? fetchedEntityAccounts;
    if (localCreated.length === 0) return base;
    const byId = new Map<string, AccountRecord>();
    for (const acc of base) byId.set(acc.id, acc);
    for (const acc of localCreated) byId.set(acc.id, acc);
    return sortAccountsByCode([...byId.values()]);
  }, [allAccountsOverride, fetchedEntityAccounts, localCreated]);

  const effectiveAllowSynthetic = useMemo(() => {
    if (allowSyntheticSelection !== undefined) return allowSyntheticSelection;
    return accounts.some((a) => a.account_type === "synthetic");
  }, [allowSyntheticSelection, accounts]);

  const selectableAccounts = useMemo(() => {
    if (localCreated.length === 0) return accounts;
    const byId = new Map<string, AccountOption>();
    for (const acc of accounts) byId.set(acc.id, acc);
    for (const acc of localCreated) {
      if (acc.account_type === "analytic" || effectiveAllowSynthetic) {
        if (!byId.has(acc.id)) byId.set(acc.id, acc);
      }
    }
    return [...byId.values()];
  }, [accounts, localCreated, effectiveAllowSynthetic]);

  // WeakMap-cached pre-sorted & pre-normalized search index
  const indexedSelectable = useMemo(
    () => getIndexedAccounts(selectableAccounts),
    [selectableAccounts],
  );

  const syntheticActiveAccounts = useMemo(
    () =>
      view === "pick-parent" || view === "create"
        ? allEntityAccounts.filter((a) => a.account_type === "synthetic" && a.is_active)
        : [],
    [allEntityAccounts, view],
  );
  const indexedSynthetics = useMemo(
    () => getIndexedAccounts(syntheticActiveAccounts),
    [syntheticActiveAccounts],
  );

  const filteredListItems = useMemo<PickerListItem[]>(() => {
    if (view !== "list") return [];
    const matches = filterIndexedAccounts(indexedSelectable, query);
    const items: PickerListItem[] = [];
    if (clearOption && !query.trim()) {
      items.push({
        id: `__clear__${clearOption.value}`,
        value: clearOption.value,
        primary: clearOption.label,
        isClearOption: true,
      });
    }
    const lookupSource = allEntityAccounts.length > 0 ? allEntityAccounts : selectableAccounts;
    const grouped = groupByImmediateSyntheticParent(matches, (entry) => entry.item, lookupSource);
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
        ...(a.account_type === "synthetic" ? { isSynthetic: true } : {}),
        ...(a.short_code && a.short_code !== a.code ? { trailing: a.short_code } : {}),
      });
    }
    return items;
  }, [indexedSelectable, query, clearOption, view, allEntityAccounts, selectableAccounts]);

  const filteredParentItems = useMemo<PickerListItem[]>(() => {
    if (view !== "pick-parent") return [];
    const matches = filterIndexedAccounts(indexedSynthetics, parentQuery);
    const items: PickerListItem[] = [];
    if (!parentQuery.trim()) {
      items.push({
        id: "__root__",
        value: "__root__",
        primary: "Nenhuma (criar conta raiz)",
        isClearOption: true,
      });
    }
    for (const entry of matches) {
      const a = entry.item;
      items.push({
        id: a.id,
        value: a.id,
        code: a.code,
        primary: a.description,
        isSynthetic: true,
      });
    }
    return items;
  }, [indexedSynthetics, parentQuery, view]);

  function enterCreateView() {
    setCreateForm(
      buildInitialAccountForm({
        allAccounts: allEntityAccounts,
        initialQuery: query,
        defaultCurrency,
        forceAnalytic: !effectiveAllowSynthetic,
      }),
    );
    setView("create");
  }

  function handleParentSelected(nextParentId: string) {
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
    setParentQuery("");
    setView("create");
  }

  function handleAccountCreated(created: AccountRecord, shouldSelectAndClose: boolean) {
    onLocalCreated(created);
    if (queryClient && entityId) {
      upsertAccountInCache<AccountRecord>(
        queryClient,
        keys.accounts(entityId),
        created,
        compareCodes,
        ownerId ? { uid: ownerId, entityId, kind: "accounts" } : undefined,
      );
    }
    onAccountCreated?.(created);
    if (shouldSelectAndClose) {
      onValueChange(created.id);
      onClose();
    }
  }

  const modalTitleText =
    view === "create"
      ? "Nova conta contábil"
      : view === "pick-parent"
        ? "Conta sintética superior"
        : modalTitle;

  const handleBack =
    view === "pick-parent"
      ? () => {
          setParentQuery("");
          setView("create");
        }
      : view === "create"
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
        if (view === "pick-parent") {
          e.preventDefault();
          setParentQuery("");
          setView("create");
        } else if (view === "create") {
          e.preventDefault();
          setView("list");
        }
      }}
      headerAction={
        view === "list" && showCreateButton ? (
          <button
            type="button"
            onClick={enterCreateView}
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
          items={filteredListItems}
          totalCount={indexedSelectable.length}
          selectedValue={value}
          onSelect={(selectedId) => {
            onValueChange(selectedId);
            onClose();
          }}
          emptyText={emptyText}
          itemNoun={{ singular: "conta", plural: "contas" }}
          createFromEmptyLabel={query.trim() ? `Criar conta "${query.trim()}"` : "Criar nova conta"}
          onCreateFromEmpty={showCreateButton ? enterCreateView : undefined}
        />
      )}

      {view === "create" && createForm && (
        <InlineCreateAccountView
          form={createForm}
          onChange={setCreateForm}
          allAccounts={allEntityAccounts}
          entityId={entityId}
          ownerId={ownerId}
          defaultCurrency={defaultCurrency}
          allowSyntheticSelection={effectiveAllowSynthetic}
          onOpenParentPicker={() => {
            setParentQuery("");
            setView("pick-parent");
          }}
          onCancel={() => setView("list")}
          onCreated={handleAccountCreated}
        />
      )}

      {view === "pick-parent" && createForm && (
        <PickerListView
          query={parentQuery}
          onQueryChange={setParentQuery}
          searchPlaceholder="Buscar conta sintética por código ou nome..."
          items={filteredParentItems}
          totalCount={indexedSynthetics.length}
          selectedValue={createForm.parentId}
          onSelect={handleParentSelected}
          emptyText="Nenhuma conta sintética encontrada."
          itemNoun={{ singular: "sintética", plural: "sintéticas" }}
        />
      )}
    </PickerModalShell>
  );
}

export function AccountCombobox({
  accounts,
  value,
  onValueChange,
  placeholder = "Selecione a conta contábil...",
  searchPlaceholder = "Buscar por código ou nome da conta...",
  emptyText = "Nenhuma conta contábil encontrada.",
  modalTitle = "Selecionar conta contábil",
  clearOption,
  disabled = false,
  size = "default",
  className,
  allowCreate = true,
  allowSyntheticSelection,
  name,
  id,
  ariaLabel,
  allAccountsOverride,
  entityContext,
  onAccountCreated,
}: AccountComboboxProps) {
  const [open, setOpen] = useState(false);
  const [localCreated, setLocalCreated] = useState<AccountRecord[]>([]);

  // Lightweight trigger lookup: O(n) scan only when value is non-empty, zero sorting or modal mounting
  const selected = useMemo<AccountOption | null>(() => {
    if (!value) return null;
    for (const acc of localCreated) {
      if (acc.id === value) return acc;
    }
    for (const acc of accounts) {
      if (acc.id === value) return acc;
    }
    return null;
  }, [accounts, localCreated, value]);

  const triggerLabel = selected
    ? `${selected.code} · ${selected.description}`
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
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {selected.code}
              </span>
              <span className="truncate">{selected.description}</span>
            </>
          ) : (
            <span className="truncate">{triggerLabel}</span>
          )}
        </span>
        <ChevronsUpDown className="size-3.5 shrink-0 opacity-55" aria-hidden="true" />
      </button>

      {open && (
        <AccountPickerModal
          accounts={accounts}
          localCreated={localCreated}
          value={value}
          onValueChange={onValueChange}
          onClose={() => setOpen(false)}
          searchPlaceholder={searchPlaceholder}
          emptyText={emptyText}
          modalTitle={modalTitle}
          clearOption={clearOption}
          allowCreate={allowCreate}
          allowSyntheticSelection={allowSyntheticSelection}
          disabled={disabled}
          allAccountsOverride={allAccountsOverride}
          entityContext={entityContext}
          onLocalCreated={(created) =>
            setLocalCreated((prev) => [...prev.filter((a) => a.id !== created.id), created])
          }
          onAccountCreated={onAccountCreated}
        />
      )}
    </>
  );
}
