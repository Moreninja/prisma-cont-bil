import { normalizeText } from "./format";

export type StatementFormat = "pdf" | "csv" | "xls" | "xlsx" | "ofx";
export type StatementParserName =
  "inter_csv" | "inter_pdf" | "mercadopago_xlsx" | "mercadopago_pdf" | "ofx" | "manual_table";

export interface ParsedStatementRow {
  tempId: string;
  txnDate: string; // YYYY-MM-DD
  sequence: number;
  originalDescription: string;
  originalHistory: string | null;
  complement: string | null;
  externalId: string | null;
  amount: number; // signed decimal (positive = in, negative = out)
  direction: "in" | "out";
  bankBalance: number | null;
  sourceRef: string | null;
  dedupeHash: string;
  isDuplicate: boolean;
  duplicateReason: string | null;
  hasBalanceWarning: boolean;
  selected: boolean;
}

export interface StatementBalanceValidation {
  openingBalance: number | null;
  closingBalance: number | null;
  computedClosingBalance: number | null;
  balanceDiff: number | null;
  totalIn: number;
  totalOut: number;
  netChange: number;
  isBalanced: boolean | null; // true = exact match (<= 0.01), false = mismatch, null = insufficient data
  rowDiscontinuities: number;
  source: "file_summary" | "running_balance" | "none";
}

export type StatementAmountMode = "signed" | "split" | "type_col";

export interface ColumnMapping {
  headerRowIndex: number; // -1 if no header row (data starts at row 0)
  dateCol: number;
  descriptionCol: number;
  historyCol: number; // -1 if unused
  externalIdCol: number; // -1 if unused
  amountCol: number; // -1 if using separate debit/credit columns
  debitCol: number; // -1 if unused
  creditCol: number; // -1 if unused
  balanceCol: number; // -1 if unused
  amountMode?: StatementAmountMode;
  typeCol?: number; // -1 if unused (D/C, Débito/Crédito, Entrada/Saída)
  invertSign?: boolean; // negates parsed single-column signed amount
}

export interface ParsedStatementErrorRow {
  rowNumber: number; // 1-based row index in source file
  rawText: string;
  rawDate: string;
  rawDescription: string;
  rawAmount: string;
  reason: string;
}

export interface ParsedStatementResult {
  parserName: StatementParserName;
  parserLabel: string;
  format: StatementFormat;
  detectedInstitution: string | null;
  detectedAccount: string | null;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  rows: ParsedStatementRow[];
  errorRows: ParsedStatementErrorRow[];
  balanceValidation: StatementBalanceValidation;
  notes: string[];
  warnings: string[];
  mapping: ColumnMapping | null;
  needsManualMapping: boolean;
  usedSavedMapping: boolean;
  effectiveGrid: string[][] | null;
}

export interface ExistingTransactionKey {
  dedupe_hash: string;
  external_id: string | null;
}

const PT_MONTHS: Record<string, string> = {
  janeiro: "01",
  jan: "01",
  fevereiro: "02",
  fev: "02",
  marco: "03",
  mar: "03",
  abril: "04",
  abr: "04",
  maio: "05",
  mai: "05",
  junho: "06",
  jun: "06",
  julho: "07",
  jul: "07",
  agosto: "08",
  ago: "08",
  setembro: "09",
  set: "09",
  outubro: "10",
  out: "10",
  novembro: "11",
  nov: "11",
  dezembro: "12",
  dez: "12",
};

function toCents(n: number): number {
  return Math.round(n * 100);
}

function fromCents(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

/** Deterministic 32-char hex hash (synchronous, safe for Firestore dedupeHash regex ^[a-zA-Z0-9_\-]+$). */
export function stableHexHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  let h3 = 0x9e3779b9 ^ input.length;
  let h4 = 0x85ebca6b ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h3 = Math.imul(h3 ^ ch, 2246822519);
    h4 = Math.imul(h4 ^ ch, 3266489917);
  }
  const mix = (x: number) => {
    let v = Math.imul(x ^ (x >>> 16), 2246822507);
    v = Math.imul(v ^ (v >>> 13), 3266489909);
    return ((v ^ (v >>> 16)) >>> 0).toString(16).padStart(8, "0");
  };
  return `${mix(h1 ^ h2)}${mix(h2 ^ h3)}${mix(h3 ^ h4)}${mix(h4 ^ h1)}`;
}

export async function computeFileSha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      // Fallback below if WebCrypto subtle is unavailable
    }
  }
  const bytes = new Uint8Array(buffer);
  let sample = `${bytes.length}:`;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    sample += String.fromCharCode(bytes[i] ?? 0);
  }
  return `${stableHexHash(sample)}${stableHexHash(`${sample}_2`)}`;
}

/** Parses Brazilian, ISO, OFX, or text month dates into YYYY-MM-DD, or null. */
export function parseStatementDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  // ISO YYYY-MM-DD or YYYY/MM/DD (optionally with timestamp)
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (isValidYmd(y, m, d)) return formatYmd(y, m, d);
  }

  // Brazilian DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (optionally with time, comma, dash, or "às")
  const br =
    /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:(?:\s*[-,]\s*|\s+(?:[aà]s\s+)?)?\d{1,2}:\d{2}(?::\d{2})?)?$/i.exec(
      s,
    );
  if (br) {
    const d = Number(br[1]);
    const m = Number(br[2]);
    const yRaw = Number(br[3]);
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    if (isValidYmd(y, m, d)) return formatYmd(y, m, d);
  }

  // OFX YYYYMMDD...
  const ofx = /^(\d{4})(\d{2})(\d{2})/.exec(s);
  if (ofx) {
    const y = Number(ofx[1]);
    const m = Number(ofx[2]);
    const d = Number(ofx[3]);
    if (isValidYmd(y, m, d)) return formatYmd(y, m, d);
  }

  // Portuguese text date: "5 de janeiro de 2026" or "05 de jan de 2026" or "05 jan 2026" or "05/jan/2026"
  const norm = normalizeText(s);
  const pt = /(\d{1,2})(?:\s+de\s+|[\s/.-]+)([a-z]{3,10})(?:\s+de\s+|[\s/.-]+)(\d{2,4})/.exec(norm);
  if (pt) {
    const d = Number(pt[1]);
    const mStr = PT_MONTHS[pt[2] ?? ""];
    const yRaw = Number(pt[3]);
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    if (mStr && isValidYmd(y, Number(mStr), d)) return formatYmd(y, Number(mStr), d);
  }

  return null;
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function formatYmd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Parses money values in BR ("-R$ 1.250,35", "1250,35", "(45,90)", "45,90 D")
 * or US/ISO ("-1250.35", "1,250.35") into a clean 2-decimal number, or null.
 */
export function parseStatementAmount(raw: string): number | null {
  let s = raw.trim();
  if (!s) return null;

  let negative = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  if (/\bD$/i.test(s) || /-$/.test(s)) {
    negative = true;
    s = s.replace(/(\s*D|-)$/i, "").trim();
  }
  if (/\bC$/i.test(s)) {
    s = s.replace(/\s*C$/i, "").trim();
  }

  // Remove currency symbols and spaces (preserve sign)
  s = s.replace(/R\$|US\$|€|BRL|USD|EUR|\s+/gi, "");
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  // Sometimes sign comes after R$, e.g. "R$-45,90" -> after removing R$ it's "-45,90"
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }

  if (!s || !/^\d[\d.,]*$/.test(s)) return null;

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");

  let normalized = s;
  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      // BR format: 1.234,56
      normalized = s.replace(/\./g, "").replace(",", ".");
    } else {
      // US format: 1,234.56
      normalized = s.replace(/,/g, "");
    }
  } else if (lastComma !== -1) {
    const fracLen = s.length - lastComma - 1;
    if (fracLen === 1 || fracLen === 2) {
      normalized = s.replace(",", ".");
    } else if (fracLen === 3 && /^\d{1,3}(,\d{3})+$/.test(s)) {
      normalized = s.replace(/,/g, "");
    } else {
      normalized = s.replace(",", ".");
    }
  } else if (lastDot !== -1) {
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
      // Thousands dot only: 1.000
      normalized = s.replace(/\./g, "");
    }
  }

  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  const signed = negative ? -Math.abs(num) : num;
  return Number(signed.toFixed(2));
}

interface RawParsedTxn {
  txnDate: string;
  originalDescription: string;
  originalHistory: string | null;
  complement: string | null;
  externalId: string | null;
  amount: number;
  bankBalance: number | null;
  sourceRef: string | null;
}

// ---- OFX Parser ----

