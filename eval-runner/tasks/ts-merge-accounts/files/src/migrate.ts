import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const FOLDER = path.join(import.meta.dirname, '..', 'migrations');

/** Runs the migrations that have not run yet, up to and including `upTo`. */
export function migrate(db: DatabaseSync, upTo = Infinity): number[] {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)');
  const done = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((row) => Number(row.version)),
  );
  const ran: number[] = [];
  for (const file of fs.readdirSync(FOLDER).filter((f) => f.endsWith('.sql')).sort()) {
    const version = Number.parseInt(file, 10);
    if (done.has(version) || version > upTo) continue;
    db.exec('BEGIN');
    try {
      db.exec(fs.readFileSync(path.join(FOLDER, file), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    ran.push(version);
  }
  return ran;
}
