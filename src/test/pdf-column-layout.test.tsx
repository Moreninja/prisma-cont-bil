import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  addPdfColumn,
  applyPdfColumnLayout,
  buildPdfPositionedLines,
  deserializePdfColumnLayout,
  detectPdfColumnLayout,
  isAtomicMonetaryText,
  MAX_PDF_COLUMNS,
  MIN_PDF_COLUMNS,
  pdfItemsToGrid,
  removePdfColumn,
  renamePdfColumn,
  serializePdfColumnLayout,
  updatePdfColumnBoundary,
  type PdfColumnLayout,
  type PdfTextItem,
} from "@/lib/pdf-table";
import {
  guessStatementMapping,
  parseStatementDate,
  parseStatementInput,
  type ColumnMapping,
} from "@/lib/statement-import";
import {
  buildBankStatementMappingData,
  extractSavedBankMappings,
  STATEMENT_MAPPING_CONTROL_KIND,
  statementMappingControlId,
} from "@/integrations/firebase/statement-mappings";
import type { Control } from "@/integrations/firebase/controls";
import type { LoadedStatementFile } from "@/lib/read-statement-file";

// ---- Synthetic 99Pay PDF fixture (zero real data) ----
// Page width = 600pt; columns: ID | Tipo | Valor (right-aligned at xEnd=430) | Horário
function buildSynthetic99PayPdfItems(): PdfTextItem[] {
  const pw = 600;
  const items: PdfTextItem[] = [
    // Banner title (single span across page — must not merge columns)
    {
      text: "Extrato de Movimentações 99Pay — Março/2026",
      x: 30,
      y: 780,
      width: 320,
      page: 1,
      pageWidth: pw,
    },
    // Column headers
    { text: "ID", x: 30, y: 745, width: 16, page: 1, pageWidth: pw },
    { text: "Tipo", x: 150, y: 745, width: 28, page: 1, pageWidth: pw },
    { text: "Valor", x: 398, y: 745, width: 32, page: 1, pageWidth: pw },
    { text: "Horário", x: 468, y: 745, width: 42, page: 1, pageWidth: pw },

    // Row 1: narrow positive value (+R$ 5,00) right-aligned at xEnd=430
    { text: "99P-20260301-001", x: 30, y: 715, width: 96, page: 1, pageWidth: pw },
    { text: "Pix recebido", x: 150, y: 715, width: 78, page: 1, pageWidth: pw },
    { text: "+R$ 5,00", x: 382, y: 715, width: 48, page: 1, pageWidth: pw },
    { text: "01/03/2026 09:15:22", x: 468, y: 715, width: 102, page: 1, pageWidth: pw },

    // Row 2: medium value (R$ 45,90) right-aligned at xEnd=430
    { text: "99P-20260302-002", x: 30, y: 690, width: 96, page: 1, pageWidth: pw },
    { text: "Cashback promocional", x: 150, y: 690, width: 118, page: 1, pageWidth: pw },
    { text: "R$ 45,90", x: 380, y: 690, width: 50, page: 1, pageWidth: pw },
    { text: "02/03/2026 - 11:20:05", x: 468, y: 690, width: 108, page: 1, pageWidth: pw },

    // Row 3: split into 2 tokens ("-R$" + "1.250,00") right-aligned at xEnd=430
    { text: "99P-20260303-003", x: 30, y: 665, width: 96, page: 1, pageWidth: pw },
    { text: "Pagamento boleto energia", x: 150, y: 665, width: 132, page: 1, pageWidth: pw },
    { text: "-R$", x: 356, y: 665, width: 20, page: 1, pageWidth: pw },
    { text: "1.250,00", x: 380, y: 665, width: 50, page: 1, pageWidth: pw },
    { text: "03/03/2026, 14:40:10", x: 468, y: 665, width: 104, page: 1, pageWidth: pw },

    // Row 4: split into 3 tokens ("-" + "R$" + "12.345,67") right-aligned at xEnd=430
    { text: "99P-20260304-004", x: 30, y: 640, width: 96, page: 1, pageWidth: pw },
    { text: "Transferência enviada Pix", x: 150, y: 640, width: 138, page: 1, pageWidth: pw },
    { text: "-", x: 342, y: 640, width: 6, page: 1, pageWidth: pw },
    { text: "R$", x: 350, y: 640, width: 15, page: 1, pageWidth: pw },
    { text: "12.345,67", x: 369, y: 640, width: 61, page: 1, pageWidth: pw },
    { text: "04/03/2026 18:05:00", x: 468, y: 640, width: 102, page: 1, pageWidth: pw },

    // Row 5: very wide 6-digit integer value (-R$ 123.456,78) right-aligned at xEnd=430
    { text: "99P-20260305-005", x: 30, y: 615, width: 96, page: 1, pageWidth: pw },
    { text: "TED fornecedor", x: 150, y: 615, width: 88, page: 1, pageWidth: pw },
    { text: "-R$ 123.456,78", x: 336, y: 615, width: 94, page: 1, pageWidth: pw },
    { text: "05/03/2026 às 20:11", x: 468, y: 615, width: 100, page: 1, pageWidth: pw },
  ];
  return items;
}

