import type { Session, SupabaseClient, User } from "@supabase/supabase-js";
import type { Database } from "./types";
import { expectedLevel } from "@/lib/accounts";

type Row = Record<string, unknown>;
type Store = Record<string, Row[]>;
type AuthEvent = "INITIAL_SESSION" | "SIGNED_IN" | "SIGNED_OUT" | "USER_UPDATED";
type AuthListener = (event: AuthEvent, session: Session | null) => void;

const STORAGE_KEY = "controle_financeiro_local_db_v1";
const SESSION_KEY = "controle_financeiro_local_session_v1";
const SIGNED_OUT_KEY = "controle_financeiro_local_signed_out_v1";

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeSession(email: string, id = "local-user-1", fullName?: string): Session {
  const user = {
    id,
    aud: "authenticated",
    role: "authenticated",
    email,
    email_confirmed_at: nowIso(),
    phone: "",
    confirmed_at: nowIso(),
    last_sign_in_at: nowIso(),
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { full_name: fullName ?? email.split("@")[0] ?? "Usuário" },
    identities: [],
    created_at: nowIso(),
    updated_at: nowIso(),
  } as unknown as User;

  return {
    access_token: "local-dev-token",
    refresh_token: "local-dev-refresh",
    expires_in: 3600 * 24 * 30,
    expires_at: Math.floor(Date.now() / 1000) + 3600 * 24 * 30,
    token_type: "bearer",
    user,
  };
}

let memoryStore: Store = {};

function loadStore(): Store {
  if (typeof window === "undefined") return memoryStore;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      memoryStore = JSON.parse(raw) as Store;
      return memoryStore;
    }
  } catch {
    // ignore storage errors
  }
  return memoryStore;
}

function saveStore(store: Store): void {
  memoryStore = store;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage errors
  }
}

function getTable(store: Store, table: string): Row[] {
  if (!store[table]) store[table] = [];
  return store[table]!;
}

function readInitialSession(): Session | null {
  if (typeof window === "undefined") return null;
  try {
    if (window.localStorage.getItem(SIGNED_OUT_KEY) === "1") return null;
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (raw) return JSON.parse(raw) as Session;
    const defaultSession = makeSession(
      "usuario@controlefinanceiro.local",
      "local-user-1",
      "Minha Conta",
    );
    window.localStorage.setItem(SESSION_KEY, JSON.stringify(defaultSession));
    return defaultSession;
  } catch {
    return makeSession("usuario@controlefinanceiro.local", "local-user-1", "Minha Conta");
  }
}

class LocalQueryBuilder implements PromiseLike<{ data: unknown; error: unknown }> {
  private op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private selectClause = "*";
  private payload: unknown = null;
  private filters: Array<{ col: string; val: unknown }> = [];
  private orders: Array<{ col: string; ascending: boolean }> = [];
  private rangeBounds: [number, number] | null = null;
  private singleMode: "none" | "single" | "maybeSingle" = "none";

  constructor(private readonly table: string) {}

  select(columns = "*"): this {
    this.selectClause = columns;
    return this;
  }

  insert(values: unknown): this {
    this.op = "insert";
    this.payload = values;
    return this;
  }

  update(values: unknown): this {
    this.op = "update";
    this.payload = values;
    return this;
  }

  upsert(values: unknown): this {
    this.op = "upsert";
    this.payload = values;
    return this;
  }

