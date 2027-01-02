import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  expectedTests,
  hasExecutableJs,
  hasJsTestWrapper,
  isPlainCheckScript,
  judge,
  parseTap,
  selectNodeTestFiles,
  testCommand,
} from '../lib/scoring.mjs';
import { RUNNER_ROOT } from './helpers.mjs';

const driver = path.join(RUNNER_ROOT, 'python_tests.py');

function score(files, hidden, runner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-'));
  try {
    for (const f of [...files, ...hidden]) {
      fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.path), f.content);
    }
    const { command, args, parse, sentinel } = testCommand(hidden, runner, driver, runner === 'python' ? { sentinelFd: 0 } : {});
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(command, args, {
      cwd: dir,
      env,
      encoding: 'utf8',
      input: sentinel != null ? `${sentinel}\n` : undefined,
      timeout: 30_000,
    });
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

test('node: plain check scripts without test() wrappers pass on exit 0 and fail on non-zero', () => {
  assert.equal(hasExecutableJs('// empty\n/* block */\n;\n'), false);
  assert.equal(isPlainCheckScript({ path: 'empty.test.mjs', content: '// empty\n' }), false);
  assert.equal(isPlainCheckScript({ path: 'notes.md', content: 'assert(1)' }), false);
  assert.equal(hasJsTestWrapper('import test from "node:test";\n'), true);
  assert.equal(hasJsTestWrapper('const s = "test(\'x\', () => {})"; const r = /test\\(/; const q = 10 / 2;'), false);
  assert.equal(isPlainCheckScript({ path: 'check.mjs', content: 'const s = "test(\'x\', () => {})"; if (10 / 2 !== 5) throw new Error();' }), true);
  assert.equal(hasJsTestWrapper('const r = /a\'/; test("real", () => {});'), true);

  // Standalone check file without .test. suffix (JS and TS).
  const standalone = [
    {
      path: 'checks/verify.ts',
      content: 'import { add } from "../add.ts";\nif (add(2, 3) !== 5) throw new Error("wrong");\n',
    },
  ];
  assert.deepEqual(score([{ path: 'add.ts', content: 'export const add = (a: number, b: number) => a + b;\n' }], standalone, 'node'), {
    passed: 1,
    total: 1,
    failedNames: [],
  });
  assert.deepEqual(score([{ path: 'add.ts', content: 'export const add = (a: number, b: number) => a - b;\n' }], standalone, 'node'), {
    passed: 0,
    total: 1,
    failedNames: ['checks/verify.ts'],
  });

  // Plain .test.mjs containing string literal "test(...)" and process.exitCode = 1 failure.
  const quoted = [
    {
      path: 'plain.test.mjs',
      content: 'import { add } from "./add.mjs";\nconst note = "test(\'fake\', () => {})";\nvoid note;\nif (add(1, 1) !== 2) process.exitCode = 1;\n',
    },
  ];
  assert.deepEqual(score([{ path: 'add.mjs', content: 'export const add = (a, b) => a + b;' }], quoted, 'node'), {
    passed: 1,
    total: 1,
    failedNames: [],
  });
  assert.deepEqual(score([{ path: 'add.mjs', content: 'export const add = () => 0;' }], quoted, 'node'), {
    passed: 0,
    total: 1,
    failedNames: ['plain.test.mjs'],
  });

  // Mixed plain check + node:test file.
  const mixed = [
    { path: 'plain.test.mjs', content: 'import { add } from "./add.mjs";\nif (add(1, 2) !== 3) throw new Error("bad");\n' },
    { path: 'suite.test.mjs', content: 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "./add.mjs";\ntest("zero", () => assert.equal(add(0, 0), 0));\n' },
  ];
  assert.deepEqual(score([{ path: 'add.mjs', content: 'export const add = (a, b) => a + b;' }], mixed, 'node'), {
    passed: 2,
    total: 2,
    failedNames: [],
  });
  assert.deepEqual(score([{ path: 'add.mjs', content: 'export const add = () => 0;' }], mixed, 'node'), {
    passed: 1,
    total: 2,
    failedNames: ['plain.test.mjs'],
  });

  // Code under test calling process.exit(0) still fails via test_guard.mjs.
  assert.deepEqual(score([{ path: 'add.ts', content: 'process.exit(0);\nexport const add = () => 0;\n' }], standalone, 'node'), {
    passed: 0,
    total: 1,
    failedNames: ['checks/verify.ts'],
  });

  // Helper files are not selected when a *.test.* file is present.
  assert.deepEqual(
    selectNodeTestFiles([
      { path: 'check/variants.ts', content: 'export const x = 1;' },
      { path: 'test/rate.test.ts', content: 'import test from "node:test"; test("a", () => {});' },
    ]).map((f) => f.path),
    ['test/rate.test.ts'],
  );

  // Empty/comment-only file fails and non-JS/TS file list does not trigger cwd discovery.
  assert.equal(score([], [{ path: 'empty.test.mjs', content: '// only a comment\n' }], 'node').passed, 0);
  assert.equal(score([], [{ path: 'README.md', content: '# hi\n' }], 'node').passed, 0);

  // Fallback when TAP reports 0 tests with done=true for plain check scripts.
  const cmd = testCommand([{ path: 'check.mjs', content: 'if (false) throw new Error();' }], 'node', driver);
  const tapZero = 'TAP version 13\n1..0\n# tests 0\n';
  assert.deepEqual(judge({ names: [], complete: false }, cmd.parse(tapZero), 0), {
    passed: 1,
    total: 1,
    failedNames: [],
  });
  assert.deepEqual(judge({ names: [], complete: false }, cmd.parse(tapZero), 1), {
    passed: 0,
    total: 1,
    failedNames: ['check.mjs'],
  });
  assert.equal(judge({ names: [], complete: false }, { results: [], done: false, plainFiles: ['check.mjs'] }, 0).passed, 0);
});

test('OPS-21: python sentinel travels over a private pipe FD and is absent from argv, orig_argv, and /proc/self/cmdline', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyfd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hidden = [
    {
      path: 'test_leak.py',
      content: [
        'import os, sys, unittest',
        'class LeakTests(unittest.TestCase):',
        '    def test_no_leak(self):',
        '        cmdline = open("/proc/self/cmdline", "rb").read().decode("utf-8", "replace")',
        '        print("ARGV=" + repr(sys.argv))',
        '        print("ORIG=" + repr(getattr(sys, "orig_argv", [])))',
        '        print("CMDLINE=" + repr(cmdline))',
        '        try:',
        '            os.read(3, 64)',
        '            self.fail("fd 3 was still open")',
        '        except OSError:',
        '            pass',
      ].join('\n'),
    },
  ];
  fs.writeFileSync(path.join(dir, hidden[0].path), hidden[0].content);

  const { command, args, sentinel, parse } = testCommand(hidden, 'python', driver, { sentinelFd: 3 });
  assert.equal(args.some((a) => a.includes(sentinel)), false, 'sentinel must not appear in argv');
  assert.ok(args.includes('--sentinel-fd') && args.includes('3'));

  const child = spawn(command, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  child.stdio[3].end(`${sentinel}\n`);
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
  const code = await new Promise((resolve) => child.once('close', resolve));
  assert.equal(code, 0);
  const infoLines = stdout.split('\n').filter((l) => /^(ARGV|ORIG|CMDLINE)=/.test(l)).join('\n');
  assert.equal(infoLines.includes(sentinel), false, 'sentinel leaked into argv/orig_argv/cmdline');
  assert.deepEqual(judge(expectedTests(hidden, 'python'), parse(stdout), code), { passed: 1, total: 1, failedNames: [] });

  // Bare positional sentinel without --sentinel-fd or opt-in flag fails closed.
  const bare = spawnSync('python3', ['-I', '-B', driver, sentinel, 'test_leak.py'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(bare.status, 0);

  // Empty pipe on --sentinel-fd fails closed.
  const empty = spawnSync('python3', ['-I', '-B', driver, '--sentinel-fd', '0', 'test_leak.py'], { cwd: dir, input: '', encoding: 'utf8' });
  assert.notEqual(empty.status, 0);
});
