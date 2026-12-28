import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { isBrowserOnline, useOnlineStatus } from "@/lib/connectivity";
import { isEntityMirrorReady, readSyncState } from "@/lib/local-mirror";
import { ensureEntityMirrorSynced, type SyncRunResult } from "@/integrations/firebase/sync-engine";

export interface LocalSyncContextValue {
  isOnline: boolean;
  mirrorReady: boolean;
  syncing: boolean;
  bootstrapping: boolean;
  lastSyncedAt: number | null;
  syncNow: () => Promise<SyncRunResult | null>;
  resyncAll: () => Promise<SyncRunResult | null>;
}

const LocalSyncContext = createContext<LocalSyncContextValue | null>(null);

export function LocalSyncProvider({
  uid,
  entityId,
  children,
}: {
  uid: string;
  entityId: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const isOnline = useOnlineStatus();
  const [mirrorReady, setMirrorReady] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const activeScopeRef = useRef(`${uid}::${entityId}`);

  const refreshEntityQueriesFromMirror = useCallback(async () => {
    await queryClient.invalidateQueries({
      predicate: (q) => q.queryKey.includes(entityId),
    });
  }, [queryClient, entityId]);

  const runInitialLoad = useCallback(async () => {
    const scope = `${uid}::${entityId}`;
    activeScopeRef.current = scope;
    setBootstrapError(null);

    const ready = await isEntityMirrorReady(uid, entityId);
    if (activeScopeRef.current !== scope) return;

    if (ready) {
      const state = await readSyncState(uid, entityId);
      if (activeScopeRef.current !== scope) return;
      setMirrorReady(true);
      setBootstrapping(false);
      setLastSyncedAt(state?.lastDeltaAt ?? state?.initializedAt ?? null);

      // Background delta sync on app open / entity switch (only if online)
      if (isBrowserOnline()) {
        setSyncing(true);
        try {
          const result = await ensureEntityMirrorSynced(uid, entityId, { mode: "auto" });
          if (activeScopeRef.current !== scope) return;
          setLastSyncedAt(Date.now());
          if (result.changedCollections.length > 0) {
            await refreshEntityQueriesFromMirror();
          }
        } catch (error) {
          console.warn("[Prisma Sync] Falha na sincronização incremental em segundo plano:", error);
        } finally {
          if (activeScopeRef.current === scope) setSyncing(false);
        }
      }
      return;
    }

    // First open for this entity in this browser: bootstrap local mirror once
    setMirrorReady(false);
    setBootstrapping(true);
    setSyncing(true);
    try {
      await ensureEntityMirrorSynced(uid, entityId, { mode: "auto" });
      if (activeScopeRef.current !== scope) return;
      setMirrorReady(true);
      setLastSyncedAt(Date.now());
      await refreshEntityQueriesFromMirror();
    } catch (error) {
      if (activeScopeRef.current !== scope) return;
      setBootstrapError(
        error instanceof Error
          ? error.message
          : "Não foi possível preparar a cópia local desta entidade.",
      );
    } finally {
      if (activeScopeRef.current === scope) {
        setBootstrapping(false);
        setSyncing(false);
      }
    }
  }, [uid, entityId, refreshEntityQueriesFromMirror]);

  useEffect(() => {
    void runInitialLoad();
  }, [runInitialLoad]);

  const syncNow = useCallback(async (): Promise<SyncRunResult | null> => {
    if (!isBrowserOnline()) {
      toast.info("Sem conexão com a internet. Exibindo a cópia local salva no navegador.");
      return null;
    }
    if (syncing) {
      toast.info("Sincronização já está em andamento.");
      return null;
    }
    setSyncing(true);
    try {
      const result = await ensureEntityMirrorSynced(uid, entityId, { mode: "delta" });
      setMirrorReady(true);
      setLastSyncedAt(Date.now());
      // Always re-read active mirror-backed queries (0 Firestore reads) so the view reflects the verified local copy
      await refreshEntityQueriesFromMirror();
      if (
        result.changedCollections.length > 0 ||
        result.upsertedCount > 0 ||
        result.deletedCount > 0
      ) {
        const parts: string[] = [];
        if (result.upsertedCount > 0) parts.push(`${result.upsertedCount} atualização(ões)`);
        if (result.deletedCount > 0) parts.push(`${result.deletedCount} exclusão(ões)`);
        toast.success(
          parts.length > 0
            ? `Cópia local atualizada (${parts.join(", ")}).`
            : "Cópia local atualizada.",
        );
      } else {
        toast.success("Dados já estão atualizados.");
      }
      return result;
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Não foi possível atualizar a cópia local.",
      );
      return null;
    } finally {
      setSyncing(false);
    }
  }, [uid, entityId, syncing, refreshEntityQueriesFromMirror]);

  const resyncAll = useCallback(async (): Promise<SyncRunResult | null> => {
    if (!isBrowserOnline()) {
      toast.error("Conecte-se à internet para ressincronizar a cópia local.");
      return null;
    }
    if (syncing) {
      toast.info("Sincronização já está em andamento.");
      return null;
    }
    setSyncing(true);
    try {
      const result = await ensureEntityMirrorSynced(uid, entityId, { mode: "full" });
      setMirrorReady(true);
      setLastSyncedAt(Date.now());
      await refreshEntityQueriesFromMirror();
      toast.success("Cópia local ressincronizada por completo.");
      return result;
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Não foi possível ressincronizar a cópia local.",
      );
      return null;
    } finally {
      setSyncing(false);
    }
  }, [uid, entityId, syncing, refreshEntityQueriesFromMirror]);

  const value = useMemo<LocalSyncContextValue>(
    () => ({
      isOnline,
      mirrorReady,
      syncing,
      bootstrapping,
      lastSyncedAt,
      syncNow,
      resyncAll,
    }),
    [isOnline, mirrorReady, syncing, bootstrapping, lastSyncedAt, syncNow, resyncAll],
  );

  if (bootstrapError && !mirrorReady) {
    return (
      <div role="alert" className="flex min-h-screen items-center justify-center p-6 text-center">
        <div className="max-w-md space-y-3">
          <p className="font-medium text-foreground">{bootstrapError}</p>
          <button
            type="button"
            className="text-sm font-medium text-primary underline"
            onClick={() => void runInitialLoad()}
          >
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }

  if (bootstrapping && !mirrorReady) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-screen items-center justify-center p-6 text-sm text-muted-foreground"
      >
        Preparando cópia local da entidade…
      </div>
    );
  }

  return <LocalSyncContext.Provider value={value}>{children}</LocalSyncContext.Provider>;
}

export function useOptionalLocalSync(): LocalSyncContextValue | null {
  return useContext(LocalSyncContext);
}

export function useLocalSync(): LocalSyncContextValue {
  const ctx = useContext(LocalSyncContext);
  if (!ctx) throw new Error("useLocalSync must be used inside LocalSyncProvider");
  return ctx;
}
