'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { createDpopProof } = require('./dpopCrypto');
const { createOutboundRequest } = require('./netTransport');

const DEFAULT_IDLE_POLL_MS = 300 * 1000; // 5 minutes
const MIN_POLL_MS = 30 * 1000; // 30 seconds
const MAX_POLL_MS = 300 * 1000; // 5 minutes
const MIN_OVERRIDE_POLL_MS = 15 * 1000; // 15 seconds floor for user setting override
const DEBOUNCE_REFRESH_MS = 2 * 1000; // 2 seconds after local LLM call finishes
const MIN_CLOUD_REFRESH_GAP_MS = 5 * 1000; // avoid redundant non-forced refreshes within 5s
const DEFAULT_USAGE_TIMEOUT_MS = 15 * 1000;
const MAX_RECENT_CALLS = 50;
const MAX_HEAD_BYTES = 4 * 1024; // 4 KiB head capture (Anthropic message_start)
const MAX_TAIL_BYTES = 64 * 1024; // 64 KiB rolling tail capture (GenAI/OpenAI/Anthropic end usage)
const STALE_AFTER_MS = 10 * 60 * 1000; // 10 minutes
const ALERT_THRESHOLDS = Object.freeze([70, 85, 90, 100]);

// Conservative fallback pricing per 1M tokens when gateway spend-delta header is unavailable
const FALLBACK_PRICING_PER_1M = Object.freeze({
  hydrogen: { input: 0.3, cached: 0.075, output: 2.5, thinking: 2.5 },
  flash: { input: 0.3, cached: 0.075, output: 2.5, thinking: 2.5 },
  neon: { input: 1.25, cached: 0.3125, output: 10.0, thinking: 10.0 },
  carbon: { input: 2.5, cached: 0.625, output: 15.0, thinking: 15.0 },
  argon: { input: 2.5, cached: 0.625, output: 15.0, thinking: 15.0 },
  pro: { input: 1.25, cached: 0.3125, output: 10.0, thinking: 10.0 },
  sonnet: { input: 3.0, cached: 0.3, output: 15.0, thinking: 15.0 },
  opus: { input: 15.0, cached: 1.5, output: 75.0, thinking: 75.0 },
  default: { input: 0.5, cached: 0.125, output: 3.0, thinking: 3.0 },
});

function roundNumber(value, decimals = 4) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toFiniteNonNegativeNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number.parseFloat(val.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

function toFiniteInt(val) {
  const num = toFiniteNonNegativeNumber(val);
  return num === null ? 0 : Math.floor(num);
}

/**
 * Performs a lightweight HTTP(S) GET JSON request using Node.js built-ins only.
 * @param {string} targetUrl
 * @param {Record<string, string>} [extraHeaders={}]
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<{ statusCode: number, headers: Record<string, any>, bodyText: string, json: any }>}
 */
function getJsonBuiltin(targetUrl, extraHeaders = {}, timeoutMs = DEFAULT_USAGE_TIMEOUT_MS, netOpts = {}) {
  return new Promise((resolve, reject) => {
    const req = createOutboundRequest(
      targetUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...extraHeaders,
        },
        timeout: timeoutMs,
        ...(netOpts && typeof netOpts === 'object' ? netOpts : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxRespBytes = 2 * 1024 * 1024;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= maxRespBytes) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = bodyText.trim() ? JSON.parse(bodyText) : null;
          } catch {
            json = null;
          }
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers || {},
            bodyText,
            json,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Usage request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

/**
 * Extracts requested model ID from standard GenAI or OpenAI path segments.
 * @param {string} rawPath
 * @returns {string | null}
 */
function extractRequestedModelFromPath(rawPath) {
  const pathStr = String(rawPath || '').split('?')[0].replace(/^\/+/, '');
  const genaiMatch = pathStr.match(/(?:^|\/)models\/([^/:]+)(?::[^/]+)?$/i);
  if (genaiMatch && genaiMatch[1]) {
    try {
      return decodeURIComponent(genaiMatch[1]).trim() || null;
    } catch {
      return genaiMatch[1].trim() || null;
    }
  }
  return null;
}

/**
 * Extracts a single trimmed string header value case-insensitively.
 * @param {Record<string, any> | null | undefined} headers
 * @param {string} name
 * @returns {string | null}
 */
function getHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') {
    return null;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue;
    const raw = Array.isArray(v) ? v[0] : v;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim();
    }
  }
  return null;
}

/**
 * Parses Gateway Live Budget Response Headers (`X-AGY-*`).
 * @param {Record<string, any> | null | undefined} headers
 */
function parseBudgetHeaders(headers) {
  const requestedModel = getHeaderValue(headers, 'x-agy-requested-model');
  const servedModel = getHeaderValue(headers, 'x-agy-served-model');
  const rawAction = getHeaderValue(headers, 'x-agy-budget-action');
  const budgetAction = rawAction ? rawAction.toLowerCase() : null;
  const triggeredScope = getHeaderValue(headers, 'x-agy-triggered-scope');
  const requestId = getHeaderValue(headers, 'x-agy-request-id');
  const traceId = getHeaderValue(headers, 'x-agy-trace-id');

  const userSpendUsd = toFiniteNonNegativeNumber(getHeaderValue(headers, 'x-agy-user-spend-usd'));
  const rawLimit = getHeaderValue(headers, 'x-agy-user-limit-usd');
  const userUncapped = Boolean(rawLimit && rawLimit.toLowerCase() === 'uncapped');
  const userLimitUsd = userUncapped ? null : toFiniteNonNegativeNumber(rawLimit);
  const userPct = toFiniteNonNegativeNumber(getHeaderValue(headers, 'x-agy-user-pct'));
  const userDailySpendUsd = toFiniteNonNegativeNumber(
    getHeaderValue(headers, 'x-agy-user-daily-spend-usd'),
  );
  const userDailyPct = toFiniteNonNegativeNumber(getHeaderValue(headers, 'x-agy-user-daily-pct'));

  return {
    requestedModel,
    servedModel,
    budgetAction,
    triggeredScope,
    requestId,
    traceId,
    userSpendUsd,
    userLimitUsd,
    userUncapped,
    userPct,
    userDailySpendUsd,
    userDailyPct,
  };
}

/**
 * Returns true when a request path targets an OTLP telemetry endpoint
 * (`/agy-otel/*` or bare `/v1/logs`, `/v1/traces`, `/v1/metrics`).
 * @param {string} cleanPath
 * @returns {boolean}
 */
function isOtlpPath(cleanPath) {
  const normPath = String(cleanPath || '')
    .split('?')[0]
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  return (
    normPath === 'agy-otel' ||
    normPath.startsWith('agy-otel/') ||
    normPath === 'v1/logs' ||
    normPath === 'v1/traces' ||
    normPath === 'v1/metrics'
  );
}

/**
 * Returns true if a proxied request/response represents an LLM inference call
 * that should be passively observed by the usage tracker.
 * @param {string} method
 * @param {string} cleanPath
 * @param {Record<string, any>} responseHeaders
 * @returns {boolean}
 */
function isInferenceRequest(method, cleanPath, responseHeaders = {}) {
  const normMethod = String(method || '').toUpperCase();
  const normPath = String(cleanPath || '').split('?')[0].replace(/^\/+/, '').toLowerCase();

  // Never miscount OTLP telemetry or key-management endpoints as LLM inference calls.
  if (isOtlpPath(normPath) || normPath.startsWith('key/')) {
    return false;
  }

  if (
    getHeaderValue(responseHeaders, 'x-agy-budget-action') ||
    getHeaderValue(responseHeaders, 'x-agy-served-model') ||
    getHeaderValue(responseHeaders, 'x-agy-user-spend-usd')
  ) {
    return true;
  }

  if (normMethod !== 'POST') {
    return false;
  }
  return true;
}

