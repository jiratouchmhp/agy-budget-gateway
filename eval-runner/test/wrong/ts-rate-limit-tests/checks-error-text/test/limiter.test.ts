import assert from 'node:assert/strict';
import test from 'node:test';
import { Limiter } from '../src/limiter.ts';

for (const cost of [0, -1, 1.5, 9]) {
  test(`cost ${cost} is refused`, () => {
    const limiter = new Limiter({ limit: 5, windowMs: 1000, clock: () => 0 });
    assert.throws(() => limiter.take('a', cost), { message: 'cost must be between 1 and 5' });
  });
}
test('keys ignore case', () => {
  const limiter = new Limiter({ limit: 5, windowMs: 1000, clock: () => 0 });
  limiter.take('A');
  assert.equal(limiter.peek('a'), 4);
});
