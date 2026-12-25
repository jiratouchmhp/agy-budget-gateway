import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SERIES_KINDS,
  buildFocus12Csv,
  type AlertsByDaySeries,
  type BudgetRunwayResponse,
  type BudgetRunwayRow,
  type ClientTelemetryCoverage,
  type CohortRetentionResponse,
  type CohortRow,
  type CompareScopeScorecard,
  type CompareScopeSeries,
  type CompareScopesResponse,
  type DeepDiveAttributionResponse,
  type DeepDiveAttributionRow,
  type DeepDiveFilter,
  type DeepDiveGovernanceResponse,
  type DeepDiveReliabilityResponse,
  type DeepDiveSessionRow,
  type DeepDiveSessionsResponse,
  type DeepDiveWorkflowTrendPoint,
  type DowngradeTransitionRow,
  type ErrorCodeParetoRow,
  type FinOpsEvent,
  type Focus12Record,
  type LanguageUsageRow,
  type LongContextOffenderRow,
  type McpQuadrantPoint,
  type ModelReliabilityRow,
  type ModelToolMatrixCell,
  type PortalMeResponse,
  type PromptLengths,
  type ScopeActionRow,
  type SeatBreakevenBin,
  type SeriesKind,
  type SeriesResponse,
  type SloDailyPoint,
  type SpendByModelDaySeries,
  type StickinessPoint,
  type SurfaceReliabilityRow,
  type TerminationReasonRow,
  type ThresholdBacktestResult,
  type ToolDeepDiveDiagnosticsResponse,
  type ToolErrorCodeRow,
  type ToolRetryLoopRow,
  type ToolSchemaBloatRow,
  type ToolUsageEvent,
  type TopupsByDaySeries,
  type WeekHours,
} from '../index.js';

