import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EvalCaseSchema,
  EvalRunnerResultInputSchema,
  type ComponentHealthCheck,
  type EvalCase,
  type EvalRunnerResultInput,
  type OverviewStats,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { resolveBrokerRelaySecret } from '../routes/internalTelemetry.js';
import { buildApp, getRequiredRolesForRoute, type BuiltApp } from '../server.js';
import { scoreAttempt } from '../services/evalScoring.js';
import {
  EvalRunnerRequiredError,
  isUnsafeInProcessEvalVmAllowed,
  runDeterministicVerification,
} from '../services/evalVerifiers.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import { createEvalTestOrg, iapHeaders, jsonResponse } from './fixtures/evalOrg.js';

const openApps: BuiltApp[] = [];
const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const TEST_BROKER_SIGNING_KEY_PEM = crypto
  .generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.app.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  vi.restoreAllMocks();
});

function makeInlineEvalCase(): EvalCase {
  return EvalCaseSchema.parse({
    caseId: 'case-inline-1',
    suiteId: 'suite-inline-1',
    title: 'Uppercase helper',
    category: 'bug_fix',
    language: 'typescript',
    executionMode: 'agent_workspace',
    promptText: 'Return uppercased input.',
    workspaceFiles: [
      { path: 'src/index.ts', content: 'export const solve = (s: string) => s.toUpperCase();\n' },
    ],
    testCode: 'const { solve } = require("./src/index");\ntest("up", () => assert.equal(solve("a"), "A"));\n',
    allowedPackages: [],
    expectedTools: [],
    baseline: null,
    sortOrder: 0,
    hiddenTests: [],
    testRunner: null,
    grading: null,
  });
}

function makeRunnerResult(): EvalRunnerResultInput {
  return EvalRunnerResultInputSchema.parse({
    runId: 'run-1',
    trialId: 'trial-1',
    workerId: 'worker-1',
    outcome: 'finished',
    diff: '',
    finalText: 'Done.',
    files: [
      { path: 'src/index.ts', content: 'export const solve = (s: string) => s.toUpperCase();\n' },
    ],
    tests: null,
    steps: 1,
    toolCalls: 1,
    durationMs: 50,
    servedModel: 'gemini-4-hydrogen',
    servedModels: ['gemini-4-hydrogen'],
    observedEfforts: ['low'],
    downgraded: false,
    blocked: false,
    usage: {
      inputTokens: 100,
      cachedTokens: 0,
      outputTokens: 50,
      thinkingTokens: 0,
    },
    errorDetail: null,
  });
}

