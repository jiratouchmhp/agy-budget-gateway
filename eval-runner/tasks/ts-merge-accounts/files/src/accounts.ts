import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { AccountNotFoundError } from './errors.ts';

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

export function createAccount(db: DatabaseSync, input: CreateAccountInput): number {
  const result = db
    .prepare(
      `INSERT INTO accounts (
        name, billing_domain, tax_id, plan, billing_email, credit_cents,
        parent_account_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      input.billingDomain ?? null,
      input.taxId ?? null,
      input.plan ?? 'free',
      input.billingEmail ?? null,
      input.creditCents ?? 0,
      input.parentAccountId ?? null,
      input.now,
      input.now,
    );
  return Number(result.lastInsertRowid);
}

export function getAccount(db: DatabaseSync, id: number): Account | null {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return row ? toAccount(row) : null;
}

export function resolveAccount(db: DatabaseSync, id: number): Account | null {
  return getAccount(db, id);
}

export function findByDomain(db: DatabaseSync, domain: string): Account | null {
  const row = db.prepare('SELECT * FROM accounts WHERE billing_domain = ?').get(domain);
  return row ? toAccount(row) : null;
}

export function findByTaxId(db: DatabaseSync, taxId: string): Account | null {
  const row = db.prepare('SELECT * FROM accounts WHERE tax_id = ?').get(taxId);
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
  db.prepare(
    `UPDATE accounts
     SET name = ?, billing_domain = ?, tax_id = ?, billing_email = ?,
         plan = ?, parent_account_id = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.name ?? current.name,
    patch.billingDomain === undefined ? current.billingDomain : patch.billingDomain,
    patch.taxId === undefined ? current.taxId : patch.taxId,
    patch.billingEmail === undefined ? current.billingEmail : patch.billingEmail,
    patch.plan ?? current.plan,
    patch.parentAccountId === undefined ? current.parentAccountId : patch.parentAccountId,
    now,
    id,
  );
}

export function closeAccount(db: DatabaseSync, id: number, now: string): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  db.prepare("UPDATE accounts SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(
    now,
    now,
    id,
  );
}

export function reopenAccount(db: DatabaseSync, id: number, now: string): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  db.prepare("UPDATE accounts SET status = 'active', closed_at = NULL, updated_at = ? WHERE id = ?").run(
    now,
    id,
  );
}
