import {
  CODE_RE,
  allowedNaturesForCode,
  compareCodes,
  codeSegments,
  expectedLevel,
  expectedNatureForCode,
  expectedParentCode,
  isAllowedChildNature,
  natureLabel,
  type AccountType,
} from "./accounts";

export interface RawAccountRow {
  /** 1-based position in the source file, for the review screen. */
  line: number;
  code: string;
  description: string;
  type: string;
  currency: string;
  parentCode: string;
  level: string;
  nature: string;
}

export type ChartField =
  "code" | "description" | "type" | "currency" | "parentCode" | "level" | "nature";
export const CHART_FIELDS: { key: ChartField; label: string; required: boolean }[] = [
  { key: "code", label: "Código", required: true },
  { key: "description", label: "Descrição", required: true },
  { key: "type", label: "Tipo (S/A)", required: true },
  { key: "currency", label: "Moeda", required: false },
  { key: "parentCode", label: "Conta superior", required: false },
  { key: "level", label: "Nível", required: false },
  { key: "nature", label: "Natureza", required: true },
];

export type IssueKind =
  | "invalid_code"
  | "missing_description"
  | "duplicate_in_file"
  | "already_exists"
  | "invalid_type"
  | "level_mismatch"
  | "parent_mismatch"
  | "parent_missing"
  | "parent_not_synthetic"
  | "invalid_nature"
  | "nature_mismatch"
  | "missing_currency"
  | "numbering_gap";

/** blocking: cannot be imported as is. choice: the user decides between original and suggested. info: only reported. */
export type Severity = "blocking" | "choice" | "info";
export type Decision = "keep" | "suggest" | "skip";

export interface Issue {
  id: string;
  rowIndex: number;
  code: string;
  kind: IssueKind;
  severity: Severity;
  message: string;
  field?: "level" | "parentCode" | "nature" | "currency" | "type";
  original?: string;
  suggested?: string;
  /** Decisions this issue accepts. Empty for info. */
  options: Decision[];
}

export interface ImportAccount {
  code: string;
  description: string;
  account_type: AccountType;
  parent_code: string | null;
  level: number;
  nature: number;
  currency: string | null;
}

export function normalizeType(value: string): AccountType | null {
  const v = value.trim().toUpperCase();
  if (v === "S" || v.startsWith("SINT")) return "synthetic";
  if (v === "A" || v.startsWith("ANAL")) return "analytic";
  return null;
}

function validNature(value: string): boolean {
  return /^[1-5]$/.test(value.trim());
}

