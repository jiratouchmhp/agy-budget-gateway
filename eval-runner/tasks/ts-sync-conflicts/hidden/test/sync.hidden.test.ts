import assert from 'node:assert/strict';
import test from 'node:test';
import { backupText, createSync } from '../src/index.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TRASH = 30 * DAY;
const BASE = Date.UTC(2026, 4, 4, 6);

/** Times in this file are minutes on one morning unless `ms` helpers are used. */
const time = (minute: number) => BASE + minute * MINUTE;
const day = (n: number) => BASE + n * DAY;

interface What {
  on?: string;
  after?: { device: string; seq: number };
  set?: Record<string, unknown>;
  addTags?: string[];
  removeTags?: string[];
}
type Made = ReturnType<typeof del> | ReturnType<typeof edit> | ReturnType<typeof undo>;
/** `ahead` is how many minutes the clock of the device is fast. */
type Sent = [device: string, changes: Made[], ahead?: number];

/** `minute` is what the clock of the device showed. */
const edit = (seq: number, minute: number, { on = 'n1', ...what }: What = {}) => ({
  seq, noteId: on, kind: 'edit' as const, madeAt: time(minute), ...what,
});
const del = (seq: number, minute: number, on = 'n1', after?: { device: string; seq: number }) => ({
  seq, noteId: on, kind: 'delete' as const, madeAt: time(minute), ...(after ? { after } : {}),
});
const undo = (seq: number, minute: number, targetSeq: number, on = 'n1', after?: { device: string; seq: number }) => ({
  seq, noteId: on, kind: 'undo' as const, madeAt: time(minute), targetSeq, ...(after ? { after } : {}),
});
const editMs = (seq: number, madeAt: number, { on = 'n1', ...what }: What = {}) => ({
  seq, noteId: on, kind: 'edit' as const, madeAt, ...what,
});
const delMs = (seq: number, madeAt: number, on = 'n1', after?: { device: string; seq: number }) => ({
  seq, noteId: on, kind: 'delete' as const, madeAt, ...(after ? { after } : {}),
});
const undoMs = (seq: number, madeAt: number, targetSeq: number, on = 'n1', after?: { device: string; seq: number }) => ({
  seq, noteId: on, kind: 'undo' as const, madeAt, targetSeq, ...(after ? { after } : {}),
});

function start(saved?: unknown) {
  let now = time(0);
  const clock = () => now;
  let sync = createSync({ clock, saved: saved as never });
  return {
    /** An upload at minute `at` of our clock. `shows` is the clock of the device at that moment. */
    upload(at: number, device: string, changes: Made[], shows = at) {
      now = time(at);
      return sync.push({ device, sentAt: time(shows), changes: changes as never });
    },
    /** An upload at exact epoch milliseconds `atMs`. */
    uploadMs(atMs: number, device: string, changes: Made[], showsMs = atMs) {
      now = atMs;
      return sync.push({ device, sentAt: showsMs, changes: changes as never });
    },
    pull: (since = 0) => sync.pull(since),
    save: () => sync.save(),
    /** What a device sees of a note. */
    see(id = 'n1') {
      const note = sync.pull(0).notes.find((n) => n.id === id);
      if (!note) return 'missing';
      if (note.deleted) return 'deleted';
      const { title, body, pinned, tags } = note;
      return { title, body, pinned, tags };
    },
    /** Visible state of every note, keyed by id, without revisions. */
    seeAll() {
      const out: Record<string, unknown> = {};
      for (const note of sync.pull(0).notes.toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
        out[note.id] = note.deleted
          ? 'deleted'
          : { title: note.title, body: note.body, pinned: note.pinned, tags: note.tags };
      }
      return out;
    },
    rev(id: string) {
      return sync.pull(0).notes.find((n) => n.id === id)?.revision;
    },
    restart() {
      sync = createSync({ clock, saved: JSON.parse(JSON.stringify(sync.save())) });
    },
  };
}

function* orders<T>(items: T[]): Generator<T[]> {
  if (items.length === 0) yield [];
  for (const [i, item] of items.entries()) for (const rest of orders(items.toSpliced(i, 1))) yield [item, ...rest];
}

/** Sends the uploads to a new service, once for every possible order. */
function inEveryOrder(uploads: Sent[], expected: unknown, id = 'n1') {
  for (const order of orders(uploads)) {
    const s = start();
    order.forEach(([device, changes, ahead = 0], i) => s.upload(1000 + i, device, changes, 1000 + i + ahead));
    const names = order.map(([device, changes]) => `${device} ${changes.map((c) => c.seq).join('+')}`);
    assert.deepEqual(s.see(id), expected, `uploads arrived as ${names.join(', ')}`);
  }
}

function assertDelta(
  res: ReturnType<ReturnType<typeof start>['pull']>,
  since: number,
  expectedIds: string[],
) {
  const revs = res.notes.map((n) => n.revision);
  for (let i = 0; i < revs.length; i += 1) {
    assert.ok(revs[i] > since, `expected revision ${revs[i]} > ${since}`);
    if (i > 0) assert.ok(revs[i] > revs[i - 1], `revisions not strictly ascending: ${revs}`);
  }
  assert.deepEqual(res.notes.map((n) => n.id).sort(), [...expectedIds].sort());
  if (revs.length > 0) assert.equal(res.revision, revs[revs.length - 1]);
}

const pinnedIds = (svc: ReturnType<typeof start>) =>
  svc.pull().notes.filter((n) => !n.deleted && n.pinned).map((n) => n.id).sort();

const EMPTY = { title: '', body: '', pinned: false, tags: [] as string[] };

/** A file as the service saved them so far. */
const oldFile = () => ({
  revision: 12,
  devices: { phone: 7, laptop: 3 },
  notes: [
    {
      id: 'n1', revision: 12, deleted: false, title: 'Trip', body: 'Pack', pinned: true,
      tags: ['travel', 'Family'], updatedAt: time(50),
    },
    { id: 'n2', revision: 11, deleted: true, title: '', body: '', pinned: false, tags: [], updatedAt: time(40) },
  ],
});
const TRIP = { title: 'Trip', body: 'Pack', pinned: true, tags: ['travel', 'Family'] };

test('changes to different fields are all kept', () => {
  inEveryOrder(
    [
      ['phone', [edit(1, 10, { set: { title: 'Trip', pinned: true } })]],
      ['laptop', [edit(1, 30, { set: { body: 'Pack bags', pinned: false } })]],
      ['tablet', [edit(1, 20, { set: { title: '', body: 'Draft' } })]],
    ],
    { ...EMPTY, body: 'Pack bags' },
  );
  inEveryOrder(
    [
      ['phone', [edit(1, 10, { set: { title: 'Trip' } })]],
      ['laptop', [edit(1, 30, { set: { body: 'Pack bags' } })]],
      ['tablet', [edit(1, 20, { set: { pinned: true } })]],
    ],
    { ...EMPTY, title: 'Trip', body: 'Pack bags', pinned: true },
  );
});

test('every upload is corrected by its own clock difference', () => {
  const s = start();
  s.upload(100, 'phone', [edit(1, 150, { set: { title: 'Phone' } })], 160);
  s.upload(100, 'reader', [edit(1, 80, { set: { title: 'Reader' } })]);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Phone' });
  s.upload(101, 'laptop', [edit(1, 95, { set: { title: 'Laptop' } })]);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Laptop' });
  s.upload(120, 'phone', [edit(2, 110, { set: { title: 'Phone again' } })]);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Phone again' });
  s.upload(140, 'tablet', [edit(1, 10, { set: { title: 'Tablet' } })], 20);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Tablet' });
});

test('a change from the future counts from the moment of its upload', () => {
  const s = start();
  s.upload(100, 'phone', [edit(1, 1540, { set: { title: 'Phone', body: 'Phone' } })]);
  s.upload(120, 'laptop', [edit(1, 110, { set: { title: 'Laptop' } })]);
  s.upload(121, 'tablet', [edit(1, 95, { set: { body: 'Tablet' } })]);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Laptop', body: 'Phone' });
});

test('a clock that was set back does not turn the changes of a device around', () => {
  const laptop: Sent = ['laptop', [edit(1, 80, { set: { title: 'Laptop' } })]];
  inEveryOrder(
    [
      [
        'phone',
        [
          edit(1, 100, { set: { title: 'First' }, addTags: ['draft'] }),
          edit(2, 60, { set: { title: 'Second' }, removeTags: ['draft'] }),
        ],
      ],
      laptop,
    ],
    { ...EMPTY, title: 'Second' },
  );
  inEveryOrder([['phone', [edit(1, 100, { set: { title: 'First' } }), del(2, 60)]], laptop], 'deleted');
  inEveryOrder(
    [
      ['phone', [edit(1, 100, { set: { pinned: true } })]],
      ['phone', [edit(2, 60, { set: { title: 'Phone' } })]],
      laptop,
    ],
    { ...EMPTY, title: 'Phone', pinned: true },
  );
  const s = start(oldFile());
  s.upload(100, 'phone', [edit(8, 70, { addTags: ['work'] }), edit(9, 40, { set: { title: 'Trip to Rome' } })]);
  assert.deepEqual(s.see(), { ...TRIP, title: 'Trip to Rome', tags: ['travel', 'Family', 'work'] });
});

