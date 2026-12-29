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
  const active = books.invoices.filter((invoice) => !invoice.voided);
  const settled = new Set(active.flatMap((invoice) => invoice.recordIds));
  const closed = new Set(active.filter((i) => i.contractId === contract.id).map((i) => i.month));

  const onInvoice = books.usage.filter((record) => {
    const recordMonth = monthOf(dayOf(record.at));
    return (
      record.contractId === contract.id &&
      !settled.has(record.id) &&
      (recordMonth === month || (recordMonth < month && closed.has(recordMonth)))
    );
  });
  const records = new Map(onInvoice.map((record) => [record.id, record]));

  const usage: Usage[] = [];
  for (const { id, seatId, meter, units, at } of records.values()) {
    const day = dayOf(at);
    const isLate = monthOf(day) !== month;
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
