import { describe, expect, it } from "vitest";
import {
  buildFinancialJournalLines,
  buildJournalEntryDisplayRows,
  buildReversalLines,
  buildTransferJournalLines,
  detectTransferPairs,
  findMatchingRule,
  validateJournalEntryLines,
  validateSplits,
  type BankAccountLike,
  type CategoryLike,
  type ChartAccountLike,
  type FinancialTxnLike,
  type RuleLike,
} from "@/lib/accounting";

const accounts: ChartAccountLike[] = [
  {
    id: "acc_syn",
    code: "1.1",
    description: "Disponibilidades",
    account_type: "synthetic",
    is_active: true,
  },
  {
    id: "acc_bank_a",
    code: "1.1.01",
    description: "Banco Alfa",
    account_type: "analytic",
    is_active: true,
  },
  {
    id: "acc_bank_b",
    code: "1.1.02",
    description: "Banco Beta",
    account_type: "analytic",
    is_active: true,
  },
  {
    id: "acc_rev",
    code: "3.1.01",
    description: "Receita de Serviços",
    account_type: "analytic",
    is_active: true,
  },
  {
    id: "acc_exp1",
    code: "4.1.01",
    description: "Despesas com Software",
    account_type: "analytic",
    is_active: true,
  },
  {
    id: "acc_exp2",
    code: "4.1.02",
    description: "Tarifas Bancárias",
    account_type: "analytic",
    is_active: true,
  },
  {
    id: "acc_inactive",
    code: "4.1.99",
    description: "Conta Antiga",
    account_type: "analytic",
    is_active: false,
  },
];
const accountsById = new Map(accounts.map((a) => [a.id, a]));

const bankA: BankAccountLike = {
  id: "bank_a",
  institution_name: "Banco Alfa",
  name: "Conta Corrente",
  ledger_account_id: "acc_bank_a",
  currency: "BRL",
};
const bankB: BankAccountLike = {
  id: "bank_b",
  institution_name: "Banco Beta",
  name: "Conta Pagamentos",
  ledger_account_id: "acc_bank_b",
  currency: "BRL",
};

const categories: CategoryLike[] = [
  { id: "cat_rev", name: "Serviços Prestados", ledger_account_id: "acc_rev", is_active: true },
  { id: "cat_soft", name: "Assinaturas Software", ledger_account_id: "acc_exp1", is_active: true },
  { id: "cat_fee", name: "Tarifas", ledger_account_id: "acc_exp2", is_active: true },
  { id: "cat_bad", name: "Categoria Inativa", ledger_account_id: "acc_inactive", is_active: true },
];
const categoriesById = new Map(categories.map((c) => [c.id, c]));

describe("Phase 3 — Classification Rules", () => {
  it("picks the highest-priority (lowest number) active matching rule", () => {
    const rules: RuleLike[] = [
      {
        id: "r_low",
        name: "Regra Genérica",
        priority: 50,
        is_active: true,
        match_type: "contains",
        pattern: "tarifa",
        institution_name: null,
        bank_account_id: null,
        direction: "out",
        min_amount: null,
        max_amount: null,
        set_contact_id: null,
        set_category_id: "cat_soft",
        set_reference: null,
      },
      {
        id: "r_high",
        name: "Tarifa Banco Alfa",
        priority: 10,
        is_active: true,
        match_type: "starts_with",
        pattern: "tarifa mensal",
        institution_name: "Alfa",
        bank_account_id: "bank_a",
        direction: "out",
        min_amount: 10,
        max_amount: 100,
        set_contact_id: "cnt_1",
        set_category_id: "cat_fee",
        set_reference: "Tarifa pacote",
      },
      {
        id: "r_disabled",
        name: "Inativa Prioritária",
        priority: 1,
        is_active: false,
        match_type: "contains",
        pattern: "tarifa",
        institution_name: null,
        bank_account_id: null,
        direction: null,
        min_amount: null,
        max_amount: null,
        set_contact_id: null,
        set_category_id: "cat_rev",
        set_reference: null,
      },
    ];

    const matched = findMatchingRule(
      rules,
      {
        bank_account_id: "bank_a",
        description: "TARIFA MENSAL CONTA PJ",
        reference: null,
        amount: -39.9,
      },
      bankA,
    );
    expect(matched?.id).toBe("r_high");
  });

  it("respects direction and amount bounds", () => {
    const rules: RuleLike[] = [
      {
        id: "r_in",
        name: "Somente entradas acima de 500",
        priority: 10,
        is_active: true,
        match_type: "contains",
        pattern: "pix",
        institution_name: null,
        bank_account_id: null,
        direction: "in",
        min_amount: 500,
        max_amount: null,
        set_contact_id: null,
        set_category_id: "cat_rev",
        set_reference: null,
      },
    ];

    expect(
      findMatchingRule(
        rules,
        { bank_account_id: "bank_a", description: "PIX enviado", reference: null, amount: -600 },
        bankA,
      ),
    ).toBeNull();
    expect(
      findMatchingRule(
        rules,
        { bank_account_id: "bank_a", description: "PIX recebido", reference: null, amount: 400 },
        bankA,
      ),
    ).toBeNull();
    expect(
      findMatchingRule(
        rules,
        { bank_account_id: "bank_a", description: "PIX recebido", reference: null, amount: 750 },
        bankA,
      )?.id,
    ).toBe("r_in");
  });
});