describe("PDF Column Layout Engine — Caso obrigatório 99Pay e limites ajustáveis", () => {
  it("reconhece tokens monetários atômicos sem confundir datas ou códigos contábeis", () => {
    expect(isAtomicMonetaryText("+R$ 5,00")).toBe(true);
    expect(isAtomicMonetaryText("-R$ 1.250,00")).toBe(true);
    expect(isAtomicMonetaryText("R$ 12.345,67")).toBe(true);
    expect(isAtomicMonetaryText("45,90 D")).toBe(true);
    expect(isAtomicMonetaryText("(120,50)")).toBe(true);
    expect(isAtomicMonetaryText("01/03/2026")).toBe(false);
    expect(isAtomicMonetaryText("1.1.1.01")).toBe(false);
    expect(isAtomicMonetaryText("14:40:10")).toBe(false);
  });

  it("interpreta datas e horários estilo 99Pay em parseStatementDate", () => {
    expect(parseStatementDate("01/03/2026 09:15:22")).toBe("2026-03-01");
    expect(parseStatementDate("02/03/2026 - 11:20:05")).toBe("2026-03-02");
    expect(parseStatementDate("03/03/2026, 14:40:10")).toBe("2026-03-03");
    expect(parseStatementDate("05/03/2026 às 20:11")).toBe("2026-03-05");
  });

  it("99Pay: detecta exatamente 4 colunas (ID | Tipo | Valor | Horário) sem jamais dividir Valor alinhado à direita", () => {
    const items = buildSynthetic99PayPdfItems();
    const { lines } = buildPdfPositionedLines(items);
    const layout = detectPdfColumnLayout(lines);

    expect(layout.columns).toHaveLength(4);
    expect(layout.columns.map((c) => c.label)).toEqual(["ID", "Tipo", "Valor", "Horário"]);

    const { rows } = applyPdfColumnLayout(lines, layout);
    const headerIdx = rows.findIndex((r) => r[0] === "ID" && r[2] === "Valor");
    expect(headerIdx).toBeGreaterThanOrEqual(0);

    // Every data row must have intact Valor in column index 2 and intact Horário in column index 3
    const dataRows = rows.slice(headerIdx + 1);
    expect(dataRows).toHaveLength(5);
    expect(dataRows.map((r) => r[2])).toEqual([
      "+R$ 5,00",
      "R$ 45,90",
      "-R$ 1.250,00",
      "-R$ 12.345,67",
      "-R$ 123.456,78",
    ]);
    expect(dataRows.map((r) => r[3])).toEqual([
      "01/03/2026 09:15:22",
      "02/03/2026 - 11:20:05",
      "03/03/2026, 14:40:10",
      "04/03/2026 18:05:00",
      "05/03/2026 às 20:11",
    ]);

    // End-to-end parseStatementInput on 99Pay PDF
    const guessed = guessStatementMapping(rows);
    expect(guessed.externalIdCol).toBe(0);
    expect(guessed.descriptionCol).toBe(1);
    expect(guessed.amountCol).toBe(2);
    expect(guessed.dateCol).toBe(3);

    const parsed = parseStatementInput(
      {
        format: "pdf",
        grid: rows,
        pdfLines: lines.map((l) => l.rawText),
        pdfColumnLayoutApplied: true,
      },
      {
        bankAccountId: "bank_99pay",
        currency: "BRL",
        existingKeys: [],
      },
    );

    expect(parsed.errorRows).toHaveLength(0);
    expect(parsed.rows).toHaveLength(5);
    expect(parsed.rows.map((r) => r.amount)).toEqual([5, 45.9, -1250, -12345.67, -123456.78]);
    expect(parsed.rows.map((r) => r.externalId)).toEqual([
      "99P-20260301-001",
      "99P-20260302-002",
      "99P-20260303-003",
      "99P-20260304-004",
      "99P-20260305-005",
    ]);
    expect(parsed.rows.map((r) => r.txnDate)).toEqual([
      "2026-03-01",
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
      "2026-03-05",
    ]);
  });

  it("3A: ajusta início e fim independentes, ignora texto em lacuna externa e respeita limites de adicionar/remover", () => {
    const items = buildSynthetic99PayPdfItems();
    const { lines } = buildPdfPositionedLines(items);
    let layout = detectPdfColumnLayout(lines);

    // Narrow Valor column so its startRatio moves right past xEnd of Valor (430/600 = 0.7167) -> drops values!
    const narrowedStart = updatePdfColumnBoundary(layout, 2, "end", 0.76);
    const shiftedOut = updatePdfColumnBoundary(narrowedStart, 2, "start", 0.73);
    const { rows: rowsMissingValor } = applyPdfColumnLayout(lines, shiftedOut);
    const headerIdx = rowsMissingValor.findIndex((r) => r[0] === "ID");
    // Column 2 must be empty on all 5 data rows because the monetary tokens fell into the gap
    for (const dataRow of rowsMissingValor.slice(headerIdx + 1)) {
      expect(dataRow[2]).toBe("");
    }

    // Independent start handle does NOT move neighbor's end handle
    const col1EndBefore = layout.columns[1]!.endRatio;
    const expandedLeft = updatePdfColumnBoundary(layout, 2, "start", col1EndBefore + 0.01);
    expect(expandedLeft.columns[1]!.endRatio).toBe(col1EndBefore);
    expect(expandedLeft.columns[2]!.startRatio).toBeGreaterThanOrEqual(col1EndBefore);

    // Rename, add up to MAX_PDF_COLUMNS, remove down to MIN_PDF_COLUMNS
    layout = renamePdfColumn(layout, 2, "Valor Líquido");
    expect(layout.columns[2]!.label).toBe("Valor Líquido");

    let grown = layout;
    for (let i = 0; i < 15; i++) grown = addPdfColumn(grown);
    expect(grown.columns.length).toBe(MAX_PDF_COLUMNS);

    let shrunk = layout;
    for (let i = 0; i < 10; i++) shrunk = removePdfColumn(shrunk, 0);
    expect(shrunk.columns.length).toBe(MIN_PDF_COLUMNS);
  });

  it("4A: serializa e isola layouts salvos por conta bancária sem afetar layouts v2 ou outras contas", () => {
    const layoutA: PdfColumnLayout = {
      version: 1,
      columns: [
        { id: "col_1", label: "ID", startRatio: 0.04, endRatio: 0.22 },
        { id: "col_2", label: "Tipo", startRatio: 0.24, endRatio: 0.5 },
        { id: "col_3", label: "Valor", startRatio: 0.53, endRatio: 0.73 },
        { id: "col_4", label: "Horário", startRatio: 0.76, endRatio: 0.96 },
      ],
    };
    const mappingA: ColumnMapping = {
      headerRowIndex: 1,
      dateCol: 3,
      descriptionCol: 1,
      historyCol: -1,
      externalIdCol: 0,
      amountCol: 2,
      debitCol: -1,
      creditCol: -1,
      balanceCol: -1,
      amountMode: "signed",
      typeCol: -1,
      invertSign: false,
    };

    const json = serializePdfColumnLayout(layoutA);
    const restoredLayout = deserializePdfColumnLayout(json);
    expect(restoredLayout).toEqual(layoutA);

    const dataA = buildBankStatementMappingData({
      bankAccountId: "bank_99pay",
      mapping: mappingA,
      pdfLayout: layoutA,
      pdfMapping: mappingA,
    });

    // Existing v2 CSV mapping on another bank account
    const ctrlA: Control = {
      id: statementMappingControlId("bank_99pay"),
      kind: STATEMENT_MAPPING_CONTROL_KIND,
      name: "Mapeamento — 99Pay",
      date: "",
      amount: 0,
      data: dataA,
      updated: "2026-03-10T10:00:00Z",
    };
    const ctrlB: Control = {
      id: statementMappingControlId("bank_other"),
      kind: STATEMENT_MAPPING_CONTROL_KIND,
      name: "Mapeamento — Outro Banco",
      date: "",
      amount: 0,
      data: {
        v: "2",
        bankAccountId: "bank_other",
        headerRowIndex: "0",
        dateCol: "0",
        descriptionCol: "1",
        historyCol: "-1",
        externalIdCol: "-1",
        amountCol: "2",
        debitCol: "-1",
        creditCol: "-1",
        balanceCol: "-1",
        amountMode: "signed",
        typeCol: "-1",
        invertSign: "0",
      },
    };
    const ctrlCleared: Control = {
      id: statementMappingControlId("bank_cleared"),
      kind: STATEMENT_MAPPING_CONTROL_KIND,
      name: "Mapeamento — Limpo",
      date: "",
      amount: 0,
      data: { bankAccountId: "bank_cleared", cleared: "1" },
    };

    const map = extractSavedBankMappings([ctrlA, ctrlB, ctrlCleared]);
    expect(map.get("bank_99pay")?.pdfLayout).toEqual(layoutA);
    expect(map.get("bank_99pay")?.pdfMapping?.dateCol).toBe(3);
    expect(map.get("bank_other")?.pdfLayout).toBeNull();
    expect(map.get("bank_other")?.mapping.dateCol).toBe(0);
    expect(map.has("bank_cleared")).toBe(false);
  });

  it("2A: preserva parsers especializados (Banco Inter PDF) sem layout salvo e dá prioridade ao layout salvo quando presente", () => {
    const interLines = [
      "Banco Inter S.A. - Extrato Conta Corrente",
      "Saldo anterior: R$ 1.000,00",
      "10 de Março de 2026",
      "Pix recebido Cliente X R$ 500,00 R$ 1.500,00",
      "Saldo final: R$ 1.500,00",
    ];
    // Without saved PDF layout -> native Inter PDF parser runs untouched
    const autoParsed = parseStatementInput(
      {
        format: "pdf",
        pdfLines: interLines,
        grid: [["10/03/2026", "Pix recebido Cliente X", "500,00", "1.500,00"]],
      },
      {
        bankAccountId: "bank_inter",
        currency: "BRL",
        existingKeys: [],
      },
    );
    expect(autoParsed.parserName).toBe("inter_pdf");
    expect(autoParsed.rows).toHaveLength(1);

    // With saved per-account PDF column layout -> saved layout takes priority (2A)
    const savedOverride = parseStatementInput(
      {
        format: "pdf",
        pdfLines: interLines,
        grid: [
          ["Data", "Descrição", "Valor"],
          ["10/03/2026", "Pix custom", "500,00"],
        ],
        pdfColumnLayoutApplied: true,
      },
      {
        bankAccountId: "bank_inter",
        currency: "BRL",
        existingKeys: [],
        usedSavedPdfLayout: true,
        savedMapping: {
          headerRowIndex: 0,
          dateCol: 0,
          descriptionCol: 1,
          historyCol: -1,
          externalIdCol: -1,
          amountCol: 2,
          debitCol: -1,
          creditCol: -1,
          balanceCol: -1,
          amountMode: "signed",
          typeCol: -1,
          invertSign: false,
        },
      },
    );
    expect(savedOverride.parserName).toBe("manual_table");
    expect(savedOverride.usedSavedMapping).toBe(true);
    expect(savedOverride.rows[0]?.originalDescription).toBe("Pix custom");
  });

  it("não-regressão: pdfItemsToGrid continua funcionando para PDFs sem width/pageWidth (ex.: Plano de Contas)", () => {
    const chartItems: PdfTextItem[] = [
      { text: "Código", x: 30, y: 760, page: 1 },
      { text: "Descrição", x: 140, y: 760, page: 1 },
      { text: "Tipo", x: 420, y: 760, page: 1 },
      { text: "1.1.1.01", x: 30, y: 740, page: 1 },
      { text: "Caixa Geral", x: 140, y: 740, page: 1 },
      { text: "Analítica", x: 420, y: 740, page: 1 },
      { text: "1.1.1.02", x: 30, y: 720, page: 1 },
      { text: "Banco Movimento", x: 140, y: 720, page: 1 },
      { text: "Analítica", x: 420, y: 720, page: 1 },
    ];
    const grid = pdfItemsToGrid(chartItems);
    expect(grid.rows).toHaveLength(3);
    expect(grid.rows[1]).toEqual(["1.1.1.01", "Caixa Geral", "Analítica"]);
    expect(grid.rows[2]).toEqual(["1.1.1.02", "Banco Movimento", "Analítica"]);
  });
});

