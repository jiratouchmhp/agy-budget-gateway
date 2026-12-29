import assert from 'node:assert/strict';
import test from 'node:test';
import { createCarts } from '../src/index.ts';

function setup() {
  return createCarts({
    prices: new Map([['mug', 1200], ['pen', 250]]),
    coupons: new Map([['TEN', { code: 'TEN', percent: 10 }]]),
    clock: () => 1000,
  });
}

test('works out the total with a coupon', () => {
  const carts = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  carts.add('c1', 'pen', 1);
  const cart = carts.applyCoupon('c1', 'TEN');
  assert.equal(cart.discount, 265);
  assert.equal(cart.total, 2385);
});

test('undo takes back the last call', () => {
  const carts = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  carts.setQuantity('c1', 'mug', 5);
  assert.deepEqual(carts.undo('c1').lines, [{ sku: 'mug', qty: 2, price: 1200 }]);
});

test('a saved cart can be loaded', () => {
  const carts = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  assert.equal(setup().load(carts.save('c1')).total, 2400);
});
