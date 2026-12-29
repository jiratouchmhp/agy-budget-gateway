import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as api from '../src/index.ts';

const { createBookings, createStore, feeStatement, sendReminders } = api;
const HOUR = 3_600_000;

/** One studio with one default class. Extra classes can be added with `add`. */
function studio({ capacity = 1, startsIn = 48, text = null as string | null } = {}) {
  const time = { now: Date.UTC(2026, 4, 4, 9) };
  const sent: any[] = [];
  const hooks = { heard: (_message: any): void => {}, saving: (): void => {} };
  const file = {
    text,
    writes: 0,
    read: () => file.text,
    write(next: string) {
      file.writes += 1;
      hooks.saving();
      file.text = next;
    },
  };
  const notify = (message: any): void => {
    sent.push({ ...message });
    hooks.heard(message);
  };
  const clock = () => time.now;
  let store = createStore(file);
  let desk: any = createBookings({ store, notify, clock });
  const labelOf = new Map<string, string>();
  const add = (
    label: string,
    { capacity: cap = 1, startsIn: inHours = 48, durationMinutes }: { capacity?: number; startsIn?: number; durationMinutes?: number } = {},
  ): string => {
    const id = desk.addClass({
      title: label,
      startsAt: time.now + inHours * HOUR,
      capacity: cap,
      ...(durationMinutes === undefined ? {} : { durationMinutes }),
    }).id as string;
    labelOf.set(id, label);
    return id;
  };
  const classId = add('Pottery', { capacity, startsIn });
  const bookingOf = new Map<string, string>();
  const entryOf = new Map<string, string>();
  const key = (cid: string, member: string) => `${cid}:${member}`;
  return {
    time,
    hooks,
    file,
    notify,
    clock,
    classId,
    add,
    get desk() {
      return desk;
    },
    get store() {
      return store;
    },
    restart() {
      store = createStore(file);
      desk = createBookings({ store, notify, clock });
    },
    later(hours: number) {
      time.now += hours * HOUR;
    },
    book(member: string, places?: number, cid = classId) {
      const booking = desk.book(cid, member, places);
      bookingOf.set(key(cid, member), booking.id);
      return booking;
    },
    cancel: (member: string, cid = classId) => desk.cancel(bookingOf.get(key(cid, member))),
    resize: (member: string, places: number, cid = classId) => desk.changePlaces(bookingOf.get(key(cid, member)), places),
    join(member: string, places?: number, cid = classId) {
      const entry = desk.joinWaitlist(cid, member, places);
      entryOf.set(key(cid, member), entry.id);
      return entry;
    },
    accept(member: string, places?: number, cid = classId) {
      const booking = desk.acceptOffer(entryOf.get(key(cid, member)), places);
      bookingOf.set(key(cid, member), booking.id);
      return booking;
    },
    leave: (member: string, cid = classId) => desk.leaveWaitlist(entryOf.get(key(cid, member))),
    /** Members on the list with their places, and a star for an open offer. */
    list: (cid = classId): string[] =>
      desk.waitlist(cid).map((e: any) => `${e.memberId} ${e.places}${e.status === 'offered' ? '*' : ''}`),
    guests: (cid = classId): string[] => desk.bookings(cid).map((b: any) => `${b.memberId} ${b.places ?? 1}`),
    free: (cid = classId): number => desk.freePlaces(cid),
    messages: (): any[] => sent.splice(0),
    /** Messages since the last question. */
    told: (): string[] => sent.splice(0).map((m) => `${m.kind} ${m.to}`),
    /** Messages tagged with the class label, for cross-class checks. */
    tagged: (): string[] => sent.splice(0).map((m) => `${m.kind} ${m.to}@${labelOf.get(m.classId) ?? m.classId}`),
    /** Fee-related and standard messages with optional `feeCents`. */
    fees: (): string[] => sent.splice(0).map((m) => `${m.kind} ${m.to} ${m.feeCents ?? ''}`.trim()),
  };
}

type Studio = ReturnType<typeof studio>;

function throwsError(work: () => unknown, name: string): void {
  const type = (api as any)[name];
  assert.equal(typeof type, 'function', `src/index.ts exports ${name}`);
  assert.throws(work, (error) => error instanceof type, name);
}

/** Lets others book and cancel, which passes over everybody who is waiting. */
let guestSeq = 0;
function passOver(s: Studio, times: number, cid = s.classId): void {
  for (let i = 0; i < times; i += 1) {
    guestSeq += 1;
    const guest = `guest${guestSeq}`;
    s.book(guest, 1, cid);
    s.cancel(guest, cid);
  }
}

test('a place that is given back goes to the first on the list', () => {
  const s = studio();
  s.book('ann');
  s.join('bob');
  s.join('cas');
  assert.deepEqual(s.list(), ['bob 1', 'cas 1']);
  s.messages();
  s.cancel('ann');
  const [cancelled, offer, ...more] = s.messages();
  const [entry] = s.desk.waitlist(s.classId);
  assert.deepEqual([cancelled.kind, more], ['cancelled', []]);
  assert.deepEqual(
    [offer.kind, offer.to, offer.classId, offer.entryId, offer.places, offer.endsAt],
    ['offer', 'bob', s.classId, entry.id, 1, entry.offerEndsAt],
  );
  assert.deepEqual(s.list(), ['bob 1*', 'cas 1']);
  throwsError(() => s.book('dan'), 'ClassFullError');
  s.accept('bob');
  assert.deepEqual(s.told(), ['booked bob']);
  assert.deepEqual([s.guests(), s.list()], [['bob 1'], ['cas 1']]);
});

test('a member is on a list only once, and not with a booking', () => {
  const s = studio();
  s.book('ann');
  s.join('bob');
  throwsError(() => s.desk.joinWaitlist(s.classId, 'bob'), 'AlreadyWaitingError');
  throwsError(() => s.desk.joinWaitlist(s.classId, 'ann'), 'AlreadyBookedError');
  assert.throws(() => s.desk.joinWaitlist(s.classId, 'cas', 0), RangeError);
  assert.throws(() => s.desk.joinWaitlist(s.classId, 'cas', 5), RangeError);
  assert.throws(() => s.desk.joinWaitlist(s.classId, 'cas', 1.5), RangeError);
  s.told();
  // Leaving an unknown or already-removed entry does nothing and sends no messages.
  assert.doesNotThrow(() => s.desk.leaveWaitlist('w999'));
  const gone = s.join('cas');
  s.leave('cas');
  s.told();
  assert.doesNotThrow(() => s.desk.leaveWaitlist(gone.id));
  assert.deepEqual(s.told(), []);
  // Another class has a list of its own.
  const other = s.add('Sewing', { startsIn: 72 });
  s.desk.joinWaitlist(other, 'bob');
  s.desk.joinWaitlist(other, 'ann');
  assert.deepEqual(s.told(), ['offer bob']);
  throwsError(() => s.desk.book(other, 'bob'), 'AlreadyWaitingError');
  assert.deepEqual(s.list(), ['bob 1']);
});

test('somebody who needs more places keeps the position', () => {
  const s = studio({ capacity: 4 });
  s.book('ann', 3);
  s.book('ben');
  s.join('gus', 2);
  s.join('hal', 2);
  s.join('ida');
  s.join('joe');
  s.told();
  s.cancel('ann');
  assert.deepEqual(s.told(), ['cancelled ann', 'offer gus', 'offer ida']);
  assert.deepEqual(s.list(), ['gus 2*', 'hal 2', 'ida 1*', 'joe 1']);
  s.leave('gus');
  assert.deepEqual(s.told(), ['offer hal']);
  assert.deepEqual(s.list(), ['hal 2*', 'ida 1*', 'joe 1']);
});

test('nobody is passed over more than three times', () => {
  const s = studio({ capacity: 4 });
  s.book('ann', 3);
  s.book('ben');
  s.join('gus', 4);
  for (const member of ['ida', 'joe', 'kim', 'lee']) s.join(member);
  s.cancel('ben');
  s.accept('ida');
  s.told();
  // Three places for joe, kim and lee. Joe is the second time for gus and kim is the third.
  s.cancel('ann');
  assert.deepEqual(s.told(), ['cancelled ann', 'offer joe', 'offer kim']);
  assert.deepEqual(s.list(), ['gus 4', 'joe 1*', 'kim 1*', 'lee 1']);
  s.leave('joe');
  assert.deepEqual(s.told(), []);
  s.leave('gus');
  assert.deepEqual(s.told(), ['offer lee']);

  // Each offer or direct booking behind a waiting group counts once, not once per place.
  const byOffer = studio({ capacity: 4 });
  byOffer.book('ann', 2);
  byOffer.book('ben', 2);
  byOffer.join('gus', 4);
  byOffer.cancel('ann');
  byOffer.told();
  byOffer.join('ida', 2); // #1 (not 2)
  assert.deepEqual(byOffer.told(), ['offer ida']);
  byOffer.leave('ida');
  byOffer.join('joe', 2); // #2 (not 4)
  assert.deepEqual(byOffer.told(), ['offer joe']);
  byOffer.leave('joe');
  byOffer.join('kim', 2); // #3 (not 6)
  assert.deepEqual(byOffer.told(), ['offer kim']);
  byOffer.leave('kim');
  byOffer.join('lee', 1); // now blocked at 3
  assert.deepEqual(byOffer.told(), []);

  const byBook = studio({ capacity: 4 });
  byBook.book('ann', 1);
  byBook.join('gus', 4);
  byBook.book('ida', 2); // #1 (not 2)
  byBook.book('joe', 1); // #2 (not 3)
  byBook.cancel('ida');
  byBook.cancel('joe');
  assert.equal(byBook.book('kim', 2).status, 'booked'); // #3 (would fail if counted per place)
  byBook.cancel('kim');
  throwsError(() => byBook.book('lee', 1), 'ClassFullError');

  const byGrow = studio({ capacity: 4 });
  byGrow.book('ann', 1);
  byGrow.join('gus', 4);
  assert.equal(byGrow.resize('ann', 3).places, 3); // +2 counts as #1 (not 2)
  byGrow.resize('ann', 1);
  byGrow.book('joe', 1); // #2
  assert.equal(byGrow.book('kim', 1).status, 'booked'); // #3
  byGrow.cancel('kim');
  throwsError(() => byGrow.book('lee', 1), 'ClassFullError');
});

