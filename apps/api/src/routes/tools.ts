import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TOOL_CATEGORY_LABELS,
  ToolAnalyticsQuerySchema,
  ToolLogsQuerySchema,
  UsageAnalyticsQuerySchema,
  buildToolsExportCsv,
  coalesceToolUsageEvents,
  computeCostBreakdown,
  computeToolAnalytics,
  getDefaultModelPricing,
  pickCheapestEconomyModel,
  resolveModelAlias,
  type McpServerUsageRow,
  type ModelCatalogEntry,
  type PaginatedToolLogsResponse,
  type ScopeType,
  type ToolCategoryMixRow,
  type ToolDailyPoint,
  type ToolLeaderboardRow,
  type ToolScopeBreakdownRow,
  type ToolUsageAnalyticsResponse,
} from '@agy/shared';
import type { BigQueryToolAnalyticsRollup } from '../services/bigqueryTelemetry.js';
import { normalizeBillingCycleStartDay, normalizeTimeZone } from '../services/budgetEngine.js';
import { resolveUsageWindow } from '../services/telemetryAggregator.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';

/** The tools report covers the same periods as the usage report, also a custom one. */
const ToolAnalyticsRouteQuerySchema = ToolAnalyticsQuerySchema.extend({
  from: UsageAnalyticsQuerySchema.shape.from,
  to: UsageAnalyticsQuerySchema.shape.to,
});

