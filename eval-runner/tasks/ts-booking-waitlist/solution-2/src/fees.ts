import { bookedPlaces } from './classes.ts';
import type { Store } from './store.ts';
import type { Booking, Data, LateFeeEvent, Message, StudioClass } from './types.ts';

const LATE_MS = 12 * 3_600_000;
export const LATE_FEE_CENTS = 500;

/** Cancelling less than 12 hours before the class costs 5.00 for each place. */
export function cancellationFee(cls: StudioClass, places: number, now: number): number {
  return cls.startsAt - now < LATE_MS ? places * LATE_FEE_CENTS : 0;
}

export function recordLateFeeEvent(
  data: Data,
  cls: StudioClass,
  booking: Booking,
  places: number,
  now: number,
): void {
  data.lastId += 1;
  (data.lateFeeEvents ??= []).push({
    classId: cls.id,
    bookingId: booking.id,
    memberId: booking.memberId,
    at: now,
    places,
    seq: data.lastId,
  });
}

function compareEvents(a: LateFeeEvent, b: LateFeeEvent): number {
  if (a.at !== b.at) return a.at - b.at;
  const aLegacy = a.legacy ? 0 : 1;
  const bLegacy = b.legacy ? 0 : 1;
  if (aLegacy !== bLegacy) return aLegacy - bLegacy;
  return a.seq - b.seq;
}

function ensureLegacyLateFeeEvents(data: Data, classId: string): LateFeeEvent[] {
  let events = data.lateFeeEvents;
  const recordedBookingIds = new Set(
    (events ?? []).filter((e) => e.classId === classId).map((e) => e.bookingId),
  );
  for (let i = 0; i < data.bookings.length; i += 1) {
    const booking = data.bookings[i]!;
    if (booking.classId !== classId || booking.status !== 'cancelled') continue;
    const feeCents = booking.feeCents ?? 0;
    if (feeCents <= 0 || recordedBookingIds.has(booking.id)) continue;
    const places = Math.floor(feeCents / LATE_FEE_CENTS);
    if (places <= 0) continue;
    if (!events) {
      events = [];
      data.lateFeeEvents = events;
    }
    events.push({
      classId,
      bookingId: booking.id,
      memberId: booking.memberId,
      at: booking.cancelledAt ?? 0,
      places,
      seq: i,
      legacy: true,
    });
    recordedBookingIds.add(booking.id);
  }
  return events ?? [];
}

/** Lowers late fees when an accepted waitlist booking fills late-dropped places (rule 12). */
export function lowerLateFees(
  data: Data,
  cls: StudioClass,
  acceptedMemberId: string,
  acceptedPlaces: number,
  messages: Message[],
): void {
  const allEvents = ensureLegacyLateFeeEvents(data, cls.id);
  const classEvents = allEvents.filter((e) => e.classId === cls.id && e.places > 0).sort(compareEvents);
  if (classEvents.length === 0) return;

  const unpaid = classEvents.reduce((sum, e) => sum + e.places, 0);
  const empty = Math.max(0, cls.capacity - bookedPlaces(data, cls.id));
  let remaining = Math.min(acceptedPlaces, Math.max(0, unpaid - empty));
  if (remaining <= 0) return;

  const bookingsById = new Map(data.bookings.filter((b) => b.classId === cls.id).map((b) => [b.id, b]));
  const loweredBookingIds = new Set<string>();
  for (const event of classEvents) {
    if (remaining <= 0) break;
    if (event.memberId === acceptedMemberId) continue;
    const take = Math.min(remaining, event.places);
    event.places -= take;
    remaining -= take;
    const booking = bookingsById.get(event.bookingId);
    if (booking) {
      const before = booking.feeCents ?? 0;
      const after = Math.max(0, before - take * LATE_FEE_CENTS);
      booking.feeCents = after;
      if (after < before) loweredBookingIds.add(booking.id);
    }
  }

  if (data.lateFeeEvents) {
    data.lateFeeEvents = data.lateFeeEvents.filter((e) => e.places > 0);
  }

  for (const bookingId of loweredBookingIds) {
    const booking = bookingsById.get(bookingId)!;
    messages.push({
      to: booking.memberId,
      kind: 'fee_lowered',
      classId: cls.id,
      feeCents: booking.feeCents ?? 0,
    });
  }
}

/** Zeroes every remaining unpaid late fee on a called-off class (rule 12). */
export function waiveAllLateFees(data: Data, cls: StudioClass, messages: Message[]): void {
  const allEvents = ensureLegacyLateFeeEvents(data, cls.id);
  const classEvents = allEvents.filter((e) => e.classId === cls.id && e.places > 0).sort(compareEvents);
  const classBookings = data.bookings.filter((b) => b.classId === cls.id);
  const bookingsById = new Map(classBookings.map((b) => [b.id, b]));

  const orderedBookingIds = new Set<string>();
  for (const event of classEvents) {
    const booking = bookingsById.get(event.bookingId);
    if (booking && (booking.feeCents ?? 0) > 0) {
      orderedBookingIds.add(booking.id);
    }
  }
  for (const booking of classBookings) {
    if ((booking.feeCents ?? 0) > 0) {
      orderedBookingIds.add(booking.id);
    }
  }

  if (data.lateFeeEvents) {
    data.lateFeeEvents = data.lateFeeEvents.filter((e) => e.classId !== cls.id);
  }

  for (const bookingId of orderedBookingIds) {
    const booking = bookingsById.get(bookingId)!;
    booking.feeCents = 0;
    messages.push({
      to: booking.memberId,
      kind: 'fee_lowered',
      classId: cls.id,
      feeCents: 0,
    });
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
