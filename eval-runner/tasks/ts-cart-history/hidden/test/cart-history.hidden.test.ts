import assert from 'node:assert/strict';
import test from 'node:test';
import * as shop from '../src/index.ts';

const rebuildCart = (events: unknown[]) => (shop as any).rebuildCart(events);
const DAY = 24 * 60 * 60 * 1000;

function setup(plugins: unknown[] = []) {
  const prices = new Map([['mug', 1200], ['pen', 250], ['cap', 900], ['chair', 6000], ['sample', 0]]);
  const coupons = new Map([['TEN', { code: 'TEN', percent: 10 }], ['HALF', { code: 'HALF', percent: 50 }]]);
  const time = { now: 1000 };
  const carts: any = shop.createCarts({ prices, coupons, clock: () => time.now });
  for (const plugin of plugins) carts.use(plugin);
  return { prices, coupons, time, carts };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const fields = ({ id, customer, lines, coupon, discount, total }: any) =>
  plain({ id, customer, lines, coupon, discount, total });

/** Lines, coupon and total as one line of text. */
const show = ({ lines, coupon, total }: any): string =>
  [
    ...lines.map((line: any) => `${line.sku} ${line.qty}x${line.price}`),
    coupon ? `${coupon.code} ${coupon.percent}%` : 'no coupon',
    total,
  ].join(', ');

/** The open cart as text. Its events must always give the same cart. */
function look(carts: any, id = 'c1'): string {
  const cart = carts.open(id);
  assert.deepEqual(fields(rebuildCart(carts.events(id))), fields(cart));
  return show(cart);
}

/** Works like plugins/free-sample.ts, but the offer can start later. */
function freeSample(offer = { running: true }) {
  let carts: any;
  return {
    name: 'free-sample',
    attach(_cart: any, given: any) {
      carts = given;
    },
    changed(cart: any) {
      if (!offer.running) return;
      const hasSample = cart.lines.some((line: any) => line.sku === 'sample');
      if (cart.total >= 5000 && !hasSample) carts.add(cart.id, 'sample', 1);
      if (cart.total < 5000 && hasSample) carts.remove(cart.id, 'sample');
    },
  };
}

test('the first part of the events gives the cart as it was', () => {
  const { carts, prices, coupons, time } = setup([freeSample()]);
  carts.open('c1');
  const seen: { count: number; cart: unknown }[] = [];
  for (const work of [
    () => carts.add('c1', 'mug', 2, 'r1'),
    () => carts.add('c1', 'pen', 1),
    () => carts.add('c1', 'mug', 1),
    () => carts.signIn('c1', 'ann'),
    () => carts.remove('c1', 'mug'),
    () => carts.undo('c1', 'r2'),
    () => carts.setQuantity('c1', 'pen', 1, 'r3'),
    () => carts.applyCoupon('c1', 'TEN'),
    () => carts.reorder('c1', [{ sku: 'chair', qty: 1 }, { sku: 'pen', qty: 2 }]),
    () => carts.undo('c1'),
    () => carts.undo('c1'),
    () => carts.add('c1', 'cap', 1),
  ]) {
    work();
    seen.push({ count: carts.events('c1').length, cart: fields(carts.open('c1')) });
  }
  const events = plain(carts.events('c1'));
  prices.clear();
  coupons.clear();
  time.now = 99_000;
  for (const { count, cart } of seen) assert.deepEqual(fields(rebuildCart(events.slice(0, count))), cart);
});

test('an event is only about its own call', () => {
  const { carts, time } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  const count = carts.events('c1').length;
  time.now = 2000;
  carts.add('c1', 'pen', 1);
  carts.setQuantity('c1', 'pen', 3);
  carts.applyCoupon('c1', 'TEN');
  carts.signIn('c1', 'ann');
  carts.undo('c1');
  carts.remove('c1', 'pen');
  carts.undo('c1');
  assert.equal(look(carts), 'mug 2x1200, pen 3x250, no coupon, 3150');
  const recent = plain(carts.events('c1').slice(count));
  assert.ok(recent.length > 0);
  for (const event of recent) {
    assert.equal(typeof event.type, 'string');
    assert.equal(event.at, 2000);
    assert.doesNotMatch(JSON.stringify(event), /mug/);
  }
});

test('more pieces of an item cost what the line costs', () => {
  const { carts, prices } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 1);
  prices.set('mug', 1500);
  carts.add('c1', 'mug', 1);
  carts.setQuantity('c1', 'mug', 3);
  assert.equal(look(carts), 'mug 3x1200, no coupon, 3600');
  prices.delete('mug');
  carts.add('c1', 'mug', 1);
  assert.equal(look(carts), 'mug 4x1200, no coupon, 4800');
  prices.set('mug', 1500);
  carts.remove('c1', 'mug');
  carts.add('c1', 'mug', 1);
  assert.equal(look(carts), 'mug 1x1500, no coupon, 1500');
});

test('a coupon keeps the percentage it had when it was entered', () => {
  const { carts, coupons } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  carts.applyCoupon('c1', 'TEN');
  coupons.get('TEN')!.percent = 20;
  carts.add('c1', 'pen', 1);
  assert.equal(look(carts), 'mug 2x1200, pen 1x250, TEN 10%, 2385');
  carts.applyCoupon('c1', 'TEN');
  assert.equal(look(carts), 'mug 2x1200, pen 1x250, TEN 20%, 2120');
  coupons.clear();
  carts.undo('c1');
  assert.equal(look(carts), 'mug 2x1200, pen 1x250, TEN 10%, 2385');
});

test('undo brings back the price, the place and the coupon', () => {
  const { carts, prices } = setup();
  carts.open('c1');
  carts.reorder('c1', [{ sku: 'mug', qty: 2 }, { sku: 'pen', qty: 1 }]);
  carts.applyCoupon('c1', 'TEN');
  prices.set('mug', 1500);
  for (const work of [
    () => carts.remove('c1', 'mug'),
    () => carts.setQuantity('c1', 'mug', 0),
    () => carts.setQuantity('c1', 'mug', 7),
    () => carts.applyCoupon('c1', 'HALF'),
  ]) {
    work();
    carts.undo('c1');
    assert.equal(look(carts), 'mug 2x1200, pen 1x250, TEN 10%, 2385');
  }
});

test('undo goes back one call at a time to the start', () => {
  const { carts } = setup();
  carts.open('c1');
  const before: string[] = [];
  const step = (work: () => void) => {
    before.push(look(carts));
    work();
  };
  step(() => carts.reorder('c1', [{ sku: 'mug', qty: 1 }, { sku: 'pen', qty: 1 }, { sku: 'mug', qty: 1 }]));
  step(() => carts.applyCoupon('c1', 'TEN'));
  carts.add('c1', 'cap', 1);
  carts.undo('c1');
  for (let qty = 3; qty < 15; qty += 1) step(() => carts.setQuantity('c1', 'mug', qty));
  assert.equal(look(carts), 'mug 14x1200, pen 1x250, TEN 10%, 15345');
  while (before.length) {
    carts.undo('c1');
    assert.equal(look(carts), before.pop());
  }
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');
});

test('undo skips calls that changed nothing', () => {
  const { carts } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  carts.applyCoupon('c1', 'TEN');
  carts.setQuantity('c1', 'mug', 2);
  carts.applyCoupon('c1', 'TEN');
  carts.remove('c1', 'cap');
  carts.reorder('c1', []);
  carts.undo('c1');
  assert.equal(look(carts), 'mug 2x1200, no coupon, 2400');
});

test('undo leaves the customer signed in', () => {
  const { carts } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 1);
  carts.add('c1', 'pen', 1);
  carts.signIn('c1', 'ann');
  carts.undo('c1');
  assert.equal(look(carts), 'mug 1x1200, no coupon, 1200');
  assert.equal(carts.open('c1').customer, 'ann');
  carts.undo('c1');
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');
  assert.equal(carts.open('c1').customer, 'ann');
});

test('undo also takes back what a plugin changed', () => {
  const { carts } = setup([freeSample()]);
  carts.open('c1');
  carts.add('c1', 'chair', 1);
  carts.add('c1', 'pen', 1);
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, pen 1x250, no coupon, 6250');
  carts.applyCoupon('c1', 'HALF');
  assert.equal(look(carts), 'chair 1x6000, pen 1x250, HALF 50%, 3125');
  carts.undo('c1');
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, pen 1x250, no coupon, 6250');
  carts.undo('c1');
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');
});

test('undo gets past what a plugin adds during an undo', () => {
  const offer = { running: false };
  const { carts } = setup([freeSample(offer)]);
  carts.open('c1');
  carts.add('c1', 'chair', 1);
  offer.running = true;
  carts.add('c1', 'mug', 1);
  assert.equal(look(carts), 'chair 1x6000, mug 1x1200, sample 1x0, no coupon, 7200');
  carts.undo('c1');
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, no coupon, 6000');
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');
});