/** Finds every inconsistency without changing anything. `existingCodes` are the codes already in the entity. */
export function analyzeChartImport(
  rows: readonly RawAccountRow[],
  existingCodes: ReadonlySet<string>,
): Issue[] {
  const issues: Issue[] = [];
  const add = (
    rowIndex: number,
    kind: IssueKind,
    severity: Severity,
    message: string,
    options: Decision[],
    extra: Partial<Issue> = {},
  ) => {
    const row = rows[rowIndex];
    issues.push({
      id: `${rowIndex}:${kind}`,
      rowIndex,
      code: row?.code ?? "",
      kind,
      severity,
      message,
      options,
      ...extra,
    });
  };

  const firstByCode = new Map<string, number>();
  rows.forEach((row, i) => {
    const code = row.code.trim();
    if (CODE_RE.test(code) && !firstByCode.has(code)) firstByCode.set(code, i);
  });
  const typeOf = (code: string): AccountType | null => {
    const i = firstByCode.get(code);
    return i === undefined ? null : normalizeType(rows[i]?.type ?? "");
  };
  const childrenOf = new Set<string>();
  for (const code of firstByCode.keys()) {
    const p = expectedParentCode(code);
    if (p) childrenOf.add(p);
  }
  const known = (code: string) => firstByCode.has(code) || existingCodes.has(code);

  rows.forEach((row, i) => {
    const code = row.code.trim();
    if (!CODE_RE.test(code)) {
      add(i, "invalid_code", "blocking", `Linha ${row.line}: código "${row.code}" inválido.`, [
        "skip",
      ]);
      return;
    }
    if (firstByCode.get(code) !== i) {
      add(
        i,
        "duplicate_in_file",
        "blocking",
        `Código ${code} repetido no arquivo (linha ${row.line}).`,
        ["skip"],
      );
      return;
    }
    if (existingCodes.has(code)) {
      add(
        i,
        "already_exists",
        "info",
        `${code} já existe no plano de contas e não será importada novamente.`,
        [],
      );
      return;
    }
    if (!row.description.trim())
      add(i, "missing_description", "blocking", `${code} está sem descrição.`, ["skip"]);

    const type = normalizeType(row.type);
    if (type === null) {
      const suggested = childrenOf.has(code) ? "S" : "A";
      add(
        i,
        "invalid_type",
        "blocking",
        `${code}: tipo "${row.type}" não reconhecido.`,
        ["suggest", "skip"],
        { field: "type", original: row.type, suggested },
      );
    }

    const impliedLevel = expectedLevel(code);
    const level = row.level.trim();
    if (level === "") {
      // absent column: the level implied by the code is used and shown in the preview
    } else if (!/^\d+$/.test(level)) {
      add(
        i,
        "level_mismatch",
        "blocking",
        `${code}: nível "${row.level}" inválido.`,
        ["suggest", "skip"],
        { field: "level", original: row.level, suggested: String(impliedLevel) },
      );
    } else if (Number(level) !== impliedLevel) {
      add(
        i,
        "level_mismatch",
        "choice",
        `${code} está com nível ${level}; pelo código seria nível ${impliedLevel}.`,
        ["keep", "suggest"],
        { field: "level", original: level, suggested: String(impliedLevel) },
      );
    }

    const impliedParent = expectedParentCode(code);
    const parent = row.parentCode.trim();
    let effectiveParent: string | null = parent || impliedParent;
    if (impliedParent === null) {
      // Root accounts: some systems print the group number here; it is not a code of this plan.
      effectiveParent = null;
    } else if (parent !== "" && parent !== impliedParent) {
      if (known(parent)) {
        add(
          i,
          "parent_mismatch",
          "choice",
          `${code} aponta para a conta superior ${parent}; pelo código seria ${impliedParent}.`,
          ["keep", "suggest"],
          { field: "parentCode", original: parent, suggested: impliedParent },
        );
      } else {
        effectiveParent = impliedParent;
        add(
          i,
          "parent_missing",
          "blocking",
          `${code} aponta para a conta superior ${parent}, que não existe.`,
          known(impliedParent) ? ["suggest", "skip"] : ["skip"],
          { field: "parentCode", original: parent, suggested: impliedParent },
        );
      }
    } else if (!known(impliedParent)) {
      add(
        i,
        "parent_missing",
        "blocking",
        `${code}: a conta superior ${impliedParent} não existe no arquivo nem no plano atual.`,
        ["skip"],
      );
    }
    if (effectiveParent !== null && typeOf(effectiveParent) === "analytic") {
      add(
        i,
        "parent_not_synthetic",
        "blocking",
        `${code}: a conta superior ${effectiveParent} é analítica e não pode ter subordinadas.`,
        ["skip"],
      );
    }

    const parentIndex = impliedParent ? firstByCode.get(impliedParent) : undefined;
    const parentNature = parentIndex === undefined ? "" : (rows[parentIndex]?.nature.trim() ?? "");
    const expectedByGroup = expectedNatureForCode(code);
    const allowedByGroup = allowedNaturesForCode(code);
    if (!validNature(row.nature)) {
      const suggested = validNature(parentNature)
        ? parentNature
        : expectedByGroup !== null
          ? String(expectedByGroup)
          : undefined;
      add(
        i,
        "invalid_nature",
        "blocking",
        `${code} está com natureza "${row.nature.trim()}"${suggested ? `; esperado ${suggested} (${natureLabel(Number(suggested))})` : ""}.`,
        suggested ? ["suggest", "skip"] : ["skip"],
        { field: "nature", original: row.nature.trim(), ...(suggested ? { suggested } : {}) },
      );
    } else {
      const rowNatureNum = Number(row.nature.trim());
      if (
        impliedParent &&
        validNature(parentNature) &&
        !isAllowedChildNature({ code: impliedParent, nature: Number(parentNature) }, rowNatureNum)
      ) {
        add(
          i,
          "nature_mismatch",
          "blocking",
          `${code} está com natureza ${natureLabel(rowNatureNum)}, diferente da conta superior ${impliedParent} (${natureLabel(Number(parentNature))}).`,
          ["suggest", "skip"],
          { field: "nature", original: row.nature.trim(), suggested: parentNature },
        );
      } else if (allowedByGroup !== null && !allowedByGroup.includes(rowNatureNum)) {
        const fallbackExpected = allowedByGroup[0] ?? expectedByGroup ?? 1;
        add(
          i,
          "nature_mismatch",
          "blocking",
          `${code} pertence ao grupo ${codeSegments(code)[0]} (${allowedByGroup.map((n) => natureLabel(n)).join(" ou ")}), mas está com natureza ${natureLabel(rowNatureNum)}.`,
          ["suggest", "skip"],
          { field: "nature", original: row.nature.trim(), suggested: String(fallbackExpected) },
        );
      }
    }

    if (type === "analytic" && !/^[A-Za-z]{3}$/.test(row.currency.trim())) {
      add(
        i,
        "missing_currency",
        "choice",
        `${code} é analítica e está sem moeda.`,
        ["keep", "suggest"],
        { field: "currency", original: row.currency.trim(), suggested: "BRL" },
      );
    }
  });

  // Numbering gaps are only reported.
  const siblings = new Map<string, { code: string; index: number }[]>();
  for (const [code, index] of firstByCode) {
    const key = expectedParentCode(code) ?? "";
    const list = siblings.get(key) ?? [];
    list.push({ code, index });
    siblings.set(key, list);
  }
  for (const [parent, list] of siblings) {
    if (parent === "") continue;
    for (const width of new Set(list.map((s) => (codeSegments(s.code).at(-1) ?? "").length))) {
      const group = list
        .filter((s) => (codeSegments(s.code).at(-1) ?? "").length === width)
        .sort((a, b) => compareCodes(a.code, b.code));
      const numbers = group.map((s) => Number(codeSegments(s.code).at(-1)));
      const missing: string[] = [];
      const last = numbers.at(-1) ?? 0;
      for (let n = 1; n < last; n++)
        if (!numbers.includes(n)) missing.push(`${parent}.${String(n).padStart(width, "0")}`);
      const first = group[0];
      if (missing.length > 0 && first) {
        const shown =
          missing.slice(0, 6).join(", ") +
          (missing.length > 6 ? ` e mais ${missing.length - 6}` : "");
        issues.push({
          id: `${first.index}:numbering_gap:${width}`,
          rowIndex: first.index,
          code: parent,
          kind: "numbering_gap",
          severity: "info",
          message: `Salto de numeração em ${parent}: não há ${shown}.`,
          options: [],
        });
      }
    }
  }
  return issues;
}

