import { normalizeText } from "@/lib/format";
import { codeSegments, compareCodes, suggestNextChildCode, type AccountType } from "@/lib/accounts";

export interface SearchableAccount {
  id: string;
  code: string;
  short_code?: string | null | undefined;
  description: string;
}

export interface SearchableCategory {
  id: string;
  name: string;
  ledger_account_id: string;
}

export interface IndexedAccount<T extends SearchableAccount = SearchableAccount> {
  item: T;
  haystack: string;
  codeDigits: readonly string[];
}

export interface IndexedCategory<
  T extends SearchableCategory = SearchableCategory,
  A extends SearchableAccount = SearchableAccount,
> {
  item: T;
  linkedAccount: A | undefined;
  haystack: string;
  codeDigits: readonly string[];
}

/**
 * Splits a search query into normalized, accent-free lowercase tokens.
 */
export function normalizeSearchTokens(query: string): string[] {
  const norm = normalizeText(query);
  if (!norm) return [];
  return norm.split(/\s+/).filter(Boolean);
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

function tokenMatchesTextOrCode(
  token: string,
  normalizedHaystack: string,
  codeDigitsList: readonly string[],
): boolean {
  if (normalizedHaystack.includes(token)) return true;
  const tokenDigits = digitsOnly(token);
  if (tokenDigits && /^[\d.\-/\s]+$/.test(token)) {
    for (const digits of codeDigitsList) {
      if (digits && digits.includes(tokenDigits)) return true;
    }
  }
  return false;
}

/**
 * Matches an accounting account against a user search query.
 * - Case- and accent-insensitive
 * - Multi-token (all tokens must match in any order)
 * - Matches code (with or without dots), short_code, and description
 */
export function matchesAccountQuery(account: SearchableAccount, query: string): boolean {
  const tokens = normalizeSearchTokens(query);
  if (tokens.length === 0) return true;

  const haystack = normalizeText(
    `${account.code} ${account.short_code ?? ""} ${account.description}`,
  );
  const codeDigits = [
    digitsOnly(account.code),
    account.short_code ? digitsOnly(account.short_code) : "",
  ];

  return tokens.every((token) => tokenMatchesTextOrCode(token, haystack, codeDigits));
}

/**
 * Matches a financial category against a user search query.
 * - Case- and accent-insensitive
 * - Multi-token (all tokens must match in any order)
 * - Matches category name, linked account code (with or without dots), short_code, and account description
 */
export function matchesCategoryQuery(
  category: SearchableCategory,
  linkedAccount: SearchableAccount | null | undefined,
  query: string,
): boolean {
  const tokens = normalizeSearchTokens(query);
  if (tokens.length === 0) return true;

  const haystack = normalizeText(
    `${category.name} ${linkedAccount?.code ?? ""} ${linkedAccount?.short_code ?? ""} ${linkedAccount?.description ?? ""}`,
  );
  const codeDigits = linkedAccount
    ? [
        digitsOnly(linkedAccount.code),
        linkedAccount.short_code ? digitsOnly(linkedAccount.short_code) : "",
      ]
    : [];

  return tokens.every((token) => tokenMatchesTextOrCode(token, haystack, codeDigits));
}

/**
 * Returns accounts sorted in a single flat list by hierarchical accounting code.
 */
export function sortAccountsByCode<T extends { code: string; description?: string }>(
  accounts: readonly T[],
): T[] {
  return [...accounts].sort((a, b) => {
    const byCode = compareCodes(a.code, b.code);
    if (byCode !== 0) return byCode;
    return (a.description ?? "").localeCompare(b.description ?? "", "pt-BR");
  });
}

/**
 * Returns categories sorted in a single flat list by linked accounting account code,
 * tie-breaking alphabetically by category name. Categories without a resolved account go last.
 */
export function sortCategoriesByAccountCode<T extends SearchableCategory>(
  categories: readonly T[],
  accountById: ReadonlyMap<string, Pick<SearchableAccount, "code">>,
): T[] {
  return [...categories].sort((a, b) => {
    const codeA = accountById.get(a.ledger_account_id)?.code ?? "";
    const codeB = accountById.get(b.ledger_account_id)?.code ?? "";
    if (codeA && codeB) {
      const byCode = compareCodes(codeA, codeB);
      if (byCode !== 0) return byCode;
    } else if (codeA) {
      return -1;
    } else if (codeB) {
      return 1;
    }
    return a.name.localeCompare(b.name, "pt-BR");
  });
}

// WeakMap caches so opening modals or typing never re-sorts or re-normalizes unchanged catalog arrays
const accountIndexCache = new WeakMap<readonly SearchableAccount[], IndexedAccount[]>();
const categoryIndexCache = new WeakMap<
  readonly SearchableCategory[],
  WeakMap<ReadonlyMap<string, SearchableAccount>, IndexedCategory[]>
>();

/**
 * Returns a WeakMap-memoized sorted + pre-normalized search index for chart accounts.
 */
export function getIndexedAccounts<T extends SearchableAccount>(
  accounts: readonly T[],
): readonly IndexedAccount<T>[] {
  const cached = accountIndexCache.get(accounts);
  if (cached) return cached as unknown as readonly IndexedAccount<T>[];

  const sorted = sortAccountsByCode(accounts);
  const indexed: IndexedAccount<T>[] = sorted.map((item) => ({
    item,
    haystack: normalizeText(`${item.code} ${item.short_code ?? ""} ${item.description}`),
    codeDigits: [digitsOnly(item.code), item.short_code ? digitsOnly(item.short_code) : ""],
  }));
  accountIndexCache.set(accounts, indexed);
  return indexed;
}

/**
 * Filters pre-indexed chart accounts without running normalizeText per item on every keystroke.
 */
export function filterIndexedAccounts<T extends SearchableAccount>(
  indexed: readonly IndexedAccount<T>[],
  query: string,
): readonly IndexedAccount<T>[] {
  const tokens = normalizeSearchTokens(query);
  if (tokens.length === 0) return indexed;
  return indexed.filter((entry) =>
    tokens.every((token) => tokenMatchesTextOrCode(token, entry.haystack, entry.codeDigits)),
  );
}

/**
 * Returns a WeakMap-memoized sorted + pre-normalized search index for financial categories.
 */
export function getIndexedCategories<
  T extends SearchableCategory,
  A extends SearchableAccount = SearchableAccount,
>(categories: readonly T[], accountById: ReadonlyMap<string, A>): readonly IndexedCategory<T, A>[] {
  let byAccMap = categoryIndexCache.get(categories);
  if (byAccMap) {
    const hit = byAccMap.get(accountById);
    if (hit) return hit as unknown as readonly IndexedCategory<T, A>[];
  } else {
    byAccMap = new WeakMap();
    categoryIndexCache.set(categories, byAccMap);
  }

  const sorted = sortCategoriesByAccountCode(categories, accountById);
  const indexed: IndexedCategory<T, A>[] = sorted.map((item) => {
    const linkedAccount = accountById.get(item.ledger_account_id);
    return {
      item,
      linkedAccount,
      haystack: normalizeText(
        `${item.name} ${linkedAccount?.code ?? ""} ${linkedAccount?.short_code ?? ""} ${linkedAccount?.description ?? ""}`,
      ),
      codeDigits: linkedAccount
        ? [
            digitsOnly(linkedAccount.code),
            linkedAccount.short_code ? digitsOnly(linkedAccount.short_code) : "",
          ]
        : [],
    };
  });
  byAccMap.set(accountById, indexed);
  return indexed;
}

/**
 * Filters pre-indexed categories without running normalizeText per item on every keystroke.
 */
export function filterIndexedCategories<
  T extends SearchableCategory,
  A extends SearchableAccount = SearchableAccount,
>(indexed: readonly IndexedCategory<T, A>[], query: string): readonly IndexedCategory<T, A>[] {
  const tokens = normalizeSearchTokens(query);
  if (tokens.length === 0) return indexed;
  return indexed.filter((entry) =>
    tokens.every((token) => tokenMatchesTextOrCode(token, entry.haystack, entry.codeDigits)),
  );
}

/**
 * Computes the next free child code under `parentCode`, respecting sibling segment width.
 */
export function nextAvailableChildCode(
  parentCode: string | null,
  allAccounts: readonly { code: string }[],
  type: AccountType,
): string {
  const siblings = allAccounts
    .filter((a) => {
      const p = codeSegments(a.code).slice(0, -1).join(".");
      return p === (parentCode ?? "");
    })
    .map((a) => a.code);

  const existing = new Set(allAccounts.map((a) => a.code));
  let candidate = suggestNextChildCode(parentCode, siblings, type);
  let guard = 0;
  while (existing.has(candidate) && guard < 1000) {
    siblings.push(candidate);
    candidate = suggestNextChildCode(parentCode, siblings, type);
    guard++;
  }
  return candidate;
}

export interface SyntheticParentCandidate {
  id: string;
  code: string;
  description: string;
  account_type?: AccountType | undefined;
  parent_id?: string | null | undefined;
}

interface SyntheticParentLookup {
  byId: ReadonlyMap<string, SyntheticParentCandidate>;
  syntheticByCode: ReadonlyMap<string, SyntheticParentCandidate>;
}

const syntheticLookupCache = new WeakMap<
  readonly SyntheticParentCandidate[],
  SyntheticParentLookup
>();

function getSyntheticParentLookup(
  allAccounts: readonly SyntheticParentCandidate[],
): SyntheticParentLookup {
  const hit = syntheticLookupCache.get(allAccounts);
  if (hit) return hit;

  const byId = new Map<string, SyntheticParentCandidate>();
  const syntheticByCode = new Map<string, SyntheticParentCandidate>();
  for (const acc of allAccounts) {
    byId.set(acc.id, acc);
    if (acc.account_type === "synthetic") {
      syntheticByCode.set(acc.code, acc);
    }
  }
  const lookup: SyntheticParentLookup = { byId, syntheticByCode };
  syntheticLookupCache.set(allAccounts, lookup);
  return lookup;
}

/**
 * Resolves the first (immediate) superior synthetic account for `account`.
 * Checks explicit `parent_id` first, then walks up hierarchical code segments (e.g. `4.01.02.001` -> `4.01.02`).
 */
export function findImmediateSyntheticParent(
  account: Pick<SyntheticParentCandidate, "code" | "parent_id"> | null | undefined,
  allAccounts: readonly SyntheticParentCandidate[],
): SyntheticParentCandidate | null {
  if (!account || allAccounts.length === 0) return null;
  const lookup = getSyntheticParentLookup(allAccounts);

  if (account.parent_id) {
    const direct = lookup.byId.get(account.parent_id);
    if (direct && direct.account_type === "synthetic") {
      return direct;
    }
  }

  const segs = codeSegments(account.code);
  for (let len = segs.length - 1; len >= 1; len--) {
    const prefix = segs.slice(0, len).join(".");
    const ancestor = lookup.syntheticByCode.get(prefix);
    if (ancestor) return ancestor;
  }

  return null;
}

export type GroupedPickerNode<TEntry> =
  { kind: "section"; parent: SyntheticParentCandidate } | { kind: "entry"; entry: TEntry };

/**
 * Inserts a non-selectable section header for the immediate superior synthetic account
 * before each consecutive group of entries sharing that parent.
 *
 * Preserves the incoming accounting-code order and works identically with empty or active search.
 * When a selectable synthetic row itself appears right above its children (e.g. Razão filter),
 * avoids emitting a duplicate header for that same synthetic account.
 */
export function groupByImmediateSyntheticParent<TEntry>(
  entries: readonly TEntry[],
  getAccount: (entry: TEntry) => SyntheticParentCandidate | null | undefined,
  allAccounts: readonly SyntheticParentCandidate[],
): GroupedPickerNode<TEntry>[] {
  if (entries.length === 0) return [];
  const out: GroupedPickerNode<TEntry>[] = [];
  let lastParentId: string | null = null;

  for (const entry of entries) {
    const acc = getAccount(entry);
    if (acc && acc.account_type === "synthetic") {
      lastParentId = acc.id;
      out.push({ kind: "entry", entry });
      continue;
    }

    const parent = acc ? findImmediateSyntheticParent(acc, allAccounts) : null;
    if (parent) {
      if (parent.id !== lastParentId) {
        out.push({ kind: "section", parent });
        lastParentId = parent.id;
      }
    } else {
      lastParentId = null;
    }

    out.push({ kind: "entry", entry });
  }

  return out;
}
