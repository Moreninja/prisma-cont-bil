import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

export type EntityRole = "owner" | "admin" | "editor" | "viewer";
export interface EntitySummary {
  id: string;
  name: string;
  functionalCurrency: string;
  role: EntityRole;
}
interface EntityContextValue {
  user: User;
  entity: EntitySummary;
  entities: EntitySummary[];
  canEdit: boolean;
  setActiveEntity: (id: string) => Promise<void>;
  createEntity: (name: string) => Promise<void>;
}

const EntityContext = createContext<EntityContextValue | null>(null);

function defaultEntityName(user: User): string {
  const meta = user.user_metadata as Record<string, unknown>;
  const full =
    typeof meta["full_name"] === "string"
      ? meta["full_name"]
      : typeof meta["name"] === "string"
        ? meta["name"]
        : "";
  const base = full.trim() || (user.email ?? "").split("@")[0] || "Minha entidade";
  return `${base} — Pessoal`;
}

async function loadEntities(
  user: User,
): Promise<{ entities: EntitySummary[]; activeId: string | null }> {
  const fetchMembers = async () => {
    const { data, error } = await supabase
      .from("entity_members")
      .select("role, entities(id, name, functional_currency)")
      .eq("user_id", user.id);
    if (error) throw error;
    return data;
  };
  let members = await fetchMembers();
  if (members.length === 0) {
    const { error } = await supabase.rpc("bootstrap_entity", { _name: defaultEntityName(user) });
    if (error) throw error;
    members = await fetchMembers();
  }
  const entities: EntitySummary[] = [];
  for (const m of members) {
    if (!m.entities) continue;
    entities.push({
      id: m.entities.id,
      name: m.entities.name,
      functionalCurrency: m.entities.functional_currency,
      role: m.role as EntityRole,
    });
  }
  entities.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  const { data: settings, error } = await supabase
    .from("user_settings")
    .select("active_entity_id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (error) throw error;
  return { entities, activeId: settings?.active_entity_id ?? null };
}

export function EntityProvider({ user, children }: { user: User; children: ReactNode }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["entities", user.id],
    queryFn: () => loadEntities(user),
    staleTime: 5 * 60_000,
  });

  const value = useMemo<EntityContextValue | null>(() => {
    const data = query.data;
    if (!data) return null;
    const entity = data.entities.find((e) => e.id === data.activeId) ?? data.entities[0];
    if (!entity) return null;
    const setActiveEntity = async (id: string) => {
      const { error } = await supabase
        .from("user_settings")
        .upsert({ user_id: user.id, active_entity_id: id });
      if (error) throw error;
      await queryClient.invalidateQueries();
    };
    const createEntity = async (name: string) => {
      const { data: id, error } = await supabase.rpc("create_entity", { _name: name });
      if (error) throw error;
      await setActiveEntity(id);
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
  if (!value)
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        Carregando…
      </div>
    );
  return <EntityContext.Provider value={value}>{children}</EntityContext.Provider>;
}

export function useEntity(): EntityContextValue {
  const ctx = useContext(EntityContext);
  if (!ctx) throw new Error("useEntity must be used inside EntityProvider");
  return ctx;
}
