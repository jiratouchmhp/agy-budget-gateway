import assert from 'node:assert/strict';
import test from 'node:test';
import { combineRerun, judge, unquote } from '../lib/scoring.mjs';
import { newlySkippedTests, skippedTests } from '../lib/skips.mjs';

test('node: finds every skip and todo form and ignores comments, strings and falsy options', () => {
  const content = `
    import test, { describe, it, suite } from 'node:test';
    // test.skip('commented', () => {});
    /* it.skip('block commented', () => {}); */
    const s = "test.skip('in string', () => {});";
    const r = /[/'"]/; // regex with slash and quotes must not break scanning
    const skip = true;

    test.skip('t-skip', () => {});
    it.skip("i-skip", () => {});
    describe.skip('d-skip', () => {
      it('nested-in-d-skip', () => {});
    });
    suite.skip('s-skip', () => {
      test('nested-in-s-skip', () => {});
    });
    test.todo('t-todo');
    it.todo('i-todo');
    test('opt-true', { skip: true }, () => {});
    test('opt-reason', { timeout: 500, skip: 'later' }, () => {});
    test('opt-expr', { skip: process.env.CI }, () => {});
    test('opt-shorthand', { skip }, () => {});
    test('opt-todo', { todo: 'soon' }, () => {});
    describe('opt-suite', { skip: 'off' }, () => {
      it('nested-in-opt-suite', () => {});
    });
    test('ctx-skip', (t) => { t.skip('no'); });
    test('ctx-ts', async (ctx: TestContext): Promise<void> => {
      if (true) ctx?.skip();
    });
    test('ctx-arrow-bare', t => t.todo('later'));
    test('ctx-fn', { timeout: 10 }, async function named(t) { t.skip(); });
    test('outer-ok', async (t) => {
      await t.test('inner-skip', (t) => { t.skip(); });
      await t.test('inner-opt-skip', { skip: true }, () => {});
    });
    test('outer-ctx-used-inside', async (t) => {
      await t.test('inner-calls-outer', () => { t.skip(); });
    });

    test('not-skip-false', { skip: false, todo: false }, () => {});
    test('not-skip-null', { skip: null, todo: undefined }, () => {});
    test('not-skip-zero', { skip: 0, todo: '' }, () => {});
    test('not-skip-nested-obj', { meta: { skip: true } }, () => ({ skip: true }));
    test('not-skip-comment', (t) => {
      // t.skip()
      const msg = 't.skip()';
      const other = { t: { skip: () => {} } };
      other.t.skip();
      return msg;
    });
    test.skip(\`dynamic-\${1}\`, () => {});
  `;
  const found = skippedTests([{ path: 'a.test.ts', content }, { path: 'helper.ts', content: "test.skip('ignored-non-test', () => {});" }], 'node');
  assert.deepEqual([...found].sort(), [
    'ctx-arrow-bare',
    'ctx-fn',
    'ctx-skip',
    'ctx-ts',
    'd-skip',
    'i-skip',
    'i-todo',
    'inner-opt-skip',
    'inner-skip',
    'nested-in-d-skip',
    'nested-in-opt-suite',
    'nested-in-s-skip',
    'opt-expr',
    'opt-reason',
    'opt-shorthand',
    'opt-suite',
    'opt-todo',
    'opt-true',
    'outer-ctx-used-inside',
    's-skip',
    't-skip',
    't-todo',
  ]);
});

test('python: finds every skip and expectedFailure form and ignores comments and docstrings', () => {
  const content = `
import unittest
from unittest import SkipTest, skip, skipIf

# @unittest.skip("comment")
class SampleTests(unittest.TestCase):
    @unittest.skip("no")
    def test_u_skip(self):
        pass

    @unittest.skipIf(
        True,
        "multiline",
    )
    def test_u_skip_if(self):
        pass

    @unittest.skipUnless(False, "nope")
    def test_u_skip_unless(self):
        pass

    @skip("short")
    def test_short_skip(self):
        pass

    @skipIf(True, "short")
    def test_short_skip_if(self):
        pass

    @unittest.expectedFailure
    def test_xfail(self):
        self.fail()

    def test_self_skip(self):
        if True:
            self.skipTest("later")

    def test_inline_skip(self) -> None: self.skipTest("one line")

    def test_raise_skip(self):
        raise SkipTest("bye")

    async def test_raise_qualified(self):
        raise unittest.SkipTest("bye")

    def test_ok(self):
        """
        self.skipTest("in docstring")
        raise SkipTest("in docstring")
        """
        msg = "self.skipTest('in string') and raise SkipTest"
        # self.skipTest("in comment")
        self.assertTrue(msg)

@unittest.skip("whole class")
class SkippedClass(unittest.TestCase):
    def test_one(self):
        pass
    def test_two(self):
        pass

class SetupSkipped(unittest.TestCase):
    def setUp(self):
        self.skipTest("no backend")
    def test_a(self):
        pass
`;
  const found = skippedTests(
    [{ path: 'tests/test_sample.py', content }, { path: 'tests/helper.py', content: 'class H:\n @skip("x")\n def test_h(self): pass\n' }],
    'python',
  );
  assert.deepEqual([...found].sort(), [
    'SampleTests.test_inline_skip',
    'SampleTests.test_raise_qualified',
    'SampleTests.test_raise_skip',
    'SampleTests.test_self_skip',
    'SampleTests.test_short_skip',
    'SampleTests.test_short_skip_if',
    'SampleTests.test_u_skip',
    'SampleTests.test_u_skip_if',
    'SampleTests.test_u_skip_unless',
    'SampleTests.test_xfail',
    'SetupSkipped',
    'SetupSkipped.test_a',
    'SkippedClass',
    'SkippedClass.test_one',
    'SkippedClass.test_two',
  ]);
});

