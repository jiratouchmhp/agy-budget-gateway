import { describe, expect, it } from 'vitest';
import type { ModelCatalogEntry, ProviderCredential } from '@agy/shared';
import {
  EXTERNAL_PROVIDERS,
  PRESET_FAMILIES,
  VERTEX_DEDICATED_REGIONS,
  VERTEX_MAAS_PROVIDERS,
  VERTEX_MAAS_REGIONS,
  emptyForm,
} from './wizard/constants';
import {
  connectionProblem,
  hashSecretFull,
  isCredentialSelectable,
  normalizeDedicatedEndpointDns,
  parseExtraHeaders,
} from './wizard/logic';
import { fingerprintOf } from './wizard/useModelCheck';
import {
  connectionHealthOf,
  matchesStatus,
  needsVerificationBeforeEnable,
} from './catalog/modelText';
import { EXTERNAL_PROVIDER_OPTIONS, validateApiBaseClient } from './keys/keyRules';

function makeModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
    tier: 'flash',
    enabled: true,
    inputUsdPer1m: 0.5,
    outputUsdPer1m: 2.0,
    cachedInputUsdPer1m: 0.05,
    thinkingOutputUsdPer1m: 2.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    lifecycleStatus: 'active',
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    ...overrides,
  };
}

function makeCredential(overrides: Partial<ProviderCredential> = {}): ProviderCredential {
  return {
    credentialId: 'cred-1',
    name: 'OpenAI Prod',
    provider: 'openai',
    storageMode: 'gcp_secret_manager',
    secretManagerRef: 'projects/demo-proj/secrets/agy-ext-openai-prod/versions/latest',
    maskedKeyPreview: null,
    keyFingerprintSha256: null,
    litellmCredentialName: null,
    apiBase: null,
    apiVersion: null,
    status: 'verified',
    lastTestedAt: '2026-12-01T00:00:00Z',
    lastTestStatus: 'passed',
    lastTestMessage: 'OK',
    rotatedAt: null,
    expiresAt: null,
    createdBy: 'admin@example.com',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('Wizard provider coverage & regions', () => {
  it('includes all required external, Vertex MaaS, and preset family providers', () => {
    for (const p of ['google', 'aws_bedrock', 'groq', 'together', 'openrouter'] as const) {
      expect(EXTERNAL_PROVIDERS).toContain(p);
      expect(EXTERNAL_PROVIDER_OPTIONS).toContain(p);
    }
    expect(VERTEX_MAAS_PROVIDERS).toContain('qwen');
    expect(PRESET_FAMILIES.some((f) => f.key === 'xai')).toBe(true);
    expect(VERTEX_MAAS_REGIONS).toContain('global');
    expect(VERTEX_MAAS_REGIONS.length).toBeGreaterThan(20);
    expect(VERTEX_DEDICATED_REGIONS).not.toContain('global');
    expect(VERTEX_DEDICATED_REGIONS.length).toBeGreaterThan(20);
  });
});

describe('Wizard fingerprint & secret hashing', () => {
  it('invalidates fingerprint on middle-character edits to oneTimeKey', () => {
    const base = {
      ...emptyForm(),
      sourceChoice: 'external_provider_key' as const,
      provider: 'openai' as const,
      modelId: 'ext-gpt-4.1',
      upstreamModelId: 'gpt-4.1',
      credentialId: 'cred-1',
      oneTimeKey: 'sk-1234567890abcdef1234567890',
    };
    const mutatedMiddle = {
      ...base,
      oneTimeKey: 'sk-1234567890abcXef1234567890',
    };
    expect(hashSecretFull(base.oneTimeKey)).not.toBe(hashSecretFull(mutatedMiddle.oneTimeKey));
    expect(fingerprintOf(base)).not.toBe(fingerprintOf(mutatedMiddle));
  });

  it('scopes fingerprint to routing/auth fields and ignores non-routing metadata edits', () => {
    const base = {
      ...emptyForm(),
      modelId: 'gemini-custom',
      displayName: 'Original Name',
      upstreamModelId: 'vertex_ai/gemini-4-neon',
      inputUsd: '2.00',
      outputUsd: '10.00',
    };
    const metadataChanged = {
      ...base,
      displayName: 'Renamed Model',
      tier: 'frontier' as const,
      inputUsd: '5.00',
      outputUsd: '15.00',
      downgradeTarget: 'gemini-4-hydrogen',
    };
    expect(fingerprintOf(base)).toBe(fingerprintOf(metadataChanged));

    const routingChanged = {
      ...base,
      vertexLocation: 'us-central1',
    };
    expect(fingerprintOf(base)).not.toBe(fingerprintOf(routingChanged));
  });

  it('includes dedicated endpoint apiBase in fingerprint', () => {
    const epA = {
      ...emptyForm(),
      sourceChoice: 'vertex_dedicated_endpoint' as const,
      modelId: 'llama-ft',
      vertexLocation: 'us-central1',
      vertexEndpointId: '12345',
      apiBase: 'https://12345.us-central1-111.prediction.vertexai.goog',
    };
    const epB = {
      ...epA,
      apiBase: 'https://12345.us-central1-222.prediction.vertexai.goog',
    };
    expect(fingerprintOf(epA)).not.toBe(fingerprintOf(epB));
  });
});

describe('Wizard & key connection validation', () => {
  it('filters credentials strictly by provider, status, expiry, and storage mode', () => {
    const now = Date.parse('2026-12-24T00:00:00Z');
    const valid = makeCredential({ provider: 'openai', status: 'verified', expiresAt: '2027-01-01T00:00:00Z' });
    const wrongProvider = makeCredential({ provider: 'anthropic' });
    const disabled = makeCredential({ status: 'disabled' });
    const expired = makeCredential({ expiresAt: '2026-12-23T00:00:00Z' });
    const vault = makeCredential({ storageMode: 'litellm_encrypted_vault' });

    expect(isCredentialSelectable(valid, 'openai', false, now)).toBe(true);
    expect(isCredentialSelectable(wrongProvider, 'openai', true, now)).toBe(false);
    expect(isCredentialSelectable(disabled, 'openai', true, now)).toBe(false);
    expect(isCredentialSelectable(expired, 'openai', true, now)).toBe(false);
    expect(isCredentialSelectable(vault, 'openai', false, now)).toBe(false);
    expect(isCredentialSelectable(vault, 'openai', true, now)).toBe(true);
  });

  it('respects allowPrivateVpcEndpoints while unconditionally blocking metadata and loopback', () => {
    const form = {
      ...emptyForm(),
      sourceChoice: 'external_provider_key' as const,
      provider: 'custom_openai' as const,
      modelId: 'vllm-internal',
      displayName: 'Internal vLLM',
      upstreamModelId: 'meta-llama/Llama-4',
      apiBase: 'http://10.0.1.25:8000/v1',
      allowKeylessAuth: true,
    };

    expect(connectionProblem(form, [], null, { allowPrivateVpcEndpoints: false })).toMatch(/private vpc/i);
    expect(connectionProblem(form, [], null, { allowPrivateVpcEndpoints: true })).toBeNull();

    // Cloud metadata & loopback are ALWAYS blocked even when private VPC is enabled
    expect(
      connectionProblem({ ...form, apiBase: 'https://metadata.google.internal./v1' }, [], null, {
        allowPrivateVpcEndpoints: true,
      }),
    ).toBeTruthy();
    expect(
      connectionProblem({ ...form, apiBase: 'http://127.0.0.1:8000/v1' }, [], null, {
        allowPrivateVpcEndpoints: true,
      }),
    ).toBeTruthy();
    expect(
      validateApiBaseClient('http://169.254.169.254/latest', 'custom_openai', {
        allowPrivateVpcEndpoints: true,
      }),
    ).toBeTruthy();
  });

  it('rejects global location for dedicated endpoints and normalizes dedicated DNS', () => {
    expect(normalizeDedicatedEndpointDns('123.us-central1-99.prediction.vertexai.goog/')).toBe(
      'https://123.us-central1-99.prediction.vertexai.goog',
    );
    const badForm = {
      ...emptyForm(),
      sourceChoice: 'vertex_dedicated_endpoint' as const,
      modelId: 'ep-model',
      displayName: 'Dedicated Model',
      vertexEndpointId: '1234567890',
      vertexLocation: 'global',
    };
    expect(connectionProblem(badForm, [], null)).toMatch(/regional/i);
    expect(connectionProblem({ ...badForm, vertexLocation: 'us-central1' }, [], null)).toBeNull();
  });

  it('validates custom extra HTTP headers and blocks forbidden headers', () => {
    expect(parseExtraHeaders([{ key: 'X-Custom-Org', value: 'acme' }])).toEqual({
      headers: { 'X-Custom-Org': 'acme' },
      error: null,
    });
    expect(parseExtraHeaders([{ key: 'Host', value: 'evil.com' }]).error).toBeTruthy();
    expect(parseExtraHeaders([{ key: 'X-AGY-User', value: 'spoof' }]).error).toBeTruthy();
  });
});

describe('Catalog status filters and connection health gate', () => {
  it('includes enabled pilot and deprecated models in On filter and supports Failed & Drifted filters', () => {
    const active = makeModel({ modelId: 'a', lifecycleStatus: 'active', enabled: true });
    const pilot = makeModel({ modelId: 'p', lifecycleStatus: 'pilot', enabled: true });
    const deprecated = makeModel({ modelId: 'd', lifecycleStatus: 'deprecated', enabled: true });
    const draft = makeModel({ modelId: 'dr', lifecycleStatus: 'draft', enabled: false });
    const failed = makeModel({ modelId: 'f', lastLiveTestStatus: 'failed', enabled: true });
    const drifted = makeModel({ modelId: 'df', routeSyncStatus: 'drift_missing_in_gateway', enabled: true });

    expect(matchesStatus(active, 'on')).toBe(true);
    expect(matchesStatus(pilot, 'on')).toBe(true);
    expect(matchesStatus(deprecated, 'on')).toBe(true);
    expect(matchesStatus(draft, 'on')).toBe(false);

    expect(matchesStatus(failed, 'failed')).toBe(true);
    expect(matchesStatus(active, 'failed')).toBe(false);

    expect(matchesStatus(drifted, 'drifted')).toBe(true);
    expect(matchesStatus(active, 'drifted')).toBe(false);

    expect(connectionHealthOf(active).label).toBe('Connected');
    expect(connectionHealthOf(failed).label).toBe('Failed');
    expect(connectionHealthOf(drifted).label).toBe('Drifted');
    expect(connectionHealthOf(draft).label).toBe('Draft');

    expect(needsVerificationBeforeEnable(active)).toBe(false);
    expect(needsVerificationBeforeEnable(draft)).toBe(true);
    expect(needsVerificationBeforeEnable(failed)).toBe(true);
    expect(needsVerificationBeforeEnable(drifted)).toBe(true);
    expect(needsVerificationBeforeEnable(makeModel({ lastLiveTestStatus: null }))).toBe(true);
  });
});
