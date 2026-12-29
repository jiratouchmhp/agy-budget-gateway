import type { Carts, Plugin } from '../src/types.ts';

const SAMPLE = 'sample';
const FREE_FROM = 5000;

/** Puts a free sample in every cart of 50.00 or more, and takes it out when the cart gets smaller. */
export function freeSample(): Plugin {
  let carts: Carts;
  return {
    name: 'free-sample',
    attach(_cart, given) {
      carts = given;
    },
    changed(cart) {
      const hasSample = cart.lines.some((line) => line.sku === SAMPLE);
      if (cart.total >= FREE_FROM && !hasSample) carts.add(cart.id, SAMPLE, 1);
      if (cart.total < FREE_FROM && hasSample) carts.remove(cart.id, SAMPLE);
    },
  };
}
