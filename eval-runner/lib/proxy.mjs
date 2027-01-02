// The only way out of the agent's sandbox. Listens on a unix socket, lets through calls to
// the one assigned model, adds the key, and keeps count of tokens, cost and errors.
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { addRequest, emptySpending, spendingUsd, usageFromMetadata } from './limits.mjs';
import { cleanRequest, observedEffort } from './request.mjs';
import { buildRequestParams } from './tls.mjs';

const MODEL_CALL = /^\/v1beta\/models\/([A-Za-z0-9._@-]+):(streamGenerateContent|generateContent)$/;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_WAITING_BYTES = 64 * 1024 * 1024;
const MAX_PARALLEL_CALLS = 4;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 180_000;
export const MODELS_CACHE_TTL_MS = 60_000;
export const MAX_MODELS_RESPONSE_BYTES = 1 * 1024 * 1024;
export const MAX_MODELS_REQUESTS = 64;
export const MAX_MODELS_WAITERS = 16;
// Assumed length of an answer that was cut off or has not arrived yet.
const ASSUMED_OUTPUT_TOKENS = 2000;
const PASSED_HEADERS = ['content-type', 'retry-after'];
const PROVIDER_PREFIX =
  /^(?:(?:vertex_ai|gemini|models|google|openai_compatible|openai|anthropic|xai|meta|mistralai|mistral|deepseek-ai|deepseek|azure|qwen|bedrock|groq|together_ai|together|openrouter|ai21|zai-org|zai|writer|moonshotai|moonshot|minimaxai|minimax)\/)+/i;
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
const BLOCKED_ERROR_RE = /(?:MODEL_ARMOR(?!_(?:UNAVAILABLE|RATE_LIMITED)\b)|BUDGET_EXCEEDED|POLICY_BLOCKED)/i;
const HALT_MESSAGES = {
  spend_limit: 'The spend limit for this attempt is used up.',
  blocked: 'The Gateway blocked a model call.',
  downgraded: 'The Gateway answered with a different model.',
};

const firstHeader = (value) => String(Array.isArray(value) ? value[0] : (value ?? '')).trim();

/** Strips publisher paths, provider prefixes, version tags, and trailing effort suffixes. */
export function normalizeModelFamily(modelId) {
  let normalized = String(modelId ?? '').trim();
  if (!normalized) return '';
  const pubIdx = normalized.lastIndexOf('/models/');
  if (pubIdx !== -1) normalized = normalized.slice(pubIdx + '/models/'.length);
  normalized = normalized.replace(/@[a-z0-9._-]+$/i, '');
  normalized = normalized.replace(PROVIDER_PREFIX, '');
  normalized = normalized.replace(EFFORT_SUFFIX, '');
  return normalized.toLowerCase();
}

/** True when `served` is the same model family as `requested` (allowing dated builds). */
export function sameModelFamily(requested, served) {
  const want = normalizeModelFamily(requested);
  const got = normalizeModelFamily(served);
  if (!want || !got) return true;
  return got === want || (got.startsWith(want) && /^[-@]\d{3,}/.test(got.slice(want.length)));
}

/** Reads usage, tool calls and errors out of a response while it streams past. */
export function createResponseReader(contentType) {
  const isSse = /event-stream/i.test(contentType ?? '');
  const decoder = new StringDecoder('utf8');
  const seen = { usage: null, toolCalls: 0, modelVersion: null, error: null };
  let buffer = '';
  let overflow = false;

  const readFrame = (frame) => {
    if (!frame || typeof frame !== 'object') return;
    if (frame.usageMetadata) seen.usage = usageFromMetadata(frame.usageMetadata);
    if (frame.modelVersion) seen.modelVersion = String(frame.modelVersion);
    if (frame.error) seen.error = JSON.stringify(frame.error).slice(0, 500);
    for (const candidate of frame.candidates ?? []) {
      for (const part of candidate?.content?.parts ?? []) if (part?.functionCall) seen.toolCalls += 1;
    }
  };
  const readJson = (text) => {
    try {
      const parsed = JSON.parse(text);
      for (const frame of Array.isArray(parsed) ? parsed : [parsed]) readFrame(frame);
    } catch {
      // Not JSON, for example "[DONE]" or a cut-off frame.
    }
  };
  const readLine = (line) => {
    if (line.startsWith('data:')) readJson(line.slice(5));
  };

  return {
    seen,
    push(chunk) {
      if (overflow) return;
      buffer += decoder.write(chunk);
      if (isSse) {
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        lines.forEach(readLine);
      }
      if (buffer.length > MAX_BODY_BYTES) {
        overflow = true;
        buffer = '';
      }
    },
    end() {
      if (isSse) readLine(buffer);
      else readJson(buffer);
      buffer = '';
    },
  };
}

