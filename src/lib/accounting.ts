import { cents } from "./posting";
import { normalizeText } from "./format";

export interface RuleLike {
  id: string;
  name: string;
  priority: number;
  is_active: boolean;
  match_type: "contains" | "starts_with" | "equals";
  pattern: string | null;
  institution_name: string | null;
  bank_account_id: string | null;
  direction: "in" | "out" | null;
  min_amount: number | null;
  max_amount: number | null;
  set_contact_id: string | null;
  set_category_id: string | null;
  set_reference: string | null;
}

export interface BankAccountLike {
  id: string;
  institution_name: string;
  name: string;
  ledger_account_id: string;
  currency: string;
}

export interface CategoryLike {
  id: string;
  name: string;
  ledger_account_id: string;
  is_active: boolean;
}

export interface ChartAccountLike {
  id: string;
  code: string;
  description: string;
  account_type: "synthetic" | "analytic";
  is_active: boolean;
}

export interface FinancialTxnLike {
  id: string;
  bank_account_id: string;
  txn_date: string;
  competence_date: string;
  description: string;
  contact_id: string | null;
  category_id: string | null;
  reference: string | null;
  amount: number;
  currency: string;
  classification_status: "pending" | "partial" | "classified" | "review" | "ignored";
  accounting_status: "pending" | "posted";
  is_transfer: boolean;
  has_splits: boolean;
}

export interface FinancialSplitLike {
  id?: string;
  category_id: string;
  contact_id: string | null;
  reference: string | null;
  amount: number;
}

export interface DraftJournalLine {
  account_id: string;
  debit: number;
  credit: number;
  memo: string | null;
  contact_id: string | null;
  currency: string | null;
}

export interface TransferSuggestion {
  outgoing: FinancialTxnLike;
  incoming: FinancialTxnLike;
  amount: number;
  daysDiff: number;
}

function toCents(n: number): number {
  return cents(n);
}

function fromCents(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

function parseYmdUtcMs(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function matchesClassificationRule(
  rule: RuleLike,
  txn: Pick<FinancialTxnLike, "bank_account_id" | "description" | "reference" | "amount">,
  bankAccount: Pick<BankAccountLike, "institution_name"> | null,
): boolean {
  if (!rule.is_active) return false;
  if (!rule.set_category_id && !rule.set_contact_id && !rule.set_reference) return false;

  if (rule.bank_account_id && rule.bank_account_id !== txn.bank_account_id) return false;

  if (rule.institution_name) {
    const targetInst = normalizeText(rule.institution_name);
    const bankInst = normalizeText(bankAccount?.institution_name ?? "");
    if (!bankInst.includes(targetInst)) return false;
  }

  const direction: "in" | "out" = txn.amount >= 0 ? "in" : "out";
  if (rule.direction && rule.direction !== direction) return false;

  const absAmount = Math.abs(txn.amount);
  if (rule.min_amount !== null && absAmount < rule.min_amount) return false;
  if (rule.max_amount !== null && absAmount > rule.max_amount) return false;

  if (rule.pattern && rule.pattern.trim().length > 0) {
    const needle = normalizeText(rule.pattern);
    const hay = normalizeText(`${txn.description} ${txn.reference ?? ""}`);
    if (!needle) return false;
    if (rule.match_type === "contains" && !hay.includes(needle)) return false;
    if (rule.match_type === "starts_with" && !hay.startsWith(needle)) return false;
    if (rule.match_type === "equals" && normalizeText(txn.description) !== needle) return false;
  }

  return true;
}

export interface CompiledClassificationRule<T extends RuleLike = RuleLike> {
  rule: T;
  normalizedPattern: string | null;
  normalizedInstitution: string | null;
}

/**
 * Sorts and pre-normalizes classification rules once so evaluating hundreds of
 * pending statement rows runs in microseconds with zero redundant sorting or
 * diacritic normalization.
 */
export function compileClassificationRules<T extends RuleLike>(
  rules: readonly T[],
  options?: {
    includeInactive?: boolean | undefined;
    bankAccount?: Pick<BankAccountLike, "id" | "institution_name"> | null | undefined;
  },
): CompiledClassificationRule<T>[] {
  const includeInactive = options?.includeInactive ?? false;
  const bankId = options?.bankAccount?.id ?? null;
  const normalizedBankInst = options?.bankAccount
    ? normalizeText(options.bankAccount.institution_name)
    : null;

  const ordered = [...rules]
    .filter((r) => {
      if (!includeInactive && !r.is_active) return false;
      if (!r.set_category_id && !r.set_contact_id && !r.set_reference) return false;
      if (bankId && r.bank_account_id && r.bank_account_id !== bankId) return false;
      if (normalizedBankInst !== null && r.institution_name) {
        const targetInst = normalizeText(r.institution_name);
        if (!normalizedBankInst.includes(targetInst)) return false;
      }
      return true;
    })
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name, "pt-BR"));

  return ordered.map((rule) => {
    const rawPattern = rule.pattern && rule.pattern.trim().length > 0 ? rule.pattern : null;
    const normalizedPattern = rawPattern ? normalizeText(rawPattern) : null;
    const normalizedInstitution = rule.institution_name
      ? normalizeText(rule.institution_name)
      : null;
    return {
      rule,
      normalizedPattern,
      normalizedInstitution,
    };
  });
}