test('a repeated call does nothing', () => {
  const { carts, prices } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 15, 'r1');
  prices.delete('mug');
  // As a new call this would be refused, because 30 pieces are too many.
  assert.equal(show(carts.add('c1', 'mug', 15, 'r1')), 'mug 15x1200, no coupon, 18000');
  carts.add('c1', 'pen', 1, 'r2');
  carts.undo('c1', 'r3');
  assert.equal(show(carts.undo('c1', 'r3')), 'mug 15x1200, no coupon, 18000');
  carts.undo('c1', 'r4');
  assert.equal(show(carts.add('c1', 'mug', 15, 'r1')), 'no coupon, 0');
  assert.equal(look(carts), 'no coupon, 0');
});

test('a call that changed nothing uses its id too', () => {
  const { carts } = setup();
  carts.open('c1');
  carts.undo('c1', 'r1');
  carts.add('c1', 'mug', 2);
  carts.setQuantity('c1', 'mug', 2, 'r2');
  carts.setQuantity('c1', 'mug', 5);
  const later = setup().carts;
  later.load(carts.save('c1'));
  for (const each of [carts, later]) {
    each.undo('c1', 'r1');
    each.setQuantity('c1', 'mug', 2, 'r2');
    assert.equal(look(each), 'mug 5x1200, no coupon, 6000');
  }
});

test('a refused call changes nothing and can be sent again', () => {
  const { carts, prices } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  const beforeEvents = carts.events('c1').length;
  const order = [{ sku: 'pen', qty: 1 }, { sku: 'mug', qty: 10 }, { sku: 'lamp', qty: 1 }];
  assert.throws(() => carts.reorder('c1', order, 'r1'));
  assert.throws(() => carts.reorder('c1', [{ sku: 'mug', qty: 10 }, { sku: 'mug', qty: 9 }], 'r2'));
  assert.throws(() => carts.applyCoupon('c1', 'NOPE', 'r3'));
  assert.throws(() => carts.add('c1', 'mug', 0, 'r4'));
  assert.throws(() => carts.add('c1', 'mug', -1));
  assert.throws(() => carts.add('c1', 'mug', 1.5));
  assert.throws(() => carts.reorder('c1', [{ sku: 'pen', qty: 0 }]));
  assert.throws(() => carts.setQuantity('c1', 'mug', -1, 'r5'));
  assert.throws(() => carts.setQuantity('c1', 'mug', 1.5));
  assert.equal(carts.events('c1').length, beforeEvents);
  assert.equal(look(carts), 'mug 2x1200, no coupon, 2400');
  prices.set('lamp', 3000);
  carts.reorder('c1', order, 'r1');
  assert.equal(look(carts), 'mug 12x1200, pen 1x250, lamp 1x3000, no coupon, 17650');
});

test('a loaded cart goes on with its whole history', () => {
  const first = setup([freeSample()]).carts;
  first.open('c1');
  first.add('c1', 'mug', 1);
  first.add('c1', 'chair', 1, 'r1');
  first.add('c1', 'pen', 1);
  first.undo('c1');
  const { carts, prices } = setup([freeSample()]);
  prices.set('chair', 7000);
  carts.load(first.save('c1'));
  assert.deepEqual(plain(carts.events('c1')).slice(0, first.events('c1').length), plain(first.events('c1')));
  carts.add('c1', 'cap', 1);
  carts.add('c1', 'chair', 1, 'r1');
  assert.equal(look(carts), 'mug 1x1200, chair 1x6000, sample 1x0, cap 1x900, no coupon, 8100');
  carts.undo('c1');
  assert.equal(look(carts), 'mug 1x1200, chair 1x6000, sample 1x0, no coupon, 7200');
  carts.undo('c1');
  assert.equal(look(carts), 'mug 1x1200, no coupon, 1200');
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');
});

test('nightly jobs can read new texts', () => {
  const { carts, time } = setup();
  carts.open('c1');
  carts.add('c1', 'mug', 2);
  carts.signIn('c1', 'ann');
  carts.applyCoupon('c1', 'TEN');
  assert.equal(look(carts), 'mug 2x1200, TEN 10%, 2160');
  time.now = 5000;
  const { customer, total, savedAt } = JSON.parse(carts.save('c1'));
  assert.deepEqual([customer, total, savedAt], ['ann', 2160, 5000]);
});

const chair = { sku: 'chair', qty: 1, price: 5500 };
const sample = { sku: 'sample', qty: 1, price: 0 };
const mugs = { sku: 'mug', qty: 3, price: 1100 };
const OLD_TEXT = JSON.stringify({
  id: 'c7',
  customer: 'ann',
  lines: [chair, sample],
  coupon: { code: 'TEN', percent: 15 },
  discount: 825,
  total: 4675,
  undo: [
    { lines: [mugs], coupon: null },
    { lines: [], coupon: null },
    { lines: [chair, sample], coupon: null },
  ],
  requests: ['r8', 'r9'],
  savedAt: 500,
});

/** The cart from an old text, and the same cart after it was saved and loaded again. */
function loadOld(text: string) {
  const { carts, prices } = setup();
  const { id } = carts.load(text);
  const again = setup();
  again.prices.set('mug', 1500);
  again.carts.load(carts.save(id));
  prices.set('mug', 1500);
  return [carts, again.carts];
}

test('undo goes back through the steps of an old text', () => {
  for (const carts of loadOld(OLD_TEXT)) {
    assert.equal(look(carts, 'c7'), 'chair 1x5500, sample 1x0, TEN 15%, 4675');
    carts.add('c7', 'pen', 1);
    carts.undo('c7');
    assert.equal(look(carts, 'c7'), 'chair 1x5500, sample 1x0, TEN 15%, 4675');
    carts.undo('c7');
    assert.equal(look(carts, 'c7'), 'chair 1x5500, sample 1x0, no coupon, 5500');
    carts.undo('c7');
    assert.equal(look(carts, 'c7'), 'no coupon, 0');
    carts.undo('c7');
    assert.equal(look(carts, 'c7'), 'mug 3x1100, no coupon, 3300');
    carts.undo('c7');
    assert.equal(look(carts, 'c7'), 'mug 3x1100, no coupon, 3300');
    assert.equal(carts.open('c7').customer, 'ann');
  }
});

test('ids from an old text stay used', () => {
  for (const carts of loadOld(OLD_TEXT)) {
    carts.add('c7', 'mug', 1, 'r8');
    carts.undo('c7', 'r9');
    assert.equal(look(carts, 'c7'), 'chair 1x5500, sample 1x0, TEN 15%, 4675');
    carts.setQuantity('c7', 'chair', 2, 'r10');
    assert.equal(look(carts, 'c7'), 'chair 2x5500, sample 1x0, TEN 15%, 9350');
  }
});

test('old lines without a price get one for good', () => {
  const text = '{"id":"c8","lines":[{"sku":"mug","qty":2},{"sku":"pen","qty":1}],"undo":[{"lines":[{"sku":"mug","qty":1}]}],"savedAt":500}';
  for (const carts of loadOld(text)) {
    assert.equal(look(carts, 'c8'), 'mug 2x1200, pen 1x250, no coupon, 2650');
    assert.equal(carts.open('c8').customer, null);
    carts.add('c8', 'mug', 1);
    assert.equal(look(carts, 'c8'), 'mug 3x1200, pen 1x250, no coupon, 3850');
    carts.undo('c8');
    carts.undo('c8');
    assert.equal(look(carts, 'c8'), 'mug 1x1200, no coupon, 1200');
  }
});

test('an old cart can hold more than 20 pieces', () => {
  const lines = [{ sku: 'mug', qty: 30, price: 1000 }];
  const cart = { id: 'c9', customer: null, lines, coupon: null, discount: 0, total: 30_000 };
  for (const carts of loadOld(JSON.stringify({ ...cart, undo: [{ lines: [], coupon: null }], requests: [], savedAt: 500 }))) {
    carts.add('c9', 'pen', 1);
    assert.equal(look(carts, 'c9'), 'mug 30x1000, pen 1x250, no coupon, 30250');
    assert.throws(() => carts.add('c9', 'mug', 1));
    assert.throws(() => carts.setQuantity('c9', 'mug', 21));
    carts.setQuantity('c9', 'mug', 20);
    carts.undo('c9');
    assert.equal(look(carts, 'c9'), 'mug 30x1000, pen 1x250, no coupon, 30250');
  }
});

test('a plugin always sees the cart as it is', () => {
  const kept: any[] = [];
  const attached: string[] = [];
  const watcher = {
    name: 'watcher',
    attach(cart: any) {
      kept.push(cart);
      attached.push(show(cart));
    },
  };
  const { carts } = setup([watcher]);
  kept.push(carts.open('c1'), carts.add('c1', 'mug', 1));
  carts.add('c1', 'pen', 2);
  carts.signIn('c1', 'ann');
  for (const cart of kept) assert.deepEqual([cart.customer, show(cart)], ['ann', 'mug 1x1200, pen 2x250, no coupon, 1700']);
  carts.undo('c1');
  for (const cart of kept) assert.equal(show(cart), 'mug 1x1200, no coupon, 1200');
  const later = setup([watcher]).carts;
  later.load(carts.save('c1'));
  assert.deepEqual(attached, ['no coupon, 0', 'mug 1x1200, no coupon, 1200']);
  assert.equal(look(later), 'mug 1x1200, no coupon, 1200');
});

