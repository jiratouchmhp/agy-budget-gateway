// The rules of the waiting list. The numbers are those in docs/waiting-list.md.
import { activeBookings, bookedPlaces } from './classes.ts';
import type { Data, Message, StoredEntry, StudioClass } from './types.ts';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OFFER_MS = 4 * HOUR;
const DAYTIME_START_MS = 8 * HOUR;
const DAYTIME_END_MS = 22 * HOUR;
const CLOSES_BEFORE_MS = 2 * HOUR;
const DEFAULT_DURATION_MINUTES = 120;
const MAX_PASSED_OVER = 3;

/** One class during one step of a call. */
export interface Turn {
  data: Data;
  cls: StudioClass;
  now: number;
  /** Members whose open-offer status changed during this turn (gained or stopped holding an offer). */
  changed: Set<string>;
  /** Other classes marked for the rule 14 follow-up loop (e.g. after removing a conflicting entry). */
  dirty: Set<string>;
  tell(to: string, kind: Message['kind'], more?: Partial<Message>): void;
}

const closesAt = (cls: StudioClass): number => cls.startsAt - CLOSES_BEFORE_MS;

const classEndsAt = (cls: StudioClass): number => cls.startsAt + (cls.durationMinutes ?? DEFAULT_DURATION_MINUTES) * MINUTE;

export const classesOverlap = (a: StudioClass, b: StudioClass): boolean =>
  a.startsAt < classEndsAt(b) && b.startsAt < classEndsAt(a);

export const listIsClosed = (cls: StudioClass, now: number): boolean => cls.calledOff === true || now >= closesAt(cls);

export const isOfferExpired = (entry: StoredEntry, now: number): boolean =>
  entry.status === 'offered' && entry.offerEndsAt !== null && now >= entry.offerEndsAt;

/** Rule 7: four daytime hours in [08:00, 22:00) UTC, capped at the real-time list closing time. */
export function offerDeadline(now: number, cls: StudioClass): number {
  let remaining = OFFER_MS;
  let cursor = now;
  while (remaining > 0) {
    const dt = new Date(cursor);
    const dayStart = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
    const open = dayStart + DAYTIME_START_MS;
    const close = dayStart + DAYTIME_END_MS;
    if (cursor < open) cursor = open;
    else if (cursor >= close) cursor = dayStart + DAY + DAYTIME_START_MS;
    else {
      const take = Math.min(remaining, close - cursor);
      cursor += take;
      remaining -= take;
    }
  }
  return Math.min(cursor, closesAt(cls));
}

/** The list of a class from front to back. */
export function listOf(data: Data, classId: string): StoredEntry[] {
  return data.waitlist.filter((e) => e.classId === classId);
}

export function remove(data: Data, entry: StoredEntry): void {
  data.waitlist = data.waitlist.filter((e) => e !== entry);
}

/** Rule 15: whether the member has an active booking in another class that overlaps `cls`. */
export function hasOverlappingBooking(data: Data, memberId: string, cls: StudioClass): boolean {
  for (const other of data.classes) {
    if (other.id === cls.id || !classesOverlap(cls, other)) continue;
    if (activeBookings(data, other.id).some((b) => b.memberId === memberId)) return true;
  }
  return false;
}

/** Rule 15: silently remove unexpired conflicting entries from other open overlapping classes. */
export function removeConflicts({ data, cls, now, changed, dirty }: Turn, memberId: string): void {
  const toRemove = new Set<StoredEntry>();
  for (const other of data.classes) {
    if (other.id === cls.id || listIsClosed(other, now) || !classesOverlap(cls, other)) continue;
    for (const entry of listOf(data, other.id)) {
      if (entry.memberId !== memberId) continue;
      if (entry.status === 'offered' && isOfferExpired(entry, now)) continue;
      toRemove.add(entry);
      dirty.add(other.id);
      if (entry.status === 'offered') changed.add(memberId);
    }
  }
  if (toRemove.size > 0) data.waitlist = data.waitlist.filter((e) => !toRemove.has(e));
}

/** Rules 8 and 13: whether the member currently holds an unexpired offer in another open class. */
export function hasOpenOfferElsewhere(data: Data, memberId: string, classId: string, now: number): boolean {
  for (const entry of data.waitlist) {
    if (entry.classId === classId || entry.memberId !== memberId) continue;
    if (entry.status !== 'offered' || isOfferExpired(entry, now)) continue;
    const other = data.classes.find((c) => c.id === entry.classId);
    if (other && !listIsClosed(other, now)) return true;
  }
  return false;
}

