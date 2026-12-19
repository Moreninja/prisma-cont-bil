import type { DraftJournalLine } from "./accounting";

export function cents(value: number) {
  const n = Math.round((Math.abs(value) + Number.EPSILON) * 100) * Math.sign(value);
  if (!Number.isSafeInteger(n)) throw Error("Valor fora do intervalo permitido");
  return n;
}

export function allocate(total: number, count: number) {
  if (!Number.isSafeInteger(total) || !Number.isInteger(count) || count < 1 || count > 360)
    throw Error("Parcelamento inválido");
  return Array.from(
    { length: count },
    (_, i) => Math.trunc(total / count) + (i < Math.abs(total % count) ? Math.sign(total) : 0),
  );
}

// The bank is always the first line produced by buildFinancialJournalLines.
export function schedule(
  lines: readonly DraftJournalLine[],
  date: string,
  competence: string,
  categories: string[],
  policy: Record<string, string>,
) {
  if (date === competence || policy["mode"] === "cash") return [{ date, lines }];
  const [bank, ...other] = lines;
  if (!bank || !other.length) throw Error("Partidas ausentes");
  const clearing = other.map((line, i) => {
    const account_id = policy[categories[i] ?? ""] || policy[bank.debit ? "receivable" : "payable"];
    if (!account_id || account_id === bank.account_id || account_id === line.account_id)
      throw Error(
        "Configure a conta transitória em Parâmetros antes de contabilizar competências distintas.",
      );
    return { ...line, account_id };
  });
  return [
    {
      date: competence,
      lines: [...other, ...clearing.map((l) => ({ ...l, debit: l.credit, credit: l.debit }))],
    },
    { date, lines: [bank, ...clearing] },
  ];
}