export function findCompiledMatchingRule<T extends RuleLike>(
  compiledRules: readonly CompiledClassificationRule<T>[],
  txn: Pick<FinancialTxnLike, "bank_account_id" | "description" | "reference" | "amount">,
  normalizedBankInst: string | null,
): T | null {
  if (compiledRules.length === 0) return null;

  const direction: "in" | "out" = txn.amount >= 0 ? "in" : "out";
  const absAmount = Math.abs(txn.amount);
  let normalizedHay: string | null = null;
  let normalizedDesc: string | null = null;

  for (const entry of compiledRules) {
    const { rule, normalizedPattern, normalizedInstitution } = entry;
    if (rule.bank_account_id && rule.bank_account_id !== txn.bank_account_id) continue;
    if (normalizedInstitution !== null) {
      if (!(normalizedBankInst ?? "").includes(normalizedInstitution)) continue;
    }
    if (rule.direction && rule.direction !== direction) continue;
    if (rule.min_amount !== null && absAmount < rule.min_amount) continue;
    if (rule.max_amount !== null && absAmount > rule.max_amount) continue;

    if (rule.pattern && rule.pattern.trim().length > 0) {
      if (!normalizedPattern) continue;
      if (rule.match_type === "equals") {
        if (normalizedDesc === null) normalizedDesc = normalizeText(txn.description);
        if (normalizedDesc !== normalizedPattern) continue;
      } else {
        if (normalizedHay === null) {
          normalizedHay = normalizeText(`${txn.description} ${txn.reference ?? ""}`);
        }
        if (rule.match_type === "contains" && !normalizedHay.includes(normalizedPattern)) continue;
        if (rule.match_type === "starts_with" && !normalizedHay.startsWith(normalizedPattern))
          continue;
      }
    }

    return rule;
  }

  return null;
}

export function findMatchingRule<T extends RuleLike>(
  rules: readonly T[],
  txn: Pick<FinancialTxnLike, "bank_account_id" | "description" | "reference" | "amount">,
  bankAccount: Pick<BankAccountLike, "institution_name"> | null,
): T | null {
  const compiled = compileClassificationRules(rules);
  const normalizedBankInst = bankAccount ? normalizeText(bankAccount.institution_name) : null;
  return findCompiledMatchingRule(compiled, txn, normalizedBankInst);
}

