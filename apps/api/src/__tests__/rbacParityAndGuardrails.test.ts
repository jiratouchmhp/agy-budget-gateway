import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeepDiveGovernanceRequestEnvelopeSchema,
  ModelArmorTemplateInspectionResponseSchema,
  type DeepDiveGovernanceResponse,
  type DeveloperAllowanceDefaultsResponse,
  type FinOpsEvent,
  type ModelArmorTemplateInspectionResponse,
  type User,
} from '@agy/shared';
import { loadConfig } from '../config.js';
import { buildApp, getRequiredRolesForRoute } from '../server.js';
import { parseModelArmorTemplateFilterConfig } from '../routes/models.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { CloudTraceClient } from '../services/cloudTraceClient.js';
import { canResolveSpendAnomalies } from '../services/inbox/context.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import {
  clearModelGardenDiscoveryCache,
  discoverModelGardenCatalog,
  formatModelDisplayName,
  isNonChatSpecializedModel,
} from '../services/modelOnboardingService.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  delete process.env.MODEL_ARMOR_HEALTH_ACCESS_TOKEN;
  delete process.env.MODEL_ARMOR_TEMPLATE_ID;
  delete process.env.MODEL_ARMOR_LOCATION;
  delete process.env.MODEL_ARMOR_ENABLED;
  delete process.env.GCP_PROJECT_ID;
  clearModelGardenDiscoveryCache();
});

function iapHeaders(email: string): Record<string, string> {
  return { 'x-goog-authenticated-user-email': `accounts.google.com:${email}` };
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

async function createIsolatedOrg(options?: {
  oidcFetchImpl?: FetchImpl;
  litellmClient?: LiteLlmClient;
  cloudTraceClient?: CloudTraceClient;
  enableGatewaySimulator?: boolean;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rbac-guardrails-'));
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
      enableGatewaySimulator: options?.enableGatewaySimulator ?? true,
    },
    {
      oidcFetchImpl: options?.oidcFetchImpl,
      litellmClient: options?.litellmClient,
      cloudTraceClient: options?.cloudTraceClient,
    },
  );

  const { repo } = built.services;
  const [org] = await repo.listOrganizations();

  const buA = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Engineering A', costCenter: 'CC-A' });
  const buB = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Engineering B', costCenter: 'CC-B' });
  const teamA1 = await repo.createTeam({
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Team A1',
    managerEmail: 'tm-a1@acme.example',
  });
  const teamA2 = await repo.createTeam({
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Team A2',
    managerEmail: 'tm-a2@acme.example',
  });
  const teamB1 = await repo.createTeam({
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Team B1',
    managerEmail: 'tm-b1@acme.example',
  });

  for (const [scopeType, scopeId, limit] of [
    ['org', org.orgId, 50_000],
    ['bu', buA.buId, 10_000],
    ['bu', buB.buId, 10_000],
    ['team', teamA1.teamId, 4_000],
    ['team', teamA2.teamId, 4_000],
    ['team', teamB1.teamId, 4_000],
  ] as const) {
    await repo.upsertBudgetPolicy(scopeType, scopeId, { monthlyUsdLimit: limit });
  }

  const createMember = async (
    email: string,
    role: User['role'],
    buId: string,
    teamId: string,
    monthlyUsdLimit = 200,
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
    await repo.upsertBudgetPolicy('user', user.userId, { monthlyUsdLimit, dailyUsdLimit: 50 });
    return user;
  };

  const orgAdmin = (await repo.getUserByEmail('org-admin@acme.example'))!;
  // Ensure orgAdmin is placed inside buA / teamA1 so BU-admin / Team-manager anti-escalation tests can target them directly
  await repo.updateUser(orgAdmin.userId, { buId: buA.buId, teamId: teamA1.teamId });
  await repo.upsertBudgetPolicy('user', orgAdmin.userId, { monthlyUsdLimit: 500, dailyUsdLimit: 100 });

  const buAdminA = await createMember('bu-admin-a@acme.example', 'bu_admin', buA.buId, teamA1.teamId, 300);
  const teamManagerA1 = await createMember('tm-a1@acme.example', 'team_manager', buA.buId, teamA1.teamId, 250);
  const devA1 = await createMember('dev-a1@acme.example', 'developer', buA.buId, teamA1.teamId, 200);
  const devA2 = await createMember('dev-a2@acme.example', 'developer', buA.buId, teamA2.teamId, 200);
  const devB1 = await createMember('dev-b1@acme.example', 'developer', buB.buId, teamB1.teamId, 200);
  const finopsViewer = await createMember('finops@acme.example', 'finops_viewer', buA.buId, teamA1.teamId, 150);
  const securityAuditor = await createMember('auditor@acme.example', 'security_auditor', buA.buId, teamA1.teamId, 150);

  return {
    built,
    org,
    buA,
    buB,
    teamA1,
    teamA2,
    teamB1,
    orgAdmin: (await repo.getUser(orgAdmin.userId))!,
    buAdminA,
    teamManagerA1,
    devA1,
    devA2,
    devB1,
    finopsViewer,
    securityAuditor,
  };
}

