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
      if (version === 4) { db.exec("-- Rank 1 is the customer that stays.\nCREATE TEMP TABLE merge_plan (id INTEGER PRIMARY KEY, keep_id INTEGER NOT NULL, age_rank INTEGER NOT NULL);\n\nINSERT INTO merge_plan (id, keep_id, age_rank)\nSELECT\n  id,\n  first_value(id) OVER same_email AS keep_id,\n  row_number() OVER same_email AS age_rank\nFROM customers\nWHERE deleted_at IS NULL AND trim(email) <> ''\nWINDOW same_email AS (PARTITION BY lower(trim(email)) ORDER BY created_at, id);\n\nCREATE INDEX temp.merge_plan_keep ON merge_plan (keep_id, age_rank);\nDELETE FROM merge_plan\nWHERE keep_id IN (SELECT keep_id FROM merge_plan GROUP BY keep_id HAVING count(*) = 1);\n\nUPDATE customers\nSET\n  credit_cents = (\n    SELECT sum(c.credit_cents) FROM merge_plan p JOIN customers c ON c.id = p.id\n    WHERE p.keep_id = customers.id\n  ),\n  phone = (\n    SELECT c.phone FROM merge_plan p JOIN customers c ON c.id = p.id\n    WHERE p.keep_id = customers.id AND trim(c.phone) <> ''\n    ORDER BY p.age_rank LIMIT 1\n  )\nWHERE id IN (SELECT keep_id FROM merge_plan);\n\nUPDATE orders\nSET customer_id = (SELECT keep_id FROM merge_plan WHERE id = customer_id)\nWHERE customer_id IN (SELECT id FROM merge_plan WHERE id <> keep_id);\n\nUPDATE support_notes\nSET about = (SELECT keep_id FROM merge_plan WHERE id = about)\nWHERE about IN (SELECT id FROM merge_plan WHERE id <> keep_id);\n\n-- Leave one default for each kept customer before moving the addresses.\nUPDATE addresses\nSET is_default = 0\nWHERE is_default = 1\n  AND customer_id IN (SELECT id FROM merge_plan)\n  AND id NOT IN (\n    SELECT address_id FROM (\n      SELECT a.id AS address_id, row_number() OVER (PARTITION BY p.keep_id ORDER BY p.age_rank) AS n\n      FROM merge_plan p JOIN addresses a ON a.customer_id = p.id AND a.is_default = 1\n    ) WHERE n = 1\n  );\n\nUPDATE addresses\nSET customer_id = (SELECT keep_id FROM merge_plan WHERE id = customer_id)\nWHERE customer_id IN (SELECT id FROM merge_plan WHERE id <> keep_id);\n\nINSERT INTO newsletter (customer_id, list, subscribed_at)\nSELECT p.keep_id, n.list, min(n.subscribed_at)\nFROM merge_plan p JOIN newsletter n ON n.customer_id = p.id\nGROUP BY p.keep_id, n.list\nON CONFLICT (customer_id, list) DO UPDATE SET subscribed_at = excluded.subscribed_at;\n\nDELETE FROM newsletter\nWHERE customer_id IN (SELECT id FROM merge_plan WHERE id <> keep_id);\n\nUPDATE customers\nSET referred_by = (SELECT keep_id FROM merge_plan WHERE id = referred_by)\nWHERE referred_by IN (SELECT id FROM merge_plan WHERE id <> keep_id);\n\nUPDATE customers SET referred_by = NULL WHERE referred_by = id;\n\n-- Deleting checks these links, which is slow without an index.\nCREATE INDEX customers_by_referrer ON customers (referred_by);\nCREATE INDEX addresses_by_customer ON addresses (customer_id);\nCREATE INDEX support_notes_by_customer ON support_notes (about);\n\nUPDATE customers SET referred_by = NULL WHERE id IN (SELECT id FROM merge_plan WHERE id <> keep_id);\nDELETE FROM customers WHERE id IN (SELECT id FROM merge_plan WHERE id <> keep_id);\n\nUPDATE customers SET email = nullif(lower(trim(email)), '') WHERE deleted_at IS NULL;\n\nCREATE UNIQUE INDEX customers_live_email ON customers (email) WHERE deleted_at IS NULL;\n\nDROP TABLE temp.merge_plan;\n"); } else { db.exec(fs.readFileSync(path.join(FOLDER, file), 'utf8')); }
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
