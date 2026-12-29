import { activeBookings, classesOverlap, findClass, isListClosed } from './classes.ts';
import {
  AlreadyBookedError,
  AlreadyWaitingError,
  ClassClosedError,
  ClassFullError,
  ListClosedError,
  NoOfferError,
  NotFoundError,
} from './errors.ts';
import { cancellationFee, lowerLateFees, recordLateFeeEvent, waiveAllLateFees } from './fees.ts';
import type { Store } from './store.ts';
import type { Booking, Data, Message, StoredWaitlistEntry, StudioClass, WaitlistEntry } from './types.ts';
import {
  MAX_PASS_OVERS,
  eligibleWaitingEntries,
  emptyClosedList,
  expireOffers,
  isOfferExpired,
  markOtherOpenClassesWhereWaiting,
  occupiedPlaces,
  offerFreePlaces,
  removeConflictingEntries,
  runFollowUpLoop,
  toPublicEntry,
  withdrawOffersForCapacity,
} from './waitlist.ts';

const MAX_PLACES = 4;
const NO_ERROR = Symbol('NO_ERROR');

class NoChange {
  readonly outcome: unknown;
  constructor(outcome: unknown) {
    this.outcome = outcome;
  }
}

type StepResult<T> = { ok: true; value: T } | { ok: false; error: unknown };
type Outcome<T> = StepResult<T> & { messages: Message[] };

export interface BookingOptions {
  store: Store;
  notify: (message: Message) => void;
  clock?: () => number;
}

function assertPlaces(places: number): void {
  if (!Number.isInteger(places) || places < 1 || places > MAX_PLACES) {
    throw new RangeError(`A booking is for 1 to ${MAX_PLACES} places`);
  }
}

function hasOverlappingBooking(data: Data, cls: StudioClass, memberId: string): boolean {
  for (const booking of data.bookings) {
    if (booking.memberId !== memberId || booking.status !== 'booked' || booking.classId === cls.id) {
      continue;
    }
    const other = data.classes.find((c) => c.id === booking.classId);
    if (other && classesOverlap(cls, other)) return true;
  }
  return false;
}

function isOnWaitlist(data: Data, classId: string, memberId: string): boolean {
  return (data.waitlist ?? []).some((e) => e.classId === classId && e.memberId === memberId);
}

function runStep2(
  data: Data,
  cls: StudioClass,
  now: number,
  messages: Message[],
  marked: Set<string>,
): void {
  if (isListClosed(cls, now)) {
    emptyClosedList(data, cls, now, messages, marked);
  } else {
    offerFreePlaces(data, cls, now, messages, marked);
  }
}

