import assert from 'node:assert/strict';
import test from 'node:test';
import { createCustomer, deleteCustomer, findByEmail } from '../src/customers.ts';
import { openDatabase } from '../src/db.ts';

test('creates and finds a customer', () => {
  const db = openDatabase();
  const id = createCustomer(db, 'Ann', 'ann@example.com');
  assert.deepEqual(findByEmail(db, 'ann@example.com'), { id, email: 'ann@example.com', name: 'Ann' });
  assert.equal(findByEmail(db, 'bob@example.com'), null);
});

test('deletes softly', () => {
  const db = openDatabase();
  const id = createCustomer(db, 'Ann', 'ann@example.com');
  deleteCustomer(db, id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM customers').get()?.n, 1);
});
