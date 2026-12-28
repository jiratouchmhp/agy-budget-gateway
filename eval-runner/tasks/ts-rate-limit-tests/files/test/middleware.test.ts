import assert from 'node:assert/strict';
import test from 'node:test';
import { createGate } from '../src/middleware.ts';

test('answers 429 with a waiting time once the plan is used up', () => {
  let now = 0;
  const gate = createGate('free', () => now);
  for (let i = 0; i < 3; i += 1) assert.equal(gate('acme', '/export').status, 200);
  now = 1500;
  assert.deepEqual(gate('acme', '/home'), {
    status: 429,
    headers: { 'x-remaining': '0', 'retry-after': '59' },
  });
});
