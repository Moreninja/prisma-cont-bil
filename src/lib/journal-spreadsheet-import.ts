import {
  CODE_RE,
  codeSegments,
  compareCodes,
  expectedLevel,
  expectedParentCode,
  type AccountType,
} from "./accounts";
import { computeFileSha256Hex } from "./statement-import";
import { normalizeXlsxZipBuffer } from "./xlsx-zip-fix";

export interface SpreadsheetPlanAccount {
  code: string;
  description: string;
  normalizedName: string;
  accountType: AccountType;
  currency: string | null;
  parentCode: string | null;
  level: number;
  nature: number;
  rawNature: number | null;
  natureSanitized: boolean;
}

export interface RawSpreadsheetJournalRow {
  /** 1-based Excel row number (for clear error reporting) */
  excelRowNo: number;
  /** 1-based sequential index among non-empty data rows */
  rowIndex: number;
  rawDate: unknown;
  entryDate: string | null;
  debitName: string;
  debitNormalized: string;
  creditName: string;
  creditNormalized: string;
  rawAmount: unknown;
  amountCents: number | null;
  history: string;
  document: string;
  isClosing: boolean;
  /** Built entry description ready for persistence (clipped to 300 chars) */
  description: string;
}

export interface ParsedJournalWorkbook {
  fileName: string;
  fileSha256: string;
  sheetNames: string[];
  entriesSheetName: string;
  planSheetName: string | null;
  rows: RawSpreadsheetJournalRow[];
  planAccounts: SpreadsheetPlanAccount[];
  notes: string[];
}

export interface ExistingAccountLike {
  id: string;
  code: string;
  description: string;
  account_type: AccountType;
  parent_id: string | null;
  level: number;
  nature: number;
  currency: string | null;
  is_active: boolean;
}

export interface ExistingJournalImportBatch {
  id: string;
  fileName: string;
  fileSha256: string;
  status: string;
  importedCount: number;
  date: string;
}

export type AccountResolutionStatus =
  "matched" | "mapped" | "missing" | "ambiguous" | "invalid_existing";

export interface AccountResolutionItem {
  normalizedName: string;
  displayName: string;
  occurrences: number;
  status: AccountResolutionStatus;
  resolvedAccount: ExistingAccountLike | null;
  existingCandidates: ExistingAccountLike[];
  planCandidates: SpreadsheetPlanAccount[];
  creatablePlanAccount: SpreadsheetPlanAccount | null;
  message: string;
}

export interface EvaluatedJournalRow {
  rowIndex: number;
  excelRowNo: number;
  entryDate: string | null;
  debitName: string;
  debitNormalized: string;
  debitAccountId: string | null;
  debitAccountCode: string | null;
  creditName: string;
  creditNormalized: string;
  creditAccountId: string | null;
  creditAccountCode: string | null;
  amountCents: number | null;
  description: string;
  document: string;
  isClosing: boolean;
  inClosedPeriod: boolean;
  errors: string[];
  valid: boolean;
}

export interface JournalImportEvaluation {
  totalRows: number;
  validRowsCount: number;
  errorRowsCount: number;
  closingRowsCount: number;
  closedPeriodRowsCount: number;
  dateStart: string | null;
  dateEnd: string | null;
  totalAmountCents: number;
  accounts: AccountResolutionItem[];
  matchedAccountsCount: number;
  unresolvedAccountsCount: number;
  creatableMissingAccounts: SpreadsheetPlanAccount[];
  duplicateBatch: ExistingJournalImportBatch | null;
  resumableBatch: ExistingJournalImportBatch | null;
  closedUntil: string;
  rows: EvaluatedJournalRow[];
  validRows: EvaluatedJournalRow[];
  canImport: boolean;
}

export interface PlanAccountToCreate {
  code: string;
  description: string;
  accountType: AccountType;
  parentCode: string | null;
  level: number;
  nature: number;
  currency: string | null;
}

/**
 * Normalizes account names for case-insensitive, accent-insensitive, whitespace-collapsed matching.
 * Preserves punctuation like `/` and `-` so e.g. 'Nubank C/C 91675135-5' === 'Nubank c/c 91675135-5'.
 */
