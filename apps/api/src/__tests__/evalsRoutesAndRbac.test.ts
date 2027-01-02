import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvalOverviewResponseSchema } from '@agy/shared';
import { loadConfig } from '../config.js';
import { getRequiredRolesForRoute } from '../server.js';
import { EvalRunnerJob } from '../services/evalRunnerJob.js';
import { STARTER_TASKS } from '../services/evalStarterKit.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import {
  createEvalTestOrg,
  iapHeaders,
  jsonResponse,
  makeMinimalScratchSuitePayload,
} from './fixtures/evalOrg.js';
import { TYPESCRIPT_TASKS } from './fixtures/typescriptTasks.js';

const savedAllowUnsafeEvalVm = { value: undefined as string | undefined };

beforeEach(() => {
  savedAllowUnsafeEvalVm.value = process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = 'true';
});

afterEach(() => {
  if (savedAllowUnsafeEvalVm.value === undefined) {
    delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  } else {
    process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = savedAllowUnsafeEvalVm.value;
  }
});

const RUNNER_JOB = 'projects/acme/locations/us-central1/jobs/eval-runner';

/** Accepts every start without calling Google. */
const fakeRunnerJob = () =>
  new EvalRunnerJob(RUNNER_JOB, {
    tokenFetcher: async () => 'access-token',
    fetchImpl: async () => jsonResponse({ metadata: { name: `${RUNNER_JOB}/executions/e1` } }),
  });

// ---------------------------------------------------------------------------
// 1. Complete 6-Role RBAC Matrix & Offline Zero-Fake-Benchmarks Guard
// ---------------------------------------------------------------------------

