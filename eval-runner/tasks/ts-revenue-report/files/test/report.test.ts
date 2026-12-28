import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/db.ts';
import { renderReport } from '../src/render.ts';
import { monthlyRevenue } from '../src/report.ts';

test('reports the sample data', () => {
  const rows = monthlyRevenue(openDatabase('sample.sql'), '2026-01', '2026-01');
  assert.equal(renderReport(rows), '2026-01\tnorth\t30.00\t5.00\t25.00\t1\t1\n2026-01\tsouth\t9.00\t0.00\t9.00\t1\t1');
});
