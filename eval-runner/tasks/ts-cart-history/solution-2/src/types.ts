export interface Line {
  sku: string;
  qty: number;
  /** Cents for one piece. */
  price: number;
}

export interface Coupon {
  code: string;
  percent: number;
  /** Minimum matching goods in cents before discount. Kept on the coupon list, not on `cart.coupon`. */
  minGoods?: number;
  /** Restricts the coupon to these SKUs when present (empty matches none). Not on `cart.coupon`. */
  skus?: string[];
  /** Maximum discount in cents (0 caps at 0). Not on `cart.coupon`. */
  maxDiscount?: number;
  /** Expiry timestamp in milliseconds since 1970 (expired when `now >= expiresAt`). Not on `cart.coupon`. */
  expiresAt?: number;
}

export interface Cart {
  id: string;
  customer: string | null;
  lines: Line[];
  coupon: Coupon | null;
  discount: number;
  total: number;
}

/** The part of a cart that undo brings back. */
export type Contents = Pick<Cart, 'lines' | 'coupon'>;

export interface Item {
  sku: string;
  qty: number;
}

export interface LockedLine extends Line {
  /** Timestamp when this line's current 24-hour price lock started. */
  lockedAt: number;
}

export interface LoadedStep {
  lines: LockedLine[];
  coupon: Coupon | null;
}

export interface ReorderEventItem extends Item {
  /** Cents for one piece after any refresh in this call. */
  price: number;
  /** Set when an existing line's expired price lock was refreshed at this event's `at`. */
  refreshed?: true;
}

export type CartEvent =
  | { type: 'opened'; at: number; id: string }
  | {
      type: 'loaded';
      at: number;
      id: string;
      customer: string | null;
      lines: LockedLine[];
      coupon: Coupon | null;
      undo?: LoadedStep[];
    }
  | { type: 'added'; at: number; sku: string; qty: number; price: number; refreshed?: true; nested?: true }
  | { type: 'quantitySet'; at: number; sku: string; qty: number; nested?: true }
  | { type: 'removed'; at: number; sku: string; nested?: true }
  | { type: 'reordered'; at: number; items: ReorderEventItem[]; nested?: true }
  | { type: 'couponApplied'; at: number; coupon: Coupon; nested?: true }
  | { type: 'signedIn'; at: number; customer: string }
  | { type: 'undone'; at: number; nested?: true };

export interface Plugin {
  name: string;
  /** Called once for each cart, when it is opened or loaded. */
  attach?(cart: Cart, carts: Carts): void;
  /** Called after each call that changed the lines or the coupon. */
  changed?(cart: Cart): void;
}

export interface Options {
  /** Cents by SKU. The shop changes this list while we are running. */
  prices: Map<string, number>;
  /** Coupons by code. The shop changes this list too. */
  coupons: Map<string, Coupon>;
  /** Milliseconds since 1970. */
  clock?: () => number;
}

export interface Carts {
  /** The open cart with this ID, or a new one. */
  open(id: string): Cart;
  add(id: string, sku: string, qty: number, requestId?: string): Cart;
  /** 0 takes the item out. */
  setQuantity(id: string, sku: string, qty: number, requestId?: string): Cart;
  remove(id: string, sku: string, requestId?: string): Cart;
  /** Adds the items of an earlier order. */
  reorder(id: string, items: Item[], requestId?: string): Cart;
  applyCoupon(id: string, code: string, requestId?: string): Cart;
  signIn(id: string, customer: string): Cart;
  undo(id: string, requestId?: string): Cart;
  /** Recorded events for this cart, oldest first. */
  events(id: string): CartEvent[];
  save(id: string): string;
  load(text: string): Cart;
  /** Adds a plugin for all carts that are opened or loaded from now on. */
  use(plugin: Plugin): void;
}
