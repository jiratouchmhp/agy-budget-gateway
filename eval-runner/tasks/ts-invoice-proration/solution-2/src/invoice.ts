import { allocate, roundCents, sumOf } from './money.ts';
import type { Invoice, InvoiceInput } from './types.ts';

export function buildInvoice({ lines: inputs, discountCents = 0, taxBps }: InvoiceInput): Invoice {
  // Adjustment lines are negative and take no part in the discount.
  const discountable = inputs.map((line) => Math.max(0, line.amountCents));
  const discounts = allocate(Math.min(discountCents, sumOf(discountable)), discountable);

  const lines = inputs.map(({ id, amountCents, taxExempt }, i) => {
    const netCents = amountCents - discounts[i];
    const taxCents = taxExempt ? 0 : roundCents((netCents * taxBps) / 10_000);
    return { id, amountCents, discountCents: discounts[i], netCents, taxCents };
  });

  const netCents = sumOf(lines.map((line) => line.netCents));
  const taxCents = sumOf(lines.map((line) => line.taxCents));
  return { lines, netCents, taxCents, totalCents: netCents + taxCents, creditedCents: 0 };
}
