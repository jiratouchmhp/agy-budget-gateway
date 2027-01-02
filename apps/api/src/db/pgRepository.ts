import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { DIFF_STORAGE_LIMIT, SHORTENED_SUFFIX } from '../services/evalDiff.js';
import {
  normalizeEffortLevels,
  normalizeToolCategory,
  TOOL_CATEGORY_SPELLINGS,
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  DEFAULT_MEMBER_DAILY_USD_LIMIT,
  DEFAULT_MEMBER_MONTHLY_USD_LIMIT,
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_CLIENT_SURFACES,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
  EVAL_HARD_MAX_BUDGET_USD,
  jobTypeFromCategory,
  pickMostUsedSetting,
  redactEvalCase,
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
  type CreateBUInput,
  type CreateCommitmentPoolInput,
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
  type EvalExecutionMode,
  type EvalExecutiveVerdict,
  type EvalGrading,
  type EvalJudgeMode,
  type EvalRun,
  type EvalRunStatus,
  type EvalSourceMode,
  type EvalSetting,
  type EvalSuite,
  type EvalTaskFile,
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
  type UpdateIdpConfigInput,
  type UpdateIdpGroupMappingInput,
  type UpdateModelCatalogInput,
  type UpdateOpsSettingsInput,
  type UpdateOrgInput,
  type UpdatePartnerFederationInput,
  type UpdateServiceAccountInput,
  type AlertsByDaySeries,
  type AttributionDimension,
  type DeepDiveFilter,
  type PromptLengths,
  type SpendByModelDaySeries,
  type TopupsByDaySeries,
  type UpdateTeamInput,
  type UpdateUserInput,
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
  type AdminChangeKind,
} from '@agy/shared';
import {
  ATTRIBUTION_KEY_SQL,
  ATTRIBUTION_PROJECT_LIMIT,
  ATTRIBUTION_REPO_LIMIT,
  ATTRIBUTION_WORKFLOW_LIMIT,
  COMPLETED_REQUEST_SQL,
  DEFAULT_REPO_LIST_LIMIT,
  DEFAULT_USER_DAILY_USD_FALLBACK,
  DEFAULT_USER_MONTHLY_USD_FALLBACK,
  MAX_REPO_LIST_LIMIT,
  MAX_REPO_LIST_OFFSET,
  clampRepoLimit,
  clampRepoOffset,
  escapeLikePattern,
  isTeamCohortExpired,
  type CancelOrRevokeTopUpOptions,
  type EnqueueRevocationOutboxInput,
  type PruneExpiredAuthAndTelemetryParams,
  type PruneExpiredAuthAndTelemetryResult,
  type RebalanceScopeRef,
  type RevocationOutboxEntry,
  EVAL_BUILTIN_ENDED_REASON,
  EVAL_SPEND_LIMIT_REASON,
  EVAL_TRIAL_LIGHTWEIGHT_COLUMNS_SQL,
  EVAL_TRIAL_MAX_RETRIES,
  EVAL_TRIAL_STALE_MS,
  EVAL_WORKER_LOST_REASON,
  EVAL_RUNNER_START_GRACE_MS,
  EVAL_RUNNER_STOPPED_REASON,
  EXCLUDE_EVALUATIONS_SQL,
  EXCLUDE_MODEL_CHECKS_SQL,
  UNREPORTED_TRIAL_COST_SQL,
  type QuietEvalRun,
  PERMANENT_EVAL_RECHECK_ERROR_CODES,
  PROTECTED_REQUEST_SQL,
  countEvalStatusRows,
  countEvalStatuses,
  defaultSourceNameForProvider,
  emptyAttribution,
  evalMaxCostPerAttempt,
  evalSpendAllowsClaim,
  resolveEvalClaimHoldbackUsd,
  evalTrialDiffHasFiles,
  gradingToSave,
  hiddenTestsToSave,
  listUtcOffsetSteps,
  makeDefaultIdpConfig,
  CredentialInUseError,
  MAX_CONSUMED_REFRESH_TOKEN_HASHES,
  dedupeBudgetCounterSnapshots,
  DEFAULT_CHANNEL_HEALTH_WINDOW_MS,
  expandBudgetAlertScopeTypes,
  makeDefaultOpsSettings,
  mergeAnomalyCloseDetail,
  normalizeDeliveryError,
  normalizeEvalSettings,
  normalizeTopUpPagination,
  parseBillingPeriodClosureSnapshot,
  parseConsumedRefreshTokenHashes,
  parseEvalRecheckMeta,
  parseLaptopSafetyPolicy,
  resolveLaptopSafetyPolicyUpdate,
  resolveModelLimits,
  PERSONAL_ALERT_SCOPE_TYPES,
  sameHash,
  slugify,
  summarizeAttribution,
  toEvalEffort,
  toEvalFailureCode,
  toEvalRecheckState,
  toEvalRunnerState,
  toModelArmorToolResultPiAction,
  utcOffsetCaseSql,
  type ApproveBrokerEnrollmentInput,
  type ListBudgetAlertsFilter,
  type AttributionAndOutcomes,
  type AttributionFilter,
  type AttributionGroup,
  type BrokerEnrollmentRecord,
  type BrokerEnrollmentStatus,
  type BulkBudgetThresholdTarget,
  type BulkBudgetThresholdUpdateInput,
  type BulkDefaultAllowanceUpdateItem,
  type CancelEvalRunResult,
  type ClaimEvalTrialOptions,
  type ClaimEvalTrialResult,
  type ResumeEvalRunOptions,
  type CloseAllOpenAnomaliesFilter,
  type ControlPlaneRepository,
  type CreateAccessReviewCampaignRecordInput,
  type CreateAccessReviewItemSeed,
  type CreateAdminApiTokenRecordInput,
  type CreateBrokerEnrollmentInput,
  type CreateEnrolledDeviceInput,
  type CreateEvalRunRecordInput,
  type CreateEvalSuiteRecordInput,
  type CreateIssuedKeyRecordInput,
  type CreatePartnerSsoCodeInput,
  type CreateProviderCredentialRecordInput,
  type CreateTopUpRecordInput,
  type DailySpendAggregateRow,
  type DeletedBuLabel,
  type EfficiencySignalRow,
  type EvalCaseReadOptions,
  type EvalRecheckMeta,
  type EvalRunnerInfo,
  type EvalTrialRecheckSummary,
  type FinishedEvalRecheck,
  type EnrolledDeviceRecord,
  type InferenceToolTokenSummary,
  type InsertEvalTrialTurnInput,
  type ListEnrolledDevicesFilter,
  type ListEnrolledDevicesResult,
  type ListEvalRunsFilter,
  type ListEvalSuitesFilter,
  type ListTopUpRequestsFilter,
  type HasAutoApprovedTopUpInPeriodParams,
  type ModelSpendAggregateRow,
  type MostUsedSetting,
  type MostUsedSettingFilter,
  type PartnerSsoCodeRecord,
  type RawRunawayBurstRow,
  type RecordIdpLiveTestResultInput,
  type RecordIdpSourceSsoVerificationInput,
  type RepositoryInitOptions,
  type RotateDeviceRefreshTokenInput,
  type RunawayBurstThresholdOptions,
  type SaveEvalTrialResult,
  type SaveEvalTrialResultInput,
  type ScopeAggregate,
  type StartEvalRecheckInput,
  type StartEvalRecheckResult,
  type UpdateEvalRunRecordInput,
  type UpdateEvalSuiteRecordInput,
  type UpdateEvalTrialRecordInput,
  type ScopeSpendRollup,
  type SocFindingMetadataRow,
  type ToolUsageQueryFilter,
  type UnlinkedLocalUsersAndDevicesSummary,
  type UpdateIdpSourcePatch,
  type UpdateIdpSyncDiagnosticsInput,
  type UpdateProviderCredentialRecordInput,
  type UpdateUserIdentityStatusPatch,
  type UpsertUserIdentityInput,
  type UpsertUserMembershipInput,
  type UsageAnalyticsBucketRow,
  type UsageAnalyticsFilter,
  type UserDirectoryFacetSummary,
  type UserDirectoryFacetSummaryFilter,
  type UserMfaState,
} from './repository.js';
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
  POSTGRES_DEEP_DIVE_DIALECT,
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

type PgRow = Record<string, unknown>;

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (v === null || v === undefined) return '';
  return String(v);
}

function toNullIso(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true' || v === 't';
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function mapOrgRow(r: PgRow): Organization {
  return {
    orgId: String(r.org_id),
    name: String(r.name),
    costCenter: toNullStr(r.cost_center),
    active: toBool(r.active),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapBuRow(r: PgRow): BusinessUnit {
  return {
    buId: String(r.bu_id),
    orgId: String(r.org_id),
    name: String(r.name),
    costCenter: toNullStr(r.cost_center),
    buAdminEmail: toNullStr(r.bu_admin_email),
    active: toBool(r.active),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapTeamRow(r: PgRow): Team {
  return {
    teamId: String(r.team_id),
    buId: String(r.bu_id),
    orgId: String(r.org_id),
    name: String(r.name),
    managerEmail: String(r.manager_email),
    litellmTeamId: toNullStr(r.litellm_team_id),
    active: toBool(r.active),
    expiresAt: toNullIso(r.expires_at),
    movedFromBuId: toNullStr(r.moved_from_bu_id),
    movedFromBuName: toNullStr(r.moved_from_bu_name),
    movedAt: toNullIso(r.moved_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapUserRow(r: PgRow): User {
  return {
    userId: String(r.user_id),
    idpProvider: String(r.idp_provider) as IdpProvider,
    idpSubject: String(r.idp_subject),
    email: String(r.email),
    displayName: String(r.display_name ?? r.email),
    orgId: String(r.org_id),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    role: String(r.role) as UserRole,
    status: String(r.status) as UserStatus,
    statusSource: (String(r.status_source ?? 'idp') === 'admin' ? 'admin' : 'idp') as UserStatusSource,
    offboardedAt: toNullIso(r.offboarded_at),
    offboardedReason: toNullStr(r.offboarded_reason),
    citizenIdHash: toNullStr(r.citizen_id_hash),
    authoritativeSourceId: toNullStr(r.authoritative_source_id),
    identityConflict: toBool(r.identity_conflict),
    identityConflictDetail: toNullStr(r.identity_conflict_detail),
    hasLocalPassword: Boolean(r.password_hash),
    mfaEnabled: toBool(r.mfa_enabled),
    mustChangePassword: toBool(r.must_change_password),
    sessionVersion: Math.max(1, Math.round(toNum(r.session_version, 1))),
    lastIdpSyncAt: toIso(r.last_idp_sync_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapUserTeamMembershipRow(r: PgRow): UserTeamMembership {
  const teamName = toNullStr(r.team_name);
  const buName = toNullStr(r.bu_name);
  const scopeRole = toNullStr(r.scope_role);
  return {
    membershipId: String(r.membership_id),
    userId: String(r.user_id),
    orgId: String(r.org_id),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    ...(teamName ? { teamName } : {}),
    ...(buName ? { buName } : {}),
    membershipType: String(r.membership_type) === 'secondary' ? 'secondary' : 'primary',
    scopeRole: (scopeRole as UserRole | null) ?? null,
    source: String(r.source) === 'idp_group' ? 'idp_group' : 'manual',
    idpMappingId: toNullStr(r.idp_mapping_id),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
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

function mapPolicyRow(r: PgRow): BudgetPolicy {
  return {
    policyId: String(r.policy_id),
    scopeType: String(r.scope_type) as ScopeType,
    scopeId: String(r.scope_id),
    monthlyUsdLimit: toNum(r.monthly_usd_limit),
    dailyUsdLimit:
      r.daily_usd_limit === null || r.daily_usd_limit === undefined
        ? null
        : toNum(r.daily_usd_limit),
    alertPct1: toNum(r.alert_pct_1, DEFAULT_BUDGET_THRESHOLDS.alertPct1),
    alertPct2: toNum(r.alert_pct_2, DEFAULT_BUDGET_THRESHOLDS.alertPct2),
    downgradePct: toNum(r.downgrade_pct, DEFAULT_BUDGET_THRESHOLDS.downgradePct),
    hardStopPct: toNum(r.hard_stop_pct, DEFAULT_BUDGET_THRESHOLDS.hardStopPct),
    downgradeMap: parseJson<Record<string, string>>(r.downgrade_map_json, {
      ...DEFAULT_DOWNGRADE_MAP,
    }),
    monthlyUncapped: toBool(r.monthly_uncapped),
    tempTopupUsd: toNum(r.temp_topup_usd, 0),
    tempTopupExpiresAt: toNullIso(r.temp_topup_expires_at),
    ...(() => {
      const grants = parseJson<TopUpGrant[]>(r.active_topup_grants_json, []);
      return grants.length > 0 ? { activeTopupGrants: grants } : {};
    })(),
    resetTimezone: String(r.reset_timezone ?? 'UTC'),
    tpmLimit: r.tpm_limit === null || r.tpm_limit === undefined ? null : toNum(r.tpm_limit),
    rpmLimit: r.rpm_limit === null || r.rpm_limit === undefined ? null : toNum(r.rpm_limit),
    maxParallelRequests:
      r.max_parallel_requests === null || r.max_parallel_requests === undefined
        ? null
        : toNum(r.max_parallel_requests),
    allowedModelIds: r.allowed_models_json
      ? normalizeStringList(parseJson<string[] | null>(r.allowed_models_json, null))
      : null,
    allowedMcpServers: r.allowed_mcp_servers_json
      ? normalizeStringList(parseJson<string[] | null>(r.allowed_mcp_servers_json, null))
      : null,
    blockedMcpServers: r.blocked_mcp_servers_json
      ? normalizeStringList(parseJson<string[] | null>(r.blocked_mcp_servers_json, null))
      : null,
    blockedTools: r.blocked_tools_json
      ? normalizeStringList(parseJson<string[] | null>(r.blocked_tools_json, null))
      : null,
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
    enforcementMode: (String(r.enforcement_mode ?? 'enforce') === 'shadow'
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
    allowanceSource: (String(r.allowance_source ?? 'inherited') === 'custom'
      ? 'custom'
      : 'inherited') as AllowanceSource,
    updatedBy: toNullStr(r.updated_by),
    updatedAt: toIso(r.updated_at),
  };
}

function toModelDeploymentBackend(raw: unknown): ModelDeploymentBackend {
  const s = raw === null || raw === undefined ? '' : String(raw);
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
  const s = raw === null || raw === undefined ? '' : String(raw);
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
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'draft' || s === 'pilot' || s === 'active' || s === 'deprecated') {
    return s;
  }
  return 'active';
}

function toModelEgressBoundary(raw: unknown): ModelEgressBoundary {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'in_perimeter_gcp' || s === 'external_egress') {
    return s;
  }
  return 'in_perimeter_gcp';
}

function toModelBillingReconciliation(raw: unknown): ModelBillingReconciliation {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'gcp_billing_export' || s === 'gateway_estimated_only') {
    return s;
  }
  return 'gcp_billing_export';
}

function toModelLiveTestStatus(raw: unknown): ModelLiveTestStatus | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  if (s === 'passed' || s === 'warning' || s === 'failed') {
    return s;
  }
  return null;
}

function toProviderCredentialStorageMode(raw: unknown): ProviderCredentialStorageMode {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'gcp_adc_keyless' || s === 'gcp_secret_manager' || s === 'litellm_encrypted_vault') {
    return s;
  }
  return 'gcp_adc_keyless';
}

function toProviderCredentialStatus(raw: unknown): ProviderCredentialStatus {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'verified' || s === 'unverified' || s === 'error' || s === 'disabled') {
    return s;
  }
  return 'unverified';
}

function toProviderCredentialTestStatus(raw: unknown): 'passed' | 'failed' | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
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

function mapModelRow(r: PgRow): ModelCatalogEntry {
  const rawPilotTeams = parseJson<unknown>(r.pilot_team_ids_json, []);
  const pilotTeamIds = Array.isArray(rawPilotTeams)
    ? rawPilotTeams
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v).trim())
        .filter(Boolean)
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
    modelId: String(r.model_id),
    displayName: String(r.display_name),
    provider: String(r.provider) as ModelProvider,
    ...(r.publisher_id !== undefined ? { publisherId: toNullStr(r.publisher_id) } : {}),
    tier: String(r.tier) as ModelCatalogEntry['tier'],
    enabled: toBool(r.enabled),
    inputUsdPer1m: toNum(r.input_usd_per_1m),
    outputUsdPer1m: toNum(r.output_usd_per_1m),
    cachedInputUsdPer1m: toNum(r.cached_input_usd_per_1m),
    cacheWriteUsdPer1m:
      r.cache_write_usd_per_1m === null || r.cache_write_usd_per_1m === undefined
        ? null
        : toNum(r.cache_write_usd_per_1m),
    cacheWriteEffectiveAt: toNullIso(r.cache_write_effective_at),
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
    complianceApprovedAt: toNullIso(r.compliance_approved_at),
    lastLiveTestAt: toNullIso(r.last_live_test_at),
    lastLiveTestStatus: toModelLiveTestStatus(r.last_live_test_status),
    lastLiveTestLatencyMs:
      r.last_live_test_latency_ms === null || r.last_live_test_latency_ms === undefined
        ? null
        : toNum(r.last_live_test_latency_ms),
    lastLiveTestError: toNullStr(r.last_live_test_error),
    lastLiveTestRemediation: toNullStr(r.last_live_test_remediation),
    updatedAt: toIso(r.updated_at),
  };
}

function mapProviderCredentialRow(r: PgRow): ProviderCredential {
  return {
    credentialId: String(r.credential_id),
    name: String(r.name),
    provider: String(r.provider) as ModelProvider,
    storageMode: toProviderCredentialStorageMode(r.storage_mode),
    secretManagerRef: toNullStr(r.secret_manager_ref),
    maskedKeyPreview: toNullStr(r.masked_key_preview),
    keyFingerprintSha256: toNullStr(r.key_fingerprint_sha256),
    litellmCredentialName: toNullStr(r.litellm_credential_name),
    apiBase: toNullStr(r.api_base),
    apiVersion: toNullStr(r.api_version),
    status: toProviderCredentialStatus(r.status),
    lastTestedAt: toNullIso(r.last_tested_at),
    lastTestStatus: toProviderCredentialTestStatus(r.last_test_status),
    lastTestMessage: toNullStr(r.last_test_message),
    rotatedAt: toNullIso(r.rotated_at),
    expiresAt: toNullIso(r.expires_at),
    boundModelCount: Math.max(0, Math.round(toNum(r.bound_model_count, 0))),
    createdBy: toNullStr(r.created_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function toPrimaryDistributionChannel(raw: unknown): PrimaryDistributionChannel {
  const s = typeof raw === 'string' ? raw : '';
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
  const s = typeof raw === 'string' ? raw.toUpperCase() : '';
  if (s === 'USD' || s === 'THB' || s === 'SGD' || s === 'IDR' || s === 'JPY' || s === 'AUD') {
    return s;
  }
  return 'USD';
}

/**
 * PostgreSQL expression for the local day (`YYYY-MM-DD`), hour (0-23) or weekday (0 is Monday) of
 * `event_ts`.
 */
function localTimeSql(
  part: 'day' | 'hour' | 'weekday',
  timeZone: string | undefined,
  sinceIso: string,
): string {
  const steps = listUtcOffsetSteps(timeZone, sinceIso);
  const utcSql = "event_ts AT TIME ZONE 'UTC'";
  const localSql =
    steps.length === 0
      ? utcSql
      : `(${utcSql}) + (${utcOffsetCaseSql(
          steps,
          (iso) => `'${iso}'::timestamptz`,
          (minutes) => String(minutes),
        )}) * INTERVAL '1 minute'`;
  if (part === 'day') return `TO_CHAR(${localSql}, 'YYYY-MM-DD')`;
  return part === 'hour'
    ? `EXTRACT(HOUR FROM ${localSql})::int`
    : `(EXTRACT(ISODOW FROM ${localSql})::int - 1)`;
}

const POSTGRES_SERIES: SeriesDialect = {
  placeholder: (index, type) => (type === 'timestamp' ? `$${index}::timestamptz` : `$${index}`),
  localTime: (part, timeZone, sinceIso) => localTimeSql(part, timeZone, sinceIso),
  hoursSince: (startSeconds) =>
    `FLOOR((EXTRACT(EPOCH FROM event_ts) - ${startSeconds}) / 3600)::int`,
  excludeModelChecks: EXCLUDE_MODEL_CHECKS_SQL,
  protectedRequest: PROTECTED_REQUEST_SQL,
  percentile: (column, pct) => `PERCENTILE_DISC(${pct / 100}) WITHIN GROUP (ORDER BY ${column})`,
  contains: (col, needle) => `POSITION(${needle} IN ${col}) > 0`,
  providerClause: (provider, addParam) =>
    `LOWER(COALESCE(provider, '')) = ${addParam(provider.trim().toLowerCase())}`,
  localDayForColumn: (columnSql, timeZone, sinceIso) =>
    POSTGRES_DEEP_DIVE_DIALECT.localDay(columnSql, timeZone, sinceIso),
  boolFalse: (col) => `COALESCE(${col}, FALSE) = FALSE`,
  hoursBetween: (startCol, endCol) =>
    `EXTRACT(EPOCH FROM (${endCol} - ${startCol}))::double precision / 3600.0`,
};

function mapOpsRow(r: PgRow): OpsSettings {
  return {
    modelArmorMode: String(r.model_armor_mode) as OpsSettings['modelArmorMode'],
    modelArmorTemplateId: String(r.model_armor_template_id),
    modelArmorToolResultPiAction: toModelArmorToolResultPiAction(
      r.model_armor_tool_result_pi_action,
    ),
    failClosedOnRedisError: toBool(r.fail_closed_on_redis_error),
    slackWebhookUrl: toNullStr(r.slack_webhook_url),
    teamsWebhookUrl: toNullStr(r.teams_webhook_url),
    alertEmailRecipients: parseJson<string[]>(r.alert_email_recipients_json, []),
    defaultResetTimezone: String(r.default_reset_timezone ?? 'UTC'),
    gatewayPublicHost: String(r.gateway_public_host),
    controlPlaneHost: String(r.control_plane_host),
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
      String(r.deployment_profile ?? 'enterprise') === 'government_citizen'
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
    pendingBillingCycleEffectiveAt: toNullIso(r.pending_billing_cycle_effective_at),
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
    updatedAt: toIso(r.updated_at),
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

function mapOnboardingRow(r: PgRow): OnboardingState {
  return {
    completed: toBool(r.completed),
    currentStep: Math.min(4, Math.max(1, toNum(r.current_step, 1))),
    stepsCompleted: parseJson<Record<string, boolean>>(r.steps_completed_json, {}),
    completedBy: toNullStr(r.completed_by),
    completedAt: toNullIso(r.completed_at),
    updatedAt: toIso(r.updated_at),
  };
}

function toIdpLiveTestStatus(raw: unknown): IdpLiveTestStatus | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  if (s === 'passed' || s === 'warning' || s === 'failed') {
    return s;
  }
  return null;
}

function toAccountLinkingPolicy(raw: unknown): AccountLinkingPolicy {
  return String(raw ?? '') === 'strict_per_source' ? 'strict_per_source' : 'verified_email';
}

function toMultiIdpConflictPolicy(raw: unknown): MultiIdpConflictPolicy {
  const s = String(raw ?? '');
  if (s === 'highest_privilege' || s === 'manual_review') {
    return s;
  }
  return 'source_priority';
}

function toCrossSourceOffboardPolicy(raw: unknown): CrossSourceOffboardPolicy {
  return String(raw ?? '') === 'all_sources_absent'
    ? 'all_sources_absent'
    : 'primary_authoritative';
}

function toUserIdentityLinkStatus(raw: unknown): UserIdentityLinkStatus {
  const s = String(raw ?? '');
  if (s === 'unlinked' || s === 'disabled_in_idp') {
    return s;
  }
  return 'active';
}

function toIdpRoleManagementMode(raw: unknown): IdpRoleManagementMode {
  return String(raw ?? '') === 'idp_group_mapped' ? 'idp_group_mapped' : 'platform_managed';
}

function normalizeAllowedDomains(domains?: string[] | null): string[] {
  if (!Array.isArray(domains)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    if (raw === null || raw === undefined) continue;
    const clean = String(raw).trim().toLowerCase().replace(/^@+/, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function mapIdpConfigRow(r: PgRow): IdpConfig {
  const rawPolicy = String(r.unmapped_user_policy ?? 'deny');
  const unmappedUserPolicy: UnmappedUserPolicy =
    rawPolicy === 'jit_default_team' ? 'jit_default_team' : 'deny';
  const retired = toBool(r.bootstrap_admin_retired);
  const samlCert = toNullStr(r.saml_cert_pem);
  return {
    activeProvider: String(r.active_provider) as IdpProvider,
    entraTenantId: String(r.entra_tenant_id),
    entraClientId: String(r.entra_client_id),
    entraIssuerUrl: String(r.entra_issuer_url),
    gcpClientId: String(r.gcp_client_id),
    gcpDomain: String(r.gcp_domain),
    gcpCustomerId: String(r.gcp_customer_id ?? ''),
    oidcIssuerUrl: String(r.oidc_issuer_url ?? ''),
    oidcClientId: String(r.oidc_client_id ?? ''),
    oidcGroupsClaim: String(r.oidc_groups_claim ?? 'groups') || 'groups',
    oidcScopes:
      r.oidc_scopes === undefined || r.oidc_scopes === null
        ? ''
        : String(r.oidc_scopes),
    oidcAcrValues: String(r.oidc_acr_values ?? ''),
    oidcCitizenIdClaim: String(r.oidc_citizen_id_claim ?? ''),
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
    lastSyncAt: toNullIso(r.last_sync_at),
    lastVerifiedSsoAt: toNullIso(r.last_verified_sso_at),
    lastVerifiedAdminSsoAt: toNullIso(r.last_verified_admin_sso_at),
    lastVerifiedAdminSsoEmail: toNullStr(r.last_verified_admin_sso_email),
    lastSyncMode: toNullStr(r.last_sync_mode),
    lastSyncGroupsDiscovered:
      r.last_sync_groups_discovered === null || r.last_sync_groups_discovered === undefined
        ? null
        : Math.round(toNum(r.last_sync_groups_discovered)),
    lastOffboardSkippedReason: toNullStr(r.last_offboard_skipped_reason),
    lastSyncFailedAt: toNullIso(r.last_sync_failed_at),
    lastSyncError: toNullStr(r.last_sync_error),
    lastLiveTestAt: toNullIso(r.last_live_test_at),
    lastLiveTestStatus: toIdpLiveTestStatus(r.last_live_test_status),
    lastLiveTestSummary: toNullStr(r.last_live_test_summary),
    accountLinkingPolicy: toAccountLinkingPolicy(r.account_linking_policy),
    multiIdpConflictPolicy: toMultiIdpConflictPolicy(r.multi_idp_conflict_policy),
    crossSourceOffboardPolicy: toCrossSourceOffboardPolicy(r.cross_source_offboard_policy),
    autoOffboardEnabled: toBool(r.auto_offboard_enabled),
    updatedAt: toIso(r.updated_at),
  };
}

function mapIdpSourceRow(r: PgRow): IdpSourceConfig {
  const rawPolicy = String(r.unmapped_user_policy ?? 'deny');
  const unmappedUserPolicy: UnmappedUserPolicy =
    rawPolicy === 'jit_default_team' ? 'jit_default_team' : 'deny';
  const samlCert = toNullStr(r.saml_certificate_pem);
  return {
    sourceId: String(r.source_id),
    name: String(r.name),
    provider: String(r.provider) as IdpProvider,
    enabled: toBool(r.enabled),
    isPrimary: toBool(r.is_primary),
    priority: Math.round(toNum(r.priority, 100)),
    allowedDomains: normalizeAllowedDomains(parseJson<string[]>(r.allowed_domains_json, [])),
    entraTenantId: String(r.entra_tenant_id ?? ''),
    entraClientId: String(r.entra_client_id ?? ''),
    entraIssuerUrl: String(r.entra_issuer_url ?? ''),
    gcpClientId: String(r.gcp_client_id ?? ''),
    gcpDomain: String(r.gcp_domain ?? ''),
    gcpCustomerId: String(r.gcp_customer_id ?? ''),
    oidcIssuerUrl: String(r.oidc_issuer_url ?? ''),
    oidcClientId: String(r.oidc_client_id ?? ''),
    oidcGroupsClaim: String(r.oidc_groups_claim ?? 'groups') || 'groups',
    oidcScopes: String(r.oidc_scopes ?? ''),
    oidcAcrValues: String(r.oidc_acr_values ?? ''),
    oidcCitizenIdClaim: String(r.oidc_citizen_id_claim ?? ''),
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
    lastVerifiedSsoAt: toNullIso(r.last_verified_sso_at),
    lastVerifiedAdminSsoAt: toNullIso(r.last_verified_admin_sso_at),
    lastVerifiedAdminSsoEmail: toNullStr(r.last_verified_admin_sso_email),
    lastLiveTestAt: toNullIso(r.last_live_test_at),
    lastLiveTestStatus: toIdpLiveTestStatus(r.last_live_test_status),
    lastLiveTestSummary: toNullStr(r.last_live_test_summary),
    lastSyncAt: toNullIso(r.last_sync_at),
    lastSyncMode: toNullStr(r.last_sync_mode),
    lastSyncGroupsDiscovered:
      r.last_sync_groups_discovered === null || r.last_sync_groups_discovered === undefined
        ? null
        : Math.round(toNum(r.last_sync_groups_discovered)),
    lastOffboardSkippedReason: toNullStr(r.last_offboard_skipped_reason),
    lastSyncFailedAt: toNullIso(r.last_sync_failed_at),
    lastSyncError: toNullStr(r.last_sync_error),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapMappingRow(r: PgRow): IdpGroupMapping {
  return {
    mappingId: String(r.mapping_id),
    sourceId: toNullStr(r.source_id),
    idpProvider: String(r.idp_provider) as IdpProvider,
    idpGroupId: String(r.idp_group_id),
    idpGroupName: String(r.idp_group_name ?? ''),
    orgId: String(r.org_id),
    buId: String(r.bu_id),
    buName: r.bu_name ? String(r.bu_name) : undefined,
    teamId: String(r.team_id),
    teamName: r.team_name ? String(r.team_name) : undefined,
    assignedRole: String(r.assigned_role) as UserRole,
    priority: toNum(r.priority, 100),
    createdAt: r.created_at ? toIso(r.created_at) : undefined,
  };
}

function mapUserIdentityRow(r: PgRow): UserIdentityLink {
  const rawGroups = parseJson<unknown[]>(r.last_groups_json, []);
  const lastGroups = Array.isArray(rawGroups)
    ? Array.from(
        new Set(
          rawGroups
            .filter((g) => g !== null && g !== undefined)
            .map((g) => String(g).trim())
            .filter(Boolean),
        ),
      )
    : [];
  return {
    identityId: String(r.identity_id),
    userId: String(r.user_id),
    sourceId: toNullStr(r.source_id),
    sourceName: r.source_name !== undefined ? toNullStr(r.source_name) : null,
    idpProvider: String(r.idp_provider) as IdpProvider,
    idpSubject: String(r.idp_subject),
    externalEmail: String(r.external_email),
    emailVerified: toBool(r.email_verified),
    isAuthoritative: toBool(r.is_authoritative),
    status: toUserIdentityLinkStatus(r.status),
    lastGroups,
    lastSeenAt: toIso(r.last_seen_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapIssuedKeyRow(r: PgRow): IssuedKey {
  return {
    keyId: String(r.key_id),
    userId: String(r.user_id),
    userEmail: r.user_email ? String(r.user_email) : undefined,
    keyPrefix: String(r.key_prefix ?? 'sk-agy-****'),
    litellmKeyHash: String(r.litellm_key_hash),
    keyAlias: String(r.key_alias),
    authPhase: toBool(r.is_eval_runner) ? 'eval_runner' : (String(r.auth_phase) as AuthPhase),
    expiresAt: toIso(r.expires_at),
    revokedAt: toNullIso(r.revoked_at),
    revokedReason: toNullStr(r.revoked_reason),
    createdAt: toIso(r.created_at),
  };
}

function toFinOpsWorkflowType(raw: unknown): FinOpsWorkflowType | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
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

function mapFinOpsRow(r: PgRow): FinOpsEvent {
  return {
    eventId: String(r.event_id),
    requestId: String(r.request_id),
    traceId: String(r.trace_id),
    eventTs: toIso(r.event_ts),
    orgId: String(r.org_id),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    userId: String(r.user_id),
    userEmail: String(r.user_email),
    clientSurface: String(r.client_surface),
    requestedModel: String(r.requested_model),
    servedModel: String(r.served_model),
    provider: String(r.provider) as ModelProvider,
    budgetAction: String(r.budget_action) as BudgetDecision,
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

function mapToolUsageRow(r: PgRow): ToolUsageEvent {
  return {
    eventId: String(r.event_id),
    eventTs: toIso(r.event_ts),
    telemetrySource: String(r.telemetry_source ?? 'gateway_wire') as ToolTelemetrySource,
    eventKind: String(r.event_kind ?? 'tool_execution') as ToolEventKind,
    requestId: toNullStr(r.request_id),
    traceId: toNullStr(r.trace_id),
    conversationId: toNullStr(r.conversation_id),
    trajectoryId: toNullStr(r.trajectory_id),
    executionId: toNullStr(r.execution_id),
    toolCallId: toNullStr(r.tool_call_id),
    orgId: String(r.org_id),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    userId: String(r.user_id),
    userEmail: String(r.user_email),
    clientSurface: String(r.client_surface ?? 'antigravity'),
    clientVersion: toNullStr(r.client_version),
    authMethod: toNullStr(r.auth_method),
    servedModel: toNullStr(r.served_model),
    toolName: String(r.tool_name ?? 'unknown_tool'),
    toolCategory: normalizeToolCategory(String(r.tool_category ?? '')),
    mcpServer: toNullStr(r.mcp_server),
    stepType: toNullStr(r.step_type),
    status: String(r.status ?? 'DONE') as ToolExecutionStatus,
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

function mapSocRow(r: PgRow): SocAuditEvent {
  return {
    auditId: String(r.audit_id),
    requestId: String(r.request_id),
    traceId: String(r.trace_id),
    eventTs: toIso(r.event_ts),
    userEmail: String(r.user_email),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    servedModel: String(r.served_model),
    modelArmorVerdict: String(r.model_armor_verdict) as ModelArmorVerdict,
    detectedFindings: parseJson<string[]>(r.detected_findings_json, []),
    redactedPromptJson: String(r.redacted_prompt_json),
    redactedResponseText: String(r.redacted_response_text),
    clientIpHash: toNullStr(r.client_ip_hash),
    isTest: toBool(r.is_test),
    isEval: toBool(r.is_eval),
    testActorEmail: toNullStr(r.test_actor_email),
  };
}

function mapSpanRow(r: PgRow): TraceSpan {
  return {
    spanId: String(r.span_id),
    traceId: String(r.trace_id),
    parentSpanId: toNullStr(r.parent_span_id),
    name: String(r.name),
    service: String(r.service),
    startOffsetMs: toNum(r.start_offset_ms),
    durationMs: toNum(r.duration_ms),
    status: String(r.status) as TraceSpan['status'],
    attributes: parseJson<Record<string, string | number | boolean>>(r.attributes_json, {}),
  };
}

function mapAlertRow(r: PgRow): BudgetAlertEvent {
  return {
    alertId: String(r.alert_id),
    eventTs: toIso(r.event_ts),
    scopeType: String(r.scope_type) as EnforcementScope,
    scopeId: String(r.scope_id),
    scopeName: String(r.scope_name),
    thresholdPct: toNum(r.threshold_pct),
    actualPct: toNum(r.actual_pct),
    spendUsd: toNum(r.spend_usd),
    effectiveLimitUsd: toNum(r.effective_limit_usd),
    requestedModel: String(r.requested_model),
    actionTaken: String(r.action_taken) as BudgetAlertEvent['actionTaken'],
    userEmail: toNullStr(r.user_email),
    acknowledged: toBool(r.acknowledged),
    digestSentAt: toNullIso(r.digest_sent_at),
  };
}

function mapEnrolledDeviceRecordRow(r: PgRow): EnrolledDeviceRecord {
  return {
    deviceId: String(r.device_id),
    userId: String(r.user_id),
    userEmail: String(r.user_email ?? ''),
    ...(r.user_display_name ? { userDisplayName: String(r.user_display_name) } : {}),
    ...(r.bu_id ? { buId: String(r.bu_id) } : {}),
    ...(r.team_id ? { teamId: String(r.team_id) } : {}),
    deviceName: String(r.device_name),
    os: String(r.os),
    arch: String(r.arch),
    clientVersion: String(r.client_version ?? ''),
    publicJwkJson:
      typeof r.public_jwk_json === 'string'
        ? r.public_jwk_json
        : JSON.stringify(r.public_jwk_json ?? {}),
    jwkThumbprint: String(r.jwk_thumbprint),
    refreshTokenHash: String(r.refresh_token_hash),
    prevRefreshTokenHash: toNullStr(r.prev_refresh_token_hash),
    prevRefreshRotatedAt: toNullIso(r.prev_refresh_rotated_at),
    consumedRefreshTokenHashes: parseConsumedRefreshTokenHashes(r.consumed_refresh_hashes_json),
    refreshFamilyId: String(r.refresh_family_id),
    refreshExpiresAt: toIso(r.refresh_expires_at),
    status: (String(r.status ?? 'active') === 'revoked'
      ? 'revoked'
      : 'active') as EnrolledDeviceStatus,
    createdAt: toIso(r.created_at),
    lastSeenAt: toIso(r.last_seen_at),
    revokedAt: toNullIso(r.revoked_at),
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

function mapBrokerEnrollmentRow(r: PgRow): BrokerEnrollmentRecord {
  return {
    enrollmentId: String(r.enrollment_id),
    userCode: toNullStr(r.user_code),
    deviceName: String(r.device_name ?? ''),
    os: String(r.os ?? ''),
    arch: String(r.arch ?? ''),
    clientVersion: String(r.client_version ?? ''),
    publicJwkJson:
      typeof r.public_jwk_json === 'string'
        ? r.public_jwk_json
        : JSON.stringify(r.public_jwk_json ?? {}),
    jwkThumbprint: String(r.jwk_thumbprint ?? ''),
    codeChallenge: String(r.code_challenge ?? ''),
    status: String(r.status ?? 'pending') as BrokerEnrollmentStatus,
    approvedUserId: toNullStr(r.approved_user_id),
    exchangeCode: toNullStr(r.exchange_code),
    bootstrapCodeHash: toNullStr(r.bootstrap_code_hash),
    bootstrapTeamId: toNullStr(r.bootstrap_team_id),
    requestIpPrefix: toNullStr(r.request_ip_prefix),
    expiresAt: toIso(r.expires_at),
    consumedAt: toNullIso(r.consumed_at),
    createdAt: toIso(r.created_at),
  };
}

function mapPartnerConfigRow(r: PgRow): PartnerFederationConfig {
  return {
    partnerId: String(r.partner_id),
    name: String(r.name),
    enabled: toBool(r.enabled),
    issuer: String(r.issuer),
    audience: String(r.audience),
    verificationMethod: String(r.verification_method) as PartnerVerificationMethod,
    jwksUrl: toNullStr(r.jwks_url),
    publicKeyPem: toNullStr(r.public_key_pem),
    secretEnvVar: toNullStr(r.secret_env_var),
    citizenIdClaim: String(r.citizen_id_claim ?? 'pid'),
    emailDomainFallback: String(r.email_domain_fallback ?? 'citizen.gov.local'),
    defaultTeamId: toNullStr(r.default_team_id),
    allowedTeamIds: parseJson<string[]>(r.allowed_team_ids_json, []),
    allowAutoProvision: toBool(r.allow_auto_provision),
    defaultMonthlyUsdLimit: toNum(r.default_monthly_usd_limit, 10),
    defaultDailyUsdLimit: toNum(r.default_daily_usd_limit, 2),
    maxParallelRequests: Math.round(toNum(r.max_parallel_requests, 2)),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapPartnerSsoCodeRow(r: PgRow): PartnerSsoCodeRecord {
  return {
    codeHash: String(r.code_hash),
    userId: String(r.user_id),
    enrollmentId: toNullStr(r.enrollment_id),
    expiresAt: toIso(r.expires_at),
    consumedAt: toNullIso(r.consumed_at),
    createdAt: toIso(r.created_at),
  };
}

function toSocTriageStatus(raw: unknown): SocTriageStatus {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'investigating' || s === 'resolved' || s === 'false_positive') return s;
  return 'open';
}

function mapSocTriageRow(r: PgRow): SocCaseTriage {
  return {
    auditId: String(r.audit_id),
    triageStatus: toSocTriageStatus(r.triage_status),
    assigneeEmail: toNullStr(r.assignee_email),
    resolutionNote: toNullStr(r.resolution_note),
    ticketUrl: toNullStr(r.ticket_url),
    updatedBy: String(r.updated_by),
    updatedAt: toIso(r.updated_at),
  };
}

function toFinOpsAnomalyType(raw: unknown): FinOpsAnomalyType {
  return String(raw ?? '') === 'hourly_runaway' ? 'hourly_runaway' : 'daily_spike';
}

function toFinOpsAnomalySeverity(raw: unknown): FinOpsAnomalySeverity {
  return String(raw ?? '') === 'critical' ? 'critical' : 'warning';
}

function toFinOpsAnomalyStatus(raw: unknown): FinOpsAnomalyStatus {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'acked' || s === 'resolved' || s === 'false_positive') return s;
  return 'open';
}

function mapFinOpsAnomalyRow(r: PgRow): FinOpsAnomaly {
  return {
    anomalyId: String(r.anomaly_id),
    scopeType: String(r.scope_type) as ScopeType,
    scopeId: String(r.scope_id),
    scopeName: String(r.scope_name),
    anomalyType: toFinOpsAnomalyType(r.anomaly_type),
    severity: toFinOpsAnomalySeverity(r.severity),
    observedUsd: toNum(r.observed_usd),
    baselineUsd: toNum(r.baseline_usd),
    zScore: toNum(r.z_score),
    status: toFinOpsAnomalyStatus(r.status),
    detailJson: toNullStr(r.detail_json),
    detectedAt: toIso(r.detected_at),
    updatedBy: toNullStr(r.updated_by),
    updatedAt: toIso(r.updated_at),
  };
}

function mapServiceAccountRow(r: PgRow): ServiceAccount {
  const rawCidrs = parseJson<unknown>(r.allowed_cidrs_json, []);
  const allowedCidrs = Array.isArray(rawCidrs)
    ? Array.from(
        new Set(
          rawCidrs
            .filter((v) => v !== null && v !== undefined)
            .map((v) => String(v).trim())
            .filter(Boolean),
        ),
      )
    : [];
  const allowedModelIds = r.allowed_model_ids_json
    ? normalizeStringList(parseJson<string[] | null>(r.allowed_model_ids_json, null))
    : null;
  return {
    saId: String(r.sa_id),
    name: String(r.name),
    description: toNullStr(r.description),
    ownerUserId: toNullStr(r.owner_user_id),
    orgId: String(r.org_id),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    wifIssuer: String(r.wif_issuer),
    wifSubjectPattern: String(r.wif_subject_pattern),
    wifAudience: toNullStr(r.wif_audience),
    allowedCidrs,
    allowedModelIds,
    monthlyUsdLimit: toNum(r.monthly_usd_limit),
    status: (String(r.status ?? 'active') === 'revoked' ? 'revoked' : 'active') as ServiceAccountStatus,
    expiresAt: toNullIso(r.expires_at),
    lastUsedAt: toNullIso(r.last_used_at),
    revokedBefore: toNullStr(r.revoked_before),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapModelPricingHistoryRow(r: PgRow): ModelPricingHistoryEntry {
  return {
    pricingId: String(r.pricing_id),
    modelId: String(r.model_id),
    effectiveFrom: toIso(r.effective_from),
    inputUsdPer1m: toNum(r.input_usd_per_1m),
    outputUsdPer1m: toNum(r.output_usd_per_1m),
    cachedInputUsdPer1m: toNum(r.cached_input_usd_per_1m),
    thinkingOutputUsdPer1m: toNum(r.thinking_output_usd_per_1m),
    contractedDiscountPct: toNum(r.contracted_discount_pct, 0),
    pricingCategory: String(r.pricing_category ?? 'Standard') || 'Standard',
    note: toNullStr(r.note),
    createdBy: toNullStr(r.created_by),
    createdAt: toIso(r.created_at),
  };
}

function toCommitmentType(raw: unknown): CommitmentType {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'provisioned_throughput_gsu' || s === 'enterprise_commit') return s;
  return 'gcp_cud';
}

function mapCommitmentPoolRow(r: PgRow): CommitmentPool {
  return {
    commitmentId: String(r.commitment_id),
    name: String(r.name),
    provider: String(r.provider),
    modelFamily: toNullStr(r.model_family),
    commitmentType: toCommitmentType(r.commitment_type),
    monthlyCommitmentUsd: toNum(r.monthly_commitment_usd),
    discountPct: toNum(r.discount_pct, 0),
    effectiveFrom: toIso(r.effective_from),
    effectiveTo: toNullIso(r.effective_to),
    status: (String(r.status ?? 'active') === 'expired'
      ? 'expired'
      : 'active') as CommitmentPoolStatus,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

function mapBillingPeriodClosureRow(r: PgRow): BillingPeriodClosure {
  const fx = toNum(r.frozen_fx_rate, 1);
  return {
    billingMonth: String(r.billing_month),
    status: (String(r.status ?? 'open') === 'locked'
      ? 'locked'
      : 'open') as BillingPeriodClosureStatus,
    frozenCurrency: toDisplayCurrency(r.frozen_currency),
    frozenFxRate: fx > 0 ? fx : 1,
    totalSpendUsd: toNum(r.total_spend_usd),
    totalBudgetUsd: toNum(r.total_budget_usd),
    disputeNotes: toNullStr(r.dispute_notes),
    exportSha256: toNullStr(r.export_sha256),
    lockedBy: toNullStr(r.locked_by),
    lockedAt: toNullIso(r.locked_at),
    snapshot: parseBillingPeriodClosureSnapshot(r.snapshot_json),
    updatedAt: toIso(r.updated_at),
  };
}

function mapAdminApiTokenRow(r: PgRow): AdminApiToken {
  const rawScopes = parseJson<unknown>(r.scopes_json, []);
  const scopes = Array.isArray(rawScopes)
    ? Array.from(
        new Set(
          rawScopes
            .filter((v) => v !== null && v !== undefined)
            .map((v) => String(v).trim())
            .filter(Boolean),
        ),
      )
    : [];
  return {
    tokenId: String(r.token_id),
    name: String(r.name),
    tokenPrefix: String(r.token_prefix),
    role: String(r.role) as UserRole,
    buId: toNullStr(r.bu_id),
    teamId: toNullStr(r.team_id),
    scopes,
    ownerUserId: toNullStr(r.owner_user_id),
    ownerEmail: toNullStr(r.owner_email),
    ownerDisplayName: toNullStr(r.owner_display_name),
    expiresAt: toNullIso(r.expires_at),
    lastUsedAt: toNullIso(r.last_used_at),
    status: (String(r.status ?? 'active') === 'revoked'
      ? 'revoked'
      : 'active') as AdminApiTokenStatus,
    createdAt: toIso(r.created_at),
  };
}

function toAccessReviewStatus(raw: unknown): AccessReviewCampaignStatus {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'in_progress' || s === 'completed' || s === 'canceled') return s;
  return 'open';
}

function toAccessReviewScopeType(raw: unknown): AccessReviewScopeType {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'bu' || s === 'team') return s;
  return 'org';
}

function toAccessReviewDecision(raw: unknown): AccessReviewItemDecision {
  const s = raw === null || raw === undefined ? '' : String(raw);
  if (s === 'certify' || s === 'revoke' || s === 'downgrade') return s;
  return 'pending';
}

function mapAccessReviewCampaignRow(r: PgRow): AccessReviewCampaign {
  return {
    reviewId: String(r.review_id),
    name: String(r.name),
    quarterLabel: String(r.quarter_label),
    scopeType: toAccessReviewScopeType(r.scope_type),
    scopeId: String(r.scope_id),
    status: toAccessReviewStatus(r.status),
    dueDate: toNullIso(r.due_date),
    createdBy: String(r.created_by),
    createdAt: toIso(r.created_at),
    completedAt: toNullIso(r.completed_at),
    updatedAt: toIso(r.updated_at),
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

function mapAccessReviewItemRow(r: PgRow): AccessReviewItem {
  return {
    itemId: String(r.item_id),
    reviewId: String(r.review_id),
    userId: String(r.user_id),
    userEmail: String(r.user_email),
    displayName: String(r.display_name),
    buId: String(r.bu_id),
    teamId: String(r.team_id),
    currentRole: String(r.user_role) as UserRole,
    currentStatus: String(r.current_status) as UserStatus,
    activeKeyCount: Math.round(toNum(r.active_key_count, 0)),
    activeDeviceCount: Math.round(toNum(r.active_device_count, 0)),
    decision: toAccessReviewDecision(r.decision),
    newRole: toNullStr(r.new_role) as UserRole | null,
    reviewerEmail: toNullStr(r.reviewer_email),
    decisionNote: toNullStr(r.decision_note),
    decidedAt: toNullIso(r.decided_at),
    createdAt: toIso(r.created_at),
  };
}

function toEvalSourceMode(raw: unknown): EvalSourceMode {
  const s = String(raw ?? '');
  if (s === 'logs_soc' || s === 'logs_telemetry' || s === 'scratch') return s;
  return 'scratch';
}

function toEvalExecutionMode(raw: unknown): EvalExecutionMode {
  return String(raw ?? '') === 'single_shot' ? 'single_shot' : 'agent_workspace';
}

function toEvalJudgeMode(raw: unknown): EvalJudgeMode {
  return String(raw ?? '') === 'deterministic_only' ? 'deterministic_only' : 'expert_blind';
}

function toEvalRunStatus(raw: unknown): EvalRunStatus {
  const s = String(raw ?? '');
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
  const s = String(raw ?? '');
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

function mapEvalSuiteRow(r: PgRow): EvalSuite {
  return {
    suiteId: String(r.suite_id),
    name: String(r.name),
    description: String(r.description ?? ''),
    sourceMode: toEvalSourceMode(r.source_mode),
    containsSocPrompt: toBool(r.contains_soc_prompt),
    sourceBuId: toNullStr(r.source_bu_id),
    expiresAt: toNullIso(r.expires_at),
    createdBy: String(r.created_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    archivedAt: toNullIso(r.archived_at),
    ...(r.case_count !== undefined && r.case_count !== null
      ? { caseCount: Math.round(toNum(r.case_count, 0)) }
      : {}),
  };
}

function mapEvalCaseRow(r: PgRow): EvalCase {
  const schemaCols =
    r.schema_columns_json === null || r.schema_columns_json === undefined
      ? undefined
      : parseJson<string[] | undefined>(r.schema_columns_json, undefined);
  return {
    caseId: String(r.case_id),
    suiteId: String(r.suite_id),
    title: String(r.title),
    category: String(r.category ?? 'custom'),
    language: String(r.language ?? 'typescript'),
    executionMode: toEvalExecutionMode(r.execution_mode),
    promptText: String(r.prompt_text),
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

function mapEvalRunRow(r: PgRow): EvalRun {
  const targetModels = parseJson<string[]>(r.target_models_json, []);
  return {
    runId: String(r.run_id),
    suiteId: String(r.suite_id),
    ...(r.suite_name !== undefined && r.suite_name !== null
      ? { suiteName: String(r.suite_name) }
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
    createdBy: String(r.created_by),
    buId: toNullStr(r.bu_id),
    createdAt: toIso(r.created_at),
    finishedAt: toNullIso(r.finished_at),
  };
}

function mapEvalTrialRow(r: PgRow): EvalTrial {
  const hallucinations = parseJson<HallucinationEvidence[]>(r.hallucinations_json, []);
  return {
    trialId: String(r.trial_id),
    runId: String(r.run_id),
    caseId: String(r.case_id),
    modelId: String(r.model_id),
    effort: toEvalEffort(r.effort),
    attempt: Math.max(1, Math.round(toNum(r.attempt, 1))),
    status: toEvalTrialStatus(r.status),
    claimedBy: toNullStr(r.claimed_by),
    heartbeatAt: toNullIso(r.heartbeat_at),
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

function mapEvalTrialTurnRow(r: PgRow): EvalTrialTurn {
  return {
    turnId: String(r.turn_id),
    trialId: String(r.trial_id),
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

export interface PgPoolOptions {
  sslRequire?: boolean;
  /** Optional inline PEM Server CA certificate (or path via `PGSSLROOTCERT` / `PG_CA_CERT`). */
  sslCaCert?: string;
  /** Optional libpq SSL mode override (e.g. `disable`, `require`, `verify-ca`, `verify-full`). */
  sslMode?: string;
}

function resolvePgSslCaCert(options?: boolean | PgPoolOptions): string {
  const normalizePem = (raw: string): string =>
    raw.trim().replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');

  const explicit = typeof options === 'object' ? options?.sslCaCert?.trim() : '';
  if (explicit) {
    return normalizePem(explicit);
  }
  const inlineEnv = process.env.PG_CA_CERT?.trim();
  if (inlineEnv) {
    return normalizePem(inlineEnv);
  }
  const rootCertEnv = process.env.PGSSLROOTCERT?.trim();
  if (rootCertEnv) {
    if (rootCertEnv.includes('BEGIN CERTIFICATE')) {
      return normalizePem(rootCertEnv);
    }
    if (fs.existsSync(rootCertEnv)) {
      return fs.readFileSync(rootCertEnv, 'utf8').trim();
    }
  }
  return '';
}

let pgSslRequireWithoutCaWarned = false;

export function buildPgPoolConfig(
  databaseUrl: string,
  options?: boolean | PgPoolOptions,
): PoolConfig {
  const sslRequireOpt = typeof options === 'boolean' ? options : options?.sslRequire;
  const sslModeOpt =
    typeof options === 'object' ? (options?.sslMode?.trim().toLowerCase() ?? '') : '';
  const caCert = resolvePgSslCaCert(options);
  let connectionString = databaseUrl;
  let explicitUrlSslMode = '';

  const envSslMode = process.env.PGSSLMODE?.trim().toLowerCase() ?? '';
  const shouldStripSslMode = (mode: string): boolean => {
    if (!mode || sslRequireOpt === false) return false;
    return (
      mode === 'verify-full' ||
      mode === 'verify-ca' ||
      mode === 'require' ||
      Boolean(caCert) ||
      sslRequireOpt === true
    );
  };

  try {
    const parsed = new URL(databaseUrl);
    explicitUrlSslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase() ?? '';
    if (shouldStripSslMode(explicitUrlSslMode)) {
      // Strip `sslmode` from the connection string because `pg` v8 (`pg-connection-string`)
      // merges parsed connectionString params AFTER config options and overwrites `ssl` with `{}`
      // (verify-full), which conflicts with explicit CA or Private IP SSL configuration.
      parsed.searchParams.delete('sslmode');
      connectionString = parsed.toString();
    }
  } catch {
    const match = databaseUrl.match(/[?&]sslmode=([^&]+)/i);
    if (match) {
      explicitUrlSslMode = decodeURIComponent(match[1]).trim().toLowerCase();
      if (shouldStripSslMode(explicitUrlSslMode)) {
        connectionString = databaseUrl
          .replace(/([?&])sslmode=[^&]*(&?)/i, (_m, prefix: string, trailing: string) =>
            prefix === '?' ? (trailing ? '?' : '') : trailing ? '&' : '',
          )
          .replace(/\?$/, '');
      }
    }
  }

  const effectiveMode = explicitUrlSslMode || sslModeOpt || envSslMode;
  let sslConfig: PoolConfig['ssl'];
  if (sslRequireOpt !== false) {
    if (effectiveMode === 'verify-full') {
      // Never downgrade verify-full even when sslRequire: true and PG_CA_CERT is unset.
      sslConfig = caCert
        ? { ca: caCert, rejectUnauthorized: true }
        : { rejectUnauthorized: true };
    } else if (effectiveMode === 'verify-ca') {
      // Verify server certificate chain against CA, skipping hostname verification (libpq verify-ca).
      sslConfig = caCert
        ? { ca: caCert, rejectUnauthorized: true, checkServerIdentity: () => undefined }
        : { rejectUnauthorized: true, checkServerIdentity: () => undefined };
    } else if (effectiveMode === 'require' || sslRequireOpt === true) {
      if (caCert) {
        sslConfig = { ca: caCert, rejectUnauthorized: true };
      } else {
        // libpq `sslmode=require` without a CA encrypts without validating the server certificate.
        if (process.env.NODE_ENV === 'production' && !pgSslRequireWithoutCaWarned) {
          pgSslRequireWithoutCaWarned = true;
          console.warn(
            '[PgControlPlaneRepository] PostgreSQL TLS is using sslmode=require without PG_CA_CERT/PGSSLROOTCERT (certificate verification disabled). Set PGSSLMODE=verify-ca (or verify-full) and supply PG_CA_CERT for full TLS verification.',
          );
        }
        sslConfig = { rejectUnauthorized: false };
      }
    } else if (caCert && effectiveMode !== 'disable') {
      sslConfig = { ca: caCert, rejectUnauthorized: true };
    }
  }

  return {
    connectionString,
    ...(sslConfig ? { ssl: sslConfig } : {}),
    // Sizing note (#86 / db5): 20 connections per Control Plane instance (5 max instances = 100
    // peak connections). Keep paired with the Gateway's `database_connection_pool_limit` in
    // `gateway/config.yaml` and explicit Cloud SQL `max_connections` in Terraform so combined
    // usage (including rolling-deploy overlap) stays under the database limit.
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
  };
}

export const PG_SCHEMA_META_TABLE = 'agy_schema_meta';
/** Bump whenever post-DDL JS backfills in `init()` change so `CURRENT_SCHEMA_VERSION` invalidates. */
export const PG_SCHEMA_BACKFILL_VERSION = '2027-01-02-wave1-e';
export const DEFAULT_PG_INIT_LOCK_TIMEOUT_MS = 2_000;
export const DEFAULT_PG_INIT_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000];

export function computePgSchemaVersion(ddl: string): string {
  const normalized = ddl.replace(/\s+/g, ' ').trim();
  return `pg-v1-${crypto.createHash('sha256').update(normalized).digest('hex')}`;
}

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Production Cloud SQL PostgreSQL 16 repository backed by `pg` Pool.
 * Fully compatible with `db/schema.sql` and extends it idempotently with
 * Control Plane catalog, Ops settings, split-plane observability, and alert tables.
 */
export class PgControlPlaneRepository implements ControlPlaneRepository {
  public readonly driver = 'postgres' as const;
  private readonly pool: Pool;
  private readonly txClient = new AsyncLocalStorage<PoolClient>();
  private readonly bootstrapLockClient = new AsyncLocalStorage<PoolClient>();

  constructor(databaseUrl: string, options?: boolean | PgPoolOptions) {
    this.pool = new Pool(buildPgPoolConfig(databaseUrl, options));
    // Always handle idle client socket/restart errors so pg.Pool never crashes Node.js
    this.pool.on('error', (err) => {
      console.error(
        '[PgControlPlaneRepository] Unexpected idle PostgreSQL client error:',
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  private async query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: PgRow[]; rowCount: number | null }> {
    const client = this.txClient.getStore();
    if (client) {
      return client.query<PgRow>(text, params);
    }
    return this.pool.query<PgRow>(text, params);
  }

  public async withBootstrapLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.bootstrapLockClient.getStore()) {
      return fn();
    }
    const client = await this.pool.connect();
    let unlockFailed: Error | undefined;
    try {
      await client.query("SELECT pg_advisory_lock(hashtext('agy_control_plane_init'))");
      return await this.bootstrapLockClient.run(client, fn);
    } finally {
      try {
        const unlockRes = await client.query<{ unlocked?: boolean }>(
          "SELECT pg_advisory_unlock(hashtext('agy_control_plane_init')) AS unlocked",
        );
        if (unlockRes.rows[0]?.unlocked !== true) {
          unlockFailed = new Error('pg_advisory_unlock returned false');
        }
      } catch (err) {
        unlockFailed = err instanceof Error ? err : new Error(String(err));
      }
      client.release(unlockFailed);
    }
  }

  public async tryWithAdvisoryLock<T>(
    lockKey: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }> {
    const client = await this.pool.connect();
    let acquired = false;
    let releaseErr: Error | undefined;
    try {
      const res = await client.query<{ locked?: boolean }>(
        'SELECT pg_try_advisory_lock(2147483100, hashtext($1)) AS locked',
        [lockKey],
      );
      acquired = res.rows[0]?.locked === true;
      if (!acquired) {
        return { acquired: false };
      }
      const value = await fn();
      return { acquired: true, value };
    } finally {
      if (acquired) {
        try {
          const unlockRes = await client.query<{ unlocked?: boolean }>(
            'SELECT pg_advisory_unlock(2147483100, hashtext($1)) AS unlocked',
            [lockKey],
          );
          if (unlockRes.rows[0]?.unlocked !== true) {
            releaseErr = new Error(`pg_advisory_unlock returned false for '${lockKey}'`);
          }
        } catch (err) {
          releaseErr = err instanceof Error ? err : new Error(String(err));
        }
      }
      client.release(releaseErr);
    }
  }

  public async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txClient.getStore()) {
      return fn();
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.txClient.run(client, fn);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  public async ping(timeoutMs = 2_000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('PostgreSQL ping timeout')), timeoutMs);
      });
      const res = await Promise.race([
        this.pool.query('SELECT 1 AS ok'),
        timeoutPromise,
      ]);
      return toNum(res.rows[0]?.ok, 0) === 1;
    } catch (err) {
      console.error(
        '[PgControlPlaneRepository] Health ping failed:',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public static buildSchemaDdl(): string {
    return `
      CREATE EXTENSION IF NOT EXISTS "pgcrypto";

      CREATE TABLE IF NOT EXISTS organizations (
        org_id        TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        cost_center   TEXT,
        active        BOOLEAN NOT NULL DEFAULT TRUE,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS business_units (
        bu_id           TEXT PRIMARY KEY,
        org_id          TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
        name            TEXT NOT NULL,
        cost_center     TEXT,
        bu_admin_email  TEXT,
        active          BOOLEAN NOT NULL DEFAULT TRUE,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS teams (
        team_id          TEXT PRIMARY KEY,
        bu_id            TEXT NOT NULL REFERENCES business_units(bu_id) ON DELETE CASCADE,
        org_id           TEXT NOT NULL REFERENCES organizations(org_id) ON DELETE CASCADE,
        name             TEXT NOT NULL,
        manager_email    TEXT NOT NULL,
        litellm_team_id  TEXT UNIQUE,
        active           BOOLEAN NOT NULL DEFAULT TRUE,
        expires_at       TIMESTAMPTZ,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE teams ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
      ALTER TABLE teams ADD COLUMN IF NOT EXISTS moved_from_bu_id TEXT;
      ALTER TABLE teams ADD COLUMN IF NOT EXISTS moved_from_bu_name TEXT;
      ALTER TABLE teams ADD COLUMN IF NOT EXISTS moved_at TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS users (
        user_id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        idp_provider             TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        idp_subject              TEXT NOT NULL,
        email                    TEXT NOT NULL UNIQUE,
        display_name             TEXT,
        password_hash            TEXT,
        mfa_secret_enc           TEXT,
        mfa_enabled              BOOLEAN NOT NULL DEFAULT FALSE,
        mfa_last_used_step       BIGINT,
        mfa_recovery_codes_json  TEXT,
        must_change_password     BOOLEAN NOT NULL DEFAULT FALSE,
        citizen_id_hash          TEXT,
        authoritative_source_id  TEXT,
        identity_conflict        BOOLEAN NOT NULL DEFAULT FALSE,
        identity_conflict_detail TEXT,
        session_version          INTEGER NOT NULL DEFAULT 1,
        org_id                   TEXT NOT NULL REFERENCES organizations(org_id),
        bu_id                    TEXT NOT NULL REFERENCES business_units(bu_id),
        team_id                  TEXT NOT NULL REFERENCES teams(team_id),
        role                     TEXT NOT NULL DEFAULT 'developer',
        status                   TEXT NOT NULL DEFAULT 'active',
        status_source            TEXT NOT NULL DEFAULT 'idp',
        offboarded_at            TIMESTAMPTZ,
        offboarded_reason        TEXT,
        last_idp_sync_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (idp_provider, idp_subject)
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret_enc TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_last_used_step BIGINT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_recovery_codes_json TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS citizen_id_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS status_source TEXT NOT NULL DEFAULT 'idp';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS offboarded_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS offboarded_reason TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS authoritative_source_id TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_conflict BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_conflict_detail TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;

      CREATE TABLE IF NOT EXISTS user_team_memberships (
        membership_id   TEXT PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        org_id          TEXT NOT NULL,
        bu_id           TEXT NOT NULL,
        team_id         TEXT NOT NULL,
        membership_type TEXT NOT NULL CHECK (membership_type IN ('primary', 'secondary')),
        scope_role      TEXT,
        source          TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'idp_group')),
        idp_mapping_id  TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, team_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_user_team_memberships_primary
        ON user_team_memberships (user_id) WHERE membership_type = 'primary';
      CREATE INDEX IF NOT EXISTS idx_pg_user_team_memberships_team
        ON user_team_memberships (team_id);
      CREATE INDEX IF NOT EXISTS idx_pg_user_team_memberships_bu
        ON user_team_memberships (bu_id);

      CREATE TABLE IF NOT EXISTS deleted_bu_labels (
        bu_id       TEXT PRIMARY KEY,
        org_id      TEXT NOT NULL,
        name        TEXT NOT NULL,
        cost_center TEXT NOT NULL,
        deleted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_users_citizen_id_hash
        ON users (citizen_id_hash)
        WHERE citizen_id_hash IS NOT NULL AND citizen_id_hash <> '';
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'users'::regclass
            AND contype = 'c'
            AND (
              pg_get_constraintdef(oid) LIKE '%idp_provider%'
              OR pg_get_constraintdef(oid) LIKE '%role%'
            )
        LOOP
          EXECUTE format('ALTER TABLE users DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
      END $$;
      ALTER TABLE users ADD CONSTRAINT users_idp_provider_check
        CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')) NOT VALID;
      ALTER TABLE users ADD CONSTRAINT users_role_check
        CHECK (role IN ('developer', 'team_manager', 'bu_admin', 'org_admin', 'finops_viewer', 'security_auditor')) NOT VALID;
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conrelid = 'users'::regclass AND conname = 'users_status_check'
        ) THEN
          ALTER TABLE users ADD CONSTRAINT users_status_check
            CHECK (status IN ('active', 'suspended', 'offboarded')) NOT VALID;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conrelid = 'users'::regclass AND conname = 'users_status_source_check'
        ) THEN
          ALTER TABLE users ADD CONSTRAINT users_status_source_check
            CHECK (status_source IN ('idp', 'admin')) NOT VALID;
        END IF;
      END $$;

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
        saml_allow_idp_initiated       BOOLEAN NOT NULL DEFAULT FALSE,
        unmapped_user_policy           TEXT NOT NULL DEFAULT 'deny' CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')),
        role_management_mode           TEXT NOT NULL DEFAULT 'platform_managed' CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')),
        default_team_id                TEXT,
        allow_local_self_registration  BOOLEAN NOT NULL DEFAULT FALSE,
        bootstrap_admin_retired        BOOLEAN NOT NULL DEFAULT FALSE,
        auto_redirect_sso              BOOLEAN NOT NULL DEFAULT FALSE,
        require_admin_mfa              BOOLEAN NOT NULL DEFAULT FALSE,
        sync_interval_minutes          INT NOT NULL DEFAULT 15,
        last_sync_at                   TIMESTAMPTZ,
        last_verified_sso_at           TIMESTAMPTZ,
        last_verified_admin_sso_at     TIMESTAMPTZ,
        last_verified_admin_sso_email  TEXT,
        last_sync_mode                 TEXT,
        last_sync_groups_discovered    INT,
        last_offboard_skipped_reason   TEXT,
        last_sync_failed_at            TIMESTAMPTZ,
        last_sync_error                TEXT,
        last_live_test_at              TIMESTAMPTZ,
        last_live_test_status          TEXT CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')),
        last_live_test_summary         TEXT,
        account_linking_policy         TEXT NOT NULL DEFAULT 'verified_email' CHECK (account_linking_policy IN ('verified_email', 'strict_per_source')),
        multi_idp_conflict_policy      TEXT NOT NULL DEFAULT 'source_priority' CHECK (multi_idp_conflict_policy IN ('source_priority', 'highest_privilege', 'manual_review')),
        cross_source_offboard_policy   TEXT NOT NULL DEFAULT 'primary_authoritative' CHECK (cross_source_offboard_policy IN ('primary_authoritative', 'all_sources_absent')),
        auto_offboard_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at                     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS gcp_customer_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS oidc_issuer_url TEXT NOT NULL DEFAULT '';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS oidc_client_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS oidc_groups_claim TEXT NOT NULL DEFAULT 'groups';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS oidc_scopes TEXT NOT NULL DEFAULT '';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS oidc_acr_values TEXT NOT NULL DEFAULT '';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS oidc_citizen_id_claim TEXT NOT NULL DEFAULT '';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_entity_id TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_sso_url TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_cert_pem TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_metadata_url TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS saml_allow_idp_initiated BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS unmapped_user_policy TEXT NOT NULL DEFAULT 'deny';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS default_team_id TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS allow_local_self_registration BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS bootstrap_admin_retired BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS auto_redirect_sso BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS require_admin_mfa BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_verified_sso_at TIMESTAMPTZ;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_verified_admin_sso_at TIMESTAMPTZ;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_verified_admin_sso_email TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_sync_mode TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_sync_groups_discovered INT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_offboard_skipped_reason TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_sync_failed_at TIMESTAMPTZ;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_sync_error TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_live_test_at TIMESTAMPTZ;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_live_test_status TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS last_live_test_summary TEXT;
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS account_linking_policy TEXT NOT NULL DEFAULT 'verified_email';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS multi_idp_conflict_policy TEXT NOT NULL DEFAULT 'source_priority';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS cross_source_offboard_policy TEXT NOT NULL DEFAULT 'primary_authoritative';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS role_management_mode TEXT NOT NULL DEFAULT 'platform_managed';
      ALTER TABLE idp_config ADD COLUMN IF NOT EXISTS explicit_role_management_mode BOOLEAN NOT NULL DEFAULT FALSE;
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'idp_config'::regclass
            AND contype = 'c'
            AND (
              pg_get_constraintdef(oid) LIKE '%active_provider%'
              OR pg_get_constraintdef(oid) LIKE '%unmapped_user_policy%'
              OR pg_get_constraintdef(oid) LIKE '%last_live_test_status%'
              OR pg_get_constraintdef(oid) LIKE '%account_linking_policy%'
              OR pg_get_constraintdef(oid) LIKE '%multi_idp_conflict_policy%'
              OR pg_get_constraintdef(oid) LIKE '%cross_source_offboard_policy%'
              OR pg_get_constraintdef(oid) LIKE '%role_management_mode%'
            )
        LOOP
          EXECUTE format('ALTER TABLE idp_config DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
      END $$;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_active_provider_check
        CHECK (active_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')) NOT VALID;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_unmapped_user_policy_check
        CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')) NOT VALID;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_last_live_test_status_check
        CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')) NOT VALID;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_account_linking_policy_check
        CHECK (account_linking_policy IN ('verified_email', 'strict_per_source')) NOT VALID;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_multi_idp_conflict_policy_check
        CHECK (multi_idp_conflict_policy IN ('source_priority', 'highest_privilege', 'manual_review')) NOT VALID;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_cross_source_offboard_policy_check
        CHECK (cross_source_offboard_policy IN ('primary_authoritative', 'all_sources_absent')) NOT VALID;
      ALTER TABLE idp_config ADD CONSTRAINT idp_config_role_management_mode_check
        CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')) NOT VALID;

      CREATE TABLE IF NOT EXISTS idp_sources (
        source_id                     TEXT PRIMARY KEY,
        name                          TEXT NOT NULL,
        provider                      TEXT NOT NULL CHECK (provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        enabled                       BOOLEAN NOT NULL DEFAULT TRUE,
        is_primary                    BOOLEAN NOT NULL DEFAULT FALSE,
        priority                      INT NOT NULL DEFAULT 100,
        allowed_domains_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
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
        saml_allow_idp_initiated      BOOLEAN NOT NULL DEFAULT FALSE,
        client_secret_ref             TEXT,
        scim_enabled                  BOOLEAN NOT NULL DEFAULT FALSE,
        scim_token_hash               TEXT,
        allow_local_self_registration BOOLEAN NOT NULL DEFAULT FALSE,
        unmapped_user_policy          TEXT NOT NULL DEFAULT 'deny' CHECK (unmapped_user_policy IN ('deny', 'jit_default_team')),
        role_management_mode          TEXT NOT NULL DEFAULT 'platform_managed' CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')),
        default_team_id               TEXT,
        sync_interval_minutes         INT NOT NULL DEFAULT 15,
        auto_offboard_enabled         BOOLEAN NOT NULL DEFAULT FALSE,
        last_verified_sso_at          TIMESTAMPTZ,
        last_verified_admin_sso_at    TIMESTAMPTZ,
        last_verified_admin_sso_email TEXT,
        last_live_test_at             TIMESTAMPTZ,
        last_live_test_status         TEXT CHECK (last_live_test_status IS NULL OR last_live_test_status IN ('passed', 'warning', 'failed')),
        last_live_test_summary        TEXT,
        last_sync_at                  TIMESTAMPTZ,
        last_sync_mode                TEXT,
        last_sync_groups_discovered   INT,
        last_offboard_skipped_reason  TEXT,
        last_sync_failed_at           TIMESTAMPTZ,
        last_sync_error               TEXT,
        created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS role_management_mode TEXT NOT NULL DEFAULT 'platform_managed';
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS client_secret_ref TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS scim_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS scim_token_hash TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_entity_id TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_sso_url TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_certificate_pem TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_metadata_url TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS saml_allow_idp_initiated BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_verified_sso_at TIMESTAMPTZ;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_verified_admin_sso_at TIMESTAMPTZ;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_verified_admin_sso_email TEXT;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS explicit_role_management_mode BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_sync_failed_at TIMESTAMPTZ;
      ALTER TABLE idp_sources ADD COLUMN IF NOT EXISTS last_sync_error TEXT;
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'idp_sources'::regclass
            AND contype = 'c'
            AND (
              pg_get_constraintdef(oid) LIKE '%role_management_mode%'
              OR pg_get_constraintdef(oid) LIKE '%provider%'
            )
        LOOP
          EXECUTE format('ALTER TABLE idp_sources DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
      END $$;
      ALTER TABLE idp_sources ADD CONSTRAINT idp_sources_provider_check
        CHECK (provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')) NOT VALID;
      ALTER TABLE idp_sources ADD CONSTRAINT idp_sources_role_management_mode_check
        CHECK (role_management_mode IN ('platform_managed', 'idp_group_mapped')) NOT VALID;

      CREATE TABLE IF NOT EXISTS idp_group_mappings (
        mapping_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source_id       TEXT,
        idp_provider    TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        idp_group_id    TEXT NOT NULL,
        idp_group_name  TEXT,
        org_id          TEXT NOT NULL REFERENCES organizations(org_id),
        bu_id           TEXT NOT NULL REFERENCES business_units(bu_id),
        team_id         TEXT NOT NULL REFERENCES teams(team_id),
        assigned_role   TEXT NOT NULL DEFAULT 'developer',
        priority        INT NOT NULL DEFAULT 100,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (idp_provider, idp_group_id)
      );
      ALTER TABLE idp_group_mappings ADD COLUMN IF NOT EXISTS source_id TEXT;
      ALTER TABLE idp_group_mappings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'idp_group_mappings'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%idp_provider%'
        LOOP
          EXECUTE format('ALTER TABLE idp_group_mappings DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
      END $$;
      ALTER TABLE idp_group_mappings ADD CONSTRAINT idp_group_mappings_idp_provider_check
        CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')) NOT VALID;

      CREATE TABLE IF NOT EXISTS user_identities (
        identity_id      TEXT PRIMARY KEY,
        user_id          UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        source_id        TEXT,
        idp_provider     TEXT NOT NULL CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')),
        idp_subject      TEXT NOT NULL,
        external_email   TEXT NOT NULL,
        email_verified   BOOLEAN NOT NULL DEFAULT TRUE,
        is_authoritative BOOLEAN NOT NULL DEFAULT FALSE,
        status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unlinked', 'disabled_in_idp')),
        last_groups_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (idp_provider, idp_subject)
      );
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'user_identities'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%idp_provider%'
        LOOP
          EXECUTE format('ALTER TABLE user_identities DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
      END $$;
      ALTER TABLE user_identities ADD CONSTRAINT user_identities_idp_provider_check
        CHECK (idp_provider IN ('entra_id', 'gcp_cloud_identity', 'generic_oidc', 'saml_sso', 'standalone_local', 'self_serve')) NOT VALID;

      CREATE TABLE IF NOT EXISTS budget_policies (
        policy_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        scope_type             TEXT NOT NULL,
        scope_id               TEXT NOT NULL,
        monthly_usd_limit      NUMERIC(12, 4) NOT NULL,
        daily_usd_limit        NUMERIC(12, 4),
        alert_pct_1            INT NOT NULL DEFAULT 70,
        alert_pct_2            INT NOT NULL DEFAULT 85,
        downgrade_pct          INT NOT NULL DEFAULT 90,
        hard_stop_pct          INT NOT NULL DEFAULT 100,
        downgrade_map_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
        temp_topup_usd         NUMERIC(12, 4) NOT NULL DEFAULT 0,
        temp_topup_expires_at  TIMESTAMPTZ,
        reset_timezone         TEXT NOT NULL DEFAULT 'UTC',
        tpm_limit              INT,
        rpm_limit              INT,
        max_parallel_requests  INT,
        updated_by             TEXT,
        updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (scope_type, scope_id)
      );
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS tpm_limit INT;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS rpm_limit INT;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS max_parallel_requests INT;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS monthly_uncapped BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS active_topup_grants_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS allowed_models_json JSONB;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS allowed_mcp_servers_json JSONB;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS blocked_mcp_servers_json JSONB;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS blocked_tools_json JSONB;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS max_tool_schema_est_tokens INT;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS max_input_tokens_per_request INT;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS max_cost_usd_per_request NUMERIC(12, 4);
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS enforcement_mode TEXT NOT NULL DEFAULT 'enforce';
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS default_member_daily_usd_limit NUMERIC(12, 4);
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS default_member_monthly_usd_limit NUMERIC(12, 4);
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS default_member_monthly_uncapped BOOLEAN;
      ALTER TABLE budget_policies ADD COLUMN IF NOT EXISTS allowance_source TEXT NOT NULL DEFAULT 'inherited';
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_scope_type_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_scope_type_check
            CHECK (scope_type IN ('org', 'bu', 'team', 'user')) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_monthly_usd_limit_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_monthly_usd_limit_check
            CHECK (monthly_usd_limit >= 0) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_alert_pct_1_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_alert_pct_1_check
            CHECK (alert_pct_1 BETWEEN 1 AND 100) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_alert_pct_2_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_alert_pct_2_check
            CHECK (alert_pct_2 BETWEEN 1 AND 100) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_downgrade_pct_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_downgrade_pct_check
            CHECK (downgrade_pct BETWEEN 1 AND 100) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_hard_stop_pct_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_hard_stop_pct_check
            CHECK (hard_stop_pct BETWEEN 1 AND 100) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'budget_policies'::regclass AND conname = 'budget_policies_enforcement_mode_check') THEN
          ALTER TABLE budget_policies ADD CONSTRAINT budget_policies_enforcement_mode_check
            CHECK (enforcement_mode IN ('enforce', 'shadow')) NOT VALID;
        END IF;
      END $$;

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
        last_tested_at          TIMESTAMPTZ,
        last_test_status        TEXT CHECK (last_test_status IS NULL OR last_test_status IN ('passed', 'failed')),
        last_test_message       TEXT,
        rotated_at              TIMESTAMPTZ,
        expires_at              TIMESTAMPTZ,
        created_by              TEXT,
        created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS model_catalog (
        model_id                   TEXT PRIMARY KEY,
        display_name               TEXT NOT NULL,
        provider                   TEXT NOT NULL,
        publisher_id               TEXT,
        tier                       TEXT NOT NULL,
        enabled                    BOOLEAN NOT NULL DEFAULT TRUE,
        input_usd_per_1m           NUMERIC(12, 6) NOT NULL,
        output_usd_per_1m          NUMERIC(12, 6) NOT NULL,
        cached_input_usd_per_1m    NUMERIC(12, 6) NOT NULL DEFAULT 0,
        thinking_output_usd_per_1m NUMERIC(12, 6) NOT NULL DEFAULT 0,
        long_context_threshold     INT NOT NULL DEFAULT 200000,
        long_context_multiplier    NUMERIC(6, 3) NOT NULL DEFAULT 1.0,
        downgrade_target_model_id  TEXT,
        fallback_model_ids_json    JSONB,
        effort_levels_json         TEXT,
        context_window_tokens      INTEGER,
        max_output_tokens          INTEGER,
        supports_images            BOOLEAN,
        cache_write_usd_per_1m     NUMERIC(12, 6),
        cache_write_effective_at   TIMESTAMPTZ,
        deployment_backend         TEXT NOT NULL DEFAULT 'vertex_model_garden_maas',
        wire_protocol              TEXT NOT NULL DEFAULT 'genai',
        upstream_model_id          TEXT,
        vertex_project             TEXT,
        vertex_location            TEXT,
        vertex_endpoint_id         TEXT,
        api_base                   TEXT,
        api_version                TEXT,
        aws_region                 TEXT,
        extra_headers_json         JSONB,
        auth_header_name           TEXT,
        auth_header_prefix         TEXT,
        allow_keyless_auth         BOOLEAN NOT NULL DEFAULT FALSE,
        credential_id              TEXT,
        litellm_model_id           TEXT,
        lifecycle_status           TEXT NOT NULL DEFAULT 'active',
        egress_boundary            TEXT NOT NULL DEFAULT 'in_perimeter_gcp',
        billing_reconciliation     TEXT NOT NULL DEFAULT 'gcp_billing_export',
        pilot_team_ids_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
        deprecation_notice         TEXT,
        replacement_model_id       TEXT,
        compliance_approved_by     TEXT,
        compliance_approved_at     TIMESTAMPTZ,
        last_live_test_at          TIMESTAMPTZ,
        last_live_test_status      TEXT,
        last_live_test_latency_ms  INT,
        last_live_test_error       TEXT,
        last_live_test_remediation TEXT,
        updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS publisher_id TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS deployment_backend TEXT NOT NULL DEFAULT 'vertex_model_garden_maas';
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS wire_protocol TEXT NOT NULL DEFAULT 'genai';
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS upstream_model_id TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS vertex_project TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS vertex_location TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS vertex_endpoint_id TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS api_base TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS api_version TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS aws_region TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS extra_headers_json JSONB;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS auth_header_name TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS auth_header_prefix TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS allow_keyless_auth BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS credential_id TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS litellm_model_id TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS lifecycle_status TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS egress_boundary TEXT NOT NULL DEFAULT 'in_perimeter_gcp';
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS billing_reconciliation TEXT NOT NULL DEFAULT 'gcp_billing_export';
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS pilot_team_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS deprecation_notice TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS replacement_model_id TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS compliance_approved_by TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS compliance_approved_at TIMESTAMPTZ;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_at TIMESTAMPTZ;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_status TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_latency_ms INT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_error TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS last_live_test_remediation TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS fallback_model_ids_json JSONB;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS effort_levels_json TEXT;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS context_window_tokens INTEGER;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS max_output_tokens INTEGER;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS supports_images BOOLEAN;
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS cache_write_usd_per_1m NUMERIC(12, 6);
      ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS cache_write_effective_at TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS ops_settings (
        id                                  TEXT PRIMARY KEY,
        model_armor_mode                    TEXT NOT NULL,
        model_armor_template_id             TEXT NOT NULL,
        model_armor_tool_result_pi_action   TEXT NOT NULL DEFAULT 'leave_out',
        fail_closed_on_redis_error          BOOLEAN NOT NULL DEFAULT TRUE,
        slack_webhook_url                   TEXT,
        teams_webhook_url                   TEXT,
        alert_email_recipients_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
        default_reset_timezone              TEXT NOT NULL DEFAULT 'UTC',
        gateway_public_host                 TEXT NOT NULL,
        control_plane_host                  TEXT NOT NULL,
        prompt_audit_retention_days         INT NOT NULL DEFAULT 90,
        auto_downgrade_enabled              BOOLEAN NOT NULL DEFAULT TRUE,
        allow_phase1_static_keys            BOOLEAN NOT NULL DEFAULT FALSE,
        allow_managed_vault_api_keys        BOOLEAN NOT NULL DEFAULT TRUE,
        allow_private_vpc_endpoints         BOOLEAN NOT NULL DEFAULT FALSE,
        allowed_private_endpoint_hosts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        bq_billing_export_table             TEXT,
        bq_agy_vertex_direct_table          TEXT,
        bq_agy_vertex_audit_table           TEXT,
        laptop_safety_policy_json           TEXT,
        copilot_enabled                     BOOLEAN NOT NULL DEFAULT TRUE,
        copilot_default_model_id            TEXT,
        copilot_small_task_model_id         TEXT DEFAULT 'gemini-4-hydrogen',
        dist_terminal_agent_enabled         BOOLEAN NOT NULL DEFAULT FALSE,
        claude_code_enabled                 BOOLEAN NOT NULL DEFAULT FALSE,
        claude_code_default_model_id        TEXT,
        claude_code_small_task_model_id     TEXT,
        claude_code_opus_model_id           TEXT,
        claude_code_sonnet_model_id         TEXT,
        claude_code_disable_nonessential_traffic BOOLEAN NOT NULL DEFAULT FALSE,
        codex_enabled                       BOOLEAN NOT NULL DEFAULT FALSE,
        codex_default_model_id              TEXT,
        codex_reasoning_effort              TEXT,
        updated_by                          TEXT,
        updated_at                          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS bq_billing_export_table TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS bq_agy_vertex_direct_table TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS bq_agy_vertex_audit_table TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_phase1_static_keys BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_managed_vault_api_keys BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_private_vpc_endpoints BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allowed_private_endpoint_hosts_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS default_user_monthly_usd_limit NUMERIC(12, 4) NOT NULL DEFAULT 100;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS default_user_daily_usd_limit NUMERIC(12, 4) DEFAULT 25;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS seat_benchmark_usd_per_user NUMERIC(12, 4) NOT NULL DEFAULT 30;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS seat_price_confirmed BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS cache_target_pct INT NOT NULL DEFAULT 70;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS runaway_hourly_usd NUMERIC(10, 2) NOT NULL DEFAULT 15;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS runaway_hourly_req INT NOT NULL DEFAULT 30;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS deployment_profile TEXT NOT NULL DEFAULT 'enterprise';
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS zero_exposure_broker_enabled BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS broker_access_token_ttl_seconds INT NOT NULL DEFAULT 900;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS broker_refresh_token_ttl_days INT NOT NULL DEFAULT 14;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS max_devices_per_user INT NOT NULL DEFAULT 2;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS enforce_antigravity_client_only BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS require_citizen_id_dedup BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_ide_extension_enabled BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_desktop_installer_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_mdm_kits_enabled BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_browser_workspace_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_pipe_to_shell_installers BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS primary_distribution_channel TEXT NOT NULL DEFAULT 'ide_extension';
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS extension_publisher_id TEXT NOT NULL DEFAULT 'antigravity-gateway.agy-connect';
      ALTER TABLE ops_settings ALTER COLUMN extension_publisher_id SET DEFAULT 'antigravity-gateway.agy-connect';
      UPDATE ops_settings SET extension_publisher_id = 'antigravity-gateway.agy-connect' WHERE extension_publisher_id = 'gov-agy.agy-connect';
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS extension_marketplace_url TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS official_download_domain TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS hosted_cloud_ide_url TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS display_currency TEXT NOT NULL DEFAULT 'USD';
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS exchange_rate_to_usd DOUBLE PRECISION NOT NULL DEFAULT 1;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS topup_auto_approve_max_usd NUMERIC(12, 4);
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS topup_bu_admin_threshold_usd NUMERIC(12, 4);
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS topup_org_admin_threshold_usd NUMERIC(12, 4);
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS min_client_version TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS billing_cycle_start_day INT NOT NULL DEFAULT 1;
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ops_settings'::regclass AND conname = 'ops_settings_billing_cycle_start_day_check') THEN
          ALTER TABLE ops_settings ADD CONSTRAINT ops_settings_billing_cycle_start_day_check
            CHECK (billing_cycle_start_day BETWEEN 1 AND 28) NOT VALID;
        END IF;
      END $$;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_billing_cycle_start_day INTEGER;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_billing_cycle_effective_at TIMESTAMPTZ;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS default_downgrade_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS default_fallback_model_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS allow_org_admin_self_approval BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS eval_default_max_budget_usd DOUBLE PRECISION NOT NULL DEFAULT 10.0;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS eval_hard_max_budget_usd DOUBLE PRECISION NOT NULL DEFAULT 25.0;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS model_armor_tool_result_pi_action TEXT NOT NULL DEFAULT 'leave_out';
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS laptop_safety_policy_json TEXT;
      -- Only in the upgrade that adds the switch: where just Antigravity was allowed, Copilot starts off.
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'ops_settings' AND column_name = 'copilot_enabled'
        ) THEN
          ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_enabled BOOLEAN NOT NULL DEFAULT TRUE;
          UPDATE ops_settings SET copilot_enabled = FALSE WHERE enforce_antigravity_client_only;
        END IF;
      END $$;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_default_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS copilot_small_task_model_id TEXT DEFAULT 'gemini-4-hydrogen';
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_terminal_agent_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_default_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_small_task_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_opus_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_sonnet_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_disable_nonessential_traffic BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_default_model_id TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_reasoning_effort TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_daily_usd_limit NUMERIC(14, 4);
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_monthly_usd_limit NUMERIC(14, 4);
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_monthly_uncapped BOOLEAN;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_reset_custom BOOLEAN;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_effective_date TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_updated_by TEXT;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS pending_default_set_at TIMESTAMPTZ;
      ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS last_default_change_undo_json TEXT;

      CREATE TABLE IF NOT EXISTS onboarding_state (
        id                    TEXT PRIMARY KEY DEFAULT 'default',
        completed             BOOLEAN NOT NULL DEFAULT FALSE,
        current_step          INT NOT NULL DEFAULT 1,
        steps_completed_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
        completed_by          TEXT,
        completed_at          TIMESTAMPTZ,
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS issued_keys (
        key_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id           UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        key_prefix        TEXT NOT NULL DEFAULT 'sk-agy-****',
        litellm_key_hash  TEXT NOT NULL UNIQUE,
        key_alias         TEXT NOT NULL,
        auth_phase        TEXT NOT NULL,
        is_eval_runner    BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at        TIMESTAMPTZ NOT NULL,
        revoked_at        TIMESTAMPTZ,
        revoked_reason    TEXT,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE issued_keys ADD COLUMN IF NOT EXISTS key_prefix TEXT NOT NULL DEFAULT 'sk-agy-****';
      ALTER TABLE issued_keys ADD COLUMN IF NOT EXISTS is_eval_runner BOOLEAN NOT NULL DEFAULT FALSE;
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'issued_keys'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%auth_phase%'
        LOOP
          EXECUTE format('ALTER TABLE issued_keys DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
      END $$;
      UPDATE issued_keys
        SET is_eval_runner = TRUE, auth_phase = 'phase2_broker'
        WHERE auth_phase = 'eval_runner';
      ALTER TABLE issued_keys ADD CONSTRAINT issued_keys_auth_phase_check
        CHECK (auth_phase IN ('phase1_portal', 'phase2_broker', 'mtls_cert', 'citizen_dpop')) NOT VALID;

      CREATE TABLE IF NOT EXISTS enrolled_devices (
        device_id                    TEXT PRIMARY KEY,
        user_id                      UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        device_name                  TEXT NOT NULL,
        os                           TEXT NOT NULL,
        arch                         TEXT NOT NULL,
        client_version               TEXT NOT NULL DEFAULT '',
        public_jwk_json              TEXT NOT NULL,
        jwk_thumbprint               TEXT NOT NULL,
        refresh_token_hash           TEXT NOT NULL,
        prev_refresh_token_hash      TEXT,
        prev_refresh_rotated_at      TIMESTAMPTZ,
        consumed_refresh_hashes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        refresh_family_id            TEXT NOT NULL,
        refresh_expires_at           TIMESTAMPTZ NOT NULL,
        status                       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_at                   TIMESTAMPTZ,
        revoke_reason                TEXT
      );
      ALTER TABLE enrolled_devices ADD COLUMN IF NOT EXISTS prev_refresh_rotated_at TIMESTAMPTZ;
      ALTER TABLE enrolled_devices ADD COLUMN IF NOT EXISTS consumed_refresh_hashes_json JSONB NOT NULL DEFAULT '[]'::jsonb;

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
        approved_user_id    UUID REFERENCES users(user_id) ON DELETE CASCADE,
        exchange_code       TEXT,
        bootstrap_code_hash TEXT UNIQUE,
        bootstrap_team_id   TEXT,
        request_ip_prefix   TEXT,
        expires_at          TIMESTAMPTZ NOT NULL,
        consumed_at         TIMESTAMPTZ,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE broker_enrollments ADD COLUMN IF NOT EXISTS request_ip_prefix TEXT;

      CREATE TABLE IF NOT EXISTS partner_federation_configs (
        partner_id                TEXT PRIMARY KEY,
        name                      TEXT NOT NULL,
        enabled                   BOOLEAN NOT NULL DEFAULT TRUE,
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
        allow_auto_provision      BOOLEAN NOT NULL DEFAULT TRUE,
        default_monthly_usd_limit NUMERIC(12, 4) NOT NULL DEFAULT 10,
        default_daily_usd_limit   NUMERIC(12, 4) NOT NULL DEFAULT 2,
        max_parallel_requests     INT NOT NULL DEFAULT 2,
        created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE partner_federation_configs ADD COLUMN IF NOT EXISTS allowed_team_ids_json TEXT NOT NULL DEFAULT '[]';

      CREATE TABLE IF NOT EXISTS partner_assertion_jtis (
        jti         TEXT NOT NULL,
        partner_id  TEXT NOT NULL,
        expires_at  TIMESTAMPTZ NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (partner_id, jti)
      );

      CREATE TABLE IF NOT EXISTS saml_assertion_replays (
        assertion_id TEXT PRIMARY KEY,
        expires_at   TIMESTAMPTZ NOT NULL,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS revocation_outbox (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        target_id     TEXT NOT NULL,
        payload_json  TEXT NOT NULL DEFAULT '{}',
        attempts      INT NOT NULL DEFAULT 0,
        last_error    TEXT,
        next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS partner_sso_codes (
        code_hash       TEXT PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
        enrollment_id   TEXT,
        expires_at      TIMESTAMPTZ NOT NULL,
        consumed_at     TIMESTAMPTZ,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS topup_requests (
        request_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        requester_user_id    UUID REFERENCES users(user_id) ON DELETE SET NULL,
        submitted_by_user_id TEXT,
        scope_type           TEXT NOT NULL,
        scope_id           TEXT NOT NULL,
        requested_usd      NUMERIC(12, 4) NOT NULL,
        duration_days      INT NOT NULL DEFAULT 7,
        justification      TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'pending',
        approver_email     TEXT,
        decision_note      TEXT,
        decided_at         TIMESTAMPTZ,
        expires_at         TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS decision_note TEXT;
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS approved_usd NUMERIC(14, 4);
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS target_period TEXT NOT NULL DEFAULT 'daily';
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS expiry_warning_sent_at TIMESTAMPTZ;
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS requester_count INT NOT NULL DEFAULT 1;
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS supporter_user_ids_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS escalation_stage INT NOT NULL DEFAULT 0;
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS last_escalated_at TIMESTAMPTZ;
      ALTER TABLE topup_requests ADD COLUMN IF NOT EXISTS submitted_by_user_id TEXT;
      ALTER TABLE topup_requests ALTER COLUMN requester_user_id DROP NOT NULL;
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'topup_requests'::regclass
            AND contype = 'f'
            AND pg_get_constraintdef(oid) LIKE '%requester_user_id%'
            AND pg_get_constraintdef(oid) NOT LIKE '%ON DELETE SET NULL%'
        LOOP
          EXECUTE format('ALTER TABLE topup_requests DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'topup_requests'::regclass
            AND contype = 'f'
            AND pg_get_constraintdef(oid) LIKE '%requester_user_id%'
            AND pg_get_constraintdef(oid) LIKE '%ON DELETE SET NULL%'
        ) THEN
          ALTER TABLE topup_requests
            ADD CONSTRAINT topup_requests_requester_user_id_fkey
            FOREIGN KEY (requester_user_id) REFERENCES users(user_id) ON DELETE SET NULL NOT VALID;
        END IF;
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'topup_requests'::regclass
            AND conname = 'topup_requests_scope_type_check'
            AND pg_get_constraintdef(oid) NOT LIKE '%''org''%'
        ) THEN
          ALTER TABLE topup_requests DROP CONSTRAINT topup_requests_scope_type_check;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'topup_requests'::regclass AND conname = 'topup_requests_scope_type_check') THEN
          ALTER TABLE topup_requests ADD CONSTRAINT topup_requests_scope_type_check
            CHECK (scope_type IN ('user', 'team', 'bu', 'org')) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'topup_requests'::regclass AND conname = 'topup_requests_requested_usd_check') THEN
          ALTER TABLE topup_requests ADD CONSTRAINT topup_requests_requested_usd_check
            CHECK (requested_usd > 0) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'topup_requests'::regclass AND conname = 'topup_requests_duration_days_check') THEN
          ALTER TABLE topup_requests ADD CONSTRAINT topup_requests_duration_days_check
            CHECK (duration_days BETWEEN 1 AND 31) NOT VALID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'topup_requests'::regclass AND conname = 'topup_requests_status_check') THEN
          ALTER TABLE topup_requests ADD CONSTRAINT topup_requests_status_check
            CHECK (status IN ('pending', 'approved', 'rejected', 'expired')) NOT VALID;
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS finops_events (
        event_id             TEXT PRIMARY KEY,
        request_id           TEXT NOT NULL UNIQUE,
        trace_id             TEXT NOT NULL,
        event_ts             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
        was_downgraded       BOOLEAN NOT NULL DEFAULT FALSE,
        input_tokens         INT NOT NULL DEFAULT 0,
        cached_input_tokens  INT NOT NULL DEFAULT 0,
        output_tokens        INT NOT NULL DEFAULT 0,
        thinking_tokens      INT NOT NULL DEFAULT 0,
        cost_micro_usd       BIGINT NOT NULL DEFAULT 0,
        estimated_usd        NUMERIC(14, 6) NOT NULL DEFAULT 0,
        cache_savings_usd    NUMERIC(14, 6) NOT NULL DEFAULT 0,
        latency_ms           INT NOT NULL DEFAULT 0,
        http_status          INT NOT NULL DEFAULT 200,
        auth_method          TEXT,
        error_code           TEXT,
        ttft_ms              INTEGER,
        budget_check_ms      INTEGER,
        model_armor_ms       INTEGER,
        tool_call_count      INT NOT NULL DEFAULT 0,
        tool_names_json      TEXT,
        declared_tool_count  INT,
        tool_schema_est_tokens INT,
        repo_slug            TEXT,
        project_tag          TEXT,
        workflow_type        TEXT,
        conversation_id      TEXT,
        effort               TEXT
      );
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS auth_method TEXT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS error_code TEXT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS ttft_ms INTEGER;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS budget_check_ms INTEGER;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS model_armor_ms INTEGER;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS tool_call_count INT NOT NULL DEFAULT 0;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS tool_names_json TEXT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS declared_tool_count INT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS tool_schema_est_tokens INT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS repo_slug TEXT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS project_tag TEXT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS workflow_type TEXT;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS conversation_id TEXT;

      CREATE TABLE IF NOT EXISTS tool_usage_events (
        event_id                TEXT PRIMARY KEY,
        event_ts                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
        duration_ms             INT,
        arg_bytes               INT,
        result_bytes            INT,
        result_est_tokens       INT,
        declared_tool_count     INT,
        tool_schema_est_tokens  INT,
        attributed_usd          NUMERIC(14, 6),
        generator_invocations   INT,
        programming_language    TEXT,
        termination_reason      TEXT,
        repo_slug               TEXT,
        project_tag             TEXT,
        workflow_type           TEXT
      );
      ALTER TABLE tool_usage_events ADD COLUMN IF NOT EXISTS repo_slug TEXT;
      ALTER TABLE tool_usage_events ADD COLUMN IF NOT EXISTS project_tag TEXT;
      ALTER TABLE tool_usage_events ADD COLUMN IF NOT EXISTS workflow_type TEXT;

      CREATE TABLE IF NOT EXISTS soc_audit_events (
        audit_id                TEXT PRIMARY KEY,
        request_id              TEXT NOT NULL,
        trace_id                TEXT NOT NULL,
        event_ts                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        user_email              TEXT NOT NULL,
        bu_id                   TEXT NOT NULL,
        team_id                 TEXT NOT NULL,
        served_model            TEXT NOT NULL,
        model_armor_verdict     TEXT NOT NULL,
        detected_findings_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
        redacted_prompt_json    TEXT NOT NULL,
        redacted_response_text  TEXT NOT NULL,
        client_ip_hash          TEXT,
        is_test                 BOOLEAN NOT NULL DEFAULT FALSE,
        is_eval                 BOOLEAN NOT NULL DEFAULT FALSE,
        test_actor_email        TEXT
      );
      ALTER TABLE soc_audit_events ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE soc_audit_events ADD COLUMN IF NOT EXISTS is_eval BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE soc_audit_events ADD COLUMN IF NOT EXISTS test_actor_email TEXT;

      CREATE TABLE IF NOT EXISTS trace_spans (
        span_id          TEXT PRIMARY KEY,
        trace_id         TEXT NOT NULL,
        request_id       TEXT NOT NULL,
        parent_span_id   TEXT,
        name             TEXT NOT NULL,
        service          TEXT NOT NULL,
        start_offset_ms  DOUBLE PRECISION NOT NULL,
        duration_ms      DOUBLE PRECISION NOT NULL,
        status           TEXT NOT NULL,
        attributes_json  JSONB NOT NULL DEFAULT '{}'::jsonb
      );

      CREATE TABLE IF NOT EXISTS budget_alerts (
        alert_id             TEXT PRIMARY KEY,
        dedup_key            TEXT NOT NULL UNIQUE,
        event_ts             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        scope_type           TEXT NOT NULL,
        scope_id             TEXT NOT NULL,
        scope_name           TEXT NOT NULL,
        threshold_pct        INT NOT NULL,
        actual_pct           DOUBLE PRECISION NOT NULL,
        spend_usd            NUMERIC(14, 4) NOT NULL,
        effective_limit_usd  NUMERIC(14, 4) NOT NULL,
        requested_model      TEXT NOT NULL,
        action_taken         TEXT NOT NULL,
        user_email           TEXT,
        acknowledged         BOOLEAN NOT NULL DEFAULT FALSE,
        digest_sent_at       TIMESTAMPTZ
      );
      ALTER TABLE budget_alerts ADD COLUMN IF NOT EXISTS digest_sent_at TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS alert_channel_deliveries (
        alert_id    TEXT NOT NULL,
        channel     TEXT NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
        error       TEXT,
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (alert_id, channel)
      );

      CREATE TABLE IF NOT EXISTS budget_counter_snapshots (
        redis_key        TEXT PRIMARY KEY,
        scope_type       TEXT NOT NULL,
        scope_id         TEXT NOT NULL,
        period_key       TEXT NOT NULL,
        spend_micro_usd  BIGINT NOT NULL,
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS soc_case_triage (
        audit_id        TEXT PRIMARY KEY,
        triage_status   TEXT NOT NULL DEFAULT 'open'
                        CHECK (triage_status IN ('open', 'investigating', 'resolved', 'false_positive')),
        assignee_email  TEXT,
        resolution_note TEXT,
        ticket_url      TEXT,
        updated_by      TEXT NOT NULL,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS finops_anomalies (
        anomaly_id    TEXT PRIMARY KEY,
        scope_type    TEXT NOT NULL,
        scope_id      TEXT NOT NULL,
        scope_name    TEXT NOT NULL,
        anomaly_type  TEXT NOT NULL CHECK (anomaly_type IN ('daily_spike', 'hourly_runaway')),
        severity      TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
        observed_usd  NUMERIC(14, 4) NOT NULL,
        baseline_usd  NUMERIC(14, 4) NOT NULL,
        z_score       DOUBLE PRECISION NOT NULL,
        status        TEXT NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'acked', 'resolved', 'false_positive')),
        detail_json   TEXT,
        detected_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by    TEXT,
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
        allowed_cidrs_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
        allowed_model_ids_json JSONB,
        monthly_usd_limit      NUMERIC(12, 4) NOT NULL DEFAULT 0,
        status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        expires_at             TIMESTAMPTZ,
        last_used_at           TIMESTAMPTZ,
        revoked_before         TEXT,
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE service_accounts ADD COLUMN IF NOT EXISTS wif_audience TEXT;
      ALTER TABLE service_accounts ADD COLUMN IF NOT EXISTS revoked_before TEXT;

      CREATE TABLE IF NOT EXISTS admin_audit_events (
        audit_id     TEXT PRIMARY KEY,
        event_ts     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
      ALTER TABLE admin_audit_events ADD COLUMN IF NOT EXISTS client_ip TEXT;
      ALTER TABLE admin_audit_events ADD COLUMN IF NOT EXISTS user_agent TEXT;
      ALTER TABLE admin_audit_events ADD COLUMN IF NOT EXISTS auth_source TEXT;
      CREATE OR REPLACE FUNCTION agy_prevent_admin_audit_mutation()
      RETURNS TRIGGER AS $audit_trg$
      BEGIN
        IF current_setting('app.allow_audit_purge', true) = 'on' THEN
          IF TG_OP = 'TRUNCATE' THEN
            RETURN NULL;
          END IF;
          IF TG_OP = 'DELETE' THEN
            RETURN OLD;
          END IF;
          RETURN NEW;
        END IF;
        RAISE EXCEPTION 'admin_audit_events is append-only; % is not permitted', TG_OP
          USING ERRCODE = '42501';
      END;
      $audit_trg$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS trg_admin_audit_events_immutable ON admin_audit_events;
      CREATE TRIGGER trg_admin_audit_events_immutable
        BEFORE UPDATE OR DELETE ON admin_audit_events
        FOR EACH ROW EXECUTE FUNCTION agy_prevent_admin_audit_mutation();
      DROP TRIGGER IF EXISTS trg_admin_audit_events_no_truncate ON admin_audit_events;
      CREATE TRIGGER trg_admin_audit_events_no_truncate
        BEFORE TRUNCATE ON admin_audit_events
        FOR EACH STATEMENT EXECUTE FUNCTION agy_prevent_admin_audit_mutation();
      ALTER TABLE admin_audit_events ADD COLUMN IF NOT EXISTS request_id TEXT;
      ALTER TABLE admin_audit_events ADD COLUMN IF NOT EXISTS bu_id TEXT;

      CREATE TABLE IF NOT EXISTS model_pricing_history (
        pricing_id                 TEXT PRIMARY KEY,
        model_id                   TEXT NOT NULL,
        effective_from             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        input_usd_per_1m           NUMERIC(12, 6) NOT NULL,
        output_usd_per_1m          NUMERIC(12, 6) NOT NULL,
        cached_input_usd_per_1m    NUMERIC(12, 6) NOT NULL DEFAULT 0,
        thinking_output_usd_per_1m NUMERIC(12, 6) NOT NULL DEFAULT 0,
        contracted_discount_pct    DOUBLE PRECISION NOT NULL DEFAULT 0,
        pricing_category           TEXT NOT NULL DEFAULT 'Standard',
        note                       TEXT,
        created_by                 TEXT,
        created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS commitment_pools (
        commitment_id           TEXT PRIMARY KEY,
        name                    TEXT NOT NULL,
        provider                TEXT NOT NULL,
        model_family            TEXT,
        commitment_type         TEXT NOT NULL CHECK (commitment_type IN ('gcp_cud', 'provisioned_throughput_gsu', 'enterprise_commit')),
        monthly_commitment_usd  NUMERIC(14, 4) NOT NULL,
        discount_pct            DOUBLE PRECISION NOT NULL DEFAULT 0,
        effective_from          TIMESTAMPTZ NOT NULL,
        effective_to            TIMESTAMPTZ,
        status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
        created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS billing_period_closures (
        billing_month     TEXT PRIMARY KEY,
        status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'locked')),
        frozen_currency   TEXT NOT NULL DEFAULT 'USD',
        frozen_fx_rate    DOUBLE PRECISION NOT NULL DEFAULT 1,
        total_spend_usd   NUMERIC(14, 4) NOT NULL DEFAULT 0,
        total_budget_usd  NUMERIC(14, 4) NOT NULL DEFAULT 0,
        dispute_notes     TEXT,
        export_sha256     TEXT,
        locked_by         TEXT,
        locked_at         TIMESTAMPTZ,
        snapshot_json     TEXT,
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE billing_period_closures ADD COLUMN IF NOT EXISTS snapshot_json TEXT;

      CREATE TABLE IF NOT EXISTS admin_api_tokens (
        token_id       TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        token_prefix   TEXT NOT NULL,
        token_hash     TEXT NOT NULL UNIQUE,
        role           TEXT NOT NULL,
        bu_id          TEXT,
        team_id        TEXT,
        scopes_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
        owner_user_id  TEXT,
        expires_at     TIMESTAMPTZ,
        last_used_at   TIMESTAMPTZ,
        status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE admin_api_tokens ADD COLUMN IF NOT EXISTS team_id TEXT;

      CREATE TABLE IF NOT EXISTS access_reviews (
        review_id      TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        quarter_label  TEXT NOT NULL,
        scope_type     TEXT NOT NULL DEFAULT 'org' CHECK (scope_type IN ('org', 'bu', 'team')),
        scope_id       TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'completed', 'canceled')),
        due_date       TIMESTAMPTZ,
        created_by     TEXT NOT NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at   TIMESTAMPTZ,
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
        active_key_count     INT NOT NULL DEFAULT 0,
        active_device_count  INT NOT NULL DEFAULT 0,
        decision             TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'certify', 'revoke', 'downgrade')),
        new_role             TEXT,
        reviewer_email       TEXT,
        decision_note        TEXT,
        decided_at           TIMESTAMPTZ,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_pg_finops_ts ON finops_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_user_ts ON finops_events (user_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_team_ts ON finops_events (team_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_bu_ts ON finops_events (bu_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_org_ts ON finops_events (org_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_ts ON tool_usage_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_scope_ts ON tool_usage_events (org_id, bu_id, team_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_call_id ON tool_usage_events (tool_call_id);
      CREATE INDEX IF NOT EXISTS idx_pg_tool_usage_trace ON tool_usage_events (trace_id);
      CREATE INDEX IF NOT EXISTS idx_pg_soc_ts ON soc_audit_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_spans_trace ON trace_spans (trace_id, start_offset_ms ASC);
      CREATE INDEX IF NOT EXISTS idx_pg_alerts_ts ON budget_alerts (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_ts ON admin_audit_events (event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_issued_keys_active ON issued_keys (user_id) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_enrolled_devices_user_status ON enrolled_devices (user_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_enrolled_devices_jkt ON enrolled_devices (jwk_thumbprint);
      CREATE INDEX IF NOT EXISTS idx_pg_enrolled_devices_family ON enrolled_devices (refresh_family_id);
      DROP INDEX IF EXISTS idx_pg_broker_enrollments_user_code;
      DROP INDEX IF EXISTS idx_pg_broker_enrollments_bootstrap;
      CREATE INDEX IF NOT EXISTS idx_pg_broker_enrollments_expires ON broker_enrollments (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_broker_enrollments_upper_user_code ON broker_enrollments (UPPER(user_code)) WHERE user_code IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_broker_enrollments_approved_user ON broker_enrollments (approved_user_id) WHERE approved_user_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_partner_assertion_jtis_exp ON partner_assertion_jtis (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_saml_assertion_replays_exp ON saml_assertion_replays (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_revocation_outbox_due ON revocation_outbox (next_retry_at ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_pg_partner_sso_codes_expires ON partner_sso_codes (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_partner_sso_codes_user_id ON partner_sso_codes (user_id);
      CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_action_ts ON admin_audit_events (action, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_target ON admin_audit_events (target_type, target_id);
      CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_actor_email ON admin_audit_events (actor_email);
      CREATE INDEX IF NOT EXISTS idx_pg_budget_counter_snapshots_updated ON budget_counter_snapshots (updated_at);
      CREATE INDEX IF NOT EXISTS idx_pg_trace_spans_request_id ON trace_spans (request_id);
      CREATE INDEX IF NOT EXISTS idx_pg_issued_keys_user_id ON issued_keys (user_id);
      CREATE INDEX IF NOT EXISTS idx_pg_issued_keys_expires_at ON issued_keys (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_issued_keys_eval_runner ON issued_keys (is_eval_runner) WHERE is_eval_runner = TRUE;
      CREATE INDEX IF NOT EXISTS idx_pg_access_review_items_user_id ON access_review_items (user_id);
      CREATE INDEX IF NOT EXISTS idx_pg_users_org_id ON users (org_id);
      CREATE INDEX IF NOT EXISTS idx_pg_teams_org_id ON teams (org_id);
      CREATE INDEX IF NOT EXISTS idx_pg_idp_sources_order ON idp_sources (is_primary DESC, priority ASC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_pg_idp_group_mappings_source ON idp_group_mappings (source_id);
      CREATE INDEX IF NOT EXISTS idx_pg_user_identities_user ON user_identities (user_id);
      CREATE INDEX IF NOT EXISTS idx_pg_user_identities_source ON user_identities (source_id);
      CREATE INDEX IF NOT EXISTS idx_pg_user_identities_email ON user_identities (LOWER(external_email));
      CREATE INDEX IF NOT EXISTS idx_pg_provider_credentials_provider ON provider_credentials (provider);
      CREATE INDEX IF NOT EXISTS idx_pg_provider_credentials_status ON provider_credentials (status);
      CREATE INDEX IF NOT EXISTS idx_pg_model_catalog_credential ON model_catalog (credential_id);
      CREATE INDEX IF NOT EXISTS idx_pg_model_catalog_lifecycle ON model_catalog (lifecycle_status);
      CREATE INDEX IF NOT EXISTS idx_pg_idp_sources_scim_hash ON idp_sources (scim_token_hash) WHERE scim_token_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_soc_triage_status ON soc_case_triage (triage_status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_anomalies_status_ts ON finops_anomalies (status, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_anomalies_scope ON finops_anomalies (scope_type, scope_id, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_service_accounts_scope ON service_accounts (org_id, bu_id, team_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_service_accounts_issuer ON service_accounts (wif_issuer, status);
      CREATE INDEX IF NOT EXISTS idx_pg_admin_audit_bu_ts ON admin_audit_events (bu_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_repo_ts ON finops_events (repo_slug, event_ts DESC) WHERE repo_slug IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_finops_project_ts ON finops_events (project_tag, event_ts DESC) WHERE project_tag IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_finops_conv_ts ON finops_events (conversation_id, event_ts DESC) WHERE conversation_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_model_pricing_history_model_eff ON model_pricing_history (model_id, effective_from DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_commitment_pools_status ON commitment_pools (status, provider);
      DROP INDEX IF EXISTS idx_pg_admin_api_tokens_hash;
      CREATE INDEX IF NOT EXISTS idx_pg_admin_api_tokens_status ON admin_api_tokens (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_access_reviews_status ON access_reviews (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_access_review_items_review ON access_review_items (review_id, decision);
      CREATE INDEX IF NOT EXISTS idx_pg_users_bu_status ON users (bu_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_users_team_status ON users (team_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_users_status ON users (status);
      DROP INDEX IF EXISTS idx_pg_users_idp_provider_subject;
      CREATE INDEX IF NOT EXISTS idx_pg_users_lower_email ON users (LOWER(email));
      CREATE INDEX IF NOT EXISTS idx_users_user_id_text ON users ((user_id::text));
      CREATE INDEX IF NOT EXISTS idx_user_identities_user_id_text ON user_identities ((user_id::text));
      CREATE INDEX IF NOT EXISTS idx_user_team_memberships_user_id_text ON user_team_memberships ((user_id::text));
      CREATE INDEX IF NOT EXISTS idx_pg_budget_counter_snapshots_period ON budget_counter_snapshots (period_key);
      CREATE INDEX IF NOT EXISTS idx_pg_topups_status_created ON topup_requests (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_topups_scope ON topup_requests (scope_type, scope_id);
      CREATE INDEX IF NOT EXISTS idx_pg_topups_status_expires ON topup_requests (status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_topups_expiry_warning ON topup_requests (status, scope_type, expires_at) WHERE expiry_warning_sent_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_topups_pending_scope ON topup_requests (scope_type, scope_id, created_at ASC) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_pg_topups_requester_created ON topup_requests (requester_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_topups_scope_decided ON topup_requests (scope_type, scope_id, status, decided_at DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_teams_bu_id ON teams (bu_id);
      CREATE INDEX IF NOT EXISTS idx_pg_bus_org_id ON business_units (org_id);
      CREATE INDEX IF NOT EXISTS idx_pg_alerts_ack_ts ON budget_alerts (acknowledged, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_alerts_ack_scope_ts ON budget_alerts (acknowledged, scope_type, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_alerts_scope ON budget_alerts (scope_type, scope_id);
      CREATE INDEX IF NOT EXISTS idx_pg_alerts_digest_pending ON budget_alerts (scope_type, event_ts ASC) WHERE digest_sent_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_alert_channel_deliveries_health ON alert_channel_deliveries (updated_at DESC, channel, status);
      CREATE INDEX IF NOT EXISTS idx_pg_alert_channel_deliveries_channel_ts ON alert_channel_deliveries (channel, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_anomalies_scope_status_ts ON finops_anomalies (scope_type, scope_id, status, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_trace_id ON finops_events (trace_id);
      CREATE INDEX IF NOT EXISTS idx_pg_soc_bu_ts ON soc_audit_events (bu_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_soc_trace_id ON soc_audit_events (trace_id);
      CREATE INDEX IF NOT EXISTS idx_pg_soc_request_id ON soc_audit_events (request_id);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_model_ts ON finops_events (served_model, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_provider_ts ON finops_events (provider, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_downgrade_ts ON finops_events (was_downgraded, event_ts DESC) WHERE was_downgraded = TRUE;
      CREATE INDEX IF NOT EXISTS idx_pg_finops_action_scope_ts ON finops_events (budget_action, triggered_scope, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_status_ts ON finops_events (http_status, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_workflow_ts ON finops_events (workflow_type, event_ts DESC) WHERE workflow_type IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_finops_surface_ts ON finops_events (client_surface, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_finops_long_context_ts ON finops_events (input_tokens DESC, event_ts DESC) WHERE input_tokens >= 100000;
      CREATE INDEX IF NOT EXISTS idx_pg_tools_user_ts ON tool_usage_events (user_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_tools_kind_status_ts ON tool_usage_events (event_kind, status, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_tools_mcp_ts ON tool_usage_events (mcp_server, event_ts DESC) WHERE mcp_server IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_tools_name_ts ON tool_usage_events (tool_name, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_tools_conv_ts ON tool_usage_events (conversation_id, event_ts DESC) WHERE conversation_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_tools_lang_ts ON tool_usage_events (programming_language, event_ts DESC) WHERE programming_language IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_soc_team_ts ON soc_audit_events (team_id, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_soc_verdict_ts ON soc_audit_events (model_armor_verdict, event_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_soc_real_ts ON soc_audit_events (event_ts DESC) WHERE is_test = FALSE AND is_eval = FALSE;

      CREATE TABLE IF NOT EXISTS eval_suites (
        suite_id             TEXT PRIMARY KEY,
        name                 TEXT NOT NULL,
        description          TEXT NOT NULL DEFAULT '',
        source_mode          TEXT NOT NULL CHECK (source_mode IN ('logs_soc', 'logs_telemetry', 'scratch')),
        contains_soc_prompt  BOOLEAN NOT NULL DEFAULT FALSE,
        source_bu_id         TEXT,
        expires_at           TIMESTAMPTZ,
        created_by           TEXT NOT NULL,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        archived_at          TIMESTAMPTZ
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
        workspace_files_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
        test_code              TEXT,
        allowed_packages_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
        expected_tools_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
        schema_columns_json    JSONB,
        baseline_json          JSONB,
        sort_order             INT NOT NULL DEFAULT 0,
        hidden_tests_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
        test_runner            TEXT,
        grading_json           JSONB
      );
      ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS schema_columns_json JSONB;

      CREATE TABLE IF NOT EXISTS eval_runs (
        run_id             TEXT PRIMARY KEY,
        suite_id           TEXT NOT NULL REFERENCES eval_suites(suite_id) ON DELETE CASCADE,
        status             TEXT NOT NULL DEFAULT 'queued'
                           CHECK (status IN ('queued', 'running', 'judging', 'completed', 'failed', 'canceled')),
        target_models_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        judge_model_id     TEXT,
        judge_mode         TEXT NOT NULL DEFAULT 'expert_blind'
                           CHECK (judge_mode IN ('expert_blind', 'deterministic_only')),
        max_turns          INT NOT NULL DEFAULT 6,
        max_budget_usd     DOUBLE PRECISION NOT NULL DEFAULT 2.0,
        total_trials       INT NOT NULL DEFAULT 0,
        completed_trials   INT NOT NULL DEFAULT 0,
        total_cost_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
        verdict_json       JSONB,
        created_by         TEXT NOT NULL,
        bu_id              TEXT,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at        TIMESTAMPTZ,
        settings_json      JSONB,
        attempts           INT NOT NULL DEFAULT 1,
        harness            TEXT NOT NULL DEFAULT 'builtin',
        harness_version    TEXT,
        runner_state       TEXT,
        runner_token_hash  TEXT,
        runner_token_expires_at TIMESTAMPTZ,
        runner_execution   TEXT,
        runner_seen_at     TIMESTAMPTZ,
        max_cost_per_attempt_usd DOUBLE PRECISION,
        status_reason      TEXT,
        recheck_meta_json  JSONB
      );

      CREATE TABLE IF NOT EXISTS eval_trials (
        trial_id            TEXT PRIMARY KEY,
        run_id              TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
        case_id             TEXT NOT NULL REFERENCES eval_cases(case_id) ON DELETE CASCADE,
        model_id            TEXT NOT NULL,
        status              TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped', 'budget_capped')),
        claimed_by          TEXT,
        heartbeat_at        TIMESTAMPTZ,
        served_model        TEXT,
        was_downgraded      BOOLEAN NOT NULL DEFAULT FALSE,
        model_armor_verdict TEXT,
        error_code          TEXT,
        block_category      TEXT,
        turns_count         INT NOT NULL DEFAULT 0,
        tool_calls_count    INT NOT NULL DEFAULT 0,
        tool_errors_count   INT NOT NULL DEFAULT 0,
        input_tokens        INT NOT NULL DEFAULT 0,
        cached_tokens       INT NOT NULL DEFAULT 0,
        output_tokens       INT NOT NULL DEFAULT 0,
        thinking_tokens     INT NOT NULL DEFAULT 0,
        cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0,
        latency_ms          DOUBLE PRECISION NOT NULL DEFAULT 0,
        ttft_ms             DOUBLE PRECISION,
        compile_passed      BOOLEAN,
        tests_passed        INT NOT NULL DEFAULT 0,
        tests_total         INT NOT NULL DEFAULT 0,
        hallucination_count INT NOT NULL DEFAULT 0,
        hallucinations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        deterministic_score DOUBLE PRECISION,
        judge_score         DOUBLE PRECISION,
        judge_rubric_json   JSONB,
        composite_score     DOUBLE PRECISION,
        final_diff          TEXT,
        final_output_text   TEXT,
        failure_reason      TEXT,
        effort              TEXT NOT NULL DEFAULT 'default',
        attempt             INT NOT NULL DEFAULT 1,
        setting_index       INT NOT NULL DEFAULT 0,
        steps_count         INT NOT NULL DEFAULT 0,
        observed_efforts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        tests_failed_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
        retry_count         INT NOT NULL DEFAULT 0,
        retry_cost_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
        running_cost_usd    DOUBLE PRECISION,
        explanation         TEXT,
        failure_code        TEXT,
        checks_json         JSONB,
        recheck_state       TEXT,
        recheck_claimed_by  TEXT,
        recheck_heartbeat_at TIMESTAMPTZ,
        recheck_retry_count INT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS eval_trial_turns (
        turn_id             TEXT PRIMARY KEY,
        trial_id            TEXT NOT NULL REFERENCES eval_trials(trial_id) ON DELETE CASCADE,
        turn_index          INT NOT NULL,
        request_id          TEXT,
        trace_id            TEXT,
        tool_calls_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
        tool_results_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
        input_tokens        INT NOT NULL DEFAULT 0,
        cached_tokens       INT NOT NULL DEFAULT 0,
        output_tokens       INT NOT NULL DEFAULT 0,
        thinking_tokens     INT NOT NULL DEFAULT 0,
        cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0,
        latency_ms          DOUBLE PRECISION NOT NULL DEFAULT 0,
        model_armor_verdict TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_created ON eval_suites (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_soc_exp ON eval_suites (contains_soc_prompt, expires_at);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_bu ON eval_suites (source_bu_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_cases_suite_order ON eval_cases (suite_id, sort_order ASC);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_runs_created ON eval_runs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_runs_suite ON eval_runs (suite_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_runs_bu_status ON eval_runs (bu_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_trials_run_status ON eval_trials (run_id, status);
      ALTER TABLE eval_suites ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_pg_eval_suites_active ON eval_suites (updated_at DESC, created_at DESC) WHERE archived_at IS NULL;
      DO $$
      DECLARE c_name TEXT;
      BEGIN
        FOR c_name IN
          SELECT conname FROM pg_constraint
          WHERE conrelid = 'eval_trials'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%status%'
            AND pg_get_constraintdef(oid) NOT LIKE '%budget_capped%'
        LOOP
          EXECUTE format('ALTER TABLE eval_trials DROP CONSTRAINT IF EXISTS %I', c_name);
        END LOOP;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'eval_trials'::regclass
            AND contype = 'c'
            AND conname = 'eval_trials_status_check'
            AND pg_get_constraintdef(oid) LIKE '%budget_capped%'
        ) THEN
          ALTER TABLE eval_trials ADD CONSTRAINT eval_trials_status_check
            CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error', 'skipped', 'budget_capped'));
        END IF;
      END $$;
      ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS hidden_tests_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS test_runner TEXT;
      ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS grading_json JSONB;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS settings_json JSONB;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 1;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS harness TEXT NOT NULL DEFAULT 'builtin';
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS harness_version TEXT;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_state TEXT;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_token_hash TEXT;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_token_expires_at TIMESTAMPTZ;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_execution TEXT;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS runner_seen_at TIMESTAMPTZ;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS max_cost_per_attempt_usd DOUBLE PRECISION;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS status_reason TEXT;
      ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS recheck_meta_json JSONB;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS effort TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS attempt INT NOT NULL DEFAULT 1;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS setting_index INT NOT NULL DEFAULT 0;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS steps_count INT NOT NULL DEFAULT 0;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS observed_efforts_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS tests_failed_json JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS retry_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS running_cost_usd DOUBLE PRECISION;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS explanation TEXT;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS failure_code TEXT;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS checks_json JSONB;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_state TEXT;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_claimed_by TEXT;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_heartbeat_at TIMESTAMPTZ;
      ALTER TABLE eval_trials ADD COLUMN IF NOT EXISTS recheck_retry_count INT NOT NULL DEFAULT 0;
      ALTER TABLE finops_events ADD COLUMN IF NOT EXISTS effort TEXT;
      DROP INDEX IF EXISTS idx_pg_eval_trials_run_case_model;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_eval_trials_attempt ON eval_trials (run_id, case_id, model_id, effort, attempt);
      CREATE INDEX IF NOT EXISTS idx_pg_eval_trials_recheck ON eval_trials (run_id, recheck_state) WHERE recheck_state IS NOT NULL;
      UPDATE eval_trials SET status = 'skipped', claimed_by = NULL
      WHERE status IN ('pending', 'running')
        AND run_id IN (SELECT run_id FROM eval_runs WHERE harness = 'builtin');
      UPDATE eval_runs
      SET status = 'failed', status_reason = '${EVAL_BUILTIN_ENDED_REASON}',
          finished_at = COALESCE(finished_at, NOW())
      WHERE harness = 'builtin' AND status IN ('queued', 'running', 'judging');
      CREATE INDEX IF NOT EXISTS idx_pg_eval_trial_turns_trial_idx ON eval_trial_turns (trial_id, turn_index ASC);

      CREATE TABLE IF NOT EXISTS ${PG_SCHEMA_META_TABLE} (
        id             TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `;
  }

  public static readonly CURRENT_SCHEMA_VERSION: string = computePgSchemaVersion(
    `${PgControlPlaneRepository.buildSchemaDdl()}\n-- backfill:${PG_SCHEMA_BACKFILL_VERSION}`,
  );

  private async readSchemaState(
    client?: PoolClient,
  ): Promise<{ hasOrganizations: boolean; hasMeta: boolean; version: string | null }> {
    const exec = (sql: string, params?: unknown[]) =>
      client ? client.query<PgRow>(sql, params) : this.pool.query<PgRow>(sql, params);
    const existsRes = await exec(
      `SELECT
         to_regclass(format('%I.%I', current_schema(), 'organizations')) IS NOT NULL AS has_orgs,
         to_regclass(format('%I.%I', current_schema(), $1::text)) IS NOT NULL AS has_meta`,
      [PG_SCHEMA_META_TABLE],
    );
    const hasOrganizations = toBool(existsRes.rows[0]?.has_orgs);
    const hasMeta = toBool(existsRes.rows[0]?.has_meta);
    if (!hasMeta) {
      return { hasOrganizations, hasMeta, version: null };
    }
    try {
      const verRes = await exec(
        `SELECT schema_version FROM ${PG_SCHEMA_META_TABLE} WHERE id = 'default' LIMIT 1`,
      );
      const raw = verRes.rows[0]?.schema_version;
      return {
        hasOrganizations,
        hasMeta,
        version: typeof raw === 'string' && raw.trim() ? raw.trim() : null,
      };
    } catch (err) {
      if (getPgErrorCode(err) === '42P01') {
        return { hasOrganizations, hasMeta: false, version: null };
      }
      throw err;
    }
  }

  private shouldSkipSchemaInit(
    state: { hasOrganizations: boolean; hasMeta: boolean; version: string | null },
    opts: { skipSchemaInit: boolean; skipIfVersionMatches: boolean; targetVersion: string },
  ): boolean {
    if (opts.skipSchemaInit && state.hasOrganizations) {
      if (state.version === opts.targetVersion) {
        return true;
      }
      console.warn(
        `[PgControlPlaneRepository] Running schema init despite skipSchemaInit=true because schema version differs; recorded=${state.version ?? 'none'}, expected=${opts.targetVersion}.`,
      );
      return false;
    }
    return opts.skipIfVersionMatches && state.version === opts.targetVersion;
  }

  public async init(opts?: RepositoryInitOptions): Promise<void> {
    const skipSchemaInit =
      opts?.skipSchemaInit ?? process.env.SKIP_SCHEMA_INIT?.trim().toLowerCase() === 'true';
    const skipIfVersionMatches = opts?.skipIfVersionMatches ?? true;
    const rawLockTimeout = opts?.lockTimeoutMs ?? DEFAULT_PG_INIT_LOCK_TIMEOUT_MS;
    const lockTimeoutMs =
      Number.isFinite(rawLockTimeout) && rawLockTimeout > 0
        ? Math.max(10, Math.floor(rawLockTimeout))
        : DEFAULT_PG_INIT_LOCK_TIMEOUT_MS;
    const retryDelaysMs = opts?.retryDelaysMs ?? DEFAULT_PG_INIT_RETRY_DELAYS_MS;
    const maxAttempts = retryDelaysMs.length + 1;
    const targetVersion = PgControlPlaneRepository.CURRENT_SCHEMA_VERSION;
    const skipOpts = { skipSchemaInit, skipIfVersionMatches, targetVersion };

    const outerTx = this.txClient.getStore();
    const outerBootstrap = this.bootstrapLockClient.getStore();
    if (skipSchemaInit || skipIfVersionMatches) {
      const initialState = await this.readSchemaState(outerTx ?? outerBootstrap);
      if (this.shouldSkipSchemaInit(initialState, skipOpts)) {
        return;
      }
    }

    const ddl = PgControlPlaneRepository.buildSchemaDdl();

    const runSchemaAttempt = async (client: PoolClient, manageTx: boolean): Promise<void> => {
      const runBody = async (): Promise<void> => {
        await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
        const preMigrationAllowanceColRes = await client.query<PgRow>(
          `SELECT 1 AS ok
           FROM information_schema.columns
           WHERE table_schema = current_schema()
             AND table_name = 'budget_policies'
             AND column_name = 'allowance_source'`,
        );
        const addedAllowanceSourceCol = preMigrationAllowanceColRes.rows.length === 0;
        await client.query(ddl);

      // Backfill primary `idp_sources` row from existing `idp_config` if `idp_sources` is empty
      const sourceCountRes = await this.query('SELECT COUNT(*)::int AS cnt FROM idp_sources');
      if (toNum(sourceCountRes.rows[0]?.cnt, 0) === 0) {
        const cfgRes = await this.query("SELECT * FROM idp_config WHERE id = 'default'");
        if (cfgRes.rows[0]) {
          await this.syncPrimaryIdpSourceFromConfig(mapIdpConfigRow(cfgRes.rows[0]));
        }
      }

      // Backfill default primary `user_identities` rows for existing `users` (idempotent)
      const usersMissingIdentityRes = await this.query(
        `SELECT u.user_id, u.idp_provider, u.idp_subject, u.email,
                u.authoritative_source_id, u.last_idp_sync_at, u.created_at, u.updated_at
         FROM users u
         LEFT JOIN user_identities ui
           ON ui.idp_provider = u.idp_provider AND ui.idp_subject = u.idp_subject
         WHERE ui.identity_id IS NULL`,
      );
      if (usersMissingIdentityRes.rows.length > 0) {
        const nowIso = new Date().toISOString();
        const defaultSourceCache = new Map<IdpProvider, string | null>();
        const identityIds: string[] = [];
        const userIds: string[] = [];
        const sourceIds: Array<string | null> = [];
        const providers: string[] = [];
        const subjects: string[] = [];
        const emails: string[] = [];
        const lastSeenAts: string[] = [];
        const createdAts: string[] = [];
        const updatedAts: string[] = [];
        for (const u of usersMissingIdentityRes.rows) {
          const provider = String(u.idp_provider) as IdpProvider;
          let resolvedSourceId = toNullStr(u.authoritative_source_id);
          if (!resolvedSourceId) {
            if (!defaultSourceCache.has(provider)) {
              defaultSourceCache.set(provider, await this.findDefaultSourceIdForProvider(provider));
            }
            resolvedSourceId = defaultSourceCache.get(provider) ?? null;
          }
          const createdAt = toNullIso(u.created_at) ?? nowIso;
          const updatedAt = toNullIso(u.updated_at) ?? createdAt;
          const lastSeenAt = toNullIso(u.last_idp_sync_at) ?? updatedAt;
          identityIds.push(crypto.randomUUID());
          userIds.push(String(u.user_id));
          sourceIds.push(resolvedSourceId);
          providers.push(provider);
          subjects.push(String(u.idp_subject));
          emails.push(String(u.email).toLowerCase());
          lastSeenAts.push(lastSeenAt);
          createdAts.push(createdAt);
          updatedAts.push(updatedAt);
        }
        await this.query(
          `INSERT INTO user_identities (
             identity_id, user_id, source_id, idp_provider, idp_subject,
             external_email, email_verified, is_authoritative, status,
             last_groups_json, last_seen_at, created_at, updated_at
           )
           SELECT
             t.identity_id, t.user_id, t.source_id, t.idp_provider, t.idp_subject,
             t.external_email, TRUE, TRUE, 'active',
             '[]'::jsonb, t.last_seen_at, t.created_at, t.updated_at
           FROM unnest(
             $1::text[], $2::uuid[], $3::text[], $4::text[], $5::text[],
             $6::text[], $7::timestamptz[], $8::timestamptz[], $9::timestamptz[]
           ) AS t(identity_id, user_id, source_id, idp_provider, idp_subject, external_email, last_seen_at, created_at, updated_at)
           ON CONFLICT (idp_provider, idp_subject) DO NOTHING`,
          [
            identityIds,
            userIds,
            sourceIds,
            providers,
            subjects,
            emails,
            lastSeenAts,
            createdAts,
            updatedAts,
          ],
        );
      }

      // Backfill default primary `user_team_memberships` rows for existing `users` (idempotent)
      const usersMissingPrimaryMemRes = await this.query(
        `SELECT u.user_id, u.org_id, u.bu_id, u.team_id, u.created_at, u.updated_at
         FROM users u
         LEFT JOIN user_team_memberships utm
           ON utm.user_id = u.user_id AND utm.membership_type = 'primary'
         WHERE utm.membership_id IS NULL`,
      );
      if (usersMissingPrimaryMemRes.rows.length > 0) {
        const nowIso = new Date().toISOString();
        const memIds: string[] = [];
        const userIds: string[] = [];
        const orgIds: string[] = [];
        const buIds: string[] = [];
        const teamIds: string[] = [];
        const createdAts: string[] = [];
        const updatedAts: string[] = [];
        for (const u of usersMissingPrimaryMemRes.rows) {
          const createdAt = toNullIso(u.created_at) ?? nowIso;
          const updatedAt = toNullIso(u.updated_at) ?? createdAt;
          memIds.push(crypto.randomUUID());
          userIds.push(String(u.user_id));
          orgIds.push(String(u.org_id));
          buIds.push(String(u.bu_id));
          teamIds.push(String(u.team_id));
          createdAts.push(createdAt);
          updatedAts.push(updatedAt);
        }
        await this.query(
          `INSERT INTO user_team_memberships (
             membership_id, user_id, org_id, bu_id, team_id,
             membership_type, scope_role, source, idp_mapping_id,
             created_at, updated_at
           )
           SELECT
             t.membership_id, t.user_id, t.org_id, t.bu_id, t.team_id,
             'primary', NULL, 'manual', NULL,
             t.created_at, t.updated_at
           FROM unnest(
             $1::text[], $2::uuid[], $3::text[], $4::text[], $5::text[],
             $6::timestamptz[], $7::timestamptz[]
           ) AS t(membership_id, user_id, org_id, bu_id, team_id, created_at, updated_at)
           ON CONFLICT DO NOTHING`,
          [memIds, userIds, orgIds, buIds, teamIds, createdAts, updatedAts],
        );
      }

      // Safe idempotent startup backfill for cascading developer allowances:
      // 1. Seed org policy default member allowances from ops_settings when all three columns are NULL.
      const opsBackfillRes = await this.query("SELECT * FROM ops_settings WHERE id = 'default'");
      const opsForBackfill = opsBackfillRes.rows[0] ? mapOpsRow(opsBackfillRes.rows[0]) : null;
      const seedDaily = opsForBackfill?.defaultUserDailyUsdLimit ?? DEFAULT_MEMBER_DAILY_USD_LIMIT;
      const seedMonthly = opsForBackfill?.defaultUserMonthlyUsdLimit ?? DEFAULT_MEMBER_MONTHLY_USD_LIMIT;
      const orgSeedRes = await this.query(
        `UPDATE budget_policies
         SET default_member_daily_usd_limit = $1,
             default_member_monthly_usd_limit = $2,
             default_member_monthly_uncapped = FALSE
         WHERE scope_type = 'org'
           AND default_member_daily_usd_limit IS NULL
           AND default_member_monthly_usd_limit IS NULL
           AND default_member_monthly_uncapped IS NULL`,
        [seedDaily, seedMonthly],
      );
      const orgPoliciesSeeded = orgSeedRes.rowCount ?? 0;

      // 2. Preserve any existing user's customized cap as `allowance_source = 'custom'`
      //    when migrating or backfilling, so no customized user cap is ever overwritten silently.
      if (addedAllowanceSourceCol || orgPoliciesSeeded > 0) {
        const [allPolicyRes, allUsersRes] = await Promise.all([
          this.query('SELECT * FROM budget_policies'),
          this.query('SELECT user_id, org_id, bu_id, team_id FROM users'),
        ]);
        const mappedPolicies = allPolicyRes.rows.map(mapPolicyRow);
        const policyByKey = new Map(
          mappedPolicies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]),
        );
        const customPolicyIds: string[] = [];
        for (const u of allUsersRes.rows) {
          const userId = String(u.user_id);
          const userPol = policyByKey.get(`user:${userId}`);
          if (!userPol || userPol.allowanceSource === 'custom') continue;
          const resolved = resolveEffectiveMemberAllowance({
            teamPolicy: policyByKey.get(`team:${String(u.team_id)}`) ?? null,
            buPolicy: policyByKey.get(`bu:${String(u.bu_id)}`) ?? null,
            orgPolicy: policyByKey.get(`org:${String(u.org_id)}`) ?? null,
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
        if (customPolicyIds.length > 0) {
          await this.query(
            "UPDATE budget_policies SET allowance_source = 'custom' WHERE policy_id = ANY($1::uuid[])",
            [customPolicyIds],
          );
        }
      }

        await client.query(
          `INSERT INTO ${PG_SCHEMA_META_TABLE} (id, schema_version, updated_at)
           VALUES ('default', $1, NOW())
           ON CONFLICT (id) DO UPDATE SET
             schema_version = EXCLUDED.schema_version,
             updated_at = NOW()`,
          [targetVersion],
        );
      };

      if (!manageTx) {
        await runBody();
        return;
      }
      await client.query('BEGIN');
      try {
        await this.txClient.run(client, runBody);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    };

    await this.withBootstrapLock(async () => {
      const lockClient = this.bootstrapLockClient.getStore()!;
      const activeTx = this.txClient.getStore();
      if (skipSchemaInit || skipIfVersionMatches) {
        const lockedState = await this.readSchemaState(activeTx ?? lockClient);
        if (this.shouldSkipSchemaInit(lockedState, skipOpts)) {
          return;
        }
      }

      const client = activeTx ?? lockClient;
      const manageTx = !activeTx;
      const attempts = manageTx ? maxAttempts : 1;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          await runSchemaAttempt(client, manageTx);
          return;
        } catch (err) {
          if (getPgErrorCode(err) === '55P03' && attempt < attempts) {
            const delayMs = Math.max(0, retryDelaysMs[attempt - 1] ?? 0);
            console.warn(
              `[PgControlPlaneRepository] Schema init lock timeout (55P03) on attempt ${attempt}/${attempts}; retrying in ${delayMs}ms.`,
            );
            if (delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            continue;
          }
          throw err;
        }
      }
    });
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }

  public async isEmpty(): Promise<boolean> {
    const res = await this.query('SELECT COUNT(*)::int AS cnt FROM organizations');
    return toNum(res.rows[0]?.cnt, 0) === 0;
  }

  public async resetAllControlPlaneTables(): Promise<void> {
    await this.withTransaction(async () => {
      await this.query("SET LOCAL app.allow_audit_purge = 'on'");
      // NOTE: `admin_audit_events` is intentionally preserved (append-only audit trail).
      await this.query(`
        TRUNCATE TABLE
          eval_trial_turns,
          eval_trials,
          eval_runs,
          eval_cases,
          eval_suites,
          saml_assertion_replays,
          revocation_outbox,
          access_review_items,
          access_reviews,
          admin_api_tokens,
          billing_period_closures,
          commitment_pools,
          model_pricing_history,
          budget_counter_snapshots,
          alert_channel_deliveries,
          budget_alerts,
          finops_anomalies,
          trace_spans,
          soc_case_triage,
          soc_audit_events,
          tool_usage_events,
          finops_events,
          topup_requests,
          partner_sso_codes,
          partner_assertion_jtis,
          partner_federation_configs,
          broker_enrollments,
          enrolled_devices,
          issued_keys,
          budget_policies,
          service_accounts,
          user_team_memberships,
          user_identities,
          idp_group_mappings,
          users,
          teams,
          business_units,
          deleted_bu_labels,
          organizations,
          onboarding_state,
          ops_settings,
          idp_sources,
          idp_config,
          model_catalog,
          provider_credentials
        CASCADE
      `);
    });
  }

  // Organizations
  public async listOrganizations(): Promise<Organization[]> {
    const res = await this.query('SELECT * FROM organizations ORDER BY created_at ASC, org_id ASC');
    return res.rows.map(mapOrgRow);
  }

  public async getOrganization(orgId: string): Promise<Organization | null> {
    const res = await this.query('SELECT * FROM organizations WHERE org_id = $1', [orgId]);
    return res.rows[0] ? mapOrgRow(res.rows[0]) : null;
  }

  public async createOrganization(input: CreateOrgInput): Promise<Organization> {
    const orgId = input.orgId?.trim() || slugify('org', input.name);
    const res = await this.query(
      `INSERT INTO organizations (org_id, name, cost_center, active)
       VALUES ($1, $2, $3, TRUE) RETURNING *`,
      [orgId, input.name, input.costCenter ?? null],
    );
    return mapOrgRow(res.rows[0]);
  }

  public async updateOrganization(
    orgId: string,
    input: UpdateOrgInput,
  ): Promise<Organization | null> {
    const existing = await this.getOrganization(orgId);
    if (!existing) return null;
    const res = await this.query(
      `UPDATE organizations
       SET name = $1, cost_center = $2, active = $3, updated_at = NOW()
       WHERE org_id = $4 RETURNING *`,
      [
        input.name ?? existing.name,
        input.costCenter !== undefined ? input.costCenter : existing.costCenter,
        input.active ?? existing.active,
        orgId,
      ],
    );
    return res.rows[0] ? mapOrgRow(res.rows[0]) : null;
  }

  public async deleteOrganization(orgId: string): Promise<boolean> {
    return this.withTransaction(async () => {
      await this.query(
        "DELETE FROM budget_policies WHERE scope_type = 'org' AND scope_id = $1",
        [orgId],
      );
      const res = await this.query('DELETE FROM organizations WHERE org_id = $1', [orgId]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  // Business Units
  public async listBusinessUnits(orgId?: string): Promise<BusinessUnit[]> {
    const res = orgId
      ? await this.query(
          'SELECT * FROM business_units WHERE org_id = $1 ORDER BY created_at ASC',
          [orgId],
        )
      : await this.query('SELECT * FROM business_units ORDER BY created_at ASC');
    return res.rows.map(mapBuRow);
  }

  public async getBusinessUnit(buId: string): Promise<BusinessUnit | null> {
    const res = await this.query('SELECT * FROM business_units WHERE bu_id = $1', [buId]);
    return res.rows[0] ? mapBuRow(res.rows[0]) : null;
  }

  public async createBusinessUnit(input: CreateBUInput): Promise<BusinessUnit> {
    const buId = input.buId?.trim() || slugify('bu', input.name);
    const res = await this.query(
      `INSERT INTO business_units (bu_id, org_id, name, cost_center, bu_admin_email, active)
       VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING *`,
      [buId, input.orgId, input.name, input.costCenter ?? null, input.buAdminEmail ?? null],
    );
    return mapBuRow(res.rows[0]);
  }

  public async updateBusinessUnit(
    buId: string,
    input: UpdateBUInput,
  ): Promise<BusinessUnit | null> {
    const existing = await this.getBusinessUnit(buId);
    if (!existing) return null;
    const res = await this.query(
      `UPDATE business_units
       SET name = $1, cost_center = $2, bu_admin_email = $3, active = $4, updated_at = NOW()
       WHERE bu_id = $5 RETURNING *`,
      [
        input.name ?? existing.name,
        input.costCenter !== undefined ? input.costCenter : existing.costCenter,
        input.buAdminEmail !== undefined ? input.buAdminEmail : existing.buAdminEmail,
        input.active ?? existing.active,
        buId,
      ],
    );
    return res.rows[0] ? mapBuRow(res.rows[0]) : null;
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
      let reassignedTeams = 0;
      let reassignedUsers = 0;
      let reassignedMappings = 0;
      let reassignedServiceAccounts = 0;
      let affectedUserIds: string[] = [];
      let affectedServiceAccountIds: string[] = [];

      // Archive BU cost-center label before deleting so Chargeback preserves historical attribution
      await this.query(
        `INSERT INTO deleted_bu_labels (bu_id, org_id, name, cost_center, deleted_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (bu_id) DO UPDATE SET
           org_id = EXCLUDED.org_id,
           name = EXCLUDED.name,
           cost_center = EXCLUDED.cost_center,
           deleted_at = EXCLUDED.deleted_at`,
        [
          existing.buId,
          existing.orgId,
          existing.name,
          (existing.costCenter ?? '').trim() || 'UNASSIGNED',
        ],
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
        const [userRows, memUserRows, saRows] = await Promise.all([
          this.query('SELECT user_id::text AS user_id FROM users WHERE bu_id = $1', [buId]),
          this.query(
            'SELECT DISTINCT user_id::text AS user_id FROM user_team_memberships WHERE bu_id = $1',
            [buId],
          ),
          this.query('SELECT sa_id FROM service_accounts WHERE bu_id = $1', [buId]),
        ]);
        affectedUserIds = Array.from(
          new Set([
            ...userRows.rows.map((r) => String(r.user_id)),
            ...memUserRows.rows.map((r) => String(r.user_id)),
          ]),
        );
        affectedServiceAccountIds = saRows.rows.map((r) => String(r.sa_id));

        // CRITICAL: Reassign service_accounts BEFORE deleting BU so ON DELETE CASCADE never wipes workloads
        const saRes = await this.query(
          'UPDATE service_accounts SET bu_id = $1, org_id = $2, updated_at = NOW() WHERE bu_id = $3',
          [targetBu.buId, targetBu.orgId, buId],
        );
        reassignedServiceAccounts = saRes.rowCount ?? 0;

        const teamsRes = await this.query(
          'UPDATE teams SET bu_id = $1, org_id = $2, updated_at = NOW() WHERE bu_id = $3',
          [targetBu.buId, targetBu.orgId, buId],
        );
        reassignedTeams = teamsRes.rowCount ?? 0;

        const usersRes = await this.query(
          'UPDATE users SET bu_id = $1, org_id = $2, updated_at = NOW() WHERE bu_id = $3',
          [targetBu.buId, targetBu.orgId, buId],
        );
        reassignedUsers = usersRes.rowCount ?? 0;

        await this.query(
          'UPDATE user_team_memberships SET bu_id = $1, org_id = $2, updated_at = NOW() WHERE bu_id = $3',
          [targetBu.buId, targetBu.orgId, buId],
        );

        const mappingsRes = await this.query(
          'UPDATE idp_group_mappings SET bu_id = $1, org_id = $2 WHERE bu_id = $3',
          [targetBu.buId, targetBu.orgId, buId],
        );
        reassignedMappings = mappingsRes.rowCount ?? 0;

        await this.query(
          "UPDATE topup_requests SET scope_id = $1 WHERE scope_type = 'bu' AND scope_id = $2 AND status = 'pending'",
          [targetBu.buId, buId],
        );
      } else {
        await this.query('DELETE FROM user_team_memberships WHERE bu_id = $1', [buId]);
        await this.query(
          `UPDATE topup_requests
           SET status = 'rejected', approver_email = 'system:scope_deleted',
               decision_note = 'Business unit deleted', decided_at = NOW()
           WHERE scope_type = 'bu' AND scope_id = $1 AND status = 'pending'`,
          [buId],
        );
      }

      await this.query(
        "DELETE FROM budget_policies WHERE scope_type = 'bu' AND scope_id = $1",
        [buId],
      );
      const deleteRes = await this.query('DELETE FROM business_units WHERE bu_id = $1', [buId]);

      return {
        deleted: (deleteRes.rowCount ?? 0) > 0,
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

    const [
      childTeamRes,
      userCountRes,
      secMemRes,
      mappingRes,
      saRes,
      pendingTopupRes,
    ] = await Promise.all([
      this.query('SELECT COUNT(*)::int AS cnt FROM teams WHERE bu_id = $1', [buId]),
      this.query('SELECT status, COUNT(*)::int AS cnt FROM users WHERE bu_id = $1 GROUP BY status', [buId]),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM user_team_memberships WHERE bu_id = $1 AND membership_type = 'secondary'",
        [buId],
      ),
      this.query('SELECT COUNT(*)::int AS cnt FROM idp_group_mappings WHERE bu_id = $1', [buId]),
      this.query('SELECT COUNT(*)::int AS cnt FROM service_accounts WHERE bu_id = $1', [buId]),
      this.query(
        `SELECT COUNT(*)::int AS cnt FROM topup_requests
         WHERE status = 'pending'
           AND ((scope_type = 'bu' AND scope_id = $1)
             OR (scope_type = 'team' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = $1)))`,
        [buId],
      ),
    ]);

    let userCount = 0;
    let activeUserCount = 0;
    let offboardedUserCount = 0;
    for (const r of userCountRes.rows) {
      const cnt = Math.round(toNum(r.cnt, 0));
      userCount += cnt;
      const st = String(r.status ?? '');
      if (st === 'active') activeUserCount += cnt;
      else if (st === 'offboarded') offboardedUserCount += cnt;
    }

    const childTeamCount = Math.round(toNum(childTeamRes.rows[0]?.cnt, 0));
    const secondaryMembershipCount = Math.round(toNum(secMemRes.rows[0]?.cnt, 0));
    const idpMappingCount = Math.round(toNum(mappingRes.rows[0]?.cnt, 0));
    const serviceAccountCount = Math.round(toNum(saRes.rows[0]?.cnt, 0));
    const pendingTopupCount = Math.round(toNum(pendingTopupRes.rows[0]?.cnt, 0));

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
    const res = await this.query(
      'SELECT bu_id, org_id, name, cost_center, deleted_at FROM deleted_bu_labels ORDER BY deleted_at DESC',
    );
    return res.rows.map((r) => ({
      buId: String(r.bu_id),
      orgId: String(r.org_id),
      name: String(r.name),
      costCenter: String(r.cost_center ?? 'UNASSIGNED'),
      deletedAt: toIso(r.deleted_at),
    }));
  }

  // Teams
  public async listTeams(buId?: string): Promise<Team[]> {
    const res = buId
      ? await this.query('SELECT * FROM teams WHERE bu_id = $1 ORDER BY created_at ASC', [
          buId,
        ])
      : await this.query('SELECT * FROM teams ORDER BY created_at ASC');
    return res.rows.map(mapTeamRow);
  }

  public async getTeam(teamId: string): Promise<Team | null> {
    const res = await this.query('SELECT * FROM teams WHERE team_id = $1', [teamId]);
    return res.rows[0] ? mapTeamRow(res.rows[0]) : null;
  }

  public async createTeam(input: CreateTeamInput): Promise<Team> {
    const teamId = input.teamId?.trim() || slugify('team', input.name);
    const res = await this.query(
      `INSERT INTO teams (team_id, bu_id, org_id, name, manager_email, litellm_team_id, active, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7::timestamptz) RETURNING *`,
      [
        teamId,
        input.buId,
        input.orgId,
        input.name,
        input.managerEmail,
        input.litellmTeamId ?? `lt-${teamId}`,
        input.expiresAt ?? null,
      ],
    );
    return mapTeamRow(res.rows[0]);
  }

  public async updateTeam(teamId: string, input: UpdateTeamInput): Promise<Team | null> {
    return this.withTransaction(async () => {
      const existing = await this.getTeam(teamId);
      if (!existing) return null;
      const nextBuId = input.buId ?? existing.buId;
      const movedBu = nextBuId !== existing.buId;
      const prevBu = movedBu ? await this.getBusinessUnit(existing.buId) : null;
      const nowIso = new Date().toISOString();
      const movedFromBuId = movedBu ? existing.buId : (existing.movedFromBuId ?? null);
      const movedFromBuName = movedBu ? (prevBu?.name ?? null) : (existing.movedFromBuName ?? null);
      const movedAt = movedBu ? nowIso : (existing.movedAt ?? null);
      const res = await this.query(
        `UPDATE teams
         SET bu_id = $1, name = $2, manager_email = $3, litellm_team_id = $4, active = $5,
             expires_at = $6::timestamptz, moved_from_bu_id = $7, moved_from_bu_name = $8,
             moved_at = $9::timestamptz, updated_at = NOW()
         WHERE team_id = $10 RETURNING *`,
        [
          nextBuId,
          input.name ?? existing.name,
          input.managerEmail ?? existing.managerEmail,
          input.litellmTeamId !== undefined ? input.litellmTeamId : existing.litellmTeamId,
          input.active ?? existing.active,
          input.expiresAt !== undefined ? input.expiresAt : (existing.expiresAt ?? null),
          movedFromBuId,
          movedFromBuName,
          movedAt,
          teamId,
        ],
      );
      if (nextBuId !== existing.buId) {
        await this.query('UPDATE users SET bu_id = $1, updated_at = NOW() WHERE team_id = $2', [
          nextBuId,
          teamId,
        ]);
        await this.query('UPDATE idp_group_mappings SET bu_id = $1 WHERE team_id = $2', [
          nextBuId,
          teamId,
        ]);
        await this.query(
          'UPDATE user_team_memberships SET bu_id = $1, updated_at = NOW() WHERE team_id = $2',
          [nextBuId, teamId],
        );
        await this.query(
          'UPDATE service_accounts SET bu_id = $1, updated_at = NOW() WHERE team_id = $2',
          [nextBuId, teamId],
        );
      }
      return res.rows[0] ? mapTeamRow(res.rows[0]) : null;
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
      let reassignedUsers = 0;
      let reassignedMappings = 0;
      let reassignedServiceAccounts = 0;
      let affectedUserIds: string[] = [];
      let affectedServiceAccountIds: string[] = [];

      const memUserRes = await this.query(
        'SELECT DISTINCT user_id::text AS user_id FROM user_team_memberships WHERE team_id = $1',
        [teamId],
      );

      const targetTeamId = options?.reassignToTeamId?.trim();
      if (targetTeamId) {
        if (targetTeamId === teamId) {
          throw new Error('Cannot reassign team to itself');
        }
        const targetTeam = await this.getTeam(targetTeamId);
        if (!targetTeam) {
          throw new Error(`Target team '${targetTeamId}' not found`);
        }
        const [userRows, saRows] = await Promise.all([
          this.query('SELECT user_id::text AS user_id FROM users WHERE team_id = $1', [teamId]),
          this.query('SELECT sa_id FROM service_accounts WHERE team_id = $1', [teamId]),
        ]);
        affectedUserIds = Array.from(
          new Set([
            ...userRows.rows.map((r) => String(r.user_id)),
            ...memUserRes.rows.map((r) => String(r.user_id)),
          ]),
        );
        affectedServiceAccountIds = saRows.rows.map((r) => String(r.sa_id));

        // CRITICAL: Reassign service_accounts BEFORE deleting Team so ON DELETE CASCADE never wipes workloads
        const saRes = await this.query(
          'UPDATE service_accounts SET team_id = $1, bu_id = $2, org_id = $3, updated_at = NOW() WHERE team_id = $4',
          [targetTeam.teamId, targetTeam.buId, targetTeam.orgId, teamId],
        );
        reassignedServiceAccounts = saRes.rowCount ?? 0;

        const usersRes = await this.query(
          'UPDATE users SET team_id = $1, bu_id = $2, org_id = $3, updated_at = NOW() WHERE team_id = $4',
          [targetTeam.teamId, targetTeam.buId, targetTeam.orgId, teamId],
        );
        reassignedUsers = usersRes.rowCount ?? 0;

        // Migrate user_team_memberships safely without colliding on UNIQUE (user_id, team_id)
        const teamMemRes = await this.query(
          'SELECT membership_id, user_id::text AS user_id, membership_type FROM user_team_memberships WHERE team_id = $1',
          [teamId],
        );
        if (teamMemRes.rows.length > 0) {
          const existingTargetByUser = new Map<
            string,
            { membershipId: string; membershipType: string }
          >();
          const memUserIds = Array.from(
            new Set(teamMemRes.rows.map((m) => String(m.user_id))),
          ).filter(isUuid);
          if (memUserIds.length > 0) {
            const targetRows = await this.query(
              `SELECT membership_id, user_id::text AS user_id, membership_type
               FROM user_team_memberships
               WHERE team_id = $1 AND user_id = ANY($2::uuid[])`,
              [targetTeam.teamId, memUserIds],
            );
            for (const tr of targetRows.rows) {
              existingTargetByUser.set(String(tr.user_id), {
                membershipId: String(tr.membership_id),
                membershipType: String(tr.membership_type),
              });
            }
          }
          const deleteIds: string[] = [];
          const moveIds: string[] = [];
          for (const mem of teamMemRes.rows) {
            const memId = String(mem.membership_id);
            const uid = String(mem.user_id);
            const memType = String(mem.membership_type);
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
          if (deleteIds.length > 0) {
            await this.query(
              'DELETE FROM user_team_memberships WHERE membership_id = ANY($1::text[])',
              [deleteIds],
            );
          }
          if (moveIds.length > 0) {
            await this.query(
              `UPDATE user_team_memberships
               SET team_id = $1, bu_id = $2, org_id = $3, updated_at = NOW()
               WHERE membership_id = ANY($4::text[])`,
              [targetTeam.teamId, targetTeam.buId, targetTeam.orgId, moveIds],
            );
          }
        }

        const mappingsRes = await this.query(
          'UPDATE idp_group_mappings SET team_id = $1, bu_id = $2, org_id = $3 WHERE team_id = $4',
          [targetTeam.teamId, targetTeam.buId, targetTeam.orgId, teamId],
        );
        reassignedMappings = mappingsRes.rowCount ?? 0;

        await this.query(
          'UPDATE idp_config SET default_team_id = $1, updated_at = NOW() WHERE default_team_id = $2',
          [targetTeam.teamId, teamId],
        );
        await this.query(
          'UPDATE idp_sources SET default_team_id = $1, updated_at = NOW() WHERE default_team_id = $2',
          [targetTeam.teamId, teamId],
        );
        await this.query(
          'UPDATE partner_federation_configs SET default_team_id = $1, updated_at = NOW() WHERE default_team_id = $2',
          [targetTeam.teamId, teamId],
        );
        await this.query(
          "UPDATE topup_requests SET scope_id = $1 WHERE scope_type = 'team' AND scope_id = $2 AND status = 'pending'",
          [targetTeam.teamId, teamId],
        );
      } else {
        affectedUserIds = memUserRes.rows.map((r) => String(r.user_id));
        await this.query('DELETE FROM user_team_memberships WHERE team_id = $1', [teamId]);
        await this.query(
          'UPDATE idp_config SET default_team_id = NULL, updated_at = NOW() WHERE default_team_id = $1',
          [teamId],
        );
        await this.query(
          'UPDATE idp_sources SET default_team_id = NULL, updated_at = NOW() WHERE default_team_id = $1',
          [teamId],
        );
        await this.query(
          'UPDATE partner_federation_configs SET default_team_id = NULL, updated_at = NOW() WHERE default_team_id = $1',
          [teamId],
        );
        await this.query(
          `UPDATE topup_requests
           SET status = 'rejected', approver_email = 'system:scope_deleted',
               decision_note = 'Team deleted', decided_at = NOW()
           WHERE scope_type = 'team' AND scope_id = $1 AND status = 'pending'`,
          [teamId],
        );
      }

      // Prune deleted teamId from model_catalog.pilot_team_ids_json
      const pilotModelsRes = await this.query(
        'SELECT model_id, pilot_team_ids_json FROM model_catalog WHERE pilot_team_ids_json IS NOT NULL',
      );
      for (const m of pilotModelsRes.rows) {
        const list = parseJson<string[]>(m.pilot_team_ids_json, []);
        if (list.includes(teamId)) {
          const pruned = list.filter((id) => id !== teamId);
          await this.query(
            'UPDATE model_catalog SET pilot_team_ids_json = $1::jsonb, updated_at = NOW() WHERE model_id = $2',
            [JSON.stringify(pruned), String(m.model_id)],
          );
        }
      }

      // Prune deleted teamId from partner_federation_configs.allowed_team_ids_json
      const partnersRes = await this.query(
        'SELECT partner_id, allowed_team_ids_json FROM partner_federation_configs WHERE allowed_team_ids_json IS NOT NULL',
      );
      for (const p of partnersRes.rows) {
        const list = parseJson<string[]>(p.allowed_team_ids_json, []);
        if (list.includes(teamId)) {
          const pruned = list.filter((id) => id !== teamId);
          await this.query(
            'UPDATE partner_federation_configs SET allowed_team_ids_json = $1::jsonb, updated_at = NOW() WHERE partner_id = $2',
            [JSON.stringify(pruned), String(p.partner_id)],
          );
        }
      }

      await this.query(
        "DELETE FROM budget_policies WHERE scope_type = 'team' AND scope_id = $1",
        [teamId],
      );
      const deleteRes = await this.query('DELETE FROM teams WHERE team_id = $1', [teamId]);

      return {
        deleted: (deleteRes.rowCount ?? 0) > 0,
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

    const [userCountRes, secMemRes, mappingRes, saRes, pendingTopupRes] = await Promise.all([
      this.query('SELECT status, COUNT(*)::int AS cnt FROM users WHERE team_id = $1 GROUP BY status', [teamId]),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM user_team_memberships WHERE team_id = $1 AND membership_type = 'secondary'",
        [teamId],
      ),
      this.query('SELECT COUNT(*)::int AS cnt FROM idp_group_mappings WHERE team_id = $1', [teamId]),
      this.query('SELECT COUNT(*)::int AS cnt FROM service_accounts WHERE team_id = $1', [teamId]),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM topup_requests WHERE scope_type = 'team' AND scope_id = $1 AND status = 'pending'",
        [teamId],
      ),
    ]);

    let userCount = 0;
    let activeUserCount = 0;
    let offboardedUserCount = 0;
    for (const r of userCountRes.rows) {
      const cnt = Math.round(toNum(r.cnt, 0));
      userCount += cnt;
      const st = String(r.status ?? '');
      if (st === 'active') activeUserCount += cnt;
      else if (st === 'offboarded') offboardedUserCount += cnt;
    }

    const secondaryMembershipCount = Math.round(toNum(secMemRes.rows[0]?.cnt, 0));
    const idpMappingCount = Math.round(toNum(mappingRes.rows[0]?.cnt, 0));
    const serviceAccountCount = Math.round(toNum(saRes.rows[0]?.cnt, 0));
    const pendingTopupCount = Math.round(toNum(pendingTopupRes.rows[0]?.cnt, 0));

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

  // Users
  public async listUsers(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    status?: UserStatus;
    sortBy?: 'name_asc' | 'role_asc' | 'offboarded_desc';
    limit?: number;
  }): Promise<User[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.orgId) {
      params.push(filter.orgId);
      clauses.push(`org_id = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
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
                      offboarded_at DESC NULLS LAST,
                      display_name ASC`
          : 'ORDER BY display_name ASC';
    const limit = clampRepoLimit(filter?.limit, 20_000, MAX_REPO_LIST_LIMIT);
    params.push(limit);
    const res = await this.query(
      `SELECT * FROM users ${where} ${orderBy} LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapUserRow);
  }

  public async getUserDirectoryFacetSummary(
    filter?: UserDirectoryFacetSummaryFilter,
  ): Promise<UserDirectoryFacetSummary> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.orgId) {
      params.push(filter.orgId);
      clauses.push(`u.org_id = $${params.length}`);
    }
    if (filter?.teamId && filter.includeSecondaryTeamMembers) {
      if (filter.buId) {
        params.push(filter.buId);
        const buParam = `$${params.length}`;
        params.push(filter.teamId);
        const teamParam = `$${params.length}`;
        clauses.push(
          `((u.bu_id = ${buParam} AND u.team_id = ${teamParam}) OR EXISTS (
             SELECT 1 FROM user_team_memberships m
             WHERE m.user_id = u.user_id AND m.team_id = ${teamParam} AND m.membership_type = 'secondary'
           ))`,
        );
      } else {
        params.push(filter.teamId);
        const teamParam = `$${params.length}`;
        clauses.push(
          `(u.team_id = ${teamParam} OR EXISTS (
             SELECT 1 FROM user_team_memberships m
             WHERE m.user_id = u.user_id AND m.team_id = ${teamParam} AND m.membership_type = 'secondary'
           ))`,
        );
      }
    } else {
      if (filter?.buId) {
        params.push(filter.buId);
        clauses.push(`u.bu_id = $${params.length}`);
      }
      if (filter?.teamId) {
        params.push(filter.teamId);
        clauses.push(`u.team_id = $${params.length}`);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [totalsRes, roleRes, providerRes, buRes] = await Promise.all([
      this.query(
        `SELECT
           COUNT(*)::int AS total_cnt,
           COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_cnt,
           COALESCE(SUM(CASE WHEN u.status = 'suspended' THEN 1 ELSE 0 END), 0)::int AS suspended_cnt,
           COALESCE(SUM(CASE WHEN u.status = 'offboarded' THEN 1 ELSE 0 END), 0)::int AS offboarded_cnt,
           COALESCE(SUM(CASE WHEN u.identity_conflict = TRUE THEN 1 ELSE 0 END), 0)::int AS conflict_cnt,
           COALESCE(SUM(CASE WHEN u.mfa_enabled = TRUE THEN 1 ELSE 0 END), 0)::int AS mfa_enrolled_cnt,
           COALESCE(SUM(CASE WHEN bp.allowance_source = 'custom' THEN 1 ELSE 0 END), 0)::int AS custom_cap_cnt
         FROM users u
         LEFT JOIN budget_policies bp
           ON bp.scope_type = 'user' AND bp.scope_id = u.user_id::text
         ${where}`,
        params,
      ),
      this.query(
        `SELECT u.role AS role, COUNT(*)::int AS cnt
         FROM users u
         ${where}
         GROUP BY u.role`,
        params,
      ),
      this.query(
        `SELECT COALESCE(NULLIF(TRIM(u.idp_provider), ''), 'local') AS provider, COUNT(*)::int AS cnt
         FROM users u
         ${where}
         GROUP BY COALESCE(NULLIF(TRIM(u.idp_provider), ''), 'local')`,
        params,
      ),
      this.query(
        `SELECT
           u.bu_id AS bu_id,
           COALESCE(b.name, u.bu_id) AS bu_name,
           COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_cnt,
           COUNT(*)::int AS total_cnt
         FROM users u
         LEFT JOIN business_units b ON b.bu_id = u.bu_id
         ${where}
         GROUP BY u.bu_id, COALESCE(b.name, u.bu_id)
         ORDER BY active_cnt DESC, total_cnt DESC, bu_name ASC`,
        params,
      ),
    ]);

    const totalsRow = totalsRes.rows[0];
    const byRole: Record<string, number> = {};
    for (const r of roleRes.rows) {
      const role = String(r.role ?? '').trim();
      const cnt = Math.round(toNum(r.cnt, 0));
      if (role && cnt > 0) byRole[role] = cnt;
    }

    const byProvider: Record<string, number> = {};
    for (const r of providerRes.rows) {
      const provider = String(r.provider ?? 'local').trim() || 'local';
      const cnt = Math.round(toNum(r.cnt, 0));
      if (cnt > 0) byProvider[provider] = cnt;
    }

    const byBu = buRes.rows.map((r) => {
      const buId = String(r.bu_id ?? '');
      return {
        buId,
        buName: String(r.bu_name ?? '').trim() || buId,
        activeCount: Math.round(toNum(r.active_cnt, 0)),
        totalCount: Math.round(toNum(r.total_cnt, 0)),
      };
    });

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
    const params: unknown[] = [];
    if (filter?.orgId) {
      params.push(filter.orgId);
      clauses.push(`org_id = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter?.userId) {
      params.push(filter.userId);
      clauses.push(`user_id::text = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.query(
      `SELECT team_id, status, COUNT(*)::int AS cnt
       FROM users
       ${where}
       GROUP BY team_id, status`,
      params,
    );
    return res.rows.map((r) => ({
      teamId: String(r.team_id),
      status: String(r.status || 'active') as UserStatus,
      count: Math.round(toNum(r.cnt, 0)),
    }));
  }

  public async bulkUpdateUsersLastIdpSyncAt(
    userIds: readonly string[],
    syncedAt: string,
  ): Promise<number> {
    const uniqueIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return 0;
    const res = await this.query(
      `UPDATE users
       SET last_idp_sync_at = $1::timestamptz, updated_at = $1::timestamptz
       WHERE user_id::text = ANY($2::text[])`,
      [syncedAt, uniqueIds],
    );
    return res.rowCount ?? 0;
  }

  public async listIdentityConflictUsers(): Promise<User[]> {
    const res = await this.query(
      'SELECT * FROM users WHERE identity_conflict = TRUE ORDER BY updated_at DESC LIMIT $1',
      [DEFAULT_REPO_LIST_LIMIT],
    );
    return res.rows.map(mapUserRow);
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
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (ids.length > 0) {
      params.push(ids);
      clauses.push(`user_id::text = ANY($${params.length}::text[])`);
    }
    if (emails.length > 0) {
      params.push(emails);
      clauses.push(`LOWER(email) = ANY($${params.length}::text[])`);
    }
    const res = await this.query(
      `SELECT * FROM users WHERE ${clauses.join(' OR ')}`,
      params,
    );
    return res.rows.map(mapUserRow);
  }

  public async getUser(userId: string): Promise<User | null> {
    if (!isUuid(userId)) return null;
    const res = await this.query('SELECT * FROM users WHERE user_id = $1::uuid', [userId]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  public async getUserByEmail(email: string): Promise<User | null> {
    const res = await this.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [
      email.trim(),
    ]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  public async getUserByIdpSubject(
    provider: IdpProvider,
    subject: string,
  ): Promise<User | null> {
    const res = await this.query(
      'SELECT * FROM users WHERE idp_provider = $1 AND idp_subject = $2',
      [provider, subject],
    );
    if (res.rows[0]) return mapUserRow(res.rows[0]);
    const linkedRes = await this.query(
      `SELECT u.*
       FROM user_identities ui
       JOIN users u ON u.user_id = ui.user_id
       WHERE ui.idp_provider = $1 AND ui.idp_subject = $2 AND ui.status = 'active'
       LIMIT 1`,
      [provider, subject],
    );
    return linkedRes.rows[0] ? mapUserRow(linkedRes.rows[0]) : null;
  }

  public async getUserByCitizenIdHash(citizenIdHash: string): Promise<User | null> {
    const trimmed = citizenIdHash.trim();
    if (!trimmed) return null;
    const res = await this.query('SELECT * FROM users WHERE citizen_id_hash = $1', [trimmed]);
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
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
      const res = await this.query(
        `INSERT INTO users (
           user_id, idp_provider, idp_subject, email, display_name, citizen_id_hash,
           authoritative_source_id, identity_conflict, identity_conflict_detail,
           must_change_password,
           org_id, bu_id, team_id, role, status, status_source,
           offboarded_at, offboarded_reason, last_idp_sync_at
         ) VALUES (
           $1::uuid, $2, $3, $4, $5, $6,
           $7, $8, $9,
           $10,
           $11, $12, $13, $14, $15, $16,
           $17::timestamptz, $18, $19::timestamptz
         )
         RETURNING *`,
        [
          userId,
          provider,
          subject,
          normalizedEmail,
          input.displayName,
          citizenIdHash,
          authoritativeSourceId,
          identityConflict,
          identityConflictDetail,
          mustChangePassword,
          input.orgId,
          input.buId,
          input.teamId,
          input.role ?? 'developer',
          status,
          statusSource,
          offboardedAt,
          offboardedReason,
          lastIdpSyncAt,
        ],
      );
      const created = mapUserRow(res.rows[0]);
      const identitySourceId =
        authoritativeSourceId ?? (await this.findDefaultSourceIdForProvider(provider));
      await this.query(
        `INSERT INTO user_identities (
           identity_id, user_id, source_id, idp_provider, idp_subject,
           external_email, email_verified, is_authoritative, status,
           last_groups_json, last_seen_at, created_at, updated_at
         ) VALUES (
           $1, $2::uuid, $3, $4, $5,
           $6, $7, $8, $9,
           $10::jsonb, $11::timestamptz, $12::timestamptz, $13::timestamptz
         )
         ON CONFLICT (idp_provider, idp_subject) DO NOTHING`,
        [
          crypto.randomUUID(),
          created.userId,
          identitySourceId,
          provider,
          subject,
          normalizedEmail,
          true,
          true,
          'active',
          '[]',
          created.lastIdpSyncAt || lastIdpSyncAt,
          created.createdAt || now,
          created.updatedAt || now,
        ],
      );
      await this.query(
        `INSERT INTO user_team_memberships (
           membership_id, user_id, org_id, bu_id, team_id,
           membership_type, scope_role, source, idp_mapping_id,
           created_at, updated_at
         ) VALUES (
           $1, $2::uuid, $3, $4, $5,
           'primary', NULL, 'manual', NULL,
           $6::timestamptz, $7::timestamptz
         )
         ON CONFLICT DO NOTHING`,
        [
          crypto.randomUUID(),
          created.userId,
          created.orgId,
          created.buId,
          created.teamId,
          created.createdAt || now,
          created.updatedAt || now,
        ],
      );
      return created;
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
      const res = await this.query(
        `UPDATE users
         SET display_name = $1, bu_id = $2, team_id = $3, role = $4, status = $5,
             status_source = $6, offboarded_at = $7::timestamptz, offboarded_reason = $8,
             idp_provider = $9, idp_subject = $10,
             citizen_id_hash = $11, authoritative_source_id = $12,
             identity_conflict = $13, identity_conflict_detail = $14,
             must_change_password = $15, last_idp_sync_at = $16::timestamptz, updated_at = NOW()
         WHERE user_id::text = $17 RETURNING *`,
        [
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
          nextIdentityConflict,
          nextIdentityConflictDetail,
          nextMustChangePassword,
          input.lastIdpSyncAt ?? existing.lastIdpSyncAt,
          userId,
        ],
      );

      if (nextTeamId !== existing.teamId || nextBuId !== existing.buId) {
        await this.query(
          "DELETE FROM user_team_memberships WHERE user_id::text = $1 AND team_id = $2 AND membership_type = 'secondary'",
          [userId, nextTeamId],
        );
        const updPrimary = await this.query(
          `UPDATE user_team_memberships
           SET bu_id = $1, team_id = $2, updated_at = NOW()
           WHERE user_id::text = $3 AND membership_type = 'primary'`,
          [nextBuId, nextTeamId, userId],
        );
        if ((updPrimary.rowCount ?? 0) === 0) {
          await this.query(
            `INSERT INTO user_team_memberships (
               membership_id, user_id, org_id, bu_id, team_id,
               membership_type, scope_role, source, idp_mapping_id,
               created_at, updated_at
             ) VALUES (
               $1, $2::uuid, $3, $4, $5,
               'primary', NULL, 'manual', NULL,
               NOW(), NOW()
             )
             ON CONFLICT DO NOTHING`,
            [crypto.randomUUID(), userId, existing.orgId, nextBuId, nextTeamId],
          );
        }
      }
      return res.rows[0] ? mapUserRow(res.rows[0]) : null;
    });
  }

  public async deleteUser(userId: string): Promise<boolean> {
    if (!isUuid(userId)) return false;
    return this.withTransaction(async () => {
      await this.query(
        "UPDATE admin_api_tokens SET status = 'revoked' WHERE owner_user_id = $1 AND status = 'active'",
        [userId],
      );
      await this.query(
        `UPDATE topup_requests
         SET status = 'rejected', approver_email = 'system:user_deleted',
             decision_note = 'Target user permanently deleted', decided_at = NOW()
         WHERE status = 'pending' AND scope_type = 'user' AND scope_id = $1`,
        [userId],
      );
      // Preserve historical top-up records (e.g. approved team/BU boosts) by nulling requester_user_id.
      await this.query(
        'UPDATE topup_requests SET requester_user_id = NULL WHERE requester_user_id = $1::uuid',
        [userId],
      );
      await this.query('DELETE FROM partner_sso_codes WHERE user_id = $1::uuid', [userId]);
      await this.query('DELETE FROM broker_enrollments WHERE approved_user_id = $1::uuid', [
        userId,
      ]);
      await this.query('DELETE FROM enrolled_devices WHERE user_id = $1::uuid', [userId]);
      await this.query('DELETE FROM issued_keys WHERE user_id = $1::uuid', [userId]);
      await this.query('DELETE FROM user_team_memberships WHERE user_id = $1::uuid', [userId]);
      await this.query('DELETE FROM user_identities WHERE user_id = $1::uuid', [userId]);
      await this.query(
        "DELETE FROM budget_policies WHERE scope_type = 'user' AND scope_id = $1",
        [userId],
      );
      const res = await this.query('DELETE FROM users WHERE user_id = $1::uuid', [userId]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  public async listUserMemberships(userId: string): Promise<UserTeamMembership[]> {
    const res = await this.query(
      `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
       FROM user_team_memberships utm
       LEFT JOIN teams t ON t.team_id = utm.team_id
       LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
       WHERE utm.user_id::text = $1
       ORDER BY CASE WHEN utm.membership_type = 'primary' THEN 0 ELSE 1 END ASC, utm.created_at ASC`,
      [userId],
    );
    return res.rows.map(mapUserTeamMembershipRow);
  }

  public async listMembershipsForUsers(
    userIds: readonly string[],
  ): Promise<Map<string, UserTeamMembership[]>> {
    const map = new Map<string, UserTeamMembership[]>();
    const uniqueIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return map;
    const res = await this.query(
      `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
       FROM user_team_memberships utm
       LEFT JOIN teams t ON t.team_id = utm.team_id
       LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
       WHERE utm.user_id::text = ANY($1::text[])
       ORDER BY CASE WHEN utm.membership_type = 'primary' THEN 0 ELSE 1 END ASC, utm.created_at ASC`,
      [uniqueIds],
    );
    for (const row of res.rows) {
      const mapped = mapUserTeamMembershipRow(row);
      const list = map.get(mapped.userId) ?? [];
      list.push(mapped);
      map.set(mapped.userId, list);
    }
    return map;
  }

  public async listTeamMemberships(teamId: string): Promise<UserTeamMembership[]> {
    const res = await this.query(
      `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
       FROM user_team_memberships utm
       LEFT JOIN teams t ON t.team_id = utm.team_id
       LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
       WHERE utm.team_id = $1
       ORDER BY CASE WHEN utm.membership_type = 'primary' THEN 0 ELSE 1 END ASC, utm.created_at ASC`,
      [teamId],
    );
    return res.rows.map(mapUserTeamMembershipRow);
  }

  public async upsertUserMembership(
    input: UpsertUserMembershipInput,
  ): Promise<UserTeamMembership> {
    return this.withTransaction(async () => {
      const source: UserTeamMembershipSource = input.source ?? 'manual';
      const scopeRole = input.scopeRole ?? null;
      const idpMappingId = input.idpMappingId ?? null;

      const existingRes = await this.query(
        'SELECT * FROM user_team_memberships WHERE user_id::text = $1 AND team_id = $2',
        [input.userId, input.teamId],
      );
      const existingForTeam = existingRes.rows[0];

      if (input.membershipType === 'secondary') {
        if (existingForTeam && String(existingForTeam.membership_type) === 'primary') {
          throw new Error(
            'Cannot demote a primary home team membership to secondary without promoting another primary team first.',
          );
        }
        if (existingForTeam) {
          await this.query(
            `UPDATE user_team_memberships
             SET org_id = $1, bu_id = $2, scope_role = $3, source = $4, idp_mapping_id = $5, updated_at = NOW()
             WHERE membership_id = $6`,
            [
              input.orgId,
              input.buId,
              scopeRole,
              source,
              idpMappingId,
              String(existingForTeam.membership_id),
            ],
          );
        } else {
          await this.query(
            `INSERT INTO user_team_memberships (
               membership_id, user_id, org_id, bu_id, team_id,
               membership_type, scope_role, source, idp_mapping_id,
               created_at, updated_at
             ) VALUES (
               $1, $2::uuid, $3, $4, $5,
               'secondary', $6, $7, $8,
               NOW(), NOW()
             )`,
            [
              crypto.randomUUID(),
              input.userId,
              input.orgId,
              input.buId,
              input.teamId,
              scopeRole,
              source,
              idpMappingId,
            ],
          );
        }
      } else {
        await this.query(
          `UPDATE user_team_memberships
           SET membership_type = 'secondary', updated_at = NOW()
           WHERE user_id::text = $1 AND membership_type = 'primary' AND team_id <> $2`,
          [input.userId, input.teamId],
        );

        if (existingForTeam) {
          await this.query(
            `UPDATE user_team_memberships
             SET org_id = $1, bu_id = $2, membership_type = 'primary', scope_role = $3, source = $4, idp_mapping_id = $5, updated_at = NOW()
             WHERE membership_id = $6`,
            [
              input.orgId,
              input.buId,
              scopeRole,
              source,
              idpMappingId,
              String(existingForTeam.membership_id),
            ],
          );
        } else {
          await this.query(
            `INSERT INTO user_team_memberships (
               membership_id, user_id, org_id, bu_id, team_id,
               membership_type, scope_role, source, idp_mapping_id,
               created_at, updated_at
             ) VALUES (
               $1, $2::uuid, $3, $4, $5,
               'primary', $6, $7, $8,
               NOW(), NOW()
             )`,
            [
              crypto.randomUUID(),
              input.userId,
              input.orgId,
              input.buId,
              input.teamId,
              scopeRole,
              source,
              idpMappingId,
            ],
          );
        }

        await this.query(
          'UPDATE users SET org_id = $1, bu_id = $2, team_id = $3, updated_at = NOW() WHERE user_id::text = $4',
          [input.orgId, input.buId, input.teamId, input.userId],
        );
      }

      const rowRes = await this.query(
        `SELECT utm.*, t.name AS team_name, bu.name AS bu_name
         FROM user_team_memberships utm
         LEFT JOIN teams t ON t.team_id = utm.team_id
         LEFT JOIN business_units bu ON bu.bu_id = utm.bu_id
         WHERE utm.user_id::text = $1 AND utm.team_id = $2`,
        [input.userId, input.teamId],
      );
      return mapUserTeamMembershipRow(rowRes.rows[0]);
    });
  }

  public async removeUserSecondaryMembership(
    userId: string,
    teamId: string,
  ): Promise<{ removed: boolean; reason?: 'not_found' | 'cannot_remove_primary' }> {
    const existingRes = await this.query(
      'SELECT membership_id, membership_type FROM user_team_memberships WHERE user_id::text = $1 AND team_id = $2',
      [userId, teamId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return { removed: false, reason: 'not_found' };
    }
    if (String(existing.membership_type) === 'primary') {
      return { removed: false, reason: 'cannot_remove_primary' };
    }
    const res = await this.query('DELETE FROM user_team_memberships WHERE membership_id = $1', [
      String(existing.membership_id),
    ]);
    return { removed: (res.rowCount ?? 0) > 0 };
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
      const user = await this.getUser(userId);
      if (!user) return;
      const filtered = desired.filter((d) => d.teamId && d.teamId !== user.teamId);
      const desiredTeamIds = new Set(filtered.map((d) => d.teamId));

      if (!isUuid(userId)) return;
      const existingRes = await this.query(
        "SELECT membership_id, team_id FROM user_team_memberships WHERE user_id = $1::uuid AND membership_type = 'secondary' AND source = 'idp_group'",
        [userId],
      );
      const staleIds = existingRes.rows
        .filter((row) => !desiredTeamIds.has(String(row.team_id)))
        .map((row) => String(row.membership_id));
      if (staleIds.length > 0) {
        await this.query(
          'DELETE FROM user_team_memberships WHERE membership_id = ANY($1::text[])',
          [staleIds],
        );
      }

      const desiredTeamList = Array.from(desiredTeamIds);
      const existingByTeam = new Map<string, { membershipId: string; membershipType: string }>();
      if (desiredTeamList.length > 0) {
        const existingTeamRes = await this.query(
          `SELECT membership_id, team_id, membership_type
           FROM user_team_memberships
           WHERE user_id = $1::uuid AND team_id = ANY($2::text[])`,
          [userId, desiredTeamList],
        );
        for (const row of existingTeamRes.rows) {
          existingByTeam.set(String(row.team_id), {
            membershipId: String(row.membership_id),
            membershipType: String(row.membership_type),
          });
        }
      }

      const updIds: string[] = [];
      const updBuIds: string[] = [];
      const updScopeRoles: Array<string | null> = [];
      const updMappingIds: Array<string | null> = [];
      const insIds: string[] = [];
      const insBuIds: string[] = [];
      const insTeamIds: string[] = [];
      const insScopeRoles: Array<string | null> = [];
      const insMappingIds: Array<string | null> = [];
      const seenInsertTeams = new Set<string>();
      for (const item of filtered) {
        const existingRow = existingByTeam.get(item.teamId);
        if (existingRow) {
          if (existingRow.membershipType === 'primary') continue;
          updIds.push(existingRow.membershipId);
          updBuIds.push(item.buId);
          updScopeRoles.push(item.scopeRole ?? null);
          updMappingIds.push(item.idpMappingId ?? null);
        } else if (!seenInsertTeams.has(item.teamId)) {
          seenInsertTeams.add(item.teamId);
          insIds.push(crypto.randomUUID());
          insBuIds.push(item.buId);
          insTeamIds.push(item.teamId);
          insScopeRoles.push(item.scopeRole ?? null);
          insMappingIds.push(item.idpMappingId ?? null);
        }
      }
      if (updIds.length > 0) {
        await this.query(
          `UPDATE user_team_memberships AS m
           SET org_id = $5, bu_id = u.bu_id, scope_role = u.scope_role,
               source = 'idp_group', idp_mapping_id = u.idp_mapping_id, updated_at = NOW()
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
             AS u(membership_id, bu_id, scope_role, idp_mapping_id)
           WHERE m.membership_id = u.membership_id`,
          [updIds, updBuIds, updScopeRoles, updMappingIds, orgId],
        );
      }
      if (insIds.length > 0) {
        await this.query(
          `INSERT INTO user_team_memberships (
             membership_id, user_id, org_id, bu_id, team_id,
             membership_type, scope_role, source, idp_mapping_id,
             created_at, updated_at
           )
           SELECT
             u.membership_id, $6::uuid, $7, u.bu_id, u.team_id,
             'secondary', u.scope_role, 'idp_group', u.idp_mapping_id,
             NOW(), NOW()
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
             AS u(membership_id, bu_id, team_id, scope_role, idp_mapping_id)`,
          [insIds, insBuIds, insTeamIds, insScopeRoles, insMappingIds, userId, orgId],
        );
      }
    });
  }

  public async getUserOffboardImpact(userId: string): Promise<UserOffboardImpact | null> {
    const user = await this.getUser(userId);
    if (!user) return null;

    const [
      devicesRes,
      keysRes,
      patsRes,
      saRes,
      topupsRes,
      managedTeamsRes,
      managedBusRes,
      secMemRes,
      activeOrgAdminsRes,
    ] = await Promise.all([
      this.query(
        'SELECT COUNT(*)::int AS cnt FROM enrolled_devices WHERE user_id::text = $1 AND revoked_at IS NULL',
        [userId],
      ),
      this.query(
        'SELECT COUNT(*)::int AS cnt FROM issued_keys WHERE user_id::text = $1 AND revoked_at IS NULL AND expires_at > NOW()',
        [userId],
      ),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM admin_api_tokens WHERE owner_user_id = $1 AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW())",
        [userId],
      ),
      this.query(
        "SELECT name FROM service_accounts WHERE owner_user_id = $1 AND status = 'active' ORDER BY name ASC",
        [userId],
      ),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM topup_requests WHERE status = 'pending' AND (requester_user_id::text = $1 OR (scope_type = 'user' AND scope_id = $1))",
        [userId],
      ),
      this.query(
        'SELECT team_id, name FROM teams WHERE LOWER(manager_email) = LOWER($1) AND active = TRUE ORDER BY name ASC',
        [user.email],
      ),
      this.query(
        'SELECT bu_id, name FROM business_units WHERE LOWER(bu_admin_email) = LOWER($1) AND active = TRUE ORDER BY name ASC',
        [user.email],
      ),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM user_team_memberships WHERE user_id::text = $1 AND membership_type = 'secondary'",
        [userId],
      ),
      this.query(
        "SELECT COUNT(*)::int AS cnt FROM users WHERE status = 'active' AND role = 'org_admin'",
      ),
    ]);

    const isLastActiveOrgAdmin =
      user.status === 'active' &&
      user.role === 'org_admin' &&
      Math.round(toNum(activeOrgAdminsRes.rows[0]?.cnt, 0)) <= 1;

    return {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      status: user.status,
      activeDevicesCount: Math.round(toNum(devicesRes.rows[0]?.cnt, 0)),
      activeKeysCount: Math.round(toNum(keysRes.rows[0]?.cnt, 0)),
      activeAdminTokensCount: Math.round(toNum(patsRes.rows[0]?.cnt, 0)),
      ownedServiceAccountsCount: saRes.rows.length,
      ownedServiceAccountNames: saRes.rows.map((r) => String(r.name)),
      pendingTopupRequestsCount: Math.round(toNum(topupsRes.rows[0]?.cnt, 0)),
      managedTeams: managedTeamsRes.rows.map((r) => ({
        teamId: String(r.team_id),
        name: String(r.name),
      })),
      managedBus: managedBusRes.rows.map((r) => ({
        buId: String(r.bu_id),
        name: String(r.name),
      })),
      secondaryMembershipCount: Math.round(toNum(secMemRes.rows[0]?.cnt, 0)),
      isLastActiveOrgAdmin,
    };
  }

  public async revokeAllAdminApiTokensForUser(userId: string): Promise<number> {
    const res = await this.query(
      "UPDATE admin_api_tokens SET status = 'revoked' WHERE owner_user_id = $1 AND status = 'active'",
      [userId],
    );
    return res.rowCount ?? 0;
  }

  public async cancelPendingTopUpRequestsForUser(
    userId: string,
    reason: string,
  ): Promise<number> {
    const cleanReason = reason.trim() || 'User offboarded';
    const res = await this.query(
      `UPDATE topup_requests
       SET status = 'rejected',
           approver_email = 'system:offboarding',
           decision_note = $1,
           decided_at = NOW()
       WHERE status = 'pending'
         AND (requester_user_id::text = $2 OR (scope_type = 'user' AND scope_id = $2))`,
      [cleanReason, userId],
    );
    return res.rowCount ?? 0;
  }

  public async invalidatePendingEnrollmentsForUser(
    userId: string,
  ): Promise<{ enrollmentsInvalidated: number; ssoCodesInvalidated: number }> {
    const [enrRes, ssoRes] = await Promise.all([
      this.query(
        `UPDATE broker_enrollments
         SET status = 'expired', exchange_code = NULL
         WHERE approved_user_id::text = $1 AND status IN ('pending', 'approved') AND consumed_at IS NULL`,
        [userId],
      ),
      this.query(
        `UPDATE partner_sso_codes
         SET consumed_at = NOW()
         WHERE user_id::text = $1 AND consumed_at IS NULL`,
        [userId],
      ),
    ]);
    return {
      enrollmentsInvalidated: enrRes.rowCount ?? 0,
      ssoCodesInvalidated: ssoRes.rowCount ?? 0,
    };
  }

  public async getUserPasswordHashByEmail(email: string): Promise<string | null> {
    const res = await this.query(
      'SELECT password_hash FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()],
    );
    return res.rows[0] ? toNullStr(res.rows[0].password_hash) : null;
  }

  public async setUserPasswordHash(userId: string, passwordHash: string | null): Promise<void> {
    await this.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE user_id::text = $2',
      [passwordHash, userId],
    );
  }

  public async bumpUserSessionVersion(userId: string): Promise<number> {
    const res = await this.query(
      `UPDATE users
       SET session_version = COALESCE(session_version, 1) + 1, updated_at = NOW()
       WHERE user_id::text = $1
       RETURNING session_version`,
      [userId],
    );
    return Math.max(1, Math.round(toNum(res.rows[0]?.session_version, 1)));
  }

  public async getUserMfaSecret(userId: string): Promise<string | null> {
    const res = await this.query(
      'SELECT mfa_secret_enc FROM users WHERE user_id::text = $1',
      [userId],
    );
    return res.rows[0] ? toNullStr(res.rows[0].mfa_secret_enc) : null;
  }

  public async getUserMfaState(userId: string): Promise<UserMfaState | null> {
    const res = await this.query(
      'SELECT mfa_secret_enc, mfa_enabled, mfa_last_used_step, mfa_recovery_codes_json FROM users WHERE user_id::text = $1',
      [userId],
    );
    const row = res.rows[0];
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
    const cleaned = toTrimmedNull(secretEnc);
    if (!cleaned && !enabled) {
      await this.query(
        `UPDATE users
         SET mfa_secret_enc = NULL, mfa_enabled = FALSE, mfa_last_used_step = NULL,
             mfa_recovery_codes_json = NULL, updated_at = NOW()
         WHERE user_id::text = $1`,
        [userId],
      );
      return;
    }
    await this.query(
      'UPDATE users SET mfa_secret_enc = $1, mfa_enabled = $2, updated_at = NOW() WHERE user_id::text = $3',
      [cleaned, enabled, userId],
    );
  }

  public async recordUserMfaUsedStep(userId: string, step: number): Promise<boolean> {
    const safeStep = Math.trunc(step);
    const res = await this.query(
      `UPDATE users
       SET mfa_last_used_step = $1, updated_at = NOW()
       WHERE user_id::text = $2 AND (mfa_last_used_step IS NULL OR mfa_last_used_step < $1)`,
      [safeStep, userId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async setUserMfaRecoveryCodes(userId: string, hashedCodes: string[]): Promise<void> {
    const cleaned = hashedCodes.map((h) => h.trim()).filter(Boolean);
    await this.query(
      'UPDATE users SET mfa_recovery_codes_json = $1, updated_at = NOW() WHERE user_id::text = $2',
      [cleaned.length > 0 ? JSON.stringify(cleaned) : null, userId],
    );
  }

  public async consumeUserMfaRecoveryCode(userId: string, codeHash: string): Promise<boolean> {
    const trimmed = codeHash.trim();
    if (!trimmed) return false;
    return this.withTransaction(async () => {
      const res = await this.query(
        'SELECT mfa_recovery_codes_json FROM users WHERE user_id::text = $1 FOR UPDATE',
        [userId],
      );
      const row = res.rows[0];
      if (!row) return false;
      const rawHashes = parseJson<unknown[]>(row.mfa_recovery_codes_json, []);
      const hashes = Array.isArray(rawHashes)
        ? rawHashes.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
        : [];
      if (hashes.length === 0) return false;
      const targetBuf = Buffer.from(trimmed, 'utf8');
      let matchIdx = -1;
      for (let i = 0; i < hashes.length; i += 1) {
        const candidateBuf = Buffer.from(hashes[i], 'utf8');
        if (
          candidateBuf.length === targetBuf.length &&
          crypto.timingSafeEqual(candidateBuf, targetBuf) &&
          matchIdx === -1
        ) {
          matchIdx = i;
        }
      }
      if (matchIdx < 0) return false;
      const remaining = hashes.filter((_, idx) => idx !== matchIdx);
      await this.setUserMfaRecoveryCodes(userId, remaining);
      return true;
    });
  }

  public async clearUserMfa(userId: string): Promise<void> {
    await this.query(
      `UPDATE users
       SET mfa_secret_enc = NULL, mfa_enabled = FALSE, mfa_last_used_step = NULL,
           mfa_recovery_codes_json = NULL, updated_at = NOW()
       WHERE user_id::text = $1`,
      [userId],
    );
  }

  public async setUserMustChangePassword(userId: string, flag: boolean): Promise<void> {
    await this.query(
      'UPDATE users SET must_change_password = $1, updated_at = NOW() WHERE user_id::text = $2',
      [flag, userId],
    );
  }

  public async listUnlinkedLocalUsersAndDevices(
    sampleLimit = 25,
  ): Promise<UnlinkedLocalUsersAndDevicesSummary> {
    const limit = Math.max(1, Math.min(200, Math.floor(sampleLimit)));
    const [unlinkedRes, deviceCountRes] = await Promise.all([
      this.query(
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
      ),
      this.query(
        `SELECT COUNT(*)::int AS cnt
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
      ),
    ]);

    return {
      unlinkedLocalUsersCount: unlinkedRes.rows.length,
      unlinkedLocalUsersSample: unlinkedRes.rows.slice(0, limit).map((r) => ({
        userId: String(r.user_id),
        email: String(r.email),
        displayName: String(r.display_name ?? r.email),
        role: String(r.role) as UserRole,
      })),
      unlinkedLocalDeviceCount: Math.max(0, Math.round(toNum(deviceCountRes.rows[0]?.cnt, 0))),
      unlinkedLocalUserIds: unlinkedRes.rows.map((r) => String(r.user_id)),
    };
  }

  public async bumpSessionVersionForUnlinkedLocalUsers(): Promise<number> {
    const res = await this.query(
      `UPDATE users
       SET session_version = COALESCE(session_version, 1) + 1, updated_at = NOW()
       WHERE idp_provider IN ('standalone_local', 'self_serve')
         AND NOT EXISTS (
           SELECT 1
           FROM user_identities ui
           WHERE ui.user_id = users.user_id
             AND ui.status = 'active'
             AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
         )`,
    );
    return res.rowCount ?? 0;
  }

  public async revokeEnrolledDevicesForUnlinkedLocalUsers(
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<Array<{ deviceId: string; userId: string }>> {
    const res = await this.query(
      `UPDATE enrolled_devices d
       SET status = 'revoked', revoked_at = $1::timestamptz, revoke_reason = $2
       FROM users u
       WHERE d.user_id = u.user_id
         AND d.status = 'active'
         AND u.idp_provider IN ('standalone_local', 'self_serve')
         AND NOT EXISTS (
           SELECT 1
           FROM user_identities ui
           WHERE ui.user_id = u.user_id
             AND ui.status = 'active'
             AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
         )
       RETURNING d.device_id, d.user_id`,
      [revokedAt, reason],
    );
    return res.rows.map((r) => ({
      deviceId: String(r.device_id),
      userId: String(r.user_id),
    }));
  }

  public async isUserUnlinkedLocalOnly(userId: string): Promise<boolean> {
    const res = await this.query(
      `SELECT 1 AS ok
       FROM users u
       WHERE u.user_id::text = $1
         AND u.idp_provider IN ('standalone_local', 'self_serve')
         AND NOT EXISTS (
           SELECT 1
           FROM user_identities ui
           WHERE ui.user_id = u.user_id
             AND ui.status = 'active'
             AND ui.idp_provider NOT IN ('standalone_local', 'self_serve')
         )
       LIMIT 1`,
      [userId],
    );
    return res.rows.length > 0;
  }

  public async getExplicitRoleManagementMode(sourceId?: string | null): Promise<boolean> {
    const cfgRes = await this.query(
      "SELECT explicit_role_management_mode FROM idp_config WHERE id = 'default'",
    );
    if (cfgRes.rows[0] && toBool(cfgRes.rows[0].explicit_role_management_mode)) {
      return true;
    }
    const trimmedSourceId = sourceId?.trim();
    if (trimmedSourceId) {
      const srcRes = await this.query(
        'SELECT explicit_role_management_mode FROM idp_sources WHERE source_id = $1',
        [trimmedSourceId],
      );
      if (srcRes.rows[0] && toBool(srcRes.rows[0].explicit_role_management_mode)) {
        return true;
      }
    }
    return false;
  }

  public async setExplicitRoleManagementMode(
    mode: IdpRoleManagementMode,
    sourceId?: string | null,
  ): Promise<void> {
    const flag = mode === 'platform_managed';
    const trimmedSourceId = sourceId?.trim();
    if (trimmedSourceId) {
      await this.query(
        'UPDATE idp_sources SET explicit_role_management_mode = $1 WHERE source_id = $2',
        [flag, trimmedSourceId],
      );
      return;
    }
    await this.getIdpConfig();
    await this.query(
      "UPDATE idp_config SET explicit_role_management_mode = $1 WHERE id = 'default'",
      [flag],
    );
    if (!flag) {
      await this.query('UPDATE idp_sources SET explicit_role_management_mode = FALSE');
    }
  }

  // Budget Policies
  public async listBudgetPolicies(): Promise<BudgetPolicy[]> {
    const res = await this.query('SELECT * FROM budget_policies LIMIT $1', [MAX_REPO_LIST_LIMIT]);
    return res.rows.map(mapPolicyRow);
  }

  public async listBudgetPoliciesByScopeIds(
    scopeType: ScopeType,
    scopeIds: readonly string[],
  ): Promise<BudgetPolicy[]> {
    const uniqueIds = Array.from(new Set(scopeIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const res = await this.query(
      'SELECT * FROM budget_policies WHERE scope_type = $1 AND scope_id = ANY($2::text[])',
      [scopeType, uniqueIds],
    );
    return res.rows.map(mapPolicyRow);
  }

  public async getBudgetPolicy(
    scopeType: ScopeType,
    scopeId: string,
  ): Promise<BudgetPolicy | null> {
    const res = await this.query(
      'SELECT * FROM budget_policies WHERE scope_type = $1 AND scope_id = $2',
      [scopeType, scopeId],
    );
    return res.rows[0] ? mapPolicyRow(res.rows[0]) : null;
  }

  public async upsertBudgetPolicy(
    scopeType: ScopeType,
    scopeId: string,
    input: UpsertBudgetPolicyInput & { policyId?: string },
  ): Promise<BudgetPolicy> {
    return this.withTransaction(async () => {
      let existingRes = await this.query(
        'SELECT * FROM budget_policies WHERE scope_type = $1 AND scope_id = $2 FOR UPDATE',
        [scopeType, scopeId],
      );
      if (!existingRes.rows[0]) {
        await this.query('SELECT pg_advisory_xact_lock(2147483102, hashtext($1))', [
          `${scopeType}:${scopeId}`,
        ]);
        existingRes = await this.query(
          'SELECT * FROM budget_policies WHERE scope_type = $1 AND scope_id = $2 FOR UPDATE',
          [scopeType, scopeId],
        );
      }
      const existing = existingRes.rows[0] ? mapPolicyRow(existingRes.rows[0]) : null;
    const policyId = existing?.policyId ?? input.policyId ?? crypto.randomUUID();
    const monthlyUncapped =
      input.monthlyUncapped !== undefined
        ? input.monthlyUncapped
        : Boolean(existing?.monthlyUncapped);
    const activeGrants =
      input.activeTopupGrants !== undefined
        ? input.activeTopupGrants
        : (existing?.activeTopupGrants ?? []);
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
    const res = await this.query(
      `INSERT INTO budget_policies (
         policy_id, scope_type, scope_id, monthly_usd_limit, monthly_uncapped, daily_usd_limit,
         alert_pct_1, alert_pct_2, downgrade_pct, hard_stop_pct, downgrade_map_json,
         temp_topup_usd, temp_topup_expires_at, active_topup_grants_json, reset_timezone,
         tpm_limit, rpm_limit, max_parallel_requests, allowed_models_json,
         allowed_mcp_servers_json, blocked_mcp_servers_json, blocked_tools_json,
         max_tool_schema_est_tokens, max_input_tokens_per_request, max_cost_usd_per_request,
         enforcement_mode, default_member_daily_usd_limit, default_member_monthly_usd_limit,
         default_member_monthly_uncapped, allowance_source, updated_by, updated_at
       ) VALUES (
         $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13::timestamptz, $14::jsonb, $15,
         $16, $17, $18, $19::jsonb, $20::jsonb, $21::jsonb, $22::jsonb, $23, $24, $25, $26, $27, $28, $29, $30, $31, NOW()
       )
       ON CONFLICT (scope_type, scope_id) DO UPDATE SET
         monthly_usd_limit = EXCLUDED.monthly_usd_limit,
         monthly_uncapped = EXCLUDED.monthly_uncapped,
         daily_usd_limit = EXCLUDED.daily_usd_limit,
         alert_pct_1 = EXCLUDED.alert_pct_1,
         alert_pct_2 = EXCLUDED.alert_pct_2,
         downgrade_pct = EXCLUDED.downgrade_pct,
         hard_stop_pct = EXCLUDED.hard_stop_pct,
         downgrade_map_json = EXCLUDED.downgrade_map_json,
         temp_topup_usd = EXCLUDED.temp_topup_usd,
         temp_topup_expires_at = EXCLUDED.temp_topup_expires_at,
         active_topup_grants_json = EXCLUDED.active_topup_grants_json,
         reset_timezone = EXCLUDED.reset_timezone,
         tpm_limit = EXCLUDED.tpm_limit,
         rpm_limit = EXCLUDED.rpm_limit,
         max_parallel_requests = EXCLUDED.max_parallel_requests,
         allowed_models_json = EXCLUDED.allowed_models_json,
         allowed_mcp_servers_json = EXCLUDED.allowed_mcp_servers_json,
         blocked_mcp_servers_json = EXCLUDED.blocked_mcp_servers_json,
         blocked_tools_json = EXCLUDED.blocked_tools_json,
         max_tool_schema_est_tokens = EXCLUDED.max_tool_schema_est_tokens,
         max_input_tokens_per_request = EXCLUDED.max_input_tokens_per_request,
         max_cost_usd_per_request = EXCLUDED.max_cost_usd_per_request,
         enforcement_mode = EXCLUDED.enforcement_mode,
         default_member_daily_usd_limit = EXCLUDED.default_member_daily_usd_limit,
         default_member_monthly_usd_limit = EXCLUDED.default_member_monthly_usd_limit,
         default_member_monthly_uncapped = EXCLUDED.default_member_monthly_uncapped,
         allowance_source = EXCLUDED.allowance_source,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING *`,
      [
        policyId,
        scopeType,
        scopeId,
        input.monthlyUsdLimit,
        monthlyUncapped,
        input.dailyUsdLimit !== undefined
          ? input.dailyUsdLimit
          : (existing?.dailyUsdLimit ?? null),
        input.alertPct1 ?? existing?.alertPct1 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct1,
        input.alertPct2 ?? existing?.alertPct2 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct2,
        input.downgradePct ?? existing?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct,
        input.hardStopPct ?? existing?.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
        JSON.stringify(
          input.downgradeMap ?? existing?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
        ),
        input.tempTopupUsd !== undefined ? input.tempTopupUsd : (existing?.tempTopupUsd ?? 0),
        input.tempTopupExpiresAt !== undefined
          ? input.tempTopupExpiresAt
          : (existing?.tempTopupExpiresAt ?? null),
        JSON.stringify(activeGrants),
        input.resetTimezone ?? existing?.resetTimezone ?? 'UTC',
        input.tpmLimit !== undefined ? input.tpmLimit : (existing?.tpmLimit ?? null),
        input.rpmLimit !== undefined ? input.rpmLimit : (existing?.rpmLimit ?? null),
        input.maxParallelRequests !== undefined
          ? input.maxParallelRequests
          : (existing?.maxParallelRequests ?? null),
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
        defaultMemberMonthlyUncapped,
        allowanceSource,
        input.updatedBy ?? existing?.updatedBy ?? 'ops-admin',
      ],
    );
      return mapPolicyRow(res.rows[0]);
    });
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
    const first = unique[0]!;
    const allUniform = unique.every(
      (item) =>
        item.monthlyUsdLimit === first.monthlyUsdLimit &&
        item.monthlyUncapped === first.monthlyUncapped &&
        item.dailyUsdLimit === first.dailyUsdLimit,
    );

    const run = async (): Promise<BudgetPolicy[]> => {
      const byScopeId = new Map<string, BudgetPolicy>();

      if (allUniform) {
        const sortedIds = unique.map((item) => item.scopeId).sort();
        const updateRes = await this.query(
          `UPDATE budget_policies
           SET monthly_usd_limit = $2,
               monthly_uncapped = $3,
               daily_usd_limit = $4,
               allowance_source = 'inherited',
               updated_by = $5,
               updated_at = NOW()
           WHERE scope_type = 'user'
             AND scope_id = ANY($1::text[])
           RETURNING *`,
          [sortedIds, first.monthlyUsdLimit, first.monthlyUncapped, first.dailyUsdLimit, actor],
        );
        for (const row of updateRes.rows) {
          const mapped = mapPolicyRow(row);
          byScopeId.set(mapped.scopeId, mapped);
        }
      }

      const remaining = allUniform ? unique.filter((item) => !byScopeId.has(item.scopeId)) : unique;
      if (remaining.length > 0) {
        const sortedRemaining = [...remaining].sort((a, b) =>
          a.scopeId < b.scopeId ? -1 : a.scopeId > b.scopeId ? 1 : 0,
        );
        const upsertRes = await this.query(
          `INSERT INTO budget_policies (
             policy_id, scope_type, scope_id, monthly_usd_limit, monthly_uncapped, daily_usd_limit,
             alert_pct_1, alert_pct_2, downgrade_pct, hard_stop_pct, downgrade_map_json,
             temp_topup_usd, temp_topup_expires_at, active_topup_grants_json, reset_timezone,
             enforcement_mode, allowance_source, updated_by, updated_at
           )
           SELECT
             u.policy_id, 'user', u.scope_id, u.monthly_usd_limit, u.monthly_uncapped, u.daily_usd_limit,
             $7, $8, $9, $10, $11::jsonb,
             0, NULL, '[]'::jsonb, 'UTC',
             'enforce', 'inherited', $6, NOW()
           FROM unnest(
             $1::uuid[],
             $2::text[],
             $3::numeric[],
             $4::boolean[],
             $5::numeric[]
           ) AS u(policy_id, scope_id, monthly_usd_limit, monthly_uncapped, daily_usd_limit)
           ON CONFLICT (scope_type, scope_id) DO UPDATE SET
             monthly_usd_limit = EXCLUDED.monthly_usd_limit,
             monthly_uncapped = EXCLUDED.monthly_uncapped,
             daily_usd_limit = EXCLUDED.daily_usd_limit,
             allowance_source = 'inherited',
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()
           RETURNING *`,
          [
            sortedRemaining.map(() => crypto.randomUUID()),
            sortedRemaining.map((item) => item.scopeId),
            sortedRemaining.map((item) => item.monthlyUsdLimit),
            sortedRemaining.map((item) => item.monthlyUncapped),
            sortedRemaining.map((item) => item.dailyUsdLimit),
            actor,
            DEFAULT_BUDGET_THRESHOLDS.alertPct1,
            DEFAULT_BUDGET_THRESHOLDS.alertPct2,
            DEFAULT_BUDGET_THRESHOLDS.downgradePct,
            DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
            JSON.stringify({ ...DEFAULT_DOWNGRADE_MAP }),
          ],
        );
        for (const row of upsertRes.rows) {
          const mapped = mapPolicyRow(row);
          byScopeId.set(mapped.scopeId, mapped);
        }
      }

      return unique
        .map((item) => byScopeId.get(item.scopeId))
        .filter((policy): policy is BudgetPolicy => Boolean(policy));
    };

    return this.txClient.getStore() ? run() : this.withTransaction(run);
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
    const sorted = [...unique].sort((a, b) => {
      const ka = `${a.scopeType}:${a.scopeId}`;
      const kb = `${b.scopeType}:${b.scopeId}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const res = await this.query(
      `UPDATE budget_policies AS bp
       SET alert_pct_1 = $3::int,
           alert_pct_2 = LEAST($4::int, GREATEST($3::int, bp.alert_pct_2)),
           downgrade_pct = $4::int,
           hard_stop_pct = $5::int,
           updated_by = $6,
           updated_at = NOW()
       FROM unnest($1::text[], $2::text[]) AS t(scope_type, scope_id)
       WHERE bp.scope_type = t.scope_type
         AND bp.scope_id = t.scope_id
       RETURNING bp.*`,
      [
        sorted.map((t) => t.scopeType),
        sorted.map((t) => t.scopeId),
        input.alertPct1,
        input.downgradePct,
        input.hardStopPct,
        actor,
      ],
    );
    const byKey = new Map<string, BudgetPolicy>();
    for (const row of res.rows) {
      const mapped = mapPolicyRow(row);
      byKey.set(`${mapped.scopeType}:${mapped.scopeId}`, mapped);
    }
    return unique
      .map((target) => byKey.get(`${target.scopeType}:${target.scopeId}`))
      .filter((policy): policy is BudgetPolicy => Boolean(policy));
  }

  public async deleteBudgetPolicy(scopeType: ScopeType, scopeId: string): Promise<boolean> {
    const res = await this.query(
      'DELETE FROM budget_policies WHERE scope_type = $1 AND scope_id = $2',
      [scopeType, scopeId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async lockBudgetPolicyScope(scopeType: ScopeType, scopeId: string): Promise<void> {
    await this.query(
      'SELECT policy_id FROM budget_policies WHERE scope_type = $1 AND scope_id = $2 FOR UPDATE',
      [scopeType, scopeId],
    );
  }

  public async lockScopePairForRebalance(
    scopeA: RebalanceScopeRef,
    scopeB: RebalanceScopeRef,
  ): Promise<void> {
    const ordered = [scopeA, scopeB].sort((a, b) => {
      if (a.scopeType !== b.scopeType) return a.scopeType < b.scopeType ? -1 : 1;
      if (a.scopeId !== b.scopeId) return a.scopeId < b.scopeId ? -1 : 1;
      return 0;
    });
    let prev: RebalanceScopeRef | null = null;
    for (const scope of ordered) {
      if (prev && prev.scopeType === scope.scopeType && prev.scopeId === scope.scopeId) {
        continue;
      }
      prev = scope;
      await this.lockBudgetPolicyScope(scope.scopeType, scope.scopeId);
    }
  }

  public async isUserMemberOfTeam(
    userId: string,
    teamId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const cleanUserId = userId.trim();
    const cleanTeamId = teamId.trim();
    if (!cleanUserId || !cleanTeamId || !isUuid(cleanUserId)) return false;
    const teamRes = await this.query(
      'SELECT active, expires_at FROM teams WHERE team_id = $1',
      [cleanTeamId],
    );
    const teamRow = teamRes.rows[0];
    if (
      !teamRow ||
      !toBool(teamRow.active) ||
      isTeamCohortExpired(toNullIso(teamRow.expires_at), now.getTime())
    ) {
      return false;
    }
    const primaryRes = await this.query(
      'SELECT 1 AS ok FROM users WHERE user_id = $1::uuid AND team_id = $2 LIMIT 1',
      [cleanUserId, cleanTeamId],
    );
    if (primaryRes.rows.length > 0) return true;
    const secondaryRes = await this.query(
      'SELECT 1 AS ok FROM user_team_memberships WHERE user_id = $1::uuid AND team_id = $2 LIMIT 1',
      [cleanUserId, cleanTeamId],
    );
    return secondaryRes.rows.length > 0;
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
      const lockedRes = await this.query(
        'SELECT * FROM budget_policies WHERE scope_type = $1 AND scope_id = $2 FOR UPDATE',
        [scopeType, scopeId],
      );
      const existing = lockedRes.rows[0] ? mapPolicyRow(lockedRes.rows[0]) : null;
      if (!existing) return null;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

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

  // Model Catalog
  public async listModels(): Promise<ModelCatalogEntry[]> {
    const res = await this.query(
      `SELECT mc.*, pc.name AS credential_name
       FROM model_catalog mc
       LEFT JOIN provider_credentials pc ON pc.credential_id = mc.credential_id
       ORDER BY mc.provider ASC, mc.input_usd_per_1m ASC`,
    );
    return res.rows.map(mapModelRow);
  }

  public async listModelsByCredential(credentialId: string): Promise<ModelCatalogEntry[]> {
    const res = await this.query(
      `SELECT mc.*, pc.name AS credential_name
       FROM model_catalog mc
       LEFT JOIN provider_credentials pc ON pc.credential_id = mc.credential_id
       WHERE mc.credential_id = $1
       ORDER BY mc.provider ASC, mc.model_id ASC`,
      [credentialId],
    );
    return res.rows.map(mapModelRow);
  }

  public async getModel(modelId: string): Promise<ModelCatalogEntry | null> {
    const res = await this.query(
      `SELECT mc.*, pc.name AS credential_name
       FROM model_catalog mc
       LEFT JOIN provider_credentials pc ON pc.credential_id = mc.credential_id
       WHERE mc.model_id = $1`,
      [modelId],
    );
    return res.rows[0] ? mapModelRow(res.rows[0]) : null;
  }

  public async createModel(input: CreateModelCatalogInput): Promise<ModelCatalogEntry> {
    const pilotTeamIds = Array.from(
      new Set((input.pilotTeamIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    const fallbackModelIds = normalizeStringList(input.fallbackModelIds);
    const effortLevelsJson = serializeEffortLevelsColumn(input.effortLevels);
    const limits = resolveModelLimits(input.modelId, input);
    const extraHeaders = normalizeExtraHeadersRecord(input.extraHeaders);
    await this.query(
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
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9,
         $10, $11, $12,
         $13, $14::jsonb, $15,
         $16, $17, $18,
         $19, $20, $21,
         $22, $23, $24,
         $25::jsonb, $26, $27, $28,
         $29, $30,
         $31, $32, $33,
         $34::jsonb, $35, $36,
         $37, $38::timestamptz,
         $39::timestamptz, $40, $41,
         $42, $43,
         $44, $45, $46,
         $47, $48::timestamptz,
         NOW()
       )`,
      [
        input.modelId,
        input.displayName,
        input.provider,
        toTrimmedNull(input.publisherId),
        input.tier,
        input.enabled ?? true,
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
        Boolean(input.allowKeylessAuth),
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
        typeof input.lastLiveTestLatencyMs === 'number'
          ? Math.round(input.lastLiveTestLatencyMs)
          : null,
        toTrimmedNull(input.lastLiveTestError),
        toTrimmedNull(input.lastLiveTestRemediation),
        limits.contextWindowTokens,
        limits.maxOutputTokens,
        limits.supportsImages,
        input.cacheWriteUsdPer1m ?? null,
        toTrimmedNull(input.cacheWriteEffectiveAt),
      ],
    );
    return (await this.getModel(input.modelId))!;
  }

  public async updateModel(
    modelId: string,
    input: UpdateModelCatalogInput,
  ): Promise<ModelCatalogEntry | null> {
    const existing = await this.getModel(modelId);
    if (!existing) return null;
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
    const nextLatencyMs =
      input.lastLiveTestLatencyMs !== undefined
        ? input.lastLiveTestLatencyMs
        : (existing.lastLiveTestLatencyMs ?? null);
    await this.query(
      `UPDATE model_catalog
       SET display_name = $1, provider = $2, publisher_id = $3, tier = $4, enabled = $5,
           input_usd_per_1m = $6, output_usd_per_1m = $7, cached_input_usd_per_1m = $8,
           thinking_output_usd_per_1m = $9, long_context_threshold = $10,
           long_context_multiplier = $11, downgrade_target_model_id = $12,
           fallback_model_ids_json = $13::jsonb, effort_levels_json = $14,
           deployment_backend = $15, wire_protocol = $16, upstream_model_id = $17,
           vertex_project = $18, vertex_location = $19, vertex_endpoint_id = $20,
           api_base = $21, api_version = $22, aws_region = $23,
           extra_headers_json = $24::jsonb, auth_header_name = $25,
           auth_header_prefix = $26, allow_keyless_auth = $27,
           credential_id = $28, litellm_model_id = $29,
           lifecycle_status = $30, egress_boundary = $31, billing_reconciliation = $32,
           pilot_team_ids_json = $33::jsonb, deprecation_notice = $34, replacement_model_id = $35,
           compliance_approved_by = $36, compliance_approved_at = $37::timestamptz,
           last_live_test_at = $38::timestamptz, last_live_test_status = $39,
           last_live_test_latency_ms = $40, last_live_test_error = $41,
           last_live_test_remediation = $42, context_window_tokens = $43,
           max_output_tokens = $44, supports_images = $45,
           cache_write_usd_per_1m = $46, cache_write_effective_at = $47::timestamptz,
           updated_at = NOW()
       WHERE model_id = $48`,
      [
        input.displayName ?? existing.displayName,
        input.provider ?? existing.provider,
        input.publisherId !== undefined
          ? toTrimmedNull(input.publisherId)
          : (existing.publisherId ?? null),
        input.tier ?? existing.tier,
        input.enabled ?? existing.enabled,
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
        input.allowKeylessAuth !== undefined
          ? Boolean(input.allowKeylessAuth)
          : Boolean(existing.allowKeylessAuth),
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
        typeof nextLatencyMs === 'number' ? Math.round(nextLatencyMs) : null,
        input.lastLiveTestError !== undefined
          ? toTrimmedNull(input.lastLiveTestError)
          : (existing.lastLiveTestError ?? null),
        input.lastLiveTestRemediation !== undefined
          ? toTrimmedNull(input.lastLiveTestRemediation)
          : (existing.lastLiveTestRemediation ?? null),
        nextLimits.contextWindowTokens,
        nextLimits.maxOutputTokens,
        nextLimits.supportsImages,
        input.cacheWriteUsdPer1m !== undefined
          ? input.cacheWriteUsdPer1m
          : (existing.cacheWriteUsdPer1m ?? null),
        input.cacheWriteEffectiveAt !== undefined
          ? toTrimmedNull(input.cacheWriteEffectiveAt)
          : (existing.cacheWriteEffectiveAt ?? null),
        modelId,
      ],
    );
    return this.getModel(modelId);
  }

  public async deleteModel(modelId: string): Promise<boolean> {
    const res = await this.query('DELETE FROM model_catalog WHERE model_id = $1', [modelId]);
    return (res.rowCount ?? 0) > 0;
  }

  // Provider Credentials (Metadata Only — Never Stores Plaintext API Keys)
  public async listProviderCredentials(): Promise<ProviderCredential[]> {
    const res = await this.query(
      `SELECT pc.*, COALESCE(mc.cnt, 0) AS bound_model_count
       FROM provider_credentials pc
       LEFT JOIN (
         SELECT credential_id, COUNT(*)::int AS cnt
         FROM model_catalog
         WHERE credential_id IS NOT NULL
         GROUP BY credential_id
       ) mc ON mc.credential_id = pc.credential_id
       ORDER BY pc.provider ASC, pc.name ASC, pc.created_at ASC`,
    );
    return res.rows.map(mapProviderCredentialRow);
  }

  public async getProviderCredential(credentialId: string): Promise<ProviderCredential | null> {
    const res = await this.query(
      `SELECT pc.*,
              (SELECT COUNT(*)::int FROM model_catalog mc WHERE mc.credential_id = pc.credential_id) AS bound_model_count
       FROM provider_credentials pc
       WHERE pc.credential_id = $1`,
      [credentialId],
    );
    return res.rows[0] ? mapProviderCredentialRow(res.rows[0]) : null;
  }

  public async createProviderCredential(
    input: CreateProviderCredentialRecordInput,
  ): Promise<ProviderCredential> {
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;
    const credentialId = input.credentialId?.trim() || slugify('cred', input.name);
    await this.query(
      `INSERT INTO provider_credentials (
         credential_id, name, provider, storage_mode,
         secret_manager_ref, masked_key_preview, key_fingerprint_sha256,
         litellm_credential_name, api_base, api_version,
         status, last_tested_at, last_test_status, last_test_message,
         rotated_at, expires_at, created_by, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7,
         $8, $9, $10,
         $11, $12::timestamptz, $13, $14,
         $15::timestamptz, $16::timestamptz, $17, $18::timestamptz, $19::timestamptz
       )`,
      [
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
      ],
    );
    return (await this.getProviderCredential(credentialId))!;
  }

  public async updateProviderCredential(
    credentialId: string,
    patch: UpdateProviderCredentialRecordInput,
  ): Promise<ProviderCredential | null> {
    const existing = await this.getProviderCredential(credentialId);
    if (!existing) return null;
    await this.query(
      `UPDATE provider_credentials
       SET name = $1, provider = $2, storage_mode = $3,
           secret_manager_ref = $4, masked_key_preview = $5, key_fingerprint_sha256 = $6,
           litellm_credential_name = $7, api_base = $8, api_version = $9,
           status = $10, last_tested_at = $11::timestamptz, last_test_status = $12,
           last_test_message = $13, rotated_at = $14::timestamptz, expires_at = $15::timestamptz,
           updated_at = NOW()
       WHERE credential_id = $16`,
      [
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
        credentialId,
      ],
    );
    return this.getProviderCredential(credentialId);
  }

  public async deleteProviderCredential(credentialId: string): Promise<boolean> {
    return this.withTransaction(async () => {
      const boundRes = await this.query(
        'SELECT model_id FROM model_catalog WHERE credential_id = $1 ORDER BY model_id ASC FOR SHARE',
        [credentialId],
      );
      if (boundRes.rows.length > 0) {
        throw new CredentialInUseError(
          credentialId,
          boundRes.rows.map((r) => String(r.model_id)),
        );
      }
      const res = await this.query(
        'DELETE FROM provider_credentials WHERE credential_id = $1',
        [credentialId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  // Ops Settings
  public async hasOpsSettings(): Promise<boolean> {
    const res = await this.query("SELECT 1 AS ok FROM ops_settings WHERE id = 'default'");
    return res.rows.length > 0;
  }

  public async getOpsSettings(): Promise<OpsSettings> {
    const res = await this.query("SELECT * FROM ops_settings WHERE id = 'default'");
    if (res.rows[0]) return mapOpsRow(res.rows[0]);
    return this.upsertOpsSettings({});
  }

  public async getRawLaptopSafetyPolicyJson(): Promise<string | null> {
    const res = await this.query(
      "SELECT laptop_safety_policy_json FROM ops_settings WHERE id = 'default'",
    );
    const raw = res.rows[0]?.laptop_safety_policy_json;
    if (raw === null || raw === undefined) {
      return null;
    }
    return typeof raw === 'string' ? raw : JSON.stringify(raw);
  }

  public async getPendingDeveloperDefault(): Promise<PendingDeveloperAllowanceDefault | null> {
    const res = await this.query(
      `SELECT pending_default_daily_usd_limit,
              pending_default_monthly_usd_limit,
              pending_default_monthly_uncapped,
              pending_default_reset_custom,
              pending_default_effective_date,
              pending_default_updated_by,
              pending_default_set_at
       FROM ops_settings
       WHERE id = 'default'`,
    );
    const row = res.rows[0];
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
      setAt: toNullIso(row.pending_default_set_at) ?? new Date().toISOString(),
    };
  }

  public async setPendingDeveloperDefault(pending: PendingDeveloperAllowanceDefault): Promise<void> {
    if (!(await this.hasOpsSettings())) {
      await this.upsertOpsSettings({});
    }
    await this.query(
      `UPDATE ops_settings
       SET pending_default_daily_usd_limit = $1,
           pending_default_monthly_usd_limit = $2,
           pending_default_monthly_uncapped = $3,
           pending_default_reset_custom = $4,
           pending_default_effective_date = $5,
           pending_default_updated_by = $6,
           pending_default_set_at = $7::timestamptz
       WHERE id = 'default'`,
      [
        pending.dailyUsdLimit,
        pending.monthlyUsdLimit,
        pending.monthlyUncapped,
        pending.resetCustomOverrides,
        pending.effectiveDate,
        pending.updatedBy,
        pending.setAt,
      ],
    );
  }

  public async clearPendingDeveloperDefault(): Promise<void> {
    if (!(await this.hasOpsSettings())) return;
    await this.query(
      `UPDATE ops_settings
       SET pending_default_daily_usd_limit = NULL,
           pending_default_monthly_usd_limit = NULL,
           pending_default_monthly_uncapped = NULL,
           pending_default_reset_custom = NULL,
           pending_default_effective_date = NULL,
           pending_default_updated_by = NULL,
           pending_default_set_at = NULL
       WHERE id = 'default'`,
    );
  }

  public async getLastDeveloperDefaultUndo(): Promise<string | null> {
    const res = await this.query(
      "SELECT last_default_change_undo_json FROM ops_settings WHERE id = 'default'",
    );
    return toNullStr(res.rows[0]?.last_default_change_undo_json);
  }

  public async setLastDeveloperDefaultUndo(undoJson: string | null): Promise<void> {
    if (!(await this.hasOpsSettings())) {
      if (undoJson === null) return;
      await this.upsertOpsSettings({});
    }
    await this.query(
      "UPDATE ops_settings SET last_default_change_undo_json = $1 WHERE id = 'default'",
      [undoJson],
    );
  }

  public async claimLastDeveloperDefaultUndo(expectedUndoJson: string): Promise<boolean> {
    const res = await this.query(
      "UPDATE ops_settings SET last_default_change_undo_json = NULL WHERE id = 'default' AND last_default_change_undo_json = $1",
      [expectedUndoJson],
    );
    return Number(res.rowCount ?? 0) > 0;
  }

  public async upsertOpsSettings(input: UpdateOpsSettingsInput): Promise<OpsSettings> {
    return this.withTransaction(async () => {
      let resCur = await this.query("SELECT * FROM ops_settings WHERE id = 'default' FOR UPDATE");
      if (!resCur.rows[0]) {
        await this.query(
          "SELECT pg_advisory_xact_lock(2147483101, hashtext('ops_settings:default'))",
        );
        resCur = await this.query("SELECT * FROM ops_settings WHERE id = 'default' FOR UPDATE");
      }
      const now = new Date().toISOString();
    const current = resCur.rows[0] ? mapOpsRow(resCur.rows[0]) : makeDefaultOpsSettings(now);
    const resolvedLaptopSafety = resolveLaptopSafetyPolicyUpdate(
      input.laptopSafetyPolicy,
      current.laptopSafetyPolicy,
      resCur.rows[0]?.laptop_safety_policy_json,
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

    const res = await this.query(
      `INSERT INTO ops_settings (
         id, model_armor_mode, model_armor_template_id, fail_closed_on_redis_error,
         slack_webhook_url, teams_webhook_url, alert_email_recipients_json,
         default_reset_timezone, gateway_public_host, control_plane_host,
         prompt_audit_retention_days, auto_downgrade_enabled, allow_phase1_static_keys,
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
         min_client_version, billing_cycle_start_day, default_downgrade_model_id, default_fallback_model_ids_json, allow_org_admin_self_approval, eval_default_max_budget_usd, eval_hard_max_budget_usd, updated_by, model_armor_tool_result_pi_action, pending_billing_cycle_start_day, pending_billing_cycle_effective_at, laptop_safety_policy_json, copilot_enabled, copilot_default_model_id, copilot_small_task_model_id, dist_terminal_agent_enabled, claude_code_enabled, claude_code_default_model_id, claude_code_small_task_model_id, claude_code_opus_model_id, claude_code_sonnet_model_id, claude_code_disable_nonessential_traffic, codex_enabled, codex_default_model_id, codex_reasoning_effort, updated_at
       ) VALUES ('default', $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42, $43, $44, $45, $46, $47, $48, $49, $50, $51::jsonb, $52, $53, $54, $55, $56, $57, $58::timestamptz, $59, $60, $61, $62, $63, $64, $65, $66, $67, $68, $69, $70, $71, $72, NOW())
       ON CONFLICT (id) DO UPDATE SET
         model_armor_mode = EXCLUDED.model_armor_mode,
         model_armor_template_id = EXCLUDED.model_armor_template_id,
         fail_closed_on_redis_error = EXCLUDED.fail_closed_on_redis_error,
         slack_webhook_url = EXCLUDED.slack_webhook_url,
         teams_webhook_url = EXCLUDED.teams_webhook_url,
         alert_email_recipients_json = EXCLUDED.alert_email_recipients_json,
         default_reset_timezone = EXCLUDED.default_reset_timezone,
         gateway_public_host = EXCLUDED.gateway_public_host,
         control_plane_host = EXCLUDED.control_plane_host,
         prompt_audit_retention_days = EXCLUDED.prompt_audit_retention_days,
         auto_downgrade_enabled = EXCLUDED.auto_downgrade_enabled,
         allow_phase1_static_keys = EXCLUDED.allow_phase1_static_keys,
         allow_managed_vault_api_keys = EXCLUDED.allow_managed_vault_api_keys,
         allow_private_vpc_endpoints = EXCLUDED.allow_private_vpc_endpoints,
         allowed_private_endpoint_hosts_json = EXCLUDED.allowed_private_endpoint_hosts_json,
         default_user_monthly_usd_limit = EXCLUDED.default_user_monthly_usd_limit,
         default_user_daily_usd_limit = EXCLUDED.default_user_daily_usd_limit,
         seat_benchmark_usd_per_user = EXCLUDED.seat_benchmark_usd_per_user,
         seat_price_confirmed = EXCLUDED.seat_price_confirmed,
         cache_target_pct = EXCLUDED.cache_target_pct,
         runaway_hourly_usd = EXCLUDED.runaway_hourly_usd,
         runaway_hourly_req = EXCLUDED.runaway_hourly_req,
         bq_billing_export_table = EXCLUDED.bq_billing_export_table,
         bq_agy_vertex_direct_table = EXCLUDED.bq_agy_vertex_direct_table,
         bq_agy_vertex_audit_table = EXCLUDED.bq_agy_vertex_audit_table,
         deployment_profile = EXCLUDED.deployment_profile,
         zero_exposure_broker_enabled = EXCLUDED.zero_exposure_broker_enabled,
         broker_access_token_ttl_seconds = EXCLUDED.broker_access_token_ttl_seconds,
         broker_refresh_token_ttl_days = EXCLUDED.broker_refresh_token_ttl_days,
         max_devices_per_user = EXCLUDED.max_devices_per_user,
         enforce_antigravity_client_only = EXCLUDED.enforce_antigravity_client_only,
         require_citizen_id_dedup = EXCLUDED.require_citizen_id_dedup,
         dist_ide_extension_enabled = EXCLUDED.dist_ide_extension_enabled,
         dist_desktop_installer_enabled = EXCLUDED.dist_desktop_installer_enabled,
         dist_mdm_kits_enabled = EXCLUDED.dist_mdm_kits_enabled,
         dist_browser_workspace_enabled = EXCLUDED.dist_browser_workspace_enabled,
         allow_pipe_to_shell_installers = EXCLUDED.allow_pipe_to_shell_installers,
         primary_distribution_channel = EXCLUDED.primary_distribution_channel,
         extension_publisher_id = EXCLUDED.extension_publisher_id,
         extension_marketplace_url = EXCLUDED.extension_marketplace_url,
         official_download_domain = EXCLUDED.official_download_domain,
         hosted_cloud_ide_url = EXCLUDED.hosted_cloud_ide_url,
         display_currency = EXCLUDED.display_currency,
         exchange_rate_to_usd = EXCLUDED.exchange_rate_to_usd,
         topup_auto_approve_max_usd = EXCLUDED.topup_auto_approve_max_usd,
         topup_bu_admin_threshold_usd = EXCLUDED.topup_bu_admin_threshold_usd,
         topup_org_admin_threshold_usd = EXCLUDED.topup_org_admin_threshold_usd,
         min_client_version = EXCLUDED.min_client_version,
         billing_cycle_start_day = EXCLUDED.billing_cycle_start_day,
         default_downgrade_model_id = EXCLUDED.default_downgrade_model_id,
         default_fallback_model_ids_json = EXCLUDED.default_fallback_model_ids_json,
         allow_org_admin_self_approval = EXCLUDED.allow_org_admin_self_approval,
         eval_default_max_budget_usd = EXCLUDED.eval_default_max_budget_usd,
         eval_hard_max_budget_usd = EXCLUDED.eval_hard_max_budget_usd,
         model_armor_tool_result_pi_action = EXCLUDED.model_armor_tool_result_pi_action,
         pending_billing_cycle_start_day = EXCLUDED.pending_billing_cycle_start_day,
         pending_billing_cycle_effective_at = EXCLUDED.pending_billing_cycle_effective_at,
         laptop_safety_policy_json = EXCLUDED.laptop_safety_policy_json,
         copilot_enabled = EXCLUDED.copilot_enabled,
         copilot_default_model_id = EXCLUDED.copilot_default_model_id,
         copilot_small_task_model_id = EXCLUDED.copilot_small_task_model_id,
         dist_terminal_agent_enabled = EXCLUDED.dist_terminal_agent_enabled,
         claude_code_enabled = EXCLUDED.claude_code_enabled,
         claude_code_default_model_id = EXCLUDED.claude_code_default_model_id,
         claude_code_small_task_model_id = EXCLUDED.claude_code_small_task_model_id,
         claude_code_opus_model_id = EXCLUDED.claude_code_opus_model_id,
         claude_code_sonnet_model_id = EXCLUDED.claude_code_sonnet_model_id,
         claude_code_disable_nonessential_traffic = EXCLUDED.claude_code_disable_nonessential_traffic,
         codex_enabled = EXCLUDED.codex_enabled,
         codex_default_model_id = EXCLUDED.codex_default_model_id,
         codex_reasoning_effort = EXCLUDED.codex_reasoning_effort,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING *`,
      [
        next.modelArmorMode,
        next.modelArmorTemplateId,
        next.failClosedOnRedisError,
        next.slackWebhookUrl,
        next.teamsWebhookUrl,
        JSON.stringify(next.alertEmailRecipients),
        next.defaultResetTimezone,
        next.gatewayPublicHost,
        next.controlPlaneHost,
        next.promptAuditRetentionDays,
        next.autoDowngradeEnabled,
        next.allowPhase1StaticKeys,
        next.allowManagedVaultApiKeys ?? true,
        next.allowPrivateVpcEndpoints ?? false,
        JSON.stringify(next.allowedPrivateEndpointHosts ?? []),
        next.defaultUserMonthlyUsdLimit ?? DEFAULT_USER_MONTHLY_USD_FALLBACK,
        next.defaultUserDailyUsdLimit !== undefined
          ? next.defaultUserDailyUsdLimit
          : DEFAULT_USER_DAILY_USD_FALLBACK,
        next.seatBenchmarkUsdPerUser ?? 30,
        next.seatPriceConfirmed ?? false,
        next.cacheTargetPct ?? 70,
        next.runawayHourlyUsdThreshold ?? 15,
        next.runawayHourlyReqThreshold ?? 30,
        next.bqBillingExportTable,
        next.bqAgyVertexDirectTable ?? null,
        next.bqAgyVertexAuditTable ?? null,
        next.deploymentProfile ?? 'enterprise',
        next.zeroExposureBrokerEnabled ?? true,
        next.brokerAccessTokenTtlSeconds ?? 900,
        next.brokerRefreshTokenTtlDays ?? 14,
        next.maxDevicesPerUser ?? 2,
        next.enforceAntigravityClientOnly ?? false,
        next.requireCitizenIdDedup ?? false,
        next.distIdeExtensionEnabled ?? true,
        next.distDesktopInstallerEnabled ?? false,
        next.distMdmKitsEnabled ?? true,
        next.distBrowserWorkspaceEnabled ?? false,
        next.allowPipeToShellInstallers ?? false,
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
        next.minClientVersion ?? null,
        next.billingCycleStartDay ?? 1,
        next.defaultDowngradeModelId ?? null,
        JSON.stringify(next.defaultFallbackModelIds ?? []),
        next.allowOrgAdminSelfApproval ?? true,
        next.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD,
        next.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD,
        next.updatedBy ?? null,
        next.modelArmorToolResultPiAction ?? 'leave_out',
        next.pendingBillingCycleStartDay ?? null,
        next.pendingBillingCycleEffectiveAt ?? null,
        resolvedLaptopSafety.rawJson,
        next.copilotEnabled ?? true,
        next.copilotDefaultModelId ?? null,
        next.copilotSmallTaskModelId ?? null,
        next.distTerminalAgentEnabled ?? false,
        next.claudeCodeEnabled ?? false,
        next.claudeCodeDefaultModelId ?? null,
        next.claudeCodeSmallTaskModelId ?? null,
        next.claudeCodeOpusModelId ?? null,
        next.claudeCodeSonnetModelId ?? null,
        next.claudeCodeDisableNonessentialTraffic ?? false,
        next.codexEnabled ?? false,
        next.codexDefaultModelId ?? null,
        next.codexReasoningEffort ?? null,
      ],
    );
      return mapOpsRow(res.rows[0]);
    });
  }

  // Onboarding Wizard State
  public async hasOnboardingState(): Promise<boolean> {
    const res = await this.query("SELECT 1 AS ok FROM onboarding_state WHERE id = 'default'");
    return res.rows.length > 0;
  }

  public async getOnboardingState(): Promise<OnboardingState> {
    const res = await this.query("SELECT * FROM onboarding_state WHERE id = 'default'");
    if (res.rows[0]) return mapOnboardingRow(res.rows[0]);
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
    const resCur = await this.query("SELECT * FROM onboarding_state WHERE id = 'default'");
    const now = new Date().toISOString();
    const current: OnboardingState = resCur.rows[0]
      ? mapOnboardingRow(resCur.rows[0])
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

    const res = await this.query(
      `INSERT INTO onboarding_state (
         id, completed, current_step, steps_completed_json,
         completed_by, completed_at, updated_at
       ) VALUES ('default', $1, $2, $3::jsonb, $4, $5::timestamptz, NOW())
       ON CONFLICT (id) DO UPDATE SET
         completed = EXCLUDED.completed,
         current_step = EXCLUDED.current_step,
         steps_completed_json = EXCLUDED.steps_completed_json,
         completed_by = EXCLUDED.completed_by,
         completed_at = EXCLUDED.completed_at,
         updated_at = NOW()
       RETURNING *`,
      [
        next.completed,
        next.currentStep,
        JSON.stringify(next.stepsCompleted),
        next.completedBy,
        next.completedAt,
      ],
    );
    return mapOnboardingRow(res.rows[0]);
  }

  // Top-Up Requests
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
    LEFT JOIN users su
      ON t.scope_type = 'user'
     AND su.user_id = CASE
       WHEN t.scope_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN t.scope_id::uuid
       ELSE NULL
     END
    LEFT JOIN teams st ON t.scope_type = 'team' AND st.team_id = t.scope_id
    LEFT JOIN business_units sb ON t.scope_type = 'bu' AND sb.bu_id = t.scope_id
    LEFT JOIN organizations so ON t.scope_type = 'org' AND so.org_id = t.scope_id
    LEFT JOIN users au ON t.approver_email IS NOT NULL AND LOWER(au.email) = LOWER(t.approver_email)`;

  private mapTopUpRow(r: PgRow, nowMs = Date.now()): TopUpRequest {
    const scopeType = String(r.scope_type) as TopUpScopeType;
    const scopeId = String(r.scope_id);
    const scopeName = (() => {
      if (scopeType === 'user') {
        if (r.scope_user_email !== null && r.scope_user_email !== undefined) {
          const email = String(r.scope_user_email);
          const displayName = String(r.scope_user_display_name ?? email);
          return `${displayName} (${email})`;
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
      requestId: String(r.request_id),
      requesterUserId: toNullStr(r.requester_user_id),
      submittedByUserId: toNullStr(r.submitted_by_user_id),
      requesterEmail: String(r.requester_email ?? 'unknown@enterprise.local'),
      requesterName: String(r.requester_name ?? 'Unknown User'),
      scopeType,
      scopeId,
      scopeName,
      requestedUsd: toNum(r.requested_usd),
      approvedUsd:
        r.approved_usd === null || r.approved_usd === undefined ? null : toNum(r.approved_usd),
      durationDays: toNum(r.duration_days, 7),
      targetPeriod,
      justification: String(r.justification),
      status: (() => {
        const rawStatus = String(r.status) as TopUpStatus;
        const exp = toNullIso(r.expires_at);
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
      decidedAt: toNullIso(r.decided_at),
      expiresAt: toNullIso(r.expires_at),
      expiryWarningSentAt: toNullIso(r.expiry_warning_sent_at),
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
      lastEscalatedAt: toNullIso(r.last_escalated_at),
      createdAt: toIso(r.created_at),
    };
  }

  private buildTopUpWhereClause(
    filter?: Omit<ListTopUpRequestsFilter, 'limit' | 'offset'>,
  ): { where: string; params: unknown[]; empty: boolean } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.status === 'expired') {
      clauses.push("(t.status = 'expired' OR (t.status = 'approved' AND t.expires_at IS NOT NULL AND t.expires_at <= NOW()))");
    } else if (filter?.status === 'approved') {
      clauses.push("(t.status = 'approved' AND (t.expires_at IS NULL OR t.expires_at > NOW()))");
    } else if (filter?.status) {
      params.push(filter.status);
      clauses.push(`t.status = $${params.length}`);
    }
    if (filter?.scopeType) {
      params.push(filter.scopeType);
      clauses.push(`t.scope_type = $${params.length}`);
    }
    if (filter?.scopeId) {
      params.push(filter.scopeId);
      clauses.push(`t.scope_id = $${params.length}`);
    }
    if (filter?.requesterUserId) {
      if (!isUuid(filter.requesterUserId)) {
        return { where: '', params: [], empty: true };
      }
      params.push(filter.requesterUserId);
      clauses.push(`t.requester_user_id = $${params.length}::uuid`);
    }
    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
      empty: false,
    };
  }

  public async listTopUpRequests(filter?: ListTopUpRequestsFilter): Promise<TopUpRequest[]> {
    const { where, params, empty } = this.buildTopUpWhereClause(filter);
    if (empty) return [];
    const { limit, offset } = normalizeTopUpPagination(filter);
    params.push(limit);
    const lIdx = params.length;
    params.push(offset);
    const oIdx = params.length;
    const res = await this.query(
      `${PgControlPlaneRepository.TOPUP_SELECT_SQL}
       ${where}
       ORDER BY CASE t.status WHEN 'pending' THEN 0 ELSE 1 END, t.created_at DESC
       LIMIT $${lIdx} OFFSET $${oIdx}`,
      params,
    );
    const nowMs = Date.now();
    return res.rows.map((r) => this.mapTopUpRow(r, nowMs));
  }

  public async countTopUpRequests(
    filter?: Omit<ListTopUpRequestsFilter, 'limit' | 'offset'>,
  ): Promise<number> {
    const { where, params, empty } = this.buildTopUpWhereClause(filter);
    if (empty) return 0;
    const res = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM topup_requests t ${where}`,
      params,
    );
    return Math.round(toNum(res.rows[0]?.cnt, 0));
  }

  public async hasAutoApprovedTopUpInPeriod(
    params: HasAutoApprovedTopUpInPeriodParams,
  ): Promise<boolean> {
    const scopeId = params.userId.trim();
    if (!scopeId) return false;
    const scopeType = params.scopeType ?? 'user';
    const clauses = [
      'scope_type = $1',
      'scope_id = $2',
      "status IN ('approved', 'expired')",
      "(approver_email = 'policy:auto_approve' OR STRPOS(COALESCE(decision_note, ''), 'policy:auto_approve') > 0)",
      'COALESCE(decided_at, created_at) >= $3::timestamptz',
    ];
    const args: unknown[] = [scopeType, scopeId, params.sinceIso];
    if (params.untilIso) {
      args.push(params.untilIso);
      clauses.push(`COALESCE(decided_at, created_at) < $${args.length}::timestamptz`);
    }
    const res = await this.query(
      `SELECT 1 AS ok FROM topup_requests WHERE ${clauses.join(' AND ')} LIMIT 1`,
      args,
    );
    return res.rows.length > 0;
  }

  public async getTopUpRequest(requestId: string): Promise<TopUpRequest | null> {
    if (!isUuid(requestId)) return null;
    const res = await this.query(
      `${PgControlPlaneRepository.TOPUP_SELECT_SQL} WHERE t.request_id = $1::uuid`,
      [requestId],
    );
    return res.rows[0] ? this.mapTopUpRow(res.rows[0]) : null;
  }

  public async findPendingTopUpRequest(
    scopeType: TopUpScopeType,
    scopeId: string,
  ): Promise<TopUpRequest | null> {
    const res = await this.query(
      `${PgControlPlaneRepository.TOPUP_SELECT_SQL}
       WHERE t.scope_type = $1 AND t.scope_id = $2 AND t.status = 'pending'
       ORDER BY t.created_at ASC, t.request_id ASC
       LIMIT 1`,
      [scopeType, scopeId],
    );
    return res.rows[0] ? this.mapTopUpRow(res.rows[0]) : null;
  }

  public async addTopUpRequestSupporter(
    requestId: string,
    userId: string,
  ): Promise<TopUpRequest | null> {
    if (!isUuid(requestId)) return null;
    const cleanUserId = userId.trim();
    if (!cleanUserId) return this.getTopUpRequest(requestId);
    return this.withTransaction(async () => {
      const res = await this.query(
        `SELECT requester_user_id, supporter_user_ids_json
         FROM topup_requests
         WHERE request_id = $1::uuid AND status = 'pending'
         FOR UPDATE`,
        [requestId],
      );
      const row = res.rows[0];
      if (!row) return null;
      const requesterId = toNullStr(row.requester_user_id);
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
        await this.query(
          `UPDATE topup_requests
           SET supporter_user_ids_json = $1, requester_count = $2
           WHERE request_id = $3::uuid AND status = 'pending'`,
          [JSON.stringify(supporters), nextCount, requestId],
        );
      }
      return this.getTopUpRequest(requestId);
    });
  }

  public async updateTopUpEscalation(
    requestId: string,
    stage: number,
    escalatedAtIso: string,
  ): Promise<boolean> {
    if (!isUuid(requestId)) return false;
    const res = await this.query(
      `UPDATE topup_requests
       SET escalation_stage = $1, last_escalated_at = $2::timestamptz
       WHERE request_id = $3::uuid AND status = 'pending'`,
      [Math.max(0, Math.trunc(stage)), escalatedAtIso, requestId],
    );
    return (res.rowCount ?? 0) > 0;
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
    const res = isUuid(cleanUserId)
      ? await this.query(
          `${PgControlPlaneRepository.TOPUP_SELECT_SQL}
           WHERE t.requester_user_id = $1::uuid
              OR t.supporter_user_ids_json LIKE $2 ESCAPE '\\'
           ORDER BY COALESCE(t.decided_at, t.created_at) DESC, t.created_at DESC
           LIMIT $3`,
          [cleanUserId, likePattern, safeLimit * 2],
        )
      : await this.query(
          `${PgControlPlaneRepository.TOPUP_SELECT_SQL}
           WHERE t.supporter_user_ids_json LIKE $1 ESCAPE '\\'
           ORDER BY COALESCE(t.decided_at, t.created_at) DESC, t.created_at DESC
           LIMIT $2`,
          [likePattern, safeLimit * 2],
        );
    return res.rows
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
    const targetPeriod: TopUpTargetPeriod =
      input.targetPeriod ?? (input.scopeType === 'user' ? 'daily' : 'monthly');
    await this.query(
      `INSERT INTO topup_requests (
         request_id, requester_user_id, submitted_by_user_id, scope_type, scope_id, requested_usd,
         duration_days, target_period, justification, status, approver_email, decision_note,
         decided_at, expires_at, escalation_stage, last_escalated_at, created_at
       ) VALUES (
         $1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
         $13::timestamptz, $14::timestamptz, $15, $16::timestamptz, COALESCE($17::timestamptz, NOW())
       )`,
      [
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
        input.createdAt ?? null,
      ],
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
      approvedUsd?: number | null;
    },
  ): Promise<TopUpRequest | null> {
    if (!isUuid(requestId)) return null;
    const res = await this.query(
      `UPDATE topup_requests
       SET status = $1, approver_email = $2, decision_note = $3,
           decided_at = $4::timestamptz, expires_at = $5::timestamptz, approved_usd = $7
       WHERE request_id = $6::uuid AND status = 'pending'
       RETURNING request_id`,
      [
        input.status,
        input.approverEmail,
        input.decisionNote,
        input.decidedAt,
        input.expiresAt,
        requestId,
        input.approvedUsd ?? null,
      ],
    );
    if (!res.rowCount) return null;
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
    if (!isUuid(requestId)) return null;
    const allowed: Array<'pending' | 'approved'> = Array.from(
      new Set(
        (options?.allowedStatuses ?? ['pending', 'approved']).filter(
          (s): s is 'pending' | 'approved' => s === 'pending' || s === 'approved',
        ),
      ),
    );
    if (allowed.length === 0) return null;
    return this.withTransaction(async () => {
      const lockRes = await this.query(
        'SELECT request_id, status, expires_at FROM topup_requests WHERE request_id = $1::uuid FOR UPDATE',
        [requestId],
      );
      if (!lockRes.rows[0]) return null;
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

      const res = await this.query(
        `UPDATE topup_requests
         SET status = 'rejected',
             approver_email = $1,
             decision_note = $2,
             decided_at = $3::timestamptz,
             expires_at = $4::timestamptz
         WHERE request_id = $5::uuid AND status = ANY($6::text[])
         RETURNING request_id`,
        [
          actorEmail,
          cleanReason,
          nowIso,
          priorStatus === 'approved' ? nowIso : null,
          requestId,
          allowed,
        ],
      );
      if (!res.rowCount) return null;

      let updatedPolicy: BudgetPolicy | null = null;
      let revokedGrantUsd = 0;

      if (priorStatus === 'approved') {
        await this.lockBudgetPolicyScope(existing.scopeType, existing.scopeId);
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
    const res = await this.query(
      `UPDATE topup_requests
       SET status = 'expired'
       WHERE status = 'approved' AND expires_at IS NOT NULL AND expires_at <= $1::timestamptz`,
      [now.toISOString()],
    );
    return res.rowCount ?? 0;
  }

  public async listExpiringTeamTopUps(
    withinIso: string,
    nowIso?: string,
  ): Promise<TopUpRequest[]> {
    const floorIso = nowIso ?? new Date().toISOString();
    const parsedFloorMs = Date.parse(floorIso);
    const floorMs = Number.isFinite(parsedFloorMs) ? parsedFloorMs : Date.now();
    const res = await this.query(
      `${PgControlPlaneRepository.TOPUP_SELECT_SQL}
       WHERE t.status = 'approved'
         AND t.scope_type IN ('team', 'bu', 'org')
         AND t.expiry_warning_sent_at IS NULL
         AND t.expires_at IS NOT NULL
         AND t.expires_at > $1::timestamptz
         AND t.expires_at <= $2::timestamptz
       ORDER BY t.expires_at ASC, t.request_id ASC`,
      [floorIso, withinIso],
    );
    return res.rows.map((r) => this.mapTopUpRow(r, floorMs));
  }

  public async markTopUpExpiryWarningSent(id: string, sentAtIso: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    const res = await this.query(
      `UPDATE topup_requests
       SET expiry_warning_sent_at = $1::timestamptz
       WHERE request_id = $2::uuid AND expiry_warning_sent_at IS NULL`,
      [sentAtIso, id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // Identity Config, Multi-IdP Sources, Group Mappings & User Identities
  private async findDefaultSourceIdForProvider(provider: IdpProvider): Promise<string | null> {
    const res = await this.query(
      `SELECT source_id
       FROM idp_sources
       WHERE provider = $1
       ORDER BY is_primary DESC, priority ASC, created_at ASC
       LIMIT 1`,
      [provider],
    );
    return res.rows[0] ? toNullStr(res.rows[0].source_id) : null;
  }

  private async writeIdpConfigRow(next: IdpConfig): Promise<IdpConfig> {
    const samlCert = toTrimmedNull(next.samlCertificatePem ?? next.samlCertPem);
    const res = await this.query(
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
         'default', $1, $2, $3, $4,
         $5, $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15, $16, $17, $18,
         $19, $20,
         $21, $22,
         $23, $24,
         $25, $26::timestamptz,
         $27::timestamptz, $28::timestamptz, $29,
         $30, $31, $32,
         $33::timestamptz, $34, $35,
         $36, $37, $38,
         $39, $40, $41::timestamptz,
         $42::timestamptz, $43
       )
       ON CONFLICT (id) DO UPDATE SET
         active_provider = EXCLUDED.active_provider,
         entra_tenant_id = EXCLUDED.entra_tenant_id,
         entra_client_id = EXCLUDED.entra_client_id,
         entra_issuer_url = EXCLUDED.entra_issuer_url,
         gcp_client_id = EXCLUDED.gcp_client_id,
         gcp_domain = EXCLUDED.gcp_domain,
         gcp_customer_id = EXCLUDED.gcp_customer_id,
         oidc_issuer_url = EXCLUDED.oidc_issuer_url,
         oidc_client_id = EXCLUDED.oidc_client_id,
         oidc_groups_claim = EXCLUDED.oidc_groups_claim,
         oidc_scopes = EXCLUDED.oidc_scopes,
         oidc_acr_values = EXCLUDED.oidc_acr_values,
         oidc_citizen_id_claim = EXCLUDED.oidc_citizen_id_claim,
         saml_entity_id = EXCLUDED.saml_entity_id,
         saml_sso_url = EXCLUDED.saml_sso_url,
         saml_cert_pem = EXCLUDED.saml_cert_pem,
         saml_metadata_url = EXCLUDED.saml_metadata_url,
         saml_allow_idp_initiated = EXCLUDED.saml_allow_idp_initiated,
         unmapped_user_policy = EXCLUDED.unmapped_user_policy,
         default_team_id = EXCLUDED.default_team_id,
         allow_local_self_registration = EXCLUDED.allow_local_self_registration,
         bootstrap_admin_retired = EXCLUDED.bootstrap_admin_retired,
         auto_redirect_sso = EXCLUDED.auto_redirect_sso,
         require_admin_mfa = EXCLUDED.require_admin_mfa,
         sync_interval_minutes = EXCLUDED.sync_interval_minutes,
         last_sync_at = EXCLUDED.last_sync_at,
         last_verified_sso_at = EXCLUDED.last_verified_sso_at,
         last_verified_admin_sso_at = EXCLUDED.last_verified_admin_sso_at,
         last_verified_admin_sso_email = EXCLUDED.last_verified_admin_sso_email,
         last_sync_mode = EXCLUDED.last_sync_mode,
         last_sync_groups_discovered = EXCLUDED.last_sync_groups_discovered,
         last_offboard_skipped_reason = EXCLUDED.last_offboard_skipped_reason,
         last_live_test_at = EXCLUDED.last_live_test_at,
         last_live_test_status = EXCLUDED.last_live_test_status,
         last_live_test_summary = EXCLUDED.last_live_test_summary,
         account_linking_policy = EXCLUDED.account_linking_policy,
         multi_idp_conflict_policy = EXCLUDED.multi_idp_conflict_policy,
         cross_source_offboard_policy = EXCLUDED.cross_source_offboard_policy,
         role_management_mode = EXCLUDED.role_management_mode,
         auto_offboard_enabled = EXCLUDED.auto_offboard_enabled,
         updated_at = EXCLUDED.updated_at,
         last_sync_failed_at = EXCLUDED.last_sync_failed_at,
         last_sync_error = EXCLUDED.last_sync_error
       RETURNING *`,
      [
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
        Boolean(next.samlAllowIdpInitiated),
        next.unmappedUserPolicy,
        next.defaultTeamId,
        next.allowLocalSelfRegistration,
        next.bootstrapAdminRetired,
        Boolean(next.autoRedirectSso),
        Boolean(next.requireAdminMfa),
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
        next.autoOffboardEnabled,
        next.updatedAt,
        next.lastSyncFailedAt ?? null,
        next.lastSyncError ?? null,
      ],
    );
    return mapIdpConfigRow(res.rows[0]);
  }

  private async syncPrimaryIdpSourceFromConfig(
    cfg: IdpConfig,
    options?: { clearPrimaryVerification?: boolean },
  ): Promise<void> {
    const now = cfg.updatedAt || new Date().toISOString();
    const samlCert = toTrimmedNull(cfg.samlCertificatePem ?? cfg.samlCertPem);
    const primaryRes = await this.query(
      `SELECT * FROM idp_sources
       WHERE is_primary = TRUE
       ORDER BY priority ASC, created_at ASC
       LIMIT 1`,
    );
    let primaryRow = primaryRes.rows[0];
    if (!primaryRow) {
      const fallbackRes = await this.query(
        `SELECT * FROM idp_sources
         ORDER BY priority ASC, created_at ASC
         LIMIT 1`,
      );
      primaryRow = fallbackRes.rows[0];
    }

    if (!primaryRow) {
      await this.query(
        `INSERT INTO idp_sources (
           source_id, name, provider, enabled, is_primary, priority,
           allowed_domains_json, entra_tenant_id, entra_client_id, entra_issuer_url,
           gcp_client_id, gcp_domain, gcp_customer_id,
           oidc_issuer_url, oidc_client_id, oidc_groups_claim,
           oidc_scopes, oidc_acr_values, oidc_citizen_id_claim,
           saml_entity_id, saml_sso_url, saml_certificate_pem, saml_metadata_url, saml_allow_idp_initiated,
           allow_local_self_registration, unmapped_user_policy, default_team_id,
           sync_interval_minutes, auto_offboard_enabled,
           last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email,
           last_live_test_at, last_live_test_status, last_live_test_summary,
           last_sync_at, last_sync_mode, last_sync_groups_discovered, last_offboard_skipped_reason,
           role_management_mode, created_at, updated_at, last_sync_failed_at, last_sync_error
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::jsonb, $8, $9, $10,
           $11, $12, $13,
           $14, $15, $16,
           $17, $18, $19,
           $20, $21, $22, $23, $24,
           $25, $26, $27,
           $28, $29,
           $30::timestamptz, $31::timestamptz, $32,
           $33::timestamptz, $34, $35,
           $36::timestamptz, $37, $38, $39,
           $40, $41::timestamptz, $42::timestamptz, $43::timestamptz, $44
         )
         ON CONFLICT (source_id) DO NOTHING`,
        [
          'idp-primary',
          defaultSourceNameForProvider(cfg.activeProvider),
          cfg.activeProvider,
          true,
          true,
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
          Boolean(cfg.samlAllowIdpInitiated),
          cfg.allowLocalSelfRegistration,
          cfg.unmappedUserPolicy,
          cfg.defaultTeamId,
          cfg.syncIntervalMinutes,
          cfg.autoOffboardEnabled,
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
          cfg.roleManagementMode ?? 'platform_managed',
          now,
          now,
          cfg.lastSyncFailedAt ?? null,
          cfg.lastSyncError ?? null,
        ],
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

    await this.query(
      `UPDATE idp_sources
       SET name = $1, provider = $2, is_primary = TRUE,
           entra_tenant_id = $3, entra_client_id = $4, entra_issuer_url = $5,
           gcp_client_id = $6, gcp_domain = $7, gcp_customer_id = $8,
           oidc_issuer_url = $9, oidc_client_id = $10, oidc_groups_claim = $11,
           oidc_scopes = $12, oidc_acr_values = $13, oidc_citizen_id_claim = $14,
           saml_entity_id = $15, saml_sso_url = $16, saml_certificate_pem = $17,
           saml_metadata_url = $18, saml_allow_idp_initiated = $19,
           allow_local_self_registration = $20, unmapped_user_policy = $21, default_team_id = $22,
           sync_interval_minutes = $23, auto_offboard_enabled = $24,
           last_verified_sso_at = $25::timestamptz, last_verified_admin_sso_at = $26::timestamptz,
           last_verified_admin_sso_email = $27,
           last_live_test_at = $28::timestamptz, last_live_test_status = $29, last_live_test_summary = $30,
           last_sync_at = $31::timestamptz, last_sync_mode = $32, last_sync_groups_discovered = $33,
           last_offboard_skipped_reason = $34, role_management_mode = $35, updated_at = $36::timestamptz,
           last_sync_failed_at = $38::timestamptz, last_sync_error = $39
       WHERE source_id = $37`,
      [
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
        nextSamlAllowIdpInitiated,
        cfg.allowLocalSelfRegistration,
        cfg.unmappedUserPolicy,
        cfg.defaultTeamId,
        cfg.syncIntervalMinutes,
        cfg.autoOffboardEnabled,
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
        cfg.roleManagementMode ?? 'platform_managed',
        now,
        existing.sourceId,
        cfg.lastSyncFailedAt ?? null,
        cfg.lastSyncError ?? null,
      ],
    );
  }

  private async syncIdpConfigFromPrimarySource(
    source: IdpSourceConfig,
    options?: { clearedVerification?: boolean },
  ): Promise<void> {
    const res = await this.query("SELECT * FROM idp_config WHERE id = 'default'");
    const now = source.updatedAt || new Date().toISOString();
    const current = res.rows[0] ? mapIdpConfigRow(res.rows[0]) : makeDefaultIdpConfig(now);
    const samlCert = source.samlCertificatePem ?? source.samlCertPem ?? null;
    let nextVerifiedSsoAt = source.lastVerifiedSsoAt ?? current.lastVerifiedSsoAt ?? null;
    let nextVerifiedAdminSsoAt =
      source.lastVerifiedAdminSsoAt ?? current.lastVerifiedAdminSsoAt ?? null;
    let nextVerifiedAdminSsoEmail =
      source.lastVerifiedAdminSsoEmail ?? current.lastVerifiedAdminSsoEmail ?? null;
    if (options?.clearedVerification) {
      const otherRes = await this.query(
        `SELECT last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email
         FROM idp_sources
         WHERE source_id <> $1 AND enabled = TRUE AND last_verified_admin_sso_at IS NOT NULL
         ORDER BY last_verified_admin_sso_at DESC
         LIMIT 1`,
        [source.sourceId],
      );
      const otherVerified = otherRes.rows[0];
      nextVerifiedSsoAt = otherVerified ? toNullIso(otherVerified.last_verified_sso_at) : null;
      nextVerifiedAdminSsoAt = otherVerified
        ? toNullIso(otherVerified.last_verified_admin_sso_at)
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
    await this.writeIdpConfigRow(next);
  }

  public async hasIdpConfig(): Promise<boolean> {
    const res = await this.query("SELECT 1 AS ok FROM idp_config WHERE id = 'default'");
    return res.rows.length > 0;
  }

  public async getIdpConfig(): Promise<IdpConfig> {
    const res = await this.query("SELECT * FROM idp_config WHERE id = 'default'");
    if (res.rows[0]) return mapIdpConfigRow(res.rows[0]);
    return this.upsertIdpConfig(makeDefaultIdpConfig(new Date().toISOString()));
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
      let resCur = await this.query("SELECT * FROM idp_config WHERE id = 'default' FOR UPDATE");
      if (!resCur.rows[0]) {
        await this.query(
          "SELECT pg_advisory_xact_lock(2147483103, hashtext('idp_config:default'))",
        );
        resCur = await this.query("SELECT * FROM idp_config WHERE id = 'default' FOR UPDATE");
      }
      const now = new Date().toISOString();
      const existingRow = resCur.rows[0];
      const current = existingRow ? mapIdpConfigRow(existingRow) : makeDefaultIdpConfig(now);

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
        Boolean(existingRow) &&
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
      const written = await this.writeIdpConfigRow(next);
      await this.syncPrimaryIdpSourceFromConfig(written, {
        clearPrimaryVerification: routingOrCertChanged && input.lastVerifiedAdminSsoAt === undefined,
      });
      return written;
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
      const targetRes = await this.query(
        `SELECT source_id FROM idp_sources
         WHERE enabled = TRUE AND provider IN ('gcp_cloud_identity', 'entra_id', 'generic_oidc', 'saml_sso')
         ORDER BY is_primary DESC, priority ASC, created_at ASC
         LIMIT 1`,
      );
      if (targetRes.rows[0]) {
        await this.query(
          `UPDATE idp_sources
           SET last_verified_sso_at = $1::timestamptz,
               last_verified_admin_sso_at = $1::timestamptz,
               last_verified_admin_sso_email = $2,
               updated_at = $1::timestamptz
           WHERE source_id = $3`,
          [atIso, normalizedEmail, String(targetRes.rows[0].source_id)],
        );
      }
      return updatedCfg;
    });
  }

  public async recordIdpSourceSsoVerification(
    sourceId: string,
    input: RecordIdpSourceSsoVerificationInput,
  ): Promise<IdpSourceConfig | null> {
    return this.withTransaction(async () => {
      const existingRes = await this.query(
        'SELECT * FROM idp_sources WHERE source_id = $1 FOR UPDATE',
        [sourceId],
      );
      const existing = existingRes.rows[0] ? mapIdpSourceRow(existingRes.rows[0]) : null;
      if (!existing) return null;
      const verifiedAt = input.verifiedAt ?? new Date().toISOString();
      const normalizedEmail = input.email.trim().toLowerCase();

      if (input.isOrgAdmin) {
        await this.query(
          `UPDATE idp_sources
           SET last_verified_sso_at = $1::timestamptz,
               last_verified_admin_sso_at = $1::timestamptz,
               last_verified_admin_sso_email = $2,
               updated_at = $1::timestamptz
           WHERE source_id = $3`,
          [verifiedAt, normalizedEmail, sourceId],
        );

        await this.getIdpConfig();
        await this.query(
          `UPDATE idp_config
           SET last_verified_sso_at = $1::timestamptz,
               last_verified_admin_sso_at = $1::timestamptz,
               last_verified_admin_sso_email = $2,
               updated_at = $1::timestamptz
           WHERE id = 'default'`,
          [verifiedAt, normalizedEmail],
        );
      } else {
        await this.query(
          `UPDATE idp_sources
           SET last_verified_sso_at = $1::timestamptz,
               updated_at = $1::timestamptz
           WHERE source_id = $2`,
          [verifiedAt, sourceId],
        );

        await this.getIdpConfig();
        await this.query(
          `UPDATE idp_config
           SET last_verified_sso_at = $1::timestamptz,
               updated_at = $1::timestamptz
           WHERE id = 'default'`,
          [verifiedAt],
        );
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
    const res = await this.query(
      `SELECT * FROM idp_sources
       ORDER BY is_primary DESC, priority ASC, created_at ASC`,
    );
    return res.rows.map(mapIdpSourceRow);
  }

  public async getIdpSource(sourceId: string): Promise<IdpSourceConfig | null> {
    const res = await this.query('SELECT * FROM idp_sources WHERE source_id = $1', [sourceId]);
    return res.rows[0] ? mapIdpSourceRow(res.rows[0]) : null;
  }

  public async createIdpSource(input: CreateIdpSourceInput): Promise<IdpSourceConfig> {
    return this.withTransaction(async () => {
      const now = new Date().toISOString();
      const sourceId = input.sourceId?.trim() || slugify('idp', input.name);
      const countRes = await this.query('SELECT COUNT(*)::int AS cnt FROM idp_sources');
      const existingCount = toNum(countRes.rows[0]?.cnt, 0);
      const isPrimary = input.isPrimary ?? existingCount === 0;
      const allowedDomains = normalizeAllowedDomains(input.allowedDomains);
      let roleManagementMode: IdpRoleManagementMode;
      if (input.roleManagementMode) {
        roleManagementMode = input.roleManagementMode;
      } else {
        const cfgRes = await this.query(
          "SELECT role_management_mode FROM idp_config WHERE id = 'default'",
        );
        roleManagementMode = cfgRes.rows[0]
          ? toIdpRoleManagementMode(cfgRes.rows[0].role_management_mode)
          : 'platform_managed';
      }

      if (isPrimary) {
        await this.query(
          'UPDATE idp_sources SET is_primary = FALSE, updated_at = $1::timestamptz WHERE is_primary = TRUE',
          [now],
        );
      }

      const samlCert = toTrimmedNull(
        input.samlCertificatePem ?? input.samlCertPem ?? null,
      );

      const res = await this.query(
        `INSERT INTO idp_sources (
           source_id, name, provider, enabled, is_primary, priority,
           allowed_domains_json, entra_tenant_id, entra_client_id, entra_issuer_url,
           gcp_client_id, gcp_domain, gcp_customer_id,
           oidc_issuer_url, oidc_client_id, oidc_groups_claim,
           oidc_scopes, oidc_acr_values, oidc_citizen_id_claim,
           allow_local_self_registration, unmapped_user_policy, default_team_id,
           sync_interval_minutes, auto_offboard_enabled,
           last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email,
           last_live_test_at, last_live_test_status, last_live_test_summary,
           last_sync_at, last_sync_mode, last_sync_groups_discovered, last_offboard_skipped_reason,
           role_management_mode, client_secret_ref, scim_enabled,
           saml_entity_id, saml_sso_url, saml_certificate_pem, saml_metadata_url, saml_allow_idp_initiated,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::jsonb, $8, $9, $10,
           $11, $12, $13,
           $14, $15, $16,
           $17, $18, $19,
           $20, $21, $22,
           $23, $24,
           $25::timestamptz, $26::timestamptz, $27,
           $28::timestamptz, $29, $30,
           $31::timestamptz, $32, $33, $34,
           $35, $36, $37,
           $38, $39, $40, $41, $42,
           $43::timestamptz, $44::timestamptz
         ) RETURNING *`,
        [
          sourceId,
          input.name,
          input.provider,
          input.enabled ?? true,
          isPrimary,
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
          input.allowLocalSelfRegistration ?? false,
          input.unmappedUserPolicy ?? 'deny',
          input.defaultTeamId ?? null,
          input.syncIntervalMinutes ?? 15,
          input.autoOffboardEnabled ?? false,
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
          roleManagementMode,
          toTrimmedNull(input.clientSecretRef),
          input.scimEnabled ?? false,
          toTrimmedNull(input.samlEntityId),
          toTrimmedNull(input.samlSsoUrl),
          samlCert,
          toTrimmedNull(input.samlMetadataUrl),
          input.samlAllowIdpInitiated ?? false,
          now,
          now,
        ],
      );

      const created = mapIdpSourceRow(res.rows[0]);
      if (created.isPrimary) {
        await this.syncIdpConfigFromPrimarySource(created);
      }
      return created;
    });
  }

  public async updateIdpSource(
    sourceId: string,
    patch: UpdateIdpSourcePatch,
  ): Promise<IdpSourceConfig | null> {
    return this.withTransaction(async () => {
      const existingRes = await this.query(
        'SELECT * FROM idp_sources WHERE source_id = $1 FOR UPDATE',
        [sourceId],
      );
      const existing = existingRes.rows[0] ? mapIdpSourceRow(existingRes.rows[0]) : null;
      if (!existing) return null;
      const now = new Date().toISOString();

      let nextIsPrimary = existing.isPrimary;
      let promotedOtherId: string | null = null;

      if (patch.isPrimary === true) {
        await this.query(
          'UPDATE idp_sources SET is_primary = FALSE, updated_at = $1::timestamptz WHERE source_id <> $2 AND is_primary = TRUE',
          [now, sourceId],
        );
        nextIsPrimary = true;
      } else if (patch.isPrimary === false && existing.isPrimary) {
        const enabledReplacement = await this.query(
          `SELECT source_id FROM idp_sources
           WHERE source_id <> $1 AND enabled = TRUE
           ORDER BY priority ASC, created_at ASC
           LIMIT 1`,
          [sourceId],
        );
        let replacement = enabledReplacement.rows[0];
        if (!replacement) {
          const anyReplacement = await this.query(
            `SELECT source_id FROM idp_sources
             WHERE source_id <> $1
             ORDER BY priority ASC, created_at ASC
             LIMIT 1`,
            [sourceId],
          );
          replacement = anyReplacement.rows[0];
        }
        if (replacement) {
          promotedOtherId = String(replacement.source_id);
          await this.query(
            'UPDATE idp_sources SET is_primary = TRUE, updated_at = $1::timestamptz WHERE source_id = $2',
            [now, promotedOtherId],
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

      const res = await this.query(
        `UPDATE idp_sources
         SET name = $1, provider = $2, enabled = $3, is_primary = $4, priority = $5,
             allowed_domains_json = $6::jsonb, entra_tenant_id = $7, entra_client_id = $8, entra_issuer_url = $9,
             gcp_client_id = $10, gcp_domain = $11, gcp_customer_id = $12,
             oidc_issuer_url = $13, oidc_client_id = $14, oidc_groups_claim = $15,
             oidc_scopes = $16, oidc_acr_values = $17, oidc_citizen_id_claim = $18,
             allow_local_self_registration = $19, unmapped_user_policy = $20, default_team_id = $21,
             sync_interval_minutes = $22, auto_offboard_enabled = $23,
             last_verified_sso_at = $24::timestamptz, last_verified_admin_sso_at = $25::timestamptz,
             last_verified_admin_sso_email = $26,
             last_live_test_at = $27::timestamptz, last_live_test_status = $28, last_live_test_summary = $29,
             last_sync_at = $30::timestamptz, last_sync_mode = $31, last_sync_groups_discovered = $32,
             last_offboard_skipped_reason = $33, role_management_mode = $34,
             client_secret_ref = $35, scim_enabled = $36,
             saml_entity_id = $37, saml_sso_url = $38, saml_certificate_pem = $39,
             saml_metadata_url = $40, saml_allow_idp_initiated = $41,
             updated_at = $42::timestamptz,
             last_sync_failed_at = $44::timestamptz, last_sync_error = $45
         WHERE source_id = $43 RETURNING *`,
        [
          patch.name ?? existing.name,
          nextProvider,
          patch.enabled ?? existing.enabled,
          nextIsPrimary,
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
          patch.allowLocalSelfRegistration ?? existing.allowLocalSelfRegistration,
          patch.unmappedUserPolicy ?? existing.unmappedUserPolicy,
          patch.defaultTeamId !== undefined ? patch.defaultTeamId : existing.defaultTeamId,
          patch.syncIntervalMinutes ?? existing.syncIntervalMinutes,
          patch.autoOffboardEnabled ?? existing.autoOffboardEnabled,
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
          patch.roleManagementMode ?? existing.roleManagementMode ?? 'platform_managed',
          patch.clientSecretRef !== undefined
            ? toTrimmedNull(patch.clientSecretRef)
            : (existing.clientSecretRef ?? null),
          patch.scimEnabled ?? existing.scimEnabled ?? false,
          nextSamlEntityId,
          nextSamlSsoUrl,
          nextSamlCertPem,
          nextSamlMetadataUrl,
          nextSamlAllowIdpInitiated,
          now,
          sourceId,
          patch.lastSyncFailedAt !== undefined
            ? patch.lastSyncFailedAt
            : (existing.lastSyncFailedAt ?? null),
          patch.lastSyncError !== undefined
            ? patch.lastSyncError
            : (existing.lastSyncError ?? null),
        ],
      );

      const updated = mapIdpSourceRow(res.rows[0]);
      if (updated.isPrimary) {
        await this.syncIdpConfigFromPrimarySource(updated, {
          clearedVerification: routingOrCertChanged,
        });
      } else if (promotedOtherId) {
        const promoted = await this.getIdpSource(promotedOtherId);
        if (promoted) {
          await this.syncIdpConfigFromPrimarySource(promoted);
        }
      }
      return updated;
    });
  }

  public async setIdpSourceScimTokenHash(
    sourceId: string,
    tokenHash: string | null,
  ): Promise<IdpSourceConfig | null> {
    const normalizedHash = toTrimmedNull(tokenHash);
    const res = await this.query(
      'UPDATE idp_sources SET scim_token_hash = $1, updated_at = NOW() WHERE source_id = $2 RETURNING *',
      [normalizedHash, sourceId],
    );
    return res.rows[0] ? mapIdpSourceRow(res.rows[0]) : null;
  }

  public async findIdpSourceByScimTokenHash(tokenHash: string): Promise<IdpSourceConfig | null> {
    const trimmed = tokenHash.trim();
    if (!trimmed) return null;
    const res = await this.query(
      'SELECT * FROM idp_sources WHERE scim_token_hash IS NOT NULL AND scim_token_hash = $1 LIMIT 1',
      [trimmed],
    );
    const row = res.rows[0];
    if (!row) return null;
    const stored = String(row.scim_token_hash ?? '');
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

      const now = new Date().toISOString();
      const remaining = allSources.filter((s) => s.sourceId !== sourceId);
      const nextPrimaryCandidate = existing.isPrimary
        ? (remaining.find((s) => s.enabled) ?? remaining[0] ?? null)
        : null;

      await this.query('UPDATE idp_group_mappings SET source_id = NULL WHERE source_id = $1', [
        sourceId,
      ]);
      await this.query(
        'UPDATE user_identities SET source_id = NULL, updated_at = $1::timestamptz WHERE source_id = $2',
        [now, sourceId],
      );
      await this.query(
        'UPDATE users SET authoritative_source_id = NULL, updated_at = $1::timestamptz WHERE authoritative_source_id = $2',
        [now, sourceId],
      );

      const result = await this.query('DELETE FROM idp_sources WHERE source_id = $1', [sourceId]);

      const hadVerification = Boolean(
        existing.lastVerifiedAdminSsoAt || existing.lastVerifiedSsoAt,
      );

      if (nextPrimaryCandidate) {
        await this.query(
          'UPDATE idp_sources SET is_primary = TRUE, updated_at = $1::timestamptz WHERE source_id = $2',
          [now, nextPrimaryCandidate.sourceId],
        );
        const promoted = await this.getIdpSource(nextPrimaryCandidate.sourceId);
        if (promoted) {
          await this.syncIdpConfigFromPrimarySource(promoted, {
            clearedVerification: hadVerification && !promoted.lastVerifiedAdminSsoAt,
          });
        }
      } else if (hadVerification) {
        const otherRes = await this.query(
          `SELECT last_verified_sso_at, last_verified_admin_sso_at, last_verified_admin_sso_email
           FROM idp_sources
           WHERE enabled = TRUE AND last_verified_admin_sso_at IS NOT NULL
           ORDER BY last_verified_admin_sso_at DESC
           LIMIT 1`,
        );
        const otherVerified = otherRes.rows[0];
        await this.query(
          `UPDATE idp_config
           SET last_verified_sso_at = $1::timestamptz,
               last_verified_admin_sso_at = $2::timestamptz,
               last_verified_admin_sso_email = $3,
               updated_at = $4::timestamptz
           WHERE id = 'default'`,
          [
            otherVerified ? toNullIso(otherVerified.last_verified_sso_at) : null,
            otherVerified ? toNullIso(otherVerified.last_verified_admin_sso_at) : null,
            otherVerified ? toNullStr(otherVerified.last_verified_admin_sso_email) : null,
            now,
          ],
        );
      }

      return (result.rowCount ?? 0) > 0;
    });
  }

  public async listUserIdentities(
    userIdOrFilter?: string | { userIds?: readonly string[] },
  ): Promise<UserIdentityLink[]> {
    if (typeof userIdOrFilter === 'string') {
      const res = await this.query(
        `SELECT ui.*, s.name AS source_name
         FROM user_identities ui
         LEFT JOIN idp_sources s ON s.source_id = ui.source_id
         WHERE ui.user_id::text = $1
         ORDER BY ui.is_authoritative DESC, ui.created_at ASC`,
        [userIdOrFilter],
      );
      return res.rows.map(mapUserIdentityRow);
    }
    if (userIdOrFilter && Array.isArray(userIdOrFilter.userIds)) {
      const uniqueIds = Array.from(
        new Set(userIdOrFilter.userIds.map((id) => id.trim()).filter(Boolean)),
      );
      if (uniqueIds.length === 0) return [];
      const res = await this.query(
        `SELECT ui.*, s.name AS source_name
         FROM user_identities ui
         LEFT JOIN idp_sources s ON s.source_id = ui.source_id
         WHERE ui.user_id::text = ANY($1::text[])
         ORDER BY ui.user_id::text ASC, ui.is_authoritative DESC, ui.created_at ASC`,
        [uniqueIds],
      );
      return res.rows.map(mapUserIdentityRow);
    }
    const res = await this.query(
      `SELECT ui.*, s.name AS source_name
       FROM user_identities ui
       LEFT JOIN idp_sources s ON s.source_id = ui.source_id
       ORDER BY ui.user_id::text ASC, ui.is_authoritative DESC, ui.created_at ASC
       LIMIT $1`,
      [20_000],
    );
    return res.rows.map(mapUserIdentityRow);
  }

  public async getUserIdentityByProviderSubject(
    provider: IdpProvider,
    subject: string,
  ): Promise<UserIdentityLink | null> {
    const res = await this.query(
      `SELECT ui.*, s.name AS source_name
       FROM user_identities ui
       LEFT JOIN idp_sources s ON s.source_id = ui.source_id
       WHERE ui.idp_provider = $1 AND ui.idp_subject = $2`,
      [provider, subject],
    );
    return res.rows[0] ? mapUserIdentityRow(res.rows[0]) : null;
  }

  public async upsertUserIdentity(input: UpsertUserIdentityInput): Promise<UserIdentityLink> {
    return this.withTransaction(async () => {
      const now = new Date().toISOString();
      const subject = input.idpSubject.trim();
      const normalizedEmail = input.externalEmail.trim().toLowerCase();
      const allowRelink = input.allowRelink === true;
      const incomingSourceId =
        input.sourceId !== undefined ? (input.sourceId?.trim() || null) : undefined;
      await this.query(
        `SELECT user_id, source_id
         FROM user_identities
         WHERE idp_provider = $1 AND idp_subject = $2
         FOR UPDATE`,
        [input.idpProvider, subject],
      );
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

      const upsertSql = allowRelink
        ? `INSERT INTO user_identities (
             identity_id, user_id, source_id, idp_provider, idp_subject,
             external_email, email_verified, is_authoritative, status,
             last_groups_json, last_seen_at, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5,
             $6, $7, $8, $9,
             $10::jsonb, $11::timestamptz, $12::timestamptz, $13::timestamptz
           )
           ON CONFLICT (idp_provider, idp_subject) DO UPDATE SET
             user_id = EXCLUDED.user_id,
             source_id = EXCLUDED.source_id,
             external_email = EXCLUDED.external_email,
             email_verified = EXCLUDED.email_verified,
             is_authoritative = EXCLUDED.is_authoritative,
             status = EXCLUDED.status,
             last_groups_json = EXCLUDED.last_groups_json,
             last_seen_at = EXCLUDED.last_seen_at,
             updated_at = EXCLUDED.updated_at
           RETURNING identity_id`
        : `INSERT INTO user_identities (
             identity_id, user_id, source_id, idp_provider, idp_subject,
             external_email, email_verified, is_authoritative, status,
             last_groups_json, last_seen_at, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5,
             $6, $7, $8, $9,
             $10::jsonb, $11::timestamptz, $12::timestamptz, $13::timestamptz
           )
           ON CONFLICT (idp_provider, idp_subject) DO UPDATE SET
             source_id = COALESCE(user_identities.source_id, EXCLUDED.source_id),
             external_email = EXCLUDED.external_email,
             email_verified = EXCLUDED.email_verified,
             is_authoritative = EXCLUDED.is_authoritative,
             status = EXCLUDED.status,
             last_groups_json = EXCLUDED.last_groups_json,
             last_seen_at = EXCLUDED.last_seen_at,
             updated_at = EXCLUDED.updated_at
           WHERE user_identities.user_id = EXCLUDED.user_id
             AND (
               user_identities.source_id IS NULL
               OR EXCLUDED.source_id IS NULL
               OR user_identities.source_id = EXCLUDED.source_id
             )
           RETURNING identity_id`;

      const upsertRes = await this.query(upsertSql, [
        identityId,
        input.userId,
        sourceId,
        input.idpProvider,
        subject,
        normalizedEmail,
        emailVerified,
        isAuthoritative,
        status,
        JSON.stringify(lastGroups),
        lastSeenAt,
        createdAt,
        now,
      ]);

      if (!allowRelink && upsertRes.rows.length === 0) {
        const conflictErr = new Error(
          `Identity (${input.idpProvider}, ${subject}) is already linked to another user or identity source`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'IDENTITY_LINK_CONFLICT';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      if (isAuthoritative) {
        const savedIdentityId = String(upsertRes.rows[0]?.identity_id ?? identityId);
        await this.query(
          `UPDATE user_identities
           SET is_authoritative = FALSE, updated_at = $1::timestamptz
           WHERE user_id::text = $2 AND identity_id <> $3 AND is_authoritative = TRUE`,
          [now, input.userId, savedIdentityId],
        );
      }

      return (await this.getUserIdentityByProviderSubject(input.idpProvider, subject))!;
    });
  }

  public async updateUserIdentityStatus(
    identityId: string,
    patch: UpdateUserIdentityStatusPatch,
  ): Promise<UserIdentityLink | null> {
    return this.withTransaction(async () => {
      const existingRes = await this.query(
        `SELECT ui.*, s.name AS source_name
         FROM user_identities ui
         LEFT JOIN idp_sources s ON s.source_id = ui.source_id
         WHERE ui.identity_id = $1`,
        [identityId],
      );
      if (!existingRes.rows[0]) return null;

      const existing = mapUserIdentityRow(existingRes.rows[0]);
      const now = new Date().toISOString();
      const nextStatus: UserIdentityLinkStatus = patch.status ?? existing.status;
      const nextIsAuthoritative = patch.isAuthoritative ?? existing.isAuthoritative;
      const nextLastGroups =
        patch.lastGroups !== undefined
          ? Array.from(new Set(patch.lastGroups.map((g) => g.trim()).filter(Boolean)))
          : existing.lastGroups;
      const nextLastSeenAt = patch.lastSeenAt ?? existing.lastSeenAt;

      if (patch.isAuthoritative === true) {
        await this.query(
          `UPDATE user_identities
           SET is_authoritative = FALSE, updated_at = $1::timestamptz
           WHERE user_id::text = $2 AND identity_id <> $3 AND is_authoritative = TRUE`,
          [now, existing.userId, identityId],
        );
      }

      await this.query(
        `UPDATE user_identities
         SET status = $1, is_authoritative = $2, last_groups_json = $3::jsonb,
             last_seen_at = $4::timestamptz, updated_at = $5::timestamptz
         WHERE identity_id = $6`,
        [
          nextStatus,
          nextIsAuthoritative,
          JSON.stringify(nextLastGroups),
          nextLastSeenAt,
          now,
          identityId,
        ],
      );

      const updatedRes = await this.query(
        `SELECT ui.*, s.name AS source_name
         FROM user_identities ui
         LEFT JOIN idp_sources s ON s.source_id = ui.source_id
         WHERE ui.identity_id = $1`,
        [identityId],
      );
      return updatedRes.rows[0] ? mapUserIdentityRow(updatedRes.rows[0]) : null;
    });
  }

  public async deleteUserIdentity(identityId: string): Promise<boolean> {
    const res = await this.query('DELETE FROM user_identities WHERE identity_id = $1', [
      identityId,
    ]);
    return (res.rowCount ?? 0) > 0;
  }

  public async listIdpGroupMappings(): Promise<IdpGroupMapping[]> {
    const res = await this.query(
      `SELECT m.*, b.name AS bu_name, t.name AS team_name
       FROM idp_group_mappings m
       LEFT JOIN business_units b ON b.bu_id = m.bu_id
       LEFT JOIN teams t ON t.team_id = m.team_id
       ORDER BY m.priority ASC, m.idp_group_name ASC`,
    );
    return res.rows.map(mapMappingRow);
  }

  public async getIdpGroupMapping(mappingId: string): Promise<IdpGroupMapping | null> {
    if (!isUuid(mappingId)) return null;
    const res = await this.query(
      `SELECT m.*, b.name AS bu_name, t.name AS team_name
       FROM idp_group_mappings m
       LEFT JOIN business_units b ON b.bu_id = m.bu_id
       LEFT JOIN teams t ON t.team_id = m.team_id
       WHERE m.mapping_id = $1::uuid`,
      [mappingId],
    );
    return res.rows[0] ? mapMappingRow(res.rows[0]) : null;
  }

  public async createIdpGroupMapping(
    input: CreateIdpGroupMappingInput & { mappingId?: string },
  ): Promise<IdpGroupMapping> {
    const mappingId = input.mappingId ?? crypto.randomUUID();
    const sourceId = input.sourceId?.trim() || null;
    await this.query(
      `INSERT INTO idp_group_mappings (
         mapping_id, source_id, idp_provider, idp_group_id, idp_group_name,
         org_id, bu_id, team_id, assigned_role, priority
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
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
      ],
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
    if (!isUuid(mappingId)) return null;
    await this.query(
      `UPDATE idp_group_mappings
       SET source_id = $1, idp_group_name = $2, bu_id = $3, team_id = $4, assigned_role = $5, priority = $6
       WHERE mapping_id = $7::uuid`,
      [
        nextSourceId,
        input.idpGroupName ?? existing.idpGroupName,
        input.buId ?? existing.buId,
        input.teamId ?? existing.teamId,
        input.assignedRole ?? existing.assignedRole,
        input.priority ?? existing.priority,
        mappingId,
      ],
    );
    return this.getIdpGroupMapping(mappingId);
  }

  public async deleteIdpGroupMapping(mappingId: string): Promise<boolean> {
    if (!isUuid(mappingId)) return false;
    const res = await this.query(
      'DELETE FROM idp_group_mappings WHERE mapping_id = $1::uuid',
      [mappingId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async deleteAllIdpGroupMappings(): Promise<void> {
    await this.query('DELETE FROM idp_group_mappings');
  }

  // Issued Keys
  public async listIssuedKeys(filter?: {
    userId?: string;
    activeOnly?: boolean;
    authPhase?: AuthPhase;
    includeEvaluationKeys?: boolean;
  }): Promise<IssuedKey[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.userId) {
      if (!isUuid(filter.userId)) return [];
      params.push(filter.userId);
      clauses.push(`k.user_id = $${params.length}::uuid`);
    }
    if (filter?.authPhase === 'eval_runner') {
      clauses.push('k.is_eval_runner = TRUE');
    } else if (filter?.authPhase) {
      params.push(filter.authPhase);
      clauses.push(`k.auth_phase = $${params.length} AND k.is_eval_runner = FALSE`);
    } else if (!filter?.includeEvaluationKeys) {
      clauses.push('k.is_eval_runner = FALSE');
    }
    if (filter?.activeOnly) {
      clauses.push('k.revoked_at IS NULL AND k.expires_at > NOW()');
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(20_000);
    const res = await this.query(
      `SELECT k.*, u.email AS user_email
       FROM issued_keys k
       LEFT JOIN users u ON u.user_id = k.user_id
       ${where}
       ORDER BY k.created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapIssuedKeyRow);
  }

  public async countActiveKeysByUser(filter?: {
    userIds?: readonly string[];
    authPhase?: AuthPhase;
  }): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const clauses = ['revoked_at IS NULL', 'expires_at > NOW()'];
    const params: unknown[] = [];
    if (filter?.userIds) {
      const uniqueIds = Array.from(
        new Set(filter.userIds.map((id) => id.trim()).filter(Boolean)),
      );
      if (uniqueIds.length === 0) return counts;
      params.push(uniqueIds);
      clauses.push(`user_id::text = ANY($${params.length}::text[])`);
    }
    if (filter?.authPhase === 'eval_runner') {
      clauses.push('is_eval_runner = TRUE');
    } else if (filter?.authPhase) {
      params.push(filter.authPhase);
      clauses.push(`auth_phase = $${params.length} AND is_eval_runner = FALSE`);
    } else {
      clauses.push('is_eval_runner = FALSE');
    }
    const res = await this.query(
      `SELECT user_id::text AS user_id, COUNT(*)::int AS cnt
       FROM issued_keys
       WHERE ${clauses.join(' AND ')}
       GROUP BY user_id`,
      params,
    );
    for (const r of res.rows) {
      counts.set(String(r.user_id), Math.round(toNum(r.cnt, 0)));
    }
    return counts;
  }

  public async countActivePhase1Keys(): Promise<number> {
    const res = await this.query(
      `SELECT COUNT(*)::int AS cnt
       FROM issued_keys
       WHERE revoked_at IS NULL AND expires_at > NOW() AND auth_phase = 'phase1_portal' AND is_eval_runner = FALSE`,
    );
    return Math.round(toNum(res.rows[0]?.cnt, 0));
  }

  public async getActiveKeyCountsSummary(): Promise<{
    activePhase1Keys: number;
    activeLoopbackKeys: number;
    expiringWithin7dKeys: number;
  }> {
    const res = await this.query(
      `SELECT
         COALESCE(SUM(CASE WHEN auth_phase = 'phase1_portal' THEN 1 ELSE 0 END), 0)::int AS active_phase1,
         COALESCE(SUM(CASE WHEN auth_phase = 'phase2_broker' THEN 1 ELSE 0 END), 0)::int AS active_phase2,
         COALESCE(SUM(CASE WHEN expires_at <= NOW() + INTERVAL '7 days' THEN 1 ELSE 0 END), 0)::int AS expiring_7d
       FROM issued_keys
       WHERE revoked_at IS NULL AND expires_at > NOW() AND is_eval_runner = FALSE`,
    );
    const row = res.rows[0];
    return {
      activePhase1Keys: Math.round(toNum(row?.active_phase1, 0)),
      activeLoopbackKeys: Math.round(toNum(row?.active_phase2, 0)),
      expiringWithin7dKeys: Math.round(toNum(row?.expiring_7d, 0)),
    };
  }

  public async getIssuedKeyById(keyId: string): Promise<IssuedKey | null> {
    if (!isUuid(keyId)) return null;
    const res = await this.query(
      `SELECT k.*, u.email AS user_email
       FROM issued_keys k
       LEFT JOIN users u ON u.user_id = k.user_id
       WHERE k.key_id = $1::uuid`,
      [keyId],
    );
    return res.rows[0] ? mapIssuedKeyRow(res.rows[0]) : null;
  }

  public async getIssuedKeyByHash(keyHash: string): Promise<IssuedKey | null> {
    const res = await this.query(
      `SELECT k.*, u.email AS user_email
       FROM issued_keys k
       LEFT JOIN users u ON u.user_id = k.user_id
       WHERE k.litellm_key_hash = $1`,
      [keyHash],
    );
    return res.rows[0] ? mapIssuedKeyRow(res.rows[0]) : null;
  }

  public async createIssuedKey(input: CreateIssuedKeyRecordInput): Promise<IssuedKey> {
    const keyId = input.keyId ?? crypto.randomUUID();
    const isEvalRunner = input.authPhase === 'eval_runner';
    const persistedAuthPhase: AuthPhase = isEvalRunner ? 'phase2_broker' : input.authPhase;
    await this.query(
      `INSERT INTO issued_keys (
         key_id, user_id, key_prefix, litellm_key_hash, key_alias,
         auth_phase, is_eval_runner, expires_at, revoked_at, revoked_reason, created_at
       ) VALUES (
         $1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::timestamptz,
         $9::timestamptz, $10, COALESCE($11::timestamptz, NOW())
       )`,
      [
        keyId,
        input.userId,
        input.keyPrefix,
        input.litellmKeyHash,
        input.keyAlias,
        persistedAuthPhase,
        isEvalRunner,
        input.expiresAt,
        input.revokedAt ?? null,
        input.revokedReason ?? null,
        input.createdAt ?? null,
      ],
    );
    return (await this.getIssuedKeyById(keyId))!;
  }

  public async revokeIssuedKey(
    keyId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<IssuedKey | null> {
    if (!isUuid(keyId)) return null;
    const res = await this.query(
      `UPDATE issued_keys SET revoked_at = $1::timestamptz, revoked_reason = $2 WHERE key_id = $3::uuid`,
      [revokedAt, reason, keyId],
    );
    if (!res.rowCount) return null;
    return this.getIssuedKeyById(keyId);
  }

  public async revokeAllUserKeys(
    userId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<IssuedKey[]> {
    if (!isUuid(userId)) return [];
    const res = await this.query(
      `UPDATE issued_keys
       SET revoked_at = $1::timestamptz, revoked_reason = $2
       WHERE user_id = $3::uuid AND revoked_at IS NULL
       RETURNING *`,
      [revokedAt, reason, userId],
    );
    return res.rows.map(mapIssuedKeyRow);
  }

  public async deleteIssuedKeysByIds(keyIds: readonly string[]): Promise<number> {
    const uniqueIds = Array.from(new Set(keyIds.map((id) => id.trim()).filter(isUuid)));
    if (uniqueIds.length === 0) return 0;
    const res = await this.query(
      'DELETE FROM issued_keys WHERE key_id = ANY($1::uuid[])',
      [uniqueIds],
    );
    return res.rowCount ?? 0;
  }

  public async deleteInactiveEvalKeys(): Promise<number> {
    const res = await this.query(
      'DELETE FROM issued_keys WHERE is_eval_runner = TRUE AND (revoked_at IS NOT NULL OR expires_at <= NOW())',
    );
    return res.rowCount ?? 0;
  }

  // Plane A FinOps Events
  public async insertFinOpsEvent(event: FinOpsEvent): Promise<void> {
    await this.query(
      `INSERT INTO finops_events (
         event_id, request_id, trace_id, event_ts, org_id, bu_id, team_id,
         user_id, user_email, client_surface, requested_model, served_model,
         provider, budget_action, triggered_scope, was_downgraded,
         input_tokens, cached_input_tokens, output_tokens, thinking_tokens,
         cost_micro_usd, estimated_usd, cache_savings_usd, latency_ms, http_status,
         auth_method, error_code, ttft_ms, budget_check_ms, model_armor_ms,
         tool_call_count, tool_names_json, declared_tool_count, tool_schema_est_tokens,
         repo_slug, project_tag, workflow_type, conversation_id, effort
       ) VALUES (
         $1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25,
         $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39
       )`,
      [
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
        event.wasDowngraded,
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
      ],
    );
  }

  public async getEventByTraceId(traceId: string): Promise<FinOpsEvent | null> {
    const trimmed = traceId.trim();
    if (!trimmed) return null;
    const res = await this.query(
      `SELECT * FROM finops_events
       WHERE trace_id = $1 OR request_id = $1
       ORDER BY event_ts DESC
       LIMIT 1`,
      [trimmed],
    );
    return res.rows[0] ? mapFinOpsRow(res.rows[0]) : null;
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
    const params: unknown[] = [];

    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter?.userId) {
      params.push(filter.userId);
      clauses.push(`user_id = $${params.length}`);
    }
    if (filter?.provider && filter.provider.trim() && filter.provider.trim().toLowerCase() !== 'all') {
      params.push(filter.provider.trim().toLowerCase());
      clauses.push(`LOWER(COALESCE(provider, '')) = $${params.length}`);
    }
    if (filter?.modelId) {
      params.push(filter.modelId);
      const p = params.length;
      clauses.push(`(served_model = $${p} OR requested_model = $${p})`);
    }
    if (filter?.budgetAction) {
      params.push(filter.budgetAction);
      clauses.push(`budget_action = $${params.length}`);
    }
    if (filter?.repoSlug) {
      params.push(filter.repoSlug);
      clauses.push(`repo_slug = $${params.length}`);
    }
    if (filter?.projectTag) {
      params.push(filter.projectTag);
      clauses.push(`project_tag = $${params.length}`);
    }
    if (filter?.workflowType) {
      params.push(filter.workflowType);
      clauses.push(`workflow_type = $${params.length}`);
    }
    if (filter?.conversationId) {
      params.push(filter.conversationId);
      clauses.push(`conversation_id = $${params.length}`);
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
      params.push(filter.sinceIso);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.fromIso) {
      params.push(filter.fromIso);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.toIso) {
      params.push(filter.toIso);
      clauses.push(`event_ts <= $${params.length}::timestamptz`);
    }
    if (filter?.search) {
      params.push(`%${escapeLikePattern(filter.search.toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(user_email) LIKE $${p} ESCAPE '\\' OR LOWER(requested_model) LIKE $${p} ESCAPE '\\' OR LOWER(served_model) LIKE $${p} ESCAPE '\\' OR LOWER(trace_id) LIKE $${p} ESCAPE '\\' OR LOWER(request_id) LIKE $${p} ESCAPE '\\' OR LOWER(COALESCE(repo_slug, '')) LIKE $${p} ESCAPE '\\' OR LOWER(COALESCE(project_tag, '')) LIKE $${p} ESCAPE '\\' OR LOWER(COALESCE(conversation_id, '')) LIKE $${p} ESCAPE '\\')`,
      );
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM finops_events ${where}`,
      params,
    );
    const limit = clampRepoLimit(filter?.limit, 100, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rowsRes = await this.query(
      `SELECT * FROM finops_events ${where} ORDER BY event_ts DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return {
      events: rowsRes.rows.map(mapFinOpsRow),
      total: toNum(countRes.rows[0]?.cnt, 0),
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

    const addAgg = (map: Map<string, ScopeAggregate>, key: string, r: PgRow) => {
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

    const monthlyRes = await this.query(
      `SELECT org_id, bu_id, team_id, user_id,
              CASE WHEN ${EXCLUDE_EVALUATIONS_SQL} THEN 0 ELSE 1 END AS is_evaluation,
              SUM(cost_micro_usd)::bigint AS spend_micro,
              COUNT(*)::int AS req_count,
              SUM(CASE WHEN was_downgraded THEN 1 ELSE 0 END)::int AS downgraded_count,
              SUM(CASE WHEN budget_action = 'BLOCK' THEN 1 ELSE 0 END)::int AS blocked_count
       FROM finops_events
       WHERE event_ts >= $1::timestamptz
         AND ${EXCLUDE_MODEL_CHECKS_SQL}
       GROUP BY org_id, bu_id, team_id, user_id, is_evaluation`,
      [params.monthStartIso],
    );

    for (const r of monthlyRes.rows) {
      if (toNum(r.is_evaluation) === 0) addAgg(monthlyByUser, String(r.user_id), r);
      addAgg(monthlyByTeam, String(r.team_id), r);
      addAgg(monthlyByBu, String(r.bu_id), r);
      addAgg(monthlyByOrg, String(r.org_id), r);
    }

    const dailyRes = await this.query(
      `SELECT user_id, SUM(cost_micro_usd)::bigint AS spend_micro
       FROM finops_events
       WHERE event_ts >= $1::timestamptz
         AND ${EXCLUDE_MODEL_CHECKS_SQL}
         AND ${EXCLUDE_EVALUATIONS_SQL}
       GROUP BY user_id`,
      [params.dayStartIso],
    );

    for (const r of dailyRes.rows) {
      dailyByUser.set(String(r.user_id), toNum(r.spend_micro));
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
    const res = await this.query(
      `SELECT COALESCE(SUM(cost_micro_usd), 0)::bigint AS spend_micro
       FROM finops_events
       WHERE ${col} = $1 AND event_ts >= $2::timestamptz
         AND ${EXCLUDE_MODEL_CHECKS_SQL} ${personal}`,
      [scopeId, sinceIso],
    );
    return toNum(res.rows[0]?.spend_micro, 0);
  }

  public async getDailySpendSeries(sinceIso: string): Promise<DailySpendAggregateRow[]> {
    const res = await this.query(
      `SELECT TO_CHAR(event_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS usage_date,
              provider,
              SUM(cost_micro_usd)::bigint AS cost_micro,
              SUM(cache_savings_usd)::double precision AS cache_savings_usd,
              COUNT(*)::int AS req_count
       FROM finops_events
       WHERE event_ts >= $1::timestamptz
         AND ${EXCLUDE_MODEL_CHECKS_SQL}
       GROUP BY 1, provider
       ORDER BY usage_date ASC`,
      [sinceIso],
    );
    return res.rows.map((r) => ({
      date: String(r.usage_date),
      provider: String(r.provider),
      costMicroUsd: toNum(r.cost_micro),
      cacheSavingsUsd: toNum(r.cache_savings_usd),
      requestCount: toNum(r.req_count),
    }));
  }

  public async getModelSpendBreakdown(monthStartIso: string): Promise<ModelSpendAggregateRow[]> {
    const res = await this.query(
      `SELECT served_model AS model_id,
              provider,
              COUNT(*)::int AS req_count,
              SUM(input_tokens)::bigint AS input_tokens,
              SUM(cached_input_tokens)::bigint AS cached_tokens,
              SUM(output_tokens)::bigint AS output_tokens,
              SUM(cost_micro_usd)::bigint AS cost_micro,
              SUM(cache_savings_usd)::double precision AS cache_savings_usd
       FROM finops_events
       WHERE event_ts >= $1::timestamptz
         AND ${EXCLUDE_MODEL_CHECKS_SQL}
       GROUP BY served_model, provider
       ORDER BY cost_micro DESC`,
      [monthStartIso],
    );
    return res.rows.map((r) => ({
      modelId: String(r.model_id),
      provider: String(r.provider) as ModelProvider,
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
    const clauses: string[] = ['event_ts >= $1::timestamptz', EXCLUDE_MODEL_CHECKS_SQL];
    const args: unknown[] = [filter.sinceIso];
    const addParam = (val: unknown): string => {
      args.push(val);
      return `$${args.length}`;
    };

    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso)}::timestamptz`);
    if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userId) clauses.push(`user_id = ${addParam(filter.userId)}`);
    if (filter.modelId) {
      const p = addParam(filter.modelId);
      clauses.push(`(served_model = ${p} OR requested_model = ${p})`);
    }
    if (filter.clientSurface) {
      clauses.push(
        `${APP_KEY_SQL} IN (${clientSurfaceSpellings(filter.clientSurface).map((s) => addParam(s)).join(', ')})`,
      );
    }

    const res = await this.query(
      `SELECT ${localTimeSql('day', timeZone, filter.sinceIso)} AS usage_date,
              org_id, bu_id, team_id, user_id, user_email,
              COALESCE(client_surface, 'antigravity') AS client_surface,
              requested_model, served_model, budget_action,
              COUNT(*)::int AS req_count,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(cached_input_tokens), 0)::bigint AS cached_input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(thinking_tokens), 0)::bigint AS thinking_tokens,
              COALESCE(SUM(estimated_usd), 0)::double precision AS estimated_usd,
              COALESCE(SUM(CASE WHEN latency_ms > 0 THEN latency_ms ELSE 0 END), 0)::bigint AS total_latency_ms
       FROM finops_events
       WHERE ${clauses.join(' AND ')}
       GROUP BY 1, org_id, bu_id, team_id, user_id, user_email, client_surface, requested_model, served_model, budget_action
       ORDER BY usage_date ASC
       LIMIT ${addParam(MAX_REPO_LIST_LIMIT)}`,
      args,
    );

    return res.rows.map((r) => ({
      usageDate: String(r.usage_date),
      orgId: String(r.org_id),
      buId: String(r.bu_id),
      teamId: String(r.team_id),
      userId: String(r.user_id),
      userEmail: String(r.user_email),
      clientSurface: String(r.client_surface ?? 'antigravity'),
      requestedModel: String(r.requested_model),
      servedModel: String(r.served_model),
      budgetAction: String(r.budget_action ?? 'ALLOW') as BudgetDecision,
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
    const clauses: string[] = ['event_ts >= $1::timestamptz', EXCLUDE_MODEL_CHECKS_SQL];
    const args: unknown[] = [filter.sinceIso];
    const addParam = (val: unknown): string => {
      args.push(val);
      return `$${args.length}`;
    };
    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso)}::timestamptz`);
    if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userId) clauses.push(`user_id = ${addParam(filter.userId)}`);
    if (filter.provider && filter.provider.trim() && filter.provider.trim().toLowerCase() !== 'all') {
      clauses.push(`LOWER(COALESCE(provider, '')) = ${addParam(filter.provider.trim().toLowerCase())}`);
    }
    if (filter.modelId) {
      const p = addParam(filter.modelId);
      clauses.push(`(served_model = ${p} OR requested_model = ${p})`);
    }
    if (filter.clientSurface) {
      clauses.push(
        `${APP_KEY_SQL} IN (${clientSurfaceSpellings(filter.clientSurface).map((s) => addParam(s)).join(', ')})`,
      );
    }
    if (filter.repoSlug && filter.repoSlug.trim() && filter.repoSlug.trim().toLowerCase() !== 'all') {
      const repo = filter.repoSlug.trim();
      clauses.push(
        repo === 'unattributed'
          ? "(repo_slug IS NULL OR TRIM(repo_slug) = '')"
          : `repo_slug = ${addParam(repo)}`,
      );
    }
    if (filter.projectTag && filter.projectTag.trim() && filter.projectTag.trim().toLowerCase() !== 'all') {
      const proj = filter.projectTag.trim();
      clauses.push(
        proj === 'unattributed'
          ? "(project_tag IS NULL OR TRIM(project_tag) = '')"
          : `project_tag = ${addParam(proj)}`,
      );
    }
    if (filter.workflowType && filter.workflowType.trim() && filter.workflowType.trim().toLowerCase() !== 'all') {
      const wf = filter.workflowType.trim();
      clauses.push(
        wf === 'unattributed'
          ? "(workflow_type IS NULL OR TRIM(workflow_type) = '')"
          : `workflow_type = ${addParam(wf)}`,
      );
    }

    const res = await this.query(
      `SELECT served_model, requested_model,
              COUNT(*)::int AS req_count,
              COUNT(*) FILTER (WHERE COALESCE(input_tokens, 0) > 100000)::int AS over_100k_reqs,
              COALESCE(SUM(estimated_usd) FILTER (WHERE COALESCE(input_tokens, 0) > 100000), 0)::double precision AS over_100k_usd,
              COUNT(*) FILTER (WHERE COALESCE(input_tokens, 0) > 200000)::int AS over_200k_reqs,
              COALESCE(SUM(estimated_usd) FILTER (WHERE COALESCE(input_tokens, 0) > 200000), 0)::double precision AS over_200k_usd,
              COUNT(*) FILTER (WHERE COALESCE(input_tokens, 0) > 272000)::int AS over_272k_reqs,
              COALESCE(SUM(estimated_usd) FILTER (WHERE COALESCE(input_tokens, 0) > 272000), 0)::double precision AS over_272k_usd,
              COALESCE(SUM(estimated_usd), 0)::double precision AS total_usd,
              COUNT(*) FILTER (WHERE COALESCE(http_status, 200) = 400)::int AS s400,
              COUNT(*) FILTER (WHERE COALESCE(http_status, 200) = 403)::int AS s403,
              COUNT(*) FILTER (WHERE COALESCE(http_status, 200) = 429 OR (budget_action = 'BLOCK' AND COALESCE(http_status, 200) < 400))::int AS s429,
              COUNT(*) FILTER (WHERE COALESCE(http_status, 200) = 499)::int AS s499,
              COUNT(*) FILTER (WHERE COALESCE(http_status, 200) >= 500)::int AS s5xx,
              COALESCE(SUM(input_tokens), 0)::bigint AS total_input_tokens
       FROM finops_events
       WHERE ${clauses.join(' AND ')}
       GROUP BY served_model, requested_model`,
      args,
    );

    return res.rows.map((r) => ({
      servedModel: String(r.served_model ?? ''),
      requestedModel: String(r.requested_model ?? ''),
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
    const clauses: string[] = ['event_ts >= $1::timestamptz', EXCLUDE_MODEL_CHECKS_SQL];
    const args: unknown[] = [filter.sinceIso];
    const addParam = (val: unknown): string => {
      args.push(val);
      return `$${args.length}`;
    };
    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso)}::timestamptz`);
    if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userId) clauses.push(`user_id = ${addParam(filter.userId)}`);
    if (filter.modelId) {
      const p = addParam(filter.modelId);
      clauses.push(`(served_model = ${p} OR requested_model = ${p})`);
    }
    if (filter.clientSurface) {
      clauses.push(
        `${APP_KEY_SQL} IN (${clientSurfaceSpellings(filter.clientSurface).map((s) => addParam(s)).join(', ')})`,
      );
    }

    const minUsdParam = addParam(thresholds.minHourlyUsd);
    const minReqParam = addParam(thresholds.minHourlyRequests);
    const limitParam = addParam(Math.max(1, Math.min(50, Math.floor(thresholds.limit ?? 20))));

    const res = await this.query(
      `SELECT TO_CHAR(DATE_TRUNC('hour', event_ts AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24":00:00Z"') AS hour_iso,
              user_id, user_email, bu_id, team_id,
              COUNT(*)::int AS req_count,
              COALESCE(SUM(estimated_usd), 0)::double precision AS spend_usd,
              COALESCE(AVG(input_tokens), 0)::double precision AS avg_input_tokens,
              COUNT(*) FILTER (WHERE COALESCE(http_status, 200) >= 400)::int AS error_count,
              MAX(served_model) AS top_model,
              MAX(NULLIF(trace_id, '')) AS sample_trace_id
       FROM finops_events
       WHERE ${clauses.join(' AND ')}
       GROUP BY 1, user_id, user_email, bu_id, team_id
       HAVING COALESCE(SUM(estimated_usd), 0) >= ${minUsdParam}
           OR COUNT(*) >= ${minReqParam}
           OR (COALESCE(AVG(input_tokens), 0) >= 120000 AND COUNT(*) >= 5)
           OR COUNT(*) FILTER (WHERE COALESCE(http_status, 200) >= 400) >= 15
       ORDER BY spend_usd DESC, req_count DESC
       LIMIT ${limitParam}`,
      args,
    );

    return res.rows.map((r) => ({
      userId: String(r.user_id ?? ''),
      userEmail: String(r.user_email ?? ''),
      buId: String(r.bu_id ?? ''),
      teamId: String(r.team_id ?? ''),
      hourIso: String(r.hour_iso ?? ''),
      requestCount: Math.round(toNum(r.req_count)),
      spendUsd: Number(toNum(r.spend_usd).toFixed(4)),
      avgInputTokens: Math.round(toNum(r.avg_input_tokens)),
      errorCount: Math.round(toNum(r.error_count)),
      topModel: String(r.top_model ?? ''),
      sampleTraceId: toNullStr(r.sample_trace_id),
    }));
  }

  public async getHourlyDemandSeries(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<HourlyDemandPoint[]> {
    const clauses: string[] = ['event_ts >= $1::timestamptz', EXCLUDE_MODEL_CHECKS_SQL];
    const args: unknown[] = [filter.sinceIso];
    const addParam = (val: unknown): string => {
      args.push(val);
      return `$${args.length}`;
    };

    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso)}::timestamptz`);
    if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userId) clauses.push(`user_id = ${addParam(filter.userId)}`);
    if (filter.modelId) {
      const p = addParam(filter.modelId);
      clauses.push(`(served_model = ${p} OR requested_model = ${p})`);
    }
    if (filter.clientSurface) {
      clauses.push(
        `${APP_KEY_SQL} IN (${clientSurfaceSpellings(filter.clientSurface).map((s) => addParam(s)).join(', ')})`,
      );
    }

    const sql = includeServedModel
      ? `SELECT ${localTimeSql('hour', timeZone, filter.sinceIso)} AS hr,
                served_model,
                COUNT(*)::int AS req_count,
                COALESCE(SUM(estimated_usd), 0)::double precision AS total_usd,
                COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0)::bigint AS total_tokens
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, 2`
      : `SELECT ${localTimeSql('hour', timeZone, filter.sinceIso)} AS hr,
                COUNT(*)::int AS req_count,
                COALESCE(SUM(estimated_usd), 0)::double precision AS total_usd,
                COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0)::bigint AS total_tokens
         FROM finops_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1`;
    const res = await this.query(sql, args);

    const byHour = new Map<number, { requests: number; usd: number; tokens: number }>();
    for (const r of res.rows) {
      if (includeServedModel && !includeServedModel(String(r.served_model ?? ''))) continue;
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
    const clauses: string[] = ['event_ts >= $1::timestamptz', EXCLUDE_MODEL_CHECKS_SQL];
    const args: unknown[] = [filter.sinceIso];
    const addParam = (val: unknown): string => {
      args.push(val);
      return `$${args.length}`;
    };

    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso)}::timestamptz`);
    if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userId) clauses.push(`user_id = ${addParam(filter.userId)}`);
    if (filter.modelId) {
      const p = addParam(filter.modelId);
      clauses.push(`(served_model = ${p} OR requested_model = ${p})`);
    }
    if (filter.clientSurface) {
      clauses.push(
        `${APP_KEY_SQL} IN (${clientSurfaceSpellings(filter.clientSurface).map((s) => addParam(s)).join(', ')})`,
      );
    }
    if (includeServedModel) {
      const res = await this.query(
        `SELECT DISTINCT served_model FROM finops_events WHERE ${clauses.join(' AND ')}`,
        args,
      );
      const models = res.rows
        .map((r) => String(r.served_model ?? ''))
        .filter((model) => includeServedModel(model));
      if (models.length === 0) return emptyAttribution();
      clauses.push(`served_model = ANY(${addParam(models)}::text[])`);
    }
    const where = clauses.join(' AND ');

    const groupBy = async (keySql: string, limit: number): Promise<AttributionGroup[]> => {
      const res = await this.query(
        `SELECT ${keySql} AS group_key,
                COUNT(*)::bigint AS req_count,
                COALESCE(SUM(input_tokens::bigint + output_tokens + thinking_tokens), 0)::bigint AS total_tokens,
                COALESCE(SUM(estimated_usd), 0)::double precision AS total_usd,
                COUNT(DISTINCT NULLIF(user_id, ''))::bigint AS people_count,
                COUNT(DISTINCT NULLIF(TRIM(conversation_id), ''))::bigint AS conversation_count
         FROM finops_events
         WHERE ${where}
         GROUP BY 1
         ORDER BY total_usd DESC, req_count DESC, group_key ASC
         LIMIT $${args.length + 1}`,
        [...args, limit],
      );
      return res.rows.map((r) => ({
        key: String(r.group_key),
        requestCount: toNum(r.req_count),
        totalTokens: toNum(r.total_tokens),
        totalUsd: toNum(r.total_usd),
        peopleCount: toNum(r.people_count),
        conversationCount: toNum(r.conversation_count),
      }));
    };

    const [totalsRes, byRepo, byProject, byWorkflow] = await Promise.all([
      this.query(
        `SELECT COUNT(*)::bigint AS req_count,
                COUNT(*) FILTER (WHERE ${COMPLETED_REQUEST_SQL})::bigint AS completed_count,
                COALESCE(SUM(estimated_usd), 0)::double precision AS total_usd,
                COALESCE(SUM(estimated_usd) FILTER (WHERE NOT (${COMPLETED_REQUEST_SQL})), 0)::double precision AS errored_usd
         FROM finops_events
         WHERE ${where}`,
        args,
      ),
      groupBy(ATTRIBUTION_KEY_SQL.repo, ATTRIBUTION_REPO_LIMIT),
      groupBy(ATTRIBUTION_KEY_SQL.project, ATTRIBUTION_PROJECT_LIMIT),
      groupBy(ATTRIBUTION_KEY_SQL.workflow, ATTRIBUTION_WORKFLOW_LIMIT),
    ]);
    const totals = totalsRes.rows[0];

    return summarizeAttribution(
      {
        requestCount: toNum(totals?.req_count),
        completedRequests: toNum(totals?.completed_count),
        totalUsd: toNum(totals?.total_usd),
        erroredUsd: toNum(totals?.errored_usd),
      },
      { byRepo, byProject, byWorkflow },
    );
  }

  // Charts
  private async runSeries(query: SeriesQuery): Promise<PgRow[]> {
    const res = await this.query(
      query.sql,
      query.params.map((p) => p.value),
    );
    return res.rows;
  }

  public async getSpendGroups(
    filter: SeriesFilter,
    groupBy: readonly SpendGroupKey[],
    timeZone?: string,
  ): Promise<SpendGroupRow[]> {
    return toSpendGroups(
      await this.runSeries(
        spendGroupsQuery(POSTGRES_SERIES, 'finops_events', filter, groupBy, timeZone),
      ),
    );
  }

  public async getOutcomeGroups(
    filter: SeriesFilter,
    grouping: OutcomeGrouping,
    timeZone?: string,
  ): Promise<OutcomeGroupRow[]> {
    return toOutcomeGroups(
      await this.runSeries(
        outcomesQuery(POSTGRES_SERIES, 'finops_events', filter, grouping, timeZone),
      ),
    );
  }

  public async getWeekHours(filter: SeriesFilter, timeZone?: string): Promise<WeekHourRow[]> {
    return toWeekHours(
      await this.runSeries(weekHoursQuery(POSTGRES_SERIES, 'finops_events', filter, timeZone)),
    );
  }

  public async getPromptLengthGroups(filter: SeriesFilter): Promise<PromptLengthGroupRow[]> {
    return toPromptLengthGroups(
      await this.runSeries(promptLengthsQuery(POSTGRES_SERIES, 'finops_events', filter)),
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
    const [rawRows, models] = await Promise.all([
      this.runSeries(spendByModelDayQuery(POSTGRES_SERIES, 'finops_events', filter, timeZone)),
      this.listModels(),
    ]);
    const catalogById = new Map<string, ModelCatalogEntry>();
    for (const m of models) {
      catalogById.set(m.modelId, m);
      catalogById.set(resolveModelAlias(m.modelId), m);
    }
    return buildSpendByModelDaySeries(toSpendGroups(rawRows), days, catalogById);
  }

  public async getAlertsByDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<AlertsByDaySeries> {
    const [rawAlerts, rawAnomalies] = await Promise.all([
      this.runSeries(alertsByDayQuery(POSTGRES_SERIES, filter, timeZone)),
      this.runSeries(anomaliesByDayQuery(POSTGRES_SERIES, filter, timeZone)),
    ]);
    return buildAlertsByDaySeries(
      toAlertDayThresholdRows(rawAlerts),
      toAnomalyDayRows(rawAnomalies),
      days,
    );
  }

  public async getTopupsByDay(
    filter: SeriesFilter,
    days: string[],
    timeZone?: string,
  ): Promise<TopupsByDaySeries> {
    const [rawDays, rawLatency] = await Promise.all([
      this.runSeries(topupsByDayQuery(POSTGRES_SERIES, filter, timeZone)),
      this.runSeries(topupDecisionLatencyQuery(POSTGRES_SERIES, filter)),
    ]);
    return buildTopupsByDaySeries(
      toTopupDayStatusRows(rawDays),
      toTopupDecisionLatencyRows(rawLatency),
      days,
    );
  }

  public async getFindingGroups(
    filter: FindingFilter,
    timeZone?: string,
  ): Promise<FindingGroupRow[]> {
    return toFindingGroups(
      await this.runSeries(
        findingsQuery(
          POSTGRES_SERIES,
          'soc_audit_events',
          'detected_findings_json::text',
          filter,
          timeZone,
        ),
      ),
    );
  }

  public async getAdminChangeGroups(
    filter: { sinceIso: string; untilIso: string; buId?: string },
    timeZone?: string,
  ): Promise<AdminChangeGroupRow[]> {
    const rows = await this.runSeries(adminChangesQuery(POSTGRES_SERIES, filter, timeZone));
    return rows.map(mapAdminChangeGroup);
  }

  public async listRecordStamps(
    source: RecordStampSource,
    filter: { sinceIso: string; untilIso: string },
  ): Promise<RecordStamp[]> {
    const rows = await this.runSeries(recordStampsQuery(POSTGRES_SERIES, source, filter));
    return rows.map((r) => ({
      id: String(r.id),
      eventTs: toIso(r.event_ts),
      scopeType: String(r.scope_type),
      scopeId: String(r.scope_id),
      userEmail: toNullStr(r.user_email),
    }));
  }

  public async countActiveDevices(
    seenSince: { day: string; week: string; month: string },
    filter?: { buId?: string; teamId?: string },
  ): Promise<ActiveDeviceGroup[]> {
    const clauses = ["d.status = 'active'"];
    const args: unknown[] = [seenSince.day, seenSince.week, seenSince.month];
    if (filter?.buId) {
      args.push(filter.buId);
      clauses.push(`u.bu_id = $${args.length}`);
    }
    if (filter?.teamId) {
      args.push(filter.teamId);
      clauses.push(`u.team_id = $${args.length}`);
    }
    const res = await this.query(
      `SELECT LOWER(d.os) AS os, d.client_version AS client_version,
              CASE WHEN d.last_seen_at >= $1::timestamptz THEN 'day'
                   WHEN d.last_seen_at >= $2::timestamptz THEN 'week'
                   WHEN d.last_seen_at >= $3::timestamptz THEN 'month'
                   ELSE 'older' END AS last_seen,
              COUNT(*)::int AS device_count
       FROM enrolled_devices d
       LEFT JOIN users u ON u.user_id = d.user_id
       WHERE ${clauses.join(' AND ')}
       GROUP BY 1, 2, 3
       ORDER BY device_count DESC, 1, 2, 3`,
      args,
    );
    return res.rows.map((r) => ({
      os: String(r.os),
      version: String(r.client_version ?? ''),
      lastSeen: String(r.last_seen) as ActiveDeviceGroup['lastSeen'],
      count: toNum(r.device_count),
    }));
  }

  // Plane B SOC Audit Events
  public async insertSocAuditEvent(event: SocAuditEvent): Promise<void> {
    await this.query(
      `INSERT INTO soc_audit_events (
         audit_id, request_id, trace_id, event_ts, user_email, bu_id, team_id,
         served_model, model_armor_verdict, detected_findings_json,
         redacted_prompt_json, redacted_response_text, client_ip_hash,
         is_test, is_eval, test_actor_email
       ) VALUES (
         $1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13,
         $14, $15, $16
       )`,
      [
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
        event.isTest === true,
        event.isEval === true,
        toTrimmedNull(event.testActorEmail),
      ],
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
    const params: unknown[] = [];

    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.verdict) {
      params.push(filter.verdict);
      clauses.push(`model_armor_verdict = $${params.length}`);
    }
    if (filter?.includeTest === false) {
      clauses.push('is_test = FALSE');
    }
    if (filter?.includeEval === false) {
      clauses.push('is_eval = FALSE');
    }
    if (filter?.triageStatus === 'open') {
      clauses.push(`audit_id NOT IN (SELECT audit_id FROM soc_case_triage WHERE triage_status <> 'open')`);
    } else if (filter?.triageStatus) {
      params.push(filter.triageStatus);
      clauses.push(`audit_id IN (SELECT audit_id FROM soc_case_triage WHERE triage_status = $${params.length})`);
    }
    if (filter?.fromIso) {
      params.push(filter.fromIso);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.toIso) {
      params.push(filter.toIso);
      clauses.push(`event_ts <= $${params.length}::timestamptz`);
    }
    if (filter?.search) {
      params.push(`%${escapeLikePattern(filter.search.toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(user_email) LIKE $${p} ESCAPE '\\' OR LOWER(served_model) LIKE $${p} ESCAPE '\\' OR LOWER(redacted_prompt_json) LIKE $${p} ESCAPE '\\' OR LOWER(trace_id) LIKE $${p} ESCAPE '\\')`,
      );
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM soc_audit_events ${where}`,
      params,
    );
    const limit = clampRepoLimit(filter?.limit, 100, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rowsRes = await this.query(
      `SELECT * FROM soc_audit_events ${where} ORDER BY event_ts DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const mapped = rowsRes.rows.map(mapSocRow);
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
      total: toNum(countRes.rows[0]?.cnt, 0),
    };
  }

  public async getSocAuditEventById(auditId: string): Promise<SocAuditEvent | null> {
    const res = await this.query('SELECT * FROM soc_audit_events WHERE audit_id = $1', [
      auditId,
    ]);
    return res.rows[0] ? mapSocRow(res.rows[0]) : null;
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
      's.event_ts >= $1::timestamptz',
      "s.model_armor_verdict != 'PASS'",
    ];
    const params: unknown[] = [filter.sinceIso];
    if (filter.buId) {
      params.push(filter.buId);
      clauses.push(`s.bu_id = $${params.length}`);
    }
    if (filter.userEmail) {
      params.push(filter.userEmail.trim().toLowerCase());
      clauses.push(`LOWER(s.user_email) = $${params.length}`);
    }
    if (!filter.includeClosed) {
      clauses.push("(t.triage_status IS NULL OR t.triage_status NOT IN ('resolved', 'false_positive'))");
    }
    if (!filter.includeTest) {
      clauses.push('s.is_test = FALSE');
    }
    if (!filter.includeEval) {
      clauses.push('s.is_eval = FALSE');
    }
    const limit = Math.min(10_000, Math.max(1, filter.limit ?? 5_000));
    params.push(limit);
    const res = await this.query(
      `SELECT s.audit_id, s.event_ts, s.user_email, s.bu_id, s.team_id,
              s.served_model, s.model_armor_verdict, s.detected_findings_json,
              s.is_test, s.is_eval, s.test_actor_email,
              t.triage_status
       FROM soc_audit_events s
       LEFT JOIN soc_case_triage t ON t.audit_id = s.audit_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY s.event_ts DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({
      auditId: String(r.audit_id),
      eventTs: toIso(r.event_ts),
      userEmail: String(r.user_email),
      buId: String(r.bu_id),
      teamId: String(r.team_id),
      servedModel: String(r.served_model),
      modelArmorVerdict: String(r.model_armor_verdict ?? 'MASKED') as ModelArmorVerdict,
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
      const res = await this.query(
        'DELETE FROM soc_audit_events WHERE event_ts < $1::timestamptz RETURNING audit_id',
        [cutoffIso],
      );
      const expiredIds = res.rows.map((r) => String(r.audit_id)).filter(Boolean);
      if (expiredIds.length > 0) {
        await this.query('DELETE FROM soc_case_triage WHERE audit_id = ANY($1::text[])', [
          expiredIds,
        ]);
      }
      return res.rowCount ?? 0;
    });
  }

  public async listSocTriageIds(
    statuses: readonly SocTriageStatus[],
    options?: { sinceIso?: string; untilIso?: string; limit?: number },
  ): Promise<string[]> {
    const clauses = ['triage_status = ANY($1::text[])'];
    const args: unknown[] = [[...statuses]];
    if (options?.sinceIso) {
      args.push(options.sinceIso);
      clauses.push(`updated_at >= $${args.length}::timestamptz`);
    }
    if (options?.untilIso) {
      args.push(options.untilIso);
      clauses.push(`updated_at <= $${args.length}::timestamptz`);
    }
    const hasExplicitLimit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0;
    const limit = clampRepoLimit(options?.limit, DEFAULT_REPO_LIST_LIMIT, MAX_REPO_LIST_LIMIT);
    args.push(limit);
    const orderSql = hasExplicitLimit ? ' ORDER BY updated_at DESC' : '';
    const res = await this.query(
      `SELECT audit_id FROM soc_case_triage WHERE ${clauses.join(' AND ')}${orderSql} LIMIT $${args.length}`,
      args,
    );
    return res.rows.map((r) => String(r.audit_id));
  }

  public async getSocTriageMap(auditIds: string[]): Promise<Map<string, SocCaseTriage>> {
    const result = new Map<string, SocCaseTriage>();
    const uniqueIds = Array.from(new Set(auditIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return result;
    const res = await this.query(
      'SELECT * FROM soc_case_triage WHERE audit_id = ANY($1::text[])',
      [uniqueIds],
    );
    for (const row of res.rows) {
      const mapped = mapSocTriageRow(row);
      result.set(mapped.auditId, mapped);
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
    const existingRes = await this.query('SELECT * FROM soc_case_triage WHERE audit_id = $1', [
      auditId,
    ]);
    const existing = existingRes.rows[0] ? mapSocTriageRow(existingRes.rows[0]) : null;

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

    const res = await this.query(
      `INSERT INTO soc_case_triage (
         audit_id, triage_status, assignee_email, resolution_note, ticket_url, updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (audit_id) DO UPDATE SET
         triage_status = EXCLUDED.triage_status,
         assignee_email = EXCLUDED.assignee_email,
         resolution_note = EXCLUDED.resolution_note,
         ticket_url = EXCLUDED.ticket_url,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING *`,
      [auditId, resolved.triageStatus, assigneeEmail, resolutionNote, ticketUrl, updatedBy],
    );
    return mapSocTriageRow(res.rows[0]);
  }

  // FinOps Spend Anomalies
  public async upsertFinOpsAnomaly(input: UpsertFinOpsAnomalyInput): Promise<FinOpsAnomaly> {
    const existingRes = await this.query('SELECT * FROM finops_anomalies WHERE anomaly_id = $1', [
      input.anomalyId,
    ]);
    const existing = existingRes.rows[0] ? mapFinOpsAnomalyRow(existingRes.rows[0]) : null;
    const nextStatus: FinOpsAnomalyStatus =
      existing && existing.status !== 'open' && (!input.status || input.status === 'open')
        ? existing.status
        : (input.status ?? existing?.status ?? 'open');
    const detectedAt = input.detectedAt ?? existing?.detectedAt ?? new Date().toISOString();
    const detailJson =
      input.detailJson !== undefined ? input.detailJson : (existing?.detailJson ?? null);
    const updatedBy =
      input.updatedBy !== undefined ? toTrimmedNull(input.updatedBy) : (existing?.updatedBy ?? null);

    const res = await this.query(
      `INSERT INTO finops_anomalies (
         anomaly_id, scope_type, scope_id, scope_name, anomaly_type, severity,
         observed_usd, baseline_usd, z_score, status, detail_json, detected_at,
         updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13, NOW())
       ON CONFLICT (anomaly_id) DO UPDATE SET
         scope_type = EXCLUDED.scope_type,
         scope_id = EXCLUDED.scope_id,
         scope_name = EXCLUDED.scope_name,
         anomaly_type = EXCLUDED.anomaly_type,
         severity = EXCLUDED.severity,
         observed_usd = EXCLUDED.observed_usd,
         baseline_usd = EXCLUDED.baseline_usd,
         z_score = EXCLUDED.z_score,
         status = EXCLUDED.status,
         detail_json = EXCLUDED.detail_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING *`,
      [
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
      ],
    );
    return mapFinOpsAnomalyRow(res.rows[0]);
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
    const params: unknown[] = [];
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter?.severity) {
      params.push(filter.severity);
      clauses.push(`severity = $${params.length}`);
    }
    if (filter?.scopeType) {
      params.push(filter.scopeType);
      clauses.push(`scope_type = $${params.length}`);
    }
    if (filter?.scopeId) {
      params.push(filter.scopeId);
      clauses.push(`scope_id = $${params.length}`);
    }
    if (filter?.anomalyType) {
      params.push(filter.anomalyType);
      clauses.push(`anomaly_type = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampRepoLimit(filter?.limit, 100, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const res = await this.query(
      `SELECT * FROM finops_anomalies ${where}
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'acked' THEN 1 ELSE 2 END, detected_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return res.rows.map(mapFinOpsAnomalyRow);
  }

  public async updateFinOpsAnomalyStatus(
    anomalyId: string,
    status: FinOpsAnomalyStatus,
    updatedBy: string,
  ): Promise<FinOpsAnomaly | null> {
    const res = await this.query(
      `UPDATE finops_anomalies
       SET status = $1, updated_by = $2, updated_at = NOW()
       WHERE anomaly_id = $3
       RETURNING *`,
      [status, updatedBy, anomalyId],
    );
    return res.rows[0] ? mapFinOpsAnomalyRow(res.rows[0]) : null;
  }

  public async getFinOpsAnomalyById(anomalyId: string): Promise<FinOpsAnomaly | null> {
    const res = await this.query('SELECT * FROM finops_anomalies WHERE anomaly_id = $1', [
      anomalyId,
    ]);
    return res.rows[0] ? mapFinOpsAnomalyRow(res.rows[0]) : null;
  }

  public async findOpenAnomalyByScope(
    scopeType: string,
    scopeId: string,
    anomalyType?: FinOpsAnomalyType,
  ): Promise<FinOpsAnomaly | null> {
    const res = anomalyType
      ? await this.query(
          `SELECT * FROM finops_anomalies
           WHERE scope_type = $1 AND scope_id = $2 AND status = 'open' AND anomaly_type = $3
           ORDER BY detected_at DESC, updated_at DESC, anomaly_id DESC
           LIMIT 1`,
          [scopeType, scopeId, anomalyType],
        )
      : await this.query(
          `SELECT * FROM finops_anomalies
           WHERE scope_type = $1 AND scope_id = $2 AND status = 'open'
           ORDER BY detected_at DESC, updated_at DESC, anomaly_id DESC
           LIMIT 1`,
          [scopeType, scopeId],
        );
    return res.rows[0] ? mapFinOpsAnomalyRow(res.rows[0]) : null;
  }

  public async updateAnomalyEvent(
    id: string,
    patch: UpdateFinOpsAnomalyPatch,
  ): Promise<FinOpsAnomaly | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.scopeName !== undefined) {
      params.push(patch.scopeName);
      sets.push(`scope_name = $${params.length}`);
    }
    if (patch.severity !== undefined) {
      params.push(patch.severity);
      sets.push(`severity = $${params.length}`);
    }
    if (patch.observedUsd !== undefined) {
      params.push(patch.observedUsd);
      sets.push(`observed_usd = $${params.length}`);
    }
    if (patch.baselineUsd !== undefined) {
      params.push(patch.baselineUsd);
      sets.push(`baseline_usd = $${params.length}`);
    }
    if (patch.zScore !== undefined) {
      params.push(patch.zScore);
      sets.push(`z_score = $${params.length}`);
    }
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.detailJson !== undefined) {
      params.push(patch.detailJson);
      sets.push(`detail_json = $${params.length}`);
    }
    if (patch.detectedAt !== undefined) {
      params.push(patch.detectedAt);
      sets.push(`detected_at = $${params.length}::timestamptz`);
    }
    if (patch.updatedBy !== undefined) {
      params.push(toTrimmedNull(patch.updatedBy));
      sets.push(`updated_by = $${params.length}`);
    }
    params.push(patch.updatedAt ?? new Date().toISOString());
    sets.push(`updated_at = $${params.length}::timestamptz`);
    params.push(id);

    const res = await this.query(
      `UPDATE finops_anomalies SET ${sets.join(', ')} WHERE anomaly_id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapFinOpsAnomalyRow(res.rows[0]) : null;
  }

  private async closeAnomalyRows(
    rows: readonly PgRow[],
    meta: { reason: string; closedBy: string; closedAt: string },
  ): Promise<number> {
    if (rows.length === 0) return 0;
    let closed = 0;
    const chunkSize = 500;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const ids: string[] = [];
      const details: string[] = [];
      for (const r of chunk) {
        ids.push(String(r.anomaly_id));
        details.push(mergeAnomalyCloseDetail(toNullStr(r.detail_json), meta));
      }
      const res = await this.query(
        `UPDATE finops_anomalies AS f
         SET status = 'resolved',
             detail_json = v.detail_json,
             updated_by = $1,
             updated_at = $2::timestamptz
         FROM unnest($3::text[], $4::text[]) AS v(anomaly_id, detail_json)
         WHERE f.anomaly_id = v.anomaly_id AND f.status = 'open'`,
        [meta.closedBy, meta.closedAt, ids, details],
      );
      closed += res.rowCount ?? 0;
    }
    return closed;
  }

  public async closeOpenAnomalyByScope(
    scopeType: string,
    scopeId: string,
    reason: string,
    closedAtIso: string,
    anomalyType?: FinOpsAnomalyType,
  ): Promise<number> {
    return this.withTransaction(async () => {
      const res = anomalyType
        ? await this.query(
            `SELECT anomaly_id, detail_json FROM finops_anomalies
             WHERE scope_type = $1 AND scope_id = $2 AND status = 'open' AND anomaly_type = $3
             FOR UPDATE`,
            [scopeType, scopeId, anomalyType],
          )
        : await this.query(
            `SELECT anomaly_id, detail_json FROM finops_anomalies
             WHERE scope_type = $1 AND scope_id = $2 AND status = 'open'
             FOR UPDATE`,
            [scopeType, scopeId],
          );
      return this.closeAnomalyRows(res.rows, {
        reason,
        closedBy: 'system',
        closedAt: closedAtIso,
      });
    });
  }

  public async closeAllOpenAnomalies(filter: CloseAllOpenAnomaliesFilter): Promise<number> {
    const nowIso = new Date().toISOString();
    const closedBy = toTrimmedNull(filter.closedBy) ?? 'system';
    return this.withTransaction(async () => {
      const res =
        filter.buId !== undefined
          ? await this.query(
              `SELECT anomaly_id, detail_json FROM finops_anomalies
               WHERE status = 'open'
                 AND (
                   (scope_type = 'bu' AND scope_id = $1)
                   OR (scope_type = 'team' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = $1))
                   OR (scope_type = 'user' AND scope_id IN (SELECT user_id::text FROM users WHERE bu_id = $1))
                 )
               FOR UPDATE`,
              [filter.buId],
            )
          : await this.query(
              "SELECT anomaly_id, detail_json FROM finops_anomalies WHERE status = 'open' FOR UPDATE",
            );
      return this.closeAnomalyRows(res.rows, {
        reason: filter.reason,
        closedBy,
        closedAt: nowIso,
      });
    });
  }

  public async listFinOpsAnomaliesByIds(
    anomalyIds: readonly string[],
  ): Promise<FinOpsAnomaly[]> {
    const uniqueIds = Array.from(new Set(anomalyIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const res = await this.query(
      'SELECT * FROM finops_anomalies WHERE anomaly_id = ANY($1::text[])',
      [uniqueIds],
    );
    return res.rows.map(mapFinOpsAnomalyRow);
  }

  // Non-Human / Workload Identity Federation (WIF) Service Accounts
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
    const params: unknown[] = [];
    if (filter?.orgId) {
      params.push(filter.orgId);
      clauses.push(`org_id = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter?.wifIssuer) {
      params.push(filter.wifIssuer);
      clauses.push(`wif_issuer = $${params.length}`);
    }
    if (filter?.search?.trim()) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(name) LIKE $${p} ESCAPE '\\' OR LOWER(sa_id) LIKE $${p} ESCAPE '\\' OR LOWER(wif_issuer) LIKE $${p} ESCAPE '\\' OR LOWER(wif_subject_pattern) LIKE $${p} ESCAPE '\\' OR LOWER(COALESCE(description, '')) LIKE $${p} ESCAPE '\\')`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampRepoLimit(filter?.limit, DEFAULT_REPO_LIST_LIMIT, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    params.push(limit);
    const limitP = params.length;
    params.push(offset);
    const offsetP = params.length;
    const res = await this.query(
      `SELECT * FROM service_accounts ${where} ORDER BY created_at DESC LIMIT $${limitP} OFFSET $${offsetP}`,
      params,
    );
    return res.rows.map(mapServiceAccountRow);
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
    const params: unknown[] = [];
    if (filter?.orgId) {
      params.push(filter.orgId);
      clauses.push(`org_id = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter?.wifIssuer) {
      params.push(filter.wifIssuer);
      clauses.push(`wif_issuer = $${params.length}`);
    }
    if (filter?.search?.trim()) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(name) LIKE $${p} ESCAPE '\\' OR LOWER(sa_id) LIKE $${p} ESCAPE '\\' OR LOWER(wif_issuer) LIKE $${p} ESCAPE '\\' OR LOWER(wif_subject_pattern) LIKE $${p} ESCAPE '\\' OR LOWER(COALESCE(description, '')) LIKE $${p} ESCAPE '\\')`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM service_accounts ${where}`,
      params,
    );
    return Math.round(toNum(res.rows[0]?.cnt, 0));
  }

  public async getServiceAccount(saId: string): Promise<ServiceAccount | null> {
    const res = await this.query('SELECT * FROM service_accounts WHERE sa_id = $1', [saId]);
    return res.rows[0] ? mapServiceAccountRow(res.rows[0]) : null;
  }

  public async createServiceAccount(input: CreateServiceAccountInput): Promise<ServiceAccount> {
    const saId = input.saId?.trim() || slugify('sa', input.name);
    const allowedCidrs = Array.from(
      new Set((input.allowedCidrs ?? []).map((c) => c.trim()).filter(Boolean)),
    );
    const allowedModelIds = normalizeStringList(input.allowedModelIds);
    const res = await this.query(
      `INSERT INTO service_accounts (
         sa_id, name, description, owner_user_id, org_id, bu_id, team_id,
         wif_issuer, wif_subject_pattern, wif_audience, allowed_cidrs_json, allowed_model_ids_json,
         monthly_usd_limit, status, expires_at, last_used_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11::jsonb, $12::jsonb,
         $13, 'active', $14::timestamptz, NULL, NOW(), NOW()
       ) RETURNING *`,
      [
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
      ],
    );
    return mapServiceAccountRow(res.rows[0]);
  }

  public async updateServiceAccount(
    saId: string,
    input: UpdateServiceAccountInput,
  ): Promise<ServiceAccount | null> {
    const existing = await this.getServiceAccount(saId);
    if (!existing) return null;
    const allowedCidrs =
      input.allowedCidrs !== undefined
        ? Array.from(new Set(input.allowedCidrs.map((c) => c.trim()).filter(Boolean)))
        : existing.allowedCidrs;
    const allowedModelIds =
      input.allowedModelIds !== undefined
        ? normalizeStringList(input.allowedModelIds)
        : existing.allowedModelIds;
    const res = await this.query(
      `UPDATE service_accounts
       SET name = $1, description = $2, owner_user_id = $3, bu_id = $4, team_id = $5,
           wif_issuer = $6, wif_subject_pattern = $7, wif_audience = $8, allowed_cidrs_json = $9::jsonb,
           allowed_model_ids_json = $10::jsonb, monthly_usd_limit = $11, status = $12,
           expires_at = $13::timestamptz, revoked_before = $14, updated_at = NOW()
       WHERE sa_id = $15
       RETURNING *`,
      [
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
        saId,
      ],
    );
    return res.rows[0] ? mapServiceAccountRow(res.rows[0]) : null;
  }

  public async revokeServiceAccount(saId: string): Promise<ServiceAccount | null> {
    const now = new Date().toISOString();
    const res = await this.query(
      "UPDATE service_accounts SET status = 'revoked', revoked_before = $2, updated_at = $3::timestamptz WHERE sa_id = $1 RETURNING *",
      [saId, now, now],
    );
    return res.rows[0] ? mapServiceAccountRow(res.rows[0]) : null;
  }

  public async touchServiceAccountLastUsed(
    saId: string,
    atIso = new Date().toISOString(),
  ): Promise<void> {
    await this.query(
      'UPDATE service_accounts SET last_used_at = $1::timestamptz, updated_at = $1::timestamptz WHERE sa_id = $2',
      [atIso, saId],
    );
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
    await this.query(
      `INSERT INTO admin_audit_events (
         audit_id, event_ts, actor_email, actor_role, action,
         target_type, target_id, summary, before_json, after_json,
         client_ip, user_agent, auth_source, request_id, bu_id
       ) VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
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
      ],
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
    const params: unknown[] = [];
    if (filter?.action) {
      params.push(filter.action);
      clauses.push(`action = $${params.length}`);
    }
    if (filter?.kind) clauses.push(adminChangeKindClause(filter.kind));
    if (filter?.actorEmail) {
      params.push(filter.actorEmail.toLowerCase());
      clauses.push(`LOWER(actor_email) = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      const b = `$${params.length}`;
      params.push(`"buId":"${filter.buId}"`);
      const j = `$${params.length}`;
      clauses.push(
        `(` +
          `bu_id = ${b} OR ` +
          `(target_type = 'bu' AND target_id = ${b}) OR ` +
          `(target_type = 'team' AND target_id IN (SELECT team_id FROM teams WHERE bu_id = ${b})) OR ` +
          `(target_type = 'user' AND target_id IN (SELECT user_id::text FROM users WHERE bu_id = ${b})) OR ` +
          `(target_type = 'enrolled_device' AND target_id IN (SELECT d.device_id FROM enrolled_devices d INNER JOIN users u ON u.user_id = d.user_id WHERE u.bu_id = ${b})) OR ` +
          `(target_type = 'issued_key' AND target_id IN (SELECT k.key_id::text FROM issued_keys k INNER JOIN users u ON u.user_id = k.user_id WHERE u.bu_id = ${b})) OR ` +
          `POSITION(${j} IN COALESCE(after_json, '')) > 0 OR ` +
          `POSITION(${j} IN COALESCE(before_json, '')) > 0` +
          `)`,
      );
    }
    if (filter?.fromIso) {
      params.push(filter.fromIso);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.toIso) {
      params.push(filter.toIso);
      clauses.push(`event_ts <= $${params.length}::timestamptz`);
    }
    if (filter?.search) {
      params.push(`%${escapeLikePattern(filter.search.toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(actor_email) LIKE $${p} ESCAPE '\\' OR LOWER(action) LIKE $${p} ESCAPE '\\' OR LOWER(target_id) LIKE $${p} ESCAPE '\\' OR LOWER(summary) LIKE $${p} ESCAPE '\\')`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM admin_audit_events ${where}`,
      params,
    );
    const limit = clampRepoLimit(filter?.limit, 50, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    const rowsRes = await this.query(
      `SELECT * FROM admin_audit_events ${where} ORDER BY event_ts DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return {
      events: rowsRes.rows.map((r) => ({
        auditId: String(r.audit_id),
        eventTs: toIso(r.event_ts),
        actorEmail: String(r.actor_email),
        actorRole: String(r.actor_role),
        action: String(r.action),
        targetType: String(r.target_type),
        targetId: String(r.target_id),
        summary: String(r.summary),
        beforeJson: toNullStr(r.before_json),
        afterJson: toNullStr(r.after_json),
        clientIp: toNullStr(r.client_ip),
        userAgent: toNullStr(r.user_agent),
        authSource: toNullStr(r.auth_source),
        requestId: toNullStr(r.request_id),
        buId: toNullStr(r.bu_id),
      })),
      total: toNum(countRes.rows[0]?.cnt, 0),
    };
  }

  // OTel Trace Spans
  public async insertTraceSpans(requestId: string, spans: TraceSpan[]): Promise<void> {
    if (spans.length === 0) return;
    await this.query(
      `INSERT INTO trace_spans (
         span_id, trace_id, request_id, parent_span_id, name, service,
         start_offset_ms, duration_ms, status, attributes_json
       )
       SELECT
         t.span_id, t.trace_id, $10, t.parent_span_id, t.name, t.service,
         t.start_offset_ms, t.duration_ms, t.status, t.attributes_json
       FROM unnest(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
         $6::double precision[], $7::double precision[], $8::text[], $9::jsonb[]
       ) AS t(span_id, trace_id, parent_span_id, name, service, start_offset_ms, duration_ms, status, attributes_json)`,
      [
        spans.map((s) => s.spanId),
        spans.map((s) => s.traceId),
        spans.map((s) => s.parentSpanId ?? null),
        spans.map((s) => s.name),
        spans.map((s) => s.service),
        spans.map((s) => s.startOffsetMs),
        spans.map((s) => s.durationMs),
        spans.map((s) => s.status),
        spans.map((s) => JSON.stringify(s.attributes ?? {})),
        requestId,
      ],
    );
  }

  public async getTraceById(traceId: string): Promise<{
    traceId: string;
    requestId: string;
    spans: TraceSpan[];
  } | null> {
    const res = await this.query(
      'SELECT * FROM trace_spans WHERE trace_id = $1 ORDER BY start_offset_ms ASC',
      [traceId],
    );
    if (res.rows.length === 0) return null;
    return {
      traceId,
      requestId: String(res.rows[0].request_id),
      spans: res.rows.map(mapSpanRow),
    };
  }

  // Budget Alerts
  public async recordBudgetAlertIfNew(
    dedupKey: string,
    alert: BudgetAlertEvent,
  ): Promise<BudgetAlertEvent | null> {
    const res = await this.query(
      `INSERT INTO budget_alerts (
         alert_id, dedup_key, event_ts, scope_type, scope_id, scope_name,
         threshold_pct, actual_pct, spend_usd, effective_limit_usd,
         requested_model, action_taken, user_email, acknowledged, digest_sent_at
       ) VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz)
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING *`,
      [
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
        alert.acknowledged,
        alert.digestSentAt ?? null,
      ],
    );
    return res.rows[0] ? mapAlertRow(res.rows[0]) : null;
  }

  public async listBudgetAlerts(
    filter?: ListBudgetAlertsFilter,
  ): Promise<{ alerts: BudgetAlertEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.acknowledged !== undefined) {
      params.push(filter.acknowledged);
      clauses.push(`acknowledged = $${params.length}`);
    }
    if (filter?.scopeTypes !== undefined) {
      const expandedScopes = expandBudgetAlertScopeTypes(filter.scopeTypes);
      if (expandedScopes.length === 0) {
        return { alerts: [], total: 0 };
      }
      params.push(expandedScopes);
      clauses.push(`scope_type = ANY($${params.length}::text[])`);
    }
    const effectiveFrom = filter?.fromIso ?? filter?.sinceIso;
    if (effectiveFrom) {
      params.push(effectiveFrom);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.toIso) {
      params.push(filter.toIso);
      clauses.push(`event_ts <= $${params.length}::timestamptz`);
    }
    if (filter?.search?.trim()) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(scope_name) LIKE $${p} ESCAPE '\\' OR LOWER(scope_id) LIKE $${p} ESCAPE '\\' OR LOWER(COALESCE(user_email, '')) LIKE $${p} ESCAPE '\\' OR LOWER(requested_model) LIKE $${p} ESCAPE '\\' OR LOWER(action_taken) LIKE $${p} ESCAPE '\\' OR LOWER(alert_id) LIKE $${p} ESCAPE '\\')`,
      );
    }
    if (filter?.rbacScope?.role === 'team_manager') {
      params.push(filter.rbacScope.teamId);
      const t = `$${params.length}`;
      clauses.push(
        `(
          (scope_type = 'team_monthly' AND scope_id = ${t})
          OR (
            scope_type IN ('user_monthly', 'user_daily')
            AND (
              scope_id IN (SELECT user_id::text FROM users WHERE team_id = ${t})
              OR (user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE team_id = ${t}))
            )
          )
        )`,
      );
    } else if (filter?.rbacScope?.role === 'bu_admin') {
      params.push(filter.rbacScope.buId);
      const b = `$${params.length}`;
      clauses.push(
        `(
          (scope_type = 'bu_monthly' AND scope_id = ${b})
          OR (scope_type = 'team_monthly' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = ${b}))
          OR (
            scope_type IN ('user_monthly', 'user_daily')
            AND (
              scope_id IN (SELECT user_id::text FROM users WHERE bu_id = ${b})
              OR (user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE bu_id = ${b}))
            )
          )
        )`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM budget_alerts ${where}`,
      params,
    );
    const limit = clampRepoLimit(filter?.limit, 50, DEFAULT_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset, MAX_REPO_LIST_OFFSET);
    const rowsRes = await this.query(
      `SELECT * FROM budget_alerts ${where} ORDER BY event_ts DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return {
      alerts: rowsRes.rows.map(mapAlertRow),
      total: toNum(countRes.rows[0]?.cnt, 0),
    };
  }

  public async acknowledgeBudgetAlert(alertId: string): Promise<BudgetAlertEvent | null> {
    const res = await this.query(
      'UPDATE budget_alerts SET acknowledged = TRUE WHERE alert_id = $1 RETURNING *',
      [alertId],
    );
    return res.rows[0] ? mapAlertRow(res.rows[0]) : null;
  }

  public async acknowledgeBudgetAlertsByIds(alertIds: string[]): Promise<number> {
    if (alertIds.length === 0) return 0;
    const res = await this.query(
      'UPDATE budget_alerts SET acknowledged = TRUE WHERE acknowledged = FALSE AND alert_id = ANY($1::text[])',
      [alertIds],
    );
    return res.rowCount ?? 0;
  }

  public async listPendingPersonalAlertDigest(sinceIso: string): Promise<BudgetAlertEvent[]> {
    const res = await this.query(
      `SELECT * FROM budget_alerts
       WHERE scope_type = ANY($1::text[])
         AND digest_sent_at IS NULL
         AND event_ts >= $2::timestamptz
       ORDER BY event_ts ASC, alert_id ASC
       LIMIT $3`,
      [[...PERSONAL_ALERT_SCOPE_TYPES], sinceIso, DEFAULT_REPO_LIST_LIMIT],
    );
    return res.rows.map(mapAlertRow);
  }

  public async markAlertsDigestSent(
    alertIds: readonly string[],
    sentAtIso: string,
  ): Promise<number> {
    const uniqueIds = Array.from(new Set(alertIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return 0;
    const res = await this.query(
      `UPDATE budget_alerts
       SET digest_sent_at = $1::timestamptz
       WHERE digest_sent_at IS NULL AND alert_id = ANY($2::text[])`,
      [sentAtIso, uniqueIds],
    );
    return res.rowCount ?? 0;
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
    await this.query(
      `INSERT INTO alert_channel_deliveries (alert_id, channel, status, error, updated_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz)
       ON CONFLICT (alert_id, channel) DO UPDATE SET
         status = EXCLUDED.status,
         error = EXCLUDED.error,
         updated_at = EXCLUDED.updated_at`,
      [normalizedAlertId, normalizedChannel, status, normalizedError, updatedAt],
    );
    return normalizedError !== null
      ? { status, updatedAt, error: normalizedError }
      : { status, updatedAt };
  }

  public async getAlertChannelDeliveries(alertId: string): Promise<AlertChannelDeliveryMap> {
    const normalizedAlertId = alertId.trim();
    if (!normalizedAlertId) return {};
    const res = await this.query(
      `SELECT channel, status, error, updated_at
       FROM alert_channel_deliveries
       WHERE alert_id = $1
       ORDER BY channel ASC`,
      [normalizedAlertId],
    );
    const result: AlertChannelDeliveryMap = {};
    for (const r of res.rows) {
      const status: AlertChannelDeliveryStatus =
        String(r.status) === 'failed' ? 'failed' : 'sent';
      const updatedAt = toIso(r.updated_at);
      const err = toNullStr(r.error);
      result[String(r.channel)] =
        err !== null ? { status, updatedAt, error: err } : { status, updatedAt };
    }
    return result;
  }

  public async listRecentChannelHealth(sinceIso?: string): Promise<AlertChannelHealthSummary[]> {
    const cutoffIso =
      sinceIso ?? new Date(Date.now() - DEFAULT_CHANNEL_HEALTH_WINDOW_MS).toISOString();
    const res = await this.query(
      `SELECT
         d.channel AS channel,
         MAX(CASE WHEN d.status = 'sent' THEN d.updated_at END) AS last_success_at,
         MAX(CASE WHEN d.status = 'failed' THEN d.updated_at END) AS last_failure_at,
         COUNT(*) FILTER (WHERE d.status = 'sent')::int AS recent_success_count,
         COUNT(*) FILTER (WHERE d.status = 'failed')::int AS recent_failure_count,
         (
           SELECT d2.error
           FROM alert_channel_deliveries d2
           WHERE d2.channel = d.channel
             AND d2.status = 'failed'
             AND d2.updated_at >= $1::timestamptz
           ORDER BY d2.updated_at DESC, d2.alert_id DESC
           LIMIT 1
         ) AS last_error
       FROM alert_channel_deliveries d
       WHERE d.updated_at >= $1::timestamptz
       GROUP BY d.channel
       ORDER BY d.channel ASC`,
      [cutoffIso],
    );
    return res.rows.map((r) => {
      const lastSuccessAt = toNullIso(r.last_success_at);
      const lastFailureAt = toNullIso(r.last_failure_at);
      const lastStatus: AlertChannelDeliveryStatus =
        lastSuccessAt !== null &&
        (lastFailureAt === null || Date.parse(lastSuccessAt) > Date.parse(lastFailureAt))
          ? 'sent'
          : 'failed';
      return {
        channel: String(r.channel),
        lastStatus,
        lastSuccessAt,
        lastFailureAt,
        lastError: toNullStr(r.last_error),
        recentFailureCount: toNum(r.recent_failure_count, 0),
        recentSuccessCount: toNum(r.recent_success_count, 0),
      };
    });
  }

  // Budget Counter Snapshots (Redis restart recovery)
  public async upsertBudgetCounterSnapshots(
    entries: readonly Omit<BudgetCounterSnapshotEntry, 'updatedAt'>[],
  ): Promise<number> {
    const deduped = dedupeBudgetCounterSnapshots(entries);
    if (deduped.length === 0) return 0;
    const chunkSize = 1000;
    const runChunk = async (
      chunk: readonly Omit<BudgetCounterSnapshotEntry, 'updatedAt'>[],
    ): Promise<number> => {
      const redisKeys = chunk.map((e) => e.redisKey);
      const scopeTypes = chunk.map((e) => e.scopeType);
      const scopeIds = chunk.map((e) => e.scopeId);
      const periodKeys = chunk.map((e) => e.periodKey);
      const spendMicroUsds = chunk.map((e) => String(e.spendMicroUsd));
      const res = await this.query(
        `INSERT INTO budget_counter_snapshots (
           redis_key, scope_type, scope_id, period_key, spend_micro_usd, updated_at
         )
         SELECT t.redis_key, t.scope_type, t.scope_id, t.period_key, t.spend_micro_usd, NOW()
         FROM UNNEST(
           $1::text[],
           $2::text[],
           $3::text[],
           $4::text[],
           $5::bigint[]
         ) AS t(redis_key, scope_type, scope_id, period_key, spend_micro_usd)
         ON CONFLICT (redis_key) DO UPDATE SET
           scope_type = EXCLUDED.scope_type,
           scope_id = EXCLUDED.scope_id,
           period_key = EXCLUDED.period_key,
           spend_micro_usd = GREATEST(budget_counter_snapshots.spend_micro_usd, EXCLUDED.spend_micro_usd),
           updated_at = NOW()`,
        [redisKeys, scopeTypes, scopeIds, periodKeys, spendMicroUsds],
      );
      return res.rowCount ?? 0;
    };
    if (deduped.length <= chunkSize) {
      return runChunk(deduped);
    }
    let upserted = 0;
    await this.withTransaction(async () => {
      for (let i = 0; i < deduped.length; i += chunkSize) {
        upserted += await runChunk(deduped.slice(i, i + chunkSize));
      }
    });
    return upserted;
  }

  public async listBudgetCounterSnapshots(params: {
    dayKey: string;
    monthKey: string;
  }): Promise<BudgetCounterSnapshotEntry[]> {
    const res = await this.query(
      `SELECT redis_key, scope_type, scope_id, period_key, spend_micro_usd, updated_at
       FROM budget_counter_snapshots
       WHERE (scope_type = 'user_daily' AND period_key = $1)
          OR (scope_type <> 'user_daily' AND period_key = $2)
       ORDER BY redis_key ASC`,
      [params.dayKey, params.monthKey],
    );
    return res.rows.map((r) => ({
      redisKey: String(r.redis_key),
      scopeType: String(r.scope_type) as BudgetCounterSnapshotScopeType,
      scopeId: String(r.scope_id),
      periodKey: String(r.period_key),
      spendMicroUsd: Math.round(toNum(r.spend_micro_usd, 0)),
      updatedAt: toIso(r.updated_at),
    }));
  }

  public async pruneBudgetCounterSnapshots(olderThanIso: string): Promise<number> {
    const res = await this.query(
      'DELETE FROM budget_counter_snapshots WHERE updated_at < $1::timestamptz',
      [olderThanIso],
    );
    return res.rowCount ?? 0;
  }

  // Plane A (Tools): Antigravity Tool & Agentic Usage Events
  public async insertToolUsageEvent(event: ToolUsageEvent): Promise<void> {
    await this.query(
      `INSERT INTO tool_usage_events (
         event_id, event_ts, telemetry_source, event_kind,
         request_id, trace_id, conversation_id, trajectory_id, execution_id, tool_call_id,
         org_id, bu_id, team_id, user_id, user_email,
         client_surface, client_version, auth_method, served_model,
         tool_name, tool_category, mcp_server, step_type, status, error_code,
         duration_ms, arg_bytes, result_bytes, result_est_tokens,
         declared_tool_count, tool_schema_est_tokens, attributed_usd,
         generator_invocations, programming_language, termination_reason,
         repo_slug, project_tag, workflow_type
       ) VALUES (
         $1, $2::timestamptz, $3, $4,
         $5, $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15,
         $16, $17, $18, $19,
         $20, $21, $22, $23, $24, $25,
         $26, $27, $28, $29,
         $30, $31, $32,
         $33, $34, $35,
         $36, $37, $38
       ) ON CONFLICT (event_id) DO NOTHING`,
      [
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
      ],
    );
  }

  public async listToolUsageEvents(
    filter?: ToolUsageQueryFilter,
  ): Promise<{ events: ToolUsageEvent[]; total: number }> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const add = (colExpr: string, val: unknown) => {
      params.push(val);
      clauses.push(`${colExpr} $${params.length}`);
    };
    if (filter?.orgId) add('org_id =', filter.orgId);
    if (filter?.buId) add('bu_id =', filter.buId);
    if (filter?.teamId) add('team_id =', filter.teamId);
    if (filter?.userId) add('user_id =', filter.userId);
    if (filter?.sinceIso) {
      params.push(filter.sinceIso);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.untilIso) {
      params.push(filter.untilIso);
      clauses.push(`event_ts < $${params.length}::timestamptz`);
    }
    if (filter?.fromIso) {
      params.push(filter.fromIso);
      clauses.push(`event_ts >= $${params.length}::timestamptz`);
    }
    if (filter?.toIso) {
      params.push(filter.toIso);
      clauses.push(`event_ts <= $${params.length}::timestamptz`);
    }
    if (filter?.toolCategory) {
      params.push([...TOOL_CATEGORY_SPELLINGS[filter.toolCategory]]);
      clauses.push(`LOWER(tool_category) = ANY($${params.length}::text[])`);
    }
    if (filter?.mcpServer) {
      params.push(filter.mcpServer);
      clauses.push(`LOWER(COALESCE(mcp_server, '')) = LOWER($${params.length})`);
    }
    if (filter?.status) add('status =', filter.status);
    if (filter?.telemetrySource) add('telemetry_source =', filter.telemetrySource);
    if (filter?.eventKind) add('event_kind =', filter.eventKind);
    if (filter?.repoSlug) add('repo_slug =', filter.repoSlug);
    if (filter?.projectTag) add('project_tag =', filter.projectTag);
    if (filter?.workflowType) add('workflow_type =', filter.workflowType);
    if (filter?.search) {
      params.push(`%${escapeLikePattern(filter.search.toLowerCase())}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(LOWER(tool_name) LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(mcp_server, '')) LIKE ${p} ESCAPE '\\' OR LOWER(user_email) LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(trace_id, '')) LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(error_code, '')) LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(repo_slug, '')) LIKE ${p} ESCAPE '\\')`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM tool_usage_events ${where}`,
      params,
    );
    const limit = clampRepoLimit(filter?.limit, 100, 25_000);
    const offset = clampRepoOffset(filter?.offset);
    const rowsRes = await this.query(
      `SELECT * FROM tool_usage_events ${where} ORDER BY event_ts DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return {
      events: rowsRes.rows.map(mapToolUsageRow),
      total: toNum(countRes.rows[0]?.cnt, 0),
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
    const res = await this.query(
      'SELECT * FROM tool_usage_events WHERE trace_id = $1 ORDER BY event_ts ASC LIMIT 200',
      [traceId],
    );
    return res.rows.map(mapToolUsageRow);
  }

  public async listToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]> {
    return this.getToolUsageEventsByTraceId(traceId);
  }

  // Push-Down Deep-Dive Analytics & Gateway SLO Fallback
  private deepDiveAdapter(): DeepDiveDbAdapter {
    return {
      dialect: POSTGRES_DEEP_DIVE_DIALECT,
      query: async (sql, params) => {
        const res = await this.query(sql, [...params]);
        return res.rows;
      },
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
    const clauses: string[] = ['event_ts >= $1::timestamptz'];
    const params: unknown[] = [filter.sinceIso];
    if (filter.untilIso) {
      params.push(filter.untilIso);
      clauses.push(`event_ts < $${params.length}::timestamptz`);
    }
    if (filter.orgId) {
      params.push(filter.orgId);
      clauses.push(`org_id = $${params.length}`);
    }
    if (filter.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter.userId) {
      params.push(filter.userId);
      clauses.push(`user_id = $${params.length}`);
    }
    const res = await this.query(
      `SELECT
         COUNT(*)::int AS total_requests,
         COALESCE(SUM(input_tokens), 0)::bigint AS total_input_tokens,
         COALESCE(SUM(COALESCE(tool_schema_est_tokens, 0)), 0)::bigint AS total_schema_est_tokens,
         COALESCE(SUM(estimated_usd), 0)::double precision AS total_estimated_usd
       FROM finops_events
       WHERE ${clauses.join(' AND ')}`,
      params,
    );
    const r = res.rows[0] ?? {};
    return {
      totalRequests: toNum(r.total_requests),
      totalInputTokens: toNum(r.total_input_tokens),
      totalSchemaEstTokens: toNum(r.total_schema_est_tokens),
      totalEstimatedUsd: toNum(r.total_estimated_usd),
    };
  }

  // Zero-Key-Exposure Broker: Enrolled Devices
  public async createEnrolledDevice(
    input: CreateEnrolledDeviceInput,
  ): Promise<EnrolledDeviceRecord> {
    const now = new Date().toISOString();
    const deviceId = input.deviceId?.trim() || `dev-${crypto.randomUUID()}`;
    const refreshFamilyId = input.refreshFamilyId?.trim() || `fam-${crypto.randomUUID()}`;
    const createdAt = input.createdAt ?? now;
    const lastSeenAt = input.lastSeenAt ?? createdAt;

    await this.query(
      `INSERT INTO enrolled_devices (
         device_id, user_id, device_name, os, arch, client_version,
         public_jwk_json, jwk_thumbprint, refresh_token_hash, prev_refresh_token_hash,
         refresh_family_id, refresh_expires_at, status, created_at, last_seen_at,
         revoked_at, revoke_reason
       ) VALUES (
         $1, $2::uuid, $3, $4, $5, $6,
         $7, $8, $9, NULL,
         $10, $11::timestamptz, 'active', $12::timestamptz, $13::timestamptz,
         NULL, NULL
       )`,
      [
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
      ],
    );
    return (await this.getEnrolledDevice(deviceId))!;
  }

  public async getEnrolledDevice(deviceId: string): Promise<EnrolledDeviceRecord | null> {
    const res = await this.query(
      `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
              u.bu_id AS bu_id, u.team_id AS team_id
       FROM enrolled_devices d
       LEFT JOIN users u ON u.user_id = d.user_id
       WHERE d.device_id = $1`,
      [deviceId],
    );
    return res.rows[0] ? mapEnrolledDeviceRecordRow(res.rows[0]) : null;
  }

  public async listEnrolledDevices(
    filter?: ListEnrolledDevicesFilter,
  ): Promise<ListEnrolledDevicesResult> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.status && filter.status !== 'all') {
      params.push(filter.status);
      clauses.push(`d.status = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`u.bu_id = $${params.length}`);
    }
    if (filter?.teamId) {
      params.push(filter.teamId);
      clauses.push(`u.team_id = $${params.length}`);
    }
    if (filter?.userId) {
      params.push(filter.userId);
      clauses.push(`d.user_id::text = $${params.length}`);
    }
    if (filter?.search) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = `$${params.length}`;
      clauses.push(
        `(LOWER(d.device_name) LIKE ${p} ESCAPE '\\' OR LOWER(d.device_id) LIKE ${p} ESCAPE '\\' OR LOWER(d.os) LIKE ${p} ESCAPE '\\' OR LOWER(d.arch) LIKE ${p} ESCAPE '\\' OR LOWER(d.jwk_thumbprint) LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(u.email, '')) LIKE ${p} ESCAPE '\\' OR LOWER(COALESCE(u.display_name, '')) LIKE ${p} ESCAPE '\\')`,
      );
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt
       FROM enrolled_devices d
       LEFT JOIN users u ON u.user_id = d.user_id
       ${where}`,
      params,
    );
    const total = toNum(countRes.rows[0]?.cnt, 0);
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter?.pageSize ?? 25)));
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(totalPages, Math.max(1, Math.floor(filter?.page ?? 1)));
    const offset = (page - 1) * pageSize;

    const rowsRes = await this.query(
      `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
              u.bu_id AS bu_id, u.team_id AS team_id
       FROM enrolled_devices d
       LEFT JOIN users u ON u.user_id = d.user_id
       ${where}
       ORDER BY d.last_seen_at DESC, d.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset],
    );

    return {
      items: rowsRes.rows.map((r) => toPublicEnrolledDevice(mapEnrolledDeviceRecordRow(r))),
      total,
      page,
      pageSize,
      totalPages,
    };
  }

  public async listActiveDevicesForUser(userId: string): Promise<EnrolledDeviceRecord[]> {
    const res = await this.query(
      `SELECT d.*, u.email AS user_email, u.display_name AS user_display_name,
              u.bu_id AS bu_id, u.team_id AS team_id
       FROM enrolled_devices d
       LEFT JOIN users u ON u.user_id = d.user_id
       WHERE d.user_id::text = $1 AND d.status = 'active'
       ORDER BY d.created_at ASC`,
      [userId],
    );
    return res.rows.map(mapEnrolledDeviceRecordRow);
  }

  public async countActiveDevicesByUser(
    userIds?: readonly string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (userIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(userIds.map((id) => id.trim()).filter((id) => id.length > 0 && isUuid(id))),
      );
      if (uniqueIds.length === 0) return counts;
      const res = await this.query(
        `SELECT user_id::text AS user_id, COUNT(*)::int AS cnt
         FROM enrolled_devices
         WHERE status = 'active' AND user_id = ANY($1::uuid[])
         GROUP BY user_id`,
        [uniqueIds],
      );
      for (const r of res.rows) {
        counts.set(String(r.user_id), Math.round(toNum(r.cnt, 0)));
      }
      return counts;
    }
    const res = await this.query(
      `SELECT user_id::text AS user_id, COUNT(*)::int AS cnt
       FROM enrolled_devices
       WHERE status = 'active'
       GROUP BY user_id`,
    );
    for (const r of res.rows) {
      counts.set(String(r.user_id), Math.round(toNum(r.cnt, 0)));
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
    const params: unknown[] = [
      input.newRefreshTokenHash,
      input.newRefreshExpiresAt,
      nowIso,
      deviceId,
    ];
    let clientVersionSet = '';
    if (trimmedClientVersion) {
      params.push(trimmedClientVersion);
      clientVersionSet = `,\n           client_version = $${params.length}`;
    }
    let extraClause = '';
    if (input.expectedRefreshTokenHash !== undefined) {
      params.push(input.expectedRefreshTokenHash);
      extraClause = ` AND refresh_token_hash = $${params.length}`;
    }
    const prevAndConsumedSet = keepPrev
      ? ''
      : `consumed_refresh_hashes_json = CASE
             WHEN prev_refresh_token_hash IS NOT NULL
               AND prev_refresh_token_hash <> ''
               AND prev_refresh_token_hash <> refresh_token_hash
             THEN COALESCE(
               (
                 SELECT jsonb_agg(elem ORDER BY ord)
                 FROM (
                   SELECT elem, ord
                   FROM (
                     SELECT elem, MAX(ord) AS ord
                     FROM jsonb_array_elements_text(
                       COALESCE(enrolled_devices.consumed_refresh_hashes_json, '[]'::jsonb)
                       || jsonb_build_array(prev_refresh_token_hash)
                     ) WITH ORDINALITY AS t(elem, ord)
                     GROUP BY elem
                   ) dedup
                   ORDER BY ord DESC
                   LIMIT ${MAX_CONSUMED_REFRESH_TOKEN_HASHES}
                 ) recent
               ),
               '[]'::jsonb
             )
             ELSE consumed_refresh_hashes_json
           END,
           prev_refresh_token_hash = refresh_token_hash,
           prev_refresh_rotated_at = $3::timestamptz,
           `;
    const res = await this.query(
      `UPDATE enrolled_devices
       SET ${prevAndConsumedSet}refresh_token_hash = $1,
           refresh_expires_at = $2::timestamptz,
           last_seen_at = $3::timestamptz${clientVersionSet}
       WHERE device_id = $4 AND status = 'active'${extraClause}
       RETURNING device_id`,
      params,
    );
    if (!res.rowCount) return null;
    return this.getEnrolledDevice(deviceId);
  }

  public async revokeEnrolledDevice(
    deviceId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<EnrolledDeviceRecord | null> {
    const res = await this.query(
      `UPDATE enrolled_devices
       SET status = 'revoked',
           revoked_at = COALESCE(revoked_at, $1::timestamptz),
           revoke_reason = COALESCE(revoke_reason, $2)
       WHERE device_id = $3
       RETURNING device_id`,
      [revokedAt, reason, deviceId],
    );
    if (!res.rowCount) return null;
    return this.getEnrolledDevice(deviceId);
  }

  public async revokeAllDevicesForUser(
    userId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<EnrolledDeviceRecord[]> {
    const res = await this.query(
      `UPDATE enrolled_devices d
       SET status = 'revoked', revoked_at = $1::timestamptz, revoke_reason = $2
       FROM users u
       WHERE d.user_id = u.user_id AND d.user_id::text = $3 AND d.status = 'active'
       RETURNING d.*, u.email AS user_email, u.display_name AS user_display_name,
                 u.bu_id AS bu_id, u.team_id AS team_id`,
      [revokedAt, reason, userId],
    );
    return res.rows.map(mapEnrolledDeviceRecordRow);
  }

  public async revokeDeviceFamily(
    refreshFamilyId: string,
    reason: string,
    revokedAt = new Date().toISOString(),
  ): Promise<EnrolledDeviceRecord[]> {
    const res = await this.query(
      `UPDATE enrolled_devices d
       SET status = 'revoked', revoked_at = $1::timestamptz, revoke_reason = $2
       FROM users u
       WHERE d.user_id = u.user_id AND d.refresh_family_id = $3 AND d.status = 'active'
       RETURNING d.*, u.email AS user_email, u.display_name AS user_display_name,
                 u.bu_id AS bu_id, u.team_id AS team_id`,
      [revokedAt, reason, refreshFamilyId],
    );
    return res.rows.map(mapEnrolledDeviceRecordRow);
  }

  // Zero-Key-Exposure Broker: Device Enrollments & Bootstrap Sessions
  public async createBrokerEnrollment(
    input: CreateBrokerEnrollmentInput,
  ): Promise<BrokerEnrollmentRecord> {
    const enrollmentId = input.enrollmentId?.trim() || `enr-${crypto.randomUUID()}`;
    const res = await this.query(
      `INSERT INTO broker_enrollments (
         enrollment_id, user_code, device_name, os, arch, client_version,
         public_jwk_json, jwk_thumbprint, code_challenge, status,
         approved_user_id, exchange_code, bootstrap_code_hash, bootstrap_team_id,
         request_ip_prefix, expires_at, consumed_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11::uuid, $12, $13, $14,
         $15, $16::timestamptz, NULL, COALESCE($17::timestamptz, NOW())
       ) RETURNING *`,
      [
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
        input.createdAt ?? null,
      ],
    );
    return mapBrokerEnrollmentRow(res.rows[0]);
  }

  public async getBrokerEnrollment(
    enrollmentId: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const res = await this.query(
      'SELECT * FROM broker_enrollments WHERE enrollment_id = $1',
      [enrollmentId],
    );
    return res.rows[0] ? mapBrokerEnrollmentRow(res.rows[0]) : null;
  }

  public async getBrokerEnrollmentByUserCode(
    userCode: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const normalized = userCode.trim().toUpperCase();
    if (!normalized) return null;
    const res = await this.query(
      'SELECT * FROM broker_enrollments WHERE UPPER(user_code) = $1',
      [normalized],
    );
    return res.rows[0] ? mapBrokerEnrollmentRow(res.rows[0]) : null;
  }

  public async getBrokerEnrollmentByBootstrapHash(
    bootstrapCodeHash: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const trimmed = bootstrapCodeHash.trim();
    if (!trimmed) return null;
    const res = await this.query(
      'SELECT * FROM broker_enrollments WHERE bootstrap_code_hash = $1',
      [trimmed],
    );
    return res.rows[0] ? mapBrokerEnrollmentRow(res.rows[0]) : null;
  }

  public async approveBrokerEnrollment(
    enrollmentId: string,
    input: ApproveBrokerEnrollmentInput,
  ): Promise<BrokerEnrollmentRecord | null> {
    const res = await this.query(
      `UPDATE broker_enrollments
       SET status = 'approved', approved_user_id = $1::uuid, exchange_code = $2
       WHERE enrollment_id = $3 AND status = 'pending' AND expires_at > NOW()
       RETURNING *`,
      [input.approvedUserId, input.exchangeCode, enrollmentId],
    );
    return res.rows[0] ? mapBrokerEnrollmentRow(res.rows[0]) : null;
  }

  public async consumeBrokerEnrollment(
    enrollmentId: string,
    consumedAt = new Date().toISOString(),
  ): Promise<BrokerEnrollmentRecord | null> {
    const res = await this.query(
      `UPDATE broker_enrollments
       SET status = 'consumed', consumed_at = $1::timestamptz
       WHERE enrollment_id = $2 AND status = 'approved' AND consumed_at IS NULL AND expires_at > $1::timestamptz
       RETURNING *`,
      [consumedAt, enrollmentId],
    );
    return res.rows[0] ? mapBrokerEnrollmentRow(res.rows[0]) : null;
  }

  public async expireBrokerEnrollment(
    enrollmentId: string,
  ): Promise<BrokerEnrollmentRecord | null> {
    const nowIso = new Date().toISOString();
    const res = await this.query(
      `UPDATE broker_enrollments
       SET status = 'expired', expires_at = $1::timestamptz
       WHERE enrollment_id = $2 AND status = 'pending'
       RETURNING *`,
      [nowIso, enrollmentId],
    );
    return res.rows[0] ? mapBrokerEnrollmentRow(res.rows[0]) : null;
  }

  // Partner Federation Configs & Assertion Replay Guard
  public async listPartnerConfigs(): Promise<PartnerFederationConfig[]> {
    const res = await this.query(
      'SELECT * FROM partner_federation_configs ORDER BY name ASC, created_at ASC',
    );
    return res.rows.map(mapPartnerConfigRow);
  }

  public async getPartnerConfig(partnerId: string): Promise<PartnerFederationConfig | null> {
    const res = await this.query(
      'SELECT * FROM partner_federation_configs WHERE partner_id = $1',
      [partnerId],
    );
    return res.rows[0] ? mapPartnerConfigRow(res.rows[0]) : null;
  }

  public async getPartnerConfigByIssuer(
    issuer: string,
  ): Promise<PartnerFederationConfig | null> {
    const trimmed = issuer.trim();
    if (!trimmed) return null;
    const res = await this.query(
      'SELECT * FROM partner_federation_configs WHERE issuer = $1',
      [trimmed],
    );
    return res.rows[0] ? mapPartnerConfigRow(res.rows[0]) : null;
  }

  public async createPartnerConfig(
    input: CreatePartnerFederationInput,
  ): Promise<PartnerFederationConfig> {
    const partnerId = input.partnerId?.trim() || slugify('partner', input.name);
    const allowedTeamIds = Array.from(
      new Set((input.allowedTeamIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    const res = await this.query(
      `INSERT INTO partner_federation_configs (
         partner_id, name, enabled, issuer, audience, verification_method,
         jwks_url, public_key_pem, secret_env_var, citizen_id_claim,
         email_domain_fallback, default_team_id, allowed_team_ids_json, allow_auto_provision,
         default_monthly_usd_limit, default_daily_usd_limit, max_parallel_requests,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13, $14,
         $15, $16, $17,
         NOW(), NOW()
       ) RETURNING *`,
      [
        partnerId,
        input.name,
        input.enabled ?? true,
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
        input.allowAutoProvision ?? true,
        input.defaultMonthlyUsdLimit ?? 10,
        input.defaultDailyUsdLimit ?? 2,
        input.maxParallelRequests ?? 2,
      ],
    );
    return mapPartnerConfigRow(res.rows[0]);
  }

  public async updatePartnerConfig(
    partnerId: string,
    input: UpdatePartnerFederationInput,
  ): Promise<PartnerFederationConfig | null> {
    const existing = await this.getPartnerConfig(partnerId);
    if (!existing) return null;
    const nextAllowedTeamIds =
      input.allowedTeamIds !== undefined
        ? Array.from(new Set(input.allowedTeamIds.map((id) => id.trim()).filter(Boolean)))
        : (existing.allowedTeamIds ?? []);
    const res = await this.query(
      `UPDATE partner_federation_configs
       SET name = $1, enabled = $2, issuer = $3, audience = $4, verification_method = $5,
           jwks_url = $6, public_key_pem = $7, secret_env_var = $8, citizen_id_claim = $9,
           email_domain_fallback = $10, default_team_id = $11, allowed_team_ids_json = $12,
           allow_auto_provision = $13, default_monthly_usd_limit = $14, default_daily_usd_limit = $15,
           max_parallel_requests = $16, updated_at = NOW()
       WHERE partner_id = $17 RETURNING *`,
      [
        input.name ?? existing.name,
        input.enabled ?? existing.enabled,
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
        input.allowAutoProvision ?? existing.allowAutoProvision,
        input.defaultMonthlyUsdLimit ?? existing.defaultMonthlyUsdLimit,
        input.defaultDailyUsdLimit ?? existing.defaultDailyUsdLimit,
        input.maxParallelRequests ?? existing.maxParallelRequests,
        partnerId,
      ],
    );
    return res.rows[0] ? mapPartnerConfigRow(res.rows[0]) : null;
  }

  public async deletePartnerConfig(partnerId: string): Promise<boolean> {
    const res = await this.query(
      'DELETE FROM partner_federation_configs WHERE partner_id = $1',
      [partnerId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async recordPartnerJtiIfUnused(
    partnerId: string,
    jti: string,
    expiresAt: string,
  ): Promise<boolean> {
    await this.query('DELETE FROM partner_assertion_jtis WHERE expires_at <= NOW()');
    const res = await this.query(
      `INSERT INTO partner_assertion_jtis (jti, partner_id, expires_at, created_at)
       VALUES ($1, $2, $3::timestamptz, NOW())
       ON CONFLICT (partner_id, jti) DO NOTHING
       RETURNING jti`,
      [jti, partnerId, expiresAt],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // Single-Use Partner Browser SSO Exchange Codes
  public async createPartnerSsoCode(
    input: CreatePartnerSsoCodeInput,
  ): Promise<PartnerSsoCodeRecord> {
    await this.query('DELETE FROM partner_sso_codes WHERE expires_at <= NOW()');
    const res = await this.query(
      `INSERT INTO partner_sso_codes (
         code_hash, user_id, enrollment_id, expires_at, consumed_at, created_at
       ) VALUES (
         $1, $2::uuid, $3, $4::timestamptz, NULL, COALESCE($5::timestamptz, NOW())
       ) RETURNING *`,
      [
        input.codeHash,
        input.userId,
        input.enrollmentId ?? null,
        input.expiresAt,
        input.createdAt ?? null,
      ],
    );
    return mapPartnerSsoCodeRow(res.rows[0]);
  }

  public async consumePartnerSsoCode(
    codeHash: string,
    consumedAt = new Date().toISOString(),
  ): Promise<PartnerSsoCodeRecord | null> {
    const trimmed = codeHash.trim();
    if (!trimmed) return null;
    const res = await this.query(
      `UPDATE partner_sso_codes
       SET consumed_at = $1::timestamptz
       WHERE code_hash = $2 AND consumed_at IS NULL AND expires_at > $1::timestamptz
       RETURNING *`,
      [consumedAt, trimmed],
    );
    return res.rows[0] ? mapPartnerSsoCodeRow(res.rows[0]) : null;
  }

  // Wave 3: Enterprise Rate Cards (Model Pricing History)
  public async listModelPricingHistory(modelId?: string): Promise<ModelPricingHistoryEntry[]> {
    const trimmed = modelId?.trim();
    const res = trimmed
      ? await this.query(
          `SELECT * FROM model_pricing_history
           WHERE model_id = $1
           ORDER BY effective_from DESC, created_at DESC`,
          [trimmed],
        )
      : await this.query(
          `SELECT * FROM model_pricing_history
           ORDER BY effective_from DESC, created_at DESC`,
        );
    return res.rows.map(mapModelPricingHistoryRow);
  }

  public async insertModelPricingHistory(
    input: CreateModelPricingHistoryInput & { createdAt?: string },
  ): Promise<ModelPricingHistoryEntry> {
    const now = input.createdAt ?? new Date().toISOString();
    const pricingId = input.pricingId?.trim() || `prc-${crypto.randomUUID()}`;
    const effectiveFrom = input.effectiveFrom?.trim() || now;
    const res = await this.query(
      `INSERT INTO model_pricing_history (
         pricing_id, model_id, effective_from,
         input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m, thinking_output_usd_per_1m,
         contracted_discount_pct, pricing_category, note, created_by, created_at
       ) VALUES (
         $1, $2, $3::timestamptz,
         $4, $5, $6, $7,
         $8, $9, $10, $11, $12::timestamptz
       ) RETURNING *`,
      [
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
      ],
    );
    return mapModelPricingHistoryRow(res.rows[0]);
  }

  // Wave 3: CUD / GSU / Enterprise Commitment Pools
  public async listCommitmentPools(filter?: {
    status?: CommitmentPoolStatus;
    provider?: string;
  }): Promise<CommitmentPool[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter?.provider) {
      params.push(filter.provider.trim());
      clauses.push(`LOWER(provider) = LOWER($${params.length})`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.query(
      `SELECT * FROM commitment_pools ${where} ORDER BY effective_from DESC, created_at DESC`,
      params,
    );
    return res.rows.map(mapCommitmentPoolRow);
  }

  public async getCommitmentPool(commitmentId: string): Promise<CommitmentPool | null> {
    const res = await this.query(
      'SELECT * FROM commitment_pools WHERE commitment_id = $1',
      [commitmentId],
    );
    return res.rows[0] ? mapCommitmentPoolRow(res.rows[0]) : null;
  }

  public async createCommitmentPool(input: CreateCommitmentPoolInput): Promise<CommitmentPool> {
    const commitmentId = input.commitmentId?.trim() || slugify('cmt', input.name);
    const res = await this.query(
      `INSERT INTO commitment_pools (
         commitment_id, name, provider, model_family, commitment_type,
         monthly_commitment_usd, discount_pct, effective_from, effective_to,
         status, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8::timestamptz, $9::timestamptz,
         $10, NOW(), NOW()
       ) RETURNING *`,
      [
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
      ],
    );
    return mapCommitmentPoolRow(res.rows[0]);
  }

  public async deleteCommitmentPool(commitmentId: string): Promise<boolean> {
    const res = await this.query(
      'DELETE FROM commitment_pools WHERE commitment_id = $1',
      [commitmentId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // Wave 3: Month-End Accounting Locks (billing_period_closures)
  public async listBillingPeriodClosures(): Promise<BillingPeriodClosure[]> {
    const res = await this.query(
      'SELECT * FROM billing_period_closures ORDER BY billing_month DESC',
    );
    return res.rows.map(mapBillingPeriodClosureRow);
  }

  public async getBillingPeriodClosure(
    billingMonth: string,
  ): Promise<BillingPeriodClosure | null> {
    const res = await this.query(
      'SELECT * FROM billing_period_closures WHERE billing_month = $1',
      [billingMonth.trim()],
    );
    return res.rows[0] ? mapBillingPeriodClosureRow(res.rows[0]) : null;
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

    const res = await this.query(
      `INSERT INTO billing_period_closures (
         billing_month, status, frozen_currency, frozen_fx_rate,
         total_spend_usd, total_budget_usd, dispute_notes, export_sha256,
         locked_by, locked_at, snapshot_json, updated_at
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7, $8,
         $9, $10::timestamptz, $11, NOW()
       )
       ON CONFLICT (billing_month) DO UPDATE SET
         status = EXCLUDED.status,
         frozen_currency = EXCLUDED.frozen_currency,
         frozen_fx_rate = EXCLUDED.frozen_fx_rate,
         total_spend_usd = EXCLUDED.total_spend_usd,
         total_budget_usd = EXCLUDED.total_budget_usd,
         dispute_notes = EXCLUDED.dispute_notes,
         export_sha256 = EXCLUDED.export_sha256,
         locked_by = EXCLUDED.locked_by,
         locked_at = EXCLUDED.locked_at,
         snapshot_json = EXCLUDED.snapshot_json,
         updated_at = NOW()
       RETURNING *`,
      [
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
      ],
    );
    return mapBillingPeriodClosureRow(res.rows[0]);
  }

  // Wave 3: Scoped Programmatic Admin API Tokens
  public async listAdminApiTokens(filter?: {
    status?: AdminApiTokenStatus;
    ownerUserId?: string;
    buId?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<AdminApiToken[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`t.status = $${params.length}`);
    }
    if (filter?.ownerUserId) {
      params.push(filter.ownerUserId);
      clauses.push(`t.owner_user_id = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`t.bu_id = $${params.length}`);
    }
    if (filter?.search?.trim()) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(t.name) LIKE $${p} ESCAPE '\\' OR LOWER(t.token_prefix) LIKE $${p} ESCAPE '\\' OR LOWER(t.token_id) LIKE $${p} ESCAPE '\\' OR LOWER(t.role) LIKE $${p} ESCAPE '\\')`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = clampRepoLimit(filter?.limit, DEFAULT_REPO_LIST_LIMIT, MAX_REPO_LIST_LIMIT);
    const offset = clampRepoOffset(filter?.offset);
    params.push(limit);
    const limitP = params.length;
    params.push(offset);
    const offsetP = params.length;
    const res = await this.query(
      `SELECT t.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM admin_api_tokens t
       LEFT JOIN users u ON u.user_id::text = t.owner_user_id
       ${where}
       ORDER BY t.created_at DESC LIMIT $${limitP} OFFSET $${offsetP}`,
      params,
    );
    return res.rows.map(mapAdminApiTokenRow);
  }

  public async countAdminApiTokens(filter?: {
    status?: AdminApiTokenStatus;
    ownerUserId?: string;
    buId?: string;
    search?: string;
  }): Promise<number> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter?.ownerUserId) {
      params.push(filter.ownerUserId);
      clauses.push(`owner_user_id = $${params.length}`);
    }
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.search?.trim()) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(name) LIKE $${p} ESCAPE '\\' OR LOWER(token_prefix) LIKE $${p} ESCAPE '\\' OR LOWER(token_id) LIKE $${p} ESCAPE '\\' OR LOWER(role) LIKE $${p} ESCAPE '\\')`,
      );
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM admin_api_tokens ${where}`,
      params,
    );
    return Math.round(toNum(res.rows[0]?.cnt, 0));
  }

  public async getAdminApiTokenById(tokenId: string): Promise<AdminApiToken | null> {
    const res = await this.query(
      `SELECT t.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM admin_api_tokens t
       LEFT JOIN users u ON u.user_id::text = t.owner_user_id
       WHERE t.token_id = $1`,
      [tokenId],
    );
    return res.rows[0] ? mapAdminApiTokenRow(res.rows[0]) : null;
  }

  public async createAdminApiToken(
    input: CreateAdminApiTokenRecordInput,
  ): Promise<AdminApiToken> {
    const tokenId = input.tokenId?.trim() || `tok-${crypto.randomUUID()}`;
    const scopes = Array.from(
      new Set((input.scopes ?? []).map((s) => s.trim()).filter(Boolean)),
    );
    const res = await this.query(
      `INSERT INTO admin_api_tokens (
         token_id, name, token_prefix, token_hash, role, bu_id, team_id,
         scopes_json, owner_user_id, expires_at, last_used_at, status, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8::jsonb, $9, $10::timestamptz, NULL, 'active', COALESCE($11::timestamptz, NOW())
       ) RETURNING *`,
      [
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
        input.createdAt ?? null,
      ],
    );
    return (await this.getAdminApiTokenById(tokenId)) ?? mapAdminApiTokenRow(res.rows[0]);
  }

  public async revokeAdminApiToken(tokenId: string): Promise<AdminApiToken | null> {
    const res = await this.query(
      "UPDATE admin_api_tokens SET status = 'revoked' WHERE token_id = $1 RETURNING *",
      [tokenId],
    );
    if (!res.rows[0]) return null;
    return (await this.getAdminApiTokenById(tokenId)) ?? mapAdminApiTokenRow(res.rows[0]);
  }

  public async findActiveAdminApiTokenByHash(hash: string): Promise<AdminApiToken | null> {
    const trimmed = hash.trim();
    if (!trimmed) return null;
    const res = await this.query(
      `SELECT t.*, u.email AS owner_email, u.display_name AS owner_display_name
       FROM admin_api_tokens t
       LEFT JOIN users u ON u.user_id::text = t.owner_user_id
       WHERE t.status = 'active' AND t.token_hash = $1
       LIMIT 1`,
      [trimmed],
    );
    const row = res.rows[0];
    if (!row) return null;
    const stored = String(row.token_hash ?? '');
    const bufA = Buffer.from(trimmed, 'utf8');
    const bufB = Buffer.from(stored, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return null;
    }
    const expiresAt = toNullIso(row.expires_at);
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
    await this.query(
      'UPDATE admin_api_tokens SET last_used_at = $1::timestamptz WHERE token_id = $2',
      [atIso, tokenId],
    );
  }

  // Wave 3: Quarterly Access Certification Campaigns
  public async listAccessReviews(filter?: {
    status?: AccessReviewCampaignStatus;
    scopeType?: AccessReviewScopeType;
    scopeId?: string;
  }): Promise<AccessReviewCampaign[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) {
      params.push(filter.status);
      clauses.push(`r.status = $${params.length}`);
    }
    if (filter?.scopeType) {
      params.push(filter.scopeType);
      clauses.push(`r.scope_type = $${params.length}`);
    }
    if (filter?.scopeId) {
      params.push(filter.scopeId);
      clauses.push(`r.scope_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.query(
      `SELECT r.*,
              COUNT(i.item_id)::int AS total_items,
              COALESCE(SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END), 0)::int AS pending_items,
              COALESCE(SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END), 0)::int AS certified_items,
              COALESCE(SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END), 0)::int AS revoked_items,
              COALESCE(SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END), 0)::int AS downgraded_items
       FROM access_reviews r
       LEFT JOIN access_review_items i ON i.review_id = r.review_id
       ${where}
       GROUP BY r.review_id
       ORDER BY r.created_at DESC`,
      params,
    );
    return res.rows.map(mapAccessReviewCampaignRow);
  }

  public async listOpenAccessReviewsForInbox(buId?: string): Promise<AccessReviewCampaign[]> {
    const clauses: string[] = ["r.status IN ('open', 'in_progress')"];
    const params: unknown[] = [];
    if (buId) {
      params.push(buId);
      clauses.push(`i.bu_id = $${params.length}`);
    }
    const res = await this.query(
      `SELECT r.*,
              COUNT(i.item_id)::int AS total_items,
              COALESCE(SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END), 0)::int AS pending_items,
              COALESCE(SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END), 0)::int AS certified_items,
              COALESCE(SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END), 0)::int AS revoked_items,
              COALESCE(SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END), 0)::int AS downgraded_items
       FROM access_reviews r
       INNER JOIN access_review_items i ON i.review_id = r.review_id
       WHERE ${clauses.join(' AND ')}
       GROUP BY r.review_id
       HAVING COALESCE(SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END), 0) > 0
       ORDER BY r.created_at DESC`,
      params,
    );
    return res.rows.map(mapAccessReviewCampaignRow);
  }

  public async getAccessReviewCampaign(
    reviewId: string,
  ): Promise<AccessReviewCampaign | null> {
    const campaignRes = await this.query(
      `SELECT r.*,
              COUNT(i.item_id)::int AS total_items,
              COALESCE(SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END), 0)::int AS pending_items,
              COALESCE(SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END), 0)::int AS certified_items,
              COALESCE(SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END), 0)::int AS revoked_items,
              COALESCE(SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END), 0)::int AS downgraded_items
       FROM access_reviews r
       LEFT JOIN access_review_items i ON i.review_id = r.review_id
       WHERE r.review_id = $1
       GROUP BY r.review_id`,
      [reviewId],
    );
    return campaignRes.rows[0] ? mapAccessReviewCampaignRow(campaignRes.rows[0]) : null;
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
    const clauses: string[] = ['review_id = $1'];
    const params: unknown[] = [reviewId];
    if (filter?.buId) {
      params.push(filter.buId);
      clauses.push(`bu_id = $${params.length}`);
    }
    if (filter?.status && filter.status !== 'all') {
      if (filter.status === 'decided') {
        clauses.push("decision <> 'pending'");
      } else {
        params.push(filter.status);
        clauses.push(`decision = $${params.length}`);
      }
    }
    if (filter?.search?.trim()) {
      params.push(`%${escapeLikePattern(filter.search.trim().toLowerCase())}%`);
      const p = params.length;
      clauses.push(
        `(LOWER(user_email) LIKE $${p} ESCAPE '\\' OR LOWER(display_name) LIKE $${p} ESCAPE '\\' OR LOWER(user_id::text) LIKE $${p} ESCAPE '\\')`,
      );
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    const countRes = await this.query(
      `SELECT COUNT(*)::int AS cnt FROM access_review_items ${where}`,
      params,
    );
    const total = Math.round(toNum(countRes.rows[0]?.cnt, 0));
    const pageSize = Math.min(200, Math.max(1, Math.floor(filter?.pageSize ?? 50)));
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, Math.floor(filter?.page ?? 1)), totalPages);
    const offset = (page - 1) * pageSize;

    const rowsRes = await this.query(
      `SELECT * FROM access_review_items
       ${where}
       ORDER BY CASE WHEN decision = 'pending' THEN 0 ELSE 1 END ASC, user_email ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset],
    );
    return {
      items: rowsRes.rows.map(mapAccessReviewItemRow),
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
    const res = await this.query(
      'SELECT * FROM access_review_items WHERE review_id = $1 AND item_id = ANY($2::text[])',
      [reviewId, uniqueIds],
    );
    return res.rows.map(mapAccessReviewItemRow);
  }

  public async getAccessReviewWithItems(
    reviewId: string,
  ): Promise<AccessReviewWithItems | null> {
    const campaignRes = await this.query(
      `SELECT r.*,
              COUNT(i.item_id)::int AS total_items,
              COALESCE(SUM(CASE WHEN i.decision = 'pending' THEN 1 ELSE 0 END), 0)::int AS pending_items,
              COALESCE(SUM(CASE WHEN i.decision = 'certify' THEN 1 ELSE 0 END), 0)::int AS certified_items,
              COALESCE(SUM(CASE WHEN i.decision = 'revoke' THEN 1 ELSE 0 END), 0)::int AS revoked_items,
              COALESCE(SUM(CASE WHEN i.decision = 'downgrade' THEN 1 ELSE 0 END), 0)::int AS downgraded_items
       FROM access_reviews r
       LEFT JOIN access_review_items i ON i.review_id = r.review_id
       WHERE r.review_id = $1
       GROUP BY r.review_id`,
      [reviewId],
    );
    if (!campaignRes.rows[0]) return null;
    const itemsRes = await this.query(
      `SELECT * FROM access_review_items
       WHERE review_id = $1
       ORDER BY CASE WHEN decision = 'pending' THEN 0 ELSE 1 END ASC, user_email ASC`,
      [reviewId],
    );
    return {
      ...mapAccessReviewCampaignRow(campaignRes.rows[0]),
      items: itemsRes.rows.map(mapAccessReviewItemRow),
    };
  }

  public async createAccessReviewCampaign(
    input: CreateAccessReviewCampaignRecordInput,
  ): Promise<AccessReviewWithItems> {
    return this.withTransaction(async () => {
      const now = new Date().toISOString();
      const reviewId = input.reviewId?.trim() || slugify('ar', input.name);
      const scopeType: AccessReviewScopeType = input.scopeType ?? 'org';
      let scopeId = input.scopeId?.trim() || '';
      if (!scopeId && scopeType === 'org') {
        const orgRes = await this.query(
          'SELECT org_id FROM organizations ORDER BY created_at ASC LIMIT 1',
        );
        scopeId = orgRes.rows[0] ? String(orgRes.rows[0].org_id) : 'org-default';
      }
      if (!scopeId) {
        scopeId = 'org-default';
      }
      const quarterLabel = input.quarterLabel?.trim() || deriveQuarterLabel(now);
      const createdBy = input.createdBy?.trim() || 'ops-admin';

      await this.query(
        `INSERT INTO access_reviews (
           review_id, name, quarter_label, scope_type, scope_id,
           status, due_date, created_by, created_at, completed_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           'open', $6::timestamptz, $7, NOW(), NULL, NOW()
         )`,
        [
          reviewId,
          input.name.trim(),
          quarterLabel,
          scopeType,
          scopeId,
          toTrimmedNull(input.dueDate),
          createdBy,
        ],
      );

      let seeds: CreateAccessReviewItemSeed[];
      if (input.items) {
        seeds = input.items;
      } else {
        const userWhere =
          scopeType === 'team'
            ? "team_id = $1 AND status <> 'offboarded'"
            : scopeType === 'bu'
              ? "bu_id = $1 AND status <> 'offboarded'"
              : "org_id = $1 AND status <> 'offboarded'";
        const usersRes = await this.query(
          `SELECT * FROM users WHERE ${userWhere} ORDER BY email ASC`,
          [scopeId],
        );

        const keysRes = await this.query(
          `SELECT user_id::text AS user_id, COUNT(*)::int AS cnt
           FROM issued_keys
           WHERE revoked_at IS NULL AND expires_at > NOW()
           GROUP BY user_id`,
        );
        const keyCounts = new Map<string, number>();
        for (const kr of keysRes.rows) {
          keyCounts.set(String(kr.user_id), Math.round(toNum(kr.cnt, 0)));
        }

        const devsRes = await this.query(
          `SELECT user_id::text AS user_id, COUNT(*)::int AS cnt
           FROM enrolled_devices
           WHERE status = 'active'
           GROUP BY user_id`,
        );
        const devCounts = new Map<string, number>();
        for (const dr of devsRes.rows) {
          devCounts.set(String(dr.user_id), Math.round(toNum(dr.cnt, 0)));
        }

        seeds = usersRes.rows.map((u) => {
          const uid = String(u.user_id);
          return {
            userId: uid,
            userEmail: String(u.email),
            displayName: String(u.display_name ?? u.email),
            buId: String(u.bu_id),
            teamId: String(u.team_id),
            currentRole: String(u.role) as UserRole,
            currentStatus: String(u.status) as UserStatus,
            activeKeyCount: keyCounts.get(uid) ?? 0,
            activeDeviceCount: devCounts.get(uid) ?? 0,
          };
        });
      }

      if (seeds.length > 0) {
        await this.query(
          `INSERT INTO access_review_items (
             item_id, review_id, user_id, user_email, display_name,
             bu_id, team_id, user_role, current_status,
             active_key_count, active_device_count, decision,
             new_role, reviewer_email, decision_note, decided_at, created_at
           )
           SELECT
             t.item_id, $11, t.user_id, t.user_email, t.display_name,
             t.bu_id, t.team_id, t.user_role, t.current_status,
             t.active_key_count, t.active_device_count, 'pending',
             NULL, NULL, NULL, NULL, NOW()
           FROM unnest(
             $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
             $6::text[], $7::text[], $8::text[], $9::int[], $10::int[]
           ) AS t(item_id, user_id, user_email, display_name, bu_id, team_id, user_role, current_status, active_key_count, active_device_count)`,
          [
            seeds.map((s) => s.itemId?.trim() || `ari-${crypto.randomUUID()}`),
            seeds.map((s) => s.userId),
            seeds.map((s) => s.userEmail),
            seeds.map((s) => s.displayName),
            seeds.map((s) => s.buId),
            seeds.map((s) => s.teamId),
            seeds.map((s) => s.currentRole),
            seeds.map((s) => s.currentStatus),
            seeds.map((s) => s.activeKeyCount ?? 0),
            seeds.map((s) => s.activeDeviceCount ?? 0),
            reviewId,
          ],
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
      const existingRes = reviewIdFilter
        ? await this.query(
            'SELECT * FROM access_review_items WHERE review_id = $1 AND item_id = $2',
            [reviewIdFilter, itemId],
          )
        : await this.query('SELECT * FROM access_review_items WHERE item_id = $1', [itemId]);
      const existing = existingRes.rows[0];
      if (!existing) return null;

      const reviewId = String(existing.review_id);
      const campaignRes = await this.query(
        'SELECT status FROM access_reviews WHERE review_id = $1 FOR UPDATE',
        [reviewId],
      );
      const campaignStatus = String(campaignRes.rows[0]?.status ?? '');
      if (campaignStatus === 'completed' || campaignStatus === 'canceled') {
        const conflictErr = new Error(
          `Access review campaign '${reviewId}' is already '${campaignStatus}' and cannot be modified`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'ACCESS_REVIEW_CLOSED';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }
      if (String(existing.decision ?? 'pending') !== 'pending') {
        const conflictErr = new Error(
          `Access review item '${itemId}' has already been decided ('${String(existing.decision)}')`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      const newRole = input.decision === 'downgrade' ? (input.newRole ?? null) : null;

      const updatedRes = await this.query(
        `UPDATE access_review_items
         SET decision = $1, new_role = $2, reviewer_email = $3, decision_note = $4, decided_at = NOW()
         WHERE item_id = $5 AND decision = 'pending'
         RETURNING *`,
        [
          input.decision,
          newRole,
          toTrimmedNull(input.reviewerEmail),
          toTrimmedNull(input.decisionNote),
          itemId,
        ],
      );
      if (updatedRes.rows.length === 0) {
        const conflictErr = new Error(
          `Access review item '${itemId}' has already been decided`,
        ) as Error & { code: string; statusCode: number };
        conflictErr.code = 'ACCESS_REVIEW_ITEM_ALREADY_DECIDED';
        conflictErr.statusCode = 409;
        throw conflictErr;
      }

      const pendingRes = await this.query(
        "SELECT COUNT(*)::int AS cnt FROM access_review_items WHERE review_id = $1 AND decision = 'pending'",
        [reviewId],
      );
      const pendingCount = Math.round(toNum(pendingRes.rows[0]?.cnt, 0));
      if (pendingCount === 0) {
        await this.query(
          "UPDATE access_reviews SET status = 'completed', completed_at = NOW(), updated_at = NOW() WHERE review_id = $1 AND status <> 'canceled'",
          [reviewId],
        );
      } else {
        await this.query(
          "UPDATE access_reviews SET status = 'in_progress', updated_at = NOW() WHERE review_id = $1 AND status = 'open'",
          [reviewId],
        );
      }

      return mapAccessReviewItemRow(updatedRes.rows[0]);
    });
  }

  // -------------------------------------------------------------------------
  // Coding Agent Evaluation & Model Comparison
  // -------------------------------------------------------------------------

  public async listEvalSuites(filter?: ListEvalSuitesFilter): Promise<EvalSuite[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];

    if (filter?.includeSoc === false) {
      clauses.push('s.contains_soc_prompt = FALSE');
    }
    if (!filter?.includeArchived) {
      clauses.push('s.archived_at IS NULL');
    }
    if (filter?.buId) {
      args.push(filter.buId);
      const p1 = `$${args.length}`;
      clauses.push(`(s.source_bu_id IS NULL OR s.source_bu_id = ${p1})`);
      clauses.push(`(s.contains_soc_prompt = FALSE OR s.source_bu_id = ${p1})`);
    }
    if (filter?.sourceMode) {
      args.push(filter.sourceMode);
      clauses.push(`s.source_mode = $${args.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
    args.push(limit, offset);
    const limitParam = `$${args.length - 1}`;
    const offsetParam = `$${args.length}`;

    const res = await this.query(
      `SELECT s.*,
              (SELECT COUNT(*)::int FROM eval_cases c WHERE c.suite_id = s.suite_id) AS case_count
       FROM eval_suites s
       ${whereSql}
       ORDER BY s.updated_at DESC, s.created_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      args,
    );
    return res.rows.map(mapEvalSuiteRow);
  }

  public async listEvalCases(
    suiteId: string,
    options?: EvalCaseReadOptions,
  ): Promise<EvalCase[]> {
    const res = await this.query(
      'SELECT * FROM eval_cases WHERE suite_id = $1 ORDER BY sort_order ASC, case_id ASC',
      [suiteId],
    );
    const cases = res.rows.map(mapEvalCaseRow);
    return options?.includeHiddenTests ? cases : cases.map(redactEvalCase);
  }

  public async getEvalCase(
    caseId: string,
    options?: EvalCaseReadOptions,
  ): Promise<EvalCase | null> {
    const res = await this.query('SELECT * FROM eval_cases WHERE case_id = $1', [caseId]);
    if (res.rows.length === 0) return null;
    const evalCase = mapEvalCaseRow(res.rows[0]);
    return options?.includeHiddenTests ? evalCase : redactEvalCase(evalCase);
  }

  public async getEvalSuite(
    suiteId: string,
    options?: EvalCaseReadOptions,
  ): Promise<EvalSuite | null> {
    const res = await this.query('SELECT * FROM eval_suites WHERE suite_id = $1', [suiteId]);
    if (!res.rows[0]) return null;
    const cases = await this.listEvalCases(suiteId, options);
    const suite = mapEvalSuiteRow(res.rows[0]);
    return {
      ...suite,
      cases,
      caseCount: cases.length,
    };
  }

  public async createEvalSuite(input: CreateEvalSuiteRecordInput): Promise<EvalSuite> {
    return this.withTransaction(async () => {
      const suiteId = input.suiteId?.trim() || `es-${crypto.randomUUID()}`;
      const containsSoc = Boolean(input.containsSocPrompt || input.sourceMode === 'logs_soc');

      await this.query(
        `INSERT INTO eval_suites (
           suite_id, name, description, source_mode, contains_soc_prompt,
           source_bu_id, expires_at, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())`,
        [
          suiteId,
          input.name.trim(),
          (input.description ?? '').trim(),
          input.sourceMode,
          containsSoc,
          toTrimmedNull(input.sourceBuId),
          toTrimmedNull(input.expiresAt),
          input.createdBy.trim(),
        ],
      );

      for (let i = 0; i < input.cases.length; i += 1) {
        const c = input.cases[i];
        const caseId = c.caseId?.trim() || `ec-${crypto.randomUUID()}`;
        await this.query(
          `INSERT INTO eval_cases (
             case_id, suite_id, title, category, language, execution_mode,
             prompt_text, workspace_files_json, test_code, allowed_packages_json,
             expected_tools_json, schema_columns_json, baseline_json, sort_order,
             hidden_tests_json, test_runner, grading_json
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8::jsonb, $9, $10::jsonb,
             $11::jsonb, $12::jsonb, $13::jsonb, $14, $15::jsonb, $16, $17::jsonb
           )`,
          [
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
          ],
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
      const existingRes = await this.query(
        'SELECT * FROM eval_suites WHERE suite_id = $1 FOR UPDATE',
        [suiteId],
      );
      const existing = existingRes.rows[0];
      if (!existing) return null;

      const nextName = input.name !== undefined ? input.name.trim() : String(existing.name);
      const nextDesc =
        input.description !== undefined
          ? input.description.trim()
          : String(existing.description ?? '');
      const nextExpiresAt =
        input.expiresAt !== undefined
          ? toTrimmedNull(input.expiresAt)
          : toNullIso(existing.expires_at);

      await this.query(
        `UPDATE eval_suites
         SET name = $1, description = $2, expires_at = $3, updated_at = NOW()
         WHERE suite_id = $4`,
        [nextName, nextDesc, nextExpiresAt, suiteId],
      );

      if (input.cases) {
        const savedCases = new Map(
          (await this.listEvalCases(suiteId, { includeHiddenTests: true })).map((c) => [
            c.caseId,
            c,
          ]),
        );
        const keptIds: string[] = [];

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
          await this.query(
            `INSERT INTO eval_cases (
               case_id, suite_id, title, category, language, execution_mode,
               prompt_text, workspace_files_json, test_code, allowed_packages_json,
               expected_tools_json, schema_columns_json, baseline_json, sort_order,
               hidden_tests_json, test_runner, grading_json
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8::jsonb, $9, $10::jsonb,
               $11::jsonb, $12::jsonb, $13::jsonb, $14, $15::jsonb, $16, $17::jsonb
             )
             ON CONFLICT (case_id) DO UPDATE SET
               title = EXCLUDED.title,
               category = EXCLUDED.category,
               language = EXCLUDED.language,
               execution_mode = EXCLUDED.execution_mode,
               prompt_text = EXCLUDED.prompt_text,
               workspace_files_json = EXCLUDED.workspace_files_json,
               test_code = EXCLUDED.test_code,
               allowed_packages_json = EXCLUDED.allowed_packages_json,
               expected_tools_json = EXCLUDED.expected_tools_json,
               schema_columns_json = EXCLUDED.schema_columns_json,
               baseline_json = EXCLUDED.baseline_json,
               sort_order = EXCLUDED.sort_order,
               hidden_tests_json = EXCLUDED.hidden_tests_json,
               test_runner = EXCLUDED.test_runner,
               grading_json = EXCLUDED.grading_json`,
            [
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
            ],
          );
        }

        if (keptIds.length === 0) {
          await this.query('DELETE FROM eval_cases WHERE suite_id = $1', [suiteId]);
        } else {
          await this.query(
            'DELETE FROM eval_cases WHERE suite_id = $1 AND NOT (case_id = ANY($2::text[]))',
            [suiteId, keptIds],
          );
        }
      }

      return this.getEvalSuite(suiteId);
    });
  }

  public async deleteEvalSuite(suiteId: string): Promise<boolean> {
    const res = await this.query('DELETE FROM eval_suites WHERE suite_id = $1', [suiteId]);
    return (res.rowCount ?? 0) > 0;
  }

  public async archiveEvalSuite(suiteId: string, archivedAtIso: string): Promise<boolean> {
    const archivedAt = toTrimmedNull(archivedAtIso) ?? new Date().toISOString();
    const res = await this.query(
      `UPDATE eval_suites
       SET archived_at = $1::timestamptz, updated_at = NOW()
       WHERE suite_id = $2 AND archived_at IS NULL`,
      [archivedAt, suiteId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async restoreEvalSuite(suiteId: string): Promise<boolean> {
    const res = await this.query(
      `UPDATE eval_suites
       SET archived_at = NULL, updated_at = NOW()
       WHERE suite_id = $1 AND archived_at IS NOT NULL`,
      [suiteId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async listExpiredSocEvalSuites(
    cutoffIso: string,
  ): Promise<Array<{ suiteId: string; name: string; expiresAt: string | null }>> {
    const res = await this.query(
      `SELECT suite_id, name, expires_at
       FROM eval_suites
       WHERE contains_soc_prompt = TRUE
         AND (created_at < $1::timestamptz OR (expires_at IS NOT NULL AND expires_at <= NOW()))
       ORDER BY created_at ASC, suite_id ASC`,
      [cutoffIso],
    );
    return res.rows.map((r) => ({
      suiteId: String(r.suite_id),
      name: String(r.name),
      expiresAt: toNullIso(r.expires_at),
    }));
  }

  public async purgeSocEvalSuitesOlderThan(cutoffIso: string): Promise<number> {
    const res = await this.query(
      `DELETE FROM eval_suites
       WHERE contains_soc_prompt = TRUE
         AND (created_at < $1::timestamptz OR (expires_at IS NOT NULL AND expires_at <= NOW()))`,
      [cutoffIso],
    );
    return res.rowCount ?? 0;
  }

  public async listEvalRuns(filter?: ListEvalRunsFilter): Promise<EvalRun[]> {
    const clauses: string[] = [];
    const args: unknown[] = [];

    if (filter?.suiteId) {
      args.push(filter.suiteId);
      clauses.push(`r.suite_id = $${args.length}`);
    }
    if (filter?.status) {
      args.push(filter.status);
      clauses.push(`r.status = $${args.length}`);
    }
    if (filter?.includeSoc === false) {
      clauses.push('s.contains_soc_prompt = FALSE');
    }
    if (filter?.buId) {
      args.push(filter.buId);
      const p1 = `$${args.length}`;
      clauses.push(`(r.bu_id IS NULL OR r.bu_id = ${p1})`);
      clauses.push(`(s.contains_soc_prompt = FALSE OR s.source_bu_id = ${p1})`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
    args.push(limit, offset);
    const limitParam = `$${args.length - 1}`;
    const offsetParam = `$${args.length}`;

    const res = await this.query(
      `SELECT r.*, s.name AS suite_name
       FROM eval_runs r
       JOIN eval_suites s ON s.suite_id = r.suite_id
       ${whereSql}
       ORDER BY r.created_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      args,
    );
    return res.rows.map(mapEvalRunRow);
  }

  public async getEvalRun(runId: string): Promise<EvalRun | null> {
    const res = await this.query(
      `SELECT r.*, s.name AS suite_name
       FROM eval_runs r
       JOIN eval_suites s ON s.suite_id = r.suite_id
       WHERE r.run_id = $1`,
      [runId],
    );
    return res.rows[0] ? mapEvalRunRow(res.rows[0]) : null;
  }

  public async createEvalRun(input: CreateEvalRunRecordInput): Promise<EvalRun> {
    return this.withTransaction(async () => {
      const suiteRes = await this.query('SELECT * FROM eval_suites WHERE suite_id = $1', [
        input.suiteId,
      ]);
      const suiteRow = suiteRes.rows[0];
      if (!suiteRow) {
        const err = new Error(`Evaluation suite '${input.suiteId}' not found`) as Error & {
          code: string;
          statusCode: number;
        };
        err.code = 'EVAL_SUITE_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      const casesRes = await this.query(
        'SELECT case_id FROM eval_cases WHERE suite_id = $1 ORDER BY sort_order ASC, case_id ASC',
        [input.suiteId],
      );
      if (casesRes.rows.length === 0) {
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

      const runId = input.runId?.trim() || `er-${crypto.randomUUID()}`;
      const attempts = Math.max(1, Math.round(input.attempts ?? 1));
      const targetModels = [...new Set(settings.map((s) => s.modelId))];
      const totalTrials = casesRes.rows.length * settings.length * attempts;
      const buId = toTrimmedNull(input.buId) ?? toNullStr(suiteRow.source_bu_id);

      await this.query(
        `INSERT INTO eval_runs (
           run_id, suite_id, status, target_models_json, judge_mode, max_budget_usd,
           total_trials, created_by, bu_id, created_at,
           settings_json, attempts, harness, max_cost_per_attempt_usd
         ) VALUES (
           $1, $2, 'queued', $3::jsonb, 'deterministic_only', $4,
           $5, $6, $7, NOW(),
           $8::jsonb, $9, 'agy', $10
         )`,
        [
          runId,
          input.suiteId,
          JSON.stringify(targetModels),
          input.maxBudgetUsd,
          totalTrials,
          input.createdBy.trim(),
          buId,
          JSON.stringify(settings),
          attempts,
          evalMaxCostPerAttempt(input),
        ],
      );

      const caseIds = casesRes.rows.map((r) => String(r.case_id));
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        for (const [index, setting] of settings.entries()) {
          await this.query(
            `INSERT INTO eval_trials (
               trial_id, run_id, case_id, model_id, effort, attempt, setting_index
             )
             SELECT t.trial_id, $3, t.case_id, $4, $5, $6, $7
             FROM unnest($1::text[], $2::text[]) AS t(trial_id, case_id)`,
            [
              caseIds.map(() => `et-${crypto.randomUUID()}`),
              caseIds,
              runId,
              setting.modelId,
              setting.effort,
              attempt,
              index,
            ],
          );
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
    const args: unknown[] = [];
    const set = (column: string, value: unknown, cast = '') => {
      args.push(value);
      sets.push(`${column} = $${args.length}${cast}`);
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
      set('verdict_json', input.verdict ? JSON.stringify(input.verdict) : null, '::jsonb');
    }
    if (input.finishedAt !== undefined) set('finished_at', toTrimmedNull(input.finishedAt), '::timestamptz');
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
    if (input.runnerState === 'starting') set('runner_seen_at', new Date().toISOString(), '::timestamptz');

    if (sets.length > 0) {
      args.push(runId);
      await this.query(
        `UPDATE eval_runs SET ${sets.join(', ')} WHERE run_id = $${args.length}`,
        args,
      );
    }
    return this.getEvalRun(runId);
  }

  public async recomputeEvalRunProgress(runId: string): Promise<EvalRun | null> {
    const aggRes = await this.query(
      `SELECT
         COUNT(*)::int AS total_cnt,
         COALESCE(SUM(CASE WHEN status IN ('passed', 'failed', 'error', 'skipped', 'budget_capped') THEN 1 ELSE 0 END), 0)::int AS completed_cnt,
         COALESCE(SUM(cost_usd + retry_cost_usd), 0)::double precision AS sum_cost
       FROM eval_trials
       WHERE run_id = $1`,
      [runId],
    );
    const agg = aggRes.rows[0];
    if (!agg) return null;

    const completedTrials = Math.round(toNum(agg.completed_cnt, 0));
    const totalCostUsd = Number(toNum(agg.sum_cost, 0).toFixed(6));

    await this.query(
      `UPDATE eval_runs
       SET completed_trials = $1, total_cost_usd = $2
       WHERE run_id = $3`,
      [completedTrials, totalCostUsd, runId],
    );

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
      const existingRes = await this.query(
        'SELECT status, recheck_meta_json FROM eval_runs WHERE run_id = $1 FOR UPDATE',
        [runId],
      );
      const existing = existingRes.rows[0];
      if (!existing) return { run: null, kind: 'none' };

      const curStatus = toEvalRunStatus(existing.status);
      if (curStatus === 'completed' && parseEvalRecheckMeta(existing.recheck_meta_json)?.active) {
        return { run: await this.cancelEvalRecheck(runId), kind: 'recheck' };
      }
      if (curStatus === 'completed' || curStatus === 'failed' || curStatus === 'canceled') {
        return { run: await this.getEvalRun(runId), kind: 'none' };
      }

      await this.query(
        `UPDATE eval_trials
         SET status = 'skipped', claimed_by = NULL, failure_reason = COALESCE(failure_reason, $1),
             retry_cost_usd = retry_cost_usd
               + CASE WHEN status = 'running' THEN ${UNREPORTED_TRIAL_COST_SQL} ELSE 0 END,
             running_cost_usd = NULL
         WHERE run_id = $2 AND status IN ('pending', 'running')`,
        [reason, runId],
      );

      const aggRes = await this.query(
        `SELECT
           COALESCE(SUM(CASE WHEN status IN ('passed', 'failed', 'error', 'skipped', 'budget_capped') THEN 1 ELSE 0 END), 0)::int AS completed_cnt,
           COALESCE(SUM(cost_usd + retry_cost_usd), 0)::double precision AS sum_cost
         FROM eval_trials
         WHERE run_id = $1`,
        [runId],
      );
      const agg = aggRes.rows[0];

      await this.query(
        `UPDATE eval_runs
         SET status = 'canceled',
             completed_trials = $1,
             total_cost_usd = $2,
             finished_at = NOW(),
             runner_token_hash = NULL,
             runner_token_expires_at = NULL,
             runner_state = CASE WHEN harness = 'agy' THEN 'stopped' ELSE NULL END
         WHERE run_id = $3`,
        [
          Math.round(toNum(agg?.completed_cnt, 0)),
          Number(toNum(agg?.sum_cost, 0).toFixed(6)),
          runId,
        ],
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
         CASE WHEN t.final_diff IS NOT NULL AND OCTET_LENGTH(t.final_diff) > 0 THEN 1 ELSE 0 END AS has_diff,
         CASE WHEN t.final_diff IS NOT NULL AND (SUBSTR(t.final_diff, 1, 2048) LIKE '%diff --git%' OR SUBSTR(t.final_diff, 1, 2048) LIKE '%+++ %') THEN 1 ELSE 0 END AS has_files`
      : 't.*';
    const res = await this.query(
      `SELECT ${selectCols}
       FROM eval_trials t
       LEFT JOIN eval_cases c ON c.case_id = t.case_id
       WHERE t.run_id = $1
       ORDER BY COALESCE(c.sort_order, 0) ASC, t.case_id ASC, t.setting_index ASC, t.attempt ASC, t.trial_id ASC
       LIMIT $2`,
      [runId, 20_000],
    );

    const trials = res.rows.map((r) => {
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

    const turnRes = await this.query(
      `SELECT tt.*
       FROM eval_trial_turns tt
       JOIN eval_trials t ON t.trial_id = tt.trial_id
       WHERE t.run_id = $1
       ORDER BY tt.trial_id ASC, tt.turn_index ASC`,
      [runId],
    );

    const turnsByTrial = new Map<string, EvalTrialTurn[]>();
    for (const tr of turnRes.rows) {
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
    const res = await this.query('SELECT * FROM eval_trials WHERE trial_id = $1', [trialId]);
    if (!res.rows[0]) return null;
    const trial = mapEvalTrialRow(res.rows[0]);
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
      // Locking the run makes workers claim one at a time, so the spend check holds.
      const runRes = await this.query('SELECT * FROM eval_runs WHERE run_id = $1 FOR UPDATE', [
        runId,
      ]);
      const runRow = runRes.rows[0];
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

      await this.markEvalRunnerSeen(runId);
      const recoveredTrialIds = await this.recoverLostEvalTrials(runId, options.staleMs);

      const maxBudgetUsd = toNum(runRow.max_budget_usd, EVAL_DEFAULT_MAX_BUDGET_USD);
      const maxCostUsd = toNum(
        runRow.max_cost_per_attempt_usd,
        EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
      );
      const holdbackUsd = resolveEvalClaimHoldbackUsd(maxCostUsd, options.expectedCostPerAttemptUsd);
      const countsRes = await this.query(
        `SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS in_flight,
              COALESCE(SUM(cost_usd + retry_cost_usd), 0)::double precision AS spent,
              COALESCE(SUM(CASE WHEN status = 'running' THEN GREATEST($2::double precision, COALESCE(running_cost_usd, 0)) ELSE 0 END), 0)::double precision AS in_flight_reserved
         FROM eval_trials
         WHERE run_id = $1`,
        [runId, holdbackUsd],
      );
      const counts = countsRes.rows[0];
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

      const claimedRes = await this.query(
        `UPDATE eval_trials
         SET status = 'running', claimed_by = $1, heartbeat_at = NOW(), running_cost_usd = NULL
         WHERE trial_id = (
             SELECT t.trial_id
             FROM eval_trials t
             LEFT JOIN eval_cases c ON c.case_id = t.case_id
             WHERE t.run_id = $2 AND t.status = 'pending'
             ORDER BY t.attempt ASC, COALESCE(c.sort_order, 0) ASC, t.case_id ASC,
                      t.setting_index ASC, t.trial_id ASC
             LIMIT 1
         )
         RETURNING *`,
        [workerId, runId],
      );
      await this.updateEvalRun(runId, {
        status: 'running',
        runnerState: 'running',
        ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}),
      });
      return {
        state: 'claimed',
        trial: mapEvalTrialRow(claimedRes.rows[0]),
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
    const res = await this.query(
      `UPDATE eval_trials
       SET heartbeat_at = NOW(), running_cost_usd = COALESCE($4, running_cost_usd)
       WHERE trial_id = $1 AND run_id = $2 AND claimed_by = $3 AND status = 'running'`,
      [trialId, runId, workerId, spentUsd === undefined ? null : Math.max(0, spentUsd)],
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.markEvalRunnerSeen(runId);
      return true;
    }
    // Run outside a transaction like the branch above so `eval_trials` is never held while
    // updating `eval_runs` (other callers lock `eval_runs` first).
    const recheckRes = await this.query(
      `UPDATE eval_trials
       SET recheck_heartbeat_at = NOW()
       WHERE trial_id = $1 AND run_id = $2 AND recheck_claimed_by = $3 AND recheck_state = 'running'`,
      [trialId, runId, workerId],
    );
    if ((recheckRes.rowCount ?? 0) === 0) return false;
    await this.markEvalRunnerSeen(runId);
    return true;
  }

  /** A worker is there. A run that was shown as stopped is working after all. */
  private async markEvalRunnerSeen(runId: string): Promise<void> {
    await this.query(
      `UPDATE eval_runs
       SET runner_seen_at = NOW(),
           status_reason = CASE WHEN status IN ('queued', 'running') AND runner_state = 'stopped' THEN NULL ELSE status_reason END,
           runner_state = CASE WHEN status IN ('queued', 'running') AND runner_state = 'stopped' THEN 'running' ELSE runner_state END
       WHERE run_id = $1
         AND (
           status IN ('queued', 'running')
           OR (
             status = 'completed'
             AND runner_state IN ('starting', 'running')
             AND COALESCE((recheck_meta_json->>'active')::boolean, false)
           )
         )`,
      [runId],
    );
  }

  /**
   * Takes attempts back from workers that went quiet, a limited number of times. The worker's last
   * report says what the attempt used. Without one, count the most it could have used.
   */
  private async recoverLostEvalTrials(runId: string, staleMs = EVAL_TRIAL_STALE_MS): Promise<string[]> {
    const staleBefore = new Date(Date.now() - Math.max(1000, staleMs)).toISOString();
    const res = await this.query(
      `UPDATE eval_trials
       SET status = CASE WHEN retry_count >= $1 THEN 'error' ELSE 'pending' END,
           error_code = CASE WHEN retry_count >= $1 THEN 'worker_lost' ELSE error_code END,
           failure_code = CASE WHEN retry_count >= $1 THEN 'platform_error' ELSE failure_code END,
           failure_reason = CASE WHEN retry_count >= $1 THEN $2 ELSE failure_reason END,
           retry_count = CASE WHEN retry_count >= $1 THEN retry_count ELSE retry_count + 1 END,
           retry_cost_usd = retry_cost_usd + ${UNREPORTED_TRIAL_COST_SQL},
           running_cost_usd = NULL,
           claimed_by = NULL,
           heartbeat_at = NULL
       WHERE run_id = $3 AND status = 'running'
         AND (heartbeat_at IS NULL OR heartbeat_at < $4::timestamptz)
       RETURNING trial_id`,
      [EVAL_TRIAL_MAX_RETRIES, EVAL_WORKER_LOST_REASON, runId, staleBefore],
    );
    if (res.rows.length > 0) await this.recomputeEvalRunProgress(runId);
    return res.rows.map((r) => String(r.trial_id));
  }

  public async stopQuietEvalRuns(): Promise<QuietEvalRun[]> {
    const quietSince = new Date(Date.now() - EVAL_TRIAL_STALE_MS).toISOString();
    const startedBefore = new Date(Date.now() - EVAL_RUNNER_START_GRACE_MS).toISOString();
    const quiet = `harness = 'agy' AND status IN ('queued', 'running')
         AND COALESCE(runner_state, '') <> 'stopped'
         AND COALESCE(runner_seen_at, created_at)
             < CASE WHEN runner_state = 'running' THEN $1::timestamptz ELSE $2::timestamptz END`;
    const found = await this.query(`SELECT run_id FROM eval_runs WHERE ${quiet}`, [
      quietSince,
      startedBefore,
    ]);
    const stopped: QuietEvalRun[] = [];
    for (const { run_id } of found.rows) {
      const runId = String(run_id);
      const recoveredTrialIds = await this.withTransaction(async () => {
        const res = await this.query(
          `UPDATE eval_runs SET runner_state = 'stopped', status_reason = $3
           WHERE run_id = $4 AND ${quiet}`,
          [quietSince, startedBefore, EVAL_RUNNER_STOPPED_REASON, runId],
        );
        return (res.rowCount ?? 0) > 0 ? this.recoverLostEvalTrials(runId) : null;
      });
      if (recoveredTrialIds) stopped.push({ runId, recoveredTrialIds });
    }
    const quietRechecks = await this.query(
      `SELECT run_id, recheck_meta_json FROM eval_runs
       WHERE harness = 'agy' AND status = 'completed'
         AND runner_state IN ('starting', 'running')
         AND recheck_meta_json IS NOT NULL
         AND COALESCE(runner_seen_at, created_at)
             < CASE WHEN runner_state = 'running' THEN $1::timestamptz ELSE $2::timestamptz END`,
      [quietSince, startedBefore],
    );
    for (const row of quietRechecks.rows) {
      if (!parseEvalRecheckMeta(row.recheck_meta_json)?.active) continue;
      const runId = String(row.run_id);
      await this.withTransaction(async () => {
        const lockedRes = await this.query(
          `SELECT status, runner_state, runner_seen_at, created_at, recheck_meta_json
           FROM eval_runs WHERE run_id = $1 FOR UPDATE`,
          [runId],
        );
        const locked = lockedRes.rows[0];
        if (!locked || toEvalRunStatus(locked.status) !== 'completed') return;
        if (locked.runner_state !== 'starting' && locked.runner_state !== 'running') return;
        if (!parseEvalRecheckMeta(locked.recheck_meta_json)?.active) return;
        const seenIso = toNullIso(locked.runner_seen_at) ?? toNullIso(locked.created_at);
        const cutoff = locked.runner_state === 'running' ? quietSince : startedBefore;
        if (!seenIso || Date.parse(seenIso) >= Date.parse(cutoff)) return;
        await this.cancelEvalRecheck(runId);
      });
    }
    await this.query(
      `UPDATE eval_runs
       SET runner_state = 'stopped'
       WHERE harness = 'agy' AND status = 'completed'
         AND runner_state IN ('starting', 'running')
         AND NOT COALESCE((recheck_meta_json->>'active')::boolean, false)`,
    );
    return stopped;
  }

  public async saveEvalTrialResult(input: SaveEvalTrialResultInput): Promise<SaveEvalTrialResult> {
    return this.withTransaction(async () => {
      const { runId, trialId, workerId, ...result } = input;
      // Same lock order as claim and cancel: run first, then attempt.
      await this.query('SELECT 1 FROM eval_runs WHERE run_id = $1 FOR UPDATE', [runId]);
      const heldRes = await this.query(
        `SELECT retry_count FROM eval_trials
         WHERE trial_id = $1 AND run_id = $2 AND claimed_by = $3 AND status = 'running'
         FOR UPDATE`,
        [trialId, runId, workerId],
      );
      const held = heldRes.rows[0];
      if (!held) return this.saveEvalRecheckResult(input);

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
        await this.query(
          `UPDATE eval_trials
           SET status = 'pending', claimed_by = NULL, heartbeat_at = NULL, running_cost_usd = NULL,
               retry_count = retry_count + 1, retry_cost_usd = retry_cost_usd + $1,
               failure_reason = $2
           WHERE trial_id = $3`,
          [Math.max(0, input.costUsd ?? 0), toTrimmedNull(input.failureReason), trialId],
        );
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
      const rowRes = await this.query('SELECT * FROM eval_runs WHERE run_id = $1 FOR UPDATE', [
        runId,
      ]);
      const row = rowRes.rows[0];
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
      const rowRes = await this.query(
        'SELECT harness, status FROM eval_runs WHERE run_id = $1 FOR UPDATE',
        [runId],
      );
      const row = rowRes.rows[0];
      if (!row || row.harness !== 'agy' || row.status === 'canceled') return 0;
      const res = await this.query(
        `UPDATE eval_trials
         SET status = 'pending',
             claimed_by = NULL,
             heartbeat_at = NULL,
             running_cost_usd = NULL,
             error_code = NULL,
             failure_code = NULL,
             failure_reason = NULL
         WHERE run_id = $1
           AND status = 'skipped'
           AND was_downgraded = FALSE
           AND (block_category IS NULL OR block_category = '')
           AND UPPER(COALESCE(model_armor_verdict, '')) <> 'BLOCKED'
           AND COALESCE(error_code, '') <> 'blocked'`,
        [runId],
      );
      const count = res.rowCount ?? 0;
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
      const rowRes = await this.query('SELECT * FROM eval_runs WHERE run_id = $1 FOR UPDATE', [
        runId,
      ]);
      const row = rowRes.rows[0];
      if (!row || row.harness !== 'agy') {
        return null;
      }
      const status = String(row.status ?? '');
      const runnerState =
        row.runner_state === null || row.runner_state === undefined
          ? null
          : String(row.runner_state);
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
        const spentRes = await this.query(
          'SELECT COALESCE(SUM(cost_usd + retry_cost_usd), 0)::double precision AS spent FROM eval_trials WHERE run_id = $1',
          [runId],
        );
        const spentUsd = toNum(spentRes.rows[0]?.spent, toNum(row.total_cost_usd, 0));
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
    const res = await this.query('SELECT recheck_meta_json FROM eval_runs WHERE run_id = $1', [
      runId,
    ]);
    return parseEvalRecheckMeta(res.rows[0]?.recheck_meta_json);
  }

  public async listEvalTrialRecheckSummaries(runId: string): Promise<EvalTrialRecheckSummary[]> {
    const res = await this.query(
      `SELECT trial_id, case_id, status, recheck_state,
              CASE WHEN final_diff IS NOT NULL
                        AND char_length(final_diff) < $1
                        AND right(final_diff, ${SHORTENED_SUFFIX.length}) <> $2
                   THEN 1 ELSE 0 END AS has_usable_diff,
              CASE WHEN checks_json IS NOT NULL THEN 1 ELSE 0 END AS has_checks
       FROM eval_trials
       WHERE run_id = $3
       ORDER BY trial_id ASC`,
      [DIFF_STORAGE_LIMIT, SHORTENED_SUFFIX, runId],
    );
    return res.rows.map((r) => ({
      trialId: String(r.trial_id),
      caseId: String(r.case_id),
      status: toEvalTrialStatus(r.status),
      hasUsableDiff: toNum(r.has_usable_diff, 0) === 1,
      hasChecks: toNum(r.has_checks, 0) === 1,
      recheckState: toEvalRecheckState(r.recheck_state),
    }));
  }

  public async startEvalRecheck(input: StartEvalRecheckInput): Promise<StartEvalRecheckResult> {
    return this.withTransaction(async () => {
      const initRes = await this.query('SELECT suite_id FROM eval_runs WHERE run_id = $1', [
        input.runId,
      ]);
      const initRow = initRes.rows[0];
      if (!initRow) return { ok: false, reason: 'not_found' };
      const suiteId = String(initRow.suite_id);
      const suiteRunsRes = await this.query(
        'SELECT * FROM eval_runs WHERE suite_id = $1 ORDER BY run_id ASC FOR UPDATE',
        [suiteId],
      );
      const runRow = suiteRunsRes.rows.find((r) => String(r.run_id) === input.runId);
      if (!runRow) return { ok: false, reason: 'not_found' };
      if (runRow.harness !== 'agy' || toEvalRunStatus(runRow.status) !== 'completed') {
        return { ok: false, reason: 'not_eligible' };
      }
      const existingMeta = parseEvalRecheckMeta(runRow.recheck_meta_json);
      const activeRes = await this.query(
        `SELECT 1 AS ok FROM eval_trials
         WHERE run_id = $1 AND recheck_state IN ('waiting', 'running')
         LIMIT 1`,
        [input.runId],
      );
      if (existingMeta?.active || activeRes.rows.length > 0) {
        return { ok: false, reason: 'already_running' };
      }

      const summaries = await this.listEvalTrialRecheckSummaries(input.runId);
      let caseUpdates = input.caseUpdates;
      let rawTrialIds = input.trialIds;
      if (input.plan) {
        const casesRes = await this.query(
          'SELECT * FROM eval_cases WHERE suite_id = $1 ORDER BY sort_order ASC, case_id ASC',
          [suiteId],
        );
        const computed = input.plan(
          casesRes.rows.map(mapEvalCaseRow),
          summaries,
          existingMeta?.retryTrialIds ?? [],
        );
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
        const siblings = suiteRunsRes.rows.filter((r) => String(r.run_id) !== input.runId);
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

        for (const update of caseUpdates) {
          await this.query(
            `UPDATE eval_cases
             SET hidden_tests_json = $1::jsonb, grading_json = $2::jsonb, test_runner = COALESCE($3, test_runner)
             WHERE case_id = $4 AND suite_id = $5`,
            [
              JSON.stringify(update.hiddenTests),
              update.grading ? JSON.stringify(update.grading) : null,
              update.testRunner,
              update.caseId,
              suiteId,
            ],
          );
        }

        const updatedCaseIds = [...new Set(caseUpdates.map((u) => u.caseId))];
        for (const sib of siblings) {
          if (sib.harness !== 'agy' || toEvalRunStatus(sib.status) !== 'completed') continue;
          const sibRunId = String(sib.run_id);
          const affectedRes = await this.query(
            `SELECT trial_id FROM eval_trials
             WHERE run_id = $1 AND status IN ('passed', 'failed')
               AND final_diff IS NOT NULL
               AND char_length(final_diff) < $2
               AND right(final_diff, ${SHORTENED_SUFFIX.length}) <> $3
               AND case_id = ANY($4::text[])`,
            [sibRunId, DIFF_STORAGE_LIMIT, SHORTENED_SUFFIX, updatedCaseIds],
          );
          const affected = affectedRes.rows.map((r) => String(r.trial_id));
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
          await this.query('UPDATE eval_runs SET recheck_meta_json = $1::jsonb WHERE run_id = $2', [
            JSON.stringify(nextSibMeta),
            sibRunId,
          ]);
        }
      }

      await this.query(
        `UPDATE eval_trials
         SET recheck_state = 'waiting', recheck_claimed_by = NULL,
             recheck_heartbeat_at = NULL, recheck_retry_count = 0
         WHERE run_id = $1 AND trial_id = ANY($2::text[]) AND status IN ('passed', 'failed')`,
        [input.runId, eligible],
      );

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
        await this.query(
          `UPDATE eval_runs
           SET runner_state = 'starting', runner_seen_at = NOW(), recheck_meta_json = $1::jsonb,
               runner_token_hash = $2, runner_token_expires_at = $3::timestamptz
           WHERE run_id = $4`,
          [
            JSON.stringify(meta),
            input.runnerTokenHash,
            input.runnerTokenExpiresAt ?? null,
            input.runId,
          ],
        );
      } else {
        await this.query(
          `UPDATE eval_runs
           SET runner_state = 'starting', runner_seen_at = NOW(), recheck_meta_json = $1::jsonb
           WHERE run_id = $2`,
          [JSON.stringify(meta), input.runId],
        );
      }
      return { ok: true, queued: eligible.length, run: (await this.getEvalRun(input.runId))! };
    });
  }

  public async cancelEvalRecheck(
    runId: string,
    options?: { expectedTokenHash?: string },
  ): Promise<EvalRun | null> {
    return this.withTransaction(async () => {
      const rowRes = await this.query(
        'SELECT harness, recheck_meta_json, runner_token_hash FROM eval_runs WHERE run_id = $1 FOR UPDATE',
        [runId],
      );
      const row = rowRes.rows[0];
      if (!row) return null;
      if (options?.expectedTokenHash !== undefined) {
        const curHash = toNullStr(row.runner_token_hash);
        if (!curHash || !sameHash(curHash, options.expectedTokenHash)) return null;
      }
      const unfinishedRes = await this.query(
        `SELECT trial_id FROM eval_trials
         WHERE run_id = $1 AND recheck_state IN ('waiting', 'running')
         ORDER BY trial_id ASC`,
        [runId],
      );
      const unfinished = unfinishedRes.rows.map((r) => String(r.trial_id));
      await this.query(
        `UPDATE eval_trials
         SET recheck_state = NULL, recheck_claimed_by = NULL,
             recheck_heartbeat_at = NULL, recheck_retry_count = 0
         WHERE run_id = $1 AND recheck_state IS NOT NULL`,
        [runId],
      );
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
      await this.query(
        `UPDATE eval_runs
         SET runner_token_hash = NULL,
             runner_token_expires_at = NULL,
             runner_state = CASE WHEN harness = 'agy' THEN 'stopped' ELSE NULL END,
             recheck_meta_json = $1::jsonb
         WHERE run_id = $2`,
        [nextMeta ? JSON.stringify(nextMeta) : null, runId],
      );
      return this.getEvalRun(runId);
    });
  }

  public async setEvalRecheckExecution(
    runId: string,
    expectedTokenHash: string,
    execution: string | null,
  ): Promise<boolean> {
    const res = await this.query(
      `UPDATE eval_runs
       SET runner_execution = $1
       WHERE run_id = $2 AND status = 'completed'
         AND runner_token_hash = $3
         AND COALESCE((recheck_meta_json->>'active')::boolean, false)`,
      [execution, runId, expectedTokenHash],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async finishEvalRecheckIfDone(runId: string): Promise<FinishedEvalRecheck | null> {
    return this.withTransaction(async () => {
      const rowRes = await this.query(
        'SELECT harness, status, recheck_meta_json FROM eval_runs WHERE run_id = $1 FOR UPDATE',
        [runId],
      );
      const row = rowRes.rows[0];
      const meta = parseEvalRecheckMeta(row?.recheck_meta_json);
      if (!row || row.harness !== 'agy' || toEvalRunStatus(row.status) !== 'completed' || !meta?.active) {
        return null;
      }
      const remainingRes = await this.query(
        `SELECT 1 AS ok FROM eval_trials
         WHERE run_id = $1 AND recheck_state IS NOT NULL
         LIMIT 1`,
        [runId],
      );
      if (remainingRes.rows.length > 0) return null;
      await this.recomputeEvalRunProgress(runId);
      const statusRes = await this.query(
        'SELECT status, COUNT(*)::int AS cnt FROM eval_trials WHERE run_id = $1 GROUP BY status',
        [runId],
      );
      const nextMeta = meta.retryTrialIds.length > 0 ? { ...meta, active: false } : null;
      await this.query(
        `UPDATE eval_runs
         SET runner_token_hash = NULL,
             runner_token_expires_at = NULL,
             runner_state = 'stopped',
             recheck_meta_json = $1::jsonb
         WHERE run_id = $2`,
        [nextMeta ? JSON.stringify(nextMeta) : null, runId],
      );
      return {
        run: (await this.getEvalRun(runId))!,
        total: meta.total,
        changed: meta.changed,
        actorEmail: meta.actorEmail,
        actorRole: meta.actorRole,
        before: meta.before,
        after: countEvalStatusRows(statusRes.rows),
      };
    });
  }

  private async claimNextEvalRecheckTrial(
    runRow: PgRow,
    workerId: string,
    staleMs = EVAL_TRIAL_STALE_MS,
  ): Promise<ClaimEvalTrialResult> {
    const runId = String(runRow.run_id);
    const meta = parseEvalRecheckMeta(runRow.recheck_meta_json);
    if (!meta?.active) return { state: 'done', reason: 'inactive', recoveredTrialIds: [] };

    const staleBefore = new Date(Date.now() - Math.max(1000, staleMs)).toISOString();
    const abandonedRes = await this.query(
      `UPDATE eval_trials
       SET recheck_state = NULL, recheck_claimed_by = NULL,
           recheck_heartbeat_at = NULL, recheck_retry_count = 0
       WHERE run_id = $1 AND recheck_state = 'running'
         AND (recheck_heartbeat_at IS NULL OR recheck_heartbeat_at < $2::timestamptz)
         AND recheck_retry_count >= $3
       RETURNING trial_id`,
      [runId, staleBefore, EVAL_TRIAL_MAX_RETRIES],
    );
    const abandoned = abandonedRes.rows.map((r) => String(r.trial_id));
    if (abandoned.length > 0) {
      const nextMeta: EvalRecheckMeta = {
        ...meta,
        retryTrialIds: [...new Set([...meta.retryTrialIds, ...abandoned])],
      };
      await this.query('UPDATE eval_runs SET recheck_meta_json = $1::jsonb WHERE run_id = $2', [
        JSON.stringify(nextMeta),
        runId,
      ]);
    }
    await this.query(
      `UPDATE eval_trials
       SET recheck_state = 'waiting', recheck_claimed_by = NULL,
           recheck_heartbeat_at = NULL, recheck_retry_count = recheck_retry_count + 1
       WHERE run_id = $1 AND recheck_state = 'running'
         AND (recheck_heartbeat_at IS NULL OR recheck_heartbeat_at < $2::timestamptz)
         AND recheck_retry_count < $3`,
      [runId, staleBefore, EVAL_TRIAL_MAX_RETRIES],
    );

    const countsRes = await this.query(
      `SELECT COALESCE(SUM(CASE WHEN recheck_state = 'waiting' THEN 1 ELSE 0 END), 0) AS waiting,
              COALESCE(SUM(CASE WHEN recheck_state = 'running' THEN 1 ELSE 0 END), 0) AS in_flight
       FROM eval_trials
       WHERE run_id = $1 AND recheck_state IS NOT NULL`,
      [runId],
    );
    const counts = countsRes.rows[0];
    const waiting = toNum(counts?.waiting, 0);
    const inFlight = toNum(counts?.in_flight, 0);
    if (waiting === 0) {
      await this.query('UPDATE eval_runs SET runner_seen_at = NOW() WHERE run_id = $1', [runId]);
      return inFlight > 0
        ? { state: 'wait', inFlight, recoveredTrialIds: [] }
        : { state: 'done', reason: 'finished', recoveredTrialIds: [] };
    }

    const claimedRes = await this.query(
      `UPDATE eval_trials
       SET recheck_state = 'running', recheck_claimed_by = $1, recheck_heartbeat_at = NOW()
       WHERE trial_id = (
         SELECT t.trial_id
         FROM eval_trials t
         LEFT JOIN eval_cases c ON c.case_id = t.case_id
         WHERE t.run_id = $2 AND t.recheck_state = 'waiting'
         ORDER BY t.attempt ASC, COALESCE(c.sort_order, 0) ASC, t.case_id ASC,
                  t.setting_index ASC, t.trial_id ASC
         LIMIT 1
       )
       RETURNING *`,
      [workerId, runId],
    );
    await this.query(
      `UPDATE eval_runs SET runner_state = 'running', runner_seen_at = NOW() WHERE run_id = $1`,
      [runId],
    );
    return {
      state: 'claimed',
      trial: mapEvalTrialRow(claimedRes.rows[0]),
      inFlight: inFlight + 1,
      recoveredTrialIds: [],
    };
  }

  private async saveEvalRecheckResult(
    input: SaveEvalTrialResultInput,
  ): Promise<SaveEvalTrialResult> {
    const { runId, trialId, workerId } = input;
    const existingRes = await this.query(
      `SELECT * FROM eval_trials
       WHERE trial_id = $1 AND run_id = $2 AND recheck_claimed_by = $3 AND recheck_state = 'running'
       FOR UPDATE`,
      [trialId, runId, workerId],
    );
    const existingRow = existingRes.rows[0];
    if (!existingRow) return { saved: false, retrying: false, trial: null };

    if (input.status === 'error') {
      const isPermanent = Boolean(
        input.errorCode && PERMANENT_EVAL_RECHECK_ERROR_CODES.has(input.errorCode),
      );
      const retryCount = toNum(existingRow.recheck_retry_count, 0);
      if (!isPermanent && retryCount < EVAL_TRIAL_MAX_RETRIES) {
        await this.query(
          `UPDATE eval_trials
           SET recheck_state = 'waiting', recheck_claimed_by = NULL,
               recheck_heartbeat_at = NULL, recheck_retry_count = recheck_retry_count + 1
           WHERE trial_id = $1 AND run_id = $2 AND recheck_claimed_by = $3 AND recheck_state = 'running'`,
          [trialId, runId, workerId],
        );
        return { saved: true, retrying: true, trial: await this.getEvalTrial(trialId) };
      }
      await this.query(
        `UPDATE eval_trials
         SET recheck_state = NULL, recheck_claimed_by = NULL,
             recheck_heartbeat_at = NULL, recheck_retry_count = 0
         WHERE trial_id = $1 AND run_id = $2 AND recheck_claimed_by = $3 AND recheck_state = 'running'`,
        [trialId, runId, workerId],
      );
      if (!isPermanent) {
        const runRes = await this.query('SELECT recheck_meta_json FROM eval_runs WHERE run_id = $1', [
          runId,
        ]);
        const meta = parseEvalRecheckMeta(runRes.rows[0]?.recheck_meta_json);
        if (meta?.active) {
          await this.query('UPDATE eval_runs SET recheck_meta_json = $1::jsonb WHERE run_id = $2', [
            JSON.stringify({ ...meta, retryTrialIds: [...new Set([...meta.retryTrialIds, trialId])] }),
            runId,
          ]);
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

    const updatedRes = await this.query(
      `UPDATE eval_trials
       SET status = $1,
           error_code = $2,
           failure_reason = $3,
           compile_passed = $4,
           tests_passed = $5,
           tests_total = $6,
           tests_failed_json = $7::jsonb,
           hallucination_count = $8,
           hallucinations_json = $9::jsonb,
           checks_json = $10::jsonb,
           failure_code = $11,
           recheck_state = NULL,
           recheck_claimed_by = NULL,
           recheck_heartbeat_at = NULL,
           recheck_retry_count = 0
       WHERE trial_id = $12 AND run_id = $13 AND recheck_claimed_by = $14 AND recheck_state = 'running'
       RETURNING *`,
      [
        input.status,
        input.errorCode !== undefined ? input.errorCode : cur.errorCode,
        input.failureReason !== undefined ? input.failureReason : cur.failureReason,
        nextCompilePassed,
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
      ],
    );
    if (!updatedRes.rows[0]) return { saved: false, retrying: false, trial: null };

    if (cur.status !== input.status) {
      const runRes = await this.query('SELECT recheck_meta_json FROM eval_runs WHERE run_id = $1', [
        runId,
      ]);
      const meta = parseEvalRecheckMeta(runRes.rows[0]?.recheck_meta_json);
      if (meta?.active) {
        await this.query('UPDATE eval_runs SET recheck_meta_json = $1::jsonb WHERE run_id = $2', [
          JSON.stringify({ ...meta, changed: meta.changed + 1 }),
          runId,
        ]);
      }
    }
    return { saved: true, retrying: false, trial: mapEvalTrialRow(updatedRes.rows[0]) };
  }

  public async setEvalRunnerToken(
    runId: string,
    tokenHash: string,
    expiresAtIso: string,
  ): Promise<boolean> {
    const res = await this.query(
      'UPDATE eval_runs SET runner_token_hash = $1, runner_token_expires_at = $2::timestamptz WHERE run_id = $3',
      [tokenHash, expiresAtIso, runId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async verifyEvalRunnerToken(runId: string, tokenHash: string): Promise<boolean> {
    const rowRes = await this.query('SELECT * FROM eval_runs WHERE run_id = $1', [runId]);
    const row = rowRes.rows[0];
    const expiresAt = toNullIso(row?.runner_token_expires_at);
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
    await this.query(
      'UPDATE eval_runs SET runner_token_hash = NULL, runner_token_expires_at = NULL WHERE run_id = $1',
      [runId],
    );
  }

  public async getEvalRunnerInfo(runId: string): Promise<EvalRunnerInfo | null> {
    const rowRes = await this.query('SELECT * FROM eval_runs WHERE run_id = $1', [runId]);
    const row = rowRes.rows[0];
    if (!row) return null;
    return {
      runnerExecution: toNullStr(row.runner_execution),
      runnerState: toEvalRunnerState(row.runner_state),
      tokenExpiresAt: toNullIso(row.runner_token_expires_at),
      maxCostPerAttemptUsd: toNum(
        row.max_cost_per_attempt_usd,
        EVAL_DEFAULT_MAX_COST_PER_ATTEMPT_USD,
      ),
    };
  }

  public async listEvalCostHistory(options?: { sinceIso?: string }): Promise<EvalCostHistoryRow[]> {
    const { rows } = await this.query(
      `SELECT t.model_id, t.effort, AVG(t.cost_usd) AS avg_cost, COUNT(*) AS cnt
         FROM eval_trials t
         JOIN eval_runs r ON r.run_id = t.run_id
         WHERE r.harness = 'agy' AND t.status IN ('passed', 'failed') AND t.cost_usd > 0
           AND t.was_downgraded = FALSE AND r.created_at >= $1::timestamptz
         GROUP BY t.model_id, t.effort
         ORDER BY t.model_id, t.effort`,
      [options?.sinceIso ?? new Date(0).toISOString()],
    );
    return rows.map((r) => ({
      modelId: String(r.model_id),
      effort: toEvalEffort(r.effort),
      avgCostUsd: toNum(r.avg_cost, 0),
      attempts: Math.round(toNum(r.cnt, 0)),
    }));
  }

  public async getMostUsedSetting(filter: MostUsedSettingFilter): Promise<MostUsedSetting | null> {
    const { rows } = await this.query(
      `SELECT served_model, effort, COUNT(*) AS cnt
         FROM finops_events
         WHERE event_ts >= $1::timestamptz AND effort IS NOT NULL
           AND http_status BETWEEN 200 AND 299
           AND LOWER(TRIM(client_surface)) <> ALL($2::text[])
         GROUP BY served_model, effort`,
      [filter.sinceIso, [...EVAL_CLIENT_SURFACES]],
    );
    return pickMostUsedSetting(
      rows.map((r) => ({
        modelId: String(r.served_model),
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
    const existingRes = await this.query('SELECT * FROM eval_trials WHERE trial_id = $1', [
      trialId,
    ]);
    if (!existingRes.rows[0]) return null;

    const cur = mapEvalTrialRow(existingRes.rows[0]);
    const nextHallucinations = input.hallucinations ?? cur.hallucinations;
    const nextHallucinationCount =
      input.hallucinationCount !== undefined
        ? Math.max(0, Math.round(input.hallucinationCount))
        : input.hallucinations !== undefined
          ? nextHallucinations.length
          : cur.hallucinationCount;

    const nextCompilePassed =
      input.compilePassed !== undefined ? input.compilePassed : cur.compilePassed;

    const updatedRes = await this.query(
      `UPDATE eval_trials
       SET status = $1,
           claimed_by = $2,
           heartbeat_at = $3::timestamptz,
           served_model = $4,
           was_downgraded = $5,
           model_armor_verdict = $6,
           error_code = $7,
           block_category = $8,
           turns_count = $9,
           tool_calls_count = $10,
           tool_errors_count = $11,
           input_tokens = $12,
           cached_tokens = $13,
           output_tokens = $14,
           thinking_tokens = $15,
           cost_usd = $16,
           latency_ms = $17,
           ttft_ms = $18,
           compile_passed = $19,
           tests_passed = $20,
           tests_total = $21,
           hallucination_count = $22,
           hallucinations_json = $23::jsonb,
           deterministic_score = $24,
           judge_score = $25,
           judge_rubric_json = $26::jsonb,
           composite_score = $27,
           final_diff = $28,
           final_output_text = $29,
           failure_reason = $30,
           steps_count = $31,
           observed_efforts_json = $32::jsonb,
           tests_failed_json = $33::jsonb,
           explanation = $34,
           failure_code = $35,
           checks_json = $36::jsonb,
           recheck_state = $37
       WHERE trial_id = $38
       RETURNING *`,
      [
        input.status ?? cur.status,
        input.claimedBy !== undefined ? input.claimedBy : cur.claimedBy,
        input.heartbeatAt !== undefined ? input.heartbeatAt : cur.heartbeatAt,
        input.servedModel !== undefined ? input.servedModel : cur.servedModel,
        input.wasDowngraded !== undefined ? input.wasDowngraded : cur.wasDowngraded,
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
        nextCompilePassed,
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
      ],
    );
    return updatedRes.rows[0] ? mapEvalTrialRow(updatedRes.rows[0]) : null;
  }

  public async skipRemainingPendingEvalTrials(runId: string, reason: string): Promise<number> {
    const res = await this.query(
      `UPDATE eval_trials
       SET status = 'skipped', failure_reason = COALESCE(failure_reason, $1)
       WHERE run_id = $2 AND status = 'pending'`,
      [reason, runId],
    );
    return res.rowCount ?? 0;
  }

  public async insertEvalTrialTurn(input: InsertEvalTrialTurnInput): Promise<EvalTrialTurn> {
    const turnId = input.turnId?.trim() || `ett-${crypto.randomUUID()}`;
    const res = await this.query(
      `INSERT INTO eval_trial_turns (
         turn_id, trial_id, turn_index, request_id, trace_id,
         tool_calls_json, tool_results_json, input_tokens, cached_tokens,
         output_tokens, thinking_tokens, cost_usd, latency_ms, model_armor_verdict
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::jsonb, $7::jsonb, $8, $9,
         $10, $11, $12, $13, $14
       )
       RETURNING *`,
      [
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
      ],
    );
    return mapEvalTrialTurnRow(res.rows[0]);
  }

  public async listEvalTrialTurns(trialId: string): Promise<EvalTrialTurn[]> {
    const res = await this.query(
      'SELECT * FROM eval_trial_turns WHERE trial_id = $1 ORDER BY turn_index ASC',
      [trialId],
    );
    return res.rows.map(mapEvalTrialTurnRow);
  }

  // SAML Assertion Replay Cache
  public async recordSamlAssertionReplay(
    assertionId: string,
    expiresAtIso: string,
  ): Promise<boolean> {
    const cleanId = assertionId.trim();
    if (!cleanId) return false;
    const nowIso = new Date().toISOString();
    const res = await this.query(
      `INSERT INTO saml_assertion_replays (assertion_id, expires_at, created_at)
       VALUES ($1, $2::timestamptz, $3::timestamptz)
       ON CONFLICT (assertion_id) DO UPDATE SET
         expires_at = EXCLUDED.expires_at,
         created_at = EXCLUDED.created_at
       WHERE saml_assertion_replays.expires_at <= $3::timestamptz
       RETURNING assertion_id`,
      [cleanId, expiresAtIso, nowIso],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async pruneExpiredSamlAssertionReplays(
    nowIso = new Date().toISOString(),
    limit = 5_000,
  ): Promise<number> {
    const safeLimit = clampRepoLimit(limit, 5_000, 50_000);
    const res = await this.query(
      `DELETE FROM saml_assertion_replays
       WHERE ctid IN (
         SELECT ctid FROM saml_assertion_replays WHERE expires_at <= $1::timestamptz LIMIT $2
       )`,
      [nowIso, safeLimit],
    );
    return res.rowCount ?? 0;
  }

  // Durable Revocation Outbox
  public async enqueueRevocationOutbox(
    input: EnqueueRevocationOutboxInput,
  ): Promise<RevocationOutboxEntry> {
    const id = input.id?.trim() || crypto.randomUUID();
    const kind = input.kind.trim();
    const targetId = input.targetId.trim();
    const nowIso = new Date().toISOString();
    const nextRetryAt = input.nextRetryAt ?? nowIso;
    const payloadJson =
      typeof input.payload === 'string'
        ? input.payload
        : JSON.stringify(input.payload ?? {});
    await this.query(
      `INSERT INTO revocation_outbox (
         id, kind, target_id, payload_json, attempts, last_error, next_retry_at, created_at
       ) VALUES ($1, $2, $3, $4, 0, $5, $6::timestamptz, $7::timestamptz)`,
      [id, kind, targetId, payloadJson, input.lastError ?? null, nextRetryAt, nowIso],
    );
    return {
      id,
      kind,
      targetId,
      payloadJson,
      attempts: 0,
      lastError: input.lastError ?? null,
      nextRetryAt: new Date(nextRetryAt).toISOString(),
      createdAt: nowIso,
    };
  }

  public async listDueRevocationOutbox(
    nowIso = new Date().toISOString(),
    limit = 100,
  ): Promise<RevocationOutboxEntry[]> {
    const safeLimit = clampRepoLimit(limit, 100, 1_000);
    const res = await this.query(
      `SELECT * FROM revocation_outbox
       WHERE next_retry_at <= $1::timestamptz
       ORDER BY next_retry_at ASC, created_at ASC
       LIMIT $2`,
      [nowIso, safeLimit],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      targetId: String(r.target_id),
      payloadJson: String(r.payload_json ?? '{}'),
      attempts: Math.max(0, Math.round(toNum(r.attempts, 0))),
      lastError: toNullStr(r.last_error),
      nextRetryAt: toIso(r.next_retry_at),
      createdAt: toIso(r.created_at),
    }));
  }

  public async markRevocationOutboxDone(id: string): Promise<boolean> {
    const res = await this.query('DELETE FROM revocation_outbox WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  public async markRevocationOutboxFailed(
    id: string,
    error: string,
    nextRetryAtIso: string,
  ): Promise<boolean> {
    const res = await this.query(
      `UPDATE revocation_outbox
       SET attempts = attempts + 1, last_error = $1, next_retry_at = $2::timestamptz
       WHERE id = $3`,
      [error.slice(0, 2_000), nextRetryAtIso, id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  private async pruneTableBatched(
    sql: string,
    params: unknown[],
    batchSize: number,
    maxBatches: number,
  ): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const res = await this.query(sql, [...params, batchSize]);
      const deleted = res.rowCount ?? 0;
      total += deleted;
      if (deleted < batchSize) break;
    }
    return total;
  }

  // Bounded TTL Pruning for Ephemeral Auth & Telemetry Tables
  public async pruneExpiredAuthAndTelemetry(
    params: PruneExpiredAuthAndTelemetryParams,
  ): Promise<PruneExpiredAuthAndTelemetryResult> {
    const batchSize = clampRepoLimit(params.batchSize, 5_000, 25_000);
    const maxBatches = clampRepoLimit(params.maxBatchesPerTable, 20, 200);
    return {
      samlAssertionReplays: await this.pruneTableBatched(
        'DELETE FROM saml_assertion_replays WHERE ctid IN (SELECT ctid FROM saml_assertion_replays WHERE expires_at <= $1::timestamptz LIMIT $2)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      partnerAssertionJtis: await this.pruneTableBatched(
        'DELETE FROM partner_assertion_jtis WHERE ctid IN (SELECT ctid FROM partner_assertion_jtis WHERE expires_at <= $1::timestamptz LIMIT $2)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      partnerSsoCodes: await this.pruneTableBatched(
        'DELETE FROM partner_sso_codes WHERE ctid IN (SELECT ctid FROM partner_sso_codes WHERE expires_at <= $1::timestamptz LIMIT $2)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      brokerEnrollments: await this.pruneTableBatched(
        'DELETE FROM broker_enrollments WHERE ctid IN (SELECT ctid FROM broker_enrollments WHERE expires_at <= $1::timestamptz LIMIT $2)',
        [params.nowIso],
        batchSize,
        maxBatches,
      ),
      inactiveIssuedKeys: params.inactiveKeyCutoffIso
        ? await this.pruneTableBatched(
            `DELETE FROM issued_keys WHERE ctid IN (
               SELECT ctid FROM issued_keys
               WHERE is_eval_runner = FALSE
                 AND ((revoked_at IS NOT NULL AND revoked_at < $1::timestamptz) OR expires_at < $2::timestamptz)
               LIMIT $3
             )`,
            [params.inactiveKeyCutoffIso, params.inactiveKeyCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      traceSpans: params.traceSpansCutoffIso
        ? await this.pruneTableBatched(
            `DELETE FROM trace_spans WHERE span_id IN (
               SELECT ts.span_id FROM trace_spans ts
               INNER JOIN finops_events fe ON fe.request_id = ts.request_id
               WHERE fe.event_ts < $1::timestamptz
               LIMIT $2
             )`,
            [params.traceSpansCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      finopsEvents: params.finopsCutoffIso
        ? await this.pruneTableBatched(
            'DELETE FROM finops_events WHERE ctid IN (SELECT ctid FROM finops_events WHERE event_ts < $1::timestamptz LIMIT $2)',
            [params.finopsCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      toolUsageEvents: params.toolUsageCutoffIso
        ? await this.pruneTableBatched(
            'DELETE FROM tool_usage_events WHERE ctid IN (SELECT ctid FROM tool_usage_events WHERE event_ts < $1::timestamptz LIMIT $2)',
            [params.toolUsageCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
      budgetAlerts: params.budgetAlertsCutoffIso
        ? await this.pruneTableBatched(
            'DELETE FROM budget_alerts WHERE ctid IN (SELECT ctid FROM budget_alerts WHERE event_ts < $1::timestamptz LIMIT $2)',
            [params.budgetAlertsCutoffIso],
            batchSize,
            maxBatches,
          )
        : 0,
    };
  }
}

export const CURRENT_SCHEMA_VERSION = PgControlPlaneRepository.CURRENT_SCHEMA_VERSION;
