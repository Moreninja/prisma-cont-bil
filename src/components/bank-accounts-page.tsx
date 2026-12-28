import { useMemo, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { saveBankAccount, toggleBankAccountActive } from "@/integrations/firebase/db";
import { useEntity } from "@/hooks/use-entity";
import { useBankAccounts, useAccounts, keys } from "@/hooks/use-cadastros";
import { clearCatalogCache } from "@/lib/catalog-cache";
import { patchCatalogItemFields } from "@/lib/query-cache-patch";
import { formatDecimal, friendlyError, parseMoneyInput } from "@/lib/format";
import { getBankLedgerDisplayName } from "@/lib/bank-display";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AccountCombobox } from "@/components/account-combobox";
import { QueryErrorState } from "@/components/query-error-state";
import { toast } from "sonner";
import { Building2, MoreHorizontal, Pencil, Plus } from "lucide-react";

const ACCOUNT_TYPES = [
  { value: "checking", label: "Conta corrente" },
  { value: "savings", label: "Poupança" },
  { value: "investment", label: "Investimento" },
  { value: "payment", label: "Meio de pagamento" },
  { value: "reserve", label: "Reserva" },
  { value: "benefit", label: "Benefício" },
  { value: "other", label: "Outra" },
];

interface BankAccountRow {
  id: string;
  entity_id: string;
  institution_name: string;
  name: string;
  bank_code: string | null;
  branch: string | null;
  account_number: string | null;
  account_type: string;
  currency: string;
  ledger_account_id: string;
  opening_balance: number | null;
  opening_balance_date: string | null;
  is_active: boolean;
  color: string | null;
  icon: string | null;
}

interface FormState {
  id: string | null;
  institution_name: string;
  name: string;
  bank_code: string;
  branch: string;
  account_number: string;
  account_type: string;
  currency: string;
  ledger_account_id: string;
  opening_balance: string;
  opening_balance_date: string;
  color: string;
  is_active: boolean;
}

const empty: FormState = {
  id: null,
  institution_name: "",
  name: "",
  bank_code: "",
  branch: "",
  account_number: "",
  account_type: "checking",
  currency: "BRL",
  ledger_account_id: "",
  opening_balance: "",
  opening_balance_date: "",
  color: "",
  is_active: true,
};

