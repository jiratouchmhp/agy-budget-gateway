import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MODEL_CATALOG,
  EvalCaseSchema,
  EvalRunDetailSchema,
  EvalTrialSchema,
  getRoleCapabilities,
  type EvalCase,
  type EvalRunDetail,
  type EvalSuite,
  type EvalTrial,
  type ModelCatalogEntry,
  type ModelRoutingRulesResponse,
  type UserRole,
} from '@agy/shared';
import type { ModelEffortRow } from '../api/deepDive';
import {
  applyLoadedEvalTrial,
  caseFilesOmitted,
  createTrialDetailCache,
  fetchEvalTrialDetail,
  getEvalStarterTasks,
  isTrialPayloadMissing,
  mergeCachedEvalTrialPayload,
  suiteNeedsFullCases,
  type EvalTrialDetail,
} from '../api/evals';
import { EvalTrialAuditDrawer } from '../components/models/EvalTrialAuditDrawer';
import {
  BUILTIN_FALLBACK_CHAINS,
  ModelRoutingView,
  NOT_USED_FOR_ANTIGRAVITY_LABEL,
  buildRecommendedFailoverChain,
  compatibleTargetModels,
  createRoutingDraft,
  isUsableForAntigravity,
  isWireProtocolCompatible,
  normalizeRoutingModels,
  pickCheapestFlashModelId,
  resolveEffectiveDowngradeForRow,
  resolveEffectiveFailoverForRow,
} from '../components/models/ModelRoutingView';
import {
  ModelEffortCard,
  effortModels,
  effortPaths,
  selectEffortModels,
} from '../components/models/catalog/ModelEffortCard';
import { TaskSetsDrawer } from '../components/models/evaluations/TaskSetsDrawer';
import { WorkCard } from '../components/models/evaluations/WorkCard';
import { buildEvalView } from '../components/models/evaluations/evalModel';
import { ToastProvider } from '../components/ToastProvider';
import { buildSeriesPathDrawing } from '../components/viz/SeriesPathChart';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    testId,
    footer,
    children,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    testId?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': testId ?? 'mock-drawer', 'aria-label': title },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
          footer ? createElement('footer', null, footer) : null,
        )
      : null,
}));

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

