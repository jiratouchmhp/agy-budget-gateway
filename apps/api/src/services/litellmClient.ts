import crypto from 'node:crypto';
import type { AuthPhase, User } from '@agy/shared';
import type { AppConfig } from '../config.js';

export interface GenerateVirtualKeyInput {
  user: User;
  alias: string;
  authPhase: AuthPhase;
  durationSeconds: number;
}

export interface GeneratedVirtualKey {
  apiKey: string;
  keyPrefix: string;
  keyHash: string;
  expiresAt: string;
  source: 'litellm' | 'local';
}

export class LiteLlmUpstreamError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 502, code = 'LITELLM_UPSTREAM_ERROR') {
    super(message);
    this.name = 'LiteLlmUpstreamError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function hashVirtualKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey.trim()).digest('hex');
}

export function makeKeyPrefix(rawKey: string): string {
  if (rawKey.length <= 16) return `${rawKey.slice(0, 6)}...`;
  return `${rawKey.slice(0, 14)}...${rawKey.slice(-4)}`;
}

const GCP_METADATA_IDENTITY_BASE_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const ID_TOKEN_CACHE_TTL_MS = 45 * 60 * 1000; // 45 minutes (2700s)
const METADATA_FETCH_TIMEOUT_MS = 5_000;

export type FetchImpl = typeof fetch;

export interface LiteLlmClientOptions {
  fetchImpl?: FetchImpl;
  metadataFetcher?: (audience: string) => Promise<string>;
  now?: () => number;
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    err.message.toLowerCase().includes('timed out') ||
    err.message.toLowerCase().includes('aborted')
  );
}

/**
 * LiteLLM OSS Virtual Key Client.
 * - In GCP / Docker mode (`LITELLM_INTERNAL_URL` set): proxies `/key/generate` & `/key/delete`
 *   to the internal LiteLLM OSS gateway with full Org/BU/Team/User metadata attached.
 * - When `LITELLM_IAM_AUDIENCE` is set: fetches and caches a GCP OIDC identity token from the
 *   metadata server and attaches `X-Serverless-Authorization: Bearer <idToken>` alongside
 *   `Authorization: Bearer <litellmMasterKey>` for Cloud Run IAM service-to-service auth.
 *   Automatically invalidates and refreshes the cached ID token once on early 401/403 responses.
 * - In Local Dev mode (`LITELLM_INTERNAL_URL` unset): mints cryptographically random
 *   `sk-agy-...` keys and hashes them with SHA-256 for persistence in `issued_keys`.
 */
export class LiteLlmClient {
  private readonly fetchImpl: FetchImpl;
  private readonly metadataFetcher?: (audience: string) => Promise<string>;
  private readonly now: () => number;
  private cachedIdToken: { token: string; audience: string; expiresAtMs: number } | null = null;
  private inflightIdToken: Promise<string> | null = null;

  constructor(
    private readonly config: AppConfig,
    options: LiteLlmClientOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.metadataFetcher = options.metadataFetcher;
    this.now = options.now ?? (() => Date.now());
  }

  public get isRemote(): boolean {
    return this.config.litellmInternalUrl.length > 0;
  }

  public invalidateCachedIdToken(): void {
    this.cachedIdToken = null;
  }

  /**
   * Returns `Bearer <idToken>` for Cloud Run IAM authentication when `litellmIamAudience` is set,
   * caching the token in memory for 45 minutes (2700s) and refreshing automatically before expiry.
   */
  public async getServerlessAuthHeader(): Promise<string | undefined> {
    const audience = this.config.litellmIamAudience.trim();
    if (!audience) {
      return undefined;
    }

    const nowMs = this.now();
    if (
      this.cachedIdToken &&
      this.cachedIdToken.audience === audience &&
      nowMs < this.cachedIdToken.expiresAtMs
    ) {
      return `Bearer ${this.cachedIdToken.token}`;
    }

    if (!this.inflightIdToken) {
      this.inflightIdToken = this.fetchOidcIdentityToken(audience)
        .then((token) => {
          this.cachedIdToken = {
            token,
            audience,
            expiresAtMs: this.now() + ID_TOKEN_CACHE_TTL_MS,
          };
          return token;
        })
        .finally(() => {
          this.inflightIdToken = null;
        });
    }

    const token = await this.inflightIdToken;
    return `Bearer ${token}`;
  }

