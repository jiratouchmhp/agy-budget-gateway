import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addRequest, costUsd, emptySpending, spendingUsd, usageFromMetadata } from '../lib/limits.mjs';
import { createModelProxy, normalizeModelFamily, sameModelFamily } from '../lib/proxy.mjs';
import { cleanRequest, observedEffort } from '../lib/request.mjs';
import { frame, listen, RATES, reply } from './helpers.mjs';

const CALL = '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse';
const xhigh = { generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } };
const usage = (input, cached, output, thinking) => ({
  promptTokenCount: input,
  cachedContentTokenCount: cached,
  candidatesTokenCount: output,
  thoughtsTokenCount: thinking,
});

async function setup(t, handler, options = {}) {
  const upstream = await listen(handler);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
  const socketPath = path.join(dir, 's.sock');
  const proxy = createModelProxy({
    upstreamUrl: upstream.url,
    apiKey: 'sk-real',
    modelId: 'gemini-4-neon',
    agyModelId: 'gemini-4-neon-xhigh',
    rates: RATES,
    maxCostUsd: 1,
    ...options,
  });
  await proxy.listen(socketPath);
  t.after(async () => {
    await proxy.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true });
  });
  const send = (url, { method = 'POST', body = xhigh, headers = {} } = {}) =>
    new Promise((resolve) => {
      const req = http.request({ socketPath, path: url, method, headers, agent: false }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d) => (text += d));
        res.on('close', () => resolve({ status: res.statusCode, text, complete: res.complete }));
        res.on('error', () => {});
      });
      req.on('error', () => resolve({ status: 0 }));
      req.end(method === 'GET' ? undefined : JSON.stringify(body));
    });
  return { proxy, send };
}

test('adds the key and surface, and drops what the agent sent', async (t) => {
  let seen;
  const { send } = await setup(t, (req, res) => {
    seen = req.headers;
    reply(res, [{ candidates: [] }]);
  });
  await send(CALL, {
    headers: { authorization: 'Bearer guess', 'x-goog-api-key': 'guess', 'x-agy-client-surface': 'api', 'x-agy-team-id': 'x' },
  });
  assert.equal(seen.authorization, 'Bearer sk-real');
  assert.equal(seen['x-agy-client-surface'], 'ops-eval-runner');
  assert.equal(seen['x-goog-api-key'], undefined);
  assert.equal(seen['x-agy-team-id'], undefined);
});

test('refuses other models, paths and methods without calling the Gateway', async (t) => {
  let calls = 0;
  const { proxy, send } = await setup(t, (_req, res) => {
    calls += 1;
    reply(res, []);
  });
  const refused = [
    ['/v1beta/models/gemini-4-carbon:streamGenerateContent'],
    ['/v1beta/models/gemini-4-neon-low:generateContent'],
    ['/v1beta/models/gemini-4-neon:countTokens'],
    ['/v1beta/models/gemini-4-neon%2f..:generateContent'],
    ['/v1beta/models/../../agy-broker/evals/claim'],
    ['/agy-broker/evals/claim'],
    ['/v1/chat/completions'],
    [CALL, { method: 'PUT' }],
    ['/v1beta/models/gemini-4-neon', { method: 'GET' }],
  ];
  for (const [url, options] of refused) assert.equal((await send(url, options)).status, 403, url);
  assert.equal(calls, 0);
  assert.equal(proxy.report().refused, refused.length);
  assert.equal((await send('/v1beta/models?key=x', { method: 'GET' })).status, 200);
  assert.equal(proxy.report().steps, 0);
});

