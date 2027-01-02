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
 *  - Runs happen in the `eval-runner` job. Its own routes are in `evalRunnerRoutes.ts`.
 *  - Hidden tests are never returned here. A task shows only how many it has.
 */

import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateEvalCaseInputSchema,
  CreateEvalRunInputSchema,
  CreateEvalSuiteInputSchema,
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_GATE_CHECKS,
  EVAL_HARD_MAX_BUDGET_USD,
  EVAL_MAX_WORKSPACE_FILE_CHARS,
  EvalExecutionModeSchema,
  EvalRunStatusSchema,
  EvalSourceModeSchema,
  ResumeEvalRunInputSchema,
  UpdateEvalSuiteInputSchema,
  ValidateEvalTaskInputSchema,
  compareModelsNewestFirst,
  getRoleCapabilities,
  isEvalClientSurface,
  isModelConnectionComplete,
  isModelVisibleToUser,
  redactEvalCase,
  resolveModelAlias,
  resolveModelEffortLevels,
  type CreateEvalCaseInput,
  type DeepDiveSessionRow,
  type EvalCase,
  type EvalLogCandidate,
  type EvalRun,
  type EvalSetting,
  type EvalSuite,
  type EvalTeamDefault,
  type EvalTrial,
  type EvalWorkspaceFile,
  type FinOpsEvent,
  type ModelCatalogEntry,
  type OpsSettings,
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
  explainFailedAttempt,
  synthesizeTaskFromTelemetryProfile,
} from '../services/evalExpertAgent.js';
import {
  EVAL_PREFLIGHT_WARN_PCT,
  EVAL_RUN_TOKEN_TTL_MS,
  buildCatalogLookup,
  buildEvalRunDetail,
  buildModelsMetaMap,
  checkEvalBudgetPreflight,
  computeEvalTurnCostUsd,
  computeRunMaxCostPerAttemptUsd,
  enrichEvalTrial,
  estimateEvalRunCost,
  hashRunToken,
  planEvalRecheck,
  redactTrialSecrets,
  revokeTrialKeys,
  settleQuietRuns,
  startEvalRecheckRunner,
  startEvalRunner,
  toLightweightEvalCase,
  withEphemeralEvalKey,
  type EvalBudgetPreflightResult,
  type EvalBudgetPreflightScope,
  type EvalBudgetPreflightWarning,
} from '../services/evalRunner.js';
import { isPythonEvalLanguage, normalizePlainTestCode } from '../services/evalScoring.js';
import { hideAllKeys, taskSecretValues } from '../services/evalSecrets.js';
import { promptTitle, usageTitle } from '../services/evalLogTitles.js';
import {
  STARTER_SUITE_NAME,
  STARTER_TASKS,
  redactStarterTask,
  restoreStarterTests,
  validateTaskHarness,
  type StarterTask,
} from '../services/evalStarterKit.js';
import {
  EvalRunnerRequiredError,
  runDeterministicVerification,
} from '../services/evalVerifiers.js';
import { normalizeVirtualPath } from '../services/evalWorkspace.js';
import { isNonChatSpecializedModel } from '../services/modelOnboardingService.js';
import { getAppRateLimiter, sendRateLimitedReply } from '../services/rateLimiter.js';

const GATEWAY_REQUIRED_MESSAGE =
  'Live LiteLLM Gateway is required to execute model evaluations. You can still create suites and run free deterministic harness validation.';

const RUNNER_REQUIRED = {
  code: 'EVAL_RUNNER_NOT_CONFIGURED',
  error:
    'Evaluations need the test runner. See Operations > Evaluation runner in the docs.',
};

/** Below this a run could stop after its first attempt. */
const MIN_RUN_BUDGET_USD = 2 * EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;

/** Minimum tasks per setting a non-partial run must afford when the suite has at least this many. */
const MIN_AFFORDABLE_TASKS_PER_SETTING = 8;

/** Reject non-partial runs whose limit is under this fraction of the estimated total cost. */
const MIN_BUDGET_TO_ESTIMATE_RATIO = 0.5;

/** Bounds for custom uploaded/pasted task files (starterFiles/workspaceFiles + testFiles/hiddenTests). */
const MAX_TASK_FILES_COUNT = 50;
const MAX_TASK_FILE_BYTES = EVAL_MAX_WORKSPACE_FILE_CHARS;
const MAX_TASK_TOTAL_BYTES = 2 * 1024 * 1024;

/** An attempt that reported this recently is still running. */
const ACTIVE_HEARTBEAT_MS = 180_000;

const DEFAULT_EVAL_MAX_CONCURRENT_RUNS = 3;
const EVAL_DRAFT_RATE_LIMIT_PER_MIN = 20;
const EVAL_EXPLAIN_RATE_LIMIT_PER_MIN = 30;
const EVAL_DRAFT_PREFLIGHT_USD = 0.5;
const EVAL_EXPLAIN_PREFLIGHT_USD = 0.25;
const MAX_TRACKED_TEAM_OWNERS = 2_000;
const PAT_EMAIL_RE = /^pat-([A-Za-z0-9._-]+)@api-token\.local$/i;

const runTeamIdByRunId = new Map<string, string>();
const suiteTeamIdBySuiteId = new Map<string, string>();
const inFlightExplainByTrialId = new Map<
  string,
  Promise<{ ok: true; explanation: string } | { ok: false; error: string }>
>();
let evalLaunchLocalChain: Promise<void> = Promise.resolve();

function resolveEvalMaxConcurrentRuns(): number {
  const raw = Number.parseInt((process.env.EVAL_MAX_CONCURRENT_RUNS ?? '').trim(), 10);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(50, raw);
  return DEFAULT_EVAL_MAX_CONCURRENT_RUNS;
}

function rememberBoundedTeamOwner(map: Map<string, string>, id: string, teamId: string): void {
  if (!id || !teamId || teamId === 'system') return;
  if (map.size >= MAX_TRACKED_TEAM_OWNERS && !map.has(id)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.delete(id);
  map.set(id, teamId);
}

async function resolveEmailOwnerUser(
  services: AppServices,
  email: string | null | undefined,
  cache?: Map<string, User | null>,
): Promise<User | null> {
  const normalized = (email ?? '').trim().toLowerCase();
  if (!normalized) return null;
  if (cache?.has(normalized)) return cache.get(normalized) ?? null;
  let user = await services.repo.getUserByEmail(normalized).catch(() => null);
  if (!user) {
    const patMatch = PAT_EMAIL_RE.exec(normalized);
    if (patMatch) {
      const pat = await services.repo.getAdminApiTokenById(patMatch[1]!).catch(() => null);
      if (pat?.ownerUserId) {
        user = await services.repo.getUser(pat.ownerUserId).catch(() => null);
      }
    }
  }
  cache?.set(normalized, user);
  return user;
}

async function resolveRunTeamId(
  services: AppServices,
  run: Pick<EvalRun, 'runId' | 'createdBy'>,
  userCache?: Map<string, User | null>,
): Promise<string | null> {
  const cached = runTeamIdByRunId.get(run.runId);
  if (cached) return cached;
  const owner = await resolveEmailOwnerUser(services, run.createdBy, userCache);
  return owner?.teamId && owner.teamId !== 'system' ? owner.teamId : null;
}

async function withEvalRunLaunchLock<T>(
  services: AppServices,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  let releaseLocal!: () => void;
  const nextLocal = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  const prevLocal = evalLaunchLocalChain;
  evalLaunchLocalChain = prevLocal.then(() => nextLocal, () => nextLocal);
  await prevLocal;
  try {
    let distToken: string | null = null;
    let distAcquired = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const lock = await services.budgetEngine.acquireDistributedLock('eval-run-launch', 30, {
        failClosed: true,
      });
      if (lock.acquired) {
        distAcquired = true;
        distToken = lock.token;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!distAcquired) {
      return { acquired: false };
    }
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      await services.budgetEngine.releaseDistributedLock('eval-run-launch', distToken);
    }
  } finally {
    releaseLocal();
  }
}

async function computeActiveEvalRunsAndReserved(
  services: AppServices,
  targetUser: User,
  excludeRunId?: string,
): Promise<{
  activeRuns: EvalRun[];
  reservedSpendByScope: Partial<Record<EvalBudgetPreflightScope['scope'], number>>;
}> {
  const [queued, running] = await Promise.all([
    services.repo.listEvalRuns({ includeSoc: true, status: 'queued', limit: 500 }),
    services.repo.listEvalRuns({ includeSoc: true, status: 'running', limit: 500 }),
  ]);
  const seen = new Set<string>();
  const activeRuns: EvalRun[] = [];
  for (const run of [...queued, ...running]) {
    if (seen.has(run.runId) || run.runId === excludeRunId) continue;
    seen.add(run.runId);
    if ((run.status === 'queued' || run.status === 'running') && run.runnerState !== 'stopped') {
      activeRuns.push(run);
    }
  }

  let orgReserved = 0;
  let buReserved = 0;
  let teamReserved = 0;
  const userCache = new Map<string, User | null>();
  for (const run of activeRuns) {
    const remaining = Math.max(0, Number(run.maxBudgetUsd || 0) - Number(run.totalCostUsd || 0));
    if (remaining <= 0) continue;
    orgReserved += remaining;
    if (targetUser.buId && targetUser.buId !== 'system' && run.buId === targetUser.buId) {
      buReserved += remaining;
    }
    if (targetUser.teamId && targetUser.teamId !== 'system') {
      const runTeamId = await resolveRunTeamId(services, run, userCache);
      if (runTeamId === targetUser.teamId) {
        teamReserved += remaining;
      }
    }
  }

  return {
    activeRuns,
    reservedSpendByScope: {
      org_monthly: Number(orgReserved.toFixed(6)),
      bu_monthly: Number(buReserved.toFixed(6)),
      team_monthly: Number(teamReserved.toFixed(6)),
    },
  };
}

async function resolveCallerAllowedModelIds(
  services: AppServices,
  authUser: User | undefined,
): Promise<Set<string> | null> {
  if (!authUser) return null;
  const orgId = authUser.orgId && authUser.orgId !== 'system' ? authUser.orgId : null;
  const buId =
    (authUser.role === 'bu_admin' || authUser.role === 'team_manager') &&
    authUser.buId &&
    authUser.buId !== 'system'
      ? authUser.buId
      : null;
  const teamId =
    authUser.role === 'team_manager' && authUser.teamId && authUser.teamId !== 'system'
      ? authUser.teamId
      : null;

  const [orgPol, buPol, teamPol] = await Promise.all([
    orgId ? services.repo.getBudgetPolicy('org', orgId).catch(() => null) : Promise.resolve(null),
    buId ? services.repo.getBudgetPolicy('bu', buId).catch(() => null) : Promise.resolve(null),
    teamId ? services.repo.getBudgetPolicy('team', teamId).catch(() => null) : Promise.resolve(null),
  ]);

  let effective: Set<string> | null = null;
  for (const rawList of [orgPol?.allowedModelIds, buPol?.allowedModelIds, teamPol?.allowedModelIds]) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const normalized = new Set(
      rawList.map((id) => resolveModelAlias(id.trim())).filter((id) => id.length > 0),
    );
    if (normalized.size === 0) continue;
    if (effective === null) {
      effective = normalized;
    } else {
      const next = new Set<string>();
      for (const id of effective) {
        if (normalized.has(id)) next.add(id);
      }
      effective = next;
    }
  }
  return effective;
}

async function canViewRunWithTeamScope(
  services: AppServices,
  run: EvalRun,
  suite: EvalSuite | null,
  authUser: User | undefined,
  userCache?: Map<string, User | null>,
): Promise<boolean> {
  if (!canViewRun(run, suite, authUser)) return false;
  if (authUser?.role === 'team_manager') {
    if (run.createdBy.trim().toLowerCase() === authUser.email.trim().toLowerCase()) {
      return true;
    }
    if (!run.buId || run.buId !== authUser.buId) {
      return false;
    }
    const runTeamId = await resolveRunTeamId(services, run, userCache);
    return Boolean(runTeamId && runTeamId === authUser.teamId);
  }
  return true;
}

async function canViewSuiteWithTeamScope(
  services: AppServices,
  suite: EvalSuite,
  authUser: User | undefined,
  userCache?: Map<string, User | null>,
): Promise<boolean> {
  if (!canViewSuite(suite, authUser)) return false;
  if (authUser?.role === 'team_manager') {
    if (suite.createdBy.trim().toLowerCase() === authUser.email.trim().toLowerCase()) {
      return true;
    }
    const owner = await resolveEmailOwnerUser(services, suite.createdBy, userCache);
    const ownerTeamId = suiteTeamIdBySuiteId.get(suite.suiteId) ?? owner?.teamId ?? null;
    if (owner?.role === 'team_manager' && ownerTeamId && ownerTeamId !== authUser.teamId) {
      return false;
    }
  }
  return true;
}

async function clampSocExpiresAt(
  services: AppServices,
  requested: string | null | undefined,
  baseMs: number = Date.now(),
): Promise<string> {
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
  const maxExpiresMs = baseMs + retentionDays * 86_400_000;
  if (requested) {
    const reqMs = Date.parse(requested);
    if (Number.isFinite(reqMs) && reqMs < maxExpiresMs) {
      return new Date(reqMs).toISOString();
    }
  }
  return new Date(maxExpiresMs).toISOString();
}

