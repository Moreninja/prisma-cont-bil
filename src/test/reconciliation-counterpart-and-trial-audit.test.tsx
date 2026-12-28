import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildUnifiedStatementRows,
  filterStatementRows,
  resolveReconciledCounterpart,
} from "@/lib/reconciliation-classify";
import {
  evaluateAutoReconciliation,
  filterEligibleLedgerLinesForReconciliation,
} from "@/lib/auto-reconciliation";
import { executeAutoReconciliation } from "@/integrations/firebase/auto-reconciliation";
import { balances, ledger } from "@/lib/books";
import {
  AGG_META_ID,
  AGG_MONTH_KIND,
  AGG_VERSION,
  balancesFromAggregates,
  buildMonthlyAggregatesFromLedger,
  detectMonthlyAggregatesDrift,
} from "@/lib/monthly-aggregates";
import {
  MIRROR_SCHEMA_VERSION,
  replaceMirrorCollection,
  resetMirrorForTests,
  writeSyncState,
} from "@/lib/local-mirror";
import { readMonthlyAggregatesFromMirror } from "@/integrations/firebase/mirror-reads";
import { applyMonthlyAggregateDeltas } from "@/integrations/firebase/monthly-aggregates";
import type { Control } from "@/integrations/firebase/controls";
import type {
  AccountRecord,
  BankTransactionRecord,
  CategoryRecord,
} from "@/integrations/firebase/db";
import type {
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

const mockFirestore = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  runTransaction: vi.fn(),
  writeBatch: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({
  db: { __mockDb: true },
  auth: { currentUser: null },
}));

vi.mock("firebase/firestore", async () => {
  const actual = await vi.importActual<typeof import("firebase/firestore")>("firebase/firestore");
  return {
    ...actual,
    collection: vi.fn((_db, ...segs: string[]) => ({ path: segs.join("/") })),
    doc: vi.fn((_db, ...segs: string[]) => ({
      id: segs[segs.length - 1],
      path: segs.join("/"),
    })),
    getDoc: (...args: unknown[]) => mockFirestore.getDoc(...args),
    getDocs: (...args: unknown[]) => mockFirestore.getDocs(...args),
    runTransaction: (...args: unknown[]) => mockFirestore.runTransaction(...args),
    writeBatch: (...args: unknown[]) => mockFirestore.writeBatch(...args),
    serverTimestamp: vi.fn(() => "SERVER_TS"),
  };
});

