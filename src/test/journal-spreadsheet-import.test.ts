import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateJournalSpreadsheetImport,
  normalizeAccountName,
  parseExcelOrTextDate,
  parseJournalWorkbookBuffer,
  parsePositiveAmountCents,
  resolvePlanAccountsToCreate,
  type ExistingAccountLike,
  type ParsedJournalWorkbook,
} from "@/lib/journal-spreadsheet-import";
import {
  JOURNAL_IMPORT_CHUNK,
  analyzeJournalImportBatchUndo,
  entryBelongsToJournalImportBatch,
  executeJournalImportBatchUndo,
  executeJournalSpreadsheetImport,
  extractJournalImportBatches,
  type JournalImportChunkEntry,
  type JournalSpreadsheetImportStore,
} from "@/integrations/firebase/journal-spreadsheet-import";
import {
  evaluateJournalEntriesDeletion,
  executeJournalEntriesDeletion,
  JournalDeletionBlockedError,
  type JournalDeleteUnit,
  type JournalDeletionDataset,
  type JournalDeletionStore,
} from "@/integrations/firebase/journal-delete";
import { balances, ledger, summarizeResult } from "@/lib/books";
import { allowedNaturesForCode, expectedNatureForCode } from "@/lib/accounts";
import type { Control } from "@/integrations/firebase/controls";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}

function makeAccount(
  overrides: Partial<ExistingAccountLike> & { id: string; code: string; description: string },
): ExistingAccountLike {
  return {
    account_type: "analytic",
    parent_id: null,
    level: overrides.code.split(".").length,
    nature: 1,
    currency: "BRL",
    is_active: true,
    ...overrides,
  };
}

function createInMemoryJournalImportStore(initial?: {
  controls?: Control[];
  entries?: JournalEntryRecord[];
  lines?: JournalEntryLineRecord[];
  financial?: FinancialTransactionRecord[];
  failOnChunk?: number;
}) {
  const controlsMap = new Map<string, Control>(
    (initial?.controls ?? []).map((c) => [c.id, { ...c, data: { ...c.data } }]),
  );
  const entriesMap = new Map<string, JournalEntryRecord>(
    (initial?.entries ?? []).map((e) => [e.id, { ...e }]),
  );
  const linesMap = new Map<string, JournalEntryLineRecord>(
    (initial?.lines ?? []).map((l) => [l.id, { ...l }]),
  );
  const financialMap = new Map<string, FinancialTransactionRecord>(
    (initial?.financial ?? []).map((f) => [f.id, { ...f }]),
  );
  const audits: Array<{ title: string; details: Record<string, string> }> = [];
  const chunkSizes: number[] = [];
  let chunkCallCount = 0;
  let failOnChunk = initial?.failOnChunk ?? -1;

  const deletionStore: JournalDeletionStore = {
    async loadDataset(selectedEntryIds: readonly string[]): Promise<JournalDeletionDataset> {
      return {
        selectedEntryIds,
        allEntries: [...entriesMap.values()],
        allLines: [...linesMap.values()],
        allFinancial: [...financialMap.values()],
        allControls: [...controlsMap.values()],
      };
    },
    async deleteSimpleBatch(units: readonly JournalDeleteUnit[]) {
      let deletedEntries = 0;
      let deletedLines = 0;
      let skipped = 0;
      for (const unit of units) {
        for (const e of unit.entries) {
          if (!entriesMap.has(e.id)) {
            skipped += 1;
            continue;
          }
          for (const l of unit.linesByEntryId.get(e.id) ?? []) {
            if (linesMap.delete(l.id)) deletedLines += 1;
          }
          entriesMap.delete(e.id);
          deletedEntries += 1;
        }
      }
      return { deletedEntries, deletedLines, skipped, returnedMovements: 0 };
    },
    async deleteTitleLinkedUnit() {
      return {
        deletedEntries: 0,
        deletedLines: 0,
        skipped: 0,
        returnedMovements: 0,
        deletedDirectMovements: 0,
        unlinkedTitles: 0,
      };
    },
    async writeAuditSummary(title, details) {
      audits.push({ title, details });
    },
  };

  const store: JournalSpreadsheetImportStore = {
    async loadControls() {
      return [...controlsMap.values()];
    },
    async loadExistingEntryKeys() {
      const keys = new Set<string>();
      for (const e of entriesMap.values()) {
        keys.add(e.id);
        if (e.idempotency_key) keys.add(e.idempotency_key);
      }
      return keys;
    },
    async upsertBatchControl(batch: Control) {
      controlsMap.set(batch.id, {
        ...batch,
        data: { ...batch.data },
        updated: new Date().toISOString(),
      });
    },
    async writeJournalChunk(entries: readonly JournalImportChunkEntry[]) {
      expect(entries.length).toBeLessThanOrEqual(JOURNAL_IMPORT_CHUNK);
      chunkSizes.push(entries.length);
      chunkCallCount += 1;
      if (failOnChunk > 0 && chunkCallCount === failOnChunk) {
        failOnChunk = -1;
        throw new Error("Falha simulada de rede no meio da importação");
      }
      const now = new Date().toISOString();
      for (const item of entries) {
        entriesMap.set(item.entryId, {
          id: item.entryId,
          entity_id: "ent_1",
          entry_date: item.entryDate,
          description: item.description,
          origin: item.origin,
          status: "posted",
          total_debit: item.amountCents / 100,
          total_credit: item.amountCents / 100,
          idempotency_key: item.idempotencyKey,
          reversal_of: null,
          reversed_by: null,
          financial_transaction_id: null,
          created_at: now,
          updated_at: now,
        });
        linesMap.set(item.debitLineId, {
          id: item.debitLineId,
          entity_id: "ent_1",
          entry_id: item.entryId,
          line_no: 1,
          account_id: item.debitAccountId,
          debit: item.amountCents / 100,
          credit: 0,
          memo: null,
          contact_id: null,
          currency: item.currency,
          created_at: now,
          updated_at: now,
        });
        linesMap.set(item.creditLineId, {
          id: item.creditLineId,
          entity_id: "ent_1",
          entry_id: item.entryId,
          line_no: 2,
          account_id: item.creditAccountId,
          debit: 0,
          credit: item.amountCents / 100,
          memo: null,
          contact_id: null,
          currency: item.currency,
          created_at: now,
          updated_at: now,
        });
      }
    },
    async writeAudit(title, details) {
      audits.push({ title, details });
    },
    async loadBatchEntries(shortId: string) {
      return [...entriesMap.values()].filter((e) => entryBelongsToJournalImportBatch(e, shortId));
    },
    async evaluateUndoDeletion(entryIds: readonly string[]) {
      const ds = await deletionStore.loadDataset(entryIds);
      return evaluateJournalEntriesDeletion(ds);
    },
    async deleteEntriesPermanently(entryIds, onProgress) {
      return executeJournalEntriesDeletion(
        deletionStore,
        entryIds,
        onProgress ? { onProgress } : {},
      );
    },
  };

  return { store, controlsMap, entriesMap, linesMap, audits, chunkSizes };
}

