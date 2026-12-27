import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getRoleCapabilities,
  sortCatalogModels,
  sortModelGardenPresets,
  type ModelCatalogEntry,
  type ModelGardenPreset,
  type ModelRoutingRulesResponse,
  type UserRole,
} from '@agy/shared';
import { RouterProvider } from '../../../../router';
import { SessionContext, type Session } from '../../../../session';
import { ToastProvider } from '../../../ToastProvider';
import {
  GARDEN_SORT_OPTIONS,
  computeGardenPriceBarWidth,
  indexCatalogModels,
  isPresetActiveInCatalog,
  parseGardenSortMode,
  parseGardenStatusFilter,
} from '../../ModelGardenBrowser';
import { CATALOG_SORT_OPTIONS, parseCatalogSortMode } from '../../ModelCatalog';
import {
  ModelRoutingView,
  buildRecommendedFailoverChain,
  createRoutingDraft,
  normalizeRoutingModels,
  pickCheapestFlashModelId,
  resolveEffectiveDowngradeForRow,
} from '../../ModelRoutingView';
import { PriceCard } from '../CatalogCharts';
import { CatalogTable } from '../CatalogTable';
import { ModelEditForm, shouldExpandConnectionByDefault } from '../ModelEditForm';
import type { ModelCatalogState, ModelUsage } from '../useModelCatalog';

const originalWindow = globalThis.window;

afterEach(() => {
  if (originalWindow === undefined) {
    // @ts-expect-error restoring undefined window in node vitest environment
    delete globalThis.window;
  } else {
    globalThis.window = originalWindow;
  }
});

const noop = () => {};
const noopAsync = async () => {};

function withFakeWindow(pathname = '/models') {
  globalThis.window = {
    location: { pathname, search: '', hash: '', origin: 'https://console.acme.example' },
    history: { replaceState: noop, pushState: noop },
    addEventListener: noop,
    removeEventListener: noop,
    scrollTo: noop,
  } as unknown as Window & typeof globalThis;
}

function makeSession(role: UserRole = 'org_admin'): Session {
  return {
    capabilities: {
      modelGardenMaasOnly: true,
      allowManagedVaultApiKeys: false,
      gcpProjectId: 'acme-ai-prod',
      billingCycleStartDay: 1,
      orgTimeZone: 'UTC',
      authMode: 'oidc_sso',
    } as Session['capabilities'],
    whoAmI: {
      authenticated: true,
      role,
      email: `${role}@acme.example`,
      displayName: role,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: { role, canTestModels: true, modelGardenMaasOnly: true },
    userId: 'user-1',
    email: `${role}@acme.example`,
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

function renderWithProviders(
  node: ReactNode,
  role: UserRole = 'org_admin',
  pathname = '/models/routing',
): string {
  withFakeWindow(pathname);
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        SessionContext.Provider,
        { value: makeSession(role) },
        createElement(ToastProvider, null, node),
      ),
    ),
  );
}

function makeCatalogModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    publisherId: 'google',
    tier: 'pro',
    enabled: true,
    lifecycleStatus: 'active',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-neon',
    vertexProject: 'acme-ai-prod',
    vertexLocation: 'global',
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.5,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    fallbackModelIds: [],
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    ...overrides,
  };
}

function makeGardenPreset(overrides: Partial<ModelGardenPreset> = {}): ModelGardenPreset {
  return {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    publisher: 'google',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-neon',
    defaultLocation: 'global',
    supportedLocations: ['global'],
    launchStage: 'GA',
    pricingSource: 'litellm_live',
    gcpEnablementStatus: 'ready_1p',
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.5,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    description: 'Model preset',
    isLiveDiscovered: true,
    ...overrides,
  };
}

