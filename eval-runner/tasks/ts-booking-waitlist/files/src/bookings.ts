import { activeBookings, bookedPlaces, findClass } from './classes.ts';
import { AlreadyBookedError, ClassClosedError, ClassFullError, NotFoundError } from './errors.ts';
import { cancellationFee } from './fees.ts';
import type { Store } from './store.ts';
import type { Booking, Message, StudioClass } from './types.ts';

const MAX_PLACES = 4;

export interface BookingOptions {
  store: Store;
  notify: (message: Message) => void;
  clock?: () => number;
}

export function createBookings({ store, notify, clock = Date.now }: BookingOptions) {
  function addClass({
    title,
    startsAt,
    capacity,
    durationMinutes,
  }: Pick<StudioClass, 'title' | 'startsAt' | 'capacity' | 'durationMinutes'>): StudioClass {
    const added = store.update((data) => {
      data.lastId += 1;
      const cls: StudioClass = {
        id: `c${data.lastId}`,
        title,
        startsAt,
        capacity,
        ...(durationMinutes === undefined ? {} : { durationMinutes }),
      };
      data.classes.push(cls);
      return cls;
    });
    return { ...added };
  }

  function book(classId: string, memberId: string, places = 1): Booking {
    if (!Number.isInteger(places) || places < 1 || places > MAX_PLACES) {
      throw new RangeError(`A booking is for 1 to ${MAX_PLACES} places`);
    }
    const now = clock();
    const added = store.update((data) => {
      const cls = findClass(data, classId);
      if (cls.calledOff || now >= cls.startsAt) throw new ClassClosedError(`${cls.title} is closed`);
      if (activeBookings(data, classId).some((b) => b.memberId === memberId)) {
        throw new AlreadyBookedError(`${memberId} has already booked ${cls.title}`);
      }
      if (bookedPlaces(data, classId) + places > cls.capacity) throw new ClassFullError(`${cls.title} is full`);
      data.lastId += 1;
      const booking: Booking = { id: `b${data.lastId}`, classId, memberId, places, status: 'booked', bookedAt: now };
      data.bookings.push(booking);
      return booking;
    });
    notify({ to: memberId, kind: 'booked', classId, places });
    return { ...added };
  }

  /** Gives the places back. Cancelling again changes nothing. */
  function cancel(bookingId: string): Booking {
    return cancelBooking(bookingId, true);
  }

  function cancelBooking(bookingId: string, withFee: boolean): Booking {
    const now = clock();
    let done = false;
    const booking = store.update((data) => {
      const found = data.bookings.find((b) => b.id === bookingId);
      if (!found) throw new NotFoundError(`There is no booking ${bookingId}`);
      if (found.status === 'cancelled') return found;
      const cls = findClass(data, found.classId);
      if (now >= cls.startsAt) throw new ClassClosedError(`${cls.title} has started`);
      found.status = 'cancelled';
      found.cancelledAt = now;
      found.feeCents = withFee ? cancellationFee(cls, found.places ?? 1, now) : 0;
      done = true;
      return found;
    });
    if (done) notify({ to: booking.memberId, kind: 'cancelled', classId: booking.classId, feeCents: booking.feeCents });
    return { ...booking };
  }

  /** The studio calls off a class, for example because the teacher is ill. Nobody pays a fee for that. */
  function callOff(classId: string): void {
    for (const booking of bookings(classId)) cancelBooking(booking.id, false);
    store.update((data) => {
      findClass(data, classId).calledOff = true;
    });
  }

  /** Bookings stay, also when there are more of them than the new capacity. */
  function setCapacity(classId: string, capacity: number): StudioClass {
    if (!Number.isInteger(capacity) || capacity < 0) throw new RangeError('The capacity is a whole number of places');
    const changed = store.update((data) => Object.assign(findClass(data, classId), { capacity }));
    return { ...changed };
  }

  /** Everybody who comes to a class. */
  function bookings(classId: string): Booking[] {
    return activeBookings(store.read(), classId).map((b) => ({ ...b }));
  }

  /** The website shows this number next to a class. */
  function freePlaces(classId: string): number {
    const data = store.read();
    return Math.max(0, findClass(data, classId).capacity - bookedPlaces(data, classId));
  }

  return { addClass, book, cancel, callOff, setCapacity, bookings, freePlaces };
}
