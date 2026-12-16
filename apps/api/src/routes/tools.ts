import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ToolAnalyticsQuerySchema,
  ToolLogsQuerySchema,
  buildToolsExportCsv,
  coalesceToolUsageEvents,
  computeToolAnalytics,
  type PaginatedToolLogsResponse,
  type ScopeType,
  type ToolUsageAnalyticsResponse,
  type UsageTimeRange,
} from '@agy/shared';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getUtcDateKey,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';

function computeToolRangeWindow(
  range: UsageTimeRange,
  now: Date,
  timeZone: string,
  explicitMonth?: string,
): {
  sinceIso: string;
  untilIso?: string;
  dayKeys: string[];
  previousSinceIso: string;
  previousUntilIso: string;
} {
  const todayKey = getDateKeyInTz(now, timeZone);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayUtc = new Date(Date.UTC(ty, tm - 1, td));
  let startUtc: Date;
  let endUtc: Date = todayUtc;
  let boundedUntil: string | undefined;

  if (explicitMonth && /^\d{4}-\d{2}$/.test(explicitMonth)) {
    const [ey, em] = explicitMonth.split('-').map(Number);
    startUtc = new Date(Date.UTC(ey, em - 1, 1));
    const lastOfMonth = new Date(Date.UTC(ey, em, 0));
    if (lastOfMonth.getTime() < todayUtc.getTime()) {
      endUtc = lastOfMonth;
      const nextMonth = new Date(Date.UTC(ey, em, 1));
      boundedUntil = getLocalMidnightIsoInTz(getUtcDateKey(nextMonth), timeZone);
    }
  } else if (range === 'last_month') {
    startUtc = new Date(Date.UTC(ty, tm - 2, 1));
    endUtc = new Date(Date.UTC(ty, tm - 1, 0));
    const thisMonthStart = new Date(Date.UTC(ty, tm - 1, 1));
    boundedUntil = getLocalMidnightIsoInTz(getUtcDateKey(thisMonthStart), timeZone);
  } else if (range === '1d') {
    startUtc = todayUtc;
  } else if (range === '7d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 6));
  } else if (range === '14d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 13));
  } else if (range === '30d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 29));
  } else {
    startUtc = new Date(Date.UTC(ty, tm - 1, 1));
  }

  const dayKeys: string[] = [];
  const cursor = new Date(startUtc.getTime());
  while (cursor.getTime() <= endUtc.getTime()) {
    dayKeys.push(getUtcDateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const spanDays = Math.max(1, dayKeys.length);
  const prevStart = new Date(startUtc.getTime());
  prevStart.setUTCDate(prevStart.getUTCDate() - spanDays);

  const firstDay = dayKeys[0] ?? todayKey;
  const sinceIso = getLocalMidnightIsoInTz(firstDay, timeZone);
  const previousSinceIso = getLocalMidnightIsoInTz(getUtcDateKey(prevStart), timeZone);

  return {
    sinceIso,
    untilIso: boundedUntil,
    dayKeys,
    previousSinceIso,
    previousUntilIso: sinceIso,
  };
}

export function registerToolRoutes(app: FastifyInstance, services: AppServices): void {
  const resolveScopeAndBuild = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const query = parseOrReply(ToolAnalyticsQuerySchema, req.query, reply);
    if (!query) return null;

    const authUser = getAuthenticatedUser(req);
    const [opsSettings, orgs, bus, teams, users] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      services.repo.listUsers(),
    ]);

    const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const primaryOrg = orgs[0];
    let scopeType: ScopeType = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? 'org-default';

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
    const win = computeToolRangeWindow(query.range, now, tz, query.month);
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
      untilIso: win.previousUntilIso,
      ...(query.toolCategory !== 'all' ? { toolCategory: query.toolCategory } : {}),
      ...(query.mcpServer ? { mcpServer: query.mcpServer } : {}),
      ...(query.telemetrySource !== 'all' ? { telemetrySource: query.telemetrySource } : {}),
      eventKind: 'tool_execution' as const,
      limit: 20_000,
    };

    const [currentEvents, prevEvents, infTotals] = await Promise.all([
      useBq
        ? services.bqTelemetry.listToolUsageEventsForRange(currentFilter)
        : services.repo.listToolUsageEvents(currentFilter).then((r) => r.events),
      useBq
        ? services.bqTelemetry.listToolUsageEventsForRange(prevFilter)
        : services.repo.listToolUsageEvents(prevFilter).then((r) => r.events),
      (services.bqTelemetry.isFinOpsEnabled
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
          })),
    ]);

    const prevCoalesced = coalesceToolUsageEvents(prevEvents).events.filter(
      (e) => e.eventKind === 'tool_execution',
    );
    const blendedInputUsdPer1m =
      infTotals.totalInputTokens > 0 && infTotals.totalEstimatedUsd > 0
        ? Math.min(20, Math.max(0.25, (infTotals.totalEstimatedUsd / infTotals.totalInputTokens) * 1_000_000 * 0.55))
        : 2.0;

    const gwHost = (opsSettings.gatewayPublicHost || services.config.gatewayPublicHost || '').replace(/\/+$/, '');
    const otlpEndpointUrl = `${gwHost}/agy-otel`;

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
      summary: computed.summary,
      dailyTrend: computed.dailyTrend,
      categoryMix: computed.categoryMix,
      topTools: computed.topTools,
      mcpServers: computed.mcpServers,
      hookOutcomes: computed.hookOutcomes,
      clientFleet: computed.clientFleet,
      byScope: computed.byScope,
      tablePagination: computed.tablePagination,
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

    const out: PaginatedToolLogsResponse = {
      generatedAt: new Date().toISOString(),
      source: useBq ? 'bigquery' : 'sql',
      items: res.events,
      total: res.total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(res.total / query.pageSize)),
    };
    return out;
  });
}
