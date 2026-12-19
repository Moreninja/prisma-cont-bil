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
  balanceValidation: StatementBalanceValidation;
  notes: string[];
  warnings: string[];
  mapping: ColumnMapping | null;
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

  // Brazilian DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (optionally with time)
  const br = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.exec(s);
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

  // Portuguese text date: "5 de janeiro de 2026" or "05 de jan de 2026"
  const norm = normalizeText(s);
  const pt = /(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})/.exec(norm);
  if (pt) {
    const d = Number(pt[1]);
    const mStr = PT_MONTHS[pt[2] ?? ""];
    const y = Number(pt[3]);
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

export function guessStatementMapping(grid: readonly string[][]): ColumnMapping {
  let headerRowIndex = -1;
  let bestScore = -1;

  for (let i = 0; i < Math.min(grid.length, 25); i++) {
    const row = (grid[i] ?? []).map((c) => normalizeText(c));
    let score = 0;
    if (row.some((c) => c === "data" || c.includes("data ") || c.includes("date"))) score += 3;
    if (
      row.some(
        (c) =>
          c.includes("descri") ||
          c.includes("histor") ||
          c.includes("lancamento") ||
          c.includes("memo"),
      )
    )
      score += 3;
    if (
      row.some(
        (c) =>
          c.includes("valor") ||
          c.includes("amount") ||
          c.includes("debito") ||
          c.includes("credito"),
      )
    )
      score += 3;
    if (row.some((c) => c.includes("saldo") || c.includes("balance"))) score += 1;
    if (score > bestScore && score >= 5) {
      bestScore = score;
      headerRowIndex = i;
    }
  }

  if (headerRowIndex >= 0) {
    const header = (grid[headerRowIndex] ?? []).map((c) => normalizeText(c));
    const find = (preds: string[]) =>
      header.findIndex((h) => preds.some((p) => h === p || h.includes(p)));

    const dateCol = find(["data lancamento", "release date", "data", "date"]);
    const descriptionCol = find([
      "descricao",
      "transaction type",
      "detalhe",
      "estabelecimento",
      "memo",
      "lancamento",
    ]);
    const historyCol = find(["historico", "tipo", "categoria"]);
    const externalIdCol = find([
      "id da operacao",
      "reference id",
      "documento",
      "doc",
      "fitid",
      "identificador",
    ]);
    const amountCol = find(["valor", "amount", "quantia"]);
    const debitCol = amountCol === -1 ? find(["debito", "saida", "saidas"]) : -1;
    const creditCol = amountCol === -1 ? find(["credito", "entrada", "entradas"]) : -1;
    const balanceCol = find(["saldo", "balance"]);

    return {
      headerRowIndex,
      dateCol: dateCol >= 0 ? dateCol : 0,
      descriptionCol: descriptionCol >= 0 ? descriptionCol : historyCol >= 0 ? historyCol : 1,
      historyCol: historyCol >= 0 && historyCol !== descriptionCol ? historyCol : -1,
      externalIdCol,
      amountCol:
        amountCol >= 0
          ? amountCol
          : debitCol === -1 && creditCol === -1
            ? Math.min(2, header.length - 1)
            : -1,
      debitCol,
      creditCol,
      balanceCol,
    };
  }

  // No header found: guess from data rows
  const sample = grid.slice(0, 30);
  const colCount = Math.max(0, ...sample.map((r) => r.length));
  let dateCol = 0;
  let amountCol = Math.max(1, colCount - 1);
  let balanceCol = -1;
  let descriptionCol = 1;

  const dateHits = new Array<number>(colCount).fill(0);
  const moneyHits = new Array<number>(colCount).fill(0);

  for (const r of sample) {
    for (let c = 0; c < colCount; c++) {
      const cell = r[c] ?? "";
      if (parseStatementDate(cell)) dateHits[c] = (dateHits[c] ?? 0) + 1;
      if (parseStatementAmount(cell) !== null && /[,.]/.test(cell))
        moneyHits[c] = (moneyHits[c] ?? 0) + 1;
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
    if (c !== dateCol && c !== amountCol && c !== balanceCol) {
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
  };
}

export function extractRowsWithMapping(
  grid: readonly string[][],
  mapping: ColumnMapping,
  sourceLabel = "Planilha",
): RawParsedTxn[] {
  const rows: RawParsedTxn[] = [];
  const start = mapping.headerRowIndex >= 0 ? mapping.headerRowIndex + 1 : 0;

  for (let i = start; i < grid.length; i++) {
    const r = grid[i] ?? [];
    const dateRaw = r[mapping.dateCol] ?? "";
    const txnDate = parseStatementDate(dateRaw);
    if (!txnDate) continue;

    let amount: number | null = null;
    if (mapping.amountCol >= 0) {
      amount = parseStatementAmount(r[mapping.amountCol] ?? "");
    } else {
      const credit =
        mapping.creditCol >= 0 ? parseStatementAmount(r[mapping.creditCol] ?? "") : null;
      const debit = mapping.debitCol >= 0 ? parseStatementAmount(r[mapping.debitCol] ?? "") : null;
      if (credit !== null && credit !== 0) amount = Math.abs(credit);
      else if (debit !== null && debit !== 0) amount = -Math.abs(debit);
    }

    if (amount === null) continue;

    const desc = (r[mapping.descriptionCol] ?? "").replace(/\s+/g, " ").trim();
    const hist =
      mapping.historyCol >= 0 ? (r[mapping.historyCol] ?? "").replace(/\s+/g, " ").trim() : "";
    const extId = mapping.externalIdCol >= 0 ? (r[mapping.externalIdCol] ?? "").trim() : "";
    const bal = mapping.balanceCol >= 0 ? parseStatementAmount(r[mapping.balanceCol] ?? "") : null;

    const finalDesc = desc || hist || "Movimento bancário";
    const normDesc = normalizeText(finalDesc);
    if (
      normDesc === "saldo anterior" ||
      normDesc === "saldo inicial" ||
      normDesc === "saldo final"
    ) {
      continue;
    }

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

  return rows;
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
}): ParsedStatementResult {
  const notes = [...(params.notes ?? [])];
  const warnings: string[] = [];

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

  let totalInCents = 0;
  let totalOutCents = 0;
  let rowDiscontinuities = 0;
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

    let isDuplicate = false;
    let duplicateReason: string | null = null;
    if (row.externalId && existingExternalIds.has(row.externalId)) {
      isDuplicate = true;
      duplicateReason = `Mesmo ID da operação (${row.externalId}) já importado nesta conta.`;
    } else if (existingHashes.has(dedupeHash)) {
      isDuplicate = true;
      duplicateReason = "Movimento idêntico (data, valor e descrição) já existente nesta conta.";
    }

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
  };
}

// ---- Auto-detect & Entrypoint ----

export interface RawStatementInput {
  format: StatementFormat;
  text?: string; // for OFX
  grid?: string[][]; // for CSV / XLS / XLSX / PDF grid
  pdfLines?: string[]; // chronological text lines for PDF
  notes?: string[];
}

export function parseStatementInput(
  input: RawStatementInput,
  options: {
    bankAccountId: string;
    currency: string;
    existingKeys: readonly ExistingTransactionKey[];
    manualMapping?: ColumnMapping | null;
  },
): ParsedStatementResult {
  const baseNotes = [...(input.notes ?? [])];

  // Manual mapping override on any tabular input
  if (options.manualMapping && input.grid) {
    const rawRows = extractRowsWithMapping(input.grid, options.manualMapping, "Mapeamento manual");
    return buildStatementReview({
      rawRows,
      bankAccountId: options.bankAccountId,
      currency: options.currency,
      format: input.format,
      parserName: "manual_table",
      parserLabel: "Mapeamento manual de colunas",
      detectedInstitution: null,
      detectedAccount: null,
      fileOpeningBalance: null,
      fileClosingBalance: null,
      existingKeys: options.existingKeys,
      mapping: options.manualMapping,
      notes: [...baseNotes, "Colunas aplicadas pelo mapeamento manual."],
    });
  }

  // OFX
  if (input.format === "ofx" && input.text !== undefined) {
    const parsed = parseOfxStatement(input.text);
    return buildStatementReview({
      rawRows: parsed.rows,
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
    });
  }

  // PDF specialized parsers (Mercado Pago PDF & Banco Inter PDF)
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
        return buildStatementReview({
          rawRows: mp.rows,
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
          mapping: input.grid ? guessStatementMapping(input.grid) : null,
          notes: [...baseNotes, ...mp.notes],
        });
      }
    }

    if (isInter) {
      const inter = parseInterPdfLines(input.pdfLines);
      if (inter.rows.length > 0) {
        return buildStatementReview({
          rawRows: inter.rows,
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
          mapping: input.grid ? guessStatementMapping(input.grid) : null,
          notes: [...baseNotes, ...inter.notes],
        });
      }
    }

    // Try both PDF parsers heuristically before falling back to table mapping
    const mpTry = parseMercadoPagoPdfLines(input.pdfLines);
    const interTry = parseInterPdfLines(input.pdfLines);
    if (mpTry.rows.length > 0 && mpTry.rows.length >= interTry.rows.length) {
      return buildStatementReview({
        rawRows: mpTry.rows,
        bankAccountId: options.bankAccountId,
        currency: options.currency,
        format: "pdf",
        parserName: "mercadopago_pdf",
        parserLabel: "PDF estruturado (padrão Mercado Pago)",
        detectedInstitution: null,
        detectedAccount: null,
        fileOpeningBalance: mpTry.openingBalance,
        fileClosingBalance: mpTry.closingBalance,
        existingKeys: options.existingKeys,
        mapping: input.grid ? guessStatementMapping(input.grid) : null,
        notes: [...baseNotes, ...mpTry.notes],
      });
    }
    if (interTry.rows.length > 0) {
      return buildStatementReview({
        rawRows: interTry.rows,
        bankAccountId: options.bankAccountId,
        currency: options.currency,
        format: "pdf",
        parserName: "inter_pdf",
        parserLabel: "PDF agrupado por data (padrão Banco Inter)",
        detectedInstitution: null,
        detectedAccount: null,
        fileOpeningBalance: interTry.openingBalance,
        fileClosingBalance: interTry.closingBalance,
        existingKeys: options.existingKeys,
        mapping: input.grid ? guessStatementMapping(input.grid) : null,
        notes: [...baseNotes, ...interTry.notes],
      });
    }
  }

  // Tabular CSV / XLS / XLSX / fallback PDF grid
  const grid = input.grid ?? [];

  if (isMercadoPagoGrid(grid)) {
    const mp = parseMercadoPagoTable(grid);
    return buildStatementReview({
      rawRows: mp.rows,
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
    });
  }

  if (isInterCsvGrid(grid)) {
    const inter = parseInterCsv(grid);
    return buildStatementReview({
      rawRows: inter.rows,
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
    });
  }

  const guessed = guessStatementMapping(grid);
  const rows = extractRowsWithMapping(grid, guessed, input.format.toUpperCase());
  return buildStatementReview({
    rawRows: rows,
    bankAccountId: options.bankAccountId,
    currency: options.currency,
    format: input.format,
    parserName: "manual_table",
    parserLabel: "Tabela genérica (ajuste as colunas se necessário)",
    detectedInstitution: null,
    detectedAccount: null,
    fileOpeningBalance: null,
    fileClosingBalance: null,
    existingKeys: options.existingKeys,
    mapping: guessed,
    notes: [
      ...baseNotes,
      "Layout genérico detectado automaticamente. Você pode ajustar o mapeamento de colunas se preferir.",
    ],
  });
}
