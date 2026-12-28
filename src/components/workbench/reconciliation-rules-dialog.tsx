import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { matchesClassificationRule, type RuleLike } from "@/lib/accounting";
import { formatDate, normalizeText, parseMoneyInput } from "@/lib/format";
import {
  type ReconciliationStatementRow,
  type RuleApplicationPreview,
} from "@/lib/reconciliation-classify";
import { removeRuleFromCache, upsertRuleInCache } from "@/lib/query-cache-patch";
import { financeiroKeys } from "@/hooks/use-financeiro";
import type { ClassificationRuleRecord } from "@/integrations/firebase/accounting-db";
import type { BankAccountRecord } from "@/integrations/firebase/db";
import type { BatchClassifyProgress } from "@/integrations/firebase/reconciliation-classify";
import { getBankLedgerDisplayName, getBankSelectorLabel } from "@/lib/bank-display";
import { CategoryPicker } from "@/components/category-picker";
import { ConfirmDialog } from "./confirm-dialog";
import { money, type Books } from "./shared";

export interface RuleEditorSeed {
  id: string | null;
  name: string;
  priority: string;
  is_active: boolean;
  match_type: "contains" | "starts_with" | "equals";
  pattern: string;
  institution_name: string;
  bank_account_id: string;
  direction: "" | "in" | "out";
  min_amount: string;
  max_amount: string;
  set_category_id: string;
  set_contact_id: string;
  set_reference: string;
}

export function buildEmptyRuleSeed(bankAccount?: BankAccountRecord | null): RuleEditorSeed {
  return {
    id: null,
    name: "",
    priority: "100",
    is_active: true,
    match_type: "contains",
    pattern: "",
    institution_name: "",
    bank_account_id: bankAccount?.id ?? "",
    direction: "",
    min_amount: "",
    max_amount: "",
    set_category_id: "",
    set_contact_id: "",
    set_reference: "",
  };
}

export function buildRuleSeedFromRow(
  row: ReconciliationStatementRow,
  bankAccount: BankAccountRecord,
): RuleEditorSeed {
  const desc = row.description.trim();
  return {
    id: null,
    name: desc.slice(0, 60) || "Nova regra",
    priority: "100",
    is_active: true,
    match_type: "contains",
    pattern: desc.slice(0, 120),
    institution_name: "",
    bank_account_id: bankAccount.id,
    direction: row.amountCents >= 0 ? "in" : "out",
    min_amount: "",
    max_amount: "",
    set_category_id: row.categoryId ?? row.suggestedCategoryId ?? "",
    set_contact_id: row.contactId ?? "",
    set_reference: "",
  };
}

function buildRuleSeedFromExisting(rule: ClassificationRuleRecord): RuleEditorSeed {
  return {
    id: rule.id,
    name: rule.name,
    priority: String(rule.priority),
    is_active: rule.is_active,
    match_type: rule.match_type,
    pattern: rule.pattern ?? "",
    institution_name: rule.institution_name ?? "",
    bank_account_id: rule.bank_account_id ?? "",
    direction: rule.direction ?? "",
    min_amount: rule.min_amount !== null ? String(rule.min_amount) : "",
    max_amount: rule.max_amount !== null ? String(rule.max_amount) : "",
    set_category_id: rule.set_category_id ?? "",
    set_contact_id: rule.set_contact_id ?? "",
    set_reference: rule.set_reference ?? "",
  };
}

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseMoneyInput(trimmed);
  if (!parsed) return Number.NaN;
  return Math.abs(Number(parsed));
}

export interface ReconciliationRulesDialogProps {
  open: boolean;
  x: Books;
  bank: BankAccountRecord;
  pendingRows: readonly ReconciliationStatementRow[];
  initialEditorSeed: RuleEditorSeed | null;
  onClose: () => void;
  onOpenQuickCategory?: ((onCreated: (categoryId: string) => void) => void) | undefined;
  onRequestPreview: (singleRuleId: string | null) => void;
  onRuleSaved?:
    | ((rule: ClassificationRuleRecord, meta: { wasNew: boolean; requestedApply: boolean }) => void)
    | undefined;
}