test('a clock setback carries across notes of the same device', () => {
  const laptop: Sent = ['laptop', [edit(1, 80, { on: 'n2', set: { title: 'Laptop' } })]];
  inEveryOrder(
    [
      ['phone', [edit(1, 100, { on: 'n1', set: { title: 'Other' } })]],
      ['phone', [edit(2, 60, { on: 'n2', set: { title: 'Phone' } })]],
      laptop,
    ],
    { ...EMPTY, title: 'Phone' },
    'n2',
  );

  const file = {
    revision: 12,
    devices: { phone: 7 },
    notes: [
      { id: 'n1', revision: 12, deleted: false, title: 'Trip', body: '', pinned: false, tags: [], updatedAt: time(200) },
      { id: 'n2', revision: 11, deleted: false, title: 'Home', body: '', pinned: false, tags: [], updatedAt: time(80) },
    ],
  };
  const s = start(file);
  s.upload(300, 'phone', [edit(9, 50, { on: 'n2', set: { title: 'Lifted' } })]);
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Home' });
  s.upload(600, 'phone', [edit(7, 500, { on: 'n1', set: { title: 'Old retry' } })]);
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Home' });
  s.upload(601, 'phone', [edit(8, 120, { on: 'n1', set: { title: 'Ignored' } })]);
  assert.deepEqual(s.see('n1'), { ...EMPTY, title: 'Trip' });
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Lifted' });
  assertDelta(s.pull(12), 12, ['n2']);

  const s2 = start(file);
  s2.upload(300, 'laptop', [edit(1, 150, { on: 'n2', set: { title: 'Laptop' } })]);
  s2.upload(301, 'phone', [edit(8, 100, { on: 'n2', set: { title: 'Phone' } })]);
  assert.deepEqual(s2.see('n2'), { ...EMPTY, title: 'Laptop' });

  const s3 = start();
  s3.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { on: 'n1', set: { title: 'Gone' } }),
    delMs(2, day(2), 'n1'),
    editMs(4, day(10), { on: 'n2', set: { title: 'Phone' } }),
  ]);
  s3.uploadMs(day(50), 'laptop', [editMs(1, day(25), { on: 'n2', set: { title: 'Laptop' } })]);
  const before = s3.pull().revision;
  s3.uploadMs(day(51), 'phone', [editMs(3, day(40), { on: 'n1', set: { title: 'Expired' } })]);
  assert.equal(s3.see('n1'), 'deleted');
  assert.deepEqual(s3.see('n2'), { ...EMPTY, title: 'Phone' });
  assertDelta(s3.pull(before), before, ['n2']);
});

test('a change with after counts as later than the change it names', () => {
  // Exact +1 ms: breaks ties even when the device name is smaller and turns a delete into strictly later.
  inEveryOrder(
    [
      ['phone', [edit(1, 100, { set: { title: 'Phone' } })]],
      ['laptop', [edit(1, 100, { set: { title: 'Laptop' }, after: { device: 'phone', seq: 1 } })]],
    ],
    { ...EMPTY, title: 'Laptop' },
  );
  inEveryOrder(
    [
      ['phone', [edit(1, 100, { set: { title: 'Phone' } })]],
      ['laptop', [del(1, 100, 'n1', { device: 'phone', seq: 1 })]],
    ],
    'deleted',
  );
  // Exact +1 ms (not +2 ms): a competitor at 100 + 2 ms still wins.
  const exact = start();
  exact.uploadMs(time(200), 'phone', [editMs(1, time(100), { set: { title: 'Phone' } })]);
  exact.uploadMs(time(200), 'laptop', [editMs(1, time(10), { set: { title: 'Laptop' }, after: { device: 'phone', seq: 1 } })]);
  exact.uploadMs(time(200), 'a', [editMs(1, time(100) + 1, { set: { body: 'Smaller' } })]);
  exact.uploadMs(time(200), 'a', [editMs(2, time(100) + 2, { set: { title: 'TwoMsLater' } })]);
  assert.deepEqual(exact.see(), { ...EMPTY, title: 'TwoMsLater', body: 'Smaller' });
  // At 100 + 1 ms, 'laptop' > 'a', so laptop wins over 'a' at 100 + 1 ms.
  exact.uploadMs(time(200), 'a', [editMs(3, time(100) + 1, { set: { pinned: true } })]);
  exact.uploadMs(time(200), 'z', [editMs(1, time(100) + 1, { on: 'n2', set: { title: 'Z' } })]);
  exact.uploadMs(time(200), 'b', [editMs(1, time(1), { on: 'n2', set: { title: 'B' }, after: { device: 'phone', seq: 1 } })]);
  assert.deepEqual(exact.see('n2'), { ...EMPTY, title: 'Z' });

  // Zig-zag chain alternating between `after` and `seq` across two devices (plus late arrival of root).
  const zigzag: Sent[] = [
    ['phone', [edit(1, 100, { on: 'n1', set: { title: 'Root' } })]], // 100
    ['laptop', [edit(1, 10, { on: 'n2', set: { title: 'L1' }, after: { device: 'phone', seq: 1 } })]], // 100 + 1ms
    ['laptop', [edit(2, 5, { on: 'n3', set: { title: 'L2' } })]], // 100 + 1ms
    ['phone', [edit(2, 10, { on: 'n4', set: { title: 'P2' }, after: { device: 'laptop', seq: 2 } })]], // 100 + 2ms
    ['phone', [edit(3, 1, { on: 'n5', set: { title: 'P3' } })]], // 100 + 2ms
  ];
  for (const order of orders(zigzag)) {
    const s = start();
    order.forEach(([device, changes], i) => s.upload(1000 + i, device, changes));
    s.uploadMs(time(1200), 'z', [editMs(1, time(100) + 1, { on: 'n5', set: { title: 'Z1' } })]);
    s.uploadMs(time(1200), 'z', [editMs(2, time(100) + 2, { on: 'n5', set: { body: 'Z2' } })]);
    assert.deepEqual(s.see('n5'), { ...EMPTY, title: 'P3', body: 'Z2' });
  }

  // `after` is NOT re-clamped to the dependent change's earlier upload time.
  const noReclamp = start();
  noReclamp.upload(80, 'laptop', [edit(1, 50, { set: { title: 'Laptop' }, after: { device: 'phone', seq: 1 } })]);
  noReclamp.upload(200, 'phone', [edit(1, 150, { set: { title: 'Phone' } })]);
  assert.deepEqual(noReclamp.see(), { ...EMPTY, title: 'Laptop' });

  // `after` referencing a change <= old.updatedAt or on a gone note still propagates; oldDevices retry does not.
  const file = {
    revision: 12,
    devices: { phone: 7 },
    notes: [
      { id: 'n1', revision: 12, deleted: false, title: 'Old', body: '', pinned: false, tags: [], updatedAt: time(300) },
      { id: 'n2', revision: 11, deleted: false, title: 'Base', body: '', pinned: false, tags: [], updatedAt: time(100) },
    ],
  };
  const s = start(file);
  s.upload(400, 'laptop', [edit(1, 50, { on: 'n2', set: { title: 'Lifted' }, after: { device: 'phone', seq: 8 } })]);
  s.upload(400, 'tablet', [edit(1, 50, { on: 'n2', set: { body: 'NoLift' }, after: { device: 'phone', seq: 7 } })]);
  s.upload(500, 'phone', [edit(7, 450, { on: 'n1', set: { title: 'Retry' } })]);
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Base' });
  s.upload(501, 'phone', [edit(8, 200, { on: 'n1', set: { title: 'Ignored' } })]);
  assert.deepEqual(s.see('n1'), { ...EMPTY, title: 'Old' });
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Lifted' });
  assertDelta(s.pull(12), 12, ['n2']);

  // `after` can push a bridging edit past 30 days once the root arrives.
  const bridge = start();
  bridge.uploadMs(day(50), 'phone', [editMs(1, day(1), { set: { title: 'Trip' } }), delMs(2, day(2))]);
  bridge.uploadMs(day(50), 'laptop', [editMs(1, day(10), { set: { body: 'Bridge' }, after: { device: 'tablet', seq: 1 } })]);
  assert.deepEqual(bridge.see(), { ...EMPTY, title: 'Trip', body: 'Bridge' });
  bridge.uploadMs(day(51), 'tablet', [editMs(1, day(40), { on: 'n9', set: { title: 'LateRoot' } })]);
  assert.equal(bridge.see(), 'deleted');
});

test('at equal times the name of the device decides', () => {
  inEveryOrder(
    [
      ['phone', [edit(1, 50, { set: { title: 'phone' }, addTags: ['p'] })]],
      ['Tablet', [edit(1, 50, { set: { title: 'Tablet' }, addTags: ['t'] })]],
    ],
    { ...EMPTY, title: 'phone', tags: ['t', 'p'] },
  );
});

test('a change that comes again is not applied again', () => {
  const s = start();
  const first = () => edit(1, 10, { set: { title: 'Phone' }, addTags: ['a'] });
  s.upload(100, 'phone', [first()]);
  s.upload(101, 'laptop', [edit(1, 20, { set: { title: 'Laptop' }, removeTags: ['a'] })]);
  const { revision } = s.pull();
  s.upload(110, 'phone', [first()], 30);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Laptop' });
  assert.deepEqual(s.pull(revision), { notes: [], revision });
  s.upload(120, 'laptop', [edit(2, 50, { on: 'n2', set: { title: 'Laptop' } })]);
  s.upload(121, 'phone', [first(), edit(2, 40, { set: { body: 'New' } }), edit(3, 35, { on: 'n2', set: { title: 'Phone' } })], 120);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Laptop', body: 'New' });
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Laptop' });
});

