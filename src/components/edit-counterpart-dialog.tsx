import { useEffect, useMemo, useState } from "react";
import { Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import type { AccountRecord, BankAccountRecord, CategoryRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import {
  updateJournalEntryCounterparts,
  type CounterpartUpdateResult,
} from "@/integrations/firebase/journal-counterpart";
import {
  buildCounterpartUpdatePlan,
  evaluateCounterpartEditEligibility,
  type CounterpartUpdatePlan,
} from "@/lib/journal-counterpart";
import { formatDate, formatMoney, friendlyError } from "@/lib/format";
import { AccountCombobox } from "@/components/account-combobox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface EditCounterpartDialogProps {
  open: boolean;
  entry: JournalEntryRecord | null;
  lines: readonly JournalEntryLineRecord[];
  linkedTxn: FinancialTransactionRecord | null;
  bankAccounts: readonly BankAccountRecord[];
  accounts: readonly AccountRecord[];
  analyticActiveAccounts: readonly AccountRecord[];
  categories: readonly CategoryRecord[];
  closedPeriodDate: string | null;
  canEdit: boolean;
  entityId: string;
  ownerId: string;
  currency: string;
  onClose: () => void;
  onSaved: (result: CounterpartUpdateResult, plan: CounterpartUpdatePlan) => void;
  /** Optional persistence override for isolated unit/component tests. */
  saveCounterparts?: typeof updateJournalEntryCounterparts | undefined;
}

export function EditCounterpartDialog({
  open,
  entry,
  lines,
  linkedTxn,
  bankAccounts,
  accounts,
  analyticActiveAccounts,
  categories,
  closedPeriodDate,
  canEdit,
  entityId,
  ownerId,
  currency,
  onClose,
  onSaved,
  saveCounterparts = updateJournalEntryCounterparts,
}: EditCounterpartDialogProps) {
  const [nextAccountByLineId, setNextAccountByLineId] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [saving, setSaving] = useState(false);

  const sortedLines = useMemo(() => [...lines].sort((a, b) => a.line_no - b.line_no), [lines]);

  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  // Reset draft map whenever the dialog opens on an entry
  useEffect(() => {
    if (!open || !entry) return;
    setNextAccountByLineId(new Map(sortedLines.map((l) => [l.id, l.account_id])));
    setSaving(false);
  }, [open, entry, sortedLines]);

  const eligibility = useMemo(() => {
    if (!entry) return null;
    return evaluateCounterpartEditEligibility({
      entry,
      lines: sortedLines,
      linkedTxn,
      bankAccounts,
      closedPeriodDate,
      canEdit,
    });
  }, [entry, sortedLines, linkedTxn, bankAccounts, closedPeriodDate, canEdit]);

  const hasChanges = useMemo(() => {
    if (!eligibility?.allowed) return false;
    return sortedLines.some((line) => {
      if (eligibility.lockedLineIds.has(line.id)) return false;
      const nextAcc = nextAccountByLineId.get(line.id);
      return Boolean(nextAcc && nextAcc !== line.account_id);
    });
  }, [eligibility, sortedLines, nextAccountByLineId]);

  const previewPlan = useMemo(() => {
    if (!entry || !eligibility?.allowed || !hasChanges) return null;
    return buildCounterpartUpdatePlan({
      entry,
      lines: sortedLines,
      lockedLineIds: eligibility.lockedLineIds,
      nextAccountByLineId,
      accountsById: accountById,
      linkedTxn,
      categories,
      closedPeriodDate,
    });
  }, [
    entry,
    eligibility,
    hasChanges,
    sortedLines,
    nextAccountByLineId,
    accountById,
    linkedTxn,
    categories,
    closedPeriodDate,
  ]);

  async function handleSave() {
    if (!entry || !eligibility?.allowed) return;
    const planResult = buildCounterpartUpdatePlan({
      entry,
      lines: sortedLines,
      lockedLineIds: eligibility.lockedLineIds,
      nextAccountByLineId,
      accountsById: accountById,
      linkedTxn,
      categories,
      closedPeriodDate,
    });

    if (!planResult.ok) {
      toast.error(planResult.error);
      return;
    }

    setSaving(true);
    try {
      const labels = new Map(accounts.map((a) => [a.id, `${a.code} · ${a.description}`]));
      const result = await saveCounterparts(entityId, ownerId, planResult.plan, labels);
      onSaved(result, planResult.plan);
      if (result.syncedFinancialCategory) {
        toast.success(
          `Contrapartida atualizada e categoria do extrato sincronizada para "${result.syncedFinancialCategory.categoryName}".`,
        );
      } else {
        toast.success("Contrapartida atualizada com sucesso.");
      }
      onClose();
    } catch (error) {
      toast.error(friendlyError(error, "Não foi possível atualizar a contrapartida."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open && entry !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Editar contrapartida</DialogTitle>
          <DialogDescription>
            Altere apenas a conta contábil de contrapartida deste lançamento. Datas, valores e o
            banco/cartão vinculado à conciliação permanecem travados.
          </DialogDescription>
        </DialogHeader>

        {entry && (
          <div className="space-y-4">
            <div className="rounded-lg border border-border/80 bg-muted/30 px-3 py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {linkedTxn?.description || entry.description}
                </span>
                <span className="font-mono tabular-nums text-muted-foreground">
                  {formatDate(entry.entry_date)}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
                <span>
                  Total:{" "}
                  <strong className="font-semibold tabular-nums text-foreground">
                    {formatMoney(entry.total_debit, currency)}
                  </strong>
                </span>
                {eligibility?.allowed && eligibility.linkedBankAccount && (
                  <>
                    <span>·</span>
                    <span>Banco/Cartão: {eligibility.linkedBankAccount.name}</span>
                  </>
                )}
              </div>
            </div>

            {eligibility && !eligibility.allowed ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
              >
                {eligibility.reason}
              </div>
            ) : (
              <div className="space-y-2.5">
                {sortedLines.map((line) => {
                  const isLocked = Boolean(
                    eligibility?.allowed && eligibility.lockedLineIds.has(line.id),
                  );
                  const side = line.debit > 0 ? "Débito" : "Crédito";
                  const amount = line.debit > 0 ? line.debit : line.credit;
                  const currentAcc = accountById.get(line.account_id);
                  const selectedAccountId = nextAccountByLineId.get(line.id) ?? line.account_id;

                  if (isLocked) {
                    return (
                      <div
                        key={line.id}
                        data-testid={`locked-line-${line.id}`}
                        className="rounded-lg border border-border/80 bg-muted/45 px-3 py-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5">
                            <Lock className="size-3.5 text-muted-foreground" aria-hidden="true" />
                            <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                              {side}
                            </Badge>
                            <span className="text-[11px] font-medium text-muted-foreground">
                              Banco/cartão vinculado à conciliação (travado)
                            </span>
                          </div>
                          <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                            {formatMoney(amount, currency)}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-baseline gap-1.5 text-xs text-muted-foreground">
                          {currentAcc ? (
                            <>
                              <span className="font-mono text-[11px]">{currentAcc.code}</span>
                              <span className="font-medium text-foreground/80">
                                {currentAcc.description}
                              </span>
                            </>
                          ) : (
                            <span>{line.account_id}</span>
                          )}
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={line.id}
                      data-testid={`editable-line-${line.id}`}
                      className="rounded-lg border border-border bg-card px-3 py-2.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-1.5">
                          <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                            {side}
                          </Badge>
                          <span className="font-medium text-foreground">Contrapartida</span>
                          {line.memo && (
                            <span className="truncate text-[11px] text-muted-foreground">
                              · {line.memo}
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                          {formatMoney(amount, currency)}
                        </span>
                      </div>

                      <AccountCombobox
                        accounts={analyticActiveAccounts}
                        allAccountsOverride={accounts}
                        entityContext={{ entityId, ownerId, canEdit, currency }}
                        value={selectedAccountId}
                        onValueChange={(nextId) => {
                          setNextAccountByLineId((prev) => {
                            const next = new Map(prev);
                            next.set(line.id, nextId);
                            return next;
                          });
                        }}
                        modalTitle="Selecionar nova contrapartida"
                        placeholder="Selecione a conta contábil de contrapartida..."
                        ariaLabel={`Contrapartida ${side} (${formatMoney(amount, currency)})`}
                        disabled={saving}
                        size="sm"
                      />
                    </div>
                  );
                })}

                {previewPlan?.ok && previewPlan.plan.financialCategorySync && (
                  <p className="rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                    A categoria do extrato vinculado também será atualizada para{" "}
                    <strong className="font-medium text-foreground">
                      {previewPlan.plan.financialCategorySync.categoryName}
                    </strong>
                    .
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button
            type="button"
            disabled={saving || !eligibility?.allowed || !hasChanges}
            onClick={() => void handleSave()}
          >
            {saving ? (
              <>
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                Salvando...
              </>
            ) : (
              "Salvar contrapartida"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
