/** A piece of text and where it sits on the page (PDF points; y grows upward). */
export interface PdfTextItem {
  text: string;
  x: number;
  y: number;
  page: number;
}

export interface PdfGrid {
  rows: string[][];
  /** Lines dropped because they repeat on several pages without any number (column titles, footers). */
  repeatedLinesDropped: number;
}

/**
 * Rebuilds a table from positioned text: lines by vertical position, columns by the
 * horizontal positions where text starts on many lines. Works on text PDFs; a scanned
 * PDF has no text items and yields no rows.
 */
export function pdfItemsToGrid(items: readonly PdfTextItem[]): PdfGrid {
  const clean = items.filter((i) => i.text.trim() !== "");
  const lines: PdfTextItem[][] = [];
  const sorted = [...clean].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  for (const item of sorted) {
    const last = lines.at(-1);
    const ref = last?.[0];
    if (last && ref && ref.page === item.page && Math.abs(ref.y - item.y) <= 3) last.push(item);
    else lines.push([item]);
  }
  for (const line of lines) line.sort((a, b) => a.x - b.x);

  const keyOf = (line: PdfTextItem[]) => line.map((i) => i.text.trim()).join(" ");
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(keyOf(line), (counts.get(keyOf(line)) ?? 0) + 1);
  const kept = lines.filter((line) => {
    const key = keyOf(line);
    return !((counts.get(key) ?? 0) > 1 && !/\d/.test(key));
  });

  // Column starts: x positions (within 4pt) used by a meaningful share of the lines.
  const starts: { x: number; n: number }[] = [];
  for (const line of kept) {
    for (const item of line) {
      const hit = starts.find((s) => Math.abs(s.x - item.x) <= 4);
      if (hit) hit.n++;
      else starts.push({ x: item.x, n: 1 });
    }
  }
  const threshold = Math.max(2, Math.ceil(kept.length * 0.03));
  const columns = starts
    .filter((s) => s.n >= threshold)
    .map((s) => s.x)
    .sort((a, b) => a - b);
  if (columns.length === 0) return { rows: [], repeatedLinesDropped: lines.length - kept.length };

  const rows = kept.map((line) => {
    const row = columns.map(() => "");
    for (const item of line) {
      let col = 0;
      columns.forEach((x, c) => {
        if (item.x >= x - 4) col = c;
      });
      row[col] = row[col] ? `${row[col]} ${item.text.trim()}` : item.text.trim();
    }
    return row;
  });
  return { rows, repeatedLinesDropped: lines.length - kept.length };
}
