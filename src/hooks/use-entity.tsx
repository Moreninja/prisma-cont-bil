import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { User } from "firebase/auth";
import {
  createUserEntity,
  loadUserEntities,
  setActiveUserEntity,
  type EntityRecord,
} from "@/integrations/firebase/db";

export type EntityRole = "owner" | "admin" | "editor" | "viewer";
export type EntitySummary = EntityRecord;

interface EntityContextValue {
  user: User;
  entity: EntitySummary;
  entities: EntitySummary[];
  canEdit: boolean;
  setActiveEntity: (id: string) => Promise<void>;
  createEntity: (name: string) => Promise<void>;
}

const EntityContext = createContext<EntityContextValue | null>(null);

export function EntityProvider({ user, children }: { user: User; children: ReactNode }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["entities", user.uid],
    queryFn: () => loadUserEntities(user),
    staleTime: 5 * 60_000,
  });

  const value = useMemo<EntityContextValue | null>(() => {
    const data = query.data;
    if (!data) return null;
    const entity = data.entities.find((e) => e.id === data.activeId) ?? data.entities[0];
    if (!entity) return null;
    const setActiveEntity = async (id: string) => {
      await setActiveUserEntity(user.uid, id);
      await queryClient.invalidateQueries();
    };
    const createEntity = async (name: string) => {
      await createUserEntity(user.uid, name);
      await queryClient.invalidateQueries();
    };
    return {
      user,
      entity,
      entities: data.entities,
      canEdit: entity.role !== "viewer",
      setActiveEntity,
      createEntity,
    };
  }, [query.data, user, queryClient]);

  if (query.isError) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6 text-center">
        <div>
          <p className="font-medium">Não foi possível carregar sua entidade contábil.</p>
          <button
            className="mt-3 text-sm text-primary underline"
            onClick={() => void query.refetch()}
          >
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }
  if (!value) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        Carregando…
      </div>
    );
  }
  return <EntityContext.Provider value={value}>{children}</EntityContext.Provider>;
}

export function useEntity(): EntityContextValue {
  const ctx = useContext(EntityContext);
  if (!ctx) throw new Error("useEntity must be used inside EntityProvider");
  return ctx;
}
