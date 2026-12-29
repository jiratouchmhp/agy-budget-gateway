import { activeDays } from './calendar.ts';
import { roundCents, sum } from './money.ts';
import type { Contract, InvoiceLine, Month, Tier, UsageRecord } from './types.ts';

// A month has 30 days in all our contracts.
const MONTH_DAYS = 30;

const newLine = (seatId: string, item: string, units: number, amountCents: number): InvoiceLine => ({
  seatId,
  item,
  units,
  amountCents,
  creditCents: 0,
  netCents: amountCents,
  taxCents: 0,
});

/** What `units` cost in the price tiers of a meter. */
export function tierCharge(tiers: readonly Tier[], units: number): number {
  let cents = 0;
  let before = 0;
  for (const { upTo, centsPer1000 } of tiers) {
    const inside = Math.min(units, upTo ?? units) - before;
    if (inside <= 0) break;
    cents += roundCents((inside * centsPer1000) / 1000);
    before += inside;
  }
  return cents;
}

export function usageLines(contract: Contract, records: readonly UsageRecord[]): InvoiceLine[] {
  const lines: InvoiceLine[] = [];
  for (const meter of contract.meters) {
    for (const seat of contract.seats) {
      const own = records.filter((r) => r.meter === meter.name && r.seatId === seat.id);
      const units = sum(own.map((r) => r.units));
      if (units > 0) lines.push(newLine(seat.id, meter.name, units, tierCharge(meter.tiers, units)));
    }
  }
  return lines;
}

/** A top-up for each seat that used less than its minimum. */
export function topUpLines(contract: Contract, month: Month, usage: readonly InvoiceLine[]): InvoiceLine[] {
  return contract.seats.flatMap((seat) => {
    const used = sum(usage.filter((line) => line.seatId === seat.id).map((line) => line.amountCents));
    const days = Math.min(MONTH_DAYS, activeDays(seat, month));
    const minimum = roundCents((contract.seatMinimumCents * days) / MONTH_DAYS);
    return used < minimum ? [newLine(seat.id, 'minimum', 0, minimum - used)] : [];
  });
}
