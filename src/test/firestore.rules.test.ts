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
  });
});
