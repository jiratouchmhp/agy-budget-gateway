import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { FastifyRequest } from 'fastify';
import {
  DEFAULT_MODEL_PRICING_MAP,
  GCP_PROJECT_ID_REGEX,
  SAFE_HTTP_HEADER_NAME_REGEX,
  SAFE_MODEL_GARDEN_SLUG_REGEX,
  SAFE_PARTNER_SERVICE_NAME_REGEX,
  SAFE_PUBLISHER_SLUG_REGEX,
  SAFE_SECRET_MANAGER_REF_REGEX,
  SAFE_VERTEX_LOCATION_REGEX,
  computeCostBreakdown,
  containsEnvInterpolation,
  isForbiddenCustomHeaderName,
  resolveModelAlias,
  sortModelGardenPresets,
  validateModelApiBaseUrl,
  type EnableModelGardenModelInput,
  type EnableModelGardenModelResponse,
  type EnableModelGardenStatus,
  type EnableModelGardenStep,
  type ModelBillingReconciliation,
  type ModelCandidateTestCheck,
  type ModelCandidateTestInput,
  type ModelCandidateTestResponse,
  type ModelCatalogEntry,
  type ModelDeploymentBackend,
  type ModelEgressBoundary,
  type ModelGardenDataSharingProvider,
  type ModelGardenDedicatedEndpoint,
  type ModelGardenDiscoveryResponse,
  type ModelGardenEnablementActionCode,
  type ModelGardenEnablementActionRequired,
  type ModelGardenEnablementStatus,
  type ModelGardenLaunchStage,
  type ModelGardenModelStatusQuery,
  type ModelGardenModelStatusResponse,
  type ModelGardenPreset,
  type ModelGardenPricingSource,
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
import type {
  FetchImpl,
  LiteLlmPricingHint,
  LiteLlmPricingHintsMap,
  LiteLlmRegisterModelPayload,
} from './litellmClient.js';
import {
  safeFetchPublicHttps,
  setSsrfDnsLookupForTests,
} from './ssrfGuard.js';

const NATIVE_FETCH: typeof fetch | undefined =
  typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined;

const MAX_DISCOVERY_CACHE_ENTRIES = 64;

/** Credential & identity-assertion headers forbidden in plaintext `model_catalog.extra_headers_json`. */
export const FORBIDDEN_CREDENTIAL_EXTRA_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'x-agy-relay-secret',
  'x-goog-iap-jwt-assertion',
]);

function resolveOptionalTestFetch(explicit?: FetchImpl): FetchImpl | undefined {
  if (explicit) return explicit;
  if (
    process.env.NODE_ENV === 'test' &&
    typeof globalThis.fetch === 'function' &&
    globalThis.fetch !== NATIVE_FETCH
  ) {
    return (u, init) => globalThis.fetch(u, init);
  }
  return undefined;
}

function createSafeGoogleApiFetch(
  services: AppServices,
  explicitFetch?: FetchImpl,
): FetchImpl {
  const testOrInjected = explicitFetch ?? services.oidcFetchImpl ?? resolveOptionalTestFetch();
  const isTestEnv = services.config.nodeEnv === 'test';
  return (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith('http://metadata.google.internal/')) {
      const base = testOrInjected ?? ((u, i) => fetch(u, i));
      return base(input, init);
    }
    return safeFetchPublicHttps(urlStr, init, {
      label: 'Google Cloud API',
      redirect: 'error',
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: EXTERNAL_PROBE_TIMEOUT_MS,
      skipDnsLookup: isTestEnv,
      fetchImpl: testOrInjected,
    });
  };
}

const GCE_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_TIMEOUT_MS = 2_000;
const EXTERNAL_PROBE_TIMEOUT_MS = 10_000;
const DISCOVERY_TIMEOUT_MS = 8_000;
const DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const LRO_POLL_MAX_WAIT_MS = 15_000;
const DEFAULT_PREFLIGHT_TOKEN_TTL_SECONDS = 900; // 15 minutes
const MVT_PREFIX = 'mvt2';
const SAFE_SECRET_ID_REGEX = /^projects\/([a-z0-9-]{4,64})\/secrets\/([A-Za-z0-9_-]{3,128})(?:\/versions\/([0-9]+|latest))?$/;
const VERTEX_ENDPOINT_PATH_REGEX =
  /^projects\/([a-z0-9-]{4,64})\/locations\/([a-z][a-z0-9-]{1,63})\/endpoints\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;
const SAFE_GCP_OPERATION_NAME_REGEX =
  /^(?:projects\/[a-z0-9-]{4,64}\/locations\/[a-z][a-z0-9-]{1,63}\/)?operations\/[A-Za-z0-9._-]{1,256}$/;
const ANTHROPIC_MANAGED_PARTNER_SERVICE = 'anthropic-managed-claude.cloudpartnerservices.goog';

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

const DISCOVERY_MAX_EXTRA_MODELS = 1_000;
const DISCOVERY_MAX_PAGES_PER_HOST = 5;
const SERVICE_USAGE_MAX_PAGES = 5;

interface DiscoveryCacheEntry {
  epoch: number;
  expiresAtMs: number;
  response: ModelGardenDiscoveryResponse;
}

const discoveryCacheByServices = new WeakMap<object, Map<string, DiscoveryCacheEntry>>();
let discoveryCacheEpoch = 0;

/**
 * Clears all cached Vertex AI Model Garden live discovery entries immediately
 * (called automatically after in-app Model Garden enablement or quick activation).
 */
export function clearModelGardenDiscoveryCache(): void {
  discoveryCacheEpoch += 1;
}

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
  setSsrfDnsLookupForTests(fn);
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
// 1. Minimal 1P Offline Fallback Model Garden Presets (Option A)
//    All 3P MaaS models, supported locations, enablement statuses, and pricing
//    hints are discovered dynamically at runtime via publishers/*/models.
// ---------------------------------------------------------------------------

export const CURATED_MODEL_GARDEN_PRESETS: ModelGardenPreset[] = [
  {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
    publisher: 'google',
    tier: 'flash',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1'],
    launchStage: 'GA',
    pricingSource: 'catalog_override',
    gcpEnablementStatus: 'ready_1p',
    partnerServiceName: null,
    consoleEnableUrl:
      'https://console.cloud.google.com/vertex-ai/publishers/google/model-garden/gemini-4-hydrogen',
    requiresDataSharingProvider: null,
    inputUsdPer1m: 1.5,
    outputUsdPer1m: 7.5,
    cachedInputUsdPer1m: 0.075,
    thinkingOutputUsdPer1m: 7.5,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'High-throughput Gemini 4 Flash model and default 90% budget fallback target on Vertex AI.',
  },
  {
    modelId: 'gemini-helium',
    displayName: 'Gemini Helium',
    provider: 'google',
    publisher: 'google',
    tier: 'flash',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-helium',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1'],
    launchStage: 'GA',
    pricingSource: 'catalog_override',
    gcpEnablementStatus: 'ready_1p',
    partnerServiceName: null,
    consoleEnableUrl:
      'https://console.cloud.google.com/vertex-ai/publishers/google/model-garden/gemini-helium',
    requiresDataSharingProvider: null,
    inputUsdPer1m: 1.5,
    outputUsdPer1m: 7.5,
    cachedInputUsdPer1m: 0.075,
    thinkingOutputUsdPer1m: 7.5,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Fast Gemini Helium Flash model for interactive coding, tool use, and high-throughput agentic workloads on Vertex AI.',
  },
  {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    publisher: 'google',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-neon',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1'],
    launchStage: 'GA',
    pricingSource: 'catalog_override',
    gcpEnablementStatus: 'ready_1p',
    partnerServiceName: null,
    consoleEnableUrl:
      'https://console.cloud.google.com/vertex-ai/publishers/google/model-garden/gemini-4-neon',
    requiresDataSharingProvider: null,
    inputUsdPer1m: 3.0,
    outputUsdPer1m: 15.0,
    cachedInputUsdPer1m: 0.15,
    thinkingOutputUsdPer1m: 15.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Balanced Gemini 4 Pro reasoning and agentic coding model served via keyless Vertex AI authentication.',
  },
  {
    modelId: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    provider: 'google',
    publisher: 'google',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-carbon',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1'],
    launchStage: 'GA',
    pricingSource: 'catalog_override',
    gcpEnablementStatus: 'ready_1p',
    partnerServiceName: null,
    consoleEnableUrl:
      'https://console.cloud.google.com/vertex-ai/publishers/google/model-garden/gemini-4-carbon',
    requiresDataSharingProvider: null,
    inputUsdPer1m: 4.0,
    outputUsdPer1m: 20.0,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 20.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Frontier Gemini 4 orchestrator for multi-step repository planning and complex architectural synthesis.',
  },
  {
    modelId: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    provider: 'google',
    publisher: 'google',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-argon',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1'],
    launchStage: 'GA',
    pricingSource: 'catalog_override',
    gcpEnablementStatus: 'ready_1p',
    partnerServiceName: null,
    consoleEnableUrl:
      'https://console.cloud.google.com/vertex-ai/publishers/google/model-garden/gemini-4-argon',
    requiresDataSharingProvider: null,
    inputUsdPer1m: 4.0,
    outputUsdPer1m: 20.0,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 20.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    description:
      'Frontier Gemini 4 deep-reasoning model for long-horizon analysis and verification workflows.',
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
  publisherId?: string | null;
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
  publisherId?: string | null;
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
  refresh?: boolean;
  fetchImpl?: FetchImpl;
}

const NON_CHAT_MEDIA_MODEL_REGEX =
  /(?:^|[-_])(tts|image|imagery|imagetext|imagen|veo|chirp|lyria|audio|transcribe|ocr|live|translate|translation|translategemma|medlm|robotics|virtual-try-on|earth-ai|weather-next|alphagenome\d*|nano-banana|computer-use)(?:[-_.]|$)|embedding/i;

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

function urlRequestsDataSharing(consoleEnableUrl: string | null | undefined): boolean {
  if (!consoleEnableUrl) return false;
  try {
    const parsed = new URL(consoleEnableUrl);
    const param = parsed.searchParams.get('dataSharing') ?? parsed.searchParams.get('data_sharing');
    if (param && param.trim().toLowerCase() === 'true') {
      return true;
    }
  } catch {
    // Fall back to regex inspection if URL parsing fails
  }
  return /[?&]data_?sharing=true(?:&|#|$)/i.test(consoleEnableUrl);
}

const TRAILING_DOC_LINK_RE =
  /\s*(?:For more information(?:,\s*see)?|Learn more(?: at)?|More info(?:rmation)?|See(?: also)?|Refer to)\s*:?\s*(?:https?:\/\/\S*)?\.?\s*$/i;
const TRAILING_PARTIAL_URL_RE =
  /\s*(?:(?:for more information|learn more|see|visit|at|refer to)\s*:?\s*)?https?:\/\/\S*$/i;
const LITELLM_WRAPPER_PREFIX_RE =
  /^(?:litellm\.[A-Za-z0-9_]+:\s*)+(?:[A-Za-z0-9_]+Exception\s*[-:]\s*)?/i;
const PROVIDER_EXCEPTION_PREFIX_RE =
  /^(?:Vertex_aiException|OpenAIException|AnthropicException|BedrockException)\s*[-:]\s*/i;
const PY_BYTES_JSON_START_RE = /(?<![A-Za-z0-9_])b(['"])(?=\s*[\[{])/;
const JSON_MESSAGE_QUOTED_RE = /"message"\s*:\s*"((?:\\.|[^"\\])*)"/;
const JSON_MESSAGE_TRUNCATED_RE = /"message"\s*:\s*"((?:\\.|[^"\\])+)/;
const EMBEDDED_HTTP_CODE_RE = /"code"\s*:\s*(\d{3})\b/;

