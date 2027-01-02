import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BudgetRunwayResponse,
  CohortRetentionResponse,
  CompareScopesResponse,
  DeepDiveAttributionResponse,
  DeepDiveGovernanceResponse,
  DeepDiveReliabilityResponse,
  DeepDiveSessionsResponse,
  FinOpsEvent,
  PortalMeResponse,
  SeriesResponse,
  ToolDeepDiveDiagnosticsResponse,
  ToolUsageEvent,
  User,
} from '@agy/shared';
import { buildApp, getRequiredRolesForRoute, type BuiltApp } from '../server.js';
import {
  POSTGRES_DEEP_DIVE_DIALECT,
  runDeepDiveAttribution,
  runDeepDiveCohorts,
  runDeepDiveCompare,
  runDeepDiveGovernance,
  runDeepDiveReliability,
  runDeepDiveRunway,
  runDeepDiveSessions,
  runGatewaySloSummary,
  runPersonalDeepDive,
  runToolDeepDiveDiagnostics,
} from '../db/deepDiveQueries.js';
import {
  alertsByDayQuery,
  anomaliesByDayQuery,
  promptLengthsQuery,
  spendByModelDayQuery,
  topupDecisionLatencyQuery,
  topupsByDayQuery,
  weekHoursQuery,
  type SeriesDialect,
} from '../db/seriesQueries.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');

const ADMIN_EMAIL = 'org-admin@example.com';
const NOW_ISO = '2026-12-22T12:00:00.000Z';

const headersFor = (email: string) => ({
  'x-goog-authenticated-user-email': `accounts.google.com:${email}`,
});

const tempDirs: string[] = [];
const openApps: BuiltApp[] = [];

function makeTempDb(prefix = 'agy-pr41-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.sqlite');
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (openApps.length > 0) {
    const b = openApps.pop();
    if (b) await b.app.close();
  }
});