test('takes the last usage of each answer and adds answers up', async (t) => {
  const { proxy, send } = await setup(t, (_req, res) =>
    reply(
      res,
      [
        { usageMetadata: usage(1000, 0, 1, 0), candidates: [{ content: { parts: [{ text: 'a' }] } }] },
        { usageMetadata: usage(1000, 400, 20, 300), candidates: [{ content: { parts: [{ functionCall: { name: 'x' } }] } }] },
        { candidates: [] },
      ],
      { 'x-agy-served-model': 'gemini-4-neon', 'x-agy-requested-model': 'gemini-4-neon', 'x-agy-budget-action': 'allowed' },
    ),
  );
  await send(CALL);
  await send(CALL);
  const report = proxy.report();
  assert.deepEqual(report.usage, { inputTokens: 2000, cachedTokens: 800, outputTokens: 40, thinkingTokens: 600 });
  assert.equal(report.steps, 2);
  assert.equal(report.toolCalls, 2);
  assert.deepEqual(report.observedEfforts, ['xhigh']);
  assert.deepEqual(report.servedModels, ['gemini-4-neon']);
  assert.equal(report.downgraded || report.blocked, false);
});

test('reads frames cut anywhere, including inside a character', async (t) => {
  const text = Buffer.from(frame({ usageMetadata: usage(7, 0, 3, 0), modelVersion: 'é' }));
  const { proxy, send } = await setup(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const byte of text) {
      res.write(Buffer.from([byte]));
      await new Promise((r) => setImmediate(r));
    }
    res.end();
  });
  const answer = await send(CALL);
  assert.equal(answer.text, text.toString());
  assert.equal(proxy.report().usage.inputTokens, 7);
  assert.deepEqual(proxy.report().servedModels, ['é']);
});

test('streams the answer as it arrives', async (t) => {
  let release;
  const { proxy } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ n: 1 }));
    release = () => res.end(frame({ n: 2 }));
  });
  const socketPath = proxy.address();
  await new Promise((resolve) => {
    const req = http.request({ socketPath, path: CALL, method: 'POST' }, (res) => {
      res.once('data', (d) => {
        assert.match(String(d), /"n":1/);
        release();
        res.resume().on('end', resolve);
      });
    });
    req.end('{}');
  });
});

test('passes 429 and 503 back, records them, and forgets them after a good answer', async (t) => {
  const plan = [429, 503, 200];
  const { proxy, send } = await setup(t, (_req, res) => {
    const status = plan.shift();
    if (status === 200) return reply(res, [{ usageMetadata: usage(1, 0, 1, 0) }]);
    res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1', 'x-agy-rate-limit-scope': 'org', 'x-agy-budget-action': status === 429 ? 'blocked' : 'allowed' });
    res.end('{"error":{"code":1}}');
  });
  assert.equal((await send(CALL)).status, 429);
  assert.equal((await send(CALL)).status, 503);
  assert.equal(proxy.report().lastCallError.status, 503);
  await send(CALL);
  const report = proxy.report();
  assert.equal(report.lastCallError, null);
  assert.equal(report.errors.length, 2);
  assert.equal(report.steps, 1);
  assert.equal(report.blocked, false, 'a rate limit is not a block');
});

test('counts the cost of an answer that was blocked after the model wrote it', async (t) => {
  let promptCalls = 0;
  const promptProxy = await setup(t, (_req, res) => {
    promptCalls += 1;
    res.writeHead(400, { 'content-type': 'application/json', 'x-agy-error-code': 'MODEL_ARMOR_PROMPT_BLOCKED', 'x-agy-model-armor-verdict': 'BLOCKED' });
    res.end('{"error":{"code":400}}');
  });
  await promptProxy.send(CALL);
  assert.equal(promptProxy.proxy.spentUsd(), 0, 'a blocked prompt never reached the model');
  assert.equal(promptProxy.proxy.report().blocked, true);
  assert.equal((await promptProxy.send(CALL)).status, 403, 'subsequent call is refused after a block');
  assert.equal(promptCalls, 1);

  let responseCalls = 0;
  const responseProxy = await setup(t, (_req, res) => {
    responseCalls += 1;
    res.writeHead(400, { 'content-type': 'application/json', 'x-agy-error-code': 'MODEL_ARMOR_RESPONSE_BLOCKED', 'x-agy-model-armor-verdict': 'BLOCKED' });
    res.end('{"error":{"code":400}}');
  });
  await responseProxy.send(CALL);
  assert.ok(responseProxy.proxy.spentUsd() > 0);
  assert.equal(responseProxy.proxy.report().blocked, true);
  assert.equal(responseProxy.proxy.report().missingUsage, 1);
  assert.equal((await responseProxy.send(CALL)).status, 403);
  assert.equal(responseCalls, 1);
});

