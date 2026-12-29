import assert from 'node:assert/strict';
import test from 'node:test';
import { createProtocolClient, RunOverError } from '../lib/protocol.mjs';
import { readEnvironment, work } from '../run.mjs';
import { listen, trialFor } from './helpers.mjs';

const RESULT = { outcome: 'finished', files: [], diff: '', finalText: '', errorDetail: null, tests: null, checkRuns: null };
const quiet = (t) => t.mock.method(console, 'log', () => {});

async function controlPlane(t, routes) {
  const seen = [];
  const server = await listen((req, res, body) => {
    const route = req.url.split('/').pop();
    seen.push({ route, url: req.url, token: req.headers['x-agy-eval-run-token'], body: JSON.parse(body) });
    const [status, answer] = routes[route](JSON.parse(body));
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}));
  });
  t.after(() => server.close());
  const client = createProtocolClient({ gatewayUrl: `${server.url}/`, runId: 'run', token: 'tok', workerId: 'w', harnessVersion: 'agy 1', retryDelaysMs: [1, 1] });
  return { client, seen };
}

test('takes the token out of the environment', () => {
  const env = { EVAL_RUN_ID: 'r', EVAL_RUN_TOKEN: 'secret', EVAL_GATEWAY_URL: 'https://g', CLOUD_RUN_EXECUTION: 'x'.repeat(200), CLOUD_RUN_TASK_INDEX: '3' };
  const read = readEnvironment(env);
  assert.equal(read.token, 'secret');
  assert.equal(env.EVAL_RUN_TOKEN, undefined);
  assert.ok(read.workerId.length <= 128);
  assert.throws(() => readEnvironment({ EVAL_RUN_TOKEN: 'secret' }), (e) => /EVAL_RUN_ID, EVAL_GATEWAY_URL/.test(e.message) && !e.message.includes('secret'));
});

test('waits, works, reports and ends', async (t) => {
  quiet(t);
  const claims = [{ wait: true }, { trial: trialFor({}) }, { done: true }];
  const { client, seen } = await controlPlane(t, { claim: () => [200, claims.shift()], heartbeat: () => [200, { cancel: false }], result: () => [200, {}] });
  const code = await work({ client, shutdown: new AbortController().signal, waitMs: () => 1, attempt: async () => RESULT });
  assert.equal(code, 0);
  assert.deepEqual(seen.map((s) => s.route), ['claim', 'claim', 'result', 'claim']);
  assert.equal(seen[0].url, '/agy-broker/evals/claim');
  assert.deepEqual(seen[0].body, { runId: 'run', workerId: 'w', harnessVersion: 'agy 1' });
  assert.ok(seen.every((s) => s.token === 'tok'));
  assert.equal(seen[2].body.trialId, 'trial-1');
});

test('a canceled attempt is stopped and not reported', async (t) => {
  quiet(t);
  const claims = [{ trial: trialFor({}) }, { done: true }];
  const { client, seen } = await controlPlane(t, { claim: () => [200, claims.shift()], heartbeat: () => [200, { cancel: true }], result: () => [200, {}] });
  const attempt = (_trial, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(RESULT)));
  assert.equal(await work({ client, shutdown: new AbortController().signal, heartbeatMs: 5, attempt }), 0);
  assert.equal(seen.some((s) => s.route === 'result'), false);
});

test('SIGTERM reports the current attempt and takes no more', async (t) => {
  quiet(t);
  const stop = new AbortController();
  const { client, seen } = await controlPlane(t, { claim: () => [200, { trial: trialFor({}) }], result: () => [200, {}] });
  const attempt = async (_trial, { signal }) => {
    stop.abort();
    assert.equal(signal.aborted, true);
    return { ...RESULT, outcome: 'infra_error' };
  };
  assert.equal(await work({ client, shutdown: stop.signal, attempt }), 143);
  assert.deepEqual(seen.map((s) => s.route), ['claim', 'result']);
});

