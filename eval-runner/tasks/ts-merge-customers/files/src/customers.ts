import type { DatabaseSync } from 'node:sqlite';

export interface Customer {
  id: number;
  email: string | null;
  name: string;
}

export function createCustomer(db: DatabaseSync, name: string, email: string | null): number {
  const result = db
    .prepare('INSERT INTO customers (name, email, created_at) VALUES (?, ?, ?)')
    .run(name, email, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

export function findByEmail(db: DatabaseSync, email: string): Customer | null {
  const row = db.prepare('SELECT id, email, name FROM customers WHERE email = ?').get(email);
  return row ? { id: Number(row.id), email: row.email as string, name: row.name as string } : null;
}

export function changeEmail(db: DatabaseSync, id: number, email: string | null): void {
  db.prepare('UPDATE customers SET email = ? WHERE id = ?').run(email, id);
}

export function deleteCustomer(db: DatabaseSync, id: number): void {
  db.prepare('UPDATE customers SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}
