'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { normalizeClaudeCodeSettings } = require('./claudeCode');
const { normalizeCodexSettings } = require('./codexCli');
const { createDpopProof } = require('./dpopCrypto');
const { createOutboundRequest } = require('./netTransport');

const DEFAULT_IDLE_POLL_MS = 300 * 1000; // 5 minutes
const BACKGROUND_POLL_MS = DEFAULT_IDLE_POLL_MS; // 5 minutes when usage panel is hidden
const DETAILS_REFRESH_THROTTLE_MS = 60 * 1000; // 60 seconds throttle for /me/usage?details=1
const PENDING_TOPUP_POLL_MS = 30 * 1000; // 30 seconds while a top-up request is pending
const MIN_POLL_MS = 30 * 1000; // 30 seconds
const MAX_POLL_MS = 300 * 1000; // 5 minutes
const MIN_OVERRIDE_POLL_MS = 15 * 1000; // 15 seconds floor for user setting override
const DEFAULT_USAGE_TIMEOUT_MS = 15 * 1000;
const MAX_RECENT_CALLS = 50;
const MAX_HEAD_BYTES = 4 * 1024; // 4 KiB head capture (Anthropic message_start)
const MAX_TAIL_BYTES = 64 * 1024; // 64 KiB rolling tail capture (GenAI/OpenAI/Anthropic end usage)
const STALE_AFTER_MS = 10 * 60 * 1000; // 10 minutes
const TRANSIENT_RATE_LIMIT_TTL_MS = 15 * 1000; // 15 seconds auto-clear for transient 429 rate limits
const POLL_JITTER_RATIO = 0.15; // ±15% randomized jitter to prevent fleet polling thundering herds

/**
 * Applies symmetric randomized jitter (`±ratio`, default `±15%`) to a poll delay.
 * @param {number} delayMs
 * @param {() => number} [randomFn=Math.random]
 * @param {number} [ratio=POLL_JITTER_RATIO]
 * @returns {number}
 */
function applyPollJitter(delayMs, randomFn = Math.random, ratio = POLL_JITTER_RATIO) {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  const rRaw = typeof randomFn === 'function' ? Number(randomFn()) : Math.random();
  const r = Number.isFinite(rRaw) ? Math.max(0, Math.min(0.999999999, rRaw)) : 0.5;
  const clampedRatio = Number.isFinite(ratio) ? Math.max(0, Math.min(0.5, ratio)) : POLL_JITTER_RATIO;
  const factor = 1 - clampedRatio + r * clampedRatio * 2;
  return Math.max(1000, Math.round(delayMs * factor));
}
const ALERT_THRESHOLDS = Object.freeze([70, 85, 90, 100]);
const VALID_BLOCK_CATEGORIES = new Set([
  'budget',
  'rate_limit',
  'guardrail',
  'model_policy',
  'tool_policy',
  'system',
]);
const KNOWN_BUDGET_SCOPES = new Set([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

const MIN_CACHED_PROMPT_TOKENS = 4096;
const PRICING_MODEL_PREFIXES = Object.freeze([
  'company-gateway/',
  'agy-gateway/',
  'vertex_ai/',
  'gemini/',
  'models/',
  'google/',
  'openai_compatible/',
  'openai/',
  'anthropic/',
  'xai/',
  'meta/',
  'mistralai/',
  'mistral/',
  'deepseek-ai/',
  'deepseek/',
  'azure/',
  'qwen/',
  'bedrock/',
  'groq/',
  'together_ai/',
  'together/',
  'openrouter/',
]);
const PRICING_EFFORT_SUFFIXES = Object.freeze([
  '-xhigh',
  '-low',
  '-medium',
  '-high',
  '-max',
  '-thinking',
]);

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

function parseRetryAfterSeconds(rawValue, nowMs = Date.now()) {
  if (rawValue === null || rawValue === undefined) return null;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
    return Math.max(1, Math.ceil(rawValue));
  }
  const str = String(rawValue).trim();
  if (!str) return null;
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const num = Number.parseFloat(str);
    return Number.isFinite(num) && num > 0 ? Math.max(1, Math.ceil(num)) : null;
  }
  const dateMs = Date.parse(str);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.max(1, Math.ceil((dateMs - nowMs) / 1000));
  }
  return null;
}

function budgetScopeBlockLabel(scope) {
  switch (String(scope || '').trim().toLowerCase()) {
    case 'user_daily':
      return 'Daily cap reached';
    case 'team_monthly':
      return 'Team pool reached';
    case 'bu_monthly':
      return 'BU pool reached';
    case 'org_monthly':
      return 'Org pool reached';
    case 'user_monthly':
      return 'Monthly cap reached';
    default:
      return 'Budget cap reached';
  }
}

/**
 * Classifies a gateway rejection or error event into a semantic category and crisp
 * human-readable label (parity with `packages/shared/src/blockReason.ts`).
 *
 * @param {{
 *   errorCode?: string | null,
 *   blockCategory?: string | null,
 *   triggeredScope?: string | null,
 *   httpStatus?: number | null,
 *   budgetAction?: string | null,
 *   retryAfterSec?: number | null
 * }} [input={}]
 * @returns {{ category: 'budget' | 'rate_limit' | 'guardrail' | 'model_policy' | 'tool_policy' | 'system', label: string, shortLabel: string }}
 */
function formatBlockReason(input = {}) {
  const code = String(input.errorCode || '').trim().toUpperCase();
  const explicitCat = String(input.blockCategory || '').trim().toLowerCase();
  const scope = String(input.triggeredScope || '').trim().toLowerCase();
  const action = String(input.budgetAction || '').trim().toLowerCase();
  const status =
    typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus)
      ? input.httpStatus
      : null;
  const retrySec =
    typeof input.retryAfterSec === 'number' && Number.isFinite(input.retryAfterSec) && input.retryAfterSec > 0
      ? Math.max(1, Math.ceil(input.retryAfterSec))
      : null;

  if (code) {
    if (
      code === 'RATE_LIMIT_CONCURRENCY' ||
      code === 'MAX_PARALLEL_REQUESTS' ||
      code.includes('CONCURRENCY')
    ) {
      return {
        category: 'rate_limit',
        shortLabel: 'Too many parallel calls',
        label: retrySec
          ? `Too many parallel calls (retry in ${retrySec}s)`
          : 'Too many parallel calls',
      };
    }

    if (
      code === 'RATE_LIMIT_RPM' ||
      code === 'RATE_LIMIT_TPM' ||
      code.startsWith('RATE_LIMIT_') ||
      code === 'REQUEST_TOKEN_LIMIT_EXCEEDED'
    ) {
      return {
        category: 'rate_limit',
        shortLabel: 'Rate limit reached',
        label: retrySec
          ? `Rate limit reached (retry in ${retrySec}s)`
          : 'Rate limit reached (retry shortly)',
      };
    }

    if (
      code.startsWith('MODEL_ARMOR') ||
      code.includes('PROMPT_INJECTION') ||
      code === 'PROMPT_BLOCKED' ||
      code === 'CONTENT_BLOCKED'
    ) {
      return {
        category: 'guardrail',
        shortLabel: 'Model Armor',
        label: 'Blocked by Model Armor',
      };
    }

    if (
      code === 'MODEL_DISABLED' ||
      code === 'MODEL_NOT_REGISTERED' ||
      code === 'MODEL_NOT_ALLOWED_FOR_SCOPE' ||
      code === 'MODEL_NOT_ALLOWED' ||
      code === 'MODEL_DEPRECATED'
    ) {
      return {
        category: 'model_policy',
        shortLabel: 'Model not allowed',
        label: 'Model not allowed',
      };
    }

    if (
      code === 'MCP_SERVER_BLOCKED' ||
      code === 'TOOL_BLOCKED' ||
      code === 'TOOL_SCHEMA_LIMIT_EXCEEDED' ||
      code.startsWith('MCP_') ||
      code.startsWith('TOOL_')
    ) {
      return {
        category: 'tool_policy',
        shortLabel: 'Tool blocked',
        label: 'Tool blocked by policy',
      };
    }

    if (
      code === 'POLICIES_NOT_READY' ||
      code === 'REDIS_UNAVAILABLE' ||
      code === 'BUDGET_STORE_UNAVAILABLE'
    ) {
      return {
        category: 'system',
        shortLabel: 'Gateway syncing',
        label: 'Gateway syncing policies',
      };
    }

    if (code === 'BUDGET_EXCEEDED' || code.startsWith('BUDGET_')) {
      const lbl = budgetScopeBlockLabel(scope);
      return {
        category: 'budget',
        shortLabel: lbl,
        label: lbl,
      };
    }

    if (code === 'REQUEST_COST_LIMIT_EXCEEDED') {
      return {
        category: 'budget',
        shortLabel: 'Request cost limit',
        label: 'Single-request cost limit reached',
      };
    }

    if (code === 'MAX_INPUT_TOKENS_EXCEEDED') {
      return {
        category: 'budget',
        shortLabel: 'Token limit reached',
        label: 'Request token limit reached',
      };
    }
  }

  if (VALID_BLOCK_CATEGORIES.has(explicitCat)) {
    if (explicitCat === 'rate_limit') {
      return {
        category: 'rate_limit',
        shortLabel: 'Rate limit reached',
        label: retrySec
          ? `Rate limit reached (retry in ${retrySec}s)`
          : 'Rate limit reached (retry shortly)',
      };
    }
    if (explicitCat === 'guardrail') {
      return {
        category: 'guardrail',
        shortLabel: 'Model Armor',
        label: 'Blocked by Model Armor',
      };
    }
    if (explicitCat === 'model_policy') {
      return {
        category: 'model_policy',
        shortLabel: 'Model not allowed',
        label: 'Model not allowed',
      };
    }
    if (explicitCat === 'tool_policy') {
      return {
        category: 'tool_policy',
        shortLabel: 'Tool blocked',
        label: 'Tool blocked by policy',
      };
    }
    if (explicitCat === 'budget') {
      const lbl = budgetScopeBlockLabel(scope);
      return {
        category: 'budget',
        shortLabel: lbl,
        label: lbl,
      };
    }
    return {
      category: 'system',
      shortLabel: 'Gateway error',
      label: 'Gateway error',
    };
  }

  if (action === 'rate_limited') {
    return {
      category: 'rate_limit',
      shortLabel: 'Rate limit reached',
      label: retrySec
        ? `Rate limit reached (retry in ${retrySec}s)`
        : 'Rate limit reached (retry shortly)',
    };
  }

  if (action === 'policy_blocked') {
    if (status === 400) {
      return {
        category: 'guardrail',
        shortLabel: 'Model Armor',
        label: 'Blocked by Model Armor',
      };
    }
    return {
      category: 'model_policy',
      shortLabel: 'Model not allowed',
      label: 'Model not allowed',
    };
  }

  if (action === 'block' || action === 'blocked') {
    if (KNOWN_BUDGET_SCOPES.has(scope)) {
      const lbl = budgetScopeBlockLabel(scope);
      return { category: 'budget', shortLabel: lbl, label: lbl };
    }
    if (status === 400) {
      return {
        category: 'guardrail',
        shortLabel: 'Model Armor',
        label: 'Blocked by Model Armor',
      };
    }
    if (status === 403) {
      return {
        category: 'model_policy',
        shortLabel: 'Model not allowed',
        label: 'Model not allowed',
      };
    }
    if (status === 503) {
      return {
        category: 'system',
        shortLabel: 'Gateway syncing',
        label: 'Gateway syncing policies',
      };
    }
    if (status === 429) {
      const lbl = budgetScopeBlockLabel(scope);
      return { category: 'budget', shortLabel: lbl, label: lbl };
    }
  }

  if (status === 429) {
    if (KNOWN_BUDGET_SCOPES.has(scope)) {
      const lbl = budgetScopeBlockLabel(scope);
      return { category: 'budget', shortLabel: lbl, label: lbl };
    }
    return {
      category: 'rate_limit',
      shortLabel: 'Rate limit reached',
      label: retrySec
        ? `Rate limit reached (retry in ${retrySec}s)`
        : 'Rate limit reached (retry shortly)',
    };
  }
  if (status === 403) {
    return {
      category: 'model_policy',
      shortLabel: 'Model not allowed',
      label: 'Model not allowed',
    };
  }
  if (status === 400) {
    return {
      category: 'guardrail',
      shortLabel: 'Model Armor',
      label: 'Blocked by Model Armor',
    };
  }
  if (status === 503) {
    return {
      category: 'system',
      shortLabel: 'Gateway syncing',
      label: 'Gateway syncing policies',
    };
  }
  if (status !== null && status >= 500) {
    return {
      category: 'system',
      shortLabel: 'Gateway error',
      label: 'Gateway error',
    };
  }

  return {
    category: 'system',
    shortLabel: 'Blocked',
    label: 'Request blocked by gateway',
  };
}

