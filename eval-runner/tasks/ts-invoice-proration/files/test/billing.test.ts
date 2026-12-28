import assert from 'node:assert/strict';
import test from 'node:test';
import { allocate, buildInvoice, createCreditNote, formatCents, prorateSeatChange } from '../src/index.ts';

const april = { start: new Date('2026-04-01T00:00:00Z'), end: new Date('2026-05-01T00:00:00Z') };

test('splits evenly when it can', () => {
  assert.deepEqual(allocate(900, [1, 1, 1]), [300, 300, 300]);
});

test('formats cents', () => {
  assert.equal(formatCents(-1205), '-12.05');
});

test('half a period costs half the price', () => {
  const at = new Date('2026-04-16T00:00:00Z');
  assert.equal(prorateSeatChange({ period: april, at, seatPriceCents: 3000, seats: 2 }), 3000);
});

test('invoice with one line', () => {
  const invoice = buildInvoice({ lines: [{ id: 'a', amountCents: 10_000 }], taxBps: 1900 });
  assert.equal(invoice.totalCents, 11_900);
});

test('full credit of a one-line invoice', () => {
  const invoice = buildInvoice({ lines: [{ id: 'a', amountCents: 10_000 }], taxBps: 1900 });
  const note = createCreditNote(invoice, 11_900);
  assert.deepEqual(note.lines, [{ id: 'a', netCents: -10_000, taxCents: -1900 }]);
});
