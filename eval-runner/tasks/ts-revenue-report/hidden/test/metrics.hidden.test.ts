import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDatabase } from '../src/db.ts';
import { MissingRateError } from '../src/errors.ts';
import { monthlyRevenue } from '../src/report.ts';
import type { RevenueRow } from '../src/types.ts';

interface Order {
  id: number;
  account?: number;
  currency?: string;
  paid: string | null;
  items?: [quantity: number, price: number][];
  refunds?: [amount: number, at: string][];
}

function setup(accounts: [id: number, region: string, offset?: number, test?: number][], orders: Order[], rates: [string, string, number][] = []): DatabaseSync {
  const db = openDatabase();
  for (const [id, region, offset = 0, isTest = 0] of accounts) {
    db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?)').run(id, `a${id}`, region, offset, isTest);
  }
  for (const r of rates) db.prepare('INSERT INTO rates VALUES (?, ?, ?)').run(...r);
  for (const o of orders) {
    db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?)').run(o.id, o.account ?? 1, o.currency ?? 'EUR', o.paid);
    for (const [quantity, price] of o.items ?? [[1, 1000]]) {
      db.prepare('INSERT INTO order_items VALUES (?, ?, ?, ?)').run(o.id, 'S', quantity, price);
    }
    for (const [amount, at] of o.refunds ?? []) {
      db.prepare('INSERT INTO refunds (order_id, amount_cents, refunded_at) VALUES (?, ?, ?)').run(o.id, amount, at);
    }
  }
  return db;
}

const pick = (rows: RevenueRow[], ...names: (keyof RevenueRow)[]) => rows.map((r) => names.map((n) => r[n]));

test('several items and several refunds are each counted once', () => {
  const db = setup([[1, 'north']], [
    { id: 1, paid: '2026-01-10T00:00:00Z', items: [[2, 1000], [1, 500], [3, 100]], refunds: [[200, '2026-01-11T00:00:00Z'], [300, '2026-01-12T00:00:00Z']] },
  ]);
  assert.deepEqual({ ...monthlyRevenue(db, '2026-01', '2026-01')[0] }, {
    month: '2026-01', region: 'north', grossCents: 2800, refundCents: 500, netCents: 2300, payingAccounts: 1, newAccounts: 1,
  });
});

test('every region has a row for every month, across a new year', () => {
  const db = setup([[1, 'south'], [2, 'north']], [{ id: 1, paid: '2025-12-05T00:00:00Z' }]);
  assert.deepEqual(pick(monthlyRevenue(db, '2025-11', '2026-02'), 'month', 'region', 'grossCents', 'newAccounts'), [
    ['2025-11', 'north', 0, 0], ['2025-11', 'south', 0, 0],
    ['2025-12', 'north', 0, 0], ['2025-12', 'south', 1000, 1],
    ['2026-01', 'north', 0, 0], ['2026-01', 'south', 0, 0],
    ['2026-02', 'north', 0, 0], ['2026-02', 'south', 0, 0],
  ]);
});

test('test accounts count nowhere, and a region with only test accounts is left out', () => {
  const db = setup([[1, 'north'], [2, 'north', 0, 1], [3, 'lab', 0, 1]], [
    { id: 1, account: 2, paid: '2026-01-05T00:00:00Z', refunds: [[100, '2026-01-06T00:00:00Z']] },
    { id: 2, account: 3, paid: '2026-01-05T00:00:00Z', currency: 'XXX' },
  ]);
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'region', 'grossCents', 'refundCents', 'payingAccounts', 'newAccounts'), [['north', 0, 0, 0, 0]]);
});

test('payments fall in the month on the local clock of the account', () => {
  const db = setup(
    [[1, 'east', 420], [2, 'west', -480], [3, 'east', 420], [4, 'north', 420], [5, 'south', -480], [6, 'south', -480], [7, 'north', 420]],
    [
      { id: 1, account: 1, paid: '2026-01-31T17:00:00Z', items: [[1, 1]] },
      { id: 2, account: 1, paid: '2026-01-31T16:59:59Z', items: [[1, 20]] },
      { id: 3, account: 2, paid: '2026-02-01T07:59:59Z', items: [[1, 300]] },
      { id: 4, account: 2, paid: '2026-02-01T08:00:00Z', items: [[1, 4000]] },
      { id: 5, account: 3, paid: '2026-01-31T17:00:00Z', items: [[1, 50]] },
      { id: 6, account: 4, paid: '2025-12-31T17:00:00Z', items: [[1, 600]] },
      { id: 7, account: 5, paid: '2026-03-01T07:59:59Z', items: [[1, 7000]] },
      { id: 8, account: 6, paid: '2026-01-01T07:59:59Z', items: [[1, 80000]] },
      { id: 9, account: 7, paid: '2026-02-28T17:00:00Z', items: [[1, 90000]] },
    ],
  );
  assert.deepEqual(
    pick(monthlyRevenue(db, '2026-01', '2026-02'), 'month', 'region', 'grossCents', 'payingAccounts', 'newAccounts'),
    [
      ['2026-01', 'east', 20, 1, 1],
      ['2026-01', 'north', 600, 1, 1],
      ['2026-01', 'south', 0, 0, 0],
      ['2026-01', 'west', 300, 1, 1],
      ['2026-02', 'east', 51, 2, 1],
      ['2026-02', 'north', 0, 0, 0],
      ['2026-02', 'south', 7000, 1, 1],
      ['2026-02', 'west', 4000, 1, 0],
    ],
  );
});

