import type { DatabaseSync } from 'node:sqlite';
import { EmailTakenError } from './errors.ts';

export interface Customer {
  id: number;
  email: string | null;
  name: string;
}

/** The stored form of an email, as in docs/customer-merge.md. */
function cleanEmail(email: string | null): string | null {
  const cleaned = (email ?? '').replace(/^ +| +$/g, '').replace(/[A-Z]/g, (c) => c.toLowerCase());
  return cleaned || null;
}

export function createCustomer(db: DatabaseSync, name: string, email: string | null): number {
  const cleaned = cleanEmail(email);
  if (cleaned && findByEmail(db, cleaned)) throw new EmailTakenError(cleaned);
  const result = db
    .prepare('INSERT INTO customers (name, email, created_at) VALUES (?, ?, ?)')
    .run(name, cleaned, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

export function findByEmail(db: DatabaseSync, email: string): Customer | null {
  const row = db
    .prepare('SELECT id, email, name FROM customers WHERE email = ? AND deleted_at IS NULL')
    .get(cleanEmail(email));
  return row ? { id: Number(row.id), email: row.email as string, name: row.name as string } : null;
}

export function changeEmail(db: DatabaseSync, id: number, email: string | null): void {
  const cleaned = cleanEmail(email);
  // Forgets to ignore soft-deleted customers.
  const other = cleaned
    ? db.prepare('SELECT id FROM customers WHERE email = ? AND id <> ?').get(cleaned, id)
    : null;
  if (other) throw new EmailTakenError(cleaned!);
  db.prepare('UPDATE customers SET email = ? WHERE id = ?').run(cleaned, id);
}

export function deleteCustomer(db: DatabaseSync, id: number): void {
  db.prepare('UPDATE customers SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}