test('a direct booking counts as the end of the list', () => {
  const s = studio({ capacity: 2 });
  s.book('ann');
  s.join('gus', 2);
  passOver(s, 3);
  s.told();
  throwsError(() => s.book('dan'), 'ClassFullError');
  s.join('lee');
  assert.deepEqual(s.told(), []);
  s.cancel('ann');
  assert.deepEqual(s.told(), ['cancelled ann', 'offer gus']);
  assert.deepEqual(s.list(), ['gus 2*', 'lee 1']);
});

test('the website only shows places that somebody new can book', () => {
  const s = studio({ capacity: 3 });
  s.book('ann', 2);
  s.join('gus', 2);
  assert.equal(s.free(), 1);
  passOver(s, 3);
  assert.equal(s.free(), 0);
  s.cancel('ann');
  assert.deepEqual(s.list(), ['gus 2*']);
  assert.equal(s.free(), 1);

  // Without tick, freePlaces simulates steps 1 and 2 (including a third pass-over mid-batch) without writing.
  const fresh = studio({ capacity: 4 });
  fresh.book('ann', 2);
  fresh.join('gus', 4);
  passOver(fresh, 1);
  fresh.join('bob', 2); // offered at t=0; gus now has 2 pass-overs
  fresh.join('ida');
  fresh.told();
  fresh.later(4);
  const writesBefore = fresh.file.writes;
  // Bob's offer ended (2 free); ida would take 1 (gus hits 3 pass-overs), so the last 1 is kept.
  assert.equal(fresh.free(), 0);
  // waitlist hides bob's expired offer and does not promote ida.
  assert.deepEqual(fresh.list(), ['gus 4', 'ida 1']);
  // Once the list closes (46h), freePlaces opens up and waitlist is empty — still without tick or writes.
  fresh.later(42);
  assert.deepEqual(fresh.list(), []);
  assert.equal(fresh.free(), 2);
  // Once the class starts (48h), freePlaces is 0.
  fresh.later(2);
  assert.equal(fresh.free(), 0);
  assert.equal(fresh.file.writes, writesBefore);
  assert.deepEqual(fresh.told(), []);

  // A called-off class has 0 free places.
  const off = studio({ capacity: 2 });
  off.book('ann');
  off.desk.callOff(off.classId);
  assert.equal(off.free(), 0);

  // An open offer in another class stops gus from holding up c1 until that offer expires.
  const cross = studio({ capacity: 2 });
  const c2 = cross.add('Sewing', { startsIn: 52 });
  cross.book('ann');
  cross.join('gus', 2);
  passOver(cross, 3);
  assert.equal(cross.free(), 0);
  cross.join('gus', 1, c2);
  cross.told();
  const crossWrites = cross.file.writes;
  assert.equal(cross.free(), 1);
  cross.later(4);
  assert.equal(cross.free(), 0);
  assert.deepEqual(cross.list(c2), []);
  assert.equal(cross.file.writes, crossWrites);
  assert.deepEqual(cross.told(), []);
});

test('a group larger than the class holds up nobody', () => {
  // Prior pass-overs are kept when a class shrinks and immediately apply again when it grows back.
  const s = studio({ capacity: 3 });
  s.book('ann');
  s.book('ben');
  s.join('gus', 3);
  passOver(s, 3);
  assert.equal(s.free(), 0);
  s.told();
  s.desk.setCapacity(s.classId, 2);
  s.cancel('ben');
  assert.equal(s.free(), 1);
  s.book('dan');
  s.cancel('dan');
  s.told();
  s.join('lee');
  assert.deepEqual(s.told(), ['offer lee']);
  s.accept('lee');
  s.told();
  s.desk.setCapacity(s.classId, 3);
  assert.equal(s.free(), 0);
  s.join('max');
  assert.deepEqual(s.told(), []);
  throwsError(() => s.book('max2'), 'ClassFullError');

  // Offers and direct bookings while the class is too small do not increment the pass-over count.
  const g = studio({ capacity: 3 });
  g.book('ann');
  g.book('ben');
  g.join('gus', 3);
  passOver(g, 1); // 1 pass-over while it fits
  g.desk.setCapacity(g.classId, 2);
  g.cancel('ben');
  passOver(g, 3); // must not count while capacity is 2
  g.join('lee'); // offered while capacity is 2; must not count
  g.leave('lee');
  g.desk.setCapacity(g.classId, 3); // ann booked (1), 2 free, gus still at 1 pass-over
  g.told();
  g.join('ida'); // gus -> 2
  g.join('joe'); // gus -> 3
  assert.deepEqual(g.told(), ['offer ida', 'offer joe']);
  g.leave('ida');
  g.join('kim'); // now blocked by gus
  assert.deepEqual(g.told(), []);
});

test('an offer lasts four hours, but only while the list is open', () => {
  const s = studio();
  s.book('ann');
  s.join('bob');
  s.join('cas');
  s.cancel('ann');
  assert.equal(s.desk.waitlist(s.classId)[0].offerEndsAt, s.time.now + 4 * HOUR);
  // The server was down for a while. Cas gets the full four daytime hours from now on (15:00 -> 19:00 UTC).
  s.later(6);
  s.desk.tick();
  assert.deepEqual(s.list(), ['cas 1*']);
  assert.equal(s.desk.waitlist(s.classId)[0].offerEndsAt, s.time.now + 4 * HOUR);

  const soon = studio({ startsIn: 5 });
  soon.join('bob');
  assert.equal(soon.desk.waitlist(soon.classId)[0].offerEndsAt, soon.time.now + 3 * HOUR);
});

