import { rebuildCart } from './events.ts';
import type { CartEvent, Coupon, Line, StoredLine } from './types.ts';

/** The fields next to the events are for the nightly jobs. */
export function toText(events: CartEvent[], savedAt: number): string {
  const { id, customer, total } = rebuildCart(events);
  return JSON.stringify({ id, customer, total, savedAt, events });
}

interface LegacyStep {
  lines: Line[];
  coupon?: Coupon | null;
}

/** `priceOf` gives today's price for lines without one. */
export function fromText(text: string, at: number, priceOf: (sku: string) => number): CartEvent[] {
  const saved = JSON.parse(text);
  if (saved.events) return saved.events;

  // A text from before we had events. Older ones lack some fields.
  const { id, customer = null, lines, coupon, undo = [], requests = [] } = saved;
  const baseLockedAt = typeof saved.savedAt === 'number' ? saved.savedAt : at;
  const copies: LegacyStep[] = [...undo, { lines: lines.map(({ sku, qty, price }: Line) => ({ sku, qty, price: price ?? priceOf(sku) })), coupon }];
  const withPrices = (list: Line[]): StoredLine[] =>
    list.map(({ sku, qty, price }) =>
      price === undefined || price === null
        ? { sku, qty, price: priceOf(sku), lockedAt: at }
        : { sku, qty, price, lockedAt: baseLockedAt },
    );
  return [
    { type: 'opened', at, id },
    ...(customer === null ? [] : [{ type: 'signedIn' as const, at, customer }]),
    // The oldest copy is the start of the list, and undo stops there.
    ...copies.map((copy, i) => ({
      type: 'copied' as const,
      at,
      step: i > 0,
      lines: copy.lines.map(({ sku, qty, price }) => ({ sku, qty, price, lockedAt: baseLockedAt })),
      coupon: copy.coupon ?? null,
    })),
    ...requests.map((requestId: string) => ({ type: 'requestUsed' as const, at, requestId })),
  ];
}
