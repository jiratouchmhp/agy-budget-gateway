import assert from 'node:assert/strict';
import test from 'node:test';
import { closeMonth, previewInvoice } from '../src/index.ts';
import type { Books, Contract, Credit, Invoice, Meter, Seat, UsageRecord } from '../src/index.ts';

const APRIL = '2026-04';
const MAY = '2026-05';

const seat = (id: string, from = '2025-01-01', to?: string): Seat => (to ? { id, from, to } : { id, from });

const meter = (
  name: string,
  tiers: [number | null, number][],
  taxBps?: number,
  extra: Partial<Meter> = {},
): Meter => ({
  name,
  tiers: tiers.map(([upTo, centsPer1000]) => ({ upTo, centsPer1000 })),
  ...(taxBps === undefined ? {} : { taxBps }),
  ...extra,
});

/** Ten units cost one cent, unless a test brings its own meters. */
const contract = (changes: Partial<Contract> = {}): Contract => ({
  id: 'c1',
  customerId: 'k1',
  seats: [seat('a'), seat('b'), seat('c')],
  meters: [meter('queries', [[null, 100]])],
  seatMinimumCents: 0,
  taxBps: 0,
  ...changes,
});

let lastId = 0;
/** A record of contract c1. A day without a time means noon. */
const record = (seatId: string, units: number, at: string, changes: Partial<UsageRecord> = {}): UsageRecord => ({
  id: `r${(lastId += 1)}`,
  contractId: 'c1',
  seatId,
  meter: 'queries',
  units,
  at: at.includes('T') ? at : `${at}T12:00:00Z`,
  ...changes,
});

const credit = (
  id: string,
  remainingCents: number,
  lastDay: string | null,
  customerId = 'k1',
  firstDay?: string,
  monthlyCapCents?: number,
): Credit => ({
  id,
  customerId,
  remainingCents,
  ...(firstDay === undefined ? {} : { firstDay }),
  lastDay,
  ...(monthlyCapCents === undefined ? {} : { monthlyCapCents }),
});

const books = (contracts: Contract[], usage: UsageRecord[], credits: Credit[] = []): Books => ({
  contracts,
  usage,
  credits,
  invoices: [],
});

/** One text for each line with this value, such as "a queries 120". Lines with 0 are left out. */
const lines = (invoice: Invoice, field: 'amountCents' | 'creditCents' | 'netCents' | 'taxCents' = 'amountCents') =>
  invoice.lines.filter((line) => line[field] !== 0).map((line) => `${line.seatId} ${line.item} ${line[field]}`).sort();

/** Every line in its returned order, including 0-cent lines. */
const rawLines = (invoice: Invoice, field: 'amountCents' | 'creditCents' | 'netCents' | 'taxCents' = 'amountCents') =>
  invoice.lines.map((line) => `${line.seatId} ${line.item} ${line[field]}`);

const units = (invoice: Invoice) =>
  invoice.lines.filter((line) => line.units > 0).map((line) => `${line.seatId} ${line.item} ${line.units}`).sort();

const left = (all: Books) => Object.fromEntries(all.credits.map((c) => [c.id, c.remainingCents]));

/** The April invoice for these units of seats a, b and c with one meter. */
const april = (tiers: [number | null, number][], ...used: number[]) =>
  previewInvoice(
    books([contract({ meters: [meter('queries', tiers)] })], used.map((n, i) => record('abc'[i], n, '2026-04-10'))),
    'c1',
    APRIL,
  );

test('all seats fill the price tiers together', () => {
  const tiers: [number | null, number][] = [[1000, 500], [5000, 200], [null, 100]];
  // 500 for the first thousand units, and 3 x 200
  assert.deepEqual(lines(april(tiers, 3000, 1000)), ['a queries 825', 'b queries 275']);
  assert.deepEqual(lines(april(tiers, 400, 600)), ['a queries 200', 'b queries 300']);
  // 500 + 4 x 200 + 3 x 100
  assert.deepEqual(lines(april(tiers, 4000, 2000, 2000)), ['a queries 800', 'b queries 400', 'c queries 400']);
});

test('the charge of a meter is rounded once', () => {
  // 5.6 + 2.6 = 8.2
  assert.equal(april([[100, 56], [null, 26]], 200).netCents, 8);
  // 5.1 + 74.1 + 3.3 = 82.5
  assert.equal(april([[100, 51], [2000, 39], [null, 33]], 2100).netCents, 83);
  assert.equal(april([[null, 45]], 100).netCents, 5);
});

test('left-over cents go to the largest fraction, and equal ones to the seat listed first', () => {
  // 48 cents: 22.43, 13.46 and 12.11
  assert.deepEqual(lines(april([[null, 45]], 500, 300, 270)), ['a queries 22', 'b queries 14', 'c queries 12']);
  // 22 cents: 14 2/3, 3 2/3 and 3 2/3
  assert.deepEqual(lines(april([[null, 37]], 400, 100, 100)), ['a queries 15', 'b queries 4', 'c queries 3']);
});

test('billions of units are split to the exact cent', () => {
  const tiers: [number | null, number][] = [[100_000_000, 40], [null, 20]];
  // 124,436,486 cents: two thirds and two times one sixth, each with a rest of exactly one third
  assert.deepEqual(lines(april(tiers, 4_081_216_204, 1_020_304_051, 1_020_304_051)), [
    'a queries 82957658',
    'b queries 20739414',
    'c queries 20739414',
  ]);
  // 179,777,778 cents: each part has a rest of exactly two thirds
  assert.deepEqual(lines(april(tiers, 6_913_580_247, 987_654_321, 987_654_321)), [
    'a queries 139827161',
    'b queries 19975309',
    'c queries 19975308',
  ]);
});

test('usage counts for its UTC month', () => {
  const all = books([contract()], [
    record('a', 100, '2026-04-01T01:00:00+05:30'),
    record('a', 200, '2026-05-01T00:30:00+02:00'),
    record('a', 400, '2026-04-30T23:30:00-05:00'),
    record('a', 800, '2026-04-30T23:59:59Z'),
  ]);
  assert.deepEqual(
    ['2026-03', APRIL, MAY].map((month) => units(previewInvoice(all, 'c1', month))),
    [['a queries 100'], ['a queries 1000'], ['a queries 400']],
  );
});

test('a correction replaces the whole record', () => {
  const usage = [
    record('a', 1000, '2026-04-03'),
    record('a', 500, '2026-04-29'),
    record('a', 700, '2026-04-05'),
    record('a', 200, '2026-04-06'),
    record('a', 100, '2026-04-07'),
  ];
  const [toOtherContract, toMay, toOtherSeat, , twice] = usage;
  usage.push(
    { ...twice, units: 900 },
    { ...toOtherContract, contractId: 'c2' },
    { ...toMay, at: '2026-05-02T08:00:00Z' },
    { ...toOtherSeat, seatId: 'b', units: 300 },
    { ...twice, units: 400 },
  );
  const all = books([contract(), contract({ id: 'c2', customerId: 'k2' })], usage);
  assert.deepEqual(units(previewInvoice(all, 'c1', APRIL)), ['a queries 600', 'b queries 300']);
  assert.deepEqual(units(previewInvoice(all, 'c2', APRIL)), ['a queries 1000']);
  assert.deepEqual(units(previewInvoice(all, 'c1', MAY)), ['a queries 500']);
});

