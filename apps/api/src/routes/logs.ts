import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AdminAuditLogsQuerySchema,
  FinOpsLogsQuerySchema,
  SocLogsQuerySchema,
  coalesceToolUsageEvents,
  type BudgetAlertEvent,
  type FinOpsEvent,
  type SocAuditEvent,
  type ToolUsageEvent,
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
import { isValidW3cTraceId } from '../services/cloudTraceClient.js';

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

function buildCloudLoggingUrl(traceId: string, projectId: string | null): string | null {
  if (!traceId.trim()) return null;
  if (projectId && isValidW3cTraceId(traceId)) {
    const query = `trace="projects/${projectId}/traces/${traceId.trim().toLowerCase()}"`;
    return `https://console.cloud.google.com/logs/query;query=${encodeURIComponent(query)}?project=${encodeURIComponent(projectId)}`;
  }
  const fallbackQuery = `jsonPayload.trace_id="${traceId.trim()}" OR jsonPayload.request_id="${traceId.trim()}"`;
  const base = `https://console.cloud.google.com/logs/query;query=${encodeURIComponent(fallbackQuery)}`;
  return projectId ? `${base}?project=${encodeURIComponent(projectId)}` : base;
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildBigQueryTraceSpans(
  event: FinOpsEvent,
  socEvent: SocAuditEvent | null,
): { spans: TraceSpan[]; source: 'bigquery_measured' | 'bigquery_estimated' } {
  const traceId = event.traceId || event.requestId;
  const prefix = `sp-bq-${event.requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12)}`;
  const rootSpanId = `${prefix}-gateway`;
  const hasMeasuredStages =
    event.budgetCheckMs !== null && event.budgetCheckMs !== undefined ||
    event.modelArmorMs !== null && event.modelArmorMs !== undefined ||
    event.ttftMs !== null && event.ttftMs !== undefined;
  const source: 'bigquery_measured' | 'bigquery_estimated' = hasMeasuredStages
    ? 'bigquery_measured'
    : 'bigquery_estimated';

  const totalMs = Math.max(1, event.latencyMs || 1);
  const measuredBudget =
    event.budgetCheckMs !== null && event.budgetCheckMs !== undefined
      ? Math.max(0.5, event.budgetCheckMs)
      : Math.min(10, Math.max(2, Math.round(totalMs * 0.03)));
  const measuredArmor =
    event.modelArmorMs !== null && event.modelArmorMs !== undefined
      ? Math.max(0, event.modelArmorMs)
      : event.httpStatus === 400
        ? Math.max(4, totalMs - measuredBudget)
        : Math.min(45, Math.max(8, Math.round(totalMs * 0.12)));

  const spans: TraceSpan[] = [
    {
      spanId: rootSpanId,
      traceId,
      parentSpanId: null,
      name: 'agy.gateway.request',
      service: 'agy-litellm-gateway',
      startOffsetMs: 0,
      durationMs: totalMs,
      status:
        event.httpStatus >= 400 || event.budgetAction === 'BLOCK'
          ? 'error'
          : event.budgetAction === 'DOWNGRADE'
            ? 'warning'
            : 'ok',
      attributes: {
        'enduser.id': event.userEmail,
        'agy.org_id': event.orgId,
        'agy.bu_id': event.buId,
        'agy.team_id': event.teamId,
        'agy.client_surface': event.clientSurface,
        'agy.auth_method': event.authMethod ?? 'virtual_key',
        'http.status_code': event.httpStatus,
        ...(event.errorCode ? { 'agy.error_code': event.errorCode } : {}),
        'agy.span_timing_source': source,
      },
    },
  ];

  let cursor = 0;

  // Model Armor scan (pre-call runs before or alongside budget check)
  const verdict = socEvent?.modelArmorVerdict ?? (event.httpStatus === 400 ? 'BLOCKED' : 'PASS');
  const includeArmor =
    event.modelArmorMs !== null && event.modelArmorMs !== undefined
      ? event.modelArmorMs > 0 || verdict !== 'PASS'
      : !(event.budgetAction === 'BLOCK' || event.httpStatus === 429 || event.httpStatus === 403);

  if (includeArmor && measuredArmor > 0) {
    spans.push({
      spanId: `${prefix}-armor`,
      traceId,
      parentSpanId: rootSpanId,
      name: 'agy.model_armor.scan',
      service: 'gcp-model-armor',
      startOffsetMs: cursor,
      durationMs: Number(measuredArmor.toFixed(1)),
      status: verdict === 'BLOCKED' ? 'error' : verdict === 'MASKED' ? 'warning' : 'ok',
      attributes: {
        'model_armor.verdict': verdict,
        'model_armor.findings_count': socEvent?.detectedFindings.length ?? 0,
        ...(socEvent?.detectedFindings.length
          ? { 'model_armor.findings': socEvent.detectedFindings.join(',') }
          : {}),
      },
    });
    cursor += measuredArmor;
  }

  // Redis Budget Check & Policy Evaluation
  if (!(event.httpStatus === 400 && String(event.triggeredScope ?? '') === 'model_armor_prompt')) {
    spans.push({
      spanId: `${prefix}-budget`,
      traceId,
      parentSpanId: rootSpanId,
      name: 'agy.budget.check',
      service: 'budget-engine',
      startOffsetMs: Number(cursor.toFixed(1)),
      durationMs: Number(measuredBudget.toFixed(1)),
      status:
        event.budgetAction === 'BLOCK' || event.httpStatus === 429 || event.httpStatus === 403
          ? 'error'
          : event.budgetAction === 'DOWNGRADE'
            ? 'warning'
            : 'ok',
      attributes: {
        'budget.action': event.budgetAction,
        'budget.triggered_scope': event.triggeredScope ?? 'none',
        'llm.requested_model': event.requestedModel,
        'llm.served_model': event.servedModel,
        ...(event.errorCode ? { 'agy.error_code': event.errorCode } : {}),
      },
    });
    cursor += measuredBudget;
  }

  if (
    event.budgetAction === 'BLOCK' ||
    event.httpStatus === 429 ||
    event.httpStatus === 403 ||
    (event.httpStatus === 400 && verdict === 'BLOCKED')
  ) {
    return { spans, source };
  }

  const streamMs = Math.max(1, totalMs - cursor);
  const ttft = event.ttftMs !== null && event.ttftMs !== undefined ? event.ttftMs : null;
  spans.push({
    spanId: `${prefix}-stream`,
    traceId,
    parentSpanId: rootSpanId,
    name: 'vertex_ai_stream',
    service: 'vertex-model-garden',
    startOffsetMs: Number(cursor.toFixed(1)),
    durationMs: Number(streamMs.toFixed(1)),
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
      ...(ttft !== null ? { 'llm.ttft_ms': ttft } : {}),
      ...(event.errorCode ? { 'agy.error_code': event.errorCode } : {}),
    },
  });

  return { spans, source };
}

