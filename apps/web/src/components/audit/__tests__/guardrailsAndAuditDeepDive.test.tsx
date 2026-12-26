import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  AdminAuditEvent,
  AlertsByDaySeries,
  DeepDiveGovernanceResponse,
  FindingSeries,
  HierarchyTreeResponse,
  SocAuditEvent,
  ToolDeepDiveDiagnosticsResponse,
  TopupsByDaySeries,
} from '@agy/shared';
import {
  HistoricalBacktestStrip,
  computeBacktestSummary,
} from '../../guardrails/BudgetLimitsCard';
import {
  buildScopeActionMatrix,
  describeGuardrailEfficacy,
  summarizeDeniedTools,
  summarizeModelArmorEfficacy,
} from '../../guardrails/GuardrailEfficacyCard';
import { buildAlertsSummaryFromSeries } from '../AuditAlertsView';
import {
  ChangeDetails,
  buildStructuredJsonDiff,
  classifyAuditChangeRisk,
} from '../AuditChangesView';
import {
  describeServerLatencyFinding,
  describeServerRequestResults,
  describeServerVolumeFinding,
  normalizeDecisionLatencyBuckets,
} from '../AuditRequestsView';
import {
  buildBuFindingMatrix,
  computeSocTriageMetrics,
  formatReviewDuration,
} from '../AuditSecurityView';
import {
  belongsToSelectedUnit,
  customAuditWindow,
  seriesWindowParams,
} from '../auditUtils';

function makeGovernanceResponse(
  overrides: Partial<DeepDiveGovernanceResponse> = {},
): DeepDiveGovernanceResponse {
  return {
    generatedAt: '2026-12-25T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    range: '30d',
    month: null,
    sinceIso: '2026-11-25T00:00:00Z',
    untilIso: '2026-12-25T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    summary: {
      totalRequests: 4000,
      allowCount: 3650,
      downgradeCount: 280,
      blockCount: 70,
      errorCount: 18,
      downgradeRatePct: 7.0,
      blockRatePct: 1.75,
      estimatedDowngradeSavingsUsd: 412.5,
      longContextRequests: 95,
      longContextSurchargeUsd: 88.25,
    },
    downgradeTransitions: [],
    scopeActions: [
      { triggeredScope: 'none', budgetAction: 'ALLOW', requestCount: 3650, sharePct: 91.25, uniqueUsers: 80, totalUsd: 1500 },
      { triggeredScope: 'user_monthly', budgetAction: 'DOWNGRADE', requestCount: 180, sharePct: 4.5, uniqueUsers: 14, totalUsd: 120 },
      { triggeredScope: 'user_monthly', budgetAction: 'BLOCK', requestCount: 40, sharePct: 1.0, uniqueUsers: 6, totalUsd: 0 },
      { triggeredScope: 'team_monthly', budgetAction: 'DOWNGRADE', requestCount: 100, sharePct: 2.5, uniqueUsers: 9, totalUsd: 75 },
      { triggeredScope: 'bu_monthly', budgetAction: 'BLOCK', requestCount: 30, sharePct: 0.75, uniqueUsers: 5, totalUsd: 0 },
    ],
    errorCodePareto: [],
    longContextOffenders: [],
    thresholdBacktest: {
      simulatedDailyCapUsd: null,
      simulatedMonthlyCapUsd: null,
      simulatedMaxInputTokens: null,
      simulatedMaxCostPerRequestUsd: null,
      totalRequestsEvaluated: 4000,
      totalUsersEvaluated: 80,
      impactedRequestsCount: 70,
      impactedRequestsPct: 1.8,
      impactedUsersCount: 22,
      impactedUsersPct: 27.5,
      impactedSpendUsd: 920,
      estimatedSavingsUsd: 150,
      wouldDowngradeUsersCount: 12,
      wouldBlockUsersCount: 4,
    },
    ...overrides,
  };
}

