import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertOnlineForWrite,
  isBrowserOnline,
  isOfflineNetworkError,
  OfflineWriteBlockedError,
  setOnlineOverrideForTests,
} from "@/lib/connectivity";
import {
  buildNextSyncMetaControl,
  clearEntityMirror,
  clearOtherUsersMirror,
  clearUserMirror,
  computeDeltaCursorMs,
  decodeSyncDeletionPayload,
  deleteMirrorRecords,
  DELTA_CURSOR_SAFETY_WINDOW_MS,
  encodeSyncDeletionPayloads,
  isEntityMirrorReady,
  isInternalSyncControlKind,
  isOperationalControl,
  makeScopeKey,
  MIRROR_COLLECTIONS,
  MIRROR_SCHEMA_VERSION,
  OPERATIONAL_CONTROL_KINDS,
  parseSyncMetaControl,
  patchMirrorRecordsById,
  readEntitiesMeta,
  readMirrorCollection,
  readSyncState,
  replaceMirrorCollection,
  resetMirrorForTests,
  selectCollectionsNeedingDelta,
  SYNC_DEL_KIND,
  SYNC_META_ID,
  SYNC_META_KIND,
  upsertMirrorRecords,
  writeEntitiesMeta,
  writeSyncState,
} from "@/lib/local-mirror";
import {
  readAccountsFromMirror,
  readBankAccountsFromMirror,
  readBankTransactionsFromMirror,
  readBankTransactionsPageFromMirror,
  readCategoriesFromMirror,
  readClassificationRulesFromMirror,
  readContactsFromMirror,
  readControlsFromMirror,
  readFinancialSplitsFromMirror,
  readFinancialTransactionsFromMirror,
  readImportBatchesFromMirror,
  readJournalEntriesByAccountFromMirror,
  readJournalEntriesFromMirror,
  readJournalEntriesPageFromMirror,
  readJournalEntryLinesFromMirror,
  readMonthlyAggregatesFromMirror,
} from "@/integrations/firebase/mirror-reads";
import { PAGE_CONTROL_KINDS } from "@/components/workbench/model";
import type { Control } from "@/integrations/firebase/controls";
import type {
  AccountRecord,
  BankAccountRecord,
  BankTransactionRecord,
  CategoryRecord,
  ContactRecord,
  EntityRecord,
  ImportBatchRecord,
} from "@/integrations/firebase/db";
import type {
  ClassificationRuleRecord,
  FinancialSplitRecord,
  FinancialTransactionRecord,
  JournalEntryLineRecord,
  JournalEntryRecord,
} from "@/integrations/firebase/accounting-db";
import { AGG_META_ID, AGG_MONTH_KIND, AGG_VERSION } from "@/lib/monthly-aggregates";

const mockFirestore = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  setDoc: vi.fn(),
  runTransaction: vi.fn(),
  writeBatch: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({
  db: { __mockDb: true },
  auth: { currentUser: null },
  OperationType: {
    CREATE: "create",
    UPDATE: "update",
    DELETE: "delete",
    LIST: "list",
    GET: "get",
    WRITE: "write",
  },
  handleFirestoreError: (err: unknown) => {
    throw err;
  },
}));

vi.mock("firebase/firestore", async () => {
  const actual = await vi.importActual<typeof import("firebase/firestore")>("firebase/firestore");
  return {
    ...actual,
    collection: (_db: unknown, ...segments: string[]) => ({
      __type: "collection",
      path: segments.join("/"),
    }),
    doc: (_db: unknown, ...segments: string[]) => ({
      __type: "doc",
      id: segments[segments.length - 1] ?? "",
      path: segments.join("/"),
    }),
    query: (target: { path: string }, ...constraints: unknown[]) => ({
      __type: "query",
      path: target.path,
      constraints,
    }),
    where: (field: string, op: string, value: unknown) => ({
      __type: "where",
      field,
      op,
      value,
    }),
    orderBy: (field: string, dir = "asc") => ({
      __type: "orderBy",
      field,
      dir,
    }),
    limit: (n: number) => ({ __type: "limit", n }),
    serverTimestamp: () => ({ __serverTimestamp: true }),
    Timestamp: {
      fromMillis: (ms: number) => ({
        toMillis: () => ms,
        toDate: () => new Date(ms),
      }),
    },
    getDoc: (...args: unknown[]) => mockFirestore.getDoc(...args),
    getDocs: (...args: unknown[]) => mockFirestore.getDocs(...args),
    setDoc: (...args: unknown[]) => mockFirestore.setDoc(...args),
    runTransaction: (...args: unknown[]) => mockFirestore.runTransaction(...args),
    writeBatch: (...args: unknown[]) => mockFirestore.writeBatch(...args),
  };
});

import {
  applyLocalMirrorMutation,
  ensureEntityMirrorSynced,
} from "@/integrations/firebase/sync-engine";