afterAll(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

let seq = 0;
function makeFinOpsEvent(overrides: Partial<FinOpsEvent>): FinOpsEvent {
  seq += 1;
  const estimatedUsd = overrides.estimatedUsd ?? 1.0;
  return {
    eventId: `fe-${seq}`,
    requestId: `req-${seq}`,
    traceId: `tr-${String(seq).padStart(8, '0')}`,
    eventTs: NOW_ISO,
    orgId: 'org-1',
    buId: 'bu-1',
    teamId: 'team-1',
    userId: 'user-1',
    userEmail: 'dev@example.com',
    clientSurface: 'antigravity',
    requestedModel: 'gemini-4-neon',
    servedModel: 'gemini-4-neon',
    provider: 'google',
    budgetAction: 'ALLOW',
    triggeredScope: null,
    wasDowngraded: false,
    inputTokens: 10_000,
    cachedInputTokens: 4_000,
    outputTokens: 1_200,
    thinkingTokens: 300,
    costMicroUsd: Math.round(estimatedUsd * 1_000_000),
    estimatedUsd,
    cacheSavingsUsd: 0.08,
    latencyMs: 650,
    httpStatus: 200,
    authMethod: 'mtls_cert',
    errorCode: null,
    ttftMs: 180,
    budgetCheckMs: 4,
    modelArmorMs: 22,
    toolCallCount: 0,
    declaredToolCount: 6,
    toolSchemaEstTokens: 1200,
    repoSlug: 'acme/platform-api',
    projectTag: 'core-payments',
    workflowType: 'interactive_ide',
    conversationId: `conv-default-${seq}`,
    ...overrides,
  };
}

function makeToolEvent(overrides: Partial<ToolUsageEvent>): ToolUsageEvent {
  seq += 1;
  return {
    eventId: `te-${seq}`,
    eventTs: NOW_ISO,
    telemetrySource: 'client_otlp',
    eventKind: 'tool_execution',
    requestId: `req-t-${seq}`,
    traceId: `tr-t-${seq}`,
    conversationId: 'conv-plat-1',
    trajectoryId: 'traj-1',
    executionId: `exec-${seq}`,
    toolCallId: `tc-${seq}`,
    orgId: 'org-1',
    buId: 'bu-1',
    teamId: 'team-1',
    userId: 'user-1',
    userEmail: 'dev@example.com',
    clientSurface: 'vscode',
    clientVersion: '1.9.2',
    authMethod: 'citizen_dpop',
    servedModel: 'gemini-4-neon',
    toolName: 'read_file',
    toolCategory: 'filesystem',
    mcpServer: null,
    stepType: 'tool_call',
    status: 'DONE',
    errorCode: null,
    durationMs: 120,
    argBytes: 64,
    resultBytes: 512,
    resultEstTokens: 128,
    declaredToolCount: 14,
    toolSchemaEstTokens: 3500,
    attributedUsd: 0.05,
    generatorInvocations: 1,
    programmingLanguage: 'typescript',
    terminationReason: null,
    repoSlug: 'acme/platform-api',
    projectTag: 'core-payments',
    workflowType: 'interactive_ide',
    ...overrides,
  };
}

async function setupRichEnterpriseEnv(options?: { bqTelemetry?: BigQueryTelemetryService }) {
  vi.useFakeTimers({ now: new Date(NOW_ISO), toFake: ['Date'] });
  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: makeTempDb(),
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: ADMIN_EMAIL,
      brokerRelaySecret: 'pr41-test-relay-secret',
    },
    options?.bqTelemetry ? { bqTelemetry: options.bqTelemetry } : undefined,
  );
  openApps.push(built);

  const { app, services } = built;
  const { repo } = services;
  await repo.upsertOpsSettings({
    defaultResetTimezone: 'UTC',
    billingCycleStartDay: 1,
    seatBenchmarkUsdPerUser: 30,
  });

  const [org] = await repo.listOrganizations();
  const buEng = await repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Engineering',
    costCenter: 'CC-ENG',
  });
  const buRes = await repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Research',
    costCenter: 'CC-RES',
  });

  await repo.upsertBudgetPolicy('bu', buEng.buId, {
    monthlyUsdLimit: 200,
    alertPct1: 70,
    downgradePct: 90,
    hardStopPct: 100,
  });
  await repo.upsertBudgetPolicy('bu', buRes.buId, {
    monthlyUsdLimit: 1000,
    alertPct1: 70,
    downgradePct: 90,
    hardStopPct: 100,
  });

  const teamPlat = await repo.createTeam({
    orgId: org.orgId,
    buId: buEng.buId,
    name: 'Platform',
    managerEmail: 'mgr-plat@example.com',
  });
  const teamMob = await repo.createTeam({
    orgId: org.orgId,
    buId: buEng.buId,
    name: 'Mobile',
    managerEmail: 'mgr-mob@example.com',
  });
  const teamVis = await repo.createTeam({
    orgId: org.orgId,
    buId: buRes.buId,
    name: 'Vision',
    managerEmail: 'mgr-vis@example.com',
  });

  // Distinct caps so Platform is critical/exhausted first, Mobile warning, Vision healthy
  await repo.upsertBudgetPolicy('team', teamPlat.teamId, { monthlyUsdLimit: 40 });
  await repo.upsertBudgetPolicy('team', teamMob.teamId, { monthlyUsdLimit: 80 });
  await repo.upsertBudgetPolicy('team', teamVis.teamId, { monthlyUsdLimit: 500 });

  const createUser = (
    team: { buId: string; teamId: string },
    email: string,
    displayName: string,
    role: User['role'] = 'developer',
  ) =>
    repo.createUser({
      email,
      displayName,
      orgId: org.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role,
      status: 'active',
    });

  const alice = await createUser(teamPlat, 'alice@example.com', 'Alice Dev', 'developer');
  const bob = await createUser(teamMob, 'bob@example.com', 'Bob Mobile', 'developer');
  const carol = await createUser(teamVis, 'carol@example.com', 'Carol Research', 'developer');
  const buAdmin = await createUser(teamPlat, 'uma@example.com', 'Uma BU Admin', 'bu_admin');
  const teamMgr = await createUser(teamPlat, 'tom@example.com', 'Tom Team Mgr', 'team_manager');
  const finops = await createUser(teamVis, 'fay@example.com', 'Fay FinOps', 'finops_viewer');
  const auditor = await createUser(teamVis, 'sam@example.com', 'Sam Auditor', 'security_auditor');

  // Per-user policies so backtest and user-level runway have crisp exhaustion ordering
  await repo.upsertBudgetPolicy('user', alice.userId, { monthlyUsdLimit: 35, dailyUsdLimit: 20 });
  await repo.upsertBudgetPolicy('user', bob.userId, { monthlyUsdLimit: 60, dailyUsdLimit: 30 });
  await repo.upsertBudgetPolicy('user', carol.userId, { monthlyUsdLimit: 200, dailyUsdLimit: 50 });

  const place = (u: User) => ({
    orgId: u.orgId,
    buId: u.buId,
    teamId: u.teamId,
    userId: u.userId,
    userEmail: u.email,
  });

  // Historical November events (for cohorts, compare 6m/12m, and portal range=2026-11)
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-11-12T10:00:00.000Z',
      estimatedUsd: 4.5,
      conversationId: 'conv-nov-alice',
      repoSlug: 'acme/platform-api',
      projectTag: 'core-payments',
      workflowType: 'interactive_ide',
      servedModel: 'gemini-4-neon',
      requestedModel: 'gemini-4-neon',
      provider: 'google',
      inputTokens: 20_000,
      cachedInputTokens: 12_000,
      latencyMs: 500,
      ttftMs: 120,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(carol),
      eventTs: '2026-11-18T14:00:00.000Z',
      estimatedUsd: 6.0,
      conversationId: 'conv-nov-carol',
      repoSlug: 'acme/vision-models',
      projectTag: 'ml-lab',
      workflowType: 'ci_agent',
      servedModel: 'claude-sonnet-5-5',
      requestedModel: 'claude-sonnet-5-5',
      provider: 'anthropic',
      clientSurface: 'cli',
      inputTokens: 40_000,
      cachedInputTokens: 10_000,
      latencyMs: 900,
      ttftMs: 240,
    }),
  );

  // December multi-turn conversation conv-plat-1 (Alice, Platform/Eng):
  // - Turn 1: normal Gemini <=100k
  // - Turn 2: downgraded from gemini-4-argon -> gemini-4-hydrogen (150k tokens)
  // - Turn 3: long-context 250k tokens (200k-272k tier)
  // - Turn 4: ultra-long 320k tokens (>272k tier)
  // - Turn 5: budget block 429 BUDGET_EXHAUSTED
  // - Turn 6: upstream 503 UPSTREAM_TIMEOUT
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-16T09:00:00.000Z',
      estimatedUsd: 8.0,
      conversationId: 'conv-plat-1',
      repoSlug: 'acme/platform-api',
      projectTag: 'core-payments',
      workflowType: 'interactive_ide',
      clientSurface: 'vscode',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      inputTokens: 50_000,
      cachedInputTokens: 35_000,
      outputTokens: 3_000,
      thinkingTokens: 800,
      latencyMs: 420,
      ttftMs: 110,
      budgetCheckMs: 3,
      modelArmorMs: 18,
      toolCallCount: 2,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-18T11:00:00.000Z',
      estimatedUsd: 6.0,
      conversationId: 'conv-plat-1',
      repoSlug: 'acme/platform-api',
      projectTag: 'core-payments',
      workflowType: 'interactive_ide',
      clientSurface: 'vscode',
      requestedModel: 'gemini-4-argon',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'DOWNGRADE',
      triggeredScope: 'user_monthly',
      wasDowngraded: true,
      inputTokens: 150_000,
      cachedInputTokens: 60_000,
      outputTokens: 4_000,
      thinkingTokens: 1_000,
      latencyMs: 780,
      ttftMs: 210,
      budgetCheckMs: 5,
      modelArmorMs: 25,
      toolCallCount: 3,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-20T15:00:00.000Z',
      estimatedUsd: 12.0,
      conversationId: 'conv-plat-1',
      repoSlug: 'acme/platform-api',
      projectTag: 'core-payments',
      workflowType: 'background_subagent',
      clientSurface: 'vscode',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      inputTokens: 250_000,
      cachedInputTokens: 100_000,
      outputTokens: 5_000,
      thinkingTokens: 1_500,
      latencyMs: 1_450,
      ttftMs: 340,
      budgetCheckMs: 6,
      modelArmorMs: 30,
      toolCallCount: 4,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-22T08:00:00.000Z',
      estimatedUsd: 16.0,
      conversationId: 'conv-plat-1',
      repoSlug: 'acme/billing-worker',
      projectTag: 'core-payments',
      workflowType: 'ci_agent',
      clientSurface: 'cli',
      requestedModel: 'claude-sonnet-5-5',
      servedModel: 'claude-sonnet-5-5',
      provider: 'anthropic',
      inputTokens: 320_000,
      cachedInputTokens: 160_000,
      outputTokens: 6_000,
      thinkingTokens: 2_000,
      latencyMs: 2_200,
      ttftMs: 490,
      budgetCheckMs: 8,
      modelArmorMs: 35,
      toolCallCount: 1,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-22T09:30:00.000Z',
      estimatedUsd: 0,
      conversationId: 'conv-plat-1',
      repoSlug: 'acme/platform-api',
      projectTag: 'core-payments',
      workflowType: 'interactive_ide',
      clientSurface: 'vscode',
      requestedModel: 'gemini-4-argon',
      servedModel: 'gemini-4-argon',
      provider: 'google',
      budgetAction: 'BLOCK',
      triggeredScope: 'user_monthly',
      httpStatus: 429,
      errorCode: 'BUDGET_EXHAUSTED',
      inputTokens: 20_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      latencyMs: 12,
      ttftMs: null,
      budgetCheckMs: 4,
      modelArmorMs: 0,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-22T10:30:00.000Z',
      estimatedUsd: 0,
      conversationId: 'conv-plat-1',
      repoSlug: 'acme/platform-api',
      projectTag: 'core-payments',
      workflowType: 'interactive_ide',
      clientSurface: 'vscode',
      requestedModel: 'claude-sonnet-5-5',
      servedModel: 'claude-sonnet-5-5',
      provider: 'anthropic',
      budgetAction: 'ALLOW',
      httpStatus: 503,
      errorCode: 'UPSTREAM_TIMEOUT',
      inputTokens: 15_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      latencyMs: 3_500,
      ttftMs: null,
      budgetCheckMs: 5,
      modelArmorMs: 20,
    }),
  );

  // Mobile team (Bob, same BU Engineering): moderate spend ($25 / $80 cap)
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(bob),
      eventTs: '2026-12-19T14:00:00.000Z',
      estimatedUsd: 15.0,
      conversationId: 'conv-mob-1',
      repoSlug: 'acme/mobile-ios',
      projectTag: 'consumer-app',
      workflowType: 'interactive_ide',
      clientSurface: 'antigravity',
      requestedModel: 'claude-sonnet-5-5',
      servedModel: 'claude-sonnet-5-5',
      provider: 'anthropic',
      inputTokens: 80_000,
      cachedInputTokens: 50_000,
      latencyMs: 1_100,
      ttftMs: 280,
      budgetCheckMs: 4,
      modelArmorMs: 24,
    }),
  );
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(bob),
      eventTs: '2026-12-21T16:00:00.000Z',
      estimatedUsd: 10.0,
      conversationId: 'conv-mob-1',
      repoSlug: 'acme/mobile-ios',
      projectTag: 'consumer-app',
      workflowType: 'api',
      clientSurface: 'antigravity',
      requestedModel: 'gpt-5-mini',
      servedModel: 'gpt-5-mini',
      provider: 'openai',
      inputTokens: 60_000,
      cachedInputTokens: 20_000,
      latencyMs: 640,
      ttftMs: 150,
      budgetCheckMs: 3,
      modelArmorMs: 19,
    }),
  );

  // Vision team (Carol, different BU Research): low spend ($12 / $500 cap)
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(carol),
      eventTs: '2026-12-21T11:00:00.000Z',
      estimatedUsd: 12.0,
      conversationId: 'conv-vis-1',
      repoSlug: 'acme/vision-models',
      projectTag: 'ml-lab',
      workflowType: 'ci_agent',
      clientSurface: 'cli',
      requestedModel: 'gemini-4-neon',
      servedModel: 'gemini-4-neon',
      provider: 'google',
      inputTokens: 90_000,
      cachedInputTokens: 70_000,
      latencyMs: 520,
      ttftMs: 140,
      budgetCheckMs: 3,
      modelArmorMs: 16,
    }),
  );

  // Synthetic probes (MUST be excluded from every analytics query!)
  await repo.insertFinOpsEvent(
    makeFinOpsEvent({
      ...place(alice),
      eventTs: '2026-12-22T11:00:00.000Z',
      estimatedUsd: 999.0,
      conversationId: 'conv-probe-ignored',
      requestedModel: '__agy_probe_smoke',
      servedModel: '__agy_probe_smoke',
      clientSurface: 'ops-model-preflight',
    }),
  );

  // Dual-layer tool events:
  // 1) Coalesced pair (gateway_wire + client_otlp sharing toolCallId with __thought__ suffix)
  await repo.insertToolUsageEvent(
    makeToolEvent({
      ...place(alice),
      eventId: 'te-coal-wire',
      eventTs: '2026-12-22T08:05:00.000Z',
      telemetrySource: 'gateway_wire',
      toolCallId: 'tc-shared-1__thought__abc',
      toolName: 'search_issues',
      toolCategory: 'mcp',
      mcpServer: 'github',
      status: 'PROPOSED',
      durationMs: null,
      declaredToolCount: 24,
      toolSchemaEstTokens: 6400,
      attributedUsd: 0.4,
      programmingLanguage: 'typescript',
    }),
  );
  await repo.insertToolUsageEvent(
    makeToolEvent({
      ...place(alice),
      eventId: 'te-coal-otlp',
      eventTs: '2026-12-22T08:05:01.000Z',
      telemetrySource: 'client_otlp',
      toolCallId: 'tc-shared-1',
      toolName: 'search_issues',
      toolCategory: 'mcp',
      mcpServer: 'github',
      status: 'DONE',
      durationMs: 210,
      declaredToolCount: 24,
      toolSchemaEstTokens: 6400,
      attributedUsd: 0.4,
      programmingLanguage: 'typescript',
    }),
  );
  // 2) Retry loop in conv-plat-1 (4 calls to flaky_deploy on slow-mcp, 3 ERRORs)
  for (let i = 1; i <= 4; i += 1) {
    await repo.insertToolUsageEvent(
      makeToolEvent({
        ...place(alice),
        eventId: `te-retry-${i}`,
        eventTs: `2026-12-22T08:1${i}:00.000Z`,
        telemetrySource: 'client_otlp',
        conversationId: 'conv-plat-1',
        toolCallId: `tc-retry-${i}`,
        toolName: 'flaky_deploy',
        toolCategory: 'mcp',
        mcpServer: 'deploy-mcp',
        status: i <= 3 ? 'ERROR' : 'DONE',
        errorCode: i <= 3 ? 'MCP_TIMEOUT' : null,
        durationMs: 1800 + i * 200,
        attributedUsd: 0.25,
        programmingLanguage: 'go',
        servedModel: 'claude-sonnet-5-5',
      }),
    );
  }
  // 3) Agent turn with termination reason
  await repo.insertToolUsageEvent(
    makeToolEvent({
      ...place(alice),
      eventId: 'te-turn-1',
      eventTs: '2026-12-22T08:20:00.000Z',
      telemetrySource: 'client_otlp',
      eventKind: 'agent_turn',
      toolName: 'agent_turn',
      toolCategory: 'other',
      status: 'DONE',
      durationMs: 4200,
      generatorInvocations: 4,
      terminationReason: 'stop',
      programmingLanguage: 'typescript',
    }),
  );
  // 4) Research BU tool event (Carol) — must NOT leak to Engineering bu_admin / Platform team_manager
  await repo.insertToolUsageEvent(
    makeToolEvent({
      ...place(carol),
      eventId: 'te-res-1',
      eventTs: '2026-12-21T11:10:00.000Z',
      telemetrySource: 'client_otlp',
      conversationId: 'conv-vis-1',
      toolCallId: 'tc-vis-1',
      toolName: 'run_training_eval',
      toolCategory: 'terminal',
      mcpServer: null,
      status: 'DONE',
      durationMs: 900,
      attributedUsd: 0.6,
      programmingLanguage: 'python',
      repoSlug: 'acme/vision-models',
      projectTag: 'ml-lab',
      workflowType: 'ci_agent',
    }),
  );

  // Budget alerts, anomalies, and top-ups across both BUs for alerts_by_day & topups_by_day
  await repo.recordBudgetAlertIfNew('dedup-al-plat-1', {
    alertId: 'al-plat-1',
    eventTs: '2026-12-20T12:00:00.000Z',
    scopeType: 'user_monthly',
    scopeId: alice.userId,
    scopeName: alice.displayName,
    userEmail: alice.email,
    thresholdPct: 90,
    actualPct: 92,
    spendUsd: 32.2,
    effectiveLimitUsd: 35,
    actionTaken: 'DOWNGRADE',
    requestedModel: 'gemini-4-argon',
    acknowledged: false,
  });
  await repo.recordBudgetAlertIfNew('dedup-al-vis-1', {
    alertId: 'al-vis-1',
    eventTs: '2026-12-21T12:00:00.000Z',
    scopeType: 'team_monthly',
    scopeId: teamVis.teamId,
    scopeName: teamVis.name,
    userEmail: carol.email,
    thresholdPct: 70,
    actualPct: 72,
    spendUsd: 360,
    effectiveLimitUsd: 500,
    actionTaken: 'NOTIFY',
    requestedModel: 'gemini-4-neon',
    acknowledged: true,
  });
  await repo.upsertFinOpsAnomaly({
    anomalyId: 'anom-plat-1',
    detectedAt: '2026-12-21T09:00:00.000Z',
    scopeType: 'team',
    scopeId: teamPlat.teamId,
    scopeName: teamPlat.name,
    anomalyType: 'daily_spike',
    severity: 'critical',
    observedUsd: 28,
    baselineUsd: 5,
    zScore: 5.2,
    status: 'open',
  });
  await repo.upsertFinOpsAnomaly({
    anomalyId: 'anom-vis-1',
    detectedAt: '2026-12-21T10:00:00.000Z',
    scopeType: 'bu',
    scopeId: buRes.buId,
    scopeName: buRes.name,
    anomalyType: 'daily_spike',
    severity: 'warning',
    observedUsd: 120,
    baselineUsd: 30,
    zScore: 3.1,
    status: 'open',
  });

  const topupPlat = await repo.createTopUpRequest({
    requesterUserId: alice.userId,
    scopeType: 'user',
    scopeId: alice.userId,
    requestedUsd: 50,
    durationDays: 14,
    justification: 'Q4 release sprint',
    createdAt: '2026-12-20T10:00:00.000Z',
  });
  await repo.updateTopUpDecision(topupPlat.requestId, {
    status: 'approved',
    approvedUsd: 40,
    approverEmail: ADMIN_EMAIL,
    decisionNote: 'Approved',
    decidedAt: '2026-12-20T12:00:00.000Z',
    expiresAt: '2027-01-03T12:00:00.000Z',
  });
  await repo.createTopUpRequest({
    requesterUserId: carol.userId,
    scopeType: 'team',
    scopeId: teamVis.teamId,
    requestedUsd: 150,
    durationDays: 7,
    justification: 'Vision benchmark run',
    createdAt: '2026-12-21T08:00:00.000Z',
  });

  const get = async (url: string, email = ADMIN_EMAIL) => {
    const res = await app.inject({ method: 'GET', url, headers: headersFor(email) });
    return { status: res.statusCode, body: res.json(), text: res.body };
  };

  return {
    app,
    services,
    repo,
    org,
    buEng,
    buRes,
    teamPlat,
    teamMob,
    teamVis,
    alice,
    bob,
    carol,
    buAdmin,
    teamMgr,
    finops,
    auditor,
    get,
  };
}