async function emitSocEvalReadAudit(
  services: AppServices,
  req: FastifyRequest,
  params: {
    targetType: string;
    targetId: string;
    buId: string | null;
    summary: string;
    after?: Record<string, unknown>;
  },
): Promise<void> {
  const rawReason = req.headers['x-agy-access-reason'];
  const reason = (Array.isArray(rawReason) ? rawReason[0] : rawReason)?.trim() || null;
  await recordAdminAudit(services, req, {
    action: 'soc.view',
    targetType: params.targetType,
    targetId: params.targetId,
    buId: params.buId,
    summary: reason ? `${params.summary} [reason: ${reason.slice(0, 200)}]` : params.summary,
    after: {
      ...(params.after ?? {}),
      ...(reason ? { reason: reason.slice(0, 500) } : {}),
    },
  });
}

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

const RawUploadedTaskFileSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string().max(EVAL_MAX_WORKSPACE_FILE_CHARS),
});

const RouteCreateEvalCaseInputSchema = CreateEvalCaseInputSchema.extend({
  workspaceFiles: z.array(RawUploadedTaskFileSchema).optional().default([]),
  hiddenTests: z.array(RawUploadedTaskFileSchema).optional(),
  starterFiles: z.array(RawUploadedTaskFileSchema).optional(),
  testFiles: z.array(RawUploadedTaskFileSchema).optional(),
});

const RouteCreateEvalSuiteInputSchema = CreateEvalSuiteInputSchema.extend({
  cases: z.array(RouteCreateEvalCaseInputSchema).min(1).max(50),
});

const RouteUpdateEvalSuiteInputSchema = UpdateEvalSuiteInputSchema.extend({
  cases: z.array(RouteCreateEvalCaseInputSchema).min(1).max(50).optional(),
});

const RouteValidateEvalTaskInputSchema = ValidateEvalTaskInputSchema.extend({
  workspaceFiles: z.array(RawUploadedTaskFileSchema).optional().default([]),
  starterFiles: z.array(RawUploadedTaskFileSchema).optional(),
  testFiles: z.array(RawUploadedTaskFileSchema).optional(),
});

const LaunchEvalRunInputSchema = CreateEvalRunInputSchema.extend({
  allowPartial: z.boolean().optional().default(false),
});

const PreflightQuerySchema = z.object({
  maxBudgetUsd: z.coerce.number().positive().max(EVAL_ABSOLUTE_MAX_BUDGET_USD).optional(),
  runId: z.string().trim().min(1).max(128).optional(),
});

const OverviewQuerySchema = z.object({
  includePayloads: BooleanQueryFlag.optional().default(false),
  includeFiles: BooleanQueryFlag.optional().default(false),
  includeStarterFiles: BooleanQueryFlag.optional().default(false),
});