describe("Journal spreadsheet import — helpers & validations", () => {
  it("normalizes account names case-insensitively and accent-insensitively", () => {
    expect(normalizeAccountName("Nubank C/C 91675135-5")).toBe(
      normalizeAccountName("Nubank c/c 91675135-5"),
    );
    expect(normalizeAccountName("  Apuração   do  Resultado ")).toBe("apuracao do resultado");
  });

  it("parses Excel serial dates, BR dates, ISO dates and rejects invalid calendar dates", () => {
    expect(parseExcelOrTextDate(45292)).toBe("2024-01-01");
    expect(parseExcelOrTextDate("09/10/2026")).toBe("2026-10-09");
    expect(parseExcelOrTextDate("2025-02-28")).toBe("2025-02-28");
    expect(parseExcelOrTextDate("31/02/2025")).toBeNull();
    expect(parseExcelOrTextDate("2025-13-01")).toBeNull();
    expect(parseExcelOrTextDate("")).toBeNull();
  });

  it("parses positive amounts in integer cents and rejects zero/negative/invalid", () => {
    expect(parsePositiveAmountCents(125.5)).toBe(12550);
    expect(parsePositiveAmountCents("R$ 1.234,56")).toBe(123456);
    expect(parsePositiveAmountCents("1,234.56")).toBe(123456);
    expect(parsePositiveAmountCents(0)).toBeNull();
    expect(parsePositiveAmountCents(-50)).toBeNull();
    expect(parsePositiveAmountCents("-10,00")).toBeNull();
    expect(parsePositiveAmountCents("abc")).toBeNull();
  });

  it("supports Group 6 (Auxiliar) accounts in chart-of-accounts nature helpers", () => {
    expect(allowedNaturesForCode("6.02.01.01.0002")).toEqual([5]);
    expect(expectedNatureForCode("6.02.01.01.0002")).toBe(5);
  });

  const realWorkbookPath = resolve(process.cwd(), "Controle_Financeiro.xlsx");
  it.skipIf(!existsSync(realWorkbookPath))(
    "reads the real Controle_Financeiro.xlsx (read-only) with 1.037 rows, 57 closing rows, normalized Nubank C/C, sanitized Viagens nature, and Group 6 accounts",
    async () => {
      const buffer = toArrayBuffer(readFileSync(realWorkbookPath));
      const workbook = await parseJournalWorkbookBuffer(buffer, "Controle_Financeiro.xlsx");

      expect(workbook.entriesSheetName).toBe("Lançamentos");
      expect(workbook.planSheetName).toBe("Plano de Contas");
      expect(workbook.rows.length).toBe(1037);
      expect(workbook.rows.filter((r) => r.isClosing).length).toBe(57);
      expect(workbook.planAccounts.length).toBe(202);

      // Viagens had raw nature 0 in spreadsheet -> must be sanitized to 4 (Resultado)
      const viagens = workbook.planAccounts.find((a) => a.code === "3.01.01.06.0010");
      expect(viagens).toBeDefined();
      expect(viagens?.rawNature).toBe(0);
      expect(viagens?.nature).toBe(4);
      expect(viagens?.natureSanitized).toBe(true);

      // Group 6 A.R.E. account has nature 5
      const are = workbook.planAccounts.find((a) => a.code === "6.02.01.01.0002");
      expect(are?.nature).toBe(5);

      // Build entity chart from the spreadsheet plan (simulating after "Criar todas da planilha")
      const toCreate = resolvePlanAccountsToCreate(
        workbook.planAccounts.filter((p) => p.accountType === "analytic"),
        workbook.planAccounts,
        [],
      );
      expect(toCreate.length).toBeGreaterThan(0);

      const existingAccounts: ExistingAccountLike[] = toCreate.map((item, idx) => ({
        id: `acc_${idx + 1}`,
        code: item.code,
        description: item.description,
        account_type: item.accountType,
        parent_id: null,
        level: item.level,
        nature: item.nature,
        currency: item.currency,
        is_active: true,
      }));

      // Handle the known duplicate name "Multas" in Plano de Contas if referenced, via manual mapping
      const initialEval = evaluateJournalSpreadsheetImport({
        workbook,
        existingAccounts,
        manualMappings: {},
        closedUntil: "",
        existingBatches: [],
      });

      expect(initialEval.totalRows).toBe(1037);
      expect(initialEval.dateStart).toBe("2024-01-01");
      expect(initialEval.dateEnd).toBe("2026-10-09");
      expect(initialEval.closingRowsCount).toBe(57);

      // Verify 'Nubank C/C 91675135-5' and 'Nubank c/c 91675135-5' collapsed into a single resolved account
      const nubankEntries = initialEval.accounts.filter((a) =>
        a.normalizedName.includes("nubank c/c 91675135-5"),
      );
      expect(nubankEntries.length).toBe(1);
      expect(nubankEntries[0]?.status).toBe("matched");

      // If any ambiguous account (like Multas) exists, map it manually and confirm 100% ready
      const manualMappings: Record<string, string> = {};
      for (const acc of initialEval.accounts) {
        if (acc.status === "ambiguous" && acc.existingCandidates[0]) {
          manualMappings[acc.normalizedName] = acc.existingCandidates[0].id;
        }
      }
      const finalEval = evaluateJournalSpreadsheetImport({
        workbook,
        existingAccounts,
        manualMappings,
        closedUntil: "",
        existingBatches: [],
      });
      expect(finalEval.errorRowsCount).toBe(0);
      expect(finalEval.validRowsCount).toBe(1037);
      expect(finalEval.canImport).toBe(true);
    },
  );

  it("blocks invalid date, amount <= 0, debit === credit, synthetic/inactive account, and closed periods", () => {
    const accounts: ExistingAccountLike[] = [
      makeAccount({ id: "a_bank", code: "1.01.01.01.0001", description: "Banco Inter", nature: 1 }),
      makeAccount({
        id: "a_exp",
        code: "3.01.01.01.0001",
        description: "Despesa Teste",
        nature: 4,
      }),
      makeAccount({
        id: "a_syn",
        code: "1.01",
        description: "Ativo Circulante",
        account_type: "synthetic",
        nature: 1,
        currency: null,
      }),
      makeAccount({
        id: "a_inact",
        code: "3.01.01.01.0002",
        description: "Conta Inativa",
        nature: 4,
        is_active: false,
      }),
    ];

    const workbook: ParsedJournalWorkbook = {
      fileName: "teste.xlsx",
      fileSha256: "a".repeat(64),
      sheetNames: ["Lançamentos"],
      entriesSheetName: "Lançamentos",
      planSheetName: null,
      planAccounts: [],
      notes: [],
      rows: [
        {
          excelRowNo: 2,
          rowIndex: 1,
          rawDate: "31/02/2026",
          entryDate: null,
          debitName: "Despesa Teste",
          debitNormalized: "despesa teste",
          creditName: "Banco Inter",
          creditNormalized: "banco inter",
          rawAmount: 100,
          amountCents: 10000,
          history: "Data inválida",
          document: "",
          isClosing: false,
          description: "Data inválida",
        },
        {
          excelRowNo: 3,
          rowIndex: 2,
          rawDate: "2026-03-10",
          entryDate: "2026-03-10",
          debitName: "Despesa Teste",
          debitNormalized: "despesa teste",
          creditName: "Banco Inter",
          creditNormalized: "banco inter",
          rawAmount: 0,
          amountCents: null,
          history: "Valor zero",
          document: "",
          isClosing: false,
          description: "Valor zero",
        },
        {
          excelRowNo: 4,
          rowIndex: 3,
          rawDate: "2026-03-10",
          entryDate: "2026-03-10",
          debitName: "Banco Inter",
          debitNormalized: "banco inter",
          creditName: "banco inter",
          creditNormalized: "banco inter",
          rawAmount: 50,
          amountCents: 5000,
          history: "Mesma conta",
          document: "",
          isClosing: false,
          description: "Mesma conta",
        },
        {
          excelRowNo: 5,
          rowIndex: 4,
          rawDate: "2026-03-10",
          entryDate: "2026-03-10",
          debitName: "Ativo Circulante",
          debitNormalized: "ativo circulante",
          creditName: "Conta Inativa",
          creditNormalized: "conta inativa",
          rawAmount: 50,
          amountCents: 5000,
          history: "Sintética e inativa",
          document: "",
          isClosing: false,
          description: "Sintética e inativa",
        },
        {
          excelRowNo: 6,
          rowIndex: 5,
          rawDate: "2026-01-15",
          entryDate: "2026-01-15",
          debitName: "Despesa Teste",
          debitNormalized: "despesa teste",
          creditName: "Banco Inter",
          creditNormalized: "banco inter",
          rawAmount: 75,
          amountCents: 7500,
          history: "Em período fechado",
          document: "",
          isClosing: false,
          description: "Em período fechado",
        },
      ],
    };

    const evalRes = evaluateJournalSpreadsheetImport({
      workbook,
      existingAccounts: accounts,
      manualMappings: {},
      closedUntil: "2026-01-31",
      existingBatches: [],
    });

    expect(evalRes.validRowsCount).toBe(0);
    expect(evalRes.errorRowsCount).toBe(5);
    expect(evalRes.closedPeriodRowsCount).toBe(1);
    expect(evalRes.canImport).toBe(false);
    expect(evalRes.rows[0]?.errors.join(" ")).toContain("Data inválida");
    expect(evalRes.rows[1]?.errors.join(" ")).toContain("maior que zero");
    expect(evalRes.rows[2]?.errors.join(" ")).toContain("mesma conta");
    expect(evalRes.rows[3]?.errors.join(" ")).toContain("não resolvida");
    expect(evalRes.rows[4]?.inClosedPeriod).toBe(true);
  });
});