describe('1. Model Garden newest-first sort, non-chat filter & display name formatter', () => {
  it('filters all 7 newly leaked non-chat models while allowing chat models', () => {
    const leaked = [
      'earth-ai-imagery-v1',
      'earth-ai-imagery-pro',
      'weather-next-v2',
      'alphagenome2-maas',
      'imagetext',
      'gemini-nano-banana-pro',
      'gemini-nano-banana-2',
    ];
    for (const slug of leaked) {
      expect(isNonChatSpecializedModel(slug), slug).toBe(true);
    }

    const validChat = [
      'gemini-4-hydrogen',
      'gemini-helium',
      'claude-opus-5-6',
      'deepseek-v4.1-maas',
      'grok-4.7-maas',
      'gemma-4-26b-a4b-it',
      'mistral-medium-3',
    ];
    for (const slug of validChat) {
      expect(isNonChatSpecializedModel(slug), slug).toBe(false);
    }
  });

  it('preserves MM-DD release dates and uppercases IT and A4B tokens cleanly', () => {
    expect(formatModelDisplayName('gemini-2.5-flash-preview-04-17')).toBe(
      'Gemini 2.5 Flash Preview 04-17',
    );
    expect(formatModelDisplayName('gemini-2.5-pro-exp-03-25')).toBe('Gemini 2.5 Pro Exp 03-25');
    expect(formatModelDisplayName('gemma-4-26b-a4b-it')).toBe('Gemma 4 26B A4B IT');
    expect(formatModelDisplayName('claude-opus-5-6')).toBe('Claude Opus 5.6');
    expect(formatModelDisplayName('grok-4-20-non-reasoning-maas')).toBe(
      'Grok 4.20 Non Reasoning',
    );
  });

  it('pre-sorts discoverModelGardenCatalog newest-first across publishers and honors includeNonChat', async () => {
    const ctx = await createIsolatedOrg();
    try {
      const mockFetch: FetchImpl = async (input) => {
        const url = String(input);
        if (url.includes('metadata.google.internal')) {
          return jsonResponse({ access_token: 'mock-gcp-token' });
        }
        if (url.includes('serviceusage.googleapis.com')) {
          return jsonResponse({ services: [] });
        }
        if (url.includes('/endpoints')) {
          return jsonResponse({ endpoints: [] });
        }
        if (url.includes('/publishers/*/models')) {
          // Intentionally return oldest-first plus non-chat leaked models
          return jsonResponse({
            publisherModels: [
              {
                name: 'publishers/google/models/gemini-1.5-pro-002',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/earth-ai-imagery-v1',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/weather-next-v2',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/alphagenome2-maas',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/imagetext',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/google/models/gemini-nano-banana-pro',
                launchStage: 'GA',
                supportedActions: { openGenerationAiStudio: {} },
              },
              {
                name: 'publishers/anthropic/models/claude-3-7-sonnet',
                launchStage: 'GA',
                supportedActions: { requestAccess: {} },
              },
              {
                name: 'publishers/anthropic/models/claude-opus-5-6',
                launchStage: 'GA',
                supportedActions: { requestAccess: {} },
              },
              {
                name: 'publishers/xai/models/grok-4.20-maas',
                launchStage: 'GA',
                supportedActions: { requestAccess: {} },
              },
              {
                name: 'publishers/xai/models/grok-4.7-maas',
                launchStage: 'GA',
                supportedActions: { requestAccess: {} },
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      };

      const chatOnly = await discoverModelGardenCatalog(ctx.built.services, {
        projectId: 'demo-maas-project',
        location: 'global',
        includeNonChat: false,
        refresh: true,
        fetchImpl: mockFetch,
      });

      const ids = chatOnly.presets.map((p) => p.modelId);
      expect(ids).not.toContain('earth-ai-imagery-v1');
      expect(ids).not.toContain('weather-next-v2');
      expect(ids).not.toContain('alphagenome2-maas');
      expect(ids).not.toContain('imagetext');
      expect(ids).not.toContain('gemini-nano-banana-pro');

      // Within-publisher newest-first ordering verified:
      expect(ids.indexOf('gemini-4-argon')).toBeLessThan(ids.indexOf('gemini-1.5-pro-002'));
      expect(ids.indexOf('claude-opus-5-6')).toBeLessThan(ids.indexOf('claude-3-7-sonnet'));
      expect(ids.indexOf('grok-4.7-maas')).toBeLessThan(ids.indexOf('grok-4.20-maas'));
      // Flagship rank-0 models from every publisher appear before legacy rank-1+ Gemini 1.5 Pro 002
      expect(ids.indexOf('claude-opus-5-6')).toBeLessThan(ids.indexOf('gemini-1.5-pro-002'));
      expect(ids.indexOf('grok-4.7-maas')).toBeLessThan(ids.indexOf('gemini-1.5-pro-002'));

      // includeNonChat=true still allows inspecting non-chat models
      const withNonChat = await discoverModelGardenCatalog(ctx.built.services, {
        projectId: 'demo-maas-project',
        location: 'global',
        includeNonChat: true,
        refresh: true,
        fetchImpl: mockFetch,
      });
      const allIds = withNonChat.presets.map((p) => p.modelId);
      expect(allIds).toContain('alphagenome2-maas');
      expect(allIds).toContain('weather-next-v2');
    } finally {
      await ctx.built.app.close();
    }
  });
});

describe('2. Live Model Armor template inspection API & parser', () => {
  it('parses filterConfig accurately including advanced SDP, RAI filters, CSAM, and regional Malicious URIs', () => {
    const parsedSg = parseModelArmorTemplateFilterConfig(
      {
        name: 'projects/demo-proj/locations/asia-southeast1/templates/agy-sdp',
        filterConfig: {
          piAndJailbreakFilterSettings: {
            filterEnforcement: 'ENABLED',
            confidenceLevel: 'MEDIUM_AND_ABOVE',
          },
          sdpSettings: {
            advancedConfig: {
              inspectTemplate: 'projects/demo-proj/locations/asia-southeast1/inspectTemplates/inspect-1',
              deidentifyTemplate: 'projects/demo-proj/locations/asia-southeast1/deidentifyTemplates/deid-1',
            },
          },
          raiSettings: {
            raiFilters: [
              { filterType: 'HATE_SPEECH', confidenceLevel: 'MEDIUM_AND_ABOVE' },
              { filterType: 'HARASSMENT', confidenceLevel: 'HIGH' },
              { filterType: 'DANGEROUS', confidenceLevel: 'UNSPECIFIED' },
            ],
          },
          maliciousUriFilterSettings: { filterEnforcement: 'DISABLED' },
          csamFilterSettings: { filterEnforcement: 'ENABLED' },
        },
      },
      'asia-southeast1',
    );

    expect(parsedSg.piAndJailbreak).toEqual({ enabled: true, confidenceLevel: 'MEDIUM_AND_ABOVE' });
    expect(parsedSg.sdp.mode).toBe('inline_mask');
    expect(parsedSg.sdp.inspectTemplate).toContain('inspectTemplates/inspect-1');
    expect(parsedSg.sdp.deidentifyTemplate).toContain('deidentifyTemplates/deid-1');
    expect(parsedSg.raiFilters).toEqual([
      { category: 'HATE_SPEECH', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'HARASSMENT', threshold: 'HIGH', enabled: true },
      { category: 'DANGEROUS', threshold: 'UNSPECIFIED', enabled: false },
    ]);
    expect(parsedSg.maliciousUris).toEqual({ enabled: false, regionSupported: false });
    expect(parsedSg.csam).toEqual({ enabled: true });

    const parsedBasic = parseModelArmorTemplateFilterConfig(
      {
        filterConfig: {
          sdpSettings: { basicConfig: { filterEnforcement: 'ENABLED' } },
          maliciousUriFilterSettings: { filterEnforcement: 'ENABLED' },
        },
      },
      'us-central1',
    );
    expect(parsedBasic.sdp.mode).toBe('inspect_only');
    expect(parsedBasic.maliciousUris).toEqual({ enabled: true, regionSupported: true });
  });

  it('enforces RBAC, inspects live templates with DLP infoTypes + observed fallback + template list + 60s cache', async () => {
    process.env.GCP_PROJECT_ID = 'demo-ma-project';
    process.env.MODEL_ARMOR_LOCATION = 'asia-southeast1';
    process.env.MODEL_ARMOR_TEMPLATE_ID = 'agy-enterprise-sdp-template';
    process.env.MODEL_ARMOR_HEALTH_ACCESS_TOKEN = 'test-ma-token';

    let dlpStatus = 200;
    let templateGetCalls = 0;

    const mockFetch: FetchImpl = async (input) => {
      const url = String(input);
      if (url.includes('/templates/agy-enterprise-sdp-template')) {
        templateGetCalls += 1;
        return jsonResponse({
          name: 'projects/demo-ma-project/locations/asia-southeast1/templates/agy-enterprise-sdp-template',
          filterConfig: {
            piAndJailbreakFilterSettings: {
              filterEnforcement: 'ENABLED',
              confidenceLevel: 'MEDIUM_AND_ABOVE',
            },
            sdpSettings: {
              advancedConfig: {
                inspectTemplate:
                  'projects/demo-ma-project/locations/asia-southeast1/inspectTemplates/agy-inspect',
                deidentifyTemplate:
                  'projects/demo-ma-project/locations/asia-southeast1/deidentifyTemplates/agy-deid',
              },
            },
            raiSettings: {
              raiFilters: [{ filterType: 'HATE_SPEECH', confidenceLevel: 'HIGH' }],
            },
          },
        });
      }
      if (url.includes('/locations/asia-southeast1/templates?pageSize=50')) {
        return jsonResponse({
          templates: [
            {
              name: 'projects/demo-ma-project/locations/asia-southeast1/templates/agy-enterprise-sdp-template',
              updateTime: '2026-12-01T00:00:00Z',
            },
            {
              name: 'projects/demo-ma-project/locations/asia-southeast1/templates/agy-strict-template',
              updateTime: '2026-12-10T00:00:00Z',
            },
          ],
        });
      }
      if (url.startsWith('https://dlp.googleapis.com/v2/')) {
        if (dlpStatus === 403) {
          return jsonResponse({ error: { code: 403, message: 'PERMISSION_DENIED' } }, 403);
        }
        return jsonResponse({
          inspectConfig: {
            infoTypes: [{ name: 'CREDIT_CARD_NUMBER' }, { name: 'GCP_API_KEY' }],
          },
        });
      }
      return jsonResponse({}, 404);
    };

    const ctx = await createIsolatedOrg({ oidcFetchImpl: mockFetch });
    try {
      // Seed one observed SOC finding for the DLP-403 fallback check
      await ctx.built.services.repo.insertSocAuditEvent({
        auditId: 'aud-fallback-1',
        requestId: 'req-fallback-1',
        traceId: 'tr-fallback-1',
        eventTs: new Date().toISOString(),
        userEmail: ctx.devA1.email,
        buId: ctx.buA.buId,
        teamId: ctx.teamA1.teamId,
        servedModel: 'gemini-4-hydrogen',
        modelArmorVerdict: 'MASKED',
        detectedFindings: ['US_SOCIAL_SECURITY_NUMBER', 'PROMPT_INJECTION'],
        redactedPromptJson: '{"text":"[SSN_REDACTED]"}',
        redactedResponseText: 'ok',
        clientIpHash: 'abc123',
      });

      // RBAC checks
      for (const forbiddenUser of [ctx.devA1, ctx.teamManagerA1, ctx.finopsViewer]) {
        const res = await ctx.built.app.inject({
          method: 'GET',
          url: '/api/v1/ops/model-armor/template',
          headers: iapHeaders(forbiddenUser.email),
        });
        expect(res.statusCode, forbiddenUser.role).toBe(403);
      }

      // Allowed for org_admin, bu_admin, security_auditor
      const liveRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template?includeList=true',
        headers: iapHeaders(ctx.securityAuditor.email),
      });
      expect(liveRes.statusCode).toBe(200);
      const liveBody = ModelArmorTemplateInspectionResponseSchema.parse(
        liveRes.json(),
      ) as ModelArmorTemplateInspectionResponse;
      expect(liveBody.status).toBe('live');
      expect(liveBody.templateId).toBe('agy-enterprise-sdp-template');
      expect(liveBody.location).toBe('asia-southeast1');
      expect(liveBody.piAndJailbreak.enabled).toBe(true);
      expect(liveBody.sdp.mode).toBe('inline_mask');
      expect(liveBody.sdp.infoTypes).toEqual(['CREDIT_CARD_NUMBER', 'GCP_API_KEY']);
      expect(liveBody.sdp.infoTypesSource).toBe('dlp_api');
      expect(liveBody.maliciousUris.regionSupported).toBe(false);
      expect(liveBody.availableTemplates?.map((t) => t.templateId)).toEqual([
        'agy-enterprise-sdp-template',
        'agy-strict-template',
      ]);
      expect(templateGetCalls).toBe(1);

      // Second call within 60s hits cache
      const cachedRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template?includeList=true',
        headers: iapHeaders(ctx.buAdminA.email),
      });
      expect(cachedRes.statusCode).toBe(200);
      expect(templateGetCalls).toBe(1);

      // Force refresh with DLP 403 -> falls back cleanly to observed SOC findings
      dlpStatus = 403;
      const fallbackRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template?force=true',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(fallbackRes.statusCode).toBe(200);
      const fbBody = ModelArmorTemplateInspectionResponseSchema.parse(fallbackRes.json());
      expect(fbBody.status).toBe('live');
      expect(fbBody.sdp.infoTypesSource).toBe('observed');
      expect(fbBody.sdp.infoTypes).toEqual(['US_SOCIAL_SECURITY_NUMBER']);

      // Path traversal / invalid templateId rejected cleanly
      const badTplRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template?templateId=../../etc/passwd',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(badTplRes.statusCode).toBe(400);

      // Local dev without credentials -> clean local_dev status (zero mock data)
      delete process.env.MODEL_ARMOR_HEALTH_ACCESS_TOKEN;
      const localRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/model-armor/template?force=true',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(localRes.statusCode).toBe(200);
      const localBody = ModelArmorTemplateInspectionResponseSchema.parse(localRes.json());
      expect(localBody.status).toBe('local_dev');
      expect(localBody.piAndJailbreak.enabled).toBe(false);
    } finally {
      await ctx.built.app.close();
    }
  });
});

describe('3. Deep-Dive Governance summary.requestEnvelope (SQLite + BigQuery)', () => {
  it('populates requestEnvelope percentiles and peak RPM/TPM in local SQLite governance deep dive', async () => {
    const ctx = await createIsolatedOrg();
    try {
      const baseTs = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const minA = new Date(baseTs.getTime()).toISOString();
      const minB = new Date(baseTs.getTime() + 120_000).toISOString();

      const sampleEvents: Array<Partial<FinOpsEvent>> = [
        { eventTs: minA, inputTokens: 10_000, outputTokens: 1_000, estimatedUsd: 0.12, toolSchemaEstTokens: 2_000 },
        { eventTs: minA, inputTokens: 40_000, outputTokens: 2_000, estimatedUsd: 0.55, toolSchemaEstTokens: 8_000 },
        { eventTs: minA, inputTokens: 120_000, outputTokens: 4_000, estimatedUsd: 1.85, toolSchemaEstTokens: 14_000 },
        { eventTs: minB, inputTokens: 20_000, outputTokens: 1_000, estimatedUsd: 0.25, toolSchemaEstTokens: 4_000 },
      ];

      for (const s of sampleEvents) {
        await ctx.built.services.repo.insertFinOpsEvent({
          eventId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          traceId: crypto.randomUUID(),
          eventTs: s.eventTs!,
          orgId: ctx.org.orgId,
          buId: ctx.buA.buId,
          teamId: ctx.teamA1.teamId,
          userId: ctx.devA1.userId,
          userEmail: ctx.devA1.email,
          clientSurface: 'antigravity-ide',
          requestedModel: 'gemini-4-neon',
          servedModel: 'gemini-4-neon',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: s.inputTokens!,
          cachedInputTokens: 0,
          outputTokens: s.outputTokens!,
          thinkingTokens: 0,
          costMicroUsd: Math.round(s.estimatedUsd! * 1e6),
          estimatedUsd: s.estimatedUsd!,
          cacheSavingsUsd: 0,
          latencyMs: 250,
          httpStatus: 200,
          toolSchemaEstTokens: s.toolSchemaEstTokens!,
        });
      }

      const res = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/deep-dive/governance?range=7d',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(res.statusCode).toBe(200);
      const parsed = res.json() as DeepDiveGovernanceResponse;
      const envelope = DeepDiveGovernanceRequestEnvelopeSchema.parse(parsed.summary.requestEnvelope);
      expect(envelope.p50InputTokens).toBeGreaterThanOrEqual(20_000);
      expect(envelope.p95InputTokens).toBe(120_000);
      expect(envelope.maxInputTokens).toBe(120_000);
      expect(envelope.p95RequestUsd).toBeCloseTo(1.85, 2);
      expect(envelope.maxRequestUsd).toBeCloseTo(1.85, 2);
      expect(envelope.p95SchemaEstTokens).toBe(14_000);
      expect(envelope.peakRpm).toBe(3);
      expect(envelope.peakTpm).toBe(177_000);
    } finally {
      await ctx.built.app.close();
    }
  });

  it('populates requestEnvelope in BigQuery getDeepDiveGovernance path', async () => {
    const bq = new BigQueryTelemetryService(
      loadConfig({
        nodeEnv: 'test',
        bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
      }),
    );

    const runQuerySpy = vi
      .spyOn(
        bq as unknown as {
          runQuery: (projectId: string, sql: string) => Promise<Array<Record<string, unknown>>>;
        },
        'runQuery',
      )
      .mockImplementation(async (_projectId, sql) => {
        if (sql.includes('peak_rpm')) {
          return [
            {
              total_requests: '120',
              allow_count: '110',
              downgrade_count: '6',
              block_count: '4',
              error_count: '4',
              long_context_requests: '9',
              p50_input_tokens: '18500',
              p95_input_tokens: '142000',
              max_input_tokens: '295000',
              p95_request_usd: '2.45',
              max_request_usd: '6.10',
              p95_schema_est_tokens: '19500',
              peak_rpm: '42',
              peak_tpm: '980000',
            },
          ];
        }
        return [];
      });

    const gov = await bq.getDeepDiveGovernance({
      sinceIso: '2026-12-01T00:00:00.000Z',
      untilIso: '2026-12-27T00:00:00.000Z',
    });

    expect(runQuerySpy).toHaveBeenCalled();
    expect(gov.summary.requestEnvelope).toEqual({
      p50InputTokens: 18_500,
      p95InputTokens: 142_000,
      maxInputTokens: 295_000,
      p95RequestUsd: 2.45,
      maxRequestUsd: 6.1,
      p95SchemaEstTokens: 19_500,
      peakRpm: 42,
      peakTpm: 980_000,
    });
  });
});

describe('4. Policy simulator tool/MCP forwarding, local parity, auditor self-clamp & gateway RBAC', () => {
  it('forwards declaredTools and maxOutputTokens to remote LiteLLM Gateway in GenAI and OpenAI formats', async () => {
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const remoteFetch: FetchImpl = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/key/generate')) {
        return jsonResponse({ key: 'sk-ephemeral-test-key' });
      }
      if (url.endsWith('/key/delete')) {
        return jsonResponse({ deleted_keys: [] });
      }
      if (url.endsWith('/v1/models')) {
        return jsonResponse({ data: [{ id: 'gemini-4-hydrogen' }, { id: 'gpt-oss-120b' }] });
      }
      if (url.includes(':generateContent') || url.endsWith('/v1/chat/completions')) {
        capturedBodies.push({
          url,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return jsonResponse(
          {
            error: { message: "TOOL_BLOCKED: Declared tool 'run_command' is blocked" },
          },
          403,
          {
            'X-AGY-Error-Code': 'TOOL_BLOCKED',
            'X-AGY-Triggered-Scope': 'tool_governance',
            'X-AGY-Budget-Action': 'blocked',
          },
        );
      }
      return jsonResponse({});
    };

    const remoteConfig = loadConfig({
      nodeEnv: 'test',
      litellmInternalUrl: 'https://litellm.internal.example',
      litellmMasterKey: 'sk-master-test',
    });
    const remoteClient = new LiteLlmClient(remoteConfig, { fetchImpl: remoteFetch });

    const ctx = await createIsolatedOrg({ litellmClient: remoteClient });
    try {
      const res = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Check workspace tools',
          maxOutputTokens: 256,
          declaredTools: [
            { name: 'run_command' },
            { name: 'create_issue', mcpServer: 'github' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.executionMode).toBe('live_gateway');
      expect(body.httpStatus).toBe(403);
      expect(body.budgetAction).toBe('BLOCK');
      expect(body.responseHeaders['X-AGY-Error-Code']).toBe('TOOL_BLOCKED');

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0].body.generationConfig).toEqual({ maxOutputTokens: 256 });
      expect(capturedBodies[0].body.tools).toEqual([
        {
          functionDeclarations: [
            expect.objectContaining({ name: 'run_command' }),
            expect.objectContaining({ name: 'mcp__github__create_issue' }),
          ],
        },
      ]);

      // Verify OpenAI wire protocol forwarding too
      await remoteClient.invokeModelProbe({
        modelId: 'gpt-oss-120b',
        apiKey: 'sk-test',
        prompt: 'Hi',
        maxOutputTokens: 128,
        wireProtocol: 'openai',
        declaredTools: [{ name: 'delete_branch', mcpServer: 'github' }],
      });
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[1].body.max_tokens).toBe(128);
      expect(capturedBodies[1].body.tools).toEqual([
        {
          type: 'function',
          function: expect.objectContaining({ name: 'mcp__github__delete_branch' }),
        },
      ]);
    } finally {
      await ctx.built.app.close();
    }
  });

  it('enforces all 6 local-dev tool/MCP/per-request caps, self-clamps security_auditor, and closes /gateway/v1beta/* RBAC bypass', async () => {
    const ctx = await createIsolatedOrg({ enableGatewaySimulator: true });
    try {
      // Configure all 6 governance controls on org policy
      const putPolicy = await ctx.built.app.inject({
        method: 'PUT',
        url: `/api/v1/budgets/org/${ctx.org.orgId}`,
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          monthlyUsdLimit: 50_000,
          allowedMcpServers: ['github', 'jira'],
          blockedMcpServers: ['untrusted-mcp'],
          blockedTools: ['run_command', 'delete_*'],
          maxToolSchemaEstTokens: 500,
          maxInputTokensPerRequest: 25_000,
          maxCostUsdPerRequest: 0.5,
        },
      });
      expect(putPolicy.statusCode).toBe(200);

      // Verify audit log captured all 6 guardrail fields in after snapshot
      const auditRes = await ctx.built.services.repo.listAdminAuditEvents({
        action: 'budget.update',
        limit: 5,
      });
      const latestAudit = auditRes.events[0];
      expect(latestAudit).toBeDefined();
      const afterSnap = JSON.parse(latestAudit.afterJson ?? '{}');
      expect(afterSnap).toMatchObject({
        allowedMcpServers: ['github', 'jira'],
        blockedMcpServers: ['untrusted-mcp'],
        blockedTools: ['run_command', 'delete_*'],
        maxToolSchemaEstTokens: 500,
        maxInputTokensPerRequest: 25_000,
        maxCostUsdPerRequest: 0.5,
      });

      // 1. Blocked MCP server -> 403 MCP_SERVER_BLOCKED
      const blockedMcpRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Hello',
          simulatedInputTokens: 100,
          simulatedOutputTokens: 50,
          declaredTools: [{ name: 'fetch_secret', mcpServer: 'untrusted-mcp' }],
        },
      });
      expect(blockedMcpRes.statusCode).toBe(200);
      expect(blockedMcpRes.json()).toMatchObject({
        httpStatus: 403,
        budgetAction: 'BLOCK',
        modelArmorVerdict: 'PASS',
        responseHeaders: expect.objectContaining({ 'X-AGY-Error-Code': 'MCP_SERVER_BLOCKED' }),
      });

      // 2. Unlisted MCP server (not in allowedMcpServers) -> 403 MCP_SERVER_BLOCKED
      const unlistedMcpRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Hello',
          simulatedInputTokens: 100,
          simulatedOutputTokens: 50,
          declaredTools: [{ name: 'query', mcpServer: 'slack' }],
        },
      });
      expect(unlistedMcpRes.json()).toMatchObject({
        httpStatus: 403,
        responseHeaders: expect.objectContaining({ 'X-AGY-Error-Code': 'MCP_SERVER_BLOCKED' }),
      });

      // 3. Blocked tool (exact + wildcard glob) -> 403 TOOL_BLOCKED
      const globToolRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Hello',
          simulatedInputTokens: 100,
          simulatedOutputTokens: 50,
          declaredTools: [{ name: 'delete_database', mcpServer: 'github' }],
        },
      });
      expect(globToolRes.json()).toMatchObject({
        httpStatus: 403,
        responseHeaders: expect.objectContaining({ 'X-AGY-Error-Code': 'TOOL_BLOCKED' }),
      });

      // 4. Exceeds maxToolSchemaEstTokens -> 400 TOOL_SCHEMA_LIMIT_EXCEEDED
      const bloatedTools = Array.from({ length: 25 }, (_, i) => ({
        name: `read_resource_item_${i}_with_very_long_identifier_name`,
        mcpServer: 'github',
      }));
      const schemaCapRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Hello',
          simulatedInputTokens: 100,
          simulatedOutputTokens: 50,
          declaredTools: bloatedTools,
        },
      });
      expect(schemaCapRes.json()).toMatchObject({
        httpStatus: 400,
        modelArmorVerdict: 'PASS',
        responseHeaders: expect.objectContaining({
          'X-AGY-Error-Code': 'TOOL_SCHEMA_LIMIT_EXCEEDED',
        }),
      });

      // 5. Exceeds maxInputTokensPerRequest -> 400 REQUEST_TOKEN_LIMIT_EXCEEDED
      const inputCapRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Hello',
          simulatedInputTokens: 30_000,
          simulatedOutputTokens: 50,
        },
      });
      expect(inputCapRes.json()).toMatchObject({
        httpStatus: 400,
        modelArmorVerdict: 'PASS',
        responseHeaders: expect.objectContaining({
          'X-AGY-Error-Code': 'REQUEST_TOKEN_LIMIT_EXCEEDED',
        }),
      });

      // 6. Exceeds maxCostUsdPerRequest -> 400 REQUEST_COST_LIMIT_EXCEEDED
      const costCapRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.orgAdmin.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-argon',
          prompt: 'Hello',
          simulatedInputTokens: 20_000,
          simulatedOutputTokens: 50_000,
        },
      });
      expect(costCapRes.json()).toMatchObject({
        httpStatus: 400,
        modelArmorVerdict: 'PASS',
        responseHeaders: expect.objectContaining({
          'X-AGY-Error-Code': 'REQUEST_COST_LIMIT_EXCEEDED',
        }),
      });

      // 7. security_auditor self-clamping in /api/v1/gateway/simulate
      const auditorSelfRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.securityAuditor.email),
        payload: {
          userId: ctx.securityAuditor.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Safe verification prompt',
          simulatedInputTokens: 100,
          simulatedOutputTokens: 50,
          declaredTools: [{ name: 'run_command' }],
        },
      });
      expect(auditorSelfRes.statusCode).toBe(200);
      expect(auditorSelfRes.json().httpStatus).toBe(403);

      const auditorImpersonateRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/gateway/simulate',
        headers: iapHeaders(ctx.securityAuditor.email),
        payload: {
          userId: ctx.devA1.userId,
          modelId: 'gemini-4-hydrogen',
          prompt: 'Attempt impersonation',
          simulatedInputTokens: 100,
          simulatedOutputTokens: 50,
        },
      });
      expect(auditorImpersonateRes.statusCode).toBe(403);
      expect(auditorImpersonateRes.json().code).toBe('FORBIDDEN_USER_SCOPE');

      // 8. Close local-dev /gateway/v1beta/* RBAC bypass when authenticated IAP/session caller is present
      const devDirectBypass = await ctx.built.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          ...iapHeaders(ctx.devA1.email),
          'x-agy-simulate-user-id': ctx.orgAdmin.userId,
        },
        payload: { prompt: 'Bypass attempt' },
      });
      expect(devDirectBypass.statusCode).toBe(403);
      expect(devDirectBypass.json().code).toBe('FORBIDDEN_ROLE');

      const auditorDirectBypass = await ctx.built.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          ...iapHeaders(ctx.securityAuditor.email),
          'x-agy-simulate-user-id': ctx.devA1.userId,
        },
        payload: { prompt: 'Auditor impersonation attempt' },
      });
      expect(auditorDirectBypass.statusCode).toBe(403);
      expect(auditorDirectBypass.json().code).toBe('FORBIDDEN_USER_SCOPE');

      const tmCrossTeamDirectBypass = await ctx.built.app.inject({
        method: 'POST',
        url: '/gateway/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          ...iapHeaders(ctx.teamManagerA1.email),
          'x-agy-simulate-user-id': ctx.devA2.userId,
        },
        payload: { prompt: 'Cross-team bypass attempt' },
      });
      expect(tmCrossTeamDirectBypass.statusCode).toBe(403);
      expect(tmCrossTeamDirectBypass.json().code).toBe('FORBIDDEN_TEAM_SCOPE');
    } finally {
      await ctx.built.app.close();
    }
  });
});