describe('Series contract enrichments and backwards compatibility', () => {
  it('registers spend_by_model_day, alerts_by_day, and topups_by_day in SERIES_KINDS without breaking legacy kinds', () => {
    const legacyKinds: readonly SeriesKind[] = [
      'spend_by_child',
      'spend_by_person',
      'vendors_by_child',
      'spend_by_model',
      'spend_by_app',
      'outcomes_by_day',
      'outcomes_by_hour',
      'findings_by_day',
      'activity_by_day',
      'week_hours',
      'people_spread',
      'prompt_lengths',
      'access_summary',
    ];
    for (const kind of legacyKinds) {
      assert.ok(SERIES_KINDS.includes(kind), `legacy series kind '${kind}' must remain present`);
    }
    assert.ok(SERIES_KINDS.includes('spend_by_model_day'));
    assert.ok(SERIES_KINDS.includes('alerts_by_day'));
    assert.ok(SERIES_KINDS.includes('topups_by_day'));
  });

  it('keeps WeekHours and PromptLengths backwards-compatible while supporting enriched fields', () => {
    const legacyWeekHours: WeekHours = {
      timezone: 'UTC',
      grid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0)),
    };
    assert.equal(legacyWeekHours.grid.length, 7);
    assert.equal(legacyWeekHours.costGrid, undefined);

    const enrichedWeekHours: WeekHours = {
      ...legacyWeekHours,
      costGrid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 1.25)),
      tokensGrid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 5000)),
      p95LatencyGrid: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 820)),
    };
    assert.equal(enrichedWeekHours.costGrid?.[0]?.[0], 1.25);
    assert.equal(enrichedWeekHours.tokensGrid?.[0]?.[0], 5000);
    assert.equal(enrichedWeekHours.p95LatencyGrid?.[0]?.[0], 820);

    const legacyPromptLengths: PromptLengths = {
      buckets: [
        { id: 'under_100k', label: 'Up to 100,000 tokens', requests: 120, costUsd: 14.5 },
        { id: 'over_100k', label: 'Over 100,000 tokens', requests: 8, costUsd: 9.2 },
      ],
      pastPriceStep: { requests: 3, costUsd: 5.1 },
    };
    assert.equal(legacyPromptLengths.buckets.length, 2);

    const granularPromptLengths: PromptLengths = {
      buckets: [
        { id: 'le_100k', label: '<= 100k', requests: 120, costUsd: 14.5, surchargeUsd: 0 },
        { id: '100k_200k', label: '100k-200k', requests: 5, costUsd: 4.1, surchargeUsd: 0 },
        { id: '200k_272k', label: '200k-272k', requests: 2, costUsd: 2.9, surchargeUsd: 0.9 },
        { id: 'gt_272k', label: '> 272k', requests: 1, costUsd: 2.2, surchargeUsd: 1.1 },
      ],
      pastPriceStep: { requests: 3, costUsd: 5.1 },
      granularBuckets: [
        { id: 'le_100k', label: '<= 100k', requests: 120, costUsd: 14.5, surchargeUsd: 0 },
        { id: '100k_200k', label: '100k-200k', requests: 5, costUsd: 4.1, surchargeUsd: 0 },
        { id: '200k_272k', label: '200k-272k', requests: 2, costUsd: 2.9, surchargeUsd: 0.9 },
        { id: 'gt_272k', label: '> 272k', requests: 1, costUsd: 2.2, surchargeUsd: 1.1 },
      ],
    };
    assert.equal(granularPromptLengths.granularBuckets?.length, 4);

    const spendByModelDay: SpendByModelDaySeries = {
      days: ['2026-12-23', '2026-12-24'],
      models: [
        {
          modelId: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          provider: 'google',
          totalUsd: 18.5,
          dailyUsd: [8.0, 10.5],
        },
      ],
    };
    const alertsByDay: AlertsByDaySeries = {
      days: ['2026-12-23', '2026-12-24'],
      budgetAlerts: [1, 2],
      anomalies: [0, 1],
      totalAlerts: 3,
      totalAnomalies: 1,
      unacknowledgedAlerts: 2,
      openAnomalies: 1,
      byThreshold: [
        { pct: 70, count: 2 },
        { pct: 90, count: 1 },
      ],
    };
    const topupsByDay: TopupsByDaySeries = {
      days: ['2026-12-23', '2026-12-24'],
      approvedCount: [1, 0],
      deniedCount: [0, 1],
      pendingCount: [0, 1],
      requestedUsd: [50, 75],
      approvedUsd: [50, 0],
      totalCount: 3,
      statusCounts: { approved: 1, rejected: 1, pending: 1 },
      decisionLatencyBuckets: [{ label: '< 1h', count: 2 }],
    };

    const response: SeriesResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      billingMonth: '2026-12',
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      days: ['2026-12-23', '2026-12-24'],
      weekHours: enrichedWeekHours,
      promptLengths: granularPromptLengths,
      spendByModelDay,
      alertsByDay,
      topupsByDay,
      unavailable: [],
    };
    assert.equal(response.spendByModelDay?.models[0]?.modelId, 'gemini-4-neon');
    assert.equal(response.alertsByDay?.totalAlerts, 3);
    assert.equal(response.topupsByDay?.totalCount, 3);
  });
});