test('refunds fall in their own local month, also for orders paid before the report', () => {
  const db = setup([[1, 'west', -60]], [
    { id: 1, paid: '2025-06-01T12:00:00Z', items: [[1, 5000]], refunds: [[700, '2026-02-01T00:30:00Z'], [50, '2026-02-01T01:00:00Z']] },
  ]);
  const rows = monthlyRevenue(db, '2026-01', '2026-02');
  assert.deepEqual(pick(rows, 'grossCents', 'refundCents', 'netCents', 'payingAccounts'), [[0, 700, -700, 0], [0, 50, -50, 0]]);
});

test('unpaid orders do not count', () => {
  const db = setup([[1, 'north']], [{ id: 1, paid: null, currency: 'XXX' }]);
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'grossCents', 'payingAccounts'), [[0, 0]]);
});

test('the newest rate up to the local payment day is used', () => {
  const db = setup([[1, 'east', 420]], [
    { id: 1, currency: 'USD', paid: '2026-01-14T16:59:00Z' },
    { id: 2, currency: 'USD', paid: '2026-01-14T17:00:00Z' },
    { id: 3, currency: 'USD', paid: '2026-01-25T00:00:00Z' },
  ], [['USD', '2026-01-01', 1_000_000], ['USD', '2026-01-15', 2_000_000], ['USD', '2026-01-26', 9_000_000], ['CHF', '2026-01-14', 5_000_000]]);
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'grossCents'), [[1000 + 2000 + 2000]]);
});

test('a refund uses the rate of its order', () => {
  const db = setup([[1, 'east', 420], [2, 'west', -480]], [
    { id: 1, account: 1, currency: 'USD', paid: '2025-12-14T17:00:00Z', refunds: [[100, '2026-01-20T00:00:00Z']] },
    { id: 2, account: 2, currency: 'USD', paid: '2025-12-15T07:59:59Z', refunds: [[100, '2026-01-20T12:00:00Z']] },
  ], [
    ['USD', '2025-12-01', 500_000],
    ['USD', '2025-12-15', 2_000_000],
    ['USD', '2026-01-01', 3_000_000],
    ['CHF', '2025-12-14', 5_000_000],
  ]);
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'region', 'refundCents'), [['east', 200], ['west', 50]]);
});

test('each order and refund is rounded by itself, half a cent up', () => {
  const at = '2026-01-10T00:00:00Z';
  const db = setup([[1, 'north']], [
    { id: 1, currency: 'USD', paid: at, items: [[1, 1], [1, 3], [1, 5]], refunds: [[1, at], [1, at]] },
    { id: 2, currency: 'USD', paid: at, items: [[1, 5]] },
    { id: 3, currency: 'GBP', paid: at, items: [[1, 1]], refunds: [[1, at]] },
    { id: 4, currency: 'USD', paid: at, items: [[2, 1]] },
  ], [['USD', '2026-01-01', 500_000], ['GBP', '2026-01-01', 1_499_999]]);
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'grossCents', 'refundCents'), [[5 + 3 + 1 + 1, 1 + 1 + 1]]);
});