export function createModelProxy({
  upstreamUrl,
  apiKey,
  modelId,
  agyModelId,
  rates,
  maxCostUsd,
  upstreamTimeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  modelsCacheTtlMs = MODELS_CACHE_TTL_MS,
  maxModelsBytes = MAX_MODELS_RESPONSE_BYTES,
  maxModelsRequests = MAX_MODELS_REQUESTS,
  maxModelsWaiters = MAX_MODELS_WAITERS,
  tlsConfig = null,
  onSpendLimit = () => {},
  onDowngraded = () => {},
  onBlocked = () => {},
}) {
  const upstream = new URL(upstreamUrl);
  const prefix = upstream.pathname.replace(/\/+$/, '');
  const effectiveUpstreamTimeoutMs =
    Number.isFinite(Number(upstreamTimeoutMs)) && Number(upstreamTimeoutMs) > 0
      ? Number(upstreamTimeoutMs)
      : DEFAULT_UPSTREAM_TIMEOUT_MS;
  const allowedModels = new Set([modelId, agyModelId]);
  const live = new Set();
  const stats = {
    steps: 0,
    toolCalls: 0,
    refused: 0,
    dropped: new Set(),
    missingUsage: 0,
    downgraded: false,
    blocked: false,
    spendLimitHit: false,
    observedEfforts: new Set(),
    servedModels: new Set(),
    downgradeTarget: null,
    errors: [],
    lastCallError: null,
  };
  let haltReason = null;
  let settled = emptySpending();
  let dearestCallUsd = 0;
  let sequence = 0;
  let lastFinished = 0;
  const waiting = [];
  let heldBytes = 0;
  let modelsCache = null;
  let modelsRequests = 0;
  let modelsInFlight = null;
  const modelsWaiters = [];

  const priceOf = (usage, options) => spendingUsd(addRequest(emptySpending(), usage, rates, options), rates);
  /** Everything used so far. With `reserve`, calls still open count with what they are expected to cost. */
  const spending = ({ reserve = false } = {}) => {
    let total = settled;
    for (const call of live) {
      const reported = call.reader?.seen.usage;
      if (reported) total = addRequest(total, reported, rates);
      else if (reserve && call.model) total = addRequest(total, call.estimate(), rates, { estimated: true });
    }
    return total;
  };
  const spentUsd = () => spendingUsd(spending(), rates);
  const reservedUsd = () => {
    let total = 0;
    for (const call of live) {
      if (!call.model) continue;
      const reported = call.reader?.seen.usage;
      // Calls of one attempt are alike, so the dearest so far is the best guess for the rest.
      const expected = Math.max(call.expectedUsd, dearestCallUsd);
      total += Math.max(0, expected - (reported ? priceOf(reported) : 0));
    }
    return total;
  };

  const refuse = (res, status, message, extraHeaders = {}) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    res.writeHead(status, { ...extraHeaders, 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: { code: status, status: 'PERMISSION_DENIED', message } }));
  };

  const halt = (reason) => {
    if (haltReason) return;
    haltReason = reason;
    if (reason === 'spend_limit') onSpendLimit();
    else if (reason === 'blocked') onBlocked();
    else if (reason === 'downgraded') onDowngraded();
    for (const call of [...live]) call.stop();
    startWaiting();
  };

  const checkSpend = () => {
    if (haltReason || stats.spendLimitHit || spentUsd() < maxCostUsd) return;
    stats.spendLimitHit = true;
    halt('spend_limit');
  };

  const checkPolicyHalt = () => {
    if (stats.blocked) halt('blocked');
    else if (stats.downgraded) halt('downgraded');
  };

  function readHeaders(status, headers) {
    const action = firstHeader(headers['x-agy-budget-action']).toLowerCase();
    const downgradedFlag = firstHeader(headers['x-agy-downgraded']).toLowerCase();
    const errorCode = firstHeader(headers['x-agy-error-code']).toUpperCase();
    const blockCategory = firstHeader(headers['x-agy-block-category']).toLowerCase();
    const requested = firstHeader(headers['x-agy-requested-model']);
    const served = firstHeader(headers['x-agy-served-model']);
    const downgradeTarget = firstHeader(headers['x-agy-downgrade-target']);
    if (served) stats.servedModels.add(served.slice(0, 160));
    if (downgradeTarget) stats.downgradeTarget = downgradeTarget.slice(0, 160);

    const rateLimited =
      status === 429 && (Boolean(firstHeader(headers['x-agy-rate-limit-scope'])) || blockCategory === 'rate_limit');
    const screened = firstHeader(headers['x-agy-model-armor-verdict']).toUpperCase() === 'BLOCKED';
    const transientGuardrail =
      status === 503 || errorCode === 'MODEL_ARMOR_UNAVAILABLE' || errorCode === 'MODEL_ARMOR_RATE_LIMITED';
    const isDowngradeRejection = action === 'downgraded' || errorCode === 'EVAL_BUDGET_DOWNGRADE_BLOCKED';
    const policyErrorCode =
      errorCode === 'POLICY_BLOCKED' ||
      errorCode === 'BUDGET_EXCEEDED' ||
      errorCode === 'REQUEST_COST_LIMIT_EXCEEDED' ||
      (errorCode.startsWith('MODEL_ARMOR_') && errorCode.endsWith('_BLOCKED'));
    const policyCategory =
      !rateLimited &&
      !transientGuardrail &&
      !isDowngradeRejection &&
      (blockCategory === 'guardrail' ||
        blockCategory === 'model_policy' ||
        blockCategory === 'tool_policy' ||
        blockCategory === 'policy' ||
        blockCategory === 'budget');

    if (
      status === 403 ||
      status === 451 ||
      screened ||
      action === 'policy_blocked' ||
      policyErrorCode ||
      policyCategory ||
      (action === 'blocked' && !rateLimited)
    ) {
      stats.blocked = true;
    }

    const modelSwitched = Boolean(served) && !sameModelFamily(requested || modelId, served);
    if (isDowngradeRejection || downgradedFlag === 'true' || downgradedFlag === '1' || modelSwitched) {
      stats.downgraded = true;
    }
  }

  /** Starts what fits: a few calls at once, and only while their expected cost stays in the limit. */
  function startWaiting() {
    while (waiting.length) {
      const next = waiting[0];
      const stopped = Boolean(haltReason) || stats.spendLimitHit || spentUsd() >= maxCostUsd;
      if (!stopped) {
        const open = [...live].filter((call) => call.model).length;
        const expected = Math.max(next.expectedUsd, dearestCallUsd);
        // A lone call may always start; it is stopped as soon as it passes the limit.
        if (open >= MAX_PARALLEL_CALLS) return;
        if (open > 0 && spentUsd() + reservedUsd() + expected > maxCostUsd) return;
      }
      waiting.shift();
      heldBytes -= next.body.length;
      if (stopped) {
        if (!haltReason) checkSpend();
        refuse(next.res, 403, HALT_MESSAGES[haltReason] ?? HALT_MESSAGES.spend_limit);
      } else forward(next);
    }
  }

  function forward({ req, res, path, model = null, body = Buffer.alloc(0), expectedUsd = 0 }) {
    const order = (sequence += 1);
    const call = { model, expectedUsd, reader: null, stop: () => {}, estimate: null };
    let sentBytes = 0;
    let status = 0;
    let connected = false;
    let done = false;
    let ended = false;
    let answerBlocked = false;
    call.estimate = () => ({
      inputTokens: Math.ceil(body.length / 4),
      cachedTokens: 0,
      outputTokens: Math.max(Math.ceil(sentBytes / 4), ended && !answerBlocked ? 0 : ASSUMED_OUTPUT_TOKENS),
      thinkingTokens: 0,
    });

    const finish = (error, { stopped = false } = {}) => {
      if (done) return;
      done = true;
      live.delete(call);
      if (!model) return;
      const seen = call.reader?.seen;
      const usage = seen?.usage ?? null;
      // Some Gateway routes name the block only in the body.
      if (/MODEL_ARMOR_RESPONSE_BLOCKED/.test(seen?.error ?? '')) answerBlocked = true;
      if (usage) {
        settled = addRequest(settled, usage, rates);
        dearestCallUsd = Math.max(dearestCallUsd, priceOf(usage));
      } else if (status === 200 || answerBlocked || (status === 0 && connected)) {
        // The Gateway may still charge for this, also when the agent hung up before the answer or
        // the answer was blocked after the model wrote it. It charges nothing for calls it refused.
        stats.missingUsage += 1;
        settled = addRequest(settled, call.estimate(), rates, { estimated: true });
      }
      const failure = error ?? (seen?.error ? { status, detail: seen.error } : null);
      if (seen) {
        stats.toolCalls += seen.toolCalls;
        if (seen.modelVersion && !stats.servedModels.size) stats.servedModels.add(seen.modelVersion);
        if (seen.error && BLOCKED_ERROR_RE.test(seen.error)) stats.blocked = true;
      }
      if (status === 200 && !failure) stats.steps += 1;
      if (failure && stats.errors.length < 200) stats.errors.push(failure);
      if (order > lastFinished && !stopped) {
        lastFinished = order;
        stats.lastCallError = failure;
      }
      checkPolicyHalt();
      checkSpend();
      startWaiting();
    };

    const headers = {
      host: upstream.host,
      accept: req.headers.accept ?? '*/*',
      'accept-encoding': 'identity',
      authorization: `Bearer ${apiKey}`,
      'x-agy-client-surface': 'ops-eval-runner',
    };
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (body.length) headers['content-length'] = body.length;

    const { transport, options: reqOptions } = buildRequestParams(upstream, {
      method: req.method,
      pathAndQuery: prefix + path,
      headers,
      timeout: effectiveUpstreamTimeoutMs,
      tlsConfig,
    });
    const up = transport.request(
      reqOptions,
      (upRes) => {
        status = upRes.statusCode ?? 502;
        if (model) {
          answerBlocked = firstHeader(upRes.headers['x-agy-error-code']).toUpperCase() === 'MODEL_ARMOR_RESPONSE_BLOCKED';
          readHeaders(status, upRes.headers);
          call.reader = createResponseReader(upRes.headers['content-type']);
        }
        const out = {};
        for (const [key, value] of Object.entries(upRes.headers)) {
          if (PASSED_HEADERS.includes(key) || key.startsWith('x-agy-')) out[key] = value;
        }
        if (model && (stats.blocked || stats.downgraded)) {
          const reason = stats.blocked ? 'blocked' : 'downgraded';
          const initialError = status >= 400 ? { status, detail: `HTTP ${status}` } : null;
          if (initialError) {
            if (stats.errors.length < 200) stats.errors.push(initialError);
            if (order > lastFinished) {
              lastFinished = order;
              stats.lastCallError = initialError;
            }
          }
          upRes.on('error', () => {});
          refuse(res, reason === 'blocked' && status >= 400 ? status : 403, HALT_MESSAGES[reason], out);
          halt(reason);
          return;
        }
        res.writeHead(status, out);
        upRes.on('data', (chunk) => {
          sentBytes += chunk.length;
          call.reader?.push(chunk);
          if (!res.write(chunk)) {
            upRes.pause();
            res.once('drain', () => upRes.resume());
          }
          if (model) {
            const errText = call.reader?.seen.error ?? '';
            if (errText && BLOCKED_ERROR_RE.test(errText)) {
              if (/MODEL_ARMOR_RESPONSE_BLOCKED/i.test(errText)) answerBlocked = true;
              stats.blocked = true;
              halt('blocked');
              return;
            }
            checkSpend();
          }
        });
        upRes.on('end', () => {
          ended = true;
          call.reader?.end();
          res.end();
          finish(status === 200 ? null : { status, detail: `HTTP ${status}` });
        });
        upRes.on('error', (err) => {
          res.destroy();
          finish({ status: 0, detail: err.message });
        });
      },
    );
    call.stop = () => {
      up.destroy();
      if (!res.writableEnded) res.destroy();
      finish(null, { stopped: true });
    };
    live.add(call);

    up.setTimeout(effectiveUpstreamTimeoutMs, () => {
      up.destroy(Object.assign(new Error('Upstream request timed out'), { code: 'ETIMEDOUT' }));
    });
    up.on('socket', (socket) => {
      if (!socket.connecting) connected = true;
      else socket.once('connect', () => (connected = true));
    });
    up.on('error', (err) => {
      if (done) return;
      const isTimeout = err?.code === 'ETIMEDOUT';
      const sentBefore = res.headersSent;
      if (!sentBefore) {
        const errStatus = isTimeout ? 504 : 502;
        res.writeHead(errStatus, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: errStatus,
              status: isTimeout ? 'DEADLINE_EXCEEDED' : 'UNAVAILABLE',
              message: isTimeout ? 'Upstream request timed out' : 'No answer',
            },
          }),
        );
      } else if (!res.writableEnded) res.destroy();
      finish({ status: isTimeout && !sentBefore ? 504 : 0, detail: err.message });
    });
    // The agent hung up: stop paying for an answer nobody reads.
    res.on('close', () => {
      if (!done) call.stop();
    });

    up.end(body);
  }

  /** Reads the whole request first, so nothing leaves before it is checked. */
  function receive(req, res, { path, model }) {
    const chunks = [];
    let size = 0;
    let closed = false;
    const reject = (status, message) => {
      closed = true;
      heldBytes -= size;
      stats.refused += 1;
      req.resume();
      refuse(res, status, message);
    };
    req.on('data', (chunk) => {
      if (closed) return;
      size += chunk.length;
      heldBytes += chunk.length;
      chunks.push(chunk);
      if (size > MAX_BODY_BYTES || heldBytes > MAX_WAITING_BYTES) reject(413, 'The request is too large.');
    });
    req.on('error', () => {
      if (!closed) reject(400, 'The request was cut off.');
    });
    req.on('end', () => {
      if (closed) return;
      const checked = cleanRequest(Buffer.concat(chunks), allowedModels);
      if (checked.error) return reject(checked.status, checked.error);
      closed = true;
      heldBytes += checked.body.length - size;
      for (const name of checked.dropped) if (stats.dropped.size < 50) stats.dropped.add(name);
      stats.observedEfforts.add(observedEffort(model, checked.parsed, modelId));
      const entry = { req, res, path, model, body: checked.body };
      entry.expectedUsd = priceOf({
        inputTokens: Math.ceil(checked.body.length / 4),
        cachedTokens: 0,
        outputTokens: ASSUMED_OUTPUT_TOKENS,
        thinkingTokens: 0,
      });
      waiting.push(entry);
      res.on('close', () => {
        const at = waiting.indexOf(entry);
        if (at === -1) return;
        waiting.splice(at, 1);
        heldBytes -= entry.body.length;
      });
      startWaiting();
    });
  }

  function flushModelsWaiters(deliver) {
    for (const waiter of modelsWaiters.splice(0)) {
      if (waiter.destroyed || waiter.writableEnded) continue;
      deliver(waiter);
    }
  }

  /** Serves cached, single-flight, bounded `GET /v1beta/models` subject to halt/spend checks. */
  function handleModels(req, res) {
    if (haltReason || stats.spendLimitHit || spentUsd() >= maxCostUsd) {
      if (!haltReason) checkSpend();
      return refuse(res, 403, HALT_MESSAGES[haltReason] ?? HALT_MESSAGES.spend_limit);
    }
    if (modelsRequests >= maxModelsRequests) {
      stats.refused += 1;
      return refuse(res, 429, 'Too many model list requests.', { 'retry-after': '60' });
    }
    if (modelsCache && Date.now() < modelsCache.expiresAt) {
      modelsRequests += 1;
      res.writeHead(modelsCache.status, { ...modelsCache.headers, 'content-length': modelsCache.body.length });
      res.end(modelsCache.body);
      return;
    }
    if (modelsInFlight) {
      if (modelsWaiters.length >= maxModelsWaiters) {
        stats.refused += 1;
        return refuse(res, 429, 'Too many concurrent model list requests.', { 'retry-after': '1' });
      }
      modelsRequests += 1;
      modelsWaiters.push(res);
      res.on('close', () => {
        const idx = modelsWaiters.indexOf(res);
        if (idx !== -1) modelsWaiters.splice(idx, 1);
        if (modelsWaiters.length === 0) modelsInFlight?.stop();
      });
      return;
    }

    modelsRequests += 1;
    modelsWaiters.push(res);
    const headers = {
      host: upstream.host,
      accept: req.headers.accept ?? '*/*',
      'accept-encoding': 'identity',
      authorization: `Bearer ${apiKey}`,
      'x-agy-client-surface': 'ops-eval-runner',
    };
    const modelsTimeoutMs = Math.min(effectiveUpstreamTimeoutMs, 30_000);
    const { transport, options: reqOptions } = buildRequestParams(upstream, {
      method: 'GET',
      pathAndQuery: `${prefix}/v1beta/models`,
      headers,
      timeout: modelsTimeoutMs,
      tlsConfig,
    });
    let finished = false;
    const finishModels = () => {
      if (finished) return false;
      finished = true;
      live.delete(call);
      modelsInFlight = null;
      return true;
    };
    const sendError = (status, code, message) => {
      if (!finishModels()) return;
      flushModelsWaiters((w) => {
        if (!w.headersSent) {
          w.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
          w.end(JSON.stringify({ error: { code: status, status: code, message } }));
        } else {
          w.destroy();
        }
      });
    };

    const up = transport.request(reqOptions, (upRes) => {
      const status = upRes.statusCode ?? 502;
      const out = {};
      for (const [key, value] of Object.entries(upRes.headers)) {
        if (PASSED_HEADERS.includes(key) || key.startsWith('x-agy-')) out[key] = value;
      }
      const chunks = [];
      let size = 0;
      upRes.on('data', (chunk) => {
        if (finished) return;
        size += chunk.length;
        if (size > maxModelsBytes) {
          up.destroy();
          sendError(502, 'UNAVAILABLE', 'Model list response is too large.');
          return;
        }
        chunks.push(chunk);
      });
      upRes.on('end', () => {
        if (!finishModels()) return;
        const body = Buffer.concat(chunks);
        if (status === 200 && modelsCacheTtlMs > 0) {
          modelsCache = { status, headers: out, body, expiresAt: Date.now() + modelsCacheTtlMs };
        }
        flushModelsWaiters((w) => {
          w.writeHead(status, { ...out, 'content-length': body.length });
          w.end(body);
        });
      });
      upRes.on('error', () => sendError(502, 'UNAVAILABLE', 'No answer'));
    });

    const call = {
      model: null,
      stop() {
        if (!finishModels()) return;
        up.destroy();
        flushModelsWaiters((w) => {
          if (haltReason) refuse(w, 403, HALT_MESSAGES[haltReason] ?? HALT_MESSAGES.spend_limit);
          else w.destroy();
        });
      },
    };
    modelsInFlight = call;
    live.add(call);

    up.setTimeout(modelsTimeoutMs, () => {
      up.destroy(Object.assign(new Error('Upstream request timed out'), { code: 'ETIMEDOUT' }));
    });
    up.on('error', (err) => {
      const isTimeout = err?.code === 'ETIMEDOUT';
      sendError(
        isTimeout ? 504 : 502,
        isTimeout ? 'DEADLINE_EXCEEDED' : 'UNAVAILABLE',
        isTimeout ? 'Upstream request timed out' : 'No answer',
      );
    });
    res.on('close', () => {
      const idx = modelsWaiters.indexOf(res);
      if (idx !== -1) modelsWaiters.splice(idx, 1);
      if (!finished && modelsWaiters.length === 0) call.stop();
    });
    up.end();
  }

  const server = http.createServer((req, res) => {
    const [path, query = ''] = String(req.url).split('?');
    if (req.method === 'GET' && path === '/v1beta/models') {
      req.resume();
      return handleModels(req, res);
    }
    const match = req.method === 'POST' ? MODEL_CALL.exec(path) : null;
    if (!match || !allowedModels.has(match[1])) {
      stats.refused += 1;
      req.resume();
      return refuse(res, 403, 'Only the assigned model is available here.');
    }
    if (haltReason || stats.spendLimitHit || spentUsd() >= maxCostUsd) {
      req.resume();
      if (!haltReason) checkSpend();
      return refuse(res, 403, HALT_MESSAGES[haltReason] ?? HALT_MESSAGES.spend_limit);
    }
    const sse = new URLSearchParams(query).get('alt') === 'sse' ? '?alt=sse' : '';
    return receive(req, res, { path: path + sse, model: match[1] });
  });
  server.requestTimeout = 0;

  return {
    listen: (socketPath) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      }),
    async close() {
      for (const { res, body } of waiting.splice(0)) {
        heldBytes -= body.length;
        res.destroy();
      }
      for (const call of [...live]) call.stop();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
    address: () => server.address(),
    spentUsd,
    spending: () => spending({ reserve: true }),
    report: () => {
      const servedModels = [...stats.servedModels].slice(0, 32);
      return {
        ...stats,
        ...spending({ reserve: true }),
        dropped: [...stats.dropped],
        observedEfforts: [...stats.observedEfforts].slice(0, 32),
        servedModels,
        servedModel: servedModels.at(-1) ?? null,
      };
    },
  };
}
