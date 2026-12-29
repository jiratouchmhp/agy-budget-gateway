import type { Cart } from './types.ts';

/** The one object that everybody outside gets. It shows the cart as it is, and its lists are copies. */
class CartView implements Cart {
  #now: () => Cart;

  constructor(now: () => Cart) {
    this.#now = now;
  }

  get id() {
    return this.#now().id;
  }

  get customer() {
    return this.#now().customer;
  }

  get lines() {
    return structuredClone(this.#now().lines);
  }

  get coupon() {
    return structuredClone(this.#now().coupon);
  }

  get discount() {
    return this.#now().discount;
  }

  get total() {
    return this.#now().total;
  }

  toJSON() {
    return { ...this.#now() };
  }
}

export const viewOf = (now: () => Cart): Cart => new CartView(now);
