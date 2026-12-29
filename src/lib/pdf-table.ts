/** A piece of text and where it sits on the page (PDF points; y grows upward). */
export interface PdfTextItem {
  text: string;
  x: number;
  y: number;
  page: number;
  /** Rendered width of the text item in PDF points (optional for backward compatibility). */
  width?: number | undefined;
  /** Width of the page in PDF points (optional; inferred from items when omitted). */
  pageWidth?: number | undefined;
  /** Font height/size in PDF points (optional fallback when width is 0). */
  fontSize?: number | undefined;
}

export interface PdfColumnRange {
  id: string;
  label: string;
  /** Normalized left boundary [0, 1] relative to page width. */
  startRatio: number;
  /** Normalized right boundary [0, 1] relative to page width. */
  endRatio: number;
}

export interface PdfColumnLayout {
  version: 1;
  columns: PdfColumnRange[];
}

export interface PdfPositionedToken {
  text: string;
  /** Normalized left edge [0, 1]. */
  x0: number;
  /** Normalized right edge [0, 1]. */
  x1: number;
  /** Normalized horizontal center [0, 1]. */
  xCenter: number;
  /** True when the token is a complete atomic monetary value (sign + currency + number). */
  isMonetary: boolean;
}

export interface PdfPositionedLine {
  page: number;
  y: number;
  rawText: string;
  tokens: PdfPositionedToken[];
}

export interface PdfGrid {
  rows: string[][];
  /** Lines dropped because they repeat on several pages without any number (column titles, footers). */
  repeatedLinesDropped: number;
}

export const MIN_PDF_COLUMNS = 2;
export const MAX_PDF_COLUMNS = 12;
export const MIN_PDF_COLUMN_WIDTH_RATIO = 0.02;

const LINE_Y_TOLERANCE_PT = 3;
const PROJECTION_BINS = 500;
const MERGE_GAP_RATIO = 0.012;
const MONETARY_ADJACENT_GAP_RATIO = 0.028;
const MONETARY_TIGHT_GAP_RATIO = 0.014;

const MONETARY_PREFIX_RE = /^(?:[+-]|(?:[+-]\s*)?(?:R\$|US\$|€|BRL|USD|EUR)(?:\s*[+-])?)$/i;
const MONETARY_SUFFIX_RE = /^(?:[DC]|[+-])$/i;
const MONETARY_WITH_CURRENCY_RE =
  /^(?:[+-]\s*)?(?:R\$|US\$|€|BRL|USD|EUR)\s*(?:[+-]\s*)?(?:\(\s*)?(?:\d{1,3}(?:[.,]\d{3})*[.,]\d{2}|\d+[.,]\d{2})(?:\s*\))?(?:\s*[DC]|\s*-)?$/i;
const MONETARY_BR_PLAIN_RE =
  /^(?:[+-]\s*)?(?:\(\s*)?(?:\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})(?:\s*\))?(?:\s*[DC]|\s*-)?$/i;
const MONETARY_US_PLAIN_RE =
  /^(?:[+-]\s*)?(?:\(\s*)?(?:\d{1,3}(?:,\d{3})+\.\d{2}|[+-]\s*\d+\.\d{2})(?:\s*\))?(?:\s*[DC]|\s*-)?$/i;
const PARTIAL_MONETARY_LEAD_RE =
  /^(?:[+-]\s*)?(?:(?:R\$|US\$|€|BRL|USD|EUR)\s*)?(?:[+-]\s*)?\d{1,3}(?:[.,]\d{0,3})*$/i;
const PARTIAL_MONETARY_CONT_RE =
  /^(?:[.,]\d{2}(?:\s*[DC]|-)?|\d{3}[.,]\d{2}(?:\s*[DC]|-)?|\d{3}\.?)$/i;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundRatio(value: number): number {
  return Math.round(clamp01(value) * 10000) / 10000;
}

/** True when `raw` represents a complete monetary value (never matches dates or account codes). */
export function isAtomicMonetaryText(raw: string): boolean {
  const s = raw.trim().replace(/\s+/g, " ");
  if (!s) return false;
  if (s.includes("/") || s.includes(":")) return false;
  return (
    MONETARY_WITH_CURRENCY_RE.test(s) ||
    MONETARY_BR_PLAIN_RE.test(s) ||
    MONETARY_US_PLAIN_RE.test(s)
  );
}

