import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AdminAuditLogsQuerySchema,
  FinOpsLogsQuerySchema,
  SocLogsQuerySchema,
  type BudgetAlertEvent,
  type FinOpsEvent,
  type SocAuditEvent,
  type TraceDetailResponse,
  type TraceSpan,
  type User,
} from '@agy/shared';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';

const AlertsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  acknowledged: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

function buildCloudTraceUrl(traceId: string, projectId: string | null): string {
  const base = `https://console.cloud.google.com/traces/explorer;query=trace_id%3D${encodeURIComponent(traceId)}`;
  return projectId ? `${base}?project=${encodeURIComponent(projectId)}` : base;
}

function buildBigQueryTraceSpans(
  event: FinOpsEvent,
  socEvent: SocAuditEvent | null,
): TraceSpan[] {
  const traceId = event.traceId || event.requestId;
  const prefix = `sp-bq-${event.requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12)}`;
  const rootSpanId = `${prefix}-auth`;
  const totalMs = Math.max(10, event.latencyMs || 10);
  const authMs = Math.min(8, Math.max(2, Math.round(totalMs * 0.03)));
  const budgetMs = Math.min(10, Math.max(2, Math.round(totalMs * 0.03)));

  const spans: TraceSpan[] = [
    {
      spanId: rootSpanId,
      traceId,
      parentSpanId: null,
      name: 'gateway_auth',
      service: 'agy-litellm-gateway',
      startOffsetMs: 0,
      durationMs: authMs,
      status: 'ok',
      attributes: {
        'enduser.id': event.userEmail,
        'agy.org_id': event.orgId,
        'agy.bu_id': event.buId,
        'agy.team_id': event.teamId,
        'agy.client_surface': event.clientSurface,
      },
    },
    {
      spanId: `${prefix}-budget`,
      traceId,
      parentSpanId: rootSpanId,
      name: 'redis_budget_check',
      service: 'budget-engine',
      startOffsetMs: authMs,
      durationMs: budgetMs,
      status:
        event.budgetAction === 'BLOCK'
          ? 'error'
          : event.budgetAction === 'DOWNGRADE'
            ? 'warning'
            : 'ok',
      attributes: {
        'budget.action': event.budgetAction,
        'budget.triggered_scope': event.triggeredScope ?? 'none',
        'llm.requested_model': event.requestedModel,
        'llm.served_model': event.servedModel,
      },
    },
  ];

  if (event.budgetAction === 'BLOCK' || event.httpStatus === 429) {
    return spans;
  }

  const remainingMs = Math.max(4, totalMs - authMs - budgetMs);
  const armorMs =
    event.httpStatus === 400
      ? remainingMs
      : Math.min(45, Math.max(8, Math.round(remainingMs * 0.12)));
  const verdict = socEvent?.modelArmorVerdict ?? (event.httpStatus === 400 ? 'BLOCKED' : 'PASS');

  spans.push({
    spanId: `${prefix}-armor`,
    traceId,
    parentSpanId: rootSpanId,
    name: 'model_armor_scan',
    service: 'gcp-model-armor',
    startOffsetMs: authMs + budgetMs,
    durationMs: armorMs,
    status: verdict === 'BLOCKED' ? 'error' : verdict === 'MASKED' ? 'warning' : 'ok',
    attributes: {
      'model_armor.verdict': verdict,
      'model_armor.findings_count': socEvent?.detectedFindings.length ?? 0,
    },
  });

  if (event.httpStatus === 400 && verdict === 'BLOCKED') {
    return spans;
  }

  const streamMs = Math.max(4, totalMs - authMs - budgetMs - armorMs);
  spans.push({
    spanId: `${prefix}-stream`,
    traceId,
    parentSpanId: rootSpanId,
    name: 'vertex_ai_stream',
    service: 'vertex-model-garden',
    startOffsetMs: authMs + budgetMs + armorMs,
    durationMs: streamMs,
    status: event.httpStatus >= 400 ? 'error' : 'ok',
    attributes: {
      'http.status_code': event.httpStatus,
      'llm.requested_model': event.requestedModel,
      'llm.served_model': event.servedModel,
      'llm.was_downgraded': event.wasDowngraded,
      'llm.input_tokens': event.inputTokens,
      'llm.cached_tokens': event.cachedInputTokens,
      'llm.output_tokens': event.outputTokens,
      'llm.thinking_tokens': event.thinkingTokens,
      'llm.estimated_usd': event.estimatedUsd,
    },
  });

  return spans;
}

