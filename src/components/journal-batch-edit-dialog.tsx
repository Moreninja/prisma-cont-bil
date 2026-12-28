import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Loader2 } from "lucide-react";
import type { AccountRecord, BankAccountRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import { AccountCombobox } from "@/components/account-combobox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate, formatMoney, parseMoneyInput } from "@/lib/format";
import { cents } from "@/lib/posting";
import {
  planJournalBatchEdit,
  type BatchEditFieldSelection,
  type SingleJournalEditPlan,
} from "@/lib/journal-batch-edit";

export interface JournalBatchEditDialogProps {
  open: boolean;
  entries: readonly JournalEntryRecord[];
  linesByEntryId: ReadonlyMap<string, readonly JournalEntryLineRecord[]>;
  accounts: readonly AccountRecord[];
  analyticActiveAccounts: readonly AccountRecord[];
  bankAccounts: readonly BankAccountRecord[];
  linkedTxnById: ReadonlyMap<string, FinancialTransactionRecord>;
  controls: readonly Control[];
  closedPeriodDate: string | null;
  canEdit: boolean;
  currency: string;
  entityId: string;
  ownerId: string;
  busy: boolean;
  onClose: () => void;
  onConfirmApply: (
    plans: readonly SingleJournalEditPlan[],
    fieldLabels: readonly string[],
  ) => Promise<void>;
}

export function JournalBatchEditDialog({
  open,
  entries,
  linesByEntryId,
  accounts,
  analyticActiveAccounts,
  bankAccounts,
  linkedTxnById,
  controls,
  closedPeriodDate,
  canEdit,
  currency,
  entityId,
  ownerId,
  busy,
  onClose,
  onConfirmApply,
}: JournalBatchEditDialogProps) {
  const [step, setStep] = useState<"select" | "preview">("select");
  const [updateDate, setUpdateDate] = useState(false);
  const [dateValue, setDateValue] = useState("");
  const [updateDebitAccount, setUpdateDebitAccount] = useState(false);
  const [debitAccountId, setDebitAccountId] = useState("");
  const [updateCreditAccount, setUpdateCreditAccount] = useState(false);
  const [creditAccountId, setCreditAccountId] = useState("");
  const [updateAmount, setUpdateAmount] = useState(false);
  const [amountInput, setAmountInput] = useState("");
  const [updateDescription, setUpdateDescription] = useState(false);
  const [descriptionValue, setDescriptionValue] = useState("");

  useEffect(() => {
    if (!open) return;
    setStep("select");
    setUpdateDate(false);
    setDateValue("");
    setUpdateDebitAccount(false);
    setDebitAccountId("");
    setUpdateCreditAccount(false);
    setCreditAccountId("");
    setUpdateAmount(false);
    setAmountInput("");
    setUpdateDescription(false);
    setDescriptionValue("");
  }, [open]);

  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const parsedAmountCents = useMemo(() => {
    if (!updateAmount) return null;
    const parsed = parseMoneyInput(amountInput);
    if (!parsed) return null;
    const c = cents(Number(parsed));
    return c > 0 ? c : null;
  }, [updateAmount, amountInput]);

  const fields: BatchEditFieldSelection = useMemo(
    () => ({
      updateDate,
      date: dateValue,
      updateDebitAccount,
      debitAccountId,
      updateCreditAccount,
      creditAccountId,
      updateAmount,
      amountCents: parsedAmountCents,
      updateDescription,
      description: descriptionValue,
    }),
    [
      updateDate,
      dateValue,
      updateDebitAccount,
      debitAccountId,
      updateCreditAccount,
      creditAccountId,
      updateAmount,
      parsedAmountCents,
      updateDescription,
      descriptionValue,
    ],
  );

  const planSummary = useMemo(
    () =>
      planJournalBatchEdit({
        entries,
        linesByEntryId,
        fields,
        accountsById,
        bankAccounts,
        linkedTxnById,
        controls,
        closedPeriodDate,
        canEdit,
        currency,
      }),
    [
      entries,
      linesByEntryId,
      fields,
      accountsById,
      bankAccounts,
      linkedTxnById,
      controls,
      closedPeriodDate,
      canEdit,
      currency,
    ],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edição em lote ({entries.length} selecionado(s))</DialogTitle>
          <DialogDescription>
            Escolha exatamente quais campos deseja alterar. Somente os campos marcados serão
            aplicados aos lançamentos elegíveis; os demais permanecerão inalterados.
          </DialogDescription>
        </DialogHeader>

        {step === "select" ? (
          <div className="space-y-3">
            {/* Field 1: Data */}
            <div className="rounded-xl border border-border/80 bg-card p-3 space-y-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground select-none">
                <Checkbox
                  checked={updateDate}
                  onCheckedChange={(v) => setUpdateDate(Boolean(v))}
                  disabled={busy}
                />
                <span>Alterar Data</span>
              </label>
              {updateDate && (
                <div className="pl-6">
                  <Label htmlFor="batch-date-input" className="sr-only">
                    Nova data
                  </Label>
                  <Input
                    id="batch-date-input"
                    type="date"
                    value={dateValue}
                    onChange={(e) => setDateValue(e.target.value)}
                    disabled={busy}
                    className="h-9 max-w-[220px] tabular-nums"
                  />
                </div>
              )}
            </div>

            {/* Field 2: Devedora */}
            <div className="rounded-xl border border-border/80 bg-card p-3 space-y-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground select-none">
                <Checkbox
                  checked={updateDebitAccount}
                  onCheckedChange={(v) => setUpdateDebitAccount(Boolean(v))}
                  disabled={busy}
                />
                <span>Alterar Conta Devedora</span>
              </label>
              {updateDebitAccount && (
                <div className="pl-6">
                  <AccountCombobox
                    ariaLabel="Nova conta Devedora em lote"
                    accounts={analyticActiveAccounts}
                    allAccountsOverride={accounts}
                    entityContext={{ entityId, ownerId, canEdit, currency }}
                    value={debitAccountId}
                    onValueChange={setDebitAccountId}
                    placeholder="Selecione a nova conta devedora..."
                    modalTitle="Selecionar conta devedora (lote)"
                    disabled={busy}
                    size="sm"
                  />
                </div>
              )}
            </div>

            {/* Field 3: Credora */}
            <div className="rounded-xl border border-border/80 bg-card p-3 space-y-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground select-none">
                <Checkbox
                  checked={updateCreditAccount}
                  onCheckedChange={(v) => setUpdateCreditAccount(Boolean(v))}
                  disabled={busy}
                />
                <span>Alterar Conta Credora</span>
              </label>
              {updateCreditAccount && (
                <div className="pl-6">
                  <AccountCombobox
                    ariaLabel="Nova conta Credora em lote"
                    accounts={analyticActiveAccounts}
                    allAccountsOverride={accounts}
                    entityContext={{ entityId, ownerId, canEdit, currency }}
                    value={creditAccountId}
                    onValueChange={setCreditAccountId}
                    placeholder="Selecione a nova conta credora..."
                    modalTitle="Selecionar conta credora (lote)"
                    disabled={busy}
                    size="sm"
                  />
                </div>
              )}
            </div>

            {/* Field 4: Valor */}
            <div className="rounded-xl border border-border/80 bg-card p-3 space-y-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground select-none">
                <Checkbox
                  checked={updateAmount}
                  onCheckedChange={(v) => setUpdateAmount(Boolean(v))}
                  disabled={busy}
                />
                <span>Alterar Valor</span>
              </label>
              {updateAmount && (
                <div className="pl-6">
                  <Label htmlFor="batch-amount-input" className="sr-only">
                    Novo valor
                  </Label>
                  <Input
                    id="batch-amount-input"
                    type="text"
                    inputMode="decimal"
                    placeholder="Ex.: 4.000,00"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    disabled={busy}
                    className="h-9 max-w-[220px] tabular-nums"
                  />
                </div>
              )}
            </div>

            {/* Field 5: Histórico */}
            <div className="rounded-xl border border-border/80 bg-card p-3 space-y-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground select-none">
                <Checkbox
                  checked={updateDescription}
                  onCheckedChange={(v) => setUpdateDescription(Boolean(v))}
                  disabled={busy}
                />
                <span>Alterar Histórico</span>
              </label>
              {updateDescription && (
                <div className="pl-6">
                  <Label htmlFor="batch-desc-input" className="sr-only">
                    Novo histórico
                  </Label>
                  <Input
                    id="batch-desc-input"
                    type="text"
                    maxLength={300}
                    placeholder="Digite o novo histórico..."
                    value={descriptionValue}
                    onChange={(e) => setDescriptionValue(e.target.value)}
                    disabled={busy}
                    className="h-9"
                  />
                </div>
              )}
            </div>

            {planSummary.selectionError && planSummary.selectedFieldLabels.length > 0 && (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {planSummary.selectionError}
              </div>
            )}

            {planSummary.validSelection && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
                <Badge variant="default" className="h-5 px-2 text-[11px]">
                  {planSummary.editable.length} editável(is)
                </Badge>
                {planSummary.blocked.length > 0 && (
                  <Badge variant="destructive" className="h-5 px-2 text-[11px]">
                    {planSummary.blocked.length} bloqueado(s)
                  </Badge>
                )}
                {planSummary.unchangedCount > 0 && (
                  <Badge variant="outline" className="h-5 px-2 text-[11px]">
                    {planSummary.unchangedCount} já igual(is)
                  </Badge>
                )}
                <span className="text-muted-foreground">
                  Campos marcados: {planSummary.selectedFieldLabels.join(", ")}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5 text-xs">
              <CheckCircle2 className="size-4 text-emerald-600 shrink-0" aria-hidden="true" />
              <span>
                <strong>{planSummary.editable.length}</strong> lançamento(s) serão atualizados nos
                campos <strong>{planSummary.selectedFieldLabels.join(", ")}</strong>.
              </span>
              {planSummary.blocked.length > 0 && (
                <span className="text-amber-700 dark:text-amber-400">
                  · {planSummary.blocked.length} não editável(is) serão preservados sem alteração.
                </span>
              )}
            </div>

            {planSummary.editable.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-xs font-semibold text-foreground">
                  Prévia das alterações (Antes → Depois)
                </h4>
                <div className="max-h-60 overflow-y-auto rounded-xl border border-border/80">
                  <table className="w-full border-collapse text-left text-[11px] tabular-nums">
                    <thead className="sticky top-0 bg-muted/50 text-[10px] uppercase tracking-wider text-muted-foreground">
                      <tr>
                        <th className="border-b border-border/60 px-3 py-2">Lançamento</th>
                        <th className="border-b border-border/60 px-3 py-2">Antes</th>
                        <th className="border-b border-border/60 px-3 py-2">Depois</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {planSummary.editable.map((item) => (
                        <tr key={item.plan.entryId}>
                          <td className="px-3 py-2 align-top">
                            <div className="font-mono text-muted-foreground">
                              {formatDate(item.before.date)}
                            </div>
                            <div className="max-w-[180px] truncate font-medium text-foreground">
                              {item.before.description}
                            </div>
                          </td>
                          <td className="px-3 py-2 align-top text-muted-foreground space-y-0.5">
                            {updateDate && <div>Data: {formatDate(item.before.date)}</div>}
                            {updateDebitAccount && <div>D: {item.before.debitAccountLabel}</div>}
                            {updateCreditAccount && <div>C: {item.before.creditAccountLabel}</div>}
                            {updateAmount && (
                              <div>
                                Valor: {formatMoney(item.before.amountCents / 100, currency)}
                              </div>
                            )}
                            {updateDescription && <div>Hist.: {item.before.description}</div>}
                          </td>
                          <td className="px-3 py-2 align-top font-medium text-foreground space-y-0.5">
                            {updateDate && <div>Data: {formatDate(item.after.date)}</div>}
                            {updateDebitAccount && <div>D: {item.after.debitAccountLabel}</div>}
                            {updateCreditAccount && <div>C: {item.after.creditAccountLabel}</div>}
                            {updateAmount && (
                              <div>
                                Valor: {formatMoney(item.after.amountCents / 100, currency)}
                              </div>
                            )}
                            {updateDescription && <div>Hist.: {item.after.description}</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {planSummary.blocked.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="flex items-center gap-1.5 text-xs font-semibold text-destructive">
                  <AlertTriangle className="size-3.5" aria-hidden="true" />
                  Lançamentos que não podem ser editados ({planSummary.blocked.length})
                </h4>
                <div className="max-h-40 overflow-y-auto rounded-xl border border-destructive/35 bg-destructive/5 divide-y divide-destructive/15 text-xs">
                  {planSummary.blocked.map((b) => (
                    <div key={b.entryId} className="px-3 py-2">
                      <div className="font-medium text-foreground">
                        {formatDate(b.entryDate)} · {b.description}
                      </div>
                      <div className="text-[11px] text-destructive">{b.reason}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <DialogFooter className="gap-2">
          {step === "select" ? (
            <>
              <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
                Cancelar
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!planSummary.validSelection || planSummary.editable.length === 0 || busy}
                onClick={() => setStep("preview")}
              >
                Revisar prévia ({planSummary.editable.length})
                <ArrowRight className="ml-1.5 size-3.5" aria-hidden="true" />
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setStep("select")}
                disabled={busy}
              >
                Voltar
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={planSummary.editable.length === 0 || busy}
                onClick={() =>
                  void onConfirmApply(
                    planSummary.editable.map((e) => e.plan),
                    planSummary.selectedFieldLabels,
                  )
                }
              >
                {busy ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                    Aplicando edição em lote…
                  </>
                ) : (
                  `Confirmar edição em lote (${planSummary.editable.length})`
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