export function ReconciliationRulesDialog({
  open,
  x,
  bank,
  pendingRows,
  initialEditorSeed,
  onClose,
  onRequestPreview,
  onRuleSaved,
}: ReconciliationRulesDialogProps) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<"list" | "editor">(initialEditorSeed ? "editor" : "list");
  const [form, setForm] = useState<RuleEditorSeed>(
    () => initialEditorSeed ?? buildEmptyRuleSeed(bank),
  );
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">("all");
  const [deleteTarget, setDeleteTarget] = useState<ClassificationRuleRecord | null>(null);
  const [showHistoryPicker, setShowHistoryPicker] = useState(false);

  useEffect(() => {
    if (open) {
      if (initialEditorSeed) {
        setForm(initialEditorSeed);
        setView("editor");
      } else {
        setView("list");
      }
      setShowHistoryPicker(false);
    }
  }, [open, initialEditorSeed]);

  const activeCategories = useMemo(
    () =>
      x.categories.filter((c) => c.is_active).sort((a, b) => a.name.localeCompare(b.name, "pt-BR")),
    [x.categories],
  );
  const categoryById = useMemo(() => new Map(x.categories.map((c) => [c.id, c])), [x.categories]);
  const bankById = useMemo(() => new Map(x.banks.map((b) => [b.id, b])), [x.banks]);
  const bankDisplayName = getBankLedgerDisplayName(bank, x.accountById);
  const activeContacts = useMemo(
    () =>
      x.contacts
        .filter((c) => c.is_active)
        .sort((a, b) =>
          (a.display_name || a.legal_name).localeCompare(b.display_name || b.legal_name, "pt-BR"),
        ),
    [x.contacts],
  );

  const uniqueHistories = useMemo(() => {
    const map = new Map<string, { label: string; count: number; direction: "in" | "out" }>();
    for (const r of pendingRows) {
      const label = r.description.trim();
      if (!label) continue;
      const key = normalizeText(label);
      const curr = map.get(key);
      if (curr) {
        curr.count += 1;
      } else {
        map.set(key, { label, count: 1, direction: r.amountCents >= 0 ? "in" : "out" });
      }
    }
    return [...map.values()]
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "pt-BR"))
      .slice(0, 30);
  }, [pendingRows]);

  const filteredRules = useMemo(() => {
    const q = normalizeText(search);
    return x.rules.filter((r) => {
      if (statusFilter === "active" && !r.is_active) return false;
      if (statusFilter === "inactive" && r.is_active) return false;
      if (!q) return true;
      const cat = r.set_category_id ? (categoryById.get(r.set_category_id)?.name ?? "") : "";
      const hay = normalizeText(
        `${r.name} ${r.pattern ?? ""} ${r.institution_name ?? ""} ${cat} ${r.set_reference ?? ""}`,
      );
      return hay.includes(q);
    });
  }, [x.rules, search, statusFilter, categoryById]);

  const liveMatchCount = useMemo(() => {
    if (view !== "editor") return 0;
    const minVal = parseOptionalNumber(form.min_amount);
    const maxVal = parseOptionalNumber(form.max_amount);
    if (Number.isNaN(minVal) || Number.isNaN(maxVal)) return 0;
    const draft: RuleLike = {
      id: form.id ?? "draft",
      name: form.name || "Regra",
      priority: Number(form.priority) || 100,
      is_active: true,
      match_type: form.match_type,
      pattern: form.pattern.trim() || null,
      institution_name: form.institution_name.trim() || null,
      bank_account_id: form.bank_account_id || null,
      direction: form.direction || null,
      min_amount: minVal,
      max_amount: maxVal,
      set_contact_id: form.set_contact_id || null,
      set_category_id: form.set_category_id || "preview_placeholder",
      set_reference: form.set_reference.trim() || null,
    };
    return pendingRows.filter((row) =>
      matchesClassificationRule(
        draft,
        {
          bank_account_id: row.bankTxn.bank_account_id,
          description: row.description,
          reference: row.reference,
          amount: row.bankTxn.amount,
        },
        bank,
      ),
    ).length;
  }, [view, form, pendingRows, bank]);

  const handleSaveRule = async (andPreview: boolean) => {
    const name = form.name.trim();
    if (!name) {
      toast.error("Informe um nome para a regra.");
      return;
    }
    const minVal = parseOptionalNumber(form.min_amount);
    const maxVal = parseOptionalNumber(form.max_amount);
    if (Number.isNaN(minVal) || Number.isNaN(maxVal)) {
      toast.error("Informe valores válidos para mínimo e máximo.");
      return;
    }
    if (minVal !== null && maxVal !== null && minVal > maxVal) {
      toast.error("O valor mínimo não pode ser maior que o valor máximo.");
      return;
    }
    if (!form.set_category_id && !form.set_contact_id && !form.set_reference.trim()) {
      toast.error("Defina pelo menos uma ação para a regra (categoria, contato ou referência).");
      return;
    }
    if (andPreview && !form.set_category_id) {
      toast.error("Selecione uma categoria para aplicar e contabilizar automaticamente.");
      return;
    }
    if (
      !form.pattern.trim() &&
      !form.institution_name.trim() &&
      !form.bank_account_id &&
      !form.direction &&
      minVal === null &&
      maxVal === null
    ) {
      toast.error("Defina pelo menos um critério de correspondência para a regra.");
      return;
    }

    const wasNew = !form.id;
    let savedRule: ClassificationRuleRecord | null = null;
    const status = await x.run(
      async () => {
        const { saveClassificationRule } = await import("@/integrations/firebase/accounting-db");
        savedRule = await saveClassificationRule(x.e, x.u, form.id, {
          name,
          priority: Math.max(1, Math.min(10000, Math.trunc(Number(form.priority) || 100))),
          is_active: form.is_active,
          match_type: form.match_type,
          pattern: form.pattern.trim() || null,
          institution_name: form.institution_name.trim() || null,
          bank_account_id: form.bank_account_id || null,
          direction: form.direction || null,
          min_amount: minVal,
          max_amount: maxVal,
          set_contact_id: form.set_contact_id || null,
          set_category_id: form.set_category_id || null,
          set_reference: form.set_reference.trim() || null,
        });
        upsertRuleInCache<ClassificationRuleRecord>(
          queryClient,
          financeiroKeys.rules(x.e),
          savedRule,
          { uid: x.u, entityId: x.e, kind: "rules" },
        );
        return {
          status: "done" as const,
          message: wasNew ? "Regra criada com sucesso." : "Regra atualizada com sucesso.",
        };
      },
      wasNew ? "Regra criada com sucesso." : "Regra atualizada com sucesso.",
      { skipInvalidation: true },
    );

    if (status === "done" && savedRule) {
      if (onRuleSaved && (wasNew || andPreview)) {
        onClose();
        onRuleSaved(savedRule, { wasNew, requestedApply: andPreview });
      } else if (andPreview) {
        onClose();
        onRequestPreview((savedRule as ClassificationRuleRecord).id);
      } else {
        setView("list");
      }
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !x.busy) onClose();
        }}
      >
        <DialogContent className="sm:max-w-3xl max-h-[88vh] flex flex-col">
          <DialogHeader>
            <DialogTitle>
              {view === "editor"
                ? form.id
                  ? "Editar regra de classificação"
                  : "Nova regra de classificação"
                : "Regras de classificação"}
            </DialogTitle>
            <DialogDescription>
              {view === "editor"
                ? `Configure critérios para classificar, contabilizar e conciliar movimentos pendentes em ${bankDisplayName}.`
                : `${x.rules.length} regra(s) cadastrada(s) · Aplique regras com prévia de confirmação antes de contabilizar.`}
            </DialogDescription>
          </DialogHeader>

          {view === "list" ? (
            <div className="flex-1 overflow-hidden flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="search"
                  placeholder="Buscar por nome, texto ou categoria..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="max-w-xs h-8 text-xs"
                />
                <div className="inline-flex rounded-md border p-0.5 text-xs">
                  {(
                    [
                      ["all", "Todas"],
                      ["active", "Ativas"],
                      ["inactive", "Inativas"],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`px-2.5 py-1 rounded-sm transition-colors ${
                        statusFilter === val
                          ? "bg-primary text-primary-foreground font-medium"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                      onClick={() => setStatusFilter(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="ml-auto flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={x.busy || !x.canEdit || pendingRows.length === 0}
                    onClick={() => {
                      onClose();
                      onRequestPreview(null);
                    }}
                  >
                    Prévia de todas as ativas
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={x.busy || !x.canEdit}
                    onClick={() => {
                      setForm(buildEmptyRuleSeed(bank));
                      setView("editor");
                    }}
                  >
                    Nova regra
                  </Button>
                </div>
              </div>

              <div className="flex-1 overflow-auto border rounded-md divide-y">
                {filteredRules.length === 0 ? (
                  <div className="p-6 text-center text-xs text-muted-foreground">
                    Nenhuma regra encontrada. Crie uma nova regra ou clique em “Regra” em qualquer
                    movimento do extrato.
                  </div>
                ) : (
                  filteredRules.map((rule) => {
                    const cat = rule.set_category_id
                      ? categoryById.get(rule.set_category_id)
                      : null;
                    const acc = cat ? x.accountById.get(cat.ledger_account_id) : null;
                    const ruleBank = rule.bank_account_id
                      ? bankById.get(rule.bank_account_id)
                      : null;
                    const matchTypeLabel =
                      rule.match_type === "equals"
                        ? "Igual a"
                        : rule.match_type === "starts_with"
                          ? "Começa com"
                          : "Contém";

                    return (
                      <div
                        key={rule.id}
                        className="p-3 flex flex-wrap items-start justify-between gap-3 text-xs"
                      >
                        <div className="space-y-1 min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-foreground">{rule.name}</span>
                            <span className="text-[11px] tabular-nums text-muted-foreground">
                              Prioridade {rule.priority}
                            </span>
                            {!rule.is_active && (
                              <span className="text-[11px] text-amber-700 dark:text-amber-400 font-medium">
                                Inativa
                              </span>
                            )}
                          </div>
                          <div className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5">
                            {rule.pattern && (
                              <span>
                                {matchTypeLabel}:{" "}
                                <strong className="text-foreground">{rule.pattern}</strong>
                              </span>
                            )}
                            {ruleBank && (
                              <span>
                                Conta: {getBankLedgerDisplayName(ruleBank, x.accountById)}
                              </span>
                            )}
                            {rule.institution_name && (
                              <span>Instituição: {rule.institution_name}</span>
                            )}
                            {rule.direction && (
                              <span>Sinal: {rule.direction === "in" ? "Entrada" : "Saída"}</span>
                            )}
                            {(rule.min_amount !== null || rule.max_amount !== null) && (
                              <span className="tabular-nums">
                                Valor:{" "}
                                {rule.min_amount !== null
                                  ? `mín. ${money(Math.round(rule.min_amount * 100))}`
                                  : ""}
                                {rule.min_amount !== null && rule.max_amount !== null ? " · " : ""}
                                {rule.max_amount !== null
                                  ? `máx. ${money(Math.round(rule.max_amount * 100))}`
                                  : ""}
                              </span>
                            )}
                          </div>
                          <div className="text-foreground">
                            Destino:{" "}
                            {cat ? (
                              <>
                                <span className="font-medium">{cat.name}</span>
                                {acc && (
                                  <span className="text-muted-foreground">
                                    {" "}
                                    ({acc.code} {acc.description})
                                  </span>
                                )}
                              </>
                            ) : (
                              <span className="text-amber-700 dark:text-amber-400">
                                Sem categoria definida
                              </span>
                            )}
                            {rule.set_reference && (
                              <span className="text-muted-foreground">
                                {" "}
                                · Ref: {rule.set_reference}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={x.busy || !x.canEdit || !cat || pendingRows.length === 0}
                            onClick={() => {
                              onClose();
                              onRequestPreview(rule.id);
                            }}
                          >
                            Prévia
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={x.busy || !x.canEdit}
                            onClick={() => {
                              setForm(buildRuleSeedFromExisting(rule));
                              setView("editor");
                            }}
                          >
                            Editar
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={x.busy || !x.canEdit}
                            onClick={() =>
                              void x.run(
                                async () => {
                                  const { toggleClassificationRuleActive } =
                                    await import("@/integrations/firebase/accounting-db");
                                  const nextActive = !rule.is_active;
                                  await toggleClassificationRuleActive(x.e, rule.id, nextActive);
                                  upsertRuleInCache<ClassificationRuleRecord>(
                                    queryClient,
                                    financeiroKeys.rules(x.e),
                                    { ...rule, is_active: nextActive },
                                    { uid: x.u, entityId: x.e, kind: "rules" },
                                  );
                                },
                                rule.is_active ? "Regra desativada." : "Regra reativada.",
                                { skipInvalidation: true },
                              )
                            }
                          >
                            {rule.is_active ? "Desativar" : "Ativar"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                            disabled={x.busy || !x.canEdit}
                            onClick={() => setDeleteTarget(rule)}
                          >
                            Excluir
                          </Button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>
                  Fechar
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <div className="flex-1 overflow-auto space-y-4 pr-1 text-xs">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2 space-y-1">
                  <Label htmlFor="rule-name">Nome da regra</Label>
                  <Input
                    id="rule-name"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Ex.: Tarifa bancária / Assinatura software"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rule-priority">Prioridade (menor primeiro)</Label>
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

              <div className="rounded-md border p-3 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-foreground">
                    Critérios de correspondência
                  </span>
                  {uniqueHistories.length > 0 && (
                    <button
                      type="button"
                      className="text-xs underline text-muted-foreground hover:text-foreground"
                      onClick={() => setShowHistoryPicker((v) => !v)}
                    >
                      {showHistoryPicker
                        ? "Ocultar históricos do extrato"
                        : "Escolher texto do extrato"}
                    </button>
                  )}
                </div>

                {showHistoryPicker && (
                  <div className="max-h-32 overflow-auto rounded border bg-muted/20 p-2 space-y-1">
                    {uniqueHistories.map((h) => (
                      <button
                        key={h.label}
                        type="button"
                        className="w-full text-left px-2 py-1 rounded hover:bg-muted flex items-center justify-between gap-2"
                        onClick={() => {
                          setForm((prev) => ({
                            ...prev,
                            pattern: h.label.slice(0, 120),
                            name: prev.name || h.label.slice(0, 60),
                            direction: prev.direction || h.direction,
                          }));
                          setShowHistoryPicker(false);
                        }}
                      >
                        <span className="truncate">{h.label}</span>
                        <span className="tabular-nums text-muted-foreground shrink-0">
                          {h.count}×
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="rule-match-type">Correspondência</Label>
                    <select
                      id="rule-match-type"
                      className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                      value={form.match_type}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          match_type: e.target.value as RuleEditorSeed["match_type"],
                        })
                      }
                    >
                      <option value="contains">Contém texto</option>
                      <option value="starts_with">Começa com</option>
                      <option value="equals">Igual ao histórico</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2 space-y-1">
                    <Label htmlFor="rule-pattern">Texto do histórico</Label>
                    <Input
                      id="rule-pattern"
                      value={form.pattern}
                      onChange={(e) => setForm({ ...form, pattern: e.target.value })}
                      placeholder="Trecho do histórico do extrato"
                    />
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-4">
                  <div className="space-y-1">
                    <Label htmlFor="rule-bank">Conta bancária</Label>
                    <select
                      id="rule-bank"
                      className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                      value={form.bank_account_id}
                      onChange={(e) => setForm({ ...form, bank_account_id: e.target.value })}
                    >
                      <option value="">Qualquer conta</option>
                      {x.banks.map((b) => (
                        <option key={b.id} value={b.id}>
                          {getBankSelectorLabel(b, x.accountById)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="rule-direction">Sinal</Label>
                    <select
                      id="rule-direction"
                      className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                      value={form.direction}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          direction: e.target.value as RuleEditorSeed["direction"],
                        })
                      }
                    >
                      <option value="">Entradas e saídas</option>
                      <option value="in">Somente entradas (+)</option>
                      <option value="out">Somente saídas (−)</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="rule-min">Valor mínimo</Label>
                    <Input
                      id="rule-min"
                      value={form.min_amount}
                      onChange={(e) => setForm({ ...form, min_amount: e.target.value })}
                      placeholder="Opcional"
                    />
                  </div>
                  <div className="space-y-1">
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
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-foreground">Classificação aplicada</span>
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="rule-category">Categoria (conta contábil)</Label>
                    <CategoryPicker
                      id="rule-category"
                      categories={activeCategories}
                      accounts={x.accounts}
                      entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                      value={form.set_category_id}
                      onValueChange={(nextId) => setForm({ ...form, set_category_id: nextId })}
                      placeholder="Selecione uma categoria"
                      size="sm"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="rule-contact">Contato (opcional)</Label>
                    <select
                      id="rule-contact"
                      className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                      value={form.set_contact_id}
                      onChange={(e) => setForm({ ...form, set_contact_id: e.target.value })}
                    >
                      <option value="">Nenhum</option>
                      {activeContacts.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.display_name || c.legal_name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="rule-reference">Referência (aceita MM/AAAA)</Label>
                    <Input
                      id="rule-reference"
                      value={form.set_reference}
                      onChange={(e) => setForm({ ...form, set_reference: e.target.value })}
                      placeholder="Ex.: Tarifa MM/AAAA"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-muted-foreground">
                  <label className="inline-flex items-center gap-2 text-foreground">
                    <input
                      type="checkbox"
                      checked={form.is_active}
                      onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
                    />
                    Regra ativa
                  </label>
                  <span className="tabular-nums">
                    Corresponde a <strong className="text-foreground">{liveMatchCount}</strong>{" "}
                    pendente(s) no período atual de {bankDisplayName}
                  </span>
                </div>
              </div>

              <DialogFooter className="gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={x.busy}
                  onClick={() => setView("list")}
                >
                  Voltar à lista
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={x.busy || !x.canEdit}
                  onClick={() => void handleSaveRule(false)}
                >
                  Salvar regra
                </Button>
                <Button
                  type="button"
                  disabled={x.busy || !x.canEdit || !form.set_category_id}
                  onClick={() => void handleSaveRule(true)}
                >
                  {liveMatchCount > 0
                    ? `Salvar e enfileirar (${liveMatchCount})`
                    : "Salvar e enfileirar casados"}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Excluir regra de classificação"
        description={
          deleteTarget
            ? `Excluir definitivamente a regra "${deleteTarget.name}"? Movimentos já classificados não serão alterados.`
            : ""
        }
        confirmLabel="Excluir regra"
        destructive
        busy={x.busy}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget;
          if (!target) return;
          setDeleteTarget(null);
          void x.run(
            async () => {
              const { deleteClassificationRule } =
                await import("@/integrations/firebase/accounting-db");
              await deleteClassificationRule(x.e, target.id);
              removeRuleFromCache<ClassificationRuleRecord>(
                queryClient,
                financeiroKeys.rules(x.e),
                target.id,
                { uid: x.u, entityId: x.e, kind: "rules" },
              );
            },
            "Regra excluída.",
            { skipInvalidation: true },
          );
        }}
      />
    </>
  );
}

export interface RulePreviewDialogProps {
  open: boolean;
  bankName: string;
  preview: RuleApplicationPreview | null;
  ruleLabel: string;
  selectionScoped?: boolean | undefined;
  busy: boolean;
  progress: BatchClassifyProgress | null;
  onClose: () => void;
  onConfirm: (selectedBankTxnIds: string[]) => void;
}

const PREVIEW_INITIAL_VISIBLE = 100;

export function RulePreviewDialog({
  open,
  bankName,
  preview,
  ruleLabel,
  selectionScoped = false,
  busy,
  progress,
  onClose,
  onConfirm,
}: RulePreviewDialogProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(PREVIEW_INITIAL_VISIBLE);

  useEffect(() => {
    if (open && preview) {
      setSelectedIds(preview.eligibleItems.map((i) => i.row.bankTxn.id));
      setVisibleLimit(PREVIEW_INITIAL_VISIBLE);
    }
  }, [open, preview]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedTotalAbsCents = useMemo(() => {
    if (!preview) return 0;
    return preview.eligibleItems
      .filter((i) => selectedSet.has(i.row.bankTxn.id))
      .reduce((acc, i) => acc + Math.abs(i.row.amountCents), 0);
  }, [preview, selectedSet]);

  const visibleItems = useMemo(
    () => (preview ? preview.items.slice(0, visibleLimit) : []),
    [preview, visibleLimit],
  );
  const remainingCount = preview ? Math.max(0, preview.items.length - visibleItems.length) : 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-3xl max-h-[88vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Prévia de aplicação de regras — {bankName}</DialogTitle>
          <DialogDescription>
            {ruleLabel} · Revise os itens encontrados. Ao confirmar, cada item selecionado será
            classificado, contabilizado e marcado como conciliado.
          </DialogDescription>
        </DialogHeader>

        {preview && (
          <div className="flex-1 overflow-hidden flex flex-col gap-3 text-xs">
            <div className="grid gap-2 sm:grid-cols-3">
              <div className="rounded border p-2.5">
                <div className="text-muted-foreground">Selecionados para contabilizar</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">
                  {selectedIds.length} de {preview.eligibleCount}
                </div>
              </div>
              <div className="rounded border p-2.5">
                <div className="text-muted-foreground">Volume selecionado</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">
                  {money(selectedTotalAbsCents)}
                </div>
              </div>
              <div className="rounded border p-2.5">
                <div className="text-muted-foreground">Bloqueados / ignorados</div>
                <div className="mt-0.5 text-base font-semibold tabular-nums">
                  {preview.blockedCount}
                </div>
              </div>
            </div>

            {progress && (
              <div className="rounded border bg-muted/20 p-2.5 space-y-1">
                <div className="flex justify-between">
                  <span className="font-medium">{progress.label}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {progress.total > 0
                      ? `${Math.min(100, Math.round((progress.current / progress.total) * 100))}%`
                      : ""}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full bg-primary transition-all duration-150"
                    style={{
                      width: `${progress.total > 0 ? Math.min(100, Math.round((progress.current / progress.total) * 100)) : 0}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {preview.unmatchedCount > 0 && preview.items.length > 0 && (
              <div
                role="status"
                className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
              >
                <strong>{preview.unmatchedCount}</strong>{" "}
                {selectionScoped
                  ? preview.unmatchedCount === 1
                    ? "item marcado não correspondeu a nenhuma regra ativa e permanecerá sem alteração."
                    : "itens marcados não corresponderam a nenhuma regra ativa e permanecerão sem alteração."
                  : preview.unmatchedCount === 1
                    ? "item pendente não correspondeu a nenhuma regra ativa e permanecerá pendente."
                    : "itens pendentes não corresponderam a nenhuma regra ativa e permanecerão pendentes."}
              </div>
            )}

            {preview.eligibleCount > 1 && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="tabular-nums">
                  Exibindo {visibleItems.length} de {preview.items.length} item(ns) encontrado(s)
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy || selectedIds.length === preview.eligibleCount}
                    className="underline hover:text-foreground disabled:opacity-40"
                    onClick={() =>
                      setSelectedIds(preview.eligibleItems.map((i) => i.row.bankTxn.id))
                    }
                  >
                    Marcar todos ({preview.eligibleCount})
                  </button>
                  <button
                    type="button"
                    disabled={busy || selectedIds.length === 0}
                    className="underline hover:text-foreground disabled:opacity-40"
                    onClick={() => setSelectedIds([])}
                  >
                    Desmarcar todos
                  </button>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-auto border rounded-md divide-y">
              {preview.items.length === 0 ? (
                <div className="p-6 text-center text-muted-foreground">
                  {selectionScoped
                    ? `Nenhum dos ${preview.evaluatedCount} item(ns) marcado(s) corresponde às regras ativas.`
                    : preview.evaluatedCount > 0
                      ? `Nenhum dos ${preview.evaluatedCount} item(ns) pendente(s) neste período corresponde às regras selecionadas.`
                      : "Nenhum movimento pendente neste período para avaliar."}
                </div>
              ) : (
                <>
                  {visibleItems.map((item) => {
                    const id = item.row.bankTxn.id;
                    const checked = selectedSet.has(id);
                    return (
                      <label
                        key={id}
                        className={`p-2.5 flex items-start gap-2.5 ${
                          item.eligible
                            ? "cursor-pointer hover:bg-muted/20"
                            : "bg-muted/10 opacity-80"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          disabled={!item.eligible || busy}
                          checked={checked}
                          onChange={(e) =>
                            setSelectedIds((prev) =>
                              e.target.checked ? [...prev, id] : prev.filter((v) => v !== id),
                            )
                          }
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium truncate">
                              {formatDate(item.row.bankTxn.txn_date)} · {item.row.description}
                            </span>
                            <span className="font-semibold tabular-nums shrink-0">
                              {money(item.row.amountCents)}
                            </span>
                          </div>
                          <div className="text-muted-foreground">
                            Regra: <strong className="text-foreground">{item.rule.name}</strong>
                            {item.categoryName && (
                              <>
                                {" "}
                                → <strong className="text-foreground">{item.categoryName}</strong>
                                {item.ledgerAccountLabel && ` (${item.ledgerAccountLabel})`}
                              </>
                            )}
                            {item.reference && ` · Ref: ${item.reference}`}
                          </div>
                          {item.blockedReason && (
                            <div className="text-amber-700 dark:text-amber-400">
                              Bloqueado: {item.blockedReason}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                  {remainingCount > 0 && (
                    <div className="flex items-center justify-center gap-3 bg-muted/15 p-2.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => setVisibleLimit((v) => v + 100)}
                      >
                        Mostrar mais ({Math.min(100, remainingCount)})
                      </Button>
                      {remainingCount > 100 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 text-xs"
                          onClick={() => setVisibleLimit(preview.items.length)}
                        >
                          Mostrar todos ({preview.items.length})
                        </Button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                Cancelar
              </Button>
              <Button
                type="button"
                disabled={busy || selectedIds.length === 0}
                onClick={() => onConfirm(selectedIds)}
              >
                {busy ? "Enfileirando..." : `Adicionar à fila (${selectedIds.length})`}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
