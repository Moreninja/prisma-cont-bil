import type { Control } from "@/integrations/firebase/controls";
import type { JournalEntryRecord } from "@/integrations/firebase/accounting-db";
import { compareCodes } from "@/lib/accounts";
import { cents } from "@/lib/posting";

export const JOURNAL_GRID_COLUMNS = [
  "date",
  "debitAccount",
  "creditAccount",
  "amount",
  "history",
] as const;

export type JournalGridColumnId = (typeof JOURNAL_GRID_COLUMNS)[number];
export type JournalGridSortDir = "asc" | "desc" | null;

export interface JournalGridColumnMeta {
  id: JournalGridColumnId;
  label: string;
  align: "left" | "right";
}

export const JOURNAL_GRID_COLUMN_META: Record<JournalGridColumnId, JournalGridColumnMeta> = {
  date: { id: "date", label: "Data", align: "left" },
  debitAccount: { id: "debitAccount", label: "Devedora", align: "left" },
  creditAccount: { id: "creditAccount", label: "Credora", align: "left" },
  amount: { id: "amount", label: "Valor", align: "right" },
  history: { id: "history", label: "Histórico", align: "left" },
};

export interface JournalGridPreferences {
  columnOrder: JournalGridColumnId[];
  sortBy: JournalGridColumnId | null;
  sortDir: JournalGridSortDir;
}

export const DEFAULT_JOURNAL_GRID_PREFS: JournalGridPreferences = {
  columnOrder: [...JOURNAL_GRID_COLUMNS],
  sortBy: null,
  sortDir: null,
};

export const JOURNAL_GRID_PREF_KIND = "ui_pref";

const VALID_COL_SET = new Set<string>(JOURNAL_GRID_COLUMNS);

export function journalGridPrefControlId(uid: string): string {
  const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "user";
  return `ui_pref_jgrid_${safeUid}`;
}

export function sanitizeJournalGridPrefs(
  raw: Partial<JournalGridPreferences> | null | undefined,
): JournalGridPreferences {
  if (!raw || typeof raw !== "object") {
    return {
      columnOrder: [...DEFAULT_JOURNAL_GRID_PREFS.columnOrder],
      sortBy: null,
      sortDir: null,
    };
  }

  const seen = new Set<JournalGridColumnId>();
  const ordered: JournalGridColumnId[] = [];
  if (Array.isArray(raw.columnOrder)) {
    for (const item of raw.columnOrder) {
      if (typeof item === "string" && VALID_COL_SET.has(item)) {
        const col = item as JournalGridColumnId;
        if (!seen.has(col)) {
          seen.add(col);
          ordered.push(col);
        }
      }
    }
  }
  for (const fallback of JOURNAL_GRID_COLUMNS) {
    if (!seen.has(fallback)) ordered.push(fallback);
  }

  const sortBy =
    typeof raw.sortBy === "string" && VALID_COL_SET.has(raw.sortBy)
      ? (raw.sortBy as JournalGridColumnId)
      : null;
  const sortDir: JournalGridSortDir =
    sortBy && (raw.sortDir === "asc" || raw.sortDir === "desc") ? raw.sortDir : null;

  return {
    columnOrder: ordered,
    sortBy: sortDir ? sortBy : null,
    sortDir,
  };
}

export function areJournalGridPrefsEqual(
  a: JournalGridPreferences,
  b: JournalGridPreferences,
): boolean {
  return (
    a.sortBy === b.sortBy &&
    a.sortDir === b.sortDir &&
    a.columnOrder.length === b.columnOrder.length &&
    a.columnOrder.every((col, idx) => col === b.columnOrder[idx])
  );
}

export function isDefaultJournalGridPrefs(prefs: JournalGridPreferences): boolean {
  return areJournalGridPrefsEqual(prefs, DEFAULT_JOURNAL_GRID_PREFS);
}

export function reorderColumnOrder(
  order: readonly JournalGridColumnId[],
  fromId: JournalGridColumnId,
  toId: JournalGridColumnId,
): JournalGridColumnId[] {
  if (fromId === toId) return [...order];
  const next = [...order];
  const fromIdx = next.indexOf(fromId);
  const toIdx = next.indexOf(toId);
  if (fromIdx < 0 || toIdx < 0) return next;
  next.splice(fromIdx, 1);
  next.splice(toIdx, 0, fromId);
  return next;
}

export function moveColumnOrder(
  order: readonly JournalGridColumnId[],
  colId: JournalGridColumnId,
  delta: -1 | 1,
): JournalGridColumnId[] {
  const idx = order.indexOf(colId);
  if (idx < 0) return [...order];
  const target = idx + delta;
  if (target < 0 || target >= order.length) return [...order];
  const next = [...order];
  const [moved] = next.splice(idx, 1);
  next.splice(target, 0, moved!);
  return next;
}

