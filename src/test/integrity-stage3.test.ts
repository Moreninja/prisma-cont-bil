import { describe, expect, it, vi, beforeEach } from "vitest";
import { parseStatementInput } from "@/lib/statement-import";
import { findInconsistentNatureAccounts, validateNewAccount } from "@/lib/accounts";
import { analyzeChartImport } from "@/lib/chart-import";

const mockControlsDocs: Array<{ get: (field: string) => unknown }> = [];
const mockFinancialDocs: Array<{ get: (field: string) => unknown }> = [];
const updateDocMock = vi.fn();

vi.mock("@/integrations/firebase/controls", async () => {
  const actual = await vi.importActual<typeof import("@/integrations/firebase/controls")>(
    "@/integrations/firebase/controls",
  );
  return {
    ...actual,
    readAll: async (q: { path?: string }) => {
      if (q.path?.endsWith("/controls")) return { docs: mockControlsDocs };
      if (q.path?.endsWith("/financial_transactions")) return { docs: mockFinancialDocs };
      return { docs: [] };
    },
  };
});

vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, ...segments: string[]) => ({ path: segments.join("/") }),
  doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join("/") }),
  query: (q: { path?: string }) => ({ path: q.path ?? "" }),
  where: () => ({}),
  getDoc: async (ref: { path?: string }) => {
    const p = ref.path ?? "";
    const lockMatch = /\/controls\/lock_(.+)$/.exec(p);
    if (lockMatch) {
      const txnId = lockMatch[1]!;
      const hit = mockControlsDocs.find((d) => {
        if (d.get("data.undone")) return false;
        const bank = String(d.get("data.bank") ?? "");
        return bank.split(",").includes(txnId);
      });
      return {
        exists: () => Boolean(hit),
        get: (field: string) => (field === "data.match" && hit ? "match_1" : hit?.get(field)),
      };
    }
    const ftMatch = /\/financial_transactions\/ft_(.+)$/.exec(p);
    if (ftMatch) {
      const txnId = ftMatch[1]!;
      const hit = mockFinancialDocs.find((d) => d.get("bankTransactionId") === txnId);
      return {
        exists: () => Boolean(hit),
        get: (field: string) => hit?.get(field),
      };
    }
    return { exists: () => false, get: () => undefined };
  },
  serverTimestamp: () => "TS",
  updateDoc: (...args: unknown[]) => updateDocMock(...args),
}));

vi.mock("@/lib/firebase", () => ({
  db: {},
  auth: { currentUser: { uid: "user1" } },
  OperationType: { LIST: "list", GET: "get", WRITE: "write", CREATE: "create", UPDATE: "update" },
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

import { updateBankTransaction } from "@/integrations/firebase/db";

describe("Etapa 3 — Blindagem extrato × razão × plano de contas", () => {
  beforeEach(() => {
    mockControlsDocs.length = 0;
    mockFinancialDocs.length = 0;
    updateDocMock.mockReset();
  });

  it("detecta linhas duplicadas dentro do mesmo arquivo (mesmo externalId ou mesma linha com mesmo saldo)", () => {
    const grid = [
      ["INITIAL_BALANCE", "CREDITS", "DEBITS", "FINAL_BALANCE"],
      ["100,00", "200,00", "0,00", "300,00"],
      [
        "RELEASE_DATE",
        "TRANSACTION_TYPE",
        "REFERENCE_ID",
        "TRANSACTION_NET_AMOUNT",
        "PARTIAL_BALANCE",
      ],
      ["02-01-2026", "Transferência Pix recebida", "EXT999", "200,00", "300,00"],
      ["02-01-2026", "Transferência Pix recebida", "EXT999", "200,00", "300,00"],
    ];

    const res = parseStatementInput(
      { format: "xlsx", grid },
      { bankAccountId: "bank1", currency: "BRL", existingKeys: [] },
    );
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]?.isDuplicate).toBe(false);
    expect(res.rows[0]?.selected).toBe(true);
    expect(res.rows[1]?.isDuplicate).toBe(true);
    expect(res.rows[1]?.selected).toBe(false);
    expect(res.rows[1]?.duplicateReason).toMatch(/repetido neste mesmo arquivo/i);
    expect(res.warnings.some((w) => /duplicada\(s\) dentro do próprio arquivo/i.test(w))).toBe(
      true,
    );
  });

  it("bloqueia ignorar extrato vinculado a lançamento contabilizado ou conciliado", async () => {
    mockFinancialDocs.push({
      get: (field: string) =>
        ({
          bankTransactionId: "btx_1",
          accountingStatus: "posted",
          reconciliationStatus: "pending",
        })[field],
    });

    await expect(
      updateBankTransaction("ent1", "btx_1", { processingStatus: "ignored" }),
    ).rejects.toThrow(/já foi contabilizado/i);
    expect(updateDocMock).not.toHaveBeenCalled();

    // Conciliado
    mockFinancialDocs.length = 0;
    mockControlsDocs.push({
      get: (field: string) =>
        ({
          "data.undone": "",
          "data.bank": "btx_2,btx_3",
        })[field],
    });
    await expect(
      updateBankTransaction("ent1", "btx_2", { processingStatus: "ignored" }),
    ).rejects.toThrow(/conciliado/i);
    expect(updateDocMock).not.toHaveBeenCalled();

    // Sem vínculo: permitido
    mockControlsDocs.length = 0;
    await updateBankTransaction("ent1", "btx_free", { processingStatus: "ignored" });
    expect(updateDocMock).toHaveBeenCalledTimes(1);
  });

  it("rejeita natureza incompatível com grupo/pai no cadastro e importação e diagnostica existentes sem alterar", () => {
    const manualErrors = validateNewAccount(
      {
        code: "3.01",
        description: "Receita Indevida no Grupo 3",
        accountType: "analytic",
        nature: 4,
        currency: "BRL",
      },
      { code: "3", accountType: "synthetic", nature: 3 },
      new Set(["3"]),
    );
    expect(manualErrors.some((e) => /conta superior 3/i.test(e))).toBe(true);

    const rootErrors = validateNewAccount(
      {
        code: "3",
        description: "Grupo 3 com natureza Ativo indevida",
        accountType: "synthetic",
        nature: 1,
        currency: null,
      },
      null,
      new Set(),
    );
    expect(rootErrors.some((e) => /grupo 3/i.test(e))).toBe(true);

    const importIssues = analyzeChartImport(
      [
        {
          line: 2,
          code: "3",
          description: "Patrimônio Líquido",
          type: "S",
          currency: "",
          parentCode: "",
          level: "1",
          nature: "3",
        },
        {
          line: 3,
          code: "3.01",
          description: "Conta errada",
          type: "A",
          currency: "BRL",
          parentCode: "3",
          level: "2",
          nature: "4",
        },
      ],
      new Set(),
    );
    expect(
      importIssues.some(
        (i) => i.code === "3.01" && i.kind === "nature_mismatch" && i.severity === "blocking",
      ),
    ).toBe(true);

    const existing = [
      { id: "a1", code: "3", description: "Resultado", nature: 1, parent_id: null },
      { id: "a2", code: "1.01", description: "Caixa", nature: 1, parent_id: null },
    ];
    const diag = findInconsistentNatureAccounts(existing);
    expect(diag).toHaveLength(1);
    expect(diag[0]?.account.code).toBe("3");
    expect(existing[0]?.nature).toBe(1); // untouched
  });
});
