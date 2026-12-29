import {
  canUndoAt,
  LOCK_MS,
  normalizeCoupon,
  paidPiecesOf,
  replay,
  sameContents,
} from './events.ts';
import { fromText, toText } from './storage.ts';
import { eligibleGoodsOf } from './totals.ts';
import type { Cart, CartEvent, Carts, Change, Item, Options, Plugin, StoredContents, StoredLine } from './types.ts';
import { viewOf } from './view.ts';

const MAX_PIECES = 20;
const MAX_PAID_PIECES = 35;
const MAX_PASSES = 10;

interface Entry {
  events: CartEvent[];
  /** What the events add up to (public shape, without hidden rules or `lockedAt`). */
  now: Cart;
  /** Internal lines (with `lockedAt`) and coupon (with optional rules). */
  contents: StoredContents;
  /** Undo step snapshots from the latest replay. */
  steps: StoredContents[];
  /** What everybody outside gets. Kept across reloads of the same cart id. */
  view: Cart;
  /** Plugins already attached to this cart id. */
  attached: Set<Plugin>;
  /** True while the plugins hear about a call. */
  telling: boolean;
  /** Incremented whenever a recorded event changes `lines` or `coupon` (including coupon rules). */
  version: number;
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

  function start(events: CartEvent[]): Cart {
    const { cart: now, contents, steps } = replay(events);
    let entry = entries.get(now.id);
    if (entry) {
      entry.events = events;
      entry.now = now;
      entry.contents = contents;
      entry.steps = steps;
      entry.telling = false;
      entry.version += 1;
    } else {
      const created: Entry = {
        events,
        now,
        contents,
        steps,
        view: viewOf(() => created.now),
        attached: new Set(),
        telling: false,
        version: 0,
      };
      entries.set(now.id, created);
      entry = created;
    }
    for (const plugin of plugins) {
      if (!entry.attached.has(plugin)) {
        entry.attached.add(plugin);
        plugin.attach?.(entry.view, carts);
      }
    }
    return entry.view;
  }

  /** What every event carries. */
  const stamp = (at: number, requestId?: string) => (requestId === undefined ? { at } : { at, requestId });

  function record(entry: Entry, event: CartEvent, changed = false): void {
    entry.events.push(structuredClone(event));
    const next = replay(entry.events);
    entry.now = next.cart;
    entry.contents = next.contents;
    entry.steps = next.steps;
    if (changed) entry.version += 1;
  }

  /** The cart stays as it is, but a repeat of this call must do nothing later on. */
  function recordNoChange(entry: Entry, at: number, requestId: string | undefined): void {
    if (requestId !== undefined) record(entry, { type: 'requestUsed', ...stamp(at, requestId) });
  }

  const wasUsed = (entry: Entry, requestId: string | undefined) =>
    requestId !== undefined && entry.events.some((event) => event.requestId === requestId);

  function checkPaidLimit(before: readonly StoredLine[], after: readonly StoredLine[]): void {
    const beforePaid = paidPiecesOf(before);
    const afterPaid = paidPiecesOf(after);
    if (afterPaid > MAX_PAID_PIECES && (beforePaid <= MAX_PAID_PIECES || afterPaid > beforePaid)) {
      throw new Error(`More than ${MAX_PAID_PIECES} paid pieces`);
    }
  }

  function tell(entry: Entry): void {
    if (entry.telling) return;
    entry.telling = true;
    const lastSeen = new Map<Plugin, StoredContents>();
    try {
      for (let pass = 0; pass < MAX_PASSES; pass += 1) {
        const passStart = entry.version;
        for (const plugin of plugins) {
          if (!plugin.changed) continue;
          const seen = lastSeen.get(plugin);
          if (seen && sameContents(seen, entry.contents)) continue;
          plugin.changed(entry.view);
          lastSeen.set(plugin, structuredClone(entry.contents));
        }
        if (entry.version === passStart) return;
      }
      throw new Error('Plugins kept changing the cart');
    } finally {
      entry.telling = false;
    }
  }