async function filterAlertsForUser(
  services: AppServices,
  alerts: BudgetAlertEvent[],
  authUser?: User,
): Promise<BudgetAlertEvent[]> {
  if (!authUser || (authUser.role !== 'team_manager' && authUser.role !== 'bu_admin')) {
    return alerts;
  }
  const [users, teams] = await Promise.all([
    services.repo.listUsers(),
    services.repo.listTeams(),
  ]);
  if (authUser.role === 'team_manager') {
    const teamUserIds = new Set(
      users.filter((u) => u.teamId === authUser.teamId).map((u) => u.userId),
    );
    const teamEmails = new Set(
      users.filter((u) => u.teamId === authUser.teamId).map((u) => u.email.toLowerCase()),
    );
    return alerts.filter((a) => {
      if (a.scopeType === 'team_monthly') return a.scopeId === authUser.teamId;
      if (a.scopeType === 'user_monthly' || a.scopeType === 'user_daily') {
        return (
          teamUserIds.has(a.scopeId) ||
          (a.userEmail !== null && teamEmails.has(a.userEmail.toLowerCase()))
        );
      }
      return false;
    });
  }
  const buTeamIds = new Set(
    teams.filter((t) => t.buId === authUser.buId).map((t) => t.teamId),
  );
  const buUserIds = new Set(
    users.filter((u) => u.buId === authUser.buId).map((u) => u.userId),
  );
  const buEmails = new Set(
    users.filter((u) => u.buId === authUser.buId).map((u) => u.email.toLowerCase()),
  );
  return alerts.filter((a) => {
    if (a.scopeType === 'bu_monthly') return a.scopeId === authUser.buId;
    if (a.scopeType === 'team_monthly') return buTeamIds.has(a.scopeId);
    if (a.scopeType === 'user_monthly' || a.scopeType === 'user_daily') {
      return (
        buUserIds.has(a.scopeId) ||
        (a.userEmail !== null && buEmails.has(a.userEmail.toLowerCase()))
      );
    }
    return false;
  });
}

/**
 * Merges SQL budget alerts with real live Gateway alerts stored in Redis `agy:alerts:recent`,
 * deduplicated by `alertId` and sorted newest-first.
 */
export async function listMergedBudgetAlerts(
  services: AppServices,
  filter?: { limit?: number; acknowledged?: boolean; authUser?: User },
): Promise<{ alerts: BudgetAlertEvent[]; total: number }> {
  const limit = filter?.limit ?? 50;
  const fetchWindow = Math.max(limit, 200);
  const [sqlRes, redisAlerts] = await Promise.all([
    services.repo.listBudgetAlerts({ limit: fetchWindow }),
    services.budgetEngine.listRecentRedisAlerts(fetchWindow),
  ]);

  const mergedById = new Map<string, BudgetAlertEvent>();
  for (const alert of sqlRes.alerts) {
    mergedById.set(alert.alertId, alert);
  }
  for (const alert of redisAlerts) {
    const existing = mergedById.get(alert.alertId);
    if (!existing) {
      mergedById.set(alert.alertId, alert);
    } else if (alert.acknowledged && !existing.acknowledged) {
      mergedById.set(alert.alertId, { ...existing, acknowledged: true });
    }
  }

  let combined = Array.from(mergedById.values());
  if (filter?.authUser) {
    combined = await filterAlertsForUser(services, combined, filter.authUser);
  }
  if (filter?.acknowledged !== undefined) {
    combined = combined.filter((a) => a.acknowledged === filter.acknowledged);
  }

  combined.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
  return {
    alerts: combined.slice(0, limit),
    total: combined.length,
  };
}

