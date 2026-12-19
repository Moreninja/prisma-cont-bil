# Security Specification — Controle Financeiro (Firestore)

## 1. Data Invariants

1. **Authentication & Verification**: No unauthenticated read or write is allowed anywhere. All write operations require `request.auth != null && request.auth.token.email_verified == true`.
2. **User Settings Isolation**: `/user_settings/{userId}` can only be read or written by the matching user (`request.auth.uid == userId`). No list queries are permitted on `user_settings`.
3. **Entity Ownership (Master Source of Truth)**: Every document in `/entities/{entityId}` stores an immutable `ownerId == request.auth.uid`. List queries on `/entities` must enforce `resource.data.ownerId == request.auth.uid`.
4. **Master Gate on Subcollections**: Every subcollection under `/entities/{entityId}` (`chart_of_accounts`, `bank_accounts`, `contacts`, `financial_categories`, `import_batches`, `bank_transactions`, `classification_rules`, `financial_transactions`, `financial_splits`, `journal_entries`, `journal_entry_lines`) verifies via `get(/databases/$(database)/documents/entities/$(entityId))` that the parent entity exists and `data.ownerId == request.auth.uid`, and verifies `resource.data.ownerId == request.auth.uid` on `list`.
5. **Accounting & Referential Integrity**:
   - `bank_accounts` and `financial_categories` require an existing `ledgerAccountId` in `chart_of_accounts`.
   - `import_batches` require an existing `bankAccountId` in `bank_accounts`.
   - `bank_transactions` require an existing `bankAccountId` and `batchId`.
   - `financial_transactions` require an existing `bankAccountId`; if `classificationStatus == 'ignored'`, `ignoreReason` must be non-empty.
   - `financial_splits` require an existing `financialTransactionId` and `categoryId`, and positive `amount`.
   - `journal_entries` enforce double-entry balance (`totalDebit == totalCredit && totalDebit > 0`) on posting (`status == 'posted'`), and lock terminal state `reversed` against all further mutations. Posted entries can only transition `posted -> reversed`.
   - `journal_entry_lines` enforce XOR debit/credit (`(debit > 0 && credit == 0) || (credit > 0 && debit == 0)`), require an existing **analytic & active** ledger account (`isAnalyticActiveAccount`), and only allow `create`/`update`/`delete` while the parent `journal_entries/{entryId}` is still in `draft` status!
6. **Strict Schema, Immutability & Temporal Integrity**: Every create checks `keys().hasAll(...)` and `keys().hasOnly(...)`; every update validates via `isValid<Entity>()` AND restricts mutable keys via `affectedKeys().hasOnly(...)`. `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
7. **Path Variable & Size Hardening**: All single-document operations enforce `isValidId(...)` (`^[a-zA-Z0-9_\-]+$`, max 128 chars) and explicit `.size()` bounds on every string field.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)

1. **Identity Spoofing on Create**: `POST /entities/e1` with `ownerId: "victim-uid"` by `"attacker-uid"`.
2. **Shadow Field Injection**: `POST /entities/e1/journal_entries/je1` including ghost field `isAdmin: true`.
3. **Unverified Email Write**: `POST /entities/e1/classification_rules/r1` where `request.auth.token.email_verified == false`.
4. **Cross-User Settings Read**: `GET /user_settings/victim-uid` by `"attacker-uid"`.
5. **Orphaned Journal Line**: `POST /entities/e1/journal_entry_lines/l1` pointing to a nonexistent `entryId` or nonexistent `accountId`.
6. **Posting to Synthetic Account**: `POST /entities/e1/journal_entry_lines/l1` targeting a synthetic (`accountType == 'synthetic'`) or inactive chart account.
7. **Unbalanced Journal Entry Post**: `UPDATE /entities/e1/journal_entries/je1` setting `status: 'posted'` when `totalDebit != totalCredit`.
8. **Mutating Posted/Reversed Entry**: `UPDATE /entities/e1/journal_entries/je1` altering `description` or `entryDate` on a `posted` entry, or any update on a `reversed` entry.
9. **Both Debit & Credit Filled**: `POST /entities/e1/journal_entry_lines/l1` with `debit: 100, credit: 100`.
10. **Ignoring Transaction Without Reason**: `UPDATE /entities/e1/financial_transactions/ft1` setting `classificationStatus: 'ignored'` with empty `ignoreReason`.
11. **ID / Value Poisoning**: `POST /entities/../../evil$id/financial_transactions/ft1` or oversized `description` (>300 chars).
12. **Cross-Tenant List Scraping**: `LIST /entities/e1/journal_entries` without scoping to `ownerId == request.auth.uid`.