describe("Phase 3 — Transfer Detection", () => {
  const baseTxn = (over: Partial<FinancialTxnLike>): FinancialTxnLike => ({
    id: "t",
    bank_account_id: "bank_a",
    txn_date: "2026-03-10",
    competence_date: "2026-03-10",
    description: "Transferência",
    contact_id: null,
    category_id: null,
    reference: null,
    amount: -1000,
    currency: "BRL",
    classification_status: "pending",
    accounting_status: "pending",
    is_transfer: false,
    has_splits: false,
    ...over,
  });

  it("detects matching outgoing/incoming pairs across distinct banks within 2 days", () => {
    const pairs = detectTransferPairs([
      baseTxn({ id: "out_1", bank_account_id: "bank_a", txn_date: "2026-03-10", amount: -1500 }),
      baseTxn({ id: "in_1", bank_account_id: "bank_b", txn_date: "2026-03-11", amount: 1500 }),
      // Same bank should not match
      baseTxn({ id: "out_same", bank_account_id: "bank_a", txn_date: "2026-03-10", amount: -200 }),
      baseTxn({ id: "in_same", bank_account_id: "bank_a", txn_date: "2026-03-10", amount: 200 }),
      // > 2 days should not match
      baseTxn({ id: "out_far", bank_account_id: "bank_a", txn_date: "2026-03-01", amount: -300 }),
      baseTxn({ id: "in_far", bank_account_id: "bank_b", txn_date: "2026-03-06", amount: 300 }),
    ]);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.outgoing.id).toBe("out_1");
    expect(pairs[0]?.incoming.id).toBe("in_1");
    expect(pairs[0]?.amount).toBe(1500);
    expect(pairs[0]?.daysDiff).toBe(1);
  });
});

