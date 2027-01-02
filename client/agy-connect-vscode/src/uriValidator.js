'use strict';

const DEFAULT_EXTENSION_AUTHORITY = 'antigravity-gateway.agy-connect';
const LEGACY_EXTENSION_AUTHORITY = 'gov-agy.agy-connect';
const ENROLL_CODE_RE = /^[A-Za-z0-9_-]{8,256}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const ALLOWED_DEEP_LINK_SCHEMES = new Set([
  'antigravity:',
  'antigravity-insiders:',
  'vscode:',
  'vscode-insiders:',
]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

class UriValidationError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message);
    this.name = 'UriValidationError';
    this.code = code;
  }
}

/**
 * Normalizes `agyConnect.trustedBrokerHosts` into a clean array of trimmed non-empty rules.
 * @param {unknown} trustedBrokerHosts
 * @returns {string[]}
 */
function normalizeTrustedBrokerHosts(trustedBrokerHosts = []) {
  if (!Array.isArray(trustedBrokerHosts)) {
    return [];
  }
  return trustedBrokerHosts
    .filter((h) => typeof h === 'string' && h.trim().length > 0)
    .map((h) => h.trim());
}

/**
 * Returns true when user input looks like an enrollment URI / deep link (e.g.
 * `antigravity://...`, `vscode://...`, or `/enroll?...`) rather than a raw enrollment code.
 * @param {unknown} rawInput
 * @returns {boolean}
 */
function isDeepLinkEnrollInput(rawInput) {
  if (typeof rawInput !== 'string') {
    return false;
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return false;
  }
  return trimmed.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed);
}

/**
 * Checks whether a hostname matches a single trusted host rule:
 * - Exact hostname match (case-insensitive)
 * - Wildcard subdomain suffix `'*.suffix'` (e.g. `'*.example.com'` matches `'ai.example.com'` and
 *   `'portal.eng.example.com'`, but NOT `'example.com'`, `'evil-example.com'`, or `'example.com.evil.net'`)
 *
 * @param {string} hostname
 * @param {string[]} trustedBrokerHosts
 * @returns {boolean}
 */
function isTrustedHost(hostname, trustedBrokerHosts = []) {
  if (typeof hostname !== 'string' || !hostname.trim()) {
    return false;
  }
  if (!Array.isArray(trustedBrokerHosts) || trustedBrokerHosts.length === 0) {
    return false;
  }
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!normalizedHost) {
    return false;
  }

  for (const rawRule of trustedBrokerHosts) {
    if (typeof rawRule !== 'string') continue;
    const rule = rawRule.trim().toLowerCase().replace(/\.$/, '');
    if (!rule) continue;

    if (rule.startsWith('*.')) {
      const suffix = rule.slice(2);
      if (!suffix || suffix.includes('*') || suffix.startsWith('.')) {
        continue;
      }
      if (
        normalizedHost.length > suffix.length + 1 &&
        normalizedHost.endsWith(`.${suffix}`)
      ) {
        return true;
      }
    } else if (!rule.includes('*') && normalizedHost === rule) {
      return true;
    }
  }

  return false;
}

/**
 * Strictly validates an endpoint URL (broker, gateway, or controlPlane).
 * - Requires `https://` unless `allowInsecureLocalhost === true` and host is `127.0.0.1`/`localhost`/`::1`
 * - Rejects embedded credentials (`user:pass@host`) and ASCII control characters
 *
 * @param {string} rawUrl
 * @param {string} fieldName
 * @param {{ allowInsecureLocalhost?: boolean }} [options={}]
 * @returns {{ url: string, hostname: string }}
 */
