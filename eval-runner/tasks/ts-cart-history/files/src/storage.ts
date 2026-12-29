import { updateTotals } from './totals.ts';
import type { Cart, Contents, Line } from './types.ts';

export interface Saved {
  cart: Cart;
  /** Lines and coupon before each of the last calls, oldest first. */
  undo: Contents[];
  /** Request ids that were used. */
  requests: string[];
}

export function toText({ cart, undo, requests }: Saved, savedAt: number): string {
  return JSON.stringify({ ...cart, undo, requests, savedAt });
}

/** Older texts lack some fields. `priceOf` gives today's price for lines without one. */
export function fromText(text: string, priceOf: (sku: string) => number): Saved {
  const { id, customer = null, lines, coupon = null, undo = [], requests = [] } = JSON.parse(text);
  const withPrices = (list: Line[]) => list.map((line) => ({ ...line, price: line.price ?? priceOf(line.sku) }));
  const cart: Cart = { id, customer, lines: withPrices(lines), coupon, discount: 0, total: 0 };
  updateTotals(cart);
  return {
    cart,
    undo: undo.map((step: Contents) => ({ lines: withPrices(step.lines), coupon: step.coupon ?? null })),
    requests,
  };
}