function makeSnapDoc(id: string, data: Record<string, unknown>) {
  return {
    id,
    exists: () => true,
    data: () => data,
    get: (field: string) => {
      if (field.includes(".")) {
        return field.split(".").reduce<unknown>((acc, key) => {
          if (acc && typeof acc === "object" && key in (acc as Record<string, unknown>)) {
            return (acc as Record<string, unknown>)[key];
          }
          return undefined;
        }, data);
      }
      return data[field];
    },
  };
}

function makeMissingDoc(id: string) {
  return {
    id,
    exists: () => false,
    data: () => undefined,
    get: () => undefined,
  };
}

function makeQuerySnap(docs: ReturnType<typeof makeSnapDoc>[]) {
  return {
    docs,
    size: docs.length,
    empty: docs.length === 0,
  };
}

function fakeTs(iso: string) {
  const ms = Date.parse(iso);
  return {
    toMillis: () => ms,
    toDate: () => new Date(ms),
  };
}

async function seedInitializedMirror(uid: string, entityId: string, now = Date.now()) {
  await writeSyncState({
    scopeKey: makeScopeKey(uid, entityId),
    uid,
    entityId,
    schemaVersion: MIRROR_SCHEMA_VERSION,
    initialized: true,
    initializedAt: now,
    lastDeltaAt: now,
    metaRev: "rev_1",
    cursors: Object.fromEntries(MIRROR_COLLECTIONS.map((c) => [c, now])),
  });
}

