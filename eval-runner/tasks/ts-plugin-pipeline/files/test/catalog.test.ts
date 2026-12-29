import assert from 'node:assert/strict';
import test from 'node:test';
import { importCatalog } from '../src/index.ts';
import type { CatalogSummary } from '../src/index.ts';

test('imports valid catalog rows and counts skipped ones', async () => {
  const summary = await new Promise<CatalogSummary>((resolve, reject) => {
    importCatalog(
      [
        { sku: '  A-1 ', title: '  Kettle ', price: '29.95' },
        { sku: '   ', title: 'Missing sku', price: '5.00' },
        { sku: 'B-2', title: 'Cup', price: 4.5, currency: 'eur' },
      ],
      (err, result) => {
        if (err) reject(err);
        else resolve(result!);
      },
    );
  });

  assert.equal(summary.skipped, 1);
  assert.deepEqual(summary.imported, [
    { sku: 'A-1', title: 'Kettle', price: '29.95', priceCents: 2995, currency: 'USD' },
    { sku: 'B-2', title: 'Cup', price: 4.5, priceCents: 450, currency: 'EUR' },
  ]);
});