function roundToolMetric(val: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

function computeCatalogBlendedInputUsdPer1m(
  observedModels: ReadonlyArray<{ modelId: string; inputTokens: number }>,
  catalog: readonly ModelCatalogEntry[],
): { blendedInputUsdPer1m: number; hasFallbackPricing: boolean } {
  const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
  let weightedRateSum = 0;
  let totalObservedInputTokens = 0;
  let hasFallbackPricing = false;

  for (const row of observedModels) {
    const tokens = Number.isFinite(row.inputTokens) ? Math.max(0, row.inputTokens) : 0;
    if (tokens <= 0) continue;
    const resolved = resolveModelAlias(row.modelId);
    const known = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
    let rateUsdPer1m: number;
    if (known) {
      rateUsdPer1m = known.inputUsdPer1m;
    } else {
      hasFallbackPricing = true;
      rateUsdPer1m = computeCostBreakdown({
        modelId: resolved,
        inputTokens: 1_000_000,
        outputTokens: 0,
      }).inputCostUsd;
    }
    weightedRateSum += tokens * rateUsdPer1m;
    totalObservedInputTokens += tokens;
  }

  if (totalObservedInputTokens > 0) {
    return {
      blendedInputUsdPer1m: Number((weightedRateSum / totalObservedInputTokens).toFixed(6)),
      hasFallbackPricing,
    };
  }

  const enabledCatalog = catalog.filter(
    (m) => m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft',
  );
  if (enabledCatalog.length > 0) {
    const avgInput =
      enabledCatalog.reduce((sum, m) => sum + Math.max(0, m.inputUsdPer1m), 0) /
      enabledCatalog.length;
    return {
      blendedInputUsdPer1m: Number(avgInput.toFixed(6)),
      hasFallbackPricing: false,
    };
  }

  const economy = pickCheapestEconomyModel(catalog);
  if (economy) {
    return { blendedInputUsdPer1m: economy.inputUsdPer1m, hasFallbackPricing: false };
  }

  return {
    blendedInputUsdPer1m: computeCostBreakdown({
      modelId: 'unknown',
      inputTokens: 1_000_000,
      outputTokens: 0,
    }).inputCostUsd,
    hasFallbackPricing: true,
  };
}

function buildToolAnalyticsFromPushDown(params: {
  rollup: BigQueryToolAnalyticsRollup;
  dayKeys: string[];
  childScopeType: ScopeType;
  scopeLabels: Map<string, { name: string; subtitle?: string | null }>;
  inferenceTotals: {
    totalRequests: number;
    totalInputTokens: number;
    totalSchemaEstTokens: number;
    blendedInputUsdPer1m: number;
  };
  otlpEndpointUrl: string;
  search?: string;
  sortBy?: 'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc';
  page?: number;
  pageSize?: number;
}) {
  const { rollup, dayKeys, childScopeType, scopeLabels, inferenceTotals, otlpEndpointUrl } = params;
  const totalInvocations = rollup.summary.totalInvocations;
  const mcpInvocations = rollup.summary.mcpInvocations;
  const builtinInvocations = Math.max(0, totalInvocations - mcpInvocations);
  const errorCount = rollup.summary.errorCount;
  const deniedCount = rollup.summary.deniedCount;
  const canceledCount = rollup.summary.canceledCount;
  const successCount = Math.max(0, totalInvocations - errorCount - deniedCount - canceledCount);
  const successRatePct =
    totalInvocations > 0 ? roundToolMetric((successCount / totalInvocations) * 100, 1) : 100;

  const toolResultEstTokens = rollup.summary.toolResultEstTokens;
  const toolSchemaEstTokens =
    inferenceTotals.totalSchemaEstTokens > 0
      ? inferenceTotals.totalSchemaEstTokens
      : rollup.summary.dedupWireSchemaTokens;
  const combinedToolInputTokens = toolSchemaEstTokens + toolResultEstTokens;
  const toolTokenTaxSharePct =
    inferenceTotals.totalInputTokens > 0
      ? roundToolMetric(
          Math.min(100, (combinedToolInputTokens / inferenceTotals.totalInputTokens) * 100),
          1,
        )
      : null;
  const estimatedToolTokenTaxUsd = roundToolMetric(
    (combinedToolInputTokens / 1_000_000) * inferenceTotals.blendedInputUsdPer1m,
    4,
  );
  const avgToolsPerInferenceTurn =
    inferenceTotals.totalRequests > 0
      ? roundToolMetric(totalInvocations / inferenceTotals.totalRequests, 2)
      : 0;
  const invocationsDeltaPct =
    rollup.summary.previousPeriodInvocations > 0
      ? roundToolMetric(
          ((totalInvocations - rollup.summary.previousPeriodInvocations) /
            rollup.summary.previousPeriodInvocations) *
            100,
          1,
        )
      : null;

  const dailyMap = new Map<string, ToolDailyPoint>();
  for (const dk of dayKeys) {
    dailyMap.set(dk, {
      date: dk,
      totalInvocations: 0,
      errorCount: 0,
      errorRatePct: 0,
      filesystem: 0,
      terminal: 0,
      codeSearch: 0,
      mcp: 0,
      webBrowser: 0,
      subagent: 0,
      planning: 0,
      other: 0,
    });
  }
  for (const d of rollup.dailyTrend) {
    dailyMap.set(d.date, {
      ...d,
      errorRatePct:
        d.totalInvocations > 0 ? roundToolMetric((d.errorCount / d.totalInvocations) * 100, 1) : 0,
    });
  }
  const dailyTrend = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const categoryMix: ToolCategoryMixRow[] = rollup.categoryMix
    .map((c) => ({
      category: c.category,
      label: TOOL_CATEGORY_LABELS[c.category] ?? c.category,
      invocations: c.invocations,
      sharePct:
        totalInvocations > 0 ? roundToolMetric((c.invocations / totalInvocations) * 100, 1) : 0,
      errorCount: c.errorCount,
      errorRatePct: c.invocations > 0 ? roundToolMetric((c.errorCount / c.invocations) * 100, 1) : 0,
      attributedUsd: roundToolMetric(c.attributedUsd, 4),
    }))
    .sort((a, b) => b.invocations - a.invocations);

  let allTools: ToolLeaderboardRow[] = rollup.tools.map((t) => {
    const toolSuccessCount = Math.max(0, t.invocations - t.errorCount - t.deniedCount - t.canceledCount);
    const bad = t.errorCount + t.deniedCount;
    return {
      toolName: t.toolName,
      category: t.category,
      mcpServer: t.mcpServer,
      invocations: t.invocations,
      sharePct:
        totalInvocations > 0 ? roundToolMetric((t.invocations / totalInvocations) * 100, 1) : 0,
      successCount: toolSuccessCount,
      errorCount: t.errorCount,
      deniedCount: t.deniedCount,
      canceledCount: t.canceledCount,
      successRatePct:
        t.invocations > 0 ? roundToolMetric((toolSuccessCount / t.invocations) * 100, 1) : 100,
      errorRatePct: t.invocations > 0 ? roundToolMetric((bad / t.invocations) * 100, 1) : 0,
      p50DurationMs: t.p50DurationMs,
      p95DurationMs: t.p95DurationMs,
      avgResultEstTokens: t.avgResultEstTokens,
      attributedUsd: roundToolMetric(t.attributedUsd, 4),
      uniqueUsers: t.uniqueUsers,
      primarySource: t.primarySource,
    };
  });

  const searchLower = (params.search ?? '').trim().toLowerCase();
  if (searchLower) {
    allTools = allTools.filter(
      (t) =>
        t.toolName.toLowerCase().includes(searchLower) ||
        t.category.toLowerCase().includes(searchLower) ||
        (t.mcpServer ?? '').toLowerCase().includes(searchLower),
    );
  }

  const sortBy = params.sortBy ?? 'invocations_desc';
  allTools.sort((a, b) => {
    switch (sortBy) {
      case 'spend_desc':
        return b.attributedUsd - a.attributedUsd || b.invocations - a.invocations;
      case 'error_rate_desc':
        return b.errorRatePct - a.errorRatePct || b.invocations - a.invocations;
      case 'latency_desc':
        return (b.p95DurationMs ?? -1) - (a.p95DurationMs ?? -1) || b.invocations - a.invocations;
      case 'name_asc':
        return a.toolName.localeCompare(b.toolName);
      case 'invocations_desc':
      default:
        return b.invocations - a.invocations || b.attributedUsd - a.attributedUsd;
    }
  });

  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.max(1, params.pageSize ?? 25);
  const totalTools = allTools.length;
  const totalPages = Math.max(1, Math.ceil(totalTools / pageSize));
  const topTools = allTools.slice((page - 1) * pageSize, page * pageSize);

  const mcpServers: McpServerUsageRow[] = rollup.mcpServers
    .map((m) => ({
      mcpServer: m.mcpServer,
      toolCount: m.toolCount,
      topTools: m.topTools,
      invocations: m.invocations,
      shareOfMcpPct:
        mcpInvocations > 0 ? roundToolMetric((m.invocations / mcpInvocations) * 100, 1) : 0,
      errorRatePct: m.invocations > 0 ? roundToolMetric((m.errorCount / m.invocations) * 100, 1) : 0,
      p95DurationMs: m.p95DurationMs,
      attributedUsd: roundToolMetric(m.attributedUsd, 4),
      resultEstTokens: m.resultEstTokens,
      uniqueUsers: m.uniqueUsers,
    }))
    .sort((a, b) => b.invocations - a.invocations);

  const byScope: ToolScopeBreakdownRow[] = rollup.byScope
    .map((s) => {
      const lbl = scopeLabels.get(s.scopeId);
      return {
        scopeType: childScopeType,
        scopeId: s.scopeId,
        scopeName: lbl?.name ?? s.fallbackName,
        subtitle: lbl?.subtitle ?? null,
        invocations: s.invocations,
        mcpInvocations: s.mcpInvocations,
        errorCount: s.errorCount,
        errorRatePct:
          s.invocations > 0 ? roundToolMetric((s.errorCount / s.invocations) * 100, 1) : 0,
        attributedUsd: roundToolMetric(s.attributedUsd, 4),
        resultEstTokens: s.resultEstTokens,
        topTool: s.topTool,
        uniqueUsers: s.uniqueUsers,
      };
    })
    .sort((a, b) => b.invocations - a.invocations);

  return {
    coverage: {
      gatewayWireActive: rollup.coverage.gatewayWireEvents > 0,
      gatewayWireEvents: rollup.coverage.gatewayWireEvents,
      clientOtlpActive: rollup.coverage.clientOtlpEvents > 0,
      clientOtlpEvents: rollup.coverage.clientOtlpEvents,
      clientOtlpUsers: rollup.coverage.clientOtlpUsers,
      deduplicatedCount: rollup.coverage.deduplicatedCount,
      otlpEndpointUrl,
    },
    summary: {
      totalInvocations,
      previousPeriodInvocations: rollup.summary.previousPeriodInvocations,
      invocationsDeltaPct,
      builtinInvocations,
      mcpInvocations,
      mcpSharePct:
        totalInvocations > 0 ? roundToolMetric((mcpInvocations / totalInvocations) * 100, 1) : 0,
      successRatePct,
      errorCount,
      deniedCount,
      canceledCount,
      activeMcpServers: mcpServers.length,
      distinctToolsUsed: rollup.tools.length,
      toolSchemaEstTokens,
      toolResultEstTokens,
      toolTokenTaxSharePct,
      estimatedToolTokenTaxUsd,
      avgToolsPerInferenceTurn,
      p50DurationMs: rollup.summary.p50DurationMs,
      p95DurationMs: rollup.summary.p95DurationMs,
      avgLlmCallsPerAgentTurn: rollup.summary.avgLlmCallsPerAgentTurn,
      totalAgentTurns: rollup.summary.totalAgentTurns,
      totalHookEvaluations: rollup.summary.totalHookEvaluations,
      hookDeniedCount: rollup.summary.hookDeniedCount,
    },
    dailyTrend,
    categoryMix,
    topTools,
    allTools,
    mcpServers,
    hookOutcomes: rollup.hookOutcomes,
    clientFleet: rollup.clientFleet,
    byScope,
    tablePagination: {
      page,
      pageSize,
      totalTools,
      totalPages,
    },
  };
}

export function registerToolRoutes(app: FastifyInstance, services: AppServices): void {
  const resolveScopeAndBuild = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const query = parseOrReply(ToolAnalyticsRouteQuerySchema, req.query, reply);
    if (!query) return null;

    const authUser = getAuthenticatedUser(req);
    const [opsSettings, orgs, bus, teams, users, catalog] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      services.repo.listUsers(),
      services.repo.listModels(),
    ]);

    const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const primaryOrg = orgs[0];
    let scopeType: ScopeType = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? '';

    // Strict RBAC scope isolation for BU admins and team managers
    if (authUser?.role === 'team_manager') {
      if (scopeType === 'org' || scopeType === 'bu') {
        scopeType = 'team';
        scopeId = authUser.teamId;
      } else if (scopeType === 'team' && scopeId !== authUser.teamId) {
        reply.code(403).send({
          error: 'Team managers can only view tool analytics for their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
        return null;
      } else if (scopeType === 'user') {
        const target = users.find((u) => u.userId === scopeId);
        if (!target || target.teamId !== authUser.teamId) {
          reply.code(403).send({
            error: 'Team managers can only view users within their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
          return null;
        }
      }
    } else if (authUser?.role === 'bu_admin') {
      if (scopeType === 'org') {
        scopeType = 'bu';
        scopeId = authUser.buId;
      } else if (scopeType === 'bu' && scopeId !== authUser.buId) {
        reply.code(403).send({
          error: 'BU admins can only view tool analytics for their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
        return null;
      } else if (scopeType === 'team') {
        const tm = teams.find((t) => t.teamId === scopeId);
        if (!tm || tm.buId !== authUser.buId) {
          reply.code(403).send({
            error: 'BU admins can only view teams within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
          return null;
        }
      } else if (scopeType === 'user') {
        const u = users.find((x) => x.userId === scopeId);
        if (!u || u.buId !== authUser.buId) {
          reply.code(403).send({
            error: 'BU admins can only view users within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
          return null;
        }
      }
    }

    let scopeName = primaryOrg?.name ?? 'Organization';
    let childScopeType: ScopeType = 'bu';
    const scopeFilter: { orgId?: string; buId?: string; teamId?: string; userId?: string } = {};

    if (scopeType === 'org') {
      const org = orgs.find((o) => o.orgId === scopeId) ?? primaryOrg;
      scopeId = org?.orgId ?? scopeId;
      scopeName = org?.name ?? scopeId;
      scopeFilter.orgId = scopeId;
      childScopeType = 'bu';
    } else if (scopeType === 'bu') {
      const bu = bus.find((b) => b.buId === scopeId);
      scopeName = bu?.name ?? scopeId;
      scopeFilter.buId = scopeId;
      childScopeType = 'team';
    } else if (scopeType === 'team') {
      const tm = teams.find((t) => t.teamId === scopeId);
      scopeName = tm?.name ?? scopeId;
      scopeFilter.teamId = scopeId;
      childScopeType = 'user';
    } else {
      const u = users.find((x) => x.userId === scopeId);
      scopeName = u?.displayName ?? u?.email ?? scopeId;
      scopeFilter.userId = scopeId;
      childScopeType = 'user';
    }

    const scopeLabels = new Map<string, { name: string; subtitle?: string | null }>();
    for (const b of bus) scopeLabels.set(b.buId, { name: b.name, subtitle: b.costCenter ?? null });
    for (const t of teams) scopeLabels.set(t.teamId, { name: t.name, subtitle: t.managerEmail });
    for (const u of users) scopeLabels.set(u.userId, { name: u.displayName || u.email, subtitle: u.email });

    const now = new Date();
    const win = resolveUsageWindow(
      query,
      now,
      tz,
      normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay),
    );
    const useBq = services.bqTelemetry.isToolUsageEnabled;

    const currentFilter = {
      ...scopeFilter,
      sinceIso: win.sinceIso,
      untilIso: win.untilIso,
      ...(query.toolCategory !== 'all' ? { toolCategory: query.toolCategory } : {}),
      ...(query.mcpServer ? { mcpServer: query.mcpServer } : {}),
      ...(query.telemetrySource !== 'all' ? { telemetrySource: query.telemetrySource } : {}),
      limit: 20_000,
    };
    const prevFilter = {
      ...scopeFilter,
      sinceIso: win.previousSinceIso,
      untilIso: win.sinceIso,
      ...(query.toolCategory !== 'all' ? { toolCategory: query.toolCategory } : {}),
      ...(query.mcpServer ? { mcpServer: query.mcpServer } : {}),
      ...(query.telemetrySource !== 'all' ? { telemetrySource: query.telemetrySource } : {}),
      eventKind: 'tool_execution' as const,
      limit: 20_000,
    };

    const infTotalsPromise = services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getInferenceToolTokenSummary({
            ...scopeFilter,
            sinceIso: win.sinceIso,
            untilIso: win.untilIso,
          })
          .catch(() => ({
            totalRequests: 0,
            totalInputTokens: 0,
            totalSchemaEstTokens: 0,
            totalEstimatedUsd: 0,
          }))
      : services.repo.getInferenceToolTokenSummary({
          ...scopeFilter,
          sinceIso: win.sinceIso,
          untilIso: win.untilIso,
        });

    const observedModelRatesPromise: Promise<Array<{ modelId: string; inputTokens: number }>> =
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry
            .getUsageAnalyticsBuckets(
              { ...scopeFilter, sinceIso: win.sinceIso, untilIso: win.untilIso },
              tz,
            )
            .then((buckets) =>
              buckets.map((b) => ({
                modelId: b.servedModel,
                inputTokens: Math.max(0, b.inputTokens - b.cachedInputTokens),
              })),
            )
            .catch(() => {
              const isOrgWideCaller =
                !authUser ||
                authUser.role === 'org_admin' ||
                authUser.role === 'finops_viewer' ||
                authUser.role === 'security_auditor';
              const isScopedQuery = Boolean(
                scopeFilter.buId || scopeFilter.teamId || scopeFilter.userId || scopeType !== 'org',
              );
              if (!isOrgWideCaller || isScopedQuery) {
                return [];
              }
              return services.bqTelemetry
                .getModelSpendBreakdown(win.sinceIso)
                .then((rows) =>
                  rows.map((r) => ({
                    modelId: r.modelId,
                    inputTokens: Math.max(0, r.inputTokens - r.cachedTokens),
                  })),
                )
                .catch(() => []);
            })
        : services.repo
            .getUsageAnalyticsBuckets(
              { ...scopeFilter, sinceIso: win.sinceIso, untilIso: win.untilIso },
              tz,
            )
            .then((buckets) =>
              buckets.map((b) => ({
                modelId: b.servedModel,
                inputTokens: Math.max(0, b.inputTokens - b.cachedInputTokens),
              })),
            )
            .catch(() => []);

    const gwHost = (opsSettings.gatewayPublicHost || services.config.gatewayPublicHost || '').replace(/\/+$/, '');
    const otlpEndpointUrl = `${gwHost}/agy-otel`;

    // Prefer SQL push-down rollup over `v_tool_usage_unified` when BigQuery is configured so
    // enterprise-scale tool usage never silently truncates at 20,000 raw rows in Node memory.
    let pushDownRollup: BigQueryToolAnalyticsRollup | null = null;
    if (useBq) {
      try {
        pushDownRollup = await services.bqTelemetry.getToolAnalyticsRollup({
          currentFilter,
          previousFilter: prevFilter,
          timeZone: tz,
          childScopeType,
        });
      } catch (err) {
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'BigQuery SQL push-down tool rollup unavailable; falling back to bounded raw event scan',
        );
        pushDownRollup = null;
      }
    }

    if (pushDownRollup) {
      const [infTotals, observedModels] = await Promise.all([
        infTotalsPromise,
        observedModelRatesPromise,
      ]);
      const { blendedInputUsdPer1m, hasFallbackPricing } = computeCatalogBlendedInputUsdPer1m(
        observedModels,
        catalog,
      );
      const computed = buildToolAnalyticsFromPushDown({
        rollup: pushDownRollup,
        dayKeys: win.dayKeys,
        childScopeType,
        scopeLabels,
        inferenceTotals: {
          totalRequests: infTotals.totalRequests,
          totalInputTokens: infTotals.totalInputTokens,
          totalSchemaEstTokens: infTotals.totalSchemaEstTokens,
          blendedInputUsdPer1m,
        },
        otlpEndpointUrl,
        search: query.search,
        sortBy: query.sortBy,
        page: query.page,
        pageSize: query.pageSize,
      });

      const response: ToolUsageAnalyticsResponse & {
        coverage: ToolUsageAnalyticsResponse['coverage'] & { truncated: boolean };
      } = {
        generatedAt: now.toISOString(),
        timezone: tz,
        source: 'bigquery',
        range: query.range,
        month: query.month ?? null,
        scope: { scopeType, scopeId, scopeName },
        coverage: {
          ...computed.coverage,
          truncated: false,
        },
        summary: {
          ...computed.summary,
          ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
        },
        dailyTrend: computed.dailyTrend,
        categoryMix: computed.categoryMix,
        topTools: computed.topTools,
        mcpServers: computed.mcpServers,
        hookOutcomes: computed.hookOutcomes,
        clientFleet: computed.clientFleet,
        byScope: computed.byScope,
        tablePagination: computed.tablePagination,
        ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
      };
      return { response, allTools: computed.allTools };
    }

    const [currentEvents, prevEvents, infTotals, observedModels] = await Promise.all([
      useBq
        ? services.bqTelemetry.listToolUsageEventsForRange(currentFilter)
        : services.repo.listToolUsageEvents(currentFilter).then((r) => r.events),
      useBq
        ? services.bqTelemetry.listToolUsageEventsForRange(prevFilter)
        : services.repo.listToolUsageEvents(prevFilter).then((r) => r.events),
      infTotalsPromise,
      observedModelRatesPromise,
    ]);

    const prevCoalesced = coalesceToolUsageEvents(prevEvents).events.filter(
      (e) => e.eventKind === 'tool_execution',
    );
    const { blendedInputUsdPer1m, hasFallbackPricing } = computeCatalogBlendedInputUsdPer1m(
      observedModels,
      catalog,
    );

    const computed = computeToolAnalytics({
      rawEvents: currentEvents,
      previousPeriodToolCount: prevCoalesced.length,
      dayKeys: win.dayKeys,
      timeZone: tz,
      childScopeType,
      scopeLabels,
      inferenceTotals: {
        totalRequests: infTotals.totalRequests,
        totalInputTokens: infTotals.totalInputTokens,
        totalSchemaEstTokens: infTotals.totalSchemaEstTokens,
        blendedInputUsdPer1m,
      },
      otlpEndpointUrl,
      search: query.search,
      sortBy: query.sortBy,
      page: query.page,
      pageSize: query.pageSize,
    });

    const truncated = currentEvents.length >= 20_000;
    const response: ToolUsageAnalyticsResponse & {
      coverage: ToolUsageAnalyticsResponse['coverage'] & { truncated: boolean };
    } = {
      generatedAt: now.toISOString(),
      timezone: tz,
      source: useBq ? 'bigquery' : 'sql',
      range: query.range,
      month: query.month ?? null,
      scope: { scopeType, scopeId, scopeName },
      coverage: {
        ...computed.coverage,
        truncated,
      },
      summary: {
        ...computed.summary,
        ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
      },
      dailyTrend: computed.dailyTrend,
      categoryMix: computed.categoryMix,
      topTools: computed.topTools,
      mcpServers: computed.mcpServers,
      hookOutcomes: computed.hookOutcomes,
      clientFleet: computed.clientFleet,
      byScope: computed.byScope,
      tablePagination: computed.tablePagination,
      ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
    };

    return { response, allTools: computed.allTools };
  };

  // Aggregated Tool & Agentic Usage Analytics (Dual-Layer coalesced)
  app.get('/api/v1/analytics/tools', async (req, reply) => {
    const built = await resolveScopeAndBuild(req, reply);
    if (!built) return;
    return built.response;
  });

  // Unpaginated Tool Analytics CSV Export
  app.get('/api/v1/analytics/tools/export.csv', async (req, reply) => {
    const built = await resolveScopeAndBuild(req, reply);
    if (!built) return;
    const csv = buildToolsExportCsv(built.allTools);
    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'tools_usage_csv',
      targetId: `${built.response.scope.scopeType}:${built.response.scope.scopeId}`,
      summary: `Exported tool analytics CSV (${built.allTools.length} tools)`,
      after: {
        scopeType: built.response.scope.scopeType,
        scopeId: built.response.scope.scopeId,
        toolCount: built.allTools.length,
      },
    });
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-tools-usage.csv"')
      .send(csv);
  });

  // Paginated Plane A Tool Execution Event Stream (for AuditLogsPage -> Tools tab)
  app.get('/api/v1/logs/tools', async (req, reply) => {
    const query = parseOrReply(ToolLogsQuerySchema, req.query, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const useBq = services.bqTelemetry.isToolUsageEnabled;
    const defaultFromIso =
      useBq && !query.from && !query.to && !query.search
        ? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        : undefined;
    const effectiveFilter = {
      search: query.search,
      toolCategory: query.toolCategory,
      mcpServer: query.mcpServer,
      status: query.status,
      telemetrySource: query.telemetrySource,
      eventKind: query.eventKind,
      userId: query.userId,
      fromIso: query.from ?? defaultFromIso,
      toIso: query.to,
      teamId: authUser?.role === 'team_manager' ? authUser.teamId : query.teamId,
      buId:
        authUser?.role === 'bu_admin'
          ? authUser.buId
          : authUser?.role === 'team_manager'
            ? undefined
            : query.buId,
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    };

    const res = useBq
      ? await services.bqTelemetry.listToolUsageEvents(effectiveFilter)
      : await services.repo.listToolUsageEvents(effectiveFilter);

    const uniqueEmails = [...new Set(res.events.map((e) => e.userEmail).filter(Boolean))];
    const users =
      uniqueEmails.length > 0
        ? await services.repo.listUsersByIdsOrEmails({ emails: uniqueEmails })
        : [];
    const nameByEmail = new Map(users.map((u) => [u.email.toLowerCase(), u.displayName]));

    const out: PaginatedToolLogsResponse = {
      generatedAt: new Date().toISOString(),
      source: useBq ? 'bigquery' : 'sql',
      items: res.events.map((e) => ({
        ...e,
        userName: nameByEmail.get(e.userEmail.toLowerCase()) ?? null,
      })),
      total: res.total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(res.total / query.pageSize)),
    };
    return out;
  });
}