function stripTags(markup: string): string {
  return markup
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function expectPlainCopy(text: string): void {
  expect(text).not.toContain('—');
  expect(text).not.toContain('!');
  expect(text).not.toMatch(/\b(Pass@1|p95|CI|verdict|leverage|seamless|robust)\b/);
  expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
}

function makeFullCatalog(): ModelCatalogEntry[] {
  return DEFAULT_MODEL_CATALOG.map((m) => ({
    ...m,
    enabled: true,
    lifecycleStatus: 'active',
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    wireProtocol: m.provider === 'google' ? 'genai' : m.provider === 'anthropic' ? 'anthropic' : 'openai',
    fallbackModelIds: [],
  }));
}

function makeRoutingRules(
  catalog: readonly ModelCatalogEntry[],
  overrides: Partial<ModelRoutingRulesResponse> = {},
): ModelRoutingRulesResponse {
  return {
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: null,
    defaultFallbackModelIds: [],
    downgradeThresholdPct: 90,
    updatedAt: '2026-12-30T00:00:00Z',
    items: catalog.map((m) => ({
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
    ...overrides,
  };
}

function makeEffortRow(
  modelId: string,
  displayName: string,
  avgCostUsd: number,
  typicalMs: number,
  requestCount: number,
  avgTokens = Math.round(avgCostUsd * 100_000),
): ModelEffortRow {
  return {
    modelId,
    displayName,
    effort: null,
    requestCount,
    avgCostUsd,
    avgTokens,
    typicalMs,
  };
}

function makeEvalCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return EvalCaseSchema.parse({
    caseId: 'case-1',
    suiteId: 'suite-1',
    title: 'Fix lease expiry handling',
    category: 'bug_fix',
    jobType: 'bug_fix',
    language: 'typescript',
    promptText: 'Return lost when the lease expires.',
    workspaceFiles: [{ path: 'src/queue.ts', content: 'export const ok = true;\n' }],
    testCode: null,
    sortOrder: 0,
    hiddenTestCount: 3,
    testRunner: 'node',
    ...overrides,
  });
}

function makeEvalTrial(overrides: Partial<EvalTrial> = {}): EvalTrial {
  return EvalTrialSchema.parse({
    trialId: 'trial-1',
    runId: 'run-1',
    caseId: 'case-1',
    modelId: 'gemini-4-hydrogen',
    effort: 'medium',
    attempt: 1,
    status: 'failed',
    servedModel: 'gemini-4-hydrogen',
    wasDowngraded: false,
    turnsCount: 2,
    stepsCount: 2,
    inputTokens: 1000,
    cachedTokens: 0,
    outputTokens: 400,
    thinkingTokens: 0,
    costUsd: 0.05,
    latencyMs: 2400,
    testsPassed: 2,
    testsTotal: 3,
    testsFailedNames: ['test_expired_lease'],
    finalDiff: null,
    finalOutputText: null,
    failureReason: 'Lease expiry was ignored.',
    ...overrides,
  });
}

function makeEvalRun(cases: EvalCase[], trials: EvalTrial[], isLightweight = true): EvalRunDetail {
  const settings = [
    { modelId: 'gemini-4-hydrogen', effort: 'medium' as const },
    { modelId: 'gemini-4-neon', effort: 'high' as const },
  ];
  return EvalRunDetailSchema.parse({
    runId: 'run-1',
    suiteId: 'suite-1',
    suiteName: 'Core tasks',
    status: 'completed',
    targetModels: settings.map((s) => s.modelId),
    settings,
    attempts: 1,
    harness: 'agy',
    maxBudgetUsd: 10,
    totalTrials: trials.length,
    completedTrials: trials.length,
    totalCostUsd: 0.12,
    createdBy: 'admin@acme.example',
    createdAt: '2026-12-30T00:00:00Z',
    finishedAt: '2026-12-30T00:02:00Z',
    isLightweight,
    suite: {
      suiteId: 'suite-1',
      name: 'Core tasks',
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-30T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      caseCount: cases.length,
    },
    cases,
    trials,
  });
}

describe('Item #35 (wa0): ModelRoutingView Antigravity request-format routing', () => {
  const catalog = makeFullCatalog();
  const baseRules = makeRoutingRules(catalog);
  const normalized = normalizeRoutingModels(baseRules, catalog);
  const byId = new Map(normalized.map((m) => [m.modelId, m]));

  it('keeps wire-protocol compatibility helper aligned with gateway request-format rule', () => {
    expect(isWireProtocolCompatible('genai', 'genai')).toBe(true);
    expect(isWireProtocolCompatible('genai', 'anthropic')).toBe(false);
    expect(isWireProtocolCompatible('genai', 'openai')).toBe(false);
    expect(isWireProtocolCompatible('openai', 'anthropic')).toBe(true);

    expect(isUsableForAntigravity(byId.get('gemini-4-hydrogen'))).toBe(true);
    expect(isUsableForAntigravity(byId.get('claude-haiku-5-5'))).toBe(false);
    expect(isUsableForAntigravity(byId.get('grok-4.7'))).toBe(false);
    expect(isUsableForAntigravity(byId.get('gpt-6.2-sol'))).toBe(false);
  });

  it('picks Gemini models first for Auto-pick Flash and Auto-fill recommended failover', () => {
    // Claude Haiku 5.5 ($0.50 out) is cheaper than Gemini 4 Hydrogen ($7.50 out),
    // yet Antigravity calls only accept Gemini targets.
    expect(pickCheapestFlashModelId(normalized)).toBe('gemini-4-hydrogen');

    const chain = buildRecommendedFailoverChain(normalized);
    expect(chain).toHaveLength(3);
    expect(chain.every((id) => isUsableForAntigravity(byId.get(id)))).toBe(true);
    expect(chain).toEqual(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-helium']);
    expect(chain).not.toContain('grok-4.7');
    expect(chain).not.toContain('claude-haiku-5-5');

    // Without partner-only fallback, falls back to non-Gemini only when zero Gemini models exist.
    const onlyPartner = normalized.filter((m) => !isUsableForAntigravity(m));
    expect(pickCheapestFlashModelId(onlyPartner)).toBe('claude-haiku-5-5');
  });

  it('evaluates budget downgrades using Antigravity Google format, not model provider format', () => {
    const draft = createRoutingDraft(baseRules, normalized);

    // Claude Sonnet -> Gemini 4 Hydrogen works for Antigravity calls (no false mismatch).
    expect(resolveEffectiveDowngradeForRow(byId.get('claude-sonnet-5-5')!, draft, byId)).toEqual({
      targetId: 'gemini-4-hydrogen',
      source: 'custom',
      savingsPct: 25,
    });

    // Claude Sonnet -> Claude Haiku is NOT used for Antigravity calls.
    const haikuDraft = {
      ...draft,
      overrides: {
        ...draft.overrides,
        'claude-sonnet-5-5': { downgradeTargetModelId: 'claude-haiku-5-5', fallbackModelIds: [] },
      },
    };
    expect(resolveEffectiveDowngradeForRow(byId.get('claude-sonnet-5-5')!, haikuDraft, byId)).toEqual({
      targetId: null,
      source: 'protocol_mismatch',
      savingsPct: null,
    });

    // Per-model compatible targets for Claude are Gemini models usable by Antigravity.
    const claudeTargets = compatibleTargetModels(byId.get('claude-sonnet-5-5')!, normalized);
    expect(claudeTargets.length).toBeGreaterThan(0);
    expect(claudeTargets.every((m) => isUsableForAntigravity(m))).toBe(true);
    expect(claudeTargets.map((m) => m.modelId)).not.toContain('claude-haiku-5-5');
  });

  it('shows built-in Gemini backups when uncustomized, and respects empty remainder when global chain is set', () => {
    const emptyDraft = createRoutingDraft(baseRules, normalized);

    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-argon')!, emptyDraft, byId)).toEqual({
      chain: [...BUILTIN_FALLBACK_CHAINS['gemini-4-argon']],
      isCustom: false,
      isBuiltIn: true,
    });
    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-carbon')!, emptyDraft, byId)).toEqual({
      chain: [...BUILTIN_FALLBACK_CHAINS['gemini-4-carbon']],
      isCustom: false,
      isBuiltIn: true,
    });
    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-hydrogen')!, emptyDraft, byId)).toEqual({
      chain: [],
      isCustom: false,
    });

    // Once a global chain is set, gateway does NOT fall back to config.yaml even if only self remains.
    const selfGlobalDraft = { ...emptyDraft, defaultFallbackModelIds: ['gemini-4-argon'] };
    expect(resolveEffectiveFailoverForRow(byId.get('gemini-4-argon')!, selfGlobalDraft, byId)).toEqual({
      chain: [],
      isCustom: false,
    });
  });

  it('renders built-in backups, greyed-out non-Gemini backups, No usable backup, and downgrade note cleanly', () => {
    const freshHtml = renderWithProviders(
      createElement(ModelRoutingView, { initialRules: baseRules, initialModels: catalog }),
    );
    expect(freshHtml).toContain('Using built-in Gemini backups');
    expect(freshHtml).toContain('Built-in');
    expect(freshHtml).not.toContain('Incompatible format');
    expect(freshHtml).toContain('data-testid="row-savings-chip-claude-sonnet-5-5"');
    expect(freshHtml).toContain('Saves 25%');
    expectPlainCopy(stripTags(freshHtml));

    const mixedRules = makeRoutingRules(
      catalog.map((m) =>
        m.modelId === 'claude-sonnet-5-5' ? { ...m, downgradeTargetModelId: 'claude-haiku-5-5' } : m,
      ),
      {
        defaultDowngradeModelId: 'claude-haiku-5-5',
        defaultFallbackModelIds: ['grok-4.7', 'gemini-4-hydrogen', 'claude-haiku-5-5'],
      },
    );
    const mixedHtml = renderWithProviders(
      createElement(ModelRoutingView, { initialRules: mixedRules, initialModels: catalog }),
    );
    expect(mixedHtml).toContain('data-testid="routing-global-downgrade-warning"');
    expect(mixedHtml).toContain(NOT_USED_FOR_ANTIGRAVITY_LABEL);
    expect(mixedHtml).toContain('data-antigravity-usable="false"');
    expect(mixedHtml).toContain('data-testid="row-downgrade-warning-claude-sonnet-5-5"');
    expect(mixedHtml).not.toContain('data-testid="row-savings-chip-claude-sonnet-5-5"');
    // Gemini 4 Hydrogen loses itself from the global chain, leaving only Grok + Haiku -> No usable backup.
    expect(mixedHtml).toContain('data-testid="row-failover-none-gemini-4-hydrogen"');
    expect(mixedHtml).toContain('No usable backup');
    expectPlainCopy(stripTags(mixedHtml));
  });
});

