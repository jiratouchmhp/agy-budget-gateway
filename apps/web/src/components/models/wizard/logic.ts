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
  SAFE_SECRET_MANAGER_REF_REGEX,
  containsEnvInterpolation,
  isSafeHttpsIssuerUrl,
} from '@agy/shared';
import { formatProviderLabel } from '../../../utils/format';
import { MODEL_ID_REGEX } from './constants';
import type { PresetFamilyKey, SourceChoice, WizardForm } from './types';

export function deploymentBackendFor(source: SourceChoice, provider: ModelProvider): ModelDeploymentBackend {
  if (source !== 'external_provider_key') return source;
  return provider === 'custom_openai' ? 'openai_compatible_custom' : 'external_provider_key';
}

export function isInCatalog(modelId: string, existing: readonly ModelCatalogEntry[]): boolean {
  const wanted = modelId.trim().toLowerCase();
  return wanted !== '' && existing.some((m) => m.modelId.toLowerCase() === wanted);
}

const FAMILY_WORD: Record<Exclude<PresetFamilyKey, 'all'>, [ModelProvider, string]> = {
  gemini: ['google', 'gemini'],
  claude: ['anthropic', 'claude'],
  gpt: ['openai', 'gpt'],
  llama: ['meta', 'llama'],
  deepseek: ['deepseek', 'deepseek'],
  mistral: ['mistral', 'mistral'],
};

export function matchesPresetFamily(preset: ModelGardenPreset, family: PresetFamilyKey): boolean {
  if (family === 'all') return true;
  const [provider, word] = FAMILY_WORD[family];
  const hay = `${preset.modelId} ${preset.displayName} ${preset.provider} ${preset.upstreamModelId}`.toLowerCase();
  return preset.provider === provider || hay.includes(word);
}

export function matchesPresetSearch(preset: ModelGardenPreset, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [preset.displayName, preset.modelId, preset.upstreamModelId, formatProviderLabel(preset.provider)].some(
    (text) => text.toLowerCase().includes(q),
  );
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
  const base = baseId.trim();
  if (!base) return '';
  const taken = new Set(existing.map((m) => m.modelId.toLowerCase()));
  const first = `${base}-pilot`.slice(0, 64);
  if (!taken.has(first.toLowerCase())) return first;
  let suffix = 2;
  while (taken.has(`${base}-pilot-${suffix}`.slice(0, 64).toLowerCase()) && suffix < 100) suffix += 1;
  return `${base}-pilot-${suffix}`.slice(0, 64);
}

export function formatCountdown(remainingSec: number): string {
  const safe = Math.max(0, Math.floor(remainingSec));
  return `${Math.floor(safe / 60)}m ${String(safe % 60).padStart(2, '0')}s`;
}

/** A price as typed, or 0 while it is not a number. */
export const priceOf = (text: string) => Math.max(0, Number(text) || 0);

/** What is wrong with step 2, or null. */
export function connectionProblem(
  form: WizardForm,
  existing: readonly ModelCatalogEntry[],
  credential: ProviderCredential | null,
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
  ];
  for (const [label, value] of fields) {
    if (value && containsEnvInterpolation(value)) {
      return `${label} cannot contain a variable such as os.environ/ or \${...}. Enter the value itself.`;
    }
  }

  if (form.sourceChoice !== 'external_provider_key') {
    const project = form.vertexProject.trim();
    if (project && !GCP_PROJECT_ID_REGEX.test(project)) {
      return 'That is not a valid Google Cloud project ID. It uses lowercase letters, digits and hyphens.';
    }
  }
  if (form.sourceChoice === 'vertex_model_garden_maas') {
    return form.upstreamModelId.trim() ? null : 'Pick a model above, or enter the model ID that Vertex AI uses.';
  }
  if (form.sourceChoice === 'vertex_dedicated_endpoint') {
    return form.vertexEndpointId.trim() ? null : 'Pick an endpoint, or enter its ID.';
  }

  if (!form.credentialId.trim()) return 'Choose a provider key, or add one with "Add a key".';
  if (!form.upstreamModelId.trim()) return 'Enter the model ID that the provider uses.';
  const effectiveBase = form.apiBase.trim() || credential?.apiBase || '';
  if ((form.provider === 'azure_openai' || form.provider === 'custom_openai') && !effectiveBase) {
    return `${formatProviderLabel(form.provider)} needs an API address that starts with https://.`;
  }
  if (form.apiBase.trim() && !isSafeHttpsIssuerUrl(form.apiBase.trim())) {
    return 'The API address must be a public https:// address. Local and private network addresses are not allowed.';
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
}: {
  storageMode: ProviderCredentialStorageMode;
  secretRef: string;
  apiKey: string;
  apiBase: string;
  keysAllowed: boolean;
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
  if (apiBase && !isSafeHttpsIssuerUrl(apiBase)) return 'The API address must be a public https:// address.';
  return null;
}
