# Merging duplicate accounts

Some customers ended up with two or more accounts after signing up separately from different teams
or billing regions. We want one surviving account per duplicate group while keeping a full record
of what happened before the merge.

## 1. Statuses and cleaning

An account has one of four statuses: `active`, `suspended`, `closed`, or `merged`.

- **Live accounts** are `active` and `suspended`.
- `closed` accounts are finished and no longer billed.
- `merged` accounts were folded into another account and point to it via `merged_into`.

Clean text fields in these exact steps (using ASCII spaces and ASCII letters only):

- `billing_domain`: remove leading and trailing spaces, remove any trailing `.` characters, then
  turn `A-Z` into `a-z`. If empty after that, treat it as `NULL`.
- `tax_id`: remove all spaces and `-` characters, then turn `a-z` into `A-Z`. If empty after that,
  treat it as `NULL`.
- `billing_email` and `members.email`: remove leading and trailing spaces, then turn `A-Z` into
  `a-z`. For `billing_email`, if empty after that, treat it as `NULL`.

## 2. Which accounts are merged

Only live accounts (`active` and `suspended`) are compared for duplicates. Two live accounts match
directly when they share the same non-`NULL` cleaned `billing_domain` or the same non-`NULL`
cleaned `tax_id`.

Matching is transitive: if A matches B and B matches C, then A, B, and C all belong to the same
merge group, for chains of any length and even when matches form a cycle. Accounts without a
cleaned `billing_domain` and without a cleaned `tax_id` are never merged. A blank value (stored as
`NULL`) never matches another blank value.

`closed` accounts are never merged and never bridge two live accounts into a group. Already-`merged`
accounts are never compared by `billing_domain` or `tax_id` and never bridge two live accounts into
a group.

A merge group with only one account is not merged.

## 3. Which account wins

Rank the accounts in each merge group in this order:

1. Highest `plan`: `enterprise`, then `team`, then `free`.
2. Earliest `created_at` (lexicographical comparison of the stored ISO-8601 strings).
3. Lowest `id`.

The first account in this order is the **kept account**. Whenever a rule below refers to a
"higher-ranked account" in a group, it means this exact order (so the kept account is always rank 1).

## 4. Account fields, status, and history

For each merge group of two or more accounts, update the kept account as follows:

- `id`, `name`, and `plan`: keep the kept account's own values.
- `status`: if any account in the merge group is `suspended`, the kept account becomes `suspended`;
  otherwise it stays `active`.
- `billing_domain`: the cleaned `billing_domain` of the highest-ranked account in the group that
  has a non-`NULL` one (or `NULL` if none do).
- `tax_id`: the cleaned `tax_id` of the highest-ranked account in the group that has a non-`NULL`
  one (or `NULL` if none do).
- `billing_email`: the cleaned `billing_email` of the highest-ranked account in the group that has
  a non-`NULL` one (or `NULL` if none do).
- `credit_cents`: the sum of `credit_cents` across all accounts in the merge group (values may be
  negative).
- `created_at`: the earliest `created_at` across all accounts in the merge group.
- `updated_at`: the latest `updated_at` across all accounts in the merge group.
- `parent_account_id`: keep the kept account's own `parent_account_id`; never inherit a duplicate's
  `parent_account_id` even when the kept account has `NULL`. (Then apply the parent-link rule below.)

For every other account in the merge group (each newly merged duplicate):

- Change only `status` to `'merged'` and `merged_into` to the kept account's `id`. Leave every
  other column as it was before the migration (including its raw `billing_domain`, `tax_id`,
  `billing_email`, `credit_cents`, `parent_account_id`, `created_at`, `updated_at`, and `closed_at`).
- Insert one row into `account_merges` with `source_id` equal to the duplicate's `id`, `target_id`
  equal to the kept account's `id`, `merged_by` equal to `'005_merge_accounts'`, and `merged_at`
  set to a non-empty UTC ISO-8601 timestamp string.

Leave all pre-existing rows in `account_merges` untouched, even when their `target_id` is itself
merged during this run.

## 5. Flattening merge pointers and updating parent links

After marking newly merged accounts:

- **Merge pointers**: for every `merged` account whose `merged_into` points to another `merged`
  account (whether merged earlier or during this run, and across chains of any length), update
  `merged_into` so it points directly to the final account whose status is not `merged`. (Stored
  `merged_into` chains never contain cycles.) Do not touch `account_merges` or any other column of
  pre-existing `merged` accounts.
