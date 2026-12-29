import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    shop_id TEXT NOT NULL,
    branch TEXT NOT NULL,
    customer TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL,
    placed_at INTEGER NOT NULL,
    due_on TEXT,
    total_cents INTEGER NOT NULL,
    deleted_at INTEGER,
    extra_col TEXT
  );
  CREATE INDEX IF NOT EXISTS orders_placed ON orders (shop_id, placed_at);
  CREATE INDEX IF NOT EXISTS orders_due ON orders (shop_id, due_on);
`;

export type Value = string | number | null;
export type Row = Record<string, Value>;

export interface Db {
  all(sql: string, values?: Value[]): Row[];
  /** Returns the id of the row that was added last. */
  run(sql: string, values?: Value[]): number;
}

export interface DbOptions {
  file?: string;
  /** Gets the number of rows that each query returned. Our monitoring listens here. */
  onQuery?: (query: { sql: string; rows: number }) => void;
}

export function openDb({ file = ':memory:', onQuery = () => {} }: DbOptions = {}): Db {
  const sqlite = new DatabaseSync(file);
  sqlite.exec(SCHEMA);
  return {
    all(sql, values = []) {
      const rows = sqlite.prepare(sql).all(...values) as Row[];
      onQuery({ sql, rows: rows.length });
      return rows;
    },
    run(sql, values = []) {
      return Number(sqlite.prepare(sql).run(...values).lastInsertRowid);
    },
  };
}
