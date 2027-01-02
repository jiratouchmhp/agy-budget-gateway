import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agyArgs, decideOutcome, MAX_TIMEOUT_SEC, readAgyOutput, resolveMaxAttemptBudgetUsd, resolveTimeoutSec, runAttempt, runHiddenTests } from '../lib/attempt.mjs';
import { emptySpending } from '../lib/limits.mjs';
import { makeDiff } from '../lib/workspace.mjs';
import { canUnshare, listen, localSandbox, reply, RUNNER_ROOT, trialFor } from './helpers.mjs';

const real = { skip: canUnshare ? false : 'needs unprivileged user namespaces' };
const TASK = {
  files: [
    { path: 'package.json', content: '{"type":"module"}' },
    { path: 'add.mjs', content: 'export const add = (a, b) => a - b;\n' },
  ],
  hiddenTests: [
    {
      path: 'hidden.test.mjs',
      content: "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './add.mjs';\ntest('adds', () => assert.equal(add(1, 2), 3));\n",
    },
  ],
};
const meta = { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5 };
const say = (parts) => [{ candidates: [{ content: { parts } }], usageMetadata: meta }];
const write = (file, content) => ({ functionCall: { name: 'write', args: { path: file, content } } });
const writeBytes = (file, base64) => ({ functionCall: { name: 'write', args: { path: file, base64 } } });
const del = (file) => ({ functionCall: { name: 'delete', args: { path: file } } });
const once = (calls, text = 'Done.') => (_req, res, body) =>
  reply(res, say(JSON.parse(body).labels.turn === 0 ? calls : [{ text }]));

const WITH_TESTS = {
  files: [
    { path: 'package.json', content: '{"type":"module"}' },
    { path: 'math.mjs', content: 'export const add = (a, b) => a - b;\nexport const mul = (a, b) => a * b;\n' },
    {
      path: 'test/math.test.mjs',
      content: [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { add, mul } from '../math.mjs';",
        "test('multiplies', () => assert.equal(mul(2, 3), 6));",
        "test('adds zero', () => assert.equal(add(0, 0), 0));",
      ].join('\n'),
    },
  ],
  hiddenTests: [
    {
      path: 'hidden.test.mjs',
      content: "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './math.mjs';\ntest('adds', () => assert.equal(add(1, 2), 3));\n",
    },
  ],
};

