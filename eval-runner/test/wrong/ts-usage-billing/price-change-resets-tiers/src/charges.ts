import { activeDays, daysIn, monthDiff, prevMonth } from './calendar.ts';
import { divideRounded, split, sum, sumBig } from './money.ts';
import type { Contract, Day, Invoice, InvoiceLine, Meter, Month, Tier } from './types.ts';
import type { Usage } from './usage.ts';

const newLine = (seatId: string, item: string, units: number, amountCents: number): InvoiceLine => ({
  seatId,
  item,
  units,
  amountCents,
  creditCents: 0,
  netCents: amountCents,
  taxCents: 0,
});

/** A seat that left and came back is listed twice, but it is one seat. */
const seatIds = (contract: Contract): string[] => [...new Set(contract.seats.map((seat) => seat.id))];

const unitsOf = (usage: readonly Usage[]): bigint => sumBig(usage.map((u) => BigInt(u.units)));

const activeSeatDays = (contract: Contract, month: Month): bigint =>
  sumBig(seatIds(contract).map((id) => BigInt(activeDays(contract.seats.filter((seat) => seat.id === id), month))));

const ownPool = (contract: Contract, meter: Meter, month: Month): bigint =>
  meter.includedPerSeat === undefined
    ? 0n
    : divideRounded(BigInt(meter.includedPerSeat) * activeSeatDays(contract, month), BigInt(daysIn(month)));

/** Rolled-over plus current-month free units for each meter on the contract. */
export function freePools(contract: Contract, month: Month, invoices: readonly Invoice[]): Map<string, bigint> {
  const byMonth = new Map<Month, Invoice>();
  for (const invoice of invoices) {
    if (!invoice.voided && invoice.contractId === contract.id) byMonth.set(invoice.month, invoice);
  }
  const chain: Month[] = [];
  for (let cursor = prevMonth(month); byMonth.has(cursor); cursor = prevMonth(cursor)) chain.push(cursor);
  chain.reverse();

  const pools = new Map<string, bigint>();
  for (const meter of contract.meters) {
    const base = ownPool(contract, meter, month);
    const keep = meter.rolloverMonths ?? 0;
    if (keep <= 0 || meter.includedPerSeat === undefined || chain.length === 0) {
      pools.set(meter.name, base);
      continue;
    }
    let buckets: { month: Month; units: bigint }[] = [];
    for (const past of chain) {
      buckets = buckets.filter((b) => monthDiff(past, b.month) <= keep);
      const added = ownPool(contract, meter, past);
      if (added > 0n) buckets.push({ month: past, units: added });
      const stored = byMonth.get(past)!;
      let used = sumBig(stored.lines.filter((line) => line.item === meter.name).map((line) => BigInt(line.units)));
      for (const bucket of buckets) {
        if (used <= 0n) break;
        const take = used < bucket.units ? used : bucket.units;
        bucket.units -= take;
        used -= take;
      }
      buckets = buckets.filter((b) => b.units > 0n);
    }
    const rollover = sumBig(buckets.filter((b) => monthDiff(month, b.month) <= keep).map((b) => b.units));
    pools.set(meter.name, rollover + base);
  }
  return pools;
}

function activeTiers(meter: Meter, day: Day): readonly Tier[] {
  let chosen: { from: Day; tiers: Tier[] } | undefined;
  for (const change of meter.priceChanges ?? []) {
    if (change.from <= day && (!chosen || change.from >= chosen.from)) chosen = change;
  }
  return chosen ? chosen.tiers : meter.tiers;
}

function sliceThousandths(tiers: readonly Tier[], from: bigint, to: bigint): bigint {
  let thousandths = 0n;
  let start = 0n;
  for (const { upTo, centsPer1000 } of tiers) {
    const end = upTo === null ? to : BigInt(upTo);
    const lo = from > start ? from : start;
    const hi = to < end ? to : end;
    if (hi > lo) thousandths += (hi - lo) * BigInt(centsPer1000);
    if (upTo === null) break;
    start = end;
  }
  return thousandths;
}

