import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Limiter } from '../src/limiter.ts';

/** `at(1500)` moves the clock to 1500 and gives you the limiter. */
function limiterWithClock(limit: number, windowMs: number): (time: number) => Limiter {
  let now = 0;
  const limiter = new Limiter({ limit, windowMs, clock: () => now });
  return (time) => {
    now = time;
    return limiter;
  };
}

const yes = (remaining: number) => ({ allowed: true, remaining, retryAfterMs: 0 });
const no = (remaining: number, retryAfterMs: number) => ({ allowed: false, remaining, retryAfterMs });

describe('take', () => {
  it('asks for one unit unless told otherwise', () => {
    const at = limiterWithClock(5, 1000);
    assert.deepEqual(at(0).take('acme'), yes(4));
    assert.deepEqual(at(0).take('acme', 3), yes(1));
  });

  it('allows a request that brings the total to exactly the limit', () => {
    assert.deepEqual(limiterWithClock(5, 1000)(0).take('acme', 5), yes(0));

    const at = limiterWithClock(5, 1000);
    at(0).take('acme', 3);
    assert.deepEqual(at(0).take('acme', 2), yes(0));
    assert.deepEqual(at(0).take('acme', 1), no(0, 1000));
  });

  it('refuses a request as a whole when only a part of it fits', () => {
    const at = limiterWithClock(5, 1000);
    at(0).take('acme', 3);
    assert.deepEqual(at(10).take('acme', 3), no(2, 990));
    assert.deepEqual(at(10).take('acme', 2), yes(0));
  });

  it('counts a unit until just before the window has passed', () => {
    const at = limiterWithClock(1, 1000);
    at(250).take('acme');
    assert.deepEqual(at(1249).take('acme'), no(0, 1));
    assert.deepEqual(at(1250).take('acme'), yes(0));
  });

  it('slides, so units run out one after the other', () => {
    const at = limiterWithClock(2, 1000);
    at(900).take('acme');
    at(950).take('acme');
    assert.deepEqual(at(1000).take('acme'), no(0, 900));
    assert.deepEqual(at(1899).take('acme'), no(0, 1));
    assert.deepEqual(at(1900).take('acme'), yes(0));
    assert.deepEqual(at(1900).take('acme'), no(0, 50));
    assert.deepEqual(at(1950).take('acme'), yes(0));
  });

  it('does not make clients wait longer when they keep asking', () => {
    const at = limiterWithClock(1, 1000);
    at(0).take('acme');
    for (let time = 100; time < 1000; time += 100) {
      assert.deepEqual(at(time).take('acme'), no(0, 1000 - time));
    }
    assert.deepEqual(at(1000).take('acme'), yes(0));
  });
});

describe('retryAfterMs', () => {
  // 3 units run out at 1000, 1 more at 1200 and the last one at 1700.
  const busy = () => {
    const at = limiterWithClock(5, 1000);
    at(0).take('acme', 3);
    at(200).take('acme', 1);
    at(700).take('acme', 1);
    return at;
  };

  for (const { cost, wait } of [
    { cost: 1, wait: 200 },
    { cost: 3, wait: 200 },
    { cost: 4, wait: 400 },
    { cost: 5, wait: 900 },
  ]) {
    it(`is ${wait} for ${cost} units, and that wait is just long enough`, () => {
      assert.deepEqual(busy()(800).take('acme', cost), no(0, wait));
      assert.equal(busy()(800 + wait - 1).take('acme', cost).allowed, false);
      assert.equal(busy()(800 + wait).take('acme', cost).allowed, true);
    });
  }

  it('takes the units into account that are still free', () => {
    const at = limiterWithClock(5, 1000);
    for (const time of [0, 100, 200]) at(time).take('acme');
    assert.deepEqual(at(300).take('acme', 3), no(2, 700));
    assert.deepEqual(at(300).take('acme', 4), no(2, 800));
  });
});

describe('a cost that makes no sense', () => {
  for (const cost of [0, -1, 0.5, 1.5, 4.5, 6, 1000, NaN, Infinity, -Infinity]) {
    it(`${cost} of 5 throws a RangeError and uses nothing`, () => {
      const at = limiterWithClock(5, 1000);
      assert.throws(() => at(0).take('acme', cost), RangeError);
      assert.equal(at(0).peek('acme'), 5);

      at(0).take('acme', 2);
      assert.throws(() => at(0).take('acme', cost), RangeError);
      assert.deepEqual(at(0).take('acme', 3), yes(0));
    });
  }
});

describe('peek', () => {
  it('tells what is left and uses nothing', () => {
    const at = limiterWithClock(5, 1000);
    assert.equal(at(0).peek('acme'), 5);
    at(0).take('acme', 2);
    at(400).take('acme', 1);
    for (let i = 0; i < 10; i += 1) assert.equal(at(500).peek('acme'), 2);
    assert.deepEqual(at(500).take('acme', 2), yes(0));
  });

  it('forgets units at the same moment as take', () => {
    const at = limiterWithClock(5, 1000);
    at(0).take('acme', 2);
    at(400).take('acme', 1);
    assert.deepEqual([999, 1000, 1399, 1400].map((time) => at(time).peek('acme')), [2, 4, 4, 5]);
  });
});

