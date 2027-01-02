import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import {
  SendFinOpsDigestInputSchema,
  type SendDigestResponse,
  type UsageTimeRange,
  type User,
} from '@agy/shared';
import { isPostgresUrl, loadConfig, type AppConfig } from './config.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from './db/repository.js';
import { setAuthenticatedUser, type AppServices } from './routes/context.js';
import { registerFinOpsRoutes } from './routes/finops.js';
import { BigQueryTelemetryService } from './services/bigqueryTelemetry.js';
import { BrokerCryptoService } from './services/brokerCrypto.js';
import { BudgetEngine } from './services/budgetEngine.js';
import { CloudTraceClient } from './services/cloudTraceClient.js';
import { EvalRunnerJob } from './services/evalRunnerJob.js';
import { IdpAdapter } from './services/idpAdapter.js';
import { IdpDirectorySyncService } from './services/idpDirectorySync.js';
import { LiteLlmClient } from './services/litellmClient.js';
import { resolveSessionSecret } from './services/sessionAuth.js';

export interface FinopsDigestJobInput {
  target?: 'slack' | 'teams' | 'all';
  scopeType?: 'org' | 'bu' | 'team';
  scopeId?: string;
  range?: UsageTimeRange;
  month?: string;
}

export interface FinopsDigestJobOptions {
  configOverrides?: Partial<AppConfig>;
  actorEmail?: string;
  throwOnFailure?: boolean;
}

export interface FinopsDigestJobResult {
  ok: boolean;
  statusCode: number;
  sentAt?: string;
  deliveries: SendDigestResponse['deliveries'];
  digest?: SendDigestResponse['digest'];
  code?: string;
  error?: string;
}

export class FinopsDigestJobError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly result: FinopsDigestJobResult;

  constructor(message: string, result: FinopsDigestJobResult) {
    super(message);
    this.name = 'FinopsDigestJobError';
    this.statusCode = result.statusCode;
    this.code = result.code ?? 'FINOPS_DIGEST_FAILED';
    this.result = result;
  }
}

function createUnavailableBrokerCrypto(): BrokerCryptoService {
  return new Proxy({} as BrokerCryptoService, {
    get(_target, prop) {
      throw new Error(
        `BrokerCryptoService.${String(prop)} is not configured for finopsDigestJob (no broker signing key mounted).`,
      );
    },
  });
}

function hasConfiguredBrokerSigningKey(config: AppConfig): boolean {
  return Boolean(
    config.brokerSigningPrivateKeyPem.trim() || process.env.BROKER_SIGNING_KEYS_JSON?.trim(),
  );
}

/**
 * Standalone Cloud Run Job entrypoint for sending the scheduled weekly FinOps digest
 * to configured Slack and/or Microsoft Teams webhooks.
 *
 * Unlike the legacy inline `buildApp({ authMode: 'dev_open' })` fallback, this runner:
 *   - never enables `dev_open` authentication or opens a listening TCP socket,
 *   - defaults `SKIP_SCHEMA_INIT=true` (matching `maintenanceJob` and `idpSyncJob`) so
 *     scheduled runs do not contend on schema DDL advisory locks, and
 *   - executes only `POST /api/v1/analytics/digest/send` via in-memory Fastify injection
 *     with an explicit internal service-account actor for audit logging.
 */