function isRateLimitBlock(input = {}) {
  const cat = String(input.blockCategory || '').trim().toLowerCase();
  const action = String(input.budgetAction || '').trim().toLowerCase();
  const code = String(input.errorCode || '').trim().toUpperCase();
  if (cat === 'rate_limit' || action === 'rate_limited') return true;
  if (
    code &&
    (code === 'RATE_LIMIT_CONCURRENCY' ||
      code === 'RATE_LIMIT_RPM' ||
      code === 'RATE_LIMIT_TPM' ||
      code === 'MAX_PARALLEL_REQUESTS' ||
      code === 'REQUEST_TOKEN_LIMIT_EXCEEDED' ||
      code.startsWith('RATE_LIMIT_') ||
      code.includes('CONCURRENCY'))
  ) {
    return true;
  }
  return false;
}

/**
 * Parses Gateway Live Budget Response Headers (`X-AGY-*` & `Retry-After`).
 * @param {Record<string, any> | null | undefined} headers
 */
function parseBudgetHeaders(headers) {
  const requestedModel = getHeaderValue(headers, 'x-agy-requested-model');
  const servedModel = getHeaderValue(headers, 'x-agy-served-model');
  const rawAction = getHeaderValue(headers, 'x-agy-budget-action');
  const budgetAction = rawAction ? rawAction.toLowerCase() : null;
  const triggeredScope = getHeaderValue(headers, 'x-agy-triggered-scope');
  const teamId = getHeaderValue(headers, 'x-agy-team-id');
  const teamName = getHeaderValue(headers, 'x-agy-team-name');
  const requestId = getHeaderValue(headers, 'x-agy-request-id');
  const traceId = getHeaderValue(headers, 'x-agy-trace-id');
  const errorCode =
    getHeaderValue(headers, 'x-agy-error-code') ||
    getHeaderValue(headers, 'x-agy-rate-limit-reason');
  const rawBlockCategory = getHeaderValue(headers, 'x-agy-block-category');
  const normBlockCategory = rawBlockCategory ? rawBlockCategory.toLowerCase() : null;
  const blockCategory =
    normBlockCategory && VALID_BLOCK_CATEGORIES.has(normBlockCategory) ? normBlockCategory : null;
  const retryAfterSec = parseRetryAfterSeconds(getHeaderValue(headers, 'retry-after'));

  const userSpendUsd = toFiniteNonNegativeNumber(getHeaderValue(headers, 'x-agy-user-spend-usd'));
  const rawLimit = getHeaderValue(headers, 'x-agy-user-limit-usd');
  const userUncapped = Boolean(rawLimit && rawLimit.toLowerCase() === 'uncapped');
  const userLimitUsd = userUncapped ? null : toFiniteNonNegativeNumber(rawLimit);
  const userPct = toFiniteNonNegativeNumber(getHeaderValue(headers, 'x-agy-user-pct'));
  const userDailySpendUsd = toFiniteNonNegativeNumber(
    getHeaderValue(headers, 'x-agy-user-daily-spend-usd'),
  );
  const rawDailyLimit = getHeaderValue(headers, 'x-agy-user-daily-limit-usd');
  const userDailyUncapped = Boolean(rawDailyLimit && rawDailyLimit.toLowerCase() === 'uncapped');
  const userDailyLimitUsd = userDailyUncapped ? null : toFiniteNonNegativeNumber(rawDailyLimit);
  const userDailyPct = toFiniteNonNegativeNumber(getHeaderValue(headers, 'x-agy-user-daily-pct'));

  return {
    requestedModel,
    servedModel,
    budgetAction,
    triggeredScope,
    teamId,
    teamName,
    requestId,
    traceId,
    errorCode,
    blockCategory,
    retryAfterSec,
    userSpendUsd,
    userLimitUsd,
    userUncapped,
    userPct,
    userDailySpendUsd,
    userDailyLimitUsd,
    userDailyUncapped,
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
    getHeaderValue(responseHeaders, 'x-agy-user-spend-usd') ||
    getHeaderValue(responseHeaders, 'x-agy-user-daily-spend-usd') ||
    getHeaderValue(responseHeaders, 'x-agy-error-code') ||
    getHeaderValue(responseHeaders, 'x-agy-block-category')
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
      if (!acc.usageFormat) acc.usageFormat = 'genai';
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

function extractCacheCreationTiers(usage, details) {
  const candidates = [
    usage && usage.cache_creation,
    usage && usage.cache_creation_token_details,
    details && details.cache_creation,
    details && details.cache_creation_token_details,
  ];
  let eph5m = 0;
  let eph1h = 0;
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object') continue;
    if (eph5m === 0) eph5m = toFiniteInt(obj.ephemeral_5m_input_tokens);
    if (eph1h === 0) eph1h = toFiniteInt(obj.ephemeral_1h_input_tokens);
  }
  if (eph1h === 0 && usage) {
    eph1h = toFiniteInt(usage.cache_creation_1h_input_tokens ?? usage.cache_creation_1h_tokens);
  }
  if (eph5m === 0 && details && typeof details === 'object') {
    eph5m = toFiniteInt(details.ephemeral_5m_input_tokens);
  }
  if (eph1h === 0 && details && typeof details === 'object') {
    eph1h = toFiniteInt(details.ephemeral_1h_input_tokens ?? details.cache_creation_1h_input_tokens);
  }
  return { eph5m, eph1h };
}

function applyStandardUsageBlock(usage, acc, isAnthropicHint) {
  if (!usage || typeof usage !== 'object') return;

  // OpenAI Chat Completions format: prompt_tokens / completion_tokens
  if ('prompt_tokens' in usage || 'completion_tokens' in usage) {
    const promptTotal = toFiniteInt(usage.prompt_tokens);
    const completionTotal = toFiniteInt(usage.completion_tokens);
    const promptDetails = usage.prompt_tokens_details || usage.input_tokens_details || null;
    const cached = toFiniteInt(
      (promptDetails && promptDetails.cached_tokens) ??
        usage.cached_tokens ??
        usage.cache_read_input_tokens,
    );
    const reasoning = toFiniteInt(
      (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) ??
        usage.reasoning_tokens,
    );
    const rawCacheCreate = toFiniteInt(
      usage.cache_creation_input_tokens ?? (promptDetails && promptDetails.cache_creation_tokens),
    );
    const { eph5m, eph1h } = extractCacheCreationTiers(usage, promptDetails);
    const cacheCreate = Math.max(rawCacheCreate, eph5m + eph1h);
    const uncached = Math.max(0, promptTotal - cached - cacheCreate);
    const output = Math.max(0, completionTotal - reasoning);

    if (promptTotal > 0 || completionTotal > 0 || cached > 0 || reasoning > 0 || cacheCreate > 0) {
      acc.found = true;
      acc.usageFormat = 'openai';
      acc.inputTokens = Math.max(acc.inputTokens, uncached);
      acc.cachedInputTokens = Math.max(acc.cachedInputTokens, cached);
      acc.cacheCreationTokens = Math.max(acc.cacheCreationTokens, cacheCreate);
      acc.cacheCreation1hTokens = Math.max(acc.cacheCreation1hTokens, eph1h);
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
    'cache_read_input_tokens' in usage ||
    'cache_creation_input_tokens' in usage
  ) {
    const rawInput = toFiniteInt(usage.input_tokens);
    const rawCacheCreate = toFiniteInt(usage.cache_creation_input_tokens);
    const { eph5m, eph1h } = extractCacheCreationTiers(usage, null);
    const cacheCreate = Math.max(rawCacheCreate, eph5m + eph1h);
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
    const uncached = isResponsesApi ? Math.max(0, rawInput - cacheRead) : rawInput;
    const output = isResponsesApi ? Math.max(0, rawOutput - thinking) : rawOutput;

    if (uncached > 0 || cacheRead > 0 || cacheCreate > 0 || output > 0 || thinking > 0) {
      acc.found = true;
      acc.usageFormat = isResponsesApi ? 'openai' : 'anthropic';
      acc.inputTokens = Math.max(acc.inputTokens, uncached);
      acc.cachedInputTokens = Math.max(acc.cachedInputTokens, cacheRead);
      acc.cacheCreationTokens = Math.max(acc.cacheCreationTokens, cacheCreate);
      acc.cacheCreation1hTokens = Math.max(acc.cacheCreation1hTokens, eph1h);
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
    usageFormat: null,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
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
    acc.inputTokens +
    acc.cachedInputTokens +
    acc.cacheCreationTokens +
    acc.outputTokens +
    acc.thinkingTokens;
  return {
    found: acc.found,
    usageFormat: acc.usageFormat,
    inputTokens: acc.inputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    cacheCreationTokens: acc.cacheCreationTokens,
    cacheCreation1hTokens: acc.cacheCreation1hTokens,
    outputTokens: acc.outputTokens,
    thinkingTokens: acc.thinkingTokens,
    totalTokens,
    model: acc.model,
  };
}

/**
 * Normalizes a provider-prefixed, path-qualified, or effort-suffixed model ID for pricing lookups.
 * @param {unknown} rawModel
 * @param {{ stripEffort?: boolean }} [opts]
 * @returns {string}
 */
function normalizePricingModelId(rawModel, { stripEffort = true } = {}) {
  if (!rawModel) return '';
  let model = String(rawModel).trim();
  if (!model) return '';
  const modelsIdx = model.lastIndexOf('/models/');
  if (modelsIdx >= 0) {
    model = model.slice(modelsIdx + '/models/'.length);
  }
  const colonIdx = model.indexOf(':');
  if (colonIdx >= 0) {
    model = model.slice(0, colonIdx);
  }
  model = model.trim().toLowerCase();
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of PRICING_MODEL_PREFIXES) {
      if (model.startsWith(prefix)) {
        model = model.slice(prefix.length);
        changed = true;
      }
    }
  }
  if (stripEffort) {
    for (const suffix of PRICING_EFFORT_SUFFIXES) {
      if (model.endsWith(suffix) && model.length > suffix.length) {
        model = model.slice(0, -suffix.length);
        break;
      }
    }
  }
  return model;
}

/**
 * Normalizes a pricing entry from either `/me/usage` (camelCase) or `/v1/models` (snake_case).
 * @param {any} raw
 */
function normalizePricingEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsedIn = toFiniteNonNegativeNumber(raw.inputUsdPer1m ?? raw.input_usd_per_1m);
  const parsedOut = toFiniteNonNegativeNumber(raw.outputUsdPer1m ?? raw.output_usd_per_1m);
  if (parsedIn === null && parsedOut === null) return null;
  const inputUsdPer1m = parsedIn ?? 0;
  const outputUsdPer1m = parsedOut ?? 0;
  const cachedInputUsdPer1m =
    toFiniteNonNegativeNumber(raw.cachedInputUsdPer1m ?? raw.cached_input_usd_per_1m) ?? 0;
  const rawThink = toFiniteNonNegativeNumber(
    raw.thinkingOutputUsdPer1m ?? raw.thinking_output_usd_per_1m,
  );
  const thinkingOutputUsdPer1m = rawThink !== null && rawThink > 0 ? rawThink : outputUsdPer1m;
  const cacheCreationInputUsdPer1m = toFiniteNonNegativeNumber(
    raw.cacheCreationInputUsdPer1m ?? raw.cache_creation_input_usd_per_1m,
  );
  const rawCacheWrite =
    raw.cacheWriteUsdPer1m !== undefined ? raw.cacheWriteUsdPer1m : raw.cache_write_usd_per_1m;
  const cacheWriteUsdPer1m =
    rawCacheWrite === null || rawCacheWrite === '' || rawCacheWrite === undefined
      ? null
      : toFiniteNonNegativeNumber(rawCacheWrite);
  const rawEff =
    raw.cacheWriteEffectiveAt !== undefined
      ? raw.cacheWriteEffectiveAt
      : raw.cache_write_effective_at;
  const cacheWriteEffectiveAt = typeof rawEff === 'string' && rawEff.trim() ? rawEff.trim() : null;
  const longContextThreshold = toFiniteInt(
    raw.longContextThreshold ?? raw.long_context_threshold,
  );
  const rawLcMult = toFiniteNonNegativeNumber(
    raw.longContextMultiplier ?? raw.long_context_multiplier,
  );
  const longContextMultiplier = rawLcMult !== null && rawLcMult > 0 ? rawLcMult : 1;
  const rawLcOutMult = toFiniteNonNegativeNumber(
    raw.longContextOutputMultiplier ?? raw.long_context_output_multiplier,
  );
  const longContextOutputMultiplier =
    rawLcOutMult !== null && rawLcOutMult > 0 ? rawLcOutMult : longContextMultiplier;

  return {
    inputUsdPer1m,
    outputUsdPer1m,
    cachedInputUsdPer1m,
    thinkingOutputUsdPer1m,
    ...(cacheCreationInputUsdPer1m !== null ? { cacheCreationInputUsdPer1m } : {}),
    cacheWriteUsdPer1m,
    cacheWriteEffectiveAt,
    longContextThreshold,
    longContextMultiplier,
    longContextOutputMultiplier,
  };
}

/**
 * Merges pricing entries from a map, plain record (`{ [modelId]: pricing }`), or `/v1/models` array.
 * @param {any} input
 * @param {Map<string, any>} [target]
 * @returns {Map<string, any>}
 */
function normalizePricingMap(input, target = new Map()) {
  if (!input) return target;
  const put = (rawId, rawPricing) => {
    const entry = normalizePricingEntry(rawPricing);
    if (!entry) return;
    const exactKey = normalizePricingModelId(rawId, { stripEffort: false });
    const baseKey = normalizePricingModelId(rawId, { stripEffort: true });
    if (exactKey) target.set(exactKey, entry);
    if (baseKey && !target.has(baseKey)) target.set(baseKey, entry);
  };
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) put(k, v);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (item && typeof item === 'object' && item.pricing) {
        put(item.id || item.modelId || item.name, item.pricing);
      }
    }
  } else if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) put(k, v);
  }
  return target;
}