export function detectTransferPairs<T extends FinancialTxnLike>(
  transactions: readonly T[],
  maxDaysDiff = 2,
): Array<{ outgoing: T; incoming: T; amount: number; daysDiff: number }> {
  const eligible = transactions.filter(
    (t) =>
      t.accounting_status === "pending" &&
      t.classification_status !== "ignored" &&
      !t.is_transfer &&
      !t.has_splits &&
      toCents(Math.abs(t.amount)) > 0,
  );

  const outs = eligible.filter((t) => t.amount < 0);
  const ins = eligible.filter((t) => t.amount > 0);

  const candidates: Array<{ outgoing: T; incoming: T; amount: number; daysDiff: number }> = [];
  for (const outTxn of outs) {
    const outCents = toCents(Math.abs(outTxn.amount));
    const outMs = parseYmdUtcMs(outTxn.txn_date);
    for (const inTxn of ins) {
      if (outTxn.bank_account_id === inTxn.bank_account_id) continue;
      if (outTxn.currency !== inTxn.currency) continue;
      if (toCents(Math.abs(inTxn.amount)) !== outCents) continue;
      const diffDays = Math.abs(parseYmdUtcMs(inTxn.txn_date) - outMs) / 86_400_000;
      if (diffDays <= maxDaysDiff) {
        candidates.push({
          outgoing: outTxn,
          incoming: inTxn,
          amount: fromCents(outCents),
          daysDiff: Math.round(diffDays),
        });
      }
    }
  }

  candidates.sort(
    (a, b) => a.daysDiff - b.daysDiff || a.outgoing.txn_date.localeCompare(b.outgoing.txn_date),
  );

  const used = new Set<string>();
  const matched: Array<{ outgoing: T; incoming: T; amount: number; daysDiff: number }> = [];
  for (const cand of candidates) {
    if (used.has(cand.outgoing.id) || used.has(cand.incoming.id)) continue;
    used.add(cand.outgoing.id);
    used.add(cand.incoming.id);
    matched.push(cand);
  }
  return matched;
}

export function validateSplits(
  transactionAmount: number,
  splits: readonly FinancialSplitLike[],
): {
  valid: boolean;
  target: number;
  allocated: number;
  remaining: number;
  error: string | null;
} {
  const targetCents = toCents(Math.abs(transactionAmount));
  let allocatedCents = 0;

  for (const s of splits) {
    if (!s.category_id) {
      return {
        valid: false,
        target: fromCents(targetCents),
        allocated: fromCents(allocatedCents),
        remaining: fromCents(targetCents - allocatedCents),
        error: "Todas as linhas do rateio precisam de uma categoria.",
      };
    }
    const c = toCents(s.amount);
    if (c <= 0) {
      return {
        valid: false,
        target: fromCents(targetCents),
        allocated: fromCents(allocatedCents),
        remaining: fromCents(targetCents - allocatedCents),
        error: "Cada linha do rateio deve ter valor positivo.",
      };
    }
    allocatedCents += c;
  }

  const remainingCents = targetCents - allocatedCents;
  if (splits.length < 2) {
    return {
      valid: false,
      target: fromCents(targetCents),
      allocated: fromCents(allocatedCents),
      remaining: fromCents(remainingCents),
      error: "Informe pelo menos duas linhas para ratear a movimentação.",
    };
  }
  if (remainingCents !== 0) {
    return {
      valid: false,
      target: fromCents(targetCents),
      allocated: fromCents(allocatedCents),
      remaining: fromCents(remainingCents),
      error: "A soma das linhas do rateio deve ser exatamente igual ao valor da movimentação.",
    };
  }

  return {
    valid: true,
    target: fromCents(targetCents),
    allocated: fromCents(allocatedCents),
    remaining: 0,
    error: null,
  };
}

