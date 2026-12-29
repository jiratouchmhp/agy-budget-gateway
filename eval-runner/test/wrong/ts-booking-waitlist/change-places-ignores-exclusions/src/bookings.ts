import { activeBookings, findClass } from './classes.ts';
import {
  AlreadyBookedError,
  AlreadyWaitingError,
  ClassClosedError,
  ClassFullError,
  ListClosedError,
  NoOfferError,
  NotFoundError,
} from './errors.ts';
import { addLateFee, clearLateFees, lowerFees } from './fees.ts';
import { createOutbox } from './outbox.ts';
import type { Store } from './store.ts';
import type { Booking, Data, Message, StoredEntry, StudioClass, WaitlistEntry } from './types.ts';
import {
  bookablePlaces,
  emptyList,
  endOffers,
  hasOverlappingBooking,
  isOfferExpired,
  listIsClosed,
  listOf,
  markWaitingClasses,
  offerPlaces,
  passOver,
  remove,
  removeConflicts,
  takeBackOffers,
  type Turn,
} from './waitlist.ts';

const MAX_PLACES = 4;

export interface BookingOptions {
  store: Store;
  notify: (message: Message) => void;
  clock?: () => number;
}

function checkPlaces(places: number, max: number): void {
  if (!Number.isInteger(places) || places < 1 || places > max) throw new RangeError(`Choose 1 to ${max} places`);
}

/** A member cannot book or join a class they already booked, joined, or that overlaps an active booking. */
function checkIsNew(data: Data, cls: StudioClass, memberId: string): void {
  if (activeBookings(data, cls.id).some((b) => b.memberId === memberId)) {
    throw new AlreadyBookedError(`${memberId} already has a booking`);
  }
  if (listOf(data, cls.id).some((e) => e.memberId === memberId)) {
    throw new AlreadyWaitingError(`${memberId} is on the waiting list`);
  }
  if (hasOverlappingBooking(data, memberId, cls)) {
    throw new AlreadyBookedError(`${memberId} already has an overlapping booking`);
  }
}

function addBooking({ data, cls, now, tell }: Turn, memberId: string, places: number): Booking {
  data.lastId += 1;
  const booking: Booking = { id: `b${data.lastId}`, classId: cls.id, memberId, places, status: 'booked', bookedAt: now };
  data.bookings.push(booking);
  tell(memberId, 'booked', { places });
  return booking;
}

const publicEntry = ({ offeredAt: _, passedOver: __, ...entry }: StoredEntry): WaitlistEntry => entry;