export function normalizeAccountName(name: string | null | undefined): string {
  return (name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeHeader(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month && d.getUTCDate() === day;
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Parses Excel serial numbers, Date instances, `DD/MM/YYYY`, `DD-MM-YYYY`, or `YYYY-MM-DD` strings
 * into strict validated `YYYY-MM-DD` dates.
 */
export function parseExcelOrTextDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "") return null;

  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const y = raw.getUTCFullYear();
    const m = raw.getUTCMonth() + 1;
    const d = raw.getUTCDate();
    return isValidCalendarDate(y, m, d) ? formatIsoDate(y, m, d) : null;
  }

  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 1 || raw > 2958465) return null;
    const wholeDays = Math.floor(raw);
    const ms = Date.UTC(1899, 11, 30) + wholeDays * 86_400_000;
    const d = new Date(ms);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    return isValidCalendarDate(y, m, day) ? formatIsoDate(y, m, day) : null;
  }

  const text = String(raw).trim();
  if (!text) return null;

  // ISO YYYY-MM-DD (optionally with time)
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/.exec(text);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    return isValidCalendarDate(y, m, d) ? formatIsoDate(y, m, d) : null;
  }

  // Brazilian DD/MM/YYYY or DD-MM-YYYY
  const brMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(text);
  if (brMatch) {
    const d = Number(brMatch[1]);
    const m = Number(brMatch[2]);
    let y = Number(brMatch[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    return isValidCalendarDate(y, m, d) ? formatIsoDate(y, m, d) : null;
  }

  // Numeric string representing Excel serial
  if (/^\d{4,6}(?:\.\d+)?$/.test(text)) {
    return parseExcelOrTextDate(Number(text));
  }

  return null;
}

/**
 * Parses positive numeric or formatted currency strings into integer cents (> 0).
 * Rejects zero, negative values, NaN, and malformed text.
 */
export function parsePositiveAmountCents(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;

  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const c = Math.round(raw * 100);
    return Number.isSafeInteger(c) && c > 0 ? c : null;
  }

  let text = String(raw)
    .replace(/\u00a0/g, " ")
    .replace(/\s|R\$|US\$|EUR|€/gi, "")
    .trim();
  if (!text) return null;

  // Reject negative or parenthesized negative amounts
  if (text.startsWith("-") || (text.startsWith("(") && text.endsWith(")"))) {
    return null;
  }
  if (text.startsWith("+")) text = text.slice(1);

  const hasComma = text.includes(",");
  const hasDot = text.includes(".");

  if (hasComma && hasDot) {
    // Whichever appears last is the decimal separator
    if (text.lastIndexOf(",") > text.lastIndexOf(".")) {
      text = text.replace(/\./g, "").replace(",", ".");
    } else {
      text = text.replace(/,/g, "");
    }
  } else if (hasComma) {
    // Brazilian decimal comma (or thousands comma if 3 digits after comma and multiple commas)
    if (/^\d{1,3}(,\d{3})+$/.test(text)) {
      text = text.replace(/,/g, "");
    } else {
      text = text.replace(",", ".");
    }
  } else if (/^\d{1,3}(\.\d{3})+$/.test(text)) {
    text = text.replace(/\./g, "");
  }

  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const num = Number(text);
  if (!Number.isFinite(num) || num <= 0) return null;
  const c = Math.round(num * 100);
  return Number.isSafeInteger(c) && c > 0 ? c : null;
}

function parseClosingFlag(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw === 1;
  const norm = normalizeHeader(raw);
  return (
    norm === "sim" ||
    norm === "s" ||
    norm === "yes" ||
    norm === "true" ||
    norm === "1" ||
    norm === "x"
  );
}

function defaultNatureForGroup(code: string): number {
  const root = codeSegments(code.trim())[0];
  if (root === "1") return 1; // Ativo
  if (root === "2") return 2; // Passivo
  if (root === "3") return 4; // Resultado (standard CPC spreadsheets like Controle_Financeiro)
  if (root === "4") return 4; // Resultado
  if (root === "5") return 5; // Auxiliar
  if (root === "6") return 5; // Auxiliar
  return 1;
}

function sanitizeCurrency(raw: unknown, accountType: AccountType): string | null {
  if (accountType !== "analytic") return null;
  const text = String(raw ?? "")
    .trim()
    .toUpperCase();
  if (/^[A-Z]{3}$/.test(text)) return text;
  if (text.includes("R$") || text === "REAL" || text === "REAIS") return "BRL";
  return "BRL";
}

