import { CLOSE_BEFORE_MS, bookedPlaces, classesOverlap, isListClosed } from './classes.ts';
import type { Data, Message, StoredWaitlistEntry, StudioClass, WaitlistEntry } from './types.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DAY_START_MS = 8 * HOUR_MS;
const DAY_END_MS = 22 * HOUR_MS;
const OFFER_DAYTIME_MS = 4 * HOUR_MS;
export const MAX_PASS_OVERS = 3;

export function toPublicEntry(entry: StoredWaitlistEntry): WaitlistEntry {
  return {
    id: entry.id,
    classId: entry.classId,
    memberId: entry.memberId,
    places: entry.places,
    status: entry.status,
    offerEndsAt: entry.offerEndsAt,
  };
}

export function isOfferExpired(entry: StoredWaitlistEntry, now: number): boolean {
  return entry.status === 'offered' && entry.offerEndsAt !== null && now >= entry.offerEndsAt;
}

export function isUnexpiredOffer(entry: StoredWaitlistEntry, now: number): boolean {
  return entry.status === 'offered' && entry.offerEndsAt !== null && now < entry.offerEndsAt;
}

/** Adds `duration` ms counting only between 08:00 and 22:00 UTC each day. */
export function addDaytimeMs(start: number, duration: number): number {
  let remaining = duration;
  let cursor = start;
  while (remaining > 0) {
    const day = Math.floor(cursor / DAY_MS) * DAY_MS;
    const open = day + DAY_START_MS;
    const close = day + DAY_END_MS;
    if (cursor < open) {
      cursor = open;
    } else if (cursor >= close) {
      cursor = day + DAY_MS + DAY_START_MS;
      continue;
    }
    const available = close - cursor;
    if (remaining <= available) {
      return cursor + remaining;
    }
    remaining -= available;
    cursor = day + DAY_MS + DAY_START_MS;
  }
  return cursor;
}

export function computeOfferEndsAt(now: number, cls: StudioClass): number {
  return Math.min(addDaytimeMs(now, OFFER_DAYTIME_MS), cls.startsAt - CLOSE_BEFORE_MS);
}

/**
 * Total places held by active bookings and stored `offered` entries in a class.
 * Expired offers still in the list continue to hold places until step 1 runs on that class (rule 14).
 */
export function occupiedPlaces(data: Data, classId: string): number {
  const offered = (data.waitlist ?? [])
    .filter((e) => e.classId === classId && e.status === 'offered')
    .reduce((sum, e) => sum + e.places, 0);
  return bookedPlaces(data, classId) + offered;
}

/** Checks rule 13 across other classes without mutating them; expired offers do not count (rule 8). */
export function hasUnexpiredOfferElsewhere(
  data: Data,
  memberId: string,
  excludeClassId: string,
  now: number,
): boolean {
  return (data.waitlist ?? []).some(
    (e) => e.memberId === memberId && e.classId !== excludeClassId && isUnexpiredOffer(e, now),
  );
}

/** Waiting entries that can be passed over and can hold up the list (excluding rules 4 and 13). */
export function eligibleWaitingEntries(
  data: Data,
  cls: StudioClass,
  now: number,
): StoredWaitlistEntry[] {
  return (data.waitlist ?? []).filter(
    (e) =>
      e.classId === cls.id &&
      e.status === 'waiting' &&
      e.places <= cls.capacity &&
      !hasUnexpiredOfferElsewhere(data, e.memberId, cls.id, now),
  );
}

export function markOtherOpenClassesWhereWaiting(
  data: Data,
  memberId: string,
  excludeClassId: string,
  now: number,
  marked: Set<string>,
): void {
  const list = data.waitlist;
  if (!list || list.length === 0) return;
  for (const entry of list) {
    if (entry.memberId !== memberId || entry.classId === excludeClassId || entry.status !== 'waiting') {
      continue;
    }
    const cls = data.classes.find((c) => c.id === entry.classId);
    if (cls && !isListClosed(cls, now)) {
      marked.add(cls.id);
    }
  }
}

export function expireOffers(
  data: Data,
  cls: StudioClass,
  now: number,
  messages: Message[],
  marked: Set<string>,
): void {
  const list = data.waitlist;
  if (!list || list.length === 0) return;
  const expiredMembers: string[] = [];
  const kept: StoredWaitlistEntry[] = [];
  for (const entry of list) {
    if (entry.classId === cls.id && isOfferExpired(entry, now)) {
      messages.push({ to: entry.memberId, kind: 'offer_ended', classId: cls.id });
      expiredMembers.push(entry.memberId);
    } else {
      kept.push(entry);
    }
  }
  if (kept.length !== list.length) {
    data.waitlist = kept;
  }
  for (const memberId of expiredMembers) {
    markOtherOpenClassesWhereWaiting(data, memberId, cls.id, now, marked);
  }
}