/**
 * Applies token fields extracted from a single parsed JSON object (GenAI, OpenAI, or Anthropic)
 * onto an accumulator `acc` (preferring cumulative / final values in streaming chunks).
 * @param {any} obj
 * @param {object} acc
 */
function mergeUsageObject(obj, acc) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      mergeUsageObject(item, acc);
    }
    return;
  }

  if (typeof obj.modelVersion === 'string' && obj.modelVersion.trim()) {
    acc.model = obj.modelVersion.trim();
  } else if (typeof obj.model === 'string' && obj.model.trim()) {
    acc.model = obj.model.trim();
  }

  // 1. Native Google GenAI camelCase `usageMetadata` or snake_case `usage_metadata`
  const meta =
    (obj.usageMetadata && typeof obj.usageMetadata === 'object' ? obj.usageMetadata : null) ||
    (obj.usage_metadata && typeof obj.usage_metadata === 'object' ? obj.usage_metadata : null);
  if (meta) {
    const promptTotal = toFiniteInt(meta.promptTokenCount ?? meta.prompt_token_count);
    const cached = toFiniteInt(meta.cachedContentTokenCount ?? meta.cached_content_token_count);
    const candidates = toFiniteInt(meta.candidatesTokenCount ?? meta.candidates_token_count);
    const thoughts = toFiniteInt(meta.thoughtsTokenCount ?? meta.thoughts_token_count);
    const uncached = Math.max(0, promptTotal - cached);

    if (promptTotal > 0 || cached > 0 || candidates > 0 || thoughts > 0) {
      acc.found = true;
      acc.inputTokens = Math.max(acc.inputTokens, uncached);
      acc.cachedInputTokens = Math.max(acc.cachedInputTokens, cached);
      acc.outputTokens = Math.max(acc.outputTokens, candidates);
      acc.thinkingTokens = Math.max(acc.thinkingTokens, thoughts);
    }
  }

  // 2. Anthropic SSE `message_start` nested `message.usage`
  if (obj.message && typeof obj.message === 'object') {
    if (typeof obj.message.model === 'string' && obj.message.model.trim()) {
      acc.model = obj.message.model.trim();
    }
    if (obj.message.usage && typeof obj.message.usage === 'object') {
      applyStandardUsageBlock(obj.message.usage, acc, true);
    }
  }

  // 3. OpenAI `usage` or Anthropic `message_delta.usage` / top-level `usage`
  if (obj.usage && typeof obj.usage === 'object') {
    const isAnthropicEvent =
      obj.type === 'message_delta' ||
      obj.type === 'message_start' ||
      obj.type === 'message' ||
      'input_tokens' in obj.usage ||
      'cache_read_input_tokens' in obj.usage ||
      'cache_creation_input_tokens' in obj.usage;
    applyStandardUsageBlock(obj.usage, acc, isAnthropicEvent);
  }

  // 4. OpenAI Responses API `response.usage`
  if (obj.response && typeof obj.response === 'object') {
    if (typeof obj.response.model === 'string' && obj.response.model.trim()) {
      acc.model = obj.response.model.trim();
    }
    if (obj.response.usage && typeof obj.response.usage === 'object') {
      mergeUsageObject({ usage: obj.response.usage }, acc);
    }
  }
}

function applyStandardUsageBlock(usage, acc, isAnthropicHint) {
  if (!usage || typeof usage !== 'object') return;

  // OpenAI Chat Completions format: prompt_tokens / completion_tokens
  if ('prompt_tokens' in usage || 'completion_tokens' in usage) {
    const promptTotal = toFiniteInt(usage.prompt_tokens);
    const completionTotal = toFiniteInt(usage.completion_tokens);
    const cached = toFiniteInt(
      (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) ??
        usage.cached_tokens,
    );
    const reasoning = toFiniteInt(
      (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) ??
        usage.reasoning_tokens,
    );
    const uncached = Math.max(0, promptTotal - cached);
    const output = Math.max(0, completionTotal - reasoning);

    if (promptTotal > 0 || completionTotal > 0 || cached > 0 || reasoning > 0) {
      acc.found = true;
      acc.inputTokens = Math.max(acc.inputTokens, uncached);
      acc.cachedInputTokens = Math.max(acc.cachedInputTokens, cached);
      acc.outputTokens = Math.max(acc.outputTokens, output);
      acc.thinkingTokens = Math.max(acc.thinkingTokens, reasoning);
    }
    return;
  }

  // Anthropic Messages / OpenAI Responses format: input_tokens / output_tokens
  if (
    isAnthropicHint ||
    'input_tokens' in usage ||
    'output_tokens' in usage ||
    'cache_read_input_tokens' in usage
  ) {
    const rawInput = toFiniteInt(usage.input_tokens);
    const cacheCreate = toFiniteInt(usage.cache_creation_input_tokens);
    const cacheRead = toFiniteInt(
      usage.cache_read_input_tokens ??
        (usage.input_tokens_details && usage.input_tokens_details.cached_tokens),
    );
    const rawOutput = toFiniteInt(usage.output_tokens);
    const thinking = toFiniteInt(
      usage.thinking_tokens ??
        (usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens),
    );

    // OpenAI Responses API includes cached_tokens inside input_tokens, whereas Anthropic keeps them separate.
    const isResponsesApi = Boolean(
      usage.input_tokens_details && 'cached_tokens' in usage.input_tokens_details,
    );
    const uncached = isResponsesApi
      ? Math.max(0, rawInput - cacheRead)
      : rawInput + cacheCreate;
    const output = isResponsesApi ? Math.max(0, rawOutput - thinking) : rawOutput;

    if (uncached > 0 || cacheRead > 0 || output > 0 || thinking > 0) {
      acc.found = true;
      acc.inputTokens = Math.max(acc.inputTokens, uncached);
      acc.cachedInputTokens = Math.max(acc.cachedInputTokens, cacheRead);
      acc.outputTokens = Math.max(acc.outputTokens, output);
      acc.thinkingTokens = Math.max(acc.thinkingTokens, thinking);
    }
  }
}

/**
 * Extracts balanced JSON object substrings following `"usageMetadata":` or `"usage":`
 * as a safe fallback when a 64 KB rolling tail buffer truncated the start of a JSON frame.
 * @param {string} text
 * @param {object} acc
 */
function parseTruncatedUsageFragments(text, acc) {
  const regex = /"(usageMetadata|usage_metadata|usage)"\s*:\s*\{/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const key = match[1];
    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closeIdx = -1;
    const maxScan = Math.min(text.length, openIdx + 4096);
    for (let i = openIdx; i < maxScan; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx > openIdx) {
      try {
        const parsedObj = JSON.parse(text.slice(openIdx, closeIdx + 1));
        mergeUsageObject({ [key]: parsedObj }, acc);
      } catch {
        // Ignore malformed partial fragment
      }
    }
  }
}

/**
 * Passively extracts ONLY numeric token usage and model ID metadata from SSE or JSON text.
 * Never retains prompt text or model completion text.
 * @param {string} text
 * @returns {{
 *   found: boolean,
 *   inputTokens: number,
 *   cachedInputTokens: number,
 *   outputTokens: number,
 *   thinkingTokens: number,
 *   totalTokens: number,
 *   model: string | null
 * }}
 */
