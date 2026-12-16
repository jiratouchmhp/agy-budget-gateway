import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { isPostgresUrl, loadConfig, type AppConfig } from './config.js';
import { bootstrapProductionData, type BootstrapProductionResult } from './db/bootstrap.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from './db/repository.js';
import { BudgetEngine, buildRedisOptions } from './services/budgetEngine.js';

const SCOPED_REDIS_PREFIXES = [
  'agy:policy:',
  'agy:spend:',
  'agy:inflight:',
  'agy:alerted:',
  'agy:model:',
  'agy:ops:',
  'agy:alerts:',
] as const;

export interface BootstrapResetJobResult extends BootstrapProductionResult {
  redisKeysDeleted: number;
  policiesSyncedToRedis: boolean;
  organizationName: string | null;
  businessUnitNames: string[];
  teamCount: number;
  userCount: number;
  idpActiveProvider: string;
  idpGcpDomain: string;
  idpGcpCustomerId: string;
}

/**
 * Deletes ONLY `agy:policy:*`, `agy:spend:*`, `agy:inflight:*`, and `agy:alerted:*`
 * keys via incremental `SCAN` — never runs `FLUSHALL` or `FLUSHDB`.
 */
async function flushScopedAgyRedisKeys(config: AppConfig): Promise<number> {
  if (!config.redisUrl) {
    return 0;
  }
  const client = new Redis(config.redisUrl, buildRedisOptions(config));
  client.on('error', () => {
    // Handled via awaited command errors below
  });
  let deleted = 0;
  try {
    await client.connect();
    let cursor = '0';
    do {
      const [nextCursor, keys] = await client.scan(cursor, 'MATCH', 'agy:*', 'COUNT', 200);
      cursor = nextCursor;
      const scoped = keys.filter((k) =>
        SCOPED_REDIS_PREFIXES.some((prefix) => k.startsWith(prefix)),
      );
      if (scoped.length > 0) {
        deleted += await client.del(...scoped);
      }
    } while (cursor !== '0');
    return deleted;
  } finally {
    await client.quit().catch(() => {
      client.disconnect();
    });
  }
}

/**
 * Guards against accidental destructive reset executions in production.
 * Requires `CONFIRM_RESET` to match `GCP_PROJECT_ID` (or `GOOGLE_CLOUD_PROJECT`)
 * or `FORCE_RESET_CONFIRMED=true` whenever `NODE_ENV=production`.
 */
function assertBootstrapResetConfirmed(config: AppConfig): void {
  const env = process.env;
  const confirmReset = env.CONFIRM_RESET?.trim() ?? '';
  const expectedProject =
    env.GCP_PROJECT_ID?.trim() || env.GOOGLE_CLOUD_PROJECT?.trim() || '';
  const forceConfirmed =
    (env.FORCE_RESET_CONFIRMED?.trim().toLowerCase() ?? '') === 'true';

  if (config.nodeEnv === 'production') {
    if (expectedProject) {
      if (confirmReset !== expectedProject && !forceConfirmed) {
        throw new Error(
          `Refusing destructive bootstrap reset in production: set CONFIRM_RESET=${expectedProject} (or FORCE_RESET_CONFIRMED=true) to confirm.`,
        );
      }
      return;
    }
    if (!forceConfirmed && confirmReset !== 'FORCE_RESET_CONFIRMED') {
      throw new Error(
        'Refusing destructive bootstrap reset in production: set CONFIRM_RESET=<GCP_PROJECT_ID> or FORCE_RESET_CONFIRMED=true to confirm.',
      );
    }
    return;
  }

  if (confirmReset && expectedProject && confirmReset !== expectedProject && !forceConfirmed) {
    throw new Error(
      `CONFIRM_RESET mismatch: expected '${expectedProject}' to match GCP_PROJECT_ID.`,
    );
  }
}

/**
 * Standalone Cloud Run Job entrypoint that cleanly resets legacy `agy_control_plane`
 * operational tables (preserving append-only `admin_audit_events`), flushes scoped `agy:*`
 * Redis budget keys, runs `bootstrapProductionData`, records an explicit
 * `system.bootstrap_reset` admin audit entry, and syncs all starter policies to Memorystore Redis.
 *
 * Strictly scoped to `agy_control_plane` tables and `agy:*` Redis keys — NEVER touches
 * LiteLLM schema tables or non-`agy-*` resources.
 */
export async function runBootstrapResetJob(
  configOverrides: Partial<AppConfig> = {},
): Promise<BootstrapResetJobResult> {
  const config = loadConfig({ ...configOverrides, seedMode: 'bootstrap' });
  assertBootstrapResetConfirmed(config);

  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl)
    : new SqliteControlPlaneRepository(config.sqlitePath);

  const budgetEngine = new BudgetEngine(repo, config);
  try {
    const result = await repo.withBootstrapLock(async () => {
      await repo.init();
      await repo.resetAllControlPlaneTables();
      const redisKeysDeleted = await flushScopedAgyRedisKeys(config);
      const bootstrapResult = await bootstrapProductionData(repo, config);
      const [orgs, bus, teams, users, idpConfig] = await Promise.all([
        repo.listOrganizations(),
        repo.listBusinessUnits(),
        repo.listTeams(),
        repo.listUsers(),
        repo.getIdpConfig(),
      ]);

      const actorEmail =
        config.bootstrapAdminEmail ||
        process.env.RESET_ACTOR_EMAIL?.trim().toLowerCase() ||
        'system-bootstrap-reset@internal';
      await repo.recordAdminAuditEvent({
        actorEmail,
        actorRole: 'org_admin',
        action: 'system.bootstrap_reset',
        targetType: 'system',
        targetId: 'control_plane',
        summary: `Reset operational control plane tables (${redisKeysDeleted} Redis keys deleted) and re-bootstrapped org '${orgs[0]?.name ?? 'none'}'`,
        afterJson: JSON.stringify({
          redisKeysDeleted,
          seededHierarchy: bootstrapResult.seededHierarchy,
          organizationName: orgs[0]?.name ?? null,
          buCount: bus.length,
          teamCount: teams.length,
          userCount: users.length,
          idpActiveProvider: idpConfig.activeProvider,
        }),
      });

      return {
        redisKeysDeleted,
        bootstrapResult,
        organizationName: orgs[0]?.name ?? null,
        businessUnitNames: bus.map((b) => b.name),
        teamCount: teams.length,
        userCount: users.length,
        idpActiveProvider: idpConfig.activeProvider,
        idpGcpDomain: idpConfig.gcpDomain,
        idpGcpCustomerId: idpConfig.gcpCustomerId,
      };
    });

    await budgetEngine.init();
    await budgetEngine.syncAllPoliciesToRedis();

    return {
      ...result.bootstrapResult,
      redisKeysDeleted: result.redisKeysDeleted,
      policiesSyncedToRedis: budgetEngine.policiesSynced,
      organizationName: result.organizationName,
      businessUnitNames: result.businessUnitNames,
      teamCount: result.teamCount,
      userCount: result.userCount,
      idpActiveProvider: result.idpActiveProvider,
      idpGcpDomain: result.idpGcpDomain,
      idpGcpCustomerId: result.idpGcpCustomerId,
    };
  } finally {
    await budgetEngine.close();
    await repo.close();
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const current = fs.realpathSync(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync(process.argv[1]);
    return current === entry;
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  runBootstrapResetJob()
    .then((result) => {
      console.log(
        JSON.stringify({
          severity: 'INFO',
          event: 'bootstrap_reset_job_completed',
          ...result,
        }),
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          severity: 'ERROR',
          event: 'bootstrap_reset_job_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      process.exit(1);
    });
}
