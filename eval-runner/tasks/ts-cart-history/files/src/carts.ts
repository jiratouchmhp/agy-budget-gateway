import { isDeepStrictEqual } from 'node:util';
import { fromText, toText, type Saved } from './storage.ts';
import { updateTotals } from './totals.ts';
import type { Cart, Carts, Contents, Item, Options, Plugin } from './types.ts';

const MAX_PIECES = 20;
const MAX_STEPS = 10;

interface Entry extends Saved {
  /** True while the plugins hear about a call. */
  telling: boolean;
}

const copyContents = ({ lines, coupon }: Cart): Contents => structuredClone({ lines, coupon });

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

  function start(saved: Saved): Cart {
    entries.set(saved.cart.id, { ...saved, telling: false });
    for (const plugin of plugins) plugin.attach?.(saved.cart, carts);
    return saved.cart;
  }

  function tell(entry: Entry): void {
    const outer = entry.telling;
    entry.telling = true;
    try {
      for (const plugin of plugins) plugin.changed?.(entry.cart);
    } finally {
      entry.telling = outer;
    }
  }

  /** Does the work of one call, all of it or nothing. */
  function change(id: string, requestId: string | undefined, work: (cart: Cart) => void): Cart {
    const entry = entryOf(id);
    const { cart, undo, requests } = entry;
    if (requestId !== undefined && requests.includes(requestId)) return cart;

    const before = copyContents(cart);
    try {
      work(cart);
    } catch (error) {
      Object.assign(cart, before);
      throw error;
    }
    if (requestId !== undefined) requests.push(requestId);
    if (isDeepStrictEqual(copyContents(cart), before)) return cart;

    updateTotals(cart);
    if (!entry.telling) {
      undo.push(before);
      if (undo.length > MAX_STEPS) undo.shift();
    }
    tell(entry);
    return cart;
  }

  function addPieces(cart: Cart, { sku, qty }: Item): void {
    if (!Number.isInteger(qty) || qty < 1) throw new Error(`Bad quantity for ${sku}: ${qty}`);
    const line = cart.lines.find((l) => l.sku === sku);
    const pieces = (line?.qty ?? 0) + qty;
    if (pieces > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);
    if (line) line.qty = pieces;
    else cart.lines.push({ sku, qty, price: priceOf(sku) });
  }

  const carts: Carts = {
    open(id) {
      const empty: Cart = { id, customer: null, lines: [], coupon: null, discount: 0, total: 0 };
      return entries.get(id)?.cart ?? start({ cart: empty, undo: [], requests: [] });
    },

    add(id, sku, qty, requestId) {
      return change(id, requestId, (cart) => addPieces(cart, { sku, qty }));
    },

    setQuantity(id, sku, qty, requestId) {
      return change(id, requestId, (cart) => {
        if (!Number.isInteger(qty) || qty < 0) throw new Error(`Bad quantity for ${sku}: ${qty}`);
        if (qty > MAX_PIECES) throw new Error(`More than ${MAX_PIECES} pieces of ${sku}`);
        const line = cart.lines.find((l) => l.sku === sku);
        if (line) line.qty = qty;
        cart.lines = cart.lines.filter((l) => l.qty > 0);
      });
    },

    remove(id, sku, requestId) {
      return carts.setQuantity(id, sku, 0, requestId);
    },

    reorder(id, items, requestId) {
      return change(id, requestId, (cart) => {
        for (const item of items) addPieces(cart, item);
      });
    },

    applyCoupon(id, code, requestId) {
      return change(id, requestId, (cart) => {
        const coupon = coupons.get(code);
        if (!coupon) throw new Error(`Unknown coupon: ${code}`);
        cart.coupon = { ...coupon };
      });
    },

    signIn(id, customer) {
      const { cart } = entryOf(id);
      cart.customer = customer;
      return cart;
    },

    undo(id, requestId) {
      const entry = entryOf(id);
      const { cart, undo, requests } = entry;
      if (requestId !== undefined) {
        if (requests.includes(requestId)) return cart;
        requests.push(requestId);
      }
      const before = undo.pop();
      if (!before) return cart;
      Object.assign(cart, before);
      updateTotals(cart);
      tell(entry);
      return cart;
    },

    save(id) {
      return toText(entryOf(id), clock());
    },

    load(text) {
      return start(fromText(text, priceOf));
    },

    use(plugin) {
      plugins.push(plugin);
    },
  };
  return carts;
}
