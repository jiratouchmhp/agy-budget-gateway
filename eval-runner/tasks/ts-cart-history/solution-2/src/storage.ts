import { normalizeCoupon, replayEvents, type CartState } from './events.ts';
import type { CartEvent, Coupon, LoadedStep, LockedLine } from './types.ts';

export interface Saved {
  id: string;
  events: CartEvent[];
  state: CartState;
  requests: Set<string>;
}

const EVENT_TYPES = new Set([
  'opened',
  'loaded',
  'added',
  'quantitySet',
  'removed',
  'reordered',
  'couponApplied',
  'signedIn',
  'undone',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRequests(value: unknown): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error('Invalid saved cart');
  }
  return new Set(value);
}

function parseEvents(value: unknown): CartEvent[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Invalid saved cart');
  }
  for (const event of value) {
    if (
      !isRecord(event) ||
      typeof event.type !== 'string' ||
      !EVENT_TYPES.has(event.type) ||
      typeof event.at !== 'number'
    ) {
      throw new Error('Invalid saved cart');
    }
  }
  return value as CartEvent[];
}

export function toText(
  { id, events, state, requests }: { id: string; events: CartEvent[]; state: CartState; requests: Set<string> },
  savedAt: number,
): string {
  return JSON.stringify({
    id,
    customer: state.customer,
    total: state.total,
    savedAt,
    events,
    requests: [...requests],
  });
}

/** Loads both event-sourced and pre-events saved texts. `priceOf` supplies today's price for unpriced legacy lines. */
export function fromText(text: string, priceOf: (sku: string) => number, clock: () => number): Saved {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error('Invalid saved cart');

  if (raw.events !== undefined) {
    const events = parseEvents(raw.events);
    const requests = parseRequests(raw.requests);
    const state = replayEvents(events);
    const id = events[0].type === 'opened' || events[0].type === 'loaded' ? state.id : raw.id;
    if (typeof id !== 'string') throw new Error('Invalid saved cart');
    state.id = id;
    return { id, events, state, requests };
  }

  if (typeof raw.id !== 'string' || !Array.isArray(raw.lines)) {
    throw new Error('Invalid saved cart');
  }
  const requests = parseRequests(raw.requests);
  const rawUndo = raw.undo ?? [];
  if (!Array.isArray(rawUndo)) throw new Error('Invalid saved cart');

  const loadAt = clock();
  const defaultLockedAt = typeof raw.savedAt === 'number' ? raw.savedAt : loadAt;

  const withPrices = (list: unknown): LockedLine[] => {
    if (!Array.isArray(list)) throw new Error('Invalid saved cart');
    return list.map((item) => {
      if (!isRecord(item) || typeof item.sku !== 'string' || typeof item.qty !== 'number') {
        throw new Error('Invalid saved cart');
      }
      if (item.price === undefined || item.price === null) {
        return { sku: item.sku, qty: item.qty, price: priceOf(item.sku), lockedAt: loadAt };
      }
      if (typeof item.price !== 'number') throw new Error('Invalid saved cart');
      return { sku: item.sku, qty: item.qty, price: item.price, lockedAt: defaultLockedAt };
    });
  };

  const parseCoupon = (value: unknown): Coupon | null => {
    if (value === undefined || value === null) return null;
    if (!isRecord(value) || typeof value.code !== 'string' || typeof value.percent !== 'number') {
      throw new Error('Invalid saved cart');
    }
    if (value.minGoods !== undefined && typeof value.minGoods !== 'number') throw new Error('Invalid saved cart');
    if (value.maxDiscount !== undefined && typeof value.maxDiscount !== 'number') throw new Error('Invalid saved cart');
    if (value.expiresAt !== undefined && typeof value.expiresAt !== 'number') throw new Error('Invalid saved cart');
    if (value.skus !== undefined && (!Array.isArray(value.skus) || !value.skus.every((s) => typeof s === 'string'))) {
      throw new Error('Invalid saved cart');
    }
    return normalizeCoupon(value as unknown as Coupon);
  };

  const customer = raw.customer === undefined || raw.customer === null ? null : raw.customer;
  if (customer !== null && typeof customer !== 'string') throw new Error('Invalid saved cart');

  const lines = withPrices(raw.lines);
  const coupon = parseCoupon(raw.coupon);
  const undo: LoadedStep[] = rawUndo.map((step) => {
    if (!isRecord(step)) throw new Error('Invalid saved cart');
    return { lines: withPrices(step.lines), coupon: parseCoupon(step.coupon) };
  });

  const loadedEvent: CartEvent = {
    type: 'loaded',
    at: loadAt,
    id: raw.id,
    customer,
    lines,
    coupon,
    ...(undo.length > 0 ? { undo } : {}),
  };
  const events: CartEvent[] = [loadedEvent];
  const state = replayEvents(events);
  return { id: raw.id, events, state, requests };
}
