import { daysInMonth, monthIndex, prevMonth, seatActivities, type SeatActivity } from './calendar.ts';
import { roundHalfUp, split, sumBig } from './money.ts';
import type { Contract, Day, Invoice, InvoiceLine, Meter, Month, Tier } from './types.ts';
import type { EffectiveRecord } from './usage.ts';

export interface DayCost {
  day: Day;
  unpaid: bigint;
}

export interface UsageResult {
  lines: InvoiceLine[];
  totalUsageCents: bigint;
  dayCosts: DayCost[];
}

export interface MinimumResult {
  minimumCents: bigint;
  topUpCents: bigint;
  lines: InvoiceLine[];
}

interface TierSchedule {
  base: readonly Tier[];
  changes: [Day, readonly Tier[]][];
}

const newLine = (seatId: string, item: string, units: number, amountCents: number): InvoiceLine => ({
  seatId,
  item,
  units,
  amountCents,
  creditCents: 0,
  netCents: amountCents,
  taxCents: 0,
});

function ownPool(meter: Meter, totalActiveDays: bigint, dim: bigint): bigint {
  if (!meter.includedPerSeat) return 0n;
  return roundHalfUp(BigInt(meter.includedPerSeat) * totalActiveDays, dim);
}

function rolloverUnits(
  contract: Contract,
  meter: Meter,
  month: Month,
  closedByMonth: ReadonlyMap<Month, Invoice> | undefined,
): bigint {
  if (!meter.includedPerSeat || !meter.rolloverMonths || meter.rolloverMonths <= 0 || !closedByMonth) {
    return 0n;
  }

  const run: Invoice[] = [];
  let cursor = prevMonth(month);
  while (true) {
    const inv = closedByMonth.get(cursor);
    if (!inv) break;
    run.push(inv);
    cursor = prevMonth(cursor);
  }
  if (run.length === 0) return 0n;
  run.reverse();

  let buckets: { remaining: bigint; lastValidIdx: number }[] = [];
  for (const inv of run) {
    const idx = monthIndex(inv.month);
    buckets = buckets.filter((b) => b.lastValidIdx >= idx);

    const invDim = BigInt(daysInMonth(inv.month));
    const invActive = sumBig(seatActivities(contract.seats, inv.month).map((s) => BigInt(s.activeDays)));
    const pool = ownPool(meter, invActive, invDim);
    if (pool > 0n) {
      buckets.push({ remaining: pool, lastValidIdx: idx + meter.rolloverMonths });
    }

    let need = 0n;
    for (const line of inv.lines) {
      if (line.item === meter.name) need += BigInt(line.units);
    }
    for (const bucket of buckets) {
      if (need === 0n) break;
      const take = need < bucket.remaining ? need : bucket.remaining;
      bucket.remaining -= take;
      need -= take;
    }
    buckets = buckets.filter((b) => b.remaining > 0n);
  }

  const targetIdx = monthIndex(month);
  return sumBig(buckets.filter((b) => b.lastValidIdx >= targetIdx).map((b) => b.remaining));
}