test('counts a blocked answer when only the body says so and stops further calls', async (t) => {
  let calls = 0;
  let blockedEvents = 0;
  const { proxy, send } = await setup(
    t,
    (_req, res) => {
      calls += 1;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"MODEL_ARMOR_RESPONSE_BLOCKED: Response blocked by Enterprise Model Armor policy.","code":"400"}}');
    },
    { onBlocked: () => (blockedEvents += 1) },
  );
  await send(CALL);
  assert.ok(proxy.spentUsd() > 0);
  assert.equal(proxy.report().blocked, true);
  assert.equal(blockedEvents, 1);
  assert.equal((await send(CALL)).status, 403);
  assert.equal(calls, 1);
});

test('notices a cheaper model and a budget block and stops immediately', async (t) => {
  let downCalls = 0;
  let downgradedEvents = 0;
  const down = await setup(
    t,
    (_req, res) => {
      downCalls += 1;
      reply(res, [], {
        'x-agy-budget-action': 'downgraded',
        'x-agy-requested-model': 'gemini-4-neon',
        'x-agy-served-model': 'gemini-4-carbon',
      });
    },
    { onDowngraded: () => (downgradedEvents += 1) },
  );
  assert.equal((await down.send(CALL)).status, 403);
  assert.equal(down.proxy.report().downgraded, true);
  assert.equal(down.proxy.report().blocked, false);
  assert.equal(down.proxy.report().servedModel, 'gemini-4-carbon');
  assert.equal(downgradedEvents, 1);
  assert.equal((await down.send(CALL)).status, 403);
  assert.equal(downCalls, 1);

  let blockCalls = 0;
  let blockedEvents = 0;
  const blocked = await setup(
    t,
    (_req, res) => {
      blockCalls += 1;
      reply(res, [], { 'x-agy-budget-action': 'blocked' });
    },
    { onBlocked: () => (blockedEvents += 1) },
  );
  assert.equal((await blocked.send(CALL)).status, 403);
  assert.equal(blocked.proxy.report().blocked, true);
  assert.equal(blockedEvents, 1);
  assert.equal((await blocked.send(CALL)).status, 403);
  assert.equal(blockCalls, 1);
});

