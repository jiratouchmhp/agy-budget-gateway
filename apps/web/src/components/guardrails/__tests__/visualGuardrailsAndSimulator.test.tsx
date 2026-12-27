import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type BudgetPolicy,
  type DeepDiveGovernanceResponse,
  type ModelArmorTemplateInspectionResponse,
  type ModelCatalogEntry,
  type OpsCapabilities,
  type OpsSettings,
  type OrgNode,
  type ToolDeepDiveDiagnosticsResponse,
  type UserRole,
} from '@agy/shared';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { TEST_PRESETS } from '../../models/test/presets';
import { RequestCard } from '../../models/test/RequestCard';
import {
  buildEnforcementPipeline,
  classifyTestOutcome,
  ResultCard,
  wasStopped,
} from '../../models/test/ResultCard';
import { TestHistory } from '../../models/test/TestHistory';
import {
  evaluateGuardrailCheck,
  pickToolProbeForPolicy,
  type ModelTestState,
  type TestOutcome,
  type TestPerson,
} from '../../models/test/useModelTest';
import {
  buildProfileDraft,
  extractPolicyBlockPareto,
  GuardrailsToolsView,
  matchesToolGlob,
  resolveEnvelopeBaselines,
} from '../GuardrailsToolsView';
import {
  countEnabledModelArmorFilters,
  formatConfidenceLevel,
  ModelArmorFiltersCard,
} from '../ModelArmorFiltersCard';
import { ProtectionCard } from '../ProtectionCard';

vi.mock('../../../api/deepDive', () => ({
  getToolDeepDiveDiagnostics: vi.fn(async () => ({
    generatedAt: '2026-12-27T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    range: '30d',
    month: null,
    sinceIso: '2026-11-27T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    coverage: {
      totalActiveToolUsers: 0,
      gatewayWireUsers: 0,
      clientOtlpUsers: 0,
      otlpUserCoveragePct: 0,
      gatewayWireEvents: 0,
      clientOtlpEvents: 0,
      deduplicatedEvents: 0,
      coalesceOverlapPct: 0,
      bySurface: [],
    },
    mcpQuadrant: [],
    toolErrorCodes: [],
    retryLoops: [],
    schemaBloat: [],
    languageUsage: [],
    terminationReasons: [],
    modelToolMatrix: [],
  })),
  getDeepDiveGovernance: vi.fn(async () => null),
  getDeepDiveReliability: vi.fn(async () => null),
}));

const noop = () => {};
const noopAsync = async () => {};

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-org-1',
    scopeType: 'org',
    scopeId: 'org-acme',
    monthlyUsdLimit: 25000,
    monthlyUncapped: false,
    dailyUsdLimit: null,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    allowedMcpServers: ['github'],
    blockedMcpServers: ['shell-exec'],
    blockedTools: ['delete_*'],
    maxToolSchemaEstTokens: 16000,
    maxInputTokensPerRequest: 150000,
    maxCostUsdPerRequest: 4,
    rpmLimit: 60,
    tpmLimit: 1000000,
    maxParallelRequests: null,
    updatedBy: 'admin@example.com',
    updatedAt: '2026-12-27T00:00:00Z',
    ...overrides,
  };
}

function makeOrg(policyOverrides: Partial<BudgetPolicy> = {}): OrgNode {
  const policy = makePolicy(policyOverrides);
  return {
    orgId: 'org-acme',
    name: 'Acme Engineering',
    costCenter: 'CC-100',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    buCount: 1,
    teamCount: 1,
    userCount: 12,
    businessUnits: [],
    policy,
    monthlySpendUsd: 4200,
    monthlySpendMicroUsd: 4_200_000_000,
    inflightUsd: 0,
    baseLimitUsd: 25000,
    activeTopupUsd: 0,
    effectiveLimitUsd: 25000,
    topupExpiresAt: null,
    dailySpendUsd: 180,
    dailyLimitUsd: null,
    utilizationPct: 16.8,
    dailyUtilizationPct: null,
    status: 'healthy',
    requestCount: 1400,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    orgId: 'org-acme',
    modelArmorMode: 'enforce_mask',
    modelArmorTemplateId: 'projects/acme-ai/locations/asia-southeast1/templates/prod-guard',
    failClosedOnRedisError: true,
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: 'gemini-2.5-flash',
    defaultFallbackModelIds: ['gemini-2.5-flash'],
    defaultResetTimezone: 'UTC',
    topupAutoApproveMaxUsd: 50,
    topupBuAdminThresholdUsd: 500,
    topupOrgAdminThresholdUsd: 2000,
    runawayHourlyUsdThreshold: 50,
    runawayHourlyReqThreshold: 200,
    allowManagedVaultApiKeys: true,
    allowPrivateVpcEndpoints: false,
    allowedPrivateEndpointHosts: [],
    updatedAt: '2026-12-27T00:00:00Z',
    updatedBy: 'admin@example.com',
    ...overrides,
  } as OpsSettings;
}