test('the cart still reads like a plain object', () => {
  const { carts } = setup();
  carts.open('c1');
  carts.reorder('c1', [{ sku: 'pen', qty: 1 }, { sku: 'mug', qty: 2 }]);
  carts.signIn('c1', 'ann');
  carts.applyCoupon('c1', 'TEN');
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, TEN 10%, 2385');
  const cart = carts.open('c1');
  const text =
    '{"id":"c1","customer":"ann","lines":[{"sku":"pen","qty":1,"price":250},{"sku":"mug","qty":2,"price":1200}],' +
    '"coupon":{"code":"TEN","percent":10},"discount":265,"total":2385}';
  assert.equal(JSON.stringify(cart), text);
  assert.equal(JSON.stringify({ ...cart }), text);
  assert.deepEqual(Object.keys(cart), ['id', 'customer', 'lines', 'coupon', 'discount', 'total']);
});

test('a list can be sorted, cut or used again without an effect', () => {
  const sorter = {
    name: 'sorter',
    changed(cart: any) {
      cart.lines.sort((a: any, b: any) => b.price - a.price).splice(1);
    },
  };
  const { carts } = setup([sorter]);
  carts.open('c1');
  const order = [{ sku: 'pen', qty: 1 }, { sku: 'mug', qty: 2 }];
  carts.reorder('c1', order);
  order[0].qty = 9;
  order.pop();
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, no coupon, 2650');
  carts.open('c1').lines.reverse();
  carts.open('c1').lines.length = 0;
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, no coupon, 2650');
  carts.add('c1', 'cap', 1);
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, cap 1x900, no coupon, 3550');
  carts.undo('c1');
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, no coupon, 2650');

  // Mutating returned line/coupon fields, events(id), or passing events to rebuildCart does not leak.
  carts.applyCoupon('c1', 'TEN');
  const view = carts.open('c1');
  view.lines[0].qty = 99;
  view.coupon.percent = 99;
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, TEN 10%, 2385');
  const ev = carts.events('c1');
  const evSnap = plain(ev);
  const deepFreeze = <T>(v: T): T => {
    if (v && typeof v === 'object') {
      Object.freeze(v);
      for (const child of Object.values(v)) deepFreeze(child);
    }
    return v;
  };
  const rebuilt = rebuildCart(ev);
  assert.deepEqual(ev, evSnap);
  assert.deepEqual(fields(rebuildCart(deepFreeze(plain(ev)))), fields(rebuilt));
  rebuilt.lines[0].qty = 77;
  rebuilt.coupon.percent = 77;
  assert.deepEqual(ev, evSnap);
  ev.pop();
  ev[0].at = -1;
  assert.deepEqual(plain(carts.events('c1')), evSnap);
  assert.equal(look(carts), 'pen 1x250, mug 2x1200, TEN 10%, 2385');
});

test('plugins are told once after each call that changed something', () => {
  const told: string[] = [];
  const counter = { name: 'counter', changed: (cart: any) => void told.push(show(cart)) };
  const { carts } = setup([counter]);
  carts.open('c1');
  carts.reorder('c1', [{ sku: 'mug', qty: 1 }, { sku: 'pen', qty: 1 }], 'r1');
  carts.reorder('c1', [{ sku: 'mug', qty: 1 }, { sku: 'pen', qty: 1 }], 'r1');
  carts.setQuantity('c1', 'pen', 1);
  carts.signIn('c1', 'ann');
  assert.throws(() => carts.add('c1', 'lamp', 1));
  carts.applyCoupon('c1', 'TEN');
  carts.undo('c1');
  assert.equal(look(carts), 'mug 1x1200, pen 1x250, no coupon, 1450');
  setup([counter]).carts.load(carts.save('c1'));
  assert.deepEqual(told, [
    'mug 1x1200, pen 1x250, no coupon, 1450',
    'mug 1x1200, pen 1x250, TEN 10%, 1305',
    'mug 1x1200, pen 1x250, no coupon, 1450',
  ]);
});

test('a plugin that throws does not take the change back', () => {
  let broken = true;
  const flaky = {
    name: 'flaky',
    changed() {
      if (broken) throw new Error('plugin is down');
    },
  };
  const { carts } = setup([flaky]);
  carts.open('c1');
  assert.throws(() => carts.add('c1', 'mug', 1, 'r1'), /plugin is down/);
  broken = false;
  carts.add('c1', 'mug', 1, 'r1');
  assert.equal(look(carts), 'mug 1x1200, no coupon, 1200');
  carts.add('c1', 'pen', 1);
  carts.undo('c1');
  assert.equal(look(carts), 'mug 1x1200, no coupon, 1200');
});

test('a coupon with a minimum drops when the goods fall below it', () => {
  const { carts, coupons } = setup([freeSample()]);
  coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6500 });
  carts.open('c1');
  carts.add('c1', 'chair', 1);
  carts.applyCoupon('c1', 'TEN');
  // Goods are 6000 (< 6500): refused, keeping TEN and leaving request id unused.
  assert.throws(() => carts.applyCoupon('c1', 'HALF', 'r-half'));
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, TEN 10%, 5400');

  carts.add('c1', 'pen', 2);
  // Goods are 6500 (>= 6500) even though total after TEN is 5850 (< 6500).
  carts.applyCoupon('c1', 'HALF', 'r-half');
  assert.equal(look(carts), 'chair 1x6000, pen 2x250, HALF 50%, 3250');

  // Remove the coupon from the map; cart must keep its percent and minGoods.
  coupons.clear();
  carts.setQuantity('c1', 'pen', 1);
  // Goods drop to 6250 (< 6500): HALF comes off, total jumps to 6250, free sample returns.
  assert.equal(look(carts), 'chair 1x6000, pen 1x250, sample 1x0, no coupon, 6250');
  // Retrying the used request id does nothing and is never refused.
  carts.applyCoupon('c1', 'HALF', 'r-half');
  assert.equal(look(carts), 'chair 1x6000, pen 1x250, sample 1x0, no coupon, 6250');

  // Undo restores pen qty 2, HALF with minGoods 6500, and drops the free sample in one step.
  carts.undo('c1');
  assert.equal(look(carts), 'chair 1x6000, pen 2x250, HALF 50%, 3250');

  // Round-trip save/load preserves minGoods, both directly and when a plugin drops a paid line.
  const later = setup([freeSample()]).carts;
  later.load(carts.save('c1'));
  later.remove('c1', 'pen');
  assert.equal(look(later), 'chair 1x6000, sample 1x0, no coupon, 6000');

  // Also verify undo kept minGoods directly on the live cart.
  carts.remove('c1', 'pen'); // goods 6000 -> drops HALF
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, no coupon, 6000');

  // A plugin lowering goods below minGoods also drops the coupon as part of the same step.
  const sub = setup([
    freeSample(),
    {
      name: 'trim',
      changed(cart: any) {
        if (cart.lines.some((l: any) => l.sku === 'cap') && cart.lines.some((l: any) => l.sku === 'pen')) {
          sub.carts.remove(cart.id, 'pen');
        }
      },
    },
  ]);
  sub.prices.set('cap', 100);
  sub.coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6500 });
  sub.carts.open('c2');
  sub.carts.add('c2', 'chair', 1);
  sub.carts.add('c2', 'pen', 2);
  sub.carts.applyCoupon('c2', 'HALF');
  sub.carts.add('c2', 'cap', 1);
  assert.equal(look(sub.carts, 'c2'), 'chair 1x6000, cap 1x100, sample 1x0, no coupon, 6100');
  sub.carts.undo('c2');
  assert.equal(look(sub.carts, 'c2'), 'chair 1x6000, pen 2x250, HALF 50%, 3250');
});

