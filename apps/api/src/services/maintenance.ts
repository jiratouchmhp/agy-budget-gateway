import { Redis } from 'ioredis';
import { resolveModelAlias, type ComponentHealthCheck } from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import { evaluateAndPersistSeasonalAnomalies } from './anomalyDetector.js';
import { buildRedisOptions } from './budgetEngine.js';

/**
 * The checks that must happen without anyone pressing a button: unusual spend, old prompt records,
 * and finished top-ups. A Cloud Run job starts them every hour (`maintenanceJob.ts`). The server does
 * it itself where no scheduler is available.
 */

const MINUTE_MS = 60_000;
const MAINTENANCE_INTERVAL_MS = 60 * MINUTE_MS;
const MAINTENANCE_OVERDUE_MS = 3 * 60 * MINUTE_MS;
const DEFAULT_POLL_INTERVAL_MS = MINUTE_MS;

const LAST_RUN_REDIS_KEY = 'agy:maintenance:last_run';
const LAST_RUN_AUDIT_ACTION = 'maintenance.run';

export type MaintenanceServices = Pick<AppServices, 'config' | 'repo' | 'bqTelemetry'> &
  Partial<Pick<AppServices, 'litellmClient' | 'budgetEngine'>>;

export type MaintenanceTaskId =
  | 'spend_check'
  | 'prompt_retention'
  | 'topup_expiry'
  | 'model_reconciliation';

export interface MaintenanceTaskResult {
  id: MaintenanceTaskId;
  ok: boolean;
  /** New spend anomalies, prompt records removed, or top-ups closed. */
  count: number;
  error?: string;
}

export interface MaintenanceRun {
  ok: boolean;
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

async function reconcileModelsAndGateway(services: MaintenanceServices): Promise<number> {
  let reapedProbes = 0;
  let driftCount = 0;

  if (services.litellmClient?.isRemote) {
    const detailedModels = await services.litellmClient.listDetailedModels();
    if (detailedModels) {
      // 1. Reap any orphaned ephemeral `__agy_probe_*` deployments from legacy/interrupted probes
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
        }
      }

      // 2. Measure drift between enabled non-draft catalog models and live Gateway routes
      const catalogModels = await services.repo.listModels();
      const servedById = new Set(
        detailedModels.map((d) => d.litellmModelId).filter((id): id is string => Boolean(id)),
      );
      const servedByName = new Set<string>();
      for (const d of detailedModels) {
        servedByName.add(d.modelName);
        servedByName.add(resolveModelAlias(d.modelName));
      }

      const driftedModelIds: string[] = [];
      for (const model of catalogModels) {
        if (!model.enabled || (model.lifecycleStatus ?? 'active') === 'draft') continue;
        const matched =
          (model.litellmModelId && servedById.has(model.litellmModelId)) ||
          servedByName.has(model.modelId) ||
          servedByName.has(resolveModelAlias(model.modelId));
        if (!matched) {
          driftedModelIds.push(model.modelId);
        }
      }
      driftCount = driftedModelIds.length;

      if (reapedProbes > 0 || driftCount > 0) {
        console.warn(
          JSON.stringify({
            severity: driftCount > 0 ? 'WARNING' : 'INFO',
            event: 'maintenance_model_reconciliation',
            reapedProbes,
            driftCount,
            driftedModelIds,
          }),
        );
      }
    }
  }

  // 3. Refresh Redis `agy:model:*` parity from durable catalog
  if (services.budgetEngine) {
    await services.budgetEngine.syncAllModelsToRedis();
  }

  return reapedProbes + driftCount;
}

/**
 * Runs every check once and records the outcome for System Health. A check that fails is reported in
 * the result and never stops the others.
 */
export async function runMaintenance(
  services: MaintenanceServices,
  options: { now?: Date } = {},
): Promise<MaintenanceRun> {
  const now = options.now ?? new Date();
  const clockStart = Date.now();

  const tasks = [
    await runTask('spend_check', async () => {
      const sweep = await evaluateAndPersistSeasonalAnomalies(services, { now });
      return sweep.newlyPersistedCount;
    }),
    await runTask('prompt_retention', async () => {
      const { promptAuditRetentionDays } = await services.repo.getOpsSettings();
      return services.repo.purgeExpiredSocAuditEvents(promptAuditRetentionDays);
    }),
    await runTask('topup_expiry', () => services.repo.expireApprovedTopUps(now)),
    await runTask('model_reconciliation', () => reconcileModelsAndGateway(services)),
  ];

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
  config: MaintenanceServices['config'],
  use: (redis: Redis) => Promise<T>,
): Promise<T | null> {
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
  const savedInRedis = await withRedis(services.config, (redis) =>
    redis.set(LAST_RUN_REDIS_KEY, JSON.stringify(run)),
  );
  const changedData = run.tasks.some((task) => task.id !== 'spend_check' && task.count > 0);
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
  services: Pick<MaintenanceServices, 'config' | 'repo'>,
): Promise<MaintenanceRun | null> {
  const [fromRedis, audit] = await Promise.all([
    withRedis(services.config, (redis) => redis.get(LAST_RUN_REDIS_KEY)),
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
  const reconciled = count('model_reconciliation');
  const changes = [
    ...(spikes > 0 ? [plural(spikes, 'new spend anomaly', 'new spend anomalies')] : []),
    ...(records > 0 ? [`${plural(records, 'old prompt record', 'old prompt records')} removed`] : []),
    ...(topUps > 0 ? [`${plural(topUps, 'finished top-up', 'finished top-ups')} closed`] : []),
    ...(reconciled > 0
      ? [`${plural(reconciled, 'gateway route item', 'gateway route items')} reconciled`]
      : []),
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
 * whether it is new or not.
 */
export async function runMaintenanceIfDue(
  services: MaintenanceServices,
  now: Date = new Date(),
): Promise<MaintenanceRun> {
  const last = await getLastMaintenanceRun(services);
  if (last && now.getTime() - Date.parse(last.finishedAt) < MAINTENANCE_INTERVAL_MS) {
    return last;
  }
  return runMaintenance(services, { now });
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
