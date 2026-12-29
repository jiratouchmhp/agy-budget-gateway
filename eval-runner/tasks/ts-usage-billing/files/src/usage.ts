import { dayOf, monthOf } from './calendar.ts';
import type { Books, Contract, Month, UsageRecord } from './types.ts';

export class BillingError extends Error {}

// The portal asks for previews all day, and large customers have a lot of records.
const cache = new WeakMap<UsageRecord[], Map<string, UsageRecord[]>>();

/** The usage records that belong on the invoice of a contract. */
export function usageFor(books: Books, contract: Contract, month: Month): UsageRecord[] {
  const known = cache.get(books.usage) ?? new Map<string, UsageRecord[]>();
  cache.set(books.usage, known);
  const key = `${contract.id} ${month}`;
  if (!known.has(key)) known.set(key, findUsage(books, contract, month));
  return known.get(key)!;
}

function findUsage(books: Books, contract: Contract, month: Month): UsageRecord[] {
  const seen = new Set<string>();
  const records: UsageRecord[] = [];
  for (const record of books.usage) {
    if (record.contractId !== contract.id || monthOf(dayOf(record.at)) !== month) continue;
    // The meter service repeats a record when it did not hear from us.
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    if (!contract.seats.some((seat) => seat.id === record.seatId)) {
      throw new BillingError(`Record ${record.id} names the unknown seat ${record.seatId}`);
    }
    if (!contract.meters.some((meter) => meter.name === record.meter)) {
      throw new BillingError(`Record ${record.id} names the unknown meter ${record.meter}`);
    }
    records.push(record);
  }
  return records;
}