function appendCorrelatedToolSpans(
  baseSpans: TraceSpan[],
  traceId: string,
  toolEvents: ToolUsageEvent[],
  baseTotalMs: number,
): TraceSpan[] {
  if (toolEvents.length === 0) return baseSpans;
  const existingToolNames = new Set(
    baseSpans
      .filter((s) => s.name.startsWith('execute_tool'))
      .map((s) => `${s.name}:${String(s.attributes?.['gen_ai.tool.call.id'] ?? '')}`),
  );
  const rootSpanId = baseSpans[0]?.spanId ?? null;
  const coalesced = coalesceToolUsageEvents(toolEvents).events.filter(
    (e) => e.eventKind === 'tool_execution',
  );
  if (coalesced.length === 0) return baseSpans;

  const extraSpans: TraceSpan[] = [];
  let cursor = Math.max(0, baseTotalMs);
  for (const ev of coalesced) {
    const spanName = `execute_tool ${ev.toolName}`;
    const dedupKey = `${spanName}:${ev.toolCallId ?? ''}`;
    if (existingToolNames.has(dedupKey)) continue;
    const dur = Math.max(1, ev.durationMs ?? 5);
    const attrs: Record<string, string | number | boolean> = {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': ev.toolName,
      'agy.tool.category': ev.toolCategory,
      'agy.tool.source': ev.telemetrySource,
      'agy.tool.status': ev.status,
    };
    if (ev.toolCallId) attrs['gen_ai.tool.call.id'] = ev.toolCallId;
    if (ev.mcpServer) attrs['agy.tool.mcp_server'] = ev.mcpServer;
    if (ev.resultEstTokens) attrs['agy.tool.result_est_tokens'] = ev.resultEstTokens;
    if (ev.errorCode) attrs['agy.error_code'] = ev.errorCode;

    extraSpans.push({
      spanId: `sp-tool-${ev.eventId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 14)}`,
      traceId,
      parentSpanId: rootSpanId,
      name: spanName,
      service: ev.telemetrySource === 'client_otlp' ? 'antigravity-client' : 'agy-tool-wire',
      startOffsetMs: Number(cursor.toFixed(1)),
      durationMs: Number(dur.toFixed(1)),
      status: ev.status === 'ERROR' || ev.status === 'DENIED' ? 'error' : ev.status === 'CANCELED' ? 'warning' : 'ok',
      attributes: attrs,
    });
    cursor += dur;
  }

  return [...baseSpans, ...extraSpans];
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
    const defaultFromIso =
      services.bqTelemetry.isFinOpsEnabled && !query.from && !query.to && !query.search
        ? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        : undefined;
    const effectiveFilter = {
      ...query,
      fromIso: query.from ?? defaultFromIso,
      toIso: query.to,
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

  // Plane A: Server-side full FinOps CSV Export (formula-safe, role-scoped, up to 25,000 rows)
  app.get('/api/v1/logs/finops/export.csv', async (req, reply) => {
    const query = parseOrReply(FinOpsLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const defaultFromIso =
      services.bqTelemetry.isFinOpsEnabled && !query.from && !query.to && !query.search
        ? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        : undefined;
    const effectiveFilter = {
      ...query,
      fromIso: query.from ?? defaultFromIso,
      toIso: query.to,
      limit: 25_000,
      maxLimit: 25_000,
      offset: 0,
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

    const header = [
      'event_ts',
      'request_id',
      'trace_id',
      'org_id',
      'bu_id',
      'team_id',
      'user_email',
      'client_surface',
      'auth_method',
      'requested_model',
      'served_model',
      'budget_action',
      'triggered_scope',
      'input_tokens',
      'cached_input_tokens',
      'output_tokens',
      'thinking_tokens',
      'estimated_usd',
      'cache_savings_usd',
      'latency_ms',
      'ttft_ms',
      'budget_check_ms',
      'model_armor_ms',
      'http_status',
      'error_code',
    ];
    const lines = [header.join(',')];
    for (const ev of res.events) {
      lines.push(
        [
          ev.eventTs,
          ev.requestId,
          ev.traceId,
          ev.orgId,
          ev.buId,
          ev.teamId,
          ev.userEmail,
          ev.clientSurface,
          ev.authMethod ?? '',
          ev.requestedModel,
          ev.servedModel,
          ev.budgetAction,
          ev.triggeredScope ?? '',
          ev.inputTokens,
          ev.cachedInputTokens,
          ev.outputTokens,
          ev.thinkingTokens,
          ev.estimatedUsd.toFixed(6),
          ev.cacheSavingsUsd.toFixed(6),
          ev.latencyMs,
          ev.ttftMs ?? '',
          ev.budgetCheckMs ?? '',
          ev.modelArmorMs ?? '',
          ev.httpStatus,
          ev.errorCode ?? '',
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'finops_csv',
      targetId: effectiveFilter.teamId ?? effectiveFilter.buId ?? 'org',
      summary: `Exported FinOps ledger CSV (${res.events.length} rows)`,
      after: {
        rows: res.events.length,
        buId: effectiveFilter.buId ?? null,
        teamId: effectiveFilter.teamId ?? null,
        from: effectiveFilter.fromIso ?? null,
        to: effectiveFilter.toIso ?? null,
        httpStatusClass: query.httpStatusClass ?? null,
        budgetAction: query.budgetAction ?? null,
      },
    });

    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-finops-ledger.csv"')
      .send(`${lines.join('\n')}\n`);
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
    const defaultFromIso =
      services.bqTelemetry.isSocEnabled && !query.from && !query.to && !query.search
        ? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        : undefined;
    const effectiveFilter = {
      ...query,
      fromIso: query.from ?? defaultFromIso,
      toIso: query.to,
      offset,
      includeFullBody: query.includeFullBody ?? false,
      buId: authUser?.role === 'bu_admin' ? authUser.buId : query.buId,
    };
    const res = services.bqTelemetry.isSocEnabled
      ? await services.bqTelemetry.listSocAuditEvents(effectiveFilter)
      : await services.repo.listSocAuditEvents(effectiveFilter);

    if (effectiveFilter.includeFullBody) {
      await recordAdminAudit(services, req, {
        action: 'soc.view',
        targetType: 'soc_audit_log',
        targetId: effectiveFilter.buId ?? 'org',
        summary: `Viewed full-body Plane B SOC audit records (${res.events.length} returned)`,
        after: {
          includeFullBody: true,
          buId: effectiveFilter.buId ?? null,
          verdict: query.verdict ?? null,
          from: effectiveFilter.fromIso ?? null,
          to: effectiveFilter.toIso ?? null,
          returnedCount: res.events.length,
        },
      });
    }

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
    await recordAdminAudit(services, req, {
      action: 'soc.view',
      targetType: 'soc_audit_event',
      targetId: record.auditId,
      summary: `Expanded full-body Plane B SOC audit event '${record.auditId}' (${record.userEmail})`,
      after: {
        auditId: record.auditId,
        requestId: record.requestId,
        buId: record.buId,
        verdict: record.modelArmorVerdict,
      },
    });
    return record;
  });

  // Append-Only Control Plane Admin Audit Trail (org_admin / bu_admin; bu_admin strictly BU-scoped)
  app.get('/api/v1/logs/admin', async (req, reply) => {
    const query = parseOrReply(AdminAuditLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    const effectiveBuId = authUser?.role === 'bu_admin' ? authUser.buId : query.buId;
    const res = await services.repo.listAdminAuditEvents({
      action: query.action,
      actorEmail: query.actorEmail,
      buId: effectiveBuId,
      search: query.search,
      fromIso: query.from,
      toIso: query.to,
      limit: query.limit,
      offset,
    });
    return {
      ...res,
      page: query.page ?? Math.floor(offset / query.limit) + 1,
      limit: query.limit,
    };
  });

  // OpenTelemetry Waterfall Spans by Trace ID (3-tier: SQL -> Live Cloud Trace -> Measured/Estimated BigQuery, role-scoped)
  app.get<{ Params: { traceId: string } }>('/api/v1/logs/traces/:traceId', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const projectId =
      services.bqTelemetry.finopsProjectId ||
      process.env.GCP_PROJECT_ID?.trim() ||
      process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
      null;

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
        cloudTraceUrl: projectId ? buildCloudTraceUrl(trace.traceId, projectId) : null,
        cloudLoggingUrl: buildCloudLoggingUrl(trace.traceId, projectId),
      };
      return response;
    }

    let bqEvent: FinOpsEvent | null = null;
    if (services.bqTelemetry.isFinOpsEnabled) {
      bqEvent = await services.bqTelemetry.getEventByTraceId(req.params.traceId);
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
      }
    }

    const resolvedTraceId = bqEvent?.traceId || req.params.traceId;
    const correlatedToolEvents = services.bqTelemetry.isToolUsageEnabled
      ? await services.bqTelemetry.getToolUsageEventsByTraceId(resolvedTraceId).catch(() => [])
      : await services.repo.getToolUsageEventsByTraceId(resolvedTraceId).catch(() => []);

    // Tier 2: Fetch real OpenTelemetry spans from Google Cloud Trace API v1 when available
    // (For team_manager/bu_admin, only after RBAC was verified via bqEvent above!)
    const canQueryCloudTraceDirectly =
      Boolean(bqEvent) ||
      !authUser ||
      authUser.role === 'org_admin' ||
      authUser.role === 'finops_viewer';
    if (projectId && canQueryCloudTraceDirectly && isValidW3cTraceId(resolvedTraceId)) {
      const liveTrace = await services.cloudTraceClient
        .getTrace(projectId, resolvedTraceId)
        .catch(() => null);
      if (liveTrace && liveTrace.spans.length > 0) {
        const mergedSpans = appendCorrelatedToolSpans(
          liveTrace.spans,
          liveTrace.traceId,
          correlatedToolEvents,
          liveTrace.totalDurationMs,
        );
        const totalDurationMs = Math.max(
          liveTrace.totalDurationMs,
          mergedSpans.reduce((max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs), 0),
        );
        const response: TraceDetailResponse = {
          traceId: liveTrace.traceId,
          requestId: bqEvent?.requestId ?? liveTrace.traceId,
          totalDurationMs: Number(totalDurationMs.toFixed(1)),
          spans: mergedSpans,
          source: 'cloud_trace',
          cloudTraceUrl: buildCloudTraceUrl(liveTrace.traceId, projectId),
          cloudLoggingUrl: buildCloudLoggingUrl(liveTrace.traceId, projectId),
        };
        return response;
      }
    }

    // Tier 3: Fallback to BigQuery measured (or explicitly flagged legacy estimated) stage spans
    if (bqEvent) {
      const socEvent = services.bqTelemetry.isSocEnabled
        ? await services.bqTelemetry
            .getSocAuditByTraceId(resolvedTraceId)
            .catch(() => null)
        : null;
      const { spans: baseSpans, source } = buildBigQueryTraceSpans(bqEvent, socEvent);
      const baseTotal = Math.max(
        bqEvent.latencyMs,
        baseSpans.reduce((max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs), 0),
      );
      const spans = appendCorrelatedToolSpans(
        baseSpans,
        resolvedTraceId,
        correlatedToolEvents,
        baseTotal,
      );
      const totalDurationMs = Math.max(
        baseTotal,
        spans.reduce((max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs), 0),
      );
      const response: TraceDetailResponse = {
        traceId: resolvedTraceId,
        requestId: bqEvent.requestId,
        totalDurationMs: Number(totalDurationMs.toFixed(1)),
        spans,
        source,
        cloudTraceUrl: buildCloudTraceUrl(resolvedTraceId, projectId),
        cloudLoggingUrl: buildCloudLoggingUrl(resolvedTraceId, projectId),
      };
      return response;
    }

    // Tier 4: Standalone Client OTLP tool trace (e.g., local execution span before/without matching gateway FinOps row)
    if (correlatedToolEvents.length > 0) {
      const sample = correlatedToolEvents[0];
      if (authUser?.role === 'team_manager' && sample.teamId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only inspect traces for their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (authUser?.role === 'bu_admin' && sample.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only inspect traces for their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      const spans = appendCorrelatedToolSpans([], resolvedTraceId, correlatedToolEvents, 0);
      const totalDurationMs = spans.reduce(
        (max, sp) => Math.max(max, sp.startOffsetMs + sp.durationMs),
        0,
      );
      const response: TraceDetailResponse = {
        traceId: resolvedTraceId,
        requestId: sample.requestId ?? resolvedTraceId,
        totalDurationMs: Number(totalDurationMs.toFixed(1)),
        spans,
        source: services.bqTelemetry.isToolUsageEnabled ? 'bigquery_measured' : 'sql',
        cloudTraceUrl: projectId ? buildCloudTraceUrl(resolvedTraceId, projectId) : null,
        cloudLoggingUrl: buildCloudLoggingUrl(resolvedTraceId, projectId),
      };
      return response;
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
