/** An organization with two business units, one user per role and three models. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import type { User } from '@agy/shared';
import { buildApp } from '../../server.js';
import type { EvalRunnerJob } from '../../services/evalRunnerJob.js';
import type { LiteLlmClient } from '../../services/litellmClient.js';
import { TYPESCRIPT_TASKS } from './typescriptTasks.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export function iapHeaders(email: string, extra?: Record<string, string>): Record<string, string> {
  return {
    'x-goog-authenticated-user-email': `accounts.google.com:${email}`,
    ...(extra ?? {}),
  };
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

export async function createEvalTestOrg(options?: {
  litellmClient?: LiteLlmClient;
  evalRunnerJob?: EvalRunnerJob;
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
      litellmMasterKey: 'sk-master-test',
      sqlitePath: path.join(dir, 'control-plane.db'),
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'org-admin@acme.example',
      ...(options?.bqSocAuditTable ? { bqSocAuditTable: options.bqSocAuditTable } : {}),
    },
    {
      litellmClient: options?.litellmClient,
      evalRunnerJob: options?.evalRunnerJob,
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

export function makeMinimalScratchSuitePayload(name = 'Unit Scratch Suite') {
  const starter1 = TYPESCRIPT_TASKS[0];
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