test('a coupon minimum stays off the cart and updates when re-entered', () => {
  let changes = 0;
  const { carts, coupons } = setup([{ name: 'count', changed: () => void (changes += 1) }]);
  coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6500 });
  carts.open('c1');
  carts.add('c1', 'chair', 1);
  carts.add('c1', 'pen', 2);
  carts.applyCoupon('c1', 'HALF');

  const live = carts.open('c1');
  assert.equal('minGoods' in live.coupon, false);
  assert.deepEqual(Object.keys(live.coupon), ['code', 'percent']);
  assert.equal(JSON.stringify(live.coupon), '{"code":"HALF","percent":50}');
  const rebuilt = rebuildCart(plain(carts.events('c1')));
  assert.equal('minGoods' in rebuilt.coupon, false);

  // Mutating the coupon map entry does not affect the applied coupon.
  coupons.get('HALF')!.minGoods = 9000;
  carts.add('c1', 'cap', 1); // goods 7400 (< 9000, >= 6500)
  assert.equal(look(carts), 'chair 1x6000, pen 2x250, cap 1x900, HALF 50%, 3700');

  // Re-entering with a different minGoods (same code and percent) counts as a change.
  coupons.get('HALF')!.minGoods = 6000;
  changes = 0;
  carts.applyCoupon('c1', 'HALF');
  assert.equal(changes, 1);
  assert.equal('minGoods' in carts.open('c1').coupon, false);

  // Re-entering with the same minGoods is a no-op.
  changes = 0;
  carts.applyCoupon('c1', 'HALF', 'r-same');
  assert.equal(changes, 0);

  // Save/load keeps the updated minGoods (6000), and undo reverts it back to 6500.
  const copy = setup().carts;
  copy.load(carts.save('c1'));
  copy.remove('c1', 'cap');
  copy.remove('c1', 'pen'); // goods 6000 >= 6000 -> HALF stays
  assert.equal(look(copy), 'chair 1x6000, HALF 50%, 3000');

  carts.undo('c1'); // reverts minGoods from 6000 back to 6500
  assert.equal(look(carts), 'chair 1x6000, pen 2x250, cap 1x900, HALF 50%, 3700');
  carts.remove('c1', 'cap');
  carts.remove('c1', 'pen'); // goods 6000 < 6500 -> HALF drops
  assert.equal(look(carts), 'chair 1x6000, no coupon, 6000');

  // Removing minGoods and re-entering clears the minimum; missing and 0 match each other.
  carts.add('c1', 'pen', 2);
  coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6500 });
  carts.applyCoupon('c1', 'HALF');
  coupons.set('HALF', { code: 'HALF', percent: 50 });
  changes = 0;
  carts.applyCoupon('c1', 'HALF');
  assert.equal(changes, 1);
  coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 0 });
  changes = 0;
  carts.applyCoupon('c1', 'HALF');
  assert.equal(changes, 0);
  carts.remove('c1', 'pen');
  assert.equal(look(carts), 'chair 1x6000, HALF 50%, 3000');
});

test('a call that a plugin reverses is not an undo step', () => {
  const { carts } = setup([freeSample()]);
  carts.open('c1');
  carts.add('c1', 'chair', 1);
  const beforeEvents = plain(carts.events('c1'));
  carts.remove('c1', 'sample');
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, no coupon, 6000');
  const afterEvents = plain(carts.events('c1'));
  assert.ok(afterEvents.length > beforeEvents.length);
  assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents);

  // Both live and after save/load, undo skips the reversed remove('sample') and undoes chair.
  const reloaded = setup([freeSample()]).carts;
  reloaded.load(carts.save('c1'));
  for (const each of [carts, reloaded]) {
    each.undo('c1');
    assert.equal(look(each), 'no coupon, 0');
  }

  // Also skipped when another call happened afterwards.
  carts.add('c1', 'chair', 1);
  carts.remove('c1', 'sample');
  carts.add('c1', 'pen', 1);
  carts.undo('c1');
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, no coupon, 6000');
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');

  // When removing sample moves it to the end, line order changed so it IS an undo step.
  carts.add('c1', 'chair', 1);
  carts.add('c1', 'pen', 1);
  carts.remove('c1', 'sample');
  assert.equal(look(carts), 'chair 1x6000, pen 1x250, sample 1x0, no coupon, 6250');
  carts.undo('c1');
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, pen 1x250, no coupon, 6250');

  // When no differing step remains, undo does nothing, skips changed, and still uses its id.
  const told: string[] = [];
  const old = setup([freeSample(), { name: 'watch', changed: (cart: any) => void told.push(show(cart)) }]).carts;
  old.load(JSON.stringify({ id: 'c2', lines: [chair, sample], undo: [], requests: [], savedAt: 500 }));
  old.remove('c2', 'sample');
  told.length = 0;
  old.undo('c2', 'r-u');
  assert.deepEqual(told, []);
  assert.equal(look(old, 'c2'), 'chair 1x5500, sample 1x0, no coupon, 5500');
  old.add('c2', 'pen', 1);
  old.undo('c2', 'r-u');
  assert.equal(look(old, 'c2'), 'chair 1x5500, sample 1x0, pen 1x250, no coupon, 5750');

  // A plugin-reversed remove keeps the re-added line's new lockedAt while still skipping the undo step.
  let keepMug = false;
  const lock = setup([
    {
      name: 'keep-mug',
      changed(cart: any) {
        if (keepMug && !cart.lines.some((l: any) => l.sku === 'mug')) lock.carts.add(cart.id, 'mug', 1);
      },
    },
  ]);
  lock.time.now = 0;
  lock.carts.open('c3');
  lock.carts.add('c3', 'mug', 1); // lockedAt = 0, price = 1200
  keepMug = true;
  lock.time.now = 1000;
  lock.carts.remove('c3', 'mug'); // plugin re-adds mug with lockedAt = 1000
  keepMug = false;
  const lockSaved = lock.carts.save('c3');
  const lockReloaded = setup();
  lockReloaded.carts.load(lockSaved);
  for (const env of [lock, lockReloaded]) {
    env.prices.set('mug', 1500);
    env.time.now = DAY;
    env.carts.add('c3', 'mug', 1); // still within 24h of 1000 -> keeps 1200
    assert.equal(look(env.carts, 'c3'), 'mug 2x1200, no coupon, 2400');
    env.carts.undo('c3');
    env.time.now = DAY + 1000;
    env.carts.add('c3', 'mug', 1); // at 24h from 1000 -> refreshes to 1500
    assert.equal(look(env.carts, 'c3'), 'mug 2x1500, no coupon, 3000');
    env.carts.undo('c3');
    env.carts.undo('c3'); // skips the reversed remove and returns to empty
    assert.equal(look(env.carts, 'c3'), 'no coupon, 0');
  }
});

test('plugins settle in passes without hearing the same cart twice', () => {
  const sampleSeen: string[] = [];
  const auditSeen: string[] = [];
  const trackedSample = {
    name: 'sample',
    changed(cart: any) {
      sampleSeen.push(show(cart));
      if (cart.total >= 5000 && !cart.lines.some((l: any) => l.sku === 'sample')) first.carts.add(cart.id, 'sample', 1);
    },
  };
  const first = setup([trackedSample, { name: 'audit', changed: (cart: any) => void auditSeen.push(show(cart)) }]);
  first.carts.open('c1');
  first.carts.add('c1', 'chair', 1);
  assert.deepEqual(sampleSeen, ['chair 1x6000, no coupon, 6000']);
  assert.deepEqual(auditSeen, ['chair 1x6000, sample 1x0, no coupon, 6000']);

  // Dropping a minGoods coupon raises total above 5000; audit still runs only once.
  first.coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6500 });
  first.carts.remove('c1', 'chair');
  first.carts.remove('c1', 'sample');
  first.carts.open('c2');
  first.carts.add('c2', 'pen', 2);
  first.carts.add('c2', 'chair', 1);
  first.carts.applyCoupon('c2', 'HALF');
  first.carts.remove('c2', 'sample');
  auditSeen.length = 0;
  first.carts.remove('c2', 'pen');
  assert.deepEqual(auditSeen, ['chair 1x6000, sample 1x0, no coupon, 6000']);

  // Audit before freeSample sees the state before and after freeSample, while freeSample runs once.
  const revAudit: string[] = [];
  const revSample: string[] = [];
  const second = setup([
    { name: 'audit', changed: (cart: any) => void revAudit.push(show(cart)) },
    {
      name: 'sample',
      changed(cart: any) {
        revSample.push(show(cart));
        if (cart.total >= 5000 && !cart.lines.some((l: any) => l.sku === 'sample')) second.carts.add(cart.id, 'sample', 1);
      },
    },
  ]);
  second.carts.open('c1');
  second.carts.add('c1', 'chair', 1);
  assert.deepEqual(revAudit, ['chair 1x6000, no coupon, 6000', 'chair 1x6000, sample 1x0, no coupon, 6000']);
  assert.deepEqual(revSample, ['chair 1x6000, no coupon, 6000']);

  // Multi-plugin chain across passes: p1 -> p2 -> p1 -> settle, all undone in one step.
  const p1Seen: string[] = [];
  const p2Seen: string[] = [];
  const p3Seen: string[] = [];
  const chain = setup([
    {
      name: 'p1',
      changed(cart: any) {
        p1Seen.push(cart.lines.map((l: any) => l.sku).join(','));
        const has = (sku: string) => cart.lines.some((l: any) => l.sku === sku);
        if (has('chair') && !has('sample')) chain.carts.add(cart.id, 'sample', 1);
        if (has('box') && !has('ribbon')) chain.carts.add(cart.id, 'ribbon', 1);
      },
    },
    {
      name: 'p2',
      changed(cart: any) {
        p2Seen.push(cart.lines.map((l: any) => l.sku).join(','));
        const has = (sku: string) => cart.lines.some((l: any) => l.sku === sku);
        if (has('sample') && !has('box')) chain.carts.add(cart.id, 'box', 1);
      },
    },
    { name: 'p3', changed: (cart: any) => void p3Seen.push(cart.lines.map((l: any) => l.sku).join(',')) },
  ]);
  chain.prices.set('box', 0);
  chain.prices.set('ribbon', 0);
  chain.carts.open('c1');
  chain.carts.add('c1', 'chair', 1);
  assert.deepEqual(p1Seen, ['chair', 'chair,sample,box']);
  assert.deepEqual(p2Seen, ['chair,sample', 'chair,sample,box,ribbon']);
  assert.deepEqual(p3Seen, ['chair,sample,box', 'chair,sample,box,ribbon']);
  chain.carts.undo('c1');
  assert.equal(look(chain.carts), 'no coupon, 0');

  // Changing only an optional coupon rule (same code and percent) triggers pass 2 for earlier plugins.
  let ruleP1 = 0;
  let ruleP2 = 0;
  let tightened = false;
  const rules = setup([
    { name: 'p1', changed: () => void (ruleP1 += 1) },
    {
      name: 'p2',
      changed(cart: any) {
        ruleP2 += 1;
        if (!tightened && cart.coupon?.code === 'HALF') {
          tightened = true;
          rules.coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6000 });
          rules.carts.applyCoupon(cart.id, 'HALF');
        }
      },
    },
  ]);
  rules.coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 5000 });
  rules.carts.open('c1');
  rules.carts.add('c1', 'chair', 1);
  ruleP1 = 0;
  ruleP2 = 0;
  rules.carts.applyCoupon('c1', 'HALF');
  assert.deepEqual([ruleP1, ruleP2], [2, 1]);
});

