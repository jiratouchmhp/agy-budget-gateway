import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXTENSION_PUBLISHER_ID,
  getRoleCapabilities,
  resolveModelEffortLevels,
  type ModelCatalogEntry,
  type UserRole,
} from '@agy/shared';
import { SessionContext, type Session } from '../../../../session';
import { ToastProvider } from '../../../ToastProvider';
import { DEFAULT_PUBLISHER } from '../../../settings/installChannels';
import { ModelEditForm } from '../ModelEditForm';
import {
  ReasoningEffortSection,
  effectiveEffortLevelsForDisplay,
  effortPayloadFromState,
  effortStateFromModel,
  formatEffortLevelsSummary,
  toggleCustomEffortLevel,
} from '../ReasoningEffortSection';

const noop = () => {};
const noopAsync = async () => {};

function makeSession(role: UserRole = 'org_admin'): Session {
  return {
    capabilities: {
      modelGardenMaasOnly: true,
      allowManagedVaultApiKeys: false,
      gcpProjectId: 'demo-gcp-project',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
    } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      role,
      email: `${role}@example.com`,
      displayName: role,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: null,
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: 'user-1',
    email: `${role}@example.com`,
    teamId: null,
    buId: null,
    tree: null,
    treeError: null,
    reloadTree: noopAsync,
    inboxCounts: null,
    refreshInbox: noop,
    refresh: noopAsync,
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function makeModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 1.25,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.31,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    lifecycleStatus: 'active',
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    effortLevels: null,
    ...overrides,
  };
}

describe('Neutral enterprise publisher default', () => {
  it('uses antigravity-gateway.agy-connect in installChannels and matches @agy/shared', () => {
    expect(DEFAULT_PUBLISHER).toBe('antigravity-gateway.agy-connect');
    expect(DEFAULT_PUBLISHER).toBe(DEFAULT_EXTENSION_PUBLISHER_ID);
  });
});