export function registerLogRoutes(app: FastifyInstance, services: AppServices): void {
  // Plane A: FinOps Metadata Ledger (strictly zero prompt/response bodies, role-scoped & paginated)
  app.get('/api/v1/logs/finops', async (req, reply) => {
    const query = parseOrReply(FinOpsLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    const effectiveFilter = {
      ...query,
      offset,
      teamId: authUser?.role === 'team_manager' ? authUser.teamId : query.teamId,
      buId:
        authUser?.role === 'bu_admin'
          ? authUser.buId
          : authUser?.role === 'team_manager'
            ? undefined
            : query.buId,
    };
    const res = services.bqTelemetry.isFinOpsEnabled
      ? await services.bqTelemetry.listFinOpsEvents(effectiveFilter)
      : await services.repo.listFinOpsEvents(effectiveFilter);
    return {
      ...res,
      page: query.page ?? Math.floor(offset / query.limit) + 1,
      limit: query.limit,
    };
  });

  // Plane B: SOC Redacted Prompt & Response Audit (Model Armor SDP, paginated, bounded previews by default)
  app.get('/api/v1/logs/soc', async (req, reply) => {
    const query = parseOrReply(SocLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    const effectiveFilter = {
      ...query,
      offset,
      includeFullBody: query.includeFullBody ?? false,
      buId: authUser?.role === 'bu_admin' ? authUser.buId : query.buId,
    };
    const res = services.bqTelemetry.isSocEnabled
      ? await services.bqTelemetry.listSocAuditEvents(effectiveFilter)
      : await services.repo.listSocAuditEvents(effectiveFilter);
    return {
      ...res,
      page: query.page ?? Math.floor(offset / query.limit) + 1,
      limit: query.limit,
    };
  });

  // Plane B detail: Load full redacted prompt/response for a single SOC record on expand
  app.get<{ Params: { auditId: string } }>('/api/v1/logs/soc/:auditId', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const record = services.bqTelemetry.isSocEnabled
      ? await services.bqTelemetry.getSocAuditEventById(req.params.auditId)
      : await services.repo.getSocAuditEventById(req.params.auditId);
    if (!record) {
      return reply.code(404).send({ error: 'SOC audit record not found', code: 'NOT_FOUND' });
    }
    if (authUser?.role === 'bu_admin' && record.buId !== authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only inspect SOC records within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }
    return record;
  });

  // Append-Only Control Plane Admin Audit Trail (org_admin / bu_admin)
  app.get('/api/v1/logs/admin', async (req, reply) => {
    const query = parseOrReply(AdminAuditLogsQuerySchema, req.query, reply);
    if (!query) return;
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    const res = await services.repo.listAdminAuditEvents({
      action: query.action,
      actorEmail: query.actorEmail,
      search: query.search,
      limit: query.limit,
      offset,
    });
    return {
      ...res,
      page: query.page ?? Math.floor(offset / query.limit) + 1,
      limit: query.limit,
    };
  });

  // OpenTelemetry Waterfall Spans by Trace ID (SQL + live BigQuery FinOps/SOC fallback, role-scoped)
  app.get<{ Params: { traceId: string } }>('/api/v1/logs/traces/:traceId', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const trace = await services.repo.getTraceById(req.params.traceId);
    if (trace) {
      if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
        const authSpan = trace.spans.find((s) => s.attributes?.['agy.team_id'] || s.attributes?.['agy.bu_id']);
        const spanTeamId = authSpan ? String(authSpan.attributes?.['agy.team_id'] ?? '') : '';
        const spanBuId = authSpan ? String(authSpan.attributes?.['agy.bu_id'] ?? '') : '';
        if (authUser.role === 'team_manager' && spanTeamId && spanTeamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only inspect traces for their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (authUser.role === 'bu_admin' && spanBuId && spanBuId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only inspect traces for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
      const totalDurationMs = trace.spans.reduce(
        (max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs),
        0,
      );
      const response: TraceDetailResponse = {
        traceId: trace.traceId,
        requestId: trace.requestId,
        totalDurationMs: Number(totalDurationMs.toFixed(1)),
        spans: trace.spans,
        source: 'sql',
        cloudTraceUrl: services.bqTelemetry.finopsProjectId
          ? buildCloudTraceUrl(trace.traceId, services.bqTelemetry.finopsProjectId)
          : null,
      };
      return response;
    }

    if (services.bqTelemetry.isFinOpsEnabled) {
      const bqEvent = await services.bqTelemetry.getEventByTraceId(req.params.traceId);
      if (bqEvent) {
        if (authUser?.role === 'team_manager' && bqEvent.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only inspect traces for their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (authUser?.role === 'bu_admin' && bqEvent.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only inspect traces for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        const socEvent = services.bqTelemetry.isSocEnabled
          ? await services.bqTelemetry
              .getSocAuditByTraceId(bqEvent.traceId || req.params.traceId)
              .catch(() => null)
          : null;
        const spans = buildBigQueryTraceSpans(bqEvent, socEvent);
        const totalDurationMs = Math.max(
          bqEvent.latencyMs,
          spans.reduce((max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs), 0),
        );
        const resolvedTraceId = bqEvent.traceId || req.params.traceId;
        const response: TraceDetailResponse = {
          traceId: resolvedTraceId,
          requestId: bqEvent.requestId,
          totalDurationMs: Number(totalDurationMs.toFixed(1)),
          spans,
          source: 'bigquery',
          cloudTraceUrl: buildCloudTraceUrl(resolvedTraceId, services.bqTelemetry.finopsProjectId),
        };
        return response;
      }
    }

    return reply.code(404).send({ error: 'Trace not found', code: 'TRACE_NOT_FOUND' });
  });

  // Deduplicated Budget Threshold Alerts (SQL + live Redis Gateway alerts, role-scoped)
  app.get('/api/v1/logs/alerts', async (req, reply) => {
    const query = parseOrReply(AlertsQuerySchema, req.query, reply);
    if (!query) return;
    return listMergedBudgetAlerts(services, {
      ...query,
      authUser: getAuthenticatedUser(req),
    });
  });

  // Acknowledge a Budget Alert (persists in SQL and/or Redis `agy:alerts:acked`, role-scoped)
  app.post<{ Params: { alertId: string } }>(
    '/api/v1/logs/alerts/:alertId/ack',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
        const visible = await listMergedBudgetAlerts(services, { limit: 200, authUser });
        if (!visible.alerts.some((a) => a.alertId === req.params.alertId)) {
          return reply.code(403).send({
            error: 'Cannot acknowledge budget alerts outside your assigned scope',
            code: authUser.role === 'team_manager' ? 'FORBIDDEN_TEAM_SCOPE' : 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
      const [sqlUpdated, redisUpdated] = await Promise.all([
        services.repo.acknowledgeBudgetAlert(req.params.alertId),
        services.budgetEngine.acknowledgeRedisAlert(req.params.alertId),
      ]);
      const updated = sqlUpdated ?? redisUpdated;
      if (!updated) {
        return reply.code(404).send({ error: 'Alert not found', code: 'NOT_FOUND' });
      }
      return updated;
    },
  );

  // Bulk-acknowledge all unacknowledged budget alerts visible to the caller's RBAC scope
  app.post('/api/v1/logs/alerts/ack-all', async (req) => {
    const authUser = getAuthenticatedUser(req);
    const visible = await listMergedBudgetAlerts(services, {
      limit: 500,
      acknowledged: false,
      authUser,
    });
    const alertIds = visible.alerts.map((a) => a.alertId);
    if (alertIds.length === 0) {
      return { acknowledgedCount: 0 };
    }
    const [sqlCount] = await Promise.all([
      services.repo.acknowledgeBudgetAlertsByIds(alertIds),
      Promise.all(alertIds.map((id) => services.budgetEngine.acknowledgeRedisAlert(id))),
    ]);
    await recordAdminAudit(services, req, {
      action: 'alerts.ack_all',
      targetType: 'budget_alerts',
      targetId: authUser?.role === 'team_manager'
        ? `team:${authUser.teamId}`
        : authUser?.role === 'bu_admin'
          ? `bu:${authUser.buId}`
          : 'org',
      summary: `Acknowledged ${alertIds.length} budget threshold alert(s)`,
      after: { acknowledgedCount: Math.max(sqlCount, alertIds.length) },
    });
    return { acknowledgedCount: Math.max(sqlCount, alertIds.length) };
  });
}