test('a seat adds to the minimum for its active days', () => {
  const inMay = contract({
    seats: [seat('a', '2026-05-30'), seat('b', '2025-01-01', '2026-05-03'), seat('c', '2026-05-10', '2026-05-10'), seat('d', '2025-01-01', '2026-04-30')],
    seatMinimumCents: 3100,
  });
  assert.deepEqual(lines(previewInvoice(books([inMay], []), 'c1', MAY)), ['a minimum 200', 'b minimum 300', 'c minimum 100']);
  // 14 of 28 days
  const inFebruary = contract({ seats: [seat('a', '2026-02-15')], seatMinimumCents: 2800 });
  assert.equal(previewInvoice(books([inFebruary], []), 'c1', '2026-02').netCents, 1400);
  // 15 of 29 days in a leap year
  const inLeapFebruary = contract({ seats: [seat('a', '2028-02-15')], seatMinimumCents: 2900 });
  assert.equal(previewInvoice(books([inLeapFebruary], []), 'c1', '2028-02').netCents, 1500);
});

test('a seat that left and came back is one seat', () => {
  const usage = [record('a', 10_000, '2026-04-08'), record('a', 2_000, '2026-04-28'), record('b', 5_000, '2026-04-08')];
  const bill = (cameBack: string) => {
    const seats = [seat('a', '2025-01-01', '2026-04-10'), seat('a', cameBack), seat('b')];
    return lines(previewInvoice(books([contract({ seats, seatMinimumCents: 3000 })], usage), 'c1', APRIL));
  };
  // Back on the day it left, so it was active all month.
  assert.deepEqual(bill('2026-04-10'), ['a minimum 1800', 'a queries 1200', 'b minimum 2500', 'b queries 500']);
  // 20 of 30 days
  assert.deepEqual(bill('2026-04-21'), ['a minimum 800', 'a queries 1200', 'b minimum 2500', 'b queries 500']);
});

test('the seats share the minimum, and a top-up goes to those that used too little', () => {
  const all = [seat('a'), seat('b'), seat('c')];
  const busy = [record('a', 28_000, '2026-04-02'), record('b', 3_000, '2026-04-02')];
  assert.deepEqual(rawLines(previewInvoice(books([contract({ seatMinimumCents: 1000 })], busy), 'c1', APRIL)), [
    'a queries 2800',
    'b queries 300',
  ]);
  // 1000 + 1000 x 20/31 + 1000 x 10/31 = 1967.74, so 668 are missing. b is 545.16 short, c 322.58.
  const seats = [all[0], seat('b', '2026-05-12'), seat('c', '2026-05-22')];
  const some = [record('a', 12_000, '2026-05-20'), record('b', 1_000, '2026-05-20')];
  assert.deepEqual(rawLines(previewInvoice(books([contract({ seats, seatMinimumCents: 1000 })], some), 'c1', MAY)), [
    'a queries 1200',
    'b queries 100',
    'b minimum 420',
    'c minimum 248',
  ]);
  // Three times 3.33 is 10.
  const oneDay = 'abc'.split('').map((id) => seat(id, '2026-04-10', '2026-04-10'));
  assert.deepEqual(rawLines(previewInvoice(books([contract({ seats: oneDay, seatMinimumCents: 100 })], []), 'c1', APRIL)), [
    'a minimum 4',
    'b minimum 3',
    'c minimum 3',
  ]);
  // Minimum lines stay in seat order (not alphabetical), keep 0-cent shares, and break ties by first listed.
  const tied = contract({ seats: [seat('z'), seat('m'), seat('a')], seatMinimumCents: 100 });
  assert.deepEqual(rawLines(previewInvoice(books([tied], [record('z', 2_990, '2026-04-02')]), 'c1', APRIL)), [
    'z queries 299',
    'm minimum 1',
    'a minimum 0',
  ]);
  // Exact half-up rounding of the contract minimum: 101 x 15 / 30 = 50.5 -> 51 (not 50).
  const half = contract({ seats: [seat('a', '2026-04-16')], seatMinimumCents: 101 });
  assert.equal(previewInvoice(books([half], []), 'c1', APRIL).netCents, 51);
});

test('the credit that runs out first is used first', () => {
  const all = books([contract()], [record('a', 10_000, '2026-04-02')], [
    credit('forever-z', 200, null),
    credit('june', 300, '2026-06-30'),
    credit('may-b', 250, '2026-05-31'),
    credit('gone', 500, '2026-03-31'),
    credit('other-customer', 999, '2026-04-30', 'k2'),
    credit('forever-a', 200, null),
    credit('may-a', 100, '2026-05-31'),
  ]);
  const [invoice] = closeMonth(all, APRIL).invoices;
  assert.deepEqual(invoice.creditsUsed, [
    { creditId: 'may-b', cents: 250 },
    { creditId: 'may-a', cents: 100 },
    { creditId: 'june', cents: 300 },
    { creditId: 'forever-z', cents: 200 },
    { creditId: 'forever-a', cents: 150 },
  ]);
  assert.deepEqual(left(all), {
    'forever-z': 0,
    june: 0,
    'may-b': 0,
    gone: 500,
    'other-customer': 999,
    'forever-a': 50,
    'may-a': 0,
  });

  const partial = books([contract()], [record('a', 3_000, '2026-04-02')], [
    credit('may-b', 250, '2026-05-31'),
    credit('may-a', 250, '2026-05-31'),
  ]);
  assert.deepEqual(closeMonth(partial, APRIL).invoices[0].creditsUsed, [
    { creditId: 'may-b', cents: 250 },
    { creditId: 'may-a', cents: 50 },
  ]);
  assert.deepEqual(left(partial), { 'may-b': 0, 'may-a': 200 });
});

test('a credit that runs out during the month pays for the usage until then', () => {
  const meters = [meter('queries', [[10_000, 50], [null, 20]]), meter('exports', [[null, 35]])];
  const usage = [
    record('a', 20_000, '2026-04-25'),
    record('a', 9_000, '2026-04-03'),
    record('b', 1_240, '2026-04-12T23:59:59Z', { meter: 'exports' }),
    record('a', 5_000, '2026-04-13T00:00:00Z', { meter: 'exports' }),
    record('b', 3_020, '2026-04-12'),
  ];
  const invoice = previewInvoice(books([contract({ meters })], usage, [credit('spring', 5000, '2026-04-12')]), 'c1', APRIL);
  // Until the 12th: 12,020 queries for 540.4 and 1,240 exports for 43.4, each meter rounded.
  assert.deepEqual(invoice.creditsUsed, [{ creditId: 'spring', cents: 540 + 43 }]);
  // The whole month: 32,020 queries for 940.4 and 6,240 exports for 218.4.
  assert.equal(invoice.netCents, 940 + 218 - 583);
});

test('two credits never pay for the same usage', () => {
  const usage = [record('a', 4_000, '2026-04-21'), record('a', 5_000, '2026-04-10'), record('b', 3_000, '2026-04-20')];
  const all = books([contract()], usage, [credit('first', 300, '2026-04-10'), credit('second', 900, '2026-04-20'), credit('third', 900, null)]);
  // 500 until the 10th, 800 until the 20th, 1200 in the month
  assert.deepEqual(closeMonth(all, APRIL).invoices[0].creditsUsed, [
    { creditId: 'first', cents: 300 },
    { creditId: 'second', cents: 500 },
    { creditId: 'third', cents: 400 },
  ]);
});

