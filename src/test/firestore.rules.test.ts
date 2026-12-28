import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const rules = readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8");
const blueprint = JSON.parse(
  readFileSync(resolve(process.cwd(), "firebase-blueprint.json"), "utf8"),
) as {
  entities: Record<string, { properties: Record<string, unknown> }>;
  firestore: Record<string, unknown>;
};

describe("Firestore security rules (Dirty Dozen invariants)", () => {
  it("enforces default-deny global safety net and rules_version 2", () => {
    expect(rules).toContain("rules_version = '2';");
    expect(rules).toMatch(/match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
  });

  it("secures every collection declared in firebase-blueprint.json", () => {
    const expectedMatches = [
      "match /user_settings/{userId}",
      "match /entities/{entityId}",
      "match /controls/{controlId}",
      "match /chart_of_accounts/{accountId}",
      "match /bank_accounts/{bankAccountId}",
      "match /contacts/{contactId}",
      "match /financial_categories/{categoryId}",
      "match /import_batches/{batchId}",
      "match /bank_transactions/{transactionId}",
      "match /classification_rules/{ruleId}",
      "match /financial_transactions/{txnId}",
      "match /financial_splits/{splitId}",
      "match /journal_entries/{entryId}",
      "match /journal_entry_lines/{lineId}",
    ];
    expect(Object.keys(blueprint.firestore).length).toBe(expectedMatches.length);
    for (const block of expectedMatches) {
      expect(rules).toContain(block);
    }
  });

  it("requires verified email on writes, strict keys, path ID checks, and server timestamps", () => {
    expect(rules).toContain("request.auth.token.email_verified == true");
    expect(rules).toContain("isValidId(");
    expect(rules).toContain("data.keys().hasAll(");
    expect(rules).toContain("data.keys().hasOnly(");
    expect(rules).toContain("incoming().createdAt == request.time");
    expect(rules).toContain("incoming().updatedAt == request.time");
    expect(rules).toContain("incoming().createdAt == existing().createdAt");
    expect(rules).toContain("incoming().ownerId == existing().ownerId");
    expect(rules).toContain("affectedKeys().hasOnly(");
  });

  it("enforces Master Gate, accounting balance/XOR/analytic-only locks, terminal states, and safe lists", () => {
    expect(rules).toContain("function ownsEntity(entityId)");
    expect(rules).toContain("allow list: if false;");
    expect(rules).not.toMatch(/allow list:\s*if isSignedIn\(\)\s*;/);
    expect(rules).toContain("ledgerAccountExists(entityId, incoming().ledgerAccountId)");
    expect(rules).toContain("bankAccountExists(entityId, incoming().bankAccountId)");
    expect(rules).toContain("importBatchExists(entityId, incoming().batchId)");
    expect(rules).toContain("isAnalyticActiveAccount(entityId, incoming().accountId)");
    expect(rules).toContain("isJournalEntryDraft(entityId, incoming().entryId)");
    expect(rules).toContain("data.totalDebit > 0 && data.totalDebit == data.totalCredit");
    expect(rules).toContain(
      "(data.debit > 0 && data.credit == 0) || (data.credit > 0 && data.debit == 0)",
    );
    expect(rules).toContain("existing().status != 'reversed'");
    expect(rules).toContain("existing().status != 'cancelled'");
    expect(rules).toContain("existing().kind == 'title'");
    expect(rules).toContain(
      "(!('paid' in existing().data) || existing().data.paid == '' || existing().data.paid == '0')",
    );
    expect(rules).toContain(
      "data.classificationStatus != 'ignored' || ('ignoreReason' in data && data.ignoreReason is string && data.ignoreReason.size() >= 1)",
    );
    expect(rules).toContain("existing().reconciliationStatus != 'reconciled'");
    expect(rules).toContain(
      "(!('bankTransactionId' in existing()) || existing().bankTransactionId == null)",
    );
    expect(rules).toContain("'ignoreReason',");
    expect(rules).toContain(
      '(!exists(/databases/$(database)/documents/entities/$(entityId)/controls/$("paid_" + txnId))',
    );
    expect(rules).toContain(
      "'cancelled' in get(/databases/$(database)/documents/entities/$(entityId)/controls/$(\"paid_\" + txnId)).data.data",
    );
    expect(rules).toContain(
      "get(/databases/$(database)/documents/entities/$(entityId)/controls/$(\"paid_\" + txnId)).data.data.cancelled == '1'",
    );
    // Direct-settlement delete branch (non-bank-statement posted movement with paid_* cancelled in same tx)
    expect(rules).toContain("existing().accountingStatus == 'posted'");
    expect(rules).toContain(
      "getAfter(/databases/$(database)/documents/entities/$(entityId)/controls/$(\"paid_\" + txnId)).data.data.cancelled == '1'",
    );
  });

  it("enforces owner, entity, and open-period gates for permanent deletion of journal_entries and journal_entry_lines", () => {
    expect(rules).toContain("function isJournalEntryDeletable(entityId, entryId)");
    expect(rules).toContain("entry.data.status in ['draft', 'posted', 'reversed']");
    expect(rules).toContain("periodOpen(entityId, entry.data.entryDate)");
    expect(rules).toContain("existing().status in ['draft', 'posted', 'reversed']");
    expect(rules).toContain("isJournalEntryDeletable(entityId, existing().entryId)");
  });

  it("supports every read/write of bulk batch deletion and journal deletion safely (no null-resource get failures, strict owner/entity/open-period gates)", () => {
    const batchDeleteSrc = readFileSync(
      resolve(process.cwd(), "src/integrations/firebase/batch-delete.ts"),
      "utf8",
    );
    const journalDeleteSrc = readFileSync(
      resolve(process.cwd(), "src/integrations/firebase/journal-delete.ts"),
      "utf8",
    );

    // 1. Safe allow get on non-existent docs inside entity owned by caller
    expect(rules).toContain(
      "allow get: if isSignedIn() && isValidId(entityId) && isValidId(entryId) && (resource == null || existing().ownerId == request.auth.uid) && ownsEntity(entityId);",
    );
    expect(rules).toContain(
      "allow get: if isSignedIn() && isValidId(entityId) && isValidId(txnId) && (resource == null || existing().ownerId == request.auth.uid) && ownsEntity(entityId);",
    );
    expect(rules).toContain(
      "allow get: if isSignedIn() && isValidId(entityId) && isValidId(controlId) && ownsEntity(entityId);",
    );
    expect(rules).toContain(
      "allow get: if isSignedIn() && isValidId(entityId) && isValidId(batchId) && ownsEntity(entityId);",
    );

    // 2. import_batches allows transitioning to 'deleting' and owner deletion
    expect(rules).toContain("incoming().status in ['deleting','cancelled']");
    expect(rules).toContain(
      "incoming().diff(existing()).affectedKeys().hasOnly(['status','importedCount','updatedAt'])",
    );

    // 3. financial_transactions reset update keys match exactly what batch-delete.ts and journal-delete.ts write
    for (const key of [
      "'classificationStatus'",
      "'accountingStatus'",
      "'isTransfer'",
      "'transferPairTxnId'",
      "'journalEntryId'",
      "'updatedAt'",
    ]) {
      expect(rules).toContain(key);
    }

    // 4. bank_transactions allow delete enforces !exists(ft_<id>) + open period
    expect(rules).toContain(
      '!exists(/databases/$(database)/documents/entities/$(entityId)/financial_transactions/$("ft_" + transactionId))',
    );

    // 5. Chunk caps stay safely under Firestore's 20-read rule limit and never create reversals
    expect(batchDeleteSrc).toContain("const FINANCIAL_DELETE_CHUNK = 6;");
    expect(batchDeleteSrc).toContain("const BANK_DELETE_CHUNK = 10;");
    expect(batchDeleteSrc).not.toContain('origin: "reversal"');
    expect(journalDeleteSrc).toContain("const SIMPLE_BATCH_MAX_ENTRIES = 5;");
    expect(journalDeleteSrc).toContain("const SIMPLE_BATCH_MAX_LINES = 150;");
    expect(journalDeleteSrc).toContain("const PRE_DELETE_LINES_CHUNK = 200;");
    expect(journalDeleteSrc).not.toContain('origin: "reversal"');

    // 6. Spreadsheet journal import & auto-reconciliation chunk limits stay well below Firestore rule read/write caps
    const journalSpreadsheetSrc = readFileSync(
      resolve(process.cwd(), "src/integrations/firebase/journal-spreadsheet-import.ts"),
      "utf8",
    );
    const autoReconcileSrc = readFileSync(
      resolve(process.cwd(), "src/integrations/firebase/auto-reconciliation.ts"),
      "utf8",
    );
    expect(journalSpreadsheetSrc).toContain("export const JOURNAL_IMPORT_CHUNK = 3;");
    expect(journalSpreadsheetSrc).not.toContain('origin: "reversal"');
    expect(autoReconcileSrc).toContain("export const AUTO_RECONCILE_CHUNK = 100;");

    const ruleBatchApplySrc = readFileSync(
      resolve(process.cwd(), "src/integrations/firebase/rule-batch-apply.ts"),
      "utf8",
    );
    expect(ruleBatchApplySrc).toContain("export const RULE_BATCH_MAX_WRITES = 450;");
    expect(ruleBatchApplySrc).toContain("export const RULE_BATCH_MAX_RULE_READS = 18;");
    expect(ruleBatchApplySrc).not.toContain('origin: "reversal"');
  });

  it("enforces least-privilege counterpart-only update rules on posted open non-transfer entries", () => {
    expect(rules).toContain("function isJournalEntryPostedOpenNonTransfer(entityId, entryId)");
    expect(rules).toContain("entry.data.status == 'posted'");
    expect(rules).toContain("entry.data.origin != 'transfer'");
    expect(rules).toContain(
      "incoming().diff(existing()).affectedKeys().hasOnly(['accountId', 'updatedAt'])",
    );
    expect(rules).toContain("isJournalEntryPostedOpenNonTransfer(entityId, existing().entryId)");
    expect(rules).toContain("existing().isTransfer != true");
    expect(rules).toContain("existing().hasSplits != true");
    expect(rules).toContain("categoryExists(entityId, incoming().categoryId)");
    expect(rules).toContain(
      "incoming().diff(existing()).affectedKeys().hasOnly(['categoryId', 'updatedAt'])",
    );
  });

  it("enforces least-privilege full posted-entry edit rules (5B) with open-period, balance, and non-transfer/non-reversal gates", () => {
    expect(rules).toContain("function isJournalEntryPostedOpenEditable(entityId, entryId)");
    expect(rules).toContain("entry.data.origin != 'reversal'");
    expect(rules).toContain("periodOpen(entityId, afterEntry.data.entryDate)");
    expect(rules).toContain("afterEntry.data.totalDebit > 0");
    expect(rules).toContain("afterEntry.data.totalDebit == afterEntry.data.totalCredit");
    expect(rules).toContain(
      "incoming().diff(existing()).affectedKeys().hasOnly([\n                'entryDate',\n                'description',\n                'totalDebit',\n                'totalCredit',\n                'updatedAt'\n              ])",
    );
    expect(rules).toContain("isJournalEntryPostedOpenEditable(entityId, incoming().entryId)");
    expect(rules).toContain("isJournalEntryPostedOpenEditable(entityId, existing().entryId)");

    const journalEditSrc = readFileSync(
      resolve(process.cwd(), "src/integrations/firebase/journal-edit.ts"),
      "utf8",
    );
    expect(journalEditSrc).toContain("export const BATCH_EDIT_CHUNK = 3;");
    expect(journalEditSrc).not.toContain('origin: "reversal"');
  });

  it("contains zero reversal actions or reversal wording in UI pages (permanent deletion only)", () => {
    for (const rel of [
      "src/components/journal-entries-page.tsx",
      "src/components/journal-view-dialog.tsx",
      "src/components/journal-batch-edit-dialog.tsx",
      "src/components/edit-counterpart-dialog.tsx",
      "src/lib/journal-counterpart.ts",
      "src/lib/journal-batch-edit.ts",
      "src/integrations/firebase/journal-counterpart.ts",
      "src/integrations/firebase/journal-edit.ts",
      "src/components/imports-page.tsx",
      "src/components/journal-import-tab.tsx",
      "src/components/workbench/planning.tsx",
    ]) {
      const content = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(content).not.toMatch(/estorn/i);
    }
  });
});