export function buildFinancialJournalLines(params: {
  txn: FinancialTxnLike;
  bankAccount: BankAccountLike;
  categoriesById: Map<string, CategoryLike>;
  accountsById: Map<string, ChartAccountLike>;
  splits: readonly FinancialSplitLike[];
}): { lines: DraftJournalLine[]; totalDebit: number; totalCredit: number } {
  const { txn, bankAccount, categoriesById, accountsById, splits } = params;
  const absCents = toCents(Math.abs(txn.amount));
  if (absCents <= 0) {
    throw new Error("Movimentação com valor zerado não pode ser contabilizada.");
  }

  const bankLedger = accountsById.get(bankAccount.ledger_account_id);
  if (!bankLedger || bankLedger.account_type !== "analytic" || !bankLedger.is_active) {
    throw new Error(
      `A conta contábil vinculada ao banco "${bankAccount.name}" precisa ser analítica e ativa.`,
    );
  }

  const isInflow = txn.amount > 0;
  const totalAmount = fromCents(absCents);
  const memoBase = (txn.reference || txn.description).slice(0, 240);

  const lines: DraftJournalLine[] = [
    {
      account_id: bankLedger.id,
      debit: isInflow ? totalAmount : 0,
      credit: isInflow ? 0 : totalAmount,
      memo: memoBase,
      contact_id: txn.contact_id,
      currency: txn.currency,
    },
  ];

  if (txn.has_splits && splits.length > 0) {
    const check = validateSplits(txn.amount, splits);
    if (!check.valid) throw new Error(check.error ?? "Rateio inválido.");
    for (const s of splits) {
      const cat = categoriesById.get(s.category_id);
      if (!cat) throw new Error("Categoria do rateio não encontrada.");
      const ledger = accountsById.get(cat.ledger_account_id);
      if (!ledger || ledger.account_type !== "analytic" || !ledger.is_active) {
        throw new Error(
          `A conta contábil da categoria "${cat.name}" precisa ser analítica e ativa.`,
        );
      }
      const amt = fromCents(toCents(s.amount));
      lines.push({
        account_id: ledger.id,
        debit: isInflow ? 0 : amt,
        credit: isInflow ? amt : 0,
        memo: (s.reference || txn.reference || txn.description).slice(0, 240),
        contact_id: s.contact_id ?? txn.contact_id,
        currency: txn.currency,
      });
    }
  } else {
    if (!txn.category_id) {
      throw new Error("Movimentação sem categoria financeira definida.");
    }
    const cat = categoriesById.get(txn.category_id);
    if (!cat) throw new Error("Categoria financeira não encontrada.");
    const ledger = accountsById.get(cat.ledger_account_id);
    if (!ledger || ledger.account_type !== "analytic" || !ledger.is_active) {
      throw new Error(`A conta contábil da categoria "${cat.name}" precisa ser analítica e ativa.`);
    }
    lines.push({
      account_id: ledger.id,
      debit: isInflow ? 0 : totalAmount,
      credit: isInflow ? totalAmount : 0,
      memo: memoBase,
      contact_id: txn.contact_id,
      currency: txn.currency,
    });
  }

  return { lines, totalDebit: totalAmount, totalCredit: totalAmount };
}

export function buildTransferJournalLines(params: {
  outgoing: FinancialTxnLike;
  incoming: FinancialTxnLike;
  outgoingBank: BankAccountLike;
  incomingBank: BankAccountLike;
  accountsById: Map<string, ChartAccountLike>;
}): { lines: DraftJournalLine[]; totalDebit: number; totalCredit: number; description: string } {
  const { outgoing, incoming, outgoingBank, incomingBank, accountsById } = params;
  const outCents = toCents(Math.abs(outgoing.amount));
  const inCents = toCents(Math.abs(incoming.amount));
  if (outCents <= 0 || outCents !== inCents) {
    throw new Error("Os valores de saída e entrada da transferência devem ser idênticos.");
  }

  const outLedger = accountsById.get(outgoingBank.ledger_account_id);
  const inLedger = accountsById.get(incomingBank.ledger_account_id);
  if (!outLedger || outLedger.account_type !== "analytic" || !outLedger.is_active) {
    throw new Error(
      `A conta contábil do banco de origem "${outgoingBank.name}" precisa ser analítica e ativa.`,
    );
  }
  if (!inLedger || inLedger.account_type !== "analytic" || !inLedger.is_active) {
    throw new Error(
      `A conta contábil do banco de destino "${incomingBank.name}" precisa ser analítica e ativa.`,
    );
  }

  const amount = fromCents(outCents);
  const description =
    `Transferência entre contas: ${outgoingBank.institution_name} (${outgoingBank.name}) → ${incomingBank.institution_name} (${incomingBank.name})`.slice(
      0,
      300,
    );

  return {
    description,
    totalDebit: amount,
    totalCredit: amount,
    lines: [
      {
        account_id: inLedger.id,
        debit: amount,
        credit: 0,
        memo: `Entrada de ${outgoingBank.institution_name} · ${outgoingBank.name}`.slice(0, 240),
        contact_id: null,
        currency: incoming.currency,
      },
      {
        account_id: outLedger.id,
        debit: 0,
        credit: amount,
        memo: `Saída para ${incomingBank.institution_name} · ${incomingBank.name}`.slice(0, 240),
        contact_id: null,
        currency: outgoing.currency,
      },
    ],
  };
}