  delete(): this {
    this.op = "delete";
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }): this {
    this.orders.push({ col, ascending: opts?.ascending !== false });
    return this;
  }

  range(from: number, to: number): this {
    this.rangeBounds = [from, to];
    return this;
  }

  single(): this {
    this.singleMode = "single";
    return this;
  }

  maybeSingle(): this {
    this.singleMode = "maybeSingle";
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) => row[f.col] === f.val);
  }

  private execute(): { data: unknown; error: unknown } {
    const store = loadStore();
    const rows = getTable(store, this.table);

    if (this.op === "insert") {
      const incoming = Array.isArray(this.payload)
        ? (this.payload as Row[])
        : [this.payload as Row];
      const inserted: Row[] = [];
      for (const item of incoming) {
        if (this.table === "chart_of_accounts") {
          const dup = rows.find(
            (r) => r["entity_id"] === item["entity_id"] && r["code"] === item["code"],
          );
          if (dup) {
            return {
              data: null,
              error: {
                code: "23505",
                message: `Já existe uma conta com o código ${String(item["code"])}.`,
              },
            };
          }
        }
        const now = nowIso();
        const record: Row = {
          id: newId(),
          created_at: now,
          updated_at: now,
          ...item,
        };
        if (this.table === "chart_of_accounts") {
          record["level"] = item["level"] ?? expectedLevel(String(item["code"] ?? ""));
          record["allow_classification"] = item["account_type"] === "analytic";
          if (record["short_code"] === undefined) record["short_code"] = null;
          if (record["is_active"] === undefined) record["is_active"] = true;
        }
        if (this.table === "bank_accounts" && record["is_active"] === undefined) {
          record["is_active"] = true;
        }
        if (this.table === "contacts" && record["is_active"] === undefined) {
          record["is_active"] = true;
        }
        if (this.table === "financial_categories" && record["is_active"] === undefined) {
          record["is_active"] = true;
        }
        rows.push(record);
        inserted.push(record);
      }
      saveStore(store);
      return { data: this.singleMode !== "none" ? (inserted[0] ?? null) : inserted, error: null };
    }

    if (this.op === "update") {
      const patch = this.payload as Row;
      const updated: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        const current = rows[i]!;
        if (!this.matches(current)) continue;
        if (
          this.table === "chart_of_accounts" &&
          patch["code"] &&
          patch["code"] !== current["code"]
        ) {
          const dup = rows.find(
            (r) =>
              r["id"] !== current["id"] &&
              r["entity_id"] === current["entity_id"] &&
              r["code"] === patch["code"],
          );
          if (dup) {
            return {
              data: null,
              error: {
                code: "23505",
                message: `Já existe uma conta com o código ${String(patch["code"])}.`,
              },
            };
          }
        }
        const next: Row = { ...current, ...patch, updated_at: nowIso() };
        if (this.table === "chart_of_accounts" && typeof next["code"] === "string") {
          next["level"] = patch["level"] ?? expectedLevel(next["code"]);
          next["allow_classification"] = next["account_type"] === "analytic";
        }
        rows[i] = next;
        updated.push(next);
      }
      saveStore(store);
      return { data: this.singleMode !== "none" ? (updated[0] ?? null) : updated, error: null };
    }

    if (this.op === "upsert") {
      const incoming = Array.isArray(this.payload)
        ? (this.payload as Row[])
        : [this.payload as Row];
      const keyCol = this.table === "user_settings" ? "user_id" : "id";
      const out: Row[] = [];
      for (const item of incoming) {
        const idx = rows.findIndex((r) => item[keyCol] !== undefined && r[keyCol] === item[keyCol]);
        const now = nowIso();
        if (idx >= 0) {
          const next = { ...rows[idx]!, ...item, updated_at: now };
          rows[idx] = next;
          out.push(next);
        } else {
          const next = {
            ...(keyCol === "id" ? { id: newId() } : {}),
            created_at: now,
            updated_at: now,
            ...item,
          };
          rows.push(next);
          out.push(next);
        }
      }
      saveStore(store);
      return { data: this.singleMode !== "none" ? (out[0] ?? null) : out, error: null };
    }

    if (this.op === "delete") {
      const toDelete = rows.filter((r) => this.matches(r));
      if (this.table === "chart_of_accounts") {
        const bankAccounts = getTable(store, "bank_accounts");
        const categories = getTable(store, "financial_categories");
        for (const target of toDelete) {
          const id = target["id"];
          const hasChildren = rows.some((r) => r["parent_id"] === id);
          const usedByBank = bankAccounts.some((b) => b["ledger_account_id"] === id);
          const usedByCat = categories.some((c) => c["ledger_account_id"] === id);
          if (hasChildren || usedByBank || usedByCat) {
            return {
              data: null,
              error: {
                code: "23503",
                message:
                  "Esta conta possui subcontas ou vínculos e não pode ser excluída. Inative-a.",
              },
            };
          }
        }
      }
      store[this.table] = rows.filter((r) => !this.matches(r));
      saveStore(store);
      return { data: toDelete, error: null };
    }

    // select
    let result = rows.filter((r) => this.matches(r)).map((r) => ({ ...r }));

    if (this.table === "entity_members" && this.selectClause.includes("entities(")) {
      const entities = getTable(store, "entities");
      result = result.map((m) => {
        const ent = entities.find((e) => e["id"] === m["entity_id"]) ?? null;
        return {
          ...m,
          entities: ent
            ? {
                id: ent["id"],
                name: ent["name"],
                functional_currency: ent["functional_currency"] ?? "BRL",
              }
            : null,
        };
      });
    }

    if (this.orders.length > 0) {
      result.sort((a, b) => {
        for (const o of this.orders) {
          const av = String(a[o.col] ?? "");
          const bv = String(b[o.col] ?? "");
          const cmp = av.localeCompare(bv, "pt-BR");
          if (cmp !== 0) return o.ascending ? cmp : -cmp;
        }
        return 0;
      });
    }

    if (this.rangeBounds) {
      result = result.slice(this.rangeBounds[0], this.rangeBounds[1] + 1);
    }

    if (this.singleMode === "maybeSingle") {
      return { data: result[0] ?? null, error: null };
    }
    if (this.singleMode === "single") {
      if (!result[0])
        return { data: null, error: { code: "PGRST116", message: "Registro não encontrado." } };
      return { data: result[0], error: null };
    }
    return { data: result, error: null };
  }

  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?:
      ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }
}

