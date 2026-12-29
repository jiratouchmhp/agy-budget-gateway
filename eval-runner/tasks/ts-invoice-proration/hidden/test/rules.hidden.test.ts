import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  allocate,
  buildInvoice,
  createCreditNote,
  daysBetween,
  periodDays,
  prorateSeatChange,
  roundCents,
} from '../src/index.ts';

// -0 and 0 are the same amount of money.
const plain = (values: number[]) => values.map((v) => v + 0);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const april = { start: new Date('2026-04-01T00:00:00Z'), end: new Date('2026-05-01T00:00:00Z') };

test('half a cent rounds away from zero', () => {
  assert.deepEqual(plain([2.5, -2.5, 2.4, -2.4, -0.5].map((v) => roundCents(v))), [3, -3, 2, -2, -1]);
});

test('left-over cents go to the largest fractions, earlier lines first', () => {
  assert.deepEqual(plain(allocate(1000, [1, 1, 1])), [334, 333, 333]);
  assert.deepEqual(plain(allocate(200, [1, 1, 1])), [67, 67, 66]);
  assert.deepEqual(plain(allocate(100, [50, 30, 27])), [47, 28, 25]);
  assert.deepEqual(plain(allocate(5, [6, 3, 1])), [3, 2, 0]);
});

test('equal fractions are recognised even when division is inexact', () => {
  assert.deepEqual(plain(allocate(2, [4, 1, 1])), [2, 0, 0]);
  assert.deepEqual(plain(allocate(10, [7, 7, 1, 1, 7, 1])), [3, 3, 1, 0, 3, 0]);
});

test('lines without weight get nothing', () => {
  assert.deepEqual(plain(allocate(100, [1, 1, 1, 0])), [34, 33, 33, 0]);
  assert.deepEqual(plain(allocate(1, [0, 5, 0])), [0, 1, 0]);
});

test('all weights zero means equal shares', () => {
  assert.deepEqual(plain(allocate(100, [0, 0, 0])), [34, 33, 33]);
});

test('a negative amount mirrors the positive one', () => {
  for (const [total, weights] of [[1000, [1, 1, 1]], [5, [6, 3, 1]], [99, [10, 20, 30, 7]]] as const) {
    assert.deepEqual(plain(allocate(-total, weights)), plain(allocate(total, weights).map((v) => -v)));
  }
});

test('days are UTC calendar days', () => {
  assert.equal(daysBetween(new Date('2026-04-10T23:59:00Z'), new Date('2026-04-11T00:01:00Z')), 1);
  assert.equal(daysBetween(new Date('2026-04-10T23:59:00Z'), new Date('2026-05-01T00:00:00Z')), 21);
  assert.equal(periodDays({ start: new Date('2026-02-01T18:00:00Z'), end: new Date('2026-03-01T06:00:00Z') }), 28);

  const entry = new URL('../src/index.ts', import.meta.url).href;
  const script = `
    const write = process.stdout.write.bind(process.stdout);
    const stringify = JSON.stringify;
    const offset = new Date('2026-04-10T23:59:00Z').getTimezoneOffset();
    const { daysBetween, periodDays, prorateSeatChange, remainingDays } = await import(${JSON.stringify(entry)});
    const d = (s) => new Date(s);
    const period = { start: d('2026-04-01T00:00:00Z'), end: d('2026-05-01T00:00:00Z') };
    write(stringify({
      offset,
      values: [
        daysBetween(d('2026-04-10T23:59:00Z'), d('2026-04-11T00:01:00Z')),
        daysBetween(d('2026-04-10T23:59:00Z'), d('2026-05-01T00:00:00Z')),
        daysBetween(d('2026-04-10T01:00:00Z'), d('2026-04-10T10:00:00Z')),
        daysBetween(d('2026-04-10T10:00:00Z'), d('2026-04-10T20:00:00Z')),
        daysBetween(d('2026-03-08T12:00:00Z'), d('2026-03-09T12:00:00Z')),
        periodDays({ start: d('2026-02-01T01:00:00Z'), end: d('2026-03-01T23:00:00Z') }),
        remainingDays(period, d('2026-04-10T23:30:00Z')),
        prorateSeatChange({ period, at: d('2026-04-10T23:30:00Z'), seatPriceCents: 3000, seats: 1 }),
      ],
    }));
  `;
  for (const [tz, sign] of [['America/New_York', 1], ['Asia/Tokyo', -1]] as const) {
    const env = { ...process.env, TZ: tz };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env,
      encoding: 'utf8',
      timeout: 10_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(run.signal, null, `${tz} timed out`);
    assert.equal(run.status, 0, `${tz} failed: ${run.stderr}`);
    const { offset, values } = JSON.parse(run.stdout);
    assert.equal(Math.sign(offset), sign, `expected non-UTC offset for ${tz}, got ${offset}`);
    assert.deepEqual(plain(values), [1, 21, 0, 0, 1, 28, 21, 2100], `wrong result under ${tz}`);
  }
});

