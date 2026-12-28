import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agyArgs, decideOutcome, readAgyOutput, runAttempt } from '../lib/attempt.mjs';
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

test('a downgraded or blocked answer is never scored', real, async (t) => {
  for (const action of ['downgraded', 'blocked']) {
    const result = await attempt(t, (_req, res) => reply(res, say([{ text: 'hi' }]), { 'x-agy-budget-action': action }));
    assert.equal(result.outcome, 'infra_error');
    assert.equal(result[action], true);
    assert.equal(result.tests, null);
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
  assert.equal(of({ endedBy: 'abort' }, { spendLimitHit: true }), 'spend_limit');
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

test('each attempt gets its own socket, and the hidden tests sit behind a folder of the test user', real, async (t) => {
  const sockets = [];
  const gates = [];
  const local = localSandbox({ chown: (file, _uid, gid) => gates.push([path.basename(file), gid, fs.statSync(file).mode & 0o777]) });
  const sandbox = { ...local, uids: { agent: local.uids.agent, tester: local.uids.agent }, run: (o) => (o.bridgeSocket && sockets.push(o.bridgeSocket), local.run(o)) };
  for (let i = 0; i < 2; i += 1) await attempt(t, (_req, res) => reply(res, say([{ text: 'ok' }])), { sandbox });
  assert.equal(new Set(sockets.map((s) => path.basename(path.dirname(s)))).size, 2);
  assert.ok(sockets.every((s) => /^[0-9a-f]{32}$/.test(path.basename(path.dirname(s)))));
  assert.deepEqual(gates.filter(([name]) => name === 'check'), Array(2).fill(['check', local.uids.tester, 0o710]));
});

test('a failed cleanup still says what the attempt used', real, async (t) => {
  let calls = 0;
  const sandbox = localSandbox({ killAll: async () => { if ((calls += 1) === 3) throw new Error('still running'); } });
  await assert.rejects(
    attempt(t, (_req, res) => reply(res, say([{ text: 'ok' }])), { sandbox }),
    (err) => err.message === 'still running' && err.attempt.usage.inputTokens === 100,
  );
});
