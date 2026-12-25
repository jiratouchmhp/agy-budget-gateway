import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../server.js';
import {
  MAX_INTERNAL_TELEMETRY_BATCH_SIZE,
  resolveBrokerRelaySecret,
} from '../routes/internalTelemetry.js';

const cleanupPaths: string[] = [];
const builtApps: BuiltApp[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-internal-telemetry-'));
  cleanupPaths.push(dir);
  return path.join(dir, 'test.sqlite');
}

afterEach(async () => {
  while (builtApps.length > 0) {
    const built = builtApps.pop();
    if (built) {
      await built.app.close();
    }
  }
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (p) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }
});

describe('POST /api/v1/internal/telemetry/ingest', () => {
  it('rejects missing, invalid, or unconfigured X-AGY-Relay-Secret with 401 (including OIDC_ENFORCE)', async () => {
    const built = await buildApp({
      sqlitePath: createTempDbPath(),
      brokerRelaySecret: 'verified-telemetry-relay-secret-01',
      oidcEnforce: true,
      authMode: 'oidc_sso',
    });
    builtApps.push(built);

    const missingRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      payload: { finopsEvents: [], toolUsageEvents: [] },
    });
    expect(missingRes.statusCode).toBe(401);

    const wrongRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': 'wrong-secret' },
      payload: { finopsEvents: [], toolUsageEvents: [] },
    });
    expect(wrongRes.statusCode).toBe(401);

    // Fail-closed when neither brokerRelaySecret nor litellmMasterKey is configured
    const unconfigured = await buildApp({
      sqlitePath: createTempDbPath(),
      brokerRelaySecret: '',
      litellmMasterKey: '',
      authMode: 'dev_open',
    });
    builtApps.push(unconfigured);

    const unconfRes = await unconfigured.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': 'anything' },
      payload: { finopsEvents: [], toolUsageEvents: [] },
    });
    expect(unconfRes.statusCode).toBe(401);
  });

  it('derives HMAC relay secret identically to gateway and bypasses browser CSRF for server-to-server relay', async () => {
    const masterKey = 'sk-master-telemetry-relay-test';
    const expectedHmac = crypto
      .createHmac('sha256', masterKey)
      .update('agy-broker-relay-v1')
      .digest('hex');

    const built = await buildApp({
      sqlitePath: createTempDbPath(),
      brokerRelaySecret: 'placeholder-relay-secret',
      litellmMasterKey: masterKey,
      oidcEnforce: true,
      authMode: 'oidc_sso',
    });
    builtApps.push(built);

    expect(resolveBrokerRelaySecret(built.services.config)).toBe(expectedHmac);

    const res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: {
        'x-agy-relay-secret': expectedHmac,
        origin: 'https://gateway.internal.example',
      },
      payload: {
        finopsEvents: [],
        toolUsageEvents: [],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      acceptedFinopsEvents: 0,
      persistedFinopsEvents: 0,
      acceptedToolUsageEvents: 0,
      persistedToolUsageEvents: 0,
    });
  });

  it('persists Gateway snake_case & camelCase FinOps + Tool Usage batches idempotently', async () => {
    const secret = 'verified-telemetry-secret-xyz';
    const built = await buildApp({
      sqlitePath: createTempDbPath(),
      brokerRelaySecret: secret,
    });
    builtApps.push(built);

    const payload = {
      finopsEvents: [
        {
          event_ts: '2026-12-25T01:00:00.000Z',
          request_id: 'req-local-gw-001',
          trace_id: 'a'.repeat(32),
          org_id: 'org-acme',
          bu_id: 'bu-eng',
          team_id: 'team-platform',
          user_id: 'u-alice',
          user_email: 'alice@corp.example',
          client_surface: 'vscode',
          auth_method: 'citizen_dpop',
          requested_model: 'claude-sonnet-5-5',
          served_model: 'claude-sonnet-5-5',
          budget_action: 'ALLOW',
          triggered_scope: '',
          input_tokens: 1500,
          cached_input_tokens: 300,
          output_tokens: 400,
          thinking_tokens: 50,
          estimated_usd: 0.0075,
          latency_ms: 420,
          http_status: 200,
          tool_call_count: 1,
          tool_names_json: JSON.stringify(['search_tickets']),
          declared_tool_count: 4,
          tool_schema_est_tokens: 1100,
          repo_slug: 'acme/platform',
          project_tag: 'billing-v2',
          workflow_type: 'interactive_ide',
          conversation_id: 'conv-local-1',
        },
      ],
      toolUsageEvents: [
        {
          event_ts: '2026-12-25T01:00:01.000Z',
          event_id: 'req-local-gw-001-prop-0',
          telemetry_source: 'gateway_wire',
          event_kind: 'tool_execution',
          request_id: 'req-local-gw-001',
          trace_id: 'a'.repeat(32),
          conversation_id: 'conv-local-1',
          tool_call_id: 'toolu_local_1',
          org_id: 'org-acme',
          bu_id: 'bu-eng',
          team_id: 'team-platform',
          user_id: 'u-alice',
          user_email: 'alice@corp.example',
          client_surface: 'vscode',
          client_version: '1.9.0',
          auth_method: 'citizen_dpop',
          served_model: 'claude-sonnet-5-5',
          tool_name: 'search_tickets',
          tool_category: 'mcp',
          mcp_server: 'zendesk',
          status: 'PROPOSED',
          arg_bytes: 96,
          declared_tool_count: 4,
          tool_schema_est_tokens: 1100,
          attributed_usd: 0.0075,
          programming_language: 'typescript',
        },
        {
          eventTs: '2026-12-25T01:00:02.000Z',
          eventId: 'otlp-local-002',
          telemetrySource: 'client_otlp',
          eventKind: 'tool_execution',
          traceId: 'a'.repeat(32),
          conversationId: 'conv-local-1',
          toolCallId: 'toolu_local_1',
          orgId: 'org-acme',
          buId: 'bu-eng',
          teamId: 'team-platform',
          userId: 'u-alice',
          userEmail: 'alice@corp.example',
          clientSurface: 'vscode',
          clientVersion: '1.9.0',
          authMethod: 'citizen_dpop',
          servedModel: 'claude-sonnet-5-5',
          toolName: 'search_tickets',
          toolCategory: 'mcp',
          mcpServer: 'zendesk',
          status: 'DONE',
          durationMs: 280,
        },
      ],
    };

    const res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': secret },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      acceptedFinopsEvents: 1,
      persistedFinopsEvents: 1,
      acceptedToolUsageEvents: 2,
      persistedToolUsageEvents: 2,
    });

    const finList = await built.services.repo.listFinOpsEvents({
      userId: 'u-alice',
      conversationId: 'conv-local-1',
    });
    expect(finList.events).toHaveLength(1);
    expect(finList.events[0].requestId).toBe('req-local-gw-001');
    expect(finList.events[0].provider).toBe('anthropic');
    expect(finList.events[0].declaredToolCount).toBe(4);
    expect(finList.events[0].toolSchemaEstTokens).toBe(1100);
    expect(finList.events[0].toolNames).toEqual(['search_tickets']);

    const toolList = await built.services.repo.listToolUsageEvents({
      userId: 'u-alice',
    });
    expect(toolList.events.some((e) => e.eventId === 'req-local-gw-001-prop-0')).toBe(true);
    expect(toolList.events.some((e) => e.eventId === 'otlp-local-002')).toBe(true);
    const wireEv = toolList.events.find((e) => e.eventId === 'req-local-gw-001-prop-0');
    expect(wireEv?.mcpServer).toBe('zendesk');
    expect(wireEv?.clientVersion).toBe('1.9.0');
    expect(wireEv?.programmingLanguage).toBe('typescript');

    // Re-posting identical FinOps request_id is handled idempotently without 500
    const retryRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': secret },
      payload,
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json()).toEqual({
      acceptedFinopsEvents: 1,
      persistedFinopsEvents: 0,
      acceptedToolUsageEvents: 2,
      persistedToolUsageEvents: 2,
    });
  });

  it('enforces max 512 batch bounds and rejects malformed items with 400', async () => {
    const secret = 'verified-telemetry-secret-bounds';
    const built = await buildApp({
      sqlitePath: createTempDbPath(),
      brokerRelaySecret: secret,
    });
    builtApps.push(built);

    const tooManyFinops = Array.from({ length: MAX_INTERNAL_TELEMETRY_BATCH_SIZE + 1 }, (_, i) => ({
      request_id: `req-${i}`,
    }));
    const resFinCap = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': secret },
      payload: { finopsEvents: tooManyFinops },
    });
    expect(resFinCap.statusCode).toBe(400);

    const tooManyTools = Array.from({ length: MAX_INTERNAL_TELEMETRY_BATCH_SIZE + 1 }, (_, i) => ({
      tool_name: `tool_${i}`,
    }));
    const resToolCap = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': secret },
      payload: { toolUsageEvents: tooManyTools },
    });
    expect(resToolCap.statusCode).toBe(400);

    const missingToolName = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': secret },
      payload: { toolUsageEvents: [{ event_id: 'ev-no-name' }] },
    });
    expect(missingToolName.statusCode).toBe(400);

    const missingRequestId = await built.app.inject({
      method: 'POST',
      url: '/api/v1/internal/telemetry/ingest',
      headers: { 'x-agy-relay-secret': secret },
      payload: { finopsEvents: [{ served_model: 'gemini-4-neon' }] },
    });
    expect(missingRequestId.statusCode).toBe(400);
  });
});