describe("Journal spreadsheet import — chunked execution, duplicate lock, DRE/Balance behavior & permanent undo", () => {
  const accounts: ExistingAccountLike[] = [
    makeAccount({ id: "a_bank", code: "1.01.01.01.0001", description: "Banco Inter", nature: 1 }),
    makeAccount({
      id: "a_rev",
      code: "3.01.01.01.0001",
      description: "Receita Salário",
      nature: 4,
    }),
    makeAccount({
      id: "a_exp",
      code: "3.02.01.01.0001",
      description: "Despesa Aluguel",
      nature: 4,
    }),
    makeAccount({
      id: "a_are",
      code: "6.02.01.01.0002",
      description: "Apuração do Resultado",
      nature: 5,
    }),
  ];

  const makeWorkbook = (): ParsedJournalWorkbook => ({
    fileName: "movimentacao_2026.xlsx",
    fileSha256: "b".repeat(64),
    sheetNames: ["Lançamentos"],
    entriesSheetName: "Lançamentos",
    planSheetName: null,
    planAccounts: [],
    notes: [],
    rows: [
      // 7 normal rows + 1 closing row = 8 rows -> exercises 3 chunks (3 + 3 + 2)
      ...[1, 2, 3, 4, 5, 6].map((idx) => ({
        excelRowNo: idx + 1,
        rowIndex: idx,
        rawDate: `2026-03-0${idx}`,
        entryDate: `2026-03-0${idx}`,
        debitName: "Despesa Aluguel",
        debitNormalized: "despesa aluguel",
        creditName: "Banco Inter",
        creditNormalized: "banco inter",
        rawAmount: 100,
        amountCents: 10000,
        history: `Aluguel parcela ${idx}`,
        document: "",
        isClosing: false,
        description: `Aluguel parcela ${idx}`,
      })),
      {
        excelRowNo: 8,
        rowIndex: 7,
        rawDate: "2026-03-10",
        entryDate: "2026-03-10",
        debitName: "Banco Inter",
        debitNormalized: "banco inter",
        creditName: "Receita Salário",
        creditNormalized: "receita salario",
        rawAmount: 1000,
        amountCents: 100000,
        history: "Salário março",
        document: "",
        isClosing: false,
        description: "Salário março",
      },
      {
        excelRowNo: 9,
        rowIndex: 8,
        rawDate: "2026-03-31",
        entryDate: "2026-03-31",
        debitName: "Receita Salário",
        debitNormalized: "receita salario",
        creditName: "Apuração do Resultado",
        creditNormalized: "apuracao do resultado",
        rawAmount: 1000,
        amountCents: 100000,
        history: "Encerramento receita",
        document: "",
        isClosing: true,
        description: "Encerramento receita",
      },
    ],
  });

  it("imports in chunks <= 3, resumes safely after interruption, locks duplicates, excludes closing from DRE/Dashboard while keeping in Diário/Balanço, and undoes permanently with zero reversals", async () => {
    const workbook = makeWorkbook();
    const evalRes = evaluateJournalSpreadsheetImport({
      workbook,
      existingAccounts: accounts,
      manualMappings: {},
      closedUntil: "",
      existingBatches: [],
    });
    expect(evalRes.canImport).toBe(true);

    // 1. Simulate interruption on chunk #2 -> partial write, status "failed"
    const { store, entriesMap, linesMap, controlsMap, chunkSizes } =
      createInMemoryJournalImportStore({ failOnChunk: 2 });

    await expect(
      executeJournalSpreadsheetImport(store, {
        fileName: workbook.fileName,
        fileSha256: workbook.fileSha256,
        sheetName: workbook.entriesSheetName,
        currency: "BRL",
        rows: evalRes.validRows,
      }),
    ).rejects.toThrow("Falha simulada");

    // Chunk 1 wrote 3 entries, chunk 2 failed
    expect(entriesMap.size).toBe(3);
    expect(linesMap.size).toBe(6);
    const failedBatch = extractJournalImportBatches([...controlsMap.values()])[0]!;
    expect(failedBatch.status).toBe("failed");

    // 2. Resume with same file -> skips the 3 existing entries and finishes the remaining 5
    const resumed = await executeJournalSpreadsheetImport(store, {
      fileName: workbook.fileName,
      fileSha256: workbook.fileSha256,
      sheetName: workbook.entriesSheetName,
      currency: "BRL",
      rows: evalRes.validRows,
    });

    expect(resumed.resumed).toBe(true);
    expect(resumed.skippedExistingCount).toBe(3);
    expect(resumed.importedCount).toBe(8);
    expect(resumed.closingCount).toBe(1);
    expect(entriesMap.size).toBe(8);
    expect(linesMap.size).toBe(16);
    expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(JOURNAL_IMPORT_CHUNK);

    // 3. Duplicate file lock prevents importing the same confirmed file twice
    await expect(
      executeJournalSpreadsheetImport(store, {
        fileName: workbook.fileName,
        fileSha256: workbook.fileSha256,
        sheetName: workbook.entriesSheetName,
        currency: "BRL",
        rows: evalRes.validRows,
      }),
    ).rejects.toThrow(/já foi importado/i);

    // 4. Verify DRE/Dashboard excludes origin === "closing", while Diário & Balancete keep it
    const book = ledger([...entriesMap.values()], [...linesMap.values()]);
    expect(book.rows.length).toBe(16); // Diário/Razão has all 8 entries (16 lines) including closing
    const accForBooks = accounts.map((a) => ({
      ...a,
      entity_id: "ent_1",
      short_code: null,
      allow_classification: true,
      created_at: "",
      updated_at: "",
    }));
    const accountById = new Map(accForBooks.map((a) => [a.id, a]));
    const resultSummary = summarizeResult(book.rows, accountById);
    // Revenue is R$ 1.000,00 (100000 cents), NOT zeroed by the closing entry!
    expect(resultSummary.revenue).toBe(100000);
    expect(resultSummary.expense).toBe(60000);
    expect(resultSummary.net).toBe(40000);

    // Trial balance / Balanço includes closing entries (Receita Salário zeroed to 0, A.R.E. credited 100000)
    const trial = balances(accForBooks, book.rows, "2026-03-01", "2026-03-31");
    const revBalance = trial.find((t) => t.account.id === "a_rev")?.balance;
    const areBalance = trial.find((t) => t.account.id === "a_are")?.balance;
    expect(revBalance).toBe(0);
    expect(areBalance).toBe(-100000);

    // 5. Undo blocked if any line is reconciled (zero writes!)
    const confirmedBatch = extractJournalImportBatches([...controlsMap.values()])[0]!;
    const firstLineId = [...linesMap.keys()][0]!;
    controlsMap.set(`lock_${firstLineId}`, {
      id: `lock_${firstLineId}`,
      kind: "lock",
      name: "Vínculo",
      date: "2026-03-01",
      amount: 0,
      data: { match: "match_1" },
    });

    const blockedAnalysis = await analyzeJournalImportBatchUndo(store, confirmedBatch);
    expect(blockedAnalysis.deletionAnalysis.blockers.length).toBe(1);
    expect(blockedAnalysis.deletionAnalysis.blockers[0]?.kind).toBe("reconciled");
    await expect(executeJournalImportBatchUndo(store, confirmedBatch)).rejects.toBeInstanceOf(
      JournalDeletionBlockedError,
    );
    expect(entriesMap.size).toBe(8);

    // Remove lock and execute permanent undo
    controlsMap.delete(`lock_${firstLineId}`);
    const undoRes = await executeJournalImportBatchUndo(store, confirmedBatch);
    expect(undoRes.deletionResult.deletedEntriesCount).toBe(8);
    expect(undoRes.deletionResult.deletedLinesCount).toBe(16);
    expect(entriesMap.size).toBe(0);
    expect(linesMap.size).toBe(0);
    // Zero reversals created
    expect([...entriesMap.values()].filter((e) => e.origin === "reversal").length).toBe(0);

    // Batch is now marked undone -> duplicate lock is released and file can be re-imported cleanly
    const afterUndoBatch = extractJournalImportBatches([...controlsMap.values()])[0]!;
    expect(afterUndoBatch.status).toBe("undone");

    const reimported = await executeJournalSpreadsheetImport(store, {
      fileName: workbook.fileName,
      fileSha256: workbook.fileSha256,
      sheetName: workbook.entriesSheetName,
      currency: "BRL",
      rows: evalRes.validRows,
    });
    expect(reimported.resumed).toBe(false);
    expect(reimported.importedCount).toBe(8);
    expect(entriesMap.size).toBe(8);
  });

  it("blocks import upfront with zero writes if any row is in a closed period", async () => {
    const workbook = makeWorkbook();
    const evalRes = evaluateJournalSpreadsheetImport({
      workbook,
      existingAccounts: accounts,
      manualMappings: {},
      closedUntil: "",
      existingBatches: [],
    });

    const { store, entriesMap, linesMap } = createInMemoryJournalImportStore({
      controls: [
        {
          id: "period",
          kind: "period",
          name: "Fechamento",
          date: "2026-03-05",
          amount: 0,
          data: {},
        },
      ],
    });

    await expect(
      executeJournalSpreadsheetImport(store, {
        fileName: workbook.fileName,
        fileSha256: workbook.fileSha256,
        sheetName: workbook.entriesSheetName,
        currency: "BRL",
        rows: evalRes.validRows,
      }),
    ).rejects.toThrow(/período encerrado/i);

    expect(entriesMap.size).toBe(0);
    expect(linesMap.size).toBe(0);
  });
});
