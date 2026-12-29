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

/** Internal line tracking when its price was locked. `lockedAt` is never exposed on `Cart.lines`. */
export interface StoredLine extends Line {
  lockedAt: number;
}

/** Internal lines and coupon state that undo brings back. */
export interface StoredContents {
  lines: StoredLine[];
  coupon: Coupon | null;
}

/** What a call changed in the lines or the coupon. */
export type Change =
  | { type: 'added'; lines: Line[] }
  | { type: 'quantitySet'; sku: string; qty: number }
  | { type: 'couponEntered'; coupon: Coupon }
  /** Only for carts from before we had events. Their texts hold copies and not what happened. */
  | { type: 'copied'; lines: StoredLine[]; coupon: Coupon | null };

export type CartEvent = {
  /** Milliseconds since 1970. */
  at: number;
  /** The request id that this used up. */
  requestId?: string;
} & (
  | { type: 'opened'; id: string }
  | { type: 'signedIn'; customer: string }
  | { type: 'undone' }
  /** A call that changed nothing, or one from before we had events. */
  | { type: 'requestUsed' }
  /** `step` is false for what a plugin changed while it was told about another call. */
  | (Change & { step: boolean })
);

export interface Item {
  sku: string;
  qty: number;
}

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
  /** A copy of everything that happened to the cart, oldest first. */
  events(id: string): CartEvent[];
  save(id: string): string;
  load(text: string): Cart;
  /** Adds a plugin for all carts that are opened or loaded from now on. */
  use(plugin: Plugin): void;
}