test('a change that was overtaken still counts', () => {
  const s = start();
  s.upload(100, 'phone', [edit(4, 40, { set: { title: 'Fourth' } })]);
  s.upload(101, 'phone', [edit(1, 10, { set: { title: 'First', body: 'Text' } }), edit(2, 20, { addTags: ['a'] })]);
  s.upload(102, 'phone', [edit(3, 30, { on: 'n2', set: { title: 'Third' } })]);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Fourth', body: 'Text', tags: ['a'] });
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Third' });
});

test('the answer lists every change of the upload', () => {
  const s = start();
  const changes = [
    edit(1, 10, { set: { title: 'One' } }),
    edit(2, 20, { set: { title: 'Two' } }),
    undo(3, 25, 2),
  ];
  const accepted = (at: number, count: number) =>
    [...new Set(s.upload(at, 'phone', changes.slice(0, count)).accepted)].sort((a, b) => a - b);
  assert.deepEqual(accepted(100, 2), [1, 2]);
  assert.deepEqual(accepted(101, 3), [1, 2, 3]);
  assert.deepEqual(accepted(102, 3), [1, 2, 3]);

  const old = start(oldFile());
  const oldRes = old.upload(100, 'phone', [
    edit(6, 40, { set: { title: 'Old' } }),
    edit(7, 45, { set: { title: 'Old' } }),
    edit(8, 60, { set: { title: 'New' } }),
  ]);
  assert.deepEqual([...new Set(oldRes.accepted)].sort((a, b) => a - b), [6, 7, 8]);
});

test('a later edit brings the whole note back', () => {
  const uploads: Sent[] = [
    [
      'phone',
      [edit(1, 10, { set: { title: 'Trip', body: 'Pack', pinned: true }, addTags: ['travel', 'home'] }), del(2, 30)],
    ],
    ['laptop', [edit(1, 40, { set: { body: 'Pack bags' } })]],
  ];
  inEveryOrder(uploads, { title: 'Trip', body: 'Pack bags', pinned: true, tags: ['travel', 'home'] });
  inEveryOrder([...uploads, ['tablet', [del(1, 50)]]], 'deleted');

  for (const nothing of [{}, { set: {} }]) {
    const s = start();
    s.upload(100, 'phone', [edit(1, 10, { set: { title: 'Trip' }, addTags: ['travel'] }), del(2, 20)]);
    s.upload(101, 'laptop', [edit(1, 40, nothing)]);
    assert.deepEqual(s.see(), { ...EMPTY, title: 'Trip', tags: ['travel'] });
    s.upload(102, 'tablet', [del(1, 30)]);
    assert.deepEqual(s.see(), { ...EMPTY, title: 'Trip', tags: ['travel'] });
  }
});

test('an edit from before the delete is kept when it arrives after it', () => {
  const s = start();
  s.upload(100, 'phone', [edit(1, 10, { set: { title: 'Trip' }, addTags: ['travel'] }), del(2, 30)]);
  s.upload(101, 'tablet', [edit(1, 20, { set: { body: 'Pack bags' }, addTags: ['home'] })]);
  assert.equal(s.see(), 'deleted');
  s.upload(102, 'laptop', [edit(1, 40, { set: { pinned: true } })]);
  assert.deepEqual(s.see(), { title: 'Trip', body: 'Pack bags', pinned: true, tags: ['travel', 'home'] });
});

test('an edit wins over a delete at the same time', () => {
  for (const [first, second] of [['phone', 'laptop'], ['laptop', 'phone']]) {
    inEveryOrder(
      [
        [first, [edit(1, 10, { set: { title: 'Trip' } }), del(2, 50)]],
        [second, [edit(1, 50, { set: { body: 'Pack bags' } })]],
      ],
      { ...EMPTY, title: 'Trip', body: 'Pack bags' },
    );
  }
  inEveryOrder([['phone', [edit(1, 50, { set: { title: 'Trip' } }), del(2, 50)]]], 'deleted');
  // When every device touching the note at time 50 ends with a delete, the note is deleted.
  inEveryOrder(
    [
      ['phone', [edit(1, 50, { set: { title: 'Trip' } }), del(2, 50)]],
      ['laptop', [edit(1, 50, { set: { body: 'Pack' } }), del(2, 50)]],
    ],
    'deleted',
  );
  // If one device's highest-seq change at time 50 is an edit, the note stays live even if both deleted at 50.
  for (const [winner, loser] of [['laptop', 'phone'], ['phone', 'laptop']]) {
    inEveryOrder(
      [
        [winner, [del(1, 50), edit(2, 50, { set: { body: 'Back' } })]],
        [loser, [edit(1, 50, { set: { title: 'Trip' } }), del(2, 50)]],
      ],
      { ...EMPTY, title: 'Trip', body: 'Back' },
    );
  }
});

test('a note deleted for 30 days is gone for good', () => {
  const alive = start();
  alive.uploadMs(day(40), 'phone', [editMs(1, day(1), { set: { title: 'Trip' }, addTags: ['travel'] }), delMs(2, day(2))]);
  alive.uploadMs(day(40), 'laptop', [editMs(1, day(2) + TRASH - 1, { set: { body: 'Saved' } })]);
  assert.deepEqual(alive.see(), { ...EMPTY, title: 'Trip', body: 'Saved', tags: ['travel'] });

  const gone = start();
  gone.uploadMs(day(40), 'phone', [editMs(1, day(1), { set: { title: 'Trip' } }), delMs(2, day(2))]);
  const rev = gone.pull().revision;
  gone.uploadMs(day(40), 'laptop', [editMs(1, day(2) + TRASH, { set: { body: 'Too late' } })]);
  gone.uploadMs(day(41), 'laptop', [editMs(2, day(2) + TRASH + MINUTE, { set: { title: 'Still gone' } })]);
  assert.equal(gone.see(), 'deleted');
  assert.deepEqual(gone.pull(rev), { notes: [], revision: rev });

  const onlyDel = start();
  onlyDel.uploadMs(day(40), 'phone', [delMs(1, day(2))]);
  onlyDel.uploadMs(day(40), 'laptop', [editMs(1, day(2) + TRASH, { set: { title: 'Late' } })]);
  assert.equal(onlyDel.see(), 'deleted');

  const tied = start();
  tied.uploadMs(day(50), 'phone', [editMs(1, day(1), { set: { title: 'Trip' } }), delMs(2, day(2))]);
  tied.uploadMs(day(50), 'laptop', [editMs(1, day(2), { set: { body: 'Tie' } })]);
  tied.uploadMs(day(50), 'tablet', [editMs(1, day(40), { set: { pinned: true } })]);
  assert.deepEqual(tied.see(), { title: 'Trip', body: 'Tie', pinned: true, tags: [] });

  const makeOld = () => ({
    revision: 5,
    devices: {},
    notes: [{ id: 'n2', revision: 5, deleted: true, title: 'Ignored', body: '', pinned: true, tags: ['x'], updatedAt: day(2) }],
  });
  const oldGone = start(makeOld());
  oldGone.uploadMs(day(40), 'phone', [editMs(1, day(2) + TRASH, { on: 'n2', set: { title: 'Late' } })]);
  assert.equal(oldGone.see('n2'), 'deleted');
  assert.deepEqual(oldGone.pull(5), { notes: [], revision: 5 });

  const oldAlive = start(makeOld());
  oldAlive.uploadMs(day(40), 'phone', [editMs(1, day(2) + TRASH - 1, { on: 'n2', set: { title: 'Back' } })]);
  assert.deepEqual(oldAlive.see('n2'), { ...EMPTY, title: 'Back' });

  const bridge = start();
  bridge.uploadMs(day(50), 'phone', [editMs(1, day(1), { set: { title: 'Trip' } }), delMs(2, day(2))]);
  const bRev = bridge.pull().revision;
  bridge.uploadMs(day(50), 'laptop', [editMs(1, day(40), { set: { body: 'Later' } })]);
  assert.equal(bridge.see(), 'deleted');
  bridge.uploadMs(day(51), 'tablet', [editMs(1, day(10), {})]);
  assert.deepEqual(bridge.see(), { ...EMPTY, title: 'Trip', body: 'Later' });
  assertDelta(bridge.pull(bRev), bRev, ['n1']);

  const shift = start();
  shift.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { on: 'n2', set: { title: 'Trip' } }),
    delMs(2, day(2), 'n2'),
    editMs(4, day(10), { on: 'n2', set: { body: 'Bridge' } }),
  ]);
  const sRev = shift.pull().revision;
  shift.uploadMs(day(51), 'phone', [editMs(3, day(40), { on: 'n1', set: { title: 'Other' } })]);
  assert.equal(shift.see('n2'), 'deleted');
  assertDelta(shift.pull(sRev), sRev, ['n1', 'n2']);
});