function validateEndpointUrl(rawUrl, fieldName, options = {}) {
  const { allowInsecureLocalhost = false } = options;

  if (typeof rawUrl !== 'string') {
    throw new UriValidationError(`${fieldName} URL must be a string`, 'INVALID_URL');
  }
  if (CONTROL_CHARS_RE.test(rawUrl)) {
    throw new UriValidationError(
      `${fieldName} URL contains forbidden control characters`,
      'INVALID_URL',
    );
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new UriValidationError(`${fieldName} URL must not be empty`, 'INVALID_URL');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UriValidationError(`${fieldName} URL is not a valid URL`, 'INVALID_URL');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new UriValidationError(
      `${fieldName} URL must not contain embedded credentials`,
      'EMBEDDED_CREDENTIALS_FORBIDDEN',
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new UriValidationError(`${fieldName} URL must include a hostname`, 'INVALID_URL');
  }

  if (parsed.protocol === 'https:') {
    // Allowed
  } else if (parsed.protocol === 'http:') {
    if (!allowInsecureLocalhost || !LOOPBACK_HOSTS.has(hostname)) {
      throw new UriValidationError(
        `${fieldName} URL must use https:// (insecure http:// rejected)`,
        'INSECURE_URL',
      );
    }
  } else {
    throw new UriValidationError(
      `${fieldName} URL must use https:// (unsupported scheme "${parsed.protocol}")`,
      'INSECURE_URL',
    );
  }

  if (parsed.hash) {
    throw new UriValidationError(
      `${fieldName} URL must not contain a URL fragment`,
      'INVALID_URL',
    );
  }

  const normalized = parsed.toString().replace(/\/+$/, '');
  return { url: normalized, hostname };
}

/**
 * Validates an external URL (verificationUrl, gatewayUrl, controlPlaneUrl, manifestUrl,
 * downloadUrl, etc.) AND enforces `trustedBrokerHosts` / `requirePinnedHost` pinning.
 *
 * @param {string} rawUrl
 * @param {string} fieldName
 * @param {{
 *   trustedBrokerHosts?: string[],
 *   requirePinnedHost?: boolean,
 *   allowInsecureLocalhost?: boolean
 * }} [options={}]
 * @returns {{ url: string, hostname: string, hostPinned: boolean, trustedHostMatch: boolean }}
 */
function validateTrustedExternalUrl(rawUrl, fieldName, options = {}) {
  const {
    trustedBrokerHosts = [],
    requirePinnedHost = false,
    allowInsecureLocalhost = false,
  } = options;

  const validated = validateEndpointUrl(rawUrl, fieldName, { allowInsecureLocalhost });
  const cleanedTrustedHosts = normalizeTrustedBrokerHosts(trustedBrokerHosts);
  const hostPinned = cleanedTrustedHosts.length > 0;

  if (requirePinnedHost === true && !hostPinned) {
    throw new UriValidationError(
      `${fieldName} blocked: agyConnect.requirePinnedHost is enabled, but agyConnect.trustedBrokerHosts is empty`,
      'PINNED_HOST_REQUIRED',
    );
  }

  if (hostPinned && !isTrustedHost(validated.hostname, cleanedTrustedHosts)) {
    let errorCode = 'UNTRUSTED_HOST';
    if (fieldName === 'verificationUrl') {
      errorCode = 'UNTRUSTED_VERIFICATION_HOST';
    } else if (fieldName === 'gateway' || fieldName === 'gatewayUrl') {
      errorCode = 'UNTRUSTED_GATEWAY_HOST';
    } else if (fieldName === 'controlPlane' || fieldName === 'controlPlaneUrl') {
      errorCode = 'UNTRUSTED_CONTROL_PLANE_HOST';
    } else if (fieldName === 'broker' || fieldName === 'brokerUrl') {
      errorCode = 'UNTRUSTED_BROKER_HOST';
    } else if (fieldName === 'portal' || fieldName === 'portalUrl') {
      errorCode = 'UNTRUSTED_PORTAL_HOST';
    } else if (fieldName === 'topUpUrl') {
      errorCode = 'UNTRUSTED_TOPUP_HOST';
    }
    throw new UriValidationError(
      `${fieldName} host "${validated.hostname}" is not in agyConnect.trustedBrokerHosts`,
      errorCode,
    );
  }

  return {
    ...validated,
    hostPinned,
    trustedHostMatch: hostPinned,
  };
}

/**
 * Parses and strictly validates an Antigravity / VS Code deep-link enrollment URI:
 *   antigravity://antigravity-gateway.agy-connect/enroll?code=...&broker=...&gateway=...&controlPlane=...
 *   vscode://antigravity-gateway.agy-connect/enroll?...
 *   antigravity://gov-agy.agy-connect/enroll?... (legacy publisher authority accepted)
 *   /enroll?code=...&broker=...
 *
 * @param {string | { scheme?: string, authority?: string, path?: string, query?: string, toString?: (skipEncoding?: boolean) => string }} rawUri
 * @param {{ trustedBrokerHosts?: string[], requirePinnedHost?: boolean, allowInsecureLocalhost?: boolean }} [options={}]
 * @returns {{
 *   code: string,
 *   brokerUrl: string,
 *   gatewayUrl: string | null,
 *   controlPlaneUrl: string | null,
 *   brokerHost: string,
 *   trustedHostMatch: boolean,
 *   hostPinned: boolean
 * }}
 */
function parseEnrollUri(rawUri, options = {}) {
  const {
    trustedBrokerHosts = [],
    requirePinnedHost = false,
    allowInsecureLocalhost = false,
  } = options;

  let pathname = '';
  let searchParams;

  if (rawUri && typeof rawUri === 'object' && typeof rawUri.path === 'string') {
    const scheme = typeof rawUri.scheme === 'string' ? `${rawUri.scheme.toLowerCase()}:` : '';
    if (scheme && !ALLOWED_DEEP_LINK_SCHEMES.has(scheme)) {
      throw new UriValidationError(
        `Unsupported enrollment URI scheme "${scheme}"`,
        'UNSUPPORTED_SCHEME',
      );
    }
    const rawPath = rawUri.path;
    const rawQuery = typeof rawUri.query === 'string' ? rawUri.query : '';
    if (CONTROL_CHARS_RE.test(rawPath) || CONTROL_CHARS_RE.test(rawQuery)) {
      throw new UriValidationError(
        'Enrollment URI contains forbidden control characters',
        'INVALID_URI',
      );
    }
    pathname = rawPath;
    searchParams = new URLSearchParams(rawQuery);
  } else if (typeof rawUri === 'string') {
    if (CONTROL_CHARS_RE.test(rawUri)) {
      throw new UriValidationError(
        'Enrollment URI contains forbidden control characters',
        'INVALID_URI',
      );
    }
    const trimmed = rawUri.trim();
    if (!trimmed) {
      throw new UriValidationError('Enrollment URI must not be empty', 'INVALID_URI');
    }

    if (trimmed.startsWith('/')) {
      let parsed;
      try {
        parsed = new URL(trimmed, `antigravity://${DEFAULT_EXTENSION_AUTHORITY}`);
      } catch {
        throw new UriValidationError('Malformed enrollment path URI', 'INVALID_URI');
      }
      pathname = parsed.pathname;
      searchParams = parsed.searchParams;
    } else {
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new UriValidationError('Malformed enrollment URI', 'INVALID_URI');
      }
      if (!ALLOWED_DEEP_LINK_SCHEMES.has(parsed.protocol.toLowerCase())) {
        throw new UriValidationError(
          `Unsupported enrollment URI scheme "${parsed.protocol}"`,
          'UNSUPPORTED_SCHEME',
        );
      }
      if (parsed.username !== '' || parsed.password !== '') {
        throw new UriValidationError(
          'Enrollment URI must not contain embedded credentials',
          'EMBEDDED_CREDENTIALS_FORBIDDEN',
        );
      }
      pathname = parsed.pathname;
      searchParams = parsed.searchParams;
    }
  } else {
    throw new UriValidationError('Enrollment URI must be a string or URI object', 'INVALID_URI');
  }

  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  if (normalizedPath !== '/enroll') {
    throw new UriValidationError(
      `Unsupported enrollment URI path "${pathname}" (expected "/enroll")`,
      'UNSUPPORTED_PATH',
    );
  }

  const code = (searchParams.get('code') || '').trim();
  if (!ENROLL_CODE_RE.test(code)) {
    throw new UriValidationError(
      'Enrollment code is missing or invalid (expected 8-256 alphanumeric, "_", or "-" characters)',
      'INVALID_ENROLLMENT_CODE',
    );
  }

  const rawBroker = searchParams.get('broker') || searchParams.get('brokerUrl') || '';
  if (!rawBroker.trim()) {
    throw new UriValidationError('Enrollment URI is missing required "broker" parameter', 'MISSING_BROKER_URL');
  }
  const broker = validateEndpointUrl(rawBroker, 'broker', { allowInsecureLocalhost });

  const rawGateway = searchParams.get('gateway') || searchParams.get('gatewayUrl') || '';
  const gateway = rawGateway.trim()
    ? validateEndpointUrl(rawGateway, 'gateway', { allowInsecureLocalhost })
    : null;
  const gatewayUrl = gateway ? gateway.url : null;

  const rawControlPlane =
    searchParams.get('controlPlane') || searchParams.get('controlPlaneUrl') || '';
  const controlPlane = rawControlPlane.trim()
    ? validateEndpointUrl(rawControlPlane, 'controlPlane', { allowInsecureLocalhost })
    : null;
  const controlPlaneUrl = controlPlane ? controlPlane.url : null;

  const cleanedTrustedHosts = normalizeTrustedBrokerHosts(trustedBrokerHosts);
  const hostPinned = cleanedTrustedHosts.length > 0;

  if (requirePinnedHost === true && !hostPinned) {
    throw new UriValidationError(
      'Enrollment URI blocked: agyConnect.requirePinnedHost is enabled, but agyConnect.trustedBrokerHosts is empty',
      'PINNED_HOST_REQUIRED',
    );
  }

  const trustedHostMatch = hostPinned
    ? isTrustedHost(broker.hostname, cleanedTrustedHosts)
    : false;

  if (hostPinned && !trustedHostMatch) {
    throw new UriValidationError(
      `Broker host "${broker.hostname}" is not in agyConnect.trustedBrokerHosts`,
      'UNTRUSTED_BROKER_HOST',
    );
  }

  if (hostPinned && gateway && !isTrustedHost(gateway.hostname, cleanedTrustedHosts)) {
    throw new UriValidationError(
      `Gateway host "${gateway.hostname}" is not in agyConnect.trustedBrokerHosts`,
      'UNTRUSTED_GATEWAY_HOST',
    );
  }

  if (hostPinned && controlPlane && !isTrustedHost(controlPlane.hostname, cleanedTrustedHosts)) {
    throw new UriValidationError(
      `Control plane host "${controlPlane.hostname}" is not in agyConnect.trustedBrokerHosts`,
      'UNTRUSTED_CONTROL_PLANE_HOST',
    );
  }

  return {
    code,
    brokerUrl: broker.url,
    gatewayUrl,
    controlPlaneUrl,
    brokerHost: broker.hostname,
    trustedHostMatch,
    hostPinned,
  };
}

module.exports = {
  DEFAULT_EXTENSION_AUTHORITY,
  LEGACY_EXTENSION_AUTHORITY,
  ALLOWED_DEEP_LINK_SCHEMES,
  ENROLL_CODE_RE,
  UriValidationError,
  normalizeTrustedBrokerHosts,
  isDeepLinkEnrollInput,
  isTrustedHost,
  validateEndpointUrl,
  validateTrustedExternalUrl,
  parseEnrollUri,
};