function parseUsageFromResponseText(text) {
  const acc = {
    found: false,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    model: null,
  };

  if (typeof text !== 'string' || !text.trim()) {
    return { ...acc, totalTokens: 0 };
  }

  // 1. Scan SSE `data: ...` frames if present
  let sawSseData = false;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    sawSseData = true;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      mergeUsageObject(parsed, acc);
    } catch {
      // Ignore truncated SSE frame
    }
  }

  // 2. Try parsing as standalone JSON object or JSON array (non-streaming GenAI/OpenAI/Anthropic)
  if (!acc.found && !sawSseData) {
    try {
      const parsed = JSON.parse(text.trim());
      mergeUsageObject(parsed, acc);
    } catch {
      // Fall through to truncated fragment scan
    }
  }

  // 3. Fallback scan for complete usage objects within a truncated 64 KiB tail
  if (!acc.found) {
    parseTruncatedUsageFragments(text, acc);
  }

  const totalTokens =
    acc.inputTokens + acc.cachedInputTokens + acc.outputTokens + acc.thinkingTokens;
  return {
    found: acc.found,
    inputTokens: acc.inputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    outputTokens: acc.outputTokens,
    thinkingTokens: acc.thinkingTokens,
    totalTokens,
    model: acc.model,
  };
}

/**
 * Estimates USD cost for a local call when authoritative spend-delta headers are absent.
 * @param {string | null} modelId
 * @param {{ inputTokens: number, cachedInputTokens: number, outputTokens: number, thinkingTokens: number }} tokens
 * @returns {number}
 */
function estimateLocalCostUsd(modelId, tokens) {
  const lower = String(modelId || '').toLowerCase();
  let rates = FALLBACK_PRICING_PER_1M.default;
  for (const [key, candidate] of Object.entries(FALLBACK_PRICING_PER_1M)) {
    if (key !== 'default' && lower.includes(key)) {
      rates = candidate;
      break;
    }
  }
  const usd =
    (tokens.inputTokens * rates.input +
      tokens.cachedInputTokens * rates.cached +
      tokens.outputTokens * rates.output +
      tokens.thinkingTokens * rates.thinking) /
    1_000_000;
  return roundNumber(usd, 6);
}

/**
 * Computes an adaptive cloud polling interval modeled on `token-monitor`'s `burnRate.js`:
 * - `300_000` ms (5 min) when idle with ample headroom
 * - Shrinks down to `30_000` ms (30 sec) as utilization, active traffic, or burn velocity tightens
 * - Honors an explicit positive `overrideIntervalMs` (clamped >= 15s) when configured
 *
 * @param {{
 *   snapshot?: any,
 *   nowMs?: number,
 *   overrideIntervalMs?: number | null
 * }} [params={}]
 * @returns {number}
 */
function computeAdaptivePollIntervalMs({
  snapshot = null,
  nowMs = Date.now(),
  overrideIntervalMs = null,
} = {}) {
  if (
    typeof overrideIntervalMs === 'number' &&
    Number.isFinite(overrideIntervalMs) &&
    overrideIntervalMs > 0
  ) {
    return Math.max(MIN_OVERRIDE_POLL_MS, Math.floor(overrideIntervalMs));
  }

  if (!snapshot || typeof snapshot !== 'object') {
    return DEFAULT_IDLE_POLL_MS;
  }

  let intervalMs = DEFAULT_IDLE_POLL_MS;
  const cloud = snapshot.cloud && typeof snapshot.cloud === 'object' ? snapshot.cloud : null;
  const local =
    snapshot.localSession && typeof snapshot.localSession === 'object'
      ? snapshot.localSession
      : null;

  // 1. Utilization pressure across personal limits (and active shared pool notices)
  let maxUtilizationPct = 0;
  let tightestRemainingUsd = null;

  if (cloud && cloud.limits && typeof cloud.limits === 'object') {
    for (const key of ['daily', 'monthly']) {
      const lim = cloud.limits[key];
      if (!lim || typeof lim !== 'object' || lim.uncapped || lim.redacted) continue;
      const pct = toFiniteNonNegativeNumber(lim.utilizationPct);
      if (pct !== null && pct > maxUtilizationPct) {
        maxUtilizationPct = pct;
      }
      const cap = toFiniteNonNegativeNumber(lim.limitUsd);
      const spend = toFiniteNonNegativeNumber(lim.spendUsd);
      if (cap !== null && cap > 0 && spend !== null) {
        const rem = Math.max(0, cap - spend);
        if (tightestRemainingUsd === null || rem < tightestRemainingUsd) {
          tightestRemainingUsd = rem;
        }
      }
    }
  }
  if (
    cloud &&
    cloud.sharedPoolNotice &&
    typeof cloud.sharedPoolNotice === 'object' &&
    (cloud.sharedPoolNotice.state === 'downgraded' || cloud.sharedPoolNotice.state === 'blocked')
  ) {
    intervalMs = Math.min(intervalMs, 30 * 1000);
  }

  if (local) {
    const hdrPct = toFiniteNonNegativeNumber(local.lastHeaderPct);
    const hdrDailyPct = toFiniteNonNegativeNumber(local.lastHeaderDailyPct);
    if (hdrPct !== null && hdrPct > maxUtilizationPct) maxUtilizationPct = hdrPct;
    if (hdrDailyPct !== null && hdrDailyPct > maxUtilizationPct) maxUtilizationPct = hdrDailyPct;

    if (
      tightestRemainingUsd === null &&
      typeof local.lastHeaderLimitUsd === 'number' &&
      local.lastHeaderLimitUsd > 0 &&
      typeof local.lastHeaderSpendUsd === 'number'
    ) {
      tightestRemainingUsd = Math.max(0, local.lastHeaderLimitUsd - local.lastHeaderSpendUsd);
    }
  }

  if (maxUtilizationPct >= 90) {
    intervalMs = Math.min(intervalMs, 30 * 1000);
  } else if (maxUtilizationPct >= 80) {
    intervalMs = Math.min(intervalMs, 45 * 1000);
  } else if (maxUtilizationPct >= 70) {
    intervalMs = Math.min(intervalMs, 60 * 1000);
  } else if (maxUtilizationPct >= 50) {
    intervalMs = Math.min(intervalMs, 120 * 1000);
  }

  // 2. Burn-rate time-to-exhaustion using recent local session spend velocity
  if (local && Array.isArray(local.recentCalls) && local.recentCalls.length > 0) {
    const windowMs = 15 * 60 * 1000;
    let recentSpendUsd = 0;
    let earliestRecentMs = nowMs;
    let recentCount = 0;
    for (const call of local.recentCalls) {
      const ts = call && call.timestamp ? Date.parse(call.timestamp) : NaN;
      if (!Number.isFinite(ts) || nowMs - ts > windowMs || ts > nowMs + 60_000) continue;
      recentCount += 1;
      recentSpendUsd += toFiniteNonNegativeNumber(call.costUsd) || 0;
      if (ts < earliestRecentMs) earliestRecentMs = ts;
    }

    if (recentCount > 0 && recentSpendUsd > 0 && tightestRemainingUsd !== null) {
      const elapsedMin = Math.max(1, (nowMs - earliestRecentMs) / 60_000);
      const usdPerMin = recentSpendUsd / elapsedMin;
      if (usdPerMin > 0) {
        const minutesToCap = tightestRemainingUsd / usdPerMin;
        if (minutesToCap <= 30) {
          intervalMs = Math.min(intervalMs, 30 * 1000);
        } else if (minutesToCap <= 120) {
          intervalMs = Math.min(intervalMs, 60 * 1000);
        } else if (minutesToCap <= 360) {
          intervalMs = Math.min(intervalMs, 120 * 1000);
        }
      }
    }
  }

  // 3. Recency of local calls (active coding session vs idle)
  if (local && local.lastCallAt) {
    const lastCallMs = Date.parse(local.lastCallAt);
    if (Number.isFinite(lastCallMs)) {
      const idleMs = Math.max(0, nowMs - lastCallMs);
      if (idleMs <= 2 * 60 * 1000) {
        intervalMs = Math.min(intervalMs, 90 * 1000);
      } else if (idleMs <= 10 * 60 * 1000) {
        intervalMs = Math.min(intervalMs, 180 * 1000);
      }
    }
  }

  return Math.max(MIN_POLL_MS, Math.min(MAX_POLL_MS, Math.floor(intervalMs)));
}