  /** `decide` says what the call changes, or throws when the call is refused. */
  function call(
    id: string,
    requestId: string | undefined,
    decide: (contents: StoredContents, at: number) => Change,
  ): Cart {
    const entry = entryOf(id);
    if (wasUsed(entry, requestId)) return entry.view;

    const at = clock();
    const event: CartEvent = { ...decide(entry.contents, at), step: !entry.telling, ...stamp(at, requestId) };
    if (sameContents(replay([...entry.events, event]).contents, entry.contents)) {
      recordNoChange(entry, at, requestId);
    } else {
      record(entry, event, true);
      tell(entry);
    }
    return entry.view;
  }

  function addItems(contents: StoredContents, items: Item[], at: number): Change {
    const sim: StoredLine[] = structuredClone(contents.lines);
    const lines = items.map(({ sku, qty }) => {
      if (!Number.isInteger(qty) || qty < 1) throw new Error(`Bad quantity for ${sku}: ${qty}`);
      const line = sim.find((l) => l.sku === sku);
      const sum = (line?.qty ?? 0) + qty;
      if (sum > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);
      let price: number;
      if (line) {
        if (at >= line.lockedAt + LOCK_MS) {
          price = priceOf(sku);
          line.price = price;
          line.lockedAt = at;
        } else {
          price = line.price;
        }
        line.qty = sum;
      } else {
        price = priceOf(sku);
        sim.push({ sku, qty, price, lockedAt: at });
      }
      return { sku, qty, price };
    });
    checkPaidLimit(contents.lines, sim);
    return { type: 'added', lines };
  }

  const carts: Carts = {
    open(id) {
      return entries.get(id)?.view ?? start([{ type: 'opened', id, ...stamp(clock()) }]);
    },

    add(id, sku, qty, requestId) {
      return call(id, requestId, (contents, at) => addItems(contents, [{ sku, qty }], at));
    },

    setQuantity(id, sku, qty, requestId) {
      return call(id, requestId, (contents) => {
        if (!Number.isInteger(qty) || qty < 0) throw new Error(`Bad quantity for ${sku}: ${qty}`);
        if (qty > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);
        const sim = contents.lines
          .map((line) => (line.sku === sku ? { ...line, qty } : line))
          .filter((line) => line.qty > 0);
        checkPaidLimit(contents.lines, sim);
        return { type: 'quantitySet', sku, qty };
      });
    },

    remove(id, sku, requestId) {
      return carts.setQuantity(id, sku, 0, requestId);
    },

    reorder(id, items, requestId) {
      return call(id, requestId, (contents, at) => addItems(contents, items, at));
    },

    applyCoupon(id, code, requestId) {
      return call(id, requestId, (contents, at) => {
        const coupon = coupons.get(code);
        if (!coupon) throw new Error(`Unknown coupon: ${code}`);
        const normalized = normalizeCoupon(coupon);
        if (normalized.expiresAt !== undefined && at >= normalized.expiresAt) {
          throw new Error(`Coupon ${code} has expired`);
        }
        if (normalized.minGoods && eligibleGoodsOf(contents.lines, normalized) < normalized.minGoods) {
          throw new Error(`Coupon ${code} needs at least ${normalized.minGoods}`);
        }
        return { type: 'couponEntered', coupon: normalized };
      });
    },

    signIn(id, customer) {
      const entry = entryOf(id);
      record(entry, { type: 'signedIn', customer, ...stamp(clock()) });
      return entry.view;
    },

    undo(id, requestId) {
      const entry = entryOf(id);
      if (wasUsed(entry, requestId)) return entry.view;
      const at = clock();
      if (canUndoAt(entry.steps, at)) {
        entry.events.length = entry.events.findLastIndex((event) => 'step' in event && event.step);
        const next = replay(entry.events);
        entry.now = next.cart;
        entry.contents = next.contents;
        entry.steps = next.steps;
        entry.version += 1;
        recordNoChange(entry, at, requestId);
        tell(entry);
      } else recordNoChange(entry, at, requestId);
      return entry.view;
    },

    events(id) {
      return structuredClone(entryOf(id).events);
    },

    save(id) {
      return toText(entryOf(id).events, clock());
    },

    load(text) {
      return start(fromText(text, clock(), priceOf));
    },

    use(plugin) {
      plugins.push(plugin);
    },
  };
  return carts;
}
