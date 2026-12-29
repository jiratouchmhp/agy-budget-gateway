import type { Cart } from './types.ts';

/** Nobody can change what is frozen. */
const frozen = <T extends object>(items: T[]): T[] => Object.freeze(items.map((item) => Object.freeze({ ...item }))) as T[];

/**
 * The one object that everybody outside gets. It shows the cart as it is whenever somebody looks, and
 * its lists are frozen. The getters are its own fields, so it can be copied and printed like any object.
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
      return frozen(now().lines);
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
