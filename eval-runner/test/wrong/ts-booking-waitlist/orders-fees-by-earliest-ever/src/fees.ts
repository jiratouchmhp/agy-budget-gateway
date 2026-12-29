import { bookedPlaces } from './classes.ts';
import type { Store } from './store.ts';
import type { Booking, Data, FeeLot, StudioClass } from './types.ts';
import type { Turn } from './waitlist.ts';

const LATE_MS = 12 * 3_600_000;
export const LATE_FEE_CENTS = 500;

/** Cancelling or shrinking less than 12 hours before the class costs 5.00 for each dropped place. */
export function cancellationFee(cls: StudioClass, places: number, now: number): number {
  return cls.startsAt - now < LATE_MS ? places * LATE_FEE_CENTS : 0;
}

/** Records a late-fee event when one or more places are dropped late. */
export function addLateFee(data: Data, cls: StudioClass, booking: Booking, droppedPlaces: number, now: number): number {
  const added = cancellationFee(cls, droppedPlaces, now);
  if (added === 0) return booking.feeCents ?? 0;
  booking.feeCents = (booking.feeCents ?? 0) + added;
  data.lastFeeSeq = (data.lastFeeSeq ?? 0) + 1;
  data.feeLots.push({
    bookingId: booking.id,
    classId: cls.id,
    memberId: booking.memberId,
    places: droppedPlaces,
    at: now,
    seq: data.lastFeeSeq,
  });
  return booking.feeCents;
}

interface OrderedLot {
  booking: Booking;
  bookingIndex: number;
  lot: FeeLot | null;
  places: number;
  at: number;
  seq: number | null;
}

/** All unpaid late-fee lots of a class in event order, synthesizing a lot for legacy bookings without events. */
function orderedLots(data: Data, classId: string): OrderedLot[] {
  const byId = new Map<string, { booking: Booking; index: number }>();
  data.bookings.forEach((booking, index) => {
    if (booking.classId === classId) byId.set(booking.id, { booking, index });
  });

  const tracked = new Map<string, number>();
  const items: OrderedLot[] = [];
  for (const lot of data.feeLots) {
    if (lot.classId !== classId || lot.places <= 0) continue;
    const entry = byId.get(lot.bookingId);
    if (!entry) continue;
    tracked.set(lot.bookingId, (tracked.get(lot.bookingId) ?? 0) + lot.places);
    items.push({
      booking: entry.booking,
      bookingIndex: entry.index,
      lot,
      places: lot.places,
      at: lot.at,
      seq: lot.seq,
    });
  }

  for (const { booking, index } of byId.values()) {
    const unpaid = Math.floor((booking.feeCents ?? 0) / LATE_FEE_CENTS);
    const untracked = unpaid - (tracked.get(booking.id) ?? 0);
    if (untracked > 0) {
      items.push({
        booking,
        bookingIndex: index,
        lot: null,
        places: untracked,
        at: booking.cancelledAt ?? 0,
        seq: null,
      });
    }
  }

  items.sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.seq === null && b.seq !== null) return -1;
    if (a.seq !== null && b.seq === null) return 1;
    if (a.seq !== null && b.seq !== null) return a.seq - b.seq;
    return a.bookingIndex - b.bookingIndex;
  });
  return items;
}

/** Rule 12: lower late fees after the accepted booking is added, past spare seats and skipping the member's own. */
export function lowerFees({ data, cls, tell }: Turn, acceptedPlaces: number, acceptedBy: string): void {
  const lots = orderedLots(data, cls.id);
  const unpaid = lots.reduce((sum, item) => sum + item.places, 0);
  const empty = Math.max(0, cls.capacity - bookedPlaces(data, cls.id));
  let left = Math.min(acceptedPlaces, Math.max(0, unpaid - empty));
  if (left === 0) return;

  const touched = new Set<Booking>();
  for (const item of lots) {
    if (left === 0) break;
    if (item.booking.memberId === acceptedBy) continue;
    const take = Math.min(left, item.places);
    left -= take;
    if (item.lot) item.lot.places -= take;
    item.booking.feeCents = Math.max(0, (item.booking.feeCents ?? 0) - take * LATE_FEE_CENTS);
    touched.add(item.booking);
  }
  const byEver = [...touched].sort(
    (a, b) => (data.feeLots.find((l) => l.bookingId === a.id)?.seq ?? 0) - (data.feeLots.find((l) => l.bookingId === b.id)?.seq ?? 0),
  );
  for (const booking of byEver) {
    tell(booking.memberId, 'fee_lowered', { feeCents: booking.feeCents });
  }
}

/** Rule 12: calling off a class clears every remaining unpaid late fee on it in earliest-event order. */
export function clearLateFees({ data, cls, tell }: Turn): void {
  const touched = new Set<Booking>();
  for (const item of orderedLots(data, cls.id)) {
    if ((item.booking.feeCents ?? 0) > 0) {
      item.booking.feeCents = 0;
      touched.add(item.booking);
    }
  }
  data.feeLots = data.feeLots.filter((lot) => lot.classId !== cls.id);
  for (const booking of touched) {
    tell(booking.memberId, 'fee_lowered', { feeCents: 0 });
  }
}

export interface StatementLine {
  memberId: string;
  feeCents: number;
}

/** What each member owes for the classes that start from `from` until before `to`. */
export function feeStatement(store: Store, from: number, to: number): StatementLine[] {
  const { classes, bookings } = store.read();
  const inPeriod = new Set(classes.filter((c) => c.startsAt >= from && c.startsAt < to).map((c) => c.id));
  const sums = new Map<string, number>();
  for (const { classId, memberId, feeCents } of bookings) {
    if (feeCents && inPeriod.has(classId)) sums.set(memberId, (sums.get(memberId) ?? 0) + feeCents);
  }
  return [...sums].map(([memberId, feeCents]) => ({ memberId, feeCents }));
}