test('credits never take an invoice below the minimum', () => {
  const seats = [seat('a')];
  const credits = () => [credit('early', 150, '2026-04-05'), credit('forever', 900, null)];
  const busy = books([contract({ seats, seatMinimumCents: 1000 })], [record('a', 8_000, '2026-04-20'), record('a', 4_000, '2026-04-05')], credits());
  const [invoice] = closeMonth(busy, APRIL).invoices;
  assert.deepEqual(lines(invoice, 'netCents'), ['a queries 1000']);
  assert.deepEqual(invoice.creditsUsed, [{ creditId: 'early', cents: 150 }, { creditId: 'forever', cents: 50 }]);
  assert.deepEqual(left(busy), { early: 0, forever: 850 });

  const quiet = books([contract({ seats, seatMinimumCents: 1000 })], [record('a', 6_000, '2026-04-03')], credits());
  const [small] = closeMonth(quiet, APRIL).invoices;
  assert.deepEqual(lines(small, 'netCents'), ['a minimum 400', 'a queries 600']);
  assert.deepEqual(left(quiet), { early: 150, forever: 900 });
});

test('all credits together are split once over the usage lines', () => {
  const usage = [record('a', 7_000, '2026-04-02'), record('b', 4_000, '2026-04-02'), record('c', 1_000, '2026-04-02')];
  const invoice = previewInvoice(books([contract()], usage, [credit('x', 125, '2026-05-31'), credit('y', 50, null)]), 'c1', APRIL);
  // 175 over 700, 400 and 100: 102.08, 58.33 and 14.58
  assert.deepEqual(lines(invoice, 'creditCents'), ['a queries 102', 'b queries 58', 'c queries 15']);
  assert.deepEqual(lines(invoice, 'netCents'), ['a queries 598', 'b queries 342', 'c queries 85']);

  // Equal-fraction credit ties go to the usage line listed first (meter order, then seat order).
  const multi = contract({
    seats: [seat('b'), seat('a')],
    meters: [meter('queries', [[null, 100]]), meter('exports', [[null, 100]])],
  });
  const tied = previewInvoice(
    books(
      [multi],
      [record('a', 1_000, '2026-04-02'), record('b', 1_000, '2026-04-02'), record('b', 1_000, '2026-04-02', { meter: 'exports' })],
      [credit('x', 2, null)],
    ),
    'c1',
    APRIL,
  );
  assert.deepEqual(rawLines(tied, 'creditCents'), ['b queries 1', 'a queries 1', 'b exports 0']);
});

/** Storage has the rate of the contract written down, exports have their own. */
const taxed = (seatMinimumCents: number) =>
  contract({
    seats: [seat('a'), seat('b')],
    meters: [meter('queries', [[null, 100]]), meter('storage', [[null, 100]], 1900), meter('exports', [[null, 100]], 700)],
    seatMinimumCents,
    taxBps: 1900,
  });
const cost = (seatId: string, name: string, cents: number) => record(seatId, cents * 10, '2026-04-02', { meter: name });

test('lines with the same rate are taxed together', () => {
  const quiet = [cost('a', 'queries', 640), cost('b', 'queries', 270), cost('a', 'storage', 180), cost('b', 'storage', 75), cost('a', 'exports', 150)];
  const topped = previewInvoice(books([taxed(1000)], quiet), 'c1', APRIL);
  // 19% of 640 + 270 + 180 + 75 + 30 + 655 is 351.5
  assert.deepEqual(lines(topped, 'taxCents'), [
    'a exports 11',
    'a minimum 6',
    'a queries 122',
    'a storage 34',
    'b minimum 125',
    'b queries 51',
    'b storage 14',
  ]);
  assert.equal(topped.taxCents, 352 + 11);
  assert.equal(topped.totalCents, 2000 + 363);

  const busy = [cost('a', 'queries', 640), cost('b', 'queries', 270), cost('a', 'storage', 310), cost('b', 'storage', 120), cost('a', 'exports', 150)];
  const credited = previewInvoice(books([taxed(0)], busy, [credit('x', 100, null)]), 'c1', APRIL);
  // After credits 597 + 252 + 289 + 112 at 19%, and 140 at 7%
  assert.deepEqual(lines(credited, 'taxCents'), ['a exports 10', 'a queries 114', 'a storage 55', 'b queries 48', 'b storage 21']);
  assert.equal(credited.taxCents, 238 + 10);

  // Equal-fraction tax ties go to the line listed first (including usage lines before minimum lines).
  const tiedUsage = previewInvoice(
    books(
      [contract({ seats: [seat('b'), seat('a')], taxBps: 1000 })],
      [record('a', 50, '2026-04-02'), record('b', 50, '2026-04-02')],
    ),
    'c1',
    APRIL,
  );
  assert.deepEqual(rawLines(tiedUsage, 'taxCents'), ['b queries 1', 'a queries 0']);

  const tiedWithMin = previewInvoice(
    books(
      [contract({ seats: [seat('b'), seat('a')], seatMinimumCents: 5, taxBps: 1000 })],
      [record('b', 50, '2026-04-02')],
    ),
    'c1',
    APRIL,
  );
  assert.deepEqual(rawLines(tiedWithMin, 'taxCents'), ['b queries 1', 'a minimum 0']);
});

test('a meter with the rate 0 is tax-free', () => {
  const free = contract({ meters: [meter('queries', [[null, 100]]), meter('backups', [[null, 100]], 0)], taxBps: 1900 });
  const invoice = previewInvoice(books([free], [cost('a', 'queries', 200), cost('a', 'backups', 500)]), 'c1', APRIL);
  assert.deepEqual(lines(invoice, 'taxCents'), ['a queries 38']);
  assert.equal(invoice.totalCents, 738);
});

test('a preview changes nothing', () => {
  const c = contract({
    meters: [
      meter('queries', [[null, 100]], undefined, {
        priceChanges: [
          { from: '2026-04-20', tiers: [{ upTo: null, centsPer1000: 200 }] },
          { from: '2026-04-01', tiers: [{ upTo: null, centsPer1000: 100 }] },
        ],
      }),
    ],
  });
  const all = books(
    [c],
    [record('a', 2_000, '2026-04-05'), record('a', 1_000, '2026-04-02')],
    [credit('x', 100, null), credit('y', 25, '2026-04-30'), credit('w', 25, '2026-04-15')],
  );
  const before = structuredClone(all);
  const first = previewInvoice(all, 'c1', APRIL);
  assert.deepEqual(previewInvoice(all, 'c1', APRIL), first);
  assert.deepEqual(all, before);
  // Usage that comes in after the preview is billed as if nobody had looked.
  all.usage.push(record('b', 2_000, '2026-04-09'));
  const [closed] = closeMonth(all, APRIL).invoices;
  assert.deepEqual(units(closed), ['a queries 3000', 'b queries 2000']);
  assert.equal(closed.netCents, 350);
});

test('a preview is the invoice that closing the month gives', () => {
  const wrong = record('a', 4_000, '2026-04-02', { contractId: 'c2', meter: 'querys' });
  const all = books(
    [contract(), contract({ id: 'c2' }), contract({ id: 'c3' }), contract({ id: 'c4', customerId: 'k2' })],
    [
      record('a', 3_000, '2026-04-02'),
      wrong,
      record('a', 5_000, '2026-04-02', { contractId: 'c3' }),
      record('a', 6_000, '2026-04-02', { contractId: 'c4' }),
    ],
    [credit('x', 700, null), credit('y', 50, null, 'k2')],
  );
  // c1 comes first and leaves 400 of the credit for the other contracts of the customer.
  const previews = ['c1', 'c3', 'c4'].map((id) => previewInvoice(all, id, APRIL));
  assert.deepEqual(previews.map((invoice) => invoice.netCents), [0, 100, 550]);
  assert.deepEqual(closeMonth(all, APRIL).invoices, previews);
  // Now only c2 is open. The customer gets a new credit, and the other contracts do not need it again.
  all.usage.push({ ...wrong, meter: 'queries' });
  all.credits.push(credit('z', 150, null));
  const last = previewInvoice(all, 'c2', APRIL);
  assert.equal(last.netCents, 250);
  assert.deepEqual(closeMonth(all, APRIL).invoices[1], last);
});

