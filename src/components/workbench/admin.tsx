import { Access } from "./access";
import { useState } from "react";
import { Accounts, field, Grid, record, readAmount, type Props } from "./shared";
import { saveContact, toggleContactActive } from "@/integrations/firebase/db";
import { iso, sum } from "@/lib/books";
import { formatDate } from "@/lib/format";
import { natureLabel } from "@/lib/accounts";
import { snapshot, restore, checkArchive, type Archive } from "@/integrations/firebase/archive";

export function Settings({ x }: Props) {
  const policy = x.byId.get("policy")?.data ?? {};
  const [category, setCategory] = useState("");
  const [account, setAccount] = useState("");
  const a = x.accountById.get(account);
  const param = (key: string) => x.byId.get(key)?.data[account] ?? "";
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
        <form
          key={category}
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
              <select name={key} defaultValue={policy[key] ?? ""}>
                <option value="">Não definida</option>
                <Accounts x={x} />
              </select>
            </label>
          ))}
          <label>
            Exceção por categoria
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">Padrão</option>
              {x.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {category && (
            <label>
              Transitória
              <select defaultValue={policy[category] ?? ""} name="clearing">
                <option value="">Usar padrão</option>
                <Accounts x={x} />
              </select>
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
        <select value={account} onChange={(e) => setAccount(e.target.value)}>
          <option value="">Escolha uma conta</option>
          <Accounts x={x} />
        </select>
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
  const change = (value: string) => {
    const reason = prompt(
      value
        ? "Justificativa para encerramento até " + formatDate(value)
        : "Justificativa para reabertura",
    );
    if (!reason?.trim()) return;
    void x.run(() =>
      x.save(
        [record("period", reason, value, 0, {}, "period")],
        (value ? "Encerramento até " + formatDate(value) : "Reabertura") + " · " + reason,
      ),
    );
  };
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
          onClick={() => change(date)}
        >
          Encerrar até a data
        </button>
        {until && <button onClick={() => change("")}>Reabrir</button>}
      </div>
      <p>
        {drafts.length} rascunhos · {pending.length} movimentos pendentes · {missing.length}{" "}
        extratos sem vínculo
      </p>
    </section>
  );
}

export function Registries({ x }: Props) {
  const [id, set] = useState("");
  const edit = x.contacts.find((c) => c.id === id);
  const budget = x.page === "orcamento";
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
            void x.run(async () => {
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
              form.reset();
              set("");
            });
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
            <select name="category" defaultValue={edit?.default_category_id ?? ""}>
              <option value="">Sem categoria</option>
              {x.categories.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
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
                  onClick={() => void x.run(() => toggleContactActive(x.e, c.id, !c.is_active))}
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
          void x.run(async () => {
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
            if (x.byId.has(row.id) && !confirm("Atualizar valor do orçamento?")) return;
            await x.save([row], budget ? "Orçamento" : "Centro de custo");
            form.reset();
          });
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
              <select name="account" required>
                {x.analytic
                  .filter((a) => a.nature === 4)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} · {a.description}
                    </option>
                  ))}
              </select>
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
    </>
  );
}
export function History({ x }: Props) {
  const logs = x.items
    .filter((r) => r.kind === "log")
    .map((r) => [r.updated ?? "", r.name, r.data["usuario"] ?? "", JSON.stringify(r.data)]);
  const origins = [
    ...x.entries,
    ...x.financial,
    ...x.accounts,
    ...x.transactions,
    ...x.categories,
    ...x.banks,
    ...x.contacts,
  ].map((r) => [r.updated_at, "Última versão", x.u, r.id]);
  return (
    <Grid
      headers={["Momento", "Ação", "Usuário / titular", "Detalhes"]}
      rows={[...logs, ...origins]
        .filter((r) => x.within((r[0] ?? "").slice(0, 10)))
        .sort((a, b) => b[0]!.localeCompare(a[0]!))
        .map(([date, ...r]) => [new Date(date!).toLocaleString("pt-BR"), ...r])}
    />
  );
}

export function Backup({ x }: Props) {
  const [file, set] = useState<Archive | null>(null);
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
            const f = e.target.files?.[0];
            if (!f) return;
            try {
              const data = JSON.parse(await f.text());
              checkArchive(data, x.u);
              set(data);
            } catch {
              alert("Arquivo inválido ou de outro titular.");
            }
          }}
        />
        {file && (
          <p>
            {file.name} · {file.collections.journal_entries.length} lançamentos ·{" "}
            {file.collections.bank_transactions.length} movimentos
          </p>
        )}
        <button
          disabled={!file || x.busy}
          onClick={() => {
            if (file && confirm("Criar uma entidade independente com estes dados?"))
              void x.run(async () => {
                await restore(file, x.u);
                set(null);
              }, "Cópia restaurada. Confira o seletor de entidades.");
          }}
        >
          Restaurar cópia
        </button>
      </section>
    </>
  );
}
