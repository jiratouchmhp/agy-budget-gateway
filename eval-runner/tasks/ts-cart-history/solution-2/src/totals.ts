import type { Cart, Coupon, Line } from './types.ts';

/** Sum of matching lines in cents before discount. */
export function eligibleGoods(lines: readonly Line[], coupon: Coupon): number {
  if (coupon.skus === undefined) {
    return lines.reduce((sum, line) => sum + line.qty * line.price, 0);
  }
  const allowed = new Set(coupon.skus);
  return lines.reduce((sum, line) => (allowed.has(line.sku) ? sum + line.qty * line.price : sum), 0);
}

/** Works out the discount and the total in cents for the given lines and coupon. */
export function computeTotals(lines: readonly Line[], coupon: Coupon | null): { discount: number; total: number } {
  const goods = lines.reduce((sum, line) => sum + line.qty * line.price, 0);
  let discount = 0;
  if (coupon) {
    const eligible = eligibleGoods(lines, coupon);
    discount = Math.round((eligible * coupon.percent) / 100);
    if (coupon.maxDiscount !== undefined) {
      discount = Math.min(discount, coupon.maxDiscount);
    }
    if (discount === 0) discount = 0;
  }
  const total = goods - discount;
  return { discount, total: total === 0 ? 0 : total };
}

/** Works out the discount and the total again after a change. */
export function updateTotals(cart: Cart): void {
  const { discount, total } = computeTotals(cart.lines, cart.coupon);
  cart.discount = discount;
  cart.total = total;
}