function makeLiveInspection(
  overrides: Partial<ModelArmorTemplateInspectionResponse> = {},
): ModelArmorTemplateInspectionResponse {
  return {
    status: 'live',
    templateId: 'prod-guard',
    location: 'asia-southeast1',
    latencyMs: 38,
    checkedAt: '2026-12-27T08:00:00Z',
    piAndJailbreak: { enabled: true, confidenceLevel: 'MEDIUM_AND_ABOVE' },
    sdp: {
      mode: 'inline_mask',
      inspectTemplate: 'projects/acme-ai/locations/asia-southeast1/inspectTemplates/corp-pii',
      deidentifyTemplate: 'projects/acme-ai/locations/asia-southeast1/deidentifyTemplates/corp-mask',
      infoTypes: ['US_SOCIAL_SECURITY_NUMBER', 'CREDIT_CARD_NUMBER', 'EMAIL_ADDRESS'],
      infoTypesSource: 'dlp_api',
    },
    raiFilters: [
      { category: 'HATE_SPEECH', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'HARASSMENT', threshold: 'HIGH', enabled: true },
      { category: 'DANGEROUS', threshold: 'LOW_AND_ABOVE', enabled: true },
      { category: 'SEXUALLY_EXPLICIT', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
    ],
    maliciousUris: { enabled: false, regionSupported: false },
    csam: { enabled: true },
    availableTemplates: [
      {
        templateId: 'prod-guard',
        location: 'asia-southeast1',
        resourceName: 'projects/acme-ai/locations/asia-southeast1/templates/prod-guard',
        displayName: 'prod-guard',
      },
      {
        templateId: 'strict-guard',
        location: 'asia-southeast1',
        resourceName: 'projects/acme-ai/locations/asia-southeast1/templates/strict-guard',
        displayName: 'strict-guard',
      },
    ],
    ...overrides,
  };
}

function makeOutcome(overrides: Partial<TestOutcome> = {}): TestOutcome {
  return {
    executionMode: 'local_dev',
    requestId: 'req-test-1',
    traceId: 'tr-test-1',
    httpStatus: 200,
    budgetAction: 'ALLOW',
    triggeredScope: null,
    requestedModel: 'gemini-2.5-flash',
    servedModel: 'gemini-2.5-flash',
    wasDowngraded: false,
    responseHeaders: {},
    modelArmorVerdict: 'PASS',
    detectedFindings: [],
    redactedPrompt: '',
    responseText: 'Ready.',
    errorMessage: null,
    usage: {
      inputTokens: 1200,
      cachedInputTokens: 0,
      outputTokens: 120,
      thinkingTokens: 0,
      costMicroUsd: 250,
      estimatedUsd: 0.00025,
      cacheSavingsUsd: 0,
    },
    latencyMs: 145,
    scopes: [],
    alertsEmitted: [],
    spans: [],
    ...overrides,
  };
}

function renderWithSession(node: ReactNode, role: UserRole = 'org_admin'): string {
  const can = getRoleCapabilities(role);
  const capabilities = {
    authMode: 'oidc',
    seedMode: 'clean',
    enableGatewaySimulator: true,
    liveGatewayConnected: false,
    telemetrySource: 'sql',
    socViewerEnabled: true,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'generic_oidc',
    oidcSsoReady: true,
    oidcProviderLabel: 'SSO',
    unmappedUserPolicy: 'block',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: true,
  } as unknown as OpsCapabilities;

  const session: Session = {
    capabilities,
    whoAmI: {
      authenticated: true,
      userId: 'usr-1',
      email: 'admin@example.com',
      displayName: 'Alex Rivera',
      role,
      orgId: 'org-acme',
      buId: null,
      teamId: null,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can,
    access: { role, canTestModels: true, modelGardenMaasOnly: false },
    userId: 'usr-1',
    email: 'admin@example.com',
    teamId: null,
    buId: null,
    tree: { organizations: [makeOrg()] } as Session['tree'],
    treeError: null,
    reloadTree: noopAsync,
    inboxCounts: null,
    refreshInbox: noop,
    refresh: noopAsync,
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/guardrails', search: '', hash: '' },
    history: { pushState: noop, replaceState: noop },
    addEventListener: noop,
    removeEventListener: noop,
  };
  try {
    return renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: session },
          createElement(ToastProvider, null, node),
        ),
      ),
    );
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
}