export function validateJournalEntryLines(
  lines: readonly DraftJournalLine[],
  accountsById: Map<string, ChartAccountLike>,
): { valid: boolean; totalDebit: number; totalCredit: number; diff: number; error: string | null } {
  if (lines.length < 2) {
    return {
      valid: false,
      totalDebit: 0,
      totalCredit: 0,
      diff: 0,
      error: "Um lançamento contábil precisa ter pelo menos duas partidas (débito e crédito).",
    };
  }

  let debitCents = 0;
  let creditCents = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const acc = accountsById.get(line.account_id);
    if (!acc) {
      return {
        valid: false,
        totalDebit: fromCents(debitCents),
        totalCredit: fromCents(creditCents),
        diff: fromCents(debitCents - creditCents),
        error: `Partida ${i + 1}: selecione uma conta contábil válida.`,
      };
    }
    if (acc.account_type !== "analytic") {
      return {
        valid: false,
        totalDebit: fromCents(debitCents),
        totalCredit: fromCents(creditCents),
        diff: fromCents(debitCents - creditCents),
        error: `Partida ${i + 1}: a conta "${acc.code} ${acc.description}" é sintética. Somente contas analíticas aceitam partidas.`,
      };
    }
    if (!acc.is_active) {
      return {
        valid: false,
        totalDebit: fromCents(debitCents),
        totalCredit: fromCents(creditCents),
        diff: fromCents(debitCents - creditCents),
        error: `Partida ${i + 1}: a conta "${acc.code} ${acc.description}" está inativa.`,
      };
    }
    const d = toCents(line.debit);
    const c = toCents(line.credit);
    if (d < 0 || c < 0) {
      return {
        valid: false,
        totalDebit: fromCents(debitCents),
        totalCredit: fromCents(creditCents),
        diff: fromCents(debitCents - creditCents),
        error: `Partida ${i + 1}: valores de débito e crédito não podem ser negativos.`,
      };
    }
    if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
      return {
        valid: false,
        totalDebit: fromCents(debitCents),
        totalCredit: fromCents(creditCents),
        diff: fromCents(debitCents - creditCents),
        error: `Partida ${i + 1}: preencha somente Débito ou somente Crédito (valor maior que zero).`,
      };
    }
    debitCents += d;
    creditCents += c;
  }

  const diffCents = debitCents - creditCents;
  if (debitCents <= 0 || diffCents !== 0) {
    return {
      valid: false,
      totalDebit: fromCents(debitCents),
      totalCredit: fromCents(creditCents),
      diff: fromCents(diffCents),
      error: "Lançamento desequilibrado: a soma dos débitos deve ser igual à soma dos créditos.",
    };
  }

  return {
    valid: true,
    totalDebit: fromCents(debitCents),
    totalCredit: fromCents(creditCents),
    diff: 0,
    error: null,
  };
}

export function buildReversalLines(lines: readonly DraftJournalLine[]): DraftJournalLine[] {
  return lines.map((line) => ({
    account_id: line.account_id,
    debit: line.credit,
    credit: line.debit,
    memo: line.memo ? `Estorno: ${line.memo}`.slice(0, 240) : "Estorno de lançamento",
    contact_id: line.contact_id,
    currency: line.currency,
  }));
}

export interface JournalLineLike {
  id: string;
  line_no: number;
  account_id: string;
  debit: number;
  credit: number;
  memo: string | null;
  currency: string | null;
}

export interface JournalDisplayRow {
  key: string;
  debitAccountId: string | null;
  creditAccountId: string | null;
  debitShared: boolean;
  creditShared: boolean;
  amount: number;
  currency: string | null;
  side: "paired" | "debit" | "credit";
  categoryName: string | null;
  reference: string | null;
}

