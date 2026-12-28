import { useEffect, useMemo, useState } from "react";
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
import { validateSplits, type FinancialSplitLike } from "@/lib/accounting";
import { formatDate, parseMoneyInput } from "@/lib/format";
import { iso } from "@/lib/books";
import { cents } from "@/lib/posting";
import type {
  BankTransferPairCandidate,
  BulkUnreconcileMode,
  BulkUnreconcilePlan,
  ReconciliationStatementRow,
} from "@/lib/reconciliation-classify";
import type { BulkUnreconcileProgress } from "@/integrations/firebase/reconciliation-classify";
import type { BankAccountRecord } from "@/integrations/firebase/db";
import type { FinancialTransactionRecord } from "@/integrations/firebase/accounting-db";
import { keys } from "@/hooks/use-cadastros";
import { clearCatalogCache } from "@/lib/catalog-cache";
import { getBankLedgerDisplayName } from "@/lib/bank-display";
import { AccountCombobox } from "@/components/account-combobox";
import { CategoryPicker } from "@/components/category-picker";
import { money, type Books } from "./shared";

// ---------------------------------------------------------------------------
// 1. Quick Category Dialog (+ Generate Default Categories from Chart of Accounts)
// ---------------------------------------------------------------------------

export interface QuickCategoryDialogProps {
  open: boolean;
  x: Books;
  onClose: () => void;
  onCreated: (categoryId: string) => void;
}

