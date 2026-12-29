import { NotFoundError } from './errors.ts';
import type { Booking, Data, StudioClass } from './types.ts';

export function findClass(data: Data, classId: string): StudioClass {
  const cls = data.classes.find((c) => c.id === classId);
  if (!cls) throw new NotFoundError(`There is no class ${classId}`);
  return cls;
}

/** The bookings of a class that were not cancelled, oldest first. */
export function activeBookings(data: Data, classId: string): Booking[] {
  return data.bookings.filter((b) => b.classId === classId && b.status === 'booked');
}

export function bookedPlaces(data: Data, classId: string): number {
  return activeBookings(data, classId).reduce((sum, b) => sum + (b.places ?? 1), 0);
}
