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

const SAFE_ENV_SECRET_REF_RE =
  /^(?:env:)?((?:AGY_IDP_|AGY_OIDC_|OIDC_CLIENT_SECRET|ENTRA_CLIENT_SECRET|OKTA_API_TOKEN)[A-Z0-9_]*)$/;
const ANY_ENV_SECRET_REF_RE = /^(?:env:)?([A-Z][A-Z0-9_]{1,127})$/;
const SAFE_GCP_FULL_SECRET_REF_RE =
  /^(?:(?:gcp-secret|sm):)?projects\/([a-zA-Z0-9._-]+)\/secrets\/([a-zA-Z0-9._-]+)(?:\/versions\/(latest|[0-9]+))?$/;
const SAFE_SHORT_IDP_SECRET_ID_RE =
  /^(?:(?:gcp-secret|sm):)?((?:agy-oidc-client-secret|agy-idp)-[a-zA-Z0-9._-]+)$/;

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
 * - `agy-oidc-client-secret-*` or `agy-idp-*` -> resolves current GCP project ID and reads `:latest`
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
  const allowGlobalFallback = options.allowGlobalFallback !== false;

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

  // 1. Environment variable reference (strictly allowlisted IdP secret prefixes only)
  const envMatch = ref.length <= 132 ? SAFE_ENV_SECRET_REF_RE.exec(ref) : null;
  if (envMatch) {
    const varName = envMatch[1];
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
  if (ANY_ENV_SECRET_REF_RE.test(ref)) {
    return {
      secret: '',
      source: 'none',
      ref,
      resolvedFromRef: false,
      error: `Environment variable reference '${ref}' is disallowed; only IdP secret prefixes (AGY_IDP_*, AGY_OIDC_*, OIDC_CLIENT_SECRET*, ENTRA_CLIENT_SECRET*, OKTA_API_TOKEN*) are permitted`,
    };
  }

  // 2. Full GCP Secret Manager path or short `agy-oidc-client-secret-*` / `agy-idp-*` secret ID
  const nowMs = (options.now ?? (() => Date.now()))();
  let normalizedPath: string | null = null;

  const fullMatch = SAFE_GCP_FULL_SECRET_REF_RE.exec(ref);
  if (fullMatch) {
    const project = fullMatch[1];
    const secretName = fullMatch[2];
    const version = fullMatch[3] || 'latest';
    normalizedPath = `projects/${project}/secrets/${secretName}/versions/${version}`;
  } else {
    const shortMatch = SAFE_SHORT_IDP_SECRET_ID_RE.exec(ref);
    if (shortMatch) {
      const secretName = shortMatch[1];
      const projectId = await resolveGcpProjectId(options, nowMs);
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
      secretValueCache.set(normalizedPath, {
        value: sanitized,
        expiresAtMs: nowMs + SECRET_CACHE_TTL_MS,
      });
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

  return fallbackOrNone(`Unsupported clientSecretRef format '${ref}'`);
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
