// The only way out of the agent's sandbox. Listens on a unix socket, lets through calls to
// the one assigned model, adds the key, and keeps count of tokens, cost and errors.
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { addRequest, emptySpending, spendingUsd, usageFromMetadata } from './limits.mjs';
import { cleanRequest, observedEffort } from './request.mjs';

const MODEL_CALL = /^\/v1beta\/models\/([A-Za-z0-9._@-]+):(streamGenerateContent|generateContent)$/;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_WAITING_BYTES = 64 * 1024 * 1024;
const MAX_PARALLEL_CALLS = 4;
// Assumed length of an answer that was cut off or has not arrived yet.
const ASSUMED_OUTPUT_TOKENS = 2000;
const PASSED_HEADERS = ['content-type', 'retry-after'];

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
  onSpendLimit = () => {},
}) {
  const upstream = new URL(upstreamUrl);
  const prefix = upstream.pathname.replace(/\/+$/, '');
  const transport = upstream.protocol === 'https:' ? https : http;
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
    errors: [],
    lastCallError: null,
  };
  let settled = emptySpending();
  let dearestCallUsd = 0;
  let sequence = 0;
  let lastFinished = 0;
  const waiting = [];
  let heldBytes = 0;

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

  const refuse = (res, status, message) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: { code: status, status: 'PERMISSION_DENIED', message } }));
  };

  const checkSpend = () => {
    if (stats.spendLimitHit || spentUsd() < maxCostUsd) return;
    stats.spendLimitHit = true;
    onSpendLimit();
    for (const call of live) call.stop();
    startWaiting();
  };

  function readHeaders(status, headers) {
    const action = String(headers['x-agy-budget-action'] ?? '').toLowerCase();
    const requested = headers['x-agy-requested-model'];
    const served = headers['x-agy-served-model'];
    if (served) stats.servedModels.add(String(served).slice(0, 160));
    if (action === 'downgraded' || (requested && served && requested !== served)) {
      stats.downgraded = true;
    }
    const rateLimited = status === 429 && headers['x-agy-rate-limit-scope'];
    const screened = String(headers['x-agy-model-armor-verdict'] ?? '').toUpperCase() === 'BLOCKED';
    if (screened || (action === 'blocked' && !rateLimited)) stats.blocked = true;
  }

  /** Starts what fits: a few calls at once, and only while their expected cost stays in the limit. */
  function startWaiting() {
    while (waiting.length) {
      const next = waiting[0];
      const outOfMoney = stats.spendLimitHit || spentUsd() >= maxCostUsd;
      if (!outOfMoney) {
        const open = [...live].filter((call) => call.model).length;
        const expected = Math.max(next.expectedUsd, dearestCallUsd);
        // A lone call may always start; it is stopped as soon as it passes the limit.
        if (open >= MAX_PARALLEL_CALLS) return;
        if (open > 0 && spentUsd() + reservedUsd() + expected > maxCostUsd) return;
      }
      waiting.shift();
      heldBytes -= next.body.length;
      if (outOfMoney) {
        refuse(next.res, 403, 'The spend limit for this attempt is used up.');
        checkSpend();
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
        if (seen.error && /MODEL_ARMOR|BUDGET_EXCEEDED/.test(seen.error)) stats.blocked = true;
      }
      if (status === 200 && !failure) stats.steps += 1;
      if (failure && stats.errors.length < 200) stats.errors.push(failure);
      if (order > lastFinished && !stopped) {
        lastFinished = order;
        stats.lastCallError = failure;
      }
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

    const up = transport.request(
      {
        hostname: upstream.hostname,
        port: upstream.port || undefined,
        method: req.method,
        path: prefix + path,
        headers,
      },
      (upRes) => {
        status = upRes.statusCode ?? 502;
        if (model) {
          readHeaders(status, upRes.headers);
          answerBlocked = upRes.headers['x-agy-error-code'] === 'MODEL_ARMOR_RESPONSE_BLOCKED';
          call.reader = createResponseReader(upRes.headers['content-type']);
        }
        const out = {};
        for (const [key, value] of Object.entries(upRes.headers)) {
          if (PASSED_HEADERS.includes(key) || key.startsWith('x-agy-')) out[key] = value;
        }
        res.writeHead(status, out);
        upRes.on('data', (chunk) => {
          sentBytes += chunk.length;
          call.reader?.push(chunk);
          if (!res.write(chunk)) {
            upRes.pause();
            res.once('drain', () => upRes.resume());
          }
          if (model) checkSpend();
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
      res.destroy();
      finish(null, { stopped: true });
    };
    live.add(call);

    up.on('socket', (socket) => {
      if (!socket.connecting) connected = true;
      else socket.once('connect', () => (connected = true));
    });
    up.on('error', (err) => {
      if (!done && !res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', message: 'No answer' } }));
      } else res.destroy();
      finish({ status: 0, detail: err.message });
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

  const server = http.createServer((req, res) => {
    const [path, query = ''] = String(req.url).split('?');
    if (req.method === 'GET' && path === '/v1beta/models') {
      req.resume();
      return forward({ req, res, path });
    }
    const match = req.method === 'POST' ? MODEL_CALL.exec(path) : null;
    if (!match || !allowedModels.has(match[1])) {
      stats.refused += 1;
      req.resume();
      return refuse(res, 403, 'Only the assigned model is available here.');
    }
    if (stats.spendLimitHit || spentUsd() >= maxCostUsd) {
      req.resume();
      checkSpend();
      return refuse(res, 403, 'The spend limit for this attempt is used up.');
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
    report: () => ({
      ...stats,
      ...spending({ reserve: true }),
      dropped: [...stats.dropped],
      observedEfforts: [...stats.observedEfforts].slice(0, 32),
      servedModels: [...stats.servedModels].slice(0, 32),
    }),
  };
}
