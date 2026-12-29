import { seatActivities } from './calendar.ts';
import { computeMinimum, computeUsage } from './charges.ts';
import { payWithCredits } from './credits.ts';
import { roundHalfUp, split, sumBig } from './money.ts';
import type { Contract, Credit, Invoice, InvoiceLine, Month } from './types.ts';
import { usageFor, type UsageIndex } from './usage.ts';

function addTax(contract: Contract, usageLines: InvoiceLine[], topUpLines: InvoiceLine[]): void {
  const rateByMeter = new Map<string, number>();
  for (const meter of contract.meters) {
    rateByMeter.set(meter.name, meter.taxBps ?? contract.taxBps);
  }

  const groups = new Map<number, InvoiceLine[]>();
  const add = (rate: number, line: InvoiceLine) => {
    let group = groups.get(rate);
    if (!group) {
      group = [];
      groups.set(rate, group);
    }
    group.push(line);
  };

  for (const line of usageLines) add(rateByMeter.get(line.item) ?? contract.taxBps, line);
  for (const line of topUpLines) add(contract.taxBps, line);

  for (const [rate, group] of groups) {
    const weights = group.map((line) => BigInt(line.netCents));
    const groupTax = roundHalfUp(sumBig(weights) * BigInt(rate), 10_000n);
    const parts = split(groupTax, weights);
    for (let i = 0; i < group.length; i++) {
      group[i].taxCents = Number(parts[i]);
    }
  }
}

export function buildInvoice(
  credits: Credit[],
  usedInMonth: Map<string, bigint>,
  contract: Contract,
  month: Month,
  index: UsageIndex,
): Invoice {
  const records = usageFor(contract, month, index);
  const seats = seatActivities(contract.seats, month);
  const closedByMonth = index.activeByContract.get(contract.id);

  const usage = computeUsage(contract, month, seats, records, closedByMonth);
  const minimum = computeMinimum(contract, month, seats, usage.lines);

  const maxCredits = usage.totalUsageCents + minimum.topUpCents - minimum.minimumCents;
  const creditsUsed = payWithCredits(
    credits,
    contract.customerId,
    usedInMonth,
    usage.lines,
    usage.dayCosts,
    maxCredits > 0n ? maxCredits : 0n,
  );

  addTax(contract, usage.lines, minimum.lines);

  const lines = [...usage.lines, ...minimum.lines];
  const netCents = Number(sumBig(lines.map((line) => BigInt(line.netCents))));
  const taxCents = Number(sumBig(lines.map((line) => BigInt(line.taxCents))));

  return {
    contractId: contract.id,
    month,
    lines,
    creditsUsed,
    recordIds: records.map((entry) => entry.record.id),
    netCents,
    taxCents,
    totalCents: netCents + taxCents,
  };
}