describe('PR #41 Stage 3 — All 8 Push-Down Deep-Dive Analytics Endpoints', () => {
  it('serves all 8 deep-dive endpoints on realistic data and NEVER calls getUsageAnalyticsBuckets', async () => {
    const env = await setupRichEnterpriseEnv();
    const bucketSpy = vi.spyOn(env.repo, 'getUsageAnalyticsBuckets');

    // 1. Sessions Deep-Dive
    const sessRes = await env.get('/api/v1/analytics/deep-dive/sessions?range=30d&sortBy=totalUsd');
    expect(sessRes.status, sessRes.text).toBe(200);
    const sess: DeepDiveSessionsResponse = sessRes.body;
    expect(sess.source).toBe('sql');
    expect(sess.summary.totalSessions).toBe(3);
    expect(sess.items[0].conversationId).toBe('conv-plat-1');
    expect(sess.items[0].turnsCount).toBe(6);
    expect(sess.items[0].totalUsd).toBeCloseTo(42, 4);
    expect(sess.items[0].downgradedCount).toBe(1);
    expect(sess.items[0].blockedCount).toBe(1);
    expect(sess.items[0].errorCount).toBe(2);
    expect(sess.items.some((r) => r.conversationId === 'conv-probe-ignored')).toBe(false);

    // Filter sessions by provider=anthropic
    const sessAnth = await env.get('/api/v1/analytics/deep-dive/sessions?range=30d&provider=anthropic');
    expect(sessAnth.status).toBe(200);
    expect(sessAnth.body.items.every((r: { modelsUsed: string[] }) => r.modelsUsed.includes('claude-sonnet-5-5'))).toBe(true);

    // 2. Attribution Deep-Dive
    const attrRes = await env.get('/api/v1/analytics/deep-dive/attribution?range=30d&dimension=repo');
    expect(attrRes.status, attrRes.text).toBe(200);
    const attr: DeepDiveAttributionResponse = attrRes.body;
    expect(attr.dimension).toBe('repo');
    expect(attr.coverage.repoCoveragePct).toBe(100);
    expect(attr.byRepo.map((r) => r.key)).toContain('acme/platform-api');
    expect(attr.byProject.map((r) => r.key)).toContain('core-payments');
    expect(attr.byWorkflow.map((r) => r.key)).toEqual(
      expect.arrayContaining(['interactive_ide', 'ci_agent', 'background_subagent', 'api']),
    );
    expect(attr.workflowTrend.length).toBeGreaterThan(0);

    // 3. Governance Deep-Dive + live 30d historical Guardrails LimitBar backtest
    const govRes = await env.get(
      '/api/v1/analytics/deep-dive/governance?range=30d&alertPct=50&downgradePct=70&hardStopPct=85',
    );
    expect(govRes.status, govRes.text).toBe(200);
    const gov: DeepDiveGovernanceResponse = govRes.body;
    expect(gov.summary.downgradeCount).toBe(1);
    expect(gov.summary.blockCount).toBe(1);
    expect(gov.summary.longContextRequests).toBe(3); // 150k, 250k, 320k
    expect(gov.downgradeTransitions).toHaveLength(1);
    expect(gov.downgradeTransitions[0]).toMatchObject({
      requestedModel: 'gemini-4-argon',
      servedModel: 'gemini-4-hydrogen',
      requestCount: 1,
    });
    expect(gov.errorCodePareto.map((e) => e.errorCode)).toEqual(
      expect.arrayContaining(['BUDGET_EXHAUSTED', 'UPSTREAM_TIMEOUT']),
    );
    expect(gov.longContextOffenders[0].userId).toBe(env.alice.userId);
    expect(gov.longContextOffenders[0].over272kRequests).toBe(1);
    expect(gov.thresholdBacktest).not.toBeNull();
    // Alice spent $42 on a $35 cap (>85% = $29.75), so she would be downgraded & blocked
    expect(gov.thresholdBacktest!.wouldDowngradeUsersCount).toBeGreaterThanOrEqual(1);
    expect(gov.thresholdBacktest!.wouldBlockUsersCount).toBeGreaterThanOrEqual(1);
    expect(gov.thresholdBacktest!.estimatedSavingsUsd).toBeGreaterThan(0);

    // 4. Reliability & SLO Deep-Dive (supports range=1d|7d|14d|30d|90d or custom from/to)
    for (const r of ['1d', '7d', '14d', '30d', '90d']) {
      const rel = await env.get(`/api/v1/analytics/deep-dive/reliability?range=${r}`);
      expect(rel.status, `range=${r}: ${rel.text}`).toBe(200);
    }
    const relCustom = await env.get(
      '/api/v1/analytics/deep-dive/reliability?from=2026-12-16&to=2026-12-22',
    );
    expect(relCustom.status, relCustom.text).toBe(200);
    const rel: DeepDiveReliabilityResponse = relCustom.body;
    expect(rel.summary.totalRequests).toBe(9);
    expect(rel.summary.error5xxCount).toBe(1);
    expect(rel.summary.p95LatencyMs).toBeGreaterThan(0);
    expect(rel.summary.p50TtftMs).toBeGreaterThan(0);
    expect(rel.summary.avgBudgetCheckMs).toBeGreaterThan(0);
    expect(rel.summary.avgModelArmorMs).toBeGreaterThan(0);
    expect(rel.byModel.length).toBeGreaterThanOrEqual(3);
    expect(rel.bySurface.map((s) => s.clientSurface)).toEqual(
      expect.arrayContaining(['vscode', 'antigravity', 'antigravity-cli']),
    );

    // 5. Cohorts & Seat Breakeven (week & month granularity + custom seatPriceUsd)
    const cohWeek = await env.get(
      '/api/v1/analytics/deep-dive/cohorts?range=90d&granularity=week&seatPriceUsd=20',
    );
    expect(cohWeek.status, cohWeek.text).toBe(200);
    const cw: CohortRetentionResponse = cohWeek.body;
    expect(cw.granularity).toBe('week');
    expect(cw.seatBenchmarkUsd).toBe(20);
    expect(cw.cohorts.length).toBeGreaterThanOrEqual(2);
    expect(cw.stickiness.length).toBeGreaterThan(0);
    expect(cw.seatBreakevenBins.length).toBeGreaterThan(0);

    const cohMonth = await env.get(
      '/api/v1/analytics/deep-dive/cohorts?range=90d&granularity=month&seatPriceUsd=35',
    );
    expect(cohMonth.status).toBe(200);
    expect(cohMonth.body.granularity).toBe('month');
    expect(cohMonth.body.seatBenchmarkUsd).toBe(35);

    // 6. Budget Runway (bu, team, user + pagination + sorted by earliest projected exhaustion)
    const rwTeam = await env.get('/api/v1/analytics/deep-dive/runway?level=team&page=1&pageSize=2');
    expect(rwTeam.status, rwTeam.text).toBe(200);
    const rw: BudgetRunwayResponse = rwTeam.body;
    expect(rw.targetScopeType).toBe('team');
    expect(rw.total).toBeGreaterThanOrEqual(3);
    expect(rw.items).toHaveLength(2);
    // Platform ($42 / $40 cap -> exhausted, daysToHardStop=0) MUST come first!
    expect(rw.items[0].scopeId).toBe(env.teamPlat.teamId);
    expect(rw.items[0].risk).toBe('exhausted');
    expect(rw.items[0].daysToHardStop).toBe(0);
    // Verify ascending earliest-exhaustion order
    const d0 = rw.items[0].daysToHardStop ?? Number.POSITIVE_INFINITY;
    const d1 = rw.items[1].daysToHardStop ?? Number.POSITIVE_INFINITY;
    expect(d0).toBeLessThanOrEqual(d1);

    const rwBu = await env.get('/api/v1/analytics/deep-dive/runway?level=bu');
    expect(rwBu.status).toBe(200);
    expect(rwBu.body.targetScopeType).toBe('bu');
    expect(rwBu.body.items[0].scopeId).toBe(env.buEng.buId);

    const rwUser = await env.get('/api/v1/analytics/deep-dive/runway?level=user&page=1&pageSize=2');
    expect(rwUser.status).toBe(200);
    expect(rwUser.body.targetScopeType).toBe('user');
    // Alice ($42 / $35 cap) MUST be first!
    expect(rwUser.body.items[0].scopeId).toBe(env.alice.userId);
    expect(rwUser.body.items[0].risk).toBe('exhausted');

    // 7. Side-by-Side Compare (BU & Team, months=6|12 and range, max 6 validation)
    const cmpBu = await env.get(
      `/api/v1/analytics/deep-dive/compare?scopeType=bu&scopeIds=${env.buEng.buId},${env.buRes.buId}&months=6`,
    );
    expect(cmpBu.status, cmpBu.text).toBe(200);
    const cb: CompareScopesResponse = cmpBu.body;
    expect(cb.scorecards.map((s) => s.scopeId)).toEqual([env.buEng.buId, env.buRes.buId]);
    expect(cb.series).toHaveLength(2);
    expect(cb.scorecards[0].totalUsd).toBeGreaterThan(cb.scorecards[1].totalUsd);

    const cmpTeam = await env.get(
      `/api/v1/analytics/deep-dive/compare?scopeType=team&scopeIds=${env.teamPlat.teamId},${env.teamMob.teamId}&range=30d`,
    );
    expect(cmpTeam.status).toBe(200);
    expect(cmpTeam.body.scorecards).toHaveLength(2);

    const cmpTooMany = await env.get(
      '/api/v1/analytics/deep-dive/compare?scopeType=team&scopeIds=t1,t2,t3,t4,t5,t6,t7',
    );
    expect(cmpTooMany.status).toBe(400);

    // 8. Tool & Agent Deep-Dive Diagnostics
    const toolRes = await env.get('/api/v1/analytics/tools/deep-dive?range=30d');
    expect(toolRes.status, toolRes.text).toBe(200);
    const td: ToolDeepDiveDiagnosticsResponse = toolRes.body;
    expect(td.source).toBe('sql');
    expect(td.coverage.clientOtlpEvents).toBeGreaterThanOrEqual(5);
    expect(td.coverage.gatewayWireEvents).toBeGreaterThanOrEqual(1);
    expect(td.coverage.deduplicatedEvents).toBeGreaterThanOrEqual(1);
    expect(td.mcpQuadrant.map((m) => m.mcpServer)).toEqual(
      expect.arrayContaining(['github', 'deploy-mcp']),
    );
    expect(td.toolErrorCodes.some((e) => e.errorCode === 'MCP_TIMEOUT')).toBe(true);
    expect(td.retryLoops.some((r) => r.toolName === 'flaky_deploy' && r.attempts >= 4)).toBe(true);
    expect(td.schemaBloat.length).toBeGreaterThan(0);
    expect(td.languageUsage.map((l) => l.language)).toEqual(
      expect.arrayContaining(['typescript', 'go', 'python']),
    );
    expect(td.terminationReasons.some((t) => t.terminationReason === 'stop')).toBe(true);
    expect(td.modelToolMatrix.length).toBeGreaterThan(0);

    // 10k-USER SCALE INVARIANT: zero getUsageAnalyticsBuckets calls!
    expect(bucketSpy).not.toHaveBeenCalled();
  });

  it('dispatches cleanly to BigQueryTelemetryService when FinOps/Tool BQ tables are enabled', async () => {
    const mockBq = new BigQueryTelemetryService(
      {
        bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
        bqSocAuditTable: '',
        bqBillingExportTable: '',
        bqToolUsageTable: 'demo-proj.ag_finops.tool_usage_events',
      },
      {
        tokenFetcher: async () => 'fake-token',
        fetchImpl: async () =>
          Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] }),
      },
    );
    const env = await setupRichEnterpriseEnv({ bqTelemetry: mockBq });
    const bucketSpy = vi.spyOn(env.repo, 'getUsageAnalyticsBuckets');
    const bqBucketSpy = vi.spyOn(mockBq, 'getUsageAnalyticsBuckets');

    const sessSpy = vi.spyOn(mockBq, 'getDeepDiveSessions').mockResolvedValue({
      summary: {
        totalSessions: 1,
        totalTurns: 4,
        totalSpendUsd: 12.5,
        totalTokens: 50_000,
        avgCostPerSessionUsd: 12.5,
        avgTurnsPerSession: 4,
        medianCostPerSessionUsd: 12.5,
        p95CostPerSessionUsd: 12.5,
        unattributedRequestsCount: 0,
      },
      items: [
        {
          conversationId: 'bq-conv-1',
          userId: env.alice.userId,
          userEmail: env.alice.email,
          displayName: env.alice.email,
          orgId: env.org.orgId,
          buId: env.buEng.buId,
          buName: env.buEng.buId,
          teamId: env.teamPlat.teamId,
          teamName: env.teamPlat.teamId,
          startedAt: NOW_ISO,
          lastEventAt: NOW_ISO,
          durationSec: 120,
          turnsCount: 4,
          toolCallCount: 2,
          totalUsd: 12.5,
          cacheSavingsUsd: 1.5,
          inputTokens: 40_000,
          cachedInputTokens: 20_000,
          outputTokens: 8_000,
          thinkingTokens: 2_000,
          totalTokens: 50_000,
          cacheHitRatePct: 50,
          avgLatencyMs: 600,
          p95LatencyMs: 900,
          downgradedCount: 0,
          blockedCount: 0,
          errorCount: 0,
          primaryModel: 'gemini-4-neon',
          modelsUsed: ['gemini-4-neon'],
          clientSurface: 'vscode',
          repoSlug: 'acme/platform-api',
          projectTag: 'core-payments',
          workflowType: 'interactive_ide',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    });
    const toolSpy = vi.spyOn(mockBq, 'getToolDeepDiveDiagnostics').mockResolvedValue({
      coverage: {
        totalActiveToolUsers: 1,
        gatewayWireUsers: 1,
        clientOtlpUsers: 1,
        otlpUserCoveragePct: 100,
        gatewayWireEvents: 2,
        clientOtlpEvents: 2,
        deduplicatedEvents: 1,
        coalesceOverlapPct: 50,
        bySurface: [],
      },
      mcpQuadrant: [],
      toolErrorCodes: [],
      retryLoops: [],
      schemaBloat: [],
      languageUsage: [{ language: 'typescript', invocations: 2, sharePct: 100, uniqueUsers: 1, errorCount: 0, errorRatePct: 0, attributedUsd: 0.5, avgDurationMs: 100 }],
      terminationReasons: [],
      modelToolMatrix: [],
    });

    const sRes = await env.get('/api/v1/analytics/deep-dive/sessions?range=30d');
    expect(sRes.status).toBe(200);
    expect(sRes.body.source).toBe('bigquery');
    // Enriched with SQL display names & BU/team names!
    expect(sRes.body.items[0].displayName).toBe(env.alice.displayName);
    expect(sRes.body.items[0].buName).toBe('Engineering');
    expect(sRes.body.items[0].teamName).toBe('Platform');
    expect(sessSpy).toHaveBeenCalledTimes(1);

    const govSpy = vi.spyOn(mockBq, 'getDeepDiveGovernance').mockResolvedValue({
      summary: {
        totalRequests: 10,
        allowCount: 8,
        downgradeCount: 1,
        blockCount: 1,
        errorCount: 1,
        downgradeRatePct: 10,
        blockRatePct: 10,
        estimatedDowngradeSavingsUsd: 2.5,
        longContextRequests: 1,
        longContextSurchargeUsd: 1.2,
      },
      downgradeTransitions: [],
      scopeActions: [],
      errorCodePareto: [],
      longContextOffenders: [],
      longContextTiers: [],
      userSpendDistribution: [
        {
          userId: env.alice.userId,
          userEmail: env.alice.email,
          buId: env.buEng.buId,
          teamId: env.teamPlat.teamId,
          totalUsd: 40,
          maxDailyUsd: 18,
          requestCount: 6,
          maxInputTokens: 250_000,
          maxRequestUsd: 16,
        },
      ],
      thresholdBacktest: null,
    });
    const runwaySpy = vi.spyOn(mockBq, 'getDeepDiveRunway').mockResolvedValue({
      billingMonth: '2026-12',
      daysElapsed: 22,
      daysRemaining: 9,
      daysInMonth: 31,
      targetScopeType: 'team',
      summary: {
        totalScopes: 0,
        exhaustedCount: 0,
        criticalCount: 0,
        warningCount: 0,
        healthyCount: 0,
        uncappedCount: 0,
        totalMtdSpendUsd: 0,
        totalEffectiveLimitUsd: 0,
        totalProjectedEomUsd: 0,
        totalProjectedOverrunUsd: 0,
      },
      byBu: [],
      byTeam: [
        {
          scopeType: 'team',
          scopeId: env.teamVis.teamId,
          parentId: env.buRes.buId,
          mtdSpendUsd: 10,
          trailing7dSpendUsd: 5,
          activeDays: 3,
          activeUsersCount: 1,
          requestCount: 5,
        },
        {
          scopeType: 'team',
          scopeId: env.teamPlat.teamId,
          parentId: env.buEng.buId,
          mtdSpendUsd: 42,
          trailing7dSpendUsd: 28,
          activeDays: 7,
          activeUsersCount: 1,
          requestCount: 12,
        },
      ],
      topUsers: [],
      items: [],
      total: 0,
      page: 1,
      pageSize: 25,
      totalPages: 0,
    });

    const gRes = await env.get(
      '/api/v1/analytics/deep-dive/governance?range=30d&alertPct=60&downgradePct=80&hardStopPct=90',
    );
    expect(gRes.status).toBe(200);
    expect(gRes.body.source).toBe('bigquery');
    expect(govSpy).toHaveBeenCalledTimes(1);
    expect(gRes.body.thresholdBacktest.wouldBlockUsersCount).toBe(1);
    expect(gRes.body.thresholdBacktest.estimatedSavingsUsd).toBeGreaterThan(0);

    const rwRes = await env.get('/api/v1/analytics/deep-dive/runway?level=team');
    expect(rwRes.status).toBe(200);
    expect(rwRes.body.source).toBe('bigquery');
    expect(runwaySpy).toHaveBeenCalledTimes(1);
    // Enriched with SQL policies & sorted by earliest projected exhaustion (Platform exhausted first!)
    expect(rwRes.body.items[0].scopeId).toBe(env.teamPlat.teamId);
    expect(rwRes.body.items[0].scopeName).toBe('Platform');
    expect(rwRes.body.items[0].risk).toBe('exhausted');

    const tRes = await env.get('/api/v1/analytics/tools/deep-dive?range=30d');
    expect(tRes.status).toBe(200);
    expect(tRes.body.source).toBe('bigquery');
    expect(toolSpy).toHaveBeenCalledTimes(1);

    expect(bucketSpy).not.toHaveBeenCalled();
    expect(bqBucketSpy).not.toHaveBeenCalled();
  });
});

