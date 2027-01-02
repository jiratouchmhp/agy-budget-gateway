import crypto from 'node:crypto';
import {
  resolveModelAlias,
  type AuthPhase,
  type GatewaySimulateDeclaredTool,
  type LiteLlmNativeSyncSummary,
  type ModelDetectedLimits,
  type ModelWireProtocol,
  type User,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';

export interface GenerateVirtualKeyInput {
  user: User;
  alias: string;
  /** `model_preflight` keys live for one check of a new model and are never listed. */
  authPhase: AuthPhase | 'model_preflight';
  durationSeconds: number;
  /** Optional synced LiteLLM native team_id (only attached after ensuring team exists in LiteLLM). */
  litellmTeamId?: string | null;
  /** Optional LiteLLM OSS native token-per-minute velocity cap. */
  tpmLimit?: number | null;
  /** Optional LiteLLM OSS native requests-per-minute velocity cap. */
  rpmLimit?: number | null;
  /** Optional LiteLLM OSS native concurrent request cap (enforced on Virtual Keys). */
  maxParallelRequests?: number | null;
  /** Optional LiteLLM OSS native hard USD spend ceiling for this Virtual Key. */
  maxBudgetUsd?: number | null;
  /** Optional LiteLLM OSS model allowlist restricting which models this key may call. */
  models?: readonly string[] | null;
}

export interface SyncLiteLlmTeamInput {
  teamId: string;
  teamAlias: string;
  orgId: string;
  buId: string;
  costCenter?: string | null;
  tpmLimit?: number | null;
  rpmLimit?: number | null;
  maxParallelRequests?: number | null;
}

export interface UpdateVirtualKeyLimitsInput {
  keyHash: string;
  litellmTeamId?: string | null;
  tpmLimit?: number | null;
  rpmLimit?: number | null;
  maxParallelRequests?: number | null;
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
  declaredTools?: GatewaySimulateDeclaredTool[];
  clientSurface?: string;
  extraHeaders?: Record<string, string>;
}

export interface InvokeModelProbeInput extends InvokeNativeGenAiInput {
  wireProtocol?: ModelWireProtocol;
}

export interface AgentTurnToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type AgentTurnMessage =
  | {
      role: 'system' | 'user';
      content: string;
    }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: AgentTurnToolCall[];
    }
  | {
      role: 'tool';
      tool_call_id: string;
      name?: string;
      content: string;
    };

export interface AgentTurnToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export type AgentTurnToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } };

export interface InvokeAgentTurnInput {
  modelId: string;
  apiKey: string;
  messages: AgentTurnMessage[];
  tools?: AgentTurnToolDefinition[];
  toolChoice?: AgentTurnToolChoice;
  temperature?: number;
  maxOutputTokens?: number;
  responseFormat?: { type: 'json_object' } | { type: 'text' } | Record<string, unknown>;
  /** Defaults to `'ops-eval-runner'`. */
  clientSurface?: string;
  /** Defaults to `'api'`. */
  workflow?: string;
  /** Attribution project header (`X-AGY-Project`), e.g. `eval:<runId>`. */
  project?: string;
  /** Attribution conversation header (`X-AGY-Conversation-Id`). */
  conversationId?: string;
  /** Optional per-turn timeout in ms (defaults to 45_000, clamped to 2_000..120_000). */
  timeoutMs?: number;
  /** Optional external AbortSignal composed with the per-turn timeout. */
  signal?: AbortSignal;
}

export interface InvokeAgentTurnResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  ttftMs: number | null;
  content: string;
  toolCalls: AgentTurnToolCall[];
  finishReason: string | null;
  modelVersion: string | null;
  servedModel: string | null;
  modelArmorVerdict: string | null;
  errorCode: string | null;
  blockCategory: string | null;
  traceId: string | null;
  requestId: string | null;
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

export interface LiteLlmDetailedModelInfo {
  modelName: string;
  litellmModelId: string | null;
  upstreamModel: string | null;
  apiBase: string | null;
  isDbModel: boolean;
}

/** One answer of the Gateway to `GET /v1/models`. */
export interface LiteLlmServedModels {
  ids: Set<string>;
  /** By model ID. A model is left out when the Gateway sends no limits for it. */
  limits: Map<string, ModelDetectedLimits>;
}

export interface LiteLlmRegisterModelPayload {
  model_name: string;
  litellm_params: Record<string, unknown>;
  model_info?: Record<string, unknown>;
}

export interface GatewayModelProbeRequest {
  litellmParams: Record<string, unknown>;
  wireProtocol: ModelWireProtocol;
  prompt?: string;
  maxOutputTokens?: number;
  verifyGenAiCompat?: boolean;
  verifyStreaming?: boolean;
  allowPrivateVpc?: boolean;
  allowedPrivateHosts?: string[];
}

export interface GatewayModelProbeResult {
  ok: boolean;
  routeNotFound?: boolean;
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
  errorCode: string | null;
  errorMessage: string | null;
  remediation: string | null;
  streamVerified?: boolean;
  genAiCompatVerified?: boolean;
  rawBody?: unknown;
}

export interface GatewaySecretCheckResult {
  ok: boolean;
  routeNotFound?: boolean;
  httpStatus: number;
  latencyMs: number;
  secretRef: string;
  resolvedVersion: string | null;
  byteLength: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  remediation: string | null;
}

export interface LiteLlmCreateCredentialInput {
  credentialName: string;
  credentialValues: Record<string, unknown>;
  credentialInfo?: Record<string, unknown>;
}

export interface LiteLlmCredentialOpResult {
  ok: boolean;
  credentialName: string;
  unsupported?: boolean;
  conflict?: boolean;
  error?: string;
}

export interface GatewayDbReadinessResult {
  storeModelInDb: boolean;
  dbConnected: boolean;
  detail?: string;
}

export interface LiteLlmPricingHint {
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m?: number | null;
  thinkingOutputUsdPer1m?: number | null;
  maxInputTokens?: number | null;
}

export type LiteLlmPricingHintsMap = Record<string, LiteLlmPricingHint>;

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
const PRICING_HINTS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const PRICING_HINTS_TIMEOUT_MS = 3_000;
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

