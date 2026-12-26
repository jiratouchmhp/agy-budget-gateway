import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BrokerAllowedModelEntrySchema,
  CreateModelCatalogInputSchema,
  DEFAULT_EXTENSION_PUBLISHER_ID,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_OPS_SETTINGS,
  EFFORT_LABELS,
  EFFORT_LEVELS,
  EFFORT_SUFFIX_RE,
  EffortLevelSchema,
  EffortLevelsOverrideSchema,
  ModelCatalogEntrySchema,
  OpsSettingsSchema,
  UpdateModelCatalogInputSchema,
  cleanBaseModelDisplayName,
  expandModelsWithEffortVariants,
  normalizeEffortLevels,
  pickDefaultEffortVariant,
  resolveModelEffortLevels,
  stripEffortSuffix,
  type BrokerAllowedModelEntry,
  type EffortLevel,
} from '../index.js';

describe('modelEffort constants & normalization', () => {
  it('exposes canonical effort levels, display labels, and suffix regex', () => {
    assert.deepEqual(EFFORT_LEVELS, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(EFFORT_LABELS, {
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'XHigh',
      max: 'Max',
    });

    assert.equal(EFFORT_SUFFIX_RE.test('gemini-4-neon-low'), true);
    assert.equal(EFFORT_SUFFIX_RE.test('gemini-4-neon-MEDIUM'), true);
    assert.equal(EFFORT_SUFFIX_RE.test('gemini-4-neon-high'), true);
    assert.equal(EFFORT_SUFFIX_RE.test('gemini-4-neon-xhigh'), true);
    assert.equal(EFFORT_SUFFIX_RE.test('claude-opus-5-5-max'), true);
    assert.equal(EFFORT_SUFFIX_RE.test('gemini-4-neon'), false);
    assert.equal(EFFORT_SUFFIX_RE.test('minimax-m1'), false);
  });

  it('normalizes effort level overrides in canonical ascending order and distinguishes null vs []', () => {
    assert.equal(normalizeEffortLevels(null), null);
    assert.equal(normalizeEffortLevels(undefined), null);
    assert.equal(normalizeEffortLevels('high'), null);
    assert.equal(normalizeEffortLevels({}), null);

    // Explicit empty array means Off / disabled
    assert.deepEqual(normalizeEffortLevels([]), []);

    // Canonical ascending order, trimmed, lowercased, deduplicated, invalid items dropped
    assert.deepEqual(
      normalizeEffortLevels(['MAX', ' low ', 'xhigh', 'low', 'invalid', 42, 'High', 'medium']),
      ['low', 'medium', 'high', 'xhigh', 'max'],
    );
    assert.deepEqual(normalizeEffortLevels(['high', 'low']), ['low', 'high']);
  });

  it('strips trailing effort suffixes cleanly via stripEffortSuffix', () => {
    assert.deepEqual(stripEffortSuffix('gemini-4-neon-xhigh'), {
      baseModelId: 'gemini-4-neon',
      effort: 'xhigh',
    });
    assert.deepEqual(stripEffortSuffix('claude-opus-6-MAX'), {
      baseModelId: 'claude-opus-6',
      effort: 'max',
    });
    assert.deepEqual(stripEffortSuffix('gemini-4-neon'), {
      baseModelId: 'gemini-4-neon',
      effort: null,
    });
  });
});

describe('cleanBaseModelDisplayName', () => {
  it('strips trailing descriptive and effort parentheticals cleanly', () => {
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Hydrogen (Workhorse)', 'gemini-4-hydrogen'),
      'Gemini 4 Hydrogen',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Neon (Balanced Pro)', 'gemini-4-neon'),
      'Gemini 4 Neon',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Carbon (Frontier Reasoning)', 'gemini-4-carbon'),
      'Gemini 4 Carbon',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Flash (Fast)', 'gemini-4-flash'),
      'Gemini 4 Flash',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 3.1 Pro (Preview)', 'gemini-3.1-pro'),
      'Gemini 3.1 Pro',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Neon (High)', 'gemini-4-neon'),
      'Gemini 4 Neon',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Neon (xhigh)', 'gemini-4-neon'),
      'Gemini 4 Neon',
    );
    assert.equal(
      cleanBaseModelDisplayName('Claude Opus 5.5 (Max)', 'claude-opus-5-5'),
      'Claude Opus 5.5',
    );
    assert.equal(
      cleanBaseModelDisplayName('Gemini 4 Neon (Balanced Pro) (High)', 'gemini-4-neon'),
      'Gemini 4 Neon',
    );
  });

  it('preserves meaningful non-descriptive parentheticals and falls back to modelId when blank', () => {
    assert.equal(
      cleanBaseModelDisplayName('Custom Model (EU-West)', 'custom-eu'),
      'Custom Model (EU-West)',
    );
    assert.equal(cleanBaseModelDisplayName(undefined, 'gemini-4-neon'), 'gemini-4-neon');
    assert.equal(cleanBaseModelDisplayName(null, 'gemini-4-neon'), 'gemini-4-neon');
    assert.equal(cleanBaseModelDisplayName('   ', 'gemini-4-neon'), 'gemini-4-neon');
  });
});

