// Loaded into every test process before any file of the task. Locks the test tools, so code that
// is imported by a test cannot swap an assertion or a test function for one that always passes.
import assert from 'node:assert';
import { syncBuiltinESMExports } from 'node:module';
import * as nodeTest from 'node:test';

const seen = new Set();
function lock(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return;
  seen.add(value);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if ('value' in descriptor && descriptor.value !== Function.prototype) lock(descriptor.value);
  }
  Object.freeze(value);
}

lock(assert);
lock(assert.strict);
Object.freeze(assert.AssertionError.prototype);
for (const fn of [nodeTest.default, ...Object.values(nodeTest)]) if (typeof fn === 'function') Object.freeze(fn);
// Prevent a test file from exiting 0 early so node:test cannot silently drop remaining tests.
if (process.env.NODE_TEST_CONTEXT === 'child-v8' || process.env.NODE_TEST_CONTEXT === 'child') {
  for (const key of ['exit', 'reallyExit']) {
    if (typeof process[key] !== 'function') continue;
    const orig = process[key].bind(process);
    Object.defineProperty(process, key, {
      value: (code) => orig(code === undefined ? Number(process.exitCode) || 1 : Number(code) || 1),
      writable: false,
      configurable: false,
    });
  }
}
syncBuiltinESMExports();