export function createBookings({ store, notify, clock = Date.now }: BookingOptions) {
  const queue: Message[] = [];
  let flushing = false;

  function emit(messages: Message[]): void {
    if (messages.length === 0) return;
    for (const message of messages) queue.push(message);
    if (flushing) return;
    flushing = true;
    try {
      while (queue.length > 0) {
        const message = queue.shift()!;
        try {
          notify({ ...message });
        } catch {
          // Nothing is undone; remaining messages still go out.
        }
      }
    } finally {
      queue.length = 0;
      flushing = false;
    }
  }

  function runTransaction<T>(fn: (data: Data, messages: Message[]) => StepResult<T>): T {
    let outcome: Outcome<T>;
    try {
      outcome = store.update((data) => {
        const before = JSON.stringify(data);
        const messages: Message[] = [];
        const res = fn(data, messages);
        const wrapped: Outcome<T> = res.ok
          ? { ok: true, value: res.value, messages }
          : { ok: false, error: res.error, messages };
        if (messages.length === 0 && JSON.stringify(data) === before) {
          throw new NoChange(wrapped);
        }
        return wrapped;
      });
    } catch (err) {
      if (err instanceof NoChange) {
        outcome = err.outcome as Outcome<T>;
      } else {
        throw err;
      }
    }
    emit(outcome.messages);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  function runClassCall<T>(
    classId: string,
    now: number,
    options: { runStep2: boolean; runStep4: boolean },
    step3: (data: Data, cls: StudioClass, messages: Message[], marked: Set<string>) => void,
    readResult: (data: Data) => T,
  ): T {
    return runTransaction((data, messages) => {
      const cls = findClass(data, classId);
      const marked = new Set<string>();

      expireOffers(data, cls, now, messages, marked);
      if (options.runStep2) {
        runStep2(data, cls, now, messages, marked);
      }

      const snapshot = structuredClone(data);
      const msgLen = messages.length;
      const markedSnap = new Set(marked);
      let step3Error: unknown = NO_ERROR;
      try {
        step3(data, cls, messages, marked);
      } catch (err) {
        step3Error = err;
        for (const key of Object.keys(data)) {
          delete (data as unknown as Record<string, unknown>)[key];
        }
        Object.assign(data, snapshot);
        messages.length = msgLen;
        marked.clear();
        for (const id of markedSnap) marked.add(id);
      }

      if (step3Error === NO_ERROR && options.runStep4) {
        offerFreePlaces(data, findClass(data, classId), now, messages, marked);
      }

      runFollowUpLoop(data, now, messages, marked);

      if (step3Error !== NO_ERROR) {
        return { ok: false, error: step3Error };
      }
      return { ok: true, value: readResult(data) };
    });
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
    assertPlaces(places);
    const now = clock();
    findClass(store.read(), classId);
    let bookingId = '';
    return runClassCall(
      classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls, messages, marked) => {
        if (cls.calledOff || now >= cls.startsAt) throw new ClassClosedError(`${cls.title} is closed`);
        if (
          activeBookings(data, classId).some((b) => b.memberId === memberId) ||
          hasOverlappingBooking(data, cls, memberId)
        ) {
          throw new AlreadyBookedError(`${memberId} has already booked ${cls.title}`);
        }
        if (isOnWaitlist(data, classId, memberId)) {
          throw new AlreadyWaitingError(`${memberId} is already on the waiting list for ${cls.title}`);
        }
        const free = Math.max(0, cls.capacity - occupiedPlaces(data, classId));
        const eligible = eligibleWaitingEntries(data, cls, now);
        if (places > free || eligible.some((e) => (e.passOvers ?? 0) >= MAX_PASS_OVERS)) {
          throw new ClassFullError(`${cls.title} is full`);
        }
        for (const entry of eligible) {
          entry.passOvers = (entry.passOvers ?? 0) + 1;
        }
        data.lastId += 1;
        const booking: Booking = {
          id: `b${data.lastId}`,
          classId,
          memberId,
          places,
          status: 'booked',
          bookedAt: now,
        };
        data.bookings.push(booking);
        bookingId = booking.id;
        messages.push({ to: memberId, kind: 'booked', classId, places });
        removeConflictingEntries(data, cls, memberId, now, marked);
      },
      (data) => ({ ...data.bookings.find((b) => b.id === bookingId)! }),
    );
  }

  /** Gives the places back. Cancelling again changes nothing. */
  function cancel(bookingId: string): Booking {
    const now = clock();
    const existing = store.read().bookings.find((b) => b.id === bookingId);
    if (!existing) throw new NotFoundError(`There is no booking ${bookingId}`);
    return runClassCall(
      existing.classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls, messages) => {
        const found = data.bookings.find((b) => b.id === bookingId)!;
        if (found.status === 'cancelled') return;
        if (now >= cls.startsAt) throw new ClassClosedError(`${cls.title} has started`);
        const dropped = found.places ?? 1;
        const fee = cancellationFee(cls, dropped, now);
        found.status = 'cancelled';
        found.cancelledAt = now;
        found.feeCents = (found.feeCents ?? 0) + fee;
        if (fee > 0) {
          recordLateFeeEvent(data, cls, found, dropped, now);
        }
        messages.push({
          to: found.memberId,
          kind: 'cancelled',
          classId: found.classId,
          feeCents: found.feeCents,
        });
      },
      (data) => ({ ...data.bookings.find((b) => b.id === bookingId)! }),
    );
  }

  function changePlaces(bookingId: string, places: number): Booking {
    assertPlaces(places);
    const now = clock();
    const existing = store.read().bookings.find((b) => b.id === bookingId);
    if (!existing) throw new NotFoundError(`There is no booking ${bookingId}`);
    return runClassCall(
      existing.classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls) => {
        const found = data.bookings.find((b) => b.id === bookingId)!;
        if (found.status === 'cancelled' || cls.calledOff || now >= cls.startsAt) {
          throw new ClassClosedError(`${cls.title} is closed`);
        }
        const current = found.places ?? 1;
        if (places === current) return;
        if (places > current) {
          const extra = places - current;
          const free = Math.max(0, cls.capacity - occupiedPlaces(data, cls.id));
          const eligible = eligibleWaitingEntries(data, cls, now);
          if (extra > free || eligible.some((e) => (e.passOvers ?? 0) >= MAX_PASS_OVERS)) {
            throw new ClassFullError(`${cls.title} is full`);
          }
          for (const entry of eligible) {
            entry.passOvers = (entry.passOvers ?? 0) + 1;
          }
          found.places = places;
        } else {
          const dropped = current - places;
          found.places = places;
          const fee = cancellationFee(cls, dropped, now);
          if (fee > 0) {
            found.feeCents = (found.feeCents ?? 0) + fee;
            recordLateFeeEvent(data, cls, found, dropped, now);
          }
        }
      },
      (data) => ({ ...data.bookings.find((b) => b.id === bookingId)! }),
    );
  }

  /** The studio calls off a class, for example because the teacher is ill. Nobody pays a fee for that. */
  function callOff(classId: string): void {
    const now = clock();
    findClass(store.read(), classId);
    runClassCall(
      classId,
      now,
      { runStep2: false, runStep4: false },
      (data, cls, messages, marked) => {
        const active = activeBookings(data, classId);
        if (active.length > 0 && now >= cls.startsAt) {
          throw new ClassClosedError(`${cls.title} has started`);
        }
        for (const booking of active) {
          booking.status = 'cancelled';
          booking.cancelledAt = now;
          if (booking.feeCents === undefined) booking.feeCents = 0;
          messages.push({ to: booking.memberId, kind: 'cancelled', classId, feeCents: 0 });
        }
        waiveAllLateFees(data, cls, messages);
        cls.calledOff = true;
        emptyClosedList(data, cls, now, messages, marked);
      },
      () => undefined,
    );
  }

  /** Bookings stay, also when there are more of them than the new capacity. */
  function setCapacity(classId: string, capacity: number): StudioClass {
    if (!Number.isInteger(capacity) || capacity < 0) {
      throw new RangeError('The capacity is a whole number of places');
    }
    const now = clock();
    findClass(store.read(), classId);
    return runClassCall(
      classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls, messages, marked) => {
        const previous = cls.capacity;
        cls.capacity = capacity;
        if (capacity < previous) {
          withdrawOffersForCapacity(data, cls, now, messages, marked);
        }
      },
      (data) => ({ ...findClass(data, classId) }),
    );
  }

  function joinWaitlist(classId: string, memberId: string, places = 1): WaitlistEntry {
    assertPlaces(places);
    const now = clock();
    findClass(store.read(), classId);
    let entryId = '';
    return runClassCall(
      classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls) => {
        if (isListClosed(cls, now)) {
          throw new ListClosedError(`The waiting list for ${cls.title} is closed`);
        }
        if (
          activeBookings(data, classId).some((b) => b.memberId === memberId) ||
          hasOverlappingBooking(data, cls, memberId)
        ) {
          throw new AlreadyBookedError(`${memberId} has already booked ${cls.title}`);
        }
        if (isOnWaitlist(data, classId, memberId)) {
          throw new AlreadyWaitingError(`${memberId} is already on the waiting list for ${cls.title}`);
        }
        data.lastId += 1;
        const entry: StoredWaitlistEntry = {
          id: `w${data.lastId}`,
          classId,
          memberId,
          places,
          status: 'waiting',
          offerEndsAt: null,
          passOvers: 0,
          offeredAt: null,
        };
        (data.waitlist ??= []).push(entry);
        entryId = entry.id;
      },
      (data) => toPublicEntry((data.waitlist ?? []).find((e) => e.id === entryId)!),
    );
  }

  function acceptOffer(entryId: string, places?: number): Booking {
    const now = clock();
    const existing = (store.read().waitlist ?? []).find((e) => e.id === entryId);
    if (!existing) throw new NoOfferError(`There is no open offer ${entryId}`);
    let bookingId = '';
    return runClassCall(
      existing.classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls, messages, marked) => {
        const list = data.waitlist ?? [];
        const index = list.findIndex((e) => e.id === entryId);
        const entry = index >= 0 ? list[index] : undefined;
        if (!entry || entry.status !== 'offered') {
          throw new NoOfferError(`There is no open offer ${entryId}`);
        }
        const take = places === undefined ? entry.places : places;
        if (!Number.isInteger(take) || take < 1 || take > entry.places) {
          throw new RangeError(`Accepted places must be between 1 and ${entry.places}`);
        }
        list.splice(index, 1);
        data.lastId += 1;
        const booking: Booking = {
          id: `b${data.lastId}`,
          classId: cls.id,
          memberId: entry.memberId,
          places: take,
          status: 'booked',
          bookedAt: now,
        };
        data.bookings.push(booking);
        bookingId = booking.id;
        messages.push({ to: entry.memberId, kind: 'booked', classId: cls.id, places: take });
        lowerLateFees(data, cls, entry.memberId, take, messages);
        removeConflictingEntries(data, cls, entry.memberId, now, marked);
        markOtherOpenClassesWhereWaiting(data, entry.memberId, cls.id, now, marked);
      },
      (data) => ({ ...data.bookings.find((b) => b.id === bookingId)! }),
    );
  }

  function leaveWaitlist(entryId: string): void {
    const now = clock();
    const existing = (store.read().waitlist ?? []).find((e) => e.id === entryId);
    if (!existing) return;
    runClassCall(
      existing.classId,
      now,
      { runStep2: true, runStep4: true },
      (data, cls, _messages, marked) => {
        const list = data.waitlist;
        if (!list) return;
        const index = list.findIndex((e) => e.id === entryId);
        if (index < 0) return;
        const [removed] = list.splice(index, 1);
        if (removed && removed.status === 'offered') {
          markOtherOpenClassesWhereWaiting(data, removed.memberId, cls.id, now, marked);
        }
      },
      () => undefined,
    );
  }

  function tick(): void {
    const now = clock();
    runTransaction((data, messages) => {
      const marked = new Set<string>();
      for (const cls of data.classes) {
        expireOffers(data, cls, now, messages, marked);
      }
      for (const cls of data.classes) {
        marked.delete(cls.id);
        runStep2(data, cls, now, messages, marked);
      }
      runFollowUpLoop(data, now, messages, marked);
      return { ok: true, value: undefined };
    });
  }

  /** Everybody who comes to a class. */
  function bookings(classId: string): Booking[] {
    return activeBookings(store.read(), classId).map((b) => ({ ...b }));
  }

  function waitlist(classId: string): WaitlistEntry[] {
    const now = clock();
    const data = store.read();
    const cls = findClass(data, classId);
    if (isListClosed(cls, now)) return [];
    return (data.waitlist ?? [])
      .filter((e) => e.classId === classId && !isOfferExpired(e, now))
      .map(toPublicEntry);
  }

  /** The website shows this number next to a class. */
  function freePlaces(classId: string): number {
    const now = clock();
    const raw = store.read();
    const cls = findClass(raw, classId);
    if (cls.calledOff || now >= cls.startsAt) return 0;
    const sim = structuredClone(raw);
    const simCls = findClass(sim, classId);
    const simMessages: Message[] = [];
    const simMarked = new Set<string>();
    expireOffers(sim, simCls, now, simMessages, simMarked);
    runStep2(sim, simCls, now, simMessages, simMarked);
    if (eligibleWaitingEntries(sim, simCls, now).some((e) => (e.passOvers ?? 0) >= MAX_PASS_OVERS)) {
      return 0;
    }
    return Math.max(0, simCls.capacity - occupiedPlaces(sim, simCls.id));
  }

  return {
    addClass,
    book,
    cancel,
    changePlaces,
    callOff,
    setCapacity,
    joinWaitlist,
    acceptOffer,
    leaveWaitlist,
    tick,
    bookings,
    waitlist,
    freePlaces,
  };
}