function joinMonetaryFragments(fragments: readonly string[]): string {
  let out = "";
  for (const raw of fragments) {
    const part = raw.trim();
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    const prevLast = out[out.length - 1] ?? "";
    const nextFirst = part[0] ?? "";
    if (
      prevLast === "+" ||
      prevLast === "-" ||
      prevLast === "(" ||
      prevLast === "." ||
      prevLast === "," ||
      nextFirst === "," ||
      nextFirst === "." ||
      nextFirst === ")"
    ) {
      out += part;
    } else {
      out += ` ${part}`;
    }
  }
  return out;
}

function estimateTokenWidthPt(item: PdfTextItem): number {
  if (typeof item.width === "number" && Number.isFinite(item.width) && item.width > 0) {
    return item.width;
  }
  const len = Math.max(1, item.text.trim().length);
  const charWidth =
    typeof item.fontSize === "number" && Number.isFinite(item.fontSize) && item.fontSize > 0
      ? item.fontSize * 0.54
      : 5.2;
  return Math.max(4, len * charWidth);
}

interface NormalizedRawToken {
  text: string;
  x0: number;
  x1: number;
}

/**
 * Merges adjacent intra-line fragments that form a single monetary value
 * (e.g. ["-", "R$", "1.250,00"] or ["-R$", "45,90"] or ["1.250,00", "D"])
 * into one atomic monetary token so sign, currency, thousands and cents never split.
 */
function mergeAtomicMonetaryTokens(rawTokens: readonly NormalizedRawToken[]): PdfPositionedToken[] {
  const merged: PdfPositionedToken[] = [];
  let i = 0;

  while (i < rawTokens.length) {
    const cur = rawTokens[i]!;
    let matchedLen = 0;
    let matchedText = "";

    const canStartMulti =
      MONETARY_PREFIX_RE.test(cur.text) ||
      isAtomicMonetaryText(cur.text) ||
      PARTIAL_MONETARY_LEAD_RE.test(cur.text);

    if (canStartMulti && i + 1 < rawTokens.length) {
      const maxSpan = Math.min(rawTokens.length - i, 4);
      for (let span = maxSpan; span >= 2; span--) {
        const slice = rawTokens.slice(i, i + span);
        let gapsOk = true;
        for (let k = 0; k < slice.length - 1; k++) {
          const left = slice[k]!;
          const right = slice[k + 1]!;
          const gap = right.x0 - left.x1;
          const isNumericSplit =
            !MONETARY_PREFIX_RE.test(left.text) && !MONETARY_SUFFIX_RE.test(right.text);
          const maxGap = isNumericSplit ? MONETARY_TIGHT_GAP_RATIO : MONETARY_ADJACENT_GAP_RATIO;
          if (gap < -0.015 || gap > maxGap) {
            gapsOk = false;
            break;
          }
          if (isNumericSplit && !PARTIAL_MONETARY_CONT_RE.test(right.text)) {
            gapsOk = false;
            break;
          }
        }
        if (!gapsOk) continue;

        const candidate = joinMonetaryFragments(slice.map((t) => t.text));
        if (isAtomicMonetaryText(candidate)) {
          matchedLen = span;
          matchedText = candidate;
          break;
        }
      }
    }

    if (matchedLen >= 2) {
      const first = rawTokens[i]!;
      const last = rawTokens[i + matchedLen - 1]!;
      const x0 = clamp01(Math.min(first.x0, last.x0));
      const x1 = clamp01(Math.max(first.x1, last.x1));
      merged.push({
        text: matchedText,
        x0,
        x1,
        xCenter: (x0 + x1) / 2,
        isMonetary: true,
      });
      i += matchedLen;
      continue;
    }

    const x0 = clamp01(cur.x0);
    const x1 = clamp01(Math.max(cur.x0, cur.x1));
    merged.push({
      text: cur.text,
      x0,
      x1,
      xCenter: (x0 + x1) / 2,
      isMonetary: isAtomicMonetaryText(cur.text),
    });
    i += 1;
  }

  return merged;
}