describe('PR #41 Stage 3 — Strict RBAC Scoping across All 6 Roles', () => {
  const DEEP_DIVE_PATHS = [
    '/api/v1/analytics/deep-dive/sessions',
    '/api/v1/analytics/deep-dive/attribution',
    '/api/v1/analytics/deep-dive/governance',
    '/api/v1/analytics/deep-dive/reliability',
    '/api/v1/analytics/deep-dive/cohorts',
    '/api/v1/analytics/deep-dive/runway',
    '/api/v1/analytics/deep-dive/compare',
    '/api/v1/analytics/tools/deep-dive',
  ];

  it('registers explicit RBAC route rules and blocks developers with 403 on all 8 endpoints', async () => {
    for (const p of DEEP_DIVE_PATHS) {
      const roles = getRequiredRolesForRoute('GET', p);
      expect(roles, `RBAC rule missing for ${p}`).toEqual([
        'org_admin',
        'bu_admin',
        'team_manager',
        'finops_viewer',
        'security_auditor',
      ]);
    }

    const env = await setupRichEnterpriseEnv();
    for (const p of DEEP_DIVE_PATHS) {
      const devRes = await env.get(p, env.alice.email);
      expect(devRes.status, `developer should get 403 on ${p}`).toBe(403);
      expect(devRes.body.code).toBe('FORBIDDEN_ROLE');

      // Read-only org roles succeed
      const finRes = await env.get(p, env.finops.email);
      expect(finRes.status, `finops_viewer should get 200 on ${p}: ${finRes.text}`).toBe(200);
      const audRes = await env.get(p, env.auditor.email);
      expect(audRes.status, `security_auditor should get 200 on ${p}: ${audRes.text}`).toBe(200);
    }
  });

  it('strictly clamps bu_admin and team_manager to their own scopes and forbids cross-scope access', async () => {
    const env = await setupRichEnterpriseEnv();

    // BU Admin (Engineering): org request clamps to Engineering BU; zero Research data leaked
    const buSess = await env.get(
      '/api/v1/analytics/deep-dive/sessions?scopeType=org&range=30d',
      env.buAdmin.email,
    );
    expect(buSess.status).toBe(200);
    expect(buSess.body.scope).toMatchObject({
      scopeType: 'bu',
      scopeId: env.buEng.buId,
      clamped: true,
    });
    expect(buSess.body.items.every((r: { buId: string }) => r.buId === env.buEng.buId)).toBe(true);
    expect(buSess.body.items.some((r: { conversationId: string }) => r.conversationId === 'conv-vis-1')).toBe(false);

    // BU Admin requesting Research BU or Vision team -> 403 FORBIDDEN_BU_SCOPE
    const buCrossBu = await env.get(
      `/api/v1/analytics/deep-dive/sessions?scopeType=bu&scopeId=${env.buRes.buId}`,
      env.buAdmin.email,
    );
    expect(buCrossBu.status).toBe(403);
    expect(buCrossBu.body.code).toBe('FORBIDDEN_BU_SCOPE');

    const buCrossTeam = await env.get(
      `/api/v1/analytics/tools/deep-dive?scopeType=team&scopeId=${env.teamVis.teamId}`,
      env.buAdmin.email,
    );
    expect(buCrossTeam.status).toBe(403);
    expect(buCrossTeam.body.code).toBe('FORBIDDEN_BU_SCOPE');

    // BU Admin comparing own BU's teams -> 200; comparing cross-BU team or other BU -> 403
    const buCmpOwnTeams = await env.get(
      `/api/v1/analytics/deep-dive/compare?scopeType=team&scopeIds=${env.teamPlat.teamId},${env.teamMob.teamId}`,
      env.buAdmin.email,
    );
    expect(buCmpOwnTeams.status).toBe(200);
    const buCmpOtherBu = await env.get(
      `/api/v1/analytics/deep-dive/compare?scopeType=bu&scopeIds=${env.buEng.buId},${env.buRes.buId}`,
      env.buAdmin.email,
    );
    expect(buCmpOtherBu.status).toBe(403);
    expect(buCmpOtherBu.body.code).toBe('FORBIDDEN_BU_SCOPE');

    // Team Manager (Platform): org/BU request clamps to Platform team; zero Mobile or Vision data leaked
    const tmSess = await env.get(
      '/api/v1/analytics/deep-dive/sessions?scopeType=org&range=30d',
      env.teamMgr.email,
    );
    expect(tmSess.status).toBe(200);
    expect(tmSess.body.scope).toMatchObject({
      scopeType: 'team',
      scopeId: env.teamPlat.teamId,
      clamped: true,
    });
    expect(tmSess.body.items.every((r: { teamId: string }) => r.teamId === env.teamPlat.teamId)).toBe(true);

    // Team Manager requesting Mobile team or BU-level runway or BU compare -> 403 FORBIDDEN_TEAM_SCOPE
    const tmOtherTeam = await env.get(
      `/api/v1/analytics/deep-dive/governance?scopeType=team&scopeId=${env.teamMob.teamId}`,
      env.teamMgr.email,
    );
    expect(tmOtherTeam.status).toBe(403);
    expect(tmOtherTeam.body.code).toBe('FORBIDDEN_TEAM_SCOPE');

    const tmBuRunway = await env.get(
      '/api/v1/analytics/deep-dive/runway?level=bu',
      env.teamMgr.email,
    );
    expect(tmBuRunway.status).toBe(403);
    expect(tmBuRunway.body.code).toBe('FORBIDDEN_TEAM_SCOPE');

    const tmBuCompare = await env.get(
      `/api/v1/analytics/deep-dive/compare?scopeType=bu&scopeIds=${env.buEng.buId}`,
      env.teamMgr.email,
    );
    expect(tmBuCompare.status).toBe(403);
    expect(tmBuCompare.body.code).toBe('FORBIDDEN_TEAM_SCOPE');

    // Tool deep-dive for team_manager excludes Vision python tool
    const tmTools = await env.get('/api/v1/analytics/tools/deep-dive?range=30d', env.teamMgr.email);
    expect(tmTools.status).toBe(200);
    expect(tmTools.body.languageUsage.some((l: { language: string }) => l.language === 'python')).toBe(false);

    // Tool deep-dive provider filter on SQLite/PG excludes non-matching provider tools
    const anthTools = await env.get('/api/v1/analytics/tools/deep-dive?range=30d&provider=anthropic');
    expect(anthTools.status).toBe(200);
    expect(anthTools.body.mcpQuadrant.map((m: { mcpServer: string }) => m.mcpServer)).toEqual(['deploy-mcp']);
    expect(anthTools.body.languageUsage.map((l: { language: string }) => l.language)).toEqual(['go']);

    // Runway RBAC anti-leak: bu_admin/team_manager passing narrower scopeType=user|team with wider level
    // MUST NEVER expose other BUs or other teams!
    const buUserLevelBu = await env.get(
      `/api/v1/analytics/deep-dive/runway?scopeType=user&scopeId=${env.alice.userId}&level=bu`,
      env.buAdmin.email,
    );
    expect(buUserLevelBu.status).toBe(200);
    expect(buUserLevelBu.body.items.map((r: { scopeId: string }) => r.scopeId)).toEqual([env.buEng.buId]);

    const buUserLevelTeam = await env.get(
      `/api/v1/analytics/deep-dive/runway?scopeType=user&scopeId=${env.alice.userId}&level=team`,
      env.buAdmin.email,
    );
    expect(buUserLevelTeam.status).toBe(200);
    expect(buUserLevelTeam.body.items.every((r: { parentId: string }) => r.parentId === env.buEng.buId)).toBe(true);
    expect(buUserLevelTeam.body.items.some((r: { scopeId: string }) => r.scopeId === env.teamVis.teamId)).toBe(false);

    const tmUserLevelTeam = await env.get(
      `/api/v1/analytics/deep-dive/runway?scopeType=user&scopeId=${env.alice.userId}&level=team`,
      env.teamMgr.email,
    );
    expect(tmUserLevelTeam.status).toBe(200);
    expect(tmUserLevelTeam.body.items.map((r: { scopeId: string }) => r.scopeId)).toEqual([env.teamPlat.teamId]);
  });
});

