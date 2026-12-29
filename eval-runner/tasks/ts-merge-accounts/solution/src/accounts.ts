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

function cleanDomain(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value
    .replace(/^ +| +$/g, '')
    .replace(/\.+$/, '')
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
  return cleaned || null;
}

function cleanTaxId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.replace(/[ -]/g, '').replace(/[a-z]/g, (c) => c.toUpperCase());
  return cleaned || null;
}

function cleanEmail(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.replace(/^ +| +$/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
  return cleaned || null;
}

function isLive(status: AccountStatus): boolean {
  return status === 'active' || status === 'suspended';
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

function assertParentValid(db: DatabaseSync, parentId: number | null, selfId: number | null): void {
  if (parentId === null) return;
  if (selfId !== null && parentId === selfId) {
    throw new AccountConflictError(`Account ${selfId} cannot be its own parent`);
  }
  const parent = getAccount(db, parentId);
  if (!parent) throw new AccountNotFoundError(parentId);
  if (parent.status === 'merged') throw new AccountMergedError(parentId);
}

function assertLiveKeysFree(
  db: DatabaseSync,
  domain: string | null,
  taxId: string | null,
  exceptId: number | null,
): void {
  if (domain !== null) {
    const existing = findByDomain(db, domain);
    if (existing && existing.id !== exceptId) {
      throw new AccountConflictError(`Billing domain ${domain} is already in use`);
    }
  }
  if (taxId !== null) {
    const existing = findByTaxId(db, taxId);
    if (existing && existing.id !== exceptId) {
      throw new AccountConflictError(`Tax ID ${taxId} is already in use`);
    }
  }
}

export function createAccount(db: DatabaseSync, input: CreateAccountInput): number {
  const domain = cleanDomain(input.billingDomain);
  const taxId = cleanTaxId(input.taxId);
  const email = cleanEmail(input.billingEmail);
  const parentId = input.parentAccountId ?? null;
  assertParentValid(db, parentId, null);
  assertLiveKeysFree(db, domain, taxId, null);
  const result = db
    .prepare(
      `INSERT INTO accounts (
        name, billing_domain, tax_id, plan, billing_email, credit_cents,
        parent_account_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      domain,
      taxId,
      input.plan ?? 'free',
      email,
      input.creditCents ?? 0,
      parentId,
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
  const seen = new Set<number>();
  let current = getAccount(db, id);
  while (current && current.status === 'merged' && current.mergedInto !== null) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    current = getAccount(db, current.mergedInto);
  }
  return current;
}

export function findByDomain(db: DatabaseSync, domain: string): Account | null {
  const cleaned = cleanDomain(domain);
  if (cleaned === null) return null;
  const row = db
    .prepare("SELECT * FROM accounts WHERE billing_domain = ? AND status IN ('active', 'suspended')")
    .get(cleaned);
  return row ? toAccount(row) : null;
}

export function findByTaxId(db: DatabaseSync, taxId: string): Account | null {
  const cleaned = cleanTaxId(taxId);
  if (cleaned === null) return null;
  const row = db
    .prepare("SELECT * FROM accounts WHERE tax_id = ? AND status IN ('active', 'suspended')")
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

  const nextParent =
    patch.parentAccountId === undefined ? current.parentAccountId : patch.parentAccountId;
  if (patch.parentAccountId !== undefined) assertParentValid(db, nextParent, id);

  let nextDomain = current.billingDomain;
  let nextTaxId = current.taxId;
  let nextEmail = current.billingEmail;
  if (isLive(current.status)) {
    if (patch.billingDomain !== undefined) nextDomain = cleanDomain(patch.billingDomain);
    if (patch.taxId !== undefined) nextTaxId = cleanTaxId(patch.taxId);
    if (patch.billingEmail !== undefined) nextEmail = cleanEmail(patch.billingEmail);
    assertLiveKeysFree(db, nextDomain, nextTaxId, id);
  } else {
    if (patch.billingDomain !== undefined) nextDomain = patch.billingDomain;
    if (patch.taxId !== undefined) nextTaxId = patch.taxId;
    if (patch.billingEmail !== undefined) nextEmail = patch.billingEmail;
  }

  db.prepare(
    `UPDATE accounts
     SET name = ?, billing_domain = ?, tax_id = ?, billing_email = ?,
         plan = ?, parent_account_id = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.name ?? current.name,
    nextDomain,
    nextTaxId,
    nextEmail,
    patch.plan ?? current.plan,
    nextParent,
    now,
    id,
  );
}

export function closeAccount(db: DatabaseSync, id: number, now: string): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  if (current.status === 'merged') throw new AccountMergedError(id);
  if (current.status === 'closed') return;
  db.prepare("UPDATE accounts SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(
    now,
    now,
    id,
  );
}

export function reopenAccount(db: DatabaseSync, id: number, now: string): void {
  const current = getAccount(db, id);
  if (!current) throw new AccountNotFoundError(id);
  if (current.status === 'merged') throw new AccountMergedError(id);
  if (current.status !== 'closed') return;

  const domain = cleanDomain(current.billingDomain);
  const taxId = cleanTaxId(current.taxId);
  const email = cleanEmail(current.billingEmail);
  assertLiveKeysFree(db, domain, taxId, id);

  db.prepare(
    `UPDATE accounts
     SET status = 'active', billing_domain = ?, tax_id = ?, billing_email = ?,
         closed_at = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(domain, taxId, email, now, id);
}
