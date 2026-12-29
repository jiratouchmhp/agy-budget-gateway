import { dayOf, firstDay, monthOf } from './calendar.ts';
import type { Books, Contract, Day, Invoice, Month, UsageRecord } from './types.ts';

export class BillingError extends Error {}

export interface EffectiveRecord {
  record: UsageRecord;
  day: Day;
}

interface ParsedRecord {
  record: UsageRecord;
  day: Day;
  month: Month;
}

export interface UsageIndex {
  recordsByContract: Map<string, ParsedRecord[]>;
  activeByContract: Map<string, Map<Month, Invoice>>;
}

/** Builds a fresh snapshot of unsettled latest usage records and active (non-voided) invoices. */
export function buildUsageIndex(books: Books): UsageIndex {
  const settled = new Set<string>();
  const activeByContract = new Map<string, Map<Month, Invoice>>();

  for (const invoice of books.invoices) {
    if (invoice.voided) continue;
    for (const id of invoice.recordIds) settled.add(id);
    let byMonth = activeByContract.get(invoice.contractId);
    if (!byMonth) {
      byMonth = new Map<Month, Invoice>();
      activeByContract.set(invoice.contractId, byMonth);
    }
    if (!byMonth.has(invoice.month)) byMonth.set(invoice.month, invoice);
  }

  const latest = new Map<string, UsageRecord>();
  for (const record of books.usage) {
    if (settled.has(record.id)) continue;
    latest.set(record.id, record);
  }

  const recordsByContract = new Map<string, ParsedRecord[]>();
  for (const record of latest.values()) {
    const day = dayOf(record.at);
    const month = monthOf(day);
    let list = recordsByContract.get(record.contractId);
    if (!list) {
      list = [];
      recordsByContract.set(record.contractId, list);
    }
    list.push({ record, day, month });
  }

  return { recordsByContract, activeByContract };
}

/** The unsettled usage records that belong on the invoice of a contract for `month`, with effective days. */
export function usageFor(contract: Contract, month: Month, index: UsageIndex): EffectiveRecord[] {
  const closedMonths = index.activeByContract.get(contract.id);
  const candidates = index.recordsByContract.get(contract.id);
  if (!candidates || candidates.length === 0) return [];

  const seatIds = new Set(contract.seats.map((seat) => seat.id));
  const meterNames = new Set(contract.meters.map((meter) => meter.name));
  const monthStart = firstDay(month);
  const records: EffectiveRecord[] = [];

  for (const entry of candidates) {
    let day: Day;
    if (entry.month === month) {
      day = entry.day;
    } else if (entry.month < month && closedMonths?.has(entry.month)) {
      day = monthStart;
    } else {
      continue;
    }

    if (!seatIds.has(entry.record.seatId)) {
      throw new BillingError(`Record ${entry.record.id} names the unknown seat ${entry.record.seatId}`);
    }
    if (!meterNames.has(entry.record.meter)) {
      throw new BillingError(`Record ${entry.record.id} names the unknown meter ${entry.record.meter}`);
    }
    records.push({ record: entry.record, day });
  }

  return records;
}
