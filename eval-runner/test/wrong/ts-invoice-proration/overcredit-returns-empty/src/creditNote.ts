import { allocate } from './money.ts';
import type { CreditNote, Invoice } from './types.ts';

/** Credits `amountCents` (a positive number, tax included) against an invoice. */
export function createCreditNote(invoice: Invoice, amountCents: number): CreditNote {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new RangeError('The amount must be a positive number of cents');
  }
  if (amountCents > invoice.totalCents - invoice.creditedCents) {
    // Wrong: silently returns an empty note instead of throwing or capping to the remaining amount.
    return { lines: [], totalCents: 0 };
  }
  const takesPart = invoice.lines.map((line) => line.amountCents >= 0);
  const shares = allocate(
    -amountCents,
    invoice.lines.map((line, i) => (takesPart[i] ? line.netCents + line.taxCents : 0)),
  );
  const lines = invoice.lines.map((line, i) => {
    const [netCents, taxCents] = takesPart[i]
      ? allocate(shares[i], [line.netCents, line.taxCents])
      : [0, 0];
    return { id: line.id, netCents, taxCents };
  });
  return { lines, totalCents: -amountCents };
}