/**
 * Groups positioned PDF text items into normalized lines (0..1 horizontal coordinates)
 * with intra-line atomic monetary merging and repeated non-numeric header/footer removal.
 */
export function buildPdfPositionedLines(items: readonly PdfTextItem[]): {
  lines: PdfPositionedLine[];
  repeatedLinesDropped: number;
} {
  const clean = items.filter((i) => i.text.trim() !== "");
  if (clean.length === 0) return { lines: [], repeatedLinesDropped: 0 };

  // Infer page width per page when not explicitly provided.
  const pageWidths = new Map<number, number>();
  const maxRightByPage = new Map<number, number>();
  for (const item of clean) {
    if (
      typeof item.pageWidth === "number" &&
      Number.isFinite(item.pageWidth) &&
      item.pageWidth > 0
    ) {
      pageWidths.set(item.page, item.pageWidth);
    }
    const right = item.x + estimateTokenWidthPt(item);
    maxRightByPage.set(item.page, Math.max(maxRightByPage.get(item.page) ?? 0, right));
  }
  const getPageWidth = (page: number): number => {
    const explicit = pageWidths.get(page);
    if (explicit && explicit > 0) return explicit;
    const maxRight = maxRightByPage.get(page) ?? 595;
    return Math.max(595, maxRight + 24);
  };

  const sorted = [...clean].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  const rawLines: PdfTextItem[][] = [];
  for (const item of sorted) {
    const last = rawLines.at(-1);
    const ref = last?.[0];
    if (last && ref && ref.page === item.page && Math.abs(ref.y - item.y) <= LINE_Y_TOLERANCE_PT) {
      last.push(item);
    } else {
      rawLines.push([item]);
    }
  }
  for (const line of rawLines) line.sort((a, b) => a.x - b.x);

  const keyOf = (line: PdfTextItem[]) => line.map((i) => i.text.trim()).join(" ");
  const counts = new Map<string, number>();
  for (const line of rawLines) counts.set(keyOf(line), (counts.get(keyOf(line)) ?? 0) + 1);

  const kept = rawLines.filter((line) => {
    const key = keyOf(line);
    return !((counts.get(key) ?? 0) > 1 && !/\d/.test(key));
  });

  const positioned: PdfPositionedLine[] = kept.map((line) => {
    const first = line[0]!;
    const pageW = getPageWidth(first.page);
    const normalized: NormalizedRawToken[] = line.map((item) => {
      const w = estimateTokenWidthPt(item);
      const x0 = clamp01(item.x / pageW);
      const x1 = clamp01((item.x + w) / pageW);
      return {
        text: item.text.trim(),
        x0,
        x1: Math.max(x0 + 0.002, x1),
      };
    });
    const tokens = mergeAtomicMonetaryTokens(normalized);
    return {
      page: first.page,
      y: first.y,
      rawText: tokens.map((t) => t.text).join(" "),
      tokens,
    };
  });

  return {
    lines: positioned,
    repeatedLinesDropped: rawLines.length - kept.length,
  };
}

/**
 * Clamps and normalizes a PDF column layout so every column satisfies:
 * 0 <= startRatio < endRatio <= 1, width >= MIN_PDF_COLUMN_WIDTH_RATIO,
 * sorted left-to-right, and non-overlapping.
 */
export function normalizePdfColumnLayout(layout: PdfColumnLayout): PdfColumnLayout {
  const raw = layout.columns.slice(0, MAX_PDF_COLUMNS);
  if (raw.length === 0) {
    return {
      version: 1,
      columns: [
        { id: "col_1", label: "Coluna 1", startRatio: 0.02, endRatio: 0.49 },
        { id: "col_2", label: "Coluna 2", startRatio: 0.51, endRatio: 0.98 },
      ],
    };
  }

  const sorted = [...raw].sort((a, b) => a.startRatio - b.startRatio || a.endRatio - b.endRatio);
  const cols: PdfColumnRange[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i]!;
    const prevEnd = i > 0 ? cols[i - 1]!.endRatio : 0;
    const minStart = prevEnd;
    const remainingAfter = sorted.length - 1 - i;
    const maxEnd = Math.max(
      minStart + MIN_PDF_COLUMN_WIDTH_RATIO,
      1 - remainingAfter * MIN_PDF_COLUMN_WIDTH_RATIO,
    );

    let start = clamp01(Math.max(minStart, c.startRatio));
    const end = clamp01(Math.min(maxEnd, Math.max(start + MIN_PDF_COLUMN_WIDTH_RATIO, c.endRatio)));
    if (end - start < MIN_PDF_COLUMN_WIDTH_RATIO) {
      start = Math.max(minStart, end - MIN_PDF_COLUMN_WIDTH_RATIO);
    }

    cols.push({
      id: c.id || `col_${i + 1}`,
      label: (c.label || `Coluna ${i + 1}`).trim().slice(0, 40) || `Coluna ${i + 1}`,
      startRatio: roundRatio(start),
      endRatio: roundRatio(end),
    });
  }

  return { version: 1, columns: cols };
}