- **Parent links**: for every account whose status is not `merged` (including `closed` accounts and
  accounts outside any merge group), if `parent_account_id` points to a `merged` account, update it
  to that account's final non-`merged` account. If that would make an account its own parent, set
  `parent_account_id` to `NULL`. Leave `parent_account_id` on `merged` accounts untouched.

## 6. Members and billing contacts

Before the migration, no single account has two `members` rows with the same cleaned `email`.

In each merge group, combine `members` rows that share the same cleaned `email` into one row:

- **Surviving row ID**: keep the row already on the kept account if there is one; otherwise keep
  the row with the lowest `id`.
- `status`: pick the best status across that person's rows in the group, in order `active`, then
  `invited`, then `removed`.
- `role`: pick the highest role (`owner`, then `admin`, then `member`, then `viewer`) only among
  that person's rows in the group that have the winning `status`. A `removed` or `invited` row must
  never raise the role of a higher-status row.
- `joined_at`: the earliest `joined_at` across all of that person's rows in the group, regardless
  of status.
- `invited_by`: keep the surviving row's own `invited_by` (do not copy it from a removed duplicate
  row), then apply the reference rule below.

Move every surviving member row of a duplicate account to the kept account (with its cleaned
`email`), and delete the non-surviving duplicate `members` rows.

Before deleting any non-surviving `members` row, update every foreign key that points to it across
the whole database (including rows on `closed` and `merged` accounts):

- `members.invited_by`: repoint to the person's surviving `members.id`, or set to `NULL` if that
  would make a row point to itself.