describe('Item #49 (wa6): ModelEffortCard computes best trade-offs frontier across ALL models first', () => {
  it('always includes low-spend frontier models before filling remaining slots by spend', () => {
    const rows: ModelEffortRow[] = [
      // Top 8 by spend (dominated by Haiku on both cost and latency)
      makeEffortRow('m1', 'Model 1', 2.0, 3900, 1000),
      makeEffortRow('m2', 'Model 2', 1.9, 3880, 950),
      makeEffortRow('m3', 'Model 3', 1.8, 3860, 900),
      makeEffortRow('carbon', 'Gemini 4 Carbon', 1.65, 3652, 850),
      makeEffortRow('m5', 'Model 5', 1.5, 3800, 800),
      makeEffortRow('m6', 'Model 6', 1.3, 3780, 750),
      makeEffortRow('m7', 'Model 7', 1.1, 3750, 700),
      makeEffortRow('fable', 'Claude Fable 5.2', 0.94, 3664, 650),
      // 9th-11th by spend: Haiku dominates Fable and Carbon; Sol is cheapest; Fast is fastest.
      makeEffortRow('fast', 'Fast Model', 0.8, 2500, 120),
      makeEffortRow('haiku', 'Claude Haiku 5.5', 0.41, 3615, 100),
      makeEffortRow('sol', 'GPT-6.2 Sol', 0.2, 4100, 80),
    ];

    const models = effortModels(rows);
    expect(models).toHaveLength(11);

    const selected = selectEffortModels(models, 'cost');
    expect(selected).toHaveLength(8);
    const ids = selected.map((m) => m.id);
    expect(ids).toContain('haiku');
    expect(ids).toContain('sol');
    expect(ids).toContain('fast');
    // Remaining 5 slots are the top 5 highest-spend non-frontier models.
    expect(ids).toEqual(['m1', 'm2', 'm3', 'carbon', 'm5', 'fast', 'haiku', 'sol']);

    const series = effortPaths(models, 'cost');
    const drawing = buildSeriesPathDrawing(640, 420, {
      series,
      xLabel: 'Average cost per request',
      xFormat: (v) => `$${v.toFixed(2)}`,
      xScale: 'log',
      yLabel: 'Typical response time',
      yKind: 'value',
      yFormat: (v) => `${v} ms`,
      frontier: { x: 'lower', y: 'lower', label: 'Best trade-offs' },
    });
    expect(drawing.frontierIds).toEqual(['sol:any', 'haiku:any', 'fast:any']);
    expect(drawing.frontierIds).not.toContain('fable:any');
    expect(drawing.frontierIds).not.toContain('carbon:any');

    const html = renderWithProviders(
      createElement(ModelEffortCard, {
        query: {},
        requestKey: null,
        scopeCaption: 'Acme',
        initialData: { rows },
      }),
      'org_admin',
      '/models/analytics',
    );
    expect(html).toContain('Showing 8 of 11 models: best trade-offs plus highest spend.');
    expect(html).toContain('GPT-6.2 Sol');
    expectPlainCopy(stripTags(html));
  });

  it('keeps all frontier models even when more than 8 lie on the Pareto frontier', () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      makeEffortRow(`p${i}`, `Model ${i}`, 0.1 * (i + 1), 5000 - i * 300, 100),
    );
    const selected = selectEffortModels(effortModels(rows), 'cost');
    expect(selected).toHaveLength(10);
  });

  it('recomputes the frontier on tokens when the measure switches to tokens', () => {
    const rows = [
      ...Array.from({ length: 8 }, (_, i) =>
        makeEffortRow(`hi-${i}`, `Hi ${i}`, 1.0 + i * 0.1, 3000 + i * 10, 500, 50_000 + i * 1000),
      ),
      // Low spend and slightly pricier per request than hi-0, yet uses far fewer tokens and is faster.
      makeEffortRow('compact', 'Compact', 1.2, 1800, 60, 5_000),
    ];
    const tokenIds = selectEffortModels(effortModels(rows), 'tokens').map((m) => m.id);
    expect(tokenIds).toContain('compact');
  });
});