export function parseOfxStatement(text: string): {
  institution: string | null;
  account: string | null;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  closingBalance: number | null;
  rows: RawParsedTxn[];
  notes: string[];
} {
  const tagValue = (block: string, tag: string): string | null => {
    const re = new RegExp(`<${tag}>([^<\\r\\n]+)`, "i");
    const m = re.exec(block);
    return m?.[1]?.trim() || null;
  };

  const org = tagValue(text, "ORG");
  const bankId = tagValue(text, "BANKID");
  const acctId = tagValue(text, "ACCTID");
  const currency = (tagValue(text, "CURDEF") || "BRL").toUpperCase().slice(0, 3);
  const dtStartRaw = tagValue(text, "DTSTART");
  const dtEndRaw = tagValue(text, "DTEND");

  const ledgerBlock = /<LEDGERBAL>([\s\S]*?)(?:<\/LEDGERBAL>|<AVAILBAL>|<\/STMTRS>|$)/i.exec(
    text,
  )?.[1];
  const balAmtRaw = ledgerBlock ? tagValue(ledgerBlock, "BALAMT") : tagValue(text, "BALAMT");
  const closingBalance = balAmtRaw ? parseStatementAmount(balAmtRaw) : null;

  const rows: RawParsedTxn[] = [];
  const trnRegex = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|<\/BANKTRANLIST>)/gi;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = trnRegex.exec(text)) !== null) {
    index++;
    const block = match[1] ?? "";
    const dtPosted = tagValue(block, "DTPOSTED");
    const trnAmt = tagValue(block, "TRNAMT");
    const fitId = tagValue(block, "FITID");
    const memo = tagValue(block, "MEMO");
    const name = tagValue(block, "NAME");
    const trnType = tagValue(block, "TRNTYPE");
    const checkNum = tagValue(block, "CHECKNUM");

    const txnDate = dtPosted ? parseStatementDate(dtPosted) : null;
    const amount = trnAmt ? parseStatementAmount(trnAmt) : null;
    if (!txnDate || amount === null) continue;

    const description = [name, memo].filter(Boolean).join(" — ") || trnType || "Movimento OFX";
    rows.push({
      txnDate,
      originalDescription: description.slice(0, 300),
      originalHistory: trnType ? trnType.slice(0, 200) : null,
      complement: checkNum ? `Doc: ${checkNum}`.slice(0, 300) : null,
      externalId: fitId ? fitId.slice(0, 120) : null,
      amount,
      bankBalance: null,
      sourceRef: `OFX #${index}`,
    });
  }

  const institution = org || (bankId ? `Banco ${bankId}` : null);
  const notes = [`Arquivo OFX lido (${rows.length} lançamento(s) encontrado(s)).`];
  if (acctId) notes.push(`Conta detectada no OFX: ${acctId}.`);

  return {
    institution,
    account: acctId,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : "BRL",
    periodStart: dtStartRaw ? parseStatementDate(dtStartRaw) : null,
    periodEnd: dtEndRaw ? parseStatementDate(dtEndRaw) : null,
    closingBalance,
    rows,
    notes,
  };
}

// ---- Banco Inter CSV Parser ----

function isInterCsvGrid(grid: readonly string[][]): boolean {
  const topText = grid
    .slice(0, 12)
    .map((r) => normalizeText(r.join(" ")))
    .join("\n");
  const hasInterHeader =
    topText.includes("data lancamento") &&
    topText.includes("valor") &&
    (topText.includes("historico") || topText.includes("descricao")) &&
    topText.includes("saldo");
  const mentionsInter =
    topText.includes("extrato conta corrente") || topText.includes("banco inter");
  return hasInterHeader && (mentionsInter || topText.includes("data lancamento"));
}

function parseInterCsv(grid: readonly string[][]): {
  institution: string;
  account: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  mapping: ColumnMapping;
  rows: RawParsedTxn[];
  notes: string[];
} {
  let account: string | null = null;
  let closingBalance: number | null = null;
  let openingBalance: number | null = null;
  let headerRowIndex = -1;

  for (let i = 0; i < Math.min(grid.length, 20); i++) {
    const row = grid[i] ?? [];
    const normCells = row.map((c) => normalizeText(c));
    const joined = normCells.join(" ");

    if (joined.includes("data lancamento") && joined.includes("valor")) {
      headerRowIndex = i;
      break;
    }

    if (normCells[0]?.startsWith("conta") && row[1]) {
      account = row[1].trim();
    }
    if (normCells[0]?.includes("saldo anterior") || normCells[0]?.includes("saldo inicial")) {
      const val = row
        .slice(1)
        .map(parseStatementAmount)
        .find((v) => v !== null);
      if (val !== undefined && val !== null) openingBalance = val;
    } else if (normCells[0]?.startsWith("saldo")) {
      const val = row
        .slice(1)
        .map(parseStatementAmount)
        .find((v) => v !== null);
      if (val !== undefined && val !== null) closingBalance = val;
    }
  }

  if (headerRowIndex === -1) {
    headerRowIndex = 0;
  }

  const header = (grid[headerRowIndex] ?? []).map((c) => normalizeText(c));
  const findCol = (preds: string[]) =>
    header.findIndex((h) => preds.some((p) => h === p || h.includes(p)));

  const dateCol = Math.max(0, findCol(["data lancamento", "data"]));
  const historyCol = findCol(["historico", "tipo"]);
  const descriptionCol = findCol(["descricao", "detalhe", "estabelecimento"]);
  const amountCol = findCol(["valor"]);
  const balanceCol = findCol(["saldo"]);

  const mapping: ColumnMapping = {
    headerRowIndex,
    dateCol,
    descriptionCol: descriptionCol >= 0 ? descriptionCol : historyCol >= 0 ? historyCol : 1,
    historyCol:
      descriptionCol >= 0 && historyCol >= 0 && historyCol !== descriptionCol ? historyCol : -1,
    externalIdCol: -1,
    amountCol: amountCol >= 0 ? amountCol : Math.max(2, header.length - 2),
    debitCol: -1,
    creditCol: -1,
    balanceCol,
  };

  const rows = extractRowsWithMapping(grid, mapping, "Inter CSV");
  const notes = ["Formato detectado: Banco Inter (CSV)."];
  if (account) notes.push(`Conta detectada: ${account}.`);

  return {
    institution: "Banco Inter",
    account,
    openingBalance,
    closingBalance,
    mapping,
    rows,
    notes,
  };
}

// ---- Mercado Pago XLSX / Table Parser ----

function isMercadoPagoGrid(grid: readonly string[][]): boolean {
  const topText = grid
    .slice(0, 15)
    .map((r) => normalizeText(r.join(" ")))
    .join("\n");
  return (
    topText.includes("release date") ||
    topText.includes("transaction net amount") ||
    topText.includes("partial balance") ||
    topText.includes("mercado pago") ||
    (topText.includes("id da operacao") &&
      (topText.includes("saldo parcial") || topText.includes("saldo inicial")))
  );
}

function parseMercadoPagoTable(grid: readonly string[][]): {
  institution: string;
  openingBalance: number | null;
  closingBalance: number | null;
  mapping: ColumnMapping;
  rows: RawParsedTxn[];
  notes: string[];
} {
  let openingBalance: number | null = null;
  let closingBalance: number | null = null;
  let headerRowIndex = -1;

  for (let i = 0; i < Math.min(grid.length, 25); i++) {
    const row = grid[i] ?? [];
    const normCells = row.map((c) => normalizeText(c));
    const joined = normCells.join(" ");

    // Summary row with column labels on row i and numbers on row i+1 (classic Mercado Pago XLSX)
    if (
      (joined.includes("initial balance") || joined.includes("saldo inicial")) &&
      (joined.includes("final balance") || joined.includes("saldo final"))
    ) {
      const nextRow = grid[i + 1] ?? [];
      normCells.forEach((cell, idx) => {
        const val = parseStatementAmount(nextRow[idx] ?? "");
        if (val === null) return;
        if (cell.includes("initial balance") || cell.includes("saldo inicial"))
          openingBalance = val;
        if (cell.includes("final balance") || cell.includes("saldo final")) closingBalance = val;
      });
    } else if (normCells[0]?.includes("saldo inicial")) {
      const val = row
        .slice(1)
        .map(parseStatementAmount)
        .find((v) => v !== null);
      if (val !== undefined && val !== null) openingBalance = val;
    } else if (normCells[0]?.includes("saldo final")) {
      const val = row
        .slice(1)
        .map(parseStatementAmount)
        .find((v) => v !== null);
      if (val !== undefined && val !== null) closingBalance = val;
    }

    if (
      joined.includes("release date") ||
      (joined.includes("data") &&
        (joined.includes("id da operacao") ||
          joined.includes("reference id") ||
          joined.includes("descricao") ||
          joined.includes("transaction type")) &&
        (joined.includes("valor") || joined.includes("amount")))
    ) {
      headerRowIndex = i;
      break;
    }
  }

  if (headerRowIndex === -1) headerRowIndex = 0;
  const header = (grid[headerRowIndex] ?? []).map((c) => normalizeText(c));
  const findCol = (preds: string[]) =>
    header.findIndex((h) => preds.some((p) => h === p || h.includes(p)));

  const mapping: ColumnMapping = {
    headerRowIndex,
    dateCol: Math.max(0, findCol(["release date", "data"])),
    descriptionCol: Math.max(1, findCol(["transaction type", "descricao", "detalhe", "tipo"])),
    historyCol: -1,
    externalIdCol: findCol(["reference id", "id da operacao", "id operacao", "referencia"]),
    amountCol: Math.max(2, findCol(["transaction net amount", "valor", "net amount", "amount"])),
    debitCol: -1,
    creditCol: -1,
    balanceCol: findCol(["partial balance", "saldo"]),
  };

  const rows = extractRowsWithMapping(grid, mapping, "Mercado Pago");
  return {
    institution: "Mercado Pago",
    openingBalance,
    closingBalance,
    mapping,
    rows,
    notes: ["Formato detectado: Mercado Pago (Planilha)."],
  };
}

// ---- PDF Parsers (Banco Inter PDF & Mercado Pago PDF) ----

const MONEY_TOKEN_RE =
  /(?:[+-]\s*)?(?:R\$\s*)?[+-]?\d{1,3}(?:\.\d{3})*,\d{2}|(?:[+-]\s*)?R\$\s*[+-]?\d+(?:,\d{2})?/g;

function extractMoneyTokens(line: string): { raw: string; value: number; index: number }[] {
  const out: { raw: string; value: number; index: number }[] = [];
  MONEY_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MONEY_TOKEN_RE.exec(line)) !== null) {
    const val = parseStatementAmount(m[0]);
    if (val !== null) {
      out.push({ raw: m[0], value: val, index: m.index });
    }
  }
  return out;
}

