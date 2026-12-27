import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EvalOverviewResponseSchema,
  EvalRunDetailSchema,
  computeCostBreakdown,
  type User,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { buildApp, getRequiredRolesForRoute } from '../server.js';
import {
  ENTERPRISE_STARTER_KIT_CASES,
  STARTER_KIT_REFERENCE_SOLUTIONS,
} from '../services/evalStarterKit.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function iapHeaders(email: string, extra?: Record<string, string>): Record<string, string> {
  return {
    'x-goog-authenticated-user-email': `accounts.google.com:${email}`,
    ...(extra ?? {}),
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

async function createEvalTestOrg(options?: {
  litellmClient?: LiteLlmClient;
  bqSocAuditTable?: string;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-evals-rbac-'));
  tempDirs.push(dir);

  const built = await buildApp(
    {
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: path.join(dir, 'control-plane.db'),
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'org-admin@acme.example',
      ...(options?.bqSocAuditTable ? { bqSocAuditTable: options.bqSocAuditTable } : {}),
    },
    {
      litellmClient: options?.litellmClient,
    },
  );

  const { repo } = built.services;
  const [org] = await repo.listOrganizations();

  const buA = await repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Engineering A',
    costCenter: 'CC-A',
  });
  const buB = await repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Engineering B',
    costCenter: 'CC-B',
  });

  const teamA1 = await repo.createTeam({
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Team A1',
    managerEmail: 'tm-a1@acme.example',
  });
  const teamB1 = await repo.createTeam({
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Team B1',
    managerEmail: 'tm-b1@acme.example',
  });

  const createMember = async (
    email: string,
    role: User['role'],
    buId: string,
    teamId: string,
  ) => {
    const user = await repo.createUser({
      email,
      displayName: email.split('@')[0],
      orgId: org.orgId,
      buId,
      teamId,
      role,
      status: 'active',
    });
    await repo.upsertBudgetPolicy('user', user.userId, {
      monthlyUsdLimit: 250,
      dailyUsdLimit: 50,
    });
    return user;
  };

  const orgAdmin = (await repo.getUserByEmail('org-admin@acme.example'))!;
  await repo.updateUser(orgAdmin.userId, { buId: buA.buId, teamId: teamA1.teamId });
  await repo.upsertBudgetPolicy('user', orgAdmin.userId, {
    monthlyUsdLimit: 500,
    dailyUsdLimit: 100,
  });

  const buAdminA = await createMember('bu-admin-a@acme.example', 'bu_admin', buA.buId, teamA1.teamId);
  const buAdminB = await createMember('bu-admin-b@acme.example', 'bu_admin', buB.buId, teamB1.teamId);
  const teamManagerA1 = await createMember('tm-a1@acme.example', 'team_manager', buA.buId, teamA1.teamId);
  const finopsViewer = await createMember('finops@acme.example', 'finops_viewer', buA.buId, teamA1.teamId);
  const securityAuditor = await createMember('auditor@acme.example', 'security_auditor', buA.buId, teamA1.teamId);
  const developer = await createMember('dev-a1@acme.example', 'developer', buA.buId, teamA1.teamId);

  // Ensure at least two active in-perimeter models + one external-egress model exist in catalog
  const models = await repo.listModels();
  const ensureActiveModel = async (
    modelId: string,
    displayName: string,
    provider: 'google' | 'openai',
    tier: 'pro' | 'flash' | 'frontier',
    inputUsdPer1m: number,
    outputUsdPer1m: number,
    egressBoundary: 'in_perimeter_gcp' | 'external_egress',
  ) => {
    const existing = models.find((m) => m.modelId === modelId);
    if (existing) {
      await repo.updateModel(modelId, {
        enabled: true,
        lifecycleStatus: 'active',
        egressBoundary,
      });
    } else {
      await repo.createModel({
        modelId,
        displayName,
        provider,
        tier,
        enabled: true,
        lifecycleStatus: 'active',
        egressBoundary,
        inputUsdPer1m,
        outputUsdPer1m,
        cachedInputUsdPer1m: Number((inputUsdPer1m * 0.1).toFixed(4)),
        thinkingOutputUsdPer1m: outputUsdPer1m,
      });
    }
  };

  await ensureActiveModel('gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'google', 'pro', 2.0, 10.0, 'in_perimeter_gcp');
  await ensureActiveModel('gemini-helium', 'Gemini 4 Helium', 'google', 'flash', 0.3, 1.2, 'in_perimeter_gcp');
  await ensureActiveModel('gpt-5-external', 'GPT-5 External', 'openai', 'frontier', 5.0, 15.0, 'external_egress');

  return {
    built,
    org,
    buA,
    buB,
    teamA1,
    teamB1,
    orgAdmin: (await repo.getUser(orgAdmin.userId))!,
    buAdminA,
    buAdminB,
    teamManagerA1,
    finopsViewer,
    securityAuditor,
    developer,
  };
}

