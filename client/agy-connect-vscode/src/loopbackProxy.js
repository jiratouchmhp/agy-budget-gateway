'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { BRAND_NAME } = require('./brand');
const { CLAUDE_CODE_SURFACE, deriveClaudeCodeKey } = require('./claudeCode');
const {
  CODEX_CLI_SURFACE,
  CODEX_SURFACE,
  CODEX_VSCODE_SURFACE,
  deriveCodexKey,
  isCodexSurface,
  resolveCodexSurface,
} = require('./codexCli');
const { deriveOtlpKey } = require('./configBackup');
const { COPILOT_CLI_SURFACE, deriveCopilotCliKey } = require('./copilotCli');
const { getRefreshLockPath, withRefreshFileLock } = require('./jsonFiles');
const {
  BROKER_TOKEN_PREFIX,
  createDpopProof,
  parseBrokerTokenExpiryMs,
  timingSafeEqualStrings,
} = require('./dpopCrypto');
const { describeProblem, readErrorMessage } = require('./gatewayProblems');
const { formatModelDisplay } = require('./modelVisuals');
const {
  createUsageTracker,
  extractRequestedModelFromPath,
  isInferenceRequest,
  isOtlpPath,
} = require('./usageTracker');
const { createOutboundRequest } = require('./netTransport');
const {
  normalizeTrustedBrokerHosts,
  validateTrustedExternalUrl,
} = require('./uriValidator');
const {
  findGitRepoSlugUpward,
  findProjectConfigUpward,
} = require('./workspaceAttribution');

let PACKAGE_VERSION = '2.0.0';
try {
  const pkg = require('../package.json');
  if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
    PACKAGE_VERSION = pkg.version.trim();
  }
} catch {
  // Keep default fallback when loaded outside standard package layout
}

const DEFAULT_PORT = 8787;
const DEFAULT_CLIENT_VERSION = PACKAGE_VERSION;
const DEFAULT_REFRESH_LEAD_MS = 2 * 60 * 1000; // 2 minutes
const DEFAULT_EXPIRY_SAFETY_MARGIN_MS = 5 * 1000; // 5 seconds before exp
const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_BODY_IDLE_TIMEOUT_MS = 60 * 1000; // 60 seconds between request body chunks
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes idle between upstream chunks
const MAX_CLOCK_SKEW_ADJUST_SEC = 3600; // ±1 hour clamp for DPoP iat adjustment
const DEFAULT_BROKER_TIMEOUT_MS = 30 * 1000;
const DEFAULT_PERMANENT_ERROR_BACKOFF_MS = 60 * 1000; // 60 seconds
const LOCAL_SECRET_HEADER = 'x-agy-local-secret';
const HEALTH_NONCE_HEADER = 'x-agy-health-nonce';
const HEALTH_PROOF_HEADER = 'X-AGY-Health-Proof';
const HEALTH_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const FORBIDDEN_ENCODED_PATH_RE = /%(?:2f|5c|3f|23|00)/i;
const OTLP_SURFACE = 'otlp';
// Reserved derived-key surface labels rejected as /healthz challenge nonces (matches Go print_key.go).
const HEALTH_NONCE_DENYLIST = new Set([
  COPILOT_CLI_SURFACE,
  CLAUDE_CODE_SURFACE,
  CODEX_SURFACE,
  CODEX_CLI_SURFACE,
  CODEX_VSCODE_SURFACE,
  OTLP_SURFACE,
]);
const CLIENT_SURFACE_HEADER = 'x-agy-client-surface';
const COPILOT_CLI_ROUTES = new Set(['POST /v1/chat/completions', 'GET /v1/models']);
const CLAUDE_CODE_ROUTES = new Set([
  'POST /v1/messages',
  'POST /v1/messages/count_tokens',
  'GET /v1/models',
]);
const CODEX_ROUTES = new Set(['POST /v1/responses', 'GET /v1/models']);
const MAX_REFUSAL_BYTES = 64 * 1024;
const MIN_CLIENT_VERSION_HEADER = 'x-agy-min-client-version';
const BARE_OTLP_PATH_REWRITES = Object.freeze({
  'v1/logs': 'agy-otel/v1/logs',
  'v1/traces': 'agy-otel/v1/traces',
  'v1/metrics': 'agy-otel/v1/metrics',
});
const ANTIGRAVITY_UA_INDICATOR_RE = /antigravity|agy|jetski|google-genai|gl-go/i;
const ATTRIBUTION_HEADER_NAMES = Object.freeze([
  'X-AGY-Repo',
  'X-AGY-Project',
  'X-AGY-Team-Id',
  'X-AGY-Workflow',
  'X-AGY-Client-Surface',
  'X-AGY-Programming-Language',
  'X-AGY-Conversation-Id',
]);
const HEADER_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const PERMANENT_REFRESH_ERRORS = Object.freeze({
  DEVICE_REVOKED: Object.freeze({
    httpStatus: 401,
    grpcStatus: 'UNAUTHENTICATED',
    title: 'Device enrollment revoked or expired',
    buildFix: (portalUrl) =>
      portalUrl
        ? `This workstation's enrollment was revoked or expired. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`
        : `This workstation's enrollment was revoked or expired. Run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`,
  }),
  DEVICE_REAUTH_REQUIRED: Object.freeze({
    httpStatus: 401,
    grpcStatus: 'UNAUTHENTICATED',
    title: 'Sign in again to continue',
    buildFix: (portalUrl) =>
      portalUrl
        ? `Your sign-in reached the 30-day limit for your identity provider. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to sign in again.`
        : `Your sign-in reached the 30-day limit for your identity provider. Run "${BRAND_NAME}: Sign In & Connect" to sign in again.`,
  }),
  DEVICE_NOT_FOUND: Object.freeze({
    httpStatus: 401,
    grpcStatus: 'UNAUTHENTICATED',
    title: 'Workstation enrollment not found',
    buildFix: (portalUrl) =>
      portalUrl
        ? `This workstation enrollment was not found on the server. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`
        : `This workstation enrollment was not found on the server. Run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`,
  }),
  INVALID_REFRESH_TOKEN: Object.freeze({
    httpStatus: 401,
    grpcStatus: 'UNAUTHENTICATED',
    title: 'Sign in again to reconnect',
    buildFix: (portalUrl) =>
      portalUrl
        ? `Your saved sign-in is no longer valid. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to sign in again.`
        : `Your saved sign-in is no longer valid. Run "${BRAND_NAME}: Sign In & Connect" to sign in again.`,
  }),
  TOKEN_REUSE_DETECTED: Object.freeze({
    httpStatus: 401,
    grpcStatus: 'UNAUTHENTICATED',
    title: 'Session revoked for security (refresh token reuse detected)',
    buildFix: (portalUrl) =>
      portalUrl
        ? `A previously rotated refresh token was replayed, so this device session was revoked for security. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`
        : `A previously rotated refresh token was replayed, so this device session was revoked for security. Run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`,
  }),
  REFRESH_TOKEN_REUSE: Object.freeze({
    httpStatus: 401,
    grpcStatus: 'UNAUTHENTICATED',
    title: 'Session revoked for security (refresh token reuse detected)',
    buildFix: (portalUrl) =>
      portalUrl
        ? `A previously rotated refresh token was replayed, so this device session was revoked for security. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`
        : `A previously rotated refresh token was replayed, so this device session was revoked for security. Run "${BRAND_NAME}: Sign In & Connect" to re-enroll.`,
  }),
  COHORT_EXPIRED: Object.freeze({
    httpStatus: 403,
    grpcStatus: 'PERMISSION_DENIED',
    title: 'AI Grant cohort has expired',
    buildFix: (portalUrl) =>
      portalUrl
        ? `Your program or team AI Grant cohort has expired. Check grant renewal options at ${portalUrl}, or run "${BRAND_NAME}: Disconnect & Restore Original Config" to restore your personal config.`
        : `Your program or team AI Grant cohort has expired. Contact your program administrator for renewal or run "${BRAND_NAME}: Disconnect & Restore Original Config".`,
  }),
  USER_INACTIVE: Object.freeze({
    httpStatus: 403,
    grpcStatus: 'PERMISSION_DENIED',
    title: 'User account is inactive',
    buildFix: (portalUrl) =>
      portalUrl
        ? `Your user account is currently inactive or suspended. Check your account status at ${portalUrl} or contact your organization administrator.`
        : 'Your user account is currently inactive or suspended. Contact your organization administrator.',
  }),
  TEAM_INACTIVE: Object.freeze({
    httpStatus: 403,
    grpcStatus: 'PERMISSION_DENIED',
    title: 'Team or business unit is inactive',
    buildFix: (portalUrl) =>
      portalUrl
        ? `Your team or business unit is currently inactive. Check ${portalUrl} or contact your organization administrator.`
        : 'Your team or business unit is currently inactive. Contact your organization administrator.',
  }),
  LOCAL_AUTH_DISABLED: Object.freeze({
    httpStatus: 403,
    grpcStatus: 'PERMISSION_DENIED',
    title: 'Organization switched to corporate SSO',
    buildFix: (portalUrl) =>
      portalUrl
        ? `Your organization switched to corporate SSO. Visit ${portalUrl} and run "${BRAND_NAME}: Sign In & Connect" to sign in via SSO.`
        : `Your organization switched to corporate SSO. Run "${BRAND_NAME}: Sign In & Connect" to sign in via SSO.`,
  }),
  BROKER_DISABLED: Object.freeze({
    httpStatus: 403,
    grpcStatus: 'PERMISSION_DENIED',
    title: 'Token broker disabled by organization policy',
    buildFix: (portalUrl) =>
      portalUrl
        ? `The zero-key-exposure token broker is currently disabled by organization policy. Check ${portalUrl} or contact your administrator.`
        : 'The zero-key-exposure token broker is currently disabled by organization policy. Contact your administrator.',
  }),
  CLIENT_VERSION_UNSUPPORTED: Object.freeze({
    httpStatus: 426,
    grpcStatus: 'FAILED_PRECONDITION',
    upgradeRequired: true,
    title: 'Client upgrade required',
    buildFix: (portalUrl, minVersion) => {
      const verNote = minVersion ? ` (minimum supported version: v${minVersion})` : '';
      return portalUrl
        ? `Your ${BRAND_NAME} extension is below the minimum supported version${verNote}. Download the latest version from ${portalUrl}.`
        : `Your ${BRAND_NAME} extension is below the minimum supported version${verNote}. Please install the latest ${BRAND_NAME} update.`;
    },
  }),
  CLIENT_UPGRADE_REQUIRED: Object.freeze({
    httpStatus: 426,
    grpcStatus: 'FAILED_PRECONDITION',
    upgradeRequired: true,
    title: 'Client upgrade required',
    buildFix: (portalUrl, minVersion) => {
      const verNote = minVersion ? ` (minimum supported version: v${minVersion})` : '';
      return portalUrl
        ? `Your ${BRAND_NAME} extension is below the minimum supported version${verNote}. Download the latest version from ${portalUrl}.`
        : `Your ${BRAND_NAME} extension is below the minimum supported version${verNote}. Please install the latest ${BRAND_NAME} update.`;
    },
  }),
});

/**
 * Extracts normalized error code and server message from either flat broker JSON
 * (`{ code, error }`) or nested Google-style error JSON (`{ error: { message, details: [{ reason }] } }`).
 * @param {any} json
 * @param {string} bodyText
 * @param {number} statusCode
 * @returns {{ code: string, message: string }}
 */
function extractBrokerErrorCodeAndMessage(json, bodyText, statusCode) {
  let code = '';
  let message = '';
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    if (typeof json.code === 'string' && json.code.trim()) {
      code = json.code.trim().toUpperCase();
    } else if (typeof json.errorCode === 'string' && json.errorCode.trim()) {
      code = json.errorCode.trim().toUpperCase();
    }

    if (typeof json.error === 'string' && json.error.trim()) {
      message = json.error.trim();
    } else if (json.error && typeof json.error === 'object' && !Array.isArray(json.error)) {
      if (typeof json.error.message === 'string' && json.error.message.trim()) {
        message = json.error.message.trim();
      }
      if (!code && Array.isArray(json.error.details)) {
        for (const detail of json.error.details) {
          if (detail && typeof detail === 'object' && typeof detail.reason === 'string' && detail.reason.trim()) {
            code = detail.reason.trim().toUpperCase();
            break;
          }
        }
      }
    }

    if (!message && typeof json.message === 'string' && json.message.trim()) {
      message = json.message.trim();
    }
  }
  if (!message) {
    message = String(bodyText || '').trim().slice(0, 300) || `HTTP ${statusCode}`;
  }
  return { code, message };
}

/**
 * Resolves the user-facing AI Grant Portal URL for actionable auth error guidance.
 * Prefers explicit `portalUrl` / `controlPlaneUrl`, falling back to `brokerUrl` origin.
 * @param {string | null | undefined} explicitPortalUrl
 * @param {string | null | undefined} brokerUrl
 * @returns {string}
 */
function resolvePortalUrl(explicitPortalUrl, brokerUrl) {
  const explicit =
    typeof explicitPortalUrl === 'string' ? explicitPortalUrl.trim().replace(/\/+$/, '') : '';
  if (explicit) {
    return explicit;
  }
  if (typeof brokerUrl === 'string' && brokerUrl.trim()) {
    try {
      return new URL(brokerUrl.trim()).origin;
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Permanent broker authentication / authorization error mapped directly to HTTP 401/403
 * with plain-language remediation and portal URL (never masked as HTTP 502).
 */
class BrokerAuthError extends Error {
  /**
   * @param {{
   *   code: string,
   *   httpStatus: number,
   *   title: string,
   *   fix: string,
   *   portalUrl: string,
   *   brokerMessage?: string,
   *   retryAfterSec?: number
   * }} details
   */
  constructor(details) {
    const combinedMessage = `${details.title}. ${details.fix}`;
    super(combinedMessage);
    this.name = 'BrokerAuthError';
    this.code = details.code;
    this.httpStatus = details.httpStatus;
    this.grpcStatus =
      details.grpcStatus || (details.httpStatus === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED');
    this.permanent = true;
    this.title = details.title;
    this.fix = details.fix;
    this.portalUrl = details.portalUrl || '';
    this.brokerMessage = details.brokerMessage || '';
    this.upgradeRequired = Boolean(details.upgradeRequired);
    this.minClientVersion = details.minClientVersion || null;
    this.reEnrollRequired =
      details.reEnrollRequired !== undefined
        ? Boolean(details.reEnrollRequired)
        : !this.upgradeRequired;
    this.revokeReason =
      typeof details.revokeReason === 'string' && details.revokeReason.trim()
        ? details.revokeReason.trim()
        : null;
    this.maxDevicesPerUser =
      typeof details.maxDevicesPerUser === 'number' &&
      Number.isFinite(details.maxDevicesPerUser) &&
      details.maxDevicesPerUser > 0
        ? Math.floor(details.maxDevicesPerUser)
        : null;
    this.refreshTokenTtlDays =
      typeof details.refreshTokenTtlDays === 'number' &&
      Number.isFinite(details.refreshTokenTtlDays) &&
      details.refreshTokenTtlDays > 0
        ? Math.floor(details.refreshTokenTtlDays)
        : null;
    this.retryAfterSec =
      typeof details.retryAfterSec === 'number' && details.retryAfterSec > 0
        ? details.retryAfterSec
        : Math.ceil(DEFAULT_PERMANENT_ERROR_BACKOFF_MS / 1000);
  }
}

function compareSemverVersions(a, b) {
  const parse = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^[vV]/, '').split('+')[0];
    if (!cleaned) return null;
    const [core, pre = ''] = cleaned.split('-', 2);
    const parts = core.split('.');
    if (parts.length < 1 || parts.length > 3) return null;
    const nums = [0, 0, 0];
    for (let i = 0; i < parts.length; i += 1) {
      if (!/^\d+$/.test(parts[i])) return null;
      nums[i] = Number.parseInt(parts[i], 10);
    }
    return { nums, pre: pre ? pre.split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) {
    const na = String(a || '').trim().replace(/^[vV]/, '');
    const nb = String(b || '').trim().replace(/^[vV]/, '');
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  return pa.pre.join('.') < pb.pre.join('.') ? -1 : pa.pre.join('.') > pb.pre.join('.') ? 1 : 0;
}

function extractMinClientVersion(headers, json) {
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === MIN_CLIENT_VERSION_HEADER) {
        const raw = Array.isArray(v) ? v[0] : v;
        if (typeof raw === 'string' && raw.trim()) {
          return raw.trim();
        }
      }
    }
  }
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    for (const key of ['minClientVersion', 'minSupportedVersion', 'minimumVersion']) {
      if (typeof json[key] === 'string' && json[key].trim()) {
        return json[key].trim();
      }
    }
  }
  return null;
}