// ---- UI Integration Tests for ImportsPage + PdfColumnEditor ----

const mockSaveBankStatementMapping = vi.fn();
const mockClearBankStatementMapping = vi.fn();
const mockReadStatementFile = vi.fn();
const mockListControlsByKinds = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: { children: React.ReactNode }) => <a {...props}>{children}</a>,
  useNavigate: () => vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "test-user", email: "test@example.com" },
  }),
}));

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    entity: { id: "ent_test", name: "Empresa Teste", functionalCurrency: "BRL" },
    canEdit: true,
  }),
}));

vi.mock("@/hooks/use-cadastros", () => ({
  useAccounts: () => ({
    data: [
      { id: "acc_99pay", code: "1.1.1.05", description: "99Pay Conta" },
      { id: "acc_other", code: "1.1.1.06", description: "Banco Beta" },
    ],
  }),
  useBankAccounts: () => ({
    data: [
      {
        id: "bank_99pay",
        name: "99Pay Principal",
        institution_name: "99Pay",
        ledger_account_id: "acc_99pay",
        currency: "BRL",
        is_active: true,
      },
      {
        id: "bank_beta",
        name: "Banco Beta",
        institution_name: "Beta",
        ledger_account_id: "acc_other",
        currency: "BRL",
        is_active: true,
      },
    ],
  }),
}));