export async function runFinopsDigestJob(
  input: FinopsDigestJobInput = {},
  options: FinopsDigestJobOptions = {},
): Promise<FinopsDigestJobResult> {
  const parsedInput = SendFinOpsDigestInputSchema.parse({
    target: input.target ?? 'all',
    range: input.range ?? '7d',
    ...(input.scopeType ? { scopeType: input.scopeType } : {}),
    ...(input.scopeId ? { scopeId: input.scopeId } : {}),
    ...(input.month ? { month: input.month } : {}),
  });

  const config = loadConfig({
    seedMode: 'none',
    syncPublicHostsFromEnv: false,
    ...options.configOverrides,
  });
  const sessionSecret = resolveSessionSecret(config);
  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl, {
        ...(config.pgCaCert ? { sslCaCert: config.pgCaCert } : {}),
        ...(config.pgSslMode ? { sslMode: config.pgSslMode } : {}),
      })
    : new SqliteControlPlaneRepository(config.sqlitePath);
  const bqTelemetry = new BigQueryTelemetryService(config);
  const budgetEngine = new BudgetEngine(repo, config, undefined, bqTelemetry);
  const app = Fastify({ logger: false, disableRequestLogging: true });
  const throwOnFailure = options.throwOnFailure ?? true;

  try {
    const skipSchemaInit = process.env.SKIP_SCHEMA_INIT?.trim().toLowerCase() !== 'false';
    await repo.init({ skipSchemaInit });
    await budgetEngine.init();

    const orgs = await repo.listOrganizations();
    const nowIso = new Date().toISOString();
    const actorEmail =
      options.actorEmail?.trim().toLowerCase() ||
      process.env.FINOPS_DIGEST_ACTOR_EMAIL?.trim().toLowerCase() ||
      'system-finops-digest@internal';
    const systemActor: User = {
      userId: 'system-finops-digest',
      idpProvider: 'standalone_local',
      idpSubject: 'system-finops-digest',
      email: actorEmail,
      displayName: 'Weekly FinOps Digest Job',
      orgId: orgs[0]?.orgId ?? 'org-default',
      buId: 'system',
      teamId: 'system',
      role: 'org_admin',
      status: 'active',
      lastIdpSyncAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const brokerCrypto = hasConfiguredBrokerSigningKey(config)
      ? new BrokerCryptoService(config)
      : createUnavailableBrokerCrypto();

    const services: AppServices = {
      config,
      repo,
      budgetEngine,
      brokerCrypto,
      idpAdapter: new IdpAdapter(config, repo),
      idpDirectorySync: new IdpDirectorySyncService(config),
      litellmClient: new LiteLlmClient(config),
      bqTelemetry,
      cloudTraceClient: new CloudTraceClient(),
      evalRunnerJob: new EvalRunnerJob(config.evalRunnerJob),
      sessionSecret,
    };

    app.addHook('preHandler', async (req) => {
      setAuthenticatedUser(req, systemActor, 'oidc');
    });
    registerFinOpsRoutes(app, services);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/analytics/digest/send',
      payload: parsedInput,
    });

    let body: Partial<SendDigestResponse> & { error?: string; code?: string } = {};
    try {
      body = res.json() as Partial<SendDigestResponse> & { error?: string; code?: string };
    } catch {
      body = { error: res.body || `Unexpected empty response (HTTP ${res.statusCode})` };
    }

    const isHttpOk = res.statusCode >= 200 && res.statusCode < 300;
    const deliveries = Array.isArray(body.deliveries) ? body.deliveries : [];
    const ok = isHttpOk && body.ok !== false;
    const result: FinopsDigestJobResult = {
      ok,
      statusCode: res.statusCode,
      ...(body.sentAt ? { sentAt: body.sentAt } : {}),
      deliveries,
      ...(body.digest ? { digest: body.digest } : {}),
      ...(body.code ? { code: body.code } : {}),
      ...(body.error ? { error: body.error } : {}),
    };

    if (!ok && throwOnFailure) {
      const failedChannels = deliveries
        .filter((d) => !d.ok)
        .map((d) => `${d.channel}: ${d.message}`)
        .join('; ');
      const message =
        body.error ||
        (failedChannels
          ? `FinOps digest delivery failed (${failedChannels})`
          : `FinOps digest failed with HTTP ${res.statusCode}`);
      throw new FinopsDigestJobError(message, result);
    }

    return result;
  } finally {
    await app.close().catch(() => {});
    await budgetEngine.close().catch(() => {});
    await repo.close().catch(() => {});
  }
}

function readCliEnvInput(): FinopsDigestJobInput {
  const target = process.env.FINOPS_DIGEST_TARGET?.trim() as FinopsDigestJobInput['target'];
  const range = process.env.FINOPS_DIGEST_RANGE?.trim() as UsageTimeRange | undefined;
  const scopeType = process.env.FINOPS_DIGEST_SCOPE_TYPE?.trim() as FinopsDigestJobInput['scopeType'];
  const scopeId = process.env.FINOPS_DIGEST_SCOPE_ID?.trim();
  const month = process.env.FINOPS_DIGEST_MONTH?.trim();
  return {
    ...(target ? { target } : { target: 'all' }),
    ...(range ? { range } : { range: '7d' }),
    ...(scopeType ? { scopeType } : {}),
    ...(scopeId ? { scopeId } : {}),
    ...(month ? { month } : {}),
  };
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
  runFinopsDigestJob(readCliEnvInput())
    .then((result) => {
      console.log(
        JSON.stringify({
          severity: 'INFO',
          event: 'weekly_finops_digest_completed',
          source: 'cloud_run_job',
          ...result,
        }),
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          severity: 'ERROR',
          event: 'weekly_finops_digest_failed',
          source: 'cloud_run_job',
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof FinopsDigestJobError
            ? {
                statusCode: err.statusCode,
                code: err.code,
                deliveries: err.result.deliveries,
              }
            : {}),
        }),
      );
      process.exit(1);
    });
}
