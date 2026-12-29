import type { Cart } from './types.ts';

/**
 * The one object that everybody outside gets. It shows the cart as it is whenever somebody looks, and
 * its lists are copies. The getters are its own fields, so it can be copied and printed like any object.
 */
export function viewOf(now: () => Cart): Cart {
  return {
    get id() {
      return now().id;
    },
    get customer() {
      return now().customer;
    },
    get lines() {
      return structuredClone(now().lines);
    },
    get coupon() {
      return structuredClone(now().coupon);
    },
    get discount() {
      return now().discount;
    },
    get total() {
      return now().total;
    },
  };
}
