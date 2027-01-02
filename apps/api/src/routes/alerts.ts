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
  dispatchBudgetAlertNotification,
  dispatchRunawayNotification,
  getChannelDeliveryHealth,
  isTransientAlertDeliveryFailure,
  normalizeAlertChannel,
} from '../services/alertDispatcher.js';

export { getChannelDeliveryHealth };
import { evaluateAndPersistSeasonalAnomalies } from '../services/anomalyDetector.js';
import { timingSafeEqualStrings } from '../services/brokerCrypto.js';
import {
  GoogleTokenError,
  readCallerBearer,
  verifyGoogleServiceToken,
  type GoogleTokenFailure,
} from '../services/googleOidc.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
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

const EvaluateAnomaliesInputSchema = z.object({
  minUsd: z.coerce.number().min(1).max(1_000_000).optional(),
  zThreshold: z.coerce.number().min(1).max(100).optional(),
});

/**
 * An alert that waited in the queue for longer than this is stored but not sent. Otherwise the first
 * delivery after a long outage, or after switching collection on, would email days of old news.
 */
const MAX_QUEUE_TIME_TO_NOTIFY_MS = 24 * 60 * 60 * 1000;

const ChannelHealthQuerySchema = z.object({
  windowHours: z.coerce.number().int().min(1).max(720).optional(),
});

/** More than a year of rises for a large organization. The list is filtered by role before it is cut into pages. */
const MAX_ANOMALIES = 10_000;

