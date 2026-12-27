import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DeepDiveGovernanceRequestEnvelopeSchema,
  GatewaySimulateRequestSchema,
  ModelArmorTemplateInspectionResponseSchema,
  compareModelsNewestFirst,
  extractModelVersionSignature,
  getRoleCapabilities,
  sortCatalogModels,
  sortModelGardenPresets,
  type DeepDiveGovernanceResponse,
  type GatewaySimulateRequest,
  type ModelArmorFilterState,
  type ModelArmorTemplateInspectionResponse,
  type ModelArmorTemplateOption,
  type ModelCatalogEntry,
  type ModelGardenPreset,
} from '../index.js';

function makePreset(
  overrides: Partial<ModelGardenPreset> & { modelId: string; displayName: string },
): ModelGardenPreset {
  return {
    provider: 'google',
    publisher: 'google',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: `vertex_ai/${overrides.modelId}`,
    defaultLocation: 'global',
    inputUsdPer1m: 2,
    outputUsdPer1m: 10,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 10,
    longContextThreshold: 200_000,
    longContextMultiplier: 1,
    description: `${overrides.displayName} description`,
    launchStage: 'GA',
    gcpEnablementStatus: 'ready_1p',
    ...overrides,
  };
}

function makeCatalogModel(
  overrides: Partial<ModelCatalogEntry> & { modelId: string; displayName: string },
): ModelCatalogEntry {
  return {
    provider: 'google',
    publisherId: 'google',
    tier: 'pro',
    enabled: true,
    lifecycleStatus: 'active',
    inputUsdPer1m: 2,
    outputUsdPer1m: 10,
    cachedInputUsdPer1m: 0.2,
    thinkingOutputUsdPer1m: 10,
    longContextThreshold: 200_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    ...overrides,
  };
}

