import { afterEach, describe, expect, it } from 'vitest';
import type { SocAuditEvent, User } from '@agy/shared';
import { SEED_BU_IDS, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp, type BuiltApp } from '../server.js';
import {
  BigQueryTelemetryService,
  DEFAULT_BQ_MAX_BYTES_BILLED_AUDIT,
  DEFAULT_BQ_MAX_BYTES_BILLED_USAGE,
  sanitizeBqLabelValue,
  type BigQueryTelemetryOptions,
} from '../services/bigqueryTelemetry.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

interface RecordedQuery {
  url: string;
  method: string;
  query: string;
  params: Record<string, { type: string; value: string }>;
  maximumBytesBilled?: unknown;
  labels?: Record<string, string>;
}

const FINOPS_TABLE = 'demo-proj.ag_finops.inference_usage_events';
const SOC_TABLE = 'demo-proj.ag_audit_prompts.prompt_audit_events';

function bqRowsResponse(rows: Array<Record<string, unknown>>): Response {
  const names = rows.length > 0 ? Object.keys(rows[0]) : [];
  return Response.json({
    jobComplete: true,
    schema: { fields: names.map((name) => ({ name, type: 'STRING' })) },
    rows: rows.map((row) => ({
      f: names.map((name) => {
        const val = row[name];
        return { v: val === null || val === undefined ? null : String(val) };
      }),
    })),
  });
}

function createHarness(
  handler: (call: RecordedQuery) => Promise<Response> | Response,
  options?: Omit<BigQueryTelemetryOptions, 'fetchImpl' | 'tokenFetcher'>,
) {
  const calls: RecordedQuery[] = [];
  let nowMs = options?.now ? options.now() : Date.UTC(2026, 11, 20, 12, 0, 0);
  const bq = new BigQueryTelemetryService(
    {
      bqFinopsTable: FINOPS_TABLE,
      bqSocAuditTable: SOC_TABLE,
      bqBillingExportTable: '',
      bqToolUsageTable: 'demo-proj.ag_finops.tool_usage_events',
    },
    {
      ...options,
      now: options?.now ?? (() => nowMs),
      tokenFetcher: async () => 'test-token',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        const rawBody = init?.body ? String(init.body) : '';
        let parsed: {
          query?: string;
          queryParameters?: Array<{
            name: string;
            parameterType?: { type?: string };
            parameterValue?: { value?: string };
          }>;
          maximumBytesBilled?: unknown;
          labels?: Record<string, string>;
        } = {};
        if (rawBody) {
          parsed = JSON.parse(rawBody) as typeof parsed;
        }
        const params: Record<string, { type: string; value: string }> = {};
        for (const p of parsed.queryParameters ?? []) {
          params[p.name] = {
            type: p.parameterType?.type ?? '',
            value: p.parameterValue?.value ?? '',
          };
        }
        const record: RecordedQuery = {
          url,
          method,
          query: parsed.query ?? '',
          params,
          maximumBytesBilled: parsed.maximumBytesBilled,
          labels: parsed.labels,
        };
        calls.push(record);
        return handler(record);
      },
    },
  );
  return {
    bq,
    calls,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    setNowMs: (next: number) => {
      nowMs = next;
    },
  };
}

