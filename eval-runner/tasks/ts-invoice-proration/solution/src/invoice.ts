import { allocate, roundCents } from './money.ts';
import type { Invoice, InvoiceInput, InvoiceLine } from './types.ts';

export function buildInvoice(input: InvoiceInput): Invoice {
  const weights = input.lines.map((line) => Math.max(0, line.amountCents));
  const discount = Math.min(
    input.discountCents ?? 0,
    weights.reduce((a, b) => a + b, 0),
  );
  const shares = allocate(discount, weights);

  const lines: InvoiceLine[] = input.lines.map((line, i) => {
    const netCents = line.amountCents - shares[i];
    return {
      id: line.id,
      amountCents: line.amountCents,
      discountCents: shares[i],
      netCents,
      taxCents: line.taxExempt ? 0 : roundCents((netCents * input.taxBps) / 10_000),
    };
  });

  const netCents = lines.reduce((sum, line) => sum + line.netCents, 0);
  const taxCents = lines.reduce((sum, line) => sum + line.taxCents, 0);
  return { lines, netCents, taxCents, totalCents: netCents + taxCents, creditedCents: 0 };
}
