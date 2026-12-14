import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  FinOpsLogsQuerySchema,
  SocLogsQuerySchema,
  type TraceDetailResponse,
} from '@agy/shared';
import { parseOrReply, type AppServices } from './context.js';

const AlertsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  acknowledged: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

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

  // OpenTelemetry Waterfall Spans by Trace ID
  app.get<{ Params: { traceId: string } }>('/api/v1/logs/traces/:traceId', async (req, reply) => {
    const trace = await services.repo.getTraceById(req.params.traceId);
    if (!trace) {
      return reply.code(404).send({ error: 'Trace not found', code: 'TRACE_NOT_FOUND' });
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
    };
    return response;
  });

  // Deduplicated Budget Threshold Alerts
  app.get('/api/v1/logs/alerts', async (req, reply) => {
    const query = parseOrReply(AlertsQuerySchema, req.query, reply);
    if (!query) return;
    return services.repo.listBudgetAlerts(query);
  });

  // Acknowledge a Budget Alert
  app.post<{ Params: { alertId: string } }>(
    '/api/v1/logs/alerts/:alertId/ack',
    async (req, reply) => {
      const updated = await services.repo.acknowledgeBudgetAlert(req.params.alertId);
      if (!updated) {
        return reply.code(404).send({ error: 'Alert not found', code: 'NOT_FOUND' });
      }
      return updated;
    },
  );
}
