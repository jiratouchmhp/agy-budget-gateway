import assert from 'node:assert/strict';
import test from 'node:test';
import { ClassClosedError, ClassFullError, createBookings, createStore, type Message } from '../src/index.ts';

const HOUR = 3_600_000;

/** A studio with a pottery class for three people that starts in two days. */
function studio() {
  const time = { now: Date.UTC(2026, 4, 4, 9) };
  const sent: Message[] = [];
  let text: string | null = null;
  const file = {
    read: () => text,
    write(next: string) {
      text = next;
    },
  };
  const desk = createBookings({ store: createStore(file), notify: (m) => sent.push(m), clock: () => time.now });
  const { id } = desk.addClass({ title: 'Pottery', startsAt: time.now + 48 * HOUR, capacity: 3 });
  return { desk, id, sent, time };
}

test('books places and gives them back', () => {
  const { desk, id, sent } = studio();
  const booking = desk.book(id, 'ann', 2);
  assert.equal(desk.freePlaces(id), 1);
  assert.equal(desk.cancel(booking.id).feeCents, 0);
  desk.cancel(booking.id);
  assert.equal(desk.freePlaces(id), 3);
  assert.deepEqual(desk.bookings(id), []);
  assert.deepEqual(sent, [
    { to: 'ann', kind: 'booked', classId: id, places: 2 },
    { to: 'ann', kind: 'cancelled', classId: id, feeCents: 0 },
  ]);
});

test('a full class refuses more bookings', () => {
  const { desk, id } = studio();
  desk.book(id, 'ann', 2);
  assert.throws(() => desk.book(id, 'ben', 2), ClassFullError);
  desk.book(id, 'ben');
  assert.deepEqual(desk.bookings(id).map((b) => b.memberId), ['ann', 'ben']);
});

test('cancelling late costs a fee for each place', () => {
  const { desk, id, time } = studio();
  const booking = desk.book(id, 'ann', 2);
  time.now += 37 * HOUR;
  assert.equal(desk.cancel(booking.id).feeCents, 1000);
});

test('calling off a class cancels every booking without a fee', () => {
  const { desk, id, sent, time } = studio();
  desk.book(id, 'ann', 2);
  desk.book(id, 'ben');
  time.now += 40 * HOUR;
  sent.length = 0;
  desk.callOff(id);
  assert.deepEqual(sent.map((m) => [m.to, m.kind, m.feeCents]), [['ann', 'cancelled', 0], ['ben', 'cancelled', 0]]);
  assert.throws(() => desk.book(id, 'cas'), ClassClosedError);
});
