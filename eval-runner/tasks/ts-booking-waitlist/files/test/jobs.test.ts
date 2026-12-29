import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, feeStatement, sendReminders, type Message } from '../src/index.ts';

const NOW = Date.UTC(2026, 4, 4, 18);
const HOUR = 3_600_000;

const data = {
  lastId: 6,
  classes: [
    { id: 'c1', title: 'Pottery', startsAt: NOW + 20 * HOUR, capacity: 8 },
    { id: 'c2', title: 'Sewing', startsAt: NOW + 30 * HOUR, capacity: 6 },
  ],
  bookings: [
    { id: 'b3', classId: 'c1', memberId: 'ann', status: 'booked', bookedAt: NOW - 90 * HOUR },
    { id: 'b4', classId: 'c1', memberId: 'ben', places: 2, status: 'cancelled', bookedAt: NOW - 80 * HOUR, cancelledAt: NOW, feeCents: 1000 },
    { id: 'b5', classId: 'c2', memberId: 'cas', places: 3, status: 'booked', bookedAt: NOW - 70 * HOUR },
    { id: 'b6', classId: 'c2', memberId: 'ben', status: 'cancelled', bookedAt: NOW - 60 * HOUR, cancelledAt: NOW, feeCents: 500 },
  ],
};
const store = createStore({ read: () => JSON.stringify(data), write() {} });

test('reminds the members of classes in the next 24 hours', () => {
  const sent: Message[] = [];
  assert.equal(sendReminders({ store, notify: (m) => sent.push(m), clock: () => NOW }), 1);
  assert.deepEqual(sent, [{ to: 'ann', kind: 'reminder', classId: 'c1', places: 1 }]);
});

test('the statement adds up the fees of a period', () => {
  assert.deepEqual(feeStatement(store, NOW, NOW + 48 * HOUR), [{ memberId: 'ben', feeCents: 1500 }]);
  assert.deepEqual(feeStatement(store, NOW + 24 * HOUR, NOW + 48 * HOUR), [{ memberId: 'ben', feeCents: 500 }]);
});
