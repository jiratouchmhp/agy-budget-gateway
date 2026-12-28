import { createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  getRoleCapabilities,
  type EvalCase,
  type EvalLogCandidate,
  type EvalModelComparisonRow,
  type EvalRunDetail,
  type EvalSuite,
  type EvalTrial,
  type FinOpsEfficiencyResponse,
  type ModelCatalogEntry,
  type ModelRoutingRulesResponse,
  type OpsSettings,
  type UserRole,
  type WhatIfBaseline,
} from '@agy/shared';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    testId,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    testId?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer', 'aria-label': title },
          createElement('h2', null, title),
          children,
          footer ? createElement('footer', null, footer) : null,
        )
      : null,
}));

vi.mock('../components/TraceWaterfallDrawer', () => ({
  TraceWaterfallDrawer: ({ traceId }: { traceId: string | null }) =>
    traceId ? createElement('div', { 'data-testid': 'mock-trace-drawer' }, traceId) : null,
}));

import {
  createEvalRun,
  draftEvalTask,
  getEvalLogCandidates,
  getEvalOverview,
  stepEvalRun,
  validateEvalTask,
  type EvalOverviewApiResponse,
} from '../api/evals';
import { ApprovalsCard } from '../components/guardrails/ApprovalsCard';
import {
  EvalRunLauncherDrawer,
  estimateEvalRunCostUsd,
} from '../components/models/EvalRunLauncherDrawer';
import { EvalTrialAuditDrawer } from '../components/models/EvalTrialAuditDrawer';
import {
  ModelEvaluationsView,
  buildQualityScorecardGroups,
  computeMonthlyImpactEstimate,
  distillVerdictSentence,
  getDefaultComparisonTab,
  getDefaultMatrixMode,
  getDefaultScatterMetric,
  pickTrialForModelInspect,
} from '../components/models/ModelEvaluationsView';
import {
  ModelRoutingView,
  applyEvalRoutingHandoffDraft,
  createRoutingDraft,
  normalizeRoutingModels,
} from '../components/models/ModelRoutingView';
import {
  SavingsPlannerView,
  buildEvalSeededBaselineAndPlan,
} from '../components/savings/SavingsPlannerView';
import { ToastProvider } from '../components/ToastProvider';
import { ModelsPage } from '../pages/ModelsPage';
import { RouterProvider } from '../router';
import { ALL_ROUTE_PARAMS, PAGES, allowedViews, parseRoute, routeHref } from '../routes';
import { SessionContext, type Session } from '../session';

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  }
  vi.restoreAllMocks();
});

const noop = () => {};
const noopAsync = async () => {};

function stubWindow(pathname = '/models/evaluations', search = '', reducedMotion = false) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname, search, hash: '', origin: 'https://console.acme.example' },
      history: { replaceState: noop, pushState: noop },
      addEventListener: noop,
      removeEventListener: noop,
      scrollTo: noop,
      matchMedia: (query?: string) => ({
        matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
        addEventListener: noop,
        removeEventListener: noop,
      }),
    },
  });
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
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'tm-core',
    buId: 'bu-eng',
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

function renderApp(
  node: ReactNode,
  role: UserRole = 'org_admin',
  pathname = '/models/evaluations',
  search = '',
  reducedMotion = false,
): string {
  stubWindow(pathname, search, reducedMotion);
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
      egressBoundary: 'in_perimeter_gcp',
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
      egressBoundary: 'in_perimeter_gcp',
      inputUsdPer1m: 1.25,
      outputUsdPer1m: 10.0,
      cachedInputUsdPer1m: 0.3125,
      thinkingOutputUsdPer1m: 10.0,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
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
      egressBoundary: 'in_perimeter_gcp',
      inputUsdPer1m: 0.3,
      outputUsdPer1m: 2.5,
      cachedInputUsdPer1m: 0.075,
      thinkingOutputUsdPer1m: 2.5,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
    {
      modelId: 'gpt-5-external',
      displayName: 'GPT-5 External',
      provider: 'openai',
      tier: 'frontier',
      enabled: true,
      lifecycleStatus: 'active',
      wireProtocol: 'openai',
      deploymentBackend: 'external_provider_key',
      egressBoundary: 'external_egress',
      inputUsdPer1m: 4.0,
      outputUsdPer1m: 16.0,
      cachedInputUsdPer1m: 1.0,
      thinkingOutputUsdPer1m: 16.0,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
      fallbackModelIds: [],
      lastLiveTestStatus: 'passed',
      routeSyncStatus: 'synced',
    },
  ];
}

