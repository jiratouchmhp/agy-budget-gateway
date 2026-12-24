import type {
  ModelCatalogEntry,
  ModelDeploymentBackend,
  ModelGardenPreset,
  ModelProvider,
  ProviderCredential,
  ProviderCredentialStorageMode,
} from '@agy/shared';
import {
  GCP_PROJECT_ID_REGEX,
  SAFE_HTTP_HEADER_NAME_REGEX,
  SAFE_SECRET_MANAGER_REF_REGEX,
  containsEnvInterpolation,
  isForbiddenCustomHeaderName,
  validateModelApiBaseUrl,
} from '@agy/shared';
import { formatProviderLabel } from '../../../utils/format';
import { MODEL_ID_REGEX } from './constants';
import type { HeaderRow, PresetFamilyKey, SourceChoice, WizardForm } from './types';

export interface EndpointUrlPolicy {
  allowPrivateVpcEndpoints?: boolean;
  allowedPrivateEndpointHosts?: readonly string[];
}

export function deploymentBackendFor(source: SourceChoice, provider: ModelProvider): ModelDeploymentBackend {
  if (source !== 'external_provider_key') return source;
  return provider === 'custom_openai' ? 'openai_compatible_custom' : 'external_provider_key';
}

export function isInCatalog(modelId: string, existing: readonly ModelCatalogEntry[]): boolean {
  const wanted = modelId.trim().toLowerCase();
  return wanted !== '' && existing.some((m) => m.modelId.toLowerCase() === wanted);
}

const LEGACY_FAMILY_WORD: Record<string, [ModelProvider, string]> = {
  gemini: ['google', 'gemini'],
  claude: ['anthropic', 'claude'],
  gpt: ['openai', 'gpt'],
  xai: ['xai', 'grok'],
  llama: ['meta', 'llama'],
  deepseek: ['deepseek', 'deepseek'],
  mistral: ['mistral', 'mistral'],
  qwen: ['qwen', 'qwen'],
};

export function matchesPresetFamily(preset: ModelGardenPreset, family: PresetFamilyKey): boolean {
  const key = family.trim().toLowerCase();
  if (!key || key === 'all') return true;
  const legacy = LEGACY_FAMILY_WORD[key];
  if (legacy) {
    const [provider, word] = legacy;
    const hay = `${preset.modelId} ${preset.displayName} ${preset.provider} ${preset.publisher ?? ''} ${preset.upstreamModelId}`.toLowerCase();
    return preset.provider === provider || hay.includes(word);
  }
  const pub = (preset.publisher ?? '').trim().toLowerCase();
  return pub === key || preset.provider.toLowerCase() === key;
}

export function matchesPresetSearch(preset: ModelGardenPreset, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [
    preset.displayName,
    preset.modelId,
    preset.upstreamModelId,
    preset.publisher ?? '',
    formatProviderLabel(preset.provider),
    ...(preset.supportedLocations ?? [preset.defaultLocation]),
  ].some((text) => text.toLowerCase().includes(q));
}

export function slugifyModelAlias(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) return '';
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `m-${cleaned}`;
}

/** `<id>-pilot`, or `<id>-pilot-2` and so on when that is taken too. */
export function suggestUniqueAlias(baseId: string, existing: readonly ModelCatalogEntry[]): string {
  const base = baseId.trim().toLowerCase();
  if (!base) return '';
  const taken = new Set(existing.map((m) => m.modelId.toLowerCase()));
  const first = `${base}-pilot`.slice(0, 64);
  if (!taken.has(first)) return first;
  let suffix = 2;
  while (taken.has(`${base}-pilot-${suffix}`.slice(0, 64)) && suffix < 100) suffix += 1;
  return `${base}-pilot-${suffix}`.slice(0, 64);
}

export function formatCountdown(remainingSec: number): string {
  const safe = Math.max(0, Math.floor(remainingSec));
  return `${Math.floor(safe / 60)}m ${String(safe % 60).padStart(2, '0')}s`;
}

/** A price as typed, or 0 while it is not a number. */
export const priceOf = (text: string) => Math.max(0, Number(text) || 0);

export function normalizeDedicatedEndpointDns(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/+$/, '');
  return `https://${trimmed.replace(/\/+$/, '')}`;
}

export function isCredentialExpired(c: Pick<ProviderCredential, 'expiresAt'>, nowMs = Date.now()): boolean {
  if (!c.expiresAt) return false;
  const ts = Date.parse(c.expiresAt);
  return Number.isFinite(ts) && ts <= nowMs;
}

/**
 * Strictly filters credentials for external provider binding:
 * matching provider + not disabled + not expired + allowed storage mode.
 */
export function isCredentialSelectable(
  c: ProviderCredential,
  provider: ModelProvider,
  keysAllowed: boolean,
  nowMs = Date.now(),
): boolean {
  if (c.storageMode === 'gcp_adc_keyless') return false;
  if (c.provider !== provider) return false;
  if (c.status === 'disabled') return false;
  if (isCredentialExpired(c, nowMs)) return false;
  if (!keysAllowed && c.storageMode === 'litellm_encrypted_vault') return false;
  return true;
}