test('a missing rate is an error that names the order', () => {
  const rates: [string, string, number][] = [['USD', '2026-01-10', 1_000_000]];
  // UTC day has a rate (2026-01-10), while the account's local day is still 2026-01-09.
  const early = setup([[1, 'west', -480]], [{ id: 7, currency: 'USD', paid: '2026-01-10T07:59:59Z' }], rates);
  assert.throws(() => monthlyRevenue(early, '2026-01', '2026-01'), (e) => e instanceof MissingRateError && e.orderId === 7);
  // Refund falls in 2026-02 locally (UTC 2026-03) and its order was paid on local 2026-01-09 (UTC 2026-01-10).
  const refund = setup([[1, 'west', -480]], [{ id: 8, currency: 'USD', paid: '2026-01-10T07:59:59Z', refunds: [[1, '2026-03-01T07:59:59Z']] }], rates);
  assert.throws(() => monthlyRevenue(refund, '2026-02', '2026-02'), (e) => e instanceof MissingRateError && e.orderId === 8);
  // Order and refund cross into 2026-01 on a positive local clock (UTC 2025-12).
  const eastOrder = setup([[1, 'east', 420]], [{ id: 9, currency: 'USD', paid: '2025-12-31T17:00:00Z' }], rates);
  assert.throws(() => monthlyRevenue(eastOrder, '2026-01', '2026-01'), (e) => e instanceof MissingRateError && e.orderId === 9);
  const eastRefund = setup([[1, 'east', 420]], [{ id: 10, currency: 'USD', paid: '2025-12-01T00:00:00Z', refunds: [[1, '2025-12-31T17:00:00Z']] }], rates);
  assert.throws(() => monthlyRevenue(eastRefund, '2026-01', '2026-01'), (e) => e instanceof MissingRateError && e.orderId === 10);
  // Order crosses back into 2026-01 on a negative local clock (UTC 2026-02).
  const westOrder = setup([[1, 'west', -480]], [{ id: 11, currency: 'USD', paid: '2026-02-01T07:59:59Z' }], [['USD', '2026-02-01', 1_000_000]]);
  assert.throws(() => monthlyRevenue(westOrder, '2026-01', '2026-01'), (e) => e instanceof MissingRateError && e.orderId === 11);
  // Local day has a rate (2026-01-10) even though UTC day is 2026-01-09.
  const available = setup([[1, 'east', 420]], [{ id: 12, currency: 'USD', paid: '2026-01-09T17:00:00Z' }], rates);
  assert.deepEqual(pick(monthlyRevenue(available, '2026-01', '2026-01'), 'grossCents'), [[1000]]);
});

test('a missing rate outside the reported months does not matter', () => {
  const db = setup([[1, 'west', -480], [2, 'east', 420]], [
    { id: 1, account: 1, currency: 'USD', paid: '2025-11-09T00:00:00Z', refunds: [[1, '2026-01-01T07:59:59Z']] },
    { id: 2, account: 1, currency: 'USD', paid: '2026-01-01T07:59:59Z' },
    { id: 3, account: 2, currency: 'USD', paid: '2025-11-09T00:00:00Z', refunds: [[1, '2026-01-31T17:00:00Z']] },
    { id: 4, account: 2, currency: 'USD', paid: '2026-01-31T17:00:00Z' },
    { id: 5, account: 1, paid: '2026-01-09T12:00:00Z' },
  ]);
  // Two rules apply to newAccounts here: orders outside the months do not matter, and earlier payments count.
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'region', 'grossCents', 'payingAccounts'), [['east', 0, 0], ['west', 1000, 1]]);
});

test('accounts are counted once a month and are new only once', () => {
  const db = setup([[1, 'north'], [2, 'north'], [3, 'north'], [4, 'north', -480], [5, 'north', -480]], [
    { id: 1, account: 1, paid: '2025-12-01T00:00:00Z' },
    { id: 2, account: 1, paid: '2026-01-05T00:00:00Z' },
    { id: 3, account: 2, paid: '2026-01-06T00:00:00Z', refunds: [[1000, '2026-01-07T00:00:00Z']] },
    { id: 4, account: 2, paid: '2026-01-08T00:00:00Z' },
    { id: 5, account: 2, paid: '2026-02-08T00:00:00Z' },
    { id: 6, account: 3, paid: '2026-02-09T00:00:00Z' },
    { id: 7, account: 4, paid: '2026-01-01T07:59:59Z' },
    { id: 8, account: 4, paid: '2026-01-20T00:00:00Z' },
    { id: 9, account: 5, paid: '2026-01-01T07:59:59Z' },
  ]);
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-02'), 'payingAccounts', 'newAccounts'), [[3, 1], [2, 1]]);
});

test('an order without items is worth nothing', () => {
  const db = setup([[1, 'north']], [{ id: 1, paid: '2026-01-05T00:00:00Z', items: [] }]);
  // The document can be read both ways on whether such an account counts as paying.
  assert.deepEqual(pick(monthlyRevenue(db, '2026-01', '2026-01'), 'grossCents', 'netCents'), [[0, 0]]);
});

test('numbers are plain numbers and the tables stay as they are', () => {
  const db = openDatabase('sample.sql');
  const names = ['accounts', 'orders', 'order_items', 'refunds', 'rates'];
  // Only the tables are protected. An index that makes the report faster is fine.
  const tables = () => names.map((name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql);
  const before = tables();
  const rows = monthlyRevenue(db, '2026-01', '2026-01');
  assert.deepEqual(tables(), before);
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { month: '2026-01', region: 'north', grossCents: 3000, refundCents: 500, netCents: 2500, payingAccounts: 1, newAccounts: 1 },
    { month: '2026-01', region: 'south', grossCents: 900, refundCents: 0, netCents: 900, payingAccounts: 1, newAccounts: 1 },
  ]);
});
