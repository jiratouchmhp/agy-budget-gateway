import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  FinOpsAnomaliesQuerySchema,
  UpdateFinOpsAnomalyStatusInputSchema,
  type AlertActionTaken,
  type BudgetAlertEvent,
  type EnforcementScope,
  type FinOpsAnomaly,
  type FinOpsAnomalySeverity,
  type ScopeType,
  type User,
} from '@agy/shared';
import {
  dispatchAnomalyAlertNotification,
  dispatchBudgetAlertNotification,
} from '../services/alertDispatcher.js';
import { evaluateAndPersistSeasonalAnomalies } from '../services/anomalyDetector.js';
import { timingSafeEqualStrings } from '../services/brokerCrypto.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  resolveAllowlistedServiceAccountUser,
  type AppServices,
} from './context.js';

const PubSubPushEnvelopeSchema = z.object({
  message: z.object({
    data: z.string().min(1),
    messageId: z.string().optional(),
    publishTime: z.string().optional(),
    attributes: z.record(z.string(), z.string()).optional(),
  }),
  subscription: z.string().optional(),
});

const AnomaliesRouteQuerySchema = FinOpsAnomaliesQuerySchema.extend({
  evaluate: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .optional()
    .default(false),
  minUsd: z.coerce.number().min(0).max(1_000_000).optional(),
  zThreshold: z.coerce.number().min(0.5).max(100).optional(),
});

function extractBearer(req: FastifyRequest): string {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : '';
}

function extractInternalHeaderToken(req: FastifyRequest): string {
  const rawHeader = req.headers['x-agy-internal-token'] ?? req.headers['x-pubsub-token'];
  const headerVal = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim() ?? '';
  if (headerVal) return headerVal;
  const query = (req.query ?? {}) as Record<string, unknown>;
  return typeof query.token === 'string' ? query.token.trim() : '';
}

async function authenticateAlertIngestRequest(
  req: FastifyRequest,
  services: AppServices,
): Promise<{ ok: true; principal: string } | { ok: false; statusCode: number; code: string; error: string }> {
  const configuredInternalTokens = [
    process.env.ALERT_INGEST_TOKEN?.trim() ?? '',
    process.env.PUBSUB_PUSH_TOKEN?.trim() ?? '',
  ].filter(Boolean);
  const configuredPushSaEmail = (
    process.env.PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL ?? ''
  )
    .trim()
    .toLowerCase();

  const bearerToken = extractBearer(req);
  const headerOrQueryToken = extractInternalHeaderToken(req);

  // 1. Internal shared token verification (constant-time)
  if (configuredInternalTokens.length > 0) {
    const candidate = headerOrQueryToken || bearerToken;
    if (
      candidate &&
      configuredInternalTokens.some((expected) => timingSafeEqualStrings(candidate, expected))
    ) {
      return { ok: true, principal: 'internal_token' };
    }
  }

  // 2. GCP OIDC push service account JWT verification
  if (bearerToken && bearerToken.split('.').length === 3) {
    try {
      const idpConfig = await services.repo.getIdpConfig();
      const claims = await services.idpAdapter.verifyOidcToken(bearerToken, idpConfig);
      const emailLower = (claims.email ?? '').trim().toLowerCase();
      const allowlistedSa = resolveAllowlistedServiceAccountUser(services, {
        email: claims.email,
        subject: claims.subject,
        provider: claims.provider,
        displayName: claims.displayName,
      });
      const matchesExplicitPushSa =
        Boolean(configuredPushSaEmail) && emailLower === configuredPushSaEmail;

      if (allowlistedSa || matchesExplicitPushSa) {
        return { ok: true, principal: emailLower || claims.subject };
      }
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_PUBSUB_SA',
        error: 'OIDC caller is not an allowlisted Pub/Sub push service account',
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 401,
        code: 'INVALID_OIDC_TOKEN',
        error: err instanceof Error ? err.message : 'Invalid Pub/Sub OIDC bearer token',
      };
    }
  }

  // 3. Reject if an explicit invalid credential was presented
  if (bearerToken || headerOrQueryToken) {
    return {
      ok: false,
      statusCode: 401,
      code: 'UNAUTHORIZED_ALERT_INGEST',
      error: 'Invalid alert ingestion authentication token',
    };
  }

  // 4. Require credentials whenever ingest auth is configured or outside local dev_open
  const requiresAuth =
    configuredInternalTokens.length > 0 ||
    Boolean(configuredPushSaEmail) ||
    services.config.oidcEnforce ||
    services.config.authMode !== 'dev_open';

  if (requiresAuth) {
    return {
      ok: false,
      statusCode: 401,
      code: 'UNAUTHORIZED_ALERT_INGEST',
      error: 'Pub/Sub OIDC bearer token or internal alert ingestion token is required',
    };
  }

  return { ok: true, principal: 'dev_open' };
}

