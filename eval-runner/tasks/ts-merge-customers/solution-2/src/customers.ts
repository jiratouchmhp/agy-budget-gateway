import type { DatabaseSync } from 'node:sqlite';
import { EmailTakenError } from './errors.ts';

export interface Customer {
  id: number;
  email: string | null;
  name: string;
}

/**
 * The form in which an email is stored, or null when nothing is left of it. SQLite does the work, so
 * that it is always the same as in migration 004: only spaces go, and only A-Z change.
 */
function cleanEmail(db: DatabaseSync, email: string | null): string | null {
  const row = db.prepare(`SELECT nullif(lower(trim(?)), '') AS email`).get(email);
  return (row?.email ?? null) as string | null;
}

/** The customer that uses this address now. Emails of deleted customers are free again. */
function ownerOf(db: DatabaseSync, cleaned: string | null): Customer | null {
  const row = db.prepare('SELECT id, email, name FROM customers WHERE email = ? AND deleted_at IS NULL').get(cleaned);
  return row ? { id: Number(row.id), email: row.email as string, name: row.name as string } : null;
}

export function createCustomer(db: DatabaseSync, name: string, email: string | null): number {
  const cleaned = cleanEmail(db, email);
  if (cleaned !== null && ownerOf(db, cleaned)) throw new EmailTakenError(cleaned);
  const result = db
    .prepare('INSERT INTO customers (name, email, created_at) VALUES (?, ?, ?)')
    .run(name, cleaned, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

export function findByEmail(db: DatabaseSync, email: string): Customer | null {
  return ownerOf(db, cleanEmail(db, email));
}

export function changeEmail(db: DatabaseSync, id: number, email: string | null): void {
  const cleaned = cleanEmail(db, email);
  const owner = ownerOf(db, cleaned);
  if (cleaned !== null && owner && owner.id !== id) throw new EmailTakenError(cleaned);
  db.prepare('UPDATE customers SET email = ? WHERE id = ?').run(cleaned, id);
}

export function deleteCustomer(db: DatabaseSync, id: number): void {
  db.prepare('UPDATE customers SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}