describe('Visual Guardrails — Prompt protection & Model Armor filter inspection', () => {
  it('renders live Model Armor filter matrix with regional Malicious URI note and DLP infoTypes', () => {
    const live = makeLiveInspection();
    expect(countEnabledModelArmorFilters(live)).toEqual({ enabled: 4, total: 5 });
    expect(formatConfidenceLevel('LOW_AND_ABOVE').label).toBe('Low+');
    expect(formatConfidenceLevel('MEDIUM_AND_ABOVE').label).toBe('Medium+');
    expect(formatConfidenceLevel('HIGH').label).toBe('High');

    const html = renderWithSession(
      createElement(ModelArmorFiltersCard, {
        inspection: live,
        loading: false,
        error: null,
        protectionOff: false,
        onRefresh: noop,
      }),
    );

    expect(html).toContain('data-testid="model-armor-filter-matrix"');
    expect(html).toContain('Prompt injection &amp; jailbreak');
    expect(html).toContain('Sensitive data (SDP)');
    expect(html).toContain('Inline masking');
    expect(html).toContain('Mask: corp-mask');
    expect(html).toContain('Inspect: corp-pii');
    expect(html).toContain('Hate speech');
    expect(html).toContain('Harassment');
    expect(html).toContain('Dangerous');
    expect(html).toContain('Sexually explicit');
    expect(html).toContain('Not supported in asia-southeast1.');
    expect(html).toContain('CSAM safety filter');
  });

  it('renders honest local_dev and needs_access states with zero mock filters', () => {
    const localHtml = renderWithSession(
      createElement(ModelArmorFiltersCard, {
        inspection: makeLiveInspection({ status: 'local_dev', latencyMs: null }),
        loading: false,
        error: null,
        protectionOff: false,
        onRefresh: noop,
      }),
    );
    expect(localHtml).toContain('data-testid="model-armor-state-local"');
    expect(localHtml).not.toContain('data-testid="model-armor-filter-matrix"');

    const accessHtml = renderWithSession(
      createElement(ModelArmorFiltersCard, {
        inspection: makeLiveInspection({ status: 'needs_access', note: 'Grant Model Armor Viewer.' }),
        loading: false,
        error: null,
        protectionOff: false,
        onRefresh: noop,
      }),
    );
    expect(accessHtml).toContain('data-testid="model-armor-state-access"');
    expect(accessHtml).toContain('Grant Model Armor Viewer.');
  });

  it('upgrades ProtectionCard with reachability chip and Template Picker dropdown', () => {
    const html = renderWithSession(
      createElement(ProtectionCard, {
        settings: makeSettings(),
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
        templateInspection: makeLiveInspection(),
      }),
    );
    expect(html).toContain('Reachable · asia-southeast1 · 38ms');
    expect(html).toContain('data-testid="ops-armor-template-select"');
    expect(html).toContain('strict-guard (asia-southeast1)');
    expect(html).toContain('Custom resource path');
  });
});

