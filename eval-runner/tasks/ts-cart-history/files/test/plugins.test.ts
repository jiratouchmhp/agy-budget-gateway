import assert from 'node:assert/strict';
import test from 'node:test';
import { audit } from '../plugins/audit.ts';
import { freeSample } from '../plugins/free-sample.ts';
import { createCarts } from '../src/index.ts';

const options = () => ({ prices: new Map([['chair', 6000], ['pen', 250], ['sample', 0]]), coupons: new Map() });

test('the payment team gets the cart as text', () => {
  const log: string[] = [];
  const carts = createCarts(options());
  carts.use(audit(log));
  carts.open('c1');
  carts.add('c1', 'pen', 2);
  assert.deepEqual(log, [
    '{"id":"c1","customer":null,"lines":[{"sku":"pen","qty":2,"price":250}],"coupon":null,"discount":0,"total":500}',
  ]);
});

test('large carts get a free sample', () => {
  const carts = createCarts(options());
  carts.use(freeSample());
  carts.open('c1');
  assert.deepEqual(carts.add('c1', 'chair', 1).lines.map((l) => l.sku), ['chair', 'sample']);
});
