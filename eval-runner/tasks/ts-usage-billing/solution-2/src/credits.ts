import type { DayCost } from './charges.ts';
import { split } from './money.ts';
import type { Credit, Invoice, InvoiceLine } from './types.ts';

function compareCredits(
  a: { credit: Credit; index: number },
  b: { credit: Credit; index: number },
): number {
  if (a.credit.lastDay !== b.credit.lastDay) {
    if (a.credit.lastDay === null) return 1;
    if (b.credit.lastDay === null) return -1;
    return a.credit.lastDay < b.credit.lastDay ? -1 : 1;
  }
  return a.index - b.index;
}

/**
 * Pays eligible usage days with the customer's credits (earliest expiring first),
 * updates each spent credit's `remainingCents` and `usedInMonth`, and splits the
 * combined credit total once over `usageLines` by their amounts.
 */
export function payWithCredits(
  credits: Credit[],
  customerId: string,
  usedInMonth: Map<string, bigint>,
  usageLines: InvoiceLine[],
  dayCosts: DayCost[],
  maxCreditsCents: bigint,
): Invoice['creditsUsed'] {
  if (maxCreditsCents <= 0n || usageLines.length === 0 || dayCosts.length === 0) return [];

  const ordered = credits
    .map((credit, index) => ({ credit, index }))
    .filter(({ credit }) => credit.customerId === customerId)
    .sort(compareCredits);

  let budget = maxCreditsCents;
  const used: Invoice['creditsUsed'] = [];
  let totalPaid = 0n;

  for (const { credit } of ordered) {
    if (budget === 0n) break;
    const remaining = BigInt(credit.remainingCents);
    if (remaining <= 0n) continue;

    let available = remaining < budget ? remaining : budget;
    if (credit.monthlyCapCents !== undefined) {
      const cap = BigInt(credit.monthlyCapCents);
      const alreadyUsed = usedInMonth.get(credit.id) ?? 0n;
      const capLeft = cap > alreadyUsed ? cap - alreadyUsed : 0n;
      if (capLeft < available) available = capLeft;
    }
    if (available <= 0n) continue;

    let paid = 0n;
    for (const bucket of dayCosts) {
      if (available === 0n) break;
      if (bucket.unpaid === 0n) continue;
      if (credit.firstDay !== undefined && bucket.day < credit.firstDay) continue;
      if (credit.lastDay !== null && bucket.day > credit.lastDay) break;
      const take = available < bucket.unpaid ? available : bucket.unpaid;
      bucket.unpaid -= take;
      available -= take;
      paid += take;
    }

    if (paid > 0n) {
      credit.remainingCents = Number(remaining - paid);
      usedInMonth.set(credit.id, (usedInMonth.get(credit.id) ?? 0n) + paid);
      budget -= paid;
      totalPaid += paid;
      used.push({ creditId: credit.id, cents: Number(paid) });
    }
  }

  if (totalPaid > 0n) {
    const weights = usageLines.map((line) => BigInt(line.amountCents));
    const parts = split(totalPaid, weights);
    for (let i = 0; i < usageLines.length; i++) {
      const part = Number(parts[i]);
      usageLines[i].creditCents = part;
      usageLines[i].netCents -= part;
    }
  }

  return used;
}