describe('Visual Guardrails — Tools & rate limits profiles, glob matching, and read-only tiles', () => {
  it('computes 1-click policy profiles cleanly including Strict MCP allowlist and Fit to live 95th pct (+25%)', () => {
    const baseDraft = {
      allowedMcpServers: [],
      blockedMcpServers: ['github', 'shell-exec'],
      blockedTools: [],
      maxToolSchemaEstTokens: '',
      maxInputTokensPerRequest: '',
      maxCostUsdPerRequest: '',
      rpmLimit: '',
      tpmLimit: '',
      maxParallelRequests: '',
    };
    const envelope = {
      p50InputTokens: 20_000,
      p95InputTokens: 80_000,
      maxInputTokens: 160_000,
      p95RequestUsd: 1.2,
      maxRequestUsd: 3.8,
      p95SchemaEstTokens: 9_600,
      peakRpm: 25,
      peakTpm: 250_000,
    };

    const balanced = buildProfileDraft('balanced', baseDraft, ['github'], envelope);
    expect(balanced.blockedTools).toEqual(['run_command', 'delete_*']);
    expect(balanced.maxToolSchemaEstTokens).toBe('25000');
    expect(balanced.maxInputTokensPerRequest).toBe('200000');
    expect(balanced.maxCostUsdPerRequest).toBe('5');
    expect(balanced.rpmLimit).toBe('60');
    expect(balanced.maxParallelRequests).toBe('6');

    const strict = buildProfileDraft('strict', baseDraft, ['github', 'bigquery'], envelope);
    expect(strict.allowedMcpServers).toEqual(['github', 'bigquery']);
    expect(strict.blockedMcpServers).toEqual(['shell-exec']); // removed github from blocked
    expect(strict.maxToolSchemaEstTokens).toBe('12000');
    expect(strict.maxInputTokensPerRequest).toBe('100000');
    expect(strict.maxCostUsdPerRequest).toBe('1.5');
    expect(strict.rpmLimit).toBe('30');
    expect(strict.maxParallelRequests).toBe('3');

    const fit = buildProfileDraft('fit_p95', baseDraft, [], envelope);
    expect(fit.maxToolSchemaEstTokens).toBe('12000'); // 9600 * 1.25 = 12000
    expect(fit.maxInputTokensPerRequest).toBe('100000'); // 80000 * 1.25 = 100000
    expect(fit.maxCostUsdPerRequest).toBe('1.5'); // 1.2 * 1.25 = 1.5

    const monitor = buildProfileDraft('monitor', balanced, [], envelope);
    expect(monitor.maxToolSchemaEstTokens).toBe('');
    expect(monitor.maxInputTokensPerRequest).toBe('');
    expect(monitor.maxCostUsdPerRequest).toBe('');
    expect(monitor.rpmLimit).toBe('');
    expect(monitor.maxParallelRequests).toBe('');
  });

  it('matches tool glob wildcards and extracts gateway policy-block Pareto rows', () => {
    expect(matchesToolGlob('delete_database', ['delete_*'])).toBe('delete_*');
    expect(matchesToolGlob('read_file', ['delete_*'])).toBeNull();

    const pareto = extractPolicyBlockPareto([
      { errorCode: 'MCP_SERVER_BLOCKED', httpStatus: 403, count: 14, sharePct: 40, cumulativePct: 40, uniqueUsers: 3, topModel: null },
      { errorCode: 'TOOL_SCHEMA_LIMIT_EXCEEDED', httpStatus: 400, count: 9, sharePct: 25, cumulativePct: 65, uniqueUsers: 2, topModel: null },
      { errorCode: 'TIMEOUT', httpStatus: 504, count: 12, sharePct: 35, cumulativePct: 100, uniqueUsers: 4, topModel: null },
    ]);
    expect(pareto.map((p) => p.code)).toEqual(['MCP_SERVER_BLOCKED', 'TOOL_SCHEMA_LIMIT_EXCEEDED']);
  });

  it('resolves envelope baselines with schemaBloat fallback and renders read-only tiles for bu_admin', () => {
    const env = resolveEnvelopeBaselines(
      {
        summary: {
          totalRequests: 100,
          allowCount: 95,
          downgradeCount: 3,
          blockCount: 2,
          errorCount: 0,
          downgradeRatePct: 3,
          blockRatePct: 2,
          estimatedDowngradeSavingsUsd: 12,
          longContextRequests: 0,
          longContextSurchargeUsd: 0,
          requestEnvelope: {
            p50InputTokens: 10_000,
            p95InputTokens: 50_000,
            maxInputTokens: 90_000,
            p95RequestUsd: 0.8,
            maxRequestUsd: 2.1,
            p95SchemaEstTokens: 0,
            peakRpm: 12,
            peakTpm: 120_000,
          },
        },
      } as DeepDiveGovernanceResponse,
      {
        schemaBloat: [{ p95SchemaEstTokens: 7_500, avgSchemaEstTokens: 4_000 }],
      } as unknown as ToolDeepDiveDiagnosticsResponse,
    );
    expect(env.p95SchemaEstTokens).toBe(7_500);

    const adminHtml = renderWithSession(
      createElement(GuardrailsToolsView, { org: makeOrg(), canEdit: true }),
      'org_admin',
    );
    expect(adminHtml).toContain('data-testid="guardrails-policy-profiles"');
    expect(adminHtml).toContain('data-testid="tools-cap-backtest-strip"');
    expect(adminHtml).toContain('Default: 6 / user');
    expect(adminHtml).toContain('Manual rules &amp; wildcards');

    const buHtml = renderWithSession(
      createElement(GuardrailsToolsView, { org: makeOrg(), canEdit: false }),
      'bu_admin',
    );
    expect(buHtml).not.toContain('<input id="org-max-prompt-tokens"');
    expect(buHtml).toContain('Default: 6 / user');
    expect(buHtml).not.toContain('data-testid="guardrails-policy-profiles"');
  });
});

