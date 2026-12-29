import assert from 'node:assert/strict';
import test from 'node:test';
import { closeMonth, previewInvoice, type Books } from '../src/index.ts';

function books(): Books {
  return {
    contracts: [
      {
        id: 'c1',
        customerId: 'k1',
        seats: [{ id: 'seat-1', from: '2026-01-15' }],
        meters: [{ name: 'queries', tiers: [{ upTo: 10_000, centsPer1000: 50 }, { upTo: null, centsPer1000: 20 }] }],
        seatMinimumCents: 500,
        taxBps: 1900,
      },
    ],
    usage: [
      { id: 'r1', contractId: 'c1', seatId: 'seat-1', meter: 'queries', units: 12_000, at: '2026-04-03T09:00:00Z' },
      { id: 'r2', contractId: 'c1', seatId: 'seat-1', meter: 'queries', units: 8_000, at: '2026-04-21T16:30:00Z' },
    ],
    credits: [],
    invoices: [],
  };
}

test('usage goes through the price tiers', () => {
  const invoice = previewInvoice(books(), 'c1', '2026-04');
  assert.deepEqual(invoice.lines, [
    { seatId: 'seat-1', item: 'queries', units: 20_000, amountCents: 700, creditCents: 0, netCents: 700, taxCents: 133 },
  ]);
  assert.equal(invoice.totalCents, 833);
});

test('one line for each meter and seat, in the order of the contract', () => {
  const two = books();
  two.contracts[0].seats.push({ id: 'seat-2', from: '2026-01-15' });
  two.contracts[0].meters = ['queries', 'exports'].map((name) => ({ name, tiers: [{ upTo: null, centsPer1000: 100 }] }));
  two.usage.unshift({ id: 'r3', contractId: 'c1', seatId: 'seat-2', meter: 'exports', units: 30_000, at: '2026-04-09T10:00:00Z' });
  two.usage.push({ id: 'r4', contractId: 'c1', seatId: 'seat-2', meter: 'queries', units: 6_000, at: '2026-04-22T10:00:00Z' });
  assert.deepEqual(
    previewInvoice(two, 'c1', '2026-04').lines.map((line) => [line.item, line.seatId, line.amountCents]),
    [['queries', 'seat-1', 2000], ['queries', 'seat-2', 600], ['exports', 'seat-2', 3000]],
  );
});

test('a quiet month costs the minimum', () => {
  const quiet = books();
  quiet.usage.pop();
  quiet.usage[0].units = 4_000;
  const { lines, netCents } = previewInvoice(quiet, 'c1', '2026-04');
  assert.deepEqual(lines.map((line) => [line.item, line.amountCents]), [['queries', 200], ['minimum', 300]]);
  assert.equal(netCents, 500);
});

test('a seat that left pays for its usage, but no minimum', () => {
  const gone = books();
  gone.contracts[0].seats[0].to = '2026-03-31';
  gone.usage.pop();
  gone.usage[0].units = 4_000;
  const { lines } = previewInvoice(gone, 'c1', '2026-04');
  assert.deepEqual(lines.map((line) => [line.item, line.amountCents]), [['queries', 200]]);
});

test('a repeated record counts once', () => {
  const repeated = books();
  repeated.usage.push({ ...repeated.usage[0] });
  assert.equal(previewInvoice(repeated, 'c1', '2026-04').netCents, 700);
});

test('closing a month stores the invoice and uses the credit', () => {
  const all = books();
  all.credits.push({ id: 'welcome', customerId: 'k1', remainingCents: 150, lastDay: null });
  const { invoices, failed } = closeMonth(all, '2026-04');
  assert.deepEqual(failed, []);
  assert.deepEqual(invoices[0].creditsUsed, [{ creditId: 'welcome', cents: 150 }]);
  assert.equal(invoices[0].netCents, 550);
  assert.equal(all.invoices.length, 1);
  assert.equal(all.credits[0].remainingCents, 0);
});