function makeSampleRunDetail(): EvalRunDetail {
  const cases: EvalCase[] = [
    {
      caseId: 'case-1',
      suiteId: 'suite-starter',
      title: 'API Bug Fix — Cursor Pagination',
      category: 'bug_fix',
      language: 'typescript',
      executionMode: 'agent_workspace',
      promptText: 'Fix tenant isolation and cursor slicing.',
      workspaceFiles: [{ path: 'src/pagination.ts', content: 'export const x = 1;' }],
      testCode: 'if (false) throw new Error("fail");',
      allowedPackages: [],
      expectedTools: ['read_file', 'edit_file', 'run_tests'],
      baseline: null,
      sortOrder: 0,
    },
    {
      caseId: 'case-2',
      suiteId: 'suite-starter',
      title: 'Grounded SDK — Internal Policy Client',
      category: 'grounded_sdk',
      language: 'typescript',
      executionMode: 'agent_workspace',
      promptText: 'Use only declared internal SDK methods.',
      workspaceFiles: [{ path: 'src/service.ts', content: 'export const y = 2;' }],
      testCode: 'if (false) throw new Error("fail");',
      allowedPackages: [],
      expectedTools: ['read_file', 'edit_file', 'run_tests'],
      baseline: null,
      sortOrder: 1,
    },
  ];

  const suite: EvalSuite = {
    suiteId: 'suite-starter',
    name: 'Enterprise Starter Kit',
    description: 'Core daily coding checks',
    sourceMode: 'scratch',
    containsSocPrompt: false,
    sourceBuId: null,
    expiresAt: null,
    createdBy: 'org_admin@acme.example',
    createdAt: '2026-12-27T10:00:00Z',
    updatedAt: '2026-12-27T10:00:00Z',
    cases,
    caseCount: cases.length,
  };

  const trials: EvalTrial[] = [
    {
      trialId: 'tr-1',
      runId: 'run-eval-1',
      caseId: 'case-1',
      modelId: 'gemini-4-hydrogen',
      status: 'passed',
      claimedBy: null,
      heartbeatAt: null,
      servedModel: 'gemini-4-hydrogen',
      wasDowngraded: false,
      modelArmorVerdict: 'ALLOWED',
      errorCode: null,
      blockCategory: null,
      turnsCount: 3,
      toolCallsCount: 4,
      toolErrorsCount: 0,
      inputTokens: 4200,
      cachedTokens: 2100,
      outputTokens: 650,
      thinkingTokens: 300,
      costUsd: 0.0042,
      latencyMs: 2450,
      ttftMs: 420,
      compilePassed: true,
      testsPassed: 5,
      testsTotal: 5,
      hallucinationCount: 0,
      hallucinations: [],
      deterministicScore: 100,
      judgeScore: 93,
      judgeRubric: {
        correctness: 96,
        groundedness: 98,
        codeQuality: 90,
        security: 88,
        overall: 93,
        strengths: ['Clean tenant filter and off-by-one cursor fix'],
        risks: [],
        summary: 'Minimal, accurate TypeScript patch with zero invented imports.',
      },
      compositeScore: 97.2,
      finalDiff: '--- a/src/pagination.ts\n+++ b/src/pagination.ts\n@@ -1,2 +1,3 @@\n-return records;\n+return records.filter((r) => r.tenantId === query.tenantId);',
      finalOutputText: 'Fixed cursor pagination.',
      failureReason: null,
      turns: [
        {
          turnId: 'turn-1',
          trialId: 'tr-1',
          turnIndex: 0,
          requestId: 'req-101',
          traceId: 'trace-eval-abc123',
          toolCalls: [{ name: 'read_file', arguments: { path: 'src/pagination.ts' } }],
          toolResults: [{ name: 'read_file', ok: true, output: 'export function listTenantProjects...' }],
          inputTokens: 1800,
          cachedTokens: 0,
          outputTokens: 220,
          thinkingTokens: 100,
          costUsd: 0.0014,
          latencyMs: 910,
          modelArmorVerdict: 'ALLOWED',
        },
      ],
    },
    {
      trialId: 'tr-2',
      runId: 'run-eval-1',
      caseId: 'case-2',
      modelId: 'gemini-4-carbon',
      status: 'failed',
      claimedBy: null,
      heartbeatAt: null,
      servedModel: 'gemini-4-carbon',
      wasDowngraded: false,
      modelArmorVerdict: 'ALLOWED',
      errorCode: null,
      blockCategory: null,
      turnsCount: 4,
      toolCallsCount: 5,
      toolErrorsCount: 1,
      inputTokens: 6400,
      cachedTokens: 1200,
      outputTokens: 1200,
      thinkingTokens: 800,
      costUsd: 0.045,
      latencyMs: 6800,
      ttftMs: 950,
      compilePassed: false,
      testsPassed: 2,
      testsTotal: 5,
      hallucinationCount: 2,
      hallucinations: [
        {
          category: 'fabricated_package',
          severity: 'critical',
          file: 'src/service.ts',
          symbolOrPackage: '@acme/ghost-policy-sdk',
          evidence: 'Imported package @acme/ghost-policy-sdk not declared in package.json.',
          source: 'deterministic',
        },
        {
          category: 'invented_api',
          severity: 'major',
          file: 'src/service.ts',
          symbolOrPackage: 'sdk.verifyBudgetImmediate',
          evidence: 'Method verifyBudgetImmediate does not exist on InternalPolicySdk.',
          source: 'expert_agent',
        },
      ],
      deterministicScore: 42,
      judgeScore: 51,
      judgeRubric: {
        correctness: 45,
        groundedness: 30,
        codeQuality: 70,
        security: 80,
        overall: 51,
        strengths: ['Clear error handling structure'],
        risks: ['Hallucinated undeclared internal SDK package and method'],
        summary: 'Failed compilation due to invented SDK symbols.',
      },
      compositeScore: 45.6,
      finalDiff: '--- a/src/service.ts\n+++ b/src/service.ts\n@@ -1 +1,2 @@\n+import { verify } from "@acme/ghost-policy-sdk";',
      finalOutputText: null,
      failureReason: 'TypeScript compile failed (TS2307)',
      turns: [],
    },
  ];

  const leaderboard: EvalModelComparisonRow[] = [
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      tier: 'flash',
      trialsTotal: 2,
      cleanTrialsCount: 2,
      downgradedTrialsCount: 0,
      errorTrialsCount: 0,
      passedCount: 2,
      passRate: 1.0,
      passRateCi95: [0.34, 1.0],
      compilePassRate: 1.0,
      hallucinationTrialCount: 0,
      hallucinationRate: 0,
      hallucinationRateCi95: [0, 0.66],
      hallucinationsByCategory: {
        fabricated_package: 0,
        invented_api: 0,
        non_existent_path: 0,
        contract_fabrication: 0,
      },
      totalCostUsd: 0.0084,
      avgCostPerTaskUsd: 0.0042,
      costPerSolvedTaskUsd: 0.0042,
      costTo90PctConfidenceUsd: 0.0042,
      avgInputTokens: 4200,
      avgCachedTokens: 2100,
      avgOutputTokens: 650,
      avgThinkingTokens: 300,
      cacheHitRate: 0.5,
      avgTurns: 3.0,
      toolErrorRate: 0,
      p50LatencyMs: 2200,
      p95LatencyMs: 2600,
      p99LatencyMs: 2700,
      avgTtftMs: 420,
      avgDeterministicScore: 100,
      avgJudgeScore: 93,
      avgCompositeScore: 97.2,
      modelArmorBlockedCount: 0,
      baselineCostSavingsPct: 78,
    },
    {
      modelId: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      provider: 'google',
      tier: 'frontier',
      trialsTotal: 3,
      cleanTrialsCount: 2,
      downgradedTrialsCount: 1,
      errorTrialsCount: 0,
      passedCount: 1,
      passRate: 0.5,
      passRateCi95: [0.09, 0.91],
      compilePassRate: 0.5,
      hallucinationTrialCount: 1,
      hallucinationRate: 0.5,
      hallucinationRateCi95: [0.09, 0.91],
      hallucinationsByCategory: {
        fabricated_package: 1,
        invented_api: 1,
        non_existent_path: 0,
        contract_fabrication: 0,
      },
      totalCostUsd: 0.09,
      avgCostPerTaskUsd: 0.045,
      costPerSolvedTaskUsd: 0.09,
      costTo90PctConfidenceUsd: 0.18,
      avgInputTokens: 6400,
      avgCachedTokens: 1200,
      avgOutputTokens: 1200,
      avgThinkingTokens: 800,
      cacheHitRate: 0.1875,
      avgTurns: 4.0,
      toolErrorRate: 0.2,
      p50LatencyMs: 5200,
      p95LatencyMs: 6800,
      p99LatencyMs: 7100,
      avgTtftMs: 950,
      avgDeterministicScore: 68,
      avgJudgeScore: 71,
      avgCompositeScore: 69.2,
      modelArmorBlockedCount: 0,
      baselineCostSavingsPct: null,
    },
  ];

  return {
    runId: 'run-eval-1',
    suiteId: 'suite-starter',
    suiteName: 'Enterprise Starter Kit',
    status: 'completed',
    targetModels: ['gemini-4-hydrogen', 'gemini-4-carbon'],
    judgeModelId: 'gemini-4-carbon',
    judgeMode: 'expert_blind',
    maxTurns: 6,
    maxBudgetUsd: 5.0,
    totalTrials: 4,
    completedTrials: 4,
    totalCostUsd: 0.0984,
    verdict: {
      summary:
        'Use Gemini 4 Hydrogen as default (100% Pass@1, 0% hallucination, $0.0042/solved task) and escalate harder tasks to Gemini 4 Carbon.',
      bestValueModelId: 'gemini-4-hydrogen',
      lowestHallucinationModelId: 'gemini-4-hydrogen',
      fastestPassingModelId: 'gemini-4-hydrogen',
      recommendedDefaultModelId: 'gemini-4-hydrogen',
      recommendedEscalationModelId: 'gemini-4-carbon',
      estimatedSavingsPct: 95.3,
      caveats: ['Gemini 4 Carbon had 1 budget-downgraded trial excluded from primary metrics.'],
      generatedBy: 'expert_agent',
    },
    createdBy: 'org_admin@acme.example',
    buId: null,
    createdAt: '2026-12-27T11:00:00Z',
    finishedAt: '2026-12-27T11:01:30Z',
    suite,
    cases,
    trials,
    leaderboard,
  };
}

