import { projected } from "@/lib/card-bills";
import type { Books } from "./model";
import type { Control } from "@/integrations/firebase/controls";
import { cents } from "@/lib/posting";
import { sum } from "@/lib/books";
export const openAmount = (r: Control) => r.amount - Number(r.data["paid"] ?? 0);
export function pending(x: Books) {
  const managed = new Set(
    x.items
      .filter((i) => i.kind === "card_invoice" && i.data["status"] === "confirmed")
      .map((i) => i.data["card"]),
  );
  return projected(x.items).concat(
    x.items.filter(
      (r) =>
        ["title", "purchase"].includes(r.kind) &&
        openAmount(r) &&
        !r.data["cancel"] &&
        !(r.kind === "purchase" && managed.has(r.data["card"])),
    ),
  );
}
export function available(x: Books, end: string) {
  return sum(x.banks, (b) => {
    if (b.opening_balance_date && b.opening_balance_date > end) return 0;
    return (
      cents(b.opening_balance ?? 0) +
      sum(
        x.transactions.filter(
          (t) =>
            t.bank_account_id === b.id &&
            t.txn_date <= end &&
            (!b.opening_balance_date || t.txn_date >= b.opening_balance_date) &&
            !["ignored", "duplicate"].includes(t.processing_status),
        ),
        (t) => cents(t.amount),
      )
    );
  });
}