/** Updates one column's independent start or end boundary with strict clamping and non-overlap. */
export function updatePdfColumnBoundary(
  layout: PdfColumnLayout,
  columnIndex: number,
  edge: "start" | "end",
  nextRatio: number,
): PdfColumnLayout {
  if (!Number.isFinite(nextRatio) || columnIndex < 0 || columnIndex >= layout.columns.length) {
    return layout;
  }
  const cols = layout.columns.map((c) => ({ ...c }));
  const target = cols[columnIndex]!;
  const prev = columnIndex > 0 ? cols[columnIndex - 1]! : null;
  const next = columnIndex + 1 < cols.length ? cols[columnIndex + 1]! : null;

  if (edge === "start") {
    const minBound = prev ? prev.endRatio : 0;
    const maxBound = target.endRatio - MIN_PDF_COLUMN_WIDTH_RATIO;
    target.startRatio = roundRatio(Math.max(minBound, Math.min(maxBound, nextRatio)));
  } else {
    const minBound = target.startRatio + MIN_PDF_COLUMN_WIDTH_RATIO;
    const maxBound = next ? next.startRatio : 1;
    target.endRatio = roundRatio(Math.max(minBound, Math.min(maxBound, nextRatio)));
  }

  return { version: 1, columns: cols };
}

/** Adds a new column in the widest available gap (or splits the widest column) up to MAX_PDF_COLUMNS. */
export function addPdfColumn(layout: PdfColumnLayout): PdfColumnLayout {
  if (layout.columns.length >= MAX_PDF_COLUMNS) return layout;
  const cols = layout.columns.map((c) => ({ ...c }));
  const nextIdNum =
    cols.reduce((max, c) => {
      const m = /^col_(\d+)$/.exec(c.id);
      return m ? Math.max(max, Number(m[1])) : max;
    }, cols.length) + 1;

  // Search for the widest free gap (including leading/trailing margins).
  let bestGapStart = 0;
  let bestGapWidth = 0;
  let insertAt = cols.length;

  const checkGap = (start: number, end: number, index: number) => {
    const width = end - start;
    if (width > bestGapWidth) {
      bestGapWidth = width;
      bestGapStart = start;
      insertAt = index;
    }
  };

  if (cols.length > 0) {
    checkGap(0, cols[0]!.startRatio, 0);
    for (let i = 0; i < cols.length - 1; i++) {
      checkGap(cols[i]!.endRatio, cols[i + 1]!.startRatio, i + 1);
    }
    checkGap(cols[cols.length - 1]!.endRatio, 1, cols.length);
  }

  if (bestGapWidth >= MIN_PDF_COLUMN_WIDTH_RATIO + 0.01) {
    const pad = Math.min(0.005, (bestGapWidth - MIN_PDF_COLUMN_WIDTH_RATIO) / 2);
    const newCol: PdfColumnRange = {
      id: `col_${nextIdNum}`,
      label: `Coluna ${cols.length + 1}`,
      startRatio: roundRatio(bestGapStart + pad),
      endRatio: roundRatio(bestGapStart + bestGapWidth - pad),
    };
    cols.splice(insertAt, 0, newCol);
    return normalizePdfColumnLayout({ version: 1, columns: cols });
  }

  // Fallback: split the widest existing column into two halves.
  let widestIdx = 0;
  let widestW = -1;
  cols.forEach((c, idx) => {
    const w = c.endRatio - c.startRatio;
    if (w > widestW) {
      widestW = w;
      widestIdx = idx;
    }
  });
  const widest = cols[widestIdx]!;
  if (widestW < MIN_PDF_COLUMN_WIDTH_RATIO * 2 + 0.004) return layout;

  const mid = (widest.startRatio + widest.endRatio) / 2;
  const halfGap = Math.min(0.004, (widestW - MIN_PDF_COLUMN_WIDTH_RATIO * 2) / 2);
  const rightCol: PdfColumnRange = {
    id: `col_${nextIdNum}`,
    label: `Coluna ${cols.length + 1}`,
    startRatio: roundRatio(mid + halfGap),
    endRatio: widest.endRatio,
  };
  widest.endRatio = roundRatio(mid - halfGap);
  cols.splice(widestIdx + 1, 0, rightCol);
  return normalizePdfColumnLayout({ version: 1, columns: cols });
}

