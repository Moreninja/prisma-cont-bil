import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { parseDelimited } from "@/lib/chart-import";
import {
  deserializeColumnMapping,
  parseDirectionIndicator,
  parseStatementAmount,
  parseStatementDate,
  parseStatementInput,
  serializeColumnMapping,
  type ColumnMapping,
} from "@/lib/statement-import";
import {
  parseWorkbookSheetsFromBuffer,
  selectStatementSheet,
  type LoadedStatementFile,
} from "@/lib/read-statement-file";
import {
  evaluateStatementFileDuplicateLock,
  extractClosedPeriodDate,
  extractSavedBankMappings,
  findClosedPeriodStatementRows,
  STATEMENT_MAPPING_CONTROL_KIND,
  statementMappingControlId,
} from "@/integrations/firebase/statement-mappings";
import type { Control } from "@/integrations/firebase/controls";
import type { ImportBatchRecord } from "@/integrations/firebase/db";

describe("statement-import parsers, deduplication, and balance validation", () => {
  it("parses Brazilian, ISO, OFX, and Portuguese text dates", () => {
    expect(parseStatementDate("15/01/2026")).toBe("2026-01-15");
    expect(parseStatementDate("15-01-2026")).toBe("2026-01-15");
    expect(parseStatementDate("2026-01-15")).toBe("2026-01-15");
    expect(parseStatementDate("20260115120000[-3:BRT]")).toBe("2026-01-15");
    expect(parseStatementDate("5 de janeiro de 2026")).toBe("2026-01-05");
    expect(parseStatementDate("05 JAN 2026")).toBe("2026-01-05");
    expect(parseStatementDate("05/fev/26")).toBe("2026-02-05");
  });

  it("parses Brazilian and ISO/US money amounts", () => {
    expect(parseStatementAmount("R$ 1.250,35")).toBe(1250.35);
    expect(parseStatementAmount("-R$ 45,90")).toBe(-45.9);
    expect(parseStatementAmount("R$ -45,90")).toBe(-45.9);
    expect(parseStatementAmount("-1250.35")).toBe(-1250.35);
    expect(parseStatementAmount("(89,10)")).toBe(-89.1);
  });

  it("parses Banco Inter CSV (descending order), reorders chronologically, and validates balance", () => {
    const csv = [
      "Extrato Conta Corrente;;;;",
      "Conta ;12345678-9;;;",
      "Período ;01/01/2026 a 31/01/2026;;;",
      "Saldo: ;1.250,00;;;",
      "Data Lançamento;Histórico;Descrição;Valor;Saldo",
      "10/01/2026;Pix enviado;Supermercado Exemplo;-150,00;1.250,00",
      "05/01/2026;Pix recebido;Cliente Teste;400,00;1.400,00",
    ].join("\n");

    const result = parseStatementInput(
      { format: "csv", grid: parseDelimited(csv) },
      { bankAccountId: "bank_1", currency: "BRL", existingKeys: [] },
    );

    expect(result.parserName).toBe("inter_csv");
    expect(result.needsManualMapping).toBe(false);
    expect(result.detectedInstitution).toBe("Banco Inter");
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.txnDate).toBe("2026-01-05");
    expect(result.rows[0]?.amount).toBe(400);
    expect(result.rows[1]?.txnDate).toBe("2026-01-10");
    expect(result.rows[1]?.amount).toBe(-150);
    expect(result.balanceValidation.openingBalance).toBe(1000);
    expect(result.balanceValidation.closingBalance).toBe(1250);
    expect(result.balanceValidation.isBalanced).toBe(true);
    expect(result.balanceValidation.balanceDiff).toBe(0);
  });

  it("parses Banco Inter PDF with date group headings", () => {
    const pdfLines = [
      "Banco Inter S.A.",
      "Extrato Conta Corrente",
      "Saldo anterior: R$ 500,00",
      "5 de janeiro de 2026",
      "Pix recebido - Pagamento Fictício R$ 200,00 R$ 700,00",
      "6 de janeiro de 2026",
      "Compra no débito Padaria Central -R$ 35,50 R$ 664,50",
      "Saldo final: R$ 664,50",
    ];

    const result = parseStatementInput(
      { format: "pdf", pdfLines },
      { bankAccountId: "bank_inter", currency: "BRL", existingKeys: [] },
    );

    expect(result.parserName).toBe("inter_pdf");
    expect(result.needsManualMapping).toBe(false);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.txnDate).toBe("2026-01-05");
    expect(result.rows[1]?.txnDate).toBe("2026-01-06");
    expect(result.rows[1]?.amount).toBe(-35.5);
    expect(result.balanceValidation.isBalanced).toBe(true);
  });

  it("parses Mercado Pago XLSX table and detects duplicates by externalId", () => {
    const grid = [
      ["INITIAL_BALANCE", "CREDITS", "DEBITS", "FINAL_BALANCE"],
      ["100,00", "300,00", "-50,00", "350,00"],
      [
        "RELEASE_DATE",
        "TRANSACTION_TYPE",
        "REFERENCE_ID",
        "TRANSACTION_NET_AMOUNT",
        "PARTIAL_BALANCE",
      ],
      ["02-01-2026", "Transferência Pix recebida", "9988776655", "300,00", "400,00"],
      ["03-01-2026", "Pagamento com QR", "9988776656", "-50,00", "350,00"],
    ];

    const result = parseStatementInput(
      { format: "xlsx", grid },
      {
        bankAccountId: "bank_mp",
        currency: "BRL",
        existingKeys: [{ dedupe_hash: "other_hash", external_id: "9988776655" }],
      },
    );

    expect(result.parserName).toBe("mercadopago_xlsx");
    expect(result.needsManualMapping).toBe(false);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.isDuplicate).toBe(true);
    expect(result.rows[0]?.selected).toBe(false);
    expect(result.rows[1]?.isDuplicate).toBe(false);
    expect(result.rows[1]?.selected).toBe(true);
    expect(result.balanceValidation.isBalanced).toBe(true);
  });

  it("parses Mercado Pago PDF with wrapped multi-line descriptions", () => {
    const pdfLines = [
      "Mercado Pago - Extrato de conta",
      "Saldo inicial: R$ 200,00",
      "Saldo final: R$ 154,10",
      "Detalhe dos movimentos",
      "Data Descrição ID da operação Valor Saldo",
      "04-01-2026 Pagamento via Pix para Loja 12345678901 R$ -45,90 R$ 154,10",
      "de Materiais Fictícia Ltda",
    ];

    const result = parseStatementInput(
      { format: "pdf", pdfLines },
      { bankAccountId: "bank_mp", currency: "BRL", existingKeys: [] },
    );

    expect(result.parserName).toBe("mercadopago_pdf");
    expect(result.needsManualMapping).toBe(false);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.externalId).toBe("12345678901");
    expect(result.rows[0]?.originalDescription).toContain("de Materiais Fictícia Ltda");
    expect(result.rows[0]?.amount).toBe(-45.9);
    expect(result.balanceValidation.isBalanced).toBe(true);
  });

  it("parses OFX 1.x statement with ledger balance", () => {
    const ofx = `
<OFX>
<SIGNONMSGSRSV1><SONRS><FI><ORG>Banco Teste</FI></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><STMTRS>
<CURDEF>BRL
<BANKACCTFROM><BANKID>077<ACCTID>12345</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20260101000000
<DTEND>20260131000000
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260110120000[-3:BRT]
<TRNAMT>-80.00
<FITID>FIT001
<MEMO>Compra Ficticia
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260112120000[-3:BRT]
<TRNAMT>500.00
<FITID>FIT002
<MEMO>Deposito Ficticio
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL><BALAMT>1420.00</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1>
</OFX>`;

    const result = parseStatementInput(
      { format: "ofx", text: ofx },
      { bankAccountId: "bank_ofx", currency: "BRL", existingKeys: [] },
    );

    expect(result.parserName).toBe("ofx");
    expect(result.needsManualMapping).toBe(false);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.externalId).toBe("FIT001");
    expect(result.balanceValidation.closingBalance).toBe(1420);
    expect(result.balanceValidation.openingBalance).toBe(1000);
    expect(result.balanceValidation.isBalanced).toBe(true);
  });

  it("supports manual column mapping with separate debit/credit and handles identical same-day rows without false self-duplicates", () => {
    const grid = [
      ["Data", "Historico", "Debito", "Credito"],
      ["15/01/2026", "Cafe Expresso", "10,00", ""],
      ["15/01/2026", "Cafe Expresso", "10,00", ""],
      ["16/01/2026", "Reembolso", "", "20,00"],
    ];

    const mapping: ColumnMapping = {
      headerRowIndex: 0,
      dateCol: 0,
      descriptionCol: 1,
      historyCol: -1,
      externalIdCol: -1,
      amountCol: -1,
      debitCol: 2,
      creditCol: 3,
      balanceCol: -1,
    };

    const first = parseStatementInput(
      { format: "csv", grid },
      { bankAccountId: "bank_m", currency: "BRL", existingKeys: [], manualMapping: mapping },
    );

    expect(first.rows).toHaveLength(3);
    expect(first.errorRows).toHaveLength(0);
    expect(first.rows[0]?.dedupeHash).not.toBe(first.rows[1]?.dedupeHash);
    expect(first.rows.every((r) => !r.isDuplicate)).toBe(true);

    // Re-importing the exact same statement flags all 3 as duplicates
    const second = parseStatementInput(
      { format: "csv", grid },
      {
        bankAccountId: "bank_m",
        currency: "BRL",
        existingKeys: first.rows.map((r) => ({
          dedupe_hash: r.dedupeHash,
          external_id: r.externalId,
        })),
        manualMapping: mapping,
      },
    );
    expect(second.rows.every((r) => r.isDuplicate && !r.selected)).toBe(true);
  });
});

