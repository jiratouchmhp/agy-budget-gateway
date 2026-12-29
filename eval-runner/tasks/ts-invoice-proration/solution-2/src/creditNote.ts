import { allocate } from './money.ts';
import type { CreditNote, Invoice } from './types.ts';

/** Credits `amountCents` (a positive number, tax included) against an invoice. */
export function createCreditNote(invoice: Invoice, amountCents: number): CreditNote {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new RangeError('The amount must be a positive number of cents');
  }
  const open = invoice.totalCents - invoice.creditedCents;
  if (amountCents > open) {
    throw new RangeError('The amount is more than what is left to credit on the invoice');
  }

  const isAdjustment = invoice.lines.map((line) => line.amountCents < 0);
  const shares = allocate(
    -amountCents,
    invoice.lines.map((line, i) => (isAdjustment[i] ? 0 : line.netCents + line.taxCents)),
  );
  const lines = invoice.lines.map((line, i) => {
    const [netCents, taxCents] = allocate(shares[i], [line.netCents, line.taxCents]);
    return { id: line.id, netCents, taxCents };
  });
  return { lines, totalCents: -amountCents };
}