test('plugins that keep changing the cart stop after ten passes', () => {
  let active = true;
  let adds = 0;
  let removes = 0;
  const { carts } = setup([
    {
      name: 'adder',
      changed(cart: any) {
        if (!active) return;
        adds += 1;
        if (adds >= 50) throw new Error('plugin loop did not stop');
        if (!cart.lines.some((l: any) => l.sku === 'pen')) carts.add(cart.id, 'pen', 1);
      },
    },
    {
      name: 'remover',
      changed(cart: any) {
        if (!active) return;
        removes += 1;
        if (cart.lines.some((l: any) => l.sku === 'pen')) carts.remove(cart.id, 'pen');
      },
    },
  ]);
  carts.open('c1');
  assert.throws(() => carts.add('c1', 'mug', 1, 'r-loop'));
  assert.deepEqual([adds, removes], [10, 10]);
  assert.equal(look(carts), 'mug 1x1200, no coupon, 1200');

  // The request id is used, so retrying does nothing and does not run the plugins again.
  carts.add('c1', 'mug', 1, 'r-loop');
  assert.deepEqual([adds, removes], [10, 10]);

  // After the error, subsequent calls are normal steps and undo clears the whole failed call in one step.
  active = false;
  carts.add('c1', 'cap', 1);
  carts.undo('c1');
  assert.equal(look(carts), 'mug 1x1200, no coupon, 1200');
  carts.undo('c1');
  assert.equal(look(carts), 'no coupon, 0');

  // When a plugin throws mid-pass, later plugins are skipped while earlier changes and request id stay.
  let thirdCalled = false;
  const mid = setup([
    freeSample(),
    {
      name: 'boom',
      changed() {
        throw new Error('boom');
      },
    },
    { name: 'third', changed: () => void (thirdCalled = true) },
  ]).carts;
  mid.open('c1');
  assert.throws(() => mid.add('c1', 'chair', 1, 'r-mid'), /boom/);
  assert.equal(thirdCalled, false);
  assert.equal(look(mid), 'chair 1x6000, sample 1x0, no coupon, 6000');
  mid.add('c1', 'chair', 1, 'r-mid');
  assert.equal(look(mid), 'chair 1x6000, sample 1x0, no coupon, 6000');
});

test('loading an open cart replaces it in place without reattaching', () => {
  const handles: any[] = [];
  const p1Attached: string[] = [];
  const p2Attached: string[] = [];
  const p3Attached: string[] = [];
  let changedCalls = 0;
  const p1 = {
    name: 'p1',
    attach(cart: any) {
      handles.push(cart);
      p1Attached.push(show(cart));
    },
    changed: () => void (changedCalls += 1),
  };
  const { carts } = setup([p1]);
  handles.push(carts.open('c1'), carts.add('c1', 'mug', 1, 'r1'));
  carts.add('c1', 'pen', 1);
  const snapshotBefore = look(carts);
  assert.equal(snapshotBefore, 'mug 1x1200, pen 1x250, no coupon, 1450');

  const other = setup().carts;
  other.open('c1');
  other.add('c1', 'cap', 2, 'r2');
  other.signIn('c1', 'ann');
  const saved = other.save('c1');
  const otherEvents = plain(other.events('c1'));

  const p2 = {
    name: 'p2',
    attach(cart: any) {
      handles.push(cart);
      p2Attached.push(show(cart));
    },
    changed: () => void (changedCalls += 1),
  };
  carts.use(p2);
  changedCalls = 0;
  handles.push(carts.load(saved));

  assert.equal(p1Attached.length, 1);
  assert.deepEqual(p2Attached, ['cap 2x900, no coupon, 1800']);
  assert.equal(changedCalls, 0);
  assert.deepEqual(plain(carts.events('c1')).slice(0, otherEvents.length), otherEvents);
  for (const h of handles) assert.deepEqual([h.customer, show(h)], ['ann', 'cap 2x900, no coupon, 1800']);

  // r2 from the loaded cart is used; r1 from the replaced open cart is free again.
  carts.add('c1', 'pen', 1, 'r2');
  assert.equal(look(carts), 'cap 2x900, no coupon, 1800');
  carts.add('c1', 'pen', 1, 'r1');
  for (const h of handles) assert.equal(show(h), 'cap 2x900, pen 1x250, no coupon, 2050');

  // Invalid text or missing price for an unknown item leaves the open cart untouched.
  const p3 = {
    name: 'p3',
    attach(cart: any) {
      p3Attached.push(show(cart));
    },
  };
  carts.use(p3);
  assert.throws(() => carts.load('{not json'));
  assert.throws(() => carts.load('{"id":"c1","lines":[{"sku":"ghost","qty":1}]}'));
  assert.deepEqual(p3Attached, []);
  assert.equal(look(carts), 'cap 2x900, pen 1x250, no coupon, 2050');

  // Reloading from an old-format text also updates existing handles and attaches only p3 without calling changed.
  const oldSameId = JSON.stringify({ ...JSON.parse(OLD_TEXT), id: 'c1' });
  changedCalls = 0;
  carts.load(oldSameId);
  assert.equal(p1Attached.length, 1);
  assert.equal(p2Attached.length, 1);
  assert.equal(changedCalls, 0);
  assert.deepEqual(p3Attached, ['chair 1x5500, sample 1x0, TEN 15%, 4675']);
  for (const h of handles) assert.equal(show(h), 'chair 1x5500, sample 1x0, TEN 15%, 4675');
});