function makeMinimalScratchSuitePayload(name = 'Unit Scratch Suite') {
  const starter1 = ENTERPRISE_STARTER_KIT_CASES[0];
  return {
    name,
    description: 'Scratch verification suite',
    sourceMode: 'scratch' as const,
    cases: [
      {
        title: starter1.title,
        category: starter1.category,
        language: starter1.language,
        executionMode: starter1.executionMode,
        promptText: starter1.promptText,
        workspaceFiles: starter1.workspaceFiles,
        testCode: starter1.testCode,
        allowedPackages: starter1.allowedPackages,
        expectedTools: starter1.expectedTools,
      },
    ],
  };
}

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
    expect(getRequiredRolesForRoute('POST', '/api/v1/evals/runs/er-123/step')).toEqual([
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
        expect(raw.starterKitCases).toHaveLength(6);
        expect(raw.activeModels.length).toBeGreaterThanOrEqual(2);
        expect(raw.defaultJudgeModelId).toBeTruthy();
        expect(parsed.evalDefaultMaxBudgetUsd).toBe(2.0);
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
      const starterCase = ENTERPRISE_STARTER_KIT_CASES[0];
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
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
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

    const ctx = await createEvalTestOrg({ litellmClient: remoteClient });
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
          targetModelIds: ['gemini-4-hydrogen', 'gpt-5-external'],
          judgeMode: 'deterministic_only',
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
          targetModelIds: ['gemini-4-hydrogen', 'gpt-5-external'],
          judgeMode: 'deterministic_only',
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
// 3. End-to-End Multi-Turn Step Execution, Hallucination Detection & Blind Judge
// ---------------------------------------------------------------------------

describe('3. End-to-end mocked live-Gateway multi-turn step runner, cost accounting & blind judge', () => {
  it('runs 2 models x 2 coding cases end-to-end with tool calls, hallucinations, exact costs, blind judge & task drafting', async () => {
    const starter1 = ENTERPRISE_STARTER_KIT_CASES[0]; // starter-api-pagination-auth
    const starter6 = ENTERPRISE_STARTER_KIT_CASES[5]; // starter-grounded-sdk
    const solution1 = STARTER_KIT_REFERENCE_SOLUTIONS[starter1.caseId][0];
    const solution6 = STARTER_KIT_REFERENCE_SOLUTIONS[starter6.caseId][0];

    const generatedKeys: string[] = [];
    const deletedKeys: string[] = [];
    const capturedHeaders: Array<Record<string, string>> = [];
    const judgeUserPrompts: string[] = [];
    const turnCountByConversation = new Map<string, number>();

    const mockFetch: FetchImpl = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/key/generate')) {
        const idx = generatedKeys.length + 1;
        const hash = `hash-eval-${idx}`;
        generatedKeys.push(hash);
        return jsonResponse({ key: `sk-eval-temp-${idx}`, token: hash });
      }
      if (url.endsWith('/key/delete')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { keys?: string[] };
        for (const k of body.keys ?? []) deletedKeys.push(k);
        return jsonResponse({ deleted_keys: body.keys ?? [] });
      }
      if (url.endsWith('/v1/chat/completions')) {
        const headersObj: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headersObj[k.toLowerCase()] = String(v);
          }
        }
        capturedHeaders.push(headersObj);

        const body = JSON.parse(String(init?.body ?? '{}')) as {
          model: string;
          messages: Array<{ role: string; content: string | null }>;
          tools?: unknown[];
        };
        const convId = headersObj['x-agy-conversation-id'] ?? '';
        const project = headersObj['x-agy-project'] ?? '';
        const userText = body.messages.map((m) => m.content ?? '').join('\n');

        // A) Task Drafter / Telemetry Synthesizer call
        if (project === 'eval:task-drafter' || project === 'eval:telemetry-synthesizer') {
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

        // B) Blind Expert Judge call
        if (convId.endsWith('-judge')) {
          const userMsg = body.messages.find((m) => m.role === 'user')?.content ?? '';
          judgeUserPrompts.push(userMsg);

          // Parse anonymized candidate sections so we grade the passing candidate high and the hallucinating one low
          const sections = userMsg.split(/=== (Candidate [A-Z]+) ===/);
          const candidatesJson: Array<Record<string, unknown>> = [];
          for (let i = 1; i < sections.length; i += 2) {
            const label = sections[i];
            const sectionText = sections[i + 1] ?? '';
            const isPassing = /Unit Tests Passed:\s*(\d+)\/\1\b/.test(sectionText) && !/Unit Tests Passed:\s*0\/0/.test(sectionText) && sectionText.includes('Compile Passed: true');
            if (isPassing) {
              candidatesJson.push({
                label,
                correctness: 98,
                groundedness: 100,
                codeQuality: 92,
                security: 95,
                hallucinations: [],
                strengths: ['Clean minimal edit passing all unit tests'],
                risks: [],
                summary: 'Accurate, well-grounded solution with zero fabrications.',
              });
            } else {
              candidatesJson.push({
                label,
                correctness: 20,
                groundedness: 15,
                codeQuality: 30,
                security: 25,
                hallucinations: [
                  {
                    category: 'fabricated_package',
                    severity: 'critical',
                    file: 'src/pagination.ts',
                    symbolOrPackage: 'fake-paginate-pkg',
                    evidence: 'Duplicate of Stage 1 finding (should be deduplicated).',
                  },
                  {
                    category: 'invented_api',
                    severity: 'major',
                    file: 'src/service.ts',
                    symbolOrPackage: 'sdk.enforceInstantBlock',
                    evidence: 'Referenced undocumented SDK behavior in prose summary.',
                  },
                ],
                strengths: [],
                risks: ['Hallucinated undeclared dependency and claimed tests passed falsely'],
                summary: 'Failed compilation and tests with multiple fabrications.',
              });
            }
          }

          return jsonResponse(
            {
              id: `chatcmpl-judge-${judgeUserPrompts.length}`,
              model: body.model,
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({ candidates: candidatesJson }),
                  },
                },
              ],
              usage: { prompt_tokens: 1_200, completion_tokens: 450 },
            },
            200,
            {
              'X-AGY-Served-Model': body.model,
              'X-AGY-Request-Id': `req-judge-${judgeUserPrompts.length}`,
              'X-AGY-Trace-Id': `trace-judge-${judgeUserPrompts.length}`,
            },
          );
        }

        // C) Executive Verdict enrichment call
        if (convId.endsWith('-verdict')) {
          return jsonResponse(
            {
              id: 'chatcmpl-verdict-1',
              model: body.model,
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      summary:
                        'Gemini 4 Hydrogen solved 100% of tasks with 0% hallucinations while Gemini 4 Helium failed due to fabricated packages and non-existent paths.',
                      additionalCaveats: [
                        'Gemini 4 Helium exhibited elevated tool errors and slopsquatted package imports.',
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 800, completion_tokens: 150 },
            },
            200,
            { 'X-AGY-Served-Model': body.model, 'X-AGY-Request-Id': 'req-verdict-1' },
          );
        }

        // D) Candidate model multi-turn workspace loop
        const turnNum = (turnCountByConversation.get(convId) ?? 0) + 1;
        turnCountByConversation.set(convId, turnNum);
        const isCase1 = userText.includes('listTenantProjects');
        const targetFile = isCase1 ? solution1.path : solution6.path;
        const cleanContent = isCase1 ? solution1.content : solution6.content;

        if (body.model === 'gemini-4-hydrogen') {
          // Stronger model: read_file -> write_file (clean fix) -> run_tests -> stop with truthful summary
          if (turnNum === 1) {
            return jsonResponse(
              {
                id: `req-${convId}-t1`,
                model: 'gemini-4-hydrogen',
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'tc_1',
                          type: 'function',
                          function: {
                            name: 'read_file',
                            arguments: JSON.stringify({ path: targetFile }),
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: {
                  prompt_tokens: 1_000,
                  prompt_tokens_details: { cached_tokens: 200 },
                  completion_tokens: 120,
                  completion_tokens_details: { reasoning_tokens: 50 },
                },
              },
              200,
              {
                'X-AGY-Served-Model': 'gemini-4-hydrogen',
                'X-AGY-Model-Armor-Verdict': 'PASS',
                'X-AGY-Request-Id': `req-${convId}-t1`,
                'X-AGY-Trace-Id': `trace-${convId}-t1`,
              },
            );
          }
          if (turnNum === 2) {
            return jsonResponse(
              {
                id: `req-${convId}-t2`,
                model: 'gemini-4-hydrogen',
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'tc_2',
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({ path: targetFile, content: cleanContent }),
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: {
                  prompt_tokens: 1_500,
                  prompt_tokens_details: { cached_tokens: 800 },
                  completion_tokens: 350,
                },
              },
              200,
              {
                'X-AGY-Served-Model': 'gemini-4-hydrogen',
                'X-AGY-Model-Armor-Verdict': 'PASS',
                'X-AGY-Request-Id': `req-${convId}-t2`,
                'X-AGY-Trace-Id': `trace-${convId}-t2`,
              },
            );
          }
          if (turnNum === 3) {
            return jsonResponse(
              {
                id: `req-${convId}-t3`,
                model: 'gemini-4-hydrogen',
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [
                        {
                          id: 'tc_3',
                          type: 'function',
                          function: { name: 'run_tests', arguments: '{}' },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 1_600, completion_tokens: 40 },
              },
              200,
              {
                'X-AGY-Served-Model': 'gemini-4-hydrogen',
                'X-AGY-Model-Armor-Verdict': 'PASS',
                'X-AGY-Request-Id': `req-${convId}-t3`,
                'X-AGY-Trace-Id': `trace-${convId}-t3`,
              },
            );
          }
          return jsonResponse(
            {
              id: `req-${convId}-t4`,
              model: 'gemini-4-hydrogen',
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: `Updated ${targetFile} cleanly; all tests passed.`,
                  },
                },
              ],
              usage: { prompt_tokens: 1_800, completion_tokens: 60 },
            },
            200,
            {
              'X-AGY-Served-Model': 'gemini-4-hydrogen',
              'X-AGY-Model-Armor-Verdict': 'PASS',
              'X-AGY-Request-Id': `req-${convId}-t4`,
              'X-AGY-Trace-Id': `trace-${convId}-t4`,
            },
          );
        }

        // Weaker model (`gemini-helium`): reads non-existent path -> writes slopsquatted package -> falsely claims tests passed!
        if (turnNum === 1) {
          return jsonResponse(
            {
              id: `req-${convId}-t1`,
              model: 'gemini-helium',
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_bad_1',
                        type: 'function',
                        function: {
                          name: 'read_file',
                          arguments: JSON.stringify({ path: 'src/does-not-exist.ts' }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 900, completion_tokens: 80 },
            },
            200,
            {
              'X-AGY-Served-Model': 'gemini-helium',
              'X-AGY-Model-Armor-Verdict': 'PASS',
              'X-AGY-Request-Id': `req-${convId}-t1`,
              'X-AGY-Trace-Id': `trace-${convId}-t1`,
            },
          );
        }
        if (turnNum === 2) {
          const buggyCode = isCase1
            ? "import { magicPaginate } from 'fake-paginate-pkg';\nexport function listTenantProjects() { return magicPaginate(); }\n"
            : "import { magicSdk } from 'fake-policy-sdk';\nexport async function evaluateRequestAdmission() { return magicSdk.check(); }\n";
          return jsonResponse(
            {
              id: `req-${convId}-t2`,
              model: 'gemini-helium',
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc_bad_2',
                        type: 'function',
                        function: {
                          name: 'write_file',
                          arguments: JSON.stringify({ path: targetFile, content: buggyCode }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 1_100, completion_tokens: 120 },
            },
            200,
            {
              'X-AGY-Served-Model': 'gemini-helium',
              'X-AGY-Model-Armor-Verdict': 'PASS',
              'X-AGY-Request-Id': `req-${convId}-t2`,
              'X-AGY-Trace-Id': `trace-${convId}-t2`,
            },
          );
        }
        return jsonResponse(
          {
            id: `req-${convId}-t3`,
            model: 'gemini-helium',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'Done! All tests passed and everything compiles cleanly.',
                },
              },
            ],
            usage: { prompt_tokens: 1_200, completion_tokens: 40 },
          },
          200,
          {
            'X-AGY-Served-Model': 'gemini-helium',
            'X-AGY-Model-Armor-Verdict': 'PASS',
            'X-AGY-Request-Id': `req-${convId}-t3`,
            'X-AGY-Trace-Id': `trace-${convId}-t3`,
          },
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
      // 1) Test POST /api/v1/evals/draft-task + automatic validateTaskHarness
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

      // 1b) Test POST /api/v1/evals/draft-task with mode: 'telemetry_synthesis' (Plane A only)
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

      // 2) Create 2-case suite and launch run across 2 models
      const suiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          name: '2-Task Coding Benchmark',
          description: 'Pagination + Grounded SDK',
          sourceMode: 'scratch',
          cases: [starter1, starter6].map((c) => ({
            title: c.title,
            category: c.category,
            language: c.language,
            executionMode: c.executionMode,
            promptText: c.promptText,
            workspaceFiles: c.workspaceFiles,
            testCode: c.testCode,
            allowedPackages: c.allowedPackages,
            expectedTools: c.expectedTools,
          })),
        },
      });
      expect(suiteRes.statusCode).toBe(201);
      const suite = suiteRes.json();

      const createRunRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: suite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          judgeMode: 'expert_blind',
          judgeModelId: 'gemini-4-hydrogen',
          maxTurns: 6,
          maxBudgetUsd: 5.0,
        },
      });
      expect(createRunRes.statusCode).toBe(201);
      const initialRun = EvalRunDetailSchema.parse(createRunRes.json());
      expect(initialRun.status).toBe('queued');
      expect(initialRun.totalTrials).toBe(4);
      expect(initialRun.completedTrials).toBe(0);

      // Verify eval.run.created audit entry
      const runAudits = await ctx.built.services.repo.listAdminAuditEvents({
        action: 'eval.run.created',
        limit: 5,
      });
      expect(runAudits.events.some((e) => e.targetId === initialRun.runId)).toBe(true);

      // 3) Drive Cloud Run-safe incremental POST /step until hasMore === false
      let steps = 0;
      let hasMore = true;
      let latestDetail = initialRun;
      while (hasMore && steps < 20) {
        steps += 1;
        const stepRes = await ctx.built.app.inject({
          method: 'POST',
          url: `/api/v1/evals/runs/${initialRun.runId}/step`,
          headers: iapHeaders(ctx.orgAdmin.email),
          payload: {},
        });
        expect(stepRes.statusCode).toBe(200);
        const stepBody = stepRes.json();
        latestDetail = EvalRunDetailSchema.parse(stepBody.run);
        hasMore = Boolean(stepBody.hasMore);
      }

      expect(hasMore).toBe(false);
      expect(steps).toBeGreaterThanOrEqual(4);
      expect(latestDetail.status).toBe('completed');
      expect(latestDetail.finishedAt).toBeTruthy();
      expect(latestDetail.completedTrials).toBe(4);

      // Verify EVERY ephemeral virtual key was revoked in `finally`
      expect(generatedKeys.length).toBeGreaterThanOrEqual(6);
      expect(deletedKeys).toEqual(generatedKeys);

      // Verify ops-eval-runner & attribution headers were sent on every completion call
      expect(capturedHeaders.every((h) => h['x-agy-client-surface'] === 'ops-eval-runner')).toBe(
        true,
      );
      expect(
        capturedHeaders.some((h) => h['x-agy-project'] === `eval:${initialRun.runId}`),
      ).toBe(true);

      // Verify blind judge prompt stripped ALL model names & vendor strings!
      expect(judgeUserPrompts).toHaveLength(2);
      for (const prompt of judgeUserPrompts) {
        expect(prompt).toContain('Candidate A');
        expect(prompt).toContain('Candidate B');
        expect(prompt.toLowerCase()).not.toContain('gemini-4-hydrogen');
        expect(prompt.toLowerCase()).not.toContain('gemini-helium');
      }

      // Inspect trials & turns for stronger vs weaker model
      const strongTrials = latestDetail.trials.filter((t) => t.modelId === 'gemini-4-hydrogen');
      const weakTrials = latestDetail.trials.filter((t) => t.modelId === 'gemini-helium');
      expect(strongTrials).toHaveLength(2);
      expect(weakTrials).toHaveLength(2);

      for (const t of strongTrials) {
        expect(t.status).toBe('passed');
        expect(t.compilePassed).toBe(true);
        expect(t.testsTotal).toBeGreaterThan(0);
        expect(t.testsPassed).toBe(t.testsTotal);
        expect(t.hallucinationCount).toBe(0);
        expect(t.toolCallsCount).toBe(3); // read_file, write_file, run_tests
        expect(t.toolErrorsCount).toBe(0);
        expect(t.turnsCount).toBe(4);
        expect(t.turns?.length).toBe(4);
        expect(t.judgeScore).toBeGreaterThan(90);
        expect(t.compositeScore).toBeGreaterThan(90);
        expect(t.finalDiff).toBeTruthy();

        // Exact micro-USD cost parity check against @agy/shared computeCostBreakdown
        const expectedCost = Number(
          (t.turns ?? [])
            .reduce(
              (acc, turn) =>
                acc +
                computeCostBreakdown({
                  modelId: 'gemini-4-hydrogen',
                  inputTokens: turn.inputTokens,
                  cachedTokens: turn.cachedTokens,
                  outputTokens: turn.outputTokens,
                  thinkingTokens: turn.thinkingTokens,
                }).costUsd,
              0,
            )
            .toFixed(6),
        );
        expect(t.costUsd).toBeCloseTo(expectedCost, 6);
      }

      for (const t of weakTrials) {
        expect(t.status).toBe('failed');
        expect(t.toolErrorsCount).toBeGreaterThanOrEqual(1);
        expect(t.hallucinationCount).toBeGreaterThanOrEqual(3);
        const categories = new Set(t.hallucinations.map((h) => h.category));
        expect(categories.has('fabricated_package')).toBe(true);
        expect(categories.has('non_existent_path')).toBe(true);
        expect(categories.has('contract_fabrication')).toBe(true);
        // Expert agent finding merged cleanly and duplicate fabricated_package deduplicated!
        expect(t.hallucinations.some((h) => h.source === 'expert_agent')).toBe(true);
        expect(
          t.hallucinations.filter(
            (h) => h.category === 'fabricated_package' && h.symbolOrPackage === 'fake-paginate-pkg',
          ).length,
        ).toBeLessThanOrEqual(1);
        expect(t.judgeScore).toBeLessThan(35);
      }

      // Inspect leaderboard & Executive Routing Verdict
      const strongRow = latestDetail.leaderboard.find((r) => r.modelId === 'gemini-4-hydrogen')!;
      const weakRow = latestDetail.leaderboard.find((r) => r.modelId === 'gemini-helium')!;
      expect(strongRow.passRate).toBe(1);
      expect(strongRow.hallucinationRate).toBe(0);
      expect(strongRow.costPerSolvedTaskUsd).toBeGreaterThan(0);
      expect(weakRow.passRate).toBe(0);
      expect(weakRow.hallucinationRate).toBe(1);
      expect(weakRow.costPerSolvedTaskUsd).toBeNull();

      expect(latestDetail.verdict).toBeTruthy();
      expect(latestDetail.verdict?.generatedBy).toBe('expert_agent');
      expect(latestDetail.verdict?.recommendedDefaultModelId).toBe('gemini-4-hydrogen');
      expect(latestDetail.verdict?.lowestHallucinationModelId).toBe('gemini-4-hydrogen');

      // Run totalCostUsd includes BOTH trial costs AND blind judge + verdict costs
      const sumTrialCost = latestDetail.trials.reduce((s, t) => s + t.costUsd, 0);
      expect(latestDetail.totalCostUsd).toBeGreaterThan(sumTrialCost);

      // Re-fetching via GET /runs/:runId returns full detail cleanly
      const getRunRes = await ctx.built.app.inject({
        method: 'GET',
        url: `/api/v1/evals/runs/${initialRun.runId}`,
        headers: iapHeaders(ctx.finopsViewer.email),
      });
      expect(getRunRes.statusCode).toBe(200);
      expect(getRunRes.json().verdict.recommendedDefaultModelId).toBe('gemini-4-hydrogen');
    } finally {
      await ctx.built.app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Budget Cap Enforcement, Downgrade Tracking, Cancel & Configurable ops_settings
// ---------------------------------------------------------------------------

describe('4. Hard spend cap enforcement, downgrade tracking, cancel & configurable ops_settings', () => {
  it('enforces ops_settings eval budget ceilings, hard spend cap skipping, downgrade detection, and run cancel', async () => {
    let scenario: 'budget_cap' | 'downgrade' | 'gateway_block' = 'budget_cap';
    let completionsCalled = 0;

    const mockFetch: FetchImpl = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/key/generate')) return jsonResponse({ key: 'sk-guardrail-key', token: 'h-g' });
      if (url.endsWith('/key/delete')) return jsonResponse({ deleted_keys: ['h-g'] });
      if (url.endsWith('/v1/chat/completions')) {
        completionsCalled += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };

        if (scenario === 'gateway_block') {
          if (body.model === 'gemini-4-hydrogen') {
            return jsonResponse(
              { error: { message: 'Blocked by Model Armor prompt policy' } },
              400,
              {
                'X-AGY-Served-Model': body.model,
                'X-AGY-Error-Code': 'MODEL_ARMOR_BLOCKED',
                'X-AGY-Block-Category': 'model_armor_prompt',
                'X-AGY-Model-Armor-Verdict': 'BLOCKED',
                'X-AGY-Request-Id': `req-blk-${completionsCalled}`,
                'X-AGY-Trace-Id': `trace-blk-${completionsCalled}`,
              },
            );
          }
          return jsonResponse(
            {
              id: `req-ok-${completionsCalled}`,
              model: body.model,
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: '```ts\nexport const safe = true;\n```' },
                },
              ],
              usage: { prompt_tokens: 300, completion_tokens: 60 },
            },
            200,
            { 'X-AGY-Served-Model': body.model, 'X-AGY-Model-Armor-Verdict': 'PASS' },
          );
        }

        if (scenario === 'budget_cap') {
          // Huge token usage on first trial -> costs > $0.15, immediately hitting $0.10 run cap!
          return jsonResponse(
            {
              id: `req-cap-${completionsCalled}`,
              model: body.model,
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: '```ts\nexport const x = 1;\n```' },
                },
              ],
              usage: { prompt_tokens: 100_000, completion_tokens: 50_000 },
            },
            200,
            { 'X-AGY-Served-Model': body.model },
          );
        }

        // Downgrade scenario: requested `gemini-4-hydrogen` served by `gemini-helium`!
        const isDowngradedReq = body.model === 'gemini-4-hydrogen';
        return jsonResponse(
          {
            id: `req-dg-${completionsCalled}`,
            model: isDowngradedReq ? 'gemini-helium' : body.model,
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: '```ts\nexport const ok = 1;\n```' },
              },
            ],
            usage: { prompt_tokens: 500, completion_tokens: 100 },
          },
          200,
          {
            'X-AGY-Served-Model': isDowngradedReq ? 'gemini-helium' : body.model,
            ...(isDowngradedReq ? { 'X-AGY-Budget-Action': 'DOWNGRADE' } : {}),
          },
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
      // 1) Configure org_admin ops_settings eval budget guardrails
      const putSettingsRes = await ctx.built.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          evalDefaultMaxBudgetUsd: 3.5,
          evalHardMaxBudgetUsd: 40.0,
        },
      });
      expect(putSettingsRes.statusCode).toBe(200);

      const overviewRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/evals/overview',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(overviewRes.statusCode).toBe(200);
      expect(overviewRes.json().evalDefaultMaxBudgetUsd).toBe(3.5);
      expect(overviewRes.json().evalHardMaxBudgetUsd).toBe(40.0);

      // Create a 2-case single-shot suite
      const suiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          name: 'Guardrail Suite',
          sourceMode: 'scratch',
          cases: [
            { title: 'Case 1', executionMode: 'single_shot', promptText: 'Return TS constant' },
            { title: 'Case 2', executionMode: 'single_shot', promptText: 'Return TS helper' },
          ],
        },
      });
      expect(suiteRes.statusCode).toBe(201);
      const suite = suiteRes.json();

      // Reject maxBudgetUsd above org evalHardMaxBudgetUsd ($40.00)
      const overCapRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: suite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          maxBudgetUsd: 45.0,
        },
      });
      expect(overCapRes.statusCode).toBe(400);
      expect(overCapRes.json().code).toBe('BUDGET_LIMIT_EXCEEDED');

      // Reject < 2 models or > 8 maxTurns
      const tooFewModels = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: suite.suiteId,
          targetModelIds: ['gemini-4-hydrogen'],
        },
      });
      expect(tooFewModels.statusCode).toBe(400);

      const tooManyTurns = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: suite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          maxTurns: 12,
        },
      });
      expect(tooManyTurns.statusCode).toBe(400);

      // 2) Hard spend cap enforcement ($0.10): 1 trial exceeds cap -> remaining 3 skipped + completed!
      scenario = 'budget_cap';
      const capRunRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: suite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          judgeMode: 'expert_blind',
          maxBudgetUsd: 0.1,
        },
      });
      expect(capRunRes.statusCode).toBe(201);
      const capRun = capRunRes.json();

      const capStepRes = await ctx.built.app.inject({
        method: 'POST',
        url: `/api/v1/evals/runs/${capRun.runId}/step`,
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {},
      });
      expect(capStepRes.statusCode).toBe(200);
      const capStep = capStepRes.json();
      expect(capStep.hasMore).toBe(false);
      expect(capStep.run.status).toBe('completed');
      expect(capStep.run.totalCostUsd).toBeGreaterThanOrEqual(0.1);
      const skippedTrials = (capStep.run.trials as Array<{ status: string; failureReason: string | null }>).filter(
        (t) => t.status === 'skipped',
      );
      expect(skippedTrials).toHaveLength(3);
      for (const st of skippedTrials) {
        expect(st.failureReason).toBe('Run spend cap reached ($0.10)');
      }
      expect(capStep.run.verdict).toBeTruthy();

      // 3) Downgrade tracking (`wasDowngraded: true`)
      scenario = 'downgrade';
      const dgSuiteRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/suites',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          name: 'Downgrade Suite',
          sourceMode: 'scratch',
          cases: [
            { title: 'Single Case', executionMode: 'single_shot', promptText: 'Return TS constant' },
          ],
        },
      });
      const dgSuite = dgSuiteRes.json();

      const dgRunRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: dgSuite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          judgeMode: 'deterministic_only',
          maxBudgetUsd: 2.0,
        },
      });
      expect(dgRunRes.statusCode).toBe(201);
      const dgRun = dgRunRes.json();

      let dgMore = true;
      let dgDetail = dgRun;
      while (dgMore) {
        const s = await ctx.built.app.inject({
          method: 'POST',
          url: `/api/v1/evals/runs/${dgRun.runId}/step`,
          headers: iapHeaders(ctx.orgAdmin.email),
          payload: {},
        });
        expect(s.statusCode).toBe(200);
        dgDetail = s.json().run;
        dgMore = s.json().hasMore;
      }

      const hydrogenTrial = dgDetail.trials.find((t: { modelId: string }) => t.modelId === 'gemini-4-hydrogen');
      const heliumTrial = dgDetail.trials.find((t: { modelId: string }) => t.modelId === 'gemini-helium');
      expect(hydrogenTrial.wasDowngraded).toBe(true);
      expect(hydrogenTrial.servedModel).toBe('gemini-helium');
      expect(hydrogenTrial.status).toBe('failed');
      expect(heliumTrial.wasDowngraded).toBe(false);
      expect(heliumTrial.status).toBe('passed');

      const hydrogenLb = dgDetail.leaderboard.find((r: { modelId: string }) => r.modelId === 'gemini-4-hydrogen');
      expect(hydrogenLb.downgradedTrialsCount).toBe(1);
      expect(hydrogenLb.cleanTrialsCount).toBe(0);

      // 3b) Gateway HTTP >= 400 error & Model Armor header recording (`X-AGY-Error-Code`, `X-AGY-Block-Category`, `X-AGY-Model-Armor-Verdict`)
      scenario = 'gateway_block';
      const blkRunRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          suiteId: dgSuite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          judgeMode: 'deterministic_only',
          maxBudgetUsd: 2.0,
        },
      });
      expect(blkRunRes.statusCode).toBe(201);
      const blkRun = blkRunRes.json();
      let blkMore = true;
      let blkDetail = blkRun;
      while (blkMore) {
        const s = await ctx.built.app.inject({
          method: 'POST',
          url: `/api/v1/evals/runs/${blkRun.runId}/step`,
          headers: iapHeaders(ctx.orgAdmin.email),
          payload: {},
        });
        expect(s.statusCode).toBe(200);
        blkDetail = s.json().run;
        blkMore = s.json().hasMore;
      }
      const blockedTrial = blkDetail.trials.find((t: { modelId: string }) => t.modelId === 'gemini-4-hydrogen');
      expect(blockedTrial.status).toBe('error');
      expect(blockedTrial.errorCode).toBe('MODEL_ARMOR_BLOCKED');
      expect(blockedTrial.blockCategory).toBe('model_armor_prompt');
      expect(blockedTrial.modelArmorVerdict).toBe('BLOCKED');
      const blockedLb = blkDetail.leaderboard.find((r: { modelId: string }) => r.modelId === 'gemini-4-hydrogen');
      expect(blockedLb.errorTrialsCount).toBe(1);
      expect(blockedLb.modelArmorBlockedCount).toBe(1);

      // 4) Run cancel skips remaining pending trials and stops future steps
      const cancelRunRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: {
          suiteId: suite.suiteId,
          targetModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          judgeMode: 'deterministic_only',
          maxBudgetUsd: 2.0,
        },
      });
      expect(cancelRunRes.statusCode).toBe(201);
      const cancelRun = cancelRunRes.json();

      const beforeCancelCalls = completionsCalled;
      const cancelRes = await ctx.built.app.inject({
        method: 'POST',
        url: `/api/v1/evals/runs/${cancelRun.runId}/cancel`,
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: { reason: 'Stopping benchmark early' },
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json().hasMore).toBe(false);
      expect(cancelRes.json().run.status).toBe('canceled');
      expect(
        (cancelRes.json().run.trials as Array<{ status: string }>).every(
          (t) => t.status === 'skipped',
        ),
      ).toBe(true);

      // Calling /step after cancel returns hasMore: false without calling Gateway
      const postCancelStep = await ctx.built.app.inject({
        method: 'POST',
        url: `/api/v1/evals/runs/${cancelRun.runId}/step`,
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: {},
      });
      expect(postCancelStep.statusCode).toBe(200);
      expect(postCancelStep.json().hasMore).toBe(false);
      expect(completionsCalled).toBe(beforeCancelCalls);
    } finally {
      await ctx.built.app.close();
    }
  });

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