test('closing a month again bills nothing twice', () => {
  const all = books([contract(), contract({ id: 'c2' })], [record('a', 3_000, '2026-04-02')], [credit('x', 1000, null)]);
  const first = closeMonth(all, APRIL);
  all.usage.push(record('a', 4_000, '2026-04-20'));
  assert.deepEqual(closeMonth(all, APRIL), first);
  assert.deepEqual(previewInvoice(all, 'c1', APRIL), first.invoices[0]);
  assert.equal(all.invoices.length, 2);
  assert.deepEqual(left(all), { x: 700 });
});

test('changing a returned invoice leaves the stored one alone', () => {
  const all = books([contract()], [record('a', 3_000, '2026-04-02')], [credit('x', 100, null)]);
  const stored = structuredClone(closeMonth(all, APRIL).invoices);
  const spoil = (invoice: Invoice) => {
    invoice.lines[0].amountCents = 1;
    invoice.creditsUsed[0].cents = 1;
    invoice.recordIds.length = 0;
    invoice.netCents = 1;
  };
  spoil(closeMonth(all, APRIL).invoices[0]);
  spoil(previewInvoice(all, 'c1', APRIL));
  assert.deepEqual(closeMonth(all, APRIL).invoices, stored);

  const fresh = books([contract()], [record('a', 3_000, '2026-04-02')], [credit('x', 100, null)]);
  spoil(closeMonth(fresh, APRIL).invoices[0]);
  assert.equal(previewInvoice(fresh, 'c1', APRIL).netCents, 200);
});

test('a contract that cannot be billed does not stop the others', () => {
  const contracts = ['c1', 'c2', 'c3', 'c4'].map((id) => contract({ id }));
  const all = books(
    contracts,
    [
      record('a', 1_000, '2026-04-02'),
      record('a', 1_000, '2026-04-03', { meter: 'querys' }),
      record('a', 2_000, '2026-04-02', { contractId: 'c2' }),
      record('nobody', 1_000, '2026-04-02', { contractId: 'c3' }),
      record('a', 4_000, '2026-04-02', { contractId: 'c4' }),
    ],
    [credit('x', 500, null)],
  );
  const { invoices, failed } = closeMonth(all, APRIL);
  assert.deepEqual(failed.map((f) => f.contractId), ['c1', 'c3']);
  assert.deepEqual(invoices.map((i) => [i.contractId, i.netCents]), [['c2', 0], ['c4', 100]]);
  assert.deepEqual(all.invoices.map((i) => i.contractId), ['c2', 'c4']);
  assert.deepEqual(left(all), { x: 0 });
});

test('a contract that failed can be closed after a correction', () => {
  const wrong = record('b', 2_000, '2026-04-03', { meter: 'querys' });
  const all = books([contract(), contract({ id: 'c2' })], [record('a', 1_000, '2026-04-02'), wrong, record('a', 5_000, '2026-05-02')]);
  assert.deepEqual(closeMonth(all, APRIL).invoices.map((i) => i.contractId), ['c2']);
  // April is still open for c1, so its usage does not move to May.
  assert.deepEqual(units(closeMonth(all, MAY).invoices[0]), ['a queries 5000']);
  all.usage.push({ ...wrong, meter: 'queries' });
  const again = closeMonth(all, APRIL);
  assert.deepEqual(again.failed, []);
  assert.deepEqual(again.invoices.map((i) => i.contractId), ['c1', 'c2']);
  assert.deepEqual(units(again.invoices[0]), ['a queries 1000', 'b queries 2000']);
});

test('late usage goes on the next invoice as usage of its first day', () => {
  const all = books([contract()], [record('a', 10_000, '2026-04-02')], [
    credit('april', 1500, '2026-04-30'),
    credit('may', 2000, '2026-05-01'),
  ]);
  closeMonth(all, '2026-03');
  closeMonth(all, APRIL);
  all.usage.push(record('b', 5_000, '2026-04-28'), record('a', 2_000, '2026-05-06'), record('c', 1_000, '2026-03-30'));
  const [invoice] = closeMonth(all, MAY).invoices;
  assert.deepEqual(units(invoice), ['a queries 2000', 'b queries 5000', 'c queries 1000']);
  // Late usage counts for May 1. By then one credit has run out, and the other one is still good.
  assert.deepEqual(invoice.creditsUsed, [{ creditId: 'may', cents: 600 }]);
  assert.deepEqual(units(closeMonth(all, '2026-06').invoices[0]), []);

  // When an earlier month stays open after a failure and a later month closes, late usage from the
  // later closed month must not be pulled back onto the earlier month.
  const wrong = record('a', 1_000, '2026-04-02', { meter: 'querys' });
  const retry = books([contract()], [wrong, record('a', 2_000, '2026-05-02')]);
  closeMonth(retry, '2026-03');
  assert.equal(closeMonth(retry, APRIL).failed.length, 1);
  assert.equal(closeMonth(retry, MAY).failed.length, 0);
  retry.usage.push(
    { ...wrong, meter: 'queries' },
    record('b', 3_000, '2026-03-29'),
    record('c', 4_000, '2026-05-20'),
  );
  assert.deepEqual(units(closeMonth(retry, APRIL).invoices[0]), ['a queries 1000', 'b queries 3000']);
  assert.deepEqual(units(closeMonth(retry, '2026-06').invoices[0]), ['c queries 4000']);
});

test('a record on a stored invoice is not billed again', () => {
  const billed = record('a', 3_000, '2026-04-29');
  const all = books([contract(), contract({ id: 'c2' })], [billed]);
  closeMonth(all, APRIL);
  all.usage.push({ ...billed, units: 4_000, at: '2026-05-01T12:00:00Z' }, record('a', 1_000, '2026-05-02'));
  assert.deepEqual(units(previewInvoice(all, 'c1', MAY)), ['a queries 1000']);
  all.usage.push({ ...billed, contractId: 'c2', at: '2026-05-01T12:00:00Z' });
  assert.deepEqual(closeMonth(all, MAY).invoices.map(units), [['a queries 1000'], []]);
});

test('included units are shared, prorated by active days and taken off before the tiers', () => {
  // Active days in April (30): a = 30 (overlap on the 10th), b = 10, c = 10, d = 0 -> sum 50.
  // Pool: 1000 x 50 / 30 = 1666.67 -> 1667 (not 1000 + 333 + 333 = 1666).
  // Billable: 2001 - 1667 = 334, priced from unit 1 in tier 1 -> 33.4 -> 33 cents, split 1501:500 -> 25 and 8.
  const seats = [
    seat('a', '2025-01-01', '2026-04-10'),
    seat('a', '2026-04-10'),
    seat('b', '2026-04-21'),
    seat('c', '2026-04-21'),
    seat('d', '2025-01-01', '2026-03-31'),
  ];
  const pooled = contract({
    seats,
    meters: [meter('queries', [[1_000, 100], [null, 50]], undefined, { includedPerSeat: 1_000 })],
  });
  const inv = previewInvoice(books([pooled], [record('a', 1_501, '2026-04-05'), record('d', 500, '2026-04-05')]), 'c1', APRIL);
  assert.deepEqual(lines(inv), ['a queries 25', 'd queries 8']);

  // Exact half-up rounding of the pool: 1001 x 15 / 30 = 500.5 -> 501.
  const half = contract({
    seats: [seat('a', '2026-04-16')],
    meters: [meter('queries', [[null, 1_000]], undefined, { includedPerSeat: 1_001 })],
  });
  const covered = previewInvoice(books([half], [record('a', 501, '2026-04-20')]), 'c1', APRIL);
  assert.equal(covered.netCents, 0);
  assert.deepEqual(units(covered), ['a queries 501']);

  // A mid-month expiring credit sees the full month's pool, including seats joining later in the month.
  // Pool: 3000 x (30 + 10) / 30 = 4000. On Apr 5 usage is 3500 <= 4000, so charge is 0.
  const withCredit = contract({
    seats: [seat('a'), seat('b', '2026-04-21')],
    meters: [meter('queries', [[2_000, 50], [null, 20]], undefined, { includedPerSeat: 3_000 })],
  });
  const credited = previewInvoice(
    books(
      [withCredit],
      [record('a', 3_500, '2026-04-05'), record('a', 3_500, '2026-04-25')],
      [credit('early', 500, '2026-04-10'), credit('later', 500, null)],
    ),
    'c1',
    APRIL,
  );
  // 3000 billable units: 2000 @ 50 + 1000 @ 20 = 120.
  assert.deepEqual(credited.creditsUsed, [{ creditId: 'later', cents: 120 }]);
  assert.equal(credited.netCents, 0);
});

