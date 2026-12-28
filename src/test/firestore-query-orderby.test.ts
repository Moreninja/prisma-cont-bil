import { beforeEach, describe, expect, it, vi } from "vitest";

interface MockConstraint {
  type: string;
  field?: string;
  op?: string;
  value?: unknown;
  direction?: string;
}

interface MockQuery {
  path: string;
  constraints: MockConstraint[];
}

const capturedQueries: MockQuery[] = [];

vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, ...segments: string[]) => ({
    path: segments.join("/"),
    constraints: [] as MockConstraint[],
  }),
  doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join("/") }),
  query: (base: MockQuery, ...constraints: MockConstraint[]) => ({
    path: base.path,
    constraints: [...(base.constraints ?? []), ...constraints],
  }),
  where: (field: string, op: string, value: unknown): MockConstraint => ({
    type: "where",
    field,
    op,
    value,
  }),
  orderBy: (field: string, direction = "asc"): MockConstraint => ({
    type: "orderBy",
    field,
    direction,
  }),
  documentId: () => "__name__",
  startAfter: (cursor: unknown): MockConstraint => ({ type: "startAfter", value: cursor }),
  limit: (n: number): MockConstraint => ({ type: "limit", value: n }),
  getDocs: async (q: MockQuery) => {
    capturedQueries.push(q);
    return { docs: [], size: 0, empty: true };
  },
  getDoc: async () => ({ exists: () => false, get: () => undefined, data: () => ({}) }),
  getCountFromServer: async () => ({ data: () => ({ count: 0 }) }),
  serverTimestamp: () => "TS",
  runTransaction: vi.fn(),
  writeBatch: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(),
  Timestamp: { fromDate: (d: Date) => d },
}));

vi.mock("@/lib/firebase", () => ({
  db: {},
  auth: { currentUser: { uid: "u1" } },
  OperationType: { LIST: "list", GET: "get", WRITE: "write", CREATE: "create", UPDATE: "update" },
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

import {
  listFinancialTransactionsScoped,
  listJournalEntriesInRange,
  listJournalEntriesPage,
} from "@/integrations/firebase/accounting-db";
import { listBankTransactionsPage, listBankTransactionsScoped } from "@/integrations/firebase/db";
import { listAuditLogsPage } from "@/integrations/firebase/controls";
import { resetMissingIndexCacheForTests } from "@/integrations/firebase/query-utils";

function assertValidFirestoreOrderBy(q: MockQuery) {
  const orderBys = q.constraints.filter((c) => c.type === "orderBy");
  const rangeFields = new Set(
    q.constraints
      .filter(
        (c) =>
          c.type === "where" && (c.op === ">=" || c.op === "<=" || c.op === ">" || c.op === "<"),
      )
      .map((c) => c.field),
  );

  // Never use multi-field orderBy without a guaranteed matching index
  expect(orderBys.length).toBeLessThanOrEqual(1);

  // Whenever a range filter exists (e.g. txnDate/entryDate/date >= / <=),
  // orderBy MUST target that range field — NEVER __name__ (documentId()).
  for (const rf of rangeFields) {
    expect(orderBys.length).toBe(1);
    expect(orderBys[0]?.field).toBe(rf);
  }
}

describe("Firestore query orderBy validation (prevents 'Order by clause cannot contain more fields after the key')", () => {
  beforeEach(() => {
    capturedQueries.length = 0;
    resetMissingIndexCacheForTests();
  });

  it("listFinancialTransactionsScoped orders by txnDate only when date range is provided", async () => {
    await listFinancialTransactionsScoped("e1", "u1", {
      bankAccountId: "bank-1",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
    });

    expect(capturedQueries).toHaveLength(1);
    assertValidFirestoreOrderBy(capturedQueries[0]!);
    expect(
      capturedQueries[0]!.constraints.filter((c) => c.type === "orderBy").map((c) => c.field),
    ).toEqual(["txnDate"]);
  });

  it("listBankTransactionsScoped orders by txnDate only when date range is provided", async () => {
    await listBankTransactionsScoped("e1", "u1", {
      bankAccountId: "bank-1",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      confirmedBatchIds: new Set(["b1"]),
    });

    expect(capturedQueries).toHaveLength(1);
    assertValidFirestoreOrderBy(capturedQueries[0]!);
    expect(
      capturedQueries[0]!.constraints.filter((c) => c.type === "orderBy").map((c) => c.field),
    ).toEqual(["txnDate"]);
  });

  it("listJournalEntriesInRange orders by entryDate only when date range is provided, and __name__ when no range filter", async () => {
    await listJournalEntriesInRange("e1", "u1", {
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      status: "draft",
    });
    await listJournalEntriesInRange("e1", "u1", { origin: "opening" });

    expect(capturedQueries).toHaveLength(2);
    assertValidFirestoreOrderBy(capturedQueries[0]!);
    assertValidFirestoreOrderBy(capturedQueries[1]!);
    expect(
      capturedQueries[0]!.constraints.filter((c) => c.type === "orderBy").map((c) => c.field),
    ).toEqual(["entryDate"]);
    expect(
      capturedQueries[1]!.constraints.filter((c) => c.type === "orderBy").map((c) => c.field),
    ).toEqual(["__name__"]);
  });

  it("paginated queries (entries, bank txns, audit logs) use single-field orderBy without extra documentId()", async () => {
    await listJournalEntriesPage("e1", "u1", {
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      status: "posted",
      pageSize: 50,
    });
    await listBankTransactionsPage("e1", "u1", {
      bankAccountId: "bank-1",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      confirmedBatchIds: new Set(["b1"]),
      pageSize: 50,
    });
    await listAuditLogsPage("e1", "u1", {
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      pageSize: 50,
    });

    expect(capturedQueries).toHaveLength(3);
    for (const q of capturedQueries) {
      assertValidFirestoreOrderBy(q);
    }
    expect(
      capturedQueries.map((q) =>
        q.constraints.filter((c) => c.type === "orderBy").map((c) => c.field),
      ),
    ).toEqual([["entryDate"], ["txnDate"], ["date"]]);
  });
});