describe('GuardrailsPage: BudgetLimitsCard 30-day Historical Backtest Strip', () => {
  it('computes user counts, request counts, and signed savings delta vs current live policy', () => {
    const baseline = makeGovernanceResponse();
    const tighterDraft = makeGovernanceResponse({
      thresholdBacktest: {
        ...baseline.thresholdBacktest!,
        impactedUsersCount: 34,
        wouldDowngradeUsersCount: 20,
        wouldBlockUsersCount: 9,
        impactedRequestsCount: 165,
        impactedRequestsPct: 4.1,
        estimatedSavingsUsd: 295.75,
      },
    });

    const liveSummary = computeBacktestSummary(baseline, baseline, false)!;
    expect(liveSummary.alertUsers).toBe(22);
    expect(liveSummary.downgradeUsers).toBe(12);
    expect(liveSummary.hardStopUsers).toBe(4);
    expect(liveSummary.downgradedRequests).toBe(280);
    expect(liveSummary.wouldBlockRequests).toBe(70);
    expect(liveSummary.savingsDeltaUsd).toBe(0);

    const draftSummary = computeBacktestSummary(tighterDraft, baseline, true)!;
    expect(draftSummary.alertUsers).toBe(34);
    expect(draftSummary.downgradeUsers).toBe(20);
    expect(draftSummary.hardStopUsers).toBe(9);
    expect(draftSummary.wouldBlockRequests).toBe(165);
    expect(draftSummary.savingsDeltaUsd).toBeCloseTo(145.75, 2);

    const html = renderToStaticMarkup(
      createElement(HistoricalBacktestStrip, {
        rule: { alertPct1: 60, downgradePct: 80, hardStopPct: 95 },
        summary: draftSummary,
        isDirty: true,
        loading: false,
        error: null,
        onRetry: () => {},
      }),
    );
    expect(html).toContain('30-day historical backtest (60% / 80% / 95%)');
    expect(html).toContain('Previewing draft');
    expect(html).toContain('34 alert');
    expect(html).toContain('20 downgraded');
    expect(html).toContain('9 hard-stopped');
    expect(html).toContain('280');
    expect(html).toContain('165');
    expect(html).toContain('+$145.75');
  });
});

describe('GuardrailsPage: GuardrailEfficacyCard helpers', () => {
  it('builds triggered_scope × budget_action matrix in canonical order and excludes plain none+ALLOW rows', () => {
    const gov = makeGovernanceResponse();
    const matrix = buildScopeActionMatrix(gov.scopeActions);
    expect(matrix.scopes).toEqual(['user_monthly', 'team_monthly', 'bu_monthly']);
    expect(matrix.labels).toEqual(['Monthly personal', 'Team monthly', 'Unit monthly']);
    expect(matrix.downgraded).toEqual([180, 100, 0]);
    expect(matrix.blocked).toEqual([40, 0, 30]);
    expect(matrix.totalEnforced).toBe(350);
  });

  it('summarizes denied tool & MCP server counts separately from regular tool errors', () => {
    const tools: ToolDeepDiveDiagnosticsResponse = {
      generatedAt: '2026-12-25T00:00:00Z',
      timezone: 'UTC',
      source: 'sql',
      range: '30d',
      month: null,
      sinceIso: '2026-11-25T00:00:00Z',
      scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
      coverage: {
        totalActiveToolUsers: 30,
        gatewayWireUsers: 30,
        clientOtlpUsers: 25,
        otlpUserCoveragePct: 83.3,
        gatewayWireEvents: 2000,
        clientOtlpEvents: 1800,
        deduplicatedEvents: 1500,
        coalesceOverlapPct: 60,
        bySurface: [],
      },
      mcpQuadrant: [],
      toolErrorCodes: [
        {
          errorCode: 'POLICY_DENIED',
          toolName: 'exec_shell',
          toolCategory: 'terminal',
          mcpServer: null,
          status: 'DENIED',
          count: 19,
          sharePct: 38,
          uniqueUsers: 4,
          lastSeenAt: '2026-12-24T12:00:00Z',
        },
        {
          errorCode: 'MCP_SERVER_BLOCKED',
          toolName: 'query_prod_db',
          toolCategory: 'mcp',
          mcpServer: 'prod-sql-mcp',
          status: 'DENIED',
          count: 11,
          sharePct: 22,
          uniqueUsers: 3,
          lastSeenAt: '2026-12-24T10:00:00Z',
        },
        {
          errorCode: 'TIMEOUT',
          toolName: 'web_fetch',
          toolCategory: 'web_browser',
          mcpServer: 'browser-mcp',
          status: 'ERROR',
          count: 20,
          sharePct: 40,
          uniqueUsers: 7,
          lastSeenAt: '2026-12-24T11:00:00Z',
        },
      ],
      retryLoops: [],
      schemaBloat: [],
      languageUsage: [],
      terminationReasons: [],
      modelToolMatrix: [],
    };

    const denied = summarizeDeniedTools(tools);
    expect(denied.deniedToolCalls).toBe(30);
    expect(denied.deniedMcpCalls).toBe(11);
    expect(denied.deniedMcpServers).toBe(1);
    expect(denied.errorToolCalls).toBe(20);
    expect(denied.topDeniedItems.map((i) => i.label)).toEqual([
      'exec_shell',
      'prod-sql-mcp · query_prod_db',
    ]);

    const finding = describeGuardrailEfficacy(makeGovernanceResponse(), denied);
    expect(finding).toContain('280');
    expect(finding).toContain('80% of cap interventions');
    expect(finding).toContain('$412.50');
    expect(finding).toContain('30');
  });

  it('summarizes Model Armor Mask vs Block vs Pass efficacy', () => {
    const findings: FindingSeries = {
      days: ['2026-12-23', '2026-12-24'],
      types: [],
      hiddenCount: 45,
      blockedCount: 15,
    };
    const armor = summarizeModelArmorEfficacy(findings, 3000);
    expect(armor.maskedCount).toBe(45);
    expect(armor.blockedCount).toBe(15);
    expect(armor.passedCount).toBe(2940);
    expect(armor.caughtPct).toBe(2);
  });
});

