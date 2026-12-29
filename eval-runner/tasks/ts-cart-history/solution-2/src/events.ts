import { computeTotals, eligibleGoods } from './totals.ts';
import type { Cart, CartEvent, Coupon, Line, LoadedStep, LockedLine } from './types.ts';

export const PRICE_LOCK_MS = 24 * 60 * 60 * 1000;

export interface CartState {
  id: string;
  customer: string | null;
  lines: LockedLine[];
  coupon: Coupon | null;
  discount: number;
  total: number;
  undo: LoadedStep[];
  /** Snapshot pushed when the current outer line/coupon-changing call began, until that call settles. */
  pendingStep: LoadedStep | null;
}

const cleanZero = (n: number): number => (n === 0 ? 0 : n);

/** Canonicalizes a coupon and copies its `skus` so later map/array edits cannot affect it. */
export function normalizeCoupon(coupon: Coupon): Coupon {
  const normalized: Coupon = {
    code: coupon.code,
    percent: cleanZero(coupon.percent),
  };
  if (coupon.minGoods !== undefined && coupon.minGoods > 0) {
    normalized.minGoods = coupon.minGoods;
  }
  if (coupon.skus !== undefined) {
    normalized.skus = [...new Set(coupon.skus)].sort();
  }
  if (coupon.maxDiscount !== undefined) {
    normalized.maxDiscount = cleanZero(coupon.maxDiscount);
  }
  if (coupon.expiresAt !== undefined) {
    normalized.expiresAt = cleanZero(coupon.expiresAt);
  }
  return normalized;
}

export function cloneCoupon(coupon: Coupon): Coupon {
  const copy: Coupon = { code: coupon.code, percent: coupon.percent };
  if (coupon.minGoods !== undefined) copy.minGoods = coupon.minGoods;
  if (coupon.skus !== undefined) copy.skus = coupon.skus.slice();
  if (coupon.maxDiscount !== undefined) copy.maxDiscount = coupon.maxDiscount;
  if (coupon.expiresAt !== undefined) copy.expiresAt = coupon.expiresAt;
  return copy;
}

export const cloneLines = (lines: readonly LockedLine[]): LockedLine[] =>
  lines.map(({ sku, qty, price, lockedAt }) => ({ sku, qty, price, lockedAt }));

export const cloneStep = (state: { lines: readonly LockedLine[]; coupon: Coupon | null }): LoadedStep => ({
  lines: cloneLines(state.lines),
  coupon: state.coupon ? cloneCoupon(state.coupon) : null,
});

export function couponsEqual(a: Coupon | null, b: Coupon | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.code !== b.code ||
    a.percent !== b.percent ||
    a.minGoods !== b.minGoods ||
    a.maxDiscount !== b.maxDiscount ||
    a.expiresAt !== b.expiresAt
  ) {
    return false;
  }
  if (a.skus === b.skus) return true;
  if (!a.skus || !b.skus || a.skus.length !== b.skus.length) return false;
  for (let i = 0; i < a.skus.length; i++) {
    if (a.skus[i] !== b.skus[i]) return false;
  }
  return true;
}

/** Compares lines in order, ignoring `lockedAt`. */
export function linesEqual(a: readonly Line[], b: readonly Line[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].sku !== b[i].sku || a[i].qty !== b[i].qty || a[i].price !== b[i].price) return false;
  }
  return true;
}

export function contentsEqual(
  linesA: readonly Line[],
  couponA: Coupon | null,
  linesB: readonly Line[],
  couponB: Coupon | null,
): boolean {
  return couponsEqual(couponA, couponB) && linesEqual(linesA, linesB);
}

export function paidPieces(lines: readonly Line[]): number {
  let total = 0;
  for (const line of lines) {
    if (line.price > 0) total += line.qty;
  }
  return total;
}

export function emptyState(id = ''): CartState {
  return {
    id,
    customer: null,
    lines: [],
    coupon: null,
    discount: 0,
    total: 0,
    undo: [],
    pendingStep: null,
  };
}

function refreshTotals(state: CartState): void {
  const { discount, total } = computeTotals(state.lines, state.coupon);
  state.discount = discount;
  state.total = total;
}

function dropInvalidCoupon(state: CartState, at: number): void {
  const { coupon } = state;
  if (!coupon) return;
  const expired = coupon.expiresAt !== undefined && at >= coupon.expiresAt;
  const belowMin = coupon.minGoods !== undefined && eligibleGoods(state.lines, coupon) < coupon.minGoods;
  if (expired || belowMin) {
    state.coupon = null;
  }
}

/** Drops the pending undo step when an outer call plus its plugin changes ended right back where it started. */
export function finalizePendingStep(state: CartState): void {
  const pending = state.pendingStep;
  state.pendingStep = null;
  if (
    pending &&
    state.undo.length > 0 &&
    state.undo[state.undo.length - 1] === pending &&
    contentsEqual(state.lines, state.coupon, pending.lines, pending.coupon)
  ) {
    state.undo.pop();
  }
}

function beginStep(state: CartState, nested?: true): void {
  if (nested) return;
  finalizePendingStep(state);
  const before = cloneStep(state);
  state.undo.push(before);
  state.pendingStep = before;
}