export function createLocalSupabaseClient(): SupabaseClient<Database> {
  let currentSession: Session | null = readInitialSession();
  const listeners = new Set<AuthListener>();

  const emit = (event: AuthEvent, session: Session | null) => {
    currentSession = session;
    if (typeof window !== "undefined") {
      try {
        if (session) {
          window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
          window.localStorage.removeItem(SIGNED_OUT_KEY);
        } else {
          window.localStorage.removeItem(SESSION_KEY);
          window.localStorage.setItem(SIGNED_OUT_KEY, "1");
        }
      } catch {
        // ignore
      }
    }
    listeners.forEach((cb) => cb(event, session));
  };

  const client = {
    auth: {
      async getSession() {
        if (!currentSession && typeof window !== "undefined") {
          currentSession = readInitialSession();
        }
        return { data: { session: currentSession }, error: null };
      },
      onAuthStateChange(callback: AuthListener) {
        listeners.add(callback);
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                listeners.delete(callback);
              },
            },
          },
        };
      },
      async signInWithPassword({ email }: { email: string; password: string }) {
        const session = makeSession(email.trim() || "usuario@controlefinanceiro.local");
        emit("SIGNED_IN", session);
        return { data: { user: session.user, session }, error: null };
      },
      async signUp({ email }: { email: string; password: string }) {
        const session = makeSession(email.trim() || "usuario@controlefinanceiro.local");
        emit("SIGNED_IN", session);
        return { data: { user: session.user, session }, error: null };
      },
      async signOut() {
        emit("SIGNED_OUT", null);
        return { error: null };
      },
      async setSession(tokens: { access_token?: string; refresh_token?: string }) {
        const session = currentSession ?? makeSession("usuario@controlefinanceiro.local");
        if (tokens.access_token) session.access_token = tokens.access_token;
        emit("SIGNED_IN", session);
        return { data: { user: session.user, session }, error: null };
      },
    },
    from(table: string) {
      return new LocalQueryBuilder(table);
    },
    async rpc(fn: string, args: Record<string, unknown> = {}) {
      const store = loadStore();
      const userId = currentSession?.user?.id ?? "local-user-1";

      if (fn === "bootstrap_entity" || fn === "create_entity") {
        const entities = getTable(store, "entities");
        const members = getTable(store, "entity_members");
        const settings = getTable(store, "user_settings");
        const id = newId();
        const now = nowIso();
        const name = String(args["_name"] ?? "Minha entidade").trim() || "Minha entidade";

        entities.push({
          id,
          name,
          document: null,
          functional_currency: "BRL",
          created_by: userId,
          created_at: now,
          updated_at: now,
        });
        members.push({
          id: newId(),
          entity_id: id,
          user_id: userId,
          role: "owner",
          created_at: now,
          updated_at: now,
        });
        const existingSettings = settings.findIndex((s) => s["user_id"] === userId);
        if (existingSettings >= 0) {
          settings[existingSettings]!["active_entity_id"] = id;
          settings[existingSettings]!["updated_at"] = now;
        } else {
          settings.push({
            user_id: userId,
            active_entity_id: id,
            theme: "system",
            preferences: {},
            created_at: now,
            updated_at: now,
          });
        }
        saveStore(store);
        return { data: id, error: null };
      }

      if (fn === "import_chart_of_accounts") {
        const entityId = String(args["_entity"] ?? "");
        const incoming =
          (args["_accounts"] as Array<{
            code: string;
            description: string;
            account_type: string;
            parent_code: string | null;
            level: number;
            nature: number;
            currency: string | null;
          }>) ?? [];
        const accounts = getTable(store, "chart_of_accounts");
        const codeToId = new Map<string, string>();
        for (const a of accounts) {
          if (a["entity_id"] === entityId) {
            codeToId.set(String(a["code"]), String(a["id"]));
          }
        }
        const sorted = [...incoming].sort(
          (a, b) => a.level - b.level || a.code.localeCompare(b.code),
        );
        const now = nowIso();
        let inserted = 0;
        for (const item of sorted) {
          if (codeToId.has(item.code)) continue;
          const id = newId();
          const parentId = item.parent_code ? (codeToId.get(item.parent_code) ?? null) : null;
          accounts.push({
            id,
            entity_id: entityId,
            code: item.code,
            short_code: null,
            description: item.description,
            account_type: item.account_type,
            parent_id: parentId,
            level: item.level,
            nature: item.nature,
            currency: item.currency,
            is_active: true,
            allow_classification: item.account_type === "analytic",
            created_at: now,
            updated_at: now,
          });
          codeToId.set(item.code, id);
          inserted++;
        }
        saveStore(store);
        return { data: inserted, error: null };
      }

      return { data: null, error: { message: `Função RPC desconhecida: ${fn}` } };
    },
  };

  return client as unknown as SupabaseClient<Database>;
}
