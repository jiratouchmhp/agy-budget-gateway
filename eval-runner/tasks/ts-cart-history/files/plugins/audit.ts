import type { Plugin } from '../src/types.ts';

/** Writes the cart to the log of the payment team, which compares it with what the customer paid. */
export function audit(log: string[]): Plugin {
  return {
    name: 'audit',
    changed(cart) {
      log.push(JSON.stringify(cart));
    },
  };
}
