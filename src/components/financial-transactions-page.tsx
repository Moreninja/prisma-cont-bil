import { useMemo, useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useEntity } from "@/hooks/use-entity";
import { keys, useAccounts, useBankAccounts, useCategories } from "@/hooks/use-cadastros";
import { useBankTransactions } from "@/hooks/use-extratos";
import {
  financeiroKeys,
  useClassificationRules,
  useFinancialSplits,
  useFinancialTransactions,
  type FinancialTransaction,
} from "@/hooks/use-financeiro";
import { saveCategory } from "@/integrations/firebase/db";
import {
  applyRuleMatchesInBatch,
  confirmTransferPairToLedger,
  createManualFinancialTransaction,
  deleteFinancialTransaction,
  postFinancialTransactionToLedger,
  saveClassificationRule,
  saveFinancialSplits,
  syncBankTransactionsToFinancial,
  updateFinancialClassification,
} from "@/integrations/firebase/accounting-db";
import {
  detectTransferPairs,
  findMatchingRule,
  matchesClassificationRule,
  validateSplits,
  type FinancialSplitLike,
} from "@/lib/accounting";
import {
  formatDate,
  formatMoney,
  friendlyError,
  normalizeText,
  parseMoneyInput,
} from "@/lib/format";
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
import { Textarea } from "@/components/ui/textarea";
import { Progress } from "@/components/ui/progress";
import { AccountCombobox } from "@/components/account-combobox";
import { toast } from "sonner";
import {
  ArrowLeftRight,
  ArrowRight,
  BookCheck,
  BookOpen,
  CheckCircle2,
  Download,
  EyeOff,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Split,
  Tags,
  Trash2,
  Wand2,
} from "lucide-react";

const PAGE_SIZE = 100;
const CREATE_CATEGORY_SENTINEL = "__create_category__";

const CLASS_STATUS_META: Record<
  FinancialTransaction["classification_status"],
  { label: string; variant: "default" | "secondary" | "outline" | "destructive" }
> = {
  pending: { label: "Pendente", variant: "outline" },
  partial: { label: "Parcial", variant: "secondary" },
  classified: { label: "Classificada", variant: "default" },
  review: { label: "Revisar", variant: "destructive" },
  ignored: { label: "Ignorada", variant: "secondary" },
};

interface InlineReferenceInputProps {
  value: string;
  disabled: boolean;
  onCommit: (next: string) => void;
}