/** Removes a column if more than MIN_PDF_COLUMNS remain. */
export function removePdfColumn(layout: PdfColumnLayout, columnIndex: number): PdfColumnLayout {
  if (layout.columns.length <= MIN_PDF_COLUMNS) return layout;
  if (columnIndex < 0 || columnIndex >= layout.columns.length) return layout;
  return {
    version: 1,
    columns: layout.columns.filter((_, idx) => idx !== columnIndex),
  };
}

/** Renames a column label in the layout. */
export function renamePdfColumn(
  layout: PdfColumnLayout,
  columnIndex: number,
  label: string,
): PdfColumnLayout {
  if (columnIndex < 0 || columnIndex >= layout.columns.length) return layout;
  const clean = label.slice(0, 40);
  return {
    version: 1,
    columns: layout.columns.map((c, idx) => (idx === columnIndex ? { ...c, label: clean } : c)),
  };
}

interface Band {
  start: number;
  end: number;
}

/**
 * Automatically detects column start/end ratios from positioned lines using
 * horizontal interval projection + atomic monetary span protection.
 * Handles both left-aligned text columns and right-aligned numeric columns (e.g. 99Pay Valor).
 */
export function detectPdfColumnLayout(lines: readonly PdfPositionedLine[]): PdfColumnLayout {
  if (lines.length === 0) {
    return normalizePdfColumnLayout({ version: 1, columns: [] });
  }

  // Prefer multi-token table rows so single-token banner titles don't bridge column gutters.
  const multi3 = lines.filter((l) => l.tokens.length >= 3);
  const multi2 = lines.filter((l) => l.tokens.length >= 2);
  const tableLines = multi3.length >= 2 ? multi3 : multi2.length >= 2 ? multi2 : lines;

  // Build horizontal occupancy histogram across [0, 1].
  const counts = new Array<number>(PROJECTION_BINS).fill(0);
  for (const line of tableLines) {
    const lineBins = new Uint8Array(PROJECTION_BINS);
    for (const token of line.tokens) {
      const b0 = Math.max(0, Math.min(PROJECTION_BINS - 1, Math.floor(token.x0 * PROJECTION_BINS)));
      const b1 = Math.max(
        b0,
        Math.min(PROJECTION_BINS - 1, Math.ceil(token.x1 * PROJECTION_BINS) - 1),
      );
      for (let b = b0; b <= b1; b++) lineBins[b] = 1;
    }
    for (let b = 0; b < PROJECTION_BINS; b++) {
      if (lineBins[b]) counts[b] = (counts[b] ?? 0) + 1;
    }
  }

  const coreThreshold =
    tableLines.length >= 12 ? Math.max(2, Math.ceil(tableLines.length * 0.05)) : 1;

  // Extract contiguous occupied bands.
  let bands: Band[] = [];
  let inBand = false;
  let bandStartBin = 0;
  for (let b = 0; b < PROJECTION_BINS; b++) {
    const occ = (counts[b] ?? 0) >= coreThreshold;
    if (occ && !inBand) {
      inBand = true;
      bandStartBin = b;
    } else if (!occ && inBand) {
      inBand = false;
      bands.push({
        start: bandStartBin / PROJECTION_BINS,
        end: b / PROJECTION_BINS,
      });
    }
  }
  if (inBand) {
    bands.push({ start: bandStartBin / PROJECTION_BINS, end: 1 });
  }

  if (bands.length === 0) {
    // Fallback with threshold = 1
    for (let b = 0; b < PROJECTION_BINS; b++) {
      const occ = (counts[b] ?? 0) >= 1;
      if (occ && !inBand) {
        inBand = true;
        bandStartBin = b;
      } else if (!occ && inBand) {
        inBand = false;
        bands.push({ start: bandStartBin / PROJECTION_BINS, end: b / PROJECTION_BINS });
      }
    }
    if (inBand) bands.push({ start: bandStartBin / PROJECTION_BINS, end: 1 });
  }

  // Merge bands separated by tiny intra-word gaps.
  const mergeCloseBands = (input: Band[]): Band[] => {
    if (input.length <= 1) return input;
    const out: Band[] = [{ ...input[0]! }];
    for (let i = 1; i < input.length; i++) {
      const prev = out[out.length - 1]!;
      const cur = input[i]!;
      if (cur.start - prev.end < MERGE_GAP_RATIO) {
        prev.end = Math.max(prev.end, cur.end);
      } else {
        out.push({ ...cur });
      }
    }
    return out;
  };
  bands = mergeCloseBands(bands);

  // Protect atomic monetary tokens and wide single tokens:
  // If any atomic monetary token (or >= 15% of table lines' single tokens) bridges two adjacent bands, merge them.
  let mergedAny = true;
  while (mergedAny && bands.length > 1) {
    mergedAny = false;
    for (let i = 0; i < bands.length - 1; i++) {
      const left = bands[i]!;
      const right = bands[i + 1]!;
      let monetaryBridge = false;
      let tokenBridgeCount = 0;

      for (const line of tableLines) {
        for (const t of line.tokens) {
          const hitsLeft = Math.min(t.x1, left.end) - Math.max(t.x0, left.start) > 0.002;
          const hitsRight = Math.min(t.x1, right.end) - Math.max(t.x0, right.start) > 0.002;
          if (hitsLeft && hitsRight) {
            tokenBridgeCount++;
            if (t.isMonetary) {
              monetaryBridge = true;
              break;
            }
          }
        }
        if (monetaryBridge) break;
      }

      if (monetaryBridge || tokenBridgeCount >= Math.max(2, Math.ceil(tableLines.length * 0.15))) {
        bands.splice(i, 2, { start: left.start, end: right.end });
        mergedAny = true;
        break;
      }
    }
  }

  // Cap at MAX_PDF_COLUMNS by merging closest pairs.
  while (bands.length > MAX_PDF_COLUMNS) {
    let minIdx = 0;
    let minGap = Infinity;
    for (let i = 0; i < bands.length - 1; i++) {
      const gap = bands[i + 1]!.start - bands[i]!.end;
      if (gap < minGap) {
        minGap = gap;
        minIdx = i;
      }
    }
    bands.splice(minIdx, 2, {
      start: bands[minIdx]!.start,
      end: bands[minIdx + 1]!.end,
    });
  }

  if (bands.length < MIN_PDF_COLUMNS) {
    return normalizePdfColumnLayout({ version: 1, columns: [] });
  }

  // Pass 2: Expand each band envelope to cover all assigned tokens (including rare very wide monetary values)
  // without crossing neighboring gutter midpoints, and add comfortable left headroom for monetary columns.
  const envelopes = bands.map((b) => ({
    start: b.start,
    end: b.end,
    monetaryHits: 0,
    totalHits: 0,
  }));

  for (const line of tableLines) {
    for (const token of line.tokens) {
      let bestIdx = -1;
      let bestScore = -Infinity;
      for (let idx = 0; idx < bands.length; idx++) {
        const b = bands[idx]!;
        const overlap = Math.max(0, Math.min(token.x1, b.end) - Math.max(token.x0, b.start));
        const dist = Math.abs(token.xCenter - (b.start + b.end) / 2);
        const rightHit =
          token.isMonetary && token.x1 >= b.start - 0.006 && token.x1 <= b.end + 0.012;
        const score = overlap * 10 + (rightHit ? 2 : 0) - dist;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      }
      if (bestIdx >= 0) {
        const env = envelopes[bestIdx]!;
        const prevBand = bestIdx > 0 ? bands[bestIdx - 1]! : null;
        const nextBand = bestIdx + 1 < bands.length ? bands[bestIdx + 1]! : null;
        const leftLimit = prevBand ? (prevBand.end + bands[bestIdx]!.start) / 2 : 0;
        const rightLimit = nextBand ? (bands[bestIdx]!.end + nextBand.start) / 2 : 1;

        env.start = Math.min(env.start, Math.max(leftLimit, token.x0));
        env.end = Math.max(env.end, Math.min(rightLimit, token.x1));
        env.totalHits++;
        if (token.isMonetary) env.monetaryHits++;
      }
    }
  }

  // Apply safe breathing padding (and extra left headroom for right-aligned monetary columns).
  const finalRanges: PdfColumnRange[] = envelopes.map((env, idx) => {
    const prevEnv = idx > 0 ? envelopes[idx - 1]! : null;
    const nextEnv = idx + 1 < envelopes.length ? envelopes[idx + 1]! : null;

    const leftGutter = prevEnv ? Math.max(0, env.start - prevEnv.end) : env.start;
    const rightGutter = nextEnv ? Math.max(0, nextEnv.start - env.end) : 1 - env.end;

    const isMonetaryCol = env.totalHits > 0 && env.monetaryHits / env.totalHits >= 0.4;
    const leftPad = isMonetaryCol
      ? Math.min(Math.max(0.008, leftGutter * 0.4), Math.max(0, leftGutter - 0.008))
      : Math.min(0.006, leftGutter * 0.35);
    const rightPad = Math.min(0.006, rightGutter * 0.35);

    const startRatio = roundRatio(Math.max(0, env.start - leftPad));
    const endRatio = roundRatio(Math.min(1, env.end + rightPad));

    return {
      id: `col_${idx + 1}`,
      label: `Coluna ${idx + 1}`,
      startRatio,
      endRatio: Math.max(roundRatio(startRatio + MIN_PDF_COLUMN_WIDTH_RATIO), endRatio),
    };
  });

  const normalized = normalizePdfColumnLayout({ version: 1, columns: finalRanges });

  // Infer human-friendly initial column labels from the header-like line (if present).
  const previewRows = applyPdfColumnLayout(lines.slice(0, 15), normalized).rows;
  const headerCandidate = previewRows.find((row) => {
    const nonEmpty = row.filter((c) => c.trim().length > 0);
    if (nonEmpty.length < Math.min(2, normalized.columns.length)) return false;
    const joined = nonEmpty.join(" ").toLowerCase();
    return (
      !nonEmpty.some((c) => isAtomicMonetaryText(c)) &&
      /(data|hor[aá]rio|descri|hist[oó]r|tipo|valor|saldo|d[eé]bito|cr[eé]dito|\bid\b|lan[cç]amento)/.test(
        joined,
      )
    );
  });

  if (headerCandidate) {
    normalized.columns = normalized.columns.map((col, idx) => {
      const candidate = (headerCandidate[idx] ?? "").trim();
      if (candidate && candidate.length <= 28 && !/\d{2}\/\d{2}/.test(candidate)) {
        return { ...col, label: candidate };
      }
      return col;
    });
  }

  return normalized;
}

