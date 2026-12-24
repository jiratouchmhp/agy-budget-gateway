import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IdpRoleManagementMode, IdpSyncResult } from '@agy/shared';
import { isPostgresUrl, loadConfig, type AppConfig } from './config.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from './db/repository.js';
import { BudgetEngine } from './services/budgetEngine.js';
import { IdpAdapter } from './services/idpAdapter.js';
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
export interface IdpSyncJobResult extends IdpSyncResult {
  roleManagementMode: IdpRoleManagementMode;
}

export async function runIdpSyncJob(
  configOverrides: Partial<AppConfig> = {},
  syncOptions: IdpDirectorySyncOptions = {},
): Promise<IdpSyncJobResult> {
  const config = loadConfig(configOverrides);
  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl)
    : new SqliteControlPlaneRepository(config.sqlitePath);
  const budgetEngine = new BudgetEngine(repo, config);

  try {
    await repo.init();
    await budgetEngine.init();
    const [idpConfig, allSources] = await Promise.all([
      repo.getIdpConfig(),
      repo.listIdpSources(),
    ]);
    const idpAdapter = new IdpAdapter(config, repo);
    const litellmClient = new LiteLlmClient(config);
    const directorySyncService = new IdpDirectorySyncService(config, syncOptions);
    directorySyncService.registerSourceSecretRefs(allSources);
    const result = await idpAdapter.runDirectorySync(
      repo,
      litellmClient,
      budgetEngine,
      config,
      directorySyncService,
      { syncAllSources: true },
    );
    return {
      ...result,
      roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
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
          event: 'idp_directory_sync_completed',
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
        }),
      );
      process.exit(1);
    });
}