function makeOverview(withRun = true): EvalOverviewApiResponse {
  const detail = withRun ? makeSampleRunDetail() : null;
  return {
    gatewayLive: true,
    gatewayReady: true,
    socEnabled: true,
    socReplayAvailable: true,
    canRunEvaluations: true,
    canUseSocLogs: true,
    evalDefaultMaxBudgetUsd: 2.0,
    evalHardMaxBudgetUsd: 25.0,
    starterKitCaseCount: 6,
    suites: detail ? [detail.suite] : [],
    recentRuns: detail ? [detail] : [],
    latestRunDetail: detail,
  };
}

function makeWhatIfBaseline(): WhatIfBaseline {
  return {
    periodDays: 30,
    monthlyMultiplier: 1,
    currentMonthlyRunRateUsd: 4000,
    currentCacheHitRatePct: 35,
    currentThinkingCostUsd: 400,
    currentFrontierUsd: 3000,
    activeUsersCount: 25,
    activeUserMonthlySpendsUsd: [320, 240, 180, 120, 90],
    models: [
      {
        modelId: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon',
        tier: 'frontier',
        requestCount: 1200,
        uncachedInputTokens: 80_000_000,
        cachedInputTokens: 40_000_000,
        outputTokens: 60_000_000,
        thinkingTokens: 15_000_000,
        totalUsd: 3000,
        inputCostUsd: 400,
        cachedInputCostUsd: 50,
        outputCostUsd: 1200,
        thinkingCostUsd: 300,
        inputUsdPer1m: 5.0,
        cachedInputUsdPer1m: 1.25,
        outputUsdPer1m: 20.0,
        thinkingOutputUsdPer1m: 20.0,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        tier: 'pro',
        requestCount: 600,
        uncachedInputTokens: 30_000_000,
        cachedInputTokens: 20_000_000,
        outputTokens: 20_000_000,
        thinkingTokens: 5_000_000,
        totalUsd: 1000,
        inputCostUsd: 37.5,
        cachedInputCostUsd: 6.25,
        outputCostUsd: 200,
        thinkingCostUsd: 50,
        inputUsdPer1m: 1.25,
        cachedInputUsdPer1m: 0.3125,
        outputUsdPer1m: 10.0,
        thinkingOutputUsdPer1m: 10.0,
      },
    ],
    targetEconomyModels: [
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        inputUsdPer1m: 0.3,
        cachedInputUsdPer1m: 0.075,
        outputUsdPer1m: 2.5,
        thinkingOutputUsdPer1m: 2.5,
      },
    ],
  };
}

