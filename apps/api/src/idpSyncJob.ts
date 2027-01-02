import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IdpRoleManagementMode, IdpSyncMode } from '@agy/shared';
import { isPostgresUrl, isStandaloneIdpProvider, loadConfig, type AppConfig } from './config.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from './db/repository.js';
import { BigQueryTelemetryService } from './services/bigqueryTelemetry.js';
import { BudgetEngine } from './services/budgetEngine.js';
import { IdpAdapter, type DetailedIdpSyncResult } from './services/idpAdapter.js';
import {
  IDP_AUTO_SYNC_LOCK_JOB,
  IDP_SYNC_JOB_LOCK_TTL_SECONDS,
} from './services/idpAutoSyncScheduler.js';
import {
  IdpDirectorySyncService,
  type IdpDirectorySyncOptions,
} from './services/idpDirectorySync.js';
import { LiteLlmClient } from './services/litellmClient.js';

/**
 * Standalone Cloud Run Job entrypoint for scheduled 15-minute IdP directory
 * reconciliation and immediate virtual key revocation for offboarded users.
 *
 * Used when the Control Plane web console is protected by Cloud Run built-in IAP
 * (where Cloud Scheduler HTTP OIDC tokens targeting *.run.app receive HTTP 401)
 * or inside strict VPC-SC perimeters.
 */
export interface IdpSyncJobResult extends DetailedIdpSyncResult {
  roleManagementMode: IdpRoleManagementMode;
  skippedDueToLock?: boolean;
}

export class IdpDirectoryReadError extends Error {
  public readonly result: DetailedIdpSyncResult;

  constructor(message: string, result: DetailedIdpSyncResult) {
    super(message);
    this.name = 'IdpDirectoryReadError';
    this.result = result;
  }
}

export async function runIdpSyncJob(
  configOverrides: Partial<AppConfig> = {},
  syncOptions: IdpDirectorySyncOptions = {},
): Promise<IdpSyncJobResult> {
  const config = loadConfig(configOverrides);
  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl, {
        ...(config.pgCaCert ? { sslCaCert: config.pgCaCert } : {}),
        ...(config.pgSslMode ? { sslMode: config.pgSslMode } : {}),
      })
    : new SqliteControlPlaneRepository(config.sqlitePath);
  const bqTelemetry = new BigQueryTelemetryService(config);
  const budgetEngine = new BudgetEngine(repo, config, undefined, bqTelemetry);

  try {
    const skipSchemaInit = process.env.SKIP_SCHEMA_INIT?.trim().toLowerCase() !== 'false';
    await repo.init({ skipSchemaInit });
    await budgetEngine.init();
    const [idpConfig, allSources] = await Promise.all([
      repo.getIdpConfig(),
      repo.listIdpSources(),
    ]);
    const roleManagementMode = idpConfig.roleManagementMode ?? 'platform_managed';

    const lock = await budgetEngine.acquireDistributedLock(
      IDP_AUTO_SYNC_LOCK_JOB,
      IDP_SYNC_JOB_LOCK_TTL_SECONDS,
      { failClosed: true },
    );
    if (!lock.acquired) {
      const skippedMode: IdpSyncMode = isStandaloneIdpProvider(idpConfig.activeProvider)
        ? 'standalone_local'
        : idpConfig.lastSyncMode === 'directory_api_live'
          ? 'directory_api_live'
          : 'jit_claims_only';
      return {
        provider: idpConfig.activeProvider,
        syncMode: skippedMode,
        roleManagementMode,
        syncedAt: new Date().toISOString(),
        groupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? 0,
        usersChecked: 0,
        usersCreated: 0,
        usersUpdated: 0,
        usersOffboarded: 0,
        keysRevoked: 0,
        warning: 'Skipped directory sync because another sync run already holds the lock.',
        actionRequired: null,
        plannedActions: [],
        skippedDueToLock: true,
      };
    }

    let result: DetailedIdpSyncResult;
    try {
      const idpAdapter = new IdpAdapter(config, repo);
      const litellmClient = new LiteLlmClient(config);
      const directorySyncService = new IdpDirectorySyncService(config, syncOptions);
      directorySyncService.registerSourceSecretRefs(allSources);
      result = await idpAdapter.runDirectorySync(
        repo,
        litellmClient,
        budgetEngine,
        config,
        directorySyncService,
        { syncAllSources: true, lockAlreadyHeld: true },
      );
    } catch (err) {
      const nowIso = new Date().toISOString();
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      try {
        const primarySource = allSources.find((s) => s.isPrimary) ?? allSources[0] ?? null;
        if (primarySource && !isStandaloneIdpProvider(primarySource.provider)) {
          await repo.updateIdpSource(primarySource.sourceId, {
            lastSyncFailedAt: primarySource.lastSyncFailedAt ?? nowIso,
            lastSyncError: message,
          });
        }
        if (!isStandaloneIdpProvider(idpConfig.activeProvider)) {
          await repo.updateIdpConfigSyncDiagnostics({
            lastSyncMode: idpConfig.lastSyncMode ?? 'jit_claims_only',
            lastSyncGroupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? null,
            lastOffboardSkippedReason: idpConfig.lastOffboardSkippedReason ?? null,
            lastSyncFailedAt: idpConfig.lastSyncFailedAt ?? nowIso,
            lastSyncError: message,
          });
        }
      } catch (persistErr) {
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            event: 'idp_directory_sync_failure_record_error',
            source: 'cloud_run_job',
            error: persistErr instanceof Error ? persistErr.message : String(persistErr),
          }),
        );
      }
      throw err;
    } finally {
      await budgetEngine.releaseDistributedLock(IDP_AUTO_SYNC_LOCK_JOB, lock.token);
    }

    if (result.directoryReadFailed) {
      throw new IdpDirectoryReadError(
        result.directoryReadError ||
          result.warning ||
          'Enabled identity directory could not be read.',
        result,
      );
    }

    return {
      ...result,
      roleManagementMode,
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
  runIdpSyncJob()
    .then((result) => {
      console.log(
        JSON.stringify({
          severity: 'INFO',
          event: result.skippedDueToLock
            ? 'idp_directory_sync_skipped_locked'
            : 'idp_directory_sync_completed',
          source: 'cloud_run_job',
          ...result,
          roleManagementMode: result.roleManagementMode,
          usersOffboarded: result.usersOffboarded,
        }),
      );
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          severity: 'ERROR',
          event: 'idp_directory_sync_failed',
          source: 'cloud_run_job',
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof IdpDirectoryReadError
            ? {
                provider: err.result.provider,
                syncMode: err.result.syncMode,
                directoryReadFailed: true,
                usersOffboarded: err.result.usersOffboarded,
                warning: err.result.warning,
              }
            : {}),
        }),
      );
      process.exit(1);
    });
}