test('meter caps and a contract cap limit usage charges and what a credit can pay', () => {
  // Meter caps apply first: queries 600 -> 300, exports 500 -> 400, backups 200 -> 0.
  // Contract cap 500 splits over (300, 400, 0) -> (214, 286, 0), then queries 214 splits 4000:2000 -> 143 and 71.
  const capped = contract({
    seats: [seat('a'), seat('b')],
    meters: [
      meter('queries', [[null, 100]], 1900, { capCents: 300 }),
      meter('exports', [[null, 100]], 700, { capCents: 400 }),
      meter('backups', [[null, 100]], 1900, { capCents: 0 }),
    ],
    capCents: 500,
    taxBps: 1900,
  });
  const inv = previewInvoice(
    books([capped], [
      record('a', 4_000, '2026-04-05'),
      record('b', 2_000, '2026-04-05'),
      record('a', 5_000, '2026-04-05', { meter: 'exports' }),
      record('a', 2_000, '2026-04-05', { meter: 'backups' }),
    ]),
    'c1',
    APRIL,
  );
  assert.deepEqual(lines(inv), ['a exports 286', 'a queries 143', 'b queries 71']);
  assert.deepEqual(units(inv), ['a backups 2000', 'a exports 5000', 'a queries 4000', 'b queries 2000']);
  assert.deepEqual(lines(inv, 'taxCents'), ['a exports 20', 'a queries 27', 'b queries 14']);
  assert.equal(inv.totalCents, 561);

  // Split over meters first, then over seats (differs from splitting directly over all usage lines).
  const twoStage = contract({
    seats: [seat('a'), seat('b')],
    meters: [meter('queries', [[null, 100]]), meter('exports', [[null, 100]])],
    capCents: 101,
  });
  const staged = previewInvoice(
    books([twoStage], [cost('a', 'queries', 50), cost('b', 'queries', 50), cost('a', 'exports', 100)]),
    'c1',
    APRIL,
  );
  assert.deepEqual(lines(staged), ['a exports 50', 'a queries 26', 'b queries 25']);

  // Both caps apply when pricing each day for credits.
  const timed = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[null, 100]], undefined, { capCents: 300 }), meter('exports', [[null, 100]], undefined, { capCents: 400 })],
    capCents: 500,
  });
  const usage = [
    record('a', 4_000, '2026-04-05'),
    record('a', 3_000, '2026-04-12', { meter: 'exports' }),
    record('a', 1_000, '2026-04-20', { meter: 'exports' }),
  ];
  // Day 5: 300 (meter cap). Day 12: 500 - 300 = 200 (contract cap). Day 20: 500 - 500 = 0.
  assert.deepEqual(
    previewInvoice(books([timed], usage, [credit('early', 500, '2026-04-08')]), 'c1', APRIL).creditsUsed,
    [{ creditId: 'early', cents: 300 }],
  );
  assert.deepEqual(
    previewInvoice(
      books([timed], usage, [credit('mid', 500, '2026-04-15', 'k1', '2026-04-10'), credit('late', 500, null, 'k1', '2026-04-16')]),
      'c1',
      APRIL,
    ).creditsUsed,
    [{ creditId: 'mid', cents: 200 }],
  );

  // A contract cap of 0 charges nothing for usage, leaves usage lines with their units, and spends no credits.
  const zeroContractCap = contract({
    seats: [seat('a'), seat('b')],
    meters: [meter('queries', [[null, 100]]), meter('exports', [[null, 100]])],
    capCents: 0,
  });
  const zeroInv = previewInvoice(
    books(
      [zeroContractCap],
      [record('a', 1_000, '2026-04-05'), record('b', 2_000, '2026-04-05'), record('a', 500, '2026-04-05', { meter: 'exports' })],
      [credit('x', 500, null)],
    ),
    'c1',
    APRIL,
  );
  assert.deepEqual(
    zeroInv.lines.map((line) => [line.item, line.seatId, line.units, line.amountCents]),
    [['queries', 'a', 1_000, 0], ['queries', 'b', 2_000, 0], ['exports', 'a', 500, 0]],
  );
  assert.equal(zeroInv.netCents, 0);
  assert.deepEqual(zeroInv.creditsUsed, []);
});

test('a meter excluded from the minimum is still paid for by credits', () => {
  // Contract cap cuts queries 800 -> 600 and sms 400 -> 300.
  // Only queries counts toward the minimum (700), so top-up is 100 (all to seat b).
  // Credits can pay up to 900 + 100 - 700 = 300, split over usage lines (600, 300) -> (200, 100).
  const withCap = contract({
    seats: [seat('a'), seat('b')],
    meters: [meter('queries', [[null, 100]], 1900), meter('sms', [[null, 100]], 0, { countsTowardMinimum: false })],
    seatMinimumCents: 350,
    capCents: 900,
    taxBps: 1900,
  });
  const inv = previewInvoice(
    books([withCap], [record('a', 8_000, '2026-04-05'), record('b', 4_000, '2026-04-15', { meter: 'sms' })], [credit('x', 500, null)]),
    'c1',
    APRIL,
  );
  assert.deepEqual(lines(inv, 'netCents'), ['a queries 400', 'b minimum 100', 'b sms 200']);
  assert.deepEqual(inv.creditsUsed, [{ creditId: 'x', cents: 300 }]);
  assert.deepEqual(lines(inv, 'taxCents'), ['a queries 76', 'b minimum 19']);
  assert.equal(inv.totalCents, 795);

  // Excluded meter is also ignored when working out each seat's shortfall.
  const uncapped = contract({
    seats: [seat('a'), seat('b')],
    meters: [meter('queries', [[null, 100]]), meter('sms', [[null, 100]], undefined, { countsTowardMinimum: false })],
    seatMinimumCents: 500,
  });
  const short = previewInvoice(
    books([uncapped], [cost('a', 'sms', 1000), cost('b', 'queries', 200)], [credit('x', 1_500, null)]),
    'c1',
    APRIL,
  );
  assert.deepEqual(lines(short), ['a minimum 500', 'a sms 1000', 'b minimum 300', 'b queries 200']);
  assert.deepEqual(short.creditsUsed, [{ creditId: 'x', cents: 1_000 }]);
  assert.equal(short.netCents, 1_000);

  // When qualifying usage already meets the minimum, non-minimum usage is still covered by credits.
  const above = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[null, 100]]), meter('sms', [[null, 100]], undefined, { countsTowardMinimum: false })],
    seatMinimumCents: 500,
  });
  assert.deepEqual(
    previewInvoice(books([above], [cost('a', 'queries', 600), cost('a', 'sms', 400)], [credit('x', 1_000, null)]), 'c1', APRIL).creditsUsed,
    [{ creditId: 'x', cents: 500 }],
  );
});

