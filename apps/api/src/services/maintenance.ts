import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { resolveModelAlias, type ComponentHealthCheck, type ModelCatalogEntry } from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import { resolveTopUpApproverEmailsForStage } from '../routes/topups.js';
import {
  dispatchAlert,
  dispatchPersonalBudgetDigest,
  dispatchTopUpExpiryWarning,
  getEmailTransport,
} from './alertDispatcher.js';
import { evaluateAndPersistSeasonalAnomalies } from './anomalyDetector.js';
import {
  RELEASE_LOCK_LUA,
  buildRedisOptions,
  getDateKeyInTz,
  normalizeTimeZone,
  resolveEffectiveBillingCycleStartDay,
} from './budgetEngine.js';
import { syncInheritedMemberAllowances } from './memberAllowanceSync.js';
import {
  buildLiteLlmModelPayload,
  resolveDefaultGcpRegion,
  resolveDeploymentGcpProjectId,
} from './modelOnboardingService.js';

/**
 * The checks that must happen without anyone pressing a button: unusual spend, old prompt records,
 * and finished top-ups. A Cloud Run job starts them every hour (`maintenanceJob.ts`). The server does
 * it itself where no scheduler is available.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAINTENANCE_INTERVAL_MS = 60 * MINUTE_MS;
const MAINTENANCE_OVERDUE_MS = 3 * 60 * MINUTE_MS;
const DEFAULT_POLL_INTERVAL_MS = MINUTE_MS;
const BUDGET_SNAPSHOT_RETENTION_DAYS = 45;
const INACTIVE_KEY_RETENTION_DAYS = 90;
const FINOPS_EVENTS_RETENTION_DAYS = 365;
const TOOL_USAGE_EVENTS_RETENTION_DAYS = 180;
const TRACE_SPANS_RETENTION_DAYS = 90;
const BUDGET_ALERTS_RETENTION_DAYS = 180;
const REVOCATION_OUTBOX_BATCH_LIMIT = 100;
const TOPUP_EXPIRY_WARNING_WINDOW_MS = 48 * 60 * MINUTE_MS;
export const TOPUP_ESCALATION_INTERVAL_MS = 2 * 60 * MINUTE_MS;

const LAST_RUN_REDIS_KEY = 'agy:maintenance:last_run';
const LAST_RUN_AUDIT_ACTION = 'maintenance.run';
const PERSONAL_DIGEST_AUDIT_ACTION = 'alerts.personal_budget_digest';
const MAINTENANCE_LOCK_JOB = 'maintenance';
const MAINTENANCE_LOCK_TTL_SECONDS = 300;

export type MaintenanceServices = Pick<AppServices, 'config' | 'repo' | 'bqTelemetry'> &
  Partial<Pick<AppServices, 'litellmClient' | 'budgetEngine' | 'sessionSecret'>>;

export type MaintenanceTaskId =
  | 'spend_check'
  | 'prompt_retention'
  | 'topup_expiry'
  | 'model_reconciliation'
  | 'personal_budget_digest';

export interface MaintenanceTaskResult {
  id: MaintenanceTaskId;
  ok: boolean;
  /** New spend anomalies, prompt records removed, top-ups closed, or personal alerts summarized. */
  count: number;
  error?: string;
  /** Optional count of expiring shared-pool top-ups warned during `topup_expiry`. */
  warnedCount?: number;
  /** Optional reconciliation metadata (pruned orphaned routes / re-synced / remaining drifted). */
  prunedModelIds?: string[];
  resyncedModelIds?: string[];
  driftedModelIds?: string[];
}

export interface MaintenanceRun {
  ok: boolean;
  skipped?: boolean;
  startedAt: string;
  finishedAt: string;
  tasks: MaintenanceTaskResult[];
}

async function runTask(
  id: MaintenanceTaskId,
  work: () => Promise<number>,
): Promise<MaintenanceTaskResult> {
  try {
    return { id, ok: true, count: await work() };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({ severity: 'ERROR', event: 'maintenance_task_failed', task: id, error }),
    );
    return { id, ok: false, count: 0, error };
  }
}