test('a second delete does not restart the 30 days', () => {
  const s = start();
  s.uploadMs(day(50), 'phone', [editMs(1, day(1), { set: { title: 'Trip' } }), delMs(2, day(2))]);
  s.uploadMs(day(50), 'laptop', [delMs(1, day(20))]);
  s.uploadMs(day(50), 'tablet', [editMs(1, day(40), { set: { body: 'Later' } })]);
  assert.equal(s.see(), 'deleted');

  s.uploadMs(day(51), 'reader', [editMs(1, day(10), {})]);
  assert.deepEqual(s.see(), { ...EMPTY, title: 'Trip', body: 'Later' });

  const old = start({
    revision: 3,
    devices: {},
    notes: [{ id: 'n1', revision: 3, deleted: true, title: '', body: '', pinned: false, tags: [], updatedAt: day(2) }],
  });
  old.uploadMs(day(50), 'laptop', [delMs(1, day(20))]);
  old.uploadMs(day(50), 'tablet', [editMs(1, day(40), { set: { title: 'Late' } })]);
  assert.equal(old.see(), 'deleted');

  const sameMs = start();
  sameMs.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { set: { title: 'Trip' } }),
    delMs(2, day(2)),
    editMs(3, day(10), {}),
    delMs(4, day(10)),
  ]);
  sameMs.uploadMs(day(50), 'laptop', [editMs(1, day(35), { set: { body: 'Fresh' } })]);
  assert.deepEqual(sameMs.see(), { ...EMPTY, title: 'Trip', body: 'Fresh' });

  const noRestore = start();
  noRestore.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { set: { title: 'Trip' } }),
    delMs(2, day(2)),
    delMs(3, day(10)),
  ]);
  noRestore.uploadMs(day(50), 'laptop', [editMs(1, day(35), { set: { body: 'Too late' } })]);
  assert.equal(noRestore.see(), 'deleted');
});

test('undo cancels an earlier change within 30 days', () => {
  // Basic undo and out-of-order undo arriving before target; undo of undo does nothing.
  inEveryOrder(
    [
      ['phone', [edit(1, 10, { set: { title: 'A', body: 'B' }, addTags: ['x'] })]],
      ['laptop', [edit(1, 20, { set: { title: 'C' } })]],
      ['phone', [undo(2, 30, 1)]],
      ['phone', [undo(3, 40, 2)]],
    ],
    { ...EMPTY, title: 'C' },
  );

  // Undoing the only change on a note leaves the note existing and empty.
  const only = start();
  only.upload(100, 'phone', [edit(1, 10, { set: { title: 'Temp' } }), undo(2, 20, 1)]);
  assert.deepEqual(only.see(), EMPTY);

  // Wrong note, targetSeq >= seq, or another device's seq cannot be undone; undo does not restore a deleted note.
  const guards = start();
  guards.upload(100, 'phone', [
    edit(1, 10, { set: { title: 'Keep' } }),
    undo(2, 15, 1, 'n2'), // wrong note
    undo(3, 20, 4, 'n1'), // targetSeq >= seq
    edit(4, 25, { set: { body: 'Kept' } }),
  ]);
  // Laptop has no seq 4 (owned only by phone) and its own seq 1 is on n3.
  guards.upload(101, 'laptop', [edit(1, 5, { on: 'n3' }), undo(2, 26, 1, 'n1'), undo(5, 27, 4, 'n1')]);
  assert.deepEqual(guards.see(), { ...EMPTY, title: 'Keep', body: 'Kept' });
  guards.upload(102, 'phone', [
    del(5, 30),
    undo(6, 35, 1), // undoes edit 1, does not restore deleted note
  ]);
  assert.equal(guards.see(), 'deleted');
  guards.upload(103, 'laptop', [edit(6, 40, {})]);
  assert.deepEqual(guards.see(), { ...EMPTY, body: 'Kept' });

  // Exact 30-day window uses effective times (including `after` shifts).
  const okWin = start();
  okWin.uploadMs(day(40), 'phone', [editMs(1, day(1), { set: { title: 'A' } }), undoMs(2, day(1) + TRASH - 1, 1)]);
  assert.deepEqual(okWin.see(), EMPTY);

  const expiredWin = start();
  expiredWin.uploadMs(day(40), 'phone', [editMs(1, day(1), { set: { title: 'A' } }), undoMs(2, day(1) + TRASH, 1)]);
  assert.deepEqual(expiredWin.see(), { ...EMPTY, title: 'A' });

  const shiftedWin = start();
  shiftedWin.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { set: { title: 'A' } }),
    undoMs(2, day(5), 1, 'n1', { device: 'laptop', seq: 1 }),
  ]);
  assert.deepEqual(shiftedWin.see(), EMPTY);
  shiftedWin.uploadMs(day(51), 'laptop', [editMs(1, day(40), { on: 'n9', set: { title: 'Push' } })]);
  assert.deepEqual(shiftedWin.see(), { ...EMPTY, title: 'A' });

  const targetShifted = start();
  targetShifted.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { set: { title: 'A' }, after: { device: 'laptop', seq: 1 } }),
    undoMs(2, day(35), 1),
  ]);
  assert.deepEqual(targetShifted.see(), { ...EMPTY, title: 'A' });
  targetShifted.uploadMs(day(51), 'laptop', [editMs(1, day(10), { on: 'n9', set: { title: 'Lift' } })]);
  assert.deepEqual(targetShifted.see(), EMPTY);

  // Undone changes and undo itself still participate in `seq` and `after` time resolution.
  const prop = start();
  prop.upload(200, 'phone', [
    edit(1, 100, { on: 'n1', set: { title: 'Undone' } }),
    edit(2, 50, { on: 'n5', set: { title: 'AfterCancelledSeq' } }), // pushed to 100 by undone edit 1
    undo(3, 110, 1, 'n1'),
    edit(4, 50, { on: 'n3', set: { title: 'AfterUndoSeq' } }), // pushed to 110 by undo 3
  ]);
  prop.upload(200, 'laptop', [
    edit(1, 10, { on: 'n2', set: { title: 'Lifted' }, after: { device: 'phone', seq: 1 } }),
    edit(2, 10, { on: 'n4', set: { title: 'AfterUndo' }, after: { device: 'phone', seq: 3 } }),
  ]);
  prop.upload(200, 'z', [
    edit(1, 80, { on: 'n2', set: { title: 'Older' } }),
    edit(2, 80, { on: 'n5', set: { title: 'Older' } }),
    edit(3, 105, { on: 'n3', set: { title: 'Older' } }), // beats 100 (edit 1/2), loses to 110 (undo 3)
    edit(4, 105, { on: 'n4', set: { title: 'Older' } }),
  ]);
  assert.deepEqual(prop.see('n1'), EMPTY);
  assert.deepEqual(prop.see('n2'), { ...EMPTY, title: 'Lifted' });
  assert.deepEqual(prop.see('n3'), { ...EMPTY, title: 'AfterUndoSeq' });
  assert.deepEqual(prop.see('n4'), { ...EMPTY, title: 'AfterUndo' });
  assert.deepEqual(prop.see('n5'), { ...EMPTY, title: 'AfterCancelledSeq' });

  // Undoing the first delete moves the 30-day trash timer to the second delete.
  const delUndo = start();
  delUndo.uploadMs(day(50), 'phone', [editMs(1, day(1), { set: { title: 'Trip' } }), delMs(2, day(2))]);
  delUndo.uploadMs(day(50), 'laptop', [delMs(1, day(20))]);
  delUndo.uploadMs(day(50), 'tablet', [editMs(1, day(40), { set: { body: 'Back' } })]);
  assert.equal(delUndo.see(), 'deleted');
  delUndo.uploadMs(day(51), 'phone', [undoMs(3, day(25), 2)]);
  assert.deepEqual(delUndo.see(), { ...EMPTY, title: 'Trip', body: 'Back' });

  // Undoing a full tag add frees the slot for a later tag; undoing a pin un-evicts an older pin; undoing reverts spelling.
  const interact = start();
  interact.upload(200, 'phone', [
    edit(1, 10, { on: 'n1', set: { pinned: true }, addTags: ['Work', 'b', 'c', 'd', 'e'] }),
    edit(2, 20, { on: 'n2', set: { pinned: true } }),
    edit(3, 30, { on: 'n3', set: { pinned: true } }),
  ]);
  interact.upload(200, 'laptop', [
    edit(1, 40, { on: 'n4', set: { pinned: true }, addTags: ['work'] }), // evicts n1, flips spelling to 'work'
    edit(2, 50, { on: 'n1', addTags: ['f'] }), // ignored while n1 has 5 tags
  ]);
  assert.deepEqual(pinnedIds(interact), ['n2', 'n3', 'n4']);
  assert.deepEqual(interact.see('n1'), { title: '', body: '', pinned: false, tags: ['work', 'b', 'c', 'd', 'e'] });
  interact.upload(201, 'laptop', [undo(3, 60, 1, 'n4')]);
  assert.deepEqual(pinnedIds(interact), ['n1', 'n2', 'n3']);
  assert.deepEqual(interact.see('n1'), { ...EMPTY, pinned: true, tags: ['Work', 'b', 'c', 'd', 'e'] });
  interact.upload(201, 'phone', [undo(4, 60, 1, 'n1')]);
  assert.deepEqual(pinnedIds(interact), ['n2', 'n3']);
  assert.deepEqual(interact.see('n1'), { ...EMPTY, tags: ['f'] });

  // Undoing a change that only existed in oldDevices does nothing; no-op undo keeps revision.
  const old = start(oldFile());
  old.upload(100, 'phone', [undo(8, 60, 7, 'n1')]);
  assert.deepEqual(old.see('n1'), TRIP);
  assert.deepEqual(old.pull(12), { notes: [], revision: 12 });
});