describe('resolveModelEffortLevels (zero-hardcode adaptive pattern engine)', () => {
  it('honors explicit admin overrides first (including [] to disable and custom subsets on lite models)', () => {
    assert.deepEqual(
      resolveModelEffortLevels({
        modelId: 'gemini-4-neon',
        provider: 'google',
        tier: 'pro',
        effortLevels: [],
      }),
      [],
    );
    assert.deepEqual(
      resolveModelEffortLevels({
        modelId: 'claude-haiku-5-5',
        provider: 'anthropic',
        tier: 'flash_lite',
        supportsThinking: false,
        effortLevels: ['high', 'low', 'high'],
      }),
      ['low', 'high'],
    );
  });

  it('never double-expands already effort-suffixed model IDs', () => {
    for (const id of [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'claude-opus-5-5-max',
      'gpt-6.2-sol-high',
    ]) {
      assert.deepEqual(
        resolveModelEffortLevels({ modelId: id, provider: 'google', tier: 'pro' }),
        [],
        `Expected ${id} not to double-expand`,
      );
    }
  });

  it('excludes non-reasoning, flash_lite, and utility/media models', () => {
    assert.deepEqual(
      resolveModelEffortLevels({
        modelId: 'gemini-4-neon',
        provider: 'google',
        tier: 'pro',
        supportsThinking: false,
      }),
      [],
    );
    assert.deepEqual(
      resolveModelEffortLevels({
        modelId: 'custom-fast-model',
        provider: 'google',
        tier: 'flash_lite',
      }),
      [],
    );

    const utilityModels = [
      { modelId: 'gemini-3.1-flash-lite', provider: 'google', tier: 'flash' },
      { modelId: 'claude-haiku-5-5', provider: 'anthropic', tier: 'flash' },
      { modelId: 'gpt-4o-mini', provider: 'openai', tier: 'flash' },
      { modelId: 'gpt-5-nano', provider: 'openai', tier: 'flash' },
      { modelId: 'text-embedding-005', provider: 'google', tier: 'pro' },
      { modelId: 'cohere-embed-v4', provider: 'custom_openai', tier: 'pro' },
      { modelId: 'imagen-3.0-generate', provider: 'google', tier: 'pro' },
      { modelId: 'dall-e-3', provider: 'openai', tier: 'pro' },
      { modelId: 'gpt-image-1', provider: 'openai', tier: 'pro' },
      { modelId: 'gemini-audio-preview', provider: 'google', tier: 'pro' },
      { modelId: 'tts-1-hd', provider: 'openai', tier: 'pro' },
      { modelId: 'whisper-1', provider: 'openai', tier: 'pro' },
      { modelId: 'omni-moderation-latest', provider: 'openai', tier: 'pro' },
      { modelId: 'bge-rerank-v2', provider: 'custom_openai', tier: 'pro' },
    ];
    for (const model of utilityModels) {
      assert.deepEqual(
        resolveModelEffortLevels(model),
        [],
        `Expected utility/non-reasoning model ${model.modelId} to resolve to []`,
      );
    }
  });

  it('applies adaptive provider and family rules to current and future models', () => {
    // Anthropic family -> low/medium/high/max
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'claude-sonnet-5-5', provider: 'anthropic', tier: 'pro' }),
      ['low', 'medium', 'high', 'max'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'claude-opus-6', provider: 'vertex_partner', tier: 'frontier' }),
      ['low', 'medium', 'high', 'max'],
    );

    // Google Gemini family: frontier non-(helium|neon|hydrogen) -> low/medium/high
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-4-carbon', provider: 'google', tier: 'frontier' }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-4-argon', provider: 'google', tier: 'frontier' }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-5-ultra', provider: 'google', tier: 'frontier' }),
      ['low', 'medium', 'high'],
    );

    // Google Gemini family: flash/pro/helium/neon/hydrogen -> low/medium/high/xhigh
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-4-hydrogen', provider: 'google', tier: 'flash' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-helium', provider: 'google', tier: 'flash' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-4-neon', provider: 'google', tier: 'pro' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-4-neon', provider: 'google', tier: 'frontier' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gemini-5-nova', provider: 'google', tier: 'pro' }),
      ['low', 'medium', 'high', 'xhigh'],
    );

    // OpenAI & xAI -> low/medium/high/xhigh
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gpt-6.2-sol', provider: 'openai', tier: 'pro' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'gpt-7-frontier', provider: 'azure_openai', tier: 'frontier' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'o3-pro', provider: 'openai', tier: 'frontier' }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'grok-4.7', provider: 'xai', tier: 'pro' }),
      ['low', 'medium', 'high', 'xhigh'],
    );

    // Other reasoning-capable / OpenWeight / custom models -> low/medium/high
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'deepseek-r1', provider: 'deepseek', tier: 'frontier' }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'qwq-32b', provider: 'qwen', tier: 'pro' }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'qwen3-235b-thinking', provider: 'qwen', tier: 'frontier' }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'custom-vllm-reasoner', provider: 'custom_openai' }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      resolveModelEffortLevels({
        modelId: 'minimax-m1',
        provider: 'minimax',
        supportsThinking: true,
      }),
      ['low', 'medium', 'high'],
    );

    // Unknown non-thinking custom models -> []
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'llama-3.3-70b', provider: 'meta', tier: 'pro' }),
      [],
    );
    assert.deepEqual(
      resolveModelEffortLevels({ modelId: 'provider1-chat', provider: 'custom_openai', tier: 'pro' }),
      [],
    );
  });
});