function matchSplitForLine(
  line: JournalLineLike,
  lineAmount: number,
  index: number,
  splits: readonly FinancialSplitLike[],
  usedSplitIndices: Set<number>,
  categoriesById: Map<string, CategoryLike>,
): FinancialSplitLike | null {
  if (splits.length === 0) return null;
  const lineCents = toCents(lineAmount);

  const direct = splits[index];
  if (direct && !usedSplitIndices.has(index)) {
    const directCat = categoriesById.get(direct.category_id);
    if (directCat?.ledger_account_id === line.account_id && toCents(direct.amount) === lineCents) {
      usedSplitIndices.add(index);
      return direct;
    }
  }

  for (let i = 0; i < splits.length; i++) {
    if (usedSplitIndices.has(i)) continue;
    const candidate = splits[i]!;
    const cat = categoriesById.get(candidate.category_id);
    if (cat?.ledger_account_id === line.account_id && toCents(candidate.amount) === lineCents) {
      usedSplitIndices.add(i);
      return candidate;
    }
  }

  for (let i = 0; i < splits.length; i++) {
    if (usedSplitIndices.has(i)) continue;
    const candidate = splits[i]!;
    const cat = categoriesById.get(candidate.category_id);
    if (cat?.ledger_account_id === line.account_id) {
      usedSplitIndices.add(i);
      return candidate;
    }
  }

  return null;
}

function pickRowReference(params: {
  primaryMemo: string | null;
  secondaryMemo: string | null;
  linkedTxn: Pick<FinancialTxnLike, "reference" | "description"> | null;
  matchedSplit: FinancialSplitLike | null;
}): string | null {
  const { primaryMemo, secondaryMemo, linkedTxn, matchedSplit } = params;
  if (matchedSplit?.reference?.trim()) return matchedSplit.reference.trim();
  if (linkedTxn?.reference?.trim()) return linkedTxn.reference.trim();

  if (linkedTxn) {
    // Avoid repeating the exact bank description in the Reference column when no reference was set.
    const descNorm = normalizeText(linkedTxn.description);
    for (const m of [primaryMemo, secondaryMemo]) {
      const trimmed = m?.trim();
      if (trimmed && normalizeText(trimmed) !== descNorm) {
        return trimmed;
      }
    }
    return null;
  }

  const m1 = primaryMemo?.trim();
  if (m1) return m1;
  const m2 = secondaryMemo?.trim();
  if (m2) return m2;
  return null;
}