function couponAt(coupon: Coupon | null, at: number): Coupon | null {
  if (coupon && coupon.expiresAt !== undefined && at >= coupon.expiresAt) return null;
  return coupon;
}

/** Finds the latest undo step that differs from the current cart after dropping any expired coupon. */
export function findUndoIndex(state: CartState, at: number): number {
  for (let i = state.undo.length - 1; i >= 0; i--) {
    const candidate = state.undo[i];
    const effectiveCoupon = couponAt(candidate.coupon, at);
    if (!contentsEqual(state.lines, state.coupon, candidate.lines, effectiveCoupon)) {
      return i;
    }
  }
  return -1;
}

function applyAddition(
  lines: LockedLine[],
  sku: string,
  qty: number,
  price: number,
  at: number,
  refreshed?: true,
): void {
  const existing = lines.find((line) => line.sku === sku);
  if (!existing) {
    lines.push({ sku, qty, price, lockedAt: at });
    return;
  }
  existing.qty += qty;
  if (refreshed) {
    existing.price = price;
    existing.lockedAt = at;
  }
}

export function applyEvent(state: CartState, event: CartEvent): void {
  switch (event.type) {
    case 'opened':
      state.id = event.id;
      state.customer = null;
      state.lines = [];
      state.coupon = null;
      state.discount = 0;
      state.total = 0;
      state.undo = [];
      state.pendingStep = null;
      return;

    case 'loaded':
      state.id = event.id;
      state.customer = event.customer;
      state.lines = cloneLines(event.lines);
      state.coupon = event.coupon ? normalizeCoupon(event.coupon) : null;
      state.undo = (event.undo ?? []).map((step) => ({
        lines: cloneLines(step.lines),
        coupon: step.coupon ? normalizeCoupon(step.coupon) : null,
      }));
      state.pendingStep = null;
      refreshTotals(state);
      return;

    case 'added':
      beginStep(state, event.nested);
      applyAddition(state.lines, event.sku, event.qty, event.price, event.at, event.refreshed);
      dropInvalidCoupon(state, event.at);
      refreshTotals(state);
      return;

    case 'quantitySet': {
      const line = state.lines.find((item) => item.sku === event.sku);
      if (!line || line.qty === event.qty) return;
      beginStep(state, event.nested);
      if (event.qty === 0) {
        state.lines = state.lines.filter((item) => item.sku !== event.sku);
      } else {
        line.qty = event.qty;
      }
      dropInvalidCoupon(state, event.at);
      refreshTotals(state);
      return;
    }

    case 'removed': {
      if (!state.lines.some((item) => item.sku === event.sku)) return;
      beginStep(state, event.nested);
      state.lines = state.lines.filter((item) => item.sku !== event.sku);
      dropInvalidCoupon(state, event.at);
      refreshTotals(state);
      return;
    }

    case 'reordered':
      if (event.items.length === 0) return;
      beginStep(state, event.nested);
      for (const item of event.items) {
        applyAddition(state.lines, item.sku, item.qty, item.price, event.at, item.refreshed);
      }
      dropInvalidCoupon(state, event.at);
      refreshTotals(state);
      return;

    case 'couponApplied':
      beginStep(state, event.nested);
      state.coupon = normalizeCoupon(event.coupon);
      refreshTotals(state);
      return;

    case 'signedIn':
      state.customer = event.customer;
      return;

    case 'undone': {
      if (!event.nested) finalizePendingStep(state);
      const index = findUndoIndex(state, event.at);
      if (index === -1) return;
      const candidate = state.undo[index];
      const effectiveCoupon = couponAt(candidate.coupon, event.at);
      state.undo.length = index;
      state.lines = cloneLines(candidate.lines);
      state.coupon = effectiveCoupon ? cloneCoupon(effectiveCoupon) : null;
      refreshTotals(state);
      return;
    }
  }
}

export function replayEvents(events: readonly CartEvent[]): CartState {
  const state = emptyState();
  for (const event of events) {
    applyEvent(state, event);
  }
  finalizePendingStep(state);
  return state;
}

const toPublicLines = (lines: readonly LockedLine[]): Line[] =>
  lines.map(({ sku, qty, price }) => ({ sku, qty, price }));

const toPublicCoupon = (coupon: Coupon | null): Coupon | null =>
  coupon ? { code: coupon.code, percent: coupon.percent } : null;

export function toPublicCart(state: CartState): Cart {
  return {
    id: state.id,
    customer: state.customer,
    lines: toPublicLines(state.lines),
    coupon: toPublicCoupon(state.coupon),
    discount: state.discount,
    total: state.total,
  };
}

/** Works out a plain cart object from its recorded events alone. */
export function rebuildCart(events: readonly CartEvent[]): Cart {
  return toPublicCart(replayEvents(events));
}

/** Live read-only view over a cart's current state; nested objects are copied on each read. */
export function createCartView(getState: () => CartState): Cart {
  const view = {};
  Object.defineProperties(view, {
    id: { enumerable: true, get: () => getState().id },
    customer: { enumerable: true, get: () => getState().customer },
    lines: { enumerable: true, get: () => toPublicLines(getState().lines) },
    coupon: { enumerable: true, get: () => toPublicCoupon(getState().coupon) },
    discount: { enumerable: true, get: () => getState().discount },
    total: { enumerable: true, get: () => getState().total },
  });
  return Object.freeze(view) as Cart;
}