describe('pickDefaultEffortVariant', () => {
  it('picks medium for flash/workhorse, high for pro/frontier, else first level or bare baseId', () => {
    const fourLevels: EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];
    const threeLevels: EffortLevel[] = ['low', 'medium', 'high'];

    assert.equal(
      pickDefaultEffortVariant('gemini-4-hydrogen', fourLevels, 'flash'),
      'gemini-4-hydrogen-medium',
    );
    assert.equal(
      pickDefaultEffortVariant('gemini-4-hydrogen', fourLevels),
      'gemini-4-hydrogen-medium',
    );
    assert.equal(
      pickDefaultEffortVariant('gemini-4-neon', fourLevels, 'pro'),
      'gemini-4-neon-high',
    );
    assert.equal(
      pickDefaultEffortVariant('gemini-4-carbon', threeLevels, 'frontier'),
      'gemini-4-carbon-high',
    );
    assert.equal(
      pickDefaultEffortVariant('claude-opus-5-5', ['low', 'medium', 'high', 'max'], 'frontier'),
      'claude-opus-5-5-high',
    );

    // Falls back to first level when preferred level is absent
    assert.equal(
      pickDefaultEffortVariant('claude-sonnet-5-5', ['low', 'max'], 'pro'),
      'claude-sonnet-5-5-low',
    );
    assert.equal(
      pickDefaultEffortVariant('gemini-4-hydrogen', ['low', 'high'], 'flash'),
      'gemini-4-hydrogen-low',
    );

    // Fewer than 2 levels -> bare baseId (matches expandModelsWithEffortVariants)
    assert.equal(pickDefaultEffortVariant('claude-haiku-5-5', [], 'flash_lite'), 'claude-haiku-5-5');
    assert.equal(pickDefaultEffortVariant('custom-one-level', ['high'], 'pro'), 'custom-one-level');
  });
});

