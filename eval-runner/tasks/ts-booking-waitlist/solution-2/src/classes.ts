import { NotFoundError } from './errors.ts';
import type { Booking, Data, StudioClass } from './types.ts';

const MINUTE_MS = 60_000;
const DEFAULT_DURATION_MINUTES = 120;
export const CLOSE_BEFORE_MS = 2 * 3_600_000;

export function findClass(data: Data, classId: string): StudioClass {
  const cls = data.classes.find((c) => c.id === classId);
  if (!cls) throw new NotFoundError(`There is no class ${classId}`);
  return cls;
}

export function classEndsAt(cls: StudioClass): number {
  return cls.startsAt + (cls.durationMinutes ?? DEFAULT_DURATION_MINUTES) * MINUTE_MS;
}

export function classesOverlap(a: StudioClass, b: StudioClass): boolean {
  return a.startsAt < classEndsAt(b) && b.startsAt < classEndsAt(a);
}

export function isListClosed(cls: StudioClass, now: number): boolean {
  return Boolean(cls.calledOff) || now >= cls.startsAt - CLOSE_BEFORE_MS;
}

/** The bookings of a class that were not cancelled, oldest first. */
export function activeBookings(data: Data, classId: string): Booking[] {
  return data.bookings.filter((b) => b.classId === classId && b.status === 'booked');
}

export function bookedPlaces(data: Data, classId: string): number {
  return activeBookings(data, classId).reduce((sum, b) => sum + (b.places ?? 1), 0);
}