test('detects x-agy-downgraded flag and served-model family mismatch, while allowing dated builds', async (t) => {
  assert.equal(normalizeModelFamily('projects/p/locations/l/publishers/google/models/gemini-4-neon-xhigh@001'), 'gemini-4-neon');
  assert.equal(sameModelFamily('gemini-4-neon', 'vertex_ai/gemini-4-neon-20261001'), true);
  assert.equal(sameModelFamily('gemini-4-neon-xhigh', 'gemini-4-neon'), true);
  assert.equal(sameModelFamily('gemini-4-neon', 'gemini-4-hydrogen'), false);
  assert.equal(sameModelFamily('gemini-4-neon', 'gemini-4-neon-lite'), false);

  // Dated build and effort-stripped served model do not trigger downgrade.
  const ok = await setup(t, (_req, res) =>
    reply(res, [{ usageMetadata: usage(1, 0, 1, 0) }], {
      'x-agy-requested-model': 'gemini-4-neon-xhigh',
      'x-agy-served-model': 'vertex_ai/gemini-4-neon-20261001',
      'x-agy-downgraded': 'false',
    }),
  );
  assert.equal((await ok.send(CALL)).status, 200);
  assert.equal(ok.proxy.report().downgraded, false);

  // X-AGY-Downgraded: true halts on the first response.
  let flagCalls = 0;
  const flagged = await setup(
    t,
    (_req, res) => {
      flagCalls += 1;
      reply(res, [{ candidates: [] }], { 'x-agy-downgraded': 'true', 'x-agy-served-model': 'gemini-4-hydrogen' });
    },
    { maxCostUsd: 0.0001 },
  );
  await flagged.send(CALL);
  await flagged.send(CALL);
  assert.equal(flagCalls, 1);
  assert.equal(flagged.proxy.report().downgraded, true);
  assert.equal(flagged.proxy.report().spendLimitHit, false, 'downgrade is not misclassified as spend limit');
  assert.equal(flagged.proxy.report().servedModel, 'gemini-4-hydrogen');

  // X-AGY-Served-Model mismatch without X-AGY-Requested-Model compares against modelId.
  let switchCalls = 0;
  const switched = await setup(t, (_req, res) => {
    switchCalls += 1;
    reply(res, [{ candidates: [] }], { 'x-agy-served-model': 'gemini-4-hydrogen' });
  });
  await switched.send(CALL);
  await switched.send(CALL);
  assert.equal(switchCalls, 1);
  assert.equal(switched.proxy.report().downgraded, true);
  assert.equal(switched.proxy.report().servedModel, 'gemini-4-hydrogen');

  // Gateway 429 EVAL_BUDGET_DOWNGRADE_BLOCKED sends X-AGY-Block-Category: budget with
  // X-AGY-Budget-Action: downgraded; classify as downgraded (not blocked) with zero spend.
  let gwCalls = 0;
  let gwDowngraded = 0;
  let gwBlocked = 0;
  const gw = await setup(
    t,
    (_req, res) => {
      gwCalls += 1;
      res.writeHead(429, {
        'content-type': 'application/json',
        'x-agy-error-code': 'EVAL_BUDGET_DOWNGRADE_BLOCKED',
        'x-agy-block-category': 'budget',
        'x-agy-budget-action': 'downgraded',
        'x-agy-requested-model': 'gemini-4-neon',
        'x-agy-served-model': 'gemini-4-neon',
        'x-agy-downgrade-target': 'gemini-4-hydrogen',
      });
      res.end('{"detail":"EVAL_BUDGET_DOWNGRADE_BLOCKED"}');
    },
    { onDowngraded: () => (gwDowngraded += 1), onBlocked: () => (gwBlocked += 1) },
  );
  await gw.send(CALL);
  await gw.send(CALL);
  assert.equal(gwCalls, 1);
  assert.equal(gwDowngraded, 1);
  assert.equal(gwBlocked, 0);
  assert.equal(gw.proxy.spentUsd(), 0);
  assert.equal(gw.proxy.report().downgraded, true);
  assert.equal(gw.proxy.report().blocked, false);
  assert.equal(gw.proxy.report().downgradeTarget, 'gemini-4-hydrogen');
});

test('treats 403, 451, policy_blocked, and budget 429 as non-retryable blocks, not transient guardrail 503', async (t) => {
  for (const [status, headers] of [
    [403, {}],
    [451, {}],
    [400, { 'x-agy-budget-action': 'policy_blocked' }],
    [429, { 'x-agy-budget-action': 'blocked', 'x-agy-error-code': 'BUDGET_EXCEEDED' }],
  ]) {
    let calls = 0;
    let blockedEvents = 0;
    const { proxy, send } = await setup(
      t,
      (_req, res) => {
        calls += 1;
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end('{"error":{"message":"blocked"}}');
      },
      { onBlocked: () => (blockedEvents += 1) },
    );
    const first = await send(CALL);
    const second = await send(CALL);
    assert.equal(calls, 1, `status=${status} headers=${JSON.stringify(headers)}`);
    assert.equal(first.status, status);
    assert.equal(second.status, 403);
    assert.equal(blockedEvents, 1);
    assert.equal(proxy.report().blocked, true);
    assert.equal(proxy.report().lastCallError.status, status);
  }

  // Transient Model Armor 503 outage must NOT mark the attempt blocked.
  const plan = [503, 200];
  const transient = await setup(t, (_req, res) => {
    const code = plan.shift();
    if (code === 200) return reply(res, [{ usageMetadata: usage(1, 0, 1, 0) }]);
    res.writeHead(503, {
      'content-type': 'application/json',
      'x-agy-error-code': 'MODEL_ARMOR_UNAVAILABLE',
      'x-agy-block-category': 'guardrail',
    });
    res.end('{"error":{"code":"MODEL_ARMOR_UNAVAILABLE"}}');
  });
  assert.equal((await transient.send(CALL)).status, 503);
  assert.equal(transient.proxy.report().blocked, false);
  assert.equal((await transient.send(CALL)).status, 200);
  assert.equal(transient.proxy.report().steps, 1);
});