export function buildJournalEntryDisplayRows(params: {
  origin: "manual" | "financial" | "transfer" | "opening" | "closing" | "adjustment" | "reversal";
  lines: readonly JournalLineLike[];
  linkedTxn: Pick<
    FinancialTxnLike,
    "category_id" | "reference" | "description" | "has_splits"
  > | null;
  linkedSplits: readonly FinancialSplitLike[];
  categoriesById: Map<string, CategoryLike>;
  categoryByLedgerAccountId: Map<string, CategoryLike>;
  fallbackCurrency: string;
}): { rows: JournalDisplayRow[]; isCompound: boolean; isUnpaired: boolean } {
  const {
    origin,
    lines,
    linkedTxn,
    linkedSplits,
    categoriesById,
    categoryByLedgerAccountId,
    fallbackCurrency,
  } = params;

  const debitLines = lines.filter((l) => toCents(l.debit) > 0);
  const creditLines = lines.filter((l) => toCents(l.credit) > 0);
  const debitSumCents = debitLines.reduce((acc, l) => acc + toCents(l.debit), 0);
  const creditSumCents = creditLines.reduce((acc, l) => acc + toCents(l.credit), 0);
  const isBalanced = debitSumCents > 0 && debitSumCents === creditSumCents;

  const resolveCategory = (
    primaryAccId: string,
    secondaryAccId: string | null,
    matchedSplit: FinancialSplitLike | null,
  ): string | null => {
    if (origin === "transfer") return "Transferência interna";
    if (matchedSplit) {
      return (
        categoriesById.get(matchedSplit.category_id)?.name ??
        categoryByLedgerAccountId.get(primaryAccId)?.name ??
        null
      );
    }
    if (linkedTxn && !linkedTxn.has_splits && linkedTxn.category_id) {
      return categoriesById.get(linkedTxn.category_id)?.name ?? null;
    }
    return (
      categoryByLedgerAccountId.get(primaryAccId)?.name ??
      (secondaryAccId ? categoryByLedgerAccountId.get(secondaryAccId)?.name : null) ??
      null
    );
  };

  // Case 1: Simple 1:1 entry
  if (isBalanced && debitLines.length === 1 && creditLines.length === 1) {
    const d = debitLines[0]!;
    const c = creditLines[0]!;
    return {
      isCompound: false,
      isUnpaired: false,
      rows: [
        {
          key: `${d.id}_${c.id}`,
          debitAccountId: d.account_id,
          creditAccountId: c.account_id,
          debitShared: false,
          creditShared: false,
          amount: d.debit,
          currency: d.currency ?? c.currency ?? fallbackCurrency,
          side: "paired",
          categoryName: resolveCategory(d.account_id, c.account_id, null),
          reference: pickRowReference({
            primaryMemo: d.memo,
            secondaryMemo: c.memo,
            linkedTxn,
            matchedSplit: null,
          }),
        },
      ],
    };
  }

  // Case 2: 1 Debit and N Credits (e.g. inflow with splits)
  if (isBalanced && debitLines.length === 1 && creditLines.length >= 2) {
    const d = debitLines[0]!;
    const usedSplits = new Set<number>();
    const rows: JournalDisplayRow[] = creditLines.map((c, idx) => {
      const split = matchSplitForLine(c, c.credit, idx, linkedSplits, usedSplits, categoriesById);
      return {
        key: `${d.id}_${c.id}`,
        debitAccountId: d.account_id,
        creditAccountId: c.account_id,
        debitShared: idx > 0,
        creditShared: false,
        amount: c.credit,
        currency: c.currency ?? d.currency ?? fallbackCurrency,
        side: "paired",
        categoryName: resolveCategory(c.account_id, d.account_id, split),
        reference: pickRowReference({
          primaryMemo: c.memo,
          secondaryMemo: d.memo,
          linkedTxn,
          matchedSplit: split,
        }),
      };
    });
    return { isCompound: true, isUnpaired: false, rows };
  }

  // Case 3: N Debits and 1 Credit (e.g. outflow with splits)
  if (isBalanced && debitLines.length >= 2 && creditLines.length === 1) {
    const c = creditLines[0]!;
    const usedSplits = new Set<number>();
    const rows: JournalDisplayRow[] = debitLines.map((d, idx) => {
      const split = matchSplitForLine(d, d.debit, idx, linkedSplits, usedSplits, categoriesById);
      return {
        key: `${d.id}_${c.id}`,
        debitAccountId: d.account_id,
        creditAccountId: c.account_id,
        debitShared: false,
        creditShared: idx > 0,
        amount: d.debit,
        currency: d.currency ?? c.currency ?? fallbackCurrency,
        side: "paired",
        categoryName: resolveCategory(d.account_id, c.account_id, split),
        reference: pickRowReference({
          primaryMemo: d.memo,
          secondaryMemo: c.memo,
          linkedTxn,
          matchedSplit: split,
        }),
      };
    });
    return { isCompound: true, isUnpaired: false, rows };
  }

  // Case 4: N:M (multiple debits AND multiple credits) or unbalanced draft
  const rows: JournalDisplayRow[] = lines.map((l) => {
    const isDebit = toCents(l.debit) > 0;
    return {
      key: l.id,
      debitAccountId: isDebit ? l.account_id : null,
      creditAccountId: isDebit ? null : l.account_id,
      debitShared: false,
      creditShared: false,
      amount: isDebit ? l.debit : l.credit,
      currency: l.currency ?? fallbackCurrency,
      side: isDebit ? "debit" : "credit",
      categoryName: resolveCategory(l.account_id, null, null),
      reference: pickRowReference({
        primaryMemo: l.memo,
        secondaryMemo: null,
        linkedTxn,
        matchedSplit: null,
      }),
    };
  });
  return { isCompound: rows.length > 1, isUnpaired: true, rows };
}