describe("Phase 3 — Splits & Double-Entry Engine", () => {
  it("validates exact split allocation", () => {
    const ok = validateSplits(-100.55, [
      { category_id: "cat_soft", contact_id: null, reference: null, amount: 60.2 },
      { category_id: "cat_fee", contact_id: null, reference: null, amount: 40.35 },
    ]);
    expect(ok.valid).toBe(true);
    expect(ok.remaining).toBe(0);

    const bad = validateSplits(-100.55, [
      { category_id: "cat_soft", contact_id: null, reference: null, amount: 60 },
      { category_id: "cat_fee", contact_id: null, reference: null, amount: 40 },
    ]);
    expect(bad.valid).toBe(false);
    expect(bad.remaining).toBe(0.55);
  });

  it("builds balanced double-entry lines for expense with splits", () => {
    const txn: FinancialTxnLike = {
      id: "ftx_1",
      bank_account_id: "bank_a",
      txn_date: "2026-03-15",
      competence_date: "2026-03-15",
      description: "Fatura consolidada",
      contact_id: "cnt_1",
      category_id: null,
      reference: "NF 900",
      amount: -250,
      currency: "BRL",
      classification_status: "classified",
      accounting_status: "pending",
      is_transfer: false,
      has_splits: true,
    };

    const built = buildFinancialJournalLines({
      txn,
      bankAccount: bankA,
      categoriesById,
      accountsById,
      splits: [
        { category_id: "cat_soft", contact_id: null, reference: "Licença", amount: 200 },
        { category_id: "cat_fee", contact_id: null, reference: "Taxa", amount: 50 },
      ],
    });

    expect(built.totalDebit).toBe(250);
    expect(built.totalCredit).toBe(250);
    expect(built.lines).toHaveLength(3);
    // Bank credited for outflow
    expect(built.lines[0]).toMatchObject({ account_id: "acc_bank_a", debit: 0, credit: 250 });
    expect(built.lines[1]).toMatchObject({ account_id: "acc_exp1", debit: 200, credit: 0 });
    expect(built.lines[2]).toMatchObject({ account_id: "acc_exp2", debit: 50, credit: 0 });
    expect(validateJournalEntryLines(built.lines, accountsById).valid).toBe(true);
  });

  it("builds transfer journal entry between two bank ledger accounts only", () => {
    const outTxn: FinancialTxnLike = {
      id: "o1",
      bank_account_id: "bank_a",
      txn_date: "2026-03-12",
      competence_date: "2026-03-12",
      description: "TED enviada",
      contact_id: null,
      category_id: null,
      reference: null,
      amount: -800,
      currency: "BRL",
      classification_status: "pending",
      accounting_status: "pending",
      is_transfer: false,
      has_splits: false,
    };
    const inTxn: FinancialTxnLike = {
      ...outTxn,
      id: "i1",
      bank_account_id: "bank_b",
      description: "TED recebida",
      amount: 800,
    };

    const built = buildTransferJournalLines({
      outgoing: outTxn,
      incoming: inTxn,
      outgoingBank: bankA,
      incomingBank: bankB,
      accountsById,
    });
    expect(built.lines[0]).toMatchObject({ account_id: "acc_bank_b", debit: 800, credit: 0 });
    expect(built.lines[1]).toMatchObject({ account_id: "acc_bank_a", debit: 0, credit: 800 });
    expect(validateJournalEntryLines(built.lines, accountsById).valid).toBe(true);
  });

  it("rejects synthetic accounts, inactive accounts, XOR violations, and unbalanced lines", () => {
    expect(
      validateJournalEntryLines(
        [
          {
            account_id: "acc_syn",
            debit: 100,
            credit: 0,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
          {
            account_id: "acc_bank_a",
            debit: 0,
            credit: 100,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
        ],
        accountsById,
      ).valid,
    ).toBe(false);

    expect(
      validateJournalEntryLines(
        [
          {
            account_id: "acc_inactive",
            debit: 100,
            credit: 0,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
          {
            account_id: "acc_bank_a",
            debit: 0,
            credit: 100,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
        ],
        accountsById,
      ).valid,
    ).toBe(false);

    expect(
      validateJournalEntryLines(
        [
          {
            account_id: "acc_exp1",
            debit: 100,
            credit: 10,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
          {
            account_id: "acc_bank_a",
            debit: 0,
            credit: 90,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
        ],
        accountsById,
      ).valid,
    ).toBe(false);

    expect(
      validateJournalEntryLines(
        [
          {
            account_id: "acc_exp1",
            debit: 100,
            credit: 0,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
          {
            account_id: "acc_bank_a",
            debit: 0,
            credit: 95,
            memo: null,
            contact_id: null,
            currency: "BRL",
          },
        ],
        accountsById,
      ).valid,
    ).toBe(false);
  });

  it("inverts debits and credits when building reversal lines", () => {
    const rev = buildReversalLines([
      {
        account_id: "acc_exp1",
        debit: 120,
        credit: 0,
        memo: "Original",
        contact_id: "c1",
        currency: "BRL",
      },
      {
        account_id: "acc_bank_a",
        debit: 0,
        credit: 120,
        memo: "Original",
        contact_id: "c1",
        currency: "BRL",
      },
    ]);
    expect(rev[0]).toMatchObject({ account_id: "acc_exp1", debit: 0, credit: 120 });
    expect(rev[1]).toMatchObject({ account_id: "acc_bank_a", debit: 120, credit: 0 });
    expect(validateJournalEntryLines(rev, accountsById).valid).toBe(true);
  });

  it("pairs 1:1, N:1 split, and N:M journal entries into display rows", () => {
    const categoryByLedgerAccountId = new Map(categories.map((c) => [c.ledger_account_id, c]));

    // 1:1 financial entry
    const simple = buildJournalEntryDisplayRows({
      origin: "financial",
      lines: [
        {
          id: "l1",
          line_no: 1,
          account_id: "acc_bank_a",
          debit: 0,
          credit: 150,
          memo: "NF 12",
          currency: "BRL",
        },
        {
          id: "l2",
          line_no: 2,
          account_id: "acc_exp1",
          debit: 150,
          credit: 0,
          memo: "NF 12",
          currency: "BRL",
        },
      ],
      linkedTxn: {
        category_id: "cat_soft",
        reference: "NF 12",
        description: "Assinatura mensal",
        has_splits: false,
      },
      linkedSplits: [],
      categoriesById,
      categoryByLedgerAccountId,
      fallbackCurrency: "BRL",
    });
    expect(simple.isCompound).toBe(false);
    expect(simple.rows).toHaveLength(1);
    expect(simple.rows[0]).toMatchObject({
      debitAccountId: "acc_exp1",
      creditAccountId: "acc_bank_a",
      amount: 150,
      categoryName: "Assinaturas Software",
      reference: "NF 12",
    });

    // N:1 outflow with splits
    const splitRes = buildJournalEntryDisplayRows({
      origin: "financial",
      lines: [
        {
          id: "s1",
          line_no: 1,
          account_id: "acc_bank_a",
          debit: 0,
          credit: 250,
          memo: "Fatura",
          currency: "BRL",
        },
        {
          id: "s2",
          line_no: 2,
          account_id: "acc_exp1",
          debit: 200,
          credit: 0,
          memo: "Licença",
          currency: "BRL",
        },
        {
          id: "s3",
          line_no: 3,
          account_id: "acc_exp2",
          debit: 50,
          credit: 0,
          memo: "Taxa",
          currency: "BRL",
        },
      ],
      linkedTxn: {
        category_id: null,
        reference: "NF 900",
        description: "Fatura consolidada",
        has_splits: true,
      },
      linkedSplits: [
        { category_id: "cat_soft", contact_id: null, reference: "Licença", amount: 200 },
        { category_id: "cat_fee", contact_id: null, reference: "Taxa", amount: 50 },
      ],
      categoriesById,
      categoryByLedgerAccountId,
      fallbackCurrency: "BRL",
    });
    expect(splitRes.isCompound).toBe(true);
    expect(splitRes.isUnpaired).toBe(false);
    expect(splitRes.rows).toHaveLength(2);
    expect(splitRes.rows[0]).toMatchObject({
      debitAccountId: "acc_exp1",
      creditAccountId: "acc_bank_a",
      creditShared: false,
      amount: 200,
      categoryName: "Assinaturas Software",
      reference: "Licença",
    });
    expect(splitRes.rows[1]).toMatchObject({
      debitAccountId: "acc_exp2",
      creditAccountId: "acc_bank_a",
      creditShared: true,
      amount: 50,
      categoryName: "Tarifas",
      reference: "Taxa",
    });

    // N:M manual compound entry (2 debits + 2 credits)
    const nm = buildJournalEntryDisplayRows({
      origin: "manual",
      lines: [
        {
          id: "m1",
          line_no: 1,
          account_id: "acc_exp1",
          debit: 70,
          credit: 0,
          memo: "Parte A",
          currency: "BRL",
        },
        {
          id: "m2",
          line_no: 2,
          account_id: "acc_exp2",
          debit: 30,
          credit: 0,
          memo: "Parte B",
          currency: "BRL",
        },
        {
          id: "m3",
          line_no: 3,
          account_id: "acc_bank_a",
          debit: 0,
          credit: 50,
          memo: "Pgto A",
          currency: "BRL",
        },
        {
          id: "m4",
          line_no: 4,
          account_id: "acc_bank_b",
          debit: 0,
          credit: 50,
          memo: "Pgto B",
          currency: "BRL",
        },
      ],
      linkedTxn: null,
      linkedSplits: [],
      categoriesById,
      categoryByLedgerAccountId,
      fallbackCurrency: "BRL",
    });
    expect(nm.isCompound).toBe(true);
    expect(nm.isUnpaired).toBe(true);
    expect(nm.rows).toHaveLength(4);
    expect(nm.rows[0]).toMatchObject({
      side: "debit",
      debitAccountId: "acc_exp1",
      creditAccountId: null,
      amount: 70,
    });
    expect(nm.rows[2]).toMatchObject({
      side: "credit",
      debitAccountId: null,
      creditAccountId: "acc_bank_a",
      amount: 50,
    });
  });
});