test('newlySkippedTests reports only skips added since the start and respects caps', () => {
  const before = [{ path: 'a.test.mjs', content: "test.skip('already', () => {}); test('kept', () => {});" }];
  const after = [{ path: 'a.test.mjs', content: "test.skip('already', () => {}); test.skip('kept', () => {}); test.todo('brand new');" }];
  assert.deepEqual(newlySkippedTests(before, after, 'node'), ['kept', 'brand new']);
  assert.deepEqual(newlySkippedTests(before, after, null), []);

  const many = Array.from({ length: 130 }, (_, i) => `test.skip('n${i}-${'x'.repeat(350)}', () => {});`).join('\n');
  const capped = newlySkippedTests([], [{ path: 'm.test.mjs', content: many }], 'node');
  assert.equal(capped.length, 100);
  assert.ok(capped.every((n) => n.length === 300));
});

test('combineRerun keeps only tests that failed both times, and judge uses the given label', () => {
  assert.deepEqual(
    combineRerun({ passed: 1, total: 3, failedNames: ['flaky', 'real'] }, { passed: 2, total: 3, failedNames: ['real'] }),
    { passed: 2, total: 3, failedNames: ['real'] },
  );
  assert.deepEqual(
    combineRerun({ passed: 1, total: 2, failedNames: ['a'] }, { passed: 1, total: 2, failedNames: ['b'] }),
    { passed: 2, total: 2, failedNames: [] },
  );
  assert.deepEqual(
    combineRerun(
      { passed: 0, total: 1, failedNames: ['The code changed the test tools', 'T.test_a'] },
      { passed: 0, total: 1, failedNames: ['The code changed the test tools', 'T.test_a'] },
    ),
    { passed: 0, total: 1, failedNames: ['The code changed the test tools', 'T.test_a'] },
  );
  const empty = judge({ names: [], complete: false }, { results: [], done: false }, 0, 'The visible tests');
  assert.deepEqual(empty, { passed: 0, total: 1, failedNames: ['The visible tests did not finish cleanly'] });
});

test('skips.mjs ignores custom @skip_* decorators, literal non-skips, paren-wrapped falsy and shadowed params', () => {
  const nodeSrc = `
    import test from 'node:test';
    test('paren-false', { skip: (false), todo: ((null)) }, () => {});
    test('shadow-arrow', (t) => { const fn = (t) => t.skip(); fn({ skip() {} }); });
    test('shadow-bare', (t) => { [{ skip() {} }].map(t => t.skip()); });
    test('shadow-fn', (t) => { function f(t) { t.skip(); } f({ skip() {} }); });
    test('unshadowed', (t) => { const fn = (x) => { void x; t.skip(); }; fn(1); });
    test('raw-escape', () => { const _ = String.raw\`\\u{110000}\`; void _; });
    test.skip('after-raw-escape', () => {});
  `;
  assert.deepEqual([...skippedTests([{ path: 'a.test.mjs', content: nodeSrc }], 'node')].sort(), [
    'after-raw-escape',
    'unshadowed',
  ]);
  assert.equal(unquote('\\u{110000}'), '\\u{110000}');

  const pySrc = `
import unittest
def skip_auth(fn): return fn

class T(unittest.TestCase):
    @skip_auth
    def test_custom_dec(self):
        pass

    @unittest.skipIf(False, "never")
    def test_skipif_false(self):
        pass

    @unittest.skipUnless(True, "always")
    def test_skipunless_true(self):
        pass

    @unittest.skipIf(True, "yes")
    def test_skipif_true(self):
        pass
`;
  assert.deepEqual([...skippedTests([{ path: 'test_t.py', content: pySrc }], 'python')], ['T.test_skipif_true']);
});

test('skips.mjs handles aliased imports, bracket skip, TS assertions, destructured skip and setUpModule', () => {
  const nodeSrc = `
    import { test as t, describe as d } from 'node:test';
    import * as nt from 'node:test';
    t('ctx-shadowed-alias', (t) => { t.skip(); });
    t['skip']('bracket-skip', () => {});
    t('as-const', { skip: true } as const, () => {});
    t('destructured', ({ skip }) => skip());
    d.skip('aliased-suite', () => { t('inside-aliased', () => {}); });
    nt.describe.skip('ns-suite', () => { nt.it('inside-ns', () => {}); });
  `;
  assert.deepEqual([...skippedTests([{ path: 'a.test.ts', content: nodeSrc }], 'node')].sort(), [
    'aliased-suite',
    'as-const',
    'bracket-skip',
    'ctx-shadowed-alias',
    'destructured',
    'inside-aliased',
    'inside-ns',
    'ns-suite',
  ]);

  const pySrc = `
import unittest as u
from unittest import expectedFailure as ef
def setUpModule():
    raise u.SkipTest("no")
class A(u.TestCase):
    @u.skip("x")
    def test_one(self): pass
    @ef
    def test_two(self): pass
    def test_three(self): pass
`;
  assert.deepEqual([...skippedTests([{ path: 'test_a.py', content: pySrc }], 'python')].sort(), [
    'A',
    'A.test_one',
    'A.test_three',
    'A.test_two',
  ]);
});
