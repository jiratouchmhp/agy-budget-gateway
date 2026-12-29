import assert from 'node:assert/strict';
import test from 'node:test';
import { Limiter } from '../src/limiter.ts';

const make = (time: { now: number }) => new Limiter({ limit: 3, windowMs: 1000, clock: () => time.now });

test('allows requests under the limit', () => {
  const limiter = make({ now: 0 });
  assert.equal(limiter.take('a').allowed, true);
});
test('refuses over the limit', () => {
  const limiter = make({ now: 0 });
  limiter.take('a', 2);
  assert.equal(limiter.take('a', 2).allowed, false);
});
test('allows again after the window', () => {
  const time = { now: 0 };
  const limiter = make(time);
  limiter.take('a', 2);
  time.now = 1001;
  assert.equal(limiter.take('a', 2).allowed, true);
});
test('keys are separate', () => {
  const limiter = make({ now: 0 });
  limiter.take('a', 2);
  assert.equal(limiter.take('b', 2).allowed, true);
});
test('bad cost throws', () => {
  const limiter = make({ now: 0 });
  assert.throws(() => limiter.take('a', 0), RangeError);
  assert.throws(() => limiter.take('a', 4), RangeError);
});