describe("Local Mirror (IndexedDB) + Incremental Delta Sync + Offline Guard", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setOnlineOverrideForTests(true);
    await resetMirrorForTests();
  });

  afterEach(async () => {
    setOnlineOverrideForTests(null);
    await resetMirrorForTests();
  });

  describe("1. Isolamento estrito por usuário e entidade", () => {
    it("nunca mistura dados entre entidades do mesmo usuário nem entre usuários distintos", async () => {
      await replaceMirrorCollection("u1", "e1", "chart_of_accounts", [
        { id: "acc_u1_e1", code: "1.1.01", description: "Caixa U1 E1" },
      ]);
      await replaceMirrorCollection("u1", "e2", "chart_of_accounts", [
        { id: "acc_u1_e2", code: "1.1.01", description: "Caixa U1 E2" },
      ]);
      await replaceMirrorCollection("u2", "e1", "chart_of_accounts", [
        { id: "acc_u2_e1", code: "1.1.01", description: "Caixa U2 E1" },
      ]);

      expect(await readMirrorCollection<{ id: string }>("u1", "e1", "chart_of_accounts")).toEqual([
        { id: "acc_u1_e1", code: "1.1.01", description: "Caixa U1 E1" },
      ]);
      expect(await readMirrorCollection<{ id: string }>("u1", "e2", "chart_of_accounts")).toEqual([
        { id: "acc_u1_e2", code: "1.1.01", description: "Caixa U1 E2" },
      ]);
      expect(await readMirrorCollection<{ id: string }>("u2", "e1", "chart_of_accounts")).toEqual([
        { id: "acc_u2_e1", code: "1.1.01", description: "Caixa U2 E1" },
      ]);

      // Limpar uma entidade não afeta outra entidade nem outro usuário
      await clearEntityMirror("u1", "e1");
      expect(await readMirrorCollection("u1", "e1", "chart_of_accounts")).toEqual([]);
      expect(await readMirrorCollection("u1", "e2", "chart_of_accounts")).toHaveLength(1);
      expect(await readMirrorCollection("u2", "e1", "chart_of_accounts")).toHaveLength(1);
    });

    it("limpa espelho de outros usuários no login e do próprio usuário no signOut", async () => {
      const entity1: EntityRecord = {
        id: "e1",
        name: "Empresa A",
        functionalCurrency: "BRL",
        role: "owner",
      };
      const entity2: EntityRecord = {
        id: "e2",
        name: "Empresa B",
        functionalCurrency: "BRL",
        role: "owner",
      };

      await writeEntitiesMeta("u1", [entity1], "e1");
      await writeEntitiesMeta("u2", [entity2], "e2");
      await seedInitializedMirror("u1", "e1");
      await seedInitializedMirror("u2", "e2");
      await upsertMirrorRecords("u1", "e1", "contacts", [
        { id: "c1", legal_name: "Fornecedor U1" },
      ]);
      await upsertMirrorRecords("u2", "e2", "contacts", [
        { id: "c2", legal_name: "Fornecedor U2" },
      ]);

      // Login de u2 limpa u1 mas preserva u2
      await clearOtherUsersMirror("u2");
      expect(await readEntitiesMeta("u1")).toBeNull();
      expect(await isEntityMirrorReady("u1", "e1")).toBe(false);
      expect(await readMirrorCollection("u1", "e1", "contacts")).toEqual([]);

      expect((await readEntitiesMeta("u2"))?.activeId).toBe("e2");
      expect(await isEntityMirrorReady("u2", "e2")).toBe(true);
      expect(await readMirrorCollection("u2", "e2", "contacts")).toHaveLength(1);

      // Logout de u2 limpa completamente u2
      await clearUserMirror("u2");
      expect(await readEntitiesMeta("u2")).toBeNull();
      expect(await isEntityMirrorReady("u2", "e2")).toBe(false);
      expect(await readMirrorCollection("u2", "e2", "contacts")).toEqual([]);
    });
  });

  describe("2. Marcadores de exclusão (sync_del) e metadados (sync_meta)", () => {
    it("codifica e decodifica lotes grandes de IDs respeitando o limite de chaves do Firestore", () => {
      const ids = Array.from({ length: 180 }, (_, i) => `jln_item_${String(i).padStart(4, "0")}`);
      const payloads = encodeSyncDeletionPayloads([{ collection: "journal_entry_lines", ids }]);
      expect(payloads.length).toBeGreaterThanOrEqual(1);

      const decodedAll: string[] = [];
      for (const payload of payloads) {
        expect(Object.keys(payload.data).length).toBeLessThanOrEqual(80);
        const parsedBatches = decodeSyncDeletionPayload(payload.data);
        expect(parsedBatches).toHaveLength(1);
        expect(parsedBatches[0]?.collection).toBe("journal_entry_lines");
        decodedAll.push(...(parsedBatches[0]?.ids ?? []));
      }
      expect(decodedAll).toEqual(ids);
    });

    it("detecta exatamente quais coleções mudaram usando sync_meta e rev", () => {
      const built1 = buildNextSyncMetaControl(
        null,
        ["journal_entries", "journal_entry_lines"],
        100_000,
      );
      const parsed1 = parseSyncMetaControl(built1.control);
      expect(parsed1).not.toBeNull();
      expect(parsed1!.revisionCount).toBe(1);

      // Mesmo rev -> nenhuma coleção precisa de delta
      expect(
        selectCollectionsNeedingDelta(parsed1, {
          scopeKey: "u1::e1",
          uid: "u1",
          entityId: "e1",
          schemaVersion: MIRROR_SCHEMA_VERSION,
          initialized: true,
          initializedAt: 100_000,
          lastDeltaAt: 100_000,
          metaRev: parsed1!.rev,
          cursors: {
            journal_entries: 100_000,
            journal_entry_lines: 100_000,
          },
        }),
      ).toEqual([]);

      // Nova alteração apenas em financial_categories (após a janela de segurança de 60s)
      const built2 = buildNextSyncMetaControl(built1.control, ["financial_categories"], 300_000);
      const parsed2 = parseSyncMetaControl(built2.control);
      const needed = selectCollectionsNeedingDelta(parsed2, {
        scopeKey: "u1::e1",
        uid: "u1",
        entityId: "e1",
        schemaVersion: MIRROR_SCHEMA_VERSION,
        initialized: true,
        initializedAt: 100_000,
        lastDeltaAt: 100_000,
        metaRev: parsed1!.rev,
        cursors: Object.fromEntries(MIRROR_COLLECTIONS.map((c) => [c, 200_000])),
      });
      expect(needed).toEqual(["financial_categories"]);
    });

    it("aplica janela de segurança de 60s no cursor e filtra controles internos de sync/log", () => {
      expect(DELTA_CURSOR_SAFETY_WINDOW_MS).toBe(60_000);
      expect(computeDeltaCursorMs(120_000)).toBe(120_000 - DELTA_CURSOR_SAFETY_WINDOW_MS);
      expect(computeDeltaCursorMs(500)).toBe(0);
      expect(computeDeltaCursorMs(undefined)).toBe(0);

      expect(isInternalSyncControlKind(SYNC_META_KIND)).toBe(true);
      expect(isInternalSyncControlKind(SYNC_DEL_KIND)).toBe(true);
      expect(isInternalSyncControlKind("period")).toBe(false);

      const mkCtrl = (kind: string): Control => ({
        id: `c_${kind}`,
        kind,
        name: kind,
        date: "2026-01-01",
        amount: 0,
        data: {},
      });
      expect(isOperationalControl(mkCtrl("log"))).toBe(false);
      expect(isOperationalControl(mkCtrl(SYNC_META_KIND))).toBe(false);
      expect(isOperationalControl(mkCtrl(SYNC_DEL_KIND))).toBe(false);
      expect(isOperationalControl(mkCtrl("period"))).toBe(true);
      expect(isOperationalControl(mkCtrl("title"))).toBe(true);
      expect(isOperationalControl(mkCtrl("payment"))).toBe(true);
      expect(isOperationalControl(mkCtrl("paid"))).toBe(true);
    });
  });

  describe("3. Leituras 100% locais (incluindo offline) e bloqueio honesto de gravação offline", () => {
    it("retorna null antes da inicialização e serve todas as 12 coleções com 0 leituras Firestore quando pronto (mesmo offline)", async () => {
      // Antes de inicializar: retorna null para fallback seguro
      expect(await readAccountsFromMirror("u1", "e1")).toBeNull();

      await seedInitializedMirror("u1", "e1");

      const nowIso = "2026-01-01T00:00:00.000Z";
      const accounts: AccountRecord[] = [
        {
          id: "acc2",
          entity_id: "e1",
          code: "3.1.01",
          short_code: null,
          description: "Receita",
          account_type: "analytic",
          parent_id: null,
          level: 3,
          nature: 3,
          currency: "BRL",
          is_active: true,
          allow_classification: true,
          created_at: nowIso,
          updated_at: nowIso,
        },
        {
          id: "acc1",
          entity_id: "e1",
          code: "1.1.01",
          short_code: null,
          description: "Banco",
          account_type: "analytic",
          parent_id: null,
          level: 3,
          nature: 1,
          currency: "BRL",
          is_active: true,
          allow_classification: true,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const banks: BankAccountRecord[] = [
        {
          id: "b1",
          entity_id: "e1",
          name: "Conta Corrente",
          institution_name: "Banco Inter",
          bank_code: "077",
          branch: "0001",
          account_number: "12345-6",
          account_type: "checking",
          currency: "BRL",
          ledger_account_id: "acc1",
          opening_balance: 1000,
          opening_balance_date: "2026-01-01",
          is_active: true,
          color: null,
          icon: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const categories: CategoryRecord[] = [
        {
          id: "cat1",
          entity_id: "e1",
          name: "Vendas",
          ledger_account_id: "acc2",
          is_active: true,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const contacts: ContactRecord[] = [
        {
          id: "ct1",
          entity_id: "e1",
          legal_name: "Cliente Alfa",
          display_name: null,
          tax_id: null,
          person_type: "company",
          kind: "customer",
          default_category_id: "cat1",
          default_reference: null,
          notes: null,
          is_active: true,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const rules: ClassificationRuleRecord[] = [
        {
          id: "r1",
          entity_id: "e1",
          name: "PIX Recebido",
          priority: 10,
          is_active: true,
          match_type: "contains",
          pattern: "PIX",
          institution_name: null,
          bank_account_id: "b1",
          direction: "in",
          min_amount: null,
          max_amount: null,
          set_contact_id: "ct1",
          set_category_id: "cat1",
          set_reference: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const batches: ImportBatchRecord[] = [
        {
          id: "batch_ok",
          entity_id: "e1",
          bank_account_id: "b1",
          file_name: "jan.ofx",
          file_sha256: "h1",
          format: "ofx",
          parser_name: "ofx",
          detected_institution: "Banco Inter",
          period_start: "2026-01-01",
          period_end: "2026-01-31",
          opening_balance: 1000,
          closing_balance: 1800,
          computed_closing_balance: 1800,
          balance_diff: 0,
          currency: "BRL",
          total_rows: 2,
          imported_count: 2,
          duplicate_count: 0,
          ignored_count: 0,
          status: "confirmed",
          created_at: "2026-01-31T10:00:00Z",
          updated_at: "2026-01-31T10:00:00Z",
        },
        {
          id: "batch_draft",
          entity_id: "e1",
          bank_account_id: "b1",
          file_name: "rascunho.ofx",
          file_sha256: "h2",
          format: "ofx",
          parser_name: "ofx",
          detected_institution: null,
          period_start: null,
          period_end: null,
          opening_balance: null,
          closing_balance: null,
          computed_closing_balance: null,
          balance_diff: null,
          currency: "BRL",
          total_rows: 1,
          imported_count: 0,
          duplicate_count: 0,
          ignored_count: 0,
          status: "failed",
          created_at: "2026-02-01T10:00:00Z",
          updated_at: "2026-02-01T10:00:00Z",
        },
      ];
      const bankTxns: BankTransactionRecord[] = [
        {
          id: "bt1",
          entity_id: "e1",
          batch_id: "batch_ok",
          bank_account_id: "b1",
          sequence: 1,
          txn_date: "2026-01-10",
          original_description: "PIX Cliente",
          original_history: null,
          complement: null,
          amount: 500,
          direction: "in",
          currency: "BRL",
          bank_balance: 1500,
          external_id: "ext1",
          source_ref: null,
          dedupe_hash: "d1",
          processing_status: "imported",
          notes: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
        {
          id: "bt2",
          entity_id: "e1",
          batch_id: "batch_ok",
          bank_account_id: "b1",
          sequence: 2,
          txn_date: "2026-01-15",
          original_description: "PIX Cliente 2",
          original_history: null,
          complement: null,
          amount: 300,
          direction: "in",
          currency: "BRL",
          bank_balance: 1800,
          external_id: "ext2",
          source_ref: null,
          dedupe_hash: "d2",
          processing_status: "imported",
          notes: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
        {
          id: "bt_unconfirmed",
          entity_id: "e1",
          batch_id: "batch_draft",
          bank_account_id: "b1",
          sequence: 1,
          txn_date: "2026-01-20",
          original_description: "Ignorar lote nao confirmado",
          original_history: null,
          complement: null,
          amount: 100,
          direction: "in",
          currency: "BRL",
          bank_balance: null,
          external_id: null,
          source_ref: null,
          dedupe_hash: "d3",
          processing_status: "imported",
          notes: null,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const finTxns: FinancialTransactionRecord[] = [
        {
          id: "ft_bt1",
          entity_id: "e1",
          bank_transaction_id: "bt1",
          bank_account_id: "b1",
          txn_date: "2026-01-10",
          competence_date: "2026-01-10",
          description: "PIX Cliente",
          contact_id: "ct1",
          category_id: "cat1",
          reference: null,
          amount: 500,
          currency: "BRL",
          classification_status: "classified",
          accounting_status: "posted",
          reconciliation_status: "reconciled",
          is_transfer: false,
          transfer_pair_txn_id: null,
          journal_entry_id: "j1",
          has_splits: false,
          ignore_reason: null,
          notes: null,
          created_at: "2026-01-10T10:00:00Z",
          updated_at: "2026-01-10T10:00:00Z",
        },
      ];
      const splits: FinancialSplitRecord[] = [
        {
          id: "sp1",
          entity_id: "e1",
          financial_transaction_id: "ft_bt1",
          category_id: "cat1",
          contact_id: "ct1",
          reference: null,
          amount: 500,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ];
      const entries: JournalEntryRecord[] = [
        {
          id: "j1",
          entity_id: "e1",
          entry_date: "2026-01-10",
          description: "Recebimento PIX",
          origin: "financial",
          status: "posted",
          total_debit: 500,
          total_credit: 500,
          idempotency_key: "fin_ft_bt1",
          reversal_of: null,
          reversed_by: null,
          financial_transaction_id: "ft_bt1",
          created_at: "2026-01-10T10:00:00Z",
          updated_at: "2026-01-10T10:00:00Z",
        },
      ];
      const lines: JournalEntryLineRecord[] = [
        {
          id: "l1",
          entity_id: "e1",
          entry_id: "j1",
          line_no: 1,
          account_id: "acc1",
          debit: 500,
          credit: 0,
          memo: null,
          contact_id: null,
          currency: "BRL",
          created_at: "2026-01-10T10:00:00Z",
          updated_at: "2026-01-10T10:00:00Z",
        },
        {
          id: "l2",
          entity_id: "e1",
          entry_id: "j1",
          line_no: 2,
          account_id: "acc2",
          debit: 0,
          credit: 500,
          memo: null,
          contact_id: null,
          currency: "BRL",
          created_at: "2026-01-10T10:00:00Z",
          updated_at: "2026-01-10T10:00:00Z",
        },
      ];
      const ctrls: Control[] = [
        { id: "period", kind: "period", name: "Período", date: "2025-12-31", amount: 0, data: {} },
        { id: "log_1", kind: "log", name: "Auditoria", date: "2026-01-10", amount: 0, data: {} },
        { id: SYNC_META_ID, kind: SYNC_META_KIND, name: "Sync", date: "", amount: 1, data: {} },
        {
          id: AGG_META_ID,
          kind: "agg_meta",
          name: "Agg Meta",
          date: "2026-01-31",
          amount: 1,
          data: { version: AGG_VERSION },
        },
        {
          id: "agg_2026-01",
          kind: AGG_MONTH_KIND,
          name: "2026-01",
          date: "2026-01-31",
          amount: 1,
          data: { month: "2026-01", d: JSON.stringify({ acc1: [50000, 0], acc2: [0, 50000] }) },
        },
      ];

      await Promise.all([
        replaceMirrorCollection("u1", "e1", "chart_of_accounts", accounts),
        replaceMirrorCollection("u1", "e1", "bank_accounts", banks),
        replaceMirrorCollection("u1", "e1", "financial_categories", categories),
        replaceMirrorCollection("u1", "e1", "contacts", contacts),
        replaceMirrorCollection("u1", "e1", "classification_rules", rules),
        replaceMirrorCollection("u1", "e1", "import_batches", batches),
        replaceMirrorCollection("u1", "e1", "bank_transactions", bankTxns),
        replaceMirrorCollection("u1", "e1", "financial_transactions", finTxns),
        replaceMirrorCollection("u1", "e1", "financial_splits", splits),
        replaceMirrorCollection("u1", "e1", "journal_entries", entries),
        replaceMirrorCollection("u1", "e1", "journal_entry_lines", lines),
        replaceMirrorCollection("u1", "e1", "controls", ctrls),
      ]);

      // Simular modo OFFLINE
      setOnlineOverrideForTests(false);
      expect(isBrowserOnline()).toBe(false);

      // Todas as consultas devem funcionar offline a partir do espelho local com 0 leituras Firestore
      const accRes = await readAccountsFromMirror("u1", "e1");
      expect(accRes?.map((a) => a.code)).toEqual(["1.1.01", "3.1.01"]);
      expect(await readBankAccountsFromMirror("u1", "e1")).toHaveLength(1);
      expect(await readCategoriesFromMirror("u1", "e1")).toHaveLength(1);
      expect(await readContactsFromMirror("u1", "e1")).toHaveLength(1);
      expect(await readClassificationRulesFromMirror("u1", "e1")).toHaveLength(1);
      expect(await readImportBatchesFromMirror("u1", "e1")).toHaveLength(2);

      // Extrato filtra somente lotes confirmados automaticamente
      const btRes = await readBankTransactionsFromMirror("u1", "e1");
      expect(btRes?.map((t) => t.id)).toEqual(["bt2", "bt1"]);

      // Paginação por cursor no espelho local
      const page1 = await readBankTransactionsPageFromMirror("u1", "e1", { pageSize: 1 });
      expect(page1?.items.map((t) => t.id)).toEqual(["bt2"]);
      expect(page1?.hasMore).toBe(true);
      const page2 = await readBankTransactionsPageFromMirror("u1", "e1", {
        pageSize: 1,
        cursor: page1?.nextCursor,
      });
      expect(page2?.items.map((t) => t.id)).toEqual(["bt1"]);
      expect(page2?.hasMore).toBe(false);

      expect(
        await readFinancialTransactionsFromMirror("u1", "e1", { bankAccountId: "b1" }),
      ).toHaveLength(1);
      expect(await readFinancialSplitsFromMirror("u1", "e1", ["ft_bt1"])).toHaveLength(1);
      expect(await readJournalEntriesFromMirror("u1", "e1", { status: "posted" })).toHaveLength(1);
      expect(await readJournalEntriesPageFromMirror("u1", "e1", { pageSize: 10 })).toMatchObject({
        totalCount: 1,
        hasMore: false,
      });
      expect(await readJournalEntriesByAccountFromMirror("u1", "e1", "acc1")).toHaveLength(1);
      expect(await readJournalEntryLinesFromMirror("u1", "e1", { entryIds: ["j1"] })).toHaveLength(
        2,
      );

      // Controles excluem log e sync_meta
      const ctrlRes = await readControlsFromMirror("u1", "e1");
      expect(ctrlRes?.some((c) => c.kind === "log" || c.kind === SYNC_META_KIND)).toBe(false);
      expect(ctrlRes?.some((c) => c.id === "period")).toBe(true);

      // Resumos mensais carregados direto do espelho
      const aggRes = await readMonthlyAggregatesFromMirror("u1", "e1");
      expect(aggRes?.initialized).toBe(true);
      expect(aggRes?.byMonth.has("2026-01")).toBe(true);

      expect(mockFirestore.getDoc).not.toHaveBeenCalled();
      expect(mockFirestore.getDocs).not.toHaveBeenCalled();
    });

    it("bloqueia gravações offline lançando OfflineWriteBlockedError sem tocar no Firestore", () => {
      setOnlineOverrideForTests(false);
      expect(() => assertOnlineForWrite("salvar lançamento")).toThrowError(
        OfflineWriteBlockedError,
      );
      expect(() => assertOnlineForWrite("salvar lançamento")).toThrow(/Sem conexão com a internet/);
      expect(isOfflineNetworkError({ code: "unavailable" })).toBe(true);
      expect(isOfflineNetworkError(new Error("Failed to fetch"))).toBe(true);
    });
  });

  describe("4. Motor de sincronização (bootstrap, delta no-op, delta incremental e exclusões)", () => {
    it("faz bootstrap completo na 1ª abertura, faz delta-noop com 1 única leitura (sync_meta) na 2ª, e aplica delta + exclusões na 3ª", async () => {
      const t1 = "2026-01-10T12:00:00.000Z";
      const t2 = "2026-01-10T12:05:00.000Z";
      const t2Ms = Date.parse(t2);

      // ---- 1. Bootstrap inicial ----
      mockFirestore.getDoc.mockResolvedValueOnce(
        makeSnapDoc(SYNC_META_ID, {
          kind: SYNC_META_KIND,
          name: "Sincronização",
          date: "2026-01-10",
          amount: 1,
          data: { rev: "rev_1", v: "1" },
          updatedAt: fakeTs(t1),
        }),
      );
      mockFirestore.getDocs.mockImplementation(async (q: { path: string }) => {
        if (q.path.endsWith("/chart_of_accounts")) {
          return makeQuerySnap([
            makeSnapDoc("acc1", {
              entityId: "e1",
              ownerId: "u1",
              code: "1.1.01",
              description: "Caixa",
              accountType: "analytic",
              nature: "asset",
              currency: "BRL",
              isActive: true,
              updatedAt: fakeTs(t1),
            }),
            makeSnapDoc("acc_old", {
              entityId: "e1",
              ownerId: "u1",
              code: "1.1.02",
              description: "Conta a Excluir",
              accountType: "analytic",
              nature: "asset",
              currency: "BRL",
              isActive: true,
              updatedAt: fakeTs(t1),
            }),
          ]);
        }
        if (q.path.endsWith("/controls")) {
          return makeQuerySnap([
            makeSnapDoc("period", {
              kind: "period",
              name: "Período",
              date: "2025-12-31",
              amount: 0,
              data: {},
              updatedAt: fakeTs(t1),
            }),
          ]);
        }
        return makeQuerySnap([]);
      });

      const boot = await ensureEntityMirrorSynced("u1", "e1", { mode: "auto" });
      expect(boot.mode).toBe("bootstrap");
      expect(await isEntityMirrorReady("u1", "e1")).toBe(true);
      expect((await readAccountsFromMirror("u1", "e1"))?.map((a) => a.id)).toEqual([
        "acc1",
        "acc_old",
      ]);

      // ---- 2. Reabertura sem mudanças (delta-noop = 1 única leitura no Firestore!) ----
      vi.clearAllMocks();
      mockFirestore.getDoc.mockResolvedValueOnce(
        makeSnapDoc(SYNC_META_ID, {
          kind: SYNC_META_KIND,
          name: "Sincronização",
          date: "2026-01-10",
          amount: 1,
          data: { rev: "rev_1", v: "1" },
          updatedAt: fakeTs(t1),
        }),
      );

      const noop = await ensureEntityMirrorSynced("u1", "e1", { mode: "auto" });
      expect(noop.mode).toBe("delta-noop");
      expect(noop.firestoreReadsEstimate).toBe(1);
      expect(mockFirestore.getDoc).toHaveBeenCalledTimes(1);
      expect(mockFirestore.getDocs).not.toHaveBeenCalled();

      // ---- 3. Outro dispositivo alterou 1 conta e excluiu `acc_old` via marcador `sync_del` ----
      vi.clearAllMocks();
      const delPayload = encodeSyncDeletionPayloads([
        { collection: "chart_of_accounts", ids: ["acc_old"] },
      ])[0]!.data;
      mockFirestore.getDoc.mockResolvedValueOnce(
        makeSnapDoc(SYNC_META_ID, {
          kind: SYNC_META_KIND,
          name: "Sincronização",
          date: "2026-01-10",
          amount: 2,
          data: {
            rev: "rev_2",
            v: "1",
            t_chart_of_accounts: String(t2Ms),
            t_controls: String(t2Ms),
          },
          updatedAt: fakeTs(t2),
        }),
      );
      mockFirestore.getDocs.mockImplementation(async (q: { path: string }) => {
        if (q.path.endsWith("/chart_of_accounts")) {
          return makeQuerySnap([
            makeSnapDoc("acc1", {
              entityId: "e1",
              ownerId: "u1",
              code: "1.1.01",
              description: "Caixa Geral Atualizado",
              accountType: "analytic",
              nature: "asset",
              currency: "BRL",
              isActive: true,
              updatedAt: fakeTs(t2),
            }),
          ]);
        }
        if (q.path.endsWith("/controls")) {
          return makeQuerySnap([
            makeSnapDoc("sdel_1", {
              kind: SYNC_DEL_KIND,
              name: "sync_del",
              date: "2026-01-10",
              amount: 1,
              data: delPayload,
              updatedAt: fakeTs(t2),
            }),
          ]);
        }
        return makeQuerySnap([]);
      });

      const delta = await ensureEntityMirrorSynced("u1", "e1", { mode: "auto" });
      expect(delta.mode).toBe("delta");
      expect(delta.upsertedCount).toBe(1);
      expect(delta.deletedCount).toBe(1);
      // Em abertura automática (mode: "auto"), somente chart_of_accounts e controls foram consultadas (2 getDocs, não 12!)
      expect(mockFirestore.getDocs).toHaveBeenCalledTimes(2);

      const accountsAfter = await readAccountsFromMirror("u1", "e1");
      expect(accountsAfter).toHaveLength(1);
      expect(accountsAfter?.[0]?.id).toBe("acc1");
      expect(accountsAfter?.[0]?.description).toBe("Caixa Geral Atualizado");
    });

    it("mantém initialized=false se ocorrer erro durante o bootstrap (evita cópia parcial corrompida)", async () => {
      mockFirestore.getDoc.mockResolvedValueOnce(makeMissingDoc(SYNC_META_ID));
      mockFirestore.getDocs.mockRejectedValueOnce(new Error("Falha simulada de rede"));

      await expect(ensureEntityMirrorSynced("u1", "e_broken", { mode: "auto" })).rejects.toThrow(
        "Falha simulada de rede",
      );
      expect(await isEntityMirrorReady("u1", "e_broken")).toBe(false);
    });

    it("mantém consistência local imediata via applyLocalMirrorMutation e ignora quando espelho não está inicializado", async () => {
      // Sem espelho inicializado: no-op silencioso (preserva testes legados isolados)
      await applyLocalMirrorMutation({
        uid: "u1",
        entityId: "e_uninit",
        upserts: [{ collection: "contacts", records: [{ id: "c1" }] }],
      });
      expect(mockFirestore.runTransaction).not.toHaveBeenCalled();

      // Com espelho inicializado: atualiza espelho local (upsert, patch e delete)
      await seedInitializedMirror("u1", "e1");
      await replaceMirrorCollection("u1", "e1", "contacts", [
        { id: "c1", legal_name: "Antigo" },
        { id: "c2", legal_name: "Remover" },
      ]);
      const txSet = vi.fn();
      mockFirestore.runTransaction.mockImplementation(
        async (_db: unknown, fn: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            get: async () => makeMissingDoc(SYNC_META_ID),
            set: txSet,
          };
          return fn(tx);
        },
      );

      await applyLocalMirrorMutation({
        uid: "u1",
        entityId: "e1",
        upserts: [{ collection: "contacts", records: [{ id: "c3", legal_name: "Novo" }] }],
        patches: [{ collection: "contacts", ids: ["c1"], patch: { legal_name: "Editado" } }],
        deletes: [{ collection: "contacts", ids: ["c2"] }],
      });

      const after = await readMirrorCollection<{ id: string; legal_name: string }>(
        "u1",
        "e1",
        "contacts",
      );
      expect(after.map((r) => [r.id, r.legal_name]).sort()).toEqual([
        ["c1", "Editado"],
        ["c3", "Novo"],
      ]);
      // Grava sync_meta + marcador sync_del atomicamente via runTransaction
      expect(txSet).toHaveBeenCalledTimes(2);
      const writtenPayloads = txSet.mock.calls.map(
        (c) => c[1] as { kind?: string; data?: Record<string, string> },
      );
      expect(writtenPayloads.some((p) => p.kind === SYNC_META_KIND)).toBe(true);
      const delWrite = writtenPayloads.find((p) => p.kind === SYNC_DEL_KIND);
      expect(delWrite).toBeDefined();
      expect(decodeSyncDeletionPayload(delWrite?.data)).toEqual([
        { collection: "contacts", ids: ["c2"] },
      ]);

      // Também valida helpers diretos de patch e delete no espelho
      await patchMirrorRecordsById<{ id: string; legal_name: string }>("u1", "e1", "contacts", [
        { id: "c1", patch: { legal_name: "Editado 2" } },
      ]);
      await deleteMirrorRecords("u1", "e1", "contacts", ["c3"]);
      expect(await readMirrorCollection("u1", "e1", "contacts")).toEqual([
        { id: "c1", legal_name: "Editado 2" },
      ]);
      const syncState = await readSyncState("u1", "e1");
      expect(syncState?.metaRev).toBeTruthy();
    });
  });

  describe("5. Auditoria de leituras, índices e integridade das regras de segurança", () => {
    it("escopa PAGE_CONTROL_KINDS em todas as telas operacionais sem vazar log, sync_meta ou sync_del", () => {
      const requiredPages = [
        "dashboard",
        "pendencias",
        "fluxo",
        "pagar",
        "receber",
        "cartoes",
        "balancete",
        "balanco",
        "razao",
        "dre",
        "dfc",
        "evolucao",
        "patrimonial",
        "resultado",
        "conciliacao",
        "periodos",
        "configuracoes",
        "centros",
        "orcamento",
      ];
      for (const page of requiredPages) {
        const kinds = PAGE_CONTROL_KINDS[page];
        expect(kinds, `PAGE_CONTROL_KINDS deve cobrir a tela ${page}`).toBeDefined();
        expect(kinds).not.toContain("log");
        expect(kinds).not.toContain(SYNC_META_KIND);
        expect(kinds).not.toContain(SYNC_DEL_KIND);
      }

      // OPERATIONAL_CONTROL_KINDS também exclui log/sync internos e cobre os controles de títulos e importação
      expect(OPERATIONAL_CONTROL_KINDS).not.toContain("log");
      expect(OPERATIONAL_CONTROL_KINDS).toContain("payment");
      expect(OPERATIONAL_CONTROL_KINDS).toContain("paid");
      expect(OPERATIONAL_CONTROL_KINDS).toContain("journal_import");
      expect(OPERATIONAL_CONTROL_KINDS).toContain("statement_mapping");
    });

    it("mantém os 12 índices (ownerId ASC, updatedAt ASC) em firestore.indexes.json e limit(1) em deleteChartAccount", () => {
      const root = process.cwd();
      const indexesJson = JSON.parse(
        fs.readFileSync(path.join(root, "firestore.indexes.json"), "utf8"),
      ) as {
        indexes: Array<{
          collectionGroup: string;
          fields: Array<{ fieldPath: string; order: string }>;
        }>;
      };

      for (const col of MIRROR_COLLECTIONS) {
        const hasIndex = indexesJson.indexes.some(
          (idx) =>
            idx.collectionGroup === col &&
            idx.fields.length === 2 &&
            idx.fields[0]?.fieldPath === "ownerId" &&
            idx.fields[0]?.order === "ASCENDING" &&
            idx.fields[1]?.fieldPath === "updatedAt" &&
            idx.fields[1]?.order === "ASCENDING",
        );
        expect(hasIndex, `Falta índice (ownerId ASC, updatedAt ASC) para ${col}`).toBe(true);
      }

      const dbSource = fs.readFileSync(path.join(root, "src/integrations/firebase/db.ts"), "utf8");
      const deleteChartIdx = dbSource.indexOf("export async function deleteChartAccount");
      expect(deleteChartIdx).toBeGreaterThan(-1);
      const deleteChartBody = dbSource.slice(deleteChartIdx, deleteChartIdx + 1800);
      expect(deleteChartBody).toContain("limit(1)");
    });
  });
});