test('a credit with a start day pays only for usage from that day on', () => {
  // Late March usage counts on April 1 and uses up the included pool and part of tier 1.
  // Apr 1: 1500 (billable 500 -> 25). Apr 4: +1500 (billable 2000 -> 100). Apr 9 UTC: +1000 (120). Apr 10 UTC: +1000 (140).
  const tiered = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[2_000, 50], [null, 20]], undefined, { includedPerSeat: 1_000 })],
  });
  const all = books([tiered], [], [
    credit('window', 500, '2026-04-10', 'k1', '2026-04-10'),
    credit('future', 500, null, 'k1', '2026-05-01'),
  ]);
  closeMonth(all, '2026-03');
  all.usage.push(
    record('a', 1_500, '2026-03-28'),
    record('a', 1_500, '2026-04-04'),
    record('a', 1_000, '2026-04-10T01:00:00+03:00'),
    record('a', 1_000, '2026-04-09T23:00:00-05:00'),
  );
  const [closed] = closeMonth(all, APRIL).invoices;
  assert.deepEqual(closed.creditsUsed, [{ creditId: 'window', cents: 20 }]);
  assert.deepEqual(left(all), { window: 480, future: 500 });

  // Overlapping ranges: same lastDay keeps listed order; each credit starts with the earliest unpaid day.
  const even = [record('a', 3_000, '2026-04-05'), record('a', 3_000, '2026-04-12'), record('a', 3_000, '2026-04-20')];
  const overlap = previewInvoice(
    books([contract({ seats: [seat('a')] })], even, [
      credit('c1', 100, '2026-04-15', 'k1', '2026-04-10'),
      credit('c2', 250, '2026-04-15'),
      credit('c3', 500, '2026-04-18', 'k1', '2026-04-10'),
      credit('c4', 500, null),
    ]),
    'c1',
    APRIL,
  );
  assert.deepEqual(overlap.creditsUsed, [
    { creditId: 'c1', cents: 100 },
    { creditId: 'c2', cents: 250 },
    { creditId: 'c3', cents: 200 },
    { creditId: 'c4', cents: 350 },
  ]);

  // Paying part of an earlier day leaves a later overlapping day fully unpaid.
  const shifted = previewInvoice(
    books(
      [contract({ seats: [seat('a')] })],
      [record('a', 2_000, '2026-04-05'), record('a', 3_000, '2026-04-12'), record('a', 3_000, '2026-04-20')],
      [credit('first', 150, '2026-04-12', 'k1', '2026-04-01'), credit('second', 400, '2026-04-15', 'k1', '2026-04-10')],
    ),
    'c1',
    APRIL,
  );
  assert.deepEqual(shifted.creditsUsed, [{ creditId: 'first', cents: 150 }, { creditId: 'second', cents: 300 }]);

  // Day cost is the difference of rounded cumulative charges: 35.35 -> 35 on the 10th, 70.70 -> 71 on the 11th -> 36.
  const rounded = contract({ seats: [seat('a')], meters: [meter('queries', [[null, 35]])] });
  assert.deepEqual(
    previewInvoice(
      books([rounded], [record('a', 1_010, '2026-04-10'), record('a', 1_010, '2026-04-11')], [credit('d11', 100, '2026-04-11', 'k1', '2026-04-11')]),
      'c1',
      APRIL,
    ).creditsUsed,
    [{ creditId: 'd11', cents: 36 }],
  );
});

test('unused included units roll over in order and expire after the limit', () => {
  // With rolloverMonths = 1, an unused pool in Dec 2025 carries forward through Jan, Feb and Mar
  // because each month consumes the oldest bucket first (displacing its own fresh pool).
  const oneMonth = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 1 })],
  });
  const belt = books([oneMonth], [
    record('a', 1_000, '2026-01-10'),
    record('a', 1_000, '2026-02-10'),
    record('a', 1_000, '2026-03-10'),
    record('a', 2_300, '2026-04-10'),
  ]);
  for (const month of ['2025-12', '2026-01', '2026-02', '2026-03']) {
    assert.equal(closeMonth(belt, month).invoices[0].netCents, 0);
  }
  // 1000 rolled over from March + 1000 from April = 2000 free -> 300 billable -> 30 cents.
  assert.equal(previewInvoice(structuredClone(belt), 'c1', APRIL).netCents, 30);

  // With rolloverMonths = 2: Jan 800 left -> Feb uses 500 of Jan (Jan 300, Feb 1000) ->
  // Mar uses 100 of Jan (Jan 200, Feb 1000, Mar 1000) -> Jan's 200 expires before April.
  const twoMonths = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 2 })],
  });
  const expiring = books([twoMonths], [
    record('a', 200, '2026-01-10'),
    record('a', 500, '2026-02-10'),
    record('a', 100, '2026-03-10'),
    record('a', 3_400, '2026-04-10'),
  ]);
  for (const month of ['2026-01', '2026-02', '2026-03']) closeMonth(expiring, month);
  assert.equal(previewInvoice(expiring, 'c1', APRIL).netCents, 40);

  // An open gap month stops the chain, late usage after March closed does not shrink March's rollover,
  // and rolled-over units are part of the free-unit pool when checking an expiring credit.
  const prorated = contract({
    seats: [seat('a', '2026-03-16'), seat('b', '2025-01-01', '2026-01-31')],
    meters: [meter('queries', [[null, 100]], undefined, { includedPerSeat: 3_100, rolloverMonths: 2 })],
  });
  const gapped = books([prorated], [], [credit('early', 500, '2026-04-10'), credit('later', 500, null)]);
  closeMonth(gapped, '2026-01');
  // February is intentionally left open.
  closeMonth(gapped, '2026-03');
  // March pool was 3100 x 16 / 31 = 1600 (0 billed). April pool is 3100 -> combined 4700.
  gapped.usage.push(
    record('a', 600, '2026-03-28'),
    record('a', 3_900, '2026-04-05'),
    record('a', 1_000, '2026-04-20'),
  );
  const apr = previewInvoice(gapped, 'c1', APRIL);
  assert.deepEqual(apr.creditsUsed, [{ creditId: 'later', cents: 80 }]);
  assert.equal(apr.netCents, 0);

  // With rolloverMonths = 1, Jan's unused pool must expire before March's usage is consumed during replay.
  // Jan: [Jan 1000] -> Feb (0 used): [Jan 1000, Feb 1000] -> Mar (Jan expires, 1500 used): [Mar 500].
  const inLoop = books([oneMonth], [record('a', 1_500, '2026-03-10'), record('a', 2_000, '2026-04-10')]);
  for (const month of ['2026-01', '2026-02', '2026-03']) {
    assert.equal(closeMonth(inLoop, month).invoices[0].netCents, 0);
  }
  assert.equal(previewInvoice(inLoop, 'c1', APRIL).netCents, 50);

  // Replay counts only lines of the meter being rolled over (and 0 when a meter has no line).
  const multiMeter = contract({
    seats: [seat('a')],
    meters: [
      meter('queries', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 1 }),
      meter('exports', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 1 }),
      meter('backups', [[null, 100]], undefined, { includedPerSeat: 500, rolloverMonths: 1 }),
    ],
  });
  const byMeter = books([multiMeter], [
    record('a', 200, '2026-03-10', { meter: 'queries' }),
    record('a', 1_500, '2026-03-10', { meter: 'exports' }),
    record('a', 2_000, '2026-04-10', { meter: 'queries' }),
    record('a', 2_000, '2026-04-10', { meter: 'exports' }),
    record('a', 1_200, '2026-04-10', { meter: 'backups' }),
  ]);
  closeMonth(byMeter, '2026-03');
  assert.deepEqual(rawLines(previewInvoice(byMeter, 'c1', APRIL)), ['a queries 20', 'a exports 100', 'a backups 20']);

  // Replay uses only invoices of the contract being billed.
  const rollingContract = (id: string) =>
    contract({
      id,
      seats: [seat('a')],
      meters: [meter('queries', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 1 })],
    });
  const isolated = books(
    [rollingContract('c1'), rollingContract('c2')],
    [
      record('a', 1_000, '2026-03-10', { contractId: 'c2' }),
      record('a', 2_000, '2026-04-10', { contractId: 'c1' }),
      record('a', 2_000, '2026-04-10', { contractId: 'c2' }),
    ],
  );
  closeMonth(isolated, '2026-03');
  isolated.contracts.push(rollingContract('c3'));
  isolated.usage.push(record('a', 2_000, '2026-04-10', { contractId: 'c3' }));
  assert.equal(previewInvoice(isolated, 'c1', APRIL).netCents, 0);
  assert.equal(previewInvoice(isolated, 'c2', APRIL).netCents, 100);
  assert.equal(previewInvoice(isolated, 'c3', APRIL).netCents, 100);

  // Past months' prorated pools are rounded half-up (neither floored nor rounded up below .5).
  // 1001 x 15 / 30 = 500.5 -> 501 in April; 501 + 1001 = 1502 free in May.
  const halfPool = contract({
    seats: [seat('a', '2026-04-16')],
    meters: [meter('queries', [[null, 1_000]], undefined, { includedPerSeat: 1_001, rolloverMonths: 1 })],
  });
  const roundedUp = books([halfPool], [record('a', 1_502, '2026-05-10')]);
  closeMonth(roundedUp, APRIL);
  assert.equal(previewInvoice(structuredClone(roundedUp), 'c1', MAY).netCents, 0);
  roundedUp.usage.push(record('a', 1, '2026-05-11'));
  assert.equal(previewInvoice(roundedUp, 'c1', MAY).netCents, 1);

  // 1000 x 10 / 30 = 333.33 -> 333 in April; 333 + 1000 = 1333 free in May.
  const thirdPool = contract({
    seats: [seat('a', '2026-04-21')],
    meters: [meter('queries', [[null, 1_000]], undefined, { includedPerSeat: 1_000, rolloverMonths: 1 })],
  });
  const roundedDown = books([thirdPool], [record('a', 1_334, '2026-05-10')]);
  closeMonth(roundedDown, APRIL);
  assert.equal(previewInvoice(roundedDown, 'c1', MAY).netCents, 1);
});

