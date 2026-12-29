import { allocate } from './money.ts';
import type { CreditNote, Invoice } from './types.ts';

/** Credits `amountCents` (a positive number, tax included) against an invoice. */
export function createCreditNote(invoice: Invoice, amountCents: number): CreditNote {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new RangeError('The amount must be a positive number of cents');
  }
  if (amountCents > invoice.totalCents - invoice.creditedCents) {
    throw new RangeError('The amount is more than what is left on the invoice');
  }
  const takesPart = invoice.lines.map((line) => line.amountCents >= 0);
  // Wrong: splits by netCents instead of netCents + taxCents.
  const shares = allocate(
    -amountCents,
    invoice.lines.map((line, i) => (takesPart[i] ? line.netCents : 0)),
  );
  const lines = invoice.lines.map((line, i) => {
    const [netCents, taxCents] = takesPart[i]
      ? allocate(shares[i], [line.netCents, line.taxCents])
      : [0, 0];
    return { id: line.id, netCents, taxCents };
  });
  return { lines, totalCents: -amountCents };
}
