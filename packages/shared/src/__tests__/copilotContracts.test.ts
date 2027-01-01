import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CodexReasoningEffortSchema,
  CreateModelCatalogInputSchema,
  DEFAULT_OPS_SETTINGS,
  MODEL_LIMIT_BOUNDS,
  ModelCatalogEntrySchema,
  OpsCapabilitiesSchema,
  OpsSettingsSchema,
  TenantConfigImportInputSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  clientSurfaceSpellings,
  effectiveModelLimits,
  formatClientSurfaceLabel,
  modelLimitsConflict,
  normalizeClientSurface,
  type ModelCatalogEntry,
  type OpsCapabilities,
  type OpsSettings,
  type UpdateOpsSettingsInput,
} from '../index.js';

const NEW_MODEL = {
  modelId: 'my-model',
  displayName: 'My model',
  provider: 'openai',
  tier: 'pro',
  inputUsdPer1m: 1,
  outputUsdPer1m: 2,
};

const SAVED_MODEL = {
  ...NEW_MODEL,
  enabled: true,
  cachedInputUsdPer1m: 0,
  thinkingOutputUsdPer1m: 2,
  longContextThreshold: 200_000,
  longContextMultiplier: 1,
  downgradeTargetModelId: null,
};

/** The same fields, sent the four ways the API accepts or returns them. */
const FORMS: Array<[name: string, parse: (fields: object) => ReturnType<typeof ModelCatalogEntrySchema.safeParse>]> = [
  ['create', (f) => CreateModelCatalogInputSchema.safeParse({ ...NEW_MODEL, ...f }) as never],
  ['update', (f) => UpdateModelCatalogInputSchema.safeParse(f) as never],
  [
    'import',
    (f) => {
      const res = TenantConfigImportInputSchema.safeParse({ config: { models: [{ ...NEW_MODEL, ...f }] } });
      return (res.success ? { success: true, data: res.data.config.models[0] } : res) as never;
    },
  ],
  ['read', (f) => ModelCatalogEntrySchema.safeParse({ ...SAVED_MODEL, ...f })],
];

describe('Copilot switch', () => {
  it('is on by default, and off only when somebody says so', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.copilotEnabled, true);

    const { copilotEnabled: _omitted, ...stored } = DEFAULT_OPS_SETTINGS;
    const row = { ...stored, updatedAt: '2026-12-31T00:00:00.000Z' };
    const older: OpsSettings = OpsSettingsSchema.parse(row);
    assert.equal(older.copilotEnabled, true);
    assert.equal(OpsSettingsSchema.parse({ ...row, copilotEnabled: false }).copilotEnabled, false);
  });

  it('is not touched by a change that leaves it out', () => {
    const other: UpdateOpsSettingsInput = UpdateOpsSettingsInputSchema.parse({ cacheTargetPct: 75 });
    assert.equal('copilotEnabled' in other, false);
    assert.equal(UpdateOpsSettingsInputSchema.parse({ copilotEnabled: false }).copilotEnabled, false);
    assert.equal(UpdateOpsSettingsInputSchema.safeParse({ copilotEnabled: 'false' }).success, false);
    assert.equal(UpdateOpsSettingsInputSchema.safeParse({ copilotEnabled: null }).success, false);
  });

  it('is part of what the console learns about the deployment', () => {
    const base = {
      authMode: 'oidc_sso',
      seedMode: 'bootstrap',
      enableGatewaySimulator: false,
      telemetrySource: 'sql',
      socViewerEnabled: false,
      billingExportConfigured: false,
      selfServeInviteRequired: false,
      onboardingCompleted: true,
      activeIdpProvider: 'generic_oidc',
      oidcSsoReady: true,
      oidcProviderLabel: 'Company sign-in',
      unmappedUserPolicy: 'deny',
      allowLocalSelfRegistration: false,
      bootstrapAdminRetired: true,
    };
    const off: OpsCapabilities = OpsCapabilitiesSchema.parse({ ...base, copilotEnabled: false });
    assert.equal(off.copilotEnabled, false);
    assert.equal(OpsCapabilitiesSchema.parse({ ...base, copilotEnabled: true }).copilotEnabled, true);
    assert.equal(OpsCapabilitiesSchema.parse(base).copilotEnabled, undefined);
  });
});

