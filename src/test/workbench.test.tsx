import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NAV_GROUPS } from "@/lib/nav";
import { Workbench } from "@/components/workbench/workbench";
import { iso } from "@/lib/books";

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "user", email: "teste@example.com" },
    entity: { id: "ent", name: "Entidade", functionalCurrency: "BRL", role: "owner" },
    canEdit: true,
  }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: "user" }, authReady: true }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: string }) => <a>{children}</a>,
  useSearch: () => ({}),
}));
vi.mock("@/lib/firebase", () => ({
  db: {},
  auth: {},
  OperationType: {},
  handleFirestoreError: () => {
    throw Error("unexpected");
  },
}));
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
const date = iso();
const fixture: Record<string, unknown[]> = {
  accounts: [
    {
      id: "a",
      code: "1",
      nature: 1,
      account_type: "analytic",
      description: "Banco",
      is_active: true,
    },
    {
      id: "b",
      code: "3",
      nature: 4,
      account_type: "analytic",
      description: "Receita",
      is_active: true,
    },
  ],
  "bank-accounts": [{ id: "bb", name: "Banco", ledger_account_id: "a", currency: "BRL" }],
  categories: [{ id: "cat", name: "Receita", ledger_account_id: "b", is_active: true }],
  "financial-transactions": [
    {
      id: "f",
      description: "Pagamento",
      txn_date: date,
      amount: 10,
      accounting_status: "pending",
      bank_account_id: "bb",
      classification_status: "pending",
      updated_at: date,
    },
  ],
  "bank-transactions": [
    {
      id: "t",
      original_description: "Entrada",
      txn_date: date,
      amount: 10,
      bank_account_id: "bb",
      processing_status: "imported",
      updated_at: date,
    },
  ],
  "financial-splits": [],
  "journal-entries": [
    {
      id: "e",
      entry_date: date,
      description: "Receita",
      status: "posted",
      origin: "manual",
      total_credit: 10,
      total_debit: 10,
      updated_at: date,
    },
  ],
  "journal-entry-lines": [
    { entry_id: "e", account_id: "a", debit: 10, credit: 0, line_no: 1 },
    { entry_id: "e", account_id: "b", debit: 0, credit: 10, line_no: 2 },
  ],
};
for (const [k, rows] of Object.entries(fixture)) client.setQueryData([k, "ent"], rows);
client.setQueryData(["contacts", "ent", "user"], []);
client.setQueryData(
  ["controls", "ent", "user"],
  [
    {
      id: "card",
      kind: "card",
      date,
      name: "Cartão",
      amount: 10000,
      data: { close: "20", due: "1" },
    },
    { id: "title", kind: "title", name: "Conta", date, amount: -5000, data: { original: "5000" } },
  ],
);
describe("Páginas do Prisma", () => {
  const existing = [
    "extratos",
    "movimentacoes",
    "importacoes",
    "lancamentos",
    "plano-de-contas",
    "contas-bancarias",
    "categorias",
    "regras-classificacao",
  ];
  for (const item of NAV_GROUPS.flatMap((g) => g.items)) {
    const page = item.to.slice(1);
    if (existing.includes(page)) continue;
    it("renderiza " + item.title, () => {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <Workbench page={page} title={item.title} />
        </QueryClientProvider>,
      );
      expect(html).toContain(item.title);
      expect(html).not.toMatch(/NaN|Conferindo os registros|role="alert"/);
      if (page === "balancete") expect(html).toContain("10,00");
    });
  }
});