function lookupModelPricing(pricingSource, modelId) {
  if (!pricingSource || !modelId) return null;
  const exactKey = normalizePricingModelId(modelId, { stripEffort: false });
  const baseKey = normalizePricingModelId(modelId, { stripEffort: true });
  if (pricingSource instanceof Map) {
    return (exactKey && pricingSource.get(exactKey)) || (baseKey && pricingSource.get(baseKey)) || null;
  }
  if (typeof pricingSource === 'object') {
    const raw =
      (exactKey && pricingSource[exactKey]) ||
      (baseKey && pricingSource[baseKey]) ||
      pricingSource[String(modelId).trim()] ||
      null;
    return normalizePricingEntry(raw);
  }
  return null;
}

function resolveActiveCacheWriteRate(rates, nowMs) {
  if (!rates || rates.cacheWriteUsdPer1m === null || rates.cacheWriteUsdPer1m === undefined) {
    return null;
  }
  if (!(typeof rates.cacheWriteUsdPer1m === 'number') || !Number.isFinite(rates.cacheWriteUsdPer1m) || rates.cacheWriteUsdPer1m <= 0) {
    return null;
  }
  if (rates.cacheWriteEffectiveAt) {
    const effMs = Date.parse(rates.cacheWriteEffectiveAt);
    if (!Number.isFinite(effMs) || nowMs < effMs) {
      return null;
    }
  }
  return rates.cacheWriteUsdPer1m;
}

