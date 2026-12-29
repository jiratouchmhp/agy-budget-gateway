import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { AccountConflictError, AccountMergedError, AccountNotFoundError } from './errors.ts';

export type Plan = 'free' | 'team' | 'enterprise';
export type AccountStatus = 'active' | 'suspended' | 'closed' | 'merged';

export interface Account {
  id: number;
  name: string;
  billingDomain: string | null;
  taxId: string | null;
  plan: Plan;
  billingEmail: string | null;
  creditCents: number;
  status: AccountStatus;
  mergedInto: number | null;
  parentAccountId: number | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface CreateAccountInput {
  name: string;
  billingDomain?: string | null;
  taxId?: string | null;
  plan?: Plan;
  billingEmail?: string | null;
  creditCents?: number;
  parentAccountId?: number | null;
  now: string;
}

export interface UpdateAccountPatch {
  name?: string;
  billingDomain?: string | null;
  taxId?: string | null;
  billingEmail?: string | null;
  plan?: Plan;
  parentAccountId?: number | null;
}

const SQLITE_CONSTRAINT_UNIQUE = 2067;

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function asciiUpper(value: string): string {
  return value.replace(/[a-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 32));
}

function trimAsciiSpaces(value: string): string {
  return value.replace(/^ +| +$/g, '');
}

function cleanBillingDomain(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = asciiLower(trimAsciiSpaces(value).replace(/\.+$/g, ''));
  return cleaned === '' ? null : cleaned;
}

function cleanTaxId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = asciiUpper(value.replace(/[ -]/g, ''));
  return cleaned === '' ? null : cleaned;
}

function cleanBillingEmail(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = asciiLower(trimAsciiSpaces(value));
  return cleaned === '' ? null : cleaned;
}

function toAccount(row: Record<string, SQLOutputValue>): Account {
  return {
    id: Number(row.id),
    name: String(row.name),
    billingDomain: row.billing_domain === null ? null : String(row.billing_domain),
    taxId: row.tax_id === null ? null : String(row.tax_id),
    plan: String(row.plan) as Plan,
    billingEmail: row.billing_email === null ? null : String(row.billing_email),
    creditCents: Number(row.credit_cents),
    status: String(row.status) as AccountStatus,
    mergedInto: row.merged_into === null ? null : Number(row.merged_into),
    parentAccountId: row.parent_account_id === null ? null : Number(row.parent_account_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    closedAt: row.closed_at === null ? null : String(row.closed_at),
  };
}

function isLiveStatus(status: AccountStatus): boolean {
  return status === 'active' || status === 'suspended';
}

function assertValidParent(db: DatabaseSync, parentAccountId: number, selfId?: number): void {
  if (selfId !== undefined && parentAccountId === selfId) {
    throw new AccountConflictError(`Account ${selfId} cannot be its own parent`);
  }
  const parent = getAccount(db, parentAccountId);
  if (!parent) throw new AccountNotFoundError(parentAccountId);
  if (parent.status === 'merged') throw new AccountMergedError(parentAccountId);
}

function assertNoLiveConflict(
  db: DatabaseSync,
  billingDomain: string | null,
  taxId: string | null,
  excludeId?: number,
): void {
  if (billingDomain !== null) {
    const existing =
      excludeId === undefined
        ? db
            .prepare(
              `SELECT id FROM accounts
               WHERE billing_domain = ?
                 AND billing_domain IS NOT NULL
                 AND status IN ('active', 'suspended')`,
            )
            .get(billingDomain)
        : db
            .prepare(
              `SELECT id FROM accounts
               WHERE billing_domain = ?
                 AND billing_domain IS NOT NULL
                 AND status IN ('active', 'suspended')
                 AND id <> ?`,
            )
            .get(billingDomain, excludeId);
    if (existing) {
      throw new AccountConflictError(`Billing domain "${billingDomain}" is already in use`);
    }
  }
  if (taxId !== null) {
    const existing =
      excludeId === undefined
        ? db
            .prepare(
              `SELECT id FROM accounts
               WHERE tax_id = ?
                 AND tax_id IS NOT NULL
                 AND status IN ('active', 'suspended')`,
            )
            .get(taxId)
        : db
            .prepare(
              `SELECT id FROM accounts
               WHERE tax_id = ?
                 AND tax_id IS NOT NULL
                 AND status IN ('active', 'suspended')
                 AND id <> ?`,
            )
            .get(taxId, excludeId);
    if (existing) {
      throw new AccountConflictError(`Tax ID "${taxId}" is already in use`);
    }
  }
}

function isLiveUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (err.code !== 'ERR_SQLITE_ERROR' || err.errcode !== SQLITE_CONSTRAINT_UNIQUE) return false;
  const message = typeof err.message === 'string' ? err.message : '';
  return (
    message.includes('accounts.billing_domain') || message.includes('accounts.tax_id')
  );
}

