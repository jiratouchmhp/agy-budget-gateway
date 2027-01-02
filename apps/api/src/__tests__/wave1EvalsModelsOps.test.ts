import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EvalTrial } from '@agy/shared';
import { loadConfig } from '../config.js';
import { resolveBrokerRelaySecret } from '../routes/internalTelemetry.js';
import { buildApp, type BuiltApp } from '../server.js';
import {
  decryptWebhookUrl,
  dispatchAlert,
  encryptWebhookUrl,
  isEncryptedWebhookUrl,
  sendSmtpMail,
} from '../services/alertDispatcher.js';
import {
  issueTrialKey,
  redactTrialSecrets,
  resolveRunKeyUser,
} from '../services/evalRunner.js';
import { EvalRunnerJob } from '../services/evalRunnerJob.js';
import { isUnsafeInProcessEvalVmAllowed } from '../services/evalVerifiers.js';
import { LiteLlmClient } from '../services/litellmClient.js';
import {
  setDnsLookupForTests,
  validateAndNormalizeExtraHeaders,
} from '../services/modelOnboardingService.js';
import {
  clearStampedVsixCache,
  crc32,
  getCachedStampedVsix,
  normalizeZipEntryName,
  readZipEntryBuffer,
  upsertZipEntry,
  type ParsedZipEntry,
} from '../services/vsixStamper.js';
import {
  createEvalTestOrg,
  iapHeaders,
  jsonResponse,
  makeMinimalScratchSuitePayload,
} from './fixtures/evalOrg.js';

