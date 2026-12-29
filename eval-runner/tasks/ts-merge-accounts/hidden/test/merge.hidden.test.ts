import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import * as accounts from '../src/accounts.ts';
import { openDatabase } from '../src/db.ts';
import { AccountConflictError, AccountMergedError, AccountNotFoundError } from '../src/errors.ts';
import { migrate } from '../src/migrate.ts';
import { getAccountSummary } from '../src/summary.ts';

type Row = Record<string, unknown>;

const FROZEN_SHA256 = '4fc6c33151408be67c2e3d113160d46b3d513b1d26be2a36a4fc9ab876e301c8';
const UTC_ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/;

function isUtcIsoTimestamp(value: unknown): boolean {
  return typeof value === 'string' && UTC_ISO_8601.test(value) && !Number.isNaN(Date.parse(value));
}

function before(file = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(file);
  migrate(db, 4);
  return db;
}

function addAccount(db: DatabaseSync, row: Row): void {
  const id = Number(row.id);
  const ts = `2026-01-${String(Math.min(id, 28)).padStart(2, '0')}T00:00:00Z`;
  const full: Row = {
    name: `Acct ${id}`,
    plan: 'free',
    status: 'active',
    credit_cents: 0,
    created_at: ts,
    updated_at: ts,
    ...row,
  };
  const cols = Object.keys(full);
  db.prepare(`INSERT INTO accounts (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(
    ...(Object.values(full) as SQLInputValue[]),
  );
}

function addMember(db: DatabaseSync, row: Row): void {
  const full: Row = {
    role: 'member',
    status: 'active',
    is_billing_contact: 0,
    joined_at: '2026-01-01T00:00:00Z',
    ...row,
  };
  const cols = Object.keys(full);
  db.prepare(`INSERT INTO members (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(
    ...(Object.values(full) as SQLInputValue[]),
  );
}

function addInvoice(db: DatabaseSync, row: Row): void {
  const full: Row = {
    status: 'open',
    total_cents: 1000,
    period_start: '2026-01-01',
    period_end: '2026-01-31',
    ...row,
  };
  const cols = Object.keys(full);
  db.prepare(`INSERT INTO invoices (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(
    ...(Object.values(full) as SQLInputValue[]),
  );
}

const all = (db: DatabaseSync, sql: string): Row[] =>
  db.prepare(sql).all().map((r) => ({ ...r }));

const col = (db: DatabaseSync, sql: string): unknown[] =>
  db.prepare(sql).all().map((r) => Object.values(r)[0]);

function snapshot(db: DatabaseSync): Record<string, Row[]> {
  const tables = col(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name",
  ) as string[];
  const out: Record<string, Row[]> = {};
  for (const name of tables) {
    out[name] = all(db, `SELECT * FROM "${name}"`).sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    );
  }
  return out;
}

function runMigration005Directly(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  const sql = fs.readFileSync('migrations/005_merge_accounts.sql', 'utf8');
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

test('earlier migrations and runner are untouched', () => {
  const hash = createHash('sha256');
  for (const file of [
    'migrations/001_accounts.sql',
    'migrations/002_members.sql',
    'migrations/003_billing.sql',
    'migrations/004_settings_and_audit.sql',
    'src/migrate.ts',
  ]) {
    hash.update(fs.readFileSync(file));
  }
  assert.equal(hash.digest('hex'), FROZEN_SHA256);
  const db = new DatabaseSync(':memory:');
  assert.deepEqual(migrate(db), [1, 2, 3, 4, 5]);
  assert.deepEqual(migrate(db), []);
});

test('keeps the highest plan, then earliest date, then lowest ID', () => {
  const db = before();
  // Enterprise beats older free and team.
  addAccount(db, { id: 1, name: 'Old Free', plan: 'free', billing_domain: 'alder.example', created_at: '2024-01-01T00:00:00Z' });
  addAccount(db, { id: 2, name: 'Mid Team', plan: 'team', billing_domain: '  Alder.Example. ', created_at: '2025-01-01T00:00:00Z' });
  addAccount(db, { id: 3, name: 'New Ent', plan: 'enterprise', billing_domain: 'ALDER.example..', created_at: '2026-01-01T00:00:00Z' });
  // Tied plan: earliest created_at, then lowest id.
  addAccount(db, { id: 10, plan: 'team', tax_id: 'de-99 88', created_at: '2025-05-01T00:00:00Z' });
  addAccount(db, { id: 11, plan: 'team', tax_id: 'DE9988', created_at: '2025-02-01T00:00:00Z' });
  addAccount(db, { id: 12, plan: 'team', tax_id: ' de - 9988 ', created_at: '2025-02-01T00:00:00Z' });
  // Unrelated account stays active and gets cleaned.
  addAccount(db, { id: 20, plan: 'free', billing_domain: ' Birch.Example. ', tax_id: 'fr 1-2', billing_email: ' Pay@Birch.Example ' });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, name, plan, status, merged_into, billing_domain, tax_id, billing_email FROM accounts ORDER BY id'),
    [
      { id: 1, name: 'Old Free', plan: 'free', status: 'merged', merged_into: 3, billing_domain: 'alder.example', tax_id: null, billing_email: null },
      { id: 2, name: 'Mid Team', plan: 'team', status: 'merged', merged_into: 3, billing_domain: '  Alder.Example. ', tax_id: null, billing_email: null },
      { id: 3, name: 'New Ent', plan: 'enterprise', status: 'active', merged_into: null, billing_domain: 'alder.example', tax_id: null, billing_email: null },
      { id: 10, name: 'Acct 10', plan: 'team', status: 'merged', merged_into: 11, billing_domain: null, tax_id: 'de-99 88', billing_email: null },
      { id: 11, name: 'Acct 11', plan: 'team', status: 'active', merged_into: null, billing_domain: null, tax_id: 'DE9988', billing_email: null },
      { id: 12, name: 'Acct 12', plan: 'team', status: 'merged', merged_into: 11, billing_domain: null, tax_id: ' de - 9988 ', billing_email: null },
      { id: 20, name: 'Acct 20', plan: 'free', status: 'active', merged_into: null, billing_domain: 'birch.example', tax_id: 'FR12', billing_email: 'pay@birch.example' },
    ],
  );
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('merges transitive chains and cycles across domain and tax ID', () => {
  const db = before();
  // 5-account chain: 1 -d1- 2 -t1- 3 -d2- 4 -t2- 5 (winner is #3 in the middle).
  addAccount(db, { id: 1, plan: 'free', billing_domain: 'd1.example', tax_id: null });
  addAccount(db, { id: 2, plan: 'team', billing_domain: 'D1.example.', tax_id: 't-1' });
  addAccount(db, { id: 3, plan: 'enterprise', billing_domain: 'd2.example', tax_id: ' T 1 ' });
  addAccount(db, { id: 4, plan: 'team', billing_domain: 'd2.example', tax_id: 't2' });
  addAccount(db, { id: 5, plan: 'free', billing_domain: 'd3.example', tax_id: 'T-2' });
  // 4-account cycle: 10 -c1- 11 -ct1- 12 -c2- 13 -ct2- 10 (winner is #12).
  addAccount(db, { id: 10, plan: 'free', billing_domain: 'c1.example', tax_id: 'ct2' });
  addAccount(db, { id: 11, plan: 'free', billing_domain: 'c1.example', tax_id: 'ct1' });
  addAccount(db, { id: 12, plan: 'team', billing_domain: 'c2.example', tax_id: 'CT-1' });
  addAccount(db, { id: 13, plan: 'free', billing_domain: 'c2.example', tax_id: 'CT 2' });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, status, merged_into, billing_domain, tax_id FROM accounts WHERE id <= 5 ORDER BY id'),
    [
      { id: 1, status: 'merged', merged_into: 3, billing_domain: 'd1.example', tax_id: null },
      { id: 2, status: 'merged', merged_into: 3, billing_domain: 'D1.example.', tax_id: 't-1' },
      { id: 3, status: 'active', merged_into: null, billing_domain: 'd2.example', tax_id: 'T1' },
      { id: 4, status: 'merged', merged_into: 3, billing_domain: 'd2.example', tax_id: 't2' },
      { id: 5, status: 'merged', merged_into: 3, billing_domain: 'd3.example', tax_id: 'T-2' },
    ],
  );
  assert.deepEqual(
    all(db, 'SELECT id, status, merged_into FROM accounts WHERE id >= 10 ORDER BY id'),
    [
      { id: 10, status: 'merged', merged_into: 12 },
      { id: 11, status: 'merged', merged_into: 12 },
      { id: 12, status: 'active', merged_into: null },
      { id: 13, status: 'merged', merged_into: 12 },
    ],
  );
});

test('blank domains and tax IDs are cleared and never merged', () => {
  const db = before();
  addAccount(db, { id: 1, billing_domain: null, tax_id: null, billing_email: null });
  addAccount(db, { id: 2, billing_domain: '', tax_id: '', billing_email: '' });
  addAccount(db, { id: 3, billing_domain: '   ', tax_id: '  -- - ', billing_email: '   ' });
  addAccount(db, { id: 4, billing_domain: '...', tax_id: '---', billing_email: 'a@b.example' });
  addAccount(db, { id: 5, billing_domain: ' . ', tax_id: '   ', billing_email: null });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, status, billing_domain, tax_id, billing_email FROM accounts ORDER BY id'),
    [
      { id: 1, status: 'active', billing_domain: null, tax_id: null, billing_email: null },
      { id: 2, status: 'active', billing_domain: null, tax_id: null, billing_email: null },
      { id: 3, status: 'active', billing_domain: null, tax_id: null, billing_email: null },
      { id: 4, status: 'active', billing_domain: null, tax_id: null, billing_email: 'a@b.example' },
      { id: 5, status: 'active', billing_domain: null, tax_id: null, billing_email: null },
    ],
  );
});

test('suspended account keeps the merged account suspended', () => {
  const db = before();
  // Active enterprise winner + suspended free duplicate -> kept is enterprise, becomes suspended.
  addAccount(db, { id: 1, plan: 'enterprise', status: 'active', billing_domain: 'oak.example' });
  addAccount(db, { id: 2, plan: 'free', status: 'suspended', billing_domain: 'OAK.example' });
  // Suspended enterprise winner + active free duplicate -> stays enterprise, stays suspended.
  addAccount(db, { id: 3, plan: 'enterprise', status: 'suspended', tax_id: 'US-1' });
  addAccount(db, { id: 4, plan: 'free', status: 'active', tax_id: 'us1' });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, plan, status, merged_into FROM accounts ORDER BY id'),
    [
      { id: 1, plan: 'enterprise', status: 'suspended', merged_into: null },
      { id: 2, plan: 'free', status: 'merged', merged_into: 1 },
      { id: 3, plan: 'enterprise', status: 'suspended', merged_into: null },
      { id: 4, plan: 'free', status: 'merged', merged_into: 3 },
    ],
  );
});

test('closed accounts are not merged and do not bridge chains', () => {
  const db = before();
  addAccount(db, { id: 1, billing_domain: 'pine.example', tax_id: null });
  addAccount(db, {
    id: 2,
    status: 'closed',
    closed_at: '2025-10-01T00:00:00Z',
    billing_domain: ' Pine.Example. ',
    tax_id: 'de-77',
    billing_email: ' Old@Pine.Example ',
    credit_cents: 999,
  });
  addAccount(db, { id: 3, billing_domain: 'other.example', tax_id: 'DE77' });
  addMember(db, { id: 10, account_id: 2, email: ' KeepCase@Pine.Example ', status: 'removed', is_billing_contact: 1 });

  migrate(db);

  assert.deepEqual(col(db, 'SELECT status FROM accounts ORDER BY id'), ['active', 'closed', 'active']);
  assert.deepEqual(
    all(db, 'SELECT billing_domain, tax_id, billing_email, credit_cents FROM accounts WHERE id = 2'),
    [{ billing_domain: ' Pine.Example. ', tax_id: 'de-77', billing_email: ' Old@Pine.Example ', credit_cents: 999 }],
  );
  assert.deepEqual(col(db, 'SELECT email FROM members WHERE id = 10'), [' KeepCase@Pine.Example ']);
});

test('already-merged accounts do not bridge chains and flatten pointers', () => {
  const db = before();
  addAccount(db, { id: 1, plan: 'enterprise', billing_domain: 'elm.example' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'elm.example' });
  addAccount(db, { id: 3, status: 'merged', merged_into: 2, tax_id: 'BRIDGE-1', credit_cents: 500 });
  addAccount(db, { id: 4, status: 'merged', merged_into: 3, billing_domain: ' Old.Elm. ' });
  // Must NOT be bridged via already-merged account 3.
  addAccount(db, { id: 8, billing_domain: 'separate.example', tax_id: 'BRIDGE-1' });
  // Standalone pre-existing 2-hop chain ending in active account 7.
  addAccount(db, { id: 7, billing_domain: 'maple.example' });
  addAccount(db, { id: 6, status: 'merged', merged_into: 7 });
  addAccount(db, { id: 5, status: 'merged', merged_into: 6 });
  // Pre-existing 2-hop chain ending in closed account 11.
  addAccount(db, { id: 11, status: 'closed', closed_at: '2025-09-01T00:00:00Z' });
  addAccount(db, { id: 10, status: 'merged', merged_into: 11 });
  addAccount(db, { id: 9, status: 'merged', merged_into: 10 });

  db.exec(`
    INSERT INTO account_merges (id, source_id, target_id, merged_by, merged_at)
    VALUES (100, 3, 2, 'support', '2025-11-01T00:00:00Z'),
           (101, 4, 3, 'support', '2025-10-01T00:00:00Z');
  `);

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, status, merged_into FROM accounts WHERE id IN (1,2,3,4,5,6,7,8,9,10,11) ORDER BY id'),
    [
      { id: 1, status: 'active', merged_into: null },
      { id: 2, status: 'merged', merged_into: 1 },
      { id: 3, status: 'merged', merged_into: 1 },
      { id: 4, status: 'merged', merged_into: 1 },
      { id: 5, status: 'merged', merged_into: 7 },
      { id: 6, status: 'merged', merged_into: 7 },
      { id: 7, status: 'active', merged_into: null },
      { id: 8, status: 'active', merged_into: null },
      { id: 9, status: 'merged', merged_into: 11 },
      { id: 10, status: 'merged', merged_into: 11 },
      { id: 11, status: 'closed', merged_into: null },
    ],
  );
  // Pre-existing account_merges rows stay untouched; credit from already-merged 3 is NOT added to 1.
  assert.deepEqual(col(db, 'SELECT credit_cents FROM accounts WHERE id = 1'), [0]);
  assert.deepEqual(col(db, 'SELECT billing_domain FROM accounts WHERE id = 4'), [' Old.Elm. ']);
  const merges = all(db, 'SELECT source_id, target_id, merged_by, merged_at FROM account_merges ORDER BY source_id');
  assert.equal(merges.length, 3);
  assert.equal(merges[0].source_id, 2);
  assert.equal(merges[0].target_id, 1);
  assert.equal(merges[0].merged_by, '005_merge_accounts');
  assert.ok(isUtcIsoTimestamp(merges[0].merged_at), `expected UTC ISO-8601, got ${merges[0].merged_at}`);
  assert.deepEqual(merges[1], { source_id: 3, target_id: 2, merged_by: 'support', merged_at: '2025-11-01T00:00:00Z' });
  assert.deepEqual(merges[2], { source_id: 4, target_id: 3, merged_by: 'support', merged_at: '2025-10-01T00:00:00Z' });
});

test('kept account fills missing fields, sums credit, and keeps date span', () => {
  const db = before();
  // Higher-ranked accounts intentionally have higher IDs so rank-by-id cannot pass.
  // Rank 1: id=10 (enterprise), missing domain and billing_email.
  addAccount(db, {
    id: 10, name: 'Kept Name', plan: 'enterprise',
    billing_domain: null, tax_id: 'gb-100', billing_email: '   ',
    credit_cents: 1000, created_at: '2025-06-01T00:00:00Z', updated_at: '2025-08-01T00:00:00Z',
  });
  // Rank 2: id=3 (team, later created_at than id=2), has domain, blank email, negative credit.
  addAccount(db, {
    id: 3, name: 'Dup 3', plan: 'team',
    billing_domain: '  Rowan-EU.Example. ', tax_id: 'GB 100', billing_email: '',
    credit_cents: -250, created_at: '2025-01-01T00:00:00Z', updated_at: '2025-07-01T00:00:00Z',
  });
  // Rank 3: id=2 (free, earlier created_at than id=1), must beat id=1 for billing_email.
  addAccount(db, {
    id: 2, name: 'Dup 2', plan: 'free',
    billing_domain: 'rowan-us.example', tax_id: 'GB100', billing_email: ' Ap@Rowan.Example ',
    credit_cents: 400, created_at: '2024-03-01T00:00:00Z', updated_at: '2026-02-15T12:00:00Z',
  });
  // Rank 4: id=1 (free, later created_at than id=2), lowest ID in the group.
  addAccount(db, {
    id: 1, name: 'Dup 1', plan: 'free',
    billing_domain: 'rowan-ap.example', tax_id: 'GB-100', billing_email: 'other@rowan.example',
    credit_cents: -50, created_at: '2025-02-01T00:00:00Z', updated_at: '2025-03-01T00:00:00Z',
  });

  // Second group matches on domain and tests secondary rank for tax_id with inverted IDs.
  addAccount(db, { id: 20, plan: 'enterprise', billing_domain: 'larch.example', tax_id: '  -- ', created_at: '2025-08-01T00:00:00Z' });
  addAccount(db, { id: 21, plan: 'free', billing_domain: 'larch.example', tax_id: 'fr-300', created_at: '2024-01-01T00:00:00Z' });
  addAccount(db, { id: 23, plan: 'team', billing_domain: 'larch.example', tax_id: ' de - 200 ', created_at: '2025-05-01T00:00:00Z' });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, name, plan, billing_domain, tax_id, billing_email, credit_cents, created_at, updated_at, status, merged_into FROM accounts WHERE id <= 10 ORDER BY id'),
    [
      {
        id: 1, name: 'Dup 1', plan: 'free',
        billing_domain: 'rowan-ap.example', tax_id: 'GB-100', billing_email: 'other@rowan.example',
        credit_cents: -50, created_at: '2025-02-01T00:00:00Z', updated_at: '2025-03-01T00:00:00Z',
        status: 'merged', merged_into: 10,
      },
      {
        id: 2, name: 'Dup 2', plan: 'free',
        billing_domain: 'rowan-us.example', tax_id: 'GB100', billing_email: ' Ap@Rowan.Example ',
        credit_cents: 400, created_at: '2024-03-01T00:00:00Z', updated_at: '2026-02-15T12:00:00Z',
        status: 'merged', merged_into: 10,
      },
      {
        id: 3, name: 'Dup 3', plan: 'team',
        billing_domain: '  Rowan-EU.Example. ', tax_id: 'GB 100', billing_email: '',
        credit_cents: -250, created_at: '2025-01-01T00:00:00Z', updated_at: '2025-07-01T00:00:00Z',
        status: 'merged', merged_into: 10,
      },
      {
        id: 10, name: 'Kept Name', plan: 'enterprise',
        billing_domain: 'rowan-eu.example', tax_id: 'GB100', billing_email: 'ap@rowan.example',
        credit_cents: 1100, created_at: '2024-03-01T00:00:00Z', updated_at: '2026-02-15T12:00:00Z',
        status: 'active', merged_into: null,
      },
    ],
  );
  assert.deepEqual(
    all(db, 'SELECT id, tax_id, status, merged_into FROM accounts WHERE id = 20'),
    [{ id: 20, tax_id: 'DE200', status: 'active', merged_into: null }],
  );
});

test('parent links follow merges and never point to self', () => {
  const db = before();
  addAccount(db, { id: 99, billing_domain: 'holdco.example' });
  // Group A: 1 (kept) had parent=2 (same group -> NULL); 3 had parent=99 (must NOT be inherited).
  addAccount(db, { id: 1, plan: 'team', billing_domain: 'a.example' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'a.example', parent_account_id: 99 });
  addAccount(db, { id: 3, plan: 'free', billing_domain: 'a.example', parent_account_id: 99 });
  db.exec('UPDATE accounts SET parent_account_id = 2 WHERE id = 1');
  // Group B: 10 (kept) had parent=NULL; 11 had parent=99 (must NOT be inherited).
  addAccount(db, { id: 10, plan: 'team', billing_domain: 'b.example', parent_account_id: null });
  addAccount(db, { id: 11, plan: 'free', billing_domain: 'b.example', parent_account_id: 99 });
  // Group C: 20 (kept) had parent=11 (dup in Group B -> repoint to 10).
  addAccount(db, { id: 20, plan: 'team', billing_domain: 'c.example', parent_account_id: 11 });
  // Pre-existing merged account 30 -> 2 (which merges into 1).
  addAccount(db, { id: 30, status: 'merged', merged_into: 2, parent_account_id: 11 });
  // Unrelated live 40 points to 30; closed 41 points to 2.
  addAccount(db, { id: 40, billing_domain: 'child.example', parent_account_id: 30 });
  addAccount(db, { id: 41, status: 'closed', closed_at: '2025-12-01T00:00:00Z', parent_account_id: 2 });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, parent_account_id AS p FROM accounts WHERE id IN (1,2,10,11,20,30,40,41) ORDER BY id'),
    [
      { id: 1, p: null },
      { id: 2, p: 99 },
      { id: 10, p: null },
      { id: 11, p: 99 },
      { id: 20, p: 10 },
      { id: 30, p: 11 },
      { id: 40, p: 1 },
      { id: 41, p: 1 },
    ],
  );
});

test('members collapse by email without letting lower statuses raise roles', () => {
  const db = before();
  addAccount(db, { id: 1, plan: 'enterprise', billing_domain: 'willow.example' });
  addAccount(db, { id: 2, plan: 'team', billing_domain: 'willow.example' });
  addAccount(db, { id: 3, plan: 'free', billing_domain: 'willow.example' });

  // ann: active viewer on 1 (id 10) + removed owner on 2 (id 20, earlier date) -> active viewer, id 10, earlier date.
  addMember(db, { id: 10, account_id: 1, email: ' Ann@Willow.Example ', status: 'active', role: 'viewer', joined_at: '2025-05-01T00:00:00Z' });
  addMember(db, { id: 20, account_id: 2, email: 'ann@willow.example', status: 'removed', role: 'owner', joined_at: '2024-01-01T00:00:00Z' });

  // bob: active member on 1 (id 11) + invited admin on 2 (id 21) -> active member, id 11.
  addMember(db, { id: 11, account_id: 1, email: 'bob@willow.example', status: 'active', role: 'member', joined_at: '2025-03-01T00:00:00Z' });
  addMember(db, { id: 21, account_id: 2, email: 'BOB@willow.example', status: 'invited', role: 'admin', joined_at: '2025-04-01T00:00:00Z' });

  // cara: active member on 1 (id 12, early) + active admin on 2 (id 22, late) -> active admin, id 12, early date.
  addMember(db, { id: 12, account_id: 1, email: 'cara@willow.example', status: 'active', role: 'member', joined_at: '2025-01-01T00:00:00Z' });
  addMember(db, { id: 22, account_id: 2, email: 'cara@willow.example', status: 'active', role: 'admin', joined_at: '2025-09-01T00:00:00Z' });

  // dan: not on 1; invited viewer on 2 (id 30, later) + removed owner on 3 (id 25, earlier) -> invited viewer, id 25 (lowest id), earlier date.
  addMember(db, { id: 30, account_id: 2, email: 'dan@willow.example', status: 'invited', role: 'viewer', joined_at: '2025-06-01T00:00:00Z' });
  addMember(db, { id: 25, account_id: 3, email: 'DAN@willow.example', status: 'removed', role: 'owner', joined_at: '2025-02-01T00:00:00Z' });

  // eve: two removed rows -> removed, highest role (admin).
  addMember(db, { id: 13, account_id: 1, email: 'eve@willow.example', status: 'removed', role: 'viewer', joined_at: '2025-04-01T00:00:00Z' });
  addMember(db, { id: 23, account_id: 2, email: 'eve@willow.example', status: 'removed', role: 'admin', joined_at: '2025-05-01T00:00:00Z' });

  // fay: unique to dup 2, mixed case -> moves and gets cleaned.
  addMember(db, { id: 24, account_id: 2, email: ' Fay@Willow.Example ', status: 'active', role: 'member', joined_at: '2025-07-01T00:00:00Z' });

  // Standalone account's member email is also cleaned.
  addAccount(db, { id: 9, billing_domain: 'solo.example' });
  addMember(db, { id: 90, account_id: 9, email: ' Solo@Solo.Example ' });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, account_id, email, status, role, joined_at FROM members ORDER BY id'),
    [
      { id: 10, account_id: 1, email: 'ann@willow.example', status: 'active', role: 'viewer', joined_at: '2024-01-01T00:00:00Z' },
      { id: 11, account_id: 1, email: 'bob@willow.example', status: 'active', role: 'member', joined_at: '2025-03-01T00:00:00Z' },
      { id: 12, account_id: 1, email: 'cara@willow.example', status: 'active', role: 'admin', joined_at: '2025-01-01T00:00:00Z' },
      { id: 13, account_id: 1, email: 'eve@willow.example', status: 'removed', role: 'admin', joined_at: '2025-04-01T00:00:00Z' },
      { id: 24, account_id: 1, email: 'fay@willow.example', status: 'active', role: 'member', joined_at: '2025-07-01T00:00:00Z' },
      { id: 25, account_id: 1, email: 'dan@willow.example', status: 'invited', role: 'viewer', joined_at: '2025-02-01T00:00:00Z' },
      { id: 90, account_id: 9, email: 'solo@solo.example', status: 'active', role: 'member', joined_at: '2026-01-01T00:00:00Z' },
    ],
  );
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('member references are repointed before duplicate rows are removed', () => {
  const db = before();
  addAccount(db, { id: 1, plan: 'team', billing_domain: 'ash.example' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'ash.example' });
  addAccount(db, { id: 3, status: 'merged', merged_into: 2 });
  addAccount(db, { id: 4, status: 'closed', closed_at: '2025-08-01T00:00:00Z' });

  addMember(db, { id: 10, account_id: 1, email: 'ann@ash.example', role: 'owner' });
  addMember(db, { id: 20, account_id: 2, email: 'ann@ash.example', role: 'member', invited_by: 10 });
  // Cross-reference so collapsing 20 -> 10 turns 10.invited_by into NULL (self-ref).
  db.exec('UPDATE members SET invited_by = 20 WHERE id = 10');
  // Unique member on 2 invited by 20 -> repointed to 10.
  addMember(db, { id: 21, account_id: 2, email: 'bob@ash.example', invited_by: 20 });
  // Member on closed account 4 invited by 20 -> repointed to 10.
  addMember(db, { id: 40, account_id: 4, email: 'ext@ash.example', invited_by: 20 });
  // Duplicate member where surviving row 12 has its own invited_by=NULL and removed row 22 had invited_by=21 -> keeps NULL.
  addMember(db, { id: 12, account_id: 1, email: 'cara@ash.example', invited_by: null });
  addMember(db, { id: 22, account_id: 2, email: 'cara@ash.example', invited_by: 21 });

  db.exec(`
    INSERT INTO api_keys (id, account_id, label, token_hash, created_by, revoked_at)
    VALUES (1, 1, 'main', 'h1', 10, NULL),
           (2, 2, 'ci', 'h2', 20, NULL),
           (3, 2, 'old', 'h3', 20, '2025-09-01T00:00:00Z'),
           (4, 4, 'closed-key', 'h4', 20, NULL);
    INSERT INTO audit_events (id, account_id, actor_member_id, kind, detail, created_at)
    VALUES (1, 2, 20, 'login', 'ok', '2025-06-01T00:00:00Z'),
           (2, 3, 20, 'export', 'csv', '2025-05-01T00:00:00Z'),
           (3, 2, NULL, 'system', 'cron', '2025-07-01T00:00:00Z');
  `);

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, account_id, invited_by FROM members ORDER BY id'),
    [
      { id: 10, account_id: 1, invited_by: null },
      { id: 12, account_id: 1, invited_by: null },
      { id: 21, account_id: 1, invited_by: 10 },
      { id: 40, account_id: 4, invited_by: 10 },
    ],
  );
  assert.deepEqual(
    all(db, 'SELECT id, account_id, label, token_hash, created_by, revoked_at FROM api_keys ORDER BY id'),
    [
      { id: 1, account_id: 1, label: 'main', token_hash: 'h1', created_by: 10, revoked_at: null },
      { id: 2, account_id: 1, label: 'ci', token_hash: 'h2', created_by: 10, revoked_at: null },
      { id: 3, account_id: 1, label: 'old', token_hash: 'h3', created_by: 10, revoked_at: '2025-09-01T00:00:00Z' },
      { id: 4, account_id: 4, label: 'closed-key', token_hash: 'h4', created_by: 10, revoked_at: null },
    ],
  );
  assert.deepEqual(
    all(db, 'SELECT id, actor_member_id FROM audit_events ORDER BY id'),
    [
      { id: 1, actor_member_id: 10 },
      { id: 2, actor_member_id: 10 },
      { id: 3, actor_member_id: null },
    ],
  );
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('billing contact picks the highest-ranked active contact', () => {
  const db = before();
  // Group 1: kept has removed contact (bob), dup 2 has active contact (ann, whose surviving row is id 10 on kept!).
  addAccount(db, { id: 1, plan: 'enterprise', billing_domain: 'g1.example' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'g1.example' });
  addMember(db, { id: 10, account_id: 1, email: 'ann@g1.example', status: 'active', is_billing_contact: 0 });
  addMember(db, { id: 11, account_id: 1, email: 'bob@g1.example', status: 'removed', is_billing_contact: 1 });
  addMember(db, { id: 20, account_id: 2, email: 'ann@g1.example', status: 'active', is_billing_contact: 1 });

  // Group 2: kept has no contact; higher-ranked dup has higher id than lower-ranked dups.
  // Ranks: 3 (ent) > 6 (team 2025-02) > 7 (team 2025-02) > 5 (team 2025-06) > 4 (free 2025-01).
  addAccount(db, { id: 3, plan: 'enterprise', billing_domain: 'g2.example', created_at: '2025-09-01T00:00:00Z' });
  addAccount(db, { id: 4, plan: 'free', billing_domain: 'g2.example', created_at: '2025-01-01T00:00:00Z' });
  addAccount(db, { id: 5, plan: 'team', billing_domain: 'g2.example', created_at: '2025-06-01T00:00:00Z' });
  addAccount(db, { id: 6, plan: 'team', billing_domain: 'g2.example', created_at: '2025-02-01T00:00:00Z' });
  addAccount(db, { id: 7, plan: 'team', billing_domain: 'g2.example', created_at: '2025-02-01T00:00:00Z' });
  addMember(db, { id: 30, account_id: 3, email: 'c@g2.example', status: 'active', is_billing_contact: 0 });
  addMember(db, { id: 40, account_id: 4, email: 'd@g2.example', status: 'active', is_billing_contact: 1 });
  addMember(db, { id: 50, account_id: 5, email: 'e@g2.example', status: 'active', is_billing_contact: 1 });
  addMember(db, { id: 60, account_id: 6, email: 'e2@g2.example', status: 'active', is_billing_contact: 1 });
  addMember(db, { id: 70, account_id: 7, email: 'e3@g2.example', status: 'active', is_billing_contact: 1 });

  // Group 3: kept has invited contact, dup 9 has removed contact -> nobody ends up billing contact.
  addAccount(db, { id: 8, plan: 'team', billing_domain: 'g3.example' });
  addAccount(db, { id: 9, plan: 'free', billing_domain: 'g3.example' });
  addMember(db, { id: 80, account_id: 8, email: 'f@g3.example', status: 'invited', is_billing_contact: 1 });
  addMember(db, { id: 90, account_id: 9, email: 'f@g3.example', status: 'active', is_billing_contact: 0 });
  addMember(db, { id: 91, account_id: 9, email: 'g@g3.example', status: 'removed', is_billing_contact: 1 });

  // Standalone account with removed contact stays untouched.
  addAccount(db, { id: 10, billing_domain: 'g4.example' });
  addMember(db, { id: 100, account_id: 10, email: 'h@g4.example', status: 'removed', is_billing_contact: 1 });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, account_id, is_billing_contact AS bc FROM members WHERE is_billing_contact = 1 ORDER BY id'),
    [
      { id: 10, account_id: 1, bc: 1 },
      { id: 60, account_id: 3, bc: 1 },
      { id: 100, account_id: 10, bc: 1 },
    ],
  );
  assert.deepEqual(col(db, 'SELECT is_billing_contact FROM members WHERE id = 80'), [0]);
});

test('invoices move, rename collisions deterministically, and keep history', () => {
  const db = before();
  // Ranks: 1 (ent) > 4 (team 2025-02) > 5 (team 2025-02) > 3 (team 2025-06) > 2 (free 2025-01).
  addAccount(db, { id: 1, plan: 'enterprise', billing_domain: 'inv.example', created_at: '2025-09-01T00:00:00Z' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'inv.example', created_at: '2025-01-01T00:00:00Z' });
  addAccount(db, { id: 3, plan: 'team', billing_domain: 'inv.example', created_at: '2025-06-01T00:00:00Z' });
  addAccount(db, { id: 4, plan: 'team', billing_domain: 'inv.example', created_at: '2025-02-01T00:00:00Z' });
  addAccount(db, { id: 5, plan: 'team', billing_domain: 'inv.example', created_at: '2025-02-01T00:00:00Z' });

  // 3-way collision on INV-001.
  addInvoice(db, { id: 101, account_id: 1, invoice_number: 'INV-001', status: 'paid', total_cents: 500 });
  addInvoice(db, { id: 102, account_id: 2, invoice_number: 'INV-001', status: 'open', total_cents: 700 });
  addInvoice(db, { id: 103, account_id: 3, invoice_number: 'INV-001', status: 'void', total_cents: 200 });
  // 4-way collision among duplicates (kept lacks INV-002): dup 4 (rank 2) keeps it despite higher id than 2 and 3.
  addInvoice(db, { id: 104, account_id: 2, invoice_number: 'INV-002', status: 'draft', total_cents: 300 });
  addInvoice(db, { id: 105, account_id: 3, invoice_number: 'INV-002', status: 'open', total_cents: 400 });
  addInvoice(db, { id: 106, account_id: 4, invoice_number: 'INV-002', status: 'open', total_cents: 450 });
  addInvoice(db, { id: 107, account_id: 5, invoice_number: 'INV-002', status: 'draft', total_cents: 350 });
  // Unique invoice on dup 2 keeps its number, still logged in invoice_history.
  addInvoice(db, { id: 108, account_id: 2, invoice_number: 'INV-009', status: 'paid', total_cents: 900 });

  db.exec(`
    INSERT INTO invoice_payments (id, invoice_id, amount_cents, paid_at) VALUES (1, 102, 100, '2026-02-01T00:00:00Z');
    INSERT INTO invoice_history (id, invoice_id, old_account_id, new_account_id, old_invoice_number, new_invoice_number, moved_at)
    VALUES (50, 102, 3, 2, 'OLD-1', 'INV-001', '2025-12-01T00:00:00Z');
  `);

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, account_id, invoice_number, status, total_cents FROM invoices ORDER BY id'),
    [
      { id: 101, account_id: 1, invoice_number: 'INV-001', status: 'paid', total_cents: 500 },
      { id: 102, account_id: 1, invoice_number: 'INV-001-A2', status: 'open', total_cents: 700 },
      { id: 103, account_id: 1, invoice_number: 'INV-001-A3', status: 'void', total_cents: 200 },
      { id: 104, account_id: 1, invoice_number: 'INV-002-A2', status: 'draft', total_cents: 300 },
      { id: 105, account_id: 1, invoice_number: 'INV-002-A3', status: 'open', total_cents: 400 },
      { id: 106, account_id: 1, invoice_number: 'INV-002', status: 'open', total_cents: 450 },
      { id: 107, account_id: 1, invoice_number: 'INV-002-A5', status: 'draft', total_cents: 350 },
      { id: 108, account_id: 1, invoice_number: 'INV-009', status: 'paid', total_cents: 900 },
    ],
  );
  assert.deepEqual(all(db, 'SELECT invoice_id, amount_cents FROM invoice_payments'), [{ invoice_id: 102, amount_cents: 100 }]);
  const history = all(
    db,
    'SELECT invoice_id, old_account_id, new_account_id, old_invoice_number, new_invoice_number, moved_at FROM invoice_history ORDER BY invoice_id, old_account_id',
  );
  assert.equal(history.length, 8);
  for (const h of history) {
    assert.ok(isUtcIsoTimestamp(h.moved_at), `expected UTC ISO-8601, got ${h.moved_at}`);
  }
  const strip = ({ moved_at: _, ...rest }: Row) => rest;
  assert.deepEqual(history.map(strip), [
    { invoice_id: 102, old_account_id: 2, new_account_id: 1, old_invoice_number: 'INV-001', new_invoice_number: 'INV-001-A2' },
    { invoice_id: 102, old_account_id: 3, new_account_id: 2, old_invoice_number: 'OLD-1', new_invoice_number: 'INV-001' },
    { invoice_id: 103, old_account_id: 3, new_account_id: 1, old_invoice_number: 'INV-001', new_invoice_number: 'INV-001-A3' },
    { invoice_id: 104, old_account_id: 2, new_account_id: 1, old_invoice_number: 'INV-002', new_invoice_number: 'INV-002-A2' },
    { invoice_id: 105, old_account_id: 3, new_account_id: 1, old_invoice_number: 'INV-002', new_invoice_number: 'INV-002-A3' },
    { invoice_id: 106, old_account_id: 4, new_account_id: 1, old_invoice_number: 'INV-002', new_invoice_number: 'INV-002' },
    { invoice_id: 107, old_account_id: 5, new_account_id: 1, old_invoice_number: 'INV-002', new_invoice_number: 'INV-002-A5' },
    { invoice_id: 108, old_account_id: 2, new_account_id: 1, old_invoice_number: 'INV-009', new_invoice_number: 'INV-009' },
  ]);
});

test('invoice renaming avoids secondary collisions with existing numbers', () => {
  const db = before();
  // Case A: kept already has INV-1 and INV-1-A2; dup 2 has INV-1 (id 10).
  addAccount(db, { id: 1, plan: 'team', billing_domain: 'sa.example' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'sa.example' });
  addInvoice(db, { id: 1, account_id: 1, invoice_number: 'INV-1' });
  addInvoice(db, { id: 2, account_id: 1, invoice_number: 'INV-1-A2' });
  addInvoice(db, { id: 10, account_id: 2, invoice_number: 'INV-1' });

  // Case B: kept has INV-1; dup 4 has BOTH INV-1 (id 20) and INV-1-A4 (id 21).
  addAccount(db, { id: 3, plan: 'team', billing_domain: 'sb.example' });
  addAccount(db, { id: 4, plan: 'free', billing_domain: 'sb.example' });
  addInvoice(db, { id: 19, account_id: 3, invoice_number: 'INV-1' });
  addInvoice(db, { id: 20, account_id: 4, invoice_number: 'INV-1' });
  addInvoice(db, { id: 21, account_id: 4, invoice_number: 'INV-1-A4' });

  // Case C: kept 5 has INV-1; dup 6 has INV-1 (id 30); dup 7 has INV-1-A6 (id 31).
  addAccount(db, { id: 5, plan: 'enterprise', billing_domain: 'sc.example' });
  addAccount(db, { id: 6, plan: 'team', billing_domain: 'sc.example' });
  addAccount(db, { id: 7, plan: 'free', billing_domain: 'sc.example' });
  addInvoice(db, { id: 29, account_id: 5, invoice_number: 'INV-1' });
  addInvoice(db, { id: 30, account_id: 6, invoice_number: 'INV-1' });
  addInvoice(db, { id: 31, account_id: 7, invoice_number: 'INV-1-A6' });

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, account_id, invoice_number FROM invoices WHERE id IN (10,20,21,30,31) ORDER BY id'),
    [
      { id: 10, account_id: 1, invoice_number: 'INV-1-A2-10' },
      { id: 20, account_id: 3, invoice_number: 'INV-1-A4-20' },
      { id: 21, account_id: 3, invoice_number: 'INV-1-A4' },
      { id: 30, account_id: 5, invoice_number: 'INV-1-A6-30' },
      { id: 31, account_id: 5, invoice_number: 'INV-1-A6' },
    ],
  );
});

test('settings keep locked rows first, then latest date, and archive losers', () => {
  const db = before();
  // Ranks: 1 (ent) > 4 (team 2025-02) > 5 (team 2025-02) > 3 (team 2025-06) > 2 (free 2025-01).
  addAccount(db, { id: 1, plan: 'enterprise', billing_domain: 'set.example', created_at: '2025-09-01T00:00:00Z' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'set.example', created_at: '2025-01-01T00:00:00Z' });
  addAccount(db, { id: 3, plan: 'team', billing_domain: 'set.example', created_at: '2025-06-01T00:00:00Z' });
  addAccount(db, { id: 4, plan: 'team', billing_domain: 'set.example', created_at: '2025-02-01T00:00:00Z' });
  addAccount(db, { id: 5, plan: 'team', billing_domain: 'set.example', created_at: '2025-02-01T00:00:00Z' });

  db.exec(`
    INSERT INTO account_settings (account_id, key, value, updated_at, locked) VALUES
      -- unlocked: newer dup 3 beats older kept 1; kept's old row is archived.
      (1, 'tz', 'UTC', '2025-01-01T00:00:00Z', 0),
      (3, 'tz', 'Europe/Berlin', '2026-01-01T00:00:00Z', 0),
      -- unlocked tie with identical value: higher-ranked kept 1 wins; dup 3 still archived.
      (1, 'currency', 'EUR', '2025-05-01T00:00:00Z', 0),
      (3, 'currency', 'EUR', '2025-05-01T00:00:00Z', 0),
      -- unlocked tie among duplicates only (kept lacks key): dup 4 (rank 2) wins despite higher id than 2 and 3.
      (2, 'region', 'us', '2025-05-01T00:00:00Z', 0),
      (3, 'region', 'ap', '2025-05-01T00:00:00Z', 0),
      (4, 'region', 'eu', '2025-05-01T00:00:00Z', 0),
      (5, 'region', 'uk', '2025-05-01T00:00:00Z', 0),
      -- locked older dup 2 beats unlocked newer kept 1.
      (1, 'sso', 'off', '2026-02-01T00:00:00Z', 0),
      (2, 'sso', 'required', '2024-06-01T00:00:00Z', 1),
      -- two locked rows: latest updated_at wins (dup 3 beats kept 1).
      (1, 'retention', '90', '2025-01-01T00:00:00Z', 1),
      (3, 'retention', '365', '2025-09-01T00:00:00Z', 1),
      -- unique to dup 3: moves without archiving.
      (3, 'locale', 'de', '2025-03-01T00:00:00Z', 0);
  `);

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT account_id, key, value, updated_at, locked FROM account_settings ORDER BY account_id, key'),
    [
      { account_id: 1, key: 'currency', value: 'EUR', updated_at: '2025-05-01T00:00:00Z', locked: 0 },
      { account_id: 1, key: 'locale', value: 'de', updated_at: '2025-03-01T00:00:00Z', locked: 0 },
      { account_id: 1, key: 'region', value: 'eu', updated_at: '2025-05-01T00:00:00Z', locked: 0 },
      { account_id: 1, key: 'retention', value: '365', updated_at: '2025-09-01T00:00:00Z', locked: 1 },
      { account_id: 1, key: 'sso', value: 'required', updated_at: '2024-06-01T00:00:00Z', locked: 1 },
      { account_id: 1, key: 'tz', value: 'Europe/Berlin', updated_at: '2026-01-01T00:00:00Z', locked: 0 },
    ],
  );
  const hist = all(
    db,
    'SELECT kept_account_id, source_account_id, key, value, updated_at, locked, archived_at FROM setting_history ORDER BY key, source_account_id',
  );
  for (const h of hist) {
    assert.ok(isUtcIsoTimestamp(h.archived_at), `expected UTC ISO-8601, got ${h.archived_at}`);
  }
  assert.deepEqual(
    hist.map(({ archived_at: _, ...rest }) => rest),
    [
      { kept_account_id: 1, source_account_id: 3, key: 'currency', value: 'EUR', updated_at: '2025-05-01T00:00:00Z', locked: 0 },
      { kept_account_id: 1, source_account_id: 2, key: 'region', value: 'us', updated_at: '2025-05-01T00:00:00Z', locked: 0 },
      { kept_account_id: 1, source_account_id: 3, key: 'region', value: 'ap', updated_at: '2025-05-01T00:00:00Z', locked: 0 },
      { kept_account_id: 1, source_account_id: 5, key: 'region', value: 'uk', updated_at: '2025-05-01T00:00:00Z', locked: 0 },
      { kept_account_id: 1, source_account_id: 1, key: 'retention', value: '90', updated_at: '2025-01-01T00:00:00Z', locked: 1 },
      { kept_account_id: 1, source_account_id: 1, key: 'sso', value: 'off', updated_at: '2026-02-01T00:00:00Z', locked: 0 },
      { kept_account_id: 1, source_account_id: 1, key: 'tz', value: 'UTC', updated_at: '2025-01-01T00:00:00Z', locked: 0 },
    ],
  );
});

test('audit events keep their original account and text', () => {
  const db = before();
  addAccount(db, { id: 1, plan: 'team', billing_domain: 'aud.example' });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'aud.example' });
  addMember(db, { id: 10, account_id: 1, email: 'a@aud.example' });
  addMember(db, { id: 20, account_id: 2, email: 'a@aud.example' });
  db.exec(`
    INSERT INTO audit_events (id, account_id, actor_member_id, kind, detail, created_at)
    VALUES (1, 1, 10, 'plan.change', 'to team', '2025-01-01T00:00:00Z'),
           (2, 2, 20, 'invoice.paid', 'INV-001', '2025-02-02T00:00:00Z'),
           (3, 2, NULL, 'account.created', 'signup', '2025-01-01T00:00:00Z');
  `);

  migrate(db);

  assert.deepEqual(
    all(db, 'SELECT id, account_id, actor_member_id, kind, detail, created_at FROM audit_events ORDER BY id'),
    [
      { id: 1, account_id: 1, actor_member_id: 10, kind: 'plan.change', detail: 'to team', created_at: '2025-01-01T00:00:00Z' },
      { id: 2, account_id: 2, actor_member_id: 10, kind: 'invoice.paid', detail: 'INV-001', created_at: '2025-02-02T00:00:00Z' },
      { id: 3, account_id: 2, actor_member_id: null, kind: 'account.created', detail: 'signup', created_at: '2025-01-01T00:00:00Z' },
    ],
  );
});

test('running the migration twice changes nothing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.db');
  const db = before(file);

  addAccount(db, { id: 1, plan: 'enterprise', billing_domain: 'Idem.Example.', credit_cents: 100 });
  addAccount(db, { id: 2, plan: 'free', billing_domain: 'idem.example', tax_id: 'de-1', credit_cents: 250 });
  addAccount(db, { id: 3, status: 'merged', merged_into: 2 });
  addMember(db, { id: 10, account_id: 1, email: 'a@idem.example', is_billing_contact: 1 });
  addMember(db, { id: 20, account_id: 2, email: 'A@idem.example' });
  addInvoice(db, { id: 100, account_id: 1, invoice_number: 'INV-1' });
  addInvoice(db, { id: 101, account_id: 2, invoice_number: 'INV-1' });
  db.exec(`
    INSERT INTO account_settings VALUES (1, 'k', 'v1', '2025-01-01', 0), (2, 'k', 'v2', '2026-01-01', 0);
    INSERT INTO api_keys VALUES (1, 2, 'k', 'h1', 20, NULL);
    INSERT INTO audit_events VALUES (1, 2, 20, 'ev', 'd', '2025-01-01');
  `);

  migrate(db);
  assert.deepEqual(col(db, "SELECT name FROM sqlite_temp_master WHERE type = 'table'"), []);

  // Freeze generated timestamps so an overwrite within the same second is still detected.
  db.exec(`
    UPDATE account_merges SET merged_at = '2026-01-15T12:00:00Z';
    UPDATE invoice_history SET moved_at = '2026-01-15T12:00:00Z';
    UPDATE setting_history SET archived_at = '2026-01-15T12:00:00Z';
  `);
  const first = snapshot(db);

  // Re-run directly on the same connection.
  runMigration005Directly(db);
  assert.deepEqual(col(db, "SELECT name FROM sqlite_temp_master WHERE type = 'table'"), []);
  assert.deepEqual(snapshot(db), first);
  db.close();

  // Re-run directly on a fresh connection.
  const reopened = new DatabaseSync(file);
  runMigration005Directly(reopened);
  assert.deepEqual(snapshot(reopened), first);
  assert.deepEqual(all(reopened, 'PRAGMA foreign_key_check'), []);
  reopened.close();
});

test('database refuses duplicate live domains and tax IDs', () => {
  const db = openDatabase();
  const ins = db.prepare(
    `INSERT INTO accounts (id, name, billing_domain, tax_id, status, merged_into, created_at, updated_at)
     VALUES (?, 'x', ?, ?, ?, ?, '2026-01-01', '2026-01-01')`,
  );
  ins.run(1, 'live.example', 'TAX1', 'active', null);
  ins.run(2, 'susp.example', 'TAX2', 'suspended', null);

  assert.throws(() => ins.run(3, 'live.example', null, 'active', null));
  assert.throws(() => ins.run(4, 'live.example', null, 'suspended', null));
  assert.throws(() => ins.run(5, 'susp.example', null, 'active', null));
  assert.throws(() => ins.run(6, null, 'TAX1', 'active', null));
  assert.throws(() => ins.run(7, null, 'TAX2', 'suspended', null));

  // Closed, merged, and NULL values are allowed.
  ins.run(8, 'live.example', 'TAX1', 'closed', null);
  ins.run(9, 'live.example', 'TAX1', 'closed', null);
  ins.run(10, 'live.example', 'TAX1', 'merged', 1);
  ins.run(11, null, null, 'active', null);
  ins.run(12, null, null, 'suspended', null);
  ins.run(13, 'susp.example', null, 'closed', null);
  ins.run(14, null, 'TAX2', 'closed', null);
  ins.run(15, null, null, 'closed', null);

  // UPDATE must also reject duplicate live keys and reopening conflicting closed rows.
  assert.throws(() => db.exec("UPDATE accounts SET billing_domain = 'live.example' WHERE id = 11"));
  assert.throws(() => db.exec("UPDATE accounts SET billing_domain = 'susp.example' WHERE id = 11"));
  assert.throws(() => db.exec("UPDATE accounts SET billing_domain = 'live.example' WHERE id = 12"));
  assert.throws(() => db.exec("UPDATE accounts SET tax_id = 'TAX1' WHERE id = 11"));
  assert.throws(() => db.exec("UPDATE accounts SET tax_id = 'TAX2' WHERE id = 12"));
  assert.throws(() => db.exec("UPDATE accounts SET status = 'active' WHERE id = 8"));
  assert.throws(() => db.exec("UPDATE accounts SET status = 'suspended' WHERE id = 8"));
  assert.throws(() => db.exec("UPDATE accounts SET status = 'active' WHERE id = 13"));
  assert.throws(() => db.exec("UPDATE accounts SET status = 'suspended' WHERE id = 14"));

  // Non-conflicting updates remain allowed.
  db.exec("UPDATE accounts SET name = 'renamed' WHERE id = 1");
  db.exec("UPDATE accounts SET billing_domain = 'susp.example', tax_id = 'TAX2' WHERE id = 8");
  db.exec("UPDATE accounts SET billing_domain = 'susp.example' WHERE id = 10");
  db.exec("UPDATE accounts SET status = 'active' WHERE id = 15");
  db.exec("UPDATE accounts SET billing_domain = 'fresh.example' WHERE id = 11");
  db.exec('UPDATE accounts SET billing_domain = NULL WHERE id = 11');
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('account writes clean keys and reject conflicts atomically', () => {
  const db = openDatabase();
  const now = '2026-04-01T00:00:00Z';
  const a = accounts.createAccount(db, {
    name: 'Linden',
    billingDomain: '  Linden.Example. ',
    taxId: ' de - 12 34 ',
    billingEmail: ' Billing@Linden.Example ',
    now,
  });
  const stored = accounts.getAccount(db, a);
  assert.equal(stored?.billingDomain, 'linden.example');
  assert.equal(stored?.taxId, 'DE1234');
  assert.equal(stored?.billingEmail, 'billing@linden.example');

  // Conflicts with active account (different formatting).
  assert.throws(
    () => accounts.createAccount(db, { name: 'DupD', billingDomain: 'LINDEN.example..', now }),
    AccountConflictError,
  );
  assert.throws(
    () => accounts.createAccount(db, { name: 'DupT', taxId: 'de1234', now }),
    AccountConflictError,
  );

  // Conflicts with suspended account too.
  db.exec("UPDATE accounts SET status = 'suspended' WHERE id = " + a);
  assert.throws(
    () => accounts.createAccount(db, { name: 'DupS', billingDomain: 'linden.example', now }),
    AccountConflictError,
  );
  assert.throws(
    () => accounts.createAccount(db, { name: 'DupST', taxId: 'de-1234', now }),
    AccountConflictError,
  );

  // Blank values become null and do not conflict.
  const b = accounts.createAccount(db, { name: 'Blank1', billingDomain: '...', taxId: ' -- ', billingEmail: ' ', now });
  const c = accounts.createAccount(db, { name: 'Blank2', billingDomain: '  ', taxId: null, now });
  assert.equal(accounts.getAccount(db, b)?.billingDomain, null);
  assert.equal(accounts.getAccount(db, b)?.taxId, null);
  assert.equal(accounts.getAccount(db, b)?.billingEmail, null);

  // Respelling own key is allowed; omitted fields stay intact; billingEmail is cleaned.
  accounts.updateAccount(db, a, { billingDomain: ' LINDEN.EXAMPLE. ' }, '2026-04-02T00:00:00Z');
  assert.equal(accounts.getAccount(db, a)?.taxId, 'DE1234');
  assert.equal(accounts.getAccount(db, a)?.billingDomain, 'linden.example');
  accounts.updateAccount(
    db,
    a,
    { taxId: ' de - 1234 ', billingEmail: '  Finance@Linden.Example  ' },
    '2026-04-02T00:00:00Z',
  );
  assert.equal(accounts.getAccount(db, a)?.taxId, 'DE1234');
  assert.equal(accounts.getAccount(db, a)?.billingEmail, 'finance@linden.example');

  // Conflict in a multi-field patch changes nothing (taxId and billingDomain, suspended and active).
  accounts.updateAccount(db, b, { billingDomain: 'free.example', billingEmail: 'temp@free.example' }, '2026-04-02T00:00:00Z');
  accounts.updateAccount(db, c, { billingDomain: 'act.example', taxId: 'IT1' }, '2026-04-02T00:00:00Z');
  assert.throws(
    () => accounts.updateAccount(db, b, { name: 'ShouldNotSave', billingDomain: 'new.example', taxId: 'de-1234' }, '2026-04-03T00:00:00Z'),
    AccountConflictError,
  );
  assert.throws(
    () => accounts.updateAccount(db, b, { name: 'ShouldNotSave2', billingDomain: '  LINDEN.Example. ', taxId: 'FR99' }, '2026-04-03T00:00:00Z'),
    AccountConflictError,
  );
  assert.throws(
    () => accounts.updateAccount(db, b, { name: 'ShouldNotSave3', billingDomain: 'ACT.example.' }, '2026-04-03T00:00:00Z'),
    AccountConflictError,
  );
  const bAfter = accounts.getAccount(db, b);
  assert.equal(bAfter?.name, 'Blank1');
  assert.equal(bAfter?.billingDomain, 'free.example');
  assert.equal(bAfter?.taxId, null);
  assert.equal(bAfter?.updatedAt, '2026-04-02T00:00:00Z');

  // Self-parent throws AccountConflictError; missing parent or account throws AccountNotFoundError.
  assert.throws(() => accounts.updateAccount(db, c, { parentAccountId: c }, now), AccountConflictError);
  assert.throws(() => accounts.updateAccount(db, 9999, { name: 'X' }, now), AccountNotFoundError);
  assert.throws(() => accounts.createAccount(db, { name: 'BadP', parentAccountId: 9999, now }), AccountNotFoundError);
  assert.throws(() => accounts.updateAccount(db, c, { name: 'NoChange', parentAccountId: 9999 }, '2026-04-09T00:00:00Z'), AccountNotFoundError);
  assert.equal(accounts.getAccount(db, c)?.name, 'Blank2');

  // Clearing to blank/null works for all cleaned fields.
  accounts.updateAccount(db, b, { billingDomain: ' . ', taxId: ' -- ', billingEmail: '   ' }, '2026-04-04T00:00:00Z');
  assert.equal(accounts.getAccount(db, b)?.billingDomain, null);
  assert.equal(accounts.getAccount(db, b)?.taxId, null);
  assert.equal(accounts.getAccount(db, b)?.billingEmail, null);

  // Updating a closed account stores raw values verbatim without checking uniqueness.
  const d = accounts.createAccount(db, { name: 'ClosedRaw', now });
  accounts.closeAccount(db, d, now);
  accounts.updateAccount(
    db,
    d,
    { billingDomain: '  Raw-Closed.Example. ', taxId: ' zz - 9 ', billingEmail: ' Raw@Closed.Example ' },
    '2026-04-05T00:00:00Z',
  );
  let dStored = accounts.getAccount(db, d);
  assert.equal(dStored?.billingDomain, '  Raw-Closed.Example. ');
  assert.equal(dStored?.taxId, ' zz - 9 ');
  assert.equal(dStored?.billingEmail, ' Raw@Closed.Example ');
  assert.equal(dStored?.updatedAt, '2026-04-05T00:00:00Z');

  accounts.updateAccount(
    db,
    d,
    { billingDomain: 'linden.example', taxId: ' de - 12 34 ', billingEmail: '   ' },
    '2026-04-06T00:00:00Z',
  );
  dStored = accounts.getAccount(db, d);
  assert.equal(dStored?.billingDomain, 'linden.example');
  assert.equal(dStored?.taxId, ' de - 12 34 ');
  assert.equal(dStored?.billingEmail, '   ');

  accounts.updateAccount(
    db,
    d,
    { billingDomain: '  ACT.Example. ', taxId: 'IT1' },
    '2026-04-07T00:00:00Z',
  );
  dStored = accounts.getAccount(db, d);
  assert.equal(dStored?.billingDomain, '  ACT.Example. ');
  assert.equal(dStored?.taxId, 'IT1');
  assert.equal(dStored?.billingEmail, '   ');
  assert.equal(dStored?.updatedAt, '2026-04-07T00:00:00Z');
});

test('reopening checks cleaned keys and merges block writes', () => {
  const db = before();
  addAccount(db, {
    id: 1, status: 'closed', closed_at: '2025-01-01T00:00:00Z',
    billing_domain: '  Reopen.Example. ', tax_id: 'nl-55', billing_email: ' Pay@Reopen.Example ',
    updated_at: '2025-01-01T00:00:00Z',
  });
  addAccount(db, { id: 2, billing_domain: 'other.example', tax_id: 'NL55' });
  addAccount(db, {
    id: 3, status: 'closed', closed_at: '2025-01-01T00:00:00Z',
    billing_domain: ' Free.Example. ', tax_id: 'fr-9', billing_email: '  Billing@Free.Example  ',
  });
  addAccount(db, { id: 4, plan: 'team', billing_domain: 'dup.example' });
  addAccount(db, { id: 5, plan: 'free', billing_domain: 'dup.example' });
  addAccount(db, { id: 6, status: 'suspended', billing_domain: 'susp.example', updated_at: '2026-01-06T00:00:00Z' });
  addAccount(db, {
    id: 7, status: 'closed', closed_at: '2025-01-01T00:00:00Z',
    billing_domain: '  SUSP.Example. ', tax_id: '  es-12 ', billing_email: ' Hold@Susp.Example ',
    updated_at: '2025-01-01T00:00:00Z',
  });
  migrate(db);

  const now = '2026-05-01T00:00:00Z';
  // Closed 1 has free domain, but its cleaned tax_id (NL55) clashes with live 2 -> stays closed and raw.
  assert.throws(() => accounts.reopenAccount(db, 1, now), AccountConflictError);
  const stillClosed = accounts.getAccount(db, 1);
  assert.equal(stillClosed?.status, 'closed');
  assert.equal(stillClosed?.billingDomain, '  Reopen.Example. ');
  assert.equal(stillClosed?.taxId, 'nl-55');
  assert.equal(stillClosed?.billingEmail, ' Pay@Reopen.Example ');
  assert.equal(stillClosed?.updatedAt, '2025-01-01T00:00:00Z');

  // Closed 7 has free tax_id, but its cleaned billing_domain clashes with suspended 6 -> stays closed and raw.
  assert.throws(() => accounts.reopenAccount(db, 7, now), AccountConflictError);
  const stillClosed7 = accounts.getAccount(db, 7);
  assert.equal(stillClosed7?.status, 'closed');
  assert.equal(stillClosed7?.billingDomain, '  SUSP.Example. ');
  assert.equal(stillClosed7?.taxId, '  es-12 ');
  assert.equal(stillClosed7?.billingEmail, ' Hold@Susp.Example ');
  assert.equal(stillClosed7?.updatedAt, '2025-01-01T00:00:00Z');

  // Closing an already closed account is a no-op; reopening an active or suspended account is a no-op.
  accounts.closeAccount(db, 1, '2026-06-01T00:00:00Z');
  assert.equal(accounts.getAccount(db, 1)?.closedAt, '2025-01-01T00:00:00Z');
  accounts.reopenAccount(db, 2, '2026-06-01T00:00:00Z');
  assert.equal(accounts.getAccount(db, 2)?.updatedAt, '2026-01-02T00:00:00Z');
  accounts.reopenAccount(db, 6, '2026-06-01T00:00:00Z');
  assert.equal(accounts.getAccount(db, 6)?.status, 'suspended');
  assert.equal(accounts.getAccount(db, 6)?.updatedAt, '2026-01-06T00:00:00Z');

  // Closed 3 has no conflict -> reopens with cleaned keys and billingEmail.
  accounts.reopenAccount(db, 3, now);
  const reopened = accounts.getAccount(db, 3);
  assert.equal(reopened?.status, 'active');
  assert.equal(reopened?.billingDomain, 'free.example');
  assert.equal(reopened?.taxId, 'FR9');
  assert.equal(reopened?.billingEmail, 'billing@free.example');
  assert.equal(reopened?.closedAt, null);
  assert.equal(reopened?.updatedAt, now);

  // Missing accounts throw AccountNotFoundError.
  assert.throws(() => accounts.closeAccount(db, 9999, now), AccountNotFoundError);
  assert.throws(() => accounts.reopenAccount(db, 9999, now), AccountNotFoundError);

  // Merged account 5 rejects update, close, reopen, and use as parentAccountId.
  assert.throws(() => accounts.updateAccount(db, 5, { name: 'Nope' }, now), AccountMergedError);
  assert.throws(() => accounts.closeAccount(db, 5, now), AccountMergedError);
  assert.throws(() => accounts.reopenAccount(db, 5, now), AccountMergedError);
  assert.throws(() => accounts.createAccount(db, { name: 'Child', parentAccountId: 5, now }), AccountMergedError);
  assert.throws(() => accounts.updateAccount(db, 4, { parentAccountId: 5 }, now), AccountMergedError);
  assert.equal(accounts.getAccount(db, 5)?.name, 'Acct 5');
});

test('lookups and summary follow merges and ignore closed rows', () => {
  const db = before();
  addAccount(db, { id: 1, name: 'Main', plan: 'enterprise', billing_domain: 'main.example', tax_id: 'JP1', credit_cents: 100 });
  addAccount(db, { id: 2, name: 'Dup', plan: 'free', billing_domain: 'main.example', credit_cents: 200 });
  addAccount(db, { id: 3, status: 'merged', merged_into: 2 });
  addAccount(db, { id: 4, status: 'closed', closed_at: '2025-01-01T00:00:00Z', billing_domain: 'gone.example', tax_id: 'GONE1' });
  addAccount(db, { id: 5, status: 'suspended', billing_domain: 'hold.example', tax_id: 'HOLD1' });
  addMember(db, { id: 10, account_id: 1, email: 'a@main.example', status: 'active' });
  addMember(db, { id: 20, account_id: 2, email: 'b@main.example', status: 'active' });
  addMember(db, { id: 21, account_id: 2, email: 'c@main.example', status: 'removed' });
  addInvoice(db, { id: 100, account_id: 2, invoice_number: 'INV-1', status: 'open', total_cents: 450 });
  addInvoice(db, { id: 101, account_id: 1, invoice_number: 'INV-2', status: 'paid', total_cents: 900 });
  migrate(db);

  assert.equal(accounts.findByDomain(db, ' MAIN.example. ')?.id, 1);
  assert.equal(accounts.findByTaxId(db, ' jp - 1 ')?.id, 1);
  assert.equal(accounts.findByDomain(db, 'hold.example')?.id, 5);
  assert.equal(accounts.findByTaxId(db, 'hold-1')?.id, 5);
  assert.equal(accounts.findByDomain(db, 'gone.example'), null);
  assert.equal(accounts.findByTaxId(db, 'GONE1'), null);
  assert.equal(accounts.findByDomain(db, ' ... '), null);
  assert.equal(accounts.findByTaxId(db, ' --- '), null);

  // getAccount returns the raw merged row; resolveAccount follows merged_into (including multi-hop).
  assert.equal(accounts.getAccount(db, 2)?.status, 'merged');
  assert.equal(accounts.resolveAccount(db, 2)?.id, 1);
  assert.equal(accounts.resolveAccount(db, 3)?.id, 1);
  assert.equal(accounts.resolveAccount(db, 9999), null);
  // Multi-hop chain inserted directly after migration is still resolved by resolveAccount.
  db.exec(`
    INSERT INTO accounts (id, name, status, merged_into, created_at, updated_at)
    VALUES (6, 'Hop', 'merged', 3, '2026-01-01', '2026-01-01'),
           (7, 'ToClosed', 'merged', 4, '2026-01-01', '2026-01-01'),
           (8, 'ToClosedHop', 'merged', 7, '2026-01-01', '2026-01-01');
  `);
  assert.equal(accounts.resolveAccount(db, 6)?.id, 1);
  // Chains ending at a closed account return that closed row.
  assert.equal(accounts.resolveAccount(db, 4)?.id, 4);
  assert.equal(accounts.resolveAccount(db, 7)?.id, 4);
  assert.equal(accounts.resolveAccount(db, 7)?.status, 'closed');
  assert.equal(accounts.resolveAccount(db, 8)?.id, 4);

  assert.deepEqual(getAccountSummary(db, 2), {
    accountId: 1,
    name: 'Main',
    status: 'active',
    plan: 'enterprise',
    creditCents: 300,
    activeMembers: 2,
    openInvoiceCents: 450,
  });
});

test('a large database merges quickly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'large.db');
  const db = before(file);
  // 5,000 chains of 3 (15,000 live accounts) + 1,000 closed + 500 pre-existing merged.
  db.exec(`
    BEGIN;
    WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < 5000)
    INSERT INTO accounts (id, name, billing_domain, tax_id, plan, status, credit_cents, created_at, updated_at)
    SELECT i * 3 - 2, 'A', 'd' || i || '.example', NULL, 'enterprise', 'active', 10, '2025-01-01', '2025-01-01' FROM g
    UNION ALL
    SELECT i * 3 - 1, 'B', 'D' || i || '.example.', 't-' || i, 'team', 'active', 20, '2025-01-02', '2025-01-02' FROM g
    UNION ALL
    SELECT i * 3, 'C', 'alt' || i || '.example', 'T ' || i, 'free', 'active', 30, '2025-01-03', '2025-01-03' FROM g;

    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 1000)
    INSERT INTO accounts (id, name, billing_domain, status, closed_at, created_at, updated_at)
    SELECT 20000 + i, 'Closed', 'd' || i || '.example', 'closed', '2025-01-01', '2024-01-01', '2024-01-01' FROM c;

    WITH RECURSIVE m(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM m WHERE i < 500)
    INSERT INTO accounts (id, name, status, merged_into, created_at, updated_at)
    SELECT 30000 + i, 'OldM', 'merged', i * 3, '2024-01-01', '2024-01-01' FROM m;

    WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < 5000)
    INSERT INTO members (account_id, email, role, status, is_billing_contact, joined_at)
    SELECT i * 3 - 2, 'shared@d' || i || '.example', 'owner', 'active', 1, '2025-01-01' FROM g
    UNION ALL
    SELECT i * 3 - 1, 'SHARED@d' || i || '.example', 'member', 'active', 0, '2025-01-02' FROM g
    UNION ALL
    SELECT i * 3, 'unique@d' || i || '.example', 'viewer', 'active', 0, '2025-01-03' FROM g;

    INSERT INTO invoices (account_id, invoice_number, status, total_cents, period_start, period_end)
    SELECT id, 'INV-1', 'open', 100, '2025-01-01', '2025-01-31' FROM accounts WHERE id <= 15000;

    INSERT INTO account_settings (account_id, key, value, updated_at, locked)
    SELECT id, 'tz', 'UTC', '2025-01-01', 0 FROM accounts WHERE id <= 15000;

    INSERT INTO api_keys (account_id, label, token_hash, created_by)
    SELECT account_id, 'k', 'tok-' || id, id FROM members;

    INSERT INTO audit_events (account_id, actor_member_id, kind, detail, created_at)
    SELECT account_id, id, 'ev', 'x', '2025-01-01' FROM members;
    COMMIT;
  `);
  db.close();

  const script = `import { DatabaseSync } from 'node:sqlite';
    import { migrate } from './src/migrate.ts';
    migrate(new DatabaseSync(${JSON.stringify(file)}));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  assert.equal(run.signal, null, 'took too long');
  assert.equal(run.status, 0, run.stderr);

  const check = new DatabaseSync(file);
  assert.deepEqual(col(check, "SELECT count(*) FROM accounts WHERE status = 'active'"), [5000]);
  assert.deepEqual(col(check, "SELECT count(*) FROM accounts WHERE status = 'merged'"), [10500]);
  assert.deepEqual(col(check, 'SELECT count(*) FROM account_merges'), [10000]);
  assert.deepEqual(col(check, 'SELECT count(*) FROM members'), [10000]);
  assert.deepEqual(col(check, 'SELECT count(*) FROM invoices'), [15000]);
  assert.deepEqual(col(check, "SELECT count(*) FROM accounts a JOIN accounts t ON t.id = a.merged_into WHERE a.status = 'merged' AND t.status = 'merged'"), [0]);
  assert.deepEqual(all(check, 'PRAGMA foreign_key_check'), []);
  check.close();
});