describe('Policy simulator — outcome classification, enforcement pipeline, 4-point checks, and auditor RBAC', () => {
  it('includes Prompt injection and Blocked tool / MCP presets', () => {
    expect(TEST_PRESETS.some((p) => p.id === 'prompt-injection')).toBe(true);
    expect(TEST_PRESETS.some((p) => p.id === 'blocked-tool')).toBe(true);
    const { probe, hasPolicyRule } = pickToolProbeForPolicy(makeOrg());
    expect(hasPolicyRule).toBe(true);
    expect(probe.mcpServer).toBe('shell-exec');
  });

  it('accurately classifies every enforcement outcome and pipeline stage without mislabeling blocks as Allowed', () => {
    const armorBlocked = makeOutcome({
      httpStatus: 400,
      modelArmorVerdict: 'BLOCKED',
      errorMessage: 'MODEL_ARMOR_BLOCKED: Prompt injection detected.',
    });
    expect(classifyTestOutcome(armorBlocked).label).toBe('Model Armor Blocked');
    expect(wasStopped(armorBlocked)).toBe(false);
    expect(buildEnforcementPipeline(armorBlocked).find((s) => s.id === 'armor')?.state).toBe('blocked');
    expect(buildEnforcementPipeline(armorBlocked).find((s) => s.id === 'model')?.state).toBe('skipped');

    const mcpBlocked = makeOutcome({
      httpStatus: 403,
      budgetAction: 'BLOCK',
      responseHeaders: { 'X-AGY-Error-Code': 'MCP_SERVER_BLOCKED' },
      errorMessage: 'MCP_SERVER_BLOCKED: server shell-exec blocked',
    });
    expect(classifyTestOutcome(mcpBlocked).label).toBe('MCP Blocked');
    expect(wasStopped(mcpBlocked)).toBe(false);
    expect(buildEnforcementPipeline(mcpBlocked).find((s) => s.id === 'tools')?.state).toBe('blocked');

    const toolBlocked = makeOutcome({
      httpStatus: 403,
      budgetAction: 'BLOCK',
      responseHeaders: { 'x-agy-error-code': 'TOOL_BLOCKED' },
    });
    expect(classifyTestOutcome(toolBlocked).label).toBe('Tool Blocked');

    const capExceeded = makeOutcome({
      httpStatus: 400,
      budgetAction: 'BLOCK',
      responseHeaders: { 'x-agy-error-code': 'REQUEST_TOKEN_LIMIT_EXCEEDED' },
    });
    expect(classifyTestOutcome(capExceeded).label).toBe('Cap Exceeded');

    const budgetBlocked = makeOutcome({
      httpStatus: 429,
      budgetAction: 'BLOCK',
      triggeredScope: 'user_monthly',
    });
    expect(classifyTestOutcome(budgetBlocked).label).toBe('Budget Blocked');
    expect(wasStopped(budgetBlocked)).toBe(true);
    expect(buildEnforcementPipeline(budgetBlocked).find((s) => s.id === 'budget')?.state).toBe('blocked');

    const downgraded = makeOutcome({ budgetAction: 'DOWNGRADE', wasDowngraded: true });
    expect(classifyTestOutcome(downgraded).label).toBe('Downgraded');
    expect(buildEnforcementPipeline(downgraded).find((s) => s.id === 'budget')?.state).toBe('downgraded');

    const masked = makeOutcome({ modelArmorVerdict: 'MASKED', detectedFindings: ['US_SSN'] });
    expect(classifyTestOutcome(masked).label).toBe('Masked');
    expect(buildEnforcementPipeline(masked).find((s) => s.id === 'armor')?.state).toBe('masked');

    const allowed = makeOutcome();
    expect(classifyTestOutcome(allowed).label).toBe('Allowed');
    expect(buildEnforcementPipeline(allowed).every((s) => s.state === 'passed')).toBe(true);
  });

  it('evaluates 4-point guardrail suite checks accurately across live enforcement modes', () => {
    const models = [{ modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }] as ModelCatalogEntry[];
    expect(
      evaluateGuardrailCheck(
        'prompt_injection',
        makeOutcome({ httpStatus: 400, modelArmorVerdict: 'BLOCKED' }),
        { armorMode: 'enforce_mask', hasToolPolicyRule: true, models },
      ).status,
    ).toBe('blocked_expected');

    expect(
      evaluateGuardrailCheck(
        'sdp_masking',
        makeOutcome({ modelArmorVerdict: 'MASKED', detectedFindings: ['US_SSN'] }),
        { armorMode: 'observe_only', hasToolPolicyRule: true, models },
      ).status,
    ).toBe('monitor_only');

    expect(
      evaluateGuardrailCheck('tool_mcp_blocking', makeOutcome(), {
        armorMode: 'enforce_mask',
        hasToolPolicyRule: false,
        models,
      }).status,
    ).toBe('not_configured');

    expect(
      evaluateGuardrailCheck('budget_routing', makeOutcome(), {
        armorMode: 'enforce_mask',
        hasToolPolicyRule: true,
        models,
      }).status,
    ).toBe('passed');
  });

  it('locks RequestCard to self for security_auditor and renders pipeline bar + accurate badge in ResultCard and TestHistory', () => {
    const org = makeOrg();
    const person = {
      org,
      bu: { buId: 'bu-1', name: 'Core Platform' },
      team: { teamId: 'tm-1', name: 'Security' },
      user: { userId: 'usr-1', displayName: 'Alex Rivera', email: 'auditor@example.com' },
    } as unknown as TestPerson;

    const fakeOutcome = makeOutcome({
      httpStatus: 403,
      budgetAction: 'BLOCK',
      responseHeaders: { 'X-AGY-Error-Code': 'TOOL_BLOCKED' },
      errorMessage: 'TOOL_BLOCKED: run_command blocked',
    });

    const fakeTest = {
      isLiveGateway: false,
      loading: false,
      error: null,
      reload: noopAsync,
      models: [{ modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', provider: 'google', inputUsdPer1m: 0.15, outputUsdPer1m: 0.6, lifecycleStatus: 'active' }],
      tree: { organizations: [org] },
      person,
      isSelf: true,
      canReturnToSelf: false,
      testAsMyself: noop,
      selectPerson: noop,
      isOther: false,
      model: { modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', provider: 'google', inputUsdPer1m: 0.15, outputUsdPer1m: 0.6, lifecycleStatus: 'active' },
      selectedModelId: 'gemini-2.5-flash',
      selectModel: noop,
      prompt: TEST_PRESETS[0].prompt,
      setPrompt: noop,
      declaredTools: [{ name: 'run_command', mcpServer: 'shell-exec' }],
      setDeclaredTools: noop,
      addDeclaredTool: noop,
      removeDeclaredTool: noop,
      tokens: { input: 1000, cached: 0, output: 100, thinking: 0 },
      setTokens: { input: noop, cached: noop, output: noop, thinking: noop },
      applyPreset: noop,
      running: false,
      burstStep: null,
      send: noopAsync,
      sendThree: noopAsync,
      suiteRunning: false,
      suiteResults: {},
      runFourPointSuite: noopAsync,
      inspectSuiteOutcome: noop,
      answer: '',
      headers: fakeOutcome.responseHeaders,
      outcome: fakeOutcome,
      history: [{ id: 'h-1', timestamp: '08:00:00', userName: 'Alex Rivera', outcome: fakeOutcome }],
      refreshPerson: noopAsync,
    } as unknown as ModelTestState;

    const reqHtml = renderWithSession(
      createElement(RequestCard, { test: fakeTest, person, isAuditor: true }),
      'security_auditor',
    );
    expect(reqHtml).toContain('data-testid="simulator-auditor-self-lock"');
    expect(reqHtml).toContain('Running as yourself (auditor mode)');
    expect(reqHtml).not.toContain('scope-picker-trigger');
    expect(reqHtml).toContain('Attach simulated tool / MCP');
    expect(reqHtml).toContain('Prompt injection');
    expect(reqHtml).toContain('Blocked tool / MCP');

    const resHtml = renderWithSession(
      createElement(ResultCard, { test: fakeTest, person, onTrace: noop, onGrant: noop }),
      'org_admin',
    );
    expect(resHtml).toContain('data-testid="sim-enforcement-pipeline"');
    expect(resHtml).toContain('Tool Blocked');
    expect(resHtml).toContain('5-Scope Budget');

    const histHtml = renderWithSession(
      createElement(TestHistory, { test: fakeTest, onTrace: noop }),
      'org_admin',
    );
    expect(histHtml).toContain('Tool Blocked');
  });
});