/**
 * Strips any unexpected credential/body keys from a cloud payload while preserving the exact
 * `BrokerPersonalUsageResponse` wire contract.
 * @param {any} raw
 */
function sanitizeCloudUsageResponse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const out = {};
  if (raw.user && typeof raw.user === 'object') {
    out.user = {
      userId: String(raw.user.userId || ''),
      email: String(raw.user.email || ''),
      displayName: String(raw.user.displayName || ''),
      teamName: String(raw.user.teamName || ''),
      buName: String(raw.user.buName || ''),
      orgName: String(raw.user.orgName || ''),
      role: String(raw.user.role || ''),
      cohortExpiresAt: raw.user.cohortExpiresAt ? String(raw.user.cohortExpiresAt) : null,
    };
  }
  if (raw.currency && typeof raw.currency === 'object') {
    out.currency = {
      code: String(raw.currency.code || 'USD'),
      exchangeRateToUsd: toFiniteNonNegativeNumber(raw.currency.exchangeRateToUsd) || 1,
    };
  }
  if (raw.limits && typeof raw.limits === 'object') {
    out.limits = {};
    for (const k of ['daily', 'monthly', 'teamMonthly', 'buMonthly']) {
      const lim = raw.limits[k];
      if (!lim || typeof lim !== 'object') continue;
      out.limits[k] = {
        scope: String(lim.scope || k),
        label: String(lim.label || k),
        spendUsd: toFiniteNonNegativeNumber(lim.spendUsd) || 0,
        limitUsd: lim.limitUsd === null || lim.uncapped ? null : toFiniteNonNegativeNumber(lim.limitUsd),
        uncapped: Boolean(lim.uncapped),
        utilizationPct: toFiniteNonNegativeNumber(lim.utilizationPct) || 0,
        remainingPct: toFiniteNonNegativeNumber(lim.remainingPct) ?? 100,
        status: String(lim.status || 'healthy'),
        resetAtIso: lim.resetAtIso ? String(lim.resetAtIso) : null,
        downgradePct: toFiniteNonNegativeNumber(lim.downgradePct) ?? 90,
        hardStopPct: toFiniteNonNegativeNumber(lim.hardStopPct) ?? 100,
        activeTopupUsd: toFiniteNonNegativeNumber(lim.activeTopupUsd) || 0,
        ...(lim.redacted ? { redacted: true } : {}),
      };
    }
  }
  if (raw.sharedPoolNotice && typeof raw.sharedPoolNotice === 'object') {
    const scope = String(raw.sharedPoolNotice.scope || '').trim().toLowerCase();
    const state = String(raw.sharedPoolNotice.state || '').trim().toLowerCase();
    if (
      (scope === 'team' || scope === 'bu' || scope === 'org') &&
      (state === 'downgraded' || state === 'blocked')
    ) {
      out.sharedPoolNotice = {
        scope,
        ...(raw.sharedPoolNotice.scopeName
          ? { scopeName: String(raw.sharedPoolNotice.scopeName).trim().slice(0, 120) }
          : {}),
        state,
        ...(raw.sharedPoolNotice.downgradeModelName
          ? { downgradeModelName: String(raw.sharedPoolNotice.downgradeModelName).trim().slice(0, 120) }
          : {}),
      };
    }
  }
  if (raw.windows && typeof raw.windows === 'object') {
    out.windows = {};
    for (const k of ['today', 'month', 'rolling14d']) {
      const w = raw.windows[k];
      if (!w || typeof w !== 'object') continue;
      out.windows[k] = {
        totalTokens: toFiniteInt(w.totalTokens),
        inputTokens: toFiniteInt(w.inputTokens),
        cachedInputTokens: toFiniteInt(w.cachedInputTokens),
        outputTokens: toFiniteInt(w.outputTokens),
        thinkingTokens: toFiniteInt(w.thinkingTokens),
        spendUsd: toFiniteNonNegativeNumber(w.spendUsd) || 0,
        cacheSavedUsd: toFiniteNonNegativeNumber(w.cacheSavedUsd) || 0,
        cacheHitRatePct: toFiniteNonNegativeNumber(w.cacheHitRatePct) || 0,
        requestCount: toFiniteInt(w.requestCount),
        avgTokensPerSec: toFiniteNonNegativeNumber(w.avgTokensPerSec) || 0,
      };
    }
  }
  if (Array.isArray(raw.dailyBurn14d)) {
    out.dailyBurn14d = raw.dailyBurn14d.slice(0, 31).map((d) => ({
      date: String((d && d.date) || ''),
      spendUsd: toFiniteNonNegativeNumber(d && d.spendUsd) || 0,
      totalTokens: toFiniteInt(d && d.totalTokens),
      requests: toFiniteInt(d && d.requests),
    }));
  }
  if (Array.isArray(raw.topModels)) {
    out.topModels = raw.topModels.slice(0, 20).map((m) => ({
      modelId: String((m && m.modelId) || ''),
      displayName: String((m && m.displayName) || (m && m.modelId) || ''),
      provider: String((m && m.provider) || ''),
      spendUsd: toFiniteNonNegativeNumber(m && m.spendUsd) || 0,
      totalTokens: toFiniteInt(m && m.totalTokens),
      requests: toFiniteInt(m && m.requests),
      spendSharePct: toFiniteNonNegativeNumber(m && m.spendSharePct) || 0,
    }));
  }
  if (Array.isArray(raw.topTools)) {
    out.topTools = raw.topTools.slice(0, 20).map((t) => ({
      toolName: String((t && t.toolName) || ''),
      category: String((t && t.category) || ''),
      invocations: toFiniteInt(t && t.invocations),
      errorCount: toFiniteInt(t && t.errorCount),
    }));
  }
  if (Array.isArray(raw.recentRequests)) {
    out.recentRequests = raw.recentRequests.slice(0, 50).map((r) => ({
      requestId: String((r && r.requestId) || ''),
      timestamp: String((r && r.timestamp) || ''),
      requestedModel: String((r && r.requestedModel) || ''),
      servedModel: String((r && r.servedModel) || ''),
      budgetAction: String((r && r.budgetAction) || 'allowed'),
      inputTokens: toFiniteInt(r && r.inputTokens),
      cachedInputTokens: toFiniteInt(r && r.cachedInputTokens),
      outputTokens: toFiniteInt(r && r.outputTokens),
      thinkingTokens: toFiniteInt(r && r.thinkingTokens),
      costUsd: toFiniteNonNegativeNumber(r && r.costUsd) || 0,
      latencyMs: toFiniteInt(r && r.latencyMs),
      tokensPerSec: toFiniteNonNegativeNumber(r && r.tokensPerSec) || 0,
      clientSurface: String((r && r.clientSurface) || ''),
      traceId: r && r.traceId ? String(r.traceId) : null,
    }));
  }
  if (Array.isArray(raw.devices)) {
    out.devices = raw.devices.slice(0, 50).map((d) => ({
      deviceId: String((d && d.deviceId) || ''),
      deviceName: String((d && d.deviceName) || ''),
      os: String((d && d.os) || ''),
      arch: String((d && d.arch) || ''),
      lastSeenAt: d && d.lastSeenAt ? String(d.lastSeenAt) : null,
      isCurrentDevice: Boolean(d && d.isCurrentDevice),
    }));
  }
  if (raw.links && typeof raw.links === 'object') {
    out.links = {
      portalUrl: raw.links.portalUrl ? String(raw.links.portalUrl) : '',
      topUpUrl: raw.links.topUpUrl ? String(raw.links.topUpUrl) : '',
    };
  }
  out.syncedAt = raw.syncedAt ? String(raw.syncedAt) : new Date().toISOString();
  return out;
}

