import { describe, expect, it, beforeEach, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { AccountRecord } from "@/integrations/firebase/db";
import type {
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import type { Control } from "@/integrations/firebase/controls";
import { balances, ledger, summarizeResult } from "@/lib/books";
import {
  AGG_SHARD_KEY_LIMIT,
  applyDeltasToMonthControls,
  balancesFromAggregates,
  buildDeltasFromEntriesAndLines,
  buildMonthlyAggregatesFromLedger,
  cumulativeBalancesThroughMonth,
  getPartialBoundaryMonths,
  isFullMonthRange,
  parseMonthlyControlData,
  summarizeResultFromAggregates,
} from "@/lib/monthly-aggregates";
import {
  isMissingIndexError,
  resetMissingIndexCacheForTests,
  runWithIndexFallback,
} from "@/integrations/firebase/query-utils";
import { clearCatalogCache, readCatalogCache, writeCatalogCache } from "@/lib/catalog-cache";
import {
  invalidateLedgerDerivedCaches,
  patchCatalogItemFields,
  patchControlsInCache,
  patchItemInFlatAndPagedCaches,
  removeCatalogItem,
} from "@/lib/query-cache-patch";

function mkAccount(
  id: string,
  code: string,
  nature: number,
  account_type: "synthetic" | "analytic",
  parent_id: string | null = null,
): AccountRecord {
  return {
    id,
    entity_id: "ent-1",
    code,
    short_code: null,
    description: `Conta ${code}`,
    account_type,
    allow_classification: account_type === "analytic",
    nature,
    level: code.split(".").length,
    currency: "BRL",
    parent_id,
    is_active: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

function mkEntry(
  id: string,
  entry_date: string,
  origin: JournalEntryRecord["origin"],
  status: JournalEntryRecord["status"] = "posted",
  reversal_of: string | null = null,
): JournalEntryRecord {
  return {
    id,
    entity_id: "ent-1",
    entry_date,
    origin,
    description: `Entry ${id}`,
    status,
    total_debit: 100,
    total_credit: 100,
    financial_transaction_id: null,
    idempotency_key: null,
    reversal_of,
    reversed_by: null,
    created_at: `${entry_date}T12:00:00.000Z`,
    updated_at: `${entry_date}T12:00:00.000Z`,
  };
}

function mkLine(
  id: string,
  entry_id: string,
  account_id: string,
  debit: number,
  credit: number,
): JournalEntryLineRecord {
  return {
    id,
    entity_id: "ent-1",
    entry_id,
    line_no: 1,
    account_id,
    debit,
    credit,
    currency: "BRL",
    memo: null,
    contact_id: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

describe("Monthly aggregates — exact centavo-for-centavo parity with books.ts", () => {
  const accounts: AccountRecord[] = [
    mkAccount("s-ativo", "1", 1, "synthetic", null),
    mkAccount("a-banco", "1.1", 1, "analytic", "s-ativo"),
    mkAccount("s-passivo", "2", 2, "synthetic", null),
    mkAccount("a-forn", "2.1", 2, "analytic", "s-passivo"),
    mkAccount("s-pl", "3", 3, "synthetic", null),
    mkAccount("a-cap", "3.1", 3, "analytic", "s-pl"),
    mkAccount("s-res", "4", 4, "synthetic", null),
    mkAccount("a-rec", "4.1", 4, "analytic", "s-res"),
    mkAccount("a-desp", "4.2", 4, "analytic", "s-res"),
  ];
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  const entries: JournalEntryRecord[] = [
    // Day-01 opening entry in Jan
    mkEntry("e-open", "2026-01-01", "opening", "posted"),
    // Normal revenue in Jan
    mkEntry("e-jan-rev", "2026-01-15", "financial", "posted"),
    // Normal expense in Feb
    mkEntry("e-feb-exp", "2026-02-10", "manual", "posted"),
    // Reversed + reversal pair in Feb (must net to 0 in result)
    mkEntry("e-feb-orig", "2026-02-12", "manual", "reversed"),
    mkEntry("e-feb-rev", "2026-02-12", "reversal", "posted", "e-feb-orig"),
    // Closing entry in Feb (must be excluded from DRE/result, included in trial)
    mkEntry("e-feb-close", "2026-02-28", "closing", "posted"),
    // Normal revenue in Mar
    mkEntry("e-mar-rev", "2026-03-05", "financial", "posted"),
    mkEntry("e-mar-exp", "2026-03-20", "manual", "posted"),
    // Draft entry (must be completely ignored)
    mkEntry("e-draft", "2026-03-10", "manual", "draft"),
  ];

  const lines: JournalEntryLineRecord[] = [
    mkLine("l1", "e-open", "a-banco", 1000.5, 0),
    mkLine("l2", "e-open", "a-cap", 0, 1000.5),

    mkLine("l3", "e-jan-rev", "a-banco", 500.25, 0),
    mkLine("l4", "e-jan-rev", "a-rec", 0, 500.25),

    mkLine("l5", "e-feb-exp", "a-desp", 200.1, 0),
    mkLine("l6", "e-feb-exp", "a-banco", 0, 200.1),

    mkLine("l7", "e-feb-orig", "a-desp", 75, 0),
    mkLine("l8", "e-feb-orig", "a-forn", 0, 75),
    mkLine("l9", "e-feb-rev", "a-forn", 75, 0),
    mkLine("l10", "e-feb-rev", "a-desp", 0, 75),

    mkLine("l11", "e-feb-close", "a-rec", 500.25, 0),
    mkLine("l12", "e-feb-close", "a-cap", 0, 500.25),

    mkLine("l13", "e-mar-rev", "a-banco", 300, 0),
    mkLine("l14", "e-mar-rev", "a-rec", 0, 300),

    mkLine("l15", "e-mar-exp", "a-desp", 120.75, 0),
    mkLine("l16", "e-mar-exp", "a-banco", 0, 120.75),

    mkLine("l17", "e-draft", "a-banco", 9999, 0),
    mkLine("l18", "e-draft", "a-rec", 0, 9999),
  ];

  it("matches books.balances() and summarizeResult() centavo-for-centavo for full calendar month ranges", () => {
    const fullBook = ledger(entries, lines);
    const built = buildMonthlyAggregatesFromLedger(entries, lines, "2026-03-31T00:00:00.000Z");
    // Round-trip through Firestore control serialization
    const parsedByMonth = parseMonthlyControlData(built.monthControls);

    const ranges: Array<[string, string]> = [
      ["2026-01-01", "2026-01-31"],
      ["2026-02-01", "2026-02-28"],
      ["2026-01-01", "2026-03-31"],
      ["2026-02-01", "2026-03-31"],
    ];

    for (const [start, end] of ranges) {
      expect(isFullMonthRange(start, end)).toBe(true);
      expect(getPartialBoundaryMonths(start, end)).toEqual([]);

      const expectedTrial = balances(accounts, fullBook.rows, start, end);
      const actualTrial = balancesFromAggregates(accounts, parsedByMonth, start, end);
      expect(
        actualTrial.map((r) => ({
          id: r.account.id,
          opening: r.opening,
          debit: r.debit,
          credit: r.credit,
          balance: r.balance,
        })),
      ).toEqual(
        expectedTrial.map((r) => ({
          id: r.account.id,
          opening: r.opening,
          debit: r.debit,
          credit: r.credit,
          balance: r.balance,
        })),
      );

      const expectedResult = summarizeResult(
        fullBook.rows.filter((r) => r.date >= start && r.date <= end),
        accountById,
      );
      const actualResult = summarizeResultFromAggregates(accountById, parsedByMonth, start, end);
      expect(actualResult.revenue).toBe(expectedResult.revenue);
      expect(actualResult.expense).toBe(expectedResult.expense);
      expect(actualResult.net).toBe(expectedResult.net);
    }
  });

  it("matches books.balances() and summarizeResult() centavo-for-centavo for partial boundary month ranges", () => {
    const fullBook = ledger(entries, lines);
    const built = buildMonthlyAggregatesFromLedger(entries, lines);
    const parsedByMonth = parseMonthlyControlData(built.monthControls);

    const start = "2026-01-10";
    const end = "2026-03-10";
    expect(isFullMonthRange(start, end)).toBe(false);
    const boundaryMonths = getPartialBoundaryMonths(start, end);
    expect(boundaryMonths).toEqual(["2026-01", "2026-03"]);

    // Only pass lines from the 2 boundary months (Feb is answered purely from aggregate!)
    const boundaryLines = fullBook.rows.filter((l) => boundaryMonths.includes(l.date.slice(0, 7)));

    const expectedTrial = balances(accounts, fullBook.rows, start, end);
    const actualTrial = balancesFromAggregates(accounts, parsedByMonth, start, end, boundaryLines);
    expect(
      actualTrial.map((r) => ({
        id: r.account.id,
        opening: r.opening,
        debit: r.debit,
        credit: r.credit,
        balance: r.balance,
      })),
    ).toEqual(
      expectedTrial.map((r) => ({
        id: r.account.id,
        opening: r.opening,
        debit: r.debit,
        credit: r.credit,
        balance: r.balance,
      })),
    );

    const expectedResult = summarizeResult(
      fullBook.rows.filter((r) => r.date >= start && r.date <= end),
      accountById,
    );
    const actualResult = summarizeResultFromAggregates(
      accountById,
      parsedByMonth,
      start,
      end,
      boundaryLines,
    );
    expect(actualResult.revenue).toBe(expectedResult.revenue);
    expect(actualResult.expense).toBe(expectedResult.expense);
    expect(actualResult.net).toBe(expectedResult.net);
  });

  it("maintains exact parity after incremental +1 post and -1 permanent delete deltas", () => {
    const base = buildMonthlyAggregatesFromLedger(entries, lines);
    const newEntry = mkEntry("e-apr-1", "2026-04-15", "manual", "posted");
    const newLines = [
      mkLine("l-apr-1", "e-apr-1", "a-banco", 450.75, 0),
      mkLine("l-apr-2", "e-apr-1", "a-rec", 0, 450.75),
    ];

    // Incremental +1 post
    const addDeltas = buildDeltasFromEntriesAndLines([newEntry], newLines, 1);
    const afterAdd = applyDeltasToMonthControls(base.monthControls, addDeltas);
    const mergedAfterAdd = [
      ...base.monthControls.filter((c) => !afterAdd.affectedMonths.includes(c.date.slice(0, 7))),
      ...afterAdd.updatedControls,
    ];

    const cumApr = cumulativeBalancesThroughMonth(
      parseMonthlyControlData(mergedAfterAdd),
      "2026-04",
    );
    const fullBookWithAdd = ledger([...entries, newEntry], [...lines, ...newLines]);
    const expectedApr = balances(accounts, fullBookWithAdd.rows, "2026-04-01", "2026-04-30");
    expect(cumApr.get("a-banco")).toBe(
      expectedApr.find((r) => r.account.id === "a-banco")?.balance,
    );

    // Incremental -1 delete brings aggregates back to exact base state
    const delDeltas = buildDeltasFromEntriesAndLines([newEntry], newLines, -1);
    const afterDel = applyDeltasToMonthControls(mergedAfterAdd, delDeltas);
    const mergedAfterDel = [
      ...mergedAfterAdd.filter((c) => !afterDel.affectedMonths.includes(c.date.slice(0, 7))),
      ...afterDel.updatedControls,
    ];
    const cumAfterDel = cumulativeBalancesThroughMonth(
      parseMonthlyControlData(mergedAfterDel),
      "2026-04",
    );
    const fullBookBase = ledger(entries, lines);
    const expectedBase = balances(accounts, fullBookBase.rows, "2026-04-01", "2026-04-30");
    expect(cumAfterDel.get("a-banco")).toBe(
      expectedBase.find((r) => r.account.id === "a-banco")?.balance,
    );
  });

  it("shards monthly aggregate docs automatically when exceeding AGG_SHARD_KEY_LIMIT", () => {
    const manyEntry = mkEntry("e-big", "2026-05-01", "manual", "posted");
    const manyLines: JournalEntryLineRecord[] = [];
    for (let i = 0; i < AGG_SHARD_KEY_LIMIT + 35; i++) {
      manyLines.push(mkLine(`lb-${i}`, "e-big", `acc-${i}`, 1, 0));
    }
    const built = buildMonthlyAggregatesFromLedger([manyEntry], manyLines);
    expect(built.monthControls.length).toBe(2);
    expect(built.monthControls[0]!.id).toBe("agg_2026-05");
    expect(built.monthControls[1]!.id).toBe("agg_2026-05_p2");
    for (const ctrl of built.monthControls) {
      expect(Object.keys(ctrl.data).length).toBeLessThanOrEqual(AGG_SHARD_KEY_LIMIT + 5);
    }
    const parsed = parseMonthlyControlData(built.monthControls);
    expect(parsed.get("2026-05")?.size).toBe(AGG_SHARD_KEY_LIMIT + 35);
  });
});

describe("Firestore query index fallback utility", () => {
  beforeEach(() => {
    resetMissingIndexCacheForTests();
  });

  it("detects failed-precondition index errors, falls back automatically, and memoizes for session", async () => {
    const err = Object.assign(new Error("The query requires an index."), {
      code: "failed-precondition",
    });
    expect(isMissingIndexError(err)).toBe(true);

    const indexed = vi.fn().mockRejectedValue(err);
    const fallback = vi.fn().mockResolvedValue(["ok"]);

    const first = await runWithIndexFallback("test:idx-key", indexed, fallback);
    expect(first).toEqual({ data: ["ok"], usedFallback: true });
    expect(indexed).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);

    // Second call skips the failing indexed query immediately
    const second = await runWithIndexFallback("test:idx-key", indexed, fallback);
    expect(second).toEqual({ data: ["ok"], usedFallback: true });
    expect(indexed).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it("rethrows non-index errors (e.g. permission-denied) without silently falling back", async () => {
    const permErr = Object.assign(new Error("Missing or insufficient permissions."), {
      code: "permission-denied",
    });
    expect(isMissingIndexError(permErr)).toBe(false);
    const indexed = vi.fn().mockRejectedValue(permErr);
    const fallback = vi.fn().mockResolvedValue([]);

    await expect(runWithIndexFallback("test:perm", indexed, fallback)).rejects.toThrow(
      "Missing or insufficient permissions.",
    );
    expect(fallback).not.toHaveBeenCalled();
  });
});

describe("Catalog localStorage cache and surgical React Query patching", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("persists, reads within TTL, expires after TTL, and clears catalog cache", () => {
    writeCatalogCache("u1", "e1", "accounts", [{ id: "a1", code: "1" }]);
    const hit = readCatalogCache<{ id: string; code: string }>("u1", "e1", "accounts");
    expect(hit?.data).toEqual([{ id: "a1", code: "1" }]);

    // Expired TTL returns null
    const expired = readCatalogCache<{ id: string; code: string }>("u1", "e1", "accounts", -1);
    expect(expired).toBeNull();

    writeCatalogCache("u1", "e1", "accounts", [{ id: "a1", code: "1" }]);
    clearCatalogCache("u1", "e1", "accounts");
    expect(readCatalogCache("u1", "e1", "accounts")).toBeNull();
  });

  it("patches single catalog item, controls, and paginated caches without invalidating unrelated catalogs", async () => {
    const qc = new QueryClient();
    const accKey = ["accounts", "e1"] as const;
    qc.setQueryData(accKey, [
      { id: "a1", name: "Caixa", is_active: true },
      { id: "a2", name: "Banco", is_active: true },
    ]);

    patchCatalogItemFields<{ id: string; name: string; is_active: boolean }>(
      qc,
      accKey,
      "a1",
      { is_active: false },
      undefined,
      { uid: "u1", entityId: "e1", kind: "accounts" },
    );
    expect(qc.getQueryData<Array<{ id: string; is_active: boolean }>>(accKey)?.[0]?.is_active).toBe(
      false,
    );
    expect(
      readCatalogCache<Array<{ id: string; is_active: boolean }>>("u1", "e1", "accounts")?.data[0]
        ?.is_active,
    ).toBe(false);

    removeCatalogItem(qc, accKey, "a2", { uid: "u1", entityId: "e1", kind: "accounts" });
    expect(qc.getQueryData<Array<{ id: string }>>(accKey)).toHaveLength(1);

    // Controls surgical patch updates controls-by-kinds cache in place
    const ctrlKey = ["controls-by-kinds", "e1", "u1", "period", "note"] as const;
    qc.setQueryData<Control[]>(ctrlKey, [
      { id: "period", kind: "period", name: "Antigo", date: "2026-01-31", amount: 0, data: {} },
    ]);
    patchControlsInCache(qc, "e1", [
      { id: "period", kind: "period", name: "Novo", date: "2026-02-28", amount: 0, data: {} },
    ]);
    expect(qc.getQueryData<Control[]>(ctrlKey)?.[0]?.date).toBe("2026-02-28");

    // Paginated cache surgical patch
    const pagedKey = ["bank-transactions-page", "e1", "", "", "2026-01-01", "2026-01-31", 50];
    qc.setQueryData(pagedKey, {
      pages: [
        {
          items: [
            { id: "t1", notes: null },
            { id: "t2", notes: null },
          ],
          hasMore: false,
          nextCursor: null,
          totalCount: 2,
          usedFallback: false,
        },
      ],
      pageParams: [null],
    });
    patchItemInFlatAndPagedCaches<{ id: string; notes: string | null }>(
      qc,
      "bank-transactions",
      "bank-transactions-page",
      "e1",
      "t1",
      () => null,
    );
    const patchedPage = qc.getQueryData<{
      pages: Array<{ items: Array<{ id: string }>; totalCount: number }>;
    }>(pagedKey);
    expect(patchedPage?.pages[0]?.items.map((i) => i.id)).toEqual(["t2"]);
    expect(patchedPage?.pages[0]?.totalCount).toBe(1);

    // invalidateLedgerDerivedCaches preserves cached catalogs (accounts)
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    await invalidateLedgerDerivedCaches(qc, "e1");
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    const predicate = invalidateSpy.mock.calls[0]?.[0]?.predicate;
    expect(predicate?.({ queryKey: ["accounts", "e1"] } as never)).toBe(false);
    expect(predicate?.({ queryKey: ["bank-accounts", "e1"] } as never)).toBe(false);
    expect(predicate?.({ queryKey: ["categories", "e1"] } as never)).toBe(false);
    expect(predicate?.({ queryKey: ["monthly-aggregates", "e1"] } as never)).toBe(true);
    expect(predicate?.({ queryKey: ["journal-entries-page", "e1"] } as never)).toBe(true);
  });
});