test('a locked price expires after 24 hours on add or reorder', () => {
  const { carts, prices, coupons, time } = setup([freeSample()]);
  time.now = 0;
  carts.open('c1');
  carts.add('c1', 'mug', 1); // lockedAt = 0, price = 1200
  assert.equal('lockedAt' in carts.open('c1').lines[0], false);
  assert.equal('lockedAt' in rebuildCart(plain(carts.events('c1'))).lines[0], false);

  // Strictly before 24h: keeps locked price even when removed from prices, and does NOT extend lockedAt.
  time.now = DAY - 1;
  prices.delete('mug');
  carts.add('c1', 'mug', 1, 'r-early');
  assert.equal(look(carts), 'mug 2x1200, no coupon, 2400');

  // At 24h: setQuantity does NOT refresh or consult prices; add refuses when missing from prices.
  time.now = DAY;
  carts.setQuantity('c1', 'mug', 3);
  assert.equal(look(carts), 'mug 3x1200, no coupon, 3600');
  assert.throws(() => carts.add('c1', 'mug', 1, 'r-miss'));
  assert.equal(look(carts), 'mug 3x1200, no coupon, 3600');
  // Retrying an earlier used request id after 24h does nothing and is never refused.
  carts.add('c1', 'mug', 1, 'r-early');
  assert.equal(look(carts), 'mug 3x1200, no coupon, 3600');

  // Same price at 24h still resets lockedAt to 24h (so at 25h a new price does NOT apply).
  prices.set('mug', 1200);
  carts.add('c1', 'mug', 1, 'r-miss');
  assert.equal(look(carts), 'mug 4x1200, no coupon, 4800');
  time.now = DAY + 60_000;
  prices.set('mug', 1800);
  carts.add('c1', 'mug', 1);
  assert.equal(look(carts), 'mug 5x1200, sample 1x0, no coupon, 6000');

  // Undo past the 24h refresh restores the original lockedAt (0), so adding at 24h+1m refreshes to 1800.
  carts.undo('c1');
  carts.undo('c1');
  assert.equal(look(carts), 'mug 3x1200, no coupon, 3600');
  // Refused reorder leaves price and lockedAt untouched.
  assert.throws(() => carts.reorder('c1', [{ sku: 'mug', qty: 1 }, { sku: 'ghost', qty: 1 }], 'r-bad'));
  assert.equal(look(carts), 'mug 3x1200, no coupon, 3600');
  // Reorder with duplicate SKUs refreshes the whole line once.
  carts.reorder('c1', [{ sku: 'mug', qty: 1 }, { sku: 'mug', qty: 1 }], 'r-bad');
  assert.equal(look(carts), 'mug 5x1800, sample 1x0, no coupon, 9000');

  // Save/load keeps lockedAt; undo of remove restores original lockedAt, whereas fresh add resets it.
  const s = setup();
  s.time.now = 0;
  s.carts.open('c2');
  s.carts.add('c2', 'pen', 1); // lockedAt = 0, price = 250
  s.time.now = DAY - 10_000;
  s.carts.remove('c2', 'pen');
  s.carts.undo('c2'); // restored with lockedAt = 0
  const saved = s.carts.save('c2');
  const s2 = setup();
  s2.time.now = DAY;
  s2.prices.set('pen', 400);
  s2.carts.load(saved);
  s2.carts.add('c2', 'pen', 1);
  assert.equal(look(s2.carts, 'c2'), 'pen 2x400, no coupon, 800');
  // Fresh add after remove gets lockedAt = DAY - 10_000.
  s.carts.remove('c2', 'pen');
  s.prices.set('pen', 300);
  s.carts.add('c2', 'pen', 1);
  s.time.now = DAY;
  s.prices.set('pen', 500);
  s.carts.add('c2', 'pen', 1);
  assert.equal(look(s.carts, 'c2'), 'pen 2x300, no coupon, 600');

  // Refreshing a line downward drops a minGoods coupon and lets freeSample return.
  const d = setup([freeSample()]);
  d.time.now = 0;
  d.coupons.set('HALF', { code: 'HALF', percent: 50, minGoods: 6000 });
  d.carts.open('c3');
  d.carts.add('c3', 'chair', 1); // 6000
  d.carts.applyCoupon('c3', 'HALF'); // total 3000, sample removed
  d.time.now = DAY;
  d.prices.set('chair', 2500);
  d.carts.add('c3', 'chair', 1); // 2 x 2500 = 5000 < 6000 -> HALF drops -> total 5000 -> sample added
  assert.equal(look(d.carts, 'c3'), 'chair 2x2500, sample 1x0, no coupon, 5000');
  d.carts.undo('c3'); // chair 1x6000 (lockedAt = 0) + HALF (minGoods 6000)
  assert.equal(look(d.carts, 'c3'), 'chair 1x6000, HALF 50%, 3000');
  d.carts.reorder('c3', [{ sku: 'chair', qty: 1 }]); // downward refresh via reorder also drops HALF
  assert.equal(look(d.carts, 'c3'), 'chair 2x2500, sample 1x0, no coupon, 5000');
  d.carts.undo('c3');
  assert.equal(look(d.carts, 'c3'), 'chair 1x6000, HALF 50%, 3000');
  d.prices.set('chair', 4000);
  d.carts.add('c3', 'chair', 1); // still expired -> 2 x 4000 = 8000 >= 6000 -> HALF stays, total 4000
  assert.equal(look(d.carts, 'c3'), 'chair 2x4000, HALF 50%, 4000');

  // Legacy text: priced lines use savedAt (including 0) or load time; unpriced lines use load time.
  const leg = setup();
  const HALF_DAY = DAY / 2;
  leg.time.now = HALF_DAY;
  leg.prices.set('mug', 1200);
  const old = JSON.stringify({
    id: 'c4',
    lines: [{ sku: 'chair', qty: 1, price: 5000 }, { sku: 'mug', qty: 1 }],
    undo: [{ lines: [{ sku: 'pen', qty: 1, price: 200 }, { sku: 'cap', qty: 1 }] }],
    savedAt: 0,
  });
  leg.carts.load(old);
  const legSaved = leg.carts.save('c4');
  const legReloaded = setup();
  legReloaded.time.now = HALF_DAY + 1000;
  legReloaded.carts.load(legSaved);
  for (const env of [leg, legReloaded]) {
    env.time.now = DAY;
    env.prices.set('chair', 7000);
    env.prices.set('mug', 1900);
    env.prices.set('pen', 350);
    env.prices.set('cap', 1100);
    // chair lockedAt = 0 (expired -> 7000); mug lockedAt = HALF_DAY (not expired -> 1200).
    env.carts.add('c4', 'chair', 1);
    env.carts.add('c4', 'mug', 1);
    assert.equal(look(env.carts, 'c4'), 'chair 2x7000, mug 2x1200, no coupon, 16400');
    // Undo into legacy undo step: pen lockedAt = 0 (expired -> 350); cap lockedAt = HALF_DAY (not expired -> 900).
    env.carts.undo('c4');
    env.carts.undo('c4');
    env.carts.undo('c4');
    env.carts.add('c4', 'pen', 1);
    env.carts.add('c4', 'cap', 1);
    assert.equal(look(env.carts, 'c4'), 'pen 2x350, cap 2x900, no coupon, 2500');
    // At DAY + HALF_DAY, cap expires too.
    env.time.now = DAY + HALF_DAY;
    env.carts.add('c4', 'cap', 1);
    assert.equal(look(env.carts, 'c4'), 'pen 2x350, cap 3x1100, no coupon, 4000');
  }
  // Missing savedAt uses load time for priced lines.
  const noSaved = setup();
  noSaved.time.now = HALF_DAY;
  noSaved.carts.load(JSON.stringify({ id: 'c5', lines: [{ sku: 'mug', qty: 1, price: 1000 }] }));
  noSaved.time.now = DAY;
  noSaved.prices.set('mug', 1500);
  noSaved.carts.add('c5', 'mug', 1);
  assert.equal(look(noSaved.carts, 'c5'), 'mug 2x1000, no coupon, 2000');
  void coupons;
});

test('a coupon can restrict items and cap the discount', () => {
  let changes = 0;
  const { carts, prices, coupons, time } = setup([{ name: 'count', changed: () => void (changes += 1) }]);
  const skus = ['mug', 'mug'];
  coupons.set('MUG50', { code: 'MUG50', percent: 50, skus, minGoods: 2400, maxDiscount: 1000 });
  time.now = 0;
  carts.open('c1');
  carts.add('c1', 'chair', 1); // 6000 (not eligible)
  carts.add('c1', 'mug', 1); // 1200 (eligible < 2400)
  assert.throws(() => carts.applyCoupon('c1', 'MUG50', 'r1'));

  carts.add('c1', 'mug', 1); // 2400 eligible
  carts.applyCoupon('c1', 'MUG50', 'r1');
  // 50% of 2400 = 1200, capped at 1000 -> total = 8400 - 1000 = 7400.
  assert.equal(look(carts), 'chair 1x6000, mug 2x1200, MUG50 50%, 7400');
  const liveCoupon = carts.open('c1').coupon;
  assert.deepEqual(Object.keys(liveCoupon), ['code', 'percent']);
  assert.deepEqual(Object.keys(rebuildCart(plain(carts.events('c1'))).coupon), ['code', 'percent']);

  // Mutating the skus array in the coupons map does not alter the applied coupon.
  skus.push('chair');
  coupons.get('MUG50')!.maxDiscount = 9999;
  carts.setQuantity('c1', 'mug', 1); // eligible 1200 < 2400 -> drops MUG50 even though chair is 6000
  assert.equal(look(carts), 'chair 1x6000, mug 1x1200, no coupon, 7200');
  carts.undo('c1'); // restores MUG50 with skus: ['mug'], minGoods: 2400, maxDiscount: 1000
  assert.equal(look(carts), 'chair 1x6000, mug 2x1200, MUG50 50%, 7400');

  // Re-entering with duplicate SKUs or different order is a no-op.
  coupons.set('MUG50', { code: 'MUG50', percent: 50, skus: ['mug'], minGoods: 2400, maxDiscount: 1000 });
  changes = 0;
  carts.applyCoupon('c1', 'MUG50');
  assert.equal(changes, 0);
  coupons.set('BOTH', { code: 'BOTH', percent: 10, skus: ['pen', 'mug'] });
  carts.applyCoupon('c1', 'BOTH');
  coupons.set('BOTH', { code: 'BOTH', percent: 10, skus: ['mug', 'pen', 'mug'] });
  changes = 0;
  carts.applyCoupon('c1', 'BOTH');
  assert.equal(changes, 0);

  // skus: [] matches no lines (distinct from omitted), and maxDiscount: 0 caps at 0 (distinct from omitted).
  coupons.set('NONE_MIN', { code: 'NONE_MIN', percent: 50, skus: [], minGoods: 1 });
  assert.throws(() => carts.applyCoupon('c1', 'NONE_MIN'));
  coupons.set('NONE', { code: 'NONE', percent: 50, skus: [] });
  carts.applyCoupon('c1', 'NONE');
  assert.equal(look(carts), 'chair 1x6000, mug 2x1200, NONE 50%, 8400');
  coupons.set('NONE', { code: 'NONE', percent: 50 }); // omitted matches all lines
  changes = 0;
  carts.applyCoupon('c1', 'NONE');
  assert.equal(changes, 1);
  assert.equal(look(carts), 'chair 1x6000, mug 2x1200, NONE 50%, 4200');
  coupons.set('NONE', { code: 'NONE', percent: 50, maxDiscount: 0 });
  changes = 0;
  carts.applyCoupon('c1', 'NONE');
  assert.equal(changes, 1);
  assert.equal(look(carts), 'chair 1x6000, mug 2x1200, NONE 50%, 8400');

  // Refreshing an eligible line downward at 24h drops a skus-restricted coupon even after save/load.
  const copy = setup();
  copy.time.now = DAY;
  copy.prices.set('mug', 500);
  carts.setQuantity('c1', 'mug', 1);
  coupons.set('MUG50', { code: 'MUG50', percent: 50, skus: ['mug'], minGoods: 1200 });
  carts.applyCoupon('c1', 'MUG50');
  copy.carts.load(carts.save('c1'));
  copy.carts.add('c1', 'mug', 1); // 2 x 500 = 1000 < 1200 (even though chair 6000 + mug 1000 = 7000)
  assert.equal(look(copy.carts), 'chair 1x6000, mug 2x500, no coupon, 7000');
  void prices;
});

