import type { Currency } from './types.ts';

export const APPROX_RATES_TO_EUR: Record<Currency, number> = {
  EUR: 1,
  USD: 0.92,
  GBP: 1.17,
};

export function toEurMinor(amountMinor: number, currency: Currency): number {
  return Math.round(amountMinor * APPROX_RATES_TO_EUR[currency]);
}