describe('ModelGardenBrowser sorting, sqrt price bar, URL persistence & compact chrome', () => {
  it('defaults to newest-first sorting and sorts across all 4 sort modes', () => {
    expect(parseGardenSortMode(undefined)).toBe('newest');
    expect(parseGardenSortMode('invalid')).toBe('newest');
    expect(parseGardenSortMode('lowest_cost')).toBe('lowest_cost');
    expect(parseGardenStatusFilter(undefined)).toBe('all');
    expect(parseGardenStatusFilter('ready')).toBe('ready');
    expect(GARDEN_SORT_OPTIONS.map((o) => o.label)).toEqual([
      'Newest first',
      'Active first',
      'Lowest cost',
      'Name A–Z',
    ]);

    const presets = [
      makeGardenPreset({
        modelId: 'gemini-1.5-pro-002',
        displayName: 'Gemini 1.5 Pro 002',
        upstreamModelId: 'vertex_ai/gemini-1.5-pro-002',
        outputUsdPer1m: 5.0,
      }),
      makeGardenPreset({
        modelId: 'grok-4.20',
        displayName: 'Grok 4.20',
        provider: 'xai',
        publisher: 'xai',
        upstreamModelId: 'vertex_ai/xai/grok-4.20',
        outputUsdPer1m: 12.0,
      }),
      makeGardenPreset({
        modelId: 'grok-4.7',
        displayName: 'Grok 4.7',
        provider: 'xai',
        publisher: 'xai',
        upstreamModelId: 'vertex_ai/xai/grok-4.7',
        outputUsdPer1m: 15.0,
      }),
      makeGardenPreset({
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        upstreamModelId: 'vertex_ai/gemini-4-neon',
        outputUsdPer1m: 10.0,
      }),
    ];

    const newest = sortModelGardenPresets(presets, 'newest');
    expect(newest.map((p) => p.modelId)).toEqual([
      'gemini-4-neon',
      'grok-4.7',
      'gemini-1.5-pro-002',
      'grok-4.20',
    ]);

    const catalogByKey = indexCatalogModels([
      makeCatalogModel({
        modelId: 'gemini-1.5-pro-002',
        upstreamModelId: 'vertex_ai/gemini-1.5-pro-002',
        enabled: true,
        lifecycleStatus: 'active',
      }),
    ]);
    const activeFirst = sortModelGardenPresets(presets, 'active', {
      isActiveInCatalog: (p) => Boolean(isPresetActiveInCatalog(p, catalogByKey)),
    });
    expect(activeFirst[0]?.modelId).toBe('gemini-1.5-pro-002');

    const lowestCost = sortModelGardenPresets(presets, 'lowest_cost');
    expect(lowestCost[0]?.modelId).toBe('gemini-1.5-pro-002');
  });

  it('uses square-root price bar scaling so budget models stay readable next to $40 frontier models', () => {
    expect(computeGardenPriceBarWidth(40, 40)).toBe(100);
    expect(computeGardenPriceBarWidth(2, 40)).toBeCloseTo(22.36, 1);
    expect(computeGardenPriceBarWidth(0.5, 40)).toBeCloseTo(11.18, 1);
    expect(computeGardenPriceBarWidth(0, 40)).toBe(4);
    expect(computeGardenPriceBarWidth(1, 0)).toBe(4);
  });

  it('replaces redundant status select with Sort by FilterSelect and persists filters in URL params', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../../ModelGardenBrowser.tsx'),
      'utf8',
    );
    expect(src).not.toContain('data-testid="garden-status-filter"');
    expect(src).toContain('testId="garden-sort-filter"');
    expect(src).toContain("from '../ui/FilterBar'");
    expect(src).toContain('setParams(patch, { replace: true })');
    expect(src).toContain('sortModelGardenPresets(matched, sortBy');
    expect(src).toContain('[search, publisher, statusFilter, regionFilter, showPreview, sortBy]');
  });
});