describe('PR #41 Stage 3 — Filter-Safe /api/v1/analytics/series & /api/v1/logs/finops', () => {
  it('applies provider, modelId, clientSurface, repoSlug, workflowType filters and wires new series kinds', async () => {
    const env = await setupRichEnterpriseEnv();

    // Unfiltered full series including all 3 new kinds + enriched week_hours + 4-tier prompt_lengths
    const fullRes = await env.get(
      '/api/v1/analytics/series?range=30d&include=spend_by_model,spend_by_model_day,alerts_by_day,topups_by_day,week_hours,prompt_lengths',
    );
    expect(fullRes.status, fullRes.text).toBe(200);
    const full: SeriesResponse = fullRes.body;
    expect(full.unavailable).toEqual([]);

    // spend_by_model_day matches spend_by_model
    expect(full.spendByModelDay!.models.length).toBeGreaterThanOrEqual(3);
    const modelDayTotal = full.spendByModelDay!.models.reduce((s, m) => s + m.totalUsd, 0);
    const modelTotal = full.spendByModel!.reduce((s, m) => s + m.totalUsd, 0);
    expect(modelDayTotal).toBeCloseTo(modelTotal, 4);

    // alerts_by_day & topups_by_day populated
    expect(full.alertsByDay!.totalAlerts).toBe(2);
    expect(full.alertsByDay!.totalAnomalies).toBe(2);
    expect(full.alertsByDay!.unacknowledgedAlerts).toBe(1);
    expect(full.alertsByDay!.openAnomalies).toBe(2);
    expect(full.alertsByDay!.byThreshold).toEqual([
      { pct: 70, count: 1 },
      { pct: 90, count: 1 },
    ]);

    expect(full.topupsByDay!.totalCount).toBe(2);
    expect(full.topupsByDay!.statusCounts).toMatchObject({ approved: 1, pending: 1 });
    expect(full.topupsByDay!.decisionLatencyBuckets.some((b) => b.label === '1h - 4h' && b.count === 1)).toBe(true);

    // Enriched week_hours (all 4 7x24 grids!)
    expect(full.weekHours!.grid).toHaveLength(7);
    expect(full.weekHours!.costGrid).toHaveLength(7);
    expect(full.weekHours!.tokensGrid).toHaveLength(7);
    expect(full.weekHours!.p95LatencyGrid).toHaveLength(7);
    const weekCostTotal = full.weekHours!.costGrid!.flat().reduce((a, b) => a + b, 0);
    expect(weekCostTotal).toBeCloseTo(modelTotal, 4);
    expect(full.weekHours!.tokensGrid!.flat().reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(Math.max(...full.weekHours!.p95LatencyGrid!.flat())).toBeGreaterThan(0);

    // 4-bucket prompt_lengths (preserves legacy 2-bucket buckets + 4-tier granularBuckets)
    expect(full.promptLengths!.buckets.map((b) => b.id)).toEqual(['under_100k', 'over_100k']);
    expect(full.promptLengths!.granularBuckets!.map((b) => b.id)).toEqual([
      'le_100k',
      '100k_200k',
      '200k_272k',
      'gt_272k',
    ]);
    const granById = new Map(full.promptLengths!.granularBuckets!.map((b) => [b.id, b]));
    expect(granById.get('100k_200k')!.requests).toBe(1);
    expect(granById.get('200k_272k')!.requests).toBe(1);
    expect(granById.get('gt_272k')!.requests).toBe(1);

    // Filter by provider=anthropic
    const anthSeries = await env.get(
      '/api/v1/analytics/series?range=30d&provider=anthropic&include=spend_by_model_day,week_hours,prompt_lengths',
    );
    expect(anthSeries.status).toBe(200);
    expect(anthSeries.body.spendByModelDay.models.map((m: { provider: string }) => m.provider)).toEqual([
      'anthropic',
    ]);
    // Alice $16 + Bob $15 = $31
    expect(anthSeries.body.spendByModelDay.models[0].totalUsd).toBeCloseTo(31, 4);

    // Filter by clientSurface=cli & workflowType=ci_agent
    const cliSeries = await env.get(
      '/api/v1/analytics/series?range=30d&clientSurface=cli&workflowType=ci_agent&include=spend_by_model_day',
    );
    expect(cliSeries.status).toBe(200);
    const cliTotal = cliSeries.body.spendByModelDay.models.reduce(
      (s: number, m: { totalUsd: number }) => s + m.totalUsd,
      0,
    );
    expect(cliTotal).toBeCloseTo(28, 4); // Alice $16 + Carol $12

    // RBAC on alerts_by_day & topups_by_day
    const tmAlertsTopups = await env.get(
      '/api/v1/analytics/series?range=30d&include=alerts_by_day,topups_by_day',
      env.teamMgr.email,
    );
    expect(tmAlertsTopups.status).toBe(200);
    expect(tmAlertsTopups.body.alertsByDay.totalAlerts).toBe(1); // Only Alice/Platform alert
    expect(tmAlertsTopups.body.alertsByDay.totalAnomalies).toBe(1); // Only Platform anomaly
    expect(tmAlertsTopups.body.topupsByDay.totalCount).toBe(1); // Only Alice top-up

    // security_auditor cannot read topups_by_day (403)
    const audTopups = await env.get(
      '/api/v1/analytics/series?range=30d&include=topups_by_day',
      env.auditor.email,
    );
    expect(audTopups.status).toBe(403);

    // /api/v1/logs/finops provider filter
    const finLogsAnth = await env.get('/api/v1/logs/finops?provider=anthropic');
    expect(finLogsAnth.status).toBe(200);
    expect(finLogsAnth.body.events.length).toBeGreaterThanOrEqual(3);
    expect(finLogsAnth.body.events.every((e: FinOpsEvent) => e.provider === 'anthropic')).toBe(true);
  });
});

describe('PR #41 Stage 3 — Enriched Portal, Broker, Ops Health SLO & Internal Telemetry', () => {
  it('enriches GET /api/v1/portal/me with range, runningTotal, cacheHitSeries, byRepo, byWorkflow, telemetryHealth while preserving developer redaction', async () => {
    const env = await setupRichEnterpriseEnv();

    // Developer view (mtd)
    const devRes = await env.get('/api/v1/portal/me?range=mtd', env.alice.email);
    expect(devRes.status, devRes.text).toBe(200);
    const devPortal: PortalMeResponse = devRes.body;
    expect(devPortal.periodRange).toBe('mtd');
    expect(devPortal.runningTotal).toBeDefined();
    expect(devPortal.runningTotal!.days.length).toBe(22);
    expect(devPortal.runningTotal!.cumulativeUsd.at(-1)).toBeCloseTo(42, 4);
    expect(devPortal.runningTotal!.monthlyCapUsd).toBe(35);
    expect(devPortal.cacheHitSeries!.length).toBe(22);
    expect(devPortal.byRepo!.map((r) => r.repoSlug)).toEqual(
      expect.arrayContaining(['acme/platform-api', 'acme/billing-worker']),
    );
    expect(devPortal.byWorkflow!.map((w) => w.workflowType)).toEqual(
      expect.arrayContaining(['interactive_ide', 'ci_agent', 'background_subagent']),
    );
    expect(devPortal.telemetryHealth).toMatchObject({
      otlpActive: true,
      lastClientVersion: '1.9.2',
      lastClientSurface: 'vscode',
      lastRepoSlug: 'acme/platform-api',
    });
    // Strict developer org/BU dollar redaction preserved!
    expect(devPortal.bu.monthlySpendUsd).toBe(0);
    expect(devPortal.bu.effectiveLimitUsd).toBe(0);
    expect(devPortal.org.monthlySpendUsd).toBe(0);
    expect(devPortal.org.effectiveLimitUsd).toBe(0);

    // Range=7d and Range=2026-11
    const r7d = await env.get('/api/v1/portal/me?range=7d', env.alice.email);
    expect(r7d.status).toBe(200);
    expect(r7d.body.periodRange).toBe('7d');
    expect(r7d.body.runningTotal.days).toHaveLength(7);

    const rNov = await env.get('/api/v1/portal/me?range=2026-11', env.alice.email);
    expect(rNov.status).toBe(200);
    expect(rNov.body.periodRange).toBe('2026-11');
    expect(rNov.body.runningTotal.cumulativeUsd.at(-1)).toBeCloseTo(4.5, 4);

    // Invalid range -> 400
    const rBad = await env.get('/api/v1/portal/me?range=invalid_range', env.alice.email);
    expect(rBad.status).toBe(400);
  });

  it('includes compact telemetryHealth on GET /api/v1/broker/me/usage', async () => {
    const env = await setupRichEnterpriseEnv();

    // Enroll a DPoP device for Alice and mint an ES256 broker access token
    const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
    const pubJwk = await exportJWK(publicKey);
    const thumbprint = await env.services.brokerCrypto.computeJwkThumbprint(
      pubJwk as Parameters<typeof env.services.brokerCrypto.computeJwkThumbprint>[0],
    );
    const device = await env.repo.createEnrolledDevice({
      userId: env.alice.userId,
      deviceName: 'Alice MacBook',
      os: 'macos',
      arch: 'arm64',
      clientVersion: '1.9.2',
      publicJwkJson: JSON.stringify(pubJwk),
      jwkThumbprint: thumbprint,
      refreshTokenHash: crypto.createHash('sha256').update('rt-alice').digest('hex'),
      refreshExpiresAt: '2027-01-30T00:00:00.000Z',
    });
    const accessToken = await env.services.brokerCrypto.signBrokerAccessToken({
      user: env.alice,
      deviceId: device.deviceId,
      jwkThumbprint: thumbprint,
      ttlSeconds: 900,
    });
    const ath = crypto.createHash('sha256').update(accessToken).digest('base64url');
    const dpopProof = await new SignJWT({
      htm: 'GET',
      htu: `${env.services.config.controlPlaneHost}/api/v1/broker/me/usage`,
      ath,
      jti: crypto.randomUUID(),
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: pubJwk })
      .setIssuedAt()
      .sign(privateKey);

    const res = await env.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage?details=1',
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: dpopProof,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.telemetryHealth).toMatchObject({
      otlpActive: true,
      lastClientVersion: '1.9.2',
      lastClientSurface: 'vscode',
      lastRepoSlug: 'acme/platform-api',
    });
  });

  it('uses SQL push-down repo.getGatewaySloSummary in /api/v1/ops/health-summary and persists all new telemetry columns via /api/v1/internal/telemetry/ingest', async () => {
    const env = await setupRichEnterpriseEnv();

    // 1. Ingest new telemetry columns via internal relay
    const ingestRes = await env.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': 'pr41-test-relay-secret' },
      payload: {
        finopsEvents: [
          {
            event_ts: '2026-12-22T11:30:00.000Z',
            request_id: 'req-pr41-col-test',
            trace_id: 'b'.repeat(32),
            org_id: env.org.orgId,
            bu_id: env.buEng.buId,
            team_id: env.teamPlat.teamId,
            user_id: env.alice.userId,
            user_email: env.alice.email,
            client_surface: 'vscode',
            requested_model: 'gemini-4-neon',
            served_model: 'gemini-4-neon',
            budget_action: 'ALLOW',
            input_tokens: 4000,
            output_tokens: 500,
            estimated_usd: 0.05,
            latency_ms: 480,
            http_status: 200,
            auth_method: 'citizen_dpop',
            error_code: 'NONE_TEST',
            ttft_ms: 145,
            budget_check_ms: 7,
            model_armor_ms: 29,
            repo_slug: 'acme/new-service',
            project_tag: 'pr41-tag',
            workflow_type: 'ci_agent',
          },
        ],
        toolUsageEvents: [
          {
            event_ts: '2026-12-22T11:30:05.000Z',
            event_id: 'te-pr41-col-test',
            telemetry_source: 'client_otlp',
            event_kind: 'tool_execution',
            org_id: env.org.orgId,
            bu_id: env.buEng.buId,
            team_id: env.teamPlat.teamId,
            user_id: env.alice.userId,
            user_email: env.alice.email,
            tool_name: 'run_tests',
            tool_category: 'terminal',
            status: 'DONE',
            auth_method: 'citizen_dpop',
            error_code: 'WARN_FLAKY',
            repo_slug: 'acme/new-service',
            project_tag: 'pr41-tag',
            workflow_type: 'ci_agent',
          },
        ],
      },
    });
    expect(ingestRes.statusCode, ingestRes.body).toBe(200);

    const savedFin = await env.repo.getEventByTraceId('b'.repeat(32));
    expect(savedFin).toMatchObject({
      authMethod: 'citizen_dpop',
      errorCode: 'NONE_TEST',
      ttftMs: 145,
      budgetCheckMs: 7,
      modelArmorMs: 29,
      repoSlug: 'acme/new-service',
      projectTag: 'pr41-tag',
      workflowType: 'ci_agent',
    });

    const savedTools = await env.repo.listToolUsageEvents({ userId: env.alice.userId, limit: 50 });
    const ingestedTool = savedTools.events.find((t) => t.eventId === 'te-pr41-col-test');
    expect(ingestedTool).toMatchObject({
      authMethod: 'citizen_dpop',
      errorCode: 'WARN_FLAKY',
      repoSlug: 'acme/new-service',
      projectTag: 'pr41-tag',
      workflowType: 'ci_agent',
    });

    // 2. Verify /api/v1/ops/health-summary calls repo.getGatewaySloSummary (SQL push-down, NOT listFinOpsEvents!)
    const sloSpy = vi.spyOn(env.repo, 'getGatewaySloSummary');
    const listFinSpy = vi.spyOn(env.repo, 'listFinOpsEvents');
    const healthRes = await env.get('/api/v1/ops/health-summary?force=true');
    expect(healthRes.status, healthRes.text).toBe(200);
    expect(sloSpy).toHaveBeenCalledTimes(1);
    expect(listFinSpy).not.toHaveBeenCalled();
    expect(healthRes.body.slo24h.totalRequests).toBeGreaterThanOrEqual(4);
    expect(healthRes.body.slo24h.error5xxCount).toBe(1);
    expect(healthRes.body.slo24h.p50TtftMs).toBeGreaterThan(0);
    expect(healthRes.body.slo24h.avgBudgetCheckMs).toBeGreaterThan(0);
    expect(healthRes.body.slo24h.avgModelArmorMs).toBeGreaterThan(0);
  });
});

