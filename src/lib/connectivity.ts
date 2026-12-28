import { useEffect, useState } from "react";

let onlineOverride: boolean | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export class OfflineWriteBlockedError extends Error {
  readonly code = "offline-write-blocked";
  constructor(actionLabel?: string) {
    const suffix = actionLabel ? ` (${actionLabel})` : "";
    super(
      `Sem conexão com a internet. Você está no modo somente consulta usando a cópia local; reconecte-se para salvar alterações${suffix}.`,
    );
    this.name = "OfflineWriteBlockedError";
  }
}

export function isBrowserOnline(): boolean {
  if (onlineOverride !== null) return onlineOverride;
  if (typeof navigator === "undefined") return true;
  return navigator.onLine !== false;
}

/**
 * Throws a clear OfflineWriteBlockedError before attempting any Firestore mutation when offline.
 */
export function assertOnlineForWrite(actionLabel?: string): void {
  if (!isBrowserOnline()) {
    throw new OfflineWriteBlockedError(actionLabel);
  }
}

/**
 * Detects offline / network-unreachable errors thrown by Firestore SDK or fetch.
 */
export function isOfflineNetworkError(error: unknown): boolean {
  if (!isBrowserOnline()) return true;
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: unknown }).code ?? "").toLowerCase();
  const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return (
    code === "unavailable" ||
    code === "offline-write-blocked" ||
    message.includes("client is offline") ||
    message.includes("network error") ||
    message.includes("failed to fetch") ||
    message.includes("err_internet_disconnected") ||
    message.includes("backend didn't respond")
  );
}

/**
 * React hook tracking browser online/offline connectivity reactively.
 */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState<boolean>(() => isBrowserOnline());

  useEffect(() => {
    const sync = () => setOnline(isBrowserOnline());
    listeners.add(sync);
    if (typeof window !== "undefined") {
      window.addEventListener("online", sync);
      window.addEventListener("offline", sync);
    }
    sync();
    return () => {
      listeners.delete(sync);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", sync);
        window.removeEventListener("offline", sync);
      }
    };
  }, []);

  return online;
}

/**
 * Test-only override for simulating online/offline states deterministically.
 */
export function setOnlineOverrideForTests(value: boolean | null): void {
  onlineOverride = value;
  notifyListeners();
}