function compileSchedule(meter: Meter): TierSchedule {
  if (!meter.priceChanges || meter.priceChanges.length === 0) {
    return { base: meter.tiers, changes: [] };
  }
  const byFrom = new Map<Day, readonly Tier[]>();
  for (const change of meter.priceChanges) {
    byFrom.set(change.from, change.tiers);
  }
  const changes = [...byFrom.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { base: meter.tiers, changes };
}

function tiersOn(schedule: TierSchedule, day: Day): readonly Tier[] {
  let active = schedule.base;
  for (const [from, tiers] of schedule.changes) {
    if (from <= day) active = tiers;
    else break;
  }
  return active;
}

/** Exact thousandths of a cent for `count` billable units starting after unit `start`. */
function rangeThousandths(tiers: readonly Tier[], start: bigint, count: bigint): bigint {
  const end = start + count;
  let tierStart = 0n;
  let thousandths = 0n;

  for (const tier of tiers) {
    const tierEnd = tier.upTo === null ? null : BigInt(tier.upTo);
    const lo = start > tierStart ? start : tierStart;
    const hi = tierEnd === null || end < tierEnd ? end : tierEnd;
    if (hi > lo) {
      thousandths += (hi - lo) * BigInt(tier.centsPer1000);
    }
    if (tierEnd === null) break;
    tierStart = tierEnd;
    if (tierStart >= end) break;
  }

  return thousandths;
}

export function computeUsage(
  contract: Contract,
  month: Month,
  seats: readonly SeatActivity[],
  records: readonly EffectiveRecord[],
  closedByMonth: ReadonlyMap<Month, Invoice> | undefined,
): UsageResult {
  const dim = BigInt(daysInMonth(month));
  const totalActiveDays = sumBig(seats.map((s) => BigInt(s.activeDays)));

  const states = contract.meters.map((meter) => ({
    meter,
    schedule: compileSchedule(meter),
    cap: meter.capCents === undefined ? null : BigInt(meter.capCents),
    poolLeft: ownPool(meter, totalActiveDays, dim) + rolloverUnits(contract, meter, month, closedByMonth),
    billedSoFar: 0n,
    thousandths: 0n,
    capped: 0n,
    dailyUnits: new Map<Day, bigint>(),
    seatUnits: new Map<string, bigint>(),
  }));
  const stateByMeter = new Map(states.map((s) => [s.meter.name, s]));
  const activeDaySet = new Set<Day>();

  for (const { record, day } of records) {
    const units = BigInt(record.units);
    if (units === 0n) continue;
    const state = stateByMeter.get(record.meter)!;
    state.dailyUnits.set(day, (state.dailyUnits.get(day) ?? 0n) + units);
    state.seatUnits.set(record.seatId, (state.seatUnits.get(record.seatId) ?? 0n) + units);
    activeDaySet.add(day);
  }

  const allDays = [...activeDaySet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const contractCap = contract.capCents === undefined ? null : BigInt(contract.capCents);
  const dayCosts: DayCost[] = [];
  let prevTotal = 0n;

  for (const day of allDays) {
    let rawTotal = 0n;
    for (const state of states) {
      const units = state.dailyUnits.get(day) ?? 0n;
      if (units > 0n) {
        const fromPool = units < state.poolLeft ? units : state.poolLeft;
        state.poolLeft -= fromPool;
        const billable = units - fromPool;
        if (billable > 0n) {
          state.thousandths += rangeThousandths(tiersOn(state.schedule, day), state.billedSoFar, billable);
          state.billedSoFar += billable;
        }
        let charge = roundHalfUp(state.thousandths, 1000n);
        if (state.cap !== null && charge > state.cap) charge = state.cap;
        state.capped = charge;
      }
      rawTotal += state.capped;
    }

    const curTotal = contractCap !== null && rawTotal > contractCap ? contractCap : rawTotal;
    const cost = curTotal - prevTotal;
    if (cost > 0n) dayCosts.push({ day, unpaid: cost });
    prevTotal = curTotal;
  }

  const cappedByMeter = states.map((s) => s.capped);
  const sumCapped = sumBig(cappedByMeter);
  const finalByMeter =
    contractCap !== null && sumCapped > contractCap ? split(contractCap, cappedByMeter) : cappedByMeter;

  const lines: InvoiceLine[] = [];
  for (let i = 0; i < states.length; i++) {
    const state = states[i];
    const usedSeats: { id: string; units: bigint }[] = [];
    for (const seat of seats) {
      const units = state.seatUnits.get(seat.id) ?? 0n;
      if (units > 0n) usedSeats.push({ id: seat.id, units });
    }
    if (usedSeats.length === 0) continue;

    const parts = split(finalByMeter[i], usedSeats.map((s) => s.units));
    for (let j = 0; j < usedSeats.length; j++) {
      lines.push(newLine(usedSeats[j].id, state.meter.name, Number(usedSeats[j].units), Number(parts[j])));
    }
  }

  return { lines, totalUsageCents: sumBig(finalByMeter), dayCosts };
}

export function computeMinimum(
  contract: Contract,
  month: Month,
  seats: readonly SeatActivity[],
  usageLines: readonly InvoiceLine[],
): MinimumResult {
  const dim = BigInt(daysInMonth(month));
  const seatMin = BigInt(contract.seatMinimumCents);
  const countingMeters = new Set(
    contract.meters.filter((m) => m.countsTowardMinimum !== false).map((m) => m.name),
  );

  const usedBySeat = new Map<string, bigint>();
  let totalCounting = 0n;
  for (const line of usageLines) {
    if (!countingMeters.has(line.item)) continue;
    const amount = BigInt(line.amountCents);
    usedBySeat.set(line.seatId, (usedBySeat.get(line.seatId) ?? 0n) + amount);
    totalCounting += amount;
  }

  const totalActiveDays = sumBig(seats.map((s) => BigInt(s.activeDays)));
  const minimumCents = roundHalfUp(seatMin * totalActiveDays, dim);
  const topUpCents = minimumCents > totalCounting ? minimumCents - totalCounting : 0n;

  if (topUpCents === 0n) {
    return { minimumCents, topUpCents: 0n, lines: [] };
  }

  const short: { id: string; weight: bigint }[] = [];
  for (const seat of seats) {
    const shareNum = seatMin * BigInt(seat.activeDays);
    const used = usedBySeat.get(seat.id) ?? 0n;
    const diff = shareNum - used * dim;
    if (diff > 0n) short.push({ id: seat.id, weight: diff });
  }

  const parts = split(topUpCents, short.map((s) => s.weight));
  const lines = short.map((s, i) => newLine(s.id, 'minimum', 0, Number(parts[i])));
  return { minimumCents, topUpCents, lines };
}