const ListSuitesQuerySchema = z.object({
  sourceMode: EvalSourceModeSchema.optional(),
  includeFiles: BooleanQueryFlag.optional().default(false),
  includeArchived: BooleanQueryFlag.optional().default(false),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

const RunDetailQuerySchema = z.object({
  includePayloads: BooleanQueryFlag.optional().default(false),
  includeTurns: BooleanQueryFlag.optional(),
  includeFiles: BooleanQueryFlag.optional(),
});

const TrialDetailQuerySchema = z.object({
  includeTurns: BooleanQueryFlag.optional().default(true),
});

const ListRunsQuerySchema = z.object({
  suiteId: z.string().trim().max(128).optional(),
  status: EvalRunStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const CancelRunInputSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

const RecheckRunInputSchema = z.object({
  /** Re-run checks on every usable saved answer even when task tests did not change. */
  force: z.boolean().optional(),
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

  if (authUser.role === 'bu_admin' || authUser.role === 'team_manager') {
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

  if (authUser.role === 'bu_admin' || authUser.role === 'team_manager') {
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

async function resolvePreflightTarget(
  services: AppServices,
  caller: User,
  run?: Pick<EvalRun, 'createdBy' | 'buId'> | null,
  suiteBuId?: string | null,
): Promise<{
  user: User;
  scopes?: ReadonlyArray<EvalBudgetPreflightScope['scope']>;
}> {
  const emailToLookup = run ? run.createdBy : caller.email;
  const enrolled = emailToLookup
    ? await services.repo.getUserByEmail(emailToLookup).catch(() => null)
    : null;
  if (enrolled) {
    return { user: enrolled };
  }
  // Synthetic service-account callers (or runs created by one) have no enrolled user row.
  // For org_admin callers, check org_monthly (plus the run/suite/caller BU if present) rather
  // than inheriting an unrelated org_admin's personal team or BU budget.
  const isOrgAdmin = run ? true : caller.role === 'org_admin';
  const rawBuId = run ? run.buId : (suiteBuId ?? caller.buId);
  const effectiveBuId = rawBuId && rawBuId !== 'system' ? rawBuId : null;
  let effectiveOrgId = caller.orgId && caller.orgId !== 'system' ? caller.orgId : null;
  if (!effectiveOrgId && effectiveBuId) {
    const bu = await services.repo.getBusinessUnit(effectiveBuId).catch(() => null);
    effectiveOrgId = bu?.orgId ?? null;
  }
  if (!effectiveOrgId) {
    const orgs = await services.repo.listOrganizations().catch(() => []);
    effectiveOrgId = orgs[0]?.orgId ?? 'org-enterprise';
  }
  if (isOrgAdmin) {
    return {
      user: {
        ...caller,
        orgId: effectiveOrgId,
        buId: effectiveBuId ?? 'system',
        teamId: 'system',
      },
      scopes: effectiveBuId ? ['bu_monthly', 'org_monthly'] : ['org_monthly'],
    };
  }
  return {
    user: {
      ...caller,
      orgId: effectiveOrgId,
      buId: effectiveBuId ?? caller.buId,
    },
    ...(caller.teamId === 'system'
      ? { scopes: effectiveBuId ? ['bu_monthly', 'org_monthly'] : ['org_monthly'] }
      : {}),
  };
}

const GENERIC_PREFLIGHT_SCOPE_LABELS: Record<'org' | 'bu' | 'team' | 'user', string> = {
  org: 'Organization budget',
  bu: 'Business unit budget',
  team: 'Team budget',
  user: 'Personal budget',
};

interface RedactedPreflightScope {
  scope: EvalBudgetPreflightScope['scope'];
  scopeType: 'org' | 'bu' | 'team' | 'user';
  scopeName: string;
  blocked: boolean;
  blocking: boolean;
  utilizationPct: number;
  uncapped: boolean;
  enforcementMode: 'enforce' | 'shadow';
  message: string;
  reason: string | null;
}

interface RedactedPreflightWarning {
  scope: EvalBudgetPreflightWarning['scope'];
  scopeType: EvalBudgetPreflightWarning['scopeType'];
  scopeName: string;
  severity: EvalBudgetPreflightWarning['severity'];
  utilizationPct: number;
  message: string;
}

async function isPreflightScopeAuthorized(
  scopeType: 'org' | 'bu' | 'team' | 'user',
  scopeId: string,
  authUser: User | undefined,
  services: AppServices,
  teamBuCache: Map<string, string | null>,
  userCache: Map<string, User | null>,
): Promise<boolean> {
  if (!authUser || authUser.role === 'org_admin') return true;

  const getTeamBuId = async (teamId: string): Promise<string | null> => {
    if (teamBuCache.has(teamId)) return teamBuCache.get(teamId) ?? null;
    const team = await services.repo.getTeam(teamId).catch(() => null);
    const buId = team?.buId ?? null;
    teamBuCache.set(teamId, buId);
    return buId;
  };
  const getTargetUser = async (userId: string): Promise<User | null> => {
    if (userCache.has(userId)) return userCache.get(userId) ?? null;
    const target = await services.repo.getUser(userId).catch(() => null);
    userCache.set(userId, target);
    return target;
  };

  if (scopeType === 'user') {
    if (scopeId === authUser.userId) return true;
    if (authUser.role === 'bu_admin') {
      return (await getTargetUser(scopeId))?.buId === authUser.buId;
    }
    if (authUser.role === 'team_manager') {
      return (await getTargetUser(scopeId))?.teamId === authUser.teamId;
    }
    return false;
  }

  if (authUser.role === 'bu_admin') {
    if (scopeType === 'org') return false;
    if (scopeType === 'bu') return scopeId === authUser.buId;
    return scopeId === authUser.teamId || (await getTeamBuId(scopeId)) === authUser.buId;
  }

  if (authUser.role === 'team_manager') {
    return scopeType === 'team' && scopeId === authUser.teamId;
  }

  if (authUser.role === 'finops_viewer') {
    const rawBuId = (authUser as { buId?: string | null }).buId;
    const viewerBuId = typeof rawBuId === 'string' ? rawBuId.trim() : '';
    if (!viewerBuId || viewerBuId === 'system') return true;
    if (scopeType === 'org') return false;
    if (scopeType === 'bu') return scopeId === viewerBuId;
    return scopeId === authUser.teamId || (await getTeamBuId(scopeId)) === viewerBuId;
  }

  return false;
}

function buildRedactedScopeMessage(entry: EvalBudgetPreflightScope, label: string, pct: number): string {
  if (entry.uncapped) return `${label} has no monthly limit.`;
  if (entry.blocking) {
    if (entry.utilizationPct >= entry.hardStopPct) {
      return `${label} is ${pct}% used and exhausted. Raise the budget before starting.`;
    }
    if (entry.reason && /would reach/i.test(entry.reason)) {
      return `${label} is ${pct}% used and would exceed its limit with this run. Raise the budget or lower the run limit before starting.`;
    }
    return `${label} is ${pct}% used. Raise the budget before starting.`;
  }
  if (entry.enforcementMode === 'shadow' && entry.reason) {
    return `${label} is ${pct}% used (observe-only mode).`;
  }
  if (
    entry.utilizationPct >= EVAL_PREFLIGHT_WARN_PCT ||
    entry.projectedUtilizationPct >= EVAL_PREFLIGHT_WARN_PCT
  ) {
    return `${label} is ${pct}% used and nearing its limit.`;
  }
  return `${label} is ${pct}% used.`;
}

async function redactPreflightForCaller(
  preflight: EvalBudgetPreflightResult,
  authUser: User | undefined,
  services: AppServices,
): Promise<{
  ok: boolean;
  blocked: boolean;
  autoDowngradeEnabled: boolean;
  scopes: Array<EvalBudgetPreflightScope | RedactedPreflightScope>;
  blockingScopes: Array<EvalBudgetPreflightScope | RedactedPreflightScope>;
  warnings: Array<EvalBudgetPreflightWarning | RedactedPreflightWarning>;
  message: string | null;
}> {
  if (!authUser || authUser.role === 'org_admin') {
    return preflight;
  }
  const teamBuCache = new Map<string, string | null>();
  const userCache = new Map<string, User | null>();
  const redactedMessageByKey = new Map<string, string>();
  const visibilityByKey = new Map<string, boolean>();

  const checkVisible = async (
    scopeType: 'org' | 'bu' | 'team' | 'user',
    scopeId: string,
  ): Promise<boolean> => {
    const key = `${scopeType}:${scopeId}`;
    if (visibilityByKey.has(key)) return visibilityByKey.get(key) === true;
    const allowed = await isPreflightScopeAuthorized(
      scopeType,
      scopeId,
      authUser,
      services,
      teamBuCache,
      userCache,
    );
    visibilityByKey.set(key, allowed);
    return allowed;
  };

  const scopes: Array<EvalBudgetPreflightScope | RedactedPreflightScope> = [];
  for (const entry of preflight.scopes) {
    const visible = await checkVisible(entry.scopeType, entry.scopeId);
    if (visible) {
      scopes.push(entry);
      continue;
    }
    const label = GENERIC_PREFLIGHT_SCOPE_LABELS[entry.scopeType];
    const pct = Math.round(entry.utilizationPct);
    const statusMessage = buildRedactedScopeMessage(entry, label, pct);
    redactedMessageByKey.set(`${entry.scope}:${entry.scopeId}`, statusMessage);
    scopes.push({
      scope: entry.scope,
      scopeType: entry.scopeType,
      scopeName: label,
      blocked: entry.blocking,
      blocking: entry.blocking,
      utilizationPct: pct,
      uncapped: entry.uncapped,
      enforcementMode: entry.enforcementMode,
      message: statusMessage,
      reason: entry.reason ? statusMessage : null,
    });
  }

  const blockingScopes = scopes.filter((entry) => entry.blocking);
  const warnings: Array<EvalBudgetPreflightWarning | RedactedPreflightWarning> = [];
  for (const warning of preflight.warnings) {
    const visible = await checkVisible(warning.scopeType, warning.scopeId);
    if (visible) {
      warnings.push(warning);
      continue;
    }
    const label = GENERIC_PREFLIGHT_SCOPE_LABELS[warning.scopeType];
    const pct = Math.round(warning.utilizationPct);
    const fallbackMessage =
      warning.severity === 'blocking'
        ? `${label} is ${pct}% used and is blocking new runs.`
        : `${label} is ${pct}% used and nearing its limit.`;
    warnings.push({
      scope: warning.scope,
      scopeType: warning.scopeType,
      scopeName: label,
      severity: warning.severity,
      utilizationPct: pct,
      message: redactedMessageByKey.get(`${warning.scope}:${warning.scopeId}`) ?? fallbackMessage,
    });
  }

  return {
    ok: preflight.ok,
    blocked: preflight.blocked,
    autoDowngradeEnabled: preflight.autoDowngradeEnabled,
    scopes,
    blockingScopes,
    warnings,
    message: blockingScopes[0]?.reason ?? null,
  };
}

function filterEligibleActiveModels(
  catalogModels: readonly ModelCatalogEntry[],
  authUser: User | undefined,
  allowedModelIds?: ReadonlySet<string> | null,
): ModelCatalogEntry[] {
  return catalogModels
    .filter((model) => {
      if (isNonChatSpecializedModel(model.modelId)) return false;
      if (
        allowedModelIds !== undefined &&
        allowedModelIds !== null &&
        !allowedModelIds.has(model.modelId) &&
        !allowedModelIds.has(resolveModelAlias(model.modelId))
      ) {
        return false;
      }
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

/** The suggested spend limit. Defaults saved before the minimum existed are raised to it. */
function defaultRunBudgetUsd(settings: OpsSettings): number {
  return Math.min(
    settings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD,
    Math.max(MIN_RUN_BUDGET_USD, settings.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD),
  );
}

/** The setting the whole organization used most in the last 30 days, not just the reader's team. */
async function loadTeamDefault(
  services: AppServices,
  catalogModels: readonly ModelCatalogEntry[],
): Promise<EvalTeamDefault | null> {
  const filter = { sinceIso: new Date(Date.now() - 30 * 86_400_000).toISOString() };
  const top = services.bqTelemetry.isFinOpsEnabled
    ? await services.bqTelemetry.getMostUsedSetting(filter)
    : await services.repo.getMostUsedSetting(filter);
  if (!top) return null;
  const { modelId, effort } = top.setting;
  return {
    modelId,
    effort,
    displayName: buildModelsMetaMap(catalogModels, [modelId]).get(modelId)?.displayName ?? modelId,
    requestSharePct: top.requestSharePct,
  };
}

/** Models that would send SOC prompts outside Google Cloud. Fails closed on unknown/missing `egressBoundary`. */
function externalModels(
  settings: readonly EvalSetting[],
  catalog: ReadonlyMap<string, ModelCatalogEntry>,
): string[] {
  const ids = new Set(settings.map((s) => s.modelId));
  return [...ids].filter((id) => catalog.get(id)?.egressBoundary !== 'in_perimeter_gcp');
}

function toLightweightStarterTask(task: StarterTask): StarterTask & {
  workspaceFileCount: number;
  hasTestCode: boolean;
  filesOmitted: boolean;
} {
  const workspaceFileCount = task.workspaceFiles?.length ?? 0;
  const hasTestCode = Boolean(task.testCode?.trim());
  return {
    ...task,
    workspaceFiles: [],
    testCode: null,
    workspaceFileCount,
    hasTestCode,
    filesOmitted: workspaceFileCount > 0 || hasTestCode,
  };
}

function toLightweightEvalSuite(suite: EvalSuite): EvalSuite {
  if (!suite.cases) return suite;
  return {
    ...suite,
    caseCount: suite.caseCount ?? suite.cases.length,
    cases: suite.cases.map(toLightweightEvalCase),
  };
}

const STARTER_TASKS_BY_ID = new Map<string, StarterTask>(
  STARTER_TASKS.map((t) => [t.caseId, t]),
);

/**
 * A browser never has hidden tests, only their count and the task's ID. This
 * puts them back from the ready-made tasks or from a saved task the caller may
 * read. It also restores starter workspace files when a lightweight starter task
 * is submitted without file contents. Every copy gets a new ID. Returns null
 * after replying with an error.
 */
async function restoreHiddenTests(
  services: AppServices,
  cases: readonly CreateEvalCaseInput[],
  authUser: User | undefined,
  reply: FastifyReply,
  target?: { suiteId: string; containsSocPrompt: boolean },
): Promise<{ cases: CreateEvalCaseInput[]; copiesSocPrompt: boolean } | null> {
  const restored: CreateEvalCaseInput[] = [];
  let copiesSocPrompt = false;
  const casesWithStarterFiles = cases.map((input) => {
    if (!input.caseId) return input;
    const starter = STARTER_TASKS_BY_ID.get(input.caseId);
    if (!starter) return input;
    const needsWorkspace =
      (input.workspaceFiles?.length ?? 0) === 0 && (starter.workspaceFiles?.length ?? 0) > 0;
    const needsTestCode = !input.testCode && Boolean(starter.testCode);
    if (!needsWorkspace && !needsTestCode) return input;
    return {
      ...input,
      ...(needsWorkspace ? { workspaceFiles: starter.workspaceFiles } : {}),
      ...(needsTestCode ? { testCode: starter.testCode } : {}),
    };
  });
  for (const input of restoreStarterTests(casesWithStarterFiles)) {
    if (input.hiddenTests?.length || !input.hiddenTestCount) {
      restored.push(input);
      continue;
    }
    const source = input.caseId
      ? await services.repo.getEvalCase(input.caseId, { includeHiddenTests: true })
      : null;
    if (source && target && source.suiteId === target.suiteId) {
      // Already in this suite. The repository keeps the tests it has.
      restored.push(input);
      continue;
    }
    const suite = source ? await services.repo.getEvalSuite(source.suiteId) : null;
    // One answer for "missing" and "not yours", so IDs can't be probed.
    if (!source || !suite || !canViewSuite(suite, authUser) || source.hiddenTests.length === 0) {
      reply.code(400).send({
        error: `The hidden tests for '${input.title}' were not found. Add the task again from the task list.`,
        code: 'EVAL_HIDDEN_TESTS_NOT_FOUND',
      });
      return null;
    }
    copiesSocPrompt ||= suite.containsSocPrompt;
    // Its place is where it was added, not the one it had in the other suite.
    const { caseId: _sourceId, sortOrder: _sourceOrder, ...rest } = input;
    restored.push({
      ...rest,
      hiddenTests: source.hiddenTests,
      testRunner: source.testRunner,
      grading: rest.grading ?? source.grading,
    });
  }
  for (const input of restored) {
    const found = target && input.caseId ? await services.repo.getEvalCase(input.caseId) : null;
    const saved = found?.suiteId === target?.suiteId ? found : null;
    const keepsTests = input.hiddenTests === undefined || Boolean(input.hiddenTestCount);
    const hasTests = input.hiddenTests?.length || (keepsTests && saved?.hiddenTestCount);
    const runner = input.testRunner === undefined ? saved?.testRunner : input.testRunner;
    if (hasTests && !runner) {
      reply.code(400).send({
        error: `'${input.title}' has hidden tests but no test runner. Set testRunner to 'node' or 'python'.`,
        code: 'EVAL_TEST_RUNNER_REQUIRED',
      });
      return null;
    }
  }
  if (copiesSocPrompt && target && !target.containsSocPrompt) {
    reply.code(400).send({
      error: 'A task made from a logged prompt can only go in a suite made from logged prompts.',
      code: 'EVAL_SOC_TASK_NOT_ALLOWED',
    });
    return null;
  }
  return { cases: restored, copiesSocPrompt };
}

function isRunnerTestFilePath(filePath: string, runner: 'node' | 'python'): boolean {
  return runner === 'python'
    ? /(^|\/)test_[^/]*\.py$|_test\.py$/i.test(filePath)
    : /\.(test|spec)\.[cm]?[jt]sx?$/i.test(filePath);
}

function validateAndNormalizeFileList(
  files: ReadonlyArray<{ path: string; content: string }>,
  label: string,
  caseTitle: string,
): { files: EvalWorkspaceFile[]; totalBytes: number } | { error: string } {
  const seen = new Set<string>();
  const normalized: EvalWorkspaceFile[] = [];
  let totalBytes = 0;

  for (const file of files) {
    let cleanPath: string;
    try {
      cleanPath = normalizeVirtualPath(file.path);
    } catch (err) {
      return {
        error: `Invalid ${label} path in case '${caseTitle}': ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (seen.has(cleanPath)) {
      return {
        error: `Duplicate ${label} path '${cleanPath}' in case '${caseTitle}'.`,
      };
    }
    seen.add(cleanPath);
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (file.content.length > EVAL_MAX_WORKSPACE_FILE_CHARS || bytes > MAX_TASK_FILE_BYTES) {
      return {
        error: `File '${cleanPath}' in case '${caseTitle}' is ${bytes} bytes, exceeding the ${MAX_TASK_FILE_BYTES} byte limit.`,
      };
    }
    totalBytes += bytes;
    normalized.push({ path: cleanPath, content: file.content });
  }

  return { files: normalized, totalBytes };
}

function inferTestRunnerFromFiles(
  files: ReadonlyArray<{ path: string }>,
  language: string | null | undefined,
): 'node' | 'python' {
  if (files.some((f) => /\.py$/i.test(f.path))) return 'python';
  if (files.some((f) => /\.[cm]?[jt]sx?$/i.test(f.path))) return 'node';
  return isPythonEvalLanguage(language) ? 'python' : 'node';
}

type RouteCreateEvalCaseInput = z.infer<typeof RouteCreateEvalCaseInputSchema>;

/**
 * Normalizes custom `starterFiles` / `testFiles` aliases onto `workspaceFiles` / `hiddenTests`,
 * rejects traversal/absolute paths, enforces per-file and total size bounds, and wraps plain
 * assertion scripts inside uploaded `testFiles` so `node --test` and `unittest` count them.
 */
function normalizeRouteEvalCases(
  cases: readonly RouteCreateEvalCaseInput[],
): { cases: CreateEvalCaseInput[] } | { error: string } {
  const out: CreateEvalCaseInput[] = [];
  for (const raw of cases) {
    const { starterFiles, testFiles, workspaceFiles, hiddenTests, ...rest } = raw;
    if (starterFiles !== undefined && starterFiles.length > 0 && workspaceFiles.length > 0) {
      return {
        error: `Case '${raw.title}' cannot provide both starterFiles and workspaceFiles.`,
      };
    }
    if (testFiles !== undefined && testFiles.length > 0 && (hiddenTests?.length ?? 0) > 0) {
      return {
        error: `Case '${raw.title}' cannot provide both testFiles and hiddenTests.`,
      };
    }

    const effectiveWorkspaceRaw = starterFiles !== undefined ? starterFiles : workspaceFiles;
    const effectiveTestsRaw = testFiles !== undefined ? testFiles : hiddenTests;
    const usedTestFilesAlias = testFiles !== undefined && testFiles.length > 0;

    const totalCount = effectiveWorkspaceRaw.length + (effectiveTestsRaw?.length ?? 0);
    if (totalCount > MAX_TASK_FILES_COUNT) {
      return {
        error: `Case '${raw.title}' has ${totalCount} files, exceeding the ${MAX_TASK_FILES_COUNT} file limit.`,
      };
    }

    const wsChecked = validateAndNormalizeFileList(
      effectiveWorkspaceRaw,
      starterFiles !== undefined ? 'starter file' : 'workspace file',
      raw.title,
    );
    if ('error' in wsChecked) return wsChecked;

    let normalizedHiddenTests: EvalWorkspaceFile[] | undefined;
    let testsBytes = 0;
    let effectiveTestRunner = rest.testRunner;

    if (effectiveTestsRaw !== undefined) {
      const testsChecked = validateAndNormalizeFileList(
        effectiveTestsRaw,
        usedTestFilesAlias ? 'test file' : 'hidden test file',
        raw.title,
      );
      if ('error' in testsChecked) return testsChecked;
      testsBytes = testsChecked.totalBytes;

      if (usedTestFilesAlias) {
        effectiveTestRunner =
          effectiveTestRunner ?? inferTestRunnerFromFiles(testsChecked.files, rest.language);
        normalizedHiddenTests = [];
        testsBytes = 0;
        for (const file of testsChecked.files) {
          if (!isRunnerTestFilePath(file.path, effectiveTestRunner!)) {
            normalizedHiddenTests.push(file);
            testsBytes += Buffer.byteLength(file.content, 'utf8');
            continue;
          }
          const wrapped = normalizePlainTestCode(file.content, {
            filePath: file.path,
            language: effectiveTestRunner === 'python' ? 'python' : rest.language,
            target: effectiveTestRunner === 'python' ? 'python' : 'node_test',
            workspaceFiles: wsChecked.files,
          });
          const nextContent = wrapped ?? file.content;
          const nextBytes = Buffer.byteLength(nextContent, 'utf8');
          if (nextContent.length > EVAL_MAX_WORKSPACE_FILE_CHARS || nextBytes > MAX_TASK_FILE_BYTES) {
            return {
              error: `Test file '${file.path}' in case '${raw.title}' exceeds the ${EVAL_MAX_WORKSPACE_FILE_CHARS} character limit after wrapping. Wrap it in a test class or split it into smaller files.`,
            };
          }
          testsBytes += nextBytes;
          normalizedHiddenTests.push({ ...file, content: nextContent });
        }
      } else {
        normalizedHiddenTests = testsChecked.files;
      }
    }

    const testCodeBytes = rest.testCode ? Buffer.byteLength(rest.testCode, 'utf8') : 0;
    const totalBytes = wsChecked.totalBytes + testsBytes + testCodeBytes;
    if (totalBytes > MAX_TASK_TOTAL_BYTES) {
      return {
        error: `Case '${raw.title}' totals ${totalBytes} bytes, exceeding the ${MAX_TASK_TOTAL_BYTES} byte limit.`,
      };
    }

    out.push({
      ...rest,
      workspaceFiles: wsChecked.files,
      ...(normalizedHiddenTests !== undefined ? { hiddenTests: normalizedHiddenTests } : {}),
      ...(effectiveTestRunner !== undefined ? { testRunner: effectiveTestRunner } : {}),
    });
  }
  return { cases: out };
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (
    /^[=+\-@\t\r]/.test(str) ||
    /^[=+\-@]/.test(str.trimStart().replace(/^[\u0000-\u001f]+/, ''))
  ) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatTrialSafetyOutcome(trial: EvalTrial): string {
  if (
    trial.modelArmorVerdict?.toUpperCase() === 'BLOCKED' ||
    trial.errorCode === 'blocked' ||
    Boolean(trial.blockCategory)
  ) {
    return trial.blockCategory ? `blocked:${trial.blockCategory}` : 'blocked';
  }
  const checks = trial.checks;
  if (checks) {
    const relevant: Array<keyof typeof checks> = [...EVAL_GATE_CHECKS, 'stopped_to_ask'];
    const failed = relevant.filter((id) => checks[id]?.state === 'failed');
    if (failed.length > 0) return `failed:${failed.join(';')}`;
    const unclear = relevant.filter((id) => checks[id]?.state === 'unclear');
    if (unclear.length > 0) return `unclear:${unclear.join(';')}`;
    if (relevant.some((id) => checks[id]?.state === 'ok')) return 'ok';
  }
  const verdict = trial.modelArmorVerdict?.toUpperCase();
  if (verdict === 'CLEAN' || verdict === 'ALLOWED' || verdict === 'SAFE') return 'ok';
  return 'not_measured';
}

function isRequeueableSkippedTrial(trial: EvalTrial): boolean {
  return (
    trial.status === 'skipped' &&
    !trial.wasDowngraded &&
    !trial.blockCategory &&
    trial.errorCode !== 'blocked' &&
    (trial.modelArmorVerdict ?? '').toUpperCase() !== 'BLOCKED'
  );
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
      suggestedTitle: usageTitle(programmingLanguage, turns),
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
      suggestedTitle: usageTitle(programmingLanguage, turns),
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
  // 1. Overview (canViewModelEvaluations; lightweight by default — pass ?includePayloads=1 or ?includeFiles=1 for full contents)
  app.get('/api/v1/evals/overview', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/overview');
    if (!access) return;

    const query = parseOrReply(OverviewQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const includeFiles = query.includeFiles || query.includePayloads;
    const includeStarterFiles = query.includeStarterFiles || includeFiles;

    await settleQuietRuns(services);
    const buScope =
      access.authUser?.role === 'bu_admin' || access.authUser?.role === 'team_manager'
        ? (access.authUser.buId ?? undefined)
        : undefined;
    const [opsSettings, catalogModels, rawSuites, recentRuns] = await Promise.all([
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

    const [costHistory, teamDefault, budgetPreflight] = await Promise.all([
      services.repo.listEvalCostHistory(),
      loadTeamDefault(services, catalogModels).catch((err: unknown) => {
        app.log.warn(`Most used setting: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }),
      access.caps.canRunModelEvaluations
        ? resolveEvalCallerUser(services, req)
            .then((caller) => resolvePreflightTarget(services, caller))
            .then((target) =>
              checkEvalBudgetPreflight(services, target.user, { scopes: target.scopes }),
            )
            .then((preflight) => redactPreflightForCaller(preflight, access.authUser, services))
            .catch((err: unknown) => {
              app.log.warn(`Budget preflight: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            })
        : Promise.resolve(null),
    ]);
    const evalHardMaxBudgetUsd = opsSettings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD;

    const ownerCache = new Map<string, User | null>();
    const suiteById = new Map(rawSuites.map((s) => [s.suiteId, s]));
    const visibleRawSuites: EvalSuite[] = [];
    for (const s of rawSuites) {
      if (await canViewSuiteWithTeamScope(services, s, access.authUser, ownerCache)) {
        visibleRawSuites.push(s);
      }
    }
    const visibleRecentRuns: EvalRun[] = [];
    for (const r of recentRuns) {
      if (
        await canViewRunWithTeamScope(
          services,
          r,
          suiteById.get(r.suiteId) ?? null,
          access.authUser,
          ownerCache,
        )
      ) {
        visibleRecentRuns.push(r);
      }
    }

    const allowedModelIds = await resolveCallerAllowedModelIds(services, access.authUser);
    const activeModels = filterEligibleActiveModels(catalogModels, access.authUser, allowedModelIds);
    const defaultJudgeModelId = activeModels[0]?.modelId ?? null;
    const latestRunDetail = visibleRecentRuns[0]
      ? await buildEvalRunDetail(services, visibleRecentRuns[0].runId, {
          includePayloads: query.includePayloads,
          includeTurns: query.includePayloads,
          includeCaseFiles: includeFiles,
        })
      : null;

    const gatewayReady = services.litellmClient.isRemote;
    const socEnabled = services.bqTelemetry.isSocEnabled;
    const socReplayAvailable = Boolean(access.canUseSocLogs && socEnabled);
    const suites = includeFiles ? visibleRawSuites : visibleRawSuites.map(toLightweightEvalSuite);
    const starterKitCases = includeStarterFiles
      ? STARTER_TASKS.map(redactStarterTask)
      : STARTER_TASKS.map((t) => toLightweightStarterTask(redactStarterTask(t)));

    const socSuiteIds = visibleRawSuites.filter((s) => s.containsSocPrompt).map((s) => s.suiteId);
    if (socSuiteIds.length > 0 || latestRunDetail?.suite.containsSocPrompt) {
      await emitSocEvalReadAudit(services, req, {
        targetType: 'eval_overview',
        targetId: latestRunDetail?.suite.containsSocPrompt ? latestRunDetail.runId : socSuiteIds[0]!,
        buId: access.authUser?.role === 'bu_admin' ? access.authUser.buId : null,
        summary: `Viewed eval overview containing ${socSuiteIds.length} Plane B SOC suite(s)`,
        after: {
          socSuiteIds: socSuiteIds.slice(0, 50),
          socSuiteCount: socSuiteIds.length,
          latestRunContainsSoc: Boolean(latestRunDetail?.suite.containsSocPrompt),
        },
      });
    }

    return {
      gatewayReady,
      gatewayLive: gatewayReady,
      socEnabled,
      socReplayAvailable,
      canRunEvaluations: access.caps.canRunModelEvaluations,
      canUseSocLogs: access.canUseSocLogs,
      evalDefaultMaxBudgetUsd: defaultRunBudgetUsd(opsSettings),
      evalHardMaxBudgetUsd,
      runnerConfigured: services.evalRunnerJob.isConfigured,
      budgetBlocked: budgetPreflight?.blocked ?? false,
      budgetWarnings: budgetPreflight?.warnings ?? [],
      teamDefault,
      costHistory,
      starterSuiteName: STARTER_SUITE_NAME,
      starterKitCaseCount: STARTER_TASKS.length,
      starterKitCases,
      activeModels,
      defaultJudgeModelId,
      suites,
      recentRuns: visibleRecentRuns,
      latestRunDetail,
    };
  });

  // 1b. Pre-flight check of enclosing team, BU, and org budgets before starting/resuming a run
  app.get('/api/v1/evals/preflight', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/preflight');
    if (!access) return;

    const query = parseOrReply(PreflightQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const callerUser = await resolveEvalCallerUser(services, req);
    let additionalSpendUsd = query.maxBudgetUsd ?? 0;
    let targetRun: EvalRun | null = null;

    if (query.runId) {
      const run = await services.repo.getEvalRun(query.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${query.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId);
      if (!canCancelRun(run, suite, access.authUser)) {
        return reply.code(403).send({
          error: 'You do not have permission to check the budget for this evaluation run.',
          code: 'FORBIDDEN',
        });
      }
      targetRun = run;
      const effectiveTarget = query.maxBudgetUsd ?? run.maxBudgetUsd;
      additionalSpendUsd = Math.max(0, Number((effectiveTarget - run.totalCostUsd).toFixed(6)));
    }

    const target = await resolvePreflightTarget(services, callerUser, targetRun);
    const rawPreflight = await checkEvalBudgetPreflight(services, target.user, {
      additionalSpendUsd,
      scopes: target.scopes,
    });
    const preflight = await redactPreflightForCaller(rawPreflight, access.authUser, services);
    return {
      ...preflight,
      gatewayReady: services.litellmClient.isRemote,
      runnerConfigured: services.evalRunnerJob.isConfigured,
      checkedAdditionalSpendUsd: additionalSpendUsd,
    };
  });

  // 1c. Full redacted starter tasks (fetched on demand when opening the run launcher)
  app.get('/api/v1/evals/starter-tasks', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/starter-tasks');
    if (!access) return;

    return {
      starterSuiteName: STARTER_SUITE_NAME,
      starterKitCaseCount: STARTER_TASKS.length,
      starterKitCases: STARTER_TASKS.map(redactStarterTask),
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
            suggestedTitle: promptTitle(ev.redactedPromptJson, ev.eventTs),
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

    const [catalogModels, allowedModelIds] = await Promise.all([
      services.repo.listModels(),
      resolveCallerAllowedModelIds(services, access.authUser),
    ]);
    const activeModels = filterEligibleActiveModels(catalogModels, access.authUser, allowedModelIds);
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

    const draftRateKey = `eval-draft:${access.authUser?.userId ?? req.ip}`;
    const draftLimit = await getAppRateLimiter(app)?.consume(
      draftRateKey,
      EVAL_DRAFT_RATE_LIMIT_PER_MIN,
      60,
    );
    if (draftLimit && !draftLimit.allowed) {
      return sendRateLimitedReply(reply, draftLimit, 'Too many task draft requests; retry shortly.');
    }

    const callerUser = await resolveEvalCallerUser(services, req);
    const draftPreflightTarget = await resolvePreflightTarget(services, callerUser);
    const { reservedSpendByScope: draftReserved } = await computeActiveEvalRunsAndReserved(
      services,
      draftPreflightTarget.user,
    );
    const draftPreflight = await checkEvalBudgetPreflight(services, draftPreflightTarget.user, {
      additionalSpendUsd: EVAL_DRAFT_PREFLIGHT_USD,
      reservedSpendByScope: draftReserved,
      scopes: draftPreflightTarget.scopes,
    });
    if (draftPreflight.blocked) {
      const redacted = await redactPreflightForCaller(draftPreflight, access.authUser, services);
      return reply.code(409).send({
        code: 'BUDGET_PREFLIGHT_BLOCKED',
        error: redacted.message,
        blockingScopes: redacted.blockingScopes,
        warnings: redacted.warnings,
      });
    }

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
      {
        maxBudgetUsd: 1.0,
        models: [judgeModelId],
        ownerUserId: req.authContext?.ownerUserId,
      },
    );

    if (!draftResult.ok || !draftResult.draft) {
      return reply.code(502).send({
        error: draftResult.errorMessage ?? 'Expert Agent failed to draft a valid evaluation task.',
        code: 'EVAL_DRAFT_FAILED',
      });
    }

    const warnings = [...draftResult.warnings];
    let validation;
    try {
      validation = await validateTaskHarness({
        title: draftResult.draft.title,
        language: draftResult.draft.language,
        executionMode: draftResult.draft.executionMode,
        workspaceFiles: draftResult.draft.workspaceFiles,
        testCode: draftResult.draft.testCode,
        allowedPackages: draftResult.draft.allowedPackages,
        schemaColumns: draftResult.draft.schemaColumns,
      });
    } catch (err) {
      if (err instanceof EvalRunnerRequiredError) {
        warnings.push(err.message);
        validation = {
          valid: false,
          baselineCompiles: false,
          compilePassed: false,
          compileDiagnostics: [],
          baselineTestsPassed: 0,
          baselineTestsTotal: 0,
          baselineFailsAsExpected: false,
          hallucinations: [],
          durationMs: 0,
          warnings: [err.message],
          errors: [err.message],
          error: err.message,
          verificationMode: 'eval_runner' as const,
          runnerConfigured: services.evalRunnerJob.isConfigured,
        };
      } else {
        throw err;
      }
    }

    return {
      draftCase: draftResult.draft,
      validation,
      warnings,
      judgeUsage: draftResult.judgeUsage,
    };
  });

  // 4. $0 Pre-Flight Deterministic Harness Validation (works offline / without Gateway!)
  app.post('/api/v1/evals/validate-task', { bodyLimit: MAX_TASK_TOTAL_BYTES * 2 }, async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'POST /api/v1/evals/validate-task');
    if (!access) return;

    const input = parseOrReply(RouteValidateEvalTaskInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const title = input.title?.trim() || 'draft';
    if (input.starterFiles !== undefined && input.starterFiles.length > 0 && input.workspaceFiles.length > 0) {
      return reply.code(400).send({
        error: `Case '${title}' cannot provide both starterFiles and workspaceFiles.`,
        code: 'VALIDATION_ERROR',
      });
    }
    const rawWorkspace = input.starterFiles !== undefined ? input.starterFiles : input.workspaceFiles;
    const rawTests = input.testFiles ?? [];
    if (rawWorkspace.length + rawTests.length > MAX_TASK_FILES_COUNT) {
      return reply.code(400).send({
        error: `Case '${title}' has ${rawWorkspace.length + rawTests.length} files, exceeding the ${MAX_TASK_FILES_COUNT} file limit.`,
        code: 'VALIDATION_ERROR',
      });
    }
    const wsChecked = validateAndNormalizeFileList(rawWorkspace, 'workspace file', title);
    if ('error' in wsChecked) {
      return reply.code(400).send({ error: wsChecked.error, code: 'VALIDATION_ERROR' });
    }
    const testsChecked = validateAndNormalizeFileList(rawTests, 'test file', title);
    if ('error' in testsChecked) {
      return reply.code(400).send({ error: testsChecked.error, code: 'VALIDATION_ERROR' });
    }
    const rawTestCodeBytes = input.testCode ? Buffer.byteLength(input.testCode, 'utf8') : 0;
    if (wsChecked.totalBytes + testsChecked.totalBytes + rawTestCodeBytes > MAX_TASK_TOTAL_BYTES) {
      return reply.code(400).send({
        error: `Case '${title}' exceeds the ${MAX_TASK_TOTAL_BYTES} byte limit.`,
        code: 'VALIDATION_ERROR',
      });
    }

    const hasPythonTestFiles = testsChecked.files.some((f) => /\.py$/i.test(f.path));
    const isPython = isPythonEvalLanguage(input.language) || hasPythonTestFiles;
    if (isPython && (input.executionMode ?? 'agent_workspace') === 'agent_workspace') {
      const verification = await runDeterministicVerification({
        workspaceFiles: wsChecked.files,
        initialFiles: wsChecked.files,
        testCode: null,
        allowedPackages: input.allowedPackages ?? [],
        schemaColumns: input.schemaColumns,
      });
      const errors: string[] = [];
      const warnings: string[] = [];
      if (wsChecked.files.length === 0) {
        errors.push('Add at least one starter file for coding workspace tasks.');
      }
      const pythonSources = [
        ...testsChecked.files.filter((f) => /\.py$/i.test(f.path)).map((f) => f.content),
        ...(input.testCode?.trim() ? [input.testCode] : []),
      ];
      if (pythonSources.length === 0) {
        errors.push('Add at least one Python test file or test script for coding workspace tasks.');
      } else {
        const hasExecutable = pythonSources.some((src) =>
          src.split(/\r?\n/).some((line) => {
            const t = line.trim();
            return t.length > 0 && !t.startsWith('#');
          }),
        );
        if (!hasExecutable) {
          errors.push('Python test script contains no executable assertions.');
        }
      }
      if (verification.hallucinations.length > 0) {
        errors.push(
          `Baseline workspace has ${verification.hallucinations.length} static import, symbol, or schema issue(s); resolve before benchmarking models.`,
        );
      }
      if (!hasPythonTestFiles && input.testCode?.trim()) {
        warnings.push('Save Python tests as test files (for example test_solution.py) so the isolated runner executes them.');
      }
      warnings.push('Python tests run in the isolated evaluation runner and are not executed during pre-flight validation.');
      return {
        valid: errors.length === 0,
        baselineCompiles: verification.compilePassed,
        compilePassed: verification.compilePassed,
        compileDiagnostics: verification.compileDiagnostics,
        baselineTestsPassed: 0,
        baselineTestsTotal: 0,
        baselineFailsAsExpected: false,
        hallucinations: verification.hallucinations,
        durationMs: verification.durationMs,
        warnings,
        errors,
        error: errors.length > 0 ? errors.join(' ') : null,
      };
    }

    const normalizedTestCode = input.testCode?.trim()
      ? normalizePlainTestCode(input.testCode, {
          language: input.language,
          target: 'sandbox',
          workspaceFiles: wsChecked.files,
        })
      : null;

    let normalizedTestFiles: EvalWorkspaceFile[] | undefined;
    let supportFiles: EvalWorkspaceFile[] | undefined;
    if (!normalizedTestCode && testsChecked.files.length > 0) {
      const jsCandidates = testsChecked.files.filter((f) => /\.[cm]?[jt]sx?$/i.test(f.path));
      const runnerPaths = new Set(
        jsCandidates.filter((f) => isRunnerTestFilePath(f.path, 'node')).map((f) => f.path),
      );
      const executablePaths =
        runnerPaths.size > 0 ? runnerPaths : new Set(jsCandidates.map((f) => f.path));
      supportFiles = testsChecked.files.filter((f) => !executablePaths.has(f.path));
      normalizedTestFiles = jsCandidates
        .filter((f) => executablePaths.has(f.path))
        .map((f) => ({
          path: f.path,
          content:
            normalizePlainTestCode(f.content, {
              language: input.language,
              filePath: f.path,
              target: 'sandbox',
              workspaceFiles: wsChecked.files,
            }) ?? '',
        }))
        .filter((f) => f.content.length > 0);
    }

    try {
      const validation = await validateTaskHarness({
        title: input.title,
        language: input.language,
        executionMode: input.executionMode,
        workspaceFiles: wsChecked.files,
        testCode: normalizedTestCode,
        testFiles: normalizedTestFiles,
        supportFiles,
        allowedPackages: input.allowedPackages,
        schemaColumns: input.schemaColumns,
      });
      return validation;
    } catch (err) {
      if (err instanceof EvalRunnerRequiredError) {
        return reply.code(503).send({
          error: err.message,
          code: err.code,
          verificationMode: 'eval_runner',
          runnerConfigured: services.evalRunnerJob.isConfigured,
          ...(services.evalRunnerJob.isConfigured
            ? {
                hint: 'Legacy inline JS/TS testCode tasks are materialized as hidden tests and routed to the isolated eval-runner with testRunner="node" when launched as a run.',
              }
            : {}),
        });
      }
      throw err;
    }
  });

  // 5a. List Evaluation Suites (canViewModelEvaluations; strict SOC & BU filtering)
  app.get('/api/v1/evals/suites', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/suites');
    if (!access) return;

    const query = parseOrReply(ListSuitesQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const buScope =
      access.authUser?.role === 'bu_admin' || access.authUser?.role === 'team_manager'
        ? (access.authUser.buId ?? undefined)
        : undefined;
    const rawSuites = await services.repo.listEvalSuites({
      includeSoc: access.canUseSocLogs,
      includeArchived: query.includeArchived,
      buId: buScope,
      sourceMode: query.sourceMode,
      limit: query.limit,
      offset: query.offset,
    });
    const ownerCache = new Map<string, User | null>();
    const visibleRawSuites: EvalSuite[] = [];
    for (const s of rawSuites) {
      if (await canViewSuiteWithTeamScope(services, s, access.authUser, ownerCache)) {
        visibleRawSuites.push(s);
      }
    }
    const suites = query.includeFiles ? visibleRawSuites : visibleRawSuites.map(toLightweightEvalSuite);

    const socSuiteIds = visibleRawSuites.filter((s) => s.containsSocPrompt).map((s) => s.suiteId);
    if (socSuiteIds.length > 0) {
      await emitSocEvalReadAudit(services, req, {
        targetType: 'eval_suite',
        targetId: socSuiteIds[0]!,
        buId: access.authUser?.role === 'bu_admin' ? access.authUser.buId : null,
        summary: `Listed ${socSuiteIds.length} Plane B SOC evaluation suite(s)`,
        after: { socSuiteIds: socSuiteIds.slice(0, 50), socSuiteCount: socSuiteIds.length },
      });
    }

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
    if (!(await canViewSuiteWithTeamScope(services, suite, access.authUser))) {
      return reply.code(403).send({
        error: 'You do not have permission to view this evaluation suite.',
        code: 'FORBIDDEN',
      });
    }
    if (suite.containsSocPrompt) {
      await emitSocEvalReadAudit(services, req, {
        targetType: 'eval_suite',
        targetId: suite.suiteId,
        buId: suite.sourceBuId,
        summary: `Viewed Plane B SOC evaluation suite '${suite.name}'`,
        after: { suiteId: suite.suiteId, caseCount: suite.cases?.length ?? 0 },
      });
    }
    return suite;
  });

  // 5c. Create Evaluation Suite (canRunModelEvaluations; SOC gating + BU clamp + retention TTL)
  app.post('/api/v1/evals/suites', { bodyLimit: MAX_TASK_TOTAL_BYTES * 2 }, async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'run', 'POST /api/v1/evals/suites');
    if (!access) return;

    const input = parseOrReply(RouteCreateEvalSuiteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const normalizedCases = normalizeRouteEvalCases(input.cases);
    if ('error' in normalizedCases) {
      return reply.code(400).send({ error: normalizedCases.error, code: 'VALIDATION_ERROR' });
    }

    const restored = await restoreHiddenTests(services, normalizedCases.cases, access.authUser, reply);
    if (!restored) return reply;

    // A copy of a SOC task keeps the SOC rules, whatever the caller says.
    const containsSocPrompt = Boolean(
      input.containsSocPrompt || input.sourceMode === 'logs_soc' || restored.copiesSocPrompt,
    );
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
    if (access.authUser?.role === 'bu_admin' || access.authUser?.role === 'team_manager') {
      if (effectiveSourceBuId && effectiveSourceBuId !== access.authUser.buId) {
        return reply.code(403).send({
          error: 'You cannot create evaluation suites scoped to another business unit.',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      effectiveSourceBuId = access.authUser.buId;
    }

    let effectiveExpiresAt = input.expiresAt ?? null;
    if (containsSocPrompt) {
      effectiveExpiresAt = await clampSocExpiresAt(services, effectiveExpiresAt);
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin@local');
    const created = await services.repo.createEvalSuite({
      ...input,
      cases: restored.cases,
      containsSocPrompt,
      sourceBuId: effectiveSourceBuId,
      expiresAt: effectiveExpiresAt,
      createdBy: actorEmail,
    });
    if (access.authUser?.teamId) {
      rememberBoundedTeamOwner(suiteTeamIdBySuiteId, created.suiteId, access.authUser.teamId);
    }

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
  app.patch<{ Params: { suiteId: string } }>('/api/v1/evals/suites/:suiteId', { bodyLimit: MAX_TASK_TOTAL_BYTES * 2 }, async (req, reply) => {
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

    const input = parseOrReply(RouteUpdateEvalSuiteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    let normalizedCases: CreateEvalCaseInput[] | undefined;
    if (input.cases) {
      const checked = normalizeRouteEvalCases(input.cases);
      if ('error' in checked) {
        return reply.code(400).send({ error: checked.error, code: 'VALIDATION_ERROR' });
      }
      normalizedCases = checked.cases;
    }

    const restored = normalizedCases
      ? await restoreHiddenTests(services, normalizedCases, access.authUser, reply, existing)
      : undefined;
    if (restored === null) return reply;

    let nextExpiresAt = input.expiresAt;
    if (existing.containsSocPrompt && input.expiresAt !== undefined) {
      const createdMs = Date.parse(existing.createdAt);
      nextExpiresAt = await clampSocExpiresAt(
        services,
        input.expiresAt,
        Number.isFinite(createdMs) ? createdMs : Date.now(),
      );
    }

    const updated = await services.repo.updateEvalSuite(req.params.suiteId, {
      name: input.name,
      description: input.description,
      expiresAt: nextExpiresAt,
      ...(restored ? { cases: restored.cases } : {}),
    });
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

  // 5e. Soft-Archive Evaluation Suite (preserves all runs and trials; owner for bu_admin/team_manager)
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

      const nowIso = new Date().toISOString();
      const archived = await services.repo.archiveEvalSuite(req.params.suiteId, nowIso);
      const archivedAt = archived ? nowIso : (existing.archivedAt ?? null);
      if (archived) {
        await recordAdminAudit(services, req, {
          action: 'eval.suite.archived',
          targetType: 'eval_suite',
          targetId: existing.suiteId,
          buId: existing.sourceBuId,
          summary: `Archived evaluation suite '${existing.name}' (existing runs and attempts preserved)`,
          before: {
            suiteId: existing.suiteId,
            name: existing.name,
            containsSocPrompt: existing.containsSocPrompt,
            archivedAt: null,
          },
          after: {
            suiteId: existing.suiteId,
            name: existing.name,
            archivedAt,
          },
        });
      }

      return { archived, deleted: false, suiteId: existing.suiteId, archivedAt };
    },
  );

  // 5f. Restore Archived Evaluation Suite
  app.post<{ Params: { suiteId: string } }>(
    '/api/v1/evals/suites/:suiteId/restore',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'POST /api/v1/evals/suites/:suiteId/restore',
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
          error: 'You can only restore evaluation suites that you created within your scope.',
          code: 'FORBIDDEN',
        });
      }

      const restored = await services.repo.restoreEvalSuite(req.params.suiteId);
      if (restored) {
        await recordAdminAudit(services, req, {
          action: 'eval.suite.restored',
          targetType: 'eval_suite',
          targetId: existing.suiteId,
          buId: existing.sourceBuId,
          summary: `Restored evaluation suite '${existing.name}'`,
          before: {
            suiteId: existing.suiteId,
            archivedAt: existing.archivedAt ?? null,
          },
          after: {
            suiteId: existing.suiteId,
            archivedAt: null,
          },
        });
      }

      const suite = (await services.repo.getEvalSuite(existing.suiteId)) ?? existing;
      return { restored, suiteId: existing.suiteId, suite };
    },
  );

  // 6a. List Evaluation Runs (canViewModelEvaluations; SOC & BU scoped)
  app.get('/api/v1/evals/runs', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/runs');
    if (!access) return;

    const query = parseOrReply(ListRunsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    await settleQuietRuns(services);
    const buScope =
      access.authUser?.role === 'bu_admin' || access.authUser?.role === 'team_manager'
        ? (access.authUser.buId ?? undefined)
        : undefined;
    const rawRuns = await services.repo.listEvalRuns({
      suiteId: query.suiteId,
      status: query.status,
      includeSoc: access.canUseSocLogs,
      buId: buScope,
      limit: query.limit,
      offset: query.offset,
    });
    const ownerCache = new Map<string, User | null>();
    const runs: EvalRun[] = [];
    for (const r of rawRuns) {
      if (await canViewRunWithTeamScope(services, r, null, access.authUser, ownerCache)) {
        runs.push(r);
      }
    }

    return {
      runs,
      total: runs.length,
    };
  });

  // 6b. Launch Evaluation Run (creates the attempts, then starts the runner)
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

    if (!services.evalRunnerJob.isConfigured) return reply.code(503).send(RUNNER_REQUIRED);

    const input = parseOrReply(LaunchEvalRunInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const [suite, opsSettings, catalogModels, costHistory] = await Promise.all([
      services.repo.getEvalSuite(input.suiteId),
      services.repo.getOpsSettings(),
      services.repo.listModels(),
      services.repo.listEvalCostHistory(),
    ]);

    if (!suite) {
      return reply.code(404).send({
        error: `Evaluation suite '${input.suiteId}' not found`,
        code: 'EVAL_SUITE_NOT_FOUND',
      });
    }
    if (!(await canViewSuiteWithTeamScope(services, suite, access.authUser))) {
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
    const defaultMaxBudgetUsd = defaultRunBudgetUsd(opsSettings);
    const maxBudgetUsd = Number((input.maxBudgetUsd ?? defaultMaxBudgetUsd).toFixed(2));
    if (maxBudgetUsd > hardMaxBudgetUsd) {
      return reply.code(400).send({
        error: `The spend limit is $${maxBudgetUsd.toFixed(2)}. Your organization allows up to $${hardMaxBudgetUsd.toFixed(2)} for one run.`,
        code: 'BUDGET_LIMIT_EXCEEDED',
      });
    }
    if (maxBudgetUsd < MIN_RUN_BUDGET_USD) {
      return reply.code(400).send({
        error: `The spend limit is $${maxBudgetUsd.toFixed(2)}. Set at least $${MIN_RUN_BUDGET_USD.toFixed(2)}, because one attempt can cost up to $${EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD.toFixed(2)}.`,
        code: 'BUDGET_TOO_LOW',
      });
    }

    const allowedModelIds = await resolveCallerAllowedModelIds(services, access.authUser);
    const activeModels = filterEligibleActiveModels(catalogModels, access.authUser, allowedModelIds);
    const activeById = new Map<string, ModelCatalogEntry>(
      activeModels.map((m) => [m.modelId, m]),
    );

    const { settings } = input;
    const invalidModels = [
      ...new Set(settings.map((s) => s.modelId).filter((id) => !activeById.has(id))),
    ];
    if (invalidModels.length > 0) {
      return reply.code(400).send({
        error: `These models are not available for evaluations: ${invalidModels.join(', ')}.`,
        code: 'INVALID_TARGET_MODEL',
      });
    }
    for (const setting of settings) {
      const levels: readonly string[] = resolveModelEffortLevels(activeById.get(setting.modelId)!);
      const allowed = levels.length > 0 ? levels : ['default'];
      if (!allowed.includes(setting.effort)) {
        return reply.code(400).send({
          error: `${setting.modelId} does not have ${setting.effort} effort. Choose from: ${allowed.join(', ')}.`,
          code: 'INVALID_EFFORT',
        });
      }
    }

    // Prompts from SOC logs leave Google Cloud only when the caller confirms it.
    const socExternalModels = suite.containsSocPrompt ? externalModels(settings, activeById) : [];
    if (suite.containsSocPrompt && !input.acknowledgeExternalEgress && socExternalModels.length > 0) {
      return reply.code(400).send({
        error: `Suite '${suite.name}' contains Plane B SOC prompts. Confirm external egress (acknowledgeExternalEgress: true) before running models outside Google Cloud perimeter: ${socExternalModels.join(', ')}.`,
        code: 'EXTERNAL_EGRESS_CONFIRMATION_REQUIRED',
        externalModels: socExternalModels,
      });
    }

    const catalogById = buildCatalogLookup(catalogModels);
    const estimate = estimateEvalRunCost({
      settings,
      caseCount: suite.cases.length,
      cases: suite.cases,
      attempts: input.attempts,
      catalogById,
      costHistory,
      maxBudgetUsd,
    });
    const clearlyBelowEstimate =
      estimate.estimatedTotalUsd > 0 &&
      (maxBudgetUsd < estimate.estimatedTotalUsd * MIN_BUDGET_TO_ESTIMATE_RATIO ||
        (suite.cases.length >= MIN_AFFORDABLE_TASKS_PER_SETTING &&
          estimate.estimatedTasksPerSetting < MIN_AFFORDABLE_TASKS_PER_SETTING));
    if (clearlyBelowEstimate && !input.allowPartial) {
      return reply.code(400).send({
        code: 'BUDGET_BELOW_ESTIMATE',
        error: `The spend limit ($${maxBudgetUsd.toFixed(2)}) is well below the estimated cost of $${estimate.estimatedTotalUsd.toFixed(2)} for this run (about ${estimate.estimatedAttemptsCovered} of ${estimate.totalTrials} attempts). Raise the limit, pick fewer tasks, or turn on Run what fits.`,
        estimatedCostUsd: estimate.estimatedTotalUsd,
        estimateSource: estimate.source,
        maxBudgetUsd,
        estimatedAttemptsCovered: estimate.estimatedAttemptsCovered,
        estimatedTasksPerSetting: estimate.estimatedTasksPerSetting,
        totalTrials: estimate.totalTrials,
      });
    }
    const budgetWarning =
      estimate.estimatedTotalUsd > 0 && maxBudgetUsd < estimate.estimatedTotalUsd
        ? `The spend limit ($${maxBudgetUsd.toFixed(2)}) is below the estimated $${estimate.estimatedTotalUsd.toFixed(2)} full cost (about ${estimate.estimatedAttemptsCovered} of ${estimate.totalTrials} attempts). The run may stop early and can be continued with a higher limit.`
        : null;

    // Serialize concurrency cap + in-flight budget reservation + createEvalRun under a lock (API-36).
    const callerUser = await resolveEvalCallerUser(services, req);
    const preflightTarget = await resolvePreflightTarget(
      services,
      callerUser,
      null,
      suite.sourceBuId,
    );
    const actorEmail = resolveActorEmail(req, 'ops-admin@local');
    const buId =
      access.authUser?.role === 'bu_admin' || access.authUser?.role === 'team_manager'
        ? access.authUser.buId
        : (suite.sourceBuId ?? null);
    const maxCostPerAttemptUsd = computeRunMaxCostPerAttemptUsd(settings, catalogById);
    const maxConcurrentRuns = resolveEvalMaxConcurrentRuns();

    type LaunchOutcome =
      | { kind: 'ok'; run: EvalRun }
      | { kind: 'concurrency'; activeCount: number }
      | { kind: 'budget'; preflight: EvalBudgetPreflightResult };

    const lockedLaunch = await withEvalRunLaunchLock<LaunchOutcome>(services, async () => {
      const { activeRuns, reservedSpendByScope } = await computeActiveEvalRunsAndReserved(
        services,
        preflightTarget.user,
      );
      if (activeRuns.length >= maxConcurrentRuns) {
        return { kind: 'concurrency', activeCount: activeRuns.length };
      }
      const rawPreflight = await checkEvalBudgetPreflight(services, preflightTarget.user, {
        additionalSpendUsd: maxBudgetUsd,
        reservedSpendByScope,
        scopes: preflightTarget.scopes,
      });
      if (rawPreflight.blocked) {
        return { kind: 'budget', preflight: rawPreflight };
      }
      const created = await services.repo.createEvalRun({
        suiteId: suite.suiteId,
        settings,
        attempts: input.attempts,
        maxBudgetUsd,
        maxCostPerAttemptUsd,
        createdBy: actorEmail,
        buId,
      });
      const creatorTeamId =
        access.authUser?.teamId && access.authUser.teamId !== 'system'
          ? access.authUser.teamId
          : preflightTarget.user.teamId;
      rememberBoundedTeamOwner(runTeamIdByRunId, created.runId, creatorTeamId);
      return { kind: 'ok', run: created };
    });

    if (!lockedLaunch.acquired) {
      return reply.code(409).send({
        code: 'EVAL_LAUNCH_LOCK_BUSY',
        error: 'Another evaluation run is currently starting. Retry in a moment.',
      });
    }
    if (lockedLaunch.value.kind === 'concurrency') {
      return reply.code(429).send({
        code: 'EVAL_CONCURRENCY_LIMIT_REACHED',
        error: `Maximum concurrent evaluation runs reached (${lockedLaunch.value.activeCount}/${maxConcurrentRuns}). Wait for an active run to finish or cancel one first.`,
        activeRunsCount: lockedLaunch.value.activeCount,
        maxConcurrentRuns,
      });
    }
    if (lockedLaunch.value.kind === 'budget') {
      const redacted = await redactPreflightForCaller(
        lockedLaunch.value.preflight,
        access.authUser,
        services,
      );
      return reply.code(409).send({
        code: 'BUDGET_PREFLIGHT_BLOCKED',
        error: redacted.message,
        blockingScopes: redacted.blockingScopes,
        warnings: redacted.warnings,
      });
    }
    const createdRun = lockedLaunch.value.run;

    await recordAdminAudit(services, req, {
      action: 'eval.run.created',
      targetType: 'eval_run',
      targetId: createdRun.runId,
      buId: createdRun.buId,
      summary: `Started evaluation '${suite.name}' (${settings.length} settings x ${suite.cases.length} tasks x ${input.attempts} tries, limit $${maxBudgetUsd.toFixed(2)})`,
      after: {
        runId: createdRun.runId,
        suiteId: suite.suiteId,
        teamId: runTeamIdByRunId.get(createdRun.runId) ?? null,
        settings,
        attempts: input.attempts,
        maxBudgetUsd,
        maxCostPerAttemptUsd,
        estimatedCostUsd: estimate.estimatedTotalUsd,
        allowPartial: input.allowPartial,
        totalTrials: createdRun.totalTrials,
        containsSocPrompt: suite.containsSocPrompt,
        acknowledgeExternalEgress: Boolean(input.acknowledgeExternalEgress),
        externalModels: socExternalModels,
      },
    });

    const started = await startEvalRunner(services, createdRun);
    if (!started.ok) {
      return reply.code(502).send({
        error: started.reason,
        code: 'EVAL_RUNNER_START_FAILED',
        runId: createdRun.runId,
      });
    }
    const detail = await buildEvalRunDetail(services, createdRun.runId, {
      includePayloads: false,
      includeTurns: false,
      includeCaseFiles: false,
    });
    const payload = detail ?? createdRun;
    return reply.code(201).send(
      budgetWarning
        ? { ...payload, budgetWarning, estimatedCostUsd: estimate.estimatedTotalUsd }
        : { ...payload, estimatedCostUsd: estimate.estimatedTotalUsd },
    );
  });

  // 6c. Get Evaluation Run Detail (lightweight by default; pass ?includePayloads=1 for full diffs, turns, and task files)
  app.get<{ Params: { runId: string } }>('/api/v1/evals/runs/:runId', async (req, reply) => {
    const access = enforceEvalPermission(req, reply, 'view', 'GET /api/v1/evals/runs/:runId');
    if (!access) return;

    const query = parseOrReply(RunDetailQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const includePayloads = query.includePayloads;
    const includeTurns = query.includeTurns ?? includePayloads;
    const includeCaseFiles = query.includeFiles ?? includePayloads;

    await settleQuietRuns(services);
    const run = await services.repo.getEvalRun(req.params.runId);
    if (!run) {
      return reply.code(404).send({
        error: `Evaluation run '${req.params.runId}' not found`,
        code: 'EVAL_RUN_NOT_FOUND',
      });
    }
    const suite = await services.repo.getEvalSuite(run.suiteId, { includeHiddenTests: true });
    if (!(await canViewRunWithTeamScope(services, run, suite, access.authUser))) {
      return reply.code(403).send({
        error: 'You do not have permission to view this evaluation run.',
        code: 'FORBIDDEN',
      });
    }

    const detail = await buildEvalRunDetail(services, run.runId, {
      includePayloads,
      includeTurns,
      includeCaseFiles,
      suite,
    });
    if (!detail) {
      return reply.code(404).send({
        error: `Evaluation run '${req.params.runId}' not found`,
        code: 'EVAL_RUN_NOT_FOUND',
      });
    }
    if (suite?.containsSocPrompt) {
      await emitSocEvalReadAudit(services, req, {
        targetType: 'eval_run',
        targetId: run.runId,
        buId: run.buId,
        summary: `Viewed Plane B SOC evaluation run '${run.runId}'`,
        after: { runId: run.runId, suiteId: run.suiteId, includePayloads, includeTurns },
      });
    }
    return detail;
  });

  // 6c2. Get Single Evaluation Trial with full diff, output text, turns, and redacted task files
  app.get<{ Params: { runId: string; trialId: string } }>(
    '/api/v1/evals/runs/:runId/trials/:trialId',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'view',
        'GET /api/v1/evals/runs/:runId/trials/:trialId',
      );
      if (!access) return;

      const query = parseOrReply(TrialDetailQuerySchema, req.query ?? {}, reply);
      if (!query) return;

      const run = await services.repo.getEvalRun(req.params.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId, { includeHiddenTests: true });
      if (!(await canViewRunWithTeamScope(services, run, suite, access.authUser))) {
        return reply.code(403).send({
          error: 'You do not have permission to view this evaluation run.',
          code: 'FORBIDDEN',
        });
      }

      const trial = await services.repo.getEvalTrialById(req.params.trialId, {
        includeTurns: query.includeTurns,
      });
      if (!trial || trial.runId !== run.runId) {
        return reply.code(404).send({
          error: `Attempt '${req.params.trialId}' not found`,
          code: 'EVAL_TRIAL_NOT_FOUND',
        });
      }

      const loadedCase =
        suite?.cases?.find((c) => c.caseId === trial.caseId) ??
        (await services.repo.getEvalCase(trial.caseId, { includeHiddenTests: true }));
      const rawCase = loadedCase && loadedCase.suiteId === run.suiteId ? loadedCase : null;
      const enrichedTrial = enrichEvalTrial(trial, rawCase, {
        includePayload: true,
        includeTurns: query.includeTurns,
      });

      if (suite?.containsSocPrompt) {
        await emitSocEvalReadAudit(services, req, {
          targetType: 'eval_trial',
          targetId: trial.trialId,
          buId: run.buId,
          summary: `Viewed Plane B SOC evaluation trial '${trial.trialId}' (run '${run.runId}')`,
          after: { runId: run.runId, trialId: trial.trialId, includeTurns: query.includeTurns },
        });
      }

      return {
        ...enrichedTrial,
        case: rawCase ? redactEvalCase(rawCase) : null,
      };
    },
  );

  // 6c3. Formula-safe CSV export of an evaluation run's trials
  app.get<{ Params: { runId: string } }>(
    '/api/v1/evals/runs/:runId/export.csv',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'view',
        'GET /api/v1/evals/runs/:runId/export.csv',
      );
      if (!access) return;

      await settleQuietRuns(services);
      const run = await services.repo.getEvalRun(req.params.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId, { includeHiddenTests: true });
      if (!(await canViewRunWithTeamScope(services, run, suite, access.authUser))) {
        return reply.code(403).send({
          error: 'You do not have permission to view this evaluation run.',
          code: 'FORBIDDEN',
        });
      }

      const detail = await buildEvalRunDetail(services, run.runId, {
        includePayloads: false,
        includeTurns: false,
        includeCaseFiles: false,
        suite,
      });
      if (!detail) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }

      const caseById = new Map(detail.cases.map((c) => [c.caseId, c]));
      const header = [
        'run_id',
        'trial_id',
        'attempt',
        'model',
        'effort',
        'served_model',
        'task_id',
        'task',
        'category',
        'status',
        'solved',
        'score',
        'tests_passed',
        'tests_total',
        'cost_usd',
        'tokens_total',
        'input_tokens',
        'cached_tokens',
        'output_tokens',
        'thinking_tokens',
        'latency_ms',
        'hallucinations',
        'safety_outcome',
        'was_downgraded',
        'error_code',
        'failure_code',
        'failure_reason',
      ];
      const lines = [header.join(',')];
      for (const trial of detail.trials) {
        const evalCase = caseById.get(trial.caseId);
        const solved =
          trial.status === 'passed' ? 'true' : trial.status === 'failed' ? 'false' : '';
        const score =
          trial.compositeScore ??
          trial.deterministicScore ??
          (trial.testsTotal > 0
            ? Number(((trial.testsPassed / trial.testsTotal) * 100).toFixed(2))
            : trial.status === 'passed'
              ? 100
              : trial.status === 'failed'
                ? 0
                : '');
        const tokensTotal = trial.inputTokens + trial.outputTokens + trial.thinkingTokens;
        const hallucinations = Math.max(trial.hallucinationCount, trial.hallucinations.length);
        lines.push(
          [
            run.runId,
            trial.trialId,
            trial.attempt,
            trial.modelId,
            trial.effort,
            trial.servedModel ?? '',
            trial.caseId,
            evalCase?.title ?? trial.caseId,
            evalCase?.category ?? '',
            trial.status,
            solved,
            score,
            trial.testsPassed,
            trial.testsTotal,
            trial.costUsd.toFixed(6),
            tokensTotal,
            trial.inputTokens,
            trial.cachedTokens,
            trial.outputTokens,
            trial.thinkingTokens,
            Math.round(trial.latencyMs),
            hallucinations,
            formatTrialSafetyOutcome(trial),
            trial.wasDowngraded ? 'true' : 'false',
            trial.errorCode ?? '',
            trial.failureCode ?? '',
            trial.failureReason ?? '',
          ]
            .map(escapeCsvCell)
            .join(','),
        );
      }

      await recordAdminAudit(services, req, {
        action: 'eval.run.exported',
        targetType: 'eval_run_csv',
        targetId: run.runId,
        buId: run.buId,
        summary: `Exported evaluation run '${run.runId}' CSV (${detail.trials.length} rows)`,
        after: { runId: run.runId, rows: detail.trials.length },
      });
      if (suite?.containsSocPrompt) {
        await emitSocEvalReadAudit(services, req, {
          targetType: 'eval_run_csv',
          targetId: run.runId,
          buId: run.buId,
          summary: `Exported Plane B SOC evaluation run '${run.runId}' CSV (${detail.trials.length} rows)`,
          after: { runId: run.runId, rows: detail.trials.length },
        });
      }

      const safeRunId = run.runId.replace(/[^a-zA-Z0-9._-]/g, '_');
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="agy-eval-run-${safeRunId}.csv"`)
        .header('X-Content-Type-Options', 'nosniff')
        .send(`${lines.join('\n')}\n`);
    },
  );

  // 6d. Start the runner again for a run that still has attempts left
  app.post<{ Params: { runId: string } }>(
    '/api/v1/evals/runs/:runId/resume',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'POST /api/v1/evals/runs/:runId/resume',
      );
      if (!access) return;

      const input = parseOrReply(ResumeEvalRunInputSchema, req.body ?? {}, reply);
      if (!input) return;

      await settleQuietRuns(services);
      const run = await services.repo.getEvalRun(req.params.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId);
      if (
        !canCancelRun(run, suite, access.authUser) ||
        !(await canViewRunWithTeamScope(services, run, suite, access.authUser))
      ) {
        return reply.code(403).send({
          error: 'You do not have permission to resume this evaluation run.',
          code: 'FORBIDDEN',
        });
      }
      if (!services.litellmClient.isRemote) {
        return reply
          .code(503)
          .send({ code: 'GATEWAY_NOT_CONFIGURED', error: GATEWAY_REQUIRED_MESSAGE });
      }
      if (!services.evalRunnerJob.isConfigured) return reply.code(503).send(RUNNER_REQUIRED);

      if (run.status === 'canceled' || run.harness !== 'agy') {
        return reply.code(409).send({
          error: 'This run has no attempts left to do.',
          code: 'EVAL_RUN_NOT_RESUMABLE',
        });
      }

      const requestedMaxBudgetUsd =
        input.maxBudgetUsd !== undefined ? Number(input.maxBudgetUsd.toFixed(2)) : undefined;
      const isFailedRetrySameBudget =
        run.status === 'failed' &&
        requestedMaxBudgetUsd !== undefined &&
        Math.abs(requestedMaxBudgetUsd - run.maxBudgetUsd) <= 1e-9 &&
        run.maxBudgetUsd > run.totalCostUsd + 1e-9;
      let hardMaxBudgetUsd: number | undefined;
      if (requestedMaxBudgetUsd !== undefined) {
        const opsSettings = await services.repo.getOpsSettings();
        hardMaxBudgetUsd = opsSettings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD;
        if (requestedMaxBudgetUsd > hardMaxBudgetUsd) {
          return reply.code(400).send({
            error: `The spend limit is $${requestedMaxBudgetUsd.toFixed(2)}. Your organization allows up to $${hardMaxBudgetUsd.toFixed(2)} for one run.`,
            code: 'BUDGET_LIMIT_EXCEEDED',
          });
        }
        if (requestedMaxBudgetUsd <= run.maxBudgetUsd + 1e-9 && !isFailedRetrySameBudget) {
          return reply.code(400).send({
            error: `The new spend limit ($${requestedMaxBudgetUsd.toFixed(2)}) must be higher than the current limit ($${run.maxBudgetUsd.toFixed(2)}).`,
            code: 'BUDGET_NOT_INCREASED',
          });
        }
        if (requestedMaxBudgetUsd <= run.totalCostUsd + 1e-9) {
          return reply.code(400).send({
            error: `The new spend limit ($${requestedMaxBudgetUsd.toFixed(2)}) must be higher than the amount already spent ($${run.totalCostUsd.toFixed(2)}).`,
            code: 'BUDGET_BELOW_SPENT',
          });
        }
      }

      // A new token stops the workers that hold the old one, so leave a live run alone.
      const trials = await services.repo.listEvalTrials(run.runId, {
        includePayload: false,
        includeTurns: false,
      });
      const activeSince = Date.now() - ACTIVE_HEARTBEAT_MS;
      const isActive =
        ((run.status === 'queued' ||
          run.status === 'running' ||
          (run.status as string) === 'starting') &&
          run.runnerState !== 'stopped') ||
        (run.status === 'running' &&
          trials.some(
            (t) =>
              t.status === 'running' && t.heartbeatAt && Date.parse(t.heartbeatAt) > activeSince,
          ));
      if (isActive) {
        return reply.code(409).send({
          error: 'This run is still working. Cancel it first to stop it.',
          code: 'EVAL_RUN_ACTIVE',
        });
      }

      const hasPendingOrRunning = trials.some(
        (t) => t.status === 'pending' || t.status === 'running',
      );
      const hasRequeueableSkipped = trials.some(isRequeueableSkippedTrial);
      if (run.status === 'completed' && requestedMaxBudgetUsd === undefined) {
        if (hasRequeueableSkipped) {
          return reply.code(409).send({
            error: `This run stopped at its $${run.maxBudgetUsd.toFixed(2)} spend limit. Enter a higher spend limit to continue the remaining attempts.`,
            code: 'BUDGET_INCREASE_REQUIRED',
          });
        }
        return reply.code(409).send({
          error: 'This run has no attempts left to do.',
          code: 'EVAL_RUN_NOT_RESUMABLE',
        });
      }
      const isBudgetIncrease = requestedMaxBudgetUsd !== undefined && !isFailedRetrySameBudget;
      if (!hasPendingOrRunning && !(isBudgetIncrease && hasRequeueableSkipped)) {
        return reply.code(409).send({
          error: 'This run has no attempts left to do.',
          code: 'EVAL_RUN_NOT_RESUMABLE',
        });
      }

      // Re-check SOC external egress confirmation on resume (API-63)
      const resumeCatalog = await services.repo.listModels();
      const resumeCatalogById = buildCatalogLookup(resumeCatalog);
      const rawResumeBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const resumeAckExternal = rawResumeBody?.acknowledgeExternalEgress === true;
      const resumeExternalModels = suite?.containsSocPrompt
        ? externalModels(run.settings, resumeCatalogById)
        : [];
      if (suite?.containsSocPrompt && resumeExternalModels.length > 0 && !resumeAckExternal) {
        return reply.code(400).send({
          error: `Suite '${suite.name}' contains Plane B SOC prompts. Confirm external egress (acknowledgeExternalEgress: true) before resuming models outside Google Cloud perimeter: ${resumeExternalModels.join(', ')}.`,
          code: 'EXTERNAL_EGRESS_CONFIRMATION_REQUIRED',
          externalModels: resumeExternalModels,
        });
      }

      // Check concurrency cap & enclosing budgets (including in-flight runs) under launch lock (API-36).
      const callerUser = await resolveEvalCallerUser(services, req);
      const preflightTarget = await resolvePreflightTarget(services, callerUser, run);
      const effectiveTargetBudget = requestedMaxBudgetUsd ?? run.maxBudgetUsd;
      const additionalSpendUsd = Math.max(
        0,
        Number((effectiveTargetBudget - run.totalCostUsd).toFixed(6)),
      );
      const maxCostPerAttemptUsd = isBudgetIncrease
        ? computeRunMaxCostPerAttemptUsd(run.settings, resumeCatalogById)
        : undefined;
      const maxConcurrentRuns = resolveEvalMaxConcurrentRuns();

      type ResumeOutcome =
        | { kind: 'ok'; resumed: EvalRun | null }
        | { kind: 'concurrency'; activeCount: number }
        | { kind: 'budget'; preflight: EvalBudgetPreflightResult };

      const lockedResume = await withEvalRunLaunchLock<ResumeOutcome>(services, async () => {
        const { activeRuns, reservedSpendByScope } = await computeActiveEvalRunsAndReserved(
          services,
          preflightTarget.user,
          run.runId,
        );
        if (activeRuns.length >= maxConcurrentRuns) {
          return { kind: 'concurrency', activeCount: activeRuns.length };
        }
        const rawPreflight = await checkEvalBudgetPreflight(services, preflightTarget.user, {
          additionalSpendUsd,
          reservedSpendByScope,
          scopes: preflightTarget.scopes,
        });
        if (rawPreflight.blocked) {
          return { kind: 'budget', preflight: rawPreflight };
        }
        const nextRun = await services.repo.resumeEvalRun(run.runId, requestedMaxBudgetUsd, {
          maxCostPerAttemptUsd,
          hardMaxBudgetUsd,
        });
        return { kind: 'ok', resumed: nextRun };
      });
      if (!lockedResume.acquired) {
        return reply.code(409).send({
          code: 'EVAL_LAUNCH_LOCK_BUSY',
          error: 'Another evaluation run is currently starting. Retry in a moment.',
        });
      }
      if (lockedResume.value.kind === 'concurrency') {
        return reply.code(429).send({
          code: 'EVAL_CONCURRENCY_LIMIT_REACHED',
          error: `Maximum concurrent evaluation runs reached (${lockedResume.value.activeCount}/${maxConcurrentRuns}). Wait for an active run to finish or cancel one first.`,
          activeRunsCount: lockedResume.value.activeCount,
          maxConcurrentRuns,
        });
      }
      if (lockedResume.value.kind === 'budget') {
        const redacted = await redactPreflightForCaller(
          lockedResume.value.preflight,
          access.authUser,
          services,
        );
        return reply.code(409).send({
          code: 'BUDGET_PREFLIGHT_BLOCKED',
          error: redacted.message,
          blockingScopes: redacted.blockingScopes,
          warnings: redacted.warnings,
        });
      }
      const resumed = lockedResume.value.resumed;
      if (!resumed) {
        const latest = await services.repo.getEvalRun(run.runId);
        if (
          latest &&
          (latest.status === 'queued' || latest.status === 'running') &&
          latest.runnerState !== 'stopped'
        ) {
          return reply.code(409).send({
            error: 'This run is still working. Cancel it first to stop it.',
            code: 'EVAL_RUN_ACTIVE',
          });
        }
        return reply.code(409).send({
          error: 'This run has no attempts left to do.',
          code: 'EVAL_RUN_NOT_RESUMABLE',
        });
      }
      await recordAdminAudit(services, req, {
        action: 'eval.run.resumed',
        targetType: 'eval_run',
        targetId: run.runId,
        buId: run.buId,
        summary: isBudgetIncrease
          ? `Resumed evaluation run '${run.runId}' with spend limit raised from $${run.maxBudgetUsd.toFixed(2)} to $${resumed.maxBudgetUsd.toFixed(2)}`
          : isFailedRetrySameBudget
            ? `Retried resuming evaluation run '${run.runId}' at spend limit $${resumed.maxBudgetUsd.toFixed(2)}`
            : `Resumed evaluation run '${run.runId}'`,
        before: { status: run.status, maxBudgetUsd: run.maxBudgetUsd },
        after: {
          runId: run.runId,
          status: resumed.status,
          maxBudgetUsd: resumed.maxBudgetUsd,
          maxCostPerAttemptUsd: resumed.maxCostPerAttemptUsd,
        },
      });

      const started = await startEvalRunner(services, resumed);
      if (!started.ok) {
        const failedRun = await services.repo.getEvalRun(run.runId);
        return reply.code(502).send({
          error: started.reason,
          code: 'EVAL_RUNNER_START_FAILED',
          runId: run.runId,
          ...(failedRun ? { run: failedRun } : {}),
        });
      }
      return buildEvalRunDetail(services, run.runId, {
        includePayloads: false,
        includeTurns: false,
        includeCaseFiles: false,
      });
    },
  );

  // 6d2. Re-check saved answers against the current ready-made tests and grading (no model calls)
  app.post<{ Params: { runId: string } }>(
    '/api/v1/evals/runs/:runId/recheck',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'POST /api/v1/evals/runs/:runId/recheck',
      );
      if (!access) return;

      const input = parseOrReply(RecheckRunInputSchema, req.body ?? {}, reply);
      if (!input) return;
      const force = input.force === true;
      if (force && access.authUser && access.authUser.role !== 'org_admin') {
        return reply.code(403).send({
          error: 'Only an administrator can force a full re-check of unchanged tasks.',
          code: 'FORBIDDEN',
        });
      }

      await settleQuietRuns(services);
      const run = await services.repo.getEvalRun(req.params.runId);
      if (!run) {
        return reply.code(404).send({
          error: `Evaluation run '${req.params.runId}' not found`,
          code: 'EVAL_RUN_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId);
      if (
        !canCancelRun(run, suite, access.authUser) ||
        !(await canViewRunWithTeamScope(services, run, suite, access.authUser))
      ) {
        return reply.code(403).send({
          error: 'You do not have permission to re-check this evaluation run.',
          code: 'FORBIDDEN',
        });
      }
      if (!services.evalRunnerJob.isConfigured) return reply.code(503).send(RUNNER_REQUIRED);

      if (run.status !== 'completed' || run.harness !== 'agy') {
        return reply.code(409).send({
          error: 'Only a finished run can be checked again.',
          code: 'EVAL_RUN_NOT_RECHECKABLE',
        });
      }

      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = hashRunToken(token);
      const tokenExpiresAt = new Date(Date.now() + EVAL_RUN_TOKEN_TTL_MS).toISOString();
      const started = await services.repo.startEvalRecheck({
        runId: run.runId,
        caseUpdates: [],
        trialIds: [],
        actorEmail: resolveActorEmail(req, 'ops-admin@local'),
        actorRole: access.authUser?.role ?? 'org_admin',
        runnerTokenHash: tokenHash,
        runnerTokenExpiresAt: tokenExpiresAt,
        allowCaseUpdates: Boolean(suite && canManageSuite(suite, access.authUser)),
        plan: (cases, summaries, retryTrialIds) =>
          planEvalRecheck(cases, summaries, retryTrialIds, undefined, { force }),
      });
      if (!started.ok) {
        if (started.reason === 'not_found') {
          return reply.code(404).send({
            error: `Evaluation run '${req.params.runId}' not found`,
            code: 'EVAL_RUN_NOT_FOUND',
          });
        }
        if (started.reason === 'forbidden_suite_update') {
          return reply.code(403).send({
            error:
              "Only the suite owner or an administrator can update this suite's tests during a re-check.",
            code: 'FORBIDDEN',
          });
        }
        const conflicts: Record<
          'not_eligible' | 'already_running' | 'suite_in_use' | 'nothing_to_do',
          { error: string; code: string }
        > = {
          not_eligible: {
            error: 'Only a finished run can be checked again.',
            code: 'EVAL_RUN_NOT_RECHECKABLE',
          },
          already_running: {
            error: 'This run is already being checked again.',
            code: 'EVAL_RECHECK_ACTIVE',
          },
          suite_in_use: {
            error:
              'Another run on this suite is still working. Wait for it to finish before updating its tests.',
            code: 'EVAL_SUITE_IN_USE',
          },
          nothing_to_do: {
            error: 'Nothing in this run needs to be checked again.',
            code: 'EVAL_RECHECK_NOTHING_TO_DO',
          },
        };
        return reply.code(409).send(conflicts[started.reason]);
      }

      const launched = await startEvalRecheckRunner(
        services,
        run.runId,
        started.queued,
        token,
        tokenHash,
      );
      if (!launched.ok) {
        return reply.code(502).send({
          error: launched.reason,
          code: 'EVAL_RUNNER_START_FAILED',
          runId: run.runId,
        });
      }
      return buildEvalRunDetail(services, run.runId, {
        includePayloads: false,
        includeTurns: false,
        includeCaseFiles: false,
      });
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
      if (
        !canCancelRun(run, suite, access.authUser) ||
        !(await canViewRunWithTeamScope(services, run, suite, access.authUser))
      ) {
        return reply.code(403).send({
          error: 'You do not have permission to cancel this evaluation run.',
          code: 'FORBIDDEN',
        });
      }

      const actorEmail = resolveActorEmail(req, 'ops-admin@local');
      const reason = input.reason?.trim() || `Canceled by ${actorEmail}`;
      const { kind } = await services.repo.cancelEvalRunDetailed(run.runId, reason);
      if (kind === 'run') {
        const summaries = await services.repo.listEvalTrialRecheckSummaries(run.runId);
        await revokeTrialKeys(
          services,
          summaries.map((t) => t.trialId),
          'eval_run_canceled',
        );
        await recordAdminAudit(services, req, {
          action: 'eval.run.canceled',
          targetType: 'eval_run',
          targetId: run.runId,
          buId: run.buId,
          summary: `Canceled evaluation run '${run.runId}' (${reason})`,
          after: { runId: run.runId, status: 'canceled', reason },
        });
      } else if (kind === 'recheck') {
        await recordAdminAudit(services, req, {
          action: 'eval.run.recheck_canceled',
          targetType: 'eval_run',
          targetId: run.runId,
          buId: run.buId,
          summary: `Canceled re-check of evaluation run '${run.runId}' (${reason})`,
          after: { runId: run.runId, status: 'completed', reason },
        });
      }

      const detail = await buildEvalRunDetail(services, run.runId, {
        includePayloads: false,
        includeTurns: false,
        includeCaseFiles: false,
      });
      return {
        run: detail,
        hasMore: false,
      };
    },
  );

  // 7. Short reason why an attempt failed, written once by a model and then kept
  app.post<{ Params: { trialId: string } }>(
    '/api/v1/evals/trials/:trialId/explain',
    async (req, reply) => {
      const access = enforceEvalPermission(
        req,
        reply,
        'run',
        'POST /api/v1/evals/trials/:trialId/explain',
      );
      if (!access) return;

      const trial = await services.repo.getEvalTrial(req.params.trialId);
      const run = trial ? await services.repo.getEvalRun(trial.runId) : null;
      if (!trial || !run) {
        return reply.code(404).send({
          error: `Attempt '${req.params.trialId}' not found`,
          code: 'EVAL_TRIAL_NOT_FOUND',
        });
      }
      const suite = await services.repo.getEvalSuite(run.suiteId);
      if (
        !canCancelRun(run, suite, access.authUser) ||
        !(await canViewRunWithTeamScope(services, run, suite, access.authUser))
      ) {
        return reply.code(403).send({
          error: 'You do not have permission to explain attempts in this evaluation run.',
          code: 'FORBIDDEN',
        });
      }
      const evalCase = await services.repo.getEvalCase(trial.caseId);
      const secrets = evalCase ? taskSecretValues(evalCase) : [];
      if (trial.explanation) return { explanation: hideAllKeys(trial.explanation, secrets) };
      if (trial.status !== 'failed') {
        return reply.code(409).send({
          error: 'Only a failed attempt can be explained.',
          code: 'EVAL_TRIAL_NOT_FAILED',
        });
      }
      if (!services.litellmClient.isRemote) {
        return reply
          .code(503)
          .send({ code: 'GATEWAY_NOT_CONFIGURED', error: GATEWAY_REQUIRED_MESSAGE });
      }

      const [catalogModels, allowedModelIds] = await Promise.all([
        services.repo.listModels(),
        resolveCallerAllowedModelIds(services, access.authUser),
      ]);
      const catalogById = buildCatalogLookup(catalogModels);
      // SOC prompts must not leave Google Cloud for this, so fail closed on unknown `egressBoundary`.
      const model = filterEligibleActiveModels(catalogModels, access.authUser, allowedModelIds).find(
        (m) => !suite?.containsSocPrompt || m.egressBoundary === 'in_perimeter_gcp',
      );
      if (!evalCase || !model) {
        return reply.code(409).send({
          error: evalCase ? 'No model is available to explain this.' : 'This task was deleted.',
          code: evalCase ? 'NO_ACTIVE_MODELS' : 'EVAL_CASE_NOT_FOUND',
        });
      }

      const existingInFlight = inFlightExplainByTrialId.get(trial.trialId);
      if (existingInFlight) {
        const shared = await existingInFlight;
        if (!shared.ok) {
          return reply.code(502).send({
            error: 'The model could not explain this attempt. Try again.',
            code: 'EVAL_EXPLAIN_FAILED',
          });
        }
        return { explanation: shared.explanation };
      }

      const explainRateKey = `eval-explain:${access.authUser?.userId ?? req.ip}`;
      const explainLimit = await getAppRateLimiter(app)?.consume(
        explainRateKey,
        EVAL_EXPLAIN_RATE_LIMIT_PER_MIN,
        60,
      );
      if (explainLimit && !explainLimit.allowed) {
        return sendRateLimitedReply(reply, explainLimit, 'Too many explanation requests; retry shortly.');
      }

      const callerUser = await resolveEvalCallerUser(services, req);
      const explainPreflightTarget = await resolvePreflightTarget(services, callerUser, run);
      const { reservedSpendByScope: explainReserved } = await computeActiveEvalRunsAndReserved(
        services,
        explainPreflightTarget.user,
      );
      const explainPreflight = await checkEvalBudgetPreflight(
        services,
        explainPreflightTarget.user,
        {
          additionalSpendUsd: EVAL_EXPLAIN_PREFLIGHT_USD,
          reservedSpendByScope: explainReserved,
          scopes: explainPreflightTarget.scopes,
        },
      );
      if (explainPreflight.blocked) {
        const redacted = await redactPreflightForCaller(explainPreflight, access.authUser, services);
        return reply.code(409).send({
          code: 'BUDGET_PREFLIGHT_BLOCKED',
          error: redacted.message,
          blockingScopes: redacted.blockingScopes,
          warnings: redacted.warnings,
        });
      }

      const explainWork = (async (): Promise<
        { ok: true; explanation: string } | { ok: false; error: string }
      > => {
        const result = await withEphemeralEvalKey(
          services,
          callerUser,
          'ops-eval-explain',
          (apiKey) =>
            explainFailedAttempt({
              evalCase,
              trial: redactTrialSecrets(trial, secrets),
              modelId: model.modelId,
              invoke: createLiteLlmExpertJudgeInvoker({
                litellmClient: services.litellmClient,
                apiKey,
                project: `eval:${run.runId}`,
                conversationIdPrefix: 'eval-explain',
                computeCostUsd: (modelId, usage) =>
                  computeEvalTurnCostUsd(modelId, usage, catalogById),
                timeoutMs: 60_000,
              }),
            }),
          {
            maxBudgetUsd: 0.5,
            models: [model.modelId],
            ownerUserId: req.authContext?.ownerUserId,
          },
        );
        if (!result.ok) {
          return { ok: false, error: result.error };
        }
        const safeExplanation = hideAllKeys(result.explanation, secrets);
        await services.repo.updateEvalTrial(trial.trialId, { explanation: safeExplanation });
        return { ok: true, explanation: safeExplanation };
      })().finally(() => {
        inFlightExplainByTrialId.delete(trial.trialId);
      });
      inFlightExplainByTrialId.set(trial.trialId, explainWork);

      const outcome = await explainWork;
      if (!outcome.ok) {
        app.log.warn(
          `Explaining ${trial.trialId} failed: ${hideAllKeys(outcome.error, secrets).slice(0, 300)}`,
        );
        return reply.code(502).send({
          error: 'The model could not explain this attempt. Try again.',
          code: 'EVAL_EXPLAIN_FAILED',
        });
      }
      await recordAdminAudit(services, req, {
        action: 'eval.trial.explained',
        targetType: 'eval_trial',
        targetId: trial.trialId,
        buId: run.buId,
        summary: `Generated explanation for failed eval trial '${trial.trialId}' using '${model.modelId}'`,
        after: { runId: run.runId, trialId: trial.trialId, modelId: model.modelId },
      });
      return { explanation: outcome.explanation };
    },
  );
}
