// @vitest-environment node
import { test, expect, vi } from "vitest";
import * as db from "@/integrations/firebase/db";
import * as journal from "@/integrations/firebase/accounting-db";
import { restore, snapshot } from "@/integrations/firebase/archive";
import { saveControls } from "@/integrations/firebase/controls";
import { deleteJournalEntriesPermanently } from "@/integrations/firebase/journal-delete";
vi.mock("@/lib/firebase", async () => {
  const { initializeApp } = await import("firebase/app");
  const { getFirestore, connectFirestoreEmulator } = await import("firebase/firestore");
  const db = getFirestore(initializeApp({ projectId: "demo-prisma" }, "local-integration"));
  connectFirestoreEmulator(db, "127.0.0.1", 8778, {
    mockUserToken: { sub: "teste", email_verified: true },
  });
  return {
    db,
    auth: { currentUser: { uid: "teste" } },
    OperationType: {},
    handleFirestoreError: (e: Error) => {
      throw e;
    },
  };
});
test.runIf(process.env["PRISMA_EMULATOR"] === "1")(
  "importação, concorrência, competência, exclusão definitiva e bloqueio",
  async () => {
    const u = "teste";
    const e = (await db.createUserEntity(u, "Testes")).id;
    for (const [code, nature] of [
      ["1", 1],
      ["2", 2],
      ["3", 4],
    ] as const)
      await db.createChartAccount(e, u, {
        code,
        nature,
        description: "Conta " + code,
        account_type: "analytic",
        currency: "BRL",
        parent_id: null,
        is_active: true,
      });
    const accounts = await db.listChartAccounts(e, u);
    const accountsById = new Map(accounts.map((a) => [a.id, a]));
    await db.saveBankAccount(e, u, null, {
      name: "Conta teste",
      institution_name: "Instituição",
      bank_code: null,
      branch: null,
      account_number: null,
      account_type: "checking",
      currency: "BRL",
      ledger_account_id: accounts[0]!.id,
      opening_balance: null,
      opening_balance_date: null,
      color: null,
      is_active: true,
    });
    const bankAccount = (await db.listBankAccounts(e, u))[0]!;
    const input: db.ConfirmStatementImportInput = {
      bankAccountId: bankAccount.id,
      fileName: "exemplo.csv",
      fileSha256: "a".repeat(64),
      format: "csv",
      parserName: "csv",
      detectedInstitution: null,
      periodStart: null,
      periodEnd: null,
      openingBalance: null,
      closingBalance: null,
      computedClosingBalance: null,
      balanceDiff: null,
      currency: "BRL",
      totalRows: 1,
      duplicateCount: 0,
      ignoredCount: 0,
      rows: [
        {
          txnDate: "2026-11-10",
          sequence: 1,
          originalDescription: "Movimento",
          originalHistory: null,
          complement: null,
          externalId: null,
          amount: -100,
          direction: "out",
          bankBalance: null,
          sourceRef: null,
          dedupeHash: "abc123456",
          processingStatus: "imported",
        },
      ],
    };
    const imp = await db.confirmStatementImport(e, u, input);
    await expect(db.confirmStatementImport(e, u, input)).rejects.toThrow();
    const rows = await db.listBankTransactions(e, u);
    expect(rows.length).toBe(1);
    await journal.syncBankTransactionsToFinancial(e, u, rows, []);
    await expect(db.deleteImportBatchWithTransactions(e, u, imp.batchId)).rejects.toThrow();
    const f = (await journal.listFinancialTransactions(e, u))[0]!;
    await journal.updateFinancialClassification(e, f.id, {
      categoryId: "cat",
      classificationStatus: "classified",
      competenceDate: "2026-10-31",
    });
    const txn = (await journal.listFinancialTransactions(e, u))[0]!;
    await saveControls(
      e,
      u,
      [
        {
          id: "policy",
          kind: "policy",
          date: "",
          amount: 0,
          name: "Regime",
          data: { payable: accounts[1]!.id },
        },
      ],
      "Parâmetros",
    );
    const params = {
      txn,
      bankAccount,
      accountsById,
      categoriesById: new Map([
        ["cat", { id: "cat", name: "Luz", ledger_account_id: accounts[2]!.id, is_active: true }],
      ]),
      splits: [],
    };
    const results = await Promise.allSettled(
      [1, 2].map(() => journal.postFinancialTransactionToLedger(e, u, params)),
    );
    if (results.every((r) => r.status === "rejected")) throw results[0]!.reason;
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const entries = await journal.listJournalEntries(e, u);
    expect(entries).toHaveLength(2);
    await deleteJournalEntriesPermanently(e, u, [entries[0]!.id]);
    expect(await journal.listJournalEntries(e, u)).toHaveLength(0);
    const retry = { ...params, txn: (await journal.listFinancialTransactions(e, u))[0]! };
    await journal.postFinancialTransactionToLedger(e, u, retry);
    const reposted = await journal.listJournalEntries(e, u);
    expect(reposted).toHaveLength(2);
    await saveControls(
      e,
      u,
      [{ id: "period", kind: "period", date: "2026-11-30", name: "Fechado", amount: 0, data: {} }],
      "Fechamento",
    );
    await expect(
      journal.createJournalEntryWithLines(e, u, {
        entryDate: "2026-11-01",
        description: "Teste",
        origin: "manual",
        lines: (await journal.listJournalEntryLines(e, u)).filter(
          (l) => l.entry_id === reposted[0]!.id,
        ),
        accountsById,
        postImmediately: true,
      }),
    ).rejects.toThrow();
    const restored = await restore(await snapshot(e, "Testes", u), u);
    expect(await journal.listJournalEntries(restored, u)).toHaveLength(2);
    // Fail after the first chunk, verify isolation and resume at the stored cursor.
    const many = {
      ...input,
      fileSha256: "b".repeat(64),
      totalRows: 501,
      rows: Array.from({ length: 501 }, (_, i) => ({
        ...input.rows[0]!,
        txnDate: i === 300 ? "2026-11-20" : "2026-12-10",
        amount: -1.23,
        sequence: i,
        dedupeHash: "unique_key_" + i,
      })),
    };
    await expect(db.confirmStatementImport(e, u, many)).rejects.toThrow();
    expect(await db.listBankTransactions(e, u)).toHaveLength(1);
    const partial = (await db.listImportBatches(e, u)).find((b) => b.status === "failed");
    expect(partial?.imported_count).toBe(300);
    const { controls } = await import("@/integrations/firebase/controls");
    const period = (await controls(e, u)).find((r) => r.id === "period")!;
    await saveControls(e, u, [{ ...period, date: "" }], "Reabrir");
    await db.confirmStatementImport(e, u, many);
    const complete = await db.listBankTransactions(e, u);
    expect(complete).toHaveLength(502);
    expect(new Set(complete.map((t) => t.id)).size).toBe(502);
  },
  40000,
);
test.runIf(process.env["PRISMA_EMULATOR"] === "1")(
  "leitor autorizado só consulta o Diário, com revogação",
  async () => {
    const { initializeApp } = await import("firebase/app");
    const { db: owner } = await import("@/lib/firebase");
    const { getFirestore, connectFirestoreEmulator, getDocs, collection, doc, updateDoc } =
      await import("firebase/firestore");
    const reader = getFirestore(initializeApp({ projectId: "demo-prisma" }, "reader"));
    connectFirestoreEmulator(reader, "127.0.0.1", 8778, {
      mockUserToken: { sub: "visitante", email_verified: true },
    });
    const u = "teste",
      e = (await db.createUserEntity(u, "Leitura")).id;
    const rows = () => getDocs(collection(reader, "entities", e, "chart_of_accounts"));
    const id = await db.createChartAccount(e, u, {
      code: "1",
      description: "Conta",
      nature: 1,
      account_type: "analytic",
      currency: "BRL",
      is_active: true,
      parent_id: null,
    });
    await expect(rows()).rejects.toThrow();
    await saveControls(
      e,
      u,
      [
        {
          id: "access_visitante",
          kind: "access",
          name: "Leitor",
          date: "",
          amount: 0,
          data: { enabled: "yes", uid: "visitante" },
        },
      ],
      "Conceder leitura",
    );
    expect((await rows()).size).toBe(1);
    await expect(getDocs(collection(reader, "entities", e, "bank_transactions"))).rejects.toThrow();
    await expect(
      updateDoc(doc(reader, "entities", e, "chart_of_accounts", id), { description: "Alteração" }),
    ).rejects.toThrow();
    const { controls } = await import("@/integrations/firebase/controls");
    const grant = (await controls(e, u)).find((r) => r.kind === "access")!;
    await saveControls(
      e,
      u,
      [{ ...grant, data: { ...grant.data, enabled: "no" } }],
      "Revogar leitura",
    );
    await expect(rows()).rejects.toThrow();
    expect(owner).toBeDefined();
  },
  30000,
);