export function QuickCategoryDialog({ open, x, onClose, onCreated }: QuickCategoryDialogProps) {
  const [name, setName] = useState("");
  const [ledgerAccountId, setLedgerAccountId] = useState("");

  useEffect(() => {
    if (open) {
      setName("");
      setLedgerAccountId("");
    }
  }, [open]);

  const analyticAccounts = useMemo(
    () =>
      x.accounts
        .filter((a) => a.account_type === "analytic" && a.is_active)
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
    [x.accounts],
  );

  const uncategorizedResultAccounts = useMemo(() => {
    const usedIds = new Set(x.categories.map((c) => c.ledger_account_id));
    return analyticAccounts.filter(
      (a) => (a.nature === 3 || a.nature === 4 || a.nature === 5) && !usedIds.has(a.id),
    );
  }, [analyticAccounts, x.categories]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      toast.error("Informe o nome da categoria.");
      return;
    }
    if (!ledgerAccountId) {
      toast.error("Selecione a conta contábil analítica.");
      return;
    }

    let createdId = "";
    const status = await x.run(
      async () => {
        const { saveCategory } = await import("@/integrations/firebase/db");
        createdId = await saveCategory(x.e, x.u, null, {
          name: cleanName,
          ledger_account_id: ledgerAccountId,
          is_active: true,
        });
        clearCatalogCache(x.u, x.e, "categories");
        return {
          status: "done" as const,
          message: `Categoria "${cleanName}" criada com sucesso.`,
        };
      },
      "Categoria criada",
      { invalidate: [keys.categories(x.e)] },
    );

    if (status === "done" && createdId) {
      onCreated(createdId);
      onClose();
    }
  };

  const handleGenerateDefaults = () => {
    if (uncategorizedResultAccounts.length === 0) return;
    void x.run(
      async () => {
        const { saveCategory } = await import("@/integrations/firebase/db");
        let created = 0;
        for (const acc of uncategorizedResultAccounts) {
          await saveCategory(x.e, x.u, null, {
            name: acc.description,
            ledger_account_id: acc.id,
            is_active: true,
          });
          created += 1;
        }
        clearCatalogCache(x.u, x.e, "categories");
        onClose();
        return {
          status: "done" as const,
          message: `${created} categoria(s) padrão gerada(s) a partir do Plano de Contas.`,
        };
      },
      "Categorias padrão geradas",
      { invalidate: [keys.categories(x.e)] },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !x.busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Nova categoria financeira</DialogTitle>
          <DialogDescription>
            Toda categoria aponta para uma conta analítica do Plano de Contas usada na
            contabilização imediata.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <div className="space-y-1">
            <Label htmlFor="quick-cat-name">Nome da categoria</Label>
            <Input
              id="quick-cat-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ex.: Tarifas Bancárias, Energia Elétrica, Vendas..."
              autoFocus
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="quick-cat-account">Conta contábil analítica</Label>
            <AccountCombobox
              id="quick-cat-account"
              accounts={analyticAccounts}
              allAccountsOverride={x.accounts}
              entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
              value={ledgerAccountId}
              onValueChange={(nextId) => {
                setLedgerAccountId(nextId);
                if (!name.trim()) {
                  const chosen = analyticAccounts.find((a) => a.id === nextId);
                  if (chosen) setName(chosen.description);
                }
              }}
              onAccountCreated={(created) => {
                if (!name.trim()) setName(created.description);
              }}
              placeholder="Selecione a conta contábil..."
              size="sm"
            />
          </div>

          {uncategorizedResultAccounts.length > 0 && (
            <div className="rounded-md border bg-muted/20 p-2.5 flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                Há {uncategorizedResultAccounts.length} conta(s) de resultado sem categoria
                vinculada.
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs shrink-0"
                disabled={x.busy || !x.canEdit}
                onClick={handleGenerateDefaults}
              >
                Gerar padrão
              </Button>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={x.busy} onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={x.busy || !x.canEdit}>
              {x.busy ? "Salvando..." : "Criar categoria"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 2. Split / Rateio Dialog (classifies + posts + reconciles)
// ---------------------------------------------------------------------------

interface SplitDraftLine {
  key: string;
  category_id: string;
  contact_id: string;
  reference: string;
  amount: string;
}

export interface SplitStatementDialogProps {
  open: boolean;
  x: Books;
  row: ReconciliationStatementRow | null;
  onClose: () => void;
  onOpenQuickCategory?: ((onCreated: (categoryId: string) => void) => void) | undefined;
  onConfirm: (row: ReconciliationStatementRow, splits: FinancialSplitLike[]) => void;
}

export function SplitStatementDialog({
  open,
  x,
  row,
  onClose,
  onConfirm,
}: SplitStatementDialogProps) {
  const [lines, setLines] = useState<SplitDraftLine[]>([]);

  useEffect(() => {
    if (open && row) {
      if (row.splits.length >= 2) {
        setLines(
          row.splits.map((s, i) => ({
            key: `spl_${i}_${s.id}`,
            category_id: s.category_id,
            contact_id: s.contact_id ?? "",
            reference: s.reference ?? "",
            amount: money(cents(s.amount)),
          })),
        );
      } else {
        const half = Math.floor(Math.abs(row.amountCents) / 2);
        const rest = Math.abs(row.amountCents) - half;
        setLines([
          {
            key: "spl_0",
            category_id: row.categoryId ?? "",
            contact_id: row.contactId ?? "",
            reference: row.reference ?? "",
            amount: money(half),
          },
          {
            key: "spl_1",
            category_id: "",
            contact_id: "",
            reference: "",
            amount: money(rest),
          },
        ]);
      }
    }
  }, [open, row]);

  const activeCategories = useMemo(
    () =>
      x.categories.filter((c) => c.is_active).sort((a, b) => a.name.localeCompare(b.name, "pt-BR")),
    [x.categories],
  );
  const activeContacts = useMemo(
    () =>
      x.contacts
        .filter((c) => c.is_active)
        .sort((a, b) =>
          (a.display_name || a.legal_name).localeCompare(b.display_name || b.legal_name, "pt-BR"),
        ),
    [x.contacts],
  );

  const parsedSplits = useMemo<FinancialSplitLike[]>(() => {
    return lines.map((l) => {
      const p = parseMoneyInput(l.amount);
      return {
        category_id: l.category_id,
        contact_id: l.contact_id || null,
        reference: l.reference.trim() || null,
        amount: p ? Math.abs(Number(p)) : 0,
      };
    });
  }, [lines]);

  const check = useMemo(
    () => (row ? validateSplits(row.bankTxn.amount, parsedSplits) : null),
    [row, parsedSplits],
  );

  if (!row || !check) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !x.busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-2xl max-h-[88vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Ratear movimento entre categorias</DialogTitle>
          <DialogDescription>
            {formatDate(row.bankTxn.txn_date)} · {row.description} · Total:{" "}
            {money(Math.abs(row.amountCents))}. Ao confirmar, o lançamento composto será
            contabilizado e conciliado.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto space-y-2.5 text-xs pr-1">
          {lines.map((line, idx) => (
            <div
              key={line.key}
              className="rounded-md border p-2.5 grid gap-2 sm:grid-cols-12 items-end"
            >
              <div className="sm:col-span-4 space-y-1">
                <Label>Categoria #{idx + 1}</Label>
                <CategoryPicker
                  categories={activeCategories}
                  accounts={x.accounts}
                  entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                  value={line.category_id}
                  onValueChange={(nextId) =>
                    setLines((prev) =>
                      prev.map((item) =>
                        item.key === line.key ? { ...item, category_id: nextId } : item,
                      ),
                    )
                  }
                  placeholder="Selecione"
                  size="sm"
                />
              </div>

              <div className="sm:col-span-3 space-y-1">
                <Label>Contato</Label>
                <select
                  className="w-full h-8 rounded-md border bg-background px-2 text-xs"
                  value={line.contact_id}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((item) =>
                        item.key === line.key ? { ...item, contact_id: e.target.value } : item,
                      ),
                    )
                  }
                >
                  <option value="">Opcional</option>
                  {activeContacts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.display_name || c.legal_name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-2 space-y-1">
                <Label>Referência</Label>
                <Input
                  className="h-8 text-xs"
                  value={line.reference}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((item) =>
                        item.key === line.key ? { ...item, reference: e.target.value } : item,
                      ),
                    )
                  }
                  placeholder="Opcional"
                />
              </div>

              <div className="sm:col-span-2 space-y-1">
                <Label>Valor</Label>
                <Input
                  className="h-8 text-xs tabular-nums"
                  value={line.amount}
                  onChange={(e) =>
                    setLines((prev) =>
                      prev.map((item) =>
                        item.key === line.key ? { ...item, amount: e.target.value } : item,
                      ),
                    )
                  }
                />
              </div>

              <div className="sm:col-span-1 flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2"
                  disabled={lines.length <= 2 || x.busy}
                  onClick={() => setLines((prev) => prev.filter((item) => item.key !== line.key))}
                >
                  ×
                </Button>
              </div>
            </div>
          ))}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={x.busy}
              onClick={() =>
                setLines((prev) => [
                  ...prev,
                  {
                    key: `spl_${Date.now()}_${prev.length}`,
                    category_id: "",
                    contact_id: "",
                    reference: "",
                    amount: check.remaining > 0 ? money(cents(check.remaining)) : "",
                  },
                ])
              }
            >
              + Adicionar linha
            </Button>

            <div className="tabular-nums text-right">
              <span>Alocado: {money(cents(check.allocated))}</span> ·{" "}
              <span
                className={
                  check.remaining === 0
                    ? "text-emerald-700 dark:text-emerald-400 font-semibold"
                    : "text-destructive font-semibold"
                }
              >
                Diferença: {money(cents(check.remaining))}
              </span>
            </div>
          </div>

          {!check.valid && check.error && <p className="text-destructive">{check.error}</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={x.busy} onClick={onClose}>
            Cancelar
          </Button>
          <Button
            type="button"
            disabled={x.busy || !x.canEdit || !check.valid}
            onClick={() => onConfirm(row, parsedSplits)}
          >
            {x.busy ? "Contabilizando..." : "Ratear, contabilizar e conciliar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 3. Own-Account Transfers Dialog
// ---------------------------------------------------------------------------

export interface TransfersDialogProps {
  open: boolean;
  pairs: readonly BankTransferPairCandidate[];
  accountsById: Books["accountById"];
  busy: boolean;
  canEdit: boolean;
  onClose: () => void;
  onConfirmPair: (pair: BankTransferPairCandidate) => void;
  onConfirmAll: (pairs: readonly BankTransferPairCandidate[]) => void;
}

export function TransfersDialog({
  open,
  pairs,
  accountsById,
  busy,
  canEdit,
  onClose,
  onConfirmPair,
  onConfirmAll,
}: TransfersDialogProps) {
  const eligible = useMemo(() => pairs.filter((p) => !p.closedReason), [pairs]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-3xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Transferências entre contas próprias</DialogTitle>
          <DialogDescription>
            Pares detectados automaticamente entre bancos diferentes com o mesmo valor em até 2
            dias. Ao confirmar, o lançamento de transferência é contabilizado e os dois lados do
            extrato são conciliados.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto border rounded-md divide-y text-xs">
          {pairs.length === 0 ? (
            <div className="p-6 text-center text-muted-foreground">
              Nenhuma transferência entre contas próprias pendente detectada neste período.
            </div>
          ) : (
            pairs.map((pair) => (
              <div key={pair.key} className="p-3 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-foreground">
                      {getBankLedgerDisplayName(pair.outgoingBank, accountsById)} →{" "}
                      {getBankLedgerDisplayName(pair.incomingBank, accountsById)}
                    </span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {money(pair.amountCents)}
                    </span>
                    {pair.daysDiff > 0 && (
                      <span className="text-muted-foreground">
                        ({pair.daysDiff} dia(s) de diferença — usa conta de trânsito)
                      </span>
                    )}
                  </div>
                  <div className="text-muted-foreground">
                    Saída: {formatDate(pair.outgoing.txn_date)} · {pair.outgoing.description}
                  </div>
                  <div className="text-muted-foreground">
                    Entrada: {formatDate(pair.incoming.txn_date)} · {pair.incoming.description}
                  </div>
                  {pair.closedReason && (
                    <div className="text-amber-700 dark:text-amber-400">
                      Bloqueado: {pair.closedReason}
                    </div>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || !canEdit || Boolean(pair.closedReason)}
                  onClick={() => onConfirmPair(pair)}
                >
                  Confirmar e conciliar
                </Button>
              </div>
            ))
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Fechar
          </Button>
          {eligible.length > 1 && (
            <Button
              type="button"
              disabled={busy || !canEdit}
              onClick={() => onConfirmAll(eligible)}
            >
              Confirmar todas ({eligible.length})
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 4. Edit Statement Details Dialog (competência, descrição, contato, ref, notas)
// ---------------------------------------------------------------------------

export interface EditStatementDetailsDialogProps {
  open: boolean;
  x: Books;
  row: ReconciliationStatementRow | null;
  onClose: () => void;
  onSave: (input: {
    row: ReconciliationStatementRow;
    competenceDate: string;
    description: string;
    contactId: string | null;
    reference: string | null;
    notes: string | null;
  }) => void;
}

export function EditStatementDetailsDialog({
  open,
  x,
  row,
  onClose,
  onSave,
}: EditStatementDetailsDialogProps) {
  const [competenceDate, setCompetenceDate] = useState("");
  const [description, setDescription] = useState("");
  const [contactId, setContactId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    if (open && row) {
      setCompetenceDate(row.competenceDate);
      setDescription(row.description);
      setContactId(row.contactId ?? "");
      setReference(row.reference ?? "");
      setNotes(row.notes ?? "");
    }
  }, [open, row]);

  const activeContacts = useMemo(
    () =>
      x.contacts
        .filter((c) => c.is_active)
        .sort((a, b) =>
          (a.display_name || a.legal_name).localeCompare(b.display_name || b.legal_name, "pt-BR"),
        ),
    [x.contacts],
  );

  if (!row) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !x.busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Detalhes do movimento do extrato</DialogTitle>
          <DialogDescription>
            Data do extrato: {formatDate(row.bankTxn.txn_date)} · Valor: {money(row.amountCents)}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3 text-xs"
          onSubmit={(e) => {
            e.preventDefault();
            if (!description.trim()) {
              toast.error("Informe a descrição do movimento.");
              return;
            }
            if (!competenceDate) {
              toast.error("Informe a data de competência.");
              return;
            }
            onSave({
              row,
              competenceDate,
              description: description.trim(),
              contactId: contactId || null,
              reference: reference.trim() || null,
              notes: notes.trim() || null,
            });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="det-desc">Descrição</Label>
            <Input
              id="det-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              required
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="det-comp">Data de competência</Label>
              <Input
                id="det-comp"
                type="date"
                value={competenceDate}
                onChange={(e) => setCompetenceDate(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="det-contact">Contato</Label>
              <select
                id="det-contact"
                className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">Nenhum</option>
                {activeContacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.display_name || c.legal_name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="det-ref">Referência</Label>
            <Input
              id="det-ref"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="Documento, NF, competência..."
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="det-notes">Observações</Label>
            <Input
              id="det-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Anotação interna opcional"
            />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" disabled={x.busy} onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={x.busy || !x.canEdit}>
              {x.busy ? "Salvando..." : "Salvar detalhes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 5. Manual Financial Movement Dialog (preserves "+ Movimento manual")
// ---------------------------------------------------------------------------

export interface ManualTransactionDialogProps {
  open: boolean;
  x: Books;
  bank: BankAccountRecord;
  onClose: () => void;
  onOpenQuickCategory?: ((onCreated: (categoryId: string) => void) => void) | undefined;
}

export function ManualTransactionDialog({ open, x, bank, onClose }: ManualTransactionDialogProps) {
  const [txnDate, setTxnDate] = useState(iso());
  const [competenceDate, setCompetenceDate] = useState(iso());
  const [direction, setDirection] = useState<"in" | "out">("out");
  const [amountText, setAmountText] = useState("");
  const [description, setDescription] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [contactId, setContactId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [postNow, setPostNow] = useState(true);

  useEffect(() => {
    if (open) {
      const d = iso();
      setTxnDate(d);
      setCompetenceDate(d);
      setDirection("out");
      setAmountText("");
      setDescription("");
      setCategoryId("");
      setContactId("");
      setReference("");
      setNotes("");
      setPostNow(true);
    }
  }, [open]);

  const activeCategories = useMemo(
    () =>
      x.categories.filter((c) => c.is_active).sort((a, b) => a.name.localeCompare(b.name, "pt-BR")),
    [x.categories],
  );
  const activeContacts = useMemo(
    () =>
      x.contacts
        .filter((c) => c.is_active)
        .sort((a, b) =>
          (a.display_name || a.legal_name).localeCompare(b.display_name || b.legal_name, "pt-BR"),
        ),
    [x.contacts],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseMoneyInput(amountText);
    const absVal = parsed ? Math.abs(Number(parsed)) : 0;
    if (!absVal || absVal <= 0) {
      toast.error("Informe um valor maior que zero.");
      return;
    }
    if (!description.trim()) {
      toast.error("Informe a descrição do movimento.");
      return;
    }
    const signedAmount = direction === "in" ? absVal : -absVal;

    const status = await x.run(async () => {
      const { createManualFinancialTransaction, postFinancialTransactionToLedger } =
        await import("@/integrations/firebase/accounting-db");

      const compDate = competenceDate || txnDate;
      const trimmedDesc = description.trim();
      const trimmedRef = reference.trim() || null;
      const trimmedNotes = notes.trim() || null;
      const createdId = await createManualFinancialTransaction(x.e, x.u, {
        bank_account_id: bank.id,
        txn_date: txnDate,
        competence_date: compDate,
        description: trimmedDesc,
        contact_id: contactId || null,
        category_id: categoryId || null,
        reference: trimmedRef,
        amount: signedAmount,
        currency: bank.currency,
        notes: trimmedNotes,
      });

      if (postNow && categoryId) {
        const nowIso = new Date().toISOString();
        const createdTxn: FinancialTransactionRecord = {
          id: createdId,
          entity_id: x.e,
          bank_transaction_id: null,
          bank_account_id: bank.id,
          txn_date: txnDate,
          competence_date: compDate,
          description: trimmedDesc,
          contact_id: contactId || null,
          category_id: categoryId,
          reference: trimmedRef,
          amount: signedAmount,
          currency: bank.currency,
          classification_status: "classified",
          accounting_status: "pending",
          reconciliation_status: "pending",
          is_transfer: false,
          transfer_pair_txn_id: null,
          journal_entry_id: null,
          has_splits: false,
          ignore_reason: null,
          notes: trimmedNotes,
          created_at: nowIso,
          updated_at: nowIso,
        };
        const catMap = new Map(x.categories.map((c) => [c.id, c]));
        await postFinancialTransactionToLedger(x.e, x.u, {
          txn: createdTxn,
          bankAccount: bank,
          categoriesById: catMap,
          accountsById: x.accountById,
          splits: [],
        });
        return {
          status: "done" as const,
          message: "Movimento manual criado e contabilizado no razão.",
        };
      }

      return {
        status: "done" as const,
        message: "Movimento manual registrado.",
      };
    });

    if (status === "done") {
      onClose();
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !x.busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            Novo movimento manual — {getBankLedgerDisplayName(bank, x.accountById)}
          </DialogTitle>
          <DialogDescription>
            Registre uma movimentação avulsa fora do extrato importado. Se informar categoria e
            marcar contabilizar, o lançamento entra imediatamente no razão para conciliação.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="man-date">Data</Label>
              <Input
                id="man-date"
                type="date"
                value={txnDate}
                onChange={(e) => {
                  setTxnDate(e.target.value);
                  setCompetenceDate(e.target.value);
                }}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="man-comp">Competência</Label>
              <Input
                id="man-comp"
                type="date"
                value={competenceDate}
                onChange={(e) => setCompetenceDate(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="man-dir">Tipo</Label>
              <select
                id="man-dir"
                className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                value={direction}
                onChange={(e) => setDirection(e.target.value as "in" | "out")}
              >
                <option value="out">Saída (−)</option>
                <option value="in">Entrada (+)</option>
              </select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="man-amount">Valor</Label>
              <Input
                id="man-amount"
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
                placeholder="0,00"
                required
              />
            </div>
            <div className="sm:col-span-2 space-y-1">
              <Label htmlFor="man-desc">Descrição</Label>
              <Input
                id="man-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Histórico da movimentação"
                required
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="man-cat">Categoria</Label>
              <CategoryPicker
                id="man-cat"
                categories={activeCategories}
                accounts={x.accounts}
                entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                value={categoryId}
                onValueChange={setCategoryId}
                clearOption={{ value: "", label: "Sem categoria" }}
                placeholder="Sem categoria"
                size="sm"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="man-contact">Contato</Label>
              <select
                id="man-contact"
                className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">Opcional</option>
                {activeContacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.display_name || c.legal_name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="man-ref">Referência</Label>
              <Input
                id="man-ref"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Opcional"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="man-notes">Observação</Label>
              <Input
                id="man-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Opcional"
              />
            </div>
          </div>

          {categoryId && (
            <label className="inline-flex items-center gap-2 text-foreground">
              <input
                type="checkbox"
                checked={postNow}
                onChange={(e) => setPostNow(e.target.checked)}
              />
              Contabilizar imediatamente no razão
            </label>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={x.busy} onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={x.busy || !x.canEdit}>
              {x.busy ? "Salvando..." : "Salvar movimento"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 6. Bulk Unreconcile Dialog (Choice: Unreconcile Only vs Unreconcile + Delete Generated Entries)
// ---------------------------------------------------------------------------

export interface BulkUnreconcileDialogProps {
  open: boolean;
  bankName: string;
  periodStart: string;
  periodEnd: string;
  filterSummary: string;
  plan: BulkUnreconcilePlan | null;
  busy: boolean;
  canEdit: boolean;
  progress: BulkUnreconcileProgress | null;
  onClose: () => void;
  onConfirm: (mode: BulkUnreconcileMode) => void;
}

export function BulkUnreconcileDialog({
  open,
  bankName,
  periodStart,
  periodEnd,
  filterSummary,
  plan,
  busy,
  canEdit,
  progress,
  onClose,
  onConfirm,
}: BulkUnreconcileDialogProps) {
  const [mode, setMode] = useState<BulkUnreconcileMode>("unreconcile_only");

  useEffect(() => {
    if (open) {
      setMode("unreconcile_only");
    }
  }, [open]);

  if (!plan) return null;

  const eligibleCount = plan.eligibleMatches.length;
  const generatedCount = plan.generatedEntryIdsToDelete.length;
  const preservedCount = plan.preservedPreExistingEntriesCount;
  const blockedCount = plan.blockedMatches.length;
  const canConfirm = !busy && canEdit && eligibleCount > 0;
  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Desconciliar em lote</DialogTitle>
          <DialogDescription>
            Escolha como tratar os itens conciliados de <strong>{bankName}</strong> no período de{" "}
            <strong>{formatDate(periodStart)}</strong> a <strong>{formatDate(periodEnd)}</strong>.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          {/* Active Scope Summary */}
          <div className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/35 p-3">
            <div className="col-span-2">
              <span className="text-muted-foreground">Escopo ativo:</span>{" "}
              <strong className="text-foreground">{filterSummary}</strong>
            </div>
            <div>
              <span className="text-muted-foreground">Conciliações elegíveis:</span>{" "}
              <strong className="tabular-nums text-foreground">{eligibleCount}</strong>
            </div>
            <div>
              <span className="text-muted-foreground">Movimentos do extrato:</span>{" "}
              <strong className="tabular-nums text-foreground">
                {plan.reconciledStatementsCount}
              </strong>
            </div>
            <div>
              <span className="text-muted-foreground">Lançamentos gerados pelo extrato:</span>{" "}
              <strong className="tabular-nums text-foreground">{generatedCount}</strong>
            </div>
            <div>
              <span className="text-muted-foreground">Lançamentos pré-existentes:</span>{" "}
              <strong className="tabular-nums text-positive">{preservedCount}</strong>
            </div>
          </div>

          {blockedCount > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-amber-900 dark:text-amber-200">
              <strong>{blockedCount}</strong> conciliação(ões) estão em período encerrado e serão
              mantidas protegidas sem alteração.
            </div>
          )}

          {eligibleCount === 0 ? (
            <div className="rounded-lg border bg-muted/30 p-3 text-muted-foreground">
              Nenhuma conciliação elegível em período aberto para o filtro atual.
            </div>
          ) : (
            <div className="space-y-2">
              <div className="font-medium text-foreground">Como deseja prosseguir?</div>

              {/* Option 1: Unreconcile only */}
              <label
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                  mode === "unreconcile_only"
                    ? "border-primary bg-primary/5"
                    : "border-border hover:bg-muted/30"
                }`}
              >
                <input
                  type="radio"
                  name="bulk-unreconcile-mode"
                  className="mt-0.5"
                  checked={mode === "unreconcile_only"}
                  disabled={busy}
                  onChange={() => setMode("unreconcile_only")}
                />
                <div className="space-y-0.5">
                  <div className="font-semibold text-foreground">
                    Só desconciliar ({eligibleCount} conciliação(ões))
                  </div>
                  <div className="text-muted-foreground">
                    Desfaz os vínculos de conciliação e devolve todos os itens para a fila,{" "}
                    <strong>preservando todos os lançamentos contábeis</strong> já existentes no
                    razão.
                  </div>
                </div>
              </label>

              {/* Option 2: Unreconcile AND permanently delete statement-generated entries */}
              <label
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors ${
                  mode === "unreconcile_and_delete_generated"
                    ? "border-destructive bg-destructive/5"
                    : "border-border hover:bg-muted/30"
                }`}
              >
                <input
                  type="radio"
                  name="bulk-unreconcile-mode"
                  className="mt-0.5"
                  checked={mode === "unreconcile_and_delete_generated"}
                  disabled={busy}
                  onChange={() => setMode("unreconcile_and_delete_generated")}
                />
                <div className="space-y-0.5">
                  <div className="font-semibold text-destructive">
                    Desconciliar e excluir lançamentos gerados pelo extrato ({generatedCount}{" "}
                    lançamento(s))
                  </div>
                  <div className="text-muted-foreground">
                    Desfaz as <strong>{eligibleCount}</strong> conciliação(ões),{" "}
                    <strong>exclui definitivamente</strong> os <strong>{generatedCount}</strong>{" "}
                    lançamento(s) gerado(s) pela classificação/transferência na Conciliação (sem
                    estorno) e reabre esses movimentos como <strong>pendentes</strong>.
                    {preservedCount > 0 && (
                      <>
                        {" "}
                        Os <strong>{preservedCount}</strong> lançamento(s) pré-existente(s)
                        (planilha/manuais) serão{" "}
                        <strong>apenas desconciliados e preservados</strong>.
                      </>
                    )}
                    {plan.externalTransferCounterpartiesCount > 0 && (
                      <>
                        {" "}
                        Também reabre <strong>
                          {plan.externalTransferCounterpartiesCount}
                        </strong>{" "}
                        contraparte(s) de transferência em outros bancos.
                      </>
                    )}
                    {plan.skippedGeneratedEntriesCount > 0 && (
                      <>
                        {" "}
                        ({plan.skippedGeneratedEntriesCount} lançamento(s) não podem ser excluídos
                        por vínculo protegido e serão apenas desconciliados.)
                      </>
                    )}
                  </div>
                </div>
              </label>
            </div>
          )}

          {busy && progress && (
            <div className="space-y-1.5 rounded-lg border bg-muted/30 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">{progress.label}</span>
                <span className="tabular-nums text-muted-foreground">{pct}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full transition-all duration-150 ${
                    mode === "unreconcile_and_delete_generated" ? "bg-destructive" : "bg-primary"
                  }`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancelar
          </Button>
          <Button
            type="button"
            variant={mode === "unreconcile_and_delete_generated" ? "destructive" : "default"}
            disabled={!canConfirm}
            onClick={() => onConfirm(mode)}
          >
            {busy
              ? "Processando..."
              : mode === "unreconcile_and_delete_generated"
                ? `Desconciliar e excluir ${generatedCount} lançamento(s)`
                : `Desconciliar ${eligibleCount} conciliação(ões)`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