test('a credit stops at its monthly cap across contracts and runs', () => {
  const contracts = ['c0', 'c1', 'c2', 'c3'].map((id) => contract({ id, seats: [seat('a')] }));
  const bad0 = record('a', 1_000, '2026-04-02', { contractId: 'c0', meter: 'querys' });
  const bad2 = record('a', 3_000, '2026-04-02', { contractId: 'c2', meter: 'querys' });
  const all = books(
    contracts,
    [
      bad0,
      record('a', 2_000, '2026-04-02', { contractId: 'c1' }),
      bad2,
      record('a', 1_500, '2026-04-02', { contractId: 'c3' }),
      record('a', 4_000, '2026-05-02', { contractId: 'c1' }),
    ],
    [
      credit('z', 500, '2026-04-30', 'k1', undefined, 0),
      credit('x', 2_000, '2026-12-31', 'k1', undefined, 500),
      credit('y', 1_000, null),
    ],
  );
  const first = closeMonth(all, APRIL);
  assert.deepEqual(first.failed.map((f) => f.contractId), ['c0', 'c2']);
  assert.deepEqual(left(all), { z: 500, x: 1_650, y: 1_000 });

  // Closing May gets a fresh monthly cap for May and must not count toward April's cap on retry.
  closeMonth(all, MAY);
  assert.deepEqual(left(all), { z: 500, x: 1_250, y: 1_000 });

  all.usage.push({ ...bad0, meter: 'queries' }, { ...bad2, meter: 'queries' });
  const fresh = structuredClone(all);
  // Stored April spend on x is 200 (c1) + 150 (c3) = 350. c0 takes 100, leaving 50 for c2.
  const preview = previewInvoice(fresh, 'c2', APRIL);
  assert.deepEqual(preview.creditsUsed, [{ creditId: 'x', cents: 50 }, { creditId: 'y', cents: 250 }]);
  const retry = closeMonth(fresh, APRIL);
  assert.deepEqual(retry.failed, []);
  assert.deepEqual(retry.invoices[0].creditsUsed, [{ creditId: 'x', cents: 100 }]);
  assert.deepEqual(retry.invoices[2], preview);
  assert.deepEqual(left(fresh), { z: 500, x: 1_100, y: 750 });

  // Two customers may share a credit id; deduction and monthlyCapCents stay scoped to each customer.
  const badK2 = record('a', 3_000, '2026-04-02', { contractId: 'c3', meter: 'querys' });
  const shared = books(
    [
      contract({ id: 'c1', customerId: 'k1', seats: [seat('a')] }),
      contract({ id: 'c2', customerId: 'k1', seats: [seat('a')] }),
      contract({ id: 'c3', customerId: 'k2', seats: [seat('a')] }),
    ],
    [
      record('a', 3_000, '2026-04-02', { contractId: 'c1' }),
      record('a', 1_000, '2026-04-02', { contractId: 'c2' }),
      badK2,
    ],
    [
      credit('welcome', 500, null, 'k2', undefined, 200),
      credit('welcome', 500, null, 'k1', undefined, 200),
    ],
  );
  const run1 = closeMonth(shared, APRIL);
  assert.deepEqual(run1.failed.map((f) => f.contractId), ['c3']);
  assert.deepEqual(run1.invoices[0].creditsUsed, [{ creditId: 'welcome', cents: 200 }]);
  assert.deepEqual(run1.invoices[1].creditsUsed, []);
  assert.deepEqual(
    shared.credits.map((c) => [c.customerId, c.id, c.remainingCents]),
    [['k2', 'welcome', 500], ['k1', 'welcome', 300]],
  );

  shared.usage.push({ ...badK2, meter: 'queries' });
  const k2Preview = previewInvoice(shared, 'c3', APRIL);
  assert.deepEqual(k2Preview.creditsUsed, [{ creditId: 'welcome', cents: 200 }]);
  const run2 = closeMonth(shared, APRIL);
  assert.deepEqual(run2.failed, []);
  assert.deepEqual(run2.invoices[2], k2Preview);
  assert.deepEqual(
    shared.credits.map((c) => [c.customerId, c.id, c.remainingCents]),
    [['k2', 'welcome', 300], ['k1', 'welcome', 300]],
  );
});