describe('Model limits', () => {
  const tooLong = (most: string) =>
    `The longest answer must be less than half of the context size, so ${most} tokens at most.`;

  for (const [form, parse] of FORMS) {
    it(`${form}: takes a value, null for automatic, or nothing`, () => {
      const set = { contextWindowTokens: 400_000, maxOutputTokens: 64_000, supportsImages: false };
      const automatic = { contextWindowTokens: null, maxOutputTokens: null, supportsImages: null };
      for (const fields of [set, automatic]) {
        const res = parse(fields);
        assert.ok(res.success);
        const { contextWindowTokens, maxOutputTokens, supportsImages } = res.data;
        assert.deepEqual({ contextWindowTokens, maxOutputTokens, supportsImages }, fields);
      }
      const left = parse({});
      assert.ok(left.success);
      for (const field of Object.keys(set)) assert.equal(field in left.data, false, field);
    });

    it(`${form}: refuses a value out of range`, () => {
      for (const [field, { min, max }] of Object.entries(MODEL_LIMIT_BOUNDS)) {
        assert.equal(parse({ [field]: min }).success, true, `${field} ${min}`);
        assert.equal(parse({ [field]: max }).success, true, `${field} ${max}`);
        for (const wrong of [min - 1, max + 1, min + 0.5, String(min)]) {
          assert.equal(parse({ [field]: wrong }).success, false, `${field} ${wrong}`);
        }
      }
      assert.equal(parse({ supportsImages: 'true' }).success, false);
    });

    it(`${form}: says which values it takes`, () => {
      for (const [field, reason] of [
        ['contextWindowTokens', 'The context size must be a whole number from 1,000 to 10,000,000.'],
        ['maxOutputTokens', 'The longest answer must be a whole number from 256 to 1,000,000.'],
      ]) {
        for (const wrong of [0, -5, 1.5, 1e12, '5000']) {
          const messages = parse({ [field]: wrong }).error?.issues.map((i) => i.message);
          assert.deepEqual([...new Set(messages)], [reason], `${field} ${wrong}`);
        }
      }
    });
  }

  it('match the numbers every part of the product agreed on', () => {
    assert.deepEqual(MODEL_LIMIT_BOUNDS, {
      contextWindowTokens: { min: 1_000, max: 10_000_000 },
      maxOutputTokens: { min: 256, max: 1_000_000 },
    });
  });

  it('refuse an answer that is half of the context size or more on create, update and import', () => {
    for (const [form, parse] of FORMS.filter(([name]) => name !== 'read')) {
      for (const maxOutputTokens of [4_000, 8_000, 9_000]) {
        const res = parse({ contextWindowTokens: 8_000, maxOutputTokens });
        assert.equal(res.success, false, form);
        assert.deepEqual(
          res.error?.issues.map((i) => [i.path.at(-1), i.message]),
          [['maxOutputTokens', tooLong('3,999')]],
          form,
        );
      }
      assert.equal(parse({ contextWindowTokens: 8_000, maxOutputTokens: 3_999 }).success, true, form);
      assert.equal(parse({ contextWindowTokens: null, maxOutputTokens: 9_000 }).success, true, form);
      assert.equal(parse({ maxOutputTokens: 9_000 }).success, true, form);
      assert.equal(parse({ contextWindowTokens: 8_000 }).success, true, form);
    }
  });

  it('can be checked together with the saved value', () => {
    const saved = { contextWindowTokens: 8_000, maxOutputTokens: 3_000 };
    assert.equal(modelLimitsConflict(saved), null);
    assert.equal(modelLimitsConflict({ ...saved, maxOutputTokens: 9_000 }), tooLong('3,999'));
    assert.equal(modelLimitsConflict({ ...saved, contextWindowTokens: 4_000 }), tooLong('1,999'));
    assert.equal(modelLimitsConflict({ ...saved, contextWindowTokens: null }), null);
    assert.equal(modelLimitsConflict({}), null);
  });

  it('are the numbers that the gateway tells Copilot', () => {
    const found = { contextWindowTokens: 1_048_576, maxOutputTokens: 65_536 };
    const small = { contextWindowTokens: 200_000, maxOutputTokens: 64_000 };
    // `used` is what _describe_catalog_model in gateway/otel_ingest.py returned for the same values.
    const cases: Array<[context: number | null, answer: number | null, from: typeof found, used: [number, number]]> = [
      [null, null, found, [1_048_576, 65_536]],
      [128_000, 100_000, found, [128_000, 63_999]],
      [100_000, null, found, [100_000, 49_999]],
      [32_000, null, found, [32_000, 15_999]],
      [8_000, 7_999, found, [8_000, 3_999]],
      [8_001, 4_000, found, [8_001, 4_000]],
      [1_000, null, found, [1_000, 499]],
      [1_001, null, found, [1_001, 500]],
      [null, 300_000, found, [1_048_576, 300_000]],
      [null, 300_000, small, [200_000, 99_999]],
      [2_000_000, null, small, [2_000_000, 64_000]],
    ];
    for (const [contextWindowTokens, maxOutputTokens, from, [context, answer]] of cases) {
      assert.deepEqual(
        effectiveModelLimits({ contextWindowTokens, maxOutputTokens }, from),
        { contextWindowTokens: context, maxOutputTokens: answer },
        `${contextWindowTokens} / ${maxOutputTokens}`,
      );
    }
    assert.deepEqual(effectiveModelLimits({}, null), { contextWindowTokens: null, maxOutputTokens: null });
    assert.equal(effectiveModelLimits({ maxOutputTokens: 5_000 }).maxOutputTokens, 5_000);
  });

  it('that were detected can be read but not written', () => {
    const detectedLimits = {
      contextWindowTokens: 1_048_576,
      maxOutputTokens: null,
      supportsImages: true,
      supportsTools: null,
    };
    const entry: ModelCatalogEntry = ModelCatalogEntrySchema.parse({ ...SAVED_MODEL, detectedLimits });
    assert.deepEqual(entry.detectedLimits, detectedLimits);
    assert.equal(ModelCatalogEntrySchema.parse({ ...SAVED_MODEL, detectedLimits: null }).detectedLimits, null);
    assert.equal(ModelCatalogEntrySchema.parse(SAVED_MODEL).detectedLimits, undefined);
    for (const [form, parse] of FORMS.filter(([name]) => name !== 'read')) {
      const res = parse({ detectedLimits });
      assert.ok(res.success);
      assert.equal('detectedLimits' in res.data, false, form);
    }
  });
});

