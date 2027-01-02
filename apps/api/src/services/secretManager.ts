import {
  isPlaceholderSecret,
  sanitizeSecretValue,
  type AppConfig,
} from '../config.js';
import type { FetchImpl } from './litellmClient.js';

export { isPlaceholderSecret, sanitizeSecretValue };

const SECRET_MANAGER_BASE_URL = 'https://secretmanager.googleapis.com/v1';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const GCE_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const GCE_METADATA_PROJECT_URL =
  'http://metadata.google.internal/computeMetadata/v1/project/project-id';

const METADATA_TIMEOUT_MS = 2_500;
const API_TIMEOUT_MS = 10_000;
export const SECRET_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute TTL cache
export const MAX_SECRET_CACHE_ENTRIES = 256;

const DEFAULT_ALLOWED_ENV_NAMES: ReadonlySet<string> = new Set([
  'OIDC_CLIENT_SECRET',
  'ENTRA_CLIENT_SECRET',
  'OKTA_API_TOKEN',
]);
const DEFAULT_ALLOWED_ENV_PREFIXES: readonly string[] = [
  'AGY_IDP_',
  'AGY_OIDC_CLIENT_SECRET_',
];
const SAFE_ENV_PREFIX_RE = /^[A-Z][A-Z0-9_]{1,63}_$/;
const ANY_ENV_SECRET_REF_RE = /^(?:env:)?([A-Z][A-Z0-9_]{1,127})$/;

export const DEFAULT_ALLOWED_SECRET_PREFIXES: readonly string[] = [
  'agy-oidc-',
  'agy-idp-',
];
const SAFE_SECRET_PREFIX_RE = /^[a-z][a-z0-9_-]{1,63}-$/;
const SAFE_GCP_FULL_SECRET_REF_RE =
  /^(?:(?:gcp-secret|sm):)?projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/secrets\/([a-zA-Z0-9_-]{1,255})(?:\/versions\/(latest|[0-9]+))?$/;
const SAFE_SHORT_SECRET_ID_RE =
  /^(?:(?:gcp-secret|sm):)?([a-zA-Z0-9_-]{1,255})$/;

function isAllowedEnvVarName(varName: string, extraPrefixes?: readonly string[]): boolean {
  if (DEFAULT_ALLOWED_ENV_NAMES.has(varName)) {
    return true;
  }
  if (DEFAULT_ALLOWED_ENV_PREFIXES.some((prefix) => varName.startsWith(prefix) && varName.length > prefix.length)) {
    return true;
  }
  if (extraPrefixes && extraPrefixes.length > 0) {
    return extraPrefixes.some(
      (prefix) =>
        SAFE_ENV_PREFIX_RE.test(prefix) &&
        varName.startsWith(prefix) &&
        varName.length > prefix.length,
    );
  }
  return false;
}

function getEffectiveSecretPrefixes(allowedPrefixes?: readonly string[]): readonly string[] {
  if (!allowedPrefixes || allowedPrefixes.length === 0) {
    return DEFAULT_ALLOWED_SECRET_PREFIXES;
  }
  return allowedPrefixes
    .map((p) => p.trim())
    .filter((p) => SAFE_SECRET_PREFIX_RE.test(p));
}

function setBoundedSecretCache(key: string, value: string, expiresAtMs: number, nowMs: number): void {
  if (secretValueCache.has(key)) {
    secretValueCache.delete(key);
  } else if (secretValueCache.size >= MAX_SECRET_CACHE_ENTRIES) {
    for (const [existingKey, entry] of secretValueCache) {
      if (entry.expiresAtMs <= nowMs) {
        secretValueCache.delete(existingKey);
      }
      if (secretValueCache.size < MAX_SECRET_CACHE_ENTRIES) {
        break;
      }
    }
    while (secretValueCache.size >= MAX_SECRET_CACHE_ENTRIES) {
      const oldestKey = secretValueCache.keys().next().value;
      if (oldestKey === undefined) break;
      secretValueCache.delete(oldestKey);
    }
  }
  secretValueCache.set(key, { value, expiresAtMs });
}