test('mid-month price changes keep the billable unit count and round once', () => {
  const tiers = (list: [number | null, number][]) => list.map(([upTo, centsPer1000]) => ({ upTo, centsPer1000 }));
  const changing = contract({
    seats: [seat('a'), seat('b')],
    meters: [
      meter('queries', [[null, 999]], undefined, {
        includedPerSeat: 500,
        priceChanges: [
          { from: '2026-05-01', tiers: tiers([[null, 777]]) },
          { from: '2026-04-16', tiers: tiers([[500, 80], [null, 40]]) },
          { from: '2026-03-10', tiers: tiers([[null, 888]]) },
          { from: '2026-04-01', tiers: tiers([[null, 666]]) },
          { from: '2026-04-01', tiers: tiers([[1_000, 50], [null, 20]]) },
        ],
      }),
    ],
  });
  const all = books([changing], [], [credit('late', 500, null, 'k1', '2026-04-16')]);
  closeMonth(all, '2026-03');
  // Pool is 1000. Late March record counts on 2026-04-01 (uses 2026-04-01 tiers, NOT 2026-03-10).
  // Apr 1: 1200 -> 200 billable (1..200 @ 50 = 10c). Apr 10: 600 (201..800 @ 50 = 30c, cum 40c).
  // Apr 16 UTC: 500 (801..1300 in [[500,80],[null,40]] -> all @ 40 = 20c, cum 60c).
  all.usage.push(
    record('a', 1_200, '2026-03-28'),
    record('b', 600, '2026-04-10'),
    record('a', 500, '2026-04-15T23:00:00-05:00'),
  );
  const inv = previewInvoice(all, 'c1', APRIL);
  // 60 cents split by total units 1700:600 -> 44 and 16.
  assert.deepEqual(lines(inv), ['a queries 44', 'b queries 16']);
  assert.deepEqual(inv.creditsUsed, [{ creditId: 'late', cents: 20 }]);

  // Rounding once across segments: 100 @ 56 = 5.6c, then 50 @ 32 + 50 @ 20 = 2.6c -> 8.2 -> 8c.
  const roundOnce = contract({
    seats: [seat('a')],
    meters: [
      meter('queries', [[100, 56], [null, 10]], undefined, {
        priceChanges: [{ from: '2026-04-10', tiers: tiers([[150, 32], [null, 20]]) }],
      }),
    ],
  });
  assert.equal(
    previewInvoice(books([roundOnce], [record('a', 100, '2026-04-05'), record('a', 100, '2026-04-12')]), 'c1', APRIL).netCents,
    8,
  );

  // A price change strictly before the first day of the month applies when there is no change on the 1st.
  const preMonth = contract({
    seats: [seat('a')],
    meters: [
      meter('queries', [[null, 500]], undefined, {
        priceChanges: [
          { from: '2026-03-10', tiers: tiers([[null, 40]]) },
          { from: '2026-01-05', tiers: tiers([[null, 80]]) },
        ],
      }),
    ],
  });
  assert.equal(previewInvoice(books([preMonth], [record('a', 1_000, '2026-04-05')]), 'c1', APRIL).netCents, 40);

  // Price changes still respect meter.capCents (for both the invoice lines and daily credit pricing).
  const capped = contract({
    seats: [seat('a'), seat('b')],
    meters: [
      meter('queries', [[null, 100]], undefined, {
        priceChanges: [{ from: '2026-04-15', tiers: tiers([[null, 200]]) }],
        capCents: 250,
      }),
    ],
  });
  const cappedInv = previewInvoice(
    books(
      [capped],
      [record('a', 1_000, '2026-04-05'), record('b', 1_000, '2026-04-20')],
      [credit('late', 500, null, 'k1', '2026-04-15')],
    ),
    'c1',
    APRIL,
  );
  assert.deepEqual(rawLines(cappedInv), ['a queries 125', 'b queries 125']);
  assert.deepEqual(cappedInv.creditsUsed, [{ creditId: 'late', cents: 150 }]);
  assert.equal(cappedInv.netCents, 100);
});

test('voided invoices are kept untouched and treated as absent', () => {
  // Voided March invoice without a replacement leaves March open and breaks the rollover chain.
  const rolling = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 2 })],
  });
  const rMar = record('a', 400, '2026-03-15');
  const all = books([rolling], [rMar]);
  closeMonth(all, '2026-02');
  closeMonth(all, '2026-03');
  all.invoices[1].voided = true;
  const voidedSnap = structuredClone(all.invoices[1]);
  all.usage.push({ ...rMar, units: 700 }, record('a', 1_200, '2026-04-05'));

  const aprOpen = previewInvoice(all, 'c1', APRIL);
  assert.deepEqual(units(aprOpen), ['a queries 1200']);
  assert.equal(aprOpen.netCents, 20);

  const marPreview = previewInvoice(all, 'c1', '2026-03');
  assert.deepEqual(units(marPreview), ['a queries 700']);
  assert.ok(!marPreview.voided);

  const reclosed = closeMonth(all, '2026-03');
  assert.equal(reclosed.invoices.length, 1);
  assert.deepEqual(units(reclosed.invoices[0]), ['a queries 700']);
  assert.equal(all.invoices.length, 3);
  assert.deepEqual(all.invoices[1], voidedSnap);
  assert.deepEqual(previewInvoice(all, 'c1', '2026-03'), reclosed.invoices[0]);
  assert.deepEqual(units(closeMonth(all, '2026-03').invoices[0]), ['a queries 700']);
  assert.equal(all.invoices.length, 3);

  // When a voided and an active invoice both exist for March, rollover and settlement use the active one.
  const oneRoll = contract({
    seats: [seat('a')],
    meters: [meter('queries', [[null, 100]], undefined, { includedPerSeat: 1_000, rolloverMonths: 1 })],
  });
  const rVoidOnly = record('a', 300, '2026-03-10');
  const rKept = record('a', 200, '2026-03-10');
  const both: Books = {
    contracts: [oneRoll],
    usage: [rVoidOnly, rKept, { ...rKept, at: '2026-04-05T12:00:00Z', units: 900 }, record('a', 1_700, '2026-04-05')],
    credits: [],
    invoices: [
      {
        contractId: 'c1',
        month: '2026-03',
        lines: [{ seatId: 'a', item: 'queries', units: 900, amountCents: 0, creditCents: 0, netCents: 0, taxCents: 0 }],
        creditsUsed: [],
        recordIds: [rVoidOnly.id],
        netCents: 0,
        taxCents: 0,
        totalCents: 0,
        voided: true,
      },
      {
        contractId: 'c1',
        month: '2026-03',
        lines: [{ seatId: 'a', item: 'queries', units: 200, amountCents: 0, creditCents: 0, netCents: 0, taxCents: 0 }],
        creditsUsed: [],
        recordIds: [rKept.id],
        netCents: 0,
        taxCents: 0,
        totalCents: 0,
      },
    ],
  };
  const marActive = previewInvoice(both, 'c1', '2026-03');
  assert.deepEqual(units(marActive), ['a queries 200']);
  assert.ok(!marActive.voided);
  const apr = previewInvoice(both, 'c1', APRIL);
  assert.deepEqual(units(apr), ['a queries 2000']);
  // Active March left 800 unused + April 1000 = 1800 -> 200 billable -> 20 cents.
  assert.equal(apr.netCents, 20);

  // Voided invoice's credits do not count toward monthlyCapCents, and c1 is simulated again on preview.
  const r1 = record('a', 3_000, '2026-04-02');
  const rBad = record('a', 3_500, '2026-04-02', { contractId: 'c2', meter: 'querys' });
  const capped = books(
    [contract({ seats: [seat('a')] }), contract({ id: 'c2', seats: [seat('a')] })],
    [r1, rBad],
    [credit('x', 1_000, null, 'k1', undefined, 400)],
  );
  closeMonth(capped, APRIL);
  capped.invoices[0].voided = true;
  capped.credits[0].remainingCents = 1_000;
  capped.usage.push({ ...r1, units: 1_500 }, { ...rBad, meter: 'queries' });
  const c2Preview = previewInvoice(capped, 'c2', APRIL);
  assert.deepEqual(c2Preview.creditsUsed, [{ creditId: 'x', cents: 250 }]);
  const final = closeMonth(capped, APRIL);
  assert.deepEqual(final.invoices[1], c2Preview);
  assert.equal(capped.invoices.length, 3);
  assert.deepEqual(left(capped), { x: 600 });
});