function sanitizeLiteLlmErrorSnippet(raw: string, maxLen = 250): string {
  return raw
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/AIza[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/xai-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/("api_key"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
    .slice(0, maxLen);
}

function toSafeInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function parseServedModelLimits(item: Record<string, unknown>): ModelDetectedLimits | null {
  const toCount = (v: unknown) => (Number.isInteger(v) && Number(v) > 0 ? Number(v) : null);
  const toFlag = (v: unknown) => (typeof v === 'boolean' ? v : null);
  const limits: ModelDetectedLimits = {
    contextWindowTokens: toCount(item.context_window),
    maxOutputTokens: toCount(item.max_output_tokens),
    supportsImages: toFlag(item.supports_images),
    supportsTools: toFlag(item.supports_tools),
  };
  return Object.values(limits).some((v) => v !== null) ? limits : null;
}

function formatDeclaredToolWireName(tool: GatewaySimulateDeclaredTool): string {
  const cleanName = tool.name.trim().replace(/[^A-Za-z0-9_.-]/g, '_') || 'tool';
  const cleanServer = tool.mcpServer?.trim().replace(/[^A-Za-z0-9_.-]/g, '_');
  if (cleanServer && !cleanName.toLowerCase().startsWith('mcp__')) {
    return `mcp__${cleanServer}__${cleanName}`;
  }
  return cleanName;
}

function buildWireToolsForProbe(
  declaredTools: readonly GatewaySimulateDeclaredTool[] | undefined,
  wireProtocol: ModelWireProtocol,
): unknown[] | undefined {
  if (!declaredTools || declaredTools.length === 0) return undefined;
  if (wireProtocol === 'genai') {
    return [
      {
        functionDeclarations: declaredTools.map((tool) => ({
          name: formatDeclaredToolWireName(tool),
          description: `Declared tool ${tool.name.trim()}${tool.mcpServer ? ` (MCP server: ${tool.mcpServer.trim()})` : ''}`,
          parameters: {
            type: 'OBJECT',
            properties: {},
          },
        })),
      },
    ];
  }
  if (wireProtocol === 'anthropic') {
    return declaredTools.map((tool) => ({
      name: formatDeclaredToolWireName(tool),
      description: `Declared tool ${tool.name.trim()}${tool.mcpServer ? ` (MCP server: ${tool.mcpServer.trim()})` : ''}`,
      input_schema: {
        type: 'object',
        properties: {},
      },
    }));
  }
  return declaredTools.map((tool) => ({
    type: 'function',
    function: {
      name: formatDeclaredToolWireName(tool),
      description: `Declared tool ${tool.name.trim()}${tool.mcpServer ? ` (MCP server: ${tool.mcpServer.trim()})` : ''}`,
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  }));
}

function extractAgyHeaders(headers: Headers): Record<string, string> {
  const agyHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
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
  return agyHeaders;
}

function extractGatewayErrorMessage(
  obj: Record<string, unknown>,
  rawText: string,
  httpStatus: number,
): string {
  const nestedErr =
    obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : null;
  const detailVal = obj.detail;
  const detailObj =
    detailVal && typeof detailVal === 'object' ? (detailVal as Record<string, unknown>) : null;
  const detailNestedErr =
    detailObj?.error && typeof detailObj.error === 'object'
      ? (detailObj.error as Record<string, unknown>)
      : null;

  const rawMsg =
    (nestedErr && typeof nestedErr.message === 'string' ? nestedErr.message : null) ||
    (typeof detailVal === 'string' ? detailVal : null) ||
    (detailObj && typeof detailObj.message === 'string' ? detailObj.message : null) ||
    (detailNestedErr && typeof detailNestedErr.message === 'string'
      ? detailNestedErr.message
      : null) ||
    (typeof obj.error === 'string' ? obj.error : null) ||
    (typeof obj.message === 'string' ? obj.message : null) ||
    rawText.slice(0, 300) ||
    `Gateway returned HTTP ${httpStatus}`;

  return sanitizeLiteLlmErrorSnippet(rawMsg, 300);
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
  private cachedServedModels: { expiresAtMs: number; served: LiteLlmServedModels } | null = null;
  private cachedPricingHints: { expiresAtMs: number; hints: LiteLlmPricingHintsMap } | null = null;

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

  public invalidateServedModelsCache(): void {
    this.cachedServedModels = null;
  }

  public invalidatePricingHintsCache(): void {
    this.cachedPricingHints = null;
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

  private async getLiteLlm(endpointPath: string, timeoutMs: number): Promise<Response> {
    const url = `${this.config.litellmInternalUrl}${endpointPath}`;
    const execute = async (): Promise<Response> => {
      const headers = await this.buildRequestHeaders();
      try {
        return await this.fetchImpl(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err instanceof LiteLlmUpstreamError) throw err;
        const timedOut = isTimeoutError(err);
        throw new LiteLlmUpstreamError(
          `LiteLLM GET ${endpointPath} ${timedOut ? 'timed out' : 'request failed'}: ${err instanceof Error ? err.message : String(err)}`,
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
      await firstRes.text().catch(() => '');
      this.invalidateCachedIdToken();
      return execute();
    }
    return firstRes;
  }

  private async deleteLiteLlm(endpointPath: string, timeoutMs: number): Promise<Response> {
    const url = `${this.config.litellmInternalUrl}${endpointPath}`;
    const execute = async (): Promise<Response> => {
      const headers = await this.buildRequestHeaders();
      try {
        return await this.fetchImpl(url, {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err instanceof LiteLlmUpstreamError) throw err;
        const timedOut = isTimeoutError(err);
        throw new LiteLlmUpstreamError(
          `LiteLLM DELETE ${endpointPath} ${timedOut ? 'timed out' : 'request failed'}: ${err instanceof Error ? err.message : String(err)}`,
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
      await firstRes.text().catch(() => '');
      this.invalidateCachedIdToken();
      return execute();
    }
    return firstRes;
  }

  /**
   * Synchronizes a Control Plane Team into LiteLLM OSS native Teams (`/team/update` or `/team/new`)
   * so LiteLLM enforces team-level Redis TPM/RPM/concurrency limits and records native `/team/daily/activity`.
   */
  public async syncTeam(input: SyncLiteLlmTeamInput): Promise<{ synced: boolean; litellmTeamId: string }> {
    if (!this.isRemote) {
      return { synced: false, litellmTeamId: input.teamId };
    }
    const payload: Record<string, unknown> = {
      team_id: input.teamId,
      team_alias: input.teamAlias,
      tpm_limit: input.tpmLimit ?? null,
      rpm_limit: input.rpmLimit ?? null,
      max_parallel_requests: input.maxParallelRequests ?? null,
      metadata: {
        org_id: input.orgId,
        bu_id: input.buId,
        team_id: input.teamId,
        ...(input.costCenter ? { cost_center: input.costCenter } : {}),
      },
    };

    const updateRes = await this.postLiteLlm('/team/update', payload, 6_000);
    if (updateRes.ok) {
      return { synced: true, litellmTeamId: input.teamId };
    }
    const updateBody = await updateRes.text().catch(() => '');
    // Create the team when LiteLLM reports it does not exist yet
    if (updateRes.status === 400 || updateRes.status === 404 || /not found|doesn't exist|does not exist/i.test(updateBody)) {
      const createRes = await this.postLiteLlm('/team/new', payload, 6_000);
      if (createRes.ok) {
        return { synced: true, litellmTeamId: input.teamId };
      }
      const createBody = await createRes.text().catch(() => '');
      if (createRes.status === 409 || /already exists|unique/i.test(createBody)) {
        return { synced: true, litellmTeamId: input.teamId };
      }
      throw new LiteLlmUpstreamError(
        `LiteLLM /team/new failed (${createRes.status}): ${createBody.slice(0, 200)}`,
        502,
        'LITELLM_TEAM_SYNC_FAILED',
      );
    }

    throw new LiteLlmUpstreamError(
      `LiteLLM /team/update failed (${updateRes.status}): ${updateBody.slice(0, 200)}`,
      502,
      'LITELLM_TEAM_SYNC_FAILED',
    );
  }

  /**
   * Updates native LiteLLM OSS rate limits (`tpm_limit`, `rpm_limit`, `max_parallel_requests`)
   * on an existing issued virtual key via `POST /key/update`.
   */
  public async updateKeyLimits(input: UpdateVirtualKeyLimitsInput): Promise<void> {
    if (!this.isRemote) {
      return;
    }
    const payload: Record<string, unknown> = {
      key: input.keyHash,
      tpm_limit: input.tpmLimit ?? null,
      rpm_limit: input.rpmLimit ?? null,
      max_parallel_requests: input.maxParallelRequests ?? null,
    };
    if (input.litellmTeamId) {
      payload.team_id = input.litellmTeamId;
    }
    const res = await this.postLiteLlm('/key/update', payload, 5_000);
    if (res.ok || res.status === 404) {
      return;
    }
    const bodyText = await res.text().catch(() => '');
    throw new LiteLlmUpstreamError(
      `LiteLLM /key/update failed (${res.status}): ${bodyText.slice(0, 200)}`,
      502,
      'LITELLM_KEY_UPDATE_FAILED',
    );
  }

  /**
   * Read-only cross-check of LiteLLM OSS native Teams (`/team/list`) and daily activity
   * (`/user/daily/activity/aggregated`) for FinOps diagnostics. Never throws on transient failure.
   */
  public async getNativeActivitySummary(
    startDate: string,
    endDate: string,
  ): Promise<LiteLlmNativeSyncSummary> {
    if (!this.isRemote) {
      return {
        connected: false,
        syncedTeamsCount: 0,
        litellmSpendUsd: null,
        litellmPromptTokens: null,
        litellmCompletionTokens: null,
        litellmCacheReadTokens: null,
        litellmCacheSavingsUsd: null,
        litellmRequests: null,
      };
    }

    try {
      const qs = `start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`;
      const [teamsRes, actRes] = await Promise.all([
        this.getLiteLlm('/team/list', 5_000).catch(() => null),
        this.getLiteLlm(`/user/daily/activity/aggregated?${qs}`, 8_000).catch(() => null),
      ]);

      let syncedTeamsCount = 0;
      if (teamsRes && teamsRes.ok) {
        const teamsPayload = (await teamsRes.json().catch(() => [])) as unknown;
        if (Array.isArray(teamsPayload)) {
          syncedTeamsCount = teamsPayload.length;
        }
      }

      if (!actRes || !actRes.ok) {
        return {
          connected: Boolean(teamsRes?.ok),
          syncedTeamsCount,
          litellmSpendUsd: null,
          litellmPromptTokens: null,
          litellmCompletionTokens: null,
          litellmCacheReadTokens: null,
          litellmCacheSavingsUsd: null,
          litellmRequests: null,
        };
      }

      const actPayload = (await actRes.json().catch(() => ({}))) as {
        results?: Array<{ metrics?: Record<string, unknown> }>;
      };
      let spend = 0;
      let promptTokens = 0;
      let completionTokens = 0;
      let cacheReadTokens = 0;
      let cacheSavingsUsd = 0;
      let requests = 0;

      for (const day of actPayload.results ?? []) {
        const m = day?.metrics ?? {};
        spend += Number(m.spend ?? 0) || 0;
        promptTokens += Number(m.prompt_tokens ?? 0) || 0;
        completionTokens += Number(m.completion_tokens ?? 0) || 0;
        cacheReadTokens += Number(m.cache_read_input_tokens ?? 0) || 0;
        cacheSavingsUsd += Number(m.prompt_caching_savings_spend ?? 0) || 0;
        requests += Number(m.api_requests ?? 0) || 0;
      }

      return {
        connected: true,
        syncedTeamsCount,
        litellmSpendUsd: Number(spend.toFixed(4)),
        litellmPromptTokens: Math.round(promptTokens),
        litellmCompletionTokens: Math.round(completionTokens),
        litellmCacheReadTokens: Math.round(cacheReadTokens),
        litellmCacheSavingsUsd: Number(cacheSavingsUsd.toFixed(4)),
        litellmRequests: Math.round(requests),
      };
    } catch {
      return {
        connected: false,
        syncedTeamsCount: 0,
        litellmSpendUsd: null,
        litellmPromptTokens: null,
        litellmCompletionTokens: null,
        litellmCacheReadTokens: null,
        litellmCacheSavingsUsd: null,
        litellmRequests: null,
      };
    }
  }

  /**
   * Source 2 (LiteLLM OSS Native Telemetry): fetches daily & per-model activity buckets from
   * `/user/daily/activity/aggregated` so Source 2 can be viewed standalone or cross-checked against
   * Custom Gateway Logs (`Source 1`). Never throws on transient upstream issues.
   */
  public async getNativeDailyActivityBuckets(params: {
    startDate: string;
    endDate: string;
    primaryOrgId: string;
  }): Promise<{
    summary: LiteLlmNativeSyncSummary;
    buckets: UsageAnalyticsBucketRow[];
    lastDate: string | null;
    error: string | null;
  }> {
    if (!this.isRemote) {
      return {
        summary: {
          connected: false,
          syncedTeamsCount: 0,
          litellmSpendUsd: null,
          litellmPromptTokens: null,
          litellmCompletionTokens: null,
          litellmCacheReadTokens: null,
          litellmCacheSavingsUsd: null,
          litellmRequests: null,
        },
        buckets: [],
        lastDate: null,
        error: null,
      };
    }

    try {
      const qs = `start_date=${encodeURIComponent(params.startDate)}&end_date=${encodeURIComponent(params.endDate)}`;
      const [teamsRes, actRes] = await Promise.all([
        this.getLiteLlm('/team/list', 5_000).catch(() => null),
        this.getLiteLlm(`/user/daily/activity/aggregated?${qs}`, 8_000).catch(() => null),
      ]);

      let syncedTeamsCount = 0;
      if (teamsRes && teamsRes.ok) {
        const teamsPayload = (await teamsRes.json().catch(() => [])) as unknown;
        if (Array.isArray(teamsPayload)) {
          syncedTeamsCount = teamsPayload.length;
        }
      }

      if (!actRes || !actRes.ok) {
        return {
          summary: {
            connected: Boolean(teamsRes?.ok),
            syncedTeamsCount,
            litellmSpendUsd: null,
            litellmPromptTokens: null,
            litellmCompletionTokens: null,
            litellmCacheReadTokens: null,
            litellmCacheSavingsUsd: null,
            litellmRequests: null,
          },
          buckets: [],
          lastDate: null,
          error: actRes
            ? `LiteLLM /user/daily/activity/aggregated returned HTTP ${actRes.status}`
            : 'LiteLLM /user/daily/activity/aggregated unreachable',
        };
      }

      const actPayload = (await actRes.json().catch(() => ({}))) as {
        results?: Array<{
          date?: string;
          metrics?: Record<string, unknown>;
          breakdown?: {
            models?: Record<string, { metrics?: Record<string, unknown> }>;
          };
        }>;
      };

      let spend = 0;
      let promptTokens = 0;
      let completionTokens = 0;
      let cacheReadTokens = 0;
      let cacheSavingsUsd = 0;
      let requests = 0;
      let lastDate: string | null = null;
      const buckets: UsageAnalyticsBucketRow[] = [];

      for (const day of actPayload.results ?? []) {
        const dateStr = String(day?.date ?? '').slice(0, 10);
        const m = day?.metrics ?? {};
        const daySpend = Number(m.spend ?? 0) || 0;
        const dayPrompt = Math.round(Number(m.prompt_tokens ?? 0) || 0);
        const dayCompletion = Math.round(Number(m.completion_tokens ?? 0) || 0);
        const dayCacheRead = Math.round(Number(m.cache_read_input_tokens ?? 0) || 0);
        const dayCacheSavings = Number(m.prompt_caching_savings_spend ?? 0) || 0;
        const dayReqs = Math.round(Number(m.api_requests ?? 0) || 0);

        spend += daySpend;
        promptTokens += dayPrompt;
        completionTokens += dayCompletion;
        cacheReadTokens += dayCacheRead;
        cacheSavingsUsd += dayCacheSavings;
        requests += dayReqs;

        if (dateStr && (dayReqs > 0 || dayPrompt + dayCompletion > 0)) {
          if (!lastDate || dateStr > lastDate) lastDate = dateStr;
        }

        if (!dateStr) continue;

        const modelsBreakdown = day?.breakdown?.models;
        const modelEntries =
          modelsBreakdown && typeof modelsBreakdown === 'object'
            ? Object.entries(modelsBreakdown)
            : [];

        if (modelEntries.length > 0) {
          for (const [rawModel, modelData] of modelEntries) {
            const mm = modelData?.metrics ?? {};
            const mPrompt = Math.round(Number(mm.prompt_tokens ?? 0) || 0);
            const mCompletion = Math.round(Number(mm.completion_tokens ?? 0) || 0);
            const mCacheRead = Math.min(
              mPrompt,
              Math.round(Number(mm.cache_read_input_tokens ?? 0) || 0),
            );
            const mSpend = Number(mm.spend ?? 0) || 0;
            const mReqs = Math.round(Number(mm.api_requests ?? 0) || 0);
            if (mReqs === 0 && mPrompt === 0 && mCompletion === 0 && mSpend === 0) continue;
            const resolvedModel = resolveModelAlias(rawModel);
            buckets.push({
              usageDate: dateStr,
              orgId: params.primaryOrgId,
              buId: 'litellm-native',
              teamId: 'litellm-native',
              userId: 'litellm-native',
              userEmail: 'litellm-aggregated@gateway',
              clientSurface: 'antigravity-gateway',
              requestedModel: resolvedModel,
              servedModel: resolvedModel,
              budgetAction: 'ALLOW',
              requestCount: mReqs,
              inputTokens: mPrompt,
              cachedInputTokens: mCacheRead,
              outputTokens: mCompletion,
              thinkingTokens: 0,
              estimatedUsd: Number(mSpend.toFixed(6)),
              totalLatencyMs: 0,
              telemetrySource: 'litellm',
              authMethod: 'gateway_key',
            });
          }
        } else if (dayReqs > 0 || dayPrompt > 0 || dayCompletion > 0 || daySpend > 0) {
          buckets.push({
            usageDate: dateStr,
            orgId: params.primaryOrgId,
            buId: 'litellm-native',
            teamId: 'litellm-native',
            userId: 'litellm-native',
            userEmail: 'litellm-aggregated@gateway',
            clientSurface: 'antigravity-gateway',
            requestedModel: 'gemini-4-hydrogen',
            servedModel: 'gemini-4-hydrogen',
            budgetAction: 'ALLOW',
            requestCount: dayReqs,
            inputTokens: dayPrompt,
            cachedInputTokens: Math.min(dayPrompt, dayCacheRead),
            outputTokens: dayCompletion,
            thinkingTokens: 0,
            estimatedUsd: Number(daySpend.toFixed(6)),
            totalLatencyMs: 0,
            telemetrySource: 'litellm',
            authMethod: 'gateway_key',
          });
        }
      }

      return {
        summary: {
          connected: true,
          syncedTeamsCount,
          litellmSpendUsd: Number(spend.toFixed(4)),
          litellmPromptTokens: Math.round(promptTokens),
          litellmCompletionTokens: Math.round(completionTokens),
          litellmCacheReadTokens: Math.round(cacheReadTokens),
          litellmCacheSavingsUsd: Number(cacheSavingsUsd.toFixed(4)),
          litellmRequests: Math.round(requests),
        },
        buckets: buckets.sort((a, b) => a.usageDate.localeCompare(b.usageDate)),
        lastDate,
        error: null,
      };
    } catch (err) {
      return {
        summary: {
          connected: false,
          syncedTeamsCount: 0,
          litellmSpendUsd: null,
          litellmPromptTokens: null,
          litellmCompletionTokens: null,
          litellmCacheReadTokens: null,
          litellmCacheSavingsUsd: null,
          litellmRequests: null,
        },
        buckets: [],
        lastDate: null,
        error: err instanceof Error ? err.message : 'LiteLLM daily activity fetch failed',
      };
    }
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

      const keyPayload: Record<string, unknown> = {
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
      };
      // Attach native LiteLLM team_id only when caller synced the team first; otherwise omit so
      // Postgres-backed LiteLLM never rejects issuance with "Team doesn't exist in db".
      if (input.litellmTeamId) {
        keyPayload.team_id = input.litellmTeamId;
      }
      if (input.tpmLimit && input.tpmLimit > 0) {
        keyPayload.tpm_limit = Math.floor(input.tpmLimit);
      }
      if (input.rpmLimit && input.rpmLimit > 0) {
        keyPayload.rpm_limit = Math.floor(input.rpmLimit);
      }
      if (input.maxParallelRequests && input.maxParallelRequests > 0) {
        keyPayload.max_parallel_requests = Math.floor(input.maxParallelRequests);
      }
      if (
        typeof input.maxBudgetUsd === 'number' &&
        Number.isFinite(input.maxBudgetUsd) &&
        input.maxBudgetUsd > 0
      ) {
        keyPayload.max_budget = Number(input.maxBudgetUsd.toFixed(6));
      }
      if (Array.isArray(input.models) && input.models.length > 0) {
        const cleanModels = Array.from(
          new Set(input.models.map((m) => String(m).trim()).filter((m) => m.length > 0)),
        );
        if (cleanModels.length > 0) {
          keyPayload.models = cleanModels;
        }
      }
      // Note: Do NOT send `tags` on LiteLLM OSS `/key/generate` — LiteLLM gates `tags` behind
      // `require_enterprise_license` (HTTP 403). Hierarchy attribution lives in `metadata` (100% OSS).

      const res = await this.postLiteLlm('/key/generate', keyPayload, 8_000);

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new LiteLlmUpstreamError(
          `LiteLLM /key/generate failed (${res.status}): ${sanitizeLiteLlmErrorSnippet(bodyText, 200)}`,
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

    const phaseTag =
      input.authPhase === 'eval_runner' ? 'ev' : input.authPhase === 'phase2_broker' ? 'p2' : 'p1';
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
    const wireTools = buildWireToolsForProbe(input.declaredTools, 'genai');
    if (wireTools) {
      requestPayload.tools = wireTools;
    }
    const bodyStr = JSON.stringify(requestPayload);

    const buildHeaders = async (): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {};
      if (input.extraHeaders) {
        for (const [key, value] of Object.entries(input.extraHeaders)) {
          if (typeof value === 'string' && value.length > 0) {
            headers[key] = value;
          }
        }
      }
      headers['Content-Type'] = 'application/json';
      if (input.clientSurface) {
        headers['X-AGY-Client-Surface'] = input.clientSurface;
      }
      const serverlessAuth = await this.getServerlessAuthHeader();
      if (serverlessAuth) {
        headers['X-Serverless-Authorization'] = serverlessAuth;
        headers['X-Goog-Api-Key'] = input.apiKey;
        headers.Authorization = `Bearer ${input.apiKey}`;
      } else {
        delete headers['X-Serverless-Authorization'];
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

    const agyHeaders = extractAgyHeaders(res.headers);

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

    const errorMessage = res.ok ? null : extractGatewayErrorMessage(obj, rawText, res.status);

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

  /**
   * Executes a multi-protocol inference probe (`genai`, `openai`, or `anthropic`) against the live
   * LiteLLM OSS Gateway using the caller's virtual API key and returns a unified `InvokeNativeGenAiResult`.
   */
  public async invokeModelProbe(
    input: InvokeModelProbeInput,
  ): Promise<InvokeNativeGenAiResult> {
    const wireProtocol: ModelWireProtocol = input.wireProtocol ?? 'genai';
    if (wireProtocol === 'genai') {
      return this.invokeNativeGenAi(input);
    }

    if (!this.isRemote) {
      throw new LiteLlmUpstreamError(
        'Cannot invoke remote LiteLLM gateway when LITELLM_INTERNAL_URL is not configured.',
        503,
        'LITELLM_NOT_CONFIGURED',
      );
    }

    const maxTokens =
      input.maxOutputTokens !== undefined && input.maxOutputTokens > 0
        ? Math.floor(input.maxOutputTokens)
        : 1_024;
    const endpointPath = wireProtocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
    const url = `${this.config.litellmInternalUrl}${endpointPath}`;
    const requestPayload: Record<string, unknown> =
      wireProtocol === 'anthropic'
        ? {
            model: input.modelId,
            max_tokens: maxTokens,
            messages: [{ role: 'user', content: input.prompt }],
          }
        : {
            model: input.modelId,
            messages: [{ role: 'user', content: input.prompt }],
            max_tokens: maxTokens,
          };
    const wireTools = buildWireToolsForProbe(input.declaredTools, wireProtocol);
    if (wireTools) {
      requestPayload.tools = wireTools;
    }
    const bodyStr = JSON.stringify(requestPayload);

    const buildHeaders = async (): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {};
      if (input.extraHeaders) {
        for (const [key, value] of Object.entries(input.extraHeaders)) {
          if (typeof value === 'string' && value.length > 0) {
            headers[key] = value;
          }
        }
      }
      headers['Content-Type'] = 'application/json';
      headers.Authorization = `Bearer ${input.apiKey}`;
      if (wireProtocol === 'anthropic') {
        headers['anthropic-version'] = '2023-06-01';
        headers['x-api-key'] = input.apiKey;
      }
      if (input.clientSurface) {
        headers['X-AGY-Client-Surface'] = input.clientSurface;
      }
      const serverlessAuth = await this.getServerlessAuthHeader();
      if (serverlessAuth) {
        headers['X-Serverless-Authorization'] = serverlessAuth;
      } else {
        delete headers['X-Serverless-Authorization'];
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
      if (!peekText.includes('disabled by enterprise policy')) {
        await res.text().catch(() => '');
        this.invalidateCachedIdToken();
        res = await execute();
      }
    }

    const latencyMs = Math.max(1, Math.round(this.now() - startedMs));
    const agyHeaders = extractAgyHeaders(res.headers);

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
    const usageObj = (
      obj.usage && typeof obj.usage === 'object' ? obj.usage : {}
    ) as Record<string, unknown>;

    let responseText = '';
    let usageMetadata: InvokeNativeGenAiResult['usageMetadata'];

    if (wireProtocol === 'anthropic') {
      const textChunks: string[] = [];
      if (Array.isArray(obj.content)) {
        for (const block of obj.content as Array<Record<string, unknown>>) {
          if (block?.type === 'thinking') continue;
          if (typeof block?.text === 'string' && block.text.length > 0) {
            textChunks.push(block.text);
          }
        }
      }
      responseText = textChunks.join('');
      usageMetadata = {
        inputTokens: toSafeInt(usageObj.input_tokens),
        cachedInputTokens: toSafeInt(usageObj.cache_read_input_tokens),
        outputTokens: toSafeInt(usageObj.output_tokens),
        thinkingTokens: toSafeInt(usageObj.thinking_tokens ?? usageObj.reasoning_tokens),
      };
    } else {
      if (Array.isArray(obj.choices) && obj.choices.length > 0) {
        const firstChoice = obj.choices[0] as Record<string, unknown> | undefined;
        const message = firstChoice?.message as Record<string, unknown> | undefined;
        const content = message?.content;
        if (typeof content === 'string') {
          responseText = content;
        } else if (Array.isArray(content)) {
          const textChunks: string[] = [];
          for (const part of content as Array<Record<string, unknown>>) {
            if (typeof part?.text === 'string' && part.text.length > 0) {
              textChunks.push(part.text);
            }
          }
          responseText = textChunks.join('');
        }
      }
      const promptDetails =
        usageObj.prompt_tokens_details && typeof usageObj.prompt_tokens_details === 'object'
          ? (usageObj.prompt_tokens_details as Record<string, unknown>)
          : null;
      const completionDetails =
        usageObj.completion_tokens_details && typeof usageObj.completion_tokens_details === 'object'
          ? (usageObj.completion_tokens_details as Record<string, unknown>)
          : null;
      usageMetadata = {
        inputTokens: toSafeInt(usageObj.prompt_tokens ?? usageObj.input_tokens),
        cachedInputTokens: toSafeInt(
          promptDetails?.cached_tokens ?? usageObj.cache_read_input_tokens,
        ),
        outputTokens: toSafeInt(usageObj.completion_tokens ?? usageObj.output_tokens),
        thinkingTokens: toSafeInt(
          completionDetails?.reasoning_tokens ?? usageObj.reasoning_tokens,
        ),
      };
    }

    const modelVersion =
      typeof obj.model === 'string' && obj.model.trim().length > 0
        ? obj.model.trim()
        : typeof obj.modelVersion === 'string' && obj.modelVersion.trim().length > 0
          ? obj.modelVersion.trim()
          : null;

    const errorMessage = res.ok ? null : extractGatewayErrorMessage(obj, rawText, res.status);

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

  /**
   * Executes a multi-turn OpenAI-compatible chat/tool-calling turn via `POST /v1/chat/completions`
   * through the live LiteLLM Enterprise Gateway with attribution headers (`X-AGY-Client-Surface:
   * ops-eval-runner`, `X-AGY-Workflow: api`, `X-AGY-Project`, `X-AGY-Conversation-Id`) and full
   * `X-AGY-*` response header extraction.
   */
  public async invokeAgentTurn(input: InvokeAgentTurnInput): Promise<InvokeAgentTurnResult> {
    if (!this.isRemote) {
      throw new LiteLlmUpstreamError(
        'Cannot invoke remote LiteLLM gateway when LITELLM_INTERNAL_URL is not configured.',
        503,
        'LITELLM_NOT_CONFIGURED',
      );
    }

    const endpointPath = '/v1/chat/completions';
    const url = `${this.config.litellmInternalUrl}${endpointPath}`;
    const requestPayload: Record<string, unknown> = {
      model: input.modelId,
      messages: input.messages,
    };
    if (input.tools && input.tools.length > 0) {
      requestPayload.tools = input.tools;
      if (input.toolChoice !== undefined) {
        requestPayload.tool_choice = input.toolChoice;
      }
    }
    if (input.temperature !== undefined && Number.isFinite(input.temperature)) {
      requestPayload.temperature = input.temperature;
    }
    if (input.maxOutputTokens !== undefined && input.maxOutputTokens > 0) {
      requestPayload.max_tokens = Math.floor(input.maxOutputTokens);
    }
    if (input.responseFormat !== undefined) {
      requestPayload.response_format = input.responseFormat;
    }
    const bodyStr = JSON.stringify(requestPayload);

    const timeoutMs = Math.max(2_000, Math.min(120_000, Math.round(input.timeoutMs ?? 45_000)));
    const clientSurface = input.clientSurface?.trim() || 'ops-eval-runner';
    const workflow = input.workflow?.trim() || 'api';

    const buildHeaders = async (): Promise<Record<string, string>> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.apiKey}`,
        'X-AGY-Client-Surface': clientSurface,
        'X-AGY-Workflow': workflow,
      };
      if (input.project?.trim()) {
        headers['X-AGY-Project'] = input.project.trim();
      }
      if (input.conversationId?.trim()) {
        headers['X-AGY-Conversation-Id'] = input.conversationId.trim();
      }
      const serverlessAuth = await this.getServerlessAuthHeader();
      if (serverlessAuth) {
        headers['X-Serverless-Authorization'] = serverlessAuth;
      }
      return headers;
    };

    const startedMs = this.now();
    const execute = async (): Promise<Response> => {
      const headers = await buildHeaders();
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = input.signal
        ? AbortSignal.any([input.signal, timeoutSignal])
        : timeoutSignal;
      try {
        return await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal,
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
      const hasGatewayErrorHeader = Boolean(res.headers.get('x-agy-error-code'));
      const peekText = hasGatewayErrorHeader ? '' : await res.clone().text().catch(() => '');
      if (!hasGatewayErrorHeader && !peekText.includes('disabled by enterprise policy')) {
        await res.text().catch(() => '');
        this.invalidateCachedIdToken();
        res = await execute();
      }
    }

    const headerReceivedMs = this.now();
    const agyHeaders = extractAgyHeaders(res.headers);
    const rawText = await res.text().catch(() => '');
    const latencyMs = Math.max(1, Math.round(this.now() - startedMs));

    const headerTtftRaw = Number(agyHeaders['X-AGY-Ttft-Ms']);
    const ttftMs =
      Number.isFinite(headerTtftRaw) && headerTtftRaw >= 0
        ? Math.round(headerTtftRaw)
        : res.ok
          ? Math.max(1, Math.round(headerReceivedMs - startedMs))
          : null;

    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { rawText };
      }
    }
    const obj = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {}) as Record<string, unknown>;

    let content = '';
    const toolCalls: AgentTurnToolCall[] = [];
    let finishReason: string | null = null;

    if (Array.isArray(obj.choices) && obj.choices.length > 0) {
      const firstChoice = obj.choices[0] as Record<string, unknown> | undefined;
      if (typeof firstChoice?.finish_reason === 'string' && firstChoice.finish_reason.trim()) {
        finishReason = firstChoice.finish_reason.trim();
      }
      const message =
        firstChoice?.message && typeof firstChoice.message === 'object'
          ? (firstChoice.message as Record<string, unknown>)
          : undefined;
      const rawContent = message?.content;
      if (typeof rawContent === 'string') {
        content = rawContent;
      } else if (Array.isArray(rawContent)) {
        const textChunks: string[] = [];
        for (const part of rawContent as Array<Record<string, unknown>>) {
          if (part?.type === 'thinking') continue;
          if (typeof part?.text === 'string' && part.text.length > 0) {
            textChunks.push(part.text);
          }
        }
        content = textChunks.join('');
      }

      if (Array.isArray(message?.tool_calls)) {
        for (let idx = 0; idx < message.tool_calls.length; idx += 1) {
          const rawTc = message.tool_calls[idx];
          if (!rawTc || typeof rawTc !== 'object') continue;
          const tc = rawTc as Record<string, unknown>;
          const fn =
            tc.function && typeof tc.function === 'object'
              ? (tc.function as Record<string, unknown>)
              : null;
          const fnName = typeof fn?.name === 'string' ? fn.name.trim() : '';
          if (!fnName) continue;
          const tcId =
            typeof tc.id === 'string' && tc.id.trim().length > 0 ? tc.id.trim() : `call_${idx}`;
          let fnArgs = '{}';
          if (typeof fn?.arguments === 'string') {
            fnArgs = fn.arguments;
          } else if (fn?.arguments && typeof fn.arguments === 'object') {
            try {
              fnArgs = JSON.stringify(fn.arguments);
            } catch {
              fnArgs = '{}';
            }
          }
          toolCalls.push({
            id: tcId,
            type: 'function',
            function: {
              name: fnName,
              arguments: fnArgs,
            },
          });
        }
      }
    }

    const usageObj = (
      obj.usage && typeof obj.usage === 'object'
        ? obj.usage
        : obj.usageMetadata && typeof obj.usageMetadata === 'object'
          ? obj.usageMetadata
          : obj.usage_metadata && typeof obj.usage_metadata === 'object'
            ? obj.usage_metadata
            : {}
    ) as Record<string, unknown>;
    const promptDetails =
      usageObj.prompt_tokens_details && typeof usageObj.prompt_tokens_details === 'object'
        ? (usageObj.prompt_tokens_details as Record<string, unknown>)
        : null;
    const completionDetails =
      usageObj.completion_tokens_details && typeof usageObj.completion_tokens_details === 'object'
        ? (usageObj.completion_tokens_details as Record<string, unknown>)
        : null;

    const usageMetadata = {
      inputTokens: toSafeInt(
        usageObj.prompt_tokens ??
          usageObj.input_tokens ??
          usageObj.promptTokenCount ??
          usageObj.prompt_token_count,
      ),
      cachedInputTokens: toSafeInt(
        promptDetails?.cached_tokens ??
          usageObj.cache_read_input_tokens ??
          usageObj.cached_tokens ??
          usageObj.cachedContentTokenCount ??
          usageObj.cached_content_token_count,
      ),
      outputTokens: toSafeInt(
        usageObj.completion_tokens ??
          usageObj.output_tokens ??
          usageObj.candidatesTokenCount ??
          usageObj.candidates_token_count,
      ),
      thinkingTokens: toSafeInt(
        completionDetails?.reasoning_tokens ??
          usageObj.reasoning_tokens ??
          usageObj.thinking_tokens ??
          usageObj.thoughtsTokenCount ??
          usageObj.thoughts_token_count,
      ),
    };

    const modelVersion =
      typeof obj.model === 'string' && obj.model.trim().length > 0
        ? obj.model.trim()
        : typeof obj.modelVersion === 'string' && obj.modelVersion.trim().length > 0
          ? obj.modelVersion.trim()
          : null;

    const servedModel = agyHeaders['X-AGY-Served-Model']?.trim() || modelVersion || null;
    const modelArmorVerdict = agyHeaders['X-AGY-Model-Armor-Verdict']?.trim() || null;
    const errorCode = agyHeaders['X-AGY-Error-Code']?.trim() || null;
    const blockCategory = agyHeaders['X-AGY-Block-Category']?.trim() || null;
    const traceId = agyHeaders['X-AGY-Trace-Id']?.trim() || null;
    const requestId =
      agyHeaders['X-AGY-Request-Id']?.trim() ||
      (typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim() : null);

    const errorMessage = res.ok ? null : extractGatewayErrorMessage(obj, rawText, res.status);

    return {
      ok: res.ok,
      httpStatus: res.status,
      latencyMs,
      ttftMs,
      content,
      toolCalls,
      finishReason,
      modelVersion,
      servedModel,
      modelArmorVerdict,
      errorCode,
      blockCategory,
      traceId,
      requestId,
      usageMetadata,
      agyHeaders,
      errorMessage,
      rawBody: parsed,
    };
  }

  /**
   * Registers a new dynamic model deployment on LiteLLM OSS via `POST /model/new`.
   * Requires `general_settings.store_model_in_db: true` on the remote LiteLLM OSS Gateway.
   */
  public async registerModel(
    payload: LiteLlmRegisterModelPayload,
  ): Promise<{ litellmModelId: string; synced: boolean }> {
    if (!this.isRemote) {
      return {
        litellmModelId: `local-${payload.model_name}`,
        synced: false,
      };
    }

    const res = await this.postLiteLlm('/model/new', payload, 10_000);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new LiteLlmUpstreamError(
        `LiteLLM /model/new failed (${res.status}): ${sanitizeLiteLlmErrorSnippet(bodyText, 250)}`,
        502,
        'LITELLM_MODEL_REGISTER_FAILED',
      );
    }

    const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const modelInfo =
      raw.model_info && typeof raw.model_info === 'object'
        ? (raw.model_info as Record<string, unknown>)
        : null;
    const dataObj =
      raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : null;
    const dataModelInfo =
      dataObj?.model_info && typeof dataObj.model_info === 'object'
        ? (dataObj.model_info as Record<string, unknown>)
        : null;

    const litellmModelId =
      (typeof modelInfo?.id === 'string' && modelInfo.id.trim()) ||
      (typeof dataModelInfo?.id === 'string' && dataModelInfo.id.trim()) ||
      (typeof raw.id === 'string' && raw.id.trim()) ||
      (typeof dataObj?.id === 'string' && dataObj.id.trim()) ||
      (typeof raw.model_id === 'string' && raw.model_id.trim()) ||
      (typeof payload.model_info?.id === 'string' && payload.model_info.id.trim()) ||
      payload.model_name;

    this.cachedServedModels = null;
    return { litellmModelId, synced: true };
  }

  /**
   * Updates an existing dynamic model deployment on LiteLLM OSS via `POST /model/update`.
   */
  public async updateRegisteredModel(
    litellmModelId: string,
    payload: Record<string, unknown>,
  ): Promise<{ synced: boolean }> {
    if (!this.isRemote) {
      return { synced: false };
    }

    const existingModelInfo =
      payload.model_info &&
      typeof payload.model_info === 'object' &&
      !Array.isArray(payload.model_info)
        ? (payload.model_info as Record<string, unknown>)
        : {};
    const updateBody: Record<string, unknown> = {
      ...payload,
      model_info: {
        ...existingModelInfo,
        id: litellmModelId,
      },
    };

    const res = await this.postLiteLlm('/model/update', updateBody, 10_000);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new LiteLlmUpstreamError(
        `LiteLLM /model/update failed (${res.status}): ${sanitizeLiteLlmErrorSnippet(bodyText, 250)}`,
        502,
        'LITELLM_MODEL_UPDATE_FAILED',
      );
    }

    this.cachedServedModels = null;
    return { synced: true };
  }

  /**
   * Deletes a dynamic model deployment from LiteLLM OSS via `POST /model/delete`.
   * Treats HTTP 404 as cleanly deleted and invalidates the served-models cache.
   */
  public async deleteRegisteredModel(litellmModelId: string): Promise<{ deleted: boolean }> {
    if (!this.isRemote) {
      return { deleted: false };
    }

    const res = await this.postLiteLlm('/model/delete', { id: litellmModelId }, 8_000);
    if (res.ok || res.status === 404) {
      this.cachedServedModels = null;
      return { deleted: true };
    }

    const bodyText = await res.text().catch(() => '');
    throw new LiteLlmUpstreamError(
      `LiteLLM /model/delete failed (${res.status}): ${sanitizeLiteLlmErrorSnippet(bodyText, 250)}`,
      502,
      'LITELLM_MODEL_DELETE_FAILED',
    );
  }

  /**
   * Executes a zero-race, zero-DB-write Through-Gateway candidate model probe via
   * `POST /agy-internal/model-probe` authenticated strictly with `LITELLM_MASTER_KEY`.
   * Clearly distinguishes HTTP 404 route-not-found on legacy gateways (`routeNotFound: true`).
   */
  public async probeCandidateModel(
    payload: GatewayModelProbeRequest,
  ): Promise<GatewayModelProbeResult> {
    if (!this.isRemote) {
      throw new LiteLlmUpstreamError(
        'Cannot invoke /agy-internal/model-probe when LITELLM_INTERNAL_URL is not configured.',
        503,
        'LITELLM_NOT_CONFIGURED',
      );
    }

    const startedMs = this.now();
    const res = await this.postLiteLlm('/agy-internal/model-probe', payload, 45_000);
    const measuredLatencyMs = Math.max(1, Math.round(this.now() - startedMs));
    const rawText = await res.text().catch(() => '');
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { rawText };
      }
    }
    const obj = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {}) as Record<string, unknown>;

    const isLegacyRouteNotFound =
      res.status === 404 &&
      typeof obj.ok !== 'boolean' &&
      typeof obj.errorCode !== 'string' &&
      typeof obj.error_code !== 'string';

    if (isLegacyRouteNotFound) {
      return {
        ok: false,
        routeNotFound: true,
        httpStatus: 404,
        latencyMs: measuredLatencyMs,
        responseText: '',
        modelVersion: null,
        usageMetadata: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
        },
        errorCode: 'LEGACY_GATEWAY_PROBE_UNSUPPORTED',
        errorMessage: 'Gateway does not expose /agy-internal/model-probe (HTTP 404).',
        remediation: null,
        rawBody: parsed,
      };
    }

    const usageRaw = (obj.usageMetadata ?? obj.usage_metadata ?? obj.usage ?? {}) as Record<
      string,
      unknown
    >;
    const usageMetadata = {
      inputTokens: toSafeInt(
        usageRaw.inputTokens ?? usageRaw.input_tokens ?? usageRaw.prompt_tokens,
      ),
      cachedInputTokens: toSafeInt(
        usageRaw.cachedInputTokens ??
          usageRaw.cached_input_tokens ??
          usageRaw.cache_read_input_tokens,
      ),
      outputTokens: toSafeInt(
        usageRaw.outputTokens ?? usageRaw.output_tokens ?? usageRaw.completion_tokens,
      ),
      thinkingTokens: toSafeInt(
        usageRaw.thinkingTokens ?? usageRaw.thinking_tokens ?? usageRaw.reasoning_tokens,
      ),
    };

    const ok = typeof obj.ok === 'boolean' ? obj.ok : res.ok;
    const reportedStatus = Number(
      obj.httpStatus ?? obj.http_status ?? obj.upstreamStatus ?? obj.upstream_status,
    );
    const httpStatus =
      Number.isFinite(reportedStatus) && reportedStatus > 0 ? Math.floor(reportedStatus) : res.status;
    const reportedLatency = Number(obj.latencyMs ?? obj.latency_ms);
    const latencyMs =
      Number.isFinite(reportedLatency) && reportedLatency > 0
        ? Math.round(reportedLatency)
        : measuredLatencyMs;

    const responseText =
      typeof obj.responseText === 'string'
        ? obj.responseText
        : typeof obj.response_text === 'string'
          ? obj.response_text
          : '';
    const modelVersion =
      typeof obj.modelVersion === 'string' && obj.modelVersion.trim()
        ? obj.modelVersion.trim()
        : typeof obj.model_version === 'string' && obj.model_version.trim()
          ? obj.model_version.trim()
          : null;
    const errorCode =
      typeof obj.errorCode === 'string' && obj.errorCode.trim()
        ? obj.errorCode.trim()
        : typeof obj.error_code === 'string' && obj.error_code.trim()
          ? obj.error_code.trim()
          : null;
    const rawErrMsg =
      typeof obj.errorMessage === 'string'
        ? obj.errorMessage
        : typeof obj.error_message === 'string'
          ? obj.error_message
          : ok
            ? null
            : extractGatewayErrorMessage(obj, rawText, httpStatus);
    const errorMessage = rawErrMsg ? sanitizeLiteLlmErrorSnippet(rawErrMsg, 400) : null;
    const remediation =
      typeof obj.remediation === 'string' && obj.remediation.trim()
        ? sanitizeLiteLlmErrorSnippet(obj.remediation.trim(), 400)
        : null;

    const streamVerified =
      typeof obj.streamVerified === 'boolean'
        ? obj.streamVerified
        : typeof obj.stream_verified === 'boolean'
          ? obj.stream_verified
          : undefined;
    const genAiCompatVerified =
      typeof obj.genAiCompatVerified === 'boolean'
        ? obj.genAiCompatVerified
        : typeof obj.genai_compat_verified === 'boolean'
          ? obj.genai_compat_verified
          : undefined;

    return {
      ok,
      routeNotFound: false,
      httpStatus,
      latencyMs,
      responseText,
      modelVersion,
      usageMetadata,
      errorCode,
      errorMessage,
      remediation,
      ...(streamVerified !== undefined ? { streamVerified } : {}),
      ...(genAiCompatVerified !== undefined ? { genAiCompatVerified } : {}),
      rawBody: parsed,
    };
  }

  /**
   * Verifies via `POST /agy-internal/secret-check` (Master Key) that the Gateway service account
   * (`gateway_sa`) can access and read the specified `agy-ext-*` GCP Secret Manager version.
   * Never returns secret values. Distinguishes HTTP 404 on legacy gateways (`routeNotFound: true`).
   */
  public async checkGatewaySecret(secretManagerRef: string): Promise<GatewaySecretCheckResult> {
    if (!this.isRemote) {
      throw new LiteLlmUpstreamError(
        'Cannot invoke /agy-internal/secret-check when LITELLM_INTERNAL_URL is not configured.',
        503,
        'LITELLM_NOT_CONFIGURED',
      );
    }

    const startedMs = this.now();
    const res = await this.postLiteLlm(
      '/agy-internal/secret-check',
      { secretManagerRef },
      10_000,
    );
    const latencyMs = Math.max(1, Math.round(this.now() - startedMs));
    const rawText = await res.text().catch(() => '');
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { rawText };
      }
    }
    const obj = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {}) as Record<string, unknown>;

    const isLegacyRouteNotFound =
      res.status === 404 &&
      typeof obj.ok !== 'boolean' &&
      typeof obj.errorCode !== 'string' &&
      typeof obj.error_code !== 'string';

    if (isLegacyRouteNotFound) {
      return {
        ok: false,
        routeNotFound: true,
        httpStatus: 404,
        latencyMs,
        secretRef: secretManagerRef,
        resolvedVersion: null,
        byteLength: null,
        errorCode: 'LEGACY_GATEWAY_SECRET_CHECK_UNSUPPORTED',
        errorMessage: 'Gateway does not expose /agy-internal/secret-check (HTTP 404).',
        remediation: null,
      };
    }

    const ok = typeof obj.ok === 'boolean' ? obj.ok : res.ok;
    const resolvedVersion =
      typeof obj.resolvedVersion === 'string' && obj.resolvedVersion.trim()
        ? obj.resolvedVersion.trim()
        : typeof obj.resolved_version === 'string' && obj.resolved_version.trim()
          ? obj.resolved_version.trim()
          : null;
    const rawBytes = Number(obj.byteLength ?? obj.byte_length);
    const byteLength = Number.isFinite(rawBytes) && rawBytes >= 0 ? Math.floor(rawBytes) : null;
    const errorCode =
      typeof obj.errorCode === 'string' && obj.errorCode.trim()
        ? obj.errorCode.trim()
        : typeof obj.error_code === 'string' && obj.error_code.trim()
          ? obj.error_code.trim()
          : null;
    const rawErrMsg =
      typeof obj.errorMessage === 'string'
        ? obj.errorMessage
        : typeof obj.error_message === 'string'
          ? obj.error_message
          : ok
            ? null
            : extractGatewayErrorMessage(obj, rawText, res.status);
    const errorMessage = rawErrMsg ? sanitizeLiteLlmErrorSnippet(rawErrMsg, 400) : null;
    const remediation =
      typeof obj.remediation === 'string' && obj.remediation.trim()
        ? sanitizeLiteLlmErrorSnippet(obj.remediation.trim(), 400)
        : null;

    return {
      ok,
      routeNotFound: false,
      httpStatus: res.status,
      latencyMs,
      secretRef:
        typeof obj.secretRef === 'string' && obj.secretRef.trim()
          ? obj.secretRef.trim()
          : secretManagerRef,
      resolvedVersion,
      byteLength,
      errorCode,
      errorMessage,
      remediation,
    };
  }

  /**
   * Best-effort non-fatal invalidation of Gateway external secret cache & multi-worker DB router cache
   * via `POST /agy-internal/cache-invalidate` (Master Key). Also clears local served-models cache.
   */
  public async invalidateGatewayCache(
    opts: { secretManagerRef?: string; reloadRouter?: boolean } = {},
  ): Promise<{ ok: boolean; routeNotFound?: boolean }> {
    this.cachedServedModels = null;
    if (!this.isRemote) {
      return { ok: false };
    }
    try {
      const res = await this.postLiteLlm('/agy-internal/cache-invalidate', opts, 5_000);
      await res.text().catch(() => '');
      if (res.status === 404) {
        return { ok: false, routeNotFound: true };
      }
      return { ok: res.ok, routeNotFound: false };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Persists a reusable encrypted credential inside LiteLLM OSS via `POST /credentials`
   * so models can reference `litellm_credential_name: "agy-cred-<credentialId>"`.
   * Gracefully returns `{ ok: false, unsupported: true }` if LiteLLM returns 404/405/501.
   */
  public async createCredential(
    input: LiteLlmCreateCredentialInput,
  ): Promise<LiteLlmCredentialOpResult> {
    if (!this.isRemote) {
      return {
        ok: false,
        credentialName: input.credentialName,
        unsupported: true,
      };
    }

    const body = {
      credential_name: input.credentialName,
      credential_values: input.credentialValues,
      credential_info: input.credentialInfo ?? {},
    };

    try {
      let res = await this.postLiteLlm('/credentials', body, 8_000);
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        await res.text().catch(() => '');
        return {
          ok: false,
          credentialName: input.credentialName,
          unsupported: true,
        };
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (res.status === 409 || /already exists|duplicate|unique/i.test(errText)) {
          // Never delete-before-create on 409: callers must allocate a versioned credential name,
          // re-point bound models first, and delete the previous credential only after routes sync.
          return {
            ok: false,
            credentialName: input.credentialName,
            conflict: true,
            error: sanitizeLiteLlmErrorSnippet(
              errText || `Credential '${input.credentialName}' already exists (HTTP 409)`,
              250,
            ),
          };
        }
        return {
          ok: false,
          credentialName: input.credentialName,
          error: sanitizeLiteLlmErrorSnippet(errText || `HTTP ${res.status}`, 250),
        };
      }
      await res.text().catch(() => '');
      return { ok: true, credentialName: input.credentialName };
    } catch (err) {
      return {
        ok: false,
        credentialName: input.credentialName,
        error: sanitizeLiteLlmErrorSnippet(
          err instanceof Error ? err.message : String(err),
          250,
        ),
      };
    }
  }

  /**
   * Removes a persisted credential from LiteLLM OSS via `DELETE /credentials/{name}`.
   * Gracefully returns `{ deleted: false, unsupported: true }` if LiteLLM returns 404/405/501.
   */
  public async deleteCredential(
    credentialName: string,
  ): Promise<{ deleted: boolean; unsupported?: boolean; notFound?: boolean }> {
    if (!this.isRemote || !credentialName.trim()) {
      return { deleted: false, unsupported: true };
    }
    try {
      const res = await this.deleteLiteLlm(
        `/credentials/${encodeURIComponent(credentialName.trim())}`,
        8_000,
      );
      await res.text().catch(() => '');
      if (res.status === 404) {
        return { deleted: false, notFound: true };
      }
      if (res.status === 405 || res.status === 501) {
        return { deleted: false, unsupported: true };
      }
      return { deleted: res.ok };
    } catch {
      return { deleted: false };
    }
  }

  /**
   * Accurately checks whether the remote LiteLLM OSS Gateway has DB-backed model storage
   * (`store_model_in_db`) active by inspecting `/model/info` DB markers and `/health/readiness`.
   */
  public async checkStoreModelInDb(
    detailedModels?: LiteLlmDetailedModelInfo[] | null,
  ): Promise<GatewayDbReadinessResult> {
    if (!this.isRemote) {
      return { storeModelInDb: false, dbConnected: false, detail: 'offline' };
    }

    const models = detailedModels !== undefined ? detailedModels : await this.listDetailedModels();
    if (models && models.some((m) => m.isDbModel)) {
      return { storeModelInDb: true, dbConnected: true };
    }

    try {
      const res = await this.getLiteLlm('/health/readiness', 3_000);
      if (res.ok) {
        const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const dbStr = typeof raw.db === 'string' ? raw.db.trim() : '';
        const explicitFlag = raw.store_model_in_db;
        if (explicitFlag === false) {
          return {
            storeModelInDb: false,
            dbConnected: !/not connected|disconnected|false|none/i.test(dbStr),
            detail: 'general_settings.store_model_in_db is false',
          };
        }
        if (dbStr && /not connected|disconnected|false|none/i.test(dbStr)) {
          return {
            storeModelInDb: false,
            dbConnected: false,
            detail: `LiteLLM DB status: ${dbStr}`,
          };
        }
        if (explicitFlag === true || (dbStr && /connected/i.test(dbStr))) {
          return { storeModelInDb: true, dbConnected: true, detail: dbStr || undefined };
        }
      } else {
        await res.text().catch(() => '');
      }
    } catch {
      // Ignore transient readiness endpoint failure and evaluate from detailedModels below
    }

    return {
      storeModelInDb: false,
      dbConnected: false,
      detail:
        models !== null
          ? 'No DB-backed models detected and /health/readiness did not report a connected DB.'
          : 'Gateway unreachable.',
    };
  }

  /**
   * Lists detailed model route metadata from LiteLLM OSS `GET /model/info` (5s timeout).
   * Strictly extracts safe routing metadata only — NEVER returns `api_key` or secret material.
   */
  public async listDetailedModels(): Promise<LiteLlmDetailedModelInfo[] | null> {
    if (!this.isRemote) return null;
    try {
      const res = await this.getLiteLlm('/model/info', 5_000);
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as
        | { data?: unknown }
        | unknown[]
        | null;
      const rawItems = Array.isArray(body)
        ? body
        : body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
          ? ((body as { data: unknown[] }).data)
          : null;
      if (!rawItems) return null;

      const results: LiteLlmDetailedModelInfo[] = [];
      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const modelName = typeof item.model_name === 'string' ? item.model_name.trim() : '';
        if (!modelName) continue;

        const modelInfo =
          item.model_info && typeof item.model_info === 'object'
            ? (item.model_info as Record<string, unknown>)
            : null;
        const litellmParams =
          item.litellm_params && typeof item.litellm_params === 'object'
            ? (item.litellm_params as Record<string, unknown>)
            : null;

        const litellmModelId =
          typeof modelInfo?.id === 'string' && modelInfo.id.trim().length > 0
            ? modelInfo.id.trim()
            : null;
        const upstreamModel =
          typeof litellmParams?.model === 'string' && litellmParams.model.trim().length > 0
            ? litellmParams.model.trim()
            : null;
        const apiBase =
          typeof litellmParams?.api_base === 'string' && litellmParams.api_base.trim().length > 0
            ? litellmParams.api_base.trim()
            : null;
        const isDbModel = modelInfo?.db_model === true;

        results.push({
          modelName,
          litellmModelId,
          upstreamModel,
          apiBase,
          isDbModel,
        });
      }
      return results;
    } catch {
      return null;
    }
  }

  /**
   * Queries live served model IDs from LiteLLM OSS `GET /v1/models` (cached 60 seconds).
   * Returns `null` when running locally or if the gateway cannot be queried, so callers
   * can distinguish unrouted catalog entries from offline states cleanly.
   */
  public async listServedModels(): Promise<Set<string> | null> {
    return (await this.readServedModels())?.ids ?? null;
  }

  /** Same as `listServedModels`, with the limits the Gateway found for each model. */
  public async readServedModels(): Promise<LiteLlmServedModels | null> {
    if (!this.isRemote) return null;
    const nowMs = this.now();
    if (this.cachedServedModels && nowMs < this.cachedServedModels.expiresAtMs) {
      return this.cachedServedModels.served;
    }
    try {
      const res = await this.getLiteLlm('/v1/models', 5_000);
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: Array<Record<string, unknown> & { id?: string }> };
      const served: LiteLlmServedModels = { ids: new Set(), limits: new Map() };
      for (const item of body.data ?? []) {
        const id = item?.id?.trim();
        if (!id) continue;
        const canonicalId = resolveModelAlias(id);
        served.ids.add(id);
        served.ids.add(canonicalId);
        const limits = parseServedModelLimits(item);
        if (!limits) continue;
        served.limits.set(id, limits);
        if (!served.limits.has(canonicalId)) served.limits.set(canonicalId, limits);
      }
      this.cachedServedModels = { expiresAtMs: this.now() + 60_000, served };
      return served;
    } catch {
      return null;
    }
  }

  /**
   * Fetches dynamic Vertex AI Model Garden pricing hints from LiteLLM Gateway's bundled
   * `litellm.model_cost` registry via `GET /agy-internal/pricing-hints` (master-key + Cloud Run
   * IAM OIDC authenticated, 3s timeout, 10m in-memory cache).
   * Returns `null` gracefully when Gateway is local/offline, unreachable, or returns non-2xx.
   */
  public async fetchPricingHints(
    opts: { forceRefresh?: boolean } = {},
  ): Promise<LiteLlmPricingHintsMap | null> {
    if (!this.isRemote) return null;
    const nowMs = this.now();
    if (!opts.forceRefresh && this.cachedPricingHints && nowMs < this.cachedPricingHints.expiresAtMs) {
      return this.cachedPricingHints.hints;
    }
    try {
      const res = await this.getLiteLlm('/agy-internal/pricing-hints', PRICING_HINTS_TIMEOUT_MS);
      if (!res.ok) {
        await res.text().catch(() => '');
        return null;
      }
      const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
      }
      const container = (
        raw.hints && typeof raw.hints === 'object' && !Array.isArray(raw.hints)
          ? raw.hints
          : raw.pricingHints && typeof raw.pricingHints === 'object' && !Array.isArray(raw.pricingHints)
            ? raw.pricingHints
            : raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)
              ? raw.models
              : raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
                ? raw.data
                : raw
      ) as Record<string, unknown>;

      const parsed: LiteLlmPricingHintsMap = {};
      for (const [rawKey, rawVal] of Object.entries(container)) {
        if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
        const rec = rawVal as Record<string, unknown>;
        const inputVal = Number(rec.inputUsdPer1m ?? rec.input_usd_per_1m);
        const outputVal = Number(rec.outputUsdPer1m ?? rec.output_usd_per_1m);
        if (!Number.isFinite(inputVal) || inputVal < 0 || !Number.isFinite(outputVal) || outputVal < 0) {
          continue;
        }
        const rawCached = rec.cachedInputUsdPer1m ?? rec.cached_input_usd_per_1m;
        const cachedNum = rawCached !== undefined && rawCached !== null ? Number(rawCached) : null;
        const rawThinking = rec.thinkingOutputUsdPer1m ?? rec.thinking_output_usd_per_1m;
        const thinkingNum =
          rawThinking !== undefined && rawThinking !== null ? Number(rawThinking) : null;
        const rawMaxInput = rec.maxInputTokens ?? rec.max_input_tokens;
        const maxInputNum =
          rawMaxInput !== undefined && rawMaxInput !== null ? Number(rawMaxInput) : null;

        const hint: LiteLlmPricingHint = {
          inputUsdPer1m: Number(inputVal.toFixed(6)),
          outputUsdPer1m: Number(outputVal.toFixed(6)),
          ...(cachedNum !== null && Number.isFinite(cachedNum) && cachedNum >= 0
            ? { cachedInputUsdPer1m: Number(cachedNum.toFixed(6)) }
            : {}),
          ...(thinkingNum !== null && Number.isFinite(thinkingNum) && thinkingNum >= 0
            ? { thinkingOutputUsdPer1m: Number(thinkingNum.toFixed(6)) }
            : {}),
          ...(maxInputNum !== null && Number.isFinite(maxInputNum) && maxInputNum > 0
            ? { maxInputTokens: Math.floor(maxInputNum) }
            : {}),
        };
        const lowerKey = rawKey.trim().toLowerCase();
        if (!lowerKey) continue;
        parsed[lowerKey] = hint;
      }

      this.cachedPricingHints = {
        expiresAtMs: this.now() + PRICING_HINTS_CACHE_TTL_MS,
        hints: parsed,
      };
      return parsed;
    } catch {
      return null;
    }
  }
}
