import { CardCenter } from "./card-center";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { type Control } from "@/integrations/firebase/controls";
import {
  cancelTitle,
  createProvisionedTitles,
  deleteTitle,
  directSettleTitle,
  editTitle,
  evaluateTitleActions,
  filterCategoriesForTitle,
  findDuplicateTitle,
  linkMovementToTitles,
  resolveTransientAccount,
  type NewTitleInstallmentInput,
} from "@/integrations/firebase/titles";
import {
  ConfirmDialog,
  field,
  Grid,
  Metrics,
  money,
  record,
  readAmount,
  type Props,
  type Books,
} from "./shared";
import { TransientAccountBanner } from "./transient-banner";
import { iso, sum, month } from "@/lib/books";
import { allocate, cents } from "@/lib/posting";
import { formatDate } from "@/lib/format";
import { compileSearchQuery, matchesSearchQuery } from "@/lib/amount-search";
import { getBankSelectorLabel } from "@/lib/bank-display";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { CategoryPicker } from "@/components/category-picker";

import { available, openAmount, pending } from "./flow";

export function titleStatus(r: Control, today = iso()): string {
  if (r.data["cancel"]) return "Cancelado";
  const open = openAmount(r);
  if (!open) return "Liquidado";
  const paid = Math.abs(Number(r.data["paid"] ?? 0));
  if (paid > 0) return "Parcial";
  return r.date < today ? "Vencido" : "Aberto";
}
function Bank({ x, defaultValue = "" }: Props & { defaultValue?: string }) {
  return (
    <label>
      Conta bancária
      <select name="bank" defaultValue={defaultValue}>
        <option value="">A definir</option>
        {x.banks.map((b) => (
          <option key={b.id} value={b.id}>
            {getBankSelectorLabel(b, x.accountById)}
          </option>
        ))}
      </select>
    </label>
  );
}
function Category({ x }: Props) {
  const [catId, setCatId] = useState("");
  return (
    <label>
      Categoria
      <CategoryPicker
        name="category"
        ariaLabel="Categoria"
        categories={x.categories.filter((c) => c.is_active)}
        accounts={x.accounts}
        entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
        value={catId}
        onValueChange={setCatId}
        clearOption={{ value: "", label: "Sem categoria" }}
        placeholder="Sem categoria"
        size="sm"
        className="min-w-[200px]"
      />
    </label>
  );
}

function Settlement({ x, rows }: { x: Books; rows: Control[] }) {
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const total = sum(rows, openAmount);
  const first = rows[0]!;
  const anyProvisioned = rows.some(
    (r) => Boolean(r.data["provisionEntryId"]) && Boolean(r.data["clearingAccountId"]),
  );

  const eligible = useMemo(() => {
    const base = x.financial
      .filter((f) => {
        const paidCtrl = x.byId.get("paid_" + f.id);
        const isLocked = Boolean(paidCtrl && !paidCtrl.data["cancelled"]);
        return (
          !f.is_transfer &&
          f.classification_status !== "ignored" &&
          !isLocked &&
          (!first.data["bank"] || first.data["bank"] === f.bank_account_id) &&
          cents(f.amount) * total > 0 &&
          Math.abs(cents(f.amount)) <= Math.abs(total)
        );
      })
      .sort(
        (a, b) =>
          Math.abs(cents(a.amount) - total) - Math.abs(cents(b.amount) - total) ||
          Math.abs(Date.parse(a.txn_date) - Date.parse(first.date)) -
            Math.abs(Date.parse(b.txn_date) - Date.parse(first.date)),
      );
    const compiled = compileSearchQuery(search);
    if (!compiled.raw) return base;
    return base.filter((f) =>
      matchesSearchQuery(compiled, {
        text: `${f.description} ${formatDate(f.txn_date)}`,
        signedCents: [cents(f.amount)],
      }),
    );
  }, [x.financial, x.byId, first.data, first.date, total, search]);

  const pendingMovement = confirmId ? x.financial.find((f) => f.id === confirmId) : null;
  const remainingAfter = pendingMovement
    ? Math.abs(total - cents(pendingMovement.amount))
    : Math.abs(total);

  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const id = selectedId || field(new FormData(e.currentTarget), "id");
          const chosen = x.financial.find((f) => f.id === id);
          if (!chosen) {
            toast.error("Escolha uma movimentação disponível para vincular.");
            return;
          }
          if (anyProvisioned && chosen.accounting_status === "posted") {
            toast.error(
              "Esta movimentação já foi contabilizada de forma independente. Exclua o lançamento em Lançamentos antes de vincular ao título para evitar duplicidade.",
            );
            return;
          }
          const amount = cents(chosen.amount);
          if (total * amount <= 0 || Math.abs(amount) > Math.abs(total)) {
            toast.error("O valor excede o saldo em aberto ou possui sinal incorreto.");
            return;
          }
          setConfirmId(id);
        }}
      >
        <input
          type="search"
          aria-label="Buscar movimentação"
          placeholder="Buscar por descrição, data ou valor"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          aria-label="Movimentação da baixa"
          name="id"
          value={selectedId}
          onChange={(e) => setSelectedId(e.target.value)}
          required
        >
          <option value="">Baixa parcial ou total</option>
          {eligible.map((f) => (
            <option key={f.id} value={f.id}>
              {cents(f.amount) === total ? "★ " : ""}
              {formatDate(f.txn_date)} · {money(cents(f.amount))} · {f.description}
              {anyProvisioned && f.accounting_status === "posted"
                ? " [Já contabilizada — exclua o lançamento antes]"
                : ""}
            </option>
          ))}
        </select>
        <button disabled={x.busy}>Vincular</button>
      </form>
      <ConfirmDialog
        open={confirmId !== null && pendingMovement !== null}
        title="Confirmar vínculo de movimentação"
        description={
          pendingMovement
            ? `Vincular ${money(Math.abs(cents(pendingMovement.amount)))} (${formatDate(pendingMovement.txn_date)} — ${pendingMovement.description}) ao título "${first.name}"? O saldo em aberto passará de ${money(Math.abs(total))} para ${money(remainingAfter)}.${anyProvisioned ? " Será gerado automaticamente o lançamento contábil de liquidação contra a conta transitória." : ""}`
            : ""
        }
        confirmLabel="Confirmar vínculo"
        busy={x.busy}
        onCancel={() => setConfirmId(null)}
        onConfirm={() => {
          const movement = pendingMovement;
          if (!movement) return;
          void x
            .run(async () => {
              await linkMovementToTitles({
                entityId: x.e,
                ownerId: x.u,
                currency: x.entity.functionalCurrency,
                rows,
                movement,
                banks: x.banks,
                accountsById: x.accountById,
              });
              return { status: "done" as const, message: "Vínculo gravado com sucesso" };
            }, "Vínculo gravado com sucesso")
            .then((status) => {
              if (status === "done") {
                setConfirmId(null);
                setSelectedId("");
                setSearch("");
              }
            });
        }}
      />
    </>
  );
}