/**
 * Resolves which column index a single positioned token belongs to under independent
 * [startRatio, endRatio] column ranges, or -1 if the token falls outside every range.
 *
 * - Normal text token: highest horizontal overlap (tie-break by center proximity).
 * - Atomic monetary token: never split; assigned whole to the overlapping column,
 *   preferring the column containing its right edge x1 when borders are close
 *   (natural anchor for right-aligned monetary columns like 99Pay Valor).
 */
export function assignTokenToColumnIndex(
  token: PdfPositionedToken,
  columns: readonly PdfColumnRange[],
): number {
  let bestCol = -1;
  let bestScore = 0;

  const tokenWidth = Math.max(0.001, token.x1 - token.x0);

  for (let c = 0; c < columns.length; c++) {
    const col = columns[c]!;
    const overlap = Math.max(
      0,
      Math.min(token.x1, col.endRatio) - Math.max(token.x0, col.startRatio),
    );
    if (overlap <= 0) continue;

    const overlapRatio = overlap / tokenWidth;
    const colCenter = (col.startRatio + col.endRatio) / 2;
    const centerPenalty = Math.abs(token.xCenter - colCenter) * 0.05;

    let score = overlapRatio - centerPenalty;
    if (token.isMonetary) {
      const containsRightEdge = token.x1 >= col.startRatio && token.x1 <= col.endRatio + 0.004;
      const containsCenter = token.xCenter >= col.startRatio && token.xCenter <= col.endRatio;
      if (containsRightEdge) score += 0.35;
      if (containsCenter) score += 0.25;
    }

    if (score > bestScore) {
      bestScore = score;
      bestCol = c;
    }
  }

  return bestCol;
}