/**
 * Strips any accidental bearer token or secret substring from error diagnostics.
 * @param {string} msg
 * @returns {string}
 */
function sanitizeErrorText(msg) {
  return String(msg || 'Unknown error')
    .replace(/agy_bt_[A-Za-z0-9._-]+/g, '[redacted-token]')
    .replace(/rt_[A-Za-z0-9._-]+/g, '[redacted-refresh]')
    .slice(0, 240);
}

/**
 * Tracks deduplicated budget threshold crossings (70%, 85%, 90%, 100%) per billing cycle
 * (`YYYY-MM` for monthly scopes, `YYYY-MM-DD` for daily) and limit ceiling, automatically
 * resetting when a top-up increases the limit ceiling or a new cycle starts.
 */
class ThresholdAlertEvaluator {
  /**
   * @param {{ nowFn?: () => number }} [options={}]
   */
  constructor({ nowFn = () => Date.now() } = {}) {
    this._nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    /** @type {Map<string, { cycleKey: string, limitUsd: number, highestTier: number }>} */
    this._stateByScope = new Map();
  }

  reset() {
    this._stateByScope.clear();
  }

  /**
   * Evaluates a usage snapshot and returns the highest newly-crossed threshold alert (if any).
   * @param {any} snapshot
   */
  evaluate(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
      return null;
    }

    const nowDate = new Date(this._nowFn());
    const monthKey = `${nowDate.getUTCFullYear()}-${String(nowDate.getUTCMonth() + 1).padStart(2, '0')}`;
    const dayKey = `${monthKey}-${String(nowDate.getUTCDate()).padStart(2, '0')}`;

    const candidates = [];
    const cloudLimits =
      snapshot.cloud && snapshot.cloud.limits && typeof snapshot.cloud.limits === 'object'
        ? snapshot.cloud.limits
        : null;
    const local =
      snapshot.localSession && typeof snapshot.localSession === 'object'
        ? snapshot.localSession
        : null;

    if (cloudLimits) {
      const specs = [
        { key: 'monthly', defaultScope: 'user_monthly', defaultLabel: 'Monthly Personal', cycleKey: monthKey, priority: 4 },
        { key: 'daily', defaultScope: 'user_daily', defaultLabel: 'Daily Personal', cycleKey: dayKey, priority: 3 },
      ];
      for (const spec of specs) {
        const lim = cloudLimits[spec.key];
        if (!lim || typeof lim !== 'object' || lim.uncapped) continue;
        const limitUsd = toFiniteNonNegativeNumber(lim.limitUsd);
        const pct = toFiniteNonNegativeNumber(lim.utilizationPct);
        if (limitUsd === null || limitUsd <= 0 || pct === null) continue;
        candidates.push({
          scope: String(lim.scope || spec.defaultScope),
          label: String(lim.label || spec.defaultLabel),
          cycleKey: spec.cycleKey,
          limitUsd,
          spendUsd: toFiniteNonNegativeNumber(lim.spendUsd) || 0,
          utilizationPct: pct,
          remainingPct: Math.max(0, roundNumber(100 - pct, 1)),
          priority: spec.priority,
        });
      }
    }

    // Live gateway header override / fallback for user_monthly and user_daily so crossings
    // alert immediately after an LLM call without waiting for a cloud poll.
    if (local) {
      const hdrPct = toFiniteNonNegativeNumber(local.lastHeaderPct);
      const hdrLimit = toFiniteNonNegativeNumber(local.lastHeaderLimitUsd);
      const hdrSpend = toFiniteNonNegativeNumber(local.lastHeaderSpendUsd);
      if (hdrPct !== null && hdrLimit !== null && hdrLimit > 0) {
        const existingMonthly = candidates.find((c) => c.scope === 'user_monthly');
        if (existingMonthly) {
          if (hdrLimit > existingMonthly.limitUsd) {
            existingMonthly.limitUsd = hdrLimit;
            existingMonthly.utilizationPct = hdrPct;
            existingMonthly.spendUsd = hdrSpend ?? existingMonthly.spendUsd;
          } else if (hdrPct > existingMonthly.utilizationPct) {
            existingMonthly.utilizationPct = hdrPct;
            if (hdrSpend !== null) existingMonthly.spendUsd = hdrSpend;
          }
          existingMonthly.remainingPct = Math.max(0, roundNumber(100 - existingMonthly.utilizationPct, 1));
        } else {
          candidates.push({
            scope: 'user_monthly',
            label: 'Monthly Personal',
            cycleKey: monthKey,
            limitUsd: hdrLimit,
            spendUsd: hdrSpend || 0,
            utilizationPct: hdrPct,
            remainingPct: Math.max(0, roundNumber(100 - hdrPct, 1)),
            priority: 4,
          });
        }
      }

      const hdrDailyPct = toFiniteNonNegativeNumber(local.lastHeaderDailyPct);
      const hdrDailySpend = toFiniteNonNegativeNumber(local.lastHeaderDailySpendUsd);
      if (hdrDailyPct !== null) {
        const existingDaily = candidates.find((c) => c.scope === 'user_daily');
        if (existingDaily) {
          if (hdrDailyPct > existingDaily.utilizationPct) {
            existingDaily.utilizationPct = hdrDailyPct;
            if (hdrDailySpend !== null) existingDaily.spendUsd = hdrDailySpend;
            existingDaily.remainingPct = Math.max(0, roundNumber(100 - existingDaily.utilizationPct, 1));
          }
        } else if (hdrDailySpend !== null && hdrDailyPct > 0) {
          candidates.push({
            scope: 'user_daily',
            label: 'Daily Personal',
            cycleKey: dayKey,
            limitUsd: roundNumber((hdrDailySpend / hdrDailyPct) * 100, 2) || 1,
            spendUsd: hdrDailySpend,
            utilizationPct: hdrDailyPct,
            remainingPct: Math.max(0, roundNumber(100 - hdrDailyPct, 1)),
            priority: 3,
          });
        }
      }

      if (local.lastBudgetAction === 'blocked' && candidates.length > 0) {
        // Ensure a hard-stop 429 block surfaces as a 100% crossing on the primary scope.
        const top = candidates[0];
        if (top.utilizationPct < 100) {
          top.utilizationPct = 100;
          top.remainingPct = 0;
        }
      }
    }