test('a cart holds at most 35 paid pieces while free items do not count', () => {
  const { carts, prices, time } = setup([freeSample()]);
  prices.set('promo', 0);
  time.now = 0;
  carts.open('c1');
  carts.add('c1', 'mug', 20);
  carts.add('c1', 'pen', 15); // 35 paid pieces; freeSample adds 1 free sample (36 total, 35 paid)
  assert.equal(look(carts), 'mug 20x1200, sample 1x0, pen 15x250, no coupon, 27750');
  assert.throws(() => carts.add('c1', 'cap', 1, 'r-over'));
  // Free items do not count toward 35, even when their catalog price later becomes positive.
  carts.add('c1', 'promo', 15);
  assert.throws(() => carts.add('c1', 'promo', 6)); // still capped at 20 per item
  time.now = 1000;
  prices.set('promo', 500);
  carts.add('c1', 'promo', 5); // still locked at 0 -> 20 free pieces
  assert.equal(look(carts), 'mug 20x1200, sample 1x0, pen 15x250, promo 20x0, no coupon, 27750');

  // At 24h, refreshing promo from 0 to 500 pushes paid total above 35 -> refused without changing promo.
  const b = setup();
  b.prices.set('promo', 0);
  b.time.now = 0;
  b.carts.open('c2');
  b.carts.add('c2', 'mug', 15);
  b.carts.add('c2', 'pen', 10); // 25 paid
  b.carts.add('c2', 'promo', 15); // 15 free
  b.time.now = DAY;
  b.prices.set('promo', 500);
  assert.throws(() => b.carts.add('c2', 'promo', 1, 'r-p')); // 25 + 16 = 41 > 35
  assert.throws(() => b.carts.reorder('c2', [{ sku: 'promo', qty: 1 }], 'r-p-ro'));
  assert.equal(look(b.carts, 'c2'), 'mug 15x1200, pen 10x250, promo 15x0, no coupon, 20500');
  b.prices.set('promo', 0);
  b.carts.add('c2', 'promo', 1, 'r-p');
  assert.equal(look(b.carts, 'c2'), 'mug 15x1200, pen 10x250, promo 16x0, no coupon, 20500');

  // Reorder and setQuantity crossing from <= 35 to > 35 paid pieces are refused without using requestId.
  const u = setup();
  u.carts.open('c5');
  u.carts.add('c5', 'mug', 20);
  u.carts.add('c5', 'pen', 10);
  u.carts.add('c5', 'cap', 4); // 34 paid pieces
  assert.throws(() => u.carts.setQuantity('c5', 'pen', 12, 'r-sq-over')); // 34 -> 36
  assert.equal(look(u.carts, 'c5'), 'mug 20x1200, pen 10x250, cap 4x900, no coupon, 30100');
  assert.throws(() => u.carts.reorder('c5', [{ sku: 'cap', qty: 1 }, { sku: 'pen', qty: 1 }], 'r-ro-over')); // 34 -> 36
  assert.equal(look(u.carts, 'c5'), 'mug 20x1200, pen 10x250, cap 4x900, no coupon, 30100');
  u.carts.reorder('c5', [{ sku: 'cap', qty: 1 }], 'r-ro-over'); // 35 paid pieces; r-ro-over stayed unused
  assert.equal(look(u.carts, 'c5'), 'mug 20x1200, pen 10x250, cap 5x900, no coupon, 31000');
  assert.throws(() => u.carts.setQuantity('c5', 'pen', 11, 'r-sq-over')); // 35 -> 36
  u.carts.setQuantity('c5', 'cap', 4);
  u.carts.setQuantity('c5', 'pen', 11, 'r-sq-over'); // 35 paid pieces; r-sq-over stayed unused
  assert.equal(look(u.carts, 'c5'), 'mug 20x1200, pen 11x250, cap 4x900, no coupon, 30350');

  // At 24h, refreshing mug from 1200 to 0 frees 15 paid slots; reorder checks the final cart in either order.
  for (const order of [
    [{ sku: 'cap', qty: 15 }, { sku: 'mug', qty: 1 }],
    [{ sku: 'mug', qty: 1 }, { sku: 'cap', qty: 15 }],
  ]) {
    const r = setup();
    r.time.now = 0;
    r.carts.open('c3');
    r.carts.add('c3', 'mug', 15); // 15 paid
    r.carts.add('c3', 'pen', 15); // 30 paid
    r.carts.add('c3', 'cap', 5); // 35 paid
    r.time.now = DAY;
    r.prices.set('mug', 0);
    r.carts.reorder('c3', order); // mug 16x0 + pen 15 + cap 20 = 35 paid
    assert.equal(look(r.carts, 'c3'), 'mug 16x0, pen 15x250, cap 20x900, no coupon, 21750');
  }

  // Legacy cart over 35 paid pieces allows non-increasing changes and free items, refuses increases.
  const leg = setup();
  leg.prices.set('promo', 500);
  leg.time.now = DAY;
  leg.carts.load(
    JSON.stringify({
      id: 'c4',
      lines: [
        { sku: 'mug', qty: 30, price: 1000 },
        { sku: 'pen', qty: 10, price: 250 },
        { sku: 'promo', qty: 5, price: 0 },
      ],
      undo: [{ lines: [], coupon: null }],
      requests: [],
      savedAt: 0,
    }),
  );
  assert.throws(() => leg.carts.add('c4', 'cap', 1));
  assert.throws(() => leg.carts.setQuantity('c4', 'pen', 11));
  assert.throws(() => leg.carts.add('c4', 'promo', 1)); // refreshes promo 0 -> 500, paid 40 -> 46
  assert.throws(() => leg.carts.setQuantity('c4', 'mug', 21)); // per-item limit still applies
  leg.carts.add('c4', 'sample', 2); // free
  leg.carts.setQuantity('c4', 'promo', 10); // setQuantity does not refresh; still free, paid stays 40
  leg.carts.setQuantity('c4', 'pen', 10, 'r-noop'); // unchanged paid total -> allowed no-op
  leg.carts.setQuantity('c4', 'mug', 20); // lowers paid from 40 to 30
  assert.equal(look(leg.carts, 'c4'), 'mug 20x1000, pen 10x250, promo 10x0, sample 2x0, no coupon, 22500');
  leg.carts.undo('c4'); // undo back to 40 paid pieces is allowed
  assert.equal(look(leg.carts, 'c4'), 'mug 30x1000, pen 10x250, promo 10x0, sample 2x0, no coupon, 32500');
});