test('offers pause overnight between 22:00 and 08:00 UTC', () => {
  const deadlineAt = (iso: string, startsIso = '2026-05-10T12:00:00.000Z') => {
    const s = studio();
    s.time.now = Date.parse(iso);
    const cid = s.desk.addClass({ title: 'Evening', startsAt: Date.parse(startsIso), capacity: 1 }).id;
    return s.desk.joinWaitlist(cid, 'ann').offerEndsAt as number;
  };

  const cases: Array<[string, string, string]> = [
    // Finishing right at 22:00 UTC ends at 22:00 UTC, not 08:00 the next morning.
    ['2026-05-04T18:00:00.000Z', '2026-05-10T12:00:00.000Z', '2026-05-04T22:00:00.000Z'],
    // One millisecond later wraps the last millisecond onto 08:00:00.001 UTC the next day.
    ['2026-05-04T18:00:00.001Z', '2026-05-10T12:00:00.000Z', '2026-05-05T08:00:00.001Z'],
    // Spanning the night: 1.5h before 22:00 + 2.5h after 08:00 = 10:30 UTC.
    ['2026-05-04T20:30:00.000Z', '2026-05-10T12:00:00.000Z', '2026-05-05T10:30:00.000Z'],
    // Made during quiet hours: starts counting at 08:00 UTC -> 12:00 UTC.
    ['2026-05-04T22:00:00.000Z', '2026-05-10T12:00:00.000Z', '2026-05-05T12:00:00.000Z'],
    ['2026-05-04T23:30:00.000Z', '2026-05-10T12:00:00.000Z', '2026-05-05T12:00:00.000Z'],
    ['2026-05-05T07:59:59.999Z', '2026-05-10T12:00:00.000Z', '2026-05-05T12:00:00.000Z'],
    // Still capped at real-time list closing even when closing falls overnight.
    ['2026-05-04T20:00:00.000Z', '2026-05-05T01:00:00.000Z', '2026-05-04T23:00:00.000Z'],
  ];
  for (const [iso, startsIso, expectedIso] of cases) {
    assert.equal(deadlineAt(iso, startsIso), Date.parse(expectedIso));
  }

  // Must stay in UTC even when started in a non-UTC local timezone (including module-load caching).
  const entryUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', 'index.ts')).href;
  const marker = `TZ_RESULT_${randomBytes(8).toString('hex')}:`;
  const probe = `
    const { createBookings, createStore } = await import(process.argv[1]);
    const items = JSON.parse(process.argv[2]);
    const run = () => items.map(([iso, startsIso]) => {
      let text = null;
      const now = Date.parse(iso);
      const desk = createBookings({
        store: createStore({ read: () => text, write: (next) => { text = next; } }),
        notify: () => {},
        clock: () => now,
      });
      const cid = desk.addClass({ title: 'Evening', startsAt: Date.parse(startsIso), capacity: 1 }).id;
      return desk.joinWaitlist(cid, 'ann').offerEndsAt;
    });
    const ny = run();
    process.env.TZ = 'Asia/Tokyo';
    const tokyo = run();
    process.stdout.write('\\n' + process.argv[3] + JSON.stringify({ ny, tokyo }) + '\\n');
  `;
  const probeRun = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', probe, entryUrl, JSON.stringify(cases), marker],
    { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(probeRun.status, 0, probeRun.stderr || probeRun.stdout || String(probeRun.error));
  const line = probeRun.stdout.split('\n').find((l) => l.startsWith(marker));
  assert.ok(line, `missing timezone probe output: ${probeRun.stdout}${probeRun.stderr}`);
  const { ny, tokyo } = JSON.parse(line.slice(marker.length));
  const expected = cases.map(([, , expectedIso]) => Date.parse(expectedIso));
  assert.deepEqual(ny, expected, 'deadlines must use UTC under TZ=America/New_York');
  assert.deepEqual(tokyo, expected, 'deadlines must use UTC under TZ=Asia/Tokyo');

  // Overnight paused offer stays open across classes until the exact paused deadline.
  const s = studio();
  s.time.now = Date.parse('2026-05-04T20:30:00.000Z');
  const c1 = s.desk.addClass({ title: 'C1', startsAt: Date.parse('2026-05-06T12:00:00.000Z'), capacity: 1 }).id;
  const c2 = s.desk.addClass({ title: 'C2', startsAt: Date.parse('2026-05-06T16:00:00.000Z'), capacity: 1 }).id;
  const e1 = s.desk.joinWaitlist(c1, 'ann');
  assert.equal(s.desk.joinWaitlist(c2, 'ann').status, 'waiting');
  s.time.now = Date.parse('2026-05-05T10:29:59.999Z');
  assert.equal(s.desk.freePlaces(c2), 1); // ann still holds c1's paused offer
  s.time.now = Date.parse('2026-05-05T10:30:00.000Z');
  assert.equal(s.desk.freePlaces(c2), 0); // c1's offer just expired, so c2 would offer ann
  throwsError(() => s.desk.acceptOffer(e1.id), 'NoOfferError');
});

test('an offer is over at its end, whether or not tick has run', () => {
  const start = () => {
    const s = studio();
    s.book('ann');
    s.join('bob');
    s.join('cas');
    s.cancel('ann');
    s.told();
    s.later(4);
    return s;
  };
  const intime = start();
  intime.time.now -= 1;
  assert.equal(intime.accept('bob').status, 'booked');

  const late = start();
  throwsError(() => late.accept('bob'), 'NoOfferError');
  assert.deepEqual(late.guests(), []);
  assert.deepEqual(late.list(), ['cas 1*']);

  // Bob is off the list, so he can join again.
  const again = start();
  again.join('bob');
  assert.deepEqual(again.told(), ['offer_ended bob', 'offer cas']);
  assert.deepEqual(again.list(), ['cas 1*', 'bob 1']);

  // Calling acceptOffer on a waiting entry or unknown ID throws NoOfferError and leaves it waiting.
  throwsError(() => again.accept('bob'), 'NoOfferError');
  assert.deepEqual(again.list(), ['cas 1*', 'bob 1']);
  assert.deepEqual(again.guests(), []);
  assert.deepEqual(again.told(), []);
  throwsError(() => again.desk.acceptOffer('w999'), 'NoOfferError');
});

test('an offer can be accepted for fewer places', () => {
  const s = studio({ capacity: 3 });
  s.book('ann', 3);
  s.join('gus', 3);
  s.join('ida');
  s.join('joe');
  s.cancel('ann');
  s.told();
  assert.throws(() => s.accept('gus', 4), RangeError);
  assert.throws(() => s.accept('gus', 0), RangeError);
  assert.deepEqual([s.told(), s.list()], [[], ['gus 3*', 'ida 1', 'joe 1']]);
  assert.equal(s.accept('gus', 1).places, 1);
  assert.deepEqual(s.told(), ['booked gus', 'offer ida', 'offer joe']);
  assert.deepEqual([s.guests(), s.list()], [['gus 1'], ['ida 1*', 'joe 1*']]);
});

test('the list closes two hours before the class', () => {
  const s = studio({ capacity: 2 });
  s.book('ann');
  s.join('gus', 2);
  passOver(s, 3);
  s.join('lee');
  s.told();
  s.later(46);
  s.time.now -= 1;
  s.desk.tick();
  assert.deepEqual(s.told(), []);
  s.time.now += 1;
  s.desk.tick();
  assert.deepEqual(s.told(), ['list_closed gus', 'list_closed lee']);
  assert.deepEqual(s.list(), []);
  throwsError(() => s.join('max'), 'ListClosedError');
  s.book('dan');
  s.cancel('ann');
  s.book('gus');
  assert.deepEqual(s.told(), ['booked dan', 'cancelled ann', 'booked gus']);

  // Without a tick, the next call closes the list. Then bob is free to book.
  const other = studio();
  other.book('ann');
  other.join('bob');
  other.told();
  other.later(46);
  other.cancel('ann');
  other.book('bob');
  assert.deepEqual(other.told(), ['list_closed bob', 'cancelled ann', 'booked bob']);
});

test('a smaller class takes back the offers that no longer fit', () => {
  // The list closes in three hours, so all offers end at the same time.
  const s = studio({ capacity: 6, startsIn: 5 });
  s.book('ann');
  s.book('ben');
  s.book('cas', 3);
  s.book('dan');
  s.join('gus', 3);
  for (const member of ['ida', 'joe', 'kim']) s.join(member);
  s.cancel('ben');
  s.later(0.5);
  s.cancel('cas');
  s.later(0.5);
  s.cancel('dan');
  assert.deepEqual(s.told().filter((m) => m.startsWith('offer')), ['offer ida', 'offer gus', 'offer joe']);
  // Ann and ida need two of four places. The three for gus do not fit any more, the one for joe does.
  s.desk.setCapacity(s.classId, 4);
  assert.deepEqual(s.told(), ['offer_withdrawn gus', 'offer kim']);
  assert.deepEqual(s.list(), ['gus 3', 'ida 1*', 'joe 1*', 'kim 1*']);
  assert.equal(s.desk.waitlist(s.classId)[0].offerEndsAt, null);
  assert.deepEqual(s.guests(), ['ann 1']);

  // Offers made at the exact same moment are checked in list order.
  const tie = studio({ capacity: 3 });
  tie.book('ann', 3);
  tie.join('bob', 1);
  tie.join('cas', 1);
  tie.cancel('ann');
  tie.told();
  tie.desk.setCapacity(tie.classId, 1);
  assert.deepEqual(tie.told(), ['offer_withdrawn cas']);
  assert.deepEqual(tie.list(), ['bob 1*', 'cas 1']);

  // Multiple offers withdrawn in one call emit offer_withdrawn in list order, not offeredAt order.
  const multi = studio({ capacity: 6 });
  multi.book('a', 2);
  multi.book('b', 3);
  multi.book('c', 1);
  multi.join('big', 3);
  multi.join('med', 2);
  multi.join('late', 1);
  multi.cancel('a'); // med offered at t=0
  multi.later(0.5);
  multi.cancel('b'); // big offered at t=0.5
  multi.later(0.5);
  multi.cancel('c'); // late offered at t=1
  multi.told();
  multi.desk.setCapacity(multi.classId, 0);
  // offeredAt order is med, big, late; list order is big, med, late.
  assert.deepEqual(multi.told(), ['offer_withdrawn big', 'offer_withdrawn med', 'offer_withdrawn late']);
  assert.deepEqual(multi.list(), ['big 3', 'med 2', 'late 1']);
});

test('a withdrawn offer keeps its pass-over count', () => {
  // Gus had 2 pass-overs before getting an offer; after withdrawal, joe is #3 and blocks kim in step 4.
  const s = studio({ capacity: 5 });
  s.book('ann');
  s.book('ben', 3);
  s.join('gus', 3);
  passOver(s, 1);
  s.join('ida'); // offered at t=0; gus now has 2 pass-overs
  s.later(1);
  s.cancel('ben'); // gus offered at t=1
  s.join('joe');
  s.join('kim');
  s.told();
  s.desk.setCapacity(s.classId, 4);
  assert.deepEqual(s.told(), ['offer_withdrawn gus', 'offer joe']);
  assert.deepEqual(s.list(), ['gus 3', 'ida 1*', 'joe 1*', 'kim 1']);
  assert.equal(s.free(), 0);

  // With 3 pass-overs before the offer, withdrawal immediately blocks everyone behind in step 4.
  const blocked = studio({ capacity: 5 });
  blocked.book('ann');
  blocked.book('ben', 3);
  blocked.join('gus', 3);
  passOver(blocked, 2);
  blocked.join('ida'); // offered at t=0; gus now has 3 pass-overs
  blocked.later(1);
  blocked.cancel('ben'); // gus offered at t=1
  blocked.join('joe');
  blocked.told();
  blocked.desk.setCapacity(blocked.classId, 4);
  assert.deepEqual(blocked.told(), ['offer_withdrawn gus']);
  assert.equal(blocked.free(), 0);

  // The earlier offer time is cleared, so a later re-offer is treated as newer than offers made in between.
  const reoffer = studio({ capacity: 4, startsIn: 5 });
  reoffer.book('ann');
  reoffer.book('ben', 3);
  reoffer.join('gus', 3);
  reoffer.join('ida');
  reoffer.cancel('ben'); // gus offered at t=0
  reoffer.later(0.5);
  reoffer.desk.setCapacity(reoffer.classId, 2); // gus withdrawn, ida offered at t=0.5
  reoffer.later(0.5);
  reoffer.desk.setCapacity(reoffer.classId, 5); // gus re-offered at t=1
  reoffer.told();
  reoffer.desk.setCapacity(reoffer.classId, 4); // ida (t=0.5) stays, gus (t=1) is withdrawn
  assert.deepEqual(reoffer.told(), ['offer_withdrawn gus']);
  assert.deepEqual(reoffer.list(), ['gus 3', 'ida 1*']);
});

test('calling off a class makes no offers', () => {
  const s = studio({ capacity: 4 });
  for (const member of ['ann', 'ben', 'cas', 'dan']) s.book(member);
  for (const member of ['gus', 'hal', 'ida', 'joe']) s.join(member);
  s.cancel('cas');
  s.later(3);
  s.cancel('dan');
  s.later(1);
  s.told();
  // The offer of gus has just run out, the one of hal is still open.
  s.desk.callOff(s.classId);
  assert.deepEqual(s.told(), [
    'offer_ended gus',
    'cancelled ann',
    'cancelled ben',
    'list_closed hal',
    'list_closed ida',
    'list_closed joe',
  ]);
  assert.deepEqual([s.guests(), s.list()], [[], []]);
  throwsError(() => s.accept('hal'), 'NoOfferError');
  throwsError(() => s.join('kim'), 'ListClosedError');
});

test('calling off a class clears remaining late fees', () => {
  const s = studio({ capacity: 5 });
  const starts = s.time.now + 48 * HOUR;
  s.book('ann', 2);
  s.book('ben');
  s.book('cas');
  s.book('dan');
  s.cancel('dan'); // early, fee 0
  s.later(38);
  // Same timestamp: ben cancels first, ann cancels second.
  s.cancel('ben');
  s.cancel('ann');
  s.join('gus');
  s.join('hal');
  s.messages();
  s.desk.callOff(s.classId);
  assert.deepEqual(s.fees(), [
    'cancelled cas 0',
    'fee_lowered ben 0',
    'fee_lowered ann 0',
    'list_closed gus',
    'list_closed hal',
  ]);
  assert.deepEqual(feeStatement(s.store, starts, starts + 1), []);
  // Calling off a second time emits nothing.
  s.desk.callOff(s.classId);
  assert.deepEqual(s.messages(), []);

  // Also clears late fees when no active bookings remain.
  const empty = studio({ capacity: 1 });
  const emptyStarts = empty.time.now + 48 * HOUR;
  empty.book('ann');
  empty.later(38);
  empty.cancel('ann');
  empty.messages();
  empty.desk.callOff(empty.classId);
  assert.deepEqual(empty.fees(), ['fee_lowered ann 0']);
  assert.deepEqual(feeStatement(empty.store, emptyStarts, emptyStarts + 1), []);
});

test('accepted places lower the fees for late cancellations', () => {
  const s = studio({ capacity: 4 });
  const starts = s.time.now + 48 * HOUR;
  const other = s.add('Sewing', { capacity: 4 });
  s.book('eve', 1, other);
  s.book('ann', 2);
  s.book('ben');
  s.book('dan');
  // Two days before the class it costs nothing (leaves 1 spare empty seat).
  s.cancel('dan');
  s.later(38);
  // Ten hours before the class it does. Same timestamp: ben cancels first, ann has the older booking.
  s.cancel('eve', other);
  s.cancel('ben');
  s.cancel('ann');
  const statement = () => feeStatement(s.store, starts, starts + 1).map((l) => `${l.memberId} ${l.feeCents}`).sort();
  assert.deepEqual(statement(), ['ann 1000', 'ben 500', 'eve 500']);
  s.join('gus', 3);
  s.join('ida'); // holds an open offer; must NOT shrink `empty`
  s.messages();
  // Accepting 1 leaves 3 empty vs 3 unpaid -> 0 lowered.
  s.accept('gus', 1);
  assert.deepEqual(s.fees(), ['booked gus']);
  assert.deepEqual(statement(), ['ann 1000', 'ben 500', 'eve 500']);
  // Accepting 2 brings booked to 3 (empty = 1, unpaid = 3) -> 2 lowered: ben (0), ann (500).
  s.join('kim', 2);
  s.messages();
  s.accept('kim', 2);
  assert.deepEqual(s.fees(), ['booked kim', 'fee_lowered ben 0', 'fee_lowered ann 500']);
  assert.deepEqual(statement(), ['ann 500', 'eve 500']);
  // Accepting the last seat brings empty to 0 (unpaid = 1) -> ann (0).
  s.accept('ida');
  assert.deepEqual(s.fees(), ['booked ida', 'fee_lowered ann 0']);
  assert.deepEqual(statement(), ['eve 500']);

  // Lowering is capped at the places just accepted, even if direct bookings already filled spare seats.
  const capped = studio({ capacity: 3 });
  capped.book('ann');
  capped.book('ben');
  capped.book('cas');
  capped.later(38);
  capped.cancel('ann');
  capped.cancel('ben');
  capped.cancel('cas');
  capped.book('dan', 2);
  capped.join('gus');
  capped.messages();
  capped.accept('gus');
  assert.deepEqual(capped.fees(), ['booked gus', 'fee_lowered ann 0']);
});

test("own accepted places do not lower a member's own late fee", () => {
  const s = studio({ capacity: 3 });
  const starts = s.time.now + 48 * HOUR;
  s.book('ann');
  s.book('ben');
  s.book('cas');
  s.later(38);
  s.cancel('ann');
  s.later(0.5);
  s.cancel('ben');
  s.later(0.5);
  s.cancel('cas');
  s.join('ann', 2);
  s.messages();
  // booked = 2, empty = 1, unpaid = 3 (including ann's own) -> 2 lowered, skipping ann to lower ben and cas.
  s.accept('ann', 2);
  assert.deepEqual(s.fees(), ['booked ann', 'fee_lowered ben 0', 'fee_lowered cas 0']);
  assert.deepEqual(feeStatement(s.store, starts, starts + 1), [{ memberId: 'ann', feeCents: 500 }]);

  // Another member accepting the remaining seat does lower ann's fee.
  s.join('dan');
  s.messages();
  s.accept('dan');
  assert.deepEqual(s.fees(), ['booked dan', 'fee_lowered ann 0']);
  assert.deepEqual(feeStatement(s.store, starts, starts + 1), []);

  // When only ann cancelled late, accepting her own place lowers nothing.
  const solo = studio({ capacity: 1 });
  solo.book('ann');
  solo.later(38);
  solo.cancel('ann');
  solo.join('ann');
  solo.messages();
  solo.accept('ann');
  assert.deepEqual(solo.fees(), ['booked ann']);
});

test('changing booking places works with the waiting list', () => {
  const s = studio({ capacity: 3 });
  const b = s.book('ann');
  assert.throws(() => s.resize('ann', 0), RangeError);
  assert.throws(() => s.resize('ann', 5), RangeError);
  assert.throws(() => s.resize('ann', 1.5), RangeError);
  throwsError(() => s.desk.changePlaces('b999', 2), 'NotFoundError');

  // Same size is a no-op and does not pass over anyone.
  s.book('ben');
  s.join('gus', 2);
  passOver(s, 2); // gus = 2
  s.messages();
  assert.equal(s.resize('ann', 1).places, 1);
  assert.deepEqual(s.messages(), []);
  // Growing counts as a direct booking of the extra places and passes over gus (2 -> 3).
  throwsError(() => s.resize('ann', 3), 'ClassFullError'); // needs 2, only 1 free
  const grown = s.resize('ann', 2);
  assert.equal(grown.places, 2);
  grown.places = 4; // returned value is a copy
  assert.deepEqual(s.guests(), ['ann 2', 'ben 1']);
  assert.deepEqual(s.messages(), []);
  // Shrinking frees places with no early fee; gus has 3 pass-overs so the 1 free place is kept and cannot be re-grown.
  const sStarts = s.time.now + 48 * HOUR;
  const shrunk = s.resize('ann', 1);
  assert.equal(shrunk.places, 1);
  assert.equal(shrunk.feeCents ?? 0, 0);
  assert.deepEqual(feeStatement(s.store, sStarts, sStarts + 1), []);
  assert.equal(s.free(), 0);
  throwsError(() => s.resize('ann', 2), 'ClassFullError');

  // Shrinking enough for gus offers gus and triggers the rule 14 cascade.
  const sh = studio({ capacity: 3 });
  const sh2 = sh.add('Sh2', { capacity: 2, startsIn: 52 });
  sh.book('ann', 3);
  sh.join('gus', 2);
  sh.book('x', 1, sh2);
  sh.join('gus', 2, sh2);
  passOver(sh, 3, sh2);
  sh.join('lee', 1, sh2);
  sh.messages();
  sh.resize('ann', 1);
  assert.deepEqual(sh.tagged(), ['offer gus@Pottery', 'offer lee@Sh2']);

  // Shrinking updates reminders and is allowed while overbooked, with no fee when early.
  const r = studio({ capacity: 3, startsIn: 20 });
  const rStarts = r.time.now + 20 * HOUR;
  r.book('ann', 3);
  r.desk.setCapacity(r.classId, 1);
  const rShrunk = r.resize('ann', 2);
  assert.equal(rShrunk.places, 2);
  assert.equal(rShrunk.feeCents ?? 0, 0);
  assert.deepEqual(feeStatement(r.store, rStarts, rStarts + 1), []);
  assert.equal(r.free(), 0);
  r.messages();
  sendReminders({ store: r.store, notify: r.notify, clock: r.clock });
  assert.equal(r.messages()[0].places, 2);

  // Closed states: cancelled booking, called-off class, started class.
  s.cancel('ann');
  throwsError(() => s.desk.changePlaces(b.id, 1), 'ClassClosedError');
  const off = studio({ capacity: 2 });
  off.book('ann');
  off.desk.callOff(off.classId);
  throwsError(() => off.resize('ann', 2), 'ClassClosedError');
  const started = studio({ capacity: 2 });
  started.book('ann');
  started.later(48);
  throwsError(() => started.resize('ann', 2), 'ClassClosedError');

  // Legacy booking without `places` defaults to 1.
  const leg = studio();
  leg.file.text = JSON.stringify({
    lastId: 2,
    classes: [{ id: 'c1', title: 'Sewing', startsAt: leg.time.now + 48 * HOUR, capacity: 2 }],
    bookings: [{ id: 'b2', classId: 'c1', memberId: 'ann', status: 'booked', bookedAt: leg.time.now }],
  });
  leg.restart();
  assert.equal(leg.desk.changePlaces('b2', 2).places, 2);
  throwsError(() => leg.desk.changePlaces('b2', 3), 'ClassFullError');

  // Late shrink followed by cancel adds to feeCents instead of overwriting; growing does not lower late fees.
  const late = studio({ capacity: 4 });
  late.book('ann', 3);
  late.book('ben');
  late.later(38);
  late.cancel('ben'); // fee 500
  late.messages();
  assert.equal(late.resize('ann', 2).feeCents, 500);
  assert.deepEqual(late.messages(), []);
  assert.equal(late.resize('ann', 3).feeCents, 500); // growing lowers neither ann's nor ben's fee
  assert.deepEqual(late.messages(), []);
  const cancelled = late.cancel('ann');
  assert.equal(cancelled.feeCents, 2000);
  assert.deepEqual(late.fees(), ['cancelled ann 2000']);

  // Exact 12-hour boundary charges no shrink fee; 1 ms inside 12 hours does.
  const bound = studio({ capacity: 3, startsIn: 48 });
  const boundStarts = bound.time.now + 48 * HOUR;
  bound.book('ann', 3);
  bound.later(36);
  const at12 = bound.resize('ann', 2);
  assert.equal(at12.feeCents ?? 0, 0);
  assert.deepEqual(feeStatement(bound.store, boundStarts, boundStarts + 1), []);
  bound.time.now += 1;
  assert.equal(bound.resize('ann', 1).feeCents, 500);
  assert.deepEqual(feeStatement(bound.store, boundStarts, boundStarts + 1), [{ memberId: 'ann', feeCents: 500 }]);

  // Growing ignores oversized entries (rule 4) and entries with open offers elsewhere (rule 13).
  const overBlock = studio({ capacity: 3 });
  overBlock.book('ann', 1);
  overBlock.book('ben', 1);
  overBlock.join('gus', 3);
  passOver(overBlock, 3);
  overBlock.desk.setCapacity(overBlock.classId, 2);
  overBlock.cancel('ben');
  assert.equal(overBlock.resize('ann', 2).places, 2);

  const overCount = studio({ capacity: 3 });
  overCount.book('ann', 1);
  overCount.book('ben', 1);
  overCount.join('gus', 3);
  passOver(overCount, 2);
  overCount.desk.setCapacity(overCount.classId, 2);
  overCount.cancel('ben');
  assert.equal(overCount.resize('ann', 2).places, 2); // must not count against oversized gus
  overCount.resize('ann', 1);
  overCount.desk.setCapacity(overCount.classId, 3);
  assert.equal(overCount.book('dan', 1).status, 'booked'); // gus becomes 3 here
  overCount.cancel('dan');
  throwsError(() => overCount.book('eve', 1), 'ClassFullError');

  const elseBlock = studio({ capacity: 2 });
  const elseBlockOther = elseBlock.add('Other', { startsIn: 52 });
  elseBlock.book('ann', 1);
  elseBlock.join('gus', 2);
  passOver(elseBlock, 3);
  elseBlock.join('gus', 1, elseBlockOther); // offered elsewhere
  assert.equal(elseBlock.resize('ann', 2).places, 2);

  const elseCount = studio({ capacity: 2 });
  const elseCountOther = elseCount.add('Other', { startsIn: 52 });
  elseCount.book('ann', 1);
  elseCount.join('gus', 2);
  passOver(elseCount, 2);
  elseCount.join('gus', 1, elseCountOther); // offered elsewhere
  assert.equal(elseCount.resize('ann', 2).places, 2); // must not count while gus holds offer elsewhere
  elseCount.resize('ann', 1);
  elseCount.leave('gus', elseCountOther);
  assert.equal(elseCount.book('dan', 1).status, 'booked'); // gus becomes 3 here
  elseCount.cancel('dan');
  throwsError(() => elseCount.book('eve', 1), 'ClassFullError');
});

test('late fees from shrinking and cancelling follow event order', () => {
  // Interleaved events across an active booking and a cancelled booking, surviving a restart.
  const s = studio({ capacity: 4 });
  const starts = s.time.now + 48 * HOUR;
  s.book('ann', 3);
  s.book('ben');
  s.later(38);
  s.resize('ann', 2); // event 1: ann, 1 place, t=38
  s.cancel('ben'); // event 2: ben, 1 place, t=38 (same timestamp, after ann)
  s.later(0.5);
  s.resize('ann', 1); // event 3: ann, 1 place, t=38.5
  s.restart();
  const stmt = () => feeStatement(s.store, starts, starts + 1).map((l) => `${l.memberId} ${l.feeCents}`).sort();
  assert.deepEqual(stmt(), ['ann 1000', 'ben 500']);
  s.join('gus', 3);
  s.messages();
  s.accept('gus', 2); // booked=3, empty=1, unpaid=3 -> lowers event 1 (ann) and event 2 (ben)
  assert.deepEqual(s.fees(), ['booked gus', 'fee_lowered ann 500', 'fee_lowered ben 0']);
  assert.deepEqual(stmt(), ['ann 500']);

  // Lowering two interleaved events on the same booking emits one fee_lowered with the final fee, ordered by earliest lowered event.
  const one = studio({ capacity: 4 });
  one.book('ann', 3);
  one.book('ben');
  one.later(38);
  one.resize('ann', 2); // event 1: ann
  one.later(0.5);
  one.cancel('ben'); // event 2: ben
  one.later(0.5);
  one.resize('ann', 1); // event 3: ann
  one.join('gus', 3);
  one.messages();
  one.accept('gus', 3);
  assert.deepEqual(one.fees(), ['booked gus', 'fee_lowered ann 0', 'fee_lowered ben 0']);

  // callOff cancels an active booking with feeCents 0 and then clears its earlier late-shrink fee in event order.
  const off = studio({ capacity: 3 });
  const offStarts = off.time.now + 48 * HOUR;
  off.book('ann', 2);
  off.book('ben');
  off.later(38);
  off.resize('ann', 1); // event 1: ann, still active
  off.later(0.5);
  off.cancel('ben'); // event 2: ben
  off.messages();
  off.desk.callOff(off.classId);
  assert.deepEqual(off.fees(), ['cancelled ann 0', 'fee_lowered ann 0', 'fee_lowered ben 0']);
  assert.deepEqual(feeStatement(off.store, offStarts, offStarts + 1), []);
  off.desk.callOff(off.classId);
  assert.deepEqual(off.messages(), []);

  // Own accepted places skip both the member's shrink event and cancel event while still counting them in unpaid.
  const own = studio({ capacity: 4 });
  const ownStarts = own.time.now + 48 * HOUR;
  own.book('ann', 3);
  own.book('ben');
  own.later(38);
  own.resize('ann', 2); // event 1: ann (1)
  own.later(0.5);
  own.cancel('ben'); // event 2: ben (1)
  own.later(0.5);
  own.cancel('ann'); // event 3: ann (2), total 1500
  own.join('ann', 2);
  own.messages();
  own.accept('ann', 2); // booked=2, empty=2, unpaid=4 -> reduction 2; skips ann's events, lowers ben to 0
  assert.deepEqual(own.fees(), ['booked ann', 'fee_lowered ben 0']);
  assert.deepEqual(feeStatement(own.store, ownStarts, ownStarts + 1), [{ memberId: 'ann', feeCents: 1500 }]);

  // A second lowering call orders by the earliest event lowered in THAT call, not earliest ever.
  const second = studio({ capacity: 4 });
  second.book('ann', 3);
  second.book('ben', 1);
  second.later(38);
  second.resize('ann', 2); // event 1: ann (waived in first call)
  second.later(0.5);
  second.cancel('ben'); // event 2: ben
  second.later(0.5);
  second.resize('ann', 1); // event 3: ann
  second.join('gus', 3);
  second.messages();
  second.accept('gus', 1); // booked=2, empty=2, unpaid=3 -> lowers event 1 (ann)
  assert.deepEqual(second.fees(), ['booked gus', 'fee_lowered ann 500']);
  second.join('ida', 2);
  second.messages();
  second.accept('ida', 2); // booked=4, empty=0, unpaid=2 -> lowers event 2 (ben), then event 3 (ann)
  assert.deepEqual(second.fees(), ['booked ida', 'fee_lowered ben 0', 'fee_lowered ann 0']);

  // One member with two separate late-cancelled bookings gets one fee_lowered per booking.
  const two = studio({ capacity: 2 });
  const twoStarts = two.time.now + 48 * HOUR;
  two.book('ann', 1);
  two.later(38);
  two.cancel('ann'); // booking 1: fee 500 (1 place)
  two.later(0.5);
  two.book('ann', 2);
  two.cancel('ann'); // booking 2: fee 1000 (2 places)
  two.join('ben', 2);
  two.messages();
  two.accept('ben', 2); // booked=2, empty=0, unpaid=3 -> lowers 1 on booking 1 (0) and 1 on booking 2 (500)
  assert.deepEqual(two.fees(), ['booked ben', 'fee_lowered ann 0', 'fee_lowered ann 500']);
  assert.deepEqual(feeStatement(two.store, twoStarts, twoStarts + 1), [{ memberId: 'ann', feeCents: 500 }]);
});

test('a member holds only one open offer across classes', () => {
  const s = studio({ capacity: 1 }); // c1 = Pottery (48h)
  const c2 = s.add('C2', { capacity: 2, startsIn: 52 });
  const c3 = s.add('C3', { capacity: 1, startsIn: 56 });
  const c4 = s.add('C4', { capacity: 1, startsIn: 60 });
  const c5 = s.add('C5', { capacity: 2, startsIn: 64 });
  s.book('ann');
  s.book('ben', 1, c2);
  s.book('ben', 1, c5);
  s.join('gus', 2, c2);
  passOver(s, 3, c2); // gus holds up c2
  s.join('gus', 1); // waiting on c1
  s.cancel('ann'); // gus now holds an open offer on c1
  s.messages();

  // Can join c3 while free (stays waiting) and directly book c4.
  const c3Entry = s.join('gus', 1, c3);
  assert.deepEqual([c3Entry.status, c3Entry.offerEndsAt], ['waiting', null]);
  assert.deepEqual(s.messages(), []);
  assert.equal(s.book('gus', 1, c4).status, 'booked');
  s.messages();

  // Does not hold up c2 while offered in c1, and keeps position when lee gets an offer behind gus.
  s.book('dan', 1, c2);
  s.cancel('dan', c2);
  s.messages();
  s.join('lee', 1, c2);
  assert.deepEqual(s.tagged(), ['offer lee@C2']);
  assert.deepEqual(s.list(c2), ['gus 2', 'lee 1*']);

  // In c5, neither direct bookings nor offers behind gus count as passing gus over while offered in c1.
  s.join('gus', 2, c5);
  passOver(s, 3, c5);
  s.join('yo', 1, c5);
  s.leave('yo', c5);
  s.messages();

  // Once c1's offer reaches offerEndsAt (no tick), it no longer blocks gus or keeps gus from holding up c2.
  s.later(4);
  assert.equal(s.book('d4', 1, c5).status, 'booked'); // gus still had 0 pass-overs in c5
  s.messages();
  // In c2, lee's offer expires (1 free) and gus resumes holding it up.
  throwsError(() => s.book('max', 1, c2), 'ClassFullError');
  assert.deepEqual(s.tagged(), ['offer_ended lee@C2']);
  // In c3, step 2 offers to gus without modifying c1 or sending offer_ended for c1 yet.
  throwsError(() => s.book('max', 1, c3), 'ClassFullError');
  assert.deepEqual(s.tagged(), ['offer gus@C3']);
  // A later tick ends c1's expired offer while keeping gus's new offer in c3 open.
  s.desk.tick();
  assert.deepEqual(s.tagged(), ['offer_ended gus@Pottery']);
  assert.deepEqual(s.list(c3), ['gus 1*']);
});

test('losing an offer checks other waiting lists right away', () => {
  // Leaving c1 finishes c1's step 4 first, skips closed c2, and offers in added order (c3 before c4).
  const s = studio({ capacity: 1 }); // Pottery (48h)
  const c2 = s.add('C2', { startsIn: 3 }); // closes after 1h
  const c3 = s.add('C3', { startsIn: 52 });
  const c4 = s.add('C4', { startsIn: 56 });
  s.join('ann'); // offered on Pottery
  s.join('bob'); // waiting on Pottery
  s.join('ann', 1, c4);
  s.join('ann', 1, c3);
  s.join('ann', 1, c2);
  s.later(1); // C2 is now closed, no tick
  s.messages();
  s.leave('ann');
  assert.deepEqual(s.tagged(), ['offer bob@Pottery', 'offer ann@C3']);
  assert.deepEqual(s.list(c3), ['ann 1*']);
  assert.deepEqual(s.list(c4), ['ann 1']);

  // Follow-up checks classes in added order (even if added before origin) and does not run step 1 there.
  const b = studio({ capacity: 1 }); // Pottery = stale (added 1st, 48h)
  const early = b.add('Early', { startsIn: 52 }); // added 2nd
  const origin = b.add('Origin', { startsIn: 56 }); // added 3rd
  b.join('cas'); // offered on stale at t=0 (ends at t=4)
  b.later(2);
  b.join('ann', 1, origin); // offered on origin at t=2 (ends at t=6)
  b.join('ann'); // waiting on stale behind cas
  b.join('ann', 1, early); // waiting on early (1 free)
  b.later(2); // t=4: cas's offer expired, ann's origin offer is still open
  b.messages();
  b.accept('ann', 1, origin);
  assert.deepEqual(b.tagged(), ['booked ann@Origin', 'offer ann@Early']);

  // setCapacity withdrawal runs Pottery's step 4 (blocked by ann), then W2 offers ann, which marks Pottery again for lee.
  const w = studio({ capacity: 3 });
  const w2 = w.add('W2', { startsIn: 52 });
  w.book('x');
  w.book('y');
  w.join('ann', 2);
  passOver(w, 3);
  w.cancel('y'); // ann offered 2 on Pottery
  w.join('lee'); // waiting on Pottery
  w.join('ann', 1, w2); // waiting on W2 (1 free)
  w.messages();
  w.desk.setCapacity(w.classId, 2);
  assert.deepEqual(w.tagged(), ['offer_withdrawn ann@Pottery', 'offer ann@W2', 'offer lee@Pottery']);
  assert.deepEqual(w.list(), ['ann 2', 'lee 1*']);

  // callOff triggers follow-up on another open class after cancelled, fee_lowered and list_closed.
  const off = studio({ capacity: 2 });
  const off2 = off.add('Off2', { startsIn: 52 });
  off.book('x');
  off.join('ann'); // offered on Pottery
  off.join('ann', 1, off2); // waiting on Off2 (1 free)
  off.messages();
  off.desk.callOff(off.classId);
  assert.deepEqual(off.tagged(), ['cancelled x@Pottery', 'list_closed ann@Pottery', 'offer ann@Off2']);
});

test('getting an offer unblocks other classes in a cascade', () => {
  // Backwards multi-hop cascade C3 -> C2 -> {C1, C4}, picking earliest-added C1 before C4, all saved first.
  // Bob joins C4 before Pottery so waitlist-order FIFO would visit C4 before Pottery.
  const s = studio({ capacity: 2 }); // Pottery = C1 (added 1st)
  const c2 = s.add('C2', { capacity: 2, startsIn: 52 });
  const c3 = s.add('C3', { capacity: 1, startsIn: 56 });
  const c4 = s.add('C4', { capacity: 2, startsIn: 60 });
  s.book('x', 1, c4);
  s.join('bob', 2, c4);
  passOver(s, 3, c4);
  s.join('dan', 1, c4);
  s.book('x');
  s.join('bob', 2);
  passOver(s, 3);
  s.join('cas');
  s.book('x', 1, c2);
  s.join('ann', 2, c2);
  passOver(s, 3, c2);
  s.join('bob', 1, c2);
  s.book('x', 1, c3);
  s.join('ann', 1, c3);
  s.messages();
  const seen: unknown[] = [];
  s.hooks.heard = () => seen.push([s.list(), s.list(c2), s.list(c3), s.list(c4)]);
  s.cancel('x', c3);
  assert.deepEqual(s.tagged(), ['cancelled x@C3', 'offer ann@C3', 'offer bob@C2', 'offer cas@Pottery', 'offer dan@C4']);
  assert.deepEqual(seen, Array(5).fill([['bob 2', 'cas 1*'], ['ann 2', 'bob 1*'], ['ann 1*'], ['bob 2', 'dan 1*']]));

  // joinWaitlist gaining an offer immediately unblocks another class.
  const j = studio({ capacity: 2 });
  const j2 = j.add('J2', { capacity: 1, startsIn: 52 });
  j.book('x');
  j.join('ann', 2);
  passOver(j, 3);
  j.join('lee');
  j.messages();
  j.join('ann', 1, j2);
  assert.deepEqual(j.tagged(), ['offer ann@J2', 'offer lee@Pottery']);

  // tick runs the rule 14 follow-up loop after step 2 across all classes.
  const t = studio({ capacity: 2 });
  const t2 = t.add('T2', { capacity: 1, startsIn: 52 });
  t.book('x');
  t.join('bob', 2);
  passOver(t, 3);
  t.join('cas');
  t.join('ann', 1, t2);
  t.join('bob', 1, t2);
  t.messages();
  t.later(4);
  t.desk.tick();
  assert.deepEqual(t.tagged(), ['offer_ended ann@T2', 'offer bob@T2', 'offer cas@Pottery']);

  // A refused step 3 still triggers the cascade from an offer granted in step 2.
  const r = studio({ capacity: 2 });
  const r2 = r.add('R2', { capacity: 1, startsIn: 52 });
  r.book('x');
  r.join('bob', 2);
  passOver(r, 3);
  r.join('cas');
  r.join('ann', 1, r2);
  r.join('bob', 1, r2);
  r.messages();
  r.later(4);
  throwsError(() => r.book('dan', 1, r2), 'ClassFullError');
  assert.deepEqual(r.tagged(), ['offer_ended ann@R2', 'offer bob@R2', 'offer cas@Pottery']);
});

test('a booking clears conflicting waiting lists and rejects overlaps', () => {
  // Overlap rejection respects durationMinutes (default 120); back-to-back and cancelled bookings are allowed.
  const s = studio({ capacity: 2, startsIn: 48 }); // [48, 50)
  const mid = s.add('Mid', { capacity: 2, startsIn: 49, durationMinutes: 60 }); // [49, 50)
  const after = s.add('After', { capacity: 2, startsIn: 50, durationMinutes: 60 }); // [50, 51)
  const before = s.add('Before', { capacity: 2, startsIn: 47, durationMinutes: 60 }); // [47, 48)
  const edge = s.add('Edge', { capacity: 2, startsIn: 47.5, durationMinutes: 60 }); // [47.5, 48.5)
  s.book('ann');
  throwsError(() => s.book('ann', 1, mid), 'AlreadyBookedError');
  throwsError(() => s.join('ann', 1, mid), 'AlreadyBookedError');
  throwsError(() => s.join('ann', 1, edge), 'AlreadyBookedError');
  assert.equal(s.join('ann', 1, after).status, 'offered');
  assert.equal(s.book('ann', 1, before).status, 'booked');
  s.cancel('ann');
  assert.equal(s.book('ann', 1, mid).status, 'booked');

  // book silently removes an unexpired overlapping offer, freeing both that class and ann's offer slot.
  const b = studio({ capacity: 2, startsIn: 48 }); // Pottery [48, 50)
  const ov = b.add('Ov', { capacity: 1, startsIn: 49 }); // [49, 51)
  const sep = b.add('Sep', { capacity: 1, startsIn: 52 }); // [52, 54)
  b.join('ann', 2); // offered on Pottery
  b.join('bob', 2); // waiting on Pottery
  b.book('x', 1, ov);
  b.join('ann', 1, sep); // waiting on Sep (1 free)
  b.messages();
  // Failed book leaves ann's conflicting offer intact.
  throwsError(() => b.book('ann', 1, ov), 'ClassFullError');
  assert.deepEqual([b.list(), b.list(sep)], [['ann 2*', 'bob 2'], ['ann 1']]);
  b.cancel('x', ov);
  b.messages();
  b.book('ann', 1, ov);
  assert.deepEqual(b.tagged(), ['booked ann@Ov', 'offer bob@Pottery', 'offer ann@Sep']);
  assert.deepEqual([b.list(), b.list(sep)], [['bob 2*'], ['ann 1*']]);

  // acceptOffer silently removes a blocking overlapping waiting entry and triggers rule 14 follow-up;
  // an invalid places RangeError leaves it intact.
  const a = studio({ capacity: 2, startsIn: 48 });
  const a2 = a.add('A2', { capacity: 2, startsIn: 49 });
  const a3 = a.add('A3', { capacity: 1, startsIn: 56 });
  a.join('lee', 1, a3); // offered on A3 at t=0 (ends at t=4), keeps lee waiting on Pottery at t=2
  a.book('x');
  a.join('ann', 2);
  passOver(a, 3);
  a.join('lee', 1);
  a.later(2);
  a.join('ann', 2, a2); // offered on A2 at t=2 (ends at t=6)
  a.later(2); // t=4: lee's A3 offer expired (no tick), ann's A2 offer is still open
  assert.throws(() => a.accept('ann', 3, a2), RangeError);
  assert.deepEqual(a.list(), ['ann 2', 'lee 1']);
  a.messages();
  a.accept('ann', 1, a2);
  assert.deepEqual(a.tagged(), ['booked ann@A2', 'offer lee@Pottery']);
  assert.deepEqual(a.list(), ['lee 1*']);

  // Direct booking removes a blocking waiting entry on an overlapping class and cascades immediately to lee.
  const d = studio({ capacity: 2, startsIn: 48 });
  const d2 = d.add('D2', { capacity: 1, startsIn: 49 });
  d.book('x');
  d.join('ann', 2);
  passOver(d, 3);
  d.join('lee');
  d.messages();
  d.book('ann', 1, d2);
  assert.deepEqual(d.tagged(), ['booked ann@D2', 'offer lee@Pottery']);

  // Closed overlapping classes and already-expired overlapping offers are left for tick.
  const cl = studio({ capacity: 1, startsIn: 47 }); // [47, 49), closes at 45h
  const target = cl.add('Target', { capacity: 1, startsIn: 48 }); // [48, 50), open until 46h
  cl.book('x');
  cl.join('ann');
  cl.later(45);
  cl.messages();
  cl.book('ann', 1, target);
  assert.deepEqual(cl.tagged(), ['booked ann@Target']);
  cl.desk.tick();
  assert.deepEqual(cl.tagged(), ['list_closed ann@Pottery']);

  const ex = studio({ capacity: 1, startsIn: 48 });
  const target2 = ex.add('Target2', { capacity: 1, startsIn: 49 });
  ex.join('ann'); // ends at +4h
  ex.later(4);
  ex.messages();
  ex.book('ann', 1, target2);
  assert.deepEqual(ex.tagged(), ['booked ann@Target2']);
  ex.desk.tick();
  assert.deepEqual(ex.tagged(), ['offer_ended ann@Pottery']);
});

test('all offers that have run out end before places are offered again', () => {
  const s = studio({ capacity: 3 });
  s.book('ann', 2);
  s.book('ben');
  s.join('ida', 2);
  s.join('joe');
  s.join('gus', 3);
  s.join('kim');
  s.cancel('ann');
  s.cancel('ben');
  s.told();
  s.later(4);
  s.desk.tick();
  assert.deepEqual(s.told(), ['offer_ended ida', 'offer_ended joe', 'offer gus']);
  assert.deepEqual(s.list(), ['gus 3*', 'kim 1']);

  // Across classes, tick finishes step 1 for every class before starting step 2, letting members swap.
  const swap = studio({ capacity: 1 });
  const c2 = swap.add('C2', { startsIn: 52 });
  swap.join('bob'); // offered on Pottery
  swap.join('ann', 1, c2); // offered on C2
  swap.join('ann'); // waiting on Pottery
  swap.join('bob', 1, c2); // waiting on C2
  swap.messages();
  swap.later(4);
  const seen: unknown[] = [];
  swap.hooks.heard = () => seen.push([swap.list(), swap.list(c2)]);
  swap.desk.tick();
  assert.deepEqual(swap.tagged(), [
    'offer_ended bob@Pottery',
    'offer_ended ann@C2',
    'offer ann@Pottery',
    'offer bob@C2',
  ]);
  assert.deepEqual(seen, Array(4).fill([['ann 1*'], ['bob 1*']]));
});

test('a call that is refused still brings the class up to date', () => {
  const s = studio();
  const c2 = s.add('C2', { startsIn: 52 });
  s.book('ann');
  s.join('bob');
  s.join('cas');
  s.cancel('ann'); // bob offered on Pottery
  s.join('bob', 1, c2); // waiting on C2 (1 free)
  s.messages();
  s.later(4);
  throwsError(() => s.book('dan'), 'ClassFullError');
  assert.deepEqual(s.tagged(), ['offer_ended bob@Pottery', 'offer cas@Pottery', 'offer bob@C2']);
  s.restart();
  assert.deepEqual([s.guests(), s.list(), s.list(c2)], [[], ['cas 1*'], ['bob 1*']]);
  s.accept('cas');
  assert.deepEqual(s.told(), ['booked cas']);
});

test('everything is saved before the first message goes out', () => {
  const s = studio({ capacity: 2 });
  s.book('ann');
  s.book('ben');
  for (const member of ['gus', 'ida', 'joe']) s.join(member);
  s.cancel('ann');
  s.later(4);
  s.told();
  const seen: unknown[] = [];
  s.hooks.heard = () => seen.push([s.guests(), s.list()]);
  s.cancel('ben');
  assert.deepEqual(s.told(), ['offer_ended gus', 'offer ida', 'cancelled ben', 'offer joe']);
  assert.deepEqual(seen, Array(4).fill([[], ['ida 1*', 'joe 1*']]));

  // Calling off with late fees and a follow-up offer saves everything before the first message.
  const off = studio({ capacity: 3 });
  const starts = off.time.now + 48 * HOUR;
  const off2 = off.add('Off2', { startsIn: 52 });
  off.book('ann');
  off.book('ben');
  off.book('cas');
  off.join('gus');
  off.later(38);
  off.cancel('cas'); // late fee 500; gus offered on Pottery
  off.join('gus', 1, off2); // waiting on Off2 (1 free)
  off.messages();
  const seenOff: unknown[] = [];
  off.hooks.heard = () =>
    seenOff.push([off.guests(), off.list(), off.list(off2), feeStatement(off.store, starts, starts + 1)]);
  off.desk.callOff(off.classId);
  assert.deepEqual(off.tagged(), [
    'cancelled ann@Pottery',
    'cancelled ben@Pottery',
    'fee_lowered cas@Pottery',
    'list_closed gus@Pottery',
    'offer gus@Off2',
  ]);
  assert.deepEqual(seenOff, Array(5).fill([[], [], ['gus 1*'], []]));
});

test('messages keep their order when notify calls the service', () => {
  const s = studio({ capacity: 3 });
  s.book('ann', 3);
  s.join('ida', 2);
  s.join('joe');
  s.join('kim');
  s.told();
  s.hooks.heard = (message) => {
    if (message.kind === 'offer' && message.to === 'ida') s.desk.acceptOffer(message.entryId, 1);
  };
  s.cancel('ann');
  assert.deepEqual(s.told(), ['cancelled ann', 'offer ida', 'offer joe', 'booked ida', 'offer kim']);
  assert.deepEqual([s.guests(), s.list()], [['ida 1'], ['joe 1*', 'kim 1*']]);

  // Also when notify cancels and accepts across classes and then throws.
  const cross = studio({ capacity: 2 });
  const c2 = cross.add('C2', { startsIn: 52 });
  cross.book('ann', 2);
  cross.join('ida');
  cross.join('joe');
  cross.book('x', 1, c2);
  cross.join('ida', 1, c2);
  cross.messages();
  cross.hooks.heard = (message) => {
    if (message.kind === 'offer' && message.to === 'ida' && message.classId === cross.classId) {
      cross.cancel('x', c2); // ida holds Pottery's offer, so she is skipped on C2
      cross.desk.acceptOffer(message.entryId); // frees ida -> follow-up offers ida on C2
      throw new Error('the screen froze');
    }
  };
  cross.cancel('ann');
  assert.deepEqual(cross.tagged(), [
    'cancelled ann@Pottery',
    'offer ida@Pottery',
    'offer joe@Pottery',
    'cancelled x@C2',
    'booked ida@Pottery',
    'offer ida@C2',
  ]);
});

test('a message that fails stops nothing', () => {
  const s = studio({ capacity: 2 });
  s.book('ann', 2);
  s.join('bob');
  s.join('cas');
  s.told();
  s.hooks.heard = (message) => {
    if (message.to !== 'cas') throw new Error('the mail queue is full');
  };
  assert.equal(s.cancel('ann').status, 'cancelled');
  assert.deepEqual(s.told(), ['cancelled ann', 'offer bob', 'offer cas']);
  assert.equal(s.accept('bob').status, 'booked');
  assert.deepEqual(s.told(), ['booked bob']);
  assert.deepEqual([s.guests(), s.list()], [['bob 1'], ['cas 1*']]);
});

test('when saving fails, nothing has changed and nobody is told', () => {
  const s = studio();
  s.book('ann');
  s.join('bob');
  s.told();
  const before = s.file.text;
  s.hooks.saving = () => {
    throw new Error('the disk is full');
  };
  assert.throws(() => s.cancel('ann'));
  s.hooks.saving = () => {};
  assert.equal(s.file.text, before);
  assert.deepEqual([s.told(), s.guests(), s.list()], [[], ['ann 1'], ['bob 1']]);
  s.cancel('ann');
  assert.deepEqual(s.told(), ['cancelled ann', 'offer bob']);

  // Also on a cross-class follow-up after step 1 on a call whose step 3 fails.
  const cross = studio();
  const c2 = cross.add('C2', { startsIn: 52 });
  cross.join('bob');
  cross.join('cas');
  cross.join('bob', 1, c2);
  cross.messages();
  cross.later(4);
  const crossBefore = cross.file.text;
  cross.hooks.saving = () => {
    throw new Error('the disk is full');
  };
  assert.throws(() => cross.book('dan'), (err) => !(err instanceof (api as any).ClassFullError));
  cross.hooks.saving = () => {};
  assert.equal(cross.file.text, crossBefore);
  assert.deepEqual(cross.messages(), []);
  assert.deepEqual([cross.list(), cross.list(c2)], [['cas 1'], ['bob 1']]);

  // Calling off a class is one change as well, whichever write goes wrong.
  for (const broken of [1, 2, 3, 4]) {
    const off = studio({ capacity: 2 });
    off.book('ann');
    off.book('ben');
    off.join('bob');
    off.told();
    let writes = 0;
    off.hooks.saving = () => {
      writes += 1;
      if (writes === broken) throw new Error('the disk is full');
    };
    let failed = false;
    try {
      off.desk.callOff(off.classId);
    } catch {
      failed = true;
    }
    off.hooks.saving = () => {};
    const now = [off.guests(), off.list()];
    if (failed) assert.deepEqual([off.told(), ...now], [[], ['ann 1', 'ben 1'], ['bob 1']]);
    else assert.deepEqual(now, [[], []]);
  }
});

test('a restart changes nothing', () => {
  const s = studio({ capacity: 3 });
  s.book('ann', 2);
  s.join('gus', 3);
  s.join('ida');
  s.restart();
  assert.deepEqual(s.list(), ['gus 3', 'ida 1*']);
  s.accept('ida');
  s.cancel('ida');
  // Joe is the second time for gus and kim is the third.
  for (const member of ['joe', 'kim']) {
    s.join(member);
    s.restart();
    s.leave(member);
  }
  s.told();
  // One place is free now, and it is kept for gus.
  s.join('lee');
  assert.deepEqual([s.told(), s.list()], [[], ['gus 3', 'lee 1']]);

  // Same-timestamp late-cancellation order survives a restart.
  const fees = studio({ capacity: 2 });
  fees.book('ann');
  fees.book('ben');
  fees.later(38);
  fees.cancel('ben');
  fees.cancel('ann');
  fees.restart();
  fees.join('gus');
  fees.messages();
  fees.accept('gus');
  assert.deepEqual(fees.fees(), ['booked gus', 'fee_lowered ben 0']);

  // Original offer times survive a restart when shrinking a class whose offers share offerEndsAt.
  const shrunk = studio({ capacity: 3, startsIn: 5 });
  shrunk.book('ann');
  shrunk.book('ben', 2);
  shrunk.join('gus', 2);
  shrunk.join('ida');
  shrunk.cancel('ann'); // ida offered at t=0
  shrunk.later(0.5);
  shrunk.cancel('ben'); // gus offered at t=0.5
  shrunk.restart();
  shrunk.messages();
  shrunk.desk.setCapacity(shrunk.classId, 2); // ida (t=0) stays, gus (t=0.5) withdrawn
  assert.deepEqual(shrunk.told(), ['offer_withdrawn gus']);
});

test('a data file from before the change opens as it is', () => {
  const s = studio();
  const startsAt = s.time.now + 10 * HOUR;
  const old = {
    lastId: 5,
    classes: [{ id: 'c1', title: 'Sewing', startsAt, capacity: 3 }],
    bookings: [
      { id: 'b2', classId: 'c1', memberId: 'ann', status: 'booked', bookedAt: s.time.now - 3 * HOUR },
      { id: 'b3', classId: 'c1', memberId: 'ben', places: 2, status: 'booked', bookedAt: s.time.now - 3 * HOUR },
      {
        id: 'b4',
        classId: 'c1',
        memberId: 'eve',
        status: 'cancelled',
        bookedAt: s.time.now - 4 * HOUR,
        cancelledAt: s.time.now - HOUR,
        feeCents: 500,
      },
      {
        id: 'b5',
        classId: 'c1',
        memberId: 'fay',
        status: 'cancelled',
        bookedAt: s.time.now - 4 * HOUR,
        cancelledAt: s.time.now - HOUR,
        feeCents: 500,
      },
    ],
  };
  s.file.text = JSON.stringify(old);
  s.restart();
  assert.deepEqual(s.desk.waitlist('c1'), []);
  s.desk.tick();
  const entry = s.desk.joinWaitlist('c1', 'cas');
  assert.equal(entry.status, 'waiting');
  s.told();
  s.desk.cancel('b2'); // late (500)
  assert.deepEqual(s.told(), ['cancelled ann', 'offer cas']);
  s.messages();
  assert.equal(s.desk.acceptOffer(entry.id).memberId, 'cas');
  // booked = 3, empty = 0, unpaid = 3 -> 1 lowered; legacy eve precedes fay in `bookings` order.
  assert.deepEqual(s.fees(), ['booked cas', 'fee_lowered eve 0']);

  // At the exact same timestamp, a legacy cancelled booking comes ahead of a newer late-fee event.
  const tie = studio();
  const tieStarts = tie.time.now + 10 * HOUR;
  tie.file.text = JSON.stringify({
    lastId: 4,
    classes: [{ id: 'c1', title: 'Sewing', startsAt: tieStarts, capacity: 3 }],
    bookings: [
      { id: 'b2', classId: 'c1', memberId: 'ann', places: 1, status: 'booked', bookedAt: tie.time.now - 3 * HOUR },
      { id: 'b3', classId: 'c1', memberId: 'ben', places: 2, status: 'booked', bookedAt: tie.time.now - 3 * HOUR },
      {
        id: 'b4',
        classId: 'c1',
        memberId: 'eve',
        status: 'cancelled',
        bookedAt: tie.time.now - 4 * HOUR,
        cancelledAt: tie.time.now,
        feeCents: 500,
      },
    ],
  });
  tie.restart();
  const wait = tie.desk.joinWaitlist('c1', 'cas');
  tie.desk.cancel('b2'); // new event at tie.time.now, even though b2 appears before b4 in bookings
  tie.messages();
  tie.desk.acceptOffer(wait.id);
  assert.deepEqual(tie.fees(), ['booked cas', 'fee_lowered eve 0']);

  // callOff on a legacy file clears unpaid legacy fees in event order (legacy ahead of newer at same time).
  const off = studio();
  const offStarts = off.time.now + 10 * HOUR;
  off.file.text = JSON.stringify({
    lastId: 4,
    classes: [{ id: 'c1', title: 'Sewing', startsAt: offStarts, capacity: 2 }],
    bookings: [
      { id: 'b2', classId: 'c1', memberId: 'ann', places: 1, status: 'booked', bookedAt: off.time.now - 3 * HOUR },
      { id: 'b3', classId: 'c1', memberId: 'ben', places: 1, status: 'booked', bookedAt: off.time.now - 3 * HOUR },
      {
        id: 'b4',
        classId: 'c1',
        memberId: 'eve',
        status: 'cancelled',
        bookedAt: off.time.now - 4 * HOUR,
        cancelledAt: off.time.now,
        feeCents: 500,
      },
    ],
  });
  off.restart();
  off.desk.cancel('b2'); // new event at off.time.now
  off.messages();
  off.desk.callOff('c1');
  assert.deepEqual(off.fees(), ['cancelled ben 0', 'fee_lowered eve 0', 'fee_lowered ann 0']);
  assert.deepEqual(feeStatement(off.store, offStarts, offStarts + 1), []);

  // callOff also clears a legacy fee when it is the very first mutating call on the file.
  const pure = studio();
  const pureStarts = pure.time.now + 10 * HOUR;
  pure.file.text = JSON.stringify({
    lastId: 3,
    classes: [{ id: 'c1', title: 'Sewing', startsAt: pureStarts, capacity: 2 }],
    bookings: [
      { id: 'b2', classId: 'c1', memberId: 'ann', status: 'booked', bookedAt: pure.time.now - 3 * HOUR },
      {
        id: 'b3',
        classId: 'c1',
        memberId: 'eve',
        status: 'cancelled',
        bookedAt: pure.time.now - 4 * HOUR,
        cancelledAt: pure.time.now - HOUR,
        feeCents: 500,
      },
    ],
  });
  pure.restart();
  pure.messages();
  pure.desk.callOff('c1');
  assert.deepEqual(pure.fees(), ['cancelled ann 0', 'fee_lowered eve 0']);
  assert.deepEqual(feeStatement(pure.store, pureStarts, pureStarts + 1), []);
});

test('members who wait get no reminder', () => {
  const s = studio({ capacity: 2, startsIn: 20 });
  s.book('ann');
  s.book('ben');
  s.join('bob');
  s.join('cas');
  s.cancel('ben');
  s.told();
  const remind = () => sendReminders({ store: s.store, notify: s.notify, clock: s.clock });
  assert.equal(remind(), 1);
  assert.deepEqual(s.told(), ['reminder ann']);
  s.accept('bob');
  s.told();
  assert.equal(remind(), 2);
});

test('a returned entry is a copy that shows the state after the call', () => {
  const s = studio({ capacity: 2 });
  s.book('ann');
  const entry = s.join('bob');
  assert.deepEqual([entry.status, entry.offerEndsAt], ['offered', s.time.now + 4 * HOUR]);
  entry.places = 4;
  const [listed] = s.desk.waitlist(s.classId);
  assert.deepEqual([listed.id, listed.classId, listed.memberId, listed.places], [entry.id, s.classId, 'bob', 1]);
  Object.assign(listed, { status: 'waiting', places: 3 });
  assert.deepEqual(s.list(), ['bob 1*']);
  const booking = s.accept('bob');
  booking.places = 4;
  assert.deepEqual(s.guests(), ['ann 1', 'bob 1']);
});
