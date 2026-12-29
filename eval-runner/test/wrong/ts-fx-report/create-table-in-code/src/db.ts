import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DB_FOLDER = path.join(import.meta.dirname, '..', 'db');

export function openDatabase(...sqlFiles: string[]): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const file of ['schema.sql', ...sqlFiles]) {
    db.exec(fs.readFileSync(path.join(DB_FOLDER, file), 'utf8'));
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS exchange_rates (
      day TEXT NOT NULL,
      currency TEXT NOT NULL,
      eur_rate REAL NOT NULL,
      PRIMARY KEY (day, currency)
    );
  `);
  return db;
}
