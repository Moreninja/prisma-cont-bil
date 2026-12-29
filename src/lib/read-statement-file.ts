import { parseDelimited } from "./chart-import";
import {
  buildPdfPositionedLines,
  detectPdfColumnLayout,
  applyPdfColumnLayout,
  type PdfPositionedLine,
  type PdfTextItem,
} from "./pdf-table";
import {
  computeFileSha256Hex,
  type RawStatementInput,
  type StatementFormat,
} from "./statement-import";
import { normalizeXlsxZipBuffer } from "./xlsx-zip-fix";

export interface StatementSheetData {
  name: string;
  grid: string[][];
}

export interface LoadedStatementFile extends RawStatementInput {
  fileName: string;
  fileSha256: string;
  sizeBytes: number;
  sheets?: StatementSheetData[];
  activeSheetName?: string;
  /** Pre-grouped positioned PDF lines (in memory) for live column boundary adjustments. */
  pdfPositionedLines?: PdfPositionedLine[];
  pdfRepeatedLinesDropped?: number;
}

/** Switches the active Excel sheet on an already-loaded statement file. */
export function selectStatementSheet(
  file: LoadedStatementFile,
  sheetName: string,
): LoadedStatementFile {
  const sheet = file.sheets?.find((s) => s.name === sheetName);
  if (!sheet) return file;
  const totalSheets = file.sheets?.length ?? 1;
  return {
    ...file,
    activeSheetName: sheet.name,
    grid: sheet.grid,
    notes:
      totalSheets > 1
        ? [`Aba ativa: "${sheet.name}" (${totalSheets} abas disponíveis na planilha).`]
        : [],
  };
}

/** Parses all sheets of an XLS/XLSX workbook buffer into trimmed string grids. */
export async function parseWorkbookSheetsFromBuffer(
  buffer: ArrayBuffer,
): Promise<StatementSheetData[]> {
  const XLSX = await import("xlsx");
  const normalized = normalizeXlsxZipBuffer(buffer);
  const book = XLSX.read(normalized, { type: "array" });
  const sheets: StatementSheetData[] = [];
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name];
    if (!sheet) continue;
    const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: false,
      defval: "",
    });
    const grid = raw
      .map((r) => r.map((c) => String(c ?? "").trim()))
      .filter((r) => r.some((c) => c !== ""));
    sheets.push({ name, grid });
  }
  return sheets;
}

function pdfItemsToChronologicalLines(items: readonly PdfTextItem[]): string[] {
  const clean = items.filter((i) => i.text.trim() !== "");
  const sorted = [...clean].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  const lines: PdfTextItem[][] = [];
  for (const item of sorted) {
    const last = lines.at(-1);
    const ref = last?.[0];
    if (last && ref && ref.page === item.page && Math.abs(ref.y - item.y) <= 3) {
      last.push(item);
    } else {
      lines.push([item]);
    }
  }
  return lines.map((line) => {
    line.sort((a, b) => a.x - b.x);
    return line
      .map((i) => i.text.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  });
}

function decodeTextBuffer(buffer: ArrayBuffer): string {
  let text = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
  if (text.includes("\uFFFD")) {
    text = new TextDecoder("windows-1252").decode(buffer);
  }
  return text.replace(/^\uFEFF/, "");
}

/** Reads PDF, CSV, XLS, XLSX or OFX bank statement files locally in the browser. */
export async function readStatementFile(file: File): Promise<LoadedStatementFile> {
  const lower = file.name.toLowerCase();
  const buffer = await file.arrayBuffer();
  const fileSha256 = await computeFileSha256Hex(buffer);

  if (lower.endsWith(".ofx") || lower.endsWith(".qfx")) {
    const text = decodeTextBuffer(buffer);
    if (!/<STMTTRN>/i.test(text) && !/<OFX>/i.test(text)) {
      throw new Error("Arquivo OFX inválido ou sem bloco de transações (<STMTTRN>).");
    }
    return {
      fileName: file.name,
      fileSha256,
      sizeBytes: file.size,
      format: "ofx",
      text,
      notes: [],
    };
  }

  if (lower.endsWith(".pdf")) {
    const pdfjs = await import("pdfjs-dist");
    const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
    const items: PdfTextItem[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const pageWidth =
        Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : undefined;
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item)) continue;
        const transform = Array.isArray(item.transform) ? item.transform : [];
        const a = Number(transform[0] ?? 0);
        const b = Number(transform[1] ?? 0);
        const fontSize = Math.hypot(a, b) || undefined;
        const rawWidth = "width" in item ? Number(item.width ?? 0) : 0;
        items.push({
          text: item.str,
          x: Number(transform[4] ?? 0),
          y: Number(transform[5] ?? 0),
          page: p,
          width: Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : undefined,
          pageWidth,
          fontSize,
        });
      }
    }
    if (items.length === 0) {
      throw new Error(
        "Este PDF não contém texto selecionável (parece digitalizado). Exporte o extrato em PDF de texto, CSV, Excel ou OFX.",
      );
    }
    const pdfLines = pdfItemsToChronologicalLines(items);
    const { lines: pdfPositionedLines, repeatedLinesDropped } = buildPdfPositionedLines(items);
    const autoLayout = detectPdfColumnLayout(pdfPositionedLines);
    const { rows } = applyPdfColumnLayout(pdfPositionedLines, autoLayout, repeatedLinesDropped);
    return {
      fileName: file.name,
      fileSha256,
      sizeBytes: file.size,
      format: "pdf",
      grid: rows,
      pdfLines,
      pdfPositionedLines,
      pdfRepeatedLinesDropped: repeatedLinesDropped,
      notes: [`${doc.numPages} página(s) de PDF lidas localmente.`],
    };
  }

  if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    const sheets = await parseWorkbookSheetsFromBuffer(buffer);
    if (sheets.length === 0) throw new Error("A planilha está vazia.");
    const defaultSheet = sheets.find((s) => s.grid.length > 0) ?? sheets[0]!;
    const format: StatementFormat = lower.endsWith(".xls") ? "xls" : "xlsx";
    const notes =
      sheets.length > 1
        ? [`Aba ativa: "${defaultSheet.name}" (${sheets.length} abas disponíveis na planilha).`]
        : [];
    return {
      fileName: file.name,
      fileSha256,
      sizeBytes: file.size,
      format,
      grid: defaultSheet.grid,
      sheets,
      activeSheetName: defaultSheet.name,
      notes,
    };
  }

  if (lower.endsWith(".csv") || lower.endsWith(".txt")) {
    const text = decodeTextBuffer(buffer);
    return {
      fileName: file.name,
      fileSha256,
      sizeBytes: file.size,
      format: "csv",
      grid: parseDelimited(text),
      notes: [],
    };
  }

  throw new Error("Formato não suportado. Use PDF, CSV, XLS, XLSX ou OFX.");
}
