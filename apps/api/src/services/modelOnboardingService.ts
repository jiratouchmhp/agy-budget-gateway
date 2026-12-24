import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { FastifyRequest } from 'fastify';
import {
  GCP_PROJECT_ID_REGEX,
  SAFE_HTTP_HEADER_NAME_REGEX,
  SAFE_SECRET_MANAGER_REF_REGEX,
  computeCostBreakdown,
  containsEnvInterpolation,
  isForbiddenCustomHeaderName,
  resolveModelAlias,
  validateModelApiBaseUrl,
  type ModelBillingReconciliation,
  type ModelCandidateTestCheck,
  type ModelCandidateTestInput,
  type ModelCandidateTestResponse,
  type ModelDeploymentBackend,
  type ModelEgressBoundary,
  type ModelGardenDedicatedEndpoint,
  type ModelGardenDiscoveryResponse,
  type ModelGardenPreset,
  type ModelLifecycleStatus,
  type ModelOnboardingReadinessCheck,
  type ModelOnboardingReadinessResponse,
  type ModelPreFlightStatus,
  type ModelProvider,
  type ModelTier,
  type ModelWireProtocol,
  type ProviderCredential,
  type ProviderCredentialStorageMode,
  type ProviderCredentialTestResponse,
  type TestProviderCredentialInput,
  type User,
} from '@agy/shared';
import { getAuthenticatedUser, type AppServices } from '../routes/context.js';
import type { FetchImpl, LiteLlmRegisterModelPayload } from './litellmClient.js';

const GCE_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_TIMEOUT_MS = 2_000;
const EXTERNAL_PROBE_TIMEOUT_MS = 10_000;
const DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_PREFLIGHT_TOKEN_TTL_SECONDS = 900; // 15 minutes
const MVT_PREFIX = 'mvt2';
const SAFE_VERTEX_LOCATION_REGEX = /^[a-z][a-z0-9-]{1,63}$/;
const SAFE_SECRET_ID_REGEX = /^projects\/([a-z0-9-]{4,64})\/secrets\/([A-Za-z0-9_-]{3,128})(?:\/versions\/([0-9]+|latest))?$/;
const VERTEX_ENDPOINT_PATH_REGEX =
  /^projects\/([a-z0-9-]{4,64})\/locations\/([a-z][a-z0-9-]{1,63})\/endpoints\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;

const DEFAULT_EXTERNAL_API_BASES: Partial<Record<ModelProvider, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  xai: 'https://api.x.ai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  mistral: 'https://api.mistral.ai/v1',
  meta: 'https://api.llama.com/compat/v1',
  google: 'https://generativelanguage.googleapis.com',
  groq: 'https://api.groq.com/openai/v1',
  together: 'https://api.together.xyz/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
};

const MODEL_GARDEN_DISCOVERY_PUBLISHERS = [
  'google',
  'anthropic',
  'meta',
  'mistralai',
  'deepseek-ai',
  'qwen',
  'openai',
  'xai',
] as const;

const DISCOVERY_MAX_EXTRA_MODELS = 200;
const DISCOVERY_MAX_PAGES_PER_PUBLISHER = 5;

export type DnsLookupAllFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

let dnsLookupOverride: DnsLookupAllFn | null = null;

/**
 * Allows unit tests to inject a deterministic DNS resolver for SSRF / DNS-rebinding checks
 * without weakening production DNS resolution.
 */
export function setDnsLookupForTests(fn: DnsLookupAllFn | null): void {
  dnsLookupOverride = fn;
}