test('stops mid-stream on SSE Model Armor block without flipping spendLimitHit', async (t) => {
  let blockedEvents = 0;
  let calls = 0;
  const { proxy, send } = await setup(
    t,
    (_req, res) => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame({ error: { code: 'MODEL_ARMOR_RESPONSE_BLOCKED', message: 'blocked' } }));
    },
    { maxCostUsd: 0.0001, onBlocked: () => (blockedEvents += 1) },
  );
  await send(CALL);
  assert.equal(blockedEvents, 1);
  assert.equal(proxy.report().blocked, true);
  assert.equal(proxy.report().spendLimitHit, false);
  assert.ok(proxy.spentUsd() > 0);
  assert.equal((await send(CALL)).status, 403);
  assert.equal(calls, 1);
});

test('stops in the middle of an answer when the spend limit is reached', async (t) => {
  let stopped = 0;
  const { proxy, send } = await setup(
    t,
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame({ usageMetadata: usage(1000, 0, 0, 90_000) }));
      setTimeout(() => res.write(frame({ usageMetadata: usage(1000, 0, 0, 120_000) })), 20);
    },
    { onSpendLimit: () => (stopped += 1) },
  );
  const answer = await send(CALL);
  assert.equal(answer.complete, false);
  assert.equal(stopped, 1);
  const report = proxy.report();
  assert.equal(report.spendLimitHit, true);
  assert.equal(report.usage.thinkingTokens, 120_000);
  assert.equal((await send(CALL)).status, 403);
});

test('answers without a token count still use up the spend limit', async (t) => {
  const { proxy, send } = await setup(t, (_req, res) => reply(res, [{ text: 'x'.repeat(4000) }]), { maxCostUsd: 0.005 });
  await send(CALL);
  assert.equal(proxy.report().missingUsage, 1);
  assert.equal(proxy.report().usage.outputTokens, 0);
  assert.equal(proxy.report().spendLimitHit, true);
});

test('reports an unreachable Gateway as an outage', async (t) => {
  const { proxy, send } = await setup(t, () => {}, { upstreamUrl: 'http://127.0.0.1:1' });
  assert.equal((await send(CALL)).status, 502);
  assert.equal(proxy.report().lastCallError.status, 0);
});

test('effort is read like the Gateway reads it', () => {
  const cases = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'effort_cases.json'), 'utf8'));
  for (const { model, body, effort } of cases) {
    assert.equal(observedEffort(model, body, 'no-such-model'), effort ?? 'default', JSON.stringify({ model, body }));
  }
  assert.equal(observedEffort('claude-opus-5-5-max', { generationConfig: { thinkingConfig: { thinkingLevel: 200 } } }, 'claude-opus-5-5'), 'max');
  assert.equal(observedEffort('gemini-4-neon', xhigh, 'gemini-4-neon'), 'xhigh');
  assert.equal(observedEffort('flash', { generationConfig: { thinkingConfig: { thinkingBudget: -1 } } }, 'flash'), 'default');
  assert.equal(observedEffort('model-high', {}, 'model-high'), 'default');
});