export function parseMercadoPagoPdfLines(lines: readonly string[]): {
  institution: string;
  openingBalance: number | null;
  closingBalance: number | null;
  rows: RawParsedTxn[];
  notes: string[];
} {
  let openingBalance: number | null = null;
  let closingBalance: number | null = null;
  const rows: RawParsedTxn[] = [];

  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const line = lines[i] ?? "";
    const norm = normalizeText(line);
    const tokens = extractMoneyTokens(line);
    if (norm.includes("saldo inicial")) {
      if (tokens[0]) openingBalance = tokens[0].value;
      else {
        const nextTokens = extractMoneyTokens(lines[i + 1] ?? "");
        if (nextTokens[0]) openingBalance = nextTokens[0].value;
      }
    }
    if (norm.includes("saldo final")) {
      if (tokens.length > 0) closingBalance = tokens[tokens.length - 1]!.value;
      else {
        const nextTokens = extractMoneyTokens(lines[i + 1] ?? "");
        if (nextTokens.length > 0) closingBalance = nextTokens[nextTokens.length - 1]!.value;
      }
    }
  }

  const dateStartRe = /^(\d{2}[-/]\d{2}[-/]\d{4})\s+(.+)$/;
  let current: RawParsedTxn | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;

    const norm = normalizeText(line);
    if (
      norm.startsWith("data descricao") ||
      norm.startsWith("detalhe dos movimentos") ||
      norm.startsWith("pagina ") ||
      norm.includes("mercado pago instituicao de pagamento") ||
      norm.includes("extrato de conta") ||
      norm.includes("saldo inicial") ||
      norm.includes("saldo final")
    ) {
      continue;
    }

    const dm = dateStartRe.exec(line);
    if (dm) {
      const txnDate = parseStatementDate(dm[1] ?? "");
      const rest = (dm[2] ?? "").trim();
      const moneys = extractMoneyTokens(rest);

      if (txnDate && moneys.length >= 1) {
        if (current) rows.push(current);

        const hasBalance = moneys.length >= 2;
        const amountToken = hasBalance ? moneys[moneys.length - 2]! : moneys[moneys.length - 1]!;
        const balanceToken = hasBalance ? moneys[moneys.length - 1]! : null;

        let descPart = rest.slice(0, amountToken.index).trim();
        let externalId: string | null = null;
        const idMatch = /\b(\d{8,18})\b/.exec(descPart);
        if (idMatch) {
          externalId = idMatch[1] ?? null;
          descPart = descPart.replace(idMatch[0], " ").replace(/\s+/g, " ").trim();
        }

        current = {
          txnDate,
          originalDescription: (descPart || "Movimento Mercado Pago").slice(0, 300),
          originalHistory: null,
          complement: null,
          externalId,
          amount: amountToken.value,
          bankBalance: balanceToken ? balanceToken.value : null,
          sourceRef: `PDF L${i + 1}`,
        };
        continue;
      }
    }

    // Continuation line for wrapped description in Mercado Pago PDF
    if (
      current &&
      extractMoneyTokens(line).length === 0 &&
      !/^\d{2}[-/]\d{2}[-/]\d{4}/.test(line)
    ) {
      const cleaned = line.replace(/\s+/g, " ").trim();
      if (cleaned.length >= 2 && cleaned.length <= 140) {
        if (!current.externalId && /^\d{8,18}$/.test(cleaned)) {
          current.externalId = cleaned;
        } else {
          current.originalDescription = `${current.originalDescription} ${cleaned}`.slice(0, 300);
        }
      }
    }
  }

  if (current) rows.push(current);

  return {
    institution: "Mercado Pago",
    openingBalance,
    closingBalance,
    rows,
    notes: [`Formato detectado: Mercado Pago (PDF) · ${rows.length} lançamento(s).`],
  };
}

export function parseInterPdfLines(lines: readonly string[]): {
  institution: string;
  openingBalance: number | null;
  closingBalance: number | null;
  rows: RawParsedTxn[];
  notes: string[];
} {
  let openingBalance: number | null = null;
  let closingBalance: number | null = null;
  let currentDate: string | null = null;
  const rows: RawParsedTxn[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    const norm = normalizeText(line);

    const tokens = extractMoneyTokens(line);

    if (norm.includes("saldo anterior") || norm.includes("saldo inicial")) {
      if (tokens[0]) openingBalance = tokens[0].value;
      continue;
    }
    if (
      norm.includes("saldo disponivel") ||
      norm.includes("saldo final") ||
      norm.includes("saldo atual")
    ) {
      if (tokens.length > 0) closingBalance = tokens[tokens.length - 1]!.value;
      continue;
    }
    if (norm.startsWith("saldo do dia") || norm.startsWith("saldo por transacao")) {
      continue;
    }

    // Check if the line is a date group header (e.g., "05/01/2026" or "5 de Janeiro de 2026" or "05/01/2026 Saldo do dia: R$ 1.234,56")
    const leadingDate =
      /^(\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}\s+de\s+[A-Za-zÀ-ÿ]+\s+de\s+\d{4})(.*)$/i.exec(line);
    if (leadingDate) {
      const parsedHeaderDate = parseStatementDate(leadingDate[1] ?? "");
      if (parsedHeaderDate) {
        const trailing = (leadingDate[2] ?? "").trim();
        const trailingNorm = normalizeText(trailing);
        if (!trailing || trailingNorm.includes("saldo do dia") || trailingNorm.includes("saldo")) {
          currentDate = parsedHeaderDate;
          continue;
        }
        // Inline date + movement on the same line
        currentDate = parsedHeaderDate;
        const rowMoneys = extractMoneyTokens(trailing);
        if (rowMoneys.length >= 1) {
          const hasBal = rowMoneys.length >= 2;
          const amt = hasBal ? rowMoneys[rowMoneys.length - 2]! : rowMoneys[rowMoneys.length - 1]!;
          const bal = hasBal ? rowMoneys[rowMoneys.length - 1]! : null;
          const desc = trailing.slice(0, amt.index).trim();
          if (desc) {
            rows.push({
              txnDate: currentDate,
              originalDescription: desc.slice(0, 300),
              originalHistory: null,
              complement: null,
              externalId: null,
              amount: amt.value,
              bankBalance: bal ? bal.value : null,
              sourceRef: `PDF L${i + 1}`,
            });
          }
          continue;
        }
      }
    }

    // Movement line under the active group date
    if (currentDate && tokens.length >= 1) {
      const hasBal = tokens.length >= 2;
      const amtToken = hasBal ? tokens[tokens.length - 2]! : tokens[tokens.length - 1]!;
      const balToken = hasBal ? tokens[tokens.length - 1]! : null;
      const desc = line.slice(0, amtToken.index).replace(/\s+/g, " ").trim();

      if (
        desc &&
        !norm.startsWith("total") &&
        !norm.startsWith("periodo") &&
        !norm.startsWith("cpf") &&
        !norm.startsWith("cnpj") &&
        !norm.startsWith("agencia")
      ) {
        rows.push({
          txnDate: currentDate,
          originalDescription: desc.slice(0, 300),
          originalHistory: null,
          complement: null,
          externalId: null,
          amount: amtToken.value,
          bankBalance: balToken ? balToken.value : null,
          sourceRef: `PDF L${i + 1}`,
        });
      }
    }
  }

  return {
    institution: "Banco Inter",
    openingBalance,
    closingBalance,
    rows,
    notes: [`Formato detectado: Banco Inter (PDF) · ${rows.length} lançamento(s).`],
  };
}

// ---- Generic / Manual Column Mapping ----

export interface ResolvedColumnMapping {
  headerRowIndex: number;
  dateCol: number;
  descriptionCol: number;
  historyCol: number;
  externalIdCol: number;
  amountCol: number;
  debitCol: number;
  creditCol: number;
  balanceCol: number;
  amountMode: StatementAmountMode;
  typeCol: number;
  invertSign: boolean;
}

export function resolveColumnMapping(mapping: ColumnMapping): ResolvedColumnMapping {
  const typeCol = typeof mapping.typeCol === "number" ? mapping.typeCol : -1;
  const amountMode: StatementAmountMode =
    mapping.amountMode ??
    (mapping.amountCol === -1 ? "split" : typeCol >= 0 ? "type_col" : "signed");
  return {
    headerRowIndex: mapping.headerRowIndex,
    dateCol: mapping.dateCol,
    descriptionCol: mapping.descriptionCol,
    historyCol: mapping.historyCol,
    externalIdCol: mapping.externalIdCol,
    amountCol: mapping.amountCol,
    debitCol: mapping.debitCol,
    creditCol: mapping.creditCol,
    balanceCol: mapping.balanceCol,
    amountMode,
    typeCol,
    invertSign: Boolean(mapping.invertSign),
  };
}

/** Parses a D/C or Entrada/Saída direction indicator cell. */
export function parseDirectionIndicator(raw: string): "in" | "out" | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "+" || trimmed === "(+)") return "in";
  if (trimmed === "-" || trimmed === "(-)") return "out";

  const norm = normalizeText(trimmed);
  if (!norm) return null;

  const exactIn = new Set([
    "c",
    "cr",
    "cred",
    "credito",
    "credit",
    "e",
    "ent",
    "entrada",
    "entradas",
    "in",
    "inflow",
    "positivo",
    "receita",
    "recebimento",
    "recebido",
    "deposito",
  ]);
  const exactOut = new Set([
    "d",
    "dr",
    "deb",
    "debito",
    "debit",
    "s",
    "sai",
    "saida",
    "saidas",
    "out",
    "outflow",
    "negativo",
    "despesa",
    "pagamento",
    "pago",
    "retirada",
    "saque",
    "enviado",
    "compra",
  ]);

  if (exactIn.has(norm)) return "in";
  if (exactOut.has(norm)) return "out";

  const tokens = norm.split(/\s+/);
  const first = tokens[0] ?? "";
  if (exactIn.has(first)) return "in";
  if (exactOut.has(first)) return "out";

  if (
    norm.includes("credito") ||
    norm.includes("entrada") ||
    norm.includes("recebid") ||
    norm.includes("deposito")
  ) {
    return "in";
  }
  if (
    norm.includes("debito") ||
    norm.includes("saida") ||
    norm.includes("enviad") ||
    norm.includes("pagamento") ||
    norm.includes("saque")
  ) {
    return "out";
  }
  return null;
}