export function nextSortState(
  current: { sortBy: JournalGridColumnId | null; sortDir: JournalGridSortDir },
  clickedCol: JournalGridColumnId,
): { sortBy: JournalGridColumnId | null; sortDir: JournalGridSortDir } {
  if (current.sortBy !== clickedCol) {
    return { sortBy: clickedCol, sortDir: clickedCol === "date" ? "asc" : "asc" };
  }
  if (current.sortDir === "asc") {
    return { sortBy: clickedCol, sortDir: "desc" };
  }
  return { sortBy: null, sortDir: null };
}

export function serializeJournalGridPrefsToControlData(
  prefs: JournalGridPreferences,
): Record<string, string> {
  const clean = sanitizeJournalGridPrefs(prefs);
  return {
    v: "1",
    cols: clean.columnOrder.join(","),
    sortBy: clean.sortBy ?? "",
    sortDir: clean.sortDir ?? "",
  };
}

export function parseJournalGridPrefsFromControl(
  ctrl: Pick<Control, "data"> | null | undefined,
): JournalGridPreferences {
  if (!ctrl?.data) return sanitizeJournalGridPrefs(null);
  const colsRaw = (ctrl.data["cols"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as JournalGridColumnId[];
  const sortByRaw = (ctrl.data["sortBy"] ?? "").trim();
  const sortDirRaw = (ctrl.data["sortDir"] ?? "").trim();
  return sanitizeJournalGridPrefs({
    columnOrder: colsRaw,
    sortBy: sortByRaw ? (sortByRaw as JournalGridColumnId) : null,
    sortDir: sortDirRaw === "asc" || sortDirRaw === "desc" ? sortDirRaw : null,
  });
}

// Local instant-hydration mirror (avoids visual flicker while Firestore control loads)
function localPrefsKey(uid: string, entityId: string): string {
  return `prisma:lancamentos:grid-prefs:v1:${uid}:${entityId}`;
}

export function readLocalJournalGridPrefs(
  uid: string,
  entityId: string,
): JournalGridPreferences | null {
  if (!uid || !entityId || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(localPrefsKey(uid, entityId));
    if (!raw) return null;
    return sanitizeJournalGridPrefs(JSON.parse(raw) as Partial<JournalGridPreferences>);
  } catch {
    return null;
  }
}

export function writeLocalJournalGridPrefs(
  uid: string,
  entityId: string,
  prefs: JournalGridPreferences,
): void {
  if (!uid || !entityId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      localPrefsKey(uid, entityId),
      JSON.stringify(sanitizeJournalGridPrefs(prefs)),
    );
  } catch {
    // Safe ignore in private/restricted storage environments
  }
}

export interface JournalGridSortSummary {
  debitCode: string;
  debitLabel: string;
  creditCode: string;
  creditLabel: string;
  history: string;
}

export function sortJournalEntriesForGrid<T extends JournalEntryRecord>(
  entries: readonly T[],
  summaryByEntryId: ReadonlyMap<string, JournalGridSortSummary>,
  sortBy: JournalGridColumnId | null,
  sortDir: JournalGridSortDir,
): T[] {
  if (!sortBy || !sortDir) return [...entries];
  const factor = sortDir === "asc" ? 1 : -1;

  return [...entries].sort((a, b) => {
    const sa = summaryByEntryId.get(a.id);
    const sb = summaryByEntryId.get(b.id);

    let cmp = 0;
    if (sortBy === "date") {
      cmp = a.entry_date.localeCompare(b.entry_date);
    } else if (sortBy === "amount") {
      cmp = cents(a.total_debit) - cents(b.total_debit);
    } else if (sortBy === "debitAccount") {
      cmp =
        compareCodes(sa?.debitCode ?? "", sb?.debitCode ?? "") ||
        (sa?.debitLabel ?? "").localeCompare(sb?.debitLabel ?? "", "pt-BR");
    } else if (sortBy === "creditAccount") {
      cmp =
        compareCodes(sa?.creditCode ?? "", sb?.creditCode ?? "") ||
        (sa?.creditLabel ?? "").localeCompare(sb?.creditLabel ?? "", "pt-BR");
    } else if (sortBy === "history") {
      cmp = (sa?.history ?? a.description).localeCompare(sb?.history ?? b.description, "pt-BR");
    }

    if (cmp !== 0) return factor * cmp;
    return b.entry_date.localeCompare(a.entry_date) || b.id.localeCompare(a.id);
  });
}