/**
 * Slices positioned PDF lines into a tabular string[][] grid using the given independent
 * column boundaries. Tokens falling completely outside all ranges are intentionally ignored.
 */
export function applyPdfColumnLayout(
  lines: readonly PdfPositionedLine[],
  layout: PdfColumnLayout,
  repeatedLinesDropped = 0,
): PdfGrid {
  const columns = layout.columns;
  if (columns.length === 0 || lines.length === 0) {
    return { rows: [], repeatedLinesDropped };
  }

  const rows: string[][] = [];
  for (const line of lines) {
    const row = columns.map(() => "");
    for (const token of line.tokens) {
      const colIdx = assignTokenToColumnIndex(token, columns);
      if (colIdx < 0) continue;
      row[colIdx] = row[colIdx] ? `${row[colIdx]} ${token.text}` : token.text;
    }
    if (row.some((cell) => cell !== "")) {
      rows.push(row);
    }
  }

  return { rows, repeatedLinesDropped };
}

/**
 * Serializes a PdfColumnLayout to a compact JSON string suitable for Firestore control data.
 */
export function serializePdfColumnLayout(layout: PdfColumnLayout): string {
  const clean = normalizePdfColumnLayout(layout);
  return JSON.stringify(
    clean.columns.map((c) => ({
      id: c.id,
      label: c.label,
      s: roundRatio(c.startRatio),
      e: roundRatio(c.endRatio),
    })),
  );
}