    let triggeredAlert = null;

    for (const item of candidates) {
      const prev = this._stateByScope.get(item.scope);
      const limitIncreased = Boolean(prev && item.limitUsd > prev.limitUsd + 0.005);
      const cycleChanged = Boolean(prev && prev.cycleKey !== item.cycleKey);

      let prevHighest = prev ? prev.highestTier : 0;
      if (cycleChanged || limitIncreased) {
        prevHighest = 0;
      }

      let crossedTier = 0;
      for (const tier of ALERT_THRESHOLDS) {
        if (item.utilizationPct >= tier) {
          crossedTier = tier;
        }
      }

      const nextHighest = Math.max(prevHighest, crossedTier);
      this._stateByScope.set(item.scope, {
        cycleKey: item.cycleKey,
        limitUsd: item.limitUsd,
        highestTier: nextHighest,
      });

      if (crossedTier > prevHighest) {
        const severity =
          crossedTier >= 100 ? 'error' : crossedTier >= 85 ? 'warning' : 'info';
        const actionHint =
          crossedTier >= 100
            ? 'Requests are currently blocked until top-up or budget reset.'
            : crossedTier >= 90
              ? 'Frontier models are auto-downgraded to preserve headroom.'
              : crossedTier >= 85
                ? 'Approaching 90% auto-downgrade threshold.'
                : 'Budget pacing heads-up.';
        const candidateAlert = {
          tier: crossedTier,
          severity,
          scope: item.scope,
          label: item.label,
          cycleKey: item.cycleKey,
          spendUsd: item.spendUsd,
          limitUsd: item.limitUsd,
          utilizationPct: roundNumber(item.utilizationPct, 1),
          remainingPct: item.remainingPct,
          priority: item.priority,
          message: `Antigravity ${item.label} reached ${roundNumber(item.utilizationPct, 1)}% ($${item.spendUsd.toFixed(2)} / $${item.limitUsd.toFixed(2)}). ${actionHint}`,
        };

        if (
          !triggeredAlert ||
          candidateAlert.tier > triggeredAlert.tier ||
          (candidateAlert.tier === triggeredAlert.tier &&
            candidateAlert.priority > triggeredAlert.priority)
        ) {
          triggeredAlert = candidateAlert;
        }
      }
    }

    return triggeredAlert;
  }
}

/**
 * Creates the individual usage tracker combining passive SSE/JSON wire-tap observations
 * with adaptive burn-rate DPoP-authenticated cloud polling (`GET <brokerUrl>/me/usage`).
 *
 * @param {{
 *   getAccessToken: () => Promise<string>,
 *   getAuthContext: () => { brokerUrl: string, privateJwk: object, publicJwk: object } | null,
 *   onUnauthorizedAccessToken?: (token: string) => void,
 *   fetchJson?: (url: string, headers: Record<string, string>, timeoutMs?: number) => Promise<{ statusCode: number, headers?: any, bodyText?: string, json?: any }>,
 *   nowFn?: () => number,
 *   debounceMs?: number,
 *   overrideIntervalMs?: number | null,
 *   onUpdate?: (snapshot: any) => void,
 *   logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void, error?: (...args: any[]) => void }
 * }} options
 */
