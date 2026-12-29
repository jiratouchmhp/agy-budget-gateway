import { DatabaseSync } from 'node:sqlite';
import { migrate } from './migrate.ts';

export function openDatabase(file = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(file);
  migrate(db);
  return db;
}