describe("generic bank statement import — any bank, any format, manual mapping & safeguards", () => {
  it("opens manual mapping automatically for unrecognized CSV layouts and supports invertSign", () => {
    const csv = [
      "Data;Lancamento;Valor;Saldo",
      "Saldo anterior;;;1.000,00",
      "02/03/2026;Compra Cartao;120,50;879,50",
      "05/03/2026;Estorno Loja;-20,50;900,00",
      "Saldo final;;;900,00",
    ].join("\n");

    const grid = parseDelimited(csv);
    const initial = parseStatementInput(
      { format: "csv", grid },
      { bankAccountId: "bank_nubank", currency: "BRL", existingKeys: [] },
    );

    expect(initial.parserName).toBe("manual_table");
    expect(initial.needsManualMapping).toBe(true);
    expect(initial.rows).toHaveLength(2);
    // Without invertSign, 120,50 is treated as inflow -> balance mismatches
    expect(initial.balanceValidation.isBalanced).toBe(false);

    // User toggles invertSign in manual mapping -> signs flip and balance reconciles!
    const inverted = parseStatementInput(
      { format: "csv", grid },
      {
        bankAccountId: "bank_nubank",
        currency: "BRL",
        existingKeys: [],
        manualMapping: { ...initial.mapping!, invertSign: true },
      },
    );
    expect(inverted.rows[0]?.amount).toBe(-120.5);
    expect(inverted.rows[0]?.direction).toBe("out");
    expect(inverted.rows[1]?.amount).toBe(20.5);
    expect(inverted.rows[1]?.direction).toBe("in");
    expect(inverted.balanceValidation.openingBalance).toBe(1000);
    expect(inverted.balanceValidation.closingBalance).toBe(900);
    expect(inverted.balanceValidation.isBalanced).toBe(true);
    expect(inverted.balanceValidation.balanceDiff).toBe(0);
  });

  it("auto-detects and parses unsigned Value + Type (D/C or Entrada/Saída) column and flags invalid type rows as errors", () => {
    expect(parseDirectionIndicator("D")).toBe("out");
    expect(parseDirectionIndicator("C")).toBe("in");
    expect(parseDirectionIndicator("Saída")).toBe("out");
    expect(parseDirectionIndicator("Entrada")).toBe("in");
    expect(parseDirectionIndicator("Débito")).toBe("out");
    expect(parseDirectionIndicator("Crédito")).toBe("in");
    expect(parseDirectionIndicator("?")).toBeNull();

    const grid = [
      ["Data", "Descricao", "Valor", "Tipo", "Saldo"],
      ["10/02/2026", "Transferencia Recebida", "500,00", "C", "1.500,00"],
      ["11/02/2026", "Boleto Energia", "180,00", "D", "1.320,00"],
      ["12/02/2026", "Linha com tipo invalido", "50,00", "X", "1.270,00"],
      ["13/02/2026", "Deposito Dinheiro", "200,00", "Entrada", "1.470,00"],
    ];

    const res = parseStatementInput(
      { format: "csv", grid },
      { bankAccountId: "bank_bb", currency: "BRL", existingKeys: [] },
    );

    expect(res.needsManualMapping).toBe(true);
    expect(res.mapping?.amountMode).toBe("type_col");
    expect(res.mapping?.typeCol).toBe(3);
    expect(res.rows).toHaveLength(3);
    expect(res.rows[0]?.amount).toBe(500);
    expect(res.rows[1]?.amount).toBe(-180);
    expect(res.rows[2]?.amount).toBe(200);
    expect(res.errorRows).toHaveLength(1);
    expect(res.errorRows[0]?.rowNumber).toBe(4);
    expect(res.errorRows[0]?.reason).toContain("Tipo/Natureza");
  });

  it("reports invalid dates, zero/missing amounts, and simultaneous debit+credit in errorRows while keeping valid rows selectable", () => {
    const grid = [
      ["Data", "Descrição", "Débito", "Crédito"],
      ["01/04/2026", "Pagamento Valido", "90,00", ""],
      ["31/02/2026", "Data Invalida", "10,00", ""],
      ["02/04/2026", "Valor Zerado", "0,00", ""],
      ["03/04/2026", "Ambos Preenchidos", "10,00", "20,00"],
      ["04/04/2026", "Sem Valor", "", ""],
      ["05/04/2026", "Recebimento Valido", "", "250,00"],
    ];

    const res = parseStatementInput(
      { format: "csv", grid },
      { bankAccountId: "bank_itau", currency: "BRL", existingKeys: [] },
    );

    expect(res.rows).toHaveLength(2);
    expect(res.balanceValidation.totalIn).toBe(250);
    expect(res.balanceValidation.totalOut).toBe(90);
    expect(res.errorRows).toHaveLength(4);
    expect(res.errorRows.map((e) => e.rowNumber)).toEqual([3, 4, 5, 6]);
    expect(res.errorRows[0]?.reason).toContain("Data inválida");
    expect(res.errorRows[1]?.reason).toContain("Valor zerado");
    expect(res.errorRows[2]?.reason).toContain("simultaneamente");
    expect(res.errorRows[3]?.reason).toContain("ausentes");
  });

  it("handles generic PDF from another bank via manual mapping without hijacking as Inter or Mercado Pago", () => {
    const pdfLines = [
      "Nubank Pagamentos S.A.",
      "Extrato mensal - Conta PJ",
      "Saldo inicial R$ 1.000,00",
      "03/04/2026 Pix recebido Cliente Alfa R$ 450,00 R$ 1.450,00",
      "04/04/2026 Pagamento boleto Fornecedor Beta -R$ 150,00 R$ 1.300,00",
      "Saldo final R$ 1.300,00",
    ];

    const res = parseStatementInput(
      { format: "pdf", pdfLines, grid: [] },
      { bankAccountId: "bank_nu", currency: "BRL", existingKeys: [] },
    );

    expect(res.parserName).toBe("manual_table");
    expect(res.needsManualMapping).toBe(true);
    expect(res.effectiveGrid).not.toBeNull();
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]?.amount).toBe(450);
    expect(res.rows[1]?.amount).toBe(-150);
    expect(res.balanceValidation.openingBalance).toBe(1000);
    expect(res.balanceValidation.closingBalance).toBe(1300);
    expect(res.balanceValidation.isBalanced).toBe(true);
  });

  it("reads multi-sheet Excel workbooks and switches sheets cleanly", async () => {
    const wb = XLSX.utils.book_new();
    const sheet1 = XLSX.utils.aoa_to_sheet([["Resumo da Conta"], ["Total", "500,00"]]);
    const sheet2 = XLSX.utils.aoa_to_sheet([
      ["Data", "Descricao", "Valor"],
      ["10/05/2026", "Pix Cliente", "500,00"],
      ["12/05/2026", "Tarifa", "-15,00"],
    ]);
    XLSX.utils.book_append_sheet(wb, sheet1, "Resumo");
    XLSX.utils.book_append_sheet(wb, sheet2, "Movimentos");
    const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;

    const sheets = await parseWorkbookSheetsFromBuffer(out);
    expect(sheets.map((s) => s.name)).toEqual(["Resumo", "Movimentos"]);

    const loaded: LoadedStatementFile = {
      fileName: "extrato_multi.xlsx",
      fileSha256: "a".repeat(64),
      sizeBytes: out.byteLength,
      format: "xlsx",
      grid: sheets[0]!.grid,
      sheets,
      activeSheetName: "Resumo",
    };

    const switched = selectStatementSheet(loaded, "Movimentos");
    expect(switched.activeSheetName).toBe("Movimentos");

    const parsed = parseStatementInput(switched, {
      bankAccountId: "bank_c6",
      currency: "BRL",
      existingKeys: [],
    });
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.balanceValidation.totalIn).toBe(500);
    expect(parsed.balanceValidation.totalOut).toBe(15);
  });

  it("serializes, deserializes, extracts, and auto-applies saved per-bank column mappings", () => {
    const customMapping: ColumnMapping = {
      headerRowIndex: 1,
      dateCol: 2,
      descriptionCol: 0,
      historyCol: -1,
      externalIdCol: -1,
      amountCol: 1,
      debitCol: -1,
      creditCol: -1,
      balanceCol: -1,
      amountMode: "type_col",
      typeCol: 3,
      invertSign: false,
    };

    const serialized = serializeColumnMapping(customMapping, "Movimentos");
    serialized["bankAccountId"] = "bank_custom";
    const roundTrip = deserializeColumnMapping(serialized);
    expect(roundTrip?.sheetName).toBe("Movimentos");
    expect(roundTrip?.mapping.amountMode).toBe("type_col");
    expect(roundTrip?.mapping.typeCol).toBe(3);

    const controlDocs: Control[] = [
      {
        id: statementMappingControlId("bank_custom"),
        kind: STATEMENT_MAPPING_CONTROL_KIND,
        name: "Mapeamento — Banco Custom",
        date: "",
        amount: 0,
        data: serialized,
        updated: "2026-05-01T10:00:00.000Z",
      },
      {
        id: statementMappingControlId("bank_cleared"),
        kind: STATEMENT_MAPPING_CONTROL_KIND,
        name: "Mapeamento — Removido",
        date: "",
        amount: 0,
        data: { bankAccountId: "bank_cleared", cleared: "1" },
      },
      {
        id: "period",
        kind: "period",
        name: "Fechamento",
        date: "2026-04-30",
        amount: 0,
        data: {},
      },
    ];

    const savedMap = extractSavedBankMappings(controlDocs);
    expect(savedMap.has("bank_custom")).toBe(true);
    expect(savedMap.has("bank_cleared")).toBe(false);
    expect(extractClosedPeriodDate(controlDocs)).toBe("2026-04-30");

    // Unusual column order where heuristic might struggle, but saved mapping parses cleanly with needsManualMapping: false
    const grid = [
      ["Banco Customizado"],
      ["ColA", "ColB", "ColC", "ColD"],
      ["Venda Pix", "320,00", "05/05/2026", "C"],
      ["Aluguel", "120,00", "06/05/2026", "D"],
    ];

    const parsedWithSaved = parseStatementInput(
      { format: "csv", grid },
      {
        bankAccountId: "bank_custom",
        currency: "BRL",
        existingKeys: [],
        savedMapping: savedMap.get("bank_custom")!.mapping,
      },
    );
    expect(parsedWithSaved.usedSavedMapping).toBe(true);
    expect(parsedWithSaved.needsManualMapping).toBe(false);
    expect(parsedWithSaved.rows).toHaveLength(2);
    expect(parsedWithSaved.rows[0]?.amount).toBe(320);
    expect(parsedWithSaved.rows[1]?.amount).toBe(-120);
  });

  it("enforces hard duplicate-file lock per bank account and unlocks once batch is permanently deleted", () => {
    const sha = "deadbeef".repeat(8);
    const makeBatch = (overrides: Partial<ImportBatchRecord>): ImportBatchRecord => ({
      id: "imp_1",
      entity_id: "ent_1",
      bank_account_id: "bank_1",
      file_name: "extrato.csv",
      file_sha256: sha,
      format: "csv",
      parser_name: "manual_table",
      detected_institution: null,
      period_start: "2026-05-01",
      period_end: "2026-05-31",
      opening_balance: null,
      closing_balance: null,
      computed_closing_balance: null,
      balance_diff: null,
      currency: "BRL",
      total_rows: 10,
      imported_count: 10,
      duplicate_count: 0,
      ignored_count: 0,
      status: "confirmed",
      created_at: "2026-05-31T12:00:00.000Z",
      updated_at: "2026-05-31T12:00:00.000Z",
      ...overrides,
    });

    const lockedConfirmed = evaluateStatementFileDuplicateLock([makeBatch({})], "bank_1", sha);
    expect(lockedConfirmed.isHardLocked).toBe(true);
    expect(lockedConfirmed.status).toBe("locked_confirmed");

    // Same file on a different bank account is NOT locked
    const otherBank = evaluateStatementFileDuplicateLock([makeBatch({})], "bank_2", sha);
    expect(otherBank.isHardLocked).toBe(false);
    expect(otherBank.status).toBe("none");

    // Incomplete deletion batch hard-locks until deletion finishes
    const lockedDeleting = evaluateStatementFileDuplicateLock(
      [makeBatch({ status: "deleting" })],
      "bank_1",
      sha,
    );
    expect(lockedDeleting.isHardLocked).toBe(true);
    expect(lockedDeleting.status).toBe("locked_deleting");

    // Failed batch is resumable (not hard locked)
    const resumable = evaluateStatementFileDuplicateLock(
      [makeBatch({ status: "failed" })],
      "bank_1",
      sha,
    );
    expect(resumable.isHardLocked).toBe(false);
    expect(resumable.status).toBe("resumable");

    // Once batch is permanently deleted (removed from list), lock is lifted
    const unlocked = evaluateStatementFileDuplicateLock([], "bank_1", sha);
    expect(unlocked.isHardLocked).toBe(false);
    expect(unlocked.status).toBe("none");
  });

  it("detects movements falling inside a closed accounting period", () => {
    const rows = [{ txnDate: "2026-03-28" }, { txnDate: "2026-03-31" }, { txnDate: "2026-04-02" }];
    const check = findClosedPeriodStatementRows(rows, "2026-03-31");
    expect(check.closedCount).toBe(2);
    expect(check.earliestDate).toBe("2026-03-28");

    const openCheck = findClosedPeriodStatementRows(rows, "");
    expect(openCheck.closedCount).toBe(0);
    expect(openCheck.earliestDate).toBeNull();
  });
});