function asNumber(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function asString(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val.trim() : fallback;
}

function normalizeEnforcementScope(raw: string): EnforcementScope {
  switch (raw) {
    case 'user_daily':
    case 'user_monthly':
    case 'team_monthly':
    case 'bu_monthly':
    case 'org_monthly':
      return raw;
    case 'hourly_runaway':
      return 'user_daily';
    default:
      return 'user_monthly';
  }
}

function normalizeScopeType(raw: string): ScopeType {
  if (raw === 'org' || raw === 'bu' || raw === 'team' || raw === 'user') {
    return raw;
  }
  if (raw.startsWith('org')) return 'org';
  if (raw.startsWith('bu')) return 'bu';
  if (raw.startsWith('team')) return 'team';
  return 'user';
}

function normalizeActionTaken(raw: string): AlertActionTaken {
  const upper = raw.toUpperCase();
  if (upper === 'BLOCK' || upper === 'DOWNGRADE' || upper === 'NOTIFY') {
    return upper;
  }
  return 'NOTIFY';
}

function resolveScopeIdFromHierarchy(
  enforcementScope: EnforcementScope,
  hierarchy: Record<string, unknown>,
  explicitScopeId: string,
): string {
  if (explicitScopeId) return explicitScopeId;
  switch (enforcementScope) {
    case 'org_monthly':
      return asString(hierarchy.org_id) || 'org-default';
    case 'bu_monthly':
      return asString(hierarchy.bu_id) || 'bu-unassigned';
    case 'team_monthly':
      return asString(hierarchy.team_id) || 'team-unassigned';
    case 'user_daily':
    case 'user_monthly':
      return asString(hierarchy.user_id) || asString(hierarchy.user_email) || 'unknown-user';
  }
}

async function filterAnomaliesForScope(
  services: AppServices,
  anomalies: FinOpsAnomaly[],
  scopeType: ScopeType,
  scopeId: string,
): Promise<FinOpsAnomaly[]> {
  if (scopeType === 'user') {
    return anomalies.filter((a) => a.scopeType === 'user' && a.scopeId === scopeId);
  }

  if (scopeType === 'team') {
    const users = await services.repo.listUsers();
    const teamUserIds = new Set(
      users.filter((u) => u.teamId === scopeId).map((u) => u.userId),
    );
    return anomalies.filter((a) => {
      if (a.scopeType === 'team') return a.scopeId === scopeId;
      if (a.scopeType === 'user') return teamUserIds.has(a.scopeId);
      return false;
    });
  }

  if (scopeType === 'bu') {
    const [teams, users] = await Promise.all([
      services.repo.listTeams(scopeId),
      services.repo.listUsers(),
    ]);
    const buTeamIds = new Set(teams.map((t) => t.teamId));
    const buUserIds = new Set(users.filter((u) => u.buId === scopeId).map((u) => u.userId));
    return anomalies.filter((a) => {
      if (a.scopeType === 'bu') return a.scopeId === scopeId;
      if (a.scopeType === 'team') return buTeamIds.has(a.scopeId);
      if (a.scopeType === 'user') return buUserIds.has(a.scopeId);
      return false;
    });
  }

  // scopeType === 'org': include org-level and all descendant BU, team, and user anomalies
  const [bus, teams, users] = await Promise.all([
    services.repo.listBusinessUnits(scopeId),
    services.repo.listTeams(),
    services.repo.listUsers(),
  ]);
  const orgBuIds = new Set(bus.map((b) => b.buId));
  const orgTeamIds = new Set(teams.filter((t) => orgBuIds.has(t.buId)).map((t) => t.teamId));
  const orgUserIds = new Set(users.filter((u) => u.orgId === scopeId).map((u) => u.userId));
  return anomalies.filter((a) => {
    if (a.scopeType === 'org') return a.scopeId === scopeId;
    if (a.scopeType === 'bu') return orgBuIds.has(a.scopeId);
    if (a.scopeType === 'team') return orgTeamIds.has(a.scopeId);
    if (a.scopeType === 'user') return orgUserIds.has(a.scopeId);
    return false;
  });
}

async function filterAnomaliesForUser(
  services: AppServices,
  anomalies: FinOpsAnomaly[],
  authUser?: User,
): Promise<FinOpsAnomaly[]> {
  if (!authUser || (authUser.role !== 'bu_admin' && authUser.role !== 'team_manager')) {
    return anomalies;
  }
  const [users, teams] = await Promise.all([
    services.repo.listUsers(),
    services.repo.listTeams(),
  ]);

  if (authUser.role === 'team_manager') {
    const teamUserIds = new Set(
      users.filter((u) => u.teamId === authUser.teamId).map((u) => u.userId),
    );
    return anomalies.filter((a) => {
      if (a.scopeType === 'team') return a.scopeId === authUser.teamId;
      if (a.scopeType === 'user') return teamUserIds.has(a.scopeId);
      return false;
    });
  }

  // bu_admin
  const buTeamIds = new Set(
    teams.filter((t) => t.buId === authUser.buId).map((t) => t.teamId),
  );
  const buUserIds = new Set(
    users.filter((u) => u.buId === authUser.buId).map((u) => u.userId),
  );
  return anomalies.filter((a) => {
    if (a.scopeType === 'bu') return a.scopeId === authUser.buId;
    if (a.scopeType === 'team') return buTeamIds.has(a.scopeId);
    if (a.scopeType === 'user') return buUserIds.has(a.scopeId);
    return false;
  });
}

async function isAnomalyInBuScope(
  services: AppServices,
  anomaly: FinOpsAnomaly,
  buId: string,
): Promise<boolean> {
  if (anomaly.scopeType === 'org') return false;
  if (anomaly.scopeType === 'bu') return anomaly.scopeId === buId;
  if (anomaly.scopeType === 'team') {
    const team = await services.repo.getTeam(anomaly.scopeId);
    return team?.buId === buId;
  }
  const user = await services.repo.getUser(anomaly.scopeId);
  return user?.buId === buId;
}

export function registerAlertRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Cloud Pub/Sub Push Consumer for Gateway Budget & Hourly Runaway Alerts
  // -------------------------------------------------------------------------
  app.post('/api/v1/internal/alerts/ingest', async (req, reply) => {
    const auth = await authenticateAlertIngestRequest(req, services);
    if (!auth.ok) {
      return reply.code(auth.statusCode).send({ error: auth.error, code: auth.code });
    }

    const envelope = parseOrReply(PubSubPushEnvelopeSchema, req.body, reply);
    if (!envelope) return;

    let payload: Record<string, unknown>;
    try {
      const decodedText = Buffer.from(envelope.message.data, 'base64').toString('utf8');
      const parsed = JSON.parse(decodedText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Decoded Pub/Sub data must be a JSON object');
      }
      payload = parsed as Record<string, unknown>;
    } catch (err) {
      return reply.code(400).send({
        error: `Invalid Pub/Sub message.data payload: ${err instanceof Error ? err.message : 'decode failed'}`,
        code: 'INVALID_PUBSUB_PAYLOAD',
      });
    }

    const rawType = asString(payload.type || payload.alertType).toLowerCase();
    const rawEventType = asString(payload.event_type || payload.eventType).toUpperCase();
    const rawScope = asString(payload.scope || payload.scopeType);
    const isHourlyRunaway =
      rawType === 'hourly_runaway' ||
      rawEventType === 'HOURLY_RUNAWAY_BURST' ||
      rawScope === 'hourly_runaway';

    const hierarchy =
      payload.hierarchy && typeof payload.hierarchy === 'object' && !Array.isArray(payload.hierarchy)
        ? (payload.hierarchy as Record<string, unknown>)
        : {};

    const eventTs =
      asString(payload.timestamp || payload.eventTs || envelope.message.publishTime) ||
      new Date().toISOString();
    const enforcementScope = normalizeEnforcementScope(rawScope);
    const scopeId = resolveScopeIdFromHierarchy(
      enforcementScope,
      hierarchy,
      asString(payload.scopeId || payload.scope_id),
    );
    const userEmail =
      asString(payload.userEmail || payload.user_email || hierarchy.user_email) || null;
    const hourBucket =
      asString(payload.hourBucket || payload.hour_bucket) ||
      eventTs.replace(/[-:TZ]/g, '').slice(0, 10);

    const spendUsd = Number(
      asNumber(
        payload.spendUsd ?? payload.hourly_spend_usd ?? payload.observedUsd ?? payload.observed_usd,
        0,
      ).toFixed(4),
    );
    const effectiveLimitUsd = Number(
      asNumber(
        payload.effectiveLimitUsd ??
          payload.runaway_threshold_usd ??
          payload.baselineUsd ??
          payload.baseline_usd,
        0,
      ).toFixed(4),
    );
    const thresholdPct = Math.max(
      1,
      Math.round(asNumber(payload.thresholdPct ?? payload.threshold_pct, 100)),
    );
    const computedActualPct =
      effectiveLimitUsd > 0 ? Number(((spendUsd * 100) / effectiveLimitUsd).toFixed(1)) : thresholdPct;
    const actualPct = Number(
      asNumber(payload.actualPct ?? payload.actual_pct, computedActualPct).toFixed(1),
    );
    const requestedModel =
      asString(payload.requestedModel || payload.requested_model || payload.servedModel) || 'unknown';
    const actionTaken = normalizeActionTaken(asString(payload.actionTaken || payload.action_taken, 'NOTIFY'));

    const scopeName =
      asString(payload.scopeName || payload.scope_name) ||
      (isHourlyRunaway
        ? `${userEmail ?? scopeId} (Hourly Runaway ${hourBucket}Z)`
        : userEmail ?? scopeId);

    const periodTag = isHourlyRunaway
      ? `hr:${hourBucket}`
      : enforcementScope === 'user_daily'
        ? eventTs.slice(0, 10)
        : eventTs.slice(0, 7);
    const explicitDedupKey = asString(payload.dedupKey || payload.dedup_key);
    const dedupKey =
      explicitDedupKey ||
      `pubsub:${isHourlyRunaway ? 'hourly_runaway' : enforcementScope}:${scopeId}:${periodTag}:${thresholdPct}`;

    const alertId =
      asString(payload.alertId) ||
      `alt-ps-${crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 12)}`;

    const alertRecord: BudgetAlertEvent = {
      alertId,
      eventTs,
      scopeType: enforcementScope,
      scopeId,
      scopeName,
      thresholdPct,
      actualPct,
      spendUsd,
      effectiveLimitUsd,
      requestedModel,
      actionTaken,
      userEmail,
      acknowledged: false,
    };

    const insertedAlert = await services.repo.recordBudgetAlertIfNew(dedupKey, alertRecord);

    let anomaly: FinOpsAnomaly | null = null;
    let anomalyIsNew = false;

    if (isHourlyRunaway) {
      const anomalyScopeType = normalizeScopeType(
        asString(payload.anomalyScopeType || (rawScope !== 'hourly_runaway' ? rawScope : 'user')),
      );
      const safeScopeId = scopeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      const anomalyId =
        asString(payload.anomalyId) ||
        `anm-runaway-${anomalyScopeType}-${safeScopeId}-${hourBucket}`;

      const existing = await services.repo.listFinOpsAnomalies({
        anomalyType: 'hourly_runaway',
        scopeType: anomalyScopeType,
        scopeId,
        limit: 100,
      });
      anomalyIsNew = !existing.some((a) => a.anomalyId === anomalyId);

      const ratio = effectiveLimitUsd > 0 ? spendUsd / effectiveLimitUsd : 1;
      const rawSeverity = asString(payload.severity).toLowerCase();
      const severity: FinOpsAnomalySeverity =
        rawSeverity === 'critical' || rawSeverity === 'warning'
          ? rawSeverity
          : ratio >= 2
            ? 'critical'
            : 'warning';
      const zScore = Number(
        asNumber(payload.zScore ?? payload.z_score, Number(ratio.toFixed(2))).toFixed(2),
      );

      anomaly = await services.repo.upsertFinOpsAnomaly({
        anomalyId,
        scopeType: anomalyScopeType,
        scopeId,
        scopeName,
        anomalyType: 'hourly_runaway',
        severity,
        observedUsd: spendUsd,
        baselineUsd: effectiveLimitUsd,
        zScore,
        detailJson: JSON.stringify({
          hourBucket,
          userEmail,
          requestedModel,
          messageId: envelope.message.messageId ?? null,
          eventType: rawEventType || 'HOURLY_RUNAWAY_BURST',
          hierarchy,
        }),
        detectedAt: eventTs,
      });
    }

    const emailRecipients = Array.isArray(payload.alertEmailRecipients)
      ? payload.alertEmailRecipients.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : undefined;

    let dispatchResult = null;
    if (insertedAlert || anomalyIsNew) {
      dispatchResult = anomaly
        ? await dispatchAnomalyAlertNotification(services, anomaly, {
            log: req.log,
            emailRecipients,
          })
        : await dispatchBudgetAlertNotification(services, insertedAlert ?? alertRecord, {
            log: req.log,
            emailRecipients,
          });
    }

    return reply.code(200).send({
      ok: true,
      principal: auth.principal,
      deduplicated: !insertedAlert && !anomalyIsNew,
      alert: insertedAlert ?? alertRecord,
      anomaly,
      dispatch: dispatchResult,
    });
  });

  // -------------------------------------------------------------------------
  // List Persisted FinOps Spend Anomalies (with optional ?evaluate=true sweep)
  // -------------------------------------------------------------------------
  app.get('/api/v1/analytics/anomalies', async (req, reply) => {
    const query = parseOrReply(AnomaliesRouteQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    let newlyDetectedCount = 0;

    if (query.evaluate) {
      const sweep = await evaluateAndPersistSeasonalAnomalies(services, {
        minUsd: query.minUsd,
        zThreshold: query.zThreshold,
        log: req.log,
      });
      newlyDetectedCount = sweep.newlyPersistedCount;
    }

    const hierarchicalScopeFilter = Boolean(query.scopeType && query.scopeId);
    const needsPostFiltering =
      hierarchicalScopeFilter ||
      Boolean(authUser && (authUser.role === 'bu_admin' || authUser.role === 'team_manager'));

    const rawList = await services.repo.listFinOpsAnomalies({
      status: query.status,
      severity: query.severity,
      scopeType: hierarchicalScopeFilter ? undefined : query.scopeType,
      scopeId: hierarchicalScopeFilter ? undefined : query.scopeId,
      anomalyType: query.anomalyType,
      limit: needsPostFiltering ? 500 : query.limit,
      offset: needsPostFiltering ? 0 : query.offset,
    });

    const scopeFiltered =
      hierarchicalScopeFilter && query.scopeType && query.scopeId
        ? await filterAnomaliesForScope(services, rawList, query.scopeType, query.scopeId)
        : rawList;
    const scoped = await filterAnomaliesForUser(services, scopeFiltered, authUser);
    const paged = needsPostFiltering
      ? scoped.slice(query.offset, query.offset + query.limit)
      : scoped;

    return {
      anomalies: paged,
      total: scoped.length,
      evaluated: Boolean(query.evaluate),
      newlyDetectedCount,
    };
  });

  // -------------------------------------------------------------------------
  // Triage a FinOps Spend Anomaly (org_admin, bu_admin, security_auditor)
  // -------------------------------------------------------------------------
  app.patch<{ Params: { anomalyId: string } }>(
    '/api/v1/analytics/anomalies/:anomalyId',
    async (req, reply) => {
      const input = parseOrReply(UpdateFinOpsAnomalyStatusInputSchema, req.body, reply);
      if (!input) return;

      const authUser = getAuthenticatedUser(req);
      if (
        authUser &&
        authUser.role !== 'org_admin' &&
        authUser.role !== 'bu_admin' &&
        authUser.role !== 'security_auditor'
      ) {
        return reply.code(403).send({
          error: 'Only org_admin, bu_admin, or security_auditor can triage FinOps anomalies',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const existingList = await services.repo.listFinOpsAnomalies({ limit: 500 });
      const existing = existingList.find((a) => a.anomalyId === req.params.anomalyId);
      if (!existing) {
        return reply.code(404).send({
          error: 'FinOps anomaly not found',
          code: 'NOT_FOUND',
        });
      }

      if (authUser?.role === 'bu_admin') {
        const inScope = await isAnomalyInBuScope(services, existing, authUser.buId);
        if (!inScope) {
          return reply.code(403).send({
            error: 'BU admins can only triage anomalies within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin@enterprise.local', input.updatedBy);
      const updated = await services.repo.updateFinOpsAnomalyStatus(
        req.params.anomalyId,
        input.status,
        actorEmail,
      );
      if (!updated) {
        return reply.code(404).send({ error: 'FinOps anomaly not found', code: 'NOT_FOUND' });
      }

      await recordAdminAudit(services, req, {
        action: 'finops_anomaly.triage',
        targetType: 'finops_anomaly',
        targetId: updated.anomalyId,
        summary: `Updated FinOps anomaly '${updated.anomalyId}' (${updated.scopeType}:${updated.scopeId}) status from '${existing.status}' to '${updated.status}'`,
        before: { status: existing.status, updatedBy: existing.updatedBy },
        after: { status: updated.status, updatedBy: updated.updatedBy },
      });

      return updated;
    },
  );
}