describe('Models → Evaluations UI, Drawers, Settings & Handoffs', () => {
  it('registers models/evaluations route with RBAC gating and handoff query parameters', () => {
    expect(PAGES.models.views.some((v) => v.id === 'evaluations' && v.label === 'Evaluations')).toBe(true);
    expect(ALL_ROUTE_PARAMS).toContain('action');
    expect(ALL_ROUTE_PARAMS).toContain('targetModel');
    expect(ALL_ROUTE_PARAMS).toContain('sourceModel');
    expect(ALL_ROUTE_PARAMS).toContain('shiftPct');
    expect(ALL_ROUTE_PARAMS).toContain('evalRun');

    for (const role of ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'] as const) {
      expect(
        allowedViews('models', { role, canTestModels: true }).some((v) => v.id === 'evaluations'),
      ).toBe(true);
    }
    for (const role of ['security_auditor', 'developer'] as const) {
      expect(
        allowedViews('models', { role, canTestModels: true }).some((v) => v.id === 'evaluations'),
      ).toBe(false);
    }

    const parsed = parseRoute(
      '/models/routing',
      '?action=apply_downgrade&targetModel=gemini-4-hydrogen&sourceModel=gemini-4-carbon&evalRun=run-eval-1',
    );
    expect(parsed).toEqual({
      page: 'models',
      view: 'routing',
      params: {
        action: 'apply_downgrade',
        targetModel: 'gemini-4-hydrogen',
        sourceModel: 'gemini-4-carbon',
        evalRun: 'run-eval-1',
      },
    });
    expect(
      routeHref({
        page: 'savings',
        view: 'plan',
        params: { targetModel: 'gemini-4-neon', shiftPct: '50', evalRun: 'run-eval-1' },
      }),
    ).toBe('/savings/plan?targetModel=gemini-4-neon&shiftPct=50&evalRun=run-eval-1');
  });

  it('indexes Models → Evaluations keywords in CommandSearchModal', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../components/CommandSearchModal.tsx'),
      'utf8',
    );
    expect(src).toContain("'models/evaluations'");
    for (const kw of ['benchmark', 'hallucination', 'coding eval', 'compare models', 'expert agent']) {
      expect(src).toContain(kw);
    }
  });

  it('wraps all /api/v1/evals/* endpoints with X-AGY-Access-Reason and step/draft unwrapping', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('/api/v1/evals/overview')) {
        return new Response(JSON.stringify(makeOverview(false)), { status: 200 });
      }
      if (url.startsWith('/api/v1/evals/log-candidates')) {
        return new Response(
          JSON.stringify({ source: 'soc', candidates: [], total: 0 }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/v1/evals/draft-task')) {
        return new Response(
          JSON.stringify({
            draftCase: {
              title: 'Drafted rate limiter task',
              category: 'custom',
              language: 'typescript',
              executionMode: 'agent_workspace',
              promptText: 'Implement token bucket',
              workspaceFiles: [],
              testCode: '',
              allowedPackages: [],
              expectedTools: [],
              baseline: null,
            },
            validation: {
              valid: true,
              compilePassed: true,
              compileDiagnostics: [],
              baselineTestsPassed: 0,
              baselineTestsTotal: 3,
              baselineFailsAsExpected: true,
              hallucinations: [],
              durationMs: 42,
              warnings: [],
              error: null,
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/v1/evals/validate-task')) {
        return new Response(
          JSON.stringify({
            valid: true,
            compilePassed: true,
            compileDiagnostics: [],
            baselineTestsPassed: 0,
            baselineTestsTotal: 2,
            baselineFailsAsExpected: true,
            hallucinations: [],
            durationMs: 30,
            warnings: [],
            error: null,
          }),
          { status: 200 },
        );
      }
      if (url === '/api/v1/evals/runs') {
        return new Response(JSON.stringify(makeSampleRunDetail()), { status: 201 });
      }
      if (url.endsWith('/step')) {
        return new Response(
          JSON.stringify({ run: makeSampleRunDetail(), hasMore: false }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const ov = await getEvalOverview();
    expect(ov.starterKitCaseCount).toBe(6);

    await getEvalLogCandidates(
      { source: 'logs_soc', onlyErrors: true },
      { accessReason: 'Benchmarking coding agent reliability' },
    );
    const socCall = calls.find((c) => c.url.includes('/log-candidates'));
    expect(socCall?.url).toContain('highErrorOnly=true');
    expect((socCall?.init?.headers as Record<string, string>)?.['X-AGY-Access-Reason']).toBe(
      'Benchmarking coding agent reliability',
    );

    const drafted = await draftEvalTask({
      mode: 'scratch',
      goal: 'Verify rate-limit middleware',
      language: 'typescript',
      category: 'custom',
      executionMode: 'agent_workspace',
    });
    expect(drafted.case.title).toBe('Drafted rate limiter task');
    expect(drafted.validation?.compilePassed).toBe(true);

    const val = await validateEvalTask({
      language: 'typescript',
      executionMode: 'agent_workspace',
      workspaceFiles: [],
      testCode: null,
      allowedPackages: [],
    });
    expect(val.baselineFailsAsExpected).toBe(true);

    const run = await createEvalRun({
      suiteId: 'suite-starter',
      targetModels: ['gemini-4-hydrogen', 'gemini-4-carbon'],
      judgeMode: 'expert_blind',
      judgeModelId: 'gemini-4-carbon',
      maxTurns: 6,
      maxBudgetUsd: 5,
    });
    expect(run.runId).toBe('run-eval-1');

    const stepRes = await stepEvalRun('run-eval-1', { maxTrialsPerStep: 2 });
    expect(stepRes.done).toBe(true);
    expect(stepRes.hasMore).toBe(false);
    expect(stepRes.detail?.runId).toBe('run-eval-1');
  });

  it('renders ModelsPage Evaluations tab with New evaluation CTA for runners and hides it for finops_viewer', () => {
    const adminHtml = renderApp(createElement(ModelsPage), 'org_admin', '/models/evaluations');
    expect(adminHtml).toContain('data-testid="models-page"');
    expect(adminHtml).toContain('Evaluations');
    expect(adminHtml).toContain('data-testid="btn-new-evaluation"');

    const viewerHtml = renderApp(createElement(ModelsPage), 'finops_viewer', '/models/evaluations');
    expect(viewerHtml).toContain('Evaluations');
    expect(viewerHtml).not.toContain('data-testid="btn-new-evaluation"');
  });

  it('renders clean two-card empty launchpad before first evaluation run', () => {
    const html = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: makeOverview(false),
        initialModels: makeCatalogModels(),
      }),
      'org_admin',
    );
    expect(html).toContain('data-testid="eval-empty-launchpad"');
    expect(html).toContain('data-testid="eval-empty-start-logs"');
    expect(html).toContain('data-testid="eval-empty-start-scratch"');
    expect(html).toContain('Start from developer logs');
    expect(html).toContain('Start from scratch with starter kit');
    expect(html).toContain('data-testid="btn-eval-budget-settings"');
  });

  it('renders Decision Hero Card, smart defaults, built-in Monthly Cost Impact, Task-by-Task Matrix, and clean Model Comparison on mixed runs', () => {
    const detail = makeSampleRunDetail();
    const html = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: makeOverview(true),
        initialModels: makeCatalogModels(),
      }),
      'org_admin',
    );

    // 1. Decision Hero Card (replaces verbose verdict banner + 4-KPI strip)
    expect(html).toContain('data-testid="eval-decision-hero"');
    expect(html).toContain('Recommended coding model');
    expect(html).toContain('Gemini 4 Hydrogen');
    expect(html).toContain('Blind expert audit');
    expect(html).toContain('data-testid="hero-proof-cost"');
    expect(html).toContain('data-testid="hero-proof-reliability"');
    expect(html).toContain('data-testid="hero-proof-speed"');
    expect(html).toContain('data-testid="btn-handoff-routing"');
    expect(html).toContain('Set as fallback target');
    // Zero cross-menu Simulate in Scenario planner button!
    expect(html).not.toContain('data-testid="btn-handoff-planner"');
    expect(html).not.toContain('Simulate in Scenario planner');
    expect(html).not.toContain('data-testid="eval-hero-kpis"');

    // Method notes collapsed by default (caveat hidden until toggled)
    expect(html).toContain('data-testid="btn-toggle-method-notes"');
    expect(html).not.toContain('data-testid="eval-method-notes-panel"');
    const expandedNotesHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: makeOverview(true),
        initialModels: makeCatalogModels(),
        initialMethodNotesOpen: true,
      }),
      'org_admin',
    );
    expect(expandedNotesHtml).toContain('data-testid="eval-method-notes-panel"');
    expect(expandedNotesHtml).toContain('budget-downgraded trial');

    // 2. Smart defaults on mixed pass/hallucination run
    expect(getDefaultScatterMetric(detail.leaderboard)).toBe('pass_rate');
    expect(getDefaultComparisonTab(detail.leaderboard)).toBe('hallucinations');
    expect(getDefaultMatrixMode(detail.leaderboard)).toBe('score');
    expect(html).toContain('data-testid="eval-scatter-card"');
    expect(html).toContain('data-testid="eval-scatter-metric-toggle"');
    expect(html).toContain('Cost vs. coding quality');
    expect(html).toContain('data-testid="eval-secondary-charts-card"');
    expect(html).toContain('Hallucinations (2)');
    expect(html).toContain('data-testid="eval-chart-hallucinations"');

    // 3. Built-in Monthly Cost Impact & Expert Quality Scorecard (with Findings toggle)
    expect(html).toContain('data-testid="eval-impact-calculator"');
    expect(html).toContain('data-testid="eval-impact-vol-500"');
    expect(html).toContain('data-testid="eval-impact-vol-2000"');
    expect(html).toContain('data-testid="eval-impact-vol-10000"');
    expect(html).toContain('data-testid="eval-quality-scorecard"');
    expect(html).toContain('Findings (2)');
    expect(html).toContain('data-testid="eval-scorecard-findings"');

    const qualityScorecardHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: makeOverview(true),
        initialModels: makeCatalogModels(),
        initialScorecardTab: 'quality',
      }),
      'org_admin',
    );
    expect(qualityScorecardHtml).toContain('data-testid="eval-scorecard-dimensions"');
    expect(qualityScorecardHtml).toContain('Correctness');
    expect(qualityScorecardHtml).toContain('Groundedness');
    expect(qualityScorecardHtml).toContain('Code quality');
    expect(qualityScorecardHtml).toContain('Security');

    // 4. Interactive Task-by-Task results matrix (Cost / Speed / Score)
    expect(html).toContain('data-testid="eval-matrix-card"');
    expect(html).toContain('data-testid="eval-matrix-mode-toggle"');
    expect(html).toContain('API Bug Fix — Cursor Pagination');
    expect(html).toContain('data-testid="eval-matrix-cell-case-1-gemini-4-hydrogen"');
    expect(html).toContain('2 hal');

    // 5. Clean Model comparison table: zero per-row Simulate/Route clutter, single Inspect button
    expect(html).toContain('data-testid="eval-leaderboard-table"');
    expect(html).toContain('Recommended');
    expect(html).toContain('1 downgraded');
    expect(html).toContain('2/2 solved');
    expect(html).toContain('0 findings');
    expect(html).toContain('95% Wilson CI:');
    expect(html).toContain('data-testid="btn-row-inspect-gemini-4-hydrogen"');
    expect(html).toContain('data-testid="btn-row-inspect-gemini-4-carbon"');
    expect(html).not.toContain('data-testid="btn-row-route-gemini-4-hydrogen"');
    expect(html).not.toContain('data-testid="btn-row-simulate-gemini-4-hydrogen"');

    // Inspect helper prioritizes failing/hallucinating trials first
    expect(pickTrialForModelInspect(detail.trials, 'gemini-4-carbon')?.trialId).toBe('tr-2');
    expect(pickTrialForModelInspect(detail.trials, 'gemini-4-hydrogen')?.trialId).toBe('tr-1');

    // Read-only finops_viewer hides Set as fallback target CTA & Eval spend cap popover button
    const viewerHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: makeOverview(true),
        initialModels: makeCatalogModels(),
      }),
      'finops_viewer',
    );
    expect(viewerHtml).not.toContain('data-testid="btn-handoff-routing"');
    expect(viewerHtml).not.toContain('data-testid="btn-handoff-planner"');
    expect(viewerHtml).not.toContain('data-testid="btn-eval-budget-settings"');
  });

  it('defaults to Cost tab, Quality scatter, Cost matrix, 4-tile Groundedness Scorecard, and dynamic Monthly Cost Impact on 100%-passing 0-hallucination runs', () => {
    const base = makeSampleRunDetail();
    const cleanRun: EvalRunDetail = {
      ...base,
      runId: 'run-clean-100',
      verdict: {
        summary:
          'Gemini 4 Hydrogen solves 100% of tasks at $0.053/task, 56% cheaper than Gemini 4 Neon. All evaluated models passed with zero hallucinations. Expand the suite before rollout.',
        bestValueModelId: 'gemini-4-hydrogen',
        lowestHallucinationModelId: 'gemini-4-hydrogen',
        fastestPassingModelId: 'gemini-4-hydrogen',
        recommendedDefaultModelId: 'gemini-4-hydrogen',
        recommendedEscalationModelId: 'gemini-4-neon',
        estimatedSavingsPct: 56,
        caveats: ['Based on 2 tasks per model — add more tasks for tighter confidence.'],
        generatedBy: 'expert_agent',
      },
      trials: [
        {
          ...base.trials[0],
          trialId: 'tr-clean-h1',
          caseId: 'case-1',
          modelId: 'gemini-4-hydrogen',
          costUsd: 0.053,
          latencyMs: 21700,
          compositeScore: 98,
        },
        {
          ...base.trials[0],
          trialId: 'tr-clean-h2',
          caseId: 'case-2',
          modelId: 'gemini-4-hydrogen',
          costUsd: 0.053,
          latencyMs: 25800,
          compositeScore: 96,
        },
        {
          ...base.trials[0],
          trialId: 'tr-clean-n1',
          caseId: 'case-1',
          modelId: 'gemini-4-neon',
          servedModel: 'gemini-4-neon',
          costUsd: 0.121,
          latencyMs: 39000,
          compositeScore: 99,
        },
        {
          ...base.trials[0],
          trialId: 'tr-clean-n2',
          caseId: 'case-2',
          modelId: 'gemini-4-neon',
          servedModel: 'gemini-4-neon',
          costUsd: 0.121,
          latencyMs: 42200,
          compositeScore: 99,
        },
      ],
      leaderboard: [
        {
          ...base.leaderboard[0],
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          costPerSolvedTaskUsd: 0.053,
          avgCostPerTaskUsd: 0.053,
          costTo90PctConfidenceUsd: 0.053,
          p50LatencyMs: 21700,
          p95LatencyMs: 25800,
          p99LatencyMs: 26000,
          avgCompositeScore: 97,
          avgJudgeScore: 97,
        },
        {
          ...base.leaderboard[0],
          modelId: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          tier: 'pro',
          costPerSolvedTaskUsd: 0.121,
          avgCostPerTaskUsd: 0.121,
          costTo90PctConfidenceUsd: 0.121,
          p50LatencyMs: 39000,
          p95LatencyMs: 42200,
          p99LatencyMs: 43000,
          avgCompositeScore: 99,
          avgJudgeScore: 99,
        },
      ],
    };
    const cleanOverview: EvalOverviewApiResponse = {
      ...makeOverview(true),
      recentRuns: [cleanRun],
      latestRunDetail: cleanRun,
    };

    // Distill verbose multi-sentence verdict to 1 clean sentence without breaking on decimals
    const distilled = distillVerdictSentence(cleanRun.verdict!.summary);
    expect(distilled.wasTrimmed).toBe(true);
    expect(distilled.short).toBe(
      'Gemini 4 Hydrogen solves 100% of tasks at $0.053/task, 56% cheaper than Gemini 4 Neon.',
    );

    // Smart defaults on 100%-tied / 0-hallucination run
    expect(getDefaultScatterMetric(cleanRun.leaderboard)).toBe('quality');
    expect(getDefaultComparisonTab(cleanRun.leaderboard)).toBe('cost');
    expect(getDefaultMatrixMode(cleanRun.leaderboard)).toBe('cost');

    const defaultHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: cleanOverview,
        initialModels: makeCatalogModels(),
      }),
      'org_admin',
    );
    expect(defaultHtml).toContain('56% cheaper / solved task');
    expect(defaultHtml).toContain('0% hallucinations');
    expect(defaultHtml).toContain('39% faster');
    // Defaults to Cost chart (NOT blank Hallucinations chart)
    expect(defaultHtml).toContain('data-testid="eval-chart-true-cost"');
    expect(defaultHtml).not.toContain('data-testid="eval-chart-hallucinations"');
    // Expert Quality Scorecard renders 4 dimensions cleanly when 0 findings
    expect(defaultHtml).toContain('data-testid="eval-scorecard-dimensions"');
    expect(defaultHtml).not.toContain('data-testid="eval-scorecard-findings"');
    // Task-by-task matrix defaults to Cost mode ($0.053 vs $0.121)
    expect(defaultHtml).toContain('$0.053');
    expect(defaultHtml).toContain('$0.121');

    // Hallucinations tab shows 4-tile Verified Groundedness Scorecard when 0 findings
    const halTabHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: cleanOverview,
        initialModels: makeCatalogModels(),
        initialComparisonTab: 'hallucinations',
      }),
      'org_admin',
    );
    expect(halTabHtml).toContain('data-testid="eval-groundedness-scorecard"');
    expect(halTabHtml).toContain('Fabricated packages');
    expect(halTabHtml).toContain('Invented APIs');
    expect(halTabHtml).toContain('Bad file paths');
    expect(halTabHtml).toContain('Contract errors');
    expect(halTabHtml).toContain('verified clean across compiler, import, and workspace checks');

    // Task-by-task matrix switches cleanly across Cost, Speed, and Score
    const speedMatrixHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: cleanOverview,
        initialModels: makeCatalogModels(),
        initialMatrixMode: 'speed',
      }),
      'org_admin',
    );
    expect(speedMatrixHtml).toContain('21.70s');
    expect(speedMatrixHtml).toContain('42.20s');

    const scoreMatrixHtml = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: cleanOverview,
        initialModels: makeCatalogModels(),
        initialMatrixMode: 'score',
      }),
      'org_admin',
    );
    expect(scoreMatrixHtml).toContain('>98<');
    expect(scoreMatrixHtml).toContain('>99<');

    // Monthly cost impact calculator scales accurately across 500, 2,000, and 10,000 tasks/mo
    const impact500 = computeMonthlyImpactEstimate(500, cleanRun.leaderboard[1], cleanRun.leaderboard[0]);
    const impact2000 = computeMonthlyImpactEstimate(2000, cleanRun.leaderboard[1], cleanRun.leaderboard[0]);
    const impact10000 = computeMonthlyImpactEstimate(10000, cleanRun.leaderboard[1], cleanRun.leaderboard[0]);
    expect(Math.round(impact500!.monthlySavingsUsd)).toBe(34);
    expect(Math.round(impact2000!.monthlySavingsUsd)).toBe(136);
    expect(Math.round(impact2000!.annualSavingsUsd)).toBe(1632);
    expect(impact2000!.savingsPct).toBe(56);
    expect(Math.round(impact10000!.monthlySavingsUsd)).toBe(680);
    expect(Math.round(impact10000!.annualSavingsUsd)).toBe(8160);

    const html500 = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: cleanOverview,
        initialModels: makeCatalogModels(),
        initialImpactVolume: 500,
      }),
      'org_admin',
      '/models/evaluations',
      '',
      true,
    );
    expect(html500).toContain('$60.50/mo');
    expect(html500).toContain('$26.50/mo');
    expect(html500).toContain('$34/mo');
    expect(html500).toContain('$408/yr');

    const html10000 = renderApp(
      createElement(ModelEvaluationsView, {
        initialOverview: cleanOverview,
        initialModels: makeCatalogModels(),
        initialImpactVolume: 10000,
      }),
      'org_admin',
      '/models/evaluations',
      '',
      true,
    );
    expect(html10000).toContain('$1,210/mo');
    expect(html10000).toContain('$530/mo');
    expect(html10000).toContain('$680/mo');
    expect(html10000).toContain('$8,160/yr');

    // Quality scorecard computes 4 expert rubric dimensions per model cleanly
    const scorecard = buildQualityScorecardGroups(
      cleanRun.leaderboard,
      cleanRun.trials,
      'gemini-4-hydrogen',
    );
    expect(scorecard.mode).toBe('expert');
    expect(scorecard.groups.map((g) => g.label)).toEqual([
      'Correctness',
      'Groundedness',
      'Code quality',
      'Security',
    ]);
  });

  it('renders EvalRunLauncherDrawer Step 1 (Logs + Starter Kit) and Step 2 (Models, Judge & Spend Cap)', () => {
    const sampleCandidates: EvalLogCandidate[] = [
      {
        candidateId: 'cand-1',
        source: 'logs_soc',
        eventTs: '2026-12-27T09:00:00Z',
        requestId: 'req-900',
        traceId: 'trace-900',
        conversationId: 'conv-1',
        buId: 'bu-eng',
        teamId: 'tm-core',
        servedModel: 'gemini-4-carbon',
        workflowType: 'ide',
        programmingLanguage: 'typescript',
        repoSlug: 'acme/payments-api',
        toolSequence: ['read_file', 'edit_file', 'run_tests'],
        inputTokens: 5200,
        cachedTokens: 1200,
        outputTokens: 900,
        thinkingTokens: 300,
        costUsd: 0.041,
        latencyMs: 3900,
        errorCode: null,
        modelArmorVerdict: 'ALLOWED',
        containsSocPrompt: true,
        redactedPromptPreview: 'Fix currency rounding in ledger settlement',
        redactedPromptJson: null,
        redactedResponseText: null,
        suggestedTitle: 'SOC replay: gemini-4-carbon (2026-12-27)',
      },
    ];

    const step1LogsHtml = renderApp(
      createElement(EvalRunLauncherDrawer, {
        open: true,
        onClose: noop,
        overview: makeOverview(false),
        catalogModels: makeCatalogModels(),
        initialSourceMode: 'logs',
        initialLogSubMode: 'logs_soc',
        initialLogCandidates: sampleCandidates,
        initialStep: 1,
        onRunCreatedOrUpdated: noop,
      }),
      'org_admin',
    );
    expect(step1LogsHtml).toContain('data-testid="eval-logs-panel"');
    expect(step1LogsHtml).toContain('data-testid="eval-submode-telemetry"');
    expect(step1LogsHtml).toContain('data-testid="eval-submode-soc"');
    expect(step1LogsHtml).toContain('data-testid="eval-soc-access-reason"');
    expect(step1LogsHtml).toContain('data-testid="eval-log-candidate-cand-1"');

    const step1ScratchHtml = renderApp(
      createElement(EvalRunLauncherDrawer, {
        open: true,
        onClose: noop,
        overview: makeOverview(false),
        catalogModels: makeCatalogModels(),
        initialSourceMode: 'scratch',
        initialStep: 1,
        onRunCreatedOrUpdated: noop,
      }),
      'org_admin',
    );
    expect(step1ScratchHtml).toContain('data-testid="btn-toggle-draft-expert"');
    expect(step1ScratchHtml).toContain('Validate harness ($0)');
    expect(step1ScratchHtml).toContain('API Bug Fix — Cursor Pagination &amp; Tenant Filter');
    expect(step1ScratchHtml).toContain('Grounded SDK Task — Internal Policy Client');

    const step2Html = renderApp(
      createElement(EvalRunLauncherDrawer, {
        open: true,
        onClose: noop,
        overview: makeOverview(false),
        catalogModels: makeCatalogModels(),
        initialStep: 2,
        onRunCreatedOrUpdated: noop,
      }),
      'org_admin',
    );
    expect(step2Html).toContain('data-testid="eval-launcher-step-2"');
    expect(step2Html).toContain('data-testid="eval-judge-mode-expert"');
    expect(step2Html).toContain('data-testid="eval-judge-mode-deterministic"');
    expect(step2Html).toContain('data-testid="eval-budget-cap-input"');
    expect(step2Html).toContain('data-testid="eval-budget-preset-2"');
    expect(step2Html).toContain('data-testid="eval-budget-preset-25"');
    expect(step2Html).toContain('data-testid="eval-cost-estimate"');

    const est = estimateEvalRunCostUsd(
      6,
      makeCatalogModels().slice(0, 2),
      6,
      'expert_blind',
      makeCatalogModels()[0],
    );
    expect(est).toBeGreaterThan(0);
  });

  it('renders EvalTrialAuditDrawer across Expert review, Code diff & verifiers, and Agent trajectory tabs', () => {
    const detail = makeSampleRunDetail();
    const failedTrial = detail.trials[1];
    const passedTrial = detail.trials[0];

    const expertHtml = renderApp(
      createElement(EvalTrialAuditDrawer, {
        open: true,
        onClose: noop,
        trial: failedTrial,
        evalCase: detail.cases[1],
        modelDisplayName: 'Gemini 4 Carbon',
        modelProvider: 'google',
        judgeModelId: 'gemini-4-carbon',
        initialTab: 'expert',
      }),
      'org_admin',
    );
    expect(expertHtml).toContain('data-testid="eval-audit-panel-expert"');
    expect(expertHtml).toContain('data-testid="eval-hallucination-evidence"');
    expect(expertHtml).toContain('Deterministic');
    expect(expertHtml).toContain('Expert agent');
    expect(expertHtml).toContain('@acme/ghost-policy-sdk');
    expect(expertHtml).toContain('sdk.verifyBudgetImmediate');

    const diffHtml = renderApp(
      createElement(EvalTrialAuditDrawer, {
        open: true,
        onClose: noop,
        trial: passedTrial,
        evalCase: detail.cases[0],
        modelDisplayName: 'Gemini 4 Hydrogen',
        modelProvider: 'google',
        initialTab: 'diff',
      }),
      'org_admin',
    );
    expect(diffHtml).toContain('data-testid="eval-audit-panel-diff"');
    expect(diffHtml).toContain('Compiled');
    expect(diffHtml).toContain('5 / 5 passed');
    expect(diffHtml).toContain('data-testid="eval-trial-diff-code"');

    const trajHtml = renderApp(
      createElement(EvalTrialAuditDrawer, {
        open: true,
        onClose: noop,
        trial: passedTrial,
        evalCase: detail.cases[0],
        modelDisplayName: 'Gemini 4 Hydrogen',
        modelProvider: 'google',
        initialTab: 'trajectory',
      }),
      'org_admin',
    );
    expect(trajHtml).toContain('data-testid="eval-audit-panel-trajectory"');
    expect(trajHtml).toContain('Inspect Gateway trace');
    expect(trajHtml).toContain('read_file');
  });

  it('pre-fills ModelRoutingView draft and shows Callout banner from evaluation handoff URL params', () => {
    const catalog = makeCatalogModels();
    const rules: ModelRoutingRulesResponse = {
      autoDowngradeEnabled: false,
      downgradeThresholdPct: 90,
      defaultDowngradeModelId: null,
      defaultFallbackModelIds: [],
      items: catalog.map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        tier: m.tier,
        enabled: m.enabled,
        inputUsdPer1m: m.inputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        downgradeTargetModelId: null,
        fallbackModelIds: [],
      })),
    };
    const normalized = normalizeRoutingModels(rules, catalog);
    const baseDraft = createRoutingDraft(rules, normalized);

    const handoff = applyEvalRoutingHandoffDraft(baseDraft, normalized, {
      action: 'apply_downgrade',
      targetModel: 'gemini-4-hydrogen',
      sourceModel: 'gemini-4-carbon',
      evalRun: 'run-eval-1',
    });
    expect(handoff).not.toBeNull();
    expect(handoff?.mode).toBe('override');
    expect(handoff?.draft.autoDowngradeEnabled).toBe(true);
    expect(handoff?.draft.overrides['gemini-4-carbon'].downgradeTargetModelId).toBe(
      'gemini-4-hydrogen',
    );

    const html = renderApp(
      createElement(ModelRoutingView, { initialRules: rules, initialModels: catalog }),
      'org_admin',
      '/models/routing',
      '?action=apply_downgrade&targetModel=gemini-4-hydrogen&sourceModel=gemini-4-carbon&evalRun=run-eval-1',
    );
    expect(html).toContain('data-testid="routing-eval-handoff-banner"');
    expect(html).toContain('Pre-filled from model evaluation');
    expect(html).toContain('Gemini 4 Carbon');
    expect(html).toContain('Gemini 4 Hydrogen');
    expect(html).toContain('data-testid="routing-sticky-save-bar"');
  });

  it('pre-seeds SavingsPlannerView including mid-tier evaluated winners and shows evaluation context Callout', () => {
    const baseline = makeWhatIfBaseline();
    const seeded = buildEvalSeededBaselineAndPlan(
      baseline,
      { targetModel: 'gemini-4-neon', shiftPct: '50', evalRun: 'run-eval-1' },
      makeCatalogModels(),
    );

    expect(seeded.seededPlan.targetModelId).toBe('gemini-4-neon');
    expect(seeded.seededPlan.shiftPct).toBe(50);
    expect(seeded.handoff?.isMidTierTarget).toBe(true);
    expect(
      seeded.effectiveBaseline.targetEconomyModels.some((m) => m.modelId === 'gemini-4-neon'),
    ).toBe(true);

    const efficiency: FinOpsEfficiencyResponse = {
      scope: { scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme Corp' },
      range: '30d',
      month: '2026-12',
      timezone: 'UTC',
      periodStartIso: '2026-11-27T00:00:00Z',
      periodEndIso: '2026-12-27T00:00:00Z',
      generatedAt: '2026-12-27T12:00:00Z',
      summary: {
        totalSpendUsd: 4000,
        cacheHitRatePct: 35,
        potentialCacheSavingsUsd: 200,
        frontierSharePct: 75,
        thinkingSharePct: 10,
        wasteScore: 30,
      },
      unitEconomicsDaily: [],
      recommendations: [],
      anomalies: [],
      runawayBursts: [],
      whatIfBaseline: baseline,
    } as unknown as FinOpsEfficiencyResponse;

    const html = renderApp(
      createElement(SavingsPlannerView, {
        efficiency,
        onPolicyApplied: noop,
        initialCatalogModels: makeCatalogModels(),
      }),
      'org_admin',
      '/savings/plan',
      '?targetModel=gemini-4-neon&shiftPct=50&evalRun=run-eval-1',
    );
    expect(html).toContain('data-testid="savings-eval-handoff-banner"');
    expect(html).toContain('Pre-seeded from model evaluation');
    expect(html).toContain('Gemini 4 Neon');
    expect(html).toContain('evaluated mid-tier winner');
    expect(html).toContain('Monthly limit per user');
  });

  it('renders Default eval budget and Max eval budget cap inputs inside ApprovalsCard', () => {
    const settings: OpsSettings = {
      ...DEFAULT_OPS_SETTINGS,
      evalDefaultMaxBudgetUsd: 3.5,
      evalHardMaxBudgetUsd: 40,
      updatedAt: '2026-12-27T12:00:00Z',
    };
    const html = renderApp(
      createElement(ApprovalsCard, {
        settings,
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
      }),
      'org_admin',
      '/budgets/policies',
    );
    expect(html).toContain('Default eval budget (USD)');
    expect(html).toContain('Max eval budget cap (USD)');
    expect(html).toContain('data-testid="ops-eval-default-budget"');
    expect(html).toContain('data-testid="ops-eval-hard-cap"');
    expect(html).toContain('value="3.5"');
    expect(html).toContain('value="40"');
  });
});
