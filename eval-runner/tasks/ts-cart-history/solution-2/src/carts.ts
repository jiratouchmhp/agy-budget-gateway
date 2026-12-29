import {
  PRICE_LOCK_MS,
  applyEvent,
  cloneLines,
  cloneStep,
  contentsEqual,
  couponsEqual,
  createCartView,
  emptyState,
  finalizePendingStep,
  findUndoIndex,
  normalizeCoupon,
  paidPieces,
  type CartState,
} from './events.ts';
import { fromText, toText, type Saved } from './storage.ts';
import { eligibleGoods } from './totals.ts';
import type { Cart, CartEvent, Carts, LoadedStep, Options, Plugin, ReorderEventItem } from './types.ts';

const MAX_PIECES = 20;
const MAX_PAID_PIECES = 35;
const MAX_PASSES = 10;

interface Entry {
  events: CartEvent[];
  state: CartState;
  requests: Set<string>;
  view: Cart;
  attached: Set<Plugin>;
  /** True while plugins are being notified about a call. */
  telling: boolean;
}

function checkPaidLimit(before: number, after: number): void {
  if (after > MAX_PAID_PIECES && (before <= MAX_PAID_PIECES || after > before)) {
    throw new Error(`More than ${MAX_PAID_PIECES} paid pieces`);
  }
}

