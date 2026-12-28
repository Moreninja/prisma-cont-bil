import { useQuery } from "@tanstack/react-query";
import { listContacts, saveCategory, type ContactRecord } from "@/integrations/firebase/db";
import { readContactsFromMirror } from "@/integrations/firebase/mirror-reads";
import { useMemo, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { usePeriod } from "@/hooks/use-period";
import { keys, useAccounts, useBankAccounts, useCategories } from "@/hooks/use-cadastros";
import { useBankTransactionsScoped } from "@/hooks/use-extratos";
import {
  financeiroKeys,
  useClassificationRules,
  useFinancialTransactionsScoped,
  type ClassificationRule,
} from "@/hooks/use-financeiro";
import {
  applyRuleMatchesInBatch,
  deleteClassificationRule,
  listFinancialTransactionsScoped,
  saveClassificationRule,
  toggleClassificationRuleActive,
} from "@/integrations/firebase/accounting-db";
import {
  CATALOG_GC_TIME_MS,
  CATALOG_QUERY_STALE_TIME_MS,
  clearCatalogCache,
  readCatalogCache,
  writeCatalogCache,
} from "@/lib/catalog-cache";
import { removeRuleFromCache, upsertRuleInCache } from "@/lib/query-cache-patch";
import { findMatchingRule, matchesClassificationRule } from "@/lib/accounting";
import { formatMoney, friendlyError, normalizeText, parseMoneyInput } from "@/lib/format";
import { getBankLedgerDisplayName, getBankSelectorLabel } from "@/lib/bank-display";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { AccountCombobox } from "@/components/account-combobox";
import { CategoryPicker } from "@/components/category-picker";
import { toast } from "sonner";
import { History, MoreHorizontal, Pencil, Play, Plus, Search, Trash2, Wand2 } from "lucide-react";

const MATCH_TYPE_LABEL: Record<ClassificationRule["match_type"], string> = {
  contains: "Contém",
  starts_with: "Começa com",
  equals: "Igual a",
};

interface RuleFormState {
  id: string | null;
  name: string;
  priority: string;
  is_active: boolean;
  match_type: "contains" | "starts_with" | "equals";
  pattern: string;
  institution_name: string;
  bank_account_id: string;
  direction: "all" | "in" | "out";
  min_amount: string;
  max_amount: string;
  contact: string;
  set_category_id: string;
  set_reference: string;
  apply_now: boolean;
}

const emptyForm: RuleFormState = {
  id: null,
  name: "",
  priority: "100",
  is_active: true,
  match_type: "contains",
  pattern: "",
  institution_name: "",
  bank_account_id: "__all__",
  direction: "all",
  min_amount: "",
  max_amount: "",
  contact: "",
  set_category_id: "__none__",
  set_reference: "",
  apply_now: true,
};

export function ClassificationRulesPage() {
  const { user } = useAuth();
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const period = usePeriod(entity.id);

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">("all");
  const [form, setForm] = useState<RuleFormState | null>(null);
  const [historySearch, setHistorySearch] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ClassificationRule | null>(null);
  const [quickCatOpen, setQuickCatOpen] = useState(false);
  const [quickCatName, setQuickCatName] = useState("");
  const [quickCatAccountId, setQuickCatAccountId] = useState("");
  const [busy, setBusy] = useState(false);
  const [applying, setApplying] = useState(false);

  const uid = user?.uid ?? "";
  const cachedContacts = uid ? readCatalogCache<ContactRecord[]>(uid, entity.id, "contacts") : null;
  const { data: contacts = [] } = useQuery({
    queryKey: ["contacts", entity.id, user?.uid],
    enabled: Boolean(uid),
    staleTime: CATALOG_QUERY_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    ...(cachedContacts
      ? { initialData: cachedContacts.data, initialDataUpdatedAt: cachedContacts.updatedAt }
      : {}),
    queryFn: async () => {
      const mirrored = await readContactsFromMirror(uid, entity.id);
      if (mirrored !== null) {
        writeCatalogCache(uid, entity.id, "contacts", mirrored);
        return mirrored;
      }
      const data = await listContacts(entity.id, uid);
      writeCatalogCache(uid, entity.id, "contacts", data);
      return data;
    },
  });

  const {
    data: rules = [],
    isLoading,
    isError,
    error,
    refetch,
  } = useClassificationRules(entity.id);

  // Scope financial/bank transactions to the active period AND load lazily only when editing a rule
  const periodScope = useMemo(
    () => ({ startDate: period.start, endDate: period.end }),
    [period.start, period.end],
  );
  const { data: financialTxns = [] } = useFinancialTransactionsScoped(entity.id, periodScope, {
    enabled: Boolean(form),
  });
  const { data: bankTxns = [] } = useBankTransactionsScoped(entity.id, periodScope, {
    enabled: Boolean(form),
  });
  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);

  const bankById = useMemo(() => new Map(bankAccounts.map((b) => [b.id, b])), [bankAccounts]);
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const activeCategories = useMemo(() => categories.filter((c) => c.is_active), [categories]);
  const analyticActiveAccounts = useMemo(
    () =>
      accounts
        .filter((a) => a.account_type === "analytic" && a.is_active)
        .sort((a, b) => a.code.localeCompare(b.code, "pt-BR")),
    [accounts],
  );

  // Deduplicated unique bank histories from imported statements & financial transactions
  const bankHistoryOptions = useMemo(() => {
    const map = new Map<string, { text: string; count: number; sampleBank: string }>();
    const push = (raw: string | null | undefined, bankId: string) => {
      const text = (raw ?? "").trim();
      if (!text) return;
      const key = normalizeText(text);
      if (!key) return;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        const bank = bankById.get(bankId);
        map.set(key, {
          text,
          count: 1,
          sampleBank: bank ? getBankLedgerDisplayName(bank, accountById) : "",
        });
      }
    };
    for (const t of financialTxns) {
      push(t.description, t.bank_account_id);
    }
    for (const b of bankTxns) {
      if (b.processing_status === "ignored") continue;
      push(b.original_description, b.bank_account_id);
      if (
        b.original_history &&
        normalizeText(b.original_history) !== normalizeText(b.original_description)
      ) {
        push(b.original_history, b.bank_account_id);
      }
    }
    return [...map.values()].sort(
      (a, b) => b.count - a.count || a.text.localeCompare(b.text, "pt-BR"),
    );
  }, [financialTxns, bankTxns, bankById, accountById]);

  const filteredHistoryOptions = useMemo(() => {
    const q = normalizeText(historySearch);
    const list = q
      ? bankHistoryOptions.filter(
          (item) =>
            normalizeText(item.text).includes(q) || normalizeText(item.sampleBank).includes(q),
        )
      : bankHistoryOptions;
    return list.slice(0, 40);
  }, [bankHistoryOptions, historySearch]);

  // Live preview of how many pending financial transactions match the rule being edited
  const previewMatchCount = useMemo(() => {
    if (!form) return 0;
    const minParsed = form.min_amount.trim() ? parseMoneyInput(form.min_amount) : null;
    const maxParsed = form.max_amount.trim() ? parseMoneyInput(form.max_amount) : null;
    const bankId = form.bank_account_id === "__all__" ? null : form.bank_account_id;
    const direction = form.direction === "all" ? null : form.direction;
    const pattern = form.pattern.trim() || null;
    const institution = form.institution_name.trim() || null;
    if (!pattern && !bankId && !institution && !direction && !minParsed && !maxParsed) return 0;

    const probe = {
      id: "probe",
      name: form.name || "probe",
      priority: 1,
      is_active: true,
      match_type: form.match_type,
      pattern,
      institution_name: institution,
      bank_account_id: bankId,
      direction,
      min_amount: minParsed !== null ? Number(minParsed) : null,
      max_amount: maxParsed !== null ? Number(maxParsed) : null,
      set_contact_id: form.contact || null,
      set_category_id: form.set_category_id === "__none__" ? "probe_cat" : form.set_category_id,
      set_reference: form.set_reference.trim() || null,
    };

    let count = 0;
    for (const txn of financialTxns) {
      if (
        txn.accounting_status !== "pending" ||
        txn.is_transfer ||
        txn.has_splits ||
        txn.classification_status === "ignored"
      ) {
        continue;
      }
      const bank = bankById.get(txn.bank_account_id) ?? null;
      if (matchesClassificationRule(probe, txn, bank)) count++;
    }
    return count;
  }, [form, financialTxns, bankById]);

  const filteredRules = useMemo(() => {
    const q = normalizeText(search);
    return rules.filter((r) => {
      if (statusFilter === "active" && !r.is_active) return false;
      if (statusFilter === "inactive" && r.is_active) return false;
      if (!q) return true;
      const catName = r.set_category_id ? (categoryById.get(r.set_category_id)?.name ?? "") : "";
      const hay = normalizeText(
        `${r.name} ${r.pattern ?? ""} ${r.institution_name ?? ""} ${catName} ${r.set_reference ?? ""}`,
      );
      return hay.includes(q);
    });
  }, [rules, search, statusFilter, categoryById]);

  const activeRulesCount = useMemo(() => rules.filter((r) => r.is_active).length, [rules]);

  function openNew() {
    const nextPriority = rules.length > 0 ? Math.max(...rules.map((r) => r.priority)) + 10 : 10;
    setHistorySearch("");
    setForm({ ...emptyForm, priority: String(nextPriority) });
  }

  function openEdit(rule: ClassificationRule) {
    setHistorySearch("");
    setForm({
      id: rule.id,
      name: rule.name,
      priority: String(rule.priority),
      is_active: rule.is_active,
      match_type: rule.match_type,
      pattern: rule.pattern ?? "",
      institution_name: rule.institution_name ?? "",
      bank_account_id: rule.bank_account_id ?? "__all__",
      direction: rule.direction ?? "all",
      min_amount: rule.min_amount !== null ? String(rule.min_amount).replace(".", ",") : "",
      max_amount: rule.max_amount !== null ? String(rule.max_amount).replace(".", ",") : "",
      contact: rule.set_contact_id ?? "",
      set_category_id: rule.set_category_id ?? "__none__",
      set_reference: rule.set_reference ?? "",
      apply_now: false,
    });
  }

  function selectBankHistory(text: string) {
    if (!form) return;
    setForm({
      ...form,
      match_type: "contains",
      pattern: text,
      name: form.name.trim() ? form.name : text.slice(0, 60),
    });
  }

  async function handleSaveQuickCategory(e: FormEvent) {
    e.preventDefault();
    if (!user) return;
    const name = quickCatName.trim();
    if (!name || !quickCatAccountId) {
      toast.error("Informe o nome e a conta contábil analítica.");
      return;
    }
    setBusy(true);
    try {
      const createdId = await saveCategory(entity.id, user.uid, null, {
        name,
        ledger_account_id: quickCatAccountId,
        is_active: true,
      });
      clearCatalogCache(user.uid, entity.id, "categories");
      await queryClient.invalidateQueries({ queryKey: keys.categories(entity.id) });
      if (form) {
        setForm({ ...form, set_category_id: createdId });
      }
      setQuickCatOpen(false);
      setQuickCatName("");
      setQuickCatAccountId("");
      toast.success(`Categoria "${name}" criada.`);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao criar categoria."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!form || !user) return;

    const pattern = form.pattern.trim() || null;
    const name = form.name.trim() || (pattern ? `Contém "${pattern}"`.slice(0, 120) : "");
    if (!name) {
      toast.error("Informe um nome para a regra.");
      return;
    }

    const priorityNum = Number.parseInt(form.priority, 10);
    if (!Number.isFinite(priorityNum) || priorityNum < 1 || priorityNum > 10000) {
      toast.error("A prioridade deve ser um número entre 1 e 10.000.");
      return;
    }

    const minParsed = form.min_amount.trim() ? parseMoneyInput(form.min_amount) : null;
    if (form.min_amount.trim() && minParsed === null) {
      toast.error("Valor mínimo inválido. Use formato como 50,00.");
      return;
    }
    const maxParsed = form.max_amount.trim() ? parseMoneyInput(form.max_amount) : null;
    if (form.max_amount.trim() && maxParsed === null) {
      toast.error("Valor máximo inválido. Use formato como 500,00.");
      return;
    }

    const minNum = minParsed !== null ? Number(minParsed) : null;
    const maxNum = maxParsed !== null ? Number(maxParsed) : null;
    if (minNum !== null && minNum < 0) {
      toast.error("Valor mínimo não pode ser negativo.");
      return;
    }
    if (maxNum !== null && maxNum < 0) {
      toast.error("Valor máximo não pode ser negativo.");
      return;
    }
    if (minNum !== null && maxNum !== null && minNum > maxNum) {
      toast.error("O valor mínimo deve ser menor ou igual ao valor máximo.");
      return;
    }

    const bankId = form.bank_account_id === "__all__" ? null : form.bank_account_id;
    const direction = form.direction === "all" ? null : form.direction;
    const institution = form.institution_name.trim() || null;

    if (!pattern && !bankId && !institution && !direction && minNum === null && maxNum === null) {
      toast.error(
        "Defina pelo menos uma condição para a regra (histórico/texto, conta, direção ou valor).",
      );
      return;
    }

    const setCategoryId = form.set_category_id === "__none__" ? null : form.set_category_id;
    const setReference = form.set_reference.trim() || null;

    if (!setCategoryId && !setReference) {
      toast.error("Associe uma categoria financeira (ou referência) à regra.");
      return;
    }

    setBusy(true);
    try {
      const savedRule = await saveClassificationRule(entity.id, user.uid, form.id, {
        name,
        priority: priorityNum,
        is_active: form.is_active,
        match_type: form.match_type,
        pattern,
        institution_name: institution,
        bank_account_id: bankId,
        direction,
        min_amount: minNum,
        max_amount: maxNum,
        set_contact_id: form.contact || null,
        set_category_id: setCategoryId,
        set_reference: setReference,
      });
      upsertRuleInCache(queryClient, financeiroKeys.rules(entity.id), savedRule, {
        uid: user.uid,
        entityId: entity.id,
        kind: "rules",
      });

      let applied = 0;
      if (form.apply_now && form.is_active) {
        const probeRule = {
          id: savedRule.id,
          name,
          priority: priorityNum,
          is_active: true,
          match_type: form.match_type,
          pattern,
          institution_name: institution,
          bank_account_id: bankId,
          direction,
          min_amount: minNum,
          max_amount: maxNum,
          set_contact_id: form.contact || null,
          set_category_id: setCategoryId,
          set_reference: setReference,
        };
        const updates: Array<{
          txnId: string;
          contactId: string | null;
          categoryId: string | null;
          reference: string | null;
          classificationStatus: "pending" | "partial" | "classified" | "review" | "ignored";
        }> = [];
        for (const txn of financialTxns) {
          if (
            txn.accounting_status !== "pending" ||
            txn.is_transfer ||
            txn.has_splits ||
            txn.classification_status === "ignored"
          ) {
            continue;
          }
          const bank = bankById.get(txn.bank_account_id) ?? null;
          if (!matchesClassificationRule(probeRule, txn, bank)) continue;
          const nextCat = txn.category_id ?? setCategoryId;
          const nextContact = txn.contact_id || form.contact || null;
          const nextRef =
            txn.reference ??
            setReference?.replaceAll(
              "MM/AAAA",
              txn.competence_date.slice(5, 7) + "/" + txn.competence_date.slice(0, 4),
            ) ??
            null;
          if (
            nextCat === txn.category_id &&
            nextRef === txn.reference &&
            nextContact === txn.contact_id
          )
            continue;
          updates.push({
            txnId: txn.id,
            contactId: nextContact,
            categoryId: nextCat,
            reference: nextRef,
            classificationStatus: nextCat
              ? "classified"
              : nextRef
                ? "partial"
                : txn.classification_status,
          });
        }
        if (updates.length > 0) {
          applied = await applyRuleMatchesInBatch(entity.id, updates);
        }
      }

      if (applied > 0) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["financial-transactions", entity.id] }),
          queryClient.invalidateQueries({ queryKey: ["financial-transactions-scoped", entity.id] }),
        ]);
      }
      toast.success(
        applied > 0
          ? `Regra salva e aplicada em ${applied} movimentação(ões).`
          : form.id
            ? "Regra atualizada."
            : "Regra criada.",
      );
      setForm(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao salvar regra."));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleActive(rule: ClassificationRule) {
    if (!user) return;
    setBusy(true);
    try {
      await toggleClassificationRuleActive(entity.id, rule.id, !rule.is_active);
      upsertRuleInCache(
        queryClient,
        financeiroKeys.rules(entity.id),
        {
          ...rule,
          is_active: !rule.is_active,
          updated_at: new Date().toISOString(),
        },
        { uid: user.uid, entityId: entity.id, kind: "rules" },
      );
      toast.success(rule.is_active ? "Regra inativada." : "Regra ativada.");
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao alterar status da regra."));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!deleteTarget || !user) return;
    setBusy(true);
    try {
      await deleteClassificationRule(entity.id, deleteTarget.id);
      removeRuleFromCache(queryClient, financeiroKeys.rules(entity.id), deleteTarget.id, {
        uid: user.uid,
        entityId: entity.id,
        kind: "rules",
      });
      toast.success("Regra excluída.");
      setDeleteTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao excluir regra."));
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyRules() {
    if (!user) return;
    if (activeRulesCount === 0) {
      toast.info("Nenhuma regra ativa cadastrada.");
      return;
    }
    setApplying(true);
    try {
      const pendingTxns = await listFinancialTransactionsScoped(entity.id, user.uid, {
        startDate: period.start,
        endDate: period.end,
        accountingStatus: "pending",
      });
      const updates: Array<{
        txnId: string;
        contactId: string | null;
        categoryId: string | null;
        reference: string | null;
        classificationStatus: "pending" | "partial" | "classified" | "review" | "ignored";
      }> = [];

      for (const txn of pendingTxns) {
        if (
          txn.accounting_status !== "pending" ||
          txn.is_transfer ||
          txn.has_splits ||
          txn.classification_status === "ignored"
        ) {
          continue;
        }
        const bank = bankById.get(txn.bank_account_id) ?? null;
        const matched = findMatchingRule(rules, txn, bank);
        if (!matched) continue;

        const nextCategoryId = txn.category_id ?? matched.set_category_id;
        const nextContact = txn.contact_id ?? matched.set_contact_id;
        const nextRef =
          txn.reference ??
          matched.set_reference?.replaceAll(
            "MM/AAAA",
            txn.competence_date.slice(5, 7) + "/" + txn.competence_date.slice(0, 4),
          ) ??
          null;

        if (
          nextCategoryId === txn.category_id &&
          nextRef === txn.reference &&
          nextContact === txn.contact_id
        )
          continue;

        const nextStatus = nextCategoryId
          ? "classified"
          : nextRef
            ? "partial"
            : txn.classification_status;

        updates.push({
          txnId: txn.id,
          contactId: nextContact,
          categoryId: nextCategoryId,
          reference: nextRef,
          classificationStatus: nextStatus,
        });
      }

      if (updates.length === 0) {
        toast.info("Nenhuma movimentação pendente no período correspondeu às regras ativas.");
        return;
      }

      const count = await applyRuleMatchesInBatch(entity.id, updates);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["financial-transactions", entity.id] }),
        queryClient.invalidateQueries({ queryKey: ["financial-transactions-scoped", entity.id] }),
      ]);
      toast.success(`${count} movimentação(ões) atualizada(s) pelas regras.`);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao aplicar regras."));
    } finally {
      setApplying(false);
    }
  }

  function renderConditionSummary(rule: ClassificationRule) {
    const parts: string[] = [];
    if (rule.pattern) {
      parts.push(`${MATCH_TYPE_LABEL[rule.match_type]} "${rule.pattern}"`);
    }
    if (rule.bank_account_id) {
      const bank = bankById.get(rule.bank_account_id);
      parts.push(
        `Conta: ${bank ? getBankLedgerDisplayName(bank, accountById) : rule.bank_account_id}`,
      );
    }
    if (rule.institution_name) {
      parts.push(`Instituição: ${rule.institution_name}`);
    }
    if (rule.direction) {
      parts.push(rule.direction === "in" ? "Entradas" : "Saídas");
    }
    if (rule.min_amount !== null || rule.max_amount !== null) {
      const minTxt = rule.min_amount !== null ? formatMoney(rule.min_amount) : "0,00";
      const maxTxt = rule.max_amount !== null ? formatMoney(rule.max_amount) : "∞";
      parts.push(`Valor: ${minTxt} a ${maxTxt}`);
    }
    return parts.join(" · ");
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
            Regras de Classificação
          </h1>
          <p className="text-sm text-muted-foreground">
            Selecione um histórico do banco, defina o termo que deve conter e associe
            automaticamente a uma categoria.
          </p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={applying || activeRulesCount === 0}
              onClick={handleApplyRules}
            >
              <Play className="mr-1.5 size-4" />
              {applying ? "Aplicando..." : "Aplicar nos pendentes"}
            </Button>
            <Button size="sm" onClick={openNew}>
              <Plus className="mr-1.5 size-4" />
              Nova regra
            </Button>
          </div>
        )}
      </div>

      <Card>
        <CardContent className="pt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar regra por nome, histórico ou categoria..."
                className="pl-8"
              />
            </div>
            <Select
              value={statusFilter}
              onValueChange={(v) => setStatusFilter(v as "all" | "active" | "inactive")}
            >
              <SelectTrigger className="w-[160px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas ({rules.length})</SelectItem>
                <SelectItem value="active">Ativas ({activeRulesCount})</SelectItem>
                <SelectItem value="inactive">
                  Inativas ({rules.length - activeRulesCount})
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {isLoading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Carregando regras...</p>
          ) : isError ? (
            <QueryErrorState
              error={error}
              title="Não foi possível carregar as regras de classificação"
              onRetry={() => void refetch()}
            />
          ) : filteredRules.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <Wand2 className="size-8 text-muted-foreground/60" />
              <p className="text-sm font-medium">Nenhuma regra encontrada</p>
              <p className="max-w-md text-xs text-muted-foreground">
                Clique em &ldquo;Nova regra&rdquo; para escolher um histórico do extrato bancário e
                associar automaticamente a uma categoria.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-20">Prior.</TableHead>
                    <TableHead>Regra</TableHead>
                    <TableHead>Condições</TableHead>
                    <TableHead>Categoria aplicada</TableHead>
                    <TableHead className="w-24">Status</TableHead>
                    {canEdit && <TableHead className="w-12" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredRules.map((rule) => {
                    const cat = rule.set_category_id
                      ? categoryById.get(rule.set_category_id)
                      : null;
                    const acc = cat ? accountById.get(cat.ledger_account_id) : null;
                    return (
                      <TableRow
                        key={rule.id}
                        className={!rule.is_active ? "opacity-60" : undefined}
                      >
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          #{rule.priority}
                        </TableCell>
                        <TableCell className="font-medium">{rule.name}</TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[320px]">
                          {renderConditionSummary(rule)}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1">
                            {cat && (
                              <Badge variant="secondary">
                                {cat.name}
                                {acc ? ` (${acc.code})` : ""}
                              </Badge>
                            )}
                            {rule.set_reference && (
                              <span className="text-xs text-muted-foreground">
                                Ref: {rule.set_reference}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={rule.is_active ? "default" : "secondary"}>
                            {rule.is_active ? "Ativa" : "Inativa"}
                          </Badge>
                        </TableCell>
                        {canEdit && (
                          <TableCell>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" className="size-8">
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onClick={() => openEdit(rule)}>
                                  <Pencil className="mr-2 size-4" />
                                  Editar
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={busy}
                                  onClick={() => handleToggleActive(rule)}
                                >
                                  {rule.is_active ? "Inativar" : "Ativar"}
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  className="text-destructive focus:text-destructive"
                                  onClick={() => setDeleteTarget(rule)}
                                >
                                  <Trash2 className="mr-2 size-4" />
                                  Excluir
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={form !== null} onOpenChange={(open) => !open && setForm(null)}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{form?.id ? "Editar regra" : "Nova regra de classificação"}</DialogTitle>
          </DialogHeader>
          {form && (
            <form onSubmit={handleSave} className="space-y-4">
              {bankHistoryOptions.length > 0 && (
                <div className="rounded-md border bg-muted/20 p-3 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <History className="size-3.5" />
                    Selecionar histórico do banco (opcional)
                  </div>
                  <Input
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="Filtrar históricos importados do banco..."
                    className="h-8 text-xs"
                  />
                  <div className="max-h-36 overflow-y-auto rounded border bg-background divide-y">
                    {filteredHistoryOptions.length === 0 ? (
                      <p className="p-2.5 text-xs text-muted-foreground">
                        Nenhum histórico encontrado para este filtro.
                      </p>
                    ) : (
                      filteredHistoryOptions.map((item) => (
                        <button
                          key={item.text}
                          type="button"
                          onClick={() => selectBankHistory(item.text)}
                          className="w-full px-2.5 py-1.5 text-left text-xs hover:bg-accent flex items-center justify-between gap-2"
                        >
                          <span className="truncate font-medium">{item.text}</span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {item.sampleBank ? `${item.sampleBank} · ` : ""}
                            {item.count}x
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Clique em um histórico acima para preencher a regra de &ldquo;Contém&rdquo; e
                    depois ajuste para manter apenas o nome que deseja buscar.
                  </p>
                </div>
              )}

              <div className="rounded-md border p-3 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Condições de busca
                </p>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label>Correspondência</Label>
                    <Select
                      value={form.match_type}
                      onValueChange={(v) =>
                        setForm({
                          ...form,
                          match_type: v as "contains" | "starts_with" | "equals",
                        })
                      }
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="contains">Contém</SelectItem>
                        <SelectItem value="starts_with">Começa com</SelectItem>
                        <SelectItem value="equals">Igual a</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="sm:col-span-2 space-y-1.5">
                    <Label htmlFor="rule-pattern">Nome / texto no histórico do banco *</Label>
                    <Input
                      id="rule-pattern"
                      value={form.pattern}
                      onChange={(e) => setForm({ ...form, pattern: e.target.value })}
                      placeholder="Ex.: UBER, MERCADO LIVRE, PIX RECEBIDO"
                    />
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>Conta bancária (opcional)</Label>
                    <Select
                      value={form.bank_account_id}
                      onValueChange={(v) => setForm({ ...form, bank_account_id: v })}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__all__">Qualquer conta</SelectItem>
                        {bankAccounts.map((b) => (
                          <SelectItem key={b.id} value={b.id}>
                            {getBankSelectorLabel(b, accountById)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>Direção (opcional)</Label>
                    <Select
                      value={form.direction}
                      onValueChange={(v) =>
                        setForm({ ...form, direction: v as "all" | "in" | "out" })
                      }
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">Qualquer</SelectItem>
                        <SelectItem value="in">Somente entradas</SelectItem>
                        <SelectItem value="out">Somente saídas</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="rule-inst">Instituição (opcional)</Label>
                    <Input
                      id="rule-inst"
                      value={form.institution_name}
                      onChange={(e) => setForm({ ...form, institution_name: e.target.value })}
                      placeholder="Ex.: Banco Inter"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="rule-min">Valor mínimo</Label>
                    <Input
                      id="rule-min"
                      value={form.min_amount}
                      onChange={(e) => setForm({ ...form, min_amount: e.target.value })}
                      placeholder="0,00"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="rule-max">Valor máximo</Label>
                    <Input
                      id="rule-max"
                      value={form.max_amount}
                      onChange={(e) => setForm({ ...form, max_amount: e.target.value })}
                      placeholder="Opcional"
                    />
                  </div>
                </div>
              </div>

              <div className="rounded-md border p-3 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Categoria a associar
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label>Categoria financeira *</Label>
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto p-0 text-xs"
                        onClick={() => setQuickCatOpen(true)}
                      >
                        + Nova categoria
                      </Button>
                    </div>
                    <CategoryPicker
                      categories={activeCategories}
                      accounts={accounts}
                      value={form.set_category_id}
                      onValueChange={(v) => setForm({ ...form, set_category_id: v })}
                      clearOption={{ value: "__none__", label: "— Selecione —" }}
                      placeholder="Selecione a categoria..."
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Contato padrão</Label>
                    <select
                      className="w-full rounded border p-2 text-sm"
                      value={form.contact}
                      onChange={(e) => setForm({ ...form, contact: e.target.value })}
                    >
                      <option value="">Sem contato</option>
                      {contacts.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.legal_name}
                        </option>
                      ))}
                    </select>
                    <Label htmlFor="rule-ref">Referência padrão (opcional)</Label>
                    <Input
                      id="rule-ref"
                      value={form.set_reference}
                      onChange={(e) => setForm({ ...form, set_reference: e.target.value })}
                      placeholder="Ex.: Energia MM/AAAA"
                    />
                  </div>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="rule-name">Nome da regra</Label>
                  <Input
                    id="rule-name"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Ex.: Tarifas bancárias Inter"
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="rule-priority">Prioridade</Label>
                  <Input
                    id="rule-priority"
                    type="number"
                    min={1}
                    max={10000}
                    value={form.priority}
                    onChange={(e) => setForm({ ...form, priority: e.target.value })}
                  />
                </div>
              </div>

              <div className="rounded-md border p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Checkbox
                    checked={form.apply_now}
                    onCheckedChange={(v) => setForm({ ...form, apply_now: Boolean(v) })}
                  />
                  <span>Aplicar agora nas movimentações pendentes correspondentes</span>
                </label>
                <Badge variant="secondary">{previewMatchCount} correspondente(s)</Badge>
              </div>

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Switch
                    id="rule-active"
                    checked={form.is_active}
                    onCheckedChange={(v) => setForm({ ...form, is_active: v })}
                  />
                  <Label htmlFor="rule-active">Regra ativa</Label>
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" onClick={() => setForm(null)}>
                    Cancelar
                  </Button>
                  <Button type="submit" disabled={busy}>
                    {busy ? "Salvando..." : "Salvar regra"}
                  </Button>
                </div>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Criar categoria rápida vinculada a conta contábil */}
      <Dialog open={quickCatOpen} onOpenChange={setQuickCatOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Nova categoria financeira</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveQuickCategory} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="rcat-name">Nome da categoria *</Label>
              <Input
                id="rcat-name"
                value={quickCatName}
                onChange={(e) => setQuickCatName(e.target.value)}
                placeholder="Ex.: Tarifas Bancárias"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>Conta contábil associada (analítica) *</Label>
              <AccountCombobox
                accounts={analyticActiveAccounts}
                value={quickCatAccountId}
                onValueChange={(id) => {
                  setQuickCatAccountId(id);
                  if (!quickCatName.trim() && id) {
                    const acc = accountById.get(id);
                    if (acc) setQuickCatName(acc.description);
                  }
                }}
                placeholder="Selecione uma conta analítica..."
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setQuickCatOpen(false)}>
                Cancelar
              </Button>
              <Button type="submit" disabled={busy || analyticActiveAccounts.length === 0}>
                {busy ? "Salvando..." : "Criar categoria"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir regra de classificação?</AlertDialogTitle>
            <AlertDialogDescription>
              A regra &ldquo;{deleteTarget?.name}&rdquo; será removida. Movimentações já
              classificadas não serão alteradas.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete} disabled={busy}>
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
