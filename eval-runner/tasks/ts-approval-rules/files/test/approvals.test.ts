import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApprovals, monthlyTotals, type Person, Refused, Store } from '../src/index.ts';

const PEOPLE: Person[] = [
  { id: 'rosa', manager: 'lena', limit: 0 },
  { id: 'lena', manager: 'hugo', limit: 1000 },
  { id: 'hugo', manager: 'carl', limit: 5000 },
  { id: 'carl', manager: null, limit: 0 },
];

function setup() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-'));
  const store = new Store(path.join(folder, 'data.json'));
  const people = (id: string) => PEOPLE.find((p) => p.id === id);
  const clock = () => new Date('2026-03-10T09:00:00Z');
  return { store, approvals: createApprovals({ store, people, clock }) };
}

test('a yes within the limit approves the request', () => {
  const { approvals, store } = setup();
  const { id } = approvals.submit('rosa', 800, 'Desk');
  assert.deepEqual(approvals.inbox('lena').map((r) => r.id), [id]);
  assert.equal(approvals.decide(id, 'lena', 'approved').status, 'approved');
  assert.equal(monthlyTotals(store.load().requests, '2026-03').get('lena'), 800);
  assert.throws(() => approvals.decide(id, 'lena', 'approved'), Refused);
});

test('a request goes on when the month is used up', () => {
  const { approvals } = setup();
  approvals.decide(approvals.submit('rosa', 800, 'Desk').id, 'lena', 'approved');
  const { id } = approvals.submit('rosa', 300, 'Chair');
  assert.equal(approvals.decide(id, 'lena', 'approved').waitingFor, 'hugo');
  assert.equal(approvals.decide(id, 'hugo', 'approved').status, 'approved');
});

test('a new amount starts again', () => {
  const { approvals } = setup();
  const { id } = approvals.submit('rosa', 3000, 'Laptops');
  approvals.decide(id, 'lena', 'approved');
  assert.equal(approvals.changeAmount(id, 'rosa', 4000).waitingFor, 'lena');
  assert.throws(() => approvals.takeBack(id, 'lena'), Refused);
});

test('a yes can be taken back', () => {
  const { approvals } = setup();
  const { id } = approvals.submit('rosa', 3000, 'Laptops');
  approvals.decide(id, 'lena', 'approved');
  assert.equal(approvals.takeBack(id, 'lena').waitingFor, 'lena');
  assert.deepEqual(approvals.history(id), []);
});
