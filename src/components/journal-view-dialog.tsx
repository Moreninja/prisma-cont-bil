import { CopyPlus, ExternalLink, Lock, Pencil } from "lucide-react";
import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import { formatDate, formatMoney } from "@/lib/format";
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

export interface JournalViewDialogProps {
  open: boolean;
  entry: JournalEntryRecord | null;
  lines: readonly JournalEntryLineRecord[];
  accountsById: ReadonlyMap<string, AccountRecord>;
  linkedTxn: FinancialTransactionRecord | null;
  currency: string;
  canEdit: boolean;
  originLabel: string;
  statusLabel: string;
  statusVariant: "default" | "secondary" | "outline" | "destructive";
  reconciliationBadges: readonly string[];
  onClose: () => void;
  onEdit?: (() => void) | undefined;
  onDuplicateNew?: (() => void) | undefined;
}

export function JournalViewDialog({
  open,
  entry,
  lines,
  accountsById,
  linkedTxn,
  currency,
  canEdit,
  originLabel,
  statusLabel,
  statusVariant,
  reconciliationBadges,
  onClose,
  onEdit,
  onDuplicateNew,
}: JournalViewDialogProps) {
  const sortedLines = [...lines].sort((a, b) => a.line_no - b.line_no);

  return (
    <Dialog
      open={open && entry !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Consultar lançamento</DialogTitle>
          <DialogDescription>
            Visualização completa somente leitura das partidas dobradas e metadados do lançamento.
          </DialogDescription>
        </DialogHeader>

        {entry && (
          <div className="space-y-4">
            <div className="rounded-xl border border-border/80 bg-muted/25 p-4 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-foreground">{entry.description}</p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                      {originLabel}
                    </Badge>
                    <Badge variant={statusVariant} className="h-5 px-1.5 text-[10px]">
                      {statusLabel}
                    </Badge>
                    {reconciliationBadges.map((label) => (
                      <Badge
                        key={label}
                        variant="secondary"
                        className="h-5 gap-1 px-1.5 text-[10px]"
                      >
                        <Lock className="size-2.5" aria-hidden="true" />
                        {label}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] text-muted-foreground">Data</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-foreground">
                    {formatDate(entry.entry_date)}
                  </div>
                </div>
              </div>

              <div className="grid gap-2 border-t border-border/60 pt-2.5 sm:grid-cols-3">
                <div>
                  <span className="text-muted-foreground">Total Débito: </span>
                  <strong className="tabular-nums text-foreground">
                    {formatMoney(entry.total_debit, currency)}
                  </strong>
                </div>
                <div>
                  <span className="text-muted-foreground">Total Crédito: </span>
                  <strong className="tabular-nums text-foreground">
                    {formatMoney(entry.total_credit, currency)}
                  </strong>
                </div>
                <div>
                  <span className="text-muted-foreground">Identificador: </span>
                  <span className="font-mono text-[11px] text-foreground">{entry.id}</span>
                </div>
              </div>

              {linkedTxn && (
                <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                  <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                  <span>
                    Vinculado à movimentação financeira{" "}
                    <strong className="text-foreground">{linkedTxn.description}</strong>
                    {linkedTxn.reference ? ` · Ref.: ${linkedTxn.reference}` : ""}
                  </span>
                </div>
              )}
            </div>

            <div className="overflow-x-auto rounded-xl border border-border/80">
              <table className="w-full border-collapse text-left text-xs tabular-nums">
                <thead className="bg-muted/35 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="w-10 border-b border-border/60 px-3 py-2">#</th>
                    <th className="border-b border-border/60 px-3 py-2">Conta contábil</th>
                    <th className="border-b border-border/60 px-3 py-2">Complemento</th>
                    <th className="w-28 border-b border-border/60 px-3 py-2 text-right">Débito</th>
                    <th className="w-28 border-b border-border/60 px-3 py-2 text-right">Crédito</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {sortedLines.map((line) => {
                    const acc = accountsById.get(line.account_id);
                    const lineCurrency = line.currency ?? currency;
                    return (
                      <tr key={line.id}>
                        <td className="px-3 py-2 font-mono text-muted-foreground">
                          {line.line_no}
                        </td>
                        <td className="px-3 py-2">
                          {acc ? (
                            <div className="flex items-baseline gap-1.5">
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {acc.code}
                              </span>
                              <span className="font-medium text-foreground">{acc.description}</span>
                            </div>
                          ) : (
                            <span className="text-muted-foreground">{line.account_id}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">{line.memo || "—"}</td>
                        <td className="px-3 py-2 text-right font-medium text-foreground">
                          {line.debit > 0 ? formatMoney(line.debit, lineCurrency) : "—"}
                        </td>
                        <td className="px-3 py-2 text-right font-medium text-foreground">
                          {line.credit > 0 ? formatMoney(line.credit, lineCurrency) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && onDuplicateNew && (
              <Button type="button" variant="outline" size="sm" onClick={onDuplicateNew}>
                <CopyPlus className="mr-1.5 size-3.5" aria-hidden="true" />
                Novo a partir desse
              </Button>
            )}
            {canEdit &&
              onEdit &&
              entry &&
              entry.status !== "reversed" &&
              entry.origin !== "transfer" && (
                <Button type="button" variant="outline" size="sm" onClick={onEdit}>
                  <Pencil className="mr-1.5 size-3.5" aria-hidden="true" />
                  Editar
                </Button>
              )}
          </div>
          <Button type="button" size="sm" onClick={onClose}>
            Fechar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