describe('expandModelsWithEffortVariants', () => {
  it('expands multi-effort models without emitting duplicate bare base IDs and preserves flat models', () => {
    const expanded = expandModelsWithEffortVariants([
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen (Workhorse)',
        provider: 'google',
        tier: 'flash',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (Balanced Pro)',
        provider: 'google',
        tier: 'pro',
        supportsThinking: true,
      },
      {
        modelId: 'claude-haiku-5-5',
        displayName: 'Claude Haiku 5.5',
        provider: 'anthropic',
        tier: 'flash_lite',
        supportsThinking: false,
      },
      {
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        provider: 'anthropic',
        tier: 'frontier',
        supportsThinking: true,
        supportsThoughtCirculation: true,
      },
      {
        modelId: 'gemini-4-argon',
        displayName: 'Gemini 4 Argon (Frontier Reasoning)',
        provider: 'google',
        tier: 'frontier',
        effortLevels: [],
      },
    ]);

    const ids = expanded.map((m) => m.modelId);
    assert.deepEqual(ids, [
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh',
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'claude-haiku-5-5',
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'claude-opus-5-5-max',
      'gemini-4-argon',
    ]);

    // Never emits bare duplicate baseId alongside effort variants
    assert.equal(ids.includes('gemini-4-hydrogen'), false);
    assert.equal(ids.includes('gemini-4-neon'), false);
    assert.equal(ids.includes('claude-opus-5-5'), false);

    // Clean labels & metadata preserved
    assert.equal(expanded[0]?.displayName, 'Gemini 4 Hydrogen (Low)');
    assert.equal(expanded[0]?.baseModelId, 'gemini-4-hydrogen');
    assert.equal(expanded[0]?.effort, 'low');

    const neonHigh = expanded.find((m) => m.modelId === 'gemini-4-neon-high');
    assert.equal(neonHigh?.displayName, 'Gemini 4 Neon (High)');
    assert.equal(neonHigh?.baseModelId, 'gemini-4-neon');
    assert.equal(neonHigh?.effort, 'high');
    assert.equal(neonHigh?.supportsThinking, true);

    const opusMax = expanded.find((m) => m.modelId === 'claude-opus-5-5-max');
    assert.equal(opusMax?.displayName, 'Claude Opus 5.5 (Max)');
    assert.equal(opusMax?.supportsThoughtCirculation, true);

    const argonFlat = expanded.find((m) => m.modelId === 'gemini-4-argon');
    assert.equal(argonFlat?.displayName, 'Gemini 4 Argon');
    assert.equal(argonFlat?.effort, undefined);
  });

  it('deduplicates by modelId preserving order across repeated and pre-suffixed entries', () => {
    const expanded = expandModelsWithEffortVariants([
      {
        modelId: 'gemini-4-neon-high',
        displayName: 'Gemini 4 Neon (High)',
        provider: 'google',
        tier: 'pro',
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        provider: 'google',
        tier: 'pro',
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon Duplicate',
        provider: 'google',
        tier: 'pro',
      },
    ]);

    assert.deepEqual(
      expanded.map((m) => m.modelId),
      [
        'gemini-4-neon-high',
        'gemini-4-neon-low',
        'gemini-4-neon-medium',
        'gemini-4-neon-xhigh',
      ],
    );
    assert.equal(expanded[0]?.baseModelId, 'gemini-4-neon');
    assert.equal(expanded[0]?.effort, 'high');
  });

  it('expands the full DEFAULT_MODEL_CATALOG cleanly with zero collisions', () => {
    const expanded = expandModelsWithEffortVariants(DEFAULT_MODEL_CATALOG);
    const ids = expanded.map((m) => m.modelId);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.includes('claude-haiku-5-5'), true);
    assert.equal(ids.includes('gemini-4-carbon-xhigh'), false);
    assert.equal(ids.includes('gemini-4-carbon-high'), true);
    assert.equal(ids.includes('claude-opus-5-5-max'), true);
    assert.equal(ids.includes('gpt-6.2-sol-xhigh'), true);
    assert.equal(ids.includes('grok-4.7-xhigh'), true);
  });
});

