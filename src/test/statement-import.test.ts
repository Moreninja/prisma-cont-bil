import { describe, expect, it } from "vitest";
import { parseDelimited } from "@/lib/chart-import";
import {
  parseStatementAmount,
  parseStatementDate,
  parseStatementInput,
  type ColumnMapping,
} from "@/lib/statement-import";

describe("statement-import parsers, deduplication, and balance validation", () => {
  it("parses Brazilian, ISO, OFX, and Portuguese text dates", () => {
    expect(parseStatementDate("15/01/2026")).toBe("2026-01-15");
    expect(parseStatementDate("15-01-2026")).toBe("2026-01-15");
    expect(parseStatementDate("2026-01-15")).toBe("2026-01-15");
    expect(parseStatementDate("20260115120000[-3:BRT]")).toBe("2026-01-15");
    expect(parseStatementDate("5 de janeiro de 2026")).toBe("2026-01-05");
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
