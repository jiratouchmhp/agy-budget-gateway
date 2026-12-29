import type { Callback, ImportRecord, LegacyPlugin } from './types.ts';

export const trimFields: LegacyPlugin = {
  name: 'trim-fields',
  process(record, _ctx, done) {
    const out: ImportRecord = { ...record };
    for (const [key, value] of Object.entries(out)) {
      if (typeof value === 'string') out[key] = value.trim();
    }
    done(null, out);
  },
};

export const requireSku: LegacyPlugin = {
  name: 'require-sku',
  process(record, _ctx, done) {
    if (typeof record.sku !== 'string' || record.sku.trim() === '') {
      done(null, null);
      return;
    }
    done(null, record);
  },
};

export interface PriceNormalizerPlugin extends LegacyPlugin {
  defaultCurrency: string;
}

export function createPriceNormalizer(defaultCurrency = 'USD'): PriceNormalizerPlugin {
  return {
    name: 'normalize-price',
    defaultCurrency,
    process(record: ImportRecord, _ctx, done: Callback<ImportRecord | null>) {
      if (record.price === undefined || record.price === null) {
        done(new Error('missing price'));
        return;
      }
      const numeric = typeof record.price === 'string' ? Number(record.price) : record.price;
      if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric < 0) {
        done(new Error(`invalid price: ${String(record.price)}`));
        return;
      }
      const currency =
        typeof record.currency === 'string' && record.currency !== ''
          ? record.currency.toUpperCase()
          : this.defaultCurrency;
      done(null, {
        ...record,
        priceCents: Math.round(numeric * 100),
        currency,
      });
    },
  };
}

export const normalizePrice: PriceNormalizerPlugin = createPriceNormalizer('USD');