describe('extractModelVersionSignature', () => {
  it('dynamically resolves codename slugs via MODEL_ALIAS_MAP reverse index without affecting explicit versions', () => {
    const helium = extractModelVersionSignature('gemini-helium');
    assert.equal(helium.generation, 4);
    assert.equal(helium.resolvedViaAlias, true);

    const heliumWithPath = extractModelVersionSignature(
      'projects/demo/locations/global/publishers/google/models/gemini-helium',
    );
    assert.equal(heliumWithPath.generation, 4);
    assert.equal(heliumWithPath.resolvedViaAlias, true);

    const heliumMaas = extractModelVersionSignature('vertex_ai/google/gemini-helium-maas');
    assert.equal(heliumMaas.generation, 4);
    assert.equal(heliumMaas.resolvedViaAlias, true);

    // Explicit legacy versions keep their own version even if MODEL_ALIAS_MAP maps them forward to Gemini 4
    const gemini38 = extractModelVersionSignature('gemini-3.8-flash');
    assert.equal(gemini38.generation, 3.8);
    assert.equal(gemini38.resolvedViaAlias, false);

    const gemini25 = extractModelVersionSignature('gemini-2.5-pro');
    assert.equal(gemini25.generation, 2.5);
    assert.equal(gemini25.resolvedViaAlias, false);

    const gemini4 = extractModelVersionSignature('gemini-4-argon');
    assert.equal(gemini4.generation, 4);
    assert.equal(gemini4.resolvedViaAlias, false);
  });

  it('parses decimal float generations across all major naming schemes and special families', () => {
    // xAI Grok decimal floats: 4.20 = 4.2 < 4.3 < 4.6 < 4.7
    assert.equal(extractModelVersionSignature('grok-4.20-reasoning').generation, 4.2);
    assert.equal(extractModelVersionSignature('grok-4-20-non-reasoning-maas').generation, 4.2);
    assert.equal(extractModelVersionSignature('grok-4.3').generation, 4.3);
    assert.equal(extractModelVersionSignature('grok-4.6').generation, 4.6);
    assert.equal(extractModelVersionSignature('grok-4.7').generation, 4.7);
    assert.ok(
      extractModelVersionSignature('grok-4.20').generation <
        extractModelVersionSignature('grok-4.3').generation,
    );

    // Anthropic Claude hyphenated major-minor
    assert.equal(extractModelVersionSignature('claude-opus-5-6').generation, 5.6);
    assert.equal(extractModelVersionSignature('claude-opus-4-8').generation, 4.8);
    assert.equal(extractModelVersionSignature('claude-haiku-4-5').generation, 4.5);
    assert.equal(extractModelVersionSignature('claude-3-7-sonnet').generation, 3.7);

    // OpenAI specials and DeepSeek r1 / v4.1
    assert.equal(extractModelVersionSignature('o4').generation, 4.05);
    assert.equal(extractModelVersionSignature('o4-mini').generation, 4.05);
    assert.equal(extractModelVersionSignature('o3').generation, 3.05);
    assert.equal(extractModelVersionSignature('gpt-4o').generation, 4.02);
    assert.equal(extractModelVersionSignature('gpt-4o-mini').generation, 4.02);
    assert.equal(extractModelVersionSignature('r1').generation, 1);
    assert.equal(extractModelVersionSignature('deepseek-r1-maas').generation, 1);
    assert.equal(extractModelVersionSignature('deepseek-v4.1-maas').generation, 4.1);
    assert.equal(extractModelVersionSignature('glm-5.2-maas').generation, 5.2);
    assert.equal(extractModelVersionSignature('muse-1.3-maas').generation, 1.3);
    assert.equal(extractModelVersionSignature('muse-1.0-maas').generation, 1);
  });

  it('extracts and strips date tokens (YYYYMMDD, MM-YYYY, YYMM, MM-DD, MMDD) into dateScore', () => {
    const yyyymmdd = extractModelVersionSignature('claude-haiku-4-5@20251001');
    assert.equal(yyyymmdd.generation, 4.5);
    assert.equal(yyyymmdd.dateScore, 20251001);

    const viaVersionId = extractModelVersionSignature('claude-haiku-4-5', '20251001');
    assert.equal(viaVersionId.generation, 4.5);
    assert.equal(viaVersionId.dateScore, 20251001);

    const mmYyyy = extractModelVersionSignature('gemini-2.5-flash-05-2025');
    assert.equal(mmYyyy.generation, 2.5);
    assert.equal(mmYyyy.dateScore, 20250500);

    const yymm = extractModelVersionSignature('mistral-small-2503-maas');
    assert.equal(yymm.generation, 0);
    assert.equal(yymm.dateScore, 20250300);

    const mmDd = extractModelVersionSignature('gemini-2.5-flash-preview-04-17');
    assert.equal(mmDd.generation, 2.5);
    assert.equal(mmDd.dateScore, 417);

    const mmdd = extractModelVersionSignature('deepseek-r1-0528-maas');
    assert.equal(mmdd.generation, 1);
    assert.equal(mmdd.dateScore, 528);

    const isoDate = extractModelVersionSignature('gpt-4o-2024-11-20');
    assert.equal(isoDate.generation, 4.02);
    assert.equal(isoDate.dateScore, 20241120);
  });

  it('extracts numeric revisions and strips parameter/MoE tokens cleanly', () => {
    const rev002 = extractModelVersionSignature('gemini-1.5-pro-002');
    assert.equal(rev002.generation, 1.5);
    assert.equal(rev002.rev, 2);

    const revViaVersionId = extractModelVersionSignature('gemini-1.5-pro', '002');
    assert.equal(revViaVersionId.generation, 1.5);
    assert.equal(revViaVersionId.rev, 2);

    const trailingV2 = extractModelVersionSignature('claude-3-5-sonnet-v2@20241022');
    assert.equal(trailingV2.generation, 3.5);
    assert.equal(trailingV2.rev, 2);
    assert.equal(trailingV2.dateScore, 20241022);

    // Parameter and MoE tokens stripped before generation parsing
    assert.equal(
      extractModelVersionSignature('llama-4-maverick-17b-128e-instruct-maas').generation,
      4,
    );
    assert.equal(extractModelVersionSignature('llama-3.3-70b-instruct-maas').generation, 3.3);
    assert.equal(extractModelVersionSignature('llama-3.1-405b-instruct-maas').generation, 3.1);
    assert.equal(extractModelVersionSignature('gemma-4-26b-a4b-it').generation, 4);
    assert.equal(extractModelVersionSignature('gpt-oss-120b-maas').generation, 0);
    assert.equal(extractModelVersionSignature('mixtral-8x7b-instruct-maas').generation, 0);

    // Reasoning vs non-reasoning preference
    assert.equal(extractModelVersionSignature('grok-4.20-reasoning').reasoningRank, 1);
    assert.equal(extractModelVersionSignature('grok-4.20-non-reasoning').reasoningRank, -1);
    assert.equal(extractModelVersionSignature('grok-4.7').reasoningRank, 0);
  });
});