export function parseExtraHeaders(rows: readonly HeaderRow[]): {
  headers: Record<string, string> | null;
  error: string | null;
} {
  const out: Record<string, string> = {};
  let count = 0;
  for (const row of rows) {
    const key = row.key.trim();
    const val = row.value.trim();
    if (!key && !val) continue;
    if (!key) return { headers: null, error: 'Every custom HTTP header needs a header name.' };
    if (key.length > 128 || !SAFE_HTTP_HEADER_NAME_REGEX.test(key)) {
      return { headers: null, error: `Header "${key}" may only use ASCII letters, digits, and hyphens.` };
    }
    if (isForbiddenCustomHeaderName(key)) {
      return {
        headers: null,
        error: `Header "${key}" is reserved (Host, Content-Length, Transfer-Encoding, Connection, and X-AGY-* are not allowed).`,
      };
    }
    if (/[\r\n\0]/.test(val)) {
      return { headers: null, error: `Header "${key}" value cannot contain line breaks.` };
    }
    if (containsEnvInterpolation(val)) {
      return { headers: null, error: `Header "${key}" cannot contain a variable such as os.environ/ or \${...}.` };
    }
    out[key] = val;
    count += 1;
    if (count > 32) {
      return { headers: null, error: 'At most 32 custom HTTP headers are allowed.' };
    }
  }
  return { headers: count > 0 ? out : null, error: null };
}

export function headersToRows(headers: Record<string, string> | null | undefined): HeaderRow[] {
  if (!headers) return [];
  return Object.entries(headers).map(([key, value]) => ({ key, value }));
}