describe('AuditAlertsView: zero 200-row truncation via server alerts_by_day', () => {
  it('preserves full server counts across >200 alerts and handles optimistic acknowledgements', () => {
    const series: AlertsByDaySeries = {
      days: ['2026-12-22', '2026-12-23', '2026-12-24'],
      budgetAlerts: [410, 520, 320],
      anomalies: [12, 18, 15],
      totalAlerts: 1250,
      totalAnomalies: 45,
      unacknowledgedAlerts: 340,
      openAnomalies: 19,
      byThreshold: [
        { pct: 70, count: 220 },
        { pct: 90, count: 420 },
        { pct: 100, count: 610 },
      ],
    };

    const model = buildAlertsSummaryFromSeries(series, 2, false);
    expect(model.totalAlerts).toBe(1250);
    expect(model.totalAnomalies).toBe(45);
    expect(model.waitingAlerts).toBe(338);
    expect(model.handledAlerts).toBe(912);
    expect(model.thresholds).toEqual([
      { pct: 70, count: 220 },
      { pct: 85, count: 0 },
      { pct: 90, count: 420 },
      { pct: 100, count: 610 },
    ]);
    expect(model.limitsFinding).toBe('**610 of 1,250** reached the 100% hard stop.');

    const allAcked = buildAlertsSummaryFromSeries(series, 0, true);
    expect(allAcked.waitingAlerts).toBe(0);
    expect(allAcked.handledAlerts).toBe(1250);
  });
});

describe('AuditRequestsView: zero 200-row truncation & Requested vs Approved ($) helpers', () => {
  it('normalizes server decision latency buckets and summarizes server totals & dollar volume', () => {
    const serverSeries: TopupsByDaySeries = {
      days: ['2026-12-23', '2026-12-24'],
      approvedCount: [240, 310],
      deniedCount: [45, 55],
      pendingCount: [80, 120],
      requestedUsd: [18500, 21500],
      approvedUsd: [14000, 18000],
      totalCount: 850,
      statusCounts: { approved: 500, expired: 50, rejected: 100, pending: 200 },
      decisionLatencyBuckets: [
        { label: '< 1h', count: 280 },
        { label: '1h - 4h', count: 190 },
        { label: '1d - 3d', count: 130 },
      ],
    };

    const latency = normalizeDecisionLatencyBuckets(serverSeries.decisionLatencyBuckets);
    expect(latency).toEqual([
      { id: '< 1h', label: 'Under 1 hour', value: 280, display: '280' },
      { id: '1h - 4h', label: '1 to 4 hours', value: 190, display: '190' },
      { id: '4h - 24h', label: '4 to 24 hours', value: 0, display: '0' },
      { id: '1d - 3d', label: '1 to 3 days', value: 130, display: '130' },
      { id: '> 3d', label: 'Over 3 days', value: 0, display: '0' },
    ]);

    expect(describeServerRequestResults(serverSeries.statusCounts)).toBe(
      '**550 of 650** requests approved.',
    );
    expect(describeServerLatencyFinding(latency)).toBe(
      'Half of **600** decisions finish in **1 to 4 hours**.',
    );
    expect(
      describeServerVolumeFinding(serverSeries.requestedUsd, serverSeries.approvedUsd),
    ).toBe('**$32,000.00** approved of **$40,000.00** requested (80%).');
  });
});