async function buildCookieForUser(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(
    {
      userId: user.userId,
      email: user.email,
      role: user.role,
      sessionVersion: user.sessionVersion ?? 1,
    },
    built.services.sessionSecret,
  );
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

describe('Release 2 BigQuery cost guardrails, audit lookup hints, and test/eval filtering', () => {
  const savedEnv = {
    usage: process.env.BQ_MAX_BYTES_BILLED_USAGE,
    audit: process.env.BQ_MAX_BYTES_BILLED_AUDIT,
  };
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (savedEnv.usage === undefined) delete process.env.BQ_MAX_BYTES_BILLED_USAGE;
    else process.env.BQ_MAX_BYTES_BILLED_USAGE = savedEnv.usage;
    if (savedEnv.audit === undefined) delete process.env.BQ_MAX_BYTES_BILLED_AUDIT;
    else process.env.BQ_MAX_BYTES_BILLED_AUDIT = savedEnv.audit;
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  describe('Item #27: Inbox grouped SOC findings query', () => {
    it('omits prompt/response text columns, excludes test and eval rows by default, and caches for 5 minutes with UTC day rollover and invalidation', async () => {
      const { bq, calls, advanceMs, setNowMs } = createHarness(() =>
        bqRowsResponse([
          {
            user_email: 'dev@example.com',
            bu_id: 'bu-1',
            team_id: 'team-1',
            finding_code: 'US_SSN',
            total_count: '2',
            latest_event_ts: '2026-12-20T11:55:00.000Z',
            has_blocked: 'false',
            audit_ids_json: JSON.stringify(['aud-1', 'aud-2']),
            records_json: JSON.stringify([
              {
                auditId: 'aud-1',
                eventTs: '2026-12-20T11:55:00.000Z',
                servedModel: 'gemini-4-neon',
                modelArmorVerdict: 'MASKED',
              },
            ]),
          },
        ]),
      );

      const first = await bq.getGroupedSocFindingsLast7Days();
      expect(first).toHaveLength(1);
      expect(first[0].findingCode).toBe('US_SSN');
      expect(calls).toHaveLength(1);

      const sql = calls[0].query;
      expect(sql).not.toMatch(/redacted_prompt_json|redacted_response_text|prompt_text|response_text/i);
      expect(sql).toContain('detected_findings');
      expect(sql).toContain("model_armor_verdict IN ('MASKED', 'BLOCKED')");
      expect(sql).toContain('COALESCE(is_test, FALSE) = FALSE');
      expect(sql).toContain('COALESCE(is_eval, FALSE) = FALSE');
      expect(calls[0].labels).toEqual({ app: 'agy-finops', surface: 'inbox_security' });
      expect(calls[0].maximumBytesBilled).toBe(String(DEFAULT_BQ_MAX_BYTES_BILLED_AUDIT));

      // Still cached at 4m59s (299s)
      advanceMs(299_000);
      await bq.getGroupedSocFindingsLast7Days();
      expect(calls).toHaveLength(1);

      // Expires at 5m00s (300s)
      advanceMs(1_000);
      await bq.getGroupedSocFindingsLast7Days();
      expect(calls).toHaveLength(2);

      // Explicit invalidation forces immediate refresh
      bq.invalidateSecurityInboxCache();
      await bq.getGroupedSocFindingsLast7Days();
      expect(calls).toHaveLength(3);

      // UTC day rollover starts a fresh cache bucket even within 5 minutes
      setNowMs(Date.UTC(2026, 11, 20, 23, 59, 0));
      await bq.getGroupedSocFindingsLast7Days();
      expect(calls).toHaveLength(4);
      setNowMs(Date.UTC(2026, 11, 21, 0, 1, 0));
      await bq.getGroupedSocFindingsLast7Days();
      expect(calls).toHaveLength(5);
    });

    it('deduplicates concurrent in-flight inbox calls', async () => {
      let resolveFetch!: (res: Response) => void;
      let markStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const { bq, calls } = createHarness(
        () => {
          markStarted();
          return new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          });
        },
      );

      const p1 = bq.getGroupedSocFindingsLast7Days({ buId: 'bu-1' });
      const p2 = bq.getGroupedSocFindingsLast7Days({ buId: 'bu-1' });
      const p3 = bq.getGroupedSocFindingsLast7Days({ buId: 'bu-1' });

      await fetchStarted;
      expect(calls).toHaveLength(1);

      resolveFetch(bqRowsResponse([]));
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toEqual([]);
      expect(r2).toEqual([]);
      expect(r3).toEqual([]);
      expect(calls).toHaveLength(1);
    });

    it('supports includeTest and includeEval overrides and falls back cleanly on legacy tables missing those columns', async () => {
      const { bq, calls, advanceMs } = createHarness((call) => {
        if (call.query.includes('COALESCE(is_test, FALSE)')) {
          return Response.json(
            { error: { message: 'Unrecognized name: is_test at [10:15]' } },
            { status: 400 },
          );
        }
        return bqRowsResponse([]);
      });

      await bq.getGroupedSocFindingsLast7Days({ includeTest: true, includeEval: true });
      // Initial query omitted exclusion clauses because includeTest & includeEval were true
      expect(calls[0].query).not.toContain('COALESCE(is_test, FALSE) = FALSE');
      expect(calls[0].query).not.toContain('COALESCE(is_eval, FALSE) = FALSE');
      // Fallback query used literal FALSE / NULL for the missing columns
      expect(calls).toHaveLength(2);
      expect(calls[1].query).toContain('FALSE AS is_test');
      expect(calls[1].query).toContain('CAST(NULL AS STRING) AS test_actor_email');

      // Remembered for 10 minutes
      await bq.listSocAuditEvents({ limit: 5, includeTest: false });
      expect(calls).toHaveLength(3);
      expect(calls[2].query).toContain('FALSE AS is_test');

      // Rechecks after 10 minutes
      advanceMs(11 * 60_000);
      await bq.listSocAuditEvents({ limit: 5 });
      expect(calls).toHaveLength(5);
    });
  });

  describe('Item #28: Audit list & single-record lookup pruning', () => {
    it('omits prompt/response text columns in listSocAuditEvents by default and includes them only when includeText or includeFullBody is true', async () => {
      const { bq, calls } = createHarness((call) => {
        const hasText = call.query.includes('redacted_prompt_json');
        return bqRowsResponse([
          {
            event_ts: '2026-12-20T14:30:00.000Z',
            request_id: 'req-1',
            trace_id: 'tr-1',
            user_email: 'dev@example.com',
            bu_id: 'bu-1',
            team_id: 'team-1',
            served_model: 'gemini-4-neon',
            model_armor_verdict: 'MASKED',
            detected_findings: '["US_SSN"]',
            client_ip_hash: null,
            is_test: 'true',
            is_eval: 'false',
            test_actor_email: 'admin@example.com',
            _total_count: '1',
            ...(hasText
              ? {
                  redacted_prompt_json: '[{"role":"user","text":"secret [US_SOCIAL_SECURITY_NUMBER]"}]',
                  redacted_response_text: 'masked reply',
                }
              : {}),
          },
        ]);
      });

      const metaRes = await bq.listSocAuditEvents({
        limit: 25,
        search: 'dev@example.com',
        includeTest: false,
        includeEval: false,
      });
      expect(metaRes.total).toBe(1);
      expect(metaRes.events[0]).toMatchObject({
        auditId: 'aud-req-1',
        eventTs: '2026-12-20T14:30:00.000Z',
        buId: 'bu-1',
        userEmail: 'dev@example.com',
        detectedFindings: ['US_SSN'],
        redactedPromptJson: '[]',
        redactedResponseText: '',
        isTest: true,
        isEval: false,
        testActorEmail: 'admin@example.com',
      });
      expect(calls[0].query).not.toMatch(/redacted_prompt_json|redacted_response_text/i);
      expect(calls[0].query).toContain('COUNT(*) OVER()');
      expect(calls[0].query).toContain('COALESCE(is_test, FALSE) = FALSE');
      expect(calls[0].query).toContain('COALESCE(is_eval, FALSE) = FALSE');

      // Explicit includeText selects both columns and includes prompt in search predicate
      const textRes = await bq.listSocAuditEvents({
        limit: 25,
        search: 'secret',
        includeText: true,
      });
      expect(textRes.events[0].redactedPromptJson).toContain('US_SOCIAL_SECURITY_NUMBER');
      expect(textRes.events[0].redactedResponseText).toBe('masked reply');
      expect(calls[1].query).toContain('redacted_prompt_json');
      expect(calls[1].query).toContain('redacted_response_text');
      expect(calls[1].query).not.toContain('COALESCE(is_test, FALSE) = FALSE');
      expect(calls[1].query).not.toContain('COALESCE(is_eval, FALSE) = FALSE');

      // includeFullBody alias also selects text columns
      await bq.listSocAuditEvents({ limit: 5, includeFullBody: true });
      expect(calls[2].query).toContain('redacted_prompt_json');
    });

    it('adds UTC day partition and cluster filters in getSocAuditEventById and omits text when includeText is false', async () => {
      const { bq, calls } = createHarness(() => bqRowsResponse([]));

      await bq.getSocAuditEventById('aud-req-9', {
        eventTs: '2026-12-20T14:30:00.000Z',
        buId: 'bu-alpha',
        userEmail: 'dev@example.com',
      });
      expect(calls[0].query).toContain('request_id = @requestId');
      expect(calls[0].query).toContain('event_ts >= @eventDayStart');
      expect(calls[0].query).toContain('event_ts < @eventDayEnd');
      expect(calls[0].query).toContain('bu_id = @buId');
      expect(calls[0].query).toContain('user_email = @userEmail');
      expect(calls[0].query).toContain('redacted_prompt_json');
      expect(calls[0].params.eventDayStart).toEqual({
        type: 'TIMESTAMP',
        value: '2026-12-20T00:00:00.000Z',
      });
      expect(calls[0].params.eventDayEnd).toEqual({
        type: 'TIMESTAMP',
        value: '2026-12-21T00:00:00.000Z',
      });
      expect(calls[0].params.buId.value).toBe('bu-alpha');
      expect(calls[0].params.userEmail.value).toBe('dev@example.com');
      expect(calls[0].labels).toEqual({ app: 'agy-finops', surface: 'audit_soc_detail' });

      // Metadata-only lookup (used on triage save) accepts YYYY-MM-DD and drops text columns
      await bq.getSocAuditEventById('aud-req-9', {
        eventTs: '2026-12-20',
        buId: 'bu-alpha',
        includeText: false,
      });
      expect(calls[1].query).not.toMatch(/redacted_prompt_json|redacted_response_text/i);
      expect(calls[1].params.eventDayStart.value).toBe('2026-12-20T00:00:00.000Z');
      expect(calls[1].params.eventDayEnd.value).toBe('2026-12-21T00:00:00.000Z');
      expect(calls[1].labels).toEqual({ app: 'agy-finops', surface: 'audit_soc_metadata' });
    });

    it('forwards lookup hints, includeTest/includeEval, and metadata-only triage/trace checks through logs routes with BU isolation', async () => {
      const { bq, calls } = createHarness((call) => {
        if (call.query.includes(FINOPS_TABLE)) {
          return bqRowsResponse([
            {
              event_ts: '2026-12-20T09:15:00.000Z',
              request_id: 'req-42',
              trace_id: 'tr-42',
              org_id: 'org-1',
              bu_id: SEED_BU_IDS.platform,
              team_id: SEED_TEAM_IDS.paymentsCore,
              user_id: SEED_USER_IDS.priya,
              user_email: 'dev@example.com',
              client_surface: 'antigravity',
              requested_model: 'gemini-4-neon',
              served_model: 'gemini-4-neon',
              budget_action: 'ALLOW',
              triggered_scope: null,
              input_tokens: '10',
              cached_input_tokens: '0',
              output_tokens: '5',
              thinking_tokens: '0',
              estimated_usd: '0.01',
              latency_ms: '120',
              http_status: '200',
            },
          ]);
        }
        const includeText = call.query.includes('redacted_prompt_json');
        return bqRowsResponse([
          {
            event_ts: '2026-12-20T09:15:00.000Z',
            request_id: 'req-42',
            trace_id: 'tr-42',
            user_email: 'dev@example.com',
            bu_id: SEED_BU_IDS.platform,
            team_id: SEED_TEAM_IDS.paymentsCore,
            served_model: 'gemini-4-neon',
            model_armor_verdict: 'MASKED',
            detected_findings: '["EMAIL_ADDRESS"]',
            client_ip_hash: null,
            is_test: 'false',
            is_eval: 'false',
            test_actor_email: null,
            _total_count: '1',
            ...(includeText
              ? {
                  redacted_prompt_json: '[{"role":"user","text":"[EMAIL_REDACTED]"}]',
                  redacted_response_text: 'done',
                }
              : {}),
          },
        ]);
      });

      built = await buildApp(
        {
          sqlitePath: ':memory:',
          seedMode: 'demo',
          authMode: 'local_pilot',
          sessionSecret: 'r2-bq-logs-test-secret-0123456789abcdef',
        },
        { bqTelemetry: bq },
      );

      const orgAdmin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
      const adminCookie = await buildCookieForUser(built, orgAdmin);
      const buAdmin = (await built.services.repo.listUsers({ limit: 500 })).find(
        (u) => u.role === 'bu_admin' && u.buId === SEED_BU_IDS.platform,
      )!;
      expect(buAdmin).toBeDefined();
      const buAdminCookie = await buildCookieForUser(built, buAdmin);

      // 1. List with includeTest=false&includeEval=false omits prompt text columns
      const listRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/soc?includeTest=false&includeEval=false&limit=10',
        headers: { cookie: adminCookie },
      });
      expect(listRes.statusCode).toBe(200);
      expect(calls[0].query).not.toMatch(/redacted_prompt_json|redacted_response_text/i);
      expect(calls[0].query).toContain('COALESCE(is_test, FALSE) = FALSE');
      expect(calls[0].query).toContain('COALESCE(is_eval, FALSE) = FALSE');

      // 2. Detail forwards eventTs, buId, userEmail
      const detailRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/logs/soc/aud-req-42?eventTs=2026-12-20T09:15:00.000Z&buId=${encodeURIComponent(SEED_BU_IDS.platform)}&userEmail=dev@example.com`,
        headers: { cookie: adminCookie },
      });
      expect(detailRes.statusCode).toBe(200);
      const detailBody = detailRes.json() as SocAuditEvent;
      expect(detailBody.redactedPromptJson).toContain('EMAIL_REDACTED');
      expect(calls[1].params.eventDayStart.value).toBe('2026-12-20T00:00:00.000Z');
      expect(calls[1].params.buId.value).toBe(SEED_BU_IDS.platform);
      expect(calls[1].params.userEmail.value).toBe('dev@example.com');

      // 3. Invalid eventTs returns 400 without querying BigQuery
      const badRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/soc/aud-req-42?eventTs=not-a-date',
        headers: { cookie: adminCookie },
      });
      expect(badRes.statusCode).toBe(400);
      expect(calls).toHaveLength(2);

      // 4. Triage PATCH forwards hints AND never reads prompt/response text columns
      const triageRes = await built.app.inject({
        method: 'PATCH',
        url: `/api/v1/logs/soc/aud-req-42/triage?eventTs=2026-12-20T09:15:00.000Z&buId=${encodeURIComponent(SEED_BU_IDS.platform)}&userEmail=dev@example.com`,
        headers: { cookie: adminCookie },
        payload: { triageStatus: 'resolved', resolutionNote: 'Verified' },
      });
      expect(triageRes.statusCode).toBe(200);
      expect(calls[2].query).not.toMatch(/redacted_prompt_json|redacted_response_text/i);
      expect(calls[2].params.eventDayStart.value).toBe('2026-12-20T00:00:00.000Z');
      expect(calls[2].params.buId.value).toBe(SEED_BU_IDS.platform);
      expect(calls[2].params.userEmail.value).toBe('dev@example.com');

      // 5. Trace lookup joins SOC record metadata-only using the FinOps event hints
      const traceRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/traces/tr-42',
        headers: { cookie: adminCookie },
      });
      expect(traceRes.statusCode).toBe(200);
      const socTraceCall = calls.slice(3).find((c) => c.query.includes(SOC_TABLE));
      expect(socTraceCall).toBeDefined();
      expect(socTraceCall!.query).not.toMatch(/redacted_prompt_json|redacted_response_text/i);
      expect(socTraceCall!.params.eventDayStart.value).toBe('2026-12-20T00:00:00.000Z');
      expect(socTraceCall!.params.buId.value).toBe(SEED_BU_IDS.platform);
      expect(socTraceCall!.params.userEmail.value).toBe('dev@example.com');

      // 6. Export preserves isTest/isEval/testActorEmail and omits text columns
      const beforeExport = calls.length;
      const exportRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/soc/export.json',
        headers: { cookie: adminCookie },
      });
      expect(exportRes.statusCode).toBe(200);
      expect(calls[beforeExport].query).not.toMatch(/redacted_prompt_json|redacted_response_text/i);
      const exported = exportRes.json() as { events: SocAuditEvent[] };
      expect(exported.events[0]).toMatchObject({
        isTest: false,
        isEval: false,
        testActorEmail: null,
      });

      // 7. bu_admin cross-BU hint fails closed before calling BigQuery; omitted buId is clamped
      const beforeBu = calls.length;
      const crossBuRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/logs/soc/aud-req-42?buId=${encodeURIComponent(SEED_BU_IDS.digital)}`,
        headers: { cookie: buAdminCookie },
      });
      expect(crossBuRes.statusCode).toBe(403);
      expect(crossBuRes.json().code).toBe('FORBIDDEN_BU_SCOPE');
      expect(calls).toHaveLength(beforeBu);

      const ownBuRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/logs/soc/aud-req-42',
        headers: { cookie: buAdminCookie },
      });
      expect(ownBuRes.statusCode).toBe(200);
      expect(calls[beforeBu].params.buId.value).toBe(SEED_BU_IDS.platform);
    });
  });

  describe('Item #36: maximumBytesBilled, labels, and best-effort cancel on timeout', () => {
    it('attaches 250 GiB usage and 100 GiB audit defaults as strings and honors env overrides', async () => {
      delete process.env.BQ_MAX_BYTES_BILLED_USAGE;
      delete process.env.BQ_MAX_BYTES_BILLED_AUDIT;

      const { bq, calls } = createHarness(() => bqRowsResponse([]));
      await bq.listFinOpsEvents({ limit: 1 });
      await bq.listSocAuditEvents({ limit: 1 });
      expect(calls[0].maximumBytesBilled).toBe(String(250 * 1024 ** 3));
      expect(calls[0].maximumBytesBilled).toBe(String(DEFAULT_BQ_MAX_BYTES_BILLED_USAGE));
      expect(typeof calls[0].maximumBytesBilled).toBe('string');
      expect(calls[0].labels).toEqual({ app: 'agy-finops', surface: 'finops_events' });

      expect(calls[1].maximumBytesBilled).toBe(String(100 * 1024 ** 3));
      expect(calls[1].maximumBytesBilled).toBe(String(DEFAULT_BQ_MAX_BYTES_BILLED_AUDIT));
      expect(calls[1].labels).toEqual({ app: 'agy-finops', surface: 'audit_soc_list' });

      // Env overrides
      process.env.BQ_MAX_BYTES_BILLED_USAGE = '536870912000';
      process.env.BQ_MAX_BYTES_BILLED_AUDIT = '42949672960';
      await bq.getDailySpendSeries('2026-12-01T00:00:00.000Z');
      await bq.getSocAuditEventById('aud-1');
      expect(calls[2].maximumBytesBilled).toBe('536870912000');
      expect(calls[2].labels).toEqual({ app: 'agy-finops', surface: 'usage' });
      expect(calls[3].maximumBytesBilled).toBe('42949672960');

      // Invalid env values safely fall back to defaults
      process.env.BQ_MAX_BYTES_BILLED_USAGE = 'not-a-number';
      process.env.BQ_MAX_BYTES_BILLED_AUDIT = '-10';
      await bq.listFinOpsEvents({ limit: 1 });
      await bq.getSocAuditEventById('aud-2');
      expect(calls[4].maximumBytesBilled).toBe(String(DEFAULT_BQ_MAX_BYTES_BILLED_USAGE));
      expect(calls[5].maximumBytesBilled).toBe(String(DEFAULT_BQ_MAX_BYTES_BILLED_AUDIT));
    });

    it('sanitizes BigQuery label values to lowercase [a-z0-9_-] capped at 63 chars', () => {
      expect(sanitizeBqLabelValue('  Audit / SOC: Detail!  ')).toBe('audit_soc_detail');
      expect(sanitizeBqLabelValue('Mixed-Case_123')).toBe('mixed-case_123');
      expect(sanitizeBqLabelValue('!!!', 'usage')).toBe('usage');
      expect(sanitizeBqLabelValue('a'.repeat(100))).toHaveLength(63);
    });

    it('calls jobs.cancel best-effort when polling exceeds the timeout window without swallowing the error', async () => {
      const { bq, calls } = createHarness((call) => {
        if (call.url.includes('/cancel')) {
          return new Response('cancel failed', { status: 500 });
        }
        return Response.json({
          jobComplete: false,
          jobReference: { projectId: 'demo-proj', jobId: 'job-slow-1', location: 'us-central1' },
        });
      });

      await expect(bq.listFinOpsEvents({ limit: 1 })).rejects.toThrow(
        "BigQuery query job 'job-slow-1' did not complete within polling window",
      );
      const cancelCall = calls.find((c) => c.url.includes('/jobs/job-slow-1/cancel'));
      expect(cancelCall).toBeDefined();
      expect(cancelCall!.method).toBe('POST');
      expect(cancelCall!.url).toContain('location=us-central1');
    });

    it('calls jobs.cancel best-effort when a poll request aborts with TimeoutError', async () => {
      let sawInitial = false;
      const { bq, calls } = createHarness((call) => {
        if (call.url.includes('/cancel')) {
          return Response.json({ kind: 'bigquery#jobCancelResponse' });
        }
        if (!sawInitial) {
          sawInitial = true;
          return Response.json({
            jobComplete: false,
            jobReference: { projectId: 'demo-proj', jobId: 'job-abort-2', location: 'US' },
          });
        }
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      });

      await expect(bq.listSocAuditEvents({ limit: 1 })).rejects.toThrow('The operation timed out');
      expect(calls.some((c) => c.method === 'POST' && c.url.includes('/jobs/job-abort-2/cancel?location=US'))).toBe(
        true,
      );
    });
  });
});