/**
 * Computes USD cost for a single call strictly from token counts and console-provided model pricing.
 * Returns `0` when pricing for `modelId` is unknown.
 * @param {string | null} modelId
 * @param {{
 *   inputTokens?: number,
 *   cachedInputTokens?: number,
 *   outputTokens?: number,
 *   thinkingTokens?: number,
 *   cacheCreationTokens?: number,
 *   cacheCreation1hTokens?: number,
 *   usageFormat?: string | null
 * }} tokens
 * @param {Map<string, any> | Record<string, any> | null} [pricingMap=null]
 * @param {number} [nowMs=Date.now()]
 * @returns {number}
 */
function computeCallCostUsd(modelId, tokens, pricingMap = null, nowMs = Date.now()) {
  if (!tokens || !pricingMap) return 0;
  const rates = lookupModelPricing(pricingMap, modelId);
  if (!rates) return 0;

  const isClaude = /claude/i.test(String(modelId || ''));
  let billableInput = toFiniteInt(tokens.inputTokens);
  const cachedInput = toFiniteInt(tokens.cachedInputTokens);
  const output = toFiniteInt(tokens.outputTokens);
  const thinking = toFiniteInt(tokens.thinkingTokens);
  let cacheCreate = toFiniteInt(tokens.cacheCreationTokens);
  let cacheCreate1h = isClaude ? toFiniteInt(tokens.cacheCreation1hTokens) : 0;
  if (cacheCreate1h > cacheCreate) {
    cacheCreate = cacheCreate1h;
  }
  const contextTotal = billableInput + cachedInput + cacheCreate;

  const inRate = rates.inputUsdPer1m;
  let cacheCreate5mRate =
    typeof rates.cacheCreationInputUsdPer1m === 'number'
      ? rates.cacheCreationInputUsdPer1m
      : inRate * 1.25;
  const cacheCreate1hRate = inRate * 2.0;

  if (!isClaude) {
    const writeRate = resolveActiveCacheWriteRate(rates, nowMs);
    if (writeRate !== null) {
      if (contextTotal >= MIN_CACHED_PROMPT_TOKENS && cacheCreate === 0) {
        cacheCreate = billableInput;
        billableInput = 0;
      }
      cacheCreate5mRate = writeRate;
    } else if (tokens.usageFormat !== 'anthropic' && tokens.usageFormat !== 'openai') {
      billableInput += cacheCreate;
      cacheCreate = 0;
    }
    cacheCreate1h = 0;
  }

  const cacheCreate5m = Math.max(0, cacheCreate - cacheCreate1h);
  const inLongContext =
    rates.longContextThreshold > 0 && contextTotal > rates.longContextThreshold;
  const inMult =
    inLongContext && rates.longContextMultiplier > 1 ? rates.longContextMultiplier : 1;
  const outMult =
    inLongContext && rates.longContextOutputMultiplier > 1
      ? rates.longContextOutputMultiplier
      : 1;

  const usd =
    (billableInput * inRate * inMult +
      cachedInput * rates.cachedInputUsdPer1m * inMult +
      cacheCreate5m * cacheCreate5mRate * inMult +
      cacheCreate1h * cacheCreate1hRate * inMult +
      output * rates.outputUsdPer1m * outMult +
      thinking * rates.thinkingOutputUsdPer1m * outMult) /
    1_000_000;
  return roundNumber(usd, 6);
}

/**
 * Computes USD cost for a local call from console-provided model pricing (returns `0` if unknown).
 * @param {string | null} modelId
 * @param {object} tokens
 * @param {Map<string, any> | Record<string, any> | null} [pricingMap=null]
 * @param {number} [nowMs=Date.now()]
 * @returns {number}
 */
