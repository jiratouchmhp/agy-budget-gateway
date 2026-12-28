import { allocate, roundCents } from './money.ts';
import type { Invoice, InvoiceInput, InvoiceLine } from './types.ts';

export function buildInvoice(input: InvoiceInput): Invoice {
  const discount = input.discountCents ?? 0;
  const shares = allocate(
    discount,
    input.lines.map((line) => line.amountCents),
  );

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
  const taxable = lines.filter((_, i) => !input.lines[i].taxExempt);
  // Taxing the sum once avoids piling up rounding errors.
  const taxCents = roundCents(
    (taxable.reduce((sum, line) => sum + line.netCents, 0) * input.taxBps) / 10_000,
  );
  return { lines, netCents, taxCents, totalCents: netCents + taxCents, creditedCents: 0 };
}