test('at most three live notes stay pinned at once', () => {
  const pin = (seq: number, min: number, on: string) => edit(seq, min, { on, set: { pinned: true } });

  // Permanent eviction: deleting or unpinning the 4th note does NOT re-pin the evicted 1st note.
  const s = start();
  s.upload(100, 'phone', [pin(1, 10, 'n1'), pin(2, 20, 'n2'), pin(3, 30, 'n3'), pin(4, 40, 'n4')]);
  assert.deepEqual(pinnedIds(s), ['n2', 'n3', 'n4']);
  s.upload(101, 'phone', [edit(5, 50, { on: 'n1', set: { title: 'Renamed' } })]);
  assert.deepEqual(pinnedIds(s), ['n2', 'n3', 'n4']);
  s.upload(102, 'phone', [del(6, 55, 'n4')]);
  assert.deepEqual(pinnedIds(s), ['n2', 'n3']);

  // A late delete of n3 BEFORE n4 was pinned prevents n1 from ever being evicted.
  s.upload(103, 'laptop', [del(1, 35, 'n3')]);
  assert.deepEqual(pinnedIds(s), ['n1', 'n2']);

  // Explicitly setting pinned to true again re-pins an evicted note.
  const repin = start();
  repin.upload(100, 'phone', [pin(1, 10, 'n1'), pin(2, 20, 'n2'), pin(3, 30, 'n3'), pin(4, 40, 'n4'), pin(5, 70, 'n1')]);
  assert.deepEqual(pinnedIds(repin), ['n1', 'n3', 'n4']);

  // Restore subcase A: deleted while pinned at 10; 4 others pinned while deleted (n2 evicted, n1 untouched);
  // 2 unpinned so only 1 live pin remains -> restoring n1 brings its pin back.
  const rA = start();
  rA.upload(200, 'phone', [
    pin(1, 10, 'n1'), del(2, 15, 'n1'),
    pin(3, 20, 'n2'), pin(4, 30, 'n3'), pin(5, 40, 'n4'), pin(6, 45, 'n5'),
    edit(7, 48, { on: 'n4', set: { pinned: false } }), edit(8, 49, { on: 'n5', set: { pinned: false } }),
    edit(9, 50, { on: 'n1' }),
  ]);
  assert.deepEqual(pinnedIds(rA), ['n1', 'n3']);

  // Restore subcase B: restored with original pin (10) while 3 newer pins (20, 30, 40) are live -> immediately evicted,
  // and stays unpinned even when n4 is deleted afterwards.
  const rB = start();
  rB.upload(200, 'phone', [
    pin(1, 10, 'n1'), del(2, 15, 'n1'),
    pin(3, 20, 'n2'), pin(4, 30, 'n3'), pin(5, 40, 'n4'),
    edit(6, 50, { on: 'n1' }),
    del(7, 60, 'n4'),
  ]);
  assert.deepEqual(pinnedIds(rB), ['n2', 'n3']);

  // Restore subcase C: restored with original pin (35) while (20, 30, 40) are live -> evicts n2 permanently.
  const rC = start();
  rC.upload(200, 'phone', [
    pin(1, 20, 'n2'), pin(2, 30, 'n3'), pin(3, 35, 'n1'), del(4, 38, 'n1'),
    pin(5, 40, 'n4'), edit(6, 50, { on: 'n1' }),
  ]);
  assert.deepEqual(pinnedIds(rC), ['n1', 'n3', 'n4']);

  // Restore subcase D: evicted BEFORE delete stays unpinned when restored even if no notes are pinned.
  const rD = start();
  rD.upload(200, 'phone', [
    pin(1, 10, 'n1'), pin(2, 20, 'n2'), pin(3, 30, 'n3'), pin(4, 40, 'n4'),
    del(5, 42, 'n1'), del(6, 45, 'n4'), edit(7, 50, { on: 'n1' }),
  ]);
  assert.deepEqual(pinnedIds(rD), ['n2', 'n3']);

  // Same-timestamp delete of n1 and pin of n4: n1 is deleted (not evicted), so restoring later brings its pin back.
  const sameT = start();
  sameT.upload(200, 'phone', [pin(1, 10, 'n1'), pin(2, 20, 'n2'), pin(3, 30, 'n3'), del(4, 40, 'n1')]);
  sameT.upload(200, 'laptop', [pin(1, 40, 'n4'), del(2, 50, 'n4'), edit(3, 60, { on: 'n1' })]);
  assert.deepEqual(pinnedIds(sameT), ['n1', 'n2', 'n3']);

  // Equal pin times tie-break by device name (`<`), then seq on the same device.
  const byDev = start();
  byDev.upload(100, 'laptop', [pin(1, 20, 'n1')]);
  byDev.upload(100, 'phone', [pin(1, 20, 'n2')]);
  byDev.upload(100, 'tablet', [pin(1, 30, 'n3'), pin(2, 40, 'n4')]);
  assert.deepEqual(pinnedIds(byDev), ['n2', 'n3', 'n4']);

  const bySeq = start();
  bySeq.upload(100, 'phone', [pin(1, 20, 'n1'), pin(2, 20, 'n2'), pin(3, 20, 'n3'), pin(4, 20, 'n4')]);
  assert.deepEqual(pinnedIds(bySeq), ['n2', 'n3', 'n4']);

  // Cross-note clock setback and `after` lift the pin's effective time.
  const setback = start();
  setback.upload(200, 'phone', [edit(1, 100, { on: 'n9', set: { title: 'Anchor' } }), pin(2, 5, 'n1')]);
  setback.upload(200, 'laptop', [pin(1, 20, 'n2'), pin(2, 30, 'n3'), pin(3, 40, 'n4')]);
  assert.deepEqual(pinnedIds(setback), ['n1', 'n3', 'n4']);

  // Old-file pinned notes are trimmed to 3 before any change runs; deleting Alpha does NOT bring z_old back.
  // updatedAt, revision, `<`, and localeCompare disagree: Alpha (30, rev 2) > apple (20, rev 1) > Zebra (20, rev 3) > z_old (10, rev 4).
  const old = start({
    revision: 4,
    devices: {},
    notes: [
      { id: 'Alpha', revision: 2, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(30) },
      { id: 'apple', revision: 1, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(20) },
      { id: 'Zebra', revision: 3, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(20) },
      { id: 'z_old', revision: 4, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(10) },
    ],
  });
  assert.deepEqual(pinnedIds(old), ['Alpha', 'Zebra', 'apple']);
  assert.equal(old.rev('z_old'), 4);
  old.upload(100, 'a', [del(1, 60, 'Alpha')]);
  assert.deepEqual(pinnedIds(old), ['Zebra', 'apple']);
  // Pinning n5 and n6 at time 20 (while old Alpha at 30 is still alive, before del(Alpha) at 60):
  // n5 beats old Zebra and apple (evicting Zebra, since 'Zebra' < 'apple'); n6 then evicts apple; del(Alpha) at 60 leaves n5 and n6.
  old.upload(101, 'b', [edit(1, 20, { on: 'n5', set: { pinned: true } })]);
  assert.deepEqual(pinnedIds(old), ['apple', 'n5']);
  old.upload(102, 'c', [edit(1, 20, { on: 'n6', set: { pinned: true } })]);
  assert.deepEqual(pinnedIds(old), ['n5', 'n6']);
});