function parsePlanOfAccountsSheet(rawGrid: unknown[][]): SpreadsheetPlanAccount[] {
  if (rawGrid.length === 0) return [];

  let headerRowIdx = -1;
  let colCode = -1;
  let colDesc = -1;
  let colType = -1;
  let colCurrency = -1;
  let colParent = -1;
  let colNature = -1;

  for (let i = 0; i < Math.min(rawGrid.length, 15); i++) {
    const row = rawGrid[i] ?? [];
    const headers = row.map(normalizeHeader);
    const cCode = headers.findIndex(
      (h) => h === "codigo" || h === "cod" || h.startsWith("codigo "),
    );
    const cDesc = headers.findIndex(
      (h) => h === "descricao" || h === "nome" || h === "conta" || h.startsWith("descricao "),
    );
    if (cCode >= 0 && cDesc >= 0) {
      headerRowIdx = i;
      colCode = cCode;
      colDesc = cDesc;
      colType = headers.findIndex((h) => h === "tipo" || h.includes("tipo"));
      colCurrency = headers.findIndex((h) => h === "moeda" || h === "currency");
      colParent = headers.findIndex(
        (h) => h === "conta superior" || h === "superior" || h === "pai" || h === "conta pai",
      );
      colNature = headers.findIndex((h) => h === "natureza" || h.includes("natureza"));
      break;
    }
  }

  if (headerRowIdx < 0) return [];

  const preliminary: Array<{
    code: string;
    description: string;
    accountType: AccountType;
    currency: string | null;
    declaredParent: string | null;
    rawNature: number | null;
  }> = [];

  for (let i = headerRowIdx + 1; i < rawGrid.length; i++) {
    const row = rawGrid[i] ?? [];
    const code = String(row[colCode] ?? "").trim();
    const description = String(row[colDesc] ?? "").trim();
    if (!code && !description) continue;
    if (!CODE_RE.test(code) || !description) continue;

    const rawType = normalizeHeader(colType >= 0 ? row[colType] : "");
    const accountType: AccountType =
      rawType === "s" || rawType.startsWith("sintet")
        ? "synthetic"
        : rawType === "a" || rawType.startsWith("analit")
          ? "analytic"
          : expectedLevel(code) >= 5
            ? "analytic"
            : "synthetic";

    const declaredParentRaw = colParent >= 0 ? String(row[colParent] ?? "").trim() : "";
    const declaredParent =
      declaredParentRaw && CODE_RE.test(declaredParentRaw) ? declaredParentRaw : null;

    let rawNature: number | null = null;
    if (colNature >= 0) {
      const val = row[colNature];
      if (typeof val === "number" && Number.isFinite(val)) {
        rawNature = Math.trunc(val);
      } else {
        const str = normalizeHeader(val);
        if (/^\d+$/.test(str)) rawNature = Number(str);
        else if (str.includes("ativo")) rawNature = 1;
        else if (str.includes("passivo")) rawNature = 2;
        else if (str.includes("patrimonio")) rawNature = 3;
        else if (str.includes("resultado") || str.includes("receita") || str.includes("despesa"))
          rawNature = 4;
        else if (str.includes("auxiliar")) rawNature = 5;
      }
    }

    preliminary.push({
      code,
      description,
      accountType,
      currency: sanitizeCurrency(colCurrency >= 0 ? row[colCurrency] : "BRL", accountType),
      declaredParent,
      rawNature,
    });
  }

  // Sort top-down so parent natures are resolved before children
  preliminary.sort((a, b) => compareCodes(a.code, b.code));

  const natureByCode = new Map<string, number>();
  const seenCodes = new Set<string>();
  const out: SpreadsheetPlanAccount[] = [];

  for (const item of preliminary) {
    if (seenCodes.has(item.code)) continue;
    seenCodes.add(item.code);

    const impliedParent = expectedParentCode(item.code);
    const parentCode = impliedParent ?? item.declaredParent;
    const parentNature = parentCode ? natureByCode.get(parentCode) : undefined;

    let nature: number;
    let natureSanitized = false;
    if (item.rawNature !== null && item.rawNature >= 1 && item.rawNature <= 5) {
      nature = item.rawNature;
    } else {
      nature = parentNature ?? defaultNatureForGroup(item.code);
      natureSanitized = true;
    }

    natureByCode.set(item.code, nature);
    out.push({
      code: item.code,
      description: item.description.slice(0, 200),
      normalizedName: normalizeAccountName(item.description),
      accountType: item.accountType,
      currency: item.currency,
      parentCode,
      level: expectedLevel(item.code),
      nature,
      rawNature: item.rawNature,
      natureSanitized,
    });
  }

  return out;
}

