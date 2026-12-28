import { allocate } from './money.ts';
import type { CreditNote, Invoice } from './types.ts';

/** Credits `amountCents` (a positive number, tax included) against an invoice. */
export function createCreditNote(invoice: Invoice, amountCents: number): CreditNote {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new RangeError('The amount must be a positive number of cents');
  }
  if (amountCents > invoice.totalCents) {
    throw new RangeError('The amount is more than the invoice total');
  }
  const shares = allocate(
    -amountCents,
    invoice.lines.map((line) => line.netCents + line.taxCents),
  );
  const lines = invoice.lines.map((line, i) => {
    const total = line.netCents + line.taxCents;
    const taxCents = total === 0 ? 0 : Math.round((shares[i] * line.taxCents) / total);
    return { id: line.id, netCents: shares[i] - taxCents, taxCents };
  });
  return { lines, totalCents: -amountCents };
}