describe('Reasoning effort state helpers', () => {
  it('maps stored effortLevels overrides to Auto, Off, and Custom UI modes cleanly', () => {
    const autoSeed = resolveModelEffortLevels({
      modelId: 'gemini-4-neon',
      provider: 'google',
      tier: 'pro',
    });

    const autoState = effortStateFromModel(null, autoSeed);
    expect(autoState).toEqual({
      mode: 'auto',
      customLevels: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(effortPayloadFromState(autoState)).toBeNull();

    const offState = effortStateFromModel([], autoSeed);
    expect(offState.mode).toBe('off');
    expect(effortPayloadFromState(offState)).toEqual([]);

    const customState = effortStateFromModel(['max', 'low'], autoSeed);
    expect(customState).toEqual({ mode: 'custom', customLevels: ['low', 'max'] });
    expect(effortPayloadFromState(customState)).toEqual(['low', 'max']);
  });

  it('toggles custom effort chips in canonical ascending order and formats summaries', () => {
    let levels = toggleCustomEffortLevel(['low', 'high'], 'max');
    expect(levels).toEqual(['low', 'high', 'max']);
    levels = toggleCustomEffortLevel(levels, 'medium');
    expect(levels).toEqual(['low', 'medium', 'high', 'max']);
    levels = toggleCustomEffortLevel(levels, 'high');
    expect(levels).toEqual(['low', 'medium', 'max']);

    expect(formatEffortLevelsSummary(levels)).toBe('Low · Medium · Max');
    expect(formatEffortLevelsSummary([])).toBe('Off');
  });

  it('computes effective read-only summaries across Auto, Off, and Custom models', () => {
    expect(
      effectiveEffortLevelsForDisplay(
        makeModel({ modelId: 'gemini-4-neon', provider: 'google', tier: 'pro', effortLevels: null }),
      ),
    ).toEqual({
      mode: 'auto',
      levels: ['low', 'medium', 'high', 'xhigh'],
      summary: 'Auto (Low · Medium · High · XHigh)',
    });

    expect(
      effectiveEffortLevelsForDisplay(
        makeModel({
          modelId: 'claude-haiku-5-5',
          provider: 'anthropic',
          tier: 'flash_lite',
          effortLevels: null,
        }),
      ),
    ).toEqual({
      mode: 'auto',
      levels: [],
      summary: 'Auto (Off)',
    });

    expect(
      effectiveEffortLevelsForDisplay(
        makeModel({
          modelId: 'claude-opus-5-5',
          provider: 'anthropic',
          tier: 'frontier',
          effortLevels: [],
        }),
      ),
    ).toEqual({
      mode: 'off',
      levels: [],
      summary: 'Off',
    });

    expect(
      effectiveEffortLevelsForDisplay(
        makeModel({
          modelId: 'gemini-4-carbon',
          provider: 'google',
          tier: 'frontier',
          effortLevels: ['low', 'high'],
        }),
      ),
    ).toEqual({
      mode: 'custom',
      levels: ['low', 'high'],
      summary: 'Low · High',
    });
  });
});

describe('ReasoningEffortSection & ModelEditForm rendering', () => {
  it('renders Auto mode with live auto-detected levels badge (including Off for flash_lite)', () => {
    const autoHtml = renderToStaticMarkup(
      createElement(ReasoningEffortSection, {
        mode: 'auto',
        customLevels: ['low', 'medium', 'high', 'xhigh'],
        autoDetectedLevels: ['low', 'medium', 'high', 'xhigh'],
        onModeChange: noop,
        onCustomLevelsChange: noop,
      }),
    );
    expect(autoHtml).toContain('data-testid="model-reasoning-effort-section"');
    expect(autoHtml).toContain('Auto (recommended)');
    expect(autoHtml).toContain('data-testid="effort-auto-badge"');
    expect(autoHtml).toContain('Low · Medium · High · XHigh');

    const offAutoHtml = renderToStaticMarkup(
      createElement(ReasoningEffortSection, {
        mode: 'auto',
        customLevels: ['low', 'medium', 'high'],
        autoDetectedLevels: [],
        onModeChange: noop,
        onCustomLevelsChange: noop,
      }),
    );
    expect(offAutoHtml).toContain('data-testid="effort-auto-badge"');
    expect(offAutoHtml).toContain('>Off<');
  });

  it('renders Off and Custom modes with toggle chips and validation hints', () => {
    const offHtml = renderToStaticMarkup(
      createElement(ReasoningEffortSection, {
        mode: 'off',
        customLevels: ['low', 'medium', 'high'],
        autoDetectedLevels: ['low', 'medium', 'high'],
        onModeChange: noop,
        onCustomLevelsChange: noop,
      }),
    );
    expect(offHtml).toContain('data-testid="effort-off-notice"');
    expect(offHtml).toContain('single model row');

    const customHtml = renderToStaticMarkup(
      createElement(ReasoningEffortSection, {
        mode: 'custom',
        customLevels: ['low', 'high', 'max'],
        autoDetectedLevels: ['low', 'medium', 'high', 'xhigh'],
        onModeChange: noop,
        onCustomLevelsChange: noop,
      }),
    );
    for (const id of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(customHtml).toContain(`data-testid="effort-chip-${id}"`);
    }
    expect(customHtml).toContain('Low · High · Max');
    expect(customHtml).not.toContain('data-testid="effort-custom-empty-hint"');

    const emptyCustomHtml = renderToStaticMarkup(
      createElement(ReasoningEffortSection, {
        mode: 'custom',
        customLevels: [],
        autoDetectedLevels: ['low', 'medium', 'high'],
        onModeChange: noop,
        onCustomLevelsChange: noop,
      }),
    );
    expect(emptyCustomHtml).toContain('data-testid="effort-custom-empty-hint"');

    const singleCustomHtml = renderToStaticMarkup(
      createElement(ReasoningEffortSection, {
        mode: 'custom',
        customLevels: ['high'],
        autoDetectedLevels: ['low', 'medium', 'high'],
        onModeChange: noop,
        onCustomLevelsChange: noop,
      }),
    );
    expect(singleCustomHtml).toContain('data-testid="effort-custom-single-hint"');
  });

  it('renders the Reasoning effort section inside ModelEditForm for Auto, Off, and Custom models', () => {
    const renderForm = (model: ModelCatalogEntry) =>
      renderToStaticMarkup(
        createElement(
          SessionContext.Provider,
          { value: makeSession('org_admin') },
          createElement(
            ToastProvider,
            null,
            createElement(ModelEditForm, {
              model,
              models: [model],
              onSaving: noop,
              onSaved: noopAsync,
              onDelete: noop,
            }),
          ),
        ),
      );

    const autoFormHtml = renderForm(makeModel({ effortLevels: null }));
    expect(autoFormHtml).toContain('data-testid="model-reasoning-effort-section"');
    expect(autoFormHtml).toContain('Low · Medium · High · XHigh');

    const offFormHtml = renderForm(makeModel({ effortLevels: [] }));
    expect(offFormHtml).toContain('data-testid="effort-off-notice"');

    const customFormHtml = renderForm(makeModel({ effortLevels: ['low', 'xhigh'] }));
    expect(customFormHtml).toContain('data-testid="effort-chip-xhigh"');
    expect(customFormHtml).toContain('Low · XHigh');
  });
});