/**
 * Deserializes and validates a compact JSON string into a PdfColumnLayout, or null if invalid.
 */
export function deserializePdfColumnLayout(raw: string | undefined | null): PdfColumnLayout | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length < MIN_PDF_COLUMNS) return null;
    const cols: PdfColumnRange[] = [];
    for (let i = 0; i < Math.min(parsed.length, MAX_PDF_COLUMNS); i++) {
      const entry = parsed[i] as Record<string, unknown> | null;
      if (!entry || typeof entry !== "object") return null;
      const start = Number(entry["s"] ?? entry["startRatio"]);
      const end = Number(entry["e"] ?? entry["endRatio"]);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
      if (start < 0 || end > 1 || end <= start) return null;
      const id =
        typeof entry["id"] === "string" && entry["id"].trim()
          ? entry["id"].trim().slice(0, 32)
          : `col_${i + 1}`;
      const label =
        typeof entry["label"] === "string" && entry["label"].trim()
          ? entry["label"].trim().slice(0, 40)
          : `Coluna ${i + 1}`;
      cols.push({
        id,
        label,
        startRatio: roundRatio(start),
        endRatio: roundRatio(end),
      });
    }
    if (cols.length < MIN_PDF_COLUMNS) return null;
    return normalizePdfColumnLayout({ version: 1, columns: cols });
  } catch {
    return null;
  }
}

/**
 * Rebuilds a table from positioned text: lines by vertical position, columns by
 * interval projection (supports both left-aligned text and right-aligned numbers).
 * Works on text PDFs; a scanned PDF has no text items and yields no rows.
 */
export function pdfItemsToGrid(items: readonly PdfTextItem[]): PdfGrid {
  const { lines, repeatedLinesDropped } = buildPdfPositionedLines(items);
  if (lines.length === 0) return { rows: [], repeatedLinesDropped };
  const layout = detectPdfColumnLayout(lines);
  return applyPdfColumnLayout(lines, layout, repeatedLinesDropped);
}
