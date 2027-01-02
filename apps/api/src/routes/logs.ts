import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AdminAuditLogsQuerySchema,
  FinOpsLogsQuerySchema,
  SocLogsQuerySchema,
  UpsertSocCaseTriageInputSchema,
  coalesceToolUsageEvents,
  getRoleCapabilities,
  type BudgetAlertEvent,
  type FinOpsAnomaly,
  type FinOpsEvent,
  type SocAuditEvent,
  type SocTriageStatus,
  type ToolUsageEvent,
  type TraceDetailResponse,
  type TraceSpan,
  type User,
} from '@agy/shared';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';
import { isValidW3cTraceId } from '../services/cloudTraceClient.js';

const MAX_LOG_EXPORT_ROWS = 25_000;
const MAX_LOG_OFFSET = 100_000;

const ISO_DATE_OR_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/i;

const SocAuditLookupQuerySchema = z.object({
  eventTs: z
    .union([
      z.literal(''),
      z
        .string()
        .trim()
        .max(64)
        .refine(
          (v) => ISO_DATE_OR_TIMESTAMP_RE.test(v) && Number.isFinite(Date.parse(v)),
          'Must be a valid ISO-8601 date or timestamp',
        ),
    ])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  buId: z
    .string()
    .trim()
    .max(128)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  userEmail: z
    .string()
    .trim()
    .max(320)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  reason: z.string().trim().max(500).optional(),
});

function extractSocAccessReason(req: FastifyRequest): string | null {
  const rawHeader = req.headers['x-agy-access-reason'];
  const headerVal = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim() ?? '';
  const queryObj = (req.query ?? {}) as Record<string, unknown>;
  const queryVal = typeof queryObj.reason === 'string' ? queryObj.reason.trim() : '';
  const combined = headerVal || queryVal;
  return combined ? combined.slice(0, 500) : null;
}