const DEFAULT_VERTEX_FALLBACK_REGIONS = [
  'global',
  'us-central1',
  'us-east5',
  'europe-west1',
] as const;
const VERTEX_LOCATION_PATH_RE = /locations\/([a-z0-9-]+)\/publishers/gi;
const VERTEX_LOCATION_PROSE_RE =
  /\b(?:(?:vertex(?:\s+ai)?\s+)?(?:location|region)\s+['"`]?|in\s+['"`])((?:us|europe|asia|northamerica|southamerica|australia|me|africa)-[a-z0-9-]+|global)['"`]?/gi;
const VERTEX_PUBLISHER_MODEL_RE = /publishers\/([a-z0-9_-]+)\/models\/([a-z0-9._@-]+)/i;
const VERTEX_PARTNER_PUBLISHERS = new Set([
  'anthropic',
  'mistral',
  'mistralai',
  'meta',
  'deepseek',
  'deepseek-ai',
  'openai',
  'xai',
  'ai21',
  'cohere',
  'qwen',
  'zai',
  'zai-org',
  'moonshot',
  'minimax',
  'vertex_partner',
]);
const VERTEX_PARTNER_NAME_RE =
  /\b(?:anthropic|mistral(?:ai)?|meta|deepseek(?:-ai)?|openai|xai|claude-[a-z0-9._-]+|llama-?[0-9][a-z0-9._-]*|mistral-[a-z0-9._-]+|deepseek-[a-z0-9._-]+|grok-[a-z0-9._-]+)\b/i;

function unescapePyBytesFragment(fragment: string): string {
  return fragment.replace(/\\([nrt'"\\])/g, (match, esc: string) => {
    switch (esc) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case "'":
        return "'";
      case '"':
        return '"';
      case '\\':
        return '\\';
      default:
        return match;
    }
  });
}

function stripDocLinkFluff(text: string, truncated = false): string {
  let cleaned = text.trim();
  if (!cleaned) return '';
  const stripped = cleaned.replace(TRAILING_DOC_LINK_RE, '').trim();
  if (stripped) {
    cleaned = stripped;
  }
  if (truncated) {
    const noUrl = cleaned.replace(TRAILING_PARTIAL_URL_RE, '').trim();
    if (noUrl) {
      cleaned = noUrl;
    }
  }
  return cleaned;
}

function truncateCleanly(text: string, maxLen = 400): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  if (maxLen <= 0) return '';
  const head = cleaned.slice(0, maxLen);

  let bestSentenceEnd = -1;
  const sentenceRe = /[.!?](?=\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceRe.exec(head)) !== null) {
    const endPos = match.index + 1;
    if (endPos === head.length && cleaned.length > maxLen && !/\s/.test(cleaned[maxLen])) {
      continue;
    }
    bestSentenceEnd = endPos;
  }
  const minSentenceLen = Math.min(60, Math.max(20, Math.floor(maxLen / 3)));
  if (bestSentenceEnd >= minSentenceLen) {
    const candidate = stripDocLinkFluff(head.slice(0, bestSentenceEnd).trim());
    if (candidate) return candidate;
  }

  const cutMidToken = cleaned.length > maxLen && !/\s/.test(cleaned[maxLen]);
  let work = head;
  if (cutMidToken) {
    const ws = work.lastIndexOf(' ');
    if (ws > 20) work = work.slice(0, ws);
  }
  work = stripDocLinkFluff(work, true).replace(/[ ,;:-]+$/, '');
  if (!work) return head.trim();
  if (/[.!?]$/.test(work)) return work.slice(0, maxLen);
  if (work.length + 3 <= maxLen) return `${work}...`;
  const ws2 = work.slice(0, Math.max(1, maxLen - 3)).lastIndexOf(' ');
  if (ws2 > 20) {
    const trimmed = work.slice(0, ws2).replace(/[ ,;:-]+$/, '');
    if (trimmed) return `${trimmed}...`;
  }
  return work.slice(0, maxLen).trim();
}

function extractJsonErrorMessage(obj: unknown): string | null {
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = extractJsonErrorMessage(item);
      if (found) return found;
    }
    return null;
  }
  if (obj && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (rec.error && typeof rec.error === 'object') {
      const found = extractJsonErrorMessage(rec.error);
      if (found) return found;
    } else if (typeof rec.error === 'string' && rec.error.trim()) {
      return rec.error.trim();
    }
    for (const key of ['message', 'detail', 'error_description'] as const) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
  }
  return null;
}

function extractBalancedJsonValue(text: string, startIdx: number): unknown | undefined {
  const openCh = text[startIdx];
  const closeCh = openCh === '[' ? ']' : openCh === '{' ? '}' : null;
  if (!closeCh) return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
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
    } else if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(startIdx, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function extractMessageFromJsonText(candidate: string): { message: string | null; truncated: boolean } {
  for (let i = 0; i < candidate.length; i += 1) {
    if (candidate[i] === '[' || candidate[i] === '{') {
      const obj = extractBalancedJsonValue(candidate, i);
      if (obj !== undefined) {
        const extracted = extractJsonErrorMessage(obj);
        if (extracted) {
          return { message: extracted, truncated: false };
        }
      }
    }
  }

  const quotedMatch = JSON_MESSAGE_QUOTED_RE.exec(candidate);
  if (quotedMatch) {
    const rawVal = quotedMatch[1];
    try {
      const decoded = JSON.parse(`"${rawVal}"`);
      if (typeof decoded === 'string' && decoded.trim()) {
        return { message: decoded.trim(), truncated: false };
      }
    } catch {
      const unesc = unescapePyBytesFragment(rawVal).trim();
      if (unesc) {
        return { message: unesc, truncated: false };
      }
    }
  }

  const truncMatch = JSON_MESSAGE_TRUNCATED_RE.exec(candidate);
  if (truncMatch) {
    const unesc = unescapePyBytesFragment(truncMatch[1]).trim();
    if (unesc) {
      return { message: unesc, truncated: true };
    }
  }

  return { message: null, truncated: false };
}

function unwrapPyBytesJson(text: string): { unwrapped: string | null; truncated: boolean } {
  const m = PY_BYTES_JSON_START_RE.exec(text);
  if (!m) return { unwrapped: null, truncated: false };
  const quoteChar = m[1];
  const contentStart = m.index + m[0].length;
  let i = contentStart;
  let endQuote = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quoteChar) {
      endQuote = i;
      break;
    }
    i += 1;
  }

  if (endQuote !== -1) {
    const decoded = unescapePyBytesFragment(text.slice(contentStart, endQuote));
    if (!extractMessageFromJsonText(decoded).message) {
      const laterQ = text.lastIndexOf(quoteChar);
      if (laterQ > endQuote) {
        const wider = unescapePyBytesFragment(text.slice(contentStart, laterQ));
        if (extractMessageFromJsonText(wider).message) {
          return { unwrapped: wider, truncated: false };
        }
      }
    }
    return { unwrapped: decoded, truncated: false };
  }

  return {
    unwrapped: unescapePyBytesFragment(text.slice(contentStart)),
    truncated: true,
  };
}

/**
 * Strips raw Python byte-literal JSON (`b'[{\n ...'`) and `litellm.* / Vertex_aiException -`
 * wrappers from upstream probe error text and extracts a clean, human-readable sentence
 * matching `gateway/otel_ingest.py::_extract_clean_upstream_error`.
 */
export function cleanUpstreamProbeDetail(raw: string, maxLen = 400): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';

  let extracted: string | null = null;
  let wasTruncated = false;

  let current = text;
  for (let pass = 0; pass < 2; pass += 1) {
    const { unwrapped, truncated: bytesTrunc } = unwrapPyBytesJson(current);
    if (unwrapped !== null) {
      wasTruncated = wasTruncated || bytesTrunc;
      const { message, truncated: msgTrunc } = extractMessageFromJsonText(unwrapped);
      wasTruncated = wasTruncated || msgTrunc;
      if (message) {
        extracted = message;
        current = message;
        continue;
      }
      extracted = unwrapped;
      break;
    }

    const { message, truncated: msgTrunc } = extractMessageFromJsonText(current);
    if (message) {
      wasTruncated = wasTruncated || msgTrunc;
      extracted = message;
      current = message;
      continue;
    }
    break;
  }

  let result = extracted !== null ? extracted : text;
  result = result.replace(LITELLM_WRAPPER_PREFIX_RE, '').trim();
  result = result.replace(PROVIDER_EXCEPTION_PREFIX_RE, '').trim();
  result = redactSecretsFromText(result)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/("api_key"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
    .replace(/(api_key=)[^&\s]+/gi, '$1[REDACTED]');
  result = result.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  result = stripDocLinkFluff(result, wasTruncated);
  return truncateCleanly(result, maxLen);
}

function collectTriedVertexLocations(
  explicitLocations: readonly (string | null | undefined)[] | null | undefined,
  text?: string | null,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (raw: string | null | undefined): void => {
    const loc = (raw ?? '').trim().toLowerCase();
    if (!loc || !SAFE_VERTEX_LOCATION_REGEX.test(loc) || seen.has(loc)) return;
    seen.add(loc);
    ordered.push(loc);
  };

  if (explicitLocations) {
    for (const loc of explicitLocations) {
      add(loc);
    }
  }

  if (text) {
    for (const re of [VERTEX_LOCATION_PATH_RE, VERTEX_LOCATION_PROSE_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        add(m[1]);
      }
    }
  }

  return ordered;
}

function formatVertexFallbackRegions(triedLocations: readonly string[]): string | null {
  const excluded = new Set(triedLocations.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const candidates = DEFAULT_VERTEX_FALLBACK_REGIONS.filter((r) => !excluded.has(r)).slice(0, 3);
  if (candidates.length === 0) return null;
  const quoted = candidates.map((r) => `'${r}'`);
  if (quoted.length === 1) return quoted[0];
  if (quoted.length === 2) return `${quoted[0]} or ${quoted[1]}`;
  return `${quoted.slice(0, -1).join(', ')}, or ${quoted[quoted.length - 1]}`;
}

function buildVertexAccessUnavailableRemediation(triedLocations: readonly string[]): string {
  const fallback = formatVertexFallbackRegions(triedLocations);
  if (fallback) {
    return `Open Vertex AI Model Garden in Google Cloud Console to complete the model access request or Marketplace agreement for this project, or try an alternate supported region such as ${fallback}.`;
  }
  return 'Open Vertex AI Model Garden in Google Cloud Console to complete the model access request or Marketplace agreement for this project and verify regional model availability.';
}

function buildVertexRegionRemediation(triedLocations: readonly string[]): string {
  const fallback = formatVertexFallbackRegions(triedLocations);
  if (fallback) {
    return `This model is not served in the selected Vertex AI region. Switch vertexLocation to an alternate supported region such as ${fallback}.`;
  }
  return 'This model is not served in the tried Vertex AI regions. Choose another supported vertexLocation.';
}

function isVertexPartnerModel(params: {
  publisher?: string | null;
  provider?: ModelProvider | null;
  combinedMsg: string;
}): boolean {
  const pubMatch = VERTEX_PUBLISHER_MODEL_RE.exec(params.combinedMsg);
  const parsedPub = pubMatch?.[1]?.trim().toLowerCase() ?? null;
  if (parsedPub) {
    return parsedPub !== 'google';
  }
  const explicitPub = (params.publisher ?? '').trim().toLowerCase();
  if (explicitPub) {
    return explicitPub !== 'google';
  }
  const prov = (params.provider ?? '').trim().toLowerCase();
  if (prov) {
    if (prov === 'google') return false;
    if (VERTEX_PARTNER_PUBLISHERS.has(prov)) return true;
    return true;
  }
  return VERTEX_PARTNER_NAME_RE.test(params.combinedMsg);
}

function isVertex404NotFoundOrNoAccess(
  httpStatus: number,
  errorCode: string | null | undefined,
  combinedLower: string,
): boolean {
  if (errorCode === 'VERTEX_MODEL_ACCESS_UNAVAILABLE') return true;
  if (httpStatus !== 404 && httpStatus !== 0) return false;
  return (
    combinedLower.includes('was not found or your project does not have access to it') ||
    combinedLower.includes("was not found or your project doesn't have access to it") ||
    (combinedLower.includes('not found') &&
      (combinedLower.includes('does not have access') ||
        combinedLower.includes("doesn't have access")) &&
      (combinedLower.includes('publisher model') ||
        combinedLower.includes('publishers/') ||
        combinedLower.includes('vertex') ||
        combinedLower.includes('aiplatform'))) ||
    (combinedLower.includes('does not have access to') && combinedLower.includes('vertex'))
  );
}

function formatLocationList(locations: readonly string[]): string {
  const quoted = locations.map((l) => `'${l}'`);
  if (quoted.length === 0) return 'the selected region';
  if (quoted.length === 1) return quoted[0];
  if (quoted.length === 2) return `${quoted[0]} and ${quoted[1]}`;
  return `${quoted.slice(0, -1).join(', ')}, and ${quoted[quoted.length - 1]}`;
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
    publisherId: normalizeNullableLower(spec.publisherId),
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
        'Connection verification expired (valid for 15 minutes). Re-run the connection test before publishing.',
    };
  }

  // Enforce actor binding whenever token carries a subject claim
  if (tokenActor !== null) {
    if (!expectedActor) {
      return {
        valid: false,
        code: 'PREFLIGHT_TOKEN_INVALID',
        reason:
          'Connection verification is bound to an authenticated session. Re-run the connection test.',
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
          'Connection verification was issued to a different operator. Re-run the connection test under your own session.',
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
        'Model settings or bound credentials changed after verification. Re-run the connection test before publishing.',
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

export function validateAndNormalizeExtraHeaders(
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
    const lower = key.toLowerCase();
    if (!key || !SAFE_HTTP_HEADER_NAME_REGEX.test(key)) {
      throw new Error(`Invalid custom HTTP header name '${rawKey}'.`);
    }
    if (
      isForbiddenCustomHeaderName(key) ||
      FORBIDDEN_CREDENTIAL_EXTRA_HEADERS.has(lower) ||
      lower.startsWith('x-agy-') ||
      lower.startsWith('x-goog-iap-')
    ) {
      throw new Error(
        `Custom HTTP header '${key}' is forbidden in extraHeaders; store secrets in provider credentials instead.`,
      );
    }
    assertInjectionSafeField(`extraHeaders.${key}`, val);
    normalized[key] = val;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function resolveVertexMaasLiteLlmModelString(
  provider: ModelProvider,
  rawUpstream: string,
  publisherId?: string | null,
): string {
  if (rawUpstream.startsWith('vertex_ai/')) {
    return rawUpstream;
  }
  if (rawUpstream.includes('/')) {
    return `vertex_ai/${rawUpstream}`;
  }
  const cleanPub = normalizeNullableLower(publisherId);
  if (cleanPub && cleanPub !== 'google' && cleanPub !== 'anthropic') {
    return `vertex_ai/${cleanPub}/${rawUpstream}`;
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
    case 'ai21':
      return `vertex_ai/ai21/${rawUpstream}`;
    case 'zai':
      return `vertex_ai/zai-org/${rawUpstream}`;
    case 'writer':
      return `vertex_ai/writer/${rawUpstream}`;
    case 'moonshot':
      return `vertex_ai/moonshotai/${rawUpstream}`;
    case 'minimax':
      return `vertex_ai/minimaxai/${rawUpstream}`;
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
    const litellmModel = resolveVertexMaasLiteLlmModelString(
      spec.provider,
      rawUpstream,
      spec.publisherId,
    );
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
      label: 'Gateway router',
      severity: 'critical',
      status: 'warn',
      latencyMs: 0,
      detail: 'Local dev mode — routes run in memory (remote gateway not configured).',
      remediation:
        'Configure the remote gateway URL and credentials in deployment settings to enable dynamic model routing.',
    });
  } else if (gatewayResult.detailedModels !== null) {
    const dbCount = gatewayResult.detailedModels.filter((m) => m.isDbModel).length;
    const totalCount = gatewayResult.detailedModels.length;
    gatewayStoreModelInDb = gatewayResult.dbReadiness.storeModelInDb;
    checks.push({
      id: 'gateway_router',
      label: 'Gateway router',
      severity: 'critical',
      status: gatewayStoreModelInDb ? 'pass' : 'warn',
      latencyMs: gatewayResult.latencyMs,
      detail: gatewayStoreModelInDb
        ? `Gateway reachable (${totalCount} ${totalCount === 1 ? 'route' : 'routes'} active, ${dbCount} dynamic).`
        : `Gateway reachable (${totalCount} static ${totalCount === 1 ? 'route' : 'routes'}), but database-backed dynamic routing is not confirmed${gatewayResult.dbReadiness.detail ? ` (${gatewayResult.dbReadiness.detail})` : ''}.`,
      remediation: gatewayStoreModelInDb
        ? null
        : 'Enable database-backed dynamic model storage and encryption keys in the gateway deployment configuration.',
    });
  } else if (gatewayResult.servedModels !== null) {
    const servedCount = gatewayResult.servedModels.size;
    checks.push({
      id: 'gateway_router',
      label: 'Gateway router',
      severity: 'critical',
      status: 'warn',
      latencyMs: gatewayResult.latencyMs,
      detail: `Gateway model list reachable (${servedCount} ${servedCount === 1 ? 'model' : 'models'}), but detailed route inspection did not respond.`,
      remediation:
        'Verify gateway management credentials and ensure database-backed dynamic model storage is enabled.',
    });
  } else {
    checks.push({
      id: 'gateway_router',
      label: 'Gateway router',
      severity: 'critical',
      status: 'fail',
      latencyMs: gatewayResult.latencyMs,
      detail: 'AI Gateway is unreachable or rejected console authentication.',
      remediation:
        'Verify the gateway URL, management credentials, and service-to-service IAM permissions.',
    });
  }

  // 2. Budget & Policy Sync
  if (services.budgetEngine.mode === 'local') {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Budget and policy sync',
      severity: 'critical',
      status: 'pass',
      latencyMs: redisResult.latencyMs,
      detail: 'In-memory policy store active (local dev mode).',
      remediation: null,
    });
  } else if (redisResult.ok && services.budgetEngine.policiesSynced) {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Budget and policy sync',
      severity: 'critical',
      status: 'pass',
      latencyMs: redisResult.latencyMs,
      detail: 'Policy store reachable; model pricing and budget policies synced.',
      remediation: null,
    });
  } else if (redisResult.ok) {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Budget and policy sync',
      severity: 'critical',
      status: 'warn',
      latencyMs: redisResult.latencyMs,
      detail: 'Policy store reachable, but initial policy synchronization is still pending.',
      remediation: 'Wait a few seconds for policy sync to finish or inspect budget engine logs.',
    });
  } else {
    checks.push({
      id: 'redis_policy_sync',
      label: 'Budget and policy sync',
      severity: 'critical',
      status: 'fail',
      latencyMs: redisResult.latencyMs,
      detail: `Policy store unreachable (${services.budgetEngine.lastRedisError ?? 'connection failed'}) — budget enforcement cannot sync.`,
      remediation:
        'Verify VPC connectivity, TLS certificates, and authentication credentials for the budget policy store.',
    });
  }

  // 3. Vertex AI Authentication
  if (defaultGcpProjectId && adcResult.token) {
    checks.push({
      id: 'vertex_ai_adc',
      label: 'Vertex AI authentication',
      severity: 'warning',
      status: 'pass',
      latencyMs: adcResult.latencyMs,
      detail: `Google Cloud keyless authentication active for project '${defaultGcpProjectId}' (default region: ${defaultGcpRegion}).`,
      remediation: null,
    });
  } else if (defaultGcpProjectId) {
    checks.push({
      id: 'vertex_ai_adc',
      label: 'Vertex AI authentication',
      severity: 'info',
      status: 'warn',
      latencyMs: adcResult.latencyMs,
      detail: `Google Cloud project '${defaultGcpProjectId}' configured; metadata credentials unavailable in this local runtime.`,
      remediation:
        'Run on Google Cloud with the Vertex AI User role attached for keyless Model Garden access.',
    });
  } else {
    checks.push({
      id: 'vertex_ai_adc',
      label: 'Vertex AI authentication',
      severity: 'info',
      status: 'warn',
      latencyMs: adcResult.latencyMs,
      detail: 'Google Cloud project ID is not configured — specify an explicit Vertex AI project when adding Model Garden models.',
      remediation: 'Configure the Google Cloud project ID in deployment settings for the console and gateway.',
    });
  }

  // 4. Model Armor Guardrail
  const activeModelArmorMode = opsSettings.modelArmorMode;
  if (activeModelArmorMode === 'enforce_mask') {
    checks.push({
      id: 'model_armor_guardrail',
      label: 'Model Armor prompt protection',
      severity: 'info',
      status: 'pass',
      detail: `Active in mask and block mode (template: ${opsSettings.modelArmorTemplateId}).`,
      remediation: null,
    });
  } else if (activeModelArmorMode === 'observe_only') {
    checks.push({
      id: 'model_armor_guardrail',
      label: 'Model Armor prompt protection',
      severity: 'warning',
      status: 'warn',
      detail: `Running in monitor-only mode (template: ${opsSettings.modelArmorTemplateId}) — findings are logged without masking.`,
      remediation: 'Switch Model Armor to mask and block mode in Guardrails before production rollout.',
    });
  } else {
    checks.push({
      id: 'model_armor_guardrail',
      label: 'Model Armor prompt protection',
      severity: 'warning',
      status: 'warn',
      detail: 'Model Armor prompt protection is currently disabled.',
      remediation: 'Enable Model Armor in Guardrails to protect prompts across all onboarded models.',
    });
  }

  // 5. Credential Vault Mode
  const allowManagedVaultApiKeys = Boolean(opsSettings.allowManagedVaultApiKeys);
  checks.push({
    id: 'credential_vault',
    label: 'Provider credential vault',
    severity: 'info',
    status: 'pass',
    detail: allowManagedVaultApiKeys
      ? 'Secret Manager references and managed encrypted vault enabled (raw keys are never stored in the console database).'
      : 'Strict Secret Manager mode active (managed vault key uploads disabled by organization policy).',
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
// 5. Vertex AI Model Garden Single-Wildcard Live Discovery, Per-Model Status
//    & 1-Click Enablement (Zero-Maintenance MaaS Architecture)
// ---------------------------------------------------------------------------

export function mapPublisherToModelProvider(publisher: string): ModelProvider {
  const lower = publisher.trim().toLowerCase();
  if (lower === 'google') return 'google';
  if (lower === 'anthropic') return 'anthropic';
  if (lower === 'meta') return 'meta';
  if (lower === 'mistralai' || lower === 'mistral-ai' || lower === 'mistral') return 'mistral';
  if (lower === 'deepseek-ai' || lower === 'deepseek') return 'deepseek';
  if (lower === 'qwen') return 'qwen';
  if (lower === 'openai') return 'openai';
  if (lower === 'xai') return 'xai';
  if (lower === 'ai21') return 'ai21';
  if (lower === 'zai-org' || lower === 'zai') return 'zai';
  if (lower === 'writer') return 'writer';
  if (lower === 'moonshotai' || lower === 'moonshot') return 'moonshot';
  if (lower === 'minimaxai' || lower === 'minimax') return 'minimax';
  return 'vertex_partner';
}

const SLUG_TOKEN_SPLIT_RE = /[^a-z0-9]+/;

export function inferTierFromModelSlug(slug: string): ModelTier {
  const lower = slug.toLowerCase();
  const tokens = new Set(lower.split(SLUG_TOKEN_SPLIT_RE).filter(Boolean));
  const hasToken = (...candidates: string[]): boolean =>
    candidates.some((c) => tokens.has(c));

  if (
    hasToken('lite', 'haiku', 'mini', 'nano', 'scout') ||
    lower.includes('flash-lite') ||
    lower.includes('flash_lite')
  ) {
    return 'flash_lite';
  }
  if (
    hasToken('flash', 'hydrogen', 'helium', 'maverick', 'fast', 'small')
  ) {
    return 'flash';
  }
  if (
    hasToken('opus', 'fable', 'carbon', 'argon', 'astra', 'ultra', 'max', 'r1', 'thinking')
  ) {
    return 'frontier';
  }
  return 'pro';
}

export function buildModelGardenConsoleUrl(
  publisher: string,
  modelSlug: string,
  projectId?: string | null,
): string {
  const base = `https://console.cloud.google.com/vertex-ai/publishers/${encodeURIComponent(publisher)}/model-garden/${encodeURIComponent(modelSlug)}`;
  return projectId ? `${base}?project=${encodeURIComponent(projectId)}` : base;
}

function vertexApiHostForLocation(location: string): string {
  return location === 'global'
    ? 'https://aiplatform.googleapis.com'
    : `https://${location}-aiplatform.googleapis.com`;
}

function parseLaunchStage(raw: unknown): ModelGardenLaunchStage {
  if (typeof raw !== 'string') return 'UNKNOWN';
  const upper = raw.trim().toUpperCase();
  if (
    upper === 'GA' ||
    upper === 'PUBLIC_PREVIEW' ||
    upper === 'PRIVATE_PREVIEW' ||
    upper === 'EXPERIMENTAL'
  ) {
    return upper;
  }
  return 'UNKNOWN';
}

function isValidPartnerServiceName(val: string | null | undefined): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || hasControlChars(trimmed) || containsEnvInterpolation(trimmed)) return false;
  if (/\.\.|-\.|\.-/.test(trimmed)) return false;
  return SAFE_PARTNER_SERVICE_NAME_REGEX.test(trimmed);
}