describe('FinOpsEvent, ToolUsageEvent, Focus12Record, and PortalMeResponse contracts', () => {
  it('supports optional latency/attribution metadata and widened Focus12Record pricing categories', () => {
    const finopsEv: FinOpsEvent = {
      eventId: 'ev-1',
      requestId: 'req-1',
      traceId: 'tr-1',
      eventTs: '2026-12-25T00:00:00Z',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      userId: 'usr-1',
      userEmail: 'dev@example.com',
      clientSurface: 'antigravity',
      requestedModel: 'gemini-4-argon',
      servedModel: 'gemini-4-hydrogen',
      provider: 'google',
      budgetAction: 'DOWNGRADE',
      triggeredScope: 'user_monthly',
      wasDowngraded: true,
      inputTokens: 12000,
      cachedInputTokens: 8000,
      outputTokens: 600,
      thinkingTokens: 200,
      costMicroUsd: 25000,
      estimatedUsd: 0.025,
      cacheSavingsUsd: 0.01,
      latencyMs: 910,
      httpStatus: 200,
      authMethod: 'mtls_cert',
      errorCode: null,
      ttftMs: 240,
      budgetCheckMs: 4,
      modelArmorMs: 32,
      repoSlug: 'example-org/platform',
      projectTag: 'core-api',
      workflowType: 'interactive_ide',
      conversationId: 'conv-123',
    };
    assert.equal(finopsEv.ttftMs, 240);
    assert.equal(finopsEv.modelArmorMs, 32);

    const toolEv: ToolUsageEvent = {
      eventId: 'tev-1',
      eventTs: '2026-12-25T00:00:00Z',
      telemetrySource: 'client_otlp',
      eventKind: 'tool_execution',
      requestId: 'req-1',
      traceId: 'tr-1',
      conversationId: 'conv-123',
      trajectoryId: 'traj-1',
      executionId: 'exec-1',
      toolCallId: 'call-1',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      userId: 'usr-1',
      userEmail: 'dev@example.com',
      clientSurface: 'antigravity',
      clientVersion: '1.2.0',
      authMethod: 'mtls_cert',
      servedModel: 'gemini-4-neon',
      toolName: 'run_command',
      toolCategory: 'terminal',
      mcpServer: null,
      stepType: 'tool_call',
      status: 'DONE',
      errorCode: null,
      durationMs: 412,
      argBytes: 128,
      resultBytes: 1024,
      resultEstTokens: 256,
      declaredToolCount: 18,
      toolSchemaEstTokens: 4200,
      attributedUsd: 0.012,
      generatorInvocations: 1,
      programmingLanguage: 'typescript',
      terminationReason: 'stop',
      repoSlug: 'example-org/platform',
      projectTag: 'core-api',
      workflowType: 'interactive_ide',
    };
    assert.equal(toolEv.repoSlug, 'example-org/platform');
    assert.equal(toolEv.workflowType, 'interactive_ide');

    const focusRows: Focus12Record[] = (['Standard', 'Committed', 'Negotiated'] as const).map(
      (cat, idx) => ({
        BillingPeriodStart: '2026-12-01T00:00:00Z',
        BillingPeriodEnd: '2027-01-01T00:00:00Z',
        ChargePeriodStart: '2026-12-24T00:00:00Z',
        ChargePeriodEnd: '2026-12-25T00:00:00Z',
        ChargeCategory: 'Usage',
        ChargeFrequency: 'Usage-Based',
        BillingAccountId: 'org-1',
        BillingAccountName: 'Example Org',
        SubAccountId: 'bu-1',
        SubAccountName: 'Engineering',
        ProviderName: 'Google Cloud',
        PublisherName: 'Google',
        ServiceCategory: 'AI and Machine Learning',
        ServiceName: 'Vertex AI / Antigravity PAYG',
        SkuId: 'gemini-4-neon',
        SkuPriceId: `sku-${idx}`,
        PricingCategory: cat,
        PricingUnit: '1M Tokens',
        PricingQuantity: 1.5,
        ListUnitPrice: 10,
        ListCost: 15,
        ContractedCost: cat === 'Standard' ? undefined : 12.75,
        EffectiveCost: cat === 'Standard' ? 15 : 12.75,
        BilledCost: cat === 'Standard' ? 15 : 12.75,
        BillingCurrency: 'USD',
        Tags: '{}',
      }),
    );
    const csv = buildFocus12Csv(focusRows);
    assert.ok(csv.includes('Committed'));
    assert.ok(csv.includes('Negotiated'));
    assert.ok(csv.includes('Standard'));

    const portalExtra: Pick<
      PortalMeResponse,
      'periodRange' | 'runningTotal' | 'cacheHitSeries' | 'byRepo' | 'byWorkflow' | 'telemetryHealth'
    > = {
      periodRange: '30d',
      runningTotal: {
        days: ['2026-12-24', '2026-12-25'],
        cumulativeUsd: [10, 16.5],
        dailyUsd: [10, 6.5],
        projectedEomUsd: 42.0,
        monthlyCapUsd: 100.0,
        downgradeUsd: 90.0,
      },
      cacheHitSeries: [{ day: '2026-12-24', cacheHitPct: 68.5, requests: 40 }],
      byRepo: [{ repoSlug: 'example-org/platform', costUsd: 12.5, requests: 30 }],
      byWorkflow: [{ workflowType: 'interactive_ide', costUsd: 16.5, requests: 40 }],
      telemetryHealth: {
        otlpActive: true,
        lastOtlpAt: '2026-12-25T00:00:00Z',
        lastClientVersion: '1.2.0',
        lastClientSurface: 'antigravity',
        lastRepoSlug: 'example-org/platform',
      },
    };
    assert.equal(portalExtra.telemetryHealth?.otlpActive, true);
  });
});