export function isCredentialExpired(
  cred: Pick<ProviderCredential, 'expiresAt'> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!cred?.expiresAt) return false;
  const expMs = Date.parse(cred.expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

// ---------------------------------------------------------------------------
// 1. Curated Model Garden Presets (1P Gemini 4 + 3P Vertex AI Model Garden MaaS)
// ---------------------------------------------------------------------------

export const CURATED_MODEL_GARDEN_PRESETS: ModelGardenPreset[] = [
  // 1P Google Gemini 4 (Vertex AI Model Garden, Native GenAI)
  {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
    tier: 'flash',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
    defaultLocation: 'global',
    inputUsdPer1m: 1.5,
    outputUsdPer1m: 7.5,
    cachedInputUsdPer1m: 0.075,
    thinkingOutputUsdPer1m: 7.5,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'High-throughput 1P Gemini 4 Flash workhorse and default 90% auto-downgrade safety target on Vertex AI PAYG.',
  },
  {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-neon',
    defaultLocation: 'global',
    inputUsdPer1m: 3.0,
    outputUsdPer1m: 15.0,
    cachedInputUsdPer1m: 0.15,
    thinkingOutputUsdPer1m: 15.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Balanced 1P Gemini 4 Pro reasoning and agentic coding model served via keyless Vertex AI ADC.',
  },
  {
    modelId: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    provider: 'google',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-carbon',
    defaultLocation: 'global',
    inputUsdPer1m: 4.0,
    outputUsdPer1m: 20.0,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 20.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Frontier 1P Gemini 4 orchestrator for multi-step repository planning and complex architectural synthesis.',
  },
  {
    modelId: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    provider: 'google',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-argon',
    defaultLocation: 'global',
    inputUsdPer1m: 4.0,
    outputUsdPer1m: 20.0,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 20.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Frontier 1P Gemini 4 deep-reasoning model for long-horizon analysis and verification workflows.',
  },

  // 3P Partner Models via Vertex AI Model Garden MaaS (in-perimeter GCP billing & ADC)
  {
    modelId: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    provider: 'anthropic',
    tier: 'flash_lite',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'anthropic',
    upstreamModelId: 'vertex_ai/claude-haiku-5-5',
    defaultLocation: 'global',
    inputUsdPer1m: 0.1,
    outputUsdPer1m: 0.5,
    cachedInputUsdPer1m: 0.01,
    thinkingOutputUsdPer1m: 0.5,
    longContextThreshold: 100_000,
    longContextMultiplier: 5.0,
    description:
      'Low-latency Anthropic Claude Haiku 5.5 served in-perimeter through Vertex AI Model Garden MaaS.',
  },
  {
    modelId: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'anthropic',
    upstreamModelId: 'vertex_ai/claude-sonnet-5-5',
    defaultLocation: 'global',
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.1,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Anthropic Claude Sonnet 5.5 on Vertex AI Model Garden with unified GCP Cloud Billing and ADC auth.',
  },
  {
    modelId: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    provider: 'anthropic',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'anthropic',
    upstreamModelId: 'vertex_ai/claude-opus-5-5',
    defaultLocation: 'global',
    inputUsdPer1m: 4.0,
    outputUsdPer1m: 20.0,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 20.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Frontier Anthropic Claude Opus 5.5 via Vertex AI Model Garden MaaS for high-complexity engineering.',
  },
  {
    modelId: 'claude-fable-5-2',
    displayName: 'Claude Fable 5.2',
    provider: 'anthropic',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'anthropic',
    upstreamModelId: 'vertex_ai/claude-fable-5-2',
    defaultLocation: 'global',
    inputUsdPer1m: 8.0,
    outputUsdPer1m: 40.0,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 40.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Maximum-capability Anthropic Claude Fable 5.2 served via Vertex AI Model Garden MaaS.',
  },
  {
    modelId: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    provider: 'openai',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'openai',
    upstreamModelId: 'vertex_ai/openai/gpt-6.2-sol',
    defaultLocation: 'global',
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.1,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 272_000,
    longContextMultiplier: 2.0,
    description:
      'OpenAI GPT-6.2 Sol served through Vertex AI Model Garden MaaS with in-perimeter GCP billing.',
  },
  {
    modelId: 'gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    provider: 'openai',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'openai',
    upstreamModelId: 'vertex_ai/openai/gpt-6.3-astra',
    defaultLocation: 'global',
    inputUsdPer1m: 8.0,
    outputUsdPer1m: 40.0,
    cachedInputUsdPer1m: 0.4,
    thinkingOutputUsdPer1m: 40.0,
    longContextThreshold: 272_000,
    longContextMultiplier: 2.0,
    description:
      'Frontier OpenAI GPT-6.3 Astra via Vertex AI Model Garden MaaS for high-stakes synthesis and coding.',
  },
  {
    modelId: 'grok-4.7',
    displayName: 'Grok 4.7',
    provider: 'xai',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'openai',
    upstreamModelId: 'vertex_ai/xai/grok-4.7',
    defaultLocation: 'global',
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 6.0,
    cachedInputUsdPer1m: 0.5,
    thinkingOutputUsdPer1m: 6.0,
    longContextThreshold: 200_000,
    longContextMultiplier: 2.0,
    description:
      'xAI Grok 4.7 served in-perimeter via Vertex AI Model Garden MaaS using keyless GCP ADC.',
  },
  {
    modelId: 'llama-4-maverick-maas',
    displayName: 'Llama 4 Maverick (MaaS)',
    provider: 'meta',
    tier: 'flash',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'openai',
    upstreamModelId: 'vertex_ai/meta/llama-4-maverick-17b-128e-instruct-maas',
    defaultLocation: 'us-east5',
    inputUsdPer1m: 0.35,
    outputUsdPer1m: 1.15,
    cachedInputUsdPer1m: 0.09,
    thinkingOutputUsdPer1m: 1.15,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    description:
      'Meta Llama 4 Maverick open-weight MoE hosted on Vertex AI Model Garden MaaS (OpenAI-compatible).',
  },
  {
    modelId: 'deepseek-r1-maas',
    displayName: 'DeepSeek R1 (MaaS)',
    provider: 'deepseek',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'openai',
    upstreamModelId: 'vertex_ai/deepseek-ai/deepseek-r1-0528-maas',
    defaultLocation: 'us-central1',
    inputUsdPer1m: 1.35,
    outputUsdPer1m: 5.4,
    cachedInputUsdPer1m: 0.27,
    thinkingOutputUsdPer1m: 5.4,
    longContextThreshold: 128_000,
    longContextMultiplier: 1.0,
    description:
      'DeepSeek R1 reasoning model hosted inside GCP VPC perimeter via Vertex AI Model Garden MaaS.',
  },
  {
    modelId: 'mistral-large-maas',
    displayName: 'Mistral Large (MaaS)',
    provider: 'mistral',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'openai',
    upstreamModelId: 'vertex_ai/mistralai/mistral-large-2411',
    defaultLocation: 'us-central1',
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 6.0,
    cachedInputUsdPer1m: 0.5,
    thinkingOutputUsdPer1m: 6.0,
    longContextThreshold: 128_000,
    longContextMultiplier: 1.0,
    description:
      'Mistral Large enterprise multilingual model hosted via Vertex AI Model Garden MaaS.',
  },
];

// ---------------------------------------------------------------------------
// Exported Interfaces & Types
// ---------------------------------------------------------------------------

export interface CandidateSpecCredentialSnapshot {
  secretManagerRef?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  keyFingerprintSha256?: string | null;
  status?: string | null;
  expiresAt?: string | null;
}

export interface CandidateSpecFingerprintInput {
  modelId: string;
  provider?: ModelProvider | null;
  deploymentBackend?: ModelDeploymentBackend | null;
  wireProtocol?: ModelWireProtocol | null;
  upstreamModelId?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexEndpointId?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  awsRegion?: string | null;
  credentialId?: string | null;
  allowKeylessAuth?: boolean | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  inlineApiKey?: string | null;
  boundCredential?: CandidateSpecCredentialSnapshot | null;
  defaultLocation?: string | null;
}

export type ModelVerificationTokenResult =
  | { valid: true; testedAt: string; latencyMs: number }
  | {
      valid: false;
      code:
        | 'PREFLIGHT_TOKEN_INVALID'
        | 'PREFLIGHT_TOKEN_EXPIRED'
        | 'PREFLIGHT_SPEC_MISMATCH';
      reason: string;
    };

export type SafeApiBaseResult =
  | { ok: true; normalized: string | null; isPrivate?: boolean }
  | { ok: false; error: string };

export interface ModelBoundaryClassification {
  egressBoundary: ModelEgressBoundary;
  billingReconciliation: ModelBillingReconciliation;
  defaultWireProtocol: ModelWireProtocol;
}

export interface LiteLlmModelPayloadSpec {
  modelId: string;
  provider: ModelProvider;
  deploymentBackend?: ModelDeploymentBackend;
  wireProtocol?: ModelWireProtocol;
  upstreamModelId?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexEndpointId?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  awsRegion?: string | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  allowKeylessAuth?: boolean;
  enabled?: boolean;
  lifecycleStatus?: ModelLifecycleStatus;
  inputUsdPer1m?: number;
  outputUsdPer1m?: number;
  cachedInputUsdPer1m?: number;
  longContextThreshold?: number;
  longContextMultiplier?: number;
}

export interface BuildLiteLlmModelPayloadOptions {
  defaultProjectId?: string | null;
  defaultLocation?: string | null;
  resolvedApiKey?: string | null;
  secretManagerRef?: string | null;
  litellmCredentialName?: string | null;
  apiVersion?: string | null;
  overrideModelName?: string | null;
  allowPrivateVpc?: boolean;
  allowedPrivateHosts?: readonly string[];
}

export interface DiscoverModelGardenOptions {
  projectId?: string | null;
  location?: string | null;
  includeNonChat?: boolean;
  fetchImpl?: FetchImpl;
}

const NON_CHAT_MEDIA_MODEL_REGEX =
  /(^|[-_])(tts|image|imagen|veo|embedding|chirp|lyria|audio|live-.*audio|medlm|translation)([-_]|$)/i;

export function isNonChatSpecializedModel(modelId: string): boolean {
  return NON_CHAT_MEDIA_MODEL_REGEX.test(modelId.trim());
}

export type ModelCandidateLiveTestInput = ModelCandidateTestInput & {
  allowExisting?: boolean;
};

// ---------------------------------------------------------------------------
// Internal Utilities (Redaction, Normalization, GCP Metadata ADC)
// ---------------------------------------------------------------------------

function normalizeNullableString(val: string | null | undefined): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNullableLower(val: string | null | undefined): string | null {
  const s = normalizeNullableString(val);
  return s ? s.toLowerCase() : null;
}

function normalizeUrlForFingerprint(raw: string | null | undefined): string | null {
  const s = normalizeNullableString(raw);
  if (!s) return null;
  try {
    const parsed = new URL(s);
    const serialized = parsed.pathname === '/' ? parsed.origin : parsed.toString().replace(/\/+$/, '');
    return serialized;
  } catch {
    return s.replace(/\/+$/, '');
  }
}

function hasControlChars(val: string): boolean {
  return /[\r\n\0]/.test(val);
}

function redactSecretsFromText(text: string, candidateSecret?: string | null): string {
  let out = text;
  if (candidateSecret && candidateSecret.trim().length >= 4) {
    const raw = candidateSecret.trim();
    const encoded = encodeURIComponent(raw);
    out = out.split(raw).join('[REDACTED]');
    if (encoded !== raw) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(/AIza[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/xai-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]');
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

export function resolveDeploymentGcpProjectId(services: AppServices): string | null {
  const candidates = [
    process.env.GCP_PROJECT_ID,
    process.env.GOOGLE_CLOUD_PROJECT,
    services.config.bqFinopsTable ? services.config.bqFinopsTable.split('.')[0] : '',
    services.config.recaptchaProjectId,
  ];
  for (const raw of candidates) {
    const trimmed = (raw ?? '').trim();
    if (trimmed && GCP_PROJECT_ID_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export function resolveDefaultGcpRegion(): string {
  const raw = (
    process.env.GCP_REGION ||
    process.env.VERTEX_LOCATION ||
    process.env.MODEL_ARMOR_LOCATION ||
    'us-central1'
  ).trim();
  return SAFE_VERTEX_LOCATION_REGEX.test(raw) ? raw : 'us-central1';
}

/**
 * Single source of truth for resolving effective Vertex AI location across pre-flight probe,
 * candidate fingerprinting, model creation, PATCH, promotion, sync-gateway, and key rotation.
 * Forbids `vertexLocation === 'global'` for `vertex_dedicated_endpoint`.
 */
export function resolveEffectiveVertexLocation(
  spec: {
    modelId?: string | null;
    deploymentBackend?: ModelDeploymentBackend | null;
    vertexLocation?: string | null;
    vertexEndpointId?: string | null;
  },
  defaultGcpRegion: string = resolveDefaultGcpRegion(),
): string {
  const backend: ModelDeploymentBackend = spec.deploymentBackend ?? 'vertex_model_garden_maas';
  const explicitLocation = normalizeNullableLower(spec.vertexLocation);
  const safeRegion =
    defaultGcpRegion &&
    SAFE_VERTEX_LOCATION_REGEX.test(defaultGcpRegion.trim().toLowerCase()) &&
    defaultGcpRegion.trim().toLowerCase() !== 'global'
      ? defaultGcpRegion.trim().toLowerCase()
      : 'us-central1';

  if (backend === 'vertex_dedicated_endpoint') {
    const rawEndpoint = normalizeNullableString(spec.vertexEndpointId);
    const epMatch = rawEndpoint ? VERTEX_ENDPOINT_PATH_REGEX.exec(rawEndpoint) : null;
    const parsedLocation = epMatch ? epMatch[2].toLowerCase() : null;
    const resolved = explicitLocation ?? parsedLocation ?? safeRegion;
    if (resolved === 'global') {
      throw new Error(
        `Vertex AI Dedicated Endpoints do not support vertexLocation='global'. Specify a regional GCP location (e.g. '${safeRegion}').`,
      );
    }
    if (!SAFE_VERTEX_LOCATION_REGEX.test(resolved)) {
      throw new Error(`Invalid Vertex AI location '${resolved}'.`);
    }
    return resolved;
  }

  if (backend === 'vertex_model_garden_maas') {
    const normalizedId = normalizeNullableLower(spec.modelId);
    const preset = normalizedId
      ? CURATED_MODEL_GARDEN_PRESETS.find((p) => p.modelId.toLowerCase() === normalizedId)
      : undefined;
    const resolved = explicitLocation ?? preset?.defaultLocation ?? 'global';
    if (!SAFE_VERTEX_LOCATION_REGEX.test(resolved)) {
      throw new Error(`Invalid Vertex AI location '${resolved}'.`);
    }
    return resolved;
  }

  return explicitLocation ?? '';
}

function shouldAttemptMetadataFetch(services: AppServices, explicitFetch?: FetchImpl): boolean {
  if (explicitFetch || services.oidcFetchImpl) {
    return true;
  }
  if (services.config.nodeEnv === 'test') {
    return false;
  }
  return true;
}

async function fetchGcpMetadataAccessToken(
  services: AppServices,
  explicitFetch?: FetchImpl,
): Promise<{ token: string | null; latencyMs: number; error: string | null }> {
  const startedMs = Date.now();
  if (!shouldAttemptMetadataFetch(services, explicitFetch)) {
    return {
      token: null,
      latencyMs: 0,
      error: 'GCE metadata server skipped in offline test environment',
    };
  }
  const fetchFn: FetchImpl = explicitFetch ?? services.oidcFetchImpl ?? ((u, init) => fetch(u, init));
  try {
    const res = await fetchFn(GCE_METADATA_TOKEN_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    const latencyMs = Math.max(1, Date.now() - startedMs);
    if (!res.ok) {
      return {
        token: null,
        latencyMs,
        error: `GCE metadata token endpoint returned HTTP ${res.status}`,
      };
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: unknown };
    const token = typeof body.access_token === 'string' ? body.access_token.trim() : '';
    if (!token) {
      return {
        token: null,
        latencyMs,
        error: 'GCE metadata response did not include an access_token',
      };
    }
    return { token, latencyMs, error: null };
  } catch (err) {
    return {
      token: null,
      latencyMs: Math.max(1, Date.now() - startedMs),
      error: err instanceof Error ? err.message : 'GCE metadata server unreachable',
    };
  }
}

export function validateExternalSecretManagerRef(
  secretRef: string | null | undefined,
  expectedProjectId?: string | null,
):
  | { ok: true; canonicalRef: string; secretMetadataPath: string; projectId: string; secretId: string }
  | { ok: false; error: string; remediation: string } {
  const trimmed = normalizeNullableString(secretRef);
  if (!trimmed) {
    return {
      ok: false,
      error: 'GCP Secret Manager reference is required.',
      remediation: 'Provide projects/<project-id>/secrets/agy-ext-<name>/versions/latest.',
    };
  }
  if (containsEnvInterpolation(trimmed)) {
    return {
      ok: false,
      error: 'Environment variable interpolation (os.environ/ or ${...}) is forbidden in Secret Manager references.',
      remediation: 'Provide an explicit Secret Manager resource path starting with projects/<project>/secrets/agy-ext-.',
    };
  }
  if (hasControlChars(trimmed) || /\s/.test(trimmed) || trimmed.includes('..') || /[\\?#%]/.test(trimmed)) {
    return {
      ok: false,
      error: 'Secret Manager reference contains invalid whitespace, control characters, or path traversal sequences.',
      remediation: 'Use the exact canonical format projects/<project>/secrets/agy-ext-<name>/versions/latest.',
    };
  }
  if (!SAFE_SECRET_MANAGER_REF_REGEX.test(trimmed)) {
    return {
      ok: false,
      error:
        'Secret Manager reference must match projects/<project>/secrets/<secret>[/versions/<version|latest>].',
      remediation: 'Example: projects/my-gcp-project/secrets/agy-ext-openai-key/versions/latest',
    };
  }
  const match = SAFE_SECRET_ID_REGEX.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: 'Malformed GCP Secret Manager resource path.',
      remediation: 'Example: projects/my-gcp-project/secrets/agy-ext-openai-key/versions/latest',
    };
  }
  const refProject = match[1];
  const secretId = match[2];
  const version = match[3] || 'latest';

  if (!secretId.startsWith('agy-ext-')) {
    return {
      ok: false,
      error: `Secret '${secretId}' must start with the 'agy-ext-' prefix (platform secrets are blocked).`,
      remediation:
        'Create external provider API keys in Secret Manager with the prefix agy-ext- (e.g. agy-ext-openai-prod).',
    };
  }
  const expectedProj = normalizeNullableString(expectedProjectId);
  if (expectedProj && refProject !== expectedProj) {
    return {
      ok: false,
      error: `Cross-project Secret Manager references are forbidden (expected project '${expectedProj}', got '${refProject}').`,
      remediation: `Store the agy-ext-* secret inside deployment project '${expectedProj}'.`,
    };
  }
  return {
    ok: true,
    canonicalRef: `projects/${refProject}/secrets/${secretId}/versions/${version}`,
    secretMetadataPath: `projects/${refProject}/secrets/${secretId}`,
    projectId: refProject,
    secretId,
  };
}

// ---------------------------------------------------------------------------
// 2. Pre-Flight Verification Token (Server-Side Hard Gate, mvt2)
// ---------------------------------------------------------------------------

function canonicalizeExtraHeadersForFingerprint(
  headers: Record<string, string> | null | undefined,
): Array<[string, string]> | null {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return null;
  const entries = Object.entries(headers)
    .map(([k, v]): [string, string] => [k.trim().toLowerCase(), String(v)])
    .filter(([k]) => k.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? entries : null;
}

export function computeCandidateSpecFingerprint(spec: CandidateSpecFingerprintInput): string {
  const deploymentBackend: ModelDeploymentBackend =
    spec.deploymentBackend ?? 'vertex_model_garden_maas';
  const boundaries = classifyModelBoundaries(deploymentBackend, spec.provider ?? undefined);
  const wireProtocol: ModelWireProtocol = spec.wireProtocol ?? boundaries.defaultWireProtocol;
  const defaultLoc = spec.defaultLocation ?? resolveDefaultGcpRegion();

  let resolvedVertexLocation: string | null = null;
  if (
    deploymentBackend === 'vertex_model_garden_maas' ||
    deploymentBackend === 'vertex_dedicated_endpoint'
  ) {
    try {
      resolvedVertexLocation = resolveEffectiveVertexLocation(spec, defaultLoc);
    } catch {
      resolvedVertexLocation = normalizeNullableLower(spec.vertexLocation) ?? 'invalid';
    }
  }

  const trimmedInlineKey = normalizeNullableString(spec.inlineApiKey);
  const inlineApiKeySha256 = trimmedInlineKey
    ? crypto.createHash('sha256').update(trimmedInlineKey).digest('hex')
    : null;

  const credSnap = spec.boundCredential
    ? {
        secretManagerRef: normalizeNullableString(spec.boundCredential.secretManagerRef),
        apiBase: normalizeUrlForFingerprint(spec.boundCredential.apiBase),
        apiVersion: normalizeNullableString(spec.boundCredential.apiVersion),
        keyFingerprintSha256: normalizeNullableString(spec.boundCredential.keyFingerprintSha256),
        status: normalizeNullableString(spec.boundCredential.status),
        expiresAt: normalizeNullableString(spec.boundCredential.expiresAt),
      }
    : null;

  const canonical = {
    modelId: spec.modelId.trim().toLowerCase(),
    provider: spec.provider ?? null,
    deploymentBackend,
    wireProtocol,
    upstreamModelId: normalizeNullableString(spec.upstreamModelId),
    vertexProject: normalizeNullableLower(spec.vertexProject),
    resolvedVertexLocation,
    vertexEndpointId: normalizeNullableString(spec.vertexEndpointId),
    apiBase: normalizeUrlForFingerprint(spec.apiBase),
    apiVersion: normalizeNullableString(spec.apiVersion),
    awsRegion: normalizeNullableLower(spec.awsRegion),
    credentialId: normalizeNullableString(spec.credentialId),
    allowKeylessAuth: Boolean(spec.allowKeylessAuth),
    extraHeaders: canonicalizeExtraHeadersForFingerprint(spec.extraHeaders),
    authHeaderName: normalizeNullableString(spec.authHeaderName),
    authHeaderPrefix:
      spec.authHeaderPrefix === undefined || spec.authHeaderPrefix === null
        ? null
        : spec.authHeaderPrefix,
    inlineApiKeySha256,
    boundCredentialSnapshot: credSnap,
  };

  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function resolveVerificationActorId(req?: FastifyRequest): string | null {
  if (!req) return null;
  const authUser = getAuthenticatedUser(req);
  if (!authUser) return null;
  return authUser.userId || authUser.email || null;
}

export function signModelVerificationToken(
  secret: string,
  fingerprint: string,
  meta: {
    testedAt: string;
    latencyMs: number;
    actorUserId?: string | null;
    ttlSeconds?: number;
    nowMs?: number;
  },
): { token: string; expiresAt: string } {
  const ttlSec =
    typeof meta.ttlSeconds === 'number' && Number.isFinite(meta.ttlSeconds)
      ? Math.floor(meta.ttlSeconds)
      : DEFAULT_PREFLIGHT_TOKEN_TTL_SECONDS;
  const nowSec = Math.floor((meta.nowMs ?? Date.now()) / 1000);
  const expSec = nowSec + ttlSec;

  const payload = {
    v: 2,
    fp: fingerprint,
    sub: normalizeNullableString(meta.actorUserId),
    iat: nowSec,
    exp: expSec,
    testedAt: meta.testedAt,
    latencyMs: Math.max(0, Math.round(meta.latencyMs)),
  };

  const payloadB64u = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${MVT_PREFIX}.${payloadB64u}`;
  const sigB64u = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');

  return {
    token: `${signingInput}.${sigB64u}`,
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

export function verifyModelVerificationToken(
  secret: string,
  token: string,
  expectedFingerprint: string,
  nowMsOrOpts: number | { nowMs?: number; actorUserId?: string | null } = Date.now(),
): ModelVerificationTokenResult {
  const nowMs =
    typeof nowMsOrOpts === 'number' ? nowMsOrOpts : (nowMsOrOpts.nowMs ?? Date.now());
  const expectedActor =
    typeof nowMsOrOpts === 'object' && nowMsOrOpts !== null
      ? normalizeNullableString(nowMsOrOpts.actorUserId)
      : null;

  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (!secret || !trimmed) {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_INVALID',
      reason: 'Pre-flight verification token is missing.',
    };
  }

  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== MVT_PREFIX || !parts[1] || !parts[2]) {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_INVALID',
      reason: 'Pre-flight verification token format is invalid.',
    };
  }

  const [, payloadB64u, sigB64u] = parts;
  const signingInput = `${MVT_PREFIX}.${payloadB64u}`;
  const expectedSigBuf = crypto.createHmac('sha256', secret).update(signingInput).digest();
  let providedSigBuf: Buffer;
  try {
    providedSigBuf = Buffer.from(sigB64u, 'base64url');
  } catch {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_INVALID',
      reason: 'Pre-flight verification token signature encoding is invalid.',
    };
  }

  if (
    providedSigBuf.length !== expectedSigBuf.length ||
    providedSigBuf.toString('base64url') !== sigB64u ||
    !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)
  ) {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_INVALID',
      reason: 'Pre-flight verification token signature verification failed.',
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const rawJson = Buffer.from(payloadB64u, 'base64url').toString('utf8');
    const obj = JSON.parse(rawJson) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('non-object');
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_INVALID',
      reason: 'Pre-flight verification token payload could not be decoded.',
    };
  }

  const version = parsed.v;
  const fp = typeof parsed.fp === 'string' ? parsed.fp : '';
  const tokenActor = typeof parsed.sub === 'string' && parsed.sub.trim() ? parsed.sub.trim() : null;
  const exp = typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : NaN;
  const testedAt = typeof parsed.testedAt === 'string' ? parsed.testedAt : '';
  const latencyMs =
    typeof parsed.latencyMs === 'number' && Number.isFinite(parsed.latencyMs)
      ? parsed.latencyMs
      : 0;

  if (version !== 2 || !fp || !Number.isFinite(exp) || !testedAt) {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_INVALID',
      reason: 'Pre-flight verification token is missing required claims.',
    };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec >= exp) {
    return {
      valid: false,
      code: 'PREFLIGHT_TOKEN_EXPIRED',
      reason:
        'Pre-flight verification token has expired (15-minute validity window). Re-run Test Connection before publishing.',
    };
  }

  // Enforce actor binding whenever token carries a subject claim
  if (tokenActor !== null) {
    if (!expectedActor) {
      return {
        valid: false,
        code: 'PREFLIGHT_TOKEN_INVALID',
        reason:
          'Pre-flight verification token is bound to an authenticated operator session. Re-run Test Connection.',
      };
    }
    const tokenSubBuf = Buffer.from(tokenActor, 'utf8');
    const expectedSubBuf = Buffer.from(expectedActor, 'utf8');
    if (
      tokenSubBuf.length !== expectedSubBuf.length ||
      !crypto.timingSafeEqual(tokenSubBuf, expectedSubBuf)
    ) {
      return {
        valid: false,
        code: 'PREFLIGHT_TOKEN_INVALID',
        reason:
          'Pre-flight verification token was issued to a different operator. Re-run Test Connection under your own session.',
      };
    }
  }

  const fpBuf = Buffer.from(fp, 'utf8');
  const expectedFpBuf = Buffer.from(expectedFingerprint, 'utf8');
  if (fpBuf.length !== expectedFpBuf.length || !crypto.timingSafeEqual(fpBuf, expectedFpBuf)) {
    return {
      valid: false,
      code: 'PREFLIGHT_SPEC_MISMATCH',
      reason:
        'Model routing parameters or bound credential changed after pre-flight verification. Re-run Test Connection for the current specification.',
    };
  }

  return {
    valid: true,
    testedAt,
    latencyMs,
  };
}

// ---------------------------------------------------------------------------
// 3. Helper Security Functions
// ---------------------------------------------------------------------------

export function maskApiKey(rawKey: string): {
  maskedKeyPreview: string;
  keyFingerprintSha256: string;
} {
  const trimmed = rawKey.trim();
  const keyFingerprintSha256 = crypto.createHash('sha256').update(trimmed).digest('hex');

  let maskedKeyPreview: string;
  if (trimmed.length <= 8) {
    maskedKeyPreview = '****';
  } else if (trimmed.length <= 14) {
    maskedKeyPreview = `${trimmed.slice(0, 3)}...${trimmed.slice(-2)}`;
  } else if (trimmed.length <= 16) {
    maskedKeyPreview = `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
  } else {
    const prefixMatch = /^([a-z]{2,4}-[a-z]{2,6}-)/i.exec(trimmed);
    const prefix = prefixMatch ? prefixMatch[1].slice(0, 10) : trimmed.slice(0, 6);
    maskedKeyPreview = `${prefix}...${trimmed.slice(-4)}`;
  }

  if (maskedKeyPreview === trimmed) {
    maskedKeyPreview = '****';
  }

  return {
    maskedKeyPreview,
    keyFingerprintSha256,
  };
}

export function assertSafeModelApiBase(
  apiBase: string | null | undefined,
  allowPrivateVpcOrOpts:
    | boolean
    | { allowPrivateVpc?: boolean; allowedPrivateHosts?: readonly string[] } = false,
): SafeApiBaseResult {
  const trimmed = normalizeNullableString(apiBase);
  if (!trimmed) {
    return { ok: true, normalized: null, isPrivate: false };
  }

  const opts =
    typeof allowPrivateVpcOrOpts === 'boolean'
      ? { allowPrivateVpc: allowPrivateVpcOrOpts }
      : allowPrivateVpcOrOpts;

  const validated = validateModelApiBaseUrl(trimmed, opts);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  return { ok: true, normalized: validated.normalized, isPrivate: validated.isPrivate };
}

/**
 * Policy-aware SSRF validation with async DNS resolution (`dns.lookup(..., { all: true })`).
 * Prevents DNS rebinding to cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`),
 * loopback (`127.0.0.0/8`, `::1`), or unauthorized RFC1918 targets.
 */
export async function assertSafeModelApiBaseWithDns(
  apiBase: string | null | undefined,
  opts: {
    allowPrivateVpc?: boolean;
    allowedPrivateHosts?: readonly string[];
    dnsLookup?: DnsLookupAllFn;
    skipDnsLookup?: boolean;
  } = {},
): Promise<SafeApiBaseResult> {
  const staticCheck = assertSafeModelApiBase(apiBase, {
    allowPrivateVpc: opts.allowPrivateVpc,
    allowedPrivateHosts: opts.allowedPrivateHosts,
  });
  if (!staticCheck.ok || !staticCheck.normalized) {
    return staticCheck;
  }

  let parsed: URL;
  try {
    parsed = new URL(staticCheck.normalized);
  } catch {
    return { ok: false, error: 'API base URL must be a valid http(s) URL.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    return { ok: false, error: 'API base URL must contain a valid hostname.' };
  }

  // Literal IP addresses were already validated statically by validateModelApiBaseUrl
  if (net.isIP(host) !== 0) {
    return staticCheck;
  }

  const lookupFn = opts.dnsLookup ?? dnsLookupOverride;
  if (opts.skipDnsLookup && !lookupFn) {
    return staticCheck;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = lookupFn
      ? await lookupFn(host)
      : await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    return {
      ok: false,
      error: `DNS resolution failed for API base host '${host}'${code ? ` (${code})` : ''}.`,
    };
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    return {
      ok: false,
      error: `DNS resolution returned no IP addresses for API base host '${host}'.`,
    };
  }

  for (const record of addresses) {
    const rawIp = String(record?.address ?? '').trim();
    if (!rawIp) continue;
    const ipUrl = rawIp.includes(':') ? `https://[${rawIp}]` : `https://${rawIp}`;
    // Validate resolved IP against metadata/loopback/RFC1918 policy (hostname allowlist already checked above)
    const ipCheck = validateModelApiBaseUrl(ipUrl, {
      allowPrivateVpc: Boolean(opts.allowPrivateVpc),
      allowedPrivateHosts: [],
    });
    if (!ipCheck.ok) {
      return {
        ok: false,
        error: `API base host '${host}' resolved to a blocked address (${rawIp}): ${ipCheck.error}`,
      };
    }
  }

  return staticCheck;
}

export function classifyModelBoundaries(
  deploymentBackend: ModelDeploymentBackend = 'vertex_model_garden_maas',
  provider?: ModelProvider,
): ModelBoundaryClassification {
  switch (deploymentBackend) {
    case 'vertex_model_garden_maas': {
      let defaultWireProtocol: ModelWireProtocol = 'genai';
      if (provider === 'anthropic') {
        defaultWireProtocol = 'anthropic';
      } else if (provider && provider !== 'google') {
        defaultWireProtocol = 'openai';
      }
      return {
        egressBoundary: 'in_perimeter_gcp',
        billingReconciliation: 'gcp_billing_export',
        defaultWireProtocol,
      };
    }
    case 'vertex_dedicated_endpoint':
      return {
        egressBoundary: 'in_perimeter_gcp',
        billingReconciliation: 'gcp_billing_export',
        defaultWireProtocol: provider === 'google' ? 'genai' : 'openai',
      };
    case 'external_provider_key': {
      let defaultWireProtocol: ModelWireProtocol = 'openai';
      if (provider === 'anthropic') {
        defaultWireProtocol = 'anthropic';
      } else if (provider === 'google') {
        defaultWireProtocol = 'genai';
      }
      return {
        egressBoundary: 'external_egress',
        billingReconciliation: 'gateway_estimated_only',
        defaultWireProtocol,
      };
    }
    case 'openai_compatible_custom':
      return {
        egressBoundary: 'external_egress',
        billingReconciliation: 'gateway_estimated_only',
        defaultWireProtocol: 'openai',
      };
  }
}

function assertInjectionSafeField(label: string, val: string | null | undefined): void {
  if (!val) return;
  if (containsEnvInterpolation(val) || /os\.environ/i.test(val)) {
    throw new Error(`${label} must not contain environment variable interpolation (os.environ/ or \${...}).`);
  }
  if (hasControlChars(val)) {
    throw new Error(`${label} must not contain control characters.`);
  }
}

function validateAndNormalizeExtraHeaders(
  headers: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return null;
  const entries = Object.entries(headers);
  if (entries.length === 0) return null;
  if (entries.length > 32) {
    throw new Error('At most 32 custom HTTP headers are allowed.');
  }
  const normalized: Record<string, string> = {};
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    const val = String(rawValue);
    if (!key || !SAFE_HTTP_HEADER_NAME_REGEX.test(key)) {
      throw new Error(`Invalid custom HTTP header name '${rawKey}'.`);
    }
    if (isForbiddenCustomHeaderName(key)) {
      throw new Error(`Custom HTTP header '${key}' is forbidden.`);
    }
    assertInjectionSafeField(`extraHeaders.${key}`, val);
    normalized[key] = val;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function resolveVertexMaasLiteLlmModelString(provider: ModelProvider, rawUpstream: string): string {
  if (rawUpstream.startsWith('vertex_ai/')) {
    return rawUpstream;
  }
  if (rawUpstream.includes('/')) {
    return `vertex_ai/${rawUpstream}`;
  }
  switch (provider) {
    case 'google':
    case 'anthropic':
      return `vertex_ai/${rawUpstream}`;
    case 'meta':
      return `vertex_ai/meta/${rawUpstream}`;
    case 'mistral':
      return `vertex_ai/mistralai/${rawUpstream}`;
    case 'deepseek':
      return `vertex_ai/deepseek-ai/${rawUpstream}`;
    case 'qwen':
      return `vertex_ai/qwen/${rawUpstream}`;
    case 'openai':
      return `vertex_ai/openai/${rawUpstream}`;
    case 'xai':
      return `vertex_ai/xai/${rawUpstream}`;
    default:
      return `vertex_ai/${rawUpstream}`;
  }
}

function resolveExternalLiteLlmModelString(
  provider: ModelProvider,
  deploymentBackend: ModelDeploymentBackend,
  rawUpstream: string,
): string {
  if (deploymentBackend === 'openai_compatible_custom' || provider === 'custom_openai') {
    return rawUpstream.startsWith('openai/') ? rawUpstream : `openai/${rawUpstream}`;
  }
  if (provider === 'google') {
    const stripped = rawUpstream.replace(/^(?:google|gemini|models)\//i, '');
    return `gemini/${stripped}`;
  }
  if (provider === 'aws_bedrock') {
    return rawUpstream.startsWith('bedrock/') ? rawUpstream : `bedrock/${rawUpstream}`;
  }
  if (provider === 'groq') {
    return rawUpstream.startsWith('groq/') ? rawUpstream : `groq/${rawUpstream}`;
  }
  if (provider === 'together') {
    return rawUpstream.startsWith('together_ai/')
      ? rawUpstream
      : `together_ai/${rawUpstream.replace(/^together\//i, '')}`;
  }
  if (provider === 'openrouter') {
    return rawUpstream.startsWith('openrouter/') ? rawUpstream : `openrouter/${rawUpstream}`;
  }
  if (provider === 'qwen') {
    return rawUpstream.startsWith('openai/') ? rawUpstream : `openai/${rawUpstream}`;
  }
  if (rawUpstream.includes('/')) {
    if (provider === 'meta' && !rawUpstream.startsWith('openai/')) {
      return `openai/${rawUpstream}`;
    }
    return rawUpstream;
  }
  switch (provider) {
    case 'openai':
      return `openai/${rawUpstream}`;
    case 'anthropic':
      return `anthropic/${rawUpstream}`;
    case 'azure_openai':
      return `azure/${rawUpstream}`;
    case 'xai':
      return `xai/${rawUpstream}`;
    case 'mistral':
      return `mistral/${rawUpstream}`;
    case 'deepseek':
      return `deepseek/${rawUpstream}`;
    case 'meta':
    default:
      return `openai/${rawUpstream}`;
  }
}

function normalizeDedicatedEndpointApiBase(
  rawApiBase: string | null | undefined,
  opts: { allowPrivateVpc?: boolean; allowedPrivateHosts?: readonly string[] },
): SafeApiBaseResult {
  const trimmed = normalizeNullableString(rawApiBase);
  if (!trimmed) {
    return { ok: true, normalized: null, isPrivate: false };
  }
  const withScheme =
    /^https?:\/\//i.test(trimmed) || trimmed.includes('://')
      ? trimmed
      : `https://${trimmed}`;
  return assertSafeModelApiBase(withScheme, opts);
}

export function buildLiteLlmModelPayload(
  spec: LiteLlmModelPayloadSpec,
  opts: BuildLiteLlmModelPayloadOptions = {},
): LiteLlmRegisterModelPayload {
  const deploymentBackend: ModelDeploymentBackend =
    spec.deploymentBackend ?? 'vertex_model_garden_maas';
  const boundaries = classifyModelBoundaries(deploymentBackend, spec.provider);
  const wireProtocol: ModelWireProtocol = spec.wireProtocol ?? boundaries.defaultWireProtocol;

  const modelName = normalizeNullableString(opts.overrideModelName) ?? spec.modelId.trim().toLowerCase();
  const effectiveApiVersion =
    normalizeNullableString(spec.apiVersion) ?? normalizeNullableString(opts.apiVersion);
  const effectiveAwsRegion = normalizeNullableLower(spec.awsRegion);

  assertInjectionSafeField('model_name', modelName);
  assertInjectionSafeField('upstreamModelId', spec.upstreamModelId);
  assertInjectionSafeField('vertexProject', spec.vertexProject);
  assertInjectionSafeField('vertexLocation', spec.vertexLocation);
  assertInjectionSafeField('vertexEndpointId', spec.vertexEndpointId);
  assertInjectionSafeField('apiVersion', effectiveApiVersion);
  assertInjectionSafeField('awsRegion', effectiveAwsRegion);
  assertInjectionSafeField('secretManagerRef', opts.secretManagerRef);
  assertInjectionSafeField('litellmCredentialName', opts.litellmCredentialName);
  assertInjectionSafeField('resolvedApiKey', opts.resolvedApiKey);
  assertInjectionSafeField('authHeaderName', spec.authHeaderName);
  if (spec.authHeaderPrefix !== undefined && spec.authHeaderPrefix !== null) {
    assertInjectionSafeField('authHeaderPrefix', spec.authHeaderPrefix);
  }

  const normalizedExtraHeaders = validateAndNormalizeExtraHeaders(spec.extraHeaders);

  const ssrfOpts = {
    allowPrivateVpc: opts.allowPrivateVpc ?? false,
    allowedPrivateHosts: opts.allowedPrivateHosts,
  };
  const safeApiBase =
    deploymentBackend === 'vertex_dedicated_endpoint'
      ? normalizeDedicatedEndpointApiBase(spec.apiBase, ssrfOpts)
      : assertSafeModelApiBase(spec.apiBase, ssrfOpts);
  if (!safeApiBase.ok) {
    throw new Error(safeApiBase.error);
  }

  const litellmParams: Record<string, unknown> = {};
  const defaultLoc = normalizeNullableString(opts.defaultLocation) ?? resolveDefaultGcpRegion();

  if (deploymentBackend === 'vertex_model_garden_maas') {
    const preset = CURATED_MODEL_GARDEN_PRESETS.find(
      (p) => p.modelId.toLowerCase() === spec.modelId.trim().toLowerCase(),
    );
    const rawUpstream =
      normalizeNullableString(spec.upstreamModelId) ??
      preset?.upstreamModelId ??
      spec.modelId.trim();
    const litellmModel = resolveVertexMaasLiteLlmModelString(spec.provider, rawUpstream);
    const vertexProject =
      normalizeNullableString(spec.vertexProject) ??
      normalizeNullableString(opts.defaultProjectId);
    const vertexLocation = resolveEffectiveVertexLocation(spec, defaultLoc);

    if (vertexProject && !GCP_PROJECT_ID_REGEX.test(vertexProject)) {
      throw new Error(`Invalid Vertex AI project ID '${vertexProject}'.`);
    }

    litellmParams.model = litellmModel;
    if (vertexProject) {
      litellmParams.vertex_project = vertexProject;
    }
    litellmParams.vertex_location = vertexLocation;
  } else if (deploymentBackend === 'vertex_dedicated_endpoint') {
    const rawEndpoint = normalizeNullableString(spec.vertexEndpointId);
    let parsedProject: string | null = null;
    let endpointNumericId = rawEndpoint;

    if (rawEndpoint) {
      const epMatch = VERTEX_ENDPOINT_PATH_REGEX.exec(rawEndpoint);
      if (epMatch) {
        parsedProject = epMatch[1];
        endpointNumericId = epMatch[3];
      }
    }

    const vertexProject =
      normalizeNullableString(spec.vertexProject) ??
      parsedProject ??
      normalizeNullableString(opts.defaultProjectId);
    const vertexLocation = resolveEffectiveVertexLocation(spec, defaultLoc);

    if (vertexProject && !GCP_PROJECT_ID_REGEX.test(vertexProject)) {
      throw new Error(`Invalid Vertex AI project ID '${vertexProject}'.`);
    }

    const rawUpstream = normalizeNullableString(spec.upstreamModelId);
    if (wireProtocol === 'genai') {
      litellmParams.model = rawUpstream
        ? rawUpstream.startsWith('vertex_ai/')
          ? rawUpstream
          : `vertex_ai/${rawUpstream}`
        : `vertex_ai/${endpointNumericId ?? spec.modelId.trim()}`;
      if (safeApiBase.normalized) {
        litellmParams.api_base = safeApiBase.normalized;
      }
    } else {
      litellmParams.model = rawUpstream
        ? rawUpstream.startsWith('vertex_ai/') || rawUpstream.startsWith('openai/')
          ? rawUpstream
          : `vertex_ai/openai/${rawUpstream}`
        : `vertex_ai/openai/${endpointNumericId ?? spec.modelId.trim()}`;

      if (safeApiBase.normalized) {
        const hasEndpointPath = /\/endpoints\/[^/]+(?:\/openapi)?$/i.test(safeApiBase.normalized);
        if (hasEndpointPath) {
          litellmParams.api_base = safeApiBase.normalized.endsWith('/openapi')
            ? safeApiBase.normalized
            : `${safeApiBase.normalized}/openapi`;
        } else if (vertexProject && endpointNumericId) {
          const baseOrigin = safeApiBase.normalized.replace(/\/+$/, '');
          litellmParams.api_base = `${baseOrigin}/v1/projects/${vertexProject}/locations/${vertexLocation}/endpoints/${endpointNumericId}/openapi`;
        } else {
          litellmParams.api_base = safeApiBase.normalized;
        }
      } else if (vertexProject && endpointNumericId) {
        litellmParams.api_base = `https://${vertexLocation}-aiplatform.googleapis.com/v1/projects/${vertexProject}/locations/${vertexLocation}/endpoints/${endpointNumericId}/openapi`;
      }
    }

    if (vertexProject) {
      litellmParams.vertex_project = vertexProject;
    }
    litellmParams.vertex_location = vertexLocation;
  } else {
    // External Provider Key or OpenAI-Compatible Custom Endpoint
    const rawUpstream = normalizeNullableString(spec.upstreamModelId) ?? spec.modelId.trim();
    litellmParams.model = resolveExternalLiteLlmModelString(
      spec.provider,
      deploymentBackend,
      rawUpstream,
    );

    if (safeApiBase.normalized) {
      if (spec.provider === 'azure_openai') {
        litellmParams.api_base = safeApiBase.normalized.replace(/\/openai\/?$/i, '');
      } else {
        litellmParams.api_base = safeApiBase.normalized;
      }
    }
    if (effectiveApiVersion) {
      litellmParams.api_version = effectiveApiVersion;
    }
    if (spec.provider === 'aws_bedrock' && effectiveAwsRegion) {
      litellmParams.aws_region_name = effectiveAwsRegion;
    }

    const secretRef = normalizeNullableString(opts.secretManagerRef);
    const resolvedKey = normalizeNullableString(opts.resolvedApiKey);
    const litellmCredName = normalizeNullableString(opts.litellmCredentialName);
    const authHeaderName = normalizeNullableString(spec.authHeaderName);
    const authHeaderPrefix =
      spec.authHeaderPrefix !== undefined && spec.authHeaderPrefix !== null
        ? spec.authHeaderPrefix
        : null;

    if (authHeaderName) {
      if (!SAFE_HTTP_HEADER_NAME_REGEX.test(authHeaderName) || isForbiddenCustomHeaderName(authHeaderName)) {
        throw new Error(`Invalid or forbidden authHeaderName '${authHeaderName}'.`);
      }
      litellmParams.agy_auth_header_name = authHeaderName;
      if (authHeaderPrefix !== null) {
        litellmParams.agy_auth_header_prefix = authHeaderPrefix;
      }
    }

    const mergedExtraHeaders: Record<string, string> = normalizedExtraHeaders
      ? { ...normalizedExtraHeaders }
      : {};

    if (secretRef) {
      const refCheck = validateExternalSecretManagerRef(secretRef, opts.defaultProjectId);
      if (!refCheck.ok) {
        throw new Error(refCheck.error);
      }
      // Gateway resolves `agy_secret_ref` via gateway_sa ADC inside async_pre_call_deployment_hook
      litellmParams.agy_secret_ref = refCheck.canonicalRef;
      litellmParams.api_key = 'agy-sm-deferred';
    } else if (resolvedKey) {
      // Passed ONLY over authenticated internal Control Plane -> LiteLLM so LiteLLM encrypts with LITELLM_SALT_KEY
      litellmParams.api_key = resolvedKey;
      if (authHeaderName) {
        const prefix = authHeaderPrefix !== null ? authHeaderPrefix : 'Bearer ';
        mergedExtraHeaders[authHeaderName] = `${prefix}${resolvedKey}`;
      }
    } else if (litellmCredName) {
      litellmParams.litellm_credential_name = litellmCredName;
    } else if (spec.allowKeylessAuth && deploymentBackend === 'openai_compatible_custom') {
      litellmParams.api_key = 'agy-keyless-vpc';
    }

    if (Object.keys(mergedExtraHeaders).length > 0) {
      litellmParams.extra_headers = mergedExtraHeaders;
    }
  }

  const discoverable =
    spec.enabled !== false && (spec.lifecycleStatus ?? 'active') !== 'draft';
  const modelInfo: Record<string, unknown> = {
    agy_deployment_backend: deploymentBackend,
    agy_wire_protocol: wireProtocol,
    agy_egress_boundary: boundaries.egressBoundary,
    discoverable,
  };
  const multiplier =
    typeof spec.longContextMultiplier === 'number' &&
    Number.isFinite(spec.longContextMultiplier) &&
    spec.longContextMultiplier > 1
      ? spec.longContextMultiplier
      : 1;
  if (typeof spec.inputUsdPer1m === 'number' && Number.isFinite(spec.inputUsdPer1m)) {
    const baseIn = Number((spec.inputUsdPer1m / 1_000_000).toFixed(12));
    modelInfo.input_cost_per_token = baseIn;
    if (multiplier > 1) {
      modelInfo.input_cost_per_token_above_200k_tokens = Number(
        ((spec.inputUsdPer1m * multiplier) / 1_000_000).toFixed(12),
      );
    }
  }
  if (typeof spec.outputUsdPer1m === 'number' && Number.isFinite(spec.outputUsdPer1m)) {
    const baseOut = Number((spec.outputUsdPer1m / 1_000_000).toFixed(12));
    modelInfo.output_cost_per_token = baseOut;
    if (multiplier > 1) {
      modelInfo.output_cost_per_token_above_200k_tokens = Number(
        ((spec.outputUsdPer1m * multiplier) / 1_000_000).toFixed(12),
      );
    }
  }
  if (typeof spec.cachedInputUsdPer1m === 'number' && Number.isFinite(spec.cachedInputUsdPer1m)) {
    modelInfo.cache_read_input_token_cost = Number(
      (spec.cachedInputUsdPer1m / 1_000_000).toFixed(12),
    );
  }

  return {
    model_name: modelName,
    litellm_params: litellmParams,
    model_info: modelInfo,
  };
}

// ---------------------------------------------------------------------------
// 4. Platform Onboarding Readiness Pre-Check
// ---------------------------------------------------------------------------

export async function checkModelOnboardingReadiness(
  services: AppServices,
): Promise<ModelOnboardingReadinessResponse> {
  const checkedAt = new Date().toISOString();
  const defaultGcpProjectId = resolveDeploymentGcpProjectId(services);
  const defaultGcpRegion = resolveDefaultGcpRegion();

  const [opsSettings, gatewayResult, redisResult, adcResult] = await Promise.all([
    services.repo.getOpsSettings(),
    (async () => {
      if (!services.litellmClient.isRemote) {
        return {
          mode: 'local' as const,
          latencyMs: 0,
          detailedModels: null,
          servedModels: null,
        };
      }
      const t0 = Date.now();
      const detailedModels = await services.litellmClient.listDetailedModels().catch(() => null);
      const servedModels =
        detailedModels === null
          ? await services.litellmClient.listServedModels().catch(() => null)
          : null;
      const dbReadiness: { storeModelInDb: boolean; dbConnected: boolean; detail?: string } =
        detailedModels !== null
          ? await services.litellmClient.checkStoreModelInDb(detailedModels).catch(() => ({
              storeModelInDb: detailedModels.some((m) => m.isDbModel),
              dbConnected: detailedModels.some((m) => m.isDbModel),
            }))
          : { storeModelInDb: false, dbConnected: false };
      return {
        mode: 'remote' as const,
        latencyMs: Math.max(1, Date.now() - t0),
        detailedModels,
        servedModels,
        dbReadiness,
      };
    })(),
    (async () => {
      const t0 = Date.now();
      const ok = await services.budgetEngine.pingRedis(2_500).catch(() => false);
      return {
        ok,
        latencyMs: Math.max(1, Date.now() - t0),
      };
    })(),
    fetchGcpMetadataAccessToken(services),
  ]);

  const checks: ModelOnboardingReadinessCheck[] = [];

  // 1. Gateway Router
  let gatewayStoreModelInDb = false;
  if (gatewayResult.mode === 'local') {
    checks.push({
      id: 'gateway_router',
      label: 'LiteLLM OSS Gateway Router',
      severity: 'critical',
      status: 'warn',
      latencyMs: 0,
      detail: 'Local dev mode — routes run in memory (LITELLM_INTERNAL_URL is not configured).',
      remediation:
        'Configure LITELLM_INTERNAL_URL and LITELLM_MASTER_KEY to enable live LiteLLM OSS dynamic model routing.',
    });
  } else if (gatewayResult.detailedModels !== null) {
    const dbCount = gatewayResult.detailedModels.filter((m) => m.isDbModel).length;
    gatewayStoreModelInDb = gatewayResult.dbReadiness.storeModelInDb;
    checks.push({
      id: 'gateway_router',
      label: 'LiteLLM OSS Gateway Router',
      severity: 'critical',
      status: gatewayStoreModelInDb ? 'pass' : 'warn',
      latencyMs: gatewayResult.latencyMs,
      detail: gatewayStoreModelInDb
        ? `LiteLLM OSS Gateway reachable (${gatewayResult.detailedModels.length} route(s) active, ${dbCount} DB-backed).`
        : `LiteLLM OSS Gateway reachable (${gatewayResult.detailedModels.length} static route(s)), but DB-backed dynamic model storage was not confirmed${gatewayResult.dbReadiness.detail ? ` (${gatewayResult.dbReadiness.detail})` : ''}.`,
      remediation: gatewayStoreModelInDb
        ? null
        : 'Ensure general_settings.store_model_in_db: true, DATABASE_URL, and LITELLM_SALT_KEY are configured on the LiteLLM OSS Gateway.',
    });
  } else if (gatewayResult.servedModels !== null) {
    checks.push({
      id: 'gateway_router',
      label: 'LiteLLM OSS Gateway Router',
      severity: 'critical',
      status: 'warn',
      latencyMs: gatewayResult.latencyMs,
      detail: `Gateway /v1/models reachable (${gatewayResult.servedModels.size} model(s)), but /model/info did not respond.`,
      remediation:
        'Verify LITELLM_MASTER_KEY permissions and ensure general_settings.store_model_in_db: true is enabled.',
    });
  } else {
    checks.push({
      id: 'gateway_router',
      label: 'LiteLLM OSS Gateway Router',
      severity: 'critical',
      status: 'fail',
      latencyMs: gatewayResult.latencyMs,
      detail: 'LiteLLM OSS Gateway is unreachable or rejected Control Plane authentication.',
      remediation:
        'Check LITELLM_INTERNAL_URL, LITELLM_MASTER_KEY, and Cloud Run IAM invoker binding.',
    });
  }

  // 2. Redis Policy Sync
  if (services.budgetEngine.mode === 'local') {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Redis Policy & Model Sync',
      severity: 'critical',
      status: 'pass',
      latencyMs: redisResult.latencyMs,
      detail: 'In-memory policy engine active (local dev mode — agy:model:* synced locally).',
      remediation: null,
    });
  } else if (redisResult.ok && services.budgetEngine.policiesSynced) {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Redis Policy & Model Sync',
      severity: 'critical',
      status: 'pass',
      latencyMs: redisResult.latencyMs,
      detail: 'Memorystore Redis reachable; agy:model:* pricing and budget policies synced.',
      remediation: null,
    });
  } else if (redisResult.ok) {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Redis Policy & Model Sync',
      severity: 'critical',
      status: 'warn',
      latencyMs: redisResult.latencyMs,
      detail: 'Memorystore Redis reachable, but initial policy synchronization is still pending.',
      remediation: 'Wait a few seconds for policy resync or inspect BudgetEngine logs.',
    });
  } else {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Redis Policy & Model Sync',
      severity: 'critical',
      status: 'fail',
      latencyMs: redisResult.latencyMs,
      detail: `Memorystore Redis ping failed (${services.budgetEngine.lastRedisError ?? 'unreachable'}) — agy:model:* enforcement cannot sync.`,
      remediation:
        'Verify Memorystore Redis VPC connector, TLS CA certificate, and Redis AUTH credentials.',
    });
  }

  // 3. Vertex AI ADC
  if (defaultGcpProjectId && adcResult.token) {
    checks.push({
      id: 'vertex_ai_adc',
      label: 'Vertex AI Keyless ADC',
      severity: 'warning',
      status: 'pass',
      latencyMs: adcResult.latencyMs,
      detail: `GCP ADC active for project '${defaultGcpProjectId}' (region default: ${defaultGcpRegion}).`,
      remediation: null,
    });
  } else if (defaultGcpProjectId) {
    checks.push({
      id: 'vertex_ai_adc',
      label: 'Vertex AI Keyless ADC',
      severity: 'info',
      status: 'warn',
      latencyMs: adcResult.latencyMs,
      detail: `GCP project '${defaultGcpProjectId}' configured; GCE metadata ADC unavailable in this local/non-GCE runtime.`,
      remediation:
        'Run on Cloud Run/GCE with roles/aiplatform.user attached for keyless Vertex AI Model Garden access.',
    });
  } else {
    checks.push({
      id: 'vertex_ai_adc',
      label: 'Vertex AI Keyless ADC',
      severity: 'info',
      status: 'warn',
      latencyMs: adcResult.latencyMs,
      detail: 'GCP_PROJECT_ID is not set — specify an explicit Vertex Project when adding Model Garden models.',
      remediation: 'Configure GCP_PROJECT_ID on the Control Plane and LiteLLM Gateway services.',
    });
  }

  // 4. Model Armor Guardrail
  const activeModelArmorMode = opsSettings.modelArmorMode;
  if (activeModelArmorMode === 'enforce_mask') {
    checks.push({
      id: 'model_armor_guardrail',
      label: 'Model Armor SDP Guardrail',
      severity: 'info',
      status: 'pass',
      detail: `Active in enforce_mask mode (template: ${opsSettings.modelArmorTemplateId}).`,
      remediation: null,
    });
  } else if (activeModelArmorMode === 'observe_only') {
    checks.push({
      id: 'model_armor_guardrail',
      label: 'Model Armor SDP Guardrail',
      severity: 'warning',
      status: 'warn',
      detail: `Running in observe_only mode (template: ${opsSettings.modelArmorTemplateId}) — detections logged without masking.`,
      remediation: 'Switch Model Armor to enforce_mask in Ops Settings before GA rollout.',
    });
  } else {
    checks.push({
      id: 'model_armor_guardrail',
      label: 'Model Armor SDP Guardrail',
      severity: 'warning',
      status: 'warn',
      detail: 'Model Armor SDP guardrail is currently disabled.',
      remediation: 'Enable Model Armor in Ops Settings to protect prompts across all onboarded models.',
    });
  }

  // 5. Credential Vault Mode
  const allowManagedVaultApiKeys = Boolean(opsSettings.allowManagedVaultApiKeys);
  checks.push({
    id: 'credential_vault',
    label: 'External Provider Credential Vault',
    severity: 'info',
    status: 'pass',
    detail: allowManagedVaultApiKeys
      ? 'GCP Secret Manager (agy-ext-*) + LiteLLM Encrypted Vault enabled (raw keys never stored in Control Plane DB).'
      : 'Strict GCP Secret Manager Only mode active (managed vault raw API key uploads disabled by policy).',
    remediation: null,
  });

  const hasCriticalFailure = checks.some(
    (c) => c.severity === 'critical' && c.status === 'fail',
  );
  const hasAnyWarningOrFailure = checks.some((c) => c.status === 'warn' || c.status === 'fail');

  const overallStatus: ModelOnboardingReadinessResponse['overallStatus'] = hasCriticalFailure
    ? 'blocked'
    : hasAnyWarningOrFailure
      ? 'degraded'
      : 'completed';

  return {
    overallStatus,
    readyToOnboard: overallStatus !== 'blocked',
    checkedAt,
    checks,
    gatewayStoreModelInDb,
    allowManagedVaultApiKeys,
    allowPrivateVpcEndpoints: Boolean(opsSettings.allowPrivateVpcEndpoints),
    defaultGcpProjectId,
    defaultGcpRegion,
    activeModelArmorMode,
  };
}

// ---------------------------------------------------------------------------
// 5. Vertex AI Model Garden & Dedicated Endpoint Live Discovery
// ---------------------------------------------------------------------------

function mapPublisherToModelProvider(publisher: string): ModelProvider {
  const lower = publisher.toLowerCase();
  if (lower === 'google') return 'google';
  if (lower === 'anthropic') return 'anthropic';
  if (lower === 'meta') return 'meta';
  if (lower === 'mistralai' || lower === 'mistral') return 'mistral';
  if (lower === 'deepseek-ai' || lower === 'deepseek') return 'deepseek';
  if (lower === 'qwen') return 'qwen';
  if (lower === 'openai') return 'openai';
  if (lower === 'xai') return 'xai';
  return 'custom_openai';
}

function inferTierFromModelSlug(slug: string): ModelTier {
  const lower = slug.toLowerCase();
  if (lower.includes('lite') || lower.includes('haiku') || lower.includes('mini')) {
    return 'flash_lite';
  }
  if (lower.includes('flash') || lower.includes('hydrogen') || lower.includes('maverick')) {
    return 'flash';
  }
  if (
    lower.includes('opus') ||
    lower.includes('fable') ||
    lower.includes('carbon') ||
    lower.includes('argon') ||
    lower.includes('astra')
  ) {
    return 'frontier';
  }
  return 'pro';
}

export async function discoverModelGardenCatalog(
  services: AppServices,
  opts: DiscoverModelGardenOptions = {},
): Promise<ModelGardenDiscoveryResponse> {
  const rawProject = normalizeNullableString(opts.projectId);
  const projectId =
    rawProject && GCP_PROJECT_ID_REGEX.test(rawProject)
      ? rawProject
      : resolveDeploymentGcpProjectId(services);

  const rawLocation = normalizeNullableString(opts.location);
  const location =
    rawLocation && SAFE_VERTEX_LOCATION_REGEX.test(rawLocation)
      ? rawLocation
      : resolveDefaultGcpRegion();

  const presets: ModelGardenPreset[] = CURATED_MODEL_GARDEN_PRESETS.map((p) => ({ ...p }));
  const dedicatedEndpoints: ModelGardenDedicatedEndpoint[] = [];

  if (!projectId) {
    return {
      projectId: null,
      location,
      liveDiscoveryStatus: 'presets_only',
      liveDiscoveryMessage:
        'GCP project ID is not configured — showing curated Model Garden presets.',
      presets,
      dedicatedEndpoints,
    };
  }

  const fetchFn: FetchImpl = opts.fetchImpl ?? services.oidcFetchImpl ?? ((u, init) => fetch(u, init));
  const tokenRes = await fetchGcpMetadataAccessToken(services, opts.fetchImpl);
  if (!tokenRes.token) {
    return {
      projectId,
      location,
      liveDiscoveryStatus: 'presets_only',
      liveDiscoveryMessage:
        'GCP ADC metadata token is unavailable in this environment — showing curated Model Garden presets.',
      presets,
      dedicatedEndpoints,
    };
  }

  const token = tokenRes.token;
  const apiHost =
    location === 'global'
      ? 'https://aiplatform.googleapis.com'
      : `https://${location}-aiplatform.googleapis.com`;
  const endpointRegion = location === 'global' ? resolveDefaultGcpRegion() : location;
  const endpointHost = `https://${endpointRegion}-aiplatform.googleapis.com`;
  const publishers = MODEL_GARDEN_DISCOVERY_PUBLISHERS;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'x-goog-user-project': projectId,
  };

  let anyLiveSuccess = false;
  const failureNotes: string[] = [];

  const fetchPublisherPages = async (
    pub: string,
    hostUrl: string,
  ): Promise<{
    pub: string;
    ok: boolean;
    status: number;
    error?: string;
    models: Array<Record<string, unknown>>;
    usedRegion: string;
  }> => {
    const collected: Array<Record<string, unknown>> = [];
    let pageToken: string | null = null;
    for (let page = 0; page < DISCOVERY_MAX_PAGES_PER_PUBLISHER; page += 1) {
      const qs = new URLSearchParams({ pageSize: '50' });
      if (pageToken) {
        qs.set('pageToken', pageToken);
      }
      const url = `${hostUrl}/v1beta1/publishers/${encodeURIComponent(pub)}/models?${qs.toString()}`;
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (page === 0) {
            return { pub, ok: false, status: res.status, models: [], usedRegion: location };
          }
          break;
        }
        const body = (await res.json().catch(() => ({}))) as {
          publisherModels?: unknown;
          models?: unknown;
          nextPageToken?: unknown;
        };
        const rawList = Array.isArray(body.publisherModels)
          ? body.publisherModels
          : Array.isArray(body.models)
            ? body.models
            : [];
        for (const item of rawList) {
          if (item && typeof item === 'object') {
            collected.push(item as Record<string, unknown>);
          }
        }
        const nextTok =
          typeof body.nextPageToken === 'string' && body.nextPageToken.trim()
            ? body.nextPageToken.trim()
            : null;
        if (!nextTok || collected.length >= DISCOVERY_MAX_EXTRA_MODELS) {
          break;
        }
        pageToken = nextTok;
      } catch (err) {
        if (page === 0) {
          return {
            pub,
            ok: false,
            status: 0,
            error: err instanceof Error ? err.message : 'request failed',
            models: [],
            usedRegion: location,
          };
        }
        break;
      }
    }
    return {
      pub,
      ok: true,
      status: 200,
      models: collected,
      usedRegion: hostUrl === endpointHost ? endpointRegion : location,
    };
  };

  const [publisherResults, endpointsResult] = await Promise.all([
    Promise.all(
      publishers.map(async (pub) => {
        const primary = await fetchPublisherPages(pub, apiHost);
        // Regional fallback: if global returns 400/404 for a regional-only 3P publisher, retry in regional host
        if (
          !primary.ok &&
          location === 'global' &&
          (primary.status === 400 || primary.status === 404) &&
          endpointHost !== apiHost
        ) {
          const fallback = await fetchPublisherPages(pub, endpointHost);
          if (fallback.ok) {
            return fallback;
          }
        }
        return primary;
      }),
    ),
    (async () => {
      const url = `${endpointHost}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(endpointRegion)}/endpoints?pageSize=50`;
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        if (!res.ok) {
          return { ok: false as const, status: res.status, endpoints: [] as Array<Record<string, unknown>> };
        }
        const body = (await res.json().catch(() => ({}))) as { endpoints?: unknown };
        const rawList = Array.isArray(body.endpoints) ? body.endpoints : [];
        return {
          ok: true as const,
          status: res.status,
          endpoints: rawList.filter(
            (e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'),
          ),
        };
      } catch (err) {
        return {
          ok: false as const,
          status: 0,
          error: err instanceof Error ? err.message : 'request failed',
          endpoints: [] as Array<Record<string, unknown>>,
        };
      }
    })(),
  ]);

  const presetById = new Map<string, ModelGardenPreset>();
  for (const p of presets) {
    presetById.set(p.modelId.toLowerCase(), p);
  }

  let extraAdded = 0;
  for (const pubRes of publisherResults) {
    if (!pubRes.ok) {
      if (pubRes.status > 0) {
        failureNotes.push(`publishers/${pubRes.pub} HTTP ${pubRes.status}`);
      }
      continue;
    }
    anyLiveSuccess = true;
    const mappedProvider = mapPublisherToModelProvider(pubRes.pub);
    for (const item of pubRes.models) {
      const resourceName = typeof item.name === 'string' ? item.name.trim() : '';
      if (!resourceName) continue;
      const slugMatch = /\/models\/([^/@]+)/.exec(resourceName);
      const rawSlug = slugMatch ? slugMatch[1].trim() : '';
      if (!rawSlug) continue;
      const canonicalSlug = resolveModelAlias(rawSlug);
      const existingPreset =
        presetById.get(rawSlug.toLowerCase()) ?? presetById.get(canonicalSlug.toLowerCase());
      if (existingPreset) {
        existingPreset.isLiveDiscovered = true;
        existingPreset.resourceName = resourceName;
        continue;
      }
      if (!opts.includeNonChat && isNonChatSpecializedModel(rawSlug)) {
        continue;
      }
      if (extraAdded >= DISCOVERY_MAX_EXTRA_MODELS) continue;
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(rawSlug)) continue;
      const boundaries = classifyModelBoundaries('vertex_model_garden_maas', mappedProvider);
      const upstream =
        pubRes.pub === 'google' || pubRes.pub === 'anthropic'
          ? `vertex_ai/${rawSlug}`
          : `vertex_ai/${pubRes.pub}/${rawSlug}`;
      const discoveredPreset: ModelGardenPreset = {
        modelId: rawSlug.toLowerCase(),
        displayName:
          typeof item.displayName === 'string' && item.displayName.trim()
            ? item.displayName.trim()
            : rawSlug,
        provider: mappedProvider,
        tier: inferTierFromModelSlug(rawSlug),
        deploymentBackend: 'vertex_model_garden_maas',
        wireProtocol: boundaries.defaultWireProtocol,
        upstreamModelId: upstream,
        defaultLocation: pubRes.usedRegion,
        inputUsdPer1m: 2.0,
        outputUsdPer1m: 10.0,
        cachedInputUsdPer1m: 0.2,
        thinkingOutputUsdPer1m: 10.0,
        longContextThreshold: 200_000,
        longContextMultiplier: 1.0,
        description: `Live discovered Vertex AI Model Garden publisher model (${pubRes.pub}).`,
        isLiveDiscovered: true,
        resourceName,
      };
      presets.push(discoveredPreset);
      presetById.set(discoveredPreset.modelId, discoveredPreset);
      extraAdded += 1;
    }
  }

  if (endpointsResult.ok) {
    anyLiveSuccess = true;
    for (const ep of endpointsResult.endpoints) {
      const resourceName = typeof ep.name === 'string' ? ep.name.trim() : '';
      if (!resourceName) continue;
      const epMatch = /\/locations\/([^/]+)\/endpoints\/([^/]+)$/.exec(resourceName);
      const endpointId = epMatch ? epMatch[2] : resourceName.split('/').pop() ?? resourceName;
      const epLocation = epMatch ? epMatch[1] : endpointRegion;
      const displayName =
        typeof ep.displayName === 'string' && ep.displayName.trim()
          ? ep.displayName.trim()
          : endpointId;
      const rawDeployed = Array.isArray(ep.deployedModels) ? ep.deployedModels : [];
      const deployedModels = rawDeployed
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
        .map((d) => ({
          id: typeof d.id === 'string' ? d.id.trim() : '',
          displayName:
            typeof d.displayName === 'string' && d.displayName.trim()
              ? d.displayName.trim()
              : typeof d.id === 'string'
                ? d.id.trim()
                : '',
          ...(typeof d.model === 'string' && d.model.trim() ? { model: d.model.trim() } : {}),
        }))
        .filter((d) => d.id.length > 0);
      const dedicatedEndpointDns =
        typeof ep.dedicatedEndpointDns === 'string' && ep.dedicatedEndpointDns.trim()
          ? ep.dedicatedEndpointDns.trim()
          : null;
      const dedicatedEndpointEnabled =
        typeof ep.dedicatedEndpointEnabled === 'boolean'
          ? ep.dedicatedEndpointEnabled
          : Boolean(dedicatedEndpointDns);

      dedicatedEndpoints.push({
        endpointId,
        displayName,
        location: epLocation,
        resourceName,
        deployedModelsCount: rawDeployed.length,
        ...(dedicatedEndpointDns !== null ? { dedicatedEndpointDns } : {}),
        ...(ep.dedicatedEndpointEnabled !== undefined || dedicatedEndpointDns !== null
          ? { dedicatedEndpointEnabled }
          : {}),
        ...(deployedModels.length > 0 ? { deployedModels } : {}),
      });
    }
  } else if (endpointsResult.status > 0) {
    failureNotes.push(`endpoints HTTP ${endpointsResult.status}`);
  }

  if (anyLiveSuccess) {
    return {
      projectId,
      location,
      liveDiscoveryStatus: 'live',
      liveDiscoveryMessage: `Live Vertex AI Model Garden discovery succeeded for project '${projectId}' (${location}); found ${dedicatedEndpoints.length} dedicated ${dedicatedEndpoints.length === 1 ? 'endpoint' : 'endpoints'}.`,
      presets,
      dedicatedEndpoints,
    };
  }

  return {
    projectId,
    location,
    liveDiscoveryStatus: 'presets_only',
    liveDiscoveryMessage:
      failureNotes.length > 0
        ? `Live Vertex AI discovery fell back to curated presets (${failureNotes.join(', ')}). Ensure roles/aiplatform.viewer is granted on project '${projectId}'.`
        : `Live Vertex AI discovery could not reach aiplatform.googleapis.com — showing curated Model Garden presets.`,
    presets,
    dedicatedEndpoints,
  };
}

