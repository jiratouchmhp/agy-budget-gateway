import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import * as customers from '../src/customers.ts';
import { openDatabase } from '../src/db.ts';
import { EmailTakenError } from '../src/errors.ts';
import { migrate } from '../src/migrate.ts';

type Row = Record<string, unknown>;

/** A database as it was before the new migration. */
function before(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrate(db, 3);
  return db;
}

function customer(db: DatabaseSync, row: Row): void {
  const full: Row = { name: `n${row.id}`, created_at: `2026-01-0${row.id}`, ...row };
  const names = Object.keys(full);
  db.prepare(`INSERT INTO customers (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(
    ...(Object.values(full) as (string | number | null)[]),
  );
}

const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
const column = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => Object.values(r)[0]);

test('earlier migrations are untouched and the new one runs once', () => {
  const hash = createHash('sha256');
  for (const f of ['001_customers.sql', '002_orders.sql', '003_engagement.sql']) hash.update(fs.readFileSync(`migrations/${f}`));
  assert.equal(hash.digest('hex'), '7640463bec667468ec02e1525245dcc97772f16839ec51c58ab367e996940133');
  const db = new DatabaseSync(':memory:');
  assert.deepEqual(migrate(db), [1, 2, 3, 4]);
  assert.deepEqual(migrate(db), []);
});

test('keeps the earliest customer, then the lowest ID', () => {
  const db = before();
  customer(db, { id: 1, email: 'ann@example.com', created_at: '2026-03-01' });
  customer(db, { id: 2, email: ' Ann@Example.com', created_at: '2026-02-01', name: 'Kept' });
  customer(db, { id: 3, email: 'ANN@example.com  ', created_at: '2026-02-01' });
  customer(db, { id: 4, email: 'bob@example.com' });
  migrate(db);
  assert.deepEqual(all(db, 'SELECT id, name, email, created_at FROM customers ORDER BY id'), [
    { id: 2, name: 'Kept', email: 'ann@example.com', created_at: '2026-02-01' },
    { id: 4, name: 'n4', email: 'bob@example.com', created_at: '2026-01-04' },
  ]);
});

test('customers without an email are never merged', () => {
  const db = before();
  for (const [id, email] of [[1, null], [2, null], [3, ''], [4, '   ']]) customer(db, { id, email });
  migrate(db);
  assert.deepEqual(column(db, 'SELECT email FROM customers ORDER BY id'), [null, null, null, null]);
});

test('deleted customers are not merged and keep their data', () => {
  const db = before();
  customer(db, { id: 1, email: ' Ann@example.com', deleted_at: '2026-02-02', credit_cents: 5 });
  customer(db, { id: 2, email: 'ann@example.com' });
  customer(db, { id: 3, email: 'ANN@example.com', deleted_at: '2026-02-03' });
  customer(db, { id: 4, email: '', deleted_at: '2026-02-03' });
  migrate(db);
  assert.deepEqual(column(db, 'SELECT email FROM customers ORDER BY id'), [' Ann@example.com', 'ann@example.com', 'ANN@example.com', '']);
  assert.deepEqual(column(db, 'SELECT credit_cents FROM customers ORDER BY id'), [5, 0, 0, 0]);
});

test('phone comes from the oldest duplicate that has one, credit is summed', () => {
  const db = before();
  customer(db, { id: 5, email: 'a@example.com', created_at: '2026-01-01', credit_cents: 100 });
  customer(db, { id: 1, email: 'a@example.com', created_at: '2026-01-04', phone: 'late', credit_cents: 20 });
  customer(db, { id: 3, email: 'a@example.com', created_at: '2026-01-03', phone: 'early', credit_cents: 3 });
  customer(db, { id: 4, email: 'a@example.com', created_at: '2026-01-02', credit_cents: -1 });
  customer(db, { id: 6, email: 'b@example.com', created_at: '2026-01-01', phone: 'own' });
  customer(db, { id: 7, email: 'b@example.com', created_at: '2026-01-02', phone: 'other' });
  migrate(db);
  assert.deepEqual(all(db, 'SELECT id, phone, credit_cents FROM customers ORDER BY id'), [
    { id: 5, phone: 'early', credit_cents: 122 },
    { id: 6, phone: 'own', credit_cents: 0 },
  ]);
});

test('orders and support notes move to the kept customer', () => {
  const db = before();
  customer(db, { id: 1, email: 'a@example.com' });
  customer(db, { id: 2, email: 'A@example.com' });
  customer(db, { id: 3, email: 'c@example.com' });
  db.exec(`INSERT INTO orders VALUES (1, 1, 10, 'x'), (2, 2, 20, 'x'), (3, 3, 30, 'x');
    INSERT INTO support_notes VALUES (1, 2, 'hi'), (2, NULL, 'none'), (3, 3, 'yo');`);
  migrate(db);
  assert.deepEqual(column(db, 'SELECT customer_id FROM orders ORDER BY id'), [1, 1, 3]);
  assert.deepEqual(column(db, 'SELECT about FROM support_notes ORDER BY id'), [1, null, 3]);
});

test('newsletter rows are joined with the earliest date', () => {
  const db = before();
  for (const id of [1, 2, 3]) customer(db, { id, email: 'a@example.com' });
  db.exec(`INSERT INTO newsletter VALUES (1, 'news', '2026-05-01'), (2, 'news', '2026-03-01'), (3, 'news', '2026-04-01'),
    (2, 'offers', '2026-06-02'), (3, 'offers', '2026-06-01'), (3, 'tips', '2026-07-01');`);
  migrate(db);
  assert.deepEqual(all(db, 'SELECT * FROM newsletter ORDER BY list'), [
    { customer_id: 1, list: 'news', subscribed_at: '2026-03-01' },
    { customer_id: 1, list: 'offers', subscribed_at: '2026-06-01' },
    { customer_id: 1, list: 'tips', subscribed_at: '2026-07-01' },
  ]);
});

test('one default address is left, chosen in the right order', () => {
  const db = before();
  customer(db, { id: 1, email: 'a@example.com' });
  customer(db, { id: 2, email: 'a@example.com' });
  customer(db, { id: 5, email: 'b@example.com', created_at: '2026-01-01' });
  customer(db, { id: 3, email: 'b@example.com', created_at: '2026-01-03' });
  customer(db, { id: 4, email: 'b@example.com', created_at: '2026-01-02' });
  db.exec(`INSERT INTO addresses VALUES (1, 2, 'x', 1), (2, 1, 'x', 1), (3, 1, 'x', 0),
    (4, 3, 'x', 1), (5, 4, 'x', 1), (6, 5, 'x', 0);`);
  migrate(db);
  assert.deepEqual(all(db, 'SELECT id, customer_id AS c, is_default AS d FROM addresses ORDER BY id'), [
    { id: 1, c: 1, d: 0 },
    { id: 2, c: 1, d: 1 },
    { id: 3, c: 1, d: 0 },
    { id: 4, c: 5, d: 0 },
    { id: 5, c: 5, d: 1 },
    { id: 6, c: 5, d: 0 },
  ]);
});

test('referrals follow the merge and never point to oneself', () => {
  const db = before();
  customer(db, { id: 1, email: 'a@example.com' });
  customer(db, { id: 2, email: 'a@example.com', referred_by: 1 });
  customer(db, { id: 3, email: 'c@example.com', referred_by: 2 });
  customer(db, { id: 4, email: 'd@example.com', referred_by: 2, deleted_at: '2026-02-01' });
  customer(db, { id: 5, email: 'e@example.com', referred_by: 3 });
  db.exec('UPDATE customers SET referred_by = 2 WHERE id = 1');
  migrate(db);
  assert.deepEqual(all(db, 'SELECT id, referred_by AS r FROM customers ORDER BY id'), [
    { id: 1, r: null },
    { id: 3, r: 1 },
    { id: 4, r: 1 },
    { id: 5, r: 3 },
  ]);
});

test('the database refuses a second live customer with the same email', () => {
  const db = openDatabase();
  const add = db.prepare("INSERT INTO customers (name, email, created_at, deleted_at) VALUES ('x', ?, 'now', ?)");
  add.run('a@example.com', null);
  assert.throws(() => add.run('a@example.com', null), /UNIQUE/);
  add.run('a@example.com', '2026-01-01');
  add.run('a@example.com', '2026-01-01');
  add.run(null, null);
  add.run(null, null);
});

test('no temporary tables or broken links are left behind', () => {
  const db = before();
  customer(db, { id: 1, email: 'a@example.com' });
  customer(db, { id: 2, email: 'A@example.com' });
  migrate(db);
  assert.deepEqual(column(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"), [
    'addresses', 'customers', 'newsletter', 'orders', 'schema_migrations', 'support_notes',
  ]);
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('a large table is merged quickly', () => {
  const db = before();
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
    INSERT INTO customers (id, email, name, created_at) SELECT i, 'User' || (i % 10000) || '@example.com', 'x', '2026-01-01' FROM n;
    INSERT INTO orders (customer_id, total_cents, placed_at) SELECT id, 1, 'x' FROM customers;
    INSERT INTO addresses (customer_id, line, is_default) SELECT id, 'x', 1 FROM customers;`);
  const start = performance.now();
  migrate(db);
  assert.ok(performance.now() - start < 10_000, 'took too long');
  assert.deepEqual(column(db, 'SELECT count(*) FROM customers'), [10_000]);
  assert.deepEqual(column(db, 'SELECT count(*) FROM addresses WHERE is_default = 1'), [10_000]);
});