function extractInternalHeaderToken(req: FastifyRequest): string {
  const rawHeader =
    req.headers['x-agy-relay-secret'] ??
    req.headers['x-agy-internal-token'] ??
    req.headers['x-pubsub-token'];
  return (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim() ?? '';
}

function hasQueryIngestToken(req: FastifyRequest): boolean {
  const query = (req.query ?? {}) as Record<string, unknown>;
  return typeof query.token === 'string' && query.token.trim().length > 0;
}

type IngestAuthResult =
  | { ok: true; principal: string }
  | { ok: false; statusCode: number; code: string; error: string };

const GOOGLE_TOKEN_REJECTIONS: Record<GoogleTokenFailure, { statusCode: number; code: string }> = {
  invalid_token: { statusCode: 401, code: 'INVALID_OIDC_TOKEN' },
  not_configured: { statusCode: 401, code: 'PUBSUB_PUSH_NOT_CONFIGURED' },
  wrong_account: { statusCode: 403, code: 'FORBIDDEN_PUBSUB_SA' },
  keys_unavailable: { statusCode: 503, code: 'GOOGLE_KEYS_UNAVAILABLE' },
};

async function authenticateAlertIngestRequest(
  req: FastifyRequest,
  services: AppServices,
): Promise<IngestAuthResult> {
  if (hasQueryIngestToken(req)) {
    return {
      ok: false,
      statusCode: 401,
      code: 'QUERY_TOKEN_NOT_ALLOWED',
      error:
        'Query parameter ?token= is not accepted for alert ingestion. Pass Authorization: Bearer or X-AGY-Relay-Secret / X-AGY-Internal-Token header.',
    };
  }

  const sharedTokens = [
    process.env.ALERT_INGEST_TOKEN?.trim() ?? '',
    process.env.PUBSUB_PUSH_TOKEN?.trim() ?? '',
  ].filter(Boolean);
  const pushAccount = process.env.PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL?.trim() ?? '';
  const pushAudience = process.env.PUBSUB_PUSH_AUDIENCE?.trim() ?? '';

  const bearerToken = readCallerBearer(req.headers);
  const headerToken = extractInternalHeaderToken(req);
  const presented = [headerToken, bearerToken].filter(Boolean);

  // 1. Shared token of this installation (constant-time comparison)
  if (
    presented.some((candidate) =>
      sharedTokens.some((expected) => timingSafeEqualStrings(candidate, expected)),
    )
  ) {
    return { ok: true, principal: 'internal_token' };
  }

  // 1b. Explicit broker relay secret header (only when configured as a non-placeholder value)
  const explicitRelaySecret = (services.config.brokerRelaySecret ?? '').trim();
  if (
    explicitRelaySecret &&
    !/^placeholder[-_]/i.test(explicitRelaySecret) &&
    headerToken &&
    timingSafeEqualStrings(headerToken, explicitRelaySecret)
  ) {
    return { ok: true, principal: 'broker_relay' };
  }

  // 2. Identity token that Google signed for the Pub/Sub push account. It never goes through the
  //    customer's own sign-in provider, which knows nothing about Google's service accounts.
  if (bearerToken.split('.').length === 3) {
    try {
      const identity = await verifyGoogleServiceToken(bearerToken, {
        audience: pushAudience,
        email: pushAccount,
      });
      return { ok: true, principal: identity.email };
    } catch (err) {
      if (!(err instanceof GoogleTokenError)) throw err;
      return { ok: false, ...GOOGLE_TOKEN_REJECTIONS[err.failure], error: err.message };
    }
  }

  // 3. Reject any other credential, and a missing one unless this is an open local set-up
  const isOpenLocalSetup =
    sharedTokens.length === 0 &&
    !pushAccount &&
    !services.config.oidcEnforce &&
    services.config.authMode === 'dev_open';
  if (presented.length === 0 && isOpenLocalSetup) {
    return { ok: true, principal: 'dev_open' };
  }
  return {
    ok: false,
    statusCode: 401,
    code: 'UNAUTHORIZED_ALERT_INGEST',
    error:
      presented.length > 0
        ? 'Invalid alert ingestion authentication token'
        : 'Pub/Sub OIDC bearer token or internal alert ingestion token is required',
  };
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
  primaryOrgId?: string,
): string {
  if (explicitScopeId) return explicitScopeId;
  switch (enforcementScope) {
    case 'org_monthly':
      return asString(hierarchy.org_id) || primaryOrgId || '';
    case 'bu_monthly':
      return asString(hierarchy.bu_id) || 'bu-unassigned';
    case 'team_monthly':
      return asString(hierarchy.team_id) || 'team-unassigned';
    case 'user_daily':
    case 'user_monthly':
      return asString(hierarchy.user_id) || asString(hierarchy.user_email) || 'unknown-user';
  }
}

/** Names the budget that crossed its limit. The gateway only knows ids, which mean little in an email. */
async function resolveScopeName(
  services: AppServices,
  scope: EnforcementScope,
  scopeId: string,
): Promise<string | null> {
  switch (scope) {
    case 'org_monthly':
      return (await services.repo.getOrganization(scopeId))?.name ?? null;
    case 'bu_monthly':
      return (await services.repo.getBusinessUnit(scopeId))?.name ?? null;
    case 'team_monthly':
      return (await services.repo.getTeam(scopeId))?.name ?? null;
    case 'user_daily':
    case 'user_monthly': {
      const user = await services.repo.getUser(scopeId);
      return user ? `${user.displayName} (${user.email})` : null;
    }
  }
}

function toIsoTimestamp(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const ms = Date.parse(asString(candidate));
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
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
      req.log.warn({ code: auth.code, reason: auth.error }, 'Alert delivery rejected');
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

    const eventTs = toIsoTimestamp(
      payload.timestamp,
      payload.eventTs,
      envelope.message.publishTime,
    );
    const enforcementScope = normalizeEnforcementScope(rawScope);
    const explicitScopeId = asString(payload.scopeId || payload.scope_id);
    const primaryOrgId =
      !explicitScopeId && enforcementScope === 'org_monthly' && !asString(hierarchy.org_id)
        ? (await services.repo.listOrganizations())[0]?.orgId ?? ''
        : undefined;
    const scopeId = resolveScopeIdFromHierarchy(
      enforcementScope,
      hierarchy,
      explicitScopeId,
      primaryOrgId,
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

    const ownerName =
      (await resolveScopeName(services, enforcementScope, scopeId)) ||
      asString(payload.scopeName || payload.scope_name) ||
      (enforcementScope.startsWith('user_') && userEmail) ||
      scopeId;

    const periodTag = isHourlyRunaway
      ? `hr:${hourBucket}`
      : enforcementScope === 'user_daily'
        ? eventTs.slice(0, 10)
        : eventTs.slice(0, 7);
    // Pub/Sub can deliver the same message twice, and the gateway keeps its own copy of the alert.
    // The gateway's id ties all of them together. An older gateway sent no id, but the time in its
    // message is exactly the time of its copy.
    const sentAlertId = asString(payload.alertId || payload.alert_id);
    const gatewayCopy = (await services.budgetEngine.listRecentRedisAlerts(200)).find((copy) =>
      sentAlertId
        ? copy.alertId === sentAlertId
        : copy.scopeId === scopeId &&
          copy.thresholdPct === thresholdPct &&
          Date.parse(copy.eventTs) === Date.parse(eventTs),
    );
    const gatewayAlertId = sentAlertId || gatewayCopy?.alertId;
    const limitMicroUsd = Math.max(0, Math.round(effectiveLimitUsd * 1_000_000));
    const dedupKey = gatewayAlertId
      ? `alert:${gatewayAlertId}`
      : asString(payload.dedupKey || payload.dedup_key) ||
        `pubsub:${isHourlyRunaway ? 'hourly_runaway' : enforcementScope}:${scopeId}:${periodTag}:${limitMicroUsd}:${thresholdPct}`;
    const alertId =
      gatewayAlertId ||
      `alt-ps-${crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 12)}`;

    const alertRecord: BudgetAlertEvent = {
      alertId,
      eventTs,
      scopeType: enforcementScope,
      scopeId,
      scopeName: isHourlyRunaway ? `${ownerName}, spend in one hour` : ownerName,
      thresholdPct,
      actualPct,
      spendUsd,
      effectiveLimitUsd,
      requestedModel,
      actionTaken,
      userEmail,
      // Someone may have acknowledged the gateway's copy before this one arrived.
      acknowledged: gatewayCopy?.acknowledged ?? false,
      // Hourly runaway bursts are sent immediately, so exclude them from the personal daily digest.
      digestSentAt: isHourlyRunaway ? eventTs : null,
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
        scopeName: ownerName,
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

    const rawPublishTime = envelope.message.publishTime?.trim() ?? '';
    const publishMs = rawPublishTime ? Date.parse(rawPublishTime) : Number.NaN;
    const eventMs = Date.parse(eventTs);
    const referenceMs = Number.isFinite(publishMs)
      ? publishMs
      : Number.isFinite(eventMs)
        ? eventMs
        : Number.NaN;
    const queuedMs = Number.isFinite(referenceMs) ? Date.now() - referenceMs : 0;
    const tooOldToSend = Number.isFinite(referenceMs) && queuedMs > MAX_QUEUE_TIME_TO_NOTIFY_MS;
    const isNew = Boolean(insertedAlert || anomalyIsNew);
    const isPersonalBudgetAlert =
      !isHourlyRunaway &&
      (enforcementScope === 'user_daily' || enforcementScope === 'user_monthly');
    const trackingId = anomaly ? anomaly.anomalyId : alertId;

    let dispatchResult = null;
    let retried = false;
    let permanentFailedChannels: string[] = [];
    if (!isPersonalBudgetAlert && !tooOldToSend) {
      let hasFailedChannel = false;
      let permanentPriorChannels: string[] = [];
      if (!isNew) {
        const priorDeliveries = await services.repo.getAlertChannelDeliveries(trackingId);
        const priorEntries = Object.entries(priorDeliveries);
        hasFailedChannel = priorEntries.some(
          ([, entry]) => entry.status === 'failed' && isTransientAlertDeliveryFailure(entry),
        );
        permanentPriorChannels = priorEntries
          .filter(
            ([, entry]) => entry.status === 'failed' && !isTransientAlertDeliveryFailure(entry),
          )
          .map(([channel]) => channel);
      }
      if (isNew || hasFailedChannel) {
        retried = !isNew && hasFailedChannel;
        // An older gateway posted to Slack and Teams too, but its messages do not mention it.
        const olderGatewayChannels = gatewayCopy ? ['slack', 'teams'] : [];
        const baseSkipChannels = Array.isArray(payload.deliveredChannels)
          ? payload.deliveredChannels.map((channel) => asString(channel))
          : olderGatewayChannels;
        // Emails go to the recipients saved now, not to the list the gateway held at the time.
        const options = {
          log: req.log,
          alertId: trackingId,
          skipChannels: retried
            ? [...baseSkipChannels, ...permanentPriorChannels]
            : baseSkipChannels,
        };
        dispatchResult = anomaly
          ? await dispatchRunawayNotification(services, anomaly, options)
          : await dispatchBudgetAlertNotification(services, insertedAlert ?? alertRecord, options);

        const failedResults = dispatchResult.channels.filter((c) => c.status === 'failed');
        const failedChannels = Array.from(
          new Set(failedResults.map((c) => normalizeAlertChannel(c.channel))),
        );
        const transientFailedChannels = Array.from(
          new Set(
            failedResults
              .filter((c) => isTransientAlertDeliveryFailure(c))
              .map((c) => normalizeAlertChannel(c.channel)),
          ),
        );
        if (transientFailedChannels.length > 0) {
          return reply.code(503).send({
            ok: false,
            code: 'ALERT_DELIVERY_FAILED',
            error: `Alert saved, but delivery failed for: ${failedChannels.join(', ')}`,
            principal: auth.principal,
            deduplicated: !isNew,
            retried,
            failedChannels,
            transientFailedChannels,
            alert: insertedAlert ?? alertRecord,
            anomaly,
            dispatch: dispatchResult,
          });
        }
        permanentFailedChannels = failedChannels;
      }
    }

    return reply.code(200).send({
      ok: true,
      principal: auth.principal,
      deduplicated: !isNew,
      ...(retried ? { retried: true } : {}),
      ...(isPersonalBudgetAlert ? { deferredToDigest: true } : {}),
      ...(permanentFailedChannels.length > 0 ? { permanentFailedChannels } : {}),
      alert: insertedAlert ?? alertRecord,
      anomaly,
      dispatch: dispatchResult,
    });
  });

  // -------------------------------------------------------------------------
  // Recent Per-Channel Alert Delivery Health (same roles as /ops/health-summary)
  // -------------------------------------------------------------------------
  app.get('/api/v1/ops/alert-channels/health', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (
      authUser &&
      authUser.role !== 'org_admin' &&
      authUser.role !== 'bu_admin' &&
      authUser.role !== 'finops_viewer' &&
      authUser.role !== 'security_auditor'
    ) {
      return reply.code(403).send({
        error: 'Your role cannot view alert delivery health',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const query = parseOrReply(ChannelHealthQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const channels = await getChannelDeliveryHealth(
      services,
      query.windowHours ? { windowMs: query.windowHours * 3_600_000 } : {},
    );
    return { channels };
  });

  // -------------------------------------------------------------------------
  // List Persisted FinOps Spend Anomalies (read-only; use POST /evaluate to run sweeps)
  // -------------------------------------------------------------------------
  app.get('/api/v1/analytics/anomalies', async (req, reply) => {
    const query = parseOrReply(AnomaliesRouteQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    if (query.evaluate) {
      if (authUser && authUser.role !== 'org_admin') {
        return reply.code(403).send({
          error: 'Only organization administrators can run spend checks',
          code: 'FORBIDDEN_ROLE',
        });
      }
      // Never mutate state or dispatch external webhooks on GET (CSRF-safe).
      // Callers must invoke POST /api/v1/analytics/anomalies/evaluate instead.
      reply.header('X-AGY-Deprecated-Param', 'evaluate');
    }

    const hierarchicalScopeFilter = Boolean(query.scopeType && query.scopeId);
    const rawList = await services.repo.listFinOpsAnomalies({
      status: query.status,
      severity: query.severity,
      scopeType: hierarchicalScopeFilter ? undefined : query.scopeType,
      scopeId: hierarchicalScopeFilter ? undefined : query.scopeId,
      anomalyType: query.anomalyType,
      limit: MAX_ANOMALIES,
    });

    const scopeFiltered =
      hierarchicalScopeFilter && query.scopeType && query.scopeId
        ? await filterAnomaliesForScope(services, rawList, query.scopeType, query.scopeId)
        : rawList;
    const scoped = await filterAnomaliesForUser(services, scopeFiltered, authUser);

    return {
      anomalies: scoped.slice(query.offset, query.offset + query.limit),
      total: scoped.length,
      evaluated: false,
      newlyDetectedCount: 0,
    };
  });

  // -------------------------------------------------------------------------
  // Run FinOps Spend Anomaly Evaluation Sweep (org_admin only, POST only)
  // -------------------------------------------------------------------------
  app.post('/api/v1/analytics/anomalies/evaluate', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (!authUser && services.config.authMode !== 'dev_open') {
      return reply.code(401).send({
        error: 'Authentication is required to run spend checks',
        code: 'UNAUTHORIZED',
      });
    }
    if (authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization administrators can run spend checks',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const input = parseOrReply(EvaluateAnomaliesInputSchema, req.body ?? {}, reply);
    if (!input) return;

    try {
      const sweep = await evaluateAndPersistSeasonalAnomalies(services, {
        minUsd: input.minUsd,
        zThreshold: input.zThreshold,
        log: req.log,
      });
      await recordAdminAudit(services, req, {
        action: 'finops_anomaly.evaluate',
        targetType: 'finops_anomaly',
        targetId: 'sweep',
        buId: null,
        summary: `Evaluated seasonal spend anomalies (newlyDetected=${sweep.newlyPersistedCount})`,
        after: {
          newlyDetectedCount: sweep.newlyPersistedCount,
          minUsd: input.minUsd ?? null,
          zThreshold: input.zThreshold ?? null,
        },
      });
      return {
        evaluated: true,
        newlyDetectedCount: sweep.newlyPersistedCount,
      };
    } catch (err) {
      req.log.error(
        { err: err instanceof Error ? err.message : String(err) },
        'The check for unusual spend failed',
      );
      return reply.code(502).send({
        error:
          'Usage data could not be read, so the check for unusual spend did not run. Try again in a few minutes.',
        code: 'SPEND_CHECK_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // Triage a FinOps Spend Anomaly (org_admin, bu_admin — strict SoD for security_auditor)
  // -------------------------------------------------------------------------
  app.patch<{ Params: { anomalyId: string } }>(
    '/api/v1/analytics/anomalies/:anomalyId',
    async (req, reply) => {
      const input = parseOrReply(UpdateFinOpsAnomalyStatusInputSchema, req.body, reply);
      if (!input) return;

      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only org_admin or bu_admin can triage FinOps anomalies',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const existing = await services.repo.getFinOpsAnomalyById(req.params.anomalyId);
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