describe('AuditSecurityView: BU × Category Heatmap & Review Pace / Case Aging', () => {
  const nowMs = Date.parse('2026-12-25T12:00:00Z');
  const events: SocAuditEvent[] = [
    {
      auditId: 'soc-1',
      requestId: 'r1',
      traceId: 't1',
      eventTs: '2026-12-25T06:00:00Z', // 6h old, open (<24h)
      userEmail: 'alice@acme.io',
      buId: 'bu-plat',
      teamId: 'tm-1',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'BLOCKED',
      detectedFindings: ['PROMPT_INJECTION'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      triage: null,
    },
    {
      auditId: 'soc-2',
      requestId: 'r2',
      traceId: 't2',
      eventTs: '2026-12-23T12:00:00Z', // 48h old, open (1-3d)
      userEmail: 'bob@acme.io',
      buId: 'bu-plat',
      teamId: 'tm-1',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['API_KEY_SECRET'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      triage: {
        auditId: 'soc-2',
        triageStatus: 'open',
        assigneeEmail: null,
        resolutionNote: null,
        ticketUrl: null,
        updatedBy: 'sec@acme.io',
        updatedAt: '2026-12-23T12:30:00Z',
      },
    },
    {
      auditId: 'soc-3',
      requestId: 'r3',
      traceId: 't3',
      eventTs: '2026-12-20T12:00:00Z', // 5d old, open (3-7d)
      userEmail: 'carol@acme.io',
      buId: 'bu-data',
      teamId: 'tm-2',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['CREDIT_CARD'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      triage: null,
    },
    {
      auditId: 'soc-4',
      requestId: 'r4',
      traceId: 't4',
      eventTs: '2026-12-15T12:00:00Z', // 10d old, open (>7d)
      userEmail: 'dave@acme.io',
      buId: 'bu-data',
      teamId: 'tm-2',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'BLOCKED',
      detectedFindings: ['PROMPT_INJECTION'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      triage: null,
    },
    {
      auditId: 'soc-5',
      requestId: 'r5',
      traceId: 't5',
      eventTs: '2026-12-24T08:00:00Z', // triaged in 2h
      userEmail: 'eve@acme.io',
      buId: 'bu-plat',
      teamId: 'tm-1',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['API_KEY_SECRET'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      triage: {
        auditId: 'soc-5',
        triageStatus: 'resolved',
        assigneeEmail: 'sec@acme.io',
        resolutionNote: 'Key rotated',
        ticketUrl: null,
        updatedBy: 'sec@acme.io',
        updatedAt: '2026-12-24T10:00:00Z',
      },
    },
    {
      auditId: 'soc-6',
      requestId: 'r6',
      traceId: 't6',
      eventTs: '2026-12-24T00:00:00Z', // dismissed in 6h
      userEmail: 'frank@acme.io',
      buId: 'bu-data',
      teamId: 'tm-2',
      servedModel: 'gemini-2.5-pro',
      modelArmorVerdict: 'MASKED',
      detectedFindings: ['EMAIL_ADDRESS'],
      redactedPromptJson: '{}',
      redactedResponseText: '',
      clientIpHash: null,
      triage: {
        auditId: 'soc-6',
        triageStatus: 'false_positive',
        assigneeEmail: 'sec@acme.io',
        resolutionNote: 'Test sample',
        ticketUrl: null,
        updatedBy: 'sec@acme.io',
        updatedAt: '2026-12-24T06:00:00Z',
      },
    },
  ];

  it('builds BU × Finding Category risk matrix with blocked/hidden cell metadata', () => {
    const buNames = new Map([
      ['bu-plat', 'Platform'],
      ['bu-data', 'Data Science'],
    ]);
    const matrix = buildBuFindingMatrix(events, buNames);
    expect(matrix.totalFindings).toBe(6);
    expect(matrix.rows.map((r) => r.label)).toEqual(['Data Science', 'Platform']);
    const platApiKey = matrix.cells.find((c) => c.rowKey === 'bu-plat' && c.colKey === 'API_KEY_SECRET');
    expect(platApiKey?.value).toBe(2);
    expect(platApiKey?.meta).toEqual([
      { label: 'Blocked', value: '0' },
      { label: 'Masked', value: '2' },
    ]);
  });

  it('computes Open/Triaged/Dismissed split, median time to review, and 4 open aging buckets', () => {
    const metrics = computeSocTriageMetrics(events, nowMs);
    expect(metrics.totalCases).toBe(6);
    expect(metrics.openCount).toBe(4);
    expect(metrics.triagedCount).toBe(1);
    expect(metrics.dismissedCount).toBe(1);
    // Median of [2h, 6h] = 4h
    expect(metrics.medianReviewHours).toBeCloseTo(4, 2);
    expect(metrics.within24hPct).toBe(100);
    expect(formatReviewDuration(metrics.medianReviewHours)).toBe('4h');
    expect(formatReviewDuration(0.5)).toBe('30m');
    expect(formatReviewDuration(72)).toBe('3d');
    expect(metrics.agingBuckets.map((b) => [b.id, b.count])).toEqual([
      ['<24h', 1],
      ['1-3d', 1],
      ['3-7d', 1],
      ['>7d', 1],
    ]);
  });
});

describe('AuditChangesView: Structured Field-Level Diff & Risk Flags', () => {
  it('computes field-level added, changed, removed, and unchanged diffs cleanly', () => {
    const before = JSON.stringify({
      monthlyUsdLimit: 1000,
      policy: { hardStopPct: 100, alertPct1: 70 },
      deprecatedFlag: true,
    });
    const after = JSON.stringify({
      monthlyUsdLimit: 2500,
      policy: { hardStopPct: 95, alertPct1: 70 },
      dailyUsdLimit: 120,
    });

    const diff = buildStructuredJsonDiff(before, after);
    expect(diff.parseFailed).toBe(false);
    expect(diff.changedCount).toBe(2);
    expect(diff.addedCount).toBe(1);
    expect(diff.removedCount).toBe(1);
    expect(diff.unchangedCount).toBe(1);

    const byField = new Map(diff.rows.map((r) => [r.field, r]));
    expect(byField.get('monthlyUsdLimit')).toEqual({
      field: 'monthlyUsdLimit',
      before: '1,000',
      after: '2,500',
      changeType: 'changed',
    });
    expect(byField.get('dailyUsdLimit')).toEqual({
      field: 'dailyUsdLimit',
      before: '—',
      after: '120',
      changeType: 'added',
    });
    expect(byField.get('deprecatedFlag')).toEqual({
      field: 'deprecatedFlag',
      before: 'true',
      after: '—',
      changeType: 'removed',
    });

    const event: AdminAuditEvent = {
      auditId: 'adm-1',
      eventTs: '2026-12-23T14:30:00Z',
      actorEmail: 'admin@acme.io',
      actorRole: 'org_admin',
      action: 'budget.policy_update',
      targetType: 'budget_policy',
      targetId: 'pol-1',
      summary: 'Updated budget policy',
      beforeJson: before,
      afterJson: after,
    };
    const html = renderToStaticMarkup(createElement(ChangeDetails, { event, timeZone: 'UTC' }));
    expect(html).toContain('admin-audit-diff-table-adm-1');
    expect(html).toContain('toggle-raw-json-adm-1');
    expect(html).toContain('View raw JSON');
    expect(html).toContain('monthlyUsdLimit');
    expect(html).toContain('dailyUsdLimit');
    expect(html).toContain('deprecatedFlag');
  });

  it('flags privilege-escalation actions and off-hours events cleanly', () => {
    const roleEscalation = classifyAuditChangeRisk(
      {
        action: 'user.role_changed',
        eventTs: '2026-12-23T14:00:00Z', // Wednesday 14:00 UTC (business hours)
        beforeJson: JSON.stringify({ role: 'developer' }),
        afterJson: JSON.stringify({ role: 'org_admin' }),
      },
      'UTC',
    );
    expect(roleEscalation.isPrivilegeEscalation).toBe(true);
    expect(roleEscalation.privilegeLabel).toBe('Role changed');
    expect(roleEscalation.isOffHours).toBe(false);

    const cutoverOffHours = classifyAuditChangeRisk(
      {
        action: 'idp.cutover',
        eventTs: '2026-12-23T23:15:00Z', // Wednesday 23:15 UTC (off-hours)
      },
      'UTC',
    );
    expect(cutoverOffHours.isPrivilegeEscalation).toBe(true);
    expect(cutoverOffHours.privilegeLabel).toBe('Sign-in cutover');
    expect(cutoverOffHours.isOffHours).toBe(true);

    const breakGlassWeekend = classifyAuditChangeRisk(
      {
        action: 'auth.break_glass',
        eventTs: '2026-12-26T11:00:00Z', // Saturday 11:00 UTC (weekend = off-hours)
      },
      'UTC',
    );
    expect(breakGlassWeekend.isPrivilegeEscalation).toBe(true);
    expect(breakGlassWeekend.privilegeLabel).toBe('Break-glass');
    expect(breakGlassWeekend.isOffHours).toBe(true);

    const normalEdit = classifyAuditChangeRisk(
      {
        action: 'budget.policy_update',
        eventTs: '2026-12-23T10:30:00Z', // Wednesday 10:30 UTC
        beforeJson: JSON.stringify({ monthlyUsdLimit: 500 }),
        afterJson: JSON.stringify({ monthlyUsdLimit: 750 }),
      },
      'UTC',
    );
    expect(normalEdit.isPrivilegeEscalation).toBe(false);
    expect(normalEdit.isOffHours).toBe(false);
  });

  it('falls back safely to raw JSON when beforeJson or afterJson is malformed', () => {
    const broken = buildStructuredJsonDiff('{bad json', '{"ok":true}');
    expect(broken.parseFailed).toBe(true);
    expect(broken.rows).toEqual([]);
  });
});

describe('Audit date range and unit scoping utilities', () => {
  it('maps custom From/To dates into custom series params and timezone ISO bounds', () => {
    expect(seriesWindowParams('30d', '', '')).toEqual({ range: '30d' });
    expect(seriesWindowParams('30d', '2026-12-01', '2026-12-15')).toEqual({
      range: 'custom',
      from: '2026-12-01',
      to: '2026-12-15',
    });

    const bounds = customAuditWindow('30d', null, 'UTC', '2026-12-01', '2026-12-15');
    expect(bounds.from).toBe('2026-12-01T00:00:00.000Z');
    expect(bounds.to).toBe('2026-12-15T23:59:59.999Z');

    // Clicked day takes precedence over custom dates
    const dayBounds = customAuditWindow('30d', '2026-12-10', 'UTC', '2026-12-01', '2026-12-15');
    expect(dayBounds.from).toBe('2026-12-10T00:00:00.000Z');
    expect(dayBounds.to).toBe('2026-12-10T23:59:59.999Z');

    // Inverted From > To dates normalize symmetrically for both table bounds and series params
    expect(seriesWindowParams('30d', '2026-12-20', '2026-12-10')).toEqual({
      range: 'custom',
      from: '2026-12-10',
      to: '2026-12-20',
    });
    const invertedBounds = customAuditWindow('30d', null, 'UTC', '2026-12-20', '2026-12-10');
    expect(invertedBounds.from).toBe('2026-12-10T00:00:00.000Z');
    expect(invertedBounds.to).toBe('2026-12-20T23:59:59.999Z');
  });

  it('filters BU and team records consistently when a BU is selected', () => {
    const tree = {
      organizations: [
        {
          orgId: 'org-1',
          businessUnits: [
            { buId: 'bu-a', name: 'Alpha', teams: [{ teamId: 'tm-a1' }] },
            { buId: 'bu-b', name: 'Beta', teams: [{ teamId: 'tm-b1' }] },
          ],
        },
      ],
    } as unknown as HierarchyTreeResponse;

    expect(belongsToSelectedUnit('bu', 'bu-a', 'bu-a', tree)).toBe(true);
    expect(belongsToSelectedUnit('bu_monthly', 'bu-b', 'bu-a', tree)).toBe(false);
    expect(belongsToSelectedUnit('team', 'tm-a1', 'bu-a', tree)).toBe(true);
    expect(belongsToSelectedUnit('team_monthly', 'tm-b1', 'bu-a', tree)).toBe(false);
    expect(belongsToSelectedUnit('user_monthly', 'usr-1', 'bu-a', tree)).toBe(true);
  });
});