/** Rule 1. */
function unusedPlaces(data: Data, cls: StudioClass): number {
  const held = listOf(data, cls.id).reduce((sum, e) => sum + (e.status === 'offered' ? e.places : 0), 0);
  return Math.max(0, cls.capacity - bookedPlaces(data, cls.id) - held);
}

/** Whether a waiting entry can currently receive an offer and be counted as passed over. */
function isEligible(data: Data, entry: StoredEntry, cls: StudioClass, now: number): boolean {
  return (
    entry.status === 'waiting' &&
    entry.places <= cls.capacity &&
    !hasOpenOfferElsewhere(data, entry.memberId, cls.id, now)
  );
}

/** Rules 3, 4 and 13: free places are kept for this entry. */
function keepsPlaces(data: Data, entry: StoredEntry, cls: StudioClass, now: number): boolean {
  return isEligible(data, entry, cls, now) && entry.passedOver >= MAX_PASSED_OVER;
}

/** Rules 5 and 6: what somebody who is not on the list can book given an up-to-date class state. */
export function bookablePlaces(data: Data, cls: StudioClass, now: number): number {
  if (cls.calledOff || now >= cls.startsAt) return 0;
  return listOf(data, cls.id).some((e) => keepsPlaces(data, e, cls, now)) ? 0 : unusedPlaces(data, cls);
}

/** Call this when somebody behind these entries gets places. */
export function passOver(data: Data, entries: StoredEntry[], cls: StudioClass, now: number): void {
  for (const entry of entries) {
    if (isEligible(data, entry, cls, now)) entry.passedOver += 1;
  }
}

/** Step 1. */
export function endOffers({ data, cls, now, changed, tell }: Turn): void {
  for (const entry of listOf(data, cls.id)) {
    if (!isOfferExpired(entry, now)) continue;
    remove(data, entry);
    changed.add(entry.memberId);
    tell(entry.memberId, 'offer_ended');
  }
}

export function emptyList({ data, cls, changed, tell }: Turn): void {
  for (const entry of listOf(data, cls.id)) {
    if (entry.status === 'offered') changed.add(entry.memberId);
    remove(data, entry);
    tell(entry.memberId, 'list_closed');
  }
}

/** Steps 2 and 4. */
export function offerPlaces(turn: Turn): void {
  const { data, cls, now, changed, tell } = turn;
  if (listIsClosed(cls, now)) return emptyList(turn);
  const list = listOf(data, cls.id);
  for (const [i, entry] of list.entries()) {
    const ahead = list.slice(0, i);
    // Checked for every entry, because an offer in this loop can be the third time for somebody ahead.
    if (ahead.some((e) => keepsPlaces(data, e, cls, now))) return;
    if (entry.status === 'offered' || entry.places > unusedPlaces(data, cls)) continue;
    if (hasOpenOfferElsewhere(data, entry.memberId, cls.id, now)) continue;
    const endsAt = offerDeadline(now, cls);
    Object.assign(entry, { status: 'offered', offeredAt: now, offerEndsAt: endsAt });
    changed.add(entry.memberId);
    passOver(data, ahead, cls, now);
    tell(entry.memberId, 'offer', { entryId: entry.id, places: entry.places, endsAt });
  }
}

/** Rule 11: call this when the capacity has changed. */
export function takeBackOffers({ data, cls, changed, tell }: Turn): void {
  const offered = listOf(data, cls.id).filter((e) => e.status === 'offered');
  let left = cls.capacity - bookedPlaces(data, cls.id);
  // The sort keeps the order of the list for offers from the same moment.
  for (const entry of offered.toSorted((a, b) => a.offeredAt! - b.offeredAt!)) {
    if (entry.places <= left) left -= entry.places;
    else {
      Object.assign(entry, { status: 'waiting', offeredAt: null, offerEndsAt: null });
      changed.add(entry.memberId);
    }
  }
  for (const entry of offered) if (entry.status === 'waiting') tell(entry.memberId, 'offer_withdrawn');
}

/** Rule 14: mark every other open class where `memberId` is currently waiting. */
export function markWaitingClasses(
  data: Data,
  memberId: string,
  excludeClassId: string,
  now: number,
  dirty: Set<string>,
): void {
  for (const other of data.classes) {
    if (other.id === excludeClassId || listIsClosed(other, now)) continue;
    if (listOf(data, other.id).some((e) => e.status === 'waiting' && e.memberId === memberId)) {
      dirty.add(other.id);
    }
  }
}