describe('Item #37 UI: Lazy-loaded eval attempt drawer and lightweight suites', () => {
  it('fetches single attempt detail via GET /api/v1/evals/runs/:runId/trials/:trialId and starter tasks on demand', async () => {
    const calls: string[] = [];
    const payload: EvalTrialDetail = {
      ...makeEvalTrial({
        trialId: 'trial-9',
        finalDiff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
        finalOutputText: 'Updated src/a.ts.',
        payloadLoaded: true,
        diffOmitted: false,
      }),
      case: makeEvalCase(),
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/starter-tasks')) {
        return new Response(
          JSON.stringify({
            starterSuiteName: 'Starter tasks',
            starterKitCaseCount: 1,
            starterKitCases: [makeEvalCase()],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const detail = await fetchEvalTrialDetail('run/1', 'trial/9');
    expect(calls[0]).toBe('/api/v1/evals/runs/run%2F1/trials/trial%2F9');
    expect(detail.finalDiff).toContain('+b');
    expect(detail.payloadLoaded).toBe(true);
    expect(detail.case?.workspaceFiles).toHaveLength(1);

    await fetchEvalTrialDetail('run-1', 'trial-9', { includeTurns: false });
    expect(calls[1]).toBe('/api/v1/evals/runs/run-1/trials/trial-9?includeTurns=0');

    const starters = await getEvalStarterTasks();
    expect(calls[2]).toBe('/api/v1/evals/starter-tasks');
    expect(starters.starterKitCaseCount).toBe(1);
  });

  it('deduplicates concurrent loads, caches for instant reopen, recovers after errors, and merges safely', async () => {
    let calls = 0;
    let shouldFail = true;
    let resolvePending: ((value: EvalTrialDetail) => void) | null = null;

    const fullTrial: EvalTrialDetail = {
      ...makeEvalTrial({
        trialId: 't-1',
        latencyMs: 2400,
        outputTokens: 400,
        finalDiff: '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-1\n+2\n',
        finalOutputText: 'Done.',
        payloadLoaded: true,
        diffOmitted: false,
      }),
      case: makeEvalCase({ caseId: 'case-1' }),
    };

    const cache = createTrialDetailCache(async () => {
      calls += 1;
      if (shouldFail) throw new Error('Network error');
      return new Promise<EvalTrialDetail>((resolve) => {
        resolvePending = resolve;
      });
    });

    await expect(cache.load('run-1', 't-1')).rejects.toThrow('Network error');
    expect(cache.peek('run-1', 't-1')).toBeNull();

    shouldFail = false;
    const p1 = cache.load('run-1', 't-1');
    const p2 = cache.load('run-1', 't-1');
    expect(calls).toBe(2);
    resolvePending!(fullTrial);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.finalDiff).toContain('+2');
    expect(r2.finalDiff).toContain('+2');

    // Reopening hits cache with zero extra network call.
    const r3 = await cache.load('run-1', 't-1');
    expect(calls).toBe(2);
    expect(r3.payloadLoaded).toBe(true);

    // Patching an explanation persists in cache and merges into a refreshed lightweight run.
    cache.patchExplanation('run-1', 't-1', 'Missed the null guard.');
    const lightCase = makeEvalCase({ workspaceFiles: [] });
    const lightTrial = makeEvalTrial({
      trialId: 't-1',
      latencyMs: 2400,
      outputTokens: 400,
      payloadLoaded: false,
      diffOmitted: true,
      hasDiff: true,
    });
    const mergedRun = cache.applyToRun(makeEvalRun([lightCase], [lightTrial]), r3);
    expect(mergedRun.trials[0]?.payloadLoaded).toBe(true);
    expect(mergedRun.trials[0]?.finalDiff).toContain('+2');
    expect(mergedRun.cases[0]?.workspaceFiles).toHaveLength(1);

    const polledSame = mergeCachedEvalTrialPayload(
      { ...lightTrial, status: 'passed', testsPassed: 3 },
      cache.peek('run-1', 't-1')!,
    );
    expect(polledSame.status).toBe('passed');
    expect(polledSame.finalDiff).toContain('+2');
    expect(polledSame.explanation).toBe('Missed the null guard.');

    // A retried attempt with different latency does not reuse the stale cached diff.
    const polledRetried = mergeCachedEvalTrialPayload(
      { ...lightTrial, latencyMs: 5100 },
      cache.peek('run-1', 't-1')!,
    );
    expect(polledRetried.payloadLoaded).toBe(false);
    expect(polledRetried.finalDiff).toBeNull();

    // Fresh response overrides even when server updated metrics.
    const applied = applyLoadedEvalTrial(
      { ...lightTrial, explanation: 'Keep me' },
      { ...fullTrial, latencyMs: 5100 },
    );
    expect(applied.latencyMs).toBe(5100);
    expect(applied.explanation).toBe('Keep me');
    expect(applied.payloadLoaded).toBe(true);
  });

  it('detects missing trial payloads and omitted suite/case files accurately', () => {
    expect(isTrialPayloadMissing(null)).toBe(false);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'pending', payloadLoaded: false }))).toBe(false);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'running', payloadLoaded: false }))).toBe(false);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'skipped', payloadLoaded: false }))).toBe(false);
    // Legacy/preloaded fixtures without payloadLoaded render immediately.
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'failed' }))).toBe(false);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'failed', payloadLoaded: true }))).toBe(false);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'failed', payloadLoaded: false }))).toBe(true);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'passed', diffOmitted: true }))).toBe(true);
    expect(isTrialPayloadMissing(makeEvalTrial({ status: 'passed', hasDiff: true, finalDiff: null }))).toBe(true);

    expect(caseFilesOmitted({ filesOmitted: true, workspaceFiles: [] })).toBe(true);
    expect(caseFilesOmitted({ workspaceFileCount: 2, workspaceFiles: [] })).toBe(true);
    expect(caseFilesOmitted({ hasTestCode: true, testCode: null })).toBe(true);
    expect(caseFilesOmitted({ workspaceFiles: [{ path: 'a.ts', content: 'x' }] })).toBe(false);

    const baseSuite: EvalSuite = {
      suiteId: 's-1',
      name: 'My suite',
      description: '',
      sourceMode: 'scratch',
      containsSocPrompt: false,
      sourceBuId: null,
      expiresAt: null,
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-30T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      caseCount: 1,
    };
    expect(suiteNeedsFullCases(baseSuite)).toBe(true);
    expect(
      suiteNeedsFullCases({
        ...baseSuite,
        cases: [{ ...makeEvalCase({ workspaceFiles: [] }), filesOmitted: true } as EvalCase],
      }),
    ).toBe(true);
    expect(suiteNeedsFullCases({ ...baseSuite, cases: [makeEvalCase()] })).toBe(false);

    const drawerHtml = renderWithProviders(
      createElement(TaskSetsDrawer, {
        open: true,
        suites: [{ ...baseSuite, cases: [], caseCount: 4 }],
        canRun: true,
        loadingSuiteId: 's-1',
        onClose: noop,
        onRun: noop,
        onDelete: noop,
      }),
      'org_admin',
      '/models/evaluations',
    );
    expect(drawerHtml).toContain('4 tasks');
    expect(drawerHtml).toContain('Loading…');
    expect(drawerHtml).toContain('aria-busy="true"');
    expectPlainCopy(stripTags(drawerHtml));
  });

  it('renders loading skeleton and error retry inside EvalTrialAuditDrawer without claiming no file changed', () => {
    const cases = [makeEvalCase()];
    const leftLight = makeEvalTrial({
      trialId: 't-left',
      modelId: 'gemini-4-hydrogen',
      effort: 'medium',
      status: 'failed',
      payloadLoaded: false,
      diffOmitted: true,
      hasDiff: true,
    });
    const rightLoaded = makeEvalTrial({
      trialId: 't-right',
      modelId: 'gemini-4-neon',
      effort: 'high',
      status: 'passed',
      payloadLoaded: true,
      finalDiff: '--- a/src/queue.ts\n+++ b/src/queue.ts\n@@ -1 +1 @@\n-false\n+true\n',
    });
    const run = makeEvalRun(cases, [leftLight, rightLoaded], true);
    const catalog = makeFullCatalog();
    const view = buildEvalView(run, catalog);

    const loadingHtml = renderWithProviders(
      createElement(EvalTrialAuditDrawer, {
        run,
        view,
        start: { trialId: 't-left' },
        onClose: noop,
        canExplain: true,
        onExplained: noop,
      }),
      'org_admin',
      '/models/evaluations',
    );
    expect(loadingHtml).toContain('data-testid="eval-audit-loading-left"');
    expect(loadingHtml).toContain('Loading attempt details…');
    expect(loadingHtml).not.toContain('It did not change any file.');
    expect(loadingHtml).toContain('src/queue.ts');
    expectPlainCopy(stripTags(loadingHtml));

    const errorHtml = renderWithProviders(
      createElement(EvalTrialAuditDrawer, {
        run,
        view,
        start: { trialId: 't-left' },
        onClose: noop,
        canExplain: true,
        onExplained: noop,
        initialLoadErrors: { 't-left': 'Request timed out.' },
      }),
      'org_admin',
      '/models/evaluations',
    );
    expect(errorHtml).toContain('data-testid="eval-audit-error-left"');
    expect(errorHtml).toContain('Request timed out.');
    expect(errorHtml).not.toContain('data-testid="eval-audit-loading-left"');
    expect(errorHtml).not.toContain('It did not change any file.');
    expectPlainCopy(stripTags(errorHtml));
  });
});

describe('Item #53 (wa5): WorkCard table header is not clipped by negative top margin', () => {
  it('omits -mt-1 from the role="table" inside the horizontal scroll container', () => {
    const cases = [makeEvalCase({ caseId: 'c-1', jobType: 'bug_fix' })];
    const trials = [
      makeEvalTrial({ trialId: 't-1', caseId: 'c-1', modelId: 'gemini-4-hydrogen', effort: 'medium', status: 'passed' }),
      makeEvalTrial({ trialId: 't-2', caseId: 'c-1', modelId: 'gemini-4-neon', effort: 'high', status: 'failed' }),
    ];
    const run = makeEvalRun(cases, trials, false);
    const html = renderWithProviders(
      createElement(WorkCard, { view: buildEvalView(run, makeFullCatalog()), onOpen: noop }),
      'org_admin',
      '/models/evaluations',
    );
    const tableMatch = html.match(/<div[^>]*role="table"[^>]*>/);
    expect(tableMatch).not.toBeNull();
    expect(tableMatch![0]).not.toContain('-mt-1');
    expect(html).toContain('Kind of work');
    expectPlainCopy(stripTags(html));
  });
});