export function canonicalizeHeaderRows(rows: readonly HeaderRow[]): string {
  const entries = rows
    .map((r) => [r.key.trim(), r.value.trim()] as const)
    .filter(([k, v]) => k !== '' || v !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? JSON.stringify(entries) : '';
}

/**
 * Deterministic, non-truncated synchronous SHA-256 hex hash for in-memory change detection
 * (e.g. detecting middle-character edits to `oneTimeKey` without ever logging or persisting the secret).
 */
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function hashSecretFull(input: string): string {
  if (!input) return '';
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

const AWS_REGION_REGEX = /^[a-z]{2,8}(?:-[a-z]+)+-[0-9]+$/;

/** What is wrong with step 2, or null. */
export function connectionProblem(
  form: WizardForm,
  existing: readonly ModelCatalogEntry[],
  credential: ProviderCredential | null,
  policy: EndpointUrlPolicy = {},
): string | null {
  const id = form.modelId.trim();
  if (!MODEL_ID_REGEX.test(id)) {
    return 'The model ID needs 2 to 64 letters, digits, ".", "_" or "-", and starts with a letter or digit.';
  }
  if (isInCatalog(id, existing)) return `"${id}" is already in the catalog. Choose another model ID.`;
  if (form.displayName.trim().length < 2) return 'Enter a name with at least 2 characters.';

  const fields: Array<[string, string]> = [
    ['The model ID', id],
    ['The provider’s model ID', form.upstreamModelId],
    ['The Google Cloud project', form.vertexProject],
    ['The endpoint ID', form.vertexEndpointId],
    ['The API address', form.apiBase],
    ['The API version', form.apiVersion],
    ['The AWS region', form.awsRegion],
    ['The auth header name', form.authHeaderName],
    ['The auth header prefix', form.authHeaderPrefix],
  ];
  for (const [label, value] of fields) {
    if (value && containsEnvInterpolation(value)) {
      return `${label} cannot contain a variable such as os.environ/ or \${...}. Enter the value itself.`;
    }
  }

  const urlOpts = {
    allowPrivateVpc: Boolean(policy.allowPrivateVpcEndpoints),
    allowedPrivateHosts: policy.allowedPrivateEndpointHosts,
  };

  if (form.sourceChoice !== 'external_provider_key') {
    const project = form.vertexProject.trim();
    if (project && !GCP_PROJECT_ID_REGEX.test(project)) {
      return 'That is not a valid Google Cloud project ID. It uses lowercase letters, digits and hyphens.';
    }
    const loc = form.vertexLocation.trim();
    if (!loc) return 'Enter a Google Cloud region (for example global or us-central1).';
  }
  if (form.sourceChoice === 'vertex_model_garden_maas') {
    return form.upstreamModelId.trim() ? null : 'Pick a model above, or enter the model ID that Vertex AI uses.';
  }
  if (form.sourceChoice === 'vertex_dedicated_endpoint') {
    if (!form.vertexEndpointId.trim()) return 'Pick an endpoint, or enter its ID.';
    if (form.vertexLocation.trim().toLowerCase() === 'global') {
      return 'Dedicated Vertex AI endpoints require a regional location (for example us-central1), not global.';
    }
    if (form.apiBase.trim()) {
      const normalized = normalizeDedicatedEndpointDns(form.apiBase);
      const urlCheck = validateModelApiBaseUrl(normalized, urlOpts);
      if (!urlCheck.ok) return urlCheck.error;
    }
    return null;
  }

  const keylessAllowed = form.provider === 'custom_openai' && form.allowKeylessAuth;
  if (!keylessAllowed) {
    if (!form.credentialId.trim()) return 'Choose a provider key, or add one with "Add a key".';
    if (credential && (credential.status === 'disabled' || isCredentialExpired(credential))) {
      return 'The selected provider key is disabled or expired. Choose another key.';
    }
  }
  if (!form.upstreamModelId.trim()) return 'Enter the model ID that the provider uses.';
  if (form.provider === 'aws_bedrock') {
    const region = form.awsRegion.trim();
    if (!region || !AWS_REGION_REGEX.test(region)) {
      return 'AWS Bedrock requires a valid lowercase AWS region (for example us-east-1 or ap-southeast-1).';
    }
  }
  const effectiveBase = form.apiBase.trim() || (!keylessAllowed ? (credential?.apiBase ?? '') : '');
  if ((form.provider === 'azure_openai' || form.provider === 'custom_openai') && !effectiveBase) {
    return `${formatProviderLabel(form.provider)} needs an API address.`;
  }
  if (form.apiBase.trim()) {
    const urlCheck = validateModelApiBaseUrl(form.apiBase.trim(), urlOpts);
    if (!urlCheck.ok) return urlCheck.error;
  }

  const parsedHeaders = parseExtraHeaders(form.extraHeaders);
  if (parsedHeaders.error) return parsedHeaders.error;

  const authHeaderName = form.authHeaderName.trim();
  if (authHeaderName) {
    if (authHeaderName.length > 128 || !SAFE_HTTP_HEADER_NAME_REGEX.test(authHeaderName)) {
      return 'Custom auth header name may only use ASCII letters, digits, and hyphens.';
    }
    if (isForbiddenCustomHeaderName(authHeaderName)) {
      return `Custom auth header "${authHeaderName}" is reserved and cannot be overridden.`;
    }
  }
  if (form.authHeaderPrefix && (/[\r\n\0]/.test(form.authHeaderPrefix) || form.authHeaderPrefix.length > 32)) {
    return 'Auth header prefix must be 32 characters or fewer with no line breaks.';
  }

  return null;
}

/** What is wrong with step 3, or null. */
export function priceProblem(form: WizardForm): string | null {
  const outside = (text: string, min: number, max: number) => {
    const n = Number(text);
    return !Number.isFinite(n) || n < min || n > max;
  };
  if (outside(form.inputUsd, 0, 10_000)) return 'The input price must be between $0 and $10,000.';
  if (outside(form.outputUsd, 0, 10_000)) return 'The output price must be between $0 and $10,000.';
  if (outside(form.cachedUsd, 0, 10_000)) return 'The cached input price must be between $0 and $10,000.';
  if (outside(form.thinkingUsd, 0, 10_000)) return 'The thinking price must be between $0 and $10,000.';
  if (outside(form.longThreshold, 0, 10_000_000)) return 'Long prompts must start between 0 and 10,000,000 tokens.';
  if (outside(form.longMultiplier, 1, 20)) return 'The long prompt price must be 1 to 20 times the normal price.';
  return null;
}

/** What is wrong with a new provider key, or null. */
export function newKeyProblem({
  storageMode,
  secretRef,
  apiKey,
  apiBase,
  keysAllowed,
  allowPrivateVpcEndpoints,
  allowedPrivateEndpointHosts,
}: {
  storageMode: ProviderCredentialStorageMode;
  secretRef: string;
  apiKey: string;
  apiBase: string;
  keysAllowed: boolean;
  allowPrivateVpcEndpoints?: boolean;
  allowedPrivateEndpointHosts?: readonly string[];
}): string | null {
  if (storageMode === 'gcp_secret_manager') {
    const ref = secretRef.trim();
    if (!SAFE_SECRET_MANAGER_REF_REGEX.test(ref) || !ref.includes('/secrets/agy-ext-')) {
      return 'The secret must look like projects/<project>/secrets/agy-ext-<name>/versions/latest.';
    }
  } else {
    if (!keysAllowed) return 'Your organization does not allow keys to be stored in the gateway.';
    if (apiKey.trim().length < 4) return 'Enter an API key with at least 4 characters.';
  }
  if (apiBase.trim()) {
    const urlCheck = validateModelApiBaseUrl(apiBase.trim(), {
      allowPrivateVpc: Boolean(allowPrivateVpcEndpoints),
      allowedPrivateHosts: allowedPrivateEndpointHosts,
    });
    if (!urlCheck.ok) return urlCheck.error;
  }
  return null;
}
