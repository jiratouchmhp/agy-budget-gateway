import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { isPostgresUrl, loadConfig, type AppConfig } from './config.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from './db/repository.js';
import { seedIfEmpty } from './db/seed.js';
import { BudgetEngine } from './services/budgetEngine.js';
import { IdpAdapter } from './services/idpAdapter.js';
import { LiteLlmClient } from './services/litellmClient.js';
import type { AppServices } from './routes/context.js';
import { registerHierarchyRoutes } from './routes/hierarchy.js';
import { registerIdentityRoutes } from './routes/identity.js';
import { registerLiveGatewayRoutes } from './routes/liveGateway.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerModelAndOpsRoutes } from './routes/models.js';
import { registerOverviewRoutes } from './routes/overview.js';
import { registerPortalRoutes } from './routes/portal.js';
import { registerTopUpRoutes } from './routes/topups.js';

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
}

const EXPOSED_AGY_HEADERS = [
  'X-AGY-Budget-Action',
  'X-AGY-Requested-Model',
  'X-AGY-Served-Model',
  'X-AGY-Triggered-Scope',
  'X-AGY-Model-Armor-Verdict',
  'X-AGY-Model-Armor-Findings',
  'X-AGY-Trace-Id',
  'X-AGY-Request-Id',
  'X-AGY-Cost-Usd',
  'X-AGY-Cache-Savings-Usd',
];

export async function buildApp(configOverrides: Partial<AppConfig> = {}): Promise<BuiltApp> {
  const config = loadConfig(configOverrides);

  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl)
    : new SqliteControlPlaneRepository(config.sqlitePath);

  await repo.init();
  if (config.seedIfEmpty) {
    await seedIfEmpty(repo, config);
  }

  const budgetEngine = new BudgetEngine(repo, config);
  await budgetEngine.init();

  const idpAdapter = new IdpAdapter(config);
  const litellmClient = new LiteLlmClient(config);

  const services: AppServices = {
    config,
    repo,
    budgetEngine,
    idpAdapter,
    litellmClient,
  };

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
    exposedHeaders: EXPOSED_AGY_HEADERS,
  });

  // Global error handler returning structured JSON API errors
  app.setErrorHandler((err, _req, reply) => {
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    if (statusCode >= 500) {
      app.log.error(err);
    }
    return reply.code(statusCode).send({
      error: message,
      code: (err as { code?: string }).code ?? (statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST'),
    });
  });

  // Healthcheck
  app.get('/healthz', async () => {
    return {
      status: 'ok',
      service: 'agy-control-plane',
      dbDriver: repo.driver,
      redisMode: budgetEngine.mode,
      litellmMode: litellmClient.isRemote ? 'remote' : 'local',
      timestamp: new Date().toISOString(),
    };
  });

  // Register Control Plane REST API + Live Gateway Routes
  registerOverviewRoutes(app, services);
  registerHierarchyRoutes(app, services);
  registerModelAndOpsRoutes(app, services);
  registerTopUpRoutes(app, services);
  registerIdentityRoutes(app, services);
  registerPortalRoutes(app, services);
  registerLogRoutes(app, services);
  registerLiveGatewayRoutes(app, services);

  // Serve built React SPA (`apps/web/dist`) + client-side history fallback when available
  const webIndexPath = path.join(config.webDistDir, 'index.html');
  if (fs.existsSync(webIndexPath)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((req, reply) => {
      const url = req.url || '';
      if (
        req.method === 'GET' &&
        !url.startsWith('/api/') &&
        !url.startsWith('/gateway/') &&
        !url.startsWith('/healthz')
      ) {
        return reply.type('text/html; charset=utf-8').sendFile('index.html');
      }
      return reply.code(404).send({
        error: `Route ${req.method} ${url} not found`,
        code: 'NOT_FOUND',
      });
    });
  } else {
    app.setNotFoundHandler((req, reply) => {
      return reply.code(404).send({
        error: `Route ${req.method} ${req.url} not found`,
        code: 'NOT_FOUND',
      });
    });
  }

  app.addHook('onClose', async () => {
    await budgetEngine.close();
    await repo.close();
  });

  return { app, services };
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
  const start = async () => {
    const { app, services } = await buildApp();
    const shutdown = async (signal: string) => {
      app.log.info({ signal }, 'Shutting down Antigravity Control Plane');
      await app.close();
      process.exit(0);
    };
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('SIGINT', () => void shutdown('SIGINT'));

    await app.listen({
      port: services.config.port,
      host: services.config.host,
    });
  };

  start().catch((err) => {
    console.error('Failed to start @agy/api server:', err);
    process.exit(1);
  });
}