export function createBookings({ store, notify, clock = Date.now }: BookingOptions) {
  const send = createOutbox(notify);

  function startTurn(data: Data, cls: StudioClass, now: number, messages: Message[]): Turn {
    return {
      data,
      cls,
      now,
      changed: new Set<string>(),
      dirty: new Set<string>(),
      tell: (to, kind, more) => messages.push({ to, kind, classId: cls.id, ...more }),
    };
  }

  /** Rule 14: repeatedly run step 4 on the earliest-added marked open class until none remain. */
  function runCascade(data: Data, dirty: Set<string>, now: number, messages: Message[]): void {
    while (dirty.size > 0) {
      const next = data.classes.find((c) => dirty.has(c.id));
      if (!next) break;
      dirty.delete(next.id);
      if (listIsClosed(next, now)) continue;
      const turn = startTurn(data, next, now, messages);
      offerPlaces(turn);
      for (const memberId of turn.changed) markWaitingClasses(data, memberId, next.id, now, dirty);
    }
  }

  /**
   * Takes the steps in docs/waiting-list.md for one class, `work` is step 3. It has to check everything
   * before it changes something, because the changes of steps 1 and 2 are saved when it throws.
   */
  function change<T>(classId: string, work: (turn: Turn) => T, makesOffers = true): T {
    const now = clock();
    const messages: Message[] = [];
    const outcome = store.update((data): { result: T } | { error: unknown } => {
      const turn = startTurn(data, findClass(data, classId), now, messages);
      endOffers(turn);
      if (makesOffers) offerPlaces(turn);
      try {
        const result = work(turn);
        if (makesOffers && !listIsClosed(turn.cls, now)) offerPlaces(turn);
        for (const memberId of turn.changed) markWaitingClasses(data, memberId, classId, now, turn.dirty);
        runCascade(data, turn.dirty, now, messages);
        return { result: structuredClone(result) };
      } catch (error) {
        for (const memberId of turn.changed) markWaitingClasses(data, memberId, classId, now, turn.dirty);
        runCascade(data, turn.dirty, now, messages);
        return { error };
      }
    });
    send(messages);
    if ('error' in outcome) throw outcome.error;
    return outcome.result;
  }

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
    checkPlaces(places, MAX_PLACES);
    return change(classId, (turn) => {
      const { data, cls, now } = turn;
      if (cls.calledOff || now >= cls.startsAt) throw new ClassClosedError(`${cls.title} is closed`);
      checkIsNew(data, cls, memberId);
      if (places > bookablePlaces(data, cls, now)) throw new ClassFullError(`${cls.title} is full`);
      passOver(data, listOf(data, classId), cls, now);
      const booking = addBooking(turn, memberId, places);
      removeConflicts(turn, memberId);
      return booking;
    });
  }

  /** Gives the places back. Cancelling again changes nothing. */
  function cancel(bookingId: string): Booking {
    const find = (data: Data) => data.bookings.find((b) => b.id === bookingId);
    const classId = find(store.read())?.classId;
    if (!classId) throw new NotFoundError(`There is no booking ${bookingId}`);
    return change(classId, ({ data, cls, now, tell }) => {
      const booking = find(data)!;
      if (booking.status === 'booked') {
        if (now >= cls.startsAt) throw new ClassClosedError(`${cls.title} has started`);
        const feeCents = addLateFee(data, cls, booking, booking.places ?? 1, now);
        Object.assign(booking, { status: 'cancelled', cancelledAt: now, feeCents });
        tell(booking.memberId, 'cancelled', { feeCents });
      }
      return booking;
    });
  }

  /** Changes the number of places on an active booking. */
  function changePlaces(bookingId: string, places: number): Booking {
    checkPlaces(places, MAX_PLACES);
    const find = (data: Data) => data.bookings.find((b) => b.id === bookingId);
    const classId = find(store.read())?.classId;
    if (!classId) throw new NotFoundError(`There is no booking ${bookingId}`);
    return change(classId, ({ data, cls, now }) => {
      const booking = find(data)!;
      if (booking.status === 'cancelled' || cls.calledOff || now >= cls.startsAt) {
        throw new ClassClosedError(`${cls.title} is closed`);
      }
      const current = booking.places ?? 1;
      if (places === current) return booking;
      if (places > current) {
        const extra = places - current;
        const list = listOf(data, classId);
        const held = list.reduce((sum, e) => sum + (e.status === 'offered' ? e.places : 0), 0);
        const booked = activeBookings(data, classId).reduce((sum, b) => sum + (b.places ?? 1), 0);
        const kept = list.some((e) => e.status === 'waiting' && e.passedOver >= 3);
        if (kept || extra > Math.max(0, cls.capacity - booked - held)) throw new ClassFullError(`${cls.title} is full`);
        for (const e of list) if (e.status === 'waiting') e.passedOver += 1;
        booking.places = places;
      } else {
        booking.places = places;
        addLateFee(data, cls, booking, current - places, now);
      }
      return booking;
    });
  }

  /** The studio calls off a class, for example because the teacher is ill. Nobody pays a fee for that. */
  function callOff(classId: string): void {
    const work = (turn: Turn): void => {
      const active = activeBookings(turn.data, classId);
      if (active.length > 0 && turn.now >= turn.cls.startsAt) {
        throw new ClassClosedError(`${turn.cls.title} has started`);
      }
      for (const booking of active) {
        booking.status = 'cancelled';
        booking.cancelledAt = turn.now;
        booking.feeCents = booking.feeCents ?? 0;
        turn.tell(booking.memberId, 'cancelled', { feeCents: 0 });
      }
      clearLateFees(turn);
      turn.cls.calledOff = true;
      emptyList(turn);
    };
    change(classId, work, false);
  }

  /** Bookings stay, also when there are more of them than the new capacity. */
  function setCapacity(classId: string, capacity: number): StudioClass {
    if (!Number.isInteger(capacity) || capacity < 0) throw new RangeError('The capacity is a whole number of places');
    return change(classId, (turn) => {
      turn.cls.capacity = capacity;
      takeBackOffers(turn);
      return turn.cls;
    });
  }

  function joinWaitlist(classId: string, memberId: string, places = 1): WaitlistEntry {
    checkPlaces(places, MAX_PLACES);
    const entry = change(classId, ({ data, cls, now }) => {
      if (listIsClosed(cls, now)) throw new ListClosedError(`The waiting list of ${cls.title} is closed`);
      checkIsNew(data, cls, memberId);
      data.lastId += 1;
      const added: StoredEntry = {
        id: `w${data.lastId}`,
        classId,
        memberId,
        places,
        status: 'waiting',
        offerEndsAt: null,
        offeredAt: null,
        passedOver: 0,
      };
      data.waitlist.push(added);
      return added;
    });
    return publicEntry(entry);
  }

  function acceptOffer(entryId: string, places?: number): Booking {
    const find = (data: Data) => data.waitlist.find((e) => e.id === entryId);
    const classId = find(store.read())?.classId;
    if (!classId) throw new NoOfferError(`There is no open offer for ${entryId}`);
    return change(classId, (turn) => {
      const entry = find(turn.data);
      if (entry?.status !== 'offered') throw new NoOfferError(`There is no open offer for ${entryId}`);
      const accepted = places ?? entry.places;
      checkPlaces(accepted, entry.places);
      remove(turn.data, entry);
      turn.changed.add(entry.memberId);
      const booking = addBooking(turn, entry.memberId, accepted);
      lowerFees(turn, accepted, entry.memberId);
      removeConflicts(turn, entry.memberId);
      return booking;
    });
  }

  function leaveWaitlist(entryId: string): void {
    const find = (data: Data) => data.waitlist.find((e) => e.id === entryId);
    const classId = find(store.read())?.classId;
    if (!classId) return;
    change(classId, ({ data, changed }) => {
      const entry = find(data);
      if (!entry) return;
      if (entry.status === 'offered') changed.add(entry.memberId);
      remove(data, entry);
    });
  }

  function waitlist(classId: string): WaitlistEntry[] {
    const data = store.read();
    const cls = findClass(data, classId);
    const now = clock();
    if (listIsClosed(cls, now)) return [];
    return listOf(data, classId)
      .filter((e) => !isOfferExpired(e, now))
      .map(publicEntry);
  }

  /** Ends offers that have run out across all classes, then offers places and runs the rule 14 loop. */
  function tick(): void {
    if (store.read().waitlist.length === 0) return;
    const now = clock();
    const messages: Message[] = [];
    store.update((data) => {
      const dirty = new Set<string>();
      for (const cls of data.classes) {
        endOffers(startTurn(data, cls, now, messages));
      }
      for (const cls of data.classes) {
        dirty.delete(cls.id);
        const turn = startTurn(data, cls, now, messages);
        offerPlaces(turn);
        for (const memberId of turn.changed) markWaitingClasses(data, memberId, cls.id, now, dirty);
      }
      runCascade(data, dirty, now, messages);
    });
    send(messages);
  }

  /** Everybody who comes to a class. */
  function bookings(classId: string): Booking[] {
    return activeBookings(store.read(), classId).map((b) => ({ ...b }));
  }

  /** The website shows this number next to a class. */
  function freePlaces(classId: string): number {
    const now = clock();
    const copy = structuredClone(store.read());
    const cls = findClass(copy, classId);
    if (cls.calledOff || now >= cls.startsAt) return 0;
    const turn = startTurn(copy, cls, now, []);
    endOffers(turn);
    offerPlaces(turn);
    return bookablePlaces(copy, cls, now);
  }

  return {
    addClass,
    book,
    cancel,
    changePlaces,
    callOff,
    setCapacity,
    bookings,
    freePlaces,
    joinWaitlist,
    acceptOffer,
    leaveWaitlist,
    waitlist,
    tick,
  };
}