vi.mock("@/hooks/use-extratos", () => ({
  extratosKeys: {
    batches: (entityId: string) => ["batches", entityId],
    transactionsScoped: (entityId: string, scope: unknown) => ["txns-scoped", entityId, scope],
  },
  useImportBatches: () => ({
    data: [],
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/integrations/firebase/controls", () => ({
  listControlsByKinds: (...args: unknown[]) => mockListControlsByKinds(...args),
}));

vi.mock("@/integrations/firebase/db", () => ({
  confirmStatementImport: vi.fn(),
  listBankTransactionsScoped: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/integrations/firebase/statement-mappings", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/integrations/firebase/statement-mappings")>();
  return {
    ...actual,
    saveBankStatementMapping: (...args: unknown[]) => mockSaveBankStatementMapping(...args),
    clearBankStatementMapping: (...args: unknown[]) => mockClearBankStatementMapping(...args),
  };
});

vi.mock("@/lib/read-statement-file", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/read-statement-file")>();
  return {
    ...actual,
    readStatementFile: (...args: unknown[]) => mockReadStatementFile(...args),
  };
});

import { ImportsPage } from "@/components/imports-page";

function makeSyntheticLoaded99PayFile(): LoadedStatementFile {
  const items = buildSynthetic99PayPdfItems();
  const { lines, repeatedLinesDropped } = buildPdfPositionedLines(items);
  const autoLayout = detectPdfColumnLayout(lines);
  const { rows } = applyPdfColumnLayout(lines, autoLayout, repeatedLinesDropped);
  return {
    fileName: "extrato-99pay-marco.pdf",
    fileSha256: "a".repeat(64),
    sizeBytes: 12345,
    format: "pdf",
    grid: rows,
    pdfLines: lines.map((l) => l.rawText),
    pdfPositionedLines: lines,
    pdfRepeatedLinesDropped: repeatedLinesDropped,
    notes: ["1 página(s) de PDF lidas localmente."],
  };
}

describe("ImportsPage + PdfColumnEditor — UI em tempo real, arrasto, teclado e persistência por conta", () => {
  let savedControls: Control[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    savedControls = [];
    mockListControlsByKinds.mockImplementation(async () => [...savedControls]);
    mockReadStatementFile.mockResolvedValue(makeSyntheticLoaded99PayFile());
    mockSaveBankStatementMapping.mockImplementation(
      async (
        _entityId: string,
        _uid: string,
        bankAccountId: string,
        bankName: string,
        mapping: ColumnMapping,
        sheetName?: string | null,
        options?: { pdfLayout?: PdfColumnLayout | null; pdfMapping?: ColumnMapping | null },
      ) => {
        const data = buildBankStatementMappingData({
          bankAccountId,
          mapping,
          sheetName: sheetName ?? null,
          pdfLayout: options?.pdfLayout,
          pdfMapping: options?.pdfMapping,
        });
        const id = statementMappingControlId(bankAccountId);
        savedControls = [
          ...savedControls.filter((c) => c.id !== id),
          {
            id,
            kind: STATEMENT_MAPPING_CONTROL_KIND,
            name: `Mapeamento de extrato — ${bankName}`,
            date: "",
            amount: 0,
            data,
            updated: new Date().toISOString(),
          },
        ];
      },
    );
    mockClearBankStatementMapping.mockImplementation(
      async (_entityId: string, _uid: string, bankAccountId: string) => {
        const id = statementMappingControlId(bankAccountId);
        savedControls = savedControls.filter((c) => c.id !== id);
      },
    );
  });

  function ensurePointerEventPolyfill() {
    if (typeof globalThis.PointerEvent === "undefined") {
      class JsdomPointerEvent extends MouseEvent {
        readonly pointerId: number;
        readonly pointerType: string;
        constructor(type: string, params: PointerEventInit = {}) {
          super(type, params);
          this.pointerId = params.pointerId ?? 1;
          this.pointerType = params.pointerType ?? "mouse";
        }
      }
      Object.defineProperty(globalThis, "PointerEvent", {
        value: JsdomPointerEvent,
        configurable: true,
        writable: true,
      });
    }
    if (typeof HTMLElement !== "undefined") {
      if (!HTMLElement.prototype.scrollIntoView) {
        HTMLElement.prototype.scrollIntoView = () => {};
      }
      if (!HTMLElement.prototype.hasPointerCapture) {
        HTMLElement.prototype.hasPointerCapture = () => false;
      }
      if (!HTMLElement.prototype.releasePointerCapture) {
        HTMLElement.prototype.releasePointerCapture = () => {};
      }
    }
  }

  function renderPage() {
    ensurePointerEventPolyfill();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={qc}>
        <ImportsPage />
      </QueryClientProvider>,
    );
  }

  it("carrega PDF 99Pay, atualiza prévia e contagens em tempo real ao arrastar/teclar sem gravar no Firestore, salva layout e restaura por conta", async () => {
    const { container } = renderPage();

    // Wait for controls query to use STATEMENT_MAPPING_CONTROL_KIND ("statement_mapping")
    await waitFor(() => {
      expect(mockListControlsByKinds).toHaveBeenCalledWith("ent_test", "test-user", [
        "period",
        STATEMENT_MAPPING_CONTROL_KIND,
      ]);
    });

    // Upload synthetic 99Pay PDF
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const fakePdf = new File(["%PDF-1.4"], "extrato-99pay-marco.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [fakePdf] } });

    // Editor opens automatically with 4 columns and 5 valid rows, 0 invalid
    const editor = await screen.findByTestId("pdf-column-editor");
    expect(editor).toBeTruthy();
    const liveCounts = screen.getByTestId("pdf-editor-live-counts");
    expect(liveCounts.textContent).toContain("4 colunas");
    expect(liveCounts.textContent).toContain("Válidos: 5");
    expect(liveCounts.textContent).toContain("Inválidos/incompletos: 0");

    // Mock bounding box on the track so Pointer Events calculate exact ratios
    const track = screen.getByTestId("pdf-column-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 300,
      right: 1000,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Drag Valor END handle right slightly, then START handle past Valor (740px = 74%) ->
    // monetary tokens fall outside all ranges and live counts immediately flip to 0 valid / 5 invalid!
    const valorEndHandle = screen.getByTestId("pdf-handle-end-2");
    fireEvent.pointerDown(valorEndHandle, { clientX: 760, pointerId: 1 });
    fireEvent.pointerMove(valorEndHandle, { clientX: 760, pointerId: 1 });
    fireEvent.pointerUp(valorEndHandle, { clientX: 760, pointerId: 1 });

    const valorStartHandle = screen.getByTestId("pdf-handle-start-2");
    fireEvent.pointerDown(valorStartHandle, { clientX: 735, pointerId: 2 });
    fireEvent.pointerMove(valorStartHandle, { clientX: 735, pointerId: 2 });

    // Even BEFORE pointerUp, preview updated immediately and ZERO writes happened during drag!
    expect(screen.getByTestId("pdf-editor-live-counts").textContent).toContain("Válidos: 0");
    expect(screen.getByTestId("pdf-editor-live-counts").textContent).toContain(
      "Inválidos/incompletos: 5",
    );
    expect(mockSaveBankStatementMapping).not.toHaveBeenCalled();

    fireEvent.pointerUp(valorStartHandle, { clientX: 735, pointerId: 2 });
    expect(mockSaveBankStatementMapping).not.toHaveBeenCalled();

    // Drag Valor START handle back to 520px (52%) and fine-tune with keyboard Shift+ArrowLeft
    fireEvent.pointerDown(valorStartHandle, { clientX: 520, pointerId: 3 });
    fireEvent.pointerMove(valorStartHandle, { clientX: 520, pointerId: 3 });
    fireEvent.pointerUp(valorStartHandle, { clientX: 520, pointerId: 3 });
    fireEvent.keyDown(valorStartHandle, { key: "ArrowLeft", shiftKey: true });

    expect(screen.getByTestId("pdf-editor-live-counts").textContent).toContain("Válidos: 5");
    expect(screen.getByTestId("pdf-editor-live-counts").textContent).toContain(
      "Inválidos/incompletos: 0",
    );
    expect(mockSaveBankStatementMapping).not.toHaveBeenCalled();

    // Explicit 1A action: click "Salvar layout agora"
    fireEvent.click(screen.getByRole("button", { name: /Salvar layout agora/i }));
    await waitFor(() => {
      expect(mockSaveBankStatementMapping).toHaveBeenCalledTimes(1);
    });
    const firstCall = mockSaveBankStatementMapping.mock.calls[0]!;
    expect(firstCall[2]).toBe("bank_99pay");
    expect(firstCall[6]?.pdfLayout?.columns).toHaveLength(4);
    // Start handle was dragged to 0.52 then Shift+ArrowLeft (-0.02) -> 0.50
    expect(firstCall[6]?.pdfLayout?.columns[2]?.startRatio).toBeCloseTo(0.5, 2);

    // Saved badge appears and "Esquecer layout salvo" becomes available
    await waitFor(() => {
      expect(screen.getByText("Layout salvo desta conta")).toBeTruthy();
    });

    // Forget saved layout works without deleting any transactions/batches
    fireEvent.click(screen.getByRole("button", { name: /Esquecer layout salvo/i }));
    await waitFor(() => {
      expect(mockClearBankStatementMapping).toHaveBeenCalledWith(
        "ent_test",
        "test-user",
        "bank_99pay",
        expect.any(String),
      );
    });
  }, 15_000);

  it("restaura layout salvo automaticamente em nova importação da mesma conta e isola contas diferentes", async () => {
    const savedLayout99Pay: PdfColumnLayout = {
      version: 1,
      columns: [
        { id: "col_1", label: "ID 99", startRatio: 0.04, endRatio: 0.22 },
        { id: "col_2", label: "Tipo 99", startRatio: 0.24, endRatio: 0.5 },
        { id: "col_3", label: "Valor 99Pay", startRatio: 0.51, endRatio: 0.74 },
        { id: "col_4", label: "Horário 99", startRatio: 0.76, endRatio: 0.96 },
      ],
    };
    const savedMapping99Pay: ColumnMapping = {
      headerRowIndex: 1,
      dateCol: 3,
      descriptionCol: 1,
      historyCol: -1,
      externalIdCol: 0,
      amountCol: 2,
      debitCol: -1,
      creditCol: -1,
      balanceCol: -1,
      amountMode: "signed",
      typeCol: -1,
      invertSign: false,
    };
    savedControls = [
      {
        id: statementMappingControlId("bank_99pay"),
        kind: STATEMENT_MAPPING_CONTROL_KIND,
        name: "Mapeamento — 99Pay",
        date: "",
        amount: 0,
        data: buildBankStatementMappingData({
          bankAccountId: "bank_99pay",
          mapping: savedMapping99Pay,
          pdfLayout: savedLayout99Pay,
          pdfMapping: savedMapping99Pay,
        }),
        updated: "2026-03-10T10:00:00Z",
      },
    ];

    const { container } = renderPage();
    await waitFor(() => {
      expect(mockListControlsByKinds).toHaveBeenCalled();
    });

    // Flush query resolution inside act so savedMappingsByBank is populated before selecting the file
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["%PDF-1.4"], "extrato-99pay-abril.pdf", { type: "application/pdf" })],
      },
    });

    // Saved layout applied automatically (parserLabel indicates saved layout)
    await waitFor(() => {
      expect(screen.getByText(/PDF \(layout salvo da conta\)/i)).toBeTruthy();
    });

    // Open the PDF column editor to inspect restored custom column names & bounds
    fireEvent.click(screen.getByRole("button", { name: /Ajustar colunas do PDF/i }));
    const col3Input = (await screen.findByLabelText("Nome da coluna 3")) as HTMLInputElement;
    expect(col3Input.value).toBe("Valor 99Pay");
    expect(screen.getByText("Layout salvo desta conta")).toBeTruthy();

    // Restore auto-detect reverts locally without erasing the saved layout in Firestore
    fireEvent.click(screen.getByRole("button", { name: /Restaurar detecção automática/i }));
    await waitFor(() => {
      const updatedCol3 = screen.getByLabelText("Nome da coluna 3") as HTMLInputElement;
      expect(updatedCol3.value).toBe("Valor");
    });
    expect(mockClearBankStatementMapping).not.toHaveBeenCalled();

    // Switching to another bank account (Banco Beta) must NOT apply 99Pay's saved layout
    const bankTrigger = container.querySelector("#import-bank-select") as HTMLElement;
    expect(bankTrigger).toBeTruthy();
    fireEvent.click(bankTrigger);
    const betaOption = await screen.findByRole("option", { name: /Banco Beta/i });
    fireEvent.click(betaOption);
    await waitFor(() => {
      expect(screen.queryByText("Layout salvo desta conta")).toBeNull();
    });
    expect((screen.getByLabelText("Nome da coluna 3") as HTMLInputElement).value).toBe("Valor");
  }, 15_000);
});
