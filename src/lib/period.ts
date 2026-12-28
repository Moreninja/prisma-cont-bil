import { iso, isValidIsoDate, month } from "./books";
import { formatDate } from "./format";

export type PeriodPreset =
  "current_month" | "previous_month" | "last_30_days" | "last_90_days" | "current_year";

export interface PeriodRange {
  start: string;
  end: string;
}

export const PERIOD_PRESETS: ReadonlyArray<{
  id: PeriodPreset;
  label: string;
  shortLabel: string;
}> = [
  { id: "current_month", label: "Mês atual", shortLabel: "Mês atual" },
  { id: "previous_month", label: "Mês anterior", shortLabel: "Mês anterior" },
  { id: "last_30_days", label: "Últimos 30 dias", shortLabel: "30 dias" },
  { id: "last_90_days", label: "Últimos 90 dias", shortLabel: "90 dias" },
  { id: "current_year", label: "Ano atual", shortLabel: "Ano atual" },
];

function shiftDays(isoDate: string, deltaDays: number): string {
  const year = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const dt = new Date(Date.UTC(year, m - 1, day + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function computePeriodPreset(preset: PeriodPreset, today = iso()): PeriodRange {
  const base = isValidIsoDate(today) ? today : iso();
  switch (preset) {
    case "current_month":
      return { start: base.slice(0, 7) + "-01", end: month(base, 0, 31) };
    case "previous_month": {
      const prevStart = month(base.slice(0, 7) + "-01", -1, 1);
      return { start: prevStart, end: month(prevStart, 0, 31) };
    }
    case "last_30_days":
      return { start: shiftDays(base, -29), end: base };
    case "last_90_days":
      return { start: shiftDays(base, -89), end: base };
    case "current_year": {
      const year = base.slice(0, 4);
      return { start: `${year}-01-01`, end: `${year}-12-31` };
    }
  }
}

export function detectActivePreset(range: PeriodRange, today = iso()): PeriodPreset | null {
  for (const preset of PERIOD_PRESETS) {
    const target = computePeriodPreset(preset.id, today);
    if (target.start === range.start && target.end === range.end) {
      return preset.id;
    }
  }
  return null;
}

export function isValidPeriodRange(start: string, end: string): boolean {
  return isValidIsoDate(start) && isValidIsoDate(end) && start <= end;
}

export function evaluatePeriodInputs(
  startInput: string,
  endInput: string,
  lastValidRange: PeriodRange,
): { validRange: PeriodRange; dateError: string | null } {
  if (isValidPeriodRange(startInput, endInput)) {
    return { validRange: { start: startInput, end: endInput }, dateError: null };
  }
  const kept = `${formatDate(lastValidRange.start)} a ${formatDate(lastValidRange.end)}`;
  if (!isValidIsoDate(startInput) || !isValidIsoDate(endInput)) {
    return {
      validRange: lastValidRange,
      dateError: `Data inválida no filtro de período. Exibindo o último período válido (${kept}).`,
    };
  }
  return {
    validRange: lastValidRange,
    dateError: `A data inicial não pode ser maior que a data final. Exibindo o último período válido (${kept}).`,
  };
}

export function periodStorageKey(entityId?: string): string {
  return `prisma:period:${entityId || "global"}`;
}

export function loadStoredPeriod(entityId?: string, today = iso()): PeriodRange {
  const fallback = computePeriodPreset("current_month", today);
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(periodStorageKey(entityId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PeriodRange>;
    if (
      typeof parsed.start === "string" &&
      typeof parsed.end === "string" &&
      isValidPeriodRange(parsed.start, parsed.end)
    ) {
      return { start: parsed.start, end: parsed.end };
    }
  } catch {
    // Ignore malformed storage or unavailable localStorage
  }
  return fallback;
}

export function saveStoredPeriod(entityId: string | undefined, range: PeriodRange): void {
  if (typeof window === "undefined") return;
  if (!isValidPeriodRange(range.start, range.end)) return;
  try {
    window.localStorage.setItem(periodStorageKey(entityId), JSON.stringify(range));
  } catch {
    // Ignore storage quota/privacy errors
  }
}
