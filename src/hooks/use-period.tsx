import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import {
  computePeriodPreset,
  detectActivePreset,
  evaluatePeriodInputs,
  loadStoredPeriod,
  saveStoredPeriod,
  type PeriodPreset,
  type PeriodRange,
} from "@/lib/period";

interface PeriodStoreState {
  startInput: string;
  endInput: string;
  validRange: PeriodRange;
  dateError: string | null;
}

const stores = new Map<string, PeriodStoreState>();
const listeners = new Map<string, Set<() => void>>();

function keyFor(entityId?: string): string {
  return entityId || "global";
}

function getOrCreateState(entityId?: string): PeriodStoreState {
  const k = keyFor(entityId);
  const existing = stores.get(k);
  if (existing) return existing;
  const initial = loadStoredPeriod(entityId);
  const state: PeriodStoreState = {
    startInput: initial.start,
    endInput: initial.end,
    validRange: initial,
    dateError: null,
  };
  stores.set(k, state);
  return state;
}

function emit(entityId?: string): void {
  const k = keyFor(entityId);
  const set = listeners.get(k);
  if (!set) return;
  for (const fn of set) fn();
}

function subscribe(entityId: string | undefined, listener: () => void): () => void {
  const k = keyFor(entityId);
  let set = listeners.get(k);
  if (!set) {
    set = new Set();
    listeners.set(k, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

function updateInputs(entityId: string | undefined, nextStart: string, nextEnd: string): void {
  const k = keyFor(entityId);
  const prev = getOrCreateState(entityId);
  const { validRange, dateError } = evaluatePeriodInputs(nextStart, nextEnd, prev.validRange);
  const nextState: PeriodStoreState = {
    startInput: nextStart,
    endInput: nextEnd,
    validRange,
    dateError,
  };
  stores.set(k, nextState);
  if (!dateError) {
    saveStoredPeriod(entityId, validRange);
  }
  emit(entityId);
}

function applyPresetToStore(entityId: string | undefined, preset: PeriodPreset): void {
  const range = computePeriodPreset(preset);
  updateInputs(entityId, range.start, range.end);
}

function restoreValidToStore(entityId: string | undefined): void {
  const prev = getOrCreateState(entityId);
  updateInputs(entityId, prev.validRange.start, prev.validRange.end);
}

export function resetPeriodStoreForTests(): void {
  stores.clear();
  for (const set of listeners.values()) {
    for (const fn of set) fn();
  }
}

const PeriodEntityContext = createContext<string | undefined>(undefined);

export function PeriodProvider({ entityId, children }: { entityId: string; children: ReactNode }) {
  return <PeriodEntityContext.Provider value={entityId}>{children}</PeriodEntityContext.Provider>;
}

export interface PeriodController {
  start: string;
  end: string;
  startInput: string;
  endInput: string;
  dateError: string | null;
  activePreset: PeriodPreset | null;
  setStart: (next: string) => void;
  setEnd: (next: string) => void;
  setRange: (start: string, end: string) => void;
  applyPreset: (preset: PeriodPreset) => void;
  restoreValid: () => void;
}

export function usePeriod(explicitEntityId?: string): PeriodController {
  const contextEntityId = useContext(PeriodEntityContext);
  const entityId = explicitEntityId ?? contextEntityId;

  const state = useSyncExternalStore(
    (cb) => subscribe(entityId, cb),
    () => getOrCreateState(entityId),
    () => getOrCreateState(entityId),
  );

  return {
    start: state.validRange.start,
    end: state.validRange.end,
    startInput: state.startInput,
    endInput: state.endInput,
    dateError: state.dateError,
    activePreset: detectActivePreset(state.validRange),
    setStart: (next: string) => updateInputs(entityId, next, getOrCreateState(entityId).endInput),
    setEnd: (next: string) => updateInputs(entityId, getOrCreateState(entityId).startInput, next),
    setRange: (start: string, end: string) => updateInputs(entityId, start, end),
    applyPreset: (preset: PeriodPreset) => applyPresetToStore(entityId, preset),
    restoreValid: () => restoreValidToStore(entityId),
  };
}
