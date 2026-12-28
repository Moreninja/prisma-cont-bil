import { Link } from "@tanstack/react-router";
import { useMemo, useState, type FormEvent } from "react";
import { useEntity } from "@/hooks/use-entity";
import { useAccounts, keys } from "@/hooks/use-cadastros";
import { clearCatalogCache } from "@/lib/catalog-cache";
import { patchCatalogItemFields, removeCatalogItem } from "@/lib/query-cache-patch";
import {
  validateNewAccount,
  suggestNextChildCode,
  buildTree,
  findInconsistentNatureAccounts,
  findStructuralChartAnomalies,
  natureLabel,
  TYPE_LABEL,
  codeSegments,
  compareCodes,
  expectedLevel,
  type AccountType,
  type TreeNode,
} from "@/lib/accounts";
import { readTableFile } from "@/lib/read-table-file";
import {
  CHART_FIELDS,
  analyzeChartImport,
  resolveChartImport,
  guessMapping,
  gridToRows,
  looksLikeHeader,
  type ChartField,
  type RawAccountRow,
  type Decision,
} from "@/lib/chart-import";
import { friendlyError } from "@/lib/format";
import { cn } from "@/lib/utils";
import { SYNTHETIC_TABLE_ROW_CLASS, SYNTHETIC_TREE_ROW_CLASS } from "@/lib/account-styles";
import { QueryErrorState } from "@/components/query-error-state";
import {
  createChartAccount,
  deleteChartAccount,
  importChartAccounts,
  listChartAccounts,
  toggleChartAccountActive,
  updateChartAccount,
  updateChartAccountsNature,
} from "@/integrations/firebase/db";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent } from "@/components/ui/card";
import { AccountCombobox } from "@/components/account-combobox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  ChevronRight,
  CirclePlus,
  MoreHorizontal,
  Pencil,
  Search,
} from "lucide-react";
import { ConfirmDialog } from "@/components/workbench/confirm-dialog";

interface AccountRow {
  id: string;
  entity_id: string;
  code: string;
  short_code: string | null;
  description: string;
  account_type: "synthetic" | "analytic";
  parent_id: string | null;
  level: number;
  nature: number;
  currency: string | null;
  is_active: boolean;
  allow_classification: boolean;
}

interface FormState {
  shortCode: string;
  id: string | null;
  code: string;
  description: string;
  accountType: AccountType;
  nature: string;
  currency: string;
  parentId: string | null;
  parentCode: string | null;
  isActive: boolean;
}

const emptyForm: FormState = {
  shortCode: "",
  id: null,
  code: "",
  description: "",
  accountType: "analytic",
  nature: "",
  currency: "",
  parentId: null,
  parentCode: null,
  isActive: true,
};