describe('Names of the Copilot apps', () => {
  const apps: Array<[id: string, label: string, spellings: string[]]> = [
    ['copilot-vscode', 'GitHub Copilot', ['copilot-vscode', 'copilot', 'github-copilot', 'copilot-chat']],
    ['copilot-cli', 'GitHub Copilot CLI', ['copilot-cli', 'github-copilot-cli', 'copilot-agent-runtime']],
  ];

  for (const [id, label, spellings] of apps) {
    it(label, () => {
      for (const spelling of [...spellings, spellings[1].toUpperCase(), spellings[0].replace('-', '_')]) {
        assert.equal(normalizeClientSurface(spelling), id, spelling);
        assert.equal(formatClientSurfaceLabel(spelling), label, spelling);
      }
      assert.deepEqual(clientSurfaceSpellings(id).sort(), [...spellings].sort());
    });
  }

  it('do not take over the apps that were there before', () => {
    assert.equal(formatClientSurfaceLabel('cli'), 'Antigravity CLI');
    assert.equal(formatClientSurfaceLabel('vscode'), 'VS Code');
    assert.equal(formatClientSurfaceLabel('hub'), 'Antigravity Hub');
  });
});

describe('Claude Code contracts and terminal agent defaults', () => {
  it('defaults all seven new OpsSettings fields to off or null', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.distTerminalAgentEnabled, false);
    assert.equal(DEFAULT_OPS_SETTINGS.claudeCodeEnabled, false);
    assert.equal(DEFAULT_OPS_SETTINGS.claudeCodeDefaultModelId, null);
    assert.equal(DEFAULT_OPS_SETTINGS.claudeCodeSmallTaskModelId, null);
    assert.equal(DEFAULT_OPS_SETTINGS.claudeCodeOpusModelId, null);
    assert.equal(DEFAULT_OPS_SETTINGS.claudeCodeSonnetModelId, null);
    assert.equal(DEFAULT_OPS_SETTINGS.claudeCodeDisableNonessentialTraffic, false);

    const {
      distTerminalAgentEnabled: _a,
      claudeCodeEnabled: _b,
      claudeCodeDefaultModelId: _c,
      claudeCodeSmallTaskModelId: _d,
      claudeCodeOpusModelId: _e,
      claudeCodeSonnetModelId: _f,
      claudeCodeDisableNonessentialTraffic: _g,
      ...legacy
    } = DEFAULT_OPS_SETTINGS;
    const parsed = OpsSettingsSchema.parse({ ...legacy, updatedAt: '2027-01-01T00:00:00.000Z' });
    assert.equal(parsed.distTerminalAgentEnabled, false);
    assert.equal(parsed.claudeCodeEnabled, false);
    assert.equal(parsed.claudeCodeDefaultModelId, null);
    assert.equal(parsed.claudeCodeSmallTaskModelId, null);
    assert.equal(parsed.claudeCodeOpusModelId, null);
    assert.equal(parsed.claudeCodeSonnetModelId, null);
    assert.equal(parsed.claudeCodeDisableNonessentialTraffic, false);
  });

  it('trims blank Claude Code model IDs to null and rejects oversized strings', () => {
    const updated = UpdateOpsSettingsInputSchema.parse({
      claudeCodeEnabled: true,
      claudeCodeDefaultModelId: '  claude-sonnet-4-5  ',
      claudeCodeSmallTaskModelId: '   ',
      claudeCodeOpusModelId: '',
      claudeCodeSonnetModelId: null,
      claudeCodeDisableNonessentialTraffic: true,
      distTerminalAgentEnabled: true,
    });
    assert.deepEqual(updated, {
      claudeCodeEnabled: true,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeSmallTaskModelId: null,
      claudeCodeOpusModelId: null,
      claudeCodeSonnetModelId: null,
      claudeCodeDisableNonessentialTraffic: true,
      distTerminalAgentEnabled: true,
    });
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ claudeCodeOpusModelId: 'a'.repeat(129) }).success,
      false,
    );
  });

  it('normalizes Claude Code client surface aliases', () => {
    const spellings = ['claude-code', 'claude-cli', 'claude-code-cli', 'claude-code-vscode'];
    for (const s of [...spellings, 'CLAUDE_CODE', 'Claude-CLI']) {
      assert.equal(normalizeClientSurface(s), 'claude-code', s);
      assert.equal(formatClientSurfaceLabel(s), 'Claude Code', s);
    }
    assert.deepEqual(clientSurfaceSpellings('claude-code').sort(), [...spellings].sort());
  });
});

