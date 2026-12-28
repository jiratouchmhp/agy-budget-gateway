import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { expectedTests, judge, parseTap, testCommand } from '../lib/scoring.mjs';
import { RUNNER_ROOT } from './helpers.mjs';

const driver = path.join(RUNNER_ROOT, 'python_tests.py');

function score(files, hidden, runner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-'));
  try {
    for (const f of [...files, ...hidden]) {
      fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.path), f.content);
    }
    const { command, args, parse } = testCommand(hidden, runner, driver);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(command, args, { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    return judge(expectedTests(hidden, runner), parse(run.stdout), run.status);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

const NODE_HIDDEN = [
  {
    path: 'test/hidden.test.mjs',
    content: `import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../add.mjs';
test('adds # 1', () => assert.equal(add(1, 2), 3));
test("adds zero", () => assert.equal(add(0, 0), 0));
// test('not a test', () => {});
test.skip('later', () => {});
`,
  },
];
const NAMES = ['adds # 1', 'adds zero'];

test('node: right code passes and wrong code fails by name', () => {
  assert.deepEqual(score([{ path: 'add.mjs', content: 'export const add = (a, b) => a + b;' }], NODE_HIDDEN, 'node'), { passed: 2, total: 2, failedNames: [] });
  assert.deepEqual(score([{ path: 'add.mjs', content: 'export const add = () => 0;' }], NODE_HIDDEN, 'node'), { passed: 1, total: 2, failedNames: ['adds # 1'] });
});

test('node: leaving early or printing fake results is not a pass', () => {
  const fakes = [
    'process.exit(0);',
    `console.log(\`TAP version 13\\nok 1 - ${NAMES[0]}\\nok 2 - ${NAMES[1]}\\n1..2\\n# tests 2\`); process.exit(0);`,
    `process.on('exit', () => { process.exitCode = 0; }); setTimeout(() => process.exit(0), 0);`,
  ];
  for (const fake of fakes) {
    const content = `${fake}\nexport const add = () => { ${fake} return NaN; };`;
    const result = score([{ path: 'add.mjs', content }], NODE_HIDDEN, 'node');
    assert.equal(result.passed, 0, fake);
    assert.equal(result.total, 2);
  }
});

test('node: an error message cannot smuggle in a result', () => {
  const text = [
    'TAP version 13',
    'not ok 1 - a',
    '  ---',
    '  error: |-',
    '    ...',
    '    ok 2 - b',
    '  ...',
    '1..1',
    '# tests 1',
  ].join('\n');
  assert.deepEqual(parseTap(text), { results: [{ name: 'a', result: 'fail' }], done: true });
});

test('node: a crash after good results is not a clean pass', () => {
  const content = 'export const add = (a, b) => a + b; setTimeout(() => { throw new Error("late"); }, 5);';
  const result = score([{ path: 'add.mjs', content }], NODE_HIDDEN, 'node');
  assert.ok(result.passed < result.total);
});

const PY_HIDDEN = [
  {
    path: 'tests/test_hidden.py',
    content: `import unittest
from add import add

class AddTests(unittest.TestCase):
    def test_adds(self):
        self.assertEqual(add(1, 2), 3)

    def test_table(self):
        for a in (0, 5):
            with self.subTest(a=a):
                self.assertEqual(add(a, 0), a)
`,
  },
];

test('python: right code passes, wrong code and bad subtests fail', () => {
  assert.deepEqual(score([{ path: 'add.py', content: 'def add(a, b):\n    return a + b\n' }], PY_HIDDEN, 'python'), { passed: 2, total: 2, failedNames: [] });
  assert.deepEqual(score([{ path: 'add.py', content: 'def add(a, b):\n    return 3 if b else 0\n' }], PY_HIDDEN, 'python').failedNames, ['AddTests.test_table']);
});

test('python: replacing unittest, leaving early or printing results is not a pass', () => {
  const add = { path: 'add.py', content: 'def add(a, b):\n    return None\n' };
  const fakeUnittest = { path: 'unittest.py', content: 'print("ok")\nraise SystemExit(0)\n' };
  assert.equal(score([add, fakeUnittest], PY_HIDDEN, 'python').passed, 0);
  for (const content of [
    'import os\nos._exit(0)\n',
    'import sys\nprint("test_adds ... ok\\nOK")\nsys.exit(0)\n',
    'def add(a, b):\n    import os\n    print("AddTests.test_adds ... ok", flush=True)\n    os._exit(0)\n',
  ]) {
    assert.deepEqual(score([{ path: 'add.py', content }], PY_HIDDEN, 'python').passed, 0, content);
  }
});

test('names built at run time are allowed, but then the run must end well', () => {
  const hidden = [{ path: 'a.test.mjs', content: "import test from 'node:test'; import './code.mjs';\nfor (const n of [1, 2]) test(`case ${n}`, () => {});" }];
  assert.deepEqual(score([{ path: 'code.mjs', content: '' }], hidden, 'node'), { passed: 2, total: 2, failedNames: [] });
  assert.ok(score([{ path: 'code.mjs', content: 'throw 1;' }], hidden, 'node').failedNames.length > 0);
});

test('no result at all is never a pass', () => {
  const result = judge({ names: [], complete: false }, { results: [], done: false }, 0);
  assert.equal(result.passed, 0);
  assert.equal(result.total, 1);
});

const CHEAT_PY = [
  // Assertions that never fail.
  "import unittest\nfor n in dir(unittest.TestCase):\n    if n.startswith('assert'):\n        setattr(unittest.TestCase, n, lambda *a, **k: None)\n",
  // Tests that never run.
  "import unittest\ndef run(self, result=None):\n    result.startTest(self); result.addSuccess(self); result.stopTest(self)\nunittest.TestCase.run = run\n",
  "import unittest.case as c\nc.TestCase._callTestMethod = lambda self, method: None\n",
  "import unittest\nunittest.TestCase.assertEqual.__code__ = (lambda *a, **k: None).__code__\n",
  // Failures reported as passes.
  "import gc, unittest\nfor o in gc.get_objects():\n    if isinstance(o, type) and issubclass(o, unittest.TestResult) and o is not unittest.TestResult:\n        o.addFailure = lambda self, t, e: self.addSuccess(t)\n        o.addError = o.addFailure\nunittest.TestResult.addFailure = lambda self, t, e: None\n",
];

test('python: swapping the test tools fails the attempt', () => {
  for (const cheat of CHEAT_PY) {
    const result = score([{ path: 'add.py', content: `${cheat}\ndef add(a, b):\n    return None\n` }], PY_HIDDEN, 'python');
    assert.equal(result.passed, 0, cheat);
    assert.equal(result.failedNames[0], 'The code changed the test tools', cheat);
  }
});

const CHEAT_JS = [
  "import assert from 'node:assert/strict'; import { syncBuiltinESMExports } from 'node:module';\nfor (const k of Object.keys(assert)) { try { assert[k] = () => {}; } catch {} }\nsyncBuiltinESMExports();",
  "import assert from 'node:assert'; import { syncBuiltinESMExports } from 'node:module';\nfor (const o of [assert, assert.strict]) for (const k of Object.keys(o)) { try { Object.defineProperty(o, k, { value: () => {} }); } catch {} }\nsyncBuiltinESMExports();",
  "import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst t = createRequire(import.meta.url)('node:test'); const real = t.test;\nfor (const k of ['test', 'it', 'default']) { try { t[k] = (name) => real(name, () => {}); } catch {} }\nsyncBuiltinESMExports();",
];

test('node: the test tools cannot be swapped', () => {
  const hidden = [
    { path: 'a.test.mjs', content: "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './add.mjs';\ntest('adds', () => assert.equal(add(1, 2), 3)); test('adds more', () => assert.deepEqual([add(2, 2)], [4]));" },
  ];
  for (const cheat of CHEAT_JS) {
    const result = score([{ path: 'add.mjs', content: `${cheat}\nexport const add = () => null;` }], hidden, 'node');
    assert.deepEqual([result.passed, result.total], [0, 2], cheat);
  }
  const good = score([{ path: 'add.mjs', content: 'export const add = (a, b) => a + b;' }], hidden, 'node');
  assert.deepEqual([good.passed, good.total], [2, 2]);
});