export interface ResolvedImport {
  accounts: ImportAccount[];
  /** Issues that still need a decision. */
  pending: Issue[];
  /** Codes left out, with the reason. */
  skipped: { code: string; reason: string }[];
}

/** Applies the user's decisions. Nothing is corrected unless a decision says so. */
export function resolveChartImport(
  rows: readonly RawAccountRow[],
  issues: readonly Issue[],
  decisions: Readonly<Record<string, Decision>>,
  existingCodes: ReadonlySet<string>,
): ResolvedImport {
  const pending: Issue[] = [];
  const skipped: { code: string; reason: string }[] = [];
  const byRow = new Map<number, Issue[]>();
  for (const issue of issues) {
    if (issue.kind === "numbering_gap") continue;
    const list = byRow.get(issue.rowIndex) ?? [];
    list.push(issue);
    byRow.set(issue.rowIndex, list);
  }

  const candidates: ImportAccount[] = [];
  rows.forEach((row, i) => {
    const rowIssues = byRow.get(i) ?? [];
    if (rowIssues.some((x) => x.kind === "already_exists")) {
      skipped.push({ code: row.code.trim(), reason: "já existe no plano de contas" });
      return;
    }
    const value = {
      type: row.type,
      level: row.level.trim(),
      parentCode: row.parentCode.trim(),
      nature: row.nature.trim(),
      currency: row.currency.trim(),
    };
    let skip = false;
    let waiting = false;
    for (const issue of rowIssues) {
      if (issue.options.length === 0) continue;
      const decision = decisions[issue.id];
      if (!decision || !issue.options.includes(decision)) {
        pending.push(issue);
        waiting = true;
      } else if (decision === "skip") skip = true;
      else if (decision === "suggest" && issue.field && issue.suggested !== undefined)
        value[issue.field] = issue.suggested;
    }
    if (skip) {
      skipped.push({
        code: row.code.trim() || `linha ${row.line}`,
        reason: "deixada de fora por você",
      });
      return;
    }
    if (waiting) return;
    const code = row.code.trim();
    const type = normalizeType(value.type);
    if (type === null) return;
    const implied = expectedParentCode(code);
    candidates.push({
      code,
      description: row.description.trim(),
      account_type: type,
      parent_code: implied === null ? null : value.parentCode || implied,
      level: value.level === "" ? expectedLevel(code) : Number(value.level),
      nature: Number(value.nature),
      currency: /^[A-Za-z]{3}$/.test(value.currency) ? value.currency.toUpperCase() : null,
    });
  });

  // An account whose parent is not going in cannot go in either.
  let accounts = candidates;
  for (;;) {
    const codes = new Set(accounts.map((a) => a.code));
    const next = accounts.filter(
      (a) => a.parent_code === null || codes.has(a.parent_code) || existingCodes.has(a.parent_code),
    );
    if (next.length === accounts.length) break;
    const kept = new Set(next.map((a) => a.code));
    for (const a of accounts)
      if (!kept.has(a.code))
        skipped.push({
          code: a.code,
          reason: `a conta superior ${a.parent_code ?? ""} não será importada`,
        });
    accounts = next;
  }
  accounts.sort((a, b) => compareCodes(a.code, b.code));
  return { accounts, pending, skipped };
}