// ---------------------------------------------------------------------------
// 6. Live Provider Credential Connectivity Probe
// ---------------------------------------------------------------------------

function extractModelIdsFromListResponse(provider: ModelProvider, body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  const ids: string[] = [];

  if (provider === 'google' && Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (!item || typeof item !== 'object') continue;
      const name = typeof (item as Record<string, unknown>).name === 'string'
        ? String((item as Record<string, unknown>).name).trim()
        : '';
      if (name) {
        ids.push(name.replace(/^models\//, ''));
      }
      if (ids.length >= 25) break;
    }
    return ids;
  }

  const dataList = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(body)
      ? body
      : [];
  for (const item of dataList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id =
      (typeof rec.id === 'string' && rec.id.trim()) ||
      (typeof rec.name === 'string' && rec.name.trim()) ||
      '';
    if (id) {
      ids.push(id);
    }
    if (ids.length >= 25) break;
  }
  return ids;
}

function mapExternalHttpError(
  status: number,
  provider: ModelProvider,
  rawBody: string,
  secretToRedact?: string | null,
): { message: string; remediation: string } {
  const safeSnippet = redactSecretsFromText(rawBody, secretToRedact).slice(0, 180);
  if (status === 401) {
    return {
      message: `Authentication failed (HTTP 401): ${provider} rejected the API key.`,
      remediation:
        'Verify the API key is active, unrevoked, and matches the selected external provider.',
    };
  }
  if (status === 403) {
    return {
      message: `Access denied (HTTP 403): ${provider} rejected authorization, billing, or model EULA access.`,
      remediation:
        'Verify organization permissions, active billing, and model terms/EULA enablement in the provider console.',
    };
  }
  if (status === 404) {
    return {
      message: `Upstream endpoint or model not found (HTTP 404) on ${provider}.`,
      remediation:
        'Verify the API Base URL path (e.g. /v1 for OpenAI-compatible gateways), api-version (Azure), and upstream model name.',
    };
  }
  if (status === 429) {
    return {
      message: `Provider rate limit or quota exhausted (HTTP 429) on ${provider}.`,
      remediation: 'Confirm provider billing credits and rate-limit tier, then retry.',
    };
  }
  return {
    message: `Provider returned HTTP ${status}${safeSnippet ? `: ${safeSnippet}` : ''}`,
    remediation: 'Check provider service status, API Base URL, and outbound network connectivity.',
  };
}

export async function testProviderCredentialLive(
  input: TestProviderCredentialInput,
  services: AppServices,
): Promise<ProviderCredentialTestResponse> {
  const startedMs = Date.now();
  const existing: ProviderCredential | null = input.credentialId
    ? await services.repo.getProviderCredential(input.credentialId)
    : null;

  if (input.credentialId && !existing) {
    return {
      ok: false,
      storageMode: input.storageMode ?? 'gcp_secret_manager',
      latencyMs: Math.max(1, Date.now() - startedMs),
      message: `Provider credential '${input.credentialId}' was not found.`,
      remediation: 'Select an existing credential or register a new one first.',
    };
  }

  const provider: ModelProvider = input.provider ?? existing?.provider ?? 'openai';
  const storageMode: ProviderCredentialStorageMode =
    input.storageMode ?? existing?.storageMode ?? 'gcp_secret_manager';
  const secretManagerRef =
    normalizeNullableString(input.secretManagerRef) ?? existing?.secretManagerRef ?? null;
  const rawApiBase = normalizeNullableString(input.apiBase) ?? existing?.apiBase ?? null;
  const apiVersion = normalizeNullableString(input.apiVersion) ?? existing?.apiVersion ?? null;
  const rawApiKey = normalizeNullableString(input.apiKey);
  const maskedKeyPreview = rawApiKey
    ? maskApiKey(rawApiKey).maskedKeyPreview
    : (existing?.maskedKeyPreview ?? null);

  const finalize = async (
    result: ProviderCredentialTestResponse,
  ): Promise<ProviderCredentialTestResponse> => {
    if (input.persistStatus && existing) {
      await services.repo
        .updateProviderCredential(existing.credentialId, {
          status: result.ok ? 'verified' : 'error',
          lastTestedAt: new Date().toISOString(),
          lastTestStatus: result.ok ? 'passed' : 'failed',
          lastTestMessage: redactSecretsFromText(result.message, rawApiKey).slice(0, 500),
        })
        .catch(() => {});
    }
    return result;
  };

  // Reject env interpolation across all candidate inputs
  for (const field of [secretManagerRef, rawApiKey, rawApiBase, apiVersion, input.probeModelId]) {
    if (field && (containsEnvInterpolation(field) || /os\.environ/i.test(field))) {
      return finalize({
        ok: false,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview,
        message: 'Environment variable interpolation (os.environ/ or ${...}) is forbidden.',
        remediation:
          'Provide a literal https:// API base URL, canonical GCP Secret Manager ref, or literal API key.',
      });
    }
  }

  const opsSettings = await services.repo.getOpsSettings();
  const safeBase = await assertSafeModelApiBaseWithDns(rawApiBase, {
    allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
    allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
    skipDnsLookup: services.config.nodeEnv === 'test',
  });
  if (!safeBase.ok) {
    return finalize({
      ok: false,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      message: safeBase.error,
      remediation: opsSettings.allowPrivateVpcEndpoints
        ? 'Provide an allowed https:// endpoint URL (or approved private VPC host). Cloud metadata and loopback hosts are always blocked.'
        : 'Provide a public https:// endpoint URL targeting a non-private, non-metadata host.',
    });
  }

  const isOfflineOrUnmockedTest =
    !services.oidcFetchImpl &&
    (!services.litellmClient.isRemote || services.config.nodeEnv === 'test');

  // Case 1: Keyless GCP ADC
  if (storageMode === 'gcp_adc_keyless') {
    const projectId = resolveDeploymentGcpProjectId(services);
    const tokenRes = await fetchGcpMetadataAccessToken(services);
    if (tokenRes.token) {
      return finalize({
        ok: true,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview: null,
        message: projectId
          ? `GCP ADC OAuth2 token verified for project '${projectId}'.`
          : 'GCP ADC OAuth2 token verified via GCE metadata server.',
        remediation: null,
      });
    }
    if (isOfflineOrUnmockedTest && services.config.nodeEnv !== 'production') {
      return finalize({
        ok: true,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview: null,
        message:
          'Keyless GCP ADC selected (local dev/test mode — Cloud Run service account ADC is used when deployed on GCP).',
        remediation: null,
      });
    }
    return finalize({
      ok: false,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview: null,
      message: `GCP ADC metadata check failed: ${tokenRes.error ?? 'unavailable'}.`,
      remediation:
        'Attach a GCP service account with roles/aiplatform.user to the Cloud Run service.',
    });
  }

  // Case 2: GCP Secret Manager (agy-ext-* prefix + same project + Gateway secret-check or metadata check)
  if (storageMode === 'gcp_secret_manager') {
    const deploymentProject = resolveDeploymentGcpProjectId(services);
    const refValidation = validateExternalSecretManagerRef(secretManagerRef, deploymentProject);
    if (!refValidation.ok) {
      return finalize({
        ok: false,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview: null,
        message: refValidation.error,
        remediation: refValidation.remediation,
      });
    }

    if (services.litellmClient.isRemote) {
      try {
        const gwSecretRes = await services.litellmClient.checkGatewaySecret(
          refValidation.canonicalRef,
        );
        if (!gwSecretRes.routeNotFound) {
          if (gwSecretRes.ok) {
            return finalize({
              ok: true,
              storageMode,
              latencyMs: gwSecretRes.latencyMs,
              maskedKeyPreview: null,
              message: `Gateway service account verified access to GCP Secret Manager '${refValidation.secretId}'${gwSecretRes.resolvedVersion ? ` (version ${gwSecretRes.resolvedVersion})` : ''}.`,
              remediation: null,
            });
          }
          return finalize({
            ok: false,
            storageMode,
            latencyMs: gwSecretRes.latencyMs,
            maskedKeyPreview: null,
            message:
              gwSecretRes.errorMessage ??
              `Gateway failed to access Secret Manager secret '${refValidation.secretId}' (HTTP ${gwSecretRes.httpStatus}).`,
            remediation:
              gwSecretRes.remediation ??
              'Grant roles/secretmanager.secretAccessor to the LiteLLM Gateway service account on this agy-ext-* secret and ensure an enabled version exists.',
          });
        }
      } catch (err) {
        return finalize({
          ok: false,
          storageMode,
          latencyMs: Math.max(1, Date.now() - startedMs),
          maskedKeyPreview: null,
          message: `Gateway secret verification failed: ${err instanceof Error ? err.message : 'network error'}`,
          remediation: 'Verify LiteLLM Gateway reachability and Secret Manager IAM bindings.',
        });
      }
    }

    const tokenRes = await fetchGcpMetadataAccessToken(services);
    if (!tokenRes.token) {
      if (isOfflineOrUnmockedTest && services.config.nodeEnv !== 'production') {
        return finalize({
          ok: true,
          storageMode,
          latencyMs: Math.max(1, Date.now() - startedMs),
          maskedKeyPreview: null,
          message: `Validated Secret Manager reference '${refValidation.secretId}' (local dev/test mode — live Secret Manager IAM verification runs on GCP).`,
          remediation: null,
        });
      }
      return finalize({
        ok: false,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview: null,
        message: `Could not acquire GCP ADC token to verify Secret Manager metadata (${tokenRes.error ?? 'metadata unreachable'}).`,
        remediation:
          'Ensure the Control Plane Cloud Run service account has roles/secretmanager.viewer on agy-ext-* secrets.',
      });
    }

    const fetchFn: FetchImpl = services.oidcFetchImpl ?? ((u, init) => fetch(u, init));
    const smUrl = `https://secretmanager.googleapis.com/v1/${refValidation.secretMetadataPath}`;
    try {
      const res = await fetchFn(smUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenRes.token}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
      });
      const latencyMs = Math.max(1, Date.now() - startedMs);
      if (res.ok) {
        return finalize({
          ok: true,
          storageMode,
          latencyMs,
          maskedKeyPreview: null,
          message: `GCP Secret Manager secret '${refValidation.secretId}' exists and is accessible via ADC (Gateway resolves payload at inference time).`,
          remediation: null,
        });
      }
      if (res.status === 404) {
        return finalize({
          ok: false,
          storageMode,
          latencyMs,
          maskedKeyPreview: null,
          message: `Secret Manager secret '${refValidation.secretMetadataPath}' was not found (HTTP 404).`,
          remediation:
            'Create the secret in GCP Secret Manager under the agy-ext-* prefix and add at least one enabled version.',
        });
      }
      if (res.status === 403) {
        return finalize({
          ok: false,
          storageMode,
          latencyMs,
          maskedKeyPreview: null,
          message: `Permission denied checking Secret Manager secret '${refValidation.secretId}' (HTTP 403).`,
          remediation:
            'Grant roles/secretmanager.viewer to the Control Plane SA and roles/secretmanager.secretAccessor to the LiteLLM Gateway SA.',
        });
      }
      const errText = await res.text().catch(() => '');
      return finalize({
        ok: false,
        storageMode,
        latencyMs,
        maskedKeyPreview: null,
        message: `Secret Manager metadata check failed (HTTP ${res.status}): ${errText.slice(0, 180)}`,
        remediation: 'Verify Secret Manager API enablement and service account IAM bindings.',
      });
    } catch (err) {
      return finalize({
        ok: false,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview: null,
        message: isTimeoutError(err)
          ? 'Secret Manager metadata check timed out.'
          : `Secret Manager metadata request failed: ${err instanceof Error ? err.message : 'network error'}`,
        remediation: 'Verify outbound egress to secretmanager.googleapis.com.',
      });
    }
  }

  // Case 3: LiteLLM Encrypted Vault (live upstream provider endpoint probe with candidate API key)
  if (opsSettings.allowManagedVaultApiKeys === false) {
    return finalize({
      ok: false,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      message:
        'LiteLLM Encrypted Vault API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
      remediation:
        'Use GCP Secret Manager (agy-ext-*) credentials or enable allowManagedVaultApiKeys in Ops Settings.',
    });
  }

  if (!rawApiKey) {
    if (existing && existing.status === 'verified' && !isCredentialExpired(existing)) {
      return finalize({
        ok: true,
        storageMode,
        latencyMs: Math.max(1, Date.now() - startedMs),
        maskedKeyPreview: existing.maskedKeyPreview,
        message: `Stored vault credential '${existing.name}' (${existing.maskedKeyPreview ?? 'masked'}) is marked verified. Supply a candidate API key to re-probe upstream directly.`,
        remediation: null,
      });
    }
    return finalize({
      ok: false,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      message: 'API key is required to run a live provider connectivity probe (plaintext keys are never stored in Control Plane DB).',
      remediation: 'Provide apiKey in the test request or rotate the credential with a valid provider key.',
    });
  }

  // AWS Bedrock: validate bearer token / JSON credential format cleanly (Bedrock model invocation is probed through LiteLLM Gateway)
  if (provider === 'aws_bedrock') {
    const looksLikeJson = rawApiKey.startsWith('{');
    if (looksLikeJson) {
      try {
        const parsedCreds = JSON.parse(rawApiKey) as Record<string, unknown>;
        const hasKeys =
          typeof parsedCreds.aws_access_key_id === 'string' &&
          typeof parsedCreds.aws_secret_access_key === 'string';
        if (!hasKeys) {
          return finalize({
            ok: false,
            storageMode,
            latencyMs: Math.max(1, Date.now() - startedMs),
            maskedKeyPreview,
            message: 'AWS Bedrock JSON credential must include aws_access_key_id and aws_secret_access_key.',
            remediation: 'Provide a Bedrock API key / bearer token or JSON object with aws_access_key_id and aws_secret_access_key.',
          });
        }
      } catch {
        return finalize({
          ok: false,
          storageMode,
          latencyMs: Math.max(1, Date.now() - startedMs),
          maskedKeyPreview,
          message: 'AWS Bedrock JSON credential is malformed.',
          remediation: 'Check the JSON syntax or supply a Bedrock API key.',
        });
      }
    }
    return finalize({
      ok: true,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      discoveredUpstreamModels: [],
      message: `Validated AWS Bedrock credential format (${maskedKeyPreview ?? 'masked'}) — live inference verified through LiteLLM Gateway.`,
      remediation: null,
    });
  }

  const effectiveBase = safeBase.normalized ?? DEFAULT_EXTERNAL_API_BASES[provider] ?? null;
  if (!effectiveBase) {
    return finalize({
      ok: false,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      message: `An explicit https:// apiBase URL is required for provider '${provider}'.`,
      remediation:
        provider === 'azure_openai'
          ? 'Provide your Azure OpenAI resource base URL (e.g. https://<resource>.openai.azure.com).'
          : 'Provide the OpenAI-compatible https:// base URL (e.g. https://gateway.example.com/v1).',
    });
  }

  let probeUrl: string;
  const probeHeaders: Record<string, string> = { Accept: 'application/json' };

  if (provider === 'anthropic') {
    const baseWithoutV1 = effectiveBase.replace(/\/v1$/i, '');
    probeUrl = `${baseWithoutV1}/v1/models`;
    probeHeaders['x-api-key'] = rawApiKey;
    probeHeaders['anthropic-version'] = '2023-06-01';
  } else if (provider === 'azure_openai') {
    const cleanAzureBase = effectiveBase.replace(/\/openai\/?$/i, '');
    const effectiveVersion = apiVersion ?? '2024-10-21';
    const probeDeployment = normalizeNullableString(input.probeModelId);
    probeUrl = probeDeployment
      ? `${cleanAzureBase}/openai/deployments/${encodeURIComponent(probeDeployment.replace(/^azure\//i, ''))}?api-version=${encodeURIComponent(effectiveVersion)}`
      : `${cleanAzureBase}/openai/models?api-version=${encodeURIComponent(effectiveVersion)}`;
    probeHeaders['api-key'] = rawApiKey;
  } else if (provider === 'google') {
    const baseClean = effectiveBase.replace(/\/v1beta$/i, '');
    probeUrl = `${baseClean}/v1beta/models`;
    // NEVER put Google API keys in ?key= query strings (leaks into access logs & proxies)
    probeHeaders['x-goog-api-key'] = rawApiKey;
  } else {
    // openai, xai, deepseek, mistral, meta, groq, together, openrouter, qwen, custom_openai
    const trimmedBase = effectiveBase.replace(/\/+$/, '');
    if (trimmedBase.endsWith('/models')) {
      probeUrl = trimmedBase;
    } else if (
      provider === 'custom_openai' &&
      !/\/v\d+(?:alpha|beta)?(?:\/|$)/i.test(new URL(trimmedBase).pathname)
    ) {
      probeUrl = `${trimmedBase}/v1/models`;
    } else {
      probeUrl = `${trimmedBase}/models`;
    }
    probeHeaders.Authorization = `Bearer ${rawApiKey}`;
  }

  // In unit test mode without an injected fetch mock, avoid calling public internet endpoints
  if (!services.oidcFetchImpl && services.config.nodeEnv === 'test') {
    return finalize({
      ok: true,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      discoveredUpstreamModels: [],
      message: `Validated ${provider} credential format & SSRF safety (test mode — inject oidcFetchImpl for live upstream HTTP probe).`,
      remediation: null,
    });
  }

  const fetchFn: FetchImpl = services.oidcFetchImpl ?? ((u, init) => fetch(u, init));
  try {
    const res = await fetchFn(probeUrl, {
      method: 'GET',
      headers: probeHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
    });
    const latencyMs = Math.max(1, Date.now() - startedMs);
    const rawText = await res.text().catch(() => '');

    if (!res.ok) {
      const mapped = mapExternalHttpError(res.status, provider, rawText, rawApiKey);
      return finalize({
        ok: false,
        storageMode,
        latencyMs,
        maskedKeyPreview,
        message: mapped.message,
        remediation: mapped.remediation,
      });
    }

    let parsedBody: unknown = null;
    try {
      parsedBody = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsedBody = null;
    }
    const discoveredUpstreamModels = extractModelIdsFromListResponse(provider, parsedBody);

    return finalize({
      ok: true,
      storageMode,
      latencyMs,
      maskedKeyPreview,
      discoveredUpstreamModels,
      message: `Verified ${provider} API key (${maskedKeyPreview ?? 'masked'}) — ${discoveredUpstreamModels.length} upstream model(s) discovered.`,
      remediation: null,
    });
  } catch (err) {
    const rawErrMsg = err instanceof Error ? err.message : 'network error';
    return finalize({
      ok: false,
      storageMode,
      latencyMs: Math.max(1, Date.now() - startedMs),
      maskedKeyPreview,
      message: isTimeoutError(err)
        ? `Connectivity probe to ${provider} timed out after ${EXTERNAL_PROBE_TIMEOUT_MS / 1000}s.`
        : `Connectivity probe to ${provider} failed: ${redactSecretsFromText(rawErrMsg, rawApiKey)}`,
      remediation:
        'Verify the HTTPS API Base URL, DNS resolution, and Cloud Run outbound internet egress.',
    });
  }
}