describe('Codex contracts and defaults', () => {
  it('defaults all three Codex OpsSettings fields to off or null', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.codexEnabled, false);
    assert.equal(DEFAULT_OPS_SETTINGS.codexDefaultModelId, null);
    assert.equal(DEFAULT_OPS_SETTINGS.codexReasoningEffort, null);

    const {
      codexEnabled: _a,
      codexDefaultModelId: _b,
      codexReasoningEffort: _c,
      ...legacy
    } = DEFAULT_OPS_SETTINGS;
    const parsed = OpsSettingsSchema.parse({ ...legacy, updatedAt: '2027-01-01T00:00:00.000Z' });
    assert.equal(parsed.codexEnabled, false);
    assert.equal(parsed.codexDefaultModelId, null);
    assert.equal(parsed.codexReasoningEffort, null);
  });

  it('validates codexReasoningEffort enum and trims codexDefaultModelId', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
      assert.equal(CodexReasoningEffortSchema.parse(effort), effort);
    }
    assert.equal(CodexReasoningEffortSchema.safeParse('ultra').success, false);
    assert.equal(CodexReasoningEffortSchema.safeParse('').success, false);

    assert.deepEqual(
      UpdateOpsSettingsInputSchema.parse({
        codexEnabled: true,
        codexDefaultModelId: '  gpt-6.3-astra  ',
        codexReasoningEffort: 'xhigh',
      }),
      {
        codexEnabled: true,
        codexDefaultModelId: 'gpt-6.3-astra',
        codexReasoningEffort: 'xhigh',
      },
    );
    assert.deepEqual(
      UpdateOpsSettingsInputSchema.parse({
        codexDefaultModelId: '   ',
        codexReasoningEffort: null,
      }),
      {
        codexDefaultModelId: null,
        codexReasoningEffort: null,
      },
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ codexDefaultModelId: 'a'.repeat(129) }).success,
      false,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ codexReasoningEffort: 'minimal' }).success,
      false,
    );
  });

  it('normalizes Codex client surface aliases', () => {
    const cliSpellings = ['codex-cli', 'codex', 'codex-cli-rs', 'openai-codex'];
    for (const s of [...cliSpellings, 'codex_cli_rs', 'OPENAI_CODEX']) {
      assert.equal(normalizeClientSurface(s), 'codex-cli', s);
      assert.equal(formatClientSurfaceLabel(s), 'Codex CLI', s);
    }
    assert.deepEqual(clientSurfaceSpellings('codex-cli').sort(), [...cliSpellings].sort());

    for (const s of ['codex-vscode', 'codex_vscode', 'CODEX_VSCODE']) {
      assert.equal(normalizeClientSurface(s), 'codex-vscode', s);
      assert.equal(formatClientSurfaceLabel(s), 'Codex', s);
    }
    assert.deepEqual(clientSurfaceSpellings('codex-vscode'), ['codex-vscode']);
  });
});