test('cost bills cached tokens once and thinking as output', () => {
  const u = usageFromMetadata(usage(1_000_000, 500_000, 100_000, 100_000));
  assert.ok(Math.abs(costUsd(u, RATES) - (0.5 + 0.05 + 1 + 1)) < 1e-9);
  assert.equal(usageFromMetadata({ promptTokenCount: 5, cachedContentTokenCount: 9 }).cachedTokens, 5);
});

const hangUp = (socketPath, ms) =>
  new Promise((resolve) => {
    const req = http.request({ socketPath, path: CALL, method: 'POST', agent: false }, () => {});
    req.on('error', () => {});
    req.on('close', resolve);
    req.end(JSON.stringify(xhigh));
    setTimeout(() => req.destroy(), ms);
  });

test('a call the agent abandons still counts, before and after the answer starts', async (t) => {
  let calls = 0;
  const { proxy } = await setup(t, () => (calls += 1));
  for (let i = 0; i < 3; i += 1) await hangUp(proxy.address(), 40);
  await new Promise((r) => setTimeout(r, 50));
  const report = proxy.report();
  assert.equal(calls, 3);
  assert.equal(report.missingUsage, 3);
  assert.equal(report.usage.outputTokens, 0);
  assert.equal(report.uncountedUsage.outputTokens, 6000);
  assert.ok(proxy.spentUsd() >= 0.06);
});

test('refused calls cost nothing', async (t) => {
  const { proxy, send } = await setup(t, (_req, res) => res.writeHead(503).end());
  await send(CALL);
  assert.equal(proxy.spentUsd(), 0);
});

test('parallel calls wait for their turn and cannot run past the limit together', async (t) => {
  let calls = 0;
  let open = 0;
  let most = 0;
  const { proxy, send } = await setup(
    t,
    (_req, res) => {
      calls += 1;
      open += 1;
      most = Math.max(most, open);
      setTimeout(() => {
        open -= 1;
        reply(res, [{ usageMetadata: usage(0, 0, 40_000, 0) }]);
      }, 20);
    },
    { maxCostUsd: 1.5 },
  );
  const answers = await Promise.all(Array.from({ length: 20 }, () => send(CALL)));
  assert.ok(most <= 4, `${most} at once`);
  assert.equal(calls, 4, 'each costs $0.40');
  assert.equal(answers.filter((a) => a.status === 403).length, 16);
  assert.ok(proxy.spentUsd() <= 1.6 + 1e-9);
  assert.equal(proxy.report().spendLimitHit, true);
});

test('open calls count in what a heartbeat reports', async (t) => {
  const { proxy } = await setup(t, () => {});
  hangUp(proxy.address(), 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(proxy.spending().uncountedUsage.outputTokens, 2000);
  assert.equal(proxy.spentUsd(), 0);
});

test('takes provider tools out and refuses file links, other models and text that is not JSON', async (t) => {
  const bodies = [];
  const { proxy, send } = await setup(t, (_req, res, body) => {
    bodies.push(JSON.parse(body));
    reply(res, []);
  });
  const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];
  const declared = { functionDeclarations: [{ name: 'ls' }] };
  await send(CALL, {
    body: {
      model: 'models/gemini-4-neon-xhigh',
      contents,
      tools: [{ googleSearch: {} }, { urlContext: {}, ...declared }, { codeExecution: {} }],
      config: { tools: [{ google_search: {} }] },
      cachedContent: 'cachedContents/1',
      web_search_options: {},
    },
  });
  assert.deepEqual(bodies, [{ contents, tools: [declared] }]);
  assert.deepEqual(proxy.report().dropped.sort(), ['cachedContent', 'config.tools', 'tools.codeExecution', 'tools.googleSearch', 'tools.urlContext', 'web_search_options']);

  const link = { fileData: { fileUri: 'https://example.com/x' } };
  for (const body of [
    { contents, model: 'other-model' },
    { contents: [{ parts: [link] }] },
    { contents: { parts: [{ file_data: link.fileData }] } },
    { contents: [{ parts: [{ functionResponse: { name: 'x', parts: [link] } }] }] },
    { systemInstruction: { parts: [link] } },
  ]) {
    assert.equal((await send(CALL, { body })).status, 403, JSON.stringify(body));
  }
  assert.equal(cleanRequest(Buffer.from('tools=1'), new Set()).status, 400);
  assert.equal(cleanRequest(Buffer.from('[]'), new Set()).status, 400);
  assert.equal(bodies.length, 1);
  // A tool result may talk about files.
  const talk = { contents: [{ parts: [{ functionCall: { name: 'w', args: { fileData: 'text' } } }] }] };
  assert.equal((await send(CALL, { body: talk })).status, 200);
});

