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
    // A closed date in any chunk must reject the entire selection before starting a batch.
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
    expect((await db.listImportBatches(e, u)).some((b) => b.file_sha256 === many.fileSha256)).toBe(
      false,
    );
    const { controls } = await import("@/integrations/firebase/controls");
    const period = (await controls(e, u)).find((r) => r.id === "period")!;
    await saveControls(e, u, [{ ...period, date: "" }], "Reabrir");
    // Simulate a rule rejection in chunk two, keeping the same source identity on retry.
    const invalid = structuredClone(many);
    Object.assign(invalid.rows[300]!, { processingStatus: "invalid" });
    await expect(db.confirmStatementImport(e, u, invalid)).rejects.toThrow();
    const partial = (await db.listImportBatches(e, u)).find((b) => b.status === "failed");
    expect(partial?.imported_count).toBe(300);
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

test.runIf(process.env["PRISMA_EMULATOR"] === "1")(
  "faturas em blocos, vínculo semanal, baixa, retomada e exclusão sem reversão",
  async () => {
    const { controls, getControlById } = await import("@/integrations/firebase/controls");
    const { ledger, summarizeResult } = await import("@/lib/books");
    const { collectLedger, invoices, projected, propose } = await import("@/lib/card-bills");
    const { saveBill, linkPayment } = await import("@/integrations/firebase/card-bills");
    const { rebuildMonthlyAggregatesFromData, loadMonthlyAggregates } =
      await import("@/integrations/firebase/monthly-aggregates");
    const { emptyItem } = await import("@/lib/card-layout");
    const uid = "teste",
      entity = (await db.createUserEntity(uid, "Cartões fictícios")).id;
    for (const [code, nature] of [
      ["1", 1],
      ["2", 2],
      ["3", 4],
    ] as const)
      await db.createChartAccount(entity, uid, {
        code,
        nature,
        description: "Conta " + code,
        account_type: "analytic",
        currency: "BRL",
        parent_id: null,
        is_active: true,
      });
    const accounts = await db.listChartAccounts(entity, uid);
    const ids = new Map(accounts.map((a) => [a.nature, a.id]));
    const accountsById = new Map(accounts.map((a) => [a.id, a]));
    const liability = ids.get(2)!,
      expense = ids.get(4)!,
      bank = ids.get(1)!;
    const card = {
      id: "card_demo",
      name: "Teste",
      kind: "card",
      amount: 200000,
      date: "2026-01-01",
      data: { liability, due: "5", close: "25" },
    };
    await saveControls(entity, uid, [card], "Teste");
    const post = (date: string, amount: number, debit: string, credit: string) =>
      journal.createJournalEntryWithLines(entity, uid, {
        entryDate: date,
        origin: "manual",
        description: "Teste",
        accountsById,
        postImmediately: true,
        lines: [debit, credit].map((account_id, k) => ({
          account_id,
          debit: k ? 0 : amount,
          credit: k ? amount : 0,
          memo: null,
          contact_id: null,
          currency: "BRL",
        })),
      });
    await post("2026-01-12", 10, expense, liability);
    const read = async () => {
      const [entries, lines, all] = await Promise.all([
        journal.listJournalEntries(entity, uid),
        journal.listJournalEntryLines(entity, uid),
        controls(entity, uid),
      ]);
      const rows = ledger(entries, lines).rows;
      const ctx = {
        card,
        bills: invoices(all, card.id),
        ledger: collectLedger(rows, liability, accountsById, new Set([bank])),
        accounts: accountsById,
        closed: "",
        payments: all.filter((r) => r.kind === "card_payment"),
      };
      return { ctx, lines, entries, rows, controls: all, uid, entity };
    };
    const first = await read();
    await rebuildMonthlyAggregatesFromData(entity, uid, first.entries, first.lines);
    const review = propose(
      {
        bank: "Fictício",
        close: "2026-01-25",
        due: "2026-02-05",
        total: 14000,
        minimum: 1000,
        previous: 0,
        items: [1000, 10000, 1000, 1000, 1000].map((amount, i) => ({
          ...emptyItem(),
          amount,
          description: "Compra " + i,
          date: "2026-01-" + (12 + i),
        })),
      },
      first.ctx,
      "a",
    );
    expect(review.items[0]!.choice).toBe(first.entries[0]!.id);
    for (const r of review.items.slice(1))
      Object.assign(r, { choice: "new", account: expense, confirmed: true });
    Object.assign(review.items[1]!, { count: 12, full: 120000 });
    await expect(
      saveBill(first, review, false, () => {
        throw Error("interrupção simulada");
      }),
    ).rejects.toThrow("interrupção simulada");
    const interrupted = await read();
    const partial = interrupted.controls.find((c) => c.kind === "card_invoice")!;
    expect(partial.data["cursor"]).toBe("3");
    expect(interrupted.ctx.bills).toHaveLength(0);
    await saveBill(interrupted, partial);
    const imported = await read();
    const bill = imported.ctx.bills[0]!;
    expect(imported.entries).toHaveLength(5);
    const weeklyLock = "cp_" + first.entries[0]!.id;
    expect((await getControlById(entity, weeklyLock))?.data["bill"]).toBe(bill.id);
    expect(summarizeResult(imported.rows, accountsById).expense).toBe(124000);
    expect(
      (await loadMonthlyAggregates(entity, uid)).byMonth.get("2026-01")?.get(expense)?.normalDebit,
    ).toBe(124000);
    await expect(saveBill(first, review)).rejects.toThrow();
    await expect(saveBill(imported, review)).rejects.toThrow();
    await post("2026-02-05", 140, liability, bank);
    const paid = await read();
    const payment = paid.ctx.ledger.find((c) => c.bank)!;
    await db.saveBankAccount(entity, uid, null, {
      name: "Conta teste",
      institution_name: "Instituição",
      bank_code: null,
      branch: null,
      account_number: null,
      account_type: "checking",
      currency: "BRL",
      ledger_account_id: bank,
      opening_balance: null,
      opening_balance_date: null,
      color: null,
      is_active: true,
    });
    const bankAccount = (await db.listBankAccounts(entity, uid))[0]!;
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
          txnDate: "2026-02-05",
          sequence: 1,
          originalDescription: "Movimento",
          originalHistory: null,
          complement: null,
          externalId: null,
          amount: -140,
          direction: "out",
          bankBalance: null,
          sourceRef: null,
          dedupeHash: "abc123456",
          processingStatus: "imported",
        },
      ],
    };
    await db.confirmStatementImport(entity, uid, input);
    const [txn] = await db.listBankTransactions(entity, uid);
    const bankLine = paid.lines.find((l) => l.entry_id === payment.id && l.account_id === bank)!;
    const matchControl = {
      id: "match_demo",
      kind: "match",
      name: "Teste",
      date: payment.date,
      amount: payment.amount,
      data: { account: bankAccount.id, ledger: bankLine.id, bank: txn!.id, mode: "manual" },
    };
    const match = {
      entityId: entity,
      ownerId: uid,
      ledgerAccountId: bank,
      allLines: paid.lines,
      allFinancial: [],
      matchControl,
    };
    await expect(
      linkPayment(paid, bill, payment, false, {
        ...match,
        matchControl: { ...matchControl, data: { ...matchControl.data, account: "errada" } },
      }),
    ).rejects.toThrow();
    expect((await read()).ctx.payments).toHaveLength(0);
    await linkPayment(paid, bill, payment, false, match);
    const linked = await read();
    expect(linked.controls.find((c) => c.id === "lock_" + txn!.id)?.data["match"]).toBe(
      matchControl.id,
    );
    expect(linked.controls.find((c) => c.id === "lock_" + bankLine.id)?.data["match"]).toBe(
      matchControl.id,
    );
    expect(summarizeResult(linked.rows, accountsById).expense).toBe(124000);
    expect(projected(linked.controls)).toHaveLength(11);
    const lot = linked.controls.find((c) => c.id === bill.id)!;
    await expect(saveBill(linked, lot, true)).rejects.toThrow("vínculos");
    await linkPayment(linked, bill, payment, true);
    await saveControls(
      entity,
      uid,
      [{ id: "period", date: "2026-01-31", amount: 0, name: "Fechado", kind: "period", data: {} }],
      "Fechar",
    );
    await expect(saveBill(await read(), lot, true)).rejects.toThrow("encerrado");
    const period = (await getControlById(entity, "period"))!;
    await saveControls(entity, uid, [{ ...period, date: "" }], "Reabrir");
    await saveBill(await read(), lot, true);
    const restored = await read();
    expect(restored.ctx.bills).toHaveLength(0);
    expect(restored.lines).toHaveLength(4);
    expect(await getControlById(entity, weeklyLock)).toBeNull();
    expect(restored.entries.map((e) => e.origin)).toEqual(["manual", "manual"]);
    expect(summarizeResult(restored.rows, accountsById).expense).toBe(1000);
    expect(
      (await loadMonthlyAggregates(entity, uid)).byMonth.get("2026-01")?.get(expense)?.normalDebit,
    ).toBe(1000);
  },
  60000,
);