- `api_keys.created_by`: repoint to the person's surviving `members.id` (do not let `ON DELETE SET
  NULL` clear it).
- `audit_events.actor_member_id`: repoint to the person's surviving `members.id`.

**Billing contact**: in each merge group, look at the `members` rows that had both
`is_billing_contact = 1` and `status = 'active'` before the merge. If at least one exists, pick the
one that belonged to the highest-ranked account in the group, and set `is_billing_contact = 1` on
that person's surviving `members` row (and `0` on every other member in the group). If none exists
(even if an `invited` or `removed` row had `is_billing_contact = 1`), set `is_billing_contact = 0`
on every member in the group. Do not change `is_billing_contact` on accounts that were not merged.

## 7. API keys and audit events

- `api_keys`: move all rows (both active and revoked) from duplicate accounts to the kept account.
  Leave `label`, `token_hash`, and `revoked_at` unchanged.
- `audit_events`: keep every row on its original `account_id`, and leave `kind`, `detail`, and
  `created_at` unchanged. Never delete rows from `audit_events`. Only `actor_member_id` changes
  when it pointed to a deleted duplicate `members` row (Section 6).

## 8. Invoices

Move every invoice from every duplicate account to the kept account, regardless of `status`
(`draft`, `open`, `paid`, or `void`). Never delete invoices, and never change `id`, `status`,
`total_cents`, `issued_at`, `period_start`, or `period_end`. All `invoice_payments` remain attached
to their original `invoice_id`.

Resolve `UNIQUE (account_id, invoice_number)` collisions within each merge group as follows:

1. For every distinct `invoice_number` present in the merge group before moving, the invoice
   belonging to the highest-ranked account keeps its original `invoice_number`. (Invoices already
   on the kept account therefore always keep their original `invoice_number`.)
2. Every other invoice in the group (whose original number was kept by a higher-ranked account) is
   renamed to `<invoice_number>-A<source_id>`, where `<source_id>` is the `account_id` it moved
   from.
3. If `<invoice_number>-A<source_id>` is already present as an original `invoice_number` on any
   account in the same merge group (including the kept account, the same duplicate account, or
   another duplicate account), rename it instead to `<invoice_number>-A<source_id>-<id>`, where
   `<id>` is `invoices.id`. (Stored invoice numbers never match `<text>-A<digits>-<digits>`.)

For every invoice moved from a duplicate account to the kept account — whether or not its
`invoice_number` changed — insert one row into `invoice_history` with `invoice_id`,
`old_account_id`, `new_account_id`, `old_invoice_number`, `new_invoice_number`, and `moved_at` (a
non-empty UTC ISO-8601 timestamp string). Do not insert a row for invoices that were already on the
kept account, and leave all pre-existing `invoice_history` rows untouched.

## 9. Settings and setting history

Create this table if it does not already exist:

```sql
CREATE TABLE IF NOT EXISTS setting_history (
  id INTEGER PRIMARY KEY,
  kept_account_id INTEGER NOT NULL REFERENCES accounts (id),
  source_account_id INTEGER NOT NULL REFERENCES accounts (id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  locked INTEGER NOT NULL,
  archived_at TEXT NOT NULL
);
```

In each merge group, for every distinct `key` in `account_settings`, pick one winning row in this
order:

1. `locked = 1` beats `locked = 0`, even when the unlocked row has a later `updated_at` or belongs
   to a higher-ranked account.
2. Latest `updated_at`.
3. Higher-ranked account in the merge group.

Store the winning row's `value`, `updated_at`, and `locked` on the kept account.

For every non-winning `account_settings` row in the merge group — including the kept account's own
row when a duplicate's row beat it, and even when its `value` equals the winning `value` — insert
one row into `setting_history` with `kept_account_id`, the losing row's `account_id` as
`source_account_id`, `key`, `value`, `updated_at`, `locked`, and `archived_at` (a non-empty UTC
ISO-8601 timestamp string). Remove all `account_settings` rows belonging to newly merged duplicate
accounts. Do not insert a `setting_history` row for a winning setting (including one moved alone
from a duplicate account).

## 10. Afterwards

- Every account that is `active` or `suspended` after the merge (including accounts that were not
  in a merge group) stores `billing_domain`, `tax_id`, and `billing_email` in their cleaned form.
- Every `members` row belonging to an `active` or `suspended` account after the merge stores `email`
  in its cleaned form.
- Rows of `closed` accounts stay as they were before the migration, apart from the link updates
  described in Sections 5 and 6.
- Only the kept account's chosen `billing_domain` and `tax_id` remain reserved on it; secondary
  values that belonged only to merged accounts remain on those `merged` rows as history and are not
  reserved.
- The database itself must refuse a second live (`active` or `suspended`) account with the same
  stored `billing_domain`, and refuse a second live account with the same stored `tax_id`. Multiple
  live accounts with `NULL`, and `closed` or `merged` accounts sharing a value with a live account
  or with each other, must be allowed.
- Do not leave any temporary tables behind when `005_merge_accounts.sql` finishes.

## 11. In the code

Keep the exported names and signatures in `src/accounts.ts`, `src/errors.ts`, and `src/summary.ts`.

- `createAccount`: cleans `billingDomain`, `taxId`, and `billingEmail` before storing. If
  `parentAccountId` is given and does not exist, throw `AccountNotFoundError`; if it refers to a
  `merged` account, throw `AccountMergedError`. If another live account already uses the cleaned
  `billingDomain` or `taxId`, throw `AccountConflictError` and insert nothing.
- `updateAccount`: if the account does not exist, throw `AccountNotFoundError`. If its status is
  `merged`, throw `AccountMergedError` and change nothing. If `parentAccountId` is provided and not
  `null`: throw `AccountConflictError` if it equals `id`, `AccountNotFoundError` if it does not
  exist, or `AccountMergedError` if it refers to a `merged` account. For live accounts (`active` or
  `suspended`), clean any provided `billingDomain`, `taxId`, and `billingEmail` (leave `undefined`
  fields unchanged), and throw `AccountConflictError` without changing any field if the new cleaned
  `billingDomain` or `taxId` is already used by another live account. Changing to another spelling
  of the account's own `billingDomain` or `taxId` is allowed, and clearing to `null` or a blank
  value is allowed. For `closed` accounts, store provided fields as passed without checking
  uniqueness. Always update `updated_at` to `now` when the update succeeds.
- `closeAccount`: if the account does not exist, throw `AccountNotFoundError`. If its status is
  `merged`, throw `AccountMergedError`. If it is already `closed`, leave it unchanged. Otherwise
  set `status` to `'closed'`, `closed_at` to `now`, and `updated_at` to `now`.
- `reopenAccount`: if the account does not exist, throw `AccountNotFoundError`. If its status is
  `merged`, throw `AccountMergedError`. If its status is already `active` or `suspended`, leave it
  unchanged. Otherwise clean the stored `billing_domain`, `tax_id`, and `billing_email`; if another
  live account already uses the cleaned `billing_domain` or `tax_id`, throw `AccountConflictError`
  and leave the account `closed` and completely unchanged. Otherwise store the cleaned values and
  set `status` to `'active'`, `closed_at` to `NULL`, and `updated_at` to `now`.
- `findByDomain` and `findByTaxId`: clean the input using Section 1, return `null` if the cleaned
  value is `NULL`, and return the matching live (`active` or `suspended`) account or `null` (never
  returning `closed` or `merged` accounts).
- `getAccount`: returns the exact row stored for `id` (including when `status` is `'merged'`), or
  `null` if not found.
- `resolveAccount`: returns `null` if `id` does not exist; otherwise follows `merged_into` (across
  one or more hops) until reaching an account whose status is not `merged`, and returns that row.