test('indirect changes update the revision of every affected note', () => {
  const s = start();
  const pin = (seq: number, min: number, on: string, pinned = true) => edit(seq, min, { on, set: { pinned } });
  s.upload(100, 'phone', [
    edit(1, 1, { on: 'n5', set: { title: 'Old' } }),
    edit(2, 2, { on: 'n6', addTags: ['Work'] }),
    edit(3, 3, { on: 'n7', addTags: ['a', 'b', 'c', 'd'] }),
    pin(4, 10, 'n1'), pin(5, 20, 'n2'), pin(6, 30, 'n3'),
  ]);
  const r1 = s.pull().revision;

  // Pinning n4 evicts n1 -> both n1 and n4 change.
  s.upload(101, 'phone', [pin(7, 40, 'n4')]);
  assertDelta(s.pull(r1), r1, ['n1', 'n4']);
  const r2 = s.pull().revision;

  // Unpinning n4 leaves n1 permanently unpinned -> only n4 changes.
  s.upload(102, 'phone', [pin(8, 50, 'n4', false)]);
  assertDelta(s.pull(r2), r2, ['n4']);
  const r3 = s.pull().revision;

  // Late delete of n3 at 35 saves n1 from eviction at 40 -> both n1 and n3 change.
  s.upload(103, 'laptop', [del(1, 35, 'n3')]);
  assertDelta(s.pull(r3), r3, ['n1', 'n3']);
  const r4 = s.pull().revision;

  // Restore n3 at 55 (no eviction since n1, n2 are pinned) -> now n1, n2, n3 are pinned.
  s.upload(104, 'laptop', [edit(2, 55, { on: 'n3' })]);
  assertDelta(s.pull(r4), r4, ['n3']);
  const r5 = s.pull().revision;

  // Pinning and unpinning n4 at the exact same timestamp 60 leaves every note unchanged in pull.
  s.upload(105, 'phone', [pin(9, 60, 'n4', true), pin(10, 60, 'n4', false)]);
  assert.deepEqual(s.pull(r5), { notes: [], revision: r5 });

  // Pinning n4 at 70 and unpinning at 71 permanently evicts n1 (n4 ends unpinned) -> only n1 changes!
  s.upload(106, 'phone', [pin(11, 70, 'n4', true), pin(12, 71, 'n4', false)]);
  assertDelta(s.pull(r5), r5, ['n1']);
  const r6 = s.pull().revision;

  // Undoing n4's pin at 70 un-evicts n1 -> only n1 changes back to pinned!
  s.upload(107, 'phone', [undo(13, 75, 11, 'n4')]);
  assertDelta(s.pull(r6), r6, ['n1']);
  const r7 = s.pull().revision;

  // Adding 'work' as 5th tag on n7 flips n6's 'Work' -> 'work' -> both n6 and n7 change.
  s.upload(108, 'tablet', [edit(1, 20, { on: 'n7', addTags: ['work'] })]);
  assertDelta(s.pull(r7), r7, ['n6', 'n7']);
  const r8 = s.pull().revision;

  // Late tag 'e' at 15 on n7 knocks 'work' out at 20 -> n6 reverts to 'Work' -> both n6 and n7 change.
  s.upload(109, 'reader', [edit(1, 15, { on: 'n7', addTags: ['e'] })]);
  assertDelta(s.pull(r8), r8, ['n6', 'n7']);
  const r9 = s.pull().revision;

  // Pinning existing n5 at t=5 (loses to n1, n2, n3? At t=5 n2/n3 aren't pinned yet — pin at t=80 with n1/n2/n3 pinned at 10/20/30 -> use old t=5 after n1/n2/n3 already pinned in old file).
  const old = start({
    revision: 4,
    devices: {},
    notes: [
      { id: 'n1', revision: 1, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(10) },
      { id: 'n2', revision: 2, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(20) },
      { id: 'n3', revision: 3, deleted: false, title: '', body: '', pinned: true, tags: [], updatedAt: time(30) },
      { id: 'n4', revision: 4, deleted: false, title: '', body: '', pinned: false, tags: [], updatedAt: time(1) },
    ],
  });
  old.upload(100, 'phone', [pin(1, 5, 'n4', true)]); // immediately trimmed against old n1/n2/n3
  assert.deepEqual(old.pull(4), { notes: [], revision: 4 });
  assert.ok(r9 > r8);
});

test('tags stand in the order in which they were added', () => {
  inEveryOrder(
    [
      ['phone', [edit(1, 10, { addTags: ['b', 'a'] })]],
      ['laptop', [edit(1, 30, { addTags: ['d', 'a'] })]],
      ['tablet', [edit(1, 20, { addTags: ['c'] })]],
    ],
    { ...EMPTY, tags: ['b', 'a', 'c', 'd'] },
  );
  inEveryOrder(
    [
      ['phone', [edit(1, 10, { addTags: ['home', 'work'] })]],
      ['phone', [edit(2, 30, { removeTags: ['home'] })]],
      ['laptop', [edit(1, 40, { addTags: ['home'] })]],
    ],
    { ...EMPTY, tags: ['work', 'home'] },
  );
  inEveryOrder(
    [['phone', [edit(1, 10, { addTags: ['home', 'work'] }), edit(2, 20, { addTags: ['home'], removeTags: ['home'] })]]],
    { ...EMPTY, tags: ['work', 'home'] },
  );
});

test('upper and lower case make no other tag', () => {
  const uploads: Sent[] = [
    ['phone', [edit(1, 10, { addTags: ['Work', 'home'] })]],
    ['laptop', [edit(1, 20, { addTags: ['work'] })]],
  ];
  inEveryOrder(uploads, { ...EMPTY, tags: ['Work', 'home'] });
  inEveryOrder([...uploads, ['tablet', [edit(1, 30, { removeTags: ['WORK'] })]]], { ...EMPTY, tags: ['home'] });

  const file = oldFile();
  file.notes[0].tags = ['Work', 'home', 'work'];
  const s = start(file);
  assert.deepEqual(s.see(), { ...TRIP, tags: ['Work', 'home'] });
  s.upload(100, 'laptop', [edit(4, 60, { removeTags: ['work'], addTags: ['Home'] })]);
  assert.deepEqual(s.see(), { ...TRIP, tags: ['home'] });
});

test('tags share the spelling of the latest change that added them', () => {
  const s = start();
  s.upload(200, 'phone', [
    edit(1, 10, { on: 'n1', addTags: ['home', 'Work'] }),
    edit(2, 20, { on: 'n2', addTags: ['work', 'WORK'] }), // 'work' added; 'WORK' already on n2
  ]);
  assert.deepEqual(s.see('n1'), { ...EMPTY, tags: ['home', 'work'] });
  assert.deepEqual(s.see('n2'), { ...EMPTY, tags: ['work'] });

  // Adding 'WORK' when n1 already has it does not change global spelling.
  s.upload(201, 'laptop', [edit(1, 30, { on: 'n1', addTags: ['WORK'] })]);
  assert.deepEqual(s.see('n2'), { ...EMPTY, tags: ['work'] });

  // Removing then adding in one change DOES add 'WORK', updating n1's spelling while keeping n1's order.
  s.upload(202, 'laptop', [edit(2, 40, { on: 'n2', removeTags: ['work'], addTags: ['WORK'] })]);
  assert.deepEqual(s.see('n1'), { ...EMPTY, tags: ['home', 'WORK'] });

  // Ignored 6th tag does not change global spelling.
  s.upload(203, 'tablet', [edit(1, 50, { on: 'n3', addTags: ['a', 'b', 'c', 'd', 'e', 'wOrK'] })]);
  assert.deepEqual(s.see('n1'), { ...EMPTY, tags: ['home', 'WORK'] });

  // A deleted note does not get a new revision when spelling changes, and gets the new spelling upon restore.
  s.upload(204, 'tablet', [del(2, 55, 'n1')]);
  const delRev = s.rev('n1');
  s.upload(205, 'tablet', [edit(3, 60, { on: 'n4', addTags: ['Work'] })]);
  assert.equal(s.rev('n1'), delRev);
  s.upload(206, 'tablet', [edit(4, 65, { on: 'n1' })]);
  assert.deepEqual(s.see('n1'), { ...EMPTY, tags: ['home', 'Work'] });

  // Add on a gone-for-good note does not change global spelling until a bridging edit revives it.
  const gone = start();
  gone.uploadMs(day(50), 'phone', [
    editMs(1, day(1), { on: 'n1', addTags: ['Work'] }),
    editMs(2, day(1), { on: 'n2', set: { title: 'Gone' } }),
    delMs(3, day(2), 'n2'),
  ]);
  gone.uploadMs(day(50), 'laptop', [editMs(1, day(40), { on: 'n2', addTags: ['work'] })]);
  assert.deepEqual(gone.see('n1'), { ...EMPTY, tags: ['Work'] });
  gone.uploadMs(day(51), 'tablet', [editMs(1, day(10), { on: 'n2' })]);
  assert.deepEqual(gone.see('n1'), { ...EMPTY, tags: ['work'] });

  // Equal timestamp tie-break uses device name (`<`).
  const tie = start();
  tie.upload(100, 'laptop', [edit(1, 20, { on: 'n1', addTags: ['LAP'] })]);
  tie.upload(100, 'phone', [edit(1, 20, { on: 'n2', addTags: ['lap'] })]);
  assert.deepEqual(tie.see('n1'), { ...EMPTY, tags: ['lap'] });

  // Old files use surviving live tags (after dedupe and 5-tag cap), updatedAt, `<` on id on tie, and lose to real changes.
  const old = start({
    revision: 5,
    devices: {},
    notes: [
      { id: 'z_old', revision: 5, deleted: false, title: '', body: '', pinned: false, tags: ['WoRK'], updatedAt: time(10) }, // older despite largest id & rev
      { id: 'apple', revision: 1, deleted: false, title: '', body: '', pinned: false, tags: ['work'], updatedAt: time(20) }, // 'Zebra' < 'apple' despite lower rev & localeCompare
      { id: 'Zebra', revision: 2, deleted: false, title: '', body: '', pinned: false, tags: ['Work'], updatedAt: time(20) },
      { id: 'n3', revision: 3, deleted: false, title: '', body: '', pinned: false, tags: ['a', 'b', 'c', 'd', 'e', 'WORK'], updatedAt: time(50) }, // WORK dropped by cap
      { id: 'n4', revision: 4, deleted: true, title: '', body: '', pinned: false, tags: ['WoRk'], updatedAt: time(60) }, // deleted ignored
    ],
  });
  assert.deepEqual(old.see('Zebra'), { ...EMPTY, tags: ['work'] });
  // An earlier change (t=10 < 20) does not overwrite old file's t=20 spelling; t=20 change DOES beat old file.
  old.upload(100, 'a', [edit(1, 10, { on: 'n5', addTags: ['wOrK'] })]);
  assert.deepEqual(old.see('Zebra'), { ...EMPTY, tags: ['work'] });
  old.upload(101, 'a', [edit(2, 20, { on: 'n6', addTags: ['Work'] })]);
  assert.deepEqual(old.see('Zebra'), { ...EMPTY, tags: ['Work'] });
});