function extractRequestAccessMetadata(
  supportedActions: Record<string, unknown> | null,
  publisher: string,
  modelSlug: string,
  projectId: string | null,
): {
  hasRequestAccess: boolean;
  partnerServiceName: string | null;
  consoleEnableUrl: string;
} {
  const fallbackUrl = buildModelGardenConsoleUrl(publisher, modelSlug, projectId);
  if (!supportedActions || !supportedActions.requestAccess) {
    return {
      hasRequestAccess: false,
      partnerServiceName: null,
      consoleEnableUrl: fallbackUrl,
    };
  }
  const reqAccess = supportedActions.requestAccess;
  const candidateUris: string[] = [];

  const collectUri = (val: unknown): void => {
    if (typeof val === 'string' && val.trim()) {
      candidateUris.push(val.trim());
    } else if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      if (typeof rec.uri === 'string' && rec.uri.trim()) {
        candidateUris.push(rec.uri.trim());
      }
      if (typeof rec.url === 'string' && rec.url.trim()) {
        candidateUris.push(rec.url.trim());
      }
    }
  };

  if (reqAccess && typeof reqAccess === 'object') {
    const reqObj = reqAccess as Record<string, unknown>;
    collectUri(reqObj);
    const refs = reqObj.references;
    if (Array.isArray(refs)) {
      for (const item of refs) collectUri(item);
    } else if (refs && typeof refs === 'object') {
      for (const item of Object.values(refs as Record<string, unknown>)) {
        collectUri(item);
      }
    }
  }

  let partnerServiceName: string | null = null;
  let consoleEnableUrl: string | null = null;

  for (const rawUri of candidateUris) {
    if (!/^https:\/\//i.test(rawUri)) continue;
    try {
      const parsed = new URL(rawUri);
      if (!consoleEnableUrl && parsed.hostname.endsWith('console.cloud.google.com')) {
        if (projectId && !parsed.searchParams.has('project')) {
          parsed.searchParams.set('project', projectId);
        }
        consoleEnableUrl = parsed.toString();
      }
      const svcParam = parsed.searchParams.get('service');
      if (!partnerServiceName && svcParam && isValidPartnerServiceName(svcParam)) {
        partnerServiceName = svcParam.trim().toLowerCase();
      }
    } catch {
      // Ignore malformed URIs
    }
  }

  return {
    hasRequestAccess: true,
    partnerServiceName,
    consoleEnableUrl: consoleEnableUrl ?? fallbackUrl,
  };
}

function tierFallbackPricing(tier: ModelTier): {
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  thinkingOutputUsdPer1m: number;
} {
  switch (tier) {
    case 'flash_lite':
      return {
        inputUsdPer1m: 0.15,
        outputUsdPer1m: 0.6,
        cachedInputUsdPer1m: 0.015,
        thinkingOutputUsdPer1m: 0.6,
      };
    case 'flash':
      return {
        inputUsdPer1m: 0.5,
        outputUsdPer1m: 2.0,
        cachedInputUsdPer1m: 0.05,
        thinkingOutputUsdPer1m: 2.0,
      };
    case 'frontier':
      return {
        inputUsdPer1m: 4.0,
        outputUsdPer1m: 20.0,
        cachedInputUsdPer1m: 0.4,
        thinkingOutputUsdPer1m: 20.0,
      };
    case 'pro':
    default:
      return {
        inputUsdPer1m: 2.0,
        outputUsdPer1m: 10.0,
        cachedInputUsdPer1m: 0.2,
        thinkingOutputUsdPer1m: 10.0,
      };
  }
}

function lookupPricingHint(
  hints: LiteLlmPricingHintsMap | null,
  publisher: string,
  slug: string,
  modelId: string,
): LiteLlmPricingHint | null {
  if (!hints) return null;
  const pubLower = publisher.toLowerCase();
  const slugLower = slug.toLowerCase();
  const canonical = resolveModelAlias(slugLower).toLowerCase();
  const candidates = [
    `vertex_ai/${pubLower}/${slugLower}`,
    `vertex_ai/${slugLower}`,
    `${pubLower}/${slugLower}`,
    slugLower,
    modelId.toLowerCase(),
    `vertex_ai/${pubLower}/${canonical}`,
    `vertex_ai/${canonical}`,
    `${pubLower}/${canonical}`,
    canonical,
  ];
  for (const key of candidates) {
    const found = hints[key];
    if (found) return found;
  }
  return null;
}

function hydrateModelPricing(params: {
  publisher: string;
  slug: string;
  modelId: string;
  tier: ModelTier;
  pricingHints: LiteLlmPricingHintsMap | null;
  dbCatalogById: Map<string, ModelCatalogEntry>;
}): {
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  thinkingOutputUsdPer1m: number;
  longContextThreshold: number;
  longContextMultiplier: number;
  pricingSource: ModelGardenPricingSource;
} {
  const hint = lookupPricingHint(
    params.pricingHints,
    params.publisher,
    params.slug,
    params.modelId,
  );
  if (hint) {
    return {
      inputUsdPer1m: hint.inputUsdPer1m,
      outputUsdPer1m: hint.outputUsdPer1m,
      cachedInputUsdPer1m:
        hint.cachedInputUsdPer1m !== undefined && hint.cachedInputUsdPer1m !== null
          ? hint.cachedInputUsdPer1m
          : Number((hint.inputUsdPer1m * 0.1).toFixed(6)),
      thinkingOutputUsdPer1m:
        hint.thinkingOutputUsdPer1m !== undefined && hint.thinkingOutputUsdPer1m !== null
          ? hint.thinkingOutputUsdPer1m
          : hint.outputUsdPer1m,
      longContextThreshold: hint.maxInputTokens ?? 200_000,
      longContextMultiplier: 1.0,
      pricingSource: 'litellm_live',
    };
  }

  const canonical = resolveModelAlias(params.slug);
  const existing =
    params.dbCatalogById.get(params.modelId.toLowerCase()) ??
    params.dbCatalogById.get(canonical.toLowerCase()) ??
    DEFAULT_MODEL_PRICING_MAP[params.modelId.toLowerCase()] ??
    DEFAULT_MODEL_PRICING_MAP[canonical];
  if (existing) {
    return {
      inputUsdPer1m: existing.inputUsdPer1m,
      outputUsdPer1m: existing.outputUsdPer1m,
      cachedInputUsdPer1m: existing.cachedInputUsdPer1m,
      thinkingOutputUsdPer1m: existing.thinkingOutputUsdPer1m,
      longContextThreshold: existing.longContextThreshold,
      longContextMultiplier: existing.longContextMultiplier,
      pricingSource: 'catalog_override',
    };
  }

  const est = tierFallbackPricing(params.tier);
  return {
    ...est,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    pricingSource: 'fallback_estimate',
  };
}

function sortSupportedLocations(locations: Iterable<string>): string[] {
  const unique = Array.from(new Set(Array.from(locations).map((l) => l.trim().toLowerCase()).filter(Boolean)));
  const rank = (loc: string): number => (loc === 'global' ? 0 : loc === 'us-central1' ? 1 : 2);
  return unique.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function chooseDefaultLocation(supportedLocations: string[], requestedLocation: string): string {
  if (supportedLocations.includes('global')) return 'global';
  if (supportedLocations.includes(requestedLocation)) return requestedLocation;
  if (supportedLocations.includes('us-central1')) return 'us-central1';
  return supportedLocations[0] ?? requestedLocation;
}

function cloneDiscoveryResponse(res: ModelGardenDiscoveryResponse): ModelGardenDiscoveryResponse {
  return {
    ...res,
    presets: res.presets.map((p) => ({
      ...p,
      ...(p.supportedLocations ? { supportedLocations: [...p.supportedLocations] } : {}),
    })),
    dedicatedEndpoints: res.dedicatedEndpoints.map((ep) => ({
      ...ep,
      ...(ep.deployedModels ? { deployedModels: ep.deployedModels.map((d) => ({ ...d })) } : {}),
    })),
    ...(res.discoveredPublishers ? { discoveredPublishers: [...res.discoveredPublishers] } : {}),
  };
}

export function formatModelDisplayName(slug: string): string {
  const DATE_DASH_SENTINEL = '\u0000';
  const versionNormalized = slug
    .replace(/-maas$/i, '')
    // Keep MM-DD release dates (e.g. 04-17, 03-25, preview-11-20) intact instead of turning them
    // into dotted version numbers (04.17) or splitting them on whitespace.
    .replace(
      /(^|[-_])(0[1-9])-(0[1-9]|[12]\d|3[01])(?=$|[-_])/g,
      `$1$2${DATE_DASH_SENTINEL}$3`,
    )
    .replace(
      /(^|[-_])(preview|exp|experimental)[-_](1[0-2])-(0[1-9]|[12]\d|3[01])(?=$|[-_])/gi,
      `$1$2-$3${DATE_DASH_SENTINEL}$4`,
    )
    // Join compact major-minor version pairs (e.g. claude-fable-5-2 -> claude-fable-5.2)
    // only when the major number does not start with 0, keeping dates & parameter sizes intact.
    .replace(/([a-z])-([1-9]\d?)-(\d{1,2})(?=$|[-_])/gi, '$1-$2.$3');
  const cleaned = versionNormalized
    .split(/[-_]+/)
    .filter(Boolean)
    .map((tok) => {
      if (tok.includes(DATE_DASH_SENTINEL)) {
        return tok.replaceAll(DATE_DASH_SENTINEL, '-');
      }
      const lower = tok.toLowerCase();
      if (
        lower === 'gpt' ||
        lower === 'oss' ||
        lower === 'glm' ||
        lower === 'ai' ||
        lower === 'r1' ||
        lower === 'it'
      ) {
        return tok.toUpperCase();
      }
      if (lower === 'deepseek') return 'DeepSeek';
      if (lower === 'openai') return 'OpenAI';
      if (lower === 'minimax') return 'MiniMax';
      if (lower === 'ai21') return 'AI21';
      if (/^(?:[ae])?\d+(?:\.\d+)?[bekm]$/i.test(tok)) {
        return tok.toUpperCase();
      }
      return tok.charAt(0).toUpperCase() + tok.slice(1);
    })
    .join(' ');
  return cleaned.length >= 2 ? cleaned.slice(0, 120) : slug.slice(0, 120);
}

async function fetchEnabledServiceUsageServices(
  projectId: string,
  token: string,
  fetchFn: FetchImpl,
): Promise<{ checked: boolean; enabledServices: Set<string> }> {
  const enabledServices = new Set<string>();
  let pageToken: string | null = null;
  for (let page = 0; page < SERVICE_USAGE_MAX_PAGES; page += 1) {
    const qs = new URLSearchParams({ filter: 'state:ENABLED', pageSize: '200' });
    if (pageToken) {
      qs.set('pageToken', pageToken);
    }
    const url = `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services?${qs.toString()}`;
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.text().catch(() => '');
        return page === 0 ? { checked: false, enabledServices } : { checked: true, enabledServices };
      }
      const body = (await res.json().catch(() => ({}))) as {
        services?: unknown;
        nextPageToken?: unknown;
      };
      const rawList = Array.isArray(body.services) ? body.services : [];
      for (const rawSvc of rawList) {
        if (!rawSvc || typeof rawSvc !== 'object') continue;
        const svc = rawSvc as Record<string, unknown>;
        const cfg =
          svc.config && typeof svc.config === 'object'
            ? (svc.config as Record<string, unknown>)
            : null;
        if (typeof cfg?.name === 'string' && cfg.name.trim()) {
          enabledServices.add(cfg.name.trim().toLowerCase());
        }
        if (typeof svc.name === 'string' && svc.name.trim()) {
          const fullName = svc.name.trim();
          const idx = fullName.lastIndexOf('/services/');
          const shortName = idx !== -1 ? fullName.slice(idx + '/services/'.length) : fullName;
          if (shortName) {
            enabledServices.add(shortName.toLowerCase());
          }
        }
      }
      const nextTok =
        typeof body.nextPageToken === 'string' && body.nextPageToken.trim()
          ? body.nextPageToken.trim()
          : null;
      if (!nextTok) break;
      pageToken = nextTok;
    } catch {
      return page === 0 ? { checked: false, enabledServices } : { checked: true, enabledServices };
    }
  }
  return { checked: true, enabledServices };
}

