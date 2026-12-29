import assert from 'node:assert/strict';
import test from 'node:test';
import { Limiter } from '../src/limiter.ts';

function setup(limit = 5, windowMs = 1000) {
  const time = { now: 10_300 };
  return { time, limiter: new Limiter({ limit, windowMs, clock: () => time.now }) };
}

test('allows up to exactly the limit and reports what is left', () => {
  const { limiter } = setup(3);
  assert.deepEqual(limiter.take('a'), { allowed: true, remaining: 2, retryAfterMs: 0 });
  assert.deepEqual(limiter.take('a', 2), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.equal(limiter.take('a').allowed, false);
});

test('a request that does not fit is refused as a whole', () => {
  const { limiter } = setup(3);
  limiter.take('a', 2);
  const refused = limiter.take('a', 2);
  assert.equal(refused.allowed, false);
  assert.equal(refused.remaining, 1);
  assert.equal(limiter.take('a', 1).allowed, true);
});

test('units run out exactly at the end of the window', () => {
  const { limiter, time } = setup(1);
  limiter.take('a');
  time.now += 999;
  assert.deepEqual(limiter.take('a'), { allowed: false, remaining: 0, retryAfterMs: 1 });
  assert.equal(limiter.peek('a'), 0);
  time.now += 1;
  assert.equal(limiter.peek('a'), 1);
  assert.equal(limiter.take('a').allowed, true);
});

test('the window slides instead of starting over', () => {
  const { limiter, time } = setup(2);
  time.now = 10_900;
  limiter.take('a', 2);
  time.now = 11_100;
  assert.equal(limiter.take('a').allowed, false);
});

test('refused requests do not push the next success back', () => {
  const { limiter, time } = setup(1);
  limiter.take('a');
  for (let i = 0; i < 9; i += 1) {
    time.now += 100;
    assert.equal(limiter.take('a').allowed, false);
  }
  time.now += 100;
  assert.equal(limiter.take('a').allowed, true);
});

test('the wait covers as many earlier requests as needed and no more', () => {
  const { limiter, time } = setup(4);
  limiter.take('a');
  time.now += 100;
  limiter.take('a');
  time.now += 100;
  limiter.take('a', 2);
  time.now += 100;
  assert.equal(limiter.take('a', 1).retryAfterMs, 700);
  const wait = limiter.take('a', 2).retryAfterMs;
  assert.equal(wait, 800);
  time.now += wait - 1;
  assert.equal(limiter.take('a', 2).allowed, false);
  time.now += 1;
  assert.equal(limiter.take('a', 2).allowed, true);
});

test('bad costs throw and use nothing', () => {
  const { limiter } = setup(3);
  for (const cost of [0, -1, 1.5, NaN, 4]) {
    assert.throws(() => limiter.take('a', cost), RangeError, String(cost));
  }
  assert.equal(limiter.peek('a'), 3);
});

test('peek uses nothing and does not add the key', () => {
  const { limiter } = setup(3);
  assert.equal(limiter.peek('a'), 3);
  assert.equal(limiter.peek('a'), 3);
  assert.equal(limiter.size, 0);
});

test('keys ignore case and outer spaces, and are otherwise separate', () => {
  const { limiter } = setup(3);
  limiter.take(' Acme ');
  assert.equal(limiter.take('acme').remaining, 1);
  assert.equal(limiter.take('ACME').remaining, 0);
  assert.equal(limiter.peek(' ACME'), 0);
  assert.equal(limiter.peek('other'), 3);
  assert.equal(limiter.size, 1);
});

test('a clock that jumps back is held at the latest time seen', () => {
  const { limiter, time } = setup(1);
  limiter.take('a');
  time.now -= 500;
  assert.equal(limiter.take('a').retryAfterMs, 1000);
  time.now += 500 + 999;
  assert.equal(limiter.peek('a'), 0);
  time.now += 1;
  assert.equal(limiter.peek('a'), 1);
  time.now -= 1;
  assert.equal(limiter.peek('a'), 1);
});

test('sweep drops only keys without units and counts them', () => {
  const { limiter, time } = setup(3);
  limiter.take('a');
  time.now += 600;
  limiter.take('b');
  assert.equal(limiter.sweep(), 0);
  time.now += 400;
  assert.equal(limiter.sweep(), 1);
  assert.equal(limiter.size, 1);
  assert.equal(limiter.peek('b'), 2);
  time.now += 600;
  assert.equal(limiter.sweep(), 1);
  assert.equal(limiter.size, 0);
});
