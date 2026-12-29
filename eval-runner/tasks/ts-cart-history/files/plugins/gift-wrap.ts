import type { Cart, Plugin } from '../src/types.ts';

/** Offers to wrap the most expensive item. The page asks for the offer whenever it is drawn. */
export function giftWrap(): Plugin & { offer(id: string): string | null } {
  const carts = new Map<string, Cart>();
  return {
    name: 'gift-wrap',
    attach(cart) {
      carts.set(cart.id, cart);
    },
    offer(id) {
      const lines = carts.get(id)?.lines ?? [];
      lines.sort((a, b) => b.price - a.price);
      return lines.length ? lines[0].sku : null;
    },
  };
}
