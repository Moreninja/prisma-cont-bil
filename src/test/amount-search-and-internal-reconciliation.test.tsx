import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  compileSearchQuery,
  matchesSearchQuery,
  parseAmountSearchQuery,
} from "@/lib/amount-search";
import {
  ACCOUNT_MATCH_KIND,
  INTERNAL_LOCK_KIND,
  buildInternalReconciliationItems,
  collectActiveInternalMatchedLineIds,
  internalLockId,
  parseInternalMatchGroups,
  suggestExactOneToOneInternalMatches,
  validateInternalReconciliationSelection,
} from "@/lib/internal-reconciliation";
import {
  runInternalAccountReconciliation,
  undoInternalAccountReconciliation,
} from "@/integrations/firebase/internal-reconciliation";
import { evaluateJournalEntriesDeletion } from "@/integrations/firebase/journal-delete";
import {
  filterStatementRows,
  type ReconciliationStatementRow,
} from "@/lib/reconciliation-classify";
import { ledger } from "@/lib/books";
import {
  MIRROR_SCHEMA_VERSION,
  readMirrorCollection,
  replaceMirrorCollection,
  resetMirrorForTests,
  writeSyncState,
} from "@/lib/local-mirror";
import { Grid } from "@/components/workbench/grid";
import { JournalEntriesPage } from "@/components/journal-entries-page";
import type { Control } from "@/integrations/firebase/controls";
import type { AccountRecord, BankTransactionRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";

const mockFirestore = vi.hoisted(() => ({
  runTransaction: vi.fn(),
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  entriesInRange: [] as JournalEntryRecord[],
  linesByEntry: new Map<string, JournalEntryLineRecord[]>(),
  accounts: [] as AccountRecord[],
}));

vi.mock("@/lib/firebase", () => ({
  db: { __mockDb: true },
  auth: { currentUser: { uid: "u_mock", email: "mock@test.local" } },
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
    serverTimestamp: vi.fn(() => "SERVER_TS"),
  };
});

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "u_mock", email: "mock@test.local", displayName: "Mock" },
    authReady: true,
    loading: false,
  }),
}));

vi.mock("@/hooks/use-entity", () => ({
  useEntity: () => ({
    user: { uid: "u_mock", email: "mock@test.local", displayName: "Mock" },
    entity: { id: "e_mock", name: "Entidade Fictícia", functionalCurrency: "BRL", role: "owner" },
    canEdit: true,
  }),
}));

