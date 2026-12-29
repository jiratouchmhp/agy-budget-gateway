import type { Cart, Contents, Coupon, Line } from './types.ts';

export function goodsOf(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => sum + line.qty * line.price, 0);
}

export function eligibleGoodsOf(lines: readonly Line[], coupon: Coupon | null): number {
  if (!coupon || coupon.skus === undefined) return goodsOf(lines);
  const allowed = new Set(coupon.skus);
  return lines.reduce((sum, line) => (allowed.has(line.sku) ? sum + line.qty * line.price : sum), 0);
}

export function totalsOf({ lines, coupon }: Contents): Pick<Cart, 'discount' | 'total'> {
  const goods = goodsOf(lines);
  let discount = coupon ? Math.round((eligibleGoodsOf(lines, coupon) * coupon.percent) / 100) : 0;
  if (coupon?.maxDiscount !== undefined) discount = Math.min(discount, coupon.maxDiscount);
  return { discount, total: goods - discount };
}