describe('effortLevels schema contracts & neutral publisher default', () => {
  it('validates EffortLevelSchema and EffortLevelsOverrideSchema', () => {
    assert.equal(EffortLevelSchema.parse('xhigh'), 'xhigh');
    assert.equal(EffortLevelSchema.safeParse('ultra').success, false);

    assert.equal(EffortLevelsOverrideSchema.parse(undefined), undefined);
    assert.equal(EffortLevelsOverrideSchema.parse(null), null);
    assert.deepEqual(EffortLevelsOverrideSchema.parse([]), []);
    assert.deepEqual(EffortLevelsOverrideSchema.parse(['max', 'low', 'high']), [
      'low',
      'high',
      'max',
    ]);
    assert.equal(
      EffortLevelsOverrideSchema.safeParse(['low', 'medium', 'high', 'xhigh', 'max', 'low']).success,
      false,
    );
    assert.equal(EffortLevelsOverrideSchema.safeParse(['bogus']).success, false);
  });

  it('supports effortLevels on ModelCatalogEntry, Create/Update inputs, and BrokerAllowedModelEntry', () => {
    const created = CreateModelCatalogInputSchema.parse({
      modelId: 'gemini-5-nova',
      displayName: 'Gemini 5 Nova',
      provider: 'google',
      tier: 'pro',
      inputUsdPer1m: 2.0,
      outputUsdPer1m: 10.0,
      effortLevels: ['high', 'low'],
    });
    assert.deepEqual(created.effortLevels, ['low', 'high']);

    const disabledPatch = UpdateModelCatalogInputSchema.parse({
      effortLevels: [],
    });
    assert.deepEqual(disabledPatch.effortLevels, []);

    const autoResetPatch = UpdateModelCatalogInputSchema.parse({
      effortLevels: null,
    });
    assert.equal(autoResetPatch.effortLevels, null);

    const catalogEntry = ModelCatalogEntrySchema.parse({
      ...DEFAULT_MODEL_CATALOG[0],
      effortLevels: ['low', 'medium', 'high', 'xhigh'],
    });
    assert.deepEqual(catalogEntry.effortLevels, ['low', 'medium', 'high', 'xhigh']);

    const brokerEntry: BrokerAllowedModelEntry = BrokerAllowedModelEntrySchema.parse({
      modelId: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      provider: 'anthropic',
      tier: 'frontier',
      supportsThinking: true,
      supportsThoughtCirculation: true,
      effortLevels: ['max', 'low', 'medium', 'high'],
    });
    assert.deepEqual(brokerEntry.effortLevels, ['low', 'medium', 'high', 'max']);
  });

  it('uses antigravity-gateway.agy-connect as the default extension publisher ID', () => {
    assert.equal(DEFAULT_EXTENSION_PUBLISHER_ID, 'antigravity-gateway.agy-connect');
    assert.equal(DEFAULT_OPS_SETTINGS.extensionPublisherId, 'antigravity-gateway.agy-connect');

    const { extensionPublisherId: _omitted, ...withoutPublisher } = DEFAULT_OPS_SETTINGS;
    const parsed = OpsSettingsSchema.parse({
      ...withoutPublisher,
      updatedAt: '2026-12-26T00:00:00.000Z',
    });
    assert.equal(parsed.extensionPublisherId, 'antigravity-gateway.agy-connect');
  });
});
