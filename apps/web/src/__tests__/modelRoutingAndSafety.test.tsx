import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  NO_DOWNGRADE_SENTINEL,
  getRoleCapabilities,
  type ModelCatalogEntry,
  type ModelRoutingRulesResponse,
  type OpsSettings,
  type OrgNode,
  type UserRole,
} from '@agy/shared';
import { getModelRoutingRules, updateModelRoutingRules } from '../api/modelRouting';
import { BudgetSafetyCard, commitBudgetSafetySave } from '../components/guardrails/BudgetSafetyCard';
import {
  ModelRoutingView,
  buildRecommendedFailoverChain,
  buildRoutingUpdatePayload,
  compatibleTargetModels,
  computeCostSavingsPct,
  countPendingRoutingChanges,
  createRoutingDraft,
  isWireProtocolCompatible,
  normalizeRoutingModels,
  pickCheapestFlashModelId,
  resolveEffectiveDowngradeForRow,
  resolveEffectiveFailoverForRow,
} from '../components/models/ModelRoutingView';
import { FallbackEditor } from '../components/models/catalog/FallbackEditor';
import { ModelEditForm } from '../components/models/catalog/ModelEditForm';
import { ToastProvider } from '../components/ToastProvider';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    // @ts-expect-error restoring undefined window in node vitest environment
    delete globalThis.window;
  } else {
    globalThis.window = originalWindow;
  }
  vi.restoreAllMocks();
});

const noop = () => {};
const noopAsync = async () => {};

function withFakeWindow(pathname = '/models/routing') {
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
    userId: 'user-admin-1',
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

function renderWithProviders(node: ReactNode, role: UserRole = 'org_admin', pathname = '/models/routing'): string {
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

function makeCatalogModels(): ModelCatalogEntry[] {
  return [
    {
      modelId: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      provider: 'google',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'genai',
      inputUsdPer1m: 5.0,
      outputUsdPer1m: 20.0,
      cachedInputUsdPer1m: 1.25,
      thinkingOutputUsdPer1m: 20.0,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      tier: 'pro',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'genai',
      inputUsdPer1m: 2.0,
      outputUsdPer1m: 10.0,
      cachedInputUsdPer1m: 0.5,
      thinkingOutputUsdPer1m: 10.0,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: ['gemini-4-hydrogen'],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      tier: 'flash',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'genai',
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 2.0,
      cachedInputUsdPer1m: 0.125,
      thinkingOutputUsdPer1m: 2.0,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'gemini-4-hydrogen-lite',
      displayName: 'Gemini 4 Hydrogen Lite',
      provider: 'google',
      tier: 'flash_lite',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'genai',
      inputUsdPer1m: 0.15,
      outputUsdPer1m: 0.6,
      cachedInputUsdPer1m: 0.04,
      thinkingOutputUsdPer1m: 0.6,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: NO_DOWNGRADE_SENTINEL,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'claude-sonnet-5',
      displayName: 'Claude Sonnet 5',
      provider: 'anthropic',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'anthropic',
      inputUsdPer1m: 3.0,
      outputUsdPer1m: 15.0,
      cachedInputUsdPer1m: 0.3,
      thinkingOutputUsdPer1m: 15.0,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: 'claude-haiku-5',
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'claude-haiku-5',
      displayName: 'Claude Haiku 5',
      provider: 'anthropic',
      tier: 'flash',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'anthropic',
      inputUsdPer1m: 0.8,
      outputUsdPer1m: 4.0,
      cachedInputUsdPer1m: 0.08,
      thinkingOutputUsdPer1m: 4.0,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'draft-experimental',
      displayName: 'Draft Experimental',
      provider: 'google',
      tier: 'flash_lite',
      enabled: false,
      lifecycleStatus: 'draft',
      wireProtocol: 'genai',
      inputUsdPer1m: 0.01,
      outputUsdPer1m: 0.02,
      cachedInputUsdPer1m: 0.005,
      thinkingOutputUsdPer1m: 0.02,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: null,
      routeSyncStatus: 'draft_not_routed',
    },
  ];
}

function makeRoutingRulesResponse(models: readonly ModelCatalogEntry[]): ModelRoutingRulesResponse {
  return {
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: 'gemini-4-hydrogen',
    defaultFallbackModelIds: ['gemini-4-neon', 'gemini-4-hydrogen'],
    downgradeThresholdPct: 90,
    updatedAt: '2026-12-26T16:00:00Z',
    items: models
      .filter((m) => m.enabled)
      .map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        tier: m.tier,
        enabled: m.enabled,
        inputUsdPer1m: m.inputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        downgradeTargetModelId: m.downgradeTargetModelId,
        fallbackModelIds: [...(m.fallbackModelIds ?? [])],
      })),
  };
}

function makeOpsSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: 'gemini-4-hydrogen',
    defaultFallbackModelIds: ['gemini-4-neon', 'gemini-4-hydrogen'],
    failClosedOnRedisError: true,
    updatedAt: '2026-12-26T16:00:00Z',
    ...overrides,
  };
}

function makeOrgNode(overrides: Partial<OrgNode['policy']> = {}): OrgNode {
  return {
    orgId: 'org-acme',
    name: 'Acme Engineering',
    costCenter: 'CC-100',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-26T00:00:00Z',
    buCount: 1,
    teamCount: 2,
    userCount: 12,
    businessUnits: [],
    monthlySpendUsd: 400,
    monthlySpendMicroUsd: 400_000_000,
    inflightUsd: 0,
    baseLimitUsd: 5000,
    activeTopupUsd: 0,
    effectiveLimitUsd: 5000,
    topupExpiresAt: null,
    dailySpendUsd: 25,
    dailyLimitUsd: null,
    utilizationPct: 8,
    dailyUtilizationPct: null,
    status: 'healthy',
    requestCount: 120,
    downgradedCount: 0,
    blockedCount: 0,
    policy: {
      policyId: 'pol-org-acme',
      scopeType: 'org',
      scopeId: 'org-acme',
      monthlyUsdLimit: 5000,
      monthlyUncapped: false,
      dailyUsdLimit: null,
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
      downgradeMap: { 'legacy-model': 'legacy-flash' },
      tempTopupUsd: 0,
      tempTopupExpiresAt: null,
      resetTimezone: 'UTC',
      enforcementMode: 'enforce',
      defaultMemberDailyUsdLimit: 25,
      defaultMemberMonthlyUsdLimit: 200,
      defaultMemberMonthlyUncapped: false,
      updatedBy: 'admin@acme.example',
      updatedAt: '2026-12-26T00:00:00Z',
      ...overrides,
    },
  };
}

describe('modelRouting API client', () => {
  it('fetches GET /api/v1/models/routing-rules and persists PUT /api/v1/models/routing-rules', async () => {
    const models = makeCatalogModels();
    const rules = makeRoutingRulesResponse(models);
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify(rules), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const fetched = await getModelRoutingRules();
    expect(fetched.defaultDowngradeModelId).toBe('gemini-4-hydrogen');
    expect(fetched.defaultFallbackModelIds).toEqual(['gemini-4-neon', 'gemini-4-hydrogen']);

    const updatePayload = {
      autoDowngradeEnabled: true,
      defaultDowngradeModelId: 'gemini-4-hydrogen-lite',
      defaultFallbackModelIds: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-hydrogen-lite'],
      overrides: [
        { modelId: 'gemini-4-carbon', downgradeTargetModelId: null, fallbackModelIds: [] },
        { modelId: 'gemini-4-hydrogen-lite', downgradeTargetModelId: NO_DOWNGRADE_SENTINEL, fallbackModelIds: [] },
        { modelId: 'claude-sonnet-5', downgradeTargetModelId: 'claude-haiku-5', fallbackModelIds: ['claude-haiku-5'] },
      ],
    };
    await updateModelRoutingRules(updatePayload);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ url: '/api/v1/models/routing-rules', method: 'GET', body: undefined });
    expect(calls[1]).toEqual({
      url: '/api/v1/models/routing-rules',
      method: 'PUT',
      body: updatePayload,
    });
  });
});

