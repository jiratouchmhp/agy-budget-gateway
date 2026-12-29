import { dayOf, firstDay, monthOf } from './calendar.ts';
import type { Books, Contract, Day, Month } from './types.ts';

export class BillingError extends Error {}

export interface Usage {
  recordId: string;
  seatId: string;
  meter: string;
  units: number;
  /** The day it counts for. That is the first day of the month for usage that came in late. */
  day: Day;
}

/** The usage that belongs on the invoice of a contract, when `month` is the next one we close. */
export function usageFor(books: Books, contract: Contract, month: Month): Usage[] {
  // A correction can move a record to another contract or month, so find the last version first.
  const records = new Map(books.usage.map((record) => [record.id, record]));
  const active = books.invoices.filter((invoice) => !invoice.voided);
  const settled = new Set(active.flatMap((invoice) => invoice.recordIds));
  const closed = new Set(active.filter((i) => i.contractId === contract.id).map((i) => i.month));

  const usage: Usage[] = [];
  for (const { id, contractId, seatId, meter, units, at } of records.values()) {
    if (contractId !== contract.id || settled.has(id)) continue;
    const day = dayOf(at);
    const isLate = monthOf(day) < month && closed.has(monthOf(day));
    if (monthOf(day) !== month && !isLate) continue;
    if (!contract.seats.some((seat) => seat.id === seatId)) {
      throw new BillingError(`Record ${id} names the unknown seat ${seatId}`);
    }
    if (!contract.meters.some((m) => m.name === meter)) {
      throw new BillingError(`Record ${id} names the unknown meter ${meter}`);
    }
    usage.push({ recordId: id, seatId, meter, units, day: isLate ? firstDay(month) : day });
  }
  return usage;
}
