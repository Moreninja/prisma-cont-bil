export type AccountType = "synthetic" | "analytic";

export const NATURES = [
  { value: 1, label: "Ativo" },
  { value: 2, label: "Passivo" },
  { value: 3, label: "Patrimônio Líquido" },
  { value: 4, label: "Resultado" },
  { value: 5, label: "Auxiliar" },
] as const;

export function natureLabel(nature: number): string {
  return NATURES.find((n) => n.value === nature)?.label ?? String(nature);
}

export const TYPE_LABEL: Record<AccountType, string> = {
  synthetic: "Sintética",
  analytic: "Analítica",
};

export const CODE_RE = /^\d+(\.\d+)*$/;

export function codeSegments(code: string): string[] {
  return code.split(".");
}
/** The level a code implies: one per segment (1 -> 1, 1.01 -> 2, 1.01.01.02.0001 -> 5). */
export function expectedLevel(code: string): number {
  return codeSegments(code).length;
}
/** The parent a code implies: the code without its last segment. */
export function expectedParentCode(code: string): string | null {
  const segments = codeSegments(code);
  return segments.length > 1 ? segments.slice(0, -1).join(".") : null;
}

export function compareCodes(a: string, b: string): number {
  const sa = codeSegments(a);
  const sb = codeSegments(b);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i];
    const y = sb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const diff = Number(x) - Number(y);
    if (diff !== 0) return diff;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Allowed natures for a top-level code group:
 * - Group 1: Ativo (1)
 * - Group 2: Passivo (2) and Patrimônio Líquido (3) under standard Brazilian CPC charts (e.g. 2.03 PL)
 * - Group 3: Patrimônio Líquido (3, classic 5-group) OR Resultado (4, standard CPC with revenues & expenses)
 * - Group 4: Resultado (4)
 * - Group 5: Auxiliar (5) or Resultado (4)
 * - Group 6: Auxiliar (5) (e.g. Balanço de Abertura / A.R.E.)
 */
export function allowedNaturesForCode(code: string): readonly number[] | null {
  const root = codeSegments(code.trim())[0];
  if (root === "1") return [1];
  if (root === "2") return [2, 3];
  if (root === "3") return [3, 4];
  if (root === "4") return [4];
  if (root === "5") return [5, 4];
  if (root === "6") return [5];
  return null;
}

/**
 * Default expected nature for a group prefix when no entity root overrides it.
 * Note: use allowedNaturesForCode / findInconsistentNatureAccounts when validating real charts,
 * since group 2 allows PL (3) subgroups and group 3 may be Resultado (4) or PL (3).
 */
export function expectedNatureForCode(code: string): number | null {
  const root = codeSegments(code.trim())[0];
  if (root === "1") return 1;
  if (root === "2") return 2;
  if (root === "3") return 3;
  if (root === "4") return 4;
  if (root === "5") return 5;
  if (root === "6") return 5;
  return null;
}

/** Whether a child account may have `childNature` directly under `parent`. */
export function isAllowedChildNature(
  parent: { code: string; nature: number },
  childNature: number,
): boolean {
  if (childNature === parent.nature) return true;
  // Standard Brazilian CPC convention: Patrimônio Líquido (nature 3) is a subgroup directly under root 2 (Passivo, nature 2).
  if (parent.code.trim() === "2" && parent.nature === 2 && childNature === 3) {
    return true;
  }
  return false;
}

export interface InconsistentNatureAccount<
  T = { id: string; code: string; description: string; nature: number; parent_id: string | null },
> {
  account: T;
  currentNature: number;
  expectedNature: number;
  reason: string;
}

function inferCanonicalRootNature(
  rootGroup: string,
  rootAccounts: Map<string, number>,
  accounts: readonly { code: string; nature: number }[],
): number | null {
  const allowed = allowedNaturesForCode(rootGroup);
  if (!allowed) return null;
  const declared = rootAccounts.get(rootGroup);
  if (declared !== undefined && allowed.includes(declared)) {
    return declared;
  }
  if (rootGroup === "3") {
    // Infer from existing group 3 accounts if root 3 is missing or invalid
    const group3 = accounts.filter((a) => codeSegments(a.code.trim())[0] === "3");
    const count4 = group3.filter((a) => a.nature === 4).length;
    const count3 = group3.filter((a) => a.nature === 3).length;
    if (count4 > count3) return 4;
    if (count3 > 0) return 3;
  }
  return allowed[0] ?? null;
}

/** Diagnostic scan of existing accounts without altering any record. */
export function findInconsistentNatureAccounts<
  T extends {
    id: string;
    code: string;
    description: string;
    nature: number;
    parent_id: string | null;
  },