const openApps: BuiltApp[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalZip(): Buffer {
  // Minimal empty EOCD (22 bytes) then insert a file via upsertZipEntry
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  return upsertZipEntry(
    eocd,
    'extension/package.json',
    Buffer.from(JSON.stringify({ name: 'test-ext', version: '1.9.0' }), 'utf8'),
  );
}

const RUNNER_JOB = 'projects/acme-eval-proj/locations/us-central1/jobs/eval-runner';

function makeFakeRunnerJob(tokens: string[] = []): EvalRunnerJob {
  return new EvalRunnerJob(RUNNER_JOB, {
    tokenFetcher: async () => 'mock-access-token',
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        overrides?: { containerOverrides?: Array<{ env?: Array<{ name: string; value: string }> }> };
      };
      const tok = body.overrides?.containerOverrides?.[0]?.env?.find(
        (e) => e.name === 'EVAL_RUN_TOKEN',
      )?.value;
      if (tok) tokens.push(tok);
      return jsonResponse({ metadata: { name: `${RUNNER_JOB}/executions/exec-1` } });
    },
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  setDnsLookupForTests(null);
  clearStampedVsixCache();
  delete process.env.GCP_PROJECT_ID;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.EVAL_MAX_CONCURRENT_RUNS;
  delete process.env.ALERT_INGEST_TOKEN;
  delete process.env.PUBSUB_PUSH_TOKEN;
  delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;
  process.env.NODE_ENV = 'test';
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) await app.app.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Wave 1 Stage 2 Worker D — Webhooks, Alerts, Models, Onboarding, Evals & VSIX', () => {
  it('API-16 & API-59: encrypts webhook URLs at rest, masks them for bu_admin, supports plaintext fallback, and blocks redirect on test-webhook', async () => {
    const ctx = await createEvalTestOrg();
    openApps.push(ctx.built);

    const slackSecret = 'https://hooks.slack.com/services/T123/B456/TOPSECRET9999';
    const teamsSecret = 'https://acme.webhook.office.com/webhookb2/abc/Incoming/TEAMKEY8888';

    const putRes = await ctx.built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { slackWebhookUrl: slackSecret, teamsWebhookUrl: teamsSecret },
    });
    expect(putRes.statusCode).toBe(200);

    // Stored raw in repository must be encrypted (not plaintext)
    const rawStored = await ctx.built.services.repo.getOpsSettings();
    expect(isEncryptedWebhookUrl(rawStored.slackWebhookUrl)).toBe(true);
    expect(isEncryptedWebhookUrl(rawStored.teamsWebhookUrl)).toBe(true);
    expect(rawStored.slackWebhookUrl).not.toContain('TOPSECRET9999');

    // Case-preserving decrypt round-trip + transparent plaintext fallback
    const decrypted = decryptWebhookUrl(
      rawStored.slackWebhookUrl,
      ctx.built.services.config,
      ctx.built.services.sessionSecret,
    );
    expect(decrypted).toBe(slackSecret);
    expect(
      decryptWebhookUrl(
        'https://hooks.slack.com/services/T0/B0/LegacyPlain',
        ctx.built.services.config,
        ctx.built.services.sessionSecret,
      ),
    ).toBe('https://hooks.slack.com/services/T0/B0/LegacyPlain');

    // Dedicated MFA_ENCRYPTION_KEY round-trip + sessionSecret rotation fallback
    const encWithOld = encryptWebhookUrl(slackSecret, { mfaEncryptionKey: '' }, 'old-session-secret');
    expect(
      decryptWebhookUrl(encWithOld, { mfaEncryptionKey: 'new-dedicated-mfa-key' }, 'old-session-secret'),
    ).toBe(slackSecret);

    // bu_admin receives masked webhook URLs, never raw secret path or ciphertext
    const buGet = await ctx.built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/settings',
      headers: iapHeaders(ctx.buAdminA.email),
    });
    expect(buGet.statusCode).toBe(200);
    const buBody = buGet.json();
    expect(buBody.slackWebhookUrl).toBe('https://hooks.slack.com/.../9999');
    expect(buBody.teamsWebhookUrl).toBe('https://acme.webhook.office.com/.../8888');
    expect(buBody.slackWebhookConfigured).toBe(true);
    expect(buBody.teamsWebhookConfigured).toBe(true);
    expect(JSON.stringify(buBody)).not.toContain('TOPSECRET');
    expect(JSON.stringify(buBody)).not.toContain('enc:wh:v1:');

    // Sending back the masked sentinel on PATCH preserves the existing encrypted webhook
    const sentinelPatch = await ctx.built.app.inject({
      method: 'PATCH',
      url: '/api/v1/ops/settings',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { slackWebhookUrl: buBody.slackWebhookUrl },
    });
    expect(sentinelPatch.statusCode).toBe(200);
    expect(
      decryptWebhookUrl(
        (await ctx.built.services.repo.getOpsSettings()).slackWebhookUrl,
        ctx.built.services.config,
        ctx.built.services.sessionSecret,
      ),
    ).toBe(slackSecret);

    // POST /ops/test-webhook routes via safeFetchPublicHttps and blocks 3xx redirects
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
    );
    const redirRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/test-webhook',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { channel: 'slack' },
    });
    expect(redirRes.statusCode).toBe(400);
    expect(redirRes.json().code).toBe('UNSAFE_WEBHOOK_URL');

    // dispatchAlert decrypts stored webhook and skips on 3xx redirect
    const alertRes = await dispatchAlert(
      ctx.built.services,
      { category: 'test', severity: 'info', title: 'T', summary: 'S', text: 'Body' },
      {
        fetchImpl: async () =>
          new Response(null, { status: 307, headers: { location: 'https://10.0.0.1/steal' } }),
      },
    );
    expect(alertRes.channels.find((c) => c.channel === 'slack')).toMatchObject({
      status: 'skipped',
      reason: 'unsafe_webhook_redirect',
    });
  });

  it('API-59: rejects forbidden credential headers in extra_headers_json on helper, POST /models draft, and import-config', async () => {
    const forbidden = [
      'authorization',
      'Proxy-Authorization',
      'Cookie',
      'x-api-key',
      'X-Goog-Api-Key',
      'x-agy-relay-secret',
      'X-Goog-IAP-JWT-Assertion',
    ];
    for (const header of forbidden) {
      expect(() => validateAndNormalizeExtraHeaders({ [header]: 'secret-val' })).toThrow(/forbidden/i);
    }
    expect(validateAndNormalizeExtraHeaders({ 'X-Custom-Tenant': 'acme' })).toEqual({
      'X-Custom-Tenant': 'acme',
    });

    const ctx = await createEvalTestOrg();
    openApps.push(ctx.built);

    const createRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        modelId: 'draft-bad-header',
        displayName: 'Draft Bad Header',
        provider: 'openai',
        tier: 'pro',
        enabled: false,
        lifecycleStatus: 'draft',
        deploymentBackend: 'external_provider_key',
        upstreamModelId: 'gpt-4o',
        inputUsdPer1m: 1,
        outputUsdPer1m: 2,
        cachedInputUsdPer1m: 0.1,
        thinkingOutputUsdPer1m: 2,
        longContextThreshold: 0,
        longContextMultiplier: 1,
        downgradeTargetModelId: null,
        extraHeaders: { Authorization: 'Bearer leaked' },
      },
    });
    expect(createRes.statusCode).toBe(400);
    expect(createRes.json().code).toBe('INVALID_EXTRA_HEADERS');

    const importBadHeader = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        config: {
          schemaVersion: '1.0',
          organizations: [],
          businessUnits: [],
          teams: [],
          budgetPolicies: [],
          models: [
            {
              modelId: 'import-bad-header',
              displayName: 'Import Bad Header',
              provider: 'openai',
              tier: 'pro',
              enabled: false,
              deploymentBackend: 'external_provider_key',
              upstreamModelId: 'gpt-4o',
              inputUsdPer1m: 1,
              outputUsdPer1m: 2,
              cachedInputUsdPer1m: 0.1,
              thinkingOutputUsdPer1m: 2,
              longContextThreshold: 0,
              longContextMultiplier: 1,
              downgradeTargetModelId: null,
              contextWindowTokens: 128000,
              maxOutputTokens: 4096,
              supportsImages: false,
              extraHeaders: { 'x-api-key': 'sk-secret' },
            },
          ],
        },
      },
    });
    expect(importBadHeader.statusCode).toBe(400);
    expect(importBadHeader.json().code).toBe('INVALID_EXTRA_HEADERS');
  });

  it('API-39: import-config ignores security-downgrading fields unless applySecuritySettings=true, validates apiBase against existing allowPrivateVpcEndpoints, and logs redacted before/after diff', async () => {
    const ctx = await createEvalTestOrg();
    openApps.push(ctx.built);

    await ctx.built.services.repo.upsertOpsSettings({
      modelArmorMode: 'enforce_mask',
      failClosedOnRedisError: true,
      allowPrivateVpcEndpoints: false,
      allowPhase1StaticKeys: false,
      allowOrgAdminSelfApproval: false,
      enforceAntigravityClientOnly: true,
    });

    // 1. Same-payload allowPrivateVpcEndpoints=true cannot bypass apiBase SSRF validation
    const ssrfImport = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config?applySecuritySettings=true',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        config: {
          schemaVersion: '1.0',
          organizations: [],
          businessUnits: [],
          teams: [],
          budgetPolicies: [],
          models: [
            {
              modelId: 'private-vpc-bypass',
              displayName: 'Private',
              provider: 'custom_openai',
              tier: 'pro',
              enabled: false,
              deploymentBackend: 'openai_compatible_custom',
              upstreamModelId: 'local-llm',
              apiBase: 'https://10.20.30.40/v1',
              inputUsdPer1m: 1,
              outputUsdPer1m: 2,
              cachedInputUsdPer1m: 0,
              thinkingOutputUsdPer1m: 0,
              longContextThreshold: 0,
              longContextMultiplier: 1,
              downgradeTargetModelId: null,
              contextWindowTokens: 128000,
              maxOutputTokens: 4096,
              supportsImages: false,
            },
          ],
          opsSettings: { allowPrivateVpcEndpoints: true },
        },
      },
    });
    expect(ssrfImport.statusCode).toBe(400);
    expect(ssrfImport.json().code).toBe('UNSAFE_IMPORT_URL');

    // 2. Without applySecuritySettings, security-downgrading fields are ignored while safe fields apply
    const downgradedImport = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        config: {
          schemaVersion: '1.0',
          organizations: [],
          businessUnits: [],
          teams: [],
          budgetPolicies: [],
          models: [],
          opsSettings: {
            modelArmorMode: 'disabled',
            failClosedOnRedisError: false,
            allowPrivateVpcEndpoints: true,
            allowPhase1StaticKeys: true,
            allowOrgAdminSelfApproval: true,
            enforceAntigravityClientOnly: false,
            promptAuditRetentionDays: 30,
          },
        },
      },
    });
    expect(downgradedImport.statusCode).toBe(200);
    const afterIgnored = await ctx.built.services.repo.getOpsSettings();
    expect(afterIgnored.modelArmorMode).toBe('enforce_mask');
    expect(afterIgnored.failClosedOnRedisError).toBe(true);
    expect(afterIgnored.allowPrivateVpcEndpoints).toBe(false);
    expect(afterIgnored.allowPhase1StaticKeys).toBe(false);
    expect(afterIgnored.allowOrgAdminSelfApproval).toBe(false);
    expect(afterIgnored.enforceAntigravityClientOnly).toBe(true);
    expect(afterIgnored.promptAuditRetentionDays).toBe(30);

    // Audit event records redacted before/after diff
    const audits = await ctx.built.services.repo.listAdminAuditEvents({
      action: 'ops.config_import',
      limit: 5,
    });
    expect(audits.events.length).toBeGreaterThanOrEqual(1);
    const beforeAudit = JSON.parse(audits.events[0].beforeJson ?? '{}');
    const afterAudit = JSON.parse(audits.events[0].afterJson ?? '{}');
    expect(beforeAudit.opsSettings?.promptAuditRetentionDays).toBeDefined();
    expect(afterAudit.opsSettings?.promptAuditRetentionDays).toBe(30);
    expect(afterAudit.ignoredSecurityFields).toContain('opsSettings.modelArmorMode');

    // 3. Explicit opt-in applySecuritySettings=true applies them
    const optInImport = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/import-config',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        applySecuritySettings: true,
        config: {
          schemaVersion: '1.0',
          organizations: [],
          businessUnits: [],
          teams: [],
          budgetPolicies: [],
          models: [],
          opsSettings: { modelArmorMode: 'observe_only' },
        },
      },
    });
    expect(optInImport.statusCode).toBe(200);
    expect((await ctx.built.services.repo.getOpsSettings()).modelArmorMode).toBe('observe_only');
  });

  it('API-49 & API-61: blocks onboarding/users batch lockout and audits revoke-phase1-keys on partial LiteLLM failure', async () => {
    const deleteCalls: string[] = [];
    const remoteClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm.internal.example',
        litellmMasterKey: 'sk-master-test',
      }),
      {
        fetchImpl: async (url, init) => {
          if (String(url).endsWith('/key/delete')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { keys?: string[] };
            deleteCalls.push(...(body.keys ?? []));
            return new Response('upstream boom', { status: 500 });
          }
          return jsonResponse({ ok: true });
        },
      },
    );
    const ctx = await createEvalTestOrg({ litellmClient: remoteClient });
    openApps.push(ctx.built);

    // Demoting the sole active org_admin via onboarding/users batch -> 409 LAST_ORG_ADMIN_PROTECTED
    const lockoutRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/users',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        users: [
          {
            email: ctx.orgAdmin.email,
            displayName: 'Demoted Admin',
            teamId: ctx.teamA1.teamId,
            role: 'developer',
            monthlyUsdLimit: 100,
            dailyUsdLimit: 25,
          },
        ],
      },
    });
    expect(lockoutRes.statusCode).toBe(409);
    expect(lockoutRes.json().code).toBe('LAST_ORG_ADMIN_PROTECTED');
    expect((await ctx.built.services.repo.getUser(ctx.orgAdmin.userId))?.role).toBe('org_admin');

    // revoke-phase1-keys still emits ops.revoke_phase1_keys audit & enqueues outbox when deleteKey throws
    await ctx.built.services.repo.createIssuedKey({
      userId: ctx.developer.userId,
      keyPrefix: 'sk-agy-p1-ab',
      litellmKeyHash: 'hash-p1-fail-1',
      keyAlias: 'p1-dev-1',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const revRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/revoke-phase1-keys',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { disablePhase1: true, reason: 'cutover' },
    });
    expect(revRes.statusCode).toBeGreaterThanOrEqual(500);
    expect(deleteCalls).toContain('hash-p1-fail-1');

    const audits = await ctx.built.services.repo.listAdminAuditEvents({
      action: 'ops.revoke_phase1_keys',
      limit: 5,
    });
    expect(audits.events).toHaveLength(1);
    const after = JSON.parse(audits.events[0].afterJson ?? '{}');
    expect(after.partialFailure).toBe(true);
    expect(after.failedCount).toBe(1);
    expect(after.revokedCount).toBe(1);

    const outbox = await ctx.built.services.repo.listDueRevocationOutbox(
      new Date(Date.now() + 60_000).toISOString(),
      10,
    );
    expect(outbox.some((e) => e.targetId === 'hash-p1-fail-1')).toBe(true);
  });

  it('API-64: pins projectId on Model Garden/Model Armor, uses versioned LiteLLM credentials on rotation (no delete-before-create on 409), and blocks mdm-config for finops_viewer/security_auditor', async () => {
    process.env.GCP_PROJECT_ID = 'pinned-deploy-proj';
    const opsLog: string[] = [];
    const createdCreds = new Set<string>();
    const remoteClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm.internal.example',
        litellmMasterKey: 'sk-master-test',
      }),
      {
        fetchImpl: async (url, init) => {
          const u = String(url);
          const method = (init?.method ?? 'GET').toUpperCase();
          if (u.endsWith('/credentials') && method === 'POST') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { credential_name: string };
            opsLog.push(`CREATE:${body.credential_name}`);
            if (createdCreds.has(body.credential_name)) {
              return new Response('already exists', { status: 409 });
            }
            createdCreds.add(body.credential_name);
            return jsonResponse({ ok: true });
          }
          if (u.includes('/credentials/') && method === 'DELETE') {
            const name = decodeURIComponent(u.split('/credentials/')[1]!);
            opsLog.push(`DELETE:${name}`);
            const existed = createdCreds.delete(name);
            return new Response('', { status: existed ? 200 : 404 });
          }
          if (u.includes('/model/') && (method === 'PATCH' || method === 'POST')) {
            opsLog.push('UPDATE_MODEL');
            return jsonResponse({ ok: true });
          }
          return jsonResponse({ data: [] });
        },
      },
    );

    // Direct 409 test: createCredential must NOT delete on 409
    createdCreds.add('agy-cred-existing');
    const conflictRes = await remoteClient.createCredential({
      credentialName: 'agy-cred-existing',
      credentialValues: { api_key: 'sk-test' },
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict).toBe(true);
    expect(opsLog).toEqual(['CREATE:agy-cred-existing']);
    opsLog.length = 0;

    // 404 on deleteCredential reports notFound, NOT unsupported
    const delMissing = await remoteClient.deleteCredential('agy-cred-does-not-exist');
    expect(delMissing).toEqual({ deleted: false, notFound: true });
    opsLog.length = 0;

    const ctx = await createEvalTestOrg({ litellmClient: remoteClient });
    openApps.push(ctx.built);

    // Cross-project projectId rejected with 400
    const badDiscover = await ctx.built.app.inject({
      method: 'GET',
      url: '/api/v1/models/discover-model-garden?projectId=other-victim-proj',
      headers: iapHeaders(ctx.orgAdmin.email),
    });
    expect(badDiscover.statusCode).toBe(400);
    expect(badDiscover.json().code).toBe('INVALID_PROJECT_ID');

    const badStatus = await ctx.built.app.inject({
      method: 'GET',
      url: '/api/v1/models/model-garden/status?publisher=google&modelSlug=gemini-2.5-pro&location=global&projectId=other-victim-proj',
      headers: iapHeaders(ctx.orgAdmin.email),
    });
    expect(badStatus.statusCode).toBe(400);
    expect(badStatus.json().code).toBe('INVALID_PROJECT_ID');

    // mdm-config blocked for finops_viewer and security_auditor
    for (const user of [ctx.finopsViewer, ctx.securityAuditor]) {
      const mdmRes = await ctx.built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/mdm-config/phase2',
        headers: iapHeaders(user.email),
      });
      expect(mdmRes.statusCode).toBe(403);
    }

    // Create vault credential (caller-supplied litellmCredentialName is ignored), bind model, rotate
    const credCreate = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/model-credentials',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        credentialId: 'cred-ver-rot',
        name: 'Versioned Cred',
        provider: 'openai',
        storageMode: 'litellm_encrypted_vault',
        apiKey: 'sk-proj-initial-1111',
        litellmCredentialName: 'agy-cred-existing',
      },
    });
    expect(credCreate.statusCode).toBe(201);
    expect(credCreate.json().litellmCredentialName).toBe('agy-cred-cred-ver-rot');

    await ctx.built.services.repo.createModel({
      modelId: 'ext-rot-model',
      displayName: 'Ext Rot',
      provider: 'openai',
      tier: 'pro',
      enabled: true,
      lifecycleStatus: 'active',
      deploymentBackend: 'external_provider_key',
      upstreamModelId: 'gpt-4o',
      credentialId: 'cred-ver-rot',
      litellmModelId: 'lm-rot-1',
      inputUsdPer1m: 1,
      outputUsdPer1m: 2,
      cachedInputUsdPer1m: 0.1,
      thinkingOutputUsdPer1m: 2,
      longContextThreshold: 0,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
    });

    opsLog.length = 0;
    const rotRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/model-credentials/cred-ver-rot/rotate',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { apiKey: 'sk-proj-rotated-2222', skipLiveTest: true },
    });
    expect(rotRes.statusCode).toBe(200);
    const newName = rotRes.json().litellmCredentialName as string;
    expect(newName).toMatch(/^agy-cred-cred-ver-rot-r/);
    // Exact order: CREATE new -> UPDATE_MODEL -> DELETE old
    const createIdx = opsLog.indexOf(`CREATE:${newName}`);
    const updateIdx = opsLog.indexOf('UPDATE_MODEL');
    const deleteIdx = opsLog.indexOf('DELETE:agy-cred-cred-ver-rot');
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(updateIdx).toBeGreaterThan(createIdx);
    expect(deleteIdx).toBeGreaterThan(updateIdx);
  });

  it('API-62: alerts.ts rejects ?token= query param, accepts headers, ignores GET ?evaluate=true mutation, and exposes POST /analytics/anomalies/evaluate', async () => {
    process.env.ALERT_INGEST_TOKEN = 'ingest-secret-xyz';
    const ctx = await createEvalTestOrg();
    openApps.push(ctx.built);

    const payload = {
      message: {
        data: Buffer.from(
          JSON.stringify({
            type: 'budget_threshold',
            scope: 'user_daily',
            scopeId: ctx.developer.userId,
            thresholdPct: 80,
            spendUsd: 40,
            effectiveLimitUsd: 50,
          }),
        ).toString('base64'),
        messageId: 'm-1',
      },
    };

    const queryTokRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/alerts/ingest?token=ingest-secret-xyz',
      payload,
    });
    expect(queryTokRes.statusCode).toBe(401);
    expect(queryTokRes.json().code).toBe('QUERY_TOKEN_NOT_ALLOWED');

    const headerTokRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/alerts/ingest',
      headers: { 'x-agy-relay-secret': 'ingest-secret-xyz' },
      payload,
    });
    expect(headerTokRes.statusCode).toBe(200);

    const getEvalRes = await ctx.built.app.inject({
      method: 'GET',
      url: '/api/v1/analytics/anomalies?evaluate=true',
      headers: iapHeaders(ctx.orgAdmin.email),
    });
    expect(getEvalRes.statusCode).toBe(200);
    expect(getEvalRes.json().evaluated).toBe(false);

    const postEvalForbidden = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/analytics/anomalies/evaluate',
      headers: iapHeaders(ctx.buAdminA.email),
      payload: {},
    });
    expect(postEvalForbidden.statusCode).toBe(403);

    const postEvalOk = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/analytics/anomalies/evaluate',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { minUsd: 5, zThreshold: 2 },
    });
    expect(postEvalOk.statusCode).toBe(200);
    expect(postEvalOk.json().evaluated).toBe(true);
  });

  it('API-01, API-35, API-36, API-37, API-63: eval VM prod block, resolveRunKeyUser no org_admin fallback, issueTrialKey budget/models, concurrency/preflight lock, teamId isolation, turns redaction, and SOC read audit', async () => {
    // API-01: never allowed in production
    process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM = 'true';
    process.env.NODE_ENV = 'production';
    expect(isUnsafeInProcessEvalVmAllowed()).toBe(false);
    process.env.NODE_ENV = 'test';
    delete process.env.ALLOW_UNSAFE_IN_PROCESS_EVAL_VM;

    const generatedKeyPayloads: Array<Record<string, unknown>> = [];
    const runnerTokens: string[] = [];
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
            const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            generatedKeyPayloads.push(body);
            return jsonResponse({
              key: `sk-eval-${generatedKeyPayloads.length}`,
              token: `hash-eval-${generatedKeyPayloads.length}`,
            });
          }
          if (u.endsWith('/key/delete')) {
            return jsonResponse({ deleted: true });
          }
          return jsonResponse({ ok: true });
        },
      },
    );
    const ctx = await createEvalTestOrg({
      litellmClient: remoteClient,
      evalRunnerJob: makeFakeRunnerJob(runnerTokens),
    });
    openApps.push(ctx.built);
    const { repo } = ctx.built.services;

    // API-35: resolveRunKeyUser fails closed for deleted/missing creator & resolves PAT to ownerUserId
    const baseRun = {
      runId: 'run-x',
      suiteId: 'suite-x',
      status: 'queued' as const,
      targetModels: ['gemini-helium'],
      settings: [{ modelId: 'gemini-helium', effort: 'default' as const }],
      attempts: 1,
      harness: 'agy' as const,
      harnessVersion: null,
      runnerState: null,
      maxCostPerAttemptUsd: 1.5,
      statusReason: null,
      judgeModelId: null,
      judgeMode: 'expert_blind' as const,
      maxTurns: 6,
      maxBudgetUsd: 5,
      totalTrials: 1,
      completedTrials: 0,
      totalCostUsd: 0,
      verdict: null,
      createdBy: 'deleted-user@acme.example',
      buId: ctx.buA.buId,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };
    expect(await resolveRunKeyUser(ctx.built.services, baseRun)).toBeNull();

    const pat = await repo.createAdminApiToken({
      name: 'BU PAT',
      tokenHash: crypto.createHash('sha256').update('pat-raw-1').digest('hex'),
      tokenPrefix: 'pat_agy_1234',
      role: 'bu_admin',
      buId: ctx.buA.buId,
      ownerUserId: ctx.buAdminA.userId,
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const resolvedPatOwner = await resolveRunKeyUser(ctx.built.services, {
      ...baseRun,
      createdBy: `pat-${pat.tokenId}@api-token.local`,
    });
    expect(resolvedPatOwner?.userId).toBe(ctx.buAdminA.userId);
    expect(resolvedPatOwner?.role).toBe('bu_admin');

    // API-35: issueTrialKey passes max_budget and models: [trial.modelId]
    await issueTrialKey(ctx.built.services, ctx.buAdminA, 'trial-1', {
      maxBudgetUsd: 0.75,
      models: ['gemini-helium'],
    });
    expect(generatedKeyPayloads.at(-1)).toMatchObject({
      max_budget: 0.75,
      models: ['gemini-helium'],
    });

    // API-63: redactTrialSecrets masks secrets inside trial.turns
    const secretVal = 'MY_SUPER_TASK_SECRET_XYZ';
    const sampleTrial: EvalTrial = {
      trialId: 't-redact',
      runId: 'r-1',
      caseId: 'c-1',
      modelId: 'gemini-2.5-flash',
      effort: 'default',
      attempt: 1,
      status: 'failed',
      claimedBy: null,
      heartbeatAt: null,
      servedModel: null,
      wasDowngraded: false,
      modelArmorVerdict: null,
      errorCode: null,
      blockCategory: null,
      turnsCount: 1,
      stepsCount: 1,
      observedEfforts: [],
      toolCallsCount: 1,
      toolErrorsCount: 0,
      inputTokens: 10,
      cachedTokens: 0,
      outputTokens: 5,
      thinkingTokens: 0,
      costUsd: 0.01,
      latencyMs: 100,
      ttftMs: null,
      compilePassed: false,
      testsPassed: 0,
      testsTotal: 1,
      testsFailedNames: [],
      hallucinationCount: 0,
      hallucinations: [],
      deterministicScore: 0,
      judgeScore: null,
      judgeRubric: null,
      compositeScore: null,
      finalDiff: null,
      finalOutputText: null,
      failureReason: null,
      explanation: null,
      turns: [
        {
          turnId: 'turn-1',
          trialId: 't-redact',
          turnIndex: 0,
          requestId: null,
          traceId: null,
          toolCalls: [
            {
              name: 'bash',
              arguments: { cmd: `echo ${secretVal}` },
              rawArguments: `{"cmd":"echo ${secretVal}"}`,
            },
          ],
          toolResults: [
            { name: 'bash', ok: false, output: `got ${secretVal}`, error: `err ${secretVal}` },
          ],
          inputTokens: 10,
          cachedTokens: 0,
          outputTokens: 5,
          thinkingTokens: 0,
          costUsd: 0.01,
          latencyMs: 100,
          modelArmorVerdict: null,
        },
      ],
    };
    const redacted = redactTrialSecrets(sampleTrial, [secretVal]);
    expect(JSON.stringify(redacted.turns)).not.toContain(secretVal);

    // API-36: concurrency cap + preflight lock deducting in-flight run budgets
    const teamA2 = await repo.createTeam({
      orgId: ctx.buA.orgId,
      buId: ctx.buA.buId,
      name: 'Team A2',
      managerEmail: 'tm-a2@acme.example',
    });
    const tmA2 = await repo.createUser({
      email: 'tm-a2@acme.example',
      displayName: 'TM A2',
      orgId: ctx.buA.orgId,
      buId: ctx.buA.buId,
      teamId: teamA2.teamId,
      role: 'team_manager',
      status: 'active',
    });
    // Set teamA1 monthly limit to $15 (auto-downgrade default 90% => $13.50 threshold)
    await repo.upsertBudgetPolicy('team', ctx.teamA1.teamId, { monthlyUsdLimit: 15 });
    await repo.upsertBudgetPolicy('bu', ctx.buA.buId, { monthlyUsdLimit: 1000 });

    const suiteRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/suites',
      headers: iapHeaders(ctx.teamManagerA1.email),
      payload: makeMinimalScratchSuitePayload('Team A1 Suite'),
    });
    expect(suiteRes.statusCode).toBe(201);
    const suiteId = suiteRes.json().suiteId as string;

    const launchBody = {
      suiteId,
      settings: [{ modelId: 'gemini-helium', effort: 'low' }],
      attempts: 1,
      maxBudgetUsd: 8,
      allowPartial: true,
    };
    // Parallel launches of $8 each on a $15 team cap: only 1 may succeed (8 + 8 = 16 > 15)
    const [r1, r2] = await Promise.all([
      ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: launchBody,
      }),
      ctx.built.app.inject({
        method: 'POST',
        url: '/api/v1/evals/runs',
        headers: iapHeaders(ctx.teamManagerA1.email),
        payload: launchBody,
      }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([201, 409]);
    const winningRunId = (r1.statusCode === 201 ? r1.json() : r2.json()).runId as string;

    // API-63: team_manager from Team A2 in the same BU cannot view Team A1's run
    const crossTeamGet = await ctx.built.app.inject({
      method: 'GET',
      url: `/api/v1/evals/runs/${winningRunId}`,
      headers: iapHeaders(tmA2.email),
    });
    expect(crossTeamGet.statusCode).toBe(403);

    // Concurrency cap: EVAL_MAX_CONCURRENT_RUNS=1 blocks any second active run
    process.env.EVAL_MAX_CONCURRENT_RUNS = '1';
    await repo.upsertBudgetPolicy('team', ctx.teamA1.teamId, { monthlyUsdLimit: 1000 });
    const thirdRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runs',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: { ...launchBody, maxBudgetUsd: 3 },
    });
    expect(thirdRes.statusCode).toBe(429);
    expect(thirdRes.json().code).toBe('EVAL_CONCURRENCY_LIMIT_REACHED');

    // API-01: claim materializes legacy testCode as hidden test when VM disabled, and /result validates test counts & returns 503 when tests=null
    const relaySecret = resolveBrokerRelaySecret(ctx.built.services.config);
    const runToken = runnerTokens.at(-1)!;
    const claimRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runner/claim',
      headers: { 'x-agy-relay-secret': relaySecret, 'x-agy-eval-run-token': runToken },
      payload: { runId: winningRunId, workerId: 'w-1', harnessVersion: 'agy 1.9.0' },
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json().trial;
    expect(claimed.task.testRunner).toBe('node');
    expect(claimed.task.hiddenTests.length).toBeGreaterThan(0);

    // Inconsistent test counts rejected with 400 (schema blocks passed > total; route blocks passed + failedNames > total)
    const baseResultPayload = {
      runId: winningRunId,
      trialId: claimed.trialId,
      workerId: 'w-1',
      outcome: 'finished',
      exitCode: 0,
      usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
      uncountedUsage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 },
      longContextUsage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 },
      uncountedLongContextUsage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0 },
      steps: 1,
      toolCalls: 0,
      durationMs: 50,
      observedEfforts: [],
      servedModels: ['gemini-helium'],
      downgraded: false,
      blocked: false,
      files: [],
      diff: '',
      finalText: '',
      checkRuns: null,
    };
    const badSchemaResult = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runner/result',
      headers: { 'x-agy-relay-secret': relaySecret, 'x-agy-eval-run-token': runToken },
      payload: { ...baseResultPayload, tests: { passed: 5, total: 2, failedNames: [] } },
    });
    expect(badSchemaResult.statusCode).toBe(400);
    expect(badSchemaResult.json().code).toBe('VALIDATION_ERROR');

    const badCountResult = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runner/result',
      headers: { 'x-agy-relay-secret': relaySecret, 'x-agy-eval-run-token': runToken },
      payload: { ...baseResultPayload, tests: { passed: 2, total: 2, failedNames: ['contradictory-fail'] } },
    });
    expect(badCountResult.statusCode).toBe(400);
    expect(badCountResult.json().code).toBe('INVALID_TEST_RESULT');

    // Missing tests when VM disabled returns 503 EVAL_RUNNER_REQUIRED
    const noTestsResult = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runner/result',
      headers: { 'x-agy-relay-secret': relaySecret, 'x-agy-eval-run-token': runToken },
      payload: { ...baseResultPayload, tests: null },
    });
    expect(noTestsResult.statusCode).toBe(503);
    expect(noTestsResult.json().code).toBe('EVAL_RUNNER_REQUIRED');

    // API-37: reading a SOC eval suite emits soc.view audit event
    const socCreateRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/suites',
      headers: iapHeaders(ctx.orgAdmin.email, { 'x-agy-access-reason': 'security audit verification' }),
      payload: {
        ...makeMinimalScratchSuitePayload('SOC Suite'),
        sourceMode: 'logs_soc',
        containsSocPrompt: true,
        sourceBuId: ctx.buA.buId,
      },
    });
    expect(socCreateRes.statusCode).toBe(201);
    const socSuite = socCreateRes.json() as { suiteId: string };
    const beforeSocAudits = await repo.listAdminAuditEvents({ action: 'soc.view', limit: 50 });
    const socRead = await ctx.built.app.inject({
      method: 'GET',
      url: `/api/v1/evals/suites/${socSuite.suiteId}`,
      headers: iapHeaders(ctx.orgAdmin.email),
    });
    expect(socRead.statusCode).toBe(200);
    const afterSocAudits = await repo.listAdminAuditEvents({ action: 'soc.view', limit: 50 });
    expect(afterSocAudits.events.length).toBeGreaterThan(beforeSocAudits.events.length);
  });

  it('API-71: vsixStamper rejects zip-bomb inflation, rejects .. and leading / or \\, and deduplicates concurrent getCachedStampedVsix calls', async () => {
    expect(() => normalizeZipEntryName('../evil.txt')).toThrow(/traversal/i);
    expect(() => normalizeZipEntryName('extension/../../evil.txt')).toThrow(/traversal/i);
    expect(() => normalizeZipEntryName('/etc/passwd')).toThrow(/invalid/i);
    expect(() => normalizeZipEntryName('\\windows\\win.ini')).toThrow(/invalid/i);
    expect(normalizeZipEntryName('extension/defaults.json')).toBe('extension/defaults.json');

    // Zip-bomb: 2 MiB of zeros deflated to a few KB, inflated with 1024-byte cap (spoofed header size)
    const raw = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const compressed = zlib.deflateRawSync(raw);
    const fakeEntry: ParsedZipEntry = {
      name: 'extension/bomb.bin',
      nameBuf: Buffer.from('extension/bomb.bin'),
      versionMadeBy: 20,
      versionNeeded: 20,
      flags: 0,
      method: 8,
      dosTime: 0,
      dosDate: 0,
      crc32: crc32(raw),
      compressedSize: compressed.length,
      uncompressedSize: 512, // spoofed below cap
      diskNumberStart: 0,
      internalAttrs: 0,
      externalAttrs: 0,
      localHeaderOffset: 0,
      localExtra: Buffer.alloc(0),
      cdExtra: Buffer.alloc(0),
      comment: Buffer.alloc(0),
      compressedData: compressed,
    };
    expect(() => readZipEntryBuffer(fakeEntry, 1024)).toThrow();

    // Concurrent getCachedStampedVsix deduplicates fs.promises.readFile to a single read
    const dir = makeTempDir('agy-vsix-dedup-');
    const vsixPath = path.join(dir, 'base.vsix');
    const zipBuf = makeMinimalZip();
    fs.writeFileSync(vsixPath, zipBuf);
    const stat = fs.statSync(vsixPath);

    let readCount = 0;
    const origReadFile = fs.promises.readFile;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      if (String(p) === vsixPath) {
        readCount += 1;
        await new Promise((r) => setTimeout(r, 30));
      }
      return origReadFile(p, ...(rest as []));
    });

    const defaults = {
      defaultPortalUrl: 'https://portal.acme-corp.internal/me',
      defaultBrokerUrl: 'https://gw.acme-corp.internal/agy-broker',
      defaultGatewayUrl: 'https://gw.acme-corp.internal',
      trustedBrokerHosts: ['gw.acme-corp.internal'],
      preconfiguredHost: 'portal.acme-corp.internal',
    };
    const [a, b, c] = await Promise.all([
      getCachedStampedVsix(vsixPath, stat, defaults),
      getCachedStampedVsix(vsixPath, stat, defaults),
      getCachedStampedVsix(vsixPath, stat, defaults),
    ]);
    expect(readCount).toBe(1);
    expect(a.sha256).toBe(b.sha256);
    expect(b.sha256).toBe(c.sha256);
    expect(a.stamped).toBe(true);
  });

  it('API-64 (setup.ts) & standalone buildApp smoke: Windows MDM scripts lock directory ACLs and move from temp file', async () => {
    const dir = makeTempDir('agy-setup-win-');
    const built = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      sqlitePath: path.join(dir, 'cp.db'),
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@acme.example',
    });
    openApps.push(built);
    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/windows?includeToolPolicies=true',
      headers: iapHeaders('admin@acme.example'),
    });
    expect(res.statusCode).toBe(200);
    const text = res.body;
    expect(text).toContain('icacls $PolicyDir /inheritance:r');
    expect(text).toContain('Move-Item -LiteralPath $TempPolicy -Destination $PolicyFile -Force');
    expect(text).toContain('icacls $CodexPolicyDir /inheritance:r');
    expect(text).toContain('Move-Item -LiteralPath $CodexTemp -Destination $CodexDest -Force');
  });

  it('API-62 (SMTP TLS) & API-36 (allowedModelIds) & API-63 (unknown egressBoundary fail-closed)', async () => {
    // SMTP TLS enforces rejectUnauthorized: true even when login credentials are absent
    let observedRejectUnauthorized: boolean | undefined;
    vi.spyOn(tls, 'connect').mockImplementation(((opts: tls.ConnectionOptions) => {
      observedRejectUnauthorized = opts.rejectUnauthorized;
      throw new Error('stub-stop');
    }) as typeof tls.connect);
    await expect(
      sendSmtpMail(
        { host: 'smtp.acme.example', port: 465, secure: true, from: 'alerts@acme.example' },
        { to: ['ops@acme.example'], subject: 'Hi', text: 'Body' },
      ),
    ).rejects.toThrow('stub-stop');
    expect(observedRejectUnauthorized).toBe(true);
    vi.restoreAllMocks();

    // Even with SMTP_TLS_REJECT_UNAUTHORIZED=false in production, rejectUnauthorized remains true
    process.env.NODE_ENV = 'production';
    process.env.SMTP_TLS_REJECT_UNAUTHORIZED = 'false';
    observedRejectUnauthorized = undefined;
    vi.spyOn(tls, 'connect').mockImplementation(((opts: tls.ConnectionOptions) => {
      observedRejectUnauthorized = opts.rejectUnauthorized;
      throw new Error('stub-stop-prod');
    }) as typeof tls.connect);
    await expect(
      sendSmtpMail(
        { host: 'smtp.acme.example', port: 465, secure: true, from: 'alerts@acme.example' },
        { to: ['ops@acme.example'], subject: 'Hi', text: 'Body' },
      ),
    ).rejects.toThrow('stub-stop-prod');
    expect(observedRejectUnauthorized).toBe(true);
    delete process.env.SMTP_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_ENV = 'test';
    vi.restoreAllMocks();

    // allowedModelIds intersection blocks team_manager from running a model disallowed on team policy
    const remoteClient = new LiteLlmClient(
      loadConfig({
        nodeEnv: 'test',
        litellmInternalUrl: 'https://litellm.internal.example',
        litellmMasterKey: 'sk-master-test',
      }),
      { fetchImpl: async () => jsonResponse({ ok: true }) },
    );
    const ctx = await createEvalTestOrg({
      litellmClient: remoteClient,
      evalRunnerJob: makeFakeRunnerJob(),
    });
    openApps.push(ctx.built);
    const { repo } = ctx.built.services;

    await repo.upsertBudgetPolicy('team', ctx.teamA1.teamId, {
      monthlyUsdLimit: 500,
      allowedModelIds: ['gemini-helium'],
    });
    const suiteRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/suites',
      headers: iapHeaders(ctx.teamManagerA1.email),
      payload: makeMinimalScratchSuitePayload('Allowlist Suite'),
    });
    const suiteId = suiteRes.json().suiteId as string;
    const blockedModelRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runs',
      headers: iapHeaders(ctx.teamManagerA1.email),
      payload: {
        suiteId,
        settings: [{ modelId: 'gemini-4-hydrogen', effort: 'default' }],
        attempts: 1,
        maxBudgetUsd: 5,
        allowPartial: true,
      },
    });
    expect(blockedModelRes.statusCode).toBe(400);
    expect(blockedModelRes.json().code).toBe('INVALID_TARGET_MODEL');

    // Unknown/missing egressBoundary fails closed on SOC run
    const socSuiteRes = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/suites',
      headers: iapHeaders(ctx.orgAdmin.email, { 'x-agy-access-reason': 'egress boundary test' }),
      payload: {
        ...makeMinimalScratchSuitePayload('SOC Egress Suite'),
        sourceMode: 'logs_soc',
        containsSocPrompt: true,
      },
    });
    const socSuiteId = socSuiteRes.json().suiteId as string;
    const origListModels = repo.listModels.bind(repo);
    vi.spyOn(repo, 'listModels').mockImplementation(async () => {
      const list = await origListModels();
      return list.map((m) =>
        m.modelId === 'gemini-helium'
          ? ({ ...m, egressBoundary: undefined } as unknown as typeof m)
          : m,
      );
    });
    const egressBlocked = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/v1/evals/runs',
      headers: iapHeaders(ctx.orgAdmin.email),
      payload: {
        suiteId: socSuiteId,
        settings: [{ modelId: 'gemini-helium', effort: 'low' }],
        attempts: 1,
        maxBudgetUsd: 5,
        allowPartial: true,
      },
    });
    expect(egressBlocked.statusCode).toBe(400);
    expect(egressBlocked.json().code).toBe('EXTERNAL_EGRESS_CONFIRMATION_REQUIRED');
  });
});