export function createCarts({ prices, coupons, clock = Date.now }: Options): Carts {
  const entries = new Map<string, Entry>();
  const plugins: Plugin[] = [];

  function entryOf(id: string): Entry {
    const entry = entries.get(id);
    if (!entry) throw new Error(`Unknown cart: ${id}`);
    return entry;
  }

  function priceOf(sku: string): number {
    const price = prices.get(sku);
    if (price === undefined) throw new Error(`Unknown item: ${sku}`);
    return price;
  }

  function record(entry: Entry, event: CartEvent): void {
    entry.events.push(event);
    applyEvent(entry.state, event);
  }

  function mount(saved: Saved): Cart {
    let entry = entries.get(saved.id);
    if (entry) {
      entry.events = saved.events;
      entry.state = saved.state;
      entry.requests = saved.requests;
    } else {
      const created: Entry = {
        events: saved.events,
        state: saved.state,
        requests: saved.requests,
        view: null as unknown as Cart,
        attached: new Set(),
        telling: false,
      };
      created.view = createCartView(() => created.state);
      entries.set(saved.id, created);
      entry = created;
    }
    for (const plugin of [...plugins]) {
      if (entry.attached.has(plugin)) continue;
      entry.attached.add(plugin);
      plugin.attach?.(entry.view, carts);
    }
    return entry.view;
  }

  function tell(entry: Entry): void {
    if (entry.telling) return;
    entry.telling = true;
    const list = [...plugins];
    const lastSeen: (LoadedStep | undefined)[] = new Array(list.length);
    try {
      for (let pass = 1; pass <= MAX_PASSES; pass++) {
        let passChanged = false;
        for (let i = 0; i < list.length; i++) {
          const plugin = list[i];
          if (!plugin.changed) continue;
          const before = cloneStep(entry.state);
          const previous = lastSeen[i];
          if (previous && contentsEqual(before.lines, before.coupon, previous.lines, previous.coupon)) {
            continue;
          }
          plugin.changed(entry.view);
          const after = cloneStep(entry.state);
          lastSeen[i] = after;
          if (!contentsEqual(before.lines, before.coupon, after.lines, after.coupon)) {
            passChanged = true;
          }
        }
        if (!passChanged) return;
      }
      throw new Error(`Plugins kept changing cart ${entry.state.id} after ${MAX_PASSES} passes`);
    } finally {
      entry.telling = false;
      finalizePendingStep(entry.state);
    }
  }

  function updateQuantity(id: string, sku: string, qty: number, requestId: string | undefined): Cart {
    const entry = entryOf(id);
    if (requestId !== undefined && entry.requests.has(requestId)) return entry.view;
    if (!Number.isInteger(qty) || qty < 0) throw new Error(`Bad quantity for ${sku}: ${qty}`);
    if (qty > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);

    const { state } = entry;
    const line = state.lines.find((item) => item.sku === sku);
    if (!line || line.qty === qty) {
      if (requestId !== undefined) entry.requests.add(requestId);
      return entry.view;
    }

    if (line.price > 0) {
      const beforePaid = paidPieces(state.lines);
      checkPaidLimit(beforePaid, beforePaid - line.qty + qty);
    }

    const at = clock();
    if (requestId !== undefined) entry.requests.add(requestId);
    const event: CartEvent =
      qty === 0
        ? { type: 'removed', at, sku, ...(entry.telling ? { nested: true as const } : {}) }
        : { type: 'quantitySet', at, sku, qty, ...(entry.telling ? { nested: true as const } : {}) };
    record(entry, event);
    tell(entry);
    return entry.view;
  }

  const carts: Carts = {
    open(id) {
      const existing = entries.get(id);
      if (existing) return existing.view;
      const event: CartEvent = { type: 'opened', at: clock(), id };
      const state = emptyState(id);
      applyEvent(state, event);
      return mount({ id, events: [event], state, requests: new Set() });
    },

    add(id, sku, qty, requestId) {
      const entry = entryOf(id);
      if (requestId !== undefined && entry.requests.has(requestId)) return entry.view;
      if (!Number.isInteger(qty) || qty < 1) throw new Error(`Bad quantity for ${sku}: ${qty}`);

      const { state } = entry;
      const line = state.lines.find((item) => item.sku === sku);
      const nextQty = (line?.qty ?? 0) + qty;
      if (nextQty > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);

      const at = clock();
      const refreshed = line !== undefined && at >= line.lockedAt + PRICE_LOCK_MS;
      const price = !line || refreshed ? priceOf(sku) : line.price;

      const beforePaid = paidPieces(state.lines);
      const afterPaid =
        beforePaid - (line && line.price > 0 ? line.qty : 0) + (price > 0 ? nextQty : 0);
      checkPaidLimit(beforePaid, afterPaid);

      if (requestId !== undefined) entry.requests.add(requestId);
      const event: CartEvent = {
        type: 'added',
        at,
        sku,
        qty,
        price,
        ...(refreshed ? { refreshed: true as const } : {}),
        ...(entry.telling ? { nested: true as const } : {}),
      };
      record(entry, event);
      tell(entry);
      return entry.view;
    },

    setQuantity(id, sku, qty, requestId) {
      return updateQuantity(id, sku, qty, requestId);
    },

    remove(id, sku, requestId) {
      return updateQuantity(id, sku, 0, requestId);
    },

    reorder(id, items, requestId) {
      const entry = entryOf(id);
      if (requestId !== undefined && entry.requests.has(requestId)) return entry.view;

      const snapshot = items.map(({ sku, qty }) => ({ sku, qty }));
      if (snapshot.length === 0) {
        if (requestId !== undefined) entry.requests.add(requestId);
        return entry.view;
      }

      const { state } = entry;
      const at = clock();
      const nextLines = cloneLines(state.lines);
      const eventItems: ReorderEventItem[] = [];

      for (const { sku, qty } of snapshot) {
        if (!Number.isInteger(qty) || qty < 1) throw new Error(`Bad quantity for ${sku}: ${qty}`);
        const line = nextLines.find((item) => item.sku === sku);
        const nextQty = (line?.qty ?? 0) + qty;
        if (nextQty > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);

        const refreshed = line !== undefined && at >= line.lockedAt + PRICE_LOCK_MS;
        const price = !line || refreshed ? priceOf(sku) : line.price;
        if (line) {
          line.qty = nextQty;
          if (refreshed) {
            line.price = price;
            line.lockedAt = at;
          }
        } else {
          nextLines.push({ sku, qty, price, lockedAt: at });
        }
        eventItems.push(refreshed ? { sku, qty, price, refreshed: true } : { sku, qty, price });
      }

      checkPaidLimit(paidPieces(state.lines), paidPieces(nextLines));

      if (requestId !== undefined) entry.requests.add(requestId);
      const event: CartEvent = {
        type: 'reordered',
        at,
        items: eventItems,
        ...(entry.telling ? { nested: true as const } : {}),
      };
      record(entry, event);
      tell(entry);
      return entry.view;
    },

    applyCoupon(id, code, requestId) {
      const entry = entryOf(id);
      if (requestId !== undefined && entry.requests.has(requestId)) return entry.view;

      const raw = coupons.get(code);
      if (!raw) throw new Error(`Unknown coupon: ${code}`);
      const coupon = normalizeCoupon(raw);

      const at = clock();
      if (coupon.expiresAt !== undefined && at >= coupon.expiresAt) {
        throw new Error(`Coupon has expired: ${code}`);
      }
      if (coupon.minGoods !== undefined && eligibleGoods(entry.state.lines, coupon) < coupon.minGoods) {
        throw new Error(`Coupon ${code} requires at least ${coupon.minGoods} in matching goods`);
      }

      if (requestId !== undefined) entry.requests.add(requestId);
      if (couponsEqual(entry.state.coupon, coupon)) return entry.view;

      const event: CartEvent = {
        type: 'couponApplied',
        at,
        coupon,
        ...(entry.telling ? { nested: true as const } : {}),
      };
      record(entry, event);
      tell(entry);
      return entry.view;
    },

    signIn(id, customer) {
      const entry = entryOf(id);
      if (entry.state.customer !== customer) {
        record(entry, { type: 'signedIn', at: clock(), customer });
      }
      return entry.view;
    },

    undo(id, requestId) {
      const entry = entryOf(id);
      if (requestId !== undefined && entry.requests.has(requestId)) return entry.view;
      if (requestId !== undefined) entry.requests.add(requestId);

      if (!entry.telling) finalizePendingStep(entry.state);
      if (entry.state.undo.length === 0) return entry.view;

      const at = clock();
      if (findUndoIndex(entry.state, at) === -1) return entry.view;

      const event: CartEvent = { type: 'undone', at, ...(entry.telling ? { nested: true as const } : {}) };
      record(entry, event);
      tell(entry);
      return entry.view;
    },

    events(id) {
      return structuredClone(entryOf(id).events);
    },

    save(id) {
      const entry = entryOf(id);
      return toText(
        { id, events: entry.events, state: entry.state, requests: entry.requests },
        clock(),
      );
    },

    load(text) {
      return mount(fromText(text, priceOf, clock));
    },

    use(plugin) {
      plugins.push(plugin);
    },
  };

  return carts;
}