>(accounts: readonly T[]): InconsistentNatureAccount<T>[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const rootAccounts = new Map<string, number>();
  for (const acc of accounts) {
    const segs = codeSegments(acc.code.trim());
    if (segs.length === 1 && segs[0]) {
      rootAccounts.set(segs[0], acc.nature);
    }
  }

  const issues: InconsistentNatureAccount<T>[] = [];
  for (const acc of accounts) {
    const segs = codeSegments(acc.code.trim());
    const rootGroup = segs[0] ?? "";
    const allowed = allowedNaturesForCode(acc.code);
    const canonicalRoot = inferCanonicalRootNature(rootGroup, rootAccounts, accounts);
    const parent = acc.parent_id ? byId.get(acc.parent_id) : undefined;

    if (parent) {
      if (!isAllowedChildNature(parent, acc.nature)) {
        const expected =
          allowed && allowed.includes(parent.nature)
            ? parent.nature
            : (canonicalRoot ?? parent.nature);
        issues.push({
          account: acc,
          currentNature: acc.nature,
          expectedNature: expected,
          reason: `Natureza atual ${natureLabel(acc.nature)} difere da conta superior ${parent.code} (${natureLabel(parent.nature)}); esperada: ${natureLabel(expected)}.`,
        });
        continue;
      }
      // Even when matching parent, flag if nature is completely impossible for the code's root group
      if (allowed && !allowed.includes(acc.nature) && canonicalRoot !== null) {
        issues.push({
          account: acc,
          currentNature: acc.nature,
          expectedNature: canonicalRoot,
          reason: `Código ${acc.code} (grupo ${rootGroup}) está como ${natureLabel(acc.nature)}; esperada: ${natureLabel(canonicalRoot)}.`,
        });
      }
      continue;
    }

    // Root account (or orphan without parent_id)
    if (segs.length === 1 && rootGroup === "2" && acc.nature !== 2) {
      issues.push({
        account: acc,
        currentNature: acc.nature,
        expectedNature: 2,
        reason: `Conta raiz ${acc.code} está como ${natureLabel(acc.nature)}; esperada: ${natureLabel(2)}.`,
      });
      continue;
    }

    if (allowed && !allowed.includes(acc.nature) && canonicalRoot !== null) {
      issues.push({
        account: acc,
        currentNature: acc.nature,
        expectedNature: canonicalRoot,
        reason: `Código ${acc.code} pertence ao grupo ${rootGroup}, incompatível com natureza ${natureLabel(acc.nature)}; esperada: ${natureLabel(canonicalRoot)}.`,
      });
    }
  }
  return issues;
}

export interface StructuralChartAnomaly<
  T = { id: string; code: string; description: string; nature: number; parent_id: string | null },
> {
  account: T;
  parent: T;
  reason: string;
  recommendation: string;
}

const STRUCTURAL_REVENUE_RE = /\b(receita|receitas|faturamento|venda|vendas)\b/i;
const STRUCTURAL_EXPENSE_RE = /\b(despesa|despesas|custo|custos)\b/i;
const STRUCTURAL_DEDUCTION_RE =
  /\b(deduc|devoluc|abatiment|cancelament|imposto sobre venda|tributo sobre venda|desconto concedid|outras deduc)\b/i;