export function serializeColumnMapping(
  mapping: ColumnMapping,
  sheetName?: string | null,
): Record<string, string> {
  const r = resolveColumnMapping(mapping);
  const data: Record<string, string> = {
    v: "2",
    headerRowIndex: String(r.headerRowIndex),
    dateCol: String(r.dateCol),
    descriptionCol: String(r.descriptionCol),
    historyCol: String(r.historyCol),
    externalIdCol: String(r.externalIdCol),
    amountCol: String(r.amountCol),
    debitCol: String(r.debitCol),
    creditCol: String(r.creditCol),
    balanceCol: String(r.balanceCol),
    amountMode: r.amountMode,
    typeCol: String(r.typeCol),
    invertSign: r.invertSign ? "1" : "0",
  };
  if (sheetName) {
    data["sheetName"] = sheetName.slice(0, 120);
  }
  return data;
}

export function deserializeColumnMapping(
  data: Record<string, string> | undefined,
): { mapping: ColumnMapping; sheetName: string | null } | null {
  if (!data || data["cleared"] === "1") return null;
  const toInt = (key: string, fallback: number): number => {
    const raw = data[key];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    return Number.isInteger(n) ? n : fallback;
  };
  if (data["dateCol"] === undefined || data["descriptionCol"] === undefined) return null;

  const amountModeRaw = data["amountMode"];
  const amountMode: StatementAmountMode =
    amountModeRaw === "split" || amountModeRaw === "type_col" || amountModeRaw === "signed"
      ? amountModeRaw
      : toInt("amountCol", -1) === -1
        ? "split"
        : toInt("typeCol", -1) >= 0
          ? "type_col"
          : "signed";

  const mapping: ColumnMapping = {
    headerRowIndex: toInt("headerRowIndex", 0),
    dateCol: toInt("dateCol", 0),
    descriptionCol: toInt("descriptionCol", 1),
    historyCol: toInt("historyCol", -1),
    externalIdCol: toInt("externalIdCol", -1),
    amountCol: toInt("amountCol", -1),
    debitCol: toInt("debitCol", -1),
    creditCol: toInt("creditCol", -1),
    balanceCol: toInt("balanceCol", -1),
    amountMode,
    typeCol: toInt("typeCol", -1),
    invertSign: data["invertSign"] === "1",
  };

  return {
    mapping,
    sheetName: data["sheetName"] ? data["sheetName"] : null,
  };
}

export function isMappingCompatibleWithGrid(
  mapping: ColumnMapping,
  grid: readonly string[][],
): boolean {
  if (grid.length === 0) return false;
  const r = resolveColumnMapping(mapping);
  const maxCols = Math.max(0, ...grid.slice(0, 40).map((row) => row.length));
  if (maxCols === 0) return false;
  if (r.headerRowIndex >= grid.length) return false;
  if (r.dateCol < 0 || r.dateCol >= maxCols) return false;
  if (r.descriptionCol < 0 || r.descriptionCol >= maxCols) return false;
  if (r.amountMode === "signed") {
    if (r.amountCol < 0 || r.amountCol >= maxCols) return false;
  } else if (r.amountMode === "split") {
    const hasDebit = r.debitCol >= 0 && r.debitCol < maxCols;
    const hasCredit = r.creditCol >= 0 && r.creditCol < maxCols;
    if (!hasDebit && !hasCredit) return false;
  } else {
    if (r.amountCol < 0 || r.amountCol >= maxCols) return false;
    if (r.typeCol < 0 || r.typeCol >= maxCols) return false;
  }
  return true;
}

