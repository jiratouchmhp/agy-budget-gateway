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

export interface InvokeNativeGenAiInput {
  modelId: string;
  apiKey: string;
  prompt: string;
  maxOutputTokens?: number;
  clientSurface?: string;
}

export interface InvokeNativeGenAiResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  responseText: string;
  modelVersion: string | null;
  usageMetadata: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
  };
  agyHeaders: Record<string, string>;
  errorMessage: string | null;
  rawBody: unknown;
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
          : input.durationSeconds >= 3_600
            ? `${Math.ceil(input.durationSeconds / 3_600)}h`
            : `${Math.max(1, Math.ceil(input.durationSeconds / 60))}m`;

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

  /**
   * Executes a real native Google GenAI `:generateContent` call through the live
   * LiteLLM Enterprise Gateway using the caller's virtual API key (plus Cloud Run IAM
   * OIDC `X-Serverless-Authorization` + `X-Goog-Api-Key` when `litellmIamAudience` is set).
   */
  public async invokeNativeGenAi(
    input: InvokeNativeGenAiInput,
  ): Promise<InvokeNativeGenAiResult> {
    if (!this.isRemote) {
      throw new LiteLlmUpstreamError(
        'Cannot invoke remote LiteLLM gateway when LITELLM_INTERNAL_URL is not configured.',
        503,
        'LITELLM_NOT_CONFIGURED',
      );
    }

    const endpointPath = `/v1beta/models/${encodeURIComponent(input.modelId)}:generateContent`;
    const url = `${this.config.litellmInternalUrl}${endpointPath}`;
    const requestPayload: Record<string, unknown> = {
      contents: [
        {
          role: 'user',
          parts: [{ text: input.prompt }],
        },
      ],
    };
    if (input.maxOutputTokens !== undefined && input.maxOutputTokens > 0) {
      requestPayload.generationConfig = { maxOutputTokens: Math.floor(input.maxOutputTokens) };
    }
    const bodyStr = JSON.stringify(requestPayload);

    const buildHeaders = async (): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (input.clientSurface) {
        headers['X-AGY-Client-Surface'] = input.clientSurface;
      }
      const serverlessAuth = await this.getServerlessAuthHeader();
      if (serverlessAuth) {
        headers['X-Serverless-Authorization'] = serverlessAuth;
        headers['X-Goog-Api-Key'] = input.apiKey;
        headers.Authorization = `Bearer ${input.apiKey}`;
      } else {
        headers.Authorization = `Bearer ${input.apiKey}`;
      }
      return headers;
    };

    const startedMs = this.now();
    const execute = async (): Promise<Response> => {
      const headers = await buildHeaders();
      try {
        return await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(60_000),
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

    let res = await execute();
    if (
      (res.status === 401 || res.status === 403) &&
      this.config.litellmIamAudience.trim().length > 0
    ) {
      const peekText = await res.clone().text().catch(() => '');
      // Retry once only if IAM rejected the OIDC token (not a virtual key/model policy 403)
      if (!peekText.includes('disabled by enterprise policy')) {
        await res.text().catch(() => '');
        this.invalidateCachedIdToken();
        res = await execute();
      }
    }

    const latencyMs = Math.max(1, Math.round(this.now() - startedMs));

    const agyHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      if (key.toLowerCase().startsWith('x-agy-')) {
        const canonical = key
          .split('-')
          .map((seg, idx) =>
            idx === 0
              ? 'X'
              : seg.toLowerCase() === 'agy'
                ? 'AGY'
                : seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase(),
          )
          .join('-');
        agyHeaders[canonical] = value;
      }
    });

    const rawText = await res.text().catch(() => '');
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { rawText };
      }
    }
    const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;

    // Extract generated text from native Google GenAI candidates[*].content.parts[*].text
    const textChunks: string[] = [];
    if (Array.isArray(obj.candidates)) {
      for (const cand of obj.candidates as Array<Record<string, unknown>>) {
        const content = cand?.content as Record<string, unknown> | undefined;
        const parts = content?.parts as Array<Record<string, unknown>> | undefined;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
          if (part?.thought === true) continue;
          if (typeof part?.text === 'string' && part.text.length > 0) {
            textChunks.push(part.text);
          }
        }
      }
    }
    const responseText = textChunks.join('');

    const usageObj = (obj.usageMetadata ?? obj.usage_metadata ?? {}) as Record<string, unknown>;
    const toSafeInt = (v: unknown): number => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    const usageMetadata = {
      inputTokens: toSafeInt(usageObj.promptTokenCount ?? usageObj.prompt_token_count),
      cachedInputTokens: toSafeInt(
        usageObj.cachedContentTokenCount ?? usageObj.cached_content_token_count,
      ),
      outputTokens: toSafeInt(usageObj.candidatesTokenCount ?? usageObj.candidates_token_count),
      thinkingTokens: toSafeInt(usageObj.thoughtsTokenCount ?? usageObj.thoughts_token_count),
    };

    const modelVersion =
      typeof obj.modelVersion === 'string' && obj.modelVersion.trim().length > 0
        ? obj.modelVersion.trim()
        : null;

    let errorMessage: string | null = null;
    if (!res.ok) {
      const nestedErr =
        obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : null;
      const detailVal = obj.detail;
      errorMessage =
        (nestedErr && typeof nestedErr.message === 'string' ? nestedErr.message : null) ||
        (typeof detailVal === 'string' ? detailVal : null) ||
        (detailVal && typeof detailVal === 'object' && typeof (detailVal as Record<string, unknown>).message === 'string'
          ? String((detailVal as Record<string, unknown>).message)
          : null) ||
        (typeof obj.error === 'string' ? obj.error : null) ||
        (typeof obj.message === 'string' ? obj.message : null) ||
        rawText.slice(0, 300) ||
        `Gateway returned HTTP ${res.status}`;
    }

    return {
      ok: res.ok,
      httpStatus: res.status,
      latencyMs,
      responseText,
      modelVersion,
      usageMetadata,
      agyHeaders,
      errorMessage,
      rawBody: parsed,
    };
  }
}