describe('5. All 7 Security & RBAC Parity Fixes', () => {
  it('P0: blocks bu_admin from assigning or mutating org-wide roles across all 4 hierarchy routes', async () => {
    const ctx = await createIsolatedOrg();
    try {
      // Route 1: POST /api/v1/hierarchy/users
      for (const forbiddenRole of ['org_admin', 'finops_viewer', 'security_auditor'] as const) {
        const res = await ctx.built.app.inject({
          method: 'POST',
          url: '/api/v1/hierarchy/users',
          headers: iapHeaders(ctx.buAdminA.email),
          payload: {
            email: `new-${forbiddenRole}@acme.example`,
            displayName: `New ${forbiddenRole}`,
            orgId: ctx.org.orgId,
            buId: ctx.buA.buId,
            teamId: ctx.teamA1.teamId,
            role: forbiddenRole,
          },
        });
        expect(res.statusCode, `POST user role=${forbiddenRole}`).toBe(403);
        expect(res.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
      }

      // Route 2: PATCH /api/v1/hierarchy/users/:userId (both promoting a dev AND modifying existing org-wide users)
      for (const forbiddenRole of ['org_admin', 'finops_viewer', 'security_auditor'] as const) {
        const promoteRes = await ctx.built.app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${ctx.devA1.userId}`,
          headers: iapHeaders(ctx.buAdminA.email),
          payload: { role: forbiddenRole },
        });
        expect(promoteRes.statusCode, `PATCH promote to ${forbiddenRole}`).toBe(403);
        expect(promoteRes.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
      }
      for (const protectedAccount of [ctx.orgAdmin, ctx.finopsViewer, ctx.securityAuditor]) {
        const mutateRes = await ctx.built.app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${protectedAccount.userId}`,
          headers: iapHeaders(ctx.buAdminA.email),
          payload: { displayName: 'Tampered Name' },
        });
        expect(mutateRes.statusCode, `PATCH existing ${protectedAccount.role}`).toBe(403);
        expect(mutateRes.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
      }

      // Route 3: POST /api/v1/hierarchy/users/bulk-assign
      for (const forbiddenRole of ['org_admin', 'finops_viewer', 'security_auditor'] as const) {
        const bulkRoleRes = await ctx.built.app.inject({
          method: 'POST',
          url: '/api/v1/hierarchy/users/bulk-assign',
          headers: iapHeaders(ctx.buAdminA.email),
          payload: { userIds: [ctx.devA1.userId], targetRole: forbiddenRole },
        });
        expect(bulkRoleRes.statusCode, `bulk-assign targetRole=${forbiddenRole}`).toBe(403);
        expect(bulkRoleRes.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
      }
      for (const protectedAccount of [ctx.orgAdmin, ctx.finopsViewer, ctx.securityAuditor]) {
        const bulkTargetRes = await ctx.built.app.inject({
          method: 'POST',
          url: '/api/v1/hierarchy/users/bulk-assign',
          headers: iapHeaders(ctx.buAdminA.email),
          payload: { userIds: [protectedAccount.userId], targetTeamId: ctx.teamA2.teamId },
        });
        expect(bulkTargetRes.statusCode, `bulk-assign existing ${protectedAccount.role}`).toBe(403);
        expect(bulkTargetRes.json().code).toBe('FORBIDDEN_ROLE_ESCALATION');
      }

      // Route 4: POST /api/v1/users/import.csv (both creating new org-wide roles AND modifying existing org-wide users)
      const csv = [
        'email,displayName,teamId,role',
        `csv-finops@acme.example,CSV FinOps,${ctx.teamA1.teamId},finops_viewer`,
        `csv-auditor@acme.example,CSV Auditor,${ctx.teamA1.teamId},security_auditor`,
        `${ctx.finopsViewer.email},Tampered FinOps,${ctx.teamA2.teamId},developer`,
        `${ctx.securityAuditor.email},Tampered Auditor,${ctx.teamA2.teamId},developer`,
        `csv-dev@acme.example,Allowed Dev,${ctx.teamA1.teamId},developer`,
      ].join('\n');
      const csvRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/users/import.csv',
        headers: iapHeaders(ctx.buAdminA.email),
        payload: { csv },
      });
      expect(csvRes.statusCode).toBe(200);
      const csvBody = csvRes.json();
      expect(csvBody.created).toBe(1);
      expect(csvBody.updated).toBe(0);
      expect(csvBody.skipped).toBe(4);
      expect(csvBody.errors).toHaveLength(4);
      expect(csvBody.errors.every((e: { code: string }) => e.code === 'FORBIDDEN_ROLE_ESCALATION')).toBe(
        true,
      );
      expect((await ctx.built.services.repo.getUser(ctx.finopsViewer.userId))?.role).toBe(
        'finops_viewer',
      );
      expect((await ctx.built.services.repo.getUser(ctx.securityAuditor.userId))?.role).toBe(
        'security_auditor',
      );
    } finally {
      await ctx.built.app.close();
    }
  });

  it('P0: scopes GET /api/v1/budgets/developer-defaults to bu_admin BU and team_manager team', async () => {
    const ctx = await createIsolatedOrg();
    try {
      // Configure distinct overrides on BU A, BU B, Team A1, Team A2, Team B1
      await ctx.built.services.repo.upsertBudgetPolicy('bu', ctx.buA.buId, {
        monthlyUsdLimit: 10_000,
        defaultMemberMonthlyUsdLimit: 300,
      });
      await ctx.built.services.repo.upsertBudgetPolicy('bu', ctx.buB.buId, {
        monthlyUsdLimit: 10_000,
        defaultMemberMonthlyUsdLimit: 999,
      });
      await ctx.built.services.repo.upsertBudgetPolicy('team', ctx.teamA1.teamId, {
        monthlyUsdLimit: 4_000,
        defaultMemberMonthlyUsdLimit: 350,
      });
      await ctx.built.services.repo.upsertBudgetPolicy('team', ctx.teamA2.teamId, {
        monthlyUsdLimit: 4_000,
        defaultMemberMonthlyUsdLimit: 425,
      });
      await ctx.built.services.repo.upsertBudgetPolicy('team', ctx.teamB1.teamId, {
        monthlyUsdLimit: 4_000,
        defaultMemberMonthlyUsdLimit: 888,
      });

      const orgRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/budgets/developer-defaults',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(orgRes.statusCode).toBe(200);
      const orgBody = orgRes.json() as DeveloperAllowanceDefaultsResponse;
      expect(orgBody.scopeOverrides.map((s) => s.scopeId)).toEqual(
        expect.arrayContaining([
          ctx.buA.buId,
          ctx.buB.buId,
          ctx.teamA1.teamId,
          ctx.teamA2.teamId,
          ctx.teamB1.teamId,
        ]),
      );

      // bu_admin A sees ONLY BU A + Team A1 + Team A2 (never BU B or Team B1)
      const buRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/budgets/developer-defaults',
        headers: iapHeaders(ctx.buAdminA.email),
      });
      expect(buRes.statusCode).toBe(200);
      const buBody = buRes.json() as DeveloperAllowanceDefaultsResponse;
      expect(buBody.totalActiveUsers).toBeLessThan(orgBody.totalActiveUsers);
      const buScopeIds = buBody.scopeOverrides.map((s) => s.scopeId);
      expect(buScopeIds).toContain(ctx.buA.buId);
      expect(buScopeIds).toContain(ctx.teamA1.teamId);
      expect(buScopeIds).toContain(ctx.teamA2.teamId);
      expect(buScopeIds).not.toContain(ctx.buB.buId);
      expect(buScopeIds).not.toContain(ctx.teamB1.teamId);

      // team_manager A1 sees ONLY Team A1 (never BU A/B, Team A2, or Team B1)
      const tmRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/budgets/developer-defaults',
        headers: iapHeaders(ctx.teamManagerA1.email),
      });
      expect(tmRes.statusCode).toBe(200);
      const tmBody = tmRes.json() as DeveloperAllowanceDefaultsResponse;
      expect(tmBody.totalActiveUsers).toBeLessThan(buBody.totalActiveUsers);
      expect(tmBody.scopeOverrides.map((s) => s.scopeId)).toEqual([ctx.teamA1.teamId]);
    } finally {
      await ctx.built.app.close();
    }
  });

  it('P0: enforces anti-escalation on personal budget edits, bulk-apply, and DELETE /api/v1/topups/:requestId', async () => {
    const ctx = await createIsolatedOrg();
    try {
      // Personal budget edit anti-escalation
      expect(
        (
          await ctx.built.app.inject({
            method: 'PUT',
            url: `/api/v1/budgets/user/${ctx.orgAdmin.userId}`,
            headers: iapHeaders(ctx.buAdminA.email),
            payload: { monthlyUsdLimit: 50 },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await ctx.built.app.inject({
            method: 'PUT',
            url: `/api/v1/budgets/user/${ctx.orgAdmin.userId}`,
            headers: iapHeaders(ctx.teamManagerA1.email),
            payload: { monthlyUsdLimit: 50 },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await ctx.built.app.inject({
            method: 'PUT',
            url: `/api/v1/budgets/user/${ctx.buAdminA.userId}`,
            headers: iapHeaders(ctx.teamManagerA1.email),
            payload: { monthlyUsdLimit: 50 },
          })
        ).statusCode,
      ).toBe(403);

      // Bulk-apply anti-escalation (explicit userIds rejected with 403; team-wide alias skips superiors)
      expect(
        (
          await ctx.built.app.inject({
            method: 'POST',
            url: '/api/v1/budgets/bulk-apply',
            headers: iapHeaders(ctx.buAdminA.email),
            payload: { userIds: [ctx.orgAdmin.userId], monthlyUsdLimit: 10 },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await ctx.built.app.inject({
            method: 'POST',
            url: '/api/v1/budgets/bulk-apply',
            headers: iapHeaders(ctx.teamManagerA1.email),
            payload: { userIds: [ctx.buAdminA.userId], monthlyUsdLimit: 10 },
          })
        ).statusCode,
      ).toBe(403);

      // Alias /api/v1/hierarchy/bulk-apply-cap now works for team_manager on team members while protecting superiors
      const aliasRes = await ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/hierarchy/bulk-apply-cap',
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: { teamId: ctx.teamA1.teamId, monthlyUsdLimit: 175 },
      });
      expect(aliasRes.statusCode).toBe(200);
      expect((await ctx.built.services.repo.getBudgetPolicy('user', ctx.devA1.userId))?.monthlyUsdLimit).toBe(
        175,
      );
      expect((await ctx.built.services.repo.getBudgetPolicy('user', ctx.buAdminA.userId))?.monthlyUsdLimit).toBe(
        300,
      );
      expect((await ctx.built.services.repo.getBudgetPolicy('user', ctx.orgAdmin.userId))?.monthlyUsdLimit).toBe(
        500,
      );

      // Top-up revocation anti-escalation
      const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
      const teamGrant = await ctx.built.services.repo.createTopUpRequest({
        requesterUserId: ctx.teamManagerA1.userId,
        scopeType: 'team',
        scopeId: ctx.teamA1.teamId,
        requestedUsd: 500,
        durationDays: 7,
        justification: 'Sprint load',
        status: 'approved',
        approverEmail: ctx.orgAdmin.email,
        decidedAt: new Date().toISOString(),
        expiresAt,
      });
      const buGrant = await ctx.built.services.repo.createTopUpRequest({
        requesterUserId: ctx.buAdminA.userId,
        scopeType: 'bu',
        scopeId: ctx.buA.buId,
        requestedUsd: 1_000,
        durationDays: 7,
        justification: 'BU surge',
        status: 'approved',
        approverEmail: ctx.orgAdmin.email,
        decidedAt: new Date().toISOString(),
        expiresAt,
      });
      const buAdminPersonalGrant = await ctx.built.services.repo.createTopUpRequest({
        requesterUserId: ctx.buAdminA.userId,
        scopeType: 'user',
        scopeId: ctx.buAdminA.userId,
        requestedUsd: 100,
        durationDays: 7,
        justification: 'Personal review',
        status: 'approved',
        approverEmail: ctx.orgAdmin.email,
        decidedAt: new Date().toISOString(),
        expiresAt,
      });
      const orgAdminPersonalGrant = await ctx.built.services.repo.createTopUpRequest({
        requesterUserId: ctx.orgAdmin.userId,
        scopeType: 'user',
        scopeId: ctx.orgAdmin.userId,
        requestedUsd: 100,
        durationDays: 7,
        justification: 'Org admin work',
        status: 'approved',
        approverEmail: ctx.orgAdmin.email,
        decidedAt: new Date().toISOString(),
        expiresAt,
      });

      // team_manager blocked from revoking team grant, bu_admin grant, or org_admin grant
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/topups/${teamGrant.requestId}`,
            headers: iapHeaders(ctx.teamManagerA1.email),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/topups/${buAdminPersonalGrant.requestId}`,
            headers: iapHeaders(ctx.teamManagerA1.email),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/topups/${orgAdminPersonalGrant.requestId}`,
            headers: iapHeaders(ctx.teamManagerA1.email),
          })
        ).statusCode,
      ).toBe(403);

      // bu_admin blocked from revoking own-BU grant or org_admin personal grant
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/topups/${buGrant.requestId}`,
            headers: iapHeaders(ctx.buAdminA.email),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'DELETE',
            url: `/api/v1/topups/${orgAdminPersonalGrant.requestId}`,
            headers: iapHeaders(ctx.buAdminA.email),
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await ctx.built.app.close();
    }
  });

  it('P1: aligns server.ts RBAC, strict SoD on spend anomalies, device inventory, Cloud Trace, and inbox near-cap URL', async () => {
    process.env.GCP_PROJECT_ID = 'demo-trace-proj';
    const mockTraceClient = new CloudTraceClient();
    const w3cTraceId = '0123456789abcdef0123456789abcdef';
    vi.spyOn(mockTraceClient, 'getTrace').mockResolvedValue({
      projectId: 'demo-trace-proj',
      traceId: w3cTraceId,
      totalDurationMs: 42,
      spans: [
        {
          spanId: 'sp-1',
          traceId: w3cTraceId,
          parentSpanId: null,
          name: 'agy.gateway.request',
          service: 'agy-litellm-gateway',
          startOffsetMs: 0,
          durationMs: 42,
          status: 'ok',
          attributes: {},
        },
      ],
    });

    const ctx = await createIsolatedOrg({ cloudTraceClient: mockTraceClient });
    try {
      // Static route RBAC table assertions
      expect(getRequiredRolesForRoute('POST', '/api/v1/ops/test-telemetry-source')).toEqual([
        'org_admin',
      ]);
      expect(getRequiredRolesForRoute('GET', '/api/v1/ops/model-armor/template')).toEqual([
        'org_admin',
        'bu_admin',
        'security_auditor',
      ]);
      expect(getRequiredRolesForRoute('POST', '/api/v1/gateway/simulate')).toEqual([
        'org_admin',
        'bu_admin',
        'team_manager',
        'security_auditor',
      ]);
      expect(getRequiredRolesForRoute('POST', '/api/v1/hierarchy/bulk-apply-cap')).toEqual([
        'org_admin',
        'bu_admin',
        'team_manager',
      ]);
      expect(getRequiredRolesForRoute('GET', '/api/v1/broker/devices')).toEqual([
        'org_admin',
        'bu_admin',
        'team_manager',
      ]);
      expect(getRequiredRolesForRoute('PATCH', '/api/v1/analytics/anomalies/anm-1')).toEqual([
        'org_admin',
        'bu_admin',
      ]);

      // POST /api/v1/ops/test-telemetry-source -> 403 for bu_admin, 200 for org_admin
      expect(
        (
          await ctx.built.app.inject({
            method: 'POST',
            url: '/api/v1/ops/test-telemetry-source',
            headers: iapHeaders(ctx.buAdminA.email),
            payload: { source: 'custom_logs' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'POST',
            url: '/api/v1/ops/test-telemetry-source',
            headers: iapHeaders(ctx.orgAdmin.email),
            payload: { source: 'custom_logs' },
          })
        ).statusCode,
      ).toBe(200);

      // GET /api/v1/broker/devices -> 403 for finops_viewer, security_auditor, developer; 200 for team_manager/bu_admin/org_admin
      for (const excluded of [ctx.finopsViewer, ctx.securityAuditor, ctx.devA1]) {
        expect(
          (
            await ctx.built.app.inject({
              method: 'GET',
              url: '/api/v1/broker/devices',
              headers: iapHeaders(excluded.email),
            })
          ).statusCode,
          `broker/devices for ${excluded.role}`,
        ).toBe(403);
      }
      for (const allowed of [ctx.teamManagerA1, ctx.buAdminA, ctx.orgAdmin]) {
        expect(
          (
            await ctx.built.app.inject({
              method: 'GET',
              url: '/api/v1/broker/devices',
              headers: iapHeaders(allowed.email),
            })
          ).statusCode,
          `broker/devices for ${allowed.role}`,
        ).toBe(200);
      }

      // Strict SoD on FinOps anomalies: security_auditor can READ (200) but NEVER mutate (403)
      const anomaly = await ctx.built.services.repo.upsertFinOpsAnomaly({
        anomalyId: 'anm-sod-test-1',
        scopeType: 'user',
        scopeId: ctx.devA1.userId,
        scopeName: ctx.devA1.displayName,
        anomalyType: 'hourly_runaway',
        severity: 'warning',
        observedUsd: 45,
        baselineUsd: 10,
        zScore: 4.5,
        detailJson: '{}',
        detectedAt: new Date().toISOString(),
      });
      expect(canResolveSpendAnomalies(ctx.securityAuditor)).toBe(false);
      expect(canResolveSpendAnomalies(ctx.buAdminA)).toBe(true);
      expect(
        (
          await ctx.built.app.inject({
            method: 'GET',
            url: '/api/v1/analytics/anomalies',
            headers: iapHeaders(ctx.securityAuditor.email),
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await ctx.built.app.inject({
            method: 'PATCH',
            url: `/api/v1/analytics/anomalies/${anomaly.anomalyId}`,
            headers: iapHeaders(ctx.securityAuditor.email),
            payload: { status: 'resolved' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await ctx.built.app.inject({
            method: 'PATCH',
            url: `/api/v1/analytics/anomalies/${anomaly.anomalyId}`,
            headers: iapHeaders(ctx.buAdminA.email),
            payload: { status: 'resolved' },
          })
        ).statusCode,
      ).toBe(200);

      // security_auditor can query Cloud Trace directly
      const traceRes = await ctx.built.app.inject({
        method: 'GET',
        url: `/api/v1/logs/traces/${w3cTraceId}`,
        headers: iapHeaders(ctx.securityAuditor.email),
      });
      expect(traceRes.statusCode).toBe(200);
      expect(traceRes.json().source).toBe('cloud_trace');

      // Inbox grouped near-cap link uses /budgets/users?status=near_cap
      for (const u of [ctx.devA1, ctx.devA2, ctx.devB1, ctx.teamManagerA1]) {
        await ctx.built.services.repo.recordBudgetAlertIfNew(`dedup-${u.userId}`, {
          alertId: `alt-${u.userId}`,
          eventTs: new Date().toISOString(),
          scopeType: 'user_monthly',
          scopeId: u.userId,
          scopeName: u.displayName,
          thresholdPct: 90,
          actualPct: 92,
          spendUsd: 184,
          effectiveLimitUsd: 200,
          requestedModel: 'gemini-4-neon',
          actionTaken: 'DOWNGRADE',
          userEmail: u.email,
          acknowledged: false,
        });
      }
      const inboxRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/inbox?kind=budget',
        headers: iapHeaders(ctx.orgAdmin.email),
      });
      expect(inboxRes.statusCode).toBe(200);
      const grouped = (inboxRes.json().items as Array<{ id: string; openPath: string }>).find(
        (i) => i.id === 'budget:people',
      );
      expect(grouped?.openPath).toBe('/budgets/users?status=near_cap');
    } finally {
      await ctx.built.app.close();
    }
  });
});