export function guessStatementMapping(grid: readonly string[][]): ColumnMapping {
  let headerRowIndex = -1;
  let bestScore = -1;

  for (let i = 0; i < Math.min(grid.length, 25); i++) {
    const row = (grid[i] ?? []).map((c) => normalizeText(c));
    let score = 0;
    if (
      row.some(
        (c) =>
          c === "data" ||
          c.includes("data ") ||
          c.includes("date") ||
          c === "horario" ||
          c.includes("horario") ||
          c.includes("data/hora"),
      )
    )
      score += 3;
    if (
      row.some(
        (c) =>
          c.includes("descri") ||
          c.includes("histor") ||
          c.includes("lancamento") ||
          c.includes("memo") ||
          c.includes("estabelecimento") ||
          c === "tipo" ||
          c.includes("tipo "),
      )
    )
      score += 3;
    if (
      row.some(
        (c) =>
          c.includes("valor") ||
          c.includes("amount") ||
          c.includes("debito") ||
          c.includes("credito") ||
          c.includes("entrada") ||
          c.includes("saida"),
      )
    )
      score += 3;
    if (row.some((c) => c === "id" || c.includes("saldo") || c.includes("balance"))) score += 1;
    if (score > bestScore && score >= 5) {
      bestScore = score;
      headerRowIndex = i;
    }
  }

  if (headerRowIndex >= 0) {
    const header = (grid[headerRowIndex] ?? []).map((c) => normalizeText(c));
    const find = (preds: string[], exclude: number[] = []) =>
      header.findIndex(
        (h, idx) => !exclude.includes(idx) && preds.some((p) => h === p || h.includes(p)),
      );
    const findExactOrContains = (exact: string[], contains: string[], exclude: number[] = []) => {
      const exactIdx = header.findIndex((h, idx) => !exclude.includes(idx) && exact.includes(h));
      if (exactIdx >= 0) return exactIdx;
      return find(contains, exclude);
    };

    const sampleDataRows = grid.slice(headerRowIndex + 1, headerRowIndex + 21);

    let dateCol = findExactOrContains(
      ["data", "date", "horario", "data/hora"],
      ["data lancamento", "release date", "data mov", "data", "date", "horario", "data/hora"],
    );
    // Validate candidate dateCol against sample rows if multiple columns exist
    if (dateCol < 0) {
      for (let c = 0; c < header.length; c++) {
        const hits = sampleDataRows.filter((r) => Boolean(parseStatementDate(r[c] ?? ""))).length;
        if (hits >= Math.max(1, Math.ceil(sampleDataRows.length * 0.4))) {
          dateCol = c;
          break;
        }
      }
    }

    const amountCol = find(["valor", "amount", "quantia", "montante"]);
    const debitCol =
      amountCol === -1 ? find(["debito", "saida", "saidas", "debit", "retirada"]) : -1;
    const creditCol =
      amountCol === -1 ? find(["credito", "entrada", "entradas", "credit", "deposito"]) : -1;
    const balanceCol = find(
      ["saldo", "balance"],
      [amountCol, debitCol, creditCol].filter((x) => x >= 0),
    );

    const externalIdCol = findExactOrContains(
      ["id", "fitid", "doc"],
      ["id da operacao", "reference id", "documento", "doc", "fitid", "identificador", "numero"],
      [dateCol, amountCol, debitCol, creditCol, balanceCol].filter((x) => x >= 0),
    );

    // Detect D/C / Natureza column only if sample data values are short direction indicators
    // AND amountCol does not already carry explicit +/- signs (prevents misclassifying 99Pay's "Tipo" description column).
    let typeCol = -1;
    if (amountCol >= 0) {
      const amountSamples = sampleDataRows.map((r) => (r[amountCol] ?? "").trim()).filter(Boolean);
      const hasExplicitSignedAmounts = amountSamples.some((v) =>
        /(?:^|\s)[+-]\s*(?:R\$|US\$|€|BRL)?\s*\d|\(\s*\d/.test(v),
      );
      if (!hasExplicitSignedAmounts) {
        const candidateTypeCol = find(
          [
            "d/c",
            "dc",
            "c/d",
            "cd",
            "natureza",
            "sinal",
            "tipo",
            "deb/cred",
            "movimento",
            "operacao",
          ],
          [dateCol, amountCol, balanceCol, externalIdCol].filter((x) => x >= 0),
        );
        if (candidateTypeCol >= 0) {
          const nonEmpty = sampleDataRows
            .map((r) => (r[candidateTypeCol] ?? "").trim())
            .filter(Boolean);
          const dirHits = nonEmpty.filter(
            (v) => v.length <= 14 && parseDirectionIndicator(v) !== null,
          ).length;
          if (nonEmpty.length > 0 && dirHits / nonEmpty.length >= 0.6) {
            typeCol = candidateTypeCol;
          }
        }
      }
    }

    const descriptionCol = findExactOrContains(
      ["descricao", "tipo", "historico", "detalhe", "memo"],
      [
        "descricao",
        "transaction type",
        "detalhe",
        "estabelecimento",
        "memo",
        "lancamento",
        "historico",
        "tipo",
      ],
      [dateCol, amountCol, debitCol, creditCol, balanceCol, externalIdCol, typeCol].filter(
        (x) => x >= 0,
      ),
    );
    const historyCol = find(
      ["historico", "complemento", "categoria", "detalhe"],
      [
        dateCol,
        descriptionCol,
        amountCol,
        debitCol,
        creditCol,
        balanceCol,
        externalIdCol,
        typeCol,
      ].filter((x) => x >= 0),
    );

    const resolvedAmountCol =
      amountCol >= 0
        ? amountCol
        : debitCol === -1 && creditCol === -1
          ? Math.min(2, Math.max(0, header.length - 1))
          : -1;
    const amountMode: StatementAmountMode =
      resolvedAmountCol === -1 ? "split" : typeCol >= 0 ? "type_col" : "signed";

    return {
      headerRowIndex,
      dateCol: dateCol >= 0 ? dateCol : 0,
      descriptionCol: descriptionCol >= 0 ? descriptionCol : historyCol >= 0 ? historyCol : 1,
      historyCol:
        historyCol >= 0 && historyCol !== descriptionCol && historyCol !== typeCol
          ? historyCol
          : -1,
      externalIdCol,
      amountCol: resolvedAmountCol,
      debitCol,
      creditCol,
      balanceCol,
      amountMode,
      typeCol,
      invertSign: false,
    };
  }

  // No header found: guess from data rows
  const sample = grid.slice(0, 30);
  const colCount = Math.max(0, ...sample.map((r) => r.length));
  let dateCol = 0;
  let amountCol = Math.max(1, colCount - 1);
  let balanceCol = -1;
  let descriptionCol = 1;
  let typeCol = -1;

  const dateHits = new Array<number>(colCount).fill(0);
  const moneyHits = new Array<number>(colCount).fill(0);
  const dirHits = new Array<number>(colCount).fill(0);
  const nonEmptyHits = new Array<number>(colCount).fill(0);

  for (const r of sample) {
    for (let c = 0; c < colCount; c++) {
      const cell = (r[c] ?? "").trim();
      if (!cell) continue;
      nonEmptyHits[c] = (nonEmptyHits[c] ?? 0) + 1;
      if (parseStatementDate(cell)) dateHits[c] = (dateHits[c] ?? 0) + 1;
      if (parseStatementAmount(cell) !== null && /[,.]/.test(cell))
        moneyHits[c] = (moneyHits[c] ?? 0) + 1;
      if (cell.length <= 12 && parseDirectionIndicator(cell) !== null)
        dirHits[c] = (dirHits[c] ?? 0) + 1;
    }
  }

  const bestDate = dateHits.reduce((best, n, i) => (n > (dateHits[best] ?? 0) ? i : best), 0);
  if ((dateHits[bestDate] ?? 0) > 0) dateCol = bestDate;

  const moneyCols = moneyHits
    .map((n, c) => ({ c, n }))
    .filter((x) => x.n > 0 && x.c !== dateCol)
    .sort((a, b) => a.c - b.c);

  if (moneyCols.length >= 2) {
    amountCol = moneyCols[moneyCols.length - 2]!.c;
    balanceCol = moneyCols[moneyCols.length - 1]!.c;
  } else if (moneyCols.length === 1) {
    amountCol = moneyCols[0]!.c;
  }

  for (let c = 0; c < colCount; c++) {
    if (c === dateCol || c === amountCol || c === balanceCol) continue;
    const total = nonEmptyHits[c] ?? 0;
    const hits = dirHits[c] ?? 0;
    if (total >= 2 && hits / total >= 0.7) {
      typeCol = c;
      break;
    }
  }

  for (let c = 0; c < colCount; c++) {
    if (c !== dateCol && c !== amountCol && c !== balanceCol && c !== typeCol) {
      descriptionCol = c;
      break;
    }
  }

  return {
    headerRowIndex: -1,
    dateCol,
    descriptionCol,
    historyCol: -1,
    externalIdCol: -1,
    amountCol,
    debitCol: -1,
    creditCol: -1,
    balanceCol,
    amountMode: typeCol >= 0 ? "type_col" : "signed",
    typeCol,
    invertSign: false,
  };
}

function isSummaryOrMetaLine(joinedNorm: string, descNorm: string): boolean {
  if (!joinedNorm) return true;
  if (
    descNorm === "saldo anterior" ||
    descNorm === "saldo inicial" ||
    descNorm === "saldo final" ||
    descNorm === "saldo atual" ||
    descNorm === "saldo disponivel" ||
    descNorm === "saldo do dia" ||
    descNorm === "saldo bloqueado" ||
    descNorm === "saldo em conta"
  ) {
    return true;
  }
  const prefixes = [
    "saldo anterior",
    "saldo inicial",
    "saldo final",
    "saldo atual",
    "saldo disponivel",
    "saldo do dia",
    "saldo bloqueado",
    "total geral",
    "total de ",
    "subtotal",
    "pagina ",
    "emitido em",
    "gerado em",
    "extrato ",
    "periodo ",
    "periodo:",
    "agencia",
    "conta corrente",
    "cpf",
    "cnpj",
    "ouvidoria",
    "sac ",
  ];
  return prefixes.some((p) => joinedNorm.startsWith(p) || descNorm.startsWith(p));
}

function extractSummaryBalanceFromRow(
  row: readonly string[],
  balanceCol: number,
  amountCol: number,
): number | null {
  if (balanceCol >= 0) {
    const v = parseStatementAmount(row[balanceCol] ?? "");
    if (v !== null) return v;
  }
  if (amountCol >= 0) {
    const v = parseStatementAmount(row[amountCol] ?? "");
    if (v !== null) return v;
  }
  for (let i = row.length - 1; i >= 0; i--) {
    const cell = (row[i] ?? "").trim();
    if (!cell || parseStatementDate(cell)) continue;
    const v = parseStatementAmount(cell);
    if (v !== null) return v;
  }
  return null;
}

export function extractRowsWithMappingDetailed(
  grid: readonly string[][],
  mapping: ColumnMapping,
  sourceLabel = "Planilha",
): {
  rows: RawParsedTxn[];
  errorRows: ParsedStatementErrorRow[];
  fileOpeningBalance: number | null;
  fileClosingBalance: number | null;
} {
  const m = resolveColumnMapping(mapping);
  const rows: RawParsedTxn[] = [];
  const errorRows: ParsedStatementErrorRow[] = [];
  let fileOpeningBalance: number | null = null;
  let fileClosingBalance: number | null = null;

  const start = m.headerRowIndex >= 0 ? m.headerRowIndex + 1 : 0;
  const headerNormSig =
    m.headerRowIndex >= 0
      ? (grid[m.headerRowIndex] ?? [])
          .map((c) => normalizeText(c))
          .filter(Boolean)
          .join("|")
      : "";

  // Scan rows above header for opening / closing balance metadata
  for (let i = 0; i < Math.min(start, grid.length); i++) {
    const r = grid[i] ?? [];
    const normCells = r.map((c) => normalizeText(c));
    const joined = normCells.join(" ");
    if (
      (joined.includes("saldo inicial") || joined.includes("initial balance")) &&
      (joined.includes("saldo final") || joined.includes("final balance"))
    ) {
      const nextRow = grid[i + 1] ?? [];
      normCells.forEach((cell, idx) => {
        const val = parseStatementAmount(nextRow[idx] ?? "");
        if (val === null) return;
        if (cell.includes("saldo inicial") || cell.includes("initial balance"))
          fileOpeningBalance = val;
        if (cell.includes("saldo final") || cell.includes("final balance"))
          fileClosingBalance = val;
      });
    } else if (joined.includes("saldo anterior") || joined.includes("saldo inicial")) {
      const val = extractSummaryBalanceFromRow(r, m.balanceCol, m.amountCol);
      if (val !== null) fileOpeningBalance = val;
    } else if (
      joined.includes("saldo final") ||
      joined.includes("saldo atual") ||
      joined.includes("saldo disponivel")
    ) {
      const val = extractSummaryBalanceFromRow(r, m.balanceCol, m.amountCol);
      if (val !== null) fileClosingBalance = val;
    }
  }

  for (let i = start; i < grid.length; i++) {
    const r = grid[i] ?? [];
    const nonEmptyCells = r.map((c) => c.trim()).filter(Boolean);
    if (nonEmptyCells.length === 0) continue;

    // Skip repeated headers (common on multi-page PDF exports)
    if (headerNormSig) {
      const rowNormSig = r
        .map((c) => normalizeText(c))
        .filter(Boolean)
        .join("|");
      if (rowNormSig === headerNormSig) continue;
    }

    const dateRaw = (r[m.dateCol] ?? "").trim();
    const desc = (r[m.descriptionCol] ?? "").replace(/\s+/g, " ").trim();
    const hist = m.historyCol >= 0 ? (r[m.historyCol] ?? "").replace(/\s+/g, " ").trim() : "";
    const joinedNorm = normalizeText(nonEmptyCells.join(" "));
    const descNorm = normalizeText(desc || hist);

    // Check summary / balance / footer lines and capture opening/closing balance when available
    if (isSummaryOrMetaLine(joinedNorm, descNorm)) {
      if (joinedNorm.includes("saldo anterior") || joinedNorm.includes("saldo inicial")) {
        const val = extractSummaryBalanceFromRow(r, m.balanceCol, m.amountCol);
        if (val !== null && fileOpeningBalance === null) fileOpeningBalance = val;
      } else if (
        joinedNorm.includes("saldo final") ||
        joinedNorm.includes("saldo atual") ||
        joinedNorm.includes("saldo disponivel")
      ) {
        const val = extractSummaryBalanceFromRow(r, m.balanceCol, m.amountCol);
        if (val !== null) fileClosingBalance = val;
      }
      continue;
    }

    const rawAmountPreview =
      m.amountMode === "split"
        ? [
            m.debitCol >= 0 && r[m.debitCol]?.trim() ? `D: ${r[m.debitCol]!.trim()}` : "",
            m.creditCol >= 0 && r[m.creditCol]?.trim() ? `C: ${r[m.creditCol]!.trim()}` : "",
          ]
            .filter(Boolean)
            .join(" / ")
        : m.amountMode === "type_col"
          ? [
              m.amountCol >= 0 ? (r[m.amountCol] ?? "").trim() : "",
              m.typeCol >= 0 && r[m.typeCol]?.trim() ? `(${r[m.typeCol]!.trim()})` : "",
            ]
              .filter(Boolean)
              .join(" ")
          : m.amountCol >= 0
            ? (r[m.amountCol] ?? "").trim()
            : "";

    const pushError = (reason: string) => {
      errorRows.push({
        rowNumber: i + 1,
        rawText: nonEmptyCells.join(" · ").slice(0, 220),
        rawDate: dateRaw,
        rawDescription: desc || hist || nonEmptyCells[0] || "",
        rawAmount: rawAmountPreview,
        reason,
      });
    };

    const txnDate = parseStatementDate(dateRaw);
    if (!txnDate) {
      // Ignore single-cell footer/disclaimer lines that clearly are not data rows
      if (!dateRaw && !rawAmountPreview && nonEmptyCells.length === 1) continue;
      if (dateRaw) {
        pushError(`Data inválida ("${dateRaw}").`);
      } else {
        pushError("Data ausente na coluna selecionada.");
      }
      continue;
    }

    let amount: number | null = null;
    if (m.amountMode === "signed") {
      if (m.amountCol < 0) {
        pushError("Nenhuma coluna de valor selecionada.");
        continue;
      }
      const rawVal = (r[m.amountCol] ?? "").trim();
      const parsed = parseStatementAmount(rawVal);
      if (parsed === null) {
        pushError(rawVal ? `Valor inválido ("${rawVal}").` : "Valor ausente na coluna de valor.");
        continue;
      }
      if (toCents(parsed) === 0) {
        pushError("Valor zerado (R$ 0,00).");
        continue;
      }
      amount = m.invertSign ? fromCents(-toCents(parsed)) : fromCents(toCents(parsed));
    } else if (m.amountMode === "split") {
      const debitRaw = m.debitCol >= 0 ? (r[m.debitCol] ?? "").trim() : "";
      const creditRaw = m.creditCol >= 0 ? (r[m.creditCol] ?? "").trim() : "";
      const debit = debitRaw ? parseStatementAmount(debitRaw) : null;
      const credit = creditRaw ? parseStatementAmount(creditRaw) : null;

      if (debitRaw && debit === null) {
        pushError(`Valor inválido na coluna Débito ("${debitRaw}").`);
        continue;
      }
      if (creditRaw && credit === null) {
        pushError(`Valor inválido na coluna Crédito ("${creditRaw}").`);
        continue;
      }

      const debitCents = debit !== null ? Math.abs(toCents(debit)) : 0;
      const creditCents = credit !== null ? Math.abs(toCents(credit)) : 0;

      if (debitCents > 0 && creditCents > 0) {
        pushError("Débito e Crédito preenchidos simultaneamente na mesma linha.");
        continue;
      }
      if (debitCents === 0 && creditCents === 0) {
        pushError(
          debitRaw || creditRaw
            ? "Valor zerado (R$ 0,00)."
            : "Débito e Crédito ausentes nesta linha.",
        );
        continue;
      }
      amount = creditCents > 0 ? fromCents(creditCents) : fromCents(-debitCents);
    } else {
      // type_col mode
      if (m.amountCol < 0) {
        pushError("Nenhuma coluna de valor selecionada.");
        continue;
      }
      const rawVal = (r[m.amountCol] ?? "").trim();
      const parsed = parseStatementAmount(rawVal);
      if (parsed === null) {
        pushError(rawVal ? `Valor inválido ("${rawVal}").` : "Valor ausente na coluna de valor.");
        continue;
      }
      const absCents = Math.abs(toCents(parsed));
      if (absCents === 0) {
        pushError("Valor zerado (R$ 0,00).");
        continue;
      }
      if (m.typeCol < 0) {
        pushError("Selecione a coluna de Tipo/Natureza (D/C ou Entrada/Saída).");
        continue;
      }
      const typeRaw = (r[m.typeCol] ?? "").trim();
      const dir = parseDirectionIndicator(typeRaw);
      if (!dir) {
        pushError(
          typeRaw
            ? `Tipo/Natureza não reconhecido ("${typeRaw}"). Esperado D/C ou Entrada/Saída.`
            : "Tipo/Natureza ausente na coluna selecionada.",
        );
        continue;
      }
      amount = dir === "in" ? fromCents(absCents) : fromCents(-absCents);
    }

    const extId = m.externalIdCol >= 0 ? (r[m.externalIdCol] ?? "").trim() : "";
    const bal = m.balanceCol >= 0 ? parseStatementAmount(r[m.balanceCol] ?? "") : null;
    const finalDesc = desc || hist || "Movimento bancário";

    rows.push({
      txnDate,
      originalDescription: finalDesc.slice(0, 300),
      originalHistory: hist && hist !== finalDesc ? hist.slice(0, 200) : null,
      complement: null,
      externalId: extId ? extId.slice(0, 120) : null,
      amount,
      bankBalance: bal,
      sourceRef: `${sourceLabel} L${i + 1}`,
    });
  }

  return { rows, errorRows, fileOpeningBalance, fileClosingBalance };
}

export function extractRowsWithMapping(
  grid: readonly string[][],
  mapping: ColumnMapping,
  sourceLabel = "Planilha",
): RawParsedTxn[] {
  return extractRowsWithMappingDetailed(grid, mapping, sourceLabel).rows;
}

/**
 * Converts line-oriented generic PDF text into a clean tabular grid
 * [Data, Descrição, Valor, Saldo?] so any bank PDF can be manually mapped.
 */
export function buildGenericPdfGrid(lines: readonly string[]): string[][] {
  const rows: string[][] = [["Data", "Descrição", "Valor", "Saldo"]];
  const dateLeadRe =
    /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}(?:\s+de\s+|[\s/.-]+)[A-Za-zÀ-ÿ]{3,10}(?:\s+de\s+|[\s/.-]+)\d{2,4})\s+(.+)$/i;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const norm = normalizeText(line);

    // Preserve summary balance lines so balance reconciliation works
    if (
      norm.includes("saldo anterior") ||
      norm.includes("saldo inicial") ||
      norm.includes("saldo final") ||
      norm.includes("saldo atual")
    ) {
      const moneys = extractMoneyTokens(line);
      if (moneys.length > 0) {
        rows.push(["", line.slice(0, 120), "", moneys[moneys.length - 1]!.raw]);
      }
      continue;
    }

    const dm = dateLeadRe.exec(line);
    if (!dm) continue;
    const dateToken = dm[1] ?? "";
    const rest = (dm[2] ?? "").trim();
    const moneys = extractMoneyTokens(rest);
    if (moneys.length >= 2) {
      const amtToken = moneys[moneys.length - 2]!;
      const balToken = moneys[moneys.length - 1]!;
      const desc = rest.slice(0, amtToken.index).replace(/\s+/g, " ").trim();
      rows.push([dateToken, desc, amtToken.raw, balToken.raw]);
    } else if (moneys.length === 1) {
      const amtToken = moneys[0]!;
      const desc = rest.slice(0, amtToken.index).replace(/\s+/g, " ").trim();
      rows.push([dateToken, desc, amtToken.raw, ""]);
    } else {
      rows.push([dateToken, rest, "", ""]);
    }
  }

  return rows.length > 1 ? rows : [];
}