export function ChartOfAccountsPage() {
  const { user, entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const { data: accounts = [], isLoading, isError, error, refetch } = useAccounts(entity.id);

  const [search, setSearch] = useState("");
  const [natureFilter, setNatureFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmFixNatureOpen, setConfirmFixNatureOpen] = useState(false);

  const byCode = useMemo(() => new Map(accounts.map((a) => [a.code, a])), [accounts]);
  const tree = useMemo(() => buildTree(accounts as AccountRow[]), [accounts]);
  const inconsistentNatureAccounts = useMemo(
    () => findInconsistentNatureAccounts(accounts),
    [accounts],
  );
  const structuralAnomalies = useMemo(() => findStructuralChartAnomalies(accounts), [accounts]);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (a: AccountRow) =>
      (natureFilter === "all" || String(a.nature) === natureFilter) &&
      (typeFilter === "all" || a.account_type === typeFilter) &&
      (statusFilter === "all" || (statusFilter === "active" ? a.is_active : !a.is_active)) &&
      (q === "" ||
        a.short_code?.includes(q) ||
        a.code.includes(q) ||
        a.description.toLowerCase().includes(q));
  }, [search, natureFilter, typeFilter, statusFilter]);

  // A node is shown when it matches or has a shown descendant.
  const visible = useMemo(() => {
    const shown = new Set<string>();
    const walk = (node: TreeNode<AccountRow>): boolean => {
      const self = matches(node.row);
      const anyChild = node.children.map(walk).some(Boolean);
      if (self || anyChild) shown.add(node.row.id);
      return self || anyChild;
    };
    tree.forEach(walk);
    return shown;
  }, [tree, matches]);

  const visibleTree = useMemo(() => {
    const filter = (nodes: TreeNode<AccountRow>[]): TreeNode<AccountRow>[] =>
      nodes
        .filter((n) => visible.has(n.row.id))
        .map((n) => ({ ...n, children: filter(n.children) }));
    return filter(tree);
  }, [tree, visible]);

  const syntheticActiveAccounts = useMemo(
    () =>
      accounts
        .filter((a) => a.account_type === "synthetic" && a.is_active)
        .sort((a, b) => compareCodes(a.code, b.code)),
    [accounts],
  );

  const siblingCodes = (parentCode: string | null) =>
    accounts
      .filter((a) => {
        const p = codeSegments(a.code).slice(0, -1).join(".");
        return p === (parentCode ?? "");
      })
      .map((a) => a.code);

  const nextFreeCode = (parentCode: string | null, type: AccountType) => {
    const siblings = siblingCodes(parentCode);
    const existing = new Set(accounts.map((a) => a.code));
    let candidate = suggestNextChildCode(parentCode, siblings, type);
    let guard = 0;
    while (existing.has(candidate) && guard < 1000) {
      siblings.push(candidate);
      candidate = suggestNextChildCode(parentCode, siblings, type);
      guard++;
    }
    return candidate;
  };

  const startCreate = (parent: AccountRow | null) => {
    const parentCode = parent?.code ?? null;
    const childType: AccountType =
      parent === null ? "synthetic" : parent.level >= 3 ? "analytic" : "synthetic";
    setForm({
      ...emptyForm,
      accountType: childType,
      nature: parent ? String(parent.nature) : "",
      currency: parent?.currency ?? entity.functionalCurrency ?? "BRL",
      parentId: parent?.id ?? null,
      parentCode,
      code: nextFreeCode(parentCode, childType),
    });
  };

  const startEdit = (a: AccountRow) => {
    const parent = a.parent_id ? accounts.find((p) => p.id === a.parent_id) : undefined;
    setForm({
      id: a.id,
      code: a.code,
      shortCode: a.short_code ?? "",
      description: a.description,
      accountType: a.account_type,
      nature: String(a.nature),
      currency: a.currency ?? "",
      parentId: a.parent_id,
      parentCode: parent?.code ?? null,
      isActive: a.is_active,
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const parentInfo = form.parentId ? accounts.find((a) => a.id === form.parentId) : null;
    const errors = validateNewAccount(
      {
        code: form.code,
        description: form.description,
        accountType: form.accountType,
        nature: Number(form.nature),
        currency: form.currency || null,
      },
      parentInfo
        ? {
            code: parentInfo.code,
            accountType: parentInfo.account_type as AccountType,
            nature: parentInfo.nature,
          }
        : null,
      new Set(accounts.filter((a) => a.id !== form.id).map((a) => a.code)),
    );
    if (errors.length > 0) {
      toast.error(errors[0]);
      return;
    }
    setBusy(true);
    const trimmedCode = form.code.trim();
    try {
      if (form.id) {
        const nextCurrency = form.accountType === "analytic" ? form.currency.toUpperCase() : null;
        await updateChartAccount(entity.id, form.id, {
          code: trimmedCode,
          short_code: form.shortCode.trim() || null,
          description: form.description.trim(),
          account_type: form.accountType,
          currency: nextCurrency,
          is_active: form.isActive,
        });
        patchCatalogItemFields<AccountRow>(
          queryClient,
          keys.accounts(entity.id),
          form.id,
          {
            code: trimmedCode,
            short_code: form.shortCode.trim() || null,
            description: form.description.trim(),
            account_type: form.accountType,
            currency: nextCurrency,
            is_active: form.isActive,
          },
          (x1, x2) => compareCodes(x1.code, x2.code),
          { uid: user.uid, entityId: entity.id, kind: "accounts" },
        );
      } else {
        await createChartAccount(entity.id, user.uid, {
          code: trimmedCode,
          short_code: form.shortCode.trim() || null,
          description: form.description.trim(),
          account_type: form.accountType,
          nature: Number(form.nature),
          currency: form.accountType === "analytic" ? form.currency.toUpperCase() : null,
          parent_id: form.parentId,
          is_active: form.isActive,
        });
        clearCatalogCache(user.uid, entity.id, "accounts");
        void queryClient.invalidateQueries({ queryKey: keys.accounts(entity.id) });
      }
      toast.success(form.id ? "Conta atualizada." : "Conta criada.");
      setForm(null);
    } catch (error) {
      toast.error(friendlyError(error));
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (a: AccountRow) => {
    try {
      await toggleChartAccountActive(entity.id, a.id, !a.is_active);
      patchCatalogItemFields<AccountRow>(
        queryClient,
        keys.accounts(entity.id),
        a.id,
        { is_active: !a.is_active },
        undefined,
        { uid: user.uid, entityId: entity.id, kind: "accounts" },
      );
      toast.success(a.is_active ? "Conta inativada." : "Conta reativada.");
    } catch (error) {
      toast.error(friendlyError(error));
    }
  };

  const remove = async (a: AccountRow) => {
    try {
      await deleteChartAccount(entity.id, user.uid, a.id);
      removeCatalogItem<AccountRow>(queryClient, keys.accounts(entity.id), a.id, {
        uid: user.uid,
        entityId: entity.id,
        kind: "accounts",
      });
      toast.success("Conta excluída.");
    } catch (error) {
      toast.error(friendlyError(error, "Não foi possível excluir. A conta pode estar em uso."));
    }
  };

  const renderNodes = (nodes: TreeNode<AccountRow>[]) =>
    nodes.map((node) => {
      const a = node.row;
      const hasChildren = node.children.length > 0;
      const isCollapsed = collapsed.has(a.id);
      return (
        <div key={a.id}>
          <div
            data-account-type={a.account_type}
            className={cn(
              "group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm transition-colors",
              a.account_type === "synthetic" ? SYNTHETIC_TREE_ROW_CLASS : "hover:bg-accent",
            )}
            style={{ paddingLeft: `${node.depth * 20 + 8}px` }}
          >
            <button
              className={`flex size-5 shrink-0 items-center justify-center rounded ${hasChildren ? "hover:bg-muted" : "invisible"}`}
              onClick={() =>
                setCollapsed((s) => {
                  const n = new Set(s);
                  if (n.has(a.id)) n.delete(a.id);
                  else n.add(a.id);
                  return n;
                })
              }
            >
              <ChevronRight
                className={`size-3.5 transition-transform ${isCollapsed ? "" : "rotate-90"}`}
              />
            </button>
            <span className="w-36 shrink-0 font-mono text-xs">
              {a.code} {a.short_code && "(" + a.short_code + ")"}
            </span>
            <Link
              to="/balancete"
              search={{ account: a.id }}
              className="text-xs text-primary/80 underline-offset-4 hover:text-primary hover:underline"
            >
              Movimentos
            </Link>
            <span
              className={`flex-1 truncate ${a.is_active ? "" : "text-muted-foreground line-through"}`}
            >
              {a.description}
            </span>
            <Badge variant="outline" className="hidden shrink-0 sm:inline-flex">
              {natureLabel(a.nature)}
            </Badge>
            <Badge variant="secondary" className="hidden shrink-0 md:inline-flex">
              {TYPE_LABEL[a.account_type]}
            </Badge>
            {!a.is_active && (
              <Badge variant="outline" className="shrink-0 text-muted-foreground">
                Inativa
              </Badge>
            )}
            {canEdit && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-muted opacity-0 transition-opacity group-hover:opacity-100">
                    <MoreHorizontal className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => startCreate(a)}>
                    <CirclePlus className="size-4" /> Adicionar subconta
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => startEdit(a)}>
                    <Pencil className="size-4" /> Editar
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void toggleActive(a)}>
                    {a.is_active ? "Inativar" : "Reativar"}
                  </DropdownMenuItem>
                  <DropdownMenuItem className="text-destructive" onClick={() => void remove(a)}>
                    Excluir
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {hasChildren && !isCollapsed && renderNodes(node.children)}
        </div>
      );
    });

  const parentCandidate = form ? (accounts.find((a) => a.id === form.parentId) ?? null) : null;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
            Plano de Contas
          </h1>
          <p className="text-sm text-muted-foreground">{accounts.length} contas cadastradas</p>
        </div>
        {canEdit && (
          <div className="flex gap-2">
            <ChartImport entity={entity.id} />
            <Button onClick={() => startCreate(null)}>
              <CirclePlus className="size-4" /> Nova conta
            </Button>
          </div>
        )}
      </div>

      {inconsistentNatureAccounts.length > 0 && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 text-sm space-y-2"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <p className="font-medium">
                  Diagnóstico: {inconsistentNatureAccounts.length} conta(s) com natureza divergente
                </p>
                <p className="text-xs text-muted-foreground">
                  Nenhuma conta foi alterada automaticamente. Confira abaixo o código, a natureza
                  atual e a natureza esperada antes de confirmar qualquer ajuste.
                </p>
              </div>
            </div>
            {canEdit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setConfirmFixNatureOpen(true)}
              >
                Corrigir natureza ({inconsistentNatureAccounts.length} conta
                {inconsistentNatureAccounts.length === 1 ? "" : "s"})
              </Button>
            )}
          </div>
          <ul className="space-y-1 pl-6 text-xs text-muted-foreground list-disc">
            {inconsistentNatureAccounts.map((item) => (
              <li key={item.account.id}>
                <span className="font-mono font-medium text-foreground">{item.account.code}</span> ·{" "}
                {item.account.description} — atual:{" "}
                <strong className="text-foreground">{natureLabel(item.currentNature)}</strong>,
                esperada:{" "}
                <strong className="text-foreground">{natureLabel(item.expectedNature)}</strong> (
                {item.reason})
              </li>
            ))}
          </ul>
        </div>
      )}

      {structuralAnomalies.length > 0 && (
        <div
          role="status"
          className="mt-3 rounded-lg border border-sky-500/40 bg-sky-500/10 p-3.5 text-sm space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-sky-600 dark:text-sky-400" />
            <div>
              <p className="font-medium">
                Alerta estrutural: {structuralAnomalies.length} agrupamento(s) de Resultado para
                revisão manual
              </p>
              <p className="text-xs text-muted-foreground">
                A natureza contábil (Resultado) está correta, mas há subcontas de despesa sob um
                grupo de receita (ou vice-versa). Nenhuma conta é movida automaticamente; avalie
                reorganizar manualmente para manter a DRE e o filtro de categorias fiéis.
              </p>
            </div>
          </div>
          <ul className="space-y-1 pl-6 text-xs text-muted-foreground list-disc">
            {structuralAnomalies.map((item) => (
              <li key={item.account.id}>
                <span className="font-mono font-medium text-foreground">{item.account.code}</span> ·{" "}
                {item.account.description} (sob{" "}
                <span className="font-mono text-foreground">{item.parent.code}</span>{" "}
                {item.parent.description}) — {item.recommendation}
              </li>
            ))}
          </ul>
        </div>
      )}

      <ConfirmDialog
        open={confirmFixNatureOpen}
        title={`Corrigir natureza de ${inconsistentNatureAccounts.length} conta(s)?`}
        description={`Esta ação atualizará exclusivamente a natureza das ${inconsistentNatureAccounts.length} conta(s) listada(s) no diagnóstico (${inconsistentNatureAccounts
          .slice(0, 5)
          .map(
            (i) =>
              `${i.account.code}: ${natureLabel(i.currentNature)} → ${natureLabel(i.expectedNature)}`,
          )
          .join(
            "; ",
          )}${inconsistentNatureAccounts.length > 5 ? "…" : ""}). Nenhuma outra conta do plano será alterada.`}
        confirmLabel={`Confirmar correção (${inconsistentNatureAccounts.length})`}
        busy={busy}
        onCancel={() => setConfirmFixNatureOpen(false)}
        onConfirm={() => {
          const targets = inconsistentNatureAccounts.map((i) => ({
            accountId: i.account.id,
            nature: i.expectedNature,
          }));
          if (targets.length === 0) {
            setConfirmFixNatureOpen(false);
            return;
          }
          setBusy(true);
          void updateChartAccountsNature(entity.id, targets)
            .then(async (count) => {
              await queryClient.invalidateQueries({ queryKey: keys.accounts(entity.id) });
              toast.success(`Natureza atualizada em ${count} conta(s).`);
              setConfirmFixNatureOpen(false);
            })
            .catch((err) => {
              toast.error(friendlyError(err, "Erro ao corrigir natureza das contas"));
            })
            .finally(() => setBusy(false));
        }}
      />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            placeholder="Buscar por código ou descrição"
            className="w-72 pl-8"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select value={natureFilter} onValueChange={setNatureFilter}>
          <SelectTrigger className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todas as naturezas</SelectItem>
            {[1, 2, 3, 4, 5].map((n) => (
              <SelectItem key={n} value={String(n)}>
                {natureLabel(n)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Sintéticas e analíticas</SelectItem>
            <SelectItem value="synthetic">Sintéticas</SelectItem>
            <SelectItem value="analytic">Analíticas</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Ativas e inativas</SelectItem>
            <SelectItem value="active">Ativas</SelectItem>
            <SelectItem value="inactive">Inativas</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <Card className="mt-4">
        <CardContent className="p-2">
          {isLoading ? (
            <p className="p-6 text-center text-sm text-muted-foreground">Carregando…</p>
          ) : isError ? (
            <QueryErrorState
              error={error}
              title="Não foi possível carregar o plano de contas"
              onRetry={() => void refetch()}
              className="m-2"
            />
          ) : visibleTree.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              Nenhuma conta encontrada. Importe seu plano de contas ou cadastre a primeira conta
              raiz.
            </p>
          ) : (
            renderNodes(visibleTree)
          )}
        </CardContent>
      </Card>

      <Dialog open={form !== null} onOpenChange={(open) => !open && setForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{form?.id ? "Editar conta" : "Nova conta"}</DialogTitle>
            <DialogDescription>
              {form?.parentCode ? `Subordinada a ${form.parentCode}` : "Conta raiz do plano"}
            </DialogDescription>
          </DialogHeader>
          {form && (
            <form className="grid gap-3" onSubmit={submit}>
              {form.id === null && (
                <div className="grid gap-1.5">
                  <Label>Conta sintética superior (pai)</Label>
                  <AccountCombobox
                    allowCreate={false}
                    accounts={syntheticActiveAccounts}
                    value={form.parentId ?? "__root__"}
                    onValueChange={(nextParentId) => {
                      const parent =
                        nextParentId === "__root__"
                          ? null
                          : (accounts.find((a) => a.id === nextParentId) ?? null);
                      const nextType: AccountType =
                        parent === null ? "synthetic" : form.accountType;
                      setForm({
                        ...form,
                        parentId: parent?.id ?? null,
                        parentCode: parent?.code ?? null,
                        accountType: nextType,
                        nature: parent ? String(parent.nature) : form.nature,
                        code: nextFreeCode(parent?.code ?? null, nextType),
                      });
                    }}
                    clearOption={{ value: "__root__", label: "Nenhuma (conta raiz)" }}
                    placeholder="Pesquisar conta sintética..."
                    searchPlaceholder="Pesquisar conta sintética por código ou nome..."
                  />
                </div>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor="acc-code">Código</Label>
                <Input
                  id="acc-code"
                  required
                  value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value })}
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Código reduzido</Label>
                <Input
                  value={form.shortCode}
                  maxLength={32}
                  onChange={(e) => setForm({ ...form, shortCode: e.target.value })}
                />
                <Label htmlFor="acc-desc">Descrição</Label>
                <Input
                  id="acc-desc"
                  required
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label>Tipo</Label>
                  <Select
                    value={form.accountType}
                    onValueChange={(v) => {
                      const nextType = v as AccountType;
                      setForm({
                        ...form,
                        accountType: nextType,
                        code:
                          form.id === null ? nextFreeCode(form.parentCode, nextType) : form.code,
                      });
                    }}
                    disabled={form.id !== null}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="synthetic">Sintética</SelectItem>
                      <SelectItem value="analytic">Analítica</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label>Natureza</Label>
                  <Select
                    value={form.nature}
                    onValueChange={(v) => setForm({ ...form, nature: v })}
                    disabled={form.id !== null || form.parentId !== null}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Selecione" />
                    </SelectTrigger>
                    <SelectContent>
                      {[1, 2, 3, 4, 5].map((n) => (
                        <SelectItem key={n} value={String(n)}>
                          {natureLabel(n)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {form.accountType === "analytic" && (
                <div className="grid gap-1.5">
                  <Label htmlFor="acc-cur">Moeda</Label>
                  <Input
                    id="acc-cur"
                    required
                    maxLength={3}
                    value={form.currency}
                    onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })}
                    placeholder="BRL"
                  />
                </div>
              )}
              {form.id !== null && (
                <div className="flex items-center justify-between rounded-md border p-3">
                  <Label htmlFor="acc-active" className="font-normal">
                    Conta ativa
                  </Label>
                  <Switch
                    id="acc-active"
                    checked={form.isActive}
                    onCheckedChange={(v) => setForm({ ...form, isActive: v })}
                  />
                </div>
              )}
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

// ---- importação ----

function ChartImport({ entity }: { entity: string }) {
  const { user } = useEntity();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [grid, setGrid] = useState<string[][] | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [hasHeader, setHasHeader] = useState(true);
  const [mapping, setMapping] = useState<Partial<Record<ChartField, number>>>({});
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [existingCodes, setExistingCodes] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const rows: RawAccountRow[] = useMemo(
    () => (grid ? gridToRows(grid, hasHeader, mapping) : []),
    [grid, hasHeader, mapping],
  );
  const issues = useMemo(
    () => (rows.length > 0 ? analyzeChartImport(rows, existingCodes) : []),
    [rows, existingCodes],
  );
  const resolved = useMemo(
    () => resolveChartImport(rows, issues, decisions, existingCodes),
    [rows, issues, decisions, existingCodes],
  );
  const [updateExisting, setUpdate] = useState(false);
  const [pendingUpdateMatches, setPendingUpdateMatches] = useState<AccountRow[] | null>(null);
  const blockingLeft = resolved.pending.length > 0;

  const onFile = async (file: File) => {
    setDecisions({});
    setGrid(null);
    try {
      const existingList = await listChartAccounts(entity, user.uid);
      setExistingCodes(new Set(existingList.map((r) => r.code)));
      const result = await readTableFile(file);
      setGrid(result.grid);
      setNotes(result.notes);
      const header = looksLikeHeader(result.grid);
      setHasHeader(header);
      setMapping(guessMapping(result.grid, header));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Não foi possível ler o arquivo.");
    }
  };

  const executeImport = async (matchesToUpdate: AccountRow[]) => {
    setBusy(true);
    try {
      for (const a of matchesToUpdate) {
        const nextDesc = rows.find((r) => r.code === a.code)?.description;
        if (nextDesc) {
          await updateChartAccount(entity, a.id, {
            ...a,
            description: nextDesc,
          });
        }
      }
      const count = await importChartAccounts(entity, user.uid, resolved.accounts);
      const updatedSuffix =
        matchesToUpdate.length > 0 ? ` e ${matchesToUpdate.length} descrições atualizadas` : "";
      toast.success(`${count} contas importadas${updatedSuffix}.`);
      setPendingUpdateMatches(null);
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: keys.accounts(entity) });
    } catch (error) {
      toast.error(friendlyError(error));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (updateExisting) {
      setBusy(true);
      try {
        const found = await listChartAccounts(entity, user.uid);
        const matches = found.filter((a) =>
          rows.some(
            (r) => r.code === a.code && r.description.trim() && r.description !== a.description,
          ),
        );
        if (matches.length > 0) {
          setBusy(false);
          setPendingUpdateMatches(matches);
          return;
        }
      } catch (error) {
        setBusy(false);
        toast.error(friendlyError(error));
        return;
      }
    }
    await executeImport([]);
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          setOpen(v);
          if (!v) {
            setGrid(null);
            setDecisions({});
            setPendingUpdateMatches(null);
          }
        }}
      >
        <Button variant="outline" onClick={() => setOpen(true)}>
          Importar arquivo
        </Button>
        <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-2xl">
          <DialogHeader>
            <label>
              <input
                type="checkbox"
                checked={updateExisting}
                onChange={(e) => setUpdate(e.target.checked)}
              />{" "}
              Atualizar descrições existentes por código
            </label>
            <DialogTitle>Importar plano de contas</DialogTitle>
            <DialogDescription>
              PDF, CSV, XLS ou XLSX. Nada é gravado antes da sua confirmação na revisão.
            </DialogDescription>
          </DialogHeader>
          {!grid ? (
            <Input
              type="file"
              accept=".pdf,.csv,.txt,.xls,.xlsx"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onFile(f);
              }}
            />
          ) : (
            <div className="grid gap-4">
              {notes.map((n) => (
                <p key={n} className="text-xs text-muted-foreground">
                  {n}
                </p>
              ))}
              <div className="grid gap-2">
                <div className="flex items-center justify-between">
                  <Label>Mapeamento de colunas</Label>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={hasHeader}
                      onChange={(e) => setHasHeader(e.target.checked)}
                    />{" "}
                    primeira linha é título
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {CHART_FIELDS.map((f) => (
                    <div key={f.key} className="grid gap-1">
                      <Label className="text-xs text-muted-foreground">
                        {f.label}
                        {f.required && " *"}
                      </Label>
                      <Select
                        value={String(mapping[f.key] ?? "")}
                        onValueChange={(v) => setMapping({ ...mapping, [f.key]: Number(v) })}
                      >
                        <SelectTrigger className="h-8">
                          <SelectValue placeholder="—" />
                        </SelectTrigger>
                        <SelectContent>
                          {grid[0]?.map((_, c) => (
                            <SelectItem key={c} value={String(c)}>
                              {grid[0]?.[c] || `Coluna ${c + 1}`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <Label className="mb-1.5 block">Prévia — {rows.length} linha(s)</Label>
                <div className="max-h-40 overflow-auto rounded-md border text-xs">
                  <table className="w-full">
                    <tbody>
                      {rows.slice(0, 50).map((r, i) => {
                        const normalizedType = r.type
                          .trim()
                          .normalize("NFD")
                          .replace(/[\u0300-\u036f]/g, "")
                          .toUpperCase();
                        const isSyntheticPreview =
                          normalizedType === "S" || normalizedType.startsWith("SINT");
                        return (
                          <tr
                            key={i}
                            data-synthetic-row={isSyntheticPreview ? "true" : undefined}
                            className={cn(
                              "border-b last:border-0",
                              isSyntheticPreview && SYNTHETIC_TABLE_ROW_CLASS,
                            )}
                          >
                            <td className="px-2 py-1 font-mono">{r.code}</td>
                            <td className="px-2 py-1">{r.description}</td>
                            <td className="px-2 py-1">{r.type}</td>
                            <td className="px-2 py-1">{r.nature}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
              {issues.length > 0 && (
                <div>
                  <Label className="mb-1.5 block">
                    Revisão — {issues.length} ponto(s) encontrado(s)
                  </Label>
                  <div className="max-h-64 space-y-2 overflow-auto">
                    {issues.map((issue) => (
                      <div key={issue.id} className="rounded-md border p-2 text-xs">
                        <p>{issue.message}</p>
                        {issue.options.length > 0 && (
                          <div className="mt-1.5 flex gap-1.5">
                            {issue.options.map((opt) => (
                              <button
                                key={opt}
                                className={`rounded border px-2 py-0.5 ${decisions[issue.id] === opt ? "bg-primary text-primary-foreground" : "hover:bg-accent"}`}
                                onClick={() => setDecisions({ ...decisions, [issue.id]: opt })}
                              >
                                {opt === "keep"
                                  ? "Manter como está"
                                  : opt === "suggest"
                                    ? `Usar ${issue.suggested}`
                                    : "Deixar de fora"}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {skippedSummary(resolved)}
              <Button
                disabled={
                  blockingLeft || busy || (!updateExisting && resolved.accounts.length === 0)
                }
                onClick={() => void confirm()}
              >
                {busy
                  ? "Importando…"
                  : blockingLeft
                    ? `Decida os ${resolved.pending.length} ponto(s) pendentes`
                    : `Importar ${resolved.accounts.length} contas`}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={pendingUpdateMatches !== null}
        title="Atualizar descrições de contas existentes"
        description={
          pendingUpdateMatches
            ? `Foram encontradas ${pendingUpdateMatches.length} contas já cadastradas com descrição diferente na planilha. Deseja atualizar a descrição dessas contas e importar as demais novas?`
            : ""
        }
        confirmLabel="Atualizar e importar"
        busy={busy}
        onCancel={() => setPendingUpdateMatches(null)}
        onConfirm={() => {
          if (pendingUpdateMatches) void executeImport(pendingUpdateMatches);
        }}
      />
    </>
  );
}

function skippedSummary(resolved: { skipped: { code: string; reason: string }[] }) {
  if (resolved.skipped.length === 0) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {resolved.skipped.length} linha(s) ficará(ão) de fora:{" "}
      {resolved.skipped
        .slice(0, 5)
        .map((s) => s.code)
        .join(", ")}
      {resolved.skipped.length > 5 && " e outras"}.
    </p>
  );
}