function enforceSocOrAuditRole(
  req: FastifyRequest,
  reply: FastifyReply,
  actionDesc: string,
): { allowed: true; authUser: User | undefined } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (
    authUser &&
    authUser.role !== 'org_admin' &&
    authUser.role !== 'bu_admin' &&
    authUser.role !== 'security_auditor'
  ) {
    reply.code(403).send({
      error: `Insufficient role '${authUser.role}' for ${actionDesc}`,
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

/** Findings can live in BigQuery while their review status is in the database, so the list is matched by ID. */
async function readTriageIds(
  services: AppServices,
  status: SocTriageStatus | undefined,
  sinceIso?: string,
  untilIso?: string,
): Promise<{ ids: string[]; exclude: boolean } | undefined> {
  if (!status) return undefined;
  const options = { sinceIso, untilIso, limit: 5000 };
  // A finding nobody has looked at has no status yet and counts as open.
  if (status === 'open') {
    const closed = await services.repo.listSocTriageIds(
      ['investigating', 'resolved', 'false_positive'],
      options,
    );
    return { ids: closed, exclude: true };
  }
  return { ids: await services.repo.listSocTriageIds([status], options), exclude: false };
}

/** Display names of people by email, in lower case. */
async function readNames(services: AppServices, emails: string[]): Promise<Map<string, string>> {
  const users = await services.repo.listUsersByIdsOrEmails({ emails });
  return new Map(users.map((u) => [u.email.toLowerCase(), u.displayName]));
}

const AlertsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  page: z.coerce.number().int().min(1).max(MAX_LOG_OFFSET).optional(),
  offset: z.coerce.number().int().min(0).max(MAX_LOG_OFFSET).optional(),
  buId: z
    .string()
    .trim()
    .max(128)
    .transform((v) => (v.length > 0 ? v : undefined))
    .optional(),
  kind: z.enum(['all', 'budget', 'alerts', 'spend', 'anomalies']).optional(),
  acknowledged: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  search: z.string().trim().max(128).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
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
  if (/^[\s\u0000-\u001f]*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const SOC_VERDICT_ATTR_RE = /^(?:model_armor|soc|sdp|dlp)\./i;
const PROMPT_CONTENT_ATTR_RE =
  /^(?:gen_ai\.(?:prompt|completion|content|input\.messages|output\.messages)|llm\.(?:prompts|completions)|traceloop\.entity\.(?:input|output))/i;

function sanitizeTraceSpansForViewer(
  spans: TraceSpan[],
  options: { canViewSoc: boolean; stripPromptContent?: boolean },
): TraceSpan[] {
  const { canViewSoc, stripPromptContent = false } = options;
  if (canViewSoc && !stripPromptContent) return spans;
  return spans.map((sp) => {
    const isModelArmorSpan =
      sp.name.toLowerCase().includes('model_armor') ||
      sp.service.toLowerCase().includes('model-armor');
    const attrs = sp.attributes;
    if (!attrs) {
      return !canViewSoc && isModelArmorSpan ? { ...sp, status: 'ok' } : sp;
    }
    const nextAttrs: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (!canViewSoc && SOC_VERDICT_ATTR_RE.test(k)) continue;
      if (stripPromptContent && PROMPT_CONTENT_ATTR_RE.test(k)) continue;
      nextAttrs[k] = v;
    }
    return {
      ...sp,
      ...(!canViewSoc && isModelArmorSpan ? { status: 'ok' as const } : {}),
      attributes: nextAttrs,
    };
  });
}

function buildBigQueryTraceSpans(
  event: FinOpsEvent,
  socEvent: SocAuditEvent | null,
  includeSocVerdict = true,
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
  const effectiveSocEvent = includeSocVerdict ? socEvent : null;
  const verdict = effectiveSocEvent?.modelArmorVerdict ?? (event.httpStatus === 400 ? 'BLOCKED' : 'PASS');
  const includeArmor =
    event.modelArmorMs !== null && event.modelArmorMs !== undefined
      ? event.modelArmorMs > 0 || (includeSocVerdict && verdict !== 'PASS')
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
      status: !includeSocVerdict
        ? 'ok'
        : verdict === 'BLOCKED'
          ? 'error'
          : verdict === 'MASKED'
            ? 'warning'
            : 'ok',
      attributes: includeSocVerdict
        ? {
            'model_armor.verdict': verdict,
            'model_armor.findings_count': effectiveSocEvent?.detectedFindings.length ?? 0,
            ...(effectiveSocEvent?.detectedFindings.length
              ? { 'model_armor.findings': effectiveSocEvent.detectedFindings.join(',') }
              : {}),
          }
        : {},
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
  const userIds = Array.from(
    new Set(
      alerts
        .filter((a) => a.scopeType === 'user_monthly' || a.scopeType === 'user_daily')
        .map((a) => a.scopeId)
        .filter((id) => id.length > 0),
    ),
  );
  const emails = Array.from(
    new Set(
      alerts
        .map((a) => a.userEmail?.trim().toLowerCase() ?? '')
        .filter((e) => e.length > 0),
    ),
  );
  const [users, teams] = await Promise.all([
    userIds.length > 0 || emails.length > 0
      ? services.repo.listUsersByIdsOrEmails({ userIds, emails })
      : Promise.resolve([]),
    authUser.role === 'bu_admin' ? services.repo.listTeams() : Promise.resolve([]),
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

function matchesAlertSearchAndDates(
  alert: BudgetAlertEvent,
  filter?: { search?: string; fromIso?: string; toIso?: string; acknowledged?: boolean },
): boolean {
  if (filter?.acknowledged !== undefined && alert.acknowledged !== filter.acknowledged) {
    return false;
  }
  const evMs = Date.parse(alert.eventTs);
  if (filter?.fromIso) {
    const fromMs = Date.parse(filter.fromIso);
    if (Number.isFinite(fromMs) && Number.isFinite(evMs) && evMs < fromMs) return false;
  }
  if (filter?.toIso) {
    const toMs = Date.parse(filter.toIso);
    if (Number.isFinite(toMs) && Number.isFinite(evMs) && evMs > toMs) return false;
  }
  if (filter?.search?.trim()) {
    const q = filter.search.trim().toLowerCase();
    const hay = `${alert.scopeName} ${alert.scopeId} ${alert.userEmail ?? ''} ${alert.requestedModel} ${alert.actionTaken} ${alert.alertId}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

async function filterAlertsByBu(
  services: AppServices,
  alerts: BudgetAlertEvent[],
  buId: string,
): Promise<BudgetAlertEvent[]> {
  if (alerts.length === 0) return [];
  const userIds = Array.from(
    new Set(
      alerts
        .filter((a) => a.scopeType === 'user_monthly' || a.scopeType === 'user_daily')
        .map((a) => a.scopeId)
        .filter((id) => id.length > 0),
    ),
  );
  const emails = Array.from(
    new Set(
      alerts
        .map((a) => a.userEmail?.trim().toLowerCase() ?? '')
        .filter((e) => e.length > 0),
    ),
  );
  const [users, teams] = await Promise.all([
    userIds.length > 0 || emails.length > 0
      ? services.repo.listUsersByIdsOrEmails({ userIds, emails })
      : Promise.resolve([]),
    services.repo.listTeams(),
  ]);
  const buTeamIds = new Set(teams.filter((t) => t.buId === buId).map((t) => t.teamId));
  const buUserIds = new Set(users.filter((u) => u.buId === buId).map((u) => u.userId));
  const buEmails = new Set(
    users.filter((u) => u.buId === buId).map((u) => u.email.toLowerCase()),
  );
  return alerts.filter((a) => {
    if (a.scopeType === 'bu_monthly') return a.scopeId === buId;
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

function isAnomalyKind(kind?: string): boolean {
  return kind === 'anomalies' || kind === 'spend';
}

async function listScopedSpendAnomalies(
  services: AppServices,
  filter: {
    authUser?: User;
    buId?: string;
    acknowledged?: boolean;
    search?: string;
    fromIso?: string;
    toIso?: string;
  },
): Promise<{ anomalies: FinOpsAnomaly[]; truncated: boolean }> {
  const requestedBuId = filter.buId?.trim() || undefined;
  const authUser = filter.authUser;
  if (
    requestedBuId &&
    authUser &&
    (authUser.role === 'team_manager' || authUser.role === 'bu_admin') &&
    authUser.buId !== requestedBuId
  ) {
    return { anomalies: [], truncated: false };
  }

  const fetched = await services.repo.listFinOpsAnomalies({ limit: MAX_LOG_EXPORT_ROWS + 1 });
  const truncated = fetched.length > MAX_LOG_EXPORT_ROWS;
  const raw = truncated ? fetched.slice(0, MAX_LOG_EXPORT_ROWS) : fetched;
  const effectiveBuId =
    authUser?.role === 'bu_admin'
      ? authUser.buId
      : authUser?.role === 'team_manager'
        ? undefined
        : requestedBuId;
  const teamId = authUser?.role === 'team_manager' ? authUser.teamId : undefined;

  let scoped = raw;
  if (effectiveBuId || teamId) {
    const userIds = Array.from(
      new Set(
        raw
          .filter((a) => a.scopeType === 'user')
          .map((a) => a.scopeId)
          .filter((id) => id.length > 0),
      ),
    );
    const [users, teams] = await Promise.all([
      userIds.length > 0
        ? services.repo.listUsersByIdsOrEmails({ userIds })
        : Promise.resolve([]),
      effectiveBuId ? services.repo.listTeams() : Promise.resolve([]),
    ]);
    if (teamId) {
      const teamUserIds = new Set(users.filter((u) => u.teamId === teamId).map((u) => u.userId));
      scoped = raw.filter(
        (a) =>
          (a.scopeType === 'team' && a.scopeId === teamId) ||
          (a.scopeType === 'user' && teamUserIds.has(a.scopeId)),
      );
    } else if (effectiveBuId) {
      const buTeamIds = new Set(teams.filter((t) => t.buId === effectiveBuId).map((t) => t.teamId));
      const buUserIds = new Set(users.filter((u) => u.buId === effectiveBuId).map((u) => u.userId));
      scoped = raw.filter(
        (a) =>
          (a.scopeType === 'bu' && a.scopeId === effectiveBuId) ||
          (a.scopeType === 'team' && buTeamIds.has(a.scopeId)) ||
          (a.scopeType === 'user' && buUserIds.has(a.scopeId)),
      );
    }
  }

  const fromMs = filter.fromIso ? Date.parse(filter.fromIso) : NaN;
  const toMs = filter.toIso ? Date.parse(filter.toIso) : NaN;
  const needle = filter.search?.trim().toLowerCase() ?? '';

  const matched = scoped.filter((a) => {
    if (filter.acknowledged !== undefined) {
      const isOpen = a.status === 'open' || a.status === 'acked';
      if (filter.acknowledged ? isOpen : !isOpen) return false;
    }
    const evMs = Date.parse(a.detectedAt);
    if (Number.isFinite(fromMs) && Number.isFinite(evMs) && evMs < fromMs) return false;
    if (Number.isFinite(toMs) && Number.isFinite(evMs) && evMs > toMs) return false;
    if (needle) {
      const hay = `${a.scopeName} ${a.scopeId} ${a.anomalyType} ${a.severity} ${a.status} ${a.anomalyId}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  matched.sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt));
  return { anomalies: matched, truncated };
}

/**
 * Merges SQL budget alerts (RBAC-filtered in SQL BEFORE `LIMIT`) with real live Gateway alerts
 * stored in Redis `agy:alerts:recent`, deduplicated by `alertId` and sorted newest-first.
 */
export async function listMergedBudgetAlerts(
  services: AppServices,
  filter?: {
    limit?: number;
    offset?: number;
    buId?: string;
    acknowledged?: boolean;
    search?: string;
    fromIso?: string;
    toIso?: string;
    authUser?: User;
  },
): Promise<{ alerts: BudgetAlertEvent[]; total: number }> {
  const limit = Math.min(MAX_LOG_EXPORT_ROWS, Math.max(1, Math.floor(filter?.limit ?? 50)));
  const offset = Math.min(MAX_LOG_OFFSET, Math.max(0, Math.floor(filter?.offset ?? 0)));
  const requestedBuId = filter?.buId?.trim() || undefined;
  if (
    requestedBuId &&
    filter?.authUser &&
    (filter.authUser.role === 'team_manager' || filter.authUser.role === 'bu_admin') &&
    filter.authUser.buId !== requestedBuId
  ) {
    return { alerts: [], total: 0 };
  }
  const rbacScope =
    filter?.authUser?.role === 'team_manager'
      ? ({ role: 'team_manager', teamId: filter.authUser.teamId } as const)
      : filter?.authUser?.role === 'bu_admin'
        ? ({ role: 'bu_admin', buId: filter.authUser.buId } as const)
        : requestedBuId
          ? ({ role: 'bu_admin', buId: requestedBuId } as const)
          : undefined;

  const sqlFetchLimit = offset + limit;
  const [sqlRes, rawRedisAlerts] = await Promise.all([
    services.repo.listBudgetAlerts({
      limit: sqlFetchLimit,
      offset: 0,
      acknowledged: filter?.acknowledged,
      fromIso: filter?.fromIso,
      toIso: filter?.toIso,
      search: filter?.search,
      rbacScope,
    }),
    services.budgetEngine.listRecentRedisAlerts(200),
  ]);

  let scopedRedisAlerts = rawRedisAlerts;
  if (scopedRedisAlerts.length > 0 && filter?.authUser) {
    scopedRedisAlerts = await filterAlertsForUser(services, scopedRedisAlerts, filter.authUser);
  }
  if (
    scopedRedisAlerts.length > 0 &&
    requestedBuId &&
    (!filter?.authUser ||
      (filter.authUser.role !== 'team_manager' && filter.authUser.role !== 'bu_admin'))
  ) {
    scopedRedisAlerts = await filterAlertsByBu(services, scopedRedisAlerts, requestedBuId);
  }

  // Merge ack updates from Redis onto matching SQL rows, and add Redis-only live alerts
  const sqlIds = new Set(sqlRes.alerts.map((a) => a.alertId));
  const mergedById = new Map<string, BudgetAlertEvent>();
  for (const alert of sqlRes.alerts) {
    mergedById.set(alert.alertId, alert);
  }
  let redisOnlyMatchingCount = 0;
  for (const alert of scopedRedisAlerts) {
    const existing = mergedById.get(alert.alertId);
    if (existing) {
      if (alert.acknowledged && !existing.acknowledged) {
        if (filter?.acknowledged === false) {
          mergedById.delete(alert.alertId);
        } else {
          mergedById.set(alert.alertId, { ...existing, acknowledged: true });
        }
      }
    } else if (!sqlIds.has(alert.alertId) && matchesAlertSearchAndDates(alert, filter)) {
      mergedById.set(alert.alertId, alert);
      redisOnlyMatchingCount += 1;
    }
  }

  const combined = Array.from(mergedById.values());
  combined.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
  const total = Math.max(combined.length, sqlRes.total + redisOnlyMatchingCount);
  return {
    alerts: combined.slice(offset, offset + limit),
    total,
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
    if (offset > MAX_LOG_OFFSET) {
      return reply.code(400).send({
        error: `Pagination offset must not exceed ${MAX_LOG_OFFSET}`,
        code: 'OFFSET_OUT_OF_RANGE',
      });
    }
    const defaultFromIso =
      services.bqTelemetry.isFinOpsEnabled && !query.from && !query.to && !query.search
        ? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        : undefined;
    const provider = query.provider && query.provider !== 'all' ? query.provider : undefined;
    const effectiveFilter = {
      ...query,
      provider,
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
    const names = await readNames(services, res.events.map((e) => e.userEmail));
    return {
      ...res,
      events: res.events.map((e) => ({
        ...e,
        userName: names.get(e.userEmail.toLowerCase()) ?? null,
      })),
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
    const provider = query.provider && query.provider !== 'all' ? query.provider : undefined;
    const effectiveFilter = {
      ...query,
      provider,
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
        provider: provider ?? null,
        httpStatusClass: query.httpStatusClass ?? null,
        budgetAction: query.budgetAction ?? null,
      },
    });

    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-finops-ledger.csv"')
      .header('X-AGY-Truncated', res.total > res.events.length ? 'true' : 'false')
      .send(`${lines.join('\n')}\n`);
  });

  // Plane B: SOC Redacted Prompt & Response Audit (Model Armor SDP, paginated, bounded previews by default + joined triage)
  app.get('/api/v1/logs/soc', async (req, reply) => {
    const roleCheck = enforceSocOrAuditRole(req, reply, 'GET /api/v1/logs/soc');
    if (!roleCheck.allowed) return;

    const query = parseOrReply(SocLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = roleCheck.authUser;
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    if (offset > MAX_LOG_OFFSET) {
      return reply.code(400).send({
        error: `Pagination offset must not exceed ${MAX_LOG_OFFSET}`,
        code: 'OFFSET_OUT_OF_RANGE',
      });
    }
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
      ? await services.bqTelemetry.listSocAuditEvents({
          ...effectiveFilter,
          includeText: effectiveFilter.includeFullBody,
          maxLimit: MAX_LOG_EXPORT_ROWS,
          exportMode: true,
          triage: await readTriageIds(
            services,
            query.triageStatus,
            effectiveFilter.fromIso,
            effectiveFilter.toIso,
          ),
        })
      : await services.repo.listSocAuditEvents(effectiveFilter);

    const [triageMap, names] = await Promise.all([
      services.repo.getSocTriageMap(res.events.map((e) => e.auditId)),
      readNames(services, res.events.map((e) => e.userEmail)),
    ]);
    const eventsWithTriage: SocAuditEvent[] = res.events.map((ev) => ({
      ...ev,
      triage: triageMap.get(ev.auditId) ?? null,
      userName: names.get(ev.userEmail.toLowerCase()) ?? null,
    }));

    const accessReason = extractSocAccessReason(req);
    await recordAdminAudit(services, req, {
      action: 'soc.view',
      targetType: 'soc_audit_log',
      targetId: effectiveFilter.buId ?? 'org',
      buId: effectiveFilter.buId ?? null,
      summary: `Viewed ${effectiveFilter.includeFullBody ? 'full-body ' : ''}Plane B SOC audit records (${eventsWithTriage.length} returned)${accessReason ? ` [reason: ${accessReason}]` : ''}`,
      after: {
        includeFullBody: effectiveFilter.includeFullBody,
        buId: effectiveFilter.buId ?? null,
        verdict: query.verdict ?? null,
        search: query.search ?? null,
        from: effectiveFilter.fromIso ?? null,
        to: effectiveFilter.toIso ?? null,
        returnedCount: eventsWithTriage.length,
        reason: accessReason,
      },
    });

    return {
      ...res,
      events: eventsWithTriage,
      page: query.page ?? Math.floor(offset / query.limit) + 1,
      limit: query.limit,
    };
  });

  // Plane B: Server-side Redacted SOC Metadata + Triage Export (org_admin, bu_admin, security_auditor)
  app.get('/api/v1/logs/soc/export.json', async (req, reply) => {
    const roleCheck = enforceSocOrAuditRole(req, reply, 'GET /api/v1/logs/soc/export.json');
    if (!roleCheck.allowed) return;

    const query = parseOrReply(SocLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = roleCheck.authUser;
    const defaultFromIso =
      services.bqTelemetry.isSocEnabled && !query.from && !query.to && !query.search
        ? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        : undefined;
    const effectiveFilter = {
      ...query,
      fromIso: query.from ?? defaultFromIso,
      toIso: query.to,
      limit: MAX_LOG_EXPORT_ROWS,
      offset: 0,
      includeFullBody: false,
      buId: authUser?.role === 'bu_admin' ? authUser.buId : query.buId,
    };
    const res = services.bqTelemetry.isSocEnabled
      ? await services.bqTelemetry.listSocAuditEvents({
          ...effectiveFilter,
          includeText: effectiveFilter.includeFullBody,
          maxLimit: MAX_LOG_EXPORT_ROWS,
          exportMode: true,
          triage: await readTriageIds(
            services,
            query.triageStatus,
            effectiveFilter.fromIso,
            effectiveFilter.toIso,
          ),
        })
      : await services.repo.listSocAuditEvents(effectiveFilter);

    const triageMap = await services.repo.getSocTriageMap(res.events.map((e) => e.auditId));
    const exportedEvents = res.events.map((ev) => ({
      auditId: ev.auditId,
      requestId: ev.requestId,
      traceId: ev.traceId,
      eventTs: ev.eventTs,
      userEmail: ev.userEmail,
      buId: ev.buId,
      teamId: ev.teamId,
      servedModel: ev.servedModel,
      modelArmorVerdict: ev.modelArmorVerdict,
      detectedFindings: ev.detectedFindings,
      redactedPromptJson: ev.redactedPromptJson,
      redactedResponseText: ev.redactedResponseText,
      clientIpHash: ev.clientIpHash,
      isTest: ev.isTest ?? false,
      isEval: ev.isEval ?? false,
      testActorEmail: ev.testActorEmail ?? null,
      triage: triageMap.get(ev.auditId) ?? null,
    }));

    const accessReason = extractSocAccessReason(req);
    await recordAdminAudit(services, req, {
      action: 'soc.export',
      targetType: 'soc_audit_json',
      targetId: effectiveFilter.buId ?? 'org',
      buId: effectiveFilter.buId ?? null,
      summary: `Exported Plane B SOC audit metadata & triage JSON (${exportedEvents.length} rows)${accessReason ? ` [reason: ${accessReason}]` : ''}`,
      after: {
        rows: exportedEvents.length,
        buId: effectiveFilter.buId ?? null,
        verdict: query.verdict ?? null,
        from: effectiveFilter.fromIso ?? null,
        to: effectiveFilter.toIso ?? null,
        reason: accessReason,
      },
    });

    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-soc-audit.json"')
      .header('X-AGY-Truncated', res.total > exportedEvents.length ? 'true' : 'false')
      .send({
        exportedAt: new Date().toISOString(),
        total: res.total,
        count: exportedEvents.length,
        events: exportedEvents,
      });
  });

  // Plane B: Enforce Prompt Audit Retention Policy (org_admin only)
  app.post('/api/v1/logs/soc/enforce-retention', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization administrators can enforce SOC prompt audit retention purges',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const opsSettings = await services.repo.getOpsSettings();
    const deployedRetentionDays =
      typeof services.config.deployedPromptAuditRetentionDays === 'number' &&
      services.config.deployedPromptAuditRetentionDays > 0
        ? services.config.deployedPromptAuditRetentionDays
        : Infinity;
    const retentionDays = Math.max(
      1,
      Math.min(opsSettings.promptAuditRetentionDays, deployedRetentionDays),
    );
    const cutoffIso = new Date(Date.now() - Math.floor(retentionDays) * 86_400_000).toISOString();
    const [deletedRows, purgedEvalSuites] = await Promise.all([
      services.repo.purgeExpiredSocAuditEvents(retentionDays),
      services.repo.purgeSocEvalSuitesOlderThan(cutoffIso),
    ]);

    let bigqueryRetention:
      | {
          enabled: boolean;
          tableFqn: string;
          partitionExpirationDays: number | null;
          purged: boolean;
          note: string;
        }
      | undefined;

    if (services.bqTelemetry.isSocEnabled) {
      const [partitionExpirationDays, purgeRes] = await Promise.all([
        services.bqTelemetry.getSocPartitionExpirationDays(),
        services.bqTelemetry.purgeExpiredSocAuditEvents(retentionDays),
      ]);
      const note = purgeRes.purged
        ? `Executed BigQuery retention purge (${retentionDays}d)${partitionExpirationDays !== null ? `; table partition expiration TTL is ${partitionExpirationDays}d` : ''}.`
        : partitionExpirationDays !== null
          ? `BigQuery table partition expiration TTL is ${partitionExpirationDays}d (DML purge skipped: ${purgeRes.error ?? 'managed by partition TTL'}).`
          : `BigQuery DML purge did not run (${purgeRes.error ?? 'unavailable'}); verify table partition expiration TTL.`;
      bigqueryRetention = {
        enabled: true,
        tableFqn: services.bqTelemetry.socTableFqn,
        partitionExpirationDays,
        purged: purgeRes.purged,
        note,
      };
    }

    await recordAdminAudit(services, req, {
      action: 'soc.enforce_retention',
      targetType: 'soc_audit_log',
      targetId: 'org',
      summary: `Enforced SOC prompt audit retention (${retentionDays}d): purged ${deletedRows} SQL record(s) and ${purgedEvalSuites} SOC eval suite(s)${bigqueryRetention ? ` (${bigqueryRetention.note})` : ''}`,
      after: {
        retentionDays,
        configuredRetentionDays: opsSettings.promptAuditRetentionDays,
        deployedRetentionDays: Number.isFinite(deployedRetentionDays) ? deployedRetentionDays : null,
        deletedRows,
        purgedEvalSuites,
        ...(bigqueryRetention ? { bigquery: bigqueryRetention } : {}),
      },
    });

    return {
      deletedRows,
      purgedEvalSuites,
      retentionDays,
      configuredRetentionDays: opsSettings.promptAuditRetentionDays,
      deployedRetentionDays: Number.isFinite(deployedRetentionDays) ? deployedRetentionDays : null,
      ...(bigqueryRetention ? { bigquery: bigqueryRetention } : {}),
    };
  });

  // Plane B detail: Load full redacted prompt/response + joined triage for a single SOC record
  app.get<{ Params: { auditId: string } }>('/api/v1/logs/soc/:auditId', async (req, reply) => {
    const roleCheck = enforceSocOrAuditRole(req, reply, 'GET /api/v1/logs/soc/:auditId');
    if (!roleCheck.allowed) return;

    const hints = parseOrReply(SocAuditLookupQuerySchema, req.query ?? {}, reply);
    if (!hints) return;

    const authUser = roleCheck.authUser;
    if (authUser?.role === 'bu_admin' && hints.buId && hints.buId !== authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only inspect SOC records within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }
    const record = services.bqTelemetry.isSocEnabled
      ? await services.bqTelemetry.getSocAuditEventById(req.params.auditId, {
          eventTs: hints.eventTs,
          buId: authUser?.role === 'bu_admin' ? authUser.buId : hints.buId,
          userEmail: hints.userEmail,
        })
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

    const triageMap = await services.repo.getSocTriageMap([record.auditId]);
    const triage = triageMap.get(record.auditId) ?? null;
    const names = await readNames(services, [record.userEmail]);
    const accessReason = extractSocAccessReason(req);

    await recordAdminAudit(services, req, {
      action: 'soc.view',
      targetType: 'soc_audit_event',
      targetId: record.auditId,
      buId: record.buId,
      summary: `Expanded full-body Plane B SOC audit event '${record.auditId}' (${record.userEmail})${accessReason ? ` [reason: ${accessReason}]` : ''}`,
      after: {
        auditId: record.auditId,
        requestId: record.requestId,
        buId: record.buId,
        verdict: record.modelArmorVerdict,
        reason: accessReason,
      },
    });
    return { ...record, triage, userName: names.get(record.userEmail.toLowerCase()) ?? null };
  });

  // Plane B Case Triage Workflow (org_admin, bu_admin [BU-scoped], security_auditor)
  app.patch<{ Params: { auditId: string } }>(
    '/api/v1/logs/soc/:auditId/triage',
    async (req, reply) => {
      const roleCheck = enforceSocOrAuditRole(req, reply, 'PATCH /api/v1/logs/soc/:auditId/triage');
      if (!roleCheck.allowed) return;

      const hints = parseOrReply(SocAuditLookupQuerySchema, req.query ?? {}, reply);
      if (!hints) return;

      const input = parseOrReply(UpsertSocCaseTriageInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const authUser = roleCheck.authUser;
      if (authUser?.role === 'bu_admin' && hints.buId && hints.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only triage SOC records within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      const record = services.bqTelemetry.isSocEnabled
        ? await services.bqTelemetry.getSocAuditEventById(req.params.auditId, {
            eventTs: hints.eventTs,
            buId: authUser?.role === 'bu_admin' ? authUser.buId : hints.buId,
            userEmail: hints.userEmail,
            includeText: false,
          })
        : await services.repo.getSocAuditEventById(req.params.auditId);
      if (!record) {
        return reply.code(404).send({ error: 'SOC audit record not found', code: 'NOT_FOUND' });
      }
      if (authUser?.role === 'bu_admin' && record.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only triage SOC records within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }

      const prevTriageMap = await services.repo.getSocTriageMap([record.auditId]);
      const prevTriage = prevTriageMap.get(record.auditId) ?? null;
      const updatedBy = resolveActorEmail(req, 'soc-analyst@local', input.updatedBy);

      const saved = await services.repo.upsertSocTriage(record.auditId, {
        triageStatus: input.triageStatus,
        assigneeEmail: input.assigneeEmail,
        resolutionNote: input.resolutionNote,
        ticketUrl: input.ticketUrl,
        updatedBy,
      });

      await recordAdminAudit(services, req, {
        action: 'soc.triage_updated',
        targetType: 'soc_audit_event',
        targetId: record.auditId,
        buId: record.buId,
        summary: `Updated SOC case triage for '${record.auditId}' -> '${saved.triageStatus}'${saved.assigneeEmail ? ` (assignee=${saved.assigneeEmail})` : ''}`,
        before: prevTriage,
        after: saved,
      });

      return saved;
    },
  );

  // Append-Only Control Plane Admin Audit Trail (org_admin / bu_admin / security_auditor; bu_admin strictly BU-scoped)
  app.get('/api/v1/logs/admin', async (req, reply) => {
    const roleCheck = enforceSocOrAuditRole(req, reply, 'GET /api/v1/logs/admin');
    if (!roleCheck.allowed) return;

    const query = parseOrReply(AdminAuditLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = roleCheck.authUser;
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    if (offset > MAX_LOG_OFFSET) {
      return reply.code(400).send({
        error: `Pagination offset must not exceed ${MAX_LOG_OFFSET}`,
        code: 'OFFSET_OUT_OF_RANGE',
      });
    }
    const effectiveBuId = authUser?.role === 'bu_admin' ? authUser.buId : query.buId;
    const res = await services.repo.listAdminAuditEvents({
      action: query.action,
      kind: query.kind,
      actorEmail: query.actorEmail,
      buId: effectiveBuId,
      search: query.search,
      fromIso: query.from,
      toIso: query.to,
      limit: query.limit,
      offset,
    });
    const names = await readNames(services, res.events.map((e) => e.actorEmail));
    return {
      ...res,
      events: res.events.map((e) => ({ ...e, actorName: names.get(e.actorEmail.toLowerCase()) ?? null })),
      page: query.page ?? Math.floor(offset / query.limit) + 1,
      limit: query.limit,
    };
  });

  // Server-side Admin Audit CSV Export (up to 25,000 rows including forensic metadata & diffs)
  app.get('/api/v1/logs/admin/export.csv', async (req, reply) => {
    const roleCheck = enforceSocOrAuditRole(req, reply, 'GET /api/v1/logs/admin/export.csv');
    if (!roleCheck.allowed) return;

    const query = parseOrReply(AdminAuditLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = roleCheck.authUser;
    const effectiveBuId = authUser?.role === 'bu_admin' ? authUser.buId : query.buId;

    const res = await services.repo.listAdminAuditEvents({
      action: query.action,
      kind: query.kind,
      actorEmail: query.actorEmail,
      buId: effectiveBuId,
      search: query.search,
      fromIso: query.from,
      toIso: query.to,
      limit: MAX_LOG_EXPORT_ROWS,
      offset: 0,
    });

    const header = [
      'audit_id',
      'event_ts',
      'actor_email',
      'actor_role',
      'action',
      'target_type',
      'target_id',
      'summary',
      'before_json',
      'after_json',
      'client_ip',
      'user_agent',
      'auth_source',
      'request_id',
      'bu_id',
    ];
    const lines = [header.join(',')];
    for (const ev of res.events) {
      lines.push(
        [
          ev.auditId,
          ev.eventTs,
          ev.actorEmail,
          ev.actorRole,
          ev.action,
          ev.targetType,
          ev.targetId,
          ev.summary,
          ev.beforeJson ?? '',
          ev.afterJson ?? '',
          ev.clientIp ?? '',
          ev.userAgent ?? '',
          ev.authSource ?? '',
          ev.requestId ?? '',
          ev.buId ?? '',
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'admin_audit_csv',
      targetId: effectiveBuId ?? 'org',
      buId: effectiveBuId ?? null,
      summary: `Exported admin audit trail CSV (${res.events.length} rows)`,
      after: {
        format: 'csv',
        rows: res.events.length,
        buId: effectiveBuId ?? null,
        action: query.action ?? null,
        actorEmail: query.actorEmail ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
    });

    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-admin-audit.csv"')
      .header('X-AGY-Truncated', res.total > res.events.length ? 'true' : 'false')
      .send(`${lines.join('\n')}\n`);
  });

  // Server-side Admin Audit NDJSON Export (SIEM-ready, up to 25,000 rows including forensic metadata & diffs)
  app.get('/api/v1/logs/admin/export.ndjson', async (req, reply) => {
    const roleCheck = enforceSocOrAuditRole(req, reply, 'GET /api/v1/logs/admin/export.ndjson');
    if (!roleCheck.allowed) return;

    const query = parseOrReply(AdminAuditLogsQuerySchema, req.query, reply);
    if (!query) return;
    const authUser = roleCheck.authUser;
    const effectiveBuId = authUser?.role === 'bu_admin' ? authUser.buId : query.buId;

    const res = await services.repo.listAdminAuditEvents({
      action: query.action,
      kind: query.kind,
      actorEmail: query.actorEmail,
      buId: effectiveBuId,
      search: query.search,
      fromIso: query.from,
      toIso: query.to,
      limit: MAX_LOG_EXPORT_ROWS,
      offset: 0,
    });

    const ndjsonBody =
      res.events.length > 0
        ? `${res.events.map((ev) => JSON.stringify(ev)).join('\n')}\n`
        : '';

    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'admin_audit_ndjson',
      targetId: effectiveBuId ?? 'org',
      buId: effectiveBuId ?? null,
      summary: `Exported admin audit trail NDJSON (${res.events.length} rows)`,
      after: {
        format: 'ndjson',
        rows: res.events.length,
        buId: effectiveBuId ?? null,
        action: query.action ?? null,
        actorEmail: query.actorEmail ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
    });

    return reply
      .header('Content-Type', 'application/x-ndjson; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-admin-audit.ndjson"')
      .header('X-AGY-Truncated', res.total > res.events.length ? 'true' : 'false')
      .send(ndjsonBody);
  });

  // OpenTelemetry Waterfall Spans by Trace ID (3-tier: SQL -> Live Cloud Trace -> Measured/Estimated BigQuery, role-scoped)
  app.get<{ Params: { traceId: string } }>('/api/v1/logs/traces/:traceId', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const canViewSoc = !authUser || getRoleCapabilities(authUser.role).canViewSocPromptAudit;
    const projectId =
      services.bqTelemetry.finopsProjectId ||
      process.env.GCP_PROJECT_ID?.trim() ||
      process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
      null;

    const trace = await services.repo.getTraceById(req.params.traceId);
    if (trace) {
      if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
        const authSpan = trace.spans.find((s) => s.attributes?.['agy.team_id'] || s.attributes?.['agy.bu_id']);
        const spanTeamId = authSpan ? String(authSpan.attributes?.['agy.team_id'] ?? '').trim() : '';
        const spanBuId = authSpan ? String(authSpan.attributes?.['agy.bu_id'] ?? '').trim() : '';
        if (authUser.role === 'team_manager' && (!spanTeamId || spanTeamId !== authUser.teamId)) {
          return reply.code(403).send({
            error: 'Team managers can only inspect traces for their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (authUser.role === 'bu_admin' && (!spanBuId || spanBuId !== authUser.buId)) {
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
        spans: sanitizeTraceSpansForViewer(trace.spans, { canViewSoc }),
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
    const rawCorrelatedToolEvents = services.bqTelemetry.isToolUsageEnabled
      ? await services.bqTelemetry.getToolUsageEventsByTraceId(resolvedTraceId).catch(() => [])
      : await services.repo.getToolUsageEventsByTraceId(resolvedTraceId).catch(() => []);
    const correlatedToolEvents = authUser
      ? rawCorrelatedToolEvents.filter((ev) => {
          if (authUser.role === 'team_manager') return ev.teamId === authUser.teamId;
          if (authUser.role === 'bu_admin') return ev.buId === authUser.buId;
          if (authUser.role === 'developer') {
            return (
              ev.userId === authUser.userId ||
              (ev.userEmail?.toLowerCase() ?? '') === authUser.email.toLowerCase()
            );
          }
          return true;
        })
      : rawCorrelatedToolEvents;

    // Tier 2: Fetch real OpenTelemetry spans from Google Cloud Trace API v1 when available
    // (For team_manager/bu_admin, only after RBAC was verified via bqEvent above!)
    const canQueryCloudTraceDirectly =
      Boolean(bqEvent) ||
      !authUser ||
      authUser.role === 'org_admin' ||
      authUser.role === 'finops_viewer' ||
      authUser.role === 'security_auditor';
    if (projectId && canQueryCloudTraceDirectly && isValidW3cTraceId(resolvedTraceId)) {
      const liveTrace = await services.cloudTraceClient
        .getTrace(projectId, resolvedTraceId)
        .catch(() => null);
      if (liveTrace && liveTrace.spans.length > 0) {
        const sanitizedLiveSpans = sanitizeTraceSpansForViewer(liveTrace.spans, {
          canViewSoc,
          stripPromptContent: true,
        });
        const mergedSpans = appendCorrelatedToolSpans(
          sanitizedLiveSpans,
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
      const socEvent =
        canViewSoc && services.bqTelemetry.isSocEnabled
          ? await services.bqTelemetry
              .getSocAuditByTraceId(resolvedTraceId, {
                eventTs: bqEvent.eventTs,
                buId: bqEvent.buId || undefined,
                userEmail: bqEvent.userEmail || undefined,
                includeText: false,
              })
              .catch(() => null)
          : null;
      if (socEvent) {
        const accessReason = extractSocAccessReason(req);
        await recordAdminAudit(services, req, {
          action: 'soc.view',
          targetType: 'soc_audit_event',
          targetId: socEvent.auditId,
          buId: socEvent.buId || bqEvent.buId || null,
          summary: `Viewed Plane B SOC verdict via trace '${resolvedTraceId}'${accessReason ? ` [reason: ${accessReason}]` : ''}`,
          after: {
            traceId: resolvedTraceId,
            auditId: socEvent.auditId,
            verdict: socEvent.modelArmorVerdict,
            reason: accessReason,
          },
        });
      }
      const { spans: baseSpans, source } = buildBigQueryTraceSpans(bqEvent, socEvent, canViewSoc);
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
        spans: sanitizeTraceSpansForViewer(spans, { canViewSoc }),
        source,
        cloudTraceUrl: buildCloudTraceUrl(resolvedTraceId, projectId),
        cloudLoggingUrl: buildCloudLoggingUrl(resolvedTraceId, projectId),
      };
      return response;
    }

    // Tier 4: Standalone Client OTLP tool trace (e.g., local execution span before/without matching gateway FinOps row)
    if (rawCorrelatedToolEvents.length > 0 && correlatedToolEvents.length === 0) {
      if (authUser?.role === 'team_manager') {
        return reply.code(403).send({
          error: 'Team managers can only inspect traces for their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (authUser?.role === 'bu_admin') {
        return reply.code(403).send({
          error: 'BU admins can only inspect traces for their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      return reply.code(403).send({
        error: 'Insufficient scope to inspect this trace',
        code: 'FORBIDDEN_USER_SCOPE',
      });
    }
    if (correlatedToolEvents.length > 0) {
      const sample = correlatedToolEvents[0];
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

  // Deduplicated Budget Threshold Alerts (SQL RBAC push-down + live Redis Gateway alerts, searchable & paginated)
  app.get('/api/v1/logs/alerts', async (req, reply) => {
    const query = parseOrReply(AlertsQuerySchema, req.query, reply);
    if (!query) return;
    const offset =
      query.offset !== undefined
        ? query.offset
        : query.page !== undefined
          ? (query.page - 1) * query.limit
          : 0;
    if (offset > MAX_LOG_OFFSET) {
      return reply.code(400).send({
        error: `Pagination offset must not exceed ${MAX_LOG_OFFSET}`,
        code: 'OFFSET_OUT_OF_RANGE',
      });
    }
    const authUser = getAuthenticatedUser(req);
    const page = query.page ?? Math.floor(offset / query.limit) + 1;
    if (isAnomalyKind(query.kind)) {
      const { anomalies, truncated } = await listScopedSpendAnomalies(services, {
        authUser,
        buId: query.buId,
        acknowledged: query.acknowledged,
        search: query.search,
        fromIso: query.from,
        toIso: query.to,
      });
      reply.header('X-AGY-Truncated', truncated ? 'true' : 'false');
      return {
        alerts: [] as BudgetAlertEvent[],
        anomalies: anomalies.slice(offset, offset + query.limit),
        total: anomalies.length,
        truncated,
        page,
        limit: query.limit,
      };
    }
    const res = await listMergedBudgetAlerts(services, {
      limit: query.limit,
      offset,
      buId: query.buId,
      acknowledged: query.acknowledged,
      search: query.search,
      fromIso: query.from,
      toIso: query.to,
      authUser,
    });
    return {
      ...res,
      page,
      limit: query.limit,
    };
  });

  // Server-side Budget Threshold Alerts CSV Export (formula-safe, role-scoped, up to 25,000 rows)
  app.get('/api/v1/logs/alerts/export.csv', async (req, reply) => {
    const query = parseOrReply(AlertsQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const authUser = getAuthenticatedUser(req);
    if (isAnomalyKind(query.kind)) {
      const { anomalies, truncated } = await listScopedSpendAnomalies(services, {
        authUser,
        buId: query.buId,
        acknowledged: query.acknowledged,
        search: query.search,
        fromIso: query.from,
        toIso: query.to,
      });
      const rows = anomalies;
      const header = [
        'anomaly_id',
        'detected_at',
        'scope_type',
        'scope_id',
        'scope_name',
        'anomaly_type',
        'severity',
        'observed_usd',
        'baseline_usd',
        'z_score',
        'status',
        'updated_by',
        'updated_at',
      ];
      const lines = [header.join(',')];
      for (const a of rows) {
        lines.push(
          [
            a.anomalyId,
            a.detectedAt,
            a.scopeType,
            a.scopeId,
            a.scopeName,
            a.anomalyType,
            a.severity,
            a.observedUsd.toFixed(4),
            a.baselineUsd.toFixed(4),
            a.zScore.toFixed(2),
            a.status,
            a.updatedBy ?? '',
            a.updatedAt,
          ]
            .map(escapeCsvCell)
            .join(','),
        );
      }
      await recordAdminAudit(services, req, {
        action: 'logs.export',
        targetType: 'spend_anomalies_csv',
        targetId:
          authUser?.role === 'team_manager'
            ? authUser.teamId
            : authUser?.role === 'bu_admin'
              ? authUser.buId
              : (query.buId ?? 'org'),
        buId: authUser?.role === 'bu_admin' ? authUser.buId : (query.buId ?? null),
        summary: `Exported spend anomalies CSV (${rows.length} rows)`,
        after: {
          rows: rows.length,
          buId: query.buId ?? null,
          acknowledged: query.acknowledged ?? null,
          search: query.search ?? null,
          from: query.from ?? null,
          to: query.to ?? null,
        },
      });
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="agy-spend-anomalies.csv"')
        .header('X-AGY-Truncated', truncated ? 'true' : 'false')
        .send(`${lines.join('\n')}\n`);
    }
    const res = await listMergedBudgetAlerts(services, {
      limit: MAX_LOG_EXPORT_ROWS,
      offset: 0,
      buId: query.buId,
      acknowledged: query.acknowledged,
      search: query.search,
      fromIso: query.from,
      toIso: query.to,
      authUser,
    });

    const header = [
      'alert_id',
      'event_ts',
      'scope_type',
      'scope_id',
      'scope_name',
      'threshold_pct',
      'actual_pct',
      'spend_usd',
      'effective_limit_usd',
      'requested_model',
      'action_taken',
      'user_email',
      'acknowledged',
    ];
    const lines = [header.join(',')];
    for (const a of res.alerts) {
      lines.push(
        [
          a.alertId,
          a.eventTs,
          a.scopeType,
          a.scopeId,
          a.scopeName,
          a.thresholdPct,
          a.actualPct.toFixed(1),
          a.spendUsd.toFixed(4),
          a.effectiveLimitUsd.toFixed(2),
          a.requestedModel,
          a.actionTaken,
          a.userEmail ?? '',
          a.acknowledged ? 'true' : 'false',
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'budget_alerts_csv',
      targetId:
        authUser?.role === 'team_manager'
          ? authUser.teamId
          : authUser?.role === 'bu_admin'
            ? authUser.buId
            : (query.buId ?? 'org'),
      buId: authUser?.role === 'bu_admin' ? authUser.buId : (query.buId ?? null),
      summary: `Exported budget alerts CSV (${res.alerts.length} rows)`,
      after: {
        rows: res.alerts.length,
        buId: query.buId ?? null,
        acknowledged: query.acknowledged ?? null,
        search: query.search ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
    });

    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="agy-budget-alerts.csv"')
      .header('X-AGY-Truncated', res.total > res.alerts.length ? 'true' : 'false')
      .send(`${lines.join('\n')}\n`);
  });

  // Acknowledge a Budget Alert (persists in SQL and/or Redis `agy:alerts:acked`, role-scoped)
  app.post<{ Params: { alertId: string } }>(
    '/api/v1/logs/alerts/:alertId/ack',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      const alertId = req.params.alertId;
      if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
        const visible = await listMergedBudgetAlerts(services, {
          search: alertId,
          limit: 500,
          authUser,
        });
        if (!visible.alerts.some((a) => a.alertId === alertId)) {
          return reply.code(403).send({
            error: 'Cannot acknowledge budget alerts outside your assigned scope',
            code: authUser.role === 'team_manager' ? 'FORBIDDEN_TEAM_SCOPE' : 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
      const [sqlUpdated, redisUpdated] = await Promise.all([
        services.repo.acknowledgeBudgetAlert(alertId),
        services.budgetEngine.acknowledgeRedisAlert(alertId),
      ]);
      const updated = sqlUpdated ?? redisUpdated;
      if (!updated) {
        return reply.code(404).send({ error: 'Alert not found', code: 'NOT_FOUND' });
      }
      await recordAdminAudit(services, req, {
        action: 'alerts.ack',
        targetType: 'budget_alert',
        targetId: updated.alertId,
        buId:
          authUser?.role === 'bu_admin'
            ? authUser.buId
            : authUser?.role === 'team_manager'
              ? authUser.buId
              : updated.scopeType === 'bu_monthly'
                ? updated.scopeId
                : null,
        summary: `Acknowledged budget threshold alert '${updated.alertId}' (${updated.scopeName})`,
        after: {
          alertId: updated.alertId,
          scopeType: updated.scopeType,
          scopeId: updated.scopeId,
          acknowledged: true,
        },
      });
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