// ---- Balance Validation & Deduplication ----

function isDescendingOrder(rows: readonly RawParsedTxn[]): boolean {
  if (rows.length < 2) return false;
  const first = rows[0]!.txnDate;
  const last = rows[rows.length - 1]!.txnDate;
  if (first > last) return true;
  if (first < last) return false;

  // Same date: check running balance direction if available
  const r0 = rows[0]!;
  const r1 = rows[1]!;
  if (r0.bankBalance !== null && r1.bankBalance !== null) {
    const ascMatch =
      Math.abs(toCents(r0.bankBalance) + toCents(r1.amount) - toCents(r1.bankBalance)) <= 1;
    const descMatch =
      Math.abs(toCents(r1.bankBalance) + toCents(r0.amount) - toCents(r0.bankBalance)) <= 1;
    if (descMatch && !ascMatch) return true;
  }
  return false;
}

export function buildStatementReview(params: {
  rawRows: readonly RawParsedTxn[];
  errorRows?: readonly ParsedStatementErrorRow[];
  bankAccountId: string;
  currency: string;
  format: StatementFormat;
  parserName: StatementParserName;
  parserLabel: string;
  detectedInstitution: string | null;
  detectedAccount: string | null;
  fileOpeningBalance: number | null;
  fileClosingBalance: number | null;
  filePeriodStart?: string | null;
  filePeriodEnd?: string | null;
  existingKeys: readonly ExistingTransactionKey[];
  mapping: ColumnMapping | null;
  notes?: string[];
  needsManualMapping?: boolean;
  usedSavedMapping?: boolean;
  effectiveGrid?: string[][] | null;
}): ParsedStatementResult {
  const notes = [...(params.notes ?? [])];
  const warnings: string[] = [];
  const errorRows = [...(params.errorRows ?? [])];

  // Normalize chronological order (oldest -> newest)
  const descending = isDescendingOrder(params.rawRows);
  const chronological = descending ? [...params.rawRows].reverse() : [...params.rawRows];
  if (descending) {
    notes.push(
      "Ordem invertida detectada (mais recente primeiro); movimentos ordenados cronologicamente.",
    );
  }

  const existingHashes = new Set(params.existingKeys.map((k) => k.dedupe_hash));
  const existingExternalIds = new Set(
    params.existingKeys.map((k) => k.external_id).filter((x): x is string => Boolean(x)),
  );

  // Track same-day identical signature counts to avoid false self-duplicates in the same file
  const occurrenceCounter = new Map<string, number>();
  const seenExternalIdsInFile = new Set<string>();
  const seenHashesInFile = new Set<string>();
  const seenSigWithBalanceInFile = new Set<string>();

  let totalInCents = 0;
  let totalOutCents = 0;
  let rowDiscontinuities = 0;
  let intraFileDuplicates = 0;
  let prevBalanceCents: number | null = null;

  const parsedRows: ParsedStatementRow[] = chronological.map((row, idx) => {
    const amountCents = toCents(row.amount);
    const direction: "in" | "out" = amountCents >= 0 ? "in" : "out";
    if (amountCents >= 0) totalInCents += amountCents;
    else totalOutCents += Math.abs(amountCents);

    const baseSig = `${params.bankAccountId}|${row.txnDate}|${amountCents}|${normalizeText(row.originalDescription)}`;
    const occ = occurrenceCounter.get(baseSig) ?? 0;
    occurrenceCounter.set(baseSig, occ + 1);

    const dedupeHash = row.externalId
      ? `ext_${stableHexHash(`${params.bankAccountId}|${row.externalId}|${row.txnDate}|${amountCents}`)}`
      : `row_${stableHexHash(`${baseSig}|${occ}`)}`;

    const sigWithBalance =
      row.bankBalance !== null ? `${baseSig}|${toCents(row.bankBalance)}` : null;

    let isDuplicate = false;
    let duplicateReason: string | null = null;
    if (row.externalId && existingExternalIds.has(row.externalId)) {
      isDuplicate = true;
      duplicateReason = `Mesmo ID da operação (${row.externalId}) já importado nesta conta.`;
    } else if (existingHashes.has(dedupeHash)) {
      isDuplicate = true;
      duplicateReason = "Movimento idêntico (data, valor e descrição) já existente nesta conta.";
    } else if (row.externalId && seenExternalIdsInFile.has(row.externalId)) {
      isDuplicate = true;
      intraFileDuplicates++;
      duplicateReason = `ID da operação (${row.externalId}) repetido neste mesmo arquivo.`;
    } else if (seenHashesInFile.has(dedupeHash)) {
      isDuplicate = true;
      intraFileDuplicates++;
      duplicateReason = "Movimento repetido neste mesmo arquivo.";
    } else if (sigWithBalance && seenSigWithBalanceInFile.has(sigWithBalance)) {
      isDuplicate = true;
      intraFileDuplicates++;
      duplicateReason = "Linha idêntica com o mesmo saldo repetida neste mesmo arquivo.";
    }

    if (row.externalId) seenExternalIdsInFile.add(row.externalId);
    seenHashesInFile.add(dedupeHash);
    if (sigWithBalance) seenSigWithBalanceInFile.add(sigWithBalance);

    let hasBalanceWarning = false;
    if (row.bankBalance !== null) {
      const balCents = toCents(row.bankBalance);
      if (prevBalanceCents !== null) {
        const expected = prevBalanceCents + amountCents;
        if (Math.abs(expected - balCents) > 1) {
          hasBalanceWarning = true;
          rowDiscontinuities++;
        }
      }
      prevBalanceCents = balCents;
    }

    return {
      tempId: `row_${idx}_${dedupeHash.slice(0, 10)}`,
      txnDate: row.txnDate,
      sequence: idx + 1,
      originalDescription: row.originalDescription,
      originalHistory: row.originalHistory,
      complement: row.complement,
      externalId: row.externalId,
      amount: fromCents(amountCents),
      direction,
      bankBalance: row.bankBalance,
      sourceRef: row.sourceRef,
      dedupeHash,
      isDuplicate,
      duplicateReason,
      hasBalanceWarning,
      selected: !isDuplicate,
    };
  });

  if (intraFileDuplicates > 0) {
    warnings.push(
      `${intraFileDuplicates} linha(s) duplicada(s) dentro do próprio arquivo foram detectadas e desmarcadas automaticamente.`,
    );
  }

  const netChangeCents = totalInCents - totalOutCents;

  // Determine opening & closing balance for reconciliation
  let openingBalance = params.fileOpeningBalance;
  let closingBalance = params.fileClosingBalance;
  let balanceSource: StatementBalanceValidation["source"] =
    openingBalance !== null || closingBalance !== null ? "file_summary" : "none";

  const rowsWithBal = parsedRows.filter((r) => r.bankBalance !== null);
  if (rowsWithBal.length > 0) {
    const firstWithBal = rowsWithBal[0]!;
    const lastWithBal = rowsWithBal[rowsWithBal.length - 1]!;
    if (openingBalance === null && firstWithBal.bankBalance !== null) {
      openingBalance = fromCents(toCents(firstWithBal.bankBalance) - toCents(firstWithBal.amount));
      if (balanceSource === "none") balanceSource = "running_balance";
    }
    if (closingBalance === null && lastWithBal.bankBalance !== null) {
      closingBalance = lastWithBal.bankBalance;
      if (balanceSource === "none") balanceSource = "running_balance";
    }
  } else if (openingBalance === null && closingBalance !== null) {
    // e.g. OFX provides LEDGERBAL closing balance; infer opening balance from net change
    openingBalance = fromCents(toCents(closingBalance) - netChangeCents);
  }

  let computedClosingBalance: number | null = null;
  let balanceDiff: number | null = null;
  let isBalanced: boolean | null = null;

  if (openingBalance !== null) {
    const computedCents = toCents(openingBalance) + netChangeCents;
    computedClosingBalance = fromCents(computedCents);
    if (closingBalance !== null) {
      const diffCents = toCents(closingBalance) - computedCents;
      balanceDiff = fromCents(diffCents);
      isBalanced = Math.abs(diffCents) <= 1;
      if (!isBalanced) {
        warnings.push(
          `Diferença de saldo detectada: o saldo final informado difere do calculado em ${balanceDiff.toFixed(2)}.`,
        );
      }
    }
  }

  if (rowDiscontinuities > 0) {
    warnings.push(
      `${rowDiscontinuities} quebra(s) de continuidade na coluna de saldo linha a linha. Revise se alguma linha foi omitida ou fora de ordem.`,
    );
  }

  const dates = parsedRows.map((r) => r.txnDate).sort();
  const periodStart = params.filePeriodStart ?? dates[0] ?? null;
  const periodEnd = params.filePeriodEnd ?? dates[dates.length - 1] ?? null;

  return {
    parserName: params.parserName,
    parserLabel: params.parserLabel,
    format: params.format,
    detectedInstitution: params.detectedInstitution,
    detectedAccount: params.detectedAccount,
    currency: params.currency,
    periodStart,
    periodEnd,
    openingBalance,
    closingBalance,
    rows: parsedRows,
    errorRows,
    balanceValidation: {
      openingBalance,
      closingBalance,
      computedClosingBalance,
      balanceDiff,
      totalIn: fromCents(totalInCents),
      totalOut: fromCents(totalOutCents),
      netChange: fromCents(netChangeCents),
      isBalanced,
      rowDiscontinuities,
      source: balanceSource,
    },
    notes,
    warnings,
    mapping: params.mapping,
    needsManualMapping: Boolean(params.needsManualMapping),
    usedSavedMapping: Boolean(params.usedSavedMapping),
    effectiveGrid: params.effectiveGrid ?? null,
  };
}

