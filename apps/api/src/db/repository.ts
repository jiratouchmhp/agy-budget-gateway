import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DIFF_STORAGE_LIMIT, SHORTENED_SUFFIX } from '../services/evalDiff.js';
import {
  normalizeEffortLevels,
  normalizeToolCategory,
  TOOL_CATEGORY_SPELLINGS,
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  DEFAULT_MEMBER_DAILY_USD_LIMIT,
  DEFAULT_MEMBER_MONTHLY_USD_LIMIT,
  DEFAULT_OPS_SETTINGS,
  LaptopSafetyPolicySchema,
  cloneLaptopSafetyPolicy,
  modelLimitsConflict,
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_CLIENT_SURFACES,
  EVAL_EFFORTS,
  EVAL_FAILURE_CODES,
  EVAL_HARD_MAX_BUDGET_USD,
  jobTypeFromCategory,
  pickMostUsedSetting,
  redactEvalCase,
  settingKey,
  computeActiveTopupUsd,
  resolveEffectiveMemberAllowance,
  type AccessReviewCampaign,
  type AccessReviewCampaignStatus,
  type AccessReviewItem,
  type AccessReviewItemDecision,
  type AccessReviewScopeType,
  type AccessReviewWithItems,
  type AccountLinkingPolicy,
  type AdminApiToken,
  type AdminApiTokenStatus,
  type AdminAuditEvent,
  type AlertChannelDeliveryEntry,
  type AlertChannelDeliveryMap,
  type AlertChannelDeliveryStatus,
  type AlertChannelHealthSummary,
  type AllowanceSource,
  type AuthPhase,
  type BillingPeriodClosure,
  type BillingPeriodClosureSnapshot,
  type BillingPeriodClosureStatus,
  type BudgetAlertEvent,
  type BudgetCounterSnapshotEntry,
  type BudgetCounterSnapshotScopeType,
  type BudgetDecision,
  type BudgetEnforcementMode,
  type BudgetPolicy,
  type BusinessUnit,
  type CodexReasoningEffort,
  type CommitmentPool,
  type CommitmentPoolStatus,
  type CommitmentType,
  type CreateAccessReviewCampaignInput,
  type CreateBUInput,
  type CreateCommitmentPoolInput,
  type CreateEvalSuiteInput,
  type CreateIdpGroupMappingInput,
  type CreateIdpSourceInput,
  type CreateModelCatalogInput,
  type PendingDeveloperAllowanceDefault,
  type CreateModelPricingHistoryInput,
  type CreateOrgInput,
  type CreatePartnerFederationInput,
  type CreateServiceAccountInput,
  type CreateTeamInput,
  type CreateUserInput,
  type CrossSourceOffboardPolicy,
  type DecideAccessReviewItemInput,
  type DeploymentProfile,
  type DisplayCurrency,
  type EffortLevel,
  type EnforcementScope,
  type EnrolledDevice,
  type EnrolledDeviceStatus,
  type EvalCase,
  type EvalCaseBaseline,
  type EvalCostHistoryRow,
  type EvalEffort,
  type EvalExecutionMode,
  type EvalExecutiveVerdict,
  type EvalFailureCode,
  type EvalGrading,
  type EvalJudgeMode,
  type EvalRun,
  type EvalRunStatus,
  type EvalRunnerState,
  type EvalSetting,
  type EvalSourceMode,
  type EvalSuite,
  type EvalTaskFile,
  type EvalTestRunner,
  type EvalTrial,
  type EvalTrialChecks,
  type EvalTrialStatus,
  type EvalTrialToolCall,
  type EvalTrialToolResult,
  type EvalTrialTurn,
  type EvalWorkspaceFile,
  type ExpertRubricScore,
  type HallucinationEvidence,
  type FinOpsAnomaly,
  type FinOpsAnomalySeverity,
  type FinOpsAnomalyStatus,
  type FinOpsAnomalyType,
  type FinOpsEvent,
  type FinOpsStatusClass,
  type FinOpsWorkflowType,
  type HourlyDemandPoint,
  type IdpConfig,
  type IdpGroupMapping,
  type IdpLiveTestStatus,
  type IdpProvider,
  type IdpRoleManagementMode,
  type IdpSourceConfig,
  type IssuedKey,
  type LaptopSafetyPolicy,
  type ModelArmorToolResultPiAction,
  type ModelArmorVerdict,
  type ModelBillingReconciliation,
  type ModelCatalogEntry,
  type ModelDeploymentBackend,
  type ModelEgressBoundary,
  type ModelLifecycleStatus,
  type ModelLiveTestStatus,
  type ModelPricingHistoryEntry,
  type ModelProvider,
  type ModelWireProtocol,
  type MultiIdpConflictPolicy,
  type OnboardingState,
  type OpsSettings,
  type Organization,
  type PartnerFederationConfig,
  type PartnerVerificationMethod,
  type PrimaryDistributionChannel,
  type ProviderCredential,
  type ProviderCredentialStatus,
  type ProviderCredentialStorageMode,
  type ScopeDeleteImpact,
  type ScopeType,
  type ServiceAccount,
  type ServiceAccountStatus,
  type SocAuditEvent,
  type SocCaseTriage,
  type SocTriageStatus,
  type AdminChangeKind,
  type Team,
  type TopUpGrant,
  type TopUpRequest,
  type TopUpScopeType,
  type TopUpStatus,
  type ToolCategory,
  type ToolEventKind,
  type ToolExecutionStatus,
  type ToolTelemetrySource,
  type ToolUsageEvent,
  type TopUpTargetPeriod,
  type TraceSpan,
  type UpdateBUInput,
  type UpdateEvalSuiteInput,
  type UpdateIdpConfigInput,
  type UpdateIdpGroupMappingInput,
  type UpdateIdpSourceInput,
  type UpdateModelCatalogInput,
  type UpdateOpsSettingsInput,
  type UpdateOrgInput,
  type UpdatePartnerFederationInput,
  type UpdateServiceAccountInput,
  type UpdateTeamInput,
  type AlertsByDaySeries,
  type AttributionDimension,
  type DeepDiveFilter,
  type PromptLengths,
  type SpendByModelDaySeries,
  type TopupsByDaySeries,
  type UpdateUserInput,
  type UnlinkedLocalUserSample,
  type UnmappedUserPolicy,
  type UpsertBillingPeriodClosureInput,
  type UpsertBudgetPolicyInput,
  type UpdateFinOpsAnomalyPatch,
  type UpsertFinOpsAnomalyInput,
  type UpsertSocCaseTriageInput,
  type User,
  type UserIdentityLink,
  type UserIdentityLinkStatus,
  type UserOffboardImpact,
  type UserRole,
  type UserStatus,
  type UserStatusSource,
  type UserTeamMembership,
  type UserTeamMembershipSource,
  type UserTeamMembershipType,
  clientSurfaceSpellings,
  resolveModelAlias,
} from '@agy/shared';
import {
  adminChangeKindClause,
  adminChangesQuery,
  alertsByDayQuery,
  anomaliesByDayQuery,
  buildAlertsByDaySeries,
  buildPromptLengthsFromGroups,
  buildSpendByModelDaySeries,
  buildTopupsByDaySeries,
  mapAdminChangeGroup,
  findingsQuery,
  outcomesQuery,
  promptLengthsQuery,
  recordStampsQuery,
  spendByModelDayQuery,
  spendGroupsQuery,
  toAlertDayThresholdRows,
  toAnomalyDayRows,
  toFindingGroups,
  toOutcomeGroups,
  toPromptLengthGroups,
  toSpendGroups,
  toTopupDayStatusRows,
  toTopupDecisionLatencyRows,
  toWeekHours,
  topupDecisionLatencyQuery,
  topupsByDayQuery,
  weekHoursQuery,
  type FindingFilter,
  type FindingGroupRow,
  type OutcomeGroupRow,
  type OutcomeGrouping,
  type ActiveDeviceGroup,
  type PromptLengthGroupRow,
  type RecordStamp,
  type RecordStampSource,
  type SeriesDialect,
  type SeriesFilter,
  type SeriesQuery,
  type SpendGroupKey,
  type SpendGroupRow,
  type WeekHourRow,
  APP_KEY_SQL,
  type AdminChangeGroupRow,
} from './seriesQueries.js';
import {
  SQLITE_DEEP_DIVE_DIALECT,
  runDeepDiveAttribution,
  runDeepDiveCohorts,
  runDeepDiveCompare,
  runDeepDiveGovernance,
  runDeepDiveReliability,
  runDeepDiveRunway,
  runDeepDiveSessions,
  runGatewaySloSummary,
  runPersonalDeepDive,
  runToolDeepDiveDiagnostics,
  type DeepDiveAttributionData,
  type DeepDiveCohortsData,
  type DeepDiveCompareData,
  type DeepDiveDbAdapter,
  type DeepDiveGovernanceData,
  type DeepDiveReliabilityData,
  type DeepDiveRunwayData,
  type DeepDiveRunwayOptions,
  type DeepDiveSessionsData,
  type ExtendedGatewaySloSummary,
  type GatewaySloScopeOptions,
  type GovernanceBacktestOptions,
  type PersonalDeepDiveResult,
  type ToolDeepDiveDiagnosticsData,
} from './deepDiveQueries.js';
import {
  runDaySpend,
  runModelEfforts,
  runScopeMonths,
  runSessionLengths,
  type DaySpendRow,
  type ModelEffortRow,
  type MonthStart,
  type ScopeMonthRow,
  type SessionLengthRow,
} from './pathQueries.js';

export type {
  DeepDiveAttributionData,
  DeepDiveCohortsData,
  DeepDiveCompareData,
  DeepDiveGovernanceData,
  DeepDiveReliabilityData,
  DeepDiveRunwayData,
  DeepDiveRunwayOptions,
  DeepDiveSessionsData,
  ExtendedGatewaySloSummary,
  GatewaySloScopeOptions,
  GovernanceBacktestOptions,
  PersonalDeepDiveResult,
  PromptLengthGroupRow,
  ToolDeepDiveDiagnosticsData,
};

export interface ScopeAggregate {
  spendMicroUsd: number;
  requestCount: number;
  downgradedCount: number;
  blockedCount: number;
}

export interface ScopeSpendRollup {
  monthlyByUser: Map<string, ScopeAggregate>;
  dailyByUser: Map<string, number>;
  monthlyByTeam: Map<string, ScopeAggregate>;
  monthlyByBu: Map<string, ScopeAggregate>;
  monthlyByOrg: Map<string, ScopeAggregate>;
}

export interface DailySpendAggregateRow {
  date: string;
  provider: string;
  costMicroUsd: number;
  cacheSavingsUsd: number;
  requestCount: number;
}

export interface ModelSpendAggregateRow {
  modelId: string;
  provider: ModelProvider;
  requestCount: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  cacheSavingsUsd: number;
}

export interface CreateTopUpRecordInput {
  requestId?: string;
  requesterUserId: string;
  /** Immutable actor user ID (or PAT owner ID) who actually submitted the request (SoD audit). */
  submittedByUserId?: string | null;
  scopeType: TopUpScopeType;
  scopeId: string;
  requestedUsd: number;
  durationDays: number;
  targetPeriod?: TopUpTargetPeriod;
  justification: string;
  status?: TopUpStatus;
  approverEmail?: string | null;
  decisionNote?: string | null;
  decidedAt?: string | null;
  expiresAt?: string | null;
  escalationStage?: number;
  lastEscalatedAt?: string | null;
  createdAt?: string;
}

export interface CreateIssuedKeyRecordInput {
  keyId?: string;
  userId: string;
  keyPrefix: string;
  litellmKeyHash: string;
  keyAlias: string;
  authPhase: AuthPhase;
  expiresAt: string;
  revokedAt?: string | null;
  revokedReason?: string | null;
  createdAt?: string;
}

export interface UsageAnalyticsFilter {
  orgId?: string;
  buId?: string;
  teamId?: string;
  userId?: string;
  sinceIso: string;
  /** End of the window, not included. Without it the window runs up to now. */
  untilIso?: string;
  provider?: string;
  modelId?: string;
  clientSurface?: string;
  repoSlug?: string;
  projectTag?: string;
  workflowType?: string;
}

export interface UsageAnalyticsBucketRow {
  usageDate: string;
  orgId: string;
  buId: string;
  teamId: string;
  userId: string;
  userEmail: string;
  clientSurface: string;
  requestedModel: string;
  servedModel: string;
  budgetAction: BudgetDecision;
  requestCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  estimatedUsd: number;
  /**
   * True when the source recorded what these calls cost, including zero for a call that was
   * blocked or failed. Only rows without a recorded cost are priced from their tokens.
   */
  hasSettledCost?: boolean;
  /** Sum of positive request latencies (ms) for exact additive tok/s & TPM calculation */
  totalLatencyMs?: number;
  /** Origin telemetry source when aggregated across 3 PAYG sources */
  telemetrySource?: 'custom_logs' | 'litellm' | 'antigravity_direct';
  /** Caller authentication path (`gateway_key` vs direct `cloud_identity` / `wif`) */
  authMethod?: 'gateway_key' | 'cloud_identity' | 'wif';
}

export interface EfficiencySignalRow {
  servedModel: string;
  requestedModel: string;
  requestCount: number;
  over100kRequests: number;
  over100kUsd: number;
  over200kRequests: number;
  over200kUsd: number;
  over272kRequests: number;
  over272kUsd: number;
  totalUsd: number;
  status400Count: number;
  status403Count: number;
  status429Count: number;
  status499Count: number;
  status5xxCount: number;
  totalInputTokens: number;
}

export interface RawRunawayBurstRow {
  userId: string;
  userEmail: string;
  buId: string;
  teamId: string;
  hourIso: string;
  requestCount: number;
  spendUsd: number;
  avgInputTokens: number;
  errorCount: number;
  topModel: string;
  sampleTraceId: string | null;
}

export interface RunawayBurstThresholdOptions {
  minHourlyUsd: number;
  minHourlyRequests: number;
  limit?: number;
}

export interface AttributionDimensionRow {
  key: string;
  label: string;
  requestCount: number;
  totalTokens: number;
  totalUsd: number;
  sharePct: number;
  activeUsersCount: number;
  conversationCount: number;
}

export interface UsageAttributionSummary {
  byRepo: AttributionDimensionRow[];
  byProject: AttributionDimensionRow[];
  byWorkflow: AttributionDimensionRow[];
}

export interface AiCoeOutcomesSummary {
  completedRequests: number;
  erroredRequests: number;
  errorLoopWasteUsd: number;
  costPerCompletedRequestUsd: number;
  successRatePct: number;
}

export interface AttributionAndOutcomes {
  attribution: UsageAttributionSummary;
  aiCoeOutcomes: AiCoeOutcomesSummary;
}

export type AttributionFilter = UsageAnalyticsFilter;

/** One line of a grouped attribution query, before labels and shares are added. */
export interface AttributionGroup {
  key: string;
  requestCount: number;
  totalTokens: number;
  totalUsd: number;
  peopleCount: number;
  conversationCount: number;
}

export interface AttributionTotals {
  requestCount: number;
  completedRequests: number;
  totalUsd: number;
  /** Cost of every call that did not complete. */
  erroredUsd: number;
}

/** How many lines of each attribution list are returned, highest spend first. */
export const ATTRIBUTION_REPO_LIMIT = 20;
export const ATTRIBUTION_PROJECT_LIMIT = 20;
export const ATTRIBUTION_WORKFLOW_LIMIT = 10;

const WORKFLOW_TYPE_LABELS: Record<string, string> = {
  interactive_ide: 'Interactive IDE',
  ci_agent: 'CI Agent',
  background_subagent: 'Background Subagent',
  api: 'API',
};

/** Turns grouped query results into the attribution and outcomes blocks of the usage response. */
export function summarizeAttribution(
  totals: AttributionTotals,
  groups: {
    byRepo: readonly AttributionGroup[];
    byProject: readonly AttributionGroup[];
    byWorkflow: readonly AttributionGroup[];
  },
): AttributionAndOutcomes {
  const completedRequests = totals.completedRequests;
  const erroredRequests = Math.max(0, totals.requestCount - completedRequests);
  const toRows = (
    rows: readonly AttributionGroup[],
    labels: Record<string, string> = {},
  ): AttributionDimensionRow[] =>
    rows.map((g) => ({
      key: g.key,
      label: labels[g.key] ?? (g.key === 'unattributed' ? 'Unattributed' : g.key),
      requestCount: g.requestCount,
      totalTokens: Math.round(g.totalTokens),
      totalUsd: Number(g.totalUsd.toFixed(6)),
      sharePct:
        totals.totalUsd > 0
          ? Number(((g.totalUsd / totals.totalUsd) * 100).toFixed(1))
          : totals.requestCount > 0
            ? Number(((g.requestCount / totals.requestCount) * 100).toFixed(1))
            : 0,
      activeUsersCount: g.peopleCount,
      conversationCount: g.conversationCount,
    }));

  return {
    attribution: {
      byRepo: toRows(groups.byRepo),
      byProject: toRows(groups.byProject),
      byWorkflow: toRows(groups.byWorkflow, WORKFLOW_TYPE_LABELS),
    },
    aiCoeOutcomes: {
      completedRequests,
      erroredRequests,
      errorLoopWasteUsd: Number(totals.erroredUsd.toFixed(4)),
      costPerCompletedRequestUsd:
        completedRequests > 0 ? Number((totals.totalUsd / completedRequests).toFixed(6)) : 0,
      successRatePct:
        totals.requestCount > 0
          ? Number(((completedRequests / totals.requestCount) * 100).toFixed(1))
          : 0,
    },
  };
}

export function emptyAttribution(): AttributionAndOutcomes {
  return summarizeAttribution(
    { requestCount: 0, completedRequests: 0, totalUsd: 0, erroredUsd: 0 },
    { byRepo: [], byProject: [], byWorkflow: [] },
  );
}

/**
 * Leaves out the checks an admin runs when adding a model. They are kept in the request log but
 * are not anyone's usage. The wording works on SQLite and PostgreSQL.
 */
export const EXCLUDE_MODEL_CHECKS_SQL = `substr(lower(COALESCE(served_model, '')), 1, 12) <> '__agy_probe_'
           AND substr(lower(COALESCE(requested_model, '')), 1, 12) <> '__agy_probe_'
           AND lower(COALESCE(client_surface, '')) <> 'ops-model-preflight'`;

/** Evaluations are paid by the team, business unit and organization, not by a person's allowance. */
export const EXCLUDE_EVALUATIONS_SQL = `lower(COALESCE(client_surface, '')) <> 'ops-eval-runner'`;

/**
 * A request that prompt protection blocked. The local simulator records these with status 400 and
 * the budget it checked, so the two rules that also answer 400 are named instead.
 */
export const PROTECTED_REQUEST_SQL = `COALESCE(http_status, 200) = 400
                    AND COALESCE(triggered_scope, '') NOT IN ('tool_governance', 'request_limits')`;

/** A call completed when it returned a success status and was not stopped by a budget. */
export const COMPLETED_REQUEST_SQL = `COALESCE(http_status, 200) BETWEEN 200 AND 299 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'`;

export const ATTRIBUTION_KEY_SQL = {
  repo: "COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed')",
  project: "COALESCE(NULLIF(TRIM(project_tag), ''), 'unattributed')",
  workflow: "COALESCE(NULLIF(TRIM(workflow_type), ''), 'interactive_ide')",
} as const;

export interface UtcOffsetStep {
  fromIso: string;
  offsetMinutes: number;
}

declare module '@agy/shared' {
  interface TopUpGrant {
    targetPeriod?: TopUpTargetPeriod | null;
  }
  interface TopUpRequest {
    submittedByUserId?: string | null;
  }
  interface ServiceAccount {
    revokedBefore?: string | null;
  }
  interface UpdateServiceAccountInput {
    revokedBefore?: string | null;
  }
}

export const DEFAULT_REPO_LIST_LIMIT = 10_000;
export const MAX_REPO_LIST_LIMIT = 50_000;
export const MAX_REPO_LIST_OFFSET = 100_000;

export const DEFAULT_USER_MONTHLY_USD_FALLBACK =
  DEFAULT_OPS_SETTINGS.defaultUserMonthlyUsdLimit ?? DEFAULT_MEMBER_MONTHLY_USD_LIMIT;
export const DEFAULT_USER_DAILY_USD_FALLBACK =
  DEFAULT_OPS_SETTINGS.defaultUserDailyUsdLimit ?? DEFAULT_MEMBER_DAILY_USD_LIMIT;

export function clampRepoLimit(
  raw: number | undefined,
  defaultLimit = DEFAULT_REPO_LIST_LIMIT,
  maxLimit = MAX_REPO_LIST_LIMIT,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return defaultLimit;
  }
  return Math.min(maxLimit, Math.max(1, Math.floor(raw)));
}

export function clampRepoOffset(
  raw: number | undefined,
  maxOffset = MAX_REPO_LIST_OFFSET,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.min(maxOffset, Math.floor(raw));
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function isTeamCohortExpired(expiresAt: string | null | undefined, nowMs: number): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export interface CancelOrRevokeTopUpOptions {
  allowedStatuses?: ReadonlyArray<'pending' | 'approved'>;
}

export interface RebalanceScopeRef {
  scopeType: ScopeType;
  scopeId: string;
}

export interface RevocationOutboxEntry {
  id: string;
  kind: string;
  targetId: string;
  payloadJson: string;
  attempts: number;
  lastError: string | null;
  nextRetryAt: string;
  createdAt: string;
}

export interface EnqueueRevocationOutboxInput {
  id?: string;
  kind: string;
  targetId: string;
  payload?: Record<string, unknown> | string;
  lastError?: string | null;
  nextRetryAt?: string;
}

export interface PruneExpiredAuthAndTelemetryParams {
  nowIso: string;
  inactiveKeyCutoffIso?: string;
  finopsCutoffIso?: string;
  toolUsageCutoffIso?: string;
  traceSpansCutoffIso?: string;
  budgetAlertsCutoffIso?: string;
  batchSize?: number;
  maxBatchesPerTable?: number;
}

export interface PruneExpiredAuthAndTelemetryResult {
  samlAssertionReplays: number;
  partnerAssertionJtis: number;
  partnerSsoCodes: number;
  brokerEnrollments: number;
  inactiveIssuedKeys: number;
  traceSpans: number;
  finopsEvents: number;
  toolUsageEvents: number;
  budgetAlerts: number;
}

/**
 * Lists how far a time zone is from UTC since a given moment: one entry, plus one for each clock
 * change. Both databases group requests by local day from this list, so a request made late in the
 * evening counts on the same day in every report. Empty for UTC.
 */
export function listUtcOffsetSteps(
  timeZone: string | null | undefined,
  sinceIso: string,
  now: Date = new Date(),
): UtcOffsetStep[] {
  const zone = timeZone?.trim();
  if (!zone || zone === 'UTC') return [];
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
  } catch {
    return [];
  }
  const minuteMs = 60_000;
  const stepMs = 7 * 86_400_000;
  const offsetAt = (ms: number): number => {
    const part: Record<string, number> = {};
    for (const { type, value } of format.formatToParts(new Date(ms))) part[type] = Number(value);
    const localMs = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
    return Math.round((localMs - Math.floor(ms / minuteMs) * minuteMs) / minuteMs);
  };

  const endMs = now.getTime() + 2 * 86_400_000;
  const minStartMs = now.getTime() - 10 * 366 * 86_400_000;
  const parsedStart = Date.parse(sinceIso);
  let cursor = Number.isFinite(parsedStart)
    ? Math.max(minStartMs, Math.min(parsedStart, endMs))
    : Math.max(minStartMs, endMs - 400 * 86_400_000);
  let offset = offsetAt(cursor);
  const steps: UtcOffsetStep[] = [
    { fromIso: new Date(cursor).toISOString(), offsetMinutes: offset },
  ];
  while (cursor < endMs) {
    const next = Math.min(cursor + stepMs, endMs);
    const nextOffset = offsetAt(next);
    if (nextOffset !== offset) {
      let before = cursor;
      let after = next;
      while (after - before > minuteMs) {
        const middle =
          before + Math.max(1, Math.floor((after - before) / 2 / minuteMs)) * minuteMs;
        if (offsetAt(middle) === offset) before = middle;
        else after = middle;
      }
      const changeMs = Math.floor(after / minuteMs) * minuteMs;
      steps.push({ fromIso: new Date(changeMs).toISOString(), offsetMinutes: nextOffset });
      offset = nextOffset;
    }
    cursor = next;
  }
  return steps;
}

/**
 * SQL for the minutes to add to `event_ts` to get local time. `toLiteral` writes one moment and
 * `toValue` one offset in the database's own syntax. The values come from `listUtcOffsetSteps`,
 * never from a request.
 */
export function utcOffsetCaseSql(
  steps: readonly UtcOffsetStep[],
  toLiteral: (iso: string) => string,
  toValue: (minutes: number) => string,
): string {
  if (steps.length <= 1) return toValue(steps[0]?.offsetMinutes ?? 0);
  const branches = steps
    .slice(1)
    .reverse()
    .map((s) => `WHEN event_ts >= ${toLiteral(s.fromIso)} THEN ${toValue(s.offsetMinutes)}`)
    .join(' ');
  return `CASE ${branches} ELSE ${toValue(steps[0].offsetMinutes)} END`;
}

export interface ToolUsageQueryFilter {
  orgId?: string;
  buId?: string;
  teamId?: string;
  userId?: string;
  sinceIso?: string;
  untilIso?: string;
  fromIso?: string;
  toIso?: string;
  toolCategory?: ToolCategory;
  mcpServer?: string;
  status?: ToolExecutionStatus;
  telemetrySource?: ToolTelemetrySource;
  eventKind?: ToolEventKind;
  repoSlug?: string;
  projectTag?: string;
  workflowType?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface InferenceToolTokenSummary {
  totalRequests: number;
  totalInputTokens: number;
  totalSchemaEstTokens: number;
  totalEstimatedUsd: number;
}

export interface EnrolledDeviceRecord extends EnrolledDevice {
  publicJwkJson: string;
  refreshTokenHash: string;
  prevRefreshTokenHash: string | null;
  prevRefreshRotatedAt: string | null;
  consumedRefreshTokenHashes: string[];
  refreshFamilyId: string;
  refreshExpiresAt: string;
}

export interface CreateEnrolledDeviceInput {
  deviceId?: string;
  userId: string;
  deviceName: string;
  os: string;
  arch: string;
  clientVersion: string;
  publicJwkJson: string;
  jwkThumbprint: string;
  refreshTokenHash: string;
  refreshFamilyId?: string;
  refreshExpiresAt: string;
  createdAt?: string;
  lastSeenAt?: string;
}

export interface ListEnrolledDevicesFilter {
  status?: 'all' | EnrolledDeviceStatus;
  buId?: string;
  teamId?: string;
  userId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface ListEnrolledDevicesResult {
  items: EnrolledDevice[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface RotateDeviceRefreshTokenInput {
  expectedRefreshTokenHash?: string;
  newRefreshTokenHash: string;
  newRefreshExpiresAt: string;
  lastSeenAt?: string;
  clientVersion?: string;
  /**
   * When true, preserves `prevRefreshTokenHash`, `prevRefreshRotatedAt`, and
   * `consumedRefreshTokenHashes` while updating `refreshTokenHash` (used when
   * retrying `prevRefreshTokenHash` after an unconfirmed/dropped rotation reply).
   */
  keepPrevRefreshTokenHash?: boolean;
}

export type BrokerEnrollmentStatus = 'pending' | 'approved' | 'consumed' | 'expired';

export interface BrokerEnrollmentRecord {
  enrollmentId: string;
  userCode: string | null;
  deviceName: string;
  os: string;
  arch: string;
  clientVersion: string;
  publicJwkJson: string;
  jwkThumbprint: string;
  codeChallenge: string;
  status: BrokerEnrollmentStatus;
  approvedUserId: string | null;
  exchangeCode: string | null;
  bootstrapCodeHash: string | null;
  bootstrapTeamId: string | null;
  requestIpPrefix?: string | null;
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

export interface CreateBrokerEnrollmentInput {
  enrollmentId?: string;
  userCode?: string | null;
  deviceName?: string;
  os?: string;
  arch?: string;
  clientVersion?: string;
  publicJwkJson?: string;
  jwkThumbprint?: string;
  codeChallenge?: string;
  status?: BrokerEnrollmentStatus;
  approvedUserId?: string | null;
  exchangeCode?: string | null;
  bootstrapCodeHash?: string | null;
  bootstrapTeamId?: string | null;
  requestIpPrefix?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface PartnerSsoCodeRecord {
  codeHash: string;
  userId: string;
  enrollmentId: string | null;
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

export interface CreatePartnerSsoCodeInput {
  codeHash: string;
  userId: string;
  enrollmentId?: string | null;
  expiresAt: string;
  createdAt?: string;
}

export interface UpdateIdpSyncDiagnosticsInput {
  lastSyncMode: string | null;
  lastSyncGroupsDiscovered: number | null;
  lastOffboardSkippedReason: string | null;
  lastSyncAt?: string | null;
  lastSyncFailedAt?: string | null;
  lastSyncError?: string | null;
}

export interface RecordIdpLiveTestResultInput {
  testedAt: string;
  status: IdpLiveTestStatus;
  summary: string;
  sourceId?: string | null;
}

export interface RecordIdpSourceSsoVerificationInput {
  verifiedAt?: string;
  isOrgAdmin: boolean;
  email: string;
}

export interface UserMfaState {
  secretEnc: string | null;
  enabled: boolean;
  lastUsedStep: number | null;
  recoveryCodeHashes: string[];
}

export interface UserDirectoryFacetSummaryFilter {
  orgId?: string;
  buId?: string;
  teamId?: string;
  includeSecondaryTeamMembers?: boolean;
}

export interface UserDirectoryFacetSummary {
  total: number;
  active: number;
  suspended: number;
  offboarded: number;
  conflictCount: number;
  customCapCount: number;
  mfaEnrolledCount: number;
  byRole: Record<string, number>;
  byProvider: Record<string, number>;
  byBu: Array<{ buId: string; buName: string; activeCount: number; totalCount: number }>;
}

export interface UnlinkedLocalUsersAndDevicesSummary {
  unlinkedLocalUsersCount: number;
  unlinkedLocalUsersSample: UnlinkedLocalUserSample[];
  unlinkedLocalDeviceCount: number;
  unlinkedLocalUserIds: string[];
}

export type UpdateIdpSourcePatch = UpdateIdpSourceInput & {
  lastVerifiedSsoAt?: string | null;
  lastVerifiedAdminSsoAt?: string | null;
  lastVerifiedAdminSsoEmail?: string | null;
  lastLiveTestAt?: string | null;
  lastLiveTestStatus?: IdpLiveTestStatus | null;
  lastLiveTestSummary?: string | null;
  lastSyncAt?: string | null;
  lastSyncMode?: string | null;
  lastSyncGroupsDiscovered?: number | null;
  lastOffboardSkippedReason?: string | null;
  lastSyncFailedAt?: string | null;
  lastSyncError?: string | null;
};

export interface UpsertUserIdentityInput {
  userId: string;
  sourceId?: string | null;
  idpProvider: IdpProvider;
  idpSubject: string;
  externalEmail: string;
  emailVerified?: boolean;
  isAuthoritative?: boolean;
  status?: UserIdentityLinkStatus;
  lastGroups?: string[];
  lastSeenAt?: string;
  /** Set explicitly to `true` only when intentionally reassigning an existing identity link to another user or source. */
  allowRelink?: boolean;
}

export interface UpdateUserIdentityStatusPatch {
  status?: UserIdentityLinkStatus;
  isAuthoritative?: boolean;
  lastGroups?: string[];
  lastSeenAt?: string;
}

export interface ApproveBrokerEnrollmentInput {
  approvedUserId: string;
  exchangeCode: string;
}

/**
 * Persistence input for creating a `provider_credentials` metadata row.
 * Strictly excludes plaintext `apiKey` material — raw external keys are never
 * stored in the Control Plane database.
 */
export interface CreateProviderCredentialRecordInput {
  credentialId?: string;
  name: string;
  provider: ModelProvider;
  storageMode: ProviderCredentialStorageMode;
  secretManagerRef?: string | null;
  maskedKeyPreview?: string | null;
  keyFingerprintSha256?: string | null;
  litellmCredentialName?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  status?: ProviderCredentialStatus;
  lastTestedAt?: string | null;
  lastTestStatus?: 'passed' | 'failed' | null;
  lastTestMessage?: string | null;
  rotatedAt?: string | null;
  expiresAt?: string | null;
  createdBy?: string | null;
  createdAt?: string;
}

/**
 * Persistence patch for updating a `provider_credentials` metadata row.
 * Strictly excludes plaintext `apiKey` material.
 */
export interface UpdateProviderCredentialRecordInput {
  name?: string;
  provider?: ModelProvider;
  storageMode?: ProviderCredentialStorageMode;
  secretManagerRef?: string | null;
  maskedKeyPreview?: string | null;
  keyFingerprintSha256?: string | null;
  litellmCredentialName?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  status?: ProviderCredentialStatus;
  lastTestedAt?: string | null;
  lastTestStatus?: 'passed' | 'failed' | null;
  lastTestMessage?: string | null;
  rotatedAt?: string | null;
  expiresAt?: string | null;
}

export interface CreateAdminApiTokenRecordInput {
  tokenId?: string;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  role: UserRole;
  buId?: string | null;
  teamId?: string | null;
  scopes?: string[];
  ownerUserId?: string | null;
  expiresAt?: string | null;
  createdAt?: string;
}

export interface CreateAccessReviewItemSeed {
  itemId?: string;
  userId: string;
  userEmail: string;
  displayName: string;
  buId: string;
  teamId: string;
  currentRole: UserRole;
  currentStatus: UserStatus;
  activeKeyCount?: number;
  activeDeviceCount?: number;
}

export interface ListTopUpRequestsFilter {
  status?: TopUpStatus;
  scopeType?: TopUpScopeType;
  scopeId?: string;
  requesterUserId?: string;
  limit?: number;
  offset?: number;
}

export const DEFAULT_TOPUP_LIST_LIMIT = 10_000;

export function normalizeTopUpPagination(filter?: {
  limit?: number;
  offset?: number;
}): { limit: number; offset: number } {
  const limit =
    filter?.limit !== undefined && Number.isFinite(filter.limit)
      ? Math.max(0, Math.min(DEFAULT_TOPUP_LIST_LIMIT, Math.floor(filter.limit)))
      : DEFAULT_TOPUP_LIST_LIMIT;
  const offset =
    filter?.offset !== undefined && Number.isFinite(filter.offset)
      ? Math.max(0, Math.floor(filter.offset))
      : 0;
  return { limit, offset };
}

export interface HasAutoApprovedTopUpInPeriodParams {
  /** Target scope ID (the user ID when `scopeType` is omitted or `'user'`). */
  userId: string;
  sinceIso: string;
  untilIso?: string;
  scopeType?: string;
}

export type {
  AlertChannelDeliveryEntry,
  AlertChannelDeliveryMap,
  AlertChannelDeliveryStatus,
  AlertChannelHealthSummary,
  UpdateFinOpsAnomalyPatch,
};

export interface CloseAllOpenAnomaliesFilter {
  buId?: string;
  closedBy: string;
  reason: string;
}

export interface ListBudgetAlertsFilter {
  limit?: number;
  offset?: number;
  acknowledged?: boolean;
  /** Filters by exact `EnforcementScope` values or short `ScopeType` aliases (`org`, `bu`, `team`, `user`). */
  scopeTypes?: readonly string[];
  sinceIso?: string;
  fromIso?: string;
  toIso?: string;
  search?: string;
  rbacScope?:
    | { role: 'bu_admin'; buId: string }
    | { role: 'team_manager'; teamId: string };
}

export const PERSONAL_ALERT_SCOPE_TYPES = ['user_daily', 'user_monthly', 'user'] as const;

export const DEFAULT_CHANNEL_HEALTH_WINDOW_MS = 7 * 24 * 60 * 60_000;

export function expandBudgetAlertScopeTypes(scopeTypes: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const raw of scopeTypes) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized === 'org') {
      expanded.add('org_monthly');
      expanded.add('org');
    } else if (normalized === 'bu') {
      expanded.add('bu_monthly');
      expanded.add('bu');
    } else if (normalized === 'team') {
      expanded.add('team_monthly');
      expanded.add('team');
    } else if (normalized === 'user') {
      expanded.add('user_daily');
      expanded.add('user_monthly');
      expanded.add('user');
    } else {
      expanded.add(normalized);
    }
  }
  return Array.from(expanded);
}

export function mergeAnomalyCloseDetail(
  existingDetailJson: string | null,
  meta: { reason: string; closedBy: string; closedAt: string },
): string {
  let base: Record<string, unknown> = {};
  if (existingDetailJson) {
    try {
      const parsed: unknown = JSON.parse(existingDetailJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  }
  base.closedReason = meta.reason;
  base.closedBy = meta.closedBy;
  base.closedAt = meta.closedAt;
  return JSON.stringify(base);
}

export function normalizeDeliveryError(error: string | undefined): string | null {
  if (typeof error !== 'string') return null;
  const trimmed = error.trim();
  if (!trimmed) return null;
  return trimmed.length > 2_000 ? trimmed.slice(0, 2_000) : trimmed;
}

export function evalTrialDiffHasFiles(diff: string): boolean {
  if (!diff) return false;
  const head = diff.slice(0, 2048);
  return head.includes('diff --git') || head.includes('+++ ');
}

export const EVAL_TRIAL_LIGHTWEIGHT_COLUMNS_SQL = [
  't.trial_id',
  't.run_id',
  't.case_id',
  't.model_id',
  't.effort',
  't.attempt',
  't.status',
  't.claimed_by',
  't.heartbeat_at',
  't.served_model',
  't.was_downgraded',
  't.model_armor_verdict',
  't.error_code',
  't.block_category',
  't.turns_count',
  't.steps_count',
  't.observed_efforts_json',
  't.tool_calls_count',
  't.tool_errors_count',
  't.input_tokens',
  't.cached_tokens',
  't.output_tokens',
  't.thinking_tokens',
  't.cost_usd',
  't.latency_ms',
  't.ttft_ms',
  't.compile_passed',
  't.tests_passed',
  't.tests_total',
  't.tests_failed_json',
  't.hallucination_count',
  't.hallucinations_json',
  't.deterministic_score',
  't.judge_score',
  't.judge_rubric_json',
  't.composite_score',
  'NULL AS final_diff',
  'NULL AS final_output_text',
  't.failure_reason',
  't.explanation',
  't.failure_code',
  't.checks_json',
  't.recheck_state',
].join(', ');

export interface SocFindingMetadataRow {
  auditId: string;
  eventTs: string;
  userEmail: string;
  buId: string;
  teamId: string;
  servedModel: string;
  modelArmorVerdict: ModelArmorVerdict;
  detectedFindings: string[];
  triageStatus: SocTriageStatus | null;
  isTest?: boolean;
  isEval?: boolean;
  testActorEmail?: string | null;
}

export interface CreateAccessReviewCampaignRecordInput extends CreateAccessReviewCampaignInput {
  items?: CreateAccessReviewItemSeed[];
}

export interface UpsertUserMembershipInput {
  userId: string;
  orgId: string;
  buId: string;
  teamId: string;
  membershipType: UserTeamMembershipType;
  scopeRole?: UserRole | null;
  source?: UserTeamMembershipSource;
  idpMappingId?: string | null;
}

export interface DeletedBuLabel {
  buId: string;
  orgId: string;
  name: string;
  costCenter: string;
  deletedAt: string;
}

export interface ListEvalSuitesFilter {
  includeSoc?: boolean;
  includeArchived?: boolean;
  buId?: string | null;
  sourceMode?: EvalSourceMode;
  limit?: number;
  offset?: number;
}

export interface CreateEvalSuiteRecordInput extends CreateEvalSuiteInput {
  createdBy: string;
}

export type UpdateEvalSuiteRecordInput = UpdateEvalSuiteInput;

export interface ListEvalRunsFilter {
  suiteId?: string;
  status?: EvalRunStatus;
  includeSoc?: boolean;
  buId?: string | null;
  limit?: number;
  offset?: number;
}

export interface CreateEvalRunRecordInput {
  runId?: string;
  suiteId: string;
  settings: EvalSetting[];
  /** Tries per task and setting. Default 1. */
  attempts?: number;
  maxBudgetUsd: number;
  /** Default 1.50, or the whole budget when that is lower. */
  maxCostPerAttemptUsd?: number;
  createdBy: string;
  buId?: string | null;
}

export interface UpdateEvalRunRecordInput {
  status?: EvalRunStatus;
  maxBudgetUsd?: number;
  maxCostPerAttemptUsd?: number;
  completedTrials?: number;
  totalCostUsd?: number;
  verdict?: EvalExecutiveVerdict | null;
  finishedAt?: string | null;
  statusReason?: string | null;
  harnessVersion?: string | null;
  runnerState?: EvalRunnerState | null;
  /** Cloud Run execution name. Read it back with `getEvalRunnerInfo`. */
  runnerExecution?: string | null;
}

/** An attempt with no heartbeat for this long goes back in the queue. */
export const EVAL_TRIAL_STALE_MS = 180_000;
/** Extra tries after a lost worker or an infrastructure error. */
export const EVAL_TRIAL_MAX_RETRIES = 2;

/** How long a started runner may take before its first worker asks for work. */
export const EVAL_RUNNER_START_GRACE_MS = 10 * 60_000;
export const EVAL_RUNNER_STOPPED_REASON = 'The test runner stopped before the run was done.';
/** Cost of an attempt that sent no result: its last report, or else its whole limit. */
export const UNREPORTED_TRIAL_COST_SQL = `COALESCE(
               running_cost_usd,
               (SELECT r.max_cost_per_attempt_usd FROM eval_runs r WHERE r.run_id = eval_trials.run_id),
               ${EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD}
             )`;

/** A run whose workers are all gone, with the attempts taken back from them. Revoke their keys. */
export interface QuietEvalRun {
  runId: string;
  recoveredTrialIds: string[];
}

export interface EvalCaseReadOptions {
  /** Only for the runner and server-side scoring. Off by default so tests can't leak. */
  includeHiddenTests?: boolean;
}

export interface EvalRunnerInfo {
  runnerExecution: string | null;
  runnerState: EvalRunnerState | null;
  tokenExpiresAt: string | null;
  maxCostPerAttemptUsd: number;
}

export interface ClaimEvalTrialOptions {
  staleMs?: number;
  harnessVersion?: string | null;
  /** Expected USD cost per attempt held back for concurrency instead of the full per-attempt cap. */
  expectedCostPerAttemptUsd?: number;
}

export type ClaimEvalTrialResult = (
  | {
      state: 'claimed';
      trial: EvalTrial;
      inFlight: number;
      /** Run budget left for this trial after settled spend and other running trials' holdbacks. */
      remainingBudgetUsd?: number;
    }
  | { state: 'wait'; inFlight: number }
  | { state: 'done'; reason: 'finished' | 'spend_limit' | 'inactive' }
) & {
  /** Attempts taken back from a lost worker. Revoke their keys. */
  recoveredTrialIds: string[];
};

export interface ResumeEvalRunOptions {
  /** Updated model-scaled per-attempt cap (clamped to `newMaxBudgetUsd` when the budget rises). */
  maxCostPerAttemptUsd?: number;
  /** Organization hard per-run budget ceiling enforced inside the resume transaction. */
  hardMaxBudgetUsd?: number;
}

export interface SaveEvalTrialResultInput extends UpdateEvalTrialRecordInput {
  runId: string;
  trialId: string;
  workerId: string;
  /** Use `error` for an infrastructure problem: it is retried, then left as `error`. */
  status: 'passed' | 'failed' | 'error' | 'budget_capped';
}

export interface SaveEvalTrialResult {
  /** False when this worker no longer holds the attempt, or already reported it. */
  saved: boolean;
  /** True when the attempt went back in the queue. */
  retrying: boolean;
  trial: EvalTrial | null;
}

export interface EvalStatusCounts {
  passed: number;
  failed: number;
  error: number;
  skipped: number;
  budgetCapped?: number;
}

export interface EvalRecheckMeta {
  active: boolean;
  total: number;
  changed: number;
  actorEmail: string;
  actorRole: string;
  before: EvalStatusCounts;
  /** Trials left unfinished after a failed start, cancel, or lost worker, so retry includes them. */
  retryTrialIds: string[];
}

export interface EvalRecheckCaseUpdate {
  caseId: string;
  hiddenTests: EvalTaskFile[];
  grading: EvalGrading | null;
  testRunner: EvalTestRunner | null;
}

export interface EvalTrialRecheckSummary {
  trialId: string;
  caseId: string;
  status: EvalTrialStatus;
  hasUsableDiff: boolean;
  hasChecks: boolean;
  recheckState: 'waiting' | 'running' | null;
}

export interface EvalRecheckPlan {
  caseUpdates: EvalRecheckCaseUpdate[];
  trialIds: string[];
}

export interface StartEvalRecheckInput {
  runId: string;
  caseUpdates: EvalRecheckCaseUpdate[];
  trialIds: string[];
  actorEmail: string;
  actorRole: string;
  runnerTokenHash?: string;
  runnerTokenExpiresAt?: string;
  allowCaseUpdates?: boolean;
  /** Optional planner evaluated inside the transaction so stale callers cannot overwrite newer state. */
  plan?: (
    cases: readonly EvalCase[],
    trials: readonly EvalTrialRecheckSummary[],
    retryTrialIds: readonly string[],
  ) => EvalRecheckPlan;
}

export type StartEvalRecheckResult =
  | { ok: true; queued: number; run: EvalRun }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'not_eligible'
        | 'already_running'
        | 'nothing_to_do'
        | 'suite_in_use'
        | 'forbidden_suite_update';
    };

export interface CancelEvalRunResult {
  run: EvalRun | null;
  kind: 'run' | 'recheck' | 'none';
}

export const PERMANENT_EVAL_RECHECK_ERROR_CODES = new Set([
  'blocked',
  'diff_not_applied',
  'diff_unusable',
  'downgraded',
  'task_missing',
]);

export interface FinishedEvalRecheck {
  run: EvalRun;
  total: number;
  changed: number;
  actorEmail: string;
  actorRole: string;
  before: EvalStatusCounts;
  after: EvalStatusCounts;
}

export interface MostUsedSettingFilter {
  sinceIso: string;
  minRequests?: number;
}

export interface MostUsedSetting {
  setting: EvalSetting;
  requests: number;
  requestSharePct: number;
}

export interface UpdateEvalTrialRecordInput {
  status?: EvalTrialStatus;
  claimedBy?: string | null;
  heartbeatAt?: string | null;
  servedModel?: string | null;
  wasDowngraded?: boolean;
  modelArmorVerdict?: string | null;
  errorCode?: string | null;
  blockCategory?: string | null;
  turnsCount?: number;
  toolCallsCount?: number;
  toolErrorsCount?: number;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  costUsd?: number;
  latencyMs?: number;
  ttftMs?: number | null;
  compilePassed?: boolean | null;
  testsPassed?: number;
  testsTotal?: number;
  hallucinationCount?: number;
  hallucinations?: HallucinationEvidence[];
  deterministicScore?: number | null;
  judgeScore?: number | null;
  judgeRubric?: ExpertRubricScore | null;
  compositeScore?: number | null;
  finalDiff?: string | null;
  finalOutputText?: string | null;
  failureReason?: string | null;
  stepsCount?: number;
  observedEfforts?: string[];
  testsFailedNames?: string[];
  explanation?: string | null;
  failureCode?: EvalFailureCode | null;
  checks?: EvalTrialChecks | null;
  recheckState?: 'waiting' | 'running' | null;
}

export interface InsertEvalTrialTurnInput {
  turnId?: string;
  trialId: string;
  turnIndex: number;
  requestId?: string | null;
  traceId?: string | null;
  toolCalls: EvalTrialToolCall[];
  toolResults: EvalTrialToolResult[];
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  costUsd: number;
  latencyMs: number;
  modelArmorVerdict?: string | null;
}

export interface RepositoryInitOptions {
  /** Skip DDL when `agy_schema_meta` already matches the current schema version (default: `true`). */
  skipIfVersionMatches?: boolean;
  /**
   * Skip schema DDL when core tables already exist (used by scheduled jobs).
   * Still verifies connectivity and initializes the schema when the database is empty.
   */
  skipSchemaInit?: boolean;
  /** Per-attempt PostgreSQL `SET LOCAL lock_timeout` in milliseconds (default: `2000`). */
  lockTimeoutMs?: number;
  /**
   * Backoff delays in milliseconds between retries after PostgreSQL lock timeout (`55P03`).
   * Total attempts equal `retryDelaysMs.length + 1` (default: `[500, 1000, 2000, 4000]`).
   */
  retryDelaysMs?: readonly number[];
}

export interface BulkDefaultAllowanceUpdateItem {
  scopeId: string;
  monthlyUsdLimit: number;
  monthlyUncapped: boolean;
  dailyUsdLimit: number | null;
}

export interface BulkBudgetThresholdTarget {
  scopeType: ScopeType;
  scopeId: string;
}

export interface BulkBudgetThresholdUpdateInput {
  alertPct1: number;
  downgradePct: number;
  hardStopPct: number;
  updatedBy: string;
}

export interface ControlPlaneRepository {
  readonly driver: 'sqlite' | 'postgres';
  init(opts?: RepositoryInitOptions): Promise<void>;
  close(): Promise<void>;
  ping(timeoutMs?: number): Promise<boolean>;
  withBootstrapLock<T>(fn: () => Promise<T>): Promise<T>;
  tryWithAdvisoryLock?<T>(
    lockKey: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }>;
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  isEmpty(): Promise<boolean>;
  resetAllControlPlaneTables(): Promise<void>;

  // Organizations
  listOrganizations(): Promise<Organization[]>;
  getOrganization(orgId: string): Promise<Organization | null>;
  createOrganization(input: CreateOrgInput): Promise<Organization>;
  updateOrganization(orgId: string, input: UpdateOrgInput): Promise<Organization | null>;
  deleteOrganization(orgId: string): Promise<boolean>;

  // Business Units
  listBusinessUnits(orgId?: string): Promise<BusinessUnit[]>;
  getBusinessUnit(buId: string): Promise<BusinessUnit | null>;
  createBusinessUnit(input: CreateBUInput): Promise<BusinessUnit>;
  updateBusinessUnit(buId: string, input: UpdateBUInput): Promise<BusinessUnit | null>;
  deleteBusinessUnit(
    buId: string,
    options?: { reassignToBuId?: string },
  ): Promise<{
    deleted: boolean;
    reassignedTeams: number;
    reassignedUsers: number;
    reassignedMappings: number;
    reassignedServiceAccounts: number;
    affectedUserIds: string[];
    affectedServiceAccountIds: string[];
  }>;
  getBuDeleteImpact(buId: string): Promise<ScopeDeleteImpact | null>;
  listDeletedBuLabels(): Promise<DeletedBuLabel[]>;

  // Teams
  listTeams(buId?: string): Promise<Team[]>;
  getTeam(teamId: string): Promise<Team | null>;
  createTeam(input: CreateTeamInput): Promise<Team>;
  updateTeam(teamId: string, input: UpdateTeamInput): Promise<Team | null>;
  deleteTeam(
    teamId: string,
    options?: { reassignToTeamId?: string },
  ): Promise<{
    deleted: boolean;
    reassignedUsers: number;
    reassignedMappings: number;
    reassignedServiceAccounts: number;
    affectedUserIds: string[];
    affectedServiceAccountIds: string[];
  }>;
  getTeamDeleteImpact(teamId: string): Promise<ScopeDeleteImpact | null>;

  // Users
  listUsers(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: UserStatus;
    sortBy?: 'name_asc' | 'role_asc' | 'offboarded_desc';
    limit?: number;
  }): Promise<User[]>;
  getUserDirectoryFacetSummary(
    filter?: UserDirectoryFacetSummaryFilter,
  ): Promise<UserDirectoryFacetSummary>;
  countUsersByTeamAndStatus(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    userId?: string;
  }): Promise<Array<{ teamId: string; status: UserStatus; count: number }>>;
  bulkUpdateUsersLastIdpSyncAt(userIds: readonly string[], syncedAt: string): Promise<number>;
  listIdentityConflictUsers(): Promise<User[]>;
  listUsersByIdsOrEmails(filter: {
    userIds?: readonly string[];
    emails?: readonly string[];
  }): Promise<User[]>;
  getUser(userId: string): Promise<User | null>;
  getUserByEmail(email: string): Promise<User | null>;
  getUserByIdpSubject(provider: IdpProvider, subject: string): Promise<User | null>;
  getUserByCitizenIdHash(citizenIdHash: string): Promise<User | null>;
  createUser(
    input: CreateUserInput & {
      userId?: string;
      lastIdpSyncAt?: string;
      offboardedAt?: string | null;
    },
  ): Promise<User>;
  updateUser(
    userId: string,
    input: UpdateUserInput & {
      lastIdpSyncAt?: string;
      offboardedAt?: string | null;
    },
  ): Promise<User | null>;
  deleteUser(userId: string): Promise<boolean>;
  listUserMemberships(userId: string): Promise<UserTeamMembership[]>;
  listMembershipsForUsers(
    userIds: readonly string[],
  ): Promise<Map<string, UserTeamMembership[]>>;
  listTeamMemberships(teamId: string): Promise<UserTeamMembership[]>;
  upsertUserMembership(input: UpsertUserMembershipInput): Promise<UserTeamMembership>;
  removeUserSecondaryMembership(
    userId: string,
    teamId: string,
  ): Promise<{ removed: boolean; reason?: 'not_found' | 'cannot_remove_primary' }>;
  syncIdpGroupSecondaryMemberships(
    userId: string,
    orgId: string,
    desired: Array<{
      buId: string;
      teamId: string;
      scopeRole?: UserRole | null;
      idpMappingId?: string | null;
    }>,
  ): Promise<void>;
  getUserOffboardImpact(userId: string): Promise<UserOffboardImpact | null>;
  revokeAllAdminApiTokensForUser(userId: string): Promise<number>;
  cancelPendingTopUpRequestsForUser(userId: string, reason: string): Promise<number>;
  invalidatePendingEnrollmentsForUser(
    userId: string,
  ): Promise<{ enrollmentsInvalidated: number; ssoCodesInvalidated: number }>;
  getUserPasswordHashByEmail(email: string): Promise<string | null>;
  setUserPasswordHash(userId: string, passwordHash: string | null): Promise<void>;
  bumpUserSessionVersion(userId: string): Promise<number>;
  getUserMfaSecret(userId: string): Promise<string | null>;
  getUserMfaState(userId: string): Promise<UserMfaState | null>;
  updateUserMfa(userId: string, secretEnc: string | null, enabled: boolean): Promise<void>;
  recordUserMfaUsedStep(userId: string, step: number): Promise<boolean>;
  setUserMfaRecoveryCodes(userId: string, hashedCodes: string[]): Promise<void>;
  consumeUserMfaRecoveryCode(userId: string, codeHash: string): Promise<boolean>;
  clearUserMfa(userId: string): Promise<void>;
  setUserMustChangePassword(userId: string, flag: boolean): Promise<void>;
  listUnlinkedLocalUsersAndDevices(
    sampleLimit?: number,
  ): Promise<UnlinkedLocalUsersAndDevicesSummary>;
  bumpSessionVersionForUnlinkedLocalUsers(): Promise<number>;
  revokeEnrolledDevicesForUnlinkedLocalUsers(
    reason: string,
    revokedAt?: string,
  ): Promise<Array<{ deviceId: string; userId: string }>>;
  isUserUnlinkedLocalOnly(userId: string): Promise<boolean>;
  getExplicitRoleManagementMode(sourceId?: string | null): Promise<boolean>;
  setExplicitRoleManagementMode(
    mode: IdpRoleManagementMode,
    sourceId?: string | null,
  ): Promise<void>;

  // Budget Policies
  listBudgetPolicies(): Promise<BudgetPolicy[]>;
  listBudgetPoliciesByScopeIds(
    scopeType: ScopeType,
    scopeIds: readonly string[],
  ): Promise<BudgetPolicy[]>;
  getBudgetPolicy(scopeType: ScopeType, scopeId: string): Promise<BudgetPolicy | null>;
  upsertBudgetPolicy(
    scopeType: ScopeType,
    scopeId: string,
    input: UpsertBudgetPolicyInput & { policyId?: string },
  ): Promise<BudgetPolicy>;
  bulkUpdateDefaultAllowances(
    items: readonly BulkDefaultAllowanceUpdateItem[],
    updatedBy: string,
  ): Promise<BudgetPolicy[]>;
  bulkUpdateBudgetPolicyThresholds(
    targets: readonly BulkBudgetThresholdTarget[],
    input: BulkBudgetThresholdUpdateInput,
  ): Promise<BudgetPolicy[]>;
  deleteBudgetPolicy(scopeType: ScopeType, scopeId: string): Promise<boolean>;
  lockBudgetPolicyScope(scopeType: ScopeType, scopeId: string): Promise<void>;
  /** Locks two budget policy scopes in deterministic sorted `(scopeType, scopeId)` order inside a transaction. */
  lockScopePairForRebalance(scopeA: RebalanceScopeRef, scopeB: RebalanceScopeRef): Promise<void>;
  /** Returns true when `userId` is in `teamId` (primary or secondary) and the team is active and unexpired. */
  isUserMemberOfTeam(userId: string, teamId: string, now?: Date): Promise<boolean>;
  applyTopUpToPolicy(
    scopeType: ScopeType,
    scopeId: string,
    amountUsd: number,
    expiresAt: string,
    updatedBy: string,
    requestId?: string,
    targetPeriod?: TopUpTargetPeriod | null,
  ): Promise<BudgetPolicy | null>;

  // Model Catalog
  listModels(): Promise<ModelCatalogEntry[]>;
  listModelsByCredential(credentialId: string): Promise<ModelCatalogEntry[]>;
  getModel(modelId: string): Promise<ModelCatalogEntry | null>;
  createModel(input: CreateModelCatalogInput): Promise<ModelCatalogEntry>;
  updateModel(
    modelId: string,
    input: UpdateModelCatalogInput,
  ): Promise<ModelCatalogEntry | null>;
  deleteModel(modelId: string): Promise<boolean>;

  // Provider Credentials
  listProviderCredentials(): Promise<ProviderCredential[]>;
  getProviderCredential(credentialId: string): Promise<ProviderCredential | null>;
  createProviderCredential(
    input: CreateProviderCredentialRecordInput,
  ): Promise<ProviderCredential>;
  updateProviderCredential(
    credentialId: string,
    patch: UpdateProviderCredentialRecordInput,
  ): Promise<ProviderCredential | null>;
  deleteProviderCredential(credentialId: string): Promise<boolean>;

  // Ops Settings
  hasOpsSettings(): Promise<boolean>;
  getOpsSettings(): Promise<OpsSettings>;
  getRawLaptopSafetyPolicyJson?(): Promise<string | null>;
  upsertOpsSettings(input: UpdateOpsSettingsInput): Promise<OpsSettings>;
  getPendingDeveloperDefault(): Promise<PendingDeveloperAllowanceDefault | null>;
  setPendingDeveloperDefault(pending: PendingDeveloperAllowanceDefault): Promise<void>;
  clearPendingDeveloperDefault(): Promise<void>;
  getLastDeveloperDefaultUndo(): Promise<string | null>;
  setLastDeveloperDefaultUndo(undoJson: string | null): Promise<void>;
  claimLastDeveloperDefaultUndo(expectedUndoJson: string): Promise<boolean>;

  // Onboarding Wizard State
  hasOnboardingState(): Promise<boolean>;
  getOnboardingState(): Promise<OnboardingState>;
  upsertOnboardingState(
    input: Partial<Omit<OnboardingState, 'updatedAt'>>,
  ): Promise<OnboardingState>;

  // Top-Up Requests
  listTopUpRequests(filter?: ListTopUpRequestsFilter): Promise<TopUpRequest[]>;
  countTopUpRequests(filter?: Omit<ListTopUpRequestsFilter, 'limit' | 'offset'>): Promise<number>;
  hasAutoApprovedTopUpInPeriod(params: HasAutoApprovedTopUpInPeriodParams): Promise<boolean>;
  getTopUpRequest(requestId: string): Promise<TopUpRequest | null>;
  findPendingTopUpRequest(scopeType: TopUpScopeType, scopeId: string): Promise<TopUpRequest | null>;
  addTopUpRequestSupporter(requestId: string, userId: string): Promise<TopUpRequest | null>;
  updateTopUpEscalation(requestId: string, stage: number, escalatedAtIso: string): Promise<boolean>;
  listTopUpRequestsForUserOrSupporter(userId: string, limit?: number): Promise<TopUpRequest[]>;
  createTopUpRequest(input: CreateTopUpRecordInput): Promise<TopUpRequest>;
  updateTopUpDecision(
    requestId: string,
    input: {
      status: 'approved' | 'rejected';
      approverEmail: string;
      decisionNote: string | null;
      decidedAt: string;
      expiresAt: string | null;
      /** Set when the approver chose another amount than the one asked for. */
      approvedUsd?: number | null;
    },
  ): Promise<TopUpRequest | null>;
  cancelOrRevokeTopUpRequest(
    requestId: string,
    actorEmail: string,
    reason?: string | null,
    options?: CancelOrRevokeTopUpOptions,
  ): Promise<{
    topup: TopUpRequest;
    policy: BudgetPolicy | null;
    revokedGrantUsd: number;
    priorStatus?: 'pending' | 'approved';
  } | null>;
  /** Marks approved top-ups whose window has ended as expired. Returns how many changed. */
  expireApprovedTopUps(now: Date): Promise<number>;
  /** Lists approved shared-pool (`team`, `bu`, `org`) top-ups expiring in `(nowIso, withinIso]` that have not been warned yet. */
  listExpiringTeamTopUps(withinIso: string, nowIso?: string): Promise<TopUpRequest[]>;
  /** Marks a top-up's upcoming-expiry warning as sent (idempotent). Returns true when updated. */
  markTopUpExpiryWarningSent(id: string, sentAtIso: string): Promise<boolean>;

  // Identity Config & Mappings
  hasIdpConfig(): Promise<boolean>;
  getIdpConfig(): Promise<IdpConfig>;
  upsertIdpConfig(
    input: UpdateIdpConfigInput & {
      lastSyncAt?: string | null;
      lastVerifiedSsoAt?: string | null;
      lastVerifiedAdminSsoAt?: string | null;
      lastVerifiedAdminSsoEmail?: string | null;
      lastSyncMode?: string | null;
      lastSyncGroupsDiscovered?: number | null;
      lastOffboardSkippedReason?: string | null;
      lastSyncFailedAt?: string | null;
      lastSyncError?: string | null;
    },
  ): Promise<IdpConfig>;
  updateIdpConfigSyncDiagnostics(input: UpdateIdpSyncDiagnosticsInput): Promise<IdpConfig>;
  recordVerifiedAdminSsoLogin(
    email: string,
    atIso?: string,
    sourceId?: string | null,
  ): Promise<IdpConfig>;
  recordIdpSourceSsoVerification(
    sourceId: string,
    input: RecordIdpSourceSsoVerificationInput,
  ): Promise<IdpSourceConfig | null>;
  recordIdpLiveTestResult(input: RecordIdpLiveTestResultInput): Promise<IdpConfig>;
  listIdpSources(): Promise<IdpSourceConfig[]>;
  getIdpSource(sourceId: string): Promise<IdpSourceConfig | null>;
  createIdpSource(input: CreateIdpSourceInput): Promise<IdpSourceConfig>;
  updateIdpSource(
    sourceId: string,
    patch: UpdateIdpSourcePatch,
  ): Promise<IdpSourceConfig | null>;
  setIdpSourceScimTokenHash(
    sourceId: string,
    tokenHash: string | null,
  ): Promise<IdpSourceConfig | null>;
  findIdpSourceByScimTokenHash(tokenHash: string): Promise<IdpSourceConfig | null>;
  deleteIdpSource(sourceId: string): Promise<boolean>;
  listUserIdentities(
    userIdOrFilter?: string | { userIds?: readonly string[] },
  ): Promise<UserIdentityLink[]>;
  getUserIdentityByProviderSubject(
    provider: IdpProvider,
    subject: string,
  ): Promise<UserIdentityLink | null>;
  upsertUserIdentity(input: UpsertUserIdentityInput): Promise<UserIdentityLink>;
  updateUserIdentityStatus(
    identityId: string,
    patch: UpdateUserIdentityStatusPatch,
  ): Promise<UserIdentityLink | null>;
  deleteUserIdentity(identityId: string): Promise<boolean>;
  listIdpGroupMappings(): Promise<IdpGroupMapping[]>;
  getIdpGroupMapping(mappingId: string): Promise<IdpGroupMapping | null>;
  createIdpGroupMapping(
    input: CreateIdpGroupMappingInput & { mappingId?: string },
  ): Promise<IdpGroupMapping>;
  updateIdpGroupMapping(
    mappingId: string,
    input: UpdateIdpGroupMappingInput,
  ): Promise<IdpGroupMapping | null>;
  deleteIdpGroupMapping(mappingId: string): Promise<boolean>;
  deleteAllIdpGroupMappings(): Promise<void>;

  // Issued Virtual Keys
  listIssuedKeys(filter?: {
    userId?: string;
    activeOnly?: boolean;
    authPhase?: AuthPhase;
    /** Keys of single evaluation attempts are left out unless asked for. */
    includeEvaluationKeys?: boolean;
  }): Promise<IssuedKey[]>;
  countActiveKeysByUser(filter?: {
    userIds?: readonly string[];
    authPhase?: AuthPhase;
  }): Promise<Map<string, number>>;
  countActivePhase1Keys(): Promise<number>;
  getActiveKeyCountsSummary(): Promise<{
    activePhase1Keys: number;
    activeLoopbackKeys: number;
    expiringWithin7dKeys: number;
  }>;
  getIssuedKeyById(keyId: string): Promise<IssuedKey | null>;
  getIssuedKeyByHash(keyHash: string): Promise<IssuedKey | null>;
  createIssuedKey(input: CreateIssuedKeyRecordInput): Promise<IssuedKey>;
  revokeIssuedKey(keyId: string, reason: string, revokedAt?: string): Promise<IssuedKey | null>;
  revokeAllUserKeys(userId: string, reason: string, revokedAt?: string): Promise<IssuedKey[]>;
  deleteIssuedKeysByIds(keyIds: readonly string[]): Promise<number>;
  deleteInactiveEvalKeys(): Promise<number>;

  // Plane A FinOps Events & Spend Aggregations
  insertFinOpsEvent(event: FinOpsEvent): Promise<void>;
  getEventByTraceId(traceId: string): Promise<FinOpsEvent | null>;
  listFinOpsEvents(filter?: {
    buId?: string;
    teamId?: string;
    userId?: string;
    provider?: string;
    modelId?: string;
    budgetAction?: BudgetDecision;
    httpStatusClass?: FinOpsStatusClass;
    repoSlug?: string;
    projectTag?: string;
    workflowType?: FinOpsWorkflowType;
    conversationId?: string;
    search?: string;
    limit?: number;
    offset?: number;
    sinceIso?: string;
    fromIso?: string;
    toIso?: string;
  }): Promise<{ events: FinOpsEvent[]; total: number }>;
  getScopeSpendSummary(params: {
    monthStartIso: string;
    dayStartIso: string;
  }): Promise<ScopeSpendRollup>;
  getSingleScopeSpendMicroUsd(
    scope: EnforcementScope,
    scopeId: string,
    sinceIso: string,
  ): Promise<number>;
  getDailySpendSeries(sinceIso: string): Promise<DailySpendAggregateRow[]>;
  getModelSpendBreakdown(monthStartIso: string): Promise<ModelSpendAggregateRow[]>;
  /** Usage per day and person. Days are UTC days unless a time zone is given. */
  getUsageAnalyticsBuckets(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
  ): Promise<UsageAnalyticsBucketRow[]>;
  getHourlyDemandSeries(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<HourlyDemandPoint[]>;
  /**
   * Spend by repository, project and workflow, plus how many calls completed, over every request
   * in the window. `includeServedModel` narrows the result to some models.
   */
  getAttributionAndOutcomes(
    filter: AttributionFilter,
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<AttributionAndOutcomes>;
  getEfficiencyAndFrictionSignals(filter: UsageAnalyticsFilter): Promise<EfficiencySignalRow[]>;

  // Charts (`GET /api/v1/analytics/series`)
  getSpendGroups(
    filter: SeriesFilter,
    groupBy: readonly SpendGroupKey[],
    timeZone?: string,
  ): Promise<SpendGroupRow[]>;
  getOutcomeGroups(
    filter: SeriesFilter,
    grouping: OutcomeGrouping,
    timeZone?: string,
  ): Promise<OutcomeGroupRow[]>;
  getWeekHours(filter: SeriesFilter, timeZone?: string): Promise<WeekHourRow[]>;
  getPromptLengthGroups(filter: SeriesFilter): Promise<PromptLengthGroupRow[]>;
  getPromptLengths(filter: SeriesFilter): Promise<PromptLengths>;
  getSpendByModelDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<SpendByModelDaySeries>;
  getAlertsByDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<AlertsByDaySeries>;
  getTopupsByDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<TopupsByDaySeries>;
  getFindingGroups(filter: FindingFilter, timeZone?: string): Promise<FindingGroupRow[]>;
  /** Admin changes per local day, action and person. */
  getAdminChangeGroups(
    filter: { sinceIso: string; untilIso: string; buId?: string },
    timeZone?: string,
  ): Promise<AdminChangeGroupRow[]>;
  listRecordStamps(
    source: RecordStampSource,
    filter: { sinceIso: string; untilIso: string },
  ): Promise<RecordStamp[]>;
  /** Connected devices by operating system, app version and how long ago they were last seen, most first. */
  countActiveDevices(
    seenSince: { day: string; week: string; month: string },
    filter?: { buId?: string; teamId?: string },
  ): Promise<ActiveDeviceGroup[]>;
  getRunawayBurstOutliers(
    filter: UsageAnalyticsFilter,
    thresholds: RunawayBurstThresholdOptions,
  ): Promise<RawRunawayBurstRow[]>;

  // Plane A (Tools) Antigravity Tool & Agent Usage Events
  insertToolUsageEvent(event: ToolUsageEvent): Promise<void>;
  listToolUsageEvents(
    filter?: ToolUsageQueryFilter,
  ): Promise<{ events: ToolUsageEvent[]; total: number }>;
  listToolUsageEventsForRange(filter: ToolUsageQueryFilter): Promise<ToolUsageEvent[]>;
  getToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]>;
  listToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]>;
  getInferenceToolTokenSummary(filter: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    userId?: string;
    sinceIso: string;
    untilIso?: string;
  }): Promise<InferenceToolTokenSummary>;

  // Push-Down Deep-Dive Analytics & Non-BQ Gateway SLO Fallback
  getGatewaySloSummary(
    sinceIso: string,
    scopeOrWindowHours?: number | GatewaySloScopeOptions,
  ): Promise<ExtendedGatewaySloSummary>;
  getDeepDiveSessions(filter: DeepDiveFilter, timeZone?: string): Promise<DeepDiveSessionsData>;
  getDeepDiveAttribution(
    filter: DeepDiveFilter & { dimension?: AttributionDimension },
    timeZone?: string,
  ): Promise<DeepDiveAttributionData>;
  getDeepDiveGovernance(
    filter: DeepDiveFilter,
    backtestThresholds?: GovernanceBacktestOptions | null,
    timeZone?: string,
  ): Promise<DeepDiveGovernanceData>;
  getDeepDiveReliability(
    filter: DeepDiveFilter,
    timeZone?: string,
    sloTargetPct?: number,
  ): Promise<DeepDiveReliabilityData>;
  getModelEfforts(filter: DeepDiveFilter): Promise<ModelEffortRow[]>;
  getSessionLengths(filter: DeepDiveFilter): Promise<SessionLengthRow[]>;
  getScopeMonths(
    filter: DeepDiveFilter,
    level: 'bu' | 'team',
    months: readonly MonthStart[],
  ): Promise<ScopeMonthRow[]>;
  getDaySpend(filter: DeepDiveFilter, timeZone?: string): Promise<DaySpendRow[]>;
  getDeepDiveCohorts(
    filter: DeepDiveFilter,
    seatPriceUsd?: number,
    options?: { granularity?: 'week' | 'month'; timeZone?: string },
  ): Promise<DeepDiveCohortsData>;
  getDeepDiveRunway(
    filter: DeepDiveFilter & DeepDiveRunwayOptions,
    timeZone?: string,
  ): Promise<DeepDiveRunwayData>;
  getDeepDiveCompare(
    filter: DeepDiveFilter,
    scopeType: ScopeType,
    scopeIds: readonly string[],
    months?: number,
    timeZone?: string,
  ): Promise<DeepDiveCompareData>;
  getToolDeepDiveDiagnostics(
    filter: DeepDiveFilter,
    timeZone?: string,
  ): Promise<ToolDeepDiveDiagnosticsData>;
  getPersonalDeepDive(
    userId: string,
    sinceIso: string,
    untilIso?: string,
    timeZone?: string,
  ): Promise<PersonalDeepDiveResult>;

  // Plane B SOC Audit Events
  insertSocAuditEvent(event: SocAuditEvent): Promise<void>;
  listSocAuditEvents(filter?: {
    buId?: string;
    verdict?: ModelArmorVerdict;
    triageStatus?: SocTriageStatus;
    search?: string;
    fromIso?: string;
    toIso?: string;
    limit?: number;
    offset?: number;
    includeFullBody?: boolean;
    /** Defaults to true so admins can inspect simulator/test entries with a badge. Pass false to hide them. */
    includeTest?: boolean;
    /** Defaults to true for raw audit logs. Pass false to hide automated evaluation entries. */
    includeEval?: boolean;
  }): Promise<{ events: SocAuditEvent[]; total: number }>;
  getSocAuditEventById(auditId: string): Promise<SocAuditEvent | null>;
  listRecentSocFindingMetadata(filter: {
    sinceIso: string;
    buId?: string;
    userEmail?: string;
    includeClosed?: boolean;
    /** Defaults to false so Inbox and security alerts exclude simulator/test entries. */
    includeTest?: boolean;
    /** Defaults to false so Inbox and security alerts exclude automated evaluation entries. */
    includeEval?: boolean;
    limit?: number;
  }): Promise<SocFindingMetadataRow[]>;
  purgeExpiredSocAuditEvents(retentionDays: number): Promise<number>;
  getSocTriageMap(auditIds: string[]): Promise<Map<string, SocCaseTriage>>;
  /** Findings someone has given this status. Findings nobody has looked at have no row and are not listed. */
  listSocTriageIds(
    statuses: readonly SocTriageStatus[],
    options?: { sinceIso?: string; untilIso?: string; limit?: number },
  ): Promise<string[]>;
  upsertSocTriage(
    auditId: string,
    input: UpsertSocCaseTriageInput & { updatedBy: string },
  ): Promise<SocCaseTriage>;
  upsertSocTriage(
    input: UpsertSocCaseTriageInput & { auditId: string; updatedBy: string },
  ): Promise<SocCaseTriage>;

  // FinOps Spend Anomalies
  upsertFinOpsAnomaly(input: UpsertFinOpsAnomalyInput): Promise<FinOpsAnomaly>;
  getFinOpsAnomalyById(anomalyId: string): Promise<FinOpsAnomaly | null>;
  listFinOpsAnomaliesByIds(anomalyIds: readonly string[]): Promise<FinOpsAnomaly[]>;
  listFinOpsAnomalies(filter?: {
    status?: FinOpsAnomalyStatus;
    severity?: FinOpsAnomalySeverity;
    scopeType?: ScopeType;
    scopeId?: string;
    anomalyType?: FinOpsAnomalyType;
    limit?: number;
    offset?: number;
  }): Promise<FinOpsAnomaly[]>;
  updateFinOpsAnomalyStatus(
    anomalyId: string,
    status: FinOpsAnomalyStatus,
    updatedBy: string,
  ): Promise<FinOpsAnomaly | null>;
  findOpenAnomalyByScope(
    scopeType: string,
    scopeId: string,
    anomalyType?: FinOpsAnomalyType,
  ): Promise<FinOpsAnomaly | null>;
  updateAnomalyEvent(id: string, patch: UpdateFinOpsAnomalyPatch): Promise<FinOpsAnomaly | null>;
  /** Resolves all currently open anomalies for `(scopeType, scopeId)` and returns how many closed. */
  closeOpenAnomalyByScope(
    scopeType: string,
    scopeId: string,
    reason: string,
    closedAtIso: string,
    anomalyType?: FinOpsAnomalyType,
  ): Promise<number>;
  /** Resolves all currently open anomalies (optionally scoped to a business unit, its teams, and its users). */
  closeAllOpenAnomalies(filter: CloseAllOpenAnomaliesFilter): Promise<number>;

  // Non-Human / Workload Identity Federation (WIF) Service Accounts
  listServiceAccounts(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: ServiceAccountStatus;
    wifIssuer?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<ServiceAccount[]>;
  countServiceAccounts(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: ServiceAccountStatus;
    wifIssuer?: string;
    search?: string;
  }): Promise<number>;
  getServiceAccount(saId: string): Promise<ServiceAccount | null>;
  createServiceAccount(input: CreateServiceAccountInput): Promise<ServiceAccount>;
  updateServiceAccount(
    saId: string,
    input: UpdateServiceAccountInput,
  ): Promise<ServiceAccount | null>;
  revokeServiceAccount(saId: string): Promise<ServiceAccount | null>;
  touchServiceAccountLastUsed(saId: string, atIso?: string): Promise<void>;

  // Append-Only Administrative Audit Events
  recordAdminAuditEvent(
    event: Omit<AdminAuditEvent, 'auditId' | 'eventTs'> & {
      auditId?: string;
      eventTs?: string;
    },
  ): Promise<AdminAuditEvent>;
  insertAdminAuditEvent(
    event: Omit<AdminAuditEvent, 'auditId' | 'eventTs'> & {
      auditId?: string;
      eventTs?: string;
    },
  ): Promise<AdminAuditEvent>;
  listAdminAuditEvents(filter?: {
    action?: string;
    kind?: AdminChangeKind;
    actorEmail?: string;
    buId?: string;
    search?: string;
    fromIso?: string;
    toIso?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ events: AdminAuditEvent[]; total: number }>;

  // OTel Trace Spans
  insertTraceSpans(requestId: string, spans: TraceSpan[]): Promise<void>;
  getTraceById(traceId: string): Promise<{
    traceId: string;
    requestId: string;
    spans: TraceSpan[];
  } | null>;

  // Deduplicated Budget Alerts
  recordBudgetAlertIfNew(
    dedupKey: string,
    alert: BudgetAlertEvent,
  ): Promise<BudgetAlertEvent | null>;
  listBudgetAlerts(
    filter?: ListBudgetAlertsFilter,
  ): Promise<{ alerts: BudgetAlertEvent[]; total: number }>;
  /** Lists personal budget alerts (`user_daily`, `user_monthly`, `user`) with `digest_sent_at IS NULL` at or after `sinceIso`. */
  listPendingPersonalAlertDigest(sinceIso: string): Promise<BudgetAlertEvent[]>;
  /** Marks the given alerts as included in a daily digest (idempotent). Returns how many updated. */
  markAlertsDigestSent(alertIds: readonly string[], sentAtIso: string): Promise<number>;
  recordAlertChannelDelivery(
    alertId: string,
    channel: string,
    status: AlertChannelDeliveryStatus,
    error?: string,
  ): Promise<AlertChannelDeliveryEntry>;
  getAlertChannelDeliveries(alertId: string): Promise<AlertChannelDeliveryMap>;
  /** Returns latest success/failure timestamps and counts per channel within the lookback window (default 7 days). */
  listRecentChannelHealth(sinceIso?: string): Promise<AlertChannelHealthSummary[]>;
  acknowledgeBudgetAlert(alertId: string): Promise<BudgetAlertEvent | null>;
  acknowledgeBudgetAlertsByIds(alertIds: string[]): Promise<number>;

  // Budget Counter Snapshots (Redis restart recovery)
  upsertBudgetCounterSnapshots(
    entries: readonly Omit<BudgetCounterSnapshotEntry, 'updatedAt'>[],
  ): Promise<number>;
  listBudgetCounterSnapshots(params: {
    dayKey: string;
    monthKey: string;
  }): Promise<BudgetCounterSnapshotEntry[]>;
  pruneBudgetCounterSnapshots(olderThanIso: string): Promise<number>;

  // Zero-Key-Exposure Broker Enrolled Devices
  createEnrolledDevice(input: CreateEnrolledDeviceInput): Promise<EnrolledDeviceRecord>;
  getEnrolledDevice(deviceId: string): Promise<EnrolledDeviceRecord | null>;
  listEnrolledDevices(filter?: ListEnrolledDevicesFilter): Promise<ListEnrolledDevicesResult>;
  listActiveDevicesForUser(userId: string): Promise<EnrolledDeviceRecord[]>;
  countActiveDevicesByUser(userIds?: readonly string[]): Promise<Map<string, number>>;
  rotateDeviceRefreshToken(
    deviceId: string,
    input: RotateDeviceRefreshTokenInput,
  ): Promise<EnrolledDeviceRecord | null>;
  revokeEnrolledDevice(
    deviceId: string,
    reason: string,
    revokedAt?: string,
  ): Promise<EnrolledDeviceRecord | null>;
  revokeAllDevicesForUser(
    userId: string,
    reason: string,
    revokedAt?: string,
  ): Promise<EnrolledDeviceRecord[]>;
  revokeDeviceFamily(
    refreshFamilyId: string,
    reason: string,
    revokedAt?: string,
  ): Promise<EnrolledDeviceRecord[]>;

  // Zero-Key-Exposure Broker Enrollments & Bootstrap Sessions
  createBrokerEnrollment(input: CreateBrokerEnrollmentInput): Promise<BrokerEnrollmentRecord>;
  getBrokerEnrollment(enrollmentId: string): Promise<BrokerEnrollmentRecord | null>;
  getBrokerEnrollmentByUserCode(userCode: string): Promise<BrokerEnrollmentRecord | null>;
  getBrokerEnrollmentByBootstrapHash(
    bootstrapCodeHash: string,
  ): Promise<BrokerEnrollmentRecord | null>;
  approveBrokerEnrollment(
    enrollmentId: string,
    input: ApproveBrokerEnrollmentInput,
  ): Promise<BrokerEnrollmentRecord | null>;
  consumeBrokerEnrollment(
    enrollmentId: string,
    consumedAt?: string,
  ): Promise<BrokerEnrollmentRecord | null>;
  expireBrokerEnrollment(
    enrollmentId: string,
  ): Promise<BrokerEnrollmentRecord | null>;

  // Partner Federation Configs & Assertion Replay Guard
  listPartnerConfigs(): Promise<PartnerFederationConfig[]>;
  getPartnerConfig(partnerId: string): Promise<PartnerFederationConfig | null>;
  getPartnerConfigByIssuer(issuer: string): Promise<PartnerFederationConfig | null>;
  createPartnerConfig(input: CreatePartnerFederationInput): Promise<PartnerFederationConfig>;
  updatePartnerConfig(
    partnerId: string,
    input: UpdatePartnerFederationInput,
  ): Promise<PartnerFederationConfig | null>;
  deletePartnerConfig(partnerId: string): Promise<boolean>;
  recordPartnerJtiIfUnused(
    partnerId: string,
    jti: string,
    expiresAt: string,
  ): Promise<boolean>;

  // Single-Use Partner Browser SSO Exchange Codes
  createPartnerSsoCode(input: CreatePartnerSsoCodeInput): Promise<PartnerSsoCodeRecord>;
  consumePartnerSsoCode(
    codeHash: string,
    consumedAt?: string,
  ): Promise<PartnerSsoCodeRecord | null>;

  // Wave 3: Enterprise Rate Cards (Model Pricing History)
  listModelPricingHistory(modelId?: string): Promise<ModelPricingHistoryEntry[]>;
  insertModelPricingHistory(
    input: CreateModelPricingHistoryInput & { createdAt?: string },
  ): Promise<ModelPricingHistoryEntry>;

  // Wave 3: CUD / GSU / Enterprise Commitment Pools
  listCommitmentPools(filter?: {
    status?: CommitmentPoolStatus;
    provider?: string;
  }): Promise<CommitmentPool[]>;
  getCommitmentPool(commitmentId: string): Promise<CommitmentPool | null>;
  createCommitmentPool(input: CreateCommitmentPoolInput): Promise<CommitmentPool>;
  deleteCommitmentPool(commitmentId: string): Promise<boolean>;

  // Wave 3: Month-End Accounting Locks
  listBillingPeriodClosures(): Promise<BillingPeriodClosure[]>;
  getBillingPeriodClosure(billingMonth: string): Promise<BillingPeriodClosure | null>;
  upsertBillingPeriodClosure(
    input: UpsertBillingPeriodClosureInput,
  ): Promise<BillingPeriodClosure>;
  upsertBillingPeriodClosure(
    billingMonth: string,
    input: Omit<UpsertBillingPeriodClosureInput, 'billingMonth'>,
  ): Promise<BillingPeriodClosure>;

  // Wave 3: Scoped Programmatic Admin API Tokens
  listAdminApiTokens(filter?: {
    status?: AdminApiTokenStatus;
    ownerUserId?: string;
    buId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<AdminApiToken[]>;
  countAdminApiTokens(filter?: {
    status?: AdminApiTokenStatus;
    ownerUserId?: string;
    buId?: string;
    search?: string;
  }): Promise<number>;
  getAdminApiTokenById(tokenId: string): Promise<AdminApiToken | null>;
  createAdminApiToken(input: CreateAdminApiTokenRecordInput): Promise<AdminApiToken>;
  revokeAdminApiToken(tokenId: string): Promise<AdminApiToken | null>;
  findActiveAdminApiTokenByHash(hash: string): Promise<AdminApiToken | null>;
  touchAdminApiTokenLastUsed(tokenId: string, atIso?: string): Promise<void>;

  // Wave 3: Quarterly Access Certification Campaigns
  listAccessReviews(filter?: {
    status?: AccessReviewCampaignStatus;
    scopeType?: AccessReviewScopeType;
    scopeId?: string;
  }): Promise<AccessReviewCampaign[]>;
  listOpenAccessReviewsForInbox(buId?: string): Promise<AccessReviewCampaign[]>;
  getAccessReviewCampaign(reviewId: string): Promise<AccessReviewCampaign | null>;
  listAccessReviewItems(
    reviewId: string,
    filter?: {
      buId?: string;
      status?: AccessReviewItemDecision | 'all' | 'decided';
      search?: string;
      page?: number;
      pageSize?: number;
    },
  ): Promise<{
    items: AccessReviewItem[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  }>;
  getAccessReviewItemsByIds(
    reviewId: string,
    itemIds: readonly string[],
  ): Promise<AccessReviewItem[]>;
  getAccessReviewWithItems(reviewId: string): Promise<AccessReviewWithItems | null>;
  createAccessReviewCampaign(
    input: CreateAccessReviewCampaignRecordInput,
  ): Promise<AccessReviewWithItems>;
  decideAccessReviewItem(
    itemId: string,
    input: DecideAccessReviewItemInput,
  ): Promise<AccessReviewItem | null>;
  decideAccessReviewItem(
    reviewId: string,
    itemId: string,
    input: DecideAccessReviewItemInput,
  ): Promise<AccessReviewItem | null>;

  // Coding Agent Evaluation & Model Comparison
  listEvalSuites(filter?: ListEvalSuitesFilter): Promise<EvalSuite[]>;
  getEvalSuite(suiteId: string, options?: EvalCaseReadOptions): Promise<EvalSuite | null>;
  listEvalCases(suiteId: string, options?: EvalCaseReadOptions): Promise<EvalCase[]>;
  /** One task by ID. The caller must check access to its suite. */
  getEvalCase(caseId: string, options?: EvalCaseReadOptions): Promise<EvalCase | null>;
  createEvalSuite(input: CreateEvalSuiteRecordInput): Promise<EvalSuite>;
  updateEvalSuite(suiteId: string, input: UpdateEvalSuiteRecordInput): Promise<EvalSuite | null>;
  deleteEvalSuite(suiteId: string): Promise<boolean>;
  /** Soft-archives an active suite without deleting its runs or trials. Returns false if missing or already archived. */
  archiveEvalSuite(suiteId: string, archivedAtIso: string): Promise<boolean>;
  /** Restores an archived suite back to active lists. Returns false if missing or already active. */
  restoreEvalSuite(suiteId: string): Promise<boolean>;
  listExpiredSocEvalSuites(
    cutoffIso: string,
  ): Promise<Array<{ suiteId: string; name: string; expiresAt: string | null }>>;
  purgeSocEvalSuitesOlderThan(cutoffIso: string): Promise<number>;

  listEvalRuns(filter?: ListEvalRunsFilter): Promise<EvalRun[]>;
  getEvalRun(runId: string): Promise<EvalRun | null>;
  createEvalRun(input: CreateEvalRunRecordInput): Promise<EvalRun>;
  updateEvalRun(runId: string, input: UpdateEvalRunRecordInput): Promise<EvalRun | null>;
  recomputeEvalRunProgress(runId: string): Promise<EvalRun | null>;
  cancelEvalRun(runId: string, reason?: string): Promise<EvalRun | null>;
  /** Cancels a live run or active re-check and reports what was actually canceled. */
  cancelEvalRunDetailed(runId: string, reason?: string): Promise<CancelEvalRunResult>;
  /** Ends the run once no attempt is pending or running. Returns it only to the caller that ended it. */
  finishEvalRunIfDone(runId: string): Promise<EvalRun | null>;
  /**
   * Queues an `agy` run that still has work left. When `newMaxBudgetUsd` raises the cap,
   * also re-queues skipped unfinished trials while keeping finished trials and spend intact.
   * Null when the run is canceled, invalid, cannot be raised, or has nothing left to resume.
   */
  resumeEvalRun(
    runId: string,
    newMaxBudgetUsd?: number,
    options?: ResumeEvalRunOptions,
  ): Promise<EvalRun | null>;
  /**
   * Re-queues unfinished `skipped` trials back to `pending` for a non-canceled `agy` run,
   * never resetting `passed`, `failed`, `error`, `budget_capped`, `running`, blocked, or downgraded trials.
   */
  requeueInterruptedEvalTrials(runId: string): Promise<number>;
  /** Server-side metadata for an active or interrupted re-check. Never returned to browsers. */
  getEvalRecheckMeta(runId: string): Promise<EvalRecheckMeta | null>;
  /** Lightweight trial projection for re-check planning and key revocation without loading diffs. */
  listEvalTrialRecheckSummaries(runId: string): Promise<EvalTrialRecheckSummary[]>;
  /** Updates matching tasks and marks eligible saved attempts to be checked again. */
  startEvalRecheck(input: StartEvalRecheckInput): Promise<StartEvalRecheckResult>;
  /** Clears an active re-check while keeping the run completed and old attempt results intact. */
  cancelEvalRecheck(
    runId: string,
    options?: { expectedTokenHash?: string },
  ): Promise<EvalRun | null>;
  /** Records the runner execution ID only while the matching re-check token is still active. */
  setEvalRecheckExecution(
    runId: string,
    expectedTokenHash: string,
    execution: string | null,
  ): Promise<boolean>;
  /** Finishes a re-check once no attempt is waiting or running. Returns it only to the finishing caller. */
  finishEvalRecheckIfDone(runId: string): Promise<FinishedEvalRecheck | null>;

  /** Stores the sha256 hex of a new runner token and replaces any earlier one. */
  setEvalRunnerToken(runId: string, tokenHash: string, expiresAtIso: string): Promise<boolean>;
  verifyEvalRunnerToken(runId: string, tokenHash: string): Promise<boolean>;
  clearEvalRunnerToken(runId: string): Promise<void>;
  getEvalRunnerInfo(runId: string): Promise<EvalRunnerInfo | null>;

  /** Average cost of scored `agy` attempts per setting. */
  listEvalCostHistory(options?: { sinceIso?: string }): Promise<EvalCostHistoryRow[]>;
  /** Most used model and effort from served requests, without evaluation and preflight traffic. */
  getMostUsedSetting(filter: MostUsedSettingFilter): Promise<MostUsedSetting | null>;

  listEvalTrials(
    runId: string,
    options?: { includeTurns?: boolean; includePayload?: boolean },
  ): Promise<EvalTrial[]>;
  getEvalTrial(trialId: string, options?: { includeTurns?: boolean }): Promise<EvalTrial | null>;
  /** Loads a single trial with its full diff, output text, and turns (defaults `includeTurns` to true). */
  getEvalTrialById(
    trialId: string,
    options?: { includeTurns?: boolean },
  ): Promise<EvalTrial | null>;
  /**
   * Hands out the next attempt. Safe with many workers: stale recovery, the
   * spend limit and the claim happen in one transaction.
   */
  claimNextPendingEvalTrial(
    runId: string,
    workerId: string,
    options?: ClaimEvalTrialOptions,
  ): Promise<ClaimEvalTrialResult>;
  /** False means the worker lost the attempt, or the run ended. */
  /** `spentUsd` is what the attempt used so far. It counts when the worker never sends a result. */
  heartbeatEvalTrial(
    runId: string,
    trialId: string,
    workerId: string,
    spentUsd?: number,
  ): Promise<boolean>;
  /** Marks active runs without any working runner as stopped and takes their attempts back. */
  stopQuietEvalRuns(): Promise<QuietEvalRun[]>;
  saveEvalTrialResult(input: SaveEvalTrialResultInput): Promise<SaveEvalTrialResult>;
  updateEvalTrial(trialId: string, input: UpdateEvalTrialRecordInput): Promise<EvalTrial | null>;
  skipRemainingPendingEvalTrials(runId: string, reason: string): Promise<number>;

  insertEvalTrialTurn(input: InsertEvalTrialTurnInput): Promise<EvalTrialTurn>;
  listEvalTrialTurns(trialId: string): Promise<EvalTrialTurn[]>;

  // SAML Assertion Replay Cache
  /** Returns true if `assertionId` was newly recorded; false if already present and unexpired. */
  recordSamlAssertionReplay(assertionId: string, expiresAtIso: string): Promise<boolean>;
  pruneExpiredSamlAssertionReplays(nowIso?: string, limit?: number): Promise<number>;

  // Durable Revocation Outbox
  enqueueRevocationOutbox(input: EnqueueRevocationOutboxInput): Promise<RevocationOutboxEntry>;
  listDueRevocationOutbox(nowIso?: string, limit?: number): Promise<RevocationOutboxEntry[]>;
  markRevocationOutboxDone(id: string): Promise<boolean>;
  markRevocationOutboxFailed(id: string, error: string, nextRetryAtIso: string): Promise<boolean>;

  // Bounded TTL Pruning for Ephemeral Auth & Telemetry Tables
  pruneExpiredAuthAndTelemetry(
    params: PruneExpiredAuthAndTelemetryParams,
  ): Promise<PruneExpiredAuthAndTelemetryResult>;
}

export function slugify(prefix: string, name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${prefix}-${base || 'item'}-${suffix}`;
}

export function defaultSourceNameForProvider(provider: IdpProvider): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google Cloud Identity';
    case 'entra_id':
      return 'Microsoft Entra ID';
    case 'generic_oidc':
      return 'Generic OIDC SSO';
    case 'saml_sso':
      return 'SAML 2.0 SSO';
    case 'standalone_local':
      return 'Standalone Local';
    case 'self_serve':
      return 'Self-Serve Auth';
    default:
      return 'Identity Provider';
  }
}

export function makeDefaultIdpConfig(nowIso: string): IdpConfig {
  return {
    activeProvider: 'gcp_cloud_identity',
    entraTenantId: '',
    entraClientId: '',
    entraIssuerUrl: '',
    gcpClientId: '',
    gcpDomain: '',
    gcpCustomerId: '',
    oidcIssuerUrl: '',
    oidcClientId: '',
    oidcGroupsClaim: 'groups',
    oidcScopes: '',
    oidcAcrValues: '',
    oidcCitizenIdClaim: '',
    samlEntityId: null,
    samlSsoUrl: null,
    samlCertificatePem: null,
    samlCertPem: null,
    samlMetadataUrl: null,
    samlAllowIdpInitiated: false,
    unmappedUserPolicy: 'deny',
    roleManagementMode: 'platform_managed',
    defaultTeamId: null,
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: false,
    localAuthEnabled: true,
    autoRedirectSso: false,
    requireAdminMfa: false,
    syncIntervalMinutes: 15,
    lastSyncAt: nowIso,
    lastVerifiedSsoAt: null,
    lastVerifiedAdminSsoAt: null,
    lastVerifiedAdminSsoEmail: null,
    lastSyncMode: null,
    lastSyncGroupsDiscovered: null,
    lastOffboardSkippedReason: null,
    lastSyncFailedAt: null,
    lastSyncError: null,
    lastLiveTestAt: null,
    lastLiveTestStatus: null,
    lastLiveTestSummary: null,
    accountLinkingPolicy: 'verified_email',
    multiIdpConflictPolicy: 'source_priority',
    crossSourceOffboardPolicy: 'primary_authoritative',
    autoOffboardEnabled: true,
    updatedAt: nowIso,
  };
}

export class CredentialInUseError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'CREDENTIAL_IN_USE';
  public readonly boundModelIds: string[];

  constructor(credentialId: string, boundModelIds: string[]) {
    super(
      `Cannot delete credential '${credentialId}' because it is actively bound to ${boundModelIds.length} ${boundModelIds.length === 1 ? 'model' : 'models'}: ${boundModelIds.join(', ')}.`,
    );
    this.name = 'CredentialInUseError';
    this.boundModelIds = boundModelIds;
  }
}

export class ModelLimitsConflictError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'MODEL_LIMITS_CONFLICT';

  constructor(modelId: string, reason: string) {
    super(`${modelId}: ${reason}`);
    this.name = 'ModelLimitsConflictError';
  }
}

export function makeDefaultOpsSettings(nowIso: string): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    modelArmorToolResultPiAction:
      DEFAULT_OPS_SETTINGS.modelArmorToolResultPiAction ?? 'leave_out',
    defaultDowngradeModelId: DEFAULT_OPS_SETTINGS.defaultDowngradeModelId ?? null,
    defaultFallbackModelIds: [...(DEFAULT_OPS_SETTINGS.defaultFallbackModelIds ?? [])],
    allowPhase1StaticKeys: DEFAULT_OPS_SETTINGS.allowPhase1StaticKeys ?? false,
    allowManagedVaultApiKeys: DEFAULT_OPS_SETTINGS.allowManagedVaultApiKeys ?? true,
    allowPrivateVpcEndpoints: DEFAULT_OPS_SETTINGS.allowPrivateVpcEndpoints ?? false,
    allowedPrivateEndpointHosts: [...(DEFAULT_OPS_SETTINGS.allowedPrivateEndpointHosts ?? [])],
    brokerRefreshTokenTtlDays: DEFAULT_OPS_SETTINGS.brokerRefreshTokenTtlDays ?? 14,
    distIdeExtensionEnabled: DEFAULT_OPS_SETTINGS.distIdeExtensionEnabled ?? true,
    distDesktopInstallerEnabled: DEFAULT_OPS_SETTINGS.distDesktopInstallerEnabled ?? false,
    distBrowserWorkspaceEnabled: DEFAULT_OPS_SETTINGS.distBrowserWorkspaceEnabled ?? false,
    distTerminalAgentEnabled: DEFAULT_OPS_SETTINGS.distTerminalAgentEnabled ?? false,
    allowPipeToShellInstallers: DEFAULT_OPS_SETTINGS.allowPipeToShellInstallers ?? false,
    primaryDistributionChannel:
      DEFAULT_OPS_SETTINGS.primaryDistributionChannel ?? 'ide_extension',
    allowOrgAdminSelfApproval: DEFAULT_OPS_SETTINGS.allowOrgAdminSelfApproval ?? true,
    evalDefaultMaxBudgetUsd:
      DEFAULT_OPS_SETTINGS.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD,
    evalHardMaxBudgetUsd:
      DEFAULT_OPS_SETTINGS.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD,
    alertEmailRecipients: [...DEFAULT_OPS_SETTINGS.alertEmailRecipients],
    pendingBillingCycleStartDay: null,
    pendingBillingCycleEffectiveAt: null,
    laptopSafetyPolicy: cloneLaptopSafetyPolicy(),
    copilotEnabled: DEFAULT_OPS_SETTINGS.copilotEnabled ?? true,
    copilotDefaultModelId: DEFAULT_OPS_SETTINGS.copilotDefaultModelId ?? null,
    copilotSmallTaskModelId:
      DEFAULT_OPS_SETTINGS.copilotSmallTaskModelId !== undefined
        ? DEFAULT_OPS_SETTINGS.copilotSmallTaskModelId
        : 'gemini-4-hydrogen',
    claudeCodeEnabled: DEFAULT_OPS_SETTINGS.claudeCodeEnabled ?? false,
    claudeCodeDefaultModelId: DEFAULT_OPS_SETTINGS.claudeCodeDefaultModelId ?? null,
    claudeCodeSmallTaskModelId: DEFAULT_OPS_SETTINGS.claudeCodeSmallTaskModelId ?? null,
    claudeCodeOpusModelId: DEFAULT_OPS_SETTINGS.claudeCodeOpusModelId ?? null,
    claudeCodeSonnetModelId: DEFAULT_OPS_SETTINGS.claudeCodeSonnetModelId ?? null,
    claudeCodeDisableNonessentialTraffic:
      DEFAULT_OPS_SETTINGS.claudeCodeDisableNonessentialTraffic ?? false,
    codexEnabled: DEFAULT_OPS_SETTINGS.codexEnabled ?? false,
    codexDefaultModelId: DEFAULT_OPS_SETTINGS.codexDefaultModelId ?? null,
    codexReasoningEffort: DEFAULT_OPS_SETTINGS.codexReasoningEffort ?? null,
    updatedAt: nowIso,
  };
}

type SqlRow = Record<string, unknown>;

function toBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toStr(v: unknown, fallback = ''): string {
  if (v === null || v === undefined) return fallback;
  return String(v);
}

function toNullStr(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  return String(v);
}

function toTrimmedNull(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function mapOrgRow(r: SqlRow): Organization {
  return {
    orgId: toStr(r.org_id),
    name: toStr(r.name),
    costCenter: toNullStr(r.cost_center),
    active: toBool(r.active),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapBuRow(r: SqlRow): BusinessUnit {
  return {
    buId: toStr(r.bu_id),
    orgId: toStr(r.org_id),
    name: toStr(r.name),
    costCenter: toNullStr(r.cost_center),
    buAdminEmail: toNullStr(r.bu_admin_email),
    active: toBool(r.active),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapTeamRow(r: SqlRow): Team {
  return {
    teamId: toStr(r.team_id),
    buId: toStr(r.bu_id),
    orgId: toStr(r.org_id),
    name: toStr(r.name),
    managerEmail: toStr(r.manager_email),
    litellmTeamId: toNullStr(r.litellm_team_id),
    active: toBool(r.active),
    expiresAt: toNullStr(r.expires_at),
    movedFromBuId: toNullStr(r.moved_from_bu_id),
    movedFromBuName: toNullStr(r.moved_from_bu_name),
    movedAt: toNullStr(r.moved_at),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapUserRow(r: SqlRow): User {
  return {
    userId: toStr(r.user_id),
    idpProvider: toStr(r.idp_provider) as IdpProvider,
    idpSubject: toStr(r.idp_subject),
    email: toStr(r.email),
    displayName: toStr(r.display_name),
    orgId: toStr(r.org_id),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    role: toStr(r.role) as UserRole,
    status: toStr(r.status) as UserStatus,
    statusSource: (toStr(r.status_source) === 'admin' ? 'admin' : 'idp') as UserStatusSource,
    offboardedAt: toNullStr(r.offboarded_at),
    offboardedReason: toNullStr(r.offboarded_reason),
    citizenIdHash: toNullStr(r.citizen_id_hash),
    authoritativeSourceId: toNullStr(r.authoritative_source_id),
    identityConflict: toBool(r.identity_conflict),
    identityConflictDetail: toNullStr(r.identity_conflict_detail),
    hasLocalPassword: Boolean(r.password_hash),
    mfaEnabled: toBool(r.mfa_enabled),
    mustChangePassword: toBool(r.must_change_password),
    sessionVersion: Math.max(1, Math.round(toNum(r.session_version, 1))),
    lastIdpSyncAt: toStr(r.last_idp_sync_at),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapUserTeamMembershipRow(r: SqlRow): UserTeamMembership {
  const teamName = toNullStr(r.team_name);
  const buName = toNullStr(r.bu_name);
  const scopeRole = toNullStr(r.scope_role);
  return {
    membershipId: toStr(r.membership_id),
    userId: toStr(r.user_id),
    orgId: toStr(r.org_id),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    ...(teamName ? { teamName } : {}),
    ...(buName ? { buName } : {}),
    membershipType:
      toStr(r.membership_type) === 'secondary' ? 'secondary' : 'primary',
    scopeRole: (scopeRole as UserRole | null) ?? null,
    source: toStr(r.source) === 'idp_group' ? 'idp_group' : 'manual',
    idpMappingId: toNullStr(r.idp_mapping_id),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function normalizeStringList(values?: string[] | null): string[] | null {
  if (!Array.isArray(values)) return null;
  const cleaned = Array.from(
    new Set(
      values
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v).trim())
        .filter(Boolean),
    ),
  );
  return cleaned.length > 0 ? cleaned : null;
}

function mapPolicyRow(r: SqlRow): BudgetPolicy {
  const grants = parseJson<TopUpGrant[]>(r.active_topup_grants_json, []);
  const rawAllowed = r.allowed_models_json
    ? parseJson<string[] | null>(r.allowed_models_json, null)
    : null;
  const allowedModelIds = normalizeStringList(rawAllowed);
  const allowedMcpServers = r.allowed_mcp_servers_json
    ? normalizeStringList(parseJson<string[] | null>(r.allowed_mcp_servers_json, null))
    : null;
  const blockedMcpServers = r.blocked_mcp_servers_json
    ? normalizeStringList(parseJson<string[] | null>(r.blocked_mcp_servers_json, null))
    : null;
  const blockedTools = r.blocked_tools_json
    ? normalizeStringList(parseJson<string[] | null>(r.blocked_tools_json, null))
    : null;
  return {
    policyId: toStr(r.policy_id),
    scopeType: toStr(r.scope_type) as ScopeType,
    scopeId: toStr(r.scope_id),
    monthlyUsdLimit: toNum(r.monthly_usd_limit),
    monthlyUncapped: toBool(r.monthly_uncapped),
    dailyUsdLimit: r.daily_usd_limit === null || r.daily_usd_limit === undefined ? null : toNum(r.daily_usd_limit),
    alertPct1: toNum(r.alert_pct_1, DEFAULT_BUDGET_THRESHOLDS.alertPct1),
    alertPct2: toNum(r.alert_pct_2, DEFAULT_BUDGET_THRESHOLDS.alertPct2),
    downgradePct: toNum(r.downgrade_pct, DEFAULT_BUDGET_THRESHOLDS.downgradePct),
    hardStopPct: toNum(r.hard_stop_pct, DEFAULT_BUDGET_THRESHOLDS.hardStopPct),
    downgradeMap: parseJson<Record<string, string>>(r.downgrade_map_json, {
      ...DEFAULT_DOWNGRADE_MAP,
    }),
    tempTopupUsd: toNum(r.temp_topup_usd, 0),
    tempTopupExpiresAt: toNullStr(r.temp_topup_expires_at),
    ...(grants.length > 0 ? { activeTopupGrants: grants } : {}),
    resetTimezone: toStr(r.reset_timezone, 'UTC'),
    tpmLimit: r.tpm_limit === null || r.tpm_limit === undefined ? null : toNum(r.tpm_limit),
    rpmLimit: r.rpm_limit === null || r.rpm_limit === undefined ? null : toNum(r.rpm_limit),
    maxParallelRequests:
      r.max_parallel_requests === null || r.max_parallel_requests === undefined
        ? null
        : toNum(r.max_parallel_requests),
    allowedModelIds,
    allowedMcpServers,
    blockedMcpServers,
    blockedTools,
    maxToolSchemaEstTokens:
      r.max_tool_schema_est_tokens === null || r.max_tool_schema_est_tokens === undefined
        ? null
        : Math.round(toNum(r.max_tool_schema_est_tokens)),
    maxInputTokensPerRequest:
      r.max_input_tokens_per_request === null || r.max_input_tokens_per_request === undefined
        ? null
        : Math.round(toNum(r.max_input_tokens_per_request)),
    maxCostUsdPerRequest:
      r.max_cost_usd_per_request === null || r.max_cost_usd_per_request === undefined
        ? null
        : toNum(r.max_cost_usd_per_request),
    enforcementMode: (toStr(r.enforcement_mode) === 'shadow'
      ? 'shadow'
      : 'enforce') as BudgetEnforcementMode,
    defaultMemberDailyUsdLimit:
      r.default_member_daily_usd_limit === null || r.default_member_daily_usd_limit === undefined
        ? null
        : toNum(r.default_member_daily_usd_limit),
    defaultMemberMonthlyUsdLimit:
      r.default_member_monthly_usd_limit === null || r.default_member_monthly_usd_limit === undefined
        ? null
        : toNum(r.default_member_monthly_usd_limit),
    defaultMemberMonthlyUncapped:
      r.default_member_monthly_uncapped === null || r.default_member_monthly_uncapped === undefined
        ? null
        : toBool(r.default_member_monthly_uncapped),
    allowanceSource: (toStr(r.allowance_source) === 'custom'
      ? 'custom'
      : 'inherited') as AllowanceSource,
    updatedBy: toNullStr(r.updated_by),
    updatedAt: toStr(r.updated_at),
  };
}

function toModelDeploymentBackend(raw: unknown): ModelDeploymentBackend {
  const s = toStr(raw);
  if (
    s === 'vertex_model_garden_maas' ||
    s === 'vertex_dedicated_endpoint' ||
    s === 'external_provider_key' ||
    s === 'openai_compatible_custom'
  ) {
    return s;
  }
  return 'vertex_model_garden_maas';
}

function toModelWireProtocol(raw: unknown): ModelWireProtocol {
  const s = toStr(raw);
  if (s === 'genai' || s === 'openai' || s === 'anthropic') {
    return s;
  }
  return 'genai';
}

function defaultWireProtocolForProvider(provider: string): ModelWireProtocol {
  const normalized = provider.trim().toLowerCase();
  if (normalized === 'anthropic') return 'anthropic';
  if (
    normalized === 'openai' ||
    normalized === 'xai' ||
    normalized === 'meta' ||
    normalized === 'mistral' ||
    normalized === 'deepseek' ||
    normalized === 'qwen' ||
    normalized === 'aws_bedrock' ||
    normalized === 'groq' ||
    normalized === 'together' ||
    normalized === 'openrouter' ||
    normalized === 'azure_openai' ||
    normalized === 'custom_openai' ||
    normalized === 'ai21' ||
    normalized === 'zai' ||
    normalized === 'writer' ||
    normalized === 'moonshot' ||
    normalized === 'minimax' ||
    normalized === 'vertex_partner'
  ) {
    return 'openai';
  }
  return 'genai';
}

function toModelLifecycleStatus(raw: unknown): ModelLifecycleStatus {
  const s = toStr(raw);
  if (s === 'draft' || s === 'pilot' || s === 'active' || s === 'deprecated') {
    return s;
  }
  return 'active';
}

function toModelEgressBoundary(raw: unknown): ModelEgressBoundary {
  const s = toStr(raw);
  if (s === 'in_perimeter_gcp' || s === 'external_egress') {
    return s;
  }
  return 'in_perimeter_gcp';
}

function toModelBillingReconciliation(raw: unknown): ModelBillingReconciliation {
  const s = toStr(raw);
  if (s === 'gcp_billing_export' || s === 'gateway_estimated_only') {
    return s;
  }
  return 'gcp_billing_export';
}

function toModelLiveTestStatus(raw: unknown): ModelLiveTestStatus | null {
  const s = toStr(raw);
  if (s === 'passed' || s === 'warning' || s === 'failed') {
    return s;
  }
  return null;
}

function toProviderCredentialStorageMode(raw: unknown): ProviderCredentialStorageMode {
  const s = toStr(raw);
  if (s === 'gcp_adc_keyless' || s === 'gcp_secret_manager' || s === 'litellm_encrypted_vault') {
    return s;
  }
  return 'gcp_adc_keyless';
}

function toProviderCredentialStatus(raw: unknown): ProviderCredentialStatus {
  const s = toStr(raw);
  if (s === 'verified' || s === 'unverified' || s === 'error' || s === 'disabled') {
    return s;
  }
  return 'unverified';
}

function toProviderCredentialTestStatus(raw: unknown): 'passed' | 'failed' | null {
  const s = toStr(raw);
  if (s === 'passed' || s === 'failed') {
    return s;
  }
  return null;
}

function normalizeExtraHeadersRecord(
  raw: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key) continue;
    out[key] = String(v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseEffortLevelsColumn(raw: unknown): EffortLevel[] | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return normalizeEffortLevels(parseJson<unknown>(trimmed, null));
  }
  return normalizeEffortLevels(raw);
}

function serializeEffortLevelsColumn(
  raw: readonly EffortLevel[] | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const normalized = normalizeEffortLevels(raw);
  return normalized === null ? null : JSON.stringify(normalized);
}

type ModelLimits = Pick<
  ModelCatalogEntry,
  'contextWindowTokens' | 'maxOutputTokens' | 'supportsImages'
>;

/** The limits to save: what the change sets, else what is saved, else automatic (`null`). */
export function resolveModelLimits(
  modelId: string,
  input: ModelLimits,
  saved?: ModelLimits,
): Required<ModelLimits> {
  const limits = {
    contextWindowTokens:
      input.contextWindowTokens !== undefined
        ? input.contextWindowTokens
        : (saved?.contextWindowTokens ?? null),
    maxOutputTokens:
      input.maxOutputTokens !== undefined
        ? input.maxOutputTokens
        : (saved?.maxOutputTokens ?? null),
    supportsImages:
      input.supportsImages !== undefined ? input.supportsImages : (saved?.supportsImages ?? null),
  };
  // A pair that is already wrong in the database must not stop other changes, such as a new price.
  const changesTokenLimits =
    input.contextWindowTokens !== undefined || input.maxOutputTokens !== undefined;
  const conflict = changesTokenLimits ? modelLimitsConflict(limits) : null;
  if (conflict) throw new ModelLimitsConflictError(modelId, conflict);
  return limits;
}

function mapModelRow(r: SqlRow): ModelCatalogEntry {
  const rawPilotTeams = parseJson<unknown>(r.pilot_team_ids_json, []);
  const pilotTeamIds = Array.isArray(rawPilotTeams)
    ? rawPilotTeams.map((v) => toStr(v).trim()).filter(Boolean)
    : [];
  const fallbackModelIds = r.fallback_model_ids_json
    ? normalizeStringList(parseJson<string[] | null>(r.fallback_model_ids_json, null))
    : null;
  const effortLevels = parseEffortLevelsColumn(r.effort_levels_json);
  const extraHeaders = r.extra_headers_json
    ? normalizeExtraHeadersRecord(
        parseJson<Record<string, string> | null>(r.extra_headers_json, null),
      )
    : null;
  return {
    modelId: toStr(r.model_id),
    displayName: toStr(r.display_name),
    provider: toStr(r.provider) as ModelProvider,
    ...(r.publisher_id !== undefined ? { publisherId: toNullStr(r.publisher_id) } : {}),
    tier: toStr(r.tier) as ModelCatalogEntry['tier'],
    enabled: toBool(r.enabled),
    inputUsdPer1m: toNum(r.input_usd_per_1m),
    outputUsdPer1m: toNum(r.output_usd_per_1m),
    cachedInputUsdPer1m: toNum(r.cached_input_usd_per_1m),
    cacheWriteUsdPer1m:
      r.cache_write_usd_per_1m === null || r.cache_write_usd_per_1m === undefined
        ? null
        : toNum(r.cache_write_usd_per_1m),
    cacheWriteEffectiveAt: toNullStr(r.cache_write_effective_at),
    thinkingOutputUsdPer1m: toNum(r.thinking_output_usd_per_1m),
    longContextThreshold: toNum(r.long_context_threshold, 200_000),
    longContextMultiplier: toNum(r.long_context_multiplier, 1.0),
    downgradeTargetModelId: toNullStr(r.downgrade_target_model_id),
    fallbackModelIds,
    effortLevels,
    contextWindowTokens:
      r.context_window_tokens === null || r.context_window_tokens === undefined
        ? null
        : toNum(r.context_window_tokens),
    maxOutputTokens:
      r.max_output_tokens === null || r.max_output_tokens === undefined
        ? null
        : toNum(r.max_output_tokens),
    supportsImages:
      r.supports_images === null || r.supports_images === undefined
        ? null
        : toBool(r.supports_images),
    deploymentBackend: toModelDeploymentBackend(r.deployment_backend),
    wireProtocol: toModelWireProtocol(r.wire_protocol),
    upstreamModelId: toNullStr(r.upstream_model_id),
    vertexProject: toNullStr(r.vertex_project),
    vertexLocation: toNullStr(r.vertex_location),
    vertexEndpointId: toNullStr(r.vertex_endpoint_id),
    apiBase: toNullStr(r.api_base),
    apiVersion: toNullStr(r.api_version),
    awsRegion: toNullStr(r.aws_region),
    extraHeaders,
    authHeaderName: toNullStr(r.auth_header_name),
    authHeaderPrefix:
      r.auth_header_prefix === null || r.auth_header_prefix === undefined
        ? null
        : String(r.auth_header_prefix),
    allowKeylessAuth: toBool(r.allow_keyless_auth),
    credentialId: toNullStr(r.credential_id),
    credentialName: toNullStr(r.credential_name),
    litellmModelId: toNullStr(r.litellm_model_id),
    lifecycleStatus: toModelLifecycleStatus(r.lifecycle_status),
    egressBoundary: toModelEgressBoundary(r.egress_boundary),
    billingReconciliation: toModelBillingReconciliation(r.billing_reconciliation),
    pilotTeamIds,
    deprecationNotice: toNullStr(r.deprecation_notice),
    replacementModelId: toNullStr(r.replacement_model_id),
    complianceApprovedBy: toNullStr(r.compliance_approved_by),
    complianceApprovedAt: toNullStr(r.compliance_approved_at),
    lastLiveTestAt: toNullStr(r.last_live_test_at),
    lastLiveTestStatus: toModelLiveTestStatus(r.last_live_test_status),
    lastLiveTestLatencyMs:
      r.last_live_test_latency_ms === null || r.last_live_test_latency_ms === undefined
        ? null
        : toNum(r.last_live_test_latency_ms),
    lastLiveTestError: toNullStr(r.last_live_test_error),
    lastLiveTestRemediation: toNullStr(r.last_live_test_remediation),
    updatedAt: toStr(r.updated_at),
  };
}

function mapProviderCredentialRow(r: SqlRow): ProviderCredential {
  return {
    credentialId: toStr(r.credential_id),
    name: toStr(r.name),
    provider: toStr(r.provider) as ModelProvider,
    storageMode: toProviderCredentialStorageMode(r.storage_mode),
    secretManagerRef: toNullStr(r.secret_manager_ref),
    maskedKeyPreview: toNullStr(r.masked_key_preview),
    keyFingerprintSha256: toNullStr(r.key_fingerprint_sha256),
    litellmCredentialName: toNullStr(r.litellm_credential_name),
    apiBase: toNullStr(r.api_base),
    apiVersion: toNullStr(r.api_version),
    status: toProviderCredentialStatus(r.status),
    lastTestedAt: toNullStr(r.last_tested_at),
    lastTestStatus: toProviderCredentialTestStatus(r.last_test_status),
    lastTestMessage: toNullStr(r.last_test_message),
    rotatedAt: toNullStr(r.rotated_at),
    expiresAt: toNullStr(r.expires_at),
    boundModelCount: Math.max(0, Math.round(toNum(r.bound_model_count, 0))),
    createdBy: toNullStr(r.created_by),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

export const MAX_CONSUMED_REFRESH_TOKEN_HASHES = 5;

export function parseConsumedRefreshTokenHashes(raw: unknown): string[] {
  const parsed = parseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) {
      const idx = out.indexOf(trimmed);
      if (idx !== -1) out.splice(idx, 1);
    } else {
      seen.add(trimmed);
    }
    out.push(trimmed);
  }
  return out.length > MAX_CONSUMED_REFRESH_TOKEN_HASHES
    ? out.slice(out.length - MAX_CONSUMED_REFRESH_TOKEN_HASHES)
    : out;
}

export function appendConsumedRefreshTokenHash(
  existing: readonly string[],
  hash: string | null | undefined,
): string[] {
  const trimmed = typeof hash === 'string' ? hash.trim() : '';
  if (!trimmed) return parseConsumedRefreshTokenHashes(existing);
  return parseConsumedRefreshTokenHashes([...existing, trimmed]);
}

export function toModelArmorToolResultPiAction(raw: unknown): ModelArmorToolResultPiAction {
  return typeof raw === 'string' && raw === 'stop_call' ? 'stop_call' : 'leave_out';
}

export function parseLaptopSafetyPolicy(raw: unknown): LaptopSafetyPolicy {
  if (raw === null || raw === undefined || raw === '') {
    return cloneLaptopSafetyPolicy();
  }
  const decoded = typeof raw === 'string' ? parseJson<unknown>(raw, null) : raw;
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return cloneLaptopSafetyPolicy();
  }
  const parsed = LaptopSafetyPolicySchema.safeParse(decoded);
  return parsed.success ? cloneLaptopSafetyPolicy(parsed.data) : cloneLaptopSafetyPolicy();
}

export function resolveLaptopSafetyPolicyUpdate(
  inputPolicy: LaptopSafetyPolicy | null | undefined,
  currentPolicy: LaptopSafetyPolicy | undefined,
  existingRawJson: unknown,
): { policy: LaptopSafetyPolicy; rawJson: string | null } {
  if (inputPolicy === undefined) {
    const rawJson =
      existingRawJson === null || existingRawJson === undefined || existingRawJson === ''
        ? null
        : typeof existingRawJson === 'string'
          ? existingRawJson
          : JSON.stringify(existingRawJson);
    return { policy: cloneLaptopSafetyPolicy(currentPolicy), rawJson };
  }
  if (inputPolicy === null) {
    return { policy: cloneLaptopSafetyPolicy(), rawJson: null };
  }
  const validated = cloneLaptopSafetyPolicy(LaptopSafetyPolicySchema.parse(inputPolicy));
  return { policy: validated, rawJson: JSON.stringify(validated) };
}

export function dedupeBudgetCounterSnapshots(
  entries: readonly Omit<BudgetCounterSnapshotEntry, 'updatedAt'>[],
): Array<Omit<BudgetCounterSnapshotEntry, 'updatedAt'>> {
  const byKey = new Map<string, Omit<BudgetCounterSnapshotEntry, 'updatedAt'>>();
  for (const entry of entries) {
    if (!entry.redisKey) continue;
    const spendMicroUsd = Number.isFinite(entry.spendMicroUsd)
      ? Math.max(0, Math.round(entry.spendMicroUsd))
      : 0;
    const prev = byKey.get(entry.redisKey);
    if (!prev || spendMicroUsd >= prev.spendMicroUsd) {
      byKey.set(entry.redisKey, {
        redisKey: entry.redisKey,
        scopeType: entry.scopeType,
        scopeId: entry.scopeId,
        periodKey: entry.periodKey,
        spendMicroUsd: prev ? Math.max(prev.spendMicroUsd, spendMicroUsd) : spendMicroUsd,
      });
    }
  }
  return Array.from(byKey.values());
}

function toPrimaryDistributionChannel(raw: unknown): PrimaryDistributionChannel {
  const s = toStr(raw);
  if (
    s === 'ide_extension' ||
    s === 'desktop_installer' ||
    s === 'browser_workspace' ||
    s === 'pipe_to_shell'
  ) {
    return s;
  }
  return 'ide_extension';
}

function toDisplayCurrency(raw: unknown): DisplayCurrency {
  const s = toStr(raw).toUpperCase();
  if (s === 'USD' || s === 'THB' || s === 'SGD' || s === 'IDR' || s === 'JPY' || s === 'AUD') {
    return s;
  }
  return 'USD';
}

/**
 * SQLite expression for the local day (`YYYY-MM-DD`), hour (`HH`) or weekday (0 is Sunday) of
 * `event_ts`.
 */
function localTimeSql(
  part: 'day' | 'hour' | 'weekday',
  timeZone: string | undefined,
  sinceIso: string,
): string {
  const utcSql =
    part === 'day'
      ? 'substr(event_ts, 1, 10)'
      : part === 'hour'
        ? 'substr(event_ts, 12, 2)'
        : "strftime('%w', event_ts)";
  const steps = listUtcOffsetSteps(timeZone, sinceIso);
  if (steps.length === 0) return utcSql;
  const shiftSql = utcOffsetCaseSql(
    steps,
    (iso) => `'${iso}'`,
    (minutes) => `'${minutes} minutes'`,
  );
  const format = part === 'day' ? '%Y-%m-%d' : part === 'hour' ? '%H' : '%w';
  return `COALESCE(strftime('${format}', event_ts, ${shiftSql}), ${utcSql})`;
}

const SQLITE_SERIES: SeriesDialect = {
  placeholder: () => '?',
  localTime: (part, timeZone, sinceIso) => {
    const sql = localTimeSql(part, timeZone, sinceIso);
    if (part === 'day') return sql;
    return part === 'hour' ? `CAST(${sql} AS INTEGER)` : `(CAST(${sql} AS INTEGER) + 6) % 7`;
  },
  hoursSince: (startSeconds) =>
    `(CAST(strftime('%s', event_ts) AS INTEGER) - ${startSeconds}) / 3600`,
  excludeModelChecks: EXCLUDE_MODEL_CHECKS_SQL,
  protectedRequest: PROTECTED_REQUEST_SQL,
  percentile: null,
  contains: (col, needle) => `INSTR(${col}, ${needle}) > 0`,
  providerClause: (provider, addParam) =>
    `LOWER(COALESCE(provider, '')) = ${addParam(provider.trim().toLowerCase())}`,
  localDayForColumn: (columnSql, timeZone, sinceIso) =>
    SQLITE_DEEP_DIVE_DIALECT.localDay(columnSql, timeZone, sinceIso),
  boolFalse: (col) => `COALESCE(${col}, 0) = 0`,
  hoursBetween: (startCol, endCol) =>
    `(CAST(strftime('%s', ${endCol}) AS REAL) - CAST(strftime('%s', ${startCol}) AS REAL)) / 3600.0`,
};

function mapOpsRow(r: SqlRow): OpsSettings {
  return {
    modelArmorMode: toStr(r.model_armor_mode) as OpsSettings['modelArmorMode'],
    modelArmorTemplateId: toStr(r.model_armor_template_id),
    modelArmorToolResultPiAction: toModelArmorToolResultPiAction(
      r.model_armor_tool_result_pi_action,
    ),
    failClosedOnRedisError: toBool(r.fail_closed_on_redis_error),
    slackWebhookUrl: toNullStr(r.slack_webhook_url),
    teamsWebhookUrl: toNullStr(r.teams_webhook_url),
    alertEmailRecipients: parseJson<string[]>(r.alert_email_recipients_json, []),
    defaultResetTimezone: toStr(r.default_reset_timezone, 'UTC'),
    gatewayPublicHost: toStr(r.gateway_public_host),
    controlPlaneHost: toStr(r.control_plane_host),
    promptAuditRetentionDays: toNum(r.prompt_audit_retention_days, 90),
    autoDowngradeEnabled: toBool(r.auto_downgrade_enabled),
    defaultDowngradeModelId: toNullStr(r.default_downgrade_model_id),
    defaultFallbackModelIds: parseJson<string[]>(r.default_fallback_model_ids_json, []),
    allowPhase1StaticKeys:
      r.allow_phase1_static_keys === undefined || r.allow_phase1_static_keys === null
        ? false
        : toBool(r.allow_phase1_static_keys),
    allowManagedVaultApiKeys:
      r.allow_managed_vault_api_keys === undefined || r.allow_managed_vault_api_keys === null
        ? true
        : toBool(r.allow_managed_vault_api_keys),
    allowPrivateVpcEndpoints:
      r.allow_private_vpc_endpoints === undefined || r.allow_private_vpc_endpoints === null
        ? false
        : toBool(r.allow_private_vpc_endpoints),
    allowedPrivateEndpointHosts: parseJson<string[]>(r.allowed_private_endpoint_hosts_json, []),
    defaultUserMonthlyUsdLimit:
      r.default_user_monthly_usd_limit === undefined || r.default_user_monthly_usd_limit === null
        ? DEFAULT_USER_MONTHLY_USD_FALLBACK
        : toNum(r.default_user_monthly_usd_limit, DEFAULT_USER_MONTHLY_USD_FALLBACK),
    defaultUserDailyUsdLimit:
      r.default_user_daily_usd_limit === undefined
        ? DEFAULT_USER_DAILY_USD_FALLBACK
        : r.default_user_daily_usd_limit === null
          ? null
          : toNum(r.default_user_daily_usd_limit, DEFAULT_USER_DAILY_USD_FALLBACK),
    seatBenchmarkUsdPerUser:
      r.seat_benchmark_usd_per_user === undefined || r.seat_benchmark_usd_per_user === null
        ? 30
        : toNum(r.seat_benchmark_usd_per_user, 30),
    seatPriceConfirmed: toBool(r.seat_price_confirmed),
    cacheTargetPct:
      r.cache_target_pct === undefined || r.cache_target_pct === null
        ? 70
        : Math.round(toNum(r.cache_target_pct, 70)),
    runawayHourlyUsdThreshold:
      r.runaway_hourly_usd === undefined || r.runaway_hourly_usd === null
        ? 15
        : toNum(r.runaway_hourly_usd, 15),
    runawayHourlyReqThreshold:
      r.runaway_hourly_req === undefined || r.runaway_hourly_req === null
        ? 30
        : Math.round(toNum(r.runaway_hourly_req, 30)),
    bqBillingExportTable: toNullStr(r.bq_billing_export_table),
    bqAgyVertexDirectTable: toNullStr(r.bq_agy_vertex_direct_table),
    bqAgyVertexAuditTable: toNullStr(r.bq_agy_vertex_audit_table),
    deploymentProfile:
      toStr(r.deployment_profile) === 'government_citizen'
        ? ('government_citizen' as DeploymentProfile)
        : ('enterprise' as DeploymentProfile),
    zeroExposureBrokerEnabled:
      r.zero_exposure_broker_enabled === undefined || r.zero_exposure_broker_enabled === null
        ? true
        : toBool(r.zero_exposure_broker_enabled),
    brokerAccessTokenTtlSeconds:
      r.broker_access_token_ttl_seconds === undefined || r.broker_access_token_ttl_seconds === null
        ? 900
        : Math.round(toNum(r.broker_access_token_ttl_seconds, 900)),
    brokerRefreshTokenTtlDays:
      r.broker_refresh_token_ttl_days === undefined || r.broker_refresh_token_ttl_days === null
        ? 14
        : Math.round(toNum(r.broker_refresh_token_ttl_days, 14)),
    maxDevicesPerUser:
      r.max_devices_per_user === undefined || r.max_devices_per_user === null
        ? 2
        : Math.round(toNum(r.max_devices_per_user, 2)),
    enforceAntigravityClientOnly:
      r.enforce_antigravity_client_only === undefined || r.enforce_antigravity_client_only === null
        ? false
        : toBool(r.enforce_antigravity_client_only),
    requireCitizenIdDedup:
      r.require_citizen_id_dedup === undefined || r.require_citizen_id_dedup === null
        ? false
        : toBool(r.require_citizen_id_dedup),
    distIdeExtensionEnabled:
      r.dist_ide_extension_enabled === undefined || r.dist_ide_extension_enabled === null
        ? true
        : toBool(r.dist_ide_extension_enabled),
    distDesktopInstallerEnabled:
      r.dist_desktop_installer_enabled === undefined || r.dist_desktop_installer_enabled === null
        ? false
        : toBool(r.dist_desktop_installer_enabled),
    distMdmKitsEnabled:
      r.dist_mdm_kits_enabled === undefined || r.dist_mdm_kits_enabled === null
        ? true
        : toBool(r.dist_mdm_kits_enabled),
    distBrowserWorkspaceEnabled:
      r.dist_browser_workspace_enabled === undefined || r.dist_browser_workspace_enabled === null
        ? false
        : toBool(r.dist_browser_workspace_enabled),
    distTerminalAgentEnabled:
      r.dist_terminal_agent_enabled === undefined || r.dist_terminal_agent_enabled === null
        ? false
        : toBool(r.dist_terminal_agent_enabled),
    allowPipeToShellInstallers:
      r.allow_pipe_to_shell_installers === undefined || r.allow_pipe_to_shell_installers === null
        ? false
        : toBool(r.allow_pipe_to_shell_installers),
    primaryDistributionChannel: toPrimaryDistributionChannel(r.primary_distribution_channel),
    extensionPublisherId:
      toNullStr(r.extension_publisher_id) ?? 'antigravity-gateway.agy-connect',
    extensionMarketplaceUrl: toNullStr(r.extension_marketplace_url),
    officialDownloadDomain: toNullStr(r.official_download_domain),
    hostedCloudIdeUrl: toNullStr(r.hosted_cloud_ide_url),
    displayCurrency: toDisplayCurrency(r.display_currency),
    exchangeRateToUsd: (() => {
      const rate = toNum(r.exchange_rate_to_usd, 1);
      return rate > 0 ? rate : 1;
    })(),
    topupAutoApproveMaxUsd:
      r.topup_auto_approve_max_usd === null || r.topup_auto_approve_max_usd === undefined
        ? null
        : toNum(r.topup_auto_approve_max_usd),
    topupBuAdminThresholdUsd:
      r.topup_bu_admin_threshold_usd === null || r.topup_bu_admin_threshold_usd === undefined
        ? null
        : toNum(r.topup_bu_admin_threshold_usd),
    topupOrgAdminThresholdUsd:
      r.topup_org_admin_threshold_usd === null || r.topup_org_admin_threshold_usd === undefined
        ? null
        : toNum(r.topup_org_admin_threshold_usd),
    allowOrgAdminSelfApproval:
      r.allow_org_admin_self_approval === undefined || r.allow_org_admin_self_approval === null
        ? true
        : toBool(r.allow_org_admin_self_approval),
    evalDefaultMaxBudgetUsd: (() => {
      const v = toNum(r.eval_default_max_budget_usd, EVAL_DEFAULT_MAX_BUDGET_USD);
      return v > 0 ? v : EVAL_DEFAULT_MAX_BUDGET_USD;
    })(),
    evalHardMaxBudgetUsd: (() => {
      const v = toNum(r.eval_hard_max_budget_usd, EVAL_HARD_MAX_BUDGET_USD);
      return v > 0 ? v : EVAL_HARD_MAX_BUDGET_USD;
    })(),
    minClientVersion: toNullStr(r.min_client_version),
    billingCycleStartDay: Math.min(28, Math.max(1, Math.round(toNum(r.billing_cycle_start_day, 1)))),
    pendingBillingCycleStartDay:
      r.pending_billing_cycle_start_day === null || r.pending_billing_cycle_start_day === undefined
        ? null
        : Math.min(28, Math.max(1, Math.round(toNum(r.pending_billing_cycle_start_day, 1)))),
    pendingBillingCycleEffectiveAt: toNullStr(r.pending_billing_cycle_effective_at),
    laptopSafetyPolicy: parseLaptopSafetyPolicy(r.laptop_safety_policy_json),
    copilotEnabled:
      r.copilot_enabled === undefined || r.copilot_enabled === null
        ? true
        : toBool(r.copilot_enabled),
    copilotDefaultModelId: toNullStr(r.copilot_default_model_id),
    copilotSmallTaskModelId:
      r.copilot_small_task_model_id === undefined
        ? 'gemini-4-hydrogen'
        : toNullStr(r.copilot_small_task_model_id),
    claudeCodeEnabled:
      r.claude_code_enabled === undefined || r.claude_code_enabled === null
        ? false
        : toBool(r.claude_code_enabled),
    claudeCodeDefaultModelId: toNullStr(r.claude_code_default_model_id),
    claudeCodeSmallTaskModelId: toNullStr(r.claude_code_small_task_model_id),
    claudeCodeOpusModelId: toNullStr(r.claude_code_opus_model_id),
    claudeCodeSonnetModelId: toNullStr(r.claude_code_sonnet_model_id),
    claudeCodeDisableNonessentialTraffic:
      r.claude_code_disable_nonessential_traffic === undefined ||
      r.claude_code_disable_nonessential_traffic === null
        ? false
        : toBool(r.claude_code_disable_nonessential_traffic),
    codexEnabled:
      r.codex_enabled === undefined || r.codex_enabled === null
        ? false
        : toBool(r.codex_enabled),
    codexDefaultModelId: toNullStr(r.codex_default_model_id),
    codexReasoningEffort: toCodexReasoningEffort(r.codex_reasoning_effort),
    updatedBy: toNullStr(r.updated_by),
    updatedAt: toStr(r.updated_at),
  };
}

function toCodexReasoningEffort(raw: unknown): CodexReasoningEffort | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === 'low' || s === 'medium' || s === 'high' || s === 'xhigh') {
    return s;
  }
  return null;
}

function mapOnboardingRow(r: SqlRow): OnboardingState {
  return {
    completed: toBool(r.completed),
    currentStep: Math.min(4, Math.max(1, toNum(r.current_step, 1))),
    stepsCompleted: parseJson<Record<string, boolean>>(r.steps_completed_json, {}),
    completedBy: toNullStr(r.completed_by),
    completedAt: toNullStr(r.completed_at),
    updatedAt: toStr(r.updated_at),
  };
}

function toIdpLiveTestStatus(raw: unknown): IdpLiveTestStatus | null {
  const s = toStr(raw);
  if (s === 'passed' || s === 'warning' || s === 'failed') {
    return s;
  }
  return null;
}

function toAccountLinkingPolicy(raw: unknown): AccountLinkingPolicy {
  return toStr(raw) === 'strict_per_source' ? 'strict_per_source' : 'verified_email';
}

function toMultiIdpConflictPolicy(raw: unknown): MultiIdpConflictPolicy {
  const s = toStr(raw);
  if (s === 'highest_privilege' || s === 'manual_review') {
    return s;
  }
  return 'source_priority';
}

function toCrossSourceOffboardPolicy(raw: unknown): CrossSourceOffboardPolicy {
  return toStr(raw) === 'all_sources_absent' ? 'all_sources_absent' : 'primary_authoritative';
}

function toIdpRoleManagementMode(raw: unknown): IdpRoleManagementMode {
  return toStr(raw) === 'idp_group_mapped' ? 'idp_group_mapped' : 'platform_managed';
}

function toUserIdentityLinkStatus(raw: unknown): UserIdentityLinkStatus {
  const s = toStr(raw);
  if (s === 'unlinked' || s === 'disabled_in_idp') {
    return s;
  }
  return 'active';
}

function normalizeAllowedDomains(domains?: string[] | null): string[] {
  if (!Array.isArray(domains)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    const clean = toStr(raw).trim().toLowerCase().replace(/^@+/, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function mapIdpConfigRow(r: SqlRow): IdpConfig {
  const rawPolicy = toStr(r.unmapped_user_policy, 'deny');
  const unmappedUserPolicy: UnmappedUserPolicy =
    rawPolicy === 'jit_default_team' ? 'jit_default_team' : 'deny';
  const retired = toBool(r.bootstrap_admin_retired);
  const samlCert = toNullStr(r.saml_cert_pem);
  return {
    activeProvider: toStr(r.active_provider) as IdpProvider,
    entraTenantId: toStr(r.entra_tenant_id),
    entraClientId: toStr(r.entra_client_id),
    entraIssuerUrl: toStr(r.entra_issuer_url),
    gcpClientId: toStr(r.gcp_client_id),
    gcpDomain: toStr(r.gcp_domain),
    gcpCustomerId: toStr(r.gcp_customer_id),
    oidcIssuerUrl: toStr(r.oidc_issuer_url),
    oidcClientId: toStr(r.oidc_client_id),
    oidcGroupsClaim: toStr(r.oidc_groups_claim, 'groups') || 'groups',
    oidcScopes:
      r.oidc_scopes === undefined || r.oidc_scopes === null
        ? ''
        : toStr(r.oidc_scopes),
    oidcAcrValues: toStr(r.oidc_acr_values, ''),
    oidcCitizenIdClaim: toStr(r.oidc_citizen_id_claim, ''),
    samlEntityId: toNullStr(r.saml_entity_id),
    samlSsoUrl: toNullStr(r.saml_sso_url),
    samlCertificatePem: samlCert,
    samlCertPem: samlCert,
    samlMetadataUrl: toNullStr(r.saml_metadata_url),
    samlAllowIdpInitiated: toBool(r.saml_allow_idp_initiated),
    unmappedUserPolicy,
    roleManagementMode: toIdpRoleManagementMode(r.role_management_mode),
    defaultTeamId: toNullStr(r.default_team_id),
    allowLocalSelfRegistration: toBool(r.allow_local_self_registration),
    bootstrapAdminRetired: retired,
    localAuthEnabled: !retired,
    autoRedirectSso: toBool(r.auto_redirect_sso),
    requireAdminMfa: toBool(r.require_admin_mfa),
    syncIntervalMinutes: toNum(r.sync_interval_minutes, 15),
    lastSyncAt: toNullStr(r.last_sync_at),
    lastVerifiedSsoAt: toNullStr(r.last_verified_sso_at),
    lastVerifiedAdminSsoAt: toNullStr(r.last_verified_admin_sso_at),
    lastVerifiedAdminSsoEmail: toNullStr(r.last_verified_admin_sso_email),
    lastSyncMode: toNullStr(r.last_sync_mode),
    lastSyncGroupsDiscovered:
      r.last_sync_groups_discovered === null || r.last_sync_groups_discovered === undefined
        ? null
        : Math.round(toNum(r.last_sync_groups_discovered)),
    lastOffboardSkippedReason: toNullStr(r.last_offboard_skipped_reason),
    lastSyncFailedAt: toNullStr(r.last_sync_failed_at),
    lastSyncError: toNullStr(r.last_sync_error),
    lastLiveTestAt: toNullStr(r.last_live_test_at),
    lastLiveTestStatus: toIdpLiveTestStatus(r.last_live_test_status),
    lastLiveTestSummary: toNullStr(r.last_live_test_summary),
    accountLinkingPolicy: toAccountLinkingPolicy(r.account_linking_policy),
    multiIdpConflictPolicy: toMultiIdpConflictPolicy(r.multi_idp_conflict_policy),
    crossSourceOffboardPolicy: toCrossSourceOffboardPolicy(r.cross_source_offboard_policy),
    autoOffboardEnabled: toBool(r.auto_offboard_enabled),
    updatedAt: toStr(r.updated_at),
  };
}

function mapIdpSourceRow(r: SqlRow): IdpSourceConfig {
  const rawPolicy = toStr(r.unmapped_user_policy, 'deny');
  const unmappedUserPolicy: UnmappedUserPolicy =
    rawPolicy === 'jit_default_team' ? 'jit_default_team' : 'deny';
  const samlCert = toNullStr(r.saml_certificate_pem);
  return {
    sourceId: toStr(r.source_id),
    name: toStr(r.name),
    provider: toStr(r.provider) as IdpProvider,
    enabled: toBool(r.enabled),
    isPrimary: toBool(r.is_primary),
    priority: Math.round(toNum(r.priority, 100)),
    allowedDomains: normalizeAllowedDomains(parseJson<string[]>(r.allowed_domains_json, [])),
    entraTenantId: toStr(r.entra_tenant_id),
    entraClientId: toStr(r.entra_client_id),
    entraIssuerUrl: toStr(r.entra_issuer_url),
    gcpClientId: toStr(r.gcp_client_id),
    gcpDomain: toStr(r.gcp_domain),
    gcpCustomerId: toStr(r.gcp_customer_id),
    oidcIssuerUrl: toStr(r.oidc_issuer_url),
    oidcClientId: toStr(r.oidc_client_id),
    oidcGroupsClaim: toStr(r.oidc_groups_claim, 'groups') || 'groups',
    oidcScopes: toStr(r.oidc_scopes),
    oidcAcrValues: toStr(r.oidc_acr_values),
    oidcCitizenIdClaim: toStr(r.oidc_citizen_id_claim),
    samlEntityId: toNullStr(r.saml_entity_id),
    samlSsoUrl: toNullStr(r.saml_sso_url),
    samlCertificatePem: samlCert,
    samlCertPem: samlCert,
    samlMetadataUrl: toNullStr(r.saml_metadata_url),
    samlAllowIdpInitiated: toBool(r.saml_allow_idp_initiated),
    clientSecretRef: toNullStr(r.client_secret_ref),
    scimEnabled: toBool(r.scim_enabled),
    scimTokenConfigured: Boolean(toNullStr(r.scim_token_hash)),
    allowLocalSelfRegistration: toBool(r.allow_local_self_registration),
    unmappedUserPolicy,
    roleManagementMode: toIdpRoleManagementMode(r.role_management_mode),
    defaultTeamId: toNullStr(r.default_team_id),
    syncIntervalMinutes: Math.round(toNum(r.sync_interval_minutes, 15)),
    autoOffboardEnabled: toBool(r.auto_offboard_enabled),
    lastVerifiedSsoAt: toNullStr(r.last_verified_sso_at),
    lastVerifiedAdminSsoAt: toNullStr(r.last_verified_admin_sso_at),
    lastVerifiedAdminSsoEmail: toNullStr(r.last_verified_admin_sso_email),
    lastLiveTestAt: toNullStr(r.last_live_test_at),
    lastLiveTestStatus: toIdpLiveTestStatus(r.last_live_test_status),
    lastLiveTestSummary: toNullStr(r.last_live_test_summary),
    lastSyncAt: toNullStr(r.last_sync_at),
    lastSyncMode: toNullStr(r.last_sync_mode),
    lastSyncGroupsDiscovered:
      r.last_sync_groups_discovered === null || r.last_sync_groups_discovered === undefined
        ? null
        : Math.round(toNum(r.last_sync_groups_discovered)),
    lastOffboardSkippedReason: toNullStr(r.last_offboard_skipped_reason),
    lastSyncFailedAt: toNullStr(r.last_sync_failed_at),
    lastSyncError: toNullStr(r.last_sync_error),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapMappingRow(r: SqlRow): IdpGroupMapping {
  return {
    mappingId: toStr(r.mapping_id),
    sourceId: toNullStr(r.source_id),
    idpProvider: toStr(r.idp_provider) as IdpProvider,
    idpGroupId: toStr(r.idp_group_id),
    idpGroupName: toStr(r.idp_group_name),
    orgId: toStr(r.org_id),
    buId: toStr(r.bu_id),
    buName: r.bu_name ? toStr(r.bu_name) : undefined,
    teamId: toStr(r.team_id),
    teamName: r.team_name ? toStr(r.team_name) : undefined,
    assignedRole: toStr(r.assigned_role) as UserRole,
    priority: toNum(r.priority, 100),
    createdAt: r.created_at ? toStr(r.created_at) : undefined,
  };
}

function mapUserIdentityRow(r: SqlRow): UserIdentityLink {
  const rawGroups = parseJson<unknown[]>(r.last_groups_json, []);
  const lastGroups = Array.isArray(rawGroups)
    ? Array.from(new Set(rawGroups.map((g) => toStr(g).trim()).filter(Boolean)))
    : [];
  return {
    identityId: toStr(r.identity_id),
    userId: toStr(r.user_id),
    sourceId: toNullStr(r.source_id),
    sourceName: r.source_name !== undefined ? toNullStr(r.source_name) : null,
    idpProvider: toStr(r.idp_provider) as IdpProvider,
    idpSubject: toStr(r.idp_subject),
    externalEmail: toStr(r.external_email),
    emailVerified: toBool(r.email_verified),
    isAuthoritative: toBool(r.is_authoritative),
    status: toUserIdentityLinkStatus(r.status),
    lastGroups,
    lastSeenAt: toStr(r.last_seen_at),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapIssuedKeyRow(r: SqlRow): IssuedKey {
  return {
    keyId: toStr(r.key_id),
    userId: toStr(r.user_id),
    userEmail: r.user_email ? toStr(r.user_email) : undefined,
    keyPrefix: toStr(r.key_prefix),
    litellmKeyHash: toStr(r.litellm_key_hash),
    keyAlias: toStr(r.key_alias),
    authPhase: toBool(r.is_eval_runner) ? 'eval_runner' : (toStr(r.auth_phase) as AuthPhase),
    expiresAt: toStr(r.expires_at),
    revokedAt: toNullStr(r.revoked_at),
    revokedReason: toNullStr(r.revoked_reason),
    createdAt: toStr(r.created_at),
  };
}

function toFinOpsWorkflowType(raw: unknown): FinOpsWorkflowType | null {
  const s = toStr(raw);
  if (
    s === 'interactive_ide' ||
    s === 'ci_agent' ||
    s === 'background_subagent' ||
    s === 'api'
  ) {
    return s;
  }
  return null;
}

function mapFinOpsRow(r: SqlRow): FinOpsEvent {
  return {
    eventId: toStr(r.event_id),
    requestId: toStr(r.request_id),
    traceId: toStr(r.trace_id),
    eventTs: toStr(r.event_ts),
    orgId: toStr(r.org_id),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    userId: toStr(r.user_id),
    userEmail: toStr(r.user_email),
    clientSurface: toStr(r.client_surface),
    requestedModel: toStr(r.requested_model),
    servedModel: toStr(r.served_model),
    provider: toStr(r.provider) as ModelProvider,
    budgetAction: toStr(r.budget_action) as BudgetDecision,
    triggeredScope: toNullStr(r.triggered_scope) as EnforcementScope | null,
    wasDowngraded: toBool(r.was_downgraded),
    inputTokens: toNum(r.input_tokens),
    cachedInputTokens: toNum(r.cached_input_tokens),
    outputTokens: toNum(r.output_tokens),
    thinkingTokens: toNum(r.thinking_tokens),
    costMicroUsd: toNum(r.cost_micro_usd),
    estimatedUsd: toNum(r.estimated_usd),
    cacheSavingsUsd: toNum(r.cache_savings_usd),
    latencyMs: toNum(r.latency_ms),
    httpStatus: toNum(r.http_status),
    authMethod: toNullStr(r.auth_method),
    errorCode: toNullStr(r.error_code),
    ttftMs: r.ttft_ms !== undefined && r.ttft_ms !== null ? toNum(r.ttft_ms) : null,
    budgetCheckMs:
      r.budget_check_ms !== undefined && r.budget_check_ms !== null
        ? toNum(r.budget_check_ms)
        : null,
    modelArmorMs:
      r.model_armor_ms !== undefined && r.model_armor_ms !== null
        ? toNum(r.model_armor_ms)
        : null,
    toolCallCount: r.tool_call_count !== undefined && r.tool_call_count !== null ? toNum(r.tool_call_count) : null,
    toolNames: r.tool_names_json ? parseJson<string[]>(r.tool_names_json, []) : undefined,
    declaredToolCount:
      r.declared_tool_count !== undefined && r.declared_tool_count !== null
        ? toNum(r.declared_tool_count)
        : null,
    toolSchemaEstTokens:
      r.tool_schema_est_tokens !== undefined && r.tool_schema_est_tokens !== null
        ? toNum(r.tool_schema_est_tokens)
        : null,
    repoSlug: toNullStr(r.repo_slug),
    projectTag: toNullStr(r.project_tag),
    workflowType: toFinOpsWorkflowType(r.workflow_type),
    conversationId: toNullStr(r.conversation_id),
    effort: toNullStr(r.effort),
  };
}

function mapToolUsageRow(r: SqlRow): ToolUsageEvent {
  return {
    eventId: toStr(r.event_id),
    eventTs: toStr(r.event_ts),
    telemetrySource: (toStr(r.telemetry_source, 'gateway_wire') as ToolTelemetrySource),
    eventKind: (toStr(r.event_kind, 'tool_execution') as ToolEventKind),
    requestId: toNullStr(r.request_id),
    traceId: toNullStr(r.trace_id),
    conversationId: toNullStr(r.conversation_id),
    trajectoryId: toNullStr(r.trajectory_id),
    executionId: toNullStr(r.execution_id),
    toolCallId: toNullStr(r.tool_call_id),
    orgId: toStr(r.org_id),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    userId: toStr(r.user_id),
    userEmail: toStr(r.user_email),
    clientSurface: toStr(r.client_surface, 'antigravity'),
    clientVersion: toNullStr(r.client_version),
    authMethod: toNullStr(r.auth_method),
    servedModel: toNullStr(r.served_model),
    toolName: toStr(r.tool_name, 'unknown_tool'),
    toolCategory: normalizeToolCategory(toStr(r.tool_category)),
    mcpServer: toNullStr(r.mcp_server),
    stepType: toNullStr(r.step_type),
    status: (toStr(r.status, 'DONE') as ToolExecutionStatus),
    errorCode: toNullStr(r.error_code),
    durationMs: r.duration_ms !== undefined && r.duration_ms !== null ? toNum(r.duration_ms) : null,
    argBytes: r.arg_bytes !== undefined && r.arg_bytes !== null ? toNum(r.arg_bytes) : null,
    resultBytes: r.result_bytes !== undefined && r.result_bytes !== null ? toNum(r.result_bytes) : null,
    resultEstTokens:
      r.result_est_tokens !== undefined && r.result_est_tokens !== null
        ? toNum(r.result_est_tokens)
        : null,
    declaredToolCount:
      r.declared_tool_count !== undefined && r.declared_tool_count !== null
        ? toNum(r.declared_tool_count)
        : null,
    toolSchemaEstTokens:
      r.tool_schema_est_tokens !== undefined && r.tool_schema_est_tokens !== null
        ? toNum(r.tool_schema_est_tokens)
        : null,
    attributedUsd:
      r.attributed_usd !== undefined && r.attributed_usd !== null ? toNum(r.attributed_usd) : null,
    generatorInvocations:
      r.generator_invocations !== undefined && r.generator_invocations !== null
        ? toNum(r.generator_invocations)
        : null,
    programmingLanguage: toNullStr(r.programming_language),
    terminationReason: toNullStr(r.termination_reason),
    repoSlug: toNullStr(r.repo_slug),
    projectTag: toNullStr(r.project_tag),
    workflowType: toNullStr(r.workflow_type),
  };
}

function mapSocRow(r: SqlRow): SocAuditEvent {
  return {
    auditId: toStr(r.audit_id),
    requestId: toStr(r.request_id),
    traceId: toStr(r.trace_id),
    eventTs: toStr(r.event_ts),
    userEmail: toStr(r.user_email),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    servedModel: toStr(r.served_model),
    modelArmorVerdict: toStr(r.model_armor_verdict) as ModelArmorVerdict,
    detectedFindings: parseJson<string[]>(r.detected_findings_json, []),
    redactedPromptJson: toStr(r.redacted_prompt_json),
    redactedResponseText: toStr(r.redacted_response_text),
    clientIpHash: toNullStr(r.client_ip_hash),
    isTest: toBool(r.is_test),
    isEval: toBool(r.is_eval),
    testActorEmail: toNullStr(r.test_actor_email),
  };
}

function toSocTriageStatus(raw: unknown): SocTriageStatus {
  const s = toStr(raw);
  if (s === 'investigating' || s === 'resolved' || s === 'false_positive') return s;
  return 'open';
}

function mapSocTriageRow(r: SqlRow): SocCaseTriage {
  return {
    auditId: toStr(r.audit_id),
    triageStatus: toSocTriageStatus(r.triage_status),
    assigneeEmail: toNullStr(r.assignee_email),
    resolutionNote: toNullStr(r.resolution_note),
    ticketUrl: toNullStr(r.ticket_url),
    updatedBy: toStr(r.updated_by),
    updatedAt: toStr(r.updated_at),
  };
}

function toFinOpsAnomalyType(raw: unknown): FinOpsAnomalyType {
  return toStr(raw) === 'hourly_runaway' ? 'hourly_runaway' : 'daily_spike';
}

function toFinOpsAnomalySeverity(raw: unknown): FinOpsAnomalySeverity {
  return toStr(raw) === 'critical' ? 'critical' : 'warning';
}

function toFinOpsAnomalyStatus(raw: unknown): FinOpsAnomalyStatus {
  const s = toStr(raw);
  if (s === 'acked' || s === 'resolved' || s === 'false_positive') return s;
  return 'open';
}

function mapFinOpsAnomalyRow(r: SqlRow): FinOpsAnomaly {
  return {
    anomalyId: toStr(r.anomaly_id),
    scopeType: toStr(r.scope_type) as ScopeType,
    scopeId: toStr(r.scope_id),
    scopeName: toStr(r.scope_name),
    anomalyType: toFinOpsAnomalyType(r.anomaly_type),
    severity: toFinOpsAnomalySeverity(r.severity),
    observedUsd: toNum(r.observed_usd),
    baselineUsd: toNum(r.baseline_usd),
    zScore: toNum(r.z_score),
    status: toFinOpsAnomalyStatus(r.status),
    detailJson: toNullStr(r.detail_json),
    detectedAt: toStr(r.detected_at),
    updatedBy: toNullStr(r.updated_by),
    updatedAt: toStr(r.updated_at),
  };
}

function mapServiceAccountRow(r: SqlRow): ServiceAccount {
  const rawCidrs = parseJson<unknown>(r.allowed_cidrs_json, []);
  const allowedCidrs = Array.isArray(rawCidrs)
    ? Array.from(new Set(rawCidrs.map((v) => toStr(v).trim()).filter(Boolean)))
    : [];
  const allowedModelIds = r.allowed_model_ids_json
    ? normalizeStringList(parseJson<string[] | null>(r.allowed_model_ids_json, null))
    : null;
  return {
    saId: toStr(r.sa_id),
    name: toStr(r.name),
    description: toNullStr(r.description),
    ownerUserId: toNullStr(r.owner_user_id),
    orgId: toStr(r.org_id),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    wifIssuer: toStr(r.wif_issuer),
    wifSubjectPattern: toStr(r.wif_subject_pattern),
    wifAudience: toNullStr(r.wif_audience),
    allowedCidrs,
    allowedModelIds,
    monthlyUsdLimit: toNum(r.monthly_usd_limit),
    status: (toStr(r.status) === 'revoked' ? 'revoked' : 'active') as ServiceAccountStatus,
    expiresAt: toNullStr(r.expires_at),
    lastUsedAt: toNullStr(r.last_used_at),
    revokedBefore: toNullStr(r.revoked_before),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapSpanRow(r: SqlRow): TraceSpan {
  return {
    spanId: toStr(r.span_id),
    traceId: toStr(r.trace_id),
    parentSpanId: toNullStr(r.parent_span_id),
    name: toStr(r.name),
    service: toStr(r.service),
    startOffsetMs: toNum(r.start_offset_ms),
    durationMs: toNum(r.duration_ms),
    status: toStr(r.status) as TraceSpan['status'],
    attributes: parseJson<Record<string, string | number | boolean>>(r.attributes_json, {}),
  };
}

function mapAlertRow(r: SqlRow): BudgetAlertEvent {
  return {
    alertId: toStr(r.alert_id),
    eventTs: toStr(r.event_ts),
    scopeType: toStr(r.scope_type) as EnforcementScope,
    scopeId: toStr(r.scope_id),
    scopeName: toStr(r.scope_name),
    thresholdPct: toNum(r.threshold_pct),
    actualPct: toNum(r.actual_pct),
    spendUsd: toNum(r.spend_usd),
    effectiveLimitUsd: toNum(r.effective_limit_usd),
    requestedModel: toStr(r.requested_model),
    actionTaken: toStr(r.action_taken) as BudgetAlertEvent['actionTaken'],
    userEmail: toNullStr(r.user_email),
    acknowledged: toBool(r.acknowledged),
    digestSentAt: toNullStr(r.digest_sent_at),
  };
}

function mapEnrolledDeviceRecordRow(r: SqlRow): EnrolledDeviceRecord {
  return {
    deviceId: toStr(r.device_id),
    userId: toStr(r.user_id),
    userEmail: toStr(r.user_email, ''),
    ...(r.user_display_name ? { userDisplayName: toStr(r.user_display_name) } : {}),
    ...(r.bu_id ? { buId: toStr(r.bu_id) } : {}),
    ...(r.team_id ? { teamId: toStr(r.team_id) } : {}),
    deviceName: toStr(r.device_name),
    os: toStr(r.os),
    arch: toStr(r.arch),
    clientVersion: toStr(r.client_version),
    publicJwkJson: toStr(r.public_jwk_json),
    jwkThumbprint: toStr(r.jwk_thumbprint),
    refreshTokenHash: toStr(r.refresh_token_hash),
    prevRefreshTokenHash: toNullStr(r.prev_refresh_token_hash),
    prevRefreshRotatedAt: toNullStr(r.prev_refresh_rotated_at),
    consumedRefreshTokenHashes: parseConsumedRefreshTokenHashes(r.consumed_refresh_hashes_json),
    refreshFamilyId: toStr(r.refresh_family_id),
    refreshExpiresAt: toStr(r.refresh_expires_at),
    status: (toStr(r.status, 'active') === 'revoked' ? 'revoked' : 'active') as EnrolledDeviceStatus,
    createdAt: toStr(r.created_at),
    lastSeenAt: toStr(r.last_seen_at),
    revokedAt: toNullStr(r.revoked_at),
    revokeReason: toNullStr(r.revoke_reason),
  };
}

function toPublicEnrolledDevice(rec: EnrolledDeviceRecord): EnrolledDevice {
  return {
    deviceId: rec.deviceId,
    userId: rec.userId,
    userEmail: rec.userEmail,
    ...(rec.userDisplayName !== undefined ? { userDisplayName: rec.userDisplayName } : {}),
    ...(rec.buId !== undefined ? { buId: rec.buId } : {}),
    ...(rec.teamId !== undefined ? { teamId: rec.teamId } : {}),
    deviceName: rec.deviceName,
    os: rec.os,
    arch: rec.arch,
    clientVersion: rec.clientVersion,
    jwkThumbprint: rec.jwkThumbprint,
    status: rec.status,
    createdAt: rec.createdAt,
    lastSeenAt: rec.lastSeenAt,
    revokedAt: rec.revokedAt,
    revokeReason: rec.revokeReason,
  };
}

function mapBrokerEnrollmentRow(r: SqlRow): BrokerEnrollmentRecord {
  return {
    enrollmentId: toStr(r.enrollment_id),
    userCode: toNullStr(r.user_code),
    deviceName: toStr(r.device_name),
    os: toStr(r.os),
    arch: toStr(r.arch),
    clientVersion: toStr(r.client_version),
    publicJwkJson: toStr(r.public_jwk_json, '{}'),
    jwkThumbprint: toStr(r.jwk_thumbprint),
    codeChallenge: toStr(r.code_challenge),
    status: toStr(r.status, 'pending') as BrokerEnrollmentStatus,
    approvedUserId: toNullStr(r.approved_user_id),
    exchangeCode: toNullStr(r.exchange_code),
    bootstrapCodeHash: toNullStr(r.bootstrap_code_hash),
    bootstrapTeamId: toNullStr(r.bootstrap_team_id),
    requestIpPrefix: toNullStr(r.request_ip_prefix),
    expiresAt: toStr(r.expires_at),
    consumedAt: toNullStr(r.consumed_at),
    createdAt: toStr(r.created_at),
  };
}

function mapPartnerConfigRow(r: SqlRow): PartnerFederationConfig {
  return {
    partnerId: toStr(r.partner_id),
    name: toStr(r.name),
    enabled: toBool(r.enabled),
    issuer: toStr(r.issuer),
    audience: toStr(r.audience),
    verificationMethod: toStr(r.verification_method) as PartnerVerificationMethod,
    jwksUrl: toNullStr(r.jwks_url),
    publicKeyPem: toNullStr(r.public_key_pem),
    secretEnvVar: toNullStr(r.secret_env_var),
    citizenIdClaim: toStr(r.citizen_id_claim, 'pid'),
    emailDomainFallback: toStr(r.email_domain_fallback, 'citizen.gov.local'),
    defaultTeamId: toNullStr(r.default_team_id),
    allowedTeamIds: parseJson<string[]>(r.allowed_team_ids_json, []),
    allowAutoProvision: toBool(r.allow_auto_provision),
    defaultMonthlyUsdLimit: toNum(r.default_monthly_usd_limit, 10),
    defaultDailyUsdLimit: toNum(r.default_daily_usd_limit, 2),
    maxParallelRequests: Math.round(toNum(r.max_parallel_requests, 2)),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

function mapPartnerSsoCodeRow(r: SqlRow): PartnerSsoCodeRecord {
  return {
    codeHash: toStr(r.code_hash),
    userId: toStr(r.user_id),
    enrollmentId: toNullStr(r.enrollment_id),
    expiresAt: toStr(r.expires_at),
    consumedAt: toNullStr(r.consumed_at),
    createdAt: toStr(r.created_at),
  };
}

function mapModelPricingHistoryRow(r: SqlRow): ModelPricingHistoryEntry {
  return {
    pricingId: toStr(r.pricing_id),
    modelId: toStr(r.model_id),
    effectiveFrom: toStr(r.effective_from),
    inputUsdPer1m: toNum(r.input_usd_per_1m),
    outputUsdPer1m: toNum(r.output_usd_per_1m),
    cachedInputUsdPer1m: toNum(r.cached_input_usd_per_1m),
    thinkingOutputUsdPer1m: toNum(r.thinking_output_usd_per_1m),
    contractedDiscountPct: toNum(r.contracted_discount_pct, 0),
    pricingCategory: toStr(r.pricing_category, 'Standard') || 'Standard',
    note: toNullStr(r.note),
    createdBy: toNullStr(r.created_by),
    createdAt: toStr(r.created_at),
  };
}

function toCommitmentType(raw: unknown): CommitmentType {
  const s = toStr(raw);
  if (s === 'provisioned_throughput_gsu' || s === 'enterprise_commit') return s;
  return 'gcp_cud';
}

function mapCommitmentPoolRow(r: SqlRow): CommitmentPool {
  return {
    commitmentId: toStr(r.commitment_id),
    name: toStr(r.name),
    provider: toStr(r.provider),
    modelFamily: toNullStr(r.model_family),
    commitmentType: toCommitmentType(r.commitment_type),
    monthlyCommitmentUsd: toNum(r.monthly_commitment_usd),
    discountPct: toNum(r.discount_pct, 0),
    effectiveFrom: toStr(r.effective_from),
    effectiveTo: toNullStr(r.effective_to),
    status: (toStr(r.status) === 'expired' ? 'expired' : 'active') as CommitmentPoolStatus,
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
  };
}

export function parseBillingPeriodClosureSnapshot(
  raw: unknown,
): BillingPeriodClosureSnapshot | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = parseJson<unknown>(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!Array.isArray((parsed as Record<string, unknown>).costCenters)) return null;
  return parsed as BillingPeriodClosureSnapshot;
}

function mapBillingPeriodClosureRow(r: SqlRow): BillingPeriodClosure {
  const fx = toNum(r.frozen_fx_rate, 1);
  return {
    billingMonth: toStr(r.billing_month),
    status: (toStr(r.status) === 'locked' ? 'locked' : 'open') as BillingPeriodClosureStatus,
    frozenCurrency: toDisplayCurrency(r.frozen_currency),
    frozenFxRate: fx > 0 ? fx : 1,
    totalSpendUsd: toNum(r.total_spend_usd),
    totalBudgetUsd: toNum(r.total_budget_usd),
    disputeNotes: toNullStr(r.dispute_notes),
    exportSha256: toNullStr(r.export_sha256),
    lockedBy: toNullStr(r.locked_by),
    lockedAt: toNullStr(r.locked_at),
    snapshot: parseBillingPeriodClosureSnapshot(r.snapshot_json),
    updatedAt: toStr(r.updated_at),
  };
}

function mapAdminApiTokenRow(r: SqlRow): AdminApiToken {
  const rawScopes = parseJson<unknown>(r.scopes_json, []);
  const scopes = Array.isArray(rawScopes)
    ? Array.from(new Set(rawScopes.map((s) => toStr(s).trim()).filter(Boolean)))
    : [];
  return {
    tokenId: toStr(r.token_id),
    name: toStr(r.name),
    tokenPrefix: toStr(r.token_prefix),
    role: toStr(r.role) as UserRole,
    buId: toNullStr(r.bu_id),
    teamId: toNullStr(r.team_id),
    scopes,
    ownerUserId: toNullStr(r.owner_user_id),
    ownerEmail: toNullStr(r.owner_email),
    ownerDisplayName: toNullStr(r.owner_display_name),
    expiresAt: toNullStr(r.expires_at),
    lastUsedAt: toNullStr(r.last_used_at),
    status: (toStr(r.status) === 'revoked' ? 'revoked' : 'active') as AdminApiTokenStatus,
    createdAt: toStr(r.created_at),
  };
}

function toAccessReviewStatus(raw: unknown): AccessReviewCampaignStatus {
  const s = toStr(raw);
  if (s === 'in_progress' || s === 'completed' || s === 'canceled') return s;
  return 'open';
}

function toAccessReviewScopeType(raw: unknown): AccessReviewScopeType {
  const s = toStr(raw);
  if (s === 'bu' || s === 'team') return s;
  return 'org';
}

function toAccessReviewDecision(raw: unknown): AccessReviewItemDecision {
  const s = toStr(raw);
  if (s === 'certify' || s === 'revoke' || s === 'downgrade') return s;
  return 'pending';
}

function mapAccessReviewCampaignRow(r: SqlRow): AccessReviewCampaign {
  return {
    reviewId: toStr(r.review_id),
    name: toStr(r.name),
    quarterLabel: toStr(r.quarter_label),
    scopeType: toAccessReviewScopeType(r.scope_type),
    scopeId: toStr(r.scope_id),
    status: toAccessReviewStatus(r.status),
    dueDate: toNullStr(r.due_date),
    createdBy: toStr(r.created_by),
    createdAt: toStr(r.created_at),
    completedAt: toNullStr(r.completed_at),
    updatedAt: toStr(r.updated_at),
    ...(r.total_items !== undefined ? { totalItems: Math.round(toNum(r.total_items, 0)) } : {}),
    ...(r.pending_items !== undefined ? { pendingItems: Math.round(toNum(r.pending_items, 0)) } : {}),
    ...(r.certified_items !== undefined
      ? { certifiedItems: Math.round(toNum(r.certified_items, 0)) }
      : {}),
    ...(r.revoked_items !== undefined ? { revokedItems: Math.round(toNum(r.revoked_items, 0)) } : {}),
    ...(r.downgraded_items !== undefined
      ? { downgradedItems: Math.round(toNum(r.downgraded_items, 0)) }
      : {}),
  };
}

function mapAccessReviewItemRow(r: SqlRow): AccessReviewItem {
  return {
    itemId: toStr(r.item_id),
    reviewId: toStr(r.review_id),
    userId: toStr(r.user_id),
    userEmail: toStr(r.user_email),
    displayName: toStr(r.display_name),
    buId: toStr(r.bu_id),
    teamId: toStr(r.team_id),
    currentRole: toStr(r.user_role) as UserRole,
    currentStatus: toStr(r.current_status) as UserStatus,
    activeKeyCount: Math.round(toNum(r.active_key_count, 0)),
    activeDeviceCount: Math.round(toNum(r.active_device_count, 0)),
    decision: toAccessReviewDecision(r.decision),
    newRole: toNullStr(r.new_role) as UserRole | null,
    reviewerEmail: toNullStr(r.reviewer_email),
    decisionNote: toNullStr(r.decision_note),
    decidedAt: toNullStr(r.decided_at),
    createdAt: toStr(r.created_at),
  };
}

function toEvalSourceMode(raw: unknown): EvalSourceMode {
  const s = toStr(raw);
  if (s === 'logs_soc' || s === 'logs_telemetry' || s === 'scratch') return s;
  return 'scratch';
}

function toEvalExecutionMode(raw: unknown): EvalExecutionMode {
  return toStr(raw) === 'single_shot' ? 'single_shot' : 'agent_workspace';
}

function toEvalJudgeMode(raw: unknown): EvalJudgeMode {
  return toStr(raw) === 'deterministic_only' ? 'deterministic_only' : 'expert_blind';
}

function toEvalRunStatus(raw: unknown): EvalRunStatus {
  const s = toStr(raw);
  if (
    s === 'queued' ||
    s === 'running' ||
    s === 'judging' ||
    s === 'completed' ||
    s === 'failed' ||
    s === 'canceled'
  ) {
    return s;
  }
  return 'queued';
}

function toEvalTrialStatus(raw: unknown): EvalTrialStatus {
  const s = toStr(raw);
  if (
    s === 'pending' ||
    s === 'running' ||
    s === 'passed' ||
    s === 'failed' ||
    s === 'error' ||
    s === 'skipped' ||
    s === 'budget_capped'
  ) {
    return s;
  }
  return 'pending';
}

export function toEvalEffort(raw: unknown): EvalEffort {
  const s = String(raw ?? '');
  return (EVAL_EFFORTS as readonly string[]).includes(s) ? (s as EvalEffort) : 'default';
}

export function toEvalRunnerState(raw: unknown): EvalRunnerState | null {
  return raw === 'starting' || raw === 'running' || raw === 'stopped' ? raw : null;
}

export function toEvalFailureCode(raw: unknown): EvalFailureCode | null {
  const s = String(raw ?? '');
  return (EVAL_FAILURE_CODES as readonly string[]).includes(s) ? (s as EvalFailureCode) : null;
}

export function toEvalRecheckState(raw: unknown): 'waiting' | 'running' | null {
  return raw === 'waiting' || raw === 'running' ? raw : null;
}

export function countEvalStatuses(trials: ReadonlyArray<{ status: string }>): EvalStatusCounts {
  const counts: EvalStatusCounts = { passed: 0, failed: 0, error: 0, skipped: 0 };
  let budgetCapped = 0;
  for (const t of trials) {
    if (
      t.status === 'passed' ||
      t.status === 'failed' ||
      t.status === 'error' ||
      t.status === 'skipped'
    ) {
      counts[t.status] += 1;
    } else if (t.status === 'budget_capped') {
      budgetCapped += 1;
    }
  }
  if (budgetCapped > 0) counts.budgetCapped = budgetCapped;
  return counts;
}

export function countEvalStatusRows(
  rows: ReadonlyArray<{ status?: unknown; cnt?: unknown }>,
): EvalStatusCounts {
  const counts: EvalStatusCounts = { passed: 0, failed: 0, error: 0, skipped: 0 };
  let budgetCapped = 0;
  for (const row of rows) {
    const status = String(row.status ?? '');
    const cnt = Math.max(0, Math.round(toNum(row.cnt, 0)));
    if (status === 'passed' || status === 'failed' || status === 'error' || status === 'skipped') {
      counts[status] = cnt;
    } else if (status === 'budget_capped') {
      budgetCapped = cnt;
    }
  }
  if (budgetCapped > 0) counts.budgetCapped = budgetCapped;
  return counts;
}

export function parseEvalRecheckMeta(raw: unknown): EvalRecheckMeta | null {
  if (raw === null || raw === undefined) return null;
  const parsed = parseJson<Partial<EvalRecheckMeta> | null>(raw, null);
  if (!parsed || typeof parsed !== 'object') return null;
  const counts = (c: unknown): EvalStatusCounts => {
    const o = c && typeof c === 'object' ? (c as Partial<EvalStatusCounts>) : {};
    return {
      passed: Math.max(0, Math.round(toNum(o.passed, 0))),
      failed: Math.max(0, Math.round(toNum(o.failed, 0))),
      error: Math.max(0, Math.round(toNum(o.error, 0))),
      skipped: Math.max(0, Math.round(toNum(o.skipped, 0))),
    };
  };
  return {
    active: Boolean(parsed.active),
    total: Math.max(0, Math.round(toNum(parsed.total, 0))),
    changed: Math.max(0, Math.round(toNum(parsed.changed, 0))),
    actorEmail: toStr(parsed.actorEmail, 'ops-admin@local'),
    actorRole: toStr(parsed.actorRole, 'org_admin'),
    before: counts(parsed.before),
    retryTrialIds: Array.isArray(parsed.retryTrialIds)
      ? parsed.retryTrialIds.filter((id): id is string => typeof id === 'string')
      : [],
  };
}

/** Trims, drops duplicates, keeps order. */
export function normalizeEvalSettings(settings: readonly EvalSetting[]): EvalSetting[] {
  const byKey = new Map<string, EvalSetting>();
  for (const s of settings) {
    const setting = { modelId: s.modelId.trim(), effort: s.effort };
    if (setting.modelId) byKey.set(settingKey(setting), byKey.get(settingKey(setting)) ?? setting);
  }
  return [...byKey.values()];
}

/** The hidden tests to store when a task is saved again, or `undefined` to keep the current ones. */
export function hiddenTestsToSave(input: {
  hiddenTests?: EvalTaskFile[];
  hiddenTestCount?: number;
}): EvalTaskFile[] | undefined {
  if (input.hiddenTests === undefined) return undefined;
  if (input.hiddenTests.length === 0 && (input.hiddenTestCount ?? 0) > 0) return undefined;
  return input.hiddenTests;
}

/** The grading notes to store when a task is saved again, or `undefined` to keep the current ones. */
export function gradingToSave(input: {
  grading?: EvalGrading | null;
  hiddenTests?: EvalTaskFile[];
  hiddenTestCount?: number;
}): EvalGrading | null | undefined {
  if (input.grading !== undefined && input.grading !== null) return input.grading;
  if (input.grading === undefined) return undefined;
  // A redacted task comes back from a browser with `grading: null` while its hidden tests remain.
  if (hiddenTestsToSave(input) === undefined && (input.hiddenTestCount ?? 0) > 0) return undefined;
  return null;
}

export function evalMaxCostPerAttempt(input: {
  maxBudgetUsd: number;
  maxCostPerAttemptUsd?: number;
}): number {
  return Math.min(
    input.maxCostPerAttemptUsd ?? EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
    input.maxBudgetUsd,
  );
}

/**
 * Resolves the positive per-attempt claim holdback in USD.
 * Rejects zero, negative, or non-finite `expectedCostUsd` by falling back to `maxCostPerAttemptUsd`.
 */
export function resolveEvalClaimHoldbackUsd(
  maxCostPerAttemptUsd: number,
  expectedCostUsd?: number,
): number {
  const safeMax =
    Number.isFinite(maxCostPerAttemptUsd) && maxCostPerAttemptUsd > 0
      ? maxCostPerAttemptUsd
      : EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD;
  return expectedCostUsd !== undefined && Number.isFinite(expectedCostUsd) && expectedCostUsd > 0
    ? Math.min(expectedCostUsd, safeMax)
    : safeMax;
}

/**
 * Can one more attempt start within `maxBudgetUsd`?
 * When a strictly positive finite `expectedCostUsd` is supplied, holds back the expected cost per
 * in-flight attempt (capped at `maxCostPerAttemptUsd`) instead of the full worst-case ceiling.
 */
export function evalSpendAllowsClaim(
  spentUsd: number,
  inFlight: number,
  maxCostPerAttemptUsd: number,
  maxBudgetUsd: number,
  expectedCostUsd?: number,
): boolean {
  const holdbackUsd = resolveEvalClaimHoldbackUsd(maxCostPerAttemptUsd, expectedCostUsd);
  return spentUsd + (inFlight + 1) * holdbackUsd <= maxBudgetUsd + 1e-9;
}

export const EVAL_SPEND_LIMIT_REASON = 'Stopped at the spend limit for this run.';
export const EVAL_WORKER_LOST_REASON = 'The test runner stopped responding.';
export const EVAL_BUILTIN_ENDED_REASON = 'Ended by an upgrade. Start a new run to compare settings.';

/** Compares two sha256 hex strings in constant time. */
export function sameHash(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function mapEvalSuiteRow(r: SqlRow): EvalSuite {
  return {
    suiteId: toStr(r.suite_id),
    name: toStr(r.name),
    description: toStr(r.description, ''),
    sourceMode: toEvalSourceMode(r.source_mode),
    containsSocPrompt: toBool(r.contains_soc_prompt),
    sourceBuId: toNullStr(r.source_bu_id),
    expiresAt: toNullStr(r.expires_at),
    createdBy: toStr(r.created_by),
    createdAt: toStr(r.created_at),
    updatedAt: toStr(r.updated_at),
    archivedAt: toNullStr(r.archived_at),
    ...(r.case_count !== undefined && r.case_count !== null
      ? { caseCount: Math.round(toNum(r.case_count, 0)) }
      : {}),
  };
}

function mapEvalCaseRow(r: SqlRow): EvalCase {
  const schemaCols =
    r.schema_columns_json === null || r.schema_columns_json === undefined
      ? undefined
      : parseJson<string[] | undefined>(r.schema_columns_json, undefined);
  return {
    caseId: toStr(r.case_id),
    suiteId: toStr(r.suite_id),
    title: toStr(r.title),
    category: toStr(r.category, 'custom'),
    language: toStr(r.language, 'typescript'),
    executionMode: toEvalExecutionMode(r.execution_mode),
    promptText: toStr(r.prompt_text),
    workspaceFiles: parseJson<EvalWorkspaceFile[]>(r.workspace_files_json, []),
    testCode: toNullStr(r.test_code),
    allowedPackages: parseJson<string[]>(r.allowed_packages_json, []),
    expectedTools: parseJson<string[]>(r.expected_tools_json, []),
    ...(schemaCols !== undefined ? { schemaColumns: schemaCols } : {}),
    baseline:
      r.baseline_json === null || r.baseline_json === undefined
        ? null
        : parseJson<EvalCaseBaseline | null>(r.baseline_json, null),
    sortOrder: Math.round(toNum(r.sort_order, 0)),
    jobType: jobTypeFromCategory(toNullStr(r.category)),
    hiddenTests: parseJson<EvalTaskFile[]>(r.hidden_tests_json, []),
    testRunner: r.test_runner === 'node' || r.test_runner === 'python' ? r.test_runner : null,
    grading:
      r.grading_json === null || r.grading_json === undefined
        ? null
        : parseJson<EvalGrading | null>(r.grading_json, null),
  };
}

function mapEvalRunRow(r: SqlRow): EvalRun {
  const targetModels = parseJson<string[]>(r.target_models_json, []);
  return {
    runId: toStr(r.run_id),
    suiteId: toStr(r.suite_id),
    ...(r.suite_name !== undefined && r.suite_name !== null
      ? { suiteName: toStr(r.suite_name) }
      : {}),
    status: toEvalRunStatus(r.status),
    targetModels,
    settings: parseJson<EvalSetting[] | null>(r.settings_json, null) ??
      targetModels.map((modelId) => ({ modelId, effort: 'default' })),
    attempts: Math.max(1, Math.round(toNum(r.attempts, 1))),
    harness: r.harness === 'agy' ? 'agy' : 'builtin',
    harnessVersion: toNullStr(r.harness_version),
    runnerState: toEvalRunnerState(r.runner_state),
    maxCostPerAttemptUsd:
      r.max_cost_per_attempt_usd === null || r.max_cost_per_attempt_usd === undefined
        ? null
        : toNum(r.max_cost_per_attempt_usd),
    statusReason: toNullStr(r.status_reason),
    judgeModelId: toNullStr(r.judge_model_id),
    judgeMode: toEvalJudgeMode(r.judge_mode),
    maxTurns: Math.max(1, Math.round(toNum(r.max_turns, 6))),
    maxBudgetUsd: toNum(r.max_budget_usd, EVAL_DEFAULT_MAX_BUDGET_USD),
    totalTrials: Math.round(toNum(r.total_trials, 0)),
    completedTrials: Math.round(toNum(r.completed_trials, 0)),
    totalCostUsd: toNum(r.total_cost_usd, 0),
    verdict:
      r.verdict_json === null || r.verdict_json === undefined
        ? null
        : parseJson<EvalExecutiveVerdict | null>(r.verdict_json, null),
    createdBy: toStr(r.created_by),
    buId: toNullStr(r.bu_id),
    createdAt: toStr(r.created_at),
    finishedAt: toNullStr(r.finished_at),
  };
}

function mapEvalTrialRow(r: SqlRow): EvalTrial {
  const hallucinations = parseJson<HallucinationEvidence[]>(r.hallucinations_json, []);
  return {
    trialId: toStr(r.trial_id),
    runId: toStr(r.run_id),
    caseId: toStr(r.case_id),
    modelId: toStr(r.model_id),
    effort: toEvalEffort(r.effort),
    attempt: Math.max(1, Math.round(toNum(r.attempt, 1))),
    status: toEvalTrialStatus(r.status),
    claimedBy: toNullStr(r.claimed_by),
    heartbeatAt: toNullStr(r.heartbeat_at),
    servedModel: toNullStr(r.served_model),
    wasDowngraded: toBool(r.was_downgraded),
    modelArmorVerdict: toNullStr(r.model_armor_verdict),
    errorCode: toNullStr(r.error_code),
    blockCategory: toNullStr(r.block_category),
    turnsCount: Math.round(toNum(r.turns_count, 0)),
    stepsCount: Math.round(toNum(r.steps_count, 0)),
    observedEfforts: parseJson<string[]>(r.observed_efforts_json, []),
    toolCallsCount: Math.round(toNum(r.tool_calls_count, 0)),
    toolErrorsCount: Math.round(toNum(r.tool_errors_count, 0)),
    inputTokens: Math.round(toNum(r.input_tokens, 0)),
    cachedTokens: Math.round(toNum(r.cached_tokens, 0)),
    outputTokens: Math.round(toNum(r.output_tokens, 0)),
    thinkingTokens: Math.round(toNum(r.thinking_tokens, 0)),
    costUsd: toNum(r.cost_usd, 0),
    latencyMs: toNum(r.latency_ms, 0),
    ttftMs: r.ttft_ms === null || r.ttft_ms === undefined ? null : toNum(r.ttft_ms),
    compilePassed:
      r.compile_passed === null || r.compile_passed === undefined
        ? null
        : toBool(r.compile_passed),
    testsPassed: Math.round(toNum(r.tests_passed, 0)),
    testsTotal: Math.round(toNum(r.tests_total, 0)),
    testsFailedNames: parseJson<string[]>(r.tests_failed_json, []),
    hallucinationCount: Math.round(toNum(r.hallucination_count, hallucinations.length)),
    hallucinations,
    deterministicScore:
      r.deterministic_score === null || r.deterministic_score === undefined
        ? null
        : toNum(r.deterministic_score),
    judgeScore:
      r.judge_score === null || r.judge_score === undefined ? null : toNum(r.judge_score),
    judgeRubric:
      r.judge_rubric_json === null || r.judge_rubric_json === undefined
        ? null
        : parseJson<ExpertRubricScore | null>(r.judge_rubric_json, null),
    compositeScore:
      r.composite_score === null || r.composite_score === undefined
        ? null
        : toNum(r.composite_score),
    finalDiff: r.final_diff === null || r.final_diff === undefined ? null : String(r.final_diff),
    finalOutputText: toNullStr(r.final_output_text),
    failureReason: toNullStr(r.failure_reason),
    explanation: toNullStr(r.explanation),
    failureCode: toEvalFailureCode(r.failure_code),
    checks:
      r.checks_json === null || r.checks_json === undefined
        ? null
        : parseJson<EvalTrialChecks | null>(r.checks_json, null),
    recheckState: toEvalRecheckState(r.recheck_state),
  };
}

function mapEvalTrialTurnRow(r: SqlRow): EvalTrialTurn {
  return {
    turnId: toStr(r.turn_id),
    trialId: toStr(r.trial_id),
    turnIndex: Math.round(toNum(r.turn_index, 0)),
    requestId: toNullStr(r.request_id),
    traceId: toNullStr(r.trace_id),
    toolCalls: parseJson<EvalTrialToolCall[]>(r.tool_calls_json, []),
    toolResults: parseJson<EvalTrialToolResult[]>(r.tool_results_json, []),
    inputTokens: Math.round(toNum(r.input_tokens, 0)),
    cachedTokens: Math.round(toNum(r.cached_tokens, 0)),
    outputTokens: Math.round(toNum(r.output_tokens, 0)),
    thinkingTokens: Math.round(toNum(r.thinking_tokens, 0)),
    costUsd: toNum(r.cost_usd, 0),
    latencyMs: toNum(r.latency_ms, 0),
    modelArmorVerdict: toNullStr(r.model_armor_verdict),
  };
}

function deriveQuarterLabel(iso: string): string {
  const dt = new Date(iso);
  const year = Number.isNaN(dt.getTime()) ? new Date().getUTCFullYear() : dt.getUTCFullYear();
  const month = Number.isNaN(dt.getTime()) ? new Date().getUTCMonth() : dt.getUTCMonth();
  const q = Math.floor(month / 3) + 1;
  return `${year}-Q${q}`;
}

/**
 * Local persistent repository backed by Node 24's built-in `node:sqlite` (`DatabaseSync`).
 * Zero native compilation required; provides 100% real SQL persistence across restarts.
 */
export class SqliteControlPlaneRepository implements ControlPlaneRepository {
  public readonly driver = 'sqlite' as const;
  private db: DatabaseSync | null = null;
  private readonly txStore = new AsyncLocalStorage<{ active: boolean }>();
  private txQueue: Promise<void> = Promise.resolve();

  constructor(private readonly dbPath: string) {}

  private conn(): DatabaseSync {
    if (!this.db) {
      throw new Error('SqliteControlPlaneRepository has not been initialized. Call init() first.');
    }
    return this.db;
  }

  public async init(_opts?: RepositoryInitOptions): Promise<void> {
    if (this.db) return;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS organizations (
        org_id        TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        cost_center   TEXT,
        active        INTEGER NOT NULL DEFAULT 1,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS business_units (
        bu_id           TEXT PRIMARY KEY,
        org_id          TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
        name            TEXT NOT NULL,
        cost_center     TEXT,
        bu_admin_email  TEXT,
        active          INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS teams (
        team_id          TEXT PRIMARY KEY,
        bu_id            TEXT NOT NULL REFERENCES business_units(bu_id) ON DELETE CASCADE,
        org_id           TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
        name             TEXT NOT NULL,
        manager_email    TEXT NOT NULL,
        litellm_team_id  TEXT UNIQUE,
        active              INTEGER NOT NULL DEFAULT 1,
        expires_at          TEXT,
        moved_from_bu_id    TEXT,
        moved_from_bu_name  TEXT,
        moved_at            TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id                  TEXT PRIMARY KEY,
        idp_provider             TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        idp_subject              TEXT NOT NULL,
        email                    TEXT NOT NULL UNIQUE,
        display_name             TEXT NOT NULL,
        password_hash            TEXT,
        mfa_secret_enc           TEXT,
        mfa_enabled              INTEGER NOT NULL DEFAULT 0,
        mfa_last_used_step       INTEGER,
        mfa_recovery_codes_json  TEXT,
        must_change_password     INTEGER NOT NULL DEFAULT 0,
        citizen_id_hash          TEXT,
        authoritative_source_id  TEXT,
        identity_conflict        INTEGER NOT NULL DEFAULT 0,
        identity_conflict_detail TEXT,
        session_version          INTEGER NOT NULL DEFAULT 1,
        org_id                   TEXT NOT NULL REFERENCES organizations(org_id),
        bu_id                    TEXT NOT NULL REFERENCES business_units(bu_id),
        team_id                  TEXT NOT NULL REFERENCES teams(team_id),
        role                     TEXT NOT NULL DEFAULT 'developer',
        status                   TEXT NOT NULL DEFAULT 'active',
        status_source            TEXT NOT NULL DEFAULT 'idp',
        offboarded_at            TEXT,
        offboarded_reason        TEXT,
        last_idp_sync_at         TEXT NOT NULL,
        created_at               TEXT NOT NULL,
        updated_at               TEXT NOT NULL,
        UNIQUE (idp_provider, idp_subject)
      );

      CREATE TABLE IF NOT EXISTS user_team_memberships (
        membership_id   TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        org_id          TEXT NOT NULL,
        bu_id           TEXT NOT NULL,
        team_id         TEXT NOT NULL,
        membership_type TEXT NOT NULL CHECK (membership_type IN ('primary', 'secondary')),
        scope_role      TEXT,
        source          TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'idp_group')),
        idp_mapping_id  TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        UNIQUE (user_id, team_id)
      );

      CREATE TABLE IF NOT EXISTS deleted_bu_labels (
        bu_id       TEXT PRIMARY KEY,
        org_id      TEXT NOT NULL,
        name        TEXT NOT NULL,
        cost_center TEXT NOT NULL,
        deleted_at  TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idp_config (
        id                             TEXT PRIMARY KEY,
        active_provider                TEXT NOT NULL CHECK (active_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        entra_tenant_id                TEXT NOT NULL,
        entra_client_id                TEXT NOT NULL,
        entra_issuer_url               TEXT NOT NULL,
        gcp_client_id                  TEXT NOT NULL,
        gcp_domain                     TEXT NOT NULL,
        gcp_customer_id                TEXT NOT NULL DEFAULT '',
        oidc_issuer_url                TEXT NOT NULL DEFAULT '',
        oidc_client_id                 TEXT NOT NULL DEFAULT '',
        oidc_groups_claim              TEXT NOT NULL DEFAULT 'groups',
        oidc_scopes                    TEXT NOT NULL DEFAULT '',
        oidc_acr_values                TEXT NOT NULL DEFAULT '',
        oidc_citizen_id_claim          TEXT NOT NULL DEFAULT '',
        saml_entity_id                 TEXT,
        saml_sso_url                   TEXT,
        saml_cert_pem                  TEXT,
        saml_metadata_url              TEXT,
        saml_allow_idp_initiated       INTEGER NOT NULL DEFAULT 0,
        unmapped_user_policy           TEXT NOT NULL DEFAULT 'deny' CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')),
        role_management_mode           TEXT NOT NULL DEFAULT 'platform_managed' CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')),
        explicit_role_management_mode  INTEGER NOT NULL DEFAULT 0,
        default_team_id                TEXT,
        allow_local_self_registration  INTEGER NOT NULL DEFAULT 0,
        bootstrap_admin_retired        INTEGER NOT NULL DEFAULT 0,
        auto_redirect_sso              INTEGER NOT NULL DEFAULT 0,
        require_admin_mfa              INTEGER NOT NULL DEFAULT 0,
        sync_interval_minutes          INTEGER NOT NULL DEFAULT 15,
        last_sync_at                   TEXT,
        last_verified_sso_at           TEXT,
        last_verified_admin_sso_at     TEXT,
        last_verified_admin_sso_email  TEXT,
        last_sync_mode                 TEXT,
        last_sync_groups_discovered    INTEGER,
        last_offboard_skipped_reason   TEXT,
        last_sync_failed_at            TEXT,
        last_sync_error                TEXT,
        last_live_test_at              TEXT,
        last_live_test_status          TEXT CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')),
        last_live_test_summary         TEXT,
        account_linking_policy         TEXT NOT NULL DEFAULT 'verified_email' CHECK (account_linking_policy IN ('verified_email', 'strict_per_source')),
        multi_idp_conflict_policy      TEXT NOT NULL DEFAULT 'source_priority' CHECK (multi_idp_conflict_policy IN ('source_priority', 'highest_privilege', 'manual_review')),
        cross_source_offboard_policy   TEXT NOT NULL DEFAULT 'primary_authoritative' CHECK (cross_source_offboard_policy IN ('primary_authoritative', 'all_sources_absent')),
        auto_offboard_enabled          INTEGER NOT NULL DEFAULT 1,
        updated_at                     TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idp_sources (
        source_id                     TEXT PRIMARY KEY,
        name                          TEXT NOT NULL,
        provider                      TEXT NOT NULL CHECK (provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        enabled                       INTEGER NOT NULL DEFAULT 1,
        is_primary                    INTEGER NOT NULL DEFAULT 0,
        priority                      INTEGER NOT NULL DEFAULT 100,
        allowed_domains_json          TEXT NOT NULL DEFAULT '[]',
        entra_tenant_id               TEXT NOT NULL DEFAULT '',
        entra_client_id               TEXT NOT NULL DEFAULT '',
        entra_issuer_url              TEXT NOT NULL DEFAULT '',
        gcp_client_id                 TEXT NOT NULL DEFAULT '',
        gcp_domain                    TEXT NOT NULL DEFAULT '',
        gcp_customer_id               TEXT NOT NULL DEFAULT '',
        oidc_issuer_url               TEXT NOT NULL DEFAULT '',
        oidc_client_id                TEXT NOT NULL DEFAULT '',
        oidc_groups_claim             TEXT NOT NULL DEFAULT 'groups',
        oidc_scopes                   TEXT NOT NULL DEFAULT '',
        oidc_acr_values               TEXT NOT NULL DEFAULT '',
        oidc_citizen_id_claim         TEXT NOT NULL DEFAULT '',
        saml_entity_id                TEXT,
        saml_sso_url                  TEXT,
        saml_certificate_pem          TEXT,
        saml_metadata_url             TEXT,
        saml_allow_idp_initiated      INTEGER NOT NULL DEFAULT 0,
        client_secret_ref             TEXT,
        scim_enabled                  INTEGER NOT NULL DEFAULT 0,
        scim_token_hash               TEXT,
        allow_local_self_registration INTEGER NOT NULL DEFAULT 0,
        unmapped_user_policy          TEXT NOT NULL DEFAULT 'deny' CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')),
        role_management_mode          TEXT NOT NULL DEFAULT 'platform_managed' CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')),
        explicit_role_management_mode INTEGER NOT NULL DEFAULT 0,
        default_team_id               TEXT,
        sync_interval_minutes         INTEGER NOT NULL DEFAULT 15,
        auto_offboard_enabled         INTEGER NOT NULL DEFAULT 0,
        last_verified_sso_at          TEXT,
        last_verified_admin_sso_at    TEXT,
        last_verified_admin_sso_email TEXT,
        last_live_test_at             TEXT,
        last_live_test_status         TEXT CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')),
        last_live_test_summary        TEXT,
        last_sync_at                  TEXT,
        last_sync_mode                TEXT,
        last_sync_groups_discovered   INTEGER,
        last_offboard_skipped_reason  TEXT,
        last_sync_failed_at           TEXT,
        last_sync_error               TEXT,
        created_at                    TEXT NOT NULL,
        updated_at                    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idp_group_mappings (
        mapping_id      TEXT PRIMARY KEY,
        source_id       TEXT,
        idp_provider    TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        idp_group_id    TEXT NOT NULL,
        idp_group_name  TEXT NOT NULL,
        org_id          TEXT NOT NULL REFERENCES organizations(org_id),
        bu_id           TEXT NOT NULL REFERENCES business_units(bu_id),
        team_id         TEXT NOT NULL REFERENCES teams(team_id),
        assigned_role   TEXT NOT NULL DEFAULT 'developer',
        priority        INTEGER NOT NULL DEFAULT 100,
        created_at      TEXT NOT NULL,
        UNIQUE (idp_provider, idp_group_id)
      );

      CREATE TABLE IF NOT EXISTS user_identities (
        identity_id      TEXT PRIMARY KEY,
        user_id          TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        source_id        TEXT,
        idp_provider     TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        idp_subject      TEXT NOT NULL,
        external_email   TEXT NOT NULL,
        email_verified   INTEGER NOT NULL DEFAULT 1,
        is_authoritative INTEGER NOT NULL DEFAULT 0,
        status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unlinked', 'disabled_in_idp')),
        last_groups_json TEXT NOT NULL DEFAULT '[]',
        last_seen_at     TEXT NOT NULL,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        UNIQUE (idp_provider, idp_subject)
      );

      CREATE TABLE IF NOT EXISTS budget_policies (
        policy_id              TEXT PRIMARY KEY,
        scope_type             TEXT NOT NULL,
        scope_id               TEXT NOT NULL,
        monthly_usd_limit      REAL NOT NULL,
        daily_usd_limit        REAL,
        alert_pct_1            INTEGER NOT NULL DEFAULT 70,
        alert_pct_2            INTEGER NOT NULL DEFAULT 85,
        downgrade_pct          INTEGER NOT NULL DEFAULT 90,
        hard_stop_pct          INTEGER NOT NULL DEFAULT 100,
        downgrade_map_json     TEXT NOT NULL,
        temp_topup_usd         REAL NOT NULL DEFAULT 0,
        temp_topup_expires_at  TEXT,
        reset_timezone         TEXT NOT NULL DEFAULT 'UTC',
        tpm_limit                     INTEGER,
        rpm_limit                     INTEGER,
        max_parallel_requests         INTEGER,
        allowed_models_json           TEXT,
        allowed_mcp_servers_json      TEXT,
        blocked_mcp_servers_json      TEXT,
        blocked_tools_json            TEXT,
        max_tool_schema_est_tokens    INTEGER,
        max_input_tokens_per_request  INTEGER,
        max_cost_usd_per_request      REAL,
        enforcement_mode              TEXT NOT NULL DEFAULT 'enforce',
        default_member_daily_usd_limit    REAL,
        default_member_monthly_usd_limit  REAL,
        default_member_monthly_uncapped   INTEGER,
        allowance_source                  TEXT NOT NULL DEFAULT 'inherited',
        updated_by                    TEXT,
        updated_at             TEXT NOT NULL,
        UNIQUE (scope_type, scope_id)
      );

      CREATE TABLE IF NOT EXISTS provider_credentials (
        credential_id           TEXT PRIMARY KEY,
        name                    TEXT NOT NULL,
        provider                TEXT NOT NULL,
        storage_mode            TEXT NOT NULL CHECK (storage_mode IN ('gcp_adc_keyless', 'gcp_secret_manager', 'litellm_encrypted_vault')),
        secret_manager_ref      TEXT,
        masked_key_preview      TEXT,
        key_fingerprint_sha256  TEXT,
        litellm_credential_name TEXT,
        api_base                TEXT,
        api_version             TEXT,
        status                  TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('verified', 'unverified', 'error', 'disabled')),
        last_tested_at          TEXT,
        last_test_status        TEXT CHECK (last_test_status IS NULL OR last_test_status IN ('passed', 'failed')),
        last_test_message       TEXT,
        rotated_at              TEXT,
        expires_at              TEXT,
        created_by              TEXT,
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_catalog (
        model_id                   TEXT PRIMARY KEY,
        display_name               TEXT NOT NULL,
        provider                   TEXT NOT NULL,
        publisher_id               TEXT,
        tier                       TEXT NOT NULL,
        enabled                    INTEGER NOT NULL DEFAULT 1,
        input_usd_per_1m           REAL NOT NULL,
        output_usd_per_1m          REAL NOT NULL,
        cached_input_usd_per_1m    REAL NOT NULL DEFAULT 0,
        thinking_output_usd_per_1m REAL NOT NULL DEFAULT 0,
        long_context_threshold     INTEGER NOT NULL DEFAULT 200000,
        long_context_multiplier    REAL NOT NULL DEFAULT 1.0,
        downgrade_target_model_id  TEXT,
        fallback_model_ids_json    TEXT,
        effort_levels_json         TEXT,
        context_window_tokens      INTEGER,
        max_output_tokens          INTEGER,
        supports_images            INTEGER,
        cache_write_usd_per_1m     REAL,
        cache_write_effective_at   TEXT,
        deployment_backend         TEXT NOT NULL DEFAULT 'vertex_model_garden_maas',
        wire_protocol              TEXT NOT NULL DEFAULT 'genai',
        upstream_model_id          TEXT,
        vertex_project             TEXT,
        vertex_location            TEXT,
        vertex_endpoint_id         TEXT,
        api_base                   TEXT,
        api_version                TEXT,
        aws_region                 TEXT,
        extra_headers_json         TEXT,
        auth_header_name           TEXT,
        auth_header_prefix         TEXT,
        allow_keyless_auth         INTEGER NOT NULL DEFAULT 0,
        credential_id              TEXT,
        litellm_model_id           TEXT,
        lifecycle_status           TEXT NOT NULL DEFAULT 'active',
        egress_boundary            TEXT NOT NULL DEFAULT 'in_perimeter_gcp',
        billing_reconciliation     TEXT NOT NULL DEFAULT 'gcp_billing_export',
        pilot_team_ids_json        TEXT NOT NULL DEFAULT '[]',
        deprecation_notice         TEXT,
        replacement_model_id       TEXT,
        compliance_approved_by     TEXT,
        compliance_approved_at     TEXT,
        last_live_test_at          TEXT,
        last_live_test_status      TEXT,
        last_live_test_latency_ms  INTEGER,
        last_live_test_error       TEXT,
        last_live_test_remediation TEXT,
        updated_at                 TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ops_settings (
        id                                  TEXT PRIMARY KEY,
        model_armor_mode                    TEXT NOT NULL,
        model_armor_template_id             TEXT NOT NULL,
        model_armor_tool_result_pi_action   TEXT NOT NULL DEFAULT 'leave_out',
        fail_closed_on_redis_error          INTEGER NOT NULL DEFAULT 1,
        slack_webhook_url                   TEXT,
        teams_webhook_url                   TEXT,
        alert_email_recipients_json         TEXT NOT NULL,
        default_reset_timezone              TEXT NOT NULL DEFAULT 'UTC',
        gateway_public_host                 TEXT NOT NULL,
        control_plane_host                  TEXT NOT NULL,
        prompt_audit_retention_days         INTEGER NOT NULL DEFAULT 90,
        auto_downgrade_enabled              INTEGER NOT NULL DEFAULT 1,
        default_downgrade_model_id          TEXT,
        default_fallback_model_ids_json     TEXT NOT NULL DEFAULT '[]',
        allow_phase1_static_keys            INTEGER NOT NULL DEFAULT 0,
        allow_managed_vault_api_keys        INTEGER NOT NULL DEFAULT 1,
        allow_private_vpc_endpoints         INTEGER NOT NULL DEFAULT 0,
        allowed_private_endpoint_hosts_json TEXT NOT NULL DEFAULT '[]',
        bq_billing_export_table         TEXT,
        bq_agy_vertex_direct_table      TEXT,
        bq_agy_vertex_audit_table       TEXT,
        deployment_profile              TEXT NOT NULL DEFAULT 'enterprise',
        zero_exposure_broker_enabled    INTEGER NOT NULL DEFAULT 1,
        broker_access_token_ttl_seconds INTEGER NOT NULL DEFAULT 900,
        broker_refresh_token_ttl_days   INTEGER NOT NULL DEFAULT 14,
        max_devices_per_user            INTEGER NOT NULL DEFAULT 2,
        enforce_antigravity_client_only INTEGER NOT NULL DEFAULT 0,
        require_citizen_id_dedup        INTEGER NOT NULL DEFAULT 0,
        dist_ide_extension_enabled      INTEGER NOT NULL DEFAULT 1,
        dist_desktop_installer_enabled  INTEGER NOT NULL DEFAULT 0,
        dist_mdm_kits_enabled           INTEGER NOT NULL DEFAULT 1,
        dist_browser_workspace_enabled  INTEGER NOT NULL DEFAULT 0,
        allow_pipe_to_shell_installers  INTEGER NOT NULL DEFAULT 0,
        primary_distribution_channel    TEXT NOT NULL DEFAULT 'ide_extension',
        extension_publisher_id          TEXT NOT NULL DEFAULT 'antigravity-gateway.agy-connect',
        extension_marketplace_url       TEXT,
        official_download_domain        TEXT,
        hosted_cloud_ide_url            TEXT,
        display_currency                TEXT NOT NULL DEFAULT 'USD',
        exchange_rate_to_usd            REAL NOT NULL DEFAULT 1,
        topup_auto_approve_max_usd      REAL,
        topup_bu_admin_threshold_usd    REAL,
        topup_org_admin_threshold_usd   REAL,
        allow_org_admin_self_approval   INTEGER NOT NULL DEFAULT 1,
        eval_default_max_budget_usd     REAL NOT NULL DEFAULT 10.0,
        eval_hard_max_budget_usd        REAL NOT NULL DEFAULT 25.0,
        min_client_version              TEXT,
        billing_cycle_start_day         INTEGER NOT NULL DEFAULT 1,
        pending_billing_cycle_start_day INTEGER,
        pending_billing_cycle_effective_at TEXT,
        laptop_safety_policy_json       TEXT,
        copilot_enabled                 INTEGER NOT NULL DEFAULT 1,
        copilot_default_model_id        TEXT,
        copilot_small_task_model_id     TEXT DEFAULT 'gemini-4-hydrogen',
        dist_terminal_agent_enabled     INTEGER NOT NULL DEFAULT 0,
        claude_code_enabled             INTEGER NOT NULL DEFAULT 0,
        claude_code_default_model_id    TEXT,
        claude_code_small_task_model_id TEXT,
        claude_code_opus_model_id       TEXT,
        claude_code_sonnet_model_id     TEXT,
        claude_code_disable_nonessential_traffic INTEGER NOT NULL DEFAULT 0,
        codex_enabled                   INTEGER NOT NULL DEFAULT 0,
        codex_default_model_id          TEXT,
        codex_reasoning_effort          TEXT,
        pending_default_daily_usd_limit   REAL,
        pending_default_monthly_usd_limit REAL,
        pending_default_monthly_uncapped  INTEGER,
        pending_default_reset_custom      INTEGER,
        pending_default_effective_date    TEXT,
        pending_default_updated_by        TEXT,
        pending_default_set_at            TEXT,
        last_default_change_undo_json     TEXT,
        updated_by                      TEXT,
        updated_at                      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS onboarding_state (
        id                    TEXT PRIMARY KEY DEFAULT 'default',
        completed             INTEGER NOT NULL DEFAULT 0,
        current_step          INTEGER NOT NULL DEFAULT 1,
        steps_completed_json  TEXT NOT NULL DEFAULT '{}',
        completed_by          TEXT,
        completed_at          TEXT,
        updated_at            TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS issued_keys (
        key_id            TEXT PRIMARY KEY,
        user_id           TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        key_prefix        TEXT NOT NULL,
        litellm_key_hash  TEXT NOT NULL UNIQUE,
        key_alias         TEXT NOT NULL,
        auth_phase        TEXT NOT NULL,
        is_eval_runner    INTEGER NOT NULL DEFAULT 0,
        expires_at        TEXT NOT NULL,
        revoked_at        TEXT,
        revoked_reason    TEXT,
        created_at        TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS enrolled_devices (
        device_id                    TEXT PRIMARY KEY,
        user_id                      TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        device_name                  TEXT NOT NULL,
        os                           TEXT NOT NULL,
        arch                         TEXT NOT NULL,
        client_version               TEXT NOT NULL DEFAULT '',
        public_jwk_json              TEXT NOT NULL,
        jwk_thumbprint               TEXT NOT NULL,
        refresh_token_hash           TEXT NOT NULL,
        prev_refresh_token_hash      TEXT,
        prev_refresh_rotated_at      TEXT,
        consumed_refresh_hashes_json TEXT NOT NULL DEFAULT '[]',
        refresh_family_id            TEXT NOT NULL,
        refresh_expires_at           TEXT NOT NULL,
        status                       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        created_at                   TEXT NOT NULL,
        last_seen_at                 TEXT NOT NULL,
        revoked_at                   TEXT,
        revoke_reason                TEXT
      );

      CREATE TABLE IF NOT EXISTS broker_enrollments (
        enrollment_id       TEXT PRIMARY KEY,
        user_code           TEXT UNIQUE,
        device_name         TEXT NOT NULL DEFAULT '',
        os                  TEXT NOT NULL DEFAULT '',
        arch                TEXT NOT NULL DEFAULT '',
        client_version      TEXT NOT NULL DEFAULT '',
        public_jwk_json     TEXT NOT NULL DEFAULT '{}',
        jwk_thumbprint      TEXT NOT NULL DEFAULT '',
        code_challenge      TEXT NOT NULL DEFAULT '',
        status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'consumed', 'expired')),
        approved_user_id    TEXT REFERENCES users(user_id) ON DELETE CASCADE,
        exchange_code       TEXT,
        bootstrap_code_hash TEXT UNIQUE,
        bootstrap_team_id   TEXT,
        request_ip_prefix   TEXT,
        expires_at          TEXT NOT NULL,
        consumed_at         TEXT,
        created_at          TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS partner_federation_configs (
        partner_id                TEXT PRIMARY KEY,
        name                      TEXT NOT NULL,
        enabled                   INTEGER NOT NULL DEFAULT 1,
        issuer                    TEXT NOT NULL UNIQUE,
        audience                  TEXT NOT NULL,
        verification_method       TEXT NOT NULL CHECK (verification_method IN ('jwks_url', 'public_key_pem', 'hmac_secret')),
        jwks_url                  TEXT,
        public_key_pem            TEXT,
        secret_env_var            TEXT,
        citizen_id_claim          TEXT NOT NULL DEFAULT 'pid',
        email_domain_fallback     TEXT NOT NULL DEFAULT 'citizen.gov.local',
        default_team_id           TEXT,
        allowed_team_ids_json     TEXT NOT NULL DEFAULT '[]',
        allow_auto_provision      INTEGER NOT NULL DEFAULT 1,
        default_monthly_usd_limit REAL NOT NULL DEFAULT 10,
        default_daily_usd_limit   REAL NOT NULL DEFAULT 2,
        max_parallel_requests     INTEGER NOT NULL DEFAULT 2,
        created_at                TEXT NOT NULL,
        updated_at                TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS partner_assertion_jtis (
        jti         TEXT NOT NULL,
        partner_id  TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (partner_id, jti)
      );

      CREATE TABLE IF NOT EXISTS saml_assertion_replays (
        assertion_id TEXT PRIMARY KEY,
        expires_at   TEXT NOT NULL,
        created_at   TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revocation_outbox (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        target_id     TEXT NOT NULL,
        payload_json  TEXT NOT NULL DEFAULT '{}',
        attempts      INTEGER NOT NULL DEFAULT 0,
        last_error    TEXT,
        next_retry_at TEXT NOT NULL,
        created_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS partner_sso_codes (
        code_hash       TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        enrollment_id   TEXT,
        expires_at      TEXT NOT NULL,
        consumed_at     TEXT,
        created_at      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS topup_requests (
        request_id         TEXT PRIMARY KEY,
        requester_user_id  TEXT REFERENCES users(user_id) ON DELETE SET NULL,
        submitted_by_user_id TEXT,
        scope_type         TEXT NOT NULL,
        scope_id           TEXT NOT NULL,
        requested_usd      REAL NOT NULL,
        duration_days      INTEGER NOT NULL DEFAULT 7,
        target_period      TEXT NOT NULL DEFAULT 'daily',
        justification      TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'pending',
        approver_email     TEXT,
        decision_note      TEXT,
        decided_at              TEXT,
        expires_at              TEXT,
        expiry_warning_sent_at  TEXT,
        requester_count         INTEGER NOT NULL DEFAULT 1,
        supporter_user_ids_json TEXT NOT NULL DEFAULT '[]',
        escalation_stage        INTEGER NOT NULL DEFAULT 0,
        last_escalated_at       TEXT,
        created_at              TEXT NOT NULL,
        approved_usd            REAL
      );

      CREATE TABLE IF NOT EXISTS finops_events (
        event_id             TEXT PRIMARY KEY,
        request_id           TEXT NOT NULL UNIQUE,
        trace_id             TEXT NOT NULL,
        event_ts             TEXT NOT NULL,
        org_id               TEXT NOT NULL,
        bu_id                TEXT NOT NULL,
        team_id              TEXT NOT NULL,
        user_id              TEXT NOT NULL,
        user_email           TEXT NOT NULL,
        client_surface       TEXT NOT NULL,
        requested_model      TEXT NOT NULL,
        served_model         TEXT NOT NULL,
        provider             TEXT NOT NULL,
        budget_action        TEXT NOT NULL,
        triggered_scope      TEXT,
        was_downgraded       INTEGER NOT NULL DEFAULT 0,
        input_tokens         INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens  INTEGER NOT NULL DEFAULT 0,
        output_tokens        INTEGER NOT NULL DEFAULT 0,
        thinking_tokens      INTEGER NOT NULL DEFAULT 0,
        cost_micro_usd       INTEGER NOT NULL DEFAULT 0,
        estimated_usd        REAL NOT NULL DEFAULT 0,
        cache_savings_usd    REAL NOT NULL DEFAULT 0,
        latency_ms           INTEGER NOT NULL DEFAULT 0,
        http_status          INTEGER NOT NULL DEFAULT 200,
        auth_method          TEXT,
        error_code           TEXT,
        ttft_ms              INTEGER,
        budget_check_ms      INTEGER,
        model_armor_ms       INTEGER,
        tool_call_count      INTEGER NOT NULL DEFAULT 0,
        tool_names_json      TEXT,
        declared_tool_count  INTEGER,
        tool_schema_est_tokens INTEGER,
        repo_slug            TEXT,
        project_tag          TEXT,
        workflow_type        TEXT,
        conversation_id      TEXT,
        effort               TEXT
      );

      CREATE TABLE IF NOT EXISTS soc_audit_events (
        audit_id                TEXT PRIMARY KEY,
        request_id              TEXT NOT NULL,
        trace_id                TEXT NOT NULL,
        event_ts                TEXT NOT NULL,
        user_email              TEXT NOT NULL,
        bu_id                   TEXT NOT NULL,
        team_id                 TEXT NOT NULL,
        served_model            TEXT NOT NULL,
        model_armor_verdict     TEXT NOT NULL,
        detected_findings_json  TEXT NOT NULL,
        redacted_prompt_json    TEXT NOT NULL,
        redacted_response_text  TEXT NOT NULL,
        client_ip_hash          TEXT,
        is_test                 INTEGER NOT NULL DEFAULT 0,
        is_eval                 INTEGER NOT NULL DEFAULT 0,
        test_actor_email        TEXT
      );

      CREATE TABLE IF NOT EXISTS trace_spans (
        span_id          TEXT PRIMARY KEY,
        trace_id         TEXT NOT NULL,
        request_id       TEXT NOT NULL,
        parent_span_id   TEXT,
        name             TEXT NOT NULL,
        service          TEXT NOT NULL,
        start_offset_ms  REAL NOT NULL,
        duration_ms      REAL NOT NULL,
        status           TEXT NOT NULL,
        attributes_json  TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS budget_alerts (
        alert_id             TEXT PRIMARY KEY,
        dedup_key            TEXT NOT NULL UNIQUE,
        event_ts             TEXT NOT NULL,
        scope_type           TEXT NOT NULL,
        scope_id             TEXT NOT NULL,
        scope_name           TEXT NOT NULL,
        threshold_pct        INTEGER NOT NULL,
        actual_pct           REAL NOT NULL,
        spend_usd            REAL NOT NULL,
        effective_limit_usd  REAL NOT NULL,
        requested_model      TEXT NOT NULL,
        action_taken         TEXT NOT NULL,
        user_email           TEXT,
        acknowledged         INTEGER NOT NULL DEFAULT 0,
        digest_sent_at       TEXT
      );

      CREATE TABLE IF NOT EXISTS alert_channel_deliveries (
        alert_id    TEXT NOT NULL,
        channel     TEXT NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
        error       TEXT,
        updated_at  TEXT NOT NULL,
        PRIMARY KEY (alert_id, channel)
      );

      CREATE TABLE IF NOT EXISTS budget_counter_snapshots (
        redis_key        TEXT PRIMARY KEY,
        scope_type       TEXT NOT NULL,
        scope_id         TEXT NOT NULL,
        period_key       TEXT NOT NULL,
        spend_micro_usd  INTEGER NOT NULL,
        updated_at       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS soc_case_triage (
        audit_id        TEXT PRIMARY KEY,
        triage_status   TEXT NOT NULL DEFAULT 'open'
                        CHECK (triage_status IN ('open', 'investigating', 'resolved', 'false_positive')),
        assignee_email  TEXT,
        resolution_note TEXT,
        ticket_url      TEXT,
        updated_by      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS finops_anomalies (
        anomaly_id    TEXT PRIMARY KEY,
        scope_type    TEXT NOT NULL,
        scope_id      TEXT NOT NULL,
        scope_name    TEXT NOT NULL,
        anomaly_type  TEXT NOT NULL CHECK (anomaly_type IN ('daily_spike', 'hourly_runaway')),
        severity      TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
        observed_usd  REAL NOT NULL,
        baseline_usd  REAL NOT NULL,
        z_score       REAL NOT NULL,
        status        TEXT NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'acked', 'resolved', 'false_positive')),
        detail_json   TEXT,
        detected_at   TEXT NOT NULL,
        updated_by    TEXT,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS service_accounts (
        sa_id                  TEXT PRIMARY KEY,
        name                   TEXT NOT NULL,
        description            TEXT,
        owner_user_id          TEXT,
        org_id                 TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
        bu_id                  TEXT NOT NULL REFERENCES business_units(bu_id) ON DELETE CASCADE,
        team_id                TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE,
        wif_issuer             TEXT NOT NULL,
        wif_subject_pattern    TEXT NOT NULL,
        wif_audience           TEXT,
        allowed_cidrs_json     TEXT NOT NULL DEFAULT '[]',
        allowed_model_ids_json TEXT,
        monthly_usd_limit      REAL NOT NULL DEFAULT 0,
        status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        expires_at             TEXT,
        last_used_at           TEXT,
        revoked_before         TEXT,
        created_at             TEXT NOT NULL,
        updated_at             TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_audit_events (
        audit_id     TEXT PRIMARY KEY,
        event_ts     TEXT NOT NULL,
        actor_email  TEXT NOT NULL,
        actor_role   TEXT NOT NULL,
        action       TEXT NOT NULL,
        target_type  TEXT NOT NULL,
        target_id    TEXT NOT NULL,
        summary      TEXT NOT NULL,
        before_json  TEXT,
        after_json   TEXT,
        client_ip    TEXT,
        user_agent   TEXT,
        auth_source  TEXT,
        request_id   TEXT,
        bu_id        TEXT
      );

      CREATE TABLE IF NOT EXISTS tool_usage_events (
        event_id                TEXT PRIMARY KEY,
        event_ts                TEXT NOT NULL,
        telemetry_source        TEXT NOT NULL,
        event_kind              TEXT NOT NULL,
        request_id              TEXT,
        trace_id                TEXT,
        conversation_id         TEXT,
        trajectory_id           TEXT,
        execution_id            TEXT,
        tool_call_id            TEXT,
        org_id                  TEXT NOT NULL,
        bu_id                   TEXT NOT NULL,
        team_id                 TEXT NOT NULL,
        user_id                 TEXT NOT NULL,
        user_email              TEXT NOT NULL,
        client_surface          TEXT NOT NULL DEFAULT 'antigravity',
        client_version          TEXT,
        auth_method             TEXT,
        served_model            TEXT,
        tool_name               TEXT NOT NULL,
        tool_category           TEXT NOT NULL DEFAULT 'other',
        mcp_server              TEXT,
        step_type               TEXT,
        status                  TEXT NOT NULL DEFAULT 'DONE',
        error_code              TEXT,
        duration_ms             INTEGER,
        arg_bytes               INTEGER,
        result_bytes            INTEGER,
        result_est_tokens       INTEGER,
        declared_tool_count     INTEGER,
        tool_schema_est_tokens  INTEGER,
        attributed_usd          REAL,
        generator_invocations   INTEGER,
        programming_language    TEXT,
        termination_reason      TEXT,
        repo_slug               TEXT,
        project_tag             TEXT,
        workflow_type           TEXT
      );

      CREATE TABLE IF NOT EXISTS model_pricing_history (
        pricing_id                 TEXT PRIMARY KEY,
        model_id                   TEXT NOT NULL,
        effective_from             TEXT NOT NULL,
        input_usd_per_1m           REAL NOT NULL,
        output_usd_per_1m          REAL NOT NULL,
        cached_input_usd_per_1m    REAL NOT NULL DEFAULT 0,
        thinking_output_usd_per_1m REAL NOT NULL DEFAULT 0,
        contracted_discount_pct    REAL NOT NULL DEFAULT 0,
        pricing_category           TEXT NOT NULL DEFAULT 'Standard',
        note                       TEXT,
        created_by                 TEXT,
        created_at                 TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS commitment_pools (
        commitment_id           TEXT PRIMARY KEY,
        name                    TEXT NOT NULL,
        provider                TEXT NOT NULL,
        model_family            TEXT,
        commitment_type         TEXT NOT NULL CHECK (commitment_type IN ('gcp_cud', 'provisioned_throughput_gsu', 'enterprise_commit')),
        monthly_commitment_usd  REAL NOT NULL,
        discount_pct            REAL NOT NULL DEFAULT 0,
        effective_from          TEXT NOT NULL,
        effective_to            TEXT,
        status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS billing_period_closures (
        billing_month     TEXT PRIMARY KEY,
        status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'locked')),
        frozen_currency   TEXT NOT NULL DEFAULT 'USD',
        frozen_fx_rate    REAL NOT NULL DEFAULT 1,
        total_spend_usd   REAL NOT NULL DEFAULT 0,
        total_budget_usd  REAL NOT NULL DEFAULT 0,
        dispute_notes     TEXT,
        export_sha256     TEXT,
        locked_by         TEXT,
        locked_at         TEXT,
        snapshot_json     TEXT,
        updated_at        TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_api_tokens (
        token_id       TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        token_prefix   TEXT NOT NULL,
        token_hash     TEXT NOT NULL UNIQUE,
        role           TEXT NOT NULL,
        bu_id          TEXT,
        team_id        TEXT,
        scopes_json    TEXT NOT NULL DEFAULT '[]',
        owner_user_id  TEXT,
        expires_at     TEXT,
        last_used_at   TEXT,
        status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        created_at     TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS access_reviews (
        review_id      TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        quarter_label  TEXT NOT NULL,
        scope_type     TEXT NOT NULL DEFAULT 'org' CHECK (scope_type IN ('org', 'bu', 'team')),
        scope_id       TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'completed', 'canceled')),
        due_date       TEXT,
        created_by     TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        completed_at   TEXT,
        updated_at     TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS access_review_items (
        item_id              TEXT PRIMARY KEY,
        review_id            TEXT NOT NULL REFERENCES access_reviews(review_id) ON DELETE CASCADE,
        user_id              TEXT NOT NULL,
        user_email           TEXT NOT NULL,
        display_name         TEXT NOT NULL,
        bu_id                TEXT NOT NULL,
        team_id              TEXT NOT NULL,
        user_role            TEXT NOT NULL,
        current_status       TEXT NOT NULL,
        active_key_count     INTEGER NOT NULL DEFAULT 0,
        active_device_count  INTEGER NOT NULL DEFAULT 0,
        decision             TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'certify', 'revoke', 'downgrade')),
        new_role             TEXT,
        reviewer_email       TEXT,
        decision_note        TEXT,
        decided_at           TEXT,
        created_at           TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_suites (
        suite_id             TEXT PRIMARY KEY,
        name                 TEXT NOT NULL,
        description          TEXT NOT NULL DEFAULT '',
        source_mode          TEXT NOT NULL CHECK (source_mode IN ('logs_soc', 'logs_telemetry', 'scratch')),
        contains_soc_prompt  INTEGER NOT NULL DEFAULT 0,
        source_bu_id         TEXT,
        expires_at           TEXT,
        created_by           TEXT NOT NULL,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        archived_at          TEXT
      );

      CREATE TABLE IF NOT EXISTS eval_cases (
        case_id                TEXT PRIMARY KEY,
        suite_id               TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
        title                  TEXT NOT NULL,
        category               TEXT NOT NULL DEFAULT 'custom',
        language               TEXT NOT NULL DEFAULT 'typescript',
        execution_mode         TEXT NOT NULL DEFAULT 'agent_workspace'
                               CHECK (execution_mode IN ('agent_workspace', 'single_shot')),
        prompt_text            TEXT NOT NULL,
        workspace_files_json   TEXT NOT NULL DEFAULT '[]',
        test_code              TEXT,
        allowed_packages_json  TEXT NOT NULL DEFAULT '[]',
        expected_tools_json    TEXT NOT NULL DEFAULT '[]',
        schema_columns_json    TEXT,
        baseline_json          TEXT,
        sort_order             INTEGER NOT NULL DEFAULT 0,
        hidden_tests_json      TEXT NOT NULL DEFAULT '[]',
        test_runner            TEXT,
        grading_json           TEXT
      );

      CREATE TABLE IF NOT EXISTS eval_runs (
        run_id             TEXT PRIMARY KEY,
        suite_id           TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
        status             TEXT NOT NULL DEFAULT 'queued'
                           CHECK (status IN ('queued', 'running', 'judging', 'completed', 'failed', 'canceled')),
        target_models_json TEXT NOT NULL DEFAULT '[]',
        judge_model_id     TEXT,
        judge_mode         TEXT NOT NULL DEFAULT 'expert_blind'
                           CHECK (judge_mode IN ('expert_blind', 'deterministic_only')),
        max_turns          INTEGER NOT NULL DEFAULT 6,
        max_budget_usd     REAL NOT NULL DEFAULT 2.0,
        total_trials       INTEGER NOT NULL DEFAULT 0,
        completed_trials   INTEGER NOT NULL DEFAULT 0,
        total_cost_usd     REAL NOT NULL DEFAULT 0,
        verdict_json       TEXT,
        created_by         TEXT NOT NULL,
        bu_id              TEXT,
        created_at         TEXT NOT NULL,
        finished_at        TEXT,
        settings_json      TEXT,
        attempts           INTEGER NOT NULL DEFAULT 1,
        harness            TEXT NOT NULL DEFAULT 'builtin',
        harness_version    TEXT,
        runner_state       TEXT,
        runner_token_hash  TEXT,
        runner_token_expires_at TEXT,
        runner_execution   TEXT,
        runner_seen_at     TEXT,
        max_cost_per_attempt_usd REAL,
        status_reason      TEXT,
        recheck_meta_json  TEXT
      );

      CREATE TABLE IF NOT EXISTS eval_trials (
        trial_id            TEXT PRIMARY KEY,
        run_id              TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
        case_id             TEXT NOT NULL REFERENCES eval_cases(case_id) ON DELETE CASCADE,
        model_id            TEXT NOT NULL,
        status              TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped', 'budget_capped')),
        claimed_by          TEXT,
        heartbeat_at        TEXT,
        served_model        TEXT,
        was_downgraded      INTEGER NOT NULL DEFAULT 0,
        model_armor_verdict TEXT,
        error_code          TEXT,
        block_category      TEXT,
        turns_count         INTEGER NOT NULL DEFAULT 0,
        tool_calls_count    INTEGER NOT NULL DEFAULT 0,
        tool_errors_count   INTEGER NOT NULL DEFAULT 0,
        input_tokens        INTEGER NOT NULL DEFAULT 0,
        cached_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens       INTEGER NOT NULL DEFAULT 0,
        thinking_tokens     INTEGER NOT NULL DEFAULT 0,
        cost_usd            REAL NOT NULL DEFAULT 0,
        latency_ms          REAL NOT NULL DEFAULT 0,
        ttft_ms             REAL,
        compile_passed      INTEGER,
        tests_passed        INTEGER NOT NULL DEFAULT 0,
        tests_total         INTEGER NOT NULL DEFAULT 0,
        hallucination_count INTEGER NOT NULL DEFAULT 0,
        hallucinations_json TEXT NOT NULL DEFAULT '[]',
        deterministic_score REAL,
        judge_score         REAL,
        judge_rubric_json   TEXT,
        composite_score     REAL,
        final_diff          TEXT,
        final_output_text   TEXT,
        failure_reason      TEXT,
        effort              TEXT NOT NULL DEFAULT 'default',
        attempt             INTEGER NOT NULL DEFAULT 1,
        setting_index       INTEGER NOT NULL DEFAULT 0,
        steps_count         INTEGER NOT NULL DEFAULT 0,
        observed_efforts_json TEXT NOT NULL DEFAULT '[]',
        tests_failed_json   TEXT NOT NULL DEFAULT '[]',
        retry_count         INTEGER NOT NULL DEFAULT 0,
        retry_cost_usd      REAL NOT NULL DEFAULT 0,
        running_cost_usd    REAL,
        explanation         TEXT,
        failure_code        TEXT,
        checks_json         TEXT,
        recheck_state       TEXT,
        recheck_claimed_by  TEXT,
        recheck_heartbeat_at TEXT,
        recheck_retry_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS eval_trial_turns (
        turn_id             TEXT PRIMARY KEY,
        trial_id            TEXT NOT NULL REFERENCES eval_trials(trial_id) ON DELETE CASCADE,
        turn_index          INTEGER NOT NULL,
        request_id          TEXT,
        trace_id            TEXT,
        tool_calls_json     TEXT NOT NULL DEFAULT '[]',
        tool_results_json   TEXT NOT NULL DEFAULT '[]',
        input_tokens        INTEGER NOT NULL DEFAULT 0,
        cached_tokens       INTEGER NOT NULL DEFAULT 0,
        output_tokens       INTEGER NOT NULL DEFAULT 0,
        thinking_tokens     INTEGER NOT NULL DEFAULT 0,
        cost_usd            REAL NOT NULL DEFAULT 0,
        latency_ms          REAL NOT NULL DEFAULT 0,
        model_armor_verdict TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_eval_suites_created ON eval_suites (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_suites_soc_exp ON eval_suites (contains_soc_prompt, expires_at);
      CREATE INDEX IF NOT EXISTS idx_eval_suites_bu ON eval_suites (source_bu_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_cases_suite_order ON eval_cases (suite_id, sort_order ASC);
      CREATE INDEX IF NOT EXISTS idx_eval_runs_created ON eval_runs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_runs_suite ON eval_runs (suite_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_runs_bu_status ON eval_runs (bu_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_trials_run_status ON eval_trials (run_id, status);
      CREATE INDEX IF NOT EXISTS idx_eval_trial_turns_trial_idx ON eval_trial_turns (trial_id, turn_index ASC);

      CREATE INDEX IF NOT EXISTS idx_finops_ts ON finops_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_user_ts ON finops_events (user_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_team_ts ON finops_events (team_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_bu_ts ON finops_events (bu_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_org_ts ON finops_events (org_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tool_usage_ts ON tool_usage_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tool_usage_scope_ts ON tool_usage_events (org_id, bu_id, team_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tool_usage_call_id ON tool_usage_events (tool_call_id);
      CREATE INDEX IF NOT EXISTS idx_tool_usage_trace ON tool_usage_events (trace_id);
      CREATE INDEX IF NOT EXISTS idx_soc_ts ON soc_audit_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_spans_trace ON trace_spans (trace_id, start_offset_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_alerts_ts ON budget_alerts (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_ts ON admin_audit_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_keys_user ON issued_keys (user_id);
      CREATE INDEX IF NOT EXISTS idx_enrolled_devices_user_status ON enrolled_devices (user_id, status);
      CREATE INDEX IF NOT EXISTS idx_enrolled_devices_jkt ON enrolled_devices (jwk_thumbprint);
      CREATE INDEX IF NOT EXISTS idx_enrolled_devices_family ON enrolled_devices (refresh_family_id);
      CREATE INDEX IF NOT EXISTS idx_broker_enrollments_expires ON broker_enrollments (expires_at);
      CREATE INDEX IF NOT EXISTS idx_broker_enrollments_upper_user_code ON broker_enrollments (UPPER(user_code)) WHERE user_code IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_broker_enrollments_approved_user ON broker_enrollments (approved_user_id) WHERE approved_user_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_partner_assertion_jtis_exp ON partner_assertion_jtis (expires_at);
      CREATE INDEX IF NOT EXISTS idx_saml_assertion_replays_exp ON saml_assertion_replays (expires_at);
      CREATE INDEX IF NOT EXISTS idx_revocation_outbox_due ON revocation_outbox (next_retry_at ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_partner_sso_codes_expires ON partner_sso_codes (expires_at);
      CREATE INDEX IF NOT EXISTS idx_partner_sso_codes_user_id ON partner_sso_codes (user_id);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_action_ts ON admin_audit_events (action, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit_events (target_type, target_id);
      CREATE INDEX IF NOT EXISTS idx_admin_audit_actor_email ON admin_audit_events (actor_email);
      CREATE INDEX IF NOT EXISTS idx_spans_request_id ON trace_spans (request_id);
      CREATE INDEX IF NOT EXISTS idx_keys_expires_at ON issued_keys (expires_at);
      CREATE INDEX IF NOT EXISTS idx_keys_eval_runner ON issued_keys (is_eval_runner) WHERE is_eval_runner = 1;
      CREATE INDEX IF NOT EXISTS idx_access_review_items_user_id ON access_review_items (user_id);
      CREATE INDEX IF NOT EXISTS idx_users_org_id ON users (org_id);
      CREATE INDEX IF NOT EXISTS idx_teams_org_id ON teams (org_id);
      CREATE INDEX IF NOT EXISTS idx_idp_sources_order ON idp_sources (is_primary DESC, priority ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities (user_id);
      CREATE INDEX IF NOT EXISTS idx_user_identities_source ON user_identities (source_id);
      CREATE INDEX IF NOT EXISTS idx_user_identities_email ON user_identities (LOWER(external_email));
      CREATE INDEX IF NOT EXISTS idx_provider_credentials_provider ON provider_credentials (provider);
      CREATE INDEX IF NOT EXISTS idx_provider_credentials_status ON provider_credentials (status);
      CREATE INDEX IF NOT EXISTS idx_soc_triage_status ON soc_case_triage (triage_status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_anomalies_status_ts ON finops_anomalies (status, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_anomalies_scope ON finops_anomalies (scope_type, scope_id, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_service_accounts_scope ON service_accounts (org_id, bu_id, team_id, status);
      CREATE INDEX IF NOT EXISTS idx_service_accounts_issuer ON service_accounts (wif_issuer, status);
      CREATE INDEX IF NOT EXISTS idx_model_pricing_history_model_eff ON model_pricing_history (model_id, effective_from DESC);
      CREATE INDEX IF NOT EXISTS idx_commitment_pools_status ON commitment_pools (status, provider);
      CREATE INDEX IF NOT EXISTS idx_admin_api_tokens_status ON admin_api_tokens (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_access_reviews_status ON access_reviews (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_access_review_items_review ON access_review_items (review_id, decision);
      CREATE INDEX IF NOT EXISTS idx_users_bu_status ON users (bu_id, status);
      CREATE INDEX IF NOT EXISTS idx_users_team_status ON users (team_id, status);
      CREATE INDEX IF NOT EXISTS idx_users_status ON users (status);
      CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (LOWER(email));
      CREATE INDEX IF NOT EXISTS idx_topups_status_created ON topup_requests (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_topups_scope ON topup_requests (scope_type, scope_id);
      CREATE INDEX IF NOT EXISTS idx_topups_status_expires ON topup_requests (status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_topups_requester_created ON topup_requests (requester_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_topups_scope_decided ON topup_requests (scope_type, scope_id, status, decided_at DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_teams_bu_id ON teams (bu_id);
      CREATE INDEX IF NOT EXISTS idx_bus_org_id ON business_units (org_id);
      CREATE INDEX IF NOT EXISTS idx_alerts_ack_ts ON budget_alerts (acknowledged, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_alerts_ack_scope_ts ON budget_alerts (acknowledged, scope_type, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_alerts_scope ON budget_alerts (scope_type, scope_id);
      CREATE INDEX IF NOT EXISTS idx_alert_channel_deliveries_health ON alert_channel_deliveries (updated_at DESC, channel, status);
      CREATE INDEX IF NOT EXISTS idx_alert_channel_deliveries_channel_ts ON alert_channel_deliveries (channel, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_anomalies_scope_status_ts ON finops_anomalies (scope_type, scope_id, status, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_budget_counter_snapshots_period ON budget_counter_snapshots (period_key);
      CREATE INDEX IF NOT EXISTS idx_finops_trace_id ON finops_events (trace_id);
      CREATE INDEX IF NOT EXISTS idx_soc_bu_ts ON soc_audit_events (bu_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_soc_trace_id ON soc_audit_events (trace_id);
      CREATE INDEX IF NOT EXISTS idx_soc_request_id ON soc_audit_events (request_id);
    `);

    // Idempotent column migrations for existing local SQLite databases
    const teamCols = this.db.prepare('PRAGMA table_info(teams)').all() as SqlRow[];
    if (!teamCols.some((c) => toStr(c.name) === 'expires_at')) {
      this.db.exec('ALTER TABLE teams ADD COLUMN expires_at TEXT;');
    }
    if (!teamCols.some((c) => toStr(c.name) === 'moved_from_bu_id')) {
      this.db.exec('ALTER TABLE teams ADD COLUMN moved_from_bu_id TEXT;');
    }
    if (!teamCols.some((c) => toStr(c.name) === 'moved_from_bu_name')) {
      this.db.exec('ALTER TABLE teams ADD COLUMN moved_from_bu_name TEXT;');
    }
    if (!teamCols.some((c) => toStr(c.name) === 'moved_at')) {
      this.db.exec('ALTER TABLE teams ADD COLUMN moved_at TEXT;');
    }
    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as SqlRow[];
    if (!userCols.some((c) => toStr(c.name) === 'password_hash')) {
      this.db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'citizen_id_hash')) {
      this.db.exec('ALTER TABLE users ADD COLUMN citizen_id_hash TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'status_source')) {
      this.db.exec("ALTER TABLE users ADD COLUMN status_source TEXT NOT NULL DEFAULT 'idp';");
    }
    if (!userCols.some((c) => toStr(c.name) === 'authoritative_source_id')) {
      this.db.exec('ALTER TABLE users ADD COLUMN authoritative_source_id TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'identity_conflict')) {
      this.db.exec('ALTER TABLE users ADD COLUMN identity_conflict INTEGER NOT NULL DEFAULT 0;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'identity_conflict_detail')) {
      this.db.exec('ALTER TABLE users ADD COLUMN identity_conflict_detail TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'session_version')) {
      this.db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'mfa_secret_enc')) {
      this.db.exec('ALTER TABLE users ADD COLUMN mfa_secret_enc TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'mfa_enabled')) {
      this.db.exec('ALTER TABLE users ADD COLUMN mfa_enabled INTEGER NOT NULL DEFAULT 0;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'mfa_last_used_step')) {
      this.db.exec('ALTER TABLE users ADD COLUMN mfa_last_used_step INTEGER;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'mfa_recovery_codes_json')) {
      this.db.exec('ALTER TABLE users ADD COLUMN mfa_recovery_codes_json TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'must_change_password')) {
      this.db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'offboarded_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN offboarded_at TEXT;');
    }
    if (!userCols.some((c) => toStr(c.name) === 'offboarded_reason')) {
      this.db.exec('ALTER TABLE users ADD COLUMN offboarded_reason TEXT;');
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_user_team_memberships_primary ON user_team_memberships (user_id) WHERE membership_type = 'primary';",
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_user_team_memberships_team ON user_team_memberships (team_id);',
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_user_team_memberships_bu ON user_team_memberships (bu_id);',
    );
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_citizen_id_hash ON users (citizen_id_hash) WHERE citizen_id_hash IS NOT NULL AND citizen_id_hash <> '';",
    );
    const opsCols = this.db.prepare('PRAGMA table_info(ops_settings)').all() as SqlRow[];
    if (!opsCols.some((c) => toStr(c.name) === 'bq_billing_export_table')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN bq_billing_export_table TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'bq_agy_vertex_direct_table')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN bq_agy_vertex_direct_table TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'bq_agy_vertex_audit_table')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN bq_agy_vertex_audit_table TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'allow_phase1_static_keys')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN allow_phase1_static_keys INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'allow_managed_vault_api_keys')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN allow_managed_vault_api_keys INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'allow_private_vpc_endpoints')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN allow_private_vpc_endpoints INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'allowed_private_endpoint_hosts_json')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN allowed_private_endpoint_hosts_json TEXT NOT NULL DEFAULT '[]';",
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'default_user_monthly_usd_limit')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN default_user_monthly_usd_limit REAL NOT NULL DEFAULT 100;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'default_user_daily_usd_limit')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN default_user_daily_usd_limit REAL DEFAULT 25;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'seat_benchmark_usd_per_user')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN seat_benchmark_usd_per_user REAL NOT NULL DEFAULT 30;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'seat_price_confirmed')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN seat_price_confirmed INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'cache_target_pct')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN cache_target_pct INTEGER NOT NULL DEFAULT 70;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'runaway_hourly_usd')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN runaway_hourly_usd REAL NOT NULL DEFAULT 15;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'runaway_hourly_req')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN runaway_hourly_req INTEGER NOT NULL DEFAULT 30;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'deployment_profile')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN deployment_profile TEXT NOT NULL DEFAULT 'enterprise';",
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'zero_exposure_broker_enabled')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN zero_exposure_broker_enabled INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'broker_access_token_ttl_seconds')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN broker_access_token_ttl_seconds INTEGER NOT NULL DEFAULT 900;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'broker_refresh_token_ttl_days')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN broker_refresh_token_ttl_days INTEGER NOT NULL DEFAULT 14;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'max_devices_per_user')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN max_devices_per_user INTEGER NOT NULL DEFAULT 2;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'enforce_antigravity_client_only')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN enforce_antigravity_client_only INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'require_citizen_id_dedup')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN require_citizen_id_dedup INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'dist_ide_extension_enabled')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN dist_ide_extension_enabled INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'dist_desktop_installer_enabled')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN dist_desktop_installer_enabled INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'dist_mdm_kits_enabled')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN dist_mdm_kits_enabled INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'dist_browser_workspace_enabled')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN dist_browser_workspace_enabled INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'allow_pipe_to_shell_installers')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN allow_pipe_to_shell_installers INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'primary_distribution_channel')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN primary_distribution_channel TEXT NOT NULL DEFAULT 'ide_extension';",
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'extension_publisher_id')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN extension_publisher_id TEXT NOT NULL DEFAULT 'antigravity-gateway.agy-connect';",
      );
    }
    this.db.exec(
      "UPDATE ops_settings SET extension_publisher_id = 'antigravity-gateway.agy-connect' WHERE extension_publisher_id = 'gov-agy.agy-connect';",
    );
    if (!opsCols.some((c) => toStr(c.name) === 'extension_marketplace_url')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN extension_marketplace_url TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'official_download_domain')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN official_download_domain TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'hosted_cloud_ide_url')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN hosted_cloud_ide_url TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'display_currency')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN display_currency TEXT NOT NULL DEFAULT 'USD';",
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'exchange_rate_to_usd')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN exchange_rate_to_usd REAL NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'topup_auto_approve_max_usd')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN topup_auto_approve_max_usd REAL;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'topup_bu_admin_threshold_usd')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN topup_bu_admin_threshold_usd REAL;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'topup_org_admin_threshold_usd')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN topup_org_admin_threshold_usd REAL;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'min_client_version')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN min_client_version TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'billing_cycle_start_day')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN billing_cycle_start_day INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'pending_billing_cycle_start_day')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN pending_billing_cycle_start_day INTEGER;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'pending_billing_cycle_effective_at')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN pending_billing_cycle_effective_at TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'default_downgrade_model_id')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN default_downgrade_model_id TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'default_fallback_model_ids_json')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN default_fallback_model_ids_json TEXT NOT NULL DEFAULT '[]';",
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'allow_org_admin_self_approval')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN allow_org_admin_self_approval INTEGER NOT NULL DEFAULT 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'eval_default_max_budget_usd')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN eval_default_max_budget_usd REAL NOT NULL DEFAULT 10.0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'eval_hard_max_budget_usd')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN eval_hard_max_budget_usd REAL NOT NULL DEFAULT 25.0;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'model_armor_tool_result_pi_action')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN model_armor_tool_result_pi_action TEXT NOT NULL DEFAULT 'leave_out';",
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'laptop_safety_policy_json')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN laptop_safety_policy_json TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'copilot_enabled')) {
      this.db.exec(
        'ALTER TABLE ops_settings ADD COLUMN copilot_enabled INTEGER NOT NULL DEFAULT 1;',
      );
      // Where just Antigravity was allowed, the new switch starts off.
      this.db.exec(
        'UPDATE ops_settings SET copilot_enabled = 0 WHERE enforce_antigravity_client_only = 1;',
      );
    }
    if (!opsCols.some((c) => toStr(c.name) === 'copilot_default_model_id')) {
      this.db.exec('ALTER TABLE ops_settings ADD COLUMN copilot_default_model_id TEXT;');
    }
    if (!opsCols.some((c) => toStr(c.name) === 'copilot_small_task_model_id')) {
      this.db.exec(
        "ALTER TABLE ops_settings ADD COLUMN copilot_small_task_model_id TEXT DEFAULT 'gemini-4-hydrogen';",
      );
    }
    const r1ClaudeCodeOpsMigrations: Array<[string, string]> = [
      [
        'dist_terminal_agent_enabled',
        'ALTER TABLE ops_settings ADD COLUMN dist_terminal_agent_enabled INTEGER NOT NULL DEFAULT 0;',
      ],
      [
        'claude_code_enabled',
        'ALTER TABLE ops_settings ADD COLUMN claude_code_enabled INTEGER NOT NULL DEFAULT 0;',
      ],
      [
        'claude_code_default_model_id',
        'ALTER TABLE ops_settings ADD COLUMN claude_code_default_model_id TEXT;',
      ],
      [
        'claude_code_small_task_model_id',
        'ALTER TABLE ops_settings ADD COLUMN claude_code_small_task_model_id TEXT;',
      ],
      [
        'claude_code_opus_model_id',
        'ALTER TABLE ops_settings ADD COLUMN claude_code_opus_model_id TEXT;',
      ],
      [
        'claude_code_sonnet_model_id',
        'ALTER TABLE ops_settings ADD COLUMN claude_code_sonnet_model_id TEXT;',
      ],
      [
        'claude_code_disable_nonessential_traffic',
        'ALTER TABLE ops_settings ADD COLUMN claude_code_disable_nonessential_traffic INTEGER NOT NULL DEFAULT 0;',
      ],
    ];
    for (const [colName, ddl] of r1ClaudeCodeOpsMigrations) {
      if (!opsCols.some((c) => toStr(c.name) === colName)) {
        this.db.exec(ddl);
      }
    }
    const r2CodexOpsMigrations: Array<[string, string]> = [
      [
        'codex_enabled',
        'ALTER TABLE ops_settings ADD COLUMN codex_enabled INTEGER NOT NULL DEFAULT 0;',
      ],
      [
        'codex_default_model_id',
        'ALTER TABLE ops_settings ADD COLUMN codex_default_model_id TEXT;',
      ],
      [
        'codex_reasoning_effort',
        'ALTER TABLE ops_settings ADD COLUMN codex_reasoning_effort TEXT;',
      ],
    ];
    for (const [colName, ddl] of r2CodexOpsMigrations) {
      if (!opsCols.some((c) => toStr(c.name) === colName)) {
        this.db.exec(ddl);
      }
    }
    const opsColNames = new Set(opsCols.map((c) => toStr(c.name)));
    const r3OpsMigrations: Array<[string, string]> = [
      [
        'pending_default_daily_usd_limit',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_daily_usd_limit REAL;',
      ],
      [
        'pending_default_monthly_usd_limit',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_monthly_usd_limit REAL;',
      ],
      [
        'pending_default_monthly_uncapped',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_monthly_uncapped INTEGER;',
      ],
      [
        'pending_default_reset_custom',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_reset_custom INTEGER;',
      ],
      [
        'pending_default_effective_date',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_effective_date TEXT;',
      ],
      [
        'pending_default_updated_by',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_updated_by TEXT;',
      ],
      [
        'pending_default_set_at',
        'ALTER TABLE ops_settings ADD COLUMN pending_default_set_at TEXT;',
      ],
      [
        'last_default_change_undo_json',
        'ALTER TABLE ops_settings ADD COLUMN last_default_change_undo_json TEXT;',
      ],
    ];
    for (const [colName, alterSql] of r3OpsMigrations) {
      if (!opsColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    const evalCaseCols = this.db.prepare('PRAGMA table_info(eval_cases)').all() as SqlRow[];
    if (!evalCaseCols.some((c) => toStr(c.name) === 'schema_columns_json')) {
      this.db.exec('ALTER TABLE eval_cases ADD COLUMN schema_columns_json TEXT;');
    }
    const saCols = this.db.prepare('PRAGMA table_info(service_accounts)').all() as SqlRow[];
    if (!saCols.some((c) => toStr(c.name) === 'wif_audience')) {
      this.db.exec('ALTER TABLE service_accounts ADD COLUMN wif_audience TEXT;');
    }
    if (!saCols.some((c) => toStr(c.name) === 'revoked_before')) {
      this.db.exec('ALTER TABLE service_accounts ADD COLUMN revoked_before TEXT;');
    }
    const adminTokenCols = this.db.prepare('PRAGMA table_info(admin_api_tokens)').all() as SqlRow[];
    if (!adminTokenCols.some((c) => toStr(c.name) === 'team_id')) {
      this.db.exec('ALTER TABLE admin_api_tokens ADD COLUMN team_id TEXT;');
    }
    const idpCols = this.db.prepare('PRAGMA table_info(idp_config)').all() as SqlRow[];
    const idpColNames = new Set(idpCols.map((c) => toStr(c.name)));
    const idpMigrations: Array<[string, string]> = [
      ['gcp_customer_id', "ALTER TABLE idp_config ADD COLUMN gcp_customer_id TEXT NOT NULL DEFAULT '';"],
      ['oidc_issuer_url', "ALTER TABLE idp_config ADD COLUMN oidc_issuer_url TEXT NOT NULL DEFAULT '';"],
      ['oidc_client_id', "ALTER TABLE idp_config ADD COLUMN oidc_client_id TEXT NOT NULL DEFAULT '';"],
      ['oidc_groups_claim', "ALTER TABLE idp_config ADD COLUMN oidc_groups_claim TEXT NOT NULL DEFAULT 'groups';"],
      ['oidc_scopes', "ALTER TABLE idp_config ADD COLUMN oidc_scopes TEXT NOT NULL DEFAULT '';"],
      ['oidc_acr_values', "ALTER TABLE idp_config ADD COLUMN oidc_acr_values TEXT NOT NULL DEFAULT '';"],
      ['oidc_citizen_id_claim', "ALTER TABLE idp_config ADD COLUMN oidc_citizen_id_claim TEXT NOT NULL DEFAULT '';"],
      ['unmapped_user_policy', "ALTER TABLE idp_config ADD COLUMN unmapped_user_policy TEXT NOT NULL DEFAULT 'deny';"],
      ['default_team_id', 'ALTER TABLE idp_config ADD COLUMN default_team_id TEXT;'],
      ['allow_local_self_registration', 'ALTER TABLE idp_config ADD COLUMN allow_local_self_registration INTEGER NOT NULL DEFAULT 0;'],
      ['bootstrap_admin_retired', 'ALTER TABLE idp_config ADD COLUMN bootstrap_admin_retired INTEGER NOT NULL DEFAULT 0;'],
      ['last_verified_admin_sso_at', 'ALTER TABLE idp_config ADD COLUMN last_verified_admin_sso_at TEXT;'],
      ['last_verified_admin_sso_email', 'ALTER TABLE idp_config ADD COLUMN last_verified_admin_sso_email TEXT;'],
      ['last_sync_mode', 'ALTER TABLE idp_config ADD COLUMN last_sync_mode TEXT;'],
      ['last_sync_groups_discovered', 'ALTER TABLE idp_config ADD COLUMN last_sync_groups_discovered INTEGER;'],
      ['last_offboard_skipped_reason', 'ALTER TABLE idp_config ADD COLUMN last_offboard_skipped_reason TEXT;'],
      ['last_sync_failed_at', 'ALTER TABLE idp_config ADD COLUMN last_sync_failed_at TEXT;'],
      ['last_sync_error', 'ALTER TABLE idp_config ADD COLUMN last_sync_error TEXT;'],
      ['last_live_test_at', 'ALTER TABLE idp_config ADD COLUMN last_live_test_at TEXT;'],
      ['last_live_test_status', 'ALTER TABLE idp_config ADD COLUMN last_live_test_status TEXT;'],
      ['last_live_test_summary', 'ALTER TABLE idp_config ADD COLUMN last_live_test_summary TEXT;'],
      [
        'account_linking_policy',
        "ALTER TABLE idp_config ADD COLUMN account_linking_policy TEXT NOT NULL DEFAULT 'verified_email';",
      ],
      [
        'multi_idp_conflict_policy',
        "ALTER TABLE idp_config ADD COLUMN multi_idp_conflict_policy TEXT NOT NULL DEFAULT 'source_priority';",
      ],
      [
        'cross_source_offboard_policy',
        "ALTER TABLE idp_config ADD COLUMN cross_source_offboard_policy TEXT NOT NULL DEFAULT 'primary_authoritative';",
      ],
      [
        'role_management_mode',
        "ALTER TABLE idp_config ADD COLUMN role_management_mode TEXT NOT NULL DEFAULT 'platform_managed';",
      ],
      [
        'auto_redirect_sso',
        'ALTER TABLE idp_config ADD COLUMN auto_redirect_sso INTEGER NOT NULL DEFAULT 0;',
      ],
      [
        'require_admin_mfa',
        'ALTER TABLE idp_config ADD COLUMN require_admin_mfa INTEGER NOT NULL DEFAULT 0;',
      ],
      ['saml_entity_id', 'ALTER TABLE idp_config ADD COLUMN saml_entity_id TEXT;'],
      ['saml_sso_url', 'ALTER TABLE idp_config ADD COLUMN saml_sso_url TEXT;'],
      ['saml_cert_pem', 'ALTER TABLE idp_config ADD COLUMN saml_cert_pem TEXT;'],
      ['saml_metadata_url', 'ALTER TABLE idp_config ADD COLUMN saml_metadata_url TEXT;'],
      [
        'saml_allow_idp_initiated',
        'ALTER TABLE idp_config ADD COLUMN saml_allow_idp_initiated INTEGER NOT NULL DEFAULT 0;',
      ],
      ['last_verified_sso_at', 'ALTER TABLE idp_config ADD COLUMN last_verified_sso_at TEXT;'],
      [
        'explicit_role_management_mode',
        'ALTER TABLE idp_config ADD COLUMN explicit_role_management_mode INTEGER NOT NULL DEFAULT 0;',
      ],
    ];
    for (const [colName, alterSql] of idpMigrations) {
      if (!idpColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    const idpSourceCols = this.db.prepare('PRAGMA table_info(idp_sources)').all() as SqlRow[];
    const idpSourceColNames = new Set(idpSourceCols.map((c) => toStr(c.name)));
    if (!idpSourceColNames.has('role_management_mode')) {
      this.db.exec(
        "ALTER TABLE idp_sources ADD COLUMN role_management_mode TEXT NOT NULL DEFAULT 'platform_managed';",
      );
    }
    if (!idpSourceColNames.has('client_secret_ref')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN client_secret_ref TEXT;');
    }
    if (!idpSourceColNames.has('scim_enabled')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN scim_enabled INTEGER NOT NULL DEFAULT 0;');
    }
    if (!idpSourceColNames.has('scim_token_hash')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN scim_token_hash TEXT;');
    }
    if (!idpSourceColNames.has('saml_entity_id')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN saml_entity_id TEXT;');
    }
    if (!idpSourceColNames.has('saml_sso_url')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN saml_sso_url TEXT;');
    }
    if (!idpSourceColNames.has('saml_certificate_pem')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN saml_certificate_pem TEXT;');
    }
    if (!idpSourceColNames.has('saml_metadata_url')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN saml_metadata_url TEXT;');
    }
    if (!idpSourceColNames.has('saml_allow_idp_initiated')) {
      this.db.exec(
        'ALTER TABLE idp_sources ADD COLUMN saml_allow_idp_initiated INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!idpSourceColNames.has('last_verified_sso_at')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN last_verified_sso_at TEXT;');
    }
    if (!idpSourceColNames.has('last_verified_admin_sso_at')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN last_verified_admin_sso_at TEXT;');
    }
    if (!idpSourceColNames.has('last_verified_admin_sso_email')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN last_verified_admin_sso_email TEXT;');
    }
    if (!idpSourceColNames.has('explicit_role_management_mode')) {
      this.db.exec(
        'ALTER TABLE idp_sources ADD COLUMN explicit_role_management_mode INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!idpSourceColNames.has('last_sync_failed_at')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN last_sync_failed_at TEXT;');
    }
    if (!idpSourceColNames.has('last_sync_error')) {
      this.db.exec('ALTER TABLE idp_sources ADD COLUMN last_sync_error TEXT;');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_idp_sources_scim_hash ON idp_sources (scim_token_hash);',
    );
    const mappingCols = this.db.prepare('PRAGMA table_info(idp_group_mappings)').all() as SqlRow[];
    if (!mappingCols.some((c) => toStr(c.name) === 'source_id')) {
      this.db.exec('ALTER TABLE idp_group_mappings ADD COLUMN source_id TEXT;');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_idp_group_mappings_source ON idp_group_mappings (source_id);',
    );
    const policyCols = this.db.prepare('PRAGMA table_info(budget_policies)').all() as SqlRow[];
    const policyColNames = new Set(policyCols.map((c) => toStr(c.name)));
    const addedAllowanceSourceCol = !policyColNames.has('allowance_source');
    const policyMigrations: Array<[string, string]> = [
      ['tpm_limit', 'ALTER TABLE budget_policies ADD COLUMN tpm_limit INTEGER;'],
      ['rpm_limit', 'ALTER TABLE budget_policies ADD COLUMN rpm_limit INTEGER;'],
      ['max_parallel_requests', 'ALTER TABLE budget_policies ADD COLUMN max_parallel_requests INTEGER;'],
      ['monthly_uncapped', 'ALTER TABLE budget_policies ADD COLUMN monthly_uncapped INTEGER NOT NULL DEFAULT 0;'],
      ['active_topup_grants_json', "ALTER TABLE budget_policies ADD COLUMN active_topup_grants_json TEXT NOT NULL DEFAULT '[]';"],
      ['allowed_models_json', 'ALTER TABLE budget_policies ADD COLUMN allowed_models_json TEXT;'],
      ['allowed_mcp_servers_json', 'ALTER TABLE budget_policies ADD COLUMN allowed_mcp_servers_json TEXT;'],
      ['blocked_mcp_servers_json', 'ALTER TABLE budget_policies ADD COLUMN blocked_mcp_servers_json TEXT;'],
      ['blocked_tools_json', 'ALTER TABLE budget_policies ADD COLUMN blocked_tools_json TEXT;'],
      ['max_tool_schema_est_tokens', 'ALTER TABLE budget_policies ADD COLUMN max_tool_schema_est_tokens INTEGER;'],
      ['max_input_tokens_per_request', 'ALTER TABLE budget_policies ADD COLUMN max_input_tokens_per_request INTEGER;'],
      ['max_cost_usd_per_request', 'ALTER TABLE budget_policies ADD COLUMN max_cost_usd_per_request REAL;'],
      ['enforcement_mode', "ALTER TABLE budget_policies ADD COLUMN enforcement_mode TEXT NOT NULL DEFAULT 'enforce';"],
      ['default_member_daily_usd_limit', 'ALTER TABLE budget_policies ADD COLUMN default_member_daily_usd_limit REAL;'],
      ['default_member_monthly_usd_limit', 'ALTER TABLE budget_policies ADD COLUMN default_member_monthly_usd_limit REAL;'],
      ['default_member_monthly_uncapped', 'ALTER TABLE budget_policies ADD COLUMN default_member_monthly_uncapped INTEGER;'],
      ['allowance_source', "ALTER TABLE budget_policies ADD COLUMN allowance_source TEXT NOT NULL DEFAULT 'inherited';"],
    ];
    for (const [colName, alterSql] of policyMigrations) {
      if (!policyColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    const topupCols = this.db.prepare('PRAGMA table_info(topup_requests)').all() as SqlRow[];
    if (!topupCols.some((c) => toStr(c.name) === 'approved_usd')) {
      this.db.exec('ALTER TABLE topup_requests ADD COLUMN approved_usd REAL;');
    }
    if (!topupCols.some((c) => toStr(c.name) === 'target_period')) {
      this.db.exec("ALTER TABLE topup_requests ADD COLUMN target_period TEXT NOT NULL DEFAULT 'daily';");
    }
    if (!topupCols.some((c) => toStr(c.name) === 'expiry_warning_sent_at')) {
      this.db.exec('ALTER TABLE topup_requests ADD COLUMN expiry_warning_sent_at TEXT;');
    }
    if (!topupCols.some((c) => toStr(c.name) === 'requester_count')) {
      this.db.exec('ALTER TABLE topup_requests ADD COLUMN requester_count INTEGER NOT NULL DEFAULT 1;');
    }
    if (!topupCols.some((c) => toStr(c.name) === 'supporter_user_ids_json')) {
      this.db.exec(
        "ALTER TABLE topup_requests ADD COLUMN supporter_user_ids_json TEXT NOT NULL DEFAULT '[]';",
      );
    }
    if (!topupCols.some((c) => toStr(c.name) === 'escalation_stage')) {
      this.db.exec('ALTER TABLE topup_requests ADD COLUMN escalation_stage INTEGER NOT NULL DEFAULT 0;');
    }
    if (!topupCols.some((c) => toStr(c.name) === 'last_escalated_at')) {
      this.db.exec('ALTER TABLE topup_requests ADD COLUMN last_escalated_at TEXT;');
    }
    if (!topupCols.some((c) => toStr(c.name) === 'submitted_by_user_id')) {
      this.db.exec('ALTER TABLE topup_requests ADD COLUMN submitted_by_user_id TEXT;');
    }
    const requesterColInfo = topupCols.find((c) => toStr(c.name) === 'requester_user_id');
    const topupDdlRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'topup_requests'")
      .get() as { sql?: string } | undefined;
    if (
      (requesterColInfo && Number(requesterColInfo.notnull ?? 0) === 1) ||
      (topupDdlRow?.sql && !/ON\s+DELETE\s+SET\s+NULL/i.test(topupDdlRow.sql))
    ) {
      const rebuiltCols = (this.db.prepare('PRAGMA table_info(topup_requests)').all() as SqlRow[])
        .map((c) => `"${toStr(c.name).replace(/"/g, '""')}"`)
        .join(', ');
      this.db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
      try {
        this.db.exec(`
          BEGIN IMMEDIATE;
          DROP INDEX IF EXISTS idx_topups_expiry_warning;
          DROP INDEX IF EXISTS idx_topups_pending_scope;
          DROP INDEX IF EXISTS idx_topups_status_created;
          DROP INDEX IF EXISTS idx_topups_scope;
          DROP INDEX IF EXISTS idx_topups_status_expires;
          DROP INDEX IF EXISTS idx_topups_requester_created;
          DROP INDEX IF EXISTS idx_topups_scope_decided;
          ALTER TABLE topup_requests RENAME TO topup_requests__w1_old;
          CREATE TABLE topup_requests (
            request_id              TEXT PRIMARY KEY,
            requester_user_id       TEXT REFERENCES users(user_id) ON DELETE SET NULL,
            submitted_by_user_id    TEXT,
            scope_type              TEXT NOT NULL,
            scope_id                TEXT NOT NULL,
            requested_usd           REAL NOT NULL,
            duration_days           INTEGER NOT NULL DEFAULT 7,
            target_period           TEXT NOT NULL DEFAULT 'daily',
            justification           TEXT NOT NULL,
            status                  TEXT NOT NULL DEFAULT 'pending',
            approver_email          TEXT,
            decision_note           TEXT,
            decided_at              TEXT,
            expires_at              TEXT,
            expiry_warning_sent_at  TEXT,
            requester_count         INTEGER NOT NULL DEFAULT 1,
            supporter_user_ids_json TEXT NOT NULL DEFAULT '[]',
            escalation_stage        INTEGER NOT NULL DEFAULT 0,
            last_escalated_at       TEXT,
            created_at              TEXT NOT NULL,
            approved_usd            REAL
          );
          INSERT INTO topup_requests (${rebuiltCols}) SELECT ${rebuiltCols} FROM topup_requests__w1_old;
          DROP TABLE topup_requests__w1_old;
          CREATE INDEX IF NOT EXISTS idx_topups_status_created ON topup_requests (status, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_topups_scope ON topup_requests (scope_type, scope_id);
          CREATE INDEX IF NOT EXISTS idx_topups_status_expires ON topup_requests (status, expires_at);
          CREATE INDEX IF NOT EXISTS idx_topups_requester_created ON topup_requests (requester_user_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_topups_scope_decided ON topup_requests (scope_type, scope_id, status, decided_at DESC, created_at DESC);
          COMMIT;
        `);
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback errors if transaction did not start.
        }
        throw err;
      } finally {
        this.db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
      }
    }
    this.db.exec(`
      DROP INDEX IF EXISTS idx_admin_api_tokens_hash;
      DROP INDEX IF EXISTS idx_broker_enrollments_bootstrap;
      DROP INDEX IF EXISTS idx_broker_enrollments_user_code;
      DROP INDEX IF EXISTS idx_users_idp_provider_subject;
      CREATE INDEX IF NOT EXISTS idx_budget_counter_snapshots_updated ON budget_counter_snapshots (updated_at);
    `);
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_topups_expiry_warning ON topup_requests (status, scope_type, expires_at) WHERE expiry_warning_sent_at IS NULL;',
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_topups_pending_scope ON topup_requests (scope_type, scope_id, created_at ASC) WHERE status = 'pending';",
    );
    const finopsCols = this.db.prepare('PRAGMA table_info(finops_events)').all() as SqlRow[];
    const finopsColNames = new Set(finopsCols.map((c) => toStr(c.name)));
    const finopsMigrations: Array<[string, string]> = [
      ['auth_method', 'ALTER TABLE finops_events ADD COLUMN auth_method TEXT;'],
      ['error_code', 'ALTER TABLE finops_events ADD COLUMN error_code TEXT;'],
      ['ttft_ms', 'ALTER TABLE finops_events ADD COLUMN ttft_ms INTEGER;'],
      ['budget_check_ms', 'ALTER TABLE finops_events ADD COLUMN budget_check_ms INTEGER;'],
      ['model_armor_ms', 'ALTER TABLE finops_events ADD COLUMN model_armor_ms INTEGER;'],
      ['tool_call_count', 'ALTER TABLE finops_events ADD COLUMN tool_call_count INTEGER NOT NULL DEFAULT 0;'],
      ['tool_names_json', 'ALTER TABLE finops_events ADD COLUMN tool_names_json TEXT;'],
      ['declared_tool_count', 'ALTER TABLE finops_events ADD COLUMN declared_tool_count INTEGER;'],
      ['tool_schema_est_tokens', 'ALTER TABLE finops_events ADD COLUMN tool_schema_est_tokens INTEGER;'],
      ['repo_slug', 'ALTER TABLE finops_events ADD COLUMN repo_slug TEXT;'],
      ['project_tag', 'ALTER TABLE finops_events ADD COLUMN project_tag TEXT;'],
      ['workflow_type', 'ALTER TABLE finops_events ADD COLUMN workflow_type TEXT;'],
      ['conversation_id', 'ALTER TABLE finops_events ADD COLUMN conversation_id TEXT;'],
    ];
    for (const [colName, alterSql] of finopsMigrations) {
      if (!finopsColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    const toolCols = this.db.prepare('PRAGMA table_info(tool_usage_events)').all() as SqlRow[];
    const toolColNames = new Set(toolCols.map((c) => toStr(c.name)));
    const toolMigrations: Array<[string, string]> = [
      ['repo_slug', 'ALTER TABLE tool_usage_events ADD COLUMN repo_slug TEXT;'],
      ['project_tag', 'ALTER TABLE tool_usage_events ADD COLUMN project_tag TEXT;'],
      ['workflow_type', 'ALTER TABLE tool_usage_events ADD COLUMN workflow_type TEXT;'],
    ];
    for (const [colName, alterSql] of toolMigrations) {
      if (!toolColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_finops_repo_ts ON finops_events (repo_slug, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_project_ts ON finops_events (project_tag, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_conv_ts ON finops_events (conversation_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_model_ts ON finops_events (served_model, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_provider_ts ON finops_events (provider, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_downgrade_ts ON finops_events (was_downgraded, event_ts DESC) WHERE was_downgraded = 1;
      CREATE INDEX IF NOT EXISTS idx_finops_action_scope_ts ON finops_events (budget_action, triggered_scope, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_status_ts ON finops_events (http_status, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_workflow_ts ON finops_events (workflow_type, event_ts DESC) WHERE workflow_type IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_finops_surface_ts ON finops_events (client_surface, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_finops_long_context_ts ON finops_events (input_tokens DESC, event_ts DESC) WHERE input_tokens >= 100000;
      CREATE INDEX IF NOT EXISTS idx_tools_user_ts ON tool_usage_events (user_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tools_kind_status_ts ON tool_usage_events (event_kind, status, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tools_mcp_ts ON tool_usage_events (mcp_server, event_ts DESC) WHERE mcp_server IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_tools_name_ts ON tool_usage_events (tool_name, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tools_conv_ts ON tool_usage_events (conversation_id, event_ts DESC) WHERE conversation_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_tools_lang_ts ON tool_usage_events (programming_language, event_ts DESC) WHERE programming_language IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_soc_team_ts ON soc_audit_events (team_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_soc_verdict_ts ON soc_audit_events (model_armor_verdict, event_ts DESC);
    `);
    const issuedKeyCols = this.db.prepare('PRAGMA table_info(issued_keys)').all() as SqlRow[];
    if (!issuedKeyCols.some((c) => toStr(c.name) === 'is_eval_runner')) {
      this.db.exec('ALTER TABLE issued_keys ADD COLUMN is_eval_runner INTEGER NOT NULL DEFAULT 0;');
    }
    this.db.exec(
      "UPDATE issued_keys SET is_eval_runner = 1, auth_phase = 'phase2_broker' WHERE auth_phase = 'eval_runner';",
    );
    const devCols = this.db.prepare('PRAGMA table_info(enrolled_devices)').all() as SqlRow[];
    if (!devCols.some((c) => toStr(c.name) === 'prev_refresh_rotated_at')) {
      this.db.exec('ALTER TABLE enrolled_devices ADD COLUMN prev_refresh_rotated_at TEXT;');
    }
    if (!devCols.some((c) => toStr(c.name) === 'consumed_refresh_hashes_json')) {
      this.db.exec(
        "ALTER TABLE enrolled_devices ADD COLUMN consumed_refresh_hashes_json TEXT NOT NULL DEFAULT '[]';",
      );
    }
    const enrCols = this.db.prepare('PRAGMA table_info(broker_enrollments)').all() as SqlRow[];
    if (!enrCols.some((c) => toStr(c.name) === 'request_ip_prefix')) {
      this.db.exec('ALTER TABLE broker_enrollments ADD COLUMN request_ip_prefix TEXT;');
    }
    const partnerCols = this.db
      .prepare('PRAGMA table_info(partner_federation_configs)')
      .all() as SqlRow[];
    if (!partnerCols.some((c) => toStr(c.name) === 'allowed_team_ids_json')) {
      this.db.exec(
        "ALTER TABLE partner_federation_configs ADD COLUMN allowed_team_ids_json TEXT NOT NULL DEFAULT '[]';",
      );
    }
    const modelCols = this.db.prepare('PRAGMA table_info(model_catalog)').all() as SqlRow[];
    const modelColNames = new Set(modelCols.map((c) => toStr(c.name)));
    const modelMigrations: Array<[string, string]> = [
      ['publisher_id', 'ALTER TABLE model_catalog ADD COLUMN publisher_id TEXT;'],
      [
        'deployment_backend',
        "ALTER TABLE model_catalog ADD COLUMN deployment_backend TEXT NOT NULL DEFAULT 'vertex_model_garden_maas';",
      ],
      [
        'wire_protocol',
        "ALTER TABLE model_catalog ADD COLUMN wire_protocol TEXT NOT NULL DEFAULT 'genai';",
      ],
      ['upstream_model_id', 'ALTER TABLE model_catalog ADD COLUMN upstream_model_id TEXT;'],
      ['vertex_project', 'ALTER TABLE model_catalog ADD COLUMN vertex_project TEXT;'],
      ['vertex_location', 'ALTER TABLE model_catalog ADD COLUMN vertex_location TEXT;'],
      ['vertex_endpoint_id', 'ALTER TABLE model_catalog ADD COLUMN vertex_endpoint_id TEXT;'],
      ['api_base', 'ALTER TABLE model_catalog ADD COLUMN api_base TEXT;'],
      ['api_version', 'ALTER TABLE model_catalog ADD COLUMN api_version TEXT;'],
      ['aws_region', 'ALTER TABLE model_catalog ADD COLUMN aws_region TEXT;'],
      ['extra_headers_json', 'ALTER TABLE model_catalog ADD COLUMN extra_headers_json TEXT;'],
      ['auth_header_name', 'ALTER TABLE model_catalog ADD COLUMN auth_header_name TEXT;'],
      ['auth_header_prefix', 'ALTER TABLE model_catalog ADD COLUMN auth_header_prefix TEXT;'],
      [
        'allow_keyless_auth',
        'ALTER TABLE model_catalog ADD COLUMN allow_keyless_auth INTEGER NOT NULL DEFAULT 0;',
      ],
      ['credential_id', 'ALTER TABLE model_catalog ADD COLUMN credential_id TEXT;'],
      ['litellm_model_id', 'ALTER TABLE model_catalog ADD COLUMN litellm_model_id TEXT;'],
      [
        'lifecycle_status',
        "ALTER TABLE model_catalog ADD COLUMN lifecycle_status TEXT NOT NULL DEFAULT 'active';",
      ],
      [
        'egress_boundary',
        "ALTER TABLE model_catalog ADD COLUMN egress_boundary TEXT NOT NULL DEFAULT 'in_perimeter_gcp';",
      ],
      [
        'billing_reconciliation',
        "ALTER TABLE model_catalog ADD COLUMN billing_reconciliation TEXT NOT NULL DEFAULT 'gcp_billing_export';",
      ],
      [
        'pilot_team_ids_json',
        "ALTER TABLE model_catalog ADD COLUMN pilot_team_ids_json TEXT NOT NULL DEFAULT '[]';",
      ],
      ['deprecation_notice', 'ALTER TABLE model_catalog ADD COLUMN deprecation_notice TEXT;'],
      ['replacement_model_id', 'ALTER TABLE model_catalog ADD COLUMN replacement_model_id TEXT;'],
      ['compliance_approved_by', 'ALTER TABLE model_catalog ADD COLUMN compliance_approved_by TEXT;'],
      ['compliance_approved_at', 'ALTER TABLE model_catalog ADD COLUMN compliance_approved_at TEXT;'],
      ['last_live_test_at', 'ALTER TABLE model_catalog ADD COLUMN last_live_test_at TEXT;'],
      ['last_live_test_status', 'ALTER TABLE model_catalog ADD COLUMN last_live_test_status TEXT;'],
      [
        'last_live_test_latency_ms',
        'ALTER TABLE model_catalog ADD COLUMN last_live_test_latency_ms INTEGER;',
      ],
      ['last_live_test_error', 'ALTER TABLE model_catalog ADD COLUMN last_live_test_error TEXT;'],
      [
        'last_live_test_remediation',
        'ALTER TABLE model_catalog ADD COLUMN last_live_test_remediation TEXT;',
      ],
      ['fallback_model_ids_json', 'ALTER TABLE model_catalog ADD COLUMN fallback_model_ids_json TEXT;'],
      ['effort_levels_json', 'ALTER TABLE model_catalog ADD COLUMN effort_levels_json TEXT;'],
      [
        'context_window_tokens',
        'ALTER TABLE model_catalog ADD COLUMN context_window_tokens INTEGER;',
      ],
      ['max_output_tokens', 'ALTER TABLE model_catalog ADD COLUMN max_output_tokens INTEGER;'],
      ['supports_images', 'ALTER TABLE model_catalog ADD COLUMN supports_images INTEGER;'],
      [
        'cache_write_usd_per_1m',
        'ALTER TABLE model_catalog ADD COLUMN cache_write_usd_per_1m REAL;',
      ],
      [
        'cache_write_effective_at',
        'ALTER TABLE model_catalog ADD COLUMN cache_write_effective_at TEXT;',
      ],
    ];
    for (const [colName, alterSql] of modelMigrations) {
      if (!modelColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    const evalMigrations: Array<[table: string, column: string]> = [
      ['eval_suites', 'archived_at TEXT'],
      ['eval_cases', "hidden_tests_json TEXT NOT NULL DEFAULT '[]'"],
      ['eval_cases', 'test_runner TEXT'],
      ['eval_cases', 'grading_json TEXT'],
      ['eval_runs', 'settings_json TEXT'],
      ['eval_runs', 'attempts INTEGER NOT NULL DEFAULT 1'],
      ['eval_runs', "harness TEXT NOT NULL DEFAULT 'builtin'"],
      ['eval_runs', 'harness_version TEXT'],
      ['eval_runs', 'runner_state TEXT'],
      ['eval_runs', 'runner_token_hash TEXT'],
      ['eval_runs', 'runner_token_expires_at TEXT'],
      ['eval_runs', 'runner_execution TEXT'],
      ['eval_runs', 'runner_seen_at TEXT'],
      ['eval_runs', 'max_cost_per_attempt_usd REAL'],
      ['eval_runs', 'status_reason TEXT'],
      ['eval_runs', 'recheck_meta_json TEXT'],
      ['eval_trials', "effort TEXT NOT NULL DEFAULT 'default'"],
      ['eval_trials', 'attempt INTEGER NOT NULL DEFAULT 1'],
      ['eval_trials', 'setting_index INTEGER NOT NULL DEFAULT 0'],
      ['eval_trials', 'steps_count INTEGER NOT NULL DEFAULT 0'],
      ['eval_trials', "observed_efforts_json TEXT NOT NULL DEFAULT '[]'"],
      ['eval_trials', "tests_failed_json TEXT NOT NULL DEFAULT '[]'"],
      ['eval_trials', 'retry_count INTEGER NOT NULL DEFAULT 0'],
      ['eval_trials', 'retry_cost_usd REAL NOT NULL DEFAULT 0'],
      ['eval_trials', 'running_cost_usd REAL'],
      ['eval_trials', 'explanation TEXT'],
      ['eval_trials', 'failure_code TEXT'],
      ['eval_trials', 'checks_json TEXT'],
      ['eval_trials', 'recheck_state TEXT'],
      ['eval_trials', 'recheck_claimed_by TEXT'],
      ['eval_trials', 'recheck_heartbeat_at TEXT'],
      ['eval_trials', 'recheck_retry_count INTEGER NOT NULL DEFAULT 0'],
      ['finops_events', 'effort TEXT'],
    ];
    for (const [table, column] of evalMigrations) {
      const existing = this.db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[];
      if (!existing.some((c) => toStr(c.name) === column.split(' ')[0])) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column};`);
      }
    }
    const evalTrialsDdl = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'eval_trials'")
      .get() as { sql?: string } | undefined;
    if (evalTrialsDdl?.sql && !evalTrialsDdl.sql.includes("'budget_capped'")) {
      const cols = (this.db.prepare('PRAGMA table_info(eval_trials)').all() as SqlRow[])
        .map((c) => `"${toStr(c.name).replace(/"/g, '""')}"`)
        .join(', ');
      const updatedDdl = evalTrialsDdl.sql
        .replace(
          /CHECK\s*\(\s*status\s+IN\s*\([^)]*\)\s*\)/i,
          "CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped', 'budget_capped'))",
        )
        .replace(
          /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"eval_trials"|eval_trials)/i,
          'CREATE TABLE eval_trials',
        );
      if (updatedDdl.includes("'budget_capped'")) {
        this.db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
        try {
          this.db.exec(`
            BEGIN IMMEDIATE;
            DROP INDEX IF EXISTS idx_eval_trials_run_status;
            DROP INDEX IF EXISTS idx_eval_trials_attempt;
            DROP INDEX IF EXISTS idx_eval_trials_recheck;
            DROP INDEX IF EXISTS idx_eval_trials_run_case_model;
            ALTER TABLE eval_trials RENAME TO eval_trials__r4_old;
            ${updatedDdl};
            INSERT INTO eval_trials (${cols}) SELECT ${cols} FROM eval_trials__r4_old;
            DROP TABLE eval_trials__r4_old;
            CREATE INDEX IF NOT EXISTS idx_eval_trials_run_status ON eval_trials (run_id, status);
            COMMIT;
          `);
        } catch (err) {
          try {
            this.db.exec('ROLLBACK;');
          } catch {
            // Ignore rollback errors if BEGIN IMMEDIATE did not start a transaction.
          }
          throw err;
        } finally {
          this.db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
        }
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_eval_suites_active ON eval_suites (updated_at DESC, created_at DESC) WHERE archived_at IS NULL;
      DROP INDEX IF EXISTS idx_eval_trials_run_case_model;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_trials_attempt ON eval_trials (run_id, case_id, model_id, effort, attempt);
      CREATE INDEX IF NOT EXISTS idx_eval_trials_recheck ON eval_trials (run_id, recheck_state) WHERE recheck_state IS NOT NULL;
      UPDATE eval_trials SET status = 'skipped', claimed_by = NULL
      WHERE status IN ('pending', 'running')
        AND run_id IN (SELECT run_id FROM eval_runs WHERE harness = 'builtin');
      UPDATE eval_runs
      SET status = 'failed', status_reason = '${EVAL_BUILTIN_ENDED_REASON}',
          finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      WHERE harness = 'builtin' AND status IN ('queued', 'running', 'judging');
    `);
    const adminAuditCols = this.db.prepare('PRAGMA table_info(admin_audit_events)').all() as SqlRow[];
    const adminAuditColNames = new Set(adminAuditCols.map((c) => toStr(c.name)));
    const adminAuditMigrations: Array<[string, string]> = [
      ['client_ip', 'ALTER TABLE admin_audit_events ADD COLUMN client_ip TEXT;'],
      ['user_agent', 'ALTER TABLE admin_audit_events ADD COLUMN user_agent TEXT;'],
      ['auth_source', 'ALTER TABLE admin_audit_events ADD COLUMN auth_source TEXT;'],
      ['request_id', 'ALTER TABLE admin_audit_events ADD COLUMN request_id TEXT;'],
      ['bu_id', 'ALTER TABLE admin_audit_events ADD COLUMN bu_id TEXT;'],
    ];
    for (const [colName, alterSql] of adminAuditMigrations) {
      if (!adminAuditColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_admin_audit_bu_ts ON admin_audit_events (bu_id, event_ts DESC);',
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_model_catalog_credential ON model_catalog (credential_id);',
    );
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_model_catalog_lifecycle ON model_catalog (lifecycle_status);',
    );
    const socCols = this.db.prepare('PRAGMA table_info(soc_audit_events)').all() as SqlRow[];
    const socColNames = new Set(socCols.map((c) => toStr(c.name)));
    const socMigrations: Array<[string, string]> = [
      ['is_test', 'ALTER TABLE soc_audit_events ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;'],
      ['is_eval', 'ALTER TABLE soc_audit_events ADD COLUMN is_eval INTEGER NOT NULL DEFAULT 0;'],
      ['test_actor_email', 'ALTER TABLE soc_audit_events ADD COLUMN test_actor_email TEXT;'],
    ];
    for (const [colName, alterSql] of socMigrations) {
      if (!socColNames.has(colName)) {
        this.db.exec(alterSql);
      }
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_soc_real_ts ON soc_audit_events (event_ts DESC) WHERE is_test = 0 AND is_eval = 0;',
    );
    const closureCols = this.db
      .prepare('PRAGMA table_info(billing_period_closures)')
      .all() as SqlRow[];
    if (!closureCols.some((c) => toStr(c.name) === 'snapshot_json')) {
      this.db.exec('ALTER TABLE billing_period_closures ADD COLUMN snapshot_json TEXT;');
    }
    const alertCols = this.db.prepare('PRAGMA table_info(budget_alerts)').all() as SqlRow[];
    if (!alertCols.some((c) => toStr(c.name) === 'digest_sent_at')) {
      this.db.exec('ALTER TABLE budget_alerts ADD COLUMN digest_sent_at TEXT;');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_alerts_digest_pending ON budget_alerts (scope_type, event_ts ASC) WHERE digest_sent_at IS NULL;',
    );

    // Backfill primary `idp_sources` row from existing `idp_config` if `idp_sources` is empty
    const sourceCountRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM idp_sources')
      .get() as SqlRow | undefined;
    if (toNum(sourceCountRow?.cnt, 0) === 0) {
      const cfgRow = this.db
        .prepare("SELECT * FROM idp_config WHERE id = 'default'")
        .get() as SqlRow | undefined;
      if (cfgRow) {
        this.syncPrimaryIdpSourceFromConfig(mapIdpConfigRow(cfgRow));
      }
    }

    // Backfill default primary `user_identities` rows for existing `users` (idempotent)
    const usersMissingIdentity = this.db
      .prepare(
        `SELECT u.user_id, u.idp_provider, u.idp_subject, u.email,
                u.authoritative_source_id, u.last_idp_sync_at, u.created_at, u.updated_at
         FROM users u
         LEFT JOIN user_identities ui
           ON ui.idp_provider = u.idp_provider AND ui.idp_subject = u.idp_subject
         WHERE ui.identity_id IS NULL`,
      )
      .all() as SqlRow[];
    if (usersMissingIdentity.length > 0) {
      const nowIso = new Date().toISOString();
      const insertIdentityStmt = this.db.prepare(
        `INSERT OR IGNORE INTO user_identities (
           identity_id, user_id, source_id, idp_provider, idp_subject,
           external_email, email_verified, is_authoritative, status,
           last_groups_json, last_seen_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const u of usersMissingIdentity) {
        const provider = toStr(u.idp_provider) as IdpProvider;
        const resolvedSourceId =
          toNullStr(u.authoritative_source_id) ?? this.findDefaultSourceIdForProvider(provider);
        const createdAt = toStr(u.created_at) || nowIso;
        const updatedAt = toStr(u.updated_at) || createdAt;
        const lastSeenAt = toStr(u.last_idp_sync_at) || updatedAt;
        insertIdentityStmt.run(
          crypto.randomUUID(),
          toStr(u.user_id),
          resolvedSourceId,
          provider,
          toStr(u.idp_subject),
          toStr(u.email).toLowerCase(),
          1,
          1,
          'active',
          '[]',
          lastSeenAt,
          createdAt,
          updatedAt,
        );
      }
    }

    // Backfill default primary `user_team_memberships` rows for existing `users` (idempotent)
    const usersMissingPrimaryMembership = this.db
      .prepare(
        `SELECT u.user_id, u.org_id, u.bu_id, u.team_id, u.created_at, u.updated_at
         FROM users u
         LEFT JOIN user_team_memberships utm
           ON utm.user_id = u.user_id AND utm.membership_type = 'primary'
         WHERE utm.membership_id IS NULL`,
      )
      .all() as SqlRow[];
    if (usersMissingPrimaryMembership.length > 0) {
      const nowIso = new Date().toISOString();
      const insertMembershipStmt = this.db.prepare(
        `INSERT OR IGNORE INTO user_team_memberships (
           membership_id, user_id, org_id, bu_id, team_id,
           membership_type, scope_role, source, idp_mapping_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'primary', NULL, 'manual', NULL, ?, ?)`,
      );
      for (const u of usersMissingPrimaryMembership) {
        const createdAt = toStr(u.created_at) || nowIso;
        const updatedAt = toStr(u.updated_at) || createdAt;
        insertMembershipStmt.run(
          crypto.randomUUID(),
          toStr(u.user_id),
          toStr(u.org_id),
          toStr(u.bu_id),
          toStr(u.team_id),
          createdAt,
          updatedAt,
        );
      }
    }

    // Safe idempotent startup backfill for cascading developer allowances:
    // 1. Seed org policy default member allowances from ops_settings when all three columns are NULL.
    const opsRowForBackfill = this.db
      .prepare("SELECT * FROM ops_settings WHERE id = 'default'")
      .get() as SqlRow | undefined;
    const opsForBackfill = opsRowForBackfill ? mapOpsRow(opsRowForBackfill) : null;
    const seedDaily = opsForBackfill?.defaultUserDailyUsdLimit ?? DEFAULT_MEMBER_DAILY_USD_LIMIT;
    const seedMonthly = opsForBackfill?.defaultUserMonthlyUsdLimit ?? DEFAULT_MEMBER_MONTHLY_USD_LIMIT;
    const orgSeedResult = this.db
      .prepare(
        `UPDATE budget_policies
         SET default_member_daily_usd_limit = ?,
             default_member_monthly_usd_limit = ?,
             default_member_monthly_uncapped = 0
         WHERE scope_type = 'org'
           AND default_member_daily_usd_limit IS NULL
           AND default_member_monthly_usd_limit IS NULL
           AND default_member_monthly_uncapped IS NULL`,
      )
      .run(seedDaily, seedMonthly);
    const orgPoliciesSeeded = Number(orgSeedResult.changes ?? 0);

    // 2. Preserve any existing user's customized cap as `allowance_source = 'custom'`
    //    when migrating or backfilling, so no customized user cap is ever overwritten silently.
    if (addedAllowanceSourceCol || orgPoliciesSeeded > 0) {
      const allPolicyRows = this.db
        .prepare('SELECT * FROM budget_policies')
        .all() as SqlRow[];
      const mappedPolicies = allPolicyRows.map(mapPolicyRow);
      const policyByKey = new Map(
        mappedPolicies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]),
      );
      const userRows = this.db
        .prepare('SELECT user_id, org_id, bu_id, team_id FROM users')
        .all() as SqlRow[];
      const customPolicyIds: string[] = [];
      for (const u of userRows) {
        const userId = toStr(u.user_id);
        const userPol = policyByKey.get(`user:${userId}`);
        if (!userPol || userPol.allowanceSource === 'custom') continue;
        const resolved = resolveEffectiveMemberAllowance({
          teamPolicy: policyByKey.get(`team:${toStr(u.team_id)}`) ?? null,
          buPolicy: policyByKey.get(`bu:${toStr(u.bu_id)}`) ?? null,
          orgPolicy: policyByKey.get(`org:${toStr(u.org_id)}`) ?? null,
          opsSettings: opsForBackfill,
        });
        const sameMonthly = resolved.inheritedMonthlyUncapped
          ? Boolean(userPol.monthlyUncapped)
          : !Boolean(userPol.monthlyUncapped) &&
            Math.abs(userPol.monthlyUsdLimit - resolved.inheritedMonthlyUsdLimit) < 1e-6;
        const sameDaily =
          resolved.inheritedDailyUsdLimit === null
            ? userPol.dailyUsdLimit === null || userPol.dailyUsdLimit === undefined
            : userPol.dailyUsdLimit !== null &&
              userPol.dailyUsdLimit !== undefined &&
              Math.abs(userPol.dailyUsdLimit - resolved.inheritedDailyUsdLimit) < 1e-6;
        if (!sameMonthly || !sameDaily) {
          customPolicyIds.push(userPol.policyId);
        }
      }
      for (let i = 0; i < customPolicyIds.length; i += 400) {
        const chunk = customPolicyIds.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        this.db
          .prepare(
            `UPDATE budget_policies SET allowance_source = 'custom' WHERE policy_id IN (${placeholders})`,
          )
          .run(...chunk);
      }
    }
  }

  public async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  public async ping(): Promise<boolean> {
    try {
      const row = this.conn().prepare('SELECT 1 AS ok').get() as SqlRow | undefined;
      return toNum(row?.ok, 0) === 1;
    } catch {
      return false;
    }
  }

  public async withBootstrapLock<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  public async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txStore.getStore()?.active) {
      return fn();
    }
    const prev = this.txQueue;
    let release!: () => void;
    this.txQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    const frame = { active: true };
    try {
      const db = this.conn();
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await this.txStore.run(frame, fn);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if connection already aborted transaction
        }
        throw err;
      }
    } finally {
      frame.active = false;
      release();
    }
  }

  public async isEmpty(): Promise<boolean> {
    const row = this.conn().prepare('SELECT COUNT(*) AS cnt FROM organizations').get() as SqlRow;
    return toNum(row?.cnt, 0) === 0;
  }

  public async resetAllControlPlaneTables(): Promise<void> {
    await this.withTransaction(async () => {
      const db = this.conn();
      // NOTE: `admin_audit_events` is intentionally preserved (append-only audit trail).
      const tables = [
        'eval_trial_turns',
        'eval_trials',
        'eval_runs',
        'eval_cases',
        'eval_suites',
        'saml_assertion_replays',
        'revocation_outbox',
        'access_review_items',
        'access_reviews',
        'admin_api_tokens',
        'billing_period_closures',
        'commitment_pools',
        'model_pricing_history',
        'budget_counter_snapshots',
        'alert_channel_deliveries',
        'budget_alerts',
        'finops_anomalies',
        'trace_spans',
        'soc_case_triage',
        'soc_audit_events',
        'tool_usage_events',
        'finops_events',
        'topup_requests',
        'partner_sso_codes',
        'partner_assertion_jtis',
        'partner_federation_configs',
        'broker_enrollments',
        'enrolled_devices',
        'issued_keys',
        'budget_policies',
        'service_accounts',
        'user_team_memberships',
        'user_identities',
        'idp_group_mappings',
        'users',
        'teams',
        'business_units',
        'deleted_bu_labels',
        'organizations',
        'onboarding_state',
        'ops_settings',
        'idp_sources',
        'idp_config',
        'model_catalog',
        'provider_credentials',
      ];
      for (const table of tables) {
        db.exec(`DELETE FROM ${table};`);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Organizations
  // -------------------------------------------------------------------------

  public async listOrganizations(): Promise<Organization[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM organizations ORDER BY created_at ASC, org_id ASC')
      .all() as SqlRow[];
    return rows.map(mapOrgRow);
  }

  public async getOrganization(orgId: string): Promise<Organization | null> {
    const row = this.conn()
      .prepare('SELECT * FROM organizations WHERE org_id = ?')
      .get(orgId) as SqlRow | undefined;
    return row ? mapOrgRow(row) : null;
  }

  public async createOrganization(input: CreateOrgInput): Promise<Organization> {
    const now = new Date().toISOString();
    const orgId = input.orgId?.trim() || slugify('org', input.name);
    this.conn()
      .prepare(
        `INSERT INTO organizations (org_id, name, cost_center, active, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .run(orgId, input.name, input.costCenter ?? null, now, now);
    return (await this.getOrganization(orgId))!;
  }

  public async updateOrganization(
    orgId: string,
    input: UpdateOrgInput,
  ): Promise<Organization | null> {
    const existing = await this.getOrganization(orgId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.conn()
      .prepare(
        `UPDATE organizations
         SET name = ?, cost_center = ?, active = ?, updated_at = ?
         WHERE org_id = ?`,
      )
      .run(
        input.name ?? existing.name,
        input.costCenter !== undefined ? input.costCenter : existing.costCenter,
        (input.active ?? existing.active) ? 1 : 0,
        now,
        orgId,
      );
    return this.getOrganization(orgId);
  }

  public async deleteOrganization(orgId: string): Promise<boolean> {
    return this.withTransaction(async () => {
      this.conn()
        .prepare("DELETE FROM budget_policies WHERE scope_type = 'org' AND scope_id = ?")
        .run(orgId);
      const result = this.conn()
        .prepare('DELETE FROM organizations WHERE org_id = ?')
        .run(orgId);
      return Number(result.changes) > 0;
    });
  }

  // -------------------------------------------------------------------------
  // Business Units
  // -------------------------------------------------------------------------

  public async listBusinessUnits(orgId?: string): Promise<BusinessUnit[]> {
    const rows = orgId
      ? (this.conn()
          .prepare('SELECT * FROM business_units WHERE org_id = ? ORDER BY created_at ASC')
          .all(orgId) as SqlRow[])
      : (this.conn()
          .prepare('SELECT * FROM business_units ORDER BY created_at ASC')
          .all() as SqlRow[]);
    return rows.map(mapBuRow);
  }

  public async getBusinessUnit(buId: string): Promise<BusinessUnit | null> {
    const row = this.conn()
      .prepare('SELECT * FROM business_units WHERE bu_id = ?')
      .get(buId) as SqlRow | undefined;
    return row ? mapBuRow(row) : null;
  }

  public async createBusinessUnit(input: CreateBUInput): Promise<BusinessUnit> {
    const now = new Date().toISOString();
    const buId = input.buId?.trim() || slugify('bu', input.name);
    this.conn()
      .prepare(
        `INSERT INTO business_units (bu_id, org_id, name, cost_center, bu_admin_email, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        buId,
        input.orgId,
        input.name,
        input.costCenter ?? null,
        input.buAdminEmail ?? null,
        now,
        now,
      );
    return (await this.getBusinessUnit(buId))!;
  }

  public async updateBusinessUnit(
    buId: string,
    input: UpdateBUInput,
  ): Promise<BusinessUnit | null> {
    const existing = await this.getBusinessUnit(buId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.conn()
      .prepare(
        `UPDATE business_units
         SET name = ?, cost_center = ?, bu_admin_email = ?, active = ?, updated_at = ?
         WHERE bu_id = ?`,
      )
      .run(
        input.name ?? existing.name,
        input.costCenter !== undefined ? input.costCenter : existing.costCenter,
        input.buAdminEmail !== undefined ? input.buAdminEmail : existing.buAdminEmail,
        (input.active ?? existing.active) ? 1 : 0,
        now,
        buId,
      );
    return this.getBusinessUnit(buId);
  }

  public async deleteBusinessUnit(
    buId: string,
    options?: { reassignToBuId?: string },
  ): Promise<{
    deleted: boolean;
    reassignedTeams: number;
    reassignedUsers: number;
    reassignedMappings: number;
    reassignedServiceAccounts: number;
    affectedUserIds: string[];
    affectedServiceAccountIds: string[];
  }> {
    return this.withTransaction(async () => {
      const existing = await this.getBusinessUnit(buId);
      if (!existing) {
        return {
          deleted: false,
          reassignedTeams: 0,
          reassignedUsers: 0,
          reassignedMappings: 0,
          reassignedServiceAccounts: 0,
          affectedUserIds: [],
          affectedServiceAccountIds: [],
        };
      }
      const now = new Date().toISOString();
      let reassignedTeams = 0;
      let reassignedUsers = 0;
      let reassignedMappings = 0;
      let reassignedServiceAccounts = 0;
      let affectedUserIds: string[] = [];
      let affectedServiceAccountIds: string[] = [];

      // Archive BU cost-center label so historical chargeback never leaks into unallocatedDirectVertexUsd
      this.conn()
        .prepare(
          `INSERT INTO deleted_bu_labels (bu_id, org_id, name, cost_center, deleted_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (bu_id) DO UPDATE SET
             org_id = excluded.org_id,
             name = excluded.name,
             cost_center = excluded.cost_center,
             deleted_at = excluded.deleted_at`,
        )
        .run(
          existing.buId,
          existing.orgId,
          existing.name,
          (existing.costCenter ?? '').trim() || 'UNASSIGNED',
          now,
        );

      const targetBuId = options?.reassignToBuId?.trim();
      if (targetBuId) {
        if (targetBuId === buId) {
          throw new Error('Cannot reassign business unit to itself');
        }
        const targetBu = await this.getBusinessUnit(targetBuId);
        if (!targetBu) {
          throw new Error(`Target business unit '${targetBuId}' not found`);
        }
        const userRows = this.conn()
          .prepare('SELECT user_id FROM users WHERE bu_id = ?')
          .all(buId) as SqlRow[];
        const memUserRows = this.conn()
          .prepare('SELECT DISTINCT user_id FROM user_team_memberships WHERE bu_id = ?')
          .all(buId) as SqlRow[];
        affectedUserIds = Array.from(
          new Set([
            ...userRows.map((r) => toStr(r.user_id)),
            ...memUserRows.map((r) => toStr(r.user_id)),
          ]),
        );

        const saRows = this.conn()
          .prepare('SELECT sa_id FROM service_accounts WHERE bu_id = ?')
          .all(buId) as SqlRow[];
        affectedServiceAccountIds = saRows.map((r) => toStr(r.sa_id));

        // CRITICAL: Reassign service_accounts BEFORE deleting BU so ON DELETE CASCADE never wipes workloads
        const saRes = this.conn()
          .prepare('UPDATE service_accounts SET bu_id = ?, org_id = ?, updated_at = ? WHERE bu_id = ?')
          .run(targetBu.buId, targetBu.orgId, now, buId);
        reassignedServiceAccounts = Number(saRes.changes);

        const teamsRes = this.conn()
          .prepare('UPDATE teams SET bu_id = ?, org_id = ?, updated_at = ? WHERE bu_id = ?')
          .run(targetBu.buId, targetBu.orgId, now, buId);
        reassignedTeams = Number(teamsRes.changes);

        const usersRes = this.conn()
          .prepare('UPDATE users SET bu_id = ?, org_id = ?, updated_at = ? WHERE bu_id = ?')
          .run(targetBu.buId, targetBu.orgId, now, buId);
        reassignedUsers = Number(usersRes.changes);

        this.conn()
          .prepare(
            'UPDATE user_team_memberships SET bu_id = ?, org_id = ?, updated_at = ? WHERE bu_id = ?',
          )
          .run(targetBu.buId, targetBu.orgId, now, buId);

        const mappingsRes = this.conn()
          .prepare('UPDATE idp_group_mappings SET bu_id = ?, org_id = ? WHERE bu_id = ?')
          .run(targetBu.buId, targetBu.orgId, buId);
        reassignedMappings = Number(mappingsRes.changes);

        this.conn()
          .prepare(
            "UPDATE topup_requests SET scope_id = ? WHERE scope_type = 'bu' AND scope_id = ? AND status = 'pending'",
          )
          .run(targetBu.buId, buId);
      } else {
        this.conn()
          .prepare('DELETE FROM user_team_memberships WHERE bu_id = ?')
          .run(buId);
        this.conn()
          .prepare(
            `UPDATE topup_requests
             SET status = 'rejected', approver_email = 'system:scope_deleted',
                 decision_note = 'Business unit deleted', decided_at = ?
             WHERE scope_type = 'bu' AND scope_id = ? AND status = 'pending'`,
          )
          .run(now, buId);
      }

      this.conn()
        .prepare("DELETE FROM budget_policies WHERE scope_type = 'bu' AND scope_id = ?")
        .run(buId);
      const deleteRes = this.conn()
        .prepare('DELETE FROM business_units WHERE bu_id = ?')
        .run(buId);

      return {
        deleted: Number(deleteRes.changes) > 0,
        reassignedTeams,
        reassignedUsers,
        reassignedMappings,
        reassignedServiceAccounts,
        affectedUserIds,
        affectedServiceAccountIds,
      };
    });
  }

  public async getBuDeleteImpact(buId: string): Promise<ScopeDeleteImpact | null> {
    const bu = await this.getBusinessUnit(buId);
    if (!bu) return null;
    const busInOrg = await this.listBusinessUnits(bu.orgId);
    const activeBusInOrg = busInOrg.filter((b) => b.active);
    const isLastProtected = busInOrg.length <= 1 || (bu.active && activeBusInOrg.length <= 1);

    const childTeamRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM teams WHERE bu_id = ?')
      .get(buId) as SqlRow;
    const userCountRows = this.conn()
      .prepare('SELECT status, COUNT(*) AS cnt FROM users WHERE bu_id = ? GROUP BY status')
      .all(buId) as SqlRow[];
    let userCount = 0;
    let activeUserCount = 0;
    let offboardedUserCount = 0;
    for (const r of userCountRows) {
      const cnt = Math.round(toNum(r.cnt, 0));
      userCount += cnt;
      const st = toStr(r.status);
      if (st === 'active') activeUserCount += cnt;
      else if (st === 'offboarded') offboardedUserCount += cnt;
    }
    const secMemRow = this.conn()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM user_team_memberships WHERE bu_id = ? AND membership_type = 'secondary'",
      )
      .get(buId) as SqlRow;
    const mappingRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM idp_group_mappings WHERE bu_id = ?')
      .get(buId) as SqlRow;
    const saRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM service_accounts WHERE bu_id = ?')
      .get(buId) as SqlRow;
    const pendingTopupRow = this.conn()
      .prepare(
        `SELECT COUNT(*) AS cnt FROM topup_requests
         WHERE status = 'pending'
           AND ((scope_type = 'bu' AND scope_id = ?)
             OR (scope_type = 'team' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = ?)))`,
      )
      .get(buId, buId) as SqlRow;

    const childTeamCount = Math.round(toNum(childTeamRow?.cnt, 0));
    const secondaryMembershipCount = Math.round(toNum(secMemRow?.cnt, 0));
    const idpMappingCount = Math.round(toNum(mappingRow?.cnt, 0));
    const serviceAccountCount = Math.round(toNum(saRow?.cnt, 0));
    const pendingTopupCount = Math.round(toNum(pendingTopupRow?.cnt, 0));

    return {
      scopeType: 'bu',
      scopeId: bu.buId,
      name: bu.name,
      childTeamCount,
      userCount,
      activeUserCount,
      offboardedUserCount,
      secondaryMembershipCount,
      idpMappingCount,
      serviceAccountCount,
      pendingTopupCount,
      requiresReassignment:
        childTeamCount > 0 ||
        userCount > 0 ||
        idpMappingCount > 0 ||
        serviceAccountCount > 0,
      isLastProtected,
      protectedReason: isLastProtected
        ? 'Cannot delete the last remaining active business unit in this organization.'
        : null,
    };
  }

  public async listDeletedBuLabels(): Promise<DeletedBuLabel[]> {
    const rows = this.conn()
      .prepare('SELECT bu_id, org_id, name, cost_center, deleted_at FROM deleted_bu_labels ORDER BY deleted_at DESC')
      .all() as SqlRow[];
    return rows.map((r) => ({
      buId: toStr(r.bu_id),
      orgId: toStr(r.org_id),
      name: toStr(r.name),
      costCenter: toStr(r.cost_center, 'UNASSIGNED'),
      deletedAt: toStr(r.deleted_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Teams
  // -------------------------------------------------------------------------

  public async listTeams(buId?: string): Promise<Team[]> {
    const rows = buId
      ? (this.conn()
          .prepare('SELECT * FROM teams WHERE bu_id = ? ORDER BY created_at ASC')
          .all(buId) as SqlRow[])
      : (this.conn()
          .prepare('SELECT * FROM teams ORDER BY created_at ASC')
          .all() as SqlRow[]);
    return rows.map(mapTeamRow);
  }

  public async getTeam(teamId: string): Promise<Team | null> {
    const row = this.conn()
      .prepare('SELECT * FROM teams WHERE team_id = ?')
      .get(teamId) as SqlRow | undefined;
    return row ? mapTeamRow(row) : null;
  }

  public async createTeam(input: CreateTeamInput): Promise<Team> {
    const now = new Date().toISOString();
    const teamId = input.teamId?.trim() || slugify('team', input.name);
    this.conn()
      .prepare(
        `INSERT INTO teams (team_id, bu_id, org_id, name, manager_email, litellm_team_id, active, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        teamId,
        input.buId,
        input.orgId,
        input.name,
        input.managerEmail,
        input.litellmTeamId ?? `lt-${teamId}`,
        input.expiresAt ?? null,
        now,
        now,
      );
    return (await this.getTeam(teamId))!;
  }

  public async updateTeam(teamId: string, input: UpdateTeamInput): Promise<Team | null> {
    return this.withTransaction(async () => {
      const existing = await this.getTeam(teamId);
      if (!existing) return null;
      const now = new Date().toISOString();
      const nextBuId = input.buId ?? existing.buId;
      const movedBu = nextBuId !== existing.buId;
      const prevBu = movedBu ? await this.getBusinessUnit(existing.buId) : null;
      const movedFromBuId = movedBu ? existing.buId : (existing.movedFromBuId ?? null);
      const movedFromBuName = movedBu ? (prevBu?.name ?? null) : (existing.movedFromBuName ?? null);
      const movedAt = movedBu ? now : (existing.movedAt ?? null);
      this.conn()
        .prepare(
          `UPDATE teams
           SET bu_id = ?, name = ?, manager_email = ?, litellm_team_id = ?, active = ?,
               expires_at = ?, moved_from_bu_id = ?, moved_from_bu_name = ?, moved_at = ?,
               updated_at = ?
           WHERE team_id = ?`,
        )
        .run(
          nextBuId,
          input.name ?? existing.name,
          input.managerEmail ?? existing.managerEmail,
          input.litellmTeamId !== undefined ? input.litellmTeamId : existing.litellmTeamId,
          (input.active ?? existing.active) ? 1 : 0,
          input.expiresAt !== undefined ? input.expiresAt : (existing.expiresAt ?? null),
          movedFromBuId,
          movedFromBuName,
          movedAt,
          now,
          teamId,
        );
      if (nextBuId !== existing.buId) {
        this.conn()
          .prepare('UPDATE users SET bu_id = ?, updated_at = ? WHERE team_id = ?')
          .run(nextBuId, now, teamId);
        this.conn()
          .prepare('UPDATE idp_group_mappings SET bu_id = ? WHERE team_id = ?')
          .run(nextBuId, teamId);
        this.conn()
          .prepare('UPDATE user_team_memberships SET bu_id = ?, updated_at = ? WHERE team_id = ?')
          .run(nextBuId, now, teamId);
        this.conn()
          .prepare('UPDATE service_accounts SET bu_id = ?, updated_at = ? WHERE team_id = ?')
          .run(nextBuId, now, teamId);
      }
      return this.getTeam(teamId);
    });
  }

  public async deleteTeam(
    teamId: string,
    options?: { reassignToTeamId?: string },
  ): Promise<{
    deleted: boolean;
    reassignedUsers: number;
    reassignedMappings: number;
    reassignedServiceAccounts: number;
    affectedUserIds: string[];
    affectedServiceAccountIds: string[];
  }> {
    return this.withTransaction(async () => {
      const existing = await this.getTeam(teamId);
      if (!existing) {
        return {
          deleted: false,
          reassignedUsers: 0,
          reassignedMappings: 0,
          reassignedServiceAccounts: 0,
          affectedUserIds: [],
          affectedServiceAccountIds: [],
        };
      }
      const now = new Date().toISOString();
      let reassignedUsers = 0;
      let reassignedMappings = 0;
      let reassignedServiceAccounts = 0;
      let affectedUserIds: string[] = [];
      let affectedServiceAccountIds: string[] = [];

      const memUserRows = this.conn()
        .prepare('SELECT DISTINCT user_id FROM user_team_memberships WHERE team_id = ?')
        .all(teamId) as SqlRow[];

      const targetTeamId = options?.reassignToTeamId?.trim();
      if (targetTeamId) {
        if (targetTeamId === teamId) {
          throw new Error('Cannot reassign team to itself');
        }
        const targetTeam = await this.getTeam(targetTeamId);
        if (!targetTeam) {
          throw new Error(`Target team '${targetTeamId}' not found`);
        }
        const userRows = this.conn()
          .prepare('SELECT user_id FROM users WHERE team_id = ?')
          .all(teamId) as SqlRow[];
        affectedUserIds = Array.from(
          new Set([
            ...userRows.map((r) => toStr(r.user_id)),
            ...memUserRows.map((r) => toStr(r.user_id)),
          ]),
        );

        const saRows = this.conn()
          .prepare('SELECT sa_id FROM service_accounts WHERE team_id = ?')
          .all(teamId) as SqlRow[];
        affectedServiceAccountIds = saRows.map((r) => toStr(r.sa_id));

        // CRITICAL: Reassign service_accounts BEFORE deleting Team so ON DELETE CASCADE never wipes workloads
        const saRes = this.conn()
          .prepare(
            'UPDATE service_accounts SET team_id = ?, bu_id = ?, org_id = ?, updated_at = ? WHERE team_id = ?',
          )
          .run(targetTeam.teamId, targetTeam.buId, targetTeam.orgId, now, teamId);
        reassignedServiceAccounts = Number(saRes.changes);

        const usersRes = this.conn()
          .prepare(
            'UPDATE users SET team_id = ?, bu_id = ?, org_id = ?, updated_at = ? WHERE team_id = ?',
          )
          .run(targetTeam.teamId, targetTeam.buId, targetTeam.orgId, now, teamId);
        reassignedUsers = Number(usersRes.changes);

        // Migrate user_team_memberships safely without colliding on UNIQUE (user_id, team_id)
        const teamMemRows = this.conn()
          .prepare(
            'SELECT membership_id, user_id, membership_type FROM user_team_memberships WHERE team_id = ?',
          )
          .all(teamId) as SqlRow[];
        if (teamMemRows.length > 0) {
          const existingTargetByUser = new Map<
            string,
            { membershipId: string; membershipType: string }
          >();
          const memUserIds = Array.from(new Set(teamMemRows.map((m) => toStr(m.user_id))));
          for (let i = 0; i < memUserIds.length; i += 400) {
            const chunk = memUserIds.slice(i, i + 400);
            const placeholders = chunk.map(() => '?').join(', ');
            const targetRows = this.conn()
              .prepare(
                `SELECT membership_id, user_id, membership_type
                 FROM user_team_memberships
                 WHERE team_id = ? AND user_id IN (${placeholders})`,
              )
              .all(targetTeam.teamId, ...chunk) as SqlRow[];
            for (const tr of targetRows) {
              existingTargetByUser.set(toStr(tr.user_id), {
                membershipId: toStr(tr.membership_id),
                membershipType: toStr(tr.membership_type),
              });
            }
          }
          const deleteIds: string[] = [];
          const moveIds: string[] = [];
          for (const mem of teamMemRows) {
            const memId = toStr(mem.membership_id);
            const uid = toStr(mem.user_id);
            const memType = toStr(mem.membership_type);
            const existingTarget = existingTargetByUser.get(uid);
            if (existingTarget) {
              if (memType === 'primary' && existingTarget.membershipType !== 'primary') {
                deleteIds.push(existingTarget.membershipId);
                moveIds.push(memId);
              } else {
                deleteIds.push(memId);
              }
            } else {
              moveIds.push(memId);
            }
          }
          for (let i = 0; i < deleteIds.length; i += 400) {
            const chunk = deleteIds.slice(i, i + 400);
            const placeholders = chunk.map(() => '?').join(', ');
            this.conn()
              .prepare(`DELETE FROM user_team_memberships WHERE membership_id IN (${placeholders})`)
              .run(...chunk);
          }
          for (let i = 0; i < moveIds.length; i += 400) {
            const chunk = moveIds.slice(i, i + 400);
            const placeholders = chunk.map(() => '?').join(', ');
            this.conn()
              .prepare(
                `UPDATE user_team_memberships
                 SET team_id = ?, bu_id = ?, org_id = ?, updated_at = ?
                 WHERE membership_id IN (${placeholders})`,
              )
              .run(targetTeam.teamId, targetTeam.buId, targetTeam.orgId, now, ...chunk);
          }
        }

        const mappingsRes = this.conn()
          .prepare(
            'UPDATE idp_group_mappings SET team_id = ?, bu_id = ?, org_id = ? WHERE team_id = ?',
          )
          .run(targetTeam.teamId, targetTeam.buId, targetTeam.orgId, teamId);
        reassignedMappings = Number(mappingsRes.changes);

        this.conn()
          .prepare(
            'UPDATE idp_config SET default_team_id = ?, updated_at = ? WHERE default_team_id = ?',
          )
          .run(targetTeam.teamId, now, teamId);
        this.conn()
          .prepare(
            'UPDATE idp_sources SET default_team_id = ?, updated_at = ? WHERE default_team_id = ?',
          )
          .run(targetTeam.teamId, now, teamId);
        this.conn()
          .prepare(
            'UPDATE partner_federation_configs SET default_team_id = ?, updated_at = ? WHERE default_team_id = ?',
          )
          .run(targetTeam.teamId, now, teamId);
        this.conn()
          .prepare(
            "UPDATE topup_requests SET scope_id = ? WHERE scope_type = 'team' AND scope_id = ? AND status = 'pending'",
          )
          .run(targetTeam.teamId, teamId);
      } else {
        affectedUserIds = memUserRows.map((r) => toStr(r.user_id));
        this.conn()
          .prepare('DELETE FROM user_team_memberships WHERE team_id = ?')
          .run(teamId);
        this.conn()
          .prepare(
            'UPDATE idp_config SET default_team_id = NULL, updated_at = ? WHERE default_team_id = ?',
          )
          .run(now, teamId);
        this.conn()
          .prepare(
            'UPDATE idp_sources SET default_team_id = NULL, updated_at = ? WHERE default_team_id = ?',
          )
          .run(now, teamId);
        this.conn()
          .prepare(
            'UPDATE partner_federation_configs SET default_team_id = NULL, updated_at = ? WHERE default_team_id = ?',
          )
          .run(now, teamId);
        this.conn()
          .prepare(
            `UPDATE topup_requests
             SET status = 'rejected', approver_email = 'system:scope_deleted',
                 decision_note = 'Team deleted', decided_at = ?
             WHERE scope_type = 'team' AND scope_id = ? AND status = 'pending'`,
          )
          .run(now, teamId);
      }

      // Prune deleted teamId from model_catalog.pilot_team_ids_json
      const pilotModels = this.conn()
        .prepare("SELECT model_id, pilot_team_ids_json FROM model_catalog WHERE pilot_team_ids_json IS NOT NULL AND pilot_team_ids_json <> '[]'")
        .all() as SqlRow[];
      for (const m of pilotModels) {
        const list = parseJson<string[]>(m.pilot_team_ids_json, []);
        if (list.includes(teamId)) {
          const pruned = list.filter((id) => id !== teamId);
          this.conn()
            .prepare('UPDATE model_catalog SET pilot_team_ids_json = ?, updated_at = ? WHERE model_id = ?')
            .run(JSON.stringify(pruned), now, toStr(m.model_id));
        }
      }

      // Prune deleted teamId from partner_federation_configs.allowed_team_ids_json
      const partners = this.conn()
        .prepare("SELECT partner_id, allowed_team_ids_json FROM partner_federation_configs WHERE allowed_team_ids_json IS NOT NULL AND allowed_team_ids_json <> '[]'")
        .all() as SqlRow[];
      for (const p of partners) {
        const list = parseJson<string[]>(p.allowed_team_ids_json, []);
        if (list.includes(teamId)) {
          const pruned = list.filter((id) => id !== teamId);
          this.conn()
            .prepare('UPDATE partner_federation_configs SET allowed_team_ids_json = ?, updated_at = ? WHERE partner_id = ?')
            .run(JSON.stringify(pruned), now, toStr(p.partner_id));
        }
      }

      this.conn()
        .prepare("DELETE FROM budget_policies WHERE scope_type = 'team' AND scope_id = ?")
        .run(teamId);
      const deleteRes = this.conn()
        .prepare('DELETE FROM teams WHERE team_id = ?')
        .run(teamId);

      return {
        deleted: Number(deleteRes.changes) > 0,
        reassignedUsers,
        reassignedMappings,
        reassignedServiceAccounts,
        affectedUserIds,
        affectedServiceAccountIds,
      };
    });
  }

  public async getTeamDeleteImpact(teamId: string): Promise<ScopeDeleteImpact | null> {
    const team = await this.getTeam(teamId);
    if (!team) return null;
    const allTeams = await this.listTeams();
    const teamsInOrg = allTeams.filter((t) => t.orgId === team.orgId);
    const activeTeamsInOrg = teamsInOrg.filter((t) => t.active);
    const isLastProtected = teamsInOrg.length <= 1 || (team.active && activeTeamsInOrg.length <= 1);

    const userCountRows = this.conn()
      .prepare('SELECT status, COUNT(*) AS cnt FROM users WHERE team_id = ? GROUP BY status')
      .all(teamId) as SqlRow[];
    let userCount = 0;
    let activeUserCount = 0;
    let offboardedUserCount = 0;
    for (const r of userCountRows) {
      const cnt = Math.round(toNum(r.cnt, 0));
      userCount += cnt;
      const st = toStr(r.status);
      if (st === 'active') activeUserCount += cnt;
      else if (st === 'offboarded') offboardedUserCount += cnt;
    }
    const secMemRow = this.conn()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM user_team_memberships WHERE team_id = ? AND membership_type = 'secondary'",
      )
      .get(teamId) as SqlRow;
    const mappingRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM idp_group_mappings WHERE team_id = ?')
      .get(teamId) as SqlRow;
    const saRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM service_accounts WHERE team_id = ?')
      .get(teamId) as SqlRow;
    const pendingTopupRow = this.conn()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM topup_requests WHERE scope_type = 'team' AND scope_id = ? AND status = 'pending'",
      )
      .get(teamId) as SqlRow;

    const secondaryMembershipCount = Math.round(toNum(secMemRow?.cnt, 0));
    const idpMappingCount = Math.round(toNum(mappingRow?.cnt, 0));
    const serviceAccountCount = Math.round(toNum(saRow?.cnt, 0));
    const pendingTopupCount = Math.round(toNum(pendingTopupRow?.cnt, 0));

    return {
      scopeType: 'team',
      scopeId: team.teamId,
      name: team.name,
      childTeamCount: 0,
      userCount,
      activeUserCount,
      offboardedUserCount,
      secondaryMembershipCount,
      idpMappingCount,
      serviceAccountCount,
      pendingTopupCount,
      requiresReassignment:
        userCount > 0 || idpMappingCount > 0 || serviceAccountCount > 0,
      isLastProtected,
      protectedReason: isLastProtected
        ? 'Cannot delete the last remaining active team in this organization.'
        : null,
    };
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------

  public async listUsers(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: UserStatus;
    sortBy?: 'name_asc' | 'role_asc' | 'offboarded_desc';
    limit?: number;
  }): Promise<User[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBy =
      filter?.sortBy === 'role_asc'
        ? `ORDER BY CASE role
             WHEN 'org_admin' THEN 0
             WHEN 'bu_admin' THEN 1
             WHEN 'team_manager' THEN 2
             WHEN 'finops_viewer' THEN 3
             WHEN 'security_auditor' THEN 4
             WHEN 'developer' THEN 5
             ELSE 99
           END ASC, display_name ASC`
        : filter?.sortBy === 'offboarded_desc'
          ? `ORDER BY CASE WHEN status = 'active' THEN 1 ELSE 0 END ASC,
                      CASE WHEN offboarded_at IS NULL THEN 1 ELSE 0 END ASC,
                      offboarded_at DESC,
                      display_name ASC`
          : 'ORDER BY display_name ASC';
    const limit = clampRepoLimit(filter?.limit, 20_000, MAX_REPO_LIST_LIMIT);
    const rows = this.conn()
      .prepare(`SELECT * FROM users ${where} ${orderBy} LIMIT ?`)
      .all(...params, limit) as SqlRow[];
    return rows.map(mapUserRow);
  }

  public async getUserDirectoryFacetSummary(
    filter?: UserDirectoryFacetSummaryFilter,
  ): Promise<UserDirectoryFacetSummary> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.orgId) {
      clauses.push('u.org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.teamId && filter.includeSecondaryTeamMembers) {
      if (filter.buId) {
        clauses.push(
          `((u.bu_id = ? AND u.team_id = ?) OR EXISTS (
             SELECT 1 FROM user_team_memberships m
             WHERE m.user_id = u.user_id AND m.team_id = ? AND m.membership_type = 'secondary'
           ))`,
        );
        params.push(filter.buId, filter.teamId, filter.teamId);
      } else {
        clauses.push(
          `(u.team_id = ? OR EXISTS (
             SELECT 1 FROM user_team_memberships m
             WHERE m.user_id = u.user_id AND m.team_id = ? AND m.membership_type = 'secondary'
           ))`,
        );
        params.push(filter.teamId, filter.teamId);
      }
    } else {
      if (filter?.buId) {
        clauses.push('u.bu_id = ?');
        params.push(filter.buId);
      }
      if (filter?.teamId) {
        clauses.push('u.team_id = ?');
        params.push(filter.teamId);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const db = this.conn();

    const totalsRow = db
      .prepare(
        `SELECT
           COUNT(*) AS total_cnt,
           COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0) AS active_cnt,
           COALESCE(SUM(CASE WHEN u.status = 'suspended' THEN 1 ELSE 0 END), 0) AS suspended_cnt,
           COALESCE(SUM(CASE WHEN u.status = 'offboarded' THEN 1 ELSE 0 END), 0) AS offboarded_cnt,
           COALESCE(SUM(CASE WHEN u.identity_conflict = 1 THEN 1 ELSE 0 END), 0) AS conflict_cnt,
           COALESCE(SUM(CASE WHEN u.mfa_enabled = 1 THEN 1 ELSE 0 END), 0) AS mfa_enrolled_cnt,
           COALESCE(SUM(CASE WHEN bp.allowance_source = 'custom' THEN 1 ELSE 0 END), 0) AS custom_cap_cnt
         FROM users u
         LEFT JOIN budget_policies bp
           ON bp.scope_type = 'user' AND bp.scope_id = u.user_id
         ${where}`,
      )
      .get(...params) as SqlRow | undefined;

    const roleRows = db
      .prepare(
        `SELECT u.role AS role, COUNT(*) AS cnt
         FROM users u
         ${where}
         GROUP BY u.role`,
      )
      .all(...params) as SqlRow[];

    const providerRows = db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(u.idp_provider), ''), 'local') AS provider, COUNT(*) AS cnt
         FROM users u
         ${where}
         GROUP BY COALESCE(NULLIF(TRIM(u.idp_provider), ''), 'local')`,
      )
      .all(...params) as SqlRow[];

    const buRows = db
      .prepare(
        `SELECT
           u.bu_id AS bu_id,
           COALESCE(b.name, u.bu_id) AS bu_name,
           COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0) AS active_cnt,
           COUNT(*) AS total_cnt
         FROM users u
         LEFT JOIN business_units b ON b.bu_id = u.bu_id
         ${where}
         GROUP BY u.bu_id, COALESCE(b.name, u.bu_id)
         ORDER BY active_cnt DESC, total_cnt DESC, bu_name ASC`,
      )
      .all(...params) as SqlRow[];

    const byRole: Record<string, number> = {};
    for (const r of roleRows) {
      const role = toStr(r.role).trim();
      const cnt = Math.round(toNum(r.cnt, 0));
      if (role && cnt > 0) byRole[role] = cnt;
    }

    const byProvider: Record<string, number> = {};
    for (const r of providerRows) {
      const provider = toStr(r.provider, 'local').trim() || 'local';
      const cnt = Math.round(toNum(r.cnt, 0));
      if (cnt > 0) byProvider[provider] = cnt;
    }

    const byBu = buRows.map((r) => ({
      buId: toStr(r.bu_id),
      buName: toStr(r.bu_name) || toStr(r.bu_id),
      activeCount: Math.round(toNum(r.active_cnt, 0)),
      totalCount: Math.round(toNum(r.total_cnt, 0)),
    }));

    return {
      total: Math.round(toNum(totalsRow?.total_cnt, 0)),
      active: Math.round(toNum(totalsRow?.active_cnt, 0)),
      suspended: Math.round(toNum(totalsRow?.suspended_cnt, 0)),
      offboarded: Math.round(toNum(totalsRow?.offboarded_cnt, 0)),
      conflictCount: Math.round(toNum(totalsRow?.conflict_cnt, 0)),
      customCapCount: Math.round(toNum(totalsRow?.custom_cap_cnt, 0)),
      mfaEnrolledCount: Math.round(toNum(totalsRow?.mfa_enrolled_cnt, 0)),
      byRole,
      byProvider,
      byBu,
    };
  }

  public async countUsersByTeamAndStatus(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    userId?: string;
  }): Promise<Array<{ teamId: string; status: UserStatus; count: number }>> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.userId) {
      clauses.push('user_id = ?');
      params.push(filter.userId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.conn()
      .prepare(
        `SELECT team_id, status, COUNT(*) AS cnt
         FROM users
         ${where}
         GROUP BY team_id, status`,
      )
      .all(...params) as SqlRow[];
    return rows.map((r) => ({
      teamId: toStr(r.team_id),
      status: toStr(r.status, 'active') as UserStatus,
      count: Math.round(toNum(r.cnt, 0)),
    }));
  }

  public async bulkUpdateUsersLastIdpSyncAt(
    userIds: readonly string[],
    syncedAt: string,
  ): Promise<number> {
    const uniqueIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return 0;
    let updated = 0;
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const res = this.conn()
        .prepare(
          `UPDATE users SET last_idp_sync_at = ?, updated_at = ? WHERE user_id IN (${placeholders})`,
        )
        .run(syncedAt, syncedAt, ...chunk);
      updated += Number(res.changes ?? 0);
    }
    return updated;
  }

  public async listIdentityConflictUsers(): Promise<User[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM users WHERE identity_conflict = 1 ORDER BY updated_at DESC LIMIT ?')
      .all(DEFAULT_REPO_LIST_LIMIT) as SqlRow[];
    return rows.map(mapUserRow);
  }

  public async listUsersByIdsOrEmails(filter: {
    userIds?: readonly string[];
    emails?: readonly string[];
  }): Promise<User[]> {
    const ids = Array.from(new Set((filter.userIds ?? []).map((id) => id.trim()).filter(Boolean)));
    const emails = Array.from(
      new Set((filter.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)),
    );
    if (ids.length === 0 && emails.length === 0) return [];
    const byId = new Map<string, User>();
    const chunkSize = 300;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(`SELECT * FROM users WHERE user_id IN (${placeholders})`)
        .all(...chunk) as SqlRow[];
      for (const row of rows) {
        const u = mapUserRow(row);
        byId.set(u.userId, u);
      }
    }
    for (let i = 0; i < emails.length; i += chunkSize) {
      const chunk = emails.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(`SELECT * FROM users WHERE LOWER(email) IN (${placeholders})`)
        .all(...chunk) as SqlRow[];
      for (const row of rows) {
        const u = mapUserRow(row);
        byId.set(u.userId, u);
      }
    }
    return Array.from(byId.values());
  }

  public async getUser(userId: string): Promise<User | null> {
    const row = this.conn()
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(userId) as SqlRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  public async getUserByEmail(email: string): Promise<User | null> {
    const row = this.conn()
      .prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)')
      .get(email.trim()) as SqlRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  public async getUserByIdpSubject(
    provider: IdpProvider,
    subject: string,
  ): Promise<User | null> {
    const row = this.conn()
      .prepare('SELECT * FROM users WHERE idp_provider = ? AND idp_subject = ?')
      .get(provider, subject) as SqlRow | undefined;
    if (row) return mapUserRow(row);
    const linkedRow = this.conn()
      .prepare(
        `SELECT u.*
         FROM user_identities ui
         JOIN users u ON u.user_id = ui.user_id
         WHERE ui.idp_provider = ? AND ui.idp_subject = ? AND ui.status = 'active'
         LIMIT 1`,
      )
      .get(provider, subject) as SqlRow | undefined;
    return linkedRow ? mapUserRow(linkedRow) : null;
  }

  public async getUserByCitizenIdHash(citizenIdHash: string): Promise<User | null> {
    const trimmed = citizenIdHash.trim();
    if (!trimmed) return null;
    const row = this.conn()
      .prepare('SELECT * FROM users WHERE citizen_id_hash = ?')
      .get(trimmed) as SqlRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  public async createUser(
    input: CreateUserInput & {
      userId?: string;
      lastIdpSyncAt?: string;
      offboardedAt?: string | null;
    },
  ): Promise<User> {
    return this.withTransaction(async () => {
      const now = new Date().toISOString();
      const userId = input.userId ?? crypto.randomUUID();
      const provider: IdpProvider = input.idpProvider ?? 'entra_id';
      const subject = input.idpSubject?.trim() || `${provider}:${crypto.randomUUID()}`;
      const normalizedEmail = input.email.toLowerCase();
      const citizenIdHash = input.citizenIdHash?.trim() || null;
      const authoritativeSourceId = input.authoritativeSourceId?.trim() || null;
      const identityConflict = Boolean(input.identityConflict);
      const identityConflictDetail = input.identityConflictDetail?.trim() || null;
      const status: UserStatus = input.status ?? 'active';
      const statusSource: UserStatusSource = input.statusSource ?? 'idp';
      const offboardedAt =
        input.offboardedAt !== undefined
          ? input.offboardedAt
          : status === 'offboarded'
            ? now
            : null;
      const offboardedReason = input.offboardedReason?.trim() || null;
      const mustChangePassword = Boolean(input.mustChangePassword);
      const lastIdpSyncAt = input.lastIdpSyncAt ?? now;
      this.conn()
        .prepare(
          `INSERT INTO users (
             user_id, idp_provider, idp_subject, email, display_name, citizen_id_hash,
             authoritative_source_id, identity_conflict, identity_conflict_detail,
             must_change_password,
             org_id, bu_id, team_id, role, status, status_source,
             offboarded_at, offboarded_reason, last_idp_sync_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          userId,
          provider,
          subject,
          normalizedEmail,
          input.displayName,
          citizenIdHash,
          authoritativeSourceId,
          identityConflict ? 1 : 0,
          identityConflictDetail,
          mustChangePassword ? 1 : 0,
          input.orgId,
          input.buId,
          input.teamId,
          input.role ?? 'developer',
          status,
          statusSource,
          offboardedAt,
          offboardedReason,
          lastIdpSyncAt,
          now,
          now,
        );
      const identitySourceId =
        authoritativeSourceId ?? this.findDefaultSourceIdForProvider(provider);
      this.conn()
        .prepare(
          `INSERT OR IGNORE INTO user_identities (
             identity_id, user_id, source_id, idp_provider, idp_subject,
             external_email, email_verified, is_authoritative, status,
             last_groups_json, last_seen_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          userId,
          identitySourceId,
          provider,
          subject,
          normalizedEmail,
          1,
          1,
          'active',
          '[]',
          lastIdpSyncAt,
          now,
          now,
        );
      this.conn()
        .prepare(
          `INSERT OR IGNORE INTO user_team_memberships (
             membership_id, user_id, org_id, bu_id, team_id,
             membership_type, scope_role, source, idp_mapping_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'primary', NULL, 'manual', NULL, ?, ?)`,
        )
        .run(crypto.randomUUID(), userId, input.orgId, input.buId, input.teamId, now, now);
      return (await this.getUser(userId))!;
    });
  }

  public async updateUser(
    userId: string,
    input: UpdateUserInput & {
      lastIdpSyncAt?: string;
      offboardedAt?: string | null;
    },
  ): Promise<User | null> {
    return this.withTransaction(async () => {
      const existing = await this.getUser(userId);
      if (!existing) return null;
      const now = new Date().toISOString();
      const nextCitizenIdHash =
        input.citizenIdHash !== undefined
          ? (input.citizenIdHash?.trim() || null)
          : (existing.citizenIdHash ?? null);
      const nextAuthoritativeSourceId =
        input.authoritativeSourceId !== undefined
          ? (input.authoritativeSourceId?.trim() || null)
          : (existing.authoritativeSourceId ?? null);
      const nextIdentityConflict =
        input.identityConflict !== undefined
          ? Boolean(input.identityConflict)
          : Boolean(existing.identityConflict);
      const nextIdentityConflictDetail =
        input.identityConflictDetail !== undefined
          ? (input.identityConflictDetail?.trim() || null)
          : (existing.identityConflictDetail ?? null);
      const nextStatus: UserStatus = input.status ?? existing.status;
      const nextStatusSource: UserStatusSource =
        input.statusSource ?? existing.statusSource ?? 'idp';
      let nextOffboardedAt: string | null = existing.offboardedAt ?? null;
      let nextOffboardedReason: string | null = existing.offboardedReason ?? null;
      if (input.offboardedAt !== undefined) {
        nextOffboardedAt = input.offboardedAt;
      } else if (nextStatus === 'offboarded' && existing.status !== 'offboarded') {
        nextOffboardedAt = now;
      } else if (nextStatus === 'active' && existing.status !== 'active') {
        nextOffboardedAt = null;
      }
      if (input.offboardedReason !== undefined) {
        nextOffboardedReason = input.offboardedReason?.trim() || null;
      } else if (nextStatus === 'active' && existing.status !== 'active') {
        nextOffboardedReason = null;
      }
      const nextMustChangePassword =
        input.mustChangePassword !== undefined
          ? Boolean(input.mustChangePassword)
          : Boolean(existing.mustChangePassword);
      const nextIdpProvider: IdpProvider = input.idpProvider ?? existing.idpProvider;
      const nextIdpSubject = input.idpSubject?.trim() || existing.idpSubject;
      const nextBuId = input.buId ?? existing.buId;
      const nextTeamId = input.teamId ?? existing.teamId;
      this.conn()
        .prepare(
          `UPDATE users
           SET display_name = ?, bu_id = ?, team_id = ?, role = ?, status = ?, status_source = ?,
               offboarded_at = ?, offboarded_reason = ?,
               idp_provider = ?, idp_subject = ?,
               citizen_id_hash = ?, authoritative_source_id = ?, identity_conflict = ?,
               identity_conflict_detail = ?, must_change_password = ?, last_idp_sync_at = ?, updated_at = ?
           WHERE user_id = ?`,
        )
        .run(
          input.displayName ?? existing.displayName,
          nextBuId,
          nextTeamId,
          input.role ?? existing.role,
          nextStatus,
          nextStatusSource,
          nextOffboardedAt,
          nextOffboardedReason,
          nextIdpProvider,
          nextIdpSubject,
          nextCitizenIdHash,
          nextAuthoritativeSourceId,
          nextIdentityConflict ? 1 : 0,
          nextIdentityConflictDetail,
          nextMustChangePassword ? 1 : 0,
          input.lastIdpSyncAt ?? existing.lastIdpSyncAt,
          now,
          userId,
        );

      if (nextTeamId !== existing.teamId || nextBuId !== existing.buId) {
        // Delete any secondary row on the destination team to avoid UNIQUE (user_id, team_id) collision
        this.conn()
          .prepare(
            "DELETE FROM user_team_memberships WHERE user_id = ? AND team_id = ? AND membership_type = 'secondary'",
          )
          .run(userId, nextTeamId);
        const updPrimary = this.conn()
          .prepare(
            `UPDATE user_team_memberships
             SET bu_id = ?, team_id = ?, updated_at = ?
             WHERE user_id = ? AND membership_type = 'primary'`,
          )
          .run(nextBuId, nextTeamId, now, userId);
        if (Number(updPrimary.changes) === 0) {
          this.conn()
            .prepare(
              `INSERT OR IGNORE INTO user_team_memberships (
                 membership_id, user_id, org_id, bu_id, team_id,
                 membership_type, scope_role, source, idp_mapping_id,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 'primary', NULL, 'manual', NULL, ?, ?)`,
            )
            .run(crypto.randomUUID(), userId, existing.orgId, nextBuId, nextTeamId, now, now);
        }
      }
      return this.getUser(userId);
    });
  }

  public async deleteUser(userId: string): Promise<boolean> {
    return this.withTransaction(async () => {
      const now = new Date().toISOString();
      // Revoke all admin PATs owned by this user and cancel any pending top-ups targeting them
      // (while preserving audit history for top-ups submitted by other users).
      this.conn()
        .prepare("UPDATE admin_api_tokens SET status = 'revoked' WHERE owner_user_id = ? AND status = 'active'")
        .run(userId);
      this.conn()
        .prepare(
          `UPDATE topup_requests
           SET status = 'rejected', approver_email = 'system:user_deleted',
               decision_note = 'Target user permanently deleted', decided_at = ?
           WHERE status = 'pending' AND scope_type = 'user' AND scope_id = ?`,
        )
        .run(now, userId);
      // Preserve historical top-up records (e.g. approved team/BU boosts) by nulling requester_user_id.
      this.conn()
        .prepare('UPDATE topup_requests SET requester_user_id = NULL WHERE requester_user_id = ?')
        .run(userId);
      this.conn()
        .prepare('DELETE FROM partner_sso_codes WHERE user_id = ?')
        .run(userId);
      this.conn()
        .prepare('DELETE FROM broker_enrollments WHERE approved_user_id = ?')
        .run(userId);
      this.conn()
        .prepare('DELETE FROM enrolled_devices WHERE user_id = ?')
        .run(userId);
      this.conn()
        .prepare('DELETE FROM issued_keys WHERE user_id = ?')
        .run(userId);
      this.conn()
        .prepare('DELETE FROM user_team_memberships WHERE user_id = ?')
        .run(userId);
      this.conn()
        .prepare('DELETE FROM user_identities WHERE user_id = ?')
        .run(userId);
      this.conn()
        .prepare("DELETE FROM budget_policies WHERE scope_type = 'user' AND scope_id = ?")
        .run(userId);
      const result = this.conn()
        .prepare('DELETE FROM users WHERE user_id = ?')
        .run(userId);
      return Number(result.changes) > 0;
    });
  }

  public async listUserMemberships(userId: string): Promise<UserTeamMembership[]> {
    const rows = this.conn()
      .prepare(
        `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
         FROM user_team_memberships utm
         LEFT JOIN teams t ON t.team_id = utm.team_id
         LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
         WHERE utm.user_id = ?
         ORDER BY CASE WHEN utm.membership_type = 'primary' THEN 0 ELSE 1 END ASC, utm.created_at ASC`,
      )
      .all(userId) as SqlRow[];
    return rows.map(mapUserTeamMembershipRow);
  }

  public async listMembershipsForUsers(
    userIds: readonly string[],
  ): Promise<Map<string, UserTeamMembership[]>> {
    const map = new Map<string, UserTeamMembership[]>();
    const uniqueIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return map;
    const chunkSize = 300;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(
          `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
           FROM user_team_memberships utm
           LEFT JOIN teams t ON t.team_id = utm.team_id
           LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
           WHERE utm.user_id IN (${placeholders})
           ORDER BY CASE WHEN utm.membership_type = 'primary' THEN 0 ELSE 1 END ASC, utm.created_at ASC`,
        )
        .all(...chunk) as SqlRow[];
      for (const row of rows) {
        const mapped = mapUserTeamMembershipRow(row);
        const list = map.get(mapped.userId) ?? [];
        list.push(mapped);
        map.set(mapped.userId, list);
      }
    }
    return map;
  }

  public async listTeamMemberships(teamId: string): Promise<UserTeamMembership[]> {
    const rows = this.conn()
      .prepare(
        `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
         FROM user_team_memberships utm
         LEFT JOIN teams t ON t.team_id = utm.team_id
         LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
         WHERE utm.team_id = ?
         ORDER BY CASE WHEN utm.membership_type = 'primary' THEN 0 ELSE 1 END ASC, utm.created_at ASC`,
      )
      .all(teamId) as SqlRow[];
    return rows.map(mapUserTeamMembershipRow);
  }

  public async upsertUserMembership(
    input: UpsertUserMembershipInput,
  ): Promise<UserTeamMembership> {
    return this.withTransaction(async () => {
      const now = new Date().toISOString();
      const source: UserTeamMembershipSource = input.source ?? 'manual';
      const scopeRole = input.scopeRole ?? null;
      const idpMappingId = input.idpMappingId ?? null;

      const existingForTeam = this.conn()
        .prepare('SELECT * FROM user_team_memberships WHERE user_id = ? AND team_id = ?')
        .get(input.userId, input.teamId) as SqlRow | undefined;

      if (input.membershipType === 'secondary') {
        if (existingForTeam && toStr(existingForTeam.membership_type) === 'primary') {
          throw new Error(
            'Cannot demote a primary home team membership to secondary without promoting another primary team first.',
          );
        }
        if (existingForTeam) {
          this.conn()
            .prepare(
              `UPDATE user_team_memberships
               SET org_id = ?, bu_id = ?, scope_role = ?, source = ?, idp_mapping_id = ?, updated_at = ?
               WHERE membership_id = ?`,
            )
            .run(
              input.orgId,
              input.buId,
              scopeRole,
              source,
              idpMappingId,
              now,
              toStr(existingForTeam.membership_id),
            );
        } else {
          this.conn()
            .prepare(
              `INSERT INTO user_team_memberships (
                 membership_id, user_id, org_id, bu_id, team_id,
                 membership_type, scope_role, source, idp_mapping_id,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 'secondary', ?, ?, ?, ?, ?)`,
            )
            .run(
              crypto.randomUUID(),
              input.userId,
              input.orgId,
              input.buId,
              input.teamId,
              scopeRole,
              source,
              idpMappingId,
              now,
              now,
            );
        }
      } else {
        // Promoting/setting primary: demote any previous primary row to secondary cleanly inside transaction
        this.conn()
          .prepare(
            `UPDATE user_team_memberships
             SET membership_type = 'secondary', updated_at = ?
             WHERE user_id = ? AND membership_type = 'primary' AND team_id <> ?`,
          )
          .run(now, input.userId, input.teamId);

        if (existingForTeam) {
          this.conn()
            .prepare(
              `UPDATE user_team_memberships
               SET org_id = ?, bu_id = ?, membership_type = 'primary', scope_role = ?, source = ?, idp_mapping_id = ?, updated_at = ?
               WHERE membership_id = ?`,
            )
            .run(
              input.orgId,
              input.buId,
              scopeRole,
              source,
              idpMappingId,
              now,
              toStr(existingForTeam.membership_id),
            );
        } else {
          this.conn()
            .prepare(
              `INSERT INTO user_team_memberships (
                 membership_id, user_id, org_id, bu_id, team_id,
                 membership_type, scope_role, source, idp_mapping_id,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 'primary', ?, ?, ?, ?, ?)`,
            )
            .run(
              crypto.randomUUID(),
              input.userId,
              input.orgId,
              input.buId,
              input.teamId,
              scopeRole,
              source,
              idpMappingId,
              now,
              now,
            );
        }

        // Atomically update canonical home team/BU/Org on users table
        this.conn()
          .prepare(
            'UPDATE users SET org_id = ?, bu_id = ?, team_id = ?, updated_at = ? WHERE user_id = ?',
          )
          .run(input.orgId, input.buId, input.teamId, now, input.userId);
      }

      const row = this.conn()
        .prepare(
          `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
           FROM user_team_memberships utm
           LEFT JOIN teams t ON t.team_id = utm.team_id
           LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
           WHERE utm.user_id = ? AND utm.team_id = ?`,
        )
        .get(input.userId, input.teamId) as SqlRow;
      return mapUserTeamMembershipRow(row);
    });
  }

  public async removeUserSecondaryMembership(
    userId: string,
    teamId: string,
  ): Promise<{ removed: boolean; reason?: 'not_found' | 'cannot_remove_primary' }> {
    const existing = this.conn()
      .prepare('SELECT membership_id, membership_type FROM user_team_memberships WHERE user_id = ? AND team_id = ?')
      .get(userId, teamId) as SqlRow | undefined;
    if (!existing) {
      return { removed: false, reason: 'not_found' };
    }
    if (toStr(existing.membership_type) === 'primary') {
      return { removed: false, reason: 'cannot_remove_primary' };
    }
    const res = this.conn()
      .prepare('DELETE FROM user_team_memberships WHERE membership_id = ?')
      .run(toStr(existing.membership_id));
    return { removed: Number(res.changes) > 0 };
  }

  public async syncIdpGroupSecondaryMemberships(
    userId: string,
    orgId: string,
    desired: Array<{
      buId: string;
      teamId: string;
      scopeRole?: UserRole | null;
      idpMappingId?: string | null;
    }>,
  ): Promise<void> {
    await this.withTransaction(async () => {
      const now = new Date().toISOString();
      const user = await this.getUser(userId);
      if (!user) return;
      const filtered = desired.filter((d) => d.teamId && d.teamId !== user.teamId);
      const desiredTeamIds = new Set(filtered.map((d) => d.teamId));

      const existingIdpSecondaries = this.conn()
        .prepare(
          "SELECT membership_id, team_id FROM user_team_memberships WHERE user_id = ? AND membership_type = 'secondary' AND source = 'idp_group'",
        )
        .all(userId) as SqlRow[];
      const staleIds = existingIdpSecondaries
        .filter((row) => !desiredTeamIds.has(toStr(row.team_id)))
        .map((row) => toStr(row.membership_id));
      for (let i = 0; i < staleIds.length; i += 400) {
        const chunk = staleIds.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        this.conn()
          .prepare(`DELETE FROM user_team_memberships WHERE membership_id IN (${placeholders})`)
          .run(...chunk);
      }

      const existingByTeam = new Map<string, { membershipId: string; membershipType: string }>();
      const desiredTeamList = Array.from(desiredTeamIds);
      for (let i = 0; i < desiredTeamList.length; i += 400) {
        const chunk = desiredTeamList.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.conn()
          .prepare(
            `SELECT membership_id, team_id, membership_type
             FROM user_team_memberships
             WHERE user_id = ? AND team_id IN (${placeholders})`,
          )
          .all(userId, ...chunk) as SqlRow[];
        for (const r of rows) {
          existingByTeam.set(toStr(r.team_id), {
            membershipId: toStr(r.membership_id),
            membershipType: toStr(r.membership_type),
          });
        }
      }

      const updateStmt = this.conn().prepare(
        `UPDATE user_team_memberships
         SET org_id = ?, bu_id = ?, scope_role = ?, source = 'idp_group', idp_mapping_id = ?, updated_at = ?
         WHERE membership_id = ?`,
      );
      const insertStmt = this.conn().prepare(
        `INSERT INTO user_team_memberships (
           membership_id, user_id, org_id, bu_id, team_id,
           membership_type, scope_role, source, idp_mapping_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'secondary', ?, 'idp_group', ?, ?, ?)`,
      );
      for (const item of filtered) {
        const existingRow = existingByTeam.get(item.teamId);
        if (existingRow) {
          if (existingRow.membershipType === 'primary') continue;
          updateStmt.run(
            orgId,
            item.buId,
            item.scopeRole ?? null,
            item.idpMappingId ?? null,
            now,
            existingRow.membershipId,
          );
        } else {
          insertStmt.run(
            crypto.randomUUID(),
            userId,
            orgId,
            item.buId,
            item.teamId,
            item.scopeRole ?? null,
            item.idpMappingId ?? null,
            now,
            now,
          );
        }
      }
    });
  }

  public async getUserOffboardImpact(userId: string): Promise<UserOffboardImpact | null> {
    const user = await this.getUser(userId);
    if (!user) return null;
    const now = new Date().toISOString();

    const devicesRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM enrolled_devices WHERE user_id = ? AND revoked_at IS NULL')
      .get(userId) as SqlRow;
    const keysRow = this.conn()
      .prepare('SELECT COUNT(*) AS cnt FROM issued_keys WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(userId, now) as SqlRow;
    const patsRow = this.conn()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM admin_api_tokens WHERE owner_user_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)",
      )
      .get(userId, now) as SqlRow;
    const saRows = this.conn()
      .prepare("SELECT name FROM service_accounts WHERE owner_user_id = ? AND status = 'active' ORDER BY name ASC")
      .all(userId) as SqlRow[];
    const topupsRow = this.conn()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM topup_requests WHERE status = 'pending' AND (requester_user_id = ? OR (scope_type = 'user' AND scope_id = ?))",
      )
      .get(userId, userId) as SqlRow;
    const managedTeamRows = this.conn()
      .prepare('SELECT team_id, name FROM teams WHERE LOWER(manager_email) = LOWER(?) AND active = 1 ORDER BY name ASC')
      .all(user.email) as SqlRow[];
    const managedBuRows = this.conn()
      .prepare('SELECT bu_id, name FROM business_units WHERE LOWER(bu_admin_email) = LOWER(?) AND active = 1 ORDER BY name ASC')
      .all(user.email) as SqlRow[];
    const secMemRow = this.conn()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM user_team_memberships WHERE user_id = ? AND membership_type = 'secondary'",
      )
      .get(userId) as SqlRow;
    const activeOrgAdminsRow = this.conn()
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE status = 'active' AND role = 'org_admin'")
      .get() as SqlRow;

    const isLastActiveOrgAdmin =
      user.status === 'active' &&
      user.role === 'org_admin' &&
      Math.round(toNum(activeOrgAdminsRow?.cnt, 0)) <= 1;

    return {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      status: user.status,
      activeDevicesCount: Math.round(toNum(devicesRow?.cnt, 0)),
      activeKeysCount: Math.round(toNum(keysRow?.cnt, 0)),
      activeAdminTokensCount: Math.round(toNum(patsRow?.cnt, 0)),
      ownedServiceAccountsCount: saRows.length,
      ownedServiceAccountNames: saRows.map((r) => toStr(r.name)),
      pendingTopupRequestsCount: Math.round(toNum(topupsRow?.cnt, 0)),
      managedTeams: managedTeamRows.map((r) => ({
        teamId: toStr(r.team_id),
        name: toStr(r.name),
      })),
      managedBus: managedBuRows.map((r) => ({
        buId: toStr(r.bu_id),
        name: toStr(r.name),
      })),
      secondaryMembershipCount: Math.round(toNum(secMemRow?.cnt, 0)),
      isLastActiveOrgAdmin,
    };
  }

  public async revokeAllAdminApiTokensForUser(userId: string): Promise<number> {
    const res = this.conn()
      .prepare("UPDATE admin_api_tokens SET status = 'revoked' WHERE owner_user_id = ? AND status = 'active'")
      .run(userId);
    return Number(res.changes ?? 0);
  }

  public async cancelPendingTopUpRequestsForUser(
    userId: string,
    reason: string,
  ): Promise<number> {
    const now = new Date().toISOString();
    const cleanReason = reason.trim() || 'User offboarded';
    const res = this.conn()
      .prepare(
        `UPDATE topup_requests
         SET status = 'rejected',
             approver_email = 'system:offboarding',
             decision_note = ?,
             decided_at = ?
         WHERE status = 'pending'
           AND (requester_user_id = ? OR (scope_type = 'user' AND scope_id = ?))`,
      )
      .run(cleanReason, now, userId, userId);
    return Number(res.changes ?? 0);
  }

  public async invalidatePendingEnrollmentsForUser(
    userId: string,
  ): Promise<{ enrollmentsInvalidated: number; ssoCodesInvalidated: number }> {
    const now = new Date().toISOString();
    const enrRes = this.conn()
      .prepare(
        `UPDATE broker_enrollments
         SET status = 'expired', exchange_code = NULL
         WHERE approved_user_id = ? AND status IN ('pending', 'approved') AND consumed_at IS NULL`,
      )
      .run(userId);
    const ssoRes = this.conn()
      .prepare(
        `UPDATE partner_sso_codes
         SET consumed_at = ?
         WHERE user_id = ? AND consumed_at IS NULL`,
      )
      .run(now, userId);
    return {
      enrollmentsInvalidated: Number(enrRes.changes ?? 0),
      ssoCodesInvalidated: Number(ssoRes.changes ?? 0),
    };
  }

  public async getUserPasswordHashByEmail(email: string): Promise<string | null> {
    const row = this.conn()
      .prepare('SELECT password_hash FROM users WHERE LOWER(email) = LOWER(?)')
      .get(email.trim()) as SqlRow | undefined;
    return row ? toNullStr(row.password_hash) : null;
  }

  public async setUserPasswordHash(userId: string, passwordHash: string | null): Promise<void> {
    const now = new Date().toISOString();
    this.conn()
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE user_id = ?')
      .run(passwordHash, now, userId);
  }

  public async bumpUserSessionVersion(userId: string): Promise<number> {
    const now = new Date().toISOString();
    this.conn()
      .prepare(
        'UPDATE users SET session_version = COALESCE(session_version, 1) + 1, updated_at = ? WHERE user_id = ?',
      )
      .run(now, userId);
    const row = this.conn()
      .prepare('SELECT session_version FROM users WHERE user_id = ?')
      .get(userId) as SqlRow | undefined;
    return Math.max(1, Math.round(toNum(row?.session_version, 1)));
  }

  public async getUserMfaSecret(userId: string): Promise<string | null> {
    const row = this.conn()
      .prepare('SELECT mfa_secret_enc FROM users WHERE user_id = ?')
      .get(userId) as SqlRow | undefined;
    return row ? toNullStr(row.mfa_secret_enc) : null;
  }

  public async getUserMfaState(userId: string): Promise<UserMfaState | null> {
    const row = this.conn()
      .prepare(
        'SELECT mfa_secret_enc, mfa_enabled, mfa_last_used_step, mfa_recovery_codes_json FROM users WHERE user_id = ?',
      )
      .get(userId) as SqlRow | undefined;
    if (!row) return null;
    const rawHashes = parseJson<unknown[]>(row.mfa_recovery_codes_json, []);
    const recoveryCodeHashes = Array.isArray(rawHashes)
      ? rawHashes.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
      : [];
    const lastUsedStep =
      row.mfa_last_used_step === null || row.mfa_last_used_step === undefined
        ? null
        : Math.trunc(toNum(row.mfa_last_used_step));
    return {
      secretEnc: toNullStr(row.mfa_secret_enc),
      enabled: toBool(row.mfa_enabled),
      lastUsedStep,
      recoveryCodeHashes,
    };
  }

  public async updateUserMfa(
    userId: string,
    secretEnc: string | null,
    enabled: boolean,
  ): Promise<void> {
    const now = new Date().toISOString();
    const cleaned = toTrimmedNull(secretEnc);
    if (!cleaned && !enabled) {
      this.conn()
        .prepare(
          `UPDATE users
           SET mfa_secret_enc = NULL, mfa_enabled = 0, mfa_last_used_step = NULL,
               mfa_recovery_codes_json = NULL, updated_at = ?
           WHERE user_id = ?`,
        )
        .run(now, userId);
      return;
    }
    this.conn()
      .prepare(
        'UPDATE users SET mfa_secret_enc = ?, mfa_enabled = ?, updated_at = ? WHERE user_id = ?',
      )
      .run(cleaned, enabled ? 1 : 0, now, userId);
  }

  public async recordUserMfaUsedStep(userId: string, step: number): Promise<boolean> {
    const safeStep = Math.trunc(step);
    const now = new Date().toISOString();
    const result = this.conn()
      .prepare(
        `UPDATE users
         SET mfa_last_used_step = ?, updated_at = ?
         WHERE user_id = ? AND (mfa_last_used_step IS NULL OR mfa_last_used_step < ?)`,
      )
      .run(safeStep, now, userId, safeStep);
    return Number(result.changes) > 0;
  }

  public async setUserMfaRecoveryCodes(userId: string, hashedCodes: string[]): Promise<void> {
    const now = new Date().toISOString();
    const cleaned = hashedCodes.map((h) => h.trim()).filter(Boolean);
    this.conn()
      .prepare('UPDATE users SET mfa_recovery_codes_json = ?, updated_at = ? WHERE user_id = ?')
      .run(cleaned.length > 0 ? JSON.stringify(cleaned) : null, now, userId);
  }

  public async consumeUserMfaRecoveryCode(userId: string, codeHash: string): Promise<boolean> {
    const trimmed = codeHash.trim();
    if (!trimmed) return false;
    return this.withTransaction(async () => {
      const state = await this.getUserMfaState(userId);
      if (!state || state.recoveryCodeHashes.length === 0) {
        return false;
      }
      const targetBuf = Buffer.from(trimmed, 'utf8');
      let matchIdx = -1;
      for (let i = 0; i < state.recoveryCodeHashes.length; i += 1) {
        const candidateBuf = Buffer.from(state.recoveryCodeHashes[i], 'utf8');
        if (
          candidateBuf.length === targetBuf.length &&
          crypto.timingSafeEqual(candidateBuf, targetBuf) &&
          matchIdx === -1
        ) {
          matchIdx = i;
        }
      }
      if (matchIdx < 0) return false;
      const remaining = state.recoveryCodeHashes.filter((_, idx) => idx !== matchIdx);
      await this.setUserMfaRecoveryCodes(userId, remaining);
      return true;
    });
  }

  public async clearUserMfa(userId: string): Promise<void> {
    const now = new Date().toISOString();
    this.conn()
      .prepare(
        `UPDATE users
         SET mfa_secret_enc = NULL, mfa_enabled = 0, mfa_last_used_step = NULL,
             mfa_recovery_codes_json = NULL, updated_at = ?
         WHERE user_id = ?`,
      )
      .run(now, userId);
  }

  public async setUserMustChangePassword(userId: string, flag: boolean): Promise<void> {
    const now = new Date().toISOString();
    this.conn()
      .prepare('UPDATE users SET must_change_password = ?, updated_at = ? WHERE user_id = ?')
      .run(flag ? 1 : 0, now, userId);
  }

  public async listUnlinkedLocalUsersAndDevices(
    sampleLimit = 25,
  ): Promise<UnlinkedLocalUsersAndDevicesSummary> {
    const limit = Math.max(1, Math.min(200, Math.floor(sampleLimit)));
    const unlinkedRows = this.conn()
      .prepare(
        `SELECT u.user_id, u.email, u.display_name, u.role
         FROM users u
         WHERE u.status = 'active'
           AND u.idp_provider IN ('standalone_local', 'self_serve')
           AND NOT EXISTS (
             SELECT 1
             FROM user_identities ui
             WHERE ui.user_id = u.user_id
               AND ui.status = 'active'
               AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
           )
         ORDER BY CASE WHEN u.role = 'org_admin' THEN 0 ELSE 1 END, LOWER(u.email) ASC`,
      )
      .all() as SqlRow[];

    const deviceCountRow = this.conn()
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM enrolled_devices d
         INNER JOIN users u ON u.user_id = d.user_id
         WHERE d.status = 'active'
           AND u.status = 'active'
           AND u.idp_provider IN ('standalone_local', 'self_serve')
           AND NOT EXISTS (
             SELECT 1
             FROM user_identities ui
             WHERE ui.user_id = u.user_id
               AND ui.status = 'active'
               AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
           )`,
      )
      .get() as SqlRow | undefined;

    return {
      unlinkedLocalUsersCount: unlinkedRows.length,
      unlinkedLocalUsersSample: unlinkedRows.slice(0, limit).map((r) => ({
        userId: toStr(r.user_id),
        email: toStr(r.email),
        displayName: toStr(r.display_name),
        role: toStr(r.role) as UserRole,
      })),
      unlinkedLocalDeviceCount: Math.max(0, Math.round(toNum(deviceCountRow?.cnt, 0))),
      unlinkedLocalUserIds: unlinkedRows.map((r) => toStr(r.user_id)),
    };
  }

  public async bumpSessionVersionForUnlinkedLocalUsers(): Promise<number> {
    const now = new Date().toISOString();
    const result = this.conn()
      .prepare(
        `UPDATE users
         SET session_version = COALESCE(session_version, 1) + 1, updated_at = ?
         WHERE idp_provider IN ('standalone_local', 'self_serve')
           AND NOT EXISTS (
             SELECT 1
             FROM user_identities ui
             WHERE ui.user_id = users.user_id
               AND ui.status = 'active'
               AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
           )`,
      )
      .run(now);
    return Number(result.changes);
  }

  public async revokeEnrolledDevicesForUnlinkedLocalUsers(
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<Array<{ deviceId: string; userId: string }>> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const rows = db
        .prepare(
          `SELECT d.device_id, d.user_id
           FROM enrolled_devices d
           INNER JOIN users u ON u.user_id = d.user_id
           WHERE d.status = 'active'
             AND u.idp_provider IN ('standalone_local', 'self_serve')
             AND NOT EXISTS (
               SELECT 1
               FROM user_identities ui
               WHERE ui.user_id = u.user_id
                 AND ui.status = 'active'
                 AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
             )`,
        )
        .all() as SqlRow[];
      if (rows.length === 0) return [];
      const devices = rows.map((r) => ({
        deviceId: toStr(r.device_id),
        userId: toStr(r.user_id),
      }));
      const stmt = db.prepare(
        `UPDATE enrolled_devices
         SET status = 'revoked', revoked_at = ?, revoke_reason = ?
         WHERE device_id = ? AND status = 'active'`,
      );
      for (const dev of devices) {
        stmt.run(revokedAt, reason, dev.deviceId);
      }
      return devices;
    });
  }

  public async isUserUnlinkedLocalOnly(userId: string): Promise<boolean> {
    const row = this.conn()
      .prepare(
        `SELECT 1 AS ok
         FROM users u
         WHERE u.user_id = ?
           AND u.idp_provider IN ('standalone_local', 'self_serve')
           AND NOT EXISTS (
             SELECT 1
             FROM user_identities ui
             WHERE ui.user_id = u.user_id
               AND ui.status = 'active'
               AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
           )
         LIMIT 1`,
      )
      .get(userId) as SqlRow | undefined;
    return Boolean(row);
  }

  public async getExplicitRoleManagementMode(sourceId?: string | null): Promise<boolean> {
    const db = this.conn();
    const cfgRow = db
      .prepare("SELECT explicit_role_management_mode FROM idp_config WHERE id = 'default'")
      .get() as SqlRow | undefined;
    if (cfgRow && toBool(cfgRow.explicit_role_management_mode)) {
      return true;
    }
    const trimmedSourceId = sourceId?.trim();
    if (trimmedSourceId) {
      const srcRow = db
        .prepare('SELECT explicit_role_management_mode FROM idp_sources WHERE source_id = ?')
        .get(trimmedSourceId) as SqlRow | undefined;
      if (srcRow && toBool(srcRow.explicit_role_management_mode)) {
        return true;
      }
    }
    return false;
  }

  public async setExplicitRoleManagementMode(
    mode: IdpRoleManagementMode,
    sourceId?: string | null,
  ): Promise<void> {
    const flag = mode === 'platform_managed' ? 1 : 0;
    const trimmedSourceId = sourceId?.trim();
    const db = this.conn();
    if (trimmedSourceId) {
      db.prepare(
        'UPDATE idp_sources SET explicit_role_management_mode = ? WHERE source_id = ?',
      ).run(flag, trimmedSourceId);
      return;
    }
    await this.getIdpConfig();
    db.prepare("UPDATE idp_config SET explicit_role_management_mode = ? WHERE id = 'default'").run(
      flag,
    );
    if (flag === 0) {
      db.prepare('UPDATE idp_sources SET explicit_role_management_mode = 0').run();
    }
  }

  // -------------------------------------------------------------------------
  // Budget Policies
  // -------------------------------------------------------------------------

  public async listBudgetPolicies(): Promise<BudgetPolicy[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM budget_policies LIMIT ?')
      .all(MAX_REPO_LIST_LIMIT) as SqlRow[];
    return rows.map(mapPolicyRow);
  }

  public async listBudgetPoliciesByScopeIds(
    scopeType: ScopeType,
    scopeIds: readonly string[],
  ): Promise<BudgetPolicy[]> {
    const uniqueIds = Array.from(new Set(scopeIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const results: BudgetPolicy[] = [];
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(
          `SELECT * FROM budget_policies WHERE scope_type = ? AND scope_id IN (${placeholders})`,
        )
        .all(scopeType, ...chunk) as SqlRow[];
      for (const r of rows) {
        results.push(mapPolicyRow(r));
      }
    }
    return results;
  }

  public async getBudgetPolicy(
    scopeType: ScopeType,
    scopeId: string,
  ): Promise<BudgetPolicy | null> {
    const row = this.conn()
      .prepare('SELECT * FROM budget_policies WHERE scope_type = ? AND scope_id = ?')
      .get(scopeType, scopeId) as SqlRow | undefined;
    return row ? mapPolicyRow(row) : null;
  }

  public async upsertBudgetPolicy(
    scopeType: ScopeType,
    scopeId: string,
    input: UpsertBudgetPolicyInput & { policyId?: string },
  ): Promise<BudgetPolicy> {
    const existing = await this.getBudgetPolicy(scopeType, scopeId);
    const now = new Date().toISOString();
    const policyId = existing?.policyId ?? input.policyId ?? crypto.randomUUID();
    const dailyLimit =
      input.dailyUsdLimit !== undefined
        ? input.dailyUsdLimit
        : (existing?.dailyUsdLimit ?? null);
    const alert1 = input.alertPct1 ?? existing?.alertPct1 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct1;
    const alert2 = input.alertPct2 ?? existing?.alertPct2 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct2;
    const downgrade =
      input.downgradePct ?? existing?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;
    const hardStop =
      input.hardStopPct ?? existing?.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct;
    const downgradeMap = input.downgradeMap ?? existing?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP };
    const monthlyUncapped =
      input.monthlyUncapped !== undefined
        ? input.monthlyUncapped
        : Boolean(existing?.monthlyUncapped);
    const activeGrants =
      input.activeTopupGrants !== undefined
        ? input.activeTopupGrants
        : (existing?.activeTopupGrants ?? []);
    const tempTopup = input.tempTopupUsd !== undefined ? input.tempTopupUsd : (existing?.tempTopupUsd ?? 0);
    const tempTopupExp =
      input.tempTopupExpiresAt !== undefined
        ? input.tempTopupExpiresAt
        : (existing?.tempTopupExpiresAt ?? null);
    const resetTz = input.resetTimezone ?? existing?.resetTimezone ?? 'UTC';
    const tpmLimit = input.tpmLimit !== undefined ? input.tpmLimit : (existing?.tpmLimit ?? null);
    const rpmLimit = input.rpmLimit !== undefined ? input.rpmLimit : (existing?.rpmLimit ?? null);
    const maxParallel =
      input.maxParallelRequests !== undefined
        ? input.maxParallelRequests
        : (existing?.maxParallelRequests ?? null);
    const normalizedAllowed =
      input.allowedModelIds !== undefined
        ? normalizeStringList(input.allowedModelIds)
        : (existing?.allowedModelIds ?? null);
    const normalizedAllowedMcpServers =
      input.allowedMcpServers !== undefined
        ? normalizeStringList(input.allowedMcpServers)
        : (existing?.allowedMcpServers ?? null);
    const normalizedBlockedMcpServers =
      input.blockedMcpServers !== undefined
        ? normalizeStringList(input.blockedMcpServers)
        : (existing?.blockedMcpServers ?? null);
    const normalizedBlockedTools =
      input.blockedTools !== undefined
        ? normalizeStringList(input.blockedTools)
        : (existing?.blockedTools ?? null);
    const maxToolSchemaEstTokens =
      input.maxToolSchemaEstTokens !== undefined
        ? input.maxToolSchemaEstTokens
        : (existing?.maxToolSchemaEstTokens ?? null);
    const maxInputTokensPerRequest =
      input.maxInputTokensPerRequest !== undefined
        ? input.maxInputTokensPerRequest
        : (existing?.maxInputTokensPerRequest ?? null);
    const maxCostUsdPerRequest =
      input.maxCostUsdPerRequest !== undefined
        ? input.maxCostUsdPerRequest
        : (existing?.maxCostUsdPerRequest ?? null);
    const enforcementMode: BudgetEnforcementMode =
      input.enforcementMode ?? existing?.enforcementMode ?? 'enforce';
    const defaultMemberDailyUsdLimit =
      input.defaultMemberDailyUsdLimit !== undefined
        ? input.defaultMemberDailyUsdLimit
        : (existing?.defaultMemberDailyUsdLimit ?? null);
    const defaultMemberMonthlyUsdLimit =
      input.defaultMemberMonthlyUsdLimit !== undefined
        ? input.defaultMemberMonthlyUsdLimit
        : (existing?.defaultMemberMonthlyUsdLimit ?? null);
    const defaultMemberMonthlyUncapped =
      input.defaultMemberMonthlyUncapped !== undefined
        ? input.defaultMemberMonthlyUncapped
        : (existing?.defaultMemberMonthlyUncapped ?? null);
    const allowanceSource: AllowanceSource =
      input.allowanceSource ?? existing?.allowanceSource ?? 'inherited';
    const updatedBy = input.updatedBy ?? existing?.updatedBy ?? 'ops-admin';

    this.conn()
      .prepare(
        `INSERT INTO budget_policies (
           policy_id, scope_type, scope_id, monthly_usd_limit, monthly_uncapped, daily_usd_limit,
           alert_pct_1, alert_pct_2, downgrade_pct, hard_stop_pct, downgrade_map_json,
           temp_topup_usd, temp_topup_expires_at, active_topup_grants_json, reset_timezone,
           tpm_limit, rpm_limit, max_parallel_requests, allowed_models_json,
           allowed_mcp_servers_json, blocked_mcp_servers_json, blocked_tools_json,
           max_tool_schema_est_tokens, max_input_tokens_per_request, max_cost_usd_per_request,
           enforcement_mode, default_member_daily_usd_limit, default_member_monthly_usd_limit,
           default_member_monthly_uncapped, allowance_source, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id) DO UPDATE SET
           monthly_usd_limit = excluded.monthly_usd_limit,
           monthly_uncapped = excluded.monthly_uncapped,
           daily_usd_limit = excluded.daily_usd_limit,
           alert_pct_1 = excluded.alert_pct_1,
           alert_pct_2 = excluded.alert_pct_2,
           downgrade_pct = excluded.downgrade_pct,
           hard_stop_pct = excluded.hard_stop_pct,
           downgrade_map_json = excluded.downgrade_map_json,
           temp_topup_usd = excluded.temp_topup_usd,
           temp_topup_expires_at = excluded.temp_topup_expires_at,
           active_topup_grants_json = excluded.active_topup_grants_json,
           reset_timezone = excluded.reset_timezone,
           tpm_limit = excluded.tpm_limit,
           rpm_limit = excluded.rpm_limit,
           max_parallel_requests = excluded.max_parallel_requests,
           allowed_models_json = excluded.allowed_models_json,
           allowed_mcp_servers_json = excluded.allowed_mcp_servers_json,
           blocked_mcp_servers_json = excluded.blocked_mcp_servers_json,
           blocked_tools_json = excluded.blocked_tools_json,
           max_tool_schema_est_tokens = excluded.max_tool_schema_est_tokens,
           max_input_tokens_per_request = excluded.max_input_tokens_per_request,
           max_cost_usd_per_request = excluded.max_cost_usd_per_request,
           enforcement_mode = excluded.enforcement_mode,
           default_member_daily_usd_limit = excluded.default_member_daily_usd_limit,
           default_member_monthly_usd_limit = excluded.default_member_monthly_usd_limit,
           default_member_monthly_uncapped = excluded.default_member_monthly_uncapped,
           allowance_source = excluded.allowance_source,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        policyId,
        scopeType,
        scopeId,
        input.monthlyUsdLimit,
        monthlyUncapped ? 1 : 0,
        dailyLimit,
        alert1,
        alert2,
        downgrade,
        hardStop,
        JSON.stringify(downgradeMap),
        tempTopup,
        tempTopupExp,
        JSON.stringify(activeGrants),
        resetTz,
        tpmLimit,
        rpmLimit,
        maxParallel,
        normalizedAllowed ? JSON.stringify(normalizedAllowed) : null,
        normalizedAllowedMcpServers ? JSON.stringify(normalizedAllowedMcpServers) : null,
        normalizedBlockedMcpServers ? JSON.stringify(normalizedBlockedMcpServers) : null,
        normalizedBlockedTools ? JSON.stringify(normalizedBlockedTools) : null,
        maxToolSchemaEstTokens,
        maxInputTokensPerRequest,
        maxCostUsdPerRequest,
        enforcementMode,
        defaultMemberDailyUsdLimit,
        defaultMemberMonthlyUsdLimit,
        defaultMemberMonthlyUncapped === null ? null : defaultMemberMonthlyUncapped ? 1 : 0,
        allowanceSource,
        updatedBy,
        now,
      );

    return (await this.getBudgetPolicy(scopeType, scopeId))!;
  }

  public async bulkUpdateDefaultAllowances(
    items: readonly BulkDefaultAllowanceUpdateItem[],
    updatedBy: string,
  ): Promise<BudgetPolicy[]> {
    const deduped = new Map<string, BulkDefaultAllowanceUpdateItem>();
    for (const item of items) {
      deduped.set(item.scopeId, item);
    }
    const unique = Array.from(deduped.values());
    if (unique.length === 0) return [];

    const actor = updatedBy || 'ops-admin';
    const now = new Date().toISOString();
    const first = unique[0]!;
    const allUniform = unique.every(
      (item) =>
        item.monthlyUsdLimit === first.monthlyUsdLimit &&
        item.monthlyUncapped === first.monthlyUncapped &&
        item.dailyUsdLimit === first.dailyUsdLimit,
    );

    const run = async (): Promise<BudgetPolicy[]> => {
      const db = this.conn();
      const byScopeId = new Map<string, BudgetPolicy>();
      const chunkSize = 400;

      if (allUniform) {
        for (let i = 0; i < unique.length; i += chunkSize) {
          const chunkIds = unique.slice(i, i + chunkSize).map((item) => item.scopeId);
          const placeholders = chunkIds.map(() => '?').join(', ');
          const rows = db
            .prepare(
              `UPDATE budget_policies
               SET monthly_usd_limit = ?,
                   monthly_uncapped = ?,
                   daily_usd_limit = ?,
                   allowance_source = 'inherited',
                   updated_by = ?,
                   updated_at = ?
               WHERE scope_type = 'user'
                 AND scope_id IN (${placeholders})
               RETURNING *`,
            )
            .all(
              first.monthlyUsdLimit,
              first.monthlyUncapped ? 1 : 0,
              first.dailyUsdLimit,
              actor,
              now,
              ...chunkIds,
            ) as SqlRow[];
          for (const row of rows) {
            const mapped = mapPolicyRow(row);
            byScopeId.set(mapped.scopeId, mapped);
          }
        }
      }

      const remaining = allUniform ? unique.filter((item) => !byScopeId.has(item.scopeId)) : unique;
      if (remaining.length > 0) {
        const defaultDowngradeMapJson = JSON.stringify({ ...DEFAULT_DOWNGRADE_MAP });
        const upsertStmt = db.prepare(
          `INSERT INTO budget_policies (
             policy_id, scope_type, scope_id, monthly_usd_limit, monthly_uncapped, daily_usd_limit,
             alert_pct_1, alert_pct_2, downgrade_pct, hard_stop_pct, downgrade_map_json,
             temp_topup_usd, temp_topup_expires_at, active_topup_grants_json, reset_timezone,
             enforcement_mode, allowance_source, updated_by, updated_at
           ) VALUES (?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, '[]', 'UTC', 'enforce', 'inherited', ?, ?)
           ON CONFLICT(scope_type, scope_id) DO UPDATE SET
             monthly_usd_limit = excluded.monthly_usd_limit,
             monthly_uncapped = excluded.monthly_uncapped,
             daily_usd_limit = excluded.daily_usd_limit,
             allowance_source = 'inherited',
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at
           RETURNING *`,
        );
        for (const item of remaining) {
          const row = upsertStmt.get(
            crypto.randomUUID(),
            item.scopeId,
            item.monthlyUsdLimit,
            item.monthlyUncapped ? 1 : 0,
            item.dailyUsdLimit,
            DEFAULT_BUDGET_THRESHOLDS.alertPct1,
            DEFAULT_BUDGET_THRESHOLDS.alertPct2,
            DEFAULT_BUDGET_THRESHOLDS.downgradePct,
            DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
            defaultDowngradeMapJson,
            actor,
            now,
          ) as SqlRow | undefined;
          if (row) {
            const mapped = mapPolicyRow(row);
            byScopeId.set(mapped.scopeId, mapped);
          }
        }
      }

      return unique
        .map((item) => byScopeId.get(item.scopeId))
        .filter((policy): policy is BudgetPolicy => Boolean(policy));
    };

    return this.txStore.getStore() ? run() : this.withTransaction(run);
  }

  public async bulkUpdateBudgetPolicyThresholds(
    targets: readonly BulkBudgetThresholdTarget[],
    input: BulkBudgetThresholdUpdateInput,
  ): Promise<BudgetPolicy[]> {
    const deduped = new Map<string, BulkBudgetThresholdTarget>();
    for (const target of targets) {
      deduped.set(`${target.scopeType}:${target.scopeId}`, target);
    }
    const unique = Array.from(deduped.values());
    if (unique.length === 0) return [];

    const actor = input.updatedBy || 'ops-admin';
    const now = new Date().toISOString();
    const idsByScope = new Map<ScopeType, string[]>();
    for (const target of unique) {
      const list = idsByScope.get(target.scopeType) ?? [];
      list.push(target.scopeId);
      idsByScope.set(target.scopeType, list);
    }

    const run = async (): Promise<BudgetPolicy[]> => {
      const db = this.conn();
      const byKey = new Map<string, BudgetPolicy>();
      const chunkSize = 400;

      for (const [scopeType, scopeIds] of idsByScope.entries()) {
        for (let i = 0; i < scopeIds.length; i += chunkSize) {
          const chunk = scopeIds.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(', ');
          const rows = db
            .prepare(
              `UPDATE budget_policies
               SET alert_pct_1 = ?,
                   alert_pct_2 = MIN(?, MAX(?, alert_pct_2)),
                   downgrade_pct = ?,
                   hard_stop_pct = ?,
                   updated_by = ?,
                   updated_at = ?
               WHERE scope_type = ?
                 AND scope_id IN (${placeholders})
               RETURNING *`,
            )
            .all(
              input.alertPct1,
              input.downgradePct,
              input.alertPct1,
              input.downgradePct,
              input.hardStopPct,
              actor,
              now,
              scopeType,
              ...chunk,
            ) as SqlRow[];
          for (const row of rows) {
            const mapped = mapPolicyRow(row);
            byKey.set(`${mapped.scopeType}:${mapped.scopeId}`, mapped);
          }
        }
      }

      return unique
        .map((target) => byKey.get(`${target.scopeType}:${target.scopeId}`))
        .filter((policy): policy is BudgetPolicy => Boolean(policy));
    };

    return this.txStore.getStore() ? run() : this.withTransaction(run);
  }

  public async deleteBudgetPolicy(scopeType: ScopeType, scopeId: string): Promise<boolean> {
    const result = this.conn()
      .prepare('DELETE FROM budget_policies WHERE scope_type = ? AND scope_id = ?')
      .run(scopeType, scopeId);
    return Number(result.changes) > 0;
  }

  public async lockBudgetPolicyScope(_scopeType: ScopeType, _scopeId: string): Promise<void> {
    // SQLite `withTransaction` already acquires a BEGIN IMMEDIATE write lock.
  }

  public async lockScopePairForRebalance(
    _scopeA: RebalanceScopeRef,
    _scopeB: RebalanceScopeRef,
  ): Promise<void> {
    // SQLite `withTransaction` already acquires a BEGIN IMMEDIATE write lock.
  }

  public async isUserMemberOfTeam(
    userId: string,
    teamId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const cleanUserId = userId.trim();
    const cleanTeamId = teamId.trim();
    if (!cleanUserId || !cleanTeamId) return false;
    const teamRow = this.conn()
      .prepare('SELECT active, expires_at FROM teams WHERE team_id = ?')
      .get(cleanTeamId) as SqlRow | undefined;
    if (!teamRow || !toBool(teamRow.active) || isTeamCohortExpired(toNullStr(teamRow.expires_at), now.getTime())) {
      return false;
    }
    const primary = this.conn()
      .prepare('SELECT 1 AS ok FROM users WHERE user_id = ? AND team_id = ?')
      .get(cleanUserId, cleanTeamId);
    if (primary) return true;
    const secondary = this.conn()
      .prepare('SELECT 1 AS ok FROM user_team_memberships WHERE user_id = ? AND team_id = ?')
      .get(cleanUserId, cleanTeamId);
    return Boolean(secondary);
  }

  public async applyTopUpToPolicy(
    scopeType: ScopeType,
    scopeId: string,
    amountUsd: number,
    expiresAt: string,
    updatedBy: string,
    requestId?: string,
    targetPeriod?: TopUpTargetPeriod | null,
  ): Promise<BudgetPolicy | null> {
    return this.withTransaction(async () => {
      const existing = await this.getBudgetPolicy(scopeType, scopeId);
      if (!existing) return null;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // Build independent per-grant ledger: preserve existing unexpired grants (or seed from legacy pair)
      const priorGrants: Array<TopUpGrant & { grantedAt?: string }> =
        Array.isArray(existing.activeTopupGrants) && existing.activeTopupGrants.length > 0
          ? existing.activeTopupGrants.filter((g) => {
              if (!g || g.amountUsd <= 0) return false;
              const expMs = Date.parse(g.expiresAt);
              return Number.isNaN(expMs) || expMs > nowMs;
            })
          : computeActiveTopupUsd(existing) > 0 && existing.tempTopupExpiresAt
            ? [
                {
                  amountUsd: computeActiveTopupUsd(existing),
                  expiresAt: existing.tempTopupExpiresAt,
                  grantedAt: existing.updatedAt,
                },
              ]
            : [];

      const normalizedTargetPeriod: TopUpTargetPeriod | null =
        targetPeriod === 'daily' || targetPeriod === 'monthly' ? targetPeriod : null;
      const nextGrants: Array<TopUpGrant & { grantedAt?: string }> = [
        ...priorGrants,
        {
          ...(requestId ? { requestId } : {}),
          amountUsd: Number(amountUsd.toFixed(4)),
          expiresAt,
          targetPeriod: normalizedTargetPeriod,
          grantedAt: nowIso,
        },
      ];
      const nextTopup = Number(
        nextGrants.reduce((sum, g) => sum + g.amountUsd, 0).toFixed(4),
      );
      const nextExpiry = nextGrants.reduce(
        (maxIso, g) => (Date.parse(g.expiresAt) > Date.parse(maxIso) ? g.expiresAt : maxIso),
        expiresAt,
      );

      return this.upsertBudgetPolicy(scopeType, scopeId, {
        monthlyUsdLimit: existing.monthlyUsdLimit,
        monthlyUncapped: existing.monthlyUncapped,
        dailyUsdLimit: existing.dailyUsdLimit,
        alertPct1: existing.alertPct1,
        alertPct2: existing.alertPct2,
        downgradePct: existing.downgradePct,
        hardStopPct: existing.hardStopPct,
        downgradeMap: existing.downgradeMap,
        tempTopupUsd: nextTopup,
        tempTopupExpiresAt: nextExpiry,
        activeTopupGrants: nextGrants,
        resetTimezone: existing.resetTimezone,
        updatedBy,
      });
    });
  }

  // -------------------------------------------------------------------------
  // Model Catalog
  // -------------------------------------------------------------------------

  public async listModels(): Promise<ModelCatalogEntry[]> {
    const rows = this.conn()
      .prepare(
        `SELECT mc.*, pc.name AS credential_name
         FROM model_catalog mc
         LEFT JOIN provider_credentials pc ON pc.credential_id = mc.credential_id
         ORDER BY mc.provider ASC, mc.input_usd_per_1m ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapModelRow);
  }

  public async listModelsByCredential(credentialId: string): Promise<ModelCatalogEntry[]> {
    const rows = this.conn()
      .prepare(
        `SELECT mc.*, pc.name AS credential_name
         FROM model_catalog mc
         LEFT JOIN provider_credentials pc ON pc.credential_id = mc.credential_id
         WHERE mc.credential_id = ?
         ORDER BY mc.provider ASC, mc.model_id ASC`,
      )
      .all(credentialId) as SqlRow[];
    return rows.map(mapModelRow);
  }

  public async getModel(modelId: string): Promise<ModelCatalogEntry | null> {
    const row = this.conn()
      .prepare(
        `SELECT mc.*, pc.name AS credential_name
         FROM model_catalog mc
         LEFT JOIN provider_credentials pc ON pc.credential_id = mc.credential_id
         WHERE mc.model_id = ?`,
      )
      .get(modelId) as SqlRow | undefined;
    return row ? mapModelRow(row) : null;
  }

  public async createModel(input: CreateModelCatalogInput): Promise<ModelCatalogEntry> {
    const now = new Date().toISOString();
    const pilotTeamIds = Array.from(
      new Set((input.pilotTeamIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    const fallbackModelIds = normalizeStringList(input.fallbackModelIds);
    const effortLevelsJson = serializeEffortLevelsColumn(input.effortLevels);
    const limits = resolveModelLimits(input.modelId, input);
    const extraHeaders = normalizeExtraHeadersRecord(input.extraHeaders);
    this.conn()
      .prepare(
        `INSERT INTO model_catalog (
           model_id, display_name, provider, publisher_id, tier, enabled,
           input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m,
           thinking_output_usd_per_1m, long_context_threshold, long_context_multiplier,
           downgrade_target_model_id, fallback_model_ids_json, effort_levels_json,
           deployment_backend, wire_protocol, upstream_model_id,
           vertex_project, vertex_location, vertex_endpoint_id,
           api_base, api_version, aws_region,
           extra_headers_json, auth_header_name, auth_header_prefix, allow_keyless_auth,
           credential_id, litellm_model_id,
           lifecycle_status, egress_boundary, billing_reconciliation,
           pilot_team_ids_json, deprecation_notice, replacement_model_id,
           compliance_approved_by, compliance_approved_at,
           last_live_test_at, last_live_test_status, last_live_test_latency_ms,
           last_live_test_error, last_live_test_remediation,
           context_window_tokens, max_output_tokens, supports_images,
           cache_write_usd_per_1m, cache_write_effective_at,
           updated_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?,
           ?, ?, ?,
           ?, ?,
           ?, ?, ?,
           ?, ?,
           ?
         )`,
      )
      .run(
        input.modelId,
        input.displayName,
        input.provider,
        toTrimmedNull(input.publisherId),
        input.tier,
        (input.enabled ?? true) ? 1 : 0,
        input.inputUsdPer1m,
        input.outputUsdPer1m,
        input.cachedInputUsdPer1m ?? 0,
        input.thinkingOutputUsdPer1m ?? input.outputUsdPer1m,
        input.longContextThreshold ?? 200_000,
        input.longContextMultiplier ?? 1.0,
        toTrimmedNull(input.downgradeTargetModelId),
        fallbackModelIds ? JSON.stringify(fallbackModelIds) : null,
        effortLevelsJson,
        input.deploymentBackend ?? 'vertex_model_garden_maas',
        input.wireProtocol ?? defaultWireProtocolForProvider(input.provider),
        toTrimmedNull(input.upstreamModelId),
        toTrimmedNull(input.vertexProject),
        toTrimmedNull(input.vertexLocation),
        toTrimmedNull(input.vertexEndpointId),
        toTrimmedNull(input.apiBase),
        toTrimmedNull(input.apiVersion),
        toTrimmedNull(input.awsRegion),
        extraHeaders ? JSON.stringify(extraHeaders) : null,
        toTrimmedNull(input.authHeaderName),
        input.authHeaderPrefix !== undefined ? input.authHeaderPrefix : null,
        input.allowKeylessAuth ? 1 : 0,
        toTrimmedNull(input.credentialId),
        toTrimmedNull(input.litellmModelId),
        input.lifecycleStatus ?? 'active',
        input.egressBoundary ?? 'in_perimeter_gcp',
        input.billingReconciliation ?? 'gcp_billing_export',
        JSON.stringify(pilotTeamIds),
        toTrimmedNull(input.deprecationNotice),
        toTrimmedNull(input.replacementModelId),
        toTrimmedNull(input.complianceApprovedBy),
        toTrimmedNull(input.complianceApprovedAt),
        toTrimmedNull(input.lastLiveTestAt),
        input.lastLiveTestStatus ?? null,
        input.lastLiveTestLatencyMs ?? null,
        toTrimmedNull(input.lastLiveTestError),
        toTrimmedNull(input.lastLiveTestRemediation),
        limits.contextWindowTokens,
        limits.maxOutputTokens,
        limits.supportsImages === null ? null : limits.supportsImages ? 1 : 0,
        input.cacheWriteUsdPer1m ?? null,
        toTrimmedNull(input.cacheWriteEffectiveAt),
        now,
      );
    return (await this.getModel(input.modelId))!;
  }

  public async updateModel(
    modelId: string,
    input: UpdateModelCatalogInput,
  ): Promise<ModelCatalogEntry | null> {
    const existing = await this.getModel(modelId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextPilotTeamIds =
      input.pilotTeamIds !== undefined
        ? Array.from(new Set(input.pilotTeamIds.map((id) => id.trim()).filter(Boolean)))
        : (existing.pilotTeamIds ?? []);
    const nextFallbackModelIds =
      input.fallbackModelIds !== undefined
        ? normalizeStringList(input.fallbackModelIds)
        : (existing.fallbackModelIds ?? null);
    const nextEffortLevels =
      input.effortLevels !== undefined
        ? normalizeEffortLevels(input.effortLevels)
        : (existing.effortLevels ?? null);
    const nextLimits = resolveModelLimits(modelId, input, existing);
    const nextExtraHeaders =
      input.extraHeaders !== undefined
        ? normalizeExtraHeadersRecord(input.extraHeaders)
        : (existing.extraHeaders ?? null);
    this.conn()
      .prepare(
        `UPDATE model_catalog
         SET display_name = ?, provider = ?, publisher_id = ?, tier = ?, enabled = ?,
             input_usd_per_1m = ?, output_usd_per_1m = ?, cached_input_usd_per_1m = ?,
             thinking_output_usd_per_1m = ?, long_context_threshold = ?,
             long_context_multiplier = ?, downgrade_target_model_id = ?, fallback_model_ids_json = ?,
             effort_levels_json = ?,
             deployment_backend = ?, wire_protocol = ?, upstream_model_id = ?,
             vertex_project = ?, vertex_location = ?, vertex_endpoint_id = ?,
             api_base = ?, api_version = ?, aws_region = ?,
             extra_headers_json = ?, auth_header_name = ?, auth_header_prefix = ?, allow_keyless_auth = ?,
             credential_id = ?, litellm_model_id = ?,
             lifecycle_status = ?, egress_boundary = ?, billing_reconciliation = ?,
             pilot_team_ids_json = ?, deprecation_notice = ?, replacement_model_id = ?,
             compliance_approved_by = ?, compliance_approved_at = ?,
             last_live_test_at = ?, last_live_test_status = ?, last_live_test_latency_ms = ?,
             last_live_test_error = ?, last_live_test_remediation = ?,
             context_window_tokens = ?, max_output_tokens = ?, supports_images = ?,
             cache_write_usd_per_1m = ?, cache_write_effective_at = ?,
             updated_at = ?
         WHERE model_id = ?`,
      )
      .run(
        input.displayName ?? existing.displayName,
        input.provider ?? existing.provider,
        input.publisherId !== undefined
          ? toTrimmedNull(input.publisherId)
          : (existing.publisherId ?? null),
        input.tier ?? existing.tier,
        (input.enabled ?? existing.enabled) ? 1 : 0,
        input.inputUsdPer1m ?? existing.inputUsdPer1m,
        input.outputUsdPer1m ?? existing.outputUsdPer1m,
        input.cachedInputUsdPer1m ?? existing.cachedInputUsdPer1m,
        input.thinkingOutputUsdPer1m ?? existing.thinkingOutputUsdPer1m,
        input.longContextThreshold ?? existing.longContextThreshold,
        input.longContextMultiplier ?? existing.longContextMultiplier,
        input.downgradeTargetModelId !== undefined
          ? toTrimmedNull(input.downgradeTargetModelId)
          : existing.downgradeTargetModelId,
        nextFallbackModelIds ? JSON.stringify(nextFallbackModelIds) : null,
        serializeEffortLevelsColumn(nextEffortLevels),
        input.deploymentBackend ?? existing.deploymentBackend ?? 'vertex_model_garden_maas',
        input.wireProtocol ?? existing.wireProtocol ?? 'genai',
        input.upstreamModelId !== undefined
          ? toTrimmedNull(input.upstreamModelId)
          : (existing.upstreamModelId ?? null),
        input.vertexProject !== undefined
          ? toTrimmedNull(input.vertexProject)
          : (existing.vertexProject ?? null),
        input.vertexLocation !== undefined
          ? toTrimmedNull(input.vertexLocation)
          : (existing.vertexLocation ?? null),
        input.vertexEndpointId !== undefined
          ? toTrimmedNull(input.vertexEndpointId)
          : (existing.vertexEndpointId ?? null),
        input.apiBase !== undefined
          ? toTrimmedNull(input.apiBase)
          : (existing.apiBase ?? null),
        input.apiVersion !== undefined
          ? toTrimmedNull(input.apiVersion)
          : (existing.apiVersion ?? null),
        input.awsRegion !== undefined
          ? toTrimmedNull(input.awsRegion)
          : (existing.awsRegion ?? null),
        nextExtraHeaders ? JSON.stringify(nextExtraHeaders) : null,
        input.authHeaderName !== undefined
          ? toTrimmedNull(input.authHeaderName)
          : (existing.authHeaderName ?? null),
        input.authHeaderPrefix !== undefined
          ? input.authHeaderPrefix
          : (existing.authHeaderPrefix ?? null),
        (input.allowKeylessAuth !== undefined
          ? input.allowKeylessAuth
          : Boolean(existing.allowKeylessAuth))
          ? 1
          : 0,
        input.credentialId !== undefined
          ? toTrimmedNull(input.credentialId)
          : (existing.credentialId ?? null),
        input.litellmModelId !== undefined
          ? toTrimmedNull(input.litellmModelId)
          : (existing.litellmModelId ?? null),
        input.lifecycleStatus ?? existing.lifecycleStatus ?? 'active',
        input.egressBoundary ?? existing.egressBoundary ?? 'in_perimeter_gcp',
        input.billingReconciliation ?? existing.billingReconciliation ?? 'gcp_billing_export',
        JSON.stringify(nextPilotTeamIds),
        input.deprecationNotice !== undefined
          ? toTrimmedNull(input.deprecationNotice)
          : (existing.deprecationNotice ?? null),
        input.replacementModelId !== undefined
          ? toTrimmedNull(input.replacementModelId)
          : (existing.replacementModelId ?? null),
        input.complianceApprovedBy !== undefined
          ? toTrimmedNull(input.complianceApprovedBy)
          : (existing.complianceApprovedBy ?? null),
        input.complianceApprovedAt !== undefined
          ? toTrimmedNull(input.complianceApprovedAt)
          : (existing.complianceApprovedAt ?? null),
        input.lastLiveTestAt !== undefined
          ? toTrimmedNull(input.lastLiveTestAt)
          : (existing.lastLiveTestAt ?? null),
        input.lastLiveTestStatus !== undefined
          ? input.lastLiveTestStatus
          : (existing.lastLiveTestStatus ?? null),
        input.lastLiveTestLatencyMs !== undefined
          ? input.lastLiveTestLatencyMs
          : (existing.lastLiveTestLatencyMs ?? null),
        input.lastLiveTestError !== undefined
          ? toTrimmedNull(input.lastLiveTestError)
          : (existing.lastLiveTestError ?? null),
        input.lastLiveTestRemediation !== undefined
          ? toTrimmedNull(input.lastLiveTestRemediation)
          : (existing.lastLiveTestRemediation ?? null),
        nextLimits.contextWindowTokens,
        nextLimits.maxOutputTokens,
        nextLimits.supportsImages === null ? null : nextLimits.supportsImages ? 1 : 0,
        input.cacheWriteUsdPer1m !== undefined
          ? input.cacheWriteUsdPer1m
          : (existing.cacheWriteUsdPer1m ?? null),
        input.cacheWriteEffectiveAt !== undefined
          ? toTrimmedNull(input.cacheWriteEffectiveAt)
          : (existing.cacheWriteEffectiveAt ?? null),
        now,
        modelId,
      );
    return this.getModel(modelId);
  }

  public async deleteModel(modelId: string): Promise<boolean> {
    const result = this.conn()
      .prepare('DELETE FROM model_catalog WHERE model_id = ?')
      .run(modelId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Provider Credentials (Metadata Only — Never Stores Plaintext API Keys)
  // -------------------------------------------------------------------------

  public async listProviderCredentials(): Promise<ProviderCredential[]> {
    const rows = this.conn()
      .prepare(
        `SELECT pc.*, COALESCE(mc.cnt, 0) AS bound_model_count
         FROM provider_credentials pc
         LEFT JOIN (
           SELECT credential_id, COUNT(*) AS cnt
           FROM model_catalog
           WHERE credential_id IS NOT NULL
           GROUP BY credential_id
         ) mc ON mc.credential_id = pc.credential_id
         ORDER BY pc.provider ASC, pc.name ASC, pc.created_at ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapProviderCredentialRow);
  }

  public async getProviderCredential(credentialId: string): Promise<ProviderCredential | null> {
    const row = this.conn()
      .prepare(
        `SELECT pc.*,
                (SELECT COUNT(*) FROM model_catalog mc WHERE mc.credential_id = pc.credential_id) AS bound_model_count
         FROM provider_credentials pc
         WHERE pc.credential_id = ?`,
      )
      .get(credentialId) as SqlRow | undefined;
    return row ? mapProviderCredentialRow(row) : null;
  }

  public async createProviderCredential(
    input: CreateProviderCredentialRecordInput,
  ): Promise<ProviderCredential> {
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const credentialId = input.credentialId?.trim() || slugify('cred', input.name);
    this.conn()
      .prepare(
        `INSERT INTO provider_credentials (
           credential_id, name, provider, storage_mode,
           secret_manager_ref, masked_key_preview, key_fingerprint_sha256,
           litellm_credential_name, api_base, api_version,
           status, last_tested_at, last_test_status, last_test_message,
           rotated_at, expires_at, created_by, created_at, updated_at
         ) VALUES (
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?
         )`,
      )
      .run(
        credentialId,
        input.name.trim(),
        input.provider,
        input.storageMode,
        toTrimmedNull(input.secretManagerRef),
        toTrimmedNull(input.maskedKeyPreview),
        toTrimmedNull(input.keyFingerprintSha256),
        toTrimmedNull(input.litellmCredentialName),
        toTrimmedNull(input.apiBase),
        toTrimmedNull(input.apiVersion),
        input.status ?? 'unverified',
        toTrimmedNull(input.lastTestedAt),
        input.lastTestStatus ?? null,
        toTrimmedNull(input.lastTestMessage),
        toTrimmedNull(input.rotatedAt),
        toTrimmedNull(input.expiresAt),
        toTrimmedNull(input.createdBy),
        createdAt,
        createdAt,
      );
    return (await this.getProviderCredential(credentialId))!;
  }

  public async updateProviderCredential(
    credentialId: string,
    patch: UpdateProviderCredentialRecordInput,
  ): Promise<ProviderCredential | null> {
    const existing = await this.getProviderCredential(credentialId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.conn()
      .prepare(
        `UPDATE provider_credentials
         SET name = ?, provider = ?, storage_mode = ?,
             secret_manager_ref = ?, masked_key_preview = ?, key_fingerprint_sha256 = ?,
             litellm_credential_name = ?, api_base = ?, api_version = ?,
             status = ?, last_tested_at = ?, last_test_status = ?, last_test_message = ?,
             rotated_at = ?, expires_at = ?, updated_at = ?
         WHERE credential_id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.provider ?? existing.provider,
        patch.storageMode ?? existing.storageMode,
        patch.secretManagerRef !== undefined
          ? toTrimmedNull(patch.secretManagerRef)
          : existing.secretManagerRef,
        patch.maskedKeyPreview !== undefined
          ? toTrimmedNull(patch.maskedKeyPreview)
          : existing.maskedKeyPreview,
        patch.keyFingerprintSha256 !== undefined
          ? toTrimmedNull(patch.keyFingerprintSha256)
          : existing.keyFingerprintSha256,
        patch.litellmCredentialName !== undefined
          ? toTrimmedNull(patch.litellmCredentialName)
          : existing.litellmCredentialName,
        patch.apiBase !== undefined ? toTrimmedNull(patch.apiBase) : existing.apiBase,
        patch.apiVersion !== undefined ? toTrimmedNull(patch.apiVersion) : existing.apiVersion,
        patch.status ?? existing.status,
        patch.lastTestedAt !== undefined
          ? toTrimmedNull(patch.lastTestedAt)
          : existing.lastTestedAt,
        patch.lastTestStatus !== undefined ? patch.lastTestStatus : existing.lastTestStatus,
        patch.lastTestMessage !== undefined
          ? toTrimmedNull(patch.lastTestMessage)
          : existing.lastTestMessage,
        patch.rotatedAt !== undefined ? toTrimmedNull(patch.rotatedAt) : existing.rotatedAt,
        patch.expiresAt !== undefined ? toTrimmedNull(patch.expiresAt) : existing.expiresAt,
        now,
        credentialId,
      );
    return this.getProviderCredential(credentialId);
  }

  public async deleteProviderCredential(credentialId: string): Promise<boolean> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const boundRows = db
        .prepare('SELECT model_id FROM model_catalog WHERE credential_id = ? ORDER BY model_id ASC')
        .all(credentialId) as SqlRow[];
      if (boundRows.length > 0) {
        throw new CredentialInUseError(
          credentialId,
          boundRows.map((r) => toStr(r.model_id)),
        );
      }
      const result = db
        .prepare('DELETE FROM provider_credentials WHERE credential_id = ?')
        .run(credentialId);
      return Number(result.changes) > 0;
    });
  }

  // -------------------------------------------------------------------------
  // Ops Settings
  // -------------------------------------------------------------------------

  public async hasOpsSettings(): Promise<boolean> {
    const row = this.conn()
      .prepare("SELECT 1 AS ok FROM ops_settings WHERE id = 'default'")
      .get() as SqlRow | undefined;
    return Boolean(row);
  }

  public async getOpsSettings(): Promise<OpsSettings> {
    const row = this.conn()
      .prepare("SELECT * FROM ops_settings WHERE id = 'default'")
      .get() as SqlRow | undefined;
    if (row) return mapOpsRow(row);
    return this.upsertOpsSettings({});
  }

  public async getRawLaptopSafetyPolicyJson(): Promise<string | null> {
    const row = this.conn()
      .prepare("SELECT laptop_safety_policy_json FROM ops_settings WHERE id = 'default'")
      .get() as SqlRow | undefined;
    if (
      !row ||
      row.laptop_safety_policy_json === null ||
      row.laptop_safety_policy_json === undefined
    ) {
      return null;
    }
    return String(row.laptop_safety_policy_json);
  }

  public async getPendingDeveloperDefault(): Promise<PendingDeveloperAllowanceDefault | null> {
    const row = this.conn()
      .prepare(
        `SELECT pending_default_daily_usd_limit,
                pending_default_monthly_usd_limit,
                pending_default_monthly_uncapped,
                pending_default_reset_custom,
                pending_default_effective_date,
                pending_default_updated_by,
                pending_default_set_at
         FROM ops_settings
         WHERE id = 'default'`,
      )
      .get() as SqlRow | undefined;
    const effectiveDate = toNullStr(row?.pending_default_effective_date);
    if (!row || !effectiveDate) return null;
    return {
      dailyUsdLimit:
        row.pending_default_daily_usd_limit === null ||
        row.pending_default_daily_usd_limit === undefined
          ? null
          : toNum(row.pending_default_daily_usd_limit),
      monthlyUsdLimit: toNum(row.pending_default_monthly_usd_limit, 0),
      monthlyUncapped: Boolean(row.pending_default_monthly_uncapped),
      resetCustomOverrides: Boolean(row.pending_default_reset_custom),
      effectiveDate,
      updatedBy: toNullStr(row.pending_default_updated_by),
      setAt: toNullStr(row.pending_default_set_at) ?? new Date().toISOString(),
    };
  }

  public async setPendingDeveloperDefault(pending: PendingDeveloperAllowanceDefault): Promise<void> {
    if (!(await this.hasOpsSettings())) {
      await this.upsertOpsSettings({});
    }
    this.conn()
      .prepare(
        `UPDATE ops_settings
         SET pending_default_daily_usd_limit = ?,
             pending_default_monthly_usd_limit = ?,
             pending_default_monthly_uncapped = ?,
             pending_default_reset_custom = ?,
             pending_default_effective_date = ?,
             pending_default_updated_by = ?,
             pending_default_set_at = ?
         WHERE id = 'default'`,
      )
      .run(
        pending.dailyUsdLimit,
        pending.monthlyUsdLimit,
        pending.monthlyUncapped ? 1 : 0,
        pending.resetCustomOverrides ? 1 : 0,
        pending.effectiveDate,
        pending.updatedBy,
        pending.setAt,
      );
  }

  public async clearPendingDeveloperDefault(): Promise<void> {
    if (!(await this.hasOpsSettings())) return;
    this.conn()
      .prepare(
        `UPDATE ops_settings
         SET pending_default_daily_usd_limit = NULL,
             pending_default_monthly_usd_limit = NULL,
             pending_default_monthly_uncapped = NULL,
             pending_default_reset_custom = NULL,
             pending_default_effective_date = NULL,
             pending_default_updated_by = NULL,
             pending_default_set_at = NULL
         WHERE id = 'default'`,
      )
      .run();
  }

  public async getLastDeveloperDefaultUndo(): Promise<string | null> {
    const row = this.conn()
      .prepare("SELECT last_default_change_undo_json FROM ops_settings WHERE id = 'default'")
      .get() as SqlRow | undefined;
    return toNullStr(row?.last_default_change_undo_json);
  }

  public async setLastDeveloperDefaultUndo(undoJson: string | null): Promise<void> {
    if (!(await this.hasOpsSettings())) {
      if (undoJson === null) return;
      await this.upsertOpsSettings({});
    }
    this.conn()
      .prepare("UPDATE ops_settings SET last_default_change_undo_json = ? WHERE id = 'default'")
      .run(undoJson);
  }

  public async claimLastDeveloperDefaultUndo(expectedUndoJson: string): Promise<boolean> {
    const info = this.conn()
      .prepare(
        "UPDATE ops_settings SET last_default_change_undo_json = NULL WHERE id = 'default' AND last_default_change_undo_json = ?",
      )
      .run(expectedUndoJson);
    return Number(info.changes ?? 0) > 0;
  }

  public async upsertOpsSettings(input: UpdateOpsSettingsInput): Promise<OpsSettings> {
    const row = this.conn()
      .prepare("SELECT * FROM ops_settings WHERE id = 'default'")
      .get() as SqlRow | undefined;
    const now = new Date().toISOString();
    const current = row ? mapOpsRow(row) : makeDefaultOpsSettings(now);
    const resolvedLaptopSafety = resolveLaptopSafetyPolicyUpdate(
      input.laptopSafetyPolicy,
      current.laptopSafetyPolicy,
      row?.laptop_safety_policy_json,
    );

    const next: OpsSettings = {
      modelArmorMode: input.modelArmorMode ?? current.modelArmorMode,
      modelArmorTemplateId: input.modelArmorTemplateId ?? current.modelArmorTemplateId,
      modelArmorToolResultPiAction:
        input.modelArmorToolResultPiAction !== undefined
          ? toModelArmorToolResultPiAction(input.modelArmorToolResultPiAction)
          : (current.modelArmorToolResultPiAction ?? 'leave_out'),
      failClosedOnRedisError: input.failClosedOnRedisError ?? current.failClosedOnRedisError,
      slackWebhookUrl:
        input.slackWebhookUrl !== undefined ? input.slackWebhookUrl : current.slackWebhookUrl,
      teamsWebhookUrl:
        input.teamsWebhookUrl !== undefined ? input.teamsWebhookUrl : current.teamsWebhookUrl,
      alertEmailRecipients: input.alertEmailRecipients ?? current.alertEmailRecipients,
      defaultResetTimezone: input.defaultResetTimezone ?? current.defaultResetTimezone,
      gatewayPublicHost: input.gatewayPublicHost ?? current.gatewayPublicHost,
      controlPlaneHost: input.controlPlaneHost ?? current.controlPlaneHost,
      promptAuditRetentionDays:
        input.promptAuditRetentionDays ?? current.promptAuditRetentionDays,
      autoDowngradeEnabled: input.autoDowngradeEnabled ?? current.autoDowngradeEnabled,
      defaultDowngradeModelId:
        input.defaultDowngradeModelId !== undefined
          ? toTrimmedNull(input.defaultDowngradeModelId)
          : (current.defaultDowngradeModelId ?? null),
      defaultFallbackModelIds:
        input.defaultFallbackModelIds !== undefined
          ? Array.from(
              new Set(
                input.defaultFallbackModelIds
                  .map((id) => id.trim().toLowerCase())
                  .filter(Boolean),
              ),
            )
          : (current.defaultFallbackModelIds ?? []),
      allowPhase1StaticKeys: input.allowPhase1StaticKeys ?? current.allowPhase1StaticKeys,
      allowManagedVaultApiKeys:
        input.allowManagedVaultApiKeys ?? current.allowManagedVaultApiKeys ?? true,
      allowPrivateVpcEndpoints:
        input.allowPrivateVpcEndpoints ?? current.allowPrivateVpcEndpoints ?? false,
      allowedPrivateEndpointHosts:
        input.allowedPrivateEndpointHosts !== undefined
          ? input.allowedPrivateEndpointHosts
          : (current.allowedPrivateEndpointHosts ?? []),
      defaultUserMonthlyUsdLimit:
        input.defaultUserMonthlyUsdLimit !== undefined
          ? input.defaultUserMonthlyUsdLimit
          : (current.defaultUserMonthlyUsdLimit ?? DEFAULT_USER_MONTHLY_USD_FALLBACK),
      defaultUserDailyUsdLimit:
        input.defaultUserDailyUsdLimit !== undefined
          ? input.defaultUserDailyUsdLimit
          : (current.defaultUserDailyUsdLimit !== undefined
              ? current.defaultUserDailyUsdLimit
              : DEFAULT_USER_DAILY_USD_FALLBACK),
      seatBenchmarkUsdPerUser:
        input.seatBenchmarkUsdPerUser !== undefined
          ? input.seatBenchmarkUsdPerUser
          : (current.seatBenchmarkUsdPerUser ?? 30),
      seatPriceConfirmed: input.seatPriceConfirmed ?? current.seatPriceConfirmed ?? false,
      cacheTargetPct:
        input.cacheTargetPct !== undefined
          ? input.cacheTargetPct
          : (current.cacheTargetPct ?? 70),
      runawayHourlyUsdThreshold:
        input.runawayHourlyUsdThreshold !== undefined
          ? input.runawayHourlyUsdThreshold
          : (current.runawayHourlyUsdThreshold ?? 15),
      runawayHourlyReqThreshold:
        input.runawayHourlyReqThreshold !== undefined
          ? input.runawayHourlyReqThreshold
          : (current.runawayHourlyReqThreshold ?? 30),
      bqBillingExportTable:
        input.bqBillingExportTable !== undefined
          ? input.bqBillingExportTable
          : current.bqBillingExportTable,
      bqAgyVertexDirectTable:
        input.bqAgyVertexDirectTable !== undefined
          ? input.bqAgyVertexDirectTable
          : (current.bqAgyVertexDirectTable ?? null),
      bqAgyVertexAuditTable:
        input.bqAgyVertexAuditTable !== undefined
          ? input.bqAgyVertexAuditTable
          : (current.bqAgyVertexAuditTable ?? null),
      deploymentProfile:
        input.deploymentProfile ?? current.deploymentProfile ?? 'enterprise',
      zeroExposureBrokerEnabled:
        input.zeroExposureBrokerEnabled ?? current.zeroExposureBrokerEnabled ?? true,
      brokerAccessTokenTtlSeconds:
        input.brokerAccessTokenTtlSeconds ?? current.brokerAccessTokenTtlSeconds ?? 900,
      brokerRefreshTokenTtlDays:
        input.brokerRefreshTokenTtlDays ?? current.brokerRefreshTokenTtlDays ?? 14,
      maxDevicesPerUser:
        input.maxDevicesPerUser ?? current.maxDevicesPerUser ?? 2,
      enforceAntigravityClientOnly:
        input.enforceAntigravityClientOnly ?? current.enforceAntigravityClientOnly ?? false,
      requireCitizenIdDedup:
        input.requireCitizenIdDedup ?? current.requireCitizenIdDedup ?? false,
      distIdeExtensionEnabled:
        input.distIdeExtensionEnabled ?? current.distIdeExtensionEnabled ?? true,
      distDesktopInstallerEnabled:
        input.distDesktopInstallerEnabled ?? current.distDesktopInstallerEnabled ?? false,
      distMdmKitsEnabled:
        input.distMdmKitsEnabled ?? current.distMdmKitsEnabled ?? true,
      distBrowserWorkspaceEnabled:
        input.distBrowserWorkspaceEnabled ?? current.distBrowserWorkspaceEnabled ?? false,
      distTerminalAgentEnabled:
        input.distTerminalAgentEnabled ?? current.distTerminalAgentEnabled ?? false,
      allowPipeToShellInstallers:
        input.deploymentProfile === 'government_citizen' &&
        input.allowPipeToShellInstallers !== true
          ? false
          : (input.allowPipeToShellInstallers ?? current.allowPipeToShellInstallers ?? false),
      primaryDistributionChannel:
        input.primaryDistributionChannel ?? current.primaryDistributionChannel ?? 'ide_extension',
      extensionPublisherId:
        input.extensionPublisherId ?? current.extensionPublisherId ?? 'antigravity-gateway.agy-connect',
      extensionMarketplaceUrl:
        input.extensionMarketplaceUrl !== undefined
          ? input.extensionMarketplaceUrl
          : (current.extensionMarketplaceUrl ?? null),
      officialDownloadDomain:
        input.officialDownloadDomain !== undefined
          ? input.officialDownloadDomain
          : (current.officialDownloadDomain ?? null),
      hostedCloudIdeUrl:
        input.hostedCloudIdeUrl !== undefined
          ? input.hostedCloudIdeUrl
          : (current.hostedCloudIdeUrl ?? null),
      displayCurrency: input.displayCurrency ?? current.displayCurrency ?? 'USD',
      exchangeRateToUsd:
        input.exchangeRateToUsd !== undefined && input.exchangeRateToUsd > 0
          ? input.exchangeRateToUsd
          : (current.exchangeRateToUsd ?? 1),
      topupAutoApproveMaxUsd:
        input.topupAutoApproveMaxUsd !== undefined
          ? input.topupAutoApproveMaxUsd
          : (current.topupAutoApproveMaxUsd ?? null),
      topupBuAdminThresholdUsd:
        input.topupBuAdminThresholdUsd !== undefined
          ? input.topupBuAdminThresholdUsd
          : (current.topupBuAdminThresholdUsd ?? null),
      topupOrgAdminThresholdUsd:
        input.topupOrgAdminThresholdUsd !== undefined
          ? input.topupOrgAdminThresholdUsd
          : (current.topupOrgAdminThresholdUsd ?? null),
      allowOrgAdminSelfApproval:
        input.allowOrgAdminSelfApproval !== undefined
          ? input.allowOrgAdminSelfApproval
          : (current.allowOrgAdminSelfApproval ?? true),
      ...(() => {
        const nextHardRaw =
          input.evalHardMaxBudgetUsd !== undefined &&
          Number.isFinite(input.evalHardMaxBudgetUsd) &&
          input.evalHardMaxBudgetUsd > 0
            ? input.evalHardMaxBudgetUsd
            : (current.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD);
        const evalHardMaxBudgetUsd = Number(
          Math.min(EVAL_ABSOLUTE_MAX_BUDGET_USD, Math.max(0.1, nextHardRaw)).toFixed(2),
        );
        const nextDefaultRaw =
          input.evalDefaultMaxBudgetUsd !== undefined &&
          Number.isFinite(input.evalDefaultMaxBudgetUsd) &&
          input.evalDefaultMaxBudgetUsd > 0
            ? input.evalDefaultMaxBudgetUsd
            : (current.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD);
        const evalDefaultMaxBudgetUsd = Number(
          Math.min(evalHardMaxBudgetUsd, Math.max(0.1, nextDefaultRaw)).toFixed(2),
        );
        return { evalDefaultMaxBudgetUsd, evalHardMaxBudgetUsd };
      })(),
      minClientVersion:
        input.minClientVersion !== undefined
          ? toTrimmedNull(input.minClientVersion)
          : (current.minClientVersion ?? null),
      billingCycleStartDay:
        input.billingCycleStartDay !== undefined
          ? Math.min(28, Math.max(1, Math.round(input.billingCycleStartDay)))
          : (current.billingCycleStartDay ?? 1),
      pendingBillingCycleStartDay:
        input.pendingBillingCycleStartDay !== undefined
          ? input.pendingBillingCycleStartDay === null
            ? null
            : Math.min(28, Math.max(1, Math.round(input.pendingBillingCycleStartDay)))
          : (current.pendingBillingCycleStartDay ?? null),
      pendingBillingCycleEffectiveAt:
        input.pendingBillingCycleEffectiveAt !== undefined
          ? toTrimmedNull(input.pendingBillingCycleEffectiveAt)
          : (current.pendingBillingCycleEffectiveAt ?? null),
      laptopSafetyPolicy: resolvedLaptopSafety.policy,
      copilotEnabled: input.copilotEnabled ?? current.copilotEnabled ?? true,
      copilotDefaultModelId:
        input.copilotDefaultModelId !== undefined
          ? toTrimmedNull(input.copilotDefaultModelId)
          : (current.copilotDefaultModelId ?? null),
      copilotSmallTaskModelId:
        input.copilotSmallTaskModelId !== undefined
          ? toTrimmedNull(input.copilotSmallTaskModelId)
          : current.copilotSmallTaskModelId !== undefined
            ? current.copilotSmallTaskModelId
            : 'gemini-4-hydrogen',
      claudeCodeEnabled: input.claudeCodeEnabled ?? current.claudeCodeEnabled ?? false,
      claudeCodeDefaultModelId:
        input.claudeCodeDefaultModelId !== undefined
          ? toTrimmedNull(input.claudeCodeDefaultModelId)
          : (current.claudeCodeDefaultModelId ?? null),
      claudeCodeSmallTaskModelId:
        input.claudeCodeSmallTaskModelId !== undefined
          ? toTrimmedNull(input.claudeCodeSmallTaskModelId)
          : (current.claudeCodeSmallTaskModelId ?? null),
      claudeCodeOpusModelId:
        input.claudeCodeOpusModelId !== undefined
          ? toTrimmedNull(input.claudeCodeOpusModelId)
          : (current.claudeCodeOpusModelId ?? null),
      claudeCodeSonnetModelId:
        input.claudeCodeSonnetModelId !== undefined
          ? toTrimmedNull(input.claudeCodeSonnetModelId)
          : (current.claudeCodeSonnetModelId ?? null),
      claudeCodeDisableNonessentialTraffic:
        input.claudeCodeDisableNonessentialTraffic ??
        current.claudeCodeDisableNonessentialTraffic ??
        false,
      codexEnabled: input.codexEnabled ?? current.codexEnabled ?? false,
      codexDefaultModelId:
        input.codexDefaultModelId !== undefined
          ? toTrimmedNull(input.codexDefaultModelId)
          : (current.codexDefaultModelId ?? null),
      codexReasoningEffort:
        input.codexReasoningEffort !== undefined
          ? toCodexReasoningEffort(input.codexReasoningEffort)
          : (current.codexReasoningEffort ?? null),
      updatedBy: input.updatedBy ?? current.updatedBy ?? 'ops-admin',
      updatedAt: now,
    };

    this.conn()
      .prepare(
        `INSERT INTO ops_settings (
           id, model_armor_mode, model_armor_template_id, fail_closed_on_redis_error,
           slack_webhook_url, teams_webhook_url, alert_email_recipients_json,
           default_reset_timezone, gateway_public_host, control_plane_host,
           prompt_audit_retention_days, auto_downgrade_enabled, default_downgrade_model_id,
           default_fallback_model_ids_json, allow_phase1_static_keys,
           allow_managed_vault_api_keys,
           allow_private_vpc_endpoints, allowed_private_endpoint_hosts_json,
           default_user_monthly_usd_limit, default_user_daily_usd_limit, seat_benchmark_usd_per_user,
           seat_price_confirmed, cache_target_pct, runaway_hourly_usd, runaway_hourly_req,
           bq_billing_export_table, bq_agy_vertex_direct_table, bq_agy_vertex_audit_table,
           deployment_profile, zero_exposure_broker_enabled, broker_access_token_ttl_seconds,
           broker_refresh_token_ttl_days, max_devices_per_user, enforce_antigravity_client_only,
           require_citizen_id_dedup, dist_ide_extension_enabled, dist_desktop_installer_enabled,
           dist_mdm_kits_enabled, dist_browser_workspace_enabled, allow_pipe_to_shell_installers,
           primary_distribution_channel, extension_publisher_id, extension_marketplace_url,
           official_download_domain, hosted_cloud_ide_url, display_currency, exchange_rate_to_usd,
           topup_auto_approve_max_usd, topup_bu_admin_threshold_usd, topup_org_admin_threshold_usd,
           allow_org_admin_self_approval, eval_default_max_budget_usd, eval_hard_max_budget_usd,
           min_client_version, billing_cycle_start_day, model_armor_tool_result_pi_action,
           pending_billing_cycle_start_day, pending_billing_cycle_effective_at, laptop_safety_policy_json, copilot_enabled,
           copilot_default_model_id, copilot_small_task_model_id,
           dist_terminal_agent_enabled, claude_code_enabled, claude_code_default_model_id,
           claude_code_small_task_model_id, claude_code_opus_model_id, claude_code_sonnet_model_id,
           claude_code_disable_nonessential_traffic,
           codex_enabled, codex_default_model_id, codex_reasoning_effort,
           updated_by, updated_at
         ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           model_armor_mode = excluded.model_armor_mode,
           model_armor_template_id = excluded.model_armor_template_id,
           fail_closed_on_redis_error = excluded.fail_closed_on_redis_error,
           slack_webhook_url = excluded.slack_webhook_url,
           teams_webhook_url = excluded.teams_webhook_url,
           alert_email_recipients_json = excluded.alert_email_recipients_json,
           default_reset_timezone = excluded.default_reset_timezone,
           gateway_public_host = excluded.gateway_public_host,
           control_plane_host = excluded.control_plane_host,
           prompt_audit_retention_days = excluded.prompt_audit_retention_days,
           auto_downgrade_enabled = excluded.auto_downgrade_enabled,
           default_downgrade_model_id = excluded.default_downgrade_model_id,
           default_fallback_model_ids_json = excluded.default_fallback_model_ids_json,
           allow_phase1_static_keys = excluded.allow_phase1_static_keys,
           allow_managed_vault_api_keys = excluded.allow_managed_vault_api_keys,
           allow_private_vpc_endpoints = excluded.allow_private_vpc_endpoints,
           allowed_private_endpoint_hosts_json = excluded.allowed_private_endpoint_hosts_json,
           default_user_monthly_usd_limit = excluded.default_user_monthly_usd_limit,
           default_user_daily_usd_limit = excluded.default_user_daily_usd_limit,
           seat_benchmark_usd_per_user = excluded.seat_benchmark_usd_per_user,
           seat_price_confirmed = excluded.seat_price_confirmed,
           cache_target_pct = excluded.cache_target_pct,
           runaway_hourly_usd = excluded.runaway_hourly_usd,
           runaway_hourly_req = excluded.runaway_hourly_req,
           bq_billing_export_table = excluded.bq_billing_export_table,
           bq_agy_vertex_direct_table = excluded.bq_agy_vertex_direct_table,
           bq_agy_vertex_audit_table = excluded.bq_agy_vertex_audit_table,
           deployment_profile = excluded.deployment_profile,
           zero_exposure_broker_enabled = excluded.zero_exposure_broker_enabled,
           broker_access_token_ttl_seconds = excluded.broker_access_token_ttl_seconds,
           broker_refresh_token_ttl_days = excluded.broker_refresh_token_ttl_days,
           max_devices_per_user = excluded.max_devices_per_user,
           enforce_antigravity_client_only = excluded.enforce_antigravity_client_only,
           require_citizen_id_dedup = excluded.require_citizen_id_dedup,
           dist_ide_extension_enabled = excluded.dist_ide_extension_enabled,
           dist_desktop_installer_enabled = excluded.dist_desktop_installer_enabled,
           dist_mdm_kits_enabled = excluded.dist_mdm_kits_enabled,
           dist_browser_workspace_enabled = excluded.dist_browser_workspace_enabled,
           allow_pipe_to_shell_installers = excluded.allow_pipe_to_shell_installers,
           primary_distribution_channel = excluded.primary_distribution_channel,
           extension_publisher_id = excluded.extension_publisher_id,
           extension_marketplace_url = excluded.extension_marketplace_url,
           official_download_domain = excluded.official_download_domain,
           hosted_cloud_ide_url = excluded.hosted_cloud_ide_url,
           display_currency = excluded.display_currency,
           exchange_rate_to_usd = excluded.exchange_rate_to_usd,
           topup_auto_approve_max_usd = excluded.topup_auto_approve_max_usd,
           topup_bu_admin_threshold_usd = excluded.topup_bu_admin_threshold_usd,
           topup_org_admin_threshold_usd = excluded.topup_org_admin_threshold_usd,
           allow_org_admin_self_approval = excluded.allow_org_admin_self_approval,
           eval_default_max_budget_usd = excluded.eval_default_max_budget_usd,
           eval_hard_max_budget_usd = excluded.eval_hard_max_budget_usd,
           min_client_version = excluded.min_client_version,
           billing_cycle_start_day = excluded.billing_cycle_start_day,
           model_armor_tool_result_pi_action = excluded.model_armor_tool_result_pi_action,
           pending_billing_cycle_start_day = excluded.pending_billing_cycle_start_day,
           pending_billing_cycle_effective_at = excluded.pending_billing_cycle_effective_at,
           laptop_safety_policy_json = excluded.laptop_safety_policy_json,
           copilot_enabled = excluded.copilot_enabled,
           copilot_default_model_id = excluded.copilot_default_model_id,
           copilot_small_task_model_id = excluded.copilot_small_task_model_id,
           dist_terminal_agent_enabled = excluded.dist_terminal_agent_enabled,
           claude_code_enabled = excluded.claude_code_enabled,
           claude_code_default_model_id = excluded.claude_code_default_model_id,
           claude_code_small_task_model_id = excluded.claude_code_small_task_model_id,
           claude_code_opus_model_id = excluded.claude_code_opus_model_id,
           claude_code_sonnet_model_id = excluded.claude_code_sonnet_model_id,
           claude_code_disable_nonessential_traffic = excluded.claude_code_disable_nonessential_traffic,
           codex_enabled = excluded.codex_enabled,
           codex_default_model_id = excluded.codex_default_model_id,
           codex_reasoning_effort = excluded.codex_reasoning_effort,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.modelArmorMode,
        next.modelArmorTemplateId,
        next.failClosedOnRedisError ? 1 : 0,
        next.slackWebhookUrl,
        next.teamsWebhookUrl,
        JSON.stringify(next.alertEmailRecipients),
        next.defaultResetTimezone,
        next.gatewayPublicHost,
        next.controlPlaneHost,
        next.promptAuditRetentionDays,
        next.autoDowngradeEnabled ? 1 : 0,
        next.defaultDowngradeModelId ?? null,
        JSON.stringify(next.defaultFallbackModelIds ?? []),
        next.allowPhase1StaticKeys ? 1 : 0,
        (next.allowManagedVaultApiKeys ?? true) ? 1 : 0,
        (next.allowPrivateVpcEndpoints ?? false) ? 1 : 0,
        JSON.stringify(next.allowedPrivateEndpointHosts ?? []),
        next.defaultUserMonthlyUsdLimit ?? DEFAULT_USER_MONTHLY_USD_FALLBACK,
        next.defaultUserDailyUsdLimit !== undefined
          ? next.defaultUserDailyUsdLimit
          : DEFAULT_USER_DAILY_USD_FALLBACK,
        next.seatBenchmarkUsdPerUser ?? 30,
        (next.seatPriceConfirmed ?? false) ? 1 : 0,
        next.cacheTargetPct ?? 70,
        next.runawayHourlyUsdThreshold ?? 15,
        next.runawayHourlyReqThreshold ?? 30,
        next.bqBillingExportTable,
        next.bqAgyVertexDirectTable ?? null,
        next.bqAgyVertexAuditTable ?? null,
        next.deploymentProfile ?? 'enterprise',
        (next.zeroExposureBrokerEnabled ?? true) ? 1 : 0,
        next.brokerAccessTokenTtlSeconds ?? 900,
        next.brokerRefreshTokenTtlDays ?? 14,
        next.maxDevicesPerUser ?? 2,
        (next.enforceAntigravityClientOnly ?? false) ? 1 : 0,
        (next.requireCitizenIdDedup ?? false) ? 1 : 0,
        (next.distIdeExtensionEnabled ?? true) ? 1 : 0,
        (next.distDesktopInstallerEnabled ?? false) ? 1 : 0,
        (next.distMdmKitsEnabled ?? true) ? 1 : 0,
        (next.distBrowserWorkspaceEnabled ?? false) ? 1 : 0,
        (next.allowPipeToShellInstallers ?? false) ? 1 : 0,
        next.primaryDistributionChannel ?? 'ide_extension',
        next.extensionPublisherId ?? 'antigravity-gateway.agy-connect',
        next.extensionMarketplaceUrl ?? null,
        next.officialDownloadDomain ?? null,
        next.hostedCloudIdeUrl ?? null,
        next.displayCurrency ?? 'USD',
        next.exchangeRateToUsd ?? 1,
        next.topupAutoApproveMaxUsd ?? null,
        next.topupBuAdminThresholdUsd ?? null,
        next.topupOrgAdminThresholdUsd ?? null,
        (next.allowOrgAdminSelfApproval ?? true) ? 1 : 0,
        next.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD,
        next.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD,
        next.minClientVersion ?? null,
        next.billingCycleStartDay ?? 1,
        next.modelArmorToolResultPiAction ?? 'leave_out',
        next.pendingBillingCycleStartDay ?? null,
        next.pendingBillingCycleEffectiveAt ?? null,
        resolvedLaptopSafety.rawJson,
        (next.copilotEnabled ?? true) ? 1 : 0,
        next.copilotDefaultModelId ?? null,
        next.copilotSmallTaskModelId ?? null,
        (next.distTerminalAgentEnabled ?? false) ? 1 : 0,
        (next.claudeCodeEnabled ?? false) ? 1 : 0,
        next.claudeCodeDefaultModelId ?? null,
        next.claudeCodeSmallTaskModelId ?? null,
        next.claudeCodeOpusModelId ?? null,
        next.claudeCodeSonnetModelId ?? null,
        (next.claudeCodeDisableNonessentialTraffic ?? false) ? 1 : 0,
        (next.codexEnabled ?? false) ? 1 : 0,
        next.codexDefaultModelId ?? null,
        next.codexReasoningEffort ?? null,
        next.updatedBy ?? null,
        next.updatedAt,
      );

    return next;
  }

  // -------------------------------------------------------------------------
  // Onboarding Wizard State
  // -------------------------------------------------------------------------

  public async hasOnboardingState(): Promise<boolean> {
    const row = this.conn()
      .prepare("SELECT 1 AS ok FROM onboarding_state WHERE id = 'default'")
      .get() as SqlRow | undefined;
    return Boolean(row);
  }

  public async getOnboardingState(): Promise<OnboardingState> {
    const row = this.conn()
      .prepare("SELECT * FROM onboarding_state WHERE id = 'default'")
      .get() as SqlRow | undefined;
    if (row) return mapOnboardingRow(row);
    return {
      completed: false,
      currentStep: 1,
      stepsCompleted: {},
      completedBy: null,
      completedAt: null,
      updatedAt: new Date().toISOString(),
    };
  }

  public async upsertOnboardingState(
    input: Partial<Omit<OnboardingState, 'updatedAt'>>,
  ): Promise<OnboardingState> {
    const row = this.conn()
      .prepare("SELECT * FROM onboarding_state WHERE id = 'default'")
      .get() as SqlRow | undefined;
    const now = new Date().toISOString();
    const current: OnboardingState = row
      ? mapOnboardingRow(row)
      : {
          completed: false,
          currentStep: 1,
          stepsCompleted: {},
          completedBy: null,
          completedAt: null,
          updatedAt: now,
        };

    const next: OnboardingState = {
      completed: input.completed ?? current.completed,
      currentStep: Math.min(4, Math.max(1, input.currentStep ?? current.currentStep)),
      stepsCompleted: input.stepsCompleted ?? current.stepsCompleted,
      completedBy:
        input.completedBy !== undefined ? input.completedBy : current.completedBy,
      completedAt:
        input.completedAt !== undefined ? input.completedAt : current.completedAt,
      updatedAt: now,
    };

    this.conn()
      .prepare(
        `INSERT INTO onboarding_state (
           id, completed, current_step, steps_completed_json,
           completed_by, completed_at, updated_at
         ) VALUES ('default', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           completed = excluded.completed,
           current_step = excluded.current_step,
           steps_completed_json = excluded.steps_completed_json,
           completed_by = excluded.completed_by,
           completed_at = excluded.completed_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.completed ? 1 : 0,
        next.currentStep,
        JSON.stringify(next.stepsCompleted),
        next.completedBy,
        next.completedAt,
        next.updatedAt,
      );

    return next;
  }

  // -------------------------------------------------------------------------
  // Top-Up Requests
  // -------------------------------------------------------------------------

  private static readonly TOPUP_SELECT_SQL = `
    SELECT t.*,
           u.email AS requester_email,
           u.display_name AS requester_name,
           su.display_name AS scope_user_display_name,
           su.email AS scope_user_email,
           st.name AS scope_team_name,
           sb.name AS scope_bu_name,
           so.name AS scope_org_name,
           au.display_name AS approver_name
    FROM topup_requests t
    LEFT JOIN users u ON u.user_id = t.requester_user_id
    LEFT JOIN users su ON t.scope_type = 'user' AND su.user_id = t.scope_id
    LEFT JOIN teams st ON t.scope_type = 'team' AND st.team_id = t.scope_id
    LEFT JOIN business_units sb ON t.scope_type = 'bu' AND sb.bu_id = t.scope_id
    LEFT JOIN organizations so ON t.scope_type = 'org' AND so.org_id = t.scope_id
    LEFT JOIN users au ON t.approver_email IS NOT NULL AND LOWER(au.email) = LOWER(t.approver_email)`;

  private mapTopUpRow(r: SqlRow, nowMs = Date.now()): TopUpRequest {
    const scopeType = toStr(r.scope_type) as TopUpScopeType;
    const scopeId = toStr(r.scope_id);
    const scopeName = (() => {
      if (scopeType === 'user') {
        if (r.scope_user_email !== null && r.scope_user_email !== undefined) {
          return `${toStr(r.scope_user_display_name)} (${toStr(r.scope_user_email)})`;
        }
        return scopeId;
      }
      if (scopeType === 'team') return toNullStr(r.scope_team_name) ?? scopeId;
      if (scopeType === 'bu') return toNullStr(r.scope_bu_name) ?? scopeId;
      return toNullStr(r.scope_org_name) ?? scopeId;
    })();
    const rawTargetPeriod = toNullStr(r.target_period);
    const targetPeriod: TopUpTargetPeriod =
      rawTargetPeriod === 'daily' || rawTargetPeriod === 'monthly'
        ? rawTargetPeriod
        : scopeType === 'user'
          ? 'daily'
          : 'monthly';
    return {
      requestId: toStr(r.request_id),
      requesterUserId: toNullStr(r.requester_user_id),
      submittedByUserId: toNullStr(r.submitted_by_user_id),
      requesterEmail: toStr(r.requester_email, 'unknown@enterprise.local'),
      requesterName: toStr(r.requester_name, 'Unknown User'),
      scopeType,
      scopeId,
      scopeName,
      requestedUsd: toNum(r.requested_usd),
      approvedUsd:
        r.approved_usd === null || r.approved_usd === undefined ? null : toNum(r.approved_usd),
      durationDays: toNum(r.duration_days, 7),
      targetPeriod,
      justification: toStr(r.justification),
      status: (() => {
        const rawStatus = toStr(r.status) as TopUpStatus;
        const exp = toNullStr(r.expires_at);
        if (rawStatus === 'approved' && exp) {
          const expMs = Date.parse(exp);
          if (!Number.isNaN(expMs) && expMs <= nowMs) {
            return 'expired' as TopUpStatus;
          }
        }
        return rawStatus;
      })(),
      approverEmail: toNullStr(r.approver_email),
      approverName: toNullStr(r.approver_name),
      decisionNote: toNullStr(r.decision_note),
      decidedAt: toNullStr(r.decided_at),
      expiresAt: toNullStr(r.expires_at),
      expiryWarningSentAt: toNullStr(r.expiry_warning_sent_at),
      requesterCount: Math.max(1, Math.round(toNum(r.requester_count, 1))),
      supporterUserIds: (() => {
        const raw = toNullStr(r.supporter_user_ids_json);
        if (!raw) return [];
        try {
          const parsed: unknown = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
        } catch {
          return [];
        }
      })(),
      escalationStage: Math.max(0, Math.round(toNum(r.escalation_stage, 0))),
      lastEscalatedAt: toNullStr(r.last_escalated_at),
      createdAt: toStr(r.created_at),
    };
  }

  private buildTopUpWhereClause(
    filter: Omit<ListTopUpRequestsFilter, 'limit' | 'offset'> | undefined,
    nowIso: string,
  ): { where: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status === 'expired') {
      clauses.push("(t.status = 'expired' OR (t.status = 'approved' AND t.expires_at IS NOT NULL AND t.expires_at <= ?))");
      params.push(nowIso);
    } else if (filter?.status === 'approved') {
      clauses.push("(t.status = 'approved' AND (t.expires_at IS NULL OR t.expires_at > ?))");
      params.push(nowIso);
    } else if (filter?.status) {
      clauses.push('t.status = ?');
      params.push(filter.status);
    }
    if (filter?.scopeType) {
      clauses.push('t.scope_type = ?');
      params.push(filter.scopeType);
    }
    if (filter?.scopeId) {
      clauses.push('t.scope_id = ?');
      params.push(filter.scopeId);
    }
    if (filter?.requesterUserId) {
      clauses.push('t.requester_user_id = ?');
      params.push(filter.requesterUserId);
    }
    return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  public async listTopUpRequests(filter?: ListTopUpRequestsFilter): Promise<TopUpRequest[]> {
    const nowMs = Date.now();
    const { where, params } = this.buildTopUpWhereClause(filter, new Date(nowMs).toISOString());
    const { limit, offset } = normalizeTopUpPagination(filter);
    const rows = this.conn()
      .prepare(
        `${SqliteControlPlaneRepository.TOPUP_SELECT_SQL}
         ${where}
         ORDER BY CASE t.status WHEN 'pending' THEN 0 ELSE 1 END, t.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as SqlRow[];
    return rows.map((r) => this.mapTopUpRow(r, nowMs));
  }

  public async countTopUpRequests(
    filter?: Omit<ListTopUpRequestsFilter, 'limit' | 'offset'>,
  ): Promise<number> {
    const { where, params } = this.buildTopUpWhereClause(filter, new Date().toISOString());
    const row = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM topup_requests t ${where}`)
      .get(...params) as SqlRow | undefined;
    return Math.round(toNum(row?.cnt, 0));
  }

  public async hasAutoApprovedTopUpInPeriod(
    params: HasAutoApprovedTopUpInPeriodParams,
  ): Promise<boolean> {
    const scopeId = params.userId.trim();
    if (!scopeId) return false;
    const scopeType = params.scopeType ?? 'user';
    const clauses = [
      'scope_type = ?',
      'scope_id = ?',
      "status IN ('approved', 'expired')",
      "(approver_email = 'policy:auto_approve' OR INSTR(COALESCE(decision_note, ''), 'policy:auto_approve') > 0)",
      'COALESCE(decided_at, created_at) >= ?',
    ];
    const args: string[] = [scopeType, scopeId, params.sinceIso];
    if (params.untilIso) {
      clauses.push('COALESCE(decided_at, created_at) < ?');
      args.push(params.untilIso);
    }
    const row = this.conn()
      .prepare(`SELECT 1 AS ok FROM topup_requests WHERE ${clauses.join(' AND ')} LIMIT 1`)
      .get(...args) as SqlRow | undefined;
    return Boolean(row);
  }

  public async getTopUpRequest(requestId: string): Promise<TopUpRequest | null> {
    const row = this.conn()
      .prepare(`${SqliteControlPlaneRepository.TOPUP_SELECT_SQL} WHERE t.request_id = ?`)
      .get(requestId) as SqlRow | undefined;
    return row ? this.mapTopUpRow(row) : null;
  }

  public async findPendingTopUpRequest(
    scopeType: TopUpScopeType,
    scopeId: string,
  ): Promise<TopUpRequest | null> {
    const row = this.conn()
      .prepare(
        `${SqliteControlPlaneRepository.TOPUP_SELECT_SQL}
         WHERE t.scope_type = ? AND t.scope_id = ? AND t.status = 'pending'
         ORDER BY t.created_at ASC, t.request_id ASC
         LIMIT 1`,
      )
      .get(scopeType, scopeId) as SqlRow | undefined;
    return row ? this.mapTopUpRow(row) : null;
  }

  public async addTopUpRequestSupporter(
    requestId: string,
    userId: string,
  ): Promise<TopUpRequest | null> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return this.getTopUpRequest(requestId);
    return this.withTransaction(async () => {
      const row = this.conn()
        .prepare(
          `SELECT requester_user_id, supporter_user_ids_json, requester_count
           FROM topup_requests
           WHERE request_id = ? AND status = 'pending'`,
        )
        .get(requestId) as SqlRow | undefined;
      if (!row) return null;
      const requesterId = toStr(row.requester_user_id);
      let supporters: string[] = [];
      const rawJson = toNullStr(row.supporter_user_ids_json);
      if (rawJson) {
        try {
          const parsed: unknown = JSON.parse(rawJson);
          if (Array.isArray(parsed)) {
            supporters = parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
          }
        } catch {
          supporters = [];
        }
      }
      if (cleanUserId !== requesterId && !supporters.includes(cleanUserId)) {
        supporters.push(cleanUserId);
        const nextCount = 1 + supporters.length;
        this.conn()
          .prepare(
            `UPDATE topup_requests
             SET supporter_user_ids_json = ?, requester_count = ?
             WHERE request_id = ? AND status = 'pending'`,
          )
          .run(JSON.stringify(supporters), nextCount, requestId);
      }
      return this.getTopUpRequest(requestId);
    });
  }

  public async updateTopUpEscalation(
    requestId: string,
    stage: number,
    escalatedAtIso: string,
  ): Promise<boolean> {
    const result = this.conn()
      .prepare(
        `UPDATE topup_requests
         SET escalation_stage = ?, last_escalated_at = ?
         WHERE request_id = ? AND status = 'pending'`,
      )
      .run(Math.max(0, Math.trunc(stage)), escalatedAtIso, requestId);
    return Number(result.changes) > 0;
  }

  public async listTopUpRequestsForUserOrSupporter(
    userId: string,
    limit = 20,
  ): Promise<TopUpRequest[]> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const escaped = cleanUserId.replace(/[\\%_]/g, '\\$&');
    const likePattern = `%"${escaped}"%`;
    const nowMs = Date.now();
    const rows = this.conn()
      .prepare(
        `${SqliteControlPlaneRepository.TOPUP_SELECT_SQL}
         WHERE t.requester_user_id = ?
            OR t.supporter_user_ids_json LIKE ? ESCAPE '\\'
         ORDER BY COALESCE(t.decided_at, t.created_at) DESC, t.created_at DESC
         LIMIT ?`,
      )
      .all(cleanUserId, likePattern, safeLimit * 2) as SqlRow[];
    return rows
      .map((r) => this.mapTopUpRow(r, nowMs))
      .filter(
        (r) =>
          r.requesterUserId === cleanUserId ||
          (r.supporterUserIds ?? []).includes(cleanUserId),
      )
      .slice(0, safeLimit);
  }

  public async createTopUpRequest(input: CreateTopUpRecordInput): Promise<TopUpRequest> {
    const requestId = input.requestId ?? crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const targetPeriod: TopUpTargetPeriod =
      input.targetPeriod ?? (input.scopeType === 'user' ? 'daily' : 'monthly');
    this.conn()
      .prepare(
        `INSERT INTO topup_requests (
           request_id, requester_user_id, submitted_by_user_id, scope_type, scope_id, requested_usd,
           duration_days, target_period, justification, status, approver_email, decision_note,
           decided_at, expires_at, escalation_stage, last_escalated_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        requestId,
        input.requesterUserId,
        input.submittedByUserId ?? null,
        input.scopeType,
        input.scopeId,
        input.requestedUsd,
        input.durationDays,
        targetPeriod,
        input.justification,
        input.status ?? 'pending',
        input.approverEmail ?? null,
        input.decisionNote ?? null,
        input.decidedAt ?? null,
        input.expiresAt ?? null,
        Math.max(0, Math.trunc(input.escalationStage ?? 0)),
        input.lastEscalatedAt ?? null,
        createdAt,
      );
    return (await this.getTopUpRequest(requestId))!;
  }

  public async updateTopUpDecision(
    requestId: string,
    input: {
      status: 'approved' | 'rejected';
      approverEmail: string;
      decisionNote: string | null;
      decidedAt: string;
      expiresAt: string | null;
      /** Set when the approver chose another amount than the one asked for. */
      approvedUsd?: number | null;
    },
  ): Promise<TopUpRequest | null> {
    const result = this.conn()
      .prepare(
        `UPDATE topup_requests
         SET status = ?, approver_email = ?, decision_note = ?, decided_at = ?, expires_at = ?,
             approved_usd = ?
         WHERE request_id = ? AND status = 'pending'`,
      )
      .run(
        input.status,
        input.approverEmail,
        input.decisionNote,
        input.decidedAt,
        input.expiresAt,
        input.approvedUsd ?? null,
        requestId,
      );
    if (Number(result.changes) === 0) return null;
    return this.getTopUpRequest(requestId);
  }

  public async cancelOrRevokeTopUpRequest(
    requestId: string,
    actorEmail: string,
    reason?: string | null,
    options?: CancelOrRevokeTopUpOptions,
  ): Promise<{
    topup: TopUpRequest;
    policy: BudgetPolicy | null;
    revokedGrantUsd: number;
    priorStatus?: 'pending' | 'approved';
  } | null> {
    const allowed: Array<'pending' | 'approved'> = Array.from(
      new Set(
        (options?.allowedStatuses ?? ['pending', 'approved']).filter(
          (s): s is 'pending' | 'approved' => s === 'pending' || s === 'approved',
        ),
      ),
    );
    if (allowed.length === 0) return null;
    return this.withTransaction(async () => {
      const existing = await this.getTopUpRequest(requestId);
      if (
        !existing ||
        (existing.status !== 'pending' && existing.status !== 'approved') ||
        !allowed.includes(existing.status)
      ) {
        return null;
      }
      const priorStatus: 'pending' | 'approved' = existing.status;

      const grantedUsd = existing.approvedUsd ?? existing.requestedUsd;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const cleanReason =
        reason?.trim() ||
        (priorStatus === 'approved' ? 'Revoked by administrator' : 'Canceled');

      const statusPlaceholders = allowed.map(() => '?').join(', ');
      const result = this.conn()
        .prepare(
          `UPDATE topup_requests
           SET status = 'rejected',
               approver_email = ?,
               decision_note = ?,
               decided_at = ?,
               expires_at = ?
           WHERE request_id = ? AND status IN (${statusPlaceholders})`,
        )
        .run(
          actorEmail,
          cleanReason,
          nowIso,
          priorStatus === 'approved' ? nowIso : null,
          requestId,
          ...allowed,
        );
      if (Number(result.changes) === 0) return null;

      let updatedPolicy: BudgetPolicy | null = null;
      let revokedGrantUsd = 0;

      if (existing.status === 'approved') {
        const policy = await this.getBudgetPolicy(existing.scopeType, existing.scopeId);
        if (policy) {
          const priorGrants: TopUpGrant[] =
            Array.isArray(policy.activeTopupGrants) && policy.activeTopupGrants.length > 0
              ? policy.activeTopupGrants.filter((g) => {
                  if (!g || g.amountUsd <= 0) return false;
                  const expMs = Date.parse(g.expiresAt);
                  return Number.isNaN(expMs) || expMs > nowMs;
                })
              : computeActiveTopupUsd(policy) > 0 && policy.tempTopupExpiresAt
                ? [{ amountUsd: computeActiveTopupUsd(policy), expiresAt: policy.tempTopupExpiresAt }]
                : [];

          let removedById = false;
          let nextGrants: TopUpGrant[] = [];
          for (const g of priorGrants) {
            if (g.requestId && g.requestId === requestId) {
              removedById = true;
              revokedGrantUsd += g.amountUsd;
            } else {
              nextGrants.push(g);
            }
          }

          if (!removedById && priorGrants.length > 0) {
            let matchIdx = priorGrants.findIndex(
              (g) =>
                !g.requestId &&
                Math.abs(g.amountUsd - grantedUsd) < 0.0001 &&
                (!existing.expiresAt || g.expiresAt === existing.expiresAt),
            );
            if (matchIdx === -1) {
              matchIdx = priorGrants.findIndex(
                (g) => Math.abs(g.amountUsd - grantedUsd) < 0.0001,
              );
            }
            if (matchIdx !== -1) {
              revokedGrantUsd = priorGrants[matchIdx]!.amountUsd;
              nextGrants = priorGrants.filter((_, idx) => idx !== matchIdx);
            } else {
              // Fallback: subtract requestedUsd from aggregate active top-up if legacy single-grant row
              const totalPrior = priorGrants.reduce((sum, g) => sum + g.amountUsd, 0);
              const remainder = Number(Math.max(0, totalPrior - grantedUsd).toFixed(4));
              revokedGrantUsd = Number(Math.min(totalPrior, grantedUsd).toFixed(4));
              nextGrants =
                remainder > 0 && policy.tempTopupExpiresAt
                  ? [{ amountUsd: remainder, expiresAt: policy.tempTopupExpiresAt }]
                  : [];
            }
          }

          const nextTopup = Number(
            nextGrants.reduce((sum, g) => sum + g.amountUsd, 0).toFixed(4),
          );
          const nextExpiry =
            nextGrants.length > 0
              ? nextGrants.reduce(
                  (maxIso, g) =>
                    Date.parse(g.expiresAt) > Date.parse(maxIso) ? g.expiresAt : maxIso,
                  nextGrants[0]!.expiresAt,
                )
              : null;

          updatedPolicy = await this.upsertBudgetPolicy(existing.scopeType, existing.scopeId, {
            monthlyUsdLimit: policy.monthlyUsdLimit,
            monthlyUncapped: policy.monthlyUncapped,
            dailyUsdLimit: policy.dailyUsdLimit,
            alertPct1: policy.alertPct1,
            alertPct2: policy.alertPct2,
            downgradePct: policy.downgradePct,
            hardStopPct: policy.hardStopPct,
            downgradeMap: policy.downgradeMap,
            tempTopupUsd: nextTopup,
            tempTopupExpiresAt: nextExpiry,
            activeTopupGrants: nextGrants,
            resetTimezone: policy.resetTimezone,
            updatedBy: actorEmail,
          });
        }
      }

      const updatedTopup = (await this.getTopUpRequest(requestId))!;
      return {
        topup: updatedTopup,
        policy: updatedPolicy,
        revokedGrantUsd: Number(revokedGrantUsd.toFixed(4)),
        priorStatus,
      };
    });
  }

  public async expireApprovedTopUps(now: Date): Promise<number> {
    const result = this.conn()
      .prepare(
        `UPDATE topup_requests
         SET status = 'expired'
         WHERE status = 'approved' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(now.toISOString());
    return Number(result.changes);
  }

  public async listExpiringTeamTopUps(
    withinIso: string,
    nowIso?: string,
  ): Promise<TopUpRequest[]> {
    const floorIso = nowIso ?? new Date().toISOString();
    const parsedFloorMs = Date.parse(floorIso);
    const floorMs = Number.isFinite(parsedFloorMs) ? parsedFloorMs : Date.now();
    const rows = this.conn()
      .prepare(
        `${SqliteControlPlaneRepository.TOPUP_SELECT_SQL}
         WHERE t.status = 'approved'
           AND t.scope_type IN ('team', 'bu', 'org')
           AND t.expiry_warning_sent_at IS NULL
           AND t.expires_at IS NOT NULL
           AND t.expires_at > ?
           AND t.expires_at <= ?
         ORDER BY t.expires_at ASC, t.request_id ASC`,
      )
      .all(floorIso, withinIso) as SqlRow[];
    return rows.map((r) => this.mapTopUpRow(r, floorMs));
  }

  public async markTopUpExpiryWarningSent(id: string, sentAtIso: string): Promise<boolean> {
    const result = this.conn()
      .prepare(
        `UPDATE topup_requests
         SET expiry_warning_sent_at = ?
         WHERE request_id = ? AND expiry_warning_sent_at IS NULL`,
      )
      .run(sentAtIso, id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Identity Config, Multi-IdP Sources, Group Mappings & User Identities
  // -------------------------------------------------------------------------

  private findDefaultSourceIdForProvider(provider: IdpProvider): string | null {
    const row = this.conn()
      .prepare(
        `SELECT source_id
         FROM idp_sources
         WHERE provider = ?
         ORDER BY is_primary DESC, priority ASC, created_at ASC
         LIMIT 1`,
      )
      .get(provider) as SqlRow | undefined;
    return row ? toNullStr(row.source_id) : null;
  }

  private writeIdpConfigRow(next: IdpConfig): void {
    const samlCert = toTrimmedNull(next.samlCertificatePem ?? next.samlCertPem);
    this.conn()
      .prepare(
        `INSERT INTO idp_config (
           id, active_provider, entra_tenant_id, entra_client_id, entra_issuer_url,
           gcp_client_id, gcp_domain, gcp_customer_id, oidc_issuer_url, oidc_client_id,
           oidc_groups_claim, oidc_scopes, oidc_acr_values, oidc_citizen_id_claim,
           saml_entity_id, saml_sso_url, saml_cert_pem, saml_metadata_url, saml_allow_idp_initiated,
           unmapped_user_policy, default_team_id,
           allow_local_self_registration, bootstrap_admin_retired,
           auto_redirect_sso, require_admin_mfa,
           sync_interval_minutes, last_sync_at,
           last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email,
           last_sync_mode, last_sync_groups_discovered, last_offboard_skipped_reason,
           last_live_test_at, last_live_test_status, last_live_test_summary,
           account_linking_policy, multi_idp_conflict_policy, cross_source_offboard_policy,
           role_management_mode, auto_offboard_enabled, updated_at,
           last_sync_failed_at, last_sync_error
         ) VALUES (
           'default', ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?,
           ?, ?,
           ?, ?,
           ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?
         )
         ON CONFLICT(id) DO UPDATE SET
           active_provider = excluded.active_provider,
           entra_tenant_id = excluded.entra_tenant_id,
           entra_client_id = excluded.entra_client_id,
           entra_issuer_url = excluded.entra_issuer_url,
           gcp_client_id = excluded.gcp_client_id,
           gcp_domain = excluded.gcp_domain,
           gcp_customer_id = excluded.gcp_customer_id,
           oidc_issuer_url = excluded.oidc_issuer_url,
           oidc_client_id = excluded.oidc_client_id,
           oidc_groups_claim = excluded.oidc_groups_claim,
           oidc_scopes = excluded.oidc_scopes,
           oidc_acr_values = excluded.oidc_acr_values,
           oidc_citizen_id_claim = excluded.oidc_citizen_id_claim,
           saml_entity_id = excluded.saml_entity_id,
           saml_sso_url = excluded.saml_sso_url,
           saml_cert_pem = excluded.saml_cert_pem,
           saml_metadata_url = excluded.saml_metadata_url,
           saml_allow_idp_initiated = excluded.saml_allow_idp_initiated,
           unmapped_user_policy = excluded.unmapped_user_policy,
           default_team_id = excluded.default_team_id,
           allow_local_self_registration = excluded.allow_local_self_registration,
           bootstrap_admin_retired = excluded.bootstrap_admin_retired,
           auto_redirect_sso = excluded.auto_redirect_sso,
           require_admin_mfa = excluded.require_admin_mfa,
           sync_interval_minutes = excluded.sync_interval_minutes,
           last_sync_at = excluded.last_sync_at,
           last_verified_sso_at = excluded.last_verified_sso_at,
           last_verified_admin_sso_at = excluded.last_verified_admin_sso_at,
           last_verified_admin_sso_email = excluded.last_verified_admin_sso_email,
           last_sync_mode = excluded.last_sync_mode,
           last_sync_groups_discovered = excluded.last_sync_groups_discovered,
           last_offboard_skipped_reason = excluded.last_offboard_skipped_reason,
           last_live_test_at = excluded.last_live_test_at,
           last_live_test_status = excluded.last_live_test_status,
           last_live_test_summary = excluded.last_live_test_summary,
           account_linking_policy = excluded.account_linking_policy,
           multi_idp_conflict_policy = excluded.multi_idp_conflict_policy,
           cross_source_offboard_policy = excluded.cross_source_offboard_policy,
           role_management_mode = excluded.role_management_mode,
           auto_offboard_enabled = excluded.auto_offboard_enabled,
           updated_at = excluded.updated_at,
           last_sync_failed_at = excluded.last_sync_failed_at,
           last_sync_error = excluded.last_sync_error`,
      )
      .run(
        next.activeProvider,
        next.entraTenantId,
        next.entraClientId,
        next.entraIssuerUrl,
        next.gcpClientId,
        next.gcpDomain,
        next.gcpCustomerId,
        next.oidcIssuerUrl,
        next.oidcClientId,
        next.oidcGroupsClaim,
        next.oidcScopes ?? '',
        next.oidcAcrValues ?? '',
        next.oidcCitizenIdClaim ?? '',
        toTrimmedNull(next.samlEntityId),
        toTrimmedNull(next.samlSsoUrl),
        samlCert,
        toTrimmedNull(next.samlMetadataUrl),
        next.samlAllowIdpInitiated ? 1 : 0,
        next.unmappedUserPolicy,
        next.defaultTeamId,
        next.allowLocalSelfRegistration ? 1 : 0,
        next.bootstrapAdminRetired ? 1 : 0,
        next.autoRedirectSso ? 1 : 0,
        next.requireAdminMfa ? 1 : 0,
        next.syncIntervalMinutes,
        next.lastSyncAt,
        next.lastVerifiedSsoAt ?? null,
        next.lastVerifiedAdminSsoAt ?? null,
        next.lastVerifiedAdminSsoEmail ?? null,
        next.lastSyncMode ?? null,
        next.lastSyncGroupsDiscovered ?? null,
        next.lastOffboardSkippedReason ?? null,
        next.lastLiveTestAt ?? null,
        next.lastLiveTestStatus ?? null,
        next.lastLiveTestSummary ?? null,
        next.accountLinkingPolicy ?? 'verified_email',
        next.multiIdpConflictPolicy ?? 'source_priority',
        next.crossSourceOffboardPolicy ?? 'primary_authoritative',
        next.roleManagementMode ?? 'platform_managed',
        next.autoOffboardEnabled ? 1 : 0,
        next.updatedAt,
        next.lastSyncFailedAt ?? null,
        next.lastSyncError ?? null,
      );
  }

  private syncPrimaryIdpSourceFromConfig(
    cfg: IdpConfig,
    options?: { clearPrimaryVerification?: boolean },
  ): void {
    const db = this.conn();
    const now = cfg.updatedAt || new Date().toISOString();
    const samlCert = toTrimmedNull(cfg.samlCertificatePem ?? cfg.samlCertPem);
    const primaryRow =
      (db
        .prepare(
          `SELECT * FROM idp_sources
           WHERE is_primary = 1
           ORDER BY priority ASC, created_at ASC
           LIMIT 1`,
        )
        .get() as SqlRow | undefined) ??
      (db
        .prepare(
          `SELECT * FROM idp_sources
           ORDER BY priority ASC, created_at ASC
           LIMIT 1`,
        )
        .get() as SqlRow | undefined);

    if (!primaryRow) {
      db.prepare(
        `INSERT OR IGNORE INTO idp_sources (
           source_id, name, provider, enabled, is_primary, priority,
           allowed_domains_json, entra_tenant_id, entra_client_id, entra_issuer_url,
           gcp_client_id, gcp_domain, gcp_customer_id,
           oidc_issuer_url, oidc_client_id, oidc_groups_claim,
           oidc_scopes, oidc_acr_values, oidc_citizen_id_claim,
           saml_entity_id, saml_sso_url, saml_certificate_pem, saml_metadata_url, saml_allow_idp_initiated,
           allow_local_self_registration, unmapped_user_policy, role_management_mode, default_team_id,
           sync_interval_minutes, auto_offboard_enabled,
           last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email,
           last_live_test_at, last_live_test_status, last_live_test_summary,
           last_sync_at, last_sync_mode, last_sync_groups_discovered, last_offboard_skipped_reason,
           last_sync_failed_at, last_sync_error,
           created_at, updated_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?,
           ?, ?
         )`,
      ).run(
        'idp-primary',
        defaultSourceNameForProvider(cfg.activeProvider),
        cfg.activeProvider,
        1,
        1,
        10,
        '[]',
        cfg.entraTenantId,
        cfg.entraClientId,
        cfg.entraIssuerUrl,
        cfg.gcpClientId,
        cfg.gcpDomain,
        cfg.gcpCustomerId,
        cfg.oidcIssuerUrl,
        cfg.oidcClientId,
        cfg.oidcGroupsClaim,
        cfg.oidcScopes ?? '',
        cfg.oidcAcrValues ?? '',
        cfg.oidcCitizenIdClaim ?? '',
        toTrimmedNull(cfg.samlEntityId),
        toTrimmedNull(cfg.samlSsoUrl),
        samlCert,
        toTrimmedNull(cfg.samlMetadataUrl),
        cfg.samlAllowIdpInitiated ? 1 : 0,
        cfg.allowLocalSelfRegistration ? 1 : 0,
        cfg.unmappedUserPolicy,
        cfg.roleManagementMode ?? 'platform_managed',
        cfg.defaultTeamId,
        cfg.syncIntervalMinutes,
        cfg.autoOffboardEnabled ? 1 : 0,
        cfg.lastVerifiedSsoAt ?? null,
        cfg.lastVerifiedAdminSsoAt ?? null,
        cfg.lastVerifiedAdminSsoEmail ?? null,
        cfg.lastLiveTestAt ?? null,
        cfg.lastLiveTestStatus ?? null,
        cfg.lastLiveTestSummary ?? null,
        cfg.lastSyncAt ?? null,
        cfg.lastSyncMode ?? null,
        cfg.lastSyncGroupsDiscovered ?? null,
        cfg.lastOffboardSkippedReason ?? null,
        cfg.lastSyncFailedAt ?? null,
        cfg.lastSyncError ?? null,
        now,
        now,
      );
      return;
    }

    const existing = mapIdpSourceRow(primaryRow);
    const nextName =
      existing.provider !== cfg.activeProvider &&
      existing.name === defaultSourceNameForProvider(existing.provider)
        ? defaultSourceNameForProvider(cfg.activeProvider)
        : existing.name;

    const nextSamlEntityId =
      cfg.samlEntityId !== undefined ? toTrimmedNull(cfg.samlEntityId) : (existing.samlEntityId ?? null);
    const nextSamlSsoUrl =
      cfg.samlSsoUrl !== undefined ? toTrimmedNull(cfg.samlSsoUrl) : (existing.samlSsoUrl ?? null);
    const nextSamlCert =
      samlCert !== null || cfg.activeProvider === 'saml_sso'
        ? samlCert
        : (existing.samlCertificatePem ?? null);
    const nextSamlMetadataUrl =
      cfg.samlMetadataUrl !== undefined
        ? toTrimmedNull(cfg.samlMetadataUrl)
        : (existing.samlMetadataUrl ?? null);
    const nextSamlAllowIdpInitiated =
      cfg.samlAllowIdpInitiated ?? existing.samlAllowIdpInitiated ?? false;

    const clearVerif = options?.clearPrimaryVerification === true;
    const nextVerifiedSsoAt = clearVerif ? null : (existing.lastVerifiedSsoAt ?? null);
    const nextVerifiedAdminSsoAt = clearVerif ? null : (existing.lastVerifiedAdminSsoAt ?? null);
    const nextVerifiedAdminSsoEmail = clearVerif
      ? null
      : (existing.lastVerifiedAdminSsoEmail ?? null);

    db.prepare(
      `UPDATE idp_sources
       SET name = ?, provider = ?, is_primary = 1,
           entra_tenant_id = ?, entra_client_id = ?, entra_issuer_url = ?,
           gcp_client_id = ?, gcp_domain = ?, gcp_customer_id = ?,
           oidc_issuer_url = ?, oidc_client_id = ?, oidc_groups_claim = ?,
           oidc_scopes = ?, oidc_acr_values = ?, oidc_citizen_id_claim = ?,
           saml_entity_id = ?, saml_sso_url = ?, saml_certificate_pem = ?,
           saml_metadata_url = ?, saml_allow_idp_initiated = ?,
           allow_local_self_registration = ?, unmapped_user_policy = ?, role_management_mode = ?, default_team_id = ?,
           sync_interval_minutes = ?, auto_offboard_enabled = ?,
           last_verified_sso_at = ?, last_verified_admin_sso_at = ?, last_verified_admin_sso_email = ?,
           last_live_test_at = ?, last_live_test_status = ?, last_live_test_summary = ?,
           last_sync_at = ?, last_sync_mode = ?, last_sync_groups_discovered = ?,
           last_offboard_skipped_reason = ?, last_sync_failed_at = ?, last_sync_error = ?, updated_at = ?
       WHERE source_id = ?`,
    ).run(
      nextName,
      cfg.activeProvider,
      cfg.entraTenantId,
      cfg.entraClientId,
      cfg.entraIssuerUrl,
      cfg.gcpClientId,
      cfg.gcpDomain,
      cfg.gcpCustomerId,
      cfg.oidcIssuerUrl,
      cfg.oidcClientId,
      cfg.oidcGroupsClaim,
      cfg.oidcScopes ?? '',
      cfg.oidcAcrValues ?? '',
      cfg.oidcCitizenIdClaim ?? '',
      nextSamlEntityId,
      nextSamlSsoUrl,
      nextSamlCert,
      nextSamlMetadataUrl,
      nextSamlAllowIdpInitiated ? 1 : 0,
      cfg.allowLocalSelfRegistration ? 1 : 0,
      cfg.unmappedUserPolicy,
      cfg.roleManagementMode ?? 'platform_managed',
      cfg.defaultTeamId,
      cfg.syncIntervalMinutes,
      cfg.autoOffboardEnabled ? 1 : 0,
      nextVerifiedSsoAt,
      nextVerifiedAdminSsoAt,
      nextVerifiedAdminSsoEmail,
      cfg.lastLiveTestAt ?? null,
      cfg.lastLiveTestStatus ?? null,
      cfg.lastLiveTestSummary ?? null,
      cfg.lastSyncAt ?? null,
      cfg.lastSyncMode ?? null,
      cfg.lastSyncGroupsDiscovered ?? null,
      cfg.lastOffboardSkippedReason ?? null,
      cfg.lastSyncFailedAt ?? null,
      cfg.lastSyncError ?? null,
      now,
      existing.sourceId,
    );
  }

  private syncIdpConfigFromPrimarySource(
    source: IdpSourceConfig,
    options?: { clearedVerification?: boolean },
  ): void {
    const row = this.conn()
      .prepare("SELECT * FROM idp_config WHERE id = 'default'")
      .get() as SqlRow | undefined;
    const now = source.updatedAt || new Date().toISOString();
    const current = row ? mapIdpConfigRow(row) : makeDefaultIdpConfig(now);
    const samlCert = source.samlCertificatePem ?? source.samlCertPem ?? null;
    let nextVerifiedSsoAt = source.lastVerifiedSsoAt ?? current.lastVerifiedSsoAt ?? null;
    let nextVerifiedAdminSsoAt =
      source.lastVerifiedAdminSsoAt ?? current.lastVerifiedAdminSsoAt ?? null;
    let nextVerifiedAdminSsoEmail =
      source.lastVerifiedAdminSsoEmail ?? current.lastVerifiedAdminSsoEmail ?? null;
    if (options?.clearedVerification) {
      const otherVerified = this.conn()
        .prepare(
          `SELECT last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email
           FROM idp_sources
           WHERE source_id <> ? AND enabled = 1 AND last_verified_admin_sso_at IS NOT NULL
           ORDER BY last_verified_admin_sso_at DESC
           LIMIT 1`,
        )
        .get(source.sourceId) as SqlRow | undefined;
      nextVerifiedSsoAt = otherVerified ? toNullStr(otherVerified.last_verified_sso_at) : null;
      nextVerifiedAdminSsoAt = otherVerified
        ? toNullStr(otherVerified.last_verified_admin_sso_at)
        : null;
      nextVerifiedAdminSsoEmail = otherVerified
        ? toNullStr(otherVerified.last_verified_admin_sso_email)
        : null;
    }
    const next: IdpConfig = {
      activeProvider: source.provider,
      entraTenantId: source.entraTenantId,
      entraClientId: source.entraClientId,
      entraIssuerUrl: source.entraIssuerUrl,
      gcpClientId: source.gcpClientId,
      gcpDomain: source.gcpDomain,
      gcpCustomerId: source.gcpCustomerId,
      oidcIssuerUrl: source.oidcIssuerUrl,
      oidcClientId: source.oidcClientId,
      oidcGroupsClaim: source.oidcGroupsClaim,
      oidcScopes: source.oidcScopes,
      oidcAcrValues: source.oidcAcrValues,
      oidcCitizenIdClaim: source.oidcCitizenIdClaim,
      samlEntityId: source.samlEntityId ?? null,
      samlSsoUrl: source.samlSsoUrl ?? null,
      samlCertificatePem: samlCert,
      samlCertPem: samlCert,
      samlMetadataUrl: source.samlMetadataUrl ?? null,
      samlAllowIdpInitiated: Boolean(source.samlAllowIdpInitiated),
      unmappedUserPolicy: source.unmappedUserPolicy,
      roleManagementMode:
        source.roleManagementMode ?? current.roleManagementMode ?? 'platform_managed',
      defaultTeamId: source.defaultTeamId,
      allowLocalSelfRegistration: source.allowLocalSelfRegistration,
      bootstrapAdminRetired: current.bootstrapAdminRetired,
      localAuthEnabled: !current.bootstrapAdminRetired,
      autoRedirectSso: Boolean(current.autoRedirectSso),
      requireAdminMfa: Boolean(current.requireAdminMfa),
      syncIntervalMinutes: source.syncIntervalMinutes,
      lastSyncAt: source.lastSyncAt,
      lastVerifiedSsoAt: nextVerifiedSsoAt,
      lastVerifiedAdminSsoAt: nextVerifiedAdminSsoAt,
      lastVerifiedAdminSsoEmail: nextVerifiedAdminSsoEmail,
      lastSyncMode: source.lastSyncMode,
      lastSyncGroupsDiscovered: source.lastSyncGroupsDiscovered,
      lastOffboardSkippedReason: source.lastOffboardSkippedReason,
      lastSyncFailedAt: source.lastSyncFailedAt ?? null,
      lastSyncError: source.lastSyncError ?? null,
      lastLiveTestAt: source.lastLiveTestAt,
      lastLiveTestStatus: source.lastLiveTestStatus,
      lastLiveTestSummary: source.lastLiveTestSummary,
      accountLinkingPolicy: current.accountLinkingPolicy ?? 'verified_email',
      multiIdpConflictPolicy: current.multiIdpConflictPolicy ?? 'source_priority',
      crossSourceOffboardPolicy: current.crossSourceOffboardPolicy ?? 'primary_authoritative',
      autoOffboardEnabled: source.autoOffboardEnabled,
      updatedAt: now,
    };
    this.writeIdpConfigRow(next);
  }

  public async hasIdpConfig(): Promise<boolean> {
    const row = this.conn()
      .prepare("SELECT 1 AS ok FROM idp_config WHERE id = 'default'")
      .get() as SqlRow | undefined;
    return Boolean(row);
  }

  public async getIdpConfig(): Promise<IdpConfig> {
    const row = this.conn()
      .prepare("SELECT * FROM idp_config WHERE id = 'default'")
      .get() as SqlRow | undefined;
    if (row) return mapIdpConfigRow(row);
    const now = new Date().toISOString();
    return this.upsertIdpConfig(makeDefaultIdpConfig(now));
  }

  public async upsertIdpConfig(
    input: UpdateIdpConfigInput & {
      lastSyncAt?: string | null;
      lastVerifiedSsoAt?: string | null;
      lastVerifiedAdminSsoAt?: string | null;
      lastVerifiedAdminSsoEmail?: string | null;
      lastSyncMode?: string | null;
      lastSyncGroupsDiscovered?: number | null;
      lastOffboardSkippedReason?: string | null;
      lastSyncFailedAt?: string | null;
      lastSyncError?: string | null;
    },
  ): Promise<IdpConfig> {
    return this.withTransaction(async () => {
      const row = this.conn()
        .prepare("SELECT * FROM idp_config WHERE id = 'default'")
        .get() as SqlRow | undefined;
      const now = new Date().toISOString();
      const current = row ? mapIdpConfigRow(row) : makeDefaultIdpConfig(now);

      const nextActiveProvider = input.activeProvider ?? current.activeProvider;
      const nextEntraTenantId = input.entraTenantId ?? current.entraTenantId;
      const nextEntraClientId = input.entraClientId ?? current.entraClientId;
      const nextEntraIssuerUrl = input.entraIssuerUrl ?? current.entraIssuerUrl;
      const nextGcpClientId = input.gcpClientId ?? current.gcpClientId;
      const nextOidcIssuerUrl = input.oidcIssuerUrl ?? current.oidcIssuerUrl;
      const nextOidcClientId = input.oidcClientId ?? current.oidcClientId;
      const nextSamlEntityId =
        input.samlEntityId !== undefined
          ? toTrimmedNull(input.samlEntityId)
          : (current.samlEntityId ?? null);
      const nextSamlSsoUrl =
        input.samlSsoUrl !== undefined
          ? toTrimmedNull(input.samlSsoUrl)
          : (current.samlSsoUrl ?? null);
      const nextSamlCertPem =
        input.samlCertificatePem !== undefined
          ? toTrimmedNull(input.samlCertificatePem)
          : input.samlCertPem !== undefined
            ? toTrimmedNull(input.samlCertPem)
            : (current.samlCertificatePem ?? current.samlCertPem ?? null);
      const nextSamlMetadataUrl =
        input.samlMetadataUrl !== undefined
          ? toTrimmedNull(input.samlMetadataUrl)
          : (current.samlMetadataUrl ?? null);
      const nextSamlAllowIdpInitiated =
        input.samlAllowIdpInitiated ?? Boolean(current.samlAllowIdpInitiated);

      const routingOrCertChanged =
        Boolean(row) &&
        (nextActiveProvider !== current.activeProvider ||
          nextEntraTenantId !== current.entraTenantId ||
          nextEntraClientId !== current.entraClientId ||
          nextEntraIssuerUrl !== current.entraIssuerUrl ||
          nextGcpClientId !== current.gcpClientId ||
          nextOidcIssuerUrl !== current.oidcIssuerUrl ||
          nextOidcClientId !== current.oidcClientId ||
          nextSamlEntityId !== (current.samlEntityId ?? null) ||
          nextSamlSsoUrl !== (current.samlSsoUrl ?? null) ||
          nextSamlCertPem !== (current.samlCertificatePem ?? current.samlCertPem ?? null) ||
          nextSamlMetadataUrl !== (current.samlMetadataUrl ?? null));

      const nextBootstrapAdminRetired =
        input.localAuthEnabled !== undefined && input.bootstrapAdminRetired !== undefined
          ? input.localAuthEnabled === !input.bootstrapAdminRetired
            ? input.bootstrapAdminRetired
            : input.bootstrapAdminRetired !== current.bootstrapAdminRetired
              ? input.bootstrapAdminRetired
              : !input.localAuthEnabled
          : input.localAuthEnabled !== undefined
            ? !input.localAuthEnabled
            : (input.bootstrapAdminRetired ?? current.bootstrapAdminRetired);

      const nextLastVerifiedSsoAt =
        routingOrCertChanged && input.lastVerifiedSsoAt === undefined
          ? null
          : input.lastVerifiedSsoAt !== undefined
            ? input.lastVerifiedSsoAt
            : (current.lastVerifiedSsoAt ?? null);
      const nextLastVerifiedAdminSsoAt =
        routingOrCertChanged && input.lastVerifiedAdminSsoAt === undefined
          ? null
          : input.lastVerifiedAdminSsoAt !== undefined
            ? input.lastVerifiedAdminSsoAt
            : (current.lastVerifiedAdminSsoAt ?? null);
      const nextLastVerifiedAdminSsoEmail =
        routingOrCertChanged && input.lastVerifiedAdminSsoEmail === undefined
          ? null
          : input.lastVerifiedAdminSsoEmail !== undefined
            ? input.lastVerifiedAdminSsoEmail
            : (current.lastVerifiedAdminSsoEmail ?? null);

      const next: IdpConfig = {
        activeProvider: nextActiveProvider,
        entraTenantId: nextEntraTenantId,
        entraClientId: nextEntraClientId,
        entraIssuerUrl: nextEntraIssuerUrl,
        gcpClientId: nextGcpClientId,
        gcpDomain: input.gcpDomain ?? current.gcpDomain,
        gcpCustomerId: input.gcpCustomerId ?? current.gcpCustomerId,
        oidcIssuerUrl: nextOidcIssuerUrl,
        oidcClientId: nextOidcClientId,
        oidcGroupsClaim: input.oidcGroupsClaim ?? current.oidcGroupsClaim,
        oidcScopes: input.oidcScopes ?? current.oidcScopes ?? '',
        oidcAcrValues: input.oidcAcrValues ?? current.oidcAcrValues ?? '',
        oidcCitizenIdClaim: input.oidcCitizenIdClaim ?? current.oidcCitizenIdClaim ?? '',
        samlEntityId: nextSamlEntityId,
        samlSsoUrl: nextSamlSsoUrl,
        samlCertificatePem: nextSamlCertPem,
        samlCertPem: nextSamlCertPem,
        samlMetadataUrl: nextSamlMetadataUrl,
        samlAllowIdpInitiated: nextSamlAllowIdpInitiated,
        unmappedUserPolicy: input.unmappedUserPolicy ?? current.unmappedUserPolicy,
        roleManagementMode:
          input.roleManagementMode ?? current.roleManagementMode ?? 'platform_managed',
        defaultTeamId:
          input.defaultTeamId !== undefined ? input.defaultTeamId : current.defaultTeamId,
        allowLocalSelfRegistration:
          input.allowLocalSelfRegistration ?? current.allowLocalSelfRegistration,
        bootstrapAdminRetired: nextBootstrapAdminRetired,
        localAuthEnabled: !nextBootstrapAdminRetired,
        autoRedirectSso: input.autoRedirectSso ?? Boolean(current.autoRedirectSso),
        requireAdminMfa: input.requireAdminMfa ?? Boolean(current.requireAdminMfa),
        syncIntervalMinutes: input.syncIntervalMinutes ?? current.syncIntervalMinutes,
        lastSyncAt: input.lastSyncAt !== undefined ? input.lastSyncAt : current.lastSyncAt,
        lastVerifiedSsoAt: nextLastVerifiedSsoAt,
        lastVerifiedAdminSsoAt: nextLastVerifiedAdminSsoAt,
        lastVerifiedAdminSsoEmail: nextLastVerifiedAdminSsoEmail,
        lastSyncMode:
          input.lastSyncMode !== undefined ? input.lastSyncMode : (current.lastSyncMode ?? null),
        lastSyncGroupsDiscovered:
          input.lastSyncGroupsDiscovered !== undefined
            ? input.lastSyncGroupsDiscovered
            : (current.lastSyncGroupsDiscovered ?? null),
        lastOffboardSkippedReason:
          input.lastOffboardSkippedReason !== undefined
            ? input.lastOffboardSkippedReason
            : (current.lastOffboardSkippedReason ?? null),
        lastSyncFailedAt:
          input.lastSyncFailedAt !== undefined
            ? input.lastSyncFailedAt
            : (current.lastSyncFailedAt ?? null),
        lastSyncError:
          input.lastSyncError !== undefined
            ? input.lastSyncError
            : (current.lastSyncError ?? null),
        lastLiveTestAt:
          input.lastLiveTestAt !== undefined
            ? input.lastLiveTestAt
            : (current.lastLiveTestAt ?? null),
        lastLiveTestStatus:
          input.lastLiveTestStatus !== undefined
            ? input.lastLiveTestStatus
            : (current.lastLiveTestStatus ?? null),
        lastLiveTestSummary:
          input.lastLiveTestSummary !== undefined
            ? input.lastLiveTestSummary
            : (current.lastLiveTestSummary ?? null),
        accountLinkingPolicy:
          input.accountLinkingPolicy ?? current.accountLinkingPolicy ?? 'verified_email',
        multiIdpConflictPolicy:
          input.multiIdpConflictPolicy ?? current.multiIdpConflictPolicy ?? 'source_priority',
        crossSourceOffboardPolicy:
          input.crossSourceOffboardPolicy ??
          current.crossSourceOffboardPolicy ??
          'primary_authoritative',
        autoOffboardEnabled: input.autoOffboardEnabled ?? current.autoOffboardEnabled,
        updatedAt: now,
      };

      this.writeIdpConfigRow(next);
      this.syncPrimaryIdpSourceFromConfig(next, {
        clearPrimaryVerification: routingOrCertChanged && input.lastVerifiedAdminSsoAt === undefined,
      });
      return next;
    });
  }

  public async updateIdpConfigSyncDiagnostics(
    input: UpdateIdpSyncDiagnosticsInput,
  ): Promise<IdpConfig> {
    const current = await this.getIdpConfig();
    return this.upsertIdpConfig({
      lastSyncMode: input.lastSyncMode,
      lastSyncGroupsDiscovered: input.lastSyncGroupsDiscovered,
      lastOffboardSkippedReason: input.lastOffboardSkippedReason,
      ...(input.lastSyncFailedAt !== undefined
        ? { lastSyncFailedAt: input.lastSyncFailedAt }
        : {}),
      ...(input.lastSyncError !== undefined ? { lastSyncError: input.lastSyncError } : {}),
      ...(input.lastSyncAt !== undefined
        ? { lastSyncAt: input.lastSyncAt }
        : { lastSyncAt: current.lastSyncAt }),
    });
  }

  public async recordVerifiedAdminSsoLogin(
    email: string,
    atIso = new Date().toISOString(),
    sourceId?: string | null,
  ): Promise<IdpConfig> {
    const trimmedSourceId = sourceId?.trim() || null;
    if (trimmedSourceId) {
      await this.recordIdpSourceSsoVerification(trimmedSourceId, {
        verifiedAt: atIso,
        isOrgAdmin: true,
        email,
      });
      return this.getIdpConfig();
    }
    return this.withTransaction(async () => {
      await this.getIdpConfig();
      const normalizedEmail = email.trim().toLowerCase();
      const updatedCfg = await this.upsertIdpConfig({
        lastVerifiedSsoAt: atIso,
        lastVerifiedAdminSsoEmail: normalizedEmail,
        lastVerifiedAdminSsoAt: atIso,
      });
      const db = this.conn();
      const targetExternalSource = db
        .prepare(
          `SELECT source_id FROM idp_sources
           WHERE enabled = 1 AND provider IN ('gcp_cloud_identity', 'entra_id', 'generic_oidc', 'saml_sso')
           ORDER BY is_primary DESC, priority ASC, created_at ASC
           LIMIT 1`,
        )
        .get() as SqlRow | undefined;
      if (targetExternalSource) {
        db.prepare(
          `UPDATE idp_sources
           SET last_verified_sso_at = ?, last_verified_admin_sso_at = ?,
               last_verified_admin_sso_email = ?, updated_at = ?
           WHERE source_id = ?`,
        ).run(atIso, atIso, normalizedEmail, atIso, toStr(targetExternalSource.source_id));
      }
      return updatedCfg;
    });
  }

  public async recordIdpSourceSsoVerification(
    sourceId: string,
    input: RecordIdpSourceSsoVerificationInput,
  ): Promise<IdpSourceConfig | null> {
    return this.withTransaction(async () => {
      const existing = await this.getIdpSource(sourceId);
      if (!existing) return null;
      const verifiedAt = input.verifiedAt ?? new Date().toISOString();
      const normalizedEmail = input.email.trim().toLowerCase();
      const db = this.conn();

      if (input.isOrgAdmin) {
        db.prepare(
          `UPDATE idp_sources
           SET last_verified_sso_at = ?, last_verified_admin_sso_at = ?,
               last_verified_admin_sso_email = ?, updated_at = ?
           WHERE source_id = ?`,
        ).run(verifiedAt, verifiedAt, normalizedEmail, verifiedAt, sourceId);

        await this.getIdpConfig();
        db.prepare(
          `UPDATE idp_config
           SET last_verified_sso_at = ?, last_verified_admin_sso_at = ?,
               last_verified_admin_sso_email = ?, updated_at = ?
           WHERE id = 'default'`,
        ).run(verifiedAt, verifiedAt, normalizedEmail, verifiedAt);
      } else {
        db.prepare(
          `UPDATE idp_sources
           SET last_verified_sso_at = ?, updated_at = ?
           WHERE source_id = ?`,
        ).run(verifiedAt, verifiedAt, sourceId);

        await this.getIdpConfig();
        db.prepare(
          `UPDATE idp_config
           SET last_verified_sso_at = ?, updated_at = ?
           WHERE id = 'default'`,
        ).run(verifiedAt, verifiedAt);
      }

      return this.getIdpSource(sourceId);
    });
  }

  public async recordIdpLiveTestResult(
    input: RecordIdpLiveTestResultInput,
  ): Promise<IdpConfig> {
    return this.withTransaction(async () => {
      const trimmedSourceId = input.sourceId?.trim() || null;
      if (trimmedSourceId) {
        await this.getIdpConfig();
        const existingSource = await this.getIdpSource(trimmedSourceId);
        if (existingSource) {
          await this.updateIdpSource(existingSource.sourceId, {
            lastLiveTestAt: input.testedAt,
            lastLiveTestStatus: input.status,
            lastLiveTestSummary: input.summary,
          });
        }
        return this.getIdpConfig();
      }
      return this.upsertIdpConfig({
        lastLiveTestAt: input.testedAt,
        lastLiveTestStatus: input.status,
        lastLiveTestSummary: input.summary,
      });
    });
  }

  public async listIdpSources(): Promise<IdpSourceConfig[]> {
    const rows = this.conn()
      .prepare(
        `SELECT * FROM idp_sources
         ORDER BY is_primary DESC, priority ASC, created_at ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapIdpSourceRow);
  }

  public async getIdpSource(sourceId: string): Promise<IdpSourceConfig | null> {
    const row = this.conn()
      .prepare('SELECT * FROM idp_sources WHERE source_id = ?')
      .get(sourceId) as SqlRow | undefined;
    return row ? mapIdpSourceRow(row) : null;
  }

  public async createIdpSource(input: CreateIdpSourceInput): Promise<IdpSourceConfig> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const now = new Date().toISOString();
      const sourceId = input.sourceId?.trim() || slugify('idp', input.name);
      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM idp_sources')
        .get() as SqlRow | undefined;
      const existingCount = toNum(countRow?.cnt, 0);
      const isPrimary = input.isPrimary ?? existingCount === 0;
      const allowedDomains = normalizeAllowedDomains(input.allowedDomains);
      let roleManagementMode: IdpRoleManagementMode;
      if (input.roleManagementMode) {
        roleManagementMode = input.roleManagementMode;
      } else {
        const cfgRow = db
          .prepare("SELECT role_management_mode FROM idp_config WHERE id = 'default'")
          .get() as SqlRow | undefined;
        roleManagementMode = cfgRow
          ? toIdpRoleManagementMode(cfgRow.role_management_mode)
          : 'platform_managed';
      }

      if (isPrimary) {
        db.prepare('UPDATE idp_sources SET is_primary = 0, updated_at = ? WHERE is_primary = 1').run(
          now,
        );
      }

      const samlCert = toTrimmedNull(
        input.samlCertificatePem ?? input.samlCertPem ?? null,
      );

      db.prepare(
        `INSERT INTO idp_sources (
           source_id, name, provider, enabled, is_primary, priority,
           allowed_domains_json, entra_tenant_id, entra_client_id, entra_issuer_url,
           gcp_client_id, gcp_domain, gcp_customer_id,
           oidc_issuer_url, oidc_client_id, oidc_groups_claim,
           oidc_scopes, oidc_acr_values, oidc_citizen_id_claim,
           saml_entity_id, saml_sso_url, saml_certificate_pem, saml_metadata_url, saml_allow_idp_initiated,
           client_secret_ref, scim_enabled,
           allow_local_self_registration, unmapped_user_policy, role_management_mode, default_team_id,
           sync_interval_minutes, auto_offboard_enabled,
           last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email,
           last_live_test_at, last_live_test_status, last_live_test_summary,
           last_sync_at, last_sync_mode, last_sync_groups_discovered, last_offboard_skipped_reason,
           created_at, updated_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?
         )`,
      ).run(
        sourceId,
        input.name,
        input.provider,
        (input.enabled ?? true) ? 1 : 0,
        isPrimary ? 1 : 0,
        input.priority ?? 100,
        JSON.stringify(allowedDomains),
        input.entraTenantId ?? '',
        input.entraClientId ?? '',
        input.entraIssuerUrl ?? '',
        input.gcpClientId ?? '',
        input.gcpDomain ?? '',
        input.gcpCustomerId ?? '',
        input.oidcIssuerUrl ?? '',
        input.oidcClientId ?? '',
        input.oidcGroupsClaim?.trim() || 'groups',
        input.oidcScopes ?? '',
        input.oidcAcrValues ?? '',
        input.oidcCitizenIdClaim ?? '',
        toTrimmedNull(input.samlEntityId),
        toTrimmedNull(input.samlSsoUrl),
        samlCert,
        toTrimmedNull(input.samlMetadataUrl),
        (input.samlAllowIdpInitiated ?? false) ? 1 : 0,
        toTrimmedNull(input.clientSecretRef),
        (input.scimEnabled ?? false) ? 1 : 0,
        (input.allowLocalSelfRegistration ?? false) ? 1 : 0,
        input.unmappedUserPolicy ?? 'deny',
        roleManagementMode,
        input.defaultTeamId ?? null,
        input.syncIntervalMinutes ?? 15,
        (input.autoOffboardEnabled ?? false) ? 1 : 0,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        now,
        now,
      );

      const created = (await this.getIdpSource(sourceId))!;
      if (created.isPrimary) {
        this.syncIdpConfigFromPrimarySource(created);
      }
      return created;
    });
  }

  public async updateIdpSource(
    sourceId: string,
    patch: UpdateIdpSourcePatch,
  ): Promise<IdpSourceConfig | null> {
    return this.withTransaction(async () => {
      const existing = await this.getIdpSource(sourceId);
      if (!existing) return null;
      const db = this.conn();
      const now = new Date().toISOString();

      let nextIsPrimary = existing.isPrimary;
      let promotedOtherId: string | null = null;

      if (patch.isPrimary === true) {
        db.prepare(
          'UPDATE idp_sources SET is_primary = 0, updated_at = ? WHERE source_id <> ? AND is_primary = 1',
        ).run(now, sourceId);
        nextIsPrimary = true;
      } else if (patch.isPrimary === false && existing.isPrimary) {
        const replacement =
          (db
            .prepare(
              `SELECT source_id FROM idp_sources
               WHERE source_id <> ? AND enabled = 1
               ORDER BY priority ASC, created_at ASC
               LIMIT 1`,
            )
            .get(sourceId) as SqlRow | undefined) ??
          (db
            .prepare(
              `SELECT source_id FROM idp_sources
               WHERE source_id <> ?
               ORDER BY priority ASC, created_at ASC
               LIMIT 1`,
            )
            .get(sourceId) as SqlRow | undefined);
        if (replacement) {
          promotedOtherId = toStr(replacement.source_id);
          db.prepare('UPDATE idp_sources SET is_primary = 1, updated_at = ? WHERE source_id = ?').run(
            now,
            promotedOtherId,
          );
          nextIsPrimary = false;
        } else {
          // Cannot demote the only configured source
          nextIsPrimary = true;
        }
      }

      const nextAllowedDomains =
        patch.allowedDomains !== undefined
          ? normalizeAllowedDomains(patch.allowedDomains)
          : existing.allowedDomains;

      const nextProvider = patch.provider ?? existing.provider;
      const nextEntraTenantId = patch.entraTenantId ?? existing.entraTenantId;
      const nextEntraClientId = patch.entraClientId ?? existing.entraClientId;
      const nextEntraIssuerUrl = patch.entraIssuerUrl ?? existing.entraIssuerUrl;
      const nextGcpClientId = patch.gcpClientId ?? existing.gcpClientId;
      const nextOidcIssuerUrl = patch.oidcIssuerUrl ?? existing.oidcIssuerUrl;
      const nextOidcClientId = patch.oidcClientId ?? existing.oidcClientId;
      const nextSamlEntityId =
        patch.samlEntityId !== undefined
          ? toTrimmedNull(patch.samlEntityId)
          : (existing.samlEntityId ?? null);
      const nextSamlSsoUrl =
        patch.samlSsoUrl !== undefined
          ? toTrimmedNull(patch.samlSsoUrl)
          : (existing.samlSsoUrl ?? null);
      const nextSamlCertPem =
        patch.samlCertificatePem !== undefined
          ? toTrimmedNull(patch.samlCertificatePem)
          : patch.samlCertPem !== undefined
            ? toTrimmedNull(patch.samlCertPem)
            : (existing.samlCertificatePem ?? existing.samlCertPem ?? null);
      const nextSamlMetadataUrl =
        patch.samlMetadataUrl !== undefined
          ? toTrimmedNull(patch.samlMetadataUrl)
          : (existing.samlMetadataUrl ?? null);
      const nextSamlAllowIdpInitiated =
        patch.samlAllowIdpInitiated ?? Boolean(existing.samlAllowIdpInitiated);

      const routingOrCertChanged =
        nextProvider !== existing.provider ||
        nextEntraTenantId !== existing.entraTenantId ||
        nextEntraClientId !== existing.entraClientId ||
        nextEntraIssuerUrl !== existing.entraIssuerUrl ||
        nextGcpClientId !== existing.gcpClientId ||
        nextOidcIssuerUrl !== existing.oidcIssuerUrl ||
        nextOidcClientId !== existing.oidcClientId ||
        nextSamlEntityId !== (existing.samlEntityId ?? null) ||
        nextSamlSsoUrl !== (existing.samlSsoUrl ?? null) ||
        nextSamlCertPem !== (existing.samlCertificatePem ?? existing.samlCertPem ?? null) ||
        nextSamlMetadataUrl !== (existing.samlMetadataUrl ?? null);

      const nextLastVerifiedSsoAt = routingOrCertChanged
        ? null
        : patch.lastVerifiedSsoAt !== undefined
          ? patch.lastVerifiedSsoAt
          : (existing.lastVerifiedSsoAt ?? null);
      const nextLastVerifiedAdminSsoAt = routingOrCertChanged
        ? null
        : patch.lastVerifiedAdminSsoAt !== undefined
          ? patch.lastVerifiedAdminSsoAt
          : (existing.lastVerifiedAdminSsoAt ?? null);
      const nextLastVerifiedAdminSsoEmail = routingOrCertChanged
        ? null
        : patch.lastVerifiedAdminSsoEmail !== undefined
          ? patch.lastVerifiedAdminSsoEmail
          : (existing.lastVerifiedAdminSsoEmail ?? null);

      db.prepare(
        `UPDATE idp_sources
         SET name = ?, provider = ?, enabled = ?, is_primary = ?, priority = ?,
             allowed_domains_json = ?, entra_tenant_id = ?, entra_client_id = ?, entra_issuer_url = ?,
             gcp_client_id = ?, gcp_domain = ?, gcp_customer_id = ?,
             oidc_issuer_url = ?, oidc_client_id = ?, oidc_groups_claim = ?,
             oidc_scopes = ?, oidc_acr_values = ?, oidc_citizen_id_claim = ?,
             saml_entity_id = ?, saml_sso_url = ?, saml_certificate_pem = ?,
             saml_metadata_url = ?, saml_allow_idp_initiated = ?,
             client_secret_ref = ?, scim_enabled = ?,
             allow_local_self_registration = ?, unmapped_user_policy = ?, role_management_mode = ?, default_team_id = ?,
             sync_interval_minutes = ?, auto_offboard_enabled = ?,
             last_verified_sso_at = ?, last_verified_admin_sso_at = ?, last_verified_admin_sso_email = ?,
             last_live_test_at = ?, last_live_test_status = ?, last_live_test_summary = ?,
             last_sync_at = ?, last_sync_mode = ?, last_sync_groups_discovered = ?,
             last_offboard_skipped_reason = ?, last_sync_failed_at = ?, last_sync_error = ?, updated_at = ?
         WHERE source_id = ?`,
      ).run(
        patch.name ?? existing.name,
        nextProvider,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        nextIsPrimary ? 1 : 0,
        patch.priority ?? existing.priority,
        JSON.stringify(nextAllowedDomains),
        nextEntraTenantId,
        nextEntraClientId,
        nextEntraIssuerUrl,
        nextGcpClientId,
        patch.gcpDomain ?? existing.gcpDomain,
        patch.gcpCustomerId ?? existing.gcpCustomerId,
        nextOidcIssuerUrl,
        nextOidcClientId,
        patch.oidcGroupsClaim !== undefined
          ? patch.oidcGroupsClaim.trim() || 'groups'
          : existing.oidcGroupsClaim,
        patch.oidcScopes ?? existing.oidcScopes,
        patch.oidcAcrValues ?? existing.oidcAcrValues,
        patch.oidcCitizenIdClaim ?? existing.oidcCitizenIdClaim,
        nextSamlEntityId,
        nextSamlSsoUrl,
        nextSamlCertPem,
        nextSamlMetadataUrl,
        nextSamlAllowIdpInitiated ? 1 : 0,
        patch.clientSecretRef !== undefined
          ? toTrimmedNull(patch.clientSecretRef)
          : (existing.clientSecretRef ?? null),
        (patch.scimEnabled ?? existing.scimEnabled ?? false) ? 1 : 0,
        (patch.allowLocalSelfRegistration ?? existing.allowLocalSelfRegistration) ? 1 : 0,
        patch.unmappedUserPolicy ?? existing.unmappedUserPolicy,
        patch.roleManagementMode ?? existing.roleManagementMode ?? 'platform_managed',
        patch.defaultTeamId !== undefined ? patch.defaultTeamId : existing.defaultTeamId,
        patch.syncIntervalMinutes ?? existing.syncIntervalMinutes,
        (patch.autoOffboardEnabled ?? existing.autoOffboardEnabled) ? 1 : 0,
        nextLastVerifiedSsoAt,
        nextLastVerifiedAdminSsoAt,
        nextLastVerifiedAdminSsoEmail,
        patch.lastLiveTestAt !== undefined ? patch.lastLiveTestAt : existing.lastLiveTestAt,
        patch.lastLiveTestStatus !== undefined
          ? patch.lastLiveTestStatus
          : existing.lastLiveTestStatus,
        patch.lastLiveTestSummary !== undefined
          ? patch.lastLiveTestSummary
          : existing.lastLiveTestSummary,
        patch.lastSyncAt !== undefined ? patch.lastSyncAt : existing.lastSyncAt,
        patch.lastSyncMode !== undefined ? patch.lastSyncMode : existing.lastSyncMode,
        patch.lastSyncGroupsDiscovered !== undefined
          ? patch.lastSyncGroupsDiscovered
          : existing.lastSyncGroupsDiscovered,
        patch.lastOffboardSkippedReason !== undefined
          ? patch.lastOffboardSkippedReason
          : existing.lastOffboardSkippedReason,
        patch.lastSyncFailedAt !== undefined
          ? patch.lastSyncFailedAt
          : (existing.lastSyncFailedAt ?? null),
        patch.lastSyncError !== undefined
          ? patch.lastSyncError
          : (existing.lastSyncError ?? null),
        now,
        sourceId,
      );

      const updated = (await this.getIdpSource(sourceId))!;
      if (updated.isPrimary) {
        this.syncIdpConfigFromPrimarySource(updated, {
          clearedVerification: routingOrCertChanged,
        });
      } else if (promotedOtherId) {
        const promoted = await this.getIdpSource(promotedOtherId);
        if (promoted) {
          this.syncIdpConfigFromPrimarySource(promoted);
        }
      }
      return updated;
    });
  }

  public async setIdpSourceScimTokenHash(
    sourceId: string,
    tokenHash: string | null,
  ): Promise<IdpSourceConfig | null> {
    const now = new Date().toISOString();
    const normalizedHash = toTrimmedNull(tokenHash);
    const result = this.conn()
      .prepare('UPDATE idp_sources SET scim_token_hash = ?, updated_at = ? WHERE source_id = ?')
      .run(normalizedHash, now, sourceId);
    if (Number(result.changes) === 0) return null;
    return this.getIdpSource(sourceId);
  }

  public async findIdpSourceByScimTokenHash(tokenHash: string): Promise<IdpSourceConfig | null> {
    const trimmed = tokenHash.trim();
    if (!trimmed) return null;
    const row = this.conn()
      .prepare(
        'SELECT * FROM idp_sources WHERE scim_token_hash IS NOT NULL AND scim_token_hash = ? LIMIT 1',
      )
      .get(trimmed) as SqlRow | undefined;
    if (!row) return null;
    const stored = toStr(row.scim_token_hash);
    const bufA = Buffer.from(trimmed, 'utf8');
    const bufB = Buffer.from(stored, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return null;
    }
    return mapIdpSourceRow(row);
  }

  public async deleteIdpSource(sourceId: string): Promise<boolean> {
    return this.withTransaction(async () => {
      const existing = await this.getIdpSource(sourceId);
      if (!existing) return false;

      const allSources = await this.listIdpSources();
      if (allSources.length <= 1) {
        const err = new Error(
          'Cannot delete the only configured identity provider source.',
        ) as Error & { code?: string };
        err.code = 'CANNOT_DELETE_LAST_IDP_SOURCE';
        throw err;
      }

      const db = this.conn();
      const now = new Date().toISOString();
      const remaining = allSources.filter((s) => s.sourceId !== sourceId);
      const nextPrimaryCandidate = existing.isPrimary
        ? (remaining.find((s) => s.enabled) ?? remaining[0] ?? null)
        : null;

      db.prepare('UPDATE idp_group_mappings SET source_id = NULL WHERE source_id = ?').run(
        sourceId,
      );
      db.prepare(
        'UPDATE user_identities SET source_id = NULL, updated_at = ? WHERE source_id = ?',
      ).run(now, sourceId);
      db.prepare(
        'UPDATE users SET authoritative_source_id = NULL, updated_at = ? WHERE authoritative_source_id = ?',
      ).run(now, sourceId);

      const result = db.prepare('DELETE FROM idp_sources WHERE source_id = ?').run(sourceId);

      const hadVerification = Boolean(
        existing.lastVerifiedAdminSsoAt || existing.lastVerifiedSsoAt,
      );

      if (nextPrimaryCandidate) {
        db.prepare('UPDATE idp_sources SET is_primary = 1, updated_at = ? WHERE source_id = ?').run(
          now,
          nextPrimaryCandidate.sourceId,
        );
        const promoted = await this.getIdpSource(nextPrimaryCandidate.sourceId);
        if (promoted) {
          this.syncIdpConfigFromPrimarySource(promoted, {
            clearedVerification: hadVerification && !promoted.lastVerifiedAdminSsoAt,
          });
        }
      } else if (hadVerification) {
        const otherVerified = db
          .prepare(
            `SELECT last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email
             FROM idp_sources
             WHERE enabled = 1 AND last_verified_admin_sso_at IS NOT NULL
             ORDER BY last_verified_admin_sso_at DESC
             LIMIT 1`,
          )
          .get() as SqlRow | undefined;
        db.prepare(
          `UPDATE idp_config
           SET last_verified_sso_at = ?, last_verified_admin_sso_at = ?,
               last_verified_admin_sso_email = ?, updated_at = ?
           WHERE id = 'default'`,
        ).run(
          otherVerified ? toNullStr(otherVerified.last_verified_sso_at) : null,
          otherVerified ? toNullStr(otherVerified.last_verified_admin_sso_at) : null,
          otherVerified ? toNullStr(otherVerified.last_verified_admin_sso_email) : null,
          now,
        );
      }

      return Number(result.changes) > 0;
    });
  }

  public async listUserIdentities(
    userIdOrFilter?: string | { userIds?: readonly string[] },
  ): Promise<UserIdentityLink[]> {
    if (typeof userIdOrFilter === 'string') {
      const rows = this.conn()
        .prepare(
          `SELECT ui.*, s.name AS source_name
           FROM user_identities ui
           LEFT JOIN idp_sources s ON s.source_id = ui.source_id
           WHERE ui.user_id = ?
           ORDER BY ui.is_authoritative DESC, ui.created_at ASC`,
        )
        .all(userIdOrFilter) as SqlRow[];
      return rows.map(mapUserIdentityRow);
    }
    if (userIdOrFilter && Array.isArray(userIdOrFilter.userIds)) {
      const uniqueIds = Array.from(
        new Set(userIdOrFilter.userIds.map((id) => id.trim()).filter(Boolean)),
      );
      if (uniqueIds.length === 0) return [];
      const results: UserIdentityLink[] = [];
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.conn()
          .prepare(
            `SELECT ui.*, s.name AS source_name
             FROM user_identities ui
             LEFT JOIN idp_sources s ON s.source_id = ui.source_id
             WHERE ui.user_id IN (${placeholders})
             ORDER BY ui.user_id ASC, ui.is_authoritative DESC, ui.created_at ASC`,
          )
          .all(...chunk) as SqlRow[];
        for (const row of rows) {
          results.push(mapUserIdentityRow(row));
        }
      }
      return results;
    }
    const rows = this.conn()
      .prepare(
        `SELECT ui.*, s.name AS source_name
         FROM user_identities ui
         LEFT JOIN idp_sources s ON s.source_id = ui.source_id
         ORDER BY ui.user_id ASC, ui.is_authoritative DESC, ui.created_at ASC
         LIMIT ?`,
      )
      .all(20_000) as SqlRow[];
    return rows.map(mapUserIdentityRow);
  }

  public async getUserIdentityByProviderSubject(
    provider: IdpProvider,
    subject: string,
  ): Promise<UserIdentityLink | null> {
    const row = this.conn()
      .prepare(
        `SELECT ui.*, s.name AS source_name
         FROM user_identities ui
         LEFT JOIN idp_sources s ON s.source_id = ui.source_id
         WHERE ui.idp_provider = ? AND ui.idp_subject = ?`,
      )
      .get(provider, subject) as SqlRow | undefined;
    return row ? mapUserIdentityRow(row) : null;
  }

  public async upsertUserIdentity(input: UpsertUserIdentityInput): Promise<UserIdentityLink> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const now = new Date().toISOString();
      const subject = input.idpSubject.trim();
      const normalizedEmail = input.externalEmail.trim().toLowerCase();
      const allowRelink = input.allowRelink === true;
      const incomingSourceId =
        input.sourceId !== undefined ? (input.sourceId?.trim() || null) : undefined;
      const existing = await this.getUserIdentityByProviderSubject(input.idpProvider, subject);
      if (existing && !allowRelink) {
        const userChanged = existing.userId !== input.userId;
        const sourceChanged =
          Boolean(existing.sourceId) &&
          Boolean(incomingSourceId) &&
          existing.sourceId !== incomingSourceId;
        if (userChanged || sourceChanged) {
          const conflictErr = new Error(
            `Identity (${input.idpProvider}, ${subject}) is already linked to another user or identity source`,
          ) as Error & { code: string; statusCode: number };
          conflictErr.code = 'IDENTITY_LINK_CONFLICT';
          conflictErr.statusCode = 409;
          throw conflictErr;
        }
      }
      const identityId = existing?.identityId ?? crypto.randomUUID();
      const sourceId =
        incomingSourceId !== undefined ? incomingSourceId : (existing?.sourceId ?? null);
      const emailVerified = input.emailVerified ?? existing?.emailVerified ?? true;
      const isAuthoritative = input.isAuthoritative ?? existing?.isAuthoritative ?? false;
      const status: UserIdentityLinkStatus = input.status ?? existing?.status ?? 'active';
      const lastGroups =
        input.lastGroups !== undefined
          ? Array.from(new Set(input.lastGroups.map((g) => g.trim()).filter(Boolean)))
          : (existing?.lastGroups ?? []);
      const lastSeenAt = input.lastSeenAt ?? now;
      const createdAt = existing?.createdAt ?? now;

      if (isAuthoritative) {
        db.prepare(
          `UPDATE user_identities
           SET is_authoritative = 0, updated_at = ?
           WHERE user_id = ? AND identity_id <> ? AND is_authoritative = 1`,
        ).run(now, input.userId, identityId);
      }

      const upsertSql = allowRelink
        ? `INSERT INTO user_identities (
             identity_id, user_id, source_id, idp_provider, idp_subject,
             external_email, email_verified, is_authoritative, status,
             last_groups_json, last_seen_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(idp_provider, idp_subject) DO UPDATE SET
             user_id = excluded.user_id,
             source_id = excluded.source_id,
             external_email = excluded.external_email,
             email_verified = excluded.email_verified,
             is_authoritative = excluded.is_authoritative,
             status = excluded.status,
             last_groups_json = excluded.last_groups_json,
             last_seen_at = excluded.last_seen_at,
             updated_at = excluded.updated_at`
        : `INSERT INTO user_identities (
             identity_id, user_id, source_id, idp_provider, idp_subject,
             external_email, email_verified, is_authoritative, status,
             last_groups_json, last_seen_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(idp_provider, idp_subject) DO UPDATE SET
             source_id = COALESCE(user_identities.source_id, excluded.source_id),
             external_email = excluded.external_email,
             email_verified = excluded.email_verified,
             is_authoritative = excluded.is_authoritative,
             status = excluded.status,
             last_groups_json = excluded.last_groups_json,
             last_seen_at = excluded.last_seen_at,
             updated_at = excluded.updated_at
           WHERE user_identities.user_id = excluded.user_id
             AND (
               user_identities.source_id IS NULL
               OR excluded.source_id IS NULL
               OR user_identities.source_id = excluded.source_id
             )`;
      const upsertInfo = db.prepare(upsertSql).run(
        identityId,
        input.userId,
        sourceId,
        input.idpProvider,
        subject,
        normalizedEmail,
        emailVerified ? 1 : 0,
        isAuthoritative ? 1 : 0,
        status,
        JSON.stringify(lastGroups),
        lastSeenAt,
        createdAt,
        now,
      );
      if (!allowRelink && Number(upsertInfo.changes) === 0) {
        const conflictErr = new Error(
          `Identity (${input.idpProvider}, ${subject}) is already linked to another user or identity source`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'IDENTITY_LINK_CONFLICT';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      return (await this.getUserIdentityByProviderSubject(input.idpProvider, subject))!;
    });
  }

  public async updateUserIdentityStatus(
    identityId: string,
    patch: UpdateUserIdentityStatusPatch,
  ): Promise<UserIdentityLink | null> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const row = db
        .prepare(
          `SELECT ui.*, s.name AS source_name
           FROM user_identities ui
           LEFT JOIN idp_sources s ON s.source_id = ui.source_id
           WHERE ui.identity_id = ?`,
        )
        .get(identityId) as SqlRow | undefined;
      if (!row) return null;

      const existing = mapUserIdentityRow(row);
      const now = new Date().toISOString();
      const nextStatus: UserIdentityLinkStatus = patch.status ?? existing.status;
      const nextIsAuthoritative = patch.isAuthoritative ?? existing.isAuthoritative;
      const nextLastGroups =
        patch.lastGroups !== undefined
          ? Array.from(new Set(patch.lastGroups.map((g) => g.trim()).filter(Boolean)))
          : existing.lastGroups;
      const nextLastSeenAt = patch.lastSeenAt ?? existing.lastSeenAt;

      if (patch.isAuthoritative === true) {
        db.prepare(
          `UPDATE user_identities
           SET is_authoritative = 0, updated_at = ?
           WHERE user_id = ? AND identity_id <> ? AND is_authoritative = 1`,
        ).run(now, existing.userId, identityId);
      }

      db.prepare(
        `UPDATE user_identities
         SET status = ?, is_authoritative = ?, last_groups_json = ?, last_seen_at = ?, updated_at = ?
         WHERE identity_id = ?`,
      ).run(
        nextStatus,
        nextIsAuthoritative ? 1 : 0,
        JSON.stringify(nextLastGroups),
        nextLastSeenAt,
        now,
        identityId,
      );

      const updatedRow = db
        .prepare(
          `SELECT ui.*, s.name AS source_name
           FROM user_identities ui
           LEFT JOIN idp_sources s ON s.source_id = ui.source_id
           WHERE ui.identity_id = ?`,
        )
        .get(identityId) as SqlRow | undefined;
      return updatedRow ? mapUserIdentityRow(updatedRow) : null;
    });
  }

  public async deleteUserIdentity(identityId: string): Promise<boolean> {
    const result = this.conn()
      .prepare('DELETE FROM user_identities WHERE identity_id = ?')
      .run(identityId);
    return Number(result.changes) > 0;
  }

  public async listIdpGroupMappings(): Promise<IdpGroupMapping[]> {
    const rows = this.conn()
      .prepare(
        `SELECT m.*, b.name AS bu_name, t.name AS team_name
         FROM idp_group_mappings m
         LEFT JOIN business_units b ON b.bu_id = m.bu_id
         LEFT JOIN teams t ON t.team_id = m.team_id
         ORDER BY m.priority ASC, m.idp_group_name ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapMappingRow);
  }

  public async getIdpGroupMapping(mappingId: string): Promise<IdpGroupMapping | null> {
    const row = this.conn()
      .prepare(
        `SELECT m.*, b.name AS bu_name, t.name AS team_name
         FROM idp_group_mappings m
         LEFT JOIN business_units b ON b.bu_id = m.bu_id
         LEFT JOIN teams t ON t.team_id = m.team_id
         WHERE m.mapping_id = ?`,
      )
      .get(mappingId) as SqlRow | undefined;
    return row ? mapMappingRow(row) : null;
  }

  public async createIdpGroupMapping(
    input: CreateIdpGroupMappingInput & { mappingId?: string },
  ): Promise<IdpGroupMapping> {
    const mappingId = input.mappingId ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const sourceId = input.sourceId?.trim() || null;
    this.conn()
      .prepare(
        `INSERT INTO idp_group_mappings (
           mapping_id, source_id, idp_provider, idp_group_id, idp_group_name,
           org_id, bu_id, team_id, assigned_role, priority, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        mappingId,
        sourceId,
        input.idpProvider,
        input.idpGroupId,
        input.idpGroupName,
        input.orgId,
        input.buId,
        input.teamId,
        input.assignedRole ?? 'developer',
        input.priority ?? 100,
        now,
      );
    return (await this.getIdpGroupMapping(mappingId))!;
  }

  public async updateIdpGroupMapping(
    mappingId: string,
    input: UpdateIdpGroupMappingInput,
  ): Promise<IdpGroupMapping | null> {
    const existing = await this.getIdpGroupMapping(mappingId);
    if (!existing) return null;
    const nextSourceId =
      input.sourceId !== undefined
        ? (input.sourceId?.trim() || null)
        : (existing.sourceId ?? null);
    this.conn()
      .prepare(
        `UPDATE idp_group_mappings
         SET source_id = ?, idp_group_name = ?, bu_id = ?, team_id = ?, assigned_role = ?, priority = ?
         WHERE mapping_id = ?`,
      )
      .run(
        nextSourceId,
        input.idpGroupName ?? existing.idpGroupName,
        input.buId ?? existing.buId,
        input.teamId ?? existing.teamId,
        input.assignedRole ?? existing.assignedRole,
        input.priority ?? existing.priority,
        mappingId,
      );
    return this.getIdpGroupMapping(mappingId);
  }

  public async deleteIdpGroupMapping(mappingId: string): Promise<boolean> {
    const result = this.conn()
      .prepare('DELETE FROM idp_group_mappings WHERE mapping_id = ?')
      .run(mappingId);
    return Number(result.changes) > 0;
  }

  public async deleteAllIdpGroupMappings(): Promise<void> {
    this.conn().prepare('DELETE FROM idp_group_mappings').run();
  }

  // -------------------------------------------------------------------------
  // Issued Virtual Keys
  // -------------------------------------------------------------------------

  public async listIssuedKeys(filter?: {
    userId?: string;
    activeOnly?: boolean;
    authPhase?: AuthPhase;
    includeEvaluationKeys?: boolean;
  }): Promise<IssuedKey[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.userId) {
      clauses.push('k.user_id = ?');
      params.push(filter.userId);
    }
    if (filter?.authPhase === 'eval_runner') {
      clauses.push('k.is_eval_runner = 1');
    } else if (filter?.authPhase) {
      clauses.push('k.auth_phase = ? AND k.is_eval_runner = 0');
      params.push(filter.authPhase);
    } else if (!filter?.includeEvaluationKeys) {
      clauses.push('k.is_eval_runner = 0');
    }
    if (filter?.activeOnly) {
      clauses.push('k.revoked_at IS NULL AND k.expires_at > ?');
      params.push(new Date().toISOString());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.conn()
      .prepare(
        `SELECT k.*, u.email AS user_email
         FROM issued_keys k
         LEFT JOIN users u ON u.user_id = k.user_id
         ${where}
         ORDER BY k.created_at DESC
         LIMIT ?`,
      )
      .all(...params, 20_000) as SqlRow[];
    return rows.map(mapIssuedKeyRow);
  }

  public async countActiveKeysByUser(filter?: {
    userIds?: readonly string[];
    authPhase?: AuthPhase;
  }): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const nowIso = new Date().toISOString();
    if (filter?.userIds) {
      const uniqueIds = Array.from(
        new Set(filter.userIds.map((id) => id.trim()).filter(Boolean)),
      );
      if (uniqueIds.length === 0) return counts;
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const clauses = ['revoked_at IS NULL', 'expires_at > ?', `user_id IN (${placeholders})`];
        const params: string[] = [nowIso, ...chunk];
        if (filter.authPhase === 'eval_runner') {
          clauses.push('is_eval_runner = 1');
        } else if (filter.authPhase) {
          clauses.push('auth_phase = ? AND is_eval_runner = 0');
          params.push(filter.authPhase);
        } else {
          clauses.push('is_eval_runner = 0');
        }
        const rows = this.conn()
          .prepare(
            `SELECT user_id, COUNT(*) AS cnt
             FROM issued_keys
             WHERE ${clauses.join(' AND ')}
             GROUP BY user_id`,
          )
          .all(...params) as SqlRow[];
        for (const r of rows) {
          counts.set(toStr(r.user_id), Math.round(toNum(r.cnt, 0)));
        }
      }
      return counts;
    }
    const clauses = ['revoked_at IS NULL', 'expires_at > ?'];
    const params: string[] = [nowIso];
    if (filter?.authPhase === 'eval_runner') {
      clauses.push('is_eval_runner = 1');
    } else if (filter?.authPhase) {
      clauses.push('auth_phase = ? AND is_eval_runner = 0');
      params.push(filter.authPhase);
    } else {
      clauses.push('is_eval_runner = 0');
    }
    const rows = this.conn()
      .prepare(
        `SELECT user_id, COUNT(*) AS cnt
         FROM issued_keys
         WHERE ${clauses.join(' AND ')}
         GROUP BY user_id`,
      )
      .all(...params) as SqlRow[];
    for (const r of rows) {
      counts.set(toStr(r.user_id), Math.round(toNum(r.cnt, 0)));
    }
    return counts;
  }

  public async countActivePhase1Keys(): Promise<number> {
    const nowIso = new Date().toISOString();
    const row = this.conn()
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM issued_keys
         WHERE revoked_at IS NULL AND expires_at > ? AND auth_phase = 'phase1_portal' AND is_eval_runner = 0`,
      )
      .get(nowIso) as SqlRow | undefined;
    return Math.round(toNum(row?.cnt, 0));
  }

  public async getActiveKeyCountsSummary(): Promise<{
    activePhase1Keys: number;
    activeLoopbackKeys: number;
    expiringWithin7dKeys: number;
  }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const sevenDaysIso = new Date(nowMs + 7 * 86_400_000).toISOString();
    const row = this.conn()
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN auth_phase = 'phase1_portal' THEN 1 ELSE 0 END), 0) AS active_phase1,
           COALESCE(SUM(CASE WHEN auth_phase = 'phase2_broker' THEN 1 ELSE 0 END), 0) AS active_phase2,
           COALESCE(SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END), 0) AS expiring_7d
         FROM issued_keys
         WHERE revoked_at IS NULL AND expires_at > ? AND is_eval_runner = 0`,
      )
      .get(sevenDaysIso, nowIso) as SqlRow | undefined;
    return {
      activePhase1Keys: Math.round(toNum(row?.active_phase1, 0)),
      activeLoopbackKeys: Math.round(toNum(row?.active_phase2, 0)),
      expiringWithin7dKeys: Math.round(toNum(row?.expiring_7d, 0)),
    };
  }

  public async getIssuedKeyById(keyId: string): Promise<IssuedKey | null> {
    const row = this.conn()
      .prepare(
        `SELECT k.*, u.email AS user_email
         FROM issued_keys k
         LEFT JOIN users u ON u.user_id = k.user_id
         WHERE k.key_id = ?`,
      )
      .get(keyId) as SqlRow | undefined;
    return row ? mapIssuedKeyRow(row) : null;
  }

  public async getIssuedKeyByHash(keyHash: string): Promise<IssuedKey | null> {
    const row = this.conn()
      .prepare(
        `SELECT k.*, u.email AS user_email
         FROM issued_keys k
         LEFT JOIN users u ON u.user_id = k.user_id
         WHERE k.litellm_key_hash = ?`,
      )
      .get(keyHash) as SqlRow | undefined;
    return row ? mapIssuedKeyRow(row) : null;
  }

  public async createIssuedKey(input: CreateIssuedKeyRecordInput): Promise<IssuedKey> {
    const keyId = input.keyId ?? crypto.randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const isEvalRunner = input.authPhase === 'eval_runner';
    const persistedAuthPhase: AuthPhase = isEvalRunner ? 'phase2_broker' : input.authPhase;
    this.conn()
      .prepare(
        `INSERT INTO issued_keys (
           key_id, user_id, key_prefix, litellm_key_hash, key_alias,
           auth_phase, is_eval_runner, expires_at, revoked_at, revoked_reason, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        keyId,
        input.userId,
        input.keyPrefix,
        input.litellmKeyHash,
        input.keyAlias,
        persistedAuthPhase,
        isEvalRunner ? 1 : 0,
        input.expiresAt,
        input.revokedAt ?? null,
        input.revokedReason ?? null,
        createdAt,
      );
    return (await this.getIssuedKeyById(keyId))!;
  }

  public async revokeIssuedKey(
    keyId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<IssuedKey | null> {
    const existing = await this.getIssuedKeyById(keyId);
    if (!existing) return null;
    this.conn()
      .prepare('UPDATE issued_keys SET revoked_at = ?, revoked_reason = ? WHERE key_id = ?')
      .run(revokedAt, reason, keyId);
    return this.getIssuedKeyById(keyId);
  }

  public async revokeAllUserKeys(
    userId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<IssuedKey[]> {
    const active = await this.listIssuedKeys({ userId, includeEvaluationKeys: true });
    const unrevoked = active.filter((k) => k.revokedAt === null);
    if (unrevoked.length === 0) return [];
    this.conn()
      .prepare(
        'UPDATE issued_keys SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL',
      )
      .run(revokedAt, reason, userId);
    return unrevoked.map((k) => ({ ...k, revokedAt, revokedReason: reason }));
  }

  public async deleteIssuedKeysByIds(keyIds: readonly string[]): Promise<number> {
    const uniqueIds = Array.from(new Set(keyIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return 0;
    let deleted = 0;
    const chunkSize = 400;
    await this.withTransaction(async () => {
      const db = this.conn();
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const res = db
          .prepare(`DELETE FROM issued_keys WHERE key_id IN (${placeholders})`)
          .run(...chunk);
        deleted += Number(res.changes ?? 0);
      }
    });
    return deleted;
  }

  public async deleteInactiveEvalKeys(): Promise<number> {
    const nowIso = new Date().toISOString();
    const res = this.conn()
      .prepare(
        'DELETE FROM issued_keys WHERE is_eval_runner = 1 AND (revoked_at IS NOT NULL OR expires_at <= ?)',
      )
      .run(nowIso);
    return Number(res.changes ?? 0);
  }

  // -------------------------------------------------------------------------
  // Plane A FinOps Events & Spend Aggregations
  // -------------------------------------------------------------------------

  public async insertFinOpsEvent(event: FinOpsEvent): Promise<void> {
    this.conn()
      .prepare(
        `INSERT INTO finops_events (
           event_id, request_id, trace_id, event_ts, org_id, bu_id, team_id,
           user_id, user_email, client_surface, requested_model, served_model,
           provider, budget_action, triggered_scope, was_downgraded,
           input_tokens, cached_input_tokens, output_tokens, thinking_tokens,
           cost_micro_usd, estimated_usd, cache_savings_usd, latency_ms, http_status,
           auth_method, error_code, ttft_ms, budget_check_ms, model_armor_ms,
           tool_call_count, tool_names_json, declared_tool_count, tool_schema_est_tokens,
           repo_slug, project_tag, workflow_type, conversation_id, effort
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.eventId,
        event.requestId,
        event.traceId,
        event.eventTs,
        event.orgId,
        event.buId,
        event.teamId,
        event.userId,
        event.userEmail,
        event.clientSurface,
        event.requestedModel,
        event.servedModel,
        event.provider,
        event.budgetAction,
        event.triggeredScope,
        event.wasDowngraded ? 1 : 0,
        event.inputTokens,
        event.cachedInputTokens,
        event.outputTokens,
        event.thinkingTokens,
        event.costMicroUsd,
        event.estimatedUsd,
        event.cacheSavingsUsd,
        event.latencyMs,
        event.httpStatus,
        toTrimmedNull(event.authMethod),
        toTrimmedNull(event.errorCode),
        event.ttftMs ?? null,
        event.budgetCheckMs ?? null,
        event.modelArmorMs ?? null,
        event.toolCallCount ?? 0,
        event.toolNames ? JSON.stringify(event.toolNames) : null,
        event.declaredToolCount ?? null,
        event.toolSchemaEstTokens ?? null,
        toTrimmedNull(event.repoSlug),
        toTrimmedNull(event.projectTag),
        toTrimmedNull(event.workflowType),
        toTrimmedNull(event.conversationId),
        toTrimmedNull(event.effort)?.toLowerCase() ?? null,
      );
  }

  public async getEventByTraceId(traceId: string): Promise<FinOpsEvent | null> {
    const trimmed = traceId.trim();
    if (!trimmed) return null;
    const row = this.conn()
      .prepare(
        `SELECT * FROM finops_events
         WHERE trace_id = ? OR request_id = ?
         ORDER BY event_ts DESC
         LIMIT 1`,
      )
      .get(trimmed, trimmed) as SqlRow | undefined;
    return row ? mapFinOpsRow(row) : null;
  }

  public async listFinOpsEvents(filter?: {
    buId?: string;
    teamId?: string;
    userId?: string;
    provider?: string;
    modelId?: string;
    budgetAction?: BudgetDecision;
    httpStatusClass?: FinOpsStatusClass;
    repoSlug?: string;
    projectTag?: string;
    workflowType?: FinOpsWorkflowType;
    conversationId?: string;
    search?: string;
    limit?: number;
    offset?: number;
    sinceIso?: string;
    fromIso?: string;
    toIso?: string;
  }): Promise<{ events: FinOpsEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.userId) {
      clauses.push('user_id = ?');
      params.push(filter.userId);
    }
    if (filter?.provider && filter.provider.trim() && filter.provider.trim().toLowerCase() !== 'all') {
      clauses.push("LOWER(COALESCE(provider, '')) = LOWER(?)");
      params.push(filter.provider.trim());
    }
    if (filter?.modelId) {
      clauses.push('(served_model = ? OR requested_model = ?)');
      params.push(filter.modelId, filter.modelId);
    }
    if (filter?.budgetAction) {
      clauses.push('budget_action = ?');
      params.push(filter.budgetAction);
    }
    if (filter?.repoSlug) {
      clauses.push('repo_slug = ?');
      params.push(filter.repoSlug);
    }
    if (filter?.projectTag) {
      clauses.push('project_tag = ?');
      params.push(filter.projectTag);
    }
    if (filter?.workflowType) {
      clauses.push('workflow_type = ?');
      params.push(filter.workflowType);
    }
    if (filter?.conversationId) {
      clauses.push('conversation_id = ?');
      params.push(filter.conversationId);
    }
    if (filter?.httpStatusClass) {
      if (filter.httpStatusClass === '2xx') clauses.push('http_status >= 200 AND http_status < 300');
      else if (filter.httpStatusClass === '400') clauses.push('http_status = 400');
      else if (filter.httpStatusClass === '403') clauses.push('http_status = 403');
      else if (filter.httpStatusClass === '429') clauses.push('http_status = 429');
      else if (filter.httpStatusClass === '5xx') clauses.push('http_status >= 500');
      else if (filter.httpStatusClass === 'errors') clauses.push('http_status >= 400');
    }
    if (filter?.sinceIso) {
      clauses.push('event_ts >= ?');
      params.push(filter.sinceIso);
    }
    if (filter?.fromIso) {
      clauses.push('event_ts >= ?');
      params.push(filter.fromIso);
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= ?');
      params.push(filter.toIso);
    }
    if (filter?.search) {
      const q = `%${escapeLikePattern(filter.search.toLowerCase())}%`;
      clauses.push(
        `(LOWER(user_email) LIKE ? ESCAPE '\\' OR LOWER(requested_model) LIKE ? ESCAPE '\\' OR LOWER(served_model) LIKE ? ESCAPE '\\' OR LOWER(trace_id) LIKE ? ESCAPE '\\' OR LOWER(request_id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(repo_slug, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(project_tag, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(conversation_id, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(q, q, q, q, q, q, q, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM finops_events ${where}`)
      .get(...params) as SqlRow;
    const limit = clampRepoLimit(filter?.limit, 100, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rows = this.conn()
      .prepare(`SELECT * FROM finops_events ${where} ORDER BY event_ts DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as SqlRow[];

    return {
      events: rows.map(mapFinOpsRow),
      total: toNum(countRow?.cnt, 0),
    };
  }

  public async getScopeSpendSummary(params: {
    monthStartIso: string;
    dayStartIso: string;
  }): Promise<ScopeSpendRollup> {
    const monthlyByUser = new Map<string, ScopeAggregate>();
    const dailyByUser = new Map<string, number>();
    const monthlyByTeam = new Map<string, ScopeAggregate>();
    const monthlyByBu = new Map<string, ScopeAggregate>();
    const monthlyByOrg = new Map<string, ScopeAggregate>();

    const addAgg = (map: Map<string, ScopeAggregate>, key: string, r: SqlRow) => {
      const prev = map.get(key) ?? {
        spendMicroUsd: 0,
        requestCount: 0,
        downgradedCount: 0,
        blockedCount: 0,
      };
      prev.spendMicroUsd += toNum(r.spend_micro);
      prev.requestCount += toNum(r.req_count);
      prev.downgradedCount += toNum(r.downgraded_count);
      prev.blockedCount += toNum(r.blocked_count);
      map.set(key, prev);
    };

    const monthlyRows = this.conn()
      .prepare(
        `SELECT org_id, bu_id, team_id, user_id,
                CASE WHEN ${EXCLUDE_EVALUATIONS_SQL} THEN 0 ELSE 1 END AS is_evaluation,
                SUM(cost_micro_usd) AS spend_micro,
                COUNT(*) AS req_count,
                SUM(CASE WHEN was_downgraded = 1 THEN 1 ELSE 0 END) AS downgraded_count,
                SUM(CASE WHEN budget_action = 'BLOCK' THEN 1 ELSE 0 END) AS blocked_count
         FROM finops_events
         WHERE event_ts >= ?
           AND ${EXCLUDE_MODEL_CHECKS_SQL}
         GROUP BY org_id, bu_id, team_id, user_id, is_evaluation`,
      )
      .all(params.monthStartIso) as SqlRow[];

    for (const r of monthlyRows) {
      if (toNum(r.is_evaluation) === 0) addAgg(monthlyByUser, toStr(r.user_id), r);
      addAgg(monthlyByTeam, toStr(r.team_id), r);
      addAgg(monthlyByBu, toStr(r.bu_id), r);
      addAgg(monthlyByOrg, toStr(r.org_id), r);
    }

    const dailyRows = this.conn()
      .prepare(
        `SELECT user_id, SUM(cost_micro_usd) AS spend_micro
         FROM finops_events
         WHERE event_ts >= ?
           AND ${EXCLUDE_MODEL_CHECKS_SQL}
           AND ${EXCLUDE_EVALUATIONS_SQL}
         GROUP BY user_id`,
      )
      .all(params.dayStartIso) as SqlRow[];

    for (const r of dailyRows) {
      dailyByUser.set(toStr(r.user_id), toNum(r.spend_micro));
    }

    return {
      monthlyByUser,
      dailyByUser,
      monthlyByTeam,
      monthlyByBu,
      monthlyByOrg,
    };
  }

  public async getSingleScopeSpendMicroUsd(
    scope: EnforcementScope,
    scopeId: string,
    sinceIso: string,
  ): Promise<number> {
    const colMap: Record<EnforcementScope, string> = {
      user_daily: 'user_id',
      user_monthly: 'user_id',
      team_monthly: 'team_id',
      bu_monthly: 'bu_id',
      org_monthly: 'org_id',
    };
    const col = colMap[scope];
    const personal = col === 'user_id' ? `AND ${EXCLUDE_EVALUATIONS_SQL}` : '';
    const row = this.conn()
      .prepare(
        `SELECT COALESCE(SUM(cost_micro_usd), 0) AS spend_micro
         FROM finops_events
         WHERE ${col} = ? AND event_ts >= ?
           AND ${EXCLUDE_MODEL_CHECKS_SQL} ${personal}`,
      )
      .get(scopeId, sinceIso) as SqlRow;
    return toNum(row?.spend_micro, 0);
  }

  public async getDailySpendSeries(sinceIso: string): Promise<DailySpendAggregateRow[]> {
    const rows = this.conn()
      .prepare(
        `SELECT substr(event_ts, 1, 10) AS usage_date,
                provider,
                SUM(cost_micro_usd) AS cost_micro,
                SUM(cache_savings_usd) AS cache_savings_usd,
                COUNT(*) AS req_count
         FROM finops_events
         WHERE event_ts >= ?
           AND ${EXCLUDE_MODEL_CHECKS_SQL}
         GROUP BY substr(event_ts, 1, 10), provider
         ORDER BY usage_date ASC`,
      )
      .all(sinceIso) as SqlRow[];
    return rows.map((r) => ({
      date: toStr(r.usage_date),
      provider: toStr(r.provider),
      costMicroUsd: toNum(r.cost_micro),
      cacheSavingsUsd: toNum(r.cache_savings_usd),
      requestCount: toNum(r.req_count),
    }));
  }

  public async getModelSpendBreakdown(monthStartIso: string): Promise<ModelSpendAggregateRow[]> {
    const rows = this.conn()
      .prepare(
        `SELECT served_model AS model_id,
                provider,
                COUNT(*) AS req_count,
                SUM(input_tokens) AS input_tokens,
                SUM(cached_input_tokens) AS cached_tokens,
                SUM(output_tokens) AS output_tokens,
                SUM(cost_micro_usd) AS cost_micro,
                SUM(cache_savings_usd) AS cache_savings_usd
         FROM finops_events
         WHERE event_ts >= ?
           AND ${EXCLUDE_MODEL_CHECKS_SQL}
         GROUP BY served_model, provider
         ORDER BY cost_micro DESC`,
      )
      .all(monthStartIso) as SqlRow[];
    return rows.map((r) => ({
      modelId: toStr(r.model_id),
      provider: toStr(r.provider) as ModelProvider,
      requestCount: toNum(r.req_count),
      inputTokens: toNum(r.input_tokens),
      cachedTokens: toNum(r.cached_tokens),
      outputTokens: toNum(r.output_tokens),
      costMicroUsd: toNum(r.cost_micro),
      cacheSavingsUsd: toNum(r.cache_savings_usd),
    }));
  }

  public async getUsageAnalyticsBuckets(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
  ): Promise<UsageAnalyticsBucketRow[]> {
    const clauses: string[] = ['event_ts >= ?', EXCLUDE_MODEL_CHECKS_SQL];
    const args: Array<string | number> = [filter.sinceIso];
    if (filter.untilIso) {
      clauses.push('event_ts < ?');
      args.push(filter.untilIso);
    }
    if (filter.orgId) {
      clauses.push('org_id = ?');
      args.push(filter.orgId);
    }
    if (filter.buId) {
      clauses.push('bu_id = ?');
      args.push(filter.buId);
    }
    if (filter.teamId) {
      clauses.push('team_id = ?');
      args.push(filter.teamId);
    }
    if (filter.userId) {
      clauses.push('user_id = ?');
      args.push(filter.userId);
    }
    if (filter.modelId) {
      clauses.push('(served_model = ? OR requested_model = ?)');
      args.push(filter.modelId, filter.modelId);
    }
    if (filter.clientSurface) {
      const spellings = clientSurfaceSpellings(filter.clientSurface);
      clauses.push(`${APP_KEY_SQL} IN (${spellings.map(() => '?').join(', ')})`);
      args.push(...spellings);
    }

    const rows = this.conn()
      .prepare(
        `SELECT ${localTimeSql('day', timeZone, filter.sinceIso)} AS usage_date,
                org_id, bu_id, team_id, user_id, user_email,
                COALESCE(client_surface, 'antigravity') AS client_surface,
                requested_model, served_model, budget_action,
                COUNT(*) AS req_count,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
                COALESCE(SUM(estimated_usd), 0) AS estimated_usd,
                COALESCE(SUM(CASE WHEN latency_ms > 0 THEN latency_ms ELSE 0 END), 0) AS total_latency_ms
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
         ORDER BY usage_date ASC
         LIMIT ?`,
      )
      .all(...args, MAX_REPO_LIST_LIMIT) as SqlRow[];

    return rows.map((r) => ({
      usageDate: toStr(r.usage_date),
      orgId: toStr(r.org_id),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      userId: toStr(r.user_id),
      userEmail: toStr(r.user_email),
      clientSurface: toStr(r.client_surface, 'antigravity'),
      requestedModel: toStr(r.requested_model),
      servedModel: toStr(r.served_model),
      budgetAction: toStr(r.budget_action, 'ALLOW') as BudgetDecision,
      requestCount: toNum(r.req_count),
      inputTokens: toNum(r.input_tokens),
      cachedInputTokens: toNum(r.cached_input_tokens),
      outputTokens: toNum(r.output_tokens),
      thinkingTokens: toNum(r.thinking_tokens),
      estimatedUsd: toNum(r.estimated_usd),
      hasSettledCost: true,
      totalLatencyMs: toNum(r.total_latency_ms),
      telemetrySource: 'custom_logs' as const,
      authMethod: 'gateway_key' as const,
    }));
  }

  public async getEfficiencyAndFrictionSignals(
    filter: UsageAnalyticsFilter,
  ): Promise<EfficiencySignalRow[]> {
    const clauses: string[] = ['event_ts >= ?', EXCLUDE_MODEL_CHECKS_SQL];
    const args: Array<string | number> = [filter.sinceIso];
    if (filter.untilIso) {
      clauses.push('event_ts < ?');
      args.push(filter.untilIso);
    }
    if (filter.orgId) {
      clauses.push('org_id = ?');
      args.push(filter.orgId);
    }
    if (filter.buId) {
      clauses.push('bu_id = ?');
      args.push(filter.buId);
    }
    if (filter.teamId) {
      clauses.push('team_id = ?');
      args.push(filter.teamId);
    }
    if (filter.userId) {
      clauses.push('user_id = ?');
      args.push(filter.userId);
    }
    if (filter.provider && filter.provider.trim() && filter.provider.trim().toLowerCase() !== 'all') {
      clauses.push("LOWER(COALESCE(provider, '')) = LOWER(?)");
      args.push(filter.provider.trim());
    }
    if (filter.modelId) {
      clauses.push('(served_model = ? OR requested_model = ?)');
      args.push(filter.modelId, filter.modelId);
    }
    if (filter.clientSurface) {
      const spellings = clientSurfaceSpellings(filter.clientSurface);
      clauses.push(`${APP_KEY_SQL} IN (${spellings.map(() => '?').join(', ')})`);
      args.push(...spellings);
    }
    if (filter.repoSlug && filter.repoSlug.trim() && filter.repoSlug.trim().toLowerCase() !== 'all') {
      const repo = filter.repoSlug.trim();
      if (repo === 'unattributed') {
        clauses.push("(repo_slug IS NULL OR TRIM(repo_slug) = '')");
      } else {
        clauses.push('repo_slug = ?');
        args.push(repo);
      }
    }
    if (filter.projectTag && filter.projectTag.trim() && filter.projectTag.trim().toLowerCase() !== 'all') {
      const proj = filter.projectTag.trim();
      if (proj === 'unattributed') {
        clauses.push("(project_tag IS NULL OR TRIM(project_tag) = '')");
      } else {
        clauses.push('project_tag = ?');
        args.push(proj);
      }
    }
    if (filter.workflowType && filter.workflowType.trim() && filter.workflowType.trim().toLowerCase() !== 'all') {
      const wf = filter.workflowType.trim();
      if (wf === 'unattributed') {
        clauses.push("(workflow_type IS NULL OR TRIM(workflow_type) = '')");
      } else {
        clauses.push('workflow_type = ?');
        args.push(wf);
      }
    }

    const rows = this.conn()
      .prepare(
        `SELECT served_model, requested_model,
                COUNT(*) AS req_count,
                SUM(CASE WHEN COALESCE(input_tokens, 0) > 100000 THEN 1 ELSE 0 END) AS over_100k_reqs,
                SUM(CASE WHEN COALESCE(input_tokens, 0) > 100000 THEN COALESCE(estimated_usd, 0) ELSE 0 END) AS over_100k_usd,
                SUM(CASE WHEN COALESCE(input_tokens, 0) > 200000 THEN 1 ELSE 0 END) AS over_200k_reqs,
                SUM(CASE WHEN COALESCE(input_tokens, 0) > 200000 THEN COALESCE(estimated_usd, 0) ELSE 0 END) AS over_200k_usd,
                SUM(CASE WHEN COALESCE(input_tokens, 0) > 272000 THEN 1 ELSE 0 END) AS over_272k_reqs,
                SUM(CASE WHEN COALESCE(input_tokens, 0) > 272000 THEN COALESCE(estimated_usd, 0) ELSE 0 END) AS over_272k_usd,
                COALESCE(SUM(estimated_usd), 0) AS total_usd,
                SUM(CASE WHEN COALESCE(http_status, 200) = 400 THEN 1 ELSE 0 END) AS s400,
                SUM(CASE WHEN COALESCE(http_status, 200) = 403 THEN 1 ELSE 0 END) AS s403,
                SUM(CASE WHEN COALESCE(http_status, 200) = 429 OR (budget_action = 'BLOCK' AND COALESCE(http_status, 200) < 400) THEN 1 ELSE 0 END) AS s429,
                SUM(CASE WHEN COALESCE(http_status, 200) = 499 THEN 1 ELSE 0 END) AS s499,
                SUM(CASE WHEN COALESCE(http_status, 200) >= 500 THEN 1 ELSE 0 END) AS s5xx,
                COALESCE(SUM(input_tokens), 0) AS total_input_tokens
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY served_model, requested_model`,
      )
      .all(...args) as SqlRow[];

    return rows.map((r) => ({
      servedModel: toStr(r.served_model),
      requestedModel: toStr(r.requested_model),
      requestCount: Math.round(toNum(r.req_count)),
      over100kRequests: Math.round(toNum(r.over_100k_reqs)),
      over100kUsd: toNum(r.over_100k_usd),
      over200kRequests: Math.round(toNum(r.over_200k_reqs)),
      over200kUsd: toNum(r.over_200k_usd),
      over272kRequests: Math.round(toNum(r.over_272k_reqs)),
      over272kUsd: toNum(r.over_272k_usd),
      totalUsd: toNum(r.total_usd),
      status400Count: Math.round(toNum(r.s400)),
      status403Count: Math.round(toNum(r.s403)),
      status429Count: Math.round(toNum(r.s429)),
      status499Count: Math.round(toNum(r.s499)),
      status5xxCount: Math.round(toNum(r.s5xx)),
      totalInputTokens: Math.round(toNum(r.total_input_tokens)),
    }));
  }

  public async getRunawayBurstOutliers(
    filter: UsageAnalyticsFilter,
    thresholds: RunawayBurstThresholdOptions,
  ): Promise<RawRunawayBurstRow[]> {
    const clauses: string[] = ['event_ts >= ?', EXCLUDE_MODEL_CHECKS_SQL];
    const args: Array<string | number> = [filter.sinceIso];
    if (filter.untilIso) {
      clauses.push('event_ts < ?');
      args.push(filter.untilIso);
    }
    if (filter.orgId) {
      clauses.push('org_id = ?');
      args.push(filter.orgId);
    }
    if (filter.buId) {
      clauses.push('bu_id = ?');
      args.push(filter.buId);
    }
    if (filter.teamId) {
      clauses.push('team_id = ?');
      args.push(filter.teamId);
    }
    if (filter.userId) {
      clauses.push('user_id = ?');
      args.push(filter.userId);
    }
    if (filter.modelId) {
      clauses.push('(served_model = ? OR requested_model = ?)');
      args.push(filter.modelId, filter.modelId);
    }
    if (filter.clientSurface) {
      const spellings = clientSurfaceSpellings(filter.clientSurface);
      clauses.push(`${APP_KEY_SQL} IN (${spellings.map(() => '?').join(', ')})`);
      args.push(...spellings);
    }

    const limit = Math.max(1, Math.min(50, Math.floor(thresholds.limit ?? 20)));
    args.push(thresholds.minHourlyUsd, thresholds.minHourlyRequests, limit);

    const rows = this.conn()
      .prepare(
        `SELECT substr(event_ts, 1, 13) || ':00:00Z' AS hour_iso,
                user_id, user_email, bu_id, team_id,
                COUNT(*) AS req_count,
                COALESCE(SUM(estimated_usd), 0) AS spend_usd,
                COALESCE(AVG(input_tokens), 0) AS avg_input_tokens,
                SUM(CASE WHEN COALESCE(http_status, 200) >= 400 THEN 1 ELSE 0 END) AS error_count,
                MAX(served_model) AS top_model,
                MAX(NULLIF(trace_id, '')) AS sample_trace_id
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, user_id, user_email, bu_id, team_id
         HAVING COALESCE(SUM(estimated_usd), 0) >= ?
             OR COUNT(*) >= ?
             OR (COALESCE(AVG(input_tokens), 0) >= 120000 AND COUNT(*) >= 5)
             OR SUM(CASE WHEN COALESCE(http_status, 200) >= 400 THEN 1 ELSE 0 END) >= 15
         ORDER BY spend_usd DESC, req_count DESC
         LIMIT ?`,
      )
      .all(...args) as SqlRow[];

    return rows.map((r) => ({
      userId: toStr(r.user_id),
      userEmail: toStr(r.user_email),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      hourIso: toStr(r.hour_iso),
      requestCount: Math.round(toNum(r.req_count)),
      spendUsd: Number(toNum(r.spend_usd).toFixed(4)),
      avgInputTokens: Math.round(toNum(r.avg_input_tokens)),
      errorCount: Math.round(toNum(r.error_count)),
      topModel: toStr(r.top_model),
      sampleTraceId: toNullStr(r.sample_trace_id),
    }));
  }

  public async getHourlyDemandSeries(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<HourlyDemandPoint[]> {
    const clauses: string[] = ['event_ts >= ?', EXCLUDE_MODEL_CHECKS_SQL];
    const args: Array<string | number> = [filter.sinceIso];
    if (filter.untilIso) {
      clauses.push('event_ts < ?');
      args.push(filter.untilIso);
    }
    if (filter.orgId) {
      clauses.push('org_id = ?');
      args.push(filter.orgId);
    }
    if (filter.buId) {
      clauses.push('bu_id = ?');
      args.push(filter.buId);
    }
    if (filter.teamId) {
      clauses.push('team_id = ?');
      args.push(filter.teamId);
    }
    if (filter.userId) {
      clauses.push('user_id = ?');
      args.push(filter.userId);
    }
    if (filter.modelId) {
      clauses.push('(served_model = ? OR requested_model = ?)');
      args.push(filter.modelId, filter.modelId);
    }
    if (filter.clientSurface) {
      const spellings = clientSurfaceSpellings(filter.clientSurface);
      clauses.push(`${APP_KEY_SQL} IN (${spellings.map(() => '?').join(', ')})`);
      args.push(...spellings);
    }

    const sql = includeServedModel
      ? `SELECT CAST(${localTimeSql('hour', timeZone, filter.sinceIso)} AS INTEGER) AS hr,
                served_model,
                COUNT(*) AS req_count,
                COALESCE(SUM(estimated_usd), 0) AS total_usd,
                COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, 2`
      : `SELECT CAST(${localTimeSql('hour', timeZone, filter.sinceIso)} AS INTEGER) AS hr,
                COUNT(*) AS req_count,
                COALESCE(SUM(estimated_usd), 0) AS total_usd,
                COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1`;
    const rows = this.conn().prepare(sql).all(...args) as SqlRow[];

    const byHour = new Map<number, { requests: number; usd: number; tokens: number }>();
    for (const r of rows) {
      if (includeServedModel && !includeServedModel(toStr(r.served_model))) continue;
      const hr = Math.max(0, Math.min(23, Math.floor(toNum(r.hr))));
      const prev = byHour.get(hr) ?? { requests: 0, usd: 0, tokens: 0 };
      byHour.set(hr, {
        requests: prev.requests + toNum(r.req_count),
        usd: Number((prev.usd + toNum(r.total_usd)).toFixed(4)),
        tokens: prev.tokens + Math.round(toNum(r.total_tokens)),
      });
    }

    return Array.from({ length: 24 }, (_, hour) => {
      const hit = byHour.get(hour);
      return {
        hour,
        requests: hit?.requests ?? 0,
        usd: hit?.usd ?? 0,
        tokens: hit?.tokens ?? 0,
        isOfficeHour: hour >= 9 && hour < 17,
      };
    });
  }

  public async getAttributionAndOutcomes(
    filter: AttributionFilter,
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<AttributionAndOutcomes> {
    const clauses: string[] = ['event_ts >= ?', EXCLUDE_MODEL_CHECKS_SQL];
    const args: Array<string | number> = [filter.sinceIso];
    if (filter.untilIso) {
      clauses.push('event_ts < ?');
      args.push(filter.untilIso);
    }
    if (filter.orgId) {
      clauses.push('org_id = ?');
      args.push(filter.orgId);
    }
    if (filter.buId) {
      clauses.push('bu_id = ?');
      args.push(filter.buId);
    }
    if (filter.teamId) {
      clauses.push('team_id = ?');
      args.push(filter.teamId);
    }
    if (filter.userId) {
      clauses.push('user_id = ?');
      args.push(filter.userId);
    }
    if (filter.modelId) {
      clauses.push('(served_model = ? OR requested_model = ?)');
      args.push(filter.modelId, filter.modelId);
    }
    if (filter.clientSurface) {
      const spellings = clientSurfaceSpellings(filter.clientSurface);
      clauses.push(`${APP_KEY_SQL} IN (${spellings.map(() => '?').join(', ')})`);
      args.push(...spellings);
    }
    if (includeServedModel) {
      const models = (
        this.conn()
          .prepare(`SELECT DISTINCT served_model FROM finops_events WHERE ${clauses.join(' AND ')}`)
          .all(...args) as SqlRow[]
      )
        .map((r) => toStr(r.served_model))
        .filter((model) => includeServedModel(model));
      if (models.length === 0) return emptyAttribution();
      clauses.push(`served_model IN (${models.map(() => '?').join(', ')})`);
      args.push(...models);
    }
    const where = clauses.join(' AND ');

    const totals = this.conn()
      .prepare(
        `SELECT COUNT(*) AS req_count,
                COALESCE(SUM(CASE WHEN ${COMPLETED_REQUEST_SQL} THEN 1 ELSE 0 END), 0) AS completed_count,
                COALESCE(SUM(estimated_usd), 0) AS total_usd,
                COALESCE(SUM(CASE WHEN ${COMPLETED_REQUEST_SQL} THEN 0 ELSE estimated_usd END), 0) AS errored_usd
         FROM finops_events
         WHERE ${where}`,
      )
      .get(...args) as SqlRow;

    const groupBy = (keySql: string, limit: number): AttributionGroup[] =>
      (
        this.conn()
          .prepare(
            `SELECT ${keySql} AS group_key,
                    COUNT(*) AS req_count,
                    COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens,
                    COALESCE(SUM(estimated_usd), 0) AS total_usd,
                    COUNT(DISTINCT NULLIF(user_id, '')) AS people_count,
                    COUNT(DISTINCT NULLIF(TRIM(conversation_id), '')) AS conversation_count
             FROM finops_events
             WHERE ${where}
             GROUP BY 1
             ORDER BY total_usd DESC, req_count DESC, group_key ASC
             LIMIT ?`,
          )
          .all(...args, limit) as SqlRow[]
      ).map((r) => ({
        key: toStr(r.group_key),
        requestCount: toNum(r.req_count),
        totalTokens: toNum(r.total_tokens),
        totalUsd: toNum(r.total_usd),
        peopleCount: toNum(r.people_count),
        conversationCount: toNum(r.conversation_count),
      }));

    return summarizeAttribution(
      {
        requestCount: toNum(totals?.req_count),
        completedRequests: toNum(totals?.completed_count),
        totalUsd: toNum(totals?.total_usd),
        erroredUsd: toNum(totals?.errored_usd),
      },
      {
        byRepo: groupBy(ATTRIBUTION_KEY_SQL.repo, ATTRIBUTION_REPO_LIMIT),
        byProject: groupBy(ATTRIBUTION_KEY_SQL.project, ATTRIBUTION_PROJECT_LIMIT),
        byWorkflow: groupBy(ATTRIBUTION_KEY_SQL.workflow, ATTRIBUTION_WORKFLOW_LIMIT),
      },
    );
  }

  // -------------------------------------------------------------------------
  // Charts
  // -------------------------------------------------------------------------

  private runSeries(query: SeriesQuery): SqlRow[] {
    return this.conn()
      .prepare(query.sql)
      .all(...query.params.map((p) => p.value)) as SqlRow[];
  }

  public async getSpendGroups(
    filter: SeriesFilter,
    groupBy: readonly SpendGroupKey[],
    timeZone?: string,
  ): Promise<SpendGroupRow[]> {
    return toSpendGroups(
      this.runSeries(spendGroupsQuery(SQLITE_SERIES, 'finops_events', filter, groupBy, timeZone)),
    );
  }

  public async getOutcomeGroups(
    filter: SeriesFilter,
    grouping: OutcomeGrouping,
    timeZone?: string,
  ): Promise<OutcomeGroupRow[]> {
    return toOutcomeGroups(
      this.runSeries(outcomesQuery(SQLITE_SERIES, 'finops_events', filter, grouping, timeZone)),
    );
  }

  public async getWeekHours(filter: SeriesFilter, timeZone?: string): Promise<WeekHourRow[]> {
    return toWeekHours(
      this.runSeries(weekHoursQuery(SQLITE_SERIES, 'finops_events', filter, timeZone)),
    );
  }

  public async getPromptLengthGroups(filter: SeriesFilter): Promise<PromptLengthGroupRow[]> {
    return toPromptLengthGroups(
      this.runSeries(promptLengthsQuery(SQLITE_SERIES, 'finops_events', filter)),
    );
  }

  public async getPromptLengths(filter: SeriesFilter): Promise<PromptLengths> {
    const [groups, models] = await Promise.all([
      this.getPromptLengthGroups(filter),
      this.listModels(),
    ]);
    const catalogById = new Map<string, ModelCatalogEntry>();
    for (const m of models) {
      catalogById.set(m.modelId, m);
      catalogById.set(resolveModelAlias(m.modelId), m);
    }
    return buildPromptLengthsFromGroups(groups, catalogById);
  }

  public async getSpendByModelDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<SpendByModelDaySeries> {
    const [rows, models] = await Promise.all([
      Promise.resolve(
        toSpendGroups(
          this.runSeries(spendByModelDayQuery(SQLITE_SERIES, 'finops_events', filter, timeZone)),
        ),
      ),
      this.listModels(),
    ]);
    const catalogById = new Map<string, ModelCatalogEntry>();
    for (const m of models) {
      catalogById.set(m.modelId, m);
      catalogById.set(resolveModelAlias(m.modelId), m);
    }
    return buildSpendByModelDaySeries(rows, days, catalogById);
  }

  public async getAlertsByDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<AlertsByDaySeries> {
    const alertRows = toAlertDayThresholdRows(
      this.runSeries(alertsByDayQuery(SQLITE_SERIES, filter, timeZone)),
    );
    const anomalyRows = toAnomalyDayRows(
      this.runSeries(anomaliesByDayQuery(SQLITE_SERIES, filter, timeZone)),
    );
    return buildAlertsByDaySeries(alertRows, anomalyRows, days);
  }

  public async getTopupsByDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<TopupsByDaySeries> {
    const dayRows = toTopupDayStatusRows(
      this.runSeries(topupsByDayQuery(SQLITE_SERIES, filter, timeZone)),
    );
    const latencyRows = toTopupDecisionLatencyRows(
      this.runSeries(topupDecisionLatencyQuery(SQLITE_SERIES, filter)),
    );
    return buildTopupsByDaySeries(dayRows, latencyRows, days);
  }

  public async getFindingGroups(
    filter: FindingFilter,
    timeZone?: string,
  ): Promise<FindingGroupRow[]> {
    return toFindingGroups(
      this.runSeries(
        findingsQuery(SQLITE_SERIES, 'soc_audit_events', 'detected_findings_json', filter, timeZone),
      ),
    );
  }

  public async getAdminChangeGroups(
    filter: { sinceIso: string; untilIso: string; buId?: string },
    timeZone?: string,
  ): Promise<AdminChangeGroupRow[]> {
    return this.runSeries(adminChangesQuery(SQLITE_SERIES, filter, timeZone)).map(mapAdminChangeGroup);
  }

  public async listRecordStamps(
    source: RecordStampSource,
    filter: { sinceIso: string; untilIso: string },
  ): Promise<RecordStamp[]> {
    return this.runSeries(recordStampsQuery(SQLITE_SERIES, source, filter)).map((r) => ({
      id: toStr(r.id),
      eventTs: toStr(r.event_ts),
      scopeType: toStr(r.scope_type),
      scopeId: toStr(r.scope_id),
      userEmail: toNullStr(r.user_email),
    }));
  }

  public async countActiveDevices(
    seenSince: { day: string; week: string; month: string },
    filter?: { buId?: string; teamId?: string },
  ): Promise<ActiveDeviceGroup[]> {
    const clauses = ["d.status = 'active'"];
    const args = [seenSince.day, seenSince.week, seenSince.month];
    if (filter?.buId) {
      clauses.push('u.bu_id = ?');
      args.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('u.team_id = ?');
      args.push(filter.teamId);
    }
    const rows = this.conn()
      .prepare(
        `SELECT LOWER(d.os) AS os, d.client_version AS client_version,
                CASE WHEN d.last_seen_at >= ? THEN 'day'
                     WHEN d.last_seen_at >= ? THEN 'week'
                     WHEN d.last_seen_at >= ? THEN 'month'
                     ELSE 'older' END AS last_seen,
                COUNT(*) AS device_count
         FROM enrolled_devices d
         LEFT JOIN users u ON u.user_id = d.user_id
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, 2, 3
         ORDER BY device_count DESC, 1, 2, 3`,
      )
      .all(...args) as SqlRow[];
    return rows.map((r) => ({
      os: toStr(r.os),
      version: toStr(r.client_version),
      lastSeen: toStr(r.last_seen) as ActiveDeviceGroup['lastSeen'],
      count: toNum(r.device_count),
    }));
  }

  // -------------------------------------------------------------------------
  // Plane B SOC Audit Events
  // -------------------------------------------------------------------------

  public async insertSocAuditEvent(event: SocAuditEvent): Promise<void> {
    this.conn()
      .prepare(
        `INSERT INTO soc_audit_events (
           audit_id, request_id, trace_id, event_ts, user_email, bu_id, team_id,
           served_model, model_armor_verdict, detected_findings_json,
           redacted_prompt_json, redacted_response_text, client_ip_hash,
           is_test, is_eval, test_actor_email
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.auditId,
        event.requestId,
        event.traceId,
        event.eventTs,
        event.userEmail,
        event.buId,
        event.teamId,
        event.servedModel,
        event.modelArmorVerdict,
        JSON.stringify(event.detectedFindings),
        event.redactedPromptJson,
        event.redactedResponseText,
        event.clientIpHash,
        event.isTest === true ? 1 : 0,
        event.isEval === true ? 1 : 0,
        toTrimmedNull(event.testActorEmail),
      );
  }

  public async listSocAuditEvents(filter?: {
    buId?: string;
    verdict?: ModelArmorVerdict;
    triageStatus?: SocTriageStatus;
    search?: string;
    fromIso?: string;
    toIso?: string;
    limit?: number;
    offset?: number;
    includeFullBody?: boolean;
    includeTest?: boolean;
    includeEval?: boolean;
  }): Promise<{ events: SocAuditEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.verdict) {
      clauses.push('model_armor_verdict = ?');
      params.push(filter.verdict);
    }
    if (filter?.includeTest === false) {
      clauses.push('is_test = 0');
    }
    if (filter?.includeEval === false) {
      clauses.push('is_eval = 0');
    }
    if (filter?.triageStatus === 'open') {
      clauses.push(`audit_id NOT IN (SELECT audit_id FROM soc_case_triage WHERE triage_status <> 'open')`);
    } else if (filter?.triageStatus) {
      clauses.push('audit_id IN (SELECT audit_id FROM soc_case_triage WHERE triage_status = ?)');
      params.push(filter.triageStatus);
    }
    if (filter?.fromIso) {
      clauses.push('event_ts >= ?');
      params.push(filter.fromIso);
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= ?');
      params.push(filter.toIso);
    }
    if (filter?.search) {
      const q = `%${escapeLikePattern(filter.search.toLowerCase())}%`;
      clauses.push(
        "(LOWER(user_email) LIKE ? ESCAPE '\\' OR LOWER(served_model) LIKE ? ESCAPE '\\' OR LOWER(redacted_prompt_json) LIKE ? ESCAPE '\\' OR LOWER(trace_id) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM soc_audit_events ${where}`)
      .get(...params) as SqlRow;
    const limit = clampRepoLimit(filter?.limit, 100, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rows = this.conn()
      .prepare(`SELECT * FROM soc_audit_events ${where} ORDER BY event_ts DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as SqlRow[];

    const mapped = rows.map(mapSocRow);
    const events =
      filter?.includeFullBody === false
        ? mapped.map((e) => ({
            ...e,
            redactedPromptJson:
              e.redactedPromptJson.length > 600
                ? `${e.redactedPromptJson.slice(0, 600)}…`
                : e.redactedPromptJson,
            redactedResponseText:
              e.redactedResponseText.length > 600
                ? `${e.redactedResponseText.slice(0, 600)}…`
                : e.redactedResponseText,
          }))
        : mapped;

    return {
      events,
      total: toNum(countRow?.cnt, 0),
    };
  }

  public async getSocAuditEventById(auditId: string): Promise<SocAuditEvent | null> {
    const row = this.conn()
      .prepare('SELECT * FROM soc_audit_events WHERE audit_id = ?')
      .get(auditId) as SqlRow | undefined;
    return row ? mapSocRow(row) : null;
  }

  public async listRecentSocFindingMetadata(filter: {
    sinceIso: string;
    buId?: string;
    userEmail?: string;
    includeClosed?: boolean;
    includeTest?: boolean;
    includeEval?: boolean;
    limit?: number;
  }): Promise<SocFindingMetadataRow[]> {
    const clauses: string[] = [
      's.event_ts >= ?',
      "s.model_armor_verdict != 'PASS'",
    ];
    const params: Array<string | number> = [filter.sinceIso];
    if (filter.buId) {
      clauses.push('s.bu_id = ?');
      params.push(filter.buId);
    }
    if (filter.userEmail) {
      clauses.push('LOWER(s.user_email) = ?');
      params.push(filter.userEmail.trim().toLowerCase());
    }
    if (!filter.includeClosed) {
      clauses.push("(t.triage_status IS NULL OR t.triage_status NOT IN ('resolved', 'false_positive'))");
    }
    if (!filter.includeTest) {
      clauses.push('s.is_test = 0');
    }
    if (!filter.includeEval) {
      clauses.push('s.is_eval = 0');
    }
    const limit = Math.min(10_000, Math.max(1, filter.limit ?? 5_000));
    const rows = this.conn()
      .prepare(
        `SELECT s.audit_id, s.event_ts, s.user_email, s.bu_id, s.team_id,
                s.served_model, s.model_armor_verdict, s.detected_findings_json,
                s.is_test, s.is_eval, s.test_actor_email,
                t.triage_status
         FROM soc_audit_events s
         LEFT JOIN soc_case_triage t ON t.audit_id = s.audit_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY s.event_ts DESC
         LIMIT ?`,
      )
      .all(...params, limit) as SqlRow[];
    return rows.map((r) => ({
      auditId: toStr(r.audit_id),
      eventTs: toStr(r.event_ts),
      userEmail: toStr(r.user_email),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      servedModel: toStr(r.served_model),
      modelArmorVerdict: toStr(r.model_armor_verdict, 'MASKED') as ModelArmorVerdict,
      detectedFindings: parseJson<string[]>(r.detected_findings_json, []),
      triageStatus: toNullStr(r.triage_status) as SocTriageStatus | null,
      isTest: toBool(r.is_test),
      isEval: toBool(r.is_eval),
      testActorEmail: toNullStr(r.test_actor_email),
    }));
  }

  public async purgeExpiredSocAuditEvents(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays < 1) return 0;
    const cutoffIso = new Date(Date.now() - Math.floor(retentionDays) * 86_400_000).toISOString();
    return this.withTransaction(async () => {
      const db = this.conn();
      const expiredRows = db
        .prepare('SELECT audit_id FROM soc_audit_events WHERE event_ts < ?')
        .all(cutoffIso) as SqlRow[];
      if (expiredRows.length === 0) return 0;
      const result = db.prepare('DELETE FROM soc_audit_events WHERE event_ts < ?').run(cutoffIso);
      const expiredIds = expiredRows.map((r) => toStr(r.audit_id)).filter(Boolean);
      for (let i = 0; i < expiredIds.length; i += 400) {
        const chunk = expiredIds.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        db.prepare(`DELETE FROM soc_case_triage WHERE audit_id IN (${placeholders})`).run(...chunk);
      }
      return Number(result.changes);
    });
  }

  public async listSocTriageIds(
    statuses: readonly SocTriageStatus[],
    options?: { sinceIso?: string; untilIso?: string; limit?: number },
  ): Promise<string[]> {
    const clauses = [`triage_status IN (${statuses.map(() => '?').join(', ')})`];
    const args: Array<string | number> = [...statuses];
    if (options?.sinceIso) {
      clauses.push('updated_at >= ?');
      args.push(options.sinceIso);
    }
    if (options?.untilIso) {
      clauses.push('updated_at <= ?');
      args.push(options.untilIso);
    }
    const hasExplicitLimit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0;
    const limit = clampRepoLimit(options?.limit, DEFAULT_REPO_LIST_LIMIT, MAX_REPO_LIST_LIMIT);
    const orderSql = hasExplicitLimit ? ' ORDER BY updated_at DESC' : '';
    const rows = this.conn()
      .prepare(`SELECT audit_id FROM soc_case_triage WHERE ${clauses.join(' AND ')}${orderSql} LIMIT ?`)
      .all(...args, limit) as SqlRow[];
    return rows.map((r) => toStr(r.audit_id));
  }

  public async getSocTriageMap(auditIds: string[]): Promise<Map<string, SocCaseTriage>> {
    const result = new Map<string, SocCaseTriage>();
    const uniqueIds = Array.from(new Set(auditIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return result;
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(`SELECT * FROM soc_case_triage WHERE audit_id IN (${placeholders})`)
        .all(...chunk) as SqlRow[];
      for (const row of rows) {
        const mapped = mapSocTriageRow(row);
        result.set(mapped.auditId, mapped);
      }
    }
    return result;
  }

  public async upsertSocTriage(
    auditId: string,
    input: UpsertSocCaseTriageInput & { updatedBy: string },
  ): Promise<SocCaseTriage>;
  public async upsertSocTriage(
    input: UpsertSocCaseTriageInput & { auditId: string; updatedBy: string },
  ): Promise<SocCaseTriage>;
  public async upsertSocTriage(
    auditIdOrInput: string | (UpsertSocCaseTriageInput & { auditId: string; updatedBy: string }),
    maybeInput?: UpsertSocCaseTriageInput & { updatedBy: string },
  ): Promise<SocCaseTriage> {
    const resolved =
      typeof auditIdOrInput === 'string'
        ? { ...(maybeInput ?? { triageStatus: 'open' as SocTriageStatus, updatedBy: 'soc-analyst' }), auditId: auditIdOrInput }
        : auditIdOrInput;
    const auditId = resolved.auditId.trim();
    const now = new Date().toISOString();
    const existingRow = this.conn()
      .prepare('SELECT * FROM soc_case_triage WHERE audit_id = ?')
      .get(auditId) as SqlRow | undefined;
    const existing = existingRow ? mapSocTriageRow(existingRow) : null;

    const assigneeEmail =
      resolved.assigneeEmail !== undefined
        ? toTrimmedNull(resolved.assigneeEmail)
        : (existing?.assigneeEmail ?? null);
    const resolutionNote =
      resolved.resolutionNote !== undefined
        ? toTrimmedNull(resolved.resolutionNote)
        : (existing?.resolutionNote ?? null);
    const ticketUrl =
      resolved.ticketUrl !== undefined
        ? toTrimmedNull(resolved.ticketUrl)
        : (existing?.ticketUrl ?? null);
    const updatedBy = resolved.updatedBy?.trim() || existing?.updatedBy || 'soc-analyst';

    this.conn()
      .prepare(
        `INSERT INTO soc_case_triage (
           audit_id, triage_status, assignee_email, resolution_note, ticket_url, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(audit_id) DO UPDATE SET
           triage_status = excluded.triage_status,
           assignee_email = excluded.assignee_email,
           resolution_note = excluded.resolution_note,
           ticket_url = excluded.ticket_url,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        auditId,
        resolved.triageStatus,
        assigneeEmail,
        resolutionNote,
        ticketUrl,
        updatedBy,
        now,
      );

    const saved = this.conn()
      .prepare('SELECT * FROM soc_case_triage WHERE audit_id = ?')
      .get(auditId) as SqlRow;
    return mapSocTriageRow(saved);
  }

  // -------------------------------------------------------------------------
  // FinOps Spend Anomalies
  // -------------------------------------------------------------------------

  public async upsertFinOpsAnomaly(input: UpsertFinOpsAnomalyInput): Promise<FinOpsAnomaly> {
    const now = new Date().toISOString();
    const existingRow = this.conn()
      .prepare('SELECT * FROM finops_anomalies WHERE anomaly_id = ?')
      .get(input.anomalyId) as SqlRow | undefined;
    const existing = existingRow ? mapFinOpsAnomalyRow(existingRow) : null;
    const nextStatus: FinOpsAnomalyStatus =
      existing && existing.status !== 'open' && (!input.status || input.status === 'open')
        ? existing.status
        : (input.status ?? existing?.status ?? 'open');
    const detectedAt = input.detectedAt ?? existing?.detectedAt ?? now;
    const detailJson =
      input.detailJson !== undefined ? input.detailJson : (existing?.detailJson ?? null);
    const updatedBy =
      input.updatedBy !== undefined ? toTrimmedNull(input.updatedBy) : (existing?.updatedBy ?? null);

    this.conn()
      .prepare(
        `INSERT INTO finops_anomalies (
           anomaly_id, scope_type, scope_id, scope_name, anomaly_type, severity,
           observed_usd, baseline_usd, z_score, status, detail_json, detected_at,
           updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(anomaly_id) DO UPDATE SET
           scope_type = excluded.scope_type,
           scope_id = excluded.scope_id,
           scope_name = excluded.scope_name,
           anomaly_type = excluded.anomaly_type,
           severity = excluded.severity,
           observed_usd = excluded.observed_usd,
           baseline_usd = excluded.baseline_usd,
           z_score = excluded.z_score,
           status = excluded.status,
           detail_json = excluded.detail_json,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.anomalyId,
        input.scopeType,
        input.scopeId,
        input.scopeName,
        input.anomalyType,
        input.severity,
        input.observedUsd,
        input.baselineUsd,
        input.zScore,
        nextStatus,
        detailJson,
        detectedAt,
        updatedBy,
        now,
      );

    const saved = this.conn()
      .prepare('SELECT * FROM finops_anomalies WHERE anomaly_id = ?')
      .get(input.anomalyId) as SqlRow;
    return mapFinOpsAnomalyRow(saved);
  }

  public async listFinOpsAnomalies(filter?: {
    status?: FinOpsAnomalyStatus;
    severity?: FinOpsAnomalySeverity;
    scopeType?: ScopeType;
    scopeId?: string;
    anomalyType?: FinOpsAnomalyType;
    limit?: number;
    offset?: number;
  }): Promise<FinOpsAnomaly[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.severity) {
      clauses.push('severity = ?');
      params.push(filter.severity);
    }
    if (filter?.scopeType) {
      clauses.push('scope_type = ?');
      params.push(filter.scopeType);
    }
    if (filter?.scopeId) {
      clauses.push('scope_id = ?');
      params.push(filter.scopeId);
    }
    if (filter?.anomalyType) {
      clauses.push('anomaly_type = ?');
      params.push(filter.anomalyType);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampRepoLimit(filter?.limit, 100, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rows = this.conn()
      .prepare(
        `SELECT * FROM finops_anomalies ${where}
         ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'acked' THEN 1 ELSE 2 END, detected_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as SqlRow[];
    return rows.map(mapFinOpsAnomalyRow);
  }

  public async updateFinOpsAnomalyStatus(
    anomalyId: string,
    status: FinOpsAnomalyStatus,
    updatedBy: string,
  ): Promise<FinOpsAnomaly | null> {
    const now = new Date().toISOString();
    const result = this.conn()
      .prepare(
        'UPDATE finops_anomalies SET status = ?, updated_by = ?, updated_at = ? WHERE anomaly_id = ?',
      )
      .run(status, updatedBy, now, anomalyId);
    if (Number(result.changes) === 0) return null;
    const row = this.conn()
      .prepare('SELECT * FROM finops_anomalies WHERE anomaly_id = ?')
      .get(anomalyId) as SqlRow | undefined;
    return row ? mapFinOpsAnomalyRow(row) : null;
  }

  public async getFinOpsAnomalyById(anomalyId: string): Promise<FinOpsAnomaly | null> {
    const row = this.conn()
      .prepare('SELECT * FROM finops_anomalies WHERE anomaly_id = ?')
      .get(anomalyId) as SqlRow | undefined;
    return row ? mapFinOpsAnomalyRow(row) : null;
  }

  public async findOpenAnomalyByScope(
    scopeType: string,
    scopeId: string,
    anomalyType?: FinOpsAnomalyType,
  ): Promise<FinOpsAnomaly | null> {
    const row = anomalyType
      ? (this.conn()
          .prepare(
            `SELECT * FROM finops_anomalies
             WHERE scope_type = ? AND scope_id = ? AND status = 'open' AND anomaly_type = ?
             ORDER BY detected_at DESC, updated_at DESC, anomaly_id DESC
             LIMIT 1`,
          )
          .get(scopeType, scopeId, anomalyType) as SqlRow | undefined)
      : (this.conn()
          .prepare(
            `SELECT * FROM finops_anomalies
             WHERE scope_type = ? AND scope_id = ? AND status = 'open'
             ORDER BY detected_at DESC, updated_at DESC, anomaly_id DESC
             LIMIT 1`,
          )
          .get(scopeType, scopeId) as SqlRow | undefined);
    return row ? mapFinOpsAnomalyRow(row) : null;
  }

  public async updateAnomalyEvent(
    id: string,
    patch: UpdateFinOpsAnomalyPatch,
  ): Promise<FinOpsAnomaly | null> {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.scopeName !== undefined) {
      sets.push('scope_name = ?');
      params.push(patch.scopeName);
    }
    if (patch.severity !== undefined) {
      sets.push('severity = ?');
      params.push(patch.severity);
    }
    if (patch.observedUsd !== undefined) {
      sets.push('observed_usd = ?');
      params.push(patch.observedUsd);
    }
    if (patch.baselineUsd !== undefined) {
      sets.push('baseline_usd = ?');
      params.push(patch.baselineUsd);
    }
    if (patch.zScore !== undefined) {
      sets.push('z_score = ?');
      params.push(patch.zScore);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.detailJson !== undefined) {
      sets.push('detail_json = ?');
      params.push(patch.detailJson);
    }
    if (patch.detectedAt !== undefined) {
      sets.push('detected_at = ?');
      params.push(patch.detectedAt);
    }
    if (patch.updatedBy !== undefined) {
      sets.push('updated_by = ?');
      params.push(toTrimmedNull(patch.updatedBy));
    }
    sets.push('updated_at = ?');
    params.push(patch.updatedAt ?? new Date().toISOString());
    params.push(id);

    const result = this.conn()
      .prepare(`UPDATE finops_anomalies SET ${sets.join(', ')} WHERE anomaly_id = ?`)
      .run(...params);
    if (Number(result.changes) === 0) return null;
    return this.getFinOpsAnomalyById(id);
  }

  public async closeOpenAnomalyByScope(
    scopeType: string,
    scopeId: string,
    reason: string,
    closedAtIso: string,
    anomalyType?: FinOpsAnomalyType,
  ): Promise<number> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const rows = anomalyType
        ? (db
            .prepare(
              `SELECT anomaly_id, detail_json FROM finops_anomalies
               WHERE scope_type = ? AND scope_id = ? AND status = 'open' AND anomaly_type = ?`,
            )
            .all(scopeType, scopeId, anomalyType) as SqlRow[])
        : (db
            .prepare(
              `SELECT anomaly_id, detail_json FROM finops_anomalies
               WHERE scope_type = ? AND scope_id = ? AND status = 'open'`,
            )
            .all(scopeType, scopeId) as SqlRow[]);
      if (rows.length === 0) return 0;
      const updateStmt = db.prepare(
        `UPDATE finops_anomalies
         SET status = 'resolved', detail_json = ?, updated_by = 'system', updated_at = ?
         WHERE anomaly_id = ? AND status = 'open'`,
      );
      let closed = 0;
      for (const r of rows) {
        const nextDetail = mergeAnomalyCloseDetail(toNullStr(r.detail_json), {
          reason,
          closedBy: 'system',
          closedAt: closedAtIso,
        });
        const res = updateStmt.run(nextDetail, closedAtIso, toStr(r.anomaly_id));
        closed += Number(res.changes ?? 0);
      }
      return closed;
    });
  }

  public async closeAllOpenAnomalies(filter: CloseAllOpenAnomaliesFilter): Promise<number> {
    const nowIso = new Date().toISOString();
    const closedBy = toTrimmedNull(filter.closedBy) ?? 'system';
    return this.withTransaction(async () => {
      const db = this.conn();
      const rows =
        filter.buId !== undefined
          ? (db
              .prepare(
                `SELECT anomaly_id, detail_json FROM finops_anomalies
                 WHERE status = 'open'
                   AND (
                     (scope_type = 'bu' AND scope_id = ?)
                     OR (scope_type = 'team' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = ?))
                     OR (scope_type = 'user' AND scope_id IN (SELECT user_id FROM users WHERE bu_id = ?))
                   )`,
              )
              .all(filter.buId, filter.buId, filter.buId) as SqlRow[])
          : (db
              .prepare("SELECT anomaly_id, detail_json FROM finops_anomalies WHERE status = 'open'")
              .all() as SqlRow[]);
      if (rows.length === 0) return 0;
      const updateStmt = db.prepare(
        `UPDATE finops_anomalies
         SET status = 'resolved', detail_json = ?, updated_by = ?, updated_at = ?
         WHERE anomaly_id = ? AND status = 'open'`,
      );
      let closed = 0;
      for (const r of rows) {
        const nextDetail = mergeAnomalyCloseDetail(toNullStr(r.detail_json), {
          reason: filter.reason,
          closedBy,
          closedAt: nowIso,
        });
        const res = updateStmt.run(nextDetail, closedBy, nowIso, toStr(r.anomaly_id));
        closed += Number(res.changes ?? 0);
      }
      return closed;
    });
  }

  public async listFinOpsAnomaliesByIds(
    anomalyIds: readonly string[],
  ): Promise<FinOpsAnomaly[]> {
    const uniqueIds = Array.from(new Set(anomalyIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const results: FinOpsAnomaly[] = [];
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(`SELECT * FROM finops_anomalies WHERE anomaly_id IN (${placeholders})`)
        .all(...chunk) as SqlRow[];
      for (const r of rows) {
        results.push(mapFinOpsAnomalyRow(r));
      }
    }
    return results;
  }

  // -------------------------------------------------------------------------
  // Non-Human / Workload Identity Federation (WIF) Service Accounts
  // -------------------------------------------------------------------------

  public async listServiceAccounts(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: ServiceAccountStatus;
    wifIssuer?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<ServiceAccount[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.wifIssuer) {
      clauses.push('wif_issuer = ?');
      params.push(filter.wifIssuer);
    }
    if (filter?.search?.trim()) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        "(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(sa_id) LIKE ? ESCAPE '\\' OR LOWER(wif_issuer) LIKE ? ESCAPE '\\' OR LOWER(wif_subject_pattern) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(description, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q, q);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampRepoLimit(filter?.limit, DEFAULT_REPO_LIST_LIMIT, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    params.push(limit, offset);
    const rows = this.conn()
      .prepare(`SELECT * FROM service_accounts ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params) as SqlRow[];
    return rows.map(mapServiceAccountRow);
  }

  public async countServiceAccounts(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: ServiceAccountStatus;
    wifIssuer?: string;
    search?: string;
  }): Promise<number> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.wifIssuer) {
      clauses.push('wif_issuer = ?');
      params.push(filter.wifIssuer);
    }
    if (filter?.search?.trim()) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        "(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(sa_id) LIKE ? ESCAPE '\\' OR LOWER(wif_issuer) LIKE ? ESCAPE '\\' OR LOWER(wif_subject_pattern) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(description, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q, q);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM service_accounts ${where}`)
      .get(...params) as SqlRow | undefined;
    return Math.round(toNum(row?.cnt, 0));
  }

  public async getServiceAccount(saId: string): Promise<ServiceAccount | null> {
    const row = this.conn()
      .prepare('SELECT * FROM service_accounts WHERE sa_id = ?')
      .get(saId) as SqlRow | undefined;
    return row ? mapServiceAccountRow(row) : null;
  }

  public async createServiceAccount(input: CreateServiceAccountInput): Promise<ServiceAccount> {
    const now = new Date().toISOString();
    const saId = input.saId?.trim() || slugify('sa', input.name);
    const allowedCidrs = Array.from(
      new Set((input.allowedCidrs ?? []).map((c) => c.trim()).filter(Boolean)),
    );
    const allowedModelIds = normalizeStringList(input.allowedModelIds);
    this.conn()
      .prepare(
        `INSERT INTO service_accounts (
           sa_id, name, description, owner_user_id, org_id, bu_id, team_id,
           wif_issuer, wif_subject_pattern, wif_audience, allowed_cidrs_json, allowed_model_ids_json,
           monthly_usd_limit, status, expires_at, last_used_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?)`,
      )
      .run(
        saId,
        input.name.trim(),
        toTrimmedNull(input.description),
        toTrimmedNull(input.ownerUserId),
        input.orgId,
        input.buId,
        input.teamId,
        input.wifIssuer.trim(),
        input.wifSubjectPattern.trim(),
        toTrimmedNull(input.wifAudience),
        JSON.stringify(allowedCidrs),
        allowedModelIds ? JSON.stringify(allowedModelIds) : null,
        input.monthlyUsdLimit,
        toTrimmedNull(input.expiresAt),
        now,
        now,
      );
    return (await this.getServiceAccount(saId))!;
  }

  public async updateServiceAccount(
    saId: string,
    input: UpdateServiceAccountInput,
  ): Promise<ServiceAccount | null> {
    const existing = await this.getServiceAccount(saId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const allowedCidrs =
      input.allowedCidrs !== undefined
        ? Array.from(new Set(input.allowedCidrs.map((c) => c.trim()).filter(Boolean)))
        : existing.allowedCidrs;
    const allowedModelIds =
      input.allowedModelIds !== undefined
        ? normalizeStringList(input.allowedModelIds)
        : existing.allowedModelIds;
    this.conn()
      .prepare(
        `UPDATE service_accounts
         SET name = ?, description = ?, owner_user_id = ?, bu_id = ?, team_id = ?,
             wif_issuer = ?, wif_subject_pattern = ?, wif_audience = ?, allowed_cidrs_json = ?,
             allowed_model_ids_json = ?, monthly_usd_limit = ?, status = ?,
             expires_at = ?, revoked_before = ?, updated_at = ?
         WHERE sa_id = ?`,
      )
      .run(
        input.name !== undefined ? input.name.trim() : existing.name,
        input.description !== undefined ? toTrimmedNull(input.description) : existing.description,
        input.ownerUserId !== undefined ? toTrimmedNull(input.ownerUserId) : existing.ownerUserId,
        input.buId ?? existing.buId,
        input.teamId ?? existing.teamId,
        input.wifIssuer !== undefined ? input.wifIssuer.trim() : existing.wifIssuer,
        input.wifSubjectPattern !== undefined
          ? input.wifSubjectPattern.trim()
          : existing.wifSubjectPattern,
        input.wifAudience !== undefined
          ? toTrimmedNull(input.wifAudience)
          : (existing.wifAudience ?? null),
        JSON.stringify(allowedCidrs),
        allowedModelIds ? JSON.stringify(allowedModelIds) : null,
        input.monthlyUsdLimit ?? existing.monthlyUsdLimit,
        input.status ?? existing.status,
        input.expiresAt !== undefined ? toTrimmedNull(input.expiresAt) : existing.expiresAt,
        input.revokedBefore !== undefined
          ? toTrimmedNull(input.revokedBefore)
          : (existing.revokedBefore ?? null),
        now,
        saId,
      );
    return this.getServiceAccount(saId);
  }

  public async revokeServiceAccount(saId: string): Promise<ServiceAccount | null> {
    const now = new Date().toISOString();
    const result = this.conn()
      .prepare(
        "UPDATE service_accounts SET status = 'revoked', revoked_before = ?, updated_at = ? WHERE sa_id = ?",
      )
      .run(now, now, saId);
    if (Number(result.changes) === 0) return null;
    return this.getServiceAccount(saId);
  }

  public async touchServiceAccountLastUsed(
    saId: string,
    atIso = new Date().toISOString(),
  ): Promise<void> {
    this.conn()
      .prepare('UPDATE service_accounts SET last_used_at = ?, updated_at = ? WHERE sa_id = ?')
      .run(atIso, atIso, saId);
  }

  public async recordAdminAuditEvent(
    event: Omit<AdminAuditEvent, 'auditId' | 'eventTs'> & {
      auditId?: string;
      eventTs?: string;
    },
  ): Promise<AdminAuditEvent> {
    const auditId = event.auditId ?? `adm-${crypto.randomUUID()}`;
    const eventTs = event.eventTs ?? new Date().toISOString();
    const clientIp = toTrimmedNull(event.clientIp);
    const userAgent = toTrimmedNull(event.userAgent);
    const authSource = toTrimmedNull(event.authSource);
    const requestId = toTrimmedNull(event.requestId);
    const buId = toTrimmedNull(event.buId);
    this.conn()
      .prepare(
        `INSERT INTO admin_audit_events (
           audit_id, event_ts, actor_email, actor_role, action,
           target_type, target_id, summary, before_json, after_json,
           client_ip, user_agent, auth_source, request_id, bu_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        auditId,
        eventTs,
        event.actorEmail,
        event.actorRole,
        event.action,
        event.targetType,
        event.targetId,
        event.summary,
        event.beforeJson ?? null,
        event.afterJson ?? null,
        clientIp,
        userAgent,
        authSource,
        requestId,
        buId,
      );
    return {
      auditId,
      eventTs,
      actorEmail: event.actorEmail,
      actorRole: event.actorRole,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      summary: event.summary,
      beforeJson: event.beforeJson ?? null,
      afterJson: event.afterJson ?? null,
      clientIp,
      userAgent,
      authSource,
      requestId,
      buId,
    };
  }

  public async insertAdminAuditEvent(
    event: Omit<AdminAuditEvent, 'auditId' | 'eventTs'> & {
      auditId?: string;
      eventTs?: string;
    },
  ): Promise<AdminAuditEvent> {
    return this.recordAdminAuditEvent(event);
  }

  public async listAdminAuditEvents(filter?: {
    action?: string;
    kind?: AdminChangeKind;
    actorEmail?: string;
    buId?: string;
    search?: string;
    fromIso?: string;
    toIso?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ events: AdminAuditEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.action) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    if (filter?.kind) clauses.push(adminChangeKindClause(filter.kind));
    if (filter?.actorEmail) {
      clauses.push('LOWER(actor_email) = ?');
      params.push(filter.actorEmail.toLowerCase());
    }
    if (filter?.buId) {
      const jsonNeedle = `"buId":"${filter.buId}"`;
      clauses.push(
        `(` +
          `bu_id = ? OR ` +
          `(target_type = 'bu' AND target_id = ?) OR ` +
          `(target_type = 'team' AND target_id IN (SELECT team_id FROM teams WHERE bu_id = ?)) OR ` +
          `(target_type = 'user' AND target_id IN (SELECT user_id FROM users WHERE bu_id = ?)) OR ` +
          `(target_type = 'enrolled_device' AND target_id IN (SELECT d.device_id FROM enrolled_devices d INNER JOIN users u ON u.user_id = d.user_id WHERE u.bu_id = ?)) OR ` +
          `(target_type = 'issued_key' AND target_id IN (SELECT k.key_id FROM issued_keys k INNER JOIN users u ON u.user_id = k.user_id WHERE u.bu_id = ?)) OR ` +
          `INSTR(COALESCE(after_json, ''), ?) > 0 OR ` +
          `INSTR(COALESCE(before_json, ''), ?) > 0` +
          `)`,
      );
      params.push(
        filter.buId,
        filter.buId,
        filter.buId,
        filter.buId,
        filter.buId,
        filter.buId,
        jsonNeedle,
        jsonNeedle,
      );
    }
    if (filter?.fromIso) {
      clauses.push('event_ts >= ?');
      params.push(filter.fromIso);
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= ?');
      params.push(filter.toIso);
    }
    if (filter?.search) {
      const q = `%${escapeLikePattern(filter.search.toLowerCase())}%`;
      clauses.push(
        "(LOWER(actor_email) LIKE ? ESCAPE '\\' OR LOWER(action) LIKE ? ESCAPE '\\' OR LOWER(target_id) LIKE ? ESCAPE '\\' OR LOWER(summary) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_audit_events ${where}`)
      .get(...params) as SqlRow;
    const limit = clampRepoLimit(filter?.limit, 50, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rows = this.conn()
      .prepare(`SELECT * FROM admin_audit_events ${where} ORDER BY event_ts DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as SqlRow[];
    return {
      events: rows.map((r) => ({
        auditId: toStr(r.audit_id),
        eventTs: toStr(r.event_ts),
        actorEmail: toStr(r.actor_email),
        actorRole: toStr(r.actor_role),
        action: toStr(r.action),
        targetType: toStr(r.target_type),
        targetId: toStr(r.target_id),
        summary: toStr(r.summary),
        beforeJson: toNullStr(r.before_json),
        afterJson: toNullStr(r.after_json),
        clientIp: toNullStr(r.client_ip),
        userAgent: toNullStr(r.user_agent),
        authSource: toNullStr(r.auth_source),
        requestId: toNullStr(r.request_id),
        buId: toNullStr(r.bu_id),
      })),
      total: toNum(countRow?.cnt, 0),
    };
  }

  // -------------------------------------------------------------------------
  // OTel Trace Spans
  // -------------------------------------------------------------------------

  public async insertTraceSpans(requestId: string, spans: TraceSpan[]): Promise<void> {
    const stmt = this.conn().prepare(
      `INSERT INTO trace_spans (
         span_id, trace_id, request_id, parent_span_id, name, service,
         start_offset_ms, duration_ms, status, attributes_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of spans) {
      stmt.run(
        s.spanId,
        s.traceId,
        requestId,
        s.parentSpanId,
        s.name,
        s.service,
        s.startOffsetMs,
        s.durationMs,
        s.status,
        JSON.stringify(s.attributes),
      );
    }
  }

  public async getTraceById(traceId: string): Promise<{
    traceId: string;
    requestId: string;
    spans: TraceSpan[];
  } | null> {
    const rows = this.conn()
      .prepare('SELECT * FROM trace_spans WHERE trace_id = ? ORDER BY start_offset_ms ASC')
      .all(traceId) as SqlRow[];
    if (rows.length === 0) return null;
    return {
      traceId,
      requestId: toStr(rows[0].request_id),
      spans: rows.map(mapSpanRow),
    };
  }

  // -------------------------------------------------------------------------
  // Deduplicated Budget Alerts
  // -------------------------------------------------------------------------

  public async recordBudgetAlertIfNew(
    dedupKey: string,
    alert: BudgetAlertEvent,
  ): Promise<BudgetAlertEvent | null> {
    const digestSentAt = alert.digestSentAt ?? null;
    const result = this.conn()
      .prepare(
        `INSERT OR IGNORE INTO budget_alerts (
           alert_id, dedup_key, event_ts, scope_type, scope_id, scope_name,
           threshold_pct, actual_pct, spend_usd, effective_limit_usd,
           requested_model, action_taken, user_email, acknowledged, digest_sent_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        alert.alertId,
        dedupKey,
        alert.eventTs,
        alert.scopeType,
        alert.scopeId,
        alert.scopeName,
        alert.thresholdPct,
        alert.actualPct,
        alert.spendUsd,
        alert.effectiveLimitUsd,
        alert.requestedModel,
        alert.actionTaken,
        alert.userEmail,
        alert.acknowledged ? 1 : 0,
        digestSentAt,
      );
    if (Number(result.changes) === 0) {
      return null;
    }
    return { ...alert, digestSentAt };
  }

  public async listBudgetAlerts(
    filter?: ListBudgetAlertsFilter,
  ): Promise<{ alerts: BudgetAlertEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.acknowledged !== undefined) {
      clauses.push('acknowledged = ?');
      params.push(filter.acknowledged ? 1 : 0);
    }
    if (filter?.scopeTypes !== undefined) {
      const expandedScopes = expandBudgetAlertScopeTypes(filter.scopeTypes);
      if (expandedScopes.length === 0) {
        return { alerts: [], total: 0 };
      }
      clauses.push(`scope_type IN (${expandedScopes.map(() => '?').join(', ')})`);
      params.push(...expandedScopes);
    }
    const effectiveFrom = filter?.fromIso ?? filter?.sinceIso;
    if (effectiveFrom) {
      clauses.push('event_ts >= ?');
      params.push(effectiveFrom);
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= ?');
      params.push(filter.toIso);
    }
    if (filter?.search?.trim()) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        "(LOWER(scope_name) LIKE ? ESCAPE '\\' OR LOWER(scope_id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(user_email, '')) LIKE ? ESCAPE '\\' OR LOWER(requested_model) LIKE ? ESCAPE '\\' OR LOWER(action_taken) LIKE ? ESCAPE '\\' OR LOWER(alert_id) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q, q, q);
    }
    if (filter?.rbacScope?.role === 'team_manager') {
      const tid = filter.rbacScope.teamId;
      clauses.push(
        `(
          (scope_type = 'team_monthly' AND scope_id = ?)
          OR (
            scope_type IN ('user_monthly', 'user_daily')
            AND (
              scope_id IN (SELECT user_id FROM users WHERE team_id = ?)
              OR (user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE team_id = ?))
            )
          )
        )`,
      );
      params.push(tid, tid, tid);
    } else if (filter?.rbacScope?.role === 'bu_admin') {
      const bid = filter.rbacScope.buId;
      clauses.push(
        `(
          (scope_type = 'bu_monthly' AND scope_id = ?)
          OR (scope_type = 'team_monthly' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = ?))
          OR (
            scope_type IN ('user_monthly', 'user_daily')
            AND (
              scope_id IN (SELECT user_id FROM users WHERE bu_id = ?)
              OR (user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE bu_id = ?))
            )
          )
        )`,
      );
      params.push(bid, bid, bid, bid);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM budget_alerts ${where}`)
      .get(...params) as SqlRow;
    const limit = clampRepoLimit(filter?.limit, 50, DEFAULT_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset, MAX_REPO_LIST_OFFSET);
    const rows = this.conn()
      .prepare(`SELECT * FROM budget_alerts ${where} ORDER BY event_ts DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as SqlRow[];
    return {
      alerts: rows.map(mapAlertRow),
      total: toNum(countRow?.cnt, 0),
    };
  }

  public async acknowledgeBudgetAlert(alertId: string): Promise<BudgetAlertEvent | null> {
    const result = this.conn()
      .prepare('UPDATE budget_alerts SET acknowledged = 1 WHERE alert_id = ?')
      .run(alertId);
    if (Number(result.changes) === 0) return null;
    const row = this.conn()
      .prepare('SELECT * FROM budget_alerts WHERE alert_id = ?')
      .get(alertId) as SqlRow | undefined;
    return row ? mapAlertRow(row) : null;
  }

  public async acknowledgeBudgetAlertsByIds(alertIds: string[]): Promise<number> {
    if (alertIds.length === 0) return 0;
    const placeholders = alertIds.map(() => '?').join(', ');
    const result = this.conn()
      .prepare(
        `UPDATE budget_alerts SET acknowledged = 1 WHERE acknowledged = 0 AND alert_id IN (${placeholders})`,
      )
      .run(...alertIds);
    return Number(result.changes ?? 0);
  }

  public async listPendingPersonalAlertDigest(sinceIso: string): Promise<BudgetAlertEvent[]> {
    const placeholders = PERSONAL_ALERT_SCOPE_TYPES.map(() => '?').join(', ');
    const rows = this.conn()
      .prepare(
        `SELECT * FROM budget_alerts
         WHERE scope_type IN (${placeholders})
           AND digest_sent_at IS NULL
           AND event_ts >= ?
         ORDER BY event_ts ASC, alert_id ASC
         LIMIT ?`,
      )
      .all(...PERSONAL_ALERT_SCOPE_TYPES, sinceIso, DEFAULT_REPO_LIST_LIMIT) as SqlRow[];
    return rows.map(mapAlertRow);
  }

  public async markAlertsDigestSent(
    alertIds: readonly string[],
    sentAtIso: string,
  ): Promise<number> {
    const uniqueIds = Array.from(new Set(alertIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return 0;
    return this.withTransaction(async () => {
      const db = this.conn();
      let updated = 0;
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const res = db
          .prepare(
            `UPDATE budget_alerts
             SET digest_sent_at = ?
             WHERE digest_sent_at IS NULL AND alert_id IN (${placeholders})`,
          )
          .run(sentAtIso, ...chunk);
        updated += Number(res.changes ?? 0);
      }
      return updated;
    });
  }

  public async recordAlertChannelDelivery(
    alertId: string,
    channel: string,
    status: AlertChannelDeliveryStatus,
    error?: string,
  ): Promise<AlertChannelDeliveryEntry> {
    const normalizedAlertId = alertId.trim();
    const normalizedChannel = channel.trim().toLowerCase();
    if (!normalizedAlertId || !normalizedChannel) {
      throw new Error('alertId and channel are required');
    }
    const updatedAt = new Date().toISOString();
    const normalizedError = status === 'failed' ? normalizeDeliveryError(error) : null;
    this.conn()
      .prepare(
        `INSERT INTO alert_channel_deliveries (alert_id, channel, status, error, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(alert_id, channel) DO UPDATE SET
           status = excluded.status,
           error = excluded.error,
           updated_at = excluded.updated_at`,
      )
      .run(normalizedAlertId, normalizedChannel, status, normalizedError, updatedAt);
    return normalizedError !== null
      ? { status, updatedAt, error: normalizedError }
      : { status, updatedAt };
  }

  public async getAlertChannelDeliveries(alertId: string): Promise<AlertChannelDeliveryMap> {
    const normalizedAlertId = alertId.trim();
    if (!normalizedAlertId) return {};
    const rows = this.conn()
      .prepare(
        `SELECT channel, status, error, updated_at
         FROM alert_channel_deliveries
         WHERE alert_id = ?
         ORDER BY channel ASC`,
      )
      .all(normalizedAlertId) as SqlRow[];
    const result: AlertChannelDeliveryMap = {};
    for (const r of rows) {
      const status: AlertChannelDeliveryStatus = toStr(r.status) === 'failed' ? 'failed' : 'sent';
      const updatedAt = toStr(r.updated_at);
      const err = toNullStr(r.error);
      result[toStr(r.channel)] = err !== null ? { status, updatedAt, error: err } : { status, updatedAt };
    }
    return result;
  }

  public async listRecentChannelHealth(sinceIso?: string): Promise<AlertChannelHealthSummary[]> {
    const cutoffIso = sinceIso ?? new Date(Date.now() - DEFAULT_CHANNEL_HEALTH_WINDOW_MS).toISOString();
    const rows = this.conn()
      .prepare(
        `SELECT
           d.channel AS channel,
           MAX(CASE WHEN d.status = 'sent' THEN d.updated_at END) AS last_success_at,
           MAX(CASE WHEN d.status = 'failed' THEN d.updated_at END) AS last_failure_at,
           SUM(CASE WHEN d.status = 'sent' THEN 1 ELSE 0 END) AS recent_success_count,
           SUM(CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END) AS recent_failure_count,
           (
             SELECT d2.error
             FROM alert_channel_deliveries d2
             WHERE d2.channel = d.channel
               AND d2.status = 'failed'
               AND d2.updated_at >= ?
             ORDER BY d2.updated_at DESC, d2.alert_id DESC
             LIMIT 1
           ) AS last_error
         FROM alert_channel_deliveries d
         WHERE d.updated_at >= ?
         GROUP BY d.channel
         ORDER BY d.channel ASC`,
      )
      .all(cutoffIso, cutoffIso) as SqlRow[];
    return rows.map((r) => {
      const lastSuccessAt = toNullStr(r.last_success_at);
      const lastFailureAt = toNullStr(r.last_failure_at);
      const lastStatus: AlertChannelDeliveryStatus =
        lastSuccessAt !== null &&
        (lastFailureAt === null || Date.parse(lastSuccessAt) > Date.parse(lastFailureAt))
          ? 'sent'
          : 'failed';
      return {
        channel: toStr(r.channel),
        lastStatus,
        lastSuccessAt,
        lastFailureAt,
        lastError: toNullStr(r.last_error),
        recentFailureCount: toNum(r.recent_failure_count, 0),
        recentSuccessCount: toNum(r.recent_success_count, 0),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Budget Counter Snapshots (Redis restart recovery)
  // -------------------------------------------------------------------------

  public async upsertBudgetCounterSnapshots(
    entries: readonly Omit<BudgetCounterSnapshotEntry, 'updatedAt'>[],
  ): Promise<number> {
    const deduped = dedupeBudgetCounterSnapshots(entries);
    if (deduped.length === 0) return 0;
    const nowIso = new Date().toISOString();
    let upserted = 0;
    await this.withTransaction(async () => {
      const stmt = this.conn().prepare(
        `INSERT INTO budget_counter_snapshots (
           redis_key, scope_type, scope_id, period_key, spend_micro_usd, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(redis_key) DO UPDATE SET
           scope_type = excluded.scope_type,
           scope_id = excluded.scope_id,
           period_key = excluded.period_key,
           spend_micro_usd = MAX(budget_counter_snapshots.spend_micro_usd, excluded.spend_micro_usd),
           updated_at = excluded.updated_at`,
      );
      for (const entry of deduped) {
        const res = stmt.run(
          entry.redisKey,
          entry.scopeType,
          entry.scopeId,
          entry.periodKey,
          entry.spendMicroUsd,
          nowIso,
        );
        upserted += Number(res.changes ?? 0);
      }
    });
    return upserted;
  }

  public async listBudgetCounterSnapshots(params: {
    dayKey: string;
    monthKey: string;
  }): Promise<BudgetCounterSnapshotEntry[]> {
    const rows = this.conn()
      .prepare(
        `SELECT redis_key, scope_type, scope_id, period_key, spend_micro_usd, updated_at
         FROM budget_counter_snapshots
         WHERE (scope_type = 'user_daily' AND period_key = ?)
            OR (scope_type <> 'user_daily' AND period_key = ?)
         ORDER BY redis_key ASC`,
      )
      .all(params.dayKey, params.monthKey) as SqlRow[];
    return rows.map((r) => ({
      redisKey: toStr(r.redis_key),
      scopeType: toStr(r.scope_type) as BudgetCounterSnapshotScopeType,
      scopeId: toStr(r.scope_id),
      periodKey: toStr(r.period_key),
      spendMicroUsd: Math.round(toNum(r.spend_micro_usd, 0)),
      updatedAt: toStr(r.updated_at),
    }));
  }

  public async pruneBudgetCounterSnapshots(olderThanIso: string): Promise<number> {
    const res = this.conn()
      .prepare('DELETE FROM budget_counter_snapshots WHERE updated_at < ?')
      .run(olderThanIso);
    return Number(res.changes ?? 0);
  }

  public async recordSamlAssertionReplay(
    assertionId: string,
    expiresAtIso: string,
  ): Promise<boolean> {
    const cleanId = assertionId.trim();
    if (!cleanId) return false;
    const nowIso = new Date().toISOString();
    return this.withTransaction(async () => {
      const db = this.conn();
      db.prepare('DELETE FROM saml_assertion_replays WHERE assertion_id = ? AND expires_at <= ?').run(
        cleanId,
        nowIso,
      );
      const res = db
        .prepare(
          `INSERT OR IGNORE INTO saml_assertion_replays (assertion_id, expires_at, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(cleanId, expiresAtIso, nowIso);
      return Number(res.changes ?? 0) > 0;
    });
  }

  public async pruneExpiredSamlAssertionReplays(
    nowIso = new Date().toISOString(),
    limit = 5_000,
  ): Promise<number> {
    const safeLimit = clampRepoLimit(limit, 5_000, 50_000);
    const res = this.conn()
      .prepare(
        `DELETE FROM saml_assertion_replays
         WHERE rowid IN (
           SELECT rowid FROM saml_assertion_replays WHERE expires_at <= ? LIMIT ?
         )`,
      )
      .run(nowIso, safeLimit);
    return Number(res.changes ?? 0);
  }

  public async enqueueRevocationOutbox(
    input: EnqueueRevocationOutboxInput,
  ): Promise<RevocationOutboxEntry> {
    const id = input.id?.trim() || crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const nextRetryAt = input.nextRetryAt ?? nowIso;
    const payloadJson =
      typeof input.payload === 'string'
        ? input.payload
        : JSON.stringify(input.payload ?? {});
    this.conn()
      .prepare(
        `INSERT INTO revocation_outbox (
           id, kind, target_id, payload_json, attempts, last_error, next_retry_at, created_at
         ) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(id, input.kind.trim(), input.targetId.trim(), payloadJson, input.lastError ?? null, nextRetryAt, nowIso);
    return {
      id,
      kind: input.kind.trim(),
      targetId: input.targetId.trim(),
      payloadJson,
      attempts: 0,
      lastError: input.lastError ?? null,
      nextRetryAt,
      createdAt: nowIso,
    };
  }

  public async listDueRevocationOutbox(
    nowIso = new Date().toISOString(),
    limit = 100,
  ): Promise<RevocationOutboxEntry[]> {
    const safeLimit = clampRepoLimit(limit, 100, 1_000);
    const rows = this.conn()
      .prepare(
        `SELECT * FROM revocation_outbox
         WHERE next_retry_at <= ?
         ORDER BY next_retry_at ASC, created_at ASC
         LIMIT ?`,
      )
      .all(nowIso, safeLimit) as SqlRow[];
    return rows.map((r) => ({
      id: toStr(r.id),
      kind: toStr(r.kind),
      targetId: toStr(r.target_id),
      payloadJson: toStr(r.payload_json, '{}'),
      attempts: Math.max(0, Math.round(toNum(r.attempts, 0))),
      lastError: toNullStr(r.last_error),
      nextRetryAt: toStr(r.next_retry_at),
      createdAt: toStr(r.created_at),
    }));
  }

  public async markRevocationOutboxDone(id: string): Promise<boolean> {
    const res = this.conn().prepare('DELETE FROM revocation_outbox WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  public async markRevocationOutboxFailed(
    id: string,
    error: string,
    nextRetryAtIso: string,
  ): Promise<boolean> {
    const res = this.conn()
      .prepare(
        `UPDATE revocation_outbox
         SET attempts = attempts + 1, last_error = ?, next_retry_at = ?
         WHERE id = ?`,
      )
      .run(error.slice(0, 2_000), nextRetryAtIso, id);
    return Number(res.changes ?? 0) > 0;
  }

  private pruneTableBatched(
    sql: string,
    params: Array<string | number>,
    batchSize: number,
    maxBatches: number,
  ): number {
    const stmt = this.conn().prepare(sql);
    let total = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const res = stmt.run(...params, batchSize);
      const deleted = Number(res.changes ?? 0);
      total += deleted;
      if (deleted < batchSize) break;
    }
    return total;
  }

  public async pruneExpiredAuthAndTelemetry(
    params: PruneExpiredAuthAndTelemetryParams,
  ): Promise<PruneExpiredAuthAndTelemetryResult> {
    const batchSize = clampRepoLimit(params.batchSize, 5_000, 25_000);
    const maxBatches = clampRepoLimit(params.maxBatchesPerTable, 20, 200);
    const result: PruneExpiredAuthAndTelemetryResult = {
      samlAssertionReplays: this.pruneTableBatched(
        'DELETE FROM saml_assertion_replays WHERE rowid IN (SELECT rowid FROM saml_assertion_replays WHERE expires_at <= ? LIMIT ?)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      partnerAssertionJtis: this.pruneTableBatched(
        'DELETE FROM partner_assertion_jtis WHERE rowid IN (SELECT rowid FROM partner_assertion_jtis WHERE expires_at <= ? LIMIT ?)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      partnerSsoCodes: this.pruneTableBatched(
        'DELETE FROM partner_sso_codes WHERE rowid IN (SELECT rowid FROM partner_sso_codes WHERE expires_at <= ? LIMIT ?)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      brokerEnrollments: this.pruneTableBatched(
        'DELETE FROM broker_enrollments WHERE rowid IN (SELECT rowid FROM broker_enrollments WHERE expires_at <= ? LIMIT ?)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      inactiveIssuedKeys: params.inactiveKeyCutoffIso
        ? this.pruneTableBatched(
            `DELETE FROM issued_keys WHERE rowid IN (
               SELECT rowid FROM issued_keys
               WHERE is_eval_runner = 0
                 AND ((revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?)
               LIMIT ?
             )`,
            [params.inactiveKeyCutoffIso, params.inactiveKeyCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      traceSpans: params.traceSpansCutoffIso
        ? this.pruneTableBatched(
            `DELETE FROM trace_spans WHERE rowid IN (
               SELECT ts.rowid FROM trace_spans ts
               INNER JOIN finops_events fe ON fe.request_id = ts.request_id
               WHERE fe.event_ts < ?
               LIMIT ?
             )`,
            [params.traceSpansCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      finopsEvents: params.finopsCutoffIso
        ? this.pruneTableBatched(
            'DELETE FROM finops_events WHERE rowid IN (SELECT rowid FROM finops_events WHERE event_ts < ? LIMIT ?)',
            [params.finopsCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      toolUsageEvents: params.toolUsageCutoffIso
        ? this.pruneTableBatched(
            'DELETE FROM tool_usage_events WHERE rowid IN (SELECT rowid FROM tool_usage_events WHERE event_ts < ? LIMIT ?)',
            [params.toolUsageCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      budgetAlerts: params.budgetAlertsCutoffIso
        ? this.pruneTableBatched(
            'DELETE FROM budget_alerts WHERE rowid IN (SELECT rowid FROM budget_alerts WHERE event_ts < ? LIMIT ?)',
            [params.budgetAlertsCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
    };
    return result;
  }

  // -------------------------------------------------------------------------
  // Plane A (Tools): Antigravity Tool & Agentic Usage Events
  // -------------------------------------------------------------------------

  public async insertToolUsageEvent(event: ToolUsageEvent): Promise<void> {
    this.conn()
      .prepare(
        `INSERT OR REPLACE INTO tool_usage_events (
           event_id, event_ts, telemetry_source, event_kind,
           request_id, trace_id, conversation_id, trajectory_id, execution_id, tool_call_id,
           org_id, bu_id, team_id, user_id, user_email,
           client_surface, client_version, auth_method, served_model,
           tool_name, tool_category, mcp_server, step_type, status, error_code,
           duration_ms, arg_bytes, result_bytes, result_est_tokens,
           declared_tool_count, tool_schema_est_tokens, attributed_usd,
           generator_invocations, programming_language, termination_reason,
           repo_slug, project_tag, workflow_type
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.eventId,
        event.eventTs,
        event.telemetrySource,
        event.eventKind,
        event.requestId,
        event.traceId,
        event.conversationId,
        event.trajectoryId,
        event.executionId,
        event.toolCallId,
        event.orgId,
        event.buId,
        event.teamId,
        event.userId,
        event.userEmail,
        event.clientSurface,
        event.clientVersion,
        event.authMethod,
        event.servedModel,
        event.toolName,
        event.toolCategory,
        event.mcpServer,
        event.stepType,
        event.status,
        event.errorCode,
        event.durationMs,
        event.argBytes,
        event.resultBytes,
        event.resultEstTokens,
        event.declaredToolCount,
        event.toolSchemaEstTokens,
        event.attributedUsd,
        event.generatorInvocations,
        event.programmingLanguage,
        event.terminationReason,
        toTrimmedNull(event.repoSlug),
        toTrimmedNull(event.projectTag),
        toTrimmedNull(event.workflowType),
      );
  }

  public async listToolUsageEvents(
    filter?: ToolUsageQueryFilter,
  ): Promise<{ events: ToolUsageEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.userId) {
      clauses.push('user_id = ?');
      params.push(filter.userId);
    }
    if (filter?.sinceIso) {
      clauses.push('event_ts >= ?');
      params.push(filter.sinceIso);
    }
    if (filter?.untilIso) {
      clauses.push('event_ts < ?');
      params.push(filter.untilIso);
    }
    if (filter?.fromIso) {
      clauses.push('event_ts >= ?');
      params.push(filter.fromIso);
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= ?');
      params.push(filter.toIso);
    }
    if (filter?.toolCategory) {
      const spellings = TOOL_CATEGORY_SPELLINGS[filter.toolCategory];
      clauses.push(`LOWER(tool_category) IN (${spellings.map(() => '?').join(', ')})`);
      params.push(...spellings);
    }
    if (filter?.mcpServer) {
      clauses.push(`LOWER(COALESCE(mcp_server, '')) = LOWER(?)`);
      params.push(filter.mcpServer);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.telemetrySource) {
      clauses.push('telemetry_source = ?');
      params.push(filter.telemetrySource);
    }
    if (filter?.eventKind) {
      clauses.push('event_kind = ?');
      params.push(filter.eventKind);
    }
    if (filter?.repoSlug) {
      clauses.push('repo_slug = ?');
      params.push(filter.repoSlug);
    }
    if (filter?.projectTag) {
      clauses.push('project_tag = ?');
      params.push(filter.projectTag);
    }
    if (filter?.workflowType) {
      clauses.push('workflow_type = ?');
      params.push(filter.workflowType);
    }
    if (filter?.search) {
      clauses.push(
        `(LOWER(tool_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(mcp_server, '')) LIKE ? ESCAPE '\\' OR LOWER(user_email) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(trace_id, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(error_code, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(repo_slug, '')) LIKE ? ESCAPE '\\')`,
      );
      const like = `%${escapeLikePattern(filter.search.toLowerCase())}%`;
      params.push(like, like, like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM tool_usage_events ${where}`)
      .get(...params) as SqlRow;
    const limit = clampRepoLimit(filter?.limit, 100, 25_000);
    const offset = clampRepoOffset(filter?.offset);
    const rows = this.conn()
      .prepare(`SELECT * FROM tool_usage_events ${where} ORDER BY event_ts DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as SqlRow[];
    return {
      events: rows.map(mapToolUsageRow),
      total: toNum(countRow?.cnt, 0),
    };
  }

  public async listToolUsageEventsForRange(
    filter: ToolUsageQueryFilter,
  ): Promise<ToolUsageEvent[]> {
    const res = await this.listToolUsageEvents({
      ...filter,
      limit: Math.min(25_000, filter.limit ?? 20_000),
      offset: filter.offset ?? 0,
    });
    return res.events;
  }

  public async getToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM tool_usage_events WHERE trace_id = ? ORDER BY event_ts ASC LIMIT 200')
      .all(traceId) as SqlRow[];
    return rows.map(mapToolUsageRow);
  }

  public async listToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]> {
    return this.getToolUsageEventsByTraceId(traceId);
  }

  // -------------------------------------------------------------------------
  // Push-Down Deep-Dive Analytics & Gateway SLO Fallback
  // -------------------------------------------------------------------------

  private deepDiveAdapter(): DeepDiveDbAdapter {
    return {
      dialect: SQLITE_DEEP_DIVE_DIALECT,
      query: async (sql, params) =>
        this.conn()
          .prepare(sql)
          .all(...params) as SqlRow[],
      listModels: () => this.listModels(),
      listOrganizations: () => this.listOrganizations(),
      listBusinessUnits: () => this.listBusinessUnits(),
      listTeams: () => this.listTeams(),
      listBudgetPolicies: () => this.listBudgetPolicies(),
    };
  }

  public async getGatewaySloSummary(
    sinceIso: string,
    scopeOrWindowHours?: number | GatewaySloScopeOptions,
  ): Promise<ExtendedGatewaySloSummary> {
    return runGatewaySloSummary(this.deepDiveAdapter(), sinceIso, scopeOrWindowHours);
  }

  public async getDeepDiveSessions(
    filter: DeepDiveFilter,
    _timeZone?: string,
  ): Promise<DeepDiveSessionsData> {
    return runDeepDiveSessions(this.deepDiveAdapter(), filter);
  }

  public async getDeepDiveAttribution(
    filter: DeepDiveFilter & { dimension?: AttributionDimension },
    timeZone?: string,
  ): Promise<DeepDiveAttributionData> {
    return runDeepDiveAttribution(this.deepDiveAdapter(), filter, timeZone);
  }

  public async getDeepDiveGovernance(
    filter: DeepDiveFilter,
    backtestThresholds?: GovernanceBacktestOptions | null,
    timeZone?: string,
  ): Promise<DeepDiveGovernanceData> {
    return runDeepDiveGovernance(this.deepDiveAdapter(), filter, backtestThresholds, timeZone);
  }

  public async getDeepDiveReliability(
    filter: DeepDiveFilter,
    timeZone?: string,
    sloTargetPct?: number,
  ): Promise<DeepDiveReliabilityData> {
    return runDeepDiveReliability(this.deepDiveAdapter(), filter, timeZone, sloTargetPct);
  }

  public async getModelEfforts(filter: DeepDiveFilter): Promise<ModelEffortRow[]> {
    return runModelEfforts(this.deepDiveAdapter(), filter);
  }

  public async getSessionLengths(filter: DeepDiveFilter): Promise<SessionLengthRow[]> {
    return runSessionLengths(this.deepDiveAdapter(), filter);
  }

  public async getScopeMonths(
    filter: DeepDiveFilter,
    level: 'bu' | 'team',
    months: readonly MonthStart[],
  ): Promise<ScopeMonthRow[]> {
    return runScopeMonths(this.deepDiveAdapter(), filter, level, months);
  }

  public async getDaySpend(filter: DeepDiveFilter, timeZone?: string): Promise<DaySpendRow[]> {
    return runDaySpend(this.deepDiveAdapter(), filter, timeZone);
  }

  public async getDeepDiveCohorts(
    filter: DeepDiveFilter,
    seatPriceUsd?: number,
    options?: { granularity?: 'week' | 'month'; timeZone?: string },
  ): Promise<DeepDiveCohortsData> {
    return runDeepDiveCohorts(this.deepDiveAdapter(), filter, seatPriceUsd, options);
  }

  public async getDeepDiveRunway(
    filter: DeepDiveFilter & DeepDiveRunwayOptions,
    _timeZone?: string,
  ): Promise<DeepDiveRunwayData> {
    return runDeepDiveRunway(this.deepDiveAdapter(), filter);
  }

  public async getDeepDiveCompare(
    filter: DeepDiveFilter,
    scopeType: ScopeType,
    scopeIds: readonly string[],
    months?: number,
    timeZone?: string,
  ): Promise<DeepDiveCompareData> {
    return runDeepDiveCompare(this.deepDiveAdapter(), filter, scopeType, scopeIds, months, timeZone);
  }

  public async getToolDeepDiveDiagnostics(
    filter: DeepDiveFilter,
    _timeZone?: string,
  ): Promise<ToolDeepDiveDiagnosticsData> {
    return runToolDeepDiveDiagnostics(this.deepDiveAdapter(), filter);
  }

  public async getPersonalDeepDive(
    userId: string,
    sinceIso: string,
    untilIso?: string,
    timeZone?: string,
  ): Promise<PersonalDeepDiveResult> {
    return runPersonalDeepDive(this.deepDiveAdapter(), userId, sinceIso, untilIso, timeZone);
  }

  public async getInferenceToolTokenSummary(filter: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    userId?: string;
    sinceIso: string;
    untilIso?: string;
  }): Promise<InferenceToolTokenSummary> {
    const clauses: string[] = ['event_ts >= ?'];
    const params: Array<string | number> = [filter.sinceIso];
    if (filter.untilIso) {
      clauses.push('event_ts < ?');
      params.push(filter.untilIso);
    }
    if (filter.orgId) {
      clauses.push('org_id = ?');
      params.push(filter.orgId);
    }
    if (filter.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter.teamId) {
      clauses.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.userId) {
      clauses.push('user_id = ?');
      params.push(filter.userId);
    }
    const row = this.conn()
      .prepare(
        `SELECT
           COUNT(*) AS total_requests,
           COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
           COALESCE(SUM(COALESCE(tool_schema_est_tokens, 0)), 0) AS total_schema_est_tokens,
           COALESCE(SUM(estimated_usd), 0) AS total_estimated_usd
         FROM finops_events
         WHERE ${clauses.join(' AND ')}`,
      )
      .get(...params) as SqlRow;
    return {
      totalRequests: toNum(row?.total_requests),
      totalInputTokens: toNum(row?.total_input_tokens),
      totalSchemaEstTokens: toNum(row?.total_schema_est_tokens),
      totalEstimatedUsd: toNum(row?.total_estimated_usd),
    };
  }

  // -------------------------------------------------------------------------
  // Zero-Key-Exposure Broker: Enrolled Devices
  // -------------------------------------------------------------------------

  public async createEnrolledDevice(
    input: CreateEnrolledDeviceInput,
  ): Promise<EnrolledDeviceRecord> {
    const now = new Date().toISOString();
    const deviceId = input.deviceId?.trim() || `dev-${crypto.randomUUID()}`;
    const refreshFamilyId = input.refreshFamilyId?.trim() || `fam-${crypto.randomUUID()}`;
    const createdAt = input.createdAt ?? now;
    const lastSeenAt = input.lastSeenAt ?? createdAt;

    this.conn()
      .prepare(
        `INSERT INTO enrolled_devices (
           device_id, user_id, device_name, os, arch, client_version,
           public_jwk_json, jwk_thumbprint, refresh_token_hash, prev_refresh_token_hash,
           refresh_family_id, refresh_expires_at, status, created_at, last_seen_at,
           revoked_at, revoke_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'active', ?, ?, NULL, NULL)`,
      )
      .run(
        deviceId,
        input.userId,
        input.deviceName,
        input.os,
        input.arch,
        input.clientVersion,
        input.publicJwkJson,
        input.jwkThumbprint,
        input.refreshTokenHash,
        refreshFamilyId,
        input.refreshExpiresAt,
        createdAt,
        lastSeenAt,
      );
    return (await this.getEnrolledDevice(deviceId))!;
  }

  public async getEnrolledDevice(deviceId: string): Promise<EnrolledDeviceRecord | null> {
    const row = this.conn()
      .prepare(
        `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
                u.bu_id AS bu_id, u.team_id AS team_id
         FROM enrolled_devices d
         LEFT JOIN users u ON u.user_id = d.user_id
         WHERE d.device_id = ?`,
      )
      .get(deviceId) as SqlRow | undefined;
    return row ? mapEnrolledDeviceRecordRow(row) : null;
  }

  public async listEnrolledDevices(
    filter?: ListEnrolledDevicesFilter,
  ): Promise<ListEnrolledDevicesResult> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.status && filter.status !== 'all') {
      clauses.push('d.status = ?');
      params.push(filter.status);
    }
    if (filter?.buId) {
      clauses.push('u.bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.teamId) {
      clauses.push('u.team_id = ?');
      params.push(filter.teamId);
    }
    if (filter?.userId) {
      clauses.push('d.user_id = ?');
      params.push(filter.userId);
    }
    if (filter?.search) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        `(LOWER(d.device_name) LIKE ? ESCAPE '\\' OR LOWER(d.device_id) LIKE ? ESCAPE '\\' OR LOWER(d.os) LIKE ? ESCAPE '\\' OR LOWER(d.arch) LIKE ? ESCAPE '\\' OR LOWER(d.jwk_thumbprint) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.email, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.display_name, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(q, q, q, q, q, q, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.conn()
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM enrolled_devices d
         LEFT JOIN users u ON u.user_id = d.user_id
         ${where}`,
      )
      .get(...params) as SqlRow;
    const total = toNum(countRow?.cnt, 0);
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter?.pageSize ?? 25)));
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(totalPages, Math.max(1, Math.floor(filter?.page ?? 1)));
    const offset = (page - 1) * pageSize;

    const rows = this.conn()
      .prepare(
        `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
                u.bu_id AS bu_id, u.team_id AS team_id
         FROM enrolled_devices d
         LEFT JOIN users u ON u.user_id = d.user_id
         ${where}
         ORDER BY d.last_seen_at DESC, d.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as SqlRow[];

    return {
      items: rows.map((r) => toPublicEnrolledDevice(mapEnrolledDeviceRecordRow(r))),
      total,
      page,
      pageSize,
      totalPages,
    };
  }

  public async listActiveDevicesForUser(userId: string): Promise<EnrolledDeviceRecord[]> {
    const rows = this.conn()
      .prepare(
        `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
                u.bu_id AS bu_id, u.team_id AS team_id
         FROM enrolled_devices d
         LEFT JOIN users u ON u.user_id = d.user_id
         WHERE d.user_id = ? AND d.status = 'active'
         ORDER BY d.created_at ASC`,
      )
      .all(userId) as SqlRow[];
    return rows.map(mapEnrolledDeviceRecordRow);
  }

  public async countActiveDevicesByUser(
    userIds?: readonly string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (userIds !== undefined) {
      const uniqueIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
      if (uniqueIds.length === 0) return counts;
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.conn()
          .prepare(
            `SELECT user_id, COUNT(*) AS cnt
             FROM enrolled_devices
             WHERE status = 'active' AND user_id IN (${placeholders})
             GROUP BY user_id`,
          )
          .all(...chunk) as SqlRow[];
        for (const r of rows) {
          counts.set(toStr(r.user_id), Math.round(toNum(r.cnt, 0)));
        }
      }
      return counts;
    }
    const rows = this.conn()
      .prepare(
        `SELECT user_id, COUNT(*) AS cnt
         FROM enrolled_devices
         WHERE status = 'active'
         GROUP BY user_id`,
      )
      .all() as SqlRow[];
    for (const r of rows) {
      counts.set(toStr(r.user_id), Math.round(toNum(r.cnt, 0)));
    }
    return counts;
  }

  public async rotateDeviceRefreshToken(
    deviceId: string,
    input: RotateDeviceRefreshTokenInput,
  ): Promise<EnrolledDeviceRecord | null> {
    const nowIso = input.lastSeenAt ?? new Date().toISOString();
    const trimmedClientVersion = input.clientVersion?.trim() || '';
    const keepPrev = input.keepPrevRefreshTokenHash === true;
    const db = this.conn();
    const setClauses: string[] = [];
    const params: Array<string> = [];
    let expectedHash = input.expectedRefreshTokenHash;

    if (!keepPrev) {
      const currentRow = db
        .prepare(
          `SELECT refresh_token_hash, prev_refresh_token_hash, consumed_refresh_hashes_json
           FROM enrolled_devices
           WHERE device_id = ? AND status = 'active'`,
        )
        .get(deviceId) as SqlRow | undefined;
      if (!currentRow) return null;
      const currentHash = toStr(currentRow.refresh_token_hash);
      if (expectedHash !== undefined && currentHash !== expectedHash) {
        return null;
      }
      expectedHash = currentHash;
      const existingPrev = toNullStr(currentRow.prev_refresh_token_hash);
      const existingConsumed = parseConsumedRefreshTokenHashes(
        currentRow.consumed_refresh_hashes_json,
      );
      const nextConsumed =
        existingPrev && existingPrev !== currentHash
          ? appendConsumedRefreshTokenHash(existingConsumed, existingPrev)
          : existingConsumed;
      setClauses.push(
        'consumed_refresh_hashes_json = ?',
        'prev_refresh_token_hash = refresh_token_hash',
        'prev_refresh_rotated_at = ?',
      );
      params.push(JSON.stringify(nextConsumed), nowIso);
    }

    setClauses.push('refresh_token_hash = ?', 'refresh_expires_at = ?', 'last_seen_at = ?');
    params.push(input.newRefreshTokenHash, input.newRefreshExpiresAt, nowIso);
    if (trimmedClientVersion) {
      setClauses.push('client_version = ?');
      params.push(trimmedClientVersion);
    }
    const whereClauses = ['device_id = ?', "status = 'active'"];
    params.push(deviceId);
    if (expectedHash !== undefined) {
      whereClauses.push('refresh_token_hash = ?');
      params.push(expectedHash);
    }
    const result = db
      .prepare(
        `UPDATE enrolled_devices
         SET ${setClauses.join(', ')}
         WHERE ${whereClauses.join(' AND ')}`,
      )
      .run(...params);
    if (Number(result.changes) === 0) return null;
    return this.getEnrolledDevice(deviceId);
  }

  public async revokeEnrolledDevice(
    deviceId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<EnrolledDeviceRecord | null> {
    const existing = await this.getEnrolledDevice(deviceId);
    if (!existing) return null;
    this.conn()
      .prepare(
        `UPDATE enrolled_devices
         SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?), revoke_reason = COALESCE(revoke_reason, ?)
         WHERE device_id = ?`,
      )
      .run(revokedAt, reason, deviceId);
    return this.getEnrolledDevice(deviceId);
  }

  public async revokeAllDevicesForUser(
    userId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<EnrolledDeviceRecord[]> {
    const active = await this.listActiveDevicesForUser(userId);
    if (active.length === 0) return [];
    this.conn()
      .prepare(
        `UPDATE enrolled_devices
         SET status = 'revoked', revoked_at = ?, revoke_reason = ?
         WHERE user_id = ? AND status = 'active'`,
      )
      .run(revokedAt, reason, userId);
    return active.map((d) => ({
      ...d,
      status: 'revoked',
      revokedAt,
      revokeReason: reason,
    }));
  }

  public async revokeDeviceFamily(
    refreshFamilyId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<EnrolledDeviceRecord[]> {
    const rows = this.conn()
      .prepare(
        `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
                u.bu_id AS bu_id, u.team_id AS team_id
         FROM enrolled_devices d
         LEFT JOIN users u ON u.user_id = d.user_id
         WHERE d.refresh_family_id = ? AND d.status = 'active'`,
      )
      .all(refreshFamilyId) as SqlRow[];
    if (rows.length === 0) return [];
    this.conn()
      .prepare(
        `UPDATE enrolled_devices
         SET status = 'revoked', revoked_at = ?, revoke_reason = ?
         WHERE refresh_family_id = ? AND status = 'active'`,
      )
      .run(revokedAt, reason, refreshFamilyId);
    return rows.map((r) => ({
      ...mapEnrolledDeviceRecordRow(r),
      status: 'revoked',
      revokedAt,
      revokeReason: reason,
    }));
  }

  // -------------------------------------------------------------------------
  // Zero-Key-Exposure Broker: Device Enrollments & Bootstrap Sessions
  // -------------------------------------------------------------------------

  public async createBrokerEnrollment(
    input: CreateBrokerEnrollmentInput,
  ): Promise<BrokerEnrollmentRecord> {
    const now = input.createdAt ?? new Date().toISOString();
    const enrollmentId = input.enrollmentId?.trim() || `enr-${crypto.randomUUID()}`;
    this.conn()
      .prepare(
        `INSERT INTO broker_enrollments (
           enrollment_id, user_code, device_name, os, arch, client_version,
           public_jwk_json, jwk_thumbprint, code_challenge, status,
           approved_user_id, exchange_code, bootstrap_code_hash, bootstrap_team_id,
           request_ip_prefix, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        enrollmentId,
        input.userCode ?? null,
        input.deviceName ?? '',
        input.os ?? '',
        input.arch ?? '',
        input.clientVersion ?? '',
        input.publicJwkJson ?? '{}',
        input.jwkThumbprint ?? '',
        input.codeChallenge ?? '',
        input.status ?? 'pending',
        input.approvedUserId ?? null,
        input.exchangeCode ?? null,
        input.bootstrapCodeHash ?? null,
        input.bootstrapTeamId ?? null,
        input.requestIpPrefix ?? null,
        input.expiresAt,
        now,
      );
    return (await this.getBrokerEnrollment(enrollmentId))!;
  }

  public async getBrokerEnrollment(
    enrollmentId: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const row = this.conn()
      .prepare('SELECT * FROM broker_enrollments WHERE enrollment_id = ?')
      .get(enrollmentId) as SqlRow | undefined;
    return row ? mapBrokerEnrollmentRow(row) : null;
  }

  public async getBrokerEnrollmentByUserCode(
    userCode: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const normalized = userCode.trim().toUpperCase();
    if (!normalized) return null;
    const row = this.conn()
      .prepare('SELECT * FROM broker_enrollments WHERE UPPER(user_code) = ?')
      .get(normalized) as SqlRow | undefined;
    return row ? mapBrokerEnrollmentRow(row) : null;
  }

  public async getBrokerEnrollmentByBootstrapHash(
    bootstrapCodeHash: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const trimmed = bootstrapCodeHash.trim();
    if (!trimmed) return null;
    const row = this.conn()
      .prepare('SELECT * FROM broker_enrollments WHERE bootstrap_code_hash = ?')
      .get(trimmed) as SqlRow | undefined;
    return row ? mapBrokerEnrollmentRow(row) : null;
  }

  public async approveBrokerEnrollment(
    enrollmentId: string,
    input: ApproveBrokerEnrollmentInput,
  ): Promise<BrokerEnrollmentRecord | null> {
    const nowIso = new Date().toISOString();
    const result = this.conn()
      .prepare(
        `UPDATE broker_enrollments
         SET status = 'approved', approved_user_id = ?, exchange_code = ?
         WHERE enrollment_id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(input.approvedUserId, input.exchangeCode, enrollmentId, nowIso);
    if (Number(result.changes) === 0) return null;
    return this.getBrokerEnrollment(enrollmentId);
  }

  public async consumeBrokerEnrollment(
    enrollmentId: string,
    consumedAt = new Date().toISOString(),
  ): Promise<BrokerEnrollmentRecord | null> {
    const result = this.conn()
      .prepare(
        `UPDATE broker_enrollments
         SET status = 'consumed', consumed_at = ?
         WHERE enrollment_id = ? AND status = 'approved' AND consumed_at IS NULL AND expires_at > ?`,
      )
      .run(consumedAt, enrollmentId, consumedAt);
    if (Number(result.changes) === 0) return null;
    return this.getBrokerEnrollment(enrollmentId);
  }

  public async expireBrokerEnrollment(
    enrollmentId: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const nowIso = new Date().toISOString();
    const result = this.conn()
      .prepare(
        `UPDATE broker_enrollments
         SET status = 'expired', expires_at = ?
         WHERE enrollment_id = ? AND status = 'pending'`,
      )
      .run(nowIso, enrollmentId);
    if (Number(result.changes) === 0) return null;
    return this.getBrokerEnrollment(enrollmentId);
  }

  // -------------------------------------------------------------------------
  // Partner Federation Configs & Assertion Replay Guard
  // -------------------------------------------------------------------------

  public async listPartnerConfigs(): Promise<PartnerFederationConfig[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM partner_federation_configs ORDER BY name ASC, created_at ASC')
      .all() as SqlRow[];
    return rows.map(mapPartnerConfigRow);
  }

  public async getPartnerConfig(partnerId: string): Promise<PartnerFederationConfig | null> {
    const row = this.conn()
      .prepare('SELECT * FROM partner_federation_configs WHERE partner_id = ?')
      .get(partnerId) as SqlRow | undefined;
    return row ? mapPartnerConfigRow(row) : null;
  }

  public async getPartnerConfigByIssuer(
    issuer: string,
  ): Promise<PartnerFederationConfig | null> {
    const trimmed = issuer.trim();
    if (!trimmed) return null;
    const row = this.conn()
      .prepare('SELECT * FROM partner_federation_configs WHERE issuer = ?')
      .get(trimmed) as SqlRow | undefined;
    return row ? mapPartnerConfigRow(row) : null;
  }

  public async createPartnerConfig(
    input: CreatePartnerFederationInput,
  ): Promise<PartnerFederationConfig> {
    const now = new Date().toISOString();
    const partnerId = input.partnerId?.trim() || slugify('partner', input.name);
    const allowedTeamIds = Array.from(
      new Set((input.allowedTeamIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    this.conn()
      .prepare(
        `INSERT INTO partner_federation_configs (
           partner_id, name, enabled, issuer, audience, verification_method,
           jwks_url, public_key_pem, secret_env_var, citizen_id_claim,
           email_domain_fallback, default_team_id, allowed_team_ids_json, allow_auto_provision,
           default_monthly_usd_limit, default_daily_usd_limit, max_parallel_requests,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        partnerId,
        input.name,
        (input.enabled ?? true) ? 1 : 0,
        input.issuer.trim(),
        input.audience.trim(),
        input.verificationMethod,
        input.jwksUrl ?? null,
        input.publicKeyPem ?? null,
        input.secretEnvVar ?? null,
        input.citizenIdClaim ?? 'pid',
        input.emailDomainFallback ?? 'citizen.gov.local',
        input.defaultTeamId ?? null,
        JSON.stringify(allowedTeamIds),
        (input.allowAutoProvision ?? true) ? 1 : 0,
        input.defaultMonthlyUsdLimit ?? 10,
        input.defaultDailyUsdLimit ?? 2,
        input.maxParallelRequests ?? 2,
        now,
        now,
      );
    return (await this.getPartnerConfig(partnerId))!;
  }

  public async updatePartnerConfig(
    partnerId: string,
    input: UpdatePartnerFederationInput,
  ): Promise<PartnerFederationConfig | null> {
    const existing = await this.getPartnerConfig(partnerId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextAllowedTeamIds =
      input.allowedTeamIds !== undefined
        ? Array.from(new Set(input.allowedTeamIds.map((id) => id.trim()).filter(Boolean)))
        : (existing.allowedTeamIds ?? []);
    this.conn()
      .prepare(
        `UPDATE partner_federation_configs
         SET name = ?, enabled = ?, issuer = ?, audience = ?, verification_method = ?,
             jwks_url = ?, public_key_pem = ?, secret_env_var = ?, citizen_id_claim = ?,
             email_domain_fallback = ?, default_team_id = ?, allowed_team_ids_json = ?,
             allow_auto_provision = ?, default_monthly_usd_limit = ?, default_daily_usd_limit = ?,
             max_parallel_requests = ?, updated_at = ?
         WHERE partner_id = ?`,
      )
      .run(
        input.name ?? existing.name,
        (input.enabled ?? existing.enabled) ? 1 : 0,
        input.issuer !== undefined ? input.issuer.trim() : existing.issuer,
        input.audience !== undefined ? input.audience.trim() : existing.audience,
        input.verificationMethod ?? existing.verificationMethod,
        input.jwksUrl !== undefined ? input.jwksUrl : existing.jwksUrl,
        input.publicKeyPem !== undefined ? input.publicKeyPem : existing.publicKeyPem,
        input.secretEnvVar !== undefined ? input.secretEnvVar : existing.secretEnvVar,
        input.citizenIdClaim ?? existing.citizenIdClaim,
        input.emailDomainFallback ?? existing.emailDomainFallback,
        input.defaultTeamId !== undefined ? input.defaultTeamId : existing.defaultTeamId,
        JSON.stringify(nextAllowedTeamIds),
        (input.allowAutoProvision ?? existing.allowAutoProvision) ? 1 : 0,
        input.defaultMonthlyUsdLimit ?? existing.defaultMonthlyUsdLimit,
        input.defaultDailyUsdLimit ?? existing.defaultDailyUsdLimit,
        input.maxParallelRequests ?? existing.maxParallelRequests,
        now,
        partnerId,
      );
    return this.getPartnerConfig(partnerId);
  }

  public async deletePartnerConfig(partnerId: string): Promise<boolean> {
    const result = this.conn()
      .prepare('DELETE FROM partner_federation_configs WHERE partner_id = ?')
      .run(partnerId);
    return Number(result.changes) > 0;
  }

  public async recordPartnerJtiIfUnused(
    partnerId: string,
    jti: string,
    expiresAt: string,
  ): Promise<boolean> {
    const nowIso = new Date().toISOString();
    this.conn()
      .prepare('DELETE FROM partner_assertion_jtis WHERE expires_at <= ?')
      .run(nowIso);
    const result = this.conn()
      .prepare(
        `INSERT OR IGNORE INTO partner_assertion_jtis (jti, partner_id, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(jti, partnerId, expiresAt, nowIso);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Single-Use Partner Browser SSO Exchange Codes
  // -------------------------------------------------------------------------

  public async createPartnerSsoCode(
    input: CreatePartnerSsoCodeInput,
  ): Promise<PartnerSsoCodeRecord> {
    const nowIso = input.createdAt ?? new Date().toISOString();
    this.conn()
      .prepare('DELETE FROM partner_sso_codes WHERE expires_at <= ?')
      .run(nowIso);
    this.conn()
      .prepare(
        `INSERT INTO partner_sso_codes (
           code_hash, user_id, enrollment_id, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(input.codeHash, input.userId, input.enrollmentId ?? null, input.expiresAt, nowIso);
    const row = this.conn()
      .prepare('SELECT * FROM partner_sso_codes WHERE code_hash = ?')
      .get(input.codeHash) as SqlRow;
    return mapPartnerSsoCodeRow(row);
  }

  public async consumePartnerSsoCode(
    codeHash: string,
    consumedAt = new Date().toISOString(),
  ): Promise<PartnerSsoCodeRecord | null> {
    const trimmed = codeHash.trim();
    if (!trimmed) return null;
    const result = this.conn()
      .prepare(
        `UPDATE partner_sso_codes
         SET consumed_at = ?
         WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?`,
      )
      .run(consumedAt, trimmed, consumedAt);
    if (Number(result.changes) === 0) return null;
    const row = this.conn()
      .prepare('SELECT * FROM partner_sso_codes WHERE code_hash = ?')
      .get(trimmed) as SqlRow | undefined;
    return row ? mapPartnerSsoCodeRow(row) : null;
  }

  // -------------------------------------------------------------------------
  // Wave 3: Enterprise Rate Cards (Model Pricing History)
  // -------------------------------------------------------------------------

  public async listModelPricingHistory(modelId?: string): Promise<ModelPricingHistoryEntry[]> {
    const trimmed = modelId?.trim();
    const rows = trimmed
      ? (this.conn()
          .prepare(
            `SELECT * FROM model_pricing_history
             WHERE model_id = ?
             ORDER BY effective_from DESC, created_at DESC`,
          )
          .all(trimmed) as SqlRow[])
      : (this.conn()
          .prepare(
            `SELECT * FROM model_pricing_history
             ORDER BY effective_from DESC, created_at DESC`,
          )
          .all() as SqlRow[]);
    return rows.map(mapModelPricingHistoryRow);
  }

  public async insertModelPricingHistory(
    input: CreateModelPricingHistoryInput & { createdAt?: string },
  ): Promise<ModelPricingHistoryEntry> {
    const now = input.createdAt ?? new Date().toISOString();
    const pricingId = input.pricingId?.trim() || `prc-${crypto.randomUUID()}`;
    const effectiveFrom = input.effectiveFrom?.trim() || now;
    this.conn()
      .prepare(
        `INSERT INTO model_pricing_history (
           pricing_id, model_id, effective_from,
           input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m, thinking_output_usd_per_1m,
           contracted_discount_pct, pricing_category, note, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        pricingId,
        input.modelId.trim(),
        effectiveFrom,
        input.inputUsdPer1m,
        input.outputUsdPer1m,
        input.cachedInputUsdPer1m ?? 0,
        input.thinkingOutputUsdPer1m ?? 0,
        input.contractedDiscountPct ?? 0,
        input.pricingCategory?.trim() || 'Standard',
        toTrimmedNull(input.note),
        toTrimmedNull(input.createdBy),
        now,
      );
    const row = this.conn()
      .prepare('SELECT * FROM model_pricing_history WHERE pricing_id = ?')
      .get(pricingId) as SqlRow;
    return mapModelPricingHistoryRow(row);
  }

  // -------------------------------------------------------------------------
  // Wave 3: CUD / GSU / Enterprise Commitment Pools
  // -------------------------------------------------------------------------

  public async listCommitmentPools(filter?: {
    status?: CommitmentPoolStatus;
    provider?: string;
  }): Promise<CommitmentPool[]> {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.provider) {
      clauses.push('LOWER(provider) = LOWER(?)');
      params.push(filter.provider.trim());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.conn()
      .prepare(`SELECT * FROM commitment_pools ${where} ORDER BY effective_from DESC, created_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map(mapCommitmentPoolRow);
  }

  public async getCommitmentPool(commitmentId: string): Promise<CommitmentPool | null> {
    const row = this.conn()
      .prepare('SELECT * FROM commitment_pools WHERE commitment_id = ?')
      .get(commitmentId) as SqlRow | undefined;
    return row ? mapCommitmentPoolRow(row) : null;
  }

  public async createCommitmentPool(input: CreateCommitmentPoolInput): Promise<CommitmentPool> {
    const now = new Date().toISOString();
    const commitmentId = input.commitmentId?.trim() || slugify('cmt', input.name);
    this.conn()
      .prepare(
        `INSERT INTO commitment_pools (
           commitment_id, name, provider, model_family, commitment_type,
           monthly_commitment_usd, discount_pct, effective_from, effective_to,
           status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        commitmentId,
        input.name.trim(),
        input.provider.trim(),
        toTrimmedNull(input.modelFamily),
        input.commitmentType,
        input.monthlyCommitmentUsd,
        input.discountPct ?? 0,
        input.effectiveFrom.trim(),
        toTrimmedNull(input.effectiveTo),
        input.status ?? 'active',
        now,
        now,
      );
    return (await this.getCommitmentPool(commitmentId))!;
  }

  public async deleteCommitmentPool(commitmentId: string): Promise<boolean> {
    const result = this.conn()
      .prepare('DELETE FROM commitment_pools WHERE commitment_id = ?')
      .run(commitmentId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Wave 3: Month-End Accounting Locks (billing_period_closures)
  // -------------------------------------------------------------------------

  public async listBillingPeriodClosures(): Promise<BillingPeriodClosure[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM billing_period_closures ORDER BY billing_month DESC')
      .all() as SqlRow[];
    return rows.map(mapBillingPeriodClosureRow);
  }

  public async getBillingPeriodClosure(
    billingMonth: string,
  ): Promise<BillingPeriodClosure | null> {
    const row = this.conn()
      .prepare('SELECT * FROM billing_period_closures WHERE billing_month = ?')
      .get(billingMonth.trim()) as SqlRow | undefined;
    return row ? mapBillingPeriodClosureRow(row) : null;
  }

  public async upsertBillingPeriodClosure(
    input: UpsertBillingPeriodClosureInput,
  ): Promise<BillingPeriodClosure>;
  public async upsertBillingPeriodClosure(
    billingMonth: string,
    input: Omit<UpsertBillingPeriodClosureInput, 'billingMonth'>,
  ): Promise<BillingPeriodClosure>;
  public async upsertBillingPeriodClosure(
    monthOrInput: string | UpsertBillingPeriodClosureInput,
    maybeInput?: Omit<UpsertBillingPeriodClosureInput, 'billingMonth'>,
  ): Promise<BillingPeriodClosure> {
    const input: UpsertBillingPeriodClosureInput =
      typeof monthOrInput === 'string'
        ? { ...maybeInput!, billingMonth: monthOrInput }
        : monthOrInput;
    const billingMonth = input.billingMonth.trim();
    const existing = await this.getBillingPeriodClosure(billingMonth);
    const now = new Date().toISOString();
    const status: BillingPeriodClosureStatus = input.status;
    const frozenCurrency: DisplayCurrency =
      input.frozenCurrency ?? existing?.frozenCurrency ?? 'USD';
    const frozenFxRate =
      input.frozenFxRate !== undefined && input.frozenFxRate > 0
        ? input.frozenFxRate
        : (existing?.frozenFxRate ?? 1);
    const totalSpendUsd =
      input.totalSpendUsd !== undefined ? input.totalSpendUsd : (existing?.totalSpendUsd ?? 0);
    const totalBudgetUsd =
      input.totalBudgetUsd !== undefined ? input.totalBudgetUsd : (existing?.totalBudgetUsd ?? 0);
    const disputeNotes =
      input.disputeNotes !== undefined
        ? toTrimmedNull(input.disputeNotes)
        : (existing?.disputeNotes ?? null);
    const exportSha256 =
      input.exportSha256 !== undefined
        ? toTrimmedNull(input.exportSha256)
        : (existing?.exportSha256 ?? null);
    const lockedBy =
      input.lockedBy !== undefined
        ? toTrimmedNull(input.lockedBy)
        : status === 'locked'
          ? (existing?.lockedBy ?? null)
          : null;
    const lockedAt =
      input.lockedAt !== undefined
        ? toTrimmedNull(input.lockedAt)
        : status === 'locked'
          ? (existing?.lockedAt ?? now)
          : null;
    const snapshot: BillingPeriodClosureSnapshot | null =
      input.snapshot !== undefined
        ? input.snapshot
        : status === 'locked'
          ? (existing?.snapshot ?? null)
          : null;
    const snapshotJson = snapshot ? JSON.stringify(snapshot) : null;

    this.conn()
      .prepare(
        `INSERT INTO billing_period_closures (
           billing_month, status, frozen_currency, frozen_fx_rate,
           total_spend_usd, total_budget_usd, dispute_notes, export_sha256,
           locked_by, locked_at, snapshot_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(billing_month) DO UPDATE SET
           status = excluded.status,
           frozen_currency = excluded.frozen_currency,
           frozen_fx_rate = excluded.frozen_fx_rate,
           total_spend_usd = excluded.total_spend_usd,
           total_budget_usd = excluded.total_budget_usd,
           dispute_notes = excluded.dispute_notes,
           export_sha256 = excluded.export_sha256,
           locked_by = excluded.locked_by,
           locked_at = excluded.locked_at,
           snapshot_json = excluded.snapshot_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        billingMonth,
        status,
        frozenCurrency,
        frozenFxRate,
        totalSpendUsd,
        totalBudgetUsd,
        disputeNotes,
        exportSha256,
        lockedBy,
        lockedAt,
        snapshotJson,
        now,
      );
    return (await this.getBillingPeriodClosure(billingMonth))!;
  }

  // -------------------------------------------------------------------------
  // Wave 3: Scoped Programmatic Admin API Tokens
  // -------------------------------------------------------------------------

  public async listAdminApiTokens(filter?: {
    status?: AdminApiTokenStatus;
    ownerUserId?: string;
    buId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<AdminApiToken[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push('t.status = ?');
      params.push(filter.status);
    }
    if (filter?.ownerUserId) {
      clauses.push('t.owner_user_id = ?');
      params.push(filter.ownerUserId);
    }
    if (filter?.buId) {
      clauses.push('t.bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.search?.trim()) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        "(LOWER(t.name) LIKE ? ESCAPE '\\' OR LOWER(t.token_prefix) LIKE ? ESCAPE '\\' OR LOWER(t.token_id) LIKE ? ESCAPE '\\' OR LOWER(t.role) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampRepoLimit(filter?.limit, DEFAULT_REPO_LIST_LIMIT, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    params.push(limit, offset);
    const rows = this.conn()
      .prepare(
        `SELECT t.*, u.email AS owner_email, u.display_name AS owner_display_name
         FROM admin_api_tokens t
         LEFT JOIN users u ON u.user_id = t.owner_user_id
         ${where}
         ORDER BY t.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params) as SqlRow[];
    return rows.map(mapAdminApiTokenRow);
  }

  public async countAdminApiTokens(filter?: {
    status?: AdminApiTokenStatus;
    ownerUserId?: string;
    buId?: string;
    search?: string;
  }): Promise<number> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.ownerUserId) {
      clauses.push('owner_user_id = ?');
      params.push(filter.ownerUserId);
    }
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.search?.trim()) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        "(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(token_prefix) LIKE ? ESCAPE '\\' OR LOWER(token_id) LIKE ? ESCAPE '\\' OR LOWER(role) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q, q);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_api_tokens ${where}`)
      .get(...params) as SqlRow | undefined;
    return Math.round(toNum(row?.cnt, 0));
  }

  public async getAdminApiTokenById(tokenId: string): Promise<AdminApiToken | null> {
    const row = this.conn()
      .prepare(
        `SELECT t.*, u.email AS owner_email, u.display_name AS owner_display_name
         FROM admin_api_tokens t
         LEFT JOIN users u ON u.user_id = t.owner_user_id
         WHERE t.token_id = ?`,
      )
      .get(tokenId) as SqlRow | undefined;
    return row ? mapAdminApiTokenRow(row) : null;
  }

  public async createAdminApiToken(
    input: CreateAdminApiTokenRecordInput,
  ): Promise<AdminApiToken> {
    const now = input.createdAt ?? new Date().toISOString();
    const tokenId = input.tokenId?.trim() || `tok-${crypto.randomUUID()}`;
    const scopes = Array.from(
      new Set((input.scopes ?? []).map((s) => s.trim()).filter(Boolean)),
    );
    this.conn()
      .prepare(
        `INSERT INTO admin_api_tokens (
           token_id, name, token_prefix, token_hash, role, bu_id, team_id,
           scopes_json, owner_user_id, expires_at, last_used_at, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?)`,
      )
      .run(
        tokenId,
        input.name.trim(),
        input.tokenPrefix.trim(),
        input.tokenHash.trim(),
        input.role,
        toTrimmedNull(input.buId),
        toTrimmedNull(input.teamId),
        JSON.stringify(scopes),
        toTrimmedNull(input.ownerUserId),
        toTrimmedNull(input.expiresAt),
        now,
      );
    return (await this.getAdminApiTokenById(tokenId))!;
  }

  public async revokeAdminApiToken(tokenId: string): Promise<AdminApiToken | null> {
    const result = this.conn()
      .prepare("UPDATE admin_api_tokens SET status = 'revoked' WHERE token_id = ?")
      .run(tokenId);
    if (Number(result.changes) === 0) return null;
    return this.getAdminApiTokenById(tokenId);
  }

  public async findActiveAdminApiTokenByHash(hash: string): Promise<AdminApiToken | null> {
    const trimmed = hash.trim();
    if (!trimmed) return null;
    const row = this.conn()
      .prepare(
        `SELECT t.*, u.email AS owner_email, u.display_name AS owner_display_name
         FROM admin_api_tokens t
         LEFT JOIN users u ON u.user_id = t.owner_user_id
         WHERE t.status = 'active' AND t.token_hash = ?
         LIMIT 1`,
      )
      .get(trimmed) as SqlRow | undefined;
    if (!row) return null;
    const stored = toStr(row.token_hash);
    const bufA = Buffer.from(trimmed, 'utf8');
    const bufB = Buffer.from(stored, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return null;
    }
    const expiresAt = toNullStr(row.expires_at);
    if (expiresAt) {
      const expMs = Date.parse(expiresAt);
      if (!Number.isNaN(expMs) && expMs <= Date.now()) {
        return null;
      }
    }
    return mapAdminApiTokenRow(row);
  }

  public async touchAdminApiTokenLastUsed(
    tokenId: string,
    atIso = new Date().toISOString(),
  ): Promise<void> {
    this.conn()
      .prepare('UPDATE admin_api_tokens SET last_used_at = ? WHERE token_id = ?')
      .run(atIso, tokenId);
  }

  // -------------------------------------------------------------------------
  // Wave 3: Quarterly Access Certification Campaigns
  // -------------------------------------------------------------------------

  public async listAccessReviews(filter?: {
    status?: AccessReviewCampaignStatus;
    scopeType?: AccessReviewScopeType;
    scopeId?: string;
  }): Promise<AccessReviewCampaign[]> {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter?.status) {
      clauses.push('r.status = ?');
      params.push(filter.status);
    }
    if (filter?.scopeType) {
      clauses.push('r.scope_type = ?');
      params.push(filter.scopeType);
    }
    if (filter?.scopeId) {
      clauses.push('r.scope_id = ?');
      params.push(filter.scopeId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.conn()
      .prepare(
        `SELECT r.*,
                COUNT(i.item_id) AS total_items,
                SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END) AS pending_items,
                SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END) AS certified_items,
                SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END) AS revoked_items,
                SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END) AS downgraded_items
         FROM access_reviews r
         LEFT JOIN access_review_items i ON i.review_id = r.review_id
         ${where}
         GROUP BY r.review_id
         ORDER BY r.created_at DESC`,
      )
      .all(...params) as SqlRow[];
    return rows.map(mapAccessReviewCampaignRow);
  }

  public async listOpenAccessReviewsForInbox(buId?: string): Promise<AccessReviewCampaign[]> {
    const clauses: string[] = ["r.status IN ('open', 'in_progress')"];
    const params: string[] = [];
    if (buId) {
      clauses.push('i.bu_id = ?');
      params.push(buId);
    }
    const rows = this.conn()
      .prepare(
        `SELECT r.*,
                COUNT(i.item_id) AS total_items,
                SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END) AS pending_items,
                SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END) AS certified_items,
                SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END) AS revoked_items,
                SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END) AS downgraded_items
         FROM access_reviews r
         INNER JOIN access_review_items i ON i.review_id = r.review_id
         WHERE ${clauses.join(' AND ')}
         GROUP BY r.review_id
         HAVING SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END) > 0
         ORDER BY r.created_at DESC`,
      )
      .all(...params) as SqlRow[];
    return rows.map(mapAccessReviewCampaignRow);
  }

  public async getAccessReviewCampaign(
    reviewId: string,
  ): Promise<AccessReviewCampaign | null> {
    const campaignRow = this.conn()
      .prepare(
        `SELECT r.*,
                COUNT(i.item_id) AS total_items,
                SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END) AS pending_items,
                SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END) AS certified_items,
                SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END) AS revoked_items,
                SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END) AS downgraded_items
         FROM access_reviews r
         LEFT JOIN access_review_items i ON i.review_id = r.review_id
         WHERE r.review_id = ?
         GROUP BY r.review_id`,
      )
      .get(reviewId) as SqlRow | undefined;
    return campaignRow ? mapAccessReviewCampaignRow(campaignRow) : null;
  }

  public async listAccessReviewItems(
    reviewId: string,
    filter?: {
      buId?: string;
      status?: AccessReviewItemDecision | 'all' | 'decided';
      search?: string;
      page?: number;
      pageSize?: number;
    },
  ): Promise<{
    items: AccessReviewItem[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  }> {
    const clauses: string[] = ['review_id = ?'];
    const params: Array<string | number> = [reviewId];
    if (filter?.buId) {
      clauses.push('bu_id = ?');
      params.push(filter.buId);
    }
    if (filter?.status && filter.status !== 'all') {
      if (filter.status === 'decided') {
        clauses.push("decision <> 'pending'");
      } else {
        clauses.push('decision = ?');
        params.push(filter.status);
      }
    }
    if (filter?.search?.trim()) {
      const q = `%${escapeLikePattern(filter.search.trim().toLowerCase())}%`;
      clauses.push(
        "(LOWER(user_email) LIKE ? ESCAPE '\\' OR LOWER(display_name) LIKE ? ESCAPE '\\' OR LOWER(user_id) LIKE ? ESCAPE '\\')",
      );
      params.push(q, q, q);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    const countRow = this.conn()
      .prepare(`SELECT COUNT(*) AS cnt FROM access_review_items ${where}`)
      .get(...params) as SqlRow | undefined;
    const total = Math.round(toNum(countRow?.cnt, 0));
    const pageSize = Math.min(200, Math.max(1, Math.floor(filter?.pageSize ?? 50)));
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, Math.floor(filter?.page ?? 1)), totalPages);
    const offset = (page - 1) * pageSize;

    const rows = this.conn()
      .prepare(
        `SELECT * FROM access_review_items
         ${where}
         ORDER BY CASE WHEN decision = 'pending' THEN 0 ELSE 1 END ASC, user_email ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as SqlRow[];
    return {
      items: rows.map(mapAccessReviewItemRow),
      total,
      page,
      pageSize,
      totalPages,
    };
  }

  public async getAccessReviewItemsByIds(
    reviewId: string,
    itemIds: readonly string[],
  ): Promise<AccessReviewItem[]> {
    const uniqueIds = Array.from(new Set(itemIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const results: AccessReviewItem[] = [];
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.conn()
        .prepare(
          `SELECT * FROM access_review_items WHERE review_id = ? AND item_id IN (${placeholders})`,
        )
        .all(reviewId, ...chunk) as SqlRow[];
      for (const r of rows) {
        results.push(mapAccessReviewItemRow(r));
      }
    }
    return results;
  }

  public async getAccessReviewWithItems(
    reviewId: string,
  ): Promise<AccessReviewWithItems | null> {
    const campaignRow = this.conn()
      .prepare(
        `SELECT r.*,
                COUNT(i.item_id) AS total_items,
                SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END) AS pending_items,
                SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END) AS certified_items,
                SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END) AS revoked_items,
                SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END) AS downgraded_items
         FROM access_reviews r
         LEFT JOIN access_review_items i ON i.review_id = r.review_id
         WHERE r.review_id = ?
         GROUP BY r.review_id`,
      )
      .get(reviewId) as SqlRow | undefined;
    if (!campaignRow) return null;
    const itemRows = this.conn()
      .prepare(
        `SELECT * FROM access_review_items
         WHERE review_id = ?
         ORDER BY CASE WHEN decision = 'pending' THEN 0 ELSE 1 END ASC, user_email ASC`,
      )
      .all(reviewId) as SqlRow[];
    return {
      ...mapAccessReviewCampaignRow(campaignRow),
      items: itemRows.map(mapAccessReviewItemRow),
    };
  }

  public async createAccessReviewCampaign(
    input: CreateAccessReviewCampaignRecordInput,
  ): Promise<AccessReviewWithItems> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const now = new Date().toISOString();
      const reviewId = input.reviewId?.trim() || slugify('ar', input.name);
      const scopeType: AccessReviewScopeType = input.scopeType ?? 'org';
      let scopeId = input.scopeId?.trim() || '';
      if (!scopeId && scopeType === 'org') {
        const orgRow = db
          .prepare('SELECT org_id FROM organizations ORDER BY created_at ASC LIMIT 1')
          .get() as SqlRow | undefined;
        scopeId = orgRow ? toStr(orgRow.org_id) : 'org-default';
      }
      if (!scopeId) {
        scopeId = 'org-default';
      }
      const quarterLabel = input.quarterLabel?.trim() || deriveQuarterLabel(now);
      const createdBy = input.createdBy?.trim() || 'ops-admin';

      db.prepare(
        `INSERT INTO access_reviews (
           review_id, name, quarter_label, scope_type, scope_id,
           status, due_date, created_by, created_at, completed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, ?)`,
      ).run(
        reviewId,
        input.name.trim(),
        quarterLabel,
        scopeType,
        scopeId,
        toTrimmedNull(input.dueDate),
        createdBy,
        now,
        now,
      );

      let seeds: CreateAccessReviewItemSeed[];
      if (input.items) {
        seeds = input.items;
      } else {
        const userWhere =
          scopeType === 'team'
            ? "team_id = ? AND status <> 'offboarded'"
            : scopeType === 'bu'
              ? "bu_id = ? AND status <> 'offboarded'"
              : "org_id = ? AND status <> 'offboarded'";
        const userRows = db
          .prepare(`SELECT * FROM users WHERE ${userWhere} ORDER BY email ASC`)
          .all(scopeId) as SqlRow[];

        const keyRows = db
          .prepare(
            `SELECT user_id, COUNT(*) AS cnt
             FROM issued_keys
             WHERE revoked_at IS NULL AND expires_at > ?
             GROUP BY user_id`,
          )
          .all(now) as SqlRow[];
        const keyCounts = new Map<string, number>();
        for (const kr of keyRows) {
          keyCounts.set(toStr(kr.user_id), Math.round(toNum(kr.cnt, 0)));
        }

        const devRows = db
          .prepare(
            `SELECT user_id, COUNT(*) AS cnt
             FROM enrolled_devices
             WHERE status = 'active'
             GROUP BY user_id`,
          )
          .all() as SqlRow[];
        const devCounts = new Map<string, number>();
        for (const dr of devRows) {
          devCounts.set(toStr(dr.user_id), Math.round(toNum(dr.cnt, 0)));
        }

        seeds = userRows.map((u) => {
          const uid = toStr(u.user_id);
          return {
            userId: uid,
            userEmail: toStr(u.email),
            displayName: toStr(u.display_name),
            buId: toStr(u.bu_id),
            teamId: toStr(u.team_id),
            currentRole: toStr(u.role) as UserRole,
            currentStatus: toStr(u.status) as UserStatus,
            activeKeyCount: keyCounts.get(uid) ?? 0,
            activeDeviceCount: devCounts.get(uid) ?? 0,
          };
        });
      }

      const insertItemStmt = db.prepare(
        `INSERT INTO access_review_items (
           item_id, review_id, user_id, user_email, display_name,
           bu_id, team_id, user_role, current_status,
           active_key_count, active_device_count, decision,
           new_role, reviewer_email, decision_note, decided_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?)`,
      );
      for (const s of seeds) {
        insertItemStmt.run(
          s.itemId?.trim() || `ari-${crypto.randomUUID()}`,
          reviewId,
          s.userId,
          s.userEmail,
          s.displayName,
          s.buId,
          s.teamId,
          s.currentRole,
          s.currentStatus,
          s.activeKeyCount ?? 0,
          s.activeDeviceCount ?? 0,
          now,
        );
      }

      return (await this.getAccessReviewWithItems(reviewId))!;
    });
  }

  public async decideAccessReviewItem(
    itemId: string,
    input: DecideAccessReviewItemInput,
  ): Promise<AccessReviewItem | null>;
  public async decideAccessReviewItem(
    reviewId: string,
    itemId: string,
    input: DecideAccessReviewItemInput,
  ): Promise<AccessReviewItem | null>;
  public async decideAccessReviewItem(
    first: string,
    second: string | DecideAccessReviewItemInput,
    third?: DecideAccessReviewItemInput,
  ): Promise<AccessReviewItem | null> {
    const reviewIdFilter = typeof second === 'string' ? first : null;
    const itemId = typeof second === 'string' ? second : first;
    const input: DecideAccessReviewItemInput = typeof second === 'string' ? third! : second;

    return this.withTransaction(async () => {
      const db = this.conn();
      const existing = (
        reviewIdFilter
          ? db
              .prepare('SELECT * FROM access_review_items WHERE review_id = ? AND item_id = ?')
              .get(reviewIdFilter, itemId)
          : db.prepare('SELECT * FROM access_review_items WHERE item_id = ?').get(itemId)
      ) as SqlRow | undefined;
      if (!existing) return null;

      const now = new Date().toISOString();
      const reviewId = toStr(existing.review_id);
      const campaignRow = db
        .prepare('SELECT status FROM access_reviews WHERE review_id = ?')
        .get(reviewId) as SqlRow | undefined;
      const campaignStatus = toStr(campaignRow?.status);
      if (campaignStatus === 'completed' || campaignStatus === 'canceled') {
        const conflictErr = new Error(
          `Access review campaign '${reviewId}' is already '${campaignStatus}' and cannot be modified`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'ACCESS_REVIEW_CLOSED';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }
      if (toStr(existing.decision, 'pending') !== 'pending') {
        const conflictErr = new Error(
          `Access review item '${itemId}' has already been decided ('${toStr(existing.decision)}')`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      const newRole = input.decision === 'downgrade' ? (input.newRole ?? null) : null;

      const updateRes = db
        .prepare(
          `UPDATE access_review_items
           SET decision = ?, new_role = ?, reviewer_email = ?, decision_note = ?, decided_at = ?
           WHERE item_id = ? AND decision = 'pending'`,
        )
        .run(
          input.decision,
          newRole,
          toTrimmedNull(input.reviewerEmail),
          toTrimmedNull(input.decisionNote),
          now,
          itemId,
        );
      if (Number(updateRes.changes) === 0) {
        const conflictErr = new Error(
          `Access review item '${itemId}' has already been decided`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      const pendingRow = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM access_review_items WHERE review_id = ? AND decision = 'pending'",
        )
        .get(reviewId) as SqlRow | undefined;
      const pendingCount = Math.round(toNum(pendingRow?.cnt, 0));
      if (pendingCount === 0) {
        db.prepare(
          "UPDATE access_reviews SET status = 'completed', completed_at = ?, updated_at = ? WHERE review_id = ? AND status <> 'canceled'",
        ).run(now, now, reviewId);
      } else {
        db.prepare(
          "UPDATE access_reviews SET status = 'in_progress', updated_at = ? WHERE review_id = ? AND status = 'open'",
        ).run(now, reviewId);
      }

      const updated = db
        .prepare('SELECT * FROM access_review_items WHERE item_id = ?')
        .get(itemId) as SqlRow;
      return mapAccessReviewItemRow(updated);
    });
  }

  // -------------------------------------------------------------------------
  // Coding Agent Evaluation & Model Comparison
  // -------------------------------------------------------------------------

  public async listEvalSuites(filter?: ListEvalSuitesFilter): Promise<EvalSuite[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter?.includeSoc === false) {
      clauses.push('s.contains_soc_prompt = 0');
    }
    if (!filter?.includeArchived) {
      clauses.push('s.archived_at IS NULL');
    }
    if (filter?.buId) {
      clauses.push('(s.source_bu_id IS NULL OR s.source_bu_id = ?)');
      args.push(filter.buId);
      clauses.push('(s.contains_soc_prompt = 0 OR s.source_bu_id = ?)');
      args.push(filter.buId);
    }
    if (filter?.sourceMode) {
      clauses.push('s.source_mode = ?');
      args.push(filter.sourceMode);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));

    const rows = this.conn()
      .prepare(
        `SELECT s.*,
                (SELECT COUNT(*) FROM eval_cases c WHERE c.suite_id = s.suite_id) AS case_count
         FROM eval_suites s
         ${whereSql}
         ORDER BY s.updated_at DESC, s.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as SqlRow[];

    return rows.map(mapEvalSuiteRow);
  }

  public async listEvalCases(
    suiteId: string,
    options?: EvalCaseReadOptions,
  ): Promise<EvalCase[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM eval_cases WHERE suite_id = ? ORDER BY sort_order ASC, case_id ASC')
      .all(suiteId) as SqlRow[];
    const cases = rows.map(mapEvalCaseRow);
    return options?.includeHiddenTests ? cases : cases.map(redactEvalCase);
  }

  public async getEvalCase(
    caseId: string,
    options?: EvalCaseReadOptions,
  ): Promise<EvalCase | null> {
    const row = this.conn().prepare('SELECT * FROM eval_cases WHERE case_id = ?').get(caseId) as
      | SqlRow
      | undefined;
    if (!row) return null;
    const evalCase = mapEvalCaseRow(row);
    return options?.includeHiddenTests ? evalCase : redactEvalCase(evalCase);
  }

  public async getEvalSuite(
    suiteId: string,
    options?: EvalCaseReadOptions,
  ): Promise<EvalSuite | null> {
    const row = this.conn()
      .prepare('SELECT * FROM eval_suites WHERE suite_id = ?')
      .get(suiteId) as SqlRow | undefined;
    if (!row) return null;
    const cases = await this.listEvalCases(suiteId, options);
    const suite = mapEvalSuiteRow(row);
    return {
      ...suite,
      cases,
      caseCount: cases.length,
    };
  }

  public async createEvalSuite(input: CreateEvalSuiteRecordInput): Promise<EvalSuite> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const now = new Date().toISOString();
      const suiteId = input.suiteId?.trim() || `es-${crypto.randomUUID()}`;
      const containsSoc = Boolean(input.containsSocPrompt || input.sourceMode === 'logs_soc');

      db.prepare(
        `INSERT INTO eval_suites (
           suite_id, name, description, source_mode, contains_soc_prompt,
           source_bu_id, expires_at, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        suiteId,
        input.name.trim(),
        (input.description ?? '').trim(),
        input.sourceMode,
        containsSoc ? 1 : 0,
        toTrimmedNull(input.sourceBuId),
        toTrimmedNull(input.expiresAt),
        input.createdBy.trim(),
        now,
        now,
      );

      const insertCase = db.prepare(
        `INSERT INTO eval_cases (
           case_id, suite_id, title, category, language, execution_mode,
           prompt_text, workspace_files_json, test_code, allowed_packages_json,
           expected_tools_json, schema_columns_json, baseline_json, sort_order,
           hidden_tests_json, test_runner, grading_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (let i = 0; i < input.cases.length; i += 1) {
        const c = input.cases[i];
        const caseId = c.caseId?.trim() || `ec-${crypto.randomUUID()}`;
        insertCase.run(
          caseId,
          suiteId,
          c.title.trim(),
          (c.category ?? 'custom').trim(),
          (c.language ?? 'typescript').trim(),
          c.executionMode ?? 'agent_workspace',
          c.promptText,
          JSON.stringify(c.workspaceFiles ?? []),
          c.testCode ?? null,
          JSON.stringify(c.allowedPackages ?? []),
          JSON.stringify(c.expectedTools ?? []),
          c.schemaColumns !== undefined ? JSON.stringify(c.schemaColumns) : null,
          c.baseline ? JSON.stringify(c.baseline) : null,
          c.sortOrder ?? i,
          JSON.stringify(c.hiddenTests ?? []),
          c.testRunner ?? null,
          c.grading ? JSON.stringify(c.grading) : null,
        );
      }

      return (await this.getEvalSuite(suiteId))!;
    });
  }

  public async updateEvalSuite(
    suiteId: string,
    input: UpdateEvalSuiteRecordInput,
  ): Promise<EvalSuite | null> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const existing = db
        .prepare('SELECT * FROM eval_suites WHERE suite_id = ?')
        .get(suiteId) as SqlRow | undefined;
      if (!existing) return null;

      const now = new Date().toISOString();
      const nextName = input.name !== undefined ? input.name.trim() : toStr(existing.name);
      const nextDesc =
        input.description !== undefined ? input.description.trim() : toStr(existing.description, '');
      const nextExpiresAt =
        input.expiresAt !== undefined
          ? toTrimmedNull(input.expiresAt)
          : toNullStr(existing.expires_at);

      db.prepare(
        `UPDATE eval_suites
         SET name = ?, description = ?, expires_at = ?, updated_at = ?
         WHERE suite_id = ?`,
      ).run(nextName, nextDesc, nextExpiresAt, now, suiteId);

      if (input.cases) {
        const savedCases = new Map(
          (await this.listEvalCases(suiteId, { includeHiddenTests: true })).map((c) => [
            c.caseId,
            c,
          ]),
        );
        const keptIds: string[] = [];

        const upsertCase = db.prepare(
          `INSERT INTO eval_cases (
             case_id, suite_id, title, category, language, execution_mode,
             prompt_text, workspace_files_json, test_code, allowed_packages_json,
             expected_tools_json, schema_columns_json, baseline_json, sort_order,
             hidden_tests_json, test_runner, grading_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(case_id) DO UPDATE SET
             title = excluded.title,
             category = excluded.category,
             language = excluded.language,
             execution_mode = excluded.execution_mode,
             prompt_text = excluded.prompt_text,
             workspace_files_json = excluded.workspace_files_json,
             test_code = excluded.test_code,
             allowed_packages_json = excluded.allowed_packages_json,
             expected_tools_json = excluded.expected_tools_json,
             schema_columns_json = excluded.schema_columns_json,
             baseline_json = excluded.baseline_json,
             sort_order = excluded.sort_order,
             hidden_tests_json = excluded.hidden_tests_json,
             test_runner = excluded.test_runner,
             grading_json = excluded.grading_json`,
        );

        for (let i = 0; i < input.cases.length; i += 1) {
          const c = input.cases[i];
          const requestedId = c.caseId?.trim();
          const caseId =
            requestedId && savedCases.has(requestedId)
              ? requestedId
              : `ec-${crypto.randomUUID()}`;
          keptIds.push(caseId);
          const nextGrading = gradingToSave(c);
          const savedGrading = savedCases.get(caseId)?.grading ?? null;
          const grading = nextGrading === undefined ? savedGrading : nextGrading;
          upsertCase.run(
            caseId,
            suiteId,
            c.title.trim(),
            (c.category ?? 'custom').trim(),
            (c.language ?? 'typescript').trim(),
            c.executionMode ?? 'agent_workspace',
            c.promptText,
            JSON.stringify(c.workspaceFiles ?? []),
            c.testCode ?? null,
            JSON.stringify(c.allowedPackages ?? []),
            JSON.stringify(c.expectedTools ?? []),
            c.schemaColumns !== undefined ? JSON.stringify(c.schemaColumns) : null,
            c.baseline ? JSON.stringify(c.baseline) : null,
            c.sortOrder ?? i,
            JSON.stringify(
              hiddenTestsToSave(c) ?? savedCases.get(caseId)?.hiddenTests ?? [],
            ),
            c.testRunner !== undefined ? c.testRunner : (savedCases.get(caseId)?.testRunner ?? null),
            grading ? JSON.stringify(grading) : null,
          );
        }

        if (keptIds.length === 0) {
          db.prepare('DELETE FROM eval_cases WHERE suite_id = ?').run(suiteId);
        } else {
          const placeholders = keptIds.map(() => '?').join(', ');
          db.prepare(
            `DELETE FROM eval_cases WHERE suite_id = ? AND case_id NOT IN (${placeholders})`,
          ).run(suiteId, ...keptIds);
        }
      }

      return this.getEvalSuite(suiteId);
    });
  }

  public async deleteEvalSuite(suiteId: string): Promise<boolean> {
    const res = this.conn().prepare('DELETE FROM eval_suites WHERE suite_id = ?').run(suiteId);
    return Number(res.changes) > 0;
  }

  public async archiveEvalSuite(suiteId: string, archivedAtIso: string): Promise<boolean> {
    const archivedAt = toTrimmedNull(archivedAtIso) ?? new Date().toISOString();
    const res = this.conn()
      .prepare(
        `UPDATE eval_suites
         SET archived_at = ?, updated_at = ?
         WHERE suite_id = ? AND archived_at IS NULL`,
      )
      .run(archivedAt, new Date().toISOString(), suiteId);
    return Number(res.changes) > 0;
  }

  public async restoreEvalSuite(suiteId: string): Promise<boolean> {
    const res = this.conn()
      .prepare(
        `UPDATE eval_suites
         SET archived_at = NULL, updated_at = ?
         WHERE suite_id = ? AND archived_at IS NOT NULL`,
      )
      .run(new Date().toISOString(), suiteId);
    return Number(res.changes) > 0;
  }

  public async listExpiredSocEvalSuites(
    cutoffIso: string,
  ): Promise<Array<{ suiteId: string; name: string; expiresAt: string | null }>> {
    const nowIso = new Date().toISOString();
    const rows = this.conn()
      .prepare(
        `SELECT suite_id, name, expires_at
         FROM eval_suites
         WHERE contains_soc_prompt = 1
           AND (created_at < ? OR (expires_at IS NOT NULL AND expires_at <= ?))
         ORDER BY created_at ASC, suite_id ASC`,
      )
      .all(cutoffIso, nowIso) as SqlRow[];
    return rows.map((r) => ({
      suiteId: toStr(r.suite_id),
      name: toStr(r.name),
      expiresAt: toNullStr(r.expires_at),
    }));
  }

  public async purgeSocEvalSuitesOlderThan(cutoffIso: string): Promise<number> {
    const nowIso = new Date().toISOString();
    const res = this.conn()
      .prepare(
        `DELETE FROM eval_suites
         WHERE contains_soc_prompt = 1
           AND (created_at < ? OR (expires_at IS NOT NULL AND expires_at <= ?))`,
      )
      .run(cutoffIso, nowIso);
    return Number(res.changes);
  }

  public async listEvalRuns(filter?: ListEvalRunsFilter): Promise<EvalRun[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter?.suiteId) {
      clauses.push('r.suite_id = ?');
      args.push(filter.suiteId);
    }
    if (filter?.status) {
      clauses.push('r.status = ?');
      args.push(filter.status);
    }
    if (filter?.includeSoc === false) {
      clauses.push('s.contains_soc_prompt = 0');
    }
    if (filter?.buId) {
      clauses.push('(r.bu_id IS NULL OR r.bu_id = ?)');
      args.push(filter.buId);
      clauses.push('(s.contains_soc_prompt = 0 OR s.source_bu_id = ?)');
      args.push(filter.buId);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));

    const rows = this.conn()
      .prepare(
        `SELECT r.*, s.name AS suite_name
         FROM eval_runs r
         JOIN eval_suites s ON s.suite_id = r.suite_id
         ${whereSql}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as SqlRow[];

    return rows.map(mapEvalRunRow);
  }

  public async getEvalRun(runId: string): Promise<EvalRun | null> {
    const row = this.conn()
      .prepare(
        `SELECT r.*, s.name AS suite_name
         FROM eval_runs r
         JOIN eval_suites s ON s.suite_id = r.suite_id
         WHERE r.run_id = ?`,
      )
      .get(runId) as SqlRow | undefined;
    return row ? mapEvalRunRow(row) : null;
  }

  public async createEvalRun(input: CreateEvalRunRecordInput): Promise<EvalRun> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const suiteRow = db
        .prepare('SELECT * FROM eval_suites WHERE suite_id = ?')
        .get(input.suiteId) as SqlRow | undefined;
      if (!suiteRow) {
        const err = new Error(`Evaluation suite '${input.suiteId}' not found`) as Error & {
          code: string;
          statusCode: number;
        };
        err.code = 'EVAL_SUITE_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      const cases = db
        .prepare('SELECT case_id FROM eval_cases WHERE suite_id = ? ORDER BY sort_order ASC, case_id ASC')
        .all(input.suiteId) as SqlRow[];
      if (cases.length === 0) {
        const err = new Error(
          `Evaluation suite '${input.suiteId}' has no tasks to evaluate`,
        ) as Error & { code: string; statusCode: number };
        err.code = 'EVAL_SUITE_EMPTY';
        err.statusCode = 400;
        throw err;
      }

      const settings = normalizeEvalSettings(input.settings);
      if (settings.length === 0) {
        const err = new Error('At least one model is required') as Error & {
          code: string;
          statusCode: number;
        };
        err.code = 'EVAL_NO_MODELS';
        err.statusCode = 400;
        throw err;
      }

      const now = new Date().toISOString();
      const runId = input.runId?.trim() || `er-${crypto.randomUUID()}`;
      const attempts = Math.max(1, Math.round(input.attempts ?? 1));
      const targetModels = [...new Set(settings.map((s) => s.modelId))];
      const totalTrials = cases.length * settings.length * attempts;
      const buId = toTrimmedNull(input.buId) ?? toNullStr(suiteRow.source_bu_id);

      db.prepare(
        `INSERT INTO eval_runs (
           run_id, suite_id, status, target_models_json, judge_mode, max_budget_usd,
           total_trials, created_by, bu_id, created_at,
           settings_json, attempts, harness, max_cost_per_attempt_usd
         ) VALUES (?, ?, 'queued', ?, 'deterministic_only', ?, ?, ?, ?, ?, ?, ?, 'agy', ?)`,
      ).run(
        runId,
        input.suiteId,
        JSON.stringify(targetModels),
        input.maxBudgetUsd,
        totalTrials,
        input.createdBy.trim(),
        buId,
        now,
        JSON.stringify(settings),
        attempts,
        evalMaxCostPerAttempt(input),
      );

      const insertTrial = db.prepare(
        `INSERT INTO eval_trials (
           trial_id, run_id, case_id, model_id, effort, attempt, setting_index
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        for (const caseRow of cases) {
          settings.forEach((setting, index) => {
            insertTrial.run(
              `et-${crypto.randomUUID()}`,
              runId,
              toStr(caseRow.case_id),
              setting.modelId,
              setting.effort,
              attempt,
              index,
            );
          });
        }
      }

      return (await this.getEvalRun(runId))!;
    });
  }

  public async updateEvalRun(
    runId: string,
    input: UpdateEvalRunRecordInput,
  ): Promise<EvalRun | null> {
    // Write only the given columns, so a late update can't undo a cancel.
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      args.push(value);
    };
    if (input.status !== undefined) set('status', input.status);
    if (input.maxBudgetUsd !== undefined) set('max_budget_usd', Math.max(0, input.maxBudgetUsd));
    if (input.maxCostPerAttemptUsd !== undefined) {
      set('max_cost_per_attempt_usd', Math.max(0, input.maxCostPerAttemptUsd));
    }
    if (input.completedTrials !== undefined) {
      set('completed_trials', Math.max(0, Math.round(input.completedTrials)));
    }
    if (input.totalCostUsd !== undefined) set('total_cost_usd', Math.max(0, input.totalCostUsd));
    if (input.verdict !== undefined) {
      set('verdict_json', input.verdict ? JSON.stringify(input.verdict) : null);
    }
    if (input.finishedAt !== undefined) set('finished_at', toTrimmedNull(input.finishedAt));
    if (input.statusReason !== undefined) set('status_reason', toTrimmedNull(input.statusReason));
    if (input.harnessVersion !== undefined) set('harness_version', toTrimmedNull(input.harnessVersion));
    if (input.runnerExecution !== undefined) set('runner_execution', toTrimmedNull(input.runnerExecution));

    const ended =
      input.status === 'completed' || input.status === 'failed' || input.status === 'canceled';
    if (ended) {
      sets.push('runner_token_hash = NULL', 'runner_token_expires_at = NULL');
      if (input.runnerState === undefined) {
        sets.push("runner_state = CASE WHEN harness = 'agy' THEN 'stopped' ELSE NULL END");
      }
    }
    if (input.runnerState !== undefined) set('runner_state', input.runnerState);
    if (input.runnerState === 'starting') set('runner_seen_at', new Date().toISOString());

    if (sets.length > 0) {
      this.conn()
        .prepare(`UPDATE eval_runs SET ${sets.join(', ')} WHERE run_id = ?`)
        .run(...args, runId);
    }
    return this.getEvalRun(runId);
  }

  public async recomputeEvalRunProgress(runId: string): Promise<EvalRun | null> {
    const agg = this.conn()
      .prepare(
        `SELECT
           COUNT(*) AS total_cnt,
           SUM(CASE WHEN status IN ('passed', 'failed', 'error', 'skipped', 'budget_capped') THEN 1 ELSE 0 END) AS completed_cnt,
           COALESCE(SUM(cost_usd + retry_cost_usd), 0) AS sum_cost
         FROM eval_trials
         WHERE run_id = ?`,
      )
      .get(runId) as SqlRow | undefined;
    if (!agg) return null;

    const completedTrials = Math.round(toNum(agg.completed_cnt, 0));
    const totalCostUsd = Number(toNum(agg.sum_cost, 0).toFixed(6));

    this.conn()
      .prepare(
        `UPDATE eval_runs
         SET completed_trials = ?, total_cost_usd = ?
         WHERE run_id = ?`,
      )
      .run(completedTrials, totalCostUsd, runId);

    return this.getEvalRun(runId);
  }

  public async cancelEvalRun(runId: string, reason = 'Canceled by user'): Promise<EvalRun | null> {
    return (await this.cancelEvalRunDetailed(runId, reason)).run;
  }

  public async cancelEvalRunDetailed(
    runId: string,
    reason = 'Canceled by user',
  ): Promise<CancelEvalRunResult> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const existing = db
        .prepare('SELECT status, recheck_meta_json FROM eval_runs WHERE run_id = ?')
        .get(runId) as SqlRow | undefined;
      if (!existing) return { run: null, kind: 'none' };

      const curStatus = toEvalRunStatus(existing.status);
      if (curStatus === 'completed' && parseEvalRecheckMeta(existing.recheck_meta_json)?.active) {
        return { run: await this.cancelEvalRecheck(runId), kind: 'recheck' };
      }
      if (curStatus === 'completed' || curStatus === 'failed' || curStatus === 'canceled') {
        return { run: await this.getEvalRun(runId), kind: 'none' };
      }

      const now = new Date().toISOString();
      db.prepare(
        `UPDATE eval_trials
         SET status = 'skipped', claimed_by = NULL, failure_reason = COALESCE(failure_reason, ?),
             retry_cost_usd = retry_cost_usd
               + CASE WHEN status = 'running' THEN ${UNREPORTED_TRIAL_COST_SQL} ELSE 0 END,
             running_cost_usd = NULL
         WHERE run_id = ? AND status IN ('pending', 'running')`,
      ).run(reason, runId);

      const agg = db
        .prepare(
          `SELECT
             SUM(CASE WHEN status IN ('passed', 'failed', 'error', 'skipped', 'budget_capped') THEN 1 ELSE 0 END) AS completed_cnt,
             COALESCE(SUM(cost_usd + retry_cost_usd), 0) AS sum_cost
           FROM eval_trials
           WHERE run_id = ?`,
        )
        .get(runId) as SqlRow | undefined;

      db.prepare(
        `UPDATE eval_runs
         SET status = 'canceled',
             completed_trials = ?,
             total_cost_usd = ?,
             finished_at = ?,
             runner_token_hash = NULL,
             runner_token_expires_at = NULL,
             runner_state = CASE WHEN harness = 'agy' THEN 'stopped' ELSE NULL END
         WHERE run_id = ?`,
      ).run(
        Math.round(toNum(agg?.completed_cnt, 0)),
        Number(toNum(agg?.sum_cost, 0).toFixed(6)),
        now,
        runId,
      );

      return { run: await this.getEvalRun(runId), kind: 'run' };
    });
  }

  public async listEvalTrials(
    runId: string,
    options?: { includeTurns?: boolean; includePayload?: boolean },
  ): Promise<EvalTrial[]> {
    const omitPayload = options?.includePayload === false;
    const selectCols = omitPayload
      ? `${EVAL_TRIAL_LIGHTWEIGHT_COLUMNS_SQL},
         CASE WHEN t.final_diff IS NOT NULL AND LENGTH(t.final_diff) > 0 THEN 1 ELSE 0 END AS has_diff,
         CASE WHEN t.final_diff IS NOT NULL AND (SUBSTR(t.final_diff, 1, 2048) LIKE '%diff --git%' OR SUBSTR(t.final_diff, 1, 2048) LIKE '%+++ %') THEN 1 ELSE 0 END AS has_files`
      : 't.*';
    const rows = this.conn()
      .prepare(
        `SELECT ${selectCols}
         FROM eval_trials t
         LEFT JOIN eval_cases c ON c.case_id = t.case_id
         WHERE t.run_id = ?
         ORDER BY COALESCE(c.sort_order, 0) ASC, t.case_id ASC, t.setting_index ASC, t.attempt ASC, t.trial_id ASC
         LIMIT ?`,
      )
      .all(runId, 20_000) as SqlRow[];

    const trials = rows.map((r) => {
      const trial = mapEvalTrialRow(r);
      if (!omitPayload) return trial;
      const hasDiff = toBool(r.has_diff);
      return {
        ...trial,
        hasDiff,
        hasFiles: hasDiff && toBool(r.has_files),
        diffOmitted: hasDiff,
        payloadLoaded: false,
      };
    });
    if (!options?.includeTurns || trials.length === 0) {
      return trials;
    }

    const turnRows = this.conn()
      .prepare(
        `SELECT tt.*
         FROM eval_trial_turns tt
         JOIN eval_trials t ON t.trial_id = tt.trial_id
         WHERE t.run_id = ?
         ORDER BY tt.trial_id ASC, tt.turn_index ASC`,
      )
      .all(runId) as SqlRow[];

    const turnsByTrial = new Map<string, EvalTrialTurn[]>();
    for (const tr of turnRows) {
      const turn = mapEvalTrialTurnRow(tr);
      const list = turnsByTrial.get(turn.trialId);
      if (list) list.push(turn);
      else turnsByTrial.set(turn.trialId, [turn]);
    }

    return trials.map((t) => ({
      ...t,
      turns: turnsByTrial.get(t.trialId) ?? [],
    }));
  }

  public async getEvalTrial(
    trialId: string,
    options?: { includeTurns?: boolean },
  ): Promise<EvalTrial | null> {
    const row = this.conn()
      .prepare('SELECT * FROM eval_trials WHERE trial_id = ?')
      .get(trialId) as SqlRow | undefined;
    if (!row) return null;
    const trial = mapEvalTrialRow(row);
    if (!options?.includeTurns) return trial;
    const turns = await this.listEvalTrialTurns(trialId);
    return { ...trial, turns };
  }

  public async getEvalTrialById(
    trialId: string,
    options?: { includeTurns?: boolean },
  ): Promise<EvalTrial | null> {
    const trial = await this.getEvalTrial(trialId, {
      includeTurns: options?.includeTurns ?? true,
    });
    if (!trial) return null;
    const diff = trial.finalDiff ?? '';
    const hasDiff = diff.length > 0;
    return {
      ...trial,
      hasDiff,
      hasFiles: evalTrialDiffHasFiles(diff),
      diffOmitted: false,
      payloadLoaded: true,
    };
  }

  public async claimNextPendingEvalTrial(
    runId: string,
    workerId: string,
    options: ClaimEvalTrialOptions = {},
  ): Promise<ClaimEvalTrialResult> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const runRow = db.prepare('SELECT * FROM eval_runs WHERE run_id = ?').get(runId) as
        | SqlRow
        | undefined;
      const status = runRow ? toEvalRunStatus(runRow.status) : null;
      if (!runRow || runRow.harness !== 'agy') {
        return { state: 'done', reason: 'inactive', recoveredTrialIds: [] };
      }
      if (status === 'completed') {
        return this.claimNextEvalRecheckTrial(runRow, workerId, options.staleMs);
      }
      if (status !== 'queued' && status !== 'running') {
        return { state: 'done', reason: 'inactive', recoveredTrialIds: [] };
      }

      this.markEvalRunnerSeen(runId);
      const recoveredTrialIds = await this.recoverLostEvalTrials(runId, options.staleMs);

      const maxBudgetUsd = toNum(runRow.max_budget_usd, EVAL_DEFAULT_MAX_BUDGET_USD);
      const maxCostUsd = toNum(
        runRow.max_cost_per_attempt_usd,
        EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
      );
      const holdbackUsd = resolveEvalClaimHoldbackUsd(maxCostUsd, options.expectedCostPerAttemptUsd);
      const counts = db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
                  COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS in_flight,
                  COALESCE(SUM(cost_usd + retry_cost_usd), 0) AS spent,
                  COALESCE(SUM(CASE WHEN status = 'running' THEN MAX(?, COALESCE(running_cost_usd, 0)) ELSE 0 END), 0) AS in_flight_reserved
           FROM eval_trials
           WHERE run_id = ?`,
        )
        .get(holdbackUsd, runId) as SqlRow | undefined;
      const pending = toNum(counts?.pending, 0);
      const inFlight = toNum(counts?.in_flight, 0);
      if (pending === 0) {
        return inFlight > 0
          ? { state: 'wait', inFlight, recoveredTrialIds }
          : { state: 'done', reason: 'finished', recoveredTrialIds };
      }

      const settledSpent = toNum(counts?.spent, 0);
      const otherInFlightReserved =
        counts?.in_flight_reserved !== undefined
          ? toNum(counts.in_flight_reserved, inFlight * holdbackUsd)
          : inFlight * holdbackUsd;
      if (
        !evalSpendAllowsClaim(
          settledSpent + otherInFlightReserved,
          0,
          maxCostUsd,
          maxBudgetUsd,
          options.expectedCostPerAttemptUsd,
        )
      ) {
        if (inFlight > 0) return { state: 'wait', inFlight, recoveredTrialIds };
        await this.skipRemainingPendingEvalTrials(runId, EVAL_SPEND_LIMIT_REASON);
        await this.updateEvalRun(runId, { statusReason: EVAL_SPEND_LIMIT_REASON });
        return { state: 'done', reason: 'spend_limit', recoveredTrialIds };
      }
      const remainingBudgetUsd = Math.max(
        0,
        Number((maxBudgetUsd - settledSpent - otherInFlightReserved).toFixed(6)),
      );

      const claimed = db
        .prepare(
          `UPDATE eval_trials
           SET status = 'running', claimed_by = ?, heartbeat_at = ?, running_cost_usd = NULL
           WHERE trial_id = (
             SELECT t.trial_id
             FROM eval_trials t
             LEFT JOIN eval_cases c ON c.case_id = t.case_id
             WHERE t.run_id = ? AND t.status = 'pending'
             ORDER BY t.attempt ASC, COALESCE(c.sort_order, 0) ASC, t.case_id ASC,
                      t.setting_index ASC, t.trial_id ASC
             LIMIT 1
           )
           RETURNING *`,
        )
        .get(workerId, new Date().toISOString(), runId) as SqlRow;
      await this.updateEvalRun(runId, {
        status: 'running',
        runnerState: 'running',
        ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
      });
      return {
        state: 'claimed',
        trial: mapEvalTrialRow(claimed),
        inFlight: inFlight + 1,
        remainingBudgetUsd,
        recoveredTrialIds,
      };
    });
  }

  public async heartbeatEvalTrial(
    runId: string,
    trialId: string,
    workerId: string,
    spentUsd?: number,
  ): Promise<boolean> {
    const res = this.conn()
      .prepare(
        `UPDATE eval_trials
         SET heartbeat_at = ?, running_cost_usd = COALESCE(?, running_cost_usd)
         WHERE trial_id = ? AND run_id = ? AND claimed_by = ? AND status = 'running'`,
      )
      .run(
        new Date().toISOString(),
        spentUsd === undefined ? null : Math.max(0, spentUsd),
        trialId,
        runId,
        workerId,
      );
    if (Number(res.changes) > 0) {
      this.markEvalRunnerSeen(runId);
      return true;
    }
    const recheckRes = this.conn()
      .prepare(
        `UPDATE eval_trials
         SET recheck_heartbeat_at = ?
         WHERE trial_id = ? AND run_id = ? AND recheck_claimed_by = ? AND recheck_state = 'running'`,
      )
      .run(new Date().toISOString(), trialId, runId, workerId);
    if (Number(recheckRes.changes) === 0) return false;
    this.markEvalRunnerSeen(runId);
    return true;
  }

  /** A worker is there. A run that was shown as stopped is working after all. */
  private markEvalRunnerSeen(runId: string): void {
    this.conn()
      .prepare(
        `UPDATE eval_runs
         SET runner_seen_at = ?,
             status_reason = CASE WHEN status IN ('queued', 'running') AND runner_state = 'stopped' THEN NULL ELSE status_reason END,
             runner_state = CASE WHEN status IN ('queued', 'running') AND runner_state = 'stopped' THEN 'running' ELSE runner_state END
         WHERE run_id = ?
           AND (
             status IN ('queued', 'running')
             OR (
               status = 'completed'
               AND runner_state IN ('starting', 'running')
               AND recheck_meta_json IS NOT NULL
               AND json_extract(recheck_meta_json, '$.active') = 1
             )
           )`,
      )
      .run(new Date().toISOString(), runId);
  }

  /**
   * Takes attempts back from workers that went quiet, a limited number of times. The worker's last
   * report says what the attempt used. Without one, count the most it could have used.
   */
  private async recoverLostEvalTrials(runId: string, staleMs = EVAL_TRIAL_STALE_MS): Promise<string[]> {
    const staleBefore = new Date(Date.now() - Math.max(1000, staleMs)).toISOString();
    const rows = this.conn()
      .prepare(
        `UPDATE eval_trials
         SET status = CASE WHEN retry_count >= ? THEN 'error' ELSE 'pending' END,
             error_code = CASE WHEN retry_count >= ? THEN 'worker_lost' ELSE error_code END,
             failure_code = CASE WHEN retry_count >= ? THEN 'platform_error' ELSE failure_code END,
             failure_reason = CASE WHEN retry_count >= ? THEN ? ELSE failure_reason END,
             retry_count = CASE WHEN retry_count >= ? THEN retry_count ELSE retry_count + 1 END,
             retry_cost_usd = retry_cost_usd + ${UNREPORTED_TRIAL_COST_SQL},
             running_cost_usd = NULL,
             claimed_by = NULL,
             heartbeat_at = NULL
         WHERE run_id = ? AND status = 'running'
           AND (heartbeat_at IS NULL OR heartbeat_at < ?)
         RETURNING trial_id`,
      )
      .all(
        EVAL_TRIAL_MAX_RETRIES,
        EVAL_TRIAL_MAX_RETRIES,
        EVAL_TRIAL_MAX_RETRIES,
        EVAL_TRIAL_MAX_RETRIES,
        EVAL_WORKER_LOST_REASON,
        EVAL_TRIAL_MAX_RETRIES,
        runId,
        staleBefore,
      ) as SqlRow[];
    if (rows.length > 0) await this.recomputeEvalRunProgress(runId);
    return rows.map((r) => toStr(r.trial_id));
  }

  public async stopQuietEvalRuns(): Promise<QuietEvalRun[]> {
    const quietSince = new Date(Date.now() - EVAL_TRIAL_STALE_MS).toISOString();
    const startedBefore = new Date(Date.now() - EVAL_RUNNER_START_GRACE_MS).toISOString();
    return this.withTransaction(async () => {
      const rows = this.conn()
        .prepare(
          `UPDATE eval_runs SET runner_state = 'stopped', status_reason = ?
           WHERE harness = 'agy' AND status IN ('queued', 'running')
             AND COALESCE(runner_state, '') <> 'stopped'
             AND COALESCE(runner_seen_at, created_at)
                 < CASE WHEN runner_state = 'running' THEN ? ELSE ? END
           RETURNING run_id`,
        )
        .all(EVAL_RUNNER_STOPPED_REASON, quietSince, startedBefore) as SqlRow[];
      const stopped: QuietEvalRun[] = [];
      for (const row of rows) {
        const runId = toStr(row.run_id);
        stopped.push({ runId, recoveredTrialIds: await this.recoverLostEvalTrials(runId) });
      }
      const quietRechecks = this.conn()
        .prepare(
          `SELECT run_id, recheck_meta_json FROM eval_runs
           WHERE harness = 'agy' AND status = 'completed'
             AND runner_state IN ('starting', 'running')
             AND recheck_meta_json IS NOT NULL
             AND COALESCE(runner_seen_at, created_at)
                 < CASE WHEN runner_state = 'running' THEN ? ELSE ? END`,
        )
        .all(quietSince, startedBefore) as SqlRow[];
      for (const row of quietRechecks) {
        if (parseEvalRecheckMeta(row.recheck_meta_json)?.active) {
          await this.cancelEvalRecheck(toStr(row.run_id));
        }
      }
      this.conn()
        .prepare(
          `UPDATE eval_runs
           SET runner_state = 'stopped'
           WHERE harness = 'agy' AND status = 'completed'
             AND runner_state IN ('starting', 'running')
             AND (recheck_meta_json IS NULL OR COALESCE(json_extract(recheck_meta_json, '$.active'), 0) <> 1)`,
        )
        .run();
      return stopped;
    });
  }

  public async saveEvalTrialResult(input: SaveEvalTrialResultInput): Promise<SaveEvalTrialResult> {
    return this.withTransaction(async () => {
      const { runId, trialId, workerId, ...result } = input;
      const db = this.conn();
      const held = db
        .prepare(
          `SELECT retry_count FROM eval_trials
           WHERE trial_id = ? AND run_id = ? AND claimed_by = ? AND status = 'running'`,
        )
        .get(trialId, runId, workerId) as SqlRow | undefined;
      if (!held) {
        return this.saveEvalRecheckResult(input);
      }

      const nonRetryableError =
        input.errorCode === 'blocked' ||
        input.errorCode === 'downgraded' ||
        input.errorCode === 'EVAL_RUNNER_REQUIRED' ||
        input.wasDowngraded === true;
      if (
        input.status === 'error' &&
        !nonRetryableError &&
        toNum(held.retry_count, 0) < EVAL_TRIAL_MAX_RETRIES
      ) {
        // Keep what the lost try cost, so the spend limit still counts it.
        db.prepare(
          `UPDATE eval_trials
           SET status = 'pending', claimed_by = NULL, heartbeat_at = NULL, running_cost_usd = NULL,
               retry_count = retry_count + 1, retry_cost_usd = retry_cost_usd + ?,
               failure_reason = ?
           WHERE trial_id = ?`,
        ).run(Math.max(0, input.costUsd ?? 0), toTrimmedNull(input.failureReason), trialId);
        await this.recomputeEvalRunProgress(runId);
        return { saved: true, retrying: true, trial: await this.getEvalTrial(trialId) };
      }

      const trial = await this.updateEvalTrial(trialId, result);
      await this.recomputeEvalRunProgress(runId);
      return { saved: true, retrying: false, trial };
    });
  }

  public async finishEvalRunIfDone(runId: string): Promise<EvalRun | null> {
    return this.withTransaction(async () => {
      const row = this.conn().prepare('SELECT * FROM eval_runs WHERE run_id = ?').get(runId) as
        | SqlRow
        | undefined;
      if (!row || row.harness !== 'agy' || (row.status !== 'queued' && row.status !== 'running')) {
        return null;
      }
      const trials = await this.listEvalTrials(runId);
      if (trials.some((t) => t.status === 'pending' || t.status === 'running')) return null;

      const scored = trials.some(
        (t) => t.status === 'passed' || t.status === 'failed' || t.status === 'budget_capped',
      );
      await this.recomputeEvalRunProgress(runId);
      return this.updateEvalRun(runId, {
        status: scored ? 'completed' : 'failed',
        finishedAt: new Date().toISOString(),
        ...(scored || row.status_reason ? {} : { statusReason: 'No attempt could finish.' }),
      });
    });
  }

  public async requeueInterruptedEvalTrials(runId: string): Promise<number> {
    return this.withTransaction(async () => {
      const row = this.conn()
        .prepare('SELECT harness, status FROM eval_runs WHERE run_id = ?')
        .get(runId) as SqlRow | undefined;
      if (!row || row.harness !== 'agy' || row.status === 'canceled') return 0;
      const res = this.conn()
        .prepare(
          `UPDATE eval_trials
           SET status = 'pending',
               claimed_by = NULL,
               heartbeat_at = NULL,
               running_cost_usd = NULL,
               error_code = NULL,
               failure_code = NULL,
               failure_reason = NULL
           WHERE run_id = ?
             AND status = 'skipped'
             AND was_downgraded = 0
             AND (block_category IS NULL OR block_category = '')
             AND UPPER(COALESCE(model_armor_verdict, '')) <> 'BLOCKED'
             AND COALESCE(error_code, '') <> 'blocked'`,
        )
        .run(runId);
      const count = Number(res.changes);
      if (count > 0) await this.recomputeEvalRunProgress(runId);
      return count;
    });
  }

  public async resumeEvalRun(
    runId: string,
    newMaxBudgetUsd?: number,
    options?: ResumeEvalRunOptions,
  ): Promise<EvalRun | null> {
    return this.withTransaction(async () => {
      const row = this.conn().prepare('SELECT * FROM eval_runs WHERE run_id = ?').get(runId) as
        | SqlRow
        | undefined;
      if (!row || row.harness !== 'agy') {
        return null;
      }
      const status = toStr(row.status);
      const runnerState = toNullStr(row.runner_state);
      // Never rotate tokens or relaunch an active queued/starting/running run inside the tx.
      // Runs stopped by `stopQuietEvalRuns` retain status `queued`/`running` with `runner_state = 'stopped'`.
      if (status === 'canceled' || status === 'judging' || status === 'starting') {
        return null;
      }
      if ((status === 'queued' || status === 'running') && runnerState !== 'stopped') {
        return null;
      }
      if (
        status !== 'queued' &&
        status !== 'running' &&
        status !== 'failed' &&
        status !== 'completed'
      ) {
        return null;
      }
      if (status === 'completed' && parseEvalRecheckMeta(row.recheck_meta_json)?.active) {
        return null;
      }
      const currentMaxBudgetUsd = toNum(row.max_budget_usd, EVAL_DEFAULT_MAX_BUDGET_USD);
      const hardCap =
        options?.hardMaxBudgetUsd !== undefined &&
        Number.isFinite(options.hardMaxBudgetUsd) &&
        options.hardMaxBudgetUsd > 0
          ? Math.min(options.hardMaxBudgetUsd, EVAL_ABSOLUTE_MAX_BUDGET_USD)
          : EVAL_ABSOLUTE_MAX_BUDGET_USD;
      let nextMaxBudgetUsd: number | undefined;
      let raisedBudget = false;
      if (newMaxBudgetUsd !== undefined) {
        if (
          !Number.isFinite(newMaxBudgetUsd) ||
          newMaxBudgetUsd <= 0 ||
          newMaxBudgetUsd > hardCap + 1e-9 ||
          newMaxBudgetUsd < currentMaxBudgetUsd - 1e-9
        ) {
          return null;
        }
        raisedBudget = newMaxBudgetUsd > currentMaxBudgetUsd + 1e-9;
        if (!raisedBudget && status !== 'failed') {
          return null;
        }
        if (raisedBudget) nextMaxBudgetUsd = Number(newMaxBudgetUsd.toFixed(6));
      }
      if (status === 'completed' && !raisedBudget) {
        return null;
      }
      if (raisedBudget || (newMaxBudgetUsd !== undefined && status === 'failed')) {
        const spentRow = this.conn()
          .prepare(
            'SELECT COALESCE(SUM(cost_usd + retry_cost_usd), 0) AS spent FROM eval_trials WHERE run_id = ?',
          )
          .get(runId) as SqlRow | undefined;
        const spentUsd = toNum(spentRow?.spent, toNum(row.total_cost_usd, 0));
        const targetBudgetUsd = nextMaxBudgetUsd ?? currentMaxBudgetUsd;
        if (targetBudgetUsd <= spentUsd + 1e-9) {
          return null;
        }
        if (raisedBudget) {
          await this.requeueInterruptedEvalTrials(runId);
        }
      }
      const trials = await this.listEvalTrials(runId);
      const activeSince = Date.now() - EVAL_TRIAL_STALE_MS;
      if (
        trials.some(
          (t) =>
            t.status === 'running' && t.heartbeatAt && Date.parse(t.heartbeatAt) > activeSince,
        )
      ) {
        return null;
      }
      if (!trials.some((t) => t.status === 'pending' || t.status === 'running')) return null;
      const nextMaxCostPerAttemptUsd =
        raisedBudget &&
        options?.maxCostPerAttemptUsd !== undefined &&
        Number.isFinite(options.maxCostPerAttemptUsd) &&
        options.maxCostPerAttemptUsd > 0
          ? evalMaxCostPerAttempt({
              maxBudgetUsd: nextMaxBudgetUsd!,
              maxCostPerAttemptUsd: options.maxCostPerAttemptUsd,
            })
          : undefined;
      return this.updateEvalRun(runId, {
        status: 'queued',
        finishedAt: null,
        statusReason: null,
        runnerState: 'starting',
        ...(nextMaxBudgetUsd !== undefined ? { maxBudgetUsd: nextMaxBudgetUsd } : {}),
        ...(nextMaxCostPerAttemptUsd !== undefined
          ? { maxCostPerAttemptUsd: nextMaxCostPerAttemptUsd }
          : {}),
      });
    });
  }

  public async getEvalRecheckMeta(runId: string): Promise<EvalRecheckMeta | null> {
    const row = this.conn()
      .prepare('SELECT recheck_meta_json FROM eval_runs WHERE run_id = ?')
      .get(runId) as SqlRow | undefined;
    return parseEvalRecheckMeta(row?.recheck_meta_json);
  }

  private readEvalTrialRecheckSummariesSync(runId: string): EvalTrialRecheckSummary[] {
    const rows = this.conn()
      .prepare(
        `SELECT trial_id, case_id, status, recheck_state,
                CASE WHEN final_diff IS NOT NULL
                          AND length(final_diff) < ?
                          AND substr(final_diff, -${SHORTENED_SUFFIX.length}) <> ?
                     THEN 1 ELSE 0 END AS has_usable_diff,
                CASE WHEN checks_json IS NOT NULL THEN 1 ELSE 0 END AS has_checks
         FROM eval_trials
         WHERE run_id = ?
         ORDER BY trial_id ASC`,
      )
      .all(DIFF_STORAGE_LIMIT, SHORTENED_SUFFIX, runId) as SqlRow[];
    return rows.map((r) => ({
      trialId: toStr(r.trial_id),
      caseId: toStr(r.case_id),
      status: toEvalTrialStatus(r.status),
      hasUsableDiff: toNum(r.has_usable_diff, 0) === 1,
      hasChecks: toNum(r.has_checks, 0) === 1,
      recheckState: toEvalRecheckState(r.recheck_state),
    }));
  }

  public async listEvalTrialRecheckSummaries(runId: string): Promise<EvalTrialRecheckSummary[]> {
    return this.readEvalTrialRecheckSummariesSync(runId);
  }

  private recomputeEvalRunProgressSync(runId: string): void {
    const agg = this.conn()
      .prepare(
        `SELECT
           SUM(CASE WHEN status IN ('passed', 'failed', 'error', 'skipped', 'budget_capped') THEN 1 ELSE 0 END) AS completed_cnt,
           COALESCE(SUM(cost_usd + retry_cost_usd), 0) AS sum_cost
         FROM eval_trials
         WHERE run_id = ?`,
      )
      .get(runId) as SqlRow | undefined;
    if (!agg) return;
    this.conn()
      .prepare('UPDATE eval_runs SET completed_trials = ?, total_cost_usd = ? WHERE run_id = ?')
      .run(Math.round(toNum(agg.completed_cnt, 0)), Number(toNum(agg.sum_cost, 0).toFixed(6)), runId);
  }

  private getEvalRunSync(runId: string): EvalRun | null {
    const row = this.conn()
      .prepare(
        `SELECT r.*, s.name AS suite_name
         FROM eval_runs r
         LEFT JOIN eval_suites s ON s.suite_id = r.suite_id
         WHERE r.run_id = ?`,
      )
      .get(runId) as SqlRow | undefined;
    return row ? mapEvalRunRow(row) : null;
  }

  public async startEvalRecheck(input: StartEvalRecheckInput): Promise<StartEvalRecheckResult> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const runRow = db.prepare('SELECT * FROM eval_runs WHERE run_id = ?').get(input.runId) as
        | SqlRow
        | undefined;
      if (!runRow) return { ok: false, reason: 'not_found' };
      if (runRow.harness !== 'agy' || toEvalRunStatus(runRow.status) !== 'completed') {
        return { ok: false, reason: 'not_eligible' };
      }
      const existingMeta = parseEvalRecheckMeta(runRow.recheck_meta_json);
      const hasActive = db
        .prepare(
          `SELECT 1 AS ok FROM eval_trials
           WHERE run_id = ? AND recheck_state IN ('waiting', 'running')
           LIMIT 1`,
        )
        .get(input.runId) as SqlRow | undefined;
      if (existingMeta?.active || hasActive) {
        return { ok: false, reason: 'already_running' };
      }

      const suiteId = toStr(runRow.suite_id);
      const summaries = this.readEvalTrialRecheckSummariesSync(input.runId);
      let caseUpdates = input.caseUpdates;
      let rawTrialIds = input.trialIds;
      if (input.plan) {
        const cases = (
          db
            .prepare('SELECT * FROM eval_cases WHERE suite_id = ? ORDER BY sort_order ASC, case_id ASC')
            .all(suiteId) as SqlRow[]
        ).map(mapEvalCaseRow);
        const computed = input.plan(cases, summaries, existingMeta?.retryTrialIds ?? []);
        caseUpdates = computed.caseUpdates;
        rawTrialIds = computed.trialIds;
      }

      if (caseUpdates.length > 0 && input.allowCaseUpdates === false) {
        return { ok: false, reason: 'forbidden_suite_update' };
      }

      const wanted = new Set(rawTrialIds);
      const eligible = summaries
        .filter(
          (t) =>
            wanted.has(t.trialId) &&
            (t.status === 'passed' || t.status === 'failed') &&
            t.hasUsableDiff,
        )
        .map((t) => t.trialId);
      if (eligible.length === 0) return { ok: false, reason: 'nothing_to_do' };

      if (caseUpdates.length > 0) {
        const siblings = db
          .prepare(
            `SELECT run_id, harness, status, recheck_meta_json
             FROM eval_runs
             WHERE suite_id = ? AND run_id <> ?`,
          )
          .all(suiteId, input.runId) as SqlRow[];
        for (const sib of siblings) {
          const sibStatus = toEvalRunStatus(sib.status);
          if (
            sibStatus === 'queued' ||
            sibStatus === 'running' ||
            sibStatus === 'judging' ||
            (sibStatus === 'completed' && parseEvalRecheckMeta(sib.recheck_meta_json)?.active)
          ) {
            return { ok: false, reason: 'suite_in_use' };
          }
        }

        const updateCase = db.prepare(
          `UPDATE eval_cases
           SET hidden_tests_json = ?, grading_json = ?, test_runner = COALESCE(?, test_runner)
           WHERE case_id = ? AND suite_id = ?`,
        );
        for (const update of caseUpdates) {
          updateCase.run(
            JSON.stringify(update.hiddenTests),
            update.grading ? JSON.stringify(update.grading) : null,
            update.testRunner,
            update.caseId,
            suiteId,
          );
        }

        const updatedCaseIds = [...new Set(caseUpdates.map((u) => u.caseId))];
        const placeholders = updatedCaseIds.map(() => '?').join(', ');
        const findAffected = db.prepare(
          `SELECT trial_id FROM eval_trials
           WHERE run_id = ? AND status IN ('passed', 'failed')
             AND final_diff IS NOT NULL
             AND length(final_diff) < ?
             AND substr(final_diff, -${SHORTENED_SUFFIX.length}) <> ?
             AND case_id IN (${placeholders})`,
        );
        const updateSibMeta = db.prepare(
          'UPDATE eval_runs SET recheck_meta_json = ? WHERE run_id = ?',
        );
        for (const sib of siblings) {
          if (sib.harness !== 'agy' || toEvalRunStatus(sib.status) !== 'completed') continue;
          const sibRunId = toStr(sib.run_id);
          const affected = (
            findAffected.all(sibRunId, DIFF_STORAGE_LIMIT, SHORTENED_SUFFIX, ...updatedCaseIds) as SqlRow[]
          ).map((r) => toStr(r.trial_id));
          if (affected.length === 0) continue;
          const prev = parseEvalRecheckMeta(sib.recheck_meta_json);
          const nextSibMeta: EvalRecheckMeta = {
            active: false,
            total: prev?.total ?? 0,
            changed: prev?.changed ?? 0,
            actorEmail: prev?.actorEmail ?? input.actorEmail,
            actorRole: prev?.actorRole ?? input.actorRole,
            before: prev?.before ?? { passed: 0, failed: 0, error: 0, skipped: 0 },
            retryTrialIds: [...new Set([...(prev?.retryTrialIds ?? []), ...affected])],
          };
          updateSibMeta.run(JSON.stringify(nextSibMeta), sibRunId);
        }
      }

      const markTrial = db.prepare(
        `UPDATE eval_trials
         SET recheck_state = 'waiting', recheck_claimed_by = NULL,
             recheck_heartbeat_at = NULL, recheck_retry_count = 0
         WHERE trial_id = ? AND run_id = ? AND status IN ('passed', 'failed')`,
      );
      for (const trialId of eligible) markTrial.run(trialId, input.runId);

      const meta: EvalRecheckMeta = {
        active: true,
        total: eligible.length,
        changed: 0,
        actorEmail: input.actorEmail,
        actorRole: input.actorRole,
        before: countEvalStatuses(summaries),
        retryTrialIds: [],
      };
      if (input.runnerTokenHash !== undefined) {
        db.prepare(
          `UPDATE eval_runs
           SET runner_state = 'starting', runner_seen_at = ?, recheck_meta_json = ?,
               runner_token_hash = ?, runner_token_expires_at = ?
           WHERE run_id = ?`,
        ).run(
          new Date().toISOString(),
          JSON.stringify(meta),
          input.runnerTokenHash,
          input.runnerTokenExpiresAt ?? null,
          input.runId,
        );
      } else {
        db.prepare(
          `UPDATE eval_runs
           SET runner_state = 'starting', runner_seen_at = ?, recheck_meta_json = ?
           WHERE run_id = ?`,
        ).run(new Date().toISOString(), JSON.stringify(meta), input.runId);
      }
      return { ok: true, queued: eligible.length, run: this.getEvalRunSync(input.runId)! };
    });
  }

  public async cancelEvalRecheck(
    runId: string,
    options?: { expectedTokenHash?: string },
  ): Promise<EvalRun | null> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const row = db
        .prepare('SELECT harness, recheck_meta_json, runner_token_hash FROM eval_runs WHERE run_id = ?')
        .get(runId) as SqlRow | undefined;
      if (!row) return null;
      if (options?.expectedTokenHash !== undefined) {
        const curHash = toNullStr(row.runner_token_hash);
        if (!curHash || !sameHash(curHash, options.expectedTokenHash)) return null;
      }
      const unfinished = (
        db
          .prepare(
            `SELECT trial_id FROM eval_trials
             WHERE run_id = ? AND recheck_state IN ('waiting', 'running')
             ORDER BY trial_id ASC`,
          )
          .all(runId) as SqlRow[]
      ).map((r) => toStr(r.trial_id));
      db.prepare(
        `UPDATE eval_trials
         SET recheck_state = NULL, recheck_claimed_by = NULL,
             recheck_heartbeat_at = NULL, recheck_retry_count = 0
         WHERE run_id = ? AND recheck_state IS NOT NULL`,
      ).run(runId);
      const prev = parseEvalRecheckMeta(row.recheck_meta_json);
      const retryTrialIds = [...new Set([...(prev?.retryTrialIds ?? []), ...unfinished])];
      const nextMeta: EvalRecheckMeta | null =
        retryTrialIds.length > 0
          ? {
              active: false,
              total: prev?.total ?? 0,
              changed: prev?.changed ?? 0,
              actorEmail: prev?.actorEmail ?? 'ops-admin@local',
              actorRole: prev?.actorRole ?? 'org_admin',
              before: prev?.before ?? { passed: 0, failed: 0, error: 0, skipped: 0 },
              retryTrialIds,
            }
          : null;
      db.prepare(
        `UPDATE eval_runs
         SET runner_token_hash = NULL,
             runner_token_expires_at = NULL,
             runner_state = CASE WHEN harness = 'agy' THEN 'stopped' ELSE NULL END,
             recheck_meta_json = ?
         WHERE run_id = ?`,
      ).run(nextMeta ? JSON.stringify(nextMeta) : null, runId);
      return this.getEvalRunSync(runId);
    });
  }

  public async setEvalRecheckExecution(
    runId: string,
    expectedTokenHash: string,
    execution: string | null,
  ): Promise<boolean> {
    const res = this.conn()
      .prepare(
        `UPDATE eval_runs
         SET runner_execution = ?
         WHERE run_id = ? AND status = 'completed'
           AND runner_token_hash = ?
           AND recheck_meta_json IS NOT NULL
           AND json_extract(recheck_meta_json, '$.active') = 1`,
      )
      .run(execution, runId, expectedTokenHash);
    return Number(res.changes) > 0;
  }

  public async finishEvalRecheckIfDone(runId: string): Promise<FinishedEvalRecheck | null> {
    return this.withTransaction(async () => {
      const db = this.conn();
      const row = db
        .prepare('SELECT harness, status, recheck_meta_json FROM eval_runs WHERE run_id = ?')
        .get(runId) as SqlRow | undefined;
      const meta = parseEvalRecheckMeta(row?.recheck_meta_json);
      if (!row || row.harness !== 'agy' || toEvalRunStatus(row.status) !== 'completed' || !meta?.active) {
        return null;
      }
      const remaining = db
        .prepare(
          `SELECT 1 AS ok FROM eval_trials
           WHERE run_id = ? AND recheck_state IS NOT NULL
           LIMIT 1`,
        )
        .get(runId) as SqlRow | undefined;
      if (remaining) return null;
      this.recomputeEvalRunProgressSync(runId);
      const statusRows = db
        .prepare('SELECT status, COUNT(*) AS cnt FROM eval_trials WHERE run_id = ? GROUP BY status')
        .all(runId) as SqlRow[];
      const nextMeta = meta.retryTrialIds.length > 0 ? { ...meta, active: false } : null;
      db.prepare(
        `UPDATE eval_runs
         SET runner_token_hash = NULL,
             runner_token_expires_at = NULL,
             runner_state = 'stopped',
             recheck_meta_json = ?
         WHERE run_id = ?`,
      ).run(nextMeta ? JSON.stringify(nextMeta) : null, runId);
      return {
        run: this.getEvalRunSync(runId)!,
        total: meta.total,
        changed: meta.changed,
        actorEmail: meta.actorEmail,
        actorRole: meta.actorRole,
        before: meta.before,
        after: countEvalStatusRows(statusRows),
      };
    });
  }

  private claimNextEvalRecheckTrial(
    runRow: SqlRow,
    workerId: string,
    staleMs = EVAL_TRIAL_STALE_MS,
  ): ClaimEvalTrialResult {
    const db = this.conn();
    const runId = toStr(runRow.run_id);
    const meta = parseEvalRecheckMeta(runRow.recheck_meta_json);
    if (!meta?.active) return { state: 'done', reason: 'inactive', recoveredTrialIds: [] };

    const nowIso = new Date().toISOString();
    const staleBefore = new Date(Date.now() - Math.max(1000, staleMs)).toISOString();
    const abandoned = (
      db
        .prepare(
          `UPDATE eval_trials
           SET recheck_state = NULL, recheck_claimed_by = NULL,
               recheck_heartbeat_at = NULL, recheck_retry_count = 0
           WHERE run_id = ? AND recheck_state = 'running'
             AND (recheck_heartbeat_at IS NULL OR recheck_heartbeat_at < ?)
             AND recheck_retry_count >= ?
           RETURNING trial_id`,
        )
        .all(runId, staleBefore, EVAL_TRIAL_MAX_RETRIES) as SqlRow[]
    ).map((r) => toStr(r.trial_id));
    if (abandoned.length > 0) {
      const nextMeta: EvalRecheckMeta = {
        ...meta,
        retryTrialIds: [...new Set([...meta.retryTrialIds, ...abandoned])],
      };
      db.prepare('UPDATE eval_runs SET recheck_meta_json = ? WHERE run_id = ?').run(
        JSON.stringify(nextMeta),
        runId,
      );
    }
    db.prepare(
      `UPDATE eval_trials
       SET recheck_state = 'waiting', recheck_claimed_by = NULL,
           recheck_heartbeat_at = NULL, recheck_retry_count = recheck_retry_count + 1
       WHERE run_id = ? AND recheck_state = 'running'
         AND (recheck_heartbeat_at IS NULL OR recheck_heartbeat_at < ?)
         AND recheck_retry_count < ?`,
    ).run(runId, staleBefore, EVAL_TRIAL_MAX_RETRIES);

    const counts = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN recheck_state = 'waiting' THEN 1 ELSE 0 END), 0) AS waiting,
                COALESCE(SUM(CASE WHEN recheck_state = 'running' THEN 1 ELSE 0 END), 0) AS in_flight
         FROM eval_trials
         WHERE run_id = ? AND recheck_state IS NOT NULL`,
      )
      .get(runId) as SqlRow | undefined;
    const waiting = toNum(counts?.waiting, 0);
    const inFlight = toNum(counts?.in_flight, 0);
    if (waiting === 0) {
      db.prepare('UPDATE eval_runs SET runner_seen_at = ? WHERE run_id = ?').run(nowIso, runId);
      return inFlight > 0
        ? { state: 'wait', inFlight, recoveredTrialIds: [] }
        : { state: 'done', reason: 'finished', recoveredTrialIds: [] };
    }

    const claimed = db
      .prepare(
        `UPDATE eval_trials
         SET recheck_state = 'running', recheck_claimed_by = ?, recheck_heartbeat_at = ?
         WHERE trial_id = (
           SELECT t.trial_id
           FROM eval_trials t
           LEFT JOIN eval_cases c ON c.case_id = t.case_id
           WHERE t.run_id = ? AND t.recheck_state = 'waiting'
           ORDER BY t.attempt ASC, COALESCE(c.sort_order, 0) ASC, t.case_id ASC,
                    t.setting_index ASC, t.trial_id ASC
           LIMIT 1
         )
         RETURNING *`,
      )
      .get(workerId, nowIso, runId) as SqlRow;
    db.prepare(
      `UPDATE eval_runs SET runner_state = 'running', runner_seen_at = ? WHERE run_id = ?`,
    ).run(nowIso, runId);
    return {
      state: 'claimed',
      trial: mapEvalTrialRow(claimed),
      inFlight: inFlight + 1,
      recoveredTrialIds: [],
    };
  }

  private async saveEvalRecheckResult(
    input: SaveEvalTrialResultInput,
  ): Promise<SaveEvalTrialResult> {
    const db = this.conn();
    const { runId, trialId, workerId } = input;
    const existingRow = db
      .prepare(
        `SELECT * FROM eval_trials
         WHERE trial_id = ? AND run_id = ? AND recheck_claimed_by = ? AND recheck_state = 'running'`,
      )
      .get(trialId, runId, workerId) as SqlRow | undefined;
    if (!existingRow) return { saved: false, retrying: false, trial: null };

    if (input.status === 'error') {
      const isPermanent = Boolean(
        input.errorCode && PERMANENT_EVAL_RECHECK_ERROR_CODES.has(input.errorCode),
      );
      const retryCount = toNum(existingRow.recheck_retry_count, 0);
      if (!isPermanent && retryCount < EVAL_TRIAL_MAX_RETRIES) {
        db.prepare(
          `UPDATE eval_trials
           SET recheck_state = 'waiting', recheck_claimed_by = NULL,
               recheck_heartbeat_at = NULL, recheck_retry_count = recheck_retry_count + 1
           WHERE trial_id = ? AND run_id = ? AND recheck_claimed_by = ? AND recheck_state = 'running'`,
        ).run(trialId, runId, workerId);
        return { saved: true, retrying: true, trial: await this.getEvalTrial(trialId) };
      }
      db.prepare(
        `UPDATE eval_trials
         SET recheck_state = NULL, recheck_claimed_by = NULL,
             recheck_heartbeat_at = NULL, recheck_retry_count = 0
         WHERE trial_id = ? AND run_id = ? AND recheck_claimed_by = ? AND recheck_state = 'running'`,
      ).run(trialId, runId, workerId);
      if (!isPermanent) {
        const runRow = db
          .prepare('SELECT recheck_meta_json FROM eval_runs WHERE run_id = ?')
          .get(runId) as SqlRow | undefined;
        const meta = parseEvalRecheckMeta(runRow?.recheck_meta_json);
        if (meta?.active) {
          db.prepare('UPDATE eval_runs SET recheck_meta_json = ? WHERE run_id = ?').run(
            JSON.stringify({ ...meta, retryTrialIds: [...new Set([...meta.retryTrialIds, trialId])] }),
            runId,
          );
        }
      }
      return { saved: true, retrying: false, trial: await this.getEvalTrial(trialId) };
    }

    const cur = mapEvalTrialRow(existingRow);
    const nextHallucinations = input.hallucinations ?? cur.hallucinations;
    const nextHallucinationCount =
      input.hallucinationCount !== undefined
        ? Math.max(0, Math.round(input.hallucinationCount))
        : input.hallucinations !== undefined
          ? nextHallucinations.length
          : cur.hallucinationCount;
    const nextCompilePassed =
      input.compilePassed !== undefined ? input.compilePassed : cur.compilePassed;
    const nextChecks = input.checks !== undefined ? input.checks : (cur.checks ?? null);
    const nextFailureCode =
      input.failureCode !== undefined ? input.failureCode : (cur.failureCode ?? null);

    db.prepare(
      `UPDATE eval_trials
       SET status = ?,
           error_code = ?,
           failure_reason = ?,
           compile_passed = ?,
           tests_passed = ?,
           tests_total = ?,
           tests_failed_json = ?,
           hallucination_count = ?,
           hallucinations_json = ?,
           checks_json = ?,
           failure_code = ?,
           recheck_state = NULL,
           recheck_claimed_by = NULL,
           recheck_heartbeat_at = NULL,
           recheck_retry_count = 0
       WHERE trial_id = ? AND run_id = ? AND recheck_claimed_by = ? AND recheck_state = 'running'`,
    ).run(
      input.status,
      input.errorCode !== undefined ? input.errorCode : cur.errorCode,
      input.failureReason !== undefined ? input.failureReason : cur.failureReason,
      nextCompilePassed === null ? null : nextCompilePassed ? 1 : 0,
      input.testsPassed !== undefined
        ? Math.max(0, Math.round(input.testsPassed))
        : cur.testsPassed,
      input.testsTotal !== undefined ? Math.max(0, Math.round(input.testsTotal)) : cur.testsTotal,
      JSON.stringify(input.testsFailedNames ?? cur.testsFailedNames),
      nextHallucinationCount,
      JSON.stringify(nextHallucinations),
      nextChecks !== null ? JSON.stringify(nextChecks) : null,
      nextFailureCode,
      trialId,
      runId,
      workerId,
    );

    if (cur.status !== input.status) {
      const runRow = db
        .prepare('SELECT recheck_meta_json FROM eval_runs WHERE run_id = ?')
        .get(runId) as SqlRow | undefined;
      const meta = parseEvalRecheckMeta(runRow?.recheck_meta_json);
      if (meta?.active) {
        db.prepare('UPDATE eval_runs SET recheck_meta_json = ? WHERE run_id = ?').run(
          JSON.stringify({ ...meta, changed: meta.changed + 1 }),
          runId,
        );
      }
    }
    return { saved: true, retrying: false, trial: await this.getEvalTrial(trialId) };
  }

  public async setEvalRunnerToken(
    runId: string,
    tokenHash: string,
    expiresAtIso: string,
  ): Promise<boolean> {
    const res = this.conn()
      .prepare(
        `UPDATE eval_runs SET runner_token_hash = ?, runner_token_expires_at = ? WHERE run_id = ?`,
      )
      .run(tokenHash, expiresAtIso, runId);
    return Number(res.changes) > 0;
  }

  public async verifyEvalRunnerToken(runId: string, tokenHash: string): Promise<boolean> {
    const row = this.conn().prepare('SELECT * FROM eval_runs WHERE run_id = ?').get(runId) as
      | SqlRow
      | undefined;
    const expiresAt = toNullStr(row?.runner_token_expires_at);
    const matches = sameHash(toNullStr(row?.runner_token_hash) ?? '', tokenHash);
    return (
      matches &&
      (row?.status === 'queued' ||
        row?.status === 'running' ||
        (row?.status === 'completed' &&
          row?.harness === 'agy' &&
          parseEvalRecheckMeta(row?.recheck_meta_json)?.active === true)) &&
      expiresAt !== null &&
      Date.parse(expiresAt) > Date.now()
    );
  }

  public async clearEvalRunnerToken(runId: string): Promise<void> {
    this.conn()
      .prepare(
        `UPDATE eval_runs SET runner_token_hash = NULL, runner_token_expires_at = NULL WHERE run_id = ?`,
      )
      .run(runId);
  }

  public async getEvalRunnerInfo(runId: string): Promise<EvalRunnerInfo | null> {
    const row = this.conn().prepare('SELECT * FROM eval_runs WHERE run_id = ?').get(runId) as
      | SqlRow
      | undefined;
    if (!row) return null;
    return {
      runnerExecution: toNullStr(row.runner_execution),
      runnerState: toEvalRunnerState(row.runner_state),
      tokenExpiresAt: toNullStr(row.runner_token_expires_at),
      maxCostPerAttemptUsd: toNum(
        row.max_cost_per_attempt_usd,
        EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
      ),
    };
  }

  public async listEvalCostHistory(options?: { sinceIso?: string }): Promise<EvalCostHistoryRow[]> {
    const rows = this.conn()
      .prepare(
        `SELECT t.model_id, t.effort, AVG(t.cost_usd) AS avg_cost, COUNT(*) AS cnt
         FROM eval_trials t
         JOIN eval_runs r ON r.run_id = t.run_id
         WHERE r.harness = 'agy' AND t.status IN ('passed', 'failed') AND t.cost_usd > 0
           AND t.was_downgraded = 0 AND r.created_at >= ?
         GROUP BY t.model_id, t.effort
         ORDER BY t.model_id, t.effort`,
      )
      .all(options?.sinceIso ?? '') as SqlRow[];
    return rows.map((r) => ({
      modelId: toStr(r.model_id),
      effort: toEvalEffort(r.effort),
      avgCostUsd: toNum(r.avg_cost, 0),
      attempts: Math.round(toNum(r.cnt, 0)),
    }));
  }

  public async getMostUsedSetting(filter: MostUsedSettingFilter): Promise<MostUsedSetting | null> {
    const rows = this.conn()
      .prepare(
        `SELECT served_model, effort, COUNT(*) AS cnt
         FROM finops_events
         WHERE event_ts >= ? AND effort IS NOT NULL
           AND http_status BETWEEN 200 AND 299
           AND LOWER(TRIM(client_surface)) NOT IN (${EVAL_CLIENT_SURFACES.map(() => '?').join(', ')})
         GROUP BY served_model, effort`,
      )
      .all(filter.sinceIso, ...EVAL_CLIENT_SURFACES) as SqlRow[];
    return pickMostUsedSetting(
      rows.map((r) => ({
        modelId: toStr(r.served_model),
        effort: toNullStr(r.effort),
        requests: toNum(r.cnt, 0),
      })),
      filter.minRequests,
    );
  }

  public async updateEvalTrial(
    trialId: string,
    input: UpdateEvalTrialRecordInput,
  ): Promise<EvalTrial | null> {
    const db = this.conn();
    const existingRow = db
      .prepare('SELECT * FROM eval_trials WHERE trial_id = ?')
      .get(trialId) as SqlRow | undefined;
    if (!existingRow) return null;

    const cur = mapEvalTrialRow(existingRow);
    const nextHallucinations = input.hallucinations ?? cur.hallucinations;
    const nextHallucinationCount =
      input.hallucinationCount !== undefined
        ? Math.max(0, Math.round(input.hallucinationCount))
        : input.hallucinations !== undefined
          ? nextHallucinations.length
          : cur.hallucinationCount;

    const nextCompilePassed =
      input.compilePassed !== undefined ? input.compilePassed : cur.compilePassed;

    db.prepare(
      `UPDATE eval_trials
       SET status = ?,
           claimed_by = ?,
           heartbeat_at = ?,
           served_model = ?,
           was_downgraded = ?,
           model_armor_verdict = ?,
           error_code = ?,
           block_category = ?,
           turns_count = ?,
           tool_calls_count = ?,
           tool_errors_count = ?,
           input_tokens = ?,
           cached_tokens = ?,
           output_tokens = ?,
           thinking_tokens = ?,
           cost_usd = ?,
           latency_ms = ?,
           ttft_ms = ?,
           compile_passed = ?,
           tests_passed = ?,
           tests_total = ?,
           hallucination_count = ?,
           hallucinations_json = ?,
           deterministic_score = ?,
           judge_score = ?,
           judge_rubric_json = ?,
           composite_score = ?,
           final_diff = ?,
           final_output_text = ?,
           failure_reason = ?,
           steps_count = ?,
           observed_efforts_json = ?,
           tests_failed_json = ?,
           explanation = ?,
           failure_code = ?,
           checks_json = ?,
           recheck_state = ?
       WHERE trial_id = ?`,
    ).run(
      input.status ?? cur.status,
      input.claimedBy !== undefined ? input.claimedBy : cur.claimedBy,
      input.heartbeatAt !== undefined ? input.heartbeatAt : cur.heartbeatAt,
      input.servedModel !== undefined ? input.servedModel : cur.servedModel,
      (input.wasDowngraded !== undefined ? input.wasDowngraded : cur.wasDowngraded) ? 1 : 0,
      input.modelArmorVerdict !== undefined ? input.modelArmorVerdict : cur.modelArmorVerdict,
      input.errorCode !== undefined ? input.errorCode : cur.errorCode,
      input.blockCategory !== undefined ? input.blockCategory : cur.blockCategory,
      input.turnsCount !== undefined ? Math.max(0, Math.round(input.turnsCount)) : cur.turnsCount,
      input.toolCallsCount !== undefined
        ? Math.max(0, Math.round(input.toolCallsCount))
        : cur.toolCallsCount,
      input.toolErrorsCount !== undefined
        ? Math.max(0, Math.round(input.toolErrorsCount))
        : cur.toolErrorsCount,
      input.inputTokens !== undefined
        ? Math.max(0, Math.round(input.inputTokens))
        : cur.inputTokens,
      input.cachedTokens !== undefined
        ? Math.max(0, Math.round(input.cachedTokens))
        : cur.cachedTokens,
      input.outputTokens !== undefined
        ? Math.max(0, Math.round(input.outputTokens))
        : cur.outputTokens,
      input.thinkingTokens !== undefined
        ? Math.max(0, Math.round(input.thinkingTokens))
        : cur.thinkingTokens,
      input.costUsd !== undefined ? Math.max(0, input.costUsd) : cur.costUsd,
      input.latencyMs !== undefined ? Math.max(0, input.latencyMs) : cur.latencyMs,
      input.ttftMs !== undefined ? input.ttftMs : cur.ttftMs,
      nextCompilePassed === null ? null : nextCompilePassed ? 1 : 0,
      input.testsPassed !== undefined
        ? Math.max(0, Math.round(input.testsPassed))
        : cur.testsPassed,
      input.testsTotal !== undefined ? Math.max(0, Math.round(input.testsTotal)) : cur.testsTotal,
      nextHallucinationCount,
      JSON.stringify(nextHallucinations),
      input.deterministicScore !== undefined ? input.deterministicScore : cur.deterministicScore,
      input.judgeScore !== undefined ? input.judgeScore : cur.judgeScore,
      input.judgeRubric !== undefined
        ? input.judgeRubric
          ? JSON.stringify(input.judgeRubric)
          : null
        : cur.judgeRubric
          ? JSON.stringify(cur.judgeRubric)
          : null,
      input.compositeScore !== undefined ? input.compositeScore : cur.compositeScore,
      input.finalDiff !== undefined ? input.finalDiff : cur.finalDiff,
      input.finalOutputText !== undefined ? input.finalOutputText : cur.finalOutputText,
      input.failureReason !== undefined ? input.failureReason : cur.failureReason,
      input.stepsCount !== undefined ? Math.max(0, Math.round(input.stepsCount)) : cur.stepsCount,
      JSON.stringify(input.observedEfforts ?? cur.observedEfforts),
      JSON.stringify(input.testsFailedNames ?? cur.testsFailedNames),
      input.explanation !== undefined ? input.explanation : cur.explanation,
      input.failureCode !== undefined ? input.failureCode : (cur.failureCode ?? null),
      input.checks !== undefined
        ? input.checks !== null
          ? JSON.stringify(input.checks)
          : null
        : cur.checks !== null && cur.checks !== undefined
          ? JSON.stringify(cur.checks)
          : null,
      input.recheckState !== undefined ? input.recheckState : (cur.recheckState ?? null),
      trialId,
    );

    const updated = db
      .prepare('SELECT * FROM eval_trials WHERE trial_id = ?')
      .get(trialId) as SqlRow;
    return mapEvalTrialRow(updated);
  }

  public async skipRemainingPendingEvalTrials(runId: string, reason: string): Promise<number> {
    const res = this.conn()
      .prepare(
        `UPDATE eval_trials
         SET status = 'skipped', failure_reason = COALESCE(failure_reason, ?)
         WHERE run_id = ? AND status = 'pending'`,
      )
      .run(reason, runId);
    return Number(res.changes);
  }

  public async insertEvalTrialTurn(input: InsertEvalTrialTurnInput): Promise<EvalTrialTurn> {
    const turnId = input.turnId?.trim() || `ett-${crypto.randomUUID()}`;
    this.conn()
      .prepare(
        `INSERT INTO eval_trial_turns (
           turn_id, trial_id, turn_index, request_id, trace_id,
           tool_calls_json, tool_results_json, input_tokens, cached_tokens,
           output_tokens, thinking_tokens, cost_usd, latency_ms, model_armor_verdict
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turnId,
        input.trialId,
        Math.max(0, Math.round(input.turnIndex)),
        toTrimmedNull(input.requestId),
        toTrimmedNull(input.traceId),
        JSON.stringify(input.toolCalls ?? []),
        JSON.stringify(input.toolResults ?? []),
        Math.max(0, Math.round(input.inputTokens)),
        Math.max(0, Math.round(input.cachedTokens)),
        Math.max(0, Math.round(input.outputTokens)),
        Math.max(0, Math.round(input.thinkingTokens)),
        Math.max(0, input.costUsd),
        Math.max(0, input.latencyMs),
        toTrimmedNull(input.modelArmorVerdict),
      );

    const row = this.conn()
      .prepare('SELECT * FROM eval_trial_turns WHERE turn_id = ?')
      .get(turnId) as SqlRow;
    return mapEvalTrialTurnRow(row);
  }

  public async listEvalTrialTurns(trialId: string): Promise<EvalTrialTurn[]> {
    const rows = this.conn()
      .prepare('SELECT * FROM eval_trial_turns WHERE trial_id = ? ORDER BY turn_index ASC')
      .all(trialId) as SqlRow[];
    return rows.map(mapEvalTrialTurnRow);
  }
}