export function BankAccountsPage() {
  const { user, entity, canEdit } = useEntity();
  const queryClient = useQueryClient();
  const {
    data: bankAccounts = [],
    isLoading,
    isError,
    error,
    refetch,
  } = useBankAccounts(entity.id);
  const { data: accounts = [] } = useAccounts(entity.id);

  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);

  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const analytic = useMemo(
    () => accounts.filter((a) => a.account_type === "analytic" && a.is_active),
    [accounts],
  );
  const accountLabel = (id: string) => {
    const a = accountById.get(id);
    return a ? `${a.code} · ${a.description}` : "";
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    if (!form.ledger_account_id) {
      toast.error("Selecione a conta contábil vinculada (analítica).");
      return;
    }
    setBusy(true);
    const parsedOpening =
      form.opening_balance.trim() === "" ? null : parseMoneyInput(form.opening_balance.trim());
    if (form.opening_balance.trim() !== "" && parsedOpening === null) {
      setBusy(false);
      toast.error("Saldo inicial inválido. Use formato como 1.250,35.");
      return;
    }
    try {
      await saveBankAccount(entity.id, user.uid, form.id, {
        institution_name: form.institution_name.trim(),
        name: form.name.trim(),
        bank_code: form.bank_code.trim() || null,
        branch: form.branch.trim() || null,
        account_number: form.account_number.trim() || null,
        account_type: form.account_type,
        currency: form.currency,
        ledger_account_id: form.ledger_account_id,
        opening_balance: parsedOpening === null ? null : Number(parsedOpening),
        opening_balance_date: form.opening_balance_date === "" ? null : form.opening_balance_date,
        color: form.color || null,
        is_active: form.is_active,
      });
      toast.success(form.id ? "Conta bancária atualizada." : "Conta bancária criada.");
      setForm(null);
      clearCatalogCache(user.uid, entity.id, "bank-accounts");
      void queryClient.invalidateQueries({ queryKey: keys.bankAccounts(entity.id) });
    } catch (error) {
      toast.error(friendlyError(error));
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async (b: BankAccountRow) => {
    try {
      await toggleBankAccountActive(entity.id, b.id, !b.is_active);
      patchCatalogItemFields<BankAccountRow>(
        queryClient,
        keys.bankAccounts(entity.id),
        b.id,
        { is_active: !b.is_active },
        undefined,
        { uid: user.uid, entityId: entity.id, kind: "bank-accounts" },
      );
      toast.success(b.is_active ? "Conta inativada." : "Conta reativada.");
    } catch (error) {
      toast.error(friendlyError(error));
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<string, BankAccountRow[]>();
    for (const b of bankAccounts) {
      const list = map.get(b.institution_name) ?? [];
      list.push(b);
      map.set(b.institution_name, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], "pt-BR"));
  }, [bankAccounts]);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground">
            Contas Bancárias
          </h1>
          <p className="text-sm text-muted-foreground">
            {bankAccounts.length} conta(s) cadastrada(s)
          </p>
        </div>
        {canEdit && (
          <Button onClick={() => setForm({ ...empty })}>
            <Plus className="size-4" /> Nova conta
          </Button>
        )}
      </div>

      {isLoading ? (
        <p className="mt-6 text-sm text-muted-foreground">Carregando…</p>
      ) : isError ? (
        <QueryErrorState
          error={error}
          title="Não foi possível carregar as contas bancárias"
          onRetry={() => void refetch()}
          className="mt-4"
        />
      ) : grouped.length === 0 ? (
        <Card className="mt-4">
          <CardContent className="flex flex-col items-center gap-2 p-10 text-center">
            <Building2 className="size-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              Nenhuma conta bancária. Cadastre a primeira para importar extratos nas próximas fases.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="mt-4 space-y-6">
          {grouped.map(([institution, list]) => (
            <div key={institution}>
              <h2 className="mb-2 text-sm font-medium text-muted-foreground">{institution}</h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {list.map((b) => {
                  const ledgerDisplayName = getBankLedgerDisplayName(b, accountById);
                  const showNickname =
                    b.name.trim() !== "" &&
                    b.name.trim().toLowerCase() !== ledgerDisplayName.toLowerCase();
                  return (
                    <Card key={b.id} className="overflow-hidden">
                      <div
                        className="h-1.5"
                        style={{ backgroundColor: b.color || "var(--color-sidebar-primary)" }}
                      />
                      <CardContent className="p-4">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-medium">{ledgerDisplayName}</p>
                            <p className="text-xs text-muted-foreground">
                              {b.currency} ·{" "}
                              {ACCOUNT_TYPES.find((t) => t.value === b.account_type)?.label}
                            </p>
                          </div>
                          {canEdit && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button className="flex size-7 items-center justify-center rounded hover:bg-muted">
                                  <MoreHorizontal className="size-4" />
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={() =>
                                    setForm({
                                      id: b.id,
                                      institution_name: b.institution_name,
                                      name: b.name,
                                      bank_code: b.bank_code ?? "",
                                      branch: b.branch ?? "",
                                      account_number: b.account_number ?? "",
                                      account_type: b.account_type,
                                      currency: b.currency,
                                      ledger_account_id: b.ledger_account_id,
                                      opening_balance:
                                        b.opening_balance !== null
                                          ? formatDecimal(b.opening_balance)
                                          : "",
                                      opening_balance_date: b.opening_balance_date ?? "",
                                      color: b.color ?? "",
                                      is_active: b.is_active,
                                    })
                                  }
                                >
                                  <Pencil className="size-4" /> Editar
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => void toggleActive(b)}>
                                  {b.is_active ? "Inativar" : "Reativar"}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        </div>
                        <div className="mt-3 space-y-0.5 text-xs text-muted-foreground">
                          {showNickname && <p className="truncate">Identificação: {b.name}</p>}
                          {b.bank_code && (
                            <p>
                              Ag./Banco: {b.bank_code}
                              {b.branch ? ` · ${b.branch}` : ""}
                            </p>
                          )}
                          {b.account_number && <p>Conta: {b.account_number}</p>}
                          <p className="truncate">{accountLabel(b.ledger_account_id)}</p>
                          {b.opening_balance !== null && b.opening_balance !== undefined && (
                            <p>
                              Saldo inicial: {formatDecimal(b.opening_balance)}{" "}
                              {b.opening_balance_date
                                ? `(${b.opening_balance_date.split("-").reverse().join("/")})`
                                : ""}
                            </p>
                          )}
                        </div>
                        {!b.is_active && (
                          <Badge variant="outline" className="mt-2 text-muted-foreground">
                            Inativa
                          </Badge>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog open={form !== null} onOpenChange={(open) => !open && setForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{form?.id ? "Editar conta bancária" : "Nova conta bancária"}</DialogTitle>
          </DialogHeader>
          {form && (
            <form className="grid max-h-[65vh] gap-3 overflow-auto pr-1" onSubmit={submit}>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label>Instituição *</Label>
                  <Input
                    required
                    value={form.institution_name}
                    onChange={(e) => setForm({ ...form, institution_name: e.target.value })}
                    placeholder="Banco Inter"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>Nome *</Label>
                  <Input
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Conta principal"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="grid gap-1.5">
                  <Label>Banco</Label>
                  <Input
                    value={form.bank_code}
                    onChange={(e) => setForm({ ...form, bank_code: e.target.value })}
                    placeholder="077"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>Agência</Label>
                  <Input
                    value={form.branch}
                    onChange={(e) => setForm({ ...form, branch: e.target.value })}
                    placeholder="0001"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>Número</Label>
                  <Input
                    value={form.account_number}
                    onChange={(e) => setForm({ ...form, account_number: e.target.value })}
                    placeholder="1234567-0"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label>Tipo</Label>
                  <Select
                    value={form.account_type}
                    onValueChange={(v) => setForm({ ...form, account_type: v })}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ACCOUNT_TYPES.map((t) => (
                        <SelectItem key={t.value} value={t.value}>
                          {t.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label>Moeda</Label>
                  <Input
                    required
                    maxLength={3}
                    value={form.currency}
                    onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })}
                  />
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label>Conta contábil vinculada (analítica) *</Label>
                <AccountCombobox
                  accounts={analytic}
                  value={form.ledger_account_id}
                  onValueChange={(v) => setForm({ ...form, ledger_account_id: v })}
                  placeholder="Selecione a conta contábil"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label>Saldo inicial (referência)</Label>
                  <Input
                    value={form.opening_balance}
                    onChange={(e) => setForm({ ...form, opening_balance: e.target.value })}
                    placeholder="0,00"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>Data do saldo</Label>
                  <Input
                    type="date"
                    value={form.opening_balance_date}
                    onChange={(e) => setForm({ ...form, opening_balance_date: e.target.value })}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between rounded-md border p-3">
                <Label className="font-normal">Conta ativa</Label>
                <input
                  type="checkbox"
                  checked={form.is_active}
                  onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
                />
              </div>
              <Button type="submit" disabled={busy || analytic.length === 0}>
                {analytic.length === 0
                  ? "Cadastre uma conta analítica antes"
                  : busy
                    ? "Salvando…"
                    : "Salvar"}
              </Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
