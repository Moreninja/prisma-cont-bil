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
  if (!NATURES.some((n) => n.value === input.nature)) errors.push("Selecione a natureza.");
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
