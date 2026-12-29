import type { Cart } from './types.ts';

/** Works out the discount and the total again after a change. */
export function updateTotals(cart: Cart): void {
  const goods = cart.lines.reduce((sum, line) => sum + line.qty * line.price, 0);
  cart.discount = cart.coupon ? Math.round((goods * cart.coupon.percent) / 100) : 0;
  cart.total = goods - cart.discount;
}