function createUsageTracker(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('createUsageTracker requires an options object');
  }
  const getAccessToken = options.getAccessToken;
  const getAuthContext = options.getAuthContext;
  if (typeof getAccessToken !== 'function' || typeof getAuthContext !== 'function') {
    throw new Error('createUsageTracker requires getAccessToken and getAuthContext functions');
  }

  const fetchJson = typeof options.fetchJson === 'function' ? options.fetchJson : getJsonBuiltin;
  const onUnauthorizedAccessToken =
    typeof options.onUnauthorizedAccessToken === 'function'
      ? options.onUnauthorizedAccessToken
      : null;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const debounceMs =
    typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs) && options.debounceMs >= 0
      ? options.debounceMs
      : DEBOUNCE_REFRESH_MS;
  let overrideIntervalMs =
    typeof options.overrideIntervalMs === 'number' && Number.isFinite(options.overrideIntervalMs)
      ? options.overrideIntervalMs
      : null;
  const logger = options.logger || null;

  const listeners = new Set();
  if (typeof options.onUpdate === 'function') {
    listeners.add(options.onUpdate);
  }

  const startedAtIso = new Date(nowFn()).toISOString();
  const localSession = {
    startedAt: startedAtIso,
    requestCount: 0,
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    estimatedSpendUsd: 0,
    liveTokensPerSec: 0,
    lastModel: null,
    lastBudgetAction: null,
    lastHeaderSpendUsd: null,
    lastHeaderLimitUsd: null,
    lastHeaderPct: null,
    lastHeaderDailySpendUsd: null,
    lastHeaderDailyPct: null,
    lastCallAt: null,
    otlpEventsSent: 0,
    lastOtlpAt: null,
    recentCalls: [],
  };

  let cloudData = null;
  let lastCloudSyncAtMs = null;
  let lastCloudError = null;
  let refreshInFlight = null;
  let pollingActive = false;
  let pollTimer = null;
  let debounceTimer = null;
  let stopped = false;

  const alertEvaluator = new ThresholdAlertEvaluator({ nowFn });

  function getSnapshot() {
    const nowMs = nowFn();
    const hasCloud = cloudData !== null;
    const stale = hasCloud
      ? Boolean(
          lastCloudError ||
            (lastCloudSyncAtMs !== null && nowMs - lastCloudSyncAtMs > STALE_AFTER_MS),
        )
      : Boolean(lastCloudError);

    return {
      ok: true,
      source: hasCloud ? 'cloud+local' : 'local_only',
      cloud: cloudData,
      localSession: {
        startedAt: localSession.startedAt,
        requestCount: localSession.requestCount,
        totalTokens: localSession.totalTokens,
        inputTokens: localSession.inputTokens,
        cachedInputTokens: localSession.cachedInputTokens,
        outputTokens: localSession.outputTokens,
        thinkingTokens: localSession.thinkingTokens,
        estimatedSpendUsd: roundNumber(localSession.estimatedSpendUsd, 6),
        liveTokensPerSec: localSession.liveTokensPerSec,
        lastModel: localSession.lastModel,
        lastBudgetAction: localSession.lastBudgetAction,
        lastHeaderSpendUsd: localSession.lastHeaderSpendUsd,
        lastHeaderLimitUsd: localSession.lastHeaderLimitUsd,
        lastHeaderPct: localSession.lastHeaderPct,
        lastHeaderDailySpendUsd: localSession.lastHeaderDailySpendUsd,
        lastHeaderDailyPct: localSession.lastHeaderDailyPct,
        lastCallAt: localSession.lastCallAt,
        otlpEventsSent: localSession.otlpEventsSent,
        lastOtlpAt: localSession.lastOtlpAt,
        recentCalls: localSession.recentCalls.slice(),
      },
      lastCloudSyncAt: lastCloudSyncAtMs ? new Date(lastCloudSyncAtMs).toISOString() : null,
      lastCloudError,
      stale,
    };
  }

  function emitUpdate() {
    const snap = getSnapshot();
    for (const listener of listeners) {
      try {
        listener(snap);
      } catch (err) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            `usageTracker listener threw: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  function clearTimers() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function scheduleNextPoll(delayOverrideMs = null) {
    if (!pollingActive || stopped) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const delayMs =
      typeof delayOverrideMs === 'number' && Number.isFinite(delayOverrideMs) && delayOverrideMs >= 0
        ? delayOverrideMs
        : computeAdaptivePollIntervalMs({
            snapshot: getSnapshot(),
            nowMs: nowFn(),
            overrideIntervalMs,
          });
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!pollingActive || stopped) return;
      refreshCloud({ force: false })
        .catch(() => {
          // Error already recorded on snapshot
        })
        .finally(() => {
          if (pollingActive && !stopped) {
            scheduleNextPoll();
          }
        });
    }, delayMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  function scheduleDebouncedRefresh() {
    if (stopped) return;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (stopped) return;
      refreshCloud({ force: true }).catch(() => {
        // Error recorded in snapshot; never throw unhandled rejection
      });
    }, debounceMs);
    if (typeof debounceTimer.unref === 'function') {
      debounceTimer.unref();
    }
  }

  async function executeSingleCloudFetch(accessToken, authCtx) {
    const brokerBase = String(authCtx.brokerUrl || '').trim().replace(/\/+$/, '');
    if (!brokerBase) {
      throw new Error('Missing brokerUrl in auth context');
    }
    const endpoint = `${brokerBase}/me/usage`;
    const dpopProof = createDpopProof({
      privateJwk: authCtx.privateJwk,
      publicJwk: authCtx.publicJwk,
      method: 'GET',
      url: endpoint,
      accessToken,
      nowSec: Math.floor(nowFn() / 1000),
    });

    return fetchJson(
      endpoint,
      {
        Authorization: `Bearer ${accessToken}`,
        DPoP: dpopProof,
        'Cache-Control': 'no-cache',
      },
      DEFAULT_USAGE_TIMEOUT_MS,
    );
  }

  /**
   * Fetches authoritative individual usage from `GET <brokerUrl>/me/usage` with ES256 DPoP (`ath`).
   * @param {{ force?: boolean }} [params={}]
   */
  async function refreshCloud({ force = false } = {}) {
    if (stopped) {
      return getSnapshot();
    }
    if (refreshInFlight) {
      return refreshInFlight;
    }
    const nowMs = nowFn();
    if (
      !force &&
      lastCloudSyncAtMs !== null &&
      nowMs - lastCloudSyncAtMs < MIN_CLOUD_REFRESH_GAP_MS
    ) {
      return getSnapshot();
    }

    refreshInFlight = (async () => {
      try {
        const authCtx = getAuthContext();
        if (!authCtx || !authCtx.brokerUrl || !authCtx.privateJwk || !authCtx.publicJwk) {
          throw new Error('Not authenticated: missing broker auth context');
        }

        let accessToken = await getAccessToken();
        let resp = await executeSingleCloudFetch(accessToken, authCtx);

        if (resp && resp.statusCode === 401 && onUnauthorizedAccessToken) {
          onUnauthorizedAccessToken(accessToken);
          accessToken = await getAccessToken();
          resp = await executeSingleCloudFetch(accessToken, authCtx);
        }

        if (!resp || resp.statusCode !== 200 || !resp.json || typeof resp.json !== 'object') {
          const code =
            resp && resp.json && typeof resp.json.code === 'string' ? ` [${resp.json.code}]` : '';
          const errMsg =
            (resp && resp.json && typeof resp.json.error === 'string' && resp.json.error) ||
            (resp && typeof resp.bodyText === 'string' && resp.bodyText.trim().slice(0, 160)) ||
            `HTTP ${resp ? resp.statusCode : 0}`;
          throw new Error(`Usage sync failed${code}: ${errMsg}`);
        }

        const sanitized = sanitizeCloudUsageResponse(resp.json);
        if (!sanitized) {
          throw new Error('Usage sync returned invalid JSON payload');
        }

        cloudData = sanitized;
        lastCloudSyncAtMs = nowFn();
        lastCloudError = null;
      } catch (err) {
        lastCloudError = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        refreshInFlight = null;
      }

      emitUpdate();
      if (pollingActive && !stopped) {
        scheduleNextPoll();
      }
      return getSnapshot();
    })();

    return refreshInFlight;
  }

  /**
   * Creates a zero-delay passive stream observer for a single proxied LLM response.
   * Buffers only up to 4 KiB head + 64 KiB rolling tail while the response streams, extracts
   * numeric usage metadata + `X-AGY-*` headers on completion, discards raw buffers immediately,
   * updates the 50-entry local ring buffer, and triggers a 2s debounced cloud refresh.
   *
   * @param {{
   *   requestedModel?: string | null,
   *   startedAtMs?: number,
   *   statusCode?: number,
   *   responseHeaders?: Record<string, any>
   * }} params
   */
  function createStreamTap({
    requestedModel = null,
    startedAtMs = nowFn(),
    statusCode = 200,
    responseHeaders = {},
  } = {}) {
    const parsedHeaders = parseBudgetHeaders(responseHeaders);
    const contentEncoding = (getHeaderValue(responseHeaders, 'content-encoding') || '').toLowerCase();

    /** @type {Buffer[]} */
    let headChunks = [];
    let headLen = 0;
    /** @type {Buffer[]} */
    let tailChunks = [];
    let tailLen = 0;
    let totalSeenBytes = 0;
    let finished = false;

    function onChunk(rawChunk) {
      if (finished || !rawChunk) return;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
      if (buf.length === 0) return;

      totalSeenBytes += buf.length;

      // Capture first 4 KiB (useful when Anthropic message_start precedes >64 KiB of deltas)
      if (headLen < MAX_HEAD_BYTES) {
        const take = Math.min(buf.length, MAX_HEAD_BYTES - headLen);
        headChunks.push(take === buf.length ? buf : buf.subarray(0, take));
        headLen += take;
      }

      // Maintain bounded 64 KiB rolling tail buffer
      if (buf.length >= MAX_TAIL_BYTES) {
        tailChunks = [buf.subarray(buf.length - MAX_TAIL_BYTES)];
        tailLen = MAX_TAIL_BYTES;
      } else {
        tailChunks.push(buf);
        tailLen += buf.length;
        while (tailLen > MAX_TAIL_BYTES && tailChunks.length > 1) {
          const removed = tailChunks.shift();
          tailLen -= removed.length;
        }
        if (tailLen > MAX_TAIL_BYTES && tailChunks.length === 1) {
          const single = tailChunks[0];
          tailChunks[0] = single.subarray(single.length - MAX_TAIL_BYTES);
          tailLen = MAX_TAIL_BYTES;
        }
      }
    }

    function decodeCapturedText() {
      const tailBuf = tailChunks.length > 0 ? Buffer.concat(tailChunks) : Buffer.alloc(0);
      if (contentEncoding === 'gzip' && totalSeenBytes <= MAX_TAIL_BYTES && tailBuf.length > 0) {
        try {
          return zlib.gunzipSync(tailBuf).toString('utf8');
        } catch {
          // Fall through to raw UTF-8 decode
        }
      }
      if (contentEncoding === 'deflate' && totalSeenBytes <= MAX_TAIL_BYTES && tailBuf.length > 0) {
        try {
          return zlib.inflateSync(tailBuf).toString('utf8');
        } catch {
          // Fall through
        }
      }
      if (totalSeenBytes > MAX_TAIL_BYTES && headChunks.length > 0) {
        const headText = Buffer.concat(headChunks).toString('utf8');
        const tailText = tailBuf.toString('utf8');
        return `${headText}\n${tailText}`;
      }
      return tailBuf.toString('utf8');
    }

    function finalize(isError = false) {
      if (finished) return null;
      finished = true;

      const text = decodeCapturedText();
      // Immediately drop raw response buffers so zero prompt/response text lingers in memory
      headChunks = [];
      tailChunks = [];
      headLen = 0;
      tailLen = 0;

      const finishedAtMs = nowFn();
      const latencyMs = Math.max(0, Math.round(finishedAtMs - startedAtMs));
      const durationSec = latencyMs / 1000;
      const usage = parseUsageFromResponseText(text);

      const effectiveRequestedModel =
        parsedHeaders.requestedModel || requestedModel || usage.model || 'unknown';
      const effectiveServedModel =
        parsedHeaders.servedModel || usage.model || effectiveRequestedModel;
      const effectiveBudgetAction =
        parsedHeaders.budgetAction ||
        (statusCode === 429 ? 'blocked' : isError ? 'error' : 'allowed');

      const tokensPerSec =
        usage.outputTokens > 0
          ? roundNumber(usage.outputTokens / Math.max(0.05, durationSec), 1)
          : 0;

      // Compute call spend from authoritative header delta when available, else fallback estimate
      const prevKnownSpend =
        localSession.lastHeaderSpendUsd !== null
          ? localSession.lastHeaderSpendUsd
          : cloudData && cloudData.limits && cloudData.limits.monthly
            ? toFiniteNonNegativeNumber(cloudData.limits.monthly.spendUsd)
            : null;

      let callCostUsd = 0;
      if (
        parsedHeaders.userSpendUsd !== null &&
        prevKnownSpend !== null &&
        parsedHeaders.userSpendUsd > prevKnownSpend &&
        parsedHeaders.userSpendUsd - prevKnownSpend < 50
      ) {
        callCostUsd = roundNumber(parsedHeaders.userSpendUsd - prevKnownSpend, 6);
      } else if (usage.totalTokens > 0) {
        callCostUsd = estimateLocalCostUsd(effectiveServedModel, usage);
      }

      // Update live header fields on localSession
      if (parsedHeaders.userSpendUsd !== null) {
        localSession.lastHeaderSpendUsd = parsedHeaders.userSpendUsd;
      }
      if (parsedHeaders.userUncapped) {
        localSession.lastHeaderLimitUsd = null;
      } else if (parsedHeaders.userLimitUsd !== null) {
        localSession.lastHeaderLimitUsd = parsedHeaders.userLimitUsd;
      }
      if (parsedHeaders.userPct !== null) {
        localSession.lastHeaderPct = parsedHeaders.userPct;
      }
      if (parsedHeaders.userDailySpendUsd !== null) {
        localSession.lastHeaderDailySpendUsd = parsedHeaders.userDailySpendUsd;
      }
      if (parsedHeaders.userDailyPct !== null) {
        localSession.lastHeaderDailyPct = parsedHeaders.userDailyPct;
      }

      const timestampIso = new Date(finishedAtMs).toISOString();
      localSession.requestCount += 1;
      localSession.inputTokens += usage.inputTokens;
      localSession.cachedInputTokens += usage.cachedInputTokens;
      localSession.outputTokens += usage.outputTokens;
      localSession.thinkingTokens += usage.thinkingTokens;
      localSession.totalTokens += usage.totalTokens;
      localSession.estimatedSpendUsd = roundNumber(localSession.estimatedSpendUsd + callCostUsd, 6);
      if (tokensPerSec > 0) {
        localSession.liveTokensPerSec = tokensPerSec;
      }
      localSession.lastModel = effectiveServedModel;
      localSession.lastBudgetAction = effectiveBudgetAction;
      localSession.lastCallAt = timestampIso;

      // Strictly metadata-only call record (ZERO prompt/response content, ZERO tokens/secrets).
      // Emits canonical `costUsd`/`statusCode` alongside Go-compatible `estimatedCostUsd`/`httpStatus`.
      const record = {
        requestId: parsedHeaders.requestId || `local-${crypto.randomUUID()}`,
        timestamp: timestampIso,
        requestedModel: effectiveRequestedModel,
        servedModel: effectiveServedModel,
        budgetAction: effectiveBudgetAction,
        triggeredScope: parsedHeaders.triggeredScope,
        statusCode,
        httpStatus: statusCode,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
        thinkingTokens: usage.thinkingTokens,
        totalTokens: usage.totalTokens,
        costUsd: callCostUsd,
        estimatedCostUsd: callCostUsd,
        latencyMs,
        tokensPerSec,
        clientSurface: 'antigravity-ide',
        traceId: parsedHeaders.traceId,
        source: 'local',
      };

      localSession.recentCalls.unshift(record);
      if (localSession.recentCalls.length > MAX_RECENT_CALLS) {
        localSession.recentCalls.length = MAX_RECENT_CALLS;
      }

      emitUpdate();
      scheduleDebouncedRefresh();
      return record;
    }

    return {
      onChunk,
      onEnd: () => finalize(false),
      onError: () => finalize(true),
    };
  }

  function startPolling({ initialDelayMs = 0, overrideIntervalMs: nextOverride } = {}) {
    stopped = false;
    if (nextOverride !== undefined) {
      overrideIntervalMs =
        typeof nextOverride === 'number' && Number.isFinite(nextOverride) && nextOverride > 0
          ? nextOverride
          : null;
    }
    pollingActive = true;
    scheduleNextPoll(initialDelayMs);
  }

  function setOverrideIntervalMs(nextOverride) {
    overrideIntervalMs =
      typeof nextOverride === 'number' && Number.isFinite(nextOverride) && nextOverride > 0
        ? nextOverride
        : null;
    if (pollingActive && !stopped) {
      scheduleNextPoll();
    }
  }

  function stopPolling() {
    pollingActive = false;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function stop() {
    stopped = true;
    pollingActive = false;
    clearTimers();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function evaluateThresholdAlert(snapshot = getSnapshot()) {
    return alertEvaluator.evaluate(snapshot);
  }

  function resetThresholdAlerts() {
    alertEvaluator.reset();
  }

  /**
   * Records a lightweight counter increment when an OTLP telemetry export completes
   * (never counted as an LLM inference call and does not trigger `/me/usage` cloud polling).
   *
   * @param {{ count?: number, timestampMs?: number }} [params={}]
   */
  function recordOtlpExport({ count = 1, timestampMs = nowFn() } = {}) {
    const inc = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
    localSession.otlpEventsSent += inc;
    localSession.lastOtlpAt = new Date(timestampMs).toISOString();
    emitUpdate();
  }

  return {
    createStreamTap,
    recordOtlpExport,
    refreshCloud,
    getSnapshot,
    evaluateThresholdAlert,
    resetThresholdAlerts,
    startPolling,
    stopPolling,
    setOverrideIntervalMs,
    subscribe,
    stop,
  };
}

module.exports = {
  DEFAULT_IDLE_POLL_MS,
  MIN_POLL_MS,
  MAX_POLL_MS,
  DEBOUNCE_REFRESH_MS,
  MAX_RECENT_CALLS,
  MAX_TAIL_BYTES,
  ALERT_THRESHOLDS,
  getJsonBuiltin,
  extractRequestedModelFromPath,
  parseBudgetHeaders,
  isOtlpPath,
  isInferenceRequest,
  parseUsageFromResponseText,
  estimateLocalCostUsd,
  computeAdaptivePollIntervalMs,
  sanitizeCloudUsageResponse,
  ThresholdAlertEvaluator,
  createUsageTracker,
};