/** What the units of all seats together cost in the price tiers of a meter, after its pool and cap. */
function meterCharge(meter: Meter, month: Month, usage: readonly Usage[], pool: bigint): number {
  const byDay = new Map<Day, bigint>();
  for (const u of usage) {
    if (u.meter === meter.name) byDay.set(u.day, (byDay.get(u.day) ?? 0n) + BigInt(u.units));
  }
  let poolLeft = pool;
  let before = 0n;
  let prevTiers: readonly Tier[] | undefined;
  let thousandths = 0n;
  for (let n = 1; n <= daysIn(month); n += 1) {
    const day = `${month}-${String(n).padStart(2, '0')}`;
    const dayUnits = byDay.get(day) ?? 0n;
    if (dayUnits === 0n) continue;
    const free = dayUnits < poolLeft ? dayUnits : poolLeft;
    poolLeft -= free;
    const bill = dayUnits - free;
    if (bill === 0n) continue;
    const tiers = activeTiers(meter, day);
    if (prevTiers && tiers !== prevTiers) before = 0n;
    prevTiers = tiers;
    thousandths += sliceThousandths(tiers, before, before + bill);
    before += bill;
  }
  const cents = Number(divideRounded(thousandths, 1000n));
  return meter.capCents === undefined ? cents : Math.min(cents, meter.capCents);
}

function cappedMeters(
  contract: Contract,
  month: Month,
  usage: readonly Usage[],
  pools: ReadonlyMap<string, bigint>,
): number[] {
  return contract.meters.map((meter) => meterCharge(meter, month, usage, pools.get(meter.name) ?? 0n));
}

export function usageCharge(
  contract: Contract,
  month: Month,
  usage: readonly Usage[],
  pools: ReadonlyMap<string, bigint>,
): number {
  const total = sum(cappedMeters(contract, month, usage, pools));
  return contract.capCents === undefined ? total : Math.min(total, contract.capCents);
}

export function usageLines(
  contract: Contract,
  month: Month,
  usage: readonly Usage[],
  pools: ReadonlyMap<string, bigint>,
): InvoiceLine[] {
  const seats = seatIds(contract);
  const capped = cappedMeters(contract, month, usage, pools);
  const total = sum(capped);
  const shares = contract.capCents !== undefined && total > contract.capCents ? split(contract.capCents, capped) : capped;
  return contract.meters.flatMap((meter, index) => {
    const units = seats.map((id) => unitsOf(usage.filter((u) => u.meter === meter.name && u.seatId === id)));
    const cents = split(shares[index], units);
    return seats.map((id, i) => newLine(id, meter.name, Number(units[i]), cents[i])).filter((line) => line.units > 0);
  });
}

/** The minimum of a contract, and the lines that bring its qualifying usage up to it. */
export function minimumFor(contract: Contract, month: Month, usage: readonly InvoiceLine[]) {
  const days = BigInt(daysIn(month));
  const counts = new Set(contract.meters.filter((m) => m.countsTowardMinimum !== false).map((m) => m.name));
  const qualifying = usage.filter((line) => counts.has(line.item));
  // Cents times days of the month, so that what a seat adds stays a whole number.
  const seats = seatIds(contract).map((id) => {
    const periods = contract.seats.filter((seat) => seat.id === id);
    const used = sumBig(qualifying.filter((line) => line.seatId === id).map((line) => BigInt(line.amountCents)));
    const adds = BigInt(contract.seatMinimumCents) * BigInt(activeDays(periods, month));
    return { id, adds, short: adds > used * days ? adds - used * days : 0n };
  });
  const minimumCents = Number(divideRounded(sumBig(seats.map((seat) => seat.adds)), days));
  const missing = minimumCents - sum(qualifying.map((line) => line.amountCents));
  if (missing <= 0) return { minimumCents, topUps: [] };

  const short = seats.filter((seat) => seat.short > 0n);
  const cents = split(missing, short.map((seat) => seat.short));
  return { minimumCents, topUps: short.map((seat, i) => newLine(seat.id, 'minimum', 0, cents[i])) };
}
