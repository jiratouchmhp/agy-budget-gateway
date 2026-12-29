import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeAccount,
  createAccount,
  findByDomain,
  findByTaxId,
  getAccount,
  reopenAccount,
  updateAccount,
} from '../src/accounts.ts';
import { openDatabase } from '../src/db.ts';
import { getAccountSummary } from '../src/summary.ts';

test('creates and finds an account by domain or tax ID', () => {
  const db = openDatabase();
  const id = createAccount(db, {
    name: 'Northwind',
    billingDomain: 'northwind.example',
    taxId: 'DE123456',
    plan: 'team',
    creditCents: 2500,
    now: '2026-03-01T10:00:00Z',
  });
  const byDomain = findByDomain(db, 'northwind.example');
  const byTax = findByTaxId(db, 'DE123456');
  assert.equal(byDomain?.id, id);
  assert.equal(byTax?.id, id);
  assert.equal(findByDomain(db, 'missing.example'), null);
});

test('updates, closes, and reopens an account', () => {
  const db = openDatabase();
  const id = createAccount(db, {
    name: 'Harbor',
    billingDomain: 'harbor.example',
    now: '2026-03-01T10:00:00Z',
  });
  updateAccount(db, id, { name: 'Harbor Labs' }, '2026-03-02T10:00:00Z');
  assert.equal(getAccount(db, id)?.name, 'Harbor Labs');
  closeAccount(db, id, '2026-03-03T10:00:00Z');
  assert.equal(getAccount(db, id)?.status, 'closed');
  reopenAccount(db, id, '2026-03-04T10:00:00Z');
  assert.equal(getAccount(db, id)?.status, 'active');
  assert.equal(getAccount(db, id)?.closedAt, null);
});

test('builds a summary for an active account', () => {
  const db = openDatabase();
  const id = createAccount(db, {
    name: 'Cedar',
    plan: 'enterprise',
    creditCents: 500,
    now: '2026-03-01T00:00:00Z',
  });
  db.exec(`
    INSERT INTO members (account_id, email, role, status, joined_at)
    VALUES (${id}, 'ada@cedar.example', 'owner', 'active', '2026-03-01T00:00:00Z'),
           (${id}, 'ben@cedar.example', 'viewer', 'removed', '2026-03-02T00:00:00Z');
    INSERT INTO invoices (account_id, invoice_number, status, total_cents, period_start, period_end)
    VALUES (${id}, 'INV-001', 'open', 1200, '2026-03-01', '2026-03-31'),
           (${id}, 'INV-002', 'paid', 900, '2026-02-01', '2026-02-28');
  `);
  assert.deepEqual(getAccountSummary(db, id), {
    accountId: id,
    name: 'Cedar',
    status: 'active',
    plan: 'enterprise',
    creditCents: 500,
    activeMembers: 1,
    openInvoiceCents: 1200,
  });
});