vi.mock("@/hooks/use-period", () => ({
  usePeriod: () => ({
    start: "2026-01-01",
    end: "2026-12-31",
    startInput: "2026-01-01",
    endInput: "2026-12-31",
    dateError: null,
    activePreset: "year",
    setStart: vi.fn(),
    setEnd: vi.fn(),
    applyPreset: vi.fn(),
    restoreValid: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-cadastros", () => ({
  useAccounts: () => ({ data: mockFirestore.accounts, isLoading: false }),
  useBankAccounts: () => ({ data: [], isLoading: false }),
  useCategories: () => ({ data: [], isLoading: false }),
}));

vi.mock("@/hooks/use-financeiro", () => ({
  useJournalEntriesInfinite: () => ({
    data: {
      pages: [
        {
          items: mockFirestore.entriesInRange.slice(0, 50),
          nextCursor: mockFirestore.entriesInRange.length > 50 ? "cursor_50" : null,
          hasMore: mockFirestore.entriesInRange.length > 50,
          totalCount: mockFirestore.entriesInRange.length,
        },
      ],
      pageParams: [null],
    },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    hasNextPage: mockFirestore.entriesInRange.length > 50,
    fetchNextPage: vi.fn(),
    isFetchingNextPage: false,
  }),
  useJournalEntriesInRange: (_entityId: string, _scope: unknown, opts?: { enabled?: boolean }) => ({
    data: opts?.enabled === false ? [] : mockFirestore.entriesInRange,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useJournalEntriesByAccountScoped: () => ({
    data: [],
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useJournalEntryLinesByEntryIds: (_entityId: string, entryIds: readonly string[]) => ({
    data: entryIds.flatMap((id) => mockFirestore.linesByEntry.get(id) ?? []),
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useFinancialTransactionsScoped: () => ({ data: [], isLoading: false }),
  useFinancialSplitsByTxnIds: () => ({ data: [], isLoading: false }),
}));

function makeAccount(id: string, code: string, description: string): AccountRecord {
  return {
    id,
    entity_id: "e_mock",
    code,
    short_code: null,
    description,
    account_type: "analytic",
    parent_id: null,
    level: 3,
    nature: 1,
    currency: null,
    is_active: true,
    allow_classification: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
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
    total_debit: amount,
    total_credit: amount,
    idempotency_key: null,
    reversal_of: null,
    reversed_by: null,
    financial_transaction_id: null,
    created_at: `${date}T10:00:00.000Z`,
    updated_at: `${date}T10:00:00.000Z`,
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
    line_no: lineNo,
    account_id: accountId,
    debit,
    credit,
    memo,
    contact_id: null,
    currency: "BRL",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

afterEach(() => {
  cleanup();
});

describe("1A — Busca exata por valor em centavos (parser, Grid, Conciliação e Lançamentos)", () => {
  it("reconhece todos os formatos brasileiros/decimais/R$/sinal/D-C e rejeita correspondência parcial", () => {
    const exactFormats = [
      "4000",
      "4.000",
      "4.000,00",
      "4000,00",
      "4000.00",
      "4,000.00",
      "R$ 4.000,00",
      "R$4000",
      "r$ 4.000",
    ];
    for (const q of exactFormats) {
      const parsed = parseAmountSearchQuery(q);
      expect(parsed, `formato ${q}`).not.toBeNull();
      expect(parsed?.cents, `centavos de ${q}`).toBe(400000);

      const compiled = compileSearchQuery(q);
      // Casa exatamente R$ 4.000,00 (tanto positivo quanto negativo, débito ou crédito)
      expect(matchesSearchQuery(compiled, { text: "Transferência", signedCents: [400000] })).toBe(
        true,
      );
      expect(matchesSearchQuery(compiled, { text: "Transferência", signedCents: [-400000] })).toBe(
        true,
      );
      expect(matchesSearchQuery(compiled, { text: "Transferência", debitCents: [400000] })).toBe(
        true,
      );
      expect(matchesSearchQuery(compiled, { text: "Transferência", creditCents: [400000] })).toBe(
        true,
      );

      // NÃO faz busca parcial (4.000,50, 14.000,00 e 40.000,00 ficam fora!)
      expect(matchesSearchQuery(compiled, { text: "Transferência", signedCents: [400050] })).toBe(
        false,
      );
      expect(matchesSearchQuery(compiled, { text: "Transferência", signedCents: [1400000] })).toBe(
        false,
      );
      expect(matchesSearchQuery(compiled, { text: "Transferência", signedCents: [4000000] })).toBe(
        false,
      );
    }

    // Centavos com 1 dígito decimal: 4.000,5 -> 400050
    expect(parseAmountSearchQuery("4.000,5")?.cents).toBe(400050);
    expect(parseAmountSearchQuery("4000.5")?.cents).toBe(400050);

    // Sinal negativo explícito respeita sinal / lado crédito
    const neg = compileSearchQuery("-4.000,00");
    expect(matchesSearchQuery(neg, { text: "Saída", signedCents: [-400000] })).toBe(true);
    expect(matchesSearchQuery(neg, { text: "Entrada", signedCents: [400000] })).toBe(false);
    expect(matchesSearchQuery(neg, { text: "Crédito", creditCents: [400000] })).toBe(true);
    expect(matchesSearchQuery(neg, { text: "Débito", debitCents: [400000] })).toBe(false);

    // Sinal positivo explícito respeita sinal / lado débito
    const pos = compileSearchQuery("+R$ 4.000,00");
    expect(matchesSearchQuery(pos, { text: "Entrada", signedCents: [400000] })).toBe(true);
    expect(matchesSearchQuery(pos, { text: "Saída", signedCents: [-400000] })).toBe(false);

    // Lado D / C explícito
    const sideD = compileSearchQuery("4.000,00 D");
    expect(matchesSearchQuery(sideD, { text: "Lançamento", debitCents: [400000] })).toBe(true);
    expect(matchesSearchQuery(sideD, { text: "Lançamento", creditCents: [400000] })).toBe(false);
    const sideC = compileSearchQuery("4000 C");
    expect(matchesSearchQuery(sideC, { text: "Lançamento", creditCents: [400000] })).toBe(true);
    expect(matchesSearchQuery(sideC, { text: "Lançamento", debitCents: [400000] })).toBe(false);

    // Códigos de conta e datas não viram valor monetário e continuam casando texto
    expect(parseAmountSearchQuery("1.1.01")).toBeNull();
    expect(parseAmountSearchQuery("02/01/2026")).toBeNull();
    expect(
      matchesSearchQuery(compileSearchQuery("1.1.01"), {
        text: "1.1.01 Banco Rico",
        signedCents: [110100],
      }),
    ).toBe(true);
  });

  it("filtra exatamente R$ 4.000,00 no Grid sem retornar 4.000,50 nem 14.000,00", () => {
    render(
      <Grid
        headers={["Data", "Descrição", "Débito", "Crédito"]}
        rows={[
          ["02/01/2026", "Transferência exata", 400000, 0],
          ["03/01/2026", "Transferência com centavos", 400050, 0],
          ["04/01/2026", "Transferência maior", 1400000, 0],
        ]}
      />,
    );

    const input = screen.getByLabelText("Buscar na tabela");
    fireEvent.change(input, { target: { value: "4.000,00" } });

    expect(screen.getByText("Transferência exata")).toBeTruthy();
    expect(screen.queryByText("Transferência com centavos")).toBeNull();
    expect(screen.queryByText("Transferência maior")).toBeNull();
  });

  it("filtra por valor exato e sinal em filterStatementRows (Conciliação Bancária)", () => {
    const mkRow = (id: string, amountCents: number, desc: string): ReconciliationStatementRow => {
      const bankTxn: BankTransactionRecord = {
        id,
        entity_id: "e_mock",
        bank_account_id: "bank_1",
        batch_id: "b_1",
        txn_date: "2026-01-02",
        sequence: 1,
        original_description: desc,
        original_history: null,
        complement: null,
        external_id: null,
        amount: amountCents / 100,
        direction: amountCents >= 0 ? "in" : "out",
        bank_balance: null,
        currency: "BRL",
        source_ref: null,
        dedupe_hash: `h_${id}`,
        processing_status: "imported",
        notes: null,
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      };
      return {
        bankTxn,
        financial: null,
        splits: [],
        activeMatch: null,
        matchMode: null,
        amountCents,
        description: desc,
        reference: null,
        categoryId: null,
        categoryName: null,
        ledgerAccountLabel: null,
        matchedEntryId: null,
        matchedEntryDate: null,
        matchedEntryDescription: null,
        matchedEntryMemo: null,
        matchedEntryOrigin: null,
        matchedEntryStatus: null,
        counterpartAccountLabel: null,
        counterpartCategoryName: null,
        counterpartCategoryStatus: null,
        reconciliationWarning: null,
        contactId: null,
        competenceDate: "2026-01-02",
        notes: null,
        isPending: true,
        isClassified: false,
        isPosted: false,
        isLegacyPendingPost: false,
        isReconciled: false,
        isIgnored: false,
        isTransfer: false,
        hasSplits: false,
        hasActiveTitlePayment: false,
        suggestedCategoryId: null,
        suggestedCategoryName: null,
        closedReason: null,
        canClassify: true,
        canIgnore: true,
        canUndoClassification: false,
      };
    };

    const rows = [
      mkRow("bt_out", -400000, "PIX SAIDA"),
      mkRow("bt_in", 400000, "PIX ENTRADA"),
      mkRow("bt_diff", -400050, "PIX QUASE"),
    ];

    expect(
      filterStatementRows({ rows, filter: "pending", search: "4.000,00", direction: "all" }).map(
        (r) => r.bankTxn.id,
      ),
    ).toEqual(["bt_out", "bt_in"]);
    expect(
      filterStatementRows({ rows, filter: "pending", search: "-4.000,00", direction: "all" }).map(
        (r) => r.bankTxn.id,
      ),
    ).toEqual(["bt_out"]);
  });

  it("2A — em Lançamentos, buscar '4.000,00' encontra lançamento além dos 50 paginados e também partida individual em lançamento composto", () => {
    const accA = makeAccount("acc_a", "1.1.01", "Banco Rico");
    const accB = makeAccount("acc_b", "1.1.04", "Transferência entre Contas");
    const accC = makeAccount("acc_c", "4.1.01", "Tarifas");
    mockFirestore.accounts = [accA, accB, accC];

    const entries: JournalEntryRecord[] = [];
    const linesMap = new Map<string, JournalEntryLineRecord[]>();

    // 55 lançamentos de R$ 100,00 (enche a primeira página de 50 itens)
    for (let i = 1; i <= 55; i++) {
      const id = `je_pad_${i}`;
      entries.push(makeEntry(id, "2026-03-10", 100, `Despesa comum #${i}`));
      linesMap.set(id, [
        makeLine(`l_${i}_1`, id, accC.id, 100, 0, 1),
        makeLine(`l_${i}_2`, id, accA.id, 0, 100, 2),
      ]);
    }

    // Item #56 (além da primeira página de 50!): valor total exato R$ 4.000,00
    const jeTarget = makeEntry("je_4000", "2026-01-02", 4000, "Transferência Rico alvo 4k");
    entries.push(jeTarget);
    linesMap.set(jeTarget.id, [
      makeLine("l_4k_1", jeTarget.id, accB.id, 4000, 0, 1),
      makeLine("l_4k_2", jeTarget.id, accA.id, 0, 4000, 2),
    ]);

    // Item #57 (composto total R$ 5.000,00, com uma partida individual de R$ 4.000,00!)
    const jeSplit = makeEntry("je_split", "2026-01-05", 5000, "Pagamento composto com parcela 4k");
    entries.push(jeSplit);
    linesMap.set(jeSplit.id, [
      makeLine("l_sp_1", jeSplit.id, accB.id, 4000, 0, 1),
      makeLine("l_sp_2", jeSplit.id, accC.id, 1000, 0, 2),
      makeLine("l_sp_3", jeSplit.id, accA.id, 0, 5000, 3),
    ]);

    // Item #58: valor próximo R$ 4.000,50 (NÃO deve aparecer em 1A exato!)
    const jeNear = makeEntry("je_near", "2026-01-06", 4000.5, "Pagamento 4000 e cinquenta");
    entries.push(jeNear);
    linesMap.set(jeNear.id, [
      makeLine("l_nr_1", jeNear.id, accC.id, 4000.5, 0, 1),
      makeLine("l_nr_2", jeNear.id, accA.id, 0, 4000.5, 2),
    ]);

    mockFirestore.entriesInRange = entries;
    mockFirestore.linesByEntry = linesMap;
    mockFirestore.getDoc.mockResolvedValue({ exists: () => false, data: () => ({}) });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <JournalEntriesPage />
      </QueryClientProvider>,
    );

    const searchInput = screen.getByPlaceholderText(/valor \(ex\.: 4\.000,00\)/i);
    fireEvent.change(searchInput, { target: { value: "4.000,00" } });

    expect(screen.getByText("Transferência Rico alvo 4k")).toBeTruthy();
    expect(screen.getByText("Pagamento composto com parcela 4k")).toBeTruthy();
    expect(screen.queryByText("Pagamento 4000 e cinquenta")).toBeNull();
    expect(screen.queryByText("Despesa comum #1")).toBeNull();
  });
});

describe("Conciliação interna dentro da mesma conta (3A + 4B + 5A)", () => {
  const accTransfId = "acc_transf";
  const accOtherId = "acc_other";

  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMirrorForTests();
  });

  afterEach(async () => {
    await resetMirrorForTests();
  });

  it("4B + 5A — restringe estritamente ao período filtrado, bloqueia draft/reversed/reversal/opening/closing e já conciliados", () => {
    const entries = [
      // Período anterior (dez/2025) -> DEVE SER EXCLUÍDO (4B!)
      makeEntry("je_prev", "2025-12-28", 4000, "Saldo anterior"),
      // Válidos em jan/2026 na conta accTransfId
      makeEntry("je_d1", "2026-01-02", 4000, "Débito válido 4k"),
      makeEntry("je_c1", "2026-01-03", 4000, "Crédito válido 4k"),
      makeEntry("je_d2", "2026-01-05", 1500, "Débito já conciliado"),
      // Inválidos por status/origem
      makeEntry("je_draft", "2026-01-04", 4000, "Rascunho", { status: "draft" }),
      makeEntry("je_rev", "2026-01-04", 4000, "Estornado", { status: "reversed" }),
      makeEntry("je_reversal", "2026-01-04", 4000, "Estorno", { origin: "reversal" }),
      makeEntry("je_open", "2026-01-01", 4000, "Abertura", { origin: "opening" }),
      makeEntry("je_close", "2026-01-31", 4000, "Encerramento", { origin: "closing" }),
    ];

    const lines = [
      makeLine("l_prev_d", "je_prev", accTransfId, 4000, 0, 1),
      makeLine("l_prev_cp", "je_prev", accOtherId, 0, 4000, 2),
      makeLine("l_d1", "je_d1", accTransfId, 4000, 0, 1),
      makeLine("l_d1_cp", "je_d1", accOtherId, 0, 4000, 2),
      makeLine("l_c1", "je_c1", accTransfId, 0, 4000, 1),
      makeLine("l_c1_cp", "je_c1", accOtherId, 4000, 0, 2),
      makeLine("l_d2", "je_d2", accTransfId, 1500, 0, 1),
      makeLine("l_d2_cp", "je_d2", accOtherId, 0, 1500, 2),
      makeLine("l_draft", "je_draft", accTransfId, 4000, 0, 1),
      makeLine("l_draft_cp", "je_draft", accOtherId, 0, 4000, 2),
      makeLine("l_rev", "je_rev", accTransfId, 4000, 0, 1),
      makeLine("l_rev_cp", "je_rev", accOtherId, 0, 4000, 2),
      makeLine("l_revs", "je_reversal", accTransfId, 0, 4000, 1),
      makeLine("l_revs_cp", "je_reversal", accOtherId, 4000, 0, 2),
      makeLine("l_open", "je_open", accTransfId, 4000, 0, 1),
      makeLine("l_open_cp", "je_open", accOtherId, 0, 4000, 2),
      makeLine("l_close", "je_close", accTransfId, 0, 4000, 1),
      makeLine("l_close_cp", "je_close", accOtherId, 4000, 0, 2),
    ];

    const built = ledger(entries, lines);
    const activeControls: Control[] = [
      {
        id: "imatch_existing",
        kind: ACCOUNT_MATCH_KIND,
        name: "1.1.04 Transferência",
        date: "2026-01-05",
        amount: 150000,
        data: { accountId: accTransfId, debits: "l_d2", credits: "l_other_c", mode: "manual" },
      },
    ];
    const used = collectActiveInternalMatchedLineIds(activeControls, accTransfId);

    const { debits, credits } = buildInternalReconciliationItems({
      accountId: accTransfId,
      rows: built.rows,
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      usedLineIds: used,
    });

    expect(debits.map((d) => d.id)).toEqual(["l_d1"]);
    expect(credits.map((c) => c.id)).toEqual(["l_c1"]);

    // Sugestão 1:1 exata encontra exatamente l_d1 <-> l_c1 (1 dia de diferença)
    const suggestions = suggestExactOneToOneInternalMatches({
      debits,
      credits,
      closedUntil: "",
    });
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.debit.id).toBe("l_d1");
    expect(suggestions[0]?.credit.id).toBe("l_c1");
    expect(suggestions[0]?.daysDiff).toBe(1);
  });

  it("3A — aceita 1:1 e múltiplos N:M com diferença exata R$ 0,00 e bloqueia conciliação parcial, diferença de centavos e período fechado", () => {
    const d4000 = {
      id: "l_d4000",
      entryId: "je_1",
      accountId: accTransfId,
      date: "2026-01-10",
      side: "debit" as const,
      amountCents: 400000,
      description: "Débito 4k",
      memo: null,
      counterpartLabel: "1.1.01 Banco Rico",
    };
    const c2500 = {
      id: "l_c2500",
      entryId: "je_2",
      accountId: accTransfId,
      date: "2026-01-11",
      side: "credit" as const,
      amountCents: 250000,
      description: "Crédito 2.5k",
      memo: null,
      counterpartLabel: "1.1.02 Itaú",
    };
    const c1500 = {
      id: "l_c1500",
      entryId: "je_3",
      accountId: accTransfId,
      date: "2026-01-12",
      side: "credit" as const,
      amountCents: 150000,
      description: "Crédito 1.5k",
      memo: null,
      counterpartLabel: "1.1.03 Nubank",
    };
    const c1499 = { ...c1500, id: "l_c1499", amountCents: 149999 };

    // 1:N exato (4.000,00 = 2.500,00 + 1.500,00) -> OK!
    const okMulti = validateInternalReconciliationSelection({
      accountId: accTransfId,
      debits: [d4000],
      credits: [c2500, c1500],
      usedLineIds: new Set(),
      closedUntil: "",
    });
    expect(okMulti.ok).toBe(true);
    expect(okMulti.diffCents).toBe(0);
    expect(okMulti.latestDate).toBe("2026-01-12");

    // Parcial (4.000,00 x 2.500,00) -> BLOQUEADO!
    const partial = validateInternalReconciliationSelection({
      accountId: accTransfId,
      debits: [d4000],
      credits: [c2500],
      usedLineIds: new Set(),
      closedUntil: "",
    });
    expect(partial.ok).toBe(false);
    expect(partial.diffCents).toBe(150000);

    // Tolerância zero (diferença de 1 centavo) -> BLOQUEADO!
    const oneCentDiff = validateInternalReconciliationSelection({
      accountId: accTransfId,
      debits: [d4000],
      credits: [c2500, c1499],
      usedLineIds: new Set(),
      closedUntil: "",
    });
    expect(oneCentDiff.ok).toBe(false);
    expect(oneCentDiff.diffCents).toBe(1);

    // Período fechado -> BLOQUEADO!
    const closed = validateInternalReconciliationSelection({
      accountId: accTransfId,
      debits: [d4000],
      credits: [c2500, c1500],
      usedLineIds: new Set(),
      closedUntil: "2026-01-10",
    });
    expect(closed.ok).toBe(false);
    expect(closed.error).toMatch(/período fechado/i);
  });

  it("grava atomicamente no Firestore + espelho local + auditoria sem estorno, bloqueia duplicidade, impede exclusão de lançamento e desfaz corretamente", async () => {
    await replaceMirrorCollection("u_mock", "e_mock", "controls", []);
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

    const storeDocs = new Map<string, Record<string, unknown>>();
    const touchedPaths: string[] = [];

    mockFirestore.runTransaction.mockImplementation(
      async (_db: unknown, cb: (tx: unknown) => Promise<unknown>) => {
        const pendingSets: Array<{ path: string; id: string; data: Record<string, unknown> }> = [];
        const tx = {
          get: vi.fn(async (ref: { id: string; path: string }) => {
            const docData = storeDocs.get(ref.id);
            return {
              id: ref.id,
              exists: () => Boolean(docData),
              data: () => docData,
              get: (field: string) => {
                if (!docData) return undefined;
                if (field.startsWith("data.")) {
                  const sub = field.slice("data.".length);
                  return (docData["data"] as Record<string, unknown> | undefined)?.[sub];
                }
                return docData[field];
              },
            };
          }),
          set: vi.fn((ref: { id: string; path: string }, data: Record<string, unknown>) => {
            pendingSets.push({ path: ref.path, id: ref.id, data });
          }),
        };
        const out = await cb(tx);
        for (const s of pendingSets) {
          touchedPaths.push(s.path);
          storeDocs.set(s.id, s.data);
        }
        return out;
      },
    );

    const debitItem = {
      id: "l_d4000",
      entryId: "je_d4000",
      accountId: accTransfId,
      date: "2026-01-02",
      side: "debit" as const,
      amountCents: 400000,
      description: "Transferência saída",
      memo: null,
      counterpartLabel: "1.1.01 Banco Rico",
    };
    const creditItem = {
      id: "l_c4000",
      entryId: "je_c4000",
      accountId: accTransfId,
      date: "2026-01-02",
      side: "credit" as const,
      amountCents: 400000,
      description: "Transferência entrada",
      memo: null,
      counterpartLabel: "1.1.02 Itaú",
    };

    // 1) Conciliar 1:1
    const res = await runInternalAccountReconciliation({
      entityId: "e_mock",
      ownerId: "u_mock",
      accountId: accTransfId,
      accountLabel: "1.1.04 · Transferência entre Contas",
      debits: [debitItem],
      credits: [creditItem],
      usedLineIds: new Set(),
      closedUntil: "",
      mode: "suggested",
    });

    expect(res.matchControl.kind).toBe(ACCOUNT_MATCH_KIND);
    expect(res.matchControl.amount).toBe(400000);
    // ZERO estorno: somente a coleção `controls` foi tocada!
    expect(touchedPaths.every((p) => p.includes("/controls/"))).toBe(true);
    expect(touchedPaths.some((p) => p.includes("journal_entries"))).toBe(false);
    // Auditoria (`log`) registrada!
    const logs = [...storeDocs.values()].filter((d) => d["kind"] === "log");
    expect(logs.some((l) => l["name"] === "Conciliação interna (mesma conta)")).toBe(true);

    // Espelho local atualizado imediatamente!
    const mirrorControls = await readMirrorCollection<Control>("u_mock", "e_mock", "controls");
    const activeGroups = parseInternalMatchGroups(mirrorControls, accTransfId).filter(
      (g) => !g.undone,
    );
    expect(activeGroups).toHaveLength(1);
    expect(
      mirrorControls.some(
        (c) => c.id === internalLockId("l_d4000") && c.kind === INTERNAL_LOCK_KIND,
      ),
    ).toBe(true);

    // 2) Tentativa concorrente de duplicar vínculo na mesma partida -> BLOQUEADA sem sujar espelho!
    await expect(
      runInternalAccountReconciliation({
        entityId: "e_mock",
        ownerId: "u_mock",
        accountId: accTransfId,
        accountLabel: "1.1.04 · Transferência entre Contas",
        debits: [debitItem],
        credits: [creditItem],
        usedLineIds: new Set(), // simula outra aba desatualizada!
        closedUntil: "",
      }),
    ).rejects.toThrow(/já estão conciliadas/i);

    // 3) Exclusão permanente de lançamento fica bloqueada enquanto houver conciliação interna ativa
    const jeD = makeEntry("je_d4000", "2026-01-02", 4000, "Transferência saída");
    const delAnalysisBlocked = evaluateJournalEntriesDeletion({
      selectedEntryIds: [jeD.id],
      allEntries: [jeD],
      allLines: [
        makeLine("l_d4000", jeD.id, accTransfId, 4000, 0, 1),
        makeLine("l_d4000_cp", jeD.id, accOtherId, 0, 4000, 2),
      ],
      allFinancial: [],
      allControls: mirrorControls,
    });
    expect(delAnalysisBlocked.blockers.length).toBeGreaterThan(0);
    expect(delAnalysisBlocked.blockers.some((b) => b.kind === "reconciled")).toBe(true);

    // 4) Desfazer conciliação interna -> sem estorno, registra log, libera locks e atualiza espelho!
    const undoRes = await undoInternalAccountReconciliation({
      entityId: "e_mock",
      ownerId: "u_mock",
      group: activeGroups[0]!,
      closedUntil: "",
    });
    expect(undoRes.matchControl.data["undone"]).toBe("1");
    expect(touchedPaths.some((p) => p.includes("journal_entries"))).toBe(false);

    const logsAfterUndo = [...storeDocs.values()].filter((d) => d["kind"] === "log");
    expect(logsAfterUndo.some((l) => l["name"] === "Desconciliação interna (mesma conta)")).toBe(
      true,
    );

    const mirrorAfterUndo = await readMirrorCollection<Control>("u_mock", "e_mock", "controls");
    expect(collectActiveInternalMatchedLineIds(mirrorAfterUndo, accTransfId).size).toBe(0);

    // Agora exclusão do lançamento não está mais bloqueada por conciliação!
    const delAnalysisUnblocked = evaluateJournalEntriesDeletion({
      selectedEntryIds: [jeD.id],
      allEntries: [jeD],
      allLines: [
        makeLine("l_d4000", jeD.id, accTransfId, 4000, 0, 1),
        makeLine("l_d4000_cp", jeD.id, accOtherId, 0, 4000, 2),
      ],
      allFinancial: [],
      allControls: mirrorAfterUndo,
    });
    expect(delAnalysisUnblocked.blockers).toHaveLength(0);
  });
});