function makeAccount(
  id: string,
  code: string,
  description: string,
  nature: 1 | 2 | 3 | 4 = 1,
): AccountRecord {
  return {
    id,
    entity_id: "e_mock",
    code,
    short_code: null,
    description,
    nature,
    account_type: "analytic",
    level: 3,
    parent_id: null,
    currency: null,
    is_active: true,
    allow_classification: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function makeCategory(
  id: string,
  name: string,
  ledgerAccountId: string,
  isActive = true,
): CategoryRecord {
  return {
    id,
    entity_id: "e_mock",
    name,
    ledger_account_id: ledgerAccountId,
    is_active: isActive,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function makeBankTxn(
  id: string,
  date: string,
  amount: number,
  description: string,
): BankTransactionRecord {
  return {
    id,
    entity_id: "e_mock",
    bank_account_id: "bank_rico",
    batch_id: "batch_1",
    txn_date: date,
    amount,
    direction: amount >= 0 ? "in" : "out",
    bank_balance: null,
    currency: "BRL",
    original_description: description,
    original_history: null,
    complement: null,
    external_id: null,
    source_ref: null,
    dedupe_hash: `hash_${id}`,
    sequence: 1,
    processing_status: "imported",
    notes: null,
    created_at: `${date}T10:00:00.000Z`,
    updated_at: `${date}T10:00:00.000Z`,
  };
}

function makeEntry(
  id: string,
  date: string,
  amount: number,
  description: string,
  overrides: Partial<JournalEntryRecord> = {},
): JournalEntryRecord {
  return {
    id,
    entity_id: "e_mock",
    entry_date: date,
    description,
    origin: "manual",
    status: "posted",
    financial_transaction_id: null,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    total_debit: amount,
    total_credit: amount,
    created_at: `${date}T12:00:00.000Z`,
    updated_at: `${date}T12:00:00.000Z`,
    ...overrides,
  };
}

function makeLine(
  id: string,
  entryId: string,
  accountId: string,
  debit: number,
  credit: number,
  lineNo: number,
  memo: string | null = null,
): JournalEntryLineRecord {
  return {
    id,
    entity_id: "e_mock",
    entry_id: entryId,
    account_id: accountId,
    debit,
    credit,
    currency: "BRL",
    memo,
    contact_id: null,
    line_no: lineNo,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

describe("Contrapartida em itens conciliados (automático e manual)", () => {
  const accRico = makeAccount("acc_rico", "1.1.01", "Banco Rico", 1);
  const accTransf = makeAccount("acc_transf", "1.1.04", "Transferência entre Contas", 1);
  const accEnergia = makeAccount("acc_energia", "4.2.01", "Energia Elétrica", 4);
  const accServicos = makeAccount("acc_servicos", "4.2.02", "Serviços de Terceiros", 4);
  const accSemCat = makeAccount("acc_sem_cat", "1.1.09", "Aplicação CDB Rico", 1);

  const accountsById = new Map<string, AccountRecord>([
    [accRico.id, accRico],
    [accTransf.id, accTransf],
    [accEnergia.id, accEnergia],
    [accServicos.id, accServicos],
    [accSemCat.id, accSemCat],
  ]);

  const catEnergia = makeCategory("cat_energia", "Conta de Luz", accEnergia.id, true);
  const catServ1 = makeCategory("cat_serv1", "Consultoria TI", accServicos.id, true);
  const catServ2 = makeCategory("cat_serv2", "Manutenção Predial", accServicos.id, true);

  const categoriesById = new Map<string, CategoryRecord>([
    [catEnergia.id, catEnergia],
    [catServ1.id, catServ1],
    [catServ2.id, catServ2],
  ]);

  it("exibe conta contábil de contrapartida, categoria única derivada e histórico em conciliação automática e manual", () => {
    const btAuto = makeBankTxn("bt_auto", "2026-01-10", -350, "PGTO ENEL JAN");
    const btManualMulti = makeBankTxn("bt_manual_multi", "2026-01-12", -800, "TED FORNECEDOR");
    const btManualUnmapped = makeBankTxn("bt_manual_unmapped", "2026-01-15", -4000, "APLIC CDB");

    // 1) Automático: 1 categoria ativa única na conta 4.2.01
    const jeAuto = makeEntry("je_auto", "2026-01-10", 350, "Despesa energia janeiro 2026");
    const lAutoBank = makeLine("l_auto_b", jeAuto.id, accRico.id, 0, 350, 1);
    const lAutoCp = makeLine("l_auto_cp", jeAuto.id, accEnergia.id, 350, 0, 2, "Fatura #901");

    // 2) Manual fora do período do extrato + conta com 2 categorias ativas
    const jeManualMulti = makeEntry("je_mm", "2026-01-11", 800, "Honorários consultoria");
    const lMmBank = makeLine("l_mm_b", jeManualMulti.id, accRico.id, 0, 800, 1);
    const lMmCp = makeLine("l_mm_cp", jeManualMulti.id, accServicos.id, 800, 0, 2);

    // 3) Manual com conta patrimonial sem categoria vinculada
    const jeManualUnmapped = makeEntry("je_mu", "2026-01-15", 4000, "Aplicação CDB liquidez");
    const lMuBank = makeLine("l_mu_b", jeManualUnmapped.id, accRico.id, 0, 4000, 1);
    const lMuCp = makeLine("l_mu_cp", jeManualUnmapped.id, accSemCat.id, 4000, 0, 2);

    const controls: Control[] = [
      {
        id: "match_auto_1",
        kind: "match",
        name: "Rico",
        date: "2026-01-10",
        amount: -35000,
        data: { bank: btAuto.id, ledger: lAutoBank.id, account: "bank_rico", mode: "auto" },
      },
      {
        id: "match_manual_1",
        kind: "match",
        name: "Rico",
        date: "2026-01-12",
        amount: -80000,
        data: { bank: btManualMulti.id, ledger: lMmBank.id, account: "bank_rico", mode: "manual" },
      },
      {
        id: "match_manual_2",
        kind: "match",
        name: "Rico",
        date: "2026-01-15",
        amount: -400000,
        data: {
          bank: btManualUnmapped.id,
          ledger: lMuBank.id,
          account: "bank_rico",
          mode: "manual",
        },
      },
    ];

    const entries = [jeAuto, jeManualMulti, jeManualUnmapped];
    const allLines = [lAutoBank, lAutoCp, lMmBank, lMmCp, lMuBank, lMuCp];
    const journalEntriesById = new Map(entries.map((e) => [e.id, e]));
    const journalLinesById = new Map(allLines.map((l) => [l.id, l]));
    const journalLinesByEntryId = new Map<string, JournalEntryLineRecord[]>([
      [jeAuto.id, [lAutoBank, lAutoCp]],
      [jeManualMulti.id, [lMmBank, lMmCp]],
      [jeManualUnmapped.id, [lMuBank, lMuCp]],
    ]);

    const { rows } = buildUnifiedStatementRows({
      bankId: "bank_rico",
      bankLedgerAccountId: accRico.id,
      bankTransactions: [btAuto, btManualMulti, btManualUnmapped],
      financial: [],
      splits: [],
      controls,
      categoriesById,
      accountsById,
      journalEntriesById,
      journalLinesById,
      journalLinesByEntryId,
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      closedUntil: "",
    });

    const rAuto = rows.find((r) => r.bankTxn.id === btAuto.id)!;
    expect(rAuto.isReconciled).toBe(true);
    expect(rAuto.matchMode).toBe("auto");
    expect(rAuto.counterpartAccountLabel).toBe("4.2.01 Energia Elétrica");
    expect(rAuto.categoryName).toBe("Conta de Luz");
    expect(rAuto.counterpartCategoryStatus).toBe("derived_unique");
    expect(rAuto.matchedEntryDescription).toBe("Despesa energia janeiro 2026");
    expect(rAuto.matchedEntryMemo).toBe("Fatura #901");
    expect(rAuto.reconciliationWarning).toBeNull();

    const rMulti = rows.find((r) => r.bankTxn.id === btManualMulti.id)!;
    expect(rMulti.matchMode).toBe("manual");
    expect(rMulti.counterpartAccountLabel).toBe("4.2.02 Serviços de Terceiros");
    expect(rMulti.categoryName).toBeNull();
    expect(rMulti.counterpartCategoryName).toBe("Múltiplas categorias");
    expect(rMulti.counterpartCategoryStatus).toBe("ambiguous_multiple");
    expect(rMulti.matchedEntryDescription).toBe("Honorários consultoria");
    expect(rMulti.matchedEntryDate).toBe("2026-01-11");

    const rUnmapped = rows.find((r) => r.bankTxn.id === btManualUnmapped.id)!;
    expect(rUnmapped.counterpartAccountLabel).toBe("1.1.09 Aplicação CDB Rico");
    expect(rUnmapped.counterpartCategoryName).toBe("Sem categoria vinculada");
    expect(rUnmapped.counterpartCategoryStatus).toBe("unmapped");
    expect(rUnmapped.matchedEntryDescription).toBe("Aplicação CDB liquidez");

    // Busca textual encontra conciliado pela contrapartida, categoria derivada ou histórico do lançamento
    expect(
      filterStatementRows({
        rows,
        filter: "reconciled",
        search: "Energia Elétrica",
        direction: "all",
      }).map((r) => r.bankTxn.id),
    ).toEqual([btAuto.id]);
    expect(
      filterStatementRows({
        rows,
        filter: "reconciled",
        search: "Fatura #901",
        direction: "all",
      }).map((r) => r.bankTxn.id),
    ).toEqual([btAuto.id]);
    expect(
      filterStatementRows({
        rows,
        filter: "reconciled",
        search: "Aplicação CDB liquidez",
        direction: "all",
      }).map((r) => r.bankTxn.id),
    ).toEqual([btManualUnmapped.id]);
  });

  it("sinaliza somente leitura vínculos históricos anômalos (estornado, órfão, sem contrapartida externa ou duplicado)", () => {
    const btRev = makeBankTxn("bt_rev", "2026-01-02", -4000, "TRANSF -4000");
    const btOrphan = makeBankTxn("bt_orphan", "2026-01-02", 4000, "TRANSF +4000");
    const btSelf = makeBankTxn("bt_self", "2026-01-03", -100, "AUTO LANC");

    const jeRev = makeEntry("je_rev", "2026-01-02", 4000, "Transferência estornada", {
      status: "reversed",
    });
    const lRevBank = makeLine("l_rev_b", jeRev.id, accRico.id, 0, 4000, 1);
    const lRevCp = makeLine("l_rev_cp", jeRev.id, accTransf.id, 4000, 0, 2);

    const jeSelf = makeEntry("je_self", "2026-01-03", 100, "Lançamento sem contrapartida externa");
    const lSelf1 = makeLine("l_self_1", jeSelf.id, accRico.id, 0, 100, 1);
    const lSelf2 = makeLine("l_self_2", jeSelf.id, accRico.id, 100, 0, 2);

    const controls: Control[] = [
      {
        id: "m_rev",
        kind: "match",
        name: "Rico",
        date: "2026-01-02",
        amount: -400000,
        data: { bank: btRev.id, ledger: lRevBank.id, account: "bank_rico", mode: "auto" },
      },
      {
        id: "m_orphan",
        kind: "match",
        name: "Rico",
        date: "2026-01-02",
        amount: 400000,
        data: {
          bank: btOrphan.id,
          ledger: "linha_excluida_999",
          account: "bank_rico",
          mode: "auto",
        },
      },
      {
        id: "m_self",
        kind: "match",
        name: "Rico",
        date: "2026-01-03",
        amount: -10000,
        data: { bank: btSelf.id, ledger: lSelf1.id, account: "bank_rico", mode: "manual" },
      },
    ];

    const { rows } = buildUnifiedStatementRows({
      bankId: "bank_rico",
      bankLedgerAccountId: accRico.id,
      bankTransactions: [btRev, btOrphan, btSelf],
      financial: [],
      splits: [],
      controls,
      categoriesById,
      accountsById,
      journalEntriesById: new Map([
        [jeRev.id, jeRev],
        [jeSelf.id, jeSelf],
      ]),
      journalLinesById: new Map([
        [lRevBank.id, lRevBank],
        [lRevCp.id, lRevCp],
        [lSelf1.id, lSelf1],
        [lSelf2.id, lSelf2],
      ]),
      journalLinesByEntryId: new Map([
        [jeRev.id, [lRevBank, lRevCp]],
        [jeSelf.id, [lSelf1, lSelf2]],
      ]),
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      closedUntil: "",
    });

    expect(rows.find((r) => r.bankTxn.id === btRev.id)?.reconciliationWarning).toMatch(
      /estornado ou de estorno/i,
    );
    expect(rows.find((r) => r.bankTxn.id === btOrphan.id)?.reconciliationWarning).toMatch(
      /partida contábil ausente ou excluída/i,
    );
    expect(rows.find((r) => r.bankTxn.id === btSelf.id)?.reconciliationWarning).toMatch(
      /sem contrapartida externa/i,
    );

    // Reconciliação marcada apenas no financeiro sem vínculo ativo também alerta
    const orphanFin: FinancialTransactionRecord = {
      id: "ft_orphan",
      entity_id: "e_mock",
      bank_account_id: "bank_rico",
      bank_transaction_id: "bt_no_match",
      txn_date: "2026-01-04",
      competence_date: "2026-01-04",
      description: "Sem match",
      amount: -50,
      currency: "BRL",
      reference: null,
      contact_id: null,
      category_id: null,
      classification_status: "pending",
      accounting_status: "pending",
      reconciliation_status: "reconciled",
      journal_entry_id: null,
      is_transfer: false,
      transfer_pair_txn_id: null,
      has_splits: false,
      ignore_reason: null,
      notes: null,
      created_at: "2026-01-04T00:00:00.000Z",
      updated_at: "2026-01-04T00:00:00.000Z",
    };
    const warnOnlyFin = resolveReconciledCounterpart({
      bankLedgerAccountId: accRico.id,
      activeMatch: null,
      financial: orphanFin,
      categoriesById,
      accountsById,
    });
    expect(warnOnlyFin.reconciliationWarning).toMatch(/sem vínculo de conciliação ativo/i);
  });
});

describe("Auditoria caso fictício Rico 02/01/2026 (-4.000 e +4.000) — blindagem da conciliação automática", () => {
  const accRicoId = "acc_rico";
  const accTransfId = "acc_transf";

  it("não casa -4.000 e +4.000 com par estornado/estorno, nem sem contrapartida externa, e casa somente o lado que tem lançamento real", () => {
    // 1) Par estornado + estorno em 02/01/2026 (+4.000 e -4.000) -> ambos devem ser bloqueados!
    const jeRev = makeEntry("je_rev_orig", "2026-01-02", 4000, "Transf estornada", {
      status: "reversed",
      reversed_by: "je_rev_pair",
    });
    const lRevBank = makeLine("l_rev_b", jeRev.id, accRicoId, 4000, 0, 1);
    const lRevCp = makeLine("l_rev_cp", jeRev.id, accTransfId, 0, 4000, 2);

    const jeReversal = makeEntry("je_rev_pair", "2026-01-02", 4000, "Estorno transf", {
      origin: "reversal",
      reversal_of: jeRev.id,
    });
    const lReversalBank = makeLine("l_revs_b", jeReversal.id, accRicoId, 0, 4000, 1);
    const lReversalCp = makeLine("l_revs_cp", jeReversal.id, accTransfId, 4000, 0, 2);

    // 2) Lançamento sem contrapartida externa (débito e crédito na própria Rico) -> bloqueado!
    const jeSelf = makeEntry("je_self_rico", "2026-01-02", 4000, "Auto lançamento Rico");
    const lSelf1 = makeLine("l_self_d", jeSelf.id, accRicoId, 4000, 0, 1);
    const lSelf2 = makeLine("l_self_c", jeSelf.id, accRicoId, 0, 4000, 2);

    // 3) Apenas 1 lançamento real válido em Transferência entre Contas (saída -4.000 da Rico)
    const jeValid = makeEntry("je_valid_transf", "2026-01-02", 4000, "Transferência Rico -> Itaú");
    const lValidBank = makeLine("l_valid_b", jeValid.id, accRicoId, 0, 4000, 1);
    const lValidCp = makeLine("l_valid_cp", jeValid.id, accTransfId, 4000, 0, 2);

    const allEntries = [jeRev, jeReversal, jeSelf, jeValid];
    const allLines = [
      lRevBank,
      lRevCp,
      lReversalBank,
      lReversalCp,
      lSelf1,
      lSelf2,
      lValidBank,
      lValidCp,
    ];
    const built = ledger(allEntries, allLines);

    const allLinesByEntryId = new Map<string, JournalEntryLineRecord[]>([
      [jeRev.id, [lRevBank, lRevCp]],
      [jeReversal.id, [lReversalBank, lReversalCp]],
      [jeSelf.id, [lSelf1, lSelf2]],
      [jeValid.id, [lValidBank, lValidCp]],
    ]);

    const eligible = filterEligibleLedgerLinesForReconciliation({
      bankLedgerAccountId: accRicoId,
      periodRows: built.rows,
      usedIds: new Set(),
      allLinesByEntryId,
    });

    // Somente lValidBank (-4.000) permanece elegível!
    expect(eligible.map((l) => l.id)).toEqual([lValidBank.id]);

    const plan = evaluateAutoReconciliation({
      statements: [
        { id: "bt_out", date: "2026-01-02", valueCents: -400000, name: "SAIDA -4000" },
        { id: "bt_in", date: "2026-01-02", valueCents: 400000, name: "ENTRADA +4000" },
      ],
      ledgerLines: eligible.map((l) => ({
        id: l.id,
        date: l.date,
        valueCents: l.value,
        name: l.entry.description,
      })),
      closedUntil: "",
    });

    expect(plan.pairs).toHaveLength(1);
    expect(plan.pairs[0]?.statement.id).toBe("bt_out");
    expect(plan.pairs[0]?.ledger.id).toBe(lValidBank.id);
    expect(plan.pendingStatements.map((p) => p.item.id)).toEqual(["bt_in"]);
    expect(plan.pendingStatements[0]?.reason).toBe("no_match");
  });

  it("impede duplicação de mesma partida contábil em dois pares na execução automática", async () => {
    const store = {
      loadControls: vi.fn().mockResolvedValue([]),
      loadClosedUntil: vi.fn().mockResolvedValue(""),
      applyMatchChunk: vi.fn(),
      undoMatchChunk: vi.fn(),
      saveBatchSummaryAndAudit: vi.fn(),
    };

    await expect(
      executeAutoReconciliation(store, {
        bankId: "bank_rico",
        bankName: "Rico",
        ledgerAccountId: accRicoId,
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        pairs: [
          {
            statement: { id: "bt_1", date: "2026-01-02", valueCents: -400000, name: "Saída" },
            ledger: { id: "l_same", date: "2026-01-02", valueCents: -400000, name: "Partida" },
            date: "2026-01-02",
            valueCents: -400000,
          },
          {
            statement: { id: "bt_2", date: "2026-01-02", valueCents: 400000, name: "Entrada" },
            ledger: { id: "l_same", date: "2026-01-02", valueCents: 400000, name: "Partida" },
            date: "2026-01-02",
            valueCents: 400000,
          },
        ],
        pendingStatementsCount: 0,
        pendingLedgerCount: 0,
        allFinancial: [],
        allLines: [],
        closedUntil: "",
      }),
    ).rejects.toThrow(/apareceu duplicada/i);
    expect(store.applyMatchChunk).not.toHaveBeenCalled();
  });
});

describe("Auditoria Balancete 2026 (188 lançamentos e saldo 50.772,10 C) + derivações canônicas sem tocar em dados reais", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMirrorForTests();
  });

  afterEach(async () => {
    await resetMirrorForTests();
  });

  it("deriva agregados mensais canônicos direto do espelho local para 188 lançamentos, bate centavo-a-centavo com o Razão e detecta defasagem antiga em modo somente leitura", async () => {
    const accRico = makeAccount("acc_rico", "1.1.01", "Banco Rico", 1);
    const accTransf = makeAccount("acc_transf", "1.1.04", "Transferência entre Contas", 1);
    const accounts = [accRico, accTransf];

    // Construímos 188 lançamentos fictícios em 2026 em Transferência entre Contas:
    // - 90 débitos de R$ 1.000,00 = +90.000,00
    // - 97 créditos de R$ 1.400,00 = -135.800,00
    // - 1 crédito de R$ 4.972,10 = -4.972,10
    // Saldo final líquido = +90.000,00 - 140.772,10 = -50.772,10 (50.772,10 C — invertido para conta de Ativo!)
    const entries: JournalEntryRecord[] = [];
    const lines: JournalEntryLineRecord[] = [];
    for (let i = 1; i <= 188; i++) {
      const monthNum = String(((i - 1) % 12) + 1).padStart(2, "0");
      const dayNum = String(((i - 1) % 28) + 1).padStart(2, "0");
      const date = `2026-${monthNum}-${dayNum}`;
      const isDebit = i <= 90;
      const amount = i === 188 ? 4972.1 : isDebit ? 1000 : 1400;
      const entryId = `je_t_${i}`;
      entries.push(makeEntry(entryId, date, amount, `Transferência #${i}`));
      if (isDebit) {
        lines.push(makeLine(`l_${i}_1`, entryId, accTransf.id, amount, 0, 1));
        lines.push(makeLine(`l_${i}_2`, entryId, accRico.id, 0, amount, 2));
      } else {
        lines.push(makeLine(`l_${i}_1`, entryId, accRico.id, amount, 0, 1));
        lines.push(makeLine(`l_${i}_2`, entryId, accTransf.id, 0, amount, 2));
      }
    }

    // Gravamos no espelho local + um controle agg_2026-01 propositalmente defasado (faltando R$ 4.000,00)
    const canonical = buildMonthlyAggregatesFromLedger(entries, lines);
    const staleControls: Control[] = [
      canonical.metaControl,
      ...canonical.monthControls.map((c) =>
        c.id === "agg_2026-01"
          ? {
              ...c,
              data: {
                ...c.data,
                [`a_${accTransf.id}`]: "0:0", // defasagem artificial para comprovar detecção
              },
            }
          : c,
      ),
    ];

    await replaceMirrorCollection("u_mock", "e_mock", "journal_entries", entries);
    await replaceMirrorCollection("u_mock", "e_mock", "journal_entry_lines", lines);
    await replaceMirrorCollection("u_mock", "e_mock", "controls", staleControls);
    await writeSyncState({
      scopeKey: "u_mock::e_mock",
      uid: "u_mock",
      entityId: "e_mock",
      schemaVersion: MIRROR_SCHEMA_VERSION,
      initialized: true,
      initializedAt: Date.now(),
      lastDeltaAt: Date.now(),
      metaRev: "rev_1",
      cursors: {},
    });

    const snap = await readMonthlyAggregatesFromMirror("u_mock", "e_mock");
    expect(snap).not.toBeNull();
    expect(snap?.initialized).toBe(true);
    // Zero leituras no Firestore!
    expect(mockFirestore.getDoc).not.toHaveBeenCalled();
    expect(mockFirestore.getDocs).not.toHaveBeenCalled();

    // Detectou a defasagem antiga em 2026-01 somente leitura
    expect(snap?.drift).not.toBeNull();
    expect(snap?.drift?.driftedMonths).toEqual(["2026-01"]);

    // Balancete via agregados canônicos bate centavo-a-centavo com o Razão real
    const trialFromAgg = balancesFromAggregates(
      accounts,
      snap!.byMonth,
      "2026-01-01",
      "2026-12-31",
    );
    const builtBook = ledger(entries, lines);
    const trialFromLines = balances(accounts, builtBook.rows, "2026-01-01", "2026-12-31");

    const rowAgg = trialFromAgg.find((r) => r.account.id === accTransf.id)!;
    const rowLines = trialFromLines.find((r) => r.account.id === accTransf.id)!;
    expect(rowAgg.debit).toBe(rowLines.debit);
    expect(rowAgg.credit).toBe(rowLines.credit);
    expect(rowAgg.balance).toBe(-5077210); // 50.772,10 C
    expect(rowAgg.balance).toBe(rowLines.balance);
    expect(builtBook.rows.filter((r) => r.account_id === accTransf.id)).toHaveLength(188);

    // Sem defasagem, detectMonthlyAggregatesDrift retorna null
    expect(detectMonthlyAggregatesDrift(canonical.byMonth, canonical.byMonth)).toBeNull();
  });

  it("applyMonthlyAggregateDeltas lê também shards além do p2 (ex.: agg_2026-01_p3) sem perder dados", async () => {
    const readIds: string[] = [];
    const writtenIds: string[] = [];
    const fakeDocs = new Map<string, Record<string, unknown>>([
      [
        AGG_META_ID,
        {
          kind: "agg_meta",
          name: "Meta",
          date: "2026-01-01",
          amount: 10,
          data: { version: AGG_VERSION, months: "2026-01" },
        },
      ],
      [
        "agg_2026-01",
        {
          kind: AGG_MONTH_KIND,
          name: "Resumo 2026-01",
          date: "2026-01-01",
          amount: 1,
          data: { _v: AGG_VERSION, _ym: "2026-01", _shard: "0", a_acc1: "100:0" },
        },
      ],
      [
        "agg_2026-01_p2",
        {
          kind: AGG_MONTH_KIND,
          name: "Resumo 2026-01 (2)",
          date: "2026-01-01",
          amount: 1,
          data: { _v: AGG_VERSION, _ym: "2026-01", _shard: "1", a_acc2: "200:0" },
        },
      ],
      [
        "agg_2026-01_p3",
        {
          kind: AGG_MONTH_KIND,
          name: "Resumo 2026-01 (3)",
          date: "2026-01-01",
          amount: 1,
          data: { _v: AGG_VERSION, _ym: "2026-01", _shard: "2", a_acc3: "300:0" },
        },
      ],
    ]);

    mockFirestore.runTransaction.mockImplementationOnce(
      async (_db: unknown, cb: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          get: vi.fn(async (ref: { id: string }) => {
            readIds.push(ref.id);
            const data = fakeDocs.get(ref.id);
            return {
              id: ref.id,
              exists: () => Boolean(data),
              data: () => data,
              get: (field: string) => {
                if (!data) return undefined;
                if (field === "data.version") {
                  return (data["data"] as Record<string, string>)["version"];
                }
                return data[field];
              },
            };
          }),
          set: vi.fn((ref: { id: string }) => {
            writtenIds.push(ref.id);
          }),
        };
        return cb(tx);
      },
    );

    const updated = await applyMonthlyAggregateDeltas(
      "e_mock",
      "u_mock",
      [
        {
          month: "2026-01",
          entryDate: "2026-01-15",
          accountId: "acc3",
          origin: "manual",
          debitCents: 500,
          creditCents: 0,
        },
      ],
      1,
    );

    expect(readIds).toContain("agg_2026-01_p3");
    expect(updated).not.toBeNull();
    const mergedData = Object.assign({}, ...updated!.map((c) => c.data));
    // acc3 preserved previous 300 and added 500 = 800, while acc1 and acc2 were preserved!
    expect(mergedData["a_acc1"]).toBe("100:0");
    expect(mergedData["a_acc2"]).toBe("200:0");
    expect(mergedData["a_acc3"]).toBe("800:0");
    expect(writtenIds).toContain("agg_meta");
  });
});