export interface ResolvedSecretResult {
  secret: string;
  source: 'env' | 'gcp_secret_manager' | 'fallback_global' | 'none';
  ref: string | null;
  resolvedFromRef: boolean;
  error?: string;
}

export interface ResolveSecretOptions {
  fetchImpl?: FetchImpl;
  metadataTokenFetcher?: (scope?: string) => Promise<string>;
  projectIdFetcher?: () => Promise<string | null>;
  gcpProjectId?: string | null;
  /** Pins full `projects/<project>/secrets/...` refs to this deployment GCP project ID. */
  expectedProjectId?: string | null;
  /** Optional override for allowed GCP Secret Manager secret-name prefixes (default: `agy-oidc-`, `agy-idp-`). */
  allowedPrefixes?: readonly string[];
  /** Optional additional uppercase `PREFIX_` env-var prefixes permitted alongside the default IdP allowlist. */
  allowedEnvPrefixes?: readonly string[];
  /** When `false`, suppresses implicit fallback to `fallbackSecret` even when `secretRef` is blank. */
  isPrimary?: boolean;
  now?: () => number;
  nodeEnv?: string;
  allowGlobalFallback?: boolean;
}

const secretValueCache = new Map<string, { value: string; expiresAtMs: number }>();
let cachedMetadataProjectId: { value: string; expiresAtMs: number } | null = null;

/**
 * Clears the in-memory 5-minute Secret Manager and project ID caches (for deterministic tests).
 */
export function clearSecretManagerCache(): void {
  secretValueCache.clear();
  cachedMetadataProjectId = null;
}

