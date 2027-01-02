import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type BudgetRunwayRow,
  type ChargebackReportResponse,
  type FinOpsEfficiencyResponse,
  type HierarchyTreeResponse,
  type ModelCatalogEntry,
  type ModelRoutingRulesResponse,
  type ToolUsageAnalyticsResponse,
  type UserRole,
} from '@agy/shared';
import type { ExtendedTokenUsageAnalyticsResponse } from '../api/client';
import type { Request } from '../components/finops/useRequest';

type MockRequestResolver = (key: string | null, loaderSource: string) => Request<unknown>;

const state = vi.hoisted(() => ({
  requestResolver: null as MockRequestResolver | null,
  toolAnalyticsCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../components/finops/useRequest', () => ({
  useRequest: (key: string | null, load: (signal: AbortSignal) => Promise<unknown>) => {
    if (state.requestResolver) return state.requestResolver(key, load.toString());
    return { data: null, loading: false, error: null, reload: () => {} };
  },
}));

vi.mock('../components/ui/useLoad', () => ({
  useLoad: () => ({ data: null, loading: false, error: null, reload: () => {} }),
}));

import { buildToolAnalyticsExportCsvUrl } from '../api/client';
import { StatementCard } from '../components/chargeback/StatementCard';
import {
  buildClientSurfaceFilterOptions,
  formatClientSurfaceLabel,
} from '../components/costs/costsUtils';
import { CostsRequestsView } from '../components/costs/CostsRequestsView';
import { CostsToolsView } from '../components/costs/CostsToolsView';
import {
  BUILTIN_FALLBACK_CHAINS,
  ModelRoutingView,
  buildProtocolCompatibilityChips,
  createRoutingDraft,
  normalizeRoutingModels,
  resolveBuiltInFallbackChains,
  resolveEffectiveFailoverForRow,
  type RoutingRulesWithBuiltIns,
} from '../components/models/ModelRoutingView';
import { formatCostDelta, usd, usdShort } from '../components/models/evaluations/evalModel';
import { LaunchBar } from '../components/models/evaluations/LaunchBar';
import { RunEnded } from '../components/models/evaluations/RunStates';
import { roughUsd } from '../components/models/evaluations/launcherModel';
import { formatPickUsd } from '../components/models/evaluations/WorkCard';
import { ToastProvider } from '../components/ToastProvider';
import { AdoptionPage } from '../pages/AdoptionPage';
import { BudgetsPage, clock, findRunwayUserInDirectory } from '../pages/BudgetsPage';
import { ChargebackPage } from '../pages/ChargebackPage';
import { CostsPage } from '../pages/CostsPage';
import { ModelsPage } from '../pages/ModelsPage';
import { SavingsPage } from '../pages/SavingsPage';
import { RouterProvider } from '../router';
import { DisplayCurrencyProvider, SessionContext, type Session } from '../session';
import { setActiveDisplayCurrency } from '../utils/format';

const WEB_ROOT = resolve(import.meta.dirname, '../..');

function makeTree(): HierarchyTreeResponse {
  return {
    billingMonth: '2026-12',
    generatedAt: '2026-12-15T12:00:00Z',
    organizations: [
      {
        orgId: 'org-acme',
        name: 'Acme Corp',
        active: true,
        status: 'active',
        monthlySpendUsd: 120,
        activeTopupUsd: 0,
        effectiveLimitUsd: 1000,
        policy: {
          scopeType: 'org',
          scopeId: 'org-acme',
          monthlyLimitUsd: 1000,
          monthlyUncapped: false,
          warnPct: 75,
          downgradePct: 90,
          hardStopPct: 100,
          enforcementMode: 'enforce',
          downgradeMap: {},
        },
        businessUnits: [],
      },
    ],
  } as unknown as HierarchyTreeResponse;
}