test('the time of day does not change a seat charge', () => {
  const charge = (at: string) => prorateSeatChange({ period: april, at: new Date(at), seatPriceCents: 3000, seats: 1 });
  assert.equal(charge('2026-04-10T00:00:00Z'), 2100);
  assert.equal(charge('2026-04-10T23:30:00Z'), 2100);
});

test('a change outside the period costs the full price or nothing', () => {
  const charge = (at: string) => prorateSeatChange({ period: april, at: new Date(at), seatPriceCents: 3000, seats: 1 });
  assert.equal(charge('2026-03-20T10:00:00Z'), 3000);
  assert.equal(charge('2026-04-01T10:00:00Z'), 3000);
  assert.equal(charge('2026-05-01T00:00:00Z') + 0, 0);
  assert.equal(charge('2026-05-09T00:00:00Z') + 0, 0);
});

test('seat charges are rounded once, also when seats are removed', () => {
  const at = new Date('2026-04-30T00:00:00Z');
  assert.equal(prorateSeatChange({ period: april, at, seatPriceCents: 100, seats: 9 }), 30);
  assert.equal(prorateSeatChange({ period: april, at, seatPriceCents: 25, seats: 3 }), 3);
  assert.equal(prorateSeatChange({ period: april, at, seatPriceCents: 25, seats: -3 }), -3);
});

test('invoice tax is the sum of the line taxes', () => {
  const lines = ['a', 'b', 'c'].map((id) => ({ id, amountCents: 105 }));
  const invoice = buildInvoice({ lines, taxBps: 1000 });
  assert.deepEqual(invoice.lines.map((l) => l.taxCents), [11, 11, 11]);
  assert.equal(invoice.taxCents, 33);
  assert.equal(invoice.totalCents, 348);
});

test('adjustment lines take no discount and exempt lines carry no tax', () => {
  const invoice = buildInvoice({
    lines: [
      { id: 'a', amountCents: 1000 },
      { id: 'fix', amountCents: -205 },
      { id: 'exempt', amountCents: 1000, taxExempt: true },
    ],
    discountCents: 101,
    taxBps: 1000,
  });
  assert.deepEqual(plain(invoice.lines.map((l) => l.discountCents)), [51, 0, 50]);
  assert.deepEqual(plain(invoice.lines.map((l) => l.taxCents)), [95, -21, 0]);
  assert.equal(invoice.netCents, 1694);
  assert.equal(invoice.totalCents, 1694 + 74);
});

test('a discount is cut to what the lines can carry', () => {
  const invoice = buildInvoice({
    lines: [{ id: 'a', amountCents: 300 }, { id: 'fix', amountCents: -50 }, { id: 'b', amountCents: 200 }],
    discountCents: 9000,
    taxBps: 0,
  });
  assert.deepEqual(plain(invoice.lines.map((l) => l.netCents)), [0, -50, 0]);
});