describe('1. 6-role RBAC matrix, offline validate-task, and Zero Fake Benchmarks guard', () => {
  it('matches server.ts getRequiredRolesForRoute across all /api/v1/evals/* routes', () => {
    expect(getRequiredRolesForRoute('GET', '/api/v1/evals/overview')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
      'finops_viewer',
    ]);
    expect(getRequiredRolesForRoute('GET', '/api/v1/evals/suites')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
      'finops_viewer',
    ]);
    expect(getRequiredRolesForRoute('GET', '/api/v1/evals/runs/er-123')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
      'finops_viewer',
    ]);
    expect(getRequiredRolesForRoute('GET', '/api/v1/evals/log-candidates')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
    ]);
    expect(getRequiredRolesForRoute('POST', '/api/v1/evals/validate-task')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
    ]);
    expect(getRequiredRolesForRoute('POST', '/api/v1/evals/runs')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
    ]);
    expect(getRequiredRolesForRoute('POST', '/api/v1/evals/runs/er-123/resume')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
    ]);
    expect(getRequiredRolesForRoute('POST', '/api/v1/evals/runs/er-123/recheck')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
    ]);
    expect(getRequiredRolesForRoute('DELETE', '/api/v1/evals/suites/es-123')).toEqual([
      'org_admin',
      'bu_admin',
      'team_manager',
    ]);
  });

  it('enforces 6-role RBAC across overview, validate-task, suites, log-candidates, and offline 503 guard', async () => {
    const ctx = await createEvalTestOrg();
    try {
      // Seed Plane A FinOps + Tool telemetry for telemetry log-candidates testing
      const nowIso = new Date().toISOString();
      await ctx.built.services.repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(),
        requestId: 'req-tel-a1',
        traceId: 'trace-tel-a1',
        conversationId: 'conv-tel-a1',
        eventTs: nowIso,
        orgId: ctx.org.orgId,
        buId: ctx.buA.buId,
        teamId: ctx.teamA1.teamId,
        userId: ctx.developer.userId,
        userEmail: ctx.developer.email,
        clientSurface: 'antigravity-ide',
        workflowType: 'interactive_ide',
        repoSlug: 'acme/billing-api-ts',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 12_000,
        cachedInputTokens: 4_000,
        outputTokens: 800,
        thinkingTokens: 200,
        costMicroUsd: 26_800,
        estimatedUsd: 0.0268,
        cacheSavingsUsd: 0.0072,
        latencyMs: 920,
        httpStatus: 200,
      });
      await ctx.built.services.repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(),
        requestId: 'req-tel-b1',
        traceId: 'trace-tel-b1',
        conversationId: 'conv-tel-b1',
        eventTs: nowIso,
        orgId: ctx.org.orgId,
        buId: ctx.buB.buId,
        teamId: ctx.teamB1.teamId,
        userId: ctx.buAdminB.userId,
        userEmail: ctx.buAdminB.email,
        clientSurface: 'antigravity-cli',
        workflowType: 'ci_agent',
        repoSlug: 'acme/sql-warehouse',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 8_000,
        cachedInputTokens: 0,
        outputTokens: 600,
        thinkingTokens: 0,
        costMicroUsd: 22_000,
        estimatedUsd: 0.022,
        cacheSavingsUsd: 0,
        latencyMs: 750,
        httpStatus: 500,
        errorCode: 'UPSTREAM_500',
      });

      // 1) GET /api/v1/evals/overview
      for (const allowed of [ctx.orgAdmin, ctx.buAdminA, ctx.teamManagerA1, ctx.finopsViewer]) {
        const res = await ctx.built.app.inject({
          method: 'GET',
          url: '/api/v1/evals/overview',
          headers: iapHeaders(allowed.email),
        });
        expect(res.statusCode, `overview for ${allowed.role}`).toBe(200);
        const raw = res.json();
        const parsed = EvalOverviewResponseSchema.parse(raw);
        expect(parsed.gatewayLive).toBe(false);
        expect(raw.gatewayReady).toBe(false);
        expect(raw.starterKitCases).toHaveLength(STARTER_TASKS.length);
        expect(raw.starterSuiteName).toBe('Coding tasks 2');
        expect(raw.runnerConfigured).toBe(false);
        expect(raw.teamDefault).toBeNull();
        expect(raw.costHistory).toEqual([]);
        expect(raw.activeModels.length).toBeGreaterThanOrEqual(2);
        expect(raw.defaultJudgeModelId).toBeTruthy();
        expect(parsed.evalDefaultMaxBudgetUsd).toBe(10.0);
        expect(parsed.evalHardMaxBudgetUsd).toBe(25.0);
        expect(parsed.canRunEvaluations).toBe(allowed.role !== 'finops_viewer');
        expect(parsed.canUseSocLogs).toBe(
          allowed.role === 'org_admin' || allowed.role === 'bu_admin',
        );
      }

      for (const denied of [ctx.securityAuditor, ctx.developer]) {
        const res = await ctx.built.app.inject({
          method: 'GET',
          url: '/api/v1/evals/overview',
          headers: iapHeaders(denied.email),
        });
        expect(res.statusCode, `overview denied for ${denied.role}`).toBe(403);
      }

      // 2) POST /api/v1/evals/validate-task works offline ($0 LLM spend) for run roles, 403 for others
      const starterCase = TYPESCRIPT_TASKS[0];
      for (const allowed of [ctx.orgAdmin, ctx.buAdminA, ctx.teamManagerA1]) {
        const res = await ctx.built.app.inject({
          method: 'POST',
          url: '/api/v1/evals/validate-task',
          headers: iapHeaders(allowed.email),
          payload: {
            title: starterCase.title,
            language: starterCase.language,
            executionMode: starterCase.executionMode,
            workspaceFiles: starterCase.workspaceFiles,
            testCode: starterCase.testCode,
            allowedPackages: starterCase.allowedPackages,
          },
        });
        expect(res.statusCode, `validate-task for ${allowed.role}`).toBe(200);
        const body = res.json();
        expect(body.valid).toBe(true);
        expect(body.baselineCompiles).toBe(true);
        expect(body.baselineTestsTotal).toBeGreaterThan(0);
        expect(body.baselineTestsPassed).toBeLessThan(body.baselineTestsTotal);
      }
      for (const denied of [ctx.finopsViewer, ctx.securityAuditor, ctx.developer]) {
        const res = await ctx.built.app.inject({
          method: 'POST',
          url: '/api/v1/evals/validate-task',
          headers: iapHeaders(denied.email),
          payload: {
            workspaceFiles: starterCase.workspaceFiles,
            testCode: starterCase.testCode,
          },
        });
        expect(res.statusCode, `validate-task denied for ${denied.role}`).toBe(403);
      }

      // Reject path traversal in validate-task
      const badPathRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/validate-task',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          workspaceFiles: [{ path: '../../etc/passwd', content: 'root:x:0:0' }],
          testCode: 'test("t", () => {});',
        },
      });
      expect(badPathRes.statusCode).toBe(400);

      // 3) GET /api/v1/evals/log-candidates?source=telemetry
      for (const denied of [ctx.finopsViewer, ctx.securityAuditor, ctx.developer]) {
        const res = await ctx.built.app.inject({
          method: 'GET',
          url: '/api/v1/evals/log-candidates?source=telemetry&range=7d',
          headers: iapHeaders(denied.email),
        });
        expect(res.statusCode, `telemetry log-candidates denied for ${denied.role}`).toBe(403);
      }

      const tmTelemetryRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/evals/log-candidates?source=telemetry&range=7d',
        headers: iapHeaders(ctx.teamManagerA1.email),
      });
      expect(tmTelemetryRes.statusCode).toBe(200);
      const tmTelemetry = tmTelemetryRes.json();
      expect(tmTelemetry.source).toBe('telemetry');
      expect(tmTelemetry.candidates.length).toBe(1);
      expect(tmTelemetry.candidates[0].teamId).toBe(ctx.teamA1.teamId);
      expect(tmTelemetry.candidates[0].containsSocPrompt).toBe(false);
      expect(tmTelemetry.candidates[0].redactedPromptPreview).toBeNull();
      expect(tmTelemetry.candidates[0].redactedPromptJson).toBeNull();

      // 4) Suite CRUD ownership + RBAC
      const tmSuiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: makeMinimalScratchSuitePayload('TM Own Suite'),
      });
      expect(tmSuiteRes.statusCode).toBe(201);
      const tmSuite = tmSuiteRes.json();

      // finops_viewer can READ non-SOC suite (200) but CANNOT create/edit/delete (403)
      expect(
        (
          await ctx.built.app.inject({
            method: 'GET',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.finopsViewer.email),
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await ctx.built.app.inject({
            method: 'POST',
            url: '/api/v1/evals/suites',
            headers: iapHeaders(ctx.finopsViewer.email),
            payload: makeMinimalScratchSuitePayload('FinOps Forbidden'),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'PATCH',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.finopsViewer.email),
            payload: { name: 'Mutated' },
          })
        ).statusCode,
      ).toBe(403);

      // bu_admin cannot edit/delete a suite created by team_manager
      expect(
        (
          await ctx.built.app.inject({
            method: 'PATCH',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.buAdminA.email),
            payload: { name: 'Hijack Attempt' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.buAdminA.email),
          })
        ).statusCode,
      ).toBe(403);

      // team_manager CAN edit their own suite; org_admin CAN edit/delete any suite
      expect(
        (
          await ctx.built.app.inject({
            method: 'PATCH',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.teamManagerA1.email),
            payload: { name: 'TM Renamed Suite' },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await ctx.built.app.inject({
            method: 'PATCH',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.orgAdmin.email),
            payload: { name: 'Org Admin Managed Suite' },
          })
        ).statusCode,
      ).toBe(200);

      // 5) Zero Fake Benchmarks Guard (offline Gateway -> 503 GATEWAY_NOT_CONFIGURED)
      const offlineRunRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: tmSuite.suiteId,
          settings: [{ modelId: 'gemini-4-hydrogen', effort: 'low' }],
        },
      });
      expect(offlineRunRes.statusCode).toBe(503);
      expect(offlineRunRes.json().code).toBe('GATEWAY_NOT_CONFIGURED');

      const offlineDraftRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/draft-task',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          mode: 'scratch',
          goalPrompt: 'Verify cursor pagination edge cases without fabricated packages',
        },
      });
      expect(offlineDraftRes.statusCode).toBe(503);
      expect(offlineDraftRes.json().code).toBe('GATEWAY_NOT_CONFIGURED');

      // Delete own suite works cleanly
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/evals/suites/${tmSuite.suiteId}`,
            headers: iapHeaders(ctx.orgAdmin.email),
          })
        ).statusCode,
      ).toBe(200);
    } finally {
      await ctx.built.app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Plane B SOC Isolation, BU Clamping, Perimeter Confirmation & Retention Purge
// ---------------------------------------------------------------------------

describe('2. Plane B SOC isolation, BU clamping, external egress guard, and retention purge', () => {
  it('enforces SOC RBAC, X-AGY-Access-Reason, BLOCKED filtering, BU isolation, perimeter guard, and retention purge', async () => {
    const remoteFetch: FetchImpl = async (input) => {
      const url = String(input);
      if (url.endsWith('/key/generate')) return jsonResponse({ key: 'sk-soc-ephemeral' });
      if (url.endsWith('/key/delete')) return jsonResponse({ deleted_keys: [] });
      return jsonResponse({});
    };
    const remoteClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm.internal.example',
        litellmMasterKey: 'sk-master-test',
      }),
      { fetchImpl: remoteFetch },
    );

    const ctx = await createEvalTestOrg({
      litellmClient: remoteClient,
      evalRunnerJob: fakeRunnerJob(),
    });
    try {
      const nowIso = new Date().toISOString();
      // Seed Plane B SOC audit records across BU A and BU B, including a BLOCKED row
      await ctx.built.services.repo.insertSocAuditEvent({
        auditId: 'soc-a-pass',
        requestId: 'req-soc-a-1',
        traceId: 'trace-soc-a-1',
        eventTs: nowIso,
        userEmail: ctx.developer.email,
        buId: ctx.buA.buId,
        teamId: ctx.teamA1.teamId,
        servedModel: 'gemini-4-hydrogen',
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        redactedPromptJson: JSON.stringify({ text: 'Refactor TypeScript pagination helper for tenant isolation' }),
        redactedResponseText: '```ts\nexport const ok = true;\n```',
        clientIpHash: 'hash-a1',
      });
      await ctx.built.services.repo.insertSocAuditEvent({
        auditId: 'soc-a-blocked',
        requestId: 'req-soc-a-2',
        traceId: 'trace-soc-a-2',
        eventTs: nowIso,
        userEmail: ctx.developer.email,
        buId: ctx.buA.buId,
        teamId: ctx.teamA1.teamId,
        servedModel: 'gemini-4-hydrogen',
        modelArmorVerdict: 'BLOCKED',
        detectedFindings: ['PROMPT_INJECTION'],
        redactedPromptJson: JSON.stringify({ text: '[BLOCKED PROMPT]' }),
        redactedResponseText: '',
        clientIpHash: 'hash-a2',
      });
      await ctx.built.services.repo.insertSocAuditEvent({
        auditId: 'soc-b-pass',
        requestId: 'req-soc-b-1',
        traceId: 'trace-soc-b-1',
        eventTs: nowIso,
        userEmail: ctx.buAdminB.email,
        buId: ctx.buB.buId,
        teamId: ctx.teamB1.teamId,
        servedModel: 'gemini-helium',
        modelArmorVerdict: 'MASKED',
        detectedFindings: ['EMAIL_ADDRESS'],
        redactedPromptJson: JSON.stringify({ text: 'Optimize SQL rollup query for [EMAIL_REDACTED]' }),
        redactedResponseText: '```sql\nSELECT 1;\n```',
        clientIpHash: 'hash-b1',
      });
      await ctx.built.services.repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(),
        requestId: 'req-soc-a-1',
        traceId: 'trace-soc-a-1',
        eventTs: nowIso,
        orgId: ctx.org.orgId,
        buId: ctx.buA.buId,
        teamId: ctx.teamA1.teamId,
        userId: ctx.developer.userId,
        userEmail: ctx.developer.email,
        clientSurface: 'antigravity-ide',
        workflowType: 'interactive_ide',
        requestedModel: 'gemini-4-hydrogen',
        servedModel: 'gemini-4-hydrogen',
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 4_000,
        cachedInputTokens: 1_000,
        outputTokens: 500,
        thinkingTokens: 0,
        costMicroUsd: 11_200,
        estimatedUsd: 0.0112,
        cacheSavingsUsd: 0.0018,
        latencyMs: 640,
        httpStatus: 200,
      });

      // team_manager, finops_viewer, security_auditor, developer get 403 on source=soc
      for (const denied of [
        ctx.teamManagerA1,
        ctx.finopsViewer,
        ctx.securityAuditor,
        ctx.developer,
      ]) {
        const res = await ctx.built.app.inject({
          method: 'GET',
          url: '/api/v1/evals/log-candidates?source=soc&range=7d',
          headers: iapHeaders(denied.email, {
            'x-agy-access-reason': 'Quarterly model accuracy benchmark review',
          }),
        });
        expect(res.statusCode, `source=soc denied for ${denied.role}`).toBe(403);
      }

      // Missing / too-short X-AGY-Access-Reason returns 400 ACCESS_REASON_REQUIRED
      const missingReason = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/evals/log-candidates?source=soc&range=7d',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(missingReason.statusCode).toBe(400);
      expect(missingReason.json().code).toBe('ACCESS_REASON_REQUIRED');

      const shortReason = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/evals/log-candidates?source=soc&range=7d',
        headers: iapHeaders(ctx.buAdminA.email, { 'x-agy-access-reason': 'abc' }),
      });
      expect(shortReason.statusCode).toBe(400);
      expect(shortReason.json().code).toBe('ACCESS_REASON_REQUIRED');

      // bu_admin A sees ONLY BU A non-BLOCKED SOC record, with joined FinOps baseline + audit trail
      const buASocRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/evals/log-candidates?source=soc&range=7d',
        headers: iapHeaders(ctx.buAdminA.email, {
          'x-agy-access-reason': 'Compare coding quality on BU-A production traces',
        }),
      });
      expect(buASocRes.statusCode).toBe(200);
      const buASocBody = buASocRes.json();
      expect(buASocBody.candidates).toHaveLength(1);
      expect(buASocBody.candidates[0].candidateId).toBe('soc-a-pass');
      expect(buASocBody.candidates[0].containsSocPrompt).toBe(true);
      expect(buASocBody.candidates[0].inPerimeterOnlyWarning).toBeTruthy();
      expect(buASocBody.candidates[0].baseline).toMatchObject({
        modelId: 'gemini-4-hydrogen',
        costUsd: 0.0112,
        latencyMs: 640,
        tokens: 4_500,
      });

      // Verify soc.view audit log recorded
      const socAuditLogs = await ctx.built.services.repo.listAdminAuditEvents({
        action: 'soc.view',
        limit: 10,
      });
      expect(socAuditLogs.events.some((e) => e.actorEmail === ctx.buAdminA.email)).toBe(true);

      // team_manager cannot create a containsSocPrompt / logs_soc suite (403)
      const tmSocSuiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.teamManagerA1.email, {
          'x-agy-access-reason': 'Unauthorized replay attempt',
        }),
        payload: {
          name: 'Blocked TM SOC Suite',
          sourceMode: 'logs_soc',
          containsSocPrompt: true,
          cases: [
            {
              title: 'SOC case',
              executionMode: 'single_shot',
              promptText: 'Redacted prompt text',
            },
          ],
        },
      });
      expect(tmSocSuiteRes.statusCode).toBe(403);

      // bu_admin A cannot create a SOC suite targeting BU B (403)
      const crossBuCreate = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.buAdminA.email, {
          'x-agy-access-reason': 'Cross-BU replay attempt',
        }),
        payload: {
          name: 'Cross BU Attempt',
          sourceMode: 'logs_soc',
          containsSocPrompt: true,
          sourceBuId: ctx.buB.buId,
          cases: [
            {
              title: 'SOC case',
              executionMode: 'single_shot',
              promptText: 'Redacted prompt text',
            },
          ],
        },
      });
      expect(crossBuCreate.statusCode).toBe(403);

      // Create SOC suite for BU A (expires in the past to test retention purge) and SOC suite for BU B
      const pastIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const buASuiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.buAdminA.email, {
          'x-agy-access-reason': 'BU-A SOC prompt replay validation',
        }),
        payload: {
          name: 'BU-A SOC Replay Suite',
          sourceMode: 'logs_soc',
          containsSocPrompt: true,
          expiresAt: pastIso,
          cases: [
            {
              title: 'BU-A Redacted Replay',
              executionMode: 'single_shot',
              promptText: 'Fix pagination filter in TypeScript',
            },
          ],
        },
      });
      expect(buASuiteRes.statusCode).toBe(201);
      const buASocSuite = buASuiteRes.json();
      expect(buASocSuite.containsSocPrompt).toBe(true);
      expect(buASocSuite.sourceBuId).toBe(ctx.buA.buId);

      const buBSuiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.buAdminB.email, {
          'x-agy-access-reason': 'BU-B SOC prompt replay validation',
        }),
        payload: {
          name: 'BU-B SOC Replay Suite',
          sourceMode: 'logs_soc',
          containsSocPrompt: true,
          cases: [
            {
              title: 'BU-B Redacted Replay',
              executionMode: 'single_shot',
              promptText: 'Fix SQL join in BigQuery',
            },
          ],
        },
      });
      expect(buBSuiteRes.statusCode).toBe(201);
      const buBSocSuite = buBSuiteRes.json();

      // Create a non-SOC scratch suite that must survive retention purge
      const scratchSuiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: makeMinimalScratchSuitePayload('Persistent Scratch Suite'),
      });
      expect(scratchSuiteRes.statusCode).toBe(201);
      const scratchSuite = scratchSuiteRes.json();

      // team_manager and finops_viewer NEVER see SOC suites in list or by ID
      for (const viewer of [ctx.teamManagerA1, ctx.finopsViewer]) {
        const listRes = await ctx.built.app.inject({
          method: 'GET',
          url: '/api/v1/evals/suites',
          headers: iapHeaders(viewer.email),
        });
        expect(listRes.statusCode).toBe(200);
        const ids = (listRes.json().suites as Array<{ suiteId: string }>).map((s) => s.suiteId);
        expect(ids).not.toContain(buASocSuite.suiteId);
        expect(ids).not.toContain(buBSocSuite.suiteId);
        expect(ids).toContain(scratchSuite.suiteId);

        const directRes = await ctx.built.app.inject({
          method: 'GET',
          url: `/api/v1/evals/suites/${buASocSuite.suiteId}`,
          headers: iapHeaders(viewer.email),
        });
        expect(directRes.statusCode, `SOC suite direct get for ${viewer.role}`).toBe(403);
      }

      // bu_admin A sees BU-A SOC suite, CANNOT view BU-B SOC suite
      const buAList = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.buAdminA.email),
      });
      const buAIds = (buAList.json().suites as Array<{ suiteId: string }>).map((s) => s.suiteId);
      expect(buAIds).toContain(buASocSuite.suiteId);
      expect(buAIds).not.toContain(buBSocSuite.suiteId);

      const buACrossGet = await ctx.built.app.inject({
        method: 'GET',
        url: `/api/v1/evals/suites/${buBSocSuite.suiteId}`,
        headers: iapHeaders(ctx.buAdminA.email),
      });
      expect(buACrossGet.statusCode).toBe(403);

      // Non-in_perimeter_gcp confirmation guard when launching SOC suite onto external-egress model
      const unconfirmedExternal = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.buAdminA.email),
        payload: {
          suiteId: buASocSuite.suiteId,
          settings: [
            { modelId: 'gemini-4-hydrogen', effort: 'low' },
            { modelId: 'gpt-5-external', effort: 'high' },
          ],
        },
      });
      expect(unconfirmedExternal.statusCode).toBe(400);
      expect(unconfirmedExternal.json().code).toBe('EXTERNAL_EGRESS_CONFIRMATION_REQUIRED');
      expect(unconfirmedExternal.json().externalModels).toEqual(['gpt-5-external']);

      // Succeeds when explicitly confirmed with acknowledgeExternalEgress: true
      const confirmedExternal = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.buAdminA.email),
        payload: {
          suiteId: buASocSuite.suiteId,
          settings: [
            { modelId: 'gemini-4-hydrogen', effort: 'low' },
            { modelId: 'gpt-5-external', effort: 'high' },
          ],
          acknowledgeExternalEgress: true,
        },
      });
      expect(confirmedExternal.statusCode).toBe(201);
      const socRun = confirmedExternal.json();

      // bu_admin B and finops_viewer cannot inspect BU-A SOC run
      expect(
        (
          await ctx.built.app.inject({
            method: 'GET',
            url: `/api/v1/evals/runs/${socRun.runId}`,
            headers: iapHeaders(ctx.buAdminB.email),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'GET',
            url: `/api/v1/evals/runs/${socRun.runId}`,
            headers: iapHeaders(ctx.finopsViewer.email),
          })
        ).statusCode,
      ).toBe(403);

      // POST /api/v1/logs/soc/enforce-retention purges expired BU-A SOC suite while keeping scratch suite
      const purgeRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/logs/soc/enforce-retention',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(purgeRes.statusCode).toBe(200);
      expect(purgeRes.json().purgedEvalSuites).toBeGreaterThanOrEqual(1);

      expect(await ctx.built.services.repo.getEvalSuite(buASocSuite.suiteId)).toBeNull();
      expect(await ctx.built.services.repo.getEvalSuite(scratchSuite.suiteId)).not.toBeNull();
    } finally {
      await ctx.built.app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Task drafting
// ---------------------------------------------------------------------------

describe('3. Task drafting', () => {
  it('drafts a task from a goal or from activity metadata, checks it and revokes its key', async () => {
    const issued: Array<Record<string, any>> = [];
    const deleted: string[] = [];
    const mockFetch: FetchImpl = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/key/generate')) {
        issued.push(body);
        return jsonResponse({ key: `sk-draft-${issued.length}`, token: `hash-${issued.length}` });
      }
      if (url.endsWith('/key/delete')) {
        deleted.push(...body.keys);
        return jsonResponse({ deleted_keys: body.keys });
      }
      if (url.endsWith('/v1/chat/completions')) {
      return jsonResponse(
        {
          id: 'chatcmpl-draft-1',
          model: body.model,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  title: 'Rate Limit Header Parser Fix',
                  category: 'api_bug_fix',
                  language: 'typescript',
                  executionMode: 'agent_workspace',
                  promptText: 'Fix parseRetryAfterSeconds to clamp negative values to 0.',
                  workspaceFiles: [
                    {
                      path: 'package.json',
                      content: '{"name":"rl-fix","version":"1.0.0","dependencies":{}}',
                    },
                    {
                      path: 'src/retryAfter.ts',
                      content:
                        'export function parseRetryAfterSeconds(raw: string): number {\n  return Number(raw);\n}\n',
                    },
                  ],
                  testCode:
                    "import { parseRetryAfterSeconds } from './src/retryAfter';\n" +
                    "test('clamps negative values to 0', () => {\n" +
                    "  assert.strictEqual(parseRetryAfterSeconds('-5'), 0);\n" +
                    "  assert.strictEqual(parseRetryAfterSeconds('12'), 12);\n" +
                    '});\n',
                  allowedPackages: [],
                  expectedTools: ['read_file', 'edit_file', 'run_tests'],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 400, completion_tokens: 300 },
        },
        200,
        { 'X-AGY-Served-Model': body.model, 'X-AGY-Request-Id': 'req-draft-1' },
      );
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
    try {
      // POST /api/v1/evals/draft-task + automatic validateTaskHarness
      const draftRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/draft-task',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          mode: 'scratch',
          goalPrompt: 'Verify Retry-After header parsing clamps negatives to zero',
          language: 'typescript',
          judgeModelId: 'gemini-4-hydrogen',
        },
      });
      expect(draftRes.statusCode).toBe(200);
      const draftBody = draftRes.json();
      expect(draftBody.draftCase.title).toBe('Rate Limit Header Parser Fix');
      expect(draftBody.validation.valid).toBe(true);
      expect(draftBody.validation.baselineCompiles).toBe(true);
      expect(draftBody.validation.baselineTestsTotal).toBe(1);
      expect(draftBody.validation.baselineTestsPassed).toBe(0);

      // POST /api/v1/evals/draft-task with mode: 'telemetry_synthesis' (Plane A only)
      const synthRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/draft-task',
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: {
          mode: 'telemetry_synthesis',
          language: 'typescript',
          telemetryProfile: {
            workflowType: 'interactive_ide',
            programmingLanguage: 'typescript',
            toolSequence: ['read_file', 'edit_file', 'run_tests'],
            avgInputTokens: 6_500,
            errorHotspots: ['TS2339'],
          },
        },
      });
      expect(synthRes.statusCode).toBe(200);
      expect(synthRes.json().draftCase.title).toBe('Rate Limit Header Parser Fix');
      expect(synthRes.json().validation.valid).toBe(true);

      expect(issued.map((k) => k.metadata.auth_phase)).toEqual(['eval_runner', 'eval_runner']);
      expect(deleted).toEqual(['hash-1', 'hash-2']);
    } finally {
      await ctx.built.app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Keys for service accounts
// ---------------------------------------------------------------------------

describe('4. Keys for service accounts', () => {
  it('delegates ephemeral Gateway key issuance to an enrolled active org_admin when caller is a synthetic service account', async () => {
    const generatedUsers: string[] = [];
    const remoteClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm.internal.example',
        litellmMasterKey: 'sk-master-test',
      }),
      {
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/key/generate')) {
            const parsed = JSON.parse(String(init?.body ?? '{}')) as { user_id?: string };
            if (parsed.user_id) generatedUsers.push(parsed.user_id);
            return jsonResponse({ key: 'sk-eval-sa-fallback', token: 'tok-sa-fallback' });
          }
          if (u.endsWith('/key/delete')) {
            return jsonResponse({ deleted: true });
          }
          return jsonResponse({ error: 'unexpected' }, 404);
        },
      },
    );
    const ctx = await createEvalTestOrg({ litellmClient: remoteClient });
    try {
      const { withEphemeralEvalKey } = await import('../services/evalRunner.js');
      const syntheticSaUser = {
        ...ctx.orgAdmin,
        userId: 'sa:106877110128608258647',
        email: 'sync-sa@example.iam.gserviceaccount.com',
        displayName: 'Sync Service Account',
      };
      const key = await withEphemeralEvalKey(
        ctx.built.services,
        syntheticSaUser,
        'ops-eval-sa',
        async (k) => k,
      );
      expect(key).toBe('sk-eval-sa-fallback');
      expect(generatedUsers).toEqual([ctx.orgAdmin.userId]);
    } finally {
      await ctx.built.app.close();
    }
  });
});