  private async fetchOidcIdentityToken(audience: string): Promise<string> {
    if (this.metadataFetcher) {
      try {
        const token = (await this.metadataFetcher(audience)).trim();
        if (!token) {
          throw new LiteLlmUpstreamError(
            'Metadata fetcher returned an empty OIDC identity token.',
            502,
            'METADATA_AUTH_ERROR',
          );
        }
        return token;
      } catch (err) {
        if (err instanceof LiteLlmUpstreamError) throw err;
        throw new LiteLlmUpstreamError(
          `Metadata fetcher failed: ${err instanceof Error ? err.message : String(err)}`,
          isTimeoutError(err) ? 504 : 502,
          isTimeoutError(err) ? 'METADATA_TIMEOUT' : 'METADATA_AUTH_ERROR',
        );
      }
    }

    const metadataUrl = `${GCP_METADATA_IDENTITY_BASE_URL}?audience=${encodeURIComponent(audience)}&format=full`;
    let res: Response;
    try {
      res = await this.fetchImpl(metadataUrl, {
        method: 'GET',
        headers: {
          'Metadata-Flavor': 'Google',
        },
        signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new LiteLlmUpstreamError(
        `GCP metadata server OIDC identity fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        isTimeoutError(err) ? 504 : 502,
        isTimeoutError(err) ? 'METADATA_TIMEOUT' : 'METADATA_AUTH_ERROR',
      );
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new LiteLlmUpstreamError(
        `GCP metadata server OIDC identity fetch failed (${res.status}): ${bodyText.slice(0, 200)}`,
        502,
        'METADATA_AUTH_ERROR',
      );
    }

    const token = (await res.text()).trim();
    if (!token) {
      throw new LiteLlmUpstreamError(
        'GCP metadata server returned an empty OIDC identity token.',
        502,
        'METADATA_AUTH_ERROR',
      );
    }
    return token;
  }

  private async buildRequestHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.config.litellmMasterKey}`,
    };
    const serverlessAuth = await this.getServerlessAuthHeader();
    if (serverlessAuth) {
      headers['X-Serverless-Authorization'] = serverlessAuth;
    }
    return headers;
  }

  private async postLiteLlm(
    endpointPath: string,
    payload: unknown,
    timeoutMs: number,
  ): Promise<Response> {
    const url = `${this.config.litellmInternalUrl}${endpointPath}`;
    const body = JSON.stringify(payload);

    const execute = async (): Promise<Response> => {
      const headers = await this.buildRequestHeaders();
      try {
        return await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err instanceof LiteLlmUpstreamError) throw err;
        const timedOut = isTimeoutError(err);
        throw new LiteLlmUpstreamError(
          `LiteLLM ${endpointPath} ${timedOut ? 'timed out' : 'request failed'}: ${err instanceof Error ? err.message : String(err)}`,
          timedOut ? 504 : 502,
          timedOut ? 'LITELLM_TIMEOUT' : 'LITELLM_UNREACHABLE',
        );
      }
    };

    const firstRes = await execute();
    if (
      (firstRes.status === 401 || firstRes.status === 403) &&
      this.config.litellmIamAudience.trim().length > 0
    ) {
      // Drain body before retrying with a freshly minted Cloud Run OIDC ID token
      await firstRes.text().catch(() => '');
      this.invalidateCachedIdToken();
      return execute();
    }

    return firstRes;
  }

  public async generateKey(input: GenerateVirtualKeyInput): Promise<GeneratedVirtualKey> {
    const expiresAt = new Date(Date.now() + input.durationSeconds * 1000).toISOString();

    if (this.isRemote) {
      const durationStr =
        input.durationSeconds >= 86_400
          ? `${Math.ceil(input.durationSeconds / 86_400)}d`
          : `${Math.ceil(input.durationSeconds / 3600)}h`;

      // Note: Intentionally omit top-level `team_id` so Postgres-backed LiteLLM does not
      // reject issuance with HTTP 400 ("Team doesn't exist in db"); `gateway/callbacks.py`
      // reads org_id/bu_id/team_id/user_id/user_email directly from `metadata`.
      const res = await this.postLiteLlm(
        '/key/generate',
        {
          user_id: input.user.userId,
          key_alias: input.alias,
          duration: durationStr,
          metadata: {
            org_id: input.user.orgId,
            bu_id: input.user.buId,
            team_id: input.user.teamId,
            user_id: input.user.userId,
            user_email: input.user.email,
            auth_phase: input.authPhase,
          },
        },
        8_000,
      );

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new LiteLlmUpstreamError(
          `LiteLLM /key/generate failed (${res.status}): ${bodyText.slice(0, 200)}`,
          502,
          'LITELLM_KEY_GENERATE_FAILED',
        );
      }

      const payload = (await res.json()) as {
        key?: string;
        token?: string;
        expires?: string;
      };
      const rawKey = payload.key ?? '';
      if (!rawKey) {
        throw new LiteLlmUpstreamError(
          'LiteLLM /key/generate returned empty key.',
          502,
          'LITELLM_EMPTY_KEY',
        );
      }
      const keyHash = payload.token || hashVirtualKey(rawKey);
      return {
        apiKey: rawKey,
        keyPrefix: makeKeyPrefix(rawKey),
        keyHash,
        expiresAt: payload.expires || expiresAt,
        source: 'litellm',
      };
    }

    const phaseTag = input.authPhase === 'phase2_broker' ? 'p2' : 'p1';
    const randomToken = crypto.randomBytes(24).toString('base64url');
    const apiKey = `sk-agy-${phaseTag}-${randomToken}`;
    return {
      apiKey,
      keyPrefix: makeKeyPrefix(apiKey),
      keyHash: hashVirtualKey(apiKey),
      expiresAt,
      source: 'local',
    };
  }

  public async deleteKey(keyHash: string): Promise<void> {
    if (!this.isRemote) {
      return;
    }
    const res = await this.postLiteLlm('/key/delete', { keys: [keyHash] }, 5_000);
    if (res.ok || res.status === 404) {
      return;
    }
    const bodyText = await res.text().catch(() => '');
    const msg = `LiteLLM /key/delete failed (${res.status}): ${bodyText.slice(0, 200)}`;
    console.error('[LiteLlmClient]', msg);
    throw new LiteLlmUpstreamError(msg, 502, 'LITELLM_KEY_DELETE_FAILED');
  }
}