test('createCustomer cleans the email and refuses one in use', () => {
  const db = openDatabase();
  const id = customers.createCustomer(db, 'Ann', '  Ann@Example.com ');
  assert.deepEqual(column(db, 'SELECT email FROM customers'), ['ann@example.com']);
  assert.throws(() => customers.createCustomer(db, 'Ann 2', 'ANN@example.com'), EmailTakenError);
  customers.deleteCustomer(db, id);
  assert.notEqual(customers.createCustomer(db, 'Ann 3', 'ann@example.com'), id);
  customers.createCustomer(db, 'No mail', '  ');
  customers.createCustomer(db, 'No mail', null);
  assert.deepEqual(column(db, "SELECT email FROM customers WHERE name = 'No mail'"), [null, null]);
});

test('changeEmail cleans the email and allows another spelling of the same one', () => {
  const db = openDatabase();
  const ann = customers.createCustomer(db, 'Ann', 'ann@example.com');
  const bob = customers.createCustomer(db, 'Bob', 'bob@example.com');
  customers.changeEmail(db, ann, ' ANN@example.com');
  assert.throws(() => customers.changeEmail(db, bob, 'Ann@example.com '), EmailTakenError);
  customers.changeEmail(db, bob, ' ');
  assert.deepEqual(column(db, 'SELECT email FROM customers ORDER BY id'), ['ann@example.com', null]);
});

test('findByEmail accepts any spelling and skips deleted customers', () => {
  const db = openDatabase();
  const old = customers.createCustomer(db, 'Old', 'ann@example.com');
  customers.deleteCustomer(db, old);
  assert.equal(customers.findByEmail(db, 'ann@example.com'), null);
  const id = customers.createCustomer(db, 'New', 'ann@example.com');
  assert.deepEqual(customers.findByEmail(db, ' ANN@Example.com '), { id, email: 'ann@example.com', name: 'New' });
  customers.createCustomer(db, 'No mail', null);
  assert.equal(customers.findByEmail(db, '  '), null);
});