describe('Wave 0 Worker B API Security Hardening', () => {
  describe('API-01: Disable in-process node:vm eval execution by default and always in production', () => {
    it('gates isUnsafeInProcessEvalVmAllowed and rejects in-process execution unless explicitly enabled in non-prod', async () => {
      setEnv('ALLOW_UNSAFE_IN_PROCESS_EVAL_VM', undefined);
      setEnv('NODE_ENV', 'test');
      expect(isUnsafeInProcessEvalVmAllowed()).toBe(false);

      const files = [{ path: 'src/index.ts', content: 'export const x = 1;\n' }];
      const testCode = 'test("ok", () => assert.equal(1, 1));';

      await expect(
        runDeterministicVerification({
          workspaceFiles: files,
          initialFiles: files,
          testCode,
          allowedPackages: [],
        }),
      ).rejects.toMatchObject({
        name: 'EvalRunnerRequiredError',
        code: 'EVAL_RUNNER_REQUIRED',
      });

      // Production stays blocked even if ALLOW_UNSAFE_IN_PROCESS_EVAL_VM=true
      setEnv('ALLOW_UNSAFE_IN_PROCESS_EVAL_VM', 'true');
      setEnv('NODE_ENV', 'production');
      expect(isUnsafeInProcessEvalVmAllowed()).toBe(false);
      await expect(
        runDeterministicVerification({
          workspaceFiles: files,
          initialFiles: files,
          testCode,
          allowedPackages: [],
        }),
      ).rejects.toBeInstanceOf(EvalRunnerRequiredError);

      // Non-prod with explicit opt-in allows helper check
      setEnv('NODE_ENV', 'test');
      expect(isUnsafeInProcessEvalVmAllowed()).toBe(true);

      // Static-only verification (no testCode/testFiles) still succeeds when VM is disabled
      setEnv('ALLOW_UNSAFE_IN_PROCESS_EVAL_VM', undefined);
      const staticOnly = await runDeterministicVerification({
        workspaceFiles: files,
        initialFiles: files,
        testCode: null,
        allowedPackages: [],
      });
      expect(staticOnly.compilePassed).toBe(true);
      expect(staticOnly.testsTotal).toBe(0);
    });

    it('returns 503 EVAL_RUNNER_REQUIRED on /validate-task, error status in scoreAttempt, and unverified draft on /draft-task', async () => {
      setEnv('ALLOW_UNSAFE_IN_PROCESS_EVAL_VM', undefined);
      setEnv('NODE_ENV', 'test');

      const mockFetch: FetchImpl = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        if (url.endsWith('/key/generate')) {
          return jsonResponse({ key: 'sk-eval-draft', token: 'hash-eval-draft' });
        }
        if (url.endsWith('/key/delete')) {
          return jsonResponse({ deleted_keys: ['hash-eval-draft'] });
        }
        if (url.endsWith('/v1/chat/completions')) {
          return jsonResponse({
            id: 'chatcmpl-draft-1',
            model: body.model ?? 'gemini-4-hydrogen',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    title: 'Drafted Parser Fix',
                    category: 'api_bug_fix',
                    language: 'typescript',
                    executionMode: 'agent_workspace',
                    promptText: 'Fix parse helper to clamp negatives to zero.',
                    workspaceFiles: [
                      { path: 'package.json', content: '{"name":"p","version":"1.0.0","dependencies":{}}' },
                      { path: 'src/parse.ts', content: 'export const parse = (n: number) => n;\n' },
                    ],
                    testCode:
                      "import { parse } from './src/parse';\ntest('clamp', () => { assert.strictEqual(parse(-1), 0); });\n",
                    allowedPackages: [],
                    expectedTools: ['read_file', 'edit_file', 'run_tests'],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 80, total_tokens: 130 },
          });
        }
        return jsonResponse({}, 404);
      };

      const remoteClient = new LiteLlmClient(
        loadConfig({
          nodeEnv: 'test',
          litellmInternalUrl: 'https://litellm.internal.example',
          litellmMasterKey: 'sk-master-test',
        }),
        { fetchImpl: mockFetch },
      );

      const ctx = await createEvalTestOrg({ litellmClient: remoteClient });
      openApps.push(ctx.built);

      const validateRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/validate-task',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          title: 'Inline JS task',
          language: 'typescript',
          workspaceFiles: [{ path: 'src/add.ts', content: 'export const add = (a: number, b: number) => a - b;\n' }],
          testCode: 'const { add } = require("./src/add");\ntest("adds", () => assert.equal(add(1, 2), 3));\n',
        },
      });
      expect(validateRes.statusCode).toBe(503);
      expect(validateRes.json()).toMatchObject({ code: 'EVAL_RUNNER_REQUIRED' });

      const scored = await scoreAttempt(
        { modelId: 'gemini-4-hydrogen', effort: 'low' },
        makeInlineEvalCase(),
        makeRunnerResult(),
      );
      expect(scored.status).toBe('error');
      expect(scored.errorCode).toBe('EVAL_RUNNER_REQUIRED');

      const draftRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/draft-task',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          mode: 'scratch',
          goalPrompt: 'Clamp negative numbers to zero',
          language: 'typescript',
          judgeModelId: 'gemini-4-hydrogen',
        },
      });
      expect(draftRes.statusCode, draftRes.body).toBe(200);
      const draftBody = draftRes.json();
      expect(draftBody.draftCase.title).toBe('Drafted Parser Fix');
      expect(draftBody.validation.valid).toBe(false);
      expect(draftBody.validation.error).toContain('disabled for security');
    });
  });

  describe('API-02 & WEB-01: Model Armor template validation, SSRF pinning, and modelArmorMode exposure', () => {
    it('rejects malicious and cross-project template IDs, never fetches them, and passes redirect error on valid probes', async () => {
      setEnv('GCP_PROJECT_ID', 'acme-prod-proj');
      setEnv('GOOGLE_CLOUD_PROJECT', undefined);
      setEnv('MODEL_ARMOR_ENABLED', 'true');
      setEnv('MODEL_ARMOR_LOCATION', 'us-central1');
      setEnv('MODEL_ARMOR_HEALTH_ACCESS_TOKEN', 'test-ma-token');

      const inspectFetch = vi.fn(async () => jsonResponse({}, 200));
      const dir = makeTempDir('agy-w0-ma-');
      const built = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: path.join(dir, 'ma.db'),
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'bootstrap',
          bootstrapAdminEmail: 'admin@acme.example',
        },
        { oidcFetchImpl: inspectFetch as unknown as FetchImpl },
      );
      openApps.push(built);

      const adminHeaders = iapHeaders('admin@acme.example');
      const badTemplates = [
        'projects/p/locations/x.attacker.com#/templates/t',
        'projects/acme-prod-proj/locations/us-central1/templates/t@evil',
        'projects/acme-prod-proj/locations/us-central1/templates/t?foo=1',
        'projects/acme-prod-proj/locations/us-central1/templates/..',
        '..',
        'foo..bar',
        'projects/acme-prod-proj/locations/us-central1/templates/t:act',
        'projects/Acme-Prod-Proj/locations/us-central1/templates/t',
        'projects/acme-prod-proj/locations/us-central1/templates/t/extra',
        'projects/acme-prod-proj/locations/us-central1/templates/t bad',
        'projects/other-tenant-proj/locations/us-central1/templates/t',
      ];

      for (const bad of badTemplates) {
        const patchRes = await built.app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: { modelArmorTemplateId: bad },
        });
        expect(patchRes.statusCode, `PATCH should reject ${bad}`).toBe(400);

        const getRes = await built.app.inject({
          method: 'GET',
          url: `/api/v1/ops/model-armor/template?templateId=${encodeURIComponent(bad)}`,
          headers: adminHeaders,
        });
        expect(getRes.statusCode, `GET inspect should reject ${bad}`).toBe(400);
      }
      expect(inspectFetch).not.toHaveBeenCalled();

      // Valid short ID and same-project full resource name pass
      const shortOk = await built.app.inject({
        method: 'PATCH',
        url: '/api/v1/ops/settings',
        headers: adminHeaders,
        payload: { modelArmorTemplateId: 'prod-guard-v1' },
      });
      expect(shortOk.statusCode).toBe(200);

      const fullName = 'projects/acme-prod-proj/locations/us-central1/templates/prod-guard-v1';
      const fullOk = await built.app.inject({
        method: 'PATCH',
        url: '/api/v1/ops/settings',
        headers: adminHeaders,
        payload: { modelArmorTemplateId: fullName },
      });
      expect(fullOk.statusCode).toBe(200);

      // Probe rejects stored invalid or cross-project templates without calling fetch
      vi.spyOn(built.services.cloudTraceClient, 'ping').mockResolvedValue({
        ok: true,
        latencyMs: 1,
        detail: 'stubbed',
      });
      const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        fetchCalls.push({ url, init });
        return jsonResponse({ name: fullName, filterConfig: {} }, 200);
      });

      for (const storedBad of [
        'projects/p/locations/x.attacker.com#/templates/t',
        '..',
        'projects/other-tenant-proj/locations/us-central1/templates/t',
      ]) {
        await built.services.repo.upsertOpsSettings({
          modelArmorMode: 'enforce_mask',
          modelArmorTemplateId: storedBad,
        });
        const healthRes = await built.app.inject({
          method: 'GET',
          url: '/api/v1/ops/health-summary?force=true',
          headers: adminHeaders,
        });
        expect(healthRes.statusCode).toBe(200);
        const comp = healthRes
          .json()
          .components.find((c: ComponentHealthCheck) => c.id === 'model_armor');
        expect(comp?.status, `probe status for ${storedBad}`).toBe('degraded');
      }
      expect(fetchCalls).toHaveLength(0);

      // Valid same-project template probes with redirect: 'error'
      await built.services.repo.upsertOpsSettings({
        modelArmorMode: 'enforce_mask',
        modelArmorTemplateId: fullName,
      });
      const validHealth = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/health-summary?force=true',
        headers: adminHeaders,
      });
      expect(validHealth.statusCode).toBe(200);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toBe(
        `https://modelarmor.us-central1.rep.googleapis.com/v1/${fullName}`,
      );
      expect(fetchCalls[0].init?.redirect).toBe('error');
    });

    it('returns fresh modelArmorMode across live, cached, toggled, unconfigured, and error payloads', async () => {
      setEnv('GCP_PROJECT_ID', 'acme-prod-proj');
      setEnv('MODEL_ARMOR_ENABLED', 'true');
      setEnv('MODEL_ARMOR_LOCATION', 'us-central1');
      setEnv('MODEL_ARMOR_HEALTH_ACCESS_TOKEN', 'test-ma-token');

      let fetchCount = 0;
      let shouldThrow = false;
      const fullName = 'projects/acme-prod-proj/locations/us-central1/templates/tpl-mode';
      const mockFetch = vi.fn(async () => {
        fetchCount += 1;
        if (shouldThrow) {
          throw new Error('network down');
        }
        return jsonResponse({ name: fullName, filterConfig: {} }, 200);
      });

      const dir = makeTempDir('agy-w0-mode-');
      const built = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          litellmInternalUrl: '',
          sqlitePath: path.join(dir, 'mode.db'),
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          seedMode: 'bootstrap',
          bootstrapAdminEmail: 'admin@acme.example',
        },
        { oidcFetchImpl: mockFetch as unknown as FetchImpl },
      );
      openApps.push(built);
      const headers = iapHeaders('admin@acme.example');

      await built.services.repo.upsertOpsSettings({
        modelArmorMode: 'observe_only',
        modelArmorTemplateId: fullName,
      });
      const observeRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template',
        headers,
      });
      expect(observeRes.statusCode).toBe(200);
      expect(observeRes.json()).toMatchObject({ status: 'live', modelArmorMode: 'observe_only' });
      expect(fetchCount).toBe(1);

      // Cached hit retains mode without re-fetching
      const observeCached = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template',
        headers,
      });
      expect(observeCached.json()).toMatchObject({ status: 'live', modelArmorMode: 'observe_only' });
      expect(fetchCount).toBe(1);

      // Toggle directly in repo (bypassing PATCH cache clear) -> immediately reflects enforce_mask
      await built.services.repo.upsertOpsSettings({ modelArmorMode: 'enforce_mask' });
      const enforceRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template',
        headers,
      });
      expect(enforceRes.json()).toMatchObject({ status: 'live', modelArmorMode: 'enforce_mask' });

      // Toggle to disabled -> returns disabled and unconfigured
      await built.services.repo.upsertOpsSettings({ modelArmorMode: 'disabled' });
      const disabledRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template',
        headers,
      });
      expect(disabledRes.json()).toMatchObject({
        status: 'unconfigured',
        modelArmorMode: 'disabled',
      });

      // Toggle back to cached observe_only -> returns observe_only immediately from cache
      await built.services.repo.upsertOpsSettings({ modelArmorMode: 'observe_only' });
      const observeAgain = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template',
        headers,
      });
      expect(observeAgain.json()).toMatchObject({ status: 'live', modelArmorMode: 'observe_only' });

      // Error catch branch includes modelArmorMode
      shouldThrow = true;
      await built.services.repo.upsertOpsSettings({ modelArmorMode: 'enforce_mask' });
      const errRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template?force=true',
        headers,
      });
      expect(errRes.statusCode).toBe(200);
      expect(errRes.json()).toMatchObject({
        status: 'needs_access',
        modelArmorMode: 'enforce_mask',
      });
    });
  });

  describe('API-12: HEAD RBAC normalization and default-deny mutating fallback', () => {
    it('rejects HEAD on privileged endpoints for developer with 403 and defaults unmatched mutations to org_admin', async () => {
      const ctx = await createEvalTestOrg();
      openApps.push(ctx.built);

      const protectedPaths = [
        '/api/v1/ops/settings',
        '/api/v1/ops/health-summary',
        '/api/v1/logs/soc',
        '/api/v1/logs/admin',
        '/api/v1/ops/mdm-bundle/macos',
      ];

      for (const p of protectedPaths) {
        expect(getRequiredRolesForRoute('HEAD', p)).toEqual(getRequiredRolesForRoute('GET', p));
        const res = await ctx.built.app.inject({
          method: 'HEAD',
          url: p,
          headers: iapHeaders(ctx.developer.email),
        });
        expect(res.statusCode, `HEAD ${p} for developer`).toBe(403);
      }

      // team_manager is also excluded from ops/health-summary and ops/settings
      for (const p of ['/api/v1/ops/health-summary', '/api/v1/ops/settings']) {
        const res = await ctx.built.app.inject({
          method: 'HEAD',
          url: p,
          headers: iapHeaders(ctx.teamManagerA1.email),
        });
        expect(res.statusCode, `HEAD ${p} for team_manager`).toBe(403);
      }

      // Default-deny for unmatched mutating routes
      expect(getRequiredRolesForRoute('POST', '/api/v1/unmatched-admin-action')).toEqual([
        'org_admin',
      ]);
      expect(getRequiredRolesForRoute('DELETE', '/api/v1/unmatched-resource/123')).toEqual([
        'org_admin',
      ]);

      // Self-service mutating routes remain explicitly permitted for developer
      for (const [method, p] of [
        ['POST', '/api/v1/broker/device/approve'],
        ['POST', '/api/v1/broker/self-bootstrap'],
        ['DELETE', '/api/v1/broker/devices/dev-1'],
        ['POST', '/api/v1/portal/keys/issue'],
        ['DELETE', '/api/v1/portal/keys/key-1'],
        ['POST', '/api/v1/portal/self-enroll'],
      ] as const) {
        expect(getRequiredRolesForRoute(method, p)).toContain('developer');
      }
    });
  });

  describe('API-13: Overview scopeType=team without scopeId IDOR protection', () => {
    it('clamps bu_admin GET /api/v1/overview?scopeType=team to their own BU without leaking other BU spend or users', async () => {
      const ctx = await createEvalTestOrg();
      openApps.push(ctx.built);
      const { repo } = ctx.built.services;
      const nowIso = new Date().toISOString();

      await repo.insertFinOpsEvent({
        eventId: 'evt-bu-a',
        requestId: 'req-bu-a',
        traceId: 'tr-bu-a',
        eventTs: nowIso,
        orgId: ctx.org.orgId,
        buId: ctx.buA.buId,
        teamId: ctx.teamA1.teamId,
        userId: ctx.developer.userId,
        userEmail: ctx.developer.email,
        clientSurface: 'antigravity-ide',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        costMicroUsd: 12_500_000,
        estimatedUsd: 12.5,
        cacheSavingsUsd: 0,
        latencyMs: 100,
        httpStatus: 200,
      });

      await repo.insertFinOpsEvent({
        eventId: 'evt-bu-b',
        requestId: 'req-bu-b',
        traceId: 'tr-bu-b',
        eventTs: nowIso,
        orgId: ctx.org.orgId,
        buId: ctx.buB.buId,
        teamId: ctx.teamB1.teamId,
        userId: ctx.buAdminB.userId,
        userEmail: ctx.buAdminB.email,
        clientSurface: 'antigravity-ide',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        costMicroUsd: 99_000_000,
        estimatedUsd: 99,
        cacheSavingsUsd: 0,
        latencyMs: 100,
        httpStatus: 200,
      });

      const res = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/overview?scopeType=team',
        headers: iapHeaders(ctx.buAdminA.email),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as OverviewStats;
      expect(body.effectiveScope?.scopeType).toBe('bu');
      expect(body.effectiveScope?.scopeId).toBe(ctx.buA.buId);
      expect(body.effectiveScope?.clamped).toBe(true);
      expect(body.kpis.monthlySpendUsd).toBeCloseTo(12.5, 2);
      const topUserIds = (body.topUsers ?? []).map((u) => u.scopeId);
      const topTeamIds = (body.topTeams ?? []).map((t) => t.scopeId);
      expect(topUserIds).toContain(ctx.developer.userId);
      expect(topUserIds).not.toContain(ctx.buAdminB.userId);
      expect(topTeamIds).toContain(ctx.teamA1.teamId);
      expect(topTeamIds).not.toContain(ctx.teamB1.teamId);

      // team_manager remains clamped to own team
      const tmRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/overview?scopeType=team',
        headers: iapHeaders(ctx.teamManagerA1.email),
      });
      expect(tmRes.statusCode).toBe(200);
      expect((tmRes.json() as OverviewStats).effectiveScope).toMatchObject({
        scopeType: 'team',
        scopeId: ctx.teamA1.teamId,
        clamped: true,
      });
    });
  });

  describe('API-09 & API-10: Disable mock /gateway/v1beta in prod/remote and require auth for simulator', () => {
    it('defaults enableGatewaySimulator to true only in non-prod dev_open mode', () => {
      setEnv('ENABLE_GATEWAY_SIMULATOR', undefined);
      expect(loadConfig({ nodeEnv: 'test', authMode: 'dev_open' }).enableGatewaySimulator).toBe(
        true,
      );
      expect(loadConfig({ nodeEnv: 'test', authMode: 'local_pilot' }).enableGatewaySimulator).toBe(
        false,
      );
      expect(loadConfig({ nodeEnv: 'test', authMode: 'gcp_identity' }).enableGatewaySimulator).toBe(
        false,
      );
      expect(() => loadConfig({ nodeEnv: 'production', authMode: 'dev_open' })).toThrow();
      expect(
        loadConfig({
          nodeEnv: 'production',
          authMode: 'dev_open',
          allowInsecureDevOpenInProd: true,
          trustIapHeaders: true,
        }).enableGatewaySimulator,
      ).toBe(false);
    });

    it('returns 404 when isRemote=true or nodeEnv=production even with a valid virtual key', async () => {
      const issueKey = async (built: BuiltApp) => {
        const admin = (await built.services.repo.getUserByEmail('admin@acme.example'))!;
        const gen = await new LiteLlmClient(loadConfig({ nodeEnv: 'test' })).generateKey({
          user: admin,
          alias: 'vk-test',
          authPhase: 'phase2_broker',
          durationSeconds: 300,
        });
        await built.services.repo.createIssuedKey({
          userId: admin.userId,
          keyPrefix: gen.keyPrefix,
          litellmKeyHash: gen.keyHash,
          keyAlias: 'vk-test',
          authPhase: 'phase2_broker',
          expiresAt: gen.expiresAt,
        });
        return gen.apiKey;
      };

      // Case 1: isRemote=true
      const remoteDir = makeTempDir('agy-w0-gw-remote-');
      const remoteClient = new LiteLlmClient(
        loadConfig({
          nodeEnv: 'test',
          litellmInternalUrl: 'https://litellm.internal.example',
          litellmMasterKey: 'sk-master-test',
        }),
        { fetchImpl: async () => jsonResponse({}, 200) },
      );
      const remoteBuilt = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          redisUrl: '',
          sqlitePath: path.join(remoteDir, 'r.db'),
          seedMode: 'bootstrap',
          bootstrapAdminEmail: 'admin@acme.example',
          enableGatewaySimulator: true,
        },
        { litellmClient: remoteClient },
      );
      openApps.push(remoteBuilt);
      const remoteKey = await issueKey(remoteBuilt);
      const remoteRes = await remoteBuilt.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-neon:generateContent',
        headers: { authorization: `Bearer ${remoteKey}` },
        payload: { prompt: 'hello' },
      });
      expect(remoteRes.statusCode).toBe(404);
      expect(remoteRes.json()).toMatchObject({ code: 'NOT_FOUND' });

      // Case 2: nodeEnv='production' with enableGatewaySimulator=false and isRemote=false
      const prodDir = makeTempDir('agy-w0-gw-prod-');
      const prodBuilt = await buildApp({
        nodeEnv: 'production',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: path.join(prodDir, 'p.db'),
        authMode: 'local_pilot',
        sessionSecret: 'wave0-prod-session-secret-0123456789abcdef',
        brokerSigningPrivateKeyPem: TEST_BROKER_SIGNING_KEY_PEM,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        enableGatewaySimulator: false,
      });
      openApps.push(prodBuilt);
      const prodKey = await issueKey(prodBuilt);
      const prodRes = await prodBuilt.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-neon:generateContent',
        headers: { authorization: `Bearer ${prodKey}` },
        payload: { prompt: 'hello' },
      });
      expect(prodRes.statusCode).toBe(404);
      expect(prodRes.json()).toMatchObject({ code: 'NOT_FOUND' });

      // Case 3: nodeEnv='production' with enableGatewaySimulator=true still returns 404
      const prodOnDir = makeTempDir('agy-w0-gw-prod-on-');
      const prodOnBuilt = await buildApp({
        nodeEnv: 'production',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        sqlitePath: path.join(prodOnDir, 'p.db'),
        authMode: 'local_pilot',
        sessionSecret: 'wave0-prod-session-secret-0123456789abcdef',
        brokerSigningPrivateKeyPem: TEST_BROKER_SIGNING_KEY_PEM,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        enableGatewaySimulator: true,
      });
      openApps.push(prodOnBuilt);
      const prodOnKey = await issueKey(prodOnBuilt);
      const prodOnRes = await prodOnBuilt.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-neon:generateContent',
        headers: { authorization: `Bearer ${prodOnKey}` },
        payload: { prompt: 'hello' },
      });
      expect(prodOnRes.statusCode).toBe(404);
      expect(prodOnRes.json()).toMatchObject({ code: 'NOT_FOUND' });
    });

    it('returns 401 for unauthenticated simulator calls in local_pilot while preserving authenticated /api/v1/gateway/simulate', async () => {
      const dir = makeTempDir('agy-w0-gw-auth-');
      const built = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        redisUrl: '',
        litellmInternalUrl: '',
        litellmMasterKey: 'sk-master-relay-test',
        sqlitePath: path.join(dir, 'a.db'),
        authMode: 'local_pilot',
        trustIapHeaders: true,
        sessionSecret: 'wave0-pilot-session-secret-0123456789abcdef',
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@acme.example',
        enableGatewaySimulator: true,
      });
      openApps.push(built);
      const admin = (await built.services.repo.getUserByEmail('admin@acme.example'))!;
      const relaySecret = resolveBrokerRelaySecret(built.services.config);

      // Unauthenticated header impersonation rejected (even with relay secret)
      const unauthHeader = await built.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-neon:generateContent',
        headers: {
          'x-agy-simulate-user-id': admin.userId,
          'x-agy-relay-secret': relaySecret,
        },
        payload: { prompt: 'hello' },
      });
      expect(unauthHeader.statusCode).toBe(401);
      expect(unauthHeader.json()).toMatchObject({ code: 'UNAUTHORIZED' });

      // Unauthenticated body.userId impersonation rejected
      const unauthBody = await built.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-neon:generateContent',
        payload: { prompt: 'hello', userId: admin.userId },
      });
      expect(unauthBody.statusCode).toBe(401);
      expect(unauthBody.json()).toMatchObject({ code: 'UNAUTHORIZED' });

      // Authenticated POST /api/v1/gateway/simulate still succeeds with brokerRelaySecret configured
      setEnv('ENABLE_GATEWAY_SIMULATOR', 'true');
      const ctx = await createEvalTestOrg();
      openApps.push(ctx.built);
      const simRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.developer.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Hello world',
        },
      });
      expect(simRes.statusCode, simRes.body).toBe(200);
      expect(simRes.json().executionMode).toBe('local_dev');
    });
  });
});