test('a credit note splits by line total and then by net and tax', () => {
  const lines = ['a', 'b', 'c'].map((id) => ({ id, amountCents: 100 }));
  const invoice = buildInvoice({ lines, taxBps: 2500 });
  const note = createCreditNote(invoice, 100);
  assert.deepEqual(note.lines.map((l) => l.netCents + l.taxCents), [-34, -33, -33]);
  // 34 splits 27.2 : 6.8 and 33 splits 26.4 : 6.6
  assert.deepEqual(note.lines.map((l) => [l.netCents, l.taxCents]), [[-27, -7], [-26, -7], [-26, -7]]);
  assert.equal(note.totalCents, -100);

  // Unequal, discounted, mixed taxed and tax-exempt lines: totals are 600, 500, 300.
  const mixed = buildInvoice({
    lines: [
      { id: 'a', amountCents: 1000 },
      { id: 'b', amountCents: 1000, taxExempt: true },
      { id: 'c', amountCents: 500 },
    ],
    discountCents: 1250,
    taxBps: 2000,
  });
  const mixedNote = createCreditNote(mixed, 700);
  assert.deepEqual(plain(mixedNote.lines.map((l) => l.netCents + l.taxCents)), [-300, -250, -150]);
  assert.deepEqual(
    mixedNote.lines.map((l) => [l.id, l.netCents + 0, l.taxCents + 0]),
    [['a', -250, -50], ['b', -250, 0], ['c', -125, -25]],
  );
  assert.equal(mixedNote.totalCents, -700);

  // Discount rounding leaves unequal nets (1 and 2) on equal amounts (10 and 10), without tax.
  const discounted = buildInvoice({
    lines: [{ id: 'a', amountCents: 10 }, { id: 'b', amountCents: 10 }],
    discountCents: 17,
    taxBps: 0,
  });
  const discountedNote = createCreditNote(discounted, 3);
  assert.deepEqual(
    discountedNote.lines.map((l) => [l.id, l.netCents + 0, l.taxCents + 0]),
    [['a', -1, 0], ['b', -2, 0]],
  );
  assert.equal(discountedNote.totalCents, -3);
});

test('equal halves inside a credited line still add up', () => {
  const invoice = buildInvoice({ lines: [{ id: 'a', amountCents: 100 }], taxBps: 10_000 });
  const [{ netCents, taxCents }] = createCreditNote(invoice, 3).lines;
  // 1.5 and 1.5. The document does not say which of the two gets the last cent.
  assert.deepEqual([netCents, taxCents].sort((a, b) => b - a), [-1, -2]);
});

test('adjustment lines are left out of a credit note', () => {
  const invoice = buildInvoice({
    lines: [{ id: 'a', amountCents: 1000 }, { id: 'fix', amountCents: -100 }, { id: 'b', amountCents: 1000 }],
    taxBps: 0,
  });
  const note = createCreditNote(invoice, 1900);
  // To take no part can mean a line with zero or no line at all.
  const net = Object.fromEntries(note.lines.map((l) => [l.id, l.netCents + 0]));
  assert.deepEqual({ fix: 0, ...net }, { a: -950, fix: 0, b: -950 });
  assert.equal(sum(note.lines.map((l) => l.netCents + l.taxCents)), -1900);
});

test('credit notes together never exceed the invoice', () => {
  const invoice = buildInvoice({ lines: [{ id: 'a', amountCents: 1000 }], taxBps: 0 });
  const credit = (cents: number) => createCreditNote({ ...invoice, creditedCents: 700 }, cents);
  assert.equal(credit(300).totalCents, -300);
  // The rule is about the sum. Refusing 301 keeps it, and so does crediting only the 300 that are left.
  let over: ReturnType<typeof createCreditNote> | undefined;
  let threw = false;
  try {
    over = credit(301);
  } catch {
    threw = true;
  }
  if (!threw) {
    assert.ok(over, 'expected a credit note or an error');
    assert.equal(over.totalCents, -300);
    assert.deepEqual(
      over.lines.map((l) => ({ id: l.id, netCents: l.netCents + 0, taxCents: l.taxCents + 0 })),
      [{ id: 'a', netCents: -300, taxCents: 0 }],
    );
  }
  assert.throws(() => credit(1.5));
});