describe('keys', () => {
  it('each have their own window', () => {
    const at = limiterWithClock(2, 1000);
    at(0).take('acme', 2);
    assert.deepEqual(at(300).take('globex', 2), yes(0));
    assert.deepEqual(at(500).take('acme'), no(0, 500));
    assert.deepEqual(at(500).take('globex'), no(0, 800));
    assert.deepEqual([at(1000).peek('acme'), at(1000).peek('globex')], [2, 0]);
  });

  it('are the same client whatever the case and the spaces around them', () => {
    const spellings = ['acme', 'ACME', ' acme', 'acme ', '  Acme  '];
    const at = limiterWithClock(spellings.length, 1000);
    spellings.forEach((key, i) => assert.deepEqual(at(0).take(key), yes(spellings.length - 1 - i)));
    for (const key of spellings) {
      assert.equal(at(0).peek(key), 0);
      assert.equal(at(0).take(key).allowed, false);
    }
    assert.equal(at(0).size, 1);
  });

  it('are different clients when a space inside differs', () => {
    const at = limiterWithClock(1, 1000);
    at(0).take('ac me');
    assert.equal(at(0).peek('acme'), 1);
  });
});

describe('a clock that jumps back', () => {
  it('stands still at the latest time', () => {
    const at = limiterWithClock(2, 1000);
    at(5000).take('acme');
    assert.deepEqual(at(4900).take('acme', 2), no(1, 1000));
    assert.equal(at(4900).peek('acme'), 1);
    // This one was taken at 5000 too, not at 4900.
    assert.deepEqual(at(4900).take('acme'), yes(0));
    assert.deepEqual(at(5900).take('acme'), no(0, 100));
    assert.deepEqual(at(5999).take('acme'), no(0, 1));
    assert.deepEqual(at(6000).take('acme', 2), yes(0));
  });

  it('does not bring units back that had run out', () => {
    const at = limiterWithClock(2, 1000);
    at(0).take('acme', 2);
    assert.deepEqual(at(1000).take('acme'), yes(1));
    assert.equal(at(999).peek('acme'), 1);
    assert.deepEqual(at(999).take('acme'), yes(0));
  });

  it('counts for all keys and for sweep', () => {
    const at = limiterWithClock(1, 1000);
    at(0).take('acme');
    at(1000).take('globex');
    assert.equal(at(990).peek('acme'), 1);
    at(990).sweep();
    assert.equal(at(990).size, 1);
    assert.equal(at(990).peek('globex'), 0);
  });
});

describe('size and sweep', () => {
  it('hold every key that took something, and not those that were only looked at', () => {
    const at = limiterWithClock(5, 1000);
    assert.equal(at(0).size, 0);
    at(0).peek('acme');
    assert.equal(at(0).size, 0);
    at(0).take('acme');
    at(0).take('acme');
    at(0).take('globex');
    at(0).peek('bolt');
    assert.equal(at(0).size, 2);
  });

  it('drop keys whose last unit ran out, and leave the others as they are', () => {
    const at = limiterWithClock(5, 1000);
    at(0).take('acme');
    at(0).take('globex');
    at(0).take('bolt', 2);
    at(500).take('bolt');
    assert.equal(at(999).sweep(), 0);
    assert.equal(at(999).size, 3);
    assert.equal(at(1000).sweep(), 2);
    assert.equal(at(1000).size, 1);
    assert.equal(at(1000).sweep(), 0);
    assert.equal(at(1000).peek('bolt'), 4);
    assert.deepEqual(at(1000).take('bolt', 5), no(4, 500));
    assert.deepEqual(at(1000).take('acme', 5), yes(0));
    assert.equal(at(1000).size, 2);
  });
});

it('keeps all promises in a long mix of requests', () => {
  const limit = 9;
  const windowMs = 100;
  const at = limiterWithClock(limit, windowMs);
  let seed = 2026;
  const random = (below: number) => (seed = (seed * 16807) % 2147483647) % below;

  let taken: { key: string; time: number; cost: number }[] = [];
  let now = 0;
  let refused = 0;
  for (let i = 0; i < 1000; i += 1) {
    now += random(25);
    const key = ['acme', 'globex'][random(2)];
    const cost = 1 + random(5);
    taken = taken.filter((unit) => now - unit.time < windowMs);
    const used = (time: number) =>
      taken.reduce((sum, t) => sum + (t.key === key && time - t.time < windowMs ? t.cost : 0), 0);

    let wait = 0;
    while (used(now + wait) + cost > limit) wait += 1;
    const expected = wait ? no(limit - used(now), wait) : yes(limit - used(now) - cost);
    assert.equal(at(now).peek(key), limit - used(now));
    assert.deepEqual(at(now).take(key, cost), expected, `request ${i} at ${now}`);
    if (wait) refused += 1;
    else taken.push({ key, time: now, cost });
  }
  assert.ok(refused > 100 && refused < 900, `the mix has both answers, ${refused} were refused`);
});