async function reconcileModelsAndGateway(
  services: MaintenanceServices,
): Promise<MaintenanceTaskResult> {
  let reapedProbes = 0;
  const prunedModelIds: string[] = [];
  const unresolvedReverseDriftIds: string[] = [];
  const resyncedModelIds: string[] = [];
  const remainingDriftedModelIds: string[] = [];

  try {
    if (services.litellmClient?.isRemote) {
      const detailedModels = await services.litellmClient.listDetailedModels();
      if (detailedModels) {
        const [catalogModels, opsSettings] = await Promise.all([
          services.repo.listModels(),
          services.repo.getOpsSettings(),
        ]);

        const catalogByLitellmId = new Map<string, ModelCatalogEntry>();
        const catalogByModelId = new Map<string, ModelCatalogEntry>();
        for (const m of catalogModels) {
          if (m.litellmModelId) {
            catalogByLitellmId.set(m.litellmModelId, m);
          }
          catalogByModelId.set(m.modelId, m);
          catalogByModelId.set(resolveModelAlias(m.modelId), m);
        }

        // 1. Reap orphaned ephemeral `__agy_probe_*` deployments AND detect/prune reverse drift
        // (DB-backed LiteLLM routes whose catalog row is disabled, draft, or deleted).
        for (const item of detailedModels) {
          if (item.modelName.startsWith('__agy_probe_') && item.litellmModelId) {
            try {
              await services.litellmClient.deleteRegisteredModel(item.litellmModelId);
              reapedProbes += 1;
            } catch (err) {
              console.warn(
                JSON.stringify({
                  severity: 'WARNING',
                  event: 'maintenance_probe_reap_failed',
                  modelName: item.modelName,
                  litellmModelId: item.litellmModelId,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            }
            continue;
          }

          if (!item.isDbModel || !item.litellmModelId) continue;

          const matchedCatalog =
            catalogByLitellmId.get(item.litellmModelId) ??
            catalogByModelId.get(item.modelName) ??
            catalogByModelId.get(resolveModelAlias(item.modelName));

          const isOrphanOrDisabled =
            !matchedCatalog ||
            !matchedCatalog.enabled ||
            (matchedCatalog.lifecycleStatus ?? 'active') === 'draft';

          if (isOrphanOrDisabled) {
            try {
              await services.litellmClient.deleteRegisteredModel(item.litellmModelId);
              prunedModelIds.push(item.modelName);
              if (matchedCatalog && matchedCatalog.litellmModelId === item.litellmModelId) {
                await services.repo
                  .updateModel(matchedCatalog.modelId, { litellmModelId: null })
                  .catch(() => {});
              }
            } catch (err) {
              unresolvedReverseDriftIds.push(item.modelName);
              console.warn(
                JSON.stringify({
                  severity: 'WARNING',
                  event: 'maintenance_reverse_drift_prune_failed',
                  modelName: item.modelName,
                  litellmModelId: item.litellmModelId,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }
        }

        // 2. Detect forward drift (enabled non-draft catalog models missing from live Gateway)
        // and actively attempt re-registration via LiteLLM `/model/new`.
        const activeDetailed = detailedModels.filter(
          (d) =>
            !d.modelName.startsWith('__agy_probe_') &&
            !prunedModelIds.includes(d.modelName),
        );
        const servedById = new Set(
          activeDetailed.map((d) => d.litellmModelId).filter((id): id is string => Boolean(id)),
        );
        const servedByName = new Set<string>();
        for (const d of activeDetailed) {
          servedByName.add(d.modelName);
          servedByName.add(resolveModelAlias(d.modelName));
        }

        const defaultProjectId = resolveDeploymentGcpProjectId({
          config: services.config,
          bqTelemetry: services.bqTelemetry,
        } as AppServices);
        const defaultLocation = resolveDefaultGcpRegion();

        for (const model of catalogModels) {
          if (!model.enabled || (model.lifecycleStatus ?? 'active') === 'draft') continue;
          const matched =
            (model.litellmModelId && servedById.has(model.litellmModelId)) ||
            servedByName.has(model.modelId) ||
            servedByName.has(resolveModelAlias(model.modelId));
          if (matched) continue;

          try {
            const boundCred = model.credentialId
              ? await services.repo.getProviderCredential(model.credentialId)
              : null;
            const payload = buildLiteLlmModelPayload(
              {
                modelId: model.modelId,
                provider: model.provider,
                publisherId: model.publisherId ?? null,
                deploymentBackend: model.deploymentBackend ?? 'vertex_model_garden_maas',
                wireProtocol: model.wireProtocol ?? 'genai',
                upstreamModelId: model.upstreamModelId ?? null,
                vertexProject: model.vertexProject ?? null,
                vertexLocation: model.vertexLocation ?? null,
                vertexEndpointId: model.vertexEndpointId ?? null,
                apiBase: model.apiBase ?? boundCred?.apiBase ?? null,
                apiVersion: model.apiVersion ?? boundCred?.apiVersion ?? null,
                awsRegion: model.awsRegion ?? null,
                extraHeaders: model.extraHeaders ?? null,
                authHeaderName: model.authHeaderName ?? null,
                authHeaderPrefix: model.authHeaderPrefix ?? null,
                allowKeylessAuth: Boolean(model.allowKeylessAuth),
                enabled: model.enabled,
                lifecycleStatus: model.lifecycleStatus ?? 'active',
                inputUsdPer1m: model.inputUsdPer1m,
                outputUsdPer1m: model.outputUsdPer1m,
                cachedInputUsdPer1m: model.cachedInputUsdPer1m,
                longContextThreshold: model.longContextThreshold,
                longContextMultiplier: model.longContextMultiplier,
              },
              {
                defaultProjectId,
                defaultLocation,
                secretManagerRef:
                  boundCred?.storageMode === 'gcp_secret_manager'
                    ? boundCred.secretManagerRef
                    : null,
                litellmCredentialName:
                  boundCred?.storageMode === 'litellm_encrypted_vault'
                    ? boundCred.litellmCredentialName
                    : null,
                apiVersion: model.apiVersion ?? boundCred?.apiVersion ?? null,
                allowPrivateVpc: Boolean(opsSettings.allowPrivateVpcEndpoints),
                allowedPrivateHosts: opsSettings.allowedPrivateEndpointHosts ?? [],
              },
            );
            const registered = await services.litellmClient.registerModel(payload);
            await services.repo
              .updateModel(model.modelId, { litellmModelId: registered.litellmModelId })
              .catch(() => {});
            resyncedModelIds.push(model.modelId);
          } catch (err) {
            remainingDriftedModelIds.push(model.modelId);
            console.warn(
              JSON.stringify({
                severity: 'WARNING',
                event: 'maintenance_model_resync_failed',
                modelId: model.modelId,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        }

        if (
          reapedProbes > 0 ||
          prunedModelIds.length > 0 ||
          resyncedModelIds.length > 0
        ) {
          await services.litellmClient
            .invalidateGatewayCache({ reloadRouter: true })
            .catch(() => {});
        }

        if (
          reapedProbes > 0 ||
          prunedModelIds.length > 0 ||
          resyncedModelIds.length > 0 ||
          remainingDriftedModelIds.length > 0 ||
          unresolvedReverseDriftIds.length > 0
        ) {
          console.warn(
            JSON.stringify({
              severity:
                remainingDriftedModelIds.length > 0 || unresolvedReverseDriftIds.length > 0
                  ? 'WARNING'
                  : 'INFO',
              event: 'maintenance_model_reconciliation',
              reapedProbes,
              prunedModelIds,
              resyncedModelIds,
              driftCount: remainingDriftedModelIds.length,
              driftedModelIds: remainingDriftedModelIds,
              unresolvedReverseDriftIds,
            }),
          );
        }
      }
    }

    // 3. Refresh Redis `agy:model:*` parity from durable catalog
    if (services.budgetEngine) {
      await services.budgetEngine.syncAllModelsToRedis();
    }

    const totalActionCount =
      reapedProbes +
      prunedModelIds.length +
      resyncedModelIds.length +
      remainingDriftedModelIds.length +
      unresolvedReverseDriftIds.length;

    if (remainingDriftedModelIds.length > 0 || unresolvedReverseDriftIds.length > 0) {
      const problems: string[] = [];
      if (remainingDriftedModelIds.length > 0) {
        problems.push(`missing gateway routes: ${remainingDriftedModelIds.join(', ')}`);
      }
      if (unresolvedReverseDriftIds.length > 0) {
        problems.push(`unpruned orphaned routes: ${unresolvedReverseDriftIds.join(', ')}`);
      }
      return {
        id: 'model_reconciliation',
        ok: false,
        count: totalActionCount,
        error: `Unresolved gateway route drift (${problems.join('; ')})`,
        ...(prunedModelIds.length > 0 ? { prunedModelIds } : {}),
        ...(resyncedModelIds.length > 0 ? { resyncedModelIds } : {}),
        ...(remainingDriftedModelIds.length > 0 ? { driftedModelIds: remainingDriftedModelIds } : {}),
      };
    }

    return {
      id: 'model_reconciliation',
      ok: true,
      count: totalActionCount,
      ...(prunedModelIds.length > 0 ? { prunedModelIds } : {}),
      ...(resyncedModelIds.length > 0 ? { resyncedModelIds } : {}),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        event: 'maintenance_task_failed',
        task: 'model_reconciliation',
        error,
      }),
    );
    return {
      id: 'model_reconciliation',
      ok: false,
      count: reapedProbes + prunedModelIds.length + resyncedModelIds.length,
      error,
      ...(prunedModelIds.length > 0 ? { prunedModelIds } : {}),
      ...(resyncedModelIds.length > 0 ? { resyncedModelIds } : {}),
    };
  }
}

/**
 * Sends a 2-day warning for each approved team, business unit, or organization top-up
 * expiring within 48 hours that has not been warned yet.
 */
export async function warnExpiringTeamTopUps(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<number> {
  const nowIso = now.toISOString();
  const withinIso = new Date(now.getTime() + TOPUP_EXPIRY_WARNING_WINDOW_MS).toISOString();
  const expiring = await services.repo.listExpiringTeamTopUps(withinIso, nowIso);
  if (expiring.length === 0) return 0;

  const opsSettings = await services.repo.getOpsSettings();
  let warned = 0;
  for (const topUp of expiring) {
    let scopeName = topUp.scopeName || topUp.scopeId;
    let scopeKind: 'team' | 'business unit' | 'organization' = 'team';
    if (topUp.scopeType === 'team') {
      scopeName = (await services.repo.getTeam(topUp.scopeId))?.name || scopeName;
      scopeKind = 'team';
    } else if (topUp.scopeType === 'bu') {
      scopeName = (await services.repo.getBusinessUnit(topUp.scopeId))?.name || scopeName;
      scopeKind = 'business unit';
    } else {
      scopeName = (await services.repo.getOrganization(topUp.scopeId))?.name || scopeName;
      scopeKind = 'organization';
    }

    const result = await dispatchTopUpExpiryWarning(
      services,
      topUp,
      { scopeName, scopeKind },
      { opsSettings },
    );
    const anyFailed = result.channels.some((c) => c.status === 'failed');
    const anyDelivered = result.channels.some(
      (c) =>
        c.status === 'sent' || (c.status === 'skipped' && c.reason === 'already_delivered'),
    );
    if (anyDelivered && !anyFailed) {
      const marked = await services.repo.markTopUpExpiryWarningSent(topUp.requestId, nowIso);
      if (marked) warned += 1;
    }
  }
  return warned;
}

/**
 * Sends at most one completed daily summary per UTC day covering unsent personal budget threshold
 * alerts from the last 48 hours, then marks each alert whose scoped emails all succeeded.
 */
export async function runPersonalBudgetDigest(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<number> {
  const nowIso = now.toISOString();
  const utcDay = nowIso.slice(0, 10);
  const { events } = await services.repo.listAdminAuditEvents({
    action: PERSONAL_DIGEST_AUDIT_ACTION,
    limit: 1,
  });
  const lastSent = events[0];
  if (lastSent) {
    const lastMs = Date.parse(lastSent.eventTs);
    const lastUtcDay = Number.isFinite(lastMs) ? new Date(lastMs).toISOString().slice(0, 10) : '';
    if (lastSent.targetId === utcDay || lastUtcDay === utcDay) {
      return 0;
    }
  }

  if (getEmailTransport() === 'none') return 0;

  const sinceIso = new Date(now.getTime() - 2 * DAY_MS).toISOString();
  const rawPending = await services.repo.listPendingPersonalAlertDigest(sinceIso);
  const pending = rawPending.filter(
    (alert) => !alert.acknowledged && !alert.scopeName.endsWith(', spend in one hour'),
  );
  if (pending.length === 0) return 0;

  const digest = await dispatchPersonalBudgetDigest(services, pending, { utcDay });
  let count = 0;
  if (digest.deliveredAlertIds.length > 0) {
    const marked = await services.repo.markAlertsDigestSent(digest.deliveredAlertIds, nowIso);
    count = marked > 0 ? marked : digest.deliveredAlertIds.length;
  }

  if (!digest.hasFailedScopes && count > 0) {
    await services.repo.recordAdminAuditEvent({
      eventTs: nowIso,
      actorEmail: 'scheduled-checks@system',
      actorRole: 'system',
      action: PERSONAL_DIGEST_AUDIT_ACTION,
      targetType: 'budget_alert_digest',
      targetId: utcDay,
      summary: `Sent daily summary of ${count} personal budget ${count === 1 ? 'alert' : 'alerts'} for ${digest.userCount} ${digest.userCount === 1 ? 'person' : 'people'}.`,
      afterJson: JSON.stringify({
        utcDay,
        alertCount: count,
        userCount: digest.userCount,
        teamCount: digest.teamCount,
        recipientCount: digest.recipientCount,
      }),
    });
  }
  return count;
}

async function promoteDueBillingCycleRollover(
  services: Pick<MaintenanceServices, 'repo' | 'budgetEngine'>,
  now: Date,
): Promise<void> {
  try {
    if (services.budgetEngine) {
      await services.budgetEngine.getOrgPeriodConfig(now);
      return;
    }
    const ops = await services.repo.getOpsSettings();
    const resolved = resolveEffectiveBillingCycleStartDay(ops, now);
    const expectedEffectiveAt = ops.pendingBillingCycleEffectiveAt?.trim();
    if (!resolved.shouldPromote || !expectedEffectiveAt) return;
    const run = async (): Promise<void> => {
      const latest = await services.repo.getOpsSettings();
      const check = resolveEffectiveBillingCycleStartDay(latest, now);
      if (
        !check.shouldPromote ||
        latest.pendingBillingCycleEffectiveAt?.trim() !== expectedEffectiveAt
      ) {
        return;
      }
      await services.repo.upsertOpsSettings({
        billingCycleStartDay: check.billingCycleStartDay,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
        updatedBy: 'system:billing-cycle-rollover',
      });
    };
    if (typeof services.repo.withTransaction === 'function') {
      await services.repo.withTransaction(run);
    } else {
      await run();
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        event: 'maintenance_task_failed',
        task: 'billing_cycle_rollover',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

/**
 * Escalates pending top-up requests that have waited at least 2 hours without a decision:
 * stage 0 (team manager) -> stage 1 (unit admin) -> stage 2 (org admin).
 */
export async function escalatePendingTopUpRequests(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<number> {
  if (
    typeof services.repo.listTopUpRequests !== 'function' ||
    typeof services.repo.updateTopUpEscalation !== 'function'
  ) {
    return 0;
  }
  const pending = await services.repo.listTopUpRequests({ status: 'pending', limit: 500 });
  if (pending.length === 0) return 0;

  const opsSettings = await services.repo.getOpsSettings();
  const baseHost = (opsSettings.controlPlaneHost || services.config.controlPlaneHost || '')
    .trim()
    .replace(/\/+$/, '');
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  let escalated = 0;

  for (const req of pending) {
    try {
      const currentStage = req.escalationStage ?? 0;
      if (currentStage >= 2) continue;
      const lastMs = Date.parse(req.lastEscalatedAt || req.createdAt);
      if (!Number.isFinite(lastMs) || nowMs - lastMs < TOPUP_ESCALATION_INTERVAL_MS) continue;

      let targetStage: 1 | 2 = currentStage === 0 ? 1 : 2;
      let recipients = await resolveTopUpApproverEmailsForStage(
        services,
        req,
        opsSettings,
        targetStage,
      );
      if (targetStage === 1 && recipients.length === 0) {
        targetStage = 2;
        recipients = await resolveTopUpApproverEmailsForStage(services, req, opsSettings, 2);
      }

      if (recipients.length > 0) {
        const inboxPath = `/inbox?item=${encodeURIComponent(`request:${req.requestId}`).replace(/%3A/g, ':')}`;
        const approvalLink = baseHost ? `${baseHost}${inboxPath}` : inboxPath;
        const isPerDay = req.scopeType === 'user' && (req.targetPeriod ?? 'daily') === 'daily';
        const amountLabel = isPerDay
          ? `+$${req.requestedUsd.toFixed(2)}/day`
          : `+$${req.requestedUsd.toFixed(2)}`;
        const requesterCount = Math.max(1, req.requesterCount ?? 1);
        const askLabel =
          requesterCount > 1
            ? `${requesterCount} people asked`
            : `${req.requesterName} (${req.requesterEmail}) asked`;
        const scopeName = req.scopeName || req.scopeId;
        const title = `Reminder: budget request waiting for approval (${amountLabel})`;
        const text = `${askLabel} for ${amountLabel} on ${scopeName}. This request has been waiting for over 2 hours and is now routed to you. Review: ${approvalLink}`;
        await dispatchAlert(
          services,
          {
            category: 'topup',
            severity: 'warning',
            title,
            summary: title,
            text,
            markdownBody: `${askLabel} for **${amountLabel}** on **${scopeName}**.\n\nThis request has been waiting for over 2 hours and is now routed to you.\n\n[Review request](${approvalLink})`,
            dedupKey: `topup:escalated:${req.requestId}:stage${targetStage}`,
            emailRecipients: recipients,
            metadata: {
              event: 'escalated',
              requestId: req.requestId,
              escalationStage: targetStage,
              scopeType: req.scopeType,
              scopeId: req.scopeId,
              requestedUsd: req.requestedUsd,
              requesterCount,
            },
          },
          { opsSettings },
        );
      }

      const updated = await services.repo.updateTopUpEscalation(req.requestId, targetStage, nowIso);
      if (updated) escalated += 1;
    } catch {
      // Continue escalating other pending requests if one notification fails.
    }
  }

  return escalated;
}

/**
 * Applies a scheduled "Start tomorrow" developer allowance default once the effective date arrives
 * in the organization's reset timezone.
 */
export async function applyPendingDeveloperDefaults(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<boolean> {
  if (typeof services.repo.getPendingDeveloperDefault !== 'function') return false;
  const pending = await services.repo.getPendingDeveloperDefault();
  if (!pending) return false;

  const opsSettings = await services.repo.getOpsSettings();
  const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const todayKey = getDateKeyInTz(now, tz);
  if (todayKey < pending.effectiveDate) return false;

  const orgs = await services.repo.listOrganizations();
  const org = orgs[0];
  if (!org) {
    await services.repo.clearPendingDeveloperDefault();
    return false;
  }

  const actor = pending.updatedBy || 'system:scheduled-default';
  const existingOrgPolicy = await services.repo.getBudgetPolicy('org', org.orgId);
  const savedOrgPolicy = await services.repo.upsertBudgetPolicy('org', org.orgId, {
    monthlyUsdLimit: existingOrgPolicy?.monthlyUsdLimit ?? 0,
    monthlyUncapped: existingOrgPolicy?.monthlyUncapped ?? false,
    dailyUsdLimit: existingOrgPolicy?.dailyUsdLimit ?? null,
    defaultMemberDailyUsdLimit: pending.dailyUsdLimit,
    defaultMemberMonthlyUsdLimit: pending.monthlyUncapped ? 0 : pending.monthlyUsdLimit,
    defaultMemberMonthlyUncapped: pending.monthlyUncapped,
    updatedBy: actor,
  });
  if (services.budgetEngine) {
    await services.budgetEngine.syncPolicyToRedis(savedOrgPolicy);
  }

  const updatedOps = await services.repo.upsertOpsSettings({
    defaultUserDailyUsdLimit: pending.dailyUsdLimit,
    ...(pending.monthlyUncapped ? {} : { defaultUserMonthlyUsdLimit: pending.monthlyUsdLimit }),
    updatedBy: actor,
  });
  if (services.budgetEngine) {
    await services.budgetEngine.syncOpsSettingsToRedis(updatedOps);
  }

  const syncServices = (
    services.budgetEngine
      ? services
      : {
          ...services,
          budgetEngine: {
            syncPolicyToRedis: async () => {},
          },
        }
  ) as AppServices;
  const syncResult = await syncInheritedMemberAllowances(syncServices, {
    scopeType: 'org',
    scopeId: org.orgId,
    dryRun: false,
    resetCustomOverrides: pending.resetCustomOverrides,
    updatedBy: actor,
  });

  await services.repo.clearPendingDeveloperDefault();
  if (services.litellmClient) {
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
  }

  await services.repo.recordAdminAuditEvent({
    eventTs: now.toISOString(),
    actorEmail: actor,
    actorRole: 'system',
    action: 'budget.developer_defaults_scheduled_applied',
    targetType: 'org',
    targetId: org.orgId,
    summary: `Applied scheduled developer allowance default for ${pending.effectiveDate} (updated ${syncResult.affectedCount} developer(s), preserved ${syncResult.preservedCustomCount} custom override(s))`,
    afterJson: JSON.stringify({
      ...pending,
      affectedCount: syncResult.affectedCount,
      preservedCustomCount: syncResult.preservedCustomCount,
      preservedLowerOverrideCount: syncResult.preservedLowerOverrideCount,
    }),
  });

  return true;
}

/**
 * Drains due entries from the durable `revocation_outbox` (failed LiteLLM `/key/delete` or Redis
 * revocations) with exponential backoff on persistent failures.
 */
export async function drainRevocationOutbox(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<{ processed: number; succeeded: number; failed: number }> {
  if (typeof services.repo.listDueRevocationOutbox !== 'function') {
    return { processed: 0, succeeded: 0, failed: 0 };
  }
  const due = await services.repo.listDueRevocationOutbox(
    now.toISOString(),
    REVOCATION_OUTBOX_BATCH_LIMIT,
  );
  let succeeded = 0;
  let failed = 0;
  for (const entry of due) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = entry.payloadJson ? JSON.parse(entry.payloadJson) : {};
      if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
    try {
      if (entry.kind === 'litellm_delete_key') {
        if (!services.litellmClient) continue;
        await services.litellmClient.deleteKey(entry.targetId);
      } else if (entry.kind === 'redis_revoke_user') {
        if (!services.budgetEngine) continue;
        if (services.budgetEngine.mode === 'redis' && !services.budgetEngine.redisConnected) {
          throw new Error('Redis is not connected');
        }
        const deviceIds = Array.isArray(payload.deviceIds)
          ? payload.deviceIds.filter((v): v is string => typeof v === 'string')
          : [];
        const ttl = typeof payload.ttlSeconds === 'number' ? payload.ttlSeconds : undefined;
        await services.budgetEngine.revokeUserInRedis(entry.targetId, deviceIds, ttl, {
          throwOnError: true,
        });
        const user = await services.repo.getUser(entry.targetId);
        if (user) {
          await services.budgetEngine.syncUserIdentityToRedis(user, { throwOnError: true });
        }
      } else if (entry.kind === 'redis_revoke_device') {
        if (!services.budgetEngine) continue;
        if (services.budgetEngine.mode === 'redis' && !services.budgetEngine.redisConnected) {
          throw new Error('Redis is not connected');
        }
        const ttl = typeof payload.ttlSeconds === 'number' ? payload.ttlSeconds : undefined;
        await services.budgetEngine.revokeDeviceInRedis(entry.targetId, ttl, {
          throwOnError: true,
        });
      } else if (entry.kind === 'redis_revoke_service_account') {
        if (!services.budgetEngine) continue;
        if (services.budgetEngine.mode === 'redis' && !services.budgetEngine.redisConnected) {
          throw new Error('Redis is not connected');
        }
        const ttl = typeof payload.ttlSeconds === 'number' ? payload.ttlSeconds : undefined;
        await services.budgetEngine.revokeServiceAccountInRedis(entry.targetId, ttl, {
          throwOnError: true,
        });
        const sa = await services.repo.getServiceAccount(entry.targetId);
        if (sa) {
          await services.budgetEngine.syncServiceAccountIdentityToRedis(sa, {
            throwOnError: true,
          });
        }
      } else if (entry.kind === 'gateway_cache_invalidate') {
        if (!services.litellmClient) continue;
        await services.litellmClient.invalidateGatewayCache({
          reloadRouter: Boolean(payload.reloadRouter),
        });
      } else {
        throw new Error(`Unsupported revocation outbox kind: ${entry.kind}`);
      }
      await services.repo.markRevocationOutboxDone(entry.id);
      succeeded += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const backoffSec = Math.min(3_600, 60 * 2 ** Math.min(entry.attempts, 6));
      const nextRetryIso = new Date(now.getTime() + backoffSec * 1_000).toISOString();
      await services.repo.markRevocationOutboxFailed(entry.id, msg.slice(0, 1_000), nextRetryIso);
      failed += 1;
    }
  }
  return { processed: due.length, succeeded, failed };
}

let localMaintenanceLockChain: Promise<void> = Promise.resolve();

async function withMaintenanceDistributedLock<T>(
  services: MaintenanceServices,
  work: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (services.budgetEngine) {
    const lock = await services.budgetEngine.acquireDistributedLock(
      MAINTENANCE_LOCK_JOB,
      MAINTENANCE_LOCK_TTL_SECONDS,
      { failClosed: true },
    );
    if (!lock.acquired) {
      return { acquired: false };
    }
    try {
      // When budgetEngine is in local mode (no Redis) on Postgres, also serialize across replicas
      // with a non-blocking Postgres advisory lock.
      if (
        lock.token === null &&
        typeof services.repo.tryWithAdvisoryLock === 'function'
      ) {
        const pgLock = await services.repo.tryWithAdvisoryLock(
          `agy_lock_${MAINTENANCE_LOCK_JOB}`,
          work,
        );
        return pgLock.acquired
          ? { acquired: true, value: pgLock.value as T }
          : { acquired: false };
      }
      return { acquired: true, value: await work() };
    } finally {
      await services.budgetEngine.releaseDistributedLock(MAINTENANCE_LOCK_JOB, lock.token);
    }
  }

  // Standalone Redis path (no budgetEngine injected, e.g., standalone job with REDIS_URL):
  // uses atomic SET NX PX, fails closed on Redis error, and releases via atomic Lua CAS.
  if (services.config.redisUrl) {
    const lockKey = `agy:lock:${MAINTENANCE_LOCK_JOB}`;
    const lockToken = `${process.pid}-${crypto.randomUUID()}`;
    const acquiredStandalone = await withRedis(services, (redis) =>
      redis.set(lockKey, lockToken, 'PX', MAINTENANCE_LOCK_TTL_SECONDS * 1_000, 'NX'),
    );
    if (acquiredStandalone !== 'OK') {
      return { acquired: false };
    }
    try {
      return { acquired: true, value: await work() };
    } finally {
      await withRedis(services, async (redis) => {
        await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, lockToken);
        return true;
      });
    }
  }

  // Postgres-only path (no Redis configured): non-blocking Postgres advisory lock.
  if (typeof services.repo.tryWithAdvisoryLock === 'function') {
    const pgLock = await services.repo.tryWithAdvisoryLock(
      `agy_lock_${MAINTENANCE_LOCK_JOB}`,
      work,
    );
    return pgLock.acquired ? { acquired: true, value: pgLock.value as T } : { acquired: false };
  }

  // Single-process SQLite fallback: serialize concurrent in-process runs.
  const prev = localMaintenanceLockChain;
  let release!: () => void;
  localMaintenanceLockChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return { acquired: true, value: await work() };
  } finally {
    release();
  }
}

/**
 * Runs every check once and records the outcome for System Health. A check that fails is reported in
 * the result and never stops the others. Acquires the distributed maintenance lock unless the caller
 * (`runMaintenanceIfDue`) already holds it.
 */
export async function runMaintenance(
  services: MaintenanceServices,
  options: { now?: Date; _lockHeld?: boolean } = {},
): Promise<MaintenanceRun> {
  const now = options.now ?? new Date();
  if (!options._lockHeld) {
    const locked = await withMaintenanceDistributedLock(services, () =>
      runMaintenanceUnlocked(services, now),
    );
    if (!locked.acquired) {
      const iso = now.toISOString();
      return { ok: true, skipped: true, startedAt: iso, finishedAt: iso, tasks: [] };
    }
    return locked.value;
  }
  return runMaintenanceUnlocked(services, now);
}

async function runMaintenanceUnlocked(
  services: MaintenanceServices,
  now: Date,
): Promise<MaintenanceRun> {
  const clockStart = Date.now();

  await promoteDueBillingCycleRollover(services, now);
  await applyPendingDeveloperDefaults(services, now).catch((err) => {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        event: 'maintenance_task_failed',
        task: 'pending_developer_defaults',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  });

  const tasks = [
    await runTask('spend_check', async () => {
      const sweep = await evaluateAndPersistSeasonalAnomalies(services, {
        now,
        retryFailedChannels: true,
      });
      return sweep.newlyPersistedCount;
    }),
    await runTask('prompt_retention', async () => {
      const { promptAuditRetentionDays } = await services.repo.getOpsSettings();
      const deployedRetentionDays =
        typeof services.config.deployedPromptAuditRetentionDays === 'number' &&
        services.config.deployedPromptAuditRetentionDays > 0
          ? services.config.deployedPromptAuditRetentionDays
          : Infinity;
      const effectiveRetentionDays = Math.max(
        1,
        Math.floor(Math.min(promptAuditRetentionDays, deployedRetentionDays)),
      );
      const cutoffIso = new Date(now.getTime() - effectiveRetentionDays * DAY_MS).toISOString();
      const purgedAudit = await services.repo.purgeExpiredSocAuditEvents(effectiveRetentionDays);
      const { expiredSuites, purgedSuites } = await services.repo.withTransaction(async () => {
        const expired = await services.repo.listExpiredSocEvalSuites(cutoffIso);
        const purged = await services.repo.purgeSocEvalSuitesOlderThan(cutoffIso);
        return { expiredSuites: expired, purgedSuites: purged };
      });
      if (purgedSuites > 0) {
        const listed = expiredSuites
          .slice(0, 20)
          .map((suite) => `${suite.name} (${suite.suiteId})`)
          .join(', ');
        const overflow =
          expiredSuites.length > 20 ? ` and ${expiredSuites.length - 20} more` : '';
        await services.repo.recordAdminAuditEvent({
          eventTs: now.toISOString(),
          actorEmail: 'system-maintenance',
          actorRole: 'system',
          action: 'eval_suite.retention_purged',
          targetType: 'eval_suite',
          targetId: expiredSuites.length === 1 ? expiredSuites[0]!.suiteId : 'soc_eval_suites',
          summary: `Removed ${purgedSuites} expired evaluation ${purgedSuites === 1 ? 'set' : 'sets'} containing security log prompts${listed ? `: ${listed}${overflow}` : ''}.`,
          afterJson: JSON.stringify({
            purgedCount: purgedSuites,
            cutoffIso,
            effectiveRetentionDays,
            suites: expiredSuites.map((suite) => ({
              suiteId: suite.suiteId,
              name: suite.name,
              expiresAt: suite.expiresAt,
            })),
          }),
        });
      }
      if (purgedAudit > 0 || purgedSuites > 0) {
        console.log(
          JSON.stringify({
            severity: 'INFO',
            event: 'maintenance_prompt_retention',
            effectiveRetentionDays,
            cutoffIso,
            purgedAudit,
            purgedSuites,
          }),
        );
      }
      return purgedAudit + purgedSuites;
    }),
    await (async (): Promise<MaintenanceTaskResult> => {
      try {
        const expired = await services.repo.expireApprovedTopUps(now);
        if (expired > 0 && services.budgetEngine) {
          await services.budgetEngine.syncAllPoliciesToRedis().catch(() => {});
        }
        const warnedCount = await warnExpiringTeamTopUps(services, now);
        await escalatePendingTopUpRequests(services, now).catch((err) => {
          console.error(
            JSON.stringify({
              severity: 'ERROR',
              event: 'maintenance_task_failed',
              task: 'topup_escalation',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        });
        return {
          id: 'topup_expiry',
          ok: true,
          count: expired,
          ...(warnedCount > 0 ? { warnedCount } : {}),
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            event: 'maintenance_task_failed',
            task: 'topup_expiry',
            error,
          }),
        );
        return { id: 'topup_expiry', ok: false, count: 0, error };
      }
    })(),
    await reconcileModelsAndGateway(services),
    await runTask('personal_budget_digest', () => runPersonalBudgetDigest(services, now)),
  ];

  // Housekeeping: prune old budget counter snapshots and remove revoked/expired evaluation keys
  // without altering the four-task MaintenanceTaskId summary shape or blocking other tasks.
  const snapshotCutoffIso = new Date(
    now.getTime() - BUDGET_SNAPSHOT_RETENTION_DAYS * DAY_MS,
  ).toISOString();
  await Promise.all([
    services.repo
      .pruneBudgetCounterSnapshots(snapshotCutoffIso)
      .then((prunedSnapshots) => {
        if (prunedSnapshots > 0) {
          console.log(
            JSON.stringify({
              severity: 'INFO',
              event: 'maintenance_budget_snapshots_pruned',
              prunedSnapshots,
              olderThanIso: snapshotCutoffIso,
            }),
          );
        }
      })
      .catch((err) => {
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            event: 'maintenance_task_failed',
            task: 'snapshot_pruning',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    services.repo
      .deleteInactiveEvalKeys()
      .then((deletedEvalKeys) => {
        if (deletedEvalKeys > 0) {
          console.log(
            JSON.stringify({
              severity: 'INFO',
              event: 'maintenance_inactive_eval_keys_deleted',
              deletedEvalKeys,
            }),
          );
        }
      })
      .catch((err) => {
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            event: 'maintenance_task_failed',
            task: 'eval_key_cleanup',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    drainRevocationOutbox(services, now)
      .then((res) => {
        if (res.processed > 0) {
          console.log(
            JSON.stringify({
              severity: res.failed > 0 ? 'WARNING' : 'INFO',
              event: 'maintenance_revocation_outbox_drained',
              ...res,
            }),
          );
        }
      })
      .catch((err) => {
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            event: 'maintenance_task_failed',
            task: 'revocation_outbox',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    (typeof services.repo.pruneExpiredAuthAndTelemetry === 'function'
      ? services.repo.pruneExpiredAuthAndTelemetry({
          nowIso: now.toISOString(),
          inactiveKeyCutoffIso: new Date(
            now.getTime() - INACTIVE_KEY_RETENTION_DAYS * DAY_MS,
          ).toISOString(),
          finopsCutoffIso: new Date(
            now.getTime() - FINOPS_EVENTS_RETENTION_DAYS * DAY_MS,
          ).toISOString(),
          toolUsageCutoffIso: new Date(
            now.getTime() - TOOL_USAGE_EVENTS_RETENTION_DAYS * DAY_MS,
          ).toISOString(),
          traceSpansCutoffIso: new Date(
            now.getTime() - TRACE_SPANS_RETENTION_DAYS * DAY_MS,
          ).toISOString(),
          budgetAlertsCutoffIso: new Date(
            now.getTime() - BUDGET_ALERTS_RETENTION_DAYS * DAY_MS,
          ).toISOString(),
        })
      : Promise.resolve(null)
    )
      .then((pruned) => {
        if (pruned && Object.values(pruned).some((n) => n > 0)) {
          console.log(
            JSON.stringify({
              severity: 'INFO',
              event: 'maintenance_ephemeral_pruned',
              ...pruned,
            }),
          );
        }
      })
      .catch((err) => {
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            event: 'maintenance_task_failed',
            task: 'ephemeral_pruning',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
  ]);

  const run: MaintenanceRun = {
    ok: tasks.every((task) => task.ok),
    startedAt: now.toISOString(),
    finishedAt: new Date(now.getTime() + (Date.now() - clockStart)).toISOString(),
    tasks,
  };
  await saveRun(services, run);
  return run;
}

// ---------------------------------------------------------------------------
// Record of the last run
// ---------------------------------------------------------------------------

async function withRedis<T>(
  services: Pick<MaintenanceServices, 'config' | 'budgetEngine'>,
  use: (redis: Redis) => Promise<T>,
): Promise<T | null> {
  // Reuse the long-lived BudgetEngine Redis connection whenever available instead of
  // opening a new TCP/TLS connection on every health check or scheduler poll.
  const shared = services.budgetEngine?.getSharedRedisClient();
  if (shared) {
    try {
      return await use(shared);
    } catch (err) {
      console.warn(
        '[Maintenance] Shared Redis client call failed:',
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }
  const config = services.config;
  if (!config.redisUrl) return null;
  const redis = new Redis(config.redisUrl, {
    ...buildRedisOptions(config),
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    retryStrategy: () => null,
  });
  redis.on('error', () => {
    // The awaited call below reports the same problem.
  });
  try {
    await redis.connect();
    return await use(redis);
  } catch (err) {
    console.warn(
      '[Maintenance] Redis is not available for the record of the last run:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  } finally {
    redis.disconnect();
  }
}

/**
 * Redis holds the last run, because the job and the server are separate processes and an hourly line
 * in the audit log would bury the changes that people made. The audit log gets an entry when data was
 * removed or closed, and stands in for Redis where there is none.
 */
async function saveRun(services: MaintenanceServices, run: MaintenanceRun): Promise<void> {
  const savedInRedis = await withRedis(services, (redis) =>
    redis.set(LAST_RUN_REDIS_KEY, JSON.stringify(run)),
  );
  const changedData = run.tasks.some(
    (task) => task.id !== 'spend_check' && (task.count > 0 || (task.warnedCount ?? 0) > 0),
  );
  if (savedInRedis && !changedData) return;

  try {
    await services.repo.recordAdminAuditEvent({
      eventTs: run.finishedAt,
      actorEmail: 'scheduled-checks@system',
      actorRole: 'system',
      action: LAST_RUN_AUDIT_ACTION,
      targetType: 'maintenance',
      targetId: 'scheduled_checks',
      summary: `Scheduled checks: ${describeOutcome(run)}`,
      afterJson: JSON.stringify(run),
    });
  } catch (err) {
    console.error(
      '[Maintenance] The outcome of the scheduled checks could not be saved:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function parseRun(raw: string | null | undefined): MaintenanceRun | null {
  if (!raw) return null;
  try {
    const run = JSON.parse(raw) as MaintenanceRun;
    return Array.isArray(run.tasks) && Number.isFinite(Date.parse(run.finishedAt)) ? run : null;
  } catch {
    return null;
  }
}

/** Returns the latest run of any process, or null when the checks have never run. */
export async function getLastMaintenanceRun(
  services: Pick<MaintenanceServices, 'config' | 'repo' | 'budgetEngine'>,
): Promise<MaintenanceRun | null> {
  const [fromRedis, audit] = await Promise.all([
    withRedis(services, (redis) => redis.get(LAST_RUN_REDIS_KEY)),
    services.repo.listAdminAuditEvents({ action: LAST_RUN_AUDIT_ACTION, limit: 1 }),
  ]);
  return [parseRun(fromRedis), parseRun(audit.events[0]?.afterJson)].reduce(
    (latest, run) =>
      run && (!latest || Date.parse(run.finishedAt) > Date.parse(latest.finishedAt)) ? run : latest,
    null,
  );
}

// ---------------------------------------------------------------------------
// Wording for System Health and the audit log
// ---------------------------------------------------------------------------

const TASK_NAMES: Record<MaintenanceTaskId, string> = {
  spend_check: 'the check for unusual spend',
  prompt_retention: 'the removal of old prompt records',
  topup_expiry: 'the closing of finished top-ups',
  model_reconciliation: 'the LiteLLM model route reconciliation',
  personal_budget_digest: 'the daily personal budget summary',
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function describeOutcome(run: MaintenanceRun): string {
  const failed = run.tasks.filter((task) => !task.ok).map((task) => TASK_NAMES[task.id]);
  if (failed.length > 0) {
    return `${failed.join(' and ')} did not finish`;
  }
  const count = (id: MaintenanceTaskId) => run.tasks.find((task) => task.id === id)?.count ?? 0;
  const spikes = count('spend_check');
  const records = count('prompt_retention');
  const topUps = count('topup_expiry');
  const warnedTopUps = run.tasks.find((task) => task.id === 'topup_expiry')?.warnedCount ?? 0;
  const reconciled = count('model_reconciliation');
  const digest = count('personal_budget_digest');
  const changes = [
    ...(spikes > 0 ? [plural(spikes, 'new spend anomaly', 'new spend anomalies')] : []),
    ...(records > 0 ? [`${plural(records, 'old prompt record', 'old prompt records')} removed`] : []),
    ...(topUps > 0 ? [`${plural(topUps, 'finished top-up', 'finished top-ups')} closed`] : []),
    ...(warnedTopUps > 0
      ? [`${plural(warnedTopUps, 'expiring top-up warning', 'expiring top-up warnings')} sent`]
      : []),
    ...(reconciled > 0
      ? [`${plural(reconciled, 'gateway route item', 'gateway route items')} reconciled`]
      : []),
    ...(digest > 0 ? [`${plural(digest, 'personal alert', 'personal alerts')} summarized`] : []),
  ];
  return changes.length > 0 ? changes.join(', ') : 'nothing needed attention';
}

/** Says in plain words whether the hourly checks are really running. */
export function describeScheduledChecks(
  run: MaintenanceRun | null,
  now: Date = new Date(),
): Pick<ComponentHealthCheck, 'status' | 'detail'> {
  if (!run) {
    return {
      status: 'degraded',
      detail:
        'The scheduled checks have never run, so nobody is told about unusual spend. They should run every hour. Check that the hourly job exists and is turned on.',
    };
  }
  if (now.getTime() - Date.parse(run.finishedAt) > MAINTENANCE_OVERDUE_MS) {
    return {
      status: 'degraded',
      detail: `Last run ${run.finishedAt}, more than 3 hours ago. They should run every hour. Check that the hourly job is turned on.`,
    };
  }
  return {
    status: run.ok ? 'healthy' : 'degraded',
    detail: `Last run ${run.finishedAt}: ${describeOutcome(run)}.${run.ok ? '' : ' The service logs show why.'}`,
  };
}

// ---------------------------------------------------------------------------
// Running inside the server
// ---------------------------------------------------------------------------

/**
 * Runs the checks unless any process already ran them within the last hour. Returns the latest run,
 * whether it is new or not. Uses a Redis distributed lock (`agy:lock:maintenance`) in multi-replica
 * deployments so concurrent Cloud Run instances never duplicate hourly sweeps.
 */
export async function runMaintenanceIfDue(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<MaintenanceRun> {
  const last = await getLastMaintenanceRun(services);
  if (last && now.getTime() - Date.parse(last.finishedAt) < MAINTENANCE_INTERVAL_MS) {
    return last;
  }

  const locked = await withMaintenanceDistributedLock(services, async () => {
    const rechecked = await getLastMaintenanceRun(services);
    if (rechecked && now.getTime() - Date.parse(rechecked.finishedAt) < MAINTENANCE_INTERVAL_MS) {
      return rechecked;
    }
    return runMaintenance(services, { now, _lockHeld: true });
  });
  if (!locked.acquired) {
    return (
      (await getLastMaintenanceRun(services)) ?? {
        ok: true,
        skipped: true,
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        tasks: [],
      }
    );
  }
  return locked.value;
}

export interface StartMaintenanceSchedulerOptions {
  pollIntervalMs?: number;
}

/**
 * Runs the checks every hour inside the server, for installations without Cloud Scheduler.
 * Off in tests and when `DISABLE_IN_PROCESS_MAINTENANCE=true`.
 */
export function startMaintenanceScheduler(
  services: MaintenanceServices,
  options: StartMaintenanceSchedulerOptions = {},
): { stop: () => void } {
  if (
    services.config.nodeEnv === 'test' ||
    process.env.DISABLE_IN_PROCESS_MAINTENANCE === 'true'
  ) {
    return { stop: () => {} };
  }

  const pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  let inFlight = false;
  let nextDueMs = 0;

  const timer = setInterval(() => {
    if (inFlight || Date.now() < nextDueMs) return;
    inFlight = true;
    void runMaintenanceIfDue(services)
      .then((latest) => {
        nextDueMs = Date.parse(latest.finishedAt) + MAINTENANCE_INTERVAL_MS;
      })
      .catch((err) => {
        console.error(
          '[Maintenance] The scheduled checks could not start:',
          err instanceof Error ? err.message : String(err),
        );
      })
      .finally(() => {
        inFlight = false;
      });
  }, pollIntervalMs);
  timer.unref();

  return { stop: () => clearInterval(timer) };
}