test('a note keeps at most five tags', () => {
  const s = start();
  s.upload(100, 'phone', [edit(1, 10, { addTags: ['a', 'b', 'c', 'd'] })]);
  s.upload(101, 'phone', [edit(2, 20, { addTags: ['A', 'e', 'E', 'f', 'g'] })]);
  assert.deepEqual(s.see(), { ...EMPTY, tags: ['a', 'b', 'c', 'd', 'e'] });
  const rev = s.pull().revision;

  s.upload(102, 'phone', [edit(3, 25, { addTags: ['h'] })]);
  assert.deepEqual(s.pull(rev), { notes: [], revision: rev });

  s.upload(103, 'phone', [edit(4, 30, { removeTags: ['B'], addTags: ['h', 'i'] })]);
  assert.deepEqual(s.see(), { ...EMPTY, tags: ['a', 'c', 'd', 'e', 'h'] });
  s.upload(104, 'phone', [edit(5, 35, { removeTags: ['A'], addTags: ['a'] })]);
  assert.deepEqual(s.see(), { ...EMPTY, tags: ['c', 'd', 'e', 'h', 'a'] });

  const noResurrect = start();
  noResurrect.upload(100, 'phone', [edit(1, 10, { addTags: ['a', 'b', 'c', 'd', 'e'] })]);
  noResurrect.upload(101, 'phone', [edit(2, 20, { addTags: ['f'] })]);
  noResurrect.upload(102, 'phone', [edit(3, 30, { removeTags: ['a'] })]);
  assert.deepEqual(noResurrect.see(), { ...EMPTY, tags: ['b', 'c', 'd', 'e'] });

  inEveryOrder(
    [
      ['phone', [edit(1, 10, { addTags: ['a', 'b', 'c', 'd'] })]],
      ['laptop', [edit(1, 15, { addTags: ['e'] })]],
      ['tablet', [edit(1, 20, { addTags: ['f'] })]],
      ['tablet', [edit(2, 30, { removeTags: ['a'] })]],
    ],
    { ...EMPTY, tags: ['b', 'c', 'd', 'e'] },
  );

  const file = oldFile();
  file.notes[0].tags = ['Work', 'a', 'work', 'b', 'c', 'd', 'e'];
  assert.deepEqual(start(file).see(), { ...TRIP, tags: ['Work', 'a', 'b', 'c', 'd'] });
});

test('a deleted note is sent without its content', () => {
  const s = start();
  s.upload(100, 'phone', [edit(1, 10, { set: { title: 'Diary', body: 'Private' }, addTags: ['me'] }), del(2, 20)]);
  const { notes, revision } = s.pull();
  assert.deepEqual(notes, [{ id: 'n1', revision, deleted: true }]);
});

test('a note that looks the same keeps its revision', () => {
  const s = start();
  s.upload(100, 'phone', [
    edit(1, 50, { set: { title: 'Trip' }, addTags: ['travel'] }),
    edit(2, 50, { on: 'n2', set: { title: 'Old' } }), del(3, 60, 'n2'),
  ]);
  const { revision } = s.pull();
  const uploads: Array<[string, string, Made[]]> = [
    ['an older title', 'laptop', [edit(1, 40, { set: { title: 'Older' } })]],
    ['the title it has', 'laptop', [edit(2, 70, { set: { title: 'Trip' } })]],
    ['a tag it has', 'laptop', [edit(3, 71, { addTags: ['TRAVEL'] })]],
    ['an older edit to a deleted note', 'tablet', [edit(1, 45, { on: 'n2', set: { body: 'Text' } })]],
    ['pinned and unpinned', 'laptop', [edit(4, 80, { set: { pinned: true } }), edit(5, 81, { set: { pinned: false } })]],
  ];
  for (const [what, device, changes] of uploads) {
    s.upload(101, device, changes);
    assert.deepEqual(s.pull(revision), { notes: [], revision }, what);
  }
  s.upload(102, 'tablet', [edit(2, 46, { on: 'n2', set: { body: 'More' } })]);
  s.upload(102, 'laptop', [edit(6, 90, { set: { pinned: true } })]);
  const next = s.pull(revision);
  assert.deepEqual(next.notes.map((note) => [note.id, note.revision]), [['n1', next.revision]]);
  assert.ok(next.revision > revision);
});

test('every order of uploads gives the same notes', () => {
  inEveryOrder(
    [
      ['phone', [edit(1, 40, { set: { title: 'Trip' }, addTags: ['travel', 'home'] })], 30],
      ['laptop', [edit(1, 20, { set: { body: 'Pack' }, addTags: ['home', 'work'] })]],
      ['phone', [edit(2, 60, { removeTags: ['home'] })], 30],
      ['laptop', [edit(2, 40, { set: { body: 'Pack bags' } }), del(3, 41)]],
      ['tablet', [edit(1, -165, { set: { title: 'Trip to Rome' } })], -200],
      ['tablet', [edit(2, -155, { addTags: ['home'] })], -200],
    ],
    { title: 'Trip to Rome', body: 'Pack bags', pinned: false, tags: ['travel', 'work', 'home'] },
  );

  const cross: Array<[string, Made[]]> = [
    ['phone', [editMs(1, day(15), { on: 'n1', set: { pinned: true }, addTags: ['a', 'b', 'c', 'd', 'e'] })]],
    ['phone', [editMs(2, day(1), { on: 'n2', set: { pinned: true } })]],
    ['laptop', [
      editMs(1, day(1), { on: 'n3', set: { title: 'Keep', pinned: true }, addTags: ['Work'] }),
      delMs(2, day(2), 'n3'),
      editMs(3, day(5), { on: 'n4', set: { pinned: true } }),
      editMs(4, day(6), { on: 'n5', set: { title: 'Temp' }, addTags: ['WORK'] }),
      undoMs(5, day(7), 4, 'n5'),
    ]],
    ['tablet', [
      editMs(1, day(10), { on: 'n3' }),
      editMs(2, day(20), { on: 'n1', addTags: ['f'] }),
      editMs(3, day(25), { on: 'n1', removeTags: ['a'], addTags: ['work'] }),
    ]],
    ['reader', [
      editMs(1, day(40), { on: 'n3', set: { body: 'Alive' } }),
      editMs(2, day(41), { on: 'n2', set: { title: 'Reader' }, after: { device: 'phone', seq: 2 } }),
    ]],
  ];
  const expected = {
    n1: { title: '', body: '', pinned: true, tags: ['b', 'c', 'd', 'e', 'work'] },
    n2: { title: 'Reader', body: '', pinned: true, tags: [] },
    n3: { title: 'Keep', body: 'Alive', pinned: false, tags: ['work'] },
    n4: { title: '', body: '', pinned: true, tags: [] },
    n5: { title: '', body: '', pinned: false, tags: [] },
  };
  for (const order of orders(cross)) {
    const s = start();
    order.forEach(([device, changes], i) => s.uploadMs(day(60) + i * MINUTE, device, changes));
    assert.deepEqual(s.seeAll(), expected);
  }
});

test('a restart makes no difference', () => {
  const initial = () => ({
    revision: 12,
    devices: { phone: 7, laptop: 3 },
    notes: [
      { id: 'n1', revision: 12, deleted: false, title: 'Trip', body: 'Pack', pinned: true, tags: ['travel', 'Family'], updatedAt: day(5) },
      { id: 'n2', revision: 11, deleted: false, title: 'Home', body: '', pinned: false, tags: [], updatedAt: day(2) },
      { id: 'n3', revision: 10, deleted: false, title: 'Three', body: '', pinned: true, tags: [], updatedAt: day(6) },
      { id: 'n4', revision: 9, deleted: false, title: 'Four', body: '', pinned: true, tags: [], updatedAt: day(7) },
      { id: 'n5', revision: 8, deleted: true, title: 'Old', body: '', pinned: true, tags: ['x'], updatedAt: day(2) },
    ],
  });
  const uploads: Array<[number, string, Made[], number]> = [
    // Unresolved `after` arrives before its parent (phone 9) and is persisted across restarts before and after resolution.
    [day(60), 'watch', [editMs(1, day(1), { on: 'n2', set: { body: 'After' }, after: { device: 'phone', seq: 9 } })], day(60)],
    [day(60), 'phone', [editMs(9, day(1), { on: 'n2', set: { title: 'Lifted' } })], day(60)],
    [day(60), 'phone', [editMs(8, day(3), { on: 'n1', set: { title: 'Ignored' } })], day(60)],
    [day(60), 'laptop', [editMs(4, day(8), { on: 'n6', set: { title: 'Draft', pinned: true }, addTags: ['a', 'b', 'c', 'd', 'e'] })], day(60)],
    [day(60), 'tablet', [editMs(1, day(10), { on: 'n6', set: { title: 'Final' } })], day(60)],
    [day(60), 'laptop', [editMs(4, day(8), { on: 'n6', set: { title: 'Draft', pinned: true }, addTags: ['a', 'b', 'c', 'd', 'e'] })], day(30)],
    [day(60), 'tablet', [editMs(2, day(40), { on: 'n5', set: { body: 'Later' }, addTags: ['family'] })], day(60)],
    [day(60), 'reader', [editMs(1, day(10), { on: 'n5', set: { title: 'Back' } })], day(60)],
    [day(60), 'laptop', [delMs(5, day(12), 'n6')], day(60)],
    [day(60), 'phone', [editMs(10, day(15), { on: 'n1', addTags: ['x', 'y', 'z', 'w'] })], day(60)],
    [day(60), 'phone', [editMs(11, day(16), { on: 'n1', removeTags: ['travel'] })], day(60)],
    [day(60), 'phone', [undoMs(12, day(18), 10, 'n1')], day(60)],
  ];
  const run = (restarts: boolean) => {
    const s = start(initial());
    let prev = s.pull().revision;
    const steps = uploads.map(([at, device, changes, shows]) => {
      if (restarts) s.restart();
      s.uploadMs(at, device, changes, shows);
      const delta = s.pull(prev);
      prev = delta.revision;
      return {
        revision: delta.revision,
        changed: delta.notes.map((n) => n.id).sort(),
        all: s.seeAll(),
      };
    });
    if (restarts) s.restart();
    return { steps, final: { pulled: s.pull(), all: s.seeAll() } };
  };
  const withoutRestart = run(false);
  assert.deepEqual(run(true), withoutRestart);
  assert.deepEqual(withoutRestart.final.all, {
    n1: { title: 'Trip', body: 'Pack', pinned: false, tags: ['family'] },
    n2: { title: 'Lifted', body: 'After', pinned: false, tags: [] },
    n3: { title: 'Three', body: '', pinned: true, tags: [] },
    n4: { title: 'Four', body: '', pinned: true, tags: [] },
    n5: { title: 'Back', body: 'Later', pinned: false, tags: ['family'] },
    n6: 'deleted',
  });
});

