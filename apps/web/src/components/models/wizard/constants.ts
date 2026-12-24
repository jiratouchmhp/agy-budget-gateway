import type { ModelProvider, ModelTier, ModelWireProtocol } from '@agy/shared';
import type { PresetFamilyKey, SourceChoice, WizardForm, WizardStep } from './types';

export const WIZARD_STEPS: ReadonlyArray<{ step: WizardStep; label: string }> = [
  { step: 1, label: 'Source' },
  { step: 2, label: 'Connection' },
  { step: 3, label: 'Price' },
  { step: 4, label: 'Checks' },
  { step: 5, label: 'Access' },
];

export const MODEL_ID_REGEX = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export const DEFAULT_PROBE_PROMPT = 'Reply with OK and confirm your model name in one brief sentence.';

export const DEFAULT_API_VERSION = '2024-10-21';

export const VERTEX_MAAS_REGIONS = ['global', 'asia-southeast1', 'us-central1', 'europe-west4', 'us-east5'];

export const VERTEX_DEDICATED_REGIONS = ['us-central1', 'asia-southeast1', 'europe-west4', 'us-east5', 'global'];

export const VERTEX_MAAS_PROVIDERS: ModelProvider[] = [
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'deepseek',
  'mistral',
];

export const EXTERNAL_PROVIDERS: ModelProvider[] = [
  'anthropic',
  'openai',
  'xai',
  'azure_openai',
  'deepseek',
  'mistral',
  'meta',
  'custom_openai',
];

export const PRESET_FAMILIES: ReadonlyArray<{ key: PresetFamilyKey; label: string; provider?: ModelProvider }> = [
  { key: 'all', label: 'All' },
  { key: 'gemini', label: 'Gemini', provider: 'google' },
  { key: 'claude', label: 'Claude', provider: 'anthropic' },
  { key: 'gpt', label: 'GPT', provider: 'openai' },
  { key: 'llama', label: 'Llama', provider: 'meta' },
  { key: 'deepseek', label: 'DeepSeek', provider: 'deepseek' },
  { key: 'mistral', label: 'Mistral', provider: 'mistral' },
];

export const EXTERNAL_UPSTREAM_PLACEHOLDERS: Record<ModelProvider, string> = {
  anthropic: 'claude-sonnet-4-5-20250929',
  openai: 'gpt-4.1',
  xai: 'grok-3',
  azure_openai: 'my-gpt4o-deployment',
  deepseek: 'deepseek-reasoner',
  mistral: 'mistral-large-latest',
  meta: 'Llama-4-Maverick-17B-128E-Instruct-FP8',
  custom_openai: 'org/custom-model-v1',
  google: 'gemini-2.5-pro',
};

export const TIERS: ReadonlyArray<{ value: ModelTier; label: string }> = [
  { value: 'flash_lite', label: 'Flash-Lite' },
  { value: 'flash', label: 'Flash' },
  { value: 'pro', label: 'Pro' },
  { value: 'frontier', label: 'Frontier' },
];

export const FORMAT_LABEL: Record<ModelWireProtocol, string> = {
  genai: 'Gemini',
  anthropic: 'Anthropic Messages',
  openai: 'OpenAI Chat',
};

export const SOURCE_LABEL: Record<SourceChoice, string> = {
  vertex_model_garden_maas: 'Vertex AI Model Garden',
  vertex_dedicated_endpoint: 'Your Vertex AI endpoint',
  external_provider_key: 'Another provider',
};

/** Short names for what has to work before a model can be added. */
export const READINESS_LABEL: Record<string, string> = {
  gateway_router: 'Gateway',
  redis_policy_sync: 'Budgets',
  vertex_ai_adc: 'Vertex AI',
  model_armor_guardrail: 'Model Armor',
  credential_vault: 'Provider keys',
};

/** Plain names for the checks in step 4. An unknown check keeps the name the server gives it. */
export const CHECK_LABEL: Record<string, string> = {
  platform_readiness: 'Gateway',
  route_and_ssrf_safety: 'Address',
  credential_and_iam_access: 'Sign-in',
  live_inference_smoke_test: 'Answer from the model',
  governance_and_finops_readiness: 'Protection and budgets',
};

export function defaultWireProtocolFor(source: SourceChoice, provider: ModelProvider): ModelWireProtocol {
  if (source === 'vertex_dedicated_endpoint') return provider === 'google' ? 'genai' : 'openai';
  if (provider === 'google') return 'genai';
  return provider === 'anthropic' ? 'anthropic' : 'openai';
}

type Prices = Pick<WizardForm, 'inputUsd' | 'outputUsd' | 'cachedUsd' | 'thinkingUsd'>;

const TIER_PRICES: Record<ModelTier, Prices> = {
  flash_lite: { inputUsd: '0.15', outputUsd: '0.60', cachedUsd: '0.02', thinkingUsd: '0.60' },
  flash: { inputUsd: '1.00', outputUsd: '4.00', cachedUsd: '0.10', thinkingUsd: '4.00' },
  pro: { inputUsd: '2.00', outputUsd: '10.00', cachedUsd: '0.15', thinkingUsd: '10.00' },
  frontier: { inputUsd: '4.00', outputUsd: '20.00', cachedUsd: '0.25', thinkingUsd: '20.00' },
};

/** Starting prices for a tier, until someone types the real ones. */
export function defaultPricesForTier(tier: ModelTier): Prices {
  return { ...TIER_PRICES[tier] };
}

export function emptyForm(): WizardForm {
  return {
    sourceChoice: 'vertex_model_garden_maas',
    provider: 'google',
    tier: 'pro',
    modelId: '',
    displayName: '',
    upstreamModelId: '',
    vertexProject: '',
    vertexLocation: 'global',
    vertexEndpointId: '',
    apiBase: '',
    wireProtocol: 'genai',
    credentialId: '',
    oneTimeKey: '',
    ...defaultPricesForTier('pro'),
    longThreshold: '1000000',
    longMultiplier: '1.0',
    downgradeTarget: '',
    lifecycleStatus: 'pilot',
    pilotTeamIds: [],
    complianceAcknowledged: false,
  };
}