async function fetchGcpSecretManagerAccessToken(
  options: ResolveSecretOptions,
): Promise<string> {
  if (options.metadataTokenFetcher) {
    const token = (await options.metadataTokenFetcher(CLOUD_PLATFORM_SCOPE)).trim();
    if (!token) {
      throw new Error('Metadata token fetcher returned an empty Secret Manager token');
    }
    return token;
  }
  const hasCustomFetch = Boolean(options.fetchImpl);
  if (!hasCustomFetch && options.nodeEnv === 'test') {
    throw new Error('GCE metadata server is unavailable in local test environment');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenUrl = `${GCE_METADATA_TOKEN_URL}?scopes=${encodeURIComponent(CLOUD_PLATFORM_SCOPE)}`;
  const res = await fetchImpl(tokenUrl, {
    method: 'GET',
    headers: { 'Metadata-Flavor': 'Google' },
    redirect: 'error',
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`GCE metadata token endpoint returned HTTP ${res.status}`);
  }
  const payload = (await res.json()) as { access_token?: string };
  const token = payload.access_token?.trim();
  if (!token) {
    throw new Error('GCE metadata token response missing access_token');
  }
  return token;
}

async function resolveGcpProjectId(
  options: ResolveSecretOptions,
  nowMs: number,
): Promise<string | null> {
  const explicit =
    options.gcpProjectId?.trim() ||
    process.env.GCP_PROJECT_ID?.trim() ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    '';
  if (explicit) {
    return explicit;
  }
  if (options.projectIdFetcher) {
    const fetched = (await options.projectIdFetcher())?.trim() ?? '';
    return fetched || null;
  }
  if (cachedMetadataProjectId && cachedMetadataProjectId.expiresAtMs > nowMs) {
    return cachedMetadataProjectId.value;
  }
  const hasCustomFetch = Boolean(options.fetchImpl);
  if (!hasCustomFetch && options.nodeEnv === 'test') {
    return null;
  }
  try {
    const fetchImpl = options.fetchImpl ?? fetch;
    const res = await fetchImpl(GCE_METADATA_PROJECT_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      redirect: 'error',
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    if (!text) return null;
    cachedMetadataProjectId = {
      value: text,
      expiresAtMs: nowMs + SECRET_CACHE_TTL_MS,
    };
    return text;
  } catch {
    return null;
  }
}

/**
 * Live Secret Manager & environment secret resolver with 5-minute TTL cache and placeholder filtering.
 *
 * Supported `secretRef` formats:
 * - `env:VAR_NAME` or `VAR_NAME` -> reads `process.env[VAR_NAME]`
 * - `projects/<project>/secrets/<name>[/versions/<ver|latest>]` -> live GCP Secret Manager read
 * - `agy-oidc-*` or `agy-idp-*` -> resolves current GCP project ID and reads `:latest`
 *   from GCP Secret Manager (so adding new IdP secrets requires zero Cloud Run revision rolls!)
 *
 * Any value matching placeholder patterns (`placeholder-oidc-client-secret-replace-me`,
 * `placeholder-*`, `placeholder_*`) is treated as unset (`''`).
 * Falls back gracefully outside GCP when Secret Manager or GCE metadata is unreachable.
 */
export async function resolveSecretRef(
  secretRef: string | null | undefined,
  fallbackSecret = '',
  options: ResolveSecretOptions = {},
): Promise<ResolvedSecretResult> {
  const ref = (secretRef ?? '').trim();
  const fallback = sanitizeSecretValue(fallbackSecret);
  const allowGlobalFallback =
    options.allowGlobalFallback !== undefined
      ? options.allowGlobalFallback
      : !ref && options.isPrimary !== false;

  const fallbackOrNone = (error?: string): ResolvedSecretResult => {
    if (allowGlobalFallback && fallback) {
      return {
        secret: fallback,
        source: 'fallback_global',
        ref: ref || null,
        resolvedFromRef: false,
        ...(error ? { error } : {}),
      };
    }
    return {
      secret: '',
      source: 'none',
      ref: ref || null,
      resolvedFromRef: false,
      ...(error ? { error } : {}),
    };
  };

  if (!ref) {
    return fallbackOrNone();
  }

  if (ref.includes('..') || /[\r\n\0]/.test(ref)) {
    return {
      secret: '',
      source: 'none',
      ref,
      resolvedFromRef: false,
      error: `Secret reference '${ref}' contains disallowed path traversal or control characters`,
    };
  }

  // 1. Environment variable reference (strictly allowlisted IdP secret names/prefixes only)
  const envMatch = ref.length <= 132 ? ANY_ENV_SECRET_REF_RE.exec(ref) : null;
  if (envMatch) {
    const varName = envMatch[1];
    if (!isAllowedEnvVarName(varName, options.allowedEnvPrefixes)) {
      return {
        secret: '',
        source: 'none',
        ref,
        resolvedFromRef: false,
        error: `Environment variable reference '${ref}' is disallowed; only allowlisted IdP secret variables (OIDC_CLIENT_SECRET, ENTRA_CLIENT_SECRET, OKTA_API_TOKEN, AGY_IDP_*, AGY_OIDC_CLIENT_SECRET_*) are permitted`,
      };
    }
    const rawEnvVal = process.env[varName]?.trim() ?? '';
    const sanitized = sanitizeSecretValue(rawEnvVal);
    if (sanitized) {
      return {
        secret: sanitized,
        source: 'env',
        ref,
        resolvedFromRef: true,
      };
    }
    const errMsg = rawEnvVal && isPlaceholderSecret(rawEnvVal)
      ? `Environment variable '${varName}' referenced by '${ref}' still contains a placeholder value`
      : `Environment variable '${varName}' referenced by '${ref}' is not set`;
    return fallbackOrNone(errMsg);
  }

  // 2. Full GCP Secret Manager path or short allowlisted secret ID
  const nowMs = (options.now ?? (() => Date.now()))();
  const allowedPrefixes = getEffectiveSecretPrefixes(options.allowedPrefixes);
  const expectedProjectId =
    options.expectedProjectId?.trim() ||
    options.gcpProjectId?.trim() ||
    process.env.GCP_PROJECT_ID?.trim() ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    '';
  let normalizedPath: string | null = null;

  const fullMatch = SAFE_GCP_FULL_SECRET_REF_RE.exec(ref);
  if (fullMatch) {
    const project = fullMatch[1];
    const secretName = fullMatch[2];
    const version = fullMatch[3] || 'latest';
    if (expectedProjectId && project !== expectedProjectId) {
      return {
        secret: '',
        source: 'none',
        ref,
        resolvedFromRef: false,
        error: `Cross-project Secret Manager reference '${ref}' is disallowed (expected project '${expectedProjectId}', got '${project}')`,
      };
    }
    if (
      !allowedPrefixes.some(
        (prefix) => secretName.startsWith(prefix) && secretName.length > prefix.length,
      )
    ) {
      return {
        secret: '',
        source: 'none',
        ref,
        resolvedFromRef: false,
        error: `Secret Manager secret '${secretName}' is disallowed; secret name must start with one of: ${allowedPrefixes.join(', ')}`,
      };
    }
    normalizedPath = `projects/${project}/secrets/${secretName}/versions/${version}`;
  } else {
    const shortMatch = SAFE_SHORT_SECRET_ID_RE.exec(ref);
    if (shortMatch) {
      const secretName = shortMatch[1];
      if (
        !allowedPrefixes.some(
          (prefix) => secretName.startsWith(prefix) && secretName.length > prefix.length,
        )
      ) {
        return {
          secret: '',
          source: 'none',
          ref,
          resolvedFromRef: false,
          error: `Secret Manager secret '${secretName}' is disallowed; secret name must start with one of: ${allowedPrefixes.join(', ')}`,
        };
      }
      const projectId = expectedProjectId || (await resolveGcpProjectId(options, nowMs));
      if (!projectId) {
        return fallbackOrNone(
          `Cannot resolve GCP project ID for Secret Manager secret '${secretName}' outside GCP (set GCP_PROJECT_ID or use full projects/<project>/secrets/${secretName}/versions/latest path)`,
        );
      }
      normalizedPath = `projects/${projectId}/secrets/${secretName}/versions/latest`;
    }
  }

  if (normalizedPath) {
    const cached = secretValueCache.get(normalizedPath);
    if (cached && cached.expiresAtMs > nowMs) {
      return {
        secret: cached.value,
        source: 'gcp_secret_manager',
        ref,
        resolvedFromRef: true,
      };
    }

    try {
      const token = await fetchGcpSecretManagerAccessToken(options);
      const fetchImpl = options.fetchImpl ?? fetch;
      const accessUrl = `${SECRET_MANAGER_BASE_URL}/${normalizedPath}:access`;
      const res = await fetchImpl(accessUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Secret Manager returned HTTP ${res.status}`);
      }
      const body = (await res.json()) as { payload?: { data?: string } };
      const encoded = body.payload?.data?.trim();
      if (!encoded) {
        throw new Error('Secret Manager response missing payload.data');
      }
      const rawDecoded = Buffer.from(encoded, 'base64').toString('utf8').trim();
      const sanitized = sanitizeSecretValue(rawDecoded);
      if (!sanitized) {
        throw new Error(
          rawDecoded && isPlaceholderSecret(rawDecoded)
            ? 'Secret Manager payload contains an unreplaced placeholder value'
            : 'Secret Manager payload decoded to an empty string',
        );
      }
      setBoundedSecretCache(normalizedPath, sanitized, nowMs + SECRET_CACHE_TTL_MS, nowMs);
      return {
        secret: sanitized,
        source: 'gcp_secret_manager',
        ref,
        resolvedFromRef: true,
      };
    } catch (err) {
      const errMsg = `Failed to access GCP Secret Manager '${normalizedPath}': ${
        err instanceof Error ? err.message : 'unknown error'
      }`;
      return fallbackOrNone(errMsg);
    }
  }

  return {
    secret: '',
    source: 'none',
    ref,
    resolvedFromRef: false,
    error: `Unsupported clientSecretRef format '${ref}'`,
  };
}

/**
 * Convenience helper resolving a per-source OIDC/IdP `clientSecretRef` with fallback to
 * sanitized `config.oidcClientSecret`.
 */
export async function resolveIdpSourceClientSecret(
  clientSecretRef: string | null | undefined,
  config: Pick<AppConfig, 'oidcClientSecret' | 'nodeEnv'>,
  options: Omit<ResolveSecretOptions, 'nodeEnv'> = {},
): Promise<ResolvedSecretResult> {
  return resolveSecretRef(clientSecretRef, config.oidcClientSecret, {
    ...options,
    nodeEnv: config.nodeEnv,
  });
}
