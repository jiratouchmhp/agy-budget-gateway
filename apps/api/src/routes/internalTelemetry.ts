import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type {
  BudgetDecision,
  EnforcementScope,
  FinOpsEvent,
  FinOpsWorkflowType,
  ModelProvider,
  ToolCategory,
  ToolEventKind,
  ToolExecutionStatus,
  ToolTelemetrySource,
  ToolUsageEvent,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import { parseOrReply, type AppServices } from './context.js';

export const MAX_INTERNAL_TELEMETRY_BATCH_SIZE = 512;

const ALLOWED_PROVIDERS = new Set<ModelProvider>([
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'mistral',
  'deepseek',
  'azure_openai',
  'custom_openai',
  'qwen',
  'aws_bedrock',
  'groq',
  'together',
  'openrouter',
  'ai21',
]);

const ALLOWED_ENFORCEMENT_SCOPES = new Set<EnforcementScope>([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

const ALLOWED_WORKFLOW_TYPES = new Set<FinOpsWorkflowType>([
  'interactive_ide',
  'ci_agent',
  'background_subagent',
  'api',
]);

const ALLOWED_TOOL_CATEGORIES = new Set<ToolCategory>([
  'filesystem',
  'terminal',
  'code_search',
  'web_browser',
  'mcp',
  'subagent',
  'planning',
  'hook',
  'command',
  'other',
]);

const ALLOWED_EVENT_KINDS = new Set<ToolEventKind>([
  'tool_execution',
  'agent_turn',
  'hook_execution',
  'command_usage',
]);

const ALLOWED_TOOL_STATUSES = new Set<ToolExecutionStatus>([
  'DONE',
  'ERROR',
  'CANCELED',
  'DENIED',
  'PROPOSED',
]);

const InternalTelemetryIngestBodySchema = z.object({
  finopsEvents: z
    .array(z.record(z.string(), z.unknown()))
    .max(MAX_INTERNAL_TELEMETRY_BATCH_SIZE)
    .optional()
    .default([]),
  toolUsageEvents: z
    .array(z.record(z.string(), z.unknown()))
    .max(MAX_INTERNAL_TELEMETRY_BATCH_SIZE)
    .optional()
    .default([]),
});

/**
 * Resolves the shared HMAC secret used to authenticate Gateway -> Control Plane
 * internal relay requests (`X-AGY-Relay-Secret`), matching `config.ts` and
 * `gateway/otel_ingest.py._resolve_broker_relay_secret()`.
 */
export function resolveBrokerRelaySecret(
  config: Pick<AppConfig, 'brokerRelaySecret' | 'litellmMasterKey'>,
): string {
  const explicit = (config.brokerRelaySecret ?? '').trim();
  if (explicit && !/^placeholder[-_]/i.test(explicit)) {
    return explicit;
  }
  const masterKey = (config.litellmMasterKey ?? '').trim();
  if (!masterKey || /^placeholder[-_]/i.test(masterKey)) {
    return '';
  }
  return crypto
    .createHmac('sha256', masterKey)
    .update('agy-broker-relay-v1')
    .digest('hex');
}

export function timingSafeRelaySecretMatch(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const hashA = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function readRelaySecretHeader(req: FastifyRequest): string {
  const raw = req.headers['x-agy-relay-secret'];
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
}

function pickStr(raw: Record<string, unknown>, camel: string, snake: string): string {
  const val = raw[camel] !== undefined ? raw[camel] : raw[snake];
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return '';
}

function pickOptStr(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
  maxLen: number,
): string | null {
  const s = pickStr(raw, camel, snake);
  return s ? s.slice(0, maxLen) : null;
}

function pickInt(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
  fallback: number,
): number {
  const val = raw[camel] !== undefined ? raw[camel] : raw[snake];
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
}

function pickOptInt(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
): number | null {
  const val = raw[camel] !== undefined ? raw[camel] : raw[snake];
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return null;
  }
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function pickFloat(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
  fallback: number,
): number {
  const val = raw[camel] !== undefined ? raw[camel] : raw[snake];
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function pickOptFloat(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
): number | null {
  const val = raw[camel] !== undefined ? raw[camel] : raw[snake];
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return null;
  }
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

function normalizeIsoTimestamp(raw: string): string {
  if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function inferProviderFromModel(modelId: string): ModelProvider {
  const lower = modelId.trim().toLowerCase();
  if (lower.includes('claude') || lower.includes('anthropic')) return 'anthropic';
  if (
    lower.includes('gpt') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.includes('openai')
  ) {
    return 'openai';
  }
  if (lower.includes('grok') || lower.includes('xai')) return 'xai';
  if (lower.includes('llama') || lower.includes('meta')) return 'meta';
  if (lower.includes('mistral') || lower.includes('codestral')) return 'mistral';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen')) return 'qwen';
  return 'google';
}

function normalizeProvider(rawProvider: string, modelId: string): ModelProvider {
  const lower = rawProvider.trim().toLowerCase() as ModelProvider;
  if (ALLOWED_PROVIDERS.has(lower)) {
    return lower;
  }
  return inferProviderFromModel(modelId);
}

function normalizeBudgetAction(rawAction: string): BudgetDecision {
  const upper = rawAction.trim().toUpperCase();
  if (upper === 'BLOCK') return 'BLOCK';
  if (upper === 'DOWNGRADE') return 'DOWNGRADE';
  return 'ALLOW';
}

function normalizeEnforcementScope(rawScope: string): EnforcementScope | null {
  const lower = rawScope.trim().toLowerCase() as EnforcementScope;
  return ALLOWED_ENFORCEMENT_SCOPES.has(lower) ? lower : null;
}

function normalizeWorkflowType(rawWf: string): FinOpsWorkflowType | null {
  const lower = rawWf.trim().toLowerCase() as FinOpsWorkflowType;
  return ALLOWED_WORKFLOW_TYPES.has(lower) ? lower : null;
}

function normalizeToolNames(raw: Record<string, unknown>): string[] | undefined {
  const direct = raw.toolNames;
  if (Array.isArray(direct)) {
    const cleaned = direct
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim().slice(0, 128))
      .slice(0, 50);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  const rawJson = raw.tool_names_json;
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        const cleaned = parsed
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim().slice(0, 128))
          .slice(0, 50);
        return cleaned.length > 0 ? cleaned : undefined;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeFinOpsEvent(
  raw: Record<string, unknown>,
  index: number,
): { ok: true; event: FinOpsEvent } | { ok: false; error: string } {
  const requestId = pickStr(raw, 'requestId', 'request_id').slice(0, 128);
  if (!requestId) {
    return { ok: false, error: `finopsEvents[${index}] is missing required requestId` };
  }
  const eventId = pickStr(raw, 'eventId', 'event_id').slice(0, 128) || requestId;
  const requestedModel = pickStr(raw, 'requestedModel', 'requested_model').slice(0, 128) || 'unknown';
  const servedModel = pickStr(raw, 'servedModel', 'served_model').slice(0, 128) || requestedModel;
  const budgetAction = normalizeBudgetAction(pickStr(raw, 'budgetAction', 'budget_action'));
  const estimatedUsd = pickFloat(raw, 'estimatedUsd', 'estimated_usd', 0);
  const rawCostMicro = raw.costMicroUsd !== undefined ? raw.costMicroUsd : raw.cost_micro_usd;
  const costMicroUsd =
    rawCostMicro !== undefined && rawCostMicro !== null && rawCostMicro !== ''
      ? pickInt(raw, 'costMicroUsd', 'cost_micro_usd', Math.round(estimatedUsd * 1_000_000))
      : Math.round(estimatedUsd * 1_000_000);
  const rawDowngraded = raw.wasDowngraded !== undefined ? raw.wasDowngraded : raw.was_downgraded;
  const wasDowngraded =
    typeof rawDowngraded === 'boolean'
      ? rawDowngraded
      : budgetAction === 'DOWNGRADE' || (servedModel !== requestedModel && requestedModel !== 'unknown');
  const toolNames = normalizeToolNames(raw);
  const toolCallCount = pickOptInt(raw, 'toolCallCount', 'tool_call_count');

  const event: FinOpsEvent = {
    eventId,
    requestId,
    traceId: pickStr(raw, 'traceId', 'trace_id').slice(0, 64),
    eventTs: normalizeIsoTimestamp(pickStr(raw, 'eventTs', 'event_ts')),
    orgId: pickStr(raw, 'orgId', 'org_id').slice(0, 128) || 'org-default',
    buId: pickStr(raw, 'buId', 'bu_id').slice(0, 128) || 'bu-unassigned',
    teamId: pickStr(raw, 'teamId', 'team_id').slice(0, 128) || 'team-unassigned',
    userId: pickStr(raw, 'userId', 'user_id').slice(0, 128) || 'anonymous',
    userEmail: pickStr(raw, 'userEmail', 'user_email').slice(0, 256) || 'unknown@corp.internal',
    clientSurface: pickStr(raw, 'clientSurface', 'client_surface').slice(0, 64) || 'antigravity',
    requestedModel,
    servedModel,
    provider: normalizeProvider(pickStr(raw, 'provider', 'provider'), servedModel),
    budgetAction,
    triggeredScope: normalizeEnforcementScope(pickStr(raw, 'triggeredScope', 'triggered_scope')),
    wasDowngraded,
    inputTokens: pickInt(raw, 'inputTokens', 'input_tokens', 0),
    cachedInputTokens: pickInt(raw, 'cachedInputTokens', 'cached_input_tokens', 0),
    outputTokens: pickInt(raw, 'outputTokens', 'output_tokens', 0),
    thinkingTokens: pickInt(raw, 'thinkingTokens', 'thinking_tokens', 0),
    costMicroUsd,
    estimatedUsd,
    cacheSavingsUsd: pickFloat(raw, 'cacheSavingsUsd', 'cache_savings_usd', 0),
    latencyMs: pickInt(raw, 'latencyMs', 'latency_ms', 0),
    httpStatus: pickInt(raw, 'httpStatus', 'http_status', 200),
    authMethod: pickOptStr(raw, 'authMethod', 'auth_method', 64),
    errorCode: pickOptStr(raw, 'errorCode', 'error_code', 96),
    ttftMs: pickOptInt(raw, 'ttftMs', 'ttft_ms'),
    budgetCheckMs: pickOptInt(raw, 'budgetCheckMs', 'budget_check_ms'),
    modelArmorMs: pickOptInt(raw, 'modelArmorMs', 'model_armor_ms'),
    toolCallCount: toolCallCount ?? (toolNames ? toolNames.length : 0),
    ...(toolNames ? { toolNames } : {}),
    declaredToolCount: pickOptInt(raw, 'declaredToolCount', 'declared_tool_count'),
    toolSchemaEstTokens: pickOptInt(raw, 'toolSchemaEstTokens', 'tool_schema_est_tokens'),
    repoSlug: pickOptStr(raw, 'repoSlug', 'repo_slug', 128),
    projectTag: pickOptStr(raw, 'projectTag', 'project_tag', 64),
    workflowType: normalizeWorkflowType(pickStr(raw, 'workflowType', 'workflow_type')),
    conversationId: pickOptStr(raw, 'conversationId', 'conversation_id', 128),
    effort: pickOptStr(raw, 'effort', 'effort', 16)?.toLowerCase() ?? null,
  };

  return { ok: true, event };
}

function normalizeToolUsageEvent(
  raw: Record<string, unknown>,
  index: number,
): { ok: true; event: ToolUsageEvent } | { ok: false; error: string } {
  const toolName = pickStr(raw, 'toolName', 'tool_name').slice(0, 128);
  if (!toolName) {
    return { ok: false, error: `toolUsageEvents[${index}] is missing required toolName` };
  }
  const rawSource = pickStr(raw, 'telemetrySource', 'telemetry_source').toLowerCase();
  const telemetrySource: ToolTelemetrySource =
    rawSource === 'client_otlp' ? 'client_otlp' : 'gateway_wire';
  const rawKind = pickStr(raw, 'eventKind', 'event_kind').toLowerCase() as ToolEventKind;
  const eventKind: ToolEventKind = ALLOWED_EVENT_KINDS.has(rawKind) ? rawKind : 'tool_execution';
  const rawCategory = pickStr(raw, 'toolCategory', 'tool_category').toLowerCase() as ToolCategory;
  const toolCategory: ToolCategory = ALLOWED_TOOL_CATEGORIES.has(rawCategory)
    ? rawCategory
    : 'other';
  const rawStatus = pickStr(raw, 'status', 'status').toUpperCase() as ToolExecutionStatus;
  const status: ToolExecutionStatus = ALLOWED_TOOL_STATUSES.has(rawStatus) ? rawStatus : 'DONE';

  const event: ToolUsageEvent = {
    eventId: pickStr(raw, 'eventId', 'event_id').slice(0, 128) || crypto.randomUUID(),
    eventTs: normalizeIsoTimestamp(pickStr(raw, 'eventTs', 'event_ts')),
    telemetrySource,
    eventKind,
    requestId: pickOptStr(raw, 'requestId', 'request_id', 128),
    traceId: pickOptStr(raw, 'traceId', 'trace_id', 64),
    conversationId: pickOptStr(raw, 'conversationId', 'conversation_id', 128),
    trajectoryId: pickOptStr(raw, 'trajectoryId', 'trajectory_id', 128),
    executionId: pickOptStr(raw, 'executionId', 'execution_id', 128),
    toolCallId: pickOptStr(raw, 'toolCallId', 'tool_call_id', 128),
    orgId: pickStr(raw, 'orgId', 'org_id').slice(0, 128) || 'org-default',
    buId: pickStr(raw, 'buId', 'bu_id').slice(0, 128) || 'bu-unassigned',
    teamId: pickStr(raw, 'teamId', 'team_id').slice(0, 128) || 'team-unassigned',
    userId: pickStr(raw, 'userId', 'user_id').slice(0, 128) || 'anonymous',
    userEmail: pickStr(raw, 'userEmail', 'user_email').slice(0, 256) || 'unknown@corp.internal',
    clientSurface: pickStr(raw, 'clientSurface', 'client_surface').slice(0, 64) || 'antigravity',
    clientVersion: pickOptStr(raw, 'clientVersion', 'client_version', 64),
    authMethod: pickOptStr(raw, 'authMethod', 'auth_method', 64),
    servedModel: pickOptStr(raw, 'servedModel', 'served_model', 128),
    toolName,
    toolCategory,
    mcpServer: pickOptStr(raw, 'mcpServer', 'mcp_server', 64),
    stepType: pickOptStr(raw, 'stepType', 'step_type', 96),
    status,
    errorCode: pickOptStr(raw, 'errorCode', 'error_code', 64),
    durationMs: pickOptInt(raw, 'durationMs', 'duration_ms'),
    argBytes: pickOptInt(raw, 'argBytes', 'arg_bytes'),
    resultBytes: pickOptInt(raw, 'resultBytes', 'result_bytes'),
    resultEstTokens: pickOptInt(raw, 'resultEstTokens', 'result_est_tokens'),
    declaredToolCount: pickOptInt(raw, 'declaredToolCount', 'declared_tool_count'),
    toolSchemaEstTokens: pickOptInt(raw, 'toolSchemaEstTokens', 'tool_schema_est_tokens'),
    attributedUsd: pickOptFloat(raw, 'attributedUsd', 'attributed_usd'),
    generatorInvocations: pickOptInt(raw, 'generatorInvocations', 'generator_invocations'),
    programmingLanguage: pickOptStr(raw, 'programmingLanguage', 'programming_language', 64),
    terminationReason: pickOptStr(raw, 'terminationReason', 'termination_reason', 96),
    repoSlug: pickOptStr(raw, 'repoSlug', 'repo_slug', 128),
    projectTag: pickOptStr(raw, 'projectTag', 'project_tag', 64),
    workflowType: normalizeWorkflowType(pickStr(raw, 'workflowType', 'workflow_type')),
  };

  return { ok: true, event };
}

function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code ?? '');
  const msg = String((err as { message?: unknown }).message ?? '');
  return (
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    /UNIQUE constraint failed|duplicate key value/i.test(msg)
  );
}

export function registerInternalTelemetryRoutes(app: FastifyInstance, services: AppServices): void {
  app.post('/api/v1/internal/telemetry/ingest', async (req, reply) => {
    const expectedSecret = resolveBrokerRelaySecret(services.config);
    const presentedSecret = readRelaySecretHeader(req);
    if (!expectedSecret || !presentedSecret || !timingSafeRelaySecretMatch(presentedSecret, expectedSecret)) {
      return reply.code(401).send({
        error: 'Invalid or missing X-AGY-Relay-Secret authentication header',
        code: 'UNAUTHORIZED_TELEMETRY_RELAY',
      });
    }

    const input = parseOrReply(InternalTelemetryIngestBodySchema, req.body, reply);
    if (!input) return;

    const normalizedFinops: FinOpsEvent[] = [];
    for (let i = 0; i < input.finopsEvents.length; i += 1) {
      const res = normalizeFinOpsEvent(input.finopsEvents[i], i);
      if (!res.ok) {
        return reply.code(400).send({
          error: res.error,
          code: 'INVALID_TELEMETRY_PAYLOAD',
        });
      }
      normalizedFinops.push(res.event);
    }

    const normalizedTools: ToolUsageEvent[] = [];
    for (let i = 0; i < input.toolUsageEvents.length; i += 1) {
      const res = normalizeToolUsageEvent(input.toolUsageEvents[i], i);
      if (!res.ok) {
        return reply.code(400).send({
          error: res.error,
          code: 'INVALID_TELEMETRY_PAYLOAD',
        });
      }
      normalizedTools.push(res.event);
    }

    let persistedFinopsEvents = 0;
    for (const ev of normalizedFinops) {
      try {
        await services.repo.insertFinOpsEvent(ev);
        persistedFinopsEvents += 1;
      } catch (err) {
        if (!isDuplicateKeyError(err)) {
          throw err;
        }
      }
    }

    let persistedToolUsageEvents = 0;
    for (const ev of normalizedTools) {
      await services.repo.insertToolUsageEvent(ev);
      persistedToolUsageEvents += 1;
    }

    return reply.code(200).send({
      acceptedFinopsEvents: normalizedFinops.length,
      persistedFinopsEvents,
      acceptedToolUsageEvents: normalizedTools.length,
      persistedToolUsageEvents,
    });
  });
}