describe('ModelRoutingView logic: auto-pick, auto-fill, overrides, wire compatibility & payload', () => {
  const catalog = makeCatalogModels();
  const rules = makeRoutingRulesResponse(catalog);
  const normalized = normalizeRoutingModels(rules, catalog);
  const byId = new Map(normalized.map((m) => [m.modelId, m]));

  it('auto-picks the cheapest active Flash/Flash-Lite model and ignores unverified drafts', () => {
    expect(pickCheapestFlashModelId(normalized)).toBe('gemini-4-hydrogen-lite');
  });

  it('auto-fills up to 3 active verified failover models ordered balanced -> economy', () => {
    const chain = buildRecommendedFailoverChain(normalized);
    expect(chain).toEqual(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-hydrogen-lite']);
    expect(chain).not.toContain('draft-experimental');
  });

  it('filters compatible wire protocols and computes accurate cost savings', () => {
    expect(isWireProtocolCompatible('genai', 'genai')).toBe(true);
    expect(isWireProtocolCompatible('genai', 'anthropic')).toBe(false);
    expect(isWireProtocolCompatible('anthropic', 'genai')).toBe(false);
    expect(isWireProtocolCompatible('openai', 'genai')).toBe(true);

    const claudeTargets = compatibleTargetModels(byId.get('claude-sonnet-5')!, normalized).map((m) => m.modelId);
    expect(claudeTargets).toEqual([
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-hydrogen-lite',
    ]);

    const geminiTargets = compatibleTargetModels(byId.get('gemini-4-carbon')!, normalized).map((m) => m.modelId);
    expect(geminiTargets).toEqual(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-hydrogen-lite']);

    // Carbon ($20 out) -> Hydrogen ($2 out) = 90% savings
    expect(computeCostSavingsPct(byId.get('gemini-4-carbon')!, byId.get('gemini-4-hydrogen')!)).toBe(90);
    // Hydrogen ($2 out) -> Neon ($10 out) is NOT cheaper -> null
    expect(computeCostSavingsPct(byId.get('gemini-4-hydrogen')!, byId.get('gemini-4-neon')!)).toBeNull();
  });

  it('resolves global, custom, never (__none__), economy floor, and off downgrade rules accurately', () => {
    const draft = createRoutingDraft(rules, normalized);

    // Carbon inherits global default (Hydrogen): saves 90%
    expect(resolveEffectiveDowngradeForRow(byId.get('gemini-4-carbon')!, draft, byId)).toEqual({
      targetId: 'gemini-4-hydrogen',
      source: 'global',
      savingsPct: 90,
    });

    // Claude Sonnet custom Claude Haiku target is skipped on Antigravity (GenAI) calls
    expect(resolveEffectiveDowngradeForRow(byId.get('claude-sonnet-5')!, draft, byId)).toEqual({
      targetId: null,
      source: 'protocol_mismatch',
      savingsPct: null,
    });

    // Hydrogen Lite explicitly marked Never downgrade ('__none__')
    expect(resolveEffectiveDowngradeForRow(byId.get('gemini-4-hydrogen-lite')!, draft, byId)).toEqual({
      targetId: null,
      source: 'never',
      savingsPct: null,
    });

    // Hydrogen itself equals the global target -> economy floor
    expect(resolveEffectiveDowngradeForRow(byId.get('gemini-4-hydrogen')!, draft, byId)).toEqual({
      targetId: null,
      source: 'economy_floor',
      savingsPct: null,
    });

    // Claude model inheriting Gemini global default works for Antigravity (GenAI) calls
    const mismatchDraft = {
      ...draft,
      overrides: {
        ...draft.overrides,
        'claude-sonnet-5': { downgradeTargetModelId: null, fallbackModelIds: [] },
      },
    };
    expect(resolveEffectiveDowngradeForRow(byId.get('claude-sonnet-5')!, mismatchDraft, byId)).toEqual({
      targetId: 'gemini-4-hydrogen',
      source: 'global',
      savingsPct: 87,
    });

    // When auto-downgrade is disabled -> off
    const offDraft = { ...draft, autoDowngradeEnabled: false };
    expect(resolveEffectiveDowngradeForRow(byId.get('gemini-4-carbon')!, offDraft, byId)).toEqual({
      targetId: null,
      source: 'off',
      savingsPct: null,
    });
  });

  it('resolves global vs custom failover chains and builds minimal PUT payloads for dirty changes', async () => {
    const saved = createRoutingDraft(rules, normalized);

    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-carbon')!, saved)).toEqual({
      chain: ['gemini-4-neon', 'gemini-4-hydrogen'],
      isCustom: false,
    });
    // Neon has custom fallback ['gemini-4-hydrogen']
    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-neon')!, saved)).toEqual({
      chain: ['gemini-4-hydrogen'],
      isCustom: true,
    });
    // Hydrogen follows global chain but omits itself
    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-hydrogen')!, saved)).toEqual({
      chain: ['gemini-4-neon'],
      isCustom: false,
    });

    const dirty = {
      ...saved,
      defaultDowngradeModelId: pickCheapestFlashModelId(normalized),
      defaultFallbackModelIds: buildRecommendedFailoverChain(normalized),
      overrides: {
        ...saved.overrides,
        'gemini-4-carbon': {
          downgradeTargetModelId: NO_DOWNGRADE_SENTINEL,
          fallbackModelIds: ['gemini-4-neon'],
        },
        'gemini-4-neon': {
          downgradeTargetModelId: null,
          fallbackModelIds: [],
        },
      },
    };

    expect(countPendingRoutingChanges(saved, dirty)).toBe(4);
    const payload = buildRoutingUpdatePayload(saved, dirty);
    expect(payload.autoDowngradeEnabled).toBe(true);
    expect(payload.defaultDowngradeModelId).toBe('gemini-4-hydrogen-lite');
    expect(payload.defaultFallbackModelIds).toEqual([
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-hydrogen-lite',
    ]);
    expect(payload.overrides).toEqual([
      {
        modelId: 'gemini-4-carbon',
        downgradeTargetModelId: '__none__',
        fallbackModelIds: ['gemini-4-neon'],
      },
      {
        modelId: 'gemini-4-neon',
        downgradeTargetModelId: null,
        fallbackModelIds: [],
      },
    ]);

    let capturedPut: { url: string; method?: string; body?: unknown } | null = null;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedPut = {
        url: String(url),
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      return new Response(JSON.stringify(rules), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await updateModelRoutingRules(payload);
    expect(capturedPut).toEqual({
      url: '/api/v1/models/routing-rules',
      method: 'PUT',
      body: payload,
    });
  });
});