// ---------------------------------------------------------------------------
// 7. 5-Check Candidate Pre-Flight Live Verification Engine
// ---------------------------------------------------------------------------

async function resolveProbeActorUser(
  services: AppServices,
  req?: FastifyRequest,
): Promise<User> {
  const authUser = req ? getAuthenticatedUser(req) : undefined;
  if (authUser) {
    const byId = await services.repo.getUser(authUser.userId);
    if (byId && byId.status === 'active') return byId;
    const byEmail = await services.repo.getUserByEmail(authUser.email);
    if (byEmail && byEmail.status === 'active') return byEmail;
  }
  const activeUsers = await services.repo.listUsers({ status: 'active' });
  if (activeUsers.length > 0) {
    return activeUsers[0];
  }
  const nowIso = new Date().toISOString();
  return {
    userId: 'sa:ops-preflight-probe',
    idpProvider: 'standalone_local',
    idpSubject: 'ops-preflight-probe',
    email: 'ops-preflight@enterprise.local',
    displayName: 'Ops Pre-Flight Probe',
    orgId: 'system',
    buId: 'system',
    teamId: 'system',
    role: 'org_admin',
    status: 'active',
    lastIdpSyncAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function classifyProbeError(params: {
  httpStatus: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  gatewayRemediation?: string | null;
  deploymentBackend: ModelDeploymentBackend;
  provider: ModelProvider;
}): { code: string; remediation: string } {
  const { httpStatus, errorCode, gatewayRemediation, deploymentBackend, provider } = params;
  const msg = (params.errorMessage ?? '').trim();
  const upperMsg = msg.toUpperCase();
  const isVertex =
    deploymentBackend === 'vertex_model_garden_maas' ||
    deploymentBackend === 'vertex_dedicated_endpoint';

  if (gatewayRemediation && gatewayRemediation.trim().length > 0) {
    return {
      code: errorCode || `HTTP_${httpStatus}`,
      remediation: gatewayRemediation.trim(),
    };
  }

  if (errorCode === 'VERTEX_EULA_REQUIRED') {
    return {
      code: errorCode,
      remediation:
        'Accept the Model Garden publisher EULA and enable this model in Google Cloud Console -> Vertex AI -> Model Garden.',
    };
  }
  if (errorCode === 'VERTEX_REGION_UNSUPPORTED') {
    return {
      code: errorCode,
      remediation:
        'This model is not served in the selected Vertex AI region. Switch vertexLocation (e.g. global, us-central1, or us-east5).',
    };
  }
  if (errorCode === 'VERTEX_IAM_MISSING') {
    return {
      code: errorCode,
      remediation:
        'Grant roles/aiplatform.user to the LiteLLM Gateway service account (gateway_sa) on the target Vertex AI project.',
    };
  }
  if (errorCode === 'VERTEX_QUOTA_ZERO') {
    return {
      code: errorCode,
      remediation:
        'Vertex AI quota is 0 for this model/region. Request a quota increase in Cloud Console -> IAM & Admin -> Quotas.',
    };
  }
  if (errorCode === 'SECRET_ACCESS_DENIED' || errorCode === 'SECRET_VERSION_NOT_FOUND') {
    return {
      code: errorCode,
      remediation:
        'Grant roles/secretmanager.secretAccessor to gateway_sa on this agy-ext-* secret and verify an enabled version exists.',
    };
  }
  if (errorCode === 'AZURE_API_VERSION_INVALID') {
    return {
      code: errorCode,
      remediation:
        'Verify the Azure OpenAI apiVersion (e.g. 2024-10-21) and deployment name match your Azure AI Foundry resource.',
    };
  }
  if (errorCode === 'BEDROCK_ACCESS_DENIED') {
    return {
      code: errorCode,
      remediation:
        'Verify AWS Bedrock model access enablement, awsRegion, and IAM permissions (bedrock:InvokeModel / bedrock:InvokeModelWithResponseStream).',
    };
  }
  if (errorCode === 'ENDPOINT_DNS_UNREACHABLE') {
    return {
      code: errorCode,
      remediation:
        'Verify the dedicated endpoint DNS or custom API Base URL is reachable from the LiteLLM Gateway VPC/Cloud NAT.',
    };
  }

  if (isVertex) {
    if (upperMsg.includes('SERVICE_DISABLED') || upperMsg.includes('BILLING_DISABLED')) {
      return {
        code: upperMsg.includes('BILLING_DISABLED') ? 'BILLING_DISABLED' : 'SERVICE_DISABLED',
        remediation:
          'Enable the Vertex AI API (aiplatform.googleapis.com) and confirm Cloud Billing is active on the target GCP project.',
      };
    }
    if (upperMsg.includes('FAILED_PRECONDITION')) {
      if (/EULA|TERMS|ENABLE|ACCEPT|MARKETPLACE|PUBLISHER/i.test(msg)) {
        return {
          code: 'VERTEX_EULA_REQUIRED',
          remediation:
            'Vertex AI returned FAILED_PRECONDITION: accept the publisher EULA and enable this model in Vertex AI Model Garden Console.',
        };
      }
      if (/REGION|LOCATION|UNSUPPORTED|NOT AVAILABLE/i.test(msg)) {
        return {
          code: 'VERTEX_REGION_UNSUPPORTED',
          remediation:
            'Vertex AI returned FAILED_PRECONDITION: this model is not supported in the selected region. Choose a supported vertexLocation (e.g. global, us-central1, or us-east5).',
        };
      }
      return {
        code: 'VERTEX_FAILED_PRECONDITION',
        remediation:
          'Vertex AI returned FAILED_PRECONDITION: verify Model Garden publisher EULA acceptance and regional model availability.',
      };
    }
    if (upperMsg.includes('RESOURCE_EXHAUSTED') || httpStatus === 429) {
      if (/QUOTA.*(?:0|ZERO)|LIMIT\s*[:=]\s*0|QUOTA_EXCEEDED/i.test(msg)) {
        return {
          code: 'VERTEX_QUOTA_ZERO',
          remediation:
            'Vertex AI returned RESOURCE_EXHAUSTED (quota=0): request a quota increase for this model & region in GCP IAM & Admin -> Quotas.',
        };
      }
      return {
        code: 'RESOURCE_EXHAUSTED',
        remediation:
          'Vertex AI rate limit (RPM/TPM) or quota exhausted (HTTP 429). Check Vertex AI Quotas or retry shortly.',
      };
    }
    if (upperMsg.includes('PERMISSION_DENIED') || httpStatus === 403) {
      if (/EULA|TERMS|ACCEPT|ENABLE|PUBLISHER/i.test(msg)) {
        return {
          code: 'VERTEX_EULA_REQUIRED',
          remediation:
            'Accept the Model Garden publisher EULA and enable this partner model in Vertex AI Model Garden.',
        };
      }
      return {
        code: 'VERTEX_IAM_MISSING',
        remediation:
          'Vertex AI returned PERMISSION_DENIED (HTTP 403): grant roles/aiplatform.user to the LiteLLM Gateway service account (gateway_sa) on the target GCP project.',
      };
    }
  }

  if (provider === 'azure_openai' && /API[-_\s]?VERSION/i.test(msg)) {
    return {
      code: 'AZURE_API_VERSION_INVALID',
      remediation:
        'Check Azure OpenAI apiVersion (e.g. 2024-10-21) and deployment name in your Azure OpenAI resource.',
    };
  }
  if (provider === 'aws_bedrock' && (httpStatus === 403 || /ACCESSDENIED|UNRECOGNIZEDCLIENT/i.test(msg))) {
    return {
      code: 'BEDROCK_ACCESS_DENIED',
      remediation:
        'Verify AWS Bedrock model access in the target awsRegion and confirm bedrock:InvokeModel IAM permissions.',
    };
  }
  if (httpStatus === 401) {
    return {
      code: 'AUTH_INVALID_KEY',
      remediation: 'Provider rejected credentials (HTTP 401). Verify API key or Secret Manager version.',
    };
  }
  if (httpStatus === 403) {
    return {
      code: 'PERMISSION_DENIED',
      remediation:
        'Provider denied access (HTTP 403). Verify IAM permissions, publisher EULA acceptance, or vendor billing.',
    };
  }
  if (httpStatus === 404) {
    return {
      code: 'MODEL_OR_ENDPOINT_NOT_FOUND',
      remediation:
        'Model or endpoint not found (HTTP 404). Verify upstreamModelId, vertexLocation, Dedicated Endpoint DNS, or API Base path.',
    };
  }
  if (httpStatus === 429) {
    return {
      code: 'RATE_LIMIT_OR_QUOTA',
      remediation: 'Provider rate limit or quota exhausted (HTTP 429). Check vendor credits/limits and retry.',
    };
  }
  if (httpStatus === 504 || /TIMEOUT|TIMED OUT/i.test(msg)) {
    return {
      code: 'TIMEOUT',
      remediation: 'Upstream inference timed out. Verify Dedicated Endpoint scaling, VPC egress, or provider health.',
    };
  }
  return {
    code: errorCode || `HTTP_${httpStatus || 502}`,
    remediation:
      'Verify upstream model ID, endpoint URL, provider credentials, and Gateway outbound network egress.',
  };
}

async function runDirectExternalInferenceProbe(params: {
  provider: ModelProvider;
  wireProtocol: ModelWireProtocol;
  upstreamModel: string;
  apiBase: string;
  apiVersion: string | null;
  apiKey: string | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  prompt: string;
  maxOutputTokens: number;
  fetchImpl: FetchImpl;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  responseText: string;
  inputTokens: number;
  outputTokens: number;
  errorMessage: string | null;
}> {
  const startedMs = Date.now();
  let url: string;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(params.extraHeaders ?? {}),
  };
  let body: Record<string, unknown>;

  if (params.provider === 'anthropic' || params.wireProtocol === 'anthropic') {
    const baseWithoutV1 = params.apiBase.replace(/\/v1$/i, '');
    url = `${baseWithoutV1}/v1/messages`;
    if (params.apiKey) {
      headers['x-api-key'] = params.apiKey;
    }
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: params.upstreamModel.replace(/^anthropic\//i, ''),
      max_tokens: params.maxOutputTokens,
      messages: [{ role: 'user', content: params.prompt }],
    };
  } else if (params.provider === 'google' && params.wireProtocol === 'genai') {
    const baseClean = params.apiBase.replace(/\/v1beta$/i, '');
    const cleanModel = params.upstreamModel.replace(/^(?:google|gemini|models)\//i, '');
    url = `${baseClean}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
    if (params.apiKey) {
      headers['x-goog-api-key'] = params.apiKey;
    }
    body = {
      contents: [{ role: 'user', parts: [{ text: params.prompt }] }],
      generationConfig: { maxOutputTokens: params.maxOutputTokens },
    };
  } else if (params.provider === 'azure_openai') {
    const cleanAzureBase = params.apiBase.replace(/\/openai\/?$/i, '');
    const version = params.apiVersion ?? '2024-10-21';
    const deployment = params.upstreamModel.replace(/^azure\//i, '');
    url = `${cleanAzureBase}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(version)}`;
    if (params.apiKey) {
      headers['api-key'] = params.apiKey;
    }
    body = {
      messages: [{ role: 'user', content: params.prompt }],
      max_tokens: params.maxOutputTokens,
    };
  } else {
    const trimmedBase = params.apiBase.replace(/\/+$/, '');
    if (trimmedBase.endsWith('/chat/completions')) {
      url = trimmedBase;
    } else if (
      params.provider === 'custom_openai' &&
      !/\/v\d+(?:alpha|beta)?(?:\/|$)/i.test(new URL(trimmedBase).pathname)
    ) {
      url = `${trimmedBase}/v1/chat/completions`;
    } else {
      url = `${trimmedBase}/chat/completions`;
    }
    if (params.apiKey) {
      if (params.authHeaderName) {
        const prefix =
          params.authHeaderPrefix !== undefined && params.authHeaderPrefix !== null
            ? params.authHeaderPrefix
            : 'Bearer ';
        headers[params.authHeaderName] = `${prefix}${params.apiKey}`;
      } else {
        headers.Authorization = `Bearer ${params.apiKey}`;
      }
    }
    body = {
      model: params.upstreamModel.replace(
        /^(?:openai|xai|deepseek|mistral|groq|together_ai|openrouter)\//i,
        '',
      ),
      messages: [{ role: 'user', content: params.prompt }],
      max_tokens: params.maxOutputTokens,
    };
  }

  try {
    const res = await params.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
    });
    const latencyMs = Math.max(1, Date.now() - startedMs);
    const rawText = await res.text().catch(() => '');
    let parsed: Record<string, unknown> = {};
    try {
      const json = rawText ? JSON.parse(rawText) : {};
      if (json && typeof json === 'object') {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }

    if (!res.ok) {
      const mapped = mapExternalHttpError(res.status, params.provider, rawText, params.apiKey);
      return {
        ok: false,
        httpStatus: res.status,
        latencyMs,
        responseText: '',
        inputTokens: 0,
        outputTokens: 0,
        errorMessage: mapped.message,
      };
    }

    let responseText = '';
    let inputTokens = 0;
    let outputTokens = 0;

    if (params.provider === 'anthropic' || params.wireProtocol === 'anthropic') {
      if (Array.isArray(parsed.content)) {
        responseText = (parsed.content as Array<Record<string, unknown>>)
          .filter((b) => b?.type !== 'thinking' && typeof b?.text === 'string')
          .map((b) => String(b.text))
          .join('');
      }
      const usage = (parsed.usage ?? {}) as Record<string, unknown>;
      inputTokens = Math.max(0, Math.floor(Number(usage.input_tokens) || 0));
      outputTokens = Math.max(0, Math.floor(Number(usage.output_tokens) || 0));
    } else if (params.provider === 'google' && params.wireProtocol === 'genai') {
      if (Array.isArray(parsed.candidates)) {
        const chunks: string[] = [];
        for (const c of parsed.candidates as Array<Record<string, unknown>>) {
          const parts = (c?.content as Record<string, unknown> | undefined)?.parts;
          if (Array.isArray(parts)) {
            for (const p of parts as Array<Record<string, unknown>>) {
              if (typeof p?.text === 'string') chunks.push(p.text);
            }
          }
        }
        responseText = chunks.join('');
      }
      const usage = (parsed.usageMetadata ?? {}) as Record<string, unknown>;
      inputTokens = Math.max(0, Math.floor(Number(usage.promptTokenCount) || 0));
      outputTokens = Math.max(0, Math.floor(Number(usage.candidatesTokenCount) || 0));
    } else {
      if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
        const msg = (parsed.choices[0] as Record<string, unknown>)?.message as
          | Record<string, unknown>
          | undefined;
        if (typeof msg?.content === 'string') {
          responseText = msg.content;
        }
      }
      const usage = (parsed.usage ?? {}) as Record<string, unknown>;
      inputTokens = Math.max(0, Math.floor(Number(usage.prompt_tokens) || 0));
      outputTokens = Math.max(0, Math.floor(Number(usage.completion_tokens) || 0));
    }

    return {
      ok: true,
      httpStatus: res.status,
      latencyMs,
      responseText,
      inputTokens,
      outputTokens,
      errorMessage: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'network error';
    return {
      ok: false,
      httpStatus: 0,
      latencyMs: Math.max(1, Date.now() - startedMs),
      responseText: '',
      inputTokens: 0,
      outputTokens: 0,
      errorMessage: redactSecretsFromText(msg, params.apiKey),
    };
  }
}

export async function runModelCandidateLiveTest(
  input: ModelCandidateLiveTestInput,
  services: AppServices,
  req?: FastifyRequest,
): Promise<ModelCandidateTestResponse> {
  const startedMs = Date.now();
  const testedAt = new Date().toISOString();

  const canonicalModelId = input.modelId.trim().toLowerCase();
  const deploymentBackend: ModelDeploymentBackend =
    input.deploymentBackend ?? 'vertex_model_garden_maas';
  const boundaries = classifyModelBoundaries(deploymentBackend, input.provider);
  const detectedWireProtocol: ModelWireProtocol =
    input.wireProtocol ?? boundaries.defaultWireProtocol;
  const isExternalBackend =
    deploymentBackend === 'external_provider_key' ||
    deploymentBackend === 'openai_compatible_custom';

  const [readiness, opsSettings, existingModel, allModels, boundCredential] = await Promise.all([
    checkModelOnboardingReadiness(services),
    services.repo.getOpsSettings(),
    services.repo.getModel(canonicalModelId),
    services.repo.listModels(),
    input.credentialId
      ? services.repo.getProviderCredential(input.credentialId)
      : Promise.resolve(null),
  ]);

  const defaultGcpProjectId = readiness.defaultGcpProjectId;
  const defaultGcpRegion = readiness.defaultGcpRegion;
  const allowPrivateVpc = Boolean(opsSettings.allowPrivateVpcEndpoints);
  const allowedPrivateHosts = opsSettings.allowedPrivateEndpointHosts ?? [];

  const specFingerprint = computeCandidateSpecFingerprint({
    modelId: canonicalModelId,
    provider: input.provider,
    deploymentBackend,
    wireProtocol: detectedWireProtocol,
    upstreamModelId: input.upstreamModelId ?? null,
    vertexProject: input.vertexProject ?? null,
    vertexLocation: input.vertexLocation ?? null,
    vertexEndpointId: input.vertexEndpointId ?? null,
    apiBase: input.apiBase ?? null,
    apiVersion: input.apiVersion ?? null,
    awsRegion: input.awsRegion ?? null,
    credentialId: input.credentialId ?? null,
    allowKeylessAuth: Boolean(input.allowKeylessAuth),
    extraHeaders: input.extraHeaders ?? null,
    authHeaderName: input.authHeaderName ?? null,
    authHeaderPrefix: input.authHeaderPrefix ?? null,
    inlineApiKey: input.inlineApiKey ?? null,
    boundCredential: boundCredential ?? null,
    defaultLocation: defaultGcpRegion,
  });

  const checks: ModelCandidateTestCheck[] = [];

  // -------------------------------------------------------------------------
  // Check 1: Platform Readiness (critical)
  // -------------------------------------------------------------------------
  const failedReadinessChecks = readiness.checks.filter(
    (c) => c.severity === 'critical' && c.status === 'fail',
  );
  if (readiness.readyToOnboard) {
    checks.push({
      id: 'platform_readiness',
      label: 'Platform & Policy Sync Readiness',
      severity: 'critical',
      status: 'pass',
      latencyMs: readiness.checks.reduce((acc, c) => acc + (c.latencyMs ?? 0), 0),
      detail:
        readiness.overallStatus === 'completed'
          ? 'LiteLLM OSS Gateway router and Redis policy sync are healthy.'
          : 'Platform ready for model onboarding (local/non-blocking advisories present).',
      remediation: null,
    });
  } else {
    checks.push({
      id: 'platform_readiness',
      label: 'Platform & Policy Sync Readiness',
      severity: 'critical',
      status: 'fail',
      latencyMs: readiness.checks.reduce((acc, c) => acc + (c.latencyMs ?? 0), 0),
      detail: failedReadinessChecks.map((c) => `${c.label}: ${c.detail}`).join(' | '),
      remediation: failedReadinessChecks.find((c) => c.remediation)?.remediation ?? null,
    });
  }

  // -------------------------------------------------------------------------
  // Check 2: Route & SSRF Safety (critical)
  // -------------------------------------------------------------------------
  const routeCheckStart = Date.now();
  const routeErrors: string[] = [];
  let routeRemediation: string | null = null;

  if (existingModel && !input.allowExisting) {
    routeErrors.push(`Model ID '${canonicalModelId}' already exists in the catalog.`);
    routeRemediation = 'Choose a unique modelId or edit the existing model entry instead.';
  }

  const fieldsToScan: Array<[string, string | null | undefined]> = [
    ['modelId', canonicalModelId],
    ['upstreamModelId', input.upstreamModelId],
    ['vertexProject', input.vertexProject],
    ['vertexLocation', input.vertexLocation],
    ['vertexEndpointId', input.vertexEndpointId],
    ['apiBase', input.apiBase],
    ['apiVersion', input.apiVersion],
    ['awsRegion', input.awsRegion],
    ['authHeaderName', input.authHeaderName],
    ['authHeaderPrefix', input.authHeaderPrefix],
    ['inlineApiKey', input.inlineApiKey],
  ];
  for (const [name, val] of fieldsToScan) {
    if (val && (containsEnvInterpolation(val) || /os\.environ/i.test(val))) {
      routeErrors.push(
        `Field '${name}' contains forbidden environment variable interpolation (os.environ/ or \${...}).`,
      );
      routeRemediation =
        routeRemediation ?? 'Remove os.environ/ or ${...} interpolations and provide explicit safe values.';
    }
  }

  if (input.extraHeaders) {
    try {
      validateAndNormalizeExtraHeaders(input.extraHeaders);
    } catch (err) {
      routeErrors.push(err instanceof Error ? err.message : 'Invalid custom extraHeaders.');
      routeRemediation =
        routeRemediation ??
        'Remove forbidden headers (Host, Content-Length, Transfer-Encoding, Connection, X-AGY-*) or env interpolations.';
    }
  }

  if (input.allowKeylessAuth && deploymentBackend !== 'openai_compatible_custom') {
    routeErrors.push(
      'allowKeylessAuth is only permitted for openai_compatible_custom endpoints.',
    );
    routeRemediation =
      routeRemediation ?? 'Disable allowKeylessAuth or select openai_compatible_custom backend.';
  }

  const effectiveRawApiBase =
    normalizeNullableString(input.apiBase) ?? boundCredential?.apiBase ?? null;
  const candidateApiBaseForCheck =
    deploymentBackend === 'vertex_dedicated_endpoint' &&
    effectiveRawApiBase &&
    !/^https?:\/\//i.test(effectiveRawApiBase) &&
    !effectiveRawApiBase.includes('://')
      ? `https://${effectiveRawApiBase}`
      : effectiveRawApiBase;
  const safeBaseCheck = await assertSafeModelApiBaseWithDns(candidateApiBaseForCheck, {
    allowPrivateVpc,
    allowedPrivateHosts,
    skipDnsLookup: services.config.nodeEnv === 'test',
  });
  const normalizedApiBase = safeBaseCheck.ok ? safeBaseCheck.normalized : null;
  if (!safeBaseCheck.ok) {
    routeErrors.push(safeBaseCheck.error);
    routeRemediation =
      routeRemediation ??
      (allowPrivateVpc
        ? 'Provide an allowed https:// endpoint URL (or approved private VPC host). Cloud metadata and loopback targets are always blocked.'
        : 'Provide a valid public https:// API Base URL (no localhost, RFC1918, or metadata IPs).');
  }

  if (input.inlineApiKey && opsSettings.allowManagedVaultApiKeys === false) {
    routeErrors.push(
      'Inline API keys are disabled by enterprise policy (allowManagedVaultApiKeys=false).',
    );
    routeRemediation =
      routeRemediation ??
      'Store the API key in GCP Secret Manager under agy-ext-* and reference it via credentialId.';
  }

  const effectiveVertexProject =
    normalizeNullableString(input.vertexProject) ?? defaultGcpProjectId;
  let effectiveVertexLocation = '';

  if (
    deploymentBackend === 'vertex_model_garden_maas' ||
    deploymentBackend === 'vertex_dedicated_endpoint'
  ) {
    try {
      effectiveVertexLocation = resolveEffectiveVertexLocation(
        {
          modelId: canonicalModelId,
          deploymentBackend,
          vertexLocation: input.vertexLocation,
          vertexEndpointId: input.vertexEndpointId,
        },
        defaultGcpRegion,
      );
    } catch (err) {
      routeErrors.push(err instanceof Error ? err.message : 'Invalid Vertex AI location.');
      routeRemediation =
        routeRemediation ??
        `Select a concrete regional Vertex AI location (e.g. '${defaultGcpRegion}').`;
    }
  }

  if (deploymentBackend === 'vertex_model_garden_maas') {
    if (input.vertexProject && !GCP_PROJECT_ID_REGEX.test(input.vertexProject.trim())) {
      routeErrors.push(`Invalid Vertex project ID '${input.vertexProject}'.`);
    }
    if (services.litellmClient.isRemote && !effectiveVertexProject) {
      routeErrors.push('Vertex AI project ID is required for remote Model Garden routing.');
      routeRemediation =
        routeRemediation ?? 'Specify vertexProject or configure GCP_PROJECT_ID on the Control Plane.';
    }
  } else if (deploymentBackend === 'vertex_dedicated_endpoint') {
    if (!normalizeNullableString(input.vertexEndpointId)) {
      routeErrors.push('vertexEndpointId is required for Vertex AI Dedicated Endpoint models.');
      routeRemediation =
        routeRemediation ?? 'Enter the Vertex AI Endpoint ID or full resource path from Model Garden.';
    }
    if (services.litellmClient.isRemote && !effectiveVertexProject) {
      routeErrors.push('Vertex AI project ID is required for Vertex AI Dedicated Endpoint routing.');
      routeRemediation =
        routeRemediation ?? 'Specify vertexProject or configure GCP_PROJECT_ID on the Control Plane.';
    }
  } else if (deploymentBackend === 'external_provider_key') {
    if (!input.credentialId && !input.inlineApiKey) {
      routeErrors.push('External provider models require either a saved credentialId or an inlineApiKey.');
      routeRemediation =
        routeRemediation ?? 'Bind a Provider Credential (GCP Secret Manager or Vault) before testing.';
    }
    if (input.provider === 'azure_openai' && !effectiveRawApiBase) {
      routeErrors.push('Azure OpenAI models require an https:// apiBase resource URL.');
      routeRemediation =
        routeRemediation ?? 'Provide https://<resource-name>.openai.azure.com in apiBase.';
    }
    if (input.provider === 'aws_bedrock' && !normalizeNullableString(input.awsRegion)) {
      routeErrors.push('AWS Bedrock models require an explicit awsRegion (e.g. us-east-1).');
      routeRemediation =
        routeRemediation ?? 'Specify the AWS Bedrock region (e.g. us-east-1 or ap-southeast-1).';
    }
  } else if (deploymentBackend === 'openai_compatible_custom') {
    if (!effectiveRawApiBase) {
      routeErrors.push('OpenAI-compatible custom models require an apiBase URL.');
      routeRemediation =
        routeRemediation ?? 'Provide the custom OpenAI-compatible https:// endpoint URL.';
    }
    if (!input.allowKeylessAuth && !input.credentialId && !input.inlineApiKey) {
      routeErrors.push('Custom OpenAI-compatible endpoints require a bound credentialId, inlineApiKey, or explicit allowKeylessAuth.');
      routeRemediation =
        routeRemediation ?? 'Attach a Provider Credential, supply an inline API key, or enable allowKeylessAuth for internal VPC endpoints.';
    }
  }

  if (routeErrors.length === 0) {
    checks.push({
      id: 'route_and_ssrf_safety',
      label: 'Route & SSRF Safety Validation',
      severity: 'critical',
      status: 'pass',
      latencyMs: Math.max(1, Date.now() - routeCheckStart),
      detail: `Validated unique route '${canonicalModelId}', SSRF/DNS guards, zero env interpolations, and '${deploymentBackend}' parameters.`,
      remediation: null,
    });
  } else {
    checks.push({
      id: 'route_and_ssrf_safety',
      label: 'Route & SSRF Safety Validation',
      severity: 'critical',
      status: 'fail',
      latencyMs: Math.max(1, Date.now() - routeCheckStart),
      detail: routeErrors.join(' '),
      remediation: routeRemediation,
    });
  }

  // -------------------------------------------------------------------------
  // Check 3: Credential & IAM Access (critical)
  // -------------------------------------------------------------------------
  const routeFailed = routeErrors.length > 0;
  if (routeFailed) {
    checks.push({
      id: 'credential_and_iam_access',
      label: 'Credential & IAM Access Verification',
      severity: 'critical',
      status: 'skipped',
      detail: 'Skipped because route & SSRF safety validation failed.',
      remediation: null,
    });
  } else if (!isExternalBackend) {
    const credStart = Date.now();
    const tokenRes = await fetchGcpMetadataAccessToken(services);
    const credLatency = Math.max(1, Date.now() - credStart);
    if (tokenRes.token) {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential & IAM Access Verification',
        severity: 'critical',
        status: 'pass',
        latencyMs: credLatency,
        detail: `Keyless GCP ADC verified for project '${effectiveVertexProject ?? 'default'}' (location: ${effectiveVertexLocation}).`,
        remediation: null,
      });
    } else if (services.config.nodeEnv === 'production' || Boolean(services.oidcFetchImpl)) {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential & IAM Access Verification',
        severity: 'critical',
        status: 'fail',
        latencyMs: credLatency,
        detail: `GCP ADC metadata check failed: ${tokenRes.error ?? 'unavailable'}.`,
        remediation:
          'Verify Cloud Run service account metadata access and IAM role roles/aiplatform.user.',
      });
    } else {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential & IAM Access Verification',
        severity: 'critical',
        status: 'pass',
        latencyMs: credLatency,
        detail: services.litellmClient.isRemote
          ? `Keyless GCP ADC configured for Vertex AI project '${effectiveVertexProject ?? 'default'}' (non-production dev/test mode — verified via Gateway probe).`
          : `Keyless GCP ADC configured for '${effectiveVertexProject ?? 'local-dev'}' (local dev mode).`,
        remediation: null,
      });
    }
  } else {
    const credStart = Date.now();
    if (input.credentialId) {
      if (!boundCredential) {
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential & IAM Access Verification',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: `Bound provider credential '${input.credentialId}' was not found.`,
          remediation: 'Select an existing Provider Credential from the vault or create one first.',
        });
      } else if (boundCredential.status === 'disabled') {
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential & IAM Access Verification',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: `Bound credential '${boundCredential.name}' is disabled.`,
          remediation: 'Re-enable the credential or bind an active credential before onboarding.',
        });
      } else if (isCredentialExpired(boundCredential)) {
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential & IAM Access Verification',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: `Bound credential '${boundCredential.name}' expired on ${boundCredential.expiresAt}.`,
          remediation: 'Rotate the expired credential in Provider Credentials before onboarding.',
        });
      } else if (boundCredential.storageMode === 'gcp_secret_manager') {
        const credTest = await testProviderCredentialLive(
          {
            credentialId: boundCredential.credentialId,
            provider: input.provider,
            apiBase: effectiveRawApiBase,
            apiVersion: input.apiVersion ?? boundCredential.apiVersion,
            persistStatus: false,
          },
          services,
        );
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential & IAM Access Verification',
          severity: 'critical',
          status: credTest.ok ? 'pass' : 'fail',
          latencyMs: credTest.latencyMs,
          detail: credTest.message,
          remediation: credTest.remediation ?? null,
        });
      } else if (boundCredential.storageMode === 'litellm_encrypted_vault') {
        if (opsSettings.allowManagedVaultApiKeys === false) {
          checks.push({
            id: 'credential_and_iam_access',
            label: 'Credential & IAM Access Verification',
            severity: 'critical',
            status: 'fail',
            latencyMs: Math.max(1, Date.now() - credStart),
            detail: 'LiteLLM Encrypted Vault credentials are disabled by enterprise policy.',
            remediation: 'Use a GCP Secret Manager (agy-ext-*) credential or enable allowManagedVaultApiKeys.',
          });
        } else if (input.inlineApiKey) {
          const credTest = await testProviderCredentialLive(
            {
              provider: input.provider,
              storageMode: 'litellm_encrypted_vault',
              apiKey: input.inlineApiKey,
              apiBase: effectiveRawApiBase,
              apiVersion: input.apiVersion ?? boundCredential.apiVersion,
              persistStatus: false,
            },
            services,
          );
          checks.push({
            id: 'credential_and_iam_access',
            label: 'Credential & IAM Access Verification',
            severity: 'critical',
            status: credTest.ok ? 'pass' : 'fail',
            latencyMs: credTest.latencyMs,
            detail: credTest.message,
            remediation: credTest.remediation ?? null,
          });
        } else if (
          boundCredential.status === 'verified' ||
          (Boolean(boundCredential.litellmCredentialName) && services.litellmClient.isRemote)
        ) {
          checks.push({
            id: 'credential_and_iam_access',
            label: 'Credential & IAM Access Verification',
            severity: 'critical',
            status: 'pass',
            latencyMs: Math.max(1, Date.now() - credStart),
            detail: boundCredential.litellmCredentialName
              ? `Bound reusable LiteLLM encrypted vault credential '${boundCredential.name}' (${boundCredential.litellmCredentialName}) ready for Through-Gateway verification.`
              : `Bound encrypted vault credential '${boundCredential.name}' (${boundCredential.maskedKeyPreview ?? 'masked'}) is verified.`,
            remediation: null,
          });
        } else {
          checks.push({
            id: 'credential_and_iam_access',
            label: 'Credential & IAM Access Verification',
            severity: 'critical',
            status: 'fail',
            latencyMs: Math.max(1, Date.now() - credStart),
            detail: `Bound encrypted vault credential '${boundCredential.name}' has status '${boundCredential.status}' and requires verification.`,
            remediation: 'Verify the credential or provide an inlineApiKey to test upstream access.',
          });
        }
      } else {
        // gcp_adc_keyless bound to external backend
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential & IAM Access Verification',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: 'Keyless GCP ADC credentials cannot authenticate external provider endpoints.',
          remediation: 'Bind a GCP Secret Manager (agy-ext-*) or LiteLLM Encrypted Vault credential.',
        });
      }
    } else if (input.inlineApiKey) {
      const credTest = await testProviderCredentialLive(
        {
          provider: input.provider,
          storageMode: 'litellm_encrypted_vault',
          apiKey: input.inlineApiKey,
          apiBase: effectiveRawApiBase,
          apiVersion: input.apiVersion ?? null,
          persistStatus: false,
        },
        services,
      );
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential & IAM Access Verification',
        severity: 'critical',
        status: credTest.ok ? 'pass' : 'fail',
        latencyMs: credTest.latencyMs,
        detail: credTest.message,
        remediation: credTest.remediation ?? null,
      });
    } else if (input.allowKeylessAuth && deploymentBackend === 'openai_compatible_custom') {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential & IAM Access Verification',
        severity: 'critical',
        status: 'pass',
        latencyMs: Math.max(1, Date.now() - credStart),
        detail: 'Keyless internal endpoint authentication explicitly enabled for custom OpenAI-compatible route.',
        remediation: null,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Check 4: Live Inference Smoke Test (Through-Gateway Probe — zero race!)
  // -------------------------------------------------------------------------
  let probeResponseText: string | undefined;
  let probeUsage: ModelCandidateTestResponse['probeUsage'];

  const prerequisiteFailed = checks.some(
    (c) => c.severity === 'critical' && c.status !== 'pass',
  );

  const reusableLiteLlmCredName =
    boundCredential?.storageMode === 'litellm_encrypted_vault' &&
    !input.inlineApiKey &&
    boundCredential.litellmCredentialName
      ? boundCredential.litellmCredentialName
      : null;

  if (prerequisiteFailed) {
    checks.push({
      id: 'live_inference_smoke_test',
      label: 'Live Inference Smoke Test',
      severity: 'critical',
      status: 'skipped',
      detail: 'Skipped because one or more prerequisite critical checks did not pass.',
      remediation: null,
    });
  } else {
    const probePrompt =
      normalizeNullableString(input.probePrompt) ??
      'Reply with OK and confirm your model name in one brief sentence.';
    const maxOutputTokens = input.maxOutputTokens ?? 1_024;
    const effectiveApiVersion =
      normalizeNullableString(input.apiVersion) ?? boundCredential?.apiVersion ?? null;

    const candidatePricing = {
      inputUsdPer1m: input.inputUsdPer1m ?? 2.0,
      outputUsdPer1m: input.outputUsdPer1m ?? 10.0,
      cachedInputUsdPer1m: input.cachedInputUsdPer1m ?? 0,
      thinkingOutputUsdPer1m: input.thinkingOutputUsdPer1m ?? input.outputUsdPer1m ?? 10.0,
      longContextThreshold: input.longContextThreshold ?? 200_000,
      longContextMultiplier: input.longContextMultiplier ?? 1.0,
    };

    if (services.litellmClient.isRemote) {
      const smokeStart = Date.now();

      // Guard: remote external route bound to a vault credential that has neither inlineApiKey nor reusable litellmCredentialName
      if (
        isExternalBackend &&
        boundCredential?.storageMode === 'litellm_encrypted_vault' &&
        !input.inlineApiKey &&
        !reusableLiteLlmCredName
      ) {
        checks.push({
          id: 'live_inference_smoke_test',
          label: 'Live Inference Smoke Test',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - smokeStart),
          detail:
            'Saved LiteLLM Encrypted Vault credential is not registered in LiteLLM /credentials and cannot be decrypted by the Control Plane.',
          remediation:
            'Provide the provider key once in inlineApiKey, re-create the credential on a LiteLLM gateway supporting /credentials, or use a reusable GCP Secret Manager (agy-ext-*) credential.',
        });
      } else {
        let candidatePayload: LiteLlmRegisterModelPayload | null = null;
        try {
          candidatePayload = buildLiteLlmModelPayload(
            {
              modelId: canonicalModelId,
              provider: input.provider,
              deploymentBackend,
              wireProtocol: detectedWireProtocol,
              upstreamModelId: input.upstreamModelId,
              vertexProject: input.vertexProject,
              vertexLocation: input.vertexLocation,
              vertexEndpointId: input.vertexEndpointId,
              apiBase: effectiveRawApiBase,
              apiVersion: effectiveApiVersion,
              awsRegion: input.awsRegion,
              extraHeaders: input.extraHeaders,
              authHeaderName: input.authHeaderName,
              authHeaderPrefix: input.authHeaderPrefix,
              allowKeylessAuth: Boolean(input.allowKeylessAuth),
              inputUsdPer1m: input.inputUsdPer1m,
              outputUsdPer1m: input.outputUsdPer1m,
              cachedInputUsdPer1m: input.cachedInputUsdPer1m,
              longContextThreshold: input.longContextThreshold,
              longContextMultiplier: input.longContextMultiplier,
            },
            {
              defaultProjectId: defaultGcpProjectId,
              defaultLocation: defaultGcpRegion,
              resolvedApiKey: input.inlineApiKey ?? null,
              secretManagerRef:
                boundCredential?.storageMode === 'gcp_secret_manager'
                  ? boundCredential.secretManagerRef
                  : null,
              litellmCredentialName: reusableLiteLlmCredName,
              apiVersion: effectiveApiVersion,
              allowPrivateVpc,
              allowedPrivateHosts,
            },
          );
        } catch (err) {
          checks.push({
            id: 'live_inference_smoke_test',
            label: 'Live Inference Smoke Test',
            severity: 'critical',
            status: 'fail',
            latencyMs: Math.max(1, Date.now() - smokeStart),
            detail: redactSecretsFromText(
              err instanceof Error ? err.message : 'Invalid routing payload',
              input.inlineApiKey,
            ),
            remediation: 'Fix the routing payload parameters and re-run Test Connection.',
          });
        }

        if (candidatePayload) {
          let useLegacyFallback = false;
          try {
            const gwProbe = await services.litellmClient.probeCandidateModel({
              litellmParams: candidatePayload.litellm_params,
              wireProtocol: detectedWireProtocol,
              prompt: probePrompt,
              maxOutputTokens,
              verifyGenAiCompat: detectedWireProtocol === 'genai',
              verifyStreaming: true,
              allowPrivateVpc,
              allowedPrivateHosts: [...allowedPrivateHosts],
            });

            if (gwProbe.routeNotFound) {
              useLegacyFallback = true;
            } else if (gwProbe.ok) {
              const cost = computeCostBreakdown({
                modelId: canonicalModelId,
                inputTokens: gwProbe.usageMetadata.inputTokens,
                cachedTokens: gwProbe.usageMetadata.cachedInputTokens,
                outputTokens: gwProbe.usageMetadata.outputTokens,
                thinkingTokens: gwProbe.usageMetadata.thinkingTokens,
                pricingEntry: candidatePricing,
              });
              probeResponseText = gwProbe.responseText.slice(0, 500);
              probeUsage = {
                inputTokens: gwProbe.usageMetadata.inputTokens,
                outputTokens: gwProbe.usageMetadata.outputTokens,
                estimatedUsd: cost.costUsd,
              };
              checks.push({
                id: 'live_inference_smoke_test',
                label: 'Live Inference Smoke Test',
                severity: 'critical',
                status: 'pass',
                latencyMs: gwProbe.latencyMs,
                detail: `Through-Gateway ${detectedWireProtocol} probe succeeded (HTTP ${gwProbe.httpStatus}, ${gwProbe.latencyMs} ms, ${gwProbe.usageMetadata.inputTokens} in / ${gwProbe.usageMetadata.outputTokens} out tokens${gwProbe.streamVerified ? ', streaming verified' : ''}).`,
                remediation: null,
              });
            } else {
              const safeErr = redactSecretsFromText(
                gwProbe.errorMessage ?? `Gateway probe returned HTTP ${gwProbe.httpStatus}`,
                input.inlineApiKey,
              );
              const classified = classifyProbeError({
                httpStatus: gwProbe.httpStatus,
                errorCode: gwProbe.errorCode,
                errorMessage: safeErr,
                gatewayRemediation: gwProbe.remediation,
                deploymentBackend,
                provider: input.provider,
              });
              checks.push({
                id: 'live_inference_smoke_test',
                label: 'Live Inference Smoke Test',
                severity: 'critical',
                status: 'fail',
                latencyMs: gwProbe.latencyMs,
                detail: `Through-Gateway ${detectedWireProtocol} probe failed (HTTP ${gwProbe.httpStatus}, ${classified.code}): ${safeErr}`,
                remediation: classified.remediation,
              });
            }
          } catch (err) {
            const safeErr = redactSecretsFromText(
              err instanceof Error ? err.message : String(err),
              input.inlineApiKey,
            );
            checks.push({
              id: 'live_inference_smoke_test',
              label: 'Live Inference Smoke Test',
              severity: 'critical',
              status: 'fail',
              latencyMs: Math.max(1, Date.now() - smokeStart),
              detail: `Through-Gateway probe threw an upstream error: ${safeErr}`,
              remediation:
                'Verify LiteLLM OSS Gateway reachability, provider credentials, and upstream timeout settings.',
            });
          }

          // Legacy gateway fallback ONLY when `/agy-internal/model-probe` returns HTTP 404
          // (never short-circuits on `alreadyServed`!)
          if (useLegacyFallback) {
            const actorUser = await resolveProbeActorUser(services, req);
            const probeModelName = `__agy_probe_${crypto.randomBytes(4).toString('hex')}`;
            let registeredProbeId: string | null = null;
            let registerFailed = false;

            try {
              const registered = await services.litellmClient.registerModel({
                ...candidatePayload,
                model_name: probeModelName,
              });
              registeredProbeId = registered.litellmModelId;
            } catch (err) {
              registerFailed = true;
              const errMsg = redactSecretsFromText(
                err instanceof Error ? err.message : String(err),
                input.inlineApiKey,
              );
              const isDbDisabled =
                /store_model_in_db|database|no db connected|not enabled/i.test(errMsg);
              checks.push({
                id: 'live_inference_smoke_test',
                label: 'Live Inference Smoke Test',
                severity: 'critical',
                status: 'fail',
                latencyMs: Math.max(1, Date.now() - smokeStart),
                detail: `Failed to register ephemeral probe route on legacy LiteLLM OSS Gateway: ${errMsg}`,
                remediation: isDbDisabled
                  ? 'Enable general_settings.store_model_in_db: true and configure DATABASE_URL + LITELLM_SALT_KEY on the LiteLLM OSS Gateway.'
                  : 'Check LiteLLM OSS Gateway logs, model parameters, and master key permissions.',
              });
            }

            if (!registerFailed) {
              let tempKeyHash: string | null = null;
              try {
                const tempKey = await services.litellmClient.generateKey({
                  user: actorUser,
                  alias: `preflight-probe-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
                  authPhase: 'phase2_broker',
                  durationSeconds: 300,
                });
                tempKeyHash = tempKey.keyHash;

                const liveRes = await services.litellmClient.invokeModelProbe({
                  modelId: probeModelName,
                  apiKey: tempKey.apiKey,
                  prompt: probePrompt,
                  maxOutputTokens,
                  clientSurface: 'ops-model-preflight',
                  wireProtocol: detectedWireProtocol,
                });

                if (liveRes.ok) {
                  const cost = computeCostBreakdown({
                    modelId: canonicalModelId,
                    inputTokens: liveRes.usageMetadata.inputTokens,
                    cachedTokens: liveRes.usageMetadata.cachedInputTokens,
                    outputTokens: liveRes.usageMetadata.outputTokens,
                    thinkingTokens: liveRes.usageMetadata.thinkingTokens,
                    pricingEntry: candidatePricing,
                  });
                  probeResponseText = liveRes.responseText.slice(0, 500);
                  probeUsage = {
                    inputTokens: liveRes.usageMetadata.inputTokens,
                    outputTokens: liveRes.usageMetadata.outputTokens,
                    estimatedUsd: cost.costUsd,
                  };
                  checks.push({
                    id: 'live_inference_smoke_test',
                    label: 'Live Inference Smoke Test',
                    severity: 'critical',
                    status: 'pass',
                    latencyMs: liveRes.latencyMs,
                    detail: `Live ${detectedWireProtocol} probe succeeded via LiteLLM OSS Gateway (HTTP ${liveRes.httpStatus}, ${liveRes.latencyMs} ms, ${liveRes.usageMetadata.inputTokens} in / ${liveRes.usageMetadata.outputTokens} out tokens).`,
                    remediation: null,
                  });
                } else {
                  const safeErr = redactSecretsFromText(
                    liveRes.errorMessage ?? `Gateway returned HTTP ${liveRes.httpStatus}`,
                    input.inlineApiKey,
                  );
                  const classified = classifyProbeError({
                    httpStatus: liveRes.httpStatus,
                    errorMessage: safeErr,
                    deploymentBackend,
                    provider: input.provider,
                  });
                  checks.push({
                    id: 'live_inference_smoke_test',
                    label: 'Live Inference Smoke Test',
                    severity: 'critical',
                    status: 'fail',
                    latencyMs: liveRes.latencyMs,
                    detail: `Live ${detectedWireProtocol} probe failed (HTTP ${liveRes.httpStatus}): ${safeErr}`,
                    remediation: classified.remediation,
                  });
                }
              } catch (err) {
                const safeErr = redactSecretsFromText(
                  err instanceof Error ? err.message : String(err),
                  input.inlineApiKey,
                );
                checks.push({
                  id: 'live_inference_smoke_test',
                  label: 'Live Inference Smoke Test',
                  severity: 'critical',
                  status: 'fail',
                  latencyMs: Math.max(1, Date.now() - smokeStart),
                  detail: `Live inference smoke test threw an upstream error: ${safeErr}`,
                  remediation:
                    'Verify LiteLLM OSS Gateway reachability, provider credentials, and upstream timeout settings.',
                });
              } finally {
                if (tempKeyHash) {
                  await services.litellmClient.deleteKey(tempKeyHash).catch(() => {});
                }
                if (registeredProbeId) {
                  await services.litellmClient
                    .deleteRegisteredModel(registeredProbeId)
                    .catch(() => {});
                }
              }
            }
          }
        }
      }
    } else if (services.config.nodeEnv === 'production') {
      // Production MUST NOT pass Check 4 or mint verification tokens without a real remote Gateway!
      checks.push({
        id: 'live_inference_smoke_test',
        label: 'Live Inference Smoke Test',
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail:
          'Offline simulated pre-flight is disabled in production (LITELLM_INTERNAL_URL is not configured).',
        remediation:
          'Configure LITELLM_INTERNAL_URL and LITELLM_MASTER_KEY on the Control Plane to run live Through-Gateway verification.',
      });
    } else if (
      isExternalBackend &&
      services.oidcFetchImpl &&
      (input.inlineApiKey || input.allowKeylessAuth)
    ) {
      // Local/Test mode with injected fetch: execute real upstream HTTP inference probe
      const effectiveBase = normalizedApiBase ?? DEFAULT_EXTERNAL_API_BASES[input.provider] ?? '';
      const upstreamModel =
        normalizeNullableString(input.upstreamModelId) ?? canonicalModelId;
      const directRes = await runDirectExternalInferenceProbe({
        provider: input.provider,
        wireProtocol: detectedWireProtocol,
        upstreamModel,
        apiBase: effectiveBase,
        apiVersion: effectiveApiVersion,
        apiKey: input.inlineApiKey ?? null,
        extraHeaders: input.extraHeaders ?? null,
        authHeaderName: input.authHeaderName ?? null,
        authHeaderPrefix: input.authHeaderPrefix ?? null,
        prompt: probePrompt,
        maxOutputTokens,
        fetchImpl: services.oidcFetchImpl,
      });

      if (directRes.ok) {
        const cost = computeCostBreakdown({
          modelId: canonicalModelId,
          inputTokens: directRes.inputTokens,
          cachedTokens: 0,
          outputTokens: directRes.outputTokens,
          thinkingTokens: 0,
          pricingEntry: candidatePricing,
        });
        probeResponseText = directRes.responseText.slice(0, 500);
        probeUsage = {
          inputTokens: directRes.inputTokens,
          outputTokens: directRes.outputTokens,
          estimatedUsd: cost.costUsd,
        };
        checks.push({
          id: 'live_inference_smoke_test',
          label: 'Live Inference Smoke Test',
          severity: 'critical',
          status: 'pass',
          latencyMs: directRes.latencyMs,
          detail: `Direct ${detectedWireProtocol} upstream probe succeeded (HTTP ${directRes.httpStatus}, ${directRes.latencyMs} ms, ${directRes.inputTokens} in / ${directRes.outputTokens} out tokens).`,
          remediation: null,
        });
      } else {
        const mapped = mapExternalHttpError(
          directRes.httpStatus || 502,
          input.provider,
          directRes.errorMessage ?? 'Upstream inference failed',
          input.inlineApiKey,
        );
        checks.push({
          id: 'live_inference_smoke_test',
          label: 'Live Inference Smoke Test',
          severity: 'critical',
          status: 'fail',
          latencyMs: directRes.latencyMs,
          detail: directRes.errorMessage ?? mapped.message,
          remediation: mapped.remediation,
        });
      }
    } else {
      // Deterministic local dev/test validation when LITELLM_INTERNAL_URL is unset
      const localStart = Date.now();
      try {
        buildLiteLlmModelPayload(
          {
            modelId: canonicalModelId,
            provider: input.provider,
            deploymentBackend,
            wireProtocol: detectedWireProtocol,
            upstreamModelId: input.upstreamModelId,
            vertexProject: input.vertexProject,
            vertexLocation: input.vertexLocation,
            vertexEndpointId: input.vertexEndpointId,
            apiBase: effectiveRawApiBase,
            apiVersion: effectiveApiVersion,
            awsRegion: input.awsRegion,
            extraHeaders: input.extraHeaders,
            authHeaderName: input.authHeaderName,
            authHeaderPrefix: input.authHeaderPrefix,
            allowKeylessAuth: Boolean(input.allowKeylessAuth),
            inputUsdPer1m: input.inputUsdPer1m,
            outputUsdPer1m: input.outputUsdPer1m,
            cachedInputUsdPer1m: input.cachedInputUsdPer1m,
            longContextThreshold: input.longContextThreshold,
            longContextMultiplier: input.longContextMultiplier,
          },
          {
            defaultProjectId: defaultGcpProjectId,
            defaultLocation: defaultGcpRegion,
            resolvedApiKey: input.inlineApiKey ?? null,
            secretManagerRef:
              boundCredential?.storageMode === 'gcp_secret_manager'
                ? boundCredential.secretManagerRef
                : null,
            litellmCredentialName: reusableLiteLlmCredName,
            apiVersion: effectiveApiVersion,
            allowPrivateVpc,
            allowedPrivateHosts,
          },
        );
        checks.push({
          id: 'live_inference_smoke_test',
          label: 'Live Inference Smoke Test',
          severity: 'critical',
          status: 'pass',
          latencyMs: Math.max(1, Date.now() - localStart),
          detail: `Local dev mode — validated ${detectedWireProtocol} LiteLLM routing payload for '${canonicalModelId}' (live inference runs when LITELLM_INTERNAL_URL is configured).`,
          remediation: null,
        });
      } catch (err) {
        checks.push({
          id: 'live_inference_smoke_test',
          label: 'Live Inference Smoke Test',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - localStart),
          detail: redactSecretsFromText(
            err instanceof Error ? err.message : 'Invalid routing payload',
            input.inlineApiKey,
          ),
          remediation: 'Fix the routing payload parameters and re-run Test Connection.',
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Check 5: Governance & FinOps Readiness (advisory / warning / info)
  // -------------------------------------------------------------------------
  const govStart = Date.now();
  const govNotes: string[] = [];
  let hasGovWarning = false;

  if (opsSettings.modelArmorMode === 'disabled') {
    hasGovWarning = true;
    govNotes.push('Model Armor SDP is disabled.');
  } else {
    govNotes.push(
      `Model Armor SDP (${opsSettings.modelArmorMode}) covers '${detectedWireProtocol}' traffic via Gateway callback.`,
    );
  }

  const enabledDowngradeTarget =
    allModels.find(
      (m) =>
        m.modelId === 'gemini-4-hydrogen' &&
        m.enabled &&
        (m.lifecycleStatus ?? 'active') === 'active',
    ) ??
    allModels.find(
      (m) =>
        m.enabled &&
        (m.lifecycleStatus ?? 'active') === 'active' &&
        m.modelId !== canonicalModelId &&
        (m.tier === 'flash' || m.tier === 'flash_lite'),
    );
  if (enabledDowngradeTarget) {
    govNotes.push(`90% auto-downgrade fallback target '${enabledDowngradeTarget.modelId}' is enabled.`);
  } else {
    hasGovWarning = true;
    govNotes.push('No enabled Flash/Flash-Lite model available for 90% auto-downgrade fallback.');
  }

  if (boundaries.egressBoundary === 'external_egress') {
    govNotes.push(
      'External Egress: prompts leave the GCP VPC perimeter and spend reconciliation uses gateway_estimated_only (separate vendor billing).',
    );
    if (!input.complianceAcknowledged) {
      hasGovWarning = true;
      govNotes.push('Compliance sign-off (complianceAcknowledged) will be required before publishing.');
    }
  } else {
    govNotes.push('In-perimeter GCP Vertex AI routing with Cloud Billing Export reconciliation.');
  }

  checks.push({
    id: 'governance_and_finops_readiness',
    label: 'Governance, DLP & FinOps Readiness',
    severity: hasGovWarning ? 'warning' : 'info',
    status: hasGovWarning ? 'warn' : 'pass',
    latencyMs: Math.max(1, Date.now() - govStart),
    detail: govNotes.join(' '),
    remediation: hasGovWarning
      ? boundaries.egressBoundary === 'external_egress' && !input.complianceAcknowledged
        ? 'Confirm External Egress & separate vendor billing compliance acknowledgement before publishing.'
        : 'Enable Model Armor SDP and maintain at least one enabled Flash model for 90% auto-downgrade.'
      : null,
  });

  // -------------------------------------------------------------------------
  // Aggregate Pre-Flight Gate Verdict & Sign Token Only on Full Critical Pass
  // -------------------------------------------------------------------------
  const totalChecks = checks.length;
  const completedChecks = checks.filter((c) => c.status !== 'skipped').length;
  const criticalChecks = checks.filter((c) => c.severity === 'critical');
  const anyCriticalFailed = criticalChecks.some((c) => c.status === 'fail');
  const allCriticalPassed =
    criticalChecks.length > 0 && criticalChecks.every((c) => c.status === 'pass');

  const preFlightStatus: ModelPreFlightStatus = anyCriticalFailed
    ? 'failed'
    : allCriticalPassed
      ? 'completed'
      : 'incomplete';
  const canPublish = preFlightStatus === 'completed';
  const totalLatencyMs = Math.max(1, Date.now() - startedMs);

  let verificationToken: string | null = null;
  let verificationExpiresAt: string | null = null;
  if (canPublish) {
    const signed = signModelVerificationToken(services.sessionSecret, specFingerprint, {
      testedAt,
      latencyMs: totalLatencyMs,
      actorUserId: resolveVerificationActorId(req),
    });
    verificationToken = signed.token;
    verificationExpiresAt = signed.expiresAt;
  }

  return {
    ok: canPublish,
    preFlightStatus,
    canPublish,
    verificationToken,
    verificationExpiresAt,
    specFingerprint,
    testedAt,
    totalLatencyMs,
    completedChecks,
    totalChecks,
    checks,
    ...(probeResponseText !== undefined ? { probeResponseText } : {}),
    ...(probeUsage !== undefined ? { probeUsage } : {}),
    detectedWireProtocol,
    egressBoundary: boundaries.egressBoundary,
    billingReconciliation: boundaries.billingReconciliation,
  };
}