// ---------- reading files into a grid ----------

export function parseDelimited(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const sample = clean.split(/\r?\n/).slice(0, 10).join("\n");
  const delimiter =
    [";", "\t", ","].map((d) => ({ d, n: sample.split(d).length })).sort((a, b) => b.n - a.n)[0]
      ?.d ?? ";";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(cell.trim());
      cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

function plain(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** True when the first row looks like column titles rather than an account. */
export function looksLikeHeader(grid: readonly string[][]): boolean {
  const first = grid[0];
  if (!first) return false;
  return !first.some((c) => CODE_RE.test(c.trim()) && c.trim() !== "");
}

/** Guesses which column holds each field, from the titles when there are any and from the contents otherwise. */
export function guessMapping(
  grid: readonly string[][],
  hasHeader: boolean,
): Partial<Record<ChartField, number>> {
  const mapping: Partial<Record<ChartField, number>> = {};
  const header = hasHeader ? (grid[0] ?? []).map(plain) : [];
  const body = (hasHeader ? grid.slice(1) : grid).slice(0, 200);
  const width = Math.max(0, ...grid.map((r) => r.length));
  const titles: [ChartField, RegExp][] = [
    ["parentCode", /superior|pai|parent/],
    ["code", /^cod|codigo|code/],
    ["description", /descri|nome|name/],
    ["type", /^tip|tipo|type/],
    ["currency", /moeda|currency/],
    ["level", /nivel|level/],
    ["nature", /natureza|nature/],
  ];
  header.forEach((title, col) => {
    for (const [field, re] of titles) {
      if (mapping[field] === undefined && re.test(title) && !Object.values(mapping).includes(col)) {
        mapping[field] = col;
        break;
      }
    }
  });

  const share = (col: number, test: (v: string) => boolean) => {
    const values = body.map((r) => (r[col] ?? "").trim()).filter((v) => v !== "");
    return values.length === 0 ? 0 : values.filter(test).length / values.length;
  };
  const free = () =>
    Array.from({ length: width }, (_, c) => c).filter((c) => !Object.values(mapping).includes(c));
  const pick = (field: ChartField, test: (v: string) => boolean, min = 0.8) => {
    if (mapping[field] !== undefined) return;
    const col = free().find((c) => share(c, test) >= min);
    if (col !== undefined) mapping[field] = col;
  };
  pick("code", (v) => CODE_RE.test(v) && body.length > 0);
  pick("type", (v) => normalizeType(v) !== null);
  pick("currency", (v) => /^[A-Z]{3}$/.test(v));
  pick("parentCode", (v) => CODE_RE.test(v));
  pick("level", (v) => /^\d{1,2}$/.test(v));
  pick("nature", (v) => /^\d$/.test(v));
  pick("description", (v) => /[A-Za-zÀ-ÿ]{2}/.test(v), 0.6);
  return mapping;
}

export function gridToRows(
  grid: readonly string[][],
  hasHeader: boolean,
  mapping: Partial<Record<ChartField, number>>,
): RawAccountRow[] {
  const cell = (row: readonly string[], field: ChartField) => {
    const col = mapping[field];
    return col === undefined ? "" : (row[col] ?? "").trim();
  };
  const out: RawAccountRow[] = [];
  grid.forEach((row, i) => {
    if (hasHeader && i === 0) return;
    if (row.every((c) => c.trim() === "")) return;
    out.push({
      line: i + 1,
      code: cell(row, "code"),
      description: cell(row, "description"),
      type: cell(row, "type"),
      currency: cell(row, "currency"),
      parentCode: cell(row, "parentCode"),
      level: cell(row, "level"),
      nature: cell(row, "nature"),
    });
  });
  return out;
}
