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

/**
 * LiteLLM OSS Virtual Key Client.
 * - In GCP / Docker mode (`LITELLM_INTERNAL_URL` set): proxies `/key/generate` & `/key/delete`
 *   to the internal LiteLLM OSS gateway with full Org/BU/Team/User metadata attached.
 * - When `LITELLM_IAM_AUDIENCE` is set: fetches and caches a GCP OIDC identity token from the
 *   metadata server and attaches `X-Serverless-Authorization: Bearer <idToken>` alongside
 *   `Authorization: Bearer <litellmMasterKey>` for Cloud Run IAM service-to-service auth.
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
      const token = (await this.metadataFetcher(audience)).trim();
      if (!token) {
        throw new Error('Metadata fetcher returned an empty OIDC identity token.');
      }
      return token;
    }

    const metadataUrl = `${GCP_METADATA_IDENTITY_BASE_URL}?audience=${encodeURIComponent(audience)}&format=full`;
    const res = await this.fetchImpl(metadataUrl, {
      method: 'GET',
      headers: {
        'Metadata-Flavor': 'Google',
      },
      signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(
        `GCP metadata server OIDC identity fetch failed (${res.status}): ${bodyText.slice(0, 200)}`,
      );
    }

    const token = (await res.text()).trim();
    if (!token) {
      throw new Error('GCP metadata server returned an empty OIDC identity token.');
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

  public async generateKey(input: GenerateVirtualKeyInput): Promise<GeneratedVirtualKey> {
    const expiresAt = new Date(Date.now() + input.durationSeconds * 1000).toISOString();

    if (this.isRemote) {
      const durationStr =
        input.durationSeconds >= 86_400
          ? `${Math.ceil(input.durationSeconds / 86_400)}d`
          : `${Math.ceil(input.durationSeconds / 3600)}h`;
      const headers = await this.buildRequestHeaders();

      const res = await this.fetchImpl(`${this.config.litellmInternalUrl}/key/generate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          user_id: input.user.userId,
          team_id: input.user.teamId,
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
        }),
        signal: AbortSignal.timeout(8_000),
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`LiteLLM /key/generate failed (${res.status}): ${bodyText.slice(0, 200)}`);
      }

      const payload = (await res.json()) as {
        key?: string;
        token?: string;
        expires?: string;
      };
      const rawKey = payload.key ?? '';
      if (!rawKey) {
        throw new Error('LiteLLM /key/generate returned empty key.');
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
    try {
      const headers = await this.buildRequestHeaders();
      await this.fetchImpl(`${this.config.litellmInternalUrl}/key/delete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ keys: [keyHash] }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Key is already marked revoked in Control Plane DB; log/reconcile on next sync.
    }
  }
}
