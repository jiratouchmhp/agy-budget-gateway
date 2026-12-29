import assert from 'node:assert/strict';
import test from 'node:test';
import { addOrder, createApp, deleteOrder, openDb } from '../src/index.ts';

const NOW = Date.UTC(2026, 4, 20, 9);
const HOUR = 3_600_000;
const office = { id: 'u1', shopId: 'north' };

function setup() {
  const db = openDb();
  const handle = createApp({ db, secret: 's', clock: () => NOW });
  const add = (customer: string, hoursAgo: number, more = {}) =>
    addOrder(db, 'north', {
      branch: 'harbour',
      customer,
      email: `${customer.toLowerCase()}@example.com`,
      status: 'open',
      placedAt: NOW - hoursAgo * HOUR,
      dueOn: null,
      totalCents: 1000,
      ...more,
    });
  add('Ada', 1);
  add('Ben', 2, { status: 'paid', dueOn: '2026-05-22' });
  add('Cleo', 3, { branch: 'station', dueOn: '2026-05-21' });
  add('Dan', 50, { status: 'shipped' });
  const names = (query: string, user = office) => {
    const { body } = handle({ method: 'GET', url: `/orders?${query}`, user });
    return (body.orders as { customer: string }[]).map((order) => order.customer);
  };
  return { db, handle, names };
}

test('shows a page of orders', () => {
  const { handle } = setup();
  const { status, body } = handle({ method: 'GET', url: '/orders?page=2&limit=3', user: office });
  assert.deepEqual([status, body.page, body.pages], [200, 2, 2]);
  assert.deepEqual(body.orders, [
    {
      id: 4,
      branch: 'harbour',
      customer: 'Dan',
      email: 'dan@example.com',
      status: 'shipped',
      placedAt: NOW - 50 * HOUR,
      dueOn: null,
      totalCents: 1000,
    },
  ]);
});

test('sorts and filters', () => {
  const { names } = setup();
  assert.deepEqual(names('page=1&sort=due'), ['Cleo', 'Ben', 'Ada', 'Dan']);
  assert.deepEqual(names('page=1&status=open,paid&days=1'), ['Ada', 'Ben', 'Cleo']);
  assert.deepEqual(names('page=1&q=BEN@'), ['Ben']);
});

test('staff of a branch see the orders of their branch', () => {
  const { names } = setup();
  assert.deepEqual(names('page=1', { ...office, branch: 'station' } as typeof office), ['Cleo']);
});

test('deleted orders are gone from the list', () => {
  const { db, names } = setup();
  deleteOrder(db, 1, NOW);
  assert.deepEqual(names('page=1'), ['Ben', 'Cleo', 'Dan']);
});

test('wrong filters are refused', () => {
  const { handle } = setup();
  for (const query of ['status=lost', 'days=0', 'days=two', 'sort=price']) {
    assert.equal(handle({ method: 'GET', url: `/orders?page=1&${query}`, user: office }).status, 400, query);
  }
});