function makeSession(overrides: {
  role?: UserRole;
  tree?: HierarchyTreeResponse | null;
  treeError?: string | null;
  capabilities?: Partial<Session['capabilities']>;
} = {}): Session {
  const role = overrides.role ?? 'org_admin';
  const can = getRoleCapabilities(role);
  const capabilities = {
    authMode: 'local',
    seedMode: 'none',
    enableGatewaySimulator: false,
    liveGatewayConnected: true,
    telemetrySource: 'bigquery',
    socViewerEnabled: true,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'standalone_local',
    oidcSsoReady: false,
    oidcProviderLabel: 'SSO',
    unmappedUserPolicy: 'block',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: false,
    displayCurrency: 'USD',
    exchangeRateToUsd: 1,
    orgTimeZone: 'UTC',
    billingCycleStartDay: 1,
    copilotEnabled: true,
    claudeCodeEnabled: true,
    codexEnabled: true,
    ...overrides.capabilities,
  } as Session['capabilities'];
  return {
    capabilities,
    whoAmI: {
      authenticated: true,
      user: {
        userId: 'u-1',
        email: 'admin@example.com',
        displayName: 'Admin',
        role,
        orgId: 'org-acme',
        buId: null,
        teamId: null,
      },
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: null,
    localAuthEnabled: true,
    role,
    can,
    access: {
      role,
      canTestModels: true,
      modelGardenMaasOnly: false,
    },
    userId: 'u-1',
    email: 'admin@example.com',
    teamId: null,
    buId: null,
    tree: 'tree' in overrides ? (overrides.tree ?? null) : makeTree(),
    treeError: overrides.treeError ?? null,
    reloadTree: vi.fn(async () => {}),
    inboxCounts: null,
    refreshInbox: vi.fn(),
    refresh: vi.fn(async () => {}),
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function renderWithProviders(node: ReactNode, session: Session, path = '/'): string {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const parsed = new URL(path, 'https://console.example.com');
  (globalThis as { window?: unknown }).window = {
    location: {
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      href: parsed.href,
      origin: parsed.origin,
    },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  try {
    return renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(
            SessionContext.Provider,
            { value: session },
            createElement(DisplayCurrencyProvider, {
              currency: session.capabilities.displayCurrency,
              rate: session.capabilities.exchangeRateToUsd,
              children: node,
            }),
          ),
        ),
      ),
    );
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
}

function makeChargebackStub(): ChargebackReportResponse {
  return {
    scope: { scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme Corp' },
    range: 'mtd',
    month: '2026-12',
    billingPeriodStart: '2026-12-01T00:00:00Z',
    billingPeriodEnd: '2027-01-01T00:00:00Z',
    timezone: 'UTC',
    summary: {
      totalActualSpendUsd: 420.5,
      totalEffectiveBudgetUsd: 1000,
      totalListCostUsd: 420.5,
      totalFocusRows: 12,
      totalRequests: 100,
      totalTokens: 50_000,
      paygVsSeatsSavingsUsd: 0,
      discountSavingsUsd: 0,
      cacheSavingsUsd: 0,
    },
    rows: [],
    focusPreview: [],
    dataUnavailable: false,
    degraded: false,
  } as unknown as ChargebackReportResponse;
}

function makeEfficiencyStub(): FinOpsEfficiencyResponse {
  return {
    generatedAt: '2026-12-20T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme Corp' },
    source: 'sql',
    range: '30d',
    month: null,
    timezone: 'UTC',
    thresholds: {
      cacheTargetPct: 70,
      runawayHourlyUsdThreshold: 25,
      runawayHourlyReqThreshold: 200,
    },
    kpis: {
      blendedUsdPer1mTokens: 4.2,
      previousBlendedUsdPer1mTokens: 4.8,
      thinkingTaxUsd: 90,
      thinkingCostSharePct: 10,
      thinkingToOutputRatio: 0.2,
      cacheHitRatePct: 35,
      missedCacheOpportunityUsd: 40,
      longContextCliffRequests: 0,
      longContextCliffUsd: 0,
      contextBloat100kRequests: 0,
      frictionEventsCount: 0,
      frictionBreakdown: {
        modelArmor400: 0,
        policy403: 0,
        budget429: 0,
        disconnect499: 0,
        upstream5xx: 0,
      },
    },
    modelEfficiency: [],
    effortBreakdown: [],
    unitEconomicsDaily: [],
    concentration: {
      activeUsersCount: 5,
      top10PctUserCount: 1,
      top10PctSpendShare: 50,
      top20PctUserCount: 1,
      top20PctSpendShare: 50,
      giniCoefficient: 0.2,
      medianUserSpendUsd: 50,
      p90UserSpendUsd: 100,
      outlierThresholdUsd: 200,
      outlierUsersCount: 0,
      paretoCurve: [],
    },
    runawayBursts: [],
    varianceAttribution: {
      currentPeriodUsd: 300,
      previousPeriodUsd: 250,
      totalDeltaUsd: 50,
      totalDeltaPct: 20,
      topScopeDrivers: [],
      topModelDrivers: [],
      topOutlierUsers: [],
    },
    recommendations: [],
    whatIfBaseline: {
      monthlyScaleFactor: 1,
      currentMonthlySpendUsd: 300,
      currentCacheHitRatePct: 35,
      currentThinkingCostUsd: 90,
      currentFrontierUsd: 150,
      activeUsersCount: 5,
      activeUserMonthlySpendsUsd: [100, 50, 50, 50, 50],
      models: [],
      targetEconomyModels: [
        {
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          inputUsdPer1m: 0.5,
          cachedInputUsdPer1m: 0.05,
          outputUsdPer1m: 2,
          thinkingOutputUsdPer1m: 2,
        },
      ],
    },
    dataUnavailable: false,
    degraded: false,
  } as unknown as FinOpsEfficiencyResponse;
}

function makeUsageStub(): ExtendedTokenUsageAnalyticsResponse {
  return {
    scope: { scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme Corp', effectiveLimitUsd: 1000, monthlyUncapped: false },
    range: '30d',
    timezone: 'UTC',
    activeSource: 'custom_logs',
    summary: { totalUsd: 300, totalTokens: 20_000, totalRequests: 50, inputTokens: 10_000, outputTokens: 10_000, cachedInputTokens: 0, thinkingTokens: 0 },
    adoption: { activeUsersCount: 5, activeUsers7dCount: 4, activeUsers28dCount: 5, provisionedUsersCount: 10, adoptionRatePct: 50 },
    dailySeries: [{ date: '2026-12-15', totalUsd: 10, requestCount: 2, totalTokens: 1000, inputTokens: 500, outputTokens: 500, cachedInputTokens: 0, thinkingTokens: 0 }],
    children: [],
    childrenTotal: 0,
    byModel: [],
    bySurface: [],
    byProvider: [],
    dataUnavailable: false,
    degraded: false,
  } as unknown as ExtendedTokenUsageAnalyticsResponse;
}

function makeToolUsageStub(): ToolUsageAnalyticsResponse {
  return {
    scope: { scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme Corp' },
    range: 'custom',
    timezone: 'UTC',
    summary: {
      totalInvocations: 15,
      distinctToolsUsed: 3,
      successRatePct: 93.3,
      errorCount: 1,
      deniedCount: 0,
      canceledCount: 0,
      mcpInvocations: 4,
      activeMcpServers: 1,
      mcpSharePct: 26.7,
      p50DurationMs: 120,
      p95DurationMs: 300,
      avgLlmCallsPerAgentTurn: 2,
      totalAgentTurns: 8,
      estimatedToolTokenTaxUsd: 1.5,
      toolSchemaEstTokens: 5_000,
      toolResultEstTokens: 2_000,
    },
    coverage: { truncated: false, activeUsersCount: 4, telemetryUsersCount: 2, coveragePct: 50, gatewayEvents: 10, otlpEvents: 5, bySurface: [] },
    dailyTrend: [],
    categoryMix: [],
    topTools: [],
    mcpServers: [],
    byScope: [],
    clientFleet: [],
    hookOutcomes: [],
    tablePagination: { page: 1, pageSize: 25, totalTools: 0, totalPages: 1 },
    dataUnavailable: false,
    degraded: false,
  } as unknown as ToolUsageAnalyticsResponse;
}

afterEach(() => {
  state.requestResolver = null;
  state.toolAnalyticsCalls = [];
  setActiveDisplayCurrency('USD', 1);
  vi.restoreAllMocks();
});

describe('WEB-04: inline LoadError with stale data and treeError guards', () => {
  it('renders inline LoadError over dimmed stale data on ChargebackPage, AdoptionPage, and SavingsPage', () => {
    const session = makeSession();

    state.requestResolver = (_key, src) => {
      if (src.includes('getFinOpsChargeback')) {
        return { data: makeChargebackStub(), loading: false, error: 'Chargeback timeout', reload: () => {} };
      }
      if (src.includes('getFinOpsEfficiency')) {
        return { data: makeEfficiencyStub(), loading: false, error: 'Savings timeout', reload: () => {} };
      }
      if (src.includes('getToolUsageAnalytics')) {
        return { data: makeToolUsageStub(), loading: false, error: 'Tools timeout', reload: () => {} };
      }
      if (src.includes('getUsageAnalytics')) {
        return { data: makeUsageStub(), loading: false, error: 'Adoption timeout', reload: () => {} };
      }
      return { data: null, loading: false, error: null, reload: () => {} };
    };

    const cbHtml = renderWithProviders(createElement(ChargebackPage), session, '/chargeback');
    expect(cbHtml).toContain('role="alert"');
    expect(cbHtml).toContain('Chargeback timeout');
    expect(cbHtml).toContain('opacity-60');

    const adoptionPeopleHtml = renderWithProviders(createElement(AdoptionPage), session, '/adoption');
    expect(adoptionPeopleHtml).toContain('role="alert"');
    expect(adoptionPeopleHtml).toContain('Adoption timeout');
    expect(adoptionPeopleHtml).toContain('opacity-60');

    const adoptionToolsHtml = renderWithProviders(createElement(AdoptionPage), session, '/adoption/tools');
    expect(adoptionToolsHtml).toContain('role="alert"');
    expect(adoptionToolsHtml).toContain('Tools timeout');
    expect(adoptionToolsHtml).toContain('opacity-60');

    const savingsHtml = renderWithProviders(createElement(SavingsPage), session, '/savings');
    expect(savingsHtml).toContain('role="alert"');
    expect(savingsHtml).toContain('Savings timeout');
    expect(savingsHtml).toContain('opacity-60');
  });

  it('renders treeError LoadError instead of infinite skeletons when hierarchy fails', () => {
    const brokenSession = makeSession({ tree: null, treeError: 'Hierarchy unavailable' });

    for (const [el, path] of [
      [createElement(ChargebackPage), '/chargeback'],
      [createElement(AdoptionPage), '/adoption'],
      [createElement(SavingsPage), '/savings'],
    ] as const) {
      const html = renderWithProviders(el, brokenSession, path);
      expect(html).toContain('role="alert"');
      expect(html).toContain('Hierarchy unavailable');
      expect(html).not.toContain('label="Loading"');
    }
  });
});

describe('WEB-06: evaluations currency formatting delegates to formatDisplayCurrency', () => {
  it('preserves USD output and converts accurately for THB and JPY', () => {
    setActiveDisplayCurrency('USD', 1);
    expect(usd(0)).toBe('$0.00');
    expect(usd(0.0004)).toBe('<$0.001');
    expect(usd(0.053)).toBe('$0.053');
    expect(usd(82.1)).toBe('$82.10');
    expect(usdShort(2)).toBe('$2');
    expect(usdShort(2.5)).toBe('$2.50');
    expect(formatCostDelta(0, null)).toBe('$0.00');
    expect(formatPickUsd(0.0916, [0.0916, 0.1123])).toBe('$0.09');
    expect(formatPickUsd(0.0916, [0.0916, 0.0942])).toBe('$0.092');

    setActiveDisplayCurrency('THB', 35);
    expect(usd(0)).toBe('฿0');
    expect(usd(1)).toBe('฿35.00');
    expect(usd(10)).toBe('฿350');
    expect(usdShort(10)).toBe('฿350');
    expect(formatCostDelta(0, null)).toBe('฿0');
    expect(formatPickUsd(0.05, [0.05, 0.1])).toBe('฿1.75');
    expect(roughUsd(2)).toBe('฿70');

    setActiveDisplayCurrency('JPY', 150);
    expect(usd(1)).toBe('¥150');
    expect(usdShort(2)).toBe('¥300');
  });

  it('renders local currency estimate and explicit USD input label in LaunchBar when THB is active', () => {
    setActiveDisplayCurrency('THB', 35);
    const session = makeSession({ capabilities: { displayCurrency: 'THB', exchangeRateToUsd: 35 } });
    const html = renderWithProviders(
      createElement(LaunchBar, {
        models: [],
        attempts: 0,
        cost: { usd: 0, priced: 0, unpriced: 0, bySetting: [] },
        mostUsd: 0,
        limit: '10',
        onLimit: () => {},
        limitUsd: 10,
        maxUsd: 50,
        ways: [],
        onWay: () => {},
        lines: [],
        problem: null,
        starting: false,
        onStart: () => {},
      }),
      session,
      '/models/evaluations',
    );
    expect(html).toContain('฿0');
    expect(html).toContain('Your limit (USD)');
    expect(html).not.toContain('>$0<');

    const runEndedHtml = renderWithProviders(
      createElement(RunEnded, {
        run: {
          runId: 'run-cap',
          status: 'completed',
          statusReason: 'Stopped at spend limit',
          harness: 'agy',
          completedTrials: 1,
          maxBudgetUsd: 10,
          totalCostUsd: 10,
          trials: [{ status: 'skipped' }],
        } as never,
        busy: null,
        maxBudgetUsd: 25,
        onResumed: () => {},
      }),
      session,
      '/models/evaluations',
    );
    expect(runEndedHtml).toContain('New limit in USD (up to $25)');
    expect(runEndedHtml).not.toContain('up to ฿875');
  });
});

describe('WEB-07: custom date-range from/to forwarding for tool usage analytics & export', () => {
  it('includes from and to in AdoptionPage tool CSV export and buildToolAnalyticsExportCsvUrl', () => {
    const url = buildToolAnalyticsExportCsvUrl({
      scopeType: 'org',
      scopeId: 'org-acme',
      range: 'custom',
      from: '2026-12-01',
      to: '2026-12-10',
    });
    expect(url).toContain('range=custom');
    expect(url).toContain('from=2026-12-01');
    expect(url).toContain('to=2026-12-10');

    const adoptionSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/AdoptionPage.tsx'), 'utf8');
    const startIdx = adoptionSrc.indexOf('buildToolAnalyticsExportCsvUrl({');
    expect(startIdx).toBeGreaterThan(-1);
    const endIdx = adoptionSrc.indexOf('});', startIdx);
    const exportBlock = adoptionSrc.slice(startIdx, endIdx);
    expect(exportBlock).toContain('from');
    expect(exportBlock).toContain('to');

    const costsSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/CostsPage.tsx'), 'utf8');
    expect(costsSrc).toContain('buildToolAnalyticsExportCsvUrl');
    const toolChartsSrc = readFileSync(resolve(WEB_ROOT, 'src/components/costs/ToolCharts.tsx'), 'utf8');
    expect(toolChartsSrc).toContain('periodQueryParams');
  });
});

describe('WEB-08 & WEB-24: multi-tool routing chips, API fallback chains, labels, and app filters', () => {
  const catalog: ModelCatalogEntry[] = [
    {
      modelId: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      provider: 'google',
      tier: 'frontier',
      enabled: true,
      inputUsdPer1m: 4,
      outputUsdPer1m: 20,
      lifecycleStatus: 'active',
    } as ModelCatalogEntry,
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      tier: 'flash',
      enabled: true,
      inputUsdPer1m: 0.5,
      outputUsdPer1m: 2,
      lifecycleStatus: 'active',
    } as ModelCatalogEntry,
    {
      modelId: 'claude-sonnet-5',
      displayName: 'Claude Sonnet 5',
      provider: 'anthropic',
      tier: 'frontier',
      enabled: true,
      inputUsdPer1m: 3,
      outputUsdPer1m: 15,
      lifecycleStatus: 'active',
    } as ModelCatalogEntry,
  ];

  const baseRules: ModelRoutingRulesResponse = {
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: 'gemini-4-hydrogen',
    defaultFallbackModelIds: [],
    downgradeThresholdPct: 90,
    items: catalog.map((m) => ({
      modelId: m.modelId,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
    })),
  };

  it('builds per-protocol routing chips and renders them in ModelRoutingView', () => {
    const chipsAnthropic = buildProtocolCompatibilityChips([{ wireProtocol: 'anthropic' }], {
      claudeCodeEnabled: true,
      codexEnabled: true,
      copilotEnabled: true,
    });
    expect(chipsAnthropic).toEqual([
      { protocol: 'genai', label: 'Antigravity / GenAI', compatible: false },
      { protocol: 'anthropic', label: 'Claude Code / Anthropic', compatible: true },
      { protocol: 'openai', label: 'Codex & Copilot / OpenAI', compatible: true },
    ]);

    const html = renderWithProviders(
      createElement(ModelRoutingView, { initialRules: baseRules, initialModels: catalog }),
      makeSession({ capabilities: { claudeCodeEnabled: true, codexEnabled: true, copilotEnabled: true } }),
      '/models/routing',
    );
    expect(html).toContain('data-testid="routing-global-downgrade-protocols"');
    expect(html).toContain('Antigravity / GenAI');
    expect(html).toContain('Claude Code / Anthropic');
    expect(html).toContain('Codex &amp; Copilot / OpenAI');
    expect(html).toContain('data-testid="row-protocols-claude-sonnet-5"');
  });

  it('loads built-in fallback chains from API response when present and falls back to defaults otherwise', () => {
    const defaultChains = resolveBuiltInFallbackChains(baseRules, catalog);
    expect(defaultChains).toBe(BUILTIN_FALLBACK_CHAINS);

    const apiRules: RoutingRulesWithBuiltIns = {
      ...baseRules,
      builtinFallbackChains: {
        'gemini-4-carbon': ['gemini-4-hydrogen'],
      },
    };
    const resolved = resolveBuiltInFallbackChains(apiRules, catalog);
    expect(resolved).toEqual({ 'gemini-4-carbon': ['gemini-4-hydrogen'] });

    const normalized = normalizeRoutingModels(apiRules, catalog);
    const byId = new Map(normalized.map((m) => [m.modelId, m]));
    const draft = createRoutingDraft(apiRules, normalized);
    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-carbon')!, draft, byId, resolved)).toEqual({
      chain: ['gemini-4-hydrogen'],
      isCustom: false,
      isBuiltIn: true,
    });
  });

  it('formats codex-vscode as Codex (VS Code) and renders App filters in Costs views', () => {
    expect(formatClientSurfaceLabel('codex-vscode')).toBe('Codex (VS Code)');
    expect(formatClientSurfaceLabel('codex-cli')).toBe('Codex CLI');
    const opts = buildClientSurfaceFilterOptions(['custom-agent']);
    expect(opts.some((o) => o.value === 'codex-vscode' && o.label === 'Codex (VS Code)')).toBe(true);
    expect(opts.some((o) => o.value === 'claude-code' && o.label === 'Claude Code')).toBe(true);
    expect(opts.some((o) => o.value === 'custom-agent')).toBe(true);

    const session = makeSession();
    const scope = { scopeType: 'org' as const, scopeId: 'org-acme', label: 'Acme Corp', isDefault: true };
    const period = { range: '7d' as const, month: null, from: null, to: null, isCustomRange: false, label: 'Last 7 days' };

    const reqHtml = renderWithProviders(
      createElement(CostsRequestsView, { scope, period, models: catalog }),
      session,
      '/costs/requests?app=claude-code',
    );
    expect(reqHtml).toContain('data-testid="costs-requests-app-filter"');
    expect(reqHtml).toContain('data-testid="costs-requests-model-filter"');
    expect(reqHtml).toContain('Claude Code');

    const toolsHtml = renderWithProviders(
      createElement(CostsToolsView, { scope, period, models: catalog }),
      session,
      '/costs/tools?app=codex-vscode',
    );
    expect(toolsHtml).toContain('data-testid="costs-tools-app-filter"');
    expect(toolsHtml).toContain('Codex (VS Code)');

    const policyHintsSrc = readFileSync(
      resolve(WEB_ROOT, 'src/components/budgets/policy/PolicyMoreLimits.tsx'),
      'utf8',
    );
    expect(policyHintsSrc).toContain('Claude Code');
    expect(policyHintsSrc).toContain('Codex');
  });
});

describe('WEB-10 & WEB-11: SearchableSelect replacements and lazy secondary tabs', () => {
  it('uses SearchableSelect for unbounded pickers across owned files', () => {
    const files = [
      'src/components/budgets/entity/EntityPerson.tsx',
      'src/components/budgets/entity/EntityPlacement.tsx',
      'src/components/TopUpDrawer.tsx',
      'src/components/models/EvalTrialAuditDrawer.tsx',
      'src/components/models/ModelRoutingView.tsx',
      'src/components/chargeback/AddRateCardDialog.tsx',
      'src/components/models/catalog/ModelEditForm.tsx',
      'src/components/models/catalog/FallbackEditor.tsx',
      'src/components/budgets/policy/PolicyMoreLimits.tsx',
      'src/components/models/evaluations/TasksCard.tsx',
      'src/components/models/test/RequestCard.tsx',
      'src/components/models/wizard/PriceStep.tsx',
      'src/components/models/wizard/ProviderKeyCard.tsx',
      'src/components/savings/SavingsPlannerView.tsx',
      'src/components/costs/CostsRequestsView.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(WEB_ROOT, rel), 'utf8');
      expect(src, `${rel} should use SearchableSelect`).toContain('<SearchableSelect');
    }
    const placementSrc = readFileSync(resolve(WEB_ROOT, 'src/components/budgets/entity/EntityPlacement.tsx'), 'utf8');
    expect(placementSrc).not.toMatch(/<select\b/);
    const routingSrc = readFileSync(resolve(WEB_ROOT, 'src/components/models/ModelRoutingView.tsx'), 'utf8');
    expect(routingSrc).not.toMatch(/<select\b/);
    const auditDrawerSrc = readFileSync(resolve(WEB_ROOT, 'src/components/models/EvalTrialAuditDrawer.tsx'), 'utf8');
    expect(auditDrawerSrc).not.toMatch(/<select\b/);
  });

  it('lazy-loads secondary tabs in ModelsPage, BudgetsPage, and CostsPage with Suspense and PageErrorBoundary', () => {
    for (const rel of [
      'src/pages/ModelsPage.tsx',
      'src/pages/BudgetsPage.tsx',
      'src/pages/CostsPage.tsx',
    ]) {
      const src = readFileSync(resolve(WEB_ROOT, rel), 'utf8');
      expect(src, `${rel} should use React.lazy`).toContain('lazy(');
      expect(src, `${rel} should use Suspense`).toContain('<Suspense');
      expect(src, `${rel} should wrap lazy views in PageErrorBoundary`).toContain('<PageErrorBoundary');
    }

    const session = makeSession();
    expect(renderWithProviders(createElement(ModelsPage), session, '/models/evaluations')).toContain('data-testid="models-page"');
    expect(renderWithProviders(createElement(BudgetsPage), session, '/budgets/policies')).toContain('data-testid="budgets-page"');
    expect(renderWithProviders(createElement(CostsPage), session, '/costs/requests')).toContain('data-testid="costs-page"');
  });
});

describe('WEB-16, WEB-17 & WEB-23: StrictMode latch, planner key, clock/runway, exports, and dead files', () => {
  it('handles malformed timezone and invalid ISO dates in BudgetsPage clock()', () => {
    expect(clock('2026-12-15T10:30:00Z', 'Not/A_Zone')).toBe('10:30');
    expect(clock('not-a-date', 'UTC')).toBe('not-a-date');
    expect(clock('2026-12-15T10:30:00Z', 'Asia/Bangkok')).toBe('17:30');
  });

  it('finds runway users past page 1 (>50 rows) and prefers email lookup when available', async () => {
    const calls: Array<{ q?: string; page: number; pageSize: number }> = [];
    const found = await findRunwayUserInDirectory(
      {
        scopeType: 'user',
        scopeId: 'u-250',
        scopeName: 'Alex Smith',
        parentId: 'tm-big',
      } as BudgetRunwayRow,
      async (params) => {
        calls.push({ q: params.q, page: params.page, pageSize: params.pageSize });
        if (params.q) return { items: [], total: 0 };
        if (params.page === 1) {
          return {
            items: Array.from({ length: 200 }, (_, i) => ({ userId: `u-${i}` })),
            total: 260,
          };
        }
        return {
          items: Array.from({ length: 60 }, (_, i) => ({ userId: `u-${200 + i}` })),
          total: 260,
        };
      },
    );
    expect(found).toEqual({ userId: 'u-250' });
    expect(calls.some((c) => c.page === 2 && c.pageSize === 200)).toBe(true);

    const byEmail = await findRunwayUserInDirectory(
      {
        scopeType: 'user',
        scopeId: 'u-9',
        scopeName: 'Pat',
        parentId: 'tm-big',
        email: 'pat@example.com',
      } as BudgetRunwayRow & { email: string },
      async (params) =>
        params.q === 'pat@example.com'
          ? { items: [{ userId: 'u-9' }], total: 1 }
          : { items: [], total: 0 },
    );
    expect(byEmail).toEqual({ userId: 'u-9' });
  });

  it('fixes CostsPage modelsFetchedRef latch and includes from/to in SavingsPlannerView key', () => {
    const costsSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/CostsPage.tsx'), 'utf8');
    const effectIdx = costsSrc.indexOf('getModels({ signal: controller.signal })');
    const latchIdx = costsSrc.indexOf('modelsFetchedRef.current = true;');
    expect(effectIdx).toBeGreaterThan(-1);
    expect(latchIdx).toBeGreaterThan(effectIdx);

    const savingsSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/SavingsPage.tsx'), 'utf8');
    expect(savingsSrc).toContain('query.from');
    expect(savingsSrc).toContain('query.to');
  });

  it('routes HomePage executive report and StatementCard fallback download through downloadExportFile', () => {
    const homeSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/HomePage.tsx'), 'utf8');
    expect(homeSrc).toContain('downloadExportFile');
    expect(homeSrc).toContain('openServerUrl: true');
    expect(homeSrc).not.toContain('href: buildExecutiveReportUrl');

    const statementSrc = readFileSync(resolve(WEB_ROOT, 'src/components/chargeback/StatementCard.tsx'), 'utf8');
    expect(statementSrc).toContain('statement-export-error');
    expect(statementSrc).toContain('ExportErrorBanner');

    const statementHtml = renderWithProviders(
      createElement(StatementCard, {
        rows: [
          {
            id: 'bu-1',
            name: 'Engineering',
            code: 'CC-100',
            row: { scopeId: 'bu-1', scopeName: 'Engineering', actualSpendUsd: 10, effectiveBudgetUsd: 100, activeUsers: 1 } as never,
            spentUsd: 10,
            capUsd: 100,
            likelyUsd: 20,
            varianceUsd: 90,
            sharePct: 100,
            color: 'var(--viz-1)',
          } as never,
        ],
        report: makeChargebackStub(),
        finished: false,
        mayAdjust: false,
        canRebalance: false,
        downloadHref: '/api/v1/analytics/usage/export.csv',
        series: null,
        tree: makeTree(),
        target: { scopeType: 'org', scopeId: 'org-acme' },
        month: '2026-12',
      }),
      makeSession(),
      '/chargeback',
    );
    expect(statementHtml).toContain('Download');
    expect(statementHtml).not.toContain('href="/api/v1/analytics/usage/export.csv"');
  });

  it('removes duplicate components/home/useLoad.ts and unused chargeback/RebalanceBudgetDialog.tsx', () => {
    expect(existsSync(resolve(WEB_ROOT, 'src/components/home/useLoad.ts'))).toBe(false);
    expect(existsSync(resolve(WEB_ROOT, 'src/components/chargeback/RebalanceBudgetDialog.tsx'))).toBe(false);
    expect(existsSync(resolve(WEB_ROOT, 'src/components/ui/useLoad.ts'))).toBe(true);

    for (const rel of [
      'src/pages/HomePage.tsx',
      'src/components/home/ApproveDialog.tsx',
      'src/components/home/AttentionCard.tsx',
      'src/components/home/ExecutiveCompareCard.tsx',
      'src/components/home/TeamsCard.tsx',
    ]) {
      const src = readFileSync(resolve(WEB_ROOT, rel), 'utf8');
      expect(src, `${rel} must import canonical ui/useLoad`).toContain('ui/useLoad');
      expect(src).not.toMatch(/['"]\.\/useLoad['"]|['"]\.\.\/components\/home\/useLoad['"]/);
    }
  });
});
