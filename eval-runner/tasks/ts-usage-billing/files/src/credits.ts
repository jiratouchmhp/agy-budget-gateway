import { firstDay, lastDay } from './calendar.ts';
import { split, sum } from './money.ts';
import type { Credit, Invoice, InvoiceLine, Month } from './types.ts';

/** Pays the lines with the credits of a customer, the oldest credit first. */
export function payWithCredits(
  credits: Credit[],
  customerId: string,
  month: Month,
  lines: InvoiceLine[],
): Invoice['creditsUsed'] {
  const used: Invoice['creditsUsed'] = [];
  for (const credit of credits) {
    if (credit.customerId !== customerId) continue;
    // It has to be valid for the whole month that we bill.
    if (credit.firstDay && credit.firstDay > firstDay(month)) continue;
    if (credit.lastDay !== null && credit.lastDay < lastDay(month)) continue;
    const open = lines.map((line) => line.netCents);
    const cents = Math.min(credit.remainingCents, sum(open));
    if (cents === 0) continue;
    split(cents, open).forEach((part, i) => {
      lines[i].creditCents += part;
      lines[i].netCents -= part;
    });
    credit.remainingCents -= cents;
    used.push({ creditId: credit.id, cents });
  }
  return used;
}
