import type { DisplayCurrency } from './types.js';

export const DISPLAY_CURRENCIES: readonly DisplayCurrency[] = [
  'USD',
  'THB',
  'SGD',
  'IDR',
  'JPY',
  'AUD',
] as const;

export const DISPLAY_CURRENCY_SYMBOLS: Record<DisplayCurrency, string> = {
  USD: '$',
  THB: '฿',
  SGD: 'S$',
  IDR: 'Rp',
  JPY: '¥',
  AUD: 'A$',
};

const VALID_DISPLAY_CURRENCY_SET = new Set<string>(DISPLAY_CURRENCIES);
const ZERO_DECIMAL_CURRENCIES = new Set<DisplayCurrency>(['JPY', 'IDR']);

export function normalizeDisplayCurrency(raw: string | null | undefined): DisplayCurrency {
  const upper = (raw ?? 'USD').trim().toUpperCase();
  return VALID_DISPLAY_CURRENCY_SET.has(upper) ? (upper as DisplayCurrency) : 'USD';
}

export function resolveDisplayExchangeRate(
  currency: DisplayCurrency,
  rate: number | null | undefined,
): number {
  if (currency === 'USD') return 1;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : 1;
}

export interface FormatDisplayCurrencyOptions {
  currency?: DisplayCurrency | string | null;
  /** Units of display currency per 1 USD (e.g. 35 for THB). Ignored when currency is USD. */
  exchangeRateToUsd?: number | null;
  /** Alias for `exchangeRateToUsd`. */
  rate?: number | null;
  /** Explicit decimal places. Zero-decimal currencies (JPY, IDR) still round to whole units unless `exactDecimals` is true. */
  decimals?: number;
  /** When true, honors `decimals` verbatim even for JPY, IDR, or large THB values. */
  exactDecimals?: boolean;
  /**
   * Summary mode for headlines, cards, and prose: omits cents from 100 up and for exact whole
   * amounts below 100 (e.g. "$350", "$1,200", "$50", "$42.50").
   */
  summary?: boolean;
  /** Compact large numbers (e.g. "$12.5k", "$1.20M"). */
  compact?: boolean;
}

/**
 * Single shared display currency formatter across API and shared FinOps engines.
 * Supports USD, THB, SGD, IDR, JPY, and AUD while keeping accounting canonical in USD.
 */
export function formatDisplayCurrency(
  usd: number | null | undefined,
  options: FormatDisplayCurrencyOptions = {},
): string {
  const currency = normalizeDisplayCurrency(options.currency);
  const rate = resolveDisplayExchangeRate(
    currency,
    options.exchangeRateToUsd ?? options.rate,
  );
  const safeUsd = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
  const rawConverted = safeUsd * rate;
  const converted = Math.abs(rawConverted) < 1e-12 ? 0 : rawConverted;
  const abs = Math.abs(converted);
  const sign = converted < 0 ? '-' : '';
  const symbol = DISPLAY_CURRENCY_SYMBOLS[currency];

  if (options.compact) {
    if (abs >= 1_000_000) return `${sign}${symbol}${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 10_000) return `${sign}${symbol}${(abs / 1_000).toFixed(1)}k`;
  }

  let decimals: number;
  if (options.decimals !== undefined) {
    if (options.exactDecimals) {
      decimals = options.decimals;
    } else if (ZERO_DECIMAL_CURRENCIES.has(currency)) {
      decimals = 0;
    } else if (currency === 'THB') {
      decimals = abs === 0 || abs >= 100 ? 0 : options.decimals;
    } else {
      decimals = options.decimals;
    }
  } else if (options.summary) {
    if (ZERO_DECIMAL_CURRENCIES.has(currency)) {
      decimals = abs > 0 && abs < 1 ? 2 : 0;
    } else if (abs === 0 || abs >= 100) {
      decimals = 0;
    } else if (Math.abs(abs - Math.round(abs)) < 1e-6) {
      decimals = 0;
    } else if (abs < 0.01) {
      decimals = 4;
    } else {
      decimals = 2;
    }
  } else if (ZERO_DECIMAL_CURRENCIES.has(currency)) {
    decimals = abs > 0 && abs < 1 ? 2 : 0;
  } else if (currency === 'THB') {
    if (abs === 0 || abs >= 100) decimals = 0;
    else if (abs >= 1) decimals = 2;
    else decimals = abs < 0.01 ? 4 : 2;
  } else if (abs > 0 && abs < 1) {
    if (abs < 0.01 || Math.round(abs * 10_000) % 10 !== 0) {
      decimals = 4;
    } else if (Math.round(abs * 1_000) % 10 !== 0) {
      decimals = 3;
    } else {
      decimals = 2;
    }
  } else {
    decimals = 2;
  }

  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(abs);
  return `${sign}${symbol}${formatted}`;
}