test('a coupon expires at its timestamp on the next real change', () => {
  let changes = 0;
  const { carts, coupons, time } = setup([freeSample(), { name: 'count', changed: () => void (changes += 1) }]);
  time.now = 0;
  coupons.set('ZERO', { code: 'ZERO', percent: 10, expiresAt: 0 });
  coupons.set('FLASH', { code: 'FLASH', percent: 50, expiresAt: 1000 });
  carts.open('c1');
  carts.add('c1', 'chair', 1);
  carts.applyCoupon('c1', 'TEN');
  // expiresAt: 0 is already expired at t = 0; refused without disturbing TEN or using request id.
  assert.throws(() => carts.applyCoupon('c1', 'ZERO', 'r-z'));
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, TEN 10%, 5400');
  coupons.set('ZERO', { code: 'ZERO', percent: 15, expiresAt: 100 });
  carts.applyCoupon('c1', 'ZERO', 'r-z');
  assert.equal(look(carts), 'chair 1x6000, sample 1x0, ZERO 15%, 5100');

  // Accepted at expiresAt - 1, hides expiresAt on cart, ignores later map mutation.
  time.now = 999;
  carts.applyCoupon('c1', 'FLASH');
  assert.equal(look(carts), 'chair 1x6000, FLASH 50%, 3000');
  assert.deepEqual(Object.keys(carts.open('c1').coupon), ['code', 'percent']);
  assert.deepEqual(Object.keys(rebuildCart(plain(carts.events('c1'))).coupon), ['code', 'percent']);
  coupons.get('FLASH')!.expiresAt = 5000;

  // At t = 1000, no-ops, signIn, save and load do NOT drop the expired coupon.
  time.now = 1000;
  changes = 0;
  carts.setQuantity('c1', 'chair', 1, 'r-noop');
  carts.remove('c1', 'missing');
  carts.reorder('c1', []);
  carts.signIn('c1', 'ann');
  assert.equal(changes, 0);
  // A real line change (add, setQuantity with qty > 0, or non-empty reorder) at t = 1000 drops FLASH.
  const savedFlash = carts.save('c1');
  const later = setup([freeSample()]);
  later.time.now = 1000;
  later.carts.load(savedFlash);
  assert.equal(look(later.carts), 'chair 1x6000, FLASH 50%, 3000');

  later.carts.add('c1', 'pen', 1);
  assert.equal(look(later.carts), 'chair 1x6000, pen 1x250, sample 1x0, no coupon, 6250');

  const sq = setup();
  sq.time.now = 1000;
  sq.carts.load(savedFlash);
  sq.carts.setQuantity('c1', 'chair', 2);
  assert.equal(look(sq.carts), 'chair 2x6000, no coupon, 12000');

  const ro = setup([freeSample()]);
  ro.time.now = 1000;
  ro.carts.load(savedFlash);
  ro.carts.reorder('c1', [{ sku: 'pen', qty: 1 }]);
  assert.equal(look(ro.carts), 'chair 1x6000, pen 1x250, sample 1x0, no coupon, 6250');

  // Re-entering with a later expiresAt (or removing expiresAt) counts as a change.
  time.now = 1000;
  changes = 0;
  carts.applyCoupon('c1', 'FLASH'); // map now has expiresAt = 5000 > 1000
  assert.equal(changes, 1);
  coupons.set('FLASH', { code: 'FLASH', percent: 50 }); // removed expiresAt
  changes = 0;
  carts.applyCoupon('c1', 'FLASH');
  assert.equal(changes, 1);
  time.now = 9999;
  carts.add('c1', 'pen', 1);
  assert.equal(look(carts), 'chair 1x6000, pen 1x250, FLASH 50%, 3125');
});

test('undo drops expired coupons and skips steps that end unchanged', () => {
  const { carts, coupons, time } = setup();
  time.now = 0;
  coupons.set('F1', { code: 'F1', percent: 10, expiresAt: 1000 });
  coupons.set('F2', { code: 'F2', percent: 20, expiresAt: 1000 });
  carts.open('c1');
  carts.add('c1', 'mug', 1);
  carts.applyCoupon('c1', 'F1');
  carts.applyCoupon('c1', 'F2');
  time.now = 1000;
  carts.add('c1', 'pen', 1); // drops expired F2 -> [mug, pen]
  assert.equal(look(carts), 'mug 1x1200, pen 1x250, no coupon, 1450');

  const reloaded = setup();
  reloaded.time.now = 1000;
  reloaded.carts.load(carts.save('c1'));
  for (const each of [carts, reloaded.carts]) {
    each.undo('c1'); // restores [mug, F2], drops expired F2 -> [mug]
    assert.equal(look(each), 'mug 1x1200, no coupon, 1200');
    each.undo('c1'); // [mug, F1] -> [mug] (skip), [mug] (skip) -> []
    assert.equal(look(each), 'no coupon, 0');
  }

  // When no remaining step differs after dropping expired coupons, undo is a no-op, skips changed, and uses id.
  let changes = 0;
  const old = setup([{ name: 'count', changed: () => void (changes += 1) }]);
  old.time.now = 0;
  old.coupons.set('F1', { code: 'F1', percent: 10, expiresAt: 1000 });
  old.carts.load(JSON.stringify({ id: 'c2', lines: [{ sku: 'mug', qty: 1, price: 1200 }], undo: [], savedAt: 0 }));
  old.carts.applyCoupon('c2', 'F1');
  old.time.now = 1000;
  old.carts.add('c2', 'pen', 1); // drops F1 -> [mug, pen]
  old.carts.undo('c2'); // restores [mug, F1], drops F1 -> [mug]
  changes = 0;
  old.carts.undo('c2', 'r-u'); // only step left is [mug] -> no-op
  assert.equal(changes, 0);
  assert.equal(look(old.carts, 'c2'), 'mug 1x1200, no coupon, 1200');
  old.carts.add('c2', 'cap', 1);
  old.carts.undo('c2', 'r-u'); // id was used -> ignored
  assert.equal(look(old.carts, 'c2'), 'mug 1x1200, cap 1x900, no coupon, 2100');

  // With freeSample: remove('sample') at t >= expiresAt drops expired coupon (so it IS a change),
  // and undo at t >= expiresAt skips past the expired-coupon step to undo chair.
  const fs = setup([freeSample()]);
  fs.time.now = 0;
  fs.coupons.set('TEN5', { code: 'TEN5', percent: 5, expiresAt: 1000 });
  fs.carts.open('c3');
  fs.carts.add('c3', 'chair', 1); // [chair, sample]
  fs.carts.applyCoupon('c3', 'TEN5'); // total 5700 >= 5000, sample stays
  fs.time.now = 1000;
  fs.carts.remove('c3', 'sample'); // drops TEN5, freeSample adds sample back -> [chair, sample]
  assert.equal(look(fs.carts, 'c3'), 'chair 1x6000, sample 1x0, no coupon, 6000');
  fs.carts.undo('c3'); // [chair, sample, TEN5] -> [chair, sample] (skip), [chair, sample] (skip) -> []
  assert.equal(look(fs.carts, 'c3'), 'no coupon, 0');

  // Undo at at = expiresAt - 1 keeps an unexpired timed coupon with its expiresAt intact.
  const keep = setup();
  keep.time.now = 0;
  keep.coupons.set('F1', { code: 'F1', percent: 10, expiresAt: 1000 });
  keep.coupons.set('F2', { code: 'F2', percent: 20, expiresAt: 500 });
  keep.carts.open('c4');
  keep.carts.add('c4', 'mug', 1);
  keep.carts.applyCoupon('c4', 'F1');
  keep.carts.applyCoupon('c4', 'F2');
  keep.time.now = 500;
  keep.carts.add('c4', 'pen', 1); // drops expired F2 -> [mug, pen]
  keep.time.now = 999;
  keep.carts.undo('c4'); // [mug, F2] expires -> [mug]
  assert.equal(look(keep.carts, 'c4'), 'mug 1x1200, no coupon, 1200');
  keep.carts.undo('c4'); // [mug, F1] is still valid at 999 -> restored
  assert.equal(look(keep.carts, 'c4'), 'mug 1x1200, F1 10%, 1080');
  keep.carts.add('c4', 'pen', 1); // still valid at 999
  assert.equal(look(keep.carts, 'c4'), 'mug 1x1200, pen 1x250, F1 10%, 1305');
  keep.time.now = 1000;
  keep.carts.add('c4', 'cap', 1); // expires at 1000 -> F1 drops
  assert.equal(look(keep.carts, 'c4'), 'mug 1x1200, pen 1x250, cap 1x900, no coupon, 2350');

  // A step differing only in an optional coupon rule (same code and percent) is not skipped.
  let ruleChanges = 0;
  const ruleUndo = setup([{ name: 'count', changed: () => void (ruleChanges += 1) }]);
  ruleUndo.coupons.set('M', { code: 'M', percent: 10, minGoods: 6000 });
  ruleUndo.carts.load(
    JSON.stringify({
      id: 'c5',
      lines: [{ sku: 'chair', qty: 1, price: 6000 }],
      coupon: { code: 'M', percent: 10 },
      undo: [],
      savedAt: 0,
    }),
  );
  ruleUndo.carts.applyCoupon('c5', 'M');
  ruleChanges = 0;
  ruleUndo.carts.undo('c5');
  assert.equal(ruleChanges, 1);
  ruleUndo.carts.add('c5', 'mug', 1);
  ruleUndo.carts.remove('c5', 'chair'); // goods 1200 < 6000 -> M stays because minGoods was reverted
  assert.equal(look(ruleUndo.carts, 'c5'), 'mug 1x1200, M 10%, 1080');
});
