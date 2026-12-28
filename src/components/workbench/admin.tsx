import { Access } from "./access";
import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ConfirmDialog,
  field,
  Grid,
  money,
  PromptDialog,
  record,
  readAmount,
  type Props,
} from "./shared";
import { saveContact, toggleContactActive } from "@/integrations/firebase/db";
import { clearCatalogCache } from "@/lib/catalog-cache";
import { iso, sum } from "@/lib/books";
import { formatDate } from "@/lib/format";
import { natureLabel } from "@/lib/accounts";
import { snapshot, restore, checkArchive, type Archive } from "@/integrations/firebase/archive";
import { listAuditLogsPage, type Control } from "@/integrations/firebase/controls";
import { DEFAULT_PAGE_SIZE, type FirestoreCursor } from "@/integrations/firebase/query-utils";
import { AccountCombobox } from "@/components/account-combobox";
import { CategoryPicker } from "@/components/category-picker";
import { TransientAccountBanner } from "./transient-banner";

export function Settings({ x }: Props) {
  const policy = x.byId.get("policy")?.data ?? {};
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, string>>({});
  const [category, setCategory] = useState("");
  const [clearingDrafts, setClearingDrafts] = useState<Record<string, string>>({});
  const [account, setAccount] = useState("");
  const a = x.accountById.get(account);
  const param = (key: string) => x.byId.get(key)?.data[account] ?? "";
  const policyValue = (key: string) => policyDrafts[key] ?? policy[key] ?? "";
  const clearingValue = category ? (clearingDrafts[category] ?? policy[category] ?? "") : "";
  return (
    <>
      <section>
        <h2>Entidade e acesso</h2>
        <p>
          {x.entity.name} · {x.user.email} · {x.entity.role} · {x.entity.functionalCurrency}
        </p>
        <p>Use o seletor lateral para criar ou trocar de entidade.</p>
      </section>
      <Access x={x} />
      <section>
        <h2>Contabilização financeira</h2>
        <TransientAccountBanner x={x} kinds={["payable", "receivable"]} showSettingsLink={false} />
        <form
          key={`${category}:${policy["payable"] ?? ""}:${policy["receivable"] ?? ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const data = {
              ...policy,
              mode: field(f, "mode"),
              transit: field(f, "transit"),
              payable: field(f, "payable"),
              receivable: field(f, "receivable"),
            };
            if (category) Object.assign(data, { [category]: field(f, "clearing") });
            void x.run(() =>
              x.save(
                [record("policy", "Contabilização", "", 0, data, "policy")],
                "Parâmetros de contabilização",
              ),
            );
          }}
        >
          <label>
            Regime
            <select name="mode" defaultValue={policy["mode"] ?? "accrual"}>
              <option value="accrual">Competência</option>
              <option value="cash">Caixa</option>
            </select>
          </label>
          {["payable", "receivable", "transit"].map((key, i) => (
            <label key={key}>
              {["Obrigações a pagar", "Direitos a receber", "Transferências em trânsito"][i]}
              <AccountCombobox
                name={key}
                accounts={x.analytic}
                allAccountsOverride={x.accounts}
                entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                value={policyValue(key)}
                onValueChange={(nextId) => setPolicyDrafts((prev) => ({ ...prev, [key]: nextId }))}
                clearOption={{ value: "", label: "Não definida" }}
                placeholder="Não definida"
                size="sm"
                className="min-w-[240px]"
              />
            </label>
          ))}
          <label>
            Exceção por categoria
            <CategoryPicker
              categories={x.categories}
              accounts={x.accounts}
              entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
              value={category}
              onValueChange={setCategory}
              clearOption={{ value: "", label: "Padrão" }}
              placeholder="Padrão"
              size="sm"
              className="min-w-[220px]"
            />
          </label>
          {category && (
            <label>
              Transitória
              <AccountCombobox
                name="clearing"
                accounts={x.analytic}
                allAccountsOverride={x.accounts}
                entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                value={clearingValue}
                onValueChange={(nextId) =>
                  setClearingDrafts((prev) => ({ ...prev, [category]: nextId }))
                }
                clearOption={{ value: "", label: "Usar padrão" }}
                placeholder="Usar padrão"
                size="sm"
                className="min-w-[240px]"
              />
            </label>
          )}
          <button>Gravar parâmetros</button>
        </form>
        <p>
          Em competência, datas diferentes exigem uma conta transitória. No regime de caixa o
          lançamento usa a data bancária.
        </p>
      </section>
      <section>
        <h2>Apresentação e conciliação por conta</h2>
        <div className="max-w-md">
          <AccountCombobox
            accounts={x.analytic}
            allAccountsOverride={x.accounts}
            entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
            value={account}
            onValueChange={setAccount}
            allowCreate={false}
            clearOption={{ value: "", label: "Escolha uma conta" }}
            placeholder="Escolha uma conta"
            size="sm"
          />
        </div>
        {a && (
          <form
            key={account}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void x.run(() =>
                x.save(
                  ["accounts", "flows", "groups", "checks"].map((k) =>
                    record(k, k, "", 0, { ...x.byId.get(k)?.data, [account]: field(f, k) }, k),
                  ),
                  "Configuração de conta",
                ),
              );
            }}
          >
            <span>{natureLabel(a.nature)}</span>
            <label>
              Saldo esperado
              <select name="accounts" defaultValue={param("accounts")}>
                <option value="">Automático</option>
                <option value="D">Devedor</option>
                <option value="C">Credor</option>
              </select>
            </label>
            <label>
              Grupo da DRE
              <input name="groups" defaultValue={param("groups")} />
            </label>
            <label>
              Atividade da DFC
              <select name="flows" defaultValue={param("flows")}>
                <option value="">A classificar</option>
                <option>Operacional</option>
                <option>Investimento</option>
                <option>Financiamento</option>
              </select>
            </label>
            <label>
              Conciliação
              <select name="checks" defaultValue={param("checks")}>
                <option value="">Automática</option>
                <option>Bancária</option>
                <option>Patrimonial</option>
                <option>Resultado</option>
                <option>Dispensada</option>
              </select>
            </label>
            <button>Salvar</button>
          </form>
        )}
      </section>
      <section>
        <h2>Resumos mensais de saldo</h2>
        <p>
          A Visão Geral e os relatórios usam saldos agregados por conta e mês mantidos
          automaticamente a cada lançamento ou exclusão, reduzindo drasticamente as leituras no
          Firestore.
        </p>
        <p className="text-xs text-muted-foreground">
          {x.aggregates?.initialized
            ? `Sincronizado · ${x.aggregates.byMonth.size} mês(es) resumido(s) · ${x.aggregates.meta?.amount ?? 0} lançamento(s) contabilizado(s)${
                x.aggregates.meta?.data["syncedAt"]
                  ? ` · Última atualização: ${new Date(x.aggregates.meta.data["syncedAt"]).toLocaleString("pt-BR")}`
                  : ""
              }`
            : "Ainda não gerado — será criado automaticamente na primeira abertura da Visão Geral ou clicando abaixo."}
        </p>
        <div className="tools">
          <button
            type="button"
            disabled={x.rebuildingAggregates || x.busy || !x.canEdit}
            onClick={() => void x.rebuildAggregates()}
          >
            {x.rebuildingAggregates ? "Recalculando resumos…" : "Recalcular resumos"}
          </button>
        </div>
      </section>
    </>
  );
}

export function Period({ x }: Props) {
  const until = x.byId.get("period")?.date;
  const [date, set] = useState(x.end);
  const drafts = x.entries.filter((e) => e.status === "draft" && e.entry_date <= date);
  const pending = x.financial.filter(
    (f) =>
      f.accounting_status === "pending" &&
      f.classification_status !== "ignored" &&
      (f.txn_date <= date || f.competence_date <= date),
  );
  const linked = new Set(x.financial.map((f) => f.bank_transaction_id));
  const missing = x.transactions.filter(
    (t) =>
      !["ignored", "duplicate"].includes(t.processing_status) &&
      t.txn_date <= date &&
      !linked.has(t.id),
  );
  const [pendingPeriodDate, setPendingPeriodDate] = useState<string | null>(null);
  return (
    <section>
      <h2>{until ? "Encerrado até " + formatDate(until) : "Períodos em aberto"}</h2>
      <p>
        O encerramento bloqueia as datas até o limite informado. Confira conciliações, importações e
        demonstrativos. Não gera lançamento de apuração do resultado.
      </p>
      <div className="tools">
        <label>
          Data limite <input type="date" value={date} onChange={(e) => set(e.target.value)} />
        </label>
        <button
          disabled={
            x.busy ||
            !date ||
            date <= (until ?? "") ||
            !!(pending.length + drafts.length + missing.length)
          }
          onClick={() => setPendingPeriodDate(date)}
        >
          Encerrar até a data
        </button>
        {until && <button onClick={() => setPendingPeriodDate("")}>Reabrir</button>}
      </div>
      <p>
        {drafts.length} rascunhos · {pending.length} movimentos pendentes · {missing.length}{" "}
        extratos sem vínculo
      </p>
      <PromptDialog
        open={pendingPeriodDate !== null}
        title={pendingPeriodDate ? "Encerrar período contábil" : "Reabrir período contábil"}
        description={
          pendingPeriodDate
            ? `Todas as alterações e lançamentos com data até ${formatDate(pendingPeriodDate)} serão bloqueados até nova reabertura.`
            : "A reabertura libera novamente lançamentos e alterações em datas anteriormente encerradas."
        }
        label="Justificativa"
        placeholder="Informe o motivo para registro no histórico"
        required
        confirmLabel={pendingPeriodDate ? "Encerrar período" : "Reabrir período"}
        busy={x.busy}
        onCancel={() => setPendingPeriodDate(null)}
        onConfirm={(reason) => {
          const value = pendingPeriodDate;
          if (value === null) return;
          void x
            .run(
              () =>
                x.save(
                  [record("period", reason, value, 0, {}, "period")],
                  (value ? "Encerramento até " + formatDate(value) : "Reabertura") + " · " + reason,
                ),
              value ? `Período encerrado até ${formatDate(value)}` : "Período reaberto",
            )
            .then((status) => {
              if (status === "done") setPendingPeriodDate(null);
            });
        }}
      />
    </section>
  );
}

export function Registries({ x }: Props) {
  const [id, set] = useState("");
  const [contactCatDraft, setContactCatDraft] = useState<{ key: string; value: string } | null>(
    null,
  );
  const [budgetAccount, setBudgetAccount] = useState("");
  const [pendingBudget, setPendingBudget] = useState<{
    row: Control;
    previousAmount: number;
    form: HTMLFormElement;
  } | null>(null);
  const edit = x.contacts.find((c) => c.id === id);
  const contactCatValue =
    contactCatDraft && contactCatDraft.key === (edit?.id ?? "__new__")
      ? contactCatDraft.value
      : (edit?.default_category_id ?? "");
  const budget = x.page === "orcamento";
  const resultAnalyticAccounts = x.analytic.filter((a) => a.nature === 4);
  const rows = x.items.filter((r) =>
    budget
      ? r.kind === "budget" &&
        r.date.slice(0, 7) >= x.start.slice(0, 7) &&
        r.date.slice(0, 7) <= x.end.slice(0, 7)
      : r.kind === "center",
  );
  if (x.page === "contatos")
    return (
      <>
        <form
          key={id}
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget,
              f = new FormData(form);
            void x.run(
              async () => {
                await saveContact(x.e, x.u, id || null, {
                  legal_name: field(f, "name"),
                  tax_id: field(f, "tax") || null,
                  kind: field(f, "kind"),
                  person_type: field(f, "type"),
                  default_category_id: field(f, "category") || null,
                  display_name: edit?.display_name ?? null,
                  default_reference: edit?.default_reference ?? null,
                  notes: edit?.notes ?? null,
                  is_active: true,
                });
                clearCatalogCache(x.u, x.e, "contacts");
                form.reset();
                set("");
              },
              "Contato salvo",
              { invalidate: [["contacts", x.e, x.u]] },
            );
          }}
        >
          <label>
            Nome
            <input required name="name" defaultValue={edit?.legal_name} />
          </label>
          <label>
            CPF / CNPJ
            <input name="tax" defaultValue={edit?.tax_id ?? ""} />
          </label>
          <label>
            Tipo
            <select name="type" defaultValue={edit?.person_type}>
              <option value="pj">PJ</option>
              <option value="pf">PF</option>
            </select>
          </label>
          <label>
            Relação
            <select name="kind" defaultValue={edit?.kind}>
              <option value="both">Ambos</option>
              <option value="supplier">Fornecedor</option>
              <option value="customer">Cliente</option>
            </select>
          </label>
          <label>
            Categoria padrão
            <CategoryPicker
              name="category"
              categories={x.categories}
              accounts={x.accounts}
              entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
              value={contactCatValue}
              onValueChange={(nextId) =>
                setContactCatDraft({ key: edit?.id ?? "__new__", value: nextId })
              }
              clearOption={{ value: "", label: "Sem categoria" }}
              placeholder="Sem categoria"
              size="sm"
              className="min-w-[220px]"
            />
          </label>
          <button>{edit ? "Atualizar" : "Cadastrar"}</button>
        </form>
        <Grid
          headers={["Nome", "Documento", "Relação", "Ativo"]}
          rows={x.contacts.map((c) => [
            c.legal_name,
            c.tax_id,
            c.kind,
            c.is_active ? "Sim" : "Não",
          ])}
          action={(i) => {
            const c = x.contacts[i]!;
            return (
              <>
                <button onClick={() => set(c.id)}>Editar</button>
                <button
                  onClick={() =>
                    void x.run(
                      async () => {
                        await toggleContactActive(x.e, c.id, !c.is_active);
                        clearCatalogCache(x.u, x.e, "contacts");
                      },
                      c.is_active ? "Contato inativado" : "Contato ativado",
                      { invalidate: [["contacts", x.e, x.u]] },
                    )
                  }
                >
                  {c.is_active ? "Inativar" : "Ativar"}
                </button>
              </>
            );
          }}
        />
      </>
    );
  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget,
            f = new FormData(form);
          try {
            const account = field(f, "account"),
              date = field(f, "month") + "-01";
            const row = budget
              ? record(
                  "budget",
                  x.accountById.get(account)!.description,
                  date,
                  readAmount(field(f, "value")),
                  { account },
                  "budget_" + date + "_" + account,
                )
              : record("center", field(f, "name"));
            const existingRow = x.byId.get(row.id);
            if (existingRow) {
              setPendingBudget({ row, previousAmount: existingRow.amount, form });
              return;
            }
            void x
              .run(async () => {
                await x.save([row], budget ? "Orçamento" : "Centro de custo");
              })
              .then((status) => {
                if (status === "done") form.reset();
              });
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Confira os dados informados");
          }
        }}
      >
        {budget ? (
          <>
            <label>
              Mês
              <input type="month" name="month" defaultValue={x.start.slice(0, 7)} required />
            </label>
            <label>
              Conta
              <AccountCombobox
                name="account"
                accounts={resultAnalyticAccounts}
                allAccountsOverride={x.accounts}
                entityContext={{ entityId: x.e, ownerId: x.u, canEdit: x.canEdit }}
                value={budgetAccount || (resultAnalyticAccounts[0]?.id ?? "")}
                onValueChange={setBudgetAccount}
                placeholder="Selecione a conta de resultado..."
                size="sm"
                className="min-w-[260px]"
              />
            </label>
            <label>
              Valor (+ receita / − despesa)
              <input required name="value" />
            </label>
          </>
        ) : (
          <label>
            Nome
            <input name="name" required />
          </label>
        )}
        <button>Salvar</button>
      </form>
      <Grid
        headers={
          budget ? ["Mês", "Descrição", "Orçado", "Realizado", "Desvio"] : ["Centro", "Títulos"]
        }
        rows={rows.map((r) => {
          if (!budget)
            return [r.name, String(x.items.filter((t) => t.data["center"] === r.id).length)];
          const value = sum(
            x.book.rows.filter(
              (l) =>
                l.account_id === r.data["account"] &&
                l.date.slice(0, 7) === r.date.slice(0, 7) &&
                !["opening", "closing"].includes(l.entry.origin),
            ),
            (l) => -l.value,
          );
          return [r.date.slice(0, 7), r.name, r.amount, value, value - r.amount];
        })}
      />
      <ConfirmDialog
        open={pendingBudget !== null}
        title="Substituir valor do orçamento"
        description={
          pendingBudget
            ? `Já existe orçamento para "${pendingBudget.row.name}" em ${pendingBudget.row.date.slice(0, 7)} no valor de ${money(pendingBudget.previousAmount)}. Deseja atualizar para ${money(pendingBudget.row.amount)}?`
            : ""
        }
        confirmLabel="Atualizar orçamento"
        busy={x.busy}
        onCancel={() => setPendingBudget(null)}
        onConfirm={() => {
          const item = pendingBudget;
          if (!item) return;
          void x
            .run(async () => {
              await x.save([item.row], "Orçamento");
            }, "Orçamento atualizado")
            .then((status) => {
              if (status === "done") {
                item.form.reset();
                setPendingBudget(null);
              }
            });
        }}
      />
    </>
  );
}
export function History({ x }: Props) {
  const logsQuery = useInfiniteQuery({
    queryKey: ["audit-logs-page", x.e, x.u, x.start, x.end, DEFAULT_PAGE_SIZE],
    enabled: Boolean(x.e) && Boolean(x.u),
    initialPageParam: null as FirestoreCursor | null,
    queryFn: ({ pageParam }: { pageParam: FirestoreCursor | null }) =>
      listAuditLogsPage(x.e, x.u, {
        startDate: x.start,
        endDate: x.end,
        pageSize: DEFAULT_PAGE_SIZE,
        cursor: pageParam,
      }),
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
  });

  if (logsQuery.isPending) {
    return (
      <p role="status" className="text-muted-foreground">
        Carregando histórico de auditoria…
      </p>
    );
  }
  if (logsQuery.isError) {
    return (
      <div role="alert" className="space-y-2 rounded-xl border border-destructive/30 p-4">
        <p>Não foi possível carregar o histórico: {logsQuery.error.message}</p>
        <button type="button" onClick={() => void logsQuery.refetch()}>
          Tentar novamente
        </button>
      </div>
    );
  }

  const allLogs = logsQuery.data.pages.flatMap((p) => p.items);

  return (
    <div className="space-y-3">
      <Grid
        headers={["Momento", "Ação", "Usuário / titular", "Detalhes"]}
        rows={allLogs.map((r) => [
          r.updated ? new Date(r.updated).toLocaleString("pt-BR") : formatDate(r.date),
          r.name,
          r.data["usuario"] ?? "",
          JSON.stringify(r.data),
        ])}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{allLogs.length} registro(s) de auditoria carregado(s) no período.</span>
        {logsQuery.hasNextPage && (
          <button
            type="button"
            disabled={logsQuery.isFetchingNextPage}
            onClick={() => void logsQuery.fetchNextPage()}
          >
            {logsQuery.isFetchingNextPage
              ? "Carregando mais…"
              : `Carregar mais (${DEFAULT_PAGE_SIZE})`}
          </button>
        )}
      </div>
    </div>
  );
}

export function Backup({ x }: Props) {
  const [file, set] = useState<Archive | null>(null);
  const [fileError, setFileError] = useState("");
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const download = async () => {
    const archive = await snapshot(x.e, x.entity.name, x.u);
    checkArchive(archive, x.u);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(archive)], { type: "application/json" }),
    );
    link.download = "Prisma-" + iso() + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  };
  return (
    <>
      <button disabled={x.busy} onClick={() => void x.run(download, "Cópia gerada")}>
        Exportar dados da entidade em JSON
      </button>
      <p>
        Faça a cópia sem movimentações simultâneas. O arquivo contém informações financeiras e
        cadastrais. Armazene-o em local protegido.
      </p>
      <section>
        <h2>Restaurar em nova entidade</h2>
        <p>
          O sistema valida o titular e as partidas. A nova entidade recebe datas de gravação atuais
          e preserva as datas contábeis. Permissões de consulta não são copiadas. Em caso de
          interrupção, a cópia fica identificada como incompleta.
        </p>
        <input
          type="file"
          accept=".json"
          onChange={async (e) => {
            set(null);
            setFileError("");
            const f = e.target.files?.[0];
            if (!f) return;
            try {
              const data = JSON.parse(await f.text());
              checkArchive(data, x.u);
              set(data);
            } catch (err) {
              const msg =
                err instanceof Error ? err.message : "Arquivo inválido ou de outro titular.";
              setFileError(msg);
              toast.error(msg);
            }
          }}
        />
        {fileError && (
          <p role="alert" className="text-destructive">
            {fileError}
          </p>
        )}
        {file && (
          <p>
            {file.name} · {file.collections.journal_entries.length} lançamentos ·{" "}
            {file.collections.bank_transactions.length} movimentos
          </p>
        )}
        <button disabled={!file || x.busy} onClick={() => setConfirmRestoreOpen(true)}>
          Restaurar cópia
        </button>
        <ConfirmDialog
          open={confirmRestoreOpen && file !== null}
          title="Restaurar cópia em nova entidade"
          description={
            file
              ? `Será criada uma nova entidade independente com ${file.collections.journal_entries.length} lançamentos e ${file.collections.bank_transactions.length} movimentos de "${file.name}". Os dados da entidade atual não serão alterados.`
              : ""
          }
          confirmLabel="Restaurar cópia"
          busy={x.busy}
          onCancel={() => setConfirmRestoreOpen(false)}
          onConfirm={() => {
            const target = file;
            if (!target) return;
            void x
              .run(async () => {
                await restore(target, x.u);
              }, "Cópia restaurada. Confira o seletor de entidades.")
              .then((status) => {
                if (status === "done") {
                  set(null);
                  setConfirmRestoreOpen(false);
                }
              });
          }}
        />
      </section>
    </>
  );
}