describe('ModelRoutingView rendering', () => {
  const catalog = makeCatalogModels();
  const rules = makeRoutingRulesResponse(catalog);
  const normalized = normalizeRoutingModels(rules, catalog);

  it('renders both top cards, 1-click preset buttons, active models matrix, inline failover editor, and sticky save bar', () => {
    const saved = createRoutingDraft(rules, normalized);
    const dirtyDraft = {
      ...saved,
      defaultDowngradeModelId: 'gemini-4-hydrogen-lite',
    };

    const html = renderWithProviders(
      createElement(ModelRoutingView, {
        initialRules: rules,
        initialModels: catalog,
        initialDraft: dirtyDraft,
        initialEditingFailoverId: 'gemini-4-carbon',
      }),
    );

    // Top Card 1: Budget auto-downgrade
    expect(html).toContain('data-testid="routing-downgrade-card"');
    expect(html).toContain('data-testid="routing-auto-downgrade-toggle"');
    expect(html).toContain('At 90% cap');
    expect(html).toContain('href="/budgets/policies"');
    expect(html).toContain('data-testid="routing-downgrade-flow"');
    expect(html).toContain('Frontier / Pro model');
    expect(html).toContain('data-testid="btn-auto-pick-flash"');
    expect(html).toContain('Auto-pick cheapest Flash');
    expect(html).toContain('Applies to every active model unless customized below. Economy models stay as-is.');

    // Top Card 2: Error failover chain
    expect(html).toContain('data-testid="routing-failover-card"');
    expect(html).toContain('Model error / 429');
    expect(html).toContain('data-testid="btn-auto-fill-failover"');
    expect(html).toContain('Auto-fill recommended');
    expect(html).toContain('data-testid="routing-add-global-fallback"');
    expect(html).toContain('Tried automatically in order when any model hits a rate limit or upstream error.');

    // Bottom Full-Width Matrix Card
    expect(html).toContain('data-testid="routing-models-matrix-card"');
    expect(html).toContain('Active models routing overview');
    expect(html).toContain('data-testid="row-downgrade-select-gemini-4-carbon"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('Global default (Gemini 4 Hydrogen Lite)');
    expect(html).toContain('Never downgrade');
    expect(html).toContain('data-testid="row-savings-chip-gemini-4-carbon"');
    expect(html).toContain('Saves 97%');
    expect(html).toContain('data-testid="row-downgrade-warning-claude-sonnet-5"');
    expect(html).toContain('Not used for Antigravity calls. Choose a Gemini target.');

    // Global vs Custom failover badges & inline failover editor
    expect(html).toContain('data-testid="row-failover-source-gemini-4-carbon"');
    expect(html).toContain('data-testid="row-failover-source-gemini-4-neon"');
    expect(html).toContain('data-testid="btn-reset-failover-gemini-4-neon"');
    expect(html).toContain('data-testid="row-failover-editor-gemini-4-carbon"');
    expect(html).toContain('Custom error failover chain for Gemini 4 Carbon');

    // Sticky Save Bar appears when dirty
    expect(html).toContain('data-testid="routing-sticky-save-bar"');
    expect(html).toContain('1 pending change');
    expect(html).toContain('data-testid="btn-discard-routing"');
    expect(html).toContain('data-testid="btn-save-routing"');
    expect(html).toContain('Save routing rules');
  });

  it('renders read-only mode for non-admin roles without edit buttons or sticky save bar', () => {
    const html = renderWithProviders(
      createElement(ModelRoutingView, {
        initialRules: rules,
        initialModels: catalog,
      }),
      'finops_viewer',
    );
    expect(html).toContain('data-testid="ops-readonly-banner"');
    expect(html).not.toContain('data-testid="btn-auto-pick-flash"');
    expect(html).not.toContain('data-testid="btn-auto-fill-failover"');
    expect(html).not.toContain('data-testid="routing-sticky-save-bar"');
  });
});

describe('BudgetSafetyCard global downgrade fix & routing link', () => {
  const models = makeCatalogModels();
  const org = makeOrgNode();

  it('shows read-only auto-downgrade target, global failover summary, and links to /models/routing', () => {
    const settings = makeOpsSettings({
      defaultDowngradeModelId: 'gemini-4-hydrogen',
      defaultFallbackModelIds: ['gemini-4-neon', 'gemini-4-hydrogen-lite'],
    });
    const html = renderWithProviders(
      createElement(BudgetSafetyCard, {
        settings,
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
        org,
        models,
      }),
      'org_admin',
      '/budgets/policies',
    );

    expect(html).toContain('data-testid="budget-safety-card"');
    expect(html).toContain('data-testid="budget-safety-downgrade-summary"');
    expect(html).toContain('Gemini 4 Hydrogen');
    expect(html).not.toContain('data-testid="guardrails-downgrade-target"');
    expect(html).toContain('data-testid="budget-safety-failover-summary"');
    expect(html).toContain('Gemini 4 Neon');
    expect(html).toContain('Gemini 4 Hydrogen Lite');
    expect(html).toContain('data-testid="budget-safety-manage-routing-link"');
    expect(html).toContain('href="/models/routing"');
    expect(html).toContain('Manage in Models → Routing &amp; fallbacks');
  });

  it('saves defaultDowngradeModelId via updateOpsSettings without touching org.policy.downgradeMap', async () => {
    const settings = makeOpsSettings({ defaultDowngradeModelId: 'gemini-4-hydrogen' });
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, method: init?.method, body });
      if (url === '/api/v1/ops/settings') {
        return new Response(
          JSON.stringify({
            ...settings,
            defaultDowngradeModelId: body?.defaultDowngradeModelId ?? null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const savedSpy = vi.fn();
    const reloadTreeSpy = vi.fn(async () => {});
    const refreshSpy = vi.fn(async () => {});

    const res = await commitBudgetSafetySave({
      settings,
      org,
      draft: {
        mode: 'enforce',
        cheaper: true,
        target: 'gemini-4-hydrogen-lite',
        failClosed: true,
      },
      savedMode: 'enforce',
      savedTarget: 'gemini-4-hydrogen',
      onSaved: savedSpy,
      reloadTree: reloadTreeSpy,
      refresh: refreshSpy,
    });

    expect(res).toEqual({ settingsUpdated: true, orgPolicyUpdated: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/v1/ops/settings');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({
      autoDowngradeEnabled: true,
      defaultDowngradeModelId: 'gemini-4-hydrogen-lite',
      failClosedOnRedisError: true,
      expectedUpdatedAt: settings.updatedAt,
    });
    expect(savedSpy).toHaveBeenCalledTimes(1);
    expect(reloadTreeSpy).not.toHaveBeenCalled();
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Changing enforcementMode updates org policy while keeping downgradeMap untouched
    calls.length = 0;
    const modeRes = await commitBudgetSafetySave({
      settings,
      org,
      draft: {
        mode: 'shadow',
        cheaper: true,
        target: 'gemini-4-hydrogen',
        failClosed: true,
      },
      savedMode: 'enforce',
      savedTarget: 'gemini-4-hydrogen',
      onSaved: savedSpy,
      reloadTree: reloadTreeSpy,
      refresh: refreshSpy,
    });

    expect(modeRes).toEqual({ settingsUpdated: false, orgPolicyUpdated: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/v1/budgets/org/org-acme');
    expect(calls[0]?.body?.enforcementMode).toBe('shadow');
    expect(calls[0]?.body?.downgradeMap).toEqual({ 'legacy-model': 'legacy-flash' });
    expect(reloadTreeSpy).toHaveBeenCalledTimes(1);

    // Regression guard: BudgetSafetyCard must never rebuild downgradeMap from draft.target
    const source = readFileSync(
      resolve(import.meta.dirname, '../components/guardrails/BudgetSafetyCard.tsx'),
      'utf8',
    );
    expect(source).not.toContain('commonCheaperModel');
    expect(source).toContain('defaultDowngradeModelId');
  });
});

describe('ModelEditForm & FallbackEditor global default messaging', () => {
  const models = makeCatalogModels();

  it('distinguishes Follow global default, Never downgrade (__none__), and explicit targets in ModelEditForm', () => {
    const html = renderWithProviders(
      createElement(ModelEditForm, {
        model: models[0]!, // Gemini 4 Carbon (downgradeTargetModelId: null, fallbackModelIds: [])
        models,
        globalDowngradeModelId: 'gemini-4-hydrogen',
        globalFallbackModelIds: ['gemini-4-neon', 'gemini-4-hydrogen'],
        onSaving: noop,
        onSaved: noopAsync,
        onDelete: noop,
      }),
      'org_admin',
      '/models',
    );

    expect(html).toContain('data-testid="model-downgrade-target"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('Follow global default (Gemini 4 Hydrogen)');
    expect(html).toContain('Using global error failover chain');
    expect(html).toContain('Gemini 4 Neon');
    expect(html).toContain('href="/models/routing"');

    // Never downgrade sentinel must not be mislabeled as "currently unavailable"
    const neverHtml = renderWithProviders(
      createElement(ModelEditForm, {
        model: models[3]!, // Gemini 4 Hydrogen Lite (downgradeTargetModelId: '__none__')
        models,
        globalDowngradeModelId: 'gemini-4-hydrogen',
        globalFallbackModelIds: ['gemini-4-neon'],
        onSaving: noop,
        onSaved: noopAsync,
        onDelete: noop,
      }),
      'org_admin',
      '/models',
    );
    expect(neverHtml).not.toContain('currently unavailable');
    expect(neverHtml).toContain('data-testid="model-downgrade-target"');
    expect(neverHtml).toContain('Never downgrade');
  });

  it('renders FallbackEditor global hint safely even outside RouterProvider', () => {
    const html = renderToStaticMarkup(
      createElement(FallbackEditor, {
        model: models[0]!,
        models,
        value: [],
        onChange: noop,
        globalFallbackNames: ['Gemini 4 Neon', 'Gemini 4 Hydrogen'],
      }),
    );

    expect(html).toContain('data-testid="fallback-editor-global-hint"');
    expect(html).toContain('Using global error failover chain');
    expect(html).toContain('Gemini 4 Neon');
    expect(html).toContain('Gemini 4 Hydrogen');
    expect(html).toContain('href="/models/routing"');
  });
});