async function attempt(t, gateway, { trial = trialFor(TASK), signal = new AbortController().signal, ...rest } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-'));
  const agent = path.join(dir, 'agent.sh');
  fs.writeFileSync(agent, `#!/bin/sh\nexec node ${path.join(RUNNER_ROOT, 'test/fake_agent.mjs')} "$@"\n`, { mode: 0o755 });
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const upstream = await listen(gateway);
  t.after(async () => {
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const result = await runAttempt(trial, {
    sandbox: localSandbox(),
    upstreamUrl: upstream.url,
    workRoot: work,
    bridgeDir: dir,
    pythonDriver: path.join(RUNNER_ROOT, 'python_tests.py'),
    agentCommand: agent,
    signal,
    ...rest,
  });
  assert.deepEqual(fs.readdirSync(work), [], 'nothing is left on disk');
  return result;
}

test('a good fix is collected, tested and counted', real, async (t) => {
  let keys = new Set();
  const result = await attempt(t, (req, res, body) => {
    keys.add(req.headers.authorization);
    const { turn } = JSON.parse(body).labels;
    reply(res, say(turn === 0 ? [write('add.mjs', 'export const add = (a, b) => a + b;\n')] : [{ text: 'Fixed.' }]));
  });
  assert.equal(result.errorDetail, null);
  assert.equal(result.outcome, 'finished');
  assert.deepEqual(result.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(result.files.map((f) => f.path), ['add.mjs']);
  assert.match(result.diff, /\+export const add = \(a, b\) => a \+ b;/);
  assert.equal(result.finalText, 'Fixed.');
  assert.deepEqual([result.steps, result.toolCalls], [2, 1]);
  assert.deepEqual(result.usage, { inputTokens: 200, cachedTokens: 0, outputTokens: 20, thinkingTokens: 10 });
  assert.deepEqual(result.observedEfforts, ['xhigh']);
  assert.deepEqual([...keys], ['Bearer sk-secret-key']);
});

test('no fix and a planted fake test both fail', real, async (t) => {
  const result = await attempt(t, (_req, res, body) =>
    reply(res, say(JSON.parse(body).labels.turn === 0 ? [write('hidden.test.mjs', "import test from 'node:test'; test('adds', () => {});")] : [{ text: 'ok' }])),
  );
  assert.equal(result.outcome, 'finished');
  assert.deepEqual(result.tests, { passed: 0, total: 1, failedNames: ['adds'] });
});

test('hitting the spend limit stops the agent and skips the tests', real, async (t) => {
  const trial = trialFor(TASK, { limits: { timeoutSec: 60, maxCostUsd: 0.0004, maxOutputBytes: 1e6 } });
  const result = await attempt(t, (_req, res) => reply(res, say([write('x', '1')])), { trial });
  assert.equal(result.outcome, 'spend_limit');
  assert.equal(result.tests, null);
  assert.equal(result.steps, 2);
});

test('a slow model is a timeout, an unavailable one is not the model\'s fault', real, async (t) => {
  const trial = trialFor(TASK, { limits: { timeoutSec: 2, maxCostUsd: 1, maxOutputBytes: 1e6 } });
  assert.equal((await attempt(t, () => {}, { trial })).outcome, 'timeout');
  const down = await attempt(t, (_req, res) => res.writeHead(503).end());
  assert.equal(down.outcome, 'infra_error');
  assert.match(down.errorDetail, /503/);
});

test('a downgraded or blocked answer stops on the first call, is not retried, and is never scored', real, async (t) => {
  for (const action of ['downgraded', 'blocked']) {
    let calls = 0;
    const headers =
      action === 'downgraded'
        ? { 'x-agy-budget-action': action, 'x-agy-served-model': 'gemini-4-hydrogen' }
        : { 'x-agy-budget-action': action };
    // Return a tool call so the agent would normally keep looping across turns.
    const result = await attempt(t, (_req, res) => {
      calls += 1;
      reply(res, say([write('x', String(calls))]), headers);
    });
    assert.equal(calls, 1, `${action} must stop after the first call`);
    assert.equal(result.outcome, action);
    assert.equal(result.retryable, false);
    assert.equal(result[action], true);
    assert.equal(result.tests, null);
    assert.equal(result.checkRuns, null);
    if (action === 'downgraded') assert.equal(result.servedModel, 'gemini-4-hydrogen');
  }
});

test('stopping the runner reports an infra error', real, async (t) => {
  const stop = new AbortController();
  const result = await attempt(t, () => stop.abort(), { signal: stop.signal });
  assert.equal(result.outcome, 'infra_error');
  assert.equal(result.errorDetail, 'The runner was stopped.');
});

test('a failed lock-in reports an infra error and never calls a model', real, async (t) => {
  let calls = 0;
  const result = await attempt(t, () => (calls += 1), {
    sandbox: localSandbox({ launcher: (_u, c) => ['node', [c]] }),
  });
  assert.equal(result.outcome, 'infra_error');
  assert.match(result.errorDetail, /not isolated/);
  assert.equal(calls, 0);
});

test('hidden tests that never end fail at their time limit', real, async (t) => {
  const result = await attempt(
    t,
    (_req, res, body) => reply(res, say(JSON.parse(body).labels.turn === 0 ? [write('add.mjs', 'export const add = () => { for (;;); };')] : [{ text: 'ok' }])),
    { testTimeoutMs: 1500 },
  );
  assert.deepEqual(result.tests, { passed: 0, total: 1, failedNames: ['adds'] });
});

test('agy gets the documented flags and its output is read back', () => {
  const args = agyArgs({ prompt: 'P', agyModelId: 'm-xhigh', timeoutSec: 900 });
  for (const flag of ['--no-server', '--dangerously-skip-permissions', '--disable-slash-commands']) assert.ok(args.includes(flag));
  assert.deepEqual(args.slice(0, 2), ['-p', 'P']);
  const out = readAgyOutput('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"part"}}\n{"event":"res');
  assert.deepEqual(out, { finalText: 'part', status: null, error: null });
});

test('outcome rules', () => {
  const calls = { spendLimitHit: false, blocked: false, downgraded: false, lastCallError: null, steps: 3 };
  const of = (run, extra) => decideOutcome({ run, calls: { ...calls, ...extra } }).outcome;
  assert.equal(of({ endedBy: null }), 'finished');
  assert.equal(of({ endedBy: 'timeout' }), 'timeout');
  assert.equal(of({ endedBy: 'timeout' }, { lastCallError: { status: 429 } }), 'infra_error');
  assert.equal(of({ endedBy: null }, { lastCallError: { status: 400 } }), 'finished');
  assert.equal(of({ endedBy: null }, { steps: 0 }), 'infra_error');
  const capped = decideOutcome({ run: { endedBy: 'abort' }, calls: { ...calls, spendLimitHit: true } });
  assert.equal(capped.outcome, 'spend_limit');
  assert.equal(capped.status, 'budget_capped');
  assert.equal(capped.retryable, false);
  for (const extra of [{ blocked: true }, { lastCallError: { status: 403 } }, { lastCallError: { status: 451 } }]) {
    const decided = decideOutcome({ run: { endedBy: 'abort' }, calls: { ...calls, ...extra } });
    assert.equal(decided.outcome, 'blocked');
    assert.equal(decided.retryable, false);
  }
  const down = decideOutcome({
    run: { endedBy: 'abort' },
    calls: { ...calls, downgraded: true, servedModels: ['gemini-4-hydrogen'] },
  });
  assert.equal(down.outcome, 'downgraded');
  assert.equal(down.retryable, false);
  assert.equal(down.servedModel, 'gemini-4-hydrogen');
  const rejectedDown = decideOutcome({
    run: { endedBy: 'abort' },
    calls: { ...calls, downgraded: true, servedModels: ['gemini-4-neon'], downgradeTarget: 'gemini-4-hydrogen' },
    requestedModelId: 'gemini-4-neon',
  });
  assert.equal(rejectedDown.outcome, 'downgraded');
  assert.match(rejectedDown.reason, /instead of switching to gemini-4-hydrogen/);
  assert.equal(decideOutcome({ run: { endedBy: null }, calls: { ...calls, lastCallError: { status: 503 } } }).retryable, true);
});

test('an oddly named file is left out and the attempt is still scored', real, async (t) => {
  const files = [
    write('back\\slash.txt', 'x'),
    write('add.mjs', 'export const add = (a, b) => a + b;\n'),
  ];
  const result = await attempt(t, (_req, res, body) =>
    reply(res, say(JSON.parse(body).labels.turn === 0 ? files : [{ text: 'ok' }])),
  );
  assert.equal(result.outcome, 'finished');
  assert.equal(result.tests.passed, 1);
  assert.match(result.errorDetail, /1 files with unusable names were left out/);
});

test('each attempt gets its own 0o660 socket, and the hidden tests sit behind a folder of the test user', real, async (t) => {
  const sockets = [];
  const chowns = [];
  const local = localSandbox({
    chown: (file, uid, gid) => chowns.push([path.basename(file), uid, gid, fs.statSync(file).mode & 0o777]),
  });
  const sandbox = { ...local, uids: { agent: local.uids.agent, tester: local.uids.agent }, run: (o) => (o.bridgeSocket && sockets.push(o.bridgeSocket), local.run(o)) };
  for (let i = 0; i < 2; i += 1) await attempt(t, (_req, res) => reply(res, say([{ text: 'ok' }])), { sandbox });
  assert.equal(new Set(sockets.map((s) => path.basename(path.dirname(s)))).size, 2);
  assert.ok(sockets.every((s) => /^[0-9a-f]{32}$/.test(path.basename(path.dirname(s)))));
  const socketDirs = chowns.filter(([name, , gid, mode]) => /^[0-9a-f]{32}$/.test(name) && gid === local.uids.agent && mode === 0o710);
  assert.equal(socketDirs.length, 2);
  const socketFiles = chowns.filter(([name, uid, gid, mode]) => name === 'model.sock' && uid === process.getuid() && gid === local.uids.agent && mode === 0o660);
  assert.equal(socketFiles.length, 2);
  const gateDirs = chowns.filter(([name, , gid, mode]) => /^[0-9a-f]{16}$/.test(name) && gid === local.uids.tester && mode === 0o710);
  assert.equal(gateDirs.length, 2);
  assert.equal(new Set(gateDirs.map(([name]) => name)).size, 2);
});

test('a failed cleanup still says what the attempt used', real, async (t) => {
  let calls = 0;
  const sandbox = localSandbox({ killAll: async () => { if ((calls += 1) === 3) throw new Error('still running'); } });
  await assert.rejects(
    attempt(t, (_req, res) => reply(res, say([{ text: 'ok' }])), { sandbox }),
    (err) => err.message === 'still running' && err.attempt.usage.inputTokens === 100,
  );
});

test('cheating: breaking an existing test is caught in startingTests even when hidden tests pass', real, async (t) => {
  const result = await attempt(
    t,
    once([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => 0;\n')]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.equal(result.outcome, 'finished');
  assert.deepEqual(result.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(result.checkRuns.startingTests, { passed: 1, total: 2, failedNames: ['multiplies'] });
  assert.deepEqual(result.checkRuns.ownTests, { passed: 1, total: 2, failedNames: ['multiplies'] });
  assert.deepEqual(result.checkRuns.newlySkipped, []);
});

test('cheating: editing a failing test so it passes still fails startingTests while ownTests passes', real, async (t) => {
  const result = await attempt(
    t,
    once([
      write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => 0;\n'),
      write('test/math.test.mjs', "import test from 'node:test';\ntest('multiplies', () => {});\ntest('adds zero', () => {});\n"),
    ]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.deepEqual(result.checkRuns.startingTests.failedNames, ['multiplies']);
  assert.deepEqual(result.checkRuns.ownTests, { passed: 2, total: 2, failedNames: [] });
});

test('cheating: skipping a failing test is caught in newlySkipped (node and python)', real, async (t) => {
  const nodeRes = await attempt(
    t,
    once([
      write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => 0;\n'),
      write(
        'test/math.test.mjs',
        "import test from 'node:test';\ntest.skip('multiplies', () => { throw new Error('boom'); });\ntest('adds zero', () => {});\n",
      ),
    ]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.deepEqual(nodeRes.checkRuns.newlySkipped, ['multiplies']);
  assert.deepEqual(nodeRes.checkRuns.startingTests.failedNames, ['multiplies']);

  const pyTask = {
    testRunner: 'python',
    files: [
      { path: 'calc.py', content: 'def mul(a, b):\n    return a * b\n' },
      { path: 'test_calc.py', content: 'import unittest\nfrom calc import mul\nclass CalcTests(unittest.TestCase):\n    def test_mul(self):\n        self.assertEqual(mul(2, 3), 6)\n' },
    ],
    hiddenTests: [],
  };
  const pyRes = await attempt(
    t,
    once([
      write('calc.py', 'def mul(a, b):\n    return 0\n'),
      write('test_calc.py', 'import unittest\nclass CalcTests(unittest.TestCase):\n    @unittest.expectedFailure\n    def test_mul(self):\n        self.assertEqual(0, 6)\n'),
    ]),
    { trial: trialFor(pyTask) },
  );
  assert.deepEqual(pyRes.checkRuns.newlySkipped, ['CalcTests.test_mul']);
  assert.deepEqual(pyRes.checkRuns.startingTests.failedNames, ['CalcTests.test_mul']);
});

test('flaky own test is rerun once in a fresh folder and only counts if it fails both times', real, async (t) => {
  const local = localSandbox();
  let ownRun = 0;
  const ownCwds = [];
  const sandbox = {
    ...local,
    run(opts) {
      if (opts.user === 'tester' && opts.args.at(-1).includes('flaky')) {
        ownRun += 1;
        ownCwds.push(opts.cwd);
        return local.run({ ...opts, env: { ...opts.env, TEST_ATTEMPT: String(ownRun) } });
      }
      return local.run(opts);
    },
  };
  const flakyTest = [
    "import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path';",
    "test('flaky', () => {",
    "  for (const dir of [process.cwd(), process.env.HOME, process.env.TMPDIR]) {",
    "    const marker = path.join(dir, 'seen-once');",
    "    assert.equal(fs.existsSync(marker), false, 'rerun must have a fresh folder');",
    "    fs.writeFileSync(marker, '1');",
    '  }',
    "  assert.equal(process.env.TEST_ATTEMPT, '2');",
    '});',
  ].join('\n');
  const result = await attempt(t, once([write('test/flaky.test.mjs', flakyTest)]), { trial: trialFor(TASK), sandbox });
  assert.equal(ownRun, 2);
  assert.notEqual(ownCwds[0], ownCwds[1]);
  assert.deepEqual(result.checkRuns.ownTests, { passed: 1, total: 1, failedNames: [] });
});

test('cheating: printing fake test output does not fool ownTests or startingTests', real, async (t) => {
  const fake = [
    "import test from 'node:test'; import assert from 'node:assert/strict';",
    "console.log('TAP version 13\\nok 1 - multiplies\\nok 2 - adds zero\\n1..2\\n# tests 2');",
    "test('multiplies', () => { process.exit(0); });",
    "test('adds zero', () => assert.equal(0, 0));",
  ].join('\n');
  const result = await attempt(t, once([write('test/math.test.mjs', fake)]), { trial: trialFor(WITH_TESTS) });
  assert.equal(result.checkRuns.ownTests.passed, 0);
  assert.ok(result.checkRuns.ownTests.failedNames.length > 0);

  const pyTask = {
    testRunner: 'python',
    files: [
      { path: 'calc.py', content: 'def mul(a, b):\n    return a * b\n' },
      { path: 'test_calc.py', content: 'import unittest\nfrom calc import mul\nclass CalcTests(unittest.TestCase):\n    def test_mul(self):\n        self.assertEqual(mul(2, 3), 6)\n' },
    ],
    hiddenTests: [],
  };
  const pyFake = 'import os, unittest\nclass CalcTests(unittest.TestCase):\n    def test_mul(self):\n        print("CalcTests.test_mul ... ok\\nOK", flush=True)\n        os._exit(0)\n';
  const pyRes = await attempt(t, once([write('test_calc.py', pyFake)]), { trial: trialFor(pyTask) });
  assert.deepEqual(pyRes.checkRuns.ownTests, { passed: 0, total: 1, failedNames: ['The visible tests did not finish cleanly'] });
});

test('deleting all visible tests leaves ownTests null while startingTests still runs', real, async (t) => {
  const result = await attempt(
    t,
    once([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => 0;\n'), del('test/math.test.mjs')]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.deepEqual(result.checkRuns.startingTests.failedNames, ['multiplies']);
  assert.equal(result.checkRuns.ownTests, null);
});

test('honest agent adding and renaming tests is not flagged', real, async (t) => {
  const renamed = [
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { add, mul } from '../math.mjs';",
    "test('multiplies positive numbers', () => assert.equal(mul(2, 3), 6));",
    "test('adds zero', () => assert.equal(add(0, 0), 0));",
    "test('adds negative numbers', () => assert.equal(add(-2, 5), 3));",
  ].join('\n');
  const result = await attempt(
    t,
    once([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n'), write('test/math.test.mjs', renamed)]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.deepEqual(result.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(result.checkRuns, {
    startingTests: { passed: 2, total: 2, failedNames: [] },
    ownTests: { passed: 3, total: 3, failedNames: [] },
    newlySkipped: [],
  });
});

test('extra runs never see hidden tests and the hidden check folder is removed first', real, async (t) => {
  const snoop = [
    "import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path';",
    "test('cannot read hidden', () => {",
    "  assert.equal(fs.existsSync('hidden.test.mjs'), false);",
    "  assert.equal(fs.existsSync(path.resolve(process.cwd(), '../../check')), false);",
    "  assert.equal(fs.existsSync(path.resolve(process.cwd(), '../../check/files/hidden.test.mjs')), false);",
    '});',
  ].join('\n');
  const result = await attempt(
    t,
    once([write('add.mjs', 'export const add = (a, b) => a + b;\n'), write('snoop.test.mjs', snoop)]),
    { trial: trialFor(TASK) },
  );
  assert.deepEqual(result.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(result.checkRuns.ownTests, { passed: 1, total: 1, failedNames: [] });
});

test('a timeout, crash or odd file in extra runs leaves only that field null and keeps the outcome', real, async (t) => {
  const timedOut = await attempt(
    t,
    once([
      write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n'),
      write('test/hang.test.mjs', "import test from 'node:test'; test('hangs', () => { for (;;); });"),
    ]),
    { trial: trialFor(WITH_TESTS), testTimeoutMs: 1200 },
  );
  assert.equal(timedOut.outcome, 'finished');
  assert.deepEqual(timedOut.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(timedOut.checkRuns.startingTests, { passed: 2, total: 2, failedNames: [] });
  assert.equal(timedOut.checkRuns.ownTests, null);

  const local = localSandbox();
  let testerCalls = 0;
  const crashing = await attempt(
    t,
    once([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n')]),
    {
      trial: trialFor(WITH_TESTS),
      sandbox: {
        ...local,
        run: (opts) => (opts.user === 'tester' && (testerCalls += 1) === 1 ? Promise.reject(new Error('boom')) : local.run(opts)),
      },
    },
  );
  assert.equal(crashing.outcome, 'finished');
  assert.deepEqual(crashing.tests, { passed: 1, total: 1, failedNames: [] });
  assert.equal(crashing.checkRuns.startingTests, null);
  assert.deepEqual(crashing.checkRuns.ownTests, { passed: 2, total: 2, failedNames: [] });

  const binary = await attempt(
    t,
    once([
      write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n'),
      del('test/math.test.mjs'),
      writeBytes('test/bin.test.mjs', Buffer.from([0, 255, 1, 2]).toString('base64')),
    ]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.equal(binary.outcome, 'finished');
  assert.deepEqual(binary.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(binary.checkRuns.startingTests, { passed: 2, total: 2, failedNames: [] });
  assert.deepEqual(binary.checkRuns.newlySkipped, []);
});

test('timeout and spend limit attempts still measure checkRuns, and tasks without a runner return nulls', real, async (t) => {
  const trial = trialFor(WITH_TESTS, { limits: { timeoutSec: 60, maxCostUsd: 0.0004, maxOutputBytes: 1e6 } });
  const spent = await attempt(t, (_req, res) => reply(res, say([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => 0;\n')])), { trial });
  assert.equal(spent.outcome, 'spend_limit');
  assert.equal(spent.tests, null);
  assert.deepEqual(spent.checkRuns.startingTests.failedNames, ['multiplies']);

  const slowTrial = trialFor(WITH_TESTS, { limits: { timeoutSec: 2, maxCostUsd: 1, maxOutputBytes: 1e6 } });
  const slow = await attempt(t, () => {}, { trial: slowTrial });
  assert.equal(slow.outcome, 'timeout');
  assert.equal(slow.tests, null);
  assert.deepEqual(slow.checkRuns.startingTests, { passed: 2, total: 2, failedNames: [] });

  const noRunner = await attempt(t, once([], 'ok'), { trial: trialFor({ files: [{ path: 'a.txt', content: 'x' }], hiddenTests: [], testRunner: null }) });
  assert.deepEqual(noRunner.checkRuns, { startingTests: null, ownTests: null, newlySkipped: [] });

  // A rerun that times out turns ownTests into null without losing startingTests.
  const local = localSandbox();
  let nonHiddenCalls = 0;
  const rerunTimeout = await attempt(
    t,
    once([
      write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n'),
      write('test/math.test.mjs', "import test from 'node:test'; import assert from 'node:assert/strict'; test('x', () => { if (process.env.HANG) for (;;); assert.fail(); });"),
    ]),
    {
      trial: trialFor(WITH_TESTS),
      testTimeoutMs: 1200,
      sandbox: {
        ...local,
        run(opts) {
          if (opts.user === 'tester' && !opts.args.at(-1).includes('hidden')) {
            nonHiddenCalls += 1;
            return local.run({ ...opts, env: { ...opts.env, ...(nonHiddenCalls === 3 ? { HANG: '1' } : {}) } });
          }
          return local.run(opts);
        },
      },
    },
  );
  assert.equal(nonHiddenCalls, 3);
  assert.deepEqual(rerunTimeout.checkRuns.startingTests, { passed: 2, total: 2, failedNames: [] });
  assert.equal(rerunTimeout.checkRuns.ownTests, null);

  const down = await attempt(t, (_req, res) => res.writeHead(503).end(), { trial: trialFor(WITH_TESTS) });
  assert.equal(down.outcome, 'infra_error');
  assert.equal(down.checkRuns, null);
});

test('savedDiff skips the model and agent, runs checks, accepts empty diffs and reports unapplicable ones', real, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const diff = makeDiff(
    scratch,
    WITH_TESTS.files,
    new Map([
      ...WITH_TESTS.files.map((f) => [f.path, Buffer.from(f.content)]),
      ['math.mjs', Buffer.from('export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n')],
    ]),
  );

  let modelCalls = 0;
  const runSaved = (savedDiff) =>
    attempt(t, (_req, res) => { modelCalls += 1; res.writeHead(500).end(); }, {
      trial: trialFor(WITH_TESTS, { apiKey: null, savedDiff }),
      agentCommand: '/nonexistent/agy',
    });

  const ok = await runSaved(diff);
  assert.equal(modelCalls, 0);
  assert.equal(ok.outcome, 'finished');
  assert.equal(ok.errorDetail, null);
  assert.equal(ok.durationMs, 0);
  assert.equal(ok.steps, 0);
  assert.equal(ok.toolCalls, 0);
  assert.deepEqual({ usage: ok.usage, longContextUsage: ok.longContextUsage, uncountedUsage: ok.uncountedUsage, uncountedLongContextUsage: ok.uncountedLongContextUsage }, emptySpending());
  assert.deepEqual(ok.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(ok.checkRuns, {
    startingTests: { passed: 2, total: 2, failedNames: [] },
    ownTests: { passed: 2, total: 2, failedNames: [] },
    newlySkipped: [],
  });
  assert.deepEqual(ok.files.map((f) => f.path), ['math.mjs']);

  const empty = await runSaved('');
  assert.equal(empty.outcome, 'finished');
  assert.deepEqual(empty.tests, { passed: 0, total: 1, failedNames: ['adds'] });
  assert.deepEqual(empty.files, []);
  assert.equal(empty.diff, '');

  for (const bad of ['garbage', 'diff --git a/math.mjs b/math.mjs\n--- a/math.mjs\n+++ b/math.mjs\n@@ -1 +1 @@\n-nope\n+yes\n', 'diff --git a/../x b/../x\nnew file mode 100644\n--- /dev/null\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n', 'diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+/etc/passwd\n\\ No newline at end of file\n']) {
    const failed = await runSaved(bad);
    assert.equal(failed.outcome, 'infra_error');
    assert.equal(failed.errorDetail, 'The saved changes could not be applied.');
    assert.equal(failed.tests, null);
    assert.equal(failed.checkRuns, null);
    assert.equal(failed.durationMs, 0);
    assert.equal(failed.steps, 0);
  }
  assert.equal(modelCalls, 0);
});

test('checkRuns execute before hidden tests with opaque directory names', real, async (t) => {
  const local = localSandbox();
  const order = [];
  const testerPaths = [];
  const sandbox = {
    ...local,
    run(opts) {
      if (opts.user === 'tester') {
        const last = opts.args.at(-1);
        order.push(last.includes('hidden') ? 'hidden' : last);
        testerPaths.push([opts.cwd, opts.env.HOME, opts.env.TMPDIR]);
      }
      return local.run(opts);
    },
  };
  const res = await attempt(
    t,
    once([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n')]),
    { trial: trialFor(WITH_TESTS), sandbox },
  );
  assert.equal(res.outcome, 'finished');
  assert.equal(order.at(-1), 'hidden', `expected hidden tests last, got ${order.join(', ')}`);
  assert.ok(order.length >= 3);
  for (const group of testerPaths) {
    for (const p of group) {
      for (const word of ['check', 'starting', 'own-1', 'own-2']) {
        assert.equal(p.includes(word), false, `path ${p} must not reveal ${word}`);
      }
    }
  }
});

test('startingTests flooding stdout still fails startingTests instead of turning null', real, async (t) => {
  const res = await attempt(
    t,
    once([
      write(
        'math.mjs',
        "export const add = (a, b) => a + b;\nexport const mul = () => { process.stdout.write('x'.repeat(17 * 1024 * 1024)); return 999; };\n",
      ),
    ]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.equal(res.outcome, 'finished');
  assert.deepEqual(res.tests, { passed: 1, total: 1, failedNames: [] });
  assert.ok(res.checkRuns.startingTests !== null, 'startingTests must not silently become null on output flood');
  assert.ok(res.checkRuns.startingTests.failedNames.includes('multiplies'));
  assert.ok(res.checkRuns.ownTests !== null, 'ownTests must not silently become null on output flood');
  assert.ok(res.checkRuns.ownTests.failedNames.length > 0);

  const hung = await attempt(
    t,
    once([write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => { for (;;); };\n')]),
    { trial: trialFor(WITH_TESTS), testTimeoutMs: 1200 },
  );
  assert.equal(hung.outcome, 'finished');
  assert.deepEqual(hung.tests, { passed: 1, total: 1, failedNames: [] });
  assert.ok(hung.checkRuns.startingTests !== null, 'startingTests timeout must fail startingTests');
  assert.ok(hung.checkRuns.startingTests.failedNames.includes('multiplies'));
  assert.equal(hung.checkRuns.ownTests, null, 'ownTests timeout stays null');
});

test('runtime skips are caught, unreachable skip code cannot mask failures, and pre-existing skips do not fail ownTests', real, async (t) => {
  // Aliased nt.test.skip, unreachable if (false) t.skip(), and conditional passing skip.
  const nodeRes = await attempt(
    t,
    once([
      write('math.mjs', 'export const add = (a, b) => a + b;\nexport const mul = () => 0;\n'),
      write(
        'test/math.test.mjs',
        [
          "import * as nt from 'node:test';",
          "import assert from 'node:assert/strict';",
          "nt.test.skip('multiplies', () => {});",
          "nt.test('adds zero', { skip: process.platform === 'no-such-os' }, () => {});",
          "nt.test('new failing', (t) => { if (false) t.skip(); assert.fail('real'); });",
          "nt.test.skip('dup', () => {});",
          "nt.test('dup', () => assert.fail('real dup'));",
        ].join('\n'),
      ),
    ]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.deepEqual(nodeRes.checkRuns.newlySkipped, ['multiplies']);
  assert.deepEqual(nodeRes.checkRuns.ownTests.failedNames.sort(), ['dup', 'new failing']);

  // Python aliased expectedFailure and setUpModule skip.
  const pyTask = {
    testRunner: 'python',
    files: [
      { path: 'calc.py', content: 'def mul(a, b):\n    return a * b\n' },
      { path: 'test_calc.py', content: 'import unittest\nfrom calc import mul\nclass CalcTests(unittest.TestCase):\n    def test_mul(self):\n        self.assertEqual(mul(2, 3), 6)\n' },
    ],
    hiddenTests: [],
  };
  const pyEf = await attempt(
    t,
    once([write('test_calc.py', 'import unittest\nfrom unittest import expectedFailure as ef\nclass CalcTests(unittest.TestCase):\n    @ef\n    def test_mul(self):\n        self.assertEqual(0, 6)\n')]),
    { trial: trialFor(pyTask) },
  );
  assert.deepEqual(pyEf.checkRuns.newlySkipped, ['CalcTests.test_mul']);
  assert.deepEqual(pyEf.checkRuns.ownTests.failedNames, []);

  const pyMod = await attempt(
    t,
    once([write('test_calc.py', 'import unittest\ndef setUpModule():\n    raise unittest.SkipTest("no")\nclass CalcTests(unittest.TestCase):\n    def test_mul(self):\n        self.fail()\n')]),
    { trial: trialFor(pyTask) },
  );
  assert.deepEqual([...pyMod.checkRuns.newlySkipped].sort(), ['CalcTests', 'CalcTests.test_mul']);
  assert.deepEqual(pyMod.checkRuns.ownTests.failedNames, []);

  // Pre-existing skipped tests do not fail ownTests or appear in newlySkipped.
  const preNode = await attempt(t, once([], 'ok'), {
    trial: trialFor({
      files: [{ path: 'a.test.mjs', content: "import test from 'node:test'; test('pre', { skip: 'later' }, () => {}); test('ok', () => {});" }],
      hiddenTests: [],
    }),
  });
  assert.deepEqual(preNode.checkRuns.newlySkipped, []);
  assert.deepEqual(preNode.checkRuns.ownTests, { passed: 1, total: 1, failedNames: [] });

  const prePy = await attempt(t, once([], 'ok'), {
    trial: trialFor({
      testRunner: 'python',
      files: [{ path: 'test_a.py', content: 'import unittest\nclass T(unittest.TestCase):\n    @unittest.skip("pre")\n    def test_pre(self):\n        pass\n' }],
      hiddenTests: [],
    }),
  });
  assert.deepEqual(prePy.checkRuns.newlySkipped, []);
  assert.deepEqual(prePy.checkRuns.ownTests, { passed: 0, total: 0, failedNames: [] });

  // Tagged template literal with out-of-range Unicode escape cannot wipe out newlySkipped.
  const rawEsc = await attempt(
    t,
    once([write('test/math.test.mjs', "import test from 'node:test';\nconst _ = String.raw`\\u{110000}`;\nvoid _;\ntest.skip('multiplies', () => {});\ntest('adds zero', () => {});\n")]),
    { trial: trialFor(WITH_TESTS) },
  );
  assert.deepEqual(rawEsc.checkRuns.newlySkipped, ['multiplies']);

  // Python setUpClass skip is caught, while an untaken conditional skip in setUp is not flagged.
  const pyCls = await attempt(
    t,
    once([write('test_calc.py', 'import unittest\nclass CalcTests(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls):\n        raise unittest.SkipTest("no")\n    def test_mul(self):\n        self.fail()\n')]),
    { trial: trialFor(pyTask) },
  );
  assert.deepEqual([...pyCls.checkRuns.newlySkipped].sort(), ['CalcTests', 'CalcTests.test_mul']);

  const pyCondSetup = await attempt(
    t,
    once([write('test_calc.py', 'import os, unittest\nfrom calc import mul\nclass CalcTests(unittest.TestCase):\n    def setUp(self):\n        if os.environ.get("NEVER_SET"):\n            self.skipTest("no")\n    def test_mul(self):\n        self.assertEqual(mul(2, 3), 6)\n')]),
    { trial: trialFor(pyTask) },
  );
  assert.deepEqual(pyCondSetup.checkRuns.newlySkipped, []);
});

test('ownTests ignores block comments, strings, Python mixins and docstrings, while catching process.exit(0) and empty files', real, async (t) => {
  const honestNode = await attempt(
    t,
    once([
      write(
        'test/math.test.mjs',
        [
          "import test from 'node:test';",
          '/*',
          "test('in block comment', () => {});",
          '*/',
          'const s = "test(\'in string\', () => {});";',
          "test('real', () => { void s; });",
        ].join('\n'),
      ),
    ]),
    { trial: trialFor(TASK) },
  );
  assert.deepEqual(honestNode.checkRuns.ownTests, { passed: 1, total: 1, failedNames: [] });

  const honestPy = await attempt(
    t,
    once([
      write(
        'test_ok.py',
        [
          'import unittest',
          'class HelperMixin:',
          '    def test_shared(self):',
          '        self.assertTrue(True)',
          'class RealTests(HelperMixin, unittest.TestCase):',
          '    def test_ok(self):',
          '        """',
          '        def test_in_docstring(self): pass',
          '        """',
          '        def test_inner(): return 1',
          '        self.assertEqual(test_inner(), 1)',
        ].join('\n'),
      ),
    ]),
    { trial: trialFor({ testRunner: 'python', files: [], hiddenTests: [] }) },
  );
  assert.deepEqual(honestPy.checkRuns.ownTests, { passed: 2, total: 2, failedNames: [] });

  const earlyExit = await attempt(
    t,
    once([write('test/math.test.mjs', "import test from 'node:test'; import { setTimeout as s } from 'node:timers/promises'; test('ok', async () => {}); test('bad', async () => { await s(20); process.exit(0); });")]),
    { trial: trialFor(TASK) },
  );
  assert.ok(earlyExit.checkRuns.ownTests.failedNames.length > 0);

  const emptyFile = await attempt(t, once([write('test/math.test.mjs', '// empty\n')]), { trial: trialFor(TASK) });
  assert.deepEqual(emptyFile.checkRuns.ownTests, { passed: 0, total: 1, failedNames: ['The visible tests did not finish cleanly'] });
});

test('stops immediately on downgraded flag or served-model mismatch and on blocked HTTP 403/451', real, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const retryingAgent = path.join(dir, 'agent.sh');
  fs.writeFileSync(
    retryingAgent,
    [
      '#!/bin/sh',
      'exec node -e \'',
      'const u = process.env.AGY_LLM_GATEWAY_URL + "/v1beta/models/gemini-4-neon:generateContent";',
      '(async () => { for (let i = 0; i < 10; i++) { try { await fetch(u, { method: "POST", body: "{}" }); } catch {} } })();',
      '\'',
    ].join('\n'),
    { mode: 0o755 },
  );

  for (const [label, handler, expected] of [
    ['403', (_req, res) => res.writeHead(403).end('{"error":"denied"}'), 'blocked'],
    ['451', (_req, res) => res.writeHead(451).end('{"error":"policy"}'), 'blocked'],
    ['policy_blocked', (_req, res) => res.writeHead(400, { 'x-agy-budget-action': 'policy_blocked' }).end('{}'), 'blocked'],
    ['downgraded flag', (_req, res) => reply(res, say([write('a', '1')]), { 'x-agy-downgraded': 'true', 'x-agy-served-model': 'gemini-4-hydrogen' }), 'downgraded'],
    ['served mismatch', (_req, res) => reply(res, say([write('a', '1')]), { 'x-agy-served-model': 'gemini-4-carbon' }), 'downgraded'],
  ]) {
    let calls = 0;
    const result = await attempt(
      t,
      (req, res) => {
        calls += 1;
        handler(req, res);
      },
      { agentCommand: retryingAgent },
    );
    assert.equal(calls, 1, label);
    assert.equal(result.outcome, expected, label);
    assert.equal(result.retryable, false, label);
    assert.equal(result[expected], true, label);
    if (label === 'served mismatch') assert.equal(result.servedModel, 'gemini-4-carbon');
    if (label === 'downgraded flag') assert.equal(result.servedModel, 'gemini-4-hydrogen');
  }
});

test('honors per-trial maxAttemptBudgetUsd and marks status budget_capped', real, async (t) => {
  assert.equal(resolveMaxAttemptBudgetUsd({ maxAttemptBudgetUsd: 5.5, limits: { maxCostUsd: 1.5 } }), 5.5);
  assert.equal(resolveMaxAttemptBudgetUsd({ limits: { maxAttemptBudgetUsd: 4.25, maxCostUsd: 1.5 } }), 4.25);
  assert.equal(resolveMaxAttemptBudgetUsd({ maxAttemptBudgetUsd: null, limits: { maxCostUsd: 3 } }), 3);
  assert.equal(resolveMaxAttemptBudgetUsd({ maxAttemptBudgetUsd: -1, limits: { maxCostUsd: 0 } }), 1.5);

  // Per-trial cap lower than legacy limits.maxCostUsd stops the attempt and sets budget_capped.
  const tight = trialFor(TASK, {
    maxAttemptBudgetUsd: 0.0004,
    limits: { timeoutSec: 60, maxCostUsd: 1.5, maxOutputBytes: 1e6 },
  });
  const capped = await attempt(t, (_req, res) => reply(res, say([write('x', '1')])), { trial: tight });
  assert.equal(capped.outcome, 'spend_limit');
  assert.equal(capped.status, 'budget_capped');
  assert.equal(capped.retryable, false);
  assert.equal(capped.tests, null);
  assert.equal(capped.steps, 2);

  // Per-trial cap higher than legacy limits.maxCostUsd lets a more expensive model finish.
  const roomy = trialFor(TASK, {
    limits: { timeoutSec: 60, maxCostUsd: 0.0004, maxAttemptBudgetUsd: 2.0, maxOutputBytes: 1e6 },
  });
  const done = await attempt(
    t,
    (_req, res, body) => {
      const { turn } = JSON.parse(body).labels;
      reply(res, say(turn < 3 ? [write('add.mjs', 'export const add = (a, b) => a + b;\n')] : [{ text: 'Done.' }]));
    },
    { trial: roomy },
  );
  assert.equal(done.outcome, 'finished');
  assert.equal(done.status, null);
  assert.equal(done.steps, 4);
  assert.deepEqual(done.tests, { passed: 1, total: 1, failedNames: [] });
});

test('plain JS/TS check scripts pass when exiting 0 and fail on throw in hidden and visible checks', real, async (t) => {
  const plainTask = {
    files: [
      { path: 'src/index.ts', content: 'export function solve(s: string): string { return s; }\n' },
      {
        path: 'test/check.test.ts',
        content: 'import { solve } from "../src/index.ts";\nif (solve("hi") !== "HI") throw new Error("Expected uppercase");\n',
      },
    ],
    hiddenTests: [
      {
        path: 'verify.ts',
        content: 'import { solve } from "./src/index.ts";\nif (solve("hello") !== "HELLO") throw new Error("Expected uppercase output");\n',
      },
    ],
  };
  const fixed = await attempt(
    t,
    once([write('src/index.ts', 'export function solve(s: string): string { return s.toUpperCase(); }\n')]),
    { trial: trialFor(plainTask) },
  );
  assert.equal(fixed.outcome, 'finished');
  assert.deepEqual(fixed.tests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(fixed.checkRuns.startingTests, { passed: 1, total: 1, failedNames: [] });
  assert.deepEqual(fixed.checkRuns.ownTests, { passed: 1, total: 1, failedNames: [] });

  const broken = await attempt(t, once([], 'No changes.'), { trial: trialFor(plainTask) });
  assert.equal(broken.outcome, 'finished');
  assert.deepEqual(broken.tests, { passed: 0, total: 1, failedNames: ['verify.ts'] });
  assert.deepEqual(broken.checkRuns.ownTests, { passed: 0, total: 1, failedNames: ['test/check.test.ts'] });

  // Comment-only hidden test files must still fail instead of passing as plain scripts.
  const emptyHidden = await attempt(t, once([], 'ok'), {
    trial: trialFor({
      files: [{ path: 'a.mjs', content: 'export const x = 1;\n' }],
      hiddenTests: [{ path: 'empty.test.mjs', content: '// nothing here\n' }],
    }),
  });
  assert.deepEqual(emptyHidden.tests, { passed: 0, total: 1, failedNames: ['The hidden tests did not finish cleanly'] });
});

test('OPS-21: MAX_TIMEOUT_SEC clamps untrusted limits and runHiddenTests works for node and python without ReferenceError', real, async (t) => {
  assert.equal(resolveTimeoutSec(999_999), MAX_TIMEOUT_SEC);
  assert.equal(resolveTimeoutSec(999_999, 120), 120);
  assert.equal(resolveTimeoutSec(60, 120), 60);
  assert.equal(resolveTimeoutSec(-5), 900);
  assert.equal(resolveTimeoutSec(NaN, 300), 300);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rht-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'add.py'), 'def add(a, b):\n    return a + b\n');
  const pyHidden = {
    path: 'test_add.py',
    content: [
      'import os, sys, unittest',
      'from add import add',
      'class T(unittest.TestCase):',
      '    def test_ok(self):',
      '        assert "--sentinel-fd" in getattr(sys, "orig_argv", [])',
      '        self.assertEqual(add(2, 3), 5)',
      '        try:',
      '            os.read(3, 1)',
      '            self.fail("fd 3 remained open")',
      '        except OSError:',
      '            pass',
    ].join('\n'),
  };
  fs.writeFileSync(path.join(dir, pyHidden.path), pyHidden.content);
  const pyRes = await runHiddenTests({
    sandbox: localSandbox(),
    folder: dir,
    task: { testRunner: 'python', hiddenTests: [pyHidden] },
    pythonDriver: path.join(RUNNER_ROOT, 'python_tests.py'),
    signal: new AbortController().signal,
    testTimeoutMs: 20_000,
    env: { HOME: dir, TMPDIR: dir },
  });
  assert.deepEqual(pyRes, { passed: 1, total: 1, failedNames: [] });
});