function normalizeForStructuralCheck(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * Separate read-only structural diagnostic for Resultado accounts (nature 4):
 * detects e.g. an Expense subgroup nested under a Revenue parent (like "3.01 Receita Bruta" containing "Despesas Operacionais")
 * or a Revenue subgroup nested under an Expense parent, without mutating any data.
 */
export function findStructuralChartAnomalies<
  T extends {
    id: string;
    code: string;
    description: string;
    nature: number;
    parent_id: string | null;
  },
>(accounts: readonly T[]): StructuralChartAnomaly<T>[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const anomalies: StructuralChartAnomaly<T>[] = [];

  for (const acc of accounts) {
    if (acc.nature !== 4 || !acc.parent_id) continue;
    const parent = byId.get(acc.parent_id);
    if (!parent || parent.nature !== 4) continue;

    const accNorm = normalizeForStructuralCheck(acc.description);
    const parentNorm = normalizeForStructuralCheck(parent.description);

    const parentIsRevenue =
      STRUCTURAL_REVENUE_RE.test(parentNorm) && !STRUCTURAL_EXPENSE_RE.test(parentNorm);
    const parentIsExpense =
      STRUCTURAL_EXPENSE_RE.test(parentNorm) && !STRUCTURAL_REVENUE_RE.test(parentNorm);
    const accIsExpense =
      STRUCTURAL_EXPENSE_RE.test(accNorm) &&
      !STRUCTURAL_REVENUE_RE.test(accNorm) &&
      !STRUCTURAL_DEDUCTION_RE.test(accNorm);
    const accIsRevenue =
      STRUCTURAL_REVENUE_RE.test(accNorm) && !STRUCTURAL_EXPENSE_RE.test(accNorm);

    if (parentIsRevenue && accIsExpense) {
      anomalies.push({
        account: acc,
        parent,
        reason: `Grupo/conta de despesa ou custo ("${acc.code} ${acc.description}") subordinado a uma conta de receita ("${parent.code} ${parent.description}").`,
        recommendation:
          "Recomenda-se criar um grupo irmão separado sob Resultado (ex.: 3.02 Despesas / Custos) e migrar essas contas apenas após sua revisão, para evitar distorção na DRE e no filtro de categorias.",
      });
    } else if (parentIsExpense && accIsRevenue) {
      anomalies.push({
        account: acc,
        parent,
        reason: `Grupo/conta de receita ("${acc.code} ${acc.description}") subordinado a uma conta de despesa ("${parent.code} ${parent.description}").`,
        recommendation:
          "Recomenda-se manter receitas sob um grupo próprio de Receitas no Resultado para evitar distorção na DRE e no filtro de categorias.",
      });
    }
  }

  return anomalies;
}

export interface NewAccountInput {
  code: string;
  description: string;
  accountType: AccountType;
  nature: number;
  currency: string | null;
}
export interface ParentInfo {
  code: string;
  accountType: AccountType;
  nature?: number;
}

/** Rules for an account typed into the form. Returns the problems found; empty means valid. */
export function validateNewAccount(
  input: NewAccountInput,
  parent: ParentInfo | null,
  existingCodes: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  const code = input.code.trim();
  if (!CODE_RE.test(code))
    errors.push("O código deve conter apenas números separados por pontos (ex.: 1.01.01.02.0001).");
  else {
    if (existingCodes.has(code)) errors.push(`O código ${code} já existe nesta entidade.`);
    const impliedParent = expectedParentCode(code);
    if (parent === null && impliedParent !== null)
      errors.push(`Selecione a conta superior ${impliedParent}.`);
    if (parent !== null && impliedParent !== parent.code)
      errors.push(
        `O código deve ser ${parent.code} seguido de um único novo segmento (ex.: ${parent.code}.01).`,
      );
  }
  if (parent !== null && parent.accountType !== "synthetic")
    errors.push("A conta superior deve ser sintética.");
  if (!input.description.trim()) errors.push("Informe a descrição.");
  if (!NATURES.some((n) => n.value === input.nature)) {
    errors.push("Selecione a natureza.");
  } else {
    if (
      parent !== null &&
      parent.nature !== undefined &&
      !isAllowedChildNature({ code: parent.code, nature: parent.nature }, input.nature)
    ) {
      errors.push(
        `A natureza (${natureLabel(input.nature)}) deve ser compatível com a conta superior ${parent.code} (${natureLabel(parent.nature)}).`,
      );
    } else if (CODE_RE.test(code)) {
      const allowed = allowedNaturesForCode(code);
      if (allowed !== null && !allowed.includes(input.nature)) {
        const expectedLabels = allowed.map((n) => natureLabel(n)).join(" ou ");
        errors.push(
          `O código ${code} pertence ao grupo ${codeSegments(code)[0]} (${expectedLabels}), não sendo compatível com natureza ${natureLabel(input.nature)}.`,
        );
      }
    }
  }
  if (input.accountType === "analytic" && !/^[A-Z]{3}$/.test(input.currency ?? ""))
    errors.push("Contas analíticas precisam de uma moeda (ex.: BRL).");
  return errors;
}

/** Next free code under a parent, keeping the width its siblings already use. */
export function suggestNextChildCode(
  parentCode: string | null,
  siblingCodes: readonly string[],
  type: AccountType,
): string {
  const lasts = siblingCodes
    .map((c) => codeSegments(c).at(-1) ?? "")
    .filter((s) => /^\d+$/.test(s));
  const sameWidth =
    type === "analytic" ? lasts.filter((s) => s.length >= 4) : lasts.filter((s) => s.length < 4);
  const pool = sameWidth.length > 0 ? sameWidth : lasts;
  const width = pool[0]?.length ?? (parentCode === null ? 1 : type === "analytic" ? 4 : 2);
  const next = pool.reduce((max, s) => Math.max(max, Number(s)), 0) + 1;
  const segment = String(next).padStart(width, "0");
  return parentCode === null ? segment : `${parentCode}.${segment}`;
}

export interface TreeNode<T> {
  row: T;
  children: TreeNode<T>[];
  depth: number;
}

export function buildTree<T extends { id: string; parent_id: string | null; code: string }>(
  rows: readonly T[],
): TreeNode<T>[] {
  const nodes = new Map<string, TreeNode<T>>();
  for (const row of rows) nodes.set(row.id, { row, children: [], depth: 0 });
  const roots: TreeNode<T>[] = [];
  for (const node of nodes.values()) {
    const parent = node.row.parent_id ? nodes.get(node.row.parent_id) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (list: TreeNode<T>[], depth: number) => {
    list.sort((a, b) => compareCodes(a.row.code, b.row.code));
    for (const n of list) {
      n.depth = depth;
      sort(n.children, depth + 1);
    }
  };
  sort(roots, 0);
  return roots;
}
