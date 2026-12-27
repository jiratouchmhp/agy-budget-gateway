/**
 * REST API routes for Coding Agent Evaluation & Model Comparison (`/api/v1/evals/*`).
 *
 * Enforces:
 *  - Canonical 6-role RBAC (`canViewModelEvaluations`, `canRunModelEvaluations`,
 *    and strict Plane B `canViewSocPromptAudit` + BU clamping).
 *  - Mandatory `X-AGY-Access-Reason` (>= 5 chars) & `soc.view` audit trail for
 *    Plane B SOC prompt browsing and SOC suite creation.
 *  - Zero Fake Benchmarks Guard (`503 GATEWAY_NOT_CONFIGURED`) whenever
 *    `!services.litellmClient.isRemote`, while keeping `$0` suite authoring and
 *    deterministic harness validation (`POST /validate-task`) always available.
 *  - Cloud Run-safe incremental step execution (`POST /runs/:runId/step`).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateEvalSuiteInputSchema,
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  EvalExecutionModeSchema,
  EvalJudgeModeSchema,
  EvalRunStatusSchema,
  EvalSourceModeSchema,
  UpdateEvalSuiteInputSchema,
  ValidateEvalTaskInputSchema,
  compareModelsNewestFirst,
  getRoleCapabilities,
  isEvalClientSurface,
  isModelConnectionComplete,
  isModelVisibleToUser,
  resolveModelAlias,
  type DeepDiveSessionRow,
  type EvalCase,
  type EvalLogCandidate,
  type EvalRun,
  type EvalSuite,
  type FinOpsEvent,
  type ModelCatalogEntry,
  type RolePermissionMatrixEntry,
  type ToolUsageEvent,
  type User,
} from '@agy/shared';
import {
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';
import {
  createLiteLlmExpertJudgeInvoker,
  draftEvalTaskWithExpertAgent,
  synthesizeTaskFromTelemetryProfile,
} from '../services/evalExpertAgent.js';
import {
  EvalGatewayNotConfiguredError,
  buildCatalogLookup,
  buildEvalRunDetail,
  computeEvalTurnCostUsd,
  executeEvalRunStep,
  withEphemeralEvalKey,
} from '../services/evalRunner.js';
import {
  ENTERPRISE_STARTER_KIT_CASES,
  validateTaskHarness,
} from '../services/evalStarterKit.js';
import { normalizeVirtualPath } from '../services/evalWorkspace.js';
import { isNonChatSpecializedModel } from '../services/modelOnboardingService.js';

const GATEWAY_REQUIRED_MESSAGE =
  'Live LiteLLM Gateway is required to execute model evaluations. You can still create suites and run free deterministic harness validation.';

const IN_PERIMETER_ONLY_WARNING =
  'Plane B SOC log replays contain redacted enterprise prompts. Replaying onto external-egress models outside Google Cloud perimeter requires explicit confirmation.';

// ---------------------------------------------------------------------------
// Route-Level Zod Schemas
// ---------------------------------------------------------------------------

const BooleanQueryFlag = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

const LogCandidatesQuerySchema = z.object({
  source: z.enum(['telemetry', 'soc', 'logs_telemetry', 'logs_soc']).default('telemetry'),
  range: z.enum(['7d', '30d']).default('7d'),
  workflow: z.string().trim().max(64).optional(),
  language: z.string().trim().max(64).optional(),
  modelId: z.string().trim().max(160).optional(),
  highErrorOnly: BooleanQueryFlag.optional().default(false),
  includeBlocked: BooleanQueryFlag.optional().default(false),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const DraftTaskRouteInputSchema = z.object({
  mode: z.enum(['scratch', 'telemetry_synthesis', 'logs_telemetry']).default('scratch'),
  goal: z.string().trim().min(5).max(4000).optional(),
  goalPrompt: z.string().trim().min(5).max(4000).optional(),
  language: z.string().trim().min(1).max(32).optional().default('typescript'),
  category: z.string().trim().min(1).max(64).optional().default('custom'),
  executionMode: EvalExecutionModeSchema.optional().default('agent_workspace'),
  modelId: z.string().trim().min(1).max(160).optional(),
  judgeModelId: z.string().trim().min(1).max(160).optional(),
  telemetryProfile: z
    .object({
      workflowType: z.string().trim().max(64).nullable().optional(),
      programmingLanguage: z.string().trim().max(64).nullable().optional(),
      repoSlug: z.string().trim().max(160).nullable().optional(),
      toolSequence: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
      avgInputTokens: z.number().int().min(0).nullable().optional(),
      errorRate: z.number().min(0).max(100).nullable().optional(),
      errorHotspots: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
      goalHint: z.string().trim().max(500).nullable().optional(),
    })
    .optional(),
});

const ListSuitesQuerySchema = z.object({
  sourceMode: EvalSourceModeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

const ListRunsQuerySchema = z.object({
  suiteId: z.string().trim().max(128).optional(),
  status: EvalRunStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const CreateRunRouteInputSchema = z
  .object({
    suiteId: z.string().trim().min(1).max(128),
    targetModelIds: z.array(z.string().trim().min(1).max(160)).optional(),
    targetModels: z.array(z.string().trim().min(1).max(160)).optional(),
    judgeMode: EvalJudgeModeSchema.optional().default('expert_blind'),
    judgeModelId: z.string().trim().min(1).max(160).nullable().optional().default(null),
    maxTurns: z.coerce.number().int().min(1).max(8).optional().default(6),
    maxBudgetUsd: z.coerce.number().min(0.1).max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
    acknowledgeExternalEgress: z.boolean().optional(),
    confirmExternalEgress: z.boolean().optional(),
  })
  .refine(
    (data) =>
      (Array.isArray(data.targetModelIds) && data.targetModelIds.length > 0) ||
      (Array.isArray(data.targetModels) && data.targetModels.length > 0),
    {
      message: 'Select between 2 and 5 target models via targetModelIds or targetModels.',
      path: ['targetModelIds'],
    },
  );

const StepRunInputSchema = z.object({
  softDeadlineMs: z.coerce.number().int().min(1_000).max(90_000).optional(),
  maxTrialsPerStep: z.coerce.number().int().min(1).max(4).optional(),
});

const CancelRunInputSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

// ---------------------------------------------------------------------------
// RBAC, Scoping & Helper Utilities
// ---------------------------------------------------------------------------

interface EvalAccessContext {
  authUser: User | undefined;
  caps: RolePermissionMatrixEntry;
  canUseSocLogs: boolean;
}

function enforceEvalPermission(
  req: FastifyRequest,
  reply: FastifyReply,
  requirement: 'view' | 'run' | 'soc',
  actionDesc: string,
): EvalAccessContext | null {
  const authUser = getAuthenticatedUser(req);
  const effectiveRole = authUser?.role ?? 'org_admin';
  const caps = getRoleCapabilities(effectiveRole);
  const canUseSocLogs = Boolean(caps.canViewSocPromptAudit && caps.canRunModelEvaluations);

  if (requirement === 'view' && !caps.canViewModelEvaluations) {
    reply.code(403).send({
      error: `Insufficient role '${effectiveRole}' for ${actionDesc}`,
      code: 'FORBIDDEN_ROLE',
    });
    return null;
  }
  if (requirement === 'run' && !caps.canRunModelEvaluations) {
    reply.code(403).send({
      error: `Insufficient role '${effectiveRole}' for ${actionDesc}`,
      code: 'FORBIDDEN_ROLE',
    });
    return null;
  }
  if (requirement === 'soc' && (!caps.canRunModelEvaluations || !caps.canViewSocPromptAudit)) {
    reply.code(403).send({
      error: `Plane B SOC evaluation replay is restricted to organization admins and BU admins (denied for '${effectiveRole}')`,
      code: 'FORBIDDEN',
    });
    return null;
  }

  return { authUser, caps, canUseSocLogs };
}

function extractRequiredSocReason(req: FastifyRequest, reply: FastifyReply): string | null {
  const raw = req.headers['x-agy-access-reason'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (val.length < 5) {
    reply.code(400).send({
      error:
        'Header X-AGY-Access-Reason (at least 5 characters) is required to access Plane B SOC prompts.',
      code: 'ACCESS_REASON_REQUIRED',
    });
    return null;
  }
  return val.slice(0, 500);
}

function canViewSuite(suite: EvalSuite, authUser: User | undefined): boolean {
  if (!authUser || authUser.role === 'org_admin') return true;
  const caps = getRoleCapabilities(authUser.role);
  if (!caps.canViewModelEvaluations) return false;

  if (suite.containsSocPrompt) {
    if (!caps.canViewSocPromptAudit) return false;
    if (authUser.role === 'bu_admin') {
      return Boolean(suite.sourceBuId && suite.sourceBuId === authUser.buId);
    }
    return false;
  }

  if (authUser.role === 'bu_admin') {
    return suite.sourceBuId === null || suite.sourceBuId === authUser.buId;
  }
  return true;
}

function canManageSuite(suite: EvalSuite, authUser: User | undefined): boolean {
  if (!authUser || authUser.role === 'org_admin') return true;
  const caps = getRoleCapabilities(authUser.role);
  if (!caps.canRunModelEvaluations) return false;
  if (!canViewSuite(suite, authUser)) return false;

  // `bu_admin` and `team_manager` can only edit or delete suites they created
  return suite.createdBy.trim().toLowerCase() === authUser.email.trim().toLowerCase();
}

function canViewRun(
  run: EvalRun,
  suite: EvalSuite | null,
  authUser: User | undefined,
): boolean {
  if (!authUser || authUser.role === 'org_admin') return true;
  const caps = getRoleCapabilities(authUser.role);
  if (!caps.canViewModelEvaluations) return false;
  if (suite && !canViewSuite(suite, authUser)) return false;

  if (authUser.role === 'bu_admin') {
    if (suite?.containsSocPrompt) {
      return run.buId === authUser.buId && suite.sourceBuId === authUser.buId;
    }
    return run.buId === null || run.buId === authUser.buId;
  }
  return true;
}

function canCancelRun(
  run: EvalRun,
  suite: EvalSuite | null,
  authUser: User | undefined,
): boolean {
  if (!authUser || authUser.role === 'org_admin') return true;
  const caps = getRoleCapabilities(authUser.role);
  if (!caps.canRunModelEvaluations) return false;
  if (!canViewRun(run, suite, authUser)) return false;
  if (authUser.role === 'bu_admin') {
    return run.buId === authUser.buId || run.createdBy.toLowerCase() === authUser.email.toLowerCase();
  }
  // team_manager can only cancel runs they launched
  return run.createdBy.trim().toLowerCase() === authUser.email.trim().toLowerCase();
}

async function resolveEvalCallerUser(
  services: AppServices,
  req: FastifyRequest,
): Promise<User> {
  const authUser = getAuthenticatedUser(req);
  if (authUser) return authUser;

  const activeUsers = await services.repo.listUsers({ status: 'active' });
  const admin =
    activeUsers.find((u) => u.role === 'org_admin') ??
    activeUsers[0];
  if (admin) return admin;

  const nowIso = new Date().toISOString();
  return {
    userId: 'eval-system-runner',
    idpProvider: 'standalone_local',
    idpSubject: 'eval-system-runner',
    email: resolveActorEmail(req, 'eval-runner@enterprise.local'),
    displayName: 'Eval Runner',
    orgId: 'org-enterprise',
    buId: 'system',
    teamId: 'system',
    role: 'org_admin',
    status: 'active',
    lastIdpSyncAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function filterEligibleActiveModels(
  catalogModels: readonly ModelCatalogEntry[],
  authUser: User | undefined,
): ModelCatalogEntry[] {
  return catalogModels
    .filter((model) => {
      if (isNonChatSpecializedModel(model.modelId)) return false;
      if (authUser?.role === 'team_manager') {
        return isModelVisibleToUser(model, {
          teamId: authUser.teamId,
          allowPilot: true,
        });
      }
      return isModelConnectionComplete(model);
    })
    .sort(compareModelsNewestFirst);
}

function validateCasesWorkspacePaths(
  cases: ReadonlyArray<{ title: string; workspaceFiles?: ReadonlyArray<{ path: string; content: string }> }>,
): string | null {
  for (const c of cases) {
    for (const file of c.workspaceFiles ?? []) {
      try {
        normalizeVirtualPath(file.path);
      } catch (err) {
        return `Invalid workspace file path in case '${c.title}': ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }
  return null;
}

function extractRedactedPromptPreview(rawJson: string): string {
  const trimmed = (rawJson ?? '').trim();
  if (!trimmed) return '(empty prompt)';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'string') {
      return parsed.trim().slice(0, 320);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['prompt', 'text', 'content', 'input']) {
        if (typeof obj[key] === 'string' && obj[key].trim()) {
          return obj[key].trim().slice(0, 320);
        }
      }
      if (Array.isArray(obj.messages)) {
        const userMsgs = (obj.messages as Array<Record<string, unknown>>)
          .filter((m) => m && m.role === 'user' && typeof m.content === 'string')
          .map((m) => String(m.content).trim())
          .filter(Boolean);
        if (userMsgs.length > 0) {
          return userMsgs[userMsgs.length - 1].slice(0, 320);
        }
      }
    }
  } catch {
    // Plain redacted string
  }
  return trimmed.slice(0, 320);
}

function inferLanguageFromMetadata(
  repoSlug: string | null | undefined,
  workflowType: string | null | undefined,
  toolSequence: readonly string[],
): string {
  const hay = `${repoSlug ?? ''} ${workflowType ?? ''} ${toolSequence.join(' ')}`.toLowerCase();
  if (/\bsql\b|bigquery|postgres|schema|migration/.test(hay)) return 'sql';
  if (/\bpython\b|\.py\b|pytest|django|fastapi/.test(hay)) return 'python';
  if (/\bgolang\b|\bgo-|\bgo_/.test(hay)) return 'go';
  if (/\bjava\b|spring|kotlin/.test(hay)) return 'java';
  if (/\bjavascript\b|\.jsx?\b/.test(hay)) return 'javascript';
  return 'typescript';
}

function inferLanguageFromPromptText(promptPreview: string): string {
  const lower = promptPreview.toLowerCase();
  if (/\bselect\b[\s\S]*\bfrom\b|\bsql\b|\bpostgres\b/.test(lower)) return 'sql';
  if (/\bdef\s+[a-z_]|\bpytest\b|\bpython\b/.test(lower)) return 'python';
  if (/\bfunc\s+[a-z_]|\bgolang\b/.test(lower)) return 'go';
  if (/\bjavascript\b|\bnode\.js\b/.test(lower)) return 'javascript';
  return 'typescript';
}

function buildTelemetryCandidatesFromSessions(
  sessions: readonly DeepDiveSessionRow[],
  toolsByConversation: ReadonlyMap<string, ToolUsageEvent[]>,
): Array<
  EvalLogCandidate & {
    baseline: NonNullable<EvalCase['baseline']> & { tokens: number };
    telemetryProfile: {
      workflowType: string | null;
      programmingLanguage: string;
      repoSlug: string | null;
      toolSequence: string[];
      avgInputTokens: number;
      errorRate: number;
      errorHotspots: string[];
    };
  }
> {
  return sessions.map((s) => {
    const convTools = toolsByConversation.get(s.conversationId) ?? [];
    const orderedTools = [...convTools]
      .sort((a, b) => Date.parse(a.eventTs) - Date.parse(b.eventTs))
      .map((t) => t.toolName)
      .filter(Boolean)
      .slice(0, 20);
    const errorHotspots = Array.from(
      new Set(
        convTools
          .filter((t) => t.status === 'ERROR' || t.status === 'DENIED')
          .map((t) => (t.errorCode ? `${t.toolName}:${t.errorCode}` : `${t.toolName}:error`)),
      ),
    ).slice(0, 8);
    const programmingLanguage = inferLanguageFromMetadata(
      s.repoSlug,
      s.workflowType,
      orderedTools,
    );
    const turns = Math.max(1, s.turnsCount);
    const avgInputTokens = Math.round(s.inputTokens / turns);
    const errorRate = Number(Math.min(1, s.errorCount / turns).toFixed(4));
    const totalTokens = s.inputTokens + s.outputTokens + s.thinkingTokens;

    return {
      candidateId: `tel-${s.conversationId}`,
      source: 'logs_telemetry' as const,
      eventTs: s.lastEventAt,
      requestId: null,
      traceId: s.sampleTraceId ?? null,
      conversationId: s.conversationId,
      buId: s.buId || null,
      teamId: s.teamId || null,
      servedModel: s.primaryModel || 'unknown',
      workflowType: s.workflowType ?? null,
      programmingLanguage,
      repoSlug: s.repoSlug ?? null,
      toolSequence: orderedTools,
      inputTokens: s.inputTokens,
      cachedTokens: s.cachedInputTokens,
      outputTokens: s.outputTokens,
      thinkingTokens: s.thinkingTokens,
      costUsd: s.totalUsd,
      latencyMs: Math.round(s.avgLatencyMs ?? 0),
      errorCode: s.errorCount > 0 ? `${s.errorCount}_errors` : null,
      modelArmorVerdict: null,
      containsSocPrompt: false,
      redactedPromptPreview: null,
      redactedPromptJson: null,
      redactedResponseText: null,
      suggestedTitle: `${programmingLanguage.toUpperCase()} ${s.workflowType ?? 'coding'} workflow (${turns} turn${turns === 1 ? '' : 's'})`,
      baseline: {
        requestId: null,
        modelId: s.primaryModel || 'unknown',
        inputTokens: s.inputTokens,
        cachedTokens: s.cachedInputTokens,
        outputTokens: s.outputTokens,
        thinkingTokens: s.thinkingTokens,
        costUsd: s.totalUsd,
        latencyMs: Math.round(s.avgLatencyMs ?? 0),
        tokens: totalTokens,
        workflowType: s.workflowType ?? null,
        programmingLanguage,
        toolSequence: orderedTools,
      },
      telemetryProfile: {
        workflowType: s.workflowType ?? null,
        programmingLanguage,
        repoSlug: s.repoSlug ?? null,
        toolSequence: orderedTools,
        avgInputTokens,
        errorRate,
        errorHotspots,
      },
    };
  });
}

function buildTelemetryCandidatesFromEventsFallback(
  events: readonly FinOpsEvent[],
  toolsByConversation: ReadonlyMap<string, ToolUsageEvent[]>,
  toolsByTrace: ReadonlyMap<string, ToolUsageEvent[]>,
): Array<
  EvalLogCandidate & {
    baseline: NonNullable<EvalCase['baseline']> & { tokens: number };
    telemetryProfile: {
      workflowType: string | null;
      programmingLanguage: string;
      repoSlug: string | null;
      toolSequence: string[];
      avgInputTokens: number;
      errorRate: number;
      errorHotspots: string[];
    };
  }
> {
  const filtered = events.filter((ev) => !isEvalClientSurface(ev.clientSurface));
  const groups = new Map<string, FinOpsEvent[]>();
  for (const ev of filtered) {
    const key = ev.conversationId?.trim() || ev.traceId?.trim() || ev.requestId;
    const list = groups.get(key);
    if (list) list.push(ev);
    else groups.set(key, [ev]);
  }

  const out: Array<
    EvalLogCandidate & {
      baseline: NonNullable<EvalCase['baseline']> & { tokens: number };
      telemetryProfile: {
        workflowType: string | null;
        programmingLanguage: string;
        repoSlug: string | null;
        toolSequence: string[];
        avgInputTokens: number;
        errorRate: number;
        errorHotspots: string[];
      };
    }
  > = [];

  for (const [groupKey, groupEvents] of groups.entries()) {
    const sorted = [...groupEvents].sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
    const latest = sorted[0];
    const convTools = [
      ...(latest.conversationId ? (toolsByConversation.get(latest.conversationId) ?? []) : []),
      ...(latest.traceId ? (toolsByTrace.get(latest.traceId) ?? []) : []),
    ];
    const orderedTools = Array.from(
      new Set(
        convTools
          .sort((a, b) => Date.parse(a.eventTs) - Date.parse(b.eventTs))
          .map((t) => t.toolName)
          .filter(Boolean),
      ),
    ).slice(0, 20);
    const errorHotspots = Array.from(
      new Set([
        ...groupEvents
          .filter((e) => e.httpStatus >= 400 || e.errorCode)
          .map((e) => e.errorCode || `HTTP_${e.httpStatus}`),
        ...convTools
          .filter((t) => t.status === 'ERROR' || t.status === 'DENIED')
          .map((t) => (t.errorCode ? `${t.toolName}:${t.errorCode}` : `${t.toolName}:error`)),
      ]),
    ).slice(0, 8);

    const inputTokens = groupEvents.reduce((s, e) => s + e.inputTokens, 0);
    const cachedTokens = groupEvents.reduce((s, e) => s + e.cachedInputTokens, 0);
    const outputTokens = groupEvents.reduce((s, e) => s + e.outputTokens, 0);
    const thinkingTokens = groupEvents.reduce((s, e) => s + e.thinkingTokens, 0);
    const costUsd = Number(groupEvents.reduce((s, e) => s + e.estimatedUsd, 0).toFixed(6));
    const latencyMs = Math.round(
      groupEvents.reduce((s, e) => s + e.latencyMs, 0) / Math.max(1, groupEvents.length),
    );
    const errorCount = groupEvents.filter((e) => e.httpStatus >= 400 || e.wasDowngraded).length;
    const programmingLanguage = inferLanguageFromMetadata(
      latest.repoSlug,
      latest.workflowType,
      orderedTools,
    );
    const turns = Math.max(1, groupEvents.length);
    const avgInputTokens = Math.round(inputTokens / turns);
    const errorRate = Number(Math.min(1, errorCount / turns).toFixed(4));

    out.push({
      candidateId: `tel-${groupKey}`,
      source: 'logs_telemetry',
      eventTs: latest.eventTs,
      requestId: latest.requestId,
      traceId: latest.traceId,
      conversationId: latest.conversationId ?? null,
      buId: latest.buId || null,
      teamId: latest.teamId || null,
      servedModel: latest.servedModel,
      workflowType: latest.workflowType ?? null,
      programmingLanguage,
      repoSlug: latest.repoSlug ?? null,
      toolSequence: orderedTools,
      inputTokens,
      cachedTokens,
      outputTokens,
      thinkingTokens,
      costUsd,
      latencyMs,
      errorCode: errorHotspots[0] ?? null,
      modelArmorVerdict: null,
      containsSocPrompt: false,
      redactedPromptPreview: null,
      redactedPromptJson: null,
      redactedResponseText: null,
      suggestedTitle: `${programmingLanguage.toUpperCase()} ${latest.workflowType ?? 'coding'} workflow (${turns} turn${turns === 1 ? '' : 's'})`,
      baseline: {
        requestId: latest.requestId,
        modelId: latest.servedModel,
        inputTokens,
        cachedTokens,
        outputTokens,
        thinkingTokens,
        costUsd,
        latencyMs,
        tokens: inputTokens + outputTokens + thinkingTokens,
        workflowType: latest.workflowType ?? null,
        programmingLanguage,
        toolSequence: orderedTools,
      },
      telemetryProfile: {
        workflowType: latest.workflowType ?? null,
        programmingLanguage,
        repoSlug: latest.repoSlug ?? null,
        toolSequence: orderedTools,
        avgInputTokens,
        errorRate,
        errorHotspots,
      },
    });
  }

  return out.sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs));
}

// ---------------------------------------------------------------------------
// Route Registration
// ---------------------------------------------------------------------------

export function registerEvalRoutes(app: FastifyInstance, services: AppServices): void {
  // 1. Overview (canViewModelEvaluations)
  app.get('/api/v1/evals/overview', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/overview');
    if (!access) return;

    const buScope = access.authUser?.role === 'bu_admin' ? access.authUser.buId : undefined;
    const [opsSettings, catalogModels, suites, recentRuns] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.listModels(),
      services.repo.listEvalSuites({
        includeSoc: access.canUseSocLogs,
        buId: buScope,
        limit: 100,
      }),
      services.repo.listEvalRuns({
        includeSoc: access.canUseSocLogs,
        buId: buScope,
        limit: 50,
      }),
    ]);

    const activeModels = filterEligibleActiveModels(catalogModels, access.authUser);
    const defaultJudgeModelId = activeModels[0]?.modelId ?? null;
    const latestRunDetail = recentRuns[0]
      ? await buildEvalRunDetail(services, recentRuns[0].runId, { includeTurns: true })
      : null;

    const gatewayReady = services.litellmClient.isRemote;
    const socEnabled = services.bqTelemetry.isSocEnabled;
    const socReplayAvailable = Boolean(access.canUseSocLogs && socEnabled);

    return {
      gatewayReady,
      gatewayLive: gatewayReady,
      socEnabled,
      socReplayAvailable,
      canRunEvaluations: access.caps.canRunModelEvaluations,
      canUseSocLogs: access.canUseSocLogs,
      evalDefaultMaxBudgetUsd:
        opsSettings.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD,
      evalHardMaxBudgetUsd: opsSettings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD,
      starterKitCaseCount: ENTERPRISE_STARTER_KIT_CASES.length,
      starterKitCases: ENTERPRISE_STARTER_KIT_CASES,
      activeModels,
      defaultJudgeModelId,
      suites,
      recentRuns,
      latestRunDetail,
    };
  });

  // 2. Option 1 Log Candidates (Plane A telemetry OR Plane B SOC redacted prompts)
  app.get('/api/v1/evals/log-candidates', async (req, reply) => {
    const query = parseOrReply(LogCandidatesQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const isSocSource = query.source === 'soc' || query.source === 'logs_soc';
    const access = enforceEvalPermission(
      req,
      reply,
      isSocSource ? 'soc' : 'run',
      `GET /api/v1/evals/log-candidates?source=${query.source}`,
    );
    if (!access) return;

    const days = query.range === '30d' ? 30 : 7;
    const untilIso = new Date().toISOString();
    const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();

    if (isSocSource) {
      const accessReason = extractRequiredSocReason(req, reply);
      if (!accessReason) return;

      const clampedBuId = access.authUser?.role === 'bu_admin' ? access.authUser.buId : undefined;
      const fetchLimit = Math.min(200, query.limit * 4);

      const [socRes, finopsRes] = await Promise.all([
        services.bqTelemetry.isSocEnabled
          ? services.bqTelemetry.listSocAuditEvents({
              buId: clampedBuId,
              fromIso: sinceIso,
              toIso: untilIso,
              limit: fetchLimit,
              includeFullBody: true,
            })
          : services.repo.listSocAuditEvents({
              buId: clampedBuId,
              fromIso: sinceIso,
              toIso: untilIso,
              limit: fetchLimit,
              includeFullBody: true,
            }),
        services.bqTelemetry.isFinOpsEnabled
          ? services.bqTelemetry.listFinOpsEvents({
              buId: clampedBuId,
              fromIso: sinceIso,
              toIso: untilIso,
              limit: fetchLimit,
            })
          : services.repo.listFinOpsEvents({
              buId: clampedBuId,
              fromIso: sinceIso,
              toIso: untilIso,
              limit: fetchLimit,
            }),
      ]);

      const finopsByRequestId = new Map<string, FinOpsEvent>();
      const finopsByTraceId = new Map<string, FinOpsEvent>();
      for (const ev of finopsRes.events) {
        if (ev.requestId) finopsByRequestId.set(ev.requestId, ev);
        if (ev.traceId) finopsByTraceId.set(ev.traceId, ev);
      }

      const targetModelCanonical = query.modelId ? resolveModelAlias(query.modelId) : null;
      const workflowFilter = query.workflow?.toLowerCase();
      const languageFilter = query.language?.toLowerCase();

      const candidates = socRes.events
        .filter((ev) => {
          if (clampedBuId && ev.buId !== clampedBuId) return false;
          if (!query.includeBlocked && ev.modelArmorVerdict === 'BLOCKED') return false;
          if (
            targetModelCanonical &&
            resolveModelAlias(ev.servedModel) !== targetModelCanonical &&
            ev.servedModel !== query.modelId
          ) {
            return false;
          }
          const matchedFinops =
            finopsByRequestId.get(ev.requestId) ?? finopsByTraceId.get(ev.traceId);
          if (
            workflowFilter &&
            (matchedFinops?.workflowType ?? '').toLowerCase() !== workflowFilter
          ) {
            return false;
          }
          if (query.highErrorOnly) {
            const hasErr =
              ev.modelArmorVerdict === 'MASKED' ||
              Boolean(
                matchedFinops && (matchedFinops.httpStatus >= 400 || matchedFinops.wasDowngraded),
              );
            if (!hasErr) return false;
          }
          if (languageFilter) {
            const preview = extractRedactedPromptPreview(ev.redactedPromptJson);
            const inferred = inferLanguageFromPromptText(preview);
            if (inferred !== languageFilter) return false;
          }
          return true;
        })
        .slice(0, query.limit)
        .map((ev) => {
          const matchedFinops =
            finopsByRequestId.get(ev.requestId) ?? finopsByTraceId.get(ev.traceId);
          const preview = extractRedactedPromptPreview(ev.redactedPromptJson);
          const programmingLanguage = inferLanguageFromPromptText(preview);
          const inputTokens = matchedFinops?.inputTokens ?? 0;
          const cachedTokens = matchedFinops?.cachedInputTokens ?? 0;
          const outputTokens = matchedFinops?.outputTokens ?? 0;
          const thinkingTokens = matchedFinops?.thinkingTokens ?? 0;
          const costUsd = matchedFinops?.estimatedUsd ?? 0;
          const latencyMs = matchedFinops?.latencyMs ?? 0;
          const totalTokens = inputTokens + outputTokens + thinkingTokens;

          return {
            candidateId: ev.auditId,
            source: 'logs_soc' as const,
            eventTs: ev.eventTs,
            requestId: ev.requestId,
            traceId: ev.traceId,
            conversationId: matchedFinops?.conversationId ?? null,
            buId: ev.buId,
            teamId: ev.teamId,
            servedModel: ev.servedModel,
            workflowType: matchedFinops?.workflowType ?? null,
            programmingLanguage,
            repoSlug: matchedFinops?.repoSlug ?? null,
            toolSequence: [] as string[],
            inputTokens,
            cachedTokens,
            outputTokens,
            thinkingTokens,
            costUsd,
            latencyMs,
            errorCode: matchedFinops?.errorCode ?? null,
            modelArmorVerdict: ev.modelArmorVerdict,
            containsSocPrompt: true as const,
            redactedPromptPreview: preview,
            redactedPromptJson: ev.redactedPromptJson,
            redactedResponseText: ev.redactedResponseText,
            suggestedTitle: `SOC replay: ${ev.servedModel} (${ev.eventTs.slice(0, 10)})`,
            baseline: {
              requestId: ev.requestId,
              modelId: ev.servedModel,
              inputTokens,
              cachedTokens,
              outputTokens,
              thinkingTokens,
              costUsd,
              latencyMs,
              tokens: totalTokens,
              workflowType: matchedFinops?.workflowType ?? null,
              programmingLanguage,
            },
            inPerimeterOnlyWarning: IN_PERIMETER_ONLY_WARNING,
          };
        });

      await recordAdminAudit(services, req, {
        action: 'soc.view',
        targetType: 'eval_log_candidates',
        targetId: clampedBuId ?? 'org',
        buId: clampedBuId ?? null,
        summary: `Browsed Plane B SOC evaluation replay candidates (${candidates.length} returned) [reason: ${accessReason}]`,
        after: {
          source: 'soc',
          range: query.range,
          buId: clampedBuId ?? null,
          returnedCount: candidates.length,
          reason: accessReason,
        },
      });

      return {
        source: 'soc' as const,
        range: query.range,
        candidates,
        total: candidates.length,
        inPerimeterOnlyWarning: IN_PERIMETER_ONLY_WARNING,
      };
    }

    // Plane A telemetry-only candidates (zero prompt content!)
    const clampedBuId =
      access.authUser?.role === 'bu_admin'
        ? access.authUser.buId
        : access.authUser?.role === 'team_manager'
          ? access.authUser.buId
          : undefined;
    const clampedTeamId =
      access.authUser?.role === 'team_manager' ? access.authUser.teamId : undefined;

    const deepDiveFilter = {
      sinceIso,
      untilIso,
      buId: clampedBuId,
      teamId: clampedTeamId,
      modelId: query.modelId,
      workflowType: query.workflow,
      page: 1,
      pageSize: Math.min(100, query.limit * 3),
      sortBy: query.highErrorOnly ? 'errors' : 'recent',
    };

    const [sessionsRes, toolEvents] = await Promise.all([
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry.getDeepDiveSessions(deepDiveFilter)
        : services.repo.getDeepDiveSessions(deepDiveFilter),
      services.bqTelemetry.isToolUsageEnabled
        ? services.bqTelemetry
            .listToolUsageEventsForRange({
              buId: clampedBuId,
              teamId: clampedTeamId,
              sinceIso,
              untilIso,
              limit: 500,
            })
            .catch(() => [] as ToolUsageEvent[])
        : services.repo
            .listToolUsageEventsForRange({
              buId: clampedBuId,
              teamId: clampedTeamId,
              sinceIso,
              untilIso,
              limit: 500,
            })
            .catch(() => [] as ToolUsageEvent[]),
    ]);

    const toolsByConversation = new Map<string, ToolUsageEvent[]>();
    const toolsByTrace = new Map<string, ToolUsageEvent[]>();
    for (const te of toolEvents) {
      if (te.conversationId) {
        const list = toolsByConversation.get(te.conversationId);
        if (list) list.push(te);
        else toolsByConversation.set(te.conversationId, [te]);
      }
      if (te.traceId) {
        const list = toolsByTrace.get(te.traceId);
        if (list) list.push(te);
        else toolsByTrace.set(te.traceId, [te]);
      }
    }

    let rawCandidates = buildTelemetryCandidatesFromSessions(
      sessionsRes.items,
      toolsByConversation,
    );

    // Fallback to raw FinOps events when sessions lack explicit conversation_id attribution
    if (rawCandidates.length === 0) {
      const eventsRes = services.bqTelemetry.isFinOpsEnabled
        ? await services.bqTelemetry.listFinOpsEvents({
            buId: clampedBuId,
            teamId: clampedTeamId,
            modelId: query.modelId,
            fromIso: sinceIso,
            toIso: untilIso,
            limit: Math.min(200, query.limit * 4),
          })
        : await services.repo.listFinOpsEvents({
            buId: clampedBuId,
            teamId: clampedTeamId,
            modelId: query.modelId,
            fromIso: sinceIso,
            toIso: untilIso,
            limit: Math.min(200, query.limit * 4),
          });
      rawCandidates = buildTelemetryCandidatesFromEventsFallback(
        eventsRes.events,
        toolsByConversation,
        toolsByTrace,
      );
    }

    const workflowFilter = query.workflow?.toLowerCase();
    const languageFilter = query.language?.toLowerCase();
    const targetModelCanonical = query.modelId ? resolveModelAlias(query.modelId) : null;

    const candidates = rawCandidates
      .filter((c) => {
        if (workflowFilter && (c.workflowType ?? '').toLowerCase() !== workflowFilter) {
          return false;
        }
        if (languageFilter && (c.programmingLanguage ?? '').toLowerCase() !== languageFilter) {
          return false;
        }
        if (
          targetModelCanonical &&
          resolveModelAlias(c.servedModel) !== targetModelCanonical &&
          c.servedModel !== query.modelId
        ) {
          return false;
        }
        if (query.highErrorOnly && c.telemetryProfile.errorRate <= 0 && !c.errorCode) {
          return false;
        }
        return true;
      })
      .slice(0, query.limit);

    return {
      source: 'telemetry' as const,
      range: query.range,
      candidates,
      total: candidates.length,
    };
  });

  // 3. Draft Task with Expert Agent / Synthesize from Plane A Telemetry Profile
  app.post('/api/v1/evals/draft-task', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'POST /api/v1/evals/draft-task');
    if (!access) return;

    const input = parseOrReply(DraftTaskRouteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    if (!services.litellmClient.isRemote) {
      return reply.code(503).send({
        code: 'GATEWAY_NOT_CONFIGURED',
        error: GATEWAY_REQUIRED_MESSAGE,
      });
    }

    const isTelemetryMode =
      input.mode === 'telemetry_synthesis' || input.mode === 'logs_telemetry';
    const goalText = (input.goalPrompt ?? input.goal ?? '').trim();
    if (!isTelemetryMode && goalText.length < 5) {
      return reply.code(400).send({
        error: 'Provide a goalPrompt (at least 5 characters) when drafting a task from scratch.',
        code: 'VALIDATION_ERROR',
      });
    }
    if (isTelemetryMode && !input.telemetryProfile) {
      return reply.code(400).send({
        error: 'telemetryProfile is required when mode is telemetry_synthesis.',
        code: 'VALIDATION_ERROR',
      });
    }

    const catalogModels = await services.repo.listModels();
    const activeModels = filterEligibleActiveModels(catalogModels, access.authUser);
    const catalogById = buildCatalogLookup(catalogModels);

    const requestedModel = (input.judgeModelId ?? input.modelId ?? '').trim();
    const judgeModelId = requestedModel || activeModels[0]?.modelId || '';
    if (!judgeModelId) {
      return reply.code(400).send({
        error: 'No active chat models available in catalog to draft evaluation tasks.',
        code: 'NO_ACTIVE_MODELS',
      });
    }
    if (requestedModel && !activeModels.some((m) => m.modelId === requestedModel)) {
      return reply.code(400).send({
        error: `Model '${requestedModel}' is not an active eligible catalog model.`,
        code: 'INVALID_JUDGE_MODEL',
      });
    }

    const callerUser = await resolveEvalCallerUser(services, req);

    const draftResult = await withEphemeralEvalKey(
      services,
      callerUser,
      'ops-eval-draft',
      async (apiKey) => {
        const invokeJudge = createLiteLlmExpertJudgeInvoker({
          litellmClient: services.litellmClient,
          apiKey,
          project: 'eval:task-drafter',
          conversationIdPrefix: 'eval-draft',
          computeCostUsd: (modelId, usage) => computeEvalTurnCostUsd(modelId, usage, catalogById),
          timeoutMs: 60_000,
        });

        if (isTelemetryMode && input.telemetryProfile) {
          return synthesizeTaskFromTelemetryProfile({
            telemetryProfile: {
              ...input.telemetryProfile,
              programmingLanguage:
                input.telemetryProfile.programmingLanguage ?? input.language,
              executionMode: input.executionMode,
              category: input.category,
              goalHint: input.telemetryProfile.goalHint ?? (goalText || null),
            },
            judgeModelId,
            invokeJudge,
          });
        }

        return draftEvalTaskWithExpertAgent({
          goal: goalText,
          language: input.language,
          category: input.category,
          executionMode: input.executionMode,
          judgeModelId,
          invokeJudge,
        });
      },
    );

    if (!draftResult.ok || !draftResult.draft) {
      return reply.code(502).send({
        error: draftResult.errorMessage ?? 'Expert Agent failed to draft a valid evaluation task.',
        code: 'EVAL_DRAFT_FAILED',
      });
    }

    const validation = await validateTaskHarness({
      title: draftResult.draft.title,
      language: draftResult.draft.language,
      executionMode: draftResult.draft.executionMode,
      workspaceFiles: draftResult.draft.workspaceFiles,
      testCode: draftResult.draft.testCode,
      allowedPackages: draftResult.draft.allowedPackages,
      schemaColumns: draftResult.draft.schemaColumns,
    });

    return {
      draftCase: draftResult.draft,
      validation,
      warnings: draftResult.warnings,
      judgeUsage: draftResult.judgeUsage,
    };
  });

  // 4. $0 Pre-Flight Deterministic Harness Validation (works offline / without Gateway!)
  app.post('/api/v1/evals/validate-task', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'POST /api/v1/evals/validate-task');
    if (!access) return;

    const input = parseOrReply(ValidateEvalTaskInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const pathErr = validateCasesWorkspacePaths([
      { title: input.title ?? 'draft', workspaceFiles: input.workspaceFiles },
    ]);
    if (pathErr) {
      return reply.code(400).send({ error: pathErr, code: 'VALIDATION_ERROR' });
    }

    const validation = await validateTaskHarness(input);
    return validation;
  });

  // 5a. List Evaluation Suites (canViewModelEvaluations; strict SOC & BU filtering)
  app.get('/api/v1/evals/suites', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/suites');
    if (!access) return;

    const query = parseOrReply(ListSuitesQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const buScope = access.authUser?.role === 'bu_admin' ? access.authUser.buId : undefined;
    const suites = await services.repo.listEvalSuites({
      includeSoc: access.canUseSocLogs,
      buId: buScope,
      sourceMode: query.sourceMode,
      limit: query.limit,
      offset: query.offset,
    });

    return {
      suites,
      total: suites.length,
    };
  });

  // 5b. Get Single Evaluation Suite with Cases
  app.get<{ Params: { suiteId: string } }>('/api/v1/evals/suites/:suiteId', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/suites/:suiteId');
    if (!access) return;

    const suite = await services.repo.getEvalSuite(req.params.suiteId);
    if (!suite) {
      return reply.code(404).send({
        error: `Evaluation suite '${req.params.suiteId}' not found`,
        code: 'EVAL_SUITE_NOT_FOUND',
      });
    }
    if (!canViewSuite(suite, access.authUser)) {
      return reply.code(403).send({
        error: 'You do not have permission to view this evaluation suite.',
        code: 'FORBIDDEN',
      });
    }
    return suite;
  });

  // 5c. Create Evaluation Suite (canRunModelEvaluations; SOC gating + BU clamp + retention TTL)
  app.post('/api/v1/evals/suites', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'POST /api/v1/evals/suites');
    if (!access) return;

    const input = parseOrReply(CreateEvalSuiteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const pathErr = validateCasesWorkspacePaths(input.cases);
    if (pathErr) {
      return reply.code(400).send({ error: pathErr, code: 'VALIDATION_ERROR' });
    }

    const containsSocPrompt = Boolean(input.containsSocPrompt || input.sourceMode === 'logs_soc');
    let socAccessReason: string | null = null;
    if (containsSocPrompt) {
      if (!access.canUseSocLogs) {
        return reply.code(403).send({
          error:
            'Creating evaluation suites from Plane B SOC logs is restricted to organization admins and BU admins.',
          code: 'FORBIDDEN',
        });
      }
      socAccessReason = extractRequiredSocReason(req, reply);
      if (!socAccessReason) return;
    }

    let effectiveSourceBuId = input.sourceBuId ?? null;
    if (access.authUser?.role === 'bu_admin') {
      if (effectiveSourceBuId && effectiveSourceBuId !== access.authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot create evaluation suites scoped to another business unit.',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      effectiveSourceBuId = access.authUser.buId;
    }

    let effectiveExpiresAt = input.expiresAt ?? null;
    if (containsSocPrompt && !effectiveExpiresAt) {
      const opsSettings = await services.repo.getOpsSettings();
      const deployedRetention =
        typeof services.config.deployedPromptAuditRetentionDays === 'number' &&
        services.config.deployedPromptAuditRetentionDays > 0
          ? services.config.deployedPromptAuditRetentionDays
          : Infinity;
      const retentionDays = Math.max(
        1,
        Math.min(opsSettings.promptAuditRetentionDays, deployedRetention),
      );
      effectiveExpiresAt = new Date(Date.now() + retentionDays * 86_400_000).toISOString();
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin@local');
    const created = await services.repo.createEvalSuite({
      ...input,
      containsSocPrompt,
      sourceBuId: effectiveSourceBuId,
      expiresAt: effectiveExpiresAt,
      createdBy: actorEmail,
    });

    await recordAdminAudit(services, req, {
      action: 'eval.suite.created',
      targetType: 'eval_suite',
      targetId: created.suiteId,
      buId: created.sourceBuId,
      summary: `Created evaluation suite '${created.name}' (${created.cases?.length ?? 0} task(s), mode=${created.sourceMode}${containsSocPrompt ? `, socReason=${socAccessReason}` : ''})`,
      after: {
        suiteId: created.suiteId,
        name: created.name,
        sourceMode: created.sourceMode,
        containsSocPrompt: created.containsSocPrompt,
        sourceBuId: created.sourceBuId,
        caseCount: created.cases?.length ?? 0,
        expiresAt: created.expiresAt,
        ...(socAccessReason ? { reason: socAccessReason } : {}),
      },
    });

    if (containsSocPrompt) {
      await recordAdminAudit(services, req, {
        action: 'soc.view',
        targetType: 'eval_suite',
        targetId: created.suiteId,
        buId: created.sourceBuId,
        summary: `Saved Plane B SOC prompt replay suite '${created.name}' (${created.cases?.length ?? 0} case(s)) [reason: ${socAccessReason}]`,
        after: {
          suiteId: created.suiteId,
          caseCount: created.cases?.length ?? 0,
          sourceBuId: created.sourceBuId,
          reason: socAccessReason,
        },
      });
    }

    return reply.code(201).send(created);
  });

  // 5d. Update Evaluation Suite (owner for bu_admin/team_manager; org_admin manages all)
  app.patch<{ Params: { suiteId: string } }>('/api/v1/evals/suites/:suiteId', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'PATCH /api/v1/evals/suites/:suiteId');
    if (!access) return;

    const existing = await services.repo.getEvalSuite(req.params.suiteId);
    if (!existing) {
      return reply.code(404).send({
        error: `Evaluation suite '${req.params.suiteId}' not found`,
        code: 'EVAL_SUITE_NOT_FOUND',
      });
    }
    if (!canManageSuite(existing, access.authUser)) {
      return reply.code(403).send({
        error: 'You can only edit evaluation suites that you created within your scope.',
        code: 'FORBIDDEN',
      });
    }

    const input = parseOrReply(UpdateEvalSuiteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    if (input.cases) {
      const pathErr = validateCasesWorkspacePaths(input.cases);
      if (pathErr) {
        return reply.code(400).send({ error: pathErr, code: 'VALIDATION_ERROR' });
      }
    }

    const updated = await services.repo.updateEvalSuite(req.params.suiteId, input);
    if (!updated) {
      return reply.code(404).send({
        error: `Evaluation suite '${req.params.suiteId}' not found`,
        code: 'EVAL_SUITE_NOT_FOUND',
      });
    }

    await recordAdminAudit(services, req, {
      action: 'eval.suite.updated',
      targetType: 'eval_suite',
      targetId: updated.suiteId,
      buId: updated.sourceBuId,
      summary: `Updated evaluation suite '${updated.name}' (${updated.cases?.length ?? 0} task(s))`,
      before: { name: existing.name, caseCount: existing.cases?.length ?? 0 },
      after: { name: updated.name, caseCount: updated.cases?.length ?? 0 },
    });

    return updated;
  });

  // 5e. Delete Evaluation Suite (owner for bu_admin/team_manager; org_admin manages all)
  app.delete<{ Params: { suiteId: string } }>(
    '/api/v1/evals/suites/:suiteId',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'DELETE /api/v1/evals/suites/:suiteId',
      );
      if (!access) return;

      const existing = await services.repo.getEvalSuite(req.params.suiteId);
      if (!existing) {
        return reply.code(404).send({
          error: `Evaluation suite '${req.params.suiteId}' not found`,
          code: 'EVAL_SUITE_NOT_FOUND',
        });
      }
      if (!canManageSuite(existing, access.authUser)) {
        return reply.code(403).send({
          error: 'You can only delete evaluation suites that you created within your scope.',
          code: 'FORBIDDEN',
        });
      }

      const deleted = await services.repo.deleteEvalSuite(req.params.suiteId);
      await recordAdminAudit(services, req, {
        action: 'eval.suite.deleted',
        targetType: 'eval_suite',
        targetId: existing.suiteId,
        buId: existing.sourceBuId,
        summary: `Deleted evaluation suite '${existing.name}'`,
        before: {
          suiteId: existing.suiteId,
          name: existing.name,
          containsSocPrompt: existing.containsSocPrompt,
        },
      });

      return { deleted, suiteId: existing.suiteId };
    },
  );

  // 6a. List Evaluation Runs (canViewModelEvaluations; SOC & BU scoped)
  app.get('/api/v1/evals/runs', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/runs');
    if (!access) return;

    const query = parseOrReply(ListRunsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const buScope = access.authUser?.role === 'bu_admin' ? access.authUser.buId : undefined;
    const runs = await services.repo.listEvalRuns({
      suiteId: query.suiteId,
      status: query.status,
      includeSoc: access.canUseSocLogs,
      buId: buScope,
      limit: query.limit,
      offset: query.offset,
    });

    return {
      runs,
      total: runs.length,
    };
  });

  // 6b. Launch Evaluation Run (transactional create, returns 201 immediately)
  app.post('/api/v1/evals/runs', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'POST /api/v1/evals/runs');
    if (!access) return;

    // Zero Fake Benchmarks Guard: never return synthetic scores when Gateway is offline
    if (!services.litellmClient.isRemote) {
      return reply.code(503).send({
        code: 'GATEWAY_NOT_CONFIGURED',
        error: GATEWAY_REQUIRED_MESSAGE,
      });
    }

    const input = parseOrReply(CreateRunRouteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const rawModels = input.targetModelIds ?? input.targetModels ?? [];
    const targetModels = Array.from(new Set(rawModels.map((m) => m.trim()).filter(Boolean)));
    if (targetModels.length < 2 || targetModels.length > 5) {
      return reply.code(400).send({
        error: `Select between 2 and 5 unique active models to compare (received ${targetModels.length}).`,
        code: 'VALIDATION_ERROR',
      });
    }

    const [suite, opsSettings, catalogModels] = await Promise.all([
      services.repo.getEvalSuite(input.suiteId),
      services.repo.getOpsSettings(),
      services.repo.listModels(),
    ]);

    if (!suite) {
      return reply.code(404).send({
        error: `Evaluation suite '${input.suiteId}' not found`,
        code: 'EVAL_SUITE_NOT_FOUND',
      });
    }
    if (!canViewSuite(suite, access.authUser)) {
      return reply.code(403).send({
        error: 'You do not have permission to execute runs against this evaluation suite.',
        code: 'FORBIDDEN',
      });
    }
    if (!suite.cases || suite.cases.length === 0) {
      return reply.code(400).send({
        error: `Evaluation suite '${suite.name}' contains no tasks.`,
        code: 'EVAL_SUITE_EMPTY',
      });
    }

    const hardMaxBudgetUsd = opsSettings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD;
    const defaultMaxBudgetUsd = opsSettings.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD;
    const maxBudgetUsd = Number((input.maxBudgetUsd ?? defaultMaxBudgetUsd).toFixed(2));
    if (maxBudgetUsd < 0.1 || maxBudgetUsd > hardMaxBudgetUsd) {
      return reply.code(400).send({
        error: `maxBudgetUsd ($${maxBudgetUsd.toFixed(2)}) must be between $0.10 and the organization ceiling of $${hardMaxBudgetUsd.toFixed(2)}.`,
        code: 'BUDGET_LIMIT_EXCEEDED',
      });
    }

    const activeModels = filterEligibleActiveModels(catalogModels, access.authUser);
    const activeById = new Map<string, ModelCatalogEntry>(
      activeModels.map((m) => [m.modelId, m]),
    );

    const invalidTargetModels = targetModels.filter((m) => !activeById.has(m));
    if (invalidTargetModels.length > 0) {
      return reply.code(400).send({
        error: `Target model(s) are not active eligible chat models: ${invalidTargetModels.join(', ')}.`,
        code: 'INVALID_TARGET_MODEL',
      });
    }

    const judgeMode = input.judgeMode ?? 'expert_blind';
    let judgeModelId: string | null = null;
    if (judgeMode === 'expert_blind') {
      const requestedJudge = input.judgeModelId?.trim() || null;
      if (requestedJudge) {
        if (!activeById.has(requestedJudge)) {
          return reply.code(400).send({
            error: `Judge model '${requestedJudge}' is not an active eligible chat model.`,
            code: 'INVALID_JUDGE_MODEL',
          });
        }
        judgeModelId = requestedJudge;
      } else {
        judgeModelId = activeModels[0]?.modelId ?? targetModels[0];
      }
    }

    // Plane B SOC data-perimeter confirmation guard
    if (suite.containsSocPrompt) {
      const modelsToInspect = [
        ...targetModels,
        ...(judgeModelId ? [judgeModelId] : []),
      ];
      const externalEgressModels = Array.from(
        new Set(
          modelsToInspect.filter((id) => {
            const entry = activeById.get(id);
            return (entry?.egressBoundary ?? 'in_perimeter_gcp') !== 'in_perimeter_gcp';
          }),
        ),
      );
      const confirmed = Boolean(input.acknowledgeExternalEgress || input.confirmExternalEgress);
      if (externalEgressModels.length > 0 && !confirmed) {
        return reply.code(400).send({
          error: `Suite '${suite.name}' contains Plane B SOC prompts. Confirm external egress (acknowledgeExternalEgress: true) before running models outside Google Cloud perimeter: ${externalEgressModels.join(', ')}.`,
          code: 'EXTERNAL_EGRESS_CONFIRMATION_REQUIRED',
          externalModels: externalEgressModels,
        });
      }
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin@local');
    const buId =
      access.authUser?.role === 'bu_admin'
        ? access.authUser.buId
        : (suite.sourceBuId ?? null);

    const createdRun = await services.repo.createEvalRun({
      suiteId: suite.suiteId,
      targetModels,
      judgeModelId,
      judgeMode,
      maxTurns: input.maxTurns,
      maxBudgetUsd,
      createdBy: actorEmail,
      buId,
    });

    await recordAdminAudit(services, req, {
      action: 'eval.run.created',
      targetType: 'eval_run',
      targetId: createdRun.runId,
      buId: createdRun.buId,
      summary: `Launched coding model evaluation '${suite.name}' (${targetModels.length} models x ${suite.cases.length} tasks, judge=${judgeMode}, cap=$${maxBudgetUsd.toFixed(2)})`,
      after: {
        runId: createdRun.runId,
        suiteId: suite.suiteId,
        targetModels,
        judgeMode,
        judgeModelId,
        maxTurns: input.maxTurns,
        maxBudgetUsd,
        totalTrials: createdRun.totalTrials,
        containsSocPrompt: suite.containsSocPrompt,
      },
    });

    const detail = await buildEvalRunDetail(services, createdRun.runId, { includeTurns: true });
    return reply.code(201).send(detail ?? createdRun);
  });

  // 6c. Get Evaluation Run Detail (leaderboard, verdict, cases, trials, turns)
  app.get<{ Params: { runId: string } }>('/api/v1/evals/runs/:runId', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/runs/:runId');
    if (!access) return;

    const run = await services.repo.getEvalRun(req.params.runId);
    if (!run) {
      return reply.code(404).send({
        error: `Evaluation run '${req.params.runId}' not found`,
        code: 'EVAL_RUN_NOT_FOUND',
      });
    }
    const suite = await services.repo.getEvalSuite(run.suiteId);
    if (!canViewRun(run, suite, access.authUser)) {
      return reply.code(403).send({
        error: 'You do not have permission to view this evaluation run.',
        code: 'FORBIDDEN',
      });
    }

    const detail = await buildEvalRunDetail(services, run.runId, { includeTurns: true });
    if (!detail) {
      return reply.code(404).send({
        error: `Evaluation run '${req.params.runId}' not found`,
        code: 'EVAL_RUN_NOT_FOUND',
      });
    }
    return detail;
  });

  // 6d. Cloud Run-Safe Incremental Step Execution (<= 18s soft deadline)
  app.post<{ Params: { runId: string } }>(
    '/api/v1/evals/runs/:runId/step',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'POST /api/v1/evals/runs/:runId/step',
      );
      if (!access) return;

      const stepOpts = parseOrReply(StepRunInputSchema, req.body ?? {}, reply);
      if (!stepOpts) return;

      const run = await services.repo.getEvalRun(req.params.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId);
      if (!canViewRun(run, suite, access.authUser)) {
        return reply.code(403).send({
          error: 'You do not have permission to advance this evaluation run.',
          code: 'FORBIDDEN',
        });
      }

      const callerUser = await resolveEvalCallerUser(services, req);
      try {
        const result = await executeEvalRunStep(services, run.runId, callerUser, {
          softDeadlineMs: stepOpts.softDeadlineMs,
          maxTrialsPerStep: stepOpts.maxTrialsPerStep,
        });
        if (!result) {
          return reply.code(404).send({
            error: `Evaluation run '${req.params.runId}' not found`,
            code: 'EVAL_RUN_NOT_FOUND',
          });
        }
        return result;
      } catch (err) {
        if (err instanceof EvalGatewayNotConfiguredError) {
          return reply.code(503).send({
            code: err.code,
            error: err.message,
          });
        }
        throw err;
      }
    },
  );

  // 6e. Cancel Evaluation Run & Skip Remaining Pending Trials
  app.post<{ Params: { runId: string } }>(
    '/api/v1/evals/runs/:runId/cancel',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'POST /api/v1/evals/runs/:runId/cancel',
      );
      if (!access) return;

      const input = parseOrReply(CancelRunInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const run = await services.repo.getEvalRun(req.params.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId);
      if (!canCancelRun(run, suite, access.authUser)) {
        return reply.code(403).send({
          error: 'You do not have permission to cancel this evaluation run.',
          code: 'FORBIDDEN',
        });
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin@local');
      const reason = input.reason?.trim() || `Canceled by ${actorEmail}`;
      await services.repo.cancelEvalRun(run.runId, reason);

      await recordAdminAudit(services, req, {
        action: 'eval.run.canceled',
        targetType: 'eval_run',
        targetId: run.runId,
        buId: run.buId,
        summary: `Canceled evaluation run '${run.runId}' (${reason})`,
        after: { runId: run.runId, status: 'canceled', reason },
      });

      const detail = await buildEvalRunDetail(services, run.runId, { includeTurns: true });
      return {
        run: detail,
        hasMore: false,
      };
    },
  );
}