/**
 * Maps known permanent broker refresh error codes (`DEVICE_REVOKED`, `DEVICE_NOT_FOUND`,
 * `COHORT_EXPIRED`, `USER_INACTIVE`, `TEAM_INACTIVE`, `LOCAL_AUTH_DISABLED`,
 * `TOKEN_REUSE_DETECTED`, `BROKER_DISABLED`, `CLIENT_VERSION_UNSUPPORTED`,
 * `CLIENT_UPGRADE_REQUIRED`) into a structured `BrokerAuthError`, or returns `null`
 * for transient / unrecognized errors.
 *
 * @param {string} errorCode
 * @param {string} brokerMessage
 * @param {string} portalUrl
 * @param {number} [retryAfterSec=60]
 * @param {{ minClientVersion?: string | null, statusCode?: number }} [extra={}]
 * @returns {BrokerAuthError | null}
 */
function mapPermanentBrokerError(
  errorCode,
  brokerMessage,
  portalUrl,
  retryAfterSec = 60,
  extra = {},
) {
  let normalizedCode = typeof errorCode === 'string' ? errorCode.trim().toUpperCase() : '';
  if (!normalizedCode && extra && extra.statusCode === 426) {
    normalizedCode = 'CLIENT_VERSION_UNSUPPORTED';
  }
  if (
    !normalizedCode ||
    !Object.prototype.hasOwnProperty.call(PERMANENT_REFRESH_ERRORS, normalizedCode)
  ) {
    if (extra && extra.statusCode === 426) {
      const spec = PERMANENT_REFRESH_ERRORS.CLIENT_VERSION_UNSUPPORTED;
      const minVer = extra.minClientVersion || null;
      return new BrokerAuthError({
        code: normalizedCode || 'CLIENT_VERSION_UNSUPPORTED',
        httpStatus: 426,
        grpcStatus: 'FAILED_PRECONDITION',
        title: spec.title,
        fix: spec.buildFix(portalUrl || '', minVer),
        portalUrl: portalUrl || '',
        brokerMessage: brokerMessage || '',
        upgradeRequired: true,
        minClientVersion: minVer,
        reEnrollRequired: false,
        retryAfterSec,
      });
    }
    return null;
  }
  const spec = PERMANENT_REFRESH_ERRORS[normalizedCode];
  const minVer = (extra && extra.minClientVersion) || null;
  const fix = spec.buildFix(portalUrl || '', minVer);
  return new BrokerAuthError({
    code: normalizedCode,
    httpStatus: spec.httpStatus,
    grpcStatus: spec.grpcStatus,
    title: spec.title,
    fix,
    portalUrl: portalUrl || '',
    brokerMessage: brokerMessage || '',
    upgradeRequired: Boolean(spec.upgradeRequired),
    minClientVersion: minVer,
    reEnrollRequired: !spec.upgradeRequired,
    revokeReason: extra && extra.revokeReason ? extra.revokeReason : null,
    maxDevicesPerUser: extra && extra.maxDevicesPerUser ? extra.maxDevicesPerUser : null,
    refreshTokenTtlDays: extra && extra.refreshTokenTtlDays ? extra.refreshTokenTtlDays : null,
    retryAfterSec,
  });
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const STRIPPED_INBOUND_HEADERS = new Set([
  'host',
  'authorization',
  'api-key',
  'x-api-key',
  'x-goog-api-key',
  'x-litellm-api-key',
  'dpop',
  'x-agy-local-secret',
  'x-agy-health-nonce',
  'x-serverless-authorization',
  'cookie',
  'forwarded',
  'x-real-ip',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-goog-iap-jwt-assertion',
  'x-goog-authenticated-user-email',
  'x-goog-authenticated-user-id',
]);

const BROKER_DOMAIN_404_CODES = new Set([
  'DEVICE_NOT_FOUND',
  'USER_NOT_FOUND',
  'ENROLLMENT_NOT_FOUND',
  'TEAM_NOT_FOUND',
]);

/**
 * Validates that the HTTP Host header targets a loopback address (DNS-rebinding guard).
 * @param {string | undefined} hostHeader
 * @returns {{ host: string, port: number } | null}
 */
function parseLoopbackHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return null;

  let host = '';
  let rest = '';
  if (raw.startsWith('[::1]')) {
    host = '[::1]';
    rest = raw.slice(5);
  } else if (raw === '127.0.0.1' || raw.startsWith('127.0.0.1:')) {
    host = '127.0.0.1';
    rest = raw.slice('127.0.0.1'.length);
  } else if (raw === 'localhost' || raw.startsWith('localhost:')) {
    host = 'localhost';
    rest = raw.slice('localhost'.length);
  } else {
    return null;
  }

  if (!rest) {
    return { host, port: 80 };
  }
  if (!rest.startsWith(':')) {
    return null;
  }
  const port = Number.parseInt(rest.slice(1), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== rest.slice(1)) {
    return null;
  }
  return { host, port };
}

/**
 * Validates Origin header for loopback CSRF protection (checking exact host & port when supplied).
 * @param {string} originHeader
 * @param {number} reqPort
 * @param {string | null} [reqHost=null]
 * @returns {boolean}
 */
function isAllowedLoopbackOrigin(originHeader, reqPort, reqHost = null) {
  const raw = String(originHeader || '').trim();
  if (!raw || raw.toLowerCase() === 'null') return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const hostInfo = parseLoopbackHost(parsed.host);
  if (!hostInfo || hostInfo.port !== reqPort) return false;
  if (typeof reqHost === 'string' && reqHost.trim()) {
    return hostInfo.host === reqHost.trim().toLowerCase();
  }
  return true;
}

/**
 * Returns true if `nonce` matches `HEALTH_NONCE_RE` (16-128 URL-safe chars) and is not a
 * reserved derived-key surface label (matching Go `print_key.go:isValidHealthNonce`).
 * @param {string} nonce
 * @returns {boolean}
 */
function isValidHealthNonce(nonce) {
  if (typeof nonce !== 'string' || !HEALTH_NONCE_RE.test(nonce)) {
    return false;
  }
  return !HEALTH_NONCE_DENYLIST.has(nonce.toLowerCase());
}

/**
 * Computes the HMAC-SHA256 challenge-response proof for `GET /healthz` and `/_agy_connect/health`.
 * Rejects reserved derived-key surface labels without altering the HMAC-SHA256(localSecret, nonce)
 * wire formula shared with Go and `client/conformance/fixtures.json`.
 * @param {string} localSecret
 * @param {string} nonce
 * @returns {string}
 */
function computeHealthProof(localSecret, nonce) {
  const value = String(nonce ?? '');
  if (HEALTH_NONCE_DENYLIST.has(value.trim().toLowerCase())) {
    throw new Error(`Refusing to compute health proof for reserved surface label "${value}"`);
  }
  return crypto.createHmac('sha256', localSecret).update(value).digest('hex');
}

/**
 * Returns true if a raw URL path contains forbidden percent-encoded delimiters (`%2f`, `%5c`,
 * `%3f`, `%23`, `%00`) that could alter path segmentation, query, or fragment after decoding.
 * @param {string} rawPath
 * @returns {boolean}
 */
function hasForbiddenEncodedPath(rawPath) {
  return FORBIDDEN_ENCODED_PATH_RE.test(String(rawPath || ''));
}

/**
 * Detects path traversal segments (including up to 3 layers of percent-encoding).
 * @param {string} rawPath
 * @returns {boolean}
 */
function hasPathTraversal(rawPath) {
  let candidate = String(rawPath || '');
  for (let i = 0; i < 3; i += 1) {
    if (candidate.includes('\\') || candidate.includes('\0')) {
      return true;
    }
    const segments = candidate.split('/');
    for (const seg of segments) {
      if (seg === '..' || seg === '.') {
        return true;
      }
    }
    let decoded;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      return true;
    }
    if (decoded === candidate) break;
    candidate = decoded;
  }
  return false;
}

/**
 * Rewrites bare OTLP paths (`/v1/logs`, `/v1/traces`, `/v1/metrics`) to `/agy-otel/v1/*`
 * before upstream forwarding and DPoP `htu` signing.
 * @param {string} cleanPath
 * @returns {string}
 */
function rewriteUpstreamProxyPath(cleanPath) {
  const normalized = String(cleanPath || '').replace(/^\/+/, '');
  const lookupKey = normalized.replace(/\/+$/, '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BARE_OTLP_PATH_REWRITES, lookupKey)) {
    return BARE_OTLP_PATH_REWRITES[lookupKey];
  }
  return normalized;
}

/**
 * Ensures `/agy-otel/*` requests carry a recognized Antigravity User-Agent indicator
 * (`antigravity|agy|jetski|google-genai|gl-go`) so strict client enforcement never 403s
 * OTLP pushes.
 * @param {Record<string, string | string[]>} headers
 * @param {string} [clientVersion=DEFAULT_CLIENT_VERSION]
 */
function ensureOtlpUserAgent(headers, clientVersion = DEFAULT_CLIENT_VERSION) {
  let existingKey = null;
  let existingVal = '';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'user-agent') {
      existingKey = k;
      const raw = Array.isArray(v) ? v[0] : v;
      existingVal = typeof raw === 'string' ? raw.trim() : '';
      break;
    }
  }
  if (existingVal && ANTIGRAVITY_UA_INDICATOR_RE.test(existingVal)) {
    return headers;
  }
  const ver =
    typeof clientVersion === 'string' && clientVersion.trim()
      ? clientVersion.trim()
      : DEFAULT_CLIENT_VERSION;
  const suffix = `agy-connect-vscode/${ver} (antigravity-otlp)`;
  if (existingKey && existingKey !== 'User-Agent') {
    delete headers[existingKey];
  }
  headers['User-Agent'] = existingVal ? `${existingVal} ${suffix}` : suffix;
  return headers;
}

/**
 * Injects sanitized workspace attribution headers ONLY when the caller did not already provide them.
 * @param {Record<string, string | string[]>} upstreamHeaders
 * @param {Record<string, string> | null | undefined} attributionHeaders
 */
function applyAttributionHeaders(upstreamHeaders, attributionHeaders) {
  if (!attributionHeaders || typeof attributionHeaders !== 'object') {
    return upstreamHeaders;
  }

  const existingLower = new Set();
  for (const [k, v] of Object.entries(upstreamHeaders)) {
    const raw = Array.isArray(v) ? v[0] : v;
    if (typeof raw === 'string' && raw.trim()) {
      existingLower.add(k.toLowerCase());
    }
  }

  const providedByLower = new Map();
  for (const [k, v] of Object.entries(attributionHeaders)) {
    if (typeof v === 'string' && v.trim() && !HEADER_CONTROL_CHAR_RE.test(v)) {
      providedByLower.set(k.toLowerCase(), v.trim());
    }
  }

  for (const canonicalName of ATTRIBUTION_HEADER_NAMES) {
    const lk = canonicalName.toLowerCase();
    if (existingLower.has(lk)) {
      continue;
    }
    if (lk === 'x-agy-conversation-id' && existingLower.has('x-agy-session-id')) {
      continue;
    }
    const candidate = providedByLower.get(lk);
    if (candidate) {
      upstreamHeaders[canonicalName] = candidate;
      existingLower.add(lk);
    }
  }

  return upstreamHeaders;
}

/**
 * Enforces allowed Antigravity inference and OTLP telemetry path prefixes.
 * @param {string} cleanPath
 * @returns {boolean}
 */
function isAllowedProxyPath(cleanPath) {
  if (cleanPath === 'models' || cleanPath.startsWith('models/')) {
    return true;
  }
  for (const prefix of ['v1beta/', 'v1beta1/', 'v1/', 'agy-otel/', 'chat/']) {
    if (cleanPath.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when an authenticated local client request targets a model / Antigravity
 * RPC path (`/v1internal:*`, `/v1beta:*`, `/v1beta/*`, `/v1beta1/*`, `/v1/*`, `/models`,
 * `/models/*`, `/chat/*`), excluding `/healthz`, `/_agy_connect/*`, and OTLP telemetry
 * paths (`/agy-otel/*` and bare `/v1/logs`, `/v1/traces`, `/v1/metrics`).
 * @param {string} cleanPath
 * @returns {boolean}
 */
function isRoutedClientModelPath(cleanPath) {
  const normalized = String(cleanPath || '').replace(/^\/+/, '');
  if (!normalized) {
    return false;
  }
  if (isOtlpPath(normalized)) {
    return false;
  }
  if (normalized.startsWith('v1internal:') || normalized.startsWith('v1beta:')) {
    return true;
  }
  if (normalized === 'models' || normalized.startsWith('models/')) {
    return true;
  }
  for (const prefix of ['v1beta/', 'v1beta1/', 'v1/', 'chat/']) {
    if (normalized.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts sorted unique model IDs from either OpenAI (`{ data: [{ id }] }`)
 * or GenAI (`{ models: [{ name }] }`) model-list responses, stripping any leading
 * `models/` prefix for GenAI model resource names.
 * @param {any} json
 * @returns {string[]}
 */
function extractModelIdsFromResponse(json) {
  const seen = new Set();
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return [];
  }

  if (Array.isArray(json.data)) {
    for (const item of json.data) {
      if (!item || typeof item !== 'object') continue;
      const rawId = typeof item.id === 'string' ? item.id.trim() : '';
      if (rawId) {
        seen.add(rawId);
      }
    }
  }

  if (Array.isArray(json.models)) {
    for (const item of json.models) {
      if (!item || typeof item !== 'object') continue;
      let rawName = '';
      if (typeof item.name === 'string' && item.name.trim()) {
        rawName = item.name.trim().replace(/^models\//i, '');
      } else if (typeof item.modelId === 'string' && item.modelId.trim()) {
        rawName = item.modelId.trim();
      } else if (typeof item.id === 'string' && item.id.trim()) {
        rawName = item.id.trim();
      }
      if (rawName) {
        seen.add(rawName);
      }
    }
  }

  return Array.from(seen).sort();
}

/**
 * Extracts header names listed in `Connection:` hop-by-hop directives.
 * @param {http.IncomingHttpHeaders} headers
 * @returns {Set<string>}
 */
function parseConnectionTokens(headers) {
  const tokens = new Set();
  const raw = headers.connection;
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const val of values) {
    for (const part of String(val).split(',')) {
      const cleaned = part.trim().toLowerCase();
      if (cleaned) tokens.add(cleaned);
    }
  }
  return tokens;
}

/**
 * Copies inbound request headers while stripping hop-by-hop and sensitive auth headers
 * (including `X-AGY-Local-Secret` and any caller `Authorization` / `DPoP`).
 * @param {http.IncomingHttpHeaders} src
 * @returns {Record<string, string | string[]>}
 */
function sanitizeRequestHeaders(src, { stripAllXAgy = false } = {}) {
  const connTokens = parseConnectionTokens(src);
  const out = {};
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined) continue;
    const lk = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lk) ||
      connTokens.has(lk) ||
      STRIPPED_INBOUND_HEADERS.has(lk) ||
      lk.startsWith('x-forwarded-') ||
      lk.startsWith('x-goog-iap-') ||
      lk.startsWith('x-goog-authenticated-') ||
      (stripAllXAgy && lk.startsWith('x-agy-'))
    ) {
      continue;
    }
    out[key] = val;
  }
  return out;
}

/**
 * Copies upstream response headers while stripping hop-by-hop directives.
 * @param {http.IncomingHttpHeaders} src
 * @returns {Record<string, string | string[]>}
 */
function sanitizeResponseHeaders(src) {
  const connTokens = parseConnectionTokens(src);
  const out = {};
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined) continue;
    const lk = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk) || connTokens.has(lk)) {
      continue;
    }
    out[key] = val;
  }
  return out;
}

/**
 * Sends a small JSON HTTP(S) POST request using Node built-ins (zero external deps),
 * honoring `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` and custom corporate CA bundles.
 * @param {string} targetUrl
 * @param {object} payload
 * @param {Record<string, string>} extraHeaders
 * @param {number} [timeoutMs=30000]
 * @param {{ env?: Record<string, string | undefined>, caCertPath?: string | null, adminSettingsPaths?: string[] }} [netOpts={}]
 * @returns {Promise<{ statusCode: number, headers: Record<string, any>, bodyText: string, json: any }>}
 */
