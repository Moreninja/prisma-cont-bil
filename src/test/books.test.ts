import { describe, it, expect } from "vitest";
import { allocate, schedule, cents } from "@/lib/posting";
import { combination, month, balances, ledger } from "@/lib/books";
import type {
  JournalEntryRecord,
  JournalEntryLineRecord,
} from "@/integrations/firebase/accounting-db";
import type { AccountRecord } from "@/integrations/firebase/db";
const lines = [
  { account_id: "bank", debit: 0, credit: 100, memo: null, currency: "BRL", contact_id: null },
  { account_id: "power", debit: 100, credit: 0, memo: null, currency: "BRL", contact_id: null },
];
const entry = (id: string, status: string, date: string, origin = "financial") =>
  ({
    id,
    status,
    entry_date: date,
    origin,
    total_debit: 100,
    total_credit: 100,
  }) as JournalEntryRecord;
const pair = (id: string, reverse = false) =>
  lines.map(
    (l, i) =>
      ({
        ...l,
        entry_id: id,
        line_no: i + 1,
        debit: reverse ? l.credit : l.debit,
        credit: reverse ? l.debit : l.credit,
      }) as JournalEntryLineRecord,
  );
const accounts = [
  { id: "bank", code: "1.01", account_type: "analytic", parent_id: "root" },
  { id: "root", code: "1", account_type: "synthetic" },
  { id: "power", code: "3", account_type: "analytic" },
] as AccountRecord[];
describe("Fechamento", () => {
  it("aloca os centavos restantes e preserva sinais", () => {
    expect(allocate(10000, 3)).toEqual([3334, 3333, 3333]);
    expect(allocate(-10000, 3)).toEqual([-3334, -3333, -3333]);
    expect(cents(-1.005)).toBe(-101);
  });
  it("mantém o banco no mês do pagamento", () => {
    const result = schedule(lines, "2026-11-10", "2026-10-31", ["power"], { payable: "supplier" });
    expect(result[0]!.lines.map((l) => l.account_id)).toEqual(["power", "supplier"]);
    expect(result[1]!.lines.map((l) => l.account_id)).toEqual(["bank", "supplier"]);
    expect(
      result
        .flatMap((r) => r.lines)
        .filter((l) => l.account_id === "supplier")
        .reduce((s, l) => s + l.debit - l.credit, 0),
    ).toBe(0);
    expect(() => schedule(lines, "2026-11-10", "2026-10-31", [], {})).toThrow();
    expect(schedule(lines, "2026-11-10", "2026-10-31", [], { mode: "cash" })).toEqual([
      { date: "2026-11-10", lines },
    ]);
  });
  it("mantém o original no mês anterior e zera após o estorno, sem rascunhos", () => {
    const book = ledger(
      [
        entry("a", "reversed", "2026-10-20"),
        entry("b", "posted", "2026-11-10", "reversal"),
        entry("c", "draft", "2026-11-01"),
      ],
      [...pair("a"), ...pair("b", true), ...pair("c")],
    );
    expect(book.invalid).toHaveLength(0);
    expect(book.rows).toHaveLength(4);
    const trial = balances(accounts, book.rows, "2026-11-01", "2026-11-30");
    expect(trial[0]).toMatchObject({ opening: -10000, balance: 0, debit: 10000 });
    expect(trial[1]).toMatchObject({ opening: -10000, balance: 0, debit: 10000 });
  });
  it("separa abertura de movimentos e acusa lançamentos incompletos", () => {
    const book = ledger(
      [entry("a", "posted", "2026-01-01", "opening"), entry("b", "posted", "2026-01-02")],
      pair("a"),
    );
    expect(book.invalid[0]?.id).toBe("b");
    expect(balances(accounts, book.rows, "2026-01-01", "2026-01-31")[0]).toMatchObject({
      opening: -10000,
      balance: -10000,
      credit: 0,
    });
  });
  it("processa 6001 lançamentos", () => {
    const rows = Array.from({ length: 6001 }, (_, i) => entry(String(i), "posted", "2026-01-01"));
    const book = ledger(
      rows,
      rows.flatMap((r) => pair(r.id)),
    );
    expect(balances(accounts, book.rows, "2026-01-01", "2026-01-31")[0]?.balance).toBe(-60010000);
  });
  it("não reutiliza linhas ao sugerir combinações", () => {
    const options = [
      { id: "a", value: -50 },
      { id: "b", value: -25 },
    ];
    expect(combination(options, -75)).toEqual(["a", "b"]);
    expect(combination(options, -100)).toEqual([]);
  });
  it("respeita meses curtos e ano bissexto", () => {
    expect(month("2028-01-31", 1)).toBe("2028-02-29");
    expect(month("2026-01-31", 1)).toBe("2026-02-28");
  });
});
