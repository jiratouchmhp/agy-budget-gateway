import fs from 'node:fs';
import path from 'node:path';
import type { Currency, CurrencyMeta } from './types.ts';

const CONFIG_FILE = path.join(import.meta.dirname, '..', 'config', 'currencies.json');

export function loadCurrencies(): Record<Currency, CurrencyMeta> {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as Record<Currency, CurrencyMeta>;
}

export function formatMinor(amountMinor: number, currency: Currency): string {
  const meta = loadCurrencies()[currency];
  if (!meta) throw new Error(`Unsupported currency: ${currency}`);
  const sign = amountMinor < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(amountMinor));
  const factor = 10 ** meta.minorUnits;
  const whole = Math.floor(abs / factor);
  const frac = String(abs % factor).padStart(meta.minorUnits, '0');
  return meta.minorUnits === 0 ? `${sign}${whole}` : `${sign}${whole}.${frac}`;
}
