import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSalesReport, formatCsv, formatText, openDatabase } from '../src/index.ts';

test('builds per-currency totals and sums multiple refunds once per sale', () => {
  const db = openDatabase('sample.sql');
  const report = buildSalesReport(db, { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(report.rows, [
    { region: 'europe-west', currency: 'EUR', saleCount: 2, grossMinor: 20000, refundMinor: 2500, netMinor: 17500 },
    { region: 'europe-west', currency: 'GBP', saleCount: 1, grossMinor: 8400, refundMinor: 0, netMinor: 8400 },
    { region: 'north-america', currency: 'EUR', saleCount: 1, grossMinor: 4000, refundMinor: 0, netMinor: 4000 },
    { region: 'north-america', currency: 'USD', saleCount: 1, grossMinor: 16000, refundMinor: 4000, netMinor: 12000 },
  ]);
});

test('formats the March sample report as CSV and text', () => {
  const db = openDatabase('sample.sql');
  const report = buildSalesReport(db, { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(
    formatCsv(report),
    [
      'region,currency,sale_count,gross,refunds,net',
      'europe-west,EUR,2,200.00,25.00,175.00',
      'europe-west,GBP,1,84.00,0.00,84.00',
      'north-america,EUR,1,40.00,0.00,40.00',
      'north-america,USD,1,160.00,40.00,120.00',
    ].join('\n'),
  );
  assert.match(formatText(report), /europe-west \(EUR\): 2 sales, gross €200\.00/);
});

test('filters report rows by exact region when provided', () => {
  const db = openDatabase('sample.sql');

  const europeWest = buildSalesReport(db, {
    from: '2026-03-01',
    to: '2026-03-31',
    region: 'europe-west',
  });
  assert.deepEqual(europeWest.rows, [
    { region: 'europe-west', currency: 'EUR', saleCount: 2, grossMinor: 20000, refundMinor: 2500, netMinor: 17500 },
    { region: 'europe-west', currency: 'GBP', saleCount: 1, grossMinor: 8400, refundMinor: 0, netMinor: 8400 },
  ]);

  const northAmerica = buildSalesReport(db, {
    from: '2026-03-01',
    to: '2026-03-31',
    region: 'north-america',
  });
  assert.deepEqual(northAmerica.rows, [
    { region: 'north-america', currency: 'EUR', saleCount: 1, grossMinor: 4000, refundMinor: 0, netMinor: 4000 },
    { region: 'north-america', currency: 'USD', saleCount: 1, grossMinor: 16000, refundMinor: 4000, netMinor: 12000 },
  ]);

  const emptyRegion = buildSalesReport(db, {
    from: '2026-03-01',
    to: '2026-03-31',
    region: '',
  });
  assert.deepEqual(emptyRegion.rows, []);

  const missingRegion = buildSalesReport(db, {
    from: '2026-03-01',
    to: '2026-03-31',
    region: 'europe',
  });
  assert.deepEqual(missingRegion.rows, []);
});