function buildEntryDescription(history: string, document: string): string {
  const cleanHist = history.replace(/\s+/g, " ").trim();
  const cleanDoc = document.replace(/\s+/g, " ").trim();
  if (cleanHist && cleanDoc) {
    return `${cleanHist} (Doc. ${cleanDoc})`.slice(0, 300);
  }
  if (cleanHist) return cleanHist.slice(0, 300);
  if (cleanDoc) return `Doc. ${cleanDoc}`.slice(0, 300);
  return "Lançamento importado";
}

function findEntriesHeader(rawGrid: unknown[][]): {
  headerRowIdx: number;
  colDate: number;
  colDebit: number;
  colCredit: number;
  colAmount: number;
  colHistory: number;
  colDocument: number;
  colClosing: number;
} | null {
  for (let i = 0; i < Math.min(rawGrid.length, 15); i++) {
    const row = rawGrid[i] ?? [];
    const headers = row.map(normalizeHeader);
    const colDate = headers.findIndex((h) => h === "data" || h === "data lancamento");
    const colDebit = headers.findIndex((h) => h === "debito" || h === "conta debito");
    const colCredit = headers.findIndex((h) => h === "credito" || h === "conta credito");
    const colAmount = headers.findIndex((h) => h === "valor" || h === "valor r");
    if (colDate >= 0 && colDebit >= 0 && colCredit >= 0 && colAmount >= 0) {
      const colHistory = headers.findIndex(
        (h) => h === "historico" || h === "descricao" || h.includes("historico"),
      );
      const colDocument = headers.findIndex(
        (h) => h === "documento" || h === "doc" || h.includes("documento"),
      );
      const colClosing = headers.findIndex((h) => h.startsWith("encerramento"));
      return {
        headerRowIdx: i,
        colDate,
        colDebit,
        colCredit,
        colAmount,
        colHistory,
        colDocument,
        colClosing,
      };
    }
  }
  return null;
}

/**
 * Reads an `.xlsx`/`.xls` workbook ArrayBuffer locally and extracts `Lançamentos` and optional `Plano de Contas`.
 * Ignores `Parcelas (Opcional)` per user decision and strips trailing blank rows.
 */
