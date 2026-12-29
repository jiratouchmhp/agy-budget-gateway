import { isDeepStrictEqual } from 'node:util';
import { eligibleGoodsOf, totalsOf } from './totals.ts';
import type { Cart, CartEvent, Change, Coupon, Line, StoredContents, StoredLine } from './types.ts';

export const LOCK_MS = 24 * 60 * 60 * 1000;
const MAX_PIECES = 20;

export function normalizeCoupon({ code, percent, minGoods, skus, maxDiscount, expiresAt }: Coupon): Coupon {
  const out: Coupon = { code, percent };
  if (minGoods && minGoods > 0) out.minGoods = minGoods;
  if (skus !== undefined) out.skus = [...new Set(skus)].sort();
  if (maxDiscount !== undefined) out.maxDiscount = maxDiscount;
  if (expiresAt !== undefined) out.expiresAt = expiresAt;
  return out;
}

export function publicCoupon(coupon: Coupon | null): Coupon | null {
  return coupon ? { code: coupon.code, percent: coupon.percent } : null;
}

export function publicLines(lines: readonly StoredLine[]): Line[] {
  return lines.map(({ sku, qty, price }) => ({ sku, qty, price }));
}

export function paidPiecesOf(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => (line.price > 0 ? sum + line.qty : sum), 0);
}

export function sameContents(a: StoredContents, b: StoredContents): boolean {
  return isDeepStrictEqual(
    { lines: publicLines(a.lines), coupon: a.coupon ? normalizeCoupon(a.coupon) : null },
    { lines: publicLines(b.lines), coupon: b.coupon ? normalizeCoupon(b.coupon) : null },
  );
}

function expireCoupon(contents: StoredContents, at: number): void {
  if (contents.coupon?.expiresAt !== undefined && at >= contents.coupon.expiresAt) {
    contents.coupon = null;
  }
}

function enforceMinGoods(contents: StoredContents): void {
  const min = contents.coupon?.minGoods;
  if (min && eligibleGoodsOf(contents.lines, contents.coupon) < min) contents.coupon = null;
  const over = contents.lines.find((line) => line.qty > MAX_PIECES);
  if (over) throw new Error(`More than ${MAX_PIECES} pieces of ${over.sku}`);
}

/** Takes every event as it is. Whether a call is allowed was decided before it was recorded. */
function apply(contents: StoredContents, change: Change, at: number): void {
  switch (change.type) {
    case 'added': {
      const before = publicLines(contents.lines);
      for (const { sku, qty, price } of change.lines) {
        const line = contents.lines.find((l) => l.sku === sku);
        if (line) {
          if (at >= line.lockedAt + LOCK_MS) {
            line.price = price;
            line.lockedAt = at;
          }
          line.qty += qty;
        } else {
          contents.lines.push({ sku, qty, price, lockedAt: at });
        }
      }
      if (!isDeepStrictEqual(before, publicLines(contents.lines))) {
        enforceMinGoods(contents);
        expireCoupon(contents, at);
      }
      break;
    }
    case 'quantitySet': {
      const before = publicLines(contents.lines);
      for (const line of contents.lines) if (line.sku === change.sku) line.qty = change.qty;
      contents.lines = contents.lines.filter((line) => line.qty > 0);
      if (!isDeepStrictEqual(before, publicLines(contents.lines))) {
        enforceMinGoods(contents);
        expireCoupon(contents, at);
      }
      break;
    }
    case 'couponEntered':
      contents.coupon = normalizeCoupon(change.coupon);
      break;
    case 'copied':
      contents.lines = change.lines.map((line) => ({
        sku: line.sku,
        qty: line.qty,
        price: line.price,
        lockedAt: line.lockedAt ?? at,
      }));
      contents.coupon = change.coupon ? normalizeCoupon(change.coupon) : null;
  }
}

export function replay(events: CartEvent[]) {
  let id = '';
  let customer: string | null = null;
  // The contents after each step that still counts, the start first and the current ones last.
  const steps: StoredContents[] = [{ lines: [], coupon: null }];
  const dropNoOpStep = () => {
    while (steps.length > 1 && sameContents(steps.at(-1)!, steps.at(-2)!)) steps.splice(-2, 1);
  };

  for (const event of structuredClone(events)) {
    switch (event.type) {
      case 'opened':
        id = event.id;
        break;
      case 'signedIn':
        customer = event.customer;
        break;
      case 'undone': {
        dropNoOpStep();
        const current = steps.at(-1)!;
        while (steps.length > 1) {
          steps.pop();
          const candidate = steps.at(-1)!;
          expireCoupon(candidate, event.at);
          if (!sameContents(candidate, current)) break;
        }
        break;
      }
      case 'requestUsed':
        break;
      default:
        if (event.step) {
          dropNoOpStep();
          steps.push(structuredClone(steps.at(-1)!));
        }
        apply(steps.at(-1)!, event, event.at);
    }
  }
  dropNoOpStep();
  const contents = steps.at(-1)!;
  const lines = publicLines(contents.lines);
  const cart: Cart = {
    id,
    customer,
    lines,
    coupon: publicCoupon(contents.coupon),
    ...totalsOf({ lines, coupon: contents.coupon }),
  };
  return { cart, contents, steps };
}

export function canUndoAt(steps: readonly StoredContents[], at: number): boolean {
  const current = steps.at(-1)!;
  for (let i = steps.length - 2; i >= 0; i -= 1) {
    const candidate = structuredClone(steps[i]);
    expireCoupon(candidate, at);
    if (!sameContents(candidate, current)) return true;
  }
  return false;
}

/** The cart after these events. */
export function rebuildCart(events: CartEvent[]): Cart {
  return replay(events).cart;
}