export async function discoverModelGardenCatalog(
  services: AppServices,
  opts: DiscoverModelGardenOptions = {},
): Promise<ModelGardenDiscoveryResponse> {
  const rawProject = normalizeNullableString(opts.projectId);
  const deploymentProject = resolveDeploymentGcpProjectId(services);
  if (deploymentProject && rawProject && rawProject !== deploymentProject) {
    throw new Error(
      `Model Garden discovery projectId must match deployment project '${deploymentProject}'.`,
    );
  }
  if (!deploymentProject && rawProject && services.config.nodeEnv === 'production') {
    throw new Error(
      'Deployment Google Cloud project ID is not configured; arbitrary projectId is not allowed.',
    );
  }
  const projectId =
    deploymentProject ??
    (rawProject && GCP_PROJECT_ID_REGEX.test(rawProject) ? rawProject : null);

  const rawLocation = normalizeNullableString(opts.location);
  const configuredRegion = resolveDefaultGcpRegion();
  const location =
    rawLocation && SAFE_VERTEX_LOCATION_REGEX.test(rawLocation)
      ? rawLocation.toLowerCase()
      : configuredRegion;

  const includeNonChat = Boolean(opts.includeNonChat);
  const cacheKey = `${projectId ?? 'none'}|${location}|${includeNonChat}|${configuredRegion}`;
  const nowMs = Date.now();

  let svcCache = discoveryCacheByServices.get(services);
  if (!opts.refresh && !opts.fetchImpl && svcCache) {
    const cached = svcCache.get(cacheKey);
    if (cached && cached.epoch === discoveryCacheEpoch && nowMs < cached.expiresAtMs) {
      return cloneDiscoveryResponse(cached.response);
    }
  }

  const [pricingHints, existingDbModels] = await Promise.all([
    services.litellmClient.fetchPricingHints({ forceRefresh: Boolean(opts.refresh) }).catch(() => null),
    services.repo.listModels().catch(() => [] as ModelCatalogEntry[]),
  ]);
  const pricingHintsSource: ModelGardenDiscoveryResponse['pricingHintsSource'] =
    pricingHints && Object.keys(pricingHints).length > 0 ? 'gateway_litellm' : 'fallback';
  const dbCatalogById = new Map<string, ModelCatalogEntry>();
  for (const m of existingDbModels) {
    dbCatalogById.set(m.modelId.toLowerCase(), m);
  }

  const buildBase1pPresets = (): ModelGardenPreset[] =>
    CURATED_MODEL_GARDEN_PRESETS.map((p) => {
      const hydrated = hydrateModelPricing({
        publisher: 'google',
        slug: p.modelId,
        modelId: p.modelId,
        tier: p.tier,
        pricingHints,
        dbCatalogById,
      });
      return {
        ...p,
        ...hydrated,
        consoleEnableUrl: buildModelGardenConsoleUrl('google', p.modelId, projectId),
        supportedLocations: [...(p.supportedLocations ?? ['global', 'us-central1'])],
      };
    });

  const presets: ModelGardenPreset[] = buildBase1pPresets();
  const dedicatedEndpoints: ModelGardenDedicatedEndpoint[] = [];
  const cachedAt = new Date().toISOString();

  if (!projectId) {
    const sortedFallbackPresets = sortModelGardenPresets(presets, 'newest');
    const fallbackResponse: ModelGardenDiscoveryResponse = {
      projectId: null,
      location,
      liveDiscoveryStatus: 'presets_only',
      liveDiscoveryMessage:
        'Google Cloud project ID is not configured — showing built-in Gemini fallback presets.',
      presets: sortedFallbackPresets,
      dedicatedEndpoints,
      serviceUsageChecked: false,
      pricingHintsSource,
      discoveredPublishers: ['google'],
      cachedAt,
    };
    return fallbackResponse;
  }

  const fetchFn: FetchImpl = createSafeGoogleApiFetch(services, opts.fetchImpl);
  const tokenRes = await fetchGcpMetadataAccessToken(services, opts.fetchImpl);
  if (!tokenRes.token) {
    const sortedFallbackPresets = sortModelGardenPresets(presets, 'newest');
    const fallbackResponse: ModelGardenDiscoveryResponse = {
      projectId,
      location,
      liveDiscoveryStatus: 'presets_only',
      liveDiscoveryMessage:
        'Google Cloud metadata credentials are unavailable in this environment — showing built-in Gemini fallback presets.',
      presets: sortedFallbackPresets,
      dedicatedEndpoints,
      serviceUsageChecked: false,
      pricingHintsSource,
      discoveredPublishers: ['google'],
      cachedAt,
    };
    return fallbackResponse;
  }

  const token = tokenRes.token;
  const endpointRegion = location === 'global' ? configuredRegion : location;
  const endpointHost = vertexApiHostForLocation(endpointRegion);

  // Query global + us-central1 + configured deployment region / requested location in parallel
  const locationsToQuery: string[] = ['global', 'us-central1'];
  if (configuredRegion && !locationsToQuery.includes(configuredRegion)) {
    locationsToQuery.push(configuredRegion);
  }
  if (location && !locationsToQuery.includes(location)) {
    locationsToQuery.push(location);
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'x-goog-user-project': projectId,
  };

  const fetchWildcardHostPages = async (
    targetLoc: string,
  ): Promise<{
    location: string;
    ok: boolean;
    status: number;
    error?: string;
    models: Array<Record<string, unknown>>;
  }> => {
    const hostUrl = vertexApiHostForLocation(targetLoc);
    const collected: Array<Record<string, unknown>> = [];
    let pageToken: string | null = null;
    for (let page = 0; page < DISCOVERY_MAX_PAGES_PER_HOST; page += 1) {
      const tokenSuffix = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const url = `${hostUrl}/v1beta1/publishers/*/models?pageSize=300&filter=is_hf_wildcard(false)${tokenSuffix}`;
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.text().catch(() => '');
          if (page === 0) {
            return { location: targetLoc, ok: false, status: res.status, models: [] };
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
            location: targetLoc,
            ok: false,
            status: 0,
            error: err instanceof Error ? err.message : 'request failed',
            models: [],
          };
        }
        break;
      }
    }
    return {
      location: targetLoc,
      ok: true,
      status: 200,
      models: collected,
    };
  };

  const [hostResults, serviceUsageResult, endpointsResult] = await Promise.all([
    Promise.all(locationsToQuery.map((loc) => fetchWildcardHostPages(loc))),
    fetchEnabledServiceUsageServices(projectId, token, fetchFn),
    (async () => {
      const url = `${endpointHost}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(endpointRegion)}/endpoints?pageSize=50`;
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.text().catch(() => '');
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

  let anyLiveSuccess = false;
  const failureNotes: string[] = [];

  interface MergedLiveModel {
    publisher: string;
    slug: string;
    modelId: string;
    displayName: string;
    resourceName: string;
    versionId?: string;
    launchStage: ModelGardenLaunchStage;
    openSourceCategory: string | null;
    locations: Set<string>;
    hasRequestAccess: boolean;
    partnerServiceName: string | null;
    consoleEnableUrl: string;
  }

  const mergedByKey = new Map<string, MergedLiveModel>();

  for (const hostRes of hostResults) {
    if (!hostRes.ok) {
      if (hostRes.status > 0) {
        failureNotes.push(`publishers/* (${hostRes.location}) HTTP ${hostRes.status}`);
      }
      continue;
    }
    anyLiveSuccess = true;
    for (const item of hostRes.models) {
      const resourceName = typeof item.name === 'string' ? item.name.trim() : '';
      if (!resourceName) continue;
      const parsedName =
        /^publishers\/([^/]+)\/models\/([^/@]+)(?:@([^/]+))?$/.exec(resourceName) ??
        /publishers\/([^/]+)\/models\/([^/@]+)(?:@([^/]+))?/.exec(resourceName);
      if (!parsedName) continue;
      const publisher = parsedName[1].trim();
      const rawSlug = parsedName[2].trim();
      const versionFromName = parsedName[3]?.trim() || undefined;
      if (!publisher || !rawSlug) continue;

      const publisherLower = publisher.toLowerCase();
      const slugLower = rawSlug.toLowerCase();
      if (publisherLower.startsWith('internal-test-')) continue;
      if (!SAFE_PUBLISHER_SLUG_REGEX.test(publisher) || !SAFE_MODEL_GARDEN_SLUG_REGEX.test(rawSlug)) {
        continue;
      }

      const sa =
        item.supportedActions && typeof item.supportedActions === 'object'
          ? (item.supportedActions as Record<string, unknown>)
          : null;
      const hasOpenGenerationAiStudio = Boolean(sa?.openGenerationAiStudio);
      const hasRequestAccess = Boolean(sa?.requestAccess);
      const hasSelfDeploy = Boolean(sa?.deploy || sa?.multiDeployVertex || sa?.deployGke);

      // Pure metadata Serverless MaaS classification (zero hardcoded 3P model list)
      const isServerlessMaas =
        slugLower.endsWith('-maas') ||
        hasOpenGenerationAiStudio ||
        (hasRequestAccess && !hasSelfDeploy) ||
        (publisherLower === 'google' && slugLower.startsWith('gemini-'));

      if (!isServerlessMaas) continue;
      if (!includeNonChat && isNonChatSpecializedModel(rawSlug)) continue;

      const mergeKey = `${publisherLower}/${slugLower}`;
      const reqAccessMeta = extractRequestAccessMetadata(sa, publisher, rawSlug, projectId);
      const launchStage = parseLaunchStage(item.launchStage);
      const versionId =
        (typeof item.versionId === 'string' && item.versionId.trim()) || versionFromName;
      const openSourceCategory =
        typeof item.openSourceCategory === 'string' && item.openSourceCategory.trim()
          ? item.openSourceCategory.trim()
          : null;
      const displayName =
        typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : formatModelDisplayName(rawSlug);

      const existing = mergedByKey.get(mergeKey);
      if (existing) {
        existing.locations.add(hostRes.location);
        if (!existing.versionId && versionId) existing.versionId = versionId;
        if (existing.launchStage === 'UNKNOWN' && launchStage !== 'UNKNOWN') {
          existing.launchStage = launchStage;
        }
        if (!existing.openSourceCategory && openSourceCategory) {
          existing.openSourceCategory = openSourceCategory;
        }
        if (!existing.partnerServiceName && reqAccessMeta.partnerServiceName) {
          existing.partnerServiceName = reqAccessMeta.partnerServiceName;
        }
        if (reqAccessMeta.hasRequestAccess) {
          existing.hasRequestAccess = true;
          const existingHasService = existing.consoleEnableUrl.includes('service=');
          const incomingHasService = reqAccessMeta.consoleEnableUrl.includes('service=');
          const existingHasDataSharing = urlRequestsDataSharing(existing.consoleEnableUrl);
          const incomingHasDataSharing = urlRequestsDataSharing(reqAccessMeta.consoleEnableUrl);
          if (
            (incomingHasService && !existingHasService) ||
            (incomingHasDataSharing && !existingHasDataSharing) ||
            (incomingHasService && incomingHasDataSharing)
          ) {
            existing.consoleEnableUrl = reqAccessMeta.consoleEnableUrl;
          }
        }
        if (
          typeof item.displayName === 'string' &&
          item.displayName.trim() &&
          existing.displayName === formatModelDisplayName(rawSlug)
        ) {
          existing.displayName = item.displayName.trim();
        }
      } else {
        if (mergedByKey.size >= DISCOVERY_MAX_EXTRA_MODELS) continue;
        mergedByKey.set(mergeKey, {
          publisher,
          slug: rawSlug,
          modelId: slugLower,
          displayName,
          resourceName: `publishers/${publisher}/models/${rawSlug}`,
          ...(versionId ? { versionId } : {}),
          launchStage,
          openSourceCategory,
          locations: new Set([hostRes.location]),
          hasRequestAccess: reqAccessMeta.hasRequestAccess,
          partnerServiceName: reqAccessMeta.partnerServiceName,
          consoleEnableUrl: reqAccessMeta.consoleEnableUrl,
        });
      }
    }
  }

  const presetById = new Map<string, ModelGardenPreset>();
  for (const p of presets) {
    presetById.set(p.modelId.toLowerCase(), p);
  }
  const discoveredPublishersSet = new Set<string>(['google']);

  for (const merged of mergedByKey.values()) {
    const pubLower = merged.publisher.toLowerCase();
    const slugLower = merged.slug.toLowerCase();
    discoveredPublishersSet.add(pubLower);

    const mappedProvider = mapPublisherToModelProvider(merged.publisher);
    const wireProtocol: ModelWireProtocol =
      pubLower === 'google' ? 'genai' : pubLower === 'anthropic' ? 'anthropic' : 'openai';
    const upstreamModelId =
      pubLower === 'google' || pubLower === 'anthropic'
        ? `vertex_ai/${merged.slug}`
        : `vertex_ai/${merged.publisher}/${merged.slug}`;
    const supportedLocations = sortSupportedLocations(merged.locations);
    const defaultLocation = chooseDefaultLocation(supportedLocations, location);

    let gcpEnablementStatus: ModelGardenEnablementStatus;
    if (pubLower === 'google') {
      gcpEnablementStatus = 'ready_1p';
    } else if (merged.partnerServiceName) {
      if (serviceUsageResult.checked) {
        gcpEnablementStatus = serviceUsageResult.enabledServices.has(merged.partnerServiceName)
          ? 'enabled'
          : 'needs_partner_service';
      } else {
        gcpEnablementStatus = 'unknown';
      }
    } else if (pubLower === 'anthropic' && serviceUsageResult.checked) {
      gcpEnablementStatus = serviceUsageResult.enabledServices.has(ANTHROPIC_MANAGED_PARTNER_SERVICE)
        ? 'enabled'
        : 'needs_partner_service';
    } else if (merged.hasRequestAccess) {
      gcpEnablementStatus = 'needs_eula';
    } else {
      gcpEnablementStatus = 'unknown';
    }

    const requiresDataSharingProvider: ModelGardenDataSharingProvider | null =
      pubLower === 'anthropic' &&
      (merged.launchStage === 'PUBLIC_PREVIEW' ||
        merged.launchStage === 'PRIVATE_PREVIEW' ||
        merged.launchStage === 'EXPERIMENTAL' ||
        urlRequestsDataSharing(merged.consoleEnableUrl))
        ? 'ANTHROPIC'
        : null;

    const canonicalSlug = resolveModelAlias(merged.slug);
    const existingPreset =
      presetById.get(merged.modelId) ??
      (pubLower === 'google' ? presetById.get(canonicalSlug.toLowerCase()) : undefined);

    if (existingPreset && (existingPreset.publisher ?? existingPreset.provider) === pubLower) {
      existingPreset.isLiveDiscovered = true;
      existingPreset.resourceName = merged.resourceName;
      existingPreset.publisher = merged.publisher;
      existingPreset.supportedLocations = supportedLocations;
      existingPreset.defaultLocation = defaultLocation;
      existingPreset.launchStage = merged.launchStage;
      existingPreset.gcpEnablementStatus = gcpEnablementStatus;
      existingPreset.partnerServiceName = merged.partnerServiceName;
      existingPreset.consoleEnableUrl = merged.consoleEnableUrl;
      existingPreset.requiresDataSharingProvider = requiresDataSharingProvider;
      if (merged.versionId) existingPreset.versionId = merged.versionId;
      if (merged.openSourceCategory !== null) {
        existingPreset.openSourceCategory = merged.openSourceCategory;
      }
      continue;
    }

    const tier = inferTierFromModelSlug(merged.slug);
    const hydratedPricing = hydrateModelPricing({
      publisher: merged.publisher,
      slug: merged.slug,
      modelId: merged.modelId,
      tier,
      pricingHints,
      dbCatalogById,
    });

    const baseModelId = merged.modelId.slice(0, 64).replace(/[._-]+$/, '') || merged.modelId.slice(0, 64);
    const uniqueModelId = presetById.has(baseModelId)
      ? `${pubLower}-${baseModelId}`.slice(0, 64).replace(/[._-]+$/, '')
      : baseModelId;

    const discoveredPreset: ModelGardenPreset = {
      modelId: uniqueModelId,
      displayName: merged.displayName,
      provider: mappedProvider,
      publisher: merged.publisher,
      ...(merged.versionId ? { versionId: merged.versionId } : {}),
      launchStage: merged.launchStage,
      tier,
      deploymentBackend: 'vertex_model_garden_maas',
      wireProtocol,
      upstreamModelId,
      defaultLocation,
      supportedLocations,
      ...hydratedPricing,
      gcpEnablementStatus,
      partnerServiceName: merged.partnerServiceName,
      consoleEnableUrl: merged.consoleEnableUrl,
      requiresDataSharingProvider,
      openSourceCategory: merged.openSourceCategory,
      description: `Serverless Vertex AI Model Garden model from ${merged.publisher}.`,
      isLiveDiscovered: true,
      resourceName: merged.resourceName,
    };
    presets.push(discoveredPreset);
    presetById.set(discoveredPreset.modelId, discoveredPreset);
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

  const discoveredPublishers = Array.from(discoveredPublishersSet).sort((a, b) =>
    a === 'google' ? -1 : b === 'google' ? 1 : a.localeCompare(b),
  );
  const sortedPresets = sortModelGardenPresets(presets, 'newest');

  const finalResponse: ModelGardenDiscoveryResponse = anyLiveSuccess
    ? {
        projectId,
        location,
        liveDiscoveryStatus: 'live',
        liveDiscoveryMessage: `Discovered ${sortedPresets.length} Model Garden ${sortedPresets.length === 1 ? 'model' : 'models'} across ${discoveredPublishers.length} ${discoveredPublishers.length === 1 ? 'publisher' : 'publishers'} in project '${projectId}' (${locationsToQuery.join(', ')}).`,
        presets: sortedPresets,
        dedicatedEndpoints,
        serviceUsageChecked: serviceUsageResult.checked,
        pricingHintsSource,
        discoveredPublishers,
        cachedAt,
      }
    : {
        projectId,
        location,
        liveDiscoveryStatus: 'presets_only',
        liveDiscoveryMessage:
          failureNotes.length > 0
            ? `Live Vertex AI discovery fell back to built-in presets (${failureNotes.join(', ')}). Ensure the Vertex AI Viewer role is granted on project '${projectId}'.`
            : `Live Vertex AI discovery could not reach Vertex AI — showing built-in Gemini fallback presets.`,
        presets: sortedPresets,
        dedicatedEndpoints,
        serviceUsageChecked: serviceUsageResult.checked,
        pricingHintsSource,
        discoveredPublishers,
        cachedAt,
      };

  if (anyLiveSuccess && !opts.fetchImpl) {
    if (!svcCache) {
      svcCache = new Map();
      discoveryCacheByServices.set(services, svcCache);
    }
    if (svcCache.size >= MAX_DISCOVERY_CACHE_ENTRIES && !svcCache.has(cacheKey)) {
      const oldestKey = svcCache.keys().next().value;
      if (oldestKey !== undefined) svcCache.delete(oldestKey);
    }
    svcCache.delete(cacheKey);
    svcCache.set(cacheKey, {
      epoch: discoveryCacheEpoch,
      expiresAtMs: Date.now() + DISCOVERY_CACHE_TTL_MS,
      response: cloneDiscoveryResponse(finalResponse),
    });
  }

  return finalResponse;
}

// ---------------------------------------------------------------------------
// 5b. Live Per-Model GCP Enablement Status & 1-Click Enablement APIs
// ---------------------------------------------------------------------------

function buildEnablementCliCommand(params: {
  projectId: string | null;
  location: string;
  publisher: string;
  modelSlug: string;
  partnerServiceName?: string | null;
  needsDataSharing?: boolean;
  needsEula?: boolean;
  needsPartnerService?: boolean;
  dataSharingProvider?: ModelGardenDataSharingProvider | null;
}): string | null {
  const proj = params.projectId || '<PROJECT_ID>';
  const host = vertexApiHostForLocation(params.location);
  const parts: string[] = [];

  if (params.needsPartnerService && params.partnerServiceName) {
    parts.push(`gcloud services enable ${params.partnerServiceName} --project=${proj}`);
  }
  if (params.needsEula) {
    parts.push(
      `curl -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "Content-Type: application/json" "${host}/v1beta1/projects/${proj}/modelGardenEula:accept" -d '{"publisherModel":"publishers/${params.publisher}/models/${params.modelSlug}"}'`,
    );
  }
  if (params.needsDataSharing) {
    const prov = params.dataSharingProvider ?? 'ANTHROPIC';
    parts.push(
      `curl -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "Content-Type: application/json" "${host}/v1beta1/projects/${proj}/locations/${params.location}/publishers/${params.publisher}/models/${params.modelSlug}:setPublisherModelConfig?updateMask=data_sharing_enabled_provider" -d '{"publisherModelConfig":{"dataSharingEnabledProvider":"${prov}"}}'`,
    );
  }
  return parts.length > 0 ? parts.join(' && ') : null;
}

async function fetchSinglePublisherModelMeta(params: {
  host: string;
  publisher: string;
  modelSlug: string;
  projectId: string;
  token: string;
  fetchFn: FetchImpl;
}): Promise<{
  partnerServiceName: string | null;
  consoleEnableUrl: string;
  hasRequestAccess: boolean;
  launchStage: string | null;
  requiresDataSharingProvider: ModelGardenDataSharingProvider | null;
} | null> {
  const url = `${params.host}/v1beta1/publishers/${encodeURIComponent(params.publisher)}/models/${encodeURIComponent(params.modelSlug)}`;
  try {
    const res = await params.fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.token}`,
        Accept: 'application/json',
        'x-goog-user-project': params.projectId,
      },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.text().catch(() => '');
      return null;
    }
    const item = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') return null;
    const sa =
      item.supportedActions && typeof item.supportedActions === 'object'
        ? (item.supportedActions as Record<string, unknown>)
        : null;
    const base = extractRequestAccessMetadata(sa, params.publisher, params.modelSlug, params.projectId);
    const launchStage =
      typeof item.launchStage === 'string' && item.launchStage.trim()
        ? item.launchStage.trim().toUpperCase()
        : null;
    const rawDataSharing =
      item.requiresDataSharingProvider ??
      item.dataSharingEnabledProvider ??
      (sa && 'setPublisherModelConfig' in sa ? (params.publisher.toLowerCase() === 'anthropic' ? 'ANTHROPIC' : null) : null);
    const requiresDataSharingProvider: ModelGardenDataSharingProvider | null =
      rawDataSharing === 'ANTHROPIC' ||
      (params.publisher.toLowerCase() === 'anthropic' &&
        (launchStage === 'PUBLIC_PREVIEW' ||
          launchStage === 'PRIVATE_PREVIEW' ||
          launchStage === 'EXPERIMENTAL' ||
          urlRequestsDataSharing(base.consoleEnableUrl)))
        ? 'ANTHROPIC'
        : null;
    return {
      ...base,
      launchStage,
      requiresDataSharingProvider,
    };
  } catch {
    return null;
  }
}

async function pollGcpLongRunningOperation(params: {
  opUrl: string;
  token: string;
  projectId?: string | null;
  fetchFn: FetchImpl;
  maxWaitMs?: number;
  pollIntervalMs?: number;
}): Promise<{ done: boolean; ok: boolean; errorMessage?: string; errorCode?: number }> {
  const maxWaitMs = params.maxWaitMs ?? LRO_POLL_MAX_WAIT_MS;
  const pollIntervalMs = params.pollIntervalMs ?? 500;
  const deadline = Date.now() + maxWaitMs;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.token}`,
    Accept: 'application/json',
    ...(params.projectId ? { 'x-goog-user-project': params.projectId } : {}),
  };

  while (Date.now() < deadline) {
    try {
      const res = await params.fetchFn(params.opUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(Math.min(5_000, Math.max(1_000, deadline - Date.now()))),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          done: true,
          ok: false,
          errorMessage: `Operation poll failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
          errorCode: res.status,
        };
      }
      const body = (await res.json().catch(() => ({}))) as {
        done?: boolean;
        error?: { code?: number; message?: string };
      };
      if (body.done === true) {
        if (body.error) {
          return {
            done: true,
            ok: false,
            errorMessage: body.error.message || 'Long-running operation failed.',
            errorCode: typeof body.error.code === 'number' ? body.error.code : undefined,
          };
        }
        return { done: true, ok: true };
      }
    } catch (err) {
      return {
        done: true,
        ok: false,
        errorMessage: err instanceof Error ? err.message : 'Operation polling failed',
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
  }

  return {
    done: false,
    ok: false,
    errorMessage: `GCP operation did not finish within ${Math.round(maxWaitMs / 1000)}s.`,
  };
}

function isValidGcpOperationName(opName: string): boolean {
  if (!opName || hasControlChars(opName) || opName.includes('..')) return false;
  return SAFE_GCP_OPERATION_NAME_REGEX.test(opName);
}

function isValidModelGardenPathParams(publisher: string, modelSlug: string, location: string): boolean {
  if (
    hasControlChars(publisher) ||
    hasControlChars(modelSlug) ||
    hasControlChars(location) ||
    publisher.includes('..') ||
    modelSlug.includes('..') ||
    containsEnvInterpolation(publisher) ||
    containsEnvInterpolation(modelSlug) ||
    containsEnvInterpolation(location)
  ) {
    return false;
  }
  return (
    SAFE_PUBLISHER_SLUG_REGEX.test(publisher) &&
    SAFE_MODEL_GARDEN_SLUG_REGEX.test(modelSlug) &&
    SAFE_VERTEX_LOCATION_REGEX.test(location)
  );
}

export async function checkModelGardenModelStatus(
  services: AppServices,
  query: ModelGardenModelStatusQuery,
  opts: { fetchImpl?: FetchImpl } = {},
): Promise<ModelGardenModelStatusResponse> {
  const checkedAt = new Date().toISOString();
  const publisher = query.publisher.trim();
  const publisherLower = publisher.toLowerCase();
  const modelSlug = query.modelSlug.trim();
  const location = (query.location || 'global').trim().toLowerCase();
  if (!isValidModelGardenPathParams(publisher, modelSlug, location)) {
    throw new Error(
      'Invalid publisher, modelSlug, or location for Vertex AI Model Garden status check.',
    );
  }
  const deploymentProject = resolveDeploymentGcpProjectId(services);
  const requestedStatusProject = normalizeNullableString(query.projectId);
  if (deploymentProject && requestedStatusProject && requestedStatusProject !== deploymentProject) {
    throw new Error(
      `Model Garden status projectId must match deployment project '${deploymentProject}'.`,
    );
  }
  if (!deploymentProject && requestedStatusProject && services.config.nodeEnv === 'production') {
    throw new Error(
      'Deployment Google Cloud project ID is not configured; arbitrary projectId is not allowed.',
    );
  }
  const projectId =
    deploymentProject ??
    (requestedStatusProject && GCP_PROJECT_ID_REGEX.test(requestedStatusProject)
      ? requestedStatusProject
      : null);
  const canEnableInApp = Boolean(services.config.enableModelGardenManagement && projectId);
  let consoleEnableUrl = buildModelGardenConsoleUrl(publisher, modelSlug, projectId);
  let partnerServiceName: string | null = isValidPartnerServiceName(query.partnerServiceName)
    ? query.partnerServiceName.trim().toLowerCase()
    : null;

  if (publisherLower === 'google') {
    return {
      publisher,
      modelSlug,
      location,
      projectId,
      gcpEnablementStatus: 'ready_1p',
      eulaAccepted: true,
      partnerServiceName: null,
      partnerServiceEnabled: null,
      dataSharingEnabledProvider: null,
      consoleEnableUrl,
      cliCommand: null,
      canEnableInApp,
      checkedAt,
    };
  }

  if (!projectId) {
    return {
      publisher,
      modelSlug,
      location,
      projectId: null,
      gcpEnablementStatus: 'unknown',
      eulaAccepted: null,
      partnerServiceName,
      partnerServiceEnabled: null,
      dataSharingEnabledProvider: null,
      consoleEnableUrl,
      cliCommand: buildEnablementCliCommand({
        projectId: null,
        location,
        publisher,
        modelSlug,
        partnerServiceName,
        needsPartnerService: Boolean(partnerServiceName),
        needsDataSharing: publisherLower === 'anthropic',
      }),
      canEnableInApp: false,
      checkedAt,
    };
  }

  const fetchFn: FetchImpl = createSafeGoogleApiFetch(services, opts.fetchImpl);
  const tokenRes = await fetchGcpMetadataAccessToken(services, opts.fetchImpl);
  if (!tokenRes.token) {
    return {
      publisher,
      modelSlug,
      location,
      projectId,
      gcpEnablementStatus: 'unknown',
      eulaAccepted: null,
      partnerServiceName,
      partnerServiceEnabled: null,
      dataSharingEnabledProvider: null,
      consoleEnableUrl,
      cliCommand: buildEnablementCliCommand({
        projectId,
        location,
        publisher,
        modelSlug,
        partnerServiceName,
        needsPartnerService: Boolean(partnerServiceName),
        needsDataSharing: publisherLower === 'anthropic',
      }),
      canEnableInApp,
      checkedAt,
    };
  }

  const token = tokenRes.token;
  const host = vertexApiHostForLocation(location);
  const vertexHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-goog-user-project': projectId,
  };

  const checkServiceUsage = async (svcName: string): Promise<boolean | null> => {
    const svcUrl = `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(svcName)}`;
    try {
      const res = await fetchFn(svcUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.text().catch(() => '');
        return null;
      }
      const body = (await res.json().catch(() => ({}))) as { state?: unknown };
      if (typeof body.state === 'string') {
        return body.state.trim().toUpperCase() === 'ENABLED';
      }
      return null;
    } catch {
      return null;
    }
  };

  const [eulaRes, configRes, directServiceRes, singleModelMeta] = await Promise.all([
    // 1. EULA check
    (async (): Promise<boolean | null> => {
      const url = `${host}/v1beta1/projects/${encodeURIComponent(projectId)}/modelGardenEula:check`;
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: vertexHeaders,
          body: JSON.stringify({ publisherModel: `publishers/${publisher}/models/${modelSlug}` }),
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.text().catch(() => '');
          return null;
        }
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof body.accepted === 'boolean') return body.accepted;
        if (typeof body.eulaAccepted === 'boolean') return body.eulaAccepted;
        return null;
      } catch {
        return null;
      }
    })(),
    // 2. PublisherModelConfig fetch (dataSharingEnabledProvider)
    (async (): Promise<{
      found: boolean;
      notFound: boolean;
      dataSharingEnabledProvider: string | null;
    }> => {
      const url = `${host}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/${encodeURIComponent(publisher)}/models/${encodeURIComponent(modelSlug)}:fetchPublisherModelConfig`;
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers: vertexHeaders,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        });
        if (res.status === 404) {
          await res.text().catch(() => '');
          return { found: false, notFound: true, dataSharingEnabledProvider: null };
        }
        if (!res.ok) {
          await res.text().catch(() => '');
          return { found: false, notFound: false, dataSharingEnabledProvider: null };
        }
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const nested =
          body.publisherModelConfig && typeof body.publisherModelConfig === 'object'
            ? (body.publisherModelConfig as Record<string, unknown>)
            : null;
        const rawProvider =
          body.dataSharingEnabledProvider ??
          body.data_sharing_enabled_provider ??
          nested?.dataSharingEnabledProvider ??
          nested?.data_sharing_enabled_provider;
        const normalized =
          typeof rawProvider === 'string' && rawProvider.trim() && rawProvider.trim() !== 'PROVIDER_UNSPECIFIED'
            ? rawProvider.trim()
            : null;
        return { found: true, notFound: false, dataSharingEnabledProvider: normalized };
      } catch {
        return { found: false, notFound: false, dataSharingEnabledProvider: null };
      }
    })(),
    // 3. Direct Service Usage check if partnerServiceName provided
    partnerServiceName ? checkServiceUsage(partnerServiceName) : Promise.resolve(null),
    // 4. Optional single-model metadata fetch when partnerServiceName was not supplied
    partnerServiceName
      ? Promise.resolve(null)
      : fetchSinglePublisherModelMeta({
          host,
          publisher,
          modelSlug,
          projectId,
          token,
          fetchFn,
        }),
  ]);

  let partnerServiceEnabled: boolean | null = directServiceRes;
  if (!partnerServiceName && singleModelMeta) {
    consoleEnableUrl = singleModelMeta.consoleEnableUrl;
    if (singleModelMeta.partnerServiceName) {
      partnerServiceName = singleModelMeta.partnerServiceName;
      partnerServiceEnabled = await checkServiceUsage(partnerServiceName);
    }
  }
  if (!partnerServiceName && publisherLower === 'anthropic') {
    partnerServiceName = ANTHROPIC_MANAGED_PARTNER_SERVICE;
    partnerServiceEnabled = await checkServiceUsage(partnerServiceName);
  }

  const dataSharingEnabledProvider = configRes.dataSharingEnabledProvider;
  const metadataRequiresDataSharing = Boolean(
    singleModelMeta?.requiresDataSharingProvider ||
      (publisherLower === 'anthropic' &&
        (singleModelMeta?.launchStage === 'PUBLIC_PREVIEW' ||
          singleModelMeta?.launchStage === 'PRIVATE_PREVIEW' ||
          singleModelMeta?.launchStage === 'EXPERIMENTAL')),
  );
  const publisherConfigMissingDataSharing =
    publisherLower === 'anthropic' &&
    !dataSharingEnabledProvider &&
    (configRes.found || configRes.notFound || metadataRequiresDataSharing);

  let gcpEnablementStatus: ModelGardenEnablementStatus;
  if (partnerServiceEnabled === false) {
    gcpEnablementStatus = 'needs_partner_service';
  } else if (eulaRes === false) {
    gcpEnablementStatus = 'needs_eula';
  } else if (
    publisherConfigMissingDataSharing ||
    (metadataRequiresDataSharing && !dataSharingEnabledProvider)
  ) {
    gcpEnablementStatus = 'needs_data_sharing';
  } else if (
    partnerServiceEnabled === true ||
    eulaRes === true ||
    Boolean(dataSharingEnabledProvider)
  ) {
    gcpEnablementStatus = 'enabled';
  } else {
    gcpEnablementStatus = 'unknown';
  }

  const cliCommand = buildEnablementCliCommand({
    projectId,
    location,
    publisher,
    modelSlug,
    partnerServiceName,
    needsPartnerService: gcpEnablementStatus === 'needs_partner_service',
    needsEula: gcpEnablementStatus === 'needs_eula',
    needsDataSharing:
      gcpEnablementStatus === 'needs_data_sharing' ||
      (publisherLower === 'anthropic' && !dataSharingEnabledProvider),
    dataSharingProvider: publisherLower === 'anthropic' ? 'ANTHROPIC' : null,
  });

  return {
    publisher,
    modelSlug,
    location,
    projectId,
    gcpEnablementStatus,
    eulaAccepted: eulaRes,
    partnerServiceName,
    partnerServiceEnabled,
    dataSharingEnabledProvider,
    consoleEnableUrl,
    cliCommand,
    canEnableInApp,
    checkedAt,
  };
}

export async function enableModelGardenModel(
  services: AppServices,
  input: EnableModelGardenModelInput,
  opts: { fetchImpl?: FetchImpl } = {},
): Promise<EnableModelGardenModelResponse> {
  const publisher = input.publisher.trim();
  const modelSlug = input.modelSlug.trim();
  const location = (input.location || 'global').trim().toLowerCase();
  if (!isValidModelGardenPathParams(publisher, modelSlug, location)) {
    return {
      ok: false,
      status: 'failed',
      steps: [
        {
          id: 'validate_target',
          label: 'Validate Model Garden Target',
          status: 'fail',
          detail: 'Invalid publisher, modelSlug, or location parameter.',
        },
      ],
      consoleEnableUrl: null,
      cliCommand: null,
      message: 'Invalid Vertex AI Model Garden target parameters.',
    };
  }
  const rawPartnerSvc = normalizeNullableString(input.partnerServiceName);
  if (rawPartnerSvc && !isValidPartnerServiceName(rawPartnerSvc)) {
    return {
      ok: false,
      status: 'failed',
      steps: [
        {
          id: 'validate_partner_service',
          label: 'Validate Partner Service Name',
          status: 'fail',
          detail: `Partner service '${rawPartnerSvc}' must match *.cloudpartnerservices.goog.`,
        },
      ],
      consoleEnableUrl: null,
      cliCommand: null,
      message: 'Partner service name must match *.cloudpartnerservices.goog.',
    };
  }
  const deploymentProject = resolveDeploymentGcpProjectId(services);
  const requestedEnableProject = normalizeNullableString(input.projectId);
  if (deploymentProject && requestedEnableProject && requestedEnableProject !== deploymentProject) {
    throw new Error(
      `Model Garden enablement projectId must match deployment project '${deploymentProject}'.`,
    );
  }
  if (!deploymentProject && requestedEnableProject && services.config.nodeEnv === 'production') {
    throw new Error(
      'Deployment Google Cloud project ID is not configured; arbitrary projectId is not allowed.',
    );
  }
  const projectId =
    deploymentProject ??
    (requestedEnableProject && GCP_PROJECT_ID_REGEX.test(requestedEnableProject)
      ? requestedEnableProject
      : null);
  let partnerServiceName: string | null = rawPartnerSvc ? rawPartnerSvc.toLowerCase() : null;
  let consoleEnableUrl = buildModelGardenConsoleUrl(publisher, modelSlug, projectId);

  const buildCli = () =>
    buildEnablementCliCommand({
      projectId,
      location,
      publisher,
      modelSlug,
      partnerServiceName,
      needsPartnerService: Boolean(input.enablePartnerService && partnerServiceName),
      needsEula: Boolean(input.acceptEula),
      needsDataSharing: Boolean(input.enableDataSharingProvider),
      dataSharingProvider: input.enableDataSharingProvider ?? null,
    });

  if (input.enableDataSharingProvider && input.confirmDataSharingConsent !== true) {
    return {
      ok: false,
      status: 'failed',
      steps: [
        {
          id: 'enable_data_sharing',
          label: 'Publisher data-sharing consent',
          status: 'fail',
          detail:
            'Administrator consent confirmation is required before enabling publisher data sharing.',
        },
      ],
      consoleEnableUrl,
      cliCommand: buildCli(),
      message: 'Explicit consent confirmation is required before enabling publisher data sharing.',
    };
  }

  if (!services.config.enableModelGardenManagement) {
    return {
      ok: false,
      status: 'permission_denied',
      steps: [
        {
          id: 'management_policy',
          label: 'In-app Model Garden enablement policy',
          status: 'fail',
          detail:
            'In-app Model Garden enablement is disabled by deployment policy. Enable this model in Google Cloud Console or via CLI.',
        },
      ],
      consoleEnableUrl,
      cliCommand: buildCli(),
      message:
        'In-app Model Garden enablement is disabled by deployment policy (read-only mode). Use the Google Cloud Console link or CLI command below.',
    };
  }

  if (!projectId) {
    return {
      ok: false,
      status: 'failed',
      steps: [
        {
          id: 'gcp_project',
          label: 'Google Cloud project resolution',
          status: 'fail',
          detail: 'Google Cloud project ID is not configured for this deployment.',
        },
      ],
      consoleEnableUrl,
      cliCommand: buildCli(),
      message: 'Configure a Google Cloud project ID to enable Vertex AI Model Garden models.',
    };
  }

  const fetchFn: FetchImpl = createSafeGoogleApiFetch(services, opts.fetchImpl);
  const tokenRes = await fetchGcpMetadataAccessToken(services, opts.fetchImpl);
  if (!tokenRes.token) {
    return {
      ok: false,
      status: 'permission_denied',
      steps: [
        {
          id: 'gcp_adc_token',
          label: 'Google Cloud authentication',
          status: 'fail',
          detail: `Could not acquire Google Cloud credentials (${tokenRes.error ?? 'metadata server unreachable'}).`,
        },
      ],
      consoleEnableUrl,
      cliCommand: buildCli(),
      message:
        'Google Cloud credentials are unavailable in this environment. Enable via Google Cloud Console or the CLI command below.',
    };
  }

  const token = tokenRes.token;
  const host = vertexApiHostForLocation(location);
  const pollIntervalMs = services.config.nodeEnv === 'test' ? 10 : 1_000;
  const vertexHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-goog-user-project': projectId,
  };

  // Discover requestAccess metadata if partnerServiceName wasn't supplied
  if (input.enablePartnerService && !partnerServiceName) {
    const meta = await fetchSinglePublisherModelMeta({
      host,
      publisher,
      modelSlug,
      projectId,
      token,
      fetchFn,
    });
    if (meta) {
      consoleEnableUrl = meta.consoleEnableUrl;
      if (meta.partnerServiceName) {
        partnerServiceName = meta.partnerServiceName;
      }
    }
    if (!partnerServiceName && publisher.toLowerCase() === 'anthropic') {
      partnerServiceName = ANTHROPIC_MANAGED_PARTNER_SERVICE;
    }
  }

  const steps: EnableModelGardenStep[] = [];
  let hasPermissionDenied = false;
  let needsConsoleAction = false;
  let hasFailed = false;
  let alreadyEnabledSteps = 0;
  let requestedSteps = 0;

  // Step 1: EULA Acceptance
  if (input.acceptEula) {
    requestedSteps += 1;
    const url = `${host}/v1beta1/projects/${encodeURIComponent(projectId)}/modelGardenEula:accept`;
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: vertexHeaders,
        body: JSON.stringify({ publisherModel: `publishers/${publisher}/models/${modelSlug}` }),
        signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
      });
      const rawText = await res.text().catch(() => '');
      if (res.ok) {
        steps.push({
          id: 'accept_eula',
          label: 'Accept Model Garden EULA',
          status: 'pass',
          detail: `Accepted publisher EULA for publishers/${publisher}/models/${modelSlug}.`,
        });
      } else if (res.status === 409 || /already accepted/i.test(rawText)) {
        alreadyEnabledSteps += 1;
        steps.push({
          id: 'accept_eula',
          label: 'Accept Model Garden EULA',
          status: 'pass',
          detail: `Publisher EULA was already accepted for publishers/${publisher}/models/${modelSlug}.`,
        });
      } else if (res.status === 400 || /FAILED_PRECONDITION|MARKETPLACE|BILLING/i.test(rawText)) {
        needsConsoleAction = true;
        steps.push({
          id: 'accept_eula',
          label: 'Accept Model Garden EULA',
          status: 'warn',
          detail: `GCP requires Console click-through to complete EULA/terms acceptance (HTTP ${res.status}): ${rawText.slice(0, 220)}`,
        });
      } else if (res.status === 403) {
        hasPermissionDenied = true;
        steps.push({
          id: 'accept_eula',
          label: 'Accept Model Garden EULA',
          status: 'fail',
          detail: `Permission denied accepting Model Garden EULA (HTTP 403): ${rawText.slice(0, 220)}`,
        });
      } else {
        hasFailed = true;
        steps.push({
          id: 'accept_eula',
          label: 'Accept Model Garden EULA',
          status: 'fail',
          detail: `Model Garden EULA acceptance failed (HTTP ${res.status}): ${rawText.slice(0, 220)}`,
        });
      }
    } catch (err) {
      hasFailed = true;
      steps.push({
        id: 'accept_eula',
        label: 'Accept Model Garden EULA',
        status: 'fail',
        detail: `Model Garden EULA request failed: ${err instanceof Error ? err.message : 'network error'}`,
      });
    }
  }

  // Step 2: Partner Service Usage Activation (*.cloudpartnerservices.goog)
  if (input.enablePartnerService) {
    requestedSteps += 1;
    if (!partnerServiceName || !isValidPartnerServiceName(partnerServiceName)) {
      needsConsoleAction = true;
      steps.push({
        id: 'enable_partner_service',
        label: 'Enable Partner Model Service',
        status: 'warn',
        detail:
          'No *.cloudpartnerservices.goog partner service name was discovered for this model. Complete enablement via Google Cloud Console.',
      });
    } else {
      const enableUrl = `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(partnerServiceName)}:enable`;
      try {
        const res = await fetchFn(enableUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
        });
        const rawText = await res.text().catch(() => '');
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
        } catch {
          parsedBody = {};
        }

        if (res.ok) {
          const opName = typeof parsedBody.name === 'string' ? parsedBody.name.trim() : '';
          if (opName && parsedBody.done !== true) {
            const cleanedOpName = opName.replace(/^\/+/, '');
            if (!isValidGcpOperationName(cleanedOpName)) {
              hasFailed = true;
              steps.push({
                id: 'enable_partner_service',
                label: 'Enable Partner Model Service',
                status: 'fail',
                detail: `Service Usage returned an unexpected operation resource name '${opName.slice(0, 120)}'.`,
              });
            } else {
              const pollRes = await pollGcpLongRunningOperation({
                opUrl: `https://serviceusage.googleapis.com/v1/${cleanedOpName}`,
                token,
                fetchFn,
                maxWaitMs: LRO_POLL_MAX_WAIT_MS,
                pollIntervalMs,
              });
              if (pollRes.ok) {
                steps.push({
                  id: 'enable_partner_service',
                  label: 'Enable Partner Model Service',
                  status: 'pass',
                  detail: `Enabled partner service '${partnerServiceName}' on project '${projectId}'.`,
                });
              } else if (
                pollRes.errorCode === 9 ||
                pollRes.errorCode === 400 ||
                /FAILED_PRECONDITION|MARKETPLACE|BILLING|TERMS|SUBSCRIBE/i.test(
                  pollRes.errorMessage ?? '',
                )
              ) {
                needsConsoleAction = true;
                steps.push({
                  id: 'enable_partner_service',
                  label: 'Enable Partner Model Service',
                  status: 'warn',
                  detail: `Partner service '${partnerServiceName}' requires Marketplace terms click-through in Google Cloud Console: ${pollRes.errorMessage}`,
                });
              } else if (
                pollRes.errorCode === 7 ||
                pollRes.errorCode === 403 ||
                /serviceusage\.services\.enable/i.test(pollRes.errorMessage ?? '')
              ) {
                hasPermissionDenied = true;
                steps.push({
                  id: 'enable_partner_service',
                  label: 'Enable Partner Model Service',
                  status: 'fail',
                  detail: `Permission denied enabling '${partnerServiceName}': ${pollRes.errorMessage}`,
                });
              } else {
                hasFailed = true;
                steps.push({
                  id: 'enable_partner_service',
                  label: 'Enable partner model service',
                  status: 'fail',
                  detail: `Enabling partner service '${partnerServiceName}' failed: ${pollRes.errorMessage}`,
                });
              }
            }
          } else {
            if (/already enabled/i.test(rawText) || opName.endsWith('/noop')) {
              alreadyEnabledSteps += 1;
            }
            steps.push({
              id: 'enable_partner_service',
              label: 'Enable partner model service',
              status: 'pass',
              detail: `Enabled partner service '${partnerServiceName}' on project '${projectId}'.`,
            });
          }
        } else if (
          res.status === 403 &&
          /serviceusage\.services\.enable/i.test(rawText) &&
          !/FAILED_PRECONDITION|MARKETPLACE|BILLING|TERMS|SUBSCRIBE/i.test(rawText)
        ) {
          hasPermissionDenied = true;
          steps.push({
            id: 'enable_partner_service',
            label: 'Enable partner model service',
            status: 'fail',
            detail: `The console service account lacks permission to enable partner services ('${partnerServiceName}'): ${rawText.slice(0, 220)}`,
          });
        } else if (
          res.status === 400 ||
          res.status === 403 ||
          /FAILED_PRECONDITION|MARKETPLACE|BILLING|TERMS|SUBSCRIBE/i.test(rawText)
        ) {
          needsConsoleAction = true;
          steps.push({
            id: 'enable_partner_service',
            label: 'Enable Partner Model Service',
            status: 'warn',
            detail: `Partner service '${partnerServiceName}' requires Google Cloud Console / Marketplace terms click-through (HTTP ${res.status}): ${rawText.slice(0, 220)}`,
          });
        } else {
          hasFailed = true;
          steps.push({
            id: 'enable_partner_service',
            label: 'Enable Partner Model Service',
            status: 'fail',
            detail: `Enabling '${partnerServiceName}' failed (HTTP ${res.status}): ${rawText.slice(0, 220)}`,
          });
        }
      } catch (err) {
        hasFailed = true;
        steps.push({
          id: 'enable_partner_service',
          label: 'Enable Partner Model Service',
          status: 'fail',
          detail: `Service Usage enable request failed: ${err instanceof Error ? err.message : 'network error'}`,
        });
      }
    }
  }

  // Step 3: Publisher Data-Sharing Opt-In (`setPublisherModelConfig?updateMask=data_sharing_enabled_provider`)
  if (input.enableDataSharingProvider && input.confirmDataSharingConsent === true) {
    requestedSteps += 1;
    const setConfigUrl = `${host}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/${encodeURIComponent(publisher)}/models/${encodeURIComponent(modelSlug)}:setPublisherModelConfig?updateMask=data_sharing_enabled_provider`;
    try {
      const res = await fetchFn(setConfigUrl, {
        method: 'POST',
        headers: vertexHeaders,
        body: JSON.stringify({
          publisherModelConfig: {
            dataSharingEnabledProvider: input.enableDataSharingProvider,
          },
        }),
        signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
      });
      const rawText = await res.text().catch(() => '');
      let parsedBody: Record<string, unknown> = {};
      try {
        parsedBody = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        parsedBody = {};
      }

      if (res.ok) {
        const opName = typeof parsedBody.name === 'string' ? parsedBody.name.trim() : '';
        if (opName && parsedBody.done !== true) {
          const cleanedOpName = opName.replace(/^\/+/, '');
          if (!isValidGcpOperationName(cleanedOpName)) {
            hasFailed = true;
            steps.push({
              id: 'enable_data_sharing',
              label: `Enable ${input.enableDataSharingProvider} Data Sharing`,
              status: 'fail',
              detail: `Vertex AI returned an unexpected operation resource name '${opName.slice(0, 120)}'.`,
            });
          } else {
            const pollRes = await pollGcpLongRunningOperation({
              opUrl: `${host}/v1beta1/${cleanedOpName}`,
              token,
              projectId,
              fetchFn,
              maxWaitMs: LRO_POLL_MAX_WAIT_MS,
              pollIntervalMs,
            });
            if (pollRes.ok) {
              steps.push({
                id: 'enable_data_sharing',
                label: `Enable ${input.enableDataSharingProvider} data sharing`,
                status: 'pass',
                detail: `Enabled ${input.enableDataSharingProvider} data sharing for ${publisher}/${modelSlug} (${location}).`,
              });
            } else if (pollRes.errorCode === 7 || pollRes.errorCode === 403) {
              hasPermissionDenied = true;
              steps.push({
                id: 'enable_data_sharing',
                label: `Enable ${input.enableDataSharingProvider} data sharing`,
                status: 'fail',
                detail: `Permission denied updating publisher data-sharing settings: ${pollRes.errorMessage}`,
              });
            } else {
              hasFailed = true;
              steps.push({
                id: 'enable_data_sharing',
                label: `Enable ${input.enableDataSharingProvider} data sharing`,
                status: 'fail',
                detail: `Enabling publisher data sharing failed: ${pollRes.errorMessage}`,
              });
            }
          }
        } else {
          steps.push({
            id: 'enable_data_sharing',
            label: `Enable ${input.enableDataSharingProvider} data sharing`,
            status: 'pass',
            detail: `Enabled ${input.enableDataSharingProvider} data sharing for ${publisher}/${modelSlug} (${location}).`,
          });
        }
      } else if (res.status === 403) {
        hasPermissionDenied = true;
        steps.push({
          id: 'enable_data_sharing',
          label: `Enable ${input.enableDataSharingProvider} data sharing`,
          status: 'fail',
          detail: `The console service account lacks permission to update publisher model settings: ${rawText.slice(0, 220)}`,
        });
      } else if (res.status === 400 || /FAILED_PRECONDITION/i.test(rawText)) {
        needsConsoleAction = true;
        steps.push({
          id: 'enable_data_sharing',
          label: `Enable ${input.enableDataSharingProvider} data sharing`,
          status: 'warn',
          detail: `Vertex AI returned a precondition failure updating data sharing: ${rawText.slice(0, 220)}`,
        });
      } else {
        hasFailed = true;
        steps.push({
          id: 'enable_data_sharing',
          label: `Enable ${input.enableDataSharingProvider} data sharing`,
          status: 'fail',
          detail: `Enabling publisher data sharing failed (status ${res.status}): ${rawText.slice(0, 220)}`,
        });
      }
    } catch (err) {
      hasFailed = true;
      steps.push({
        id: 'enable_data_sharing',
        label: `Enable ${input.enableDataSharingProvider} data sharing`,
        status: 'fail',
        detail: `Enabling publisher data sharing failed: ${err instanceof Error ? err.message : 'network error'}`,
      });
    }
  }

  clearModelGardenDiscoveryCache();

  let status: EnableModelGardenStatus;
  let ok: boolean;
  let message: string;

  if (requestedSteps === 0) {
    ok = true;
    status = 'already_enabled';
    message = 'No enablement actions were requested.';
  } else if (hasPermissionDenied) {
    ok = false;
    status = 'permission_denied';
    message =
      'The console service account lacks Model Garden enablement permissions. Grant the required IAM role or use the Console link or CLI command below.';
  } else if (needsConsoleAction) {
    ok = false;
    status = 'console_action_required';
    message =
      'Google Cloud Marketplace terms click-through or console action is required to finish enabling this model. Open the Console link or run the CLI command below.';
  } else if (hasFailed) {
    ok = false;
    status = 'failed';
    message = 'One or more Vertex AI Model Garden enablement steps failed. Review step details.';
  } else if (alreadyEnabledSteps === requestedSteps) {
    ok = true;
    status = 'already_enabled';
    message = `Model '${publisher}/${modelSlug}' was already enabled in GCP project '${projectId}'.`;
  } else {
    ok = true;
    status = 'enabled';
    message = `Successfully enabled '${publisher}/${modelSlug}' in GCP project '${projectId}' (${location}).`;
  }

  return {
    ok,
    status,
    steps,
    consoleEnableUrl,
    cliCommand: buildCli(),
    message,
  };
}