function postJsonBuiltin(
  targetUrl,
  payload,
  extraHeaders = {},
  timeoutMs = DEFAULT_BROKER_TIMEOUT_MS,
  netOpts = {},
) {
  return new Promise((resolve, reject) => {
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');

    const req = createOutboundRequest(
      targetUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': String(bodyBuf.length),
          ...extraHeaders,
        },
        timeout: timeoutMs,
        ...(netOpts && typeof netOpts === 'object' ? netOpts : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        const maxRespBytes = 1024 * 1024;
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
      req.destroy(new Error(`Broker request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end(bodyBuf);
  });
}

/**
 * Sends a small JSON HTTP(S) GET request using Node built-ins (zero external deps),
 * honoring `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` and custom corporate CA bundles.
 * @param {string} targetUrl
 * @param {Record<string, string>} [extraHeaders={}]
 * @param {number} [timeoutMs=30000]
 * @param {{ env?: Record<string, string | undefined>, caCertPath?: string | null, adminSettingsPaths?: string[] }} [netOpts={}]
 * @returns {Promise<{ statusCode: number, headers: Record<string, any>, bodyText: string, json: any }>}
 */
function getJsonBuiltin(
  targetUrl,
  extraHeaders = {},
  timeoutMs = DEFAULT_BROKER_TIMEOUT_MS,
  netOpts = {},
) {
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
      req.destroy(new Error(`Gateway request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Tells the Copilot CLI why a call was refused. It repeats 429 for almost a minute and shows its own
 * text for 401 and 403, but it shows ours for 400 and 402. Returns false (writing nothing) when a
 * refusal may pass, so the caller can forward the original status and body unchanged.
 */
const MAX_COPILOT_CLI_CWD_BYTES = 4096;
const MAX_COPILOT_CLI_CWD_B64_CHARS = 5468;
const BASE64URL_NO_PAD_RE = /^[A-Za-z0-9_-]+$/;
const COPILOT_CLI_BLOCKED_TEXT = 'A safety check stopped this answer. Try asking in a different way.';
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const MAX_COPILOT_CLI_SSE_BUFFER_CHARS = 512 * 1024;
const MAX_DOWNGRADE_NOTICE_CONVERSATIONS = 500;
const MAX_NON_STREAM_DOWNGRADE_BYTES = 16 * 1024 * 1024;

const CWD_STAT_CACHE_MAX_ENTRIES = 256;
const CWD_STAT_CACHE_TTL_MS = 30 * 1000;
const CWD_STAT_TIMEOUT_MS = 2000;
const cwdStatCache = new Map();

function isUncOrDevicePath(p) {
  if (typeof p !== 'string') return false;
  return p.startsWith('\\\\') || p.startsWith('//') || /^\\(?:\?|\.)\\/.test(p);
}

function decodeCopilotCliCwdRaw(encoded) {
  if (
    typeof encoded !== 'string' ||
    !encoded ||
    encoded.length > MAX_COPILOT_CLI_CWD_B64_CHARS ||
    !BASE64URL_NO_PAD_RE.test(encoded)
  ) {
    return null;
  }
  let buf;
  try {
    buf = Buffer.from(encoded, 'base64url');
  } catch {
    return null;
  }
  if (buf.length === 0 || buf.length > MAX_COPILOT_CLI_CWD_BYTES + 2 || buf.includes(0)) {
    return null;
  }
  // Strip any trailing CR/LF produced by POSIX `pwd | base64` before validating length and path.
  let end = buf.length;
  while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) {
    end -= 1;
  }
  if (end === 0 || end > MAX_COPILOT_CLI_CWD_BYTES) {
    return null;
  }
  let decoded;
  try {
    decoded = STRICT_UTF8_DECODER.decode(buf.subarray(0, end));
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded.includes('\0') ||
    HEADER_CONTROL_CHAR_RE.test(decoded) ||
    isUncOrDevicePath(decoded) ||
    !path.isAbsolute(decoded)
  ) {
    return null;
  }
  return decoded;
}

async function decodeCopilotCliCwd(encoded) {
  const decoded = decodeCopilotCliCwdRaw(encoded);
  if (!decoded) return null;

  const now = Date.now();
  const cached = cwdStatCache.get(decoded);
  if (cached && cached.expiresAt > now) {
    return cached.isDir ? decoded : null;
  }

  let isDir = false;
  let timer = null;
  try {
    const stat = await Promise.race([
      fs.promises.stat(decoded),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('cwd stat timeout')), CWD_STAT_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    isDir = Boolean(stat && stat.isDirectory());
  } catch {
    isDir = false;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (cwdStatCache.size >= CWD_STAT_CACHE_MAX_ENTRIES) {
    const oldestKey = cwdStatCache.keys().next().value;
    if (oldestKey !== undefined) cwdStatCache.delete(oldestKey);
  }
  cwdStatCache.set(decoded, { isDir, expiresAt: now + CWD_STAT_CACHE_TTL_MS });
  return isDir ? decoded : null;
}

function resolveCopilotCliCwdHeaders(cwd) {
  if (!cwd) return {};
  const headers = {};
  const { repoSlug, gitRoot } = findGitRepoSlugUpward(cwd);
  const { projectTag, teamId } = findProjectConfigUpward(cwd, { stopDir: gitRoot || cwd });
  if (repoSlug) headers['X-AGY-Repo'] = repoSlug;
  if (projectTag) headers['X-AGY-Project'] = projectTag;
  if (teamId) headers['X-AGY-Team-Id'] = teamId;
  return headers;
}

function isModelArmorBlockedSseEvent(rawEvent) {
  if (typeof rawEvent !== 'string' || !rawEvent.includes('MODEL_ARMOR_RESPONSE_BLOCKED')) {
    return false;
  }
  const dataText = rawEvent
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
    .trim();
  if (!dataText || dataText === '[DONE]') return false;
  try {
    const parsed = JSON.parse(dataText);
    if (!parsed || typeof parsed !== 'object') return false;
    const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
    const respErr =
      parsed.response &&
      typeof parsed.response === 'object' &&
      parsed.response.error &&
      typeof parsed.response.error === 'object'
        ? parsed.response.error
        : null;
    const errCode = String(
      (errObj && errObj.code) || (respErr && respErr.code) || parsed.code || '',
    ).toUpperCase();
    const errMsg = String(
      (errObj && errObj.message) ||
        (respErr && respErr.message) ||
        (typeof parsed.error === 'string' ? parsed.error : '') ||
        '',
    );
    return (
      errCode === 'MODEL_ARMOR_RESPONSE_BLOCKED' ||
      (Boolean(errObj || respErr) && errMsg.includes('MODEL_ARMOR_RESPONSE_BLOCKED'))
    );
  } catch {
    return false;
  }
}

function sendRefusalToCopilotCli(res, { statusCode, headers = {}, body }) {
  const reason = describeProblem({ statusCode, headers, body });
  if (!reason.isFinal) return false;
  const isBudget = String(headers['x-agy-block-category'] || '').toLowerCase() === 'budget';
  const type = isBudget ? 'budget_exceeded' : 'gateway_refused';
  writeJson(res, isBudget ? 402 : 400, { error: { message: reason.text, type } });
  return true;
}

function sendRefusalToClaudeCode(res, { statusCode, headers = {}, body }) {
  const reason = describeProblem({ statusCode, headers, body, toolLabel: 'Claude Code' });
  if (!reason.isFinal) return false;
  const isBudget = String(headers['x-agy-block-category'] || '').toLowerCase() === 'budget';
  const status = isBudget ? 402 : 400;
  const type = status === 402 ? 'rate_limit_error' : 'invalid_request_error';
  writeJson(res, status, { type: 'error', error: { type, message: reason.text } });
  return true;
}

function sendRefusalToCodex(res, { statusCode, headers = {}, body }) {
  const problem = describeProblem({ statusCode, headers, body, toolLabel: 'Codex' });
  if (!problem.isFinal) return false;
  const category = String(headers['x-agy-block-category'] || '').trim().toLowerCase();
  const isBudget = category === 'budget';
  const status = isBudget ? 402 : 400;
  const type = status === 402 ? 'rate_limit_error' : 'invalid_request_error';
  let parsed = null;
  try {
    const candidate = JSON.parse(String(body || ''));
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate;
    }
  } catch {
    parsed = null;
  }
  const detailObj =
    parsed && parsed.detail && typeof parsed.detail === 'object' && !Array.isArray(parsed.detail)
      ? parsed.detail
      : null;
  const detailErr =
    detailObj && detailObj.error && typeof detailObj.error === 'object' ? detailObj.error : null;
  const rawHeaderCode = Array.isArray(headers['x-agy-error-code'])
    ? headers['x-agy-error-code'][0]
    : headers['x-agy-error-code'];
  const codeCandidates = [
    rawHeaderCode,
    parsed && parsed.code,
    parsed && parsed.error && parsed.error.code,
    detailObj && detailObj.code,
    detailErr && detailErr.code,
  ];
  let errCode = String(
    codeCandidates.find((value) => typeof value === 'string' && value.trim()) || '',
  )
    .trim()
    .toUpperCase();
  if (!errCode) {
    const msg = readErrorMessage(parsed);
    const prefix = /^([A-Z][A-Z0-9_]{2,}):/.exec(msg);
    if (prefix) errCode = prefix[1];
  }
  if (!errCode) {
    errCode = status === 402 ? 'budget_exceeded' : category || 'policy';
  }
  writeJson(res, status, { error: { message: problem.text, type, code: errCode } });
  return true;
}

function sendRefusalToDerivedTool(surface, res, info) {
  if (surface === CLAUDE_CODE_SURFACE) {
    return sendRefusalToClaudeCode(res, info);
  }
  if (isCodexSurface(surface)) {
    return sendRefusalToCodex(res, info);
  }
  return sendRefusalToCopilotCli(res, info);
}

const WEBSOCKET_REJECT_BODY = Object.freeze({
  error: {
    message: 'WebSocket upgrades are not supported for this endpoint. Use HTTP POST instead.',
    type: 'invalid_request_error',
    code: 'websocket_not_supported',
  },
});

function isWebSocketUpgradeRequest(req) {
  const raw = req && req.headers ? req.headers.upgrade : '';
  const value = Array.isArray(raw) ? raw.join(',') : String(raw || '');
  return value.toLowerCase().includes('websocket');
}

function writeRawHttpJson(socket, statusCode, reasonPhrase, payload) {
  if (!socket || socket.destroyed || !socket.writable) return;
  const body = JSON.stringify(payload);
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  socket.end(
    `HTTP/1.1 ${statusCode} ${reasonPhrase}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${bodyBytes}\r\n` +
      'Cache-Control: no-store\r\n' +
      'Connection: close\r\n' +
      '\r\n' +
      body,
  );
}

/**
 * Hardened 127.0.0.1 loopback DPoP-signing proxy server.
 *
 * - Strictly binds to `127.0.0.1`
 * - Exposes secret-free `GET /healthz` (and `GET /_agy_connect/health`)
 * - Enforces constant-time `X-AGY-Local-Secret` on all other routes (403 otherwise)
 * - Keeps short-lived `agy_bt_<jwt>` access tokens strictly in RAM
 * - Performs single-flight DPoP-authenticated token refreshes with refresh-token rotation
 * - Streams LLM inference (including SSE) and `/agy-otel/*` OTLP telemetry unbuffered
 */
class LoopbackProxy {
  /**
   * @param {{
   *   port?: number,
   *   localSecret: string,
   *   deviceId: string,
   *   privateJwk: object,
   *   publicJwk: object,
   *   brokerUrl: string,
   *   gatewayUrl: string,
   *   portalUrl?: string | null,
   *   controlPlaneUrl?: string | null,
   *   refreshToken: string,
   *   accessToken?: string | null,
   *   accessTokenExpiresAt?: number | string | null,
   *   userEmail?: string,
   *   teamName?: string,
   *   cohortExpiresAt?: string | null,
   *   secretStore?: { saveCredentials?: (creds: object) => Promise<void> | void, save?: (creds: object) => Promise<void> | void } | ((creds: object) => Promise<void> | void),
   *   onAuthFailure?: (err: BrokerAuthError) => void,
   *   onAuthRecovered?: () => void,
   *   onAllowedModels?: (allowedModels: Array<object>) => Promise<void> | void,
   *   usageTracker?: ReturnType<typeof createUsageTracker>,
   *   usageTrackerOptions?: object,
   *   refreshLeadMs?: number,
   *   permanentErrorBackoffMs?: number,
   *   maxBodyBytes?: number,
   *   brokerTimeoutMs?: number,
   *   nowFn?: () => number,
   *   logger?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void, error?: (...args: any[]) => void }
   * }} options
   */
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new Error('LoopbackProxy options object is required');
    }
    if (typeof options.localSecret !== 'string' || !options.localSecret.trim()) {
      throw new Error('LoopbackProxy requires a non-empty localSecret');
    }
    if (!options.privateJwk || !options.publicJwk) {
      throw new Error('LoopbackProxy requires privateJwk and publicJwk');
    }
    if (!options.brokerUrl || !options.gatewayUrl) {
      throw new Error('LoopbackProxy requires brokerUrl and gatewayUrl');
    }

    this._configuredPort = options.port !== undefined ? options.port : DEFAULT_PORT;
    this._boundPort = null;
    this._localSecret = options.localSecret.trim();
    this._copilotCliKey = deriveCopilotCliKey(this._localSecret);
    this._claudeCodeKey = deriveClaudeCodeKey(this._localSecret);
    this._codexKey = deriveCodexKey(this._localSecret);
    this._otlpKey = deriveOtlpKey(this._localSecret);
    this._deviceId = String(options.deviceId || '');
    this._privateJwk = options.privateJwk;
    this._publicJwk = options.publicJwk;
    this._brokerUrl = String(options.brokerUrl).trim().replace(/\/+$/, '');
    this._gatewayUrl = String(options.gatewayUrl).trim().replace(/\/+$/, '');
    this._trustedBrokerHosts = normalizeTrustedBrokerHosts(options.trustedBrokerHosts);
    this._requirePinnedHost = Boolean(options.requirePinnedHost);
    this._allowInsecureLocalhost =
      options.allowInsecureLocalhost !== undefined
        ? Boolean(options.allowInsecureLocalhost)
        : /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(this._brokerUrl);
    validateTrustedExternalUrl(this._brokerUrl, 'brokerUrl', {
      trustedBrokerHosts: this._trustedBrokerHosts,
      requirePinnedHost: this._requirePinnedHost,
      allowInsecureLocalhost: this._allowInsecureLocalhost,
    });
    validateTrustedExternalUrl(this._gatewayUrl, 'gatewayUrl', {
      trustedBrokerHosts: this._trustedBrokerHosts,
      requirePinnedHost: this._requirePinnedHost,
      allowInsecureLocalhost: this._allowInsecureLocalhost,
    });
    const rawExplicitPortal = options.portalUrl || options.controlPlaneUrl;
    let validatedExplicitPortal = null;
    if (typeof rawExplicitPortal === 'string' && rawExplicitPortal.trim()) {
      try {
        validatedExplicitPortal = validateTrustedExternalUrl(
          rawExplicitPortal.trim(),
          'portalUrl',
          {
            trustedBrokerHosts: this._trustedBrokerHosts,
            requirePinnedHost: this._requirePinnedHost,
            allowInsecureLocalhost: this._allowInsecureLocalhost,
          },
        ).url;
      } catch {
        validatedExplicitPortal = null;
      }
    }
    this._portalUrl = resolvePortalUrl(validatedExplicitPortal, this._brokerUrl);
    this._refreshToken = String(options.refreshToken || '');
    this._userEmail = String(options.userEmail || '');
    this._teamName = String(options.teamName || '');
    this._cohortExpiresAt = options.cohortExpiresAt || null;
    this._clientVersion =
      typeof options.clientVersion === 'string' && options.clientVersion.trim()
        ? options.clientVersion.trim()
        : DEFAULT_CLIENT_VERSION;
    this._secretStore = options.secretStore || null;
    this._onAuthFailure = typeof options.onAuthFailure === 'function' ? options.onAuthFailure : null;
    this._onRefreshFailure =
      typeof options.onRefreshFailure === 'function' ? options.onRefreshFailure : null;
    this._onAuthRecovered =
      typeof options.onAuthRecovered === 'function' ? options.onAuthRecovered : null;
    this._onAllowedModels =
      typeof options.onAllowedModels === 'function' ? options.onAllowedModels : null;
    this._onCopilotSettings =
      typeof options.onCopilotSettings === 'function' ? options.onCopilotSettings : null;
    this._onClaudeCodeSettings =
      typeof options.onClaudeCodeSettings === 'function' ? options.onClaudeCodeSettings : null;
    this._onCodexSettings =
      typeof options.onCodexSettings === 'function' ? options.onCodexSettings : null;
    this._onUpgradeRequired =
      typeof options.onUpgradeRequired === 'function' ? options.onUpgradeRequired : null;
    this._onUpstreamAlert =
      typeof options.onUpstreamAlert === 'function' ? options.onUpstreamAlert : null;
    this._attributionProvider = options.attributionProvider || null;
    this._shouldSendWorkspaceAttribution =
      typeof options.shouldSendWorkspaceAttribution === 'function'
        ? options.shouldSendWorkspaceAttribution
        : () => options.sendWorkspaceAttribution !== false;
    this._homeDir =
      typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
    this._refreshLockPath =
      typeof options.refreshLockPath === 'string' && options.refreshLockPath.trim()
        ? options.refreshLockPath.trim()
        : this._homeDir
          ? getRefreshLockPath(this._homeDir)
          : null;
    this._caCertPath = options.caCertPath || null;
    this._adminSettingsPaths = Array.isArray(options.adminSettingsPaths)
      ? options.adminSettingsPaths
      : undefined;
    this._refreshLeadMs =
      options.refreshLeadMs !== undefined ? options.refreshLeadMs : DEFAULT_REFRESH_LEAD_MS;
    this._expirySafetyMarginMs =
      typeof options.expirySafetyMarginMs === 'number' &&
      Number.isFinite(options.expirySafetyMarginMs) &&
      options.expirySafetyMarginMs >= 0
        ? options.expirySafetyMarginMs
        : DEFAULT_EXPIRY_SAFETY_MARGIN_MS;
    this._permanentErrorBackoffMs =
      typeof options.permanentErrorBackoffMs === 'number' &&
      Number.isFinite(options.permanentErrorBackoffMs) &&
      options.permanentErrorBackoffMs > 0
        ? options.permanentErrorBackoffMs
        : DEFAULT_PERMANENT_ERROR_BACKOFF_MS;
    this._maxBodyBytes = options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES;
    this._maxConnections =
      typeof options.maxConnections === 'number' &&
      Number.isInteger(options.maxConnections) &&
      options.maxConnections > 0
        ? options.maxConnections
        : DEFAULT_MAX_CONNECTIONS;
    this._bodyIdleTimeoutMs =
      typeof options.bodyIdleTimeoutMs === 'number' &&
      Number.isFinite(options.bodyIdleTimeoutMs) &&
      options.bodyIdleTimeoutMs > 0
        ? options.bodyIdleTimeoutMs
        : DEFAULT_BODY_IDLE_TIMEOUT_MS;
    this._streamIdleTimeoutMs =
      typeof options.streamIdleTimeoutMs === 'number' &&
      Number.isFinite(options.streamIdleTimeoutMs) &&
      options.streamIdleTimeoutMs > 0
        ? options.streamIdleTimeoutMs
        : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this._brokerTimeoutMs = options.brokerTimeoutMs || DEFAULT_BROKER_TIMEOUT_MS;
    this._nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this._logger = options.logger || null;

    // Strictly RAM-only access token state (never written to disk or SecretStorage)
    this._accessToken =
      typeof options.accessToken === 'string' && options.accessToken.startsWith(BROKER_TOKEN_PREFIX)
        ? options.accessToken
        : null;
    this._tokenExpiresAtMs = this._resolveInitialExpiry(
      this._accessToken,
      options.accessTokenExpiresAt,
    );
    this._permanentError = null;
    this._permanentErrorExpiresAtMs = 0;
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._clockSkewSec = null;
    this._lastRefreshError = null;
    this._minClientVersion = null;
    this._upgradeRequired = false;
    this._upgradeHint = null;
    this._lastNotifiedMinVersion = null;
    this._routedClientRequests = 0;
    this._lastClientRequestAt = null;
    this._lastClientPath = null;
    this._lastClientUserAgent = null;
    this._lastVerifiedRoute = null;
    this._refreshInFlight = null;
    this._refreshBackgroundHandled = false;
    /** @type {Set<string>} */
    this._downgradeNotifiedConversations = new Set();
    this._stopped = false;
    this._server = null;

    if (options.usageTracker && typeof options.usageTracker === 'object') {
      this._usageTracker = options.usageTracker;
      this._ownsUsageTracker = false;
    } else {
      this._usageTracker = createUsageTracker({
        getAccessToken: () => this.getValidAccessToken(),
        getAuthContext: () => ({
          brokerUrl: this._brokerUrl,
          privateJwk: this._privateJwk,
          publicJwk: this._publicJwk,
        }),
        onUnauthorizedAccessToken: (failedTok) => this.invalidateAccessToken(failedTok),
        onResponseHeaders: (hdrs) => this._recordServerDate(hdrs),
        getDpopNowSec: () => this._dpopNowSec(),
        nowFn: this._nowFn,
        logger: this._logger,
        ...(options.usageTrackerOptions && typeof options.usageTrackerOptions === 'object'
          ? options.usageTrackerOptions
          : {}),
      });
      this._ownsUsageTracker = true;
    }
  }

  _resolveInitialExpiry(accessToken, explicitExpiry) {
    if (!accessToken) return 0;
    let expMs = 0;
    if (typeof explicitExpiry === 'number' && Number.isFinite(explicitExpiry) && explicitExpiry > 0) {
      expMs = explicitExpiry > 1e12 ? explicitExpiry : explicitExpiry * 1000;
    } else if (typeof explicitExpiry === 'string' && explicitExpiry.trim()) {
      const parsed = Date.parse(explicitExpiry);
      if (Number.isFinite(parsed) && parsed > 0) {
        expMs = parsed;
      }
    }
    const jwtExpMs = parseBrokerTokenExpiryMs(accessToken);
    if (jwtExpMs && (!expMs || jwtExpMs < expMs)) {
      expMs = jwtExpMs;
    }
    return expMs;
  }

  get port() {
    return this._boundPort;
  }

  get isRunning() {
    return Boolean(this._server && this._server.listening);
  }

  get usageTracker() {
    return this._usageTracker;
  }

  getUsageSnapshot() {
    return this._usageTracker ? this._usageTracker.getSnapshot() : null;
  }

  /**
   * Returns strictly non-secret health metadata for `/healthz` and status UI.
   */
  getHealthSnapshot() {
    const nowMs = this._nowFn();
    const hasToken = Boolean(this._accessToken && this._tokenExpiresAtMs > 0);
    const hasValidToken = Boolean(hasToken && this._tokenExpiresAtMs > nowMs);
    const remainingSec = hasValidToken ? Math.floor((this._tokenExpiresAtMs - nowMs) / 1000) : 0;
    return {
      ok: true,
      mode: 'vscode_extension_dpop',
      deviceId: this._deviceId,
      userEmail: this._userEmail,
      teamName: this._teamName,
      port: this._boundPort || this._configuredPort,
      hasValidToken,
      clockSkewSec: this._clockSkewSec,
      tokenExpiresAt: hasToken ? new Date(this._tokenExpiresAtMs).toISOString() : null,
      tokenExpiresInSec: remainingSec,
      lastErrorCode: this._lastErrorCode,
      lastErrorMessage: this._lastErrorMessage,
      lastErrorRevokeReason: this._permanentError ? this._permanentError.revokeReason : null,
      lastErrorMaxDevices: this._permanentError ? this._permanentError.maxDevicesPerUser : null,
      lastErrorRefreshTtlDays: this._permanentError ? this._permanentError.refreshTokenTtlDays : null,
      lastRefreshError: this._lastRefreshError ? { ...this._lastRefreshError } : null,
      minClientVersion: this._minClientVersion,
      upgradeRequired: this._upgradeRequired,
      upgradeHint: this._upgradeHint,
      routedClientRequests: this._routedClientRequests,
      lastClientRequestAt: this._lastClientRequestAt,
      lastClientPath: this._lastClientPath,
      lastClientUserAgent: this._lastClientUserAgent,
      lastVerifiedRoute: this._lastVerifiedRoute
        ? {
            ...this._lastVerifiedRoute,
            ...(Array.isArray(this._lastVerifiedRoute.modelIds)
              ? { modelIds: [...this._lastVerifiedRoute.modelIds] }
              : {}),
          }
        : null,
    };
  }

  /**
   * Records live client-routing telemetry for authenticated model/RPC traffic.
   * @param {string} decodedPath
   * @param {http.IncomingHttpHeaders} headers
   */
  _recordServerDate(headers) {
    if (!headers || typeof headers !== 'object') return;
    let rawDate = null;
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'date') {
        rawDate = Array.isArray(v) ? v[0] : v;
        break;
      }
    }
    if (typeof rawDate !== 'string' || !rawDate.trim()) return;
    const serverDateMs = Date.parse(rawDate.trim());
    if (!Number.isFinite(serverDateMs)) return;
    this._clockSkewSec = Math.round((this._nowFn() - serverDateMs) / 1000);
  }

  /**
   * Returns current Unix epoch seconds adjusted by bounded `_clockSkewSec` (`±1h`) for DPoP `iat`.
   */
  _dpopNowSec() {
    const rawSec = Math.floor(this._nowFn() / 1000);
    if (typeof this._clockSkewSec !== 'number' || !Number.isFinite(this._clockSkewSec)) {
      return rawSec;
    }
    const boundedSkew = Math.max(
      -MAX_CLOCK_SKEW_ADJUST_SEC,
      Math.min(MAX_CLOCK_SKEW_ADJUST_SEC, Math.trunc(this._clockSkewSec)),
    );
    return rawSec - boundedSkew;
  }

  _recordRefreshFailure({ message, statusCode = 0 }) {
    const nowMs = this._nowFn();
    const hasValidToken = Boolean(this._accessToken && this._tokenExpiresAtMs > nowMs);
    this._lastRefreshError = {
      message: String(message || 'Broker token refresh failed').slice(0, 300),
      statusCode: Number(statusCode) || 0,
      clockSkewSec: this._clockSkewSec,
      hasValidToken,
      at: new Date(nowMs).toISOString(),
    };
    if (this._onRefreshFailure) {
      try {
        this._onRefreshFailure({ ...this._lastRefreshError });
      } catch (cbErr) {
        if (this._logger && typeof this._logger.warn === 'function') {
          this._logger.warn(
            `onRefreshFailure callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
          );
        }
      }
    }
  }

  _recordClientRequest(decodedPath, headers) {
    this._routedClientRequests += 1;
    this._lastClientRequestAt = new Date(this._nowFn()).toISOString();
    this._lastClientPath = String(decodedPath || '');
    const rawUa = headers && headers['user-agent'];
    const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
    this._lastClientUserAgent =
      typeof ua === 'string' && ua.trim() ? ua.trim().slice(0, 200) : null;
  }

  /**
   * Internal implementation for `verifyGatewayRoute()` returning both the public verification
   * payload and HTTP response status metadata for `/_agy_connect/verify-route`.
   */
  async _runVerifyGatewayRoute() {
    const startedAtMs = this._nowFn();
    const endpoint = `${this._gatewayUrl}/v1/models`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let accessToken;
      try {
        accessToken = await this.getValidAccessToken();
      } catch (err) {
        const endedAtMs = this._nowFn();
        const latencyMs = Math.max(0, endedAtMs - startedAtMs);
        const verifiedAt = new Date(endedAtMs).toISOString();
        if (err instanceof BrokerAuthError) {
          const retryAfterSec =
            typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0
              ? err.retryAfterSec
              : Math.ceil(this._permanentErrorBackoffMs / 1000);
          const failure = {
            ok: false,
            verifiedAt,
            latencyMs,
            error: err.message,
            code: err.code,
            status: err.grpcStatus,
            fix: err.fix,
            portalUrl: err.portalUrl,
            upgradeRequired: err.upgradeRequired,
            minClientVersion: err.minClientVersion,
            reEnrollRequired: err.reEnrollRequired,
            retryAfterSec,
            httpStatus: err.httpStatus,
            gatewayUrl: this._gatewayUrl,
          };
          this._lastVerifiedRoute = {
            ok: false,
            verifiedAt,
            latencyMs,
            error: err.message,
            code: err.code,
            httpStatus: err.httpStatus,
            gatewayUrl: this._gatewayUrl,
          };
          return {
            result: failure,
            responseStatus: err.httpStatus || 401,
            retryAfterSec,
          };
        }
        const message = `Unable to obtain broker access token: ${err instanceof Error ? err.message : String(err)}`;
        const failure = {
          ok: false,
          verifiedAt,
          latencyMs,
          error: message,
          httpStatus: 502,
          gatewayUrl: this._gatewayUrl,
        };
        this._lastVerifiedRoute = { ...failure };
        return { result: failure, responseStatus: 502, retryAfterSec: null };
      }

      const dpopProof = createDpopProof({
        privateJwk: this._privateJwk,
        publicJwk: this._publicJwk,
        method: 'GET',
        url: endpoint,
        accessToken,
        nowSec: this._dpopNowSec(),
      });

      let resp;
      try {
        resp = await getJsonBuiltin(
          endpoint,
          {
            Authorization: `Bearer ${accessToken}`,
            DPoP: dpopProof,
            'User-Agent': `agy-connect-vscode/${this._clientVersion}`,
            ...(this._clientVersion ? { 'X-AGY-Client-Version': this._clientVersion } : {}),
          },
          this._brokerTimeoutMs,
          {
            caCertPath: this._caCertPath,
            adminSettingsPaths: this._adminSettingsPaths,
          },
        );
      } catch (err) {
        const endedAtMs = this._nowFn();
        const latencyMs = Math.max(0, endedAtMs - startedAtMs);
        const verifiedAt = new Date(endedAtMs).toISOString();
        const failure = {
          ok: false,
          verifiedAt,
          latencyMs,
          error: `Gateway route verification failed: ${err instanceof Error ? err.message : String(err)}`,
          httpStatus: null,
          gatewayUrl: this._gatewayUrl,
        };
        this._lastVerifiedRoute = { ...failure };
        return { result: failure, responseStatus: 502, retryAfterSec: null };
      }

      const minVer = extractMinClientVersion(resp.headers, resp.json);
      if (minVer || resp.statusCode === 426) {
        this._recordMinClientVersion(minVer, resp.statusCode === 426);
      }

      if (resp.statusCode === 401 && attempt === 0) {
        this.invalidateAccessToken(accessToken);
        continue;
      }

      const endedAtMs = this._nowFn();
      const latencyMs = Math.max(0, endedAtMs - startedAtMs);
      const verifiedAt = new Date(endedAtMs).toISOString();

      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        const extracted = extractBrokerErrorCodeAndMessage(
          resp.json,
          resp.bodyText,
          resp.statusCode,
        );
        const failure = {
          ok: false,
          verifiedAt,
          latencyMs,
          error: extracted.message || `Gateway returned HTTP ${resp.statusCode}`,
          ...(extracted.code ? { code: extracted.code } : {}),
          httpStatus: resp.statusCode,
          gatewayUrl: this._gatewayUrl,
        };
        this._lastVerifiedRoute = { ...failure };
        return { result: failure, responseStatus: 502, retryAfterSec: null };
      }

      if (!resp.json || typeof resp.json !== 'object' || Array.isArray(resp.json)) {
        const failure = {
          ok: false,
          verifiedAt,
          latencyMs,
          error: 'Gateway returned non-JSON response from /v1/models',
          httpStatus: resp.statusCode,
          gatewayUrl: this._gatewayUrl,
        };
        this._lastVerifiedRoute = { ...failure };
        return { result: failure, responseStatus: 502, retryAfterSec: null };
      }

      const modelIds = extractModelIdsFromResponse(resp.json);
      if (
        Array.isArray(resp.json.data) &&
        this._usageTracker &&
        typeof this._usageTracker.setModelPricing === 'function'
      ) {
        this._usageTracker.setModelPricing(resp.json.data, { source: 'catalog' });
      }
      const success = {
        ok: true,
        verifiedAt,
        latencyMs,
        modelCount: modelIds.length,
        modelIds,
        gatewayUrl: this._gatewayUrl,
      };
      this._lastVerifiedRoute = {
        ...success,
        modelIds: [...modelIds],
      };
      return { result: success, responseStatus: 200, retryAfterSec: null };
    }

    const endedAtMs = this._nowFn();
    const failure = {
      ok: false,
      verifiedAt: new Date(endedAtMs).toISOString(),
      latencyMs: Math.max(0, endedAtMs - startedAtMs),
      error: 'Gateway route verification failed after retry',
      httpStatus: 401,
      gatewayUrl: this._gatewayUrl,
    };
    this._lastVerifiedRoute = { ...failure };
    return { result: failure, responseStatus: 502, retryAfterSec: null };
  }

  /**
   * Performs an end-to-end authenticated `GET <gatewayUrl>/v1/models` check using a fresh
   * RAM broker access token and ES256 DPoP proof (`ath`). Updates `this._lastVerifiedRoute`
   * and returns the structured verification snapshot without spending inference tokens.
   */
  async verifyGatewayRoute() {
    const { result } = await this._runVerifyGatewayRoute();
    return result;
  }

  _recordMinClientVersion(minVersion, statusUpgradeRequired = false) {
    const cleaned = typeof minVersion === 'string' ? minVersion.trim() : '';
    if (!cleaned && !statusUpgradeRequired) return;
    if (cleaned) {
      this._minClientVersion = cleaned;
    }
    const needsUpgrade = Boolean(
      statusUpgradeRequired ||
        (cleaned && compareSemverVersions(this._clientVersion, cleaned) < 0),
    );
    if (needsUpgrade) {
      this._upgradeRequired = true;
      this._upgradeHint = cleaned
        ? `${BRAND_NAME} v${this._clientVersion} is below minimum supported version v${cleaned}. Please install the latest update.`
        : `${BRAND_NAME} v${this._clientVersion} requires an upgrade (HTTP 426 Upgrade Required).`;
      const notifyKey = cleaned || '426';
      if (this._onUpgradeRequired && this._lastNotifiedMinVersion !== notifyKey) {
        this._lastNotifiedMinVersion = notifyKey;
        try {
          this._onUpgradeRequired({
            currentVersion: this._clientVersion,
            minClientVersion: cleaned || null,
            upgradeHint: this._upgradeHint,
            portalUrl: this._portalUrl,
            hardBlock: Boolean(statusUpgradeRequired),
          });
        } catch (cbErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `onUpgradeRequired callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
            );
          }
        }
      }
    } else if (cleaned) {
      this._upgradeRequired = false;
      this._upgradeHint = null;
    }
  }

  /**
   * Immediately clears the RAM access token if it matches `failedToken` (e.g. after upstream 401).
   * @param {string} failedToken
   */
  invalidateAccessToken(failedToken) {
    if (!failedToken || this._accessToken === failedToken) {
      this._accessToken = null;
      this._tokenExpiresAtMs = 0;
    }
  }

  /**
   * Returns a valid in-RAM `agy_bt_<jwt>` access token, using a single-flight lock to refresh
   * against the token broker before expiry without ever racing refresh-token rotation.
   * While the current token is still valid (outside the expiry safety margin), returns it
   * immediately and triggers a deduplicated background renewal so callers never block or fail
   * on transient broker errors.
   * @returns {Promise<string>}
   */
  async getValidAccessToken() {
    const nowMs = this._nowFn();
    if (
      this._accessToken &&
      this._tokenExpiresAtMs > 0 &&
      nowMs + this._refreshLeadMs < this._tokenExpiresAtMs
    ) {
      return this._accessToken;
    }

    if (this._permanentError && nowMs < this._permanentErrorExpiresAtMs) {
      const remainingSec = Math.max(
        1,
        Math.ceil((this._permanentErrorExpiresAtMs - nowMs) / 1000),
      );
      this._permanentError.retryAfterSec = remainingSec;
      throw this._permanentError;
    }

    const safetyMarginMs = Math.min(this._expirySafetyMarginMs, this._refreshLeadMs);
    const currentToken = this._accessToken;
    const tokenStillValid = Boolean(
      currentToken &&
        this._tokenExpiresAtMs > 0 &&
        nowMs + safetyMarginMs < this._tokenExpiresAtMs,
    );

    if (!this._refreshInFlight) {
      this._refreshBackgroundHandled = false;
      const refreshPromise = this._executeTokenRefresh().finally(() => {
        if (this._refreshInFlight === refreshPromise) {
          this._refreshInFlight = null;
          this._refreshBackgroundHandled = false;
        }
      });
      this._refreshInFlight = refreshPromise;
    }

    if (tokenStillValid) {
      if (!this._refreshBackgroundHandled) {
        this._refreshBackgroundHandled = true;
        this._refreshInFlight.catch((err) => {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `Background broker token refresh failed while current token is still valid: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        });
      }
      return currentToken;
    }

    return this._refreshInFlight;
  }

  async _persistRotatedCredentials() {
    if (!this._secretStore) return;
    // Strictly persist ONLY durable device credentials — NEVER accessToken!
    const snapshot = {
      deviceId: this._deviceId,
      privateJwk: this._privateJwk,
      publicJwk: this._publicJwk,
      refreshToken: this._refreshToken,
      brokerUrl: this._brokerUrl,
      gatewayUrl: this._gatewayUrl,
      userEmail: this._userEmail,
      teamName: this._teamName,
      cohortExpiresAt: this._cohortExpiresAt,
    };
    if (typeof this._secretStore === 'function') {
      await this._secretStore(snapshot);
    } else if (typeof this._secretStore.saveCredentials === 'function') {
      await this._secretStore.saveCredentials(snapshot);
    } else if (typeof this._secretStore.save === 'function') {
      await this._secretStore.save(snapshot);
    }
  }

  async _executeTokenRefresh() {
    const run = async () => this._executeTokenRefreshUnlocked();
    if (this._refreshLockPath) {
      return withRefreshFileLock(this._refreshLockPath, run, {
        timeoutMs: Math.max(5000, this._brokerTimeoutMs),
      });
    }
    return run();
  }

  async _executeTokenRefreshUnlocked() {
    if (this._secretStore && typeof this._secretStore.loadLatest === 'function') {
      const saved = await Promise.resolve(this._secretStore.loadLatest()).catch(() => null);
      if (saved && saved.deviceId === this._deviceId && saved.refreshToken) {
        this._refreshToken = saved.refreshToken;
      }
    }
    if (!this._deviceId || !this._refreshToken) {
      throw new Error('Cannot refresh broker token: missing deviceId or refreshToken');
    }

    // Prefer wire-contract POST <brokerUrl>/token (Control Plane & Gateway Relay), with
    // clean HTTP 404 route fallback to POST <brokerUrl>/token/refresh.
    const candidatePaths = ['/token', '/token/refresh'];
    let lastError = null;
    let lastStatusCode = 0;

    for (let i = 0; i < candidatePaths.length; i += 1) {
      const endpoint = `${this._brokerUrl}${candidatePaths[i]}`;
      // Per RFC 9449 & Control Plane wire contract: `ath` MUST be omitted on token refresh.
      const dpopProof = createDpopProof({
        privateJwk: this._privateJwk,
        publicJwk: this._publicJwk,
        method: 'POST',
        url: endpoint,
        nowSec: this._dpopNowSec(),
      });

      let resp;
      try {
        resp = await postJsonBuiltin(
          endpoint,
          {
            deviceId: this._deviceId,
            refreshToken: this._refreshToken,
          },
          {
            DPoP: dpopProof,
            ...(this._clientVersion ? { 'X-AGY-Client-Version': this._clientVersion } : {}),
          },
          this._brokerTimeoutMs,
          {
            caCertPath: this._caCertPath,
            adminSettingsPaths: this._adminSettingsPaths,
          },
        );
      } catch (netErr) {
        lastError = netErr instanceof Error ? netErr : new Error(String(netErr));
        lastStatusCode = 0;
        break;
      }

      this._recordServerDate(resp.headers);
      lastStatusCode = resp.statusCode || 0;

      const minClientVer = extractMinClientVersion(resp.headers, resp.json);
      if (minClientVer || resp.statusCode === 426) {
        this._recordMinClientVersion(minClientVer, resp.statusCode === 426);
      }

      if (resp.statusCode === 404 && i < candidatePaths.length - 1) {
        const domainCode =
          resp.json && typeof resp.json.code === 'string' ? resp.json.code : '';
        if (!BROKER_DOMAIN_404_CODES.has(domainCode)) {
          continue;
        }
      }

      if (resp.statusCode !== 200 || !resp.json || typeof resp.json !== 'object') {
        const extracted = extractBrokerErrorCodeAndMessage(
          resp.json,
          resp.bodyText,
          resp.statusCode,
        );
        let respPortalUrl = this._portalUrl;
        if (resp.json && typeof resp.json.portalUrl === 'string' && resp.json.portalUrl.trim()) {
          const candidatePortal = resp.json.portalUrl.trim().replace(/\/+$/, '');
          try {
            respPortalUrl = validateTrustedExternalUrl(candidatePortal, 'portalUrl', {
              trustedBrokerHosts: this._trustedBrokerHosts,
              requirePinnedHost: this._requirePinnedHost,
              allowInsecureLocalhost: this._allowInsecureLocalhost,
            }).url;
          } catch {
            // Keep existing validated portalUrl
          }
        }
        const permErr = mapPermanentBrokerError(
          extracted.code,
          extracted.message,
          respPortalUrl,
          Math.ceil(this._permanentErrorBackoffMs / 1000),
          {
            minClientVersion: minClientVer,
            statusCode: resp.statusCode,
            revokeReason:
              resp.json && typeof resp.json.revokeReason === 'string'
                ? resp.json.revokeReason
                : null,
            maxDevicesPerUser:
              resp.json && typeof resp.json.maxDevicesPerUser === 'number'
                ? resp.json.maxDevicesPerUser
                : null,
            refreshTokenTtlDays:
              resp.json && typeof resp.json.refreshTokenTtlDays === 'number'
                ? resp.json.refreshTokenTtlDays
                : null,
          },
        );
        if (permErr) {
          this._accessToken = null;
          this._tokenExpiresAtMs = 0;
          const nowMs = this._nowFn();
          this._permanentError = permErr;
          this._permanentErrorExpiresAtMs = nowMs + this._permanentErrorBackoffMs;
          this._lastErrorCode = permErr.code;
          this._lastErrorMessage = permErr.message;
          if (this._onAuthFailure) {
            try {
              this._onAuthFailure(permErr);
            } catch (cbErr) {
              if (this._logger && typeof this._logger.warn === 'function') {
                this._logger.warn(
                  `onAuthFailure callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
                );
              }
            }
          }
          throw permErr;
        }
        lastError = new Error(
          `Broker refresh ${endpoint} returned HTTP ${resp.statusCode}: ${resp.bodyText.trim().slice(0, 300)}`,
        );
        break;
      }

      const data = resp.json;
      if (
        typeof data.accessToken !== 'string' ||
        !data.accessToken.startsWith(BROKER_TOKEN_PREFIX)
      ) {
        lastError = new Error('Broker refresh response missing agy_bt_ accessToken');
        break;
      }

      const nowMs = this._nowFn();
      const ttlSec =
        typeof data.expiresIn === 'number' && Number.isFinite(data.expiresIn) && data.expiresIn > 0
          ? data.expiresIn
          : 900;
      let expMs = nowMs + ttlSec * 1000;
      const jwtExpMs = parseBrokerTokenExpiryMs(data.accessToken);
      if (jwtExpMs && jwtExpMs < expMs) {
        expMs = jwtExpMs;
      }

      const hadAuthFailure = Boolean(
        this._lastErrorCode || this._permanentError || this._lastRefreshError,
      );
      if (!this._stopped) {
        this._accessToken = data.accessToken;
        this._tokenExpiresAtMs = expMs;
      }
      this._permanentError = null;
      this._permanentErrorExpiresAtMs = 0;
      this._lastErrorCode = null;
      this._lastErrorMessage = null;
      this._lastRefreshError = null;

      if (hadAuthFailure && this._onAuthRecovered) {
        try {
          this._onAuthRecovered();
        } catch (cbErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `onAuthRecovered callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
            );
          }
        }
      }

      let rotated = false;
      if (
        typeof data.refreshToken === 'string' &&
        data.refreshToken.trim() &&
        data.refreshToken !== this._refreshToken
      ) {
        this._refreshToken = data.refreshToken;
        rotated = true;
      }
      if (typeof data.gatewayUrl === 'string' && data.gatewayUrl.trim()) {
        const cleanedGw = data.gatewayUrl.trim().replace(/\/+$/, '');
        if (cleanedGw !== this._gatewayUrl) {
          let gatewayAllowed = true;
          try {
            validateTrustedExternalUrl(cleanedGw, 'gatewayUrl', {
              trustedBrokerHosts: this._trustedBrokerHosts,
              requirePinnedHost: this._requirePinnedHost,
              allowInsecureLocalhost: this._allowInsecureLocalhost,
            });
          } catch (gwErr) {
            gatewayAllowed = false;
            if (this._logger && typeof this._logger.warn === 'function') {
              this._logger.warn(
                `[SECURITY] Ignored untrusted gatewayUrl returned by /token refresh (${cleanedGw}): ${gwErr instanceof Error ? gwErr.message : String(gwErr)}`,
              );
            }
          }
          if (gatewayAllowed) {
            this._gatewayUrl = cleanedGw;
            rotated = true;
          }
        }
      }
      const rawUpdatedPortal =
        typeof data.portalUrl === 'string' && data.portalUrl.trim()
          ? { url: data.portalUrl.trim().replace(/\/+$/, ''), field: 'portalUrl' }
          : typeof data.controlPlaneUrl === 'string' && data.controlPlaneUrl.trim()
            ? { url: data.controlPlaneUrl.trim().replace(/\/+$/, ''), field: 'controlPlaneUrl' }
            : null;
      if (rawUpdatedPortal) {
        try {
          const validatedPortal = validateTrustedExternalUrl(
            rawUpdatedPortal.url,
            rawUpdatedPortal.field,
            {
              trustedBrokerHosts: this._trustedBrokerHosts,
              requirePinnedHost: this._requirePinnedHost,
              allowInsecureLocalhost: this._allowInsecureLocalhost,
            },
          );
          this._portalUrl = validatedPortal.url;
        } catch (portalErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `[SECURITY] Ignored untrusted ${rawUpdatedPortal.field} returned by /token refresh (${rawUpdatedPortal.url}): ${portalErr instanceof Error ? portalErr.message : String(portalErr)}`,
            );
          }
        }
      }

      if (rotated) {
        try {
          await this._persistRotatedCredentials();
        } catch (persistErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `Failed to persist rotated refresh token: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
            );
          }
        }
      }

      if (Array.isArray(data.allowedModels) && data.allowedModels.length > 0 && this._onAllowedModels) {
        try {
          await this._onAllowedModels(data.allowedModels);
        } catch (syncErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `Failed to sync allowedModels: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
            );
          }
        }
      }

      if (data.copilotSettings && typeof data.copilotSettings === 'object' && this._onCopilotSettings) {
        try {
          await this._onCopilotSettings(data.copilotSettings);
        } catch (cbErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `onCopilotSettings callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
            );
          }
        }
      }

      if (data.claudeCodeSettings && typeof data.claudeCodeSettings === 'object' && this._onClaudeCodeSettings) {
        try {
          await this._onClaudeCodeSettings(data.claudeCodeSettings);
        } catch (cbErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `onClaudeCodeSettings callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
            );
          }
        }
      }

      if (data.codexSettings && typeof data.codexSettings === 'object' && this._onCodexSettings) {
        try {
          await this._onCodexSettings(data.codexSettings);
        } catch (cbErr) {
          if (this._logger && typeof this._logger.warn === 'function') {
            this._logger.warn(
              `onCodexSettings callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
            );
          }
        }
      }

      return this._accessToken;
    }

    const finalErr = lastError || new Error('Broker token refresh failed');
    this._recordRefreshFailure({
      message: finalErr instanceof Error ? finalErr.message : String(finalErr),
      statusCode: lastStatusCode,
    });
    throw finalErr;
  }

  /**
   * Starts the HTTP loopback server bound strictly to `127.0.0.1`.
   * @returns {Promise<{ host: '127.0.0.1', port: number, url: string }>}
   */
  start() {
    this._stopped = false;
    if (this._server && this._server.listening) {
      return Promise.resolve({
        host: '127.0.0.1',
        port: this._boundPort,
        url: `http://127.0.0.1:${this._boundPort}`,
      });
    }

    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            writeJson(res, 502, {
              error: `Loopback proxy error: ${err instanceof Error ? err.message : String(err)}`,
            });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      });

      server.on('upgrade', (req, socket) => {
        const hostInfo = parseLoopbackHost(req.headers.host);
        if (!hostInfo || (this._boundPort && hostInfo.port !== this._boundPort)) {
          writeRawHttpJson(socket, 403, 'Forbidden', { error: 'Forbidden Host header' });
          return;
        }
        const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
        if (secFetchSite === 'cross-site') {
          writeRawHttpJson(socket, 403, 'Forbidden', { error: 'Cross-site request blocked' });
          return;
        }
        const origin = String(req.headers.origin || '').trim();
        if (origin && !isAllowedLoopbackOrigin(origin, hostInfo.port, hostInfo.host)) {
          writeRawHttpJson(socket, 403, 'Forbidden', { error: 'Cross-origin request blocked' });
          return;
        }
        const rawReqUrl = String(req.url || '/');
        const qIdx = rawReqUrl.indexOf('?');
        const rawPathPart = qIdx >= 0 ? rawReqUrl.slice(0, qIdx) : rawReqUrl;
        if (hasForbiddenEncodedPath(rawPathPart) || hasPathTraversal(rawPathPart)) {
          writeRawHttpJson(socket, 400, 'Bad Request', { error: 'Invalid path segment or encoding' });
          return;
        }
        let decodedPath;
        try {
          decodedPath = decodeURIComponent(rawPathPart);
        } catch {
          writeRawHttpJson(socket, 400, 'Bad Request', { error: 'Malformed URL path encoding' });
          return;
        }
        if (hasPathTraversal(decodedPath)) {
          writeRawHttpJson(socket, 400, 'Bad Request', { error: 'Invalid path traversal segment' });
          return;
        }
        const rawSecret = req.headers[LOCAL_SECRET_HEADER];
        const providedSecret = (Array.isArray(rawSecret) ? rawSecret[0] : rawSecret || '').trim();
        const hasValidSecret = timingSafeEqualStrings(providedSecret, this._localSecret);
        const identified = rawSecret === undefined ? this._identifyDerivedTool(req) : null;
        if (!identified && !hasValidSecret) {
          writeRawHttpJson(socket, 403, 'Forbidden', {
            error: 'Forbidden: invalid or missing X-AGY-Local-Secret',
          });
          return;
        }
        const isCodexId = Boolean(identified && isCodexSurface(identified.surface));
        const isCodexWsPath = decodedPath === '/v1/responses' || decodedPath === '/v1/models';
        if (isWebSocketUpgradeRequest(req) && (hasValidSecret || (isCodexId && isCodexWsPath))) {
          writeRawHttpJson(socket, 426, 'Upgrade Required', WEBSOCKET_REJECT_BODY);
          return;
        }
        writeRawHttpJson(socket, 403, 'Forbidden', { error: 'Forbidden: upgrade not allowed' });
      });

      server.requestTimeout = 0; // Never cut off long-running SSE inference streams (idle socket timeout enforced per stream)
      server.headersTimeout = 30 * 1000;
      server.keepAliveTimeout = 60 * 1000;
      server.maxConnections = this._maxConnections;
      server.on('connection', (socket) => {
        if (socket && typeof socket.setKeepAlive === 'function') {
          socket.setKeepAlive(true, 30 * 1000);
        }
      });

      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        this._server = server;
        this._boundPort = typeof addr === 'object' && addr ? addr.port : this._configuredPort;
        resolve({
          host: '127.0.0.1',
          port: this._boundPort,
          url: `http://127.0.0.1:${this._boundPort}`,
        });
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this._configuredPort, '127.0.0.1');
    });
  }

  /**
   * Stops the HTTP loopback server gracefully and clears the RAM-only access token.
   * @returns {Promise<void>}
   */
  stop() {
    this._stopped = true;
    if (this._usageTracker && this._ownsUsageTracker) {
      this._usageTracker.stop();
    }
    this._accessToken = null;
    this._tokenExpiresAtMs = 0;
    this._permanentError = null;
    this._permanentErrorExpiresAtMs = 0;
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._clockSkewSec = null;
    this._lastRefreshError = null;
    this._minClientVersion = null;
    this._upgradeRequired = false;
    this._upgradeHint = null;
    this._lastNotifiedMinVersion = null;

    const server = this._server;
    this._server = null;
    this._boundPort = null;

    if (!server) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  _identifyDerivedTool(req) {
    if (!this._localSecret || req.headers[LOCAL_SECRET_HEADER] !== undefined) return null;
    const rawAuth = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    const [, bearerToken = ''] = /^Bearer\s+(\S+)$/i.exec(String(rawAuth || '').trim()) || [];
    const rawApiKey = Array.isArray(req.headers['x-api-key'])
      ? req.headers['x-api-key'][0]
      : req.headers['x-api-key'];
    const apiKeyToken = String(rawApiKey || '').trim();
    const splitToken = (token) => {
      const dotIdx = token.indexOf('.');
      return {
        keyPart: dotIdx >= 0 ? token.slice(0, dotIdx) : token,
        cwdPart: dotIdx >= 0 ? token.slice(dotIdx + 1) : null,
      };
    };

    if (bearerToken && this._copilotCliKey) {
      const { keyPart, cwdPart } = splitToken(bearerToken);
      if (timingSafeEqualStrings(keyPart, this._copilotCliKey)) {
        return { surface: COPILOT_CLI_SURFACE, cwdPart };
      }
    }

    if (this._claudeCodeKey) {
      for (const candidate of [apiKeyToken, bearerToken]) {
        if (!candidate || /\s/.test(candidate)) continue;
        const { keyPart, cwdPart } = splitToken(candidate);
        if (timingSafeEqualStrings(keyPart, this._claudeCodeKey)) {
          return { surface: CLAUDE_CODE_SURFACE, cwdPart };
        }
      }
    }

    if (bearerToken && this._codexKey) {
      const { keyPart, cwdPart } = splitToken(bearerToken);
      if (timingSafeEqualStrings(keyPart, this._codexKey)) {
        const rawUa = Array.isArray(req.headers['user-agent'])
          ? req.headers['user-agent'][0]
          : req.headers['user-agent'];
        return { surface: resolveCodexSurface(rawUa), cwdPart };
      }
    }

    return null;
  }

  async _parseDerivedToolRequest(req, decodedPath) {
    const identified = this._identifyDerivedTool(req);
    if (!identified) return null;
    const route = `${(req.method || 'GET').toUpperCase()} ${decodedPath}`;
    const allowed =
      identified.surface === COPILOT_CLI_SURFACE
        ? COPILOT_CLI_ROUTES.has(route)
        : identified.surface === CLAUDE_CODE_SURFACE
          ? CLAUDE_CODE_ROUTES.has(route)
          : CODEX_ROUTES.has(route);
    if (!allowed) return null;
    return {
      surface: identified.surface,
      cwd: identified.cwdPart !== null ? await decodeCopilotCliCwd(identified.cwdPart) : null,
    };
  }

  async _parseCopilotCliRequest(req, decodedPath) {
    const parsed = await this._parseDerivedToolRequest(req, decodedPath);
    return parsed && parsed.surface === COPILOT_CLI_SURFACE ? { cwd: parsed.cwd } : null;
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleRequest(req, res) {
    // 1. DNS-rebinding guard: strictly enforce loopback Host header (host + bound port)
    const hostInfo = parseLoopbackHost(req.headers.host);
    if (!hostInfo || (this._boundPort && hostInfo.port !== this._boundPort)) {
      writeJson(res, 403, { error: 'Forbidden Host header' });
      return;
    }

    // 2. CSRF protection: block cross-site Sec-Fetch-Site and cross-host/port loopback Origin
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      writeJson(res, 403, { error: 'Cross-site request blocked' });
      return;
    }
    const origin = String(req.headers.origin || '').trim();
    if (origin && !isAllowedLoopbackOrigin(origin, hostInfo.port, hostInfo.host)) {
      writeJson(res, 403, { error: 'Cross-origin request blocked' });
      return;
    }

    // 3. Path traversal & forbidden percent-encoding guard on raw URL path
    const rawReqUrl = String(req.url || '/');
    const qIdx = rawReqUrl.indexOf('?');
    const rawPathPart = qIdx >= 0 ? rawReqUrl.slice(0, qIdx) : rawReqUrl;
    const rawQueryPart = qIdx >= 0 ? rawReqUrl.slice(qIdx + 1) : '';
    if (hasForbiddenEncodedPath(rawPathPart)) {
      writeJson(res, 400, { error: 'Forbidden percent-encoded path character' });
      return;
    }
    if (hasPathTraversal(rawPathPart)) {
      writeJson(res, 400, { error: 'Invalid path traversal segment' });
      return;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(rawPathPart);
    } catch {
      writeJson(res, 400, { error: 'Malformed URL path encoding' });
      return;
    }
    if (hasPathTraversal(decodedPath)) {
      writeJson(res, 400, { error: 'Invalid path traversal segment' });
      return;
    }

    // 4. Health endpoints: support HMAC-SHA256 challenge-response (`X-AGY-Health-Nonce` ->
    //    `X-AGY-Health-Proof`) so probes prove server ownership before sending `X-AGY-Local-Secret`.
    //    Return `{ ok }` only unless a valid `X-AGY-Local-Secret` is supplied.
    if (decodedPath === '/healthz' || decodedPath === '/_agy_connect/health') {
      if ((req.method || 'GET').toUpperCase() !== 'GET') {
        writeJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const rawHealthSecret = req.headers[LOCAL_SECRET_HEADER];
      const providedHealthSecret = (
        Array.isArray(rawHealthSecret) ? rawHealthSecret[0] : rawHealthSecret || ''
      ).trim();
      const isOtlpHealthKey = Boolean(
        providedHealthSecret &&
          this._otlpKey &&
          timingSafeEqualStrings(providedHealthSecret, this._otlpKey),
      );
      if (isOtlpHealthKey || (rawHealthSecret === undefined && this._identifyDerivedTool(req))) {
        writeJson(res, 403, { error: 'Forbidden: route not allowed for derived tool key' });
        return;
      }
      const rawNonce = req.headers[HEALTH_NONCE_HEADER];
      const nonce = (Array.isArray(rawNonce) ? rawNonce[0] : rawNonce || '').trim();
      const healthHeaders = { 'Cache-Control': 'no-store' };
      if (nonce && isValidHealthNonce(nonce) && this._localSecret) {
        healthHeaders[HEALTH_PROOF_HEADER] = computeHealthProof(this._localSecret, nonce);
      }
      const snap = this.getHealthSnapshot();
      if (!timingSafeEqualStrings(providedHealthSecret, this._localSecret)) {
        writeJson(res, 200, { ok: Boolean(snap.ok) }, healthHeaders);
        return;
      }
      const body =
        decodedPath === '/healthz'
          ? {
              ok: snap.ok,
              mode: snap.mode,
              deviceId: snap.deviceId,
              userEmail: snap.userEmail,
              teamName: snap.teamName,
              port: snap.port,
              hasValidToken: snap.hasValidToken,
              clockSkewSec: snap.clockSkewSec,
              tokenExpiresAt: snap.tokenExpiresAt,
              lastErrorCode: snap.lastErrorCode,
              lastErrorMessage: snap.lastErrorMessage,
              lastErrorRevokeReason: snap.lastErrorRevokeReason,
              lastErrorMaxDevices: snap.lastErrorMaxDevices,
              lastErrorRefreshTtlDays: snap.lastErrorRefreshTtlDays,
              minClientVersion: snap.minClientVersion,
              upgradeRequired: snap.upgradeRequired,
              upgradeHint: snap.upgradeHint,
            }
          : {
              ok: snap.ok,
              status: 'ok',
              mode: snap.mode,
              deviceId: snap.deviceId,
              userEmail: snap.userEmail,
              teamName: snap.teamName,
              gatewayUrl: this._gatewayUrl,
              port: snap.port,
              hasValidToken: snap.hasValidToken,
              clockSkewSec: snap.clockSkewSec,
              tokenExpiresAt: snap.tokenExpiresAt,
              tokenExpiresInSec: snap.tokenExpiresInSec,
              lastErrorCode: snap.lastErrorCode,
              lastErrorMessage: snap.lastErrorMessage,
              lastErrorRevokeReason: snap.lastErrorRevokeReason,
              lastErrorMaxDevices: snap.lastErrorMaxDevices,
              lastErrorRefreshTtlDays: snap.lastErrorRefreshTtlDays,
              lastRefreshError: snap.lastRefreshError,
              minClientVersion: snap.minClientVersion,
              upgradeRequired: snap.upgradeRequired,
              upgradeHint: snap.upgradeHint,
              routedClientRequests: snap.routedClientRequests,
              lastClientRequestAt: snap.lastClientRequestAt,
              lastClientPath: snap.lastClientPath,
              lastClientUserAgent: snap.lastClientUserAgent,
              lastVerifiedRoute: snap.lastVerifiedRoute,
            };
      writeJson(res, 200, body, healthHeaders);
      return;
    }

    // 5. Mandatory constant-time X-AGY-Local-Secret authentication (403 otherwise). Derived CLI
    //    keys (Copilot CLI, Claude Code, and Codex) and the OTLP-only derived key open only their
    //    allowlisted routes.
    const rawSecret = req.headers[LOCAL_SECRET_HEADER];
    const providedSecret = (Array.isArray(rawSecret) ? rawSecret[0] : rawSecret || '').trim();
    const hasValidLocalSecret = timingSafeEqualStrings(providedSecret, this._localSecret);
    const hasValidOtlpKey = Boolean(
      !hasValidLocalSecret &&
        providedSecret &&
        this._otlpKey &&
        timingSafeEqualStrings(providedSecret, this._otlpKey),
    );
    const isOtlpDerivedAllowed = Boolean(
      hasValidOtlpKey &&
        (req.method || 'GET').toUpperCase() === 'POST' &&
        decodedPath.startsWith('/agy-otel/'),
    );
    if (hasValidOtlpKey && !isOtlpDerivedAllowed) {
      writeJson(res, 403, { error: 'Forbidden: OTLP key is restricted to POST /agy-otel/*' });
      return;
    }
    const identifiedDerivedTool = rawSecret === undefined ? this._identifyDerivedTool(req) : null;
    const isCodexIdentified = Boolean(
      identifiedDerivedTool && isCodexSurface(identifiedDerivedTool.surface),
    );
    const isResponsesPath = decodedPath === '/v1/responses' || decodedPath === '/responses';
    const isCodexWsPath = decodedPath === '/v1/responses' || decodedPath === '/v1/models';
    if (
      isWebSocketUpgradeRequest(req) &&
      ((isCodexIdentified && isCodexWsPath) || (hasValidLocalSecret && isResponsesPath))
    ) {
      writeJson(res, 426, WEBSOCKET_REJECT_BODY, { 'Cache-Control': 'no-store' });
      return;
    }
    const derivedTool =
      rawSecret === undefined ? await this._parseDerivedToolRequest(req, decodedPath) : null;
    const isDerivedTool = Boolean(derivedTool);
    const isCopilotCli = Boolean(derivedTool && derivedTool.surface === COPILOT_CLI_SURFACE);
    const isClaudeCode = Boolean(derivedTool && derivedTool.surface === CLAUDE_CODE_SURFACE);
    const isCodex = Boolean(derivedTool && isCodexSurface(derivedTool.surface));
    if (!isDerivedTool && !isOtlpDerivedAllowed && !hasValidLocalSecret) {
      writeJson(res, 403, { error: 'Forbidden: invalid or missing X-AGY-Local-Secret' });
      return;
    }
    if (isDerivedTool) {
      req.headers[CLIENT_SURFACE_HEADER] = derivedTool.surface;
      // Avoid compressed upstream refusals so we can inspect and map them for the CLI.
      delete req.headers['accept-encoding'];
    }

    // 5b. Authenticated local usage endpoint (exact shared contract with Go CLI daemon)
    if (decodedPath === '/_agy_connect/usage') {
      if ((req.method || 'GET').toUpperCase() !== 'GET') {
        writeJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const queryParams = new URLSearchParams(rawQueryPart);
      const forceRefresh =
        queryParams.get('refresh') === '1' || queryParams.get('refresh') === 'true';
      const includeDetails =
        queryParams.get('details') === '1' || queryParams.get('details') === 'true';
      if ((forceRefresh || includeDetails) && this._usageTracker) {
        try {
          await this._usageTracker.refreshCloud({
            force: forceRefresh,
            ...(queryParams.has('details') ? { details: includeDetails } : {}),
          });
        } catch {
          // Tracker records lastCloudError and preserves cached/local data
        }
      }
      const snapshot = this._usageTracker
        ? this._usageTracker.getSnapshot()
        : {
            ok: true,
            source: 'local_only',
            cloud: null,
            localSession: null,
            lastCloudSyncAt: null,
            lastCloudError: null,
            stale: false,
          };
      writeJson(res, 200, snapshot, { 'Cache-Control': 'no-store' });
      return;
    }

    // 5c. Authenticated local top-up action (exact shared contract with Go CLI daemon)
    if (decodedPath === '/_agy_connect/topup') {
      await this._handleLocalTopUp(req, res);
      return;
    }

    // 5d. Authenticated end-to-end gateway route verification (zero inference spend)
    if (decodedPath === '/_agy_connect/verify-route') {
      await this._handleVerifyRoute(req, res);
      return;
    }

    const cleanPath = decodedPath.replace(/^\/+/, '');
    const rawCleanPath = rawPathPart.replace(/^\/+/, '');
    if (isRoutedClientModelPath(cleanPath)) {
      this._recordClientRequest(decodedPath, req.headers);
    }

    // 6. Immediately acknowledge Antigravity /v1internal:* and /v1beta:* RPC probes
    if (cleanPath.startsWith('v1internal:') || cleanPath.startsWith('v1beta:')) {
      writeJson(res, 200, {});
      return;
    }

    // 7. Enforce allowed upstream inference & OTLP telemetry path prefixes
    if (!isAllowedProxyPath(cleanPath)) {
      writeJson(res, 404, { error: 'Unsupported proxy path' });
      return;
    }

    // Preserve raw percent-encoded path bytes when forwarding upstream (except bare OTLP rewrite).
    const rewrittenCleanPath = rewriteUpstreamProxyPath(cleanPath);
    const upstreamCleanPath = rewrittenCleanPath !== cleanPath ? rewrittenCleanPath : rawCleanPath;
    const isOtlpRequest = isOtlpPath(rewrittenCleanPath);

    // 8. Validate Content-Length before streaming
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const contentLength = Number.parseInt(String(contentLengthHeader), 10);
      if (Number.isFinite(contentLength) && contentLength > this._maxBodyBytes) {
        writeJson(res, 413, { error: 'Request body too large' });
        return;
      }
    }

    // 9. Acquire short-lived RAM access token (single-flight refresh if absent or near expiry)
    let accessToken;
    try {
      accessToken = await this.getValidAccessToken();
    } catch (err) {
      if (err instanceof BrokerAuthError) {
        if (isDerivedTool) {
          const body = JSON.stringify({ error: err.message, code: err.code });
          if (sendRefusalToDerivedTool(derivedTool.surface, res, { statusCode: err.httpStatus, body })) return;
        }
        const retryAfterSec =
          typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0
            ? err.retryAfterSec
            : Math.ceil(this._permanentErrorBackoffMs / 1000);
        writeJson(
          res,
          err.httpStatus,
          {
            error: err.message,
            code: err.code,
            status: err.grpcStatus,
            fix: err.fix,
            portalUrl: err.portalUrl,
            upgradeRequired: err.upgradeRequired,
            minClientVersion: err.minClientVersion,
            reEnrollRequired: err.reEnrollRequired,
            retryAfterSec,
          },
          {
            'Cache-Control': 'no-store',
            'Retry-After': String(retryAfterSec),
          },
        );
        return;
      }
      writeJson(res, 502, {
        error: `Unable to obtain broker access token: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    // 10. Build upstream target URL & forward with fresh per-request ES256 DPoP proof (`ath`).
    //     For idempotent GET/HEAD calls, retry once after HTTP 401 token invalidation/refresh.
    const targetWithoutQuery = `${this._gatewayUrl}/${upstreamCleanPath}`;
    const targetUrl = rawQueryPart ? `${targetWithoutQuery}?${rawQueryPart}` : targetWithoutQuery;

    let parsedTarget;
    try {
      parsedTarget = new URL(targetUrl);
    } catch {
      writeJson(res, 502, { error: 'Invalid configured upstream gatewayUrl' });
      return;
    }

    const method = (req.method || 'POST').toUpperCase();
    const isIdempotentRead = method === 'GET' || method === 'HEAD';
    const requestStartedAtMs = this._nowFn();
    const requestedModelHint = extractRequestedModelFromPath(upstreamCleanPath);
    const rawClientSurface = String(
      (isDerivedTool ? derivedTool.surface : req.headers[CLIENT_SURFACE_HEADER]) || '',
    )
      .trim()
      .toLowerCase();
    const isCopilotSurface =
      rawClientSurface === 'copilot-vscode' || rawClientSurface === 'copilot-cli';
    const isCopilotChatRequest =
      isCopilotSurface && method === 'POST' && /(?:^|\/)chat\/completions$/i.test(upstreamCleanPath);
    const isCodexResponsesRequest =
      isCodexSurface(rawClientSurface) &&
      method === 'POST' &&
      /(?:^|\/)responses$/i.test(upstreamCleanPath);
    const rawConvId = req.headers['x-agy-conversation-id'] || req.headers['x-client-session-id'];
    const requestConversationId = String(
      Array.isArray(rawConvId) ? rawConvId[0] : rawConvId || '',
    ).trim();

    let resolvedAttributionHeaders = null;
    if (isDerivedTool) {
      // Never leak the open VS Code window's repo, team, language, or conversation ID to derived CLI callers.
      // Honor sendWorkspaceAttribution = false (matching Go `proxy.go`).
      let sendAttr = true;
      try {
        sendAttr = this._shouldSendWorkspaceAttribution() !== false;
      } catch {
        sendAttr = false;
      }
      resolvedAttributionHeaders = sendAttr ? resolveCopilotCliCwdHeaders(derivedTool.cwd) : {};
      const rawSessionId = req.headers['x-client-session-id'];
      const sessionId = (Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId || '').trim();
      if (sessionId && !HEADER_CONTROL_CHAR_RE.test(sessionId)) {
        resolvedAttributionHeaders['X-AGY-Conversation-Id'] = sessionId.slice(0, 128);
      }
    } else if (isOtlpDerivedAllowed) {
      resolvedAttributionHeaders = {};
    } else if (this._attributionProvider) {
      try {
        if (typeof this._attributionProvider === 'function') {
          resolvedAttributionHeaders = this._attributionProvider();
        } else if (typeof this._attributionProvider.getHeaders === 'function') {
          resolvedAttributionHeaders = this._attributionProvider.getHeaders();
        }
      } catch (attrErr) {
        if (this._logger && typeof this._logger.warn === 'function') {
          this._logger.warn(
            `attributionProvider threw: ${attrErr instanceof Error ? attrErr.message : String(attrErr)}`,
          );
        }
      }
    }

    const forwardAttempt = async (currentToken, allowRetryOn401) => {
      const dpopProof = createDpopProof({
        privateJwk: this._privateJwk,
        publicJwk: this._publicJwk,
        method,
        url: targetWithoutQuery,
        accessToken: currentToken,
        nowSec: this._dpopNowSec(),
      });

      const upstreamHeaders = sanitizeRequestHeaders(req.headers, {
        stripAllXAgy: isDerivedTool || isOtlpDerivedAllowed,
      });
      if (resolvedAttributionHeaders) {
        applyAttributionHeaders(upstreamHeaders, resolvedAttributionHeaders);
      }
      if (isOtlpRequest) {
        ensureOtlpUserAgent(upstreamHeaders, this._clientVersion);
      }
      upstreamHeaders.Authorization = `Bearer ${currentToken}`;
      upstreamHeaders.DPoP = dpopProof;
      upstreamHeaders.Host = parsedTarget.host;
      if (this._clientVersion) {
        upstreamHeaders['X-AGY-Client-Version'] = this._clientVersion;
      }
      if (isDerivedTool) {
        // Re-apply after sanitizeRequestHeaders (Connection: hopping) and attribution defaults.
        for (const key of Object.keys(upstreamHeaders)) {
          const lower = key.toLowerCase();
          if (lower === CLIENT_SURFACE_HEADER || lower === 'accept-encoding') {
            delete upstreamHeaders[key];
          }
        }
        upstreamHeaders['X-AGY-Client-Surface'] = derivedTool.surface;
      } else if (isCopilotChatRequest || isCodexResponsesRequest) {
        for (const key of Object.keys(upstreamHeaders)) {
          if (key.toLowerCase() === 'accept-encoding') {
            delete upstreamHeaders[key];
          }
        }
      }

      return new Promise((resolve) => {
        let settled = false;
        const done = (result) => {
          if (!settled) {
            settled = true;
            resolve(result);
          }
        };

        const upReq = createOutboundRequest(
          parsedTarget,
          {
            method,
            headers: upstreamHeaders,
            caCertPath: this._caCertPath,
            adminSettingsPaths: this._adminSettingsPaths,
          },
          (upRes) => {
            const statusCode = upRes.statusCode || 502;
            const minVer = extractMinClientVersion(upRes.headers, null);
            if (minVer || statusCode === 426) {
              this._recordMinClientVersion(minVer, statusCode === 426);
            }

            if (statusCode === 401) {
              this.invalidateAccessToken(currentToken);
              if (allowRetryOn401) {
                upRes.resume();
                done({ retry401: true });
                return;
              }
            }

            const shouldTap = Boolean(
              this._usageTracker && isInferenceRequest(method, upstreamCleanPath, upRes.headers),
            );
            const streamTap = shouldTap
              ? this._usageTracker.createStreamTap({
                  requestedModel: requestedModelHint,
                  startedAtMs: requestStartedAtMs,
                  statusCode,
                  responseHeaders: upRes.headers,
                  clientSurface: req.headers[CLIENT_SURFACE_HEADER],
                })
              : null;

            if (
              isOtlpRequest &&
              statusCode >= 200 &&
              statusCode < 300 &&
              this._usageTracker &&
              typeof this._usageTracker.recordOtlpExport === 'function'
            ) {
              this._usageTracker.recordOtlpExport({ timestampMs: this._nowFn() });
            }

            const hdrGet = (name) => {
              const v = upRes.headers[name];
              const raw = Array.isArray(v) ? v[0] : v;
              return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
            };

            if ((statusCode === 429 || statusCode === 403) && this._onUpstreamAlert) {
              try {
                this._onUpstreamAlert({
                  statusCode,
                  cleanPath,
                  requestedModel: hdrGet('x-agy-requested-model') || requestedModelHint,
                  servedModel: hdrGet('x-agy-served-model') || requestedModelHint,
                  budgetAction:
                    hdrGet('x-agy-budget-action') || (statusCode === 429 ? 'blocked' : 'denied'),
                  triggeredScope: hdrGet('x-agy-triggered-scope'),
                  teamId: hdrGet('x-agy-team-id'),
                  teamName: hdrGet('x-agy-team-name'),
                  errorCode: hdrGet('x-agy-error-code') || hdrGet('x-agy-rate-limit-reason'),
                  blockCategory: hdrGet('x-agy-block-category'),
                  retryAfter: hdrGet('retry-after'),
                  portalUrl: this._portalUrl,
                  clientSurface: req.headers[CLIENT_SURFACE_HEADER],
                });
              } catch {
                // Never break proxy response streaming on UI alert callback errors
              }
            }

            if (streamTap) {
              upRes.on('data', (chunk) => streamTap.onChunk(chunk));
              upRes.on('end', () => streamTap.onEnd());
            }

            const streamUpstream = (prefixBuffers = [], alreadyEnded = false) => {
              const outHeaders = sanitizeResponseHeaders(upRes.headers);
              if (res.socket && typeof res.socket.setNoDelay === 'function') {
                res.socket.setNoDelay(true);
              }
              res.writeHead(statusCode, outHeaders);
              res.flushHeaders();
              for (const buf of prefixBuffers) {
                if (buf.length > 0) res.write(buf);
              }
              if (alreadyEnded) {
                res.on('finish', () => done({ retry401: false }));
                res.end();
                return;
              }
              upRes.on('error', () => {
                if (streamTap) {
                  streamTap.onError();
                }
                if (!res.writableEnded) {
                  res.end();
                }
                done({ retry401: false });
              });
              res.on('finish', () => done({ retry401: false }));
              upRes.pipe(res);
            };

            const contentType = String(upRes.headers['content-type'] || '');
            const contentEncoding = String(upRes.headers['content-encoding'] || '').trim().toLowerCase();
            const isIdentityEncoding = !contentEncoding || contentEncoding === 'identity';
            const isSseResponse = /\btext\/event-stream\b/i.test(contentType);
            const upstreamContentLength = Number.parseInt(
              String(upRes.headers['content-length'] || ''),
              10,
            );
            const isStrictRefusalBuffer = isClaudeCode || isCodex;
            const canBufferDerivedRefusal =
              isIdentityEncoding &&
              !isSseResponse &&
              !(Number.isFinite(upstreamContentLength) && upstreamContentLength > MAX_REFUSAL_BYTES);

            // After a 401 the CLI tries again by itself, and then this proxy has a new token.
            if (
              isDerivedTool &&
              statusCode >= 400 &&
              statusCode !== 401 &&
              (!isStrictRefusalBuffer || canBufferDerivedRefusal)
            ) {
              const buffered = [];
              const prefix = [];
              let prefixBytes = 0;
              let totalBytes = 0;
              let decided = false;
              const decide = (alreadyEnded, skipRewrite = false) => {
                if (decided) return;
                decided = true;
                upRes.removeListener('data', onData);
                upRes.removeListener('end', onEnd);
                upRes.removeListener('error', onError);
                const body = Buffer.concat(prefix).toString('utf8');
                if (
                  !skipRewrite &&
                  !res.headersSent &&
                  sendRefusalToDerivedTool(derivedTool.surface, res, {
                    statusCode,
                    headers: upRes.headers,
                    body,
                  })
                ) {
                  if (streamTap && !alreadyEnded) streamTap.onEnd();
                  if (!alreadyEnded) upRes.destroy();
                  done({ retry401: false });
                  return;
                }
                if (!res.headersSent) {
                  streamUpstream(buffered, alreadyEnded);
                } else {
                  done({ retry401: false });
                }
              };
              const onData = (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                buffered.push(buf);
                totalBytes += buf.length;
                if (isStrictRefusalBuffer && totalBytes > MAX_REFUSAL_BYTES) {
                  upRes.pause();
                  decide(false, true);
                  return;
                }
                if (prefixBytes < MAX_REFUSAL_BYTES) {
                  const take = buf.subarray(0, MAX_REFUSAL_BYTES - prefixBytes);
                  prefix.push(take);
                  prefixBytes += take.length;
                }
                if (!isStrictRefusalBuffer && prefixBytes >= MAX_REFUSAL_BYTES) {
                  upRes.pause();
                  decide(false);
                }
              };
              const onEnd = () => decide(true);
              const onError = () => {
                if (decided) return;
                decided = true;
                upRes.removeListener('data', onData);
                upRes.removeListener('end', onEnd);
                if (streamTap) {
                  streamTap.onError();
                }
                if (!res.headersSent) {
                  writeJson(res, 502, { error: 'Upstream gateway response interrupted' });
                } else if (!res.writableEnded) {
                  res.end();
                }
                done({ retry401: false });
              };
              upRes.on('data', onData);
              upRes.on('end', onEnd);
              upRes.on('error', onError);
              return;
            }

            const respBudgetAction = (hdrGet('x-agy-budget-action') || '').toUpperCase();
            const respServedModel = hdrGet('x-agy-served-model') || '';
            const respRequestedModel = hdrGet('x-agy-requested-model') || requestedModelHint || '';
            const shouldInjectDowngrade = Boolean(
              statusCode === 200 &&
                (isCopilotChatRequest || isCodexResponsesRequest) &&
                isIdentityEncoding &&
                (respBudgetAction === 'DOWNGRADE' || respBudgetAction === 'DOWNGRADED') &&
                respServedModel &&
                (!respRequestedModel ||
                  respServedModel.toLowerCase() !== respRequestedModel.toLowerCase()) &&
                requestConversationId &&
                !this._downgradeNotifiedConversations.has(requestConversationId),
            );
            const downgradeNoticeText = shouldInjectDowngrade
              ? (() => {
                  const disp = formatModelDisplay(respServedModel);
                  const servedLabel = disp.effortLabel
                    ? `${disp.baseName} (${disp.effortLabel})`
                    : disp.baseName;
                  return `Your budget is nearly used up, so ${servedLabel} answers.\n\n`;
                })()
              : '';
            const markDowngradeNotified = () => {
              if (!requestConversationId) return;
              if (this._downgradeNotifiedConversations.has(requestConversationId)) return;
              if (this._downgradeNotifiedConversations.size >= MAX_DOWNGRADE_NOTICE_CONVERSATIONS) {
                const oldest = this._downgradeNotifiedConversations.values().next().value;
                if (oldest !== undefined) {
                  this._downgradeNotifiedConversations.delete(oldest);
                }
              }
              this._downgradeNotifiedConversations.add(requestConversationId);
            };

            if (
              (isCopilotCli || shouldInjectDowngrade) &&
              statusCode === 200 &&
              /\btext\/event-stream\b/i.test(contentType) &&
              isIdentityEncoding
            ) {
              const outHeaders = sanitizeResponseHeaders(upRes.headers);
              for (const k of Object.keys(outHeaders)) {
                if (k.toLowerCase() === 'content-length') delete outHeaders[k];
              }
              if (res.socket && typeof res.socket.setNoDelay === 'function') {
                res.socket.setNoDelay(true);
              }
              res.writeHead(statusCode, outHeaders);
              res.flushHeaders();

              const decoder = new StringDecoder('utf8');
              let sseBuffer = '';
              let finishedStream = false;
              let downgradeInjected = false;
              let blockedSeen = false;
              const emitDowngradeNotice = (deltaMeta = null) => {
                if (!downgradeNoticeText || downgradeInjected) return;
                downgradeInjected = true;
                markDowngradeNotified();
                if (isCodexResponsesRequest) {
                  const noticePayload = {
                    type: 'response.output_text.delta',
                    ...(deltaMeta && deltaMeta.item_id !== undefined
                      ? { item_id: deltaMeta.item_id }
                      : {}),
                    ...(deltaMeta && deltaMeta.output_index !== undefined
                      ? { output_index: deltaMeta.output_index }
                      : {}),
                    ...(deltaMeta && deltaMeta.content_index !== undefined
                      ? { content_index: deltaMeta.content_index }
                      : {}),
                    delta: downgradeNoticeText,
                  };
                  if (!res.writableEnded) {
                    res.write(
                      `event: response.output_text.delta\ndata: ${JSON.stringify(noticePayload)}\n\n`,
                    );
                  }
                  return;
                }
                const noticeChunk = {
                  id: `chatcmpl-downgrade-${this._nowFn()}`,
                  object: 'chat.completion.chunk',
                  created: Math.floor(this._nowFn() / 1000),
                  model: respServedModel,
                  choices: [
                    {
                      index: 0,
                      delta: { role: 'assistant', content: downgradeNoticeText },
                      finish_reason: null,
                    },
                  ],
                };
                if (!res.writableEnded) {
                  res.write(`data: ${JSON.stringify(noticeChunk)}\n\n`);
                }
              };
              const extractResponsesTextDeltaMeta = (rawEvent) => {
                const dataText = String(rawEvent || '')
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith('data:'))
                  .map((line) => line.slice(5).trimStart())
                  .join('\n')
                  .trim();
                if (!dataText || dataText === '[DONE]') return null;
                try {
                  const parsed = JSON.parse(dataText);
                  if (
                    parsed &&
                    parsed.type === 'response.output_text.delta' &&
                    typeof parsed.delta === 'string' &&
                    parsed.delta.length > 0
                  ) {
                    return {
                      item_id: parsed.item_id,
                      output_index: parsed.output_index,
                      content_index: parsed.content_index,
                    };
                  }
                } catch {
                  // Ignore unparseable SSE frames
                }
                return null;
              };
              const sseEventHasAssistantText = (rawEvent) => {
                const lines = String(rawEvent || '').split(/\r?\n/);
                for (const line of lines) {
                  const m = /^data:\s*(.+)$/.exec(line);
                  if (!m) continue;
                  const payload = m[1].trim();
                  if (!payload || payload === '[DONE]') continue;
                  try {
                    const parsed = JSON.parse(payload);
                    const content =
                      parsed &&
                      Array.isArray(parsed.choices) &&
                      parsed.choices[0] &&
                      parsed.choices[0].delta
                        ? parsed.choices[0].delta.content
                        : null;
                    if (typeof content === 'string' && content.length > 0) {
                      return true;
                    }
                  } catch {
                    // Ignore unparseable SSE frames
                  }
                }
                return false;
              };
              const emitBlockedAndClose = () => {
                if (finishedStream) return;
                finishedStream = true;
                const chunkId = `chatcmpl-blocked-${this._nowFn()}`;
                const created = Math.floor(this._nowFn() / 1000);
                const model = requestedModelHint || 'company-gateway';
                const deltaChunk = {
                  id: chunkId,
                  object: 'chat.completion.chunk',
                  created,
                  model,
                  choices: [
                    {
                      index: 0,
                      delta: { content: COPILOT_CLI_BLOCKED_TEXT },
                      finish_reason: null,
                    },
                  ],
                };
                const stopChunk = {
                  id: chunkId,
                  object: 'chat.completion.chunk',
                  created,
                  model,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                };
                if (!res.writableEnded) {
                  res.write(`data: ${JSON.stringify(deltaChunk)}\n\n`);
                  res.write(`data: ${JSON.stringify(stopChunk)}\n\n`);
                  res.end('data: [DONE]\n\n');
                }
                if (streamTap) streamTap.onEnd();
                upRes.destroy();
                done({ retry401: false });
              };
              const flushEvents = (flushTail) => {
                for (;;) {
                  if (finishedStream) return;
                  const sep = /\r?\n\r?\n/.exec(sseBuffer);
                  if (!sep) break;
                  const rawEvent = sseBuffer.slice(0, sep.index);
                  const fullFrame = sseBuffer.slice(0, sep.index + sep[0].length);
                  sseBuffer = sseBuffer.slice(sep.index + sep[0].length);
                  const isBlocked = isModelArmorBlockedSseEvent(rawEvent);
                  if (isCopilotCli && isBlocked) {
                    emitBlockedAndClose();
                    return;
                  }
                  if (isBlocked) {
                    blockedSeen = true;
                  } else if (!blockedSeen) {
                    if (isCodexResponsesRequest) {
                      const deltaMeta = extractResponsesTextDeltaMeta(rawEvent);
                      if (deltaMeta) emitDowngradeNotice(deltaMeta);
                    } else if (sseEventHasAssistantText(rawEvent)) {
                      emitDowngradeNotice();
                    }
                  }
                  if (!res.writableEnded) {
                    res.write(fullFrame);
                  }
                }
                if (!flushTail && !finishedStream && sseBuffer.length > MAX_COPILOT_CLI_SSE_BUFFER_CHARS) {
                  if (!res.writableEnded) {
                    res.write(sseBuffer);
                  }
                  sseBuffer = '';
                }
                if (flushTail && !finishedStream && sseBuffer.length > 0) {
                  const tail = sseBuffer;
                  sseBuffer = '';
                  const isTailBlocked = isModelArmorBlockedSseEvent(tail);
                  if (isCopilotCli && isTailBlocked) {
                    emitBlockedAndClose();
                    return;
                  }
                  if (isTailBlocked) {
                    blockedSeen = true;
                  } else if (!blockedSeen) {
                    if (isCodexResponsesRequest) {
                      const deltaMeta = extractResponsesTextDeltaMeta(tail);
                      if (deltaMeta) emitDowngradeNotice(deltaMeta);
                    } else if (sseEventHasAssistantText(tail)) {
                      emitDowngradeNotice();
                    }
                  }
                  if (!res.writableEnded) {
                    res.write(tail);
                  }
                }
              };
              upRes.on('data', (chunk) => {
                if (finishedStream) return;
                sseBuffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                flushEvents(false);
              });
              upRes.on('end', () => {
                if (finishedStream) return;
                sseBuffer += decoder.end();
                flushEvents(true);
                if (!finishedStream) {
                  finishedStream = true;
                  if (!res.writableEnded) res.end();
                  done({ retry401: false });
                }
              });
              upRes.on('error', () => {
                if (finishedStream) return;
                finishedStream = true;
                if (streamTap) streamTap.onError();
                if (!res.writableEnded) res.end();
                done({ retry401: false });
              });
              return;
            }

            if (shouldInjectDowngrade && /\bapplication\/json\b/i.test(contentType)) {
              const buffered = [];
              let totalBytes = 0;
              let decided = false;
              const onData = (chunk) => {
                if (decided) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                buffered.push(buf);
                totalBytes += buf.length;
                if (totalBytes > MAX_NON_STREAM_DOWNGRADE_BYTES) {
                  decided = true;
                  upRes.removeListener('data', onData);
                  upRes.removeListener('end', onEnd);
                  upRes.removeListener('error', onError);
                  streamUpstream(buffered, false);
                }
              };
              const onEnd = () => {
                if (decided) return;
                decided = true;
                const rawBuf = Buffer.concat(buffered);
                let rewrittenBuf = null;
                try {
                  const parsed = JSON.parse(rawBuf.toString('utf8'));
                  if (
                    parsed &&
                    typeof parsed === 'object' &&
                    Array.isArray(parsed.choices) &&
                    parsed.choices[0] &&
                    parsed.choices[0].message &&
                    typeof parsed.choices[0].message.content === 'string' &&
                    parsed.choices[0].message.content.length > 0
                  ) {
                    parsed.choices[0].message.content = `${downgradeNoticeText}${parsed.choices[0].message.content}`;
                    rewrittenBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
                    markDowngradeNotified();
                  }
                } catch {
                  rewrittenBuf = null;
                }
                if (rewrittenBuf && !res.headersSent) {
                  const outHeaders = sanitizeResponseHeaders(upRes.headers);
                  for (const k of Object.keys(outHeaders)) {
                    if (k.toLowerCase() === 'content-length') delete outHeaders[k];
                  }
                  outHeaders['content-length'] = String(rewrittenBuf.length);
                  res.writeHead(statusCode, outHeaders);
                  res.on('finish', () => done({ retry401: false }));
                  res.end(rewrittenBuf);
                  return;
                }
                if (!res.headersSent) {
                  streamUpstream([rawBuf], true);
                } else {
                  done({ retry401: false });
                }
              };
              const onError = () => {
                if (decided) return;
                decided = true;
                if (streamTap) streamTap.onError();
                if (!res.headersSent) {
                  writeJson(res, 502, { error: 'Upstream gateway response interrupted' });
                } else if (!res.writableEnded) {
                  res.end();
                }
                done({ retry401: false });
              };
              upRes.on('data', onData);
              upRes.on('end', onEnd);
              upRes.on('error', onError);
              return;
            }

            streamUpstream();
          },
        );

        // Enforce idle timeout between upstream stream events without capping active SSE duration.
        if (this._streamIdleTimeoutMs > 0 && typeof upReq.setTimeout === 'function') {
          upReq.setTimeout(this._streamIdleTimeoutMs, () => {
            upReq.destroy(
              Object.assign(
                new Error(`Upstream stream idle timeout after ${this._streamIdleTimeoutMs}ms`),
                { code: 'ETIMEDOUT' },
              ),
            );
          });
        }

        let bodyIdleTimer = null;
        const clearBodyIdleTimer = () => {
          if (bodyIdleTimer) {
            clearTimeout(bodyIdleTimer);
            bodyIdleTimer = null;
          }
        };

        upReq.on('error', (err) => {
          clearBodyIdleTimer();
          if (!res.headersSent) {
            writeJson(res, 502, {
              error: `Upstream gateway request failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          } else if (!res.writableEnded) {
            res.end();
          }
          done({ retry401: false });
        });

        res.on('close', () => {
          clearBodyIdleTimer();
          if (!res.writableEnded) {
            upReq.destroy();
            done({ retry401: false });
          }
        });

        if (isIdempotentRead) {
          upReq.end();
          return;
        }

        // Stream inbound body while enforcing maxBodyBytes ceiling and idle read timeout
        let receivedBytes = 0;
        let abortedForSize = false;
        let abortedForTimeout = false;
        const armBodyIdleTimer = () => {
          clearBodyIdleTimer();
          bodyIdleTimer = setTimeout(() => {
            if (abortedForSize || abortedForTimeout || req.complete) return;
            abortedForTimeout = true;
            upReq.destroy();
            if (!res.headersSent) {
              writeJson(res, 408, { error: 'Request body read timed out' });
            }
            if (!req.destroyed) req.destroy();
            done({ retry401: false });
          }, this._bodyIdleTimeoutMs);
          if (typeof bodyIdleTimer.unref === 'function') bodyIdleTimer.unref();
        };
        armBodyIdleTimer();

        req.on('data', (chunk) => {
          if (abortedForSize || abortedForTimeout) return;
          armBodyIdleTimer();
          receivedBytes += chunk.length;
          if (receivedBytes > this._maxBodyBytes) {
            abortedForSize = true;
            clearBodyIdleTimer();
            upReq.destroy();
            if (!res.headersSent) {
              writeJson(res, 413, { error: 'Request body too large' });
            }
            done({ retry401: false });
            return;
          }
          if (!upReq.write(chunk)) {
            req.pause();
            upReq.once('drain', () => req.resume());
          }
        });
        req.on('end', () => {
          clearBodyIdleTimer();
          if (!abortedForSize && !abortedForTimeout) {
            upReq.end();
          }
        });
        req.on('error', () => {
          clearBodyIdleTimer();
          upReq.destroy();
          done({ retry401: false });
        });
      });
    };

    const firstResult = await forwardAttempt(accessToken, isIdempotentRead);
    if (firstResult && firstResult.retry401 && !res.headersSent) {
      let refreshedToken;
      try {
        refreshedToken = await this.getValidAccessToken();
      } catch (err) {
        if (err instanceof BrokerAuthError) {
          if (isDerivedTool) {
            const body = JSON.stringify({ error: err.message, code: err.code });
            if (sendRefusalToDerivedTool(derivedTool.surface, res, { statusCode: err.httpStatus, body })) return;
          }
          const retryAfterSec =
            typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0
              ? err.retryAfterSec
              : Math.ceil(this._permanentErrorBackoffMs / 1000);
          writeJson(
            res,
            err.httpStatus,
            {
              error: err.message,
              code: err.code,
              status: err.grpcStatus,
              fix: err.fix,
              portalUrl: err.portalUrl,
              upgradeRequired: err.upgradeRequired,
              minClientVersion: err.minClientVersion,
              reEnrollRequired: err.reEnrollRequired,
              retryAfterSec,
            },
            {
              'Cache-Control': 'no-store',
              'Retry-After': String(retryAfterSec),
            },
          );
          return;
        }
        writeJson(res, 502, {
          error: `Unable to refresh broker access token after 401: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      await forwardAttempt(refreshedToken, false);
    }
  }

  async _handleLocalTopUp(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      writeJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const maxTopUpBody = 64 * 1024;
    let bodyBuf;
    try {
      bodyBuf = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        const timer = setTimeout(() => {
          reject(Object.assign(new Error('Top-up request body read timed out'), { statusCode: 408 }));
        }, this._bodyIdleTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        req.on('data', (c) => {
          total += c.length;
          if (total > maxTopUpBody) {
            clearTimeout(timer);
            reject(Object.assign(new Error('Top-up request body too large'), { statusCode: 413 }));
            return;
          }
          chunks.push(c);
        });
        req.on('end', () => {
          clearTimeout(timer);
          resolve(Buffer.concat(chunks));
        });
        req.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err) {
      writeJson(res, err.statusCode || 400, { error: err.message || 'Failed to read request body' });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      writeJson(res, 400, { error: 'Invalid JSON payload for top-up request' });
      return;
    }

    const amount = Number(payload && payload.requestedUsd);
    const scopeType = String((payload && payload.scopeType) || 'user').trim().toLowerCase();
    const scopeId =
      typeof (payload && payload.scopeId) === 'string' && payload.scopeId.trim()
        ? payload.scopeId.trim().slice(0, 128)
        : null;
    const teamId =
      typeof (payload && payload.teamId) === 'string' && payload.teamId.trim()
        ? payload.teamId.trim().slice(0, 128)
        : null;
    const durationDays = Math.floor(
      Number((payload && payload.durationDays) || (scopeType === 'user' ? 1 : 7)),
    );
    const rawTargetPeriod = String((payload && payload.targetPeriod) || '').trim().toLowerCase();
    const targetPeriod =
      rawTargetPeriod === 'daily' || rawTargetPeriod === 'monthly'
        ? rawTargetPeriod
        : scopeType === 'user'
          ? 'daily'
          : 'monthly';
    const justification = String((payload && payload.justification) || '').trim();

    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
      writeJson(res, 400, { error: 'requestedUsd must be a positive USD amount up to 100000' });
      return;
    }
    if (!['user', 'team', 'bu'].includes(scopeType)) {
      writeJson(res, 400, { error: 'scopeType must be user, team, or bu' });
      return;
    }
    if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 31) {
      writeJson(res, 400, { error: 'durationDays must be between 1 and 31' });
      return;
    }
    if (justification.length < 5 || justification.length > 500) {
      writeJson(res, 400, { error: 'justification must be between 5 and 500 characters' });
      return;
    }

    const endpoint = `${this._brokerUrl}/me/topups`;
    const wirePayload = {
      scopeType,
      ...(scopeId ? { scopeId } : {}),
      ...(teamId ? { teamId } : {}),
      requestedUsd: Math.round(amount * 100) / 100,
      durationDays,
      targetPeriod,
      justification,
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let accessToken;
      try {
        accessToken = await this.getValidAccessToken();
      } catch (err) {
        if (err instanceof BrokerAuthError) {
          writeJson(res, err.httpStatus, {
            error: err.message,
            code: err.code,
            fix: err.fix,
            portalUrl: err.portalUrl,
            upgradeRequired: err.upgradeRequired,
            reEnrollRequired: err.reEnrollRequired,
          });
          return;
        }
        writeJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
        return;
      }

      const dpopProof = createDpopProof({
        privateJwk: this._privateJwk,
        publicJwk: this._publicJwk,
        method: 'POST',
        url: endpoint,
        accessToken,
        nowSec: this._dpopNowSec(),
      });

      let resp;
      try {
        resp = await postJsonBuiltin(
          endpoint,
          wirePayload,
          {
            Authorization: `Bearer ${accessToken}`,
            DPoP: dpopProof,
            ...(this._clientVersion ? { 'X-AGY-Client-Version': this._clientVersion } : {}),
          },
          this._brokerTimeoutMs,
          {
            caCertPath: this._caCertPath,
            adminSettingsPaths: this._adminSettingsPaths,
          },
        );
      } catch (err) {
        writeJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
        return;
      }

      if (resp.statusCode === 401 && attempt === 0) {
        this.invalidateAccessToken(accessToken);
        continue;
      }

      if (resp.statusCode < 200 || resp.statusCode >= 300 || !resp.json) {
        const extracted = extractBrokerErrorCodeAndMessage(resp.json, resp.bodyText, resp.statusCode);
        writeJson(res, resp.statusCode >= 400 && resp.statusCode < 600 ? resp.statusCode : 502, {
          error: extracted.message,
          ...(extracted.code ? { code: extracted.code } : {}),
        });
        return;
      }

      const baseCreated =
        resp.json.topup && typeof resp.json.topup === 'object' ? resp.json.topup : resp.json;
      const created = {
        ...baseCreated,
        ...(resp.json.joined !== undefined ? { joined: Boolean(resp.json.joined) } : {}),
        ...(resp.json.requesterCount !== undefined
          ? { requesterCount: resp.json.requesterCount }
          : {}),
        ...(typeof resp.json.message === 'string' ? { message: resp.json.message } : {}),
      };
      if (this._usageTracker && typeof this._usageTracker.refreshCloud === 'function') {
        this._usageTracker.refreshCloud({ force: true }).catch(() => {});
      }
      writeJson(res, resp.statusCode === 200 ? 200 : 201, created, { 'Cache-Control': 'no-store' });
      return;
    }
  }

  async _handleVerifyRoute(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      writeJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const { result, responseStatus, retryAfterSec } = await this._runVerifyGatewayRoute();
    const headers = { 'Cache-Control': 'no-store' };
    if (typeof retryAfterSec === 'number' && retryAfterSec > 0) {
      headers['Retry-After'] = String(retryAfterSec);
    }
    writeJson(res, responseStatus, result, headers);
  }
}

/**
 * Factory helper creating a LoopbackProxy instance.
 * @param {ConstructorParameters<typeof LoopbackProxy>[0]} options
 * @returns {LoopbackProxy}
 */
function createLoopbackProxy(options) {
  return new LoopbackProxy(options);
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_CLIENT_VERSION,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_BODY_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  MAX_CLOCK_SKEW_ADJUST_SEC,
  HEALTH_NONCE_HEADER,
  HEALTH_PROOF_HEADER,
  HEALTH_NONCE_DENYLIST,
  OTLP_SURFACE,
  DEFAULT_REFRESH_LEAD_MS,
  DEFAULT_EXPIRY_SAFETY_MARGIN_MS,
  DEFAULT_PERMANENT_ERROR_BACKOFF_MS,
  MIN_CLIENT_VERSION_HEADER,
  PERMANENT_REFRESH_ERRORS,
  BrokerAuthError,
  resolvePortalUrl,
  mapPermanentBrokerError,
  isValidHealthNonce,
  computeHealthProof,
  deriveOtlpKey,
  LoopbackProxy,
  createLoopbackProxy,
  parseLoopbackHost,
  isAllowedLoopbackOrigin,
  hasForbiddenEncodedPath,
  hasPathTraversal,
  isUncOrDevicePath,
  decodeCopilotCliCwdRaw,
  decodeCopilotCliCwd,
  sanitizeRequestHeaders,
  isAllowedProxyPath,
  isRoutedClientModelPath,
  extractModelIdsFromResponse,
  rewriteUpstreamProxyPath,
  ensureOtlpUserAgent,
  applyAttributionHeaders,
  postJsonBuiltin,
  getJsonBuiltin,
};