export function createAccount(db: DatabaseSync, input: CreateAccountInput): number {
  const billingDomain = cleanBillingDomain(input.billingDomain);
  const taxId = cleanTaxId(input.taxId);
  const billingEmail = cleanBillingEmail(input.billingEmail);
  const parentAccountId = input.parentAccountId ?? null;

  if (parentAccountId !== null) {
    assertValidParent(db, parentAccountId);
  }
  assertNoLiveConflict(db, billingDomain, taxId);

  try {
    const result = db
      .prepare(
        `INSERT INTO accounts (
          name, billing_domain, tax_id, plan, billing_email, credit_cents,
          parent_account_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        billingDomain,
        taxId,
        input.plan ?? 'free',
        billingEmail,
        input.creditCents ?? 0,
        parentAccountId,
        input.now,
        input.now,
      );
    return Number(result.lastInsertRowid);
  } catch (error) {
    if (isLiveUniqueConstraintError(error)) {
      throw new AccountConflictError((error as Error).message);
    }
    throw error;
  }
}

export function getAccount(db: DatabaseSync, id: number): Account | null {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return row ? toAccount(row) : null;
}

export function resolveAccount(db: DatabaseSync, id: number): Account | null {
  const row = db
    .prepare(
      `WITH RECURSIVE chain(id, merged_into, status) AS (
         SELECT id, merged_into, status FROM accounts WHERE id = ?
         UNION
         SELECT a.id, a.merged_into, a.status
         FROM chain c
         JOIN accounts a ON a.id = c.merged_into
         WHERE c.status = 'merged'
       )
       SELECT a.*
       FROM chain c
       JOIN accounts a ON a.id = c.id
       WHERE c.status <> 'merged'
       LIMIT 1`,
    )
    .get(id);
  return row ? toAccount(row) : null;
}

export function findByDomain(db: DatabaseSync, domain: string): Account | null {
  const cleaned = cleanBillingDomain(domain);
  if (cleaned === null) return null;
  const row = db
    .prepare(
      `SELECT * FROM accounts
       WHERE billing_domain = ?
         AND billing_domain IS NOT NULL
         AND status IN ('active', 'suspended')`,
    )
    .get(cleaned);
  return row ? toAccount(row) : null;
}

export function findByTaxId(db: DatabaseSync, taxId: string): Account | null {
  const cleaned = cleanTaxId(taxId);
  if (cleaned === null) return null;
  const row = db
    .prepare(
      `SELECT * FROM accounts
       WHERE tax_id = ?
         AND tax_id IS NOT NULL
         AND status IN ('active', 'suspended')`,
    )
    .get(cleaned);
  return row ? toAccount(row) : null;
}

export function updateAccount(
  db: DatabaseSync,
  id: number,
  patch: UpdateAccountPatch,
  now: string,
): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  if (current.status === 'merged') throw new AccountMergedError(id);

  if (patch.parentAccountId !== undefined && patch.parentAccountId !== null) {
    assertValidParent(db, patch.parentAccountId, id);
  }

  let billingDomain = current.billingDomain;
  let taxId = current.taxId;
  let billingEmail = current.billingEmail;

  if (isLiveStatus(current.status)) {
    const checkDomain = patch.billingDomain !== undefined ? cleanBillingDomain(patch.billingDomain) : null;
    const checkTaxId = patch.taxId !== undefined ? cleanTaxId(patch.taxId) : null;
    if (patch.billingDomain !== undefined) billingDomain = checkDomain;
    if (patch.taxId !== undefined) taxId = checkTaxId;
    if (patch.billingEmail !== undefined) billingEmail = cleanBillingEmail(patch.billingEmail);
    assertNoLiveConflict(db, checkDomain, checkTaxId, id);
  } else {
    if (patch.billingDomain !== undefined) billingDomain = patch.billingDomain;
    if (patch.taxId !== undefined) taxId = patch.taxId;
    if (patch.billingEmail !== undefined) billingEmail = patch.billingEmail;
  }

  try {
    db.prepare(
      `UPDATE accounts
       SET name = ?, billing_domain = ?, tax_id = ?, billing_email = ?,
           plan = ?, parent_account_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.name ?? current.name,
      billingDomain,
      taxId,
      billingEmail,
      patch.plan ?? current.plan,
      patch.parentAccountId === undefined ? current.parentAccountId : patch.parentAccountId,
      now,
      id,
    );
  } catch (error) {
    if (isLiveUniqueConstraintError(error)) {
      throw new AccountConflictError((error as Error).message);
    }
    throw error;
  }
}

export function closeAccount(db: DatabaseSync, id: number, now: string): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  if (current.status === 'merged') throw new AccountMergedError(id);
  if (current.status === 'closed') return;
  db.prepare(
    "UPDATE accounts SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?",
  ).run(now, now, id);
}

export function reopenAccount(db: DatabaseSync, id: number, now: string): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  if (current.status === 'merged') throw new AccountMergedError(id);
  if (isLiveStatus(current.status)) return;

  const billingDomain = cleanBillingDomain(current.billingDomain);
  const taxId = cleanTaxId(current.taxId);
  const billingEmail = cleanBillingEmail(current.billingEmail);

  assertNoLiveConflict(db, billingDomain, taxId, id);

  try {
    db.prepare(
      `UPDATE accounts
       SET billing_domain = ?, tax_id = ?, billing_email = ?,
           status = 'active', closed_at = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(billingDomain, taxId, billingEmail, now, id);
  } catch (error) {
    if (isLiveUniqueConstraintError(error)) {
      throw new AccountConflictError((error as Error).message);
    }
    throw error;
  }
}