export async function parseJournalWorkbookBuffer(
  buffer: ArrayBuffer,
  fileName: string,
): Promise<ParsedJournalWorkbook> {
  const fileSha256 = await computeFileSha256Hex(buffer);
  const XLSX = await import("xlsx");
  const normalized = normalizeXlsxZipBuffer(buffer);
  const book = XLSX.read(normalized, { type: "array", raw: true });

  if (book.SheetNames.length === 0) {
    throw new Error("A planilha não possui nenhuma aba legível.");
  }

  // Locate `Lançamentos` sheet
  let entriesSheetName =
    book.SheetNames.find((name) => normalizeHeader(name) === "lancamentos") ??
    book.SheetNames.find((name) => normalizeHeader(name).includes("lancamento")) ??
    "";

  let entriesGrid: unknown[][] = [];
  let headerInfo: ReturnType<typeof findEntriesHeader> = null;

  if (entriesSheetName) {
    const sheet = book.Sheets[entriesSheetName];
    if (sheet) {
      entriesGrid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        raw: true,
        defval: "",
      });
      headerInfo = findEntriesHeader(entriesGrid);
    }
  }

  // Fallback: scan other sheets for the expected columns
  if (!headerInfo) {
    for (const candidateName of book.SheetNames) {
      const sheet = book.Sheets[candidateName];
      if (!sheet) continue;
      const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        raw: true,
        defval: "",
      });
      const found = findEntriesHeader(grid);
      if (found) {
        entriesSheetName = candidateName;
        entriesGrid = grid;
        headerInfo = found;
        break;
      }
    }
  }

  if (!headerInfo || !entriesSheetName) {
    throw new Error(
      'Não foi possível encontrar a aba "Lançamentos" com as colunas obrigatórias (Data, Débito, Crédito e Valor).',
    );
  }

  const rows: RawSpreadsheetJournalRow[] = [];
  let rowIndex = 0;

  for (let i = headerInfo.headerRowIdx + 1; i < entriesGrid.length; i++) {
    const rawRow = entriesGrid[i] ?? [];
    const rawDate = rawRow[headerInfo.colDate];
    const debitName = String(rawRow[headerInfo.colDebit] ?? "").trim();
    const creditName = String(rawRow[headerInfo.colCredit] ?? "").trim();
    const rawAmount = rawRow[headerInfo.colAmount];
    const history =
      headerInfo.colHistory >= 0 ? String(rawRow[headerInfo.colHistory] ?? "").trim() : "";
    const document =
      headerInfo.colDocument >= 0 ? String(rawRow[headerInfo.colDocument] ?? "").trim() : "";
    const rawClosing = headerInfo.colClosing >= 0 ? rawRow[headerInfo.colClosing] : "";

    // Skip completely empty / trailing blank rows
    const isRowEmpty =
      (rawDate === "" || rawDate === null || rawDate === undefined) &&
      debitName === "" &&
      creditName === "" &&
      (rawAmount === "" || rawAmount === null || rawAmount === undefined) &&
      history === "" &&
      document === "";
    if (isRowEmpty) continue;

    rowIndex += 1;
    rows.push({
      excelRowNo: i + 1,
      rowIndex,
      rawDate,
      entryDate: parseExcelOrTextDate(rawDate),
      debitName,
      debitNormalized: normalizeAccountName(debitName),
      creditName,
      creditNormalized: normalizeAccountName(creditName),
      rawAmount,
      amountCents: parsePositiveAmountCents(rawAmount),
      history,
      document,
      isClosing: parseClosingFlag(rawClosing),
      description: buildEntryDescription(history, document),
    });
  }

  if (rows.length === 0) {
    throw new Error(`A aba "${entriesSheetName}" não contém linhas de lançamentos para importar.`);
  }

  // Locate optional `Plano de Contas` sheet
  const planSheetName =
    book.SheetNames.find((name) => normalizeHeader(name) === "plano de contas") ??
    book.SheetNames.find((name) => normalizeHeader(name).includes("plano de contas")) ??
    null;

  let planAccounts: SpreadsheetPlanAccount[] = [];
  if (planSheetName && book.Sheets[planSheetName]) {
    const planGrid = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[planSheetName]!, {
      header: 1,
      raw: true,
      defval: "",
    });
    planAccounts = parsePlanOfAccountsSheet(planGrid);
  }

  const notes: string[] = [];
  notes.push(`Aba de lançamentos lida: "${entriesSheetName}" (${rows.length} linhas).`);
  if (planSheetName && planAccounts.length > 0) {
    const sanitizedCount = planAccounts.filter((p) => p.natureSanitized).length;
    notes.push(
      `Aba "${planSheetName}" lida com ${planAccounts.length} contas${sanitizedCount > 0 ? ` (${sanitizedCount} com natureza ajustada pela conta superior/grupo)` : ""}.`,
    );
  }
  const closingCount = rows.filter((r) => r.isClosing).length;
  if (closingCount > 0) {
    notes.push(
      `${closingCount} lançamento(s) marcados como Encerramento serão gravados com origem "Encerramento" (mantidos no Diário/Balanço e desconsiderados na DRE/Dashboard).`,
    );
  }

  return {
    fileName,
    fileSha256,
    sheetNames: book.SheetNames,
    entriesSheetName,
    planSheetName,
    rows,
    planAccounts,
    notes,
  };
}

export async function readJournalSpreadsheetFile(file: File): Promise<ParsedJournalWorkbook> {
  const lower = file.name.toLowerCase();
  if (!lower.endsWith(".xlsx") && !lower.endsWith(".xls")) {
    throw new Error("Formato inválido. Selecione uma planilha Excel (.xlsx ou .xls).");
  }
  const buffer = await file.arrayBuffer();
  return parseJournalWorkbookBuffer(buffer, file.name);
}

/**
 * Given a list of target spreadsheet plan accounts to create, collects them plus all missing synthetic ancestors
 * in strict top-down code order (`compareCodes`), skipping any code already present in `existingAccounts`.
 */