describe('ModelCatalog sorting, CatalogTable cleanup & PriceCard deduplication', () => {
  it('supports spend default with newest-first Day-0 tie-breaker and all 5 sort options', () => {
    expect(parseCatalogSortMode(undefined)).toBe('spend');
    expect(parseCatalogSortMode('newest')).toBe('newest');
    expect(CATALOG_SORT_OPTIONS.map((o) => o.label)).toEqual([
      'Highest spend',
      'Newest first',
      'Active first',
      'Lowest cost',
      'Name A–Z',
    ]);

    const models = [
      makeCatalogModel({ modelId: 'gemini-1.5-pro-002', displayName: 'Gemini 1.5 Pro 002' }),
      makeCatalogModel({ modelId: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', tier: 'frontier' }),
    ];
    const sortedDay0 = sortCatalogModels(models, undefined, 'spend');
    expect(sortedDay0.map((m) => m.modelId)).toEqual(['gemini-4-carbon', 'gemini-1.5-pro-002']);
  });

  it('renames Status header to Enabled, adds in · cached · out legend, and removes duplicate Draft chip', () => {
    const draftModel = makeCatalogModel({
      modelId: 'claude-draft-5',
      displayName: 'Claude Draft 5',
      provider: 'anthropic',
      enabled: false,
      lifecycleStatus: 'draft',
      lastLiveTestStatus: null,
      routeSyncStatus: 'draft_not_routed',
    });
    const fakeCatalog = {
      canManage: true,
      canOpenTest: true,
      models: [draftModel],
      usage: new Map<string, ModelUsage>(),
      usageError: null,
      teamNames: new Map<string, string>(),
      names: new Map([[draftModel.modelId, draftModel.displayName]]),
      drifted: [],
      switchingId: null,
      syncingId: null,
      promotingId: null,
      switchModel: noopAsync,
      sync: noopAsync,
      promote: noopAsync,
    } as unknown as ModelCatalogState;

    const html = renderWithProviders(
      createElement(CatalogTable, {
        models: [draftModel],
        catalog: fakeCatalog,
        onOpen: noop,
        onDelete: noop,
      }),
    );

    expect(html).toContain('>Enabled<');
    expect(html).not.toContain('>Status<');
    expect(html).toContain('data-testid="catalog-price-legend"');
    expect(html).toContain('>in<');
    expect(html).toContain('>cached<');
    expect(html).toContain('>out<');
    expect(html).toContain('Not published');
    // Only ONE Draft badge on the row (in Connection, not duplicated in Access)
    const draftMatches = html.match(/>Draft</g) ?? [];
    expect(draftMatches).toHaveLength(1);
  });

  it('deduplicates cheapest/dearest/most-used before slicing so PriceCard shows all 7 distinct models', () => {
    const models = Array.from({ length: 10 }, (_, idx) =>
      makeCatalogModel({
        modelId: `model-${idx + 1}`,
        displayName: `Model ${idx + 1}`,
        outputUsdPer1m: (idx + 1) * 2,
        inputUsdPer1m: idx + 1,
      }),
    );
    // Make cheapest (model-1) and dearest (model-10) also the top 2 most-used models
    const usage = new Map<string, ModelUsage>(
      models.map((m, idx) => [
        m.modelId,
        {
          spendUsd: 10,
          requests: idx === 0 ? 1000 : idx === 9 ? 900 : 100 - idx,
          totalTokens: 1000,
          effectiveUsdPer1mTokens: 1,
          spendPct: 10,
          requestPct: 10,
          cachePct: 20,
          costs: { input: 5, cached: 1, output: 4, thinking: 0 },
        },
      ]),
    );

    const html = renderWithProviders(
      createElement(PriceCard, { models, usage, span: 7 }),
    );
    const renderedNames = models.filter((m) => html.includes(`>${m.displayName}<`));
    expect(renderedNames).toHaveLength(7);
  });
});

describe('ModelRoutingView newest tie-breaker, RBAC threshold link, auto chip & actions column', () => {
  const models: ModelCatalogEntry[] = [
    makeCatalogModel({
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      tier: 'pro',
      inputUsdPer1m: 2.0,
      outputUsdPer1m: 10.0,
    }),
    makeCatalogModel({
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      tier: 'pro',
      inputUsdPer1m: 2.0,
      outputUsdPer1m: 10.0,
    }),
    makeCatalogModel({
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      tier: 'flash',
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 2.0,
    }),
    makeCatalogModel({
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      tier: 'flash',
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 2.0,
    }),
  ];

  const rules: ModelRoutingRulesResponse = {
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: 'gemini-4-hydrogen',
    defaultFallbackModelIds: ['gemini-4-neon', 'gemini-2.5-pro', 'gemini-4-hydrogen'],
    downgradeThresholdPct: 90,
    updatedAt: '2026-12-27T08:00:00Z',
    items: models.map((m) => ({
      modelId: m.modelId,
      displayName: m.displayName,
      provider: m.provider,
      tier: m.tier,
      enabled: true,
      inputUsdPer1m: m.inputUsdPer1m,
      outputUsdPer1m: m.outputUsdPer1m,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
    })),
  };

  it('uses compareModelsNewestFirst as tie-breaker for equal tier & price models', () => {
    const normalized = normalizeRoutingModels(rules, models);
    expect(normalized.map((m) => m.modelId)).toEqual([
      'gemini-4-neon',
      'gemini-2.5-pro',
      'gemini-4-hydrogen',
      'gemini-2.5-flash',
    ]);
    expect(pickCheapestFlashModelId(normalized)).toBe('gemini-4-hydrogen');
    expect(buildRecommendedFailoverChain(normalized).slice(0, 2)).toEqual([
      'gemini-4-neon',
      'gemini-4-hydrogen',
    ]);
  });

  it('guards At X% cap link by RBAC (clickable for org_admin/bu_admin, static pill for team_manager/finops_viewer)', () => {
    for (const allowedRole of ['org_admin', 'bu_admin'] as const) {
      const html = renderWithProviders(
        createElement(ModelRoutingView, { initialRules: rules, initialModels: models }),
        allowedRole,
      );
      expect(html).toContain('data-testid="routing-threshold-link"');
      expect(html).toContain('href="/budgets/policies"');
      expect(html).not.toContain('data-testid="routing-threshold-pill"');
    }

    for (const restrictedRole of ['team_manager', 'finops_viewer'] as const) {
      const html = renderWithProviders(
        createElement(ModelRoutingView, { initialRules: rules, initialModels: models }),
        restrictedRole,
      );
      expect(html).toContain('data-testid="routing-threshold-pill"');
      expect(html).toContain('At 90% cap');
      expect(html).not.toContain('data-testid="routing-threshold-link"');
      expect(html).not.toContain('href="/budgets/policies"');
    }
  });

  it('hides redundant -> ModelName chip when global target is named in select, and shows it in auto mode', () => {
    const explicitHtml = renderWithProviders(
      createElement(ModelRoutingView, { initialRules: rules, initialModels: models }),
      'org_admin',
    );
    expect(explicitHtml).not.toContain('data-testid="row-auto-target-chip-gemini-4-neon"');
    expect(explicitHtml).toContain('>Actions<');

    const autoRules: ModelRoutingRulesResponse = {
      ...rules,
      defaultDowngradeModelId: null,
    };
    const normalized = normalizeRoutingModels(autoRules, models);
    const byId = new Map(normalized.map((m) => [m.modelId, m]));
    const draft = createRoutingDraft(autoRules, normalized);
    expect(resolveEffectiveDowngradeForRow(byId.get('gemini-4-neon')!, draft, byId)).toEqual({
      targetId: 'gemini-4-hydrogen',
      source: 'global',
      savingsPct: 80,
    });

    const autoHtml = renderWithProviders(
      createElement(ModelRoutingView, { initialRules: autoRules, initialModels: models }),
      'org_admin',
    );
    expect(autoHtml).toContain('data-testid="row-auto-target-chip-gemini-4-neon"');
    expect(autoHtml).toContain('→ Gemini 4 Hydrogen');
  });
});

describe('ModelAnalyticsView & useModelCatalog skipReadiness and unified Day-0 empty state', () => {
  it('supports skipReadiness in useModelCatalog and uses a single EmptyArt card on zero requests', () => {
    const hookSrc = readFileSync(
      resolve(import.meta.dirname, '../useModelCatalog.ts'),
      'utf8',
    );
    expect(hookSrc).toContain('skipReadiness?: boolean');
    expect(hookSrc).toContain('!skipReadiness');

    const analyticsSrc = readFileSync(
      resolve(import.meta.dirname, '../../ModelAnalyticsView.tsx'),
      'utf8',
    );
    expect(analyticsSrc).toContain('skipReadiness: true');
    expect(analyticsSrc).toContain('data-testid="model-analytics-empty"');
    expect(analyticsSrc).toContain('scene="chart"');
  });
});

describe('ModelEditForm collapsible Connection & routing section', () => {
  it('collapses healthy active models behind summary + toggle and auto-expands draft, failed, and drifted models', () => {
    const healthy = makeCatalogModel({
      enabled: true,
      lifecycleStatus: 'active',
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
      vertexLocation: 'us-central1',
    });
    const draft = makeCatalogModel({
      enabled: false,
      lifecycleStatus: 'draft',
      lastLiveTestStatus: null,
      routeSyncStatus: 'draft_not_routed',
    });
    const failed = makeCatalogModel({
      enabled: true,
      lifecycleStatus: 'active',
      lastLiveTestStatus: 'failed',
      lastLiveTestError: '403 Permission denied',
    });
    const drifted = makeCatalogModel({
      enabled: true,
      lifecycleStatus: 'active',
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'drift_missing_in_gateway',
    });

    expect(shouldExpandConnectionByDefault(healthy)).toBe(false);
    expect(shouldExpandConnectionByDefault(draft)).toBe(true);
    expect(shouldExpandConnectionByDefault(failed)).toBe(true);
    expect(shouldExpandConnectionByDefault(drifted)).toBe(true);

    const renderForm = (model: ModelCatalogEntry) =>
      renderWithProviders(
        createElement(ModelEditForm, {
          model,
          models: [model],
          onSaving: noop,
          onSaved: noopAsync,
          onDelete: noop,
        }),
        'org_admin',
        '/models',
      );

    const healthyHtml = renderForm(healthy);
    expect(healthyHtml).toContain('data-testid="model-connection-summary"');
    expect(healthyHtml).toContain('Vertex AI Model Garden');
    expect(healthyHtml).toContain('us-central1');
    expect(healthyHtml).toContain('Verified');
    expect(healthyHtml).toContain('data-testid="btn-toggle-edit-connection"');
    expect(healthyHtml).toContain('Edit connection');
    expect(healthyHtml).not.toContain('data-testid="model-connection-fields"');

    for (const unhealthy of [draft, failed, drifted]) {
      const html = renderForm(unhealthy);
      expect(html).toContain('data-testid="model-connection-fields"');
      expect(html).toContain('data-testid="model-backend-select"');
    }
  });
});
