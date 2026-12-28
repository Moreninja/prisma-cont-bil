import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
  type Transaction,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { audit, controlRef, writeControl, type Control } from "./controls";
import {
  createChartAccount,
  type AccountRecord,
  type BankAccountRecord,
  type CategoryRecord,
} from "./db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "./accounting-db";
import { expectedLevel, suggestNextChildCode } from "@/lib/accounts";
import { formatDate, normalizeText } from "@/lib/format";
import { cents } from "@/lib/posting";
import { openAmount } from "@/components/workbench/flow";
import { assertOnlineForWrite } from "@/lib/connectivity";
import { buildDeltasFromEntriesAndLines } from "@/lib/monthly-aggregates";
import { buildDeltasFromDraftEntries, safeApplyMonthlyAggregateDeltas } from "./monthly-aggregates";
import { applyLocalMirrorMutation } from "./sync-engine";

export type TransientKind = "payable" | "receivable";

function newId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`.slice(0, 64);
}

function fromCents(valueCents: number): number {
  return Number((valueCents / 100).toFixed(2));
}

function clip(value: string, maxLen: number): string {
  return value.trim().slice(0, maxLen);
}

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function checkPeriodOpen(closedUntil: string, date: string, label: string): void {
  if (!isIsoDate(date)) throw new Error(`${label} inválida.`);
  if (closedUntil && date <= closedUntil) {
    throw new Error(
      `Período encerrado até ${closedUntil}. Não é possível gravar com ${label.toLowerCase()} em ${date}.`,
    );
  }
}

export function resolveTransientAccount(
  policy: Record<string, string>,
  kind: TransientKind,
  accountById: Map<string, AccountRecord>,
): AccountRecord | null {
  const id = policy[kind] ?? "";
  if (!id) return null;
  const acc = accountById.get(id);
  if (!acc || acc.account_type !== "analytic" || !acc.is_active) return null;
  return acc;
}

export async function createAndConfigureDefaultTransient(params: {
  entityId: string;
  ownerId: string;
  currency: string;
  kind: TransientKind;
  accounts: readonly AccountRecord[];
  policyControl: Control | undefined;
}): Promise<{ accountId: string; code: string; description: string }> {
  assertOnlineForWrite("configurar conta transitória");
  const { entityId, ownerId, currency, kind, accounts, policyControl } = params;
  const targetNature = kind === "payable" ? 2 : 1;
  const defaultName = kind === "payable" ? "Obrigações a Pagar" : "Direitos a Receber";
  const targetNorm = normalizeText(defaultName);

  // Reuse an existing active analytic account with matching nature & name if already created.
  const existingMatch = accounts.find(
    (a) =>
      a.is_active &&
      a.account_type === "analytic" &&
      a.nature === targetNature &&
      normalizeText(a.description) === targetNorm,
  );

  let accountId: string;
  let code: string;
  let description: string;

  if (existingMatch) {
    accountId = existingMatch.id;
    code = existingMatch.code;
    description = existingMatch.description;
  } else {
    // Pick the deepest active synthetic parent in the target nature (preferring level 2+ like 2.01 / 1.01)
    const synthetics = accounts
      .filter((a) => a.is_active && a.account_type === "synthetic" && a.nature === targetNature)
      .sort((a, b) => a.code.localeCompare(b.code, "pt-BR"));
    const preferredParent =
      synthetics.find(
        (a) =>
          a.level >= 2 &&
          (kind === "payable"
            ? /circulante|fornecedor|obriga|pagar/i.test(a.description)
            : /circulante|cliente|direito|receber/i.test(a.description)),
      ) ??
      synthetics.find((a) => a.level >= 2) ??
      synthetics[0] ??
      null;

    const parentId = preferredParent?.id ?? null;
    const parentCode = preferredParent?.code ?? null;
    const siblingCodes = accounts.filter((a) => a.parent_id === parentId).map((a) => a.code);

    const existingCodes = new Set(accounts.map((a) => a.code));
    if (parentCode === null) {
      // Ensure a root code with the right group prefix if no synthetic parent exists yet
      const baseGroup = String(targetNature);
      if (!existingCodes.has(baseGroup)) {
        const rootId = await createChartAccount(entityId, ownerId, {
          code: baseGroup,
          description: kind === "payable" ? "Passivo" : "Ativo",
          account_type: "synthetic",
          nature: targetNature,
          currency: null,
          parent_id: null,
          is_active: true,
        });
        code = `${baseGroup}.0001`;
        accountId = await createChartAccount(entityId, ownerId, {
          code,
          description: defaultName,
          account_type: "analytic",
          nature: targetNature,
          currency: currency || "BRL",
          parent_id: rootId,
          is_active: true,
        });
        description = defaultName;
      } else {
        code = suggestNextChildCode(null, siblingCodes, "analytic");
        accountId = await createChartAccount(entityId, ownerId, {
          code,
          description: defaultName,
          account_type: "analytic",
          nature: targetNature,
          currency: currency || "BRL",
          parent_id: null,
          is_active: true,
        });
        description = defaultName;
      }
    } else {
      let candidate = suggestNextChildCode(parentCode, siblingCodes, "analytic");
      let guard = 0;
      while (existingCodes.has(candidate) && guard < 50) {
        siblingCodes.push(candidate);
        candidate = suggestNextChildCode(parentCode, siblingCodes, "analytic");
        guard++;
      }
      code = candidate;
      accountId = await createChartAccount(entityId, ownerId, {
        code,
        description: defaultName,
        account_type: "analytic",
        nature: targetNature,
        currency: currency || "BRL",
        parent_id: parentId,
        is_active: true,
      });
      description = defaultName;
    }
  }

  // Persist into controls/policy atomically
  let savedPolicy: Control | null = null;
  await runTransaction(db, async (t) => {
    const snap = await t.get(controlRef(entityId, "policy"));
    const prevData = (snap.exists() ? (snap.get("data") as Record<string, string>) : undefined) ??
      policyControl?.data ?? { mode: "accrual" };
    savedPolicy = {
      id: "policy",
      kind: "policy",
      name: "Contabilização",
      date: "",
      amount: 0,
      data: {
        mode: prevData["mode"] || "accrual",
        ...prevData,
        [kind]: accountId,
      },
      updated: new Date().toISOString(),
    };
    writeControl(t, entityId, ownerId, savedPolicy);
    audit(t, entityId, ownerId, "Configuração de transitória padrão", {
      tipo: kind,
      conta: `${code} ${description}`,
    });
  });

  // Verify persistence
  const fresh = await getDoc(controlRef(entityId, "policy"));
  if (!fresh.exists() || fresh.get(`data.${kind}`) !== accountId) {
    throw new Error("Não foi possível confirmar a gravação da conta transitória.");
  }

  if (savedPolicy) {
    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [{ collection: "controls", records: [savedPolicy] }],
    });
  }

  return { accountId, code, description };
}

interface PostingLineSpec {
  accountId: string;
  debitCents: number;
  creditCents: number;
  memo: string;
  contactId: string | null;
  currency: string;
}

function writePostedJournalInTx(
  t: Transaction,
  params: {
    entityId: string;
    ownerId: string;
    entryId: string;
    entryDate: string;
    description: string;
    origin: "financial";
    financialTransactionId: string | null;
    lines: readonly PostingLineSpec[];
  },
): { entry: JournalEntryRecord; lines: JournalEntryLineRecord[] } {
  const {
    entityId,
    ownerId,
    entryId,
    entryDate,
    description,
    origin,
    financialTransactionId,
    lines,
  } = params;

  if (lines.length < 2) {
    throw new Error("Lançamento contábil precisa de pelo menos duas partidas.");
  }

  let totalDebitCents = 0;
  let totalCreditCents = 0;
  for (const line of lines) {
    if (!Number.isSafeInteger(line.debitCents) || !Number.isSafeInteger(line.creditCents)) {
      throw new Error("Valores contábeis devem ser inteiros em centavos.");
    }
    if (
      (line.debitCents > 0 && line.creditCents > 0) ||
      (line.debitCents <= 0 && line.creditCents <= 0)
    ) {
      throw new Error("Cada partida deve ter exclusivamente débito ou crédito positivo.");
    }
    totalDebitCents += line.debitCents;
    totalCreditCents += line.creditCents;
  }
  if (totalDebitCents <= 0 || totalDebitCents !== totalCreditCents) {
    throw new Error("Lançamento contábil desequilibrado.");
  }

  const cleanDesc = clip(description, 300) || "Lançamento de título";
  const totalDebit = fromCents(totalDebitCents);
  const totalCredit = fromCents(totalCreditCents);
  const nowIso = new Date().toISOString();

  const entryRef = doc(db, "entities", entityId, "journal_entries", entryId);
  t.set(entryRef, {
    entityId,
    ownerId,
    entryDate,
    description: cleanDesc,
    origin,
    status: "posted",
    totalDebit,
    totalCredit,
    idempotencyKey: null,
    reversalOf: null,
    reversedBy: null,
    financialTransactionId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const writtenLines: JournalEntryLineRecord[] = [];
  lines.forEach((line, idx) => {
    const lineId = `${entryId}_l${idx + 1}`.slice(0, 64);
    const debit = fromCents(line.debitCents);
    const credit = fromCents(line.creditCents);
    const memo = clip(line.memo, 240) || null;
    const contactId = line.contactId || null;
    const cur = (line.currency || "BRL").slice(0, 3).toUpperCase();
    t.set(doc(db, "entities", entityId, "journal_entry_lines", lineId), {
      entityId,
      ownerId,
      entryId,
      lineNo: idx + 1,
      accountId: line.accountId,
      debitCents: line.debitCents,
      debit,
      creditCents: line.creditCents,
      credit,
      memo,
      contactId,
      currency: cur,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    writtenLines.push({
      id: lineId,
      entity_id: entityId,
      entry_id: entryId,
      line_no: idx + 1,
      account_id: line.accountId,
      debit,
      credit,
      memo,
      contact_id: contactId,
      currency: cur,
      created_at: nowIso,
      updated_at: nowIso,
    });
  });

  const entry: JournalEntryRecord = {
    id: entryId,
    entity_id: entityId,
    entry_date: entryDate,
    description: cleanDesc,
    origin,
    status: "posted",
    total_debit: totalDebit,
    total_credit: totalCredit,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: financialTransactionId,
    created_at: nowIso,
    updated_at: nowIso,
  };
  return { entry, lines: writtenLines };
}

interface LoadedJournalLineSummary {
  id: string;
  account_id: string;
  debit: number;
  credit: number;
}

async function loadJournalLinesForEntry(
  entityId: string,
  ownerId: string,
  entryId: string,
  cachedLines?: readonly JournalEntryLineRecord[],
): Promise<LoadedJournalLineSummary[]> {
  if (cachedLines) {
    const matching = cachedLines.filter((l) => l.entry_id === entryId);
    if (matching.length > 0) {
      return matching.map((l) => ({
        id: l.id,
        account_id: l.account_id,
        debit: l.debit,
        credit: l.credit,
      }));
    }
  }
  const snap = await getDocs(
    query(
      collection(db, "entities", entityId, "journal_entry_lines"),
      where("ownerId", "==", ownerId),
      where("entryId", "==", entryId),
    ),
  );
  return snap.docs.map((d) => ({
    id: d.id,
    account_id: String(d.get("accountId") ?? ""),
    debit: Number(d.get("debit") ?? 0),
    credit: Number(d.get("credit") ?? 0),
  }));
}

export interface NewTitleInstallmentInput {
  name: string;
  dueDate: string;
  competenceDate: string;
  amountCents: number; // positive integer cents
}

export async function createProvisionedTitles(params: {
  entityId: string;
  ownerId: string;
  currency: string;
  sign: -1 | 1;
  installments: readonly NewTitleInstallmentInput[];
  categoryId: string;
  contactId: string;
  document: string;
  issueDate: string;
  bankId: string;
  centerId: string;
  link: string;
  clearingAccount: AccountRecord;
  categoryAccount: AccountRecord;
}): Promise<{ titleIds: string[]; entryIds: string[] }> {
  assertOnlineForWrite("incluir títulos");
  const {
    entityId,
    ownerId,
    currency,
    sign,
    installments,
    categoryId,
    contactId,
    document,
    issueDate,
    bankId,
    centerId,
    link,
    clearingAccount,
    categoryAccount,
  } = params;

  if (!installments.length) throw new Error("Informe pelo menos um título.");
  if (clearingAccount.account_type !== "analytic" || !clearingAccount.is_active) {
    throw new Error("A conta transitória configurada precisa ser analítica e ativa.");
  }
  if (categoryAccount.account_type !== "analytic" || !categoryAccount.is_active) {
    throw new Error("A conta contábil da categoria precisa ser analítica e ativa.");
  }
  if (categoryAccount.id === clearingAccount.id) {
    throw new Error("A conta contábil da categoria não pode ser igual à conta transitória.");
  }

  const titleIds: string[] = [];
  const entryIds: string[] = [];
  const createdEntries: JournalEntryRecord[] = [];
  const createdLines: JournalEntryLineRecord[] = [];
  const createdTitles: Control[] = [];

  await runTransaction(db, async (t) => {
    const periodSnap = await t.get(controlRef(entityId, "period"));
    const closedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    const nowIso = new Date().toISOString();

    for (const item of installments) {
      if (!Number.isSafeInteger(item.amountCents) || item.amountCents <= 0) {
        throw new Error("O valor do título precisa ser positivo.");
      }
      checkPeriodOpen(closedUntil, item.dueDate, "Data de vencimento");
      checkPeriodOpen(closedUntil, item.competenceDate, "Data de competência");

      const titleId = newId("title");
      const entryId = newId("je");
      titleIds.push(titleId);
      entryIds.push(entryId);

      const debitAccountId = sign === -1 ? categoryAccount.id : clearingAccount.id;
      const creditAccountId = sign === -1 ? clearingAccount.id : categoryAccount.id;
      const desc = `Provisão: ${item.name}`;

      const written = writePostedJournalInTx(t, {
        entityId,
        ownerId,
        entryId,
        entryDate: item.competenceDate,
        description: desc,
        origin: "financial",
        financialTransactionId: null,
        lines: [
          {
            accountId: debitAccountId,
            debitCents: item.amountCents,
            creditCents: 0,
            memo: desc,
            contactId: contactId || null,
            currency,
          },
          {
            accountId: creditAccountId,
            debitCents: 0,
            creditCents: item.amountCents,
            memo: desc,
            contactId: contactId || null,
            currency,
          },
        ],
      });
      createdEntries.push(written.entry);
      createdLines.push(...written.lines);

      const titleCtrl: Control = {
        id: titleId,
        kind: "title",
        name: clip(item.name, 500),
        date: item.dueDate,
        amount: sign * item.amountCents,
        data: {
          contact: contactId,
          document,
          issue: issueDate,
          category: categoryId,
          bank: bankId,
          center: centerId,
          link,
          competence: item.competenceDate,
          original: String(item.amountCents),
          provisionEntryId: entryId,
          clearingAccountId: clearingAccount.id,
        },
        updated: nowIso,
      };
      writeControl(t, entityId, ownerId, titleCtrl);
      createdTitles.push(titleCtrl);
    }

    audit(t, entityId, ownerId, "Inclusão de títulos com provisão", {
      itens: String(installments.length),
      registro: titleIds[0] ?? "",
    });
  });

  // Verify persistence
  for (const tid of titleIds) {
    const fresh = await getDoc(controlRef(entityId, tid));
    if (!fresh.exists()) {
      throw new Error("Não foi possível confirmar a gravação do título no Firestore.");
    }
    const freshUpdated = fresh.get("updatedAt")?.toDate?.()?.toISOString?.();
    const matched = createdTitles.find((c) => c.id === tid);
    if (matched && freshUpdated) matched.updated = freshUpdated;
  }

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "journal_entries", records: createdEntries },
      { collection: "journal_entry_lines", records: createdLines },
      { collection: "controls", records: createdTitles },
    ],
  });

  if (createdEntries.length > 0) {
    await safeApplyMonthlyAggregateDeltas(
      entityId,
      ownerId,
      buildDeltasFromEntriesAndLines(createdEntries, createdLines, 1),
      createdEntries.length,
    );
  }

  return { titleIds, entryIds };
}

export async function directSettleTitle(params: {
  entityId: string;
  ownerId: string;
  currency: string;
  title: Control;
  principalCents: number; // positive cents applied against open balance
  payDate: string;
  bankAccount: BankAccountRecord;
  interestCents: number;
  fineCents: number;
  discountCents: number;
  accountsById: Map<string, AccountRecord>;
  categoriesById: Map<string, CategoryRecord>;
  policy: Record<string, string>;
}): Promise<{ ftxId: string; entryId: string; nextPaid: number; nextOpen: number }> {
  assertOnlineForWrite("baixar título");
  const {
    entityId,
    ownerId,
    currency,
    title,
    principalCents,
    payDate,
    bankAccount,
    interestCents,
    fineCents,
    discountCents,
    accountsById,
    categoriesById,
    policy,
  } = params;

  const sign: -1 | 1 = title.amount < 0 ? -1 : 1;
  const currentOpenAbs = Math.abs(openAmount(title));

  if (title.data["cancel"]) {
    throw new Error("Não é possível baixar um título cancelado.");
  }
  if (currentOpenAbs <= 0) {
    throw new Error("Este título já está liquidado.");
  }
  if (!Number.isSafeInteger(principalCents) || principalCents <= 0) {
    throw new Error("Informe um valor de baixa positivo.");
  }
  if (principalCents > currentOpenAbs) {
    throw new Error("O valor principal informado excede o saldo em aberto do título.");
  }
  if (
    !Number.isSafeInteger(interestCents) ||
    !Number.isSafeInteger(fineCents) ||
    !Number.isSafeInteger(discountCents) ||
    Math.min(interestCents, fineCents, discountCents) < 0
  ) {
    throw new Error("Juros, multa e desconto não podem ser negativos.");
  }

  const effectiveCashCents = principalCents + interestCents + fineCents - discountCents;
  if (effectiveCashCents <= 0) {
    throw new Error(
      "O valor efetivo da baixa (valor + juros + multa − desconto) deve ser positivo.",
    );
  }

  const bankLedger = accountsById.get(bankAccount.ledger_account_id);
  if (!bankLedger || bankLedger.account_type !== "analytic" || !bankLedger.is_active) {
    throw new Error(
      `A conta contábil do banco "${bankAccount.name}" precisa ser analítica e ativa.`,
    );
  }

  const cat = title.data["category"] ? categoriesById.get(title.data["category"]) : undefined;
  const catLedger = cat ? accountsById.get(cat.ledger_account_id) : undefined;
  const validCatLedger =
    catLedger && catLedger.account_type === "analytic" && catLedger.is_active ? catLedger : null;

  const isProvisioned = Boolean(title.data["provisionEntryId"] && title.data["clearingAccountId"]);
  const clearingId =
    title.data["clearingAccountId"] || policy[sign === -1 ? "payable" : "receivable"] || "";
  const clearingAcc = clearingId ? accountsById.get(clearingId) : undefined;
  const validClearing =
    clearingAcc && clearingAcc.account_type === "analytic" && clearingAcc.is_active
      ? clearingAcc
      : null;

  // For provisioned titles, liquidate against clearingAccountId.
  // For legacy unprovisioned titles, liquidate against categoryAccount (or clearing if no category).
  const principalCounterpart = isProvisioned ? validClearing : (validCatLedger ?? validClearing);
  if (!principalCounterpart) {
    throw new Error(
      isProvisioned
        ? "A conta transitória do título está inativa ou ausente. Verifique em Configurações."
        : "Defina uma categoria com conta contábil analítica ativa (ou conta transitória em Configurações) para contabilizar a baixa.",
    );
  }
  if (principalCounterpart.id === bankLedger.id) {
    throw new Error("A conta bancária não pode ser igual à conta de contrapartida do título.");
  }

  const adjustmentAccount = validCatLedger ?? principalCounterpart;
  const chargesCents = interestCents + fineCents;

  const ftxId = newId("ftx");
  const entryId = newId("je");
  let expectedPaid = 0;
  let expectedAmount = 0;

  await runTransaction(db, async (t) => {
    const periodSnap = await t.get(controlRef(entityId, "period"));
    const closedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    checkPeriodOpen(closedUntil, payDate, "Data da baixa");
    checkPeriodOpen(closedUntil, title.date, "Vencimento do título");

    const titleSnap = await t.get(controlRef(entityId, title.id));
    if (!titleSnap.exists()) throw new Error("Título não encontrado.");
    const snapUpdated = titleSnap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "";
    if (snapUpdated !== (title.updated ?? "")) {
      throw new Error("O título foi alterado em outra sessão. Atualize a tela.");
    }
    if (titleSnap.get("data.cancel")) {
      throw new Error("Título cancelado não pode ser baixado.");
    }

    const prevPaid = Number(title.data["paid"] ?? 0);
    const prevInterest = Number(title.data["interest"] ?? 0);
    const prevFine = Number(title.data["fine"] ?? 0);
    const prevDiscount = Number(title.data["discount"] ?? 0);

    const netAdj = chargesCents - discountCents;
    expectedAmount = title.amount + sign * netAdj;
    expectedPaid = prevPaid + sign * effectiveCashCents;

    const lines: PostingLineSpec[] = [];
    const baseMemo = `${sign === -1 ? "Pagamento" : "Recebimento"}: ${title.name}`;

    if (sign === -1) {
      // Payable: D clearing (principal), D charges, C discount, C bank (effectiveCash)
      lines.push({
        accountId: principalCounterpart.id,
        debitCents: principalCents,
        creditCents: 0,
        memo: baseMemo,
        contactId: title.data["contact"] || null,
        currency,
      });
      if (chargesCents > 0) {
        lines.push({
          accountId: adjustmentAccount.id,
          debitCents: chargesCents,
          creditCents: 0,
          memo: `Juros/multa: ${title.name}`,
          contactId: title.data["contact"] || null,
          currency,
        });
      }
      if (discountCents > 0) {
        lines.push({
          accountId: adjustmentAccount.id,
          debitCents: 0,
          creditCents: discountCents,
          memo: `Desconto obtido: ${title.name}`,
          contactId: title.data["contact"] || null,
          currency,
        });
      }
      lines.push({
        accountId: bankLedger.id,
        debitCents: 0,
        creditCents: effectiveCashCents,
        memo: baseMemo,
        contactId: title.data["contact"] || null,
        currency,
      });
    } else {
      // Receivable: D bank (effectiveCash), D discount, C clearing (principal), C charges
      lines.push({
        accountId: bankLedger.id,
        debitCents: effectiveCashCents,
        creditCents: 0,
        memo: baseMemo,
        contactId: title.data["contact"] || null,
        currency,
      });
      if (discountCents > 0) {
        lines.push({
          accountId: adjustmentAccount.id,
          debitCents: discountCents,
          creditCents: 0,
          memo: `Desconto concedido: ${title.name}`,
          contactId: title.data["contact"] || null,
          currency,
        });
      }
      lines.push({
        accountId: principalCounterpart.id,
        debitCents: 0,
        creditCents: principalCents,
        memo: baseMemo,
        contactId: title.data["contact"] || null,
        currency,
      });
      if (chargesCents > 0) {
        lines.push({
          accountId: adjustmentAccount.id,
          debitCents: 0,
          creditCents: chargesCents,
          memo: `Juros/multa recebidos: ${title.name}`,
          contactId: title.data["contact"] || null,
          currency,
        });
      }
    }

    const written = writePostedJournalInTx(t, {
      entityId,
      ownerId,
      entryId,
      entryDate: payDate,
      description: baseMemo,
      origin: "financial",
      financialTransactionId: ftxId,
      lines,
    });

    const signedCashCents = sign * effectiveCashCents;
    const ftxDescription = clip(baseMemo, 300);
    const ftxReference = clip(title.data["document"] || title.name, 200) || null;
    const ftxCurrency = (bankAccount.currency || currency || "BRL").slice(0, 3).toUpperCase();
    const ftxNotes = clip(`Baixa direta do título ${title.name}`, 500);
    const nowIso = new Date().toISOString();

    t.set(doc(db, "entities", entityId, "financial_transactions", ftxId), {
      entityId,
      ownerId,
      bankTransactionId: null,
      bankAccountId: bankAccount.id,
      txnDate: payDate,
      competenceDate: payDate,
      description: ftxDescription,
      contactId: title.data["contact"] || null,
      categoryId: title.data["category"] || null,
      reference: ftxReference,
      amountCents: signedCashCents,
      amount: fromCents(signedCashCents),
      currency: ftxCurrency,
      classificationStatus: "classified",
      accountingStatus: "posted",
      reconciliationStatus: "pending",
      isTransfer: false,
      transferPairTxnId: null,
      journalEntryId: entryId,
      hasSplits: false,
      ignoreReason: null,
      notes: ftxNotes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const updatedTitleCtrl: Control = {
      ...title,
      amount: expectedAmount,
      data: {
        ...title.data,
        interest: String(prevInterest + interestCents),
        fine: String(prevFine + fineCents),
        discount: String(prevDiscount + discountCents),
        paid: String(expectedPaid),
        last: ftxId,
        lastEntryId: entryId,
      },
      updated: nowIso,
    };
    writeControl(t, entityId, ownerId, updatedTitleCtrl);

    const paymentCtrl: Control = {
      id: "paid_" + ftxId,
      kind: "payment",
      name: clip(baseMemo, 500),
      date: payDate,
      amount: signedCashCents,
      data: { movement: ftxId, rows: title.id, entryId, direct: "1" },
      updated: nowIso,
    };
    writeControl(t, entityId, ownerId, paymentCtrl);

    audit(
      t,
      entityId,
      ownerId,
      sign === -1 ? "Pagamento direto de título" : "Recebimento direto de título",
      {
        titulo: title.id,
        movimento: ftxId,
        lancamento: entryId,
      },
    );

    const createdFtx: FinancialTransactionRecord = {
      id: ftxId,
      entity_id: entityId,
      bank_transaction_id: null,
      bank_account_id: bankAccount.id,
      txn_date: payDate,
      competence_date: payDate,
      description: ftxDescription,
      contact_id: title.data["contact"] || null,
      category_id: title.data["category"] || null,
      reference: ftxReference,
      amount: fromCents(signedCashCents),
      currency: ftxCurrency,
      classification_status: "classified",
      accounting_status: "posted",
      reconciliation_status: "pending",
      is_transfer: false,
      transfer_pair_txn_id: null,
      journal_entry_id: entryId,
      has_splits: false,
      ignore_reason: null,
      notes: ftxNotes,
      created_at: nowIso,
      updated_at: nowIso,
    };

    return { written, createdFtx, updatedTitleCtrl, paymentCtrl };
  }).then(async (txOut) => {
    const fresh = await getDoc(controlRef(entityId, title.id));
    if (!fresh.exists() || Number(fresh.get("data.paid") ?? 0) !== expectedPaid) {
      throw new Error("Não foi possível confirmar a gravação da baixa direta no Firestore.");
    }
    const freshUpdated = fresh.get("updatedAt")?.toDate?.()?.toISOString?.();
    if (freshUpdated) txOut.updatedTitleCtrl.updated = freshUpdated;

    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [
        { collection: "journal_entries", records: [txOut.written.entry] },
        { collection: "journal_entry_lines", records: txOut.written.lines },
        { collection: "financial_transactions", records: [txOut.createdFtx] },
        { collection: "controls", records: [txOut.updatedTitleCtrl, txOut.paymentCtrl] },
      ],
    });

    await safeApplyMonthlyAggregateDeltas(
      entityId,
      ownerId,
      buildDeltasFromEntriesAndLines([txOut.written.entry], txOut.written.lines, 1),
      1,
    );
  });

  return {
    ftxId,
    entryId,
    nextPaid: expectedPaid,
    nextOpen: expectedAmount - expectedPaid,
  };
}

export async function linkMovementToTitles(params: {
  entityId: string;
  ownerId: string;
  currency: string;
  rows: readonly Control[];
  movement: FinancialTransactionRecord;
  banks: readonly BankAccountRecord[];
  accountsById: Map<string, AccountRecord>;
}): Promise<{ entryId: string | null }> {
  assertOnlineForWrite("vincular movimentação a títulos");
  const { entityId, ownerId, currency, rows, movement, banks, accountsById } = params;
  if (!rows.length) throw new Error("Escolha uma movimentação disponível.");
  const amount = cents(movement.amount);
  const total = rows.reduce((acc, r) => acc + openAmount(r), 0);
  if (total * amount <= 0 || Math.abs(amount) > Math.abs(total)) {
    throw new Error("O valor excede o saldo ou possui sinal incorreto.");
  }

  const anyProvisioned = rows.some(
    (r) => Boolean(r.data["provisionEntryId"]) && Boolean(r.data["clearingAccountId"]),
  );

  // User decision: block already-posted movements when linking to provisioned titles to prevent double accounting.
  if (anyProvisioned && movement.accounting_status === "posted") {
    throw new Error(
      "Esta movimentação já foi contabilizada de forma independente. Exclua o lançamento em Lançamentos antes de vincular ao título para evitar duplicidade.",
    );
  }

  const bank = banks.find((b) => b.id === movement.bank_account_id);
  const bankLedger = bank ? accountsById.get(bank.ledger_account_id) : undefined;
  if (anyProvisioned) {
    if (!bank || !bankLedger || bankLedger.account_type !== "analytic" || !bankLedger.is_active) {
      throw new Error(
        "A conta contábil do banco da movimentação precisa ser analítica e ativa para contabilizar a baixa.",
      );
    }
  }

  const expectedPaid = new Map<string, number>();
  let createdEntryId: string | null = null;

  const updatedControls: Control[] = [];
  let createdJournal: { entry: JournalEntryRecord; lines: JournalEntryLineRecord[] } | null = null;

  await runTransaction(db, async (t) => {
    const lock = await t.get(controlRef(entityId, "paid_" + movement.id));
    const sourceRef = doc(db, "entities", entityId, "financial_transactions", movement.id);
    const source = await t.get(sourceRef);
    const docs = await Promise.all(rows.map((r) => t.get(controlRef(entityId, r.id))));
    const nowIso = new Date().toISOString();

    const isLocked = lock.exists() && !lock.get("data.cancelled");
    if (
      isLocked ||
      !source.exists() ||
      source.get("isTransfer") ||
      source.get("classificationStatus") === "ignored"
    ) {
      throw new Error("Movimentação indisponível.");
    }

    if (anyProvisioned && source.get("accountingStatus") === "posted") {
      throw new Error(
        "Esta movimentação já foi contabilizada de forma independente. Exclua o lançamento em Lançamentos antes de vincular ao título para evitar duplicidade.",
      );
    }

    const clearingAllocations: Array<{ accountId: string; usedCents: number; titleName: string }> =
      [];

    let rest = amount;
    for (const [i, r] of rows.entries()) {
      if (!rest) break;
      const snapUpdated = docs[i]!.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "";
      if (snapUpdated !== (r.updated ?? "")) {
        throw new Error("Saldo alterado em outra sessão. Atualize a tela.");
      }
      const value = openAmount(r);
      const used =
        Math.sign(value) !== Math.sign(amount) || Math.abs(value) <= Math.abs(rest) ? value : rest;
      rest -= used;
      const nextPaid = Number(r.data["paid"] ?? 0) + used;
      expectedPaid.set(r.id, nextPaid);

      if (anyProvisioned && r.data["clearingAccountId"]) {
        const clearingAcc = accountsById.get(r.data["clearingAccountId"]);
        if (!clearingAcc || clearingAcc.account_type !== "analytic" || !clearingAcc.is_active) {
          throw new Error(
            `A conta transitória do título "${r.name}" está inativa ou ausente. Verifique em Configurações.`,
          );
        }
        clearingAllocations.push({
          accountId: clearingAcc.id,
          usedCents: used,
          titleName: r.name,
        });
      }

      const nextRowCtrl: Control = {
        ...r,
        data: { ...r.data, paid: String(nextPaid), last: movement.id },
        updated: nowIso,
      };
      writeControl(t, entityId, ownerId, nextRowCtrl);
      updatedControls.push(nextRowCtrl);
    }
    if (rest) throw new Error("Liquidação incompleta.");

    if (anyProvisioned && bankLedger && clearingAllocations.length > 0) {
      const periodSnap = await t.get(controlRef(entityId, "period"));
      const closedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
      checkPeriodOpen(closedUntil, movement.txn_date, "Data da movimentação");

      const entryId = newId("je");
      createdEntryId = entryId;
      const isOutflow = amount < 0;
      const absAmount = Math.abs(amount);
      const lines: PostingLineSpec[] = [];

      for (const alloc of clearingAllocations) {
        const absUsed = Math.abs(alloc.usedCents);
        if (absUsed <= 0) continue;
        lines.push({
          accountId: alloc.accountId,
          debitCents: isOutflow ? absUsed : 0,
          creditCents: isOutflow ? 0 : absUsed,
          memo: `Liquidação de título: ${alloc.titleName}`,
          contactId: movement.contact_id,
          currency: movement.currency || currency,
        });
      }
      lines.push({
        accountId: bankLedger.id,
        debitCents: isOutflow ? 0 : absAmount,
        creditCents: isOutflow ? absAmount : 0,
        memo: movement.description,
        contactId: movement.contact_id,
        currency: movement.currency || currency,
      });

      createdJournal = writePostedJournalInTx(t, {
        entityId,
        ownerId,
        entryId,
        entryDate: movement.txn_date,
        description: `Baixa de título: ${movement.description}`,
        origin: "financial",
        financialTransactionId: movement.id,
        lines,
      });

      t.update(sourceRef, {
        classificationStatus: "classified",
        accountingStatus: "posted",
        journalEntryId: entryId,
        updatedAt: serverTimestamp(),
      });
    }

    const paidCtrl: Control = {
      id: "paid_" + movement.id,
      kind: "payment",
      name: clip(movement.description, 500),
      date: movement.txn_date,
      amount,
      data: {
        movement: movement.id,
        rows: rows.map((r) => r.id).join(","),
        ...(createdEntryId ? { entryId: createdEntryId } : {}),
      },
      updated: nowIso,
    };
    writeControl(t, entityId, ownerId, paidCtrl);
    updatedControls.push(paidCtrl);
    audit(t, entityId, ownerId, "Baixa vinculada", {
      movimento: movement.id,
      ...(createdEntryId ? { lancamento: createdEntryId } : {}),
    });
  });

  for (const [rowId, paidValue] of expectedPaid.entries()) {
    const fresh = await getDoc(controlRef(entityId, rowId));
    if (!fresh.exists() || Number(fresh.get("data.paid") ?? 0) !== paidValue) {
      throw new Error(
        "Não foi possível confirmar a gravação da baixa no Firestore. Tente novamente.",
      );
    }
    const freshUpdated = fresh.get("updatedAt")?.toDate?.()?.toISOString?.();
    const matched = updatedControls.find((c) => c.id === rowId);
    if (matched && freshUpdated) matched.updated = freshUpdated;
  }

  const jrn = createdJournal as {
    entry: JournalEntryRecord;
    lines: JournalEntryLineRecord[];
  } | null;
  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      { collection: "controls", records: updatedControls },
      ...(jrn
        ? [
            { collection: "journal_entries" as const, records: [jrn.entry] },
            { collection: "journal_entry_lines" as const, records: jrn.lines },
          ]
        : []),
    ],
    ...(createdEntryId
      ? {
          patches: [
            {
              collection: "financial_transactions" as const,
              ids: [movement.id],
              patch: {
                classification_status: "classified",
                accounting_status: "posted",
                journal_entry_id: createdEntryId,
                updated_at: new Date().toISOString(),
              },
            },
          ],
        }
      : {}),
  });

  if (jrn) {
    await safeApplyMonthlyAggregateDeltas(
      entityId,
      ownerId,
      buildDeltasFromEntriesAndLines([jrn.entry], jrn.lines, 1),
      1,
    );
  }

  return { entryId: createdEntryId };
}

export async function editTitle(params: {
  entityId: string;
  ownerId: string;
  currency: string;
  title: Control;
  updates: {
    name: string;
    dueDate: string;
    competenceDate: string;
    issueDate: string;
    originalCents: number;
    contactId: string;
    document: string;
    categoryId: string;
    bankId: string;
    centerId: string;
    link: string;
  };
  accountsById: Map<string, AccountRecord>;
  categoriesById: Map<string, CategoryRecord>;
  cachedLines?: readonly JournalEntryLineRecord[];
}): Promise<void> {
  assertOnlineForWrite("editar título");
  const { entityId, ownerId, currency, title, updates, accountsById, categoriesById, cachedLines } =
    params;

  if (title.data["cancel"]) {
    throw new Error("Títulos cancelados não podem ser editados.");
  }
  if (Math.abs(Number(title.data["paid"] ?? 0)) > 0) {
    throw new Error("Títulos com baixa registrada não podem ser editados.");
  }
  if (!Number.isSafeInteger(updates.originalCents) || updates.originalCents <= 0) {
    throw new Error("Informe um valor positivo.");
  }

  const sign: -1 | 1 = title.amount < 0 ? -1 : 1;
  const interest = Number(title.data["interest"] ?? 0);
  const fine = Number(title.data["fine"] ?? 0);
  const discount = Number(title.data["discount"] ?? 0);
  const nextTotalAbs = updates.originalCents + interest + fine - discount;
  if (nextTotalAbs <= 0) {
    throw new Error("O valor líquido do título precisa ser positivo.");
  }

  const oldProvisionId = title.data["provisionEntryId"] || "";
  const clearingId = title.data["clearingAccountId"] || "";
  const isProvisioned = Boolean(oldProvisionId && clearingId);

  const needsReprovision =
    isProvisioned &&
    (updates.originalCents !== Number(title.data["original"] ?? Math.abs(title.amount)) ||
      updates.competenceDate !== (title.data["competence"] ?? "") ||
      updates.categoryId !== (title.data["category"] ?? "") ||
      updates.name.trim() !== title.name);

  let oldLines: LoadedJournalLineSummary[] = [];
  let oldLineIds: string[] = [];
  let newCategoryAccount: AccountRecord | null = null;
  let clearingAccount: AccountRecord | null = null;

  if (needsReprovision) {
    clearingAccount = accountsById.get(clearingId) ?? null;
    if (
      !clearingAccount ||
      clearingAccount.account_type !== "analytic" ||
      !clearingAccount.is_active
    ) {
      throw new Error("A conta transitória do título está inativa ou ausente.");
    }
    const cat = categoriesById.get(updates.categoryId);
    const catAcc = cat ? accountsById.get(cat.ledger_account_id) : undefined;
    if (!cat || !catAcc || catAcc.account_type !== "analytic" || !catAcc.is_active) {
      throw new Error("Selecione uma categoria com conta contábil analítica e ativa.");
    }
    if (catAcc.id === clearingAccount.id) {
      throw new Error("A conta contábil da categoria não pode ser igual à conta transitória.");
    }
    newCategoryAccount = catAcc;
    oldLines = await loadJournalLinesForEntry(entityId, ownerId, oldProvisionId, cachedLines);
    oldLineIds = oldLines.map((l) => l.id);
  }

  const expectedName = clip(updates.name, 500);

  let deletedOldEntryId: string | null = null;
  let deletedOldEntryMeta: { entryDate: string; origin: JournalEntryRecord["origin"] } | null =
    null;
  let newJournal: { entry: JournalEntryRecord; lines: JournalEntryLineRecord[] } | null = null;
  let updatedTitleCtrl: Control | null = null;

  await runTransaction(db, async (t) => {
    const periodSnap = await t.get(controlRef(entityId, "period"));
    const titleSnap = await t.get(controlRef(entityId, title.id));
    const oldEntryRef =
      needsReprovision && oldProvisionId
        ? doc(db, "entities", entityId, "journal_entries", oldProvisionId)
        : null;
    const oldEntrySnap = oldEntryRef ? await t.get(oldEntryRef) : null;
    const oldLockSnaps = needsReprovision
      ? await Promise.all(oldLineIds.map((lid) => t.get(controlRef(entityId, `lock_${lid}`))))
      : [];

    const closedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    checkPeriodOpen(closedUntil, title.date, "Vencimento anterior");
    checkPeriodOpen(closedUntil, updates.dueDate, "Novo vencimento");
    checkPeriodOpen(closedUntil, updates.competenceDate, "Nova competência");

    if (!titleSnap.exists()) throw new Error("Título não encontrado.");
    const snapUpdated = titleSnap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "";
    if (snapUpdated !== (title.updated ?? "")) {
      throw new Error("Registro atualizado em outra sessão. Recarregue a página.");
    }
    if (Math.abs(Number(titleSnap.get("data.paid") ?? 0)) > 0) {
      throw new Error("Títulos com baixa registrada não podem ser editados.");
    }
    if (oldLockSnaps.some((s) => s.exists() && Boolean(s.get("data.match")))) {
      throw new Error(
        "A provisão anterior possui partida conciliada. Desconcilie antes de editar este título.",
      );
    }

    let nextProvisionEntryId = oldProvisionId;

    if (needsReprovision && newCategoryAccount && clearingAccount) {
      if (oldEntryRef && oldEntrySnap?.exists()) {
        const oldDate = String(oldEntrySnap.get("entryDate") ?? updates.competenceDate);
        const oldOrigin = (String(oldEntrySnap.get("origin") ?? "financial") ||
          "financial") as JournalEntryRecord["origin"];
        checkPeriodOpen(closedUntil, oldDate, "Competência da provisão anterior");
        for (const lid of oldLineIds) {
          t.delete(doc(db, "entities", entityId, "journal_entry_lines", lid));
        }
        t.delete(oldEntryRef);
        deletedOldEntryId = oldProvisionId;
        deletedOldEntryMeta = { entryDate: oldDate, origin: oldOrigin };
      }

      const newEntryId = newId("je");
      nextProvisionEntryId = newEntryId;
      const desc = `Provisão: ${expectedName}`;
      const debitAccountId = sign === -1 ? newCategoryAccount.id : clearingAccount.id;
      const creditAccountId = sign === -1 ? clearingAccount.id : newCategoryAccount.id;
      newJournal = writePostedJournalInTx(t, {
        entityId,
        ownerId,
        entryId: newEntryId,
        entryDate: updates.competenceDate,
        description: desc,
        origin: "financial",
        financialTransactionId: null,
        lines: [
          {
            accountId: debitAccountId,
            debitCents: updates.originalCents,
            creditCents: 0,
            memo: desc,
            contactId: updates.contactId || null,
            currency,
          },
          {
            accountId: creditAccountId,
            debitCents: 0,
            creditCents: updates.originalCents,
            memo: desc,
            contactId: updates.contactId || null,
            currency,
          },
        ],
      });
    }

    updatedTitleCtrl = {
      ...title,
      name: expectedName,
      date: updates.dueDate,
      amount: sign * nextTotalAbs,
      data: {
        ...title.data,
        contact: updates.contactId,
        document: updates.document,
        issue: updates.issueDate,
        competence: updates.competenceDate,
        category: updates.categoryId,
        bank: updates.bankId,
        center: updates.centerId,
        link: updates.link,
        original: String(updates.originalCents),
        ...(nextProvisionEntryId ? { provisionEntryId: nextProvisionEntryId } : {}),
      },
      updated: new Date().toISOString(),
    };
    writeControl(t, entityId, ownerId, updatedTitleCtrl);

    audit(t, entityId, ownerId, "Edição de título", { registro: title.id });
  });

  const fresh = await getDoc(controlRef(entityId, title.id));
  if (
    !fresh.exists() ||
    fresh.get("name") !== expectedName ||
    fresh.get("date") !== updates.dueDate
  ) {
    throw new Error("Não foi possível confirmar a atualização do título no Firestore.");
  }

  const finalCtrl = updatedTitleCtrl as Control | null;
  const freshUpdated = fresh.get("updatedAt")?.toDate?.()?.toISOString?.();
  if (finalCtrl && freshUpdated) finalCtrl.updated = freshUpdated;
  const jrn = newJournal as { entry: JournalEntryRecord; lines: JournalEntryLineRecord[] } | null;

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    upserts: [
      ...(finalCtrl ? [{ collection: "controls" as const, records: [finalCtrl] }] : []),
      ...(jrn
        ? [
            { collection: "journal_entries" as const, records: [jrn.entry] },
            { collection: "journal_entry_lines" as const, records: jrn.lines },
          ]
        : []),
    ],
    deletes: [
      ...(deletedOldEntryId && oldLineIds.length > 0
        ? [{ collection: "journal_entry_lines" as const, ids: oldLineIds }]
        : []),
      ...(deletedOldEntryId
        ? [{ collection: "journal_entries" as const, ids: [deletedOldEntryId] }]
        : []),
    ],
  });

  const removedMeta = deletedOldEntryMeta as {
    entryDate: string;
    origin: JournalEntryRecord["origin"];
  } | null;
  const aggDeltas = [
    ...(removedMeta && oldLines.length > 0
      ? buildDeltasFromDraftEntries(
          [
            {
              entryDate: removedMeta.entryDate,
              origin: removedMeta.origin,
              lines: oldLines,
            },
          ],
          -1,
        )
      : []),
    ...(jrn ? buildDeltasFromEntriesAndLines([jrn.entry], jrn.lines, 1) : []),
  ];
  const aggCountDelta = (jrn ? 1 : 0) - (deletedOldEntryId ? 1 : 0);
  if (aggDeltas.length > 0 || aggCountDelta !== 0) {
    await safeApplyMonthlyAggregateDeltas(entityId, ownerId, aggDeltas, aggCountDelta);
  }
}

export function isDirectSettlementMovement(
  ftx: Pick<FinancialTransactionRecord, "bank_transaction_id" | "notes"> | undefined,
  paymentControl?: Control,
): boolean {
  if (paymentControl?.data["direct"] === "1") return true;
  if (!ftx) return false;
  return (
    !ftx.bank_transaction_id && Boolean(ftx.notes && ftx.notes.startsWith("Baixa direta do título"))
  );
}

export function findTitlePayments(title: Control, allControls: readonly Control[]): Control[] {
  const matched = new Map<string, Control>();
  for (const ctrl of allControls) {
    if (ctrl.kind !== "payment" || ctrl.data["cancelled"]) continue;
    const rowIds = (ctrl.data["rows"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (rowIds.includes(title.id)) {
      matched.set(ctrl.id, ctrl);
    }
  }
  const lastId = title.data["last"];
  if (lastId) {
    const fallback = allControls.find(
      (c) => c.kind === "payment" && c.id === "paid_" + lastId && !c.data["cancelled"],
    );
    if (fallback && !matched.has(fallback.id)) {
      matched.set(fallback.id, fallback);
    }
  }
  return [...matched.values()];
}

export interface TitleActionCapability {
  allowed: boolean;
  reason: string | null;
}

export interface TitleActionsEvaluation {
  isCancelled: boolean;
  isOpen: boolean;
  paidAbs: number;
  hadPayment: boolean;
  payments: Control[];
  directManualCount: number;
  bankReturnCount: number;
  hasPostedProvision: boolean;
  settle: TitleActionCapability;
  edit: TitleActionCapability;
  cancel: TitleActionCapability & { mode: "cancel" | "cancel_with_settlements" };
  remove: TitleActionCapability;
}

export function evaluateTitleActions(
  title: Control,
  ctx: {
    canEdit: boolean;
    closedUntil: string;
    controls: readonly Control[];
    financialById: Map<string, FinancialTransactionRecord>;
    entriesById: Map<string, JournalEntryRecord>;
  },
): TitleActionsEvaluation {
  const { canEdit, closedUntil, controls, financialById, entriesById } = ctx;
  const paidAbs = Math.abs(Number(title.data["paid"] ?? 0));
  const hadPayment =
    paidAbs > 0 ||
    title.data["hadPayment"] === "1" ||
    Math.abs(Number(title.data["reversedPaid"] ?? 0)) > 0;
  const isCancelled = Boolean(title.data["cancel"]);
  const isOpen = Boolean(openAmount(title)) && !isCancelled;
  const payments = findTitlePayments(title, controls);

  const controlsById = new Map(controls.map((c) => [c.id, c]));

  let directManualCount = 0;
  let bankReturnCount = 0;
  let closedReason: string | null = null;
  let reconciledReason: string | null = null;
  let sharedPaymentReason: string | null = null;

  if (closedUntil && title.date && title.date <= closedUntil) {
    closedReason = `Período fechado até ${formatDate(closedUntil)} (vencimento em ${formatDate(title.date)}).`;
  }

  const provId = title.data["provisionEntryId"] || "";
  const provEntry = provId ? entriesById.get(provId) : undefined;
  const hasPostedProvision = Boolean(provId && (!provEntry || provEntry.status === "posted"));
  const provDate = provEntry?.entry_date || title.data["competence"] || title.date;
  if (!closedReason && hasPostedProvision && closedUntil && provDate && provDate <= closedUntil) {
    closedReason = `Período fechado até ${formatDate(closedUntil)} (provisão em ${formatDate(provDate)}).`;
  }

  for (const pay of payments) {
    const movId = pay.data["movement"] ?? "";
    const ftx = movId ? financialById.get(movId) : undefined;
    const payEntryId = pay.data["entryId"] || ftx?.journal_entry_id || "";
    const payEntry = payEntryId ? entriesById.get(payEntryId) : undefined;

    if (isDirectSettlementMovement(ftx, pay)) {
      directManualCount += 1;
    } else if (ftx) {
      bankReturnCount += 1;
    }

    if (ftx?.reconciliation_status === "reconciled" && !reconciledReason) {
      reconciledReason = `Movimentação de ${formatDate(ftx.txn_date)} já conciliada. Desfaça a conciliação antes de cancelar.`;
    }

    const rowIds = (pay.data["rows"] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasOtherActiveTitle = rowIds.some((id) => {
      if (id === title.id) return false;
      const sibling = controlsById.get(id);
      return Boolean(sibling && sibling.kind === "title" && !sibling.data["cancel"]);
    });
    if (hasOtherActiveTitle && !sharedPaymentReason) {
      sharedPaymentReason =
        "Baixa vinculada em lote com outro título ativo. Exclua primeiro o lançamento em Lançamentos.";
    }

    const payDates = [pay.date, ftx?.txn_date, ftx?.competence_date, payEntry?.entry_date].filter(
      (d): d is string => Boolean(d),
    );
    for (const d of payDates) {
      if (!closedReason && closedUntil && d <= closedUntil) {
        closedReason = `Período fechado até ${formatDate(closedUntil)} (baixa em ${formatDate(d)}).`;
        break;
      }
    }
  }

  const readOnlyReason = !canEdit ? "Sem permissão de edição nesta entidade." : null;
  const dueClosedReason =
    closedUntil && title.date && title.date <= closedUntil
      ? `Período fechado até ${formatDate(closedUntil)}.`
      : null;

  const settleReason = !isOpen
    ? isCancelled
      ? "Título cancelado."
      : "Título já liquidado."
    : (readOnlyReason ?? dueClosedReason);

  const editReason = isCancelled
    ? "Títulos cancelados não podem ser editados."
    : paidAbs > 0
      ? "Títulos com baixa não podem ser editados."
      : (readOnlyReason ?? closedReason);

  const cancelMode: "cancel" | "cancel_with_settlements" =
    paidAbs > 0 || payments.length > 0 ? "cancel_with_settlements" : "cancel";

  const cancelReason = isCancelled
    ? "Título já cancelado."
    : (readOnlyReason ?? closedReason ?? reconciledReason ?? sharedPaymentReason);

  const removeReason = hadPayment
    ? "Títulos com baixa registrada não podem ser excluídos."
    : (readOnlyReason ?? closedReason);

  return {
    isCancelled,
    isOpen,
    paidAbs,
    hadPayment,
    payments,
    directManualCount,
    bankReturnCount,
    hasPostedProvision,
    settle: { allowed: settleReason === null, reason: settleReason },
    edit: { allowed: editReason === null, reason: editReason },
    cancel: { allowed: cancelReason === null, reason: cancelReason, mode: cancelMode },
    remove: { allowed: removeReason === null, reason: removeReason },
  };
}

export async function cancelTitle(params: {
  entityId: string;
  ownerId: string;
  title: Control;
  allControls?: readonly Control[];
  financialById?: Map<string, FinancialTransactionRecord>;
  cachedLines?: readonly JournalEntryLineRecord[];
}): Promise<{
  deletedProvisionEntryId: string | null;
  deletedPaymentEntryIds: string[];
  returnedMovements: number;
  deletedDirectMovements: number;
}> {
  assertOnlineForWrite("cancelar título");
  const { entityId, ownerId, title, allControls = [], financialById, cachedLines } = params;
  if (title.data["cancel"]) throw new Error("Este título já está cancelado.");

  const prevPaid = Number(title.data["paid"] ?? 0);
  const paidAbs = Math.abs(prevPaid);
  const payments = findTitlePayments(title, allControls);

  // Collect all journal entry lines outside transaction (getDocs cannot run inside a tx)
  const provisionEntryId = title.data["provisionEntryId"] || "";
  const entryLinesMap = new Map<string, LoadedJournalLineSummary[]>();
  const entryLineIdsMap = new Map<string, string[]>();

  if (provisionEntryId) {
    const loaded = await loadJournalLinesForEntry(entityId, ownerId, provisionEntryId, cachedLines);
    entryLinesMap.set(provisionEntryId, loaded);
    entryLineIdsMap.set(
      provisionEntryId,
      loaded.map((l) => l.id),
    );
  }

  const paymentEntryIds = new Map<string, string>();
  for (const pay of payments) {
    const movId = pay.data["movement"] ?? "";
    const ftx = movId ? financialById?.get(movId) : undefined;
    const payEntryId = pay.data["entryId"] || ftx?.journal_entry_id || "";
    if (payEntryId) {
      paymentEntryIds.set(pay.id, payEntryId);
      if (!entryLineIdsMap.has(payEntryId)) {
        const loaded = await loadJournalLinesForEntry(entityId, ownerId, payEntryId, cachedLines);
        entryLinesMap.set(payEntryId, loaded);
        entryLineIdsMap.set(
          payEntryId,
          loaded.map((l) => l.id),
        );
      }
    }
  }

  const lastEntryId = title.data["lastEntryId"] || "";
  if (
    paidAbs > 0 &&
    lastEntryId &&
    lastEntryId !== provisionEntryId &&
    ![...paymentEntryIds.values()].includes(lastEntryId)
  ) {
    const loaded = await loadJournalLinesForEntry(entityId, ownerId, lastEntryId, cachedLines);
    entryLinesMap.set(lastEntryId, loaded);
    entryLineIdsMap.set(
      lastEntryId,
      loaded.map((l) => l.id),
    );
  }

  let deletedProvisionEntryId: string | null = null;
  const deletedPaymentEntryIds: string[] = [];
  let returnedMovements = 0;
  let deletedDirectMovements = 0;

  await runTransaction(db, async (t) => {
    // 1) ALL READS FIRST (Firestore transaction requirement)
    const periodSnap = await t.get(controlRef(entityId, "period"));
    const titleSnap = await t.get(controlRef(entityId, title.id));
    const provRef = provisionEntryId
      ? doc(db, "entities", entityId, "journal_entries", provisionEntryId)
      : null;
    const provSnap = provRef ? await t.get(provRef) : null;

    const paymentBundle = await Promise.all(
      payments.map(async (pay) => {
        const payRef = controlRef(entityId, pay.id);
        const paySnap = await t.get(payRef);
        const movId = pay.data["movement"] ?? "";
        const ftxRef = movId
          ? doc(db, "entities", entityId, "financial_transactions", movId)
          : null;
        const ftxSnap = ftxRef ? await t.get(ftxRef) : null;
        const entryId =
          paymentEntryIds.get(pay.id) ||
          (ftxSnap?.exists() ? String(ftxSnap.get("journalEntryId") ?? "") : "");
        const entryRef = entryId ? doc(db, "entities", entityId, "journal_entries", entryId) : null;
        const entrySnap = entryRef ? await t.get(entryRef) : null;

        const siblingIds = (pay.data["rows"] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((id) => id && id !== title.id);
        const siblingSnaps = await Promise.all(
          siblingIds.map((sid) => t.get(controlRef(entityId, sid))),
        );

        return {
          pay,
          payRef,
          paySnap,
          movId,
          ftxRef,
          ftxSnap,
          entryId,
          entryRef,
          entrySnap,
          siblingSnaps,
        };
      }),
    );

    const extraEntryRef =
      paidAbs > 0 &&
      lastEntryId &&
      lastEntryId !== provisionEntryId &&
      !paymentBundle.some((b) => b.entryId === lastEntryId)
        ? doc(db, "entities", entityId, "journal_entries", lastEntryId)
        : null;
    const extraEntrySnap = extraEntryRef ? await t.get(extraEntryRef) : null;

    const allLineIds = [...new Set([...entryLineIdsMap.values()].flat())];
    const lockSnaps = await Promise.all(
      allLineIds.map((lid) => t.get(controlRef(entityId, `lock_${lid}`))),
    );

    // 2) VALIDATIONS
    const closedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    checkPeriodOpen(closedUntil, title.date, "Vencimento do título");

    if (!titleSnap.exists()) throw new Error("Título não encontrado.");
    const snapUpdated = titleSnap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "";
    if (snapUpdated !== (title.updated ?? "")) {
      throw new Error("Registro atualizado em outra sessão. Recarregue a página.");
    }
    if (titleSnap.get("data.cancel")) {
      throw new Error("Este título já está cancelado.");
    }
    if (lockSnaps.some((s) => s.exists() && Boolean(s.get("data.match")))) {
      throw new Error(
        "Há partida contábil conciliada neste título. Desfaça a conciliação antes de cancelar.",
      );
    }

    if (provSnap?.exists()) {
      const provDate = String(provSnap.get("entryDate") ?? title.data["competence"] ?? title.date);
      checkPeriodOpen(closedUntil, provDate, "Competência da provisão");
    }

    for (const item of paymentBundle) {
      if (!item.paySnap.exists() || item.paySnap.get("data.cancelled")) continue;
      checkPeriodOpen(closedUntil, item.pay.date, "Data da baixa");
      if (item.siblingSnaps.some((s) => s.exists() && !s.get("data.cancel"))) {
        throw new Error(
          "Esta baixa está vinculada em lote com outro título ativo. Exclua o lançamento em Lançamentos antes de cancelar.",
        );
      }
      if (item.ftxSnap?.exists()) {
        if (item.ftxSnap.get("reconciliationStatus") === "reconciled") {
          throw new Error(
            "A movimentação vinculada a esta baixa já está conciliada. Desfaça a conciliação antes de cancelar.",
          );
        }
        const ftxDate = String(item.ftxSnap.get("txnDate") ?? item.pay.date);
        const ftxComp = String(item.ftxSnap.get("competenceDate") ?? ftxDate);
        checkPeriodOpen(closedUntil, ftxDate, "Data da movimentação");
        checkPeriodOpen(closedUntil, ftxComp, "Competência da movimentação");
      }
      if (item.entrySnap?.exists()) {
        const entryDate = String(item.entrySnap.get("entryDate") ?? item.pay.date);
        checkPeriodOpen(closedUntil, entryDate, "Data do lançamento da baixa");
      }
    }

    if (extraEntrySnap?.exists()) {
      const entryDate = String(extraEntrySnap.get("entryDate") ?? title.date);
      checkPeriodOpen(closedUntil, entryDate, "Data do lançamento da baixa");
    }

    // 3) ALL WRITES — permanent deletion of provision/settlement entries + direct settlement movements
    const deletedEntryIds = new Set<string>();
    const deletedEntriesForAgg: Array<{
      entryDate: string;
      origin: JournalEntryRecord["origin"];
      lines: LoadedJournalLineSummary[];
    }> = [];
    const deletedLineIds: string[] = [];
    const deletedDirectFinIds: string[] = [];
    const returnedFinIds: string[] = [];
    const updatedControls: Control[] = [];
    const nowIso = new Date().toISOString();

    for (const item of paymentBundle) {
      if (!item.paySnap.exists() || item.paySnap.get("data.cancelled")) continue;

      if (item.entryRef && item.entrySnap?.exists() && !deletedEntryIds.has(item.entryId)) {
        deletedEntryIds.add(item.entryId);
        deletedPaymentEntryIds.push(item.entryId);
        const status = String(item.entrySnap.get("status") ?? "posted");
        if (status === "posted" || status === "reversed") {
          deletedEntriesForAgg.push({
            entryDate: String(item.entrySnap.get("entryDate") ?? item.pay.date),
            origin: (String(item.entrySnap.get("origin") ?? "financial") ||
              "financial") as JournalEntryRecord["origin"],
            lines: entryLinesMap.get(item.entryId) ?? [],
          });
        }
        for (const lid of entryLineIdsMap.get(item.entryId) ?? []) {
          t.delete(doc(db, "entities", entityId, "journal_entry_lines", lid));
          deletedLineIds.push(lid);
        }
        t.delete(item.entryRef);
      }

      // Mark payment control as cancelled atomically so direct-settlement delete rule validates via getAfter()
      const cancelledPay: Control = {
        ...item.pay,
        data: {
          ...item.pay.data,
          cancelled: "1",
        },
        updated: nowIso,
      };
      writeControl(t, entityId, ownerId, cancelledPay);
      updatedControls.push(cancelledPay);

      if (item.ftxRef && item.ftxSnap?.exists()) {
        const isDirect =
          item.pay.data["direct"] === "1" ||
          (item.ftxSnap.get("bankTransactionId") == null &&
            String(item.ftxSnap.get("notes") ?? "").startsWith("Baixa direta do título"));
        if (isDirect) {
          deletedDirectMovements += 1;
          t.delete(item.ftxRef);
          deletedDirectFinIds.push(item.ftxSnap.id);
        } else {
          returnedMovements += 1;
          t.update(item.ftxRef, {
            classificationStatus: "pending",
            accountingStatus: "pending",
            journalEntryId: null,
            updatedAt: serverTimestamp(),
          });
          returnedFinIds.push(item.ftxSnap.id);
        }
      }
    }

    if (extraEntryRef && extraEntrySnap?.exists() && !deletedEntryIds.has(lastEntryId)) {
      deletedEntryIds.add(lastEntryId);
      deletedPaymentEntryIds.push(lastEntryId);
      const status = String(extraEntrySnap.get("status") ?? "posted");
      if (status === "posted" || status === "reversed") {
        deletedEntriesForAgg.push({
          entryDate: String(extraEntrySnap.get("entryDate") ?? title.date),
          origin: (String(extraEntrySnap.get("origin") ?? "financial") ||
            "financial") as JournalEntryRecord["origin"],
          lines: entryLinesMap.get(lastEntryId) ?? [],
        });
      }
      for (const lid of entryLineIdsMap.get(lastEntryId) ?? []) {
        t.delete(doc(db, "entities", entityId, "journal_entry_lines", lid));
        deletedLineIds.push(lid);
      }
      t.delete(extraEntryRef);
    }

    if (provRef && provSnap?.exists() && !deletedEntryIds.has(provisionEntryId)) {
      deletedEntryIds.add(provisionEntryId);
      deletedProvisionEntryId = provisionEntryId;
      const status = String(provSnap.get("status") ?? "posted");
      if (status === "posted" || status === "reversed") {
        deletedEntriesForAgg.push({
          entryDate: String(provSnap.get("entryDate") ?? title.data["competence"] ?? title.date),
          origin: (String(provSnap.get("origin") ?? "financial") ||
            "financial") as JournalEntryRecord["origin"],
          lines: entryLinesMap.get(provisionEntryId) ?? [],
        });
      }
      for (const lid of entryLineIdsMap.get(provisionEntryId) ?? []) {
        t.delete(doc(db, "entities", entityId, "journal_entry_lines", lid));
        deletedLineIds.push(lid);
      }
      t.delete(provRef);
    }

    const nextData: Record<string, string> = {
      ...title.data,
      cancel: "1",
      paid: "0",
      provisionEntryId: "",
      lastEntryId: "",
      ...(paidAbs > 0 || payments.length > 0 ? { hadPayment: "1" } : {}),
    };

    const cancelledTitle: Control = {
      ...title,
      data: nextData,
      updated: nowIso,
    };
    writeControl(t, entityId, ownerId, cancelledTitle);
    updatedControls.push(cancelledTitle);

    audit(t, entityId, ownerId, "Cancelamento de título", {
      registro: title.id,
      ...(deletedProvisionEntryId ? { provisaoExcluida: deletedProvisionEntryId } : {}),
      ...(deletedPaymentEntryIds.length
        ? { baixasExcluidas: deletedPaymentEntryIds.join(",") }
        : {}),
      ...(deletedDirectMovements > 0
        ? { movimentosDiretosExcluidos: String(deletedDirectMovements) }
        : {}),
      ...(returnedMovements > 0 ? { extratosDevolvidos: String(returnedMovements) } : {}),
    });

    return {
      deletedEntryIds: [...deletedEntryIds],
      deletedEntriesForAgg,
      deletedLineIds,
      deletedDirectFinIds,
      returnedFinIds,
      updatedControls,
    };
  }).then(async (txOut) => {
    const fresh = await getDoc(controlRef(entityId, title.id));
    if (
      !fresh.exists() ||
      fresh.get("data.cancel") !== "1" ||
      Number(fresh.get("data.paid") ?? 0) !== 0
    ) {
      throw new Error("Não foi possível confirmar o cancelamento no Firestore. Tente novamente.");
    }
    const freshUpdated = fresh.get("updatedAt")?.toDate?.()?.toISOString?.();
    const matched = txOut.updatedControls.find((c) => c.id === title.id);
    if (matched && freshUpdated) matched.updated = freshUpdated;

    await applyLocalMirrorMutation({
      uid: ownerId,
      entityId,
      upserts: [{ collection: "controls", records: txOut.updatedControls }],
      deletes: [
        ...(txOut.deletedLineIds.length > 0
          ? [{ collection: "journal_entry_lines" as const, ids: txOut.deletedLineIds }]
          : []),
        ...(txOut.deletedEntryIds.length > 0
          ? [{ collection: "journal_entries" as const, ids: txOut.deletedEntryIds }]
          : []),
        ...(txOut.deletedDirectFinIds.length > 0
          ? [{ collection: "financial_transactions" as const, ids: txOut.deletedDirectFinIds }]
          : []),
      ],
      ...(txOut.returnedFinIds.length > 0
        ? {
            patches: [
              {
                collection: "financial_transactions" as const,
                ids: txOut.returnedFinIds,
                patch: {
                  classification_status: "pending",
                  accounting_status: "pending",
                  journal_entry_id: null,
                  updated_at: new Date().toISOString(),
                },
              },
            ],
          }
        : {}),
    });

    if (txOut.deletedEntriesForAgg.length > 0) {
      await safeApplyMonthlyAggregateDeltas(
        entityId,
        ownerId,
        buildDeltasFromDraftEntries(txOut.deletedEntriesForAgg, -1),
        -txOut.deletedEntriesForAgg.length,
      );
    }
  });

  return {
    deletedProvisionEntryId,
    deletedPaymentEntryIds,
    returnedMovements,
    deletedDirectMovements,
  };
}

export async function deleteTitle(params: {
  entityId: string;
  ownerId: string;
  title: Control;
  cachedLines?: readonly JournalEntryLineRecord[];
}): Promise<{ deletedProvisionEntryId: string | null }> {
  assertOnlineForWrite("excluir título");
  const { entityId, ownerId, title, cachedLines } = params;
  if (
    Math.abs(Number(title.data["paid"] ?? 0)) > 0 ||
    title.data["hadPayment"] === "1" ||
    Math.abs(Number(title.data["reversedPaid"] ?? 0)) > 0
  ) {
    throw new Error(
      "Títulos com baixa já registrada não podem ser excluídos. Apenas títulos sem baixa podem ser excluídos.",
    );
  }

  const provisionEntryId = title.data["provisionEntryId"] || "";
  const provLines = provisionEntryId
    ? await loadJournalLinesForEntry(entityId, ownerId, provisionEntryId, cachedLines)
    : [];
  const provLineIds = provLines.map((l) => l.id);

  let deletedProvisionEntryId: string | null = null;
  let deletedProvisionMeta: { entryDate: string; origin: JournalEntryRecord["origin"] } | null =
    null;

  await runTransaction(db, async (t) => {
    const periodSnap = await t.get(controlRef(entityId, "period"));
    const titleSnap = await t.get(controlRef(entityId, title.id));
    const provRef = provisionEntryId
      ? doc(db, "entities", entityId, "journal_entries", provisionEntryId)
      : null;
    const provSnap = provRef ? await t.get(provRef) : null;
    const lockSnaps = await Promise.all(
      provLineIds.map((lid) => t.get(controlRef(entityId, `lock_${lid}`))),
    );

    const closedUntil = periodSnap.exists() ? String(periodSnap.get("date") ?? "") : "";
    checkPeriodOpen(closedUntil, title.date, "Vencimento do título");

    if (!titleSnap.exists()) throw new Error("Título já foi excluído.");
    const snapUpdated = titleSnap.get("updatedAt")?.toDate?.()?.toISOString?.() ?? "";
    if (snapUpdated !== (title.updated ?? "")) {
      throw new Error("Registro atualizado em outra sessão. Recarregue a página.");
    }
    if (
      Math.abs(Number(titleSnap.get("data.paid") ?? 0)) > 0 ||
      titleSnap.get("data.hadPayment") === "1" ||
      Math.abs(Number(titleSnap.get("data.reversedPaid") ?? 0)) > 0
    ) {
      throw new Error("Títulos com baixa já registrada não podem ser excluídos.");
    }
    if (lockSnaps.some((s) => s.exists() && Boolean(s.get("data.match")))) {
      throw new Error(
        "A provisão deste título possui partida conciliada. Desconcilie antes de excluir.",
      );
    }

    if (provRef && provSnap?.exists()) {
      const provDate = String(provSnap.get("entryDate") ?? title.data["competence"] ?? title.date);
      const provStatus = String(provSnap.get("status") ?? "posted");
      const provOrigin = (String(provSnap.get("origin") ?? "financial") ||
        "financial") as JournalEntryRecord["origin"];
      checkPeriodOpen(closedUntil, provDate, "Competência da provisão");
      deletedProvisionEntryId = provisionEntryId;
      if (provStatus === "posted" || provStatus === "reversed") {
        deletedProvisionMeta = { entryDate: provDate, origin: provOrigin };
      }
      for (const lid of provLineIds) {
        t.delete(doc(db, "entities", entityId, "journal_entry_lines", lid));
      }
      t.delete(provRef);
    }

    t.delete(controlRef(entityId, title.id));
    audit(t, entityId, ownerId, "Exclusão de título", {
      registro: title.id,
      nome: title.name,
      ...(deletedProvisionEntryId ? { provisaoExcluida: deletedProvisionEntryId } : {}),
    });
  });

  const fresh = await getDoc(controlRef(entityId, title.id));
  if (fresh.exists()) {
    throw new Error("Não foi possível confirmar a exclusão do título no Firestore.");
  }

  await applyLocalMirrorMutation({
    uid: ownerId,
    entityId,
    deletes: [
      ...(deletedProvisionEntryId && provLineIds.length > 0
        ? [{ collection: "journal_entry_lines" as const, ids: provLineIds }]
        : []),
      ...(deletedProvisionEntryId
        ? [{ collection: "journal_entries" as const, ids: [deletedProvisionEntryId] }]
        : []),
      { collection: "controls", ids: [title.id] },
    ],
  });

  const delMeta = deletedProvisionMeta as {
    entryDate: string;
    origin: JournalEntryRecord["origin"];
  } | null;
  if (delMeta && provLines.length > 0) {
    await safeApplyMonthlyAggregateDeltas(
      entityId,
      ownerId,
      buildDeltasFromDraftEntries(
        [{ entryDate: delMeta.entryDate, origin: delMeta.origin, lines: provLines }],
        -1,
      ),
      -1,
    );
  }

  return { deletedProvisionEntryId };
}

const REVENUE_HINT_RE =
  /\b(receita|receitas|venda|vendas|faturamento|recebimento|recebimentos|rendimento|rendimentos|honorario|honorarios|comissao recebida|juros ativos|aluguel recebido|dividendos recebidos|servicos prestados|prestacao de servico)\b/i;
const EXPENSE_HINT_RE =
  /\b(despesa|despesas|custo|custos|salario|salarios|folha|aluguel|energia|agua|telefone|internet|tarifa|tarifas|taxa|taxas|imposto|impostos|tributo|tributos|fornecedor|fornecedores|compra|compras|manutencao|combustivel|alimentacao|frete|juros passivos|encargo|encargos|contabilidade|software|assinatura|marketing|publicidade|viagem|seguro|saude|educacao|lazer|moradia|transporte|deducao|deducoes)\b/i;

export type CategoryDirectionKind = "revenue" | "expense" | "other";

function detectDirectionFromText(text: string): CategoryDirectionKind {
  const norm = normalizeText(text);
  const isRev = REVENUE_HINT_RE.test(norm);
  const isExp = EXPENSE_HINT_RE.test(norm);
  if (isExp && !isRev) return "expense";
  if (isRev && !isExp) return "revenue";
  return "other";
}

/**
 * Deterministically classifies a category as revenue, expense, or other by walking
 * from most specific (category name + leaf account) up through the account's parent hierarchy.
 * Closest explicit revenue/expense signal wins (so e.g. an expense subgroup nested under a revenue
 * parent still resolves to "expense", while a neutrally-named revenue leaf under "Receita Bruta"
 * resolves to "revenue").
 */
export function classifyCategoryDirection(
  category: CategoryRecord,
  accountsById: Map<string, AccountRecord>,
): CategoryDirectionKind {
  const leaf = accountsById.get(category.ledger_account_id);

  // 1) Check category name + leaf account description first
  const leafSignal = detectDirectionFromText(`${category.name} ${leaf?.description ?? ""}`);
  if (leafSignal !== "other") return leafSignal;

  // 2) Walk up the parent account chain in Chart of Accounts
  const visited = new Set<string>();
  let curr = leaf;
  while (curr?.parent_id && !visited.has(curr.parent_id)) {
    visited.add(curr.parent_id);
    const parent = accountsById.get(curr.parent_id);
    if (!parent) break;
    const parentSignal = detectDirectionFromText(parent.description);
    if (parentSignal !== "other") return parentSignal;
    curr = parent;
  }

  return "other";
}

export function filterCategoriesForTitle(
  categories: readonly CategoryRecord[],
  accountsById: Map<string, AccountRecord>,
  sign: -1 | 1,
  showAll: boolean,
): CategoryRecord[] {
  const active = categories
    .filter((c) => c.is_active)
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  if (showAll) return active;

  const targetKind: CategoryDirectionKind = sign === -1 ? "expense" : "revenue";
  const oppositeKind: CategoryDirectionKind = sign === -1 ? "revenue" : "expense";

  const exactMatches: CategoryRecord[] = [];
  const neutralNonOpposite: CategoryRecord[] = [];

  for (const cat of active) {
    const kind = classifyCategoryDirection(cat, accountsById);
    if (kind === targetKind) {
      exactMatches.push(cat);
    } else if (kind !== oppositeKind) {
      neutralNonOpposite.push(cat);
    }
  }

  // Deterministic rule: when target-type categories exist, return ONLY target-type categories
  // (pagar = despesa, receber = receita). Never fall back to opposite-type categories.
  return exactMatches.length > 0 ? exactMatches : neutralNonOpposite;
}

export function findDuplicateTitle(
  existingTitles: readonly Control[],
  sign: -1 | 1,
  candidates: readonly NewTitleInstallmentInput[],
): Control | null {
  const active = existingTitles.filter(
    (r) => r.kind === "title" && r.amount * sign > 0 && !r.data["cancel"],
  );
  for (const cand of candidates) {
    const normCand = normalizeText(cand.name);
    const match = active.find(
      (r) =>
        normalizeText(r.name) === normCand &&
        r.date === cand.dueDate &&
        Math.abs(Number(r.data["original"] ?? Math.abs(r.amount))) === cand.amountCents,
    );
    if (match) return match;
  }
  return null;
}

export { expectedLevel };