function estimateLocalCostUsd(modelId, tokens, pricingMap = null, nowMs = Date.now()) {
  return computeCallCostUsd(modelId, tokens, pricingMap, nowMs);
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
function hasPendingTopUpRequest(snapshot) {
  const req =
    snapshot &&
    snapshot.cloud &&
    snapshot.cloud.latestTopUpRequest &&
    typeof snapshot.cloud.latestTopUpRequest === 'object'
      ? snapshot.cloud.latestTopUpRequest
      : null;
  return Boolean(req && req.status === 'pending');
}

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

  if (hasPendingTopUpRequest(snapshot)) {
    return PENDING_TOPUP_POLL_MS;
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
      ...(r && typeof r.servedDisplayName === 'string' && r.servedDisplayName.trim()
        ? { servedDisplayName: r.servedDisplayName.trim() }
        : {}),
      ...(r && typeof r.requestedDisplayName === 'string' && r.requestedDisplayName.trim()
        ? { requestedDisplayName: r.requestedDisplayName.trim() }
        : {}),
      ...(r && typeof r.provider === 'string' && r.provider.trim()
        ? { provider: r.provider.trim() }
        : {}),
      budgetAction: String((r && r.budgetAction) || 'allowed'),
      errorCode:
        r && typeof r.errorCode === 'string' && r.errorCode.trim() ? r.errorCode.trim() : null,
      triggeredScope:
        r && typeof r.triggeredScope === 'string' && r.triggeredScope.trim()
          ? r.triggeredScope.trim()
          : null,
      httpStatus:
        r && typeof r.httpStatus === 'number' && Number.isFinite(r.httpStatus)
          ? Math.floor(r.httpStatus)
          : null,
      blockCategory:
        r && typeof r.blockCategory === 'string' && r.blockCategory.trim()
          ? r.blockCategory.trim().toLowerCase()
          : null,
      blockReasonLabel:
        r && typeof r.blockReasonLabel === 'string' && r.blockReasonLabel.trim()
          ? r.blockReasonLabel.trim()
          : null,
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
  if (raw.modelPricing && typeof raw.modelPricing === 'object' && !Array.isArray(raw.modelPricing)) {
    const normalizedMap = normalizePricingMap(raw.modelPricing);
    if (normalizedMap.size > 0) {
      out.modelPricing = Object.fromEntries(normalizedMap.entries());
    }
  }
  if (raw.copilotSettings && typeof raw.copilotSettings === 'object' && !Array.isArray(raw.copilotSettings)) {
    out.copilotSettings = {
      enabled: raw.copilotSettings.enabled !== false,
      defaultModelId:
        typeof raw.copilotSettings.defaultModelId === 'string' &&
        raw.copilotSettings.defaultModelId.trim()
          ? raw.copilotSettings.defaultModelId.trim()
          : null,
      smallTaskModelId:
        typeof raw.copilotSettings.smallTaskModelId === 'string' &&
        raw.copilotSettings.smallTaskModelId.trim()
          ? raw.copilotSettings.smallTaskModelId.trim()
          : null,
    };
  }
  const normalizedClaudeCode = normalizeClaudeCodeSettings(raw.claudeCodeSettings);
  if (normalizedClaudeCode) {
    out.claudeCodeSettings = normalizedClaudeCode;
  }
  const normalizedCodex = normalizeCodexSettings(raw.codexSettings);
  if (normalizedCodex) {
    out.codexSettings = normalizedCodex;
  }
  if (raw.latestTopUpRequest === null) {
    out.latestTopUpRequest = null;
  } else if (
    raw.latestTopUpRequest &&
    typeof raw.latestTopUpRequest === 'object' &&
    !Array.isArray(raw.latestTopUpRequest)
  ) {
    const r = raw.latestTopUpRequest;
    const reqId = typeof r.requestId === 'string' && r.requestId.trim() ? r.requestId.trim() : '';
    const rawScopeType = String(r.scopeType || '').trim().toLowerCase();
    const rawStatus = String(r.status || '').trim().toLowerCase();
    if (
      reqId &&
      (rawScopeType === 'user' || rawScopeType === 'team' || rawScopeType === 'bu') &&
      (rawStatus === 'pending' ||
        rawStatus === 'approved' ||
        rawStatus === 'rejected' ||
        rawStatus === 'expired')
    ) {
      const rawPeriod = String(r.targetPeriod || '').trim().toLowerCase();
      out.latestTopUpRequest = {
        requestId: reqId,
        scopeType: rawScopeType,
        scopeId: typeof r.scopeId === 'string' ? r.scopeId.trim().slice(0, 128) : '',
        scopeName:
          typeof r.scopeName === 'string' && r.scopeName.trim()
            ? r.scopeName.trim().slice(0, 120)
            : null,
        status: rawStatus,
        requestedUsd: toFiniteNonNegativeNumber(r.requestedUsd) || 0,
        approvedUsd:
          r.approvedUsd === null || r.approvedUsd === undefined
            ? null
            : toFiniteNonNegativeNumber(r.approvedUsd),
        durationDays: Math.max(1, toFiniteInt(r.durationDays) || 1),
        targetPeriod:
          rawPeriod === 'daily' || rawPeriod === 'monthly'
            ? rawPeriod
            : rawScopeType === 'user'
              ? 'daily'
              : 'monthly',
        createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
        decidedAt:
          typeof r.decidedAt === 'string' && r.decidedAt.trim() ? r.decidedAt.trim() : null,
        expiresAt:
          typeof r.expiresAt === 'string' && r.expiresAt.trim() ? r.expiresAt.trim() : null,
        approverName:
          typeof r.approverName === 'string' && r.approverName.trim()
            ? r.approverName.trim().slice(0, 120)
            : null,
        approverEmail:
          typeof r.approverEmail === 'string' && r.approverEmail.trim()
            ? r.approverEmail.trim().slice(0, 160)
            : null,
        decisionNote:
          typeof r.decisionNote === 'string' && r.decisionNote.trim()
            ? r.decisionNote.trim().slice(0, 500)
            : null,
        requesterCount: Math.max(1, toFiniteInt(r.requesterCount) || 1),
      };
    }
  }
  if (raw.limitingScope === null) {
    out.limitingScope = null;
  } else if (typeof raw.limitingScope === 'string') {
    const ls = raw.limitingScope.trim().toLowerCase();
    if (KNOWN_BUDGET_SCOPES.has(ls)) {
      out.limitingScope = ls;
    }
  }
  if (raw.limitingTeamId === null) {
    out.limitingTeamId = null;
  } else if (typeof raw.limitingTeamId === 'string' && raw.limitingTeamId.trim()) {
    out.limitingTeamId = raw.limitingTeamId.trim().slice(0, 128);
  }
  if (raw.limitingTeamName === null) {
    out.limitingTeamName = null;
  } else if (typeof raw.limitingTeamName === 'string' && raw.limitingTeamName.trim()) {
    out.limitingTeamName = raw.limitingTeamName.trim().slice(0, 120);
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

    const cloudSyncedMs = (() => {
      const a = snapshot.lastCloudSyncAt ? Date.parse(snapshot.lastCloudSyncAt) : NaN;
      if (Number.isFinite(a)) return a;
      const b = snapshot.cloud && snapshot.cloud.syncedAt ? Date.parse(snapshot.cloud.syncedAt) : NaN;
      return Number.isFinite(b) ? b : null;
    })();
    const localHeaderMs = (() => {
      const rawTs = local ? local.lastHeaderAt || local.lastCallAt : null;
      const ms = rawTs ? Date.parse(rawTs) : NaN;
      return Number.isFinite(ms) ? ms : null;
    })();
    const cloudFresherThanLocalHeaders = Boolean(
      cloudLimits &&
        cloudSyncedMs !== null &&
        ((localHeaderMs !== null && cloudSyncedMs > localHeaderMs) ||
          (localHeaderMs === null && Boolean(snapshot.lastCloudSyncAt))),
    );

    if (cloudLimits) {
      const specs = [
        { key: 'daily', defaultScope: 'user_daily', defaultLabel: 'Daily Allowance', cycleKey: dayKey, priority: 4 },
        { key: 'monthly', defaultScope: 'user_monthly', defaultLabel: 'Monthly Personal', cycleKey: monthKey, priority: 3 },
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

    // Live gateway header override / fallback for user_daily and user_monthly so crossings
    // alert immediately after an LLM call without waiting for a cloud poll — skipped when
    // a fresher `/me/usage` cloud sync has superseded local headers.
    if (local && !cloudFresherThanLocalHeaders) {
      const hdrDailyPct = toFiniteNonNegativeNumber(local.lastHeaderDailyPct);
      const hdrDailySpend = toFiniteNonNegativeNumber(local.lastHeaderDailySpendUsd);
      const hdrDailyLimit = toFiniteNonNegativeNumber(local.lastHeaderDailyLimitUsd);
      if (hdrDailyPct !== null || (hdrDailyLimit !== null && hdrDailyLimit > 0 && hdrDailySpend !== null)) {
        const effectiveDailyPct =
          hdrDailyPct !== null
            ? hdrDailyPct
            : hdrDailyLimit && hdrDailySpend !== null
              ? (hdrDailySpend / hdrDailyLimit) * 100
              : 0;
        const existingDaily = candidates.find((c) => c.scope === 'user_daily');
        if (existingDaily) {
          if (hdrDailyLimit !== null && hdrDailyLimit > existingDaily.limitUsd) {
            existingDaily.limitUsd = hdrDailyLimit;
            existingDaily.utilizationPct = effectiveDailyPct;
            if (hdrDailySpend !== null) existingDaily.spendUsd = hdrDailySpend;
          } else if (effectiveDailyPct > existingDaily.utilizationPct) {
            existingDaily.utilizationPct = effectiveDailyPct;
            if (hdrDailySpend !== null) existingDaily.spendUsd = hdrDailySpend;
          }
          existingDaily.remainingPct = Math.max(0, roundNumber(100 - existingDaily.utilizationPct, 1));
        } else if (
          (hdrDailyLimit !== null && hdrDailyLimit > 0) ||
          (hdrDailySpend !== null && effectiveDailyPct > 0)
        ) {
          const derivedLimit =
            hdrDailyLimit !== null && hdrDailyLimit > 0
              ? hdrDailyLimit
              : roundNumber((hdrDailySpend / effectiveDailyPct) * 100, 2) || 1;
          candidates.push({
            scope: 'user_daily',
            label: 'Daily Allowance',
            cycleKey: dayKey,
            limitUsd: derivedLimit,
            spendUsd: hdrDailySpend || 0,
            utilizationPct: effectiveDailyPct,
            remainingPct: Math.max(0, roundNumber(100 - effectiveDailyPct, 1)),
            priority: 4,
          });
        }
      }

      const hdrPct = toFiniteNonNegativeNumber(local.lastHeaderPct);
      const hdrLimit = toFiniteNonNegativeNumber(local.lastHeaderLimitUsd);
      const hdrSpend = toFiniteNonNegativeNumber(local.lastHeaderSpendUsd);
      const cloudMonthlyUncapped = Boolean(cloudLimits && cloudLimits.monthly && cloudLimits.monthly.uncapped);
      if (!cloudMonthlyUncapped && hdrPct !== null && hdrLimit !== null && hdrLimit > 0) {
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
            priority: 3,
          });
        }
      }

      // Only escalate a local `blocked` action to 100% when it was an actual budget exhaustion
      // (NEVER on transient 429 rate/concurrency limits or Model Armor / model policy blocks),
      // and ONLY on the specific triggered personal scope.
      const isTransientOrNonBudget =
        isRateLimitBlock({
          errorCode: local.lastErrorCode,
          blockCategory: local.lastBlockCategory,
          budgetAction: local.lastBudgetAction,
        }) ||
        (local.lastBlockCategory && local.lastBlockCategory !== 'budget') ||
        (local.lastErrorCode &&
          formatBlockReason({
            errorCode: local.lastErrorCode,
            blockCategory: local.lastBlockCategory,
            triggeredScope: local.lastTriggeredScope,
            budgetAction: local.lastBudgetAction,
          }).category !== 'budget');

      if (local.lastBudgetAction === 'blocked' && !isTransientOrNonBudget && candidates.length > 0) {
        const scopeHint = String(local.lastTriggeredScope || '').trim().toLowerCase();
        let target = null;
        if (scopeHint) {
          target = candidates.find((c) => c.scope === scopeHint) || null;
        } else {
          target = candidates.find((c) => c.scope === 'user_daily') || candidates[0];
        }
        if (target && target.utilizationPct < 100) {
          target.utilizationPct = 100;
          target.remainingPct = 0;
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
            ? 'Requests are stopped until more budget is added or it resets.'
            : crossedTier >= 90
              ? 'Requests may use a lower-cost model until it resets.'
              : crossedTier >= 85
                ? 'You are close to the 90% model switch limit.'
                : 'Heads-up on your budget pace.';
        const budgetSubject =
          item.scope === 'user_daily'
            ? 'Your daily budget'
            : item.scope === 'user_monthly'
              ? 'Your monthly budget'
              : 'Your budget';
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
          message: `${budgetSubject} reached ${roundNumber(item.utilizationPct, 1)}% ($${item.spendUsd.toFixed(2)} / $${item.limitUsd.toFixed(2)}). ${actionHint}`,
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
  const getDpopNowSec =
    typeof options.getDpopNowSec === 'function'
      ? options.getDpopNowSec
      : () => Math.floor(nowFn() / 1000);
  const randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
  const rateLimitTtlMs =
    typeof options.rateLimitTtlMs === 'number' &&
    Number.isFinite(options.rateLimitTtlMs) &&
    options.rateLimitTtlMs > 0
      ? options.rateLimitTtlMs
      : TRANSIENT_RATE_LIMIT_TTL_MS;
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
    lastErrorCode: null,
    lastBlockCategory: null,
    lastTriggeredScope: null,
    lastTriggeredTeamId: null,
    lastTriggeredTeamName: null,
    lastBlockReasonLabel: null,
    lastRetryAfterSec: null,
    lastRateLimitedAt: null,
    lastHeaderAt: null,
    lastHeaderSpendUsd: null,
    lastHeaderLimitUsd: null,
    lastHeaderPct: null,
    lastHeaderDailySpendUsd: null,
    lastHeaderDailyLimitUsd: null,
    lastHeaderDailyUncapped: false,
    lastHeaderDailyPct: null,
    lastCallAt: null,
    otlpEventsSent: 0,
    lastOtlpAt: null,
    recentCalls: [],
  };

  let cloudData = null;
  const cloudModelPricing = new Map();
  const catalogModelPricing = new Map();
  let lastCloudSyncAtMs = null;
  let lastDetailsSyncAtMs = null;
  let lastCloudError = null;
  let refreshInFlight = null;
  let refreshInFlightDetails = false;
  let panelVisible = Boolean(options.panelVisible);
  let pollingActive = false;
  let pollTimer = null;
  let rateLimitClearTimer = null;
  let stopped = false;

  const alertEvaluator = new ThresholdAlertEvaluator({ nowFn });

  function clearRateLimitTimer() {
    if (rateLimitClearTimer) {
      clearTimeout(rateLimitClearTimer);
      rateLimitClearTimer = null;
    }
  }

  function clearTransientBlockState(nextBudgetAction = null) {
    clearRateLimitTimer();
    if (nextBudgetAction !== null) {
      localSession.lastBudgetAction = nextBudgetAction;
    }
    localSession.lastErrorCode = null;
    localSession.lastBlockCategory = null;
    localSession.lastTriggeredScope = null;
    localSession.lastTriggeredTeamId = null;
    localSession.lastTriggeredTeamName = null;
    localSession.lastBlockReasonLabel = null;
    localSession.lastRetryAfterSec = null;
    localSession.lastRateLimitedAt = null;
  }

  function scheduleRateLimitAutoClear(expectedRateLimitedAt) {
    clearRateLimitTimer();
    if (stopped) return;
    rateLimitClearTimer = setTimeout(() => {
      rateLimitClearTimer = null;
      if (stopped) return;
      if (
        localSession.lastBudgetAction === 'rate_limited' &&
        localSession.lastRateLimitedAt === expectedRateLimitedAt
      ) {
        clearTransientBlockState('allowed');
        emitUpdate();
      }
    }, rateLimitTtlMs);
    if (typeof rateLimitClearTimer.unref === 'function') {
      rateLimitClearTimer.unref();
    }
  }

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
        lastErrorCode: localSession.lastErrorCode,
        lastBlockCategory: localSession.lastBlockCategory,
        lastTriggeredScope: localSession.lastTriggeredScope,
        lastTriggeredTeamId: localSession.lastTriggeredTeamId,
        lastTriggeredTeamName: localSession.lastTriggeredTeamName,
        lastBlockReasonLabel: localSession.lastBlockReasonLabel,
        lastRetryAfterSec: localSession.lastRetryAfterSec,
        lastRateLimitedAt: localSession.lastRateLimitedAt,
        lastHeaderAt: localSession.lastHeaderAt,
        lastHeaderSpendUsd: localSession.lastHeaderSpendUsd,
        lastHeaderLimitUsd: localSession.lastHeaderLimitUsd,
        lastHeaderPct: localSession.lastHeaderPct,
        lastHeaderDailySpendUsd: localSession.lastHeaderDailySpendUsd,
        lastHeaderDailyLimitUsd: localSession.lastHeaderDailyLimitUsd,
        lastHeaderDailyUncapped: localSession.lastHeaderDailyUncapped,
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

  function setModelPricing(entries, { source = 'catalog' } = {}) {
    if (!entries) return;
    const target = source === 'cloud' ? cloudModelPricing : catalogModelPricing;
    if (source === 'cloud') {
      target.clear();
    }
    normalizePricingMap(entries, target);
  }

  function resolveEffectivePricing(modelId, usage, timestampMs) {
    const cloudRates = lookupModelPricing(cloudModelPricing, modelId);
    if (cloudRates) {
      return computeCallCostUsd(modelId, usage, cloudModelPricing, timestampMs);
    }
    return computeCallCostUsd(modelId, usage, catalogModelPricing, timestampMs);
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
    clearRateLimitTimer();
  }

  function resolveNextPollDelayMs(delayOverrideMs = null) {
    if (
      typeof delayOverrideMs === 'number' &&
      Number.isFinite(delayOverrideMs) &&
      delayOverrideMs >= 0
    ) {
      return delayOverrideMs;
    }
    const snap = getSnapshot();
    if (hasPendingTopUpRequest(snap)) {
      return PENDING_TOPUP_POLL_MS;
    }
    const adaptive = computeAdaptivePollIntervalMs({
      snapshot: snap,
      nowMs: nowFn(),
      overrideIntervalMs,
    });
    const floorMs = panelVisible ? DETAILS_REFRESH_THROTTLE_MS : BACKGROUND_POLL_MS;
    return Math.max(floorMs, adaptive);
  }

  function scheduleNextPoll(delayOverrideMs = null) {
    if (!pollingActive || stopped) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const baseDelayMs = resolveNextPollDelayMs(delayOverrideMs);
    const delayMs =
      delayOverrideMs === null || delayOverrideMs === undefined
        ? applyPollJitter(baseDelayMs, randomFn, POLL_JITTER_RATIO)
        : baseDelayMs;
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

  function deriveLimitStatus(utilizationPct, downgradePct = 90, hardStopPct = 100) {
    if (utilizationPct >= hardStopPct) return 'blocked';
    if (utilizationPct >= downgradePct) return 'downgraded';
    if (utilizationPct >= 70) return 'warning';
    return 'healthy';
  }

  /**
   * Applies fresh `X-AGY-User-*` response headers directly onto the in-memory `cloudData.limits`
   * snapshot (without altering `lastCloudSyncAtMs`) so gauges and status bar stay current
   * between background polls without firing a post-call `/me/usage` request.
   */
  function applyHeaderBudgetToCloud(parsedHeaders) {
    if (!cloudData || !cloudData.limits || typeof cloudData.limits !== 'object') {
      return;
    }
    const nextLimits = { ...cloudData.limits };
    let changed = false;

    const hasDailyHeader =
      parsedHeaders.userDailySpendUsd !== null ||
      parsedHeaders.userDailyUncapped ||
      parsedHeaders.userDailyLimitUsd !== null ||
      parsedHeaders.userDailyPct !== null;
    if (hasDailyHeader && nextLimits.daily && typeof nextLimits.daily === 'object') {
      const daily = { ...nextLimits.daily };
      if (parsedHeaders.userDailySpendUsd !== null) {
        daily.spendUsd = parsedHeaders.userDailySpendUsd;
      }
      if (parsedHeaders.userDailyUncapped) {
        daily.uncapped = true;
        daily.limitUsd = null;
      } else if (parsedHeaders.userDailyLimitUsd !== null) {
        daily.uncapped = false;
        daily.limitUsd = parsedHeaders.userDailyLimitUsd;
      }
      if (parsedHeaders.userDailyPct !== null) {
        daily.utilizationPct = parsedHeaders.userDailyPct;
      } else if (!daily.uncapped && typeof daily.limitUsd === 'number' && daily.limitUsd > 0) {
        daily.utilizationPct = roundNumber((daily.spendUsd / daily.limitUsd) * 100, 1);
      } else if (!daily.uncapped && daily.limitUsd === 0) {
        daily.utilizationPct = 100;
      }
      daily.remainingPct = daily.uncapped
        ? 100
        : Math.max(0, roundNumber(100 - daily.utilizationPct, 1));
      daily.status = daily.uncapped
        ? 'healthy'
        : deriveLimitStatus(daily.utilizationPct, daily.downgradePct, daily.hardStopPct);
      nextLimits.daily = daily;
      changed = true;
    }

    const hasMonthlyHeader =
      parsedHeaders.userSpendUsd !== null ||
      parsedHeaders.userUncapped ||
      parsedHeaders.userLimitUsd !== null ||
      parsedHeaders.userPct !== null;
    if (hasMonthlyHeader && nextLimits.monthly && typeof nextLimits.monthly === 'object') {
      const monthly = { ...nextLimits.monthly };
      if (parsedHeaders.userSpendUsd !== null) {
        monthly.spendUsd = parsedHeaders.userSpendUsd;
      }
      if (parsedHeaders.userUncapped) {
        monthly.uncapped = true;
        monthly.limitUsd = null;
      } else if (parsedHeaders.userLimitUsd !== null) {
        monthly.uncapped = false;
        monthly.limitUsd = parsedHeaders.userLimitUsd;
      }
      if (parsedHeaders.userPct !== null) {
        monthly.utilizationPct = parsedHeaders.userPct;
      } else if (
        !monthly.uncapped &&
        typeof monthly.limitUsd === 'number' &&
        monthly.limitUsd > 0
      ) {
        monthly.utilizationPct = roundNumber((monthly.spendUsd / monthly.limitUsd) * 100, 1);
      }
      monthly.remainingPct = monthly.uncapped
        ? 100
        : Math.max(0, roundNumber(100 - monthly.utilizationPct, 1));
      monthly.status = monthly.uncapped
        ? 'healthy'
        : deriveLimitStatus(monthly.utilizationPct, monthly.downgradePct, monthly.hardStopPct);
      nextLimits.monthly = monthly;
      changed = true;
    }

    if (changed) {
      cloudData = { ...cloudData, limits: nextLimits };
    }
  }

  async function executeSingleCloudFetch(accessToken, authCtx, { details = false } = {}) {
    const brokerBase = String(authCtx.brokerUrl || '').trim().replace(/\/+$/, '');
    if (!brokerBase) {
      throw new Error('Missing brokerUrl in auth context');
    }
    const baseEndpoint = `${brokerBase}/me/usage`;
    const endpoint = details ? `${baseEndpoint}?details=1` : baseEndpoint;
    const dpopProof = createDpopProof({
      privateJwk: authCtx.privateJwk,
      publicJwk: authCtx.publicJwk,
      method: 'GET',
      url: baseEndpoint,
      accessToken,
      nowSec: getDpopNowSec(),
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
   * Fetches authoritative individual usage from `GET <brokerUrl>/me/usage` (or `?details=1`
   * when `details` is requested / the usage panel is visible) with ES256 DPoP (`ath`).
   * @param {{ force?: boolean, details?: boolean }} [params={}]
   */
  async function refreshCloud({ force = false, details } = {}) {
    if (stopped) {
      return getSnapshot();
    }
    const wantDetails = details !== undefined ? Boolean(details) : panelVisible;
    if (refreshInFlight) {
      if (!wantDetails || refreshInFlightDetails) {
        return refreshInFlight;
      }
      await refreshInFlight.catch(() => {});
      if (stopped) {
        return getSnapshot();
      }
      if (refreshInFlight && (!wantDetails || refreshInFlightDetails)) {
        return refreshInFlight;
      }
    }
    const nowMs = nowFn();
    const pendingTopUp = Boolean(
      cloudData &&
        cloudData.latestTopUpRequest &&
        cloudData.latestTopUpRequest.status === 'pending',
    );
    if (!force) {
      if (pendingTopUp) {
        if (lastCloudSyncAtMs !== null && nowMs - lastCloudSyncAtMs < PENDING_TOPUP_POLL_MS - 250) {
          return getSnapshot();
        }
      } else if (wantDetails) {
        if (
          lastDetailsSyncAtMs !== null &&
          nowMs - lastDetailsSyncAtMs < DETAILS_REFRESH_THROTTLE_MS
        ) {
          return getSnapshot();
        }
      } else if (lastCloudSyncAtMs !== null && nowMs - lastCloudSyncAtMs < BACKGROUND_POLL_MS) {
        return getSnapshot();
      }
    }
    const fetchDetails = Boolean(
      wantDetails &&
        (!pendingTopUp ||
          force ||
          lastDetailsSyncAtMs === null ||
          nowMs - lastDetailsSyncAtMs >= DETAILS_REFRESH_THROTTLE_MS),
    );

    refreshInFlightDetails = fetchDetails;
    refreshInFlight = (async () => {
      try {
        const authCtx = getAuthContext();
        if (!authCtx || !authCtx.brokerUrl || !authCtx.privateJwk || !authCtx.publicJwk) {
          throw new Error('Not authenticated: missing broker auth context');
        }

        let accessToken = await getAccessToken();
        let resp = await executeSingleCloudFetch(accessToken, authCtx, { details: fetchDetails });

        if (resp && resp.statusCode === 401 && onUnauthorizedAccessToken) {
          onUnauthorizedAccessToken(accessToken);
          accessToken = await getAccessToken();
          resp = await executeSingleCloudFetch(accessToken, authCtx, { details: fetchDetails });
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
        const detailsOmitted =
          !fetchDetails || (resp.json && resp.json.detailsLoaded === false);

        if (detailsOmitted && cloudData) {
          const prevUid = cloudData.user && cloudData.user.userId ? cloudData.user.userId : '';
          const nextUid = sanitized.user && sanitized.user.userId ? sanitized.user.userId : '';
          if (!prevUid || !nextUid || prevUid === nextUid) {
            for (const key of ['dailyBurn14d', 'topModels', 'topTools', 'recentRequests']) {
              const incoming = sanitized[key];
              if (
                (incoming === undefined || (Array.isArray(incoming) && incoming.length === 0)) &&
                cloudData[key] !== undefined
              ) {
                sanitized[key] = cloudData[key];
              }
            }
            if (cloudData.windows) {
              const prevW = cloudData.windows;
              const nextW = sanitized.windows || {};
              const mergeWin = (k) => {
                const p = prevW[k];
                const n = nextW[k];
                if (!n) return p;
                if (!p) return n;
                const noTokens =
                  (n.requestCount || 0) === 0 &&
                  (n.inputTokens || 0) === 0 &&
                  (n.outputTokens || 0) === 0 &&
                  (n.cachedInputTokens || 0) === 0;
                return noTokens ? { ...p, ...n, requestCount: p.requestCount, inputTokens: p.inputTokens, cachedInputTokens: p.cachedInputTokens, outputTokens: p.outputTokens, thinkingTokens: p.thinkingTokens, totalTokens: p.totalTokens } : n;
              };
              sanitized.windows = {
                ...prevW,
                ...nextW,
                ...(prevW.today || nextW.today ? { today: mergeWin('today') } : {}),
                ...(prevW.month || nextW.month ? { month: mergeWin('month') } : {}),
                ...(prevW.mtd || nextW.mtd ? { mtd: mergeWin('mtd') } : {}),
                ...(prevW.rolling14d || nextW.rolling14d ? { rolling14d: mergeWin('rolling14d') } : {}),
                ...(prevW.rolling30d || nextW.rolling30d ? { rolling30d: mergeWin('rolling30d') } : {}),
              };
            }
          }
        }

        const syncedAtMs = nowFn();
        if (sanitized.modelPricing) {
          setModelPricing(sanitized.modelPricing, { source: 'cloud' });
        }
        if (options.onResponseHeaders && resp && resp.headers) {
          try {
            options.onResponseHeaders(resp.headers);
          } catch {
            // Ignore response header observer errors
          }
        }
        cloudData = sanitized;
        lastCloudSyncAtMs = syncedAtMs;
        if (fetchDetails) {
          lastDetailsSyncAtMs = syncedAtMs;
        }
        lastCloudError = null;

        // Clear sticky local blocked / rate_limited state whenever a newer /me/usage sync
        // confirms daily allowance, optional monthly ceiling, and shared pools are not blocked.
        const cloudDaily = sanitized.limits && sanitized.limits.daily ? sanitized.limits.daily : null;
        const cloudMonthly =
          sanitized.limits && sanitized.limits.monthly ? sanitized.limits.monthly : null;
        const dailyBlocked = Boolean(
          cloudDaily &&
            !cloudDaily.uncapped &&
            (cloudDaily.status === 'blocked' || cloudDaily.limitUsd === 0),
        );
        const monthlyBlocked = Boolean(
          cloudMonthly && !cloudMonthly.uncapped && cloudMonthly.status === 'blocked',
        );
        const sharedBlocked = Boolean(
          (sanitized.sharedPoolNotice && sanitized.sharedPoolNotice.state === 'blocked') ||
            (sanitized.limitingScope === 'org_monthly' &&
              (!sanitized.sharedPoolNotice || sanitized.sharedPoolNotice.state === 'blocked')) ||
            (sanitized.limits &&
              sanitized.limits.teamMonthly &&
              sanitized.limits.teamMonthly.status === 'blocked') ||
            (sanitized.limits &&
              sanitized.limits.buMonthly &&
              sanitized.limits.buMonthly.status === 'blocked'),
        );
        const cloudConfirmsNotBlocked = !dailyBlocked && !monthlyBlocked && !sharedBlocked;

        if (cloudConfirmsNotBlocked) {
          const parsedSyncedAtMs = sanitized.syncedAt ? Date.parse(sanitized.syncedAt) : NaN;
          const effectiveCloudMs = Number.isFinite(parsedSyncedAtMs)
            ? Math.max(lastCloudSyncAtMs, parsedSyncedAtMs)
            : lastCloudSyncAtMs;
          const localCallMs = localSession.lastCallAt ? Date.parse(localSession.lastCallAt) : NaN;
          const isNewerThanLastCall =
            !Number.isFinite(localCallMs) || effectiveCloudMs > localCallMs;
          const cloudDowngraded = Boolean(
            (cloudDaily && !cloudDaily.uncapped && cloudDaily.status === 'downgraded') ||
              (cloudMonthly && !cloudMonthly.uncapped && cloudMonthly.status === 'downgraded') ||
              (sanitized.sharedPoolNotice && sanitized.sharedPoolNotice.state === 'downgraded'),
          );
          const nextHealthyAction = cloudDowngraded ? 'downgraded' : 'allowed';

          if (
            localSession.lastBudgetAction === 'rate_limited' ||
            localSession.lastBudgetAction === 'policy_blocked'
          ) {
            clearTransientBlockState(nextHealthyAction);
          } else if (localSession.lastBudgetAction === 'blocked' && isNewerThanLastCall) {
            clearTransientBlockState(nextHealthyAction);
          }
        }
      } catch (err) {
        lastCloudError = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        refreshInFlight = null;
        refreshInFlightDetails = false;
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
   * and updates the 50-entry local ring buffer without triggering a post-call cloud refresh.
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
    clientSurface = null,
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
      const rawBudgetAction =
        parsedHeaders.budgetAction ||
        (statusCode === 429 ? 'blocked' : isError ? 'error' : 'allowed');

      const isRejectedCall = Boolean(
        rawBudgetAction === 'blocked' ||
          rawBudgetAction === 'rate_limited' ||
          rawBudgetAction === 'policy_blocked' ||
          statusCode >= 400 ||
          parsedHeaders.errorCode,
      );
      const blockReason = isRejectedCall
        ? formatBlockReason({
            errorCode: parsedHeaders.errorCode,
            blockCategory: parsedHeaders.blockCategory,
            triggeredScope: parsedHeaders.triggeredScope,
            httpStatus: statusCode,
            budgetAction: rawBudgetAction,
            retryAfterSec: parsedHeaders.retryAfterSec,
          })
        : null;

      // Record action preserves 'blocked' for activity feed filters while localSession distinguishes
      // transient rate limits & non-budget policy rejections from real USD budget hard-stops.
      const recordBudgetAction = isRejectedCall
        ? rawBudgetAction === 'error'
          ? 'error'
          : 'blocked'
        : rawBudgetAction;
      let sessionBudgetAction = rawBudgetAction;
      if (isRejectedCall && blockReason) {
        if (blockReason.category === 'rate_limit') {
          sessionBudgetAction = 'rate_limited';
        } else if (blockReason.category === 'budget') {
          sessionBudgetAction = 'blocked';
        } else {
          sessionBudgetAction = 'policy_blocked';
        }
      }

      const tokensPerSec =
        usage.outputTokens > 0
          ? roundNumber(usage.outputTokens / Math.max(0.05, durationSec), 1)
          : 0;

      // Compute each call's cost directly from its token counts and console-provided model pricing
      // (preferring /me/usage modelPricing over /v1/models pricing; never subtracting spend headers
      // or falling back to stale hardcoded rates).
      let callCostUsd = 0;
      if (usage.totalTokens > 0) {
        callCostUsd = resolveEffectivePricing(effectiveServedModel, usage, finishedAtMs);
      }

      const timestampIso = new Date(finishedAtMs).toISOString();

      // Update live header fields on localSession
      const hasAnyUserHeader =
        parsedHeaders.userSpendUsd !== null ||
        parsedHeaders.userUncapped ||
        parsedHeaders.userLimitUsd !== null ||
        parsedHeaders.userPct !== null ||
        parsedHeaders.userDailySpendUsd !== null ||
        parsedHeaders.userDailyUncapped ||
        parsedHeaders.userDailyLimitUsd !== null ||
        parsedHeaders.userDailyPct !== null;
      if (hasAnyUserHeader) {
        localSession.lastHeaderAt = timestampIso;
      }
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
      if (parsedHeaders.userDailyUncapped) {
        localSession.lastHeaderDailyUncapped = true;
        localSession.lastHeaderDailyLimitUsd = null;
      } else if (parsedHeaders.userDailyLimitUsd !== null) {
        localSession.lastHeaderDailyUncapped = false;
        localSession.lastHeaderDailyLimitUsd = parsedHeaders.userDailyLimitUsd;
      }
      if (parsedHeaders.userDailyPct !== null) {
        localSession.lastHeaderDailyPct = parsedHeaders.userDailyPct;
      } else if (parsedHeaders.userDailyUncapped) {
        localSession.lastHeaderDailyPct = null;
      } else if (
        (parsedHeaders.userDailyLimitUsd !== null || parsedHeaders.userDailySpendUsd !== null) &&
        !localSession.lastHeaderDailyUncapped &&
        typeof localSession.lastHeaderDailyLimitUsd === 'number'
      ) {
        const effectiveDailySpend =
          localSession.lastHeaderDailySpendUsd !== null
            ? localSession.lastHeaderDailySpendUsd
            : cloudData && cloudData.limits && cloudData.limits.daily
              ? toFiniteNonNegativeNumber(cloudData.limits.daily.spendUsd)
              : null;
        if (localSession.lastHeaderDailyLimitUsd === 0) {
          localSession.lastHeaderDailyPct = 100;
        } else if (effectiveDailySpend !== null && localSession.lastHeaderDailyLimitUsd > 0) {
          localSession.lastHeaderDailyPct = roundNumber(
            (effectiveDailySpend / localSession.lastHeaderDailyLimitUsd) * 100,
            1,
          );
        }
      }
      if (hasAnyUserHeader) {
        applyHeaderBudgetToCloud(parsedHeaders);
        if (
          sessionBudgetAction !== 'blocked' &&
          cloudData &&
          cloudData.limitingScope === 'user_daily' &&
          cloudData.limits &&
          cloudData.limits.daily &&
          cloudData.limits.daily.status !== 'blocked'
        ) {
          cloudData = { ...cloudData, limitingScope: null };
        }
      }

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
      localSession.lastCallAt = timestampIso;

      if (sessionBudgetAction === 'rate_limited' && blockReason) {
        localSession.lastBudgetAction = 'rate_limited';
        localSession.lastErrorCode = parsedHeaders.errorCode || null;
        localSession.lastBlockCategory = 'rate_limit';
        localSession.lastTriggeredScope = parsedHeaders.triggeredScope || null;
        localSession.lastBlockReasonLabel = blockReason.label;
        localSession.lastRetryAfterSec = parsedHeaders.retryAfterSec;
        localSession.lastRateLimitedAt = timestampIso;
        scheduleRateLimitAutoClear(timestampIso);
      } else if (sessionBudgetAction === 'blocked' && blockReason) {
        clearRateLimitTimer();
        localSession.lastBudgetAction = 'blocked';
        localSession.lastErrorCode = parsedHeaders.errorCode || null;
        localSession.lastBlockCategory = 'budget';
        localSession.lastTriggeredScope = parsedHeaders.triggeredScope || null;
        localSession.lastTriggeredTeamId = parsedHeaders.teamId || null;
        localSession.lastTriggeredTeamName = parsedHeaders.teamName || null;
        localSession.lastBlockReasonLabel = blockReason.label;
        localSession.lastRetryAfterSec = parsedHeaders.retryAfterSec;
        localSession.lastRateLimitedAt = null;
      } else if (sessionBudgetAction === 'policy_blocked' && blockReason) {
        clearRateLimitTimer();
        localSession.lastBudgetAction = 'policy_blocked';
        localSession.lastErrorCode = parsedHeaders.errorCode || null;
        localSession.lastBlockCategory = blockReason.category;
        localSession.lastTriggeredScope = parsedHeaders.triggeredScope || null;
        localSession.lastTriggeredTeamId = parsedHeaders.teamId || null;
        localSession.lastTriggeredTeamName = parsedHeaders.teamName || null;
        localSession.lastBlockReasonLabel = blockReason.label;
        localSession.lastRetryAfterSec = parsedHeaders.retryAfterSec;
        localSession.lastRateLimitedAt = null;
      } else {
        clearTransientBlockState(sessionBudgetAction);
      }

      // Strictly metadata-only call record (ZERO prompt/response content, ZERO tokens/secrets).
      // Emits canonical `costUsd`/`statusCode` alongside Go-compatible `estimatedCostUsd`/`httpStatus`.
      const record = {
        requestId: parsedHeaders.requestId || `local-${crypto.randomUUID()}`,
        timestamp: timestampIso,
        requestedModel: effectiveRequestedModel,
        servedModel: effectiveServedModel,
        budgetAction: recordBudgetAction,
        triggeredScope: parsedHeaders.triggeredScope,
        errorCode: parsedHeaders.errorCode || null,
        blockCategory: blockReason ? blockReason.category : null,
        blockReasonLabel: blockReason ? blockReason.label : null,
        retryAfterSec: parsedHeaders.retryAfterSec,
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
        clientSurface: clientSurface || 'antigravity-ide',
        traceId: parsedHeaders.traceId,
        source: 'local',
      };

      localSession.recentCalls.unshift(record);
      if (localSession.recentCalls.length > MAX_RECENT_CALLS) {
        localSession.recentCalls.length = MAX_RECENT_CALLS;
      }

      emitUpdate();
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

  function setPanelVisible(visible) {
    const next = Boolean(visible);
    if (next === panelVisible) {
      return;
    }
    panelVisible = next;
    if (pollingActive && !stopped) {
      scheduleNextPoll();
      if (next) {
        refreshCloud({ force: false, details: true }).catch(() => {
          // Error recorded in snapshot; never throw unhandled rejection
        });
      }
    }
  }

  function isPanelVisible() {
    return panelVisible;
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
    setModelPricing,
    getSnapshot,
    evaluateThresholdAlert,
    resetThresholdAlerts,
    startPolling,
    stopPolling,
    setOverrideIntervalMs,
    setPanelVisible,
    isPanelVisible,
    subscribe,
    stop,
  };
}

module.exports = {
  DEFAULT_IDLE_POLL_MS,
  BACKGROUND_POLL_MS,
  DETAILS_REFRESH_THROTTLE_MS,
  PENDING_TOPUP_POLL_MS,
  MIN_POLL_MS,
  MAX_POLL_MS,
  MAX_RECENT_CALLS,
  MAX_TAIL_BYTES,
  TRANSIENT_RATE_LIMIT_TTL_MS,
  POLL_JITTER_RATIO,
  applyPollJitter,
  ALERT_THRESHOLDS,
  MIN_CACHED_PROMPT_TOKENS,
  getJsonBuiltin,
  extractRequestedModelFromPath,
  parseRetryAfterSeconds,
  formatBlockReason,
  isRateLimitBlock,
  parseBudgetHeaders,
  isOtlpPath,
  isInferenceRequest,
  parseUsageFromResponseText,
  normalizePricingModelId,
  normalizePricingEntry,
  normalizePricingMap,
  computeCallCostUsd,
  estimateLocalCostUsd,
  computeAdaptivePollIntervalMs,
  hasPendingTopUpRequest,
  sanitizeCloudUsageResponse,
  ThresholdAlertEvaluator,
  createUsageTracker,
};