test('SIGTERM during a re-check skips posting transient infra_error so it can be retried', async (t) => {
  quiet(t);
  const stop = new AbortController();
  const { client, seen } = await controlPlane(t, {
    claim: () => [200, { trial: trialFor({}, { apiKey: null, savedDiff: '' }) }],
    result: () => [200, {}],
  });
  const attempt = async () => {
    stop.abort();
    return { ...RESULT, outcome: 'infra_error', errorDetail: 'The runner was stopped.' };
  };
  assert.equal(await work({ client, shutdown: stop.signal, attempt }), 143);
  assert.deepEqual(seen.map((s) => s.route), ['claim']);

  // A re-check that already finished when SIGTERM arrives is still reported.
  const stop2 = new AbortController();
  const finished = await controlPlane(t, {
    claim: () => [200, { trial: trialFor({}, { apiKey: null, savedDiff: '' }) }],
    result: () => [200, {}],
  });
  assert.equal(
    await work({
      client: finished.client,
      shutdown: stop2.signal,
      attempt: async () => {
        stop2.abort();
        return { ...RESULT, outcome: 'finished' };
      },
    }),
    143,
  );
  assert.deepEqual(finished.seen.map((s) => s.route), ['claim', 'result']);
});

test('a container that cannot be cleaned reports and leaves', async (t) => {
  quiet(t);
  const { client, seen } = await controlPlane(t, { claim: () => [200, { trial: trialFor({}) }], result: () => [200, {}] });
  const attempt = async () => {
    throw new Error('still running');
  };
  assert.equal(await work({ client, shutdown: new AbortController().signal, attempt }), 1);
  assert.equal(seen.at(-1).body.outcome, 'infra_error');
  assert.equal(seen.filter((s) => s.route === 'claim').length, 1);
});

test('an ended run stops the worker quietly, a broken Gateway does not', async (t) => {
  quiet(t);
  const over = await controlPlane(t, { claim: () => [401] });
  assert.equal(await work({ client: over.client, shutdown: new AbortController().signal }), 0);
  assert.equal(over.seen.length, 1);
  const broken = await controlPlane(t, { claim: () => [503] });
  assert.equal(await work({ client: broken.client, shutdown: new AbortController().signal }), 1);
  assert.equal(broken.seen.length, 3);
});

test('a rejected result is sent again without its files', async (t) => {
  const { client, seen } = await controlPlane(t, { result: (body) => (body.files.length ? [413] : [200, {}]), heartbeat: () => [410] });
  await client.result('x', { ...RESULT, files: [{ path: 'a', content: 'b' }], tests: { passed: 1, total: 1, failedNames: [] }, checkRuns: { startingTests: null, ownTests: null, newlySkipped: ['s'] } });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body.tests.passed, 1);
  assert.deepEqual(seen[1].body.checkRuns, { startingTests: null, ownTests: null, newlySkipped: ['s'] });
  assert.match(seen[1].body.errorDetail, /could not be stored/);
  await assert.rejects(client.heartbeat('x'), RunOverError);
});

test('heartbeats say what was used so far, and a failed cleanup reports it too', async (t) => {
  quiet(t);
  const used = { inputTokens: 9, cachedTokens: 0, outputTokens: 1, thinkingTokens: 0 };
  const { client, seen } = await controlPlane(t, { claim: () => [200, { trial: trialFor({}) }], heartbeat: () => [200, { cancel: false }], result: () => [200, {}] });
  const attempt = async (_trial, { meter }) => {
    meter.read = () => ({ usage: used });
    await new Promise((r) => setTimeout(r, 60));
    throw Object.assign(new Error('still running'), { attempt: { ...RESULT, usage: used, tests: { passed: 1, total: 1, failedNames: [] }, checkRuns: { startingTests: null, ownTests: null, newlySkipped: ['x'] } } });
  };
  assert.equal(await work({ client, shutdown: new AbortController().signal, heartbeatMs: 10, attempt }), 1);
  assert.deepEqual(seen.find((s) => s.route === 'heartbeat').body.spending, { usage: used });
  // A heartbeat already on its way can still arrive after the result.
  const sent = seen.find((s) => s.route === 'result').body;
  assert.deepEqual([sent.outcome, sent.tests, sent.checkRuns, sent.usage], ['infra_error', null, null, used]);
});