describe('sortModelGardenPresets — single-publisher newest-first ordering across all 8 publishers', () => {
  it('Google: Gemini 4 + Helium > Gemini 3.8 > Gemini 1.5 Pro 002 > 001', () => {
    const input = [
      makePreset({ modelId: 'gemini-1.5-pro-001', displayName: 'Gemini 1.5 Pro 001', tier: 'pro' }),
      makePreset({ modelId: 'gemini-1.5-pro-002', displayName: 'Gemini 1.5 Pro 002', tier: 'pro' }),
      makePreset({ modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', tier: 'flash' }),
      makePreset({ modelId: 'gemini-helium', displayName: 'Gemini Helium', tier: 'flash' }),
      makePreset({ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', tier: 'flash' }),
      makePreset({ modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon', tier: 'pro' }),
      makePreset({ modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon', tier: 'frontier' }),
    ];
    const sorted = sortModelGardenPresets(input, 'newest');
    assert.deepEqual(
      sorted.map((p) => p.modelId),
      [
        'gemini-4-argon',
        'gemini-4-neon',
        'gemini-4-hydrogen',
        'gemini-helium',
        'gemini-3.8-flash',
        'gemini-1.5-pro-002',
        'gemini-1.5-pro-001',
      ],
    );
    // Input array is never mutated
    assert.equal(input[0].modelId, 'gemini-1.5-pro-001');
  });

  it('Anthropic: Claude 5.6 > 4.8 > 4.5 > 3.7', () => {
    const input = [
      makePreset({
        modelId: 'claude-3-7-sonnet',
        displayName: 'Claude 3.7 Sonnet',
        provider: 'anthropic',
        publisher: 'anthropic',
        versionId: '20250219',
      }),
      makePreset({
        modelId: 'claude-haiku-4-5',
        displayName: 'Claude Haiku 4.5',
        provider: 'anthropic',
        publisher: 'anthropic',
        tier: 'flash_lite',
        versionId: '20251001',
      }),
      makePreset({
        modelId: 'claude-opus-4-8',
        displayName: 'Claude Opus 4.8',
        provider: 'anthropic',
        publisher: 'anthropic',
        tier: 'frontier',
      }),
      makePreset({
        modelId: 'claude-opus-5-6',
        displayName: 'Claude Opus 5.6',
        provider: 'anthropic',
        publisher: 'anthropic',
        tier: 'frontier',
      }),
    ];
    const sorted = sortModelGardenPresets(input, 'newest');
    assert.deepEqual(
      sorted.map((p) => p.modelId),
      ['claude-opus-5-6', 'claude-opus-4-8', 'claude-haiku-4-5', 'claude-3-7-sonnet'],
    );
  });

  it('xAI: Grok 4.7 > Grok 4.20 reasoning > Grok 4.20 non-reasoning', () => {
    const input = [
      makePreset({
        modelId: 'grok-4.20-non-reasoning-maas',
        displayName: 'Grok 4.20 Non-Reasoning',
        provider: 'xai',
        publisher: 'xai',
        tier: 'pro',
      }),
      makePreset({
        modelId: 'grok-4.20-reasoning-maas',
        displayName: 'Grok 4.20 Reasoning',
        provider: 'xai',
        publisher: 'xai',
        tier: 'pro',
      }),
      makePreset({
        modelId: 'grok-4.7-maas',
        displayName: 'Grok 4.7',
        provider: 'xai',
        publisher: 'xai',
        tier: 'pro',
      }),
    ];
    const sorted = sortModelGardenPresets(input, 'newest');
    assert.deepEqual(
      sorted.map((p) => p.modelId),
      ['grok-4.7-maas', 'grok-4.20-reasoning-maas', 'grok-4.20-non-reasoning-maas'],
    );
  });

  it('Meta: Llama 4 > Muse 1.3 > Muse 1.0', () => {
    const input = [
      makePreset({
        modelId: 'muse-1.0-maas',
        displayName: 'Muse 1.0',
        provider: 'meta',
        publisher: 'meta',
        tier: 'pro',
      }),
      makePreset({
        modelId: 'muse-1.3-maas',
        displayName: 'Muse 1.3',
        provider: 'meta',
        publisher: 'meta',
        tier: 'pro',
      }),
      makePreset({
        modelId: 'llama-4-maverick-17b-128e-instruct-maas',
        displayName: 'Llama 4 Maverick 17B 128E Instruct',
        provider: 'meta',
        publisher: 'meta',
        tier: 'pro',
      }),
    ];
    const sorted = sortModelGardenPresets(input, 'newest');
    assert.deepEqual(
      sorted.map((p) => p.modelId),
      ['llama-4-maverick-17b-128e-instruct-maas', 'muse-1.3-maas', 'muse-1.0-maas'],
    );
  });

  it('Mistral: Mistral Medium 3 > Codestral 2 > Mistral Small 2503 > Mistral Large 2411', () => {
    const input = [
      makePreset({
        modelId: 'mistral-large-2411-maas',
        displayName: 'Mistral Large 2411',
        provider: 'mistral',
        publisher: 'mistralai',
        tier: 'frontier',
      }),
      makePreset({
        modelId: 'mistral-small-2503-maas',
        displayName: 'Mistral Small 2503',
        provider: 'mistral',
        publisher: 'mistralai',
        tier: 'flash',
      }),
      makePreset({
        modelId: 'codestral-2-maas',
        displayName: 'Codestral 2',
        provider: 'mistral',
        publisher: 'mistralai',
        tier: 'pro',
      }),
      makePreset({
        modelId: 'mistral-medium-3-maas',
        displayName: 'Mistral Medium 3',
        provider: 'mistral',
        publisher: 'mistralai',
        tier: 'pro',
      }),
    ];
    const sorted = sortModelGardenPresets(input, 'newest');
    assert.deepEqual(
      sorted.map((p) => p.modelId),
      [
        'mistral-medium-3-maas',
        'codestral-2-maas',
        'mistral-small-2503-maas',
        'mistral-large-2411-maas',
      ],
    );
  });

  it('DeepSeek, OpenAI, and Z.ai newest-first ordering', () => {
    const deepseek = sortModelGardenPresets(
      [
        makePreset({
          modelId: 'deepseek-r1-maas',
          displayName: 'DeepSeek R1',
          provider: 'deepseek',
          publisher: 'deepseek-ai',
        }),
        makePreset({
          modelId: 'deepseek-r1-0528-maas',
          displayName: 'DeepSeek R1 0528',
          provider: 'deepseek',
          publisher: 'deepseek-ai',
        }),
        makePreset({
          modelId: 'deepseek-v3.2-maas',
          displayName: 'DeepSeek V3.2',
          provider: 'deepseek',
          publisher: 'deepseek-ai',
        }),
        makePreset({
          modelId: 'deepseek-v4.1-maas',
          displayName: 'DeepSeek V4.1',
          provider: 'deepseek',
          publisher: 'deepseek-ai',
        }),
      ],
      'newest',
    );
    assert.deepEqual(
      deepseek.map((p) => p.modelId),
      ['deepseek-v4.1-maas', 'deepseek-v3.2-maas', 'deepseek-r1-0528-maas', 'deepseek-r1-maas'],
    );

    const openai = sortModelGardenPresets(
      [
        makePreset({
          modelId: 'gpt-oss-20b-maas',
          displayName: 'GPT OSS 20B',
          provider: 'openai',
          publisher: 'openai',
          tier: 'flash',
        }),
        makePreset({
          modelId: 'gpt-oss-120b-maas',
          displayName: 'GPT OSS 120B',
          provider: 'openai',
          publisher: 'openai',
          tier: 'pro',
        }),
      ],
      'newest',
    );
    assert.deepEqual(
      openai.map((p) => p.modelId),
      ['gpt-oss-120b-maas', 'gpt-oss-20b-maas'],
    );

    const zai = sortModelGardenPresets(
      [
        makePreset({
          modelId: 'glm-4.5-air-maas',
          displayName: 'GLM 4.5 Air',
          provider: 'zai',
          publisher: 'zai-org',
          tier: 'flash',
        }),
        makePreset({
          modelId: 'glm-5.2-maas',
          displayName: 'GLM 5.2',
          provider: 'zai',
          publisher: 'zai-org',
          tier: 'pro',
        }),
      ],
      'newest',
    );
    assert.deepEqual(
      zai.map((p) => p.modelId),
      ['glm-5.2-maas', 'glm-4.5-air-maas'],
    );
  });
});

describe('sortModelGardenPresets — cross-publisher genRankInPublisher & all sort modes', () => {
  const crossPublisherFixtures: ModelGardenPreset[] = [
    // Raw Vertex AI puts legacy gemini-1.5-pro-002 first
    makePreset({
      modelId: 'gemini-1.5-pro-002',
      displayName: 'Gemini 1.5 Pro 002',
      provider: 'google',
      publisher: 'google',
      tier: 'pro',
      inputUsdPer1m: 1.25,
      outputUsdPer1m: 5,
    }),
    makePreset({
      modelId: 'gemini-3.8-flash',
      displayName: 'Gemini 3.8 Flash',
      provider: 'google',
      publisher: 'google',
      tier: 'flash',
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 2,
    }),
    makePreset({
      modelId: 'gemini-4-argon',
      displayName: 'Gemini 4 Argon',
      provider: 'google',
      publisher: 'google',
      tier: 'frontier',
      inputUsdPer1m: 4,
      outputUsdPer1m: 20,
    }),
    makePreset({
      modelId: 'gemini-helium',
      displayName: 'Gemini Helium',
      provider: 'google',
      publisher: 'google',
      tier: 'flash',
      inputUsdPer1m: 1.5,
      outputUsdPer1m: 7.5,
    }),
    makePreset({
      modelId: 'gemma-4-26b-a4b-it',
      displayName: 'Gemma 4 26B A4B IT',
      provider: 'google',
      publisher: 'google',
      tier: 'flash_lite',
      launchStage: 'PUBLIC_PREVIEW',
      inputUsdPer1m: 0.2,
      outputUsdPer1m: 0.6,
    }),
    // Anthropic (3 models)
    makePreset({
      modelId: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      provider: 'anthropic',
      publisher: 'anthropic',
      tier: 'flash_lite',
      gcpEnablementStatus: 'needs_data_sharing',
      inputUsdPer1m: 0.1,
      outputUsdPer1m: 0.5,
    }),
    makePreset({
      modelId: 'claude-opus-4-8',
      displayName: 'Claude Opus 4.8',
      provider: 'anthropic',
      publisher: 'anthropic',
      tier: 'frontier',
      gcpEnablementStatus: 'needs_data_sharing',
      inputUsdPer1m: 5,
      outputUsdPer1m: 25,
    }),
    makePreset({
      modelId: 'claude-opus-5-6',
      displayName: 'Claude Opus 5.6',
      provider: 'anthropic',
      publisher: 'anthropic',
      tier: 'frontier',
      gcpEnablementStatus: 'enabled',
      inputUsdPer1m: 4,
      outputUsdPer1m: 20,
    }),
    // Meta (3 models)
    makePreset({
      modelId: 'muse-1.0-maas',
      displayName: 'Muse 1.0',
      provider: 'meta',
      publisher: 'meta',
      tier: 'flash',
      gcpEnablementStatus: 'needs_eula',
    }),
    makePreset({
      modelId: 'muse-1.3-maas',
      displayName: 'Muse 1.3',
      provider: 'meta',
      publisher: 'meta',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    makePreset({
      modelId: 'llama-4-maverick-17b-128e-instruct-maas',
      displayName: 'Llama 4 Maverick',
      provider: 'meta',
      publisher: 'meta',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    // xAI (3 models)
    makePreset({
      modelId: 'grok-4.20-non-reasoning-maas',
      displayName: 'Grok 4.20 Non-Reasoning',
      provider: 'xai',
      publisher: 'xai',
      tier: 'pro',
      gcpEnablementStatus: 'needs_partner_service',
    }),
    makePreset({
      modelId: 'grok-4.20-reasoning-maas',
      displayName: 'Grok 4.20 Reasoning',
      provider: 'xai',
      publisher: 'xai',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    makePreset({
      modelId: 'grok-4.7-maas',
      displayName: 'Grok 4.7',
      provider: 'xai',
      publisher: 'xai',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    // Mistral (3 models)
    makePreset({
      modelId: 'mistral-small-2503-maas',
      displayName: 'Mistral Small 2503',
      provider: 'mistral',
      publisher: 'mistralai',
      tier: 'flash',
      gcpEnablementStatus: 'enabled',
    }),
    makePreset({
      modelId: 'codestral-2-maas',
      displayName: 'Codestral 2',
      provider: 'mistral',
      publisher: 'mistralai',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    makePreset({
      modelId: 'mistral-medium-3-maas',
      displayName: 'Mistral Medium 3',
      provider: 'mistral',
      publisher: 'mistralai',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    // DeepSeek (2 models)
    makePreset({
      modelId: 'deepseek-r1-0528-maas',
      displayName: 'DeepSeek R1 0528',
      provider: 'deepseek',
      publisher: 'deepseek-ai',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    makePreset({
      modelId: 'deepseek-v4.1-maas',
      displayName: 'DeepSeek V4.1',
      provider: 'deepseek',
      publisher: 'deepseek-ai',
      tier: 'frontier',
      gcpEnablementStatus: 'enabled',
    }),
    // OpenAI (1 model)
    makePreset({
      modelId: 'gpt-oss-120b-maas',
      displayName: 'GPT OSS 120B',
      provider: 'openai',
      publisher: 'openai',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    // Z.ai (2 models)
    makePreset({
      modelId: 'glm-4.7-maas',
      displayName: 'GLM 4.7',
      provider: 'zai',
      publisher: 'zai-org',
      tier: 'pro',
      gcpEnablementStatus: 'enabled',
    }),
    makePreset({
      modelId: 'glm-5.2-maas',
      displayName: 'GLM 5.2',
      provider: 'zai',
      publisher: 'zai-org',
      tier: 'frontier',
      gcpEnablementStatus: 'enabled',
    }),
  ];

  it('surfaces every publisher flagship (rank 0) before any publisher 2nd-newest generation (rank 1+)', () => {
    const sorted = sortModelGardenPresets(crossPublisherFixtures, 'newest');
    const ids = sorted.map((p) => p.modelId);

    // Top 10 rows MUST be all 10 rank-0 flagship models across all 8 publishers:
    // Google (3: Argon GA, Helium GA, Gemma 4 PUBLIC_PREVIEW)
    // -> 3-model publishers alphabetically: anthropic, meta, mistralai, xai
    // -> 2-model publishers alphabetically: deepseek-ai, zai-org
    // -> 1-model publisher: openai
    assert.deepEqual(ids.slice(0, 10), [
      'gemini-4-argon',
      'gemini-helium',
      'gemma-4-26b-a4b-it',
      'claude-opus-5-6',
      'llama-4-maverick-17b-128e-instruct-maas',
      'mistral-medium-3-maas',
      'grok-4.7-maas',
      'deepseek-v4.1-maas',
      'glm-5.2-maas',
      'gpt-oss-120b-maas',
    ]);

    // Rank 1 models come next, with Grok 4.20 reasoning before Grok 4.20 non-reasoning
    const rank1Slice = ids.slice(10, 18);
    assert.deepEqual(rank1Slice, [
      'gemini-3.8-flash',
      'claude-opus-4-8',
      'muse-1.3-maas',
      'codestral-2-maas',
      'grok-4.20-reasoning-maas',
      'grok-4.20-non-reasoning-maas',
      'deepseek-r1-0528-maas',
      'glm-4.7-maas',
    ]);

    // Rank 2 legacy models (including Gemini 1.5 Pro 002) sink to the bottom
    assert.deepEqual(ids.slice(18), [
      'gemini-1.5-pro-002',
      'claude-haiku-4-5',
      'muse-1.0-maas',
      'mistral-small-2503-maas',
    ]);
  });

  it('supports active, lowest_cost, and name sort modes accurately', () => {
    const activeIds = new Set(['claude-haiku-4-5', 'gemini-helium']);
    const byActive = sortModelGardenPresets(crossPublisherFixtures, 'active', {
      isActiveInCatalog: activeIds,
    });
    // Active models come first (ordered by newest rank within active)
    assert.deepEqual(
      byActive.slice(0, 2).map((p) => p.modelId),
      ['gemini-helium', 'claude-haiku-4-5'],
    );
    // Models requiring GCP enablement (needs_data_sharing / needs_eula / needs_partner_service) sink to bottom
    const tail3 = byActive.slice(-3).map((p) => p.modelId);
    assert.equal(tail3.includes('claude-opus-4-8'), true);
    assert.equal(tail3.includes('muse-1.0-maas'), true);
    assert.equal(tail3.includes('grok-4.20-non-reasoning-maas'), true);

    // Lowest cost: outputUsdPer1m ASC, then inputUsdPer1m ASC
    const byCost = sortModelGardenPresets(crossPublisherFixtures, 'lowest_cost');
    assert.equal(byCost[0].modelId, 'claude-haiku-4-5'); // $0.50 out
    assert.equal(byCost[1].modelId, 'gemma-4-26b-a4b-it'); // $0.60 out
    assert.equal(byCost[2].modelId, 'gemini-3.8-flash'); // $2.00 out

    // Name: numeric localeCompare
    const numericNames = sortModelGardenPresets(
      [
        makePreset({ modelId: 'gemma-4-27b-it', displayName: 'Gemma 4 27B IT' }),
        makePreset({ modelId: 'gemma-4-4b-it', displayName: 'Gemma 4 4B IT' }),
        makePreset({ modelId: 'gemma-4-12b-it', displayName: 'Gemma 4 12B IT' }),
      ],
      'name',
    );
    assert.deepEqual(
      numericNames.map((p) => p.modelId),
      ['gemma-4-4b-it', 'gemma-4-12b-it', 'gemma-4-27b-it'],
    );
  });
});

describe('sortCatalogModels & compareModelsNewestFirst', () => {
  it('fixes Day-0 alphabetical tie-breaking by ranking active newest models first when spend is 0', () => {
    const models: ModelCatalogEntry[] = [
      makeCatalogModel({
        modelId: 'claude-3-7-sonnet',
        displayName: 'Claude 3.7 Sonnet',
        provider: 'anthropic',
        publisherId: 'anthropic',
        tier: 'pro',
        outputUsdPer1m: 15,
      }),
      makeCatalogModel({
        modelId: 'gemini-1.5-pro-002',
        displayName: 'Gemini 1.5 Pro 002',
        provider: 'google',
        publisherId: 'google',
        tier: 'pro',
        outputUsdPer1m: 5,
      }),
      makeCatalogModel({
        modelId: 'gemini-4-argon',
        displayName: 'Gemini 4 Argon',
        provider: 'google',
        publisherId: 'google',
        tier: 'frontier',
        outputUsdPer1m: 20,
      }),
      makeCatalogModel({
        modelId: 'claude-opus-5-6',
        displayName: 'Claude Opus 5.6',
        provider: 'anthropic',
        publisherId: 'anthropic',
        tier: 'frontier',
        outputUsdPer1m: 20,
      }),
      makeCatalogModel({
        modelId: 'gemini-4-draft',
        displayName: 'Gemini 4 Draft',
        provider: 'google',
        publisherId: 'google',
        tier: 'frontier',
        lifecycleStatus: 'draft',
        enabled: true,
      }),
    ];

    // Day-0 (no spend): active newest first (Google rank 0 -> Anthropic rank 0 -> rank 1 -> drafts)
    const day0 = sortCatalogModels(models, undefined, 'spend');
    assert.deepEqual(
      day0.map((m) => m.modelId),
      [
        'gemini-4-argon',
        'claude-opus-5-6',
        'gemini-1.5-pro-002',
        'claude-3-7-sonnet',
        'gemini-4-draft',
      ],
    );

    // With spend map: spend DESC wins first
    const spendMap = new Map<string, number>([
      ['claude-3-7-sonnet', 120.5],
      ['gemini-1.5-pro-002', 42],
    ]);
    const withSpend = sortCatalogModels(models, spendMap, 'spend');
    assert.equal(withSpend[0].modelId, 'claude-3-7-sonnet');
    assert.equal(withSpend[1].modelId, 'gemini-1.5-pro-002');
    assert.equal(withSpend[2].modelId, 'gemini-4-argon');

    // Also accepts Map<string, { spendUsd: number }> directly from ModelCatalog usage map
    const usageObjMap = new Map<string, { spendUsd: number }>([
      ['claude-opus-5-6', { spendUsd: 300 }],
    ]);
    const withUsageObj = sortCatalogModels(models, usageObjMap, 'spend');
    assert.equal(withUsageObj[0].modelId, 'claude-opus-5-6');
  });

  it('compareModelsNewestFirst provides deterministic newest-first tie-breaking for routing tables', () => {
    const items = [
      { modelId: 'gemini-1.5-pro-002', displayName: 'Gemini 1.5 Pro 002', provider: 'google', tier: 'pro' },
      { modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', provider: 'google', tier: 'flash' },
      { modelId: 'gemini-helium', displayName: 'Gemini Helium', provider: 'google', tier: 'flash' },
      { modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon', provider: 'google', tier: 'pro' },
    ];
    const sorted = [...items].sort(compareModelsNewestFirst);
    assert.deepEqual(
      sorted.map((m) => m.modelId),
      ['gemini-4-neon', 'gemini-helium', 'gemini-3.8-flash', 'gemini-1.5-pro-002'],
    );
  });
});

describe('Model Armor inspection, requestEnvelope, simulator tools, and auditor RBAC contracts', () => {
  it('validates ModelArmorTemplateInspectionResponse across live and graceful fallback states', () => {
    const filterState: ModelArmorFilterState = {
      piAndJailbreak: { enabled: true, confidenceLevel: 'LOW_AND_ABOVE' },
      sdp: {
        mode: 'inline_mask',
        inspectTemplate: 'projects/demo/locations/us-central1/inspectTemplates/pii',
        deidentifyTemplate: 'projects/demo/locations/us-central1/deidentifyTemplates/mask',
        infoTypes: ['EMAIL_ADDRESS', 'CREDIT_CARD_NUMBER'],
        infoTypesSource: 'dlp_api',
      },
      raiFilters: [
        { category: 'HATE_SPEECH', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
        { category: 'DANGEROUS', threshold: 'LOW_AND_ABOVE', enabled: true },
      ],
      maliciousUris: { enabled: true, regionSupported: true },
      csam: { enabled: true },
    };
    const templateOpt: ModelArmorTemplateOption = {
      templateId: 'agy-enterprise-sdp-template',
      location: 'asia-southeast1',
      resourceName: 'projects/demo/locations/asia-southeast1/templates/agy-enterprise-sdp-template',
      displayName: 'agy-enterprise-sdp-template',
    };
    const livePayload: ModelArmorTemplateInspectionResponse = {
      status: 'live',
      templateId: 'agy-enterprise-sdp-template',
      location: 'asia-southeast1',
      latencyMs: 42,
      checkedAt: '2026-12-27T08:00:00.000Z',
      ...filterState,
      availableTemplates: [templateOpt],
    };
    const parsedLive = ModelArmorTemplateInspectionResponseSchema.parse(livePayload);
    assert.equal(parsedLive.status, 'live');
    assert.equal(parsedLive.sdp.mode, 'inline_mask');
    assert.equal(parsedLive.availableTemplates?.length, 1);

    const localPayload: ModelArmorTemplateInspectionResponse = {
      status: 'local_dev',
      templateId: null,
      location: null,
      latencyMs: null,
      checkedAt: '2026-12-27T08:00:00.000Z',
      piAndJailbreak: { enabled: false, confidenceLevel: null },
      sdp: {
        mode: 'disabled',
        inspectTemplate: null,
        deidentifyTemplate: null,
        infoTypes: [],
        infoTypesSource: 'none',
      },
      raiFilters: [],
      maliciousUris: { enabled: false, regionSupported: false },
      csam: { enabled: false },
      note: 'Local dev mode without GCP credentials.',
    };
    assert.equal(ModelArmorTemplateInspectionResponseSchema.parse(localPayload).status, 'local_dev');
  });

  it('validates DeepDiveGovernanceResponse.summary.requestEnvelope and GatewaySimulateRequest tools', () => {
    const envelope = DeepDiveGovernanceRequestEnvelopeSchema.parse({
      p50InputTokens: 4_200,
      p95InputTokens: 64_000,
      maxInputTokens: 180_000,
      p95RequestUsd: 0.42,
      maxRequestUsd: 2.15,
      p95SchemaEstTokens: 8_500,
      peakRpm: 24,
      peakTpm: 195_000,
    });
    const summaryCheck: DeepDiveGovernanceResponse['summary'] = {
      totalRequests: 100,
      allowCount: 95,
      downgradeCount: 3,
      blockCount: 2,
      errorCount: 0,
      downgradeRatePct: 3,
      blockRatePct: 2,
      estimatedDowngradeSavingsUsd: 1.2,
      longContextRequests: 4,
      longContextSurchargeUsd: 0.5,
      requestEnvelope: envelope,
    };
    assert.equal(summaryCheck.requestEnvelope?.p95InputTokens, 64_000);

    const simInput: GatewaySimulateRequest = {
      userId: 'usr-1',
      modelId: 'gemini-4-neon',
      prompt: 'Check prompt protection',
      maxOutputTokens: 256,
      declaredTools: [
        { name: 'run_command', mcpServer: 'local-shell' },
        { name: 'read_file', mcpServer: '' },
      ],
    };
    const parsedSim = GatewaySimulateRequestSchema.parse(simInput);
    assert.equal(parsedSim.maxOutputTokens, 256);
    assert.deepEqual(parsedSim.declaredTools, [
      { name: 'run_command', mcpServer: 'local-shell' },
      { name: 'read_file', mcpServer: undefined },
    ]);
  });

  it('enables self-scoped simulator access for security_auditor while keeping finops_viewer and developer false', () => {
    assert.equal(getRoleCapabilities('security_auditor').canUseGatewaySimulator, true);
    assert.equal(getRoleCapabilities('org_admin').canUseGatewaySimulator, true);
    assert.equal(getRoleCapabilities('bu_admin').canUseGatewaySimulator, true);
    assert.equal(getRoleCapabilities('team_manager').canUseGatewaySimulator, true);
    assert.equal(getRoleCapabilities('finops_viewer').canUseGatewaySimulator, false);
    assert.equal(getRoleCapabilities('developer').canUseGatewaySimulator, false);
  });
});