export function emptyClosedList(
  data: Data,
  cls: StudioClass,
  now: number,
  messages: Message[],
  marked: Set<string>,
): void {
  const list = data.waitlist;
  if (!list || list.length === 0) return;
  const lostOfferMembers: string[] = [];
  const kept: StoredWaitlistEntry[] = [];
  for (const entry of list) {
    if (entry.classId === cls.id) {
      messages.push({ to: entry.memberId, kind: 'list_closed', classId: cls.id });
      if (entry.status === 'offered') {
        lostOfferMembers.push(entry.memberId);
      }
    } else {
      kept.push(entry);
    }
  }
  if (kept.length !== list.length) {
    data.waitlist = kept;
  }
  for (const memberId of lostOfferMembers) {
    markOtherOpenClassesWhereWaiting(data, memberId, cls.id, now, marked);
  }
}

export function offerFreePlaces(
  data: Data,
  cls: StudioClass,
  now: number,
  messages: Message[],
  marked: Set<string>,
): void {
  if (isListClosed(cls, now)) return;
  const list = data.waitlist;
  if (!list || list.length === 0) return;

  let free = Math.max(0, cls.capacity - occupiedPlaces(data, cls.id));
  if (free === 0) return;

  const skippedAhead: StoredWaitlistEntry[] = [];
  for (const entry of list) {
    if (free === 0) break;
    if (entry.classId !== cls.id || entry.status !== 'waiting') continue;
    if (hasUnexpiredOfferElsewhere(data, entry.memberId, cls.id, now)) continue;
    if (entry.places > cls.capacity) continue;

    if (entry.places <= free) {
      const endsAt = computeOfferEndsAt(now, cls);
      entry.status = 'offered';
      entry.offerEndsAt = endsAt;
      entry.offeredAt = now;
      free -= entry.places;

      let blocked = false;
      for (const ahead of skippedAhead) {
        const next = (ahead.passOvers ?? 0) + 1;
        ahead.passOvers = next;
        if (next >= MAX_PASS_OVERS) blocked = true;
      }

      messages.push({
        to: entry.memberId,
        kind: 'offer',
        classId: cls.id,
        entryId: entry.id,
        places: entry.places,
        endsAt,
      });
      markOtherOpenClassesWhereWaiting(data, entry.memberId, cls.id, now, marked);

      if (blocked) break;
    } else {
      if ((entry.passOvers ?? 0) >= MAX_PASS_OVERS) break;
      skippedAhead.push(entry);
    }
  }
}

export function withdrawOffersForCapacity(
  data: Data,
  cls: StudioClass,
  now: number,
  messages: Message[],
  marked: Set<string>,
): void {
  const list = data.waitlist;
  if (!list || list.length === 0) return;

  const openOffers: Array<{ entry: StoredWaitlistEntry; index: number }> = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]!;
    if (entry.classId === cls.id && entry.status === 'offered') {
      openOffers.push({ entry, index: i });
    }
  }
  if (openOffers.length === 0) return;

  openOffers.sort((a, b) => (a.entry.offeredAt ?? 0) - (b.entry.offeredAt ?? 0) || a.index - b.index);

  let used = bookedPlaces(data, cls.id);
  const withdrawnIds = new Set<string>();
  const lostOfferMembers: string[] = [];
  for (const { entry } of openOffers) {
    if (used + entry.places <= cls.capacity) {
      used += entry.places;
    } else {
      withdrawnIds.add(entry.id);
      entry.status = 'waiting';
      entry.offerEndsAt = null;
      entry.offeredAt = null;
      lostOfferMembers.push(entry.memberId);
    }
  }
  if (withdrawnIds.size === 0) return;

  for (const entry of list) {
    if (withdrawnIds.has(entry.id)) {
      messages.push({ to: entry.memberId, kind: 'offer_withdrawn', classId: cls.id });
    }
  }
  for (const memberId of lostOfferMembers) {
    markOtherOpenClassesWhereWaiting(data, memberId, cls.id, now, marked);
  }
}

/** Silently removes waiting and unexpired-offer entries in overlapping open classes (rule 15). */
export function removeConflictingEntries(
  data: Data,
  bookedCls: StudioClass,
  memberId: string,
  now: number,
  marked: Set<string>,
): void {
  const list = data.waitlist;
  if (!list || list.length === 0) return;

  let lostOffer = false;
  const kept: StoredWaitlistEntry[] = [];
  for (const entry of list) {
    if (entry.memberId === memberId && entry.classId !== bookedCls.id) {
      const otherCls = data.classes.find((c) => c.id === entry.classId);
      if (otherCls && !isListClosed(otherCls, now) && classesOverlap(bookedCls, otherCls)) {
        const activeOffer = isUnexpiredOffer(entry, now);
        if (entry.status === 'waiting' || activeOffer) {
          marked.add(otherCls.id);
          if (activeOffer) lostOffer = true;
          continue;
        }
      }
    }
    kept.push(entry);
  }
  if (kept.length !== list.length) {
    data.waitlist = kept;
  }
  if (lostOffer) {
    markOtherOpenClassesWhereWaiting(data, memberId, bookedCls.id, now, marked);
  }
}

/** Runs step 4 on marked open classes in earliest-added order until none remain (rule 14). */
export function runFollowUpLoop(
  data: Data,
  now: number,
  messages: Message[],
  marked: Set<string>,
): void {
  while (marked.size > 0) {
    const next = data.classes.find((c) => marked.has(c.id) && !isListClosed(c, now));
    if (!next) break;
    marked.delete(next.id);
    offerFreePlaces(data, next, now, messages, marked);
  }
}