test('very long requests are priced one by one', () => {
  const rates = { ...RATES, longContextThreshold: 100_000, longContextMultiplier: 5 };
  const short = usageFromMetadata(usage(90_000, 0, 1000, 0));
  const long = usageFromMetadata(usage(150_000, 120_000, 1000, 500));
  let spending = emptySpending();
  for (const u of [short, short, long]) spending = addRequest(spending, u, rates);
  assert.equal(spending.usage.inputTokens, 330_000);
  assert.deepEqual(spending.longContextUsage, long);
  assert.ok(Math.abs(spendingUsd(spending, rates) - (2 * costUsd(short, RATES) + 5 * costUsd(long, RATES))) < 1e-9);
});

test('OPS-08: GET /v1beta/models is cached, single-flight, size-bounded, rate-limited, and respects halt', async (t) => {
  let upstreamCalls = 0;
  let releaseFirst;
  const { proxy, send } = await setup(
    t,
    (_req, res) => {
      upstreamCalls += 1;
      releaseFirst = () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"models":[{"name":"models/gemini-4-neon"}]}');
      };
    },
    { modelsCacheTtlMs: 60_000, maxModelsRequests: 5, maxModelsWaiters: 2 },
  );

  // Concurrent requests share one upstream fetch and overflow waiters get 429.
  const p1 = send('/v1beta/models?a=1', { method: 'GET' });
  const p2 = send('/v1beta/models?a=2', { method: 'GET' });
  await new Promise((r) => setTimeout(r, 20));
  const pOverflow = await send('/v1beta/models?a=3', { method: 'GET' });
  assert.equal(pOverflow.status, 429);
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(upstreamCalls, 1);

  // Subsequent hits are served from cache until maxModelsRequests is reached.
  for (let i = 0; i < 3; i += 1) assert.equal((await send('/v1beta/models', { method: 'GET' })).status, 200);
  assert.equal(upstreamCalls, 1);
  assert.equal((await send('/v1beta/models', { method: 'GET' })).status, 429);
  assert.equal(proxy.report().steps, 0);

  // Oversized /v1beta/models response returns 502 and is not cached.
  let bigCalls = 0;
  const big = await setup(
    t,
    (_req, res) => {
      bigCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(2048));
    },
    { maxModelsBytes: 512 },
  );
  assert.equal((await big.send('/v1beta/models', { method: 'GET' })).status, 502);
  assert.equal(bigCalls, 1);

  // Halted proxy refuses GET /v1beta/models too.
  let haltedCalls = 0;
  const halted = await setup(t, (req, res) => {
    haltedCalls += 1;
    if (req.method === 'POST') return res.writeHead(403).end('{"error":"blocked"}');
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[]}');
  });
  assert.equal((await halted.send(CALL)).status, 403);
  assert.equal((await halted.send('/v1beta/models', { method: 'GET' })).status, 403);
  assert.equal(haltedCalls, 1);
});

test('OPS-21: upstream HTTP socket timeout returns 504 on stalled POST and GET /v1beta/models', async (t) => {
  const { proxy, send } = await setup(t, () => {}, { upstreamTimeoutMs: 60 });
  const postRes = await send(CALL);
  assert.equal(postRes.status, 504);
  assert.equal(proxy.report().lastCallError.status, 504);
  const getRes = await send('/v1beta/models', { method: 'GET' });
  assert.equal(getRes.status, 504);
});