describe('PR #41 Stage 3 — SQLite / PostgreSQL Schema-Index Parity & BigQuery View Parity', () => {
  it('keeps SQLite (repository.ts), PostgreSQL (pgRepository.ts), and db/schema.sql in strict column & index parity', () => {
    const sqliteSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps/api/src/db/repository.ts'),
      'utf8',
    );
    const pgSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps/api/src/db/pgRepository.ts'),
      'utf8',
    );
    const schemaSql = fs.readFileSync(path.join(REPO_ROOT, 'db/schema.sql'), 'utf8');

    const requiredColumns = [
      'auth_method',
      'error_code',
      'ttft_ms',
      'budget_check_ms',
      'model_armor_ms',
      'repo_slug',
      'project_tag',
      'workflow_type',
      'conversation_id',
    ];
    for (const col of requiredColumns) {
      expect(sqliteSrc, `SQLite missing ${col}`).toContain(col);
      expect(pgSrc, `PG missing ${col}`).toContain(col);
      expect(schemaSql, `db/schema.sql missing ${col}`).toContain(col);
    }

    const requiredIndexSuffixes = [
      'finops_repo_ts',
      'finops_project_ts',
      'finops_conv_ts',
      'finops_model_ts',
      'finops_provider_ts',
      'finops_downgrade_ts',
      'finops_action_scope_ts',
      'finops_status_ts',
      'finops_workflow_ts',
      'finops_surface_ts',
      'finops_long_context_ts',
      'tools_user_ts',
      'tools_kind_status_ts',
      'tools_mcp_ts',
      'tools_name_ts',
      'tools_conv_ts',
      'tools_lang_ts',
    ];
    for (const suffix of requiredIndexSuffixes) {
      expect(sqliteSrc, `SQLite missing idx_${suffix}`).toContain(`idx_${suffix}`);
      expect(pgSrc, `PG missing idx_pg_${suffix}`).toContain(`idx_pg_${suffix}`);
      expect(schemaSql, `db/schema.sql missing idx_pg_${suffix}`).toContain(`idx_pg_${suffix}`);
    }
  });

  it('keeps db/bigquery_views.sql and infra/terraform/modules/observability/main.tf in strict view & column parity', () => {
    const bqViewsSql = fs.readFileSync(path.join(REPO_ROOT, 'db/bigquery_views.sql'), 'utf8');
    const tfMain = fs.readFileSync(
      path.join(REPO_ROOT, 'infra/terraform/modules/observability/main.tf'),
      'utf8',
    );

    const viewNames = [
      'v_finops_hierarchy_monthly',
      'v_reconciliation_daily',
      'v_finops_focus_daily',
      'v_finops_attribution_daily',
      'v_tool_usage_unified',
    ];

    const normalizeViewSql = (sql: string) =>
      sql
        .replace(/`\$\{var\.project_id\}\.\$\{google_bigquery_dataset\.ag_finops\.dataset_id\}\.\$\{google_bigquery_table\.([a-z_]+)\.table_id\}`/g, '`<PROJECT>.ag_finops.$1`')
        .replace(/`<PROJECT_ID>\.ag_finops\.([a-z_]+)`/g, '`<PROJECT>.ag_finops.$1`')
        .replace(/`\$\{trimspace\(var\.bq_billing_export_table\)\}`/g, '`<BILLING_TABLE>`')
        .replace(/`<BILLING_EXPORT_TABLE>`/g, '`<BILLING_TABLE>`')
        .replace(/'\$\{var\.project_id\}'/g, "'<PROJECT>'")
        .replace(/'<PROJECT_ID>'/g, "'<PROJECT>'")
        .replace(/\s+/g, ' ')
        .trim();

    for (const viewName of viewNames) {
      const sqlMatch = bqViewsSql.match(
        new RegExp(`CREATE OR REPLACE VIEW \`<PROJECT_ID>\\.ag_finops\\.${viewName}\` AS([\\s\\S]*?);`),
      );
      const tfMatch = tfMain.match(
        new RegExp(`resource "google_bigquery_table" "${viewName}"[\\s\\S]*?query\\s*=\\s*<<-SQL([\\s\\S]*?)\\n\\s*SQL`),
      );
      expect(sqlMatch, `db/bigquery_views.sql missing view ${viewName}`).not.toBeNull();
      expect(tfMatch, `Terraform observability/main.tf missing view ${viewName}`).not.toBeNull();
      expect(
        normalizeViewSql(tfMatch![1]),
        `View ${viewName} SQL drifted between db/bigquery_views.sql and Terraform main.tf`,
      ).toBe(normalizeViewSql(sqlMatch![1]));
    }

    // Verify all newly projected columns in v_tool_usage_unified exist in both files
    for (const col of [
      'auth_method',
      'trajectory_id',
      'execution_id',
      'step_type',
      'programming_language',
      'termination_reason',
      'repo_slug',
      'project_tag',
      'workflow_type',
    ]) {
      expect(bqViewsSql, `bqViewsSql missing ${col}`).toContain(`AS ${col}`);
      expect(tfMain, `tfMain missing ${col}`).toContain(`AS ${col}`);
    }
  });

  it('generates valid PostgreSQL 16 SQL ($1..$N, zero SQLite leaks) and valid BigQuery Standard SQL across all new push-down queries', async () => {
    const capturedPg: Array<{ sql: string; params: ReadonlyArray<string | number> }> = [];
    const pgAdapter = {
      dialect: POSTGRES_DEEP_DIVE_DIALECT,
      query: async (sql: string, params: ReadonlyArray<string | number>) => {
        capturedPg.push({ sql, params });
        return [];
      },
      listModels: async () => [],
      listOrganizations: async () => [
        { orgId: 'o1', name: 'Org', costCenter: null, active: true, createdAt: NOW_ISO, updatedAt: NOW_ISO },
      ],
      listBusinessUnits: async () => [
        { buId: 'b1', orgId: 'o1', name: 'BU1', costCenter: 'CC1', buAdminEmail: null, active: true, createdAt: NOW_ISO, updatedAt: NOW_ISO },
      ],
      listTeams: async () => [
        { teamId: 't1', buId: 'b1', orgId: 'o1', name: 'Team1', managerEmail: 'm@example.com', litellmTeamId: null, active: true, expiresAt: null, createdAt: NOW_ISO, updatedAt: NOW_ISO },
      ],
      listBudgetPolicies: async () => [],
    };
    const filter = {
      sinceIso: '2026-12-01T00:00:00.000Z',
      untilIso: '2026-12-23T00:00:00.000Z',
      orgId: 'o1',
      buId: 'b1',
      teamId: 't1',
      userId: 'u1',
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      clientSurface: 'vscode',
      repoSlug: 'acme/api',
      projectTag: 'core',
      workflowType: 'ci_agent',
      search: 'foo',
      page: 1,
      pageSize: 25,
    };

    await runGatewaySloSummary(pgAdapter, filter.sinceIso, { windowHours: 24, buId: 'b1' });
    await runDeepDiveSessions(pgAdapter, filter);
    await runDeepDiveAttribution(pgAdapter, { ...filter, dimension: 'repo' }, 'America/New_York');
    await runDeepDiveGovernance(
      pgAdapter,
      filter,
      { dailyCapUsd: 10, monthlyCapUsd: 50, maxInputTokens: 100_000, maxCostPerRequestUsd: 2, alertPct: 70, downgradePct: 85, hardStopPct: 95 },
      'America/New_York',
    );
    await runDeepDiveReliability(pgAdapter, filter, 'America/New_York', 99.5);
    await runDeepDiveCohorts(pgAdapter, filter, 30, { granularity: 'week', timeZone: 'America/New_York' });
    await runDeepDiveCohorts(pgAdapter, filter, 30, { granularity: 'month', timeZone: 'UTC' });
    await runDeepDiveRunway(pgAdapter, { ...filter, targetScopeType: 'user', billingMonth: '2026-12', todayKey: '2026-12-22' });
    await runDeepDiveCompare(pgAdapter, filter, 'team', ['t1', 't2'], 6, 'America/New_York');
    await runToolDeepDiveDiagnostics(pgAdapter, filter);
    await runPersonalDeepDive(pgAdapter, 'u1', filter.sinceIso, filter.untilIso, 'America/New_York');

    const pgSeriesDialect: SeriesDialect = {
      placeholder: (i, t) => (t === 'timestamp' ? `$${i}::timestamptz` : `$${i}`),
      localTime: () => `TO_CHAR(event_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
      hoursSince: (s) => `FLOOR((EXTRACT(EPOCH FROM event_ts) - ${s}) / 3600)::int`,
      excludeModelChecks: '1 = 1',
      protectedRequest: '1 = 0',
      percentile: (col, pct) => `PERCENTILE_DISC(${pct / 100}) WITHIN GROUP (ORDER BY ${col})`,
      contains: (col, needle) => `POSITION(${needle} IN ${col}) > 0`,
      providerClause: (prov, addParam) => `LOWER(COALESCE(provider, '')) = ${addParam(prov.trim().toLowerCase())}`,
      localDayForColumn: (col, tz, sinceIso) => POSTGRES_DEEP_DIVE_DIALECT.localDay(col, tz, sinceIso),
      boolFalse: (col) => `COALESCE(${col}, FALSE) = FALSE`,
      hoursBetween: (a, b) => `EXTRACT(EPOCH FROM (${b} - ${a}))::double precision / 3600.0`,
    };
    for (const q of [
      spendByModelDayQuery(pgSeriesDialect, 'finops_events', filter, 'America/New_York'),
      weekHoursQuery(pgSeriesDialect, 'finops_events', filter, 'America/New_York'),
      promptLengthsQuery(pgSeriesDialect, 'finops_events', filter),
      alertsByDayQuery(pgSeriesDialect, { buId: 'b1', sinceIso: filter.sinceIso, untilIso: filter.untilIso }, 'America/New_York'),
      anomaliesByDayQuery(pgSeriesDialect, { buId: 'b1', sinceIso: filter.sinceIso, untilIso: filter.untilIso }, 'America/New_York'),
      topupsByDayQuery(pgSeriesDialect, { buId: 'b1', sinceIso: filter.sinceIso, untilIso: filter.untilIso }, 'America/New_York'),
      topupDecisionLatencyQuery(pgSeriesDialect, { buId: 'b1', sinceIso: filter.sinceIso, untilIso: filter.untilIso }),
    ]) {
      capturedPg.push({ sql: q.sql, params: q.params.map((p) => p.value) });
    }

    expect(capturedPg.length).toBeGreaterThanOrEqual(30);
    for (const { sql, params } of capturedPg) {
      expect(sql, `SQLite function leaked into PG query: ${sql}`).not.toMatch(/\b(strftime|julianday|GROUP_CONCAT|INSTR)\b/i);
      expect(sql, `Raw ? placeholder leaked into PG query: ${sql}`).not.toContain('?');
      const indices = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      const maxIndex = indices.length > 0 ? Math.max(...indices) : 0;
      expect(maxIndex).toBe(params.length);
      for (let i = 1; i <= maxIndex; i += 1) {
        expect(indices, `Missing placeholder $${i} in PG query`).toContain(i);
      }
    }

    // Verify all BigQuery push-down queries
    const capturedBq: Array<{
      sql: string;
      params: Array<{ name: string; parameterType: { type: string } }>;
    }> = [];
    const mockBq = new BigQueryTelemetryService(
      {
        bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
        bqSocAuditTable: '',
        bqBillingExportTable: '',
        bqToolUsageTable: 'demo-proj.ag_finops.tool_usage_events',
      },
      {
        tokenFetcher: async () => 'fake-token',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}'));
          capturedBq.push({ sql: body.query, params: body.queryParameters ?? [] });
          return Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] });
        },
      },
    );

    await mockBq.getDeepDiveSessions(filter, { timeZone: 'America/New_York' });
    await mockBq.getDeepDiveAttribution({ ...filter, dimension: 'repo' }, { timeZone: 'America/New_York' });
    await mockBq.getDeepDiveGovernance(
      filter,
      { dailyCapUsd: 10, monthlyCapUsd: 50, maxInputTokens: 100_000, maxCostPerRequestUsd: 2, downgradePct: 80, hardStopPct: 95 },
      'America/New_York',
    );
    await mockBq.getDeepDiveReliability(filter, { timeZone: 'America/New_York', sloTargetPct: 99.5 });
    await mockBq.getDeepDiveCohorts(filter, 30, { granularity: 'week', timeZone: 'America/New_York' });
    await mockBq.getDeepDiveRunway(
      { ...filter, targetScopeType: 'user', billingMonth: '2026-12', monthStartIso: filter.sinceIso },
      'America/New_York',
    );
    await mockBq.getDeepDiveCompare(filter, 'team', ['t1', 't2'], 6, { timeZone: 'America/New_York' });
    await mockBq.getToolDeepDiveDiagnostics(filter, { timeZone: 'America/New_York' });
    await mockBq.getPersonalDeepDive('u1', filter.sinceIso, filter.untilIso, { timeZone: 'America/New_York' });

    expect(capturedBq.length).toBeGreaterThanOrEqual(30);
    for (const { sql, params } of capturedBq) {
      const paramMap = new Map(params.map((p) => [p.name, p.parameterType.type]));
      expect(paramMap.size).toBe(params.length);
      for (const m of sql.matchAll(/@([a-zA-Z0-9_]+)/g)) {
        expect(paramMap.has(m[1]), `Undeclared BQ param @${m[1]} in: ${sql}`).toBe(true);
      }
      for (const m of sql.matchAll(/APPROX_TOP_COUNT\s*\([^\n]+/g)) {
        expect(m[0]).not.toMatch(/\b(COUNT|SUM|AVG|MAX|MIN|ANY_VALUE|ARRAY_AGG|COUNTIF|LOGICAL_OR)\s*\(/);
      }
      expect(sql).not.toMatch(/TIMESTAMP_SUB\s*\([^)]*\bDAY\b/i);
      if (sql.includes('dedup_key') && sql.includes('GROUP BY 1')) {
        const tsIdx = sql.indexOf('event_ts >=');
        const grpIdx = sql.indexOf('GROUP BY 1');
        expect(tsIdx).toBeGreaterThan(-1);
        expect(tsIdx).toBeLessThan(grpIdx);
      }
    }
  });
});