function InlineReferenceInput({ value, disabled, onCommit }: InlineReferenceInputProps) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);

  const displayed = focused ? draft : value;

  return (
    <Input
      value={displayed}
      disabled={disabled}
      placeholder="Referência..."
      className="h-8 text-xs min-w-[130px]"
      onFocus={() => {
        setDraft(value);
        setFocused(true);
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        const trimmed = draft.trim();
        if (trimmed !== value.trim()) {
          onCommit(trimmed);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          setDraft(value);
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

interface ManualTxnForm {
  bank_account_id: string;
  txn_date: string;
  competence_date: string;
  direction: "in" | "out";
  amount: string;
  description: string;
  category_id: string;
  reference: string;
  notes: string;
}

interface SplitDraftRow {
  key: string;
  category_id: string;
  reference: string;
  amount: string;
}

interface QuickCategoryDialogState {
  name: string;
  ledger_account_id: string;
  assignToTxn: FinancialTransaction | null;
  assignToQuickRule: boolean;
}

interface QuickRuleDialogState {
  sourceTxn: FinancialTransaction;
  name: string;
  pattern: string;
  category_id: string;
  applyNow: boolean;
}

interface PostingProgressState {
  mode: "single" | "batch";
  total: number;
  completed: number;
  currentLabel: string;
  currentTxnId: string | null;
}

function todayYmd(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function FinancialTransactionsPage() {
  const { user } = useAuth();
  const { entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const { data: txns = [], isLoading } = useFinancialTransactions(entity.id);
  const { data: splits = [] } = useFinancialSplits(entity.id);
  const { data: rules = [] } = useClassificationRules(entity.id);
  const { data: bankTxns = [] } = useBankTransactions(entity.id);
  const { data: bankAccounts = [] } = useBankAccounts(entity.id);
  const { data: categories = [] } = useCategories(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);

  // Filters
  const [search, setSearch] = useState("");
  const [bankFilter, setBankFilter] = useState("all");
  const [classFilter, setClassFilter] = useState("all");
  const [accFilter, setAccFilter] = useState("all");
  const [dirFilter, setDirFilter] = useState<"all" | "in" | "out">("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [page, setPage] = useState(0);

  // Dialogs & busy flags
  const [busy, setBusy] = useState(false);
  const [postingProgress, setPostingProgress] = useState<PostingProgressState | null>(null);
  const [lastPostedCount, setLastPostedCount] = useState<number | null>(null);
  const [manualForm, setManualForm] = useState<ManualTxnForm | null>(null);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [splitTarget, setSplitTarget] = useState<FinancialTransaction | null>(null);
  const [splitRows, setSplitRows] = useState<SplitDraftRow[]>([]);
  const [ignoreTarget, setIgnoreTarget] = useState<FinancialTransaction | null>(null);
  const [ignoreReason, setIgnoreReason] = useState("");
  const [editMetaTarget, setEditMetaTarget] = useState<FinancialTransaction | null>(null);
  const [metaCompetence, setMetaCompetence] = useState("");
  const [metaDescription, setMetaDescription] = useState("");
  const [metaNotes, setMetaNotes] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<FinancialTransaction | null>(null);
  const [quickCat, setQuickCat] = useState<QuickCategoryDialogState | null>(null);
  const [quickRule, setQuickRule] = useState<QuickRuleDialogState | null>(null);

  const bankById = useMemo(() => new Map(bankAccounts.map((b) => [b.id, b])), [bankAccounts]);
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const activeCategories = useMemo(() => categories.filter((c) => c.is_active), [categories]);
  const activeBanks = useMemo(() => bankAccounts.filter((b) => b.is_active), [bankAccounts]);
  const analyticActiveAccounts = useMemo(
    () =>
      accounts
        .filter((a) => a.account_type === "analytic" && a.is_active)
        .sort((a, b) => a.code.localeCompare(b.code, "pt-BR")),
    [accounts],
  );

  // Analytic revenue/expense accounts that do not yet have a category linked
  const uncategorizedResultAccounts = useMemo(() => {
    const usedLedgerIds = new Set(categories.map((c) => c.ledger_account_id));
    return analyticActiveAccounts.filter(
      (a) => (a.nature === 4 || a.nature === 5) && !usedLedgerIds.has(a.id),
    );
  }, [analyticActiveAccounts, categories]);

  const splitsByTxnId = useMemo(() => {
    const map = new Map<string, typeof splits>();
    for (const s of splits) {
      const list = map.get(s.financial_transaction_id) ?? [];
      list.push(s);
      map.set(s.financial_transaction_id, list);
    }
    return map;
  }, [splits]);

  const unlinkedBankCount = useMemo(() => {
    const linkedIds = new Set(
      txns.map((t) => t.bank_transaction_id).filter((id): id is string => Boolean(id)),
    );
    return bankTxns.filter((b) => b.processing_status !== "ignored" && !linkedIds.has(b.id)).length;
  }, [bankTxns, txns]);

  const transferPairs = useMemo(() => detectTransferPairs(txns), [txns]);

  const readyToPost = useMemo(
    () =>
      txns.filter(
        (t) =>
          t.classification_status === "classified" &&
          t.accounting_status === "pending" &&
          !t.is_transfer,
      ),
    [txns],
  );

  const filtered = useMemo(() => {
    const q = normalizeText(search);
    return txns.filter((t) => {
      if (bankFilter !== "all" && t.bank_account_id !== bankFilter) return false;
      if (classFilter !== "all" && t.classification_status !== classFilter) return false;
      if (accFilter !== "all" && t.accounting_status !== accFilter) return false;
      if (dirFilter === "in" && t.amount < 0) return false;
      if (dirFilter === "out" && t.amount >= 0) return false;
      if (fromDate && t.txn_date < fromDate) return false;
      if (toDate && t.txn_date > toDate) return false;
      if (!q) return true;
      const bank = bankById.get(t.bank_account_id);
      const cat = t.category_id ? categoryById.get(t.category_id) : null;
      const hay = normalizeText(
        `${t.description} ${t.reference ?? ""} ${t.notes ?? ""} ${bank?.name ?? ""} ${bank?.institution_name ?? ""} ${cat?.name ?? ""}`,
      );
      return hay.includes(q);
    });
  }, [
    txns,
    search,
    bankFilter,
    classFilter,
    accFilter,
    dirFilter,
    fromDate,
    toDate,
    bankById,
    categoryById,
  ]);

  const summary = useMemo(() => {
    let pendingCount = 0;
    let postedCount = 0;
    let net = 0;
    for (const t of filtered) {
      if (
        t.classification_status === "pending" ||
        t.classification_status === "partial" ||
        t.classification_status === "review"
      ) {
        pendingCount++;
      }
      if (t.accounting_status === "posted") postedCount++;
      if (t.classification_status !== "ignored" && !t.is_transfer) {
        net += t.amount;
      }
    }
    return { pendingCount, postedCount, net };
  }, [filtered]);

  const quickRuleMatchCount = useMemo(() => {
    if (!quickRule || !quickRule.pattern.trim()) return 0;
    const probeRule = {
      id: "probe",
      name: "probe",
      priority: 1,
      is_active: true,
      match_type: "contains" as const,
      pattern: quickRule.pattern.trim(),
      institution_name: null,
      bank_account_id: null,
      direction: null,
      min_amount: null,
      max_amount: null,
      set_contact_id: null,
      set_category_id: quickRule.category_id || "cat_probe",
      set_reference: null,
    };
    let count = 0;
    for (const t of txns) {
      if (
        t.accounting_status !== "pending" ||
        t.is_transfer ||
        t.has_splits ||
        t.classification_status === "ignored"
      ) {
        continue;
      }
      const bank = bankById.get(t.bank_account_id) ?? null;
      if (matchesClassificationRule(probeRule, t, bank)) count++;
    }
    return count;
  }, [quickRule, txns, bankById]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) }),
      queryClient.invalidateQueries({ queryKey: financeiroKeys.splits(entity.id) }),
      queryClient.invalidateQueries({ queryKey: financeiroKeys.journalEntries(entity.id) }),
      queryClient.invalidateQueries({ queryKey: financeiroKeys.journalLines(entity.id) }),
    ]);
  }

  async function handleSyncFromBank() {
    if (!user) return;
    setBusy(true);
    try {
      const added = await syncBankTransactionsToFinancial(entity.id, user.uid, bankTxns, txns);
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      toast.success(`${added} movimento(s) trazido(s) dos extratos.`);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao sincronizar extratos."));
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyRules() {
    const activeRules = rules.filter((r) => r.is_active);
    if (activeRules.length === 0) {
      toast.info("Cadastre e ative regras em Regras de Classificação primeiro.");
      return;
    }
    setBusy(true);
    try {
      const updates: Array<{
        txnId: string;
        contactId: string | null;
        categoryId: string | null;
        reference: string | null;
        classificationStatus: FinancialTransaction["classification_status"];
      }> = [];

      for (const txn of txns) {
        if (
          txn.accounting_status !== "pending" ||
          txn.is_transfer ||
          txn.has_splits ||
          txn.classification_status === "ignored"
        ) {
          continue;
        }
        const bank = bankById.get(txn.bank_account_id) ?? null;
        const matched = findMatchingRule(activeRules, txn, bank);
        if (!matched) continue;

        const nextCat = txn.category_id ?? matched.set_category_id;
        const nextRef = txn.reference ?? matched.set_reference;
        if (nextCat === txn.category_id && nextRef === txn.reference) {
          continue;
        }
        updates.push({
          txnId: txn.id,
          contactId: null,
          categoryId: nextCat,
          reference: nextRef,
          classificationStatus: nextCat
            ? "classified"
            : nextRef
              ? "partial"
              : txn.classification_status,
        });
      }

      if (updates.length === 0) {
        toast.info("Nenhuma movimentação pendente correspondeu às regras ativas.");
        return;
      }

      const count = await applyRuleMatchesInBatch(entity.id, updates);
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      toast.success(`${count} movimentação(ões) classificada(s) automaticamente.`);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao aplicar regras."));
    } finally {
      setBusy(false);
    }
  }

  async function handleInlineCategoryChange(txn: FinancialTransaction, value: string) {
    if (value === CREATE_CATEGORY_SENTINEL) {
      setQuickCat({
        name: "",
        ledger_account_id: "",
        assignToTxn: txn,
        assignToQuickRule: false,
      });
      return;
    }

    const nextCategoryId = value === "__none__" ? null : value;
    const nextStatus: FinancialTransaction["classification_status"] = nextCategoryId
      ? "classified"
      : txn.reference
        ? "partial"
        : "pending";

    try {
      await updateFinancialClassification(entity.id, txn.id, {
        categoryId: nextCategoryId,
        classificationStatus: nextStatus,
      });
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao atualizar categoria."));
    }
  }

  async function handleSaveQuickCategory(e: FormEvent) {
    e.preventDefault();
    if (!quickCat || !user) return;
    const name = quickCat.name.trim();
    if (!name) {
      toast.error("Informe o nome da categoria.");
      return;
    }
    if (!quickCat.ledger_account_id) {
      toast.error("Selecione a conta contábil analítica associada.");
      return;
    }

    setBusy(true);
    try {
      const createdId = await saveCategory(entity.id, user.uid, null, {
        name,
        ledger_account_id: quickCat.ledger_account_id,
        is_active: true,
      });
      await queryClient.invalidateQueries({ queryKey: keys.categories(entity.id) });

      if (quickCat.assignToTxn) {
        await updateFinancialClassification(entity.id, quickCat.assignToTxn.id, {
          categoryId: createdId,
          classificationStatus: "classified",
        });
        await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      }
      if (quickCat.assignToQuickRule && quickRule) {
        setQuickRule({ ...quickRule, category_id: createdId });
      }

      toast.success(`Categoria "${name}" criada e associada à conta contábil.`);
      setQuickCat(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao criar categoria."));
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateDefaultCategoriesFromChart() {
    if (!user || uncategorizedResultAccounts.length === 0) return;
    setBusy(true);
    try {
      let created = 0;
      for (const acc of uncategorizedResultAccounts) {
        await saveCategory(entity.id, user.uid, null, {
          name: acc.description,
          ledger_account_id: acc.id,
          is_active: true,
        });
        created++;
      }
      await queryClient.invalidateQueries({ queryKey: keys.categories(entity.id) });
      toast.success(`${created} categoria(s) padrão gerada(s) a partir do Plano de Contas.`);
      setQuickCat(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao gerar categorias padrão."));
    } finally {
      setBusy(false);
    }
  }

  function openQuickRuleModal(txn: FinancialTransaction) {
    setQuickRule({
      sourceTxn: txn,
      name: txn.description.slice(0, 60),
      pattern: txn.description,
      category_id: txn.category_id ?? "",
      applyNow: true,
    });
  }

  async function handleSaveQuickRule(e: FormEvent) {
    e.preventDefault();
    if (!quickRule || !user) return;
    const pattern = quickRule.pattern.trim();
    if (!pattern) {
      toast.error("Informe o texto que o histórico do banco deve conter.");
      return;
    }
    if (!quickRule.category_id) {
      toast.error("Selecione a categoria que será associada.");
      return;
    }

    const ruleName = quickRule.name.trim() || `Contém "${pattern}"`.slice(0, 120);
    const nextPriority = rules.length > 0 ? Math.max(...rules.map((r) => r.priority)) + 10 : 10;

    setBusy(true);
    try {
      await saveClassificationRule(entity.id, user.uid, null, {
        name: ruleName,
        priority: nextPriority,
        is_active: true,
        match_type: "contains",
        pattern,
        institution_name: null,
        bank_account_id: null,
        direction: null,
        min_amount: null,
        max_amount: null,
        set_contact_id: null,
        set_category_id: quickRule.category_id,
        set_reference: null,
      });

      let appliedCount = 0;
      if (quickRule.applyNow) {
        const probeRule = {
          id: "new",
          name: ruleName,
          priority: nextPriority,
          is_active: true,
          match_type: "contains" as const,
          pattern,
          institution_name: null,
          bank_account_id: null,
          direction: null,
          min_amount: null,
          max_amount: null,
          set_contact_id: null,
          set_category_id: quickRule.category_id,
          set_reference: null,
        };
        const updates: Array<{
          txnId: string;
          contactId: string | null;
          categoryId: string | null;
          reference: string | null;
          classificationStatus: FinancialTransaction["classification_status"];
        }> = [];
        for (const t of txns) {
          if (
            t.accounting_status !== "pending" ||
            t.is_transfer ||
            t.has_splits ||
            t.classification_status === "ignored"
          ) {
            continue;
          }
          const bank = bankById.get(t.bank_account_id) ?? null;
          if (!matchesClassificationRule(probeRule, t, bank)) continue;
          if (t.category_id === quickRule.category_id && t.classification_status === "classified") {
            continue;
          }
          updates.push({
            txnId: t.id,
            contactId: null,
            categoryId: quickRule.category_id,
            reference: t.reference,
            classificationStatus: "classified",
          });
        }
        if (updates.length > 0) {
          appliedCount = await applyRuleMatchesInBatch(entity.id, updates);
        }
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: financeiroKeys.rules(entity.id) }),
        queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) }),
      ]);
      toast.success(
        appliedCount > 0
          ? `Regra criada e aplicada em ${appliedCount} movimentação(ões).`
          : "Regra de classificação criada.",
      );
      setQuickRule(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao criar regra."));
    } finally {
      setBusy(false);
    }
  }

  async function handleInlineReferenceCommit(txn: FinancialTransaction, nextRef: string) {
    const normalized = nextRef || null;
    const nextStatus: FinancialTransaction["classification_status"] =
      txn.has_splits || txn.category_id ? "classified" : normalized ? "partial" : "pending";

    try {
      await updateFinancialClassification(entity.id, txn.id, {
        reference: normalized,
        classificationStatus: nextStatus,
      });
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao atualizar referência."));
    }
  }

  async function handlePostSingle(txn: FinancialTransaction) {
    if (!user) return;
    const bank = bankById.get(txn.bank_account_id);
    if (!bank) {
      toast.error("Conta bancária vinculada não encontrada.");
      return;
    }
    setBusy(true);
    setLastPostedCount(null);
    setPostingProgress({
      mode: "single",
      total: 1,
      completed: 0,
      currentLabel: txn.description,
      currentTxnId: txn.id,
    });
    try {
      await postFinancialTransactionToLedger(entity.id, user.uid, {
        txn,
        bankAccount: bank,
        categoriesById: categoryById,
        accountsById: accountById,
        splits,
      });
      setPostingProgress({
        mode: "single",
        total: 1,
        completed: 1,
        currentLabel: "Atualizando lançamentos contábeis...",
        currentTxnId: null,
      });
      await refreshAll();
      setLastPostedCount(1);
      toast.success("Lançamento contábil gerado.", {
        action: {
          label: "Ver lançamentos",
          onClick: () => navigate({ to: "/lancamentos" }),
        },
      });
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao contabilizar movimentação."));
    } finally {
      setPostingProgress(null);
      setBusy(false);
    }
  }

  async function handlePostAllReady() {
    if (!user || readyToPost.length === 0) return;
    const batch = [...readyToPost];
    setBusy(true);
    setLastPostedCount(null);
    setPostingProgress({
      mode: "batch",
      total: batch.length,
      completed: 0,
      currentLabel: batch[0]?.description ?? "",
      currentTxnId: batch[0]?.id ?? null,
    });
    let posted = 0;
    let processed = 0;
    let firstError: string | null = null;
    try {
      for (const txn of batch) {
        setPostingProgress({
          mode: "batch",
          total: batch.length,
          completed: processed,
          currentLabel: txn.description,
          currentTxnId: txn.id,
        });
        const bank = bankById.get(txn.bank_account_id);
        if (!bank) {
          firstError ??= `Conta bancária não encontrada para "${txn.description}".`;
          processed++;
          continue;
        }
        try {
          await postFinancialTransactionToLedger(entity.id, user.uid, {
            txn,
            bankAccount: bank,
            categoriesById: categoryById,
            accountsById: accountById,
            splits,
          });
          posted++;
        } catch (err) {
          firstError ??= friendlyError(err, "Erro ao contabilizar movimentação.");
        }
        processed++;
        setPostingProgress({
          mode: "batch",
          total: batch.length,
          completed: processed,
          currentLabel: txn.description,
          currentTxnId: txn.id,
        });
      }
      setPostingProgress({
        mode: "batch",
        total: batch.length,
        completed: batch.length,
        currentLabel: "Atualizando lançamentos contábeis...",
        currentTxnId: null,
      });
      await refreshAll();
      if (posted > 0) {
        setLastPostedCount(posted);
        toast.success(`${posted} movimentação(ões) contabilizada(s) no livro diário.`, {
          action: {
            label: "Ver lançamentos",
            onClick: () => navigate({ to: "/lancamentos" }),
          },
        });
      }
      if (firstError) {
        toast.error(firstError);
      }
    } finally {
      setPostingProgress(null);
      setBusy(false);
    }
  }

  async function handleConfirmTransfer(pair: (typeof transferPairs)[number]) {
    if (!user) return;
    const outBank = bankById.get(pair.outgoing.bank_account_id);
    const inBank = bankById.get(pair.incoming.bank_account_id);
    if (!outBank || !inBank) {
      toast.error("Conta bancária de origem ou destino não encontrada.");
      return;
    }
    setBusy(true);
    try {
      await confirmTransferPairToLedger(entity.id, user.uid, {
        outgoing: pair.outgoing,
        incoming: pair.incoming,
        outgoingBank: outBank,
        incomingBank: inBank,
        accountsById: accountById,
      });
      await refreshAll();
      toast.success("Transferência confirmada e contabilizada entre contas próprias.");
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao confirmar transferência."));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmAllTransfers() {
    if (!user || transferPairs.length === 0) return;
    setBusy(true);
    let ok = 0;
    let firstErr: string | null = null;
    try {
      for (const pair of transferPairs) {
        const outBank = bankById.get(pair.outgoing.bank_account_id);
        const inBank = bankById.get(pair.incoming.bank_account_id);
        if (!outBank || !inBank) continue;
        try {
          await confirmTransferPairToLedger(entity.id, user.uid, {
            outgoing: pair.outgoing,
            incoming: pair.incoming,
            outgoingBank: outBank,
            incomingBank: inBank,
            accountsById: accountById,
          });
          ok++;
        } catch (err) {
          firstErr ??= friendlyError(err);
        }
      }
      await refreshAll();
      if (ok > 0) toast.success(`${ok} transferência(s) confirmada(s) e contabilizada(s).`);
      if (firstErr) toast.error(firstErr);
      if (ok === transferPairs.length) setTransfersOpen(false);
    } finally {
      setBusy(false);
    }
  }

  function openManualModal() {
    const today = todayYmd();
    setManualForm({
      bank_account_id: activeBanks[0]?.id ?? "",
      txn_date: today,
      competence_date: today,
      direction: "out",
      amount: "",
      description: "",
      category_id: "__none__",
      reference: "",
      notes: "",
    });
  }

  async function handleSaveManual(e: FormEvent) {
    e.preventDefault();
    if (!manualForm || !user) return;
    if (!manualForm.bank_account_id) {
      toast.error("Selecione uma conta bancária.");
      return;
    }
    const parsedAmt = parseMoneyInput(manualForm.amount);
    if (!parsedAmt || Number(parsedAmt) <= 0) {
      toast.error("Informe um valor maior que zero.");
      return;
    }
    if (!manualForm.description.trim()) {
      toast.error("Informe a descrição da movimentação.");
      return;
    }
    const bank = bankById.get(manualForm.bank_account_id);
    const signedAmount =
      manualForm.direction === "out" ? -Math.abs(Number(parsedAmt)) : Math.abs(Number(parsedAmt));

    setBusy(true);
    try {
      await createManualFinancialTransaction(entity.id, user.uid, {
        bank_account_id: manualForm.bank_account_id,
        txn_date: manualForm.txn_date,
        competence_date: manualForm.competence_date || manualForm.txn_date,
        description: manualForm.description,
        contact_id: null,
        category_id: manualForm.category_id === "__none__" ? null : manualForm.category_id,
        reference: manualForm.reference.trim() || null,
        amount: signedAmount,
        currency: bank?.currency ?? entity.functionalCurrency,
        notes: manualForm.notes.trim() || null,
      });
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      toast.success("Movimentação criada.");
      setManualForm(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao criar movimentação."));
    } finally {
      setBusy(false);
    }
  }

  function openSplitModal(txn: FinancialTransaction) {
    const existing = splitsByTxnId.get(txn.id) ?? [];
    if (existing.length >= 2) {
      setSplitRows(
        existing.map((s) => ({
          key: s.id,
          category_id: s.category_id,
          reference: s.reference ?? "",
          amount: s.amount.toFixed(2).replace(".", ","),
        })),
      );
    } else {
      const half = Number((Math.abs(txn.amount) / 2).toFixed(2));
      const rest = Number((Math.abs(txn.amount) - half).toFixed(2));
      setSplitRows([
        {
          key: `row_1_${Date.now()}`,
          category_id: txn.category_id ?? "",
          reference: txn.reference ?? "",
          amount: half.toFixed(2).replace(".", ","),
        },
        {
          key: `row_2_${Date.now()}`,
          category_id: "",
          reference: "",
          amount: rest.toFixed(2).replace(".", ","),
        },
      ]);
    }
    setSplitTarget(txn);
  }

  const parsedSplitCheck = useMemo(() => {
    if (!splitTarget) return null;
    const normalized: FinancialSplitLike[] = splitRows.map((row) => {
      const p = parseMoneyInput(row.amount);
      return {
        category_id: row.category_id,
        contact_id: null,
        reference: row.reference.trim() || null,
        amount: p !== null ? Number(p) : 0,
      };
    });
    return {
      normalized,
      check: validateSplits(splitTarget.amount, normalized),
    };
  }, [splitTarget, splitRows]);

  async function handleSaveSplits() {
    if (!splitTarget || !parsedSplitCheck || !user) return;
    if (!parsedSplitCheck.check.valid) {
      toast.error(parsedSplitCheck.check.error ?? "Rateio inválido.");
      return;
    }
    setBusy(true);
    try {
      await saveFinancialSplits(
        entity.id,
        user.uid,
        splitTarget.id,
        splits,
        parsedSplitCheck.normalized,
      );
      await refreshAll();
      toast.success("Rateio salvo.");
      setSplitTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao salvar rateio."));
    } finally {
      setBusy(false);
    }
  }

  async function handleClearSplits() {
    if (!splitTarget || !user) return;
    setBusy(true);
    try {
      await saveFinancialSplits(entity.id, user.uid, splitTarget.id, splits, []);
      await refreshAll();
      toast.success("Rateio removido.");
      setSplitTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao remover rateio."));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmIgnore(e: FormEvent) {
    e.preventDefault();
    if (!ignoreTarget) return;
    const reason = ignoreReason.trim();
    if (!reason) {
      toast.error("Informe o motivo para ignorar esta movimentação.");
      return;
    }
    setBusy(true);
    try {
      await updateFinancialClassification(entity.id, ignoreTarget.id, {
        classificationStatus: "ignored",
        ignoreReason: reason,
      });
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      toast.success("Movimentação marcada como ignorada.");
      setIgnoreTarget(null);
      setIgnoreReason("");
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao ignorar movimentação."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSetStatus(txn: FinancialTransaction, status: "pending" | "review") {
    setBusy(true);
    try {
      await updateFinancialClassification(entity.id, txn.id, {
        classificationStatus: status,
        ignoreReason: null,
      });
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      toast.success(status === "review" ? "Marcada para revisão." : "Reaberta como pendente.");
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao atualizar status."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveMeta(e: FormEvent) {
    e.preventDefault();
    if (!editMetaTarget) return;
    if (!metaDescription.trim()) {
      toast.error("Informe a descrição.");
      return;
    }
    setBusy(true);
    try {
      await updateFinancialClassification(entity.id, editMetaTarget.id, {
        competenceDate: metaCompetence || editMetaTarget.txn_date,
        description: metaDescription,
        notes: metaNotes.trim() || null,
      });
      await queryClient.invalidateQueries({ queryKey: financeiroKeys.financialTxns(entity.id) });
      toast.success("Movimentação atualizada.");
      setEditMetaTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao atualizar movimentação."));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteTxn() {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await deleteFinancialTransaction(entity.id, deleteTarget.id, splits);
      await refreshAll();
      toast.success("Movimentação excluída.");
      setDeleteTarget(null);
    } catch (err) {
      toast.error(friendlyError(err, "Erro ao excluir movimentação."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Movimentações Financeiras</h1>
          <p className="text-sm text-muted-foreground">
            Classifique em planilha, crie categorias associadas ao plano de contas, gere regras do
            histórico e contabilize.
          </p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                setQuickCat({
                  name: "",
                  ledger_account_id: "",
                  assignToTxn: null,
                  assignToQuickRule: false,
                })
              }
            >
              <Tags className="mr-1.5 size-4" />
              Nova categoria
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={handleApplyRules}>
              <Wand2 className="mr-1.5 size-4" />
              Aplicar regras
            </Button>
            <Button
              variant={transferPairs.length > 0 ? "secondary" : "outline"}
              size="sm"
              disabled={busy}
              onClick={() => setTransfersOpen(true)}
            >
              <ArrowLeftRight className="mr-1.5 size-4" />
              Transferências
              {transferPairs.length > 0 && (
                <Badge variant="default" className="ml-1.5 px-1.5 py-0 text-[10px]">
                  {transferPairs.length}
                </Badge>
              )}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={openManualModal}
              disabled={busy || activeBanks.length === 0}
            >
              <Plus className="mr-1.5 size-4" />
              Nova movimentação
            </Button>
            <Button
              variant={postingProgress || readyToPost.length > 0 ? "default" : "outline"}
              size="sm"
              className={
                postingProgress
                  ? "bg-emerald-600 text-white hover:bg-emerald-600 disabled:opacity-95 cursor-wait shadow-sm font-semibold"
                  : readyToPost.length > 0
                    ? "bg-emerald-600 text-white hover:bg-emerald-700 shadow-sm font-semibold"
                    : undefined
              }
              disabled={busy || (!postingProgress && readyToPost.length === 0)}
              onClick={handlePostAllReady}
            >
              {postingProgress ? (
                <>
                  <Loader2 className="mr-1.5 size-4 animate-spin" />
                  {postingProgress.mode === "batch"
                    ? `Contabilizando (${postingProgress.completed}/${postingProgress.total})...`
                    : "Contabilizando..."}
                </>
              ) : (
                <>
                  <BookCheck className="mr-1.5 size-4" />
                  Contabilizar
                  <span
                    className={`ml-1.5 rounded px-1.5 py-0.5 text-[11px] font-bold tabular-nums leading-none ${
                      readyToPost.length > 0
                        ? "bg-white/20 text-white"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {readyToPost.length}
                  </span>
                </>
              )}
            </Button>
          </div>
        )}
      </div>

      {postingProgress && (
        <Card className="border-emerald-500/60 bg-emerald-500/10" role="status" aria-live="polite">
          <CardContent className="space-y-2 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-medium text-emerald-900 dark:text-emerald-200">
                <Loader2 className="size-4 shrink-0 animate-spin text-emerald-600 dark:text-emerald-400" />
                <span>
                  {postingProgress.mode === "batch"
                    ? "Contabilizando movimentações no livro diário..."
                    : "Contabilizando movimentação no livro diário..."}
                </span>
              </div>
              <span className="text-xs font-semibold tabular-nums text-emerald-800 dark:text-emerald-300">
                {postingProgress.completed} de {postingProgress.total} (
                {Math.round((postingProgress.completed / Math.max(1, postingProgress.total)) * 100)}
                %)
              </span>
            </div>
            <Progress
              value={Math.max(
                8,
                Math.round((postingProgress.completed / Math.max(1, postingProgress.total)) * 100),
              )}
              className="h-2 bg-emerald-500/20 [&>div]:bg-emerald-600 dark:[&>div]:bg-emerald-500"
            />
            <p className="truncate text-xs text-emerald-800/80 dark:text-emerald-300/80">
              Processando: <strong>{postingProgress.currentLabel}</strong> — aguarde, não feche esta
              página.
            </p>
          </CardContent>
        </Card>
      )}

      {!postingProgress && readyToPost.length > 0 && canEdit && (
        <Card className="border-emerald-500/45 bg-emerald-500/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-2.5 text-sm">
              <BookCheck className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>
                <strong>{readyToPost.length}</strong> movimentação(ões) classificada(s) pronta(s)
                para enviar aos <strong>Lançamentos Contábeis</strong>.
              </span>
            </div>
            <Button
              size="sm"
              className="bg-emerald-600 text-white hover:bg-emerald-700 font-semibold shadow-sm"
              disabled={busy}
              onClick={handlePostAllReady}
            >
              <BookCheck className="mr-1.5 size-4" />
              Contabilizar {readyToPost.length} movimentação(ões)
              <ArrowRight className="ml-1.5 size-4" />
            </Button>
          </CardContent>
        </Card>
      )}

      {!postingProgress && readyToPost.length === 0 && lastPostedCount !== null && (
        <Card className="border-emerald-500/40 bg-emerald-500/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>
                <strong>{lastPostedCount}</strong> movimentação(ões) contabilizada(s) com sucesso.
                Você já pode conferir o livro diário.
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                className="bg-emerald-600 text-white hover:bg-emerald-700"
                onClick={() => navigate({ to: "/lancamentos" })}
              >
                Ir para Lançamentos Contábeis
                <ArrowRight className="ml-1.5 size-4" />
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setLastPostedCount(null)}>
                Fechar
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {unlinkedBankCount > 0 && canEdit && (
        <Card className="border-primary/40 bg-primary/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
            <p className="text-sm">
              Há <strong>{unlinkedBankCount}</strong> movimento(s) importado(s) em{" "}
              <strong>Extratos Bancários</strong> aguardando classificação financeira.
            </p>
            <Button size="sm" disabled={busy} onClick={handleSyncFromBank}>
              <Download className="mr-1.5 size-4" />
              {busy ? "Trazendo..." : `Trazer ${unlinkedBankCount} do extrato`}
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Pendentes no filtro</p>
            <p className="text-xl font-semibold tabular-nums">{summary.pendingCount}</p>
          </CardContent>
        </Card>
        <Card className={readyToPost.length > 0 ? "border-emerald-500/45" : undefined}>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Prontas p/ contabilizar</p>
            <p
              className={`text-xl font-semibold tabular-nums ${
                readyToPost.length > 0 ? "text-emerald-600 dark:text-emerald-400" : ""
              }`}
            >
              {readyToPost.length}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Contabilizadas no filtro</p>
            <p className="text-xl font-semibold tabular-nums">{summary.postedCount}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <p className="text-xs text-muted-foreground">Saldo líquido (excl. transf.)</p>
            <p
              className={`text-xl font-semibold tabular-nums ${
                summary.net >= 0
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-rose-600 dark:text-rose-400"
              }`}
            >
              {formatMoney(summary.net, entity.functionalCurrency)}
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="pt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
                placeholder="Buscar descrição, referência ou categoria..."
                className="pl-8"
              />
            </div>
            <Select
              value={bankFilter}
              onValueChange={(v) => {
                setBankFilter(v);
                setPage(0);
              }}
            >
              <SelectTrigger className="w-[180px]">
                <SelectValue placeholder="Conta bancária" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas as contas</SelectItem>
                {bankAccounts.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.institution_name} · {b.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={classFilter}
              onValueChange={(v) => {
                setClassFilter(v);
                setPage(0);
              }}
            >
              <SelectTrigger className="w-[155px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Classif.: Todas</SelectItem>
                <SelectItem value="pending">Pendentes</SelectItem>
                <SelectItem value="partial">Parciais</SelectItem>
                <SelectItem value="classified">Classificadas</SelectItem>
                <SelectItem value="review">Revisar</SelectItem>
                <SelectItem value="ignored">Ignoradas</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={accFilter}
              onValueChange={(v) => {
                setAccFilter(v);
                setPage(0);
              }}
            >
              <SelectTrigger className="w-[155px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Contab.: Todas</SelectItem>
                <SelectItem value="pending">Não contabilizadas</SelectItem>
                <SelectItem value="posted">Contabilizadas</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={dirFilter}
              onValueChange={(v) => {
                setDirFilter(v as "all" | "in" | "out");
                setPage(0);
              }}
            >
              <SelectTrigger className="w-[125px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas dir.</SelectItem>
                <SelectItem value="in">Entradas</SelectItem>
                <SelectItem value="out">Saídas</SelectItem>
              </SelectContent>
            </Select>
            <Input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(0);
              }}
              className="w-[140px]"
              aria-label="Data inicial"
            />
            <Input
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(0);
              }}
              className="w-[140px]"
              aria-label="Data final"
            />
          </div>

          {isLoading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              Carregando movimentações...
            </p>
          ) : pageItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <ArrowLeftRight className="size-8 text-muted-foreground/60" />
              <p className="text-sm font-medium">Nenhuma movimentação encontrada</p>
              <p className="max-w-md text-xs text-muted-foreground">
                {unlinkedBankCount > 0
                  ? 'Clique em "Trazer do extrato" acima para iniciar a classificação dos extratos importados.'
                  : "Importe um extrato bancário ou crie uma movimentação manual."}
              </p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[100px]">Data</TableHead>
                      <TableHead className="min-w-[230px]">Conta / Histórico do banco</TableHead>
                      <TableHead className="w-[225px]">Categoria / Rateio</TableHead>
                      <TableHead className="w-[165px]">Referência</TableHead>
                      <TableHead className="w-[125px] text-right">Valor</TableHead>
                      <TableHead className="w-[130px]">Status</TableHead>
                      <TableHead className="w-20 text-right">Ações</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {pageItems.map((txn) => {
                      const bank = bankById.get(txn.bank_account_id);
                      const txnSplits = splitsByTxnId.get(txn.id) ?? [];
                      const isLocked =
                        !canEdit ||
                        txn.accounting_status === "posted" ||
                        txn.is_transfer ||
                        txn.classification_status === "ignored";
                      const isPostingThis = postingProgress?.currentTxnId === txn.id;
                      const isReadyRow =
                        canEdit &&
                        txn.accounting_status === "pending" &&
                        txn.classification_status === "classified" &&
                        !txn.is_transfer;
                      const statusMeta = CLASS_STATUS_META[txn.classification_status];

                      return (
                        <TableRow
                          key={txn.id}
                          className={
                            isPostingThis
                              ? "bg-emerald-500/10"
                              : txn.classification_status === "ignored"
                                ? "opacity-55"
                                : undefined
                          }
                        >
                          <TableCell className="whitespace-nowrap align-top text-xs tabular-nums">
                            <div>{formatDate(txn.txn_date)}</div>
                            {txn.competence_date && txn.competence_date !== txn.txn_date && (
                              <div className="text-[11px] text-muted-foreground">
                                Comp: {formatDate(txn.competence_date)}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="text-xs font-medium leading-snug">
                              {txn.description}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                              <span>
                                {bank ? `${bank.institution_name} · ${bank.name}` : "Conta"}
                              </span>
                              {txn.is_transfer && (
                                <Badge variant="secondary" className="px-1 py-0 text-[10px]">
                                  Transferência
                                </Badge>
                              )}
                              {txn.ignore_reason && (
                                <span className="italic">· Motivo: {txn.ignore_reason}</span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="align-top">
                            {txn.is_transfer ? (
                              <Badge variant="secondary" className="text-xs">
                                Transferência interna
                              </Badge>
                            ) : txn.has_splits ? (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-8 w-full justify-start text-xs"
                                onClick={() => openSplitModal(txn)}
                              >
                                <Split className="mr-1.5 size-3.5" />
                                Rateio ({txnSplits.length})
                              </Button>
                            ) : (
                              <Select
                                disabled={isLocked}
                                value={txn.category_id ?? "__none__"}
                                onValueChange={(v) => handleInlineCategoryChange(txn, v)}
                              >
                                <SelectTrigger className="h-8 text-xs">
                                  <SelectValue placeholder="Categoria..." />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="__none__">— Sem categoria —</SelectItem>
                                  {canEdit && (
                                    <SelectItem
                                      value={CREATE_CATEGORY_SENTINEL}
                                      className="font-medium text-primary"
                                    >
                                      + Criar nova categoria...
                                    </SelectItem>
                                  )}
                                  {activeCategories.map((c) => {
                                    const acc = accountById.get(c.ledger_account_id);
                                    return (
                                      <SelectItem key={c.id} value={c.id}>
                                        {c.name}
                                        {acc ? ` (${acc.code})` : ""}
                                      </SelectItem>
                                    );
                                  })}
                                </SelectContent>
                              </Select>
                            )}
                          </TableCell>
                          <TableCell className="align-top">
                            <InlineReferenceInput
                              value={txn.reference ?? ""}
                              disabled={isLocked}
                              onCommit={(val) => handleInlineReferenceCommit(txn, val)}
                            />
                          </TableCell>
                          <TableCell
                            className={`whitespace-nowrap align-top text-right text-xs font-medium tabular-nums ${
                              txn.amount >= 0
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-rose-600 dark:text-rose-400"
                            }`}
                          >
                            {formatMoney(txn.amount, txn.currency)}
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="flex flex-col gap-1 items-start">
                              <Badge variant={statusMeta.variant} className="text-[10px]">
                                {statusMeta.label}
                              </Badge>
                              {isPostingThis && (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] border-emerald-500/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                >
                                  <Loader2 className="mr-1 size-3 animate-spin" />
                                  Contabilizando...
                                </Badge>
                              )}
                              {!isPostingThis && txn.accounting_status === "posted" && (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] border-emerald-500/50 text-emerald-700 dark:text-emerald-400"
                                >
                                  Contabilizada
                                </Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="align-top text-right">
                            <div className="inline-flex items-center gap-0.5">
                              {isReadyRow && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="size-8 text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-700 dark:text-emerald-400"
                                  title="Contabilizar esta movimentação"
                                  disabled={busy}
                                  onClick={() => handlePostSingle(txn)}
                                >
                                  {isPostingThis ? (
                                    <Loader2 className="size-3.5 animate-spin" />
                                  ) : (
                                    <BookCheck className="size-3.5" />
                                  )}
                                </Button>
                              )}
                              {canEdit &&
                                !txn.is_transfer &&
                                txn.classification_status !== "ignored" && (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="size-8"
                                    title="Criar regra a partir deste histórico"
                                    onClick={() => openQuickRuleModal(txn)}
                                  >
                                    <Wand2 className="size-3.5 text-muted-foreground" />
                                  </Button>
                                )}
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button variant="ghost" size="icon" className="size-8">
                                    <MoreHorizontal className="size-4" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  {canEdit &&
                                    !txn.is_transfer &&
                                    txn.classification_status !== "ignored" && (
                                      <DropdownMenuItem onClick={() => openQuickRuleModal(txn)}>
                                        <Wand2 className="mr-2 size-4" />
                                        Criar regra deste histórico
                                      </DropdownMenuItem>
                                    )}
                                  {canEdit &&
                                    txn.accounting_status === "pending" &&
                                    txn.classification_status === "classified" &&
                                    !txn.is_transfer && (
                                      <DropdownMenuItem
                                        disabled={busy}
                                        onClick={() => handlePostSingle(txn)}
                                      >
                                        <BookCheck className="mr-2 size-4" />
                                        Contabilizar agora
                                      </DropdownMenuItem>
                                    )}
                                  {txn.journal_entry_id && (
                                    <DropdownMenuItem
                                      onClick={() =>
                                        navigate({
                                          to: "/lancamentos",
                                          search: { entryId: txn.journal_entry_id ?? undefined },
                                        })
                                      }
                                    >
                                      <BookOpen className="mr-2 size-4" />
                                      Ver lançamento contábil
                                    </DropdownMenuItem>
                                  )}
                                  {canEdit &&
                                    txn.accounting_status === "pending" &&
                                    !txn.is_transfer &&
                                    txn.classification_status !== "ignored" && (
                                      <>
                                        <DropdownMenuItem onClick={() => openSplitModal(txn)}>
                                          <Split className="mr-2 size-4" />
                                          {txn.has_splits ? "Editar rateio" : "Ratear categorias"}
                                        </DropdownMenuItem>
                                        <DropdownMenuItem
                                          onClick={() => {
                                            setEditMetaTarget(txn);
                                            setMetaCompetence(txn.competence_date || txn.txn_date);
                                            setMetaDescription(txn.description);
                                            setMetaNotes(txn.notes ?? "");
                                          }}
                                        >
                                          <Pencil className="mr-2 size-4" />
                                          Editar competência / notas
                                        </DropdownMenuItem>
                                        <DropdownMenuSeparator />
                                        {txn.classification_status !== "review" && (
                                          <DropdownMenuItem
                                            onClick={() => handleSetStatus(txn, "review")}
                                          >
                                            Marcar para revisão
                                          </DropdownMenuItem>
                                        )}
                                        <DropdownMenuItem
                                          onClick={() => {
                                            setIgnoreTarget(txn);
                                            setIgnoreReason(txn.ignore_reason ?? "");
                                          }}
                                        >
                                          <EyeOff className="mr-2 size-4" />
                                          Ignorar movimentação
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                  {canEdit &&
                                    txn.accounting_status === "pending" &&
                                    (txn.classification_status === "ignored" ||
                                      txn.classification_status === "review") && (
                                      <DropdownMenuItem
                                        onClick={() => handleSetStatus(txn, "pending")}
                                      >
                                        <RotateCcw className="mr-2 size-4" />
                                        Reabrir como pendente
                                      </DropdownMenuItem>
                                    )}
                                  {canEdit && txn.accounting_status === "pending" && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem
                                        className="text-destructive focus:text-destructive"
                                        onClick={() => setDeleteTarget(txn)}
                                      >
                                        <Trash2 className="mr-2 size-4" />
                                        Excluir
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>

              {totalPages > 1 && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    Mostrando {safePage * PAGE_SIZE + 1}–
                    {Math.min((safePage + 1) * PAGE_SIZE, filtered.length)} de {filtered.length}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={safePage === 0}
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                    >
                      Anterior
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={safePage >= totalPages - 1}
                      onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                    >
                      Próxima
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* Dialog: Criar categoria padrão vinculada a conta contábil */}
      <Dialog open={quickCat !== null} onOpenChange={(o) => !o && setQuickCat(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Nova categoria financeira</DialogTitle>
          </DialogHeader>
          {quickCat && (
            <div className="space-y-4">
              <form onSubmit={handleSaveQuickCategory} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="qcat-name">Nome da categoria *</Label>
                  <Input
                    id="qcat-name"
                    value={quickCat.name}
                    onChange={(e) => setQuickCat({ ...quickCat, name: e.target.value })}
                    placeholder="Ex.: Tarifas Bancárias, Receita de Serviços, Aluguel"
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>Conta contábil associada (analítica) *</Label>
                  <AccountCombobox
                    accounts={analyticActiveAccounts}
                    value={quickCat.ledger_account_id}
                    onValueChange={(nextId) => {
                      const chosen = nextId ? accountById.get(nextId) : null;
                      setQuickCat({
                        ...quickCat,
                        ledger_account_id: nextId,
                        name: quickCat.name.trim() ? quickCat.name : (chosen?.description ?? ""),
                      });
                    }}
                    placeholder="Selecione uma conta analítica..."
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Toda categoria é vinculada a uma conta contábil analítica para gerar os
                    lançamentos automaticamente.
                  </p>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <Button type="button" variant="outline" onClick={() => setQuickCat(null)}>
                    Cancelar
                  </Button>
                  <Button type="submit" disabled={busy || analyticActiveAccounts.length === 0}>
                    {busy
                      ? "Salvando..."
                      : quickCat.assignToTxn
                        ? "Criar e aplicar na linha"
                        : "Criar categoria"}
                  </Button>
                </div>
              </form>

              {!quickCat.assignToTxn &&
                !quickCat.assignToQuickRule &&
                uncategorizedResultAccounts.length > 0 && (
                  <div className="rounded-md border bg-muted/30 p-3 space-y-2">
                    <p className="text-xs font-medium">
                      Criar categorias padrão a partir do Plano de Contas
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Existem <strong>{uncategorizedResultAccounts.length}</strong> conta(s)
                      analítica(s) de receita/despesa ainda sem categoria vinculada. Você pode criar
                      todas de uma vez mantendo a associação automática.
                    </p>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={handleGenerateDefaultCategoriesFromChart}
                    >
                      <Tags className="mr-1.5 size-3.5" />
                      Gerar {uncategorizedResultAccounts.length} categoria(s) padrão
                    </Button>
                  </div>
                )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Criar regra rápida "Contém" a partir do histórico do banco */}
      <Dialog open={quickRule !== null} onOpenChange={(o) => !o && setQuickRule(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Criar regra a partir do histórico do banco</DialogTitle>
          </DialogHeader>
          {quickRule && (
            <form onSubmit={handleSaveQuickRule} className="space-y-3">
              <div className="rounded-md bg-muted/50 p-2.5 text-xs space-y-1">
                <div className="text-muted-foreground">Histórico original do banco:</div>
                <div className="font-medium break-words">{quickRule.sourceTxn.description}</div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="qrule-pattern">Sempre que o histórico contiver *</Label>
                <Input
                  id="qrule-pattern"
                  value={quickRule.pattern}
                  onChange={(e) => setQuickRule({ ...quickRule, pattern: e.target.value })}
                  placeholder="Ex.: UBER, PIX JOÃO, TARIFA..."
                  required
                />
                <p className="text-[11px] text-muted-foreground">
                  Você pode apagar datas ou números extras e deixar só o nome que se repete no
                  extrato.
                </p>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label>Associar à categoria *</Label>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs"
                    onClick={() =>
                      setQuickCat({
                        name: "",
                        ledger_account_id: "",
                        assignToTxn: null,
                        assignToQuickRule: true,
                      })
                    }
                  >
                    + Nova categoria
                  </Button>
                </div>
                <Select
                  value={quickRule.category_id || "__none__"}
                  onValueChange={(v) =>
                    setQuickRule({ ...quickRule, category_id: v === "__none__" ? "" : v })
                  }
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Selecione a categoria..." />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">— Selecione —</SelectItem>
                    {activeCategories.map((c) => {
                      const acc = accountById.get(c.ledger_account_id);
                      return (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                          {acc ? ` (${acc.code})` : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="qrule-name">Nome da regra</Label>
                <Input
                  id="qrule-name"
                  value={quickRule.name}
                  onChange={(e) => setQuickRule({ ...quickRule, name: e.target.value })}
                  placeholder="Nome para identificar a regra"
                />
              </div>

              <div className="rounded-md border p-2.5 flex items-center justify-between gap-2 text-xs">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Checkbox
                    checked={quickRule.applyNow}
                    onCheckedChange={(v) => setQuickRule({ ...quickRule, applyNow: Boolean(v) })}
                  />
                  <span>Aplicar agora nas movimentações pendentes</span>
                </label>
                <Badge variant="secondary">{quickRuleMatchCount} correspondente(s)</Badge>
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Button type="button" variant="outline" onClick={() => setQuickRule(null)}>
                  Cancelar
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? "Salvando..." : "Salvar regra"}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Nova movimentação manual */}
      <Dialog open={manualForm !== null} onOpenChange={(o) => !o && setManualForm(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Nova movimentação financeira</DialogTitle>
          </DialogHeader>
          {manualForm && (
            <form onSubmit={handleSaveManual} className="space-y-3">
              <div className="space-y-1.5">
                <Label>Conta bancária</Label>
                <Select
                  value={manualForm.bank_account_id}
                  onValueChange={(v) => setManualForm({ ...manualForm, bank_account_id: v })}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Selecione..." />
                  </SelectTrigger>
                  <SelectContent>
                    {activeBanks.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.institution_name} · {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="man-date">Data do movimento</Label>
                  <Input
                    id="man-date"
                    type="date"
                    value={manualForm.txn_date}
                    onChange={(e) =>
                      setManualForm({
                        ...manualForm,
                        txn_date: e.target.value,
                        competence_date: manualForm.competence_date || e.target.value,
                      })
                    }
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="man-comp">Competência</Label>
                  <Input
                    id="man-comp"
                    type="date"
                    value={manualForm.competence_date}
                    onChange={(e) =>
                      setManualForm({ ...manualForm, competence_date: e.target.value })
                    }
                    required
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Tipo</Label>
                  <Select
                    value={manualForm.direction}
                    onValueChange={(v) =>
                      setManualForm({ ...manualForm, direction: v as "in" | "out" })
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="out">Saída (pagamento / despesa)</SelectItem>
                      <SelectItem value="in">Entrada (recebimento / receita)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="man-amount">Valor</Label>
                  <Input
                    id="man-amount"
                    value={manualForm.amount}
                    onChange={(e) => setManualForm({ ...manualForm, amount: e.target.value })}
                    placeholder="1.250,00"
                    required
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="man-desc">Descrição</Label>
                <Input
                  id="man-desc"
                  value={manualForm.description}
                  onChange={(e) => setManualForm({ ...manualForm, description: e.target.value })}
                  placeholder="Ex.: Pagamento aluguel escritório"
                  required
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Categoria financeira</Label>
                  <Select
                    value={manualForm.category_id}
                    onValueChange={(v) => setManualForm({ ...manualForm, category_id: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Sem categoria —</SelectItem>
                      {activeCategories.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="man-ref">Referência (opcional)</Label>
                  <Input
                    id="man-ref"
                    value={manualForm.reference}
                    onChange={(e) => setManualForm({ ...manualForm, reference: e.target.value })}
                    placeholder="NF, contrato ou histórico"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="man-notes">Observações (opcional)</Label>
                <Textarea
                  id="man-notes"
                  rows={2}
                  value={manualForm.notes}
                  onChange={(e) => setManualForm({ ...manualForm, notes: e.target.value })}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" onClick={() => setManualForm(null)}>
                  Cancelar
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? "Salvando..." : "Salvar movimentação"}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Transferências entre contas próprias */}
      <Dialog open={transfersOpen} onOpenChange={setTransfersOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Transferências entre contas próprias</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            Pares detectados com o mesmo valor absoluto entre contas bancárias diferentes (até 2
            dias de diferença). Confirmar gera um lançamento contábil direto de transferência
            (Débito banco destino / Crédito banco origem) sem afetar receitas ou despesas.
          </p>

          {transferPairs.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              Nenhum par de transferência pendente foi detectado automaticamente.
            </div>
          ) : (
            <div className="space-y-3">
              {transferPairs.map((pair) => {
                const outBank = bankById.get(pair.outgoing.bank_account_id);
                const inBank = bankById.get(pair.incoming.bank_account_id);
                return (
                  <div
                    key={`${pair.outgoing.id}_${pair.incoming.id}`}
                    className="rounded-md border p-3 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="space-y-1 text-xs">
                      <div className="font-medium">
                        {outBank?.institution_name} ({outBank?.name}) → {inBank?.institution_name} (
                        {inBank?.name})
                      </div>
                      <div className="text-muted-foreground">
                        Saída {formatDate(pair.outgoing.txn_date)}: {pair.outgoing.description}
                      </div>
                      <div className="text-muted-foreground">
                        Entrada {formatDate(pair.incoming.txn_date)}: {pair.incoming.description}
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-semibold tabular-nums text-sm">
                        {formatMoney(pair.amount, pair.outgoing.currency)}
                      </span>
                      <Button size="sm" disabled={busy} onClick={() => handleConfirmTransfer(pair)}>
                        Confirmar
                      </Button>
                    </div>
                  </div>
                );
              })}

              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setTransfersOpen(false)}>
                  Fechar
                </Button>
                {transferPairs.length > 1 && (
                  <Button disabled={busy} onClick={handleConfirmAllTransfers}>
                    Confirmar todas ({transferPairs.length})
                  </Button>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Rateio (Splits) */}
      <Dialog open={splitTarget !== null} onOpenChange={(o) => !o && setSplitTarget(null)}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Rateio por categoria</DialogTitle>
          </DialogHeader>
          {splitTarget && parsedSplitCheck && (
            <div className="space-y-4">
              <div className="rounded-md bg-muted/50 p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-medium">{splitTarget.description}</div>
                  <div className="text-muted-foreground">{formatDate(splitTarget.txn_date)}</div>
                </div>
                <div className="font-semibold tabular-nums text-sm">
                  Total: {formatMoney(Math.abs(splitTarget.amount), splitTarget.currency)}
                </div>
              </div>

              <div className="space-y-2">
                {splitRows.map((row, idx) => (
                  <div
                    key={row.key}
                    className="grid gap-2 sm:grid-cols-12 items-end rounded-md border p-2.5"
                  >
                    <div className="sm:col-span-5 space-y-1">
                      <Label className="text-xs">Categoria</Label>
                      <Select
                        disabled={splitTarget.accounting_status === "posted"}
                        value={row.category_id || "__none__"}
                        onValueChange={(v) =>
                          setSplitRows((prev) =>
                            prev.map((r, i) =>
                              i === idx ? { ...r, category_id: v === "__none__" ? "" : v } : r,
                            ),
                          )
                        }
                      >
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue placeholder="Categoria..." />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__">— Selecione —</SelectItem>
                          {activeCategories.map((c) => (
                            <SelectItem key={c.id} value={c.id}>
                              {c.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="sm:col-span-4 space-y-1">
                      <Label className="text-xs">Referência</Label>
                      <Input
                        disabled={splitTarget.accounting_status === "posted"}
                        className="h-8 text-xs"
                        value={row.reference}
                        onChange={(e) =>
                          setSplitRows((prev) =>
                            prev.map((r, i) =>
                              i === idx ? { ...r, reference: e.target.value } : r,
                            ),
                          )
                        }
                      />
                    </div>
                    <div className="sm:col-span-2 space-y-1">
                      <Label className="text-xs">Valor</Label>
                      <Input
                        disabled={splitTarget.accounting_status === "posted"}
                        className="h-8 text-xs tabular-nums"
                        value={row.amount}
                        onChange={(e) =>
                          setSplitRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, amount: e.target.value } : r)),
                          )
                        }
                      />
                    </div>
                    <div className="sm:col-span-1 flex justify-end">
                      {splitTarget.accounting_status === "pending" && splitRows.length > 2 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8"
                          onClick={() => setSplitRows((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 className="size-4 text-muted-foreground" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {splitTarget.accounting_status === "pending" && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setSplitRows((prev) => [
                        ...prev,
                        {
                          key: `row_${Date.now()}_${prev.length}`,
                          category_id: "",
                          reference: "",
                          amount:
                            parsedSplitCheck.check.remaining > 0
                              ? parsedSplitCheck.check.remaining.toFixed(2).replace(".", ",")
                              : "",
                        },
                      ])
                    }
                  >
                    <Plus className="mr-1.5 size-4" />
                    Adicionar linha
                  </Button>

                  <div className="text-xs tabular-nums">
                    Alocado:{" "}
                    <strong>
                      {formatMoney(parsedSplitCheck.check.allocated, splitTarget.currency)}
                    </strong>{" "}
                    · Restante:{" "}
                    <strong
                      className={
                        parsedSplitCheck.check.remaining === 0
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-rose-600 dark:text-rose-400"
                      }
                    >
                      {formatMoney(parsedSplitCheck.check.remaining, splitTarget.currency)}
                    </strong>
                  </div>
                </div>
              )}

              {parsedSplitCheck.check.error && splitTarget.accounting_status === "pending" && (
                <p className="text-xs text-destructive">{parsedSplitCheck.check.error}</p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div>
                  {splitTarget.has_splits && splitTarget.accounting_status === "pending" && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      disabled={busy}
                      onClick={handleClearSplits}
                    >
                      Remover rateio
                    </Button>
                  )}
                </div>
                <div className="flex gap-2">
                  <Button variant="outline" onClick={() => setSplitTarget(null)}>
                    Fechar
                  </Button>
                  {splitTarget.accounting_status === "pending" && (
                    <Button
                      disabled={busy || !parsedSplitCheck.check.valid}
                      onClick={handleSaveSplits}
                    >
                      {busy ? "Salvando..." : "Salvar rateio"}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Ignorar com motivo obrigatório */}
      <Dialog open={ignoreTarget !== null} onOpenChange={(o) => !o && setIgnoreTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Ignorar movimentação</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleConfirmIgnore} className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Movimentações ignoradas não entram na contabilização. Informe um motivo para manter a
              trilha de auditoria.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="ignore-reason">Motivo</Label>
              <Input
                id="ignore-reason"
                value={ignoreReason}
                onChange={(e) => setIgnoreReason(e.target.value)}
                placeholder="Ex.: Lançamento duplicado no extrato, estorno bancário"
                required
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setIgnoreTarget(null)}>
                Cancelar
              </Button>
              <Button type="submit" disabled={busy}>
                Confirmar
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dialog: Editar competência / descrição / notas */}
      <Dialog open={editMetaTarget !== null} onOpenChange={(o) => !o && setEditMetaTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Editar competência e detalhes</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveMeta} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="meta-comp">Data de competência</Label>
              <Input
                id="meta-comp"
                type="date"
                value={metaCompetence}
                onChange={(e) => setMetaCompetence(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="meta-desc">Descrição</Label>
              <Input
                id="meta-desc"
                value={metaDescription}
                onChange={(e) => setMetaDescription(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="meta-notes">Observações</Label>
              <Textarea
                id="meta-notes"
                rows={3}
                value={metaNotes}
                onChange={(e) => setMetaNotes(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setEditMetaTarget(null)}>
                Cancelar
              </Button>
              <Button type="submit" disabled={busy}>
                Salvar
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* AlertDialog: Excluir movimentação */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir movimentação financeira?</AlertDialogTitle>
            <AlertDialogDescription>
              A movimentação &ldquo;{deleteTarget?.description}&rdquo; será removida da lista de
              classificação. O registro original do extrato bancário permanece preservado.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteTxn} disabled={busy}>
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