export function resolvePlanAccountsToCreate(
  targetPlanAccounts: readonly SpreadsheetPlanAccount[],
  allPlanAccounts: readonly SpreadsheetPlanAccount[],
  existingAccounts: readonly ExistingAccountLike[],
): PlanAccountToCreate[] {
  const existingCodes = new Set(existingAccounts.map((a) => a.code.trim()));
  const planByCode = new Map(allPlanAccounts.map((p) => [p.code.trim(), p]));
  const needed = new Map<string, PlanAccountToCreate>();

  const ensureCode = (code: string, fallbackType: AccountType, fallbackNature: number) => {
    const trimmed = code.trim();
    if (!trimmed || !CODE_RE.test(trimmed)) return;
    if (existingCodes.has(trimmed) || needed.has(trimmed)) return;

    const fromPlan = planByCode.get(trimmed);
    const parentCode = expectedParentCode(trimmed);
    const resolvedNature = fromPlan ? fromPlan.nature : fallbackNature;

    if (parentCode) {
      ensureCode(parentCode, "synthetic", resolvedNature);
    }

    if (fromPlan) {
      needed.set(trimmed, {
        code: fromPlan.code,
        description: fromPlan.description,
        accountType: fromPlan.accountType,
        parentCode,
        level: expectedLevel(fromPlan.code),
        nature: fromPlan.nature,
        currency: fromPlan.accountType === "analytic" ? (fromPlan.currency ?? "BRL") : null,
      });
    } else {
      needed.set(trimmed, {
        code: trimmed,
        description: `Grupo ${trimmed}`,
        accountType: fallbackType,
        parentCode,
        level: expectedLevel(trimmed),
        nature: resolvedNature,
        currency: fallbackType === "analytic" ? "BRL" : null,
      });
    }
  };

  for (const target of targetPlanAccounts) {
    ensureCode(target.code, target.accountType, target.nature);
  }

  return [...needed.values()].sort((a, b) => compareCodes(a.code, b.code));
}

/**
 * Evaluates a parsed workbook against the entity's current chart of accounts, manual mappings,
 * closed period, and already-imported batches. Produces complete preview metrics & validation errors.
 */
