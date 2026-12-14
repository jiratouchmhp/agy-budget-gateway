import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  FinOpsLogsQuerySchema,
  SocLogsQuerySchema,
  type BudgetAlertEvent,
  type FinOpsEvent,
  type SocAuditEvent,
  type TraceDetailResponse,
  type TraceSpan,
} from '@agy/shared';
import { parseOrReply, type AppServices } from './context.js';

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

/**
 * Merges SQL budget alerts with real live Gateway alerts stored in Redis `agy:alerts:recent`,
 * deduplicated by `alertId` and sorted newest-first.
 */
export async function listMergedBudgetAlerts(
  services: AppServices,
  filter?: { limit?: number; acknowledged?: boolean },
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
  // Plane A: FinOps Metadata Ledger (strictly zero prompt/response bodies)
  app.get('/api/v1/logs/finops', async (req, reply) => {
    const query = parseOrReply(FinOpsLogsQuerySchema, req.query, reply);
    if (!query) return;
    if (services.bqTelemetry.isFinOpsEnabled) {
      return services.bqTelemetry.listFinOpsEvents(query);
    }
    return services.repo.listFinOpsEvents(query);
  });

  // Plane B: SOC Redacted Prompt & Response Audit (Model Armor SDP)
  app.get('/api/v1/logs/soc', async (req, reply) => {
    const query = parseOrReply(SocLogsQuerySchema, req.query, reply);
    if (!query) return;
    if (services.bqTelemetry.isSocEnabled) {
      return services.bqTelemetry.listSocAuditEvents(query);
    }
    return services.repo.listSocAuditEvents(query);
  });

  // OpenTelemetry Waterfall Spans by Trace ID (SQL + live BigQuery FinOps/SOC fallback)
  app.get<{ Params: { traceId: string } }>('/api/v1/logs/traces/:traceId', async (req, reply) => {
    const trace = await services.repo.getTraceById(req.params.traceId);
    if (trace) {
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

  // Deduplicated Budget Threshold Alerts (SQL + live Redis Gateway alerts)
  app.get('/api/v1/logs/alerts', async (req, reply) => {
    const query = parseOrReply(AlertsQuerySchema, req.query, reply);
    if (!query) return;
    return listMergedBudgetAlerts(services, query);
  });

  // Acknowledge a Budget Alert (persists in SQL and/or Redis `agy:alerts:acked`)
  app.post<{ Params: { alertId: string } }>(
    '/api/v1/logs/alerts/:alertId/ack',
    async (req, reply) => {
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
}