test('only later changes have an effect on a note from an old file', () => {
  const s = start(oldFile());
  assert.deepEqual(s.pull(), {
    notes: [{ id: 'n2', revision: 11, deleted: true }, { id: 'n1', revision: 12, deleted: false, ...TRIP }],
    revision: 12,
  });
  s.upload(100, 'laptop', [
    edit(4, 35, { on: 'n2', set: { title: 'Older' } }),
    edit(5, 45, { set: { title: 'Older', pinned: false }, addTags: ['old'], removeTags: ['travel'] }),
    del(6, 46),
    edit(7, 50, { set: { title: 'Equal' } }),
  ]);
  assert.deepEqual(s.pull(12), { notes: [], revision: 12 });
  s.upload(101, 'tablet', [
    edit(1, 60, { set: { body: 'Pack bags' }, addTags: ['TRAVEL', 'work'], removeTags: ['family'] }),
    edit(2, 61, { on: 'n2', set: { title: 'Back' } }),
  ]);
  assert.deepEqual(s.see(), { ...TRIP, body: 'Pack bags', tags: ['travel', 'work'] });
  assert.deepEqual(s.see('n2'), { ...EMPTY, title: 'Back' });
});

test('changes that an old file counted already are known', () => {
  const s = start(oldFile());
  const again = edit(7, 90, { set: { title: 'Again' } });
  const r1 = s.upload(100, 'phone', [again, edit(9, 80, { set: { body: 'Pack bags' } })]);
  assert.deepEqual([...new Set(r1.accepted)].sort((a, b) => a - b), [7, 9]);
  assert.deepEqual(s.see(), { ...TRIP, body: 'Pack bags' });
  s.restart();
  const r2 = s.upload(101, 'phone', [edit(6, 91, { set: { title: 'Again' } }), again, edit(8, 70, { addTags: ['work'] })]);
  assert.deepEqual([...new Set(r2.accepted)].sort((a, b) => a - b), [6, 7, 8]);
  assert.deepEqual(s.see(), { ...TRIP, body: 'Pack bags', tags: ['travel', 'Family', 'work'] });
});

/** Empties an object and everything in it, as far as it can be changed. */
function spoil(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const key of Object.keys(value)) {
    spoil((value as Record<string, unknown>)[key]);
    Reflect.deleteProperty(value, key);
  }
  if (Array.isArray(value)) Reflect.set(value, 'length', 0);
}

test('callers can change their objects later', () => {
  const run = (after: (theirs: unknown) => void) => {
    const file = oldFile();
    let s = start(file);
    after(file);
    after(s.pull());
    const dep = [edit(4, 10, { set: { body: 'After' }, addTags: ['summer'], after: { device: 'phone', seq: 8 } })];
    s.upload(100, 'laptop', dep);
    after(dep);
    after(s.pull());
    after(s.save());
    const snap = JSON.parse(JSON.stringify(s.save()));
    s = start(snap);
    after(snap);
    after(s.pull());
    const first = [edit(8, 60, { set: { title: 'Trip to Rome' }, addTags: ['work'], removeTags: ['family'] })];
    s.upload(101, 'phone', first);
    after(first);
    return s.pull();
  };
  assert.deepEqual(run(spoil), run(() => {}));

  const file = oldFile();
  const s = start(file);
  const saved = s.save();
  const text = JSON.stringify(saved);
  const batch = [
    edit(9, 70, { set: { body: 'Pack bags' }, addTags: ['b', 'a'], removeTags: ['z', 'family'] }),
    edit(8, 60, { set: { title: 'Trip to Rome' }, addTags: ['work'], after: { device: 'laptop', seq: 4 } }),
  ];
  const batchText = JSON.stringify(batch);
  s.upload(100, 'phone', batch);
  assert.deepEqual(file, oldFile(), 'the loaded file stays as it was');
  assert.equal(JSON.stringify(saved), text, 'what save() returned stays as it was');
  assert.equal(JSON.stringify(batch), batchText, 'what push() received stays as it was');

  const snap = JSON.parse(JSON.stringify(s.save()));
  const snapText = JSON.stringify(snap);
  const reloaded = start(snap);
  reloaded.upload(101, 'laptop', [edit(4, 65, { set: { pinned: false } })]);
  assert.equal(JSON.stringify(snap), snapText, 'the reloaded saved file stays as it was');
});

test('the backup shows the notes as devices see them', () => {
  const s = start(oldFile());
  s.uploadMs(day(50), 'phone', [
    editMs(8, day(5), { on: 'n1', set: { title: 'Trip to Rome' }, addTags: ['work'] }),
    editMs(9, day(1), { on: 'n2', set: { title: 'Back', body: 'Here' } }),
    editMs(10, day(1), { on: 'n3', set: { title: 'Gone' } }),
    delMs(11, day(2), 'n3'),
    editMs(12, day(7), { on: 'n4', set: { title: 'Mistake' } }),
    undoMs(13, day(8), 12, 'n4'),
  ]);
  s.uploadMs(day(50), 'laptop', [
    editMs(4, day(3), { on: 'n2', set: { title: 'Laptop', body: 'Old' } }),
    editMs(5, day(6), { on: 'n4', set: { title: 'Shopping', body: 'Milk' }, addTags: ['home', 'WORK'] }),
    editMs(6, day(40), { on: 'n3', set: { title: 'Expired' } }),
  ]);
  s.uploadMs(day(50), 'tablet', [
    editMs(1, time(10), { on: 'n1', set: { body: 'After' }, after: { device: 'phone', seq: 8 } }),
  ]);
  const old = {
    revision: 13,
    devices: { phone: 7 },
    notes: [
      { id: 'n1', revision: 12, deleted: false, title: 'Trip', body: 'Pack', pinned: false, tags: ['travel', 'Family', 'TRAVEL', 'a', 'b', 'c', 'd'], updatedAt: time(50) },
      { id: 'n2', revision: 11, deleted: true, title: 'Secret', body: 'X', pinned: false, tags: ['FAMILY'], updatedAt: time(90) },
      { id: 'n3', revision: 13, deleted: false, title: 'Other', body: 'Y', pinned: false, tags: ['family', 'x'], updatedAt: time(60) },
    ],
  };
  const saved = JSON.parse(JSON.stringify(s.save()));
  const oldText = JSON.stringify(old);
  const savedText = JSON.stringify(saved);
  assert.deepEqual(backupText(old as never).split('\n\n').sort(), [
    '# Other\nY\n#family\n#x',
    '# Trip\nPack\n#travel\n#family\n#a\n#b\n#c',
  ]);
  assert.deepEqual(backupText(saved).split('\n\n').sort(), [
    '# Back\nHere',
    '# Shopping\nMilk\n#home\n#WORK',
    '# Trip to Rome\nAfter\n#travel\n#Family\n#WORK',
  ]);
  assert.equal(JSON.stringify(old), oldText, 'backupText leaves old saved files alone');
  assert.equal(JSON.stringify(saved), savedText, 'backupText leaves saved files alone');
  for (const [file, count] of [[old, 2], [saved, 3]] as const) {
    const blocks = start(file).pull().notes.flatMap((note) =>
      note.deleted ? [] : [[`# ${note.title}`, note.body, ...note.tags.map((tag) => `#${tag}`)].join('\n')],
    );
    assert.equal(blocks.length, count);
    assert.deepEqual(backupText(file as never).split('\n\n').sort(), blocks.sort());
  }
});
