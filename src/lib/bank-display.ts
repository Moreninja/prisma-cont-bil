export interface BankAccountDisplaySource {
  id: string;
  name?: string | null | undefined;
  institution_name?: string | null | undefined;
  bank_code?: string | null | undefined;
  branch?: string | null | undefined;
  account_number?: string | null | undefined;
  ledger_account_id: string;
}

export interface LedgerAccountLabelSource {
  id: string;
  code?: string | null | undefined;
  description: string;
}

/**
 * Primary display name for a bank account:
 * always prefers the linked accounting account's description (e.g. "Mercado Pago c/c", "Inter c/c").
 * Falls back to bank.name only when no linked ledger account is available.
 */
export function getBankLedgerDisplayName(
  bank: Pick<BankAccountDisplaySource, "name" | "ledger_account_id"> | null | undefined,
  accountsById: ReadonlyMap<string, LedgerAccountLabelSource>,
  fallback = "Conta",
): string {
  if (!bank) return fallback;
  const ledger = bank.ledger_account_id ? accountsById.get(bank.ledger_account_id) : undefined;
  const desc = (ledger?.description ?? "").trim();
  if (desc) return desc;
  return (bank.name ?? "").trim() || fallback;
}

/**
 * Selector label for dropdowns/filters:
 * displays ONLY the linked accounting account name, hiding raw bank/account numbers.
 */
export function getBankSelectorLabel(
  bank: Pick<BankAccountDisplaySource, "name" | "ledger_account_id"> | null | undefined,
  accountsById: ReadonlyMap<string, LedgerAccountLabelSource>,
  fallback = "Conta",
): string {
  return getBankLedgerDisplayName(bank, accountsById, fallback);
}

/**
 * Discreet secondary metadata (account number / bank nickname / institution)
 * for cards, headers, or detail views — never used as the primary label.
 */
export function getBankSecondaryMeta(
  bank: BankAccountDisplaySource | null | undefined,
  accountsById: ReadonlyMap<string, LedgerAccountLabelSource>,
): string | null {
  if (!bank) return null;
  const primary = getBankLedgerDisplayName(bank, accountsById, "").toLowerCase();
  const parts: string[] = [];
  const inst = (bank.institution_name ?? "").trim();
  const num = (bank.account_number ?? "").trim();
  const rawName = (bank.name ?? "").trim();

  if (inst && !primary.includes(inst.toLowerCase())) {
    parts.push(inst);
  }
  if (num) {
    parts.push(`Nº ${num}`);
  } else if (rawName && rawName.toLowerCase() !== primary) {
    parts.push(rawName);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Searchable string combining linked accounting account name/code and bank metadata.
 */
export function getBankSearchText(
  bank: BankAccountDisplaySource | null | undefined,
  accountsById: ReadonlyMap<string, LedgerAccountLabelSource>,
): string {
  if (!bank) return "";
  const ledger = bank.ledger_account_id ? accountsById.get(bank.ledger_account_id) : undefined;
  return [
    ledger?.description ?? "",
    ledger?.code ?? "",
    bank.name ?? "",
    bank.institution_name ?? "",
    bank.account_number ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}
