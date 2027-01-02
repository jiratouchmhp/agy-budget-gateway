import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPostgresUrl, loadConfig, type AppConfig } from './config.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from './db/repository.js';
import { BigQueryTelemetryService } from './services/bigqueryTelemetry.js';
import { BudgetEngine } from './services/budgetEngine.js';
import { LiteLlmClient } from './services/litellmClient.js';
import { runMaintenance, type MaintenanceRun } from './services/maintenance.js';
import { resolveSessionSecret } from './services/sessionAuth.js';

/**
 * Entry point of the hourly Cloud Run job. It checks for unusual spend, removes prompt records past
 * their retention, closes finished top-ups, and reconciles LiteLLM model routes & Redis parity.
 * The job ends with an error code when any of them failed, so Cloud Run marks the execution as
 * failed and Cloud Monitoring can raise an alert.
 */
export async function runMaintenanceJob(
  configOverrides: Partial<AppConfig> = {},
): Promise<MaintenanceRun> {
  const config = loadConfig(configOverrides);
  const sessionSecret = resolveSessionSecret(config);
  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl, {
        ...(config.pgCaCert ? { sslCaCert: config.pgCaCert } : {}),
        ...(config.pgSslMode ? { sslMode: config.pgSslMode } : {}),
      })
    : new SqliteControlPlaneRepository(config.sqlitePath);
  const litellmClient = new LiteLlmClient(config);
  const bqTelemetry = new BigQueryTelemetryService(config);
  const budgetEngine = config.redisUrl
    ? new BudgetEngine(repo, config, undefined, bqTelemetry)
    : undefined;

  try {
    const skipSchemaInit = process.env.SKIP_SCHEMA_INIT?.trim().toLowerCase() !== 'false';
    await repo.init({ skipSchemaInit });
    if (budgetEngine) {
      await budgetEngine.init();
    }
    return await runMaintenance({
      config,
      repo,
      bqTelemetry,
      litellmClient,
      budgetEngine,
      sessionSecret,
    });
  } finally {
    if (budgetEngine) {
      await budgetEngine.close();
    }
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
  runMaintenanceJob()
    .then((run) => {
      const line = JSON.stringify({
        severity: run.ok ? 'INFO' : 'ERROR',
        event: run.ok ? (run.skipped ? 'maintenance_skipped' : 'maintenance_completed') : 'maintenance_failed',
        source: 'cloud_run_job',
        ...run,
      });
      if (run.ok) console.log(line);
      else console.error(line);
      process.exit(run.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          severity: 'ERROR',
          event: 'maintenance_failed',
          source: 'cloud_run_job',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      process.exit(1);
    });
}