function DirectSettleDialog({
  x,
  title,
  onClose,
}: {
  x: Books;
  title: Control | null;
  onClose: () => void;
}) {
  const isPayable = (title?.amount ?? -1) < 0;
  const openAbs = title ? Math.abs(openAmount(title)) : 0;
  const defaultBank =
    title?.data["bank"] && x.banks.some((b) => b.id === title.data["bank"])
      ? title.data["bank"]
      : (x.banks[0]?.id ?? "");

  const [principalText, setPrincipalText] = useState(money(openAbs));
  const [payDate, setPayDate] = useState(iso());
  const [bankId, setBankId] = useState(defaultBank);
  const [interestText, setInterestText] = useState("0,00");
  const [fineText, setFineText] = useState("0,00");
  const [discountText, setDiscountText] = useState("0,00");
  const [error, setError] = useState("");

  const safeAmount = (txt: string) => {
    try {
      return txt.trim() ? readAmount(txt) : 0;
    } catch {
      return NaN;
    }
  };
  const principal = safeAmount(principalText);
  const interest = safeAmount(interestText);
  const fine = safeAmount(fineText);
  const discount = safeAmount(discountText);
  const validPreview =
    Number.isFinite(principal) &&
    Number.isFinite(interest) &&
    Number.isFinite(fine) &&
    Number.isFinite(discount);
  const effectiveCash = validPreview ? principal + interest + fine - discount : 0;
  const remaining = validPreview ? Math.max(0, openAbs - principal) : openAbs;

  if (!title) return null;

  return (
    <Dialog open onOpenChange={(next) => (!next && !x.busy ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{isPayable ? "Pagar título" : "Receber título"}</DialogTitle>
          <DialogDescription>
            {title.name} · Vencimento {formatDate(title.date)} · Saldo em aberto {money(openAbs)}.
            Será registrada a movimentação financeira e o lançamento contábil em uma única operação.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError("");
            const bank = x.banks.find((b) => b.id === bankId);
            if (!bank) {
              setError("Selecione uma conta bancária.");
              return;
            }
            if (!validPreview) {
              setError("Confira os valores numéricos informados.");
              return;
            }
            const categoriesById = new Map(x.categories.map((c) => [c.id, c]));
            const policy = x.byId.get("policy")?.data ?? {};
            void x
              .run(async () => {
                await directSettleTitle({
                  entityId: x.e,
                  ownerId: x.u,
                  currency: x.entity.functionalCurrency,
                  title,
                  principalCents: principal,
                  payDate,
                  bankAccount: bank,
                  interestCents: interest,
                  fineCents: fine,
                  discountCents: discount,
                  accountsById: x.accountById,
                  categoriesById,
                  policy,
                });
                return {
                  status: "done" as const,
                  message: isPayable
                    ? "Pagamento registrado e contabilizado"
                    : "Recebimento registrado e contabilizado",
                };
              })
              .then((status) => {
                if (status === "done") onClose();
              });
          }}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium">
              Valor da baixa (principal)
              <input
                aria-label="Valor da baixa"
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
                value={principalText}
                onChange={(e) => setPrincipalText(e.target.value)}
                required
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Data {isPayable ? "do pagamento" : "do recebimento"}
              <input
                aria-label="Data da baixa"
                type="date"
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
                value={payDate}
                onChange={(e) => setPayDate(e.target.value)}
                required
              />
            </label>
          </div>
          <label className="grid gap-1 text-xs font-medium">
            Conta bancária
            <select
              aria-label="Conta bancária da baixa"
              className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              value={bankId}
              onChange={(e) => setBankId(e.target.value)}
              required
            >
              <option value="">Selecione a conta bancária</option>
              {x.banks.map((b) => (
                <option key={b.id} value={b.id}>
                  {getBankSelectorLabel(b, x.accountById)}
                </option>
              ))}
            </select>
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="grid gap-1 text-xs font-medium">
              Juros
              <input
                aria-label="Juros da baixa"
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
                value={interestText}
                onChange={(e) => setInterestText(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Multa
              <input
                aria-label="Multa da baixa"
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
                value={fineText}
                onChange={(e) => setFineText(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Desconto
              <input
                aria-label="Desconto da baixa"
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
                value={discountText}
                onChange={(e) => setDiscountText(e.target.value)}
              />
            </label>
          </div>
          {validPreview && (
            <div className="rounded-md border bg-muted/40 p-2.5 text-xs space-y-1">
              <div className="flex justify-between">
                <span>Valor efetivo no banco:</span>
                <strong className="tabular-nums">{money(effectiveCash)}</strong>
              </div>
              <div className="flex justify-between">
                <span>Saldo restante do título:</span>
                <strong className="tabular-nums">{money(remaining)}</strong>
              </div>
            </div>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={x.busy} onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={x.busy || !bankId}>
              {isPayable ? "Confirmar pagamento" : "Confirmar recebimento"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditTitleDialog({
  x,
  title,
  sign,
  onClose,
}: {
  x: Books;
  title: Control | null;
  sign: -1 | 1;
  onClose: () => void;
}) {
  const [showAllCats, setShowAllCats] = useState(false);
  const [draftCat, setDraftCat] = useState<{ titleId: string; value: string } | null>(null);
  const categories = useMemo(
    () => filterCategoriesForTitle(x.categories, x.accountById, sign, showAllCats),
    [x.categories, x.accountById, sign, showAllCats],
  );
  if (!title) return null;

  const isProvisioned = Boolean(title.data["provisionEntryId"] && title.data["clearingAccountId"]);
  const currentCat =
    draftCat && draftCat.titleId === title.id ? draftCat.value : (title.data["category"] ?? "");
  const categoryOptions =
    currentCat && !categories.some((c) => c.id === currentCat)
      ? [...categories, ...x.categories.filter((c) => c.id === currentCat)]
      : categories;

  return (
    <Dialog open onOpenChange={(next) => (!next && !x.busy ? onClose() : undefined)}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Editar título</DialogTitle>
          <DialogDescription>
            Altere os dados do título sem baixa registrada.
            {isProvisioned
              ? " Alterações em valor, competência, categoria ou descrição excluem definitivamente a provisão anterior e geram uma nova automaticamente."
              : ""}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const categoriesById = new Map(x.categories.map((c) => [c.id, c]));
            void x
              .run(async () => {
                const originalCents = readAmount(field(f, "amount"));
                await editTitle({
                  entityId: x.e,
                  ownerId: x.u,
                  currency: x.entity.functionalCurrency,
                  title,
                  updates: {
                    name: field(f, "name"),
                    dueDate: field(f, "date"),
                    competenceDate: field(f, "competence"),
                    issueDate: field(f, "issue"),
                    originalCents,
                    contactId: field(f, "contact"),
                    document: field(f, "document"),
                    categoryId: field(f, "category"),
                    bankId: field(f, "bank"),
                    centerId: field(f, "center"),
                    link: field(f, "link"),
                  },
                  accountsById: x.accountById,
                  categoriesById,
                  cachedLines: x.lines,
                });
                return { status: "done" as const, message: "Título atualizado com sucesso" };
              })
              .then((status) => {
                if (status === "done") onClose();
              });
          }}
        >
          <label className="grid gap-1 text-xs font-medium">
            Descrição
            <input
              name="name"
              required
              defaultValue={title.name}
              className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
            />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium">
              Valor original
              <input
                name="amount"
                required
                defaultValue={money(Number(title.data["original"] ?? Math.abs(title.amount)))}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Documento
              <input
                name="document"
                defaultValue={title.data["document"] ?? ""}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="grid gap-1 text-xs font-medium">
              Emissão
              <input
                name="issue"
                type="date"
                required
                defaultValue={title.data["issue"] || title.date}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Competência
              <input
                name="competence"
                type="date"
                required
                defaultValue={title.data["competence"] || title.date}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Vencimento
              <input
                name="date"
                type="date"
                required
                defaultValue={title.date}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium">
              Categoria
              <CategoryPicker
                name="category"
                ariaLabel="Categoria"
                categories={categoryOptions}
                accounts={x.accounts}
                entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                value={currentCat}
                onValueChange={(nextId) => setDraftCat({ titleId: title.id, value: nextId })}
                clearOption={isProvisioned ? undefined : { value: "", label: "Sem categoria" }}
                placeholder="Sem categoria"
                size="sm"
              />
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Cliente ou fornecedor
              <select
                name="contact"
                defaultValue={title.data["contact"] ?? ""}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              >
                <option value="">Sem vínculo</option>
                {x.contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.legal_name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={showAllCats}
              onChange={(e) => setShowAllCats(e.target.checked)}
            />
            Mostrar todas as categorias
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium">
              Conta bancária
              <select
                name="bank"
                defaultValue={title.data["bank"] ?? ""}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              >
                <option value="">A definir</option>
                {x.banks.map((b) => (
                  <option key={b.id} value={b.id}>
                    {getBankSelectorLabel(b, x.accountById)}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-xs font-medium">
              Centro de custo
              <select
                name="center"
                defaultValue={title.data["center"] ?? ""}
                className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
              >
                <option value="">Sem centro</option>
                {x.items
                  .filter((r) => r.kind === "center")
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <label className="grid gap-1 text-xs font-medium">
            Link do documento
            <input
              type="url"
              name="link"
              pattern="https://.*"
              defaultValue={title.data["link"] ?? ""}
              className="rounded-md border bg-background px-2.5 py-1.5 text-sm"
            />
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={x.busy} onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={x.busy}>
              Salvar alterações
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface PendingCreatePayload {
  installments: NewTitleInstallmentInput[];
  categoryId: string;
  contactId: string;
  document: string;
  issueDate: string;
  bankId: string;
  centerId: string;
  link: string;
  duplicateMatch: Control;
  form: HTMLFormElement;
}

export function Titles({ x }: Props) {
  const [cancelTarget, setCancelTarget] = useState<Control | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Control | null>(null);
  const [directTarget, setDirectTarget] = useState<Control | null>(null);
  const [editTarget, setEditTarget] = useState<Control | null>(null);
  const [pendingDuplicate, setPendingDuplicate] = useState<PendingCreatePayload | null>(null);

  // New title form controlled helpers for per-installment competence & filtered categories
  const [count, setCount] = useState(1);
  const [baseCompetence, setBaseCompetence] = useState(iso());
  const [competenceMode, setCompetenceMode] = useState<"advance" | "same">("advance");
  const [customCompetences, setCustomCompetences] = useState<Record<number, string>>({});
  const [showAllCategories, setShowAllCategories] = useState(false);
  const [selectedCategoryId, setSelectedCategoryId] = useState("");

  const [filteredIndices, setFilteredIndices] = useState<number[] | null>(null);

  const sign: -1 | 1 = x.page === "pagar" ? -1 : 1;
  const transientKind = sign === -1 ? "payable" : "receivable";
  const policy = x.byId.get("policy")?.data ?? {};
  const closedUntil = x.byId.get("period")?.date ?? "";
  const clearingAccount = resolveTransientAccount(policy, transientKind, x.accountById);

  const financialById = useMemo(() => new Map(x.financial.map((f) => [f.id, f])), [x.financial]);
  const entriesById = useMemo(() => new Map(x.entries.map((e) => [e.id, e])), [x.entries]);

  const visibleCategories = useMemo(
    () => filterCategoriesForTitle(x.categories, x.accountById, sign, showAllCategories),
    [x.categories, x.accountById, sign, showAllCategories],
  );

  const rows = useMemo(
    () =>
      x.items
        .filter((r) => r.kind === "title" && r.amount * sign > 0 && x.within(r.date))
        .sort((a, b) => a.date.localeCompare(b.date)),
    [x.items, sign, x.start, x.end],
  );
  const displayedRows = useMemo(() => {
    if (filteredIndices === null) return rows;
    return filteredIndices.map((idx) => rows[idx]).filter((r): r is Control => Boolean(r));
  }, [rows, filteredIndices]);
  const active = displayedRows.filter((r) => !r.data["cancel"] && openAmount(r));
  const total = (r: Control[]) => money(Math.abs(sum(r, openAmount)));

  const competenceForInstallment = (idx: number) =>
    customCompetences[idx] ?? month(baseCompetence, competenceMode === "advance" ? idx : 0);

  const executeCreate = (payload: Omit<PendingCreatePayload, "duplicateMatch">) => {
    if (!clearingAccount) {
      toast.error(
        `Configure a conta transitória "${sign === -1 ? "Obrigações a pagar" : "Direitos a receber"}" em Configurações ou clique em "Criar e configurar" acima.`,
      );
      return;
    }
    const category = x.categories.find((c) => c.id === payload.categoryId);
    const categoryAccount = category ? x.accountById.get(category.ledger_account_id) : undefined;
    if (!category || !categoryAccount) {
      toast.error("Selecione uma categoria válida com conta contábil ativa.");
      return;
    }
    void x
      .run(async () => {
        await createProvisionedTitles({
          entityId: x.e,
          ownerId: x.u,
          currency: x.entity.functionalCurrency,
          sign,
          installments: payload.installments,
          categoryId: payload.categoryId,
          contactId: payload.contactId,
          document: payload.document,
          issueDate: payload.issueDate,
          bankId: payload.bankId,
          centerId: payload.centerId,
          link: payload.link,
          clearingAccount,
          categoryAccount,
        });
        return {
          status: "done" as const,
          message:
            payload.installments.length > 1
              ? `${payload.installments.length} títulos criados e provisionados`
              : "Título criado e provisionado",
        };
      })
      .then((status) => {
        if (status === "done") {
          payload.form.reset();
          setCount(1);
          setBaseCompetence(iso());
          setCustomCompetences({});
          setSelectedCategoryId("");
          setShowAllCategories(false);
          setPendingDuplicate(null);
        }
      });
  };

  return (
    <>
      <TransientAccountBanner x={x} kinds={[transientKind]} />
      <Metrics
        values={{
          "Em aberto": total(active),
          Vencido: total(active.filter((r) => r.date < iso())),
          "Vence hoje": total(active.filter((r) => r.date === iso())),
          Títulos: String(displayedRows.length),
        }}
      />
      <details>
        <summary>Novo título</summary>
        {!clearingAccount && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Inclusão bloqueada: configure a conta transitória de{" "}
            {sign === -1 ? "Obrigações a pagar" : "Direitos a receber"} no aviso acima ou em
            Configurações.
          </p>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!clearingAccount) {
              toast.error(
                `Configure a conta transitória "${sign === -1 ? "Obrigações a pagar" : "Direitos a receber"}" em Configurações ou clique em "Criar e configurar" acima.`,
              );
              return;
            }
            const form = e.currentTarget;
            const f = new FormData(form);
            try {
              const n = Math.max(1, Math.min(360, Number(f.get("count")) || 1));
              const value = readAmount(field(f, "amount"));
              if (value <= 0) throw Error("Valor precisa ser positivo");
              const parts = allocate(value, n);
              if (parts.includes(0)) throw Error("Quantidade de parcelas excessiva.");
              const recurring = f.get("repeat") !== null;
              const baseName = field(f, "name");
              const firstDue = field(f, "date");
              const categoryId = field(f, "category");
              if (!categoryId) {
                throw Error("Selecione uma categoria para contabilizar a provisão do título.");
              }
              const installments: NewTitleInstallmentInput[] = parts.map((v, i) => ({
                name: baseName + (n > 1 ? " " + (i + 1) + "/" + n : ""),
                dueDate: month(firstDue, i),
                competenceDate:
                  n > 1 ? competenceForInstallment(i) : field(f, "competence") || baseCompetence,
                amountCents: recurring ? value : v,
              }));

              const payload = {
                installments,
                categoryId,
                contactId: field(f, "contact"),
                document: field(f, "document"),
                issueDate: field(f, "issue"),
                bankId: field(f, "bank"),
                centerId: field(f, "center"),
                link: field(f, "link"),
                form,
              };

              const duplicateMatch = findDuplicateTitle(x.items, sign, installments);
              if (duplicateMatch) {
                setPendingDuplicate({ ...payload, duplicateMatch });
                return;
              }
              executeCreate(payload);
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "Confira os dados informados.");
            }
          }}
        >
          <label>
            Descrição
            <input required name="name" />
          </label>
          <label>
            Cliente ou fornecedor
            <select name="contact">
              <option value="">Sem vínculo</option>
              {x.contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.legal_name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Documento
            <input name="document" />
          </label>
          <label>
            Emissão
            <input name="issue" type="date" required defaultValue={iso()} />
          </label>
          <label>
            Competência
            <input
              name="competence"
              type="date"
              required
              value={baseCompetence}
              onChange={(e) => {
                setBaseCompetence(e.target.value);
                setCustomCompetences({});
              }}
            />
          </label>
          <label>
            Primeiro vencimento
            <input name="date" type="date" defaultValue={iso()} required />
          </label>
          <label>
            Valor total ou recorrente
            <input name="amount" required />
          </label>
          <label>
            Parcelas / meses
            <input
              name="count"
              type="number"
              value={count}
              onChange={(e) => {
                const nextCount = Math.max(1, Math.min(360, Number(e.target.value) || 1));
                setCount(nextCount);
                setCustomCompetences({});
              }}
              min={1}
              max={360}
              required
            />
          </label>
          <label>
            <input name="repeat" type="checkbox" /> Repetir valor mensal
          </label>
          {count > 1 && (
            <>
              <label>
                Competência das parcelas
                <select
                  aria-label="Competência das parcelas"
                  value={competenceMode}
                  onChange={(e) => {
                    setCompetenceMode(e.target.value === "same" ? "same" : "advance");
                    setCustomCompetences({});
                  }}
                >
                  <option value="advance">Avançar mensalmente</option>
                  <option value="same">Mesma competência</option>
                </select>
              </label>
              <div className="col-span-full flex flex-wrap gap-2">
                {Array.from({ length: Math.min(count, 24) }, (_, idx) => (
                  <label key={idx} className="text-xs">
                    Comp. parcela {idx + 1}/{count}
                    <input
                      type="date"
                      aria-label={`Competência parcela ${idx + 1}`}
                      value={competenceForInstallment(idx)}
                      onChange={(e) =>
                        setCustomCompetences((prev) => ({ ...prev, [idx]: e.target.value }))
                      }
                    />
                  </label>
                ))}
              </div>
            </>
          )}
          <label>
            Categoria
            <CategoryPicker
              name="category"
              ariaLabel="Categoria"
              categories={visibleCategories}
              accounts={x.accounts}
              entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
              value={
                visibleCategories.some((c) => c.id === selectedCategoryId) ? selectedCategoryId : ""
              }
              onValueChange={setSelectedCategoryId}
              placeholder="Selecione uma categoria"
              size="sm"
              className="min-w-[220px]"
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={showAllCategories}
              onChange={(e) => {
                const checked = e.target.checked;
                setShowAllCategories(checked);
                if (!checked) {
                  const nextFiltered = filterCategoriesForTitle(
                    x.categories,
                    x.accountById,
                    sign,
                    false,
                  );
                  if (!nextFiltered.some((c) => c.id === selectedCategoryId)) {
                    setSelectedCategoryId("");
                  }
                }
              }}
            />{" "}
            Mostrar todas as categorias
          </label>
          <Bank x={x} />
          <label>
            Centro de custo
            <select name="center">
              <option value="">Sem centro</option>
              {x.items
                .filter((r) => r.kind === "center")
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Link do documento
            <input type="url" name="link" pattern="https://.*" />
          </label>
          <button className="primary" disabled={x.busy || !clearingAccount}>
            Salvar
          </button>
        </form>
      </details>
      <p>
        Filtro por vencimento. Novos títulos geram provisão contábil na competência usando a conta
        transitória configurada; a baixa direta ou por vínculo liquida contra a transitória sem
        duplicar lançamentos.
      </p>
      <Grid
        headers={[
          "Vencimento",
          "Descrição",
          "Contato",
          "Documento",
          "Competência",
          "Original",
          "Juros",
          "Multa",
          "Desconto",
          "Liquidado",
          "Saldo",
          "Situação",
          "Centro",
        ]}
        rows={rows.map((r) => [
          formatDate(r.date),
          r.name,
          x.contacts.find((c) => c.id === r.data["contact"])?.legal_name ?? "",
          r.data["document"] ?? "",
          formatDate(r.data["competence"]),
          Number(r.data["original"]),
          Number(r.data["interest"] ?? 0),
          Number(r.data["fine"] ?? 0),
          Number(r.data["discount"] ?? 0),
          Math.abs(Number(r.data["paid"] ?? 0)),
          r.data["cancel"] ? 0 : Math.abs(openAmount(r)),
          titleStatus(r),
          x.byId.get(r.data["center"] ?? "")?.name ?? "",
        ])}
        onFilteredIndicesChange={setFilteredIndices}
        action={(i) => {
          const r = rows[i]!;
          const evalRes = evaluateTitleActions(r, {
            canEdit: x.canEdit,
            closedUntil,
            controls: x.items,
            financialById,
            entriesById,
          });
          const cancelLabel = "Cancelar";
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              {r.data["link"]?.startsWith("https://") && (
                <a target="_blank" rel="noreferrer" href={r.data["link"]}>
                  Documento
                </a>
              )}
              {evalRes.isOpen && (
                <>
                  <button
                    type="button"
                    className="primary"
                    disabled={x.busy || !evalRes.settle.allowed}
                    title={evalRes.settle.reason ?? undefined}
                    onClick={() => setDirectTarget(r)}
                  >
                    {sign === -1 ? "Pagar" : "Receber"}
                  </button>
                  {evalRes.settle.allowed && <Settlement x={x} rows={[r]} />}
                  {evalRes.settle.allowed && (
                    <details>
                      <summary>Encargos e desconto</summary>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const f = new FormData(e.currentTarget);
                          void x.run(async () => {
                            const [interest = 0, fine = 0, discount = 0] = [
                              "interest",
                              "fine",
                              "discount",
                            ].map((k) => readAmount(field(f, k)));
                            const value = Number(r.data["original"]) + interest + fine - discount;
                            if (
                              Math.min(interest, fine, discount) < 0 ||
                              value <= Math.abs(Number(r.data["paid"] ?? 0))
                            )
                              throw Error("Confira os ajustes");
                            await x.save(
                              [
                                {
                                  ...r,
                                  amount: sign * value,
                                  data: {
                                    ...r.data,
                                    interest: String(interest),
                                    fine: String(fine),
                                    discount: String(discount),
                                  },
                                },
                              ],
                              "Ajuste de título",
                            );
                          });
                        }}
                      >
                        {["interest", "fine", "discount"].map((k, j) => (
                          <label key={k}>
                            {["Juros", "Multa", "Desconto"][j]}
                            <input name={k} defaultValue={money(Number(r.data[k] ?? 0))} />
                          </label>
                        ))}
                        <button>Atualizar</button>
                      </form>
                    </details>
                  )}
                  {evalRes.paidAbs === 0 && (
                    <button
                      type="button"
                      disabled={x.busy || !evalRes.edit.allowed}
                      title={evalRes.edit.reason ?? undefined}
                      onClick={() => setEditTarget(r)}
                    >
                      Editar
                    </button>
                  )}
                </>
              )}
              {!evalRes.isCancelled && (
                <>
                  <button
                    type="button"
                    disabled={x.busy || !evalRes.cancel.allowed}
                    title={evalRes.cancel.reason ?? undefined}
                    onClick={() => setCancelTarget(r)}
                  >
                    {cancelLabel}
                  </button>
                  {!evalRes.cancel.allowed && evalRes.cancel.reason && (
                    <span className="text-xs text-muted-foreground">{evalRes.cancel.reason}</span>
                  )}
                </>
              )}
              {!evalRes.hadPayment && (
                <>
                  <button
                    type="button"
                    disabled={x.busy || !evalRes.remove.allowed}
                    title={evalRes.remove.reason ?? undefined}
                    onClick={() => setDeleteTarget(r)}
                  >
                    Excluir
                  </button>
                  {evalRes.isCancelled && !evalRes.remove.allowed && evalRes.remove.reason && (
                    <span className="text-xs text-muted-foreground">{evalRes.remove.reason}</span>
                  )}
                </>
              )}
              {evalRes.isCancelled && evalRes.hadPayment && (
                <span className="text-xs text-muted-foreground">Cancelado (baixas excluídas)</span>
              )}
            </div>
          );
        }}
      />

      {directTarget && (
        <DirectSettleDialog
          key={directTarget.id}
          x={x}
          title={directTarget}
          onClose={() => setDirectTarget(null)}
        />
      )}

      {editTarget && (
        <EditTitleDialog
          key={editTarget.id}
          x={x}
          title={editTarget}
          sign={sign}
          onClose={() => setEditTarget(null)}
        />
      )}

      {(() => {
        const cancelEval = cancelTarget
          ? evaluateTitleActions(cancelTarget, {
              canEdit: x.canEdit,
              closedUntil,
              controls: x.items,
              financialById,
              entriesById,
            })
          : null;
        const hasSettlements = cancelEval?.cancel.mode === "cancel_with_settlements";
        const extraDetails: string[] = [];
        if (cancelEval && hasSettlements) {
          if (cancelEval.payments.length > 0) {
            extraDetails.push(
              `${cancelEval.payments.length} lançamento(s) de baixa serão excluídos definitivamente do Diário.`,
            );
          }
          if (cancelEval.bankReturnCount > 0) {
            extraDetails.push(
              `${cancelEval.bankReturnCount} movimentação(ões) vinculada(s) do extrato voltará(ão) para pendente sem apagar o extrato.`,
            );
          }
          if (cancelEval.directManualCount > 0) {
            extraDetails.push(
              `${cancelEval.directManualCount} movimentação(ões) de baixa direta será(ão) excluída(s) definitivamente.`,
            );
          }
        }
        if (cancelEval?.hasPostedProvision) {
          extraDetails.push(
            "O lançamento contábil de provisão será excluído definitivamente do Diário.",
          );
        }
        return (
          <ConfirmDialog
            open={cancelTarget !== null}
            title="Cancelar título"
            description={
              cancelTarget
                ? `Cancelar o título "${cancelTarget.name}" (vencimento ${formatDate(cancelTarget.date)}, valor ${money(Math.abs(cancelTarget.amount))}${cancelEval && cancelEval.paidAbs > 0 ? `, liquidado ${money(cancelEval.paidAbs)}` : ""})? O título ficará como Cancelado com saldo zerado.${extraDetails.length ? " " + extraDetails.join(" ") : ""}`
                : ""
            }
            confirmLabel="Confirmar cancelamento"
            destructive
            busy={x.busy}
            onCancel={() => setCancelTarget(null)}
            onConfirm={() => {
              const target = cancelTarget;
              if (!target) return;
              void x
                .run(async () => {
                  const res = await cancelTitle({
                    entityId: x.e,
                    ownerId: x.u,
                    title: target,
                    allControls: x.items,
                    financialById,
                    cachedLines: x.lines,
                  });
                  const parts: string[] = [];
                  if (res.deletedPaymentEntryIds.length > 0) {
                    parts.push(
                      `${res.deletedPaymentEntryIds.length} lançamento(s) de baixa excluído(s)`,
                    );
                  }
                  if (res.deletedProvisionEntryId) parts.push("provisão excluída");
                  if (res.deletedDirectMovements > 0) {
                    parts.push(
                      `${res.deletedDirectMovements} movimentação(ões) de baixa direta excluída(s)`,
                    );
                  }
                  if (res.returnedMovements > 0) {
                    parts.push(`${res.returnedMovements} extrato(s) devolvido(s) para pendente`);
                  }
                  return {
                    status: "done" as const,
                    message:
                      parts.length > 0
                        ? `Título cancelado (${parts.join(", ")})`
                        : "Título cancelado",
                  };
                }, "Título cancelado")
                .then((status) => {
                  if (status === "done") setCancelTarget(null);
                });
            }}
          />
        );
      })()}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Excluir título"
        description={
          deleteTarget
            ? `Excluir permanentemente o título "${deleteTarget.name}" (vencimento ${formatDate(deleteTarget.date)}, valor ${money(Math.abs(deleteTarget.amount))})? Esta ação não pode ser desfeita.${deleteTarget.data["provisionEntryId"] ? " O lançamento contábil de provisão será excluído definitivamente." : ""}`
            : ""
        }
        confirmLabel="Confirmar exclusão"
        destructive
        busy={x.busy}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget;
          if (!target) return;
          void x
            .run(async () => {
              const res = await deleteTitle({
                entityId: x.e,
                ownerId: x.u,
                title: target,
                cachedLines: x.lines,
              });
              return {
                status: "done" as const,
                message: res.deletedProvisionEntryId
                  ? "Título e provisão excluídos definitivamente"
                  : "Título excluído",
              };
            }, "Título excluído")
            .then((status) => {
              if (status === "done") setDeleteTarget(null);
            });
        }}
      />

      <ConfirmDialog
        open={pendingDuplicate !== null}
        title="Possível título duplicado"
        description={
          pendingDuplicate
            ? `Já existe um título ativo com a mesma descrição ("${pendingDuplicate.duplicateMatch.name}"), vencimento (${formatDate(pendingDuplicate.duplicateMatch.date)}) e valor (${money(Math.abs(Number(pendingDuplicate.duplicateMatch.data["original"] ?? pendingDuplicate.duplicateMatch.amount)))}). Deseja incluir mesmo assim?`
            : ""
        }
        confirmLabel="Incluir mesmo assim"
        busy={x.busy}
        onCancel={() => setPendingDuplicate(null)}
        onConfirm={() => {
          if (!pendingDuplicate) return;
          executeCreate(pendingDuplicate);
        }}
      />
    </>
  );
}

export function Cards({ x }: Props) {
  const cards = x.items.filter((r) => r.kind === "card");
  const [id, select] = useState("");
  const [csv, paste] = useState("");
  const card = cards.find((r) => r.id === id) ?? cards[0];
  const purchases = x.items.filter((r) => r.kind === "purchase" && r.data["card"] === card?.id);
  const statement = purchases.filter((r) => x.within(r.date));
  const bills = [...new Set(statement.map((r) => r.date))].sort();
  const add = (date: string, name: string, value: number, n: number, category: string) => {
    if (!card || !name || !value) throw Error("Preencha data, descrição e valor");
    const close = Number(card.data["close"]),
      due = Number(card.data["due"]);
    const offset = Number(date.slice(8)) > close ? 1 : 0;
    return allocate(value, n).map((v, i) =>
      record(
        "purchase",
        name + (n > 1 ? " " + (i + 1) + "/" + n : ""),
        month(date, i + offset + (due <= close ? 1 : 0), due),
        -v,
        { card: card.id, date, category },
      ),
    );
  };
  return (
    <>
      <details open={!card}>
        <summary>Cadastrar cartão</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void x.run(async () => {
              const row = record("card", field(f, "name"), iso(), readAmount(field(f, "amount")), {
                due: field(f, "due"),
                close: field(f, "close"),
              });
              if (row.amount <= 0) throw Error("Limite inválido");
              await x.save([row], "Novo cartão");
              select(row.id);
            });
          }}
        >
          <label>
            Nome
            <input required name="name" />
          </label>
          <label>
            Limite
            <input required name="amount" />
          </label>
          <label>
            Dia de fechamento
            <input name="close" min="1" max="31" type="number" required />
          </label>
          <label>
            Dia de vencimento
            <input name="due" min="1" max="31" type="number" required />
          </label>
          <button>Adicionar</button>
        </form>
      </details>
      {card && (
        <>
          <select
            aria-label="Selecionar cartão"
            disabled={x.busy}
            value={card.id}
            onChange={(e) => select(e.target.value)}
          >
            {cards.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <CardCenter x={x} card={card} key={card.id} />
          <details>
            <summary>Projeções manuais e CSV anteriores</summary>
            <p>
              Estes registros antigos são previsões sem lançamento contábil automático. Para compras
              semanais, registre as partidas em Lançamentos e confira na importação. Depois de
              importar, o fluxo deste cartão usa apenas as faturas e seus cronogramas.
            </p>
            <Metrics
              values={{
                Limite: money(card.amount),
                Disponível: money(card.amount + sum(purchases, openAmount)),
                Fechamento: "Dia " + card.data["close"],
                Vencimento: "Dia " + card.data["due"],
              }}
            />
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget,
                  f = new FormData(form);
                void x.run(async () => {
                  await x.save(
                    add(
                      field(f, "date"),
                      field(f, "name"),
                      readAmount(field(f, "amount")),
                      Number(f.get("count")),
                      field(f, "category"),
                    ),
                    "Compra ou crédito na fatura",
                  );
                  form.reset();
                });
              }}
            >
              <label>
                Data da compra
                <input type="date" name="date" required defaultValue={iso()} />
              </label>
              <label>
                Descrição
                <input name="name" required />
              </label>
              <label>
                Valor (− para crédito/devolução)
                <input name="amount" required />
              </label>
              <label>
                Parcelas
                <input name="count" required type="number" min="1" max="360" defaultValue={1} />
              </label>
              <Category x={x} />
              <button>Lançar</button>
            </form>
            <details>
              <summary>Importar fatura CSV</summary>
              <p>
                Sem cabeçalho. Uma compra por linha, no formato AAAA-MM-DD;Descrição;Valor. Confira
                antes de importar.
              </p>
              <input
                type="file"
                accept=".csv"
                onChange={async (e) => paste((await e.target.files?.[0]?.text()) ?? "")}
              />
              <textarea value={csv} onChange={(e) => paste(e.target.value)} />
              <button
                disabled={!csv || x.busy}
                onClick={() =>
                  void x.run(async () => {
                    const rows = csv
                      .trim()
                      .split(/\r?\n/)
                      .flatMap((line) => {
                        const [d = "", name = "", v = ""] = line.split(";");
                        return add(d, name, readAmount(v), 1, "");
                      });
                    if (
                      rows.some((r) =>
                        purchases.some(
                          (p) =>
                            p.data["date"] === r.data["date"] &&
                            p.amount === r.amount &&
                            p.name === r.name,
                        ),
                      )
                    )
                      throw Error("Possível duplicidade. Confira as compras existentes.");
                    await x.save(rows, "Importação de fatura");
                    paste("");
                  })
                }
              >
                Importar
              </button>
            </details>
            <h2>Faturas por vencimento</h2>
            {bills.map((d) => {
              const rows = statement
                .filter((s) => s.date === d && openAmount(s))
                .sort((a, b) => b.amount - a.amount);
              return (
                <section key={d}>
                  <h2>
                    {formatDate(d)} · Saldo {money(-sum(rows, openAmount))}
                  </h2>
                  {sum(rows, openAmount) < 0 && <Settlement x={x} rows={rows} />}
                </section>
              );
            })}
            <Grid
              headers={["Compra", "Vencimento", "Histórico", "Categoria", "Valor", "Em aberto"]}
              rows={statement.map((r) => [
                formatDate(r.data["date"]),
                formatDate(r.date),
                r.name,
                x.categories.find((c) => c.id === r.data["category"])?.name ?? "",
                -r.amount,
                -openAmount(r),
              ])}
            />
            <p>
              Compras alimentam a projeção das faturas. A baixa vincula pagamentos já existentes.
              Somente os lançamentos contábeis alimentam a DRE.
            </p>
          </details>
        </>
      )}
    </>
  );
}
export function Cashflow({ x }: Props) {
  const [days, set] = useState(90);
  const today = iso();
  const until = new Date(today + "T12:00:00Z");
  until.setUTCDate(until.getUTCDate() + days);
  const rows = pending(x)
    .filter((r) => r.date <= until.toISOString().slice(0, 10))
    .sort((a, b) => a.date.localeCompare(b.date));
  let running = available(x, today);
  const initial = running;
  const result = rows.map((r) => [
    formatDate(r.date),
    r.name,
    openAmount(r),
    (running += openAmount(r)),
    running < 0 ? "Déficit" : "",
  ]);
  return (
    <>
      <div className="tools">
        {[30, 60, 90, 365].map((n) => (
          <button className={n === days ? "primary" : ""} key={n} onClick={() => set(n)}>
            {n} dias
          </button>
        ))}
      </div>
      <Metrics
        values={{
          "Disponível hoje": money(initial),
          Recebimentos: money(sum(rows, (r) => Math.max(openAmount(r), 0))),
          Pagamentos: money(sum(rows, (r) => Math.min(openAmount(r), 0))),
          "Saldo projetado": money(running),
        }}
      />
      <p>
        Inclui títulos em aberto e uma previsão por cartão e vencimento. Confira as baixas antes de
        usar a projeção.
      </p>
      <Grid headers={["Vencimento", "Descrição", "Fluxo", "Acumulado", "Alerta"]} rows={result} />
    </>
  );
}
