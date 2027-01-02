import {
  normalizeToolCategory,
  computeCostBreakdown,
  getDefaultModelPricing,
  isValidBigQueryTableFqn,
  normalizeSecurityFindingCode,
  parseWifOrCloudIdentityPrincipal,
  resolveModelAlias,
  usdToMicroUsd,
  pickMostUsedSetting,
  type AttributionDimension,
  type BudgetDecision,
  type BudgetRunwayResponse,
  type BudgetRunwayRisk,
  type BudgetRunwayRow,
  type ClientTelemetryCoverage,
  type CohortRow,
  type CompareScopeScorecard,
  type CompareScopeSeries,
  type DeepDiveAttributionRow,
  type DeepDiveFilter,
  type DeepDiveGovernanceRequestEnvelope,
  type DeepDiveSessionRow,
  type DeepDiveWorkflowTrendPoint,
  type DowngradeTransitionRow,
  type EnforcementScope,
  type ErrorCodeParetoRow,
  type FinOpsEvent,
  type FinOpsStatusClass,
  type FinOpsWorkflowType,
  type GatewaySloSummary,
  type HourlyDemandPoint,
  type LanguageUsageRow,
  type LongContextOffenderRow,
  type McpQuadrantPoint,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelReliabilityRow,
  type ModelToolMatrixCell,
  type PortalCacheHitPoint,
  type PortalRepoSpendRow,
  type PortalRunningTotalSeries,
  type PortalTelemetryHealth,
  type PortalWorkflowSpendRow,
  type PromptLengthGranularBucket,
  type PromptLengths,
  type ScopeActionRow,
  type ScopeType,
  type SeatBreakevenBin,
  type SloDailyPoint,
  type SocAuditEvent,
  type SpendByModelDayModelRow,
  type SpendByModelDaySeries,
  type StickinessPoint,
  type SurfaceReliabilityRow,
  type TerminationReasonRow,
  type ThresholdBacktestResult,
  type ToolCategory,
  type ToolErrorCodeRow,
  type ToolEventKind,
  type ToolExecutionStatus,
  type ToolRetryLoopRow,
  type ToolSchemaBloatRow,
  type ToolTelemetrySource,
  type ToolUsageEvent,
  type User,
  type WeekHours,
  clientSurfaceSpellings,
  normalizeClientSurface,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import {
  ATTRIBUTION_KEY_SQL,
  ATTRIBUTION_PROJECT_LIMIT,
  ATTRIBUTION_REPO_LIMIT,
  ATTRIBUTION_WORKFLOW_LIMIT,
  COMPLETED_REQUEST_SQL,
  emptyAttribution,
  summarizeAttribution,
  type AttributionAndOutcomes,
  type AttributionFilter,
  type AttributionGroup,
  type DailySpendAggregateRow,
  type EfficiencySignalRow,
  type InferenceToolTokenSummary,
  type ModelSpendAggregateRow,
  type RawRunawayBurstRow,
  type RunawayBurstThresholdOptions,
  type ScopeAggregate,
  type ScopeSpendRollup,
  type ToolUsageQueryFilter,
  type UsageAnalyticsBucketRow,
  type UsageAnalyticsFilter,
} from '../db/repository.js';
import {
  findingsQuery,
  toFindingGroups,
  toOutcomeGroups,
  toSpendGroups,
  type FindingFilter,
  type FindingGroupRow,
  type OutcomeGroupRow,
  type OutcomeGrouping,
  type PromptLengthGroupRow,
  type PromptLengthTierId,
  type SeriesDialect,
  type SeriesFilter,
  type SeriesQuery,
  type SpendGroupKey,
  type SpendGroupRow,
  type WeekHourRow,
  APP_KEY_SQL,
} from '../db/seriesQueries.js';
import {
  ANSWERED_SQL,
  BASE_MODEL_SQL,
  readDaySpend,
  readModelEfforts,
  readScopeMonths,
  readSessionLengths,
  scopeMonthSql,
  sessionLengthSql,
  type DaySpendRow,
  type ModelEffortRow,
  type MonthStart,
  type ScopeMonthRow,
  type SessionLengthRow,
} from '../db/pathQueries.js';

const GCP_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const TOKEN_CACHE_TTL_MS = 45 * 60 * 1000; // 45 minutes
const METADATA_TIMEOUT_MS = 5_000;
const BQ_QUERY_TIMEOUT_MS = 25_000;
const BQ_CANCEL_TIMEOUT_MS = 5_000;
const BQ_MAX_POLL_ATTEMPTS = 12;
const BQ_MAX_RESULT_PAGES = 200;
export const BQ_DEFAULT_PAGE_SIZE = 10_000;
export const BQ_DEFAULT_MAX_ROWS = 100_000;
export const BQ_MAX_CONCURRENT_QUERIES = 8;
const BQ_SUMMARY_CACHE_TTL_MS = 45_000;
const BQ_SOC_FINDINGS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes (300s)
const BQ_BILLING_RECON_CACHE_TTL_MS = 5 * 60 * 1000;
const BQ_PERSONAL_USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const BQ_PERSONAL_HEALTH_CACHE_MAX_ENTRIES = 2_000;
const BQ_SHARED_PERSONAL_ROLLUP_CACHE_MAX_ENTRIES = 8;
export const BQ_CACHE_MAX_ENTRIES = 256;
/** Default per-query billing cap for usage/FinOps tables (250 GiB, safely above 24-month scans at 3,000 developers). */
export const DEFAULT_BQ_MAX_BYTES_BILLED_USAGE = 250 * 1024 ** 3;
/** Default per-query billing cap for Plane B prompt audit tables (100 GiB). */
export const DEFAULT_BQ_MAX_BYTES_BILLED_AUDIT = 100 * 1024 ** 3;

export interface GroupedSocFindingRecord {
  auditId: string;
  eventTs: string;
  servedModel: string;
  modelArmorVerdict: ModelArmorVerdict;
  isTest?: boolean;
  isEval?: boolean;
  testActorEmail?: string | null;
}

export interface GroupedSocFindingBucket {
  userEmail: string;
  buId: string;
  teamId: string;
  findingCode: string;
  totalCount: number;
  blockedCount?: number;
  maskedCount?: number;
  latestEventTs: string;
  hasBlocked: boolean;
  auditIds: string[];
  blockedAuditIds?: string[];
  records: GroupedSocFindingRecord[];
}

const EFFORT_COLUMN_RECHECK_MS = 10 * 60_000;

/**
 * Leaves out the checks an admin runs when adding a model. They are kept in the request log but
 * are not anyone's usage.
 */
const EXCLUDE_PROBES_ONLY_CLAUSES = [
  "NOT STARTS_WITH(LOWER(COALESCE(served_model, '')), '__agy_probe_')",
  "NOT STARTS_WITH(LOWER(COALESCE(requested_model, '')), '__agy_probe_')",
  "LOWER(COALESCE(client_surface, '')) <> 'ops-model-preflight'",
] as const;

const EXCLUDE_EVALUATION_RUNNER_CLAUSE =
  "LOWER(COALESCE(client_surface, '')) <> 'ops-eval-runner'";

const EXCLUDE_MODEL_CHECKS_CLAUSES = [
  "NOT STARTS_WITH(LOWER(COALESCE(served_model, '')), '__agy_probe_')",
  "NOT STARTS_WITH(LOWER(COALESCE(requested_model, '')), '__agy_probe_')",
  "LOWER(COALESCE(client_surface, '')) NOT IN ('ops-model-preflight', 'ops-eval-runner')",
] as const;

const BIGQUERY_SERIES: SeriesDialect = {
  placeholder: (index) => `@p${index}`,
  localTime: (part, timeZone, _sinceIso, addParam) => {
    const tz = addParam(normalizeIanaTimeZone(timeZone));
    if (part === 'day') return `FORMAT_DATE('%Y-%m-%d', DATE(event_ts, ${tz}))`;
    return part === 'hour'
      ? `EXTRACT(HOUR FROM event_ts AT TIME ZONE ${tz})`
      : `MOD(EXTRACT(DAYOFWEEK FROM event_ts AT TIME ZONE ${tz}) + 5, 7)`;
  },
  hoursSince: (startSeconds) => `DIV(UNIX_SECONDS(event_ts) - ${startSeconds}, 3600)`,
  excludeModelChecks: EXCLUDE_MODEL_CHECKS_CLAUSES.join(' AND '),
  // The gateway names the check that blocked a request.
  protectedRequest:
    "COALESCE(http_status, 200) = 400 AND STARTS_WITH(COALESCE(triggered_scope, ''), 'model_armor')",
  percentile: (column, pct) => `APPROX_QUANTILES(${column}, 100 IGNORE NULLS)[SAFE_OFFSET(${pct})]`,
  contains: (col, needle) => `STRPOS(${col}, ${needle}) > 0`,
};

export type ExtendedGatewaySloSummary = GatewaySloSummary & {
  /**
   * Prompts the gateway checked with Model Armor in this window, and how often the check itself
   * failed. Null when the source does not record it.
   */
  modelArmorChecksCount?: number | null;
  modelArmorFailuresCount?: number | null;
  availabilityPct: number;
  governanceBlocksCount: number;
  success2xxSharePct: number;
};

export interface MonthlyUsageRollupRow {
  month: string; // YYYY-MM
  date: string;  // YYYY-MM-01
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  totalUsd: number;
  requestCount: number;
  activeUsersCount: number;
  activeDaysCount: number;
  downgradedCount: number;
  blockedCount: number;
}

export interface UserDailyRollupDay {
  usageDate: string; // YYYY-MM-DD in requested timeZone
  requestCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  spendUsd: number;
  totalLatencyMs: number;
}

export interface UserDailyRollup {
  userId: string;
  /** Per-day totals summed across all models for this user. */
  byDate: Map<string, UserDailyRollupDay>;
  /** Compact per-(day, org, bu, team, requestedModel, servedModel) buckets, excluding probes and evals. */
  buckets: UsageAnalyticsBucketRow[];
}

export const EMPTY_PORTAL_TELEMETRY_HEALTH: Readonly<PortalTelemetryHealth> = Object.freeze({
  otlpActive: false,
  lastOtlpAt: null,
  lastClientVersion: null,
  lastClientSurface: null,
  lastRepoSlug: null,
});

/**
 * Rounds an ISO timestamp or Date down to UTC day start (`YYYY-MM-DDT00:00:00.000Z`)
 * so rolling personal-usage cache keys stay stable across millisecond changes within a day.
 */
export function roundIsoToUtcDayStart(isoOrDate: string | Date): string {
  const ms = typeof isoOrDate === 'string' ? Date.parse(isoOrDate) : isoOrDate.getTime();
  if (!Number.isFinite(ms)) {
    return typeof isoOrDate === 'string'
      ? isoOrDate
      : `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  }
  return `${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`;
}

function isQuarterHourUtcBoundary(iso: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:(?:00|15|30|45):00(?:\.000)?Z$/i.test(iso.trim());
}

export interface BigQueryToolAnalyticsRollup {
  coverage: {
    gatewayWireEvents: number;
    clientOtlpEvents: number;
    clientOtlpUsers: number;
    rawTotalEvents: number;
    unifiedTotalEvents: number;
    deduplicatedCount: number;
  };
  summary: {
    totalInvocations: number;
    previousPeriodInvocations: number;
    mcpInvocations: number;
    errorCount: number;
    deniedCount: number;
    canceledCount: number;
    toolResultEstTokens: number;
    dedupWireSchemaTokens: number;
    p50DurationMs: number | null;
    p95DurationMs: number | null;
    avgLlmCallsPerAgentTurn: number | null;
    totalAgentTurns: number;
    totalHookEvaluations: number;
    hookDeniedCount: number;
  };
  dailyTrend: Array<{
    date: string;
    totalInvocations: number;
    errorCount: number;
    filesystem: number;
    terminal: number;
    codeSearch: number;
    mcp: number;
    webBrowser: number;
    subagent: number;
    planning: number;
    other: number;
  }>;
  categoryMix: Array<{
    category: ToolCategory;
    invocations: number;
    errorCount: number;
    attributedUsd: number;
  }>;
  tools: Array<{
    toolName: string;
    category: ToolCategory;
    mcpServer: string | null;
    invocations: number;
    errorCount: number;
    deniedCount: number;
    canceledCount: number;
    p50DurationMs: number | null;
    p95DurationMs: number | null;
    avgResultEstTokens: number;
    attributedUsd: number;
    uniqueUsers: number;
    primarySource: ToolTelemetrySource;
  }>;
  mcpServers: Array<{
    mcpServer: string;
    toolCount: number;
    topTools: string[];
    invocations: number;
    errorCount: number;
    p95DurationMs: number | null;
    attributedUsd: number;
    resultEstTokens: number;
    uniqueUsers: number;
  }>;
  hookOutcomes: Array<{
    hookName: string;
    invocations: number;
    allowedCount: number;
    deniedCount: number;
    errorCount: number;
    avgDurationMs: number | null;
  }>;
  clientFleet: Array<{
    clientSurface: string;
    clientVersion: string;
    events: number;
    uniqueUsers: number;
    otlpEnabled: boolean;
  }>;
  byScope: Array<{
    scopeId: string;
    fallbackName: string;
    invocations: number;
    mcpInvocations: number;
    errorCount: number;
    attributedUsd: number;
    resultEstTokens: number;
    topTool: string | null;
    uniqueUsers: number;
  }>;
}

export interface BigQuerySeriesFilter extends SeriesFilter {
  provider?: string;
  allowedModelIds?: readonly string[];
  repoSlug?: string;
  projectTag?: string;
  workflowType?: string;
}

export interface ExtendedWeekHourRow extends WeekHourRow {
  costUsd: number;
  totalTokens: number;
  p95LatencyMs: number | null;
}

export interface BigQueryDeepDiveFilter extends DeepDiveFilter {
  allowedModelIds?: readonly string[];
}

export interface BigQueryDailyHeatmapRow {
  date: string;
  tokens: number;
  costUsd: number;
  requests: number;
  activeTimeMs: number;
}

export interface BigQueryHomeSummaryAggregates {
  dailyModelBuckets: UsageAnalyticsBucketRow[];
  childSpend: Array<{ period: 'current' | 'previous'; childId: string; usd: number }>;
  dailyActiveUsers: Map<string, number>;
  dailyActiveUserIds: Map<string, Set<string>>;
  userSummary: Array<{
    userId: string;
    monthSpendUsd: number;
    hadMonthEvent: boolean;
    had7dEvent: boolean;
  }>;
}

export interface BigQueryDeepDiveSessionsResult {
  summary: {
    totalSessions: number;
    totalTurns: number;
    totalSpendUsd: number;
    totalTokens: number;
    avgCostPerSessionUsd: number;
    avgTurnsPerSession: number;
    medianCostPerSessionUsd: number | null;
    p95CostPerSessionUsd: number | null;
    unattributedRequestsCount: number;
  };
  items: DeepDiveSessionRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface BigQueryDeepDiveAttributionResult {
  dimension: AttributionDimension;
  coverage: {
    totalRequests: number;
    totalSpendUsd: number;
    repoTaggedRequests: number;
    repoTaggedSpendUsd: number;
    repoCoveragePct: number;
    projectTaggedRequests: number;
    projectTaggedSpendUsd: number;
    projectCoveragePct: number;
    workflowTaggedRequests: number;
    workflowTaggedSpendUsd: number;
    workflowCoveragePct: number;
  };
  byRepo: DeepDiveAttributionRow[];
  byProject: DeepDiveAttributionRow[];
  byWorkflow: DeepDiveAttributionRow[];
  workflowTrend: DeepDiveWorkflowTrendPoint[];
  items: DeepDiveAttributionRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface BigQueryGovernanceUserSpendRow {
  userId: string;
  userEmail: string;
  buId: string;
  teamId: string;
  totalUsd: number;
  maxDailyUsd: number;
  requestCount: number;
  maxInputTokens: number;
  maxRequestUsd: number;
}

export interface BigQueryDeepDiveGovernanceResult {
  summary: {
    totalRequests: number;
    allowCount: number;
    downgradeCount: number;
    blockCount: number;
    errorCount: number;
    downgradeRatePct: number;
    blockRatePct: number;
    estimatedDowngradeSavingsUsd: number;
    longContextRequests: number;
    longContextSurchargeUsd: number;
    requestEnvelope?: DeepDiveGovernanceRequestEnvelope;
  };
  downgradeTransitions: DowngradeTransitionRow[];
  scopeActions: ScopeActionRow[];
  errorCodePareto: ErrorCodeParetoRow[];
  longContextOffenders: LongContextOffenderRow[];
  longContextTiers: PromptLengthGranularBucket[];
  userSpendDistribution: BigQueryGovernanceUserSpendRow[];
  thresholdBacktest: ThresholdBacktestResult | null;
}

export interface BigQueryDeepDiveReliabilityResult {
  sloTargetPct: number;
  summary: {
    totalRequests: number;
    successCount: number;
    error4xxCount: number;
    error5xxCount: number;
    availabilityPct: number;
    errorRatePct: number;
    errorBudgetRemainingPct: number;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    p99LatencyMs: number | null;
    p50TtftMs: number | null;
    p95TtftMs: number | null;
    avgBudgetCheckMs: number | null;
    p95BudgetCheckMs: number | null;
    avgModelArmorMs: number | null;
    p95ModelArmorMs: number | null;
  };
  sloDaily: SloDailyPoint[];
  byModel: ModelReliabilityRow[];
  bySurface: SurfaceReliabilityRow[];
  errorCodes: ErrorCodeParetoRow[];
}

export interface BigQueryDeepDiveCohortsResult {
  granularity: 'week' | 'month';
  seatBenchmarkUsd: number;
  summary: {
    provisionedUsers: number;
    activeUsers: number;
    avgDau: number;
    avgWau: number;
    mau: number;
    stickinessPct: number;
    usersBelowSeatBreakeven: number;
    usersAboveSeatBreakeven: number;
    paygVsSeatSavingsUsd: number;
    medianRetentionPeriod1Pct: number | null;
  };
  cohorts: CohortRow[];
  stickiness: StickinessPoint[];
  seatBreakevenBins: SeatBreakevenBin[];
}

export interface BigQueryGatewaySloScopeOptions {
  windowHours?: number;
  orgId?: string;
  buId?: string;
  teamId?: string;
  userId?: string;
}

export interface BigQueryGovernanceBacktestOptions {
  dailyCapUsd?: number | null;
  monthlyCapUsd?: number | null;
  maxInputTokens?: number | null;
  maxCostPerRequestUsd?: number | null;
  alertPct?: number | null;
  downgradePct?: number | null;
  hardStopPct?: number | null;
}

export interface BigQueryRunwayScopeRollup {
  scopeType: ScopeType;
  scopeId: string;
  parentId: string | null;
  userEmail?: string | null;
  mtdSpendUsd: number;
  trailing7dSpendUsd: number;
  activeDays: number;
  activeUsersCount: number;
  requestCount: number;
}

export interface BigQueryDeepDiveRunwayResult {
  billingMonth: string;
  daysElapsed: number;
  daysRemaining: number;
  daysInMonth: number;
  targetScopeType: ScopeType;
  summary: BudgetRunwayResponse['summary'];
  byBu: BigQueryRunwayScopeRollup[];
  byTeam: BigQueryRunwayScopeRollup[];
  topUsers: BigQueryRunwayScopeRollup[];
  items: BudgetRunwayRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface BigQueryDeepDiveCompareResult {
  days: string[];
  scorecards: CompareScopeScorecard[];
  series: CompareScopeSeries[];
}

export interface BigQueryToolDeepDiveResult {
  coverage: ClientTelemetryCoverage;
  mcpQuadrant: McpQuadrantPoint[];
  toolErrorCodes: ToolErrorCodeRow[];
  retryLoops: ToolRetryLoopRow[];
  schemaBloat: ToolSchemaBloatRow[];
  languageUsage: LanguageUsageRow[];
  terminationReasons: TerminationReasonRow[];
  modelToolMatrix: ModelToolMatrixCell[];
}

export interface BigQueryPersonalDeepDiveResult {
  dailySeries: Array<{
    day: string;
    dailyUsd: number;
    cumulativeUsd: number;
    requests: number;
    cacheHitPct: number;
  }>;
  runningTotal: PortalRunningTotalSeries;
  cacheHitSeries: PortalCacheHitPoint[];
  byRepo: PortalRepoSpendRow[];
  byWorkflow: PortalWorkflowSpendRow[];
  telemetryHealth: PortalTelemetryHealth;
}

const PROVIDER_MODEL_REGEX: Record<string, string> = {
  google: '^(gemini|google/|vertex_ai/gemini|model_placeholder_)',
  anthropic: '(claude|anthropic/|^(opus|sonnet|haiku|fable)-)',
  openai: '(^openai/|gpt|^(o1|o3|o4)([-._]|$))',
  azure_openai: '(^azure|azure_openai)',
  xai: '(grok|^xai/)',
  meta: '(llama|^meta/)',
  mistral: '(mistral|codestral|mixtral)',
  deepseek: 'deepseek',
  qwen: 'qwen',
  zai: '(^zai|glm)',
  moonshot: '(moonshot|kimi)',
  minimax: 'minimax',
  aws_bedrock: '(bedrock|^aws/)',
  groq: '^groq/',
  together: '^together',
  openrouter: '^openrouter/',
  ai21: '(ai21|jamba)',
  writer: '(writer|palmyra)',
};

const WORKFLOW_TYPE_LABELS: Record<string, string> = {
  interactive_ide: 'Interactive IDE',
  ci_agent: 'CI Agent',
  background_subagent: 'Background Subagent',
  api: 'API',
  unattributed: 'Unattributed',
};

const BQ_SPEND_GROUP_COLUMNS: Record<Exclude<SpendGroupKey, 'day'>, string> = {
  bu: 'bu_id',
  team: 'team_id',
  user: 'user_id',
  model: 'served_model',
  app: 'client_surface',
};

const BQ_OUTCOMES = ['answered', 'cheaper', 'stopped', 'protected', 'failed', 'other'] as const;

export interface PartitionPrunedToolCteOptions {
  hasSince?: boolean;
  hasUntil?: boolean;
  hasFrom?: boolean;
  hasTo?: boolean;
  extraInnerClauses?: readonly string[];
  cteName?: string;
}

/**
 * Builds the inner partition-pruned, deduplicated SQL subquery over `tool_usage_events`.
 * Prunes `event_ts` partitions inside the CTE BEFORE deduplicating by
 * `CONCAT(org_id, ':', user_id, ':', SPLIT(COALESCE(NULLIF(tool_call_id, ''), event_id), '__thought__')[SAFE_OFFSET(0)])`
 * and projects all unified columns including the 10 newly exposed OTLP/attribution columns.
 */
export function buildPartitionPrunedToolSubquery(
  tableFqn: string,
  options: PartitionPrunedToolCteOptions = {},
): string {
  const innerClauses: string[] = [];
  if (options.hasSince !== false) {
    innerClauses.push('event_ts >= TIMESTAMP_SUB(TIMESTAMP(@sinceTs), INTERVAL 5 MINUTE)');
  }
  if (options.hasUntil) {
    innerClauses.push('event_ts <= TIMESTAMP(@untilTs)');
  }
  if (options.hasFrom) {
    innerClauses.push('event_ts >= TIMESTAMP_SUB(TIMESTAMP(@fromTs), INTERVAL 5 MINUTE)');
  }
  if (options.hasTo) {
    innerClauses.push('event_ts <= TIMESTAMP(@toTs)');
  }
  if (options.extraInnerClauses && options.extraInnerClauses.length > 0) {
    innerClauses.push(...options.extraInnerClauses);
  }
  const innerWhere = innerClauses.length > 0 ? `WHERE ${innerClauses.join('\n          AND ')}` : '';
  return `
      -- partition-pruned v_tool_usage_unified CTE
      SELECT
        CONCAT(org_id, ':', user_id, ':', SPLIT(COALESCE(NULLIF(tool_call_id, ''), event_id), '__thought__')[SAFE_OFFSET(0)]) AS dedup_key,
        MIN(event_ts) AS event_ts,
        ANY_VALUE(org_id) AS org_id,
        ANY_VALUE(bu_id) AS bu_id,
        ANY_VALUE(team_id) AS team_id,
        ANY_VALUE(user_id) AS user_id,
        ANY_VALUE(user_email) AS user_email,
        ANY_VALUE(event_kind) AS event_kind,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', tool_name, NULL)),
          ANY_VALUE(tool_name)
        ) AS tool_name,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', tool_category, NULL)),
          ANY_VALUE(tool_category)
        ) AS tool_category,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', mcp_server, NULL)),
          ANY_VALUE(mcp_server)
        ) AS mcp_server,
        IF(LOGICAL_OR(telemetry_source = 'client_otlp'), 'client_otlp', 'gateway_wire') AS primary_source,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', status, NULL)),
          MAX(IF(status IN ('ERROR', 'DENIED', 'CANCELED'), status, NULL)),
          MAX(IF(status = 'DONE', status, NULL)),
          ANY_VALUE(status)
        ) AS status,
        MAX(IF(telemetry_source = 'client_otlp', duration_ms, NULL)) AS duration_ms,
        MAX(arg_bytes) AS arg_bytes,
        MAX(result_bytes) AS result_bytes,
        MAX(result_est_tokens) AS result_est_tokens,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(declared_tool_count, 0), NULL)),
          MAX(declared_tool_count)
        ) AS declared_tool_count,
        MAX(tool_schema_est_tokens) AS tool_schema_est_tokens,
        MAX(attributed_usd) AS attributed_usd,
        COALESCE(MAX(served_model), ANY_VALUE(served_model)) AS served_model,
        COALESCE(MAX(client_surface), 'antigravity') AS client_surface,
        MAX(client_version) AS client_version,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(auth_method, ''), NULL)),
          MAX(NULLIF(auth_method, ''))
        ) AS auth_method,
        MAX(trace_id) AS trace_id,
        MAX(conversation_id) AS conversation_id,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(trajectory_id, ''), NULL)),
          MAX(NULLIF(trajectory_id, ''))
        ) AS trajectory_id,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(execution_id, ''), NULL)),
          MAX(NULLIF(execution_id, ''))
        ) AS execution_id,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(step_type, ''), NULL)),
          MAX(NULLIF(step_type, ''))
        ) AS step_type,
        MAX(generator_invocations) AS generator_invocations,
        MAX(error_code) AS error_code,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(programming_language, ''), NULL)),
          MAX(NULLIF(programming_language, ''))
        ) AS programming_language,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(termination_reason, ''), NULL)),
          MAX(NULLIF(termination_reason, ''))
        ) AS termination_reason,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(repo_slug, ''), NULL)),
          MAX(NULLIF(repo_slug, ''))
        ) AS repo_slug,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(project_tag, ''), NULL)),
          MAX(NULLIF(project_tag, ''))
        ) AS project_tag,
        COALESCE(
          MAX(IF(telemetry_source = 'client_otlp', NULLIF(workflow_type, ''), NULL)),
          MAX(NULLIF(workflow_type, ''))
        ) AS workflow_type
      FROM \`${tableFqn}\`
      ${innerWhere}
      GROUP BY 1
  `;
}

/**
 * Wraps the partition-pruned deduplicated `tool_usage_events` subquery as a reusable BigQuery CTE.
 */
export function buildPartitionPrunedToolCte(
  tableFqn: string,
  options: PartitionPrunedToolCteOptions = {},
): string {
  const cteName = options.cteName ?? 'unified_tools';
  return `WITH ${cteName} AS (${buildPartitionPrunedToolSubquery(tableFqn, options)})`;
}

export function normalizeIanaTimeZone(raw?: string | null): string {
  const candidate = (raw ?? '').trim();
  if (!candidate || candidate.toUpperCase() === 'UTC') return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date(0));
    return candidate;
  } catch {
    return 'UTC';
  }
}

export type FetchImpl = typeof fetch;

export type BqQueryKind = 'usage' | 'audit';

export interface BqQueryOptions {
  kind?: BqQueryKind;
  surface?: string;
  maximumBytesBilled?: number;
  maxRows?: number;
  maxResults?: number;
}

export interface SocAuditLookupOptions {
  /** ISO date or timestamp of the target record; constrains BigQuery scan to a narrow UTC day window. */
  eventTs?: string;
  /** Optional business unit cluster hint (`bu_id`). */
  buId?: string;
  /** Optional user email cluster hint (`user_email`). */
  userEmail?: string;
  /** When false, omits `redacted_prompt_json` and `redacted_response_text` from SQL. Defaults to true. */
  includeText?: boolean;
}

export interface BigQueryTelemetryOptions {
  fetchImpl?: FetchImpl;
  tokenFetcher?: () => Promise<string>;
  now?: () => number;
  maxBytesBilledUsage?: number;
  maxBytesBilledAudit?: number;
  maxConcurrentQueries?: number;
  defaultMaxRows?: number;
}

function normalizePositiveBytes(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function resolveMaxBytesBilled(envValue: string | undefined, fallback: number): number {
  const raw = (envValue ?? '').trim();
  if (!raw) return fallback;
  return normalizePositiveBytes(Number(raw)) ?? fallback;
}

/** Sanitizes a BigQuery job label value to lowercase `[a-z0-9_-]`, capped at 63 characters. */
export function sanitizeBqLabelValue(raw: string, fallback = 'unknown'): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 63);
  return normalized || fallback;
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError' || /\btimed?\s*out\b/i.test(err.message);
}

/**
 * Returns the UTC day partition bounds `[eventDayStart, eventDayEnd)` for an ISO date or timestamp.
 * When `midnightMarginMs` is positive, expands past midnight only if `iso` falls within that margin
 * of a UTC day boundary (useful for cross-table trace correlation).
 */
function buildUtcDayBounds(
  iso: string | undefined,
  midnightMarginMs = 0,
): { fromIso: string; toIso: string } | null {
  const trimmed = (iso ?? '').trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const dayStartMs = Date.parse(`${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(dayStartMs)) return null;
  const dayEndMs = dayStartMs + 86_400_000;
  const fromMs =
    midnightMarginMs > 0 && ms - dayStartMs < midnightMarginMs
      ? Math.min(dayStartMs, ms - midnightMarginMs)
      : dayStartMs;
  const toMs =
    midnightMarginMs > 0 && dayEndMs - ms < midnightMarginMs
      ? Math.max(dayEndMs, ms + midnightMarginMs)
      : dayEndMs;
  return {
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
  };
}

interface BqQueryParameter {
  name: string;
  parameterType: { type: 'STRING' | 'INT64' | 'FLOAT64' | 'TIMESTAMP' | 'DATE' };
  parameterValue: { value: string };
}

interface BqQueryResponse {
  jobComplete?: boolean;
  jobReference?: { projectId?: string; jobId?: string; location?: string };
  pageToken?: string;
  schema?: { fields?: Array<{ name?: string; type?: string }> };
  rows?: Array<{ f?: Array<{ v?: unknown }> }>;
  totalRows?: string;
  errors?: Array<{ message?: string; reason?: string }>;
  error?: { message?: string; code?: number };
}

function inferModelProvider(modelId: string): ModelProvider {
  const known = getDefaultModelPricing(modelId);
  if (known) return known.provider;
  const lower = modelId.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('llama') || lower.startsWith('meta/')) return 'meta';
  if (lower.includes('mistral') || lower.includes('codestral') || lower.includes('mixtral')) return 'mistral';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen')) return 'qwen';
  return 'google';
}

function resolveModelMeta(
  rawModelId: string,
  catalogById?: Map<string, ModelCatalogEntry>,
): {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  entry?: ModelCatalogEntry;
} {
  const resolved = resolveModelAlias(rawModelId);
  const entry = catalogById?.get(resolved) ?? getDefaultModelPricing(resolved);
  return {
    modelId: resolved,
    displayName: entry?.displayName ?? resolved,
    provider: entry?.provider ?? inferModelProvider(resolved),
    entry,
  };
}

function round6(n: number): number {
  return Number((Number.isFinite(n) ? n : 0).toFixed(6));
}

function round4(n: number): number {
  return Number((Number.isFinite(n) ? n : 0).toFixed(4));
}

function round2(n: number): number {
  return Number((Number.isFinite(n) ? n : 0).toFixed(2));
}

function round1(n: number): number {
  return Number((Number.isFinite(n) ? n : 0).toFixed(1));
}

function computeNumericMedian(values: readonly number[]): number | null {
  const valid = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

function addProviderWhereClause(
  clauses: string[],
  provider: string | undefined,
  allowedModelIds: readonly string[] | undefined,
  addParam: (value: string, type?: 'text' | 'timestamp') => string,
  columnExpr = 'served_model',
): void {
  if (allowedModelIds !== undefined) {
    const cleaned = allowedModelIds.map((m) => m.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      clauses.push('1 = 0');
    } else {
      clauses.push(
        `COALESCE(${columnExpr}, '') IN UNNEST(SPLIT(${addParam(cleaned.join(','))}, ','))`,
      );
    }
    return;
  }
  const normalized = (provider ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'all') return;
  const regex = PROVIDER_MODEL_REGEX[normalized];
  if (regex) {
    clauses.push(`REGEXP_CONTAINS(LOWER(COALESCE(${columnExpr}, '')), ${addParam(regex)})`);
  } else {
    clauses.push(`STRPOS(LOWER(COALESCE(${columnExpr}, '')), ${addParam(normalized)}) > 0`);
  }
}

function addNamedProviderWhereClause(
  clauses: string[],
  params: BqQueryParameter[],
  provider: string | undefined,
  allowedModelIds: readonly string[] | undefined,
  columnExpr = 'served_model',
): void {
  if (allowedModelIds !== undefined) {
    const cleaned = allowedModelIds.map((m) => m.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      clauses.push('1 = 0');
    } else {
      clauses.push(`COALESCE(${columnExpr}, '') IN UNNEST(SPLIT(@allowedModelIdsCsv, ','))`);
      params.push({
        name: 'allowedModelIdsCsv',
        parameterType: { type: 'STRING' },
        parameterValue: { value: cleaned.join(',') },
      });
    }
    return;
  }
  const normalized = (provider ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'all') return;
  const regex = PROVIDER_MODEL_REGEX[normalized];
  if (regex) {
    clauses.push(`REGEXP_CONTAINS(LOWER(COALESCE(${columnExpr}, '')), @providerPattern)`);
    params.push({
      name: 'providerPattern',
      parameterType: { type: 'STRING' },
      parameterValue: { value: regex },
    });
  } else {
    clauses.push(`STRPOS(LOWER(COALESCE(${columnExpr}, '')), @providerPattern) > 0`);
    params.push({
      name: 'providerPattern',
      parameterType: { type: 'STRING' },
      parameterValue: { value: normalized },
    });
  }
}

/**
 * Builds a sequential `@p1..@pN` BigQuery series query whose parameter placeholders appear
 * strictly in declaration order, matching `queryParameters` 1-to-1.
 */
function buildBqSeriesQuery(
  write: (addParam: (value: string, type?: 'text' | 'timestamp') => string) => string,
): SeriesQuery {
  const collected: Array<{ value: string; type: 'text' | 'timestamp' }> = [];
  const draft = write((value, type = 'text') => {
    collected.push({ value, type });
    return `{{${collected.length - 1}}}`;
  });
  const params: Array<{ value: string; type: 'text' | 'timestamp' }> = [];
  const sql = draft.replace(/\{\{(\d+)\}\}/g, (_, at: string) => {
    const param = collected[Number(at)];
    params.push(param);
    return `@p${params.length}`;
  });
  return { sql, params };
}

function bqSeriesUsageClauses(
  filter: BigQuerySeriesFilter,
  addParam: (value: string, type?: 'text' | 'timestamp') => string,
): string {
  const clauses = [`event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`];
  if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
  clauses.push(...EXCLUDE_MODEL_CHECKS_CLAUSES);
  if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
  if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
  if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
  if (filter.userId) clauses.push(`user_id = ${addParam(filter.userId)}`);
  if (filter.userIds) {
    clauses.push(
      filter.userIds.length > 0
        ? `user_id IN (${filter.userIds.map((id) => addParam(id)).join(', ')})`
        : '1 = 0',
    );
  }
  if (filter.modelId) {
    clauses.push(`(served_model = ${addParam(filter.modelId)} OR requested_model = ${addParam(filter.modelId)})`);
  }
  if (filter.clientSurface) {
    clauses.push(
      `${APP_KEY_SQL} IN UNNEST(SPLIT(${addParam(clientSurfaceSpellings(filter.clientSurface).join(','))}, ','))`,
    );
  }
  if (filter.repoSlug) {
    clauses.push(`COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed') = ${addParam(filter.repoSlug)}`);
  }
  if (filter.projectTag) {
    clauses.push(`COALESCE(NULLIF(TRIM(project_tag), ''), 'unattributed') = ${addParam(filter.projectTag)}`);
  }
  if (filter.workflowType) {
    clauses.push(
      `COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'interactive_ide') = ${addParam(filter.workflowType.toLowerCase())}`,
    );
  }
  addProviderWhereClause(clauses, filter.provider, filter.allowedModelIds, addParam);
  return clauses.join('\n           AND ');
}

function isBucketPastPriceStep(
  bucketId: 'le_100k' | '100k_200k' | '200k_272k' | 'gt_272k',
  threshold: number,
): boolean {
  if (threshold <= 0) return false;
  if (bucketId === 'le_100k') return false;
  if (bucketId === '100k_200k') return threshold <= 100_000;
  if (bucketId === '200k_272k') return threshold <= 200_000;
  return threshold <= 272_000;
}

function computeLongContextSurchargeUsd(
  costUsd: number,
  pricing: Pick<ModelCatalogEntry, 'longContextThreshold' | 'longContextMultiplier'> | undefined,
  bucketId: 'le_100k' | '100k_200k' | '200k_272k' | 'gt_272k',
): number {
  if (!pricing || pricing.longContextMultiplier <= 1 || !isBucketPastPriceStep(bucketId, pricing.longContextThreshold)) {
    return 0;
  }
  const fraction = (pricing.longContextMultiplier - 1) / pricing.longContextMultiplier;
  return Math.max(0, costUsd * fraction);
}

function parseBqTimestamp(raw: unknown): string {
  if (raw === null || raw === undefined) return new Date().toISOString();
  const str = String(raw).trim();
  if (!str) return new Date().toISOString();
  // BigQuery REST v2 returns numeric epoch seconds (e.g. "1734100000.123456") for raw TIMESTAMP columns
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const ms = Math.round(Number(str) * 1000);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return str;
}

function toNum(raw: unknown, fallback = 0): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function toStr(raw: unknown, fallback = ''): string {
  if (raw === null || raw === undefined) return fallback;
  return String(raw);
}

function toNullStr(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s : null;
}

function toOptNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function toBool(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  return String(raw ?? '').trim().toLowerCase() === 'true';
}

function parseStoredSocFindings(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) {
    const cleaned = raw.map((v) => String(v).trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  try {
    const parsed = JSON.parse(str);
    if (Array.isArray(parsed)) {
      const cleaned = parsed.map((v) => String(v).trim()).filter(Boolean);
      return cleaned.length > 0 ? cleaned : null;
    }
  } catch {
    const parts = str
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts;
  }
  return null;
}

function inferSocFindings(
  verdict: ModelArmorVerdict,
  redactedPromptJson: string,
  redactedResponseText: string,
): string[] {
  if (verdict === 'PASS') return [];
  const combined = `${redactedPromptJson} ${redactedResponseText}`;
  const findings = new Set<string>();
  if (/SSN_REDACTED|US_SOCIAL_SECURITY_NUMBER/i.test(combined)) findings.add('US_SSN');
  if (/CREDIT_CARD_REDACTED|CREDIT_CARD_NUMBER/i.test(combined)) findings.add('CREDIT_CARD');
  if (/API_KEY_REDACTED|GCP_API_KEY|AUTH_TOKEN/i.test(combined)) findings.add('API_KEY_SECRET');
  if (/EMAIL_REDACTED|EMAIL_ADDRESS/i.test(combined)) findings.add('EMAIL_ADDRESS');
  if (/PHONE_REDACTED|PHONE_NUMBER/i.test(combined)) findings.add('PHONE_NUMBER');
  if (findings.size === 0) {
    findings.add(verdict === 'BLOCKED' ? 'MODEL_ARMOR_POLICY' : 'MODEL_ARMOR_SDP');
  }
  return Array.from(findings);
}

function parseBqRows(
  response: BqQueryResponse,
  fallbackFields?: Array<{ name?: string; type?: string }>,
): Array<Record<string, unknown>> {
  const fields =
    response.schema?.fields && response.schema.fields.length > 0
      ? response.schema.fields
      : (fallbackFields ?? []);
  const rawRows = response.rows ?? [];
  if (fields.length === 0 || rawRows.length === 0) {
    return [];
  }
  return rawRows.map((row) => {
    const cells = row.f ?? [];
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i += 1) {
      const name = fields[i]?.name;
      if (name) {
        obj[name] = cells[i]?.v ?? null;
      }
    }
    return obj;
  });
}

/**
 * Bounded LRU cache (Map insertion-order LRU) with optional TTL eviction.
 * Prevents unbounded heap growth on multi-tenant / high-cardinality filter queries.
 */
export class BoundedTtlLruCache<V extends { expiresAtMs: number }> {
  private readonly store = new Map<string, V>();

  constructor(private readonly maxEntries = BQ_CACHE_MAX_ENTRIES) {}

  public get size(): number {
    return this.store.size;
  }

  public has(key: string): boolean {
    return this.store.has(key);
  }

  public get(key: string): V | undefined {
    const val = this.store.get(key);
    if (val === undefined) return undefined;
    // Refresh recency
    this.store.delete(key);
    this.store.set(key, val);
    return val;
  }

  public set(key: string, value: V): this {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const nowMs = Date.now();
      for (const [k, entry] of this.store) {
        if (entry.expiresAtMs <= nowMs) {
          this.store.delete(k);
        }
        if (this.store.size < this.maxEntries) break;
      }
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, value);
    return this;
  }

  public delete(key: string): boolean {
    return this.store.delete(key);
  }

  public clear(): void {
    this.store.clear();
  }

  public [Symbol.iterator](): IterableIterator<[string, V]> {
    return this.store.entries();
  }
}

/**
 * Lightweight, zero-dependency BigQuery REST API v2 telemetry reader.
 * Queries live Plane A (`ag_finops.inference_usage_events`), Plane B CMEK
 * (`ag_audit_prompts.prompt_audit_events`), and optional Cloud Billing export tables
 * using cached GCE Metadata Server OAuth2 tokens and strictly parameterized SQL.
 */
export class BigQueryTelemetryService {
  private readonly fetchImpl: FetchImpl;
  private readonly tokenFetcher?: () => Promise<string>;
  private readonly now: () => number;
  private readonly maxBytesBilledUsageOverride?: number;
  private readonly maxBytesBilledAuditOverride?: number;
  private readonly maxConcurrentQueries: number;
  private readonly defaultMaxRows: number;
  private activeQueryCount = 0;
  private readonly queryWaitQueue: Array<() => void> = [];
  private readonly finopsTable: string;
  private readonly toolUsageTable: string;
  private readonly toolUsageUnifiedView: string;
  private readonly socTable: string;
  private readonly defaultBillingTable: string;
  private readonly defaultVertexDirectTable: string;
  private readonly defaultVertexAuditTable: string;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private inflightToken: Promise<string> | null = null;
  private readonly scopeSummaryCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: ScopeSpendRollup;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly scopeSummaryInflight = new Map<string, Promise<ScopeSpendRollup>>();
  private readonly dailySeriesCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: DailySpendAggregateRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly dailySeriesInflight = new Map<string, Promise<DailySpendAggregateRow[]>>();
  private readonly efficiencySignalCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: EfficiencySignalRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly runawayBurstCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: RawRunawayBurstRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly toolUsageCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: ToolUsageEvent[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly toolRollupCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryToolAnalyticsRollup;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly toolRollupInflight = new Map<string, Promise<BigQueryToolAnalyticsRollup>>();
  private readonly homeSummaryCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryHomeSummaryAggregates;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly homeSummaryInflight = new Map<string, Promise<BigQueryHomeSummaryAggregates>>();
  private readonly dailyHeatmapCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDailyHeatmapRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly dailyHeatmapInflight = new Map<string, Promise<BigQueryDailyHeatmapRow[]>>();
  private readonly gatewaySloCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: ExtendedGatewaySloSummary;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly gatewaySloInflight = new Map<string, Promise<ExtendedGatewaySloSummary>>();
  private readonly promptLengthGroupsCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: PromptLengthGroupRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly promptLengthGroupsInflight = new Map<string, Promise<PromptLengthGroupRow[]>>();
  private readonly promptLengthsCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: PromptLengths;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly promptLengthsInflight = new Map<string, Promise<PromptLengths>>();
  private readonly spendByModelDayCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: SpendByModelDaySeries;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly spendByModelDayInflight = new Map<string, Promise<SpendByModelDaySeries>>();
  private readonly deepDiveSessionsCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveSessionsResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveSessionsInflight = new Map<string, Promise<BigQueryDeepDiveSessionsResult>>();
  private readonly deepDiveAttributionCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveAttributionResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveAttributionInflight = new Map<string, Promise<BigQueryDeepDiveAttributionResult>>();
  private readonly deepDiveGovernanceCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveGovernanceResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveGovernanceInflight = new Map<string, Promise<BigQueryDeepDiveGovernanceResult>>();
  private readonly pathCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: Array<Record<string, unknown>>;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly pathInflight = new Map<string, Promise<Array<Record<string, unknown>>>>();
  private readonly deepDiveReliabilityCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveReliabilityResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveReliabilityInflight = new Map<string, Promise<BigQueryDeepDiveReliabilityResult>>();
  private readonly deepDiveCohortsCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveCohortsResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveCohortsInflight = new Map<string, Promise<BigQueryDeepDiveCohortsResult>>();
  private readonly deepDiveRunwayCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveRunwayResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveRunwayInflight = new Map<string, Promise<BigQueryDeepDiveRunwayResult>>();
  private readonly deepDiveCompareCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryDeepDiveCompareResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly deepDiveCompareInflight = new Map<string, Promise<BigQueryDeepDiveCompareResult>>();
  private readonly toolDeepDiveCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryToolDeepDiveResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly toolDeepDiveInflight = new Map<string, Promise<BigQueryToolDeepDiveResult>>();
  private readonly personalDeepDiveCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: BigQueryPersonalDeepDiveResult;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly personalDeepDiveInflight = new Map<string, Promise<BigQueryPersonalDeepDiveResult>>();
  private readonly personalTelemetryHealthCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: PortalTelemetryHealth;
  }>(BQ_PERSONAL_HEALTH_CACHE_MAX_ENTRIES);
  private readonly personalTelemetryHealthInflight = new Map<string, Promise<PortalTelemetryHealth>>();
  private readonly sharedPersonalRollupCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: Map<string, UserDailyRollup>;
  }>(BQ_SHARED_PERSONAL_ROLLUP_CACHE_MAX_ENTRIES);
  private readonly sharedPersonalRollupInflight = new Map<
    string,
    Promise<Map<string, UserDailyRollup>>
  >();
  private readonly monthlyRollupCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: MonthlyUsageRollupRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly monthlyRollupInflight = new Map<string, Promise<MonthlyUsageRollupRow[]>>();
  private _cacheEpoch = 0;
  private readonly attributionOutcomesCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: AttributionAndOutcomes;
  }>(BQ_CACHE_MAX_ENTRIES);
  private effortMissingUntilMs = 0;
  private socTestColumnsMissingUntilMs = 0;
  private readonly seriesCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: Promise<Array<Record<string, unknown>>>;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly socFindingsCache = new BoundedTtlLruCache<{
    cachedAtMs: number;
    expiresAtMs: number;
    value: GroupedSocFindingBucket[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly socFindingsInflight = new Map<string, Promise<GroupedSocFindingBucket[]>>();
  private readonly billingReconCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: Map<string, number>;
  }>(BQ_CACHE_MAX_ENTRIES);

  constructor(
    private readonly config: Pick<
      AppConfig,
      'bqFinopsTable' | 'bqSocAuditTable' | 'bqBillingExportTable'
    > &
      Partial<
        Pick<
          AppConfig,
          'bqToolUsageTable' | 'bqAgyVertexDirectTable' | 'bqAgyVertexAuditTable'
        >
      >,
    options: BigQueryTelemetryOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.tokenFetcher = options.tokenFetcher;
    this.now = options.now ?? (() => Date.now());
    this.maxBytesBilledUsageOverride = normalizePositiveBytes(options.maxBytesBilledUsage);
    this.maxConcurrentQueries =
      typeof options.maxConcurrentQueries === 'number' &&
      Number.isFinite(options.maxConcurrentQueries) &&
      options.maxConcurrentQueries >= 1
        ? Math.floor(options.maxConcurrentQueries)
        : BQ_MAX_CONCURRENT_QUERIES;
    this.defaultMaxRows =
      typeof options.defaultMaxRows === 'number' &&
      Number.isFinite(options.defaultMaxRows) &&
      options.defaultMaxRows >= 1
        ? Math.floor(options.defaultMaxRows)
        : BQ_DEFAULT_MAX_ROWS;
    this.maxBytesBilledAuditOverride = normalizePositiveBytes(options.maxBytesBilledAudit);

    this.finopsTable = this.validateOptionalTable(config.bqFinopsTable, 'BQ_FINOPS_TABLE');
    const derivedTools =
      (config.bqToolUsageTable ?? '').trim() ||
      (() => {
        const parts = this.finopsTable.split('.');
        return parts.length === 3 ? `${parts[0]}.${parts[1]}.tool_usage_events` : '';
      })();
    this.toolUsageTable = this.validateOptionalTable(derivedTools, 'BQ_TOOL_USAGE_TABLE');
    const derivedUnifiedView = (() => {
      const parts = this.toolUsageTable.split('.');
      return parts.length === 3 ? `${parts[0]}.${parts[1]}.v_tool_usage_unified` : '';
    })();
    this.toolUsageUnifiedView = this.validateOptionalTable(
      derivedUnifiedView,
      'BQ_TOOL_USAGE_UNIFIED_VIEW',
    );
    this.socTable = this.validateOptionalTable(config.bqSocAuditTable, 'BQ_SOC_AUDIT_TABLE');
    this.defaultBillingTable = this.validateOptionalTable(
      config.bqBillingExportTable,
      'BQ_BILLING_EXPORT_TABLE',
    );
    this.defaultVertexDirectTable = this.validateOptionalTable(
      config.bqAgyVertexDirectTable ?? '',
      'BQ_AGY_VERTEX_DIRECT_TABLE',
    );
    this.defaultVertexAuditTable = this.validateOptionalTable(
      config.bqAgyVertexAuditTable ?? '',
      'BQ_AGY_VERTEX_AUDIT_TABLE',
    );
  }

  private validateOptionalTable(raw: string, envName: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (!isValidBigQueryTableFqn(trimmed)) {
      console.error(
        `[BigQueryTelemetryService] Ignoring invalid ${envName} identifier '${trimmed}' (expected project.dataset.table)`,
      );
      return '';
    }
    return trimmed;
  }

  public get isFinOpsEnabled(): boolean {
    return this.finopsTable.length > 0;
  }

  public get isToolUsageEnabled(): boolean {
    return this.toolUsageTable.length > 0;
  }

  public get toolUsageTableFqn(): string {
    return this.toolUsageTable;
  }

  public get toolUsageUnifiedViewFqn(): string {
    return this.toolUsageUnifiedView;
  }

  public get isSocEnabled(): boolean {
    return this.socTable.length > 0;
  }

  public get isBillingExportEnabled(): boolean {
    return this.defaultBillingTable.length > 0;
  }

  public get finopsTableFqn(): string {
    return this.finopsTable;
  }

  public get finopsProjectId(): string | null {
    return this.finopsTable ? this.finopsTable.split('.')[0] || null : null;
  }

  public get socTableFqn(): string {
    return this.socTable;
  }

  public get defaultBillingTableFqn(): string {
    return this.defaultBillingTable;
  }

  public get defaultVertexDirectTableFqn(): string {
    return this.defaultVertexDirectTable;
  }

  public get defaultVertexAuditTableFqn(): string {
    return this.defaultVertexAuditTable;
  }

  public get isDirectVertexPaygEnabled(): boolean {
    return this.defaultVertexDirectTable.length > 0 || this.defaultVertexAuditTable.length > 0;
  }

  public invalidateCachedToken(): void {
    this.cachedToken = null;
  }

  public get cacheEpoch(): number {
    return this._cacheEpoch;
  }

  public invalidateSecurityInboxCache(): void {
    this.socFindingsCache.clear();
  }

  public invalidateQueryCaches(): void {
    this._cacheEpoch += 1;
    this.scopeSummaryCache.clear();
    this.dailySeriesCache.clear();
    this.efficiencySignalCache.clear();
    this.runawayBurstCache.clear();
    this.toolUsageCache.clear();
    this.toolRollupCache.clear();
    this.homeSummaryCache.clear();
    this.dailyHeatmapCache.clear();
    this.gatewaySloCache.clear();
    this.promptLengthGroupsCache.clear();
    this.promptLengthsCache.clear();
    this.spendByModelDayCache.clear();
    this.deepDiveSessionsCache.clear();
    this.deepDiveAttributionCache.clear();
    this.deepDiveGovernanceCache.clear();
    this.deepDiveReliabilityCache.clear();
    this.pathCache.clear();
    this.deepDiveCohortsCache.clear();
    this.deepDiveRunwayCache.clear();
    this.deepDiveCompareCache.clear();
    this.toolDeepDiveCache.clear();
    this.personalDeepDiveCache.clear();
    this.personalTelemetryHealthCache.clear();
    this.sharedPersonalRollupCache.clear();
    this.monthlyRollupCache.clear();
    this.attributionOutcomesCache.clear();
    this.socFindingsCache.clear();
    this.seriesCache.clear();
    this.billingReconCache.clear();
  }

  private getOrLoadCached<T>(
    cache: BoundedTtlLruCache<{ expiresAtMs: number; value: T }>,
    inflight: Map<string, Promise<T>>,
    cacheKey: string,
    loader: () => Promise<T>,
    ttlMs = BQ_SUMMARY_CACHE_TTL_MS,
  ): Promise<T> {
    const nowMs = this.now();
    const cached = cache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return Promise.resolve(cached.value);
    }
    const existing = inflight.get(cacheKey);
    if (existing) {
      return existing;
    }
    const job = loader()
      .then((value) => {
        cache.set(cacheKey, {
          expiresAtMs: this.now() + ttlMs,
          value,
        });
        return value;
      })
      .finally(() => {
        inflight.delete(cacheKey);
      });
    inflight.set(cacheKey, job);
    return job;
  }

  private buildFinOpsDeepDiveWhere(
    filter: BigQueryDeepDiveFilter,
    options?: { excludeModelChecks?: boolean; tableAlias?: string },
  ): { where: string; params: BqQueryParameter[] } {
    const p = options?.tableAlias ? `${options.tableAlias}.` : '';
    const clauses: string[] = [`${p}event_ts >= @sinceTs`];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      },
    ];
    if (filter.untilIso) {
      clauses.push(`${p}event_ts < @untilTs`);
      params.push({
        name: 'untilTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.untilIso },
      });
    }
    if (options?.excludeModelChecks !== false) {
      if (p) {
        clauses.push(
          `NOT STARTS_WITH(LOWER(COALESCE(${p}served_model, '')), '__agy_probe_')`,
          `NOT STARTS_WITH(LOWER(COALESCE(${p}requested_model, '')), '__agy_probe_')`,
          `LOWER(COALESCE(${p}client_surface, '')) NOT IN ('ops-model-preflight', 'ops-eval-runner')`,
        );
      } else {
        clauses.push(...EXCLUDE_MODEL_CHECKS_CLAUSES);
      }
    }
    if (filter.orgId) {
      clauses.push(`${p}org_id = @orgId`);
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter.buId) {
      clauses.push(`${p}bu_id = @buId`);
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter.teamId) {
      clauses.push(`${p}team_id = @teamId`);
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter.userId) {
      clauses.push(`${p}user_id = @userId`);
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter.modelId) {
      clauses.push(`(${p}served_model = @modelId OR ${p}requested_model = @modelId)`);
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter.clientSurface) {
      const appExpr = p
        ? `LOWER(REPLACE(COALESCE(NULLIF(${p}client_surface, ''), 'antigravity'), '_', '-'))`
        : APP_KEY_SQL;
      clauses.push(`${appExpr} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }
    if (filter.repoSlug) {
      clauses.push(`COALESCE(NULLIF(TRIM(${p}repo_slug), ''), 'unattributed') = @repoSlug`);
      params.push({ name: 'repoSlug', parameterType: { type: 'STRING' }, parameterValue: { value: filter.repoSlug } });
    }
    if (filter.projectTag) {
      clauses.push(`COALESCE(NULLIF(TRIM(${p}project_tag), ''), 'unattributed') = @projectTag`);
      params.push({ name: 'projectTag', parameterType: { type: 'STRING' }, parameterValue: { value: filter.projectTag } });
    }
    if (filter.workflowType) {
      clauses.push(
        `COALESCE(NULLIF(LOWER(TRIM(${p}workflow_type)), ''), 'interactive_ide') = @workflowType`,
      );
      params.push({
        name: 'workflowType',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.workflowType.toLowerCase() },
      });
    }
    addNamedProviderWhereClause(
      clauses,
      params,
      filter.provider,
      filter.allowedModelIds,
      `${p}served_model`,
    );
    return { where: clauses.join(' AND '), params };
  }

  private async getAccessToken(): Promise<string> {
    const nowMs = this.now();
    if (this.cachedToken && nowMs < this.cachedToken.expiresAtMs) {
      return this.cachedToken.token;
    }
    if (!this.inflightToken) {
      this.inflightToken = this.fetchAccessToken()
        .then((token) => {
          this.cachedToken = {
            token,
            expiresAtMs: this.now() + TOKEN_CACHE_TTL_MS,
          };
          return token;
        })
        .finally(() => {
          this.inflightToken = null;
        });
    }
    return this.inflightToken;
  }

  private async fetchAccessToken(): Promise<string> {
    if (this.tokenFetcher) {
      const tok = (await this.tokenFetcher()).trim();
      if (!tok) throw new Error('BigQuery tokenFetcher returned empty access token');
      return tok;
    }
    const res = await this.fetchImpl(GCP_METADATA_TOKEN_URL, {
      method: 'GET',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `GCE metadata OAuth2 token fetch failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    const payload = (await res.json()) as { access_token?: string };
    const token = payload.access_token?.trim() ?? '';
    if (!token) {
      throw new Error('GCE metadata OAuth2 response missing access_token');
    }
    return token;
  }

  private async fetchBqJson(
    url: string,
    init: { method: 'GET' | 'POST'; body?: string },
  ): Promise<BqQueryResponse> {
    const execute = async (): Promise<Response> => {
      const token = await this.getAccessToken();
      return this.fetchImpl(url, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(init.body ? { body: init.body } : {}),
        signal: AbortSignal.timeout(BQ_QUERY_TIMEOUT_MS),
      });
    };

    let res = await execute();
    if (res.status === 401) {
      await res.text().catch(() => '');
      this.invalidateCachedToken();
      res = await execute();
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`BigQuery query failed (${res.status}): ${errText.slice(0, 300)}`);
    }

    const payload = (await res.json()) as BqQueryResponse;
    if (payload.error?.message) {
      throw new Error(`BigQuery API error: ${payload.error.message}`);
    }
    if (payload.errors && payload.errors.length > 0) {
      throw new Error(
        `BigQuery query error: ${payload.errors.map((e) => e.message || e.reason).join('; ')}`,
      );
    }
    return payload;
  }

  private getMaxBytesBilledUsage(): number {
    return (
      this.maxBytesBilledUsageOverride ??
      resolveMaxBytesBilled(process.env.BQ_MAX_BYTES_BILLED_USAGE, DEFAULT_BQ_MAX_BYTES_BILLED_USAGE)
    );
  }

  private getMaxBytesBilledAudit(): number {
    return (
      this.maxBytesBilledAuditOverride ??
      resolveMaxBytesBilled(process.env.BQ_MAX_BYTES_BILLED_AUDIT, DEFAULT_BQ_MAX_BYTES_BILLED_AUDIT)
    );
  }

  private inferQuerySurface(sql: string, kind: BqQueryKind): string {
    if (this.socTable && sql.includes(`\`${this.socTable}\``)) return 'audit';
    if (
      (this.toolUsageTable && sql.includes(`\`${this.toolUsageTable}\``)) ||
      (this.toolUsageUnifiedView && sql.includes(`\`${this.toolUsageUnifiedView}\``))
    ) {
      return 'tools';
    }
    if (this.defaultBillingTable && sql.includes(`\`${this.defaultBillingTable}\``)) return 'billing';
    if (
      (this.defaultVertexDirectTable && sql.includes(`\`${this.defaultVertexDirectTable}\``)) ||
      (this.defaultVertexAuditTable && sql.includes(`\`${this.defaultVertexAuditTable}\``))
    ) {
      return 'vertex_direct';
    }
    if (this.finopsTable && sql.includes(`\`${this.finopsTable}\``)) return 'usage';
    return kind === 'audit' ? 'audit' : 'usage';
  }

  private async cancelQueryJob(
    projectId: string,
    jobId: string,
    location?: string,
  ): Promise<void> {
    try {
      const token = await this.getAccessToken();
      const cancelUrl = new URL(
        `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
      );
      if (location) {
        cancelUrl.searchParams.set('location', location);
      }
      const res = await this.fetchImpl(cancelUrl.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
        signal: AbortSignal.timeout(BQ_CANCEL_TIMEOUT_MS),
      });
      await res.text().catch(() => '');
    } catch {
      // Best-effort cancellation only; never swallow the original timeout error.
    }
  }

  private async withQueryConcurrencySlot<T>(work: () => Promise<T>): Promise<T> {
    while (this.activeQueryCount >= this.maxConcurrentQueries) {
      await new Promise<void>((resolve) => {
        this.queryWaitQueue.push(resolve);
      });
    }
    this.activeQueryCount += 1;
    try {
      return await work();
    } finally {
      this.activeQueryCount -= 1;
      const next = this.queryWaitQueue.shift();
      if (next) next();
    }
  }

  private async runQuery(
    projectId: string,
    sql: string,
    queryParameters: BqQueryParameter[] = [],
    options?: BqQueryOptions,
  ): Promise<Array<Record<string, unknown>>> {
    return this.withQueryConcurrencySlot(() =>
      this.executeQuery(projectId, sql, queryParameters, options),
    );
  }

  private async executeQuery(
    projectId: string,
    sql: string,
    queryParameters: BqQueryParameter[] = [],
    options?: BqQueryOptions,
  ): Promise<Array<Record<string, unknown>>> {
    const kind: BqQueryKind =
      options?.kind ?? (this.socTable && sql.includes(`\`${this.socTable}\``) ? 'audit' : 'usage');
    const maxBytesBilled =
      normalizePositiveBytes(options?.maximumBytesBilled) ??
      (kind === 'audit' ? this.getMaxBytesBilledAudit() : this.getMaxBytesBilledUsage());
    const maxRows =
      typeof options?.maxRows === 'number' &&
      Number.isFinite(options.maxRows) &&
      options.maxRows >= 1
        ? Math.floor(options.maxRows)
        : this.defaultMaxRows;
    const requestedPageSize =
      typeof options?.maxResults === 'number' &&
      Number.isFinite(options.maxResults) &&
      options.maxResults >= 1
        ? Math.floor(options.maxResults)
        : BQ_DEFAULT_PAGE_SIZE;
    const pageSize = Math.max(1, Math.min(BQ_DEFAULT_PAGE_SIZE, requestedPageSize, maxRows));
    const surface = sanitizeBqLabelValue(
      options?.surface ?? this.inferQuerySurface(sql, kind),
      kind === 'audit' ? 'audit' : 'usage',
    );
    const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(projectId)}/queries`;
    const body = JSON.stringify({
      query: sql,
      useLegacySql: false,
      parameterMode: 'NAMED',
      queryParameters,
      timeoutMs: 15_000,
      maxResults: pageSize,
      maximumBytesBilled: String(maxBytesBilled),
      labels: {
        app: 'agy-finops',
        surface,
      },
    });

    let payload = await this.fetchBqJson(url, { method: 'POST', body });
    const jobProjectId = payload.jobReference?.projectId || projectId;
    const jobId = payload.jobReference?.jobId;
    const jobLocation = payload.jobReference?.location;

    // 1. Poll `jobs.getQueryResults` whenever BigQuery returns `jobComplete === false`
    let pollCount = 0;
    while (payload.jobComplete === false) {
      if (!jobId) {
        throw new Error('BigQuery query did not complete and returned no jobId for polling');
      }
      if (pollCount >= BQ_MAX_POLL_ATTEMPTS) {
        await this.cancelQueryJob(jobProjectId, jobId, jobLocation);
        throw new Error(`BigQuery query job '${jobId}' did not complete within polling window`);
      }
      pollCount += 1;
      const pollUrl = new URL(
        `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(jobProjectId)}/queries/${encodeURIComponent(jobId)}`,
      );
      pollUrl.searchParams.set('timeoutMs', '5000');
      pollUrl.searchParams.set('maxResults', String(pageSize));
      if (jobLocation) {
        pollUrl.searchParams.set('location', jobLocation);
      }
      try {
        payload = await this.fetchBqJson(pollUrl.toString(), { method: 'GET' });
      } catch (err) {
        if (isTimeoutError(err)) {
          await this.cancelQueryJob(jobProjectId, jobId, jobLocation);
        }
        throw err;
      }
    }

    const schemaFields = payload.schema?.fields;
    const allRows = parseBqRows(payload, schemaFields);
    if (allRows.length > maxRows) {
      if (jobId) await this.cancelQueryJob(jobProjectId, jobId, jobLocation);
      throw new Error(`BigQuery query exceeded safety limit of ${maxRows} rows`);
    }

    // 2. Follow `pageToken` across all result pages so large 1,000+ user queries never truncate silently
    let pageToken = payload.pageToken?.trim() || '';
    let pagesFetched = 1;
    while (pageToken) {
      if (!jobId) {
        throw new Error('BigQuery returned a pageToken without a jobId');
      }
      if (pagesFetched >= BQ_MAX_RESULT_PAGES) {
        await this.cancelQueryJob(jobProjectId, jobId, jobLocation);
        throw new Error(
          `BigQuery query exceeded safety limit of ${BQ_MAX_RESULT_PAGES} result pages`,
        );
      }
      const remaining = Math.max(1, maxRows - allRows.length);
      const pageUrl = new URL(
        `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(jobProjectId)}/queries/${encodeURIComponent(jobId)}`,
      );
      pageUrl.searchParams.set('pageToken', pageToken);
      pageUrl.searchParams.set('maxResults', String(Math.min(pageSize, remaining)));
      if (jobLocation) {
        pageUrl.searchParams.set('location', jobLocation);
      }
      let nextPayload: BqQueryResponse;
      try {
        nextPayload = await this.fetchBqJson(pageUrl.toString(), { method: 'GET' });
      } catch (err) {
        if (isTimeoutError(err)) {
          await this.cancelQueryJob(jobProjectId, jobId, jobLocation);
        }
        throw err;
      }
      const nextRows = parseBqRows(nextPayload, schemaFields);
      if (nextRows.length > 0 && allRows.length + nextRows.length > maxRows) {
        await this.cancelQueryJob(jobProjectId, jobId, jobLocation);
        throw new Error(`BigQuery query exceeded safety limit of ${maxRows} rows`);
      }
      allRows.push(...nextRows);
      pageToken = nextPayload.pageToken?.trim() || '';
      pagesFetched += 1;
    }

    return allRows;
  }

  /**
   * Runs a query that reads `effort`. Tables made before that column get NULL
   * instead, and the answer is remembered for ten minutes.
   */
  private async runEffortQuery(
    projectId: string,
    buildSql: (effort: string) => string,
    params: BqQueryParameter[],
    options?: BqQueryOptions,
  ): Promise<Array<Record<string, unknown>>> {
    const withoutEffort = () =>
      this.runQuery(projectId, buildSql('CAST(NULL AS STRING) AS effort'), params, options);
    if (this.now() < this.effortMissingUntilMs) return withoutEffort();
    try {
      return await this.runQuery(projectId, buildSql('effort'), params, options);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/unrecognized name:?\s*`?effort\b/i.test(message)) throw err;
      this.effortMissingUntilMs = this.now() + EFFORT_COLUMN_RECHECK_MS;
      return withoutEffort();
    }
  }

  /**
   * Runs a Plane B SOC audit query using optional `is_test`, `is_eval`, and `test_actor_email`
   * columns. Older BigQuery tables without those columns fall back to FALSE/NULL and are
   * rechecked after ten minutes (matching `runEffortQuery`).
   */
  private async runSocQuery(
    projectId: string,
    buildSql: (hasTestColumns: boolean) => string,
    params: BqQueryParameter[],
    options?: BqQueryOptions,
  ): Promise<Array<Record<string, unknown>>> {
    const queryOptions: BqQueryOptions = { ...options, kind: 'audit' };
    const withoutTestCols = () => this.runQuery(projectId, buildSql(false), params, queryOptions);
    if (this.now() < this.socTestColumnsMissingUntilMs) return withoutTestCols();
    try {
      return await this.runQuery(projectId, buildSql(true), params, queryOptions);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/unrecognized name:?\s*`?(?:is_test|is_eval|test_actor_email)\b/i.test(message)) {
        throw err;
      }
      this.socTestColumnsMissingUntilMs = this.now() + EFFORT_COLUMN_RECHECK_MS;
      return withoutTestCols();
    }
  }

  /** Most used model and effort from served requests, without evaluation and preflight traffic. */
  public async getMostUsedSetting(filter: {
    sinceIso: string;
    minRequests?: number;
  }): Promise<ReturnType<typeof pickMostUsedSetting>> {
    if (!this.finopsTable) return null;
    const rows = await this.runEffortQuery(
      this.finopsTable.split('.')[0],
      (effort) => `
        SELECT served_model, effort, COUNT(*) AS req_count
        FROM (
          SELECT served_model, ${effort}
          FROM \`${this.finopsTable}\`
          WHERE event_ts >= @sinceTs
            AND COALESCE(http_status, 200) BETWEEN 200 AND 299
            AND ${EXCLUDE_MODEL_CHECKS_CLAUSES.join('\n            AND ')}
        )
        WHERE effort IS NOT NULL
        GROUP BY 1, 2
      `,
      [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: filter.sinceIso },
        },
      ],
      { surface: 'eval_most_used' },
    );
    return pickMostUsedSetting(
      rows.map((r) => ({
        modelId: toStr(r.served_model),
        effort: toNullStr(r.effort),
        requests: toNum(r.req_count),
      })),
      filter.minRequests,
    );
  }

  public async getDailySpendSeries(
    sinceIso: string,
    timeZone?: string,
  ): Promise<DailySpendAggregateRow[]> {
    if (!this.finopsTable) return [];
    const tz = normalizeIanaTimeZone(timeZone);
    const cacheKey = `${sinceIso}|${tz}`;
    const nowMs = this.now();
    const cached = this.dailySeriesCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    const existingInflight = this.dailySeriesInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const job = (async () => {
      const projectId = this.finopsTable.split('.')[0];
      const sql = `
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
          served_model,
          SUM(COALESCE(estimated_usd, 0)) AS total_usd,
          SUM(COALESCE(input_tokens, 0)) AS input_tokens,
          SUM(COALESCE(cached_input_tokens, 0)) AS cached_tokens,
          SUM(COALESCE(output_tokens, 0)) AS output_tokens,
          SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
          COUNT(*) AS req_count
        FROM \`${this.finopsTable}\`
        WHERE event_ts >= @sinceTs
          AND ${EXCLUDE_MODEL_CHECKS_CLAUSES.join('\n          AND ')}
        GROUP BY 1, 2
        ORDER BY 1 ASC
      `;

      const rows = await this.runQuery(projectId, sql, [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: sinceIso },
        },
        {
          name: 'tz',
          parameterType: { type: 'STRING' },
          parameterValue: { value: tz },
        },
      ]);

      // Roll up per (date, provider) to match repository interface
      const byDateProvider = new Map<string, DailySpendAggregateRow>();
      for (const r of rows) {
        const date = toStr(r.usage_date);
        const modelId = toStr(r.served_model);
        if (!date) continue;
        const provider = inferModelProvider(modelId);
        const costMicroUsd = usdToMicroUsd(toNum(r.total_usd));
        const cacheSavingsUsd = computeCostBreakdown({
          modelId,
          inputTokens: toNum(r.input_tokens),
          cachedTokens: toNum(r.cached_tokens),
          outputTokens: toNum(r.output_tokens),
          thinkingTokens: toNum(r.thinking_tokens),
        }).cacheSavingsUsd;
        const requestCount = toNum(r.req_count);

        const key = `${date}:${provider}`;
        const existing = byDateProvider.get(key);
        if (existing) {
          existing.costMicroUsd += costMicroUsd;
          existing.cacheSavingsUsd = Number((existing.cacheSavingsUsd + cacheSavingsUsd).toFixed(6));
          existing.requestCount += requestCount;
        } else {
          byDateProvider.set(key, {
            date,
            provider,
            costMicroUsd,
            cacheSavingsUsd,
            requestCount,
          });
        }
      }

      const result = Array.from(byDateProvider.values()).sort((a, b) =>
        a.date.localeCompare(b.date),
      );
      this.dailySeriesCache.set(cacheKey, {
        expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
        value: result,
      });
      return result;
    })().finally(() => {
      this.dailySeriesInflight.delete(cacheKey);
    });

    this.dailySeriesInflight.set(cacheKey, job);
    return job;
  }

  public async getModelSpendBreakdown(monthStartIso: string): Promise<ModelSpendAggregateRow[]> {
    if (!this.finopsTable) return [];
    const projectId = this.finopsTable.split('.')[0];
    const sql = `
      SELECT
        served_model AS model_id,
        COUNT(*) AS req_count,
        SUM(COALESCE(input_tokens, 0)) AS input_tokens,
        SUM(COALESCE(cached_input_tokens, 0)) AS cached_tokens,
        SUM(COALESCE(output_tokens, 0)) AS output_tokens,
        SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
        SUM(COALESCE(estimated_usd, 0)) AS total_usd
      FROM \`${this.finopsTable}\`
      WHERE event_ts >= @monthStartTs
        AND ${EXCLUDE_MODEL_CHECKS_CLAUSES.join('\n        AND ')}
      GROUP BY 1
      ORDER BY total_usd DESC
    `;

    const rows = await this.runQuery(projectId, sql, [
      {
        name: 'monthStartTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: monthStartIso },
      },
    ]);

    return rows.map((r) => {
      const modelId = toStr(r.model_id);
      const inputTokens = toNum(r.input_tokens);
      const cachedTokens = toNum(r.cached_tokens);
      const outputTokens = toNum(r.output_tokens);
      const thinkingTokens = toNum(r.thinking_tokens);
      const breakdown = computeCostBreakdown({
        modelId,
        inputTokens,
        cachedTokens,
        outputTokens,
        thinkingTokens,
      });
      return {
        modelId,
        provider: inferModelProvider(modelId),
        requestCount: toNum(r.req_count),
        inputTokens,
        cachedTokens,
        outputTokens,
        costMicroUsd: usdToMicroUsd(toNum(r.total_usd)),
        cacheSavingsUsd: breakdown.cacheSavingsUsd,
      };
    });
  }

  public async getScopeSpendSummary(params: {
    monthStartIso: string;
    dayStartIso: string;
  }): Promise<ScopeSpendRollup> {
    if (!this.finopsTable) {
      return {
        monthlyByUser: new Map(),
        dailyByUser: new Map(),
        monthlyByTeam: new Map(),
        monthlyByBu: new Map(),
        monthlyByOrg: new Map(),
      };
    }

    const cacheKey = `${params.monthStartIso}|${params.dayStartIso}`;
    const nowMs = this.now();
    const cached = this.scopeSummaryCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    const existingInflight = this.scopeSummaryInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const job = (async (): Promise<ScopeSpendRollup> => {
      const monthlyByUser = new Map<string, ScopeAggregate>();
      const dailyByUser = new Map<string, number>();
      const monthlyByTeam = new Map<string, ScopeAggregate>();
      const monthlyByBu = new Map<string, ScopeAggregate>();
      const monthlyByOrg = new Map<string, ScopeAggregate>();

      const projectId = this.finopsTable.split('.')[0];
      const monthlySql = `
        SELECT
          org_id,
          bu_id,
          team_id,
          user_id,
          CASE WHEN ${EXCLUDE_EVALUATION_RUNNER_CLAUSE} THEN 0 ELSE 1 END AS is_evaluation,
          SUM(COALESCE(estimated_usd, 0)) AS spend_usd,
          COUNT(*) AS req_count,
          COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
          COUNTIF(budget_action = 'BLOCK') AS blocked_count
        FROM \`${this.finopsTable}\`
        WHERE event_ts >= @monthStartTs
          AND ${EXCLUDE_PROBES_ONLY_CLAUSES.join(' AND ')}
        GROUP BY org_id, bu_id, team_id, user_id, is_evaluation
      `;
      const dailySql = `
        SELECT
          user_id,
          SUM(COALESCE(estimated_usd, 0)) AS spend_usd
        FROM \`${this.finopsTable}\`
        WHERE event_ts >= @dayStartTs
          AND ${EXCLUDE_MODEL_CHECKS_CLAUSES.join(' AND ')}
        GROUP BY user_id
      `;

      const [monthlyRows, dailyRows] = await Promise.all([
        this.runQuery(projectId, monthlySql, [
          {
            name: 'monthStartTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: params.monthStartIso },
          },
        ]),
        this.runQuery(projectId, dailySql, [
          {
            name: 'dayStartTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: params.dayStartIso },
          },
        ]),
      ]);

      const addAgg = (map: Map<string, ScopeAggregate>, key: string, r: Record<string, unknown>) => {
        if (!key) return;
        const prev = map.get(key) ?? {
          spendMicroUsd: 0,
          requestCount: 0,
          downgradedCount: 0,
          blockedCount: 0,
        };
        prev.spendMicroUsd += usdToMicroUsd(toNum(r.spend_usd));
        prev.requestCount += toNum(r.req_count);
        prev.downgradedCount += toNum(r.downgraded_count);
        prev.blockedCount += toNum(r.blocked_count);
        map.set(key, prev);
      };

      for (const r of monthlyRows) {
        if (toNum(r.is_evaluation) === 0) {
          addAgg(monthlyByUser, toStr(r.user_id), r);
        }
        addAgg(monthlyByTeam, toStr(r.team_id), r);
        addAgg(monthlyByBu, toStr(r.bu_id), r);
        addAgg(monthlyByOrg, toStr(r.org_id), r);
      }

      for (const r of dailyRows) {
        const uid = toStr(r.user_id);
        if (uid) {
          dailyByUser.set(uid, usdToMicroUsd(toNum(r.spend_usd)));
        }
      }

      const result: ScopeSpendRollup = {
        monthlyByUser,
        dailyByUser,
        monthlyByTeam,
        monthlyByBu,
        monthlyByOrg,
      };
      this.scopeSummaryCache.set(cacheKey, {
        expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
        value: result,
      });
      return result;
    })().finally(() => {
      this.scopeSummaryInflight.delete(cacheKey);
    });

    this.scopeSummaryInflight.set(cacheKey, job);
    return job;
  }

  /**
   * Shared 5-minute per-person/day usage rollup across ALL users (with in-flight deduplication).
   * Lets personal usage detail views serve every developer from one bounded scan every 5 minutes
   * instead of firing per-user `getUsageAnalyticsBuckets` and `getScopeSpendSummary` queries.
   */
  public async getSharedPersonalDailyUsageRollup(params: {
    monthStartIso: string;
    since30dDayIso: string;
    timeZone: string;
  }): Promise<Map<string, UserDailyRollup>> {
    if (!this.finopsTable) return new Map();
    const tz = normalizeIanaTimeZone(params.timeZone);
    const since30dDayIso = roundIsoToUtcDayStart(params.since30dDayIso);
    const monthStartIso = isQuarterHourUtcBoundary(params.monthStartIso)
      ? params.monthStartIso.trim()
      : roundIsoToUtcDayStart(params.monthStartIso);
    const effectiveSinceIso = [monthStartIso, since30dDayIso].sort()[0];
    const cacheKey = JSON.stringify({ monthStartIso, since30dDayIso, tz });

    return this.getOrLoadCached(
      this.sharedPersonalRollupCache,
      this.sharedPersonalRollupInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const sql = `
          SELECT
            FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
            org_id,
            bu_id,
            team_id,
            user_id,
            requested_model,
            served_model,
            COUNT(*) AS req_count,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
            SUM(COALESCE(output_tokens, 0)) AS output_tokens,
            SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
            SUM(COALESCE(estimated_usd, 0)) AS estimated_usd,
            SUM(IF(COALESCE(latency_ms, 0) > 0, latency_ms, 0)) AS total_latency_ms
          FROM \`${this.finopsTable}\`
          WHERE event_ts >= @sinceTs
            AND NULLIF(user_id, '') IS NOT NULL
            AND ${EXCLUDE_MODEL_CHECKS_CLAUSES.join(' AND ')}
          GROUP BY 1, 2, 3, 4, 5, 6, 7
        `;
        const rows = await this.runQuery(projectId, sql, [
          {
            name: 'sinceTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: effectiveSinceIso },
          },
          {
            name: 'tz',
            parameterType: { type: 'STRING' },
            parameterValue: { value: tz },
          },
        ]);

        const byUser = new Map<string, UserDailyRollup>();
        for (const r of rows) {
          const userId = toStr(r.user_id).trim();
          const usageDate = toStr(r.usage_date).trim();
          if (!userId || !usageDate) continue;
          const requestCount = toNum(r.req_count);
          const inputTokens = toNum(r.input_tokens);
          const cachedInputTokens = toNum(r.cached_input_tokens);
          const outputTokens = toNum(r.output_tokens);
          const thinkingTokens = toNum(r.thinking_tokens);
          const estimatedUsd = toNum(r.estimated_usd);
          const totalLatencyMs = toNum(r.total_latency_ms);

          let entry = byUser.get(userId);
          if (!entry) {
            entry = { userId, byDate: new Map(), buckets: [] };
            byUser.set(userId, entry);
          }

          entry.buckets.push({
            usageDate,
            orgId: toStr(r.org_id),
            buId: toStr(r.bu_id),
            teamId: toStr(r.team_id),
            userId,
            userEmail: '',
            clientSurface: 'antigravity',
            requestedModel: toStr(r.requested_model),
            servedModel: toStr(r.served_model),
            budgetAction: 'ALLOW',
            requestCount,
            inputTokens,
            cachedInputTokens,
            outputTokens,
            thinkingTokens,
            estimatedUsd,
            hasSettledCost: true,
            totalLatencyMs,
            telemetrySource: 'custom_logs',
            authMethod: 'gateway_key',
          });

          const prevDay = entry.byDate.get(usageDate);
          if (prevDay) {
            prevDay.requestCount += requestCount;
            prevDay.inputTokens += inputTokens;
            prevDay.cachedInputTokens += cachedInputTokens;
            prevDay.outputTokens += outputTokens;
            prevDay.thinkingTokens += thinkingTokens;
            prevDay.spendUsd = round6(prevDay.spendUsd + estimatedUsd);
            prevDay.totalLatencyMs += totalLatencyMs;
          } else {
            entry.byDate.set(usageDate, {
              usageDate,
              requestCount,
              inputTokens,
              cachedInputTokens,
              outputTokens,
              thinkingTokens,
              spendUsd: round6(estimatedUsd),
              totalLatencyMs,
            });
          }
        }
        return byUser;
      },
      BQ_PERSONAL_USAGE_CACHE_TTL_MS,
    );
  }

  /**
   * Lightweight 90-day day-only heatmap rollup (`GROUP BY usage_date`, <= 90 rows)
   * so Overview/Usage never widen per-user×model×surface buckets across 90 days at 1,000+ users.
   */
  public async getDailyHeatmapSummary(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
  ): Promise<BigQueryDailyHeatmapRow[]> {
    if (!this.finopsTable) return [];
    const tz = normalizeIanaTimeZone(timeZone);
    const cacheKey = JSON.stringify({ filter, tz });
    return this.getOrLoadCached(this.dailyHeatmapCache, this.dailyHeatmapInflight, cacheKey, async () => {
      const projectId = this.finopsTable.split('.')[0];
      const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
      const params: BqQueryParameter[] = [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: filter.sinceIso },
        },
        {
          name: 'tz',
          parameterType: { type: 'STRING' },
          parameterValue: { value: tz },
        },
      ];
      if (filter.untilIso) {
        clauses.push('event_ts < @untilTs');
        params.push({
          name: 'untilTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: filter.untilIso },
        });
      }
      if (filter.orgId) {
        clauses.push('org_id = @orgId');
        params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
      }
      if (filter.buId) {
        clauses.push('bu_id = @buId');
        params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
      }
      if (filter.teamId) {
        clauses.push('team_id = @teamId');
        params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
      }
      if (filter.userId) {
        clauses.push('user_id = @userId');
        params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
      }
      if (filter.modelId) {
        clauses.push('(served_model = @modelId OR requested_model = @modelId)');
        params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
      }
      if (filter.clientSurface) {
        clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
        params.push({
          name: 'clientSurface',
          parameterType: { type: 'STRING' },
          parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
        });
      }

      const sql = `
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
          SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)) AS total_tokens,
          SUM(COALESCE(estimated_usd, 0)) AS cost_usd,
          COUNT(*) AS req_count,
          SUM(IF(COALESCE(latency_ms, 0) > 0, latency_ms, 0)) AS active_time_ms
        FROM \`${this.finopsTable}\`
        WHERE ${clauses.join(' AND ')}
        GROUP BY 1
        ORDER BY 1 ASC
      `;
      const rows = await this.runQuery(projectId, sql, params);
      return rows.map((r) => ({
        date: toStr(r.usage_date),
        tokens: Math.round(toNum(r.total_tokens)),
        costUsd: toNum(r.cost_usd),
        requests: Math.round(toNum(r.req_count)),
        activeTimeMs: Math.round(toNum(r.active_time_ms)),
      }));
    });
  }

  public async getUsageAnalyticsBuckets(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
    options?: { granularity?: 'day' | 'month'; untilIso?: string },
  ): Promise<UsageAnalyticsBucketRow[]> {
    if (!this.finopsTable) return [];
    const projectId = this.finopsTable.split('.')[0];
    const tz = normalizeIanaTimeZone(timeZone);
    const useMonthlyRollup = options?.granularity === 'month';
    const dateExpr = useMonthlyRollup
      ? `FORMAT_DATE('%Y-%m-01', DATE(event_ts, @tz))`
      : `FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz))`;
    const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      },
      {
        name: 'tz',
        parameterType: { type: 'STRING' },
        parameterValue: { value: tz },
      },
    ];

    const untilIso = options?.untilIso ?? filter.untilIso;
    if (untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({
        name: 'untilTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: untilIso },
      });
    }
    if (filter.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter.modelId) {
      clauses.push('(served_model = @modelId OR requested_model = @modelId)');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter.clientSurface) {
      clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }

    const sql = `
      SELECT
        ${dateExpr} AS usage_date,
        org_id,
        bu_id,
        team_id,
        user_id,
        user_email,
        COALESCE(client_surface, 'antigravity') AS client_surface,
        requested_model,
        served_model,
        budget_action,
        COUNT(*) AS req_count,
        SUM(COALESCE(input_tokens, 0)) AS input_tokens,
        SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
        SUM(COALESCE(output_tokens, 0)) AS output_tokens,
        SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
        SUM(COALESCE(estimated_usd, 0)) AS estimated_usd,
        SUM(IF(COALESCE(latency_ms, 0) > 0, latency_ms, 0)) AS total_latency_ms
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
      ORDER BY usage_date ASC
    `;

    const rows = await this.runQuery(projectId, sql, params);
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

  /**
   * Compact aggregate queries for `/api/v1/home` when BigQuery FinOps is enabled.
   * Avoids grouping by `user_id × model × surface × day`, so row volume stays bounded
   * (daily×model buckets + child spend + daily active counts + 1 row per active user).
   */
  public async getHomeSummaryAggregates(params: {
    filter: UsageAnalyticsFilter;
    timeZone?: string;
    childScopeType: 'bu' | 'team' | 'user' | null;
    rangeStartDate: string;
    rangeEndDate: string;
    previousStartDate: string;
    previousEndDate: string;
    userSinceIso: string;
    sevenDaysAgoDate: string;
    isPastMonth: boolean;
  }): Promise<BigQueryHomeSummaryAggregates> {
    if (!this.finopsTable) {
      return {
        dailyModelBuckets: [],
        childSpend: [],
        dailyActiveUsers: new Map(),
        dailyActiveUserIds: new Map(),
        userSummary: [],
      };
    }
    const tz = normalizeIanaTimeZone(params.timeZone);
    const cacheKey = JSON.stringify({ ...params, timeZone: tz });
    return this.getOrLoadCached(this.homeSummaryCache, this.homeSummaryInflight, cacheKey, async () => {
      const projectId = this.finopsTable.split('.')[0];
      const { filter } = params;
      const baseClauses: string[] = [...EXCLUDE_MODEL_CHECKS_CLAUSES];
      const baseParams: BqQueryParameter[] = [
        { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
      ];
      if (filter.orgId) {
        baseClauses.push('org_id = @orgId');
        baseParams.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
      }
      if (filter.buId) {
        baseClauses.push('bu_id = @buId');
        baseParams.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
      }
      if (filter.teamId) {
        baseClauses.push('team_id = @teamId');
        baseParams.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
      }
      if (filter.userId) {
        baseClauses.push('user_id = @userId');
        baseParams.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
      }

      const withTimeBounds = (sinceIso: string, untilIso?: string) => {
        const clauses = ['event_ts >= @sinceTs', ...baseClauses];
        const qParams: BqQueryParameter[] = [
          { name: 'sinceTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: sinceIso } },
          ...baseParams,
        ];
        if (untilIso) {
          clauses.push('event_ts < @untilTs');
          qParams.push({ name: 'untilTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: untilIso } });
        }
        return { where: clauses.join(' AND '), qParams };
      };

      const fullWindow = withTimeBounds(filter.sinceIso, filter.untilIso);
      const dailyModelSql = `
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
          requested_model,
          served_model,
          budget_action,
          COUNT(*) AS req_count,
          SUM(COALESCE(input_tokens, 0)) AS input_tokens,
          SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
          SUM(COALESCE(output_tokens, 0)) AS output_tokens,
          SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
          SUM(COALESCE(estimated_usd, 0)) AS estimated_usd
        FROM \`${this.finopsTable}\`
        WHERE ${fullWindow.where}
        GROUP BY 1, 2, 3, 4
        ORDER BY usage_date ASC
      `;

      const childCol =
        params.childScopeType === 'bu'
          ? 'bu_id'
          : params.childScopeType === 'team'
            ? 'team_id'
            : params.childScopeType === 'user'
              ? 'user_id'
              : null;
      const childParams: BqQueryParameter[] = [
        ...fullWindow.qParams,
        { name: 'rangeStart', parameterType: { type: 'STRING' }, parameterValue: { value: params.rangeStartDate } },
        { name: 'rangeEnd', parameterType: { type: 'STRING' }, parameterValue: { value: params.rangeEndDate } },
        { name: 'prevStart', parameterType: { type: 'STRING' }, parameterValue: { value: params.previousStartDate } },
        { name: 'prevEnd', parameterType: { type: 'STRING' }, parameterValue: { value: params.previousEndDate } },
      ];
      const childSql = childCol
        ? `
          WITH tagged AS (
            SELECT
              ${childCol} AS child_id,
              FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
              COALESCE(estimated_usd, 0) AS estimated_usd
            FROM \`${this.finopsTable}\`
            WHERE ${fullWindow.where}
              AND ${childCol} IS NOT NULL
              AND ${childCol} != ''
          )
          SELECT
            CASE
              WHEN usage_date >= @rangeStart AND usage_date <= @rangeEnd THEN 'current'
              WHEN usage_date >= @prevStart AND usage_date <= @prevEnd THEN 'previous'
              ELSE NULL
            END AS period,
            child_id,
            SUM(estimated_usd) AS spend_usd
          FROM tagged
          WHERE (usage_date >= @rangeStart AND usage_date <= @rangeEnd)
             OR (usage_date >= @prevStart AND usage_date <= @prevEnd)
          GROUP BY 1, 2
        `
        : null;

      const userWindow = withTimeBounds(params.userSinceIso, filter.untilIso);
      const dailyUsersSql = `
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
          COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
          ARRAY_AGG(DISTINCT NULLIF(user_id, '') IGNORE NULLS LIMIT 10000) AS active_user_ids
        FROM \`${this.finopsTable}\`
        WHERE ${userWindow.where}
        GROUP BY 1
      `;

      const userSummaryParams: BqQueryParameter[] = [
        ...userWindow.qParams,
        { name: 'rangeStart', parameterType: { type: 'STRING' }, parameterValue: { value: params.rangeStartDate } },
        { name: 'rangeEnd', parameterType: { type: 'STRING' }, parameterValue: { value: params.rangeEndDate } },
        { name: 'sevenDaysAgo', parameterType: { type: 'STRING' }, parameterValue: { value: params.sevenDaysAgoDate } },
      ];
      const userSummarySql = `
        WITH scoped AS (
          SELECT
            user_id,
            FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
            COALESCE(estimated_usd, 0) AS estimated_usd
          FROM \`${this.finopsTable}\`
          WHERE ${userWindow.where}
            AND user_id IS NOT NULL
            AND user_id != ''
        )
        SELECT
          user_id,
          SUM(IF(usage_date >= @rangeStart AND usage_date <= @rangeEnd, estimated_usd, 0)) AS month_spend_usd,
          MAX(IF(usage_date >= @rangeStart AND usage_date <= @rangeEnd, 1, 0)) AS had_month_event,
          MAX(IF(usage_date >= @sevenDaysAgo, 1, 0)) AS had_7d_event
        FROM scoped
        GROUP BY 1
      `;

      const [dailyModelRows, childRows, dailyUserRows, userRows] = await Promise.all([
        this.runQuery(projectId, dailyModelSql, fullWindow.qParams),
        childSql ? this.runQuery(projectId, childSql, childParams) : Promise.resolve([]),
        this.runQuery(projectId, dailyUsersSql, userWindow.qParams),
        this.runQuery(projectId, userSummarySql, userSummaryParams),
      ]);

      const dailyModelBuckets: UsageAnalyticsBucketRow[] = dailyModelRows.map((r) => ({
        usageDate: toStr(r.usage_date),
        orgId: filter.orgId ?? '',
        buId: filter.buId ?? '',
        teamId: filter.teamId ?? '',
        userId: filter.userId ?? '',
        userEmail: '',
        clientSurface: 'antigravity',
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
        totalLatencyMs: 0,
        telemetrySource: 'custom_logs' as const,
        authMethod: 'gateway_key' as const,
      }));

      const childSpend = childRows
        .filter((r) => toStr(r.period) === 'current' || toStr(r.period) === 'previous')
        .map((r) => ({
          period: toStr(r.period) as 'current' | 'previous',
          childId: toStr(r.child_id),
          usd: toNum(r.spend_usd),
        }));

      const dailyActiveUsers = new Map<string, number>();
      const dailyActiveUserIds = new Map<string, Set<string>>();
      for (const r of dailyUserRows) {
        const date = toStr(r.usage_date);
        if (!date) continue;
        dailyActiveUsers.set(date, Math.round(toNum(r.active_users)));
        const rawIds = r.active_user_ids;
        if (Array.isArray(rawIds)) {
          const idSet = new Set<string>();
          for (const item of rawIds) {
            const val =
              item && typeof item === 'object' && 'v' in (item as Record<string, unknown>)
                ? toStr((item as Record<string, unknown>).v)
                : toStr(item);
            if (val) idSet.add(val);
          }
          if (idSet.size > 0) {
            dailyActiveUserIds.set(date, idSet);
          }
        }
      }

      const userSummary = userRows.map((r) => ({
        userId: toStr(r.user_id),
        monthSpendUsd: toNum(r.month_spend_usd),
        hadMonthEvent: toNum(r.had_month_event) > 0,
        had7dEvent: !params.isPastMonth && toNum(r.had_7d_event) > 0,
      }));

      return { dailyModelBuckets, childSpend, dailyActiveUsers, dailyActiveUserIds, userSummary };
    });
  }

  /**
   * Monthly push-down rollup (`GROUP BY YYYY-MM`, <= 12 rows/year) used for multi-month
   * date ranges (`90d`, `qtd`, `ytd`, `12m`, or `custom` windows spanning > 45 days).
   * Months are billing months, so they start on `billingCycleStartDay`.
   */
  public async getMonthlyUsageRollup(
    filter: UsageAnalyticsFilter & { untilIso?: string },
    timeZone?: string,
    billingCycleStartDay = 1,
  ): Promise<MonthlyUsageRollupRow[]> {
    if (!this.finopsTable) return [];
    const tz = normalizeIanaTimeZone(timeZone);
    // Days before the start day belong to the previous billing month.
    const daysToShift = Math.min(27, Math.max(0, Math.trunc(billingCycleStartDay) - 1));
    const localDate = 'DATE(event_ts, @tz)';
    const billingDate =
      daysToShift > 0 ? `DATE_SUB(${localDate}, INTERVAL ${daysToShift} DAY)` : localDate;
    const cacheKey = JSON.stringify({ filter, tz, daysToShift });
    return this.getOrLoadCached(
      this.monthlyRollupCache,
      this.monthlyRollupInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
        const params: BqQueryParameter[] = [
          {
            name: 'sinceTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: filter.sinceIso },
          },
          {
            name: 'tz',
            parameterType: { type: 'STRING' },
            parameterValue: { value: tz },
          },
        ];
        if (filter.untilIso) {
          clauses.push('event_ts < @untilTs');
          params.push({
            name: 'untilTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: filter.untilIso },
          });
        }
        if (filter.orgId) {
          clauses.push('org_id = @orgId');
          params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
        }
        if (filter.buId) {
          clauses.push('bu_id = @buId');
          params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
        }
        if (filter.teamId) {
          clauses.push('team_id = @teamId');
          params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
        }
        if (filter.userId) {
          clauses.push('user_id = @userId');
          params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
        }
        if (filter.modelId) {
          clauses.push('(served_model = @modelId OR requested_model = @modelId)');
          params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
        }
        if (filter.clientSurface) {
          clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
          params.push({
            name: 'clientSurface',
            parameterType: { type: 'STRING' },
            parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
          });
        }

        const sql = `
          SELECT
            FORMAT_DATE('%Y-%m', ${billingDate}) AS usage_month,
            SUM(GREATEST(COALESCE(input_tokens, 0) - COALESCE(cached_input_tokens, 0), 0)) AS uncached_input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
            SUM(COALESCE(output_tokens, 0)) AS output_tokens,
            SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
            SUM(COALESCE(estimated_usd, 0)) AS total_usd,
            COUNT(*) AS req_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
            COUNT(DISTINCT ${localDate}) AS active_days_count,
            COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
            COUNTIF(budget_action = 'BLOCK') AS blocked_count
          FROM \`${this.finopsTable}\`
          WHERE ${clauses.join(' AND ')}
          GROUP BY 1
          ORDER BY 1 ASC
        `;

        const rows = await this.runQuery(projectId, sql, params);
        return rows
          .filter((r) => Boolean(toStr(r.usage_month)))
          .map((r) => {
            const month = toStr(r.usage_month);
            const uncachedInputTokens = Math.round(toNum(r.uncached_input_tokens));
            const cachedInputTokens = Math.round(toNum(r.cached_input_tokens));
            const outputTokens = Math.round(toNum(r.output_tokens));
            const thinkingTokens = Math.round(toNum(r.thinking_tokens));
            return {
              month,
              date: `${month}-01`,
              uncachedInputTokens,
              cachedInputTokens,
              outputTokens,
              thinkingTokens,
              totalTokens: uncachedInputTokens + cachedInputTokens + outputTokens + thinkingTokens,
              totalUsd: Number(toNum(r.total_usd).toFixed(6)),
              requestCount: Math.round(toNum(r.req_count)),
              activeUsersCount: Math.round(toNum(r.active_users_count)),
              activeDaysCount: Math.round(toNum(r.active_days_count)),
              downgradedCount: Math.round(toNum(r.downgraded_count)),
              blockedCount: Math.round(toNum(r.blocked_count)),
            };
          });
      },
    );
  }

  /**
   * Spend by repository, project and workflow, plus how many calls completed, over every request
   * in the window. `includeServedModel` narrows the result to some models; `provider` names that
   * choice so each one is cached on its own.
   */
  public async getAttributionAndOutcomes(
    filter: AttributionFilter & { provider?: string },
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<AttributionAndOutcomes> {
    if (!this.finopsTable) return emptyAttribution();

    const cacheKey = JSON.stringify(filter);
    const nowMs = this.now();
    const cached = this.attributionOutcomesCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }

    const projectId = this.finopsTable.split('.')[0];
    const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      },
    ];
    const addString = (name: string, value: string): string => {
      params.push({ name, parameterType: { type: 'STRING' }, parameterValue: { value } });
      return `@${name}`;
    };
    if (filter.untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({
        name: 'untilTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.untilIso },
      });
    }
    if (filter.orgId) clauses.push(`org_id = ${addString('orgId', filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addString('buId', filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addString('teamId', filter.teamId)}`);
    if (filter.userId) clauses.push(`user_id = ${addString('userId', filter.userId)}`);
    if (filter.modelId) {
      const p = addString('modelId', filter.modelId);
      clauses.push(`(served_model = ${p} OR requested_model = ${p})`);
    }
    if (filter.clientSurface) {
      clauses.push(
        `${APP_KEY_SQL} IN UNNEST(SPLIT(${addString('clientSurface', clientSurfaceSpellings(filter.clientSurface).join(','))}, ','))`,
      );
    }
    if (includeServedModel) {
      const modelRows = await this.runQuery(
        projectId,
        `SELECT DISTINCT served_model FROM \`${this.finopsTable}\` WHERE ${clauses.join(' AND ')}`,
        params,
      );
      const models = modelRows
        .map((r) => toStr(r.served_model))
        .filter((model) => includeServedModel(model));
      if (models.length === 0) return emptyAttribution();
      clauses.push(
        `COALESCE(served_model, '') IN (${models.map((model, i) => addString(`servedModel${i}`, model)).join(', ')})`,
      );
    }

    const where = clauses.join(' AND ');
    const totalsSql = `
      SELECT
        COUNT(*) AS req_count,
        COUNTIF(${COMPLETED_REQUEST_SQL}) AS completed_requests,
        SUM(COALESCE(estimated_usd, 0)) AS total_usd,
        SUM(IF(${COMPLETED_REQUEST_SQL}, 0, COALESCE(estimated_usd, 0))) AS errored_usd
      FROM \`${this.finopsTable}\`
      WHERE ${where}
    `;
    const groupBy = async (keySql: string, limit: number): Promise<AttributionGroup[]> => {
      const rows = await this.runQuery(
        projectId,
        `
      SELECT
        ${keySql} AS dim_key,
        COUNT(*) AS req_count,
        SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)) AS total_tokens,
        SUM(COALESCE(estimated_usd, 0)) AS total_usd,
        COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
        COUNT(DISTINCT NULLIF(TRIM(conversation_id), '')) AS conversation_count
      FROM \`${this.finopsTable}\`
      WHERE ${where}
      GROUP BY 1
      ORDER BY total_usd DESC, req_count DESC, dim_key ASC
      LIMIT ${limit}
    `,
        params,
      );
      return rows
        .filter((r) => Boolean(toStr(r.dim_key)))
        .map((r) => ({
          key: toStr(r.dim_key),
          requestCount: Math.round(toNum(r.req_count)),
          totalTokens: toNum(r.total_tokens),
          totalUsd: toNum(r.total_usd),
          peopleCount: Math.round(toNum(r.active_users_count)),
          conversationCount: Math.round(toNum(r.conversation_count)),
        }));
    };

    const totalsRow = (await this.runQuery(projectId, totalsSql, params))[0] ?? {};
    let groups: Parameters<typeof summarizeAttribution>[1] = {
      byRepo: [],
      byProject: [],
      byWorkflow: [],
    };
    try {
      const [byRepo, byProject, byWorkflow] = await Promise.all([
        groupBy(ATTRIBUTION_KEY_SQL.repo, ATTRIBUTION_REPO_LIMIT),
        groupBy(ATTRIBUTION_KEY_SQL.project, ATTRIBUTION_PROJECT_LIMIT),
        groupBy(ATTRIBUTION_KEY_SQL.workflow, ATTRIBUTION_WORKFLOW_LIMIT),
      ]);
      groups = { byRepo, byProject, byWorkflow };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/unrecognized name|not found/i.test(msg)) {
        throw err;
      }
      // Older tables do not have the repository, project and workflow columns yet.
    }

    const result = summarizeAttribution(
      {
        requestCount: Math.round(toNum(totalsRow.req_count)),
        completedRequests: Math.round(toNum(totalsRow.completed_requests)),
        totalUsd: toNum(totalsRow.total_usd),
        erroredUsd: toNum(totalsRow.errored_usd),
      },
      groups,
    );
    this.attributionOutcomesCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
      value: result,
    });
    return result;
  }

  /**
   * Source 3 (Strictly Consumption Pay-As-You-Go — Vertex AI PAYG Direct via Cloud Identity or BYOID WIF):
   * Reads direct Antigravity Vertex AI PAYG usage from either:
   *  - Primary (3A): Vertex AI Request-Response BigQuery Logging Table (`bqAgyVertexDirectTable`)
   *  - Secondary (3B): Vertex AI Data Access Cloud Audit Log Sink (`bqAgyVertexAuditTable`, `aiplatform.googleapis.com` only)
   *
   * Strictly excludes gateway service account (`agy-gateway-sa`) and `auth_method=gateway` traffic so
   * gateway-routed calls from Source 1 (`custom_logs`) are never double-counted. Does NOT read or model
   * Gemini Enterprise seat-licensed native endpoints.
   */
  public async getDirectVertexPaygBuckets(params: {
    sinceIso: string;
    untilIso?: string;
    /** Skip hourly grouping when the caller does not read hourly demand or week-hours. */
    includeHourly?: boolean;
    /** The local days that count towards `hourly`. All of them by default. */
    hourlyDates?: { from: string; to: string };
    timeZone?: string;
    vertexDirectTable?: string | null;
    vertexAuditTable?: string | null;
    users: readonly User[];
    primaryOrgId: string;
    catalogById: Map<string, ModelCatalogEntry>;
    filter?: {
      orgId?: string;
      buId?: string;
      teamId?: string;
      userId?: string;
      modelId?: string;
      clientSurface?: string;
    };
    includeServedModel?: (servedModel: string) => boolean;
  }): Promise<{
    configured: boolean;
    mode: 'vertex_req_resp' | 'vertex_audit_log' | 'none';
    targetTable: string | null;
    buckets: UsageAnalyticsBucketRow[];
    hourly: HourlyDemandPoint[];
    /** Requests for each local day and hour. */
    dayHours?: Array<{ date: string; hour: number; requestCount: number }>;
    lastEventAt: string | null;
  }> {
    const emptyHourly = (): HourlyDemandPoint[] =>
      Array.from({ length: 24 }, (_, hour) => ({
        hour,
        requests: 0,
        usd: 0,
        tokens: 0,
        isOfficeHour: hour >= 9 && hour < 17,
      }));

    const directTable = (params.vertexDirectTable ?? this.defaultVertexDirectTable ?? '').trim();
    const auditTable = (params.vertexAuditTable ?? this.defaultVertexAuditTable ?? '').trim();

    const useDirectReqResp = directTable.length > 0 && isValidBigQueryTableFqn(directTable);
    const useAuditSink = !useDirectReqResp && auditTable.length > 0 && isValidBigQueryTableFqn(auditTable);

    if (!useDirectReqResp && !useAuditSink) {
      return {
        configured: false,
        mode: 'none',
        targetTable: null,
        buckets: [],
        hourly: emptyHourly(),
        lastEventAt: null,
      };
    }

    const userByEmail = new Map<string, User>();
    const userBySubject = new Map<string, User>();
    for (const u of params.users) {
      userByEmail.set(u.email.toLowerCase(), u);
      if (u.idpSubject) {
        userBySubject.set(u.idpSubject.toLowerCase(), u);
      }
    }

    const resolveCaller = (rawPrincipal: string) => {
      const parsed = parseWifOrCloudIdentityPrincipal(rawPrincipal);
      const matched =
        (parsed.email ? userByEmail.get(parsed.email.toLowerCase()) : undefined) ??
        (parsed.subject ? userBySubject.get(parsed.subject.toLowerCase()) : undefined) ??
        undefined;
      return { parsed, matched };
    };

    const targetTable = useDirectReqResp ? directTable : auditTable;
    const projectId = this.finopsProjectId || targetTable.split('.')[0];
    const tz = normalizeIanaTimeZone(params.timeZone);
    const includeHourly = params.includeHourly !== false;
    const hourSelectDirect = includeHourly
      ? 'EXTRACT(HOUR FROM logging_time AT TIME ZONE @tz) AS hr'
      : '0 AS hr';
    const hourSelectAudit = includeHourly
      ? 'EXTRACT(HOUR FROM timestamp AT TIME ZONE @tz) AS hr'
      : '0 AS hr';
    const groupByCols = includeHourly ? '1, 2, 4, 5, 6' : '1, 4, 5, 6';

    let rows: Array<Record<string, unknown>> = [];
    if (useDirectReqResp) {
      const sql = `
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(logging_time, @tz)) AS usage_date,
          ${hourSelectDirect},
          FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(logging_time), 'UTC') AS last_event_ts,
          COALESCE(
            JSON_VALUE(full_request, '$.labels.principal_subject'),
            JSON_VALUE(full_request, '$.labels.principal'),
            JSON_VALUE(full_request, '$.labels.user_email'),
            JSON_VALUE(full_request, '$.labels.agy_user'),
            JSON_VALUE(full_request, '$.labels.user_id'),
            JSON_VALUE(metadata, '$.principal_subject'),
            JSON_VALUE(metadata, '$.principal_email'),
            JSON_VALUE(metadata, '$.user_email'),
            JSON_VALUE(metadata, '$.caller'),
            'direct-gcp-payg@unmapped'
          ) AS raw_principal,
          COALESCE(
            JSON_VALUE(full_request, '$.labels.client_surface'),
            JSON_VALUE(metadata, '$.client_surface'),
            'antigravity-direct'
          ) AS client_surface,
          COALESCE(model, endpoint, 'unknown') AS raw_model,
          COUNT(*) AS req_count,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(full_response, '$.usageMetadata.promptTokenCount') AS INT64), 0)) AS input_tokens,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(full_response, '$.usageMetadata.cachedContentTokenCount') AS INT64), 0)) AS cached_input_tokens,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(full_response, '$.usageMetadata.candidatesTokenCount') AS INT64), 0)) AS output_tokens,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(full_response, '$.usageMetadata.thoughtsTokenCount') AS INT64), 0)) AS thinking_tokens,
          SUM(COALESCE(
            SAFE_CAST(JSON_VALUE(metadata, '$.latency_ms') AS INT64),
            SAFE_CAST(JSON_VALUE(metadata, '$.duration_ms') AS INT64),
            SAFE_CAST(JSON_VALUE(metadata, '$.total_latency_ms') AS INT64),
            0
          )) AS total_latency_ms
        FROM \`${directTable}\`
        WHERE logging_time >= @sinceTs${params.untilIso ? '\n          AND logging_time < @untilTs' : ''}
          AND NOT REGEXP_CONTAINS(
            LOWER(CONCAT(
              COALESCE(JSON_VALUE(full_request, '$.labels.user_email'), ''), ' ',
              COALESCE(JSON_VALUE(full_request, '$.labels.auth_method'), ''), ' ',
              COALESCE(JSON_VALUE(metadata, '$.principal_email'), ''), ' ',
              COALESCE(JSON_VALUE(metadata, '$.user_agent'), '')
            )),
            r'agy-gateway-sa|auth_method=gateway'
          )
        GROUP BY ${groupByCols}
        ORDER BY usage_date ASC
      `;
      const qParams: BqQueryParameter[] = [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: params.sinceIso },
        },
        {
          name: 'tz',
          parameterType: { type: 'STRING' },
          parameterValue: { value: tz },
        },
      ];
      if (params.untilIso) {
        qParams.push({
          name: 'untilTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: params.untilIso },
        });
      }
      rows = await this.runQuery(projectId, sql, qParams);
    } else {
      const sql = `
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(timestamp, @tz)) AS usage_date,
          ${hourSelectAudit},
          FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(timestamp), 'UTC') AS last_event_ts,
          COALESCE(
            NULLIF(protopayload_auditlog.authenticationInfo.principalSubject, ''),
            NULLIF(protopayload_auditlog.authenticationInfo.principalEmail, ''),
            'direct-gcp-payg@unmapped'
          ) AS raw_principal,
          'antigravity-direct' AS client_surface,
          COALESCE(protopayload_auditlog.resourceName, 'unknown') AS raw_model,
          COUNT(*) AS req_count,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(protopayload_auditlog.responseJson, '$.usageMetadata.promptTokenCount') AS INT64), 0)) AS input_tokens,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(protopayload_auditlog.responseJson, '$.usageMetadata.cachedContentTokenCount') AS INT64), 0)) AS cached_input_tokens,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(protopayload_auditlog.responseJson, '$.usageMetadata.candidatesTokenCount') AS INT64), 0)) AS output_tokens,
          SUM(COALESCE(SAFE_CAST(JSON_VALUE(protopayload_auditlog.responseJson, '$.usageMetadata.thoughtsTokenCount') AS INT64), 0)) AS thinking_tokens,
          0 AS total_latency_ms
        FROM \`${auditTable}\`
        WHERE timestamp >= @sinceTs${params.untilIso ? '\n          AND timestamp < @untilTs' : ''}
          AND protopayload_auditlog.serviceName = 'aiplatform.googleapis.com'
          AND REGEXP_CONTAINS(
            LOWER(COALESCE(protopayload_auditlog.methodName, '')),
            r'generatecontent|streamgeneratecontent|rawpredict|streamrawpredict|predict'
          )
          AND NOT REGEXP_CONTAINS(
            LOWER(COALESCE(protopayload_auditlog.authenticationInfo.principalEmail, '')),
            r'agy-gateway-sa'
          )
          AND NOT REGEXP_CONTAINS(
            LOWER(COALESCE(protopayload_auditlog.requestMetadata.callerSuppliedUserAgent, '')),
            r'auth_method=gateway'
          )
        GROUP BY ${groupByCols}
        ORDER BY usage_date ASC
      `;
      const qParams: BqQueryParameter[] = [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: params.sinceIso },
        },
        {
          name: 'tz',
          parameterType: { type: 'STRING' },
          parameterValue: { value: tz },
        },
      ];
      if (params.untilIso) {
        qParams.push({
          name: 'untilTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: params.untilIso },
        });
      }
      rows = await this.runQuery(projectId, sql, qParams);
    }

    const bucketMap = new Map<string, UsageAnalyticsBucketRow>();
    const hourlyAgg = new Map<number, { requests: number; usd: number; tokens: number }>();
    const { hourlyDates } = params;
    const dayHours: Array<{ date: string; hour: number; requestCount: number }> = [];
    let lastEventAt: string | null = null;

    for (const r of rows) {
      const rawPrincipal = toStr(r.raw_principal, 'direct-gcp-payg@unmapped');
      const { parsed, matched } = resolveCaller(rawPrincipal);
      if (parsed.isGatewayServiceAccount) {
        continue;
      }

      const orgId = matched?.orgId ?? params.primaryOrgId;
      const buId = matched?.buId ?? 'bu-unassigned-direct';
      const teamId = matched?.teamId ?? 'team-unassigned-direct';
      const userId = matched?.userId ?? `direct:${parsed.email ?? parsed.subject ?? 'unmapped'}`;
      const userEmail = matched?.email ?? parsed.email ?? parsed.subject ?? 'direct-gcp-payg@unmapped';

      const canonicalModel = resolveModelAlias(toStr(r.raw_model, 'unknown'));
      const clientSurface = toStr(r.client_surface, 'antigravity-direct');

      // Apply RBAC & query filters strictly
      if (params.filter?.orgId && orgId !== params.filter.orgId) continue;
      if (params.filter?.buId && buId !== params.filter.buId) continue;
      if (params.filter?.teamId && teamId !== params.filter.teamId) continue;
      if (params.filter?.userId && userId !== params.filter.userId) continue;
      if (
        params.filter?.modelId &&
        canonicalModel !== resolveModelAlias(params.filter.modelId)
      ) {
        continue;
      }
      if (
        params.filter?.clientSurface &&
        normalizeClientSurface(clientSurface) !== normalizeClientSurface(params.filter.clientSurface)
      ) {
        continue;
      }
      if (params.includeServedModel && !params.includeServedModel(canonicalModel)) {
        continue;
      }

      const inputTokens = Math.max(0, Math.round(toNum(r.input_tokens)));
      const cachedInputTokens = Math.min(inputTokens, Math.max(0, Math.round(toNum(r.cached_input_tokens))));
      const outputTokens = Math.max(0, Math.round(toNum(r.output_tokens)));
      const thinkingTokens = Math.max(0, Math.round(toNum(r.thinking_tokens)));
      const reqCount = Math.max(0, Math.round(toNum(r.req_count)));
      const totalLatencyMs = Math.max(0, Math.round(toNum(r.total_latency_ms)));

      const pricingEntry = params.catalogById.get(canonicalModel);
      const cost = computeCostBreakdown({
        modelId: canonicalModel,
        inputTokens,
        cachedTokens: cachedInputTokens,
        outputTokens,
        thinkingTokens,
        pricingEntry,
      });

      const ts = toNullStr(r.last_event_ts);
      if (ts && (!lastEventAt || ts > lastEventAt)) {
        lastEventAt = parseBqTimestamp(ts);
      }

      const usageDate = toStr(r.usage_date);
      if (includeHourly) {
        const hr = Math.max(0, Math.min(23, Math.floor(toNum(r.hr))));
        if (!hourlyDates || (usageDate >= hourlyDates.from && usageDate <= hourlyDates.to)) {
          const hHit = hourlyAgg.get(hr) ?? { requests: 0, usd: 0, tokens: 0 };
          hHit.requests += reqCount;
          hHit.usd += cost.costUsd;
          hHit.tokens += inputTokens + outputTokens + thinkingTokens;
          hourlyAgg.set(hr, hHit);
        }
        dayHours.push({ date: usageDate, hour: hr, requestCount: reqCount });
      }

      const key = `${usageDate}|${orgId}|${buId}|${teamId}|${userId}|${clientSurface}|${canonicalModel}|${parsed.authMethod}`;
      const existing = bucketMap.get(key);
      if (existing) {
        existing.requestCount += reqCount;
        existing.inputTokens += inputTokens;
        existing.cachedInputTokens += cachedInputTokens;
        existing.outputTokens += outputTokens;
        existing.thinkingTokens += thinkingTokens;
        existing.estimatedUsd = Number((existing.estimatedUsd + cost.costUsd).toFixed(6));
        existing.totalLatencyMs = (existing.totalLatencyMs ?? 0) + totalLatencyMs;
      } else {
        bucketMap.set(key, {
          usageDate,
          orgId,
          buId,
          teamId,
          userId,
          userEmail,
          clientSurface,
          requestedModel: canonicalModel,
          servedModel: canonicalModel,
          budgetAction: 'ALLOW',
          requestCount: reqCount,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          thinkingTokens,
          estimatedUsd: cost.costUsd,
          hasSettledCost: false, // This log has tokens but no cost.
          totalLatencyMs,
          telemetrySource: 'antigravity_direct',
          authMethod: parsed.authMethod,
        });
      }
    }

    const hourly: HourlyDemandPoint[] = Array.from({ length: 24 }, (_, hour) => {
      const hit = hourlyAgg.get(hour);
      return {
        hour,
        requests: hit?.requests ?? 0,
        usd: Number((hit?.usd ?? 0).toFixed(4)),
        tokens: Math.round(hit?.tokens ?? 0),
        isOfficeHour: hour >= 9 && hour < 17,
      };
    });

    return {
      configured: true,
      mode: useDirectReqResp ? 'vertex_req_resp' : 'vertex_audit_log',
      targetTable,
      buckets: Array.from(bucketMap.values()).sort((a, b) =>
        a.usageDate.localeCompare(b.usageDate),
      ),
      hourly,
      dayHours,
      lastEventAt,
    };
  }

  public async getHourlyDemandSeries(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
    includeServedModel?: (servedModel: string) => boolean,
  ): Promise<HourlyDemandPoint[]> {
    const empty = () =>
      Array.from({ length: 24 }, (_, hour) => ({
        hour,
        requests: 0,
        usd: 0,
        tokens: 0,
        isOfficeHour: hour >= 9 && hour < 17,
      }));
    if (!this.finopsTable) return empty();
    const projectId = this.finopsTable.split('.')[0];
    const tz = normalizeIanaTimeZone(timeZone);
    const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      },
      {
        name: 'tz',
        parameterType: { type: 'STRING' },
        parameterValue: { value: tz },
      },
    ];
    if (filter.untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({
        name: 'untilTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.untilIso },
      });
    }
    if (filter.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter.modelId) {
      clauses.push('(served_model = @modelId OR requested_model = @modelId)');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter.clientSurface) {
      clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }

    const sql = includeServedModel
      ? `
      SELECT
        EXTRACT(HOUR FROM event_ts AT TIME ZONE @tz) AS hr,
        served_model,
        COUNT(*) AS req_count,
        SUM(COALESCE(estimated_usd, 0)) AS total_usd,
        SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)) AS total_tokens
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
      GROUP BY 1, 2
    `
      : `
      SELECT
        EXTRACT(HOUR FROM event_ts AT TIME ZONE @tz) AS hr,
        COUNT(*) AS req_count,
        SUM(COALESCE(estimated_usd, 0)) AS total_usd,
        SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)) AS total_tokens
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
      GROUP BY 1
    `;
    const rows = await this.runQuery(projectId, sql, params);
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

  public async listFinOpsEvents(filter?: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    userId?: string;
    modelId?: string;
    provider?: string;
    allowedModelIds?: readonly string[];
    clientSurface?: string;
    budgetAction?: BudgetDecision;
    httpStatusClass?: FinOpsStatusClass;
    repoSlug?: string;
    projectTag?: string;
    workflowType?: FinOpsWorkflowType | string;
    conversationId?: string;
    search?: string;
    limit?: number;
    offset?: number;
    sinceIso?: string;
    fromIso?: string;
    toIso?: string;
    maxLimit?: number;
  }): Promise<{ events: FinOpsEvent[]; total: number }> {
    if (!this.finopsTable) return { events: [], total: 0 };
    const projectId = this.finopsTable.split('.')[0];
    const clauses: string[] = [];
    const params: BqQueryParameter[] = [];

    if (filter?.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter?.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter?.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter?.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter?.modelId) {
      clauses.push('(served_model = @modelId OR requested_model = @modelId)');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter?.clientSurface) {
      clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }
    addNamedProviderWhereClause(clauses, params, filter?.provider, filter?.allowedModelIds);
    if (filter?.budgetAction) {
      clauses.push('budget_action = @budgetAction');
      params.push({
        name: 'budgetAction',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.budgetAction },
      });
    }
    if (filter?.repoSlug) {
      clauses.push("COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed') = @repoSlug");
      params.push({ name: 'repoSlug', parameterType: { type: 'STRING' }, parameterValue: { value: filter.repoSlug } });
    }
    if (filter?.projectTag) {
      clauses.push("COALESCE(NULLIF(TRIM(project_tag), ''), 'unattributed') = @projectTag");
      params.push({ name: 'projectTag', parameterType: { type: 'STRING' }, parameterValue: { value: filter.projectTag } });
    }
    if (filter?.workflowType) {
      clauses.push("COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'interactive_ide') = @workflowType");
      params.push({
        name: 'workflowType',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.workflowType.toLowerCase() },
      });
    }
    if (filter?.conversationId) {
      clauses.push('TRIM(COALESCE(conversation_id, \'\')) = @conversationId');
      params.push({
        name: 'conversationId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.conversationId.trim() },
      });
    }
    if (filter?.httpStatusClass) {
      switch (filter.httpStatusClass) {
        case '2xx':
          clauses.push('(COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300)');
          break;
        case '400':
          clauses.push('COALESCE(http_status, 200) = 400');
          break;
        case '403':
          clauses.push('COALESCE(http_status, 200) = 403');
          break;
        case '429':
          clauses.push('COALESCE(http_status, 200) = 429');
          break;
        case '5xx':
          clauses.push('COALESCE(http_status, 200) >= 500');
          break;
        case 'errors':
          clauses.push('COALESCE(http_status, 200) >= 400');
          break;
      }
    }
    if (filter?.sinceIso) {
      clauses.push('event_ts >= @sinceTs');
      params.push({
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      });
    }
    if (filter?.fromIso) {
      clauses.push('event_ts >= @fromTs');
      params.push({
        name: 'fromTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.fromIso },
      });
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= @toTs');
      params.push({
        name: 'toTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.toIso },
      });
    }
    if (filter?.search) {
      clauses.push(
        "(LOWER(user_email) LIKE @search OR LOWER(requested_model) LIKE @search OR LOWER(served_model) LIKE @search OR LOWER(COALESCE(trace_id, '')) LIKE @search OR LOWER(request_id) LIKE @search OR LOWER(COALESCE(error_code, '')) LIKE @search OR LOWER(COALESCE(repo_slug, '')) LIKE @search OR LOWER(COALESCE(project_tag, '')) LIKE @search OR LOWER(COALESCE(conversation_id, '')) LIKE @search)",
      );
      params.push({
        name: 'search',
        parameterType: { type: 'STRING' },
        parameterValue: { value: `%${filter.search.toLowerCase()}%` },
      });
    }

    const cap = Math.min(25_000, Math.max(1, filter?.maxLimit ?? 500));
    const limit = Math.min(cap, Math.max(1, filter?.limit ?? 100));
    const offset = Math.max(0, filter?.offset ?? 0);
    params.push({
      name: 'limit',
      parameterType: { type: 'INT64' },
      parameterValue: { value: String(limit) },
    });
    params.push({
      name: 'offset',
      parameterType: { type: 'INT64' },
      parameterValue: { value: String(offset) },
    });

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = (effort: string) => `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        org_id,
        bu_id,
        team_id,
        user_id,
        user_email,
        COALESCE(client_surface, 'antigravity') AS client_surface,
        auth_method,
        requested_model,
        served_model,
        budget_action,
        triggered_scope,
        COALESCE(input_tokens, 0) AS input_tokens,
        COALESCE(cached_input_tokens, 0) AS cached_input_tokens,
        COALESCE(output_tokens, 0) AS output_tokens,
        COALESCE(thinking_tokens, 0) AS thinking_tokens,
        COALESCE(estimated_usd, 0) AS estimated_usd,
        COALESCE(latency_ms, 0) AS latency_ms,
        ttft_ms,
        budget_check_ms,
        model_armor_ms,
        COALESCE(http_status, 200) AS http_status,
        error_code,
        tool_call_count,
        tool_names_json,
        declared_tool_count,
        tool_schema_est_tokens,
        repo_slug,
        project_tag,
        workflow_type,
        conversation_id,
        ${effort},
        COUNT(*) OVER() AS _total_count
      FROM \`${this.finopsTable}\`
      ${where}
      ORDER BY event_ts DESC
      LIMIT @limit OFFSET @offset
    `;

    const rows = await this.runEffortQuery(projectId, sql, params, { surface: 'finops_events' });
    const total = rows.length > 0 ? toNum(rows[0]._total_count, rows.length) : 0;

    const events: FinOpsEvent[] = rows.map((r) => {
      const requestId = toStr(r.request_id);
      const servedModel = toStr(r.served_model);
      const requestedModel = toStr(r.requested_model);
      const budgetAction = (toStr(r.budget_action, 'ALLOW') as BudgetDecision);
      const inputTokens = toNum(r.input_tokens);
      const cachedInputTokens = toNum(r.cached_input_tokens);
      const outputTokens = toNum(r.output_tokens);
      const thinkingTokens = toNum(r.thinking_tokens);
      const estimatedUsd = toNum(r.estimated_usd);
      const cacheSavingsUsd = computeCostBreakdown({
        modelId: servedModel,
        inputTokens,
        cachedTokens: cachedInputTokens,
        outputTokens,
        thinkingTokens,
      }).cacheSavingsUsd;

      return {
        eventId: `evt-${requestId}`,
        requestId,
        traceId: toStr(r.trace_id),
        eventTs: parseBqTimestamp(r.event_ts),
        orgId: toStr(r.org_id),
        buId: toStr(r.bu_id),
        teamId: toStr(r.team_id),
        userId: toStr(r.user_id),
        userEmail: toStr(r.user_email),
        clientSurface: toStr(r.client_surface, 'antigravity'),
        requestedModel,
        servedModel,
        provider: inferModelProvider(servedModel),
        budgetAction,
        triggeredScope: toNullStr(r.triggered_scope) as EnforcementScope | null,
        wasDowngraded: budgetAction === 'DOWNGRADE',
        inputTokens,
        cachedInputTokens,
        outputTokens,
        thinkingTokens,
        costMicroUsd: usdToMicroUsd(estimatedUsd),
        estimatedUsd,
        cacheSavingsUsd,
        latencyMs: toNum(r.latency_ms),
        httpStatus: toNum(r.http_status, 200),
        authMethod: toNullStr(r.auth_method),
        errorCode: toNullStr(r.error_code),
        ttftMs: toOptNum(r.ttft_ms),
        budgetCheckMs: toOptNum(r.budget_check_ms),
        modelArmorMs: toOptNum(r.model_armor_ms),
        toolCallCount: toOptNum(r.tool_call_count),
        toolNames: (() => {
          const raw = toNullStr(r.tool_names_json);
          if (!raw) return undefined;
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.map(String) : undefined;
          } catch {
            return undefined;
          }
        })(),
        declaredToolCount: toOptNum(r.declared_tool_count),
        toolSchemaEstTokens: toOptNum(r.tool_schema_est_tokens),
        repoSlug: toNullStr(r.repo_slug),
        projectTag: toNullStr(r.project_tag),
        workflowType: toNullStr(r.workflow_type) as FinOpsWorkflowType | null,
        conversationId: toNullStr(r.conversation_id),
        effort: toNullStr(r.effort),
      };
    });

    return { events, total };
  }

  /**
   * Looks up a single real FinOps usage event by `trace_id` (or `request_id` fallback)
   * from BigQuery Plane A so trace drawers render live Gateway telemetry even when local SQL
   * has no local simulator spans.
   */
  public async getEventByTraceId(traceId: string): Promise<FinOpsEvent | null> {
    if (!this.finopsTable || !traceId.trim()) return null;
    const projectId = this.finopsTable.split('.')[0];
    const sql = (effort: string) => `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        org_id,
        bu_id,
        team_id,
        user_id,
        user_email,
        COALESCE(client_surface, 'antigravity') AS client_surface,
        auth_method,
        requested_model,
        served_model,
        budget_action,
        triggered_scope,
        COALESCE(input_tokens, 0) AS input_tokens,
        COALESCE(cached_input_tokens, 0) AS cached_input_tokens,
        COALESCE(output_tokens, 0) AS output_tokens,
        COALESCE(thinking_tokens, 0) AS thinking_tokens,
        COALESCE(estimated_usd, 0) AS estimated_usd,
        COALESCE(latency_ms, 0) AS latency_ms,
        ttft_ms,
        budget_check_ms,
        model_armor_ms,
        COALESCE(http_status, 200) AS http_status,
        error_code,
        repo_slug,
        project_tag,
        workflow_type,
        conversation_id,
        ${effort}
      FROM \`${this.finopsTable}\`
      WHERE trace_id = @traceId OR request_id = @traceId
      ORDER BY event_ts DESC
      LIMIT 1
    `;
    const rows = await this.runEffortQuery(
      projectId,
      sql,
      [
        {
          name: 'traceId',
          parameterType: { type: 'STRING' },
          parameterValue: { value: traceId.trim() },
        },
      ],
      { surface: 'finops_trace' },
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    const requestId = toStr(r.request_id);
    const servedModel = toStr(r.served_model);
    const requestedModel = toStr(r.requested_model);
    const budgetAction = toStr(r.budget_action, 'ALLOW') as BudgetDecision;
    const inputTokens = toNum(r.input_tokens);
    const cachedInputTokens = toNum(r.cached_input_tokens);
    const outputTokens = toNum(r.output_tokens);
    const thinkingTokens = toNum(r.thinking_tokens);
    const estimatedUsd = toNum(r.estimated_usd);
    const cacheSavingsUsd = computeCostBreakdown({
      modelId: servedModel,
      inputTokens,
      cachedTokens: cachedInputTokens,
      outputTokens,
      thinkingTokens,
    }).cacheSavingsUsd;

    return {
      eventId: `evt-${requestId}`,
      requestId,
      traceId: toStr(r.trace_id) || traceId.trim(),
      eventTs: parseBqTimestamp(r.event_ts),
      orgId: toStr(r.org_id),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      userId: toStr(r.user_id),
      userEmail: toStr(r.user_email),
      clientSurface: toStr(r.client_surface, 'antigravity'),
      requestedModel,
      servedModel,
      provider: inferModelProvider(servedModel),
      budgetAction,
      triggeredScope: toNullStr(r.triggered_scope) as EnforcementScope | null,
      wasDowngraded: budgetAction === 'DOWNGRADE',
      inputTokens,
      cachedInputTokens,
      outputTokens,
      thinkingTokens,
      costMicroUsd: usdToMicroUsd(estimatedUsd),
      estimatedUsd,
      cacheSavingsUsd,
      latencyMs: toNum(r.latency_ms),
      httpStatus: toNum(r.http_status, 200),
      authMethod: toNullStr(r.auth_method),
      errorCode: toNullStr(r.error_code),
      ttftMs: toOptNum(r.ttft_ms),
      budgetCheckMs: toOptNum(r.budget_check_ms),
      modelArmorMs: toOptNum(r.model_armor_ms),
      repoSlug: toNullStr(r.repo_slug),
      projectTag: toNullStr(r.project_tag),
      workflowType: toNullStr(r.workflow_type) as FinOpsWorkflowType | null,
      conversationId: toNullStr(r.conversation_id),
      effort: toNullStr(r.effort),
    };
  }

  private appendSocLookupHintClauses(
    clauses: string[],
    params: BqQueryParameter[],
    options?: SocAuditLookupOptions,
    midnightMarginMs = 0,
  ): void {
    const dayBounds = buildUtcDayBounds(options?.eventTs, midnightMarginMs);
    if (dayBounds) {
      clauses.push('event_ts >= @eventDayStart', 'event_ts < @eventDayEnd');
      params.push(
        {
          name: 'eventDayStart',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: dayBounds.fromIso },
        },
        {
          name: 'eventDayEnd',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: dayBounds.toIso },
        },
      );
    }
    const buId = options?.buId?.trim();
    if (buId) {
      clauses.push('bu_id = @buId');
      params.push({
        name: 'buId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: buId },
      });
    }
    const userEmail = options?.userEmail?.trim();
    if (userEmail) {
      clauses.push('user_email = @userEmail');
      params.push({
        name: 'userEmail',
        parameterType: { type: 'STRING' },
        parameterValue: { value: userEmail },
      });
    }
  }

  private mapBqSocAuditRow(
    r: Record<string, unknown>,
    options: { includeText: boolean; fallbackTraceId?: string },
  ): SocAuditEvent {
    const requestId = toStr(r.request_id);
    const verdict = toStr(r.model_armor_verdict, 'PASS') as ModelArmorVerdict;
    const rawPromptJson = toStr(r.redacted_prompt_json, '[]');
    const rawResponseText = toStr(r.redacted_response_text, '');
    const storedFindings = parseStoredSocFindings(r.detected_findings);
    return {
      auditId: `aud-${requestId}`,
      requestId,
      traceId: toStr(r.trace_id) || options.fallbackTraceId || '',
      eventTs: parseBqTimestamp(r.event_ts),
      userEmail: toStr(r.user_email),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      servedModel: toStr(r.served_model),
      modelArmorVerdict: verdict,
      detectedFindings:
        storedFindings ?? inferSocFindings(verdict, rawPromptJson, rawResponseText),
      redactedPromptJson: options.includeText ? rawPromptJson : '[]',
      redactedResponseText: options.includeText ? rawResponseText : '',
      clientIpHash: toNullStr(r.client_ip_hash),
      isTest: toBool(r.is_test),
      isEval: toBool(r.is_eval),
      testActorEmail: toNullStr(r.test_actor_email),
    };
  }

  public async getSocAuditByTraceId(
    traceId: string,
    options?: SocAuditLookupOptions,
  ): Promise<SocAuditEvent | null> {
    if (!this.socTable || !traceId.trim()) return null;
    const trimmedTraceId = traceId.trim();
    const includeText = options?.includeText !== false;
    const projectId = this.socTable.split('.')[0];
    const clauses = ['(trace_id = @traceId OR request_id = @traceId)'];
    const params: BqQueryParameter[] = [
      {
        name: 'traceId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: trimmedTraceId },
      },
    ];
    this.appendSocLookupHintClauses(clauses, params, options, 10 * 60_000);
    const textCols = includeText
      ? `,
        COALESCE(redacted_prompt_json, '[]') AS redacted_prompt_json,
        COALESCE(redacted_response_text, '') AS redacted_response_text`
      : '';
    const rows = await this.runSocQuery(
      projectId,
      (hasTestColumns) => `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        user_email,
        bu_id,
        team_id,
        served_model,
        COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
        detected_findings${textCols},
        client_ip_hash,
        ${hasTestColumns ? 'COALESCE(is_test, FALSE) AS is_test, COALESCE(is_eval, FALSE) AS is_eval, test_actor_email' : 'FALSE AS is_test, FALSE AS is_eval, CAST(NULL AS STRING) AS test_actor_email'}
      FROM \`${this.socTable}\`
      WHERE ${clauses.join(' AND ')}
      ORDER BY event_ts DESC
      LIMIT 1
    `,
      params,
      { surface: 'audit_soc_trace' },
    );
    if (rows.length === 0) return null;
    return this.mapBqSocAuditRow(rows[0], { includeText, fallbackTraceId: trimmedTraceId });
  }

  public async getSocAuditEventById(
    auditId: string,
    options?: SocAuditLookupOptions,
  ): Promise<SocAuditEvent | null> {
    if (!this.socTable || !auditId.trim()) return null;
    const rawId = auditId.trim();
    const requestId = rawId.startsWith('aud-') ? rawId.slice(4) : rawId;
    const includeText = options?.includeText !== false;
    const projectId = this.socTable.split('.')[0];
    const clauses = ['request_id = @requestId'];
    const params: BqQueryParameter[] = [
      {
        name: 'requestId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: requestId },
      },
    ];
    this.appendSocLookupHintClauses(clauses, params, options);
    const textCols = includeText
      ? `,
        COALESCE(redacted_prompt_json, '[]') AS redacted_prompt_json,
        COALESCE(redacted_response_text, '') AS redacted_response_text`
      : '';
    const rows = await this.runSocQuery(
      projectId,
      (hasTestColumns) => `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        user_email,
        bu_id,
        team_id,
        served_model,
        COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
        detected_findings${textCols},
        client_ip_hash,
        ${hasTestColumns ? 'COALESCE(is_test, FALSE) AS is_test, COALESCE(is_eval, FALSE) AS is_eval, test_actor_email' : 'FALSE AS is_test, FALSE AS is_eval, CAST(NULL AS STRING) AS test_actor_email'}
      FROM \`${this.socTable}\`
      WHERE ${clauses.join(' AND ')}
      ORDER BY event_ts DESC
      LIMIT 1
    `,
      params,
      { surface: includeText ? 'audit_soc_detail' : 'audit_soc_metadata' },
    );
    if (rows.length === 0) return null;
    return this.mapBqSocAuditRow(rows[0], { includeText });
  }

  public async listSocAuditEvents(filter?: {
    buId?: string;
    verdict?: ModelArmorVerdict;
    /** Only these findings, or all but these. */
    triage?: { ids: string[]; exclude: boolean };
    search?: string;
    sinceIso?: string;
    untilIso?: string;
    fromIso?: string;
    toIso?: string;
    limit?: number;
    maxLimit?: number;
    exportMode?: boolean;
    offset?: number;
    /** When true, also selects prompt/response text columns (defaults to false to avoid full-column scans). */
    includeText?: boolean;
    includeFullBody?: boolean;
    includeTest?: boolean;
    includeEval?: boolean;
  }): Promise<{ events: SocAuditEvent[]; total: number }> {
    if (!this.socTable) return { events: [], total: 0 };
    const projectId = this.socTable.split('.')[0];
    const includeText = filter?.includeText === true || filter?.includeFullBody === true;
    const clauses: string[] = [];
    const params: BqQueryParameter[] = [];

    if (filter?.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter?.verdict) {
      clauses.push('model_armor_verdict = @verdict');
      params.push({
        name: 'verdict',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.verdict },
      });
    }
    if (filter?.triage && filter.triage.ids.length === 0 && !filter.triage.exclude) return { events: [], total: 0 };
    if (filter?.triage && filter.triage.ids.length > 0) {
      clauses.push(
        `CONCAT('aud-', request_id) ${filter.triage.exclude ? 'NOT IN' : 'IN'} UNNEST(SPLIT(@triageIds, ','))`,
      );
      params.push({
        name: 'triageIds',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.triage.ids.join(',') },
      });
    }
    const effectiveFrom = filter?.fromIso ?? filter?.sinceIso;
    if (effectiveFrom) {
      clauses.push('event_ts >= @fromTs');
      params.push({
        name: 'fromTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: effectiveFrom },
      });
    }
    const effectiveTo = filter?.toIso ?? filter?.untilIso;
    if (effectiveTo) {
      clauses.push('event_ts <= @toTs');
      params.push({
        name: 'toTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: effectiveTo },
      });
    }
    if (filter?.search) {
      clauses.push(
        includeText
          ? '(LOWER(user_email) LIKE @search OR LOWER(served_model) LIKE @search OR LOWER(COALESCE(redacted_prompt_json, "")) LIKE @search OR LOWER(COALESCE(detected_findings, "")) LIKE @search OR LOWER(COALESCE(trace_id, "")) LIKE @search)'
          : '(LOWER(user_email) LIKE @search OR LOWER(served_model) LIKE @search OR LOWER(COALESCE(detected_findings, "")) LIKE @search OR LOWER(COALESCE(trace_id, "")) LIKE @search OR LOWER(request_id) LIKE @search)',
      );
      params.push({
        name: 'search',
        parameterType: { type: 'STRING' },
        parameterValue: { value: `%${filter.search.toLowerCase()}%` },
      });
    }

    const maxCap = filter?.exportMode
      ? 25_000
      : typeof filter?.maxLimit === 'number' && Number.isFinite(filter.maxLimit)
        ? Math.min(25_000, Math.max(1, Math.floor(filter.maxLimit)))
        : 500;
    const limit = Math.min(maxCap, Math.max(1, filter?.limit ?? 100));
    const offset = Math.max(0, filter?.offset ?? 0);
    params.push({
      name: 'limit',
      parameterType: { type: 'INT64' },
      parameterValue: { value: String(limit) },
    });
    params.push({
      name: 'offset',
      parameterType: { type: 'INT64' },
      parameterValue: { value: String(offset) },
    });

    const findingsExpr = includeText
      ? `COALESCE(
          NULLIF(detected_findings, ''),
          CASE
            WHEN COALESCE(model_armor_verdict, 'PASS') = 'PASS' THEN NULL
            ELSE ARRAY_TO_STRING(ARRAY(
              SELECT tag FROM UNNEST([
                IF(REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)SSN_REDACTED|US_SOCIAL_SECURITY_NUMBER'), 'US_SSN', NULL),
                IF(REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)CREDIT_CARD_REDACTED|CREDIT_CARD_NUMBER'), 'CREDIT_CARD', NULL),
                IF(REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)API_KEY_REDACTED|GCP_API_KEY|AUTH_TOKEN'), 'API_KEY_SECRET', NULL),
                IF(REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)EMAIL_REDACTED|EMAIL_ADDRESS'), 'EMAIL_ADDRESS', NULL),
                IF(REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)PHONE_REDACTED|PHONE_NUMBER'), 'PHONE_NUMBER', NULL)
              ]) AS tag WHERE tag IS NOT NULL
            ), ',')
          END
        ) AS detected_findings`
      : 'detected_findings';
    const textCols = includeText
      ? `,
        COALESCE(redacted_prompt_json, '[]') AS redacted_prompt_json,
        COALESCE(redacted_response_text, '') AS redacted_response_text`
      : '';

    const rows = await this.runSocQuery(
      projectId,
      (hasTestColumns) => {
        const activeClauses = [...clauses];
        if (hasTestColumns && filter?.includeTest === false) {
          activeClauses.push('COALESCE(is_test, FALSE) = FALSE');
        }
        if (hasTestColumns && filter?.includeEval === false) {
          activeClauses.push('COALESCE(is_eval, FALSE) = FALSE');
        }
        const where = activeClauses.length > 0 ? `WHERE ${activeClauses.join(' AND ')}` : '';
        return `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        user_email,
        bu_id,
        team_id,
        served_model,
        COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
        ${findingsExpr}${textCols},
        client_ip_hash,
        ${hasTestColumns ? 'COALESCE(is_test, FALSE) AS is_test, COALESCE(is_eval, FALSE) AS is_eval, test_actor_email' : 'FALSE AS is_test, FALSE AS is_eval, CAST(NULL AS STRING) AS test_actor_email'},
        COUNT(*) OVER() AS _total_count
      FROM \`${this.socTable}\`
      ${where}
      ORDER BY event_ts DESC
      LIMIT @limit OFFSET @offset
    `;
      },
      params,
      { surface: 'audit_soc_list' },
    );
    const total = rows.length > 0 ? toNum(rows[0]._total_count, rows.length) : 0;
    const events: SocAuditEvent[] = rows.map((r) => this.mapBqSocAuditRow(r, { includeText }));

    return { events, total };
  }

  /**
   * One grouped, 7-day partition-limited metadata-only query for Inbox security findings,
   * cached for 5 minutes (300s) with in-flight deduplication and a UTC day-bucketed key.
   * Never references prompt or response text columns in SQL. Excludes test and eval rows by default.
   */
  public async getGroupedSocFindingsLast7Days(options?: {
    buId?: string;
    now?: Date;
    includeTest?: boolean;
    includeEval?: boolean;
  }): Promise<GroupedSocFindingBucket[]> {
    if (!this.socTable) return [];
    const buId = options?.buId?.trim() || '';
    const includeTest = options?.includeTest === true;
    const includeEval = options?.includeEval === true;
    const nowMs = options?.now ? options.now.getTime() : this.now();
    const dayBucket = new Date(nowMs).toISOString().slice(0, 10);
    const cacheKey = `${buId || '__all__'}|t${includeTest ? '1' : '0'}|e${includeEval ? '1' : '0'}|${dayBucket}`;
    const cached = this.socFindingsCache.get(cacheKey);
    if (cached && nowMs >= cached.cachedAtMs && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    const existingInflight = this.socFindingsInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const minuteBucketMs = Math.floor(nowMs / 60_000) * 60_000;
    const sinceIso = new Date(minuteBucketMs - 7 * 86_400_000).toISOString();
    const job = (async (): Promise<GroupedSocFindingBucket[]> => {
      const projectId = this.socTable.split('.')[0];
      const baseClauses: string[] = [
        'event_ts >= @sinceTs',
        "model_armor_verdict IN ('MASKED', 'BLOCKED')",
      ];
      const params: BqQueryParameter[] = [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: sinceIso },
        },
      ];
      if (buId) {
        baseClauses.push('bu_id = @buId');
        params.push({
          name: 'buId',
          parameterType: { type: 'STRING' },
          parameterValue: { value: buId },
        });
      }

      const rows = await this.runSocQuery(
        projectId,
        (hasTestColumns) => {
          const activeClauses = [...baseClauses];
          if (hasTestColumns && !includeTest) {
            activeClauses.push('COALESCE(is_test, FALSE) = FALSE');
          }
          if (hasTestColumns && !includeEval) {
            activeClauses.push('COALESCE(is_eval, FALSE) = FALSE');
          }
          return `
        WITH recent AS (
          SELECT
            CONCAT('aud-', request_id) AS audit_id,
            event_ts,
            LOWER(TRIM(COALESCE(user_email, ''))) AS user_email,
            COALESCE(bu_id, '') AS bu_id,
            COALESCE(team_id, '') AS team_id,
            COALESCE(served_model, '') AS served_model,
            model_armor_verdict,
            ${hasTestColumns ? 'COALESCE(is_test, FALSE) AS is_test, COALESCE(is_eval, FALSE) AS is_eval, test_actor_email,' : 'FALSE AS is_test, FALSE AS is_eval, CAST(NULL AS STRING) AS test_actor_email,'}
            COALESCE(
              NULLIF(TRIM(SPLIT(REGEXP_REPLACE(COALESCE(detected_findings, ''), r'[\\[\\]"\\s]', ''), ',')[SAFE_OFFSET(0)]), ''),
              IF(model_armor_verdict = 'BLOCKED', 'MODEL_ARMOR_POLICY', 'MODEL_ARMOR_SDP')
            ) AS finding_code
          FROM \`${this.socTable}\`
          WHERE ${activeClauses.join(' AND ')}
        )
        SELECT
          user_email,
          ANY_VALUE(bu_id) AS bu_id,
          ANY_VALUE(team_id) AS team_id,
          finding_code,
          COUNT(*) AS total_count,
          COUNTIF(model_armor_verdict = 'BLOCKED') AS blocked_count,
          COUNTIF(model_armor_verdict != 'BLOCKED') AS masked_count,
          FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(event_ts), 'UTC') AS latest_event_ts,
          LOGICAL_OR(model_armor_verdict = 'BLOCKED') AS has_blocked,
          TO_JSON_STRING(ARRAY_AGG(audit_id ORDER BY event_ts DESC LIMIT 500)) AS audit_ids_json,
          TO_JSON_STRING(ARRAY_AGG(IF(model_armor_verdict = 'BLOCKED', audit_id, NULL) IGNORE NULLS ORDER BY event_ts DESC LIMIT 500)) AS blocked_audit_ids_json,
          TO_JSON_STRING(
            ARRAY_AGG(
              STRUCT(
                audit_id AS auditId,
                FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS eventTs,
                served_model AS servedModel,
                model_armor_verdict AS modelArmorVerdict,
                is_test AS isTest,
                is_eval AS isEval,
                test_actor_email AS testActorEmail
              )
              ORDER BY event_ts DESC
              LIMIT 200
            )
          ) AS records_json
        FROM recent
        WHERE user_email != ''
        GROUP BY user_email, finding_code
        ORDER BY has_blocked DESC, MAX(event_ts) DESC
        LIMIT 500
      `;
        },
        params,
        { surface: 'inbox_security' },
      );
      const mergedByKey = new Map<string, GroupedSocFindingBucket>();
      for (const r of rows) {
        const userEmail = toStr(r.user_email).trim().toLowerCase();
        if (!userEmail) continue;
        let auditIds: string[] = [];
        try {
          const parsed = JSON.parse(toStr(r.audit_ids_json, '[]')) as unknown;
          if (Array.isArray(parsed)) {
            auditIds = parsed.map((id) => String(id ?? '').trim()).filter(Boolean);
          }
        } catch {
          auditIds = [];
        }
        let blockedAuditIds: string[] | undefined;
        if (r.blocked_audit_ids_json !== undefined && r.blocked_audit_ids_json !== null) {
          try {
            const parsed = JSON.parse(toStr(r.blocked_audit_ids_json, '[]')) as unknown;
            if (Array.isArray(parsed)) {
              blockedAuditIds = parsed.map((id) => String(id ?? '').trim()).filter(Boolean);
            }
          } catch {
            blockedAuditIds = [];
          }
        }
        let records: GroupedSocFindingRecord[] = [];
        try {
          const parsed = JSON.parse(toStr(r.records_json, '[]')) as unknown;
          if (Array.isArray(parsed)) {
            records = parsed
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
              .map((item) => ({
                auditId: toStr(item.auditId ?? item.audit_id),
                eventTs: parseBqTimestamp(item.eventTs ?? item.event_ts),
                servedModel: toStr(item.servedModel ?? item.served_model),
                modelArmorVerdict: toStr(
                  item.modelArmorVerdict ?? item.model_armor_verdict,
                  'MASKED',
                ) as ModelArmorVerdict,
                ...(item.isTest !== undefined || item.is_test !== undefined
                  ? { isTest: toBool(item.isTest ?? item.is_test) }
                  : {}),
                ...(item.isEval !== undefined || item.is_eval !== undefined
                  ? { isEval: toBool(item.isEval ?? item.is_eval) }
                  : {}),
                ...(item.testActorEmail !== undefined || item.test_actor_email !== undefined
                  ? { testActorEmail: toNullStr(item.testActorEmail ?? item.test_actor_email) }
                  : {}),
              }))
              .filter((rec) => Boolean(rec.auditId));
          }
        } catch {
          records = [];
        }
        if (auditIds.length === 0 && records.length > 0) {
          auditIds = records.map((rec) => rec.auditId);
        }
        const findingCode = normalizeSecurityFindingCode(toStr(r.finding_code));
        const rowCount = Math.max(auditIds.length, Math.round(toNum(r.total_count)));
        const rowBlockedCount =
          r.blocked_count !== undefined && r.blocked_count !== null
            ? Math.max(0, Math.round(toNum(r.blocked_count)))
            : undefined;
        const rowMaskedCount =
          r.masked_count !== undefined && r.masked_count !== null
            ? Math.max(0, Math.round(toNum(r.masked_count)))
            : undefined;
        const rowLatestTs = parseBqTimestamp(r.latest_event_ts);
        const rowHasBlocked = toBool(r.has_blocked);
        const rowBuId = toStr(r.bu_id);
        const rowTeamId = toStr(r.team_id);

        const bucketKey = `${userEmail}:${findingCode}`;
        const existing = mergedByKey.get(bucketKey);
        if (!existing) {
          mergedByKey.set(bucketKey, {
            userEmail,
            buId: rowBuId,
            teamId: rowTeamId,
            findingCode,
            totalCount: rowCount,
            ...(rowBlockedCount !== undefined ? { blockedCount: rowBlockedCount } : {}),
            ...(rowMaskedCount !== undefined ? { maskedCount: rowMaskedCount } : {}),
            latestEventTs: rowLatestTs,
            hasBlocked: rowHasBlocked,
            auditIds,
            ...(blockedAuditIds !== undefined ? { blockedAuditIds } : {}),
            records,
          });
        } else {
          const mergedAuditIds = Array.from(new Set([...existing.auditIds, ...auditIds])).slice(0, 500);
          const mergedBlockedAuditIds =
            existing.blockedAuditIds !== undefined || blockedAuditIds !== undefined
              ? Array.from(new Set([...(existing.blockedAuditIds ?? []), ...(blockedAuditIds ?? [])])).slice(0, 500)
              : undefined;
          const recordsById = new Map<string, GroupedSocFindingRecord>();
          for (const rec of existing.records) recordsById.set(rec.auditId, rec);
          for (const rec of records) {
            if (!recordsById.has(rec.auditId)) recordsById.set(rec.auditId, rec);
          }
          const mergedRecords = Array.from(recordsById.values())
            .sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs))
            .slice(0, 200);
          const latestEventTs =
            Date.parse(rowLatestTs) > Date.parse(existing.latestEventTs)
              ? rowLatestTs
              : existing.latestEventTs;
          const mergedBlockedCount =
            existing.blockedCount !== undefined || rowBlockedCount !== undefined
              ? (existing.blockedCount ?? 0) + (rowBlockedCount ?? 0)
              : undefined;
          const mergedMaskedCount =
            existing.maskedCount !== undefined || rowMaskedCount !== undefined
              ? (existing.maskedCount ?? 0) + (rowMaskedCount ?? 0)
              : undefined;
          mergedByKey.set(bucketKey, {
            userEmail,
            buId: existing.buId || rowBuId,
            teamId: existing.teamId || rowTeamId,
            findingCode,
            totalCount: Math.max(mergedAuditIds.length, existing.totalCount + rowCount),
            ...(mergedBlockedCount !== undefined ? { blockedCount: mergedBlockedCount } : {}),
            ...(mergedMaskedCount !== undefined ? { maskedCount: mergedMaskedCount } : {}),
            latestEventTs,
            hasBlocked: existing.hasBlocked || rowHasBlocked,
            auditIds: mergedAuditIds,
            ...(mergedBlockedAuditIds !== undefined ? { blockedAuditIds: mergedBlockedAuditIds } : {}),
            records: mergedRecords,
          });
        }
      }

      const buckets: GroupedSocFindingBucket[] = Array.from(mergedByKey.values()).sort((a, b) => {
        if (a.hasBlocked !== b.hasBlocked) return a.hasBlocked ? -1 : 1;
        return Date.parse(b.latestEventTs) - Date.parse(a.latestEventTs);
      });

      const completedAtMs = options?.now ? nowMs : this.now();
      this.socFindingsCache.set(cacheKey, {
        cachedAtMs: nowMs,
        expiresAtMs: completedAtMs + BQ_SOC_FINDINGS_CACHE_TTL_MS,
        value: buckets,
      });
      return buckets;
    })().finally(() => {
      this.socFindingsInflight.delete(cacheKey);
    });

    this.socFindingsInflight.set(cacheKey, job);
    return job;
  }

  /** Runs one chart query. The same question within the cache time is asked only once. */
  private runSeries(
    table: string,
    query: SeriesQuery,
    options?: BqQueryOptions,
  ): Promise<Array<Record<string, unknown>>> {
    const nowMs = this.now();
    const cacheKey = JSON.stringify([query.sql, query.params.map((p) => p.value)]);
    const cached = this.seriesCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) return cached.value;
    for (const [key, entry] of this.seriesCache) {
      if (nowMs >= entry.expiresAtMs) this.seriesCache.delete(key);
    }
    const value = this.runQuery(
      table.split('.')[0],
      query.sql,
      query.params.map((p, i) => ({
        name: `p${i + 1}`,
        parameterType: { type: p.type === 'timestamp' ? 'TIMESTAMP' : 'STRING' },
        parameterValue: { value: p.value },
      })),
      options,
    );
    this.seriesCache.set(cacheKey, { expiresAtMs: nowMs + BQ_SUMMARY_CACHE_TTL_MS, value });
    value.catch(() => this.seriesCache.delete(cacheKey));
    return value;
  }

  public async getSpendGroups(
    filter: BigQuerySeriesFilter,
    groupBy: readonly SpendGroupKey[],
    timeZone?: string,
  ): Promise<SpendGroupRow[]> {
    if (!this.finopsTable) return [];
    const table = `\`${this.finopsTable}\``;
    const tz = normalizeIanaTimeZone(timeZone);
    const query = buildBqSeriesQuery((addParam) => {
      const columns = groupBy.map((key) =>
        key === 'day'
          ? `FORMAT_DATE('%Y-%m-%d', DATE(event_ts, ${addParam(tz)})) AS usage_date`
          : `${BQ_SPEND_GROUP_COLUMNS[key]} AS ${BQ_SPEND_GROUP_COLUMNS[key]}`,
      );
      const select = [
        ...columns,
        'COUNT(*) AS req_count',
        'SUM(COALESCE(estimated_usd, 0)) AS spend_usd',
      ].join(',\n                ');
      const groups = groupBy.map((_, i) => String(i + 1)).join(', ');
      return `SELECT ${select}
         FROM ${table}
         WHERE ${bqSeriesUsageClauses(filter, addParam)}${groups ? `\n         GROUP BY ${groups}` : ''}`;
    });
    return toSpendGroups(await this.runSeries(this.finopsTable, query, { surface: 'series_spend' }));
  }

  public async getOutcomeGroups(
    filter: BigQuerySeriesFilter,
    grouping: OutcomeGrouping,
    timeZone?: string,
  ): Promise<OutcomeGroupRow[]> {
    if (!this.finopsTable) return [];
    const table = `\`${this.finopsTable}\``;
    const tz = normalizeIanaTimeZone(timeZone);
    const query = buildBqSeriesQuery((addParam) => {
      const key =
        grouping.by === 'day'
          ? `FORMAT_DATE('%Y-%m-%d', DATE(event_ts, ${addParam(tz)}))`
          : `DIV(UNIX_SECONDS(event_ts) - ${Math.floor(grouping.firstHourMs / 1000)}, 3600)`;
      const outcomeSql = `CASE
                  WHEN COALESCE(http_status, 200) >= 500 THEN 'failed'
                  WHEN COALESCE(http_status, 200) = 400 AND STARTS_WITH(COALESCE(triggered_scope, ''), 'model_armor') THEN 'protected'
                  WHEN COALESCE(budget_action, 'ALLOW') = 'BLOCK' THEN 'stopped'
                  WHEN COALESCE(http_status, 200) >= 400 THEN 'other'
                  WHEN COALESCE(budget_action, 'ALLOW') = 'DOWNGRADE' THEN 'cheaper'
                  ELSE 'answered'
                END`;
      const requests = `SELECT ${key} AS bucket,
                ${outcomeSql} AS outcome,
                CASE WHEN latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'
                     THEN latency_ms END AS ms
         FROM ${table}
         WHERE ${bqSeriesUsageClauses(filter, addParam)}`;
      const counts = BQ_OUTCOMES.map(
        (o) => `SUM(CASE WHEN outcome = '${o}' THEN 1 ELSE 0 END) AS ${o}_count`,
      ).join(',\n              ');
      return `SELECT bucket,
              ${counts},
              APPROX_QUANTILES(ms, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_ms,
              APPROX_QUANTILES(ms, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_ms
       FROM (
         ${requests}
       ) requests
       GROUP BY bucket`;
    });
    return toOutcomeGroups(
      await this.runSeries(this.finopsTable, query, { surface: 'series_outcomes' }),
    );
  }

  public async getWeekHours(
    filter: BigQuerySeriesFilter,
    timeZone?: string,
  ): Promise<ExtendedWeekHourRow[]> {
    if (!this.finopsTable) return [];
    const table = `\`${this.finopsTable}\``;
    const tz = normalizeIanaTimeZone(timeZone);
    const query = buildBqSeriesQuery(
      (addParam) => `SELECT MOD(EXTRACT(DAYOFWEEK FROM event_ts AT TIME ZONE ${addParam(tz)}) + 5, 7) AS week_day,
                EXTRACT(HOUR FROM event_ts AT TIME ZONE ${addParam(tz)}) AS hr,
                COUNT(*) AS req_count,
                ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS cost_usd,
                SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)) AS total_tokens,
                APPROX_QUANTILES(IF(latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK', latency_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms
         FROM ${table}
         WHERE ${bqSeriesUsageClauses(filter, addParam)}
         GROUP BY 1, 2`,
    );
    const rows = await this.runSeries(this.finopsTable, query, { surface: 'series_week_hours' });
    return rows.map((r) => ({
      weekday: toNum(r.week_day),
      hour: toNum(r.hr),
      requestCount: Math.round(toNum(r.req_count)),
      costUsd: round6(Math.max(0, toNum(r.cost_usd))),
      totalTokens: Math.round(Math.max(0, toNum(r.total_tokens))),
      p95LatencyMs: toOptNum(r.p95_latency_ms) !== null ? Math.round(toNum(r.p95_latency_ms)) : null,
    }));
  }

  /**
   * Builds full 7x24 matrices (`grid`, `costGrid`, `tokensGrid`, `p95LatencyGrid`)
   * from push-down `getWeekHours` aggregation.
   */
  public async getWeekHoursMatrices(
    filter: BigQuerySeriesFilter,
    timeZone?: string,
  ): Promise<WeekHours> {
    const tz = normalizeIanaTimeZone(timeZone);
    const rows = await this.getWeekHours(filter, tz);
    const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    const costGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    const tokensGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    const p95LatencyGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    for (const r of rows) {
      if (grid[r.weekday]?.[r.hour] === undefined) continue;
      grid[r.weekday][r.hour] += r.requestCount;
      costGrid[r.weekday][r.hour] = round6(costGrid[r.weekday][r.hour] + r.costUsd);
      tokensGrid[r.weekday][r.hour] += r.totalTokens;
      if (r.p95LatencyMs !== null) {
        p95LatencyGrid[r.weekday][r.hour] = Math.max(p95LatencyGrid[r.weekday][r.hour], r.p95LatencyMs);
      }
    }
    return {
      timezone: tz,
      grid,
      costGrid,
      tokensGrid,
      p95LatencyGrid,
    };
  }

  /**
   * Push-down grouped prompt-length rows (`bucketId` × `servedModel`) for 1-to-1 parity
   * with `ControlPlaneRepository.getPromptLengthGroups` (45s TTL + single-flight).
   */
  public async getPromptLengthGroups(
    filter: BigQuerySeriesFilter,
  ): Promise<PromptLengthGroupRow[]> {
    if (!this.finopsTable) return [];
    if (filter.userIds && filter.userIds.length === 0) return [];
    const cacheKey = JSON.stringify(filter);
    return this.getOrLoadCached(
      this.promptLengthGroupsCache,
      this.promptLengthGroupsInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
        const userIdsClause =
          filter.userIds && filter.userIds.length > 0
            ? ` AND user_id IN UNNEST(SPLIT(@seriesUserIdsCsv, ','))`
            : '';
        if (filter.userIds && filter.userIds.length > 0) {
          params.push({
            name: 'seriesUserIdsCsv',
            parameterType: { type: 'STRING' },
            parameterValue: { value: filter.userIds.join(',') },
          });
        }
        const sql = `
          SELECT
            served_model,
            CASE
              WHEN COALESCE(input_tokens, 0) <= 100000 THEN 'le_100k'
              WHEN COALESCE(input_tokens, 0) <= 200000 THEN '100k_200k'
              WHEN COALESCE(input_tokens, 0) <= 272000 THEN '200k_272k'
              ELSE 'gt_272k'
            END AS bucket_id,
            COUNT(*) AS req_count,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS cost_usd,
            COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens
          FROM \`${this.finopsTable}\`
          WHERE ${where}${userIdsClause}
          GROUP BY 1, 2
        `;
        const rows = await this.runQuery(projectId, sql, params);
        return rows.map((r) => {
          const rawId = toStr(r.bucket_id);
          const bucketId: PromptLengthTierId =
            rawId === 'gt_272k' || rawId === '200k_272k' || rawId === '100k_200k'
              ? rawId
              : 'le_100k';
          return {
            bucketId,
            servedModel: toStr(r.served_model),
            requestCount: Math.max(0, Math.round(toNum(r.req_count))),
            costUsd: Math.max(0, toNum(r.cost_usd)),
            inputTokens: Math.max(0, Math.round(toNum(r.input_tokens))),
          };
        });
      },
    );
  }

  /**
   * Push-down 4-tier prompt-length distribution (`le_100k`, `100k_200k`, `200k_272k`, `gt_272k`)
   * with per-bucket long-context surcharge and past-price-step rollup (45s TTL + single-flight).
   */
  public async getPromptLengths(
    filter: BigQuerySeriesFilter,
    options?: { catalogById?: Map<string, ModelCatalogEntry> },
  ): Promise<PromptLengths> {
    const emptyBuckets = (): PromptLengthGranularBucket[] => [
      { id: 'le_100k', label: '<= 100k', requests: 0, costUsd: 0, surchargeUsd: 0 },
      { id: '100k_200k', label: '100k-200k', requests: 0, costUsd: 0, surchargeUsd: 0 },
      { id: '200k_272k', label: '200k-272k', requests: 0, costUsd: 0, surchargeUsd: 0 },
      { id: 'gt_272k', label: '> 272k', requests: 0, costUsd: 0, surchargeUsd: 0 },
    ];
    if (!this.finopsTable) {
      const buckets = emptyBuckets();
      return { buckets, pastPriceStep: { requests: 0, costUsd: 0 }, granularBuckets: buckets };
    }
    const cacheKey = JSON.stringify({
      filter,
      catalogKeys: options?.catalogById ? Array.from(options.catalogById.keys()).sort() : [],
    });
    return this.getOrLoadCached(
      this.promptLengthsCache,
      this.promptLengthsInflight,
      cacheKey,
      async () => {
        const groups = await this.getPromptLengthGroups(filter);
        const buckets = emptyBuckets();
        const byId = new Map(buckets.map((b) => [b.id, b]));
        let pastRequests = 0;
        let pastCostUsd = 0;

        for (const g of groups) {
          const target = byId.get(g.bucketId);
          if (!target) continue;
          const { entry } = resolveModelMeta(g.servedModel, options?.catalogById);
          const surchargeUsd = computeLongContextSurchargeUsd(g.costUsd, entry, g.bucketId);
          target.requests += g.requestCount;
          target.costUsd = round6(target.costUsd + g.costUsd);
          target.surchargeUsd = round6(target.surchargeUsd + surchargeUsd);
          if (entry && entry.longContextMultiplier > 1 && isBucketPastPriceStep(g.bucketId, entry.longContextThreshold)) {
            pastRequests += g.requestCount;
            pastCostUsd += g.costUsd;
          }
        }

        return {
          buckets,
          pastPriceStep: {
            requests: pastRequests,
            costUsd: round6(pastCostUsd),
          },
          granularBuckets: buckets.map((b) => ({ ...b })),
        };
      },
    );
  }

  /**
   * Push-down daily settled spend stacked by canonical model (`spend_by_model_day`),
   * supporting both `(filter, days, timeZone)` (`ControlPlaneRepository` parity) and
   * `(filter, timeZone, options)` call signatures (45s TTL + single-flight).
   */
  public async getSpendByModelDay(
    filter: BigQuerySeriesFilter,
    daysOrTimeZone?: readonly string[] | string,
    timeZoneOrOptions?:
      | string
      | { catalogById?: Map<string, ModelCatalogEntry>; days?: readonly string[] },
    extraOptions?: { catalogById?: Map<string, ModelCatalogEntry> },
  ): Promise<SpendByModelDaySeries> {
    const isDaysArray = Array.isArray(daysOrTimeZone);
    const suppliedDays: readonly string[] | undefined = isDaysArray
      ? daysOrTimeZone
      : typeof timeZoneOrOptions === 'object' && timeZoneOrOptions !== null
        ? timeZoneOrOptions.days
        : undefined;
    const rawTimeZone: string | undefined = isDaysArray
      ? typeof timeZoneOrOptions === 'string'
        ? timeZoneOrOptions
        : undefined
      : typeof daysOrTimeZone === 'string'
        ? daysOrTimeZone
        : undefined;
    const catalogById =
      extraOptions?.catalogById ??
      (typeof timeZoneOrOptions === 'object' && timeZoneOrOptions !== null
        ? timeZoneOrOptions.catalogById
        : undefined);

    if (!this.finopsTable) {
      return { days: suppliedDays ? [...suppliedDays] : [], models: [] };
    }
    const tz = normalizeIanaTimeZone(rawTimeZone);
    const cacheKey = JSON.stringify({ filter, tz, days: suppliedDays ?? null });
    return this.getOrLoadCached(
      this.spendByModelDayCache,
      this.spendByModelDayInflight,
      cacheKey,
      async () => {
        if (filter.userIds && filter.userIds.length === 0) {
          return { days: suppliedDays ? [...suppliedDays] : [], models: [] };
        }
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
        params.push({ name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } });
        const userIdsClause =
          filter.userIds && filter.userIds.length > 0
            ? ` AND user_id IN UNNEST(SPLIT(@seriesUserIdsCsv, ','))`
            : '';
        if (filter.userIds && filter.userIds.length > 0) {
          params.push({
            name: 'seriesUserIdsCsv',
            parameterType: { type: 'STRING' },
            parameterValue: { value: filter.userIds.join(',') },
          });
        }
        const sql = `
          SELECT
            FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
            served_model,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}${userIdsClause}
          GROUP BY 1, 2
          ORDER BY 1 ASC
        `;
        const rows = await this.runQuery(projectId, sql, params);
        const daySet = new Set<string>(suppliedDays ?? []);
        const byModel = new Map<
          string,
          { displayName: string; provider: string; byDay: Map<string, number> }
        >();

        for (const r of rows) {
          const day = toStr(r.usage_date);
          const usd = Math.max(0, toNum(r.total_usd));
          if (!day || usd <= 0) continue;
          if (!suppliedDays) daySet.add(day);
          const meta = resolveModelMeta(toStr(r.served_model), catalogById);
          let entry = byModel.get(meta.modelId);
          if (!entry) {
            entry = {
              displayName: meta.displayName,
              provider: meta.provider,
              byDay: new Map(),
            };
            byModel.set(meta.modelId, entry);
          }
          entry.byDay.set(day, (entry.byDay.get(day) ?? 0) + usd);
        }

        const days = suppliedDays ? [...suppliedDays] : Array.from(daySet).sort();
        const models: SpendByModelDayModelRow[] = Array.from(byModel.entries())
          .map(([modelId, info]) => {
            const dailyUsd = days.map((d) => round6(info.byDay.get(d) ?? 0));
            const totalUsd = round6(dailyUsd.reduce((acc, v) => acc + v, 0));
            return {
              modelId,
              displayName: info.displayName,
              provider: info.provider,
              totalUsd,
              dailyUsd,
            };
          })
          .filter((m) => m.totalUsd > 0)
          .sort((a, b) => b.totalUsd - a.totalUsd || a.modelId.localeCompare(b.modelId));

        return { days, models };
      },
    );
  }

  public async getFindingGroups(
    filter: FindingFilter,
    timeZone?: string,
  ): Promise<FindingGroupRow[]> {
    if (!this.socTable) return [];
    const table = `\`${this.socTable}\``;
    const runWith = (effective: FindingFilter) =>
      this.runSeries(
        this.socTable!,
        findingsQuery(BIGQUERY_SERIES, table, 'detected_findings', effective, timeZone),
        { kind: 'audit', surface: 'audit_soc_findings' },
      );
    const legacyFilter: FindingFilter = { ...filter, includeTest: true, includeEval: true };
    if (this.now() < this.socTestColumnsMissingUntilMs) {
      return toFindingGroups(await runWith(legacyFilter));
    }
    try {
      return toFindingGroups(await runWith(filter));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unrecognized name|not found inside/i.test(msg) && /\b(is_test|is_eval)\b/i.test(msg)) {
        this.socTestColumnsMissingUntilMs = this.now() + EFFORT_COLUMN_RECHECK_MS;
        return toFindingGroups(await runWith(legacyFilter));
      }
      throw err;
    }
  }

  /**
   * Computes rolling Gateway SLO metrics (reliability, p50/p95 latency & TTFT, stage overhead, auth split)
   * over the requested lookback window from Plane A BigQuery FinOps (45s TTL + single-flight).
   */
  public async getGatewaySloSummary(
    sinceIso: string,
    scopeOrWindowHours: number | BigQueryGatewaySloScopeOptions = 24,
  ): Promise<ExtendedGatewaySloSummary> {
    const scopeOpts: BigQueryGatewaySloScopeOptions =
      typeof scopeOrWindowHours === 'number'
        ? { windowHours: scopeOrWindowHours }
        : (scopeOrWindowHours ?? {});
    const windowHours = Math.max(1, Math.round(scopeOpts.windowHours ?? 24));
    const empty: ExtendedGatewaySloSummary = {
      windowHours,
      totalRequests: 0,
      successCount: 0,
      successRatePct: 100,
      availabilityPct: 100,
      success2xxSharePct: 100,
      governanceBlocksCount: 0,
      error5xxCount: 0,
      budgetBlock429Count: 0,
      policyBlock403Count: 0,
      modelArmorBlock400Count: 0,
      downgradeCount: 0,
      p50LatencyMs: null,
      p95LatencyMs: null,
      p50TtftMs: null,
      p95TtftMs: null,
      avgBudgetCheckMs: null,
      avgModelArmorMs: null,
      authMethodCounts: {},
    };
    if (!this.finopsTable) return empty;
    const cacheKey = JSON.stringify({
      sinceIso,
      windowHours,
      orgId: scopeOpts.orgId ?? null,
      buId: scopeOpts.buId ?? null,
      teamId: scopeOpts.teamId ?? null,
      userId: scopeOpts.userId ?? null,
    });
    return this.getOrLoadCached(this.gatewaySloCache, this.gatewaySloInflight, cacheKey, async () => {
      const projectId = this.finopsTable.split('.')[0];
      const clauses: string[] = ['event_ts >= @sinceTs'];
      const params: BqQueryParameter[] = [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: sinceIso },
        },
      ];
      if (scopeOpts.orgId) {
        clauses.push('org_id = @orgId');
        params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: scopeOpts.orgId } });
      }
      if (scopeOpts.buId) {
        clauses.push('bu_id = @buId');
        params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: scopeOpts.buId } });
      }
      if (scopeOpts.teamId) {
        clauses.push('team_id = @teamId');
        params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: scopeOpts.teamId } });
      }
      if (scopeOpts.userId) {
        clauses.push('user_id = @userId');
        params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: scopeOpts.userId } });
      }
      const whereSql = clauses.join(' AND ');

      const sloSql = `
        SELECT
          COUNT(*) AS total_requests,
          COUNTIF(COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300) AS success_count,
          COUNTIF(COALESCE(http_status, 200) >= 500) AS error_5xx_count,
          COUNTIF(COALESCE(http_status, 200) = 429 OR (budget_action = 'BLOCK' AND COALESCE(http_status, 200) < 400)) AS budget_block_429_count,
          COUNTIF(COALESCE(http_status, 200) = 403) AS policy_block_403_count,
          COUNTIF(COALESCE(http_status, 200) = 400) AS model_armor_block_400_count,
          COUNTIF(budget_action = 'DOWNGRADE') AS downgrade_count,
          APPROX_QUANTILES(IF(COALESCE(latency_ms, 0) > 0, latency_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_latency_ms,
          APPROX_QUANTILES(IF(COALESCE(latency_ms, 0) > 0, latency_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
          APPROX_QUANTILES(IF(ttft_ms IS NOT NULL AND ttft_ms >= 0, ttft_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_ttft_ms,
          APPROX_QUANTILES(IF(ttft_ms IS NOT NULL AND ttft_ms >= 0, ttft_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_ttft_ms,
          ROUND(AVG(IF(budget_check_ms IS NOT NULL AND budget_check_ms >= 0, budget_check_ms, NULL)), 1) AS avg_budget_check_ms,
          ROUND(AVG(IF(model_armor_ms IS NOT NULL AND model_armor_ms >= 0, model_armor_ms, NULL)), 1) AS avg_model_armor_ms,
          COUNTIF(model_armor_ms > 0 AND COALESCE(error_code, '') != 'MODEL_ARMOR_UNAVAILABLE') AS model_armor_checks_count,
          COUNTIF(error_code = 'MODEL_ARMOR_UNAVAILABLE') AS model_armor_failures_count
        FROM \`${this.finopsTable}\`
        WHERE ${whereSql}
      `;

      const authSql = `
        SELECT
          COALESCE(NULLIF(auth_method, ''), 'virtual_key') AS auth_method,
          COUNT(*) AS req_count
        FROM \`${this.finopsTable}\`
        WHERE ${whereSql}
        GROUP BY 1
      `;

      const [sloRows, authRows] = await Promise.all([
        this.runQuery(projectId, sloSql, params),
        this.runQuery(projectId, authSql, params).catch(() => []),
      ]);

      const r = sloRows[0];
      if (!r) return empty;
      const totalRequests = Math.round(toNum(r.total_requests));
      const successCount = Math.round(toNum(r.success_count));
      const error5xxCount = Math.round(toNum(r.error_5xx_count));
      const budgetBlock429Count = Math.round(toNum(r.budget_block_429_count));
      const policyBlock403Count = Math.round(toNum(r.policy_block_403_count));
      const modelArmorBlock400Count = Math.round(toNum(r.model_armor_block_400_count));
      const availabilityPct =
        totalRequests > 0
          ? Number((((totalRequests - error5xxCount) / totalRequests) * 100).toFixed(2))
          : 100;
      const success2xxSharePct =
        totalRequests > 0 ? Number(((successCount / totalRequests) * 100).toFixed(2)) : 100;
      const governanceBlocksCount =
        budgetBlock429Count + policyBlock403Count + modelArmorBlock400Count;
      const authMethodCounts: Record<string, number> = {};
      for (const ar of authRows) {
        const k = toStr(ar.auth_method, 'virtual_key');
        authMethodCounts[k] = Math.round(toNum(ar.req_count));
      }

      return {
        windowHours,
        totalRequests,
        successCount,
        successRatePct: availabilityPct,
        availabilityPct,
        success2xxSharePct,
        governanceBlocksCount,
        error5xxCount,
        budgetBlock429Count,
        policyBlock403Count,
        modelArmorBlock400Count,
        downgradeCount: Math.round(toNum(r.downgrade_count)),
        p50LatencyMs: toOptNum(r.p50_latency_ms),
        p95LatencyMs: toOptNum(r.p95_latency_ms),
        p50TtftMs: toOptNum(r.p50_ttft_ms),
        p95TtftMs: toOptNum(r.p95_ttft_ms),
        avgBudgetCheckMs: toOptNum(r.avg_budget_check_ms),
        avgModelArmorMs: toOptNum(r.avg_model_armor_ms),
        modelArmorChecksCount: Math.round(toNum(r.model_armor_checks_count)),
        modelArmorFailuresCount: Math.round(toNum(r.model_armor_failures_count)),
        authMethodCounts,
      };
    });
  }

  /**
   * Queries per-model long-context cliff exposure (>100k / >200k / >272k) and HTTP friction counts
   * (`400`, `403`, `429`, `499`, `5xx`) directly from Plane A `ag_finops.inference_usage_events`.
   */
  public async getEfficiencyAndFrictionSignals(
    filter: UsageAnalyticsFilter,
  ): Promise<EfficiencySignalRow[]> {
    if (!this.finopsTable) return [];
    const cacheKey = JSON.stringify(filter);
    const nowMs = this.now();
    const cached = this.efficiencySignalCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }

    const projectId = this.finopsTable.split('.')[0];
    const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      },
    ];
    if (filter.untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({
        name: 'untilTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.untilIso },
      });
    }
    if (filter.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter.modelId) {
      clauses.push('(served_model = @modelId OR requested_model = @modelId)');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter.clientSurface) {
      clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }

    const sql = `
      SELECT
        served_model,
        requested_model,
        COUNT(*) AS req_count,
        COUNTIF(COALESCE(input_tokens, 0) > 100000) AS over_100k_reqs,
        SUM(IF(COALESCE(input_tokens, 0) > 100000, COALESCE(estimated_usd, 0), 0)) AS over_100k_usd,
        COUNTIF(COALESCE(input_tokens, 0) > 200000) AS over_200k_reqs,
        SUM(IF(COALESCE(input_tokens, 0) > 200000, COALESCE(estimated_usd, 0), 0)) AS over_200k_usd,
        COUNTIF(COALESCE(input_tokens, 0) > 272000) AS over_272k_reqs,
        SUM(IF(COALESCE(input_tokens, 0) > 272000, COALESCE(estimated_usd, 0), 0)) AS over_272k_usd,
        SUM(COALESCE(estimated_usd, 0)) AS total_usd,
        COUNTIF(COALESCE(http_status, 200) = 400) AS s400,
        COUNTIF(COALESCE(http_status, 200) = 403) AS s403,
        COUNTIF(COALESCE(http_status, 200) = 429 OR (budget_action = 'BLOCK' AND COALESCE(http_status, 200) < 400)) AS s429,
        COUNTIF(COALESCE(http_status, 200) = 499) AS s499,
        COUNTIF(COALESCE(http_status, 200) >= 500) AS s5xx,
        SUM(COALESCE(input_tokens, 0)) AS total_input_tokens
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
      GROUP BY 1, 2
    `;

    const rows = await this.runQuery(projectId, sql, params);
    const result: EfficiencySignalRow[] = rows.map((r) => ({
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
    this.efficiencySignalCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
      value: result,
    });
    return result;
  }

  /**
   * Detects hourly runaway agentic loop bursts (high hourly spend, high request velocity,
   * bloated >120k input context loops, or retry storms) directly from Plane A BigQuery FinOps.
   */
  public async getRunawayBurstOutliers(
    filter: UsageAnalyticsFilter,
    thresholds: RunawayBurstThresholdOptions,
  ): Promise<RawRunawayBurstRow[]> {
    if (!this.finopsTable) return [];
    const cacheKey = JSON.stringify({ filter, thresholds });
    const nowMs = this.now();
    const cached = this.runawayBurstCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }

    const projectId = this.finopsTable.split('.')[0];
    const limit = Math.max(1, Math.min(50, Math.floor(thresholds.limit ?? 20)));
    const clauses: string[] = ['event_ts >= @sinceTs', ...EXCLUDE_MODEL_CHECKS_CLAUSES];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.sinceIso },
      },
      {
        name: 'minReq',
        parameterType: { type: 'INT64' },
        parameterValue: { value: String(Math.max(1, Math.floor(thresholds.minHourlyRequests))) },
      },
      {
        name: 'minUsdMicro',
        parameterType: { type: 'INT64' },
        parameterValue: { value: String(Math.max(1, Math.round(thresholds.minHourlyUsd * 1_000_000))) },
      },
      {
        name: 'rowLimit',
        parameterType: { type: 'INT64' },
        parameterValue: { value: String(limit) },
      },
    ];
    if (filter.untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({
        name: 'untilTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: filter.untilIso },
      });
    }
    if (filter.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter.modelId) {
      clauses.push('(served_model = @modelId OR requested_model = @modelId)');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter.clientSurface) {
      clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }

    const sql = `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:00:00Z', TIMESTAMP_TRUNC(event_ts, HOUR, 'UTC'), 'UTC') AS hour_iso,
        user_id,
        user_email,
        bu_id,
        team_id,
        COUNT(*) AS req_count,
        ROUND(SUM(COALESCE(estimated_usd, 0)), 4) AS spend_usd,
        ROUND(AVG(COALESCE(input_tokens, 0))) AS avg_input_tokens,
        COUNTIF(COALESCE(http_status, 200) >= 400) AS error_count,
        APPROX_TOP_COUNT(served_model, 1)[SAFE_OFFSET(0)].value AS top_model,
        ANY_VALUE(NULLIF(trace_id, '')) AS sample_trace_id
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
      GROUP BY 1, 2, 3, 4, 5
      HAVING SUM(COALESCE(estimated_usd, 0)) * 1000000 >= @minUsdMicro
          OR COUNT(*) >= @minReq
          OR (AVG(COALESCE(input_tokens, 0)) >= 120000 AND COUNT(*) >= 5)
          OR COUNTIF(COALESCE(http_status, 200) >= 400) >= 15
      ORDER BY spend_usd DESC, req_count DESC
      LIMIT @rowLimit
    `;

    const rows = await this.runQuery(projectId, sql, params);
    const result: RawRunawayBurstRow[] = rows.map((r) => ({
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
    this.runawayBurstCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
      value: result,
    });
    return result;
  }

  /**
   * Queries real GCP Cloud Billing Export daily Vertex AI & Partner AI net USD when configured.
   * Supports multi-project reconciliation across FinOps + distinct catalog `vertexProject` IDs,
   * includes Cloud Marketplace / Partner AI SKUs (Anthropic / Claude / Model Garden), and caches
   * results for 5 minutes. Returns `null` when no billing export table is configured.
   */
  public async getBillingReconciliation(
    sinceDate: string,
    overrideTableFqn?: string | null,
    options?: { projectIds?: readonly string[] },
  ): Promise<Map<string, number> | null> {
    const candidate = (overrideTableFqn ?? this.defaultBillingTable ?? '').trim();
    if (!candidate) return null;
    if (!isValidBigQueryTableFqn(candidate)) {
      throw new Error(`Invalid BigQuery billing export table identifier: '${candidate}'`);
    }

    const queryProjectId = this.finopsTable
      ? this.finopsTable.split('.')[0]
      : candidate.split('.')[0];
    const defaultTargetProjectId = this.finopsTable
      ? this.finopsTable.split('.')[0]
      : candidate.split('.')[0];
    const projectIdSet = new Set<string>();
    if (defaultTargetProjectId) {
      projectIdSet.add(defaultTargetProjectId);
    }
    for (const rawPid of options?.projectIds ?? []) {
      const cleaned = typeof rawPid === 'string' ? rawPid.trim() : '';
      if (cleaned) {
        projectIdSet.add(cleaned);
      }
    }
    const reconciledProjectIds = Array.from(projectIdSet).sort();

    const cacheKey = `${candidate}|${sinceDate}|${reconciledProjectIds.join(',')}`;
    const nowMs = this.now();
    const cached = this.billingReconCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return new Map(cached.value);
    }

    const sql = `
      SELECT
        FORMAT_DATE('%Y-%m-%d', DATE(usage_start_time, 'UTC')) AS usage_date,
        ROUND(
          SUM(
            (cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) /
            CASE
              WHEN UPPER(COALESCE(currency, 'USD')) = 'USD' THEN 1.0
              ELSE currency_conversion_rate
            END
          ),
          4
        ) AS gcp_billed_net_usd
      FROM \`${candidate}\`
      WHERE usage_start_time >= TIMESTAMP(@sinceDate, 'UTC')
        AND export_time >= TIMESTAMP_SUB(TIMESTAMP(@sinceDate, 'UTC'), INTERVAL 2 DAY)
        AND COALESCE(LOWER(cost_type), 'regular') = 'regular'
        AND (
          UPPER(COALESCE(currency, 'USD')) = 'USD'
          OR (currency_conversion_rate IS NOT NULL AND currency_conversion_rate > 0)
        )
        AND project.id IN UNNEST(SPLIT(@projectIdsCsv, ','))
        AND (
          service.description LIKE '%Vertex AI%'
          OR LOWER(COALESCE(service.description, '')) LIKE '%anthropic%'
          OR LOWER(COALESCE(sku.description, '')) LIKE '%vertex%'
          OR LOWER(COALESCE(sku.description, '')) LIKE '%claude%'
          OR LOWER(COALESCE(sku.description, '')) LIKE '%model garden%'
        )
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const rows = await this.runQuery(queryProjectId, sql, [
      {
        name: 'sinceDate',
        parameterType: { type: 'DATE' },
        parameterValue: { value: sinceDate },
      },
      {
        name: 'projectIdsCsv',
        parameterType: { type: 'STRING' },
        parameterValue: { value: reconciledProjectIds.join(',') },
      },
    ]);

    const billedByDate = new Map<string, number>();
    for (const r of rows) {
      const date = toStr(r.usage_date);
      if (date) {
        billedByDate.set(date, toNum(r.gcp_billed_net_usd));
      }
    }
    this.billingReconCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_BILLING_RECON_CACHE_TTL_MS,
      value: new Map(billedByDate),
    });
    return billedByDate;
  }

  /**
   * Reads BigQuery Plane B SOC table `timePartitioning.expirationMs` (in days) when available.
   */
  public async getSocPartitionExpirationDays(): Promise<number | null> {
    if (!this.socTable) return null;
    const [projectId, datasetId, tableId] = this.socTable.split('.');
    if (!projectId || !datasetId || !tableId) return null;
    try {
      const token = await this.getAccessToken();
      const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(projectId)}/datasets/${encodeURIComponent(datasetId)}/tables/${encodeURIComponent(tableId)}`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(BQ_QUERY_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.text().catch(() => '');
        return null;
      }
      const meta = (await res.json().catch(() => ({}))) as {
        timePartitioning?: { expirationMs?: string | number };
      };
      const rawMs = Number(meta.timePartitioning?.expirationMs ?? 0);
      if (!Number.isFinite(rawMs) || rawMs <= 0) return null;
      return Math.max(1, Math.round(rawMs / 86_400_000));
    } catch {
      return null;
    }
  }

  /**
   * Executes a parameterized BigQuery DML purge for Plane B SOC rows older than `retentionDays`.
   * Returns `{ purged, error }` so callers can cleanly surface partition-TTL-only or buffer notes.
   */
  public async purgeExpiredSocAuditEvents(
    retentionDays: number,
  ): Promise<{ purged: boolean; error?: string }> {
    if (!this.socTable) return { purged: false };
    const safeDays = Math.max(1, Math.floor(retentionDays));
    const projectId = this.socTable.split('.')[0];
    const sql = `
      DELETE FROM \`${this.socTable}\`
      WHERE event_ts < TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL @retentionDays DAY)
    `;
    try {
      await this.runQuery(
        projectId,
        sql,
        [
          {
            name: 'retentionDays',
            parameterType: { type: 'INT64' },
            parameterValue: { value: String(safeDays) },
          },
        ],
        { kind: 'audit', surface: 'audit_soc_purge' },
      );
      this.invalidateSecurityInboxCache();
      return { purged: true };
    } catch (err) {
      return {
        purged: false,
        error: err instanceof Error ? err.message : 'BigQuery SOC retention purge failed',
      };
    }
  }

  /**
   * Validates that a BigQuery table FQN is syntactically safe and readable by the active service account.
   */
  public async testTableAccess(tableFqn: string): Promise<{
    ok: boolean;
    tableFqn: string;
    rowCountSampled?: number;
    message: string;
  }> {
    const trimmed = tableFqn.trim();
    if (!isValidBigQueryTableFqn(trimmed)) {
      return {
        ok: false,
        tableFqn: trimmed,
        message: 'Invalid BigQuery table format. Expected project.dataset.table.',
      };
    }

    const [projectId, datasetId, tableId] = trimmed.split('.');
    if (!projectId || !datasetId || !tableId) {
      return {
        ok: false,
        tableFqn: trimmed,
        message: 'Invalid BigQuery table format. Expected project.dataset.table.',
      };
    }
    try {
      const token = await this.getAccessToken();
      const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(projectId)}/datasets/${encodeURIComponent(datasetId)}/tables/${encodeURIComponent(tableId)}?fields=tableReference,numRows,type`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(BQ_QUERY_TIMEOUT_MS),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          ok: false,
          tableFqn: trimmed,
          message: `BigQuery table metadata check failed (${res.status}): ${errText.slice(0, 200) || res.statusText}`,
        };
      }
      const meta = (await res.json().catch(() => ({}))) as { numRows?: string | number };
      const rawNumRows = Number(meta.numRows ?? 0);
      const hasRows = Number.isFinite(rawNumRows) && rawNumRows > 0;
      return {
        ok: true,
        tableFqn: trimmed,
        rowCountSampled: hasRows ? 1 : 0,
        message: hasRows
          ? `Successfully verified read access to ${trimmed}.`
          : `Read access verified on ${trimmed} (table currently has 0 rows).`,
      };
    } catch (err) {
      return {
        ok: false,
        tableFqn: trimmed,
        message: err instanceof Error ? err.message : 'BigQuery table access check failed',
      };
    }
  }

  private mapBqToolUsageRow(r: Record<string, unknown>): ToolUsageEvent {
    return {
      eventId: toStr(r.event_id),
      eventTs: parseBqTimestamp(r.event_ts),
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
      durationMs: toOptNum(r.duration_ms),
      argBytes: toOptNum(r.arg_bytes),
      resultBytes: toOptNum(r.result_bytes),
      resultEstTokens: toOptNum(r.result_est_tokens),
      declaredToolCount: toOptNum(r.declared_tool_count),
      toolSchemaEstTokens: toOptNum(r.tool_schema_est_tokens),
      attributedUsd: toOptNum(r.attributed_usd),
      generatorInvocations: toOptNum(r.generator_invocations),
      programmingLanguage: toNullStr(r.programming_language),
      terminationReason: toNullStr(r.termination_reason),
      repoSlug: toNullStr(r.repo_slug),
      projectTag: toNullStr(r.project_tag),
      workflowType: toNullStr(r.workflow_type),
    };
  }

  private buildToolFilterClauses(
    filter?: ToolUsageQueryFilter & {
      repoSlug?: string;
      projectTag?: string;
      workflowType?: string;
      modelId?: string;
      provider?: string;
      allowedModelIds?: readonly string[];
      clientSurface?: string;
    },
  ): {
    where: string;
    params: BqQueryParameter[];
  } {
    const clauses: string[] = [];
    const params: BqQueryParameter[] = [];
    if (filter?.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter?.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter?.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter?.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }
    if (filter?.sinceIso) {
      clauses.push('event_ts >= @sinceTs');
      params.push({ name: 'sinceTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: filter.sinceIso } });
    }
    if (filter?.untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({ name: 'untilTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: filter.untilIso } });
    }
    if (filter?.fromIso) {
      clauses.push('event_ts >= @fromTs');
      params.push({ name: 'fromTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: filter.fromIso } });
    }
    if (filter?.toIso) {
      clauses.push('event_ts <= @toTs');
      params.push({ name: 'toTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: filter.toIso } });
    }
    if (filter?.toolCategory) {
      clauses.push('tool_category = @toolCategory');
      params.push({ name: 'toolCategory', parameterType: { type: 'STRING' }, parameterValue: { value: filter.toolCategory } });
    }
    if (filter?.mcpServer) {
      clauses.push("LOWER(COALESCE(mcp_server, '')) = LOWER(@mcpServer)");
      params.push({ name: 'mcpServer', parameterType: { type: 'STRING' }, parameterValue: { value: filter.mcpServer } });
    }
    if (filter?.status) {
      clauses.push('status = @status');
      params.push({ name: 'status', parameterType: { type: 'STRING' }, parameterValue: { value: filter.status } });
    }
    if (filter?.telemetrySource) {
      clauses.push('telemetry_source = @telemetrySource');
      params.push({ name: 'telemetrySource', parameterType: { type: 'STRING' }, parameterValue: { value: filter.telemetrySource } });
    }
    if (filter?.eventKind) {
      clauses.push('event_kind = @eventKind');
      params.push({ name: 'eventKind', parameterType: { type: 'STRING' }, parameterValue: { value: filter.eventKind } });
    }
    if (filter?.modelId) {
      clauses.push('served_model = @modelId');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter?.clientSurface) {
      clauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }
    if (filter?.repoSlug) {
      clauses.push("COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed') = @repoSlug");
      params.push({ name: 'repoSlug', parameterType: { type: 'STRING' }, parameterValue: { value: filter.repoSlug } });
    }
    if (filter?.projectTag) {
      clauses.push("COALESCE(NULLIF(TRIM(project_tag), ''), 'unattributed') = @projectTag");
      params.push({ name: 'projectTag', parameterType: { type: 'STRING' }, parameterValue: { value: filter.projectTag } });
    }
    if (filter?.workflowType) {
      clauses.push("COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'interactive_ide') = @workflowType");
      params.push({
        name: 'workflowType',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.workflowType.toLowerCase() },
      });
    }
    addNamedProviderWhereClause(clauses, params, filter?.provider, filter?.allowedModelIds);
    if (filter?.search) {
      clauses.push(
        "(LOWER(COALESCE(tool_name, '')) LIKE @search OR LOWER(COALESCE(mcp_server, '')) LIKE @search OR LOWER(user_email) LIKE @search OR LOWER(COALESCE(trace_id, '')) LIKE @search OR LOWER(COALESCE(error_code, '')) LIKE @search OR LOWER(COALESCE(repo_slug, '')) LIKE @search OR LOWER(COALESCE(project_tag, '')) LIKE @search)",
      );
      params.push({
        name: 'search',
        parameterType: { type: 'STRING' },
        parameterValue: { value: `%${filter.search.toLowerCase()}%` },
      });
    }
    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  private buildPartitionedToolCteFilters(
    filter?: ToolUsageQueryFilter & {
      repoSlug?: string;
      projectTag?: string;
      workflowType?: string;
      modelId?: string;
      provider?: string;
      allowedModelIds?: readonly string[];
      clientSurface?: string;
    },
    extraOuterClauses: string[] = [],
  ): {
    cteOptions: PartitionPrunedToolCteOptions;
    outerWhere: string;
    params: BqQueryParameter[];
  } {
    const innerScopeClauses: string[] = [];
    const outerClauses: string[] = [...extraOuterClauses];
    const params: BqQueryParameter[] = [];

    if (filter?.orgId) {
      innerScopeClauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter?.buId) {
      innerScopeClauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter?.teamId) {
      innerScopeClauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter?.userId) {
      innerScopeClauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }

    const hasSince = Boolean(filter?.sinceIso);
    if (filter?.sinceIso) {
      outerClauses.push('event_ts >= TIMESTAMP(@sinceTs)');
      params.push({ name: 'sinceTs', parameterType: { type: 'STRING' }, parameterValue: { value: filter.sinceIso } });
    }
    const hasUntil = Boolean(filter?.untilIso);
    if (filter?.untilIso) {
      outerClauses.push('event_ts < TIMESTAMP(@untilTs)');
      params.push({ name: 'untilTs', parameterType: { type: 'STRING' }, parameterValue: { value: filter.untilIso } });
    }
    const hasFrom = Boolean(filter?.fromIso);
    if (filter?.fromIso) {
      outerClauses.push('event_ts >= TIMESTAMP(@fromTs)');
      params.push({ name: 'fromTs', parameterType: { type: 'STRING' }, parameterValue: { value: filter.fromIso } });
    }
    const hasTo = Boolean(filter?.toIso);
    if (filter?.toIso) {
      outerClauses.push('event_ts <= TIMESTAMP(@toTs)');
      params.push({ name: 'toTs', parameterType: { type: 'STRING' }, parameterValue: { value: filter.toIso } });
    }

    if (filter?.toolCategory) {
      outerClauses.push('tool_category = @toolCategory');
      params.push({ name: 'toolCategory', parameterType: { type: 'STRING' }, parameterValue: { value: filter.toolCategory } });
    }
    if (filter?.mcpServer) {
      outerClauses.push("LOWER(COALESCE(mcp_server, '')) = LOWER(@mcpServer)");
      params.push({ name: 'mcpServer', parameterType: { type: 'STRING' }, parameterValue: { value: filter.mcpServer } });
    }
    if (filter?.status) {
      outerClauses.push('status = @status');
      params.push({ name: 'status', parameterType: { type: 'STRING' }, parameterValue: { value: filter.status } });
    }
    if (filter?.telemetrySource) {
      outerClauses.push('primary_source = @telemetrySource');
      params.push({ name: 'telemetrySource', parameterType: { type: 'STRING' }, parameterValue: { value: filter.telemetrySource } });
    }
    if (filter?.eventKind) {
      outerClauses.push('event_kind = @eventKind');
      params.push({ name: 'eventKind', parameterType: { type: 'STRING' }, parameterValue: { value: filter.eventKind } });
    }
    if (filter?.modelId) {
      outerClauses.push('served_model = @modelId');
      params.push({ name: 'modelId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.modelId } });
    }
    if (filter?.clientSurface) {
      outerClauses.push(`${APP_KEY_SQL} IN UNNEST(SPLIT(@clientSurface, ','))`);
      params.push({
        name: 'clientSurface',
        parameterType: { type: 'STRING' },
        parameterValue: { value: clientSurfaceSpellings(filter.clientSurface).join(',') },
      });
    }
    if (filter?.repoSlug) {
      outerClauses.push("COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed') = @repoSlug");
      params.push({ name: 'repoSlug', parameterType: { type: 'STRING' }, parameterValue: { value: filter.repoSlug } });
    }
    if (filter?.projectTag) {
      outerClauses.push("COALESCE(NULLIF(TRIM(project_tag), ''), 'unattributed') = @projectTag");
      params.push({ name: 'projectTag', parameterType: { type: 'STRING' }, parameterValue: { value: filter.projectTag } });
    }
    if (filter?.workflowType) {
      outerClauses.push("COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'interactive_ide') = @workflowType");
      params.push({
        name: 'workflowType',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.workflowType.toLowerCase() },
      });
    }
    addNamedProviderWhereClause(outerClauses, params, filter?.provider, filter?.allowedModelIds);

    return {
      cteOptions: {
        hasSince,
        hasUntil,
        hasFrom,
        hasTo,
        extraInnerClauses: innerScopeClauses,
      },
      outerWhere: outerClauses.length > 0 ? `WHERE ${outerClauses.join(' AND ')}` : '',
      params,
    };
  }

  /**
   * Partition-pruned SQL push-down rollup over `tool_usage_events` (deduplicated via CTE before
   * aggregation so BigQuery prunes partitions cleanly instead of scanning unpruned views).
   * Eliminates the 20,000-row Node memory truncation ceiling on `GET /api/v1/analytics/tools`.
   */
  public async getToolAnalyticsRollup(params: {
    currentFilter: ToolUsageQueryFilter;
    previousFilter: ToolUsageQueryFilter;
    timeZone?: string;
    childScopeType: ScopeType;
  }): Promise<BigQueryToolAnalyticsRollup | null> {
    if (!this.toolUsageTable) {
      return null;
    }

    const tz = normalizeIanaTimeZone(params.timeZone);
    const cacheKey = JSON.stringify({
      currentFilter: params.currentFilter,
      previousFilter: params.previousFilter,
      tz,
      childScopeType: params.childScopeType,
    });
    return this.getOrLoadCached(this.toolRollupCache, this.toolRollupInflight, cacheKey, async () => {
      const projectId = this.toolUsageTable.split('.')[0];
      const rawFqn = this.toolUsageTable;

      const rawCoverageFilter = this.buildToolFilterClauses(params.currentFilter);
      const unifiedAllFilter = this.buildPartitionedToolCteFilters(params.currentFilter);
      const unifiedToolExecFilter = this.buildPartitionedToolCteFilters(params.currentFilter, [
        "event_kind = 'tool_execution'",
      ]);
      const unifiedMcpFilter = this.buildPartitionedToolCteFilters(params.currentFilter, [
        "event_kind = 'tool_execution'",
        "NULLIF(mcp_server, '') IS NOT NULL",
      ]);
      const unifiedHookFilter = this.buildPartitionedToolCteFilters(params.currentFilter, [
        "event_kind = 'hook_execution'",
      ]);
      const unifiedPrevFilter = this.buildPartitionedToolCteFilters(params.previousFilter, [
        "event_kind = 'tool_execution'",
      ]);

      const currentCte = buildPartitionPrunedToolCte(rawFqn, unifiedAllFilter.cteOptions);
      const prevCte = buildPartitionPrunedToolCte(rawFqn, unifiedPrevFilter.cteOptions);
      const mcpInnerSubquery = buildPartitionPrunedToolSubquery(rawFqn, unifiedMcpFilter.cteOptions);

      const scopeCol =
        params.childScopeType === 'bu'
          ? 'bu_id'
          : params.childScopeType === 'team'
            ? 'team_id'
            : 'user_id';
      const fallbackCol = params.childScopeType === 'user' ? 'ANY_VALUE(user_email)' : scopeCol;

      const coverageSql = `
        SELECT
          COUNT(*) AS raw_total_events,
          COUNTIF(telemetry_source = 'gateway_wire') AS gateway_wire_events,
          COUNTIF(telemetry_source = 'client_otlp') AS client_otlp_events,
          COUNT(DISTINCT IF(telemetry_source = 'client_otlp', user_email, NULL)) AS client_otlp_users
        FROM \`${rawFqn}\`
        ${rawCoverageFilter.where}
      `;

      const summarySql = `
        ${currentCte}
        SELECT
          COUNT(*) AS unified_total_events,
          COUNTIF(event_kind = 'tool_execution') AS total_invocations,
          COUNTIF(event_kind = 'tool_execution' AND (tool_category = 'mcp' OR NULLIF(mcp_server, '') IS NOT NULL)) AS mcp_invocations,
          COUNTIF(event_kind = 'tool_execution' AND status = 'ERROR') AS error_count,
          COUNTIF(event_kind = 'tool_execution' AND status = 'DENIED') AS denied_count,
          COUNTIF(event_kind = 'tool_execution' AND status = 'CANCELED') AS canceled_count,
          COALESCE(SUM(IF(event_kind = 'tool_execution', GREATEST(COALESCE(result_est_tokens, 0), 0), 0)), 0) AS tool_result_est_tokens,
          COALESCE(SUM(IF(event_kind = 'tool_execution', GREATEST(COALESCE(tool_schema_est_tokens, 0), 0), 0)), 0) AS dedup_wire_schema_tokens,
          APPROX_QUANTILES(IF(event_kind = 'tool_execution' AND duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_duration_ms,
          APPROX_QUANTILES(IF(event_kind = 'tool_execution' AND duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_duration_ms,
          COUNTIF(event_kind = 'agent_turn') AS total_agent_turns,
          AVG(IF(event_kind = 'agent_turn' AND generator_invocations IS NOT NULL AND generator_invocations > 0, generator_invocations, NULL)) AS avg_llm_calls_per_turn,
          COUNTIF(event_kind = 'hook_execution') AS total_hook_evaluations,
          COUNTIF(event_kind = 'hook_execution' AND status = 'DENIED') AS hook_denied_count
        FROM unified_tools
        ${unifiedAllFilter.outerWhere}
      `;

      const prevSql = `
        ${prevCte}
        SELECT COUNT(*) AS prev_invocations
        FROM unified_tools
        ${unifiedPrevFilter.outerWhere}
      `;

      const dailySql = `
        ${currentCte}
        SELECT
          FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
          COUNT(*) AS total_invocations,
          COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
          COUNTIF(tool_category = 'filesystem') AS filesystem_cnt,
          COUNTIF(tool_category = 'terminal') AS terminal_cnt,
          COUNTIF(tool_category = 'code_search') AS code_search_cnt,
          COUNTIF(tool_category = 'mcp') AS mcp_cnt,
          COUNTIF(tool_category = 'web_browser') AS web_browser_cnt,
          COUNTIF(tool_category = 'subagent') AS subagent_cnt,
          COUNTIF(tool_category = 'planning') AS planning_cnt,
          COUNTIF(tool_category NOT IN ('filesystem', 'terminal', 'code_search', 'mcp', 'web_browser', 'subagent', 'planning')) AS other_cnt
        FROM unified_tools
        ${unifiedToolExecFilter.outerWhere}
        GROUP BY 1
        ORDER BY 1 ASC
      `;

      const categorySql = `
        ${currentCte}
        SELECT
          COALESCE(tool_category, 'other') AS tool_category,
          COUNT(*) AS invocations,
          COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
          COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd
        FROM unified_tools
        ${unifiedToolExecFilter.outerWhere}
        GROUP BY 1
        ORDER BY invocations DESC
      `;

      const toolsSql = `
        ${currentCte}
        SELECT
          COALESCE(tool_name, 'unknown_tool') AS tool_name,
          COALESCE(ANY_VALUE(tool_category), 'other') AS tool_category,
          ANY_VALUE(mcp_server) AS mcp_server,
          COUNT(*) AS invocations,
          COUNTIF(status = 'ERROR') AS error_count,
          COUNTIF(status = 'DENIED') AS denied_count,
          COUNTIF(status = 'CANCELED') AS canceled_count,
          APPROX_QUANTILES(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_duration_ms,
          APPROX_QUANTILES(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_duration_ms,
          ROUND(AVG(IF(result_est_tokens IS NOT NULL AND result_est_tokens > 0, result_est_tokens, NULL))) AS avg_result_est_tokens,
          COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd,
          COUNT(DISTINCT user_email) AS unique_users,
          LOGICAL_OR(primary_source = 'client_otlp') AS has_otlp
        FROM unified_tools
        ${unifiedToolExecFilter.outerWhere}
        GROUP BY 1
        ORDER BY invocations DESC
      `;

      const mcpSql = `
        WITH per_server AS (
          SELECT
            mcp_server,
            COUNT(DISTINCT COALESCE(tool_name, 'unknown_tool')) AS tool_count,
            APPROX_TOP_COUNT(COALESCE(tool_name, 'unknown_tool'), 3) AS top_tools_arr,
            COUNT(*) AS invocations,
            COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
            APPROX_QUANTILES(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_duration_ms,
            COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd,
            COALESCE(SUM(GREATEST(COALESCE(result_est_tokens, 0), 0)), 0) AS result_est_tokens,
            COUNT(DISTINCT user_email) AS unique_users
          FROM (${mcpInnerSubquery}) AS unified_tools
          ${unifiedMcpFilter.outerWhere}
          GROUP BY 1
        )
        SELECT
          mcp_server,
          tool_count,
          ARRAY_TO_STRING(ARRAY(SELECT x.value FROM UNNEST(top_tools_arr) AS x), ',') AS top_tools_csv,
          invocations,
          error_count,
          p95_duration_ms,
          attributed_usd,
          result_est_tokens,
          unique_users
        FROM per_server
        ORDER BY invocations DESC
      `;

      const hooksSql = `
        ${currentCte}
        SELECT
          COALESCE(tool_name, 'unknown_hook') AS hook_name,
          COUNT(*) AS invocations,
          COUNTIF(status = 'DENIED') AS denied_count,
          COUNTIF(status = 'ERROR') AS error_count,
          ROUND(AVG(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL))) AS avg_duration_ms
        FROM unified_tools
        ${unifiedHookFilter.outerWhere}
        GROUP BY 1
        ORDER BY invocations DESC
      `;

      const fleetSql = `
        ${currentCte}
        SELECT
          COALESCE(NULLIF(client_surface, ''), 'antigravity') AS client_surface,
          COALESCE(NULLIF(client_version, ''), 'gateway-wire-only') AS client_version,
          COUNT(*) AS events,
          COUNT(DISTINCT user_email) AS unique_users,
          LOGICAL_OR(primary_source = 'client_otlp') AS otlp_enabled
        FROM unified_tools
        ${unifiedAllFilter.outerWhere}
        GROUP BY 1, 2
        ORDER BY events DESC
        LIMIT 12
      `;

      const scopeSql = `
        ${currentCte}
        SELECT
          ${scopeCol} AS scope_id,
          ${fallbackCol} AS fallback_name,
          COUNT(*) AS invocations,
          COUNTIF(tool_category = 'mcp' OR NULLIF(mcp_server, '') IS NOT NULL) AS mcp_invocations,
          COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
          COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd,
          COALESCE(SUM(GREATEST(COALESCE(result_est_tokens, 0), 0)), 0) AS result_est_tokens,
          APPROX_TOP_COUNT(COALESCE(tool_name, 'unknown_tool'), 1)[SAFE_OFFSET(0)].value AS top_tool,
          COUNT(DISTINCT user_email) AS unique_users
        FROM unified_tools
        ${unifiedToolExecFilter.outerWhere}
        GROUP BY ${scopeCol}
        ORDER BY invocations DESC
      `;

      const dailyParams: BqQueryParameter[] = [
        ...unifiedToolExecFilter.params,
        { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
      ];

      const [
        coverageRows,
        summaryRows,
        prevRows,
        dailyRows,
        categoryRows,
        toolRows,
        mcpRows,
        hookRows,
        fleetRows,
        scopeRows,
      ] = await Promise.all([
        this.runQuery(projectId, coverageSql, rawCoverageFilter.params),
        this.runQuery(projectId, summarySql, unifiedAllFilter.params),
        this.runQuery(projectId, prevSql, unifiedPrevFilter.params),
        this.runQuery(projectId, dailySql, dailyParams),
        this.runQuery(projectId, categorySql, unifiedToolExecFilter.params),
        this.runQuery(projectId, toolsSql, unifiedToolExecFilter.params),
        this.runQuery(projectId, mcpSql, unifiedMcpFilter.params),
        this.runQuery(projectId, hooksSql, unifiedHookFilter.params),
        this.runQuery(projectId, fleetSql, unifiedAllFilter.params),
        this.runQuery(projectId, scopeSql, unifiedToolExecFilter.params),
      ]);

      const cov = coverageRows[0] ?? {};
      const sum = summaryRows[0] ?? {};
      const prev = prevRows[0] ?? {};

      const rawTotalEvents = Math.round(toNum(cov.raw_total_events));
      const unifiedTotalEvents = Math.round(toNum(sum.unified_total_events));
      const avgLlmRaw = toOptNum(sum.avg_llm_calls_per_turn);

      return {
        coverage: {
          gatewayWireEvents: Math.round(toNum(cov.gateway_wire_events)),
          clientOtlpEvents: Math.round(toNum(cov.client_otlp_events)),
          clientOtlpUsers: Math.round(toNum(cov.client_otlp_users)),
          rawTotalEvents,
          unifiedTotalEvents,
          deduplicatedCount: Math.max(0, rawTotalEvents - unifiedTotalEvents),
        },
        summary: {
          totalInvocations: Math.round(toNum(sum.total_invocations)),
          previousPeriodInvocations: Math.round(toNum(prev.prev_invocations)),
          mcpInvocations: Math.round(toNum(sum.mcp_invocations)),
          errorCount: Math.round(toNum(sum.error_count)),
          deniedCount: Math.round(toNum(sum.denied_count)),
          canceledCount: Math.round(toNum(sum.canceled_count)),
          toolResultEstTokens: Math.round(toNum(sum.tool_result_est_tokens)),
          dedupWireSchemaTokens: Math.round(toNum(sum.dedup_wire_schema_tokens)),
          p50DurationMs: toOptNum(sum.p50_duration_ms) !== null ? Math.round(toNum(sum.p50_duration_ms)) : null,
          p95DurationMs: toOptNum(sum.p95_duration_ms) !== null ? Math.round(toNum(sum.p95_duration_ms)) : null,
          avgLlmCallsPerAgentTurn: avgLlmRaw !== null ? Math.round(avgLlmRaw * 100) / 100 : null,
          totalAgentTurns: Math.round(toNum(sum.total_agent_turns)),
          totalHookEvaluations: Math.round(toNum(sum.total_hook_evaluations)),
          hookDeniedCount: Math.round(toNum(sum.hook_denied_count)),
        },
        dailyTrend: dailyRows
          .filter((r) => Boolean(toStr(r.usage_date)))
          .map((r) => ({
            date: toStr(r.usage_date),
            totalInvocations: Math.round(toNum(r.total_invocations)),
            errorCount: Math.round(toNum(r.error_count)),
            filesystem: Math.round(toNum(r.filesystem_cnt)),
            terminal: Math.round(toNum(r.terminal_cnt)),
            codeSearch: Math.round(toNum(r.code_search_cnt)),
            mcp: Math.round(toNum(r.mcp_cnt)),
            webBrowser: Math.round(toNum(r.web_browser_cnt)),
            subagent: Math.round(toNum(r.subagent_cnt)),
            planning: Math.round(toNum(r.planning_cnt)),
            other: Math.round(toNum(r.other_cnt)),
          })),
        categoryMix: categoryRows.map((r) => ({
          category: toStr(r.tool_category, 'other') as ToolCategory,
          invocations: Math.round(toNum(r.invocations)),
          errorCount: Math.round(toNum(r.error_count)),
          attributedUsd: toNum(r.attributed_usd),
        })),
        tools: toolRows.map((r) => ({
          toolName: toStr(r.tool_name, 'unknown_tool'),
          category: toStr(r.tool_category, 'other') as ToolCategory,
          mcpServer: toNullStr(r.mcp_server),
          invocations: Math.round(toNum(r.invocations)),
          errorCount: Math.round(toNum(r.error_count)),
          deniedCount: Math.round(toNum(r.denied_count)),
          canceledCount: Math.round(toNum(r.canceled_count)),
          p50DurationMs: toOptNum(r.p50_duration_ms) !== null ? Math.round(toNum(r.p50_duration_ms)) : null,
          p95DurationMs: toOptNum(r.p95_duration_ms) !== null ? Math.round(toNum(r.p95_duration_ms)) : null,
          avgResultEstTokens: Math.round(toNum(r.avg_result_est_tokens)),
          attributedUsd: toNum(r.attributed_usd),
          uniqueUsers: Math.round(toNum(r.unique_users)),
          primarySource: toBool(r.has_otlp) ? 'client_otlp' : 'gateway_wire',
        })),
        mcpServers: mcpRows
          .filter((r) => Boolean(toNullStr(r.mcp_server)))
          .map((r) => ({
            mcpServer: toStr(r.mcp_server),
            toolCount: Math.round(toNum(r.tool_count)),
            topTools: toStr(r.top_tools_csv)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
              .slice(0, 3),
            invocations: Math.round(toNum(r.invocations)),
            errorCount: Math.round(toNum(r.error_count)),
            p95DurationMs: toOptNum(r.p95_duration_ms) !== null ? Math.round(toNum(r.p95_duration_ms)) : null,
            attributedUsd: toNum(r.attributed_usd),
            resultEstTokens: Math.round(toNum(r.result_est_tokens)),
            uniqueUsers: Math.round(toNum(r.unique_users)),
          })),
        hookOutcomes: hookRows.map((r) => {
          const invocations = Math.round(toNum(r.invocations));
          const deniedCount = Math.round(toNum(r.denied_count));
          const errorCount = Math.round(toNum(r.error_count));
          return {
            hookName: toStr(r.hook_name, 'unknown_hook'),
            invocations,
            allowedCount: Math.max(0, invocations - deniedCount - errorCount),
            deniedCount,
            errorCount,
            avgDurationMs:
              toOptNum(r.avg_duration_ms) !== null ? Math.round(toNum(r.avg_duration_ms)) : null,
          };
        }),
        clientFleet: fleetRows.map((r) => ({
          clientSurface: toStr(r.client_surface, 'antigravity'),
          clientVersion: toStr(r.client_version, 'gateway-wire-only'),
          events: Math.round(toNum(r.events)),
          uniqueUsers: Math.round(toNum(r.unique_users)),
          otlpEnabled: toBool(r.otlp_enabled),
        })),
        byScope: scopeRows
          .filter((r) => Boolean(toStr(r.scope_id)))
          .map((r) => ({
            scopeId: toStr(r.scope_id),
            fallbackName: toStr(r.fallback_name) || toStr(r.scope_id),
            invocations: Math.round(toNum(r.invocations)),
            mcpInvocations: Math.round(toNum(r.mcp_invocations)),
            errorCount: Math.round(toNum(r.error_count)),
            attributedUsd: toNum(r.attributed_usd),
            resultEstTokens: Math.round(toNum(r.result_est_tokens)),
            topTool: toNullStr(r.top_tool),
            uniqueUsers: Math.round(toNum(r.unique_users)),
          })),
      };
    });
  }

  /**
   * Lists paginated Plane A tool usage rows from `ag_finops.tool_usage_events`.
   */
  public async listToolUsageEvents(
    filter?: ToolUsageQueryFilter & {
      repoSlug?: string;
      projectTag?: string;
      workflowType?: string;
      modelId?: string;
      provider?: string;
      allowedModelIds?: readonly string[];
      clientSurface?: string;
    },
  ): Promise<{ events: ToolUsageEvent[]; total: number }> {
    if (!this.toolUsageTable) return { events: [], total: 0 };
    const projectId = this.toolUsageTable.split('.')[0];
    const { where, params } = this.buildToolFilterClauses(filter);
    const limit = Math.min(25_000, Math.max(1, filter?.limit ?? 100));
    const offset = Math.max(0, filter?.offset ?? 0);
    params.push(
      { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: String(limit) } },
      { name: 'offset', parameterType: { type: 'INT64' }, parameterValue: { value: String(offset) } },
    );

    const sql = `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        event_id,
        telemetry_source,
        event_kind,
        request_id,
        trace_id,
        conversation_id,
        trajectory_id,
        execution_id,
        tool_call_id,
        org_id,
        bu_id,
        team_id,
        user_id,
        user_email,
        COALESCE(client_surface, 'antigravity') AS client_surface,
        client_version,
        auth_method,
        served_model,
        COALESCE(tool_name, 'unknown_tool') AS tool_name,
        COALESCE(tool_category, 'other') AS tool_category,
        mcp_server,
        step_type,
        COALESCE(status, 'DONE') AS status,
        error_code,
        duration_ms,
        arg_bytes,
        result_bytes,
        result_est_tokens,
        declared_tool_count,
        tool_schema_est_tokens,
        attributed_usd,
        generator_invocations,
        programming_language,
        termination_reason,
        repo_slug,
        project_tag,
        workflow_type,
        COUNT(*) OVER() AS _total_count
      FROM \`${this.toolUsageTable}\`
      ${where}
      ORDER BY event_ts DESC
      LIMIT @limit OFFSET @offset
    `;

    try {
      const rows = await this.runQuery(projectId, sql, params);
      const validRows = rows.filter((r) => Boolean(toStr(r.event_id) && toStr(r.tool_name)));
      const total = validRows.length > 0 ? toNum(validRows[0]._total_count, validRows.length) : 0;
      return {
        events: validRows.map((r) => this.mapBqToolUsageRow(r)),
        total,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found:\s*table/i.test(msg)) {
        return { events: [], total: 0 };
      }
      throw err;
    }
  }

  /**
   * Fetches bounded raw tool usage events for analytics aggregation (45s TTL cache).
   */
  public async listToolUsageEventsForRange(
    filter: ToolUsageQueryFilter & {
      repoSlug?: string;
      projectTag?: string;
      workflowType?: string;
      modelId?: string;
      provider?: string;
      allowedModelIds?: readonly string[];
      clientSurface?: string;
    },
  ): Promise<ToolUsageEvent[]> {
    if (!this.toolUsageTable) return [];
    const cacheKey = JSON.stringify({ ...filter, limit: filter.limit ?? 20_000 });
    const cached = this.toolUsageCache.get(cacheKey);
    if (cached && this.now() < cached.expiresAtMs) {
      return cached.value;
    }
    const res = await this.listToolUsageEvents({
      ...filter,
      limit: Math.min(25_000, filter.limit ?? 20_000),
      offset: 0,
    });
    this.toolUsageCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
      value: res.events,
    });
    return res.events;
  }

  public async getToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]> {
    if (!this.toolUsageTable || !traceId.trim()) return [];
    const projectId = this.toolUsageTable.split('.')[0];
    const sql = `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        event_id,
        telemetry_source,
        event_kind,
        request_id,
        trace_id,
        conversation_id,
        trajectory_id,
        execution_id,
        tool_call_id,
        org_id,
        bu_id,
        team_id,
        user_id,
        user_email,
        COALESCE(client_surface, 'antigravity') AS client_surface,
        client_version,
        auth_method,
        served_model,
        COALESCE(tool_name, 'unknown_tool') AS tool_name,
        COALESCE(tool_category, 'other') AS tool_category,
        mcp_server,
        step_type,
        COALESCE(status, 'DONE') AS status,
        error_code,
        duration_ms,
        arg_bytes,
        result_bytes,
        result_est_tokens,
        declared_tool_count,
        tool_schema_est_tokens,
        attributed_usd,
        generator_invocations,
        programming_language,
        termination_reason,
        repo_slug,
        project_tag,
        workflow_type
      FROM \`${this.toolUsageTable}\`
      WHERE trace_id = @traceId
      ORDER BY event_ts ASC
      LIMIT 200
    `;
    try {
      const rows = await this.runQuery(projectId, sql, [
        { name: 'traceId', parameterType: { type: 'STRING' }, parameterValue: { value: traceId.trim() } },
      ]);
      return rows
        .filter((r) => Boolean(toStr(r.event_id) && toStr(r.tool_name)))
        .map((r) => this.mapBqToolUsageRow(r));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found:\s*table/i.test(msg)) return [];
      throw err;
    }
  }

  public async listToolUsageEventsByTraceId(traceId: string): Promise<ToolUsageEvent[]> {
    return this.getToolUsageEventsByTraceId(traceId);
  }

  public async getInferenceToolTokenSummary(filter: {
    orgId?: string;
    buId?: string;
    teamId?: string;
    userId?: string;
    sinceIso: string;
    untilIso?: string;
  }): Promise<InferenceToolTokenSummary> {
    if (!this.finopsTable) {
      return { totalRequests: 0, totalInputTokens: 0, totalSchemaEstTokens: 0, totalEstimatedUsd: 0 };
    }
    const projectId = this.finopsTable.split('.')[0];
    const clauses: string[] = ['event_ts >= @sinceTs'];
    const params: BqQueryParameter[] = [
      { name: 'sinceTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: filter.sinceIso } },
    ];
    if (filter.untilIso) {
      clauses.push('event_ts < @untilTs');
      params.push({ name: 'untilTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: filter.untilIso } });
    }
    if (filter.orgId) {
      clauses.push('org_id = @orgId');
      params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.orgId } });
    }
    if (filter.buId) {
      clauses.push('bu_id = @buId');
      params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.buId } });
    }
    if (filter.teamId) {
      clauses.push('team_id = @teamId');
      params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.teamId } });
    }
    if (filter.userId) {
      clauses.push('user_id = @userId');
      params.push({ name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: filter.userId } });
    }

    const sql = `
      SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS total_input_tokens,
        COALESCE(SUM(COALESCE(tool_schema_est_tokens, 0)), 0) AS total_schema_est_tokens,
        COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_estimated_usd
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
    `;
    const rows = await this.runQuery(projectId, sql, params);
    const r = rows[0] ?? {};
    return {
      totalRequests: Math.round(toNum(r.total_requests)),
      totalInputTokens: Math.round(toNum(r.total_input_tokens)),
      totalSchemaEstTokens: Math.round(toNum(r.total_schema_est_tokens)),
      totalEstimatedUsd: toNum(r.total_estimated_usd),
    };
  }

  // ---------------------------------------------------------------------------
  // Push-Down Deep-Dive Analytics (10k-User Scale, 45s TTL + Single-Flight Cache)
  // ---------------------------------------------------------------------------

  /**
   * 1. Session-level push-down rollup (`GROUP BY conversation_id` inside CTE, zero nested
   * aggregates inside `APPROX_TOP_COUNT`, server-side pagination + sort allowlist).
   */
  public async getDeepDiveSessions(
    filter: BigQueryDeepDiveFilter,
    timeZoneOrOptions?: string | { timeZone?: string; catalogById?: Map<string, ModelCatalogEntry> },
  ): Promise<BigQueryDeepDiveSessionsResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions }
        : (timeZoneOrOptions ?? {});
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 25)));
    const empty: BigQueryDeepDiveSessionsResult = {
      summary: {
        totalSessions: 0,
        totalTurns: 0,
        totalSpendUsd: 0,
        totalTokens: 0,
        avgCostPerSessionUsd: 0,
        avgTurnsPerSession: 0,
        medianCostPerSessionUsd: null,
        p95CostPerSessionUsd: null,
        unattributedRequestsCount: 0,
      },
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
    };
    if (!this.finopsTable) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const cacheKey = JSON.stringify({ filter, page, pageSize, tz });
    return this.getOrLoadCached(
      this.deepDiveSessionsCache,
      this.deepDiveSessionsInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
        const offset = (page - 1) * pageSize;

        let orderBySql = 'total_usd DESC, last_event_ts DESC';
        switch (filter.sortBy) {
          case 'turnsCount':
          case 'turns':
            orderBySql = 'turns_count DESC, total_usd DESC';
            break;
          case 'totalTokens':
          case 'tokens':
            orderBySql = '(input_tokens + output_tokens + thinking_tokens) DESC, total_usd DESC';
            break;
          case 'durationSec':
          case 'duration':
            orderBySql = 'TIMESTAMP_DIFF(last_event_ts, started_ts, SECOND) DESC, total_usd DESC';
            break;
          case 'lastEventAt':
          case 'recent':
            orderBySql = 'last_event_ts DESC, total_usd DESC';
            break;
          case 'errorCount':
          case 'errors':
            orderBySql = 'error_count DESC, total_usd DESC';
            break;
          case 'toolCallCount':
          case 'tools':
            orderBySql = 'tool_call_count DESC, total_usd DESC';
            break;
          default:
            orderBySql = 'total_usd DESC, last_event_ts DESC';
            break;
        }

        const searchClauses: string[] = [];
        const pageParams: BqQueryParameter[] = [...params];
        const summaryParams: BqQueryParameter[] = [...params];
        if (filter.search?.trim()) {
          const searchVal = `%${filter.search.trim().toLowerCase()}%`;
          const searchSql =
            "(LOWER(conversation_id) LIKE @search OR LOWER(COALESCE(user_email, '')) LIKE @search OR LOWER(COALESCE(primary_model, '')) LIKE @search OR LOWER(COALESCE(repo_slug, '')) LIKE @search OR LOWER(COALESCE(project_tag, '')) LIKE @search)";
          searchClauses.push(searchSql);
          pageParams.push({
            name: 'search',
            parameterType: { type: 'STRING' },
            parameterValue: { value: searchVal },
          });
          summaryParams.push({
            name: 'search',
            parameterType: { type: 'STRING' },
            parameterValue: { value: searchVal },
          });
        }
        const searchWhere = searchClauses.length > 0 ? `WHERE ${searchClauses.join(' AND ')}` : '';
        pageParams.push(
          { name: 'limit', parameterType: { type: 'INT64' }, parameterValue: { value: String(pageSize) } },
          { name: 'offset', parameterType: { type: 'INT64' }, parameterValue: { value: String(offset) } },
        );

        const sessionCteSql = `
          WITH base AS (
            SELECT
              TRIM(conversation_id) AS conversation_id,
              event_ts,
              org_id,
              bu_id,
              team_id,
              user_id,
              user_email,
              COALESCE(NULLIF(client_surface, ''), 'antigravity') AS client_surface,
              COALESCE(served_model, '') AS served_model,
              COALESCE(budget_action, 'ALLOW') AS budget_action,
              COALESCE(http_status, 200) AS http_status,
              COALESCE(input_tokens, 0) AS input_tokens,
              COALESCE(cached_input_tokens, 0) AS cached_input_tokens,
              COALESCE(output_tokens, 0) AS output_tokens,
              COALESCE(thinking_tokens, 0) AS thinking_tokens,
              COALESCE(estimated_usd, 0) AS estimated_usd,
              COALESCE(latency_ms, 0) AS latency_ms,
              COALESCE(tool_call_count, 0) AS tool_call_count,
              NULLIF(TRIM(repo_slug), '') AS repo_slug,
              NULLIF(TRIM(project_tag), '') AS project_tag,
              NULLIF(TRIM(workflow_type), '') AS workflow_type,
              NULLIF(TRIM(trace_id), '') AS trace_id
            FROM \`${this.finopsTable}\`
            WHERE ${where}
              AND NULLIF(TRIM(conversation_id), '') IS NOT NULL
          ),
          session_agg AS (
            SELECT
              conversation_id,
              ANY_VALUE(user_id) AS user_id,
              ANY_VALUE(user_email) AS user_email,
              ANY_VALUE(org_id) AS org_id,
              ANY_VALUE(bu_id) AS bu_id,
              ANY_VALUE(team_id) AS team_id,
              MIN(event_ts) AS started_ts,
              MAX(event_ts) AS last_event_ts,
              COUNT(*) AS turns_count,
              SUM(tool_call_count) AS tool_call_count,
              SUM(estimated_usd) AS total_usd,
              SUM(input_tokens) AS input_tokens,
              SUM(cached_input_tokens) AS cached_input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(thinking_tokens) AS thinking_tokens,
              AVG(IF(latency_ms > 0, latency_ms, NULL)) AS avg_latency_ms,
              APPROX_QUANTILES(IF(latency_ms > 0, latency_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
              COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
              COUNTIF(budget_action = 'BLOCK') AS blocked_count,
              COUNTIF(http_status >= 400) AS error_count,
              APPROX_TOP_COUNT(NULLIF(served_model, ''), 1)[SAFE_OFFSET(0)].value AS primary_model,
              ARRAY_AGG(DISTINCT NULLIF(served_model, '') IGNORE NULLS LIMIT 12) AS models_used_arr,
              APPROX_TOP_COUNT(client_surface, 1)[SAFE_OFFSET(0)].value AS client_surface,
              ANY_VALUE(repo_slug) AS repo_slug,
              ANY_VALUE(project_tag) AS project_tag,
              ANY_VALUE(workflow_type) AS workflow_type,
              ANY_VALUE(trace_id) AS sample_trace_id
            FROM base
            GROUP BY conversation_id
          )
        `;

        const pageSql = `
          ${sessionCteSql}
          SELECT
            conversation_id,
            user_id,
            user_email,
            org_id,
            bu_id,
            team_id,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', started_ts, 'UTC') AS started_at,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', last_event_ts, 'UTC') AS last_event_at,
            TIMESTAMP_DIFF(last_event_ts, started_ts, SECOND) AS duration_sec,
            turns_count,
            tool_call_count,
            ROUND(total_usd, 6) AS total_usd,
            input_tokens,
            cached_input_tokens,
            output_tokens,
            thinking_tokens,
            ROUND(avg_latency_ms, 1) AS avg_latency_ms,
            p95_latency_ms,
            downgraded_count,
            blocked_count,
            error_count,
            primary_model,
            ARRAY_TO_STRING(models_used_arr, ',') AS models_used_csv,
            client_surface,
            repo_slug,
            project_tag,
            workflow_type,
            sample_trace_id,
            COUNT(*) OVER() AS _total_count
          FROM session_agg
          ${searchWhere}
          ORDER BY ${orderBySql}
          LIMIT @limit OFFSET @offset
        `;

        const summarySql = `
          ${sessionCteSql}
          SELECT
            COUNT(*) AS total_sessions,
            COALESCE(SUM(turns_count), 0) AS total_turns,
            COALESCE(SUM(total_usd), 0) AS total_spend_usd,
            COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens,
            APPROX_QUANTILES(total_usd, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS median_cost_usd,
            APPROX_QUANTILES(total_usd, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_cost_usd
          FROM session_agg
          ${searchWhere}
        `;

        const unattributedSql = `
          SELECT COUNT(*) AS unattributed_reqs
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND NULLIF(TRIM(conversation_id), '') IS NULL
        `;

        try {
          const [rows, summaryRows, unattrRows] = await Promise.all([
            this.runQuery(projectId, pageSql, pageParams),
            this.runQuery(projectId, summarySql, summaryParams),
            this.runQuery(projectId, unattributedSql, params),
          ]);

          const sumRow = summaryRows[0] ?? {};
          const unattrRow = unattrRows[0] ?? {};
          const total = rows.length > 0 ? Math.round(toNum(rows[0]._total_count, rows.length)) : Math.round(toNum(sumRow.total_sessions));
          const totalSessions = Math.round(toNum(sumRow.total_sessions, total));
          const totalTurns = Math.round(toNum(sumRow.total_turns));
          const totalSpendUsd = round6(toNum(sumRow.total_spend_usd));
          const totalTokens = Math.round(toNum(sumRow.total_tokens));

          const items: DeepDiveSessionRow[] = rows.map((r) => {
            const primaryModel = toStr(r.primary_model, 'unknown');
            const inputTokens = Math.round(toNum(r.input_tokens));
            const cachedInputTokens = Math.min(inputTokens, Math.round(toNum(r.cached_input_tokens)));
            const outputTokens = Math.round(toNum(r.output_tokens));
            const thinkingTokens = Math.round(toNum(r.thinking_tokens));
            const totalTok = inputTokens + outputTokens + thinkingTokens;
            const { entry } = resolveModelMeta(primaryModel, options?.catalogById);
            const cacheSavingsUsd = computeCostBreakdown({
              modelId: primaryModel,
              inputTokens,
              cachedTokens: cachedInputTokens,
              outputTokens,
              thinkingTokens,
              pricingEntry: entry,
            }).cacheSavingsUsd;
            const modelsUsed = toStr(r.models_used_csv)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            const userEmail = toStr(r.user_email);
            const buId = toStr(r.bu_id);
            const teamId = toStr(r.team_id);

            return {
              conversationId: toStr(r.conversation_id),
              userId: toStr(r.user_id),
              userEmail,
              displayName: userEmail || toStr(r.user_id),
              orgId: toStr(r.org_id),
              buId,
              buName: buId,
              teamId,
              teamName: teamId,
              startedAt: parseBqTimestamp(r.started_at),
              lastEventAt: parseBqTimestamp(r.last_event_at),
              durationSec: Math.max(0, Math.round(toNum(r.duration_sec))),
              turnsCount: Math.round(toNum(r.turns_count)),
              toolCallCount: Math.round(toNum(r.tool_call_count)),
              totalUsd: round6(toNum(r.total_usd)),
              cacheSavingsUsd: round6(cacheSavingsUsd),
              inputTokens,
              cachedInputTokens,
              outputTokens,
              thinkingTokens,
              totalTokens: totalTok,
              cacheHitRatePct: inputTokens > 0 ? round1((cachedInputTokens / inputTokens) * 100) : 0,
              avgLatencyMs: toOptNum(r.avg_latency_ms) !== null ? Math.round(toNum(r.avg_latency_ms)) : null,
              p95LatencyMs: toOptNum(r.p95_latency_ms) !== null ? Math.round(toNum(r.p95_latency_ms)) : null,
              downgradedCount: Math.round(toNum(r.downgraded_count)),
              blockedCount: Math.round(toNum(r.blocked_count)),
              errorCount: Math.round(toNum(r.error_count)),
              primaryModel,
              modelsUsed: modelsUsed.length > 0 ? modelsUsed : primaryModel !== 'unknown' ? [primaryModel] : [],
              clientSurface: normalizeClientSurface(toStr(r.client_surface, 'antigravity')),
              repoSlug: toNullStr(r.repo_slug),
              projectTag: toNullStr(r.project_tag),
              workflowType: toNullStr(r.workflow_type),
              terminationReason: null,
              sampleTraceId: toNullStr(r.sample_trace_id),
            };
          });

          return {
            summary: {
              totalSessions,
              totalTurns,
              totalSpendUsd,
              totalTokens,
              avgCostPerSessionUsd: totalSessions > 0 ? round6(totalSpendUsd / totalSessions) : 0,
              avgTurnsPerSession: totalSessions > 0 ? round2(totalTurns / totalSessions) : 0,
              medianCostPerSessionUsd:
                toOptNum(sumRow.median_cost_usd) !== null ? round6(toNum(sumRow.median_cost_usd)) : null,
              p95CostPerSessionUsd:
                toOptNum(sumRow.p95_cost_usd) !== null ? round6(toNum(sumRow.p95_cost_usd)) : null,
              unattributedRequestsCount: Math.round(toNum(unattrRow.unattributed_reqs)),
            },
            items,
            total,
            page,
            pageSize,
            totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/unrecognized name|not found/i.test(msg)) {
            return empty;
          }
          throw err;
        }
      },
    );
  }

  /**
   * 2. Attribution deep-dive push-down (`byRepo`, `byProject`, `byWorkflow`, and daily `workflowTrend`).
   */
  public async getDeepDiveAttribution(
    filter: BigQueryDeepDiveFilter & { dimension?: AttributionDimension },
    timeZoneOrOptions?:
      | string
      | {
          dimension?: AttributionDimension;
          timeZone?: string;
          catalogById?: Map<string, ModelCatalogEntry>;
        },
  ): Promise<BigQueryDeepDiveAttributionResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions }
        : (timeZoneOrOptions ?? {});
    const dimension: AttributionDimension = options.dimension ?? filter.dimension ?? 'repo';
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 25)));
    const empty: BigQueryDeepDiveAttributionResult = {
      dimension,
      coverage: {
        totalRequests: 0,
        totalSpendUsd: 0,
        repoTaggedRequests: 0,
        repoTaggedSpendUsd: 0,
        repoCoveragePct: 0,
        projectTaggedRequests: 0,
        projectTaggedSpendUsd: 0,
        projectCoveragePct: 0,
        workflowTaggedRequests: 0,
        workflowTaggedSpendUsd: 0,
        workflowCoveragePct: 0,
      },
      byRepo: [],
      byProject: [],
      byWorkflow: [],
      workflowTrend: [],
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
    };
    if (!this.finopsTable) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const cacheKey = JSON.stringify({ filter, dimension, page, pageSize, tz });
    return this.getOrLoadCached(
      this.deepDiveAttributionCache,
      this.deepDiveAttributionInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);

        const coverageSql = `
          SELECT
            COUNT(*) AS total_requests,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_spend_usd,
            COUNTIF(NULLIF(TRIM(repo_slug), '') IS NOT NULL) AS repo_tagged_requests,
            COALESCE(SUM(IF(NULLIF(TRIM(repo_slug), '') IS NOT NULL, COALESCE(estimated_usd, 0), 0)), 0) AS repo_tagged_spend_usd,
            COUNTIF(NULLIF(TRIM(project_tag), '') IS NOT NULL) AS project_tagged_requests,
            COALESCE(SUM(IF(NULLIF(TRIM(project_tag), '') IS NOT NULL, COALESCE(estimated_usd, 0), 0)), 0) AS project_tagged_spend_usd,
            COUNTIF(NULLIF(TRIM(workflow_type), '') IS NOT NULL) AS workflow_tagged_requests,
            COALESCE(SUM(IF(NULLIF(TRIM(workflow_type), '') IS NOT NULL, COALESCE(estimated_usd, 0), 0)), 0) AS workflow_tagged_spend_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}
        `;

        const buildDimQuery = (keySql: string, limit: number) => ({
          sql: `
            SELECT
              ${keySql} AS dim_key,
              COUNT(*) AS req_count,
              COUNT(DISTINCT NULLIF(TRIM(conversation_id), '')) AS session_count,
              COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
              SUM(COALESCE(input_tokens, 0)) AS input_tokens,
              SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
              SUM(COALESCE(output_tokens, 0)) AS output_tokens,
              SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
              COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd,
              COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
              COUNTIF(budget_action = 'BLOCK') AS blocked_count,
              APPROX_TOP_COUNT(NULLIF(served_model, ''), 1)[SAFE_OFFSET(0)].value AS top_model,
              APPROX_TOP_COUNT(NULLIF(team_id, ''), 1)[SAFE_OFFSET(0)].value AS top_team_id
            FROM \`${this.finopsTable}\`
            WHERE ${where}
            GROUP BY 1
            ORDER BY total_usd DESC, req_count DESC, dim_key ASC
            LIMIT @dimLimit
          `,
          params: [
            ...params,
            { name: 'dimLimit', parameterType: { type: 'INT64' }, parameterValue: { value: String(limit) } },
          ] as BqQueryParameter[],
        });

        const repoQ = buildDimQuery(ATTRIBUTION_KEY_SQL.repo, 100);
        const projectQ = buildDimQuery(ATTRIBUTION_KEY_SQL.project, 100);
        const workflowQ = buildDimQuery("COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'unattributed')", 25);

        const workflowTrendSql = `
          SELECT
            FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
            COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'unattributed') AS workflow_key,
            COUNT(*) AS req_count,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}
          GROUP BY 1, 2
          ORDER BY 1 ASC
        `;
        const trendParams: BqQueryParameter[] = [
          ...params,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
        ];

        try {
          const [covRows, repoRows, projectRows, workflowRows, trendRows] = await Promise.all([
            this.runQuery(projectId, coverageSql, params),
            this.runQuery(projectId, repoQ.sql, repoQ.params),
            this.runQuery(projectId, projectQ.sql, projectQ.params),
            this.runQuery(projectId, workflowQ.sql, workflowQ.params),
            this.runQuery(projectId, workflowTrendSql, trendParams),
          ]);

          const cov = covRows[0] ?? {};
          const totalRequests = Math.round(toNum(cov.total_requests));
          const totalSpendUsd = round6(toNum(cov.total_spend_usd));
          const repoTaggedRequests = Math.round(toNum(cov.repo_tagged_requests));
          const repoTaggedSpendUsd = round6(toNum(cov.repo_tagged_spend_usd));
          const projectTaggedRequests = Math.round(toNum(cov.project_tagged_requests));
          const projectTaggedSpendUsd = round6(toNum(cov.project_tagged_spend_usd));
          const workflowTaggedRequests = Math.round(toNum(cov.workflow_tagged_requests));
          const workflowTaggedSpendUsd = round6(toNum(cov.workflow_tagged_spend_usd));

          const mapDimRows = (
            rows: Array<Record<string, unknown>>,
            dim: AttributionDimension,
          ): DeepDiveAttributionRow[] =>
            rows
              .filter((r) => Boolean(toStr(r.dim_key)))
              .map((r) => {
                const key = toStr(r.dim_key);
                const isUnattributed = key === 'unattributed';
                const label =
                  dim === 'workflow'
                    ? (WORKFLOW_TYPE_LABELS[key] ?? key)
                    : isUnattributed
                      ? 'Unattributed'
                      : key;
                const reqCount = Math.round(toNum(r.req_count));
                const usd = round6(toNum(r.total_usd));
                const inputTokens = Math.round(toNum(r.input_tokens));
                const cachedInputTokens = Math.min(inputTokens, Math.round(toNum(r.cached_input_tokens)));
                const outputTokens = Math.round(toNum(r.output_tokens));
                const thinkingTokens = Math.round(toNum(r.thinking_tokens));
                const topModel = toNullStr(r.top_model);
                const { entry } = resolveModelMeta(topModel ?? '', options?.catalogById);
                const cacheSavingsUsd = topModel
                  ? computeCostBreakdown({
                      modelId: topModel,
                      inputTokens,
                      cachedTokens: cachedInputTokens,
                      outputTokens,
                      thinkingTokens,
                      pricingEntry: entry,
                    }).cacheSavingsUsd
                  : 0;
                return {
                  dimension: dim,
                  key,
                  label,
                  isUnattributed,
                  totalUsd: usd,
                  sharePct:
                    totalSpendUsd > 0
                      ? round1((usd / totalSpendUsd) * 100)
                      : totalRequests > 0
                        ? round1((reqCount / totalRequests) * 100)
                        : 0,
                  requestCount: reqCount,
                  sessionCount: Math.round(toNum(r.session_count)),
                  activeUsersCount: Math.round(toNum(r.active_users_count)),
                  inputTokens,
                  cachedInputTokens,
                  outputTokens,
                  thinkingTokens,
                  totalTokens: inputTokens + outputTokens + thinkingTokens,
                  cacheHitRatePct: inputTokens > 0 ? round1((cachedInputTokens / inputTokens) * 100) : 0,
                  cacheSavingsUsd: round6(cacheSavingsUsd),
                  downgradedCount: Math.round(toNum(r.downgraded_count)),
                  blockedCount: Math.round(toNum(r.blocked_count)),
                  avgCostPerRequestUsd: reqCount > 0 ? round6(usd / reqCount) : 0,
                  topModel,
                  topTeamName: toNullStr(r.top_team_id),
                };
              });

          const byRepo = mapDimRows(repoRows, 'repo');
          const byProject = mapDimRows(projectRows, 'project');
          const byWorkflow = mapDimRows(workflowRows, 'workflow');

          const trendByDay = new Map<string, DeepDiveWorkflowTrendPoint>();
          for (const r of trendRows) {
            const date = toStr(r.usage_date);
            if (!date) continue;
            const wf = toStr(r.workflow_key, 'unattributed');
            const usd = Math.max(0, toNum(r.total_usd));
            const reqs = Math.round(toNum(r.req_count));
            let pt = trendByDay.get(date);
            if (!pt) {
              pt = {
                date,
                totalUsd: 0,
                interactiveIdeUsd: 0,
                ciAgentUsd: 0,
                backgroundSubagentUsd: 0,
                apiUsd: 0,
                unattributedUsd: 0,
                totalRequests: 0,
                byWorkflow: {},
              };
              trendByDay.set(date, pt);
            }
            pt.totalUsd = round6(pt.totalUsd + usd);
            pt.totalRequests += reqs;
            pt.byWorkflow![wf] = round6((pt.byWorkflow![wf] ?? 0) + usd);
            if (wf === 'interactive_ide') pt.interactiveIdeUsd = round6(pt.interactiveIdeUsd + usd);
            else if (wf === 'ci_agent') pt.ciAgentUsd = round6(pt.ciAgentUsd + usd);
            else if (wf === 'background_subagent') pt.backgroundSubagentUsd = round6(pt.backgroundSubagentUsd + usd);
            else if (wf === 'api') pt.apiUsd = round6(pt.apiUsd + usd);
            else pt.unattributedUsd = round6(pt.unattributedUsd + usd);
          }

          const workflowTrend = Array.from(trendByDay.values()).sort((a, b) =>
            a.date.localeCompare(b.date),
          );

          const selectedPool =
            dimension === 'repo' ? byRepo : dimension === 'project' ? byProject : byWorkflow;
          const searchNeedle = filter.search?.trim().toLowerCase() ?? '';
          const filtered = searchNeedle
            ? selectedPool.filter(
                (row) =>
                  row.key.toLowerCase().includes(searchNeedle) ||
                  row.label.toLowerCase().includes(searchNeedle),
              )
            : selectedPool;
          const sorted = [...filtered].sort((a, b) => {
            if (filter.sortBy === 'requestCount') return b.requestCount - a.requestCount;
            if (filter.sortBy === 'activeUsersCount') return b.activeUsersCount - a.activeUsersCount;
            if (filter.sortBy === 'sessionCount') return b.sessionCount - a.sessionCount;
            return b.totalUsd - a.totalUsd || b.requestCount - a.requestCount;
          });
          const total = sorted.length;
          const offset = (page - 1) * pageSize;

          return {
            dimension,
            coverage: {
              totalRequests,
              totalSpendUsd,
              repoTaggedRequests,
              repoTaggedSpendUsd,
              repoCoveragePct: totalRequests > 0 ? round1((repoTaggedRequests / totalRequests) * 100) : 0,
              projectTaggedRequests,
              projectTaggedSpendUsd,
              projectCoveragePct: totalRequests > 0 ? round1((projectTaggedRequests / totalRequests) * 100) : 0,
              workflowTaggedRequests,
              workflowTaggedSpendUsd,
              workflowCoveragePct: totalRequests > 0 ? round1((workflowTaggedRequests / totalRequests) * 100) : 0,
            },
            byRepo,
            byProject,
            byWorkflow,
            workflowTrend,
            items: sorted.slice(offset, offset + pageSize),
            total,
            page,
            pageSize,
            totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/unrecognized name|not found/i.test(msg)) {
            return empty;
          }
          throw err;
        }
      },
    );
  }

  /**
   * 3. Governance deep-dive push-down: downgrade transition matrix, scope-action breakdown,
   * error code Pareto, 4-tier long-context cliffs + top offenders, and SQL threshold backtesting.
   */
  public async getDeepDiveGovernance(
    filter: BigQueryDeepDiveFilter,
    backtestOrOptions?:
      | BigQueryGovernanceBacktestOptions
      | {
          timeZone?: string;
          catalogById?: Map<string, ModelCatalogEntry>;
          backtest?: BigQueryGovernanceBacktestOptions;
        }
      | null,
    timeZoneArg?: string,
    extraOptions?: { catalogById?: Map<string, ModelCatalogEntry> },
  ): Promise<BigQueryDeepDiveGovernanceResult> {
    const isWrappedOptions =
      backtestOrOptions !== null &&
      backtestOrOptions !== undefined &&
      typeof backtestOrOptions === 'object' &&
      ('backtest' in backtestOrOptions ||
        'timeZone' in backtestOrOptions ||
        'catalogById' in backtestOrOptions);
    const wrapped = isWrappedOptions
      ? (backtestOrOptions as {
          timeZone?: string;
          catalogById?: Map<string, ModelCatalogEntry>;
          backtest?: BigQueryGovernanceBacktestOptions;
        })
      : undefined;
    const options = {
      timeZone: timeZoneArg ?? wrapped?.timeZone,
      catalogById: extraOptions?.catalogById ?? wrapped?.catalogById,
      backtest: isWrappedOptions
        ? wrapped?.backtest
        : ((backtestOrOptions as BigQueryGovernanceBacktestOptions | null | undefined) ?? undefined),
    };
    const empty: BigQueryDeepDiveGovernanceResult = {
      summary: {
        totalRequests: 0,
        allowCount: 0,
        downgradeCount: 0,
        blockCount: 0,
        errorCount: 0,
        downgradeRatePct: 0,
        blockRatePct: 0,
        estimatedDowngradeSavingsUsd: 0,
        longContextRequests: 0,
        longContextSurchargeUsd: 0,
        requestEnvelope: {
          p50InputTokens: 0,
          p95InputTokens: 0,
          maxInputTokens: 0,
          p95RequestUsd: 0,
          maxRequestUsd: 0,
          p95SchemaEstTokens: 0,
          peakRpm: 0,
          peakTpm: 0,
        },
      },
      downgradeTransitions: [],
      scopeActions: [],
      errorCodePareto: [],
      longContextOffenders: [],
      longContextTiers: [
        { id: 'le_100k', label: '<= 100k', requests: 0, costUsd: 0, surchargeUsd: 0 },
        { id: '100k_200k', label: '100k-200k', requests: 0, costUsd: 0, surchargeUsd: 0 },
        { id: '200k_272k', label: '200k-272k', requests: 0, costUsd: 0, surchargeUsd: 0 },
        { id: 'gt_272k', label: '> 272k', requests: 0, costUsd: 0, surchargeUsd: 0 },
      ],
      userSpendDistribution: [],
      thresholdBacktest: null,
    };
    if (!this.finopsTable) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const cacheKey = JSON.stringify({ filter, tz, backtest: options?.backtest ?? null });
    return this.getOrLoadCached(
      this.deepDiveGovernanceCache,
      this.deepDiveGovernanceInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);

        const summarySql = `
          WITH scoped AS (
            SELECT
              budget_action,
              http_status,
              COALESCE(input_tokens, 0) AS input_tokens,
              COALESCE(output_tokens, 0) AS output_tokens,
              COALESCE(thinking_tokens, 0) AS thinking_tokens,
              COALESCE(estimated_usd, 0) AS estimated_usd,
              COALESCE(tool_schema_est_tokens, 0) AS tool_schema_est_tokens,
              TIMESTAMP_TRUNC(event_ts, MINUTE) AS minute_bucket
            FROM \`${this.finopsTable}\`
            WHERE ${where}
          ),
          per_min AS (
            SELECT
              minute_bucket,
              COUNT(*) AS rpm,
              SUM(input_tokens + output_tokens + thinking_tokens) AS tpm
            FROM scoped
            GROUP BY 1
          )
          SELECT
            COUNT(*) AS total_requests,
            COUNTIF(COALESCE(budget_action, 'ALLOW') = 'ALLOW') AS allow_count,
            COUNTIF(budget_action = 'DOWNGRADE') AS downgrade_count,
            COUNTIF(budget_action = 'BLOCK') AS block_count,
            COUNTIF(COALESCE(http_status, 200) >= 400) AS error_count,
            COUNTIF(input_tokens > 100000) AS long_context_requests,
            APPROX_QUANTILES(IF(input_tokens > 0, input_tokens, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_input_tokens,
            APPROX_QUANTILES(IF(input_tokens > 0, input_tokens, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_input_tokens,
            COALESCE(MAX(input_tokens), 0) AS max_input_tokens,
            APPROX_QUANTILES(IF(estimated_usd > 0, estimated_usd, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_request_usd,
            COALESCE(MAX(estimated_usd), 0) AS max_request_usd,
            APPROX_QUANTILES(IF(tool_schema_est_tokens > 0, tool_schema_est_tokens, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_schema_est_tokens,
            (SELECT COALESCE(MAX(rpm), 0) FROM per_min) AS peak_rpm,
            (SELECT COALESCE(MAX(tpm), 0) FROM per_min) AS peak_tpm
          FROM scoped
        `;

        const downgradeSql = `
          SELECT
            COALESCE(requested_model, '') AS requested_model,
            COALESCE(served_model, '') AS served_model,
            COALESCE(NULLIF(triggered_scope, ''), 'user_monthly') AS triggered_scope,
            COUNT(*) AS req_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS actual_usd,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
            SUM(COALESCE(output_tokens, 0)) AS output_tokens,
            SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND budget_action = 'DOWNGRADE'
          GROUP BY 1, 2, 3
          ORDER BY req_count DESC
          LIMIT 100
        `;

        const scopeActionSql = `
          SELECT
            COALESCE(NULLIF(triggered_scope, ''), 'none') AS triggered_scope,
            COALESCE(budget_action, 'ALLOW') AS budget_action,
            COUNT(*) AS req_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND (budget_action IN ('DOWNGRADE', 'BLOCK') OR NULLIF(triggered_scope, '') IS NOT NULL)
          GROUP BY 1, 2
          ORDER BY req_count DESC
          LIMIT 100
        `;

        const errorParetoSql = `
          SELECT
            COALESCE(
              NULLIF(TRIM(error_code), ''),
              CASE
                WHEN COALESCE(http_status, 200) = 429 THEN 'HTTP_429_RATE_OR_BUDGET'
                WHEN COALESCE(http_status, 200) = 403 THEN 'HTTP_403_FORBIDDEN'
                WHEN COALESCE(http_status, 200) = 400 THEN 'HTTP_400_BAD_REQUEST'
                WHEN COALESCE(http_status, 200) = 499 THEN 'HTTP_499_CLIENT_CANCELED'
                WHEN COALESCE(http_status, 200) >= 500 THEN CONCAT('HTTP_', CAST(http_status AS STRING), '_UPSTREAM')
                ELSE CONCAT('HTTP_', CAST(COALESCE(http_status, 0) AS STRING))
              END
            ) AS error_code,
            APPROX_TOP_COUNT(COALESCE(http_status, 0), 1)[SAFE_OFFSET(0)].value AS http_status,
            COUNT(*) AS err_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            APPROX_TOP_COUNT(NULLIF(served_model, ''), 1)[SAFE_OFFSET(0)].value AS top_model,
            APPROX_TOP_COUNT(NULLIF(client_surface, ''), 1)[SAFE_OFFSET(0)].value AS top_surface
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND (COALESCE(http_status, 200) >= 400 OR NULLIF(TRIM(error_code), '') IS NOT NULL)
          GROUP BY 1
          ORDER BY err_count DESC
          LIMIT 50
        `;

        const offendersSql = `
          SELECT
            user_id,
            ANY_VALUE(user_email) AS user_email,
            ANY_VALUE(bu_id) AS bu_id,
            ANY_VALUE(team_id) AS team_id,
            COUNT(*) AS long_context_requests,
            COUNTIF(COALESCE(input_tokens, 0) > 200000) AS over_200k_requests,
            COUNTIF(COALESCE(input_tokens, 0) > 272000) AS over_272k_requests,
            MAX(COALESCE(input_tokens, 0)) AS max_input_tokens,
            ROUND(AVG(COALESCE(input_tokens, 0))) AS avg_input_tokens,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd,
            APPROX_TOP_COUNT(NULLIF(served_model, ''), 1)[SAFE_OFFSET(0)].value AS top_model,
            ANY_VALUE(NULLIF(trace_id, '')) AS sample_trace_id
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND COALESCE(input_tokens, 0) > 100000
          GROUP BY user_id
          ORDER BY total_usd DESC, long_context_requests DESC
          LIMIT 50
        `;

        const userSpendDistSql = `
          WITH user_daily AS (
            SELECT
              user_id,
              ANY_VALUE(user_email) AS user_email,
              ANY_VALUE(bu_id) AS bu_id,
              ANY_VALUE(team_id) AS team_id,
              FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
              SUM(COALESCE(estimated_usd, 0)) AS day_usd,
              COUNT(*) AS day_reqs,
              MAX(COALESCE(input_tokens, 0)) AS day_max_input_tokens,
              MAX(COALESCE(estimated_usd, 0)) AS day_max_req_usd
            FROM \`${this.finopsTable}\`
            WHERE ${where}
              AND NULLIF(user_id, '') IS NOT NULL
            GROUP BY user_id, usage_date
          )
          SELECT
            user_id,
            ANY_VALUE(user_email) AS user_email,
            ANY_VALUE(bu_id) AS bu_id,
            ANY_VALUE(team_id) AS team_id,
            ROUND(SUM(day_usd), 6) AS total_usd,
            ROUND(MAX(day_usd), 6) AS max_daily_usd,
            SUM(day_reqs) AS request_count,
            MAX(day_max_input_tokens) AS max_input_tokens,
            ROUND(MAX(day_max_req_usd), 6) AS max_request_usd
          FROM user_daily
          GROUP BY user_id
          ORDER BY total_usd DESC
          LIMIT 1000
        `;
        const userDistParams: BqQueryParameter[] = [
          ...params,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
        ];

        const bt = options?.backtest;
        const hasBacktest =
          bt !== undefined &&
          (bt.dailyCapUsd != null ||
            bt.monthlyCapUsd != null ||
            bt.maxInputTokens != null ||
            bt.maxCostPerRequestUsd != null);

        const backtestPromise = hasBacktest
          ? (() => {
              const btParams: BqQueryParameter[] = [
                ...params,
                { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
                {
                  name: 'simDailyCap',
                  parameterType: { type: 'FLOAT64' },
                  parameterValue: { value: String(bt.dailyCapUsd ?? -1) },
                },
                {
                  name: 'simMonthlyCap',
                  parameterType: { type: 'FLOAT64' },
                  parameterValue: { value: String(bt.monthlyCapUsd ?? -1) },
                },
                {
                  name: 'simMaxInputTokens',
                  parameterType: { type: 'INT64' },
                  parameterValue: { value: String(bt.maxInputTokens != null ? Math.floor(bt.maxInputTokens) : -1) },
                },
                {
                  name: 'simMaxReqUsd',
                  parameterType: { type: 'FLOAT64' },
                  parameterValue: { value: String(bt.maxCostPerRequestUsd ?? -1) },
                },
                {
                  name: 'simDowngradeFactor',
                  parameterType: { type: 'FLOAT64' },
                  parameterValue: { value: String((bt.downgradePct ?? 90) / 100) },
                },
                {
                  name: 'simHardStopFactor',
                  parameterType: { type: 'FLOAT64' },
                  parameterValue: { value: String((bt.hardStopPct ?? 100) / 100) },
                },
              ];
              const btSql = `
                WITH scoped AS (
                  SELECT
                    user_id,
                    FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
                    COALESCE(input_tokens, 0) AS input_tokens,
                    COALESCE(estimated_usd, 0) AS estimated_usd
                  FROM \`${this.finopsTable}\`
                  WHERE ${where}
                    AND NULLIF(user_id, '') IS NOT NULL
                ),
                user_day AS (
                  SELECT user_id, usage_date, SUM(estimated_usd) AS day_usd
                  FROM scoped
                  GROUP BY 1, 2
                ),
                user_tot AS (
                  SELECT
                    user_id,
                    SUM(day_usd) AS user_usd,
                    MAX(day_usd) AS max_day_usd,
                    SUM(GREATEST(day_usd - IF(@simDailyCap >= 0, @simDailyCap, day_usd), 0)) AS daily_excess_usd
                  FROM user_day
                  GROUP BY 1
                ),
                req_eval AS (
                  SELECT
                    s.user_id,
                    s.estimated_usd,
                    (
                      (@simMaxInputTokens >= 0 AND s.input_tokens > @simMaxInputTokens)
                      OR (@simMaxReqUsd >= 0 AND s.estimated_usd > @simMaxReqUsd)
                      OR (@simDailyCap >= 0 AND d.day_usd > @simDailyCap)
                      OR (@simMonthlyCap >= 0 AND t.user_usd >= @simMonthlyCap * @simHardStopFactor)
                    ) AS impacted
                  FROM scoped s
                  JOIN user_day d ON d.user_id = s.user_id AND d.usage_date = s.usage_date
                  JOIN user_tot t ON t.user_id = s.user_id
                )
                SELECT
                  COUNT(*) AS total_reqs,
                  COUNT(DISTINCT user_id) AS total_users,
                  COUNTIF(impacted) AS impacted_reqs,
                  COUNT(DISTINCT IF(impacted, user_id, NULL)) AS impacted_users,
                  COALESCE(SUM(IF(impacted, estimated_usd, 0)), 0) AS impacted_spend_usd,
                  (
                    SELECT COALESCE(SUM(
                      GREATEST(
                        IF(@simMonthlyCap >= 0, GREATEST(user_usd - (@simMonthlyCap * @simHardStopFactor), 0), 0),
                        IF(@simDailyCap >= 0, daily_excess_usd, 0)
                      )
                    ), 0)
                    FROM user_tot
                  ) AS cap_savings_usd,
                  (
                    SELECT COUNTIF(@simMonthlyCap >= 0 AND user_usd >= @simMonthlyCap * @simDowngradeFactor)
                    FROM user_tot
                  ) AS would_downgrade_users,
                  (
                    SELECT COUNTIF((@simMonthlyCap >= 0 AND user_usd >= @simMonthlyCap * @simHardStopFactor) OR (@simDailyCap >= 0 AND max_day_usd >= @simDailyCap))
                    FROM user_tot
                  ) AS would_block_users
                FROM req_eval
              `;
              return this.runQuery(projectId, btSql, btParams);
            })()
          : Promise.resolve(null);

        const [
          summaryRows,
          downgradeRows,
          scopeActionRows,
          errorRows,
          offenderRows,
          promptLengths,
          userDistRows,
          backtestRows,
        ] = await Promise.all([
          this.runQuery(projectId, summarySql, params),
          this.runQuery(projectId, downgradeSql, params),
          this.runQuery(projectId, scopeActionSql, params),
          this.runQuery(projectId, errorParetoSql, params),
          this.runQuery(projectId, offendersSql, params),
          this.getPromptLengths(filter, { catalogById: options?.catalogById }),
          this.runQuery(projectId, userSpendDistSql, userDistParams),
          backtestPromise,
        ]);

        const sum = summaryRows[0] ?? {};
        const totalRequests = Math.round(toNum(sum.total_requests));
        const allowCount = Math.round(toNum(sum.allow_count));
        const downgradeCount = Math.round(toNum(sum.downgrade_count));
        const blockCount = Math.round(toNum(sum.block_count));
        const errorCount = Math.round(toNum(sum.error_count));
        const longContextRequests = Math.round(toNum(sum.long_context_requests));

        let estimatedDowngradeSavingsUsd = 0;
        const downgradeTransitions: DowngradeTransitionRow[] = downgradeRows.map((r) => {
          const reqModel = toStr(r.requested_model, 'unknown');
          const srvModel = toStr(r.served_model, 'unknown');
          const reqCount = Math.round(toNum(r.req_count));
          const actualUsd = round6(toNum(r.actual_usd));
          const reqMeta = resolveModelMeta(reqModel, options?.catalogById);
          const srvMeta = resolveModelMeta(srvModel, options?.catalogById);
          const counterfactualUsd = computeCostBreakdown({
            modelId: reqMeta.modelId,
            inputTokens: Math.round(toNum(r.input_tokens)),
            cachedTokens: Math.round(toNum(r.cached_input_tokens)),
            outputTokens: Math.round(toNum(r.output_tokens)),
            thinkingTokens: Math.round(toNum(r.thinking_tokens)),
            pricingEntry: reqMeta.entry,
          }).costUsd;
          const savingsUsd = round6(Math.max(0, counterfactualUsd - actualUsd));
          estimatedDowngradeSavingsUsd = round6(estimatedDowngradeSavingsUsd + savingsUsd);
          return {
            requestedModel: reqMeta.modelId,
            requestedDisplayName: reqMeta.displayName,
            servedModel: srvMeta.modelId,
            servedDisplayName: srvMeta.displayName,
            requestCount: reqCount,
            sharePct: downgradeCount > 0 ? round1((reqCount / downgradeCount) * 100) : 0,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            actualUsd,
            estimatedSavingsUsd: savingsUsd,
            triggeredScope: toNullStr(r.triggered_scope),
          };
        });

        const totalActionEvents = scopeActionRows.reduce((acc, r) => acc + Math.round(toNum(r.req_count)), 0);
        const scopeActions: ScopeActionRow[] = scopeActionRows.map((r) => {
          const reqCount = Math.round(toNum(r.req_count));
          return {
            triggeredScope: toStr(r.triggered_scope, 'none'),
            budgetAction: toStr(r.budget_action, 'ALLOW') as BudgetDecision,
            requestCount: reqCount,
            sharePct: totalActionEvents > 0 ? round1((reqCount / totalActionEvents) * 100) : 0,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            totalUsd: round6(toNum(r.total_usd)),
          };
        });

        const totalErrors = errorRows.reduce((acc, r) => acc + Math.round(toNum(r.err_count)), 0);
        let runningPct = 0;
        const errorCodePareto: ErrorCodeParetoRow[] = errorRows.map((r) => {
          const count = Math.round(toNum(r.err_count));
          const sharePct = totalErrors > 0 ? round1((count / totalErrors) * 100) : 0;
          runningPct = Math.min(100, round1(runningPct + sharePct));
          const httpRaw = toOptNum(r.http_status);
          return {
            errorCode: toStr(r.error_code, 'UNKNOWN_ERROR'),
            httpStatus: httpRaw !== null && httpRaw > 0 ? Math.round(httpRaw) : null,
            count,
            sharePct,
            cumulativePct: runningPct,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            topModel: toNullStr(r.top_model),
            topSurface: toNullStr(r.top_surface),
          };
        });

        const longContextOffenders: LongContextOffenderRow[] = offenderRows.map((r) => {
          const topModel = toStr(r.top_model, 'unknown');
          const { entry } = resolveModelMeta(topModel, options?.catalogById);
          const totalUsd = round6(toNum(r.total_usd));
          const maxTokens = Math.round(toNum(r.max_input_tokens));
          const tierId =
            maxTokens > 272_000 ? 'gt_272k' : maxTokens > 200_000 ? '200k_272k' : '100k_200k';
          const estimatedSurchargeUsd = round6(
            computeLongContextSurchargeUsd(totalUsd, entry, tierId),
          );
          const userEmail = toStr(r.user_email);
          const buId = toStr(r.bu_id);
          const teamId = toStr(r.team_id);
          return {
            userId: toStr(r.user_id),
            userEmail,
            displayName: userEmail || toStr(r.user_id),
            buId,
            buName: buId,
            teamId,
            teamName: teamId,
            longContextRequests: Math.round(toNum(r.long_context_requests)),
            over200kRequests: Math.round(toNum(r.over_200k_requests)),
            over272kRequests: Math.round(toNum(r.over_272k_requests)),
            maxInputTokens: maxTokens,
            avgInputTokens: Math.round(toNum(r.avg_input_tokens)),
            totalUsd,
            estimatedSurchargeUsd,
            topModel,
            sampleTraceId: toNullStr(r.sample_trace_id),
          };
        });

        const longContextTiers = promptLengths.granularBuckets ?? [];
        const longContextSurchargeUsd = round6(
          longContextTiers.reduce((acc, b) => acc + b.surchargeUsd, 0),
        );

        const userSpendDistribution: BigQueryGovernanceUserSpendRow[] = userDistRows.map((r) => ({
          userId: toStr(r.user_id),
          userEmail: toStr(r.user_email),
          buId: toStr(r.bu_id),
          teamId: toStr(r.team_id),
          totalUsd: round6(toNum(r.total_usd)),
          maxDailyUsd: round6(toNum(r.max_daily_usd)),
          requestCount: Math.round(toNum(r.request_count)),
          maxInputTokens: Math.round(toNum(r.max_input_tokens)),
          maxRequestUsd: round6(toNum(r.max_request_usd)),
        }));

        let thresholdBacktest: ThresholdBacktestResult | null = null;
        if (hasBacktest && backtestRows && backtestRows[0]) {
          const br = backtestRows[0];
          const totalReqsEval = Math.round(toNum(br.total_reqs));
          const totalUsersEval = Math.round(toNum(br.total_users));
          const impactedReqs = Math.round(toNum(br.impacted_reqs));
          const impactedUsers = Math.round(toNum(br.impacted_users));
          const impactedSpendUsd = round6(toNum(br.impacted_spend_usd));
          const capSavings = round6(toNum(br.cap_savings_usd));
          thresholdBacktest = {
            simulatedDailyCapUsd: bt?.dailyCapUsd ?? null,
            simulatedMonthlyCapUsd: bt?.monthlyCapUsd ?? null,
            simulatedMaxInputTokens: bt?.maxInputTokens ?? null,
            simulatedMaxCostPerRequestUsd: bt?.maxCostPerRequestUsd ?? null,
            totalRequestsEvaluated: totalReqsEval,
            totalUsersEvaluated: totalUsersEval,
            impactedRequestsCount: impactedReqs,
            impactedRequestsPct: totalReqsEval > 0 ? round1((impactedReqs / totalReqsEval) * 100) : 0,
            impactedUsersCount: impactedUsers,
            impactedUsersPct: totalUsersEval > 0 ? round1((impactedUsers / totalUsersEval) * 100) : 0,
            impactedSpendUsd,
            estimatedSavingsUsd: capSavings > 0 ? capSavings : impactedSpendUsd,
            wouldDowngradeUsersCount: Math.round(toNum(br.would_downgrade_users)),
            wouldBlockUsersCount: Math.round(toNum(br.would_block_users)),
          };
        }

        return {
          summary: {
            totalRequests,
            allowCount,
            downgradeCount,
            blockCount,
            errorCount,
            downgradeRatePct: totalRequests > 0 ? round2((downgradeCount / totalRequests) * 100) : 0,
            blockRatePct: totalRequests > 0 ? round2((blockCount / totalRequests) * 100) : 0,
            estimatedDowngradeSavingsUsd,
            longContextRequests,
            longContextSurchargeUsd,
            requestEnvelope: {
              p50InputTokens: Math.round(toNum(sum.p50_input_tokens)),
              p95InputTokens: Math.round(toNum(sum.p95_input_tokens)),
              maxInputTokens: Math.round(toNum(sum.max_input_tokens)),
              p95RequestUsd: round6(toNum(sum.p95_request_usd)),
              maxRequestUsd: round6(toNum(sum.max_request_usd)),
              p95SchemaEstTokens: Math.round(toNum(sum.p95_schema_est_tokens)),
              peakRpm: Math.round(toNum(sum.peak_rpm)),
              peakTpm: Math.round(toNum(sum.peak_tpm)),
            },
          },
          downgradeTransitions,
          scopeActions,
          errorCodePareto,
          longContextOffenders,
          longContextTiers,
          userSpendDistribution,
          thresholdBacktest,
        };
      },
    );
  }

  private loadPath(
    key: unknown[],
    run: (projectId: string) => Promise<Array<Record<string, unknown>>>,
  ): Promise<Array<Record<string, unknown>>> {
    if (!this.finopsTable) return Promise.resolve([]);
    return this.getOrLoadCached(this.pathCache, this.pathInflight, JSON.stringify(key), () =>
      run(this.finopsTable.split('.')[0]),
    );
  }

  /** Cost, tokens and typical response time of each model at each effort level. */
  public async getModelEfforts(filter: BigQueryDeepDiveFilter): Promise<ModelEffortRow[]> {
    const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
    const rows = await this.loadPath(['efforts', filter], (projectId) =>
      this.runEffortQuery(
        projectId,
        (effort) => `
          WITH ev AS (
            SELECT COALESCE(served_model, '') AS served_model, ${effort}, latency_ms,
                   COALESCE(estimated_usd, 0) AS usd,
                   COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0) AS tokens
            FROM \`${this.finopsTable}\`
            WHERE ${where}
              AND ${ANSWERED_SQL}
          ),
          keyed AS (
            SELECT served_model, NULLIF(LOWER(TRIM(effort)), '') AS effort_key, latency_ms, usd, tokens
            FROM ev
          )
          SELECT ${BASE_MODEL_SQL} AS model_key, effort_key, COUNT(*) AS req_cnt,
                 AVG(usd) AS avg_usd, AVG(tokens) AS avg_tokens,
                 APPROX_QUANTILES(latency_ms, 100)[SAFE_OFFSET(50)] AS typical_ms
          FROM keyed
          GROUP BY 1, 2
          ORDER BY req_cnt DESC
          LIMIT 200
        `,
        params,
      ),
    );
    return readModelEfforts(rows);
  }

  /** Every session in scope, grouped by its main model and its number of turns. */
  public async getSessionLengths(filter: BigQueryDeepDiveFilter): Promise<SessionLengthRow[]> {
    const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
    const rows = await this.loadPath(['session-lengths', filter], (projectId) =>
      this.runQuery(projectId, sessionLengthSql(`\`${this.finopsTable}\``, where), params),
    );
    return readSessionLengths(rows);
  }

  /** People and spend of each unit or team, by billing month. */
  public async getScopeMonths(
    filter: BigQueryDeepDiveFilter,
    level: 'bu' | 'team',
    months: readonly MonthStart[],
  ): Promise<ScopeMonthRow[]> {
    const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
    const rows = await this.loadPath(['scope-months', filter, level, months], (projectId) =>
      this.runQuery(
        projectId,
        scopeMonthSql(
          `\`${this.finopsTable}\``,
          where,
          level === 'bu' ? 'bu_id' : 'team_id',
          months,
          (iso) => `TIMESTAMP '${iso}'`,
        ),
        params,
      ),
    );
    return readScopeMonths(rows);
  }

  public async getDaySpend(filter: BigQueryDeepDiveFilter, timeZone?: string): Promise<DaySpendRow[]> {
    const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
    const tz = normalizeIanaTimeZone(timeZone);
    const rows = await this.loadPath(['day-spend', filter, tz], (projectId) =>
      this.runQuery(
        projectId,
        `
          SELECT FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS day_key,
                 COALESCE(SUM(estimated_usd), 0) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}
          GROUP BY 1
          ORDER BY 1
        `,
        [...params, { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } }],
      ),
    );
    return readDaySpend(rows);
  }

  /**
   * 4. Reliability & SLO deep-dive push-down: daily SLO availability %, `APPROX_QUANTILES`
   * latency (p50/p95/p99) & TTFT (p50/p95), avg/p95 `budget_check_ms` & `model_armor_ms`,
   * plus per-model and per-surface reliability breakdowns.
   */
  public async getDeepDiveReliability(
    filter: BigQueryDeepDiveFilter,
    timeZoneOrOptions?:
      | string
      | {
          timeZone?: string;
          sloTargetPct?: number;
          catalogById?: Map<string, ModelCatalogEntry>;
        },
    sloTargetPctArg?: number,
  ): Promise<BigQueryDeepDiveReliabilityResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions, sloTargetPct: sloTargetPctArg }
        : { ...(timeZoneOrOptions ?? {}), sloTargetPct: sloTargetPctArg ?? timeZoneOrOptions?.sloTargetPct };
    const sloTargetPct = options.sloTargetPct ?? 99.5;
    const empty: BigQueryDeepDiveReliabilityResult = {
      sloTargetPct,
      summary: {
        totalRequests: 0,
        successCount: 0,
        error4xxCount: 0,
        error5xxCount: 0,
        availabilityPct: 100,
        errorRatePct: 0,
        errorBudgetRemainingPct: 100,
        p50LatencyMs: null,
        p95LatencyMs: null,
        p99LatencyMs: null,
        p50TtftMs: null,
        p95TtftMs: null,
        avgBudgetCheckMs: null,
        p95BudgetCheckMs: null,
        avgModelArmorMs: null,
        p95ModelArmorMs: null,
      },
      sloDaily: [],
      byModel: [],
      bySurface: [],
      errorCodes: [],
    };
    if (!this.finopsTable) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const cacheKey = JSON.stringify({ filter, tz, sloTargetPct });
    return this.getOrLoadCached(
      this.deepDiveReliabilityCache,
      this.deepDiveReliabilityInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
        const tzParams: BqQueryParameter[] = [
          ...params,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
        ];

        const latencyExpr =
          "IF(COALESCE(latency_ms, 0) > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK', latency_ms, NULL)";
        const ttftExpr = 'IF(ttft_ms IS NOT NULL AND ttft_ms >= 0, ttft_ms, NULL)';
        const budgetMsExpr = 'IF(budget_check_ms IS NOT NULL AND budget_check_ms >= 0, budget_check_ms, NULL)';
        const armorMsExpr = 'IF(model_armor_ms IS NOT NULL AND model_armor_ms >= 0, model_armor_ms, NULL)';

        const summarySql = `
          SELECT
            COUNT(*) AS total_requests,
            COUNTIF(COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300) AS success_count,
            COUNTIF(COALESCE(http_status, 200) >= 400 AND COALESCE(http_status, 200) < 500) AS error_4xx_count,
            COUNTIF(COALESCE(http_status, 200) >= 500) AS error_5xx_count,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(99)] AS p99_latency_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_ttft_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_ttft_ms,
            ROUND(AVG(${budgetMsExpr}), 1) AS avg_budget_check_ms,
            APPROX_QUANTILES(${budgetMsExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_budget_check_ms,
            ROUND(AVG(${armorMsExpr}), 1) AS avg_model_armor_ms,
            APPROX_QUANTILES(${armorMsExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_model_armor_ms
          FROM \`${this.finopsTable}\`
          WHERE ${where}
        `;

        const sloDailySql = `
          SELECT
            FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
            COUNT(*) AS total_requests,
            COUNTIF(COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300) AS success_count,
            COUNTIF(COALESCE(http_status, 200) >= 400 AND COALESCE(http_status, 200) < 500) AS client_error_count,
            COUNTIF(COALESCE(http_status, 200) >= 500) AS server_error_count,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(99)] AS p99_latency_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_ttft_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_ttft_ms,
            ROUND(AVG(${budgetMsExpr}), 1) AS avg_budget_check_ms,
            ROUND(AVG(${armorMsExpr}), 1) AS avg_model_armor_ms
          FROM \`${this.finopsTable}\`
          WHERE ${where}
          GROUP BY 1
          ORDER BY 1 ASC
        `;

        const byModelSql = `
          SELECT
            COALESCE(NULLIF(served_model, ''), 'unknown') AS served_model,
            COUNT(*) AS req_count,
            COUNTIF(COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300) AS success_count,
            COUNTIF(COALESCE(http_status, 200) >= 400 AND COALESCE(http_status, 200) < 500) AS error_4xx_count,
            COUNTIF(COALESCE(http_status, 200) >= 500) AS error_5xx_count,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(99)] AS p99_latency_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_ttft_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_ttft_ms,
            ROUND(
              SAFE_DIVIDE(
                SUM(IF(COALESCE(latency_ms, 0) > 0, COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0), 0)),
                NULLIF(SUM(IF(COALESCE(latency_ms, 0) > 0, latency_ms, 0)) / 1000.0, 0)
              ),
              1
            ) AS avg_tokens_per_sec,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}
          GROUP BY 1
          ORDER BY req_count DESC
          LIMIT 50
        `;

        const bySurfaceSql = `
          SELECT
            ${APP_KEY_SQL} AS surface_key,
            COUNT(*) AS req_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            COUNTIF(COALESCE(http_status, 200) >= 500) AS error_5xx_count,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
            APPROX_QUANTILES(${latencyExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(99)] AS p99_latency_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_ttft_ms,
            APPROX_QUANTILES(${ttftExpr}, 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_ttft_ms,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${where}
          GROUP BY 1
          ORDER BY req_count DESC
          LIMIT 30
        `;

        const errorCodesSql = `
          SELECT
            COALESCE(NULLIF(TRIM(error_code), ''), CONCAT('HTTP_', CAST(COALESCE(http_status, 0) AS STRING))) AS error_code,
            APPROX_TOP_COUNT(COALESCE(http_status, 0), 1)[SAFE_OFFSET(0)].value AS http_status,
            COUNT(*) AS err_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            APPROX_TOP_COUNT(NULLIF(served_model, ''), 1)[SAFE_OFFSET(0)].value AS top_model,
            APPROX_TOP_COUNT(NULLIF(client_surface, ''), 1)[SAFE_OFFSET(0)].value AS top_surface
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND (COALESCE(http_status, 200) >= 400 OR NULLIF(TRIM(error_code), '') IS NOT NULL)
          GROUP BY 1
          ORDER BY err_count DESC
          LIMIT 25
        `;

        const [sumRows, dailyRows, modelRows, surfaceRows, errRows] = await Promise.all([
          this.runQuery(projectId, summarySql, params),
          this.runQuery(projectId, sloDailySql, tzParams),
          this.runQuery(projectId, byModelSql, params),
          this.runQuery(projectId, bySurfaceSql, params),
          this.runQuery(projectId, errorCodesSql, params),
        ]);

        const s = sumRows[0] ?? {};
        const totalRequests = Math.round(toNum(s.total_requests));
        const successCount = Math.round(toNum(s.success_count));
        const error4xxCount = Math.round(toNum(s.error_4xx_count));
        const error5xxCount = Math.round(toNum(s.error_5xx_count));
        const availabilityPct =
          totalRequests > 0 ? Number((((totalRequests - error5xxCount) / totalRequests) * 100).toFixed(3)) : 100;
        const errorRatePct =
          totalRequests > 0 ? Number(((error5xxCount / totalRequests) * 100).toFixed(3)) : 0;
        const allowedErrPct = Math.max(0.001, 100 - sloTargetPct);
        const errorBudgetRemainingPct = round1(
          Math.max(0, Math.min(100, ((allowedErrPct - errorRatePct) / allowedErrPct) * 100)),
        );

        const sloDaily: SloDailyPoint[] = dailyRows
          .filter((r) => Boolean(toStr(r.usage_date)))
          .map((r) => {
            const reqs = Math.round(toNum(r.total_requests));
            const s5xx = Math.round(toNum(r.server_error_count));
            return {
              date: toStr(r.usage_date),
              totalRequests: reqs,
              successCount: Math.round(toNum(r.success_count)),
              clientErrorCount: Math.round(toNum(r.client_error_count)),
              serverErrorCount: s5xx,
              availabilityPct: reqs > 0 ? Number((((reqs - s5xx) / reqs) * 100).toFixed(3)) : 100,
              errorRatePct: reqs > 0 ? Number(((s5xx / reqs) * 100).toFixed(3)) : 0,
              p50LatencyMs: toOptNum(r.p50_latency_ms) !== null ? Math.round(toNum(r.p50_latency_ms)) : null,
              p95LatencyMs: toOptNum(r.p95_latency_ms) !== null ? Math.round(toNum(r.p95_latency_ms)) : null,
              p99LatencyMs: toOptNum(r.p99_latency_ms) !== null ? Math.round(toNum(r.p99_latency_ms)) : null,
              p50TtftMs: toOptNum(r.p50_ttft_ms) !== null ? Math.round(toNum(r.p50_ttft_ms)) : null,
              p95TtftMs: toOptNum(r.p95_ttft_ms) !== null ? Math.round(toNum(r.p95_ttft_ms)) : null,
              avgBudgetCheckMs: toOptNum(r.avg_budget_check_ms),
              avgModelArmorMs: toOptNum(r.avg_model_armor_ms),
            };
          });

        const byModel: ModelReliabilityRow[] = modelRows.map((r) => {
          const meta = resolveModelMeta(toStr(r.served_model), options?.catalogById);
          const reqs = Math.round(toNum(r.req_count));
          const s5xx = Math.round(toNum(r.error_5xx_count));
          return {
            modelId: meta.modelId,
            displayName: meta.displayName,
            provider: meta.provider,
            requestCount: reqs,
            successCount: Math.round(toNum(r.success_count)),
            error4xxCount: Math.round(toNum(r.error_4xx_count)),
            error5xxCount: s5xx,
            availabilityPct: reqs > 0 ? Number((((reqs - s5xx) / reqs) * 100).toFixed(3)) : 100,
            errorRatePct: reqs > 0 ? Number(((s5xx / reqs) * 100).toFixed(3)) : 0,
            p50LatencyMs: toOptNum(r.p50_latency_ms) !== null ? Math.round(toNum(r.p50_latency_ms)) : null,
            p95LatencyMs: toOptNum(r.p95_latency_ms) !== null ? Math.round(toNum(r.p95_latency_ms)) : null,
            p99LatencyMs: toOptNum(r.p99_latency_ms) !== null ? Math.round(toNum(r.p99_latency_ms)) : null,
            p50TtftMs: toOptNum(r.p50_ttft_ms) !== null ? Math.round(toNum(r.p50_ttft_ms)) : null,
            p95TtftMs: toOptNum(r.p95_ttft_ms) !== null ? Math.round(toNum(r.p95_ttft_ms)) : null,
            avgTokensPerSec: toOptNum(r.avg_tokens_per_sec),
            totalUsd: round6(toNum(r.total_usd)),
          };
        });

        const bySurface: SurfaceReliabilityRow[] = surfaceRows.map((r) => {
          const reqs = Math.round(toNum(r.req_count));
          const s5xx = Math.round(toNum(r.error_5xx_count));
          return {
            clientSurface: normalizeClientSurface(toStr(r.surface_key, 'antigravity')),
            requestCount: reqs,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            availabilityPct: reqs > 0 ? Number((((reqs - s5xx) / reqs) * 100).toFixed(3)) : 100,
            errorRatePct: reqs > 0 ? Number(((s5xx / reqs) * 100).toFixed(3)) : 0,
            p50LatencyMs: toOptNum(r.p50_latency_ms) !== null ? Math.round(toNum(r.p50_latency_ms)) : null,
            p95LatencyMs: toOptNum(r.p95_latency_ms) !== null ? Math.round(toNum(r.p95_latency_ms)) : null,
            p99LatencyMs: toOptNum(r.p99_latency_ms) !== null ? Math.round(toNum(r.p99_latency_ms)) : null,
            p50TtftMs: toOptNum(r.p50_ttft_ms) !== null ? Math.round(toNum(r.p50_ttft_ms)) : null,
            p95TtftMs: toOptNum(r.p95_ttft_ms) !== null ? Math.round(toNum(r.p95_ttft_ms)) : null,
            totalUsd: round6(toNum(r.total_usd)),
          };
        });

        const totalErrs = errRows.reduce((acc, r) => acc + Math.round(toNum(r.err_count)), 0);
        let runningPct = 0;
        const errorCodes: ErrorCodeParetoRow[] = errRows.map((r) => {
          const count = Math.round(toNum(r.err_count));
          const sharePct = totalErrs > 0 ? round1((count / totalErrs) * 100) : 0;
          runningPct = Math.min(100, round1(runningPct + sharePct));
          const httpRaw = toOptNum(r.http_status);
          return {
            errorCode: toStr(r.error_code, 'UNKNOWN_ERROR'),
            httpStatus: httpRaw !== null && httpRaw > 0 ? Math.round(httpRaw) : null,
            count,
            sharePct,
            cumulativePct: runningPct,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            topModel: toNullStr(r.top_model),
            topSurface: toNullStr(r.top_surface),
          };
        });

        return {
          sloTargetPct,
          summary: {
            totalRequests,
            successCount,
            error4xxCount,
            error5xxCount,
            availabilityPct,
            errorRatePct,
            errorBudgetRemainingPct,
            p50LatencyMs: toOptNum(s.p50_latency_ms) !== null ? Math.round(toNum(s.p50_latency_ms)) : null,
            p95LatencyMs: toOptNum(s.p95_latency_ms) !== null ? Math.round(toNum(s.p95_latency_ms)) : null,
            p99LatencyMs: toOptNum(s.p99_latency_ms) !== null ? Math.round(toNum(s.p99_latency_ms)) : null,
            p50TtftMs: toOptNum(s.p50_ttft_ms) !== null ? Math.round(toNum(s.p50_ttft_ms)) : null,
            p95TtftMs: toOptNum(s.p95_ttft_ms) !== null ? Math.round(toNum(s.p95_ttft_ms)) : null,
            avgBudgetCheckMs: toOptNum(s.avg_budget_check_ms),
            p95BudgetCheckMs:
              toOptNum(s.p95_budget_check_ms) !== null ? Math.round(toNum(s.p95_budget_check_ms)) : null,
            avgModelArmorMs: toOptNum(s.avg_model_armor_ms),
            p95ModelArmorMs:
              toOptNum(s.p95_model_armor_ms) !== null ? Math.round(toNum(s.p95_model_armor_ms)) : null,
          },
          sloDaily,
          byModel,
          bySurface,
          errorCodes,
        };
      },
    );
  }

  /**
   * 5. Cohort retention (`DATE_TRUNC` first-seen user cohort joined with subsequent active
   * weeks/months), DAU/WAU/MAU stickiness trend, and user-level PAYG-vs-Seat breakeven curve.
   */
  public async getDeepDiveCohorts(
    filter: BigQueryDeepDiveFilter,
    seatPriceOrOptions?:
      | number
      | {
          granularity?: 'week' | 'month';
          seatBenchmarkUsd?: number;
          provisionedUsers?: number;
          timeZone?: string;
        },
    extraOptions?: {
      granularity?: 'week' | 'month';
      timeZone?: string;
      provisionedUsers?: number;
    },
  ): Promise<BigQueryDeepDiveCohortsResult> {
    const options =
      typeof seatPriceOrOptions === 'number'
        ? { ...(extraOptions ?? {}), seatBenchmarkUsd: seatPriceOrOptions }
        : { ...(seatPriceOrOptions ?? {}), ...(extraOptions ?? {}) };
    const granularity = options.granularity ?? 'week';
    const seatBenchmarkUsd = Math.max(1, options?.seatBenchmarkUsd ?? 30);
    const provisionedUsers = Math.max(0, Math.floor(options?.provisionedUsers ?? 0));
    const empty: BigQueryDeepDiveCohortsResult = {
      granularity,
      seatBenchmarkUsd,
      summary: {
        provisionedUsers,
        activeUsers: 0,
        avgDau: 0,
        avgWau: 0,
        mau: 0,
        stickinessPct: 0,
        usersBelowSeatBreakeven: 0,
        usersAboveSeatBreakeven: 0,
        paygVsSeatSavingsUsd: 0,
        medianRetentionPeriod1Pct: null,
      },
      cohorts: [],
      stickiness: [],
      seatBreakevenBins: [],
    };
    if (!this.finopsTable) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const cacheKey = JSON.stringify({ filter, granularity, seatBenchmarkUsd, provisionedUsers, tz });
    return this.getOrLoadCached(
      this.deepDiveCohortsCache,
      this.deepDiveCohortsInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);

        const periodTruncExpr =
          granularity === 'month'
            ? 'DATE_TRUNC(DATE(event_ts, @tz), MONTH)'
            : 'DATE_TRUNC(DATE(event_ts, @tz), WEEK(MONDAY))';
        const periodDiffExpr =
          granularity === 'month'
            ? 'DATE_DIFF(p.period_start, f.cohort_start, MONTH)'
            : 'DIV(DATE_DIFF(p.period_start, f.cohort_start, DAY), 7)';
        const cohortKeyFmt = granularity === 'month' ? '%Y-%m' : '%G-W%V';

        const cohortSql = `
          WITH user_periods AS (
            SELECT
              user_id,
              ${periodTruncExpr} AS period_start,
              SUM(COALESCE(estimated_usd, 0)) AS period_usd
            FROM \`${this.finopsTable}\`
            WHERE ${where}
              AND NULLIF(user_id, '') IS NOT NULL
            GROUP BY 1, 2
          ),
          user_first AS (
            SELECT
              user_id,
              MIN(period_start) AS cohort_start,
              SUM(period_usd) AS user_total_usd
            FROM user_periods
            GROUP BY user_id
          ),
          cohort_sizes AS (
            SELECT
              cohort_start,
              COUNT(*) AS cohort_size,
              SUM(user_total_usd) AS total_spend_usd
            FROM user_first
            GROUP BY cohort_start
          ),
          cohort_activity AS (
            SELECT
              f.cohort_start,
              ${periodDiffExpr} AS period_index,
              COUNT(DISTINCT p.user_id) AS active_users
            FROM user_first f
            JOIN user_periods p ON p.user_id = f.user_id
            GROUP BY 1, 2
          )
          SELECT
            FORMAT_DATE('${cohortKeyFmt}', cs.cohort_start) AS cohort_key,
            FORMAT_DATE('%Y-%m-%d', cs.cohort_start) AS cohort_start_date,
            cs.cohort_size,
            ROUND(cs.total_spend_usd, 6) AS total_spend_usd,
            ca.period_index,
            ca.active_users
          FROM cohort_sizes cs
          LEFT JOIN cohort_activity ca
            ON ca.cohort_start = cs.cohort_start
           AND ca.period_index BETWEEN 0 AND 11
          ORDER BY cs.cohort_start ASC, ca.period_index ASC
        `;
        const cohortParams: BqQueryParameter[] = [
          ...params,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
        ];

        // Stickiness needs a 29-day (696-hour) lookback prior to sinceIso for accurate rolling 30d MAU
        const stickinessWhere = where.replace(
          'event_ts >= @sinceTs',
          'event_ts >= TIMESTAMP_SUB(@sinceTs, INTERVAL 696 HOUR)',
        );
        const stickinessSql = `
          WITH daily_users AS (
            SELECT DISTINCT
              DATE(event_ts, @tz) AS usage_date,
              user_id
            FROM \`${this.finopsTable}\`
            WHERE ${stickinessWhere}
              AND NULLIF(user_id, '') IS NOT NULL
          ),
          distinct_days AS (
            SELECT DISTINCT usage_date
            FROM daily_users
            WHERE usage_date >= DATE(@sinceTs, @tz)
          )
          SELECT
            FORMAT_DATE('%Y-%m-%d', d.usage_date) AS usage_date,
            COUNT(DISTINCT IF(u.usage_date = d.usage_date, u.user_id, NULL)) AS dau,
            COUNT(DISTINCT IF(u.usage_date BETWEEN DATE_SUB(d.usage_date, INTERVAL 6 DAY) AND d.usage_date, u.user_id, NULL)) AS wau,
            COUNT(DISTINCT IF(u.usage_date BETWEEN DATE_SUB(d.usage_date, INTERVAL 29 DAY) AND d.usage_date, u.user_id, NULL)) AS mau
          FROM distinct_days d
          JOIN daily_users u
            ON u.usage_date BETWEEN DATE_SUB(d.usage_date, INTERVAL 29 DAY) AND d.usage_date
          GROUP BY 1
          ORDER BY 1 ASC
        `;

        const breakevenSql = `
          WITH user_spend AS (
            SELECT
              user_id,
              SUM(COALESCE(estimated_usd, 0)) AS total_usd
            FROM \`${this.finopsTable}\`
            WHERE ${where}
              AND NULLIF(user_id, '') IS NOT NULL
            GROUP BY user_id
          )
          SELECT
            CASE
              WHEN total_usd < 10 THEN '0_10'
              WHEN total_usd < 20 THEN '10_20'
              WHEN total_usd < 30 THEN '20_30'
              WHEN total_usd < 50 THEN '30_50'
              WHEN total_usd < 100 THEN '50_100'
              WHEN total_usd < 250 THEN '100_250'
              ELSE '250_plus'
            END AS bin_id,
            COUNT(*) AS user_count,
            ROUND(SUM(total_usd), 6) AS total_spend_usd,
            COUNTIF(total_usd < @seatBenchmarkUsd) AS below_seat_count,
            COUNTIF(total_usd >= @seatBenchmarkUsd) AS above_seat_count
          FROM user_spend
          GROUP BY 1
        `;
        const breakevenParams: BqQueryParameter[] = [
          ...params,
          {
            name: 'seatBenchmarkUsd',
            parameterType: { type: 'FLOAT64' },
            parameterValue: { value: String(seatBenchmarkUsd) },
          },
        ];

        const [cohortRows, stickinessRows, binRows] = await Promise.all([
          this.runQuery(projectId, cohortSql, cohortParams),
          this.runQuery(projectId, stickinessSql, cohortParams),
          this.runQuery(projectId, breakevenSql, breakevenParams),
        ]);

        const cohortMap = new Map<
          string,
          {
            cohortKey: string;
            cohortStartDate: string;
            cohortSize: number;
            totalSpendUsd: number;
            byPeriod: Map<number, number>;
          }
        >();
        for (const r of cohortRows) {
          const key = toStr(r.cohort_key);
          if (!key) continue;
          let acc = cohortMap.get(key);
          if (!acc) {
            acc = {
              cohortKey: key,
              cohortStartDate: toStr(r.cohort_start_date, key),
              cohortSize: Math.round(toNum(r.cohort_size)),
              totalSpendUsd: round6(toNum(r.total_spend_usd)),
              byPeriod: new Map(),
            };
            cohortMap.set(key, acc);
          }
          const idx = toOptNum(r.period_index);
          if (idx !== null && idx >= 0) {
            acc.byPeriod.set(Math.floor(idx), Math.round(toNum(r.active_users)));
          }
        }

        const cohorts: CohortRow[] = Array.from(cohortMap.values()).map((c) => {
          const maxIdx = c.byPeriod.size > 0 ? Math.max(...c.byPeriod.keys()) : 0;
          const activeCounts: number[] = [];
          const retentionPct: number[] = [];
          for (let i = 0; i <= maxIdx; i += 1) {
            const cnt = c.byPeriod.get(i) ?? 0;
            activeCounts.push(cnt);
            retentionPct.push(c.cohortSize > 0 ? round1((cnt / c.cohortSize) * 100) : 0);
          }
          return {
            cohortKey: c.cohortKey,
            cohortLabel:
              granularity === 'month' ? c.cohortKey : `Week of ${c.cohortStartDate}`,
            cohortSize: c.cohortSize,
            activeCounts,
            retentionPct,
            avgSpendUsd: c.cohortSize > 0 ? round2(c.totalSpendUsd / c.cohortSize) : 0,
            totalSpendUsd: c.totalSpendUsd,
          };
        });

        const stickiness: StickinessPoint[] = stickinessRows
          .filter((r) => Boolean(toStr(r.usage_date)))
          .map((r) => {
            const dau = Math.round(toNum(r.dau));
            const wau = Math.round(toNum(r.wau));
            const mau = Math.round(toNum(r.mau));
            return {
              date: toStr(r.usage_date),
              dau,
              wau,
              mau,
              dauMauRatioPct: mau > 0 ? round1((dau / mau) * 100) : 0,
              dauWauRatioPct: wau > 0 ? round1((dau / wau) * 100) : 0,
            };
          });

        const binDefs: Array<{ id: string; label: string; minUsd: number; maxUsd: number | null }> = [
          { id: '0_10', label: '$0 - $10', minUsd: 0, maxUsd: 10 },
          { id: '10_20', label: '$10 - $20', minUsd: 10, maxUsd: 20 },
          { id: '20_30', label: '$20 - $30', minUsd: 20, maxUsd: 30 },
          { id: '30_50', label: '$30 - $50', minUsd: 30, maxUsd: 50 },
          { id: '50_100', label: '$50 - $100', minUsd: 50, maxUsd: 100 },
          { id: '100_250', label: '$100 - $250', minUsd: 100, maxUsd: 250 },
          { id: '250_plus', label: '$250+', minUsd: 250, maxUsd: null },
        ];
        const binById = new Map(binRows.map((r) => [toStr(r.bin_id), r]));
        let activeUsers = 0;
        let totalActiveSpendUsd = 0;
        let usersBelowSeatBreakeven = 0;
        let usersAboveSeatBreakeven = 0;
        for (const r of binRows) {
          activeUsers += Math.round(toNum(r.user_count));
          totalActiveSpendUsd += toNum(r.total_spend_usd);
          usersBelowSeatBreakeven += Math.round(toNum(r.below_seat_count));
          usersAboveSeatBreakeven += Math.round(toNum(r.above_seat_count));
        }

        const seatBreakevenBins: SeatBreakevenBin[] = binDefs.map((def) => {
          const hit = binById.get(def.id);
          const userCount = hit ? Math.round(toNum(hit.user_count)) : 0;
          const totalSpendUsd = hit ? round6(toNum(hit.total_spend_usd)) : 0;
          return {
            id: def.id,
            label: def.label,
            minUsd: def.minUsd,
            maxUsd: def.maxUsd,
            userCount,
            userSharePct: activeUsers > 0 ? round1((userCount / activeUsers) * 100) : 0,
            totalSpendUsd,
            isBelowSeatPrice: def.maxUsd !== null ? def.maxUsd <= seatBenchmarkUsd : false,
          };
        });

        const avgDau =
          stickiness.length > 0
            ? round1(stickiness.reduce((acc, p) => acc + p.dau, 0) / stickiness.length)
            : 0;
        const avgWau =
          stickiness.length > 0
            ? round1(stickiness.reduce((acc, p) => acc + p.wau, 0) / stickiness.length)
            : 0;
        const latestMau = stickiness.length > 0 ? stickiness[stickiness.length - 1].mau : activeUsers;
        const p1Values = cohorts
          .filter((c) => c.retentionPct.length > 1)
          .map((c) => c.retentionPct[1]);
        const medP1 = computeNumericMedian(p1Values);

        return {
          granularity,
          seatBenchmarkUsd,
          summary: {
            provisionedUsers: provisionedUsers || activeUsers,
            activeUsers,
            avgDau,
            avgWau,
            mau: latestMau,
            stickinessPct: latestMau > 0 ? round1((avgDau / latestMau) * 100) : 0,
            usersBelowSeatBreakeven,
            usersAboveSeatBreakeven,
            paygVsSeatSavingsUsd: round2(activeUsers * seatBenchmarkUsd - totalActiveSpendUsd),
            medianRetentionPeriod1Pct: medP1 !== null ? round1(medP1) : null,
          },
          cohorts,
          stickiness,
          seatBreakevenBins,
        };
      },
    );
  }

  /**
   * 6. Budget runway push-down: bounded MTD spend, trailing-7d spend, and active days
   * per BU, Team, and top at-risk Users (zero unpaginated full-org user scans).
   */
  public async getDeepDiveRunway(
    filter: BigQueryDeepDiveFilter & {
      targetScopeType?: ScopeType;
      billingMonth?: string;
      billingCycleStartDay?: number;
      todayKey?: string;
      trailing7dSinceIso?: string;
      monthStartIso?: string;
      daysElapsed?: number;
      daysInMonth?: number;
    },
    timeZoneOrOptions?:
      | string
      | {
          targetScopeType?: ScopeType;
          billingMonth?: string;
          monthStartIso?: string;
          trailing7dSinceIso?: string;
          daysElapsed?: number;
          daysInMonth?: number;
          timeZone?: string;
        },
  ): Promise<BigQueryDeepDiveRunwayResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions }
        : (timeZoneOrOptions ?? {});
    const targetScopeType: ScopeType = options.targetScopeType ?? filter.targetScopeType ?? 'team';
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Math.floor(filter.pageSize ?? 50)));
    const nowDate = new Date(this.now());
    const billingMonth = options.billingMonth ?? filter.billingMonth ?? nowDate.toISOString().slice(0, 7);
    const daysInMonth = Math.max(
      28,
      Math.min(31, Math.floor(options.daysInMonth ?? filter.daysInMonth ?? 30)),
    );
    const daysElapsed = Math.max(
      1,
      Math.min(
        daysInMonth,
        Math.floor(options.daysElapsed ?? filter.daysElapsed ?? nowDate.getUTCDate()),
      ),
    );
    const daysRemaining = Math.max(0, daysInMonth - daysElapsed);
    const emptySummary: BudgetRunwayResponse['summary'] = {
      totalScopes: 0,
      exhaustedCount: 0,
      criticalCount: 0,
      warningCount: 0,
      healthyCount: 0,
      uncappedCount: 0,
      totalMtdSpendUsd: 0,
      totalEffectiveLimitUsd: 0,
      totalProjectedEomUsd: 0,
      totalProjectedOverrunUsd: 0,
    };
    const empty: BigQueryDeepDiveRunwayResult = {
      billingMonth,
      daysElapsed,
      daysRemaining,
      daysInMonth,
      targetScopeType,
      summary: emptySummary,
      byBu: [],
      byTeam: [],
      topUsers: [],
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
    };
    if (!this.finopsTable) return empty;

    const tz = normalizeIanaTimeZone(options.timeZone);
    const effectiveFilter: BigQueryDeepDiveFilter = {
      ...filter,
      sinceIso: options.monthStartIso ?? filter.monthStartIso ?? filter.sinceIso,
    };
    const trailing7dSinceIso =
      options.trailing7dSinceIso ??
      filter.trailing7dSinceIso ??
      new Date(this.now() - 7 * 86_400_000).toISOString();

    const cacheKey = JSON.stringify({
      effectiveFilter,
      targetScopeType,
      billingMonth,
      trailing7dSinceIso,
      daysElapsed,
      daysInMonth,
      page,
      pageSize,
      tz,
    });

    return this.getOrLoadCached(
      this.deepDiveRunwayCache,
      this.deepDiveRunwayInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const { where, params } = this.buildFinOpsDeepDiveWhere(effectiveFilter);
        const sharedParams: BqQueryParameter[] = [
          ...params,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
          {
            name: 'trailing7dTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: trailing7dSinceIso },
          },
        ];

        const buSql = `
          SELECT
            bu_id AS scope_id,
            ANY_VALUE(org_id) AS parent_id,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS mtd_spend_usd,
            ROUND(SUM(IF(event_ts >= @trailing7dTs, COALESCE(estimated_usd, 0), 0)), 6) AS trailing_7d_spend_usd,
            COUNT(DISTINCT DATE(event_ts, @tz)) AS active_days,
            COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
            COUNT(*) AS req_count
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND NULLIF(bu_id, '') IS NOT NULL
          GROUP BY 1
          ORDER BY mtd_spend_usd DESC
          LIMIT 200
        `;

        const teamSql = `
          SELECT
            team_id AS scope_id,
            ANY_VALUE(bu_id) AS parent_id,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS mtd_spend_usd,
            ROUND(SUM(IF(event_ts >= @trailing7dTs, COALESCE(estimated_usd, 0), 0)), 6) AS trailing_7d_spend_usd,
            COUNT(DISTINCT DATE(event_ts, @tz)) AS active_days,
            COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
            COUNT(*) AS req_count
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND NULLIF(team_id, '') IS NOT NULL
          GROUP BY 1
          ORDER BY mtd_spend_usd DESC
          LIMIT 500
        `;

        const userLimit = targetScopeType === 'user' ? pageSize : 100;
        const userOffset = targetScopeType === 'user' ? (page - 1) * pageSize : 0;
        const userParams: BqQueryParameter[] = [
          ...sharedParams,
          { name: 'userLimit', parameterType: { type: 'INT64' }, parameterValue: { value: String(userLimit) } },
          { name: 'userOffset', parameterType: { type: 'INT64' }, parameterValue: { value: String(userOffset) } },
        ];
        const userSql = `
          SELECT
            user_id AS scope_id,
            ANY_VALUE(team_id) AS parent_id,
            ANY_VALUE(user_email) AS user_email,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS mtd_spend_usd,
            ROUND(SUM(IF(event_ts >= @trailing7dTs, COALESCE(estimated_usd, 0), 0)), 6) AS trailing_7d_spend_usd,
            COUNT(DISTINCT DATE(event_ts, @tz)) AS active_days,
            1 AS active_users_count,
            COUNT(*) AS req_count,
            COUNT(*) OVER() AS _total_count
          FROM \`${this.finopsTable}\`
          WHERE ${where}
            AND NULLIF(user_id, '') IS NOT NULL
          GROUP BY 1
          ORDER BY mtd_spend_usd DESC
          LIMIT @userLimit OFFSET @userOffset
        `;

        const [buRows, teamRows, userRows] = await Promise.all([
          this.runQuery(projectId, buSql, sharedParams),
          this.runQuery(projectId, teamSql, sharedParams),
          this.runQuery(projectId, userSql, userParams),
        ]);

        const mapRollup = (
          rows: Array<Record<string, unknown>>,
          scopeType: ScopeType,
        ): BigQueryRunwayScopeRollup[] =>
          rows.map((r) => ({
            scopeType,
            scopeId: toStr(r.scope_id),
            parentId: toNullStr(r.parent_id),
            ...(scopeType === 'user' ? { userEmail: toNullStr(r.user_email) } : {}),
            mtdSpendUsd: round6(toNum(r.mtd_spend_usd)),
            trailing7dSpendUsd: round6(toNum(r.trailing_7d_spend_usd)),
            activeDays: Math.round(toNum(r.active_days)),
            activeUsersCount: Math.round(toNum(r.active_users_count)),
            requestCount: Math.round(toNum(r.req_count)),
          }));

        const byBu = mapRollup(buRows, 'bu');
        const byTeam = mapRollup(teamRows, 'team');
        const topUsers = mapRollup(userRows, 'user');
        const totalUsers =
          userRows.length > 0 ? Math.round(toNum(userRows[0]._total_count, userRows.length)) : 0;

        const toBaselineRunwayRow = (r: BigQueryRunwayScopeRollup): BudgetRunwayRow => {
          const dailyBurnRateUsd = round4(r.mtdSpendUsd / Math.max(1, daysElapsed));
          const trailing7dBurnRateUsd = round4(
            r.trailing7dSpendUsd / Math.min(7, Math.max(1, daysElapsed)),
          );
          const projectedEomUsd = round4(
            r.mtdSpendUsd + (trailing7dBurnRateUsd > 0 ? trailing7dBurnRateUsd : dailyBurnRateUsd) * daysRemaining,
          );
          const risk: BudgetRunwayRisk = 'uncapped';
          return {
            scopeType: r.scopeType,
            scopeId: r.scopeId,
            scopeName: r.userEmail || r.scopeId,
            parentId: r.parentId,
            mtdSpendUsd: r.mtdSpendUsd,
            baseLimitUsd: 0,
            activeTopupUsd: 0,
            effectiveLimitUsd: 0,
            monthlyUncapped: true,
            utilizationPct: 0,
            downgradePct: 90,
            hardStopPct: 100,
            enforcementMode: 'enforce',
            status: 'healthy',
            risk,
            dailyBurnRateUsd,
            trailing7dBurnRateUsd,
            remainingUsd: null,
            projectedEomUsd,
            projectedOverrunUsd: 0,
            daysToDowngrade: null,
            daysToHardStop: null,
            projectedDowngradeDate: null,
            projectedHardStopDate: null,
            activeUsersCount: r.activeUsersCount,
            requestCount: r.requestCount,
          };
        };

        const activePool =
          targetScopeType === 'bu' ? byBu : targetScopeType === 'user' ? topUsers : byTeam;
        const offset = (page - 1) * pageSize;
        const allBaselineItems = activePool.map(toBaselineRunwayRow);
        const items =
          targetScopeType === 'user'
            ? allBaselineItems
            : allBaselineItems.slice(offset, offset + pageSize);
        const total = targetScopeType === 'user' ? totalUsers : activePool.length;
        const summary: BudgetRunwayResponse['summary'] = {
          totalScopes: total,
          exhaustedCount: 0,
          criticalCount: 0,
          warningCount: 0,
          healthyCount: 0,
          uncappedCount: total,
          totalMtdSpendUsd: round6(allBaselineItems.reduce((acc, r) => acc + r.mtdSpendUsd, 0)),
          totalEffectiveLimitUsd: 0,
          totalProjectedEomUsd: round4(allBaselineItems.reduce((acc, r) => acc + r.projectedEomUsd, 0)),
          totalProjectedOverrunUsd: 0,
        };

        return {
          billingMonth,
          daysElapsed,
          daysRemaining,
          daysInMonth,
          targetScopeType,
          summary,
          byBu,
          byTeam,
          topUsers,
          items,
          total,
          page,
          pageSize,
          totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
        };
      },
    );
  }

  /**
   * 7. Side-by-side scope comparison push-down: aligned daily/monthly series + per-scope scorecards.
   */
  public async getDeepDiveCompare(
    filter: BigQueryDeepDiveFilter,
    scopeType: ScopeType,
    scopeIds: readonly string[],
    months?: number,
    timeZoneOrOptions?: string | { timeZone?: string; catalogById?: Map<string, ModelCatalogEntry> },
  ): Promise<BigQueryDeepDiveCompareResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions }
        : (timeZoneOrOptions ?? {});
    const cleanedIds = Array.from(new Set(scopeIds.map((s) => s.trim()).filter(Boolean))).slice(0, 12);
    if (!this.finopsTable || cleanedIds.length === 0) {
      return { days: [], scorecards: [], series: [] };
    }

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const useMonthly = typeof months === 'number' && Number.isFinite(months) && months > 3;
    const cacheKey = JSON.stringify({ filter, scopeType, cleanedIds, months: months ?? null, tz });

    return this.getOrLoadCached(
      this.deepDiveCompareCache,
      this.deepDiveCompareInflight,
      cacheKey,
      async () => {
        const projectId = this.finopsTable.split('.')[0];
        const scopeCol =
          scopeType === 'org'
            ? 'org_id'
            : scopeType === 'bu'
              ? 'bu_id'
              : scopeType === 'team'
                ? 'team_id'
                : 'user_id';

        const { where, params } = this.buildFinOpsDeepDiveWhere(filter);
        const cmpParams: BqQueryParameter[] = [
          ...params,
          {
            name: 'scopeIdsCsv',
            parameterType: { type: 'STRING' },
            parameterValue: { value: cleanedIds.join(',') },
          },
        ];
        const cmpWhere = `${where} AND ${scopeCol} IN UNNEST(SPLIT(@scopeIdsCsv, ','))`;

        const scorecardSql = `
          SELECT
            ${scopeCol} AS scope_id,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd,
            COUNT(*) AS req_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
            SUM(COALESCE(output_tokens, 0)) AS output_tokens,
            SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
            COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
            COUNTIF(budget_action = 'BLOCK') AS blocked_count,
            COUNTIF(COALESCE(http_status, 200) >= 400) AS error_count,
            APPROX_QUANTILES(IF(COALESCE(latency_ms, 0) > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK', latency_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_latency_ms,
            APPROX_TOP_COUNT(NULLIF(served_model, ''), 1)[SAFE_OFFSET(0)].value AS top_model
          FROM \`${this.finopsTable}\`
          WHERE ${cmpWhere}
          GROUP BY 1
        `;

        const modelSplitSql = `
          SELECT
            ${scopeCol} AS scope_id,
            COALESCE(NULLIF(served_model, ''), 'unknown') AS served_model,
            COUNT(*) AS req_count,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens,
            SUM(COALESCE(output_tokens, 0)) AS output_tokens,
            SUM(COALESCE(thinking_tokens, 0)) AS thinking_tokens,
            COALESCE(SUM(COALESCE(estimated_usd, 0)), 0) AS total_usd
          FROM \`${this.finopsTable}\`
          WHERE ${cmpWhere}
          GROUP BY 1, 2
        `;

        const dateFmt = useMonthly ? '%Y-%m' : '%Y-%m-%d';
        const seriesSql = `
          SELECT
            ${scopeCol} AS scope_id,
            FORMAT_DATE('${dateFmt}', DATE(event_ts, @tz)) AS bucket_date,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS total_usd,
            COUNT(*) AS req_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS active_users_count,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens
          FROM \`${this.finopsTable}\`
          WHERE ${cmpWhere}
          GROUP BY 1, 2
          ORDER BY 2 ASC
        `;
        const seriesParams: BqQueryParameter[] = [
          ...cmpParams,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
        ];

        const [scoreRows, modelRows, seriesRows] = await Promise.all([
          this.runQuery(projectId, scorecardSql, cmpParams),
          this.runQuery(projectId, modelSplitSql, cmpParams),
          this.runQuery(projectId, seriesSql, seriesParams),
        ]);

        const scoreById = new Map(scoreRows.map((r) => [toStr(r.scope_id), r]));
        const modelDerivedByScope = new Map<
          string,
          { cacheSavingsUsd: number; thinkingCostUsd: number; frontierReqs: number; totalReqs: number; totalCostUsd: number }
        >();
        for (const r of modelRows) {
          const sid = toStr(r.scope_id);
          if (!sid) continue;
          const meta = resolveModelMeta(toStr(r.served_model), options?.catalogById);
          const breakdown = computeCostBreakdown({
            modelId: meta.modelId,
            inputTokens: Math.round(toNum(r.input_tokens)),
            cachedTokens: Math.round(toNum(r.cached_input_tokens)),
            outputTokens: Math.round(toNum(r.output_tokens)),
            thinkingTokens: Math.round(toNum(r.thinking_tokens)),
            pricingEntry: meta.entry,
          });
          const reqs = Math.round(toNum(r.req_count));
          const acc = modelDerivedByScope.get(sid) ?? {
            cacheSavingsUsd: 0,
            thinkingCostUsd: 0,
            frontierReqs: 0,
            totalReqs: 0,
            totalCostUsd: 0,
          };
          acc.cacheSavingsUsd += breakdown.cacheSavingsUsd;
          acc.thinkingCostUsd += breakdown.thinkingCostUsd;
          acc.totalReqs += reqs;
          acc.totalCostUsd += toNum(r.total_usd);
          if (meta.entry?.tier === 'frontier') {
            acc.frontierReqs += reqs;
          }
          modelDerivedByScope.set(sid, acc);
        }

        const daySet = new Set<string>();
        const seriesByScope = new Map<
          string,
          Map<string, { usd: number; reqs: number; activeUsers: number; cacheHitPct: number }>
        >();
        for (const r of seriesRows) {
          const sid = toStr(r.scope_id);
          const bucket = toStr(r.bucket_date);
          if (!sid || !bucket) continue;
          daySet.add(bucket);
          let byDay = seriesByScope.get(sid);
          if (!byDay) {
            byDay = new Map();
            seriesByScope.set(sid, byDay);
          }
          const inTok = toNum(r.input_tokens);
          const cachedTok = Math.min(inTok, toNum(r.cached_input_tokens));
          byDay.set(bucket, {
            usd: round6(toNum(r.total_usd)),
            reqs: Math.round(toNum(r.req_count)),
            activeUsers: Math.round(toNum(r.active_users_count)),
            cacheHitPct: inTok > 0 ? round1((cachedTok / inTok) * 100) : 0,
          });
        }
        const days = Array.from(daySet).sort();

        const scorecards: CompareScopeScorecard[] = cleanedIds.map((scopeId) => {
          const r = scoreById.get(scopeId);
          const derived = modelDerivedByScope.get(scopeId);
          const totalUsd = round6(toNum(r?.total_usd));
          const requestCount = Math.round(toNum(r?.req_count));
          const activeUsersCount = Math.round(toNum(r?.active_users_count));
          const inputTokens = Math.round(toNum(r?.input_tokens));
          const cachedInputTokens = Math.min(inputTokens, Math.round(toNum(r?.cached_input_tokens)));
          const outputTokens = Math.round(toNum(r?.output_tokens));
          const thinkingTokens = Math.round(toNum(r?.thinking_tokens));
          const totalTokens = inputTokens + outputTokens + thinkingTokens;
          const errorCount = Math.round(toNum(r?.error_count));
          return {
            scopeType,
            scopeId,
            scopeName: scopeId,
            costCenter: null,
            totalUsd,
            effectiveLimitUsd: null,
            utilizationPct: null,
            requestCount,
            activeUsersCount,
            provisionedUsersCount: activeUsersCount,
            adoptionRatePct: activeUsersCount > 0 ? 100 : 0,
            avgCostPerActiveUserUsd: activeUsersCount > 0 ? round2(totalUsd / activeUsersCount) : 0,
            avgCostPerRequestUsd: requestCount > 0 ? round6(totalUsd / requestCount) : 0,
            totalTokens,
            blendedUsdPer1mTokens: totalTokens > 0 ? round4((totalUsd / totalTokens) * 1_000_000) : 0,
            cacheHitRatePct: inputTokens > 0 ? round1((cachedInputTokens / inputTokens) * 100) : 0,
            cacheSavingsUsd: round6(derived?.cacheSavingsUsd ?? 0),
            thinkingCostSharePct:
              totalUsd > 0 && derived ? round1(Math.min(100, (derived.thinkingCostUsd / totalUsd) * 100)) : 0,
            frontierSharePct:
              derived && derived.totalReqs > 0 ? round1((derived.frontierReqs / derived.totalReqs) * 100) : 0,
            downgradedCount: Math.round(toNum(r?.downgraded_count)),
            blockedCount: Math.round(toNum(r?.blocked_count)),
            errorRatePct: requestCount > 0 ? round2((errorCount / requestCount) * 100) : 0,
            p95LatencyMs: toOptNum(r?.p95_latency_ms) !== null ? Math.round(toNum(r?.p95_latency_ms)) : null,
            topModel: toNullStr(r?.top_model),
          };
        });

        const series: CompareScopeSeries[] = cleanedIds.map((scopeId) => {
          const byDay = seriesByScope.get(scopeId);
          return {
            scopeType,
            scopeId,
            scopeName: scopeId,
            dailyUsd: days.map((d) => byDay?.get(d)?.usd ?? 0),
            dailyRequests: days.map((d) => byDay?.get(d)?.reqs ?? 0),
            dailyActiveUsers: days.map((d) => byDay?.get(d)?.activeUsers ?? 0),
            dailyCacheHitPct: days.map((d) => byDay?.get(d)?.cacheHitPct ?? 0),
          };
        });

        return { days, scorecards, series };
      },
    );
  }

  /**
   * 8. Tool & Agent deep-dive diagnostics using the partition-pruned CTE over `tool_usage_events`.
   * Computes `mcpQuadrant`, `toolErrorCodes`, `retryLoops`, `schemaBloat`, `languageUsage`,
   * `terminationReasons`, `modelToolMatrix`, and Layer 1 vs Layer 2 `coverage`.
   */
  public async getToolDeepDiveDiagnostics(
    filter: BigQueryDeepDiveFilter,
    timeZoneOrOptions?: string | { timeZone?: string; catalogById?: Map<string, ModelCatalogEntry> },
  ): Promise<BigQueryToolDeepDiveResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions }
        : (timeZoneOrOptions ?? {});
    const empty: BigQueryToolDeepDiveResult = {
      coverage: {
        totalActiveToolUsers: 0,
        gatewayWireUsers: 0,
        clientOtlpUsers: 0,
        otlpUserCoveragePct: 0,
        gatewayWireEvents: 0,
        clientOtlpEvents: 0,
        deduplicatedEvents: 0,
        coalesceOverlapPct: 0,
        bySurface: [],
      },
      mcpQuadrant: [],
      toolErrorCodes: [],
      retryLoops: [],
      schemaBloat: [],
      languageUsage: [],
      terminationReasons: [],
      modelToolMatrix: [],
    };
    if (!this.toolUsageTable) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const cacheKey = JSON.stringify({ filter, tz });
    return this.getOrLoadCached(
      this.toolDeepDiveCache,
      this.toolDeepDiveInflight,
      cacheKey,
      async () => {
        const projectId = this.toolUsageTable.split('.')[0];
        const rawFqn = this.toolUsageTable;

        const rawFilter = this.buildToolFilterClauses(filter);
        const allUnified = this.buildPartitionedToolCteFilters(filter);
        const execUnified = this.buildPartitionedToolCteFilters(filter, [
          "event_kind = 'tool_execution'",
        ]);
        const mcpUnified = this.buildPartitionedToolCteFilters(filter, [
          "event_kind = 'tool_execution'",
          "NULLIF(mcp_server, '') IS NOT NULL",
        ]);
        const errUnified = this.buildPartitionedToolCteFilters(filter, [
          "event_kind = 'tool_execution'",
          "(status IN ('ERROR', 'DENIED', 'CANCELED') OR NULLIF(TRIM(error_code), '') IS NOT NULL)",
        ]);
        const retryUnified = this.buildPartitionedToolCteFilters(filter, [
          "event_kind = 'tool_execution'",
          "NULLIF(TRIM(conversation_id), '') IS NOT NULL",
        ]);
        const langUnified = this.buildPartitionedToolCteFilters(filter, [
          "event_kind = 'tool_execution'",
          "NULLIF(TRIM(programming_language), '') IS NOT NULL",
        ]);
        const termUnified = this.buildPartitionedToolCteFilters(filter, [
          "(event_kind = 'agent_turn' OR NULLIF(TRIM(termination_reason), '') IS NOT NULL)",
        ]);
        const matrixUnified = this.buildPartitionedToolCteFilters(filter, [
          "event_kind = 'tool_execution'",
          "NULLIF(TRIM(served_model), '') IS NOT NULL",
        ]);

        const baseCte = buildPartitionPrunedToolCte(rawFqn, allUnified.cteOptions);

        const rawCoverageSql = `
          SELECT
            COUNT(DISTINCT NULLIF(user_id, '')) AS total_active_users,
            COUNT(DISTINCT IF(telemetry_source = 'gateway_wire', NULLIF(user_id, ''), NULL)) AS gateway_wire_users,
            COUNT(DISTINCT IF(telemetry_source = 'client_otlp', NULLIF(user_id, ''), NULL)) AS client_otlp_users,
            COUNTIF(telemetry_source = 'gateway_wire') AS gateway_wire_events,
            COUNTIF(telemetry_source = 'client_otlp') AS client_otlp_events
          FROM \`${rawFqn}\`
          ${rawFilter.where}
        `;

        const surfaceCoverageSql = `
          SELECT
            COALESCE(NULLIF(client_surface, ''), 'antigravity') AS client_surface,
            COALESCE(NULLIF(client_version, ''), 'gateway-wire-only') AS client_version,
            COUNTIF(telemetry_source = 'gateway_wire') AS gateway_wire_events,
            COUNTIF(telemetry_source = 'client_otlp') AS client_otlp_events,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            COUNT(DISTINCT IF(telemetry_source = 'client_otlp', NULLIF(user_id, ''), NULL)) AS otlp_users
          FROM \`${rawFqn}\`
          ${rawFilter.where}
          GROUP BY 1, 2
          ORDER BY COUNTIF(telemetry_source = 'gateway_wire') + COUNTIF(telemetry_source = 'client_otlp') DESC
          LIMIT 25
        `;

        const unifiedCountSql = `
          ${baseCte}
          SELECT COUNT(*) AS unified_events
          FROM unified_tools
          ${allUnified.outerWhere}
        `;

        const mcpQuadrantSql = `
          ${baseCte}
          SELECT
            mcp_server,
            COUNT(*) AS invocations,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            COUNT(DISTINCT COALESCE(tool_name, 'unknown_tool')) AS distinct_tools,
            COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
            APPROX_QUANTILES(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(50)] AS p50_duration_ms,
            APPROX_QUANTILES(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_duration_ms,
            ROUND(AVG(IF(result_est_tokens IS NOT NULL AND result_est_tokens > 0, result_est_tokens, NULL))) AS avg_result_est_tokens,
            COALESCE(SUM(GREATEST(COALESCE(result_est_tokens, 0), 0)), 0) AS total_result_est_tokens,
            COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd
          FROM unified_tools
          ${mcpUnified.outerWhere}
          GROUP BY 1
          ORDER BY invocations DESC
          LIMIT 50
        `;

        const errorCodeSql = `
          ${baseCte}
          SELECT
            COALESCE(NULLIF(TRIM(error_code), ''), status, 'TOOL_ERROR') AS error_code,
            COALESCE(tool_name, 'unknown_tool') AS tool_name,
            COALESCE(ANY_VALUE(tool_category), 'other') AS tool_category,
            ANY_VALUE(mcp_server) AS mcp_server,
            COALESCE(status, 'ERROR') AS status,
            COUNT(*) AS err_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(event_ts), 'UTC') AS last_seen_at
          FROM unified_tools
          ${errUnified.outerWhere}
          GROUP BY 1, 2, 5
          ORDER BY err_count DESC
          LIMIT 50
        `;

        const retryLoopsSql = `
          ${baseCte}
          SELECT
            TRIM(conversation_id) AS conversation_id,
            ANY_VALUE(user_id) AS user_id,
            ANY_VALUE(user_email) AS user_email,
            ANY_VALUE(team_id) AS team_id,
            COALESCE(tool_name, 'unknown_tool') AS tool_name,
            ANY_VALUE(mcp_server) AS mcp_server,
            COUNT(*) AS attempts,
            COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MIN(event_ts), 'UTC') AS first_ts,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(event_ts), 'UTC') AS last_ts,
            COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd,
            COALESCE(SUM(GREATEST(COALESCE(result_est_tokens, 0), 0)), 0) AS result_est_tokens
          FROM unified_tools
          ${retryUnified.outerWhere}
          GROUP BY 1, 5
          HAVING COUNT(*) >= 4 AND (COUNTIF(status IN ('ERROR', 'DENIED')) >= 2 OR COUNT(*) >= 8)
          ORDER BY error_count DESC, attempts DESC
          LIMIT 50
        `;

        const languageUsageSql = `
          ${baseCte}
          SELECT
            LOWER(TRIM(programming_language)) AS language,
            COUNT(*) AS invocations,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
            COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd,
            ROUND(AVG(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL))) AS avg_duration_ms
          FROM unified_tools
          ${langUnified.outerWhere}
          GROUP BY 1
          ORDER BY invocations DESC
          LIMIT 30
        `;

        const terminationReasonSql = `
          ${baseCte}
          SELECT
            COALESCE(NULLIF(TRIM(termination_reason), ''), 'unknown') AS termination_reason,
            COUNT(*) AS turn_count,
            COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
            ROUND(AVG(IF(generator_invocations IS NOT NULL AND generator_invocations > 0, generator_invocations, NULL)), 2) AS avg_generator_invocations,
            ROUND(AVG(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL))) AS avg_duration_ms,
            COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd
          FROM unified_tools
          ${termUnified.outerWhere}
          GROUP BY 1
          ORDER BY turn_count DESC
          LIMIT 20
        `;

        const modelToolMatrixSql = `
          ${baseCte}
          SELECT
            served_model,
            COALESCE(tool_category, 'other') AS tool_category,
            COUNT(*) AS invocations,
            COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
            ROUND(AVG(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL))) AS avg_duration_ms,
            COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd
          FROM unified_tools
          ${matrixUnified.outerWhere}
          GROUP BY 1, 2
          ORDER BY invocations DESC
          LIMIT 100
        `;

        // Schema bloat from Plane A inference_usage_events (or fallback to unified_tools when finopsTable unset)
        const schemaBloatPromise = this.finopsTable
          ? (() => {
              const finProjectId = this.finopsTable.split('.')[0];
              const { where: finWhere, params: finParams } = this.buildFinOpsDeepDiveWhere(filter);
              const bloatSql = `
                SELECT
                  'model' AS group_type,
                  COALESCE(NULLIF(served_model, ''), 'unknown') AS group_key,
                  COUNT(*) AS req_count,
                  ROUND(AVG(COALESCE(declared_tool_count, 0)), 1) AS avg_declared_tools,
                  MAX(COALESCE(declared_tool_count, 0)) AS max_declared_tools,
                  ROUND(AVG(COALESCE(tool_schema_est_tokens, 0))) AS avg_schema_est_tokens,
                  APPROX_QUANTILES(IF(COALESCE(tool_schema_est_tokens, 0) > 0, tool_schema_est_tokens, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_schema_est_tokens,
                  COALESCE(SUM(GREATEST(COALESCE(tool_schema_est_tokens, 0), 0)), 0) AS total_schema_est_tokens
                FROM \`${this.finopsTable}\`
                WHERE ${finWhere}
                  AND (COALESCE(tool_schema_est_tokens, 0) > 0 OR COALESCE(declared_tool_count, 0) > 0)
                GROUP BY 2
                UNION ALL
                SELECT
                  'surface' AS group_type,
                  ${APP_KEY_SQL} AS group_key,
                  COUNT(*) AS req_count,
                  ROUND(AVG(COALESCE(declared_tool_count, 0)), 1) AS avg_declared_tools,
                  MAX(COALESCE(declared_tool_count, 0)) AS max_declared_tools,
                  ROUND(AVG(COALESCE(tool_schema_est_tokens, 0))) AS avg_schema_est_tokens,
                  APPROX_QUANTILES(IF(COALESCE(tool_schema_est_tokens, 0) > 0, tool_schema_est_tokens, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_schema_est_tokens,
                  COALESCE(SUM(GREATEST(COALESCE(tool_schema_est_tokens, 0), 0)), 0) AS total_schema_est_tokens
                FROM \`${this.finopsTable}\`
                WHERE ${finWhere}
                  AND (COALESCE(tool_schema_est_tokens, 0) > 0 OR COALESCE(declared_tool_count, 0) > 0)
                GROUP BY 2
                ORDER BY total_schema_est_tokens DESC
                LIMIT 40
              `;
              return this.runQuery(finProjectId, bloatSql, finParams).catch(() => []);
            })()
          : (() => {
              const bloatSql = `
                ${baseCte}
                SELECT
                  'model' AS group_type,
                  COALESCE(NULLIF(served_model, ''), 'unknown') AS group_key,
                  COUNT(*) AS req_count,
                  ROUND(AVG(COALESCE(declared_tool_count, 0)), 1) AS avg_declared_tools,
                  MAX(COALESCE(declared_tool_count, 0)) AS max_declared_tools,
                  ROUND(AVG(COALESCE(tool_schema_est_tokens, 0))) AS avg_schema_est_tokens,
                  APPROX_QUANTILES(IF(COALESCE(tool_schema_est_tokens, 0) > 0, tool_schema_est_tokens, NULL), 100 IGNORE NULLS)[SAFE_OFFSET(95)] AS p95_schema_est_tokens,
                  COALESCE(SUM(GREATEST(COALESCE(tool_schema_est_tokens, 0), 0)), 0) AS total_schema_est_tokens
                FROM unified_tools
                ${execUnified.outerWhere}
                GROUP BY 2
                HAVING COALESCE(SUM(GREATEST(COALESCE(tool_schema_est_tokens, 0), 0)), 0) > 0 OR MAX(COALESCE(declared_tool_count, 0)) > 0
                ORDER BY total_schema_est_tokens DESC
                LIMIT 30
              `;
              return this.runQuery(projectId, bloatSql, execUnified.params).catch(() => []);
            })();

        const [
          rawCovRows,
          surfaceCovRows,
          unifiedCountRows,
          mcpRows,
          errorRows,
          retryRows,
          bloatRows,
          langRows,
          termRows,
          matrixRows,
        ] = await Promise.all([
          this.runQuery(projectId, rawCoverageSql, rawFilter.params),
          this.runQuery(projectId, surfaceCoverageSql, rawFilter.params),
          this.runQuery(projectId, unifiedCountSql, allUnified.params),
          this.runQuery(projectId, mcpQuadrantSql, mcpUnified.params),
          this.runQuery(projectId, errorCodeSql, errUnified.params),
          this.runQuery(projectId, retryLoopsSql, retryUnified.params),
          schemaBloatPromise,
          this.runQuery(projectId, languageUsageSql, langUnified.params),
          this.runQuery(projectId, terminationReasonSql, termUnified.params),
          this.runQuery(projectId, modelToolMatrixSql, matrixUnified.params),
        ]);

        const cov = rawCovRows[0] ?? {};
        const totalActiveToolUsers = Math.round(toNum(cov.total_active_users));
        const gatewayWireUsers = Math.round(toNum(cov.gateway_wire_users));
        const clientOtlpUsers = Math.round(toNum(cov.client_otlp_users));
        const gatewayWireEvents = Math.round(toNum(cov.gateway_wire_events));
        const clientOtlpEvents = Math.round(toNum(cov.client_otlp_events));
        const unifiedEvents = Math.round(toNum(unifiedCountRows[0]?.unified_events));
        const deduplicatedEvents = Math.max(0, gatewayWireEvents + clientOtlpEvents - unifiedEvents);

        const coverage: ClientTelemetryCoverage = {
          totalActiveToolUsers,
          gatewayWireUsers,
          clientOtlpUsers,
          otlpUserCoveragePct:
            totalActiveToolUsers > 0 ? round1((clientOtlpUsers / totalActiveToolUsers) * 100) : 0,
          gatewayWireEvents,
          clientOtlpEvents,
          deduplicatedEvents,
          coalesceOverlapPct:
            unifiedEvents > 0 ? round1(Math.min(100, (deduplicatedEvents / unifiedEvents) * 100)) : 0,
          bySurface: surfaceCovRows.map((r) => {
            const uniqueUsers = Math.round(toNum(r.unique_users));
            const otlpUsers = Math.round(toNum(r.otlp_users));
            return {
              clientSurface: normalizeClientSurface(toStr(r.client_surface, 'antigravity')),
              clientVersion: toStr(r.client_version, 'gateway-wire-only'),
              gatewayWireEvents: Math.round(toNum(r.gateway_wire_events)),
              clientOtlpEvents: Math.round(toNum(r.client_otlp_events)),
              uniqueUsers,
              otlpCoveragePct: uniqueUsers > 0 ? round1((otlpUsers / uniqueUsers) * 100) : 0,
            };
          }),
        };

        const mcpInvList = mcpRows.map((r) => Math.round(toNum(r.invocations)));
        const medianMcpInv = computeNumericMedian(mcpInvList) ?? 0;
        const mcpQuadrant: McpQuadrantPoint[] = mcpRows
          .filter((r) => Boolean(toNullStr(r.mcp_server)))
          .map((r) => {
            const invocations = Math.round(toNum(r.invocations));
            const errorCount = Math.round(toNum(r.error_count));
            const errorRatePct = invocations > 0 ? round1((errorCount / invocations) * 100) : 0;
            const p50DurationMs =
              toOptNum(r.p50_duration_ms) !== null ? Math.round(toNum(r.p50_duration_ms)) : null;
            const p95DurationMs =
              toOptNum(r.p95_duration_ms) !== null ? Math.round(toNum(r.p95_duration_ms)) : null;
            const highVolume = invocations >= medianMcpInv && invocations > 0;
            const noisyOrSlow = errorRatePct >= 5 || (p95DurationMs !== null && p95DurationMs >= 2000);
            const quadrant: McpQuadrantPoint['quadrant'] = highVolume
              ? noisyOrSlow
                ? 'noisy_bottleneck'
                : 'high_value'
              : noisyOrSlow
                ? 'watch_list'
                : 'niche_reliable';
            return {
              mcpServer: toStr(r.mcp_server),
              invocations,
              uniqueUsers: Math.round(toNum(r.unique_users)),
              distinctTools: Math.round(toNum(r.distinct_tools)),
              errorCount,
              errorRatePct,
              p50DurationMs,
              p95DurationMs,
              avgResultEstTokens: Math.round(toNum(r.avg_result_est_tokens)),
              totalResultEstTokens: Math.round(toNum(r.total_result_est_tokens)),
              attributedUsd: round6(toNum(r.attributed_usd)),
              quadrant,
            };
          });

        const totalToolErrors = errorRows.reduce((acc, r) => acc + Math.round(toNum(r.err_count)), 0);
        const toolErrorCodes: ToolErrorCodeRow[] = errorRows.map((r) => {
          const count = Math.round(toNum(r.err_count));
          return {
            errorCode: toStr(r.error_code, 'TOOL_ERROR'),
            toolName: toStr(r.tool_name, 'unknown_tool'),
            toolCategory: normalizeToolCategory(toStr(r.tool_category)),
            mcpServer: toNullStr(r.mcp_server),
            status: toStr(r.status, 'ERROR') as ToolExecutionStatus,
            count,
            sharePct: totalToolErrors > 0 ? round1((count / totalToolErrors) * 100) : 0,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            lastSeenAt: toNullStr(r.last_seen_at) ? parseBqTimestamp(r.last_seen_at) : null,
          };
        });

        const retryLoops: ToolRetryLoopRow[] = retryRows.map((r) => {
          const attempts = Math.round(toNum(r.attempts));
          const errorCount = Math.round(toNum(r.error_count));
          const userEmail = toStr(r.user_email);
          const teamId = toStr(r.team_id);
          return {
            conversationId: toStr(r.conversation_id),
            userId: toStr(r.user_id),
            userEmail,
            displayName: userEmail || toStr(r.user_id),
            teamId,
            teamName: teamId,
            toolName: toStr(r.tool_name, 'unknown_tool'),
            mcpServer: toNullStr(r.mcp_server),
            attempts,
            errorCount,
            errorRatePct: attempts > 0 ? round1((errorCount / attempts) * 100) : 0,
            firstTs: parseBqTimestamp(r.first_ts),
            lastTs: parseBqTimestamp(r.last_ts),
            attributedUsd: round6(toNum(r.attributed_usd)),
            resultEstTokens: Math.round(toNum(r.result_est_tokens)),
          };
        });

        const schemaBloat: ToolSchemaBloatRow[] = bloatRows.map((r) => {
          const groupType = toStr(r.group_type, 'model') as ToolSchemaBloatRow['groupType'];
          const rawKey = toStr(r.group_key, 'unknown');
          const totalSchemaEstTokens = Math.round(toNum(r.total_schema_est_tokens));
          const meta = groupType === 'model' ? resolveModelMeta(rawKey, options?.catalogById) : null;
          const inputUsdPer1m = meta?.entry?.inputUsdPer1m ?? 2.0;
          return {
            groupKey: groupType === 'surface' ? normalizeClientSurface(rawKey) : (meta?.modelId ?? rawKey),
            label: groupType === 'model' ? (meta?.displayName ?? rawKey) : normalizeClientSurface(rawKey),
            groupType,
            requestCount: Math.round(toNum(r.req_count)),
            avgDeclaredTools: round1(toNum(r.avg_declared_tools)),
            maxDeclaredTools: Math.round(toNum(r.max_declared_tools)),
            avgSchemaEstTokens: Math.round(toNum(r.avg_schema_est_tokens)),
            p95SchemaEstTokens:
              toOptNum(r.p95_schema_est_tokens) !== null ? Math.round(toNum(r.p95_schema_est_tokens)) : null,
            totalSchemaEstTokens,
            estimatedSchemaTaxUsd: round6((totalSchemaEstTokens * inputUsdPer1m) / 1_000_000),
          };
        });

        const totalLangInv = langRows.reduce((acc, r) => acc + Math.round(toNum(r.invocations)), 0);
        const languageUsage: LanguageUsageRow[] = langRows.map((r) => {
          const invocations = Math.round(toNum(r.invocations));
          const errorCount = Math.round(toNum(r.error_count));
          return {
            language: toStr(r.language, 'unknown'),
            invocations,
            sharePct: totalLangInv > 0 ? round1((invocations / totalLangInv) * 100) : 0,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            errorCount,
            errorRatePct: invocations > 0 ? round1((errorCount / invocations) * 100) : 0,
            attributedUsd: round6(toNum(r.attributed_usd)),
            avgDurationMs:
              toOptNum(r.avg_duration_ms) !== null ? Math.round(toNum(r.avg_duration_ms)) : null,
          };
        });

        const totalTerms = termRows.reduce((acc, r) => acc + Math.round(toNum(r.turn_count)), 0);
        const terminationReasons: TerminationReasonRow[] = termRows.map((r) => {
          const turnCount = Math.round(toNum(r.turn_count));
          return {
            terminationReason: toStr(r.termination_reason, 'unknown'),
            turnCount,
            sharePct: totalTerms > 0 ? round1((turnCount / totalTerms) * 100) : 0,
            uniqueUsers: Math.round(toNum(r.unique_users)),
            avgGeneratorInvocations: toOptNum(r.avg_generator_invocations),
            avgDurationMs:
              toOptNum(r.avg_duration_ms) !== null ? Math.round(toNum(r.avg_duration_ms)) : null,
            attributedUsd: round6(toNum(r.attributed_usd)),
          };
        });

        const modelToolMatrix: ModelToolMatrixCell[] = matrixRows.map((r) => {
          const meta = resolveModelMeta(toStr(r.served_model), options?.catalogById);
          const invocations = Math.round(toNum(r.invocations));
          const errorCount = Math.round(toNum(r.error_count));
          return {
            modelId: meta.modelId,
            displayName: meta.displayName,
            toolCategory: normalizeToolCategory(toStr(r.tool_category)),
            invocations,
            errorCount,
            errorRatePct: invocations > 0 ? round1((errorCount / invocations) * 100) : 0,
            avgDurationMs:
              toOptNum(r.avg_duration_ms) !== null ? Math.round(toNum(r.avg_duration_ms)) : null,
            attributedUsd: round6(toNum(r.attributed_usd)),
          };
        });

        return {
          coverage,
          mcpQuadrant,
          toolErrorCodes,
          retryLoops,
          schemaBloat,
          languageUsage,
          terminationReasons,
          modelToolMatrix,
        };
      },
    );
  }

  private parseTelemetryHealthRow(hr: Record<string, unknown> | undefined): PortalTelemetryHealth {
    return {
      otlpActive: Boolean(hr && toBool(hr.otlp_active)),
      lastOtlpAt: hr && toNullStr(hr.last_otlp_at) ? parseBqTimestamp(hr.last_otlp_at) : null,
      lastClientVersion: hr ? toNullStr(hr.last_client_version) : null,
      lastClientSurface:
        hr && toNullStr(hr.last_client_surface)
          ? normalizeClientSurface(toStr(hr.last_client_surface))
          : null,
      lastRepoSlug: hr ? toNullStr(hr.last_repo_slug) : null,
    };
  }

  /**
   * Lightweight single-query telemetry health lookup from `tool_usage_events` for one user
   * (day-rounded cache key, 5-minute TTL, in-flight deduplication). Use this instead of
   * `getPersonalDeepDive` when the caller only needs `telemetryHealth`.
   */
  public async getPersonalTelemetryHealth(
    userId: string,
    sinceDayIso: string,
    scope?: { orgId?: string; buId?: string; teamId?: string },
  ): Promise<PortalTelemetryHealth> {
    const trimmedUserId = userId.trim();
    if (!trimmedUserId || !this.toolUsageTable) {
      return { ...EMPTY_PORTAL_TELEMETRY_HEALTH };
    }
    const normalizedSinceIso = roundIsoToUtcDayStart(sinceDayIso);
    const orgId = scope?.orgId?.trim() || undefined;
    const buId = scope?.buId?.trim() || undefined;
    const teamId = scope?.teamId?.trim() || undefined;
    const cacheKey = JSON.stringify({
      userId: trimmedUserId,
      sinceDayIso: normalizedSinceIso,
      orgId: orgId ?? null,
      buId: buId ?? null,
      teamId: teamId ?? null,
    });

    return this.getOrLoadCached(
      this.personalTelemetryHealthCache,
      this.personalTelemetryHealthInflight,
      cacheKey,
      async () => {
        const clauses = ['user_id = @userId', 'event_ts >= @sinceTs'];
        const params: BqQueryParameter[] = [
          {
            name: 'userId',
            parameterType: { type: 'STRING' },
            parameterValue: { value: trimmedUserId },
          },
          {
            name: 'sinceTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: normalizedSinceIso },
          },
        ];
        if (orgId) {
          clauses.push('org_id = @orgId');
          params.push({ name: 'orgId', parameterType: { type: 'STRING' }, parameterValue: { value: orgId } });
        }
        if (buId) {
          clauses.push('bu_id = @buId');
          params.push({ name: 'buId', parameterType: { type: 'STRING' }, parameterValue: { value: buId } });
        }
        if (teamId) {
          clauses.push('team_id = @teamId');
          params.push({ name: 'teamId', parameterType: { type: 'STRING' }, parameterValue: { value: teamId } });
        }
        const projectId = this.toolUsageTable.split('.')[0];
        const sql = `
          SELECT
            LOGICAL_OR(telemetry_source = 'client_otlp') AS otlp_active,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(IF(telemetry_source = 'client_otlp', event_ts, NULL)), 'UTC') AS last_otlp_at,
            ARRAY_AGG(NULLIF(client_version, '') IGNORE NULLS ORDER BY event_ts DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_client_version,
            ARRAY_AGG(NULLIF(client_surface, '') IGNORE NULLS ORDER BY event_ts DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_client_surface,
            ARRAY_AGG(NULLIF(TRIM(repo_slug), '') IGNORE NULLS ORDER BY event_ts DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_repo_slug
          FROM \`${this.toolUsageTable}\`
          WHERE ${clauses.join(' AND ')}
        `;
        const rows = await this.runQuery(projectId, sql, params).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (/unrecognized name|not found/i.test(msg)) return [];
          throw err;
        });
        return this.parseTelemetryHealthRow(rows[0]);
      },
      BQ_PERSONAL_USAGE_CACHE_TTL_MS,
    );
  }

  /**
   * 9. Personal portal deep-dive push-down (`runningTotal`, `cacheHitSeries`, `byRepo`,
   * `byWorkflow`, and `telemetryHealth` from `tool_usage_events`), strictly scoped to `userId`.
   */
  public async getPersonalDeepDive(
    userId: string,
    sinceIso: string,
    untilIso?: string,
    timeZoneOrOptions?:
      | string
      | {
          timeZone?: string;
          monthlyCapUsd?: number;
          downgradePct?: number | null;
          daysInMonth?: number;
          daysElapsed?: number;
          days?: readonly string[];
        },
  ): Promise<BigQueryPersonalDeepDiveResult> {
    const options =
      typeof timeZoneOrOptions === 'string'
        ? { timeZone: timeZoneOrOptions }
        : (timeZoneOrOptions ?? {});
    const monthlyCapUsd = Math.max(0, options.monthlyCapUsd ?? 0);
    const downgradeUsd =
      monthlyCapUsd > 0 && typeof options.downgradePct === 'number' && options.downgradePct > 0
        ? round4((monthlyCapUsd * options.downgradePct) / 100)
        : null;
    const empty: BigQueryPersonalDeepDiveResult = {
      dailySeries: [],
      runningTotal: {
        days: options.days ? [...options.days] : [],
        cumulativeUsd: options.days ? options.days.map(() => 0) : [],
        dailyUsd: options.days ? options.days.map(() => 0) : [],
        projectedEomUsd: 0,
        monthlyCapUsd,
        downgradeUsd,
      },
      cacheHitSeries: [],
      byRepo: [],
      byWorkflow: [],
      telemetryHealth: {
        otlpActive: false,
        lastOtlpAt: null,
        lastClientVersion: null,
        lastClientSurface: null,
        lastRepoSlug: null,
      },
    };
    if (!userId.trim() || (!this.finopsTable && !this.toolUsageTable)) return empty;

    const tz = normalizeIanaTimeZone(options?.timeZone);
    const sinceDayIso = roundIsoToUtcDayStart(sinceIso);
    const querySinceIso = isQuarterHourUtcBoundary(sinceIso) ? sinceIso.trim() : sinceDayIso;
    const cacheKey = JSON.stringify({
      userId,
      sinceIso: sinceDayIso,
      untilIso: untilIso ?? null,
      tz,
      monthlyCapUsd,
      downgradePct: options?.downgradePct ?? null,
      daysInMonth: options?.daysInMonth ?? null,
      daysElapsed: options?.daysElapsed ?? null,
      days: options?.days ?? null,
    });

    return this.getOrLoadCached(
      this.personalDeepDiveCache,
      this.personalDeepDiveInflight,
      cacheKey,
      async () => {
        const finParams: BqQueryParameter[] = [
          { name: 'userId', parameterType: { type: 'STRING' }, parameterValue: { value: userId.trim() } },
          { name: 'sinceTs', parameterType: { type: 'TIMESTAMP' }, parameterValue: { value: querySinceIso } },
        ];
        const timeClauses = ['user_id = @userId', 'event_ts >= @sinceTs'];
        if (untilIso) {
          timeClauses.push('event_ts < @untilTs');
          finParams.push({
            name: 'untilTs',
            parameterType: { type: 'TIMESTAMP' },
            parameterValue: { value: untilIso },
          });
        }
        const finWhere = [...timeClauses, ...EXCLUDE_MODEL_CHECKS_CLAUSES].join(' AND ');
        const toolWhere = timeClauses.join(' AND ');

        const dailyParams: BqQueryParameter[] = [
          ...finParams,
          { name: 'tz', parameterType: { type: 'STRING' }, parameterValue: { value: tz } },
        ];

        const finProjectId = this.finopsTable ? this.finopsTable.split('.')[0] : '';
        const toolProjectId = this.toolUsageTable ? this.toolUsageTable.split('.')[0] : '';

        const dailySql = `
          SELECT
            FORMAT_DATE('%Y-%m-%d', DATE(event_ts, @tz)) AS usage_date,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS daily_usd,
            COUNT(*) AS req_count,
            SUM(COALESCE(input_tokens, 0)) AS input_tokens,
            SUM(COALESCE(cached_input_tokens, 0)) AS cached_input_tokens
          FROM \`${this.finopsTable}\`
          WHERE ${finWhere}
          GROUP BY 1
          ORDER BY 1 ASC
        `;

        const repoSql = `
          SELECT
            COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed') AS repo_slug,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS cost_usd,
            COUNT(*) AS req_count
          FROM \`${this.finopsTable}\`
          WHERE ${finWhere}
          GROUP BY 1
          ORDER BY cost_usd DESC, req_count DESC
          LIMIT 20
        `;

        const workflowSql = `
          SELECT
            COALESCE(NULLIF(LOWER(TRIM(workflow_type)), ''), 'interactive_ide') AS workflow_type,
            ROUND(SUM(COALESCE(estimated_usd, 0)), 6) AS cost_usd,
            COUNT(*) AS req_count
          FROM \`${this.finopsTable}\`
          WHERE ${finWhere}
          GROUP BY 1
          ORDER BY cost_usd DESC, req_count DESC
          LIMIT 10
        `;

        const telemetryHealthSql = `
          SELECT
            LOGICAL_OR(telemetry_source = 'client_otlp') AS otlp_active,
            FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(IF(telemetry_source = 'client_otlp', event_ts, NULL)), 'UTC') AS last_otlp_at,
            ARRAY_AGG(NULLIF(client_version, '') IGNORE NULLS ORDER BY event_ts DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_client_version,
            ARRAY_AGG(NULLIF(client_surface, '') IGNORE NULLS ORDER BY event_ts DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_client_surface,
            ARRAY_AGG(NULLIF(TRIM(repo_slug), '') IGNORE NULLS ORDER BY event_ts DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_repo_slug
          FROM \`${this.toolUsageTable}\`
          WHERE ${toolWhere}
        `;

        const safeOptionalQuery = (
          enabled: boolean,
          pid: string,
          sql: string,
          qParams: BqQueryParameter[],
        ) =>
          enabled
            ? this.runQuery(pid, sql, qParams).catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                if (/unrecognized name|not found/i.test(msg)) return [];
                throw err;
              })
            : Promise.resolve([]);

        const [dailyRows, repoRows, workflowRows, healthRows] = await Promise.all([
          this.finopsTable ? this.runQuery(finProjectId, dailySql, dailyParams) : Promise.resolve([]),
          safeOptionalQuery(Boolean(this.finopsTable), finProjectId, repoSql, finParams),
          safeOptionalQuery(Boolean(this.finopsTable), finProjectId, workflowSql, finParams),
          safeOptionalQuery(Boolean(this.toolUsageTable), toolProjectId, telemetryHealthSql, finParams),
        ]);

        const byDay = new Map<
          string,
          { usd: number; reqs: number; inputTokens: number; cachedTokens: number }
        >();
        for (const r of dailyRows) {
          const d = toStr(r.usage_date);
          if (!d) continue;
          byDay.set(d, {
            usd: Math.max(0, toNum(r.daily_usd)),
            reqs: Math.round(toNum(r.req_count)),
            inputTokens: Math.round(toNum(r.input_tokens)),
            cachedTokens: Math.round(toNum(r.cached_input_tokens)),
          });
        }

        const days = options.days ? [...options.days] : Array.from(byDay.keys()).sort();
        const dailyUsd: number[] = [];
        const cumulativeUsd: number[] = [];
        const cacheHitSeries: PortalCacheHitPoint[] = [];
        const dailySeries: BigQueryPersonalDeepDiveResult['dailySeries'] = [];
        let running = 0;

        for (const day of days) {
          const hit = byDay.get(day);
          const usd = round6(hit?.usd ?? 0);
          running = round6(running + usd);
          dailyUsd.push(usd);
          cumulativeUsd.push(running);
          const inTok = hit?.inputTokens ?? 0;
          const cachedTok = Math.min(inTok, hit?.cachedTokens ?? 0);
          const cacheHitPct = inTok > 0 ? round1((cachedTok / inTok) * 100) : 0;
          const requests = hit?.reqs ?? 0;
          cacheHitSeries.push({
            day,
            cacheHitPct,
            requests,
          });
          dailySeries.push({
            day,
            dailyUsd: usd,
            cumulativeUsd: running,
            requests,
            cacheHitPct,
          });
        }

        const daysInMonth = Math.max(28, Math.min(31, Math.floor(options.daysInMonth ?? 30)));
        const daysElapsed = Math.max(1, Math.floor(options.daysElapsed ?? Math.max(1, days.length)));
        const projectedEomUsd = round4((running / daysElapsed) * daysInMonth);

        const byRepo: PortalRepoSpendRow[] = repoRows
          .filter((r) => Boolean(toStr(r.repo_slug)))
          .map((r) => ({
            repoSlug: toStr(r.repo_slug),
            costUsd: round6(toNum(r.cost_usd)),
            requests: Math.round(toNum(r.req_count)),
          }));

        const byWorkflow: PortalWorkflowSpendRow[] = workflowRows
          .filter((r) => Boolean(toStr(r.workflow_type)))
          .map((r) => ({
            workflowType: toStr(r.workflow_type),
            costUsd: round6(toNum(r.cost_usd)),
            requests: Math.round(toNum(r.req_count)),
          }));

        const telemetryHealth = this.parseTelemetryHealthRow(healthRows[0]);

        return {
          dailySeries,
          runningTotal: {
            days,
            cumulativeUsd,
            dailyUsd,
            projectedEomUsd,
            monthlyCapUsd,
            downgradeUsd,
          },
          cacheHitSeries,
          byRepo,
          byWorkflow,
          telemetryHealth,
        };
      },
    );
  }
}
