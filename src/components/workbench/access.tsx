import { useState } from "react";
import { getDoc } from "firebase/firestore";
import { controlRef } from "@/integrations/firebase/controls";
import { listChartAccounts } from "@/integrations/firebase/db";
import { listJournalEntries, listJournalEntryLines } from "@/integrations/firebase/accounting-db";
import { balances, ledger } from "@/lib/books";
import { Grid, field, record, type Props } from "./shared";

export function Access({ x }: Props) {
  const [report, set] = useState<ReturnType<typeof balances>>([]);
  const [source, label] = useState("");
  const grants = x.items.filter((r) => r.kind === "access" && r.data["enabled"] === "yes");
  return (
    <section>
      <h2>Usuários e permissões</h2>
      <p>
        Seu UID é <code>{x.u}</code>. Código da entidade <code>{x.e}</code>.
      </p>
      <p>
        A consulta permite ler o plano e o Diário completos, inclusive rascunhos e históricos. Não
        concede edição. Confirme a identidade do destinatário antes de autorizar.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const id = field(new FormData(e.currentTarget), "uid");
          if (id === x.u || !confirm("Autorizar consulta contábil ao UID " + id + "?")) return;
          void x.run(() =>
            x.save(
              [record("access", x.entity.name, "", 0, { enabled: "yes", uid: id }, "access_" + id)],
              "Autorização de consulta",
            ),
          );
        }}
      >
        <label>
          UID do leitor
          <input name="uid" required maxLength={110} pattern="[a-zA-Z0-9_]+" />
        </label>
        <button>Autorizar leitura</button>
      </form>
      {grants.map((r) => (
        <div key={r.id}>
          {r.data["uid"]}{" "}
          <button
            onClick={() =>
              void x.run(() =>
                x.save([{ ...r, data: { ...r.data, enabled: "no" } }], "Revogação de consulta"),
              )
            }
          >
            Revogar
          </button>
        </div>
      ))}
      <h2>Consultar entidade compartilhada</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget),
            id = field(f, "entity");
          set([]);
          label("");
          void x.run(async () => {
            const grant = await getDoc(controlRef(id, "access_" + x.u));
            if (grant.get("data.enabled") !== "yes") throw Error("Sem permissão");
            const uid = grant.get("ownerId");
            const [a, h, l] = await Promise.all([
              listChartAccounts(id, uid),
              listJournalEntries(id, uid),
              listJournalEntryLines(id, uid),
            ]);
            const book = ledger(h, l);
            if (book.invalid.length) throw Error("Diário incompleto");
            const from = field(f, "from"),
              to = field(f, "to");
            if (from > to) throw Error("Confira o período");
            label(grant.get("name") + " · " + from + " — " + to);
            set(balances(a, book.rows, from, to));
          }, "Consulta concluída");
        }}
      >
        <label>
          Código da entidade
          <input name="entity" required />
        </label>
        <label>
          De
          <input name="from" type="date" defaultValue={x.start} required />
        </label>
        <label>
          Até
          <input name="to" type="date" defaultValue={x.end} required />
        </label>
        <button>Consultar balancete</button>
      </form>
      {source && (
        <>
          <h2>{source}</h2>
          <Grid
            headers={["Código", "Conta", "Inicial", "Débito", "Crédito", "Saldo"]}
            rows={report.map((r) => [
              r.account.code,
              r.account.description,
              r.opening,
              r.debit,
              r.credit,
              r.balance,
            ])}
          />
        </>
      )}
    </section>
  );
}