// ---- Auto-detect & Entrypoint ----

export interface RawStatementInput {
  format: StatementFormat;
  text?: string; // for OFX
  grid?: string[][]; // for CSV / XLS / XLSX / PDF grid
  pdfLines?: string[]; // chronological text lines for PDF
  /** When true, input.grid was explicitly sliced by a user/saved PdfColumnLayout and must be used as-is. */
  pdfColumnLayoutApplied?: boolean;
  notes?: string[];
}

export function parseStatementInput(
  input: RawStatementInput,
  options: {
    bankAccountId: string;
    currency: string;
    existingKeys: readonly ExistingTransactionKey[];
    manualMapping?: ColumnMapping | null;
    savedMapping?: ColumnMapping | null;
    /** When true, a saved per-account PDF column layout has priority over specialized PDF parsers (2A). */
    usedSavedPdfLayout?: boolean;
  },
): ParsedStatementResult {
  const baseNotes = [...(input.notes ?? [])];

  const resolveEffectivePdfGrid = (): string[][] => {
    const rawGrid = input.grid ?? [];
    if (input.pdfColumnLayoutApplied) return rawGrid;
    const rawMaxCols =
      rawGrid.length > 0 ? Math.max(...rawGrid.slice(0, 30).map((r) => r.length)) : 0;
    if (rawGrid.length >= 2 && rawMaxCols >= 3) {
      const guessed = guessStatementMapping(rawGrid);
      const test = extractRowsWithMappingDetailed(rawGrid, guessed, "PDF");
      if (test.rows.length > 0) return rawGrid;
    }
    if (input.pdfLines && input.pdfLines.length > 0) {
      const lineGrid = buildGenericPdfGrid(input.pdfLines);
      if (lineGrid.length > 1) return lineGrid;
    }
    return rawGrid;
  };

  // Manual mapping override on any tabular/PDF input
  if (options.manualMapping) {
    const manualGrid = input.format === "pdf" ? resolveEffectivePdfGrid() : (input.grid ?? []);
    if (manualGrid.length > 0) {
      const extracted = extractRowsWithMappingDetailed(
        manualGrid,
        options.manualMapping,
        "Mapeamento manual",
      );
      return buildStatementReview({
        rawRows: extracted.rows,
        errorRows: extracted.errorRows,
        bankAccountId: options.bankAccountId,
        currency: options.currency,
        format: input.format,
        parserName: "manual_table",
        parserLabel:
          input.format === "pdf" && options.usedSavedPdfLayout
            ? "PDF (layout salvo da conta)"
            : "Mapeamento manual de colunas",
        detectedInstitution: null,
        detectedAccount: null,
        fileOpeningBalance: extracted.fileOpeningBalance,
        fileClosingBalance: extracted.fileClosingBalance,
        existingKeys: options.existingKeys,
        mapping: resolveColumnMapping(options.manualMapping),
        notes: [
          ...baseNotes,
          input.format === "pdf" && options.usedSavedPdfLayout
            ? "Layout de colunas PDF salvo desta conta aplicado."
            : "Colunas aplicadas pelo mapeamento manual.",
        ],
        needsManualMapping: false,
        usedSavedMapping: Boolean(options.usedSavedPdfLayout),
        effectiveGrid: manualGrid,
      });
    }
  }

  // OFX
  if (input.format === "ofx" && input.text !== undefined) {
    const parsed = parseOfxStatement(input.text);
    return buildStatementReview({
      rawRows: parsed.rows,
      errorRows: [],
      bankAccountId: options.bankAccountId,
      currency: parsed.currency || options.currency,
      format: "ofx",
      parserName: "ofx",
      parserLabel: "OFX padrão bancário",
      detectedInstitution: parsed.institution,
      detectedAccount: parsed.account,
      fileOpeningBalance: null,
      fileClosingBalance: parsed.closingBalance,
      filePeriodStart: parsed.periodStart,
      filePeriodEnd: parsed.periodEnd,
      existingKeys: options.existingKeys,
      mapping: null,
      notes: [...baseNotes, ...parsed.notes],
      needsManualMapping: false,
      usedSavedMapping: false,
      effectiveGrid: null,
    });
  }

  // Saved per-account PDF column layout has priority over specialized PDF parsers (2A)
  if (
    input.format === "pdf" &&
    options.usedSavedPdfLayout &&
    input.pdfColumnLayoutApplied &&
    input.grid &&
    input.grid.length > 0
  ) {
    const chosenMapping =
      options.savedMapping && isMappingCompatibleWithGrid(options.savedMapping, input.grid)
        ? options.savedMapping
        : guessStatementMapping(input.grid);
    const savedRes = extractRowsWithMappingDetailed(
      input.grid,
      chosenMapping,
      "PDF (layout salvo)",
    );
    return buildStatementReview({
      rawRows: savedRes.rows,
      errorRows: savedRes.errorRows,
      bankAccountId: options.bankAccountId,
      currency: options.currency,
      format: "pdf",
      parserName: "manual_table",
      parserLabel: "PDF (layout salvo da conta)",
      detectedInstitution: null,
      detectedAccount: null,
      fileOpeningBalance: savedRes.fileOpeningBalance,
      fileClosingBalance: savedRes.fileClosingBalance,
      existingKeys: options.existingKeys,
      mapping: resolveColumnMapping(chosenMapping),
      notes: [
        ...baseNotes,
        "Layout de colunas PDF salvo desta conta aplicado automaticamente. Você pode arrastar os limites se necessário.",
      ],
      needsManualMapping: false,
      usedSavedMapping: true,
      effectiveGrid: input.grid,
    });
  }

  // PDF specialized parsers (Mercado Pago PDF & Banco Inter PDF — zero regression when no saved PDF layout)
  if (input.format === "pdf" && input.pdfLines && input.pdfLines.length > 0) {
    const joinedTop = normalizeText(input.pdfLines.slice(0, 35).join("\n"));
    const isMp =
      joinedTop.includes("mercado pago") ||
      (joinedTop.includes("detalhe dos movimentos") && joinedTop.includes("id da operacao"));
    const isInter =
      joinedTop.includes("banco inter") ||
      joinedTop.includes("inter s a") ||
      joinedTop.includes("extrato conta corrente") ||
      input.pdfLines.some((l) => /^\d{1,2}\s+de\s+[A-Za-zÀ-ÿ]+\s+de\s+\d{4}/i.test(l.trim()));

    if (isMp) {
      const mp = parseMercadoPagoPdfLines(input.pdfLines);
      if (mp.rows.length > 0) {
        const pdfGrid =
          input.grid && input.grid.length > 0 ? input.grid : resolveEffectivePdfGrid();
        return buildStatementReview({
          rawRows: mp.rows,
          errorRows: [],
          bankAccountId: options.bankAccountId,
          currency: options.currency,
          format: "pdf",
          parserName: "mercadopago_pdf",
          parserLabel: "Mercado Pago (PDF)",
          detectedInstitution: mp.institution,
          detectedAccount: null,
          fileOpeningBalance: mp.openingBalance,
          fileClosingBalance: mp.closingBalance,
          existingKeys: options.existingKeys,
          mapping: pdfGrid.length > 0 ? guessStatementMapping(pdfGrid) : null,
          notes: [...baseNotes, ...mp.notes],
          needsManualMapping: false,
          usedSavedMapping: false,
          effectiveGrid: pdfGrid.length > 0 ? pdfGrid : null,
        });
      }
    }

    if (isInter) {
      const inter = parseInterPdfLines(input.pdfLines);
      if (inter.rows.length > 0) {
        const pdfGrid =
          input.grid && input.grid.length > 0 ? input.grid : resolveEffectivePdfGrid();
        return buildStatementReview({
          rawRows: inter.rows,
          errorRows: [],
          bankAccountId: options.bankAccountId,
          currency: options.currency,
          format: "pdf",
          parserName: "inter_pdf",
          parserLabel: "Banco Inter (PDF)",
          detectedInstitution: inter.institution,
          detectedAccount: null,
          fileOpeningBalance: inter.openingBalance,
          fileClosingBalance: inter.closingBalance,
          existingKeys: options.existingKeys,
          mapping: pdfGrid.length > 0 ? guessStatementMapping(pdfGrid) : null,
          notes: [...baseNotes, ...inter.notes],
          needsManualMapping: false,
          usedSavedMapping: false,
          effectiveGrid: pdfGrid.length > 0 ? pdfGrid : null,
        });
      }
    }

    // Generic PDF (any other bank, e.g. 99Pay): convert to structured grid and open manual mapping (or apply saved mapping)
    const genericPdfGrid = resolveEffectivePdfGrid();
    if (
      options.savedMapping &&
      genericPdfGrid.length > 0 &&
      isMappingCompatibleWithGrid(options.savedMapping, genericPdfGrid)
    ) {
      const savedRes = extractRowsWithMappingDetailed(
        genericPdfGrid,
        options.savedMapping,
        "PDF (layout salvo)",
      );
      if (savedRes.rows.length > 0) {
        return buildStatementReview({
          rawRows: savedRes.rows,
          errorRows: savedRes.errorRows,
          bankAccountId: options.bankAccountId,
          currency: options.currency,
          format: "pdf",
          parserName: "manual_table",
          parserLabel: "PDF genérico (layout salvo da conta)",
          detectedInstitution: null,
          detectedAccount: null,
          fileOpeningBalance: savedRes.fileOpeningBalance,
          fileClosingBalance: savedRes.fileClosingBalance,
          existingKeys: options.existingKeys,
          mapping: resolveColumnMapping(options.savedMapping),
          notes: [
            ...baseNotes,
            "Layout salvo desta conta aplicado automaticamente ao PDF. Você pode ajustar o mapeamento se necessário.",
          ],
          needsManualMapping: false,
          usedSavedMapping: true,
          effectiveGrid: genericPdfGrid,
        });
      }
    }

    const guessedPdf = guessStatementMapping(genericPdfGrid);
    const extractedPdf = extractRowsWithMappingDetailed(genericPdfGrid, guessedPdf, "PDF");
    return buildStatementReview({
      rawRows: extractedPdf.rows,
      errorRows: extractedPdf.errorRows,
      bankAccountId: options.bankAccountId,
      currency: options.currency,
      format: "pdf",
      parserName: "manual_table",
      parserLabel: "PDF genérico (mapeamento manual)",
      detectedInstitution: null,
      detectedAccount: null,
      fileOpeningBalance: extractedPdf.fileOpeningBalance,
      fileClosingBalance: extractedPdf.fileClosingBalance,
      existingKeys: options.existingKeys,
      mapping: guessedPdf,
      notes: [
        ...baseNotes,
        "Layout de PDF detectado por colunas. Confira ou arraste os limites das colunas antes de confirmar.",
      ],
      needsManualMapping: true,
      usedSavedMapping: false,
      effectiveGrid: genericPdfGrid,
    });
  }

  // Tabular CSV / XLS / XLSX / fallback PDF grid
  const grid = input.grid ?? [];

  if (isMercadoPagoGrid(grid)) {
    const mp = parseMercadoPagoTable(grid);
    return buildStatementReview({
      rawRows: mp.rows,
      errorRows: [],
      bankAccountId: options.bankAccountId,
      currency: options.currency,
      format: input.format,
      parserName: "mercadopago_xlsx",
      parserLabel: "Mercado Pago (Planilha)",
      detectedInstitution: mp.institution,
      detectedAccount: null,
      fileOpeningBalance: mp.openingBalance,
      fileClosingBalance: mp.closingBalance,
      existingKeys: options.existingKeys,
      mapping: mp.mapping,
      notes: [...baseNotes, ...mp.notes],
      needsManualMapping: false,
      usedSavedMapping: false,
      effectiveGrid: grid,
    });
  }

  if (isInterCsvGrid(grid)) {
    const inter = parseInterCsv(grid);
    return buildStatementReview({
      rawRows: inter.rows,
      errorRows: [],
      bankAccountId: options.bankAccountId,
      currency: options.currency,
      format: input.format,
      parserName: "inter_csv",
      parserLabel: "Banco Inter (CSV)",
      detectedInstitution: inter.institution,
      detectedAccount: inter.account,
      fileOpeningBalance: inter.openingBalance,
      fileClosingBalance: inter.closingBalance,
      existingKeys: options.existingKeys,
      mapping: inter.mapping,
      notes: [...baseNotes, ...inter.notes],
      needsManualMapping: false,
      usedSavedMapping: false,
      effectiveGrid: grid,
    });
  }

  // Try saved per-bank mapping before falling back to heuristic + opening manual mapping
  if (options.savedMapping && isMappingCompatibleWithGrid(options.savedMapping, grid)) {
    const savedExtracted = extractRowsWithMappingDetailed(
      grid,
      options.savedMapping,
      input.format.toUpperCase(),
    );
    if (savedExtracted.rows.length > 0) {
      return buildStatementReview({
        rawRows: savedExtracted.rows,
        errorRows: savedExtracted.errorRows,
        bankAccountId: options.bankAccountId,
        currency: options.currency,
        format: input.format,
        parserName: "manual_table",
        parserLabel: "Layout salvo da conta",
        detectedInstitution: null,
        detectedAccount: null,
        fileOpeningBalance: savedExtracted.fileOpeningBalance,
        fileClosingBalance: savedExtracted.fileClosingBalance,
        existingKeys: options.existingKeys,
        mapping: resolveColumnMapping(options.savedMapping),
        notes: [
          ...baseNotes,
          "Mapeamento salvo para esta conta bancária aplicado automaticamente. Você pode ajustar se necessário.",
        ],
        needsManualMapping: false,
        usedSavedMapping: true,
        effectiveGrid: grid,
      });
    }
  }

  const guessed = guessStatementMapping(grid);
  const extracted = extractRowsWithMappingDetailed(grid, guessed, input.format.toUpperCase());
  return buildStatementReview({
    rawRows: extracted.rows,
    errorRows: extracted.errorRows,
    bankAccountId: options.bankAccountId,
    currency: options.currency,
    format: input.format,
    parserName: "manual_table",
    parserLabel: "Layout genérico (mapeamento manual)",
    detectedInstitution: null,
    detectedAccount: null,
    fileOpeningBalance: extracted.fileOpeningBalance,
    fileClosingBalance: extracted.fileClosingBalance,
    existingKeys: options.existingKeys,
    mapping: guessed,
    notes: [
      ...baseNotes,
      "Layout não reconhecido automaticamente. Mapeamento manual aberto com sugestão inicial de colunas — confira a prévia antes de confirmar.",
    ],
    needsManualMapping: true,
    usedSavedMapping: false,
    effectiveGrid: grid,
  });
}