export function evaluateJournalSpreadsheetImport(params: {
  workbook: ParsedJournalWorkbook;
  existingAccounts: readonly ExistingAccountLike[];
  manualMappings: Readonly<Record<string, string>>;
  closedUntil: string;
  existingBatches: readonly ExistingJournalImportBatch[];
}): JournalImportEvaluation {
  const { workbook, existingAccounts, manualMappings, closedUntil, existingBatches } = params;

  const existingById = new Map(existingAccounts.map((a) => [a.id, a]));
  const existingByNormName = new Map<string, ExistingAccountLike[]>();
  for (const acc of existingAccounts) {
    const key = normalizeAccountName(acc.description);
    if (!key) continue;
    const list = existingByNormName.get(key) ?? [];
    list.push(acc);
    existingByNormName.set(key, list);
  }

  const planByNormName = new Map<string, SpreadsheetPlanAccount[]>();
  for (const p of workbook.planAccounts) {
    if (!p.normalizedName) continue;
    const list = planByNormName.get(p.normalizedName) ?? [];
    list.push(p);
    planByNormName.set(p.normalizedName, list);
  }

  // Collect distinct referenced account names (normalized) and their usage count
  const refStats = new Map<string, { displayName: string; occurrences: number }>();
  for (const r of workbook.rows) {
    if (r.debitNormalized) {
      const prev = refStats.get(r.debitNormalized);
      if (prev) prev.occurrences += 1;
      else refStats.set(r.debitNormalized, { displayName: r.debitName, occurrences: 1 });
    }
    if (r.creditNormalized) {
      const prev = refStats.get(r.creditNormalized);
      if (prev) prev.occurrences += 1;
      else refStats.set(r.creditNormalized, { displayName: r.creditName, occurrences: 1 });
    }
  }

  const existingCodes = new Set(existingAccounts.map((a) => a.code.trim()));
  const resolutionByNorm = new Map<string, AccountResolutionItem>();
  const creatableMissingAccounts: SpreadsheetPlanAccount[] = [];

  for (const [norm, info] of refStats.entries()) {
    const planCandidates = planByNormName.get(norm) ?? [];
    const analyticPlanCandidates = planCandidates.filter((p) => p.accountType === "analytic");
    const creatablePlan =
      analyticPlanCandidates.length === 1 && !existingCodes.has(analyticPlanCandidates[0]!.code)
        ? analyticPlanCandidates[0]!
        : null;

    const allExisting = existingByNormName.get(norm) ?? [];
    const activeAnalyticExisting = allExisting.filter(
      (a) => a.account_type === "analytic" && a.is_active,
    );

    const manualId = manualMappings[norm];
    if (manualId) {
      const mapped = existingById.get(manualId);
      if (mapped && mapped.account_type === "analytic" && mapped.is_active) {
        resolutionByNorm.set(norm, {
          normalizedName: norm,
          displayName: info.displayName,
          occurrences: info.occurrences,
          status: "mapped",
          resolvedAccount: mapped,
          existingCandidates: activeAnalyticExisting,
          planCandidates: analyticPlanCandidates,
          creatablePlanAccount: creatablePlan,
          message: `Mapeada manualmente para ${mapped.code} · ${mapped.description}.`,
        });
        continue;
      }
    }

    if (activeAnalyticExisting.length === 1) {
      const matched = activeAnalyticExisting[0]!;
      resolutionByNorm.set(norm, {
        normalizedName: norm,
        displayName: info.displayName,
        occurrences: info.occurrences,
        status: "matched",
        resolvedAccount: matched,
        existingCandidates: activeAnalyticExisting,
        planCandidates: analyticPlanCandidates,
        creatablePlanAccount: null,
        message: `Encontrada no plano: ${matched.code} · ${matched.description}.`,
      });
      continue;
    }

    if (activeAnalyticExisting.length > 1) {
      resolutionByNorm.set(norm, {
        normalizedName: norm,
        displayName: info.displayName,
        occurrences: info.occurrences,
        status: "ambiguous",
        resolvedAccount: null,
        existingCandidates: activeAnalyticExisting,
        planCandidates: analyticPlanCandidates,
        creatablePlanAccount: null,
        message: `Nome encontrado em ${activeAnalyticExisting.length} contas analíticas ativas (${activeAnalyticExisting.map((a) => a.code).join(", ")}). Selecione qual conta usar.`,
      });
      continue;
    }

    if (allExisting.length > 0) {
      const first = allExisting[0]!;
      const reason =
        first.account_type !== "analytic"
          ? `A conta "${first.code} · ${first.description}" é sintética e não pode receber lançamentos.`
          : `A conta "${first.code} · ${first.description}" está inativa.`;
      resolutionByNorm.set(norm, {
        normalizedName: norm,
        displayName: info.displayName,
        occurrences: info.occurrences,
        status: "invalid_existing",
        resolvedAccount: null,
        existingCandidates: allExisting,
        planCandidates: analyticPlanCandidates,
        creatablePlanAccount: creatablePlan,
        message: `${reason} Mapeie para uma conta analítica ativa ou crie a partir da planilha.`,
      });
      if (creatablePlan) creatableMissingAccounts.push(creatablePlan);
      continue;
    }

    // Missing from current chart of accounts
    const message = creatablePlan
      ? `Não encontrada no plano atual. Disponível na aba Plano de Contas (${creatablePlan.code}).`
      : analyticPlanCandidates.length > 1
        ? `Não encontrada no plano atual e há ${analyticPlanCandidates.length} contas analíticas com o mesmo nome na planilha (${analyticPlanCandidates.map((p) => p.code).join(", ")}). Crie a desejada ou mapeie manualmente.`
        : "Não encontrada no plano atual nem na aba Plano de Contas da planilha. Mapeie para uma conta existente.";

    resolutionByNorm.set(norm, {
      normalizedName: norm,
      displayName: info.displayName,
      occurrences: info.occurrences,
      status: "missing",
      resolvedAccount: null,
      existingCandidates: [],
      planCandidates: analyticPlanCandidates,
      creatablePlanAccount: creatablePlan,
      message,
    });
    if (creatablePlan) creatableMissingAccounts.push(creatablePlan);
  }

  const accounts = [...resolutionByNorm.values()].sort((a, b) => {
    const rank = (s: AccountResolutionStatus) =>
      s === "ambiguous" || s === "invalid_existing" || s === "missing" ? 0 : 1;
    return rank(a.status) - rank(b.status) || a.displayName.localeCompare(b.displayName, "pt-BR");
  });

  const duplicateBatch =
    existingBatches.find((b) => b.fileSha256 === workbook.fileSha256 && b.status === "confirmed") ??
    null;

  const resumableBatch =
    existingBatches.find(
      (b) =>
        b.fileSha256 === workbook.fileSha256 && (b.status === "importing" || b.status === "failed"),
    ) ?? null;

  let validRowsCount = 0;
  let errorRowsCount = 0;
  let closingRowsCount = 0;
  let closedPeriodRowsCount = 0;
  let dateStart: string | null = null;
  let dateEnd: string | null = null;
  let totalAmountCents = 0;

  const evaluatedRows: EvaluatedJournalRow[] = workbook.rows.map((r) => {
    const errors: string[] = [];

    if (!r.entryDate) {
      errors.push("Data inválida ou vazia.");
    }
    if (r.amountCents === null || r.amountCents <= 0) {
      errors.push("Valor deve ser maior que zero.");
    }

    const debitRes = r.debitNormalized ? resolutionByNorm.get(r.debitNormalized) : undefined;
    const creditRes = r.creditNormalized ? resolutionByNorm.get(r.creditNormalized) : undefined;
    const debitAcc = debitRes?.resolvedAccount ?? null;
    const creditAcc = creditRes?.resolvedAccount ?? null;

    if (!r.debitNormalized) {
      errors.push("Conta de débito vazia.");
    } else if (!debitAcc) {
      errors.push(`Conta de débito não resolvida: "${r.debitName}".`);
    } else if (debitAcc.account_type !== "analytic" || !debitAcc.is_active) {
      errors.push(`Conta de débito "${debitAcc.code}" deve ser analítica e ativa.`);
    }

    if (!r.creditNormalized) {
      errors.push("Conta de crédito vazia.");
    } else if (!creditAcc) {
      errors.push(`Conta de crédito não resolvida: "${r.creditName}".`);
    } else if (creditAcc.account_type !== "analytic" || !creditAcc.is_active) {
      errors.push(`Conta de crédito "${creditAcc.code}" deve ser analítica e ativa.`);
    }

    if (
      (debitAcc && creditAcc && debitAcc.id === creditAcc.id) ||
      (!debitAcc && !creditAcc && r.debitNormalized && r.debitNormalized === r.creditNormalized)
    ) {
      errors.push("Débito e crédito não podem ser a mesma conta.");
    }

    const inClosedPeriod = Boolean(closedUntil && r.entryDate && r.entryDate <= closedUntil);
    if (inClosedPeriod) {
      errors.push(`Data em período encerrado (fechado até ${closedUntil}).`);
      closedPeriodRowsCount += 1;
    }

    if (r.entryDate) {
      if (!dateStart || r.entryDate < dateStart) dateStart = r.entryDate;
      if (!dateEnd || r.entryDate > dateEnd) dateEnd = r.entryDate;
    }
    if (r.isClosing) closingRowsCount += 1;
    if (r.amountCents && r.amountCents > 0) totalAmountCents += r.amountCents;

    const valid = errors.length === 0;
    if (valid) validRowsCount += 1;
    else errorRowsCount += 1;

    return {
      rowIndex: r.rowIndex,
      excelRowNo: r.excelRowNo,
      entryDate: r.entryDate,
      debitName: r.debitName,
      debitNormalized: r.debitNormalized,
      debitAccountId: debitAcc?.id ?? null,
      debitAccountCode: debitAcc?.code ?? null,
      creditName: r.creditName,
      creditNormalized: r.creditNormalized,
      creditAccountId: creditAcc?.id ?? null,
      creditAccountCode: creditAcc?.code ?? null,
      amountCents: r.amountCents,
      description: r.description,
      document: r.document,
      isClosing: r.isClosing,
      inClosedPeriod,
      errors,
      valid,
    };
  });

  const matchedAccountsCount = accounts.filter(
    (a) => a.status === "matched" || a.status === "mapped",
  ).length;
  const unresolvedAccountsCount = accounts.length - matchedAccountsCount;

  const validRows = evaluatedRows.filter((r) => r.valid);
  const canImport =
    validRowsCount > 0 &&
    errorRowsCount === 0 &&
    closedPeriodRowsCount === 0 &&
    unresolvedAccountsCount === 0 &&
    duplicateBatch === null;

  return {
    totalRows: evaluatedRows.length,
    validRowsCount,
    errorRowsCount,
    closingRowsCount,
    closedPeriodRowsCount,
    dateStart,
    dateEnd,
    totalAmountCents,
    accounts,
    matchedAccountsCount,
    unresolvedAccountsCount,
    creatableMissingAccounts,
    duplicateBatch,
    resumableBatch,
    closedUntil,
    rows: evaluatedRows,
    validRows,
    canImport,
  };
}
