import { parseDelimited } from "./chart-import";
import { pdfItemsToGrid, type PdfTextItem } from "./pdf-table";
import { normalizeXlsxZipBuffer } from "./xlsx-zip-fix";

export interface TableFile {
  grid: string[][];
  notes: string[];
}

/** Reads a PDF, CSV, XLS or XLSX in the browser into a grid of text cells. The file is not sent anywhere. */
export async function readTableFile(file: File): Promise<TableFile> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf")) {
    const pdfjs = await import("pdfjs-dist");
    const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const items: PdfTextItem[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item)) continue;
        items.push({
          text: item.str,
          x: Number(item.transform[4] ?? 0),
          y: Number(item.transform[5] ?? 0),
          page: p,
        });
      }
    }
    if (items.length === 0)
      throw new Error(
        "Este PDF não contém texto (parece digitalizado). Exporte o plano de contas em PDF de texto, CSV ou Excel.",
      );
    const { rows, repeatedLinesDropped } = pdfItemsToGrid(items);
    const notes = [`${doc.numPages} página(s) lidas.`];
    if (repeatedLinesDropped > 0)
      notes.push(`${repeatedLinesDropped} linha(s) de cabeçalho repetido foram ignoradas.`);
    return { grid: rows, notes };
  }
  if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
    const XLSX = await import("xlsx");
    const normalized = normalizeXlsxZipBuffer(await file.arrayBuffer());
    const book = XLSX.read(normalized, { type: "array" });
    const sheetName = book.SheetNames[0];
    const sheet = sheetName ? book.Sheets[sheetName] : undefined;
    if (!sheet) throw new Error("A planilha está vazia.");
    const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "" });
    const grid = raw
      .map((r) => r.map((c) => String(c ?? "").trim()))
      .filter((r) => r.some((c) => c !== ""));
    const notes =
      book.SheetNames.length > 1
        ? [`Foi lida a primeira aba ("${sheetName}") de ${book.SheetNames.length}.`]
        : [];
    return { grid, notes };
  }
  if (name.endsWith(".csv") || name.endsWith(".txt")) {
    const buffer = await file.arrayBuffer();
    let text = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    if (text.includes("\uFFFD")) text = new TextDecoder("windows-1252").decode(buffer);
    return { grid: parseDelimited(text), notes: [] };
  }
  throw new Error("Formato não suportado. Use PDF, CSV, XLS ou XLSX.");
}
