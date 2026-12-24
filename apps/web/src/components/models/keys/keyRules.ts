import {
  SAFE_SECRET_MANAGER_REF_REGEX,
  containsEnvInterpolation,
  validateModelApiBaseUrl,
  type ModelProvider,
  type ProviderCredential,
  type ProviderCredentialStorageMode,
} from '@agy/shared';
import { formatProviderLabel } from '../../../utils/format';

export const EXTERNAL_PROVIDER_OPTIONS: ModelProvider[] = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'azure_openai',
  'aws_bedrock',
  'deepseek',
  'mistral',
  'meta',
  'groq',
  'together',
  'openrouter',
  'custom_openai',
];

export const PROVIDER_API_BASE_PLACEHOLDER: Record<ModelProvider, string> = {
  anthropic: 'https://api.anthropic.com (optional)',
  openai: 'https://api.openai.com/v1 (optional)',
  google: 'https://generativelanguage.googleapis.com (optional)',
  xai: 'https://api.x.ai/v1 (optional)',
  azure_openai: 'https://<resource-name>.openai.azure.com (required)',
  aws_bedrock: 'https://bedrock-runtime.<region>.amazonaws.com (optional)',
  deepseek: 'https://api.deepseek.com/v1 (optional)',
  mistral: 'https://api.mistral.ai/v1 (optional)',
  meta: 'https://api.llama.com/compat/v1 (optional)',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1 (optional)',
  groq: 'https://api.groq.com/openai/v1 (optional)',
  together: 'https://api.together.xyz/v1 (optional)',
  openrouter: 'https://openrouter.ai/api/v1 (optional)',
  ai21: 'https://api.ai21.com/studio/v1 (optional)',
  zai: 'https://open.bigmodel.cn/api/paas/v4 (optional)',
  writer: 'https://api.writer.com/v1 (optional)',
  moonshot: 'https://api.moonshot.ai/v1 (optional)',
  minimax: 'https://api.minimax.chat/v1 (optional)',
  vertex_partner: 'https://aiplatform.googleapis.com (optional)',
  custom_openai: 'https://llm-gateway.example.com/v1 (required)',
};

export function dateInputToIsoEndOfDay(dateStr: string): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed || !/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return `${trimmed}T23:59:59Z`;
}

export function isoToDateInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso.trim());
  return match ? match[1] : '';
}

export function storageModeLabel(mode: ProviderCredentialStorageMode): string {
  switch (mode) {
    case 'gcp_adc_keyless':
      return 'No key needed';
    case 'gcp_secret_manager':
      return 'Secret Manager';
    case 'litellm_encrypted_vault':
      return 'Encrypted vault';
  }
}

export function validateSecretManagerRefClient(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Enter a Google Cloud Secret Manager reference (projects/<project>/secrets/agy-ext-<name>/versions/latest).';
  }
  if (containsEnvInterpolation(trimmed)) {
    return 'Environment variable interpolation is not allowed.';
  }
  if (!SAFE_SECRET_MANAGER_REF_REGEX.test(trimmed)) {
    return 'Secret reference must match projects/<project>/secrets/agy-ext-<name>[/versions/<num|latest>].';
  }
  const secretMatch = /\/secrets\/([^/]+)/.exec(trimmed);
  if (!secretMatch || !secretMatch[1].startsWith('agy-ext-')) {
    return 'External secrets must start with agy-ext- so platform secrets stay protected.';
  }
  return null;
}

export function validateApiBaseClient(
  raw: string,
  provider: ModelProvider,
  opts?: { allowPrivateVpcEndpoints?: boolean; allowedPrivateEndpointHosts?: readonly string[] },
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (provider === 'azure_openai' || provider === 'custom_openai') {
      return `An API base address is required for ${formatProviderLabel(provider)}.`;
    }
    return null;
  }
  const check = validateModelApiBaseUrl(trimmed, {
    allowPrivateVpc: Boolean(opts?.allowPrivateVpcEndpoints),
    allowedPrivateHosts: opts?.allowedPrivateEndpointHosts,
  });
  return check.ok ? null : check.error;
}

const DAY_MS = 86_400_000;

/** Whole days until a key expires, negative once it has. Null without an expiry date. */
export function daysLeft(expiresAt: string | null | undefined, now = Date.now()): number | null {
  const ts = expiresAt ? Date.parse(expiresAt) : NaN;
  return Number.isNaN(ts) ? null : Math.floor((ts - now) / DAY_MS);
}

/** How many days the key was valid for in total, counted from when it was last replaced. */
export function daysInTotal(key: Pick<ProviderCredential, 'expiresAt' | 'rotatedAt' | 'createdAt'>): number | null {
  const end = key.expiresAt ? Date.parse(key.expiresAt) : NaN;
  const start = Date.parse(key.rotatedAt ?? key.createdAt);
  return Number.isNaN(end) || Number.isNaN(start) ? null : Math.max(1, Math.round((end - start) / DAY_MS));
}