describe('Push-down Deep-Dive Analytics contracts', () => {
  it('exports DeepDiveFilter and all 8 deep-dive response contracts cleanly', () => {
    const filter: DeepDiveFilter = {
      sinceIso: '2026-12-01T00:00:00Z',
      untilIso: '2026-12-25T00:00:00Z',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      userId: 'usr-1',
      provider: 'google',
      modelId: 'gemini-4-neon',
      clientSurface: 'antigravity',
      repoSlug: 'example-org/platform',
      projectTag: 'core-api',
      workflowType: 'interactive_ide',
      search: 'conv',
      sortBy: 'totalUsd',
      page: 1,
      pageSize: 25,
    };
    assert.equal(filter.pageSize, 25);

    const sessionRow: DeepDiveSessionRow = {
      conversationId: 'conv-1',
      userId: 'usr-1',
      userEmail: 'dev@example.com',
      displayName: 'Dev One',
      orgId: 'org-1',
      buId: 'bu-1',
      buName: 'Engineering',
      teamId: 'team-1',
      teamName: 'Platform',
      startedAt: '2026-12-24T10:00:00Z',
      lastEventAt: '2026-12-24T10:15:00Z',
      durationSec: 900,
      turnsCount: 12,
      toolCallCount: 19,
      totalUsd: 1.45,
      cacheSavingsUsd: 0.6,
      inputTokens: 150000,
      cachedInputTokens: 100000,
      outputTokens: 12000,
      thinkingTokens: 4000,
      totalTokens: 166000,
      cacheHitRatePct: 66.7,
      avgLatencyMs: 1200,
      p95LatencyMs: 2800,
      downgradedCount: 1,
      blockedCount: 0,
      errorCount: 0,
      primaryModel: 'gemini-4-neon',
      modelsUsed: ['gemini-4-neon', 'gemini-4-hydrogen'],
      clientSurface: 'antigravity',
      repoSlug: 'example-org/platform',
      projectTag: 'core-api',
      workflowType: 'interactive_ide',
    };
    const sessionsRes: DeepDiveSessionsResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: filter.sinceIso,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      summary: {
        totalSessions: 1,
        totalTurns: 12,
        totalSpendUsd: 1.45,
        totalTokens: 166000,
        avgCostPerSessionUsd: 1.45,
        avgTurnsPerSession: 12,
      },
      items: [sessionRow],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    };

    const attrRow: DeepDiveAttributionRow = {
      dimension: 'repo',
      key: 'example-org/platform',
      label: 'example-org/platform',
      isUnattributed: false,
      totalUsd: 42.5,
      sharePct: 65,
      requestCount: 400,
      sessionCount: 35,
      activeUsersCount: 12,
      inputTokens: 4_000_000,
      cachedInputTokens: 2_800_000,
      outputTokens: 320_000,
      thinkingTokens: 90_000,
      totalTokens: 4_410_000,
      cacheHitRatePct: 70,
      cacheSavingsUsd: 14.2,
      downgradedCount: 4,
      blockedCount: 0,
      avgCostPerRequestUsd: 0.10625,
      topModel: 'gemini-4-neon',
    };
    const wfTrend: DeepDiveWorkflowTrendPoint = {
      date: '2026-12-24',
      totalUsd: 42.5,
      interactiveIdeUsd: 30,
      ciAgentUsd: 10,
      backgroundSubagentUsd: 2.5,
      apiUsd: 0,
      unattributedUsd: 0,
      totalRequests: 400,
    };
    const attrRes: DeepDiveAttributionResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: filter.sinceIso,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      dimension: 'repo',
      coverage: {
        totalRequests: 400,
        totalSpendUsd: 42.5,
        repoTaggedRequests: 400,
        repoTaggedSpendUsd: 42.5,
        repoCoveragePct: 100,
        projectTaggedRequests: 350,
        projectTaggedSpendUsd: 38.0,
        projectCoveragePct: 87.5,
        workflowTaggedRequests: 400,
        workflowTaggedSpendUsd: 42.5,
        workflowCoveragePct: 100,
      },
      byRepo: [attrRow],
      byProject: [],
      byWorkflow: [],
      workflowTrend: [wfTrend],
      items: [attrRow],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    };

    const dgRow: DowngradeTransitionRow = {
      requestedModel: 'gemini-4-argon',
      servedModel: 'gemini-4-hydrogen',
      requestCount: 15,
      sharePct: 100,
      uniqueUsers: 4,
      actualUsd: 1.2,
      estimatedSavingsUsd: 4.8,
      triggeredScope: 'user_monthly',
    };
    const saRow: ScopeActionRow = {
      triggeredScope: 'user_monthly',
      budgetAction: 'DOWNGRADE',
      requestCount: 15,
      sharePct: 3.5,
      uniqueUsers: 4,
      totalUsd: 1.2,
    };
    const errRow: ErrorCodeParetoRow = {
      errorCode: 'BUDGET_EXHAUSTED',
      httpStatus: 429,
      count: 6,
      sharePct: 60,
      cumulativePct: 60,
      uniqueUsers: 2,
      topModel: 'gemini-4-argon',
    };
    const lcRow: LongContextOffenderRow = {
      userId: 'usr-1',
      userEmail: 'dev@example.com',
      displayName: 'Dev One',
      buId: 'bu-1',
      buName: 'Engineering',
      teamId: 'team-1',
      teamName: 'Platform',
      longContextRequests: 9,
      over200kRequests: 4,
      over272kRequests: 1,
      maxInputTokens: 310000,
      avgInputTokens: 185000,
      totalUsd: 11.2,
      estimatedSurchargeUsd: 3.1,
      topModel: 'gemini-4-neon',
    };
    const backtest: ThresholdBacktestResult = {
      simulatedDailyCapUsd: 20,
      simulatedMonthlyCapUsd: 100,
      simulatedMaxInputTokens: 200000,
      simulatedMaxCostPerRequestUsd: 1.5,
      totalRequestsEvaluated: 500,
      totalUsersEvaluated: 20,
      impactedRequestsCount: 12,
      impactedRequestsPct: 2.4,
      impactedUsersCount: 3,
      impactedUsersPct: 15,
      impactedSpendUsd: 18.4,
      estimatedSavingsUsd: 11.2,
    };
    const govRes: DeepDiveGovernanceResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: filter.sinceIso,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      summary: {
        totalRequests: 500,
        allowCount: 479,
        downgradeCount: 15,
        blockCount: 6,
        errorCount: 10,
        downgradeRatePct: 3,
        blockRatePct: 1.2,
        estimatedDowngradeSavingsUsd: 4.8,
        longContextRequests: 9,
        longContextSurchargeUsd: 3.1,
      },
      downgradeTransitions: [dgRow],
      scopeActions: [saRow],
      errorCodePareto: [errRow],
      longContextOffenders: [lcRow],
      thresholdBacktest: backtest,
    };

    const sloPt: SloDailyPoint = {
      date: '2026-12-24',
      totalRequests: 500,
      successCount: 495,
      clientErrorCount: 3,
      serverErrorCount: 2,
      availabilityPct: 99.6,
      errorRatePct: 0.4,
      p50LatencyMs: 850,
      p95LatencyMs: 2400,
      p99LatencyMs: 4100,
      p50TtftMs: 210,
      p95TtftMs: 560,
      avgBudgetCheckMs: 4,
      avgModelArmorMs: 28,
    };
    const modelRel: ModelReliabilityRow = {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      requestCount: 500,
      successCount: 495,
      error4xxCount: 3,
      error5xxCount: 2,
      availabilityPct: 99.6,
      errorRatePct: 0.4,
      p50LatencyMs: 850,
      p95LatencyMs: 2400,
      p99LatencyMs: 4100,
      p50TtftMs: 210,
      p95TtftMs: 560,
      totalUsd: 42.5,
    };
    const surfaceRel: SurfaceReliabilityRow = {
      clientSurface: 'antigravity',
      requestCount: 500,
      uniqueUsers: 20,
      availabilityPct: 99.6,
      errorRatePct: 0.4,
      p50LatencyMs: 850,
      p95LatencyMs: 2400,
      p99LatencyMs: 4100,
      p50TtftMs: 210,
      p95TtftMs: 560,
      totalUsd: 42.5,
    };
    const relRes: DeepDiveReliabilityResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: filter.sinceIso,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      sloTargetPct: 99.5,
      summary: {
        totalRequests: 500,
        successCount: 495,
        error4xxCount: 3,
        error5xxCount: 2,
        availabilityPct: 99.6,
        errorRatePct: 0.4,
        errorBudgetRemainingPct: 20,
        p50LatencyMs: 850,
        p95LatencyMs: 2400,
        p99LatencyMs: 4100,
        p50TtftMs: 210,
        p95TtftMs: 560,
        avgBudgetCheckMs: 4,
        p95BudgetCheckMs: 11,
        avgModelArmorMs: 28,
        p95ModelArmorMs: 65,
      },
      sloDaily: [sloPt],
      byModel: [modelRel],
      bySurface: [surfaceRel],
    };

    const cohortRow: CohortRow = {
      cohortKey: '2026-W50',
      cohortLabel: 'Week of Dec 14',
      cohortSize: 25,
      activeCounts: [25, 20],
      retentionPct: [100, 80],
      avgSpendUsd: 18.4,
      totalSpendUsd: 460,
    };
    const stickinessPt: StickinessPoint = {
      date: '2026-12-24',
      dau: 18,
      wau: 22,
      mau: 25,
      dauMauRatioPct: 72,
      dauWauRatioPct: 81.8,
    };
    const seatBin: SeatBreakevenBin = {
      id: '0_30',
      label: '$0 - $30',
      minUsd: 0,
      maxUsd: 30,
      userCount: 19,
      userSharePct: 76,
      totalSpendUsd: 240,
      isBelowSeatPrice: true,
    };
    const cohortRes: CohortRetentionResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '90d',
      month: null,
      sinceIso: filter.sinceIso,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      granularity: 'week',
      seatBenchmarkUsd: 30,
      summary: {
        provisionedUsers: 30,
        activeUsers: 25,
        avgDau: 18,
        avgWau: 22,
        mau: 25,
        stickinessPct: 72,
        usersBelowSeatBreakeven: 19,
        usersAboveSeatBreakeven: 6,
        paygVsSeatSavingsUsd: 290,
        medianRetentionPeriod1Pct: 80,
      },
      cohorts: [cohortRow],
      stickiness: [stickinessPt],
      seatBreakevenBins: [seatBin],
    };

    const runwayRow: BudgetRunwayRow = {
      scopeType: 'team',
      scopeId: 'team-1',
      scopeName: 'Platform',
      parentId: 'bu-1',
      mtdSpendUsd: 820,
      baseLimitUsd: 1000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 1000,
      monthlyUncapped: false,
      utilizationPct: 82,
      downgradePct: 90,
      hardStopPct: 100,
      enforcementMode: 'enforce',
      status: 'alert',
      risk: 'warning',
      dailyBurnRateUsd: 34.17,
      trailing7dBurnRateUsd: 40,
      remainingUsd: 180,
      projectedEomUsd: 1060,
      projectedOverrunUsd: 60,
      daysToDowngrade: 2,
      daysToHardStop: 4.5,
      projectedDowngradeDate: '2026-12-27',
      projectedHardStopDate: '2026-12-29',
      activeUsersCount: 15,
      requestCount: 1200,
    };
    const runwayRes: BudgetRunwayResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      billingMonth: '2026-12',
      daysElapsed: 25,
      daysRemaining: 6,
      daysInMonth: 31,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      targetScopeType: 'team',
      summary: {
        totalScopes: 1,
        exhaustedCount: 0,
        criticalCount: 0,
        warningCount: 1,
        healthyCount: 0,
        uncappedCount: 0,
        totalMtdSpendUsd: 820,
        totalEffectiveLimitUsd: 1000,
        totalProjectedEomUsd: 1060,
        totalProjectedOverrunUsd: 60,
      },
      items: [runwayRow],
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
    };

    const cmpCard: CompareScopeScorecard = {
      scopeType: 'team',
      scopeId: 'team-1',
      scopeName: 'Platform',
      costCenter: 'CC-100',
      totalUsd: 820,
      effectiveLimitUsd: 1000,
      utilizationPct: 82,
      requestCount: 1200,
      activeUsersCount: 15,
      provisionedUsersCount: 20,
      adoptionRatePct: 75,
      avgCostPerActiveUserUsd: 54.67,
      avgCostPerRequestUsd: 0.683,
      totalTokens: 12_000_000,
      blendedUsdPer1mTokens: 68.33,
      cacheHitRatePct: 68,
      cacheSavingsUsd: 210,
      thinkingCostSharePct: 12,
      frontierSharePct: 24,
      downgradedCount: 10,
      blockedCount: 2,
      errorRatePct: 0.5,
      p95LatencyMs: 2100,
      topModel: 'gemini-4-neon',
    };
    const cmpSeries: CompareScopeSeries = {
      scopeType: 'team',
      scopeId: 'team-1',
      scopeName: 'Platform',
      dailyUsd: [35, 42],
      dailyRequests: [50, 60],
      dailyActiveUsers: [12, 14],
      dailyCacheHitPct: [66, 70],
    };
    const cmpRes: CompareScopesResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: filter.sinceIso,
      days: ['2026-12-24', '2026-12-25'],
      scorecards: [cmpCard],
      series: [cmpSeries],
    };

    const mcpPt: McpQuadrantPoint = {
      mcpServer: 'github',
      invocations: 220,
      uniqueUsers: 14,
      distinctTools: 8,
      errorCount: 6,
      errorRatePct: 2.7,
      p50DurationMs: 320,
      p95DurationMs: 1100,
      avgResultEstTokens: 480,
      totalResultEstTokens: 105600,
      attributedUsd: 4.5,
      quadrant: 'high_value',
    };
    const toolErr: ToolErrorCodeRow = {
      errorCode: 'RATE_LIMITED',
      toolName: 'search_issues',
      toolCategory: 'mcp',
      mcpServer: 'github',
      status: 'ERROR',
      count: 6,
      sharePct: 100,
      uniqueUsers: 3,
      lastSeenAt: '2026-12-24T19:00:00Z',
    };
    const retryLoop: ToolRetryLoopRow = {
      conversationId: 'conv-1',
      userId: 'usr-1',
      userEmail: 'dev@example.com',
      displayName: 'Dev One',
      teamId: 'team-1',
      teamName: 'Platform',
      toolName: 'run_command',
      mcpServer: null,
      attempts: 9,
      errorCount: 7,
      errorRatePct: 77.8,
      firstTs: '2026-12-24T10:00:00Z',
      lastTs: '2026-12-24T10:04:00Z',
      attributedUsd: 0.45,
      resultEstTokens: 9200,
    };
    const bloatRow: ToolSchemaBloatRow = {
      groupKey: 'antigravity',
      label: 'Antigravity IDE',
      groupType: 'surface',
      requestCount: 300,
      avgDeclaredTools: 42,
      maxDeclaredTools: 85,
      avgSchemaEstTokens: 9600,
      p95SchemaEstTokens: 18400,
      totalSchemaEstTokens: 2_880_000,
      estimatedSchemaTaxUsd: 8.64,
    };
    const langRow: LanguageUsageRow = {
      language: 'typescript',
      invocations: 410,
      sharePct: 58.6,
      uniqueUsers: 16,
      errorCount: 12,
      errorRatePct: 2.9,
      attributedUsd: 6.2,
      avgDurationMs: 280,
    };
    const termRow: TerminationReasonRow = {
      terminationReason: 'stop',
      turnCount: 180,
      sharePct: 90,
      uniqueUsers: 16,
      avgGeneratorInvocations: 3.4,
      avgDurationMs: 4200,
      attributedUsd: 12.1,
    };
    const matrixCell: ModelToolMatrixCell = {
      modelId: 'gemini-4-neon',
      toolCategory: 'terminal',
      invocations: 140,
      errorCount: 8,
      errorRatePct: 5.7,
      avgDurationMs: 510,
      attributedUsd: 3.1,
    };
    const coverage: ClientTelemetryCoverage = {
      totalActiveToolUsers: 20,
      gatewayWireUsers: 20,
      clientOtlpUsers: 16,
      otlpUserCoveragePct: 80,
      gatewayWireEvents: 600,
      clientOtlpEvents: 520,
      deduplicatedEvents: 480,
      coalesceOverlapPct: 75,
      bySurface: [
        {
          clientSurface: 'antigravity',
          clientVersion: '1.2.0',
          gatewayWireEvents: 600,
          clientOtlpEvents: 520,
          uniqueUsers: 16,
          otlpCoveragePct: 80,
        },
      ],
    };
    const toolDeepRes: ToolDeepDiveDiagnosticsResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: filter.sinceIso,
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Example Org' },
      coverage,
      mcpQuadrant: [mcpPt],
      toolErrorCodes: [toolErr],
      retryLoops: [retryLoop],
      schemaBloat: [bloatRow],
      languageUsage: [langRow],
      terminationReasons: [termRow],
      modelToolMatrix: [matrixCell],
    };

    assert.equal(sessionsRes.items[0]?.conversationId, 'conv-1');
    assert.equal(attrRes.byRepo[0]?.key, 'example-org/platform');
    assert.equal(govRes.downgradeTransitions[0]?.servedModel, 'gemini-4-hydrogen');
    assert.equal(relRes.sloDaily[0]?.availabilityPct, 99.6);
    assert.equal(cohortRes.cohorts[0]?.cohortSize, 25);
    assert.equal(runwayRes.items[0]?.risk, 'warning');
    assert.equal(cmpRes.scorecards[0]?.scopeId, 'team-1');
    assert.equal(toolDeepRes.mcpQuadrant[0]?.mcpServer, 'github');
  });
});