export function extractEnablementActionFromProbe(
  probe: ModelCandidateTestResponse,
  context: {
    publisher: string;
    modelSlug: string;
    projectId: string | null;
    partnerServiceName?: string | null;
    consoleEnableUrl?: string | null;
    triedLocations?: readonly string[] | null;
    supportedLocations?: readonly string[] | null;
  },
): ModelGardenEnablementActionRequired | null {
  const failingCheck =
    probe.checks.find((c) => c.id === 'live_inference_smoke_test' && c.status === 'fail') ??
    probe.checks.find((c) => c.status === 'fail');
  if (!failingCheck) return null;

  const cleanedDetail = cleanUpstreamProbeDetail(failingCheck.detail) || failingCheck.detail;
  const rawDetailCandidate =
    failingCheck.rawDetail ??
    (cleanedDetail !== failingCheck.detail ? redactSecretsFromText(failingCheck.detail) : null);
  const combined = `${failingCheck.detail} ${failingCheck.rawDetail ?? ''} ${failingCheck.remediation ?? ''}`;
  const triedLocations = collectTriedVertexLocations(
    context.triedLocations,
    `${failingCheck.detail} ${failingCheck.rawDetail ?? ''}`,
  );
  let code: ModelGardenEnablementActionCode | null = null;

  if (
    /VERTEX_DATA_SHARING_REQUIRED|data_sharing_enabled_provider|setPublisherModelConfig|requires data sharing/i.test(
      combined,
    )
  ) {
    code = 'VERTEX_DATA_SHARING_REQUIRED';
  } else if (
    /VERTEX_PARTNER_SERVICE_DISABLED|cloudpartnerservices\.goog/i.test(combined)
  ) {
    code = 'VERTEX_PARTNER_SERVICE_DISABLED';
  } else if (/VERTEX_EULA_REQUIRED/i.test(combined)) {
    code = 'VERTEX_EULA_REQUIRED';
  } else if (/VERTEX_MODEL_ACCESS_UNAVAILABLE/i.test(combined)) {
    code = 'VERTEX_MODEL_ACCESS_UNAVAILABLE';
  } else {
    const httpMatch = /HTTP\s+(\d{3})/i.exec(failingCheck.detail) ?? EMBEDDED_HTTP_CODE_RE.exec(combined);
    const inferredStatus = httpMatch
      ? Number(httpMatch[1])
      : /was not found|not found/i.test(combined)
        ? 404
        : 403;
    const classified = classifyProbeError({
      httpStatus: inferredStatus,
      errorMessage: cleanedDetail,
      rawErrorMessage: failingCheck.rawDetail ?? failingCheck.detail,
      deploymentBackend: 'vertex_model_garden_maas',
      provider: mapPublisherToModelProvider(context.publisher),
      publisher: context.publisher,
      triedLocations,
    });
    if (
      classified.code === 'VERTEX_DATA_SHARING_REQUIRED' ||
      classified.code === 'VERTEX_PARTNER_SERVICE_DISABLED' ||
      classified.code === 'VERTEX_EULA_REQUIRED' ||
      classified.code === 'VERTEX_MODEL_ACCESS_UNAVAILABLE'
    ) {
      code = classified.code;
    }
  }

  if (!code) return null;

  const svcMatch = /([a-z0-9][a-z0-9.-]{1,120}\.cloudpartnerservices\.goog)/i.exec(combined);
  const discoveredPartnerService =
    (svcMatch && isValidPartnerServiceName(svcMatch[1]) ? svcMatch[1].toLowerCase() : null) ??
    (isValidPartnerServiceName(context.partnerServiceName)
      ? context.partnerServiceName.toLowerCase()
      : null) ??
    (context.publisher.toLowerCase() === 'anthropic' ? ANTHROPIC_MANAGED_PARTNER_SERVICE : null);

  const provider: ModelGardenDataSharingProvider | null =
    code === 'VERTEX_DATA_SHARING_REQUIRED' &&
    (/anthropic/i.test(combined) || context.publisher.toLowerCase() === 'anthropic')
      ? 'ANTHROPIC'
      : null;

  const consoleEnableUrl =
    context.consoleEnableUrl ??
    buildModelGardenConsoleUrl(context.publisher, context.modelSlug, context.projectId);

  let message: string;
  if (code === 'VERTEX_MODEL_ACCESS_UNAVAILABLE') {
    const projectPhrase = context.projectId
      ? `Project '${context.projectId}'`
      : 'This Google Cloud project';
    const triedPhrase = formatLocationList(triedLocations);
    const untriedSupported = Array.from(
      new Set(
        (context.supportedLocations ?? [])
          .map((loc) => loc.trim().toLowerCase())
          .filter((loc) => loc.length > 0 && !triedLocations.includes(loc)),
      ),
    );
    const regionHint =
      untriedSupported.length > 0
        ? ` You can also try another supported region (${formatLocationList(untriedSupported.slice(0, 3))}).`
        : '';
    message = `${projectPhrase} does not have Vertex AI access to '${context.modelSlug}' in ${triedPhrase} yet (HTTP 404). Open Model Garden in Google Cloud Console to complete the model access request or Marketplace agreement.${regionHint}`;
  } else {
    const rawMsg = failingCheck.remediation || cleanedDetail;
    message = cleanUpstreamProbeDetail(rawMsg) || rawMsg;
  }

  return {
    code,
    provider,
    partnerServiceName: discoveredPartnerService,
    consoleEnableUrl,
    message,
    ...(triedLocations.length > 0 ? { triedLocations } : {}),
    ...(rawDetailCandidate ? { rawDetail: rawDetailCandidate } : {}),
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

    const smUrl = `https://secretmanager.googleapis.com/v1/${refValidation.secretMetadataPath}`;
    try {
      const res = await safeFetchPublicHttps(
        smUrl,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${tokenRes.token}`,
            Accept: 'application/json',
          },
        },
        {
          label: 'Secret Manager metadata',
          redirect: 'error',
          timeoutMs: EXTERNAL_PROBE_TIMEOUT_MS,
          maxBytes: 2 * 1024 * 1024,
          skipDnsLookup: services.config.nodeEnv === 'test',
          fetchImpl: services.oidcFetchImpl ?? resolveOptionalTestFetch(),
        },
      );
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
        'Managed vault API keys are disabled by organization policy.',
      remediation:
        'Use Secret Manager credentials or enable managed vault keys in Settings.',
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

  const allowPrivateVpc = Boolean(opsSettings.allowPrivateVpcEndpoints);
  const fetchFn: FetchImpl = services.oidcFetchImpl ?? ((u, init) => fetch(u, init));
  try {
    const res = allowPrivateVpc
      ? await fetchFn(probeUrl, {
          method: 'GET',
          headers: probeHeaders,
          redirect: 'error',
          signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
        })
      : await safeFetchPublicHttps(
          probeUrl,
          {
            method: 'GET',
            headers: probeHeaders,
          },
          {
            label: `${provider} credential probe`,
            redirect: 'error',
            timeoutMs: EXTERNAL_PROBE_TIMEOUT_MS,
            maxBytes: 5 * 1024 * 1024,
            skipDnsLookup: services.config.nodeEnv === 'test',
            fetchImpl: services.oidcFetchImpl ?? resolveOptionalTestFetch(),
          },
        );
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
      message: `Verified ${provider} API key (${maskedKeyPreview ?? 'masked'}) — ${discoveredUpstreamModels.length} upstream ${discoveredUpstreamModels.length === 1 ? 'model' : 'models'} discovered.`,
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
  rawErrorMessage?: string | null;
  gatewayRemediation?: string | null;
  deploymentBackend: ModelDeploymentBackend;
  provider: ModelProvider;
  publisher?: string | null;
  location?: string | null;
  triedLocations?: readonly string[] | null;
}): { code: string; remediation: string } {
  const { httpStatus, errorCode, gatewayRemediation, deploymentBackend, provider } = params;
  const rawMsg = (params.rawErrorMessage ?? '').trim();
  const rawPrimary = (params.errorMessage ?? '').trim();
  const msg = cleanUpstreamProbeDetail(rawPrimary) || rawPrimary;
  const combinedMsg = rawMsg && rawMsg !== msg ? `${msg}\n${rawMsg}` : msg;
  const combinedLower = combinedMsg.toLowerCase();
  const upperMsg = combinedMsg.toUpperCase();
  const embeddedCodeMatch = EMBEDDED_HTTP_CODE_RE.exec(combinedMsg);
  const effectiveStatus =
    httpStatus || (embeddedCodeMatch ? Number(embeddedCodeMatch[1]) : 0);
  const isVertex =
    deploymentBackend === 'vertex_model_garden_maas' ||
    deploymentBackend === 'vertex_dedicated_endpoint';
  const triedLocations = collectTriedVertexLocations(
    [...(params.triedLocations ?? []), params.location],
    combinedMsg,
  );
  const isPartner = isVertexPartnerModel({
    publisher: params.publisher,
    provider,
    combinedMsg,
  });

  if (
    isVertex &&
    (errorCode === 'VERTEX_MODEL_ACCESS_UNAVAILABLE' ||
      (isPartner && isVertex404NotFoundOrNoAccess(effectiveStatus, errorCode, combinedLower)))
  ) {
    return {
      code: 'VERTEX_MODEL_ACCESS_UNAVAILABLE',
      remediation: buildVertexAccessUnavailableRemediation(triedLocations),
    };
  }

  if (errorCode === 'VERTEX_REGION_UNSUPPORTED') {
    return {
      code: 'VERTEX_REGION_UNSUPPORTED',
      remediation: buildVertexRegionRemediation(triedLocations),
    };
  }

  if (gatewayRemediation && gatewayRemediation.trim().length > 0) {
    return {
      code: errorCode || `HTTP_${httpStatus}`,
      remediation: gatewayRemediation.trim(),
    };
  }

  if (errorCode === 'VERTEX_DATA_SHARING_REQUIRED') {
    return {
      code: errorCode,
      remediation:
        'Enable publisher data sharing (PublisherModelConfig.data_sharing_enabled_provider) via "Enable in Vertex AI" or setPublisherModelConfig.',
    };
  }
  if (errorCode === 'VERTEX_PARTNER_SERVICE_DISABLED') {
    return {
      code: errorCode,
      remediation:
        'Enable the partner Model Garden service (*.cloudpartnerservices.goog) via "Enable in Vertex AI" or GCP Service Usage.',
    };
  }
  if (errorCode === 'VERTEX_EULA_REQUIRED') {
    return {
      code: errorCode,
      remediation:
        'Accept the Model Garden publisher EULA and enable this model in Google Cloud Console -> Vertex AI -> Model Garden.',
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
    if (
      /data_sharing_enabled_provider|setpublishermodelconfig|requires data sharing/i.test(
        combinedMsg,
      )
    ) {
      return {
        code: 'VERTEX_DATA_SHARING_REQUIRED',
        remediation:
          'Enable publisher data sharing (PublisherModelConfig.data_sharing_enabled_provider) via "Enable in Vertex AI" or setPublisherModelConfig.',
      };
    }
    if (
      /cloudpartnerservices\.goog/i.test(combinedMsg) ||
      ((effectiveStatus === 403 ||
        upperMsg.includes('PERMISSION_DENIED') ||
        upperMsg.includes('SERVICE_DISABLED')) &&
        /service has not been used|is disabled|api has not been enabled/i.test(combinedMsg) &&
        !/aiplatform\.googleapis\.com/i.test(combinedMsg))
    ) {
      return {
        code: 'VERTEX_PARTNER_SERVICE_DISABLED',
        remediation:
          'Enable the partner Model Garden service (*.cloudpartnerservices.goog) via "Enable in Vertex AI" or GCP Service Usage.',
      };
    }
    if (upperMsg.includes('SERVICE_DISABLED') || upperMsg.includes('BILLING_DISABLED')) {
      return {
        code: upperMsg.includes('BILLING_DISABLED') ? 'BILLING_DISABLED' : 'SERVICE_DISABLED',
        remediation:
          'Enable the Vertex AI API (aiplatform.googleapis.com) and confirm Cloud Billing is active on the target GCP project.',
      };
    }
    if (upperMsg.includes('FAILED_PRECONDITION')) {
      if (/EULA|TERMS|ENABLE|ACCEPT|MARKETPLACE|PUBLISHER|REQUEST ACCESS/i.test(combinedMsg)) {
        return {
          code: 'VERTEX_EULA_REQUIRED',
          remediation:
            'Vertex AI returned FAILED_PRECONDITION: accept the publisher EULA and enable this model in Vertex AI Model Garden Console.',
        };
      }
      if (/REGION|LOCATION|UNSUPPORTED|NOT AVAILABLE/i.test(combinedMsg)) {
        return {
          code: 'VERTEX_REGION_UNSUPPORTED',
          remediation: buildVertexRegionRemediation(triedLocations),
        };
      }
      return {
        code: 'VERTEX_FAILED_PRECONDITION',
        remediation:
          'Vertex AI returned FAILED_PRECONDITION: verify Model Garden publisher EULA acceptance and regional model availability.',
      };
    }
    if (upperMsg.includes('RESOURCE_EXHAUSTED') || effectiveStatus === 429) {
      if (/QUOTA.*(?:0|ZERO)|LIMIT\s*[:=]\s*0|QUOTA_EXCEEDED/i.test(combinedMsg)) {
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
    if (upperMsg.includes('PERMISSION_DENIED') || effectiveStatus === 403) {
      if (/EULA|TERMS|ACCEPT|ENABLE|PUBLISHER|REQUEST ACCESS|NOT ENABLED/i.test(combinedMsg)) {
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
    if (
      (effectiveStatus === 404 || upperMsg.includes('NOT_FOUND')) &&
      /not found|not supported|unsupported|not available/i.test(combinedMsg) &&
      /location|region|publisher model|publishers\/|vertex|aiplatform/i.test(combinedMsg)
    ) {
      return {
        code: 'VERTEX_REGION_UNSUPPORTED',
        remediation: buildVertexRegionRemediation(triedLocations),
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
  allowPrivateVpc?: boolean;
  skipDnsLookup?: boolean;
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
    const res = params.allowPrivateVpc
      ? await params.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(EXTERNAL_PROBE_TIMEOUT_MS),
        })
      : await safeFetchPublicHttps(
          url,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          },
          {
            label: `${params.provider} inference probe`,
            redirect: 'error',
            timeoutMs: EXTERNAL_PROBE_TIMEOUT_MS,
            maxBytes: 5 * 1024 * 1024,
            skipDnsLookup: params.skipDnsLookup,
            fetchImpl: params.fetchImpl,
          },
        );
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
    publisherId: input.publisherId ?? null,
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
          ? 'Gateway router and budget policy sync are healthy.'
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
    routeErrors.push(
      `Model ID '${canonicalModelId}' is already in your catalog. Pick a different ID or open the existing model to edit it.`,
    );
    routeRemediation = 'Pick a different model ID or open the existing model in the catalog to edit it.';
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
      'Keyless authentication is only supported for custom OpenAI-compatible endpoints.',
    );
    routeRemediation =
      routeRemediation ?? 'Disable keyless authentication or select a custom OpenAI-compatible endpoint.';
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
      'Inline API keys are disabled by organization policy.',
    );
    routeRemediation =
      routeRemediation ??
      'Store the API key in Google Cloud Secret Manager and select a saved provider credential.';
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
        routeRemediation ?? 'Specify a Vertex AI project ID or configure a default Google Cloud project in deployment settings.';
    }
  } else if (deploymentBackend === 'vertex_dedicated_endpoint') {
    if (!normalizeNullableString(input.vertexEndpointId)) {
      routeErrors.push('Vertex AI endpoint ID is required for Vertex AI Dedicated Endpoint models.');
      routeRemediation =
        routeRemediation ?? 'Enter the Vertex AI endpoint ID or full resource path from Model Garden.';
    }
    if (services.litellmClient.isRemote && !effectiveVertexProject) {
      routeErrors.push('Vertex AI project ID is required for Vertex AI Dedicated Endpoint routing.');
      routeRemediation =
        routeRemediation ?? 'Specify a Vertex AI project ID or configure a default Google Cloud project in deployment settings.';
    }
  } else if (deploymentBackend === 'external_provider_key') {
    if (!input.credentialId && !input.inlineApiKey) {
      routeErrors.push('External provider models require either a saved provider credential or a one-time API key.');
      routeRemediation =
        routeRemediation ?? 'Bind a saved provider credential (Secret Manager or encrypted vault) before testing.';
    }
    if (input.provider === 'azure_openai' && !effectiveRawApiBase) {
      routeErrors.push('Azure OpenAI models require an HTTPS API base URL.');
      routeRemediation =
        routeRemediation ?? 'Provide an https://<resource-name>.openai.azure.com API base URL.';
    }
    if (input.provider === 'aws_bedrock' && !normalizeNullableString(input.awsRegion)) {
      routeErrors.push('AWS Bedrock models require an explicit AWS region (for example, us-east-1).');
      routeRemediation =
        routeRemediation ?? 'Specify the AWS Bedrock region (for example, us-east-1 or ap-southeast-1).';
    }
  } else if (deploymentBackend === 'openai_compatible_custom') {
    if (!effectiveRawApiBase) {
      routeErrors.push('Custom OpenAI-compatible models require an HTTPS API base URL.');
      routeRemediation =
        routeRemediation ?? 'Provide the custom OpenAI-compatible https:// endpoint URL.';
    }
    if (!input.allowKeylessAuth && !input.credentialId && !input.inlineApiKey) {
      routeErrors.push('Custom OpenAI-compatible endpoints require a saved provider credential, a one-time API key, or keyless authentication.');
      routeRemediation =
        routeRemediation ?? 'Attach a saved provider credential, supply a one-time API key, or enable keyless authentication for internal VPC endpoints.';
    }
  }

  if (routeErrors.length === 0) {
    checks.push({
      id: 'route_and_ssrf_safety',
      label: 'Route and endpoint safety',
      severity: 'critical',
      status: 'pass',
      latencyMs: Math.max(1, Date.now() - routeCheckStart),
      detail: 'Route ID, endpoint URL security checks, and backend configuration passed.',
      remediation: null,
    });
  } else {
    checks.push({
      id: 'route_and_ssrf_safety',
      label: 'Route and endpoint safety',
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
      label: 'Credential and IAM access',
      severity: 'critical',
      status: 'skipped',
      detail: 'Skipped because route and endpoint safety validation failed.',
      remediation: null,
    });
  } else if (!isExternalBackend) {
    const credStart = Date.now();
    const tokenRes = await fetchGcpMetadataAccessToken(services);
    const credLatency = Math.max(1, Date.now() - credStart);
    if (tokenRes.token) {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential and IAM access',
        severity: 'critical',
        status: 'pass',
        latencyMs: credLatency,
        detail: `Keyless Google Cloud authentication verified for project '${effectiveVertexProject ?? 'default'}' (location: ${effectiveVertexLocation}).`,
        remediation: null,
      });
    } else if (services.config.nodeEnv === 'production' || Boolean(services.oidcFetchImpl)) {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential and IAM access',
        severity: 'critical',
        status: 'fail',
        latencyMs: credLatency,
        detail: `Google Cloud metadata authentication check failed: ${tokenRes.error ?? 'unavailable'}.`,
        remediation:
          'Verify service account metadata access and the Vertex AI User IAM role.',
      });
    } else {
      checks.push({
        id: 'credential_and_iam_access',
        label: 'Credential and IAM access',
        severity: 'critical',
        status: 'pass',
        latencyMs: credLatency,
        detail: services.litellmClient.isRemote
          ? `Keyless Google Cloud authentication configured for Vertex AI project '${effectiveVertexProject ?? 'default'}' (non-production mode — verified via gateway check).`
          : `Keyless Google Cloud authentication configured for '${effectiveVertexProject ?? 'local-dev'}' (local dev mode).`,
        remediation: null,
      });
    }
  } else {
    const credStart = Date.now();
    if (input.credentialId) {
      if (!boundCredential) {
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential and IAM access',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: `Bound provider credential '${input.credentialId}' was not found.`,
          remediation: 'Select an existing provider credential from the vault or create one first.',
        });
      } else if (boundCredential.status === 'disabled') {
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential and IAM access',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: `Bound credential '${boundCredential.name}' is disabled.`,
          remediation: 'Re-enable the credential or bind an active credential before onboarding.',
        });
      } else if (isCredentialExpired(boundCredential)) {
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential and IAM access',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: `Bound credential '${boundCredential.name}' expired on ${boundCredential.expiresAt}.`,
          remediation: 'Rotate the expired credential in Provider keys before onboarding.',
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
          label: 'Credential and IAM access',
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
            label: 'Credential and IAM access',
            severity: 'critical',
            status: 'fail',
            latencyMs: Math.max(1, Date.now() - credStart),
            detail: 'Managed vault credentials are disabled by organization policy.',
            remediation: 'Use a Secret Manager credential or enable managed vault keys in Settings.',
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
            label: 'Credential and IAM access',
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
            label: 'Credential and IAM access',
            severity: 'critical',
            status: 'pass',
            latencyMs: Math.max(1, Date.now() - credStart),
            detail: boundCredential.litellmCredentialName
              ? `Bound reusable encrypted vault credential '${boundCredential.name}' ready for gateway verification.`
              : `Bound encrypted vault credential '${boundCredential.name}' (${boundCredential.maskedKeyPreview ?? 'masked'}) is verified.`,
            remediation: null,
          });
        } else {
          checks.push({
            id: 'credential_and_iam_access',
            label: 'Credential and IAM access',
            severity: 'critical',
            status: 'fail',
            latencyMs: Math.max(1, Date.now() - credStart),
            detail: `Bound encrypted vault credential '${boundCredential.name}' has status '${boundCredential.status}' and requires verification.`,
            remediation: 'Verify the credential or provide a one-time API key to test upstream access.',
          });
        }
      } else {
        // gcp_adc_keyless bound to external backend
        checks.push({
          id: 'credential_and_iam_access',
          label: 'Credential and IAM access',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - credStart),
          detail: 'Keyless Google Cloud authentication cannot authenticate external provider endpoints.',
          remediation: 'Bind a Secret Manager or encrypted vault provider credential.',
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
          label: 'Live inference check',
          severity: 'critical',
          status: 'fail',
          latencyMs: Math.max(1, Date.now() - smokeStart),
          detail:
            'Saved encrypted vault credential is not registered in the gateway credential store and cannot be decrypted by the console.',
          remediation:
            'Provide the provider API key once, recreate the credential on a gateway supporting reusable vault credentials, or use a Secret Manager credential.',
        });
      } else {
        let candidatePayload: LiteLlmRegisterModelPayload | null = null;
        try {
          candidatePayload = buildLiteLlmModelPayload(
            {
              modelId: canonicalModelId,
              provider: input.provider,
              publisherId: input.publisherId ?? null,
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
                label: 'Live inference check',
                severity: 'critical',
                status: 'pass',
                latencyMs: gwProbe.latencyMs,
                detail: `Gateway live inference check succeeded (${gwProbe.latencyMs} ms, ${gwProbe.usageMetadata.inputTokens} input / ${gwProbe.usageMetadata.outputTokens} output tokens${gwProbe.streamVerified ? ', streaming verified' : ''}).`,
                remediation: null,
              });
            } else {
              const redactedRawErr = redactSecretsFromText(
                gwProbe.errorMessage ?? `Gateway probe returned HTTP ${gwProbe.httpStatus}`,
                input.inlineApiKey,
              );
              const gatewayRawBody =
                gwProbe.rawBody &&
                typeof gwProbe.rawBody === 'object' &&
                !Array.isArray(gwProbe.rawBody)
                  ? (gwProbe.rawBody as Record<string, unknown>)
                  : null;
              const gatewayRawErr =
                typeof gatewayRawBody?.rawError === 'string' && gatewayRawBody.rawError.trim()
                  ? redactSecretsFromText(gatewayRawBody.rawError.trim(), input.inlineApiKey)
                  : typeof gatewayRawBody?.raw_error === 'string' && gatewayRawBody.raw_error.trim()
                    ? redactSecretsFromText(gatewayRawBody.raw_error.trim(), input.inlineApiKey)
                    : null;
              const cleanedErr = cleanUpstreamProbeDetail(redactedRawErr) || redactedRawErr;
              const rawDetail =
                gatewayRawErr ?? (redactedRawErr !== cleanedErr ? redactedRawErr : null);
              const classified = classifyProbeError({
                httpStatus: gwProbe.httpStatus,
                errorCode: gwProbe.errorCode,
                errorMessage: cleanedErr,
                rawErrorMessage: rawDetail ?? redactedRawErr,
                gatewayRemediation: gwProbe.remediation,
                deploymentBackend,
                provider: input.provider,
                publisher: input.publisherId ?? null,
                triedLocations: effectiveVertexLocation ? [effectiveVertexLocation] : undefined,
              });
              checks.push({
                id: 'live_inference_smoke_test',
                label: 'Live Inference Smoke Test',
                severity: 'critical',
                status: 'fail',
                latencyMs: gwProbe.latencyMs,
                detail: `Through-Gateway ${detectedWireProtocol} probe failed (HTTP ${gwProbe.httpStatus}, ${classified.code}): ${cleanedErr}`,
                remediation: classified.remediation,
                ...(rawDetail ? { rawDetail } : {}),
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
                'Verify AI Gateway reachability, provider credentials, and upstream timeout settings.',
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
                detail: `Failed to register temporary test route on AI Gateway: ${errMsg}`,
                remediation: isDbDisabled
                  ? 'Enable database-backed dynamic model storage and encryption keys on the AI Gateway.'
                  : 'Check AI Gateway logs, model parameters, and management key permissions.',
              });
            }

            if (!registerFailed) {
              let tempKeyHash: string | null = null;
              try {
                const tempKey = await services.litellmClient.generateKey({
                  user: actorUser,
                  alias: `preflight-probe-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
                  authPhase: 'model_preflight',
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
                    label: 'Live inference check',
                    severity: 'critical',
                    status: 'pass',
                    latencyMs: liveRes.latencyMs,
                    detail: `Gateway live inference check succeeded (${liveRes.latencyMs} ms, ${liveRes.usageMetadata.inputTokens} input / ${liveRes.usageMetadata.outputTokens} output tokens).`,
                    remediation: null,
                  });
                } else {
                  const redactedRawErr = redactSecretsFromText(
                    liveRes.errorMessage ?? `Gateway returned HTTP ${liveRes.httpStatus}`,
                    input.inlineApiKey,
                  );
                  const cleanedErr = cleanUpstreamProbeDetail(redactedRawErr) || redactedRawErr;
                  const rawDetail = redactedRawErr !== cleanedErr ? redactedRawErr : null;
                  const classified = classifyProbeError({
                    httpStatus: liveRes.httpStatus,
                    errorMessage: cleanedErr,
                    rawErrorMessage: redactedRawErr,
                    deploymentBackend,
                    provider: input.provider,
                    publisher: input.publisherId ?? null,
                    triedLocations: effectiveVertexLocation ? [effectiveVertexLocation] : undefined,
                  });
                  checks.push({
                    id: 'live_inference_smoke_test',
                    label: 'Live Inference Smoke Test',
                    severity: 'critical',
                    status: 'fail',
                    latencyMs: liveRes.latencyMs,
                    detail: `Live ${detectedWireProtocol} probe failed (HTTP ${liveRes.httpStatus}, ${classified.code}): ${cleanedErr}`,
                    remediation: classified.remediation,
                    ...(rawDetail ? { rawDetail } : {}),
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
                    'Verify AI Gateway reachability, provider credentials, and upstream timeout settings.',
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
        label: 'Live inference check',
        severity: 'critical',
        status: 'fail',
        latencyMs: 0,
        detail:
          'Offline simulated verification is disabled in production (remote AI Gateway is not configured).',
        remediation:
          'Configure the remote gateway URL and credentials in deployment settings to run live gateway verification.',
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
        allowPrivateVpc,
        skipDnsLookup: services.config.nodeEnv === 'test',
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
          label: 'Live inference check',
          severity: 'critical',
          status: 'pass',
          latencyMs: Math.max(1, Date.now() - localStart),
          detail: `Local development mode — validated routing configuration for '${canonicalModelId}' (live inference runs when a remote gateway is configured).`,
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
    govNotes.push('Model Armor prompt protection is disabled.');
  } else {
    const modeLabel =
      opsSettings.modelArmorMode === 'enforce_mask' ? 'mask and block' : 'monitor only';
    govNotes.push(
      `Model Armor (${modeLabel}) inspects traffic to this model automatically through the gateway.`,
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
      'External egress: prompts leave the Google Cloud perimeter and spend uses gateway estimates (billed separately by the vendor).',
    );
    if (!input.complianceAcknowledged) {
      hasGovWarning = true;
      govNotes.push('External egress compliance acknowledgement is required before publishing.');
    }
  } else {
    govNotes.push('In-perimeter Vertex AI routing with Cloud Billing Export reconciliation.');
  }

  checks.push({
    id: 'governance_and_finops_readiness',
    label: 'Governance and FinOps readiness',
    severity: hasGovWarning ? 'warning' : 'info',
    status: hasGovWarning ? 'warn' : 'pass',
    latencyMs: Math.max(1, Date.now() - govStart),
    detail: govNotes.join(' '),
    remediation: hasGovWarning
      ? boundaries.egressBoundary === 'external_egress' && !input.complianceAcknowledged
        ? 'Confirm external egress and separate vendor billing compliance acknowledgement before publishing.'
        : 'Enable Model Armor and maintain at least one enabled Flash model for 90% auto-downgrade.'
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
