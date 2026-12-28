/**
 * Shared SQLite + PostgreSQL 16 push-down analytics queries for Stage 2A deep-dive endpoints
 * and Gateway SLO fallback.
 *
 * Every query pushes aggregation (`GROUP BY`, `LIMIT`, `OFFSET`, `COUNT(*)`, percentiles) into
 * SQL so 10,000+ user deployments stay bounded to a few hundred rows per request — never scanning
 * raw event streams or calling `getUsageAnalyticsBuckets`.
 */
import {
  addDaysToDateKey,
  clientSurfaceSpellings,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  forecastMonthEnd,
  getBillingMonthBounds,
  getDefaultModelPricing,
  microUsdToUsd,
  normalizeClientSurface,
  normalizeToolCategory,
  resolveModelAlias,
  type AttributionDimension,
  type BudgetDecision,
  type BudgetEnforcementMode,
  type BudgetPolicy,
  type BudgetRunwayResponse,
  type BudgetRunwayRisk,
  type BudgetRunwayRow,
  type BusinessUnit,
  type ClientTelemetryCoverage,
  type CohortRetentionResponse,
  type CohortRow,
  type CompareScopeScorecard,
  type CompareScopeSeries,
  type DeepDiveAttributionResponse,
  type DeepDiveAttributionRow,
  type DeepDiveFilter,
  type DeepDiveGovernanceResponse,
  type DeepDiveReliabilityResponse,
  type DeepDiveSessionRow,
  type DeepDiveSessionsResponse,
  type DeepDiveWorkflowTrendPoint,
  type DowngradeTransitionRow,
  type EnforcementScope,
  type ErrorCodeParetoRow,
  type GatewaySloSummary,
  type LanguageUsageRow,
  type LongContextOffenderRow,
  type McpQuadrantPoint,
  type ModelCatalogEntry,
  type ModelReliabilityRow,
  type ModelToolMatrixCell,
  type Organization,
  type PortalCacheHitPoint,
  type PortalRepoSpendRow,
  type PortalRunningTotalSeries,
  type PortalTelemetryHealth,
  type PortalWorkflowSpendRow,
  type ScopeActionRow,
  type ScopeType,
  type SeatBreakevenBin,
  type SloDailyPoint,
  type StickinessPoint,
  type SurfaceReliabilityRow,
  type Team,
  type TerminationReasonRow,
  type ThresholdBacktestResult,
  type ToolDeepDiveDiagnosticsResponse,
  type ToolErrorCodeRow,
  type ToolExecutionStatus,
  type ToolRetryLoopRow,
  type ToolSchemaBloatRow,
} from '@agy/shared';
import { APP_KEY_SQL } from './seriesQueries.js';

const EXCLUDE_MODEL_CHECKS_SQL = `substr(lower(COALESCE(served_model, '')), 1, 12) <> '__agy_probe_'
           AND substr(lower(COALESCE(requested_model, '')), 1, 12) <> '__agy_probe_'
           AND lower(COALESCE(client_surface, '')) NOT IN ('ops-model-preflight', 'ops-eval-runner')`;

const ATTRIBUTION_KEY_SQL = {
  repo: "COALESCE(NULLIF(TRIM(repo_slug), ''), 'unattributed')",
  project: "COALESCE(NULLIF(TRIM(project_tag), ''), 'unattributed')",
  workflow: "COALESCE(NULLIF(TRIM(workflow_type), ''), 'interactive_ide')",
} as const;

interface UtcOffsetStep {
  fromIso: string;
  offsetMinutes: number;
}

function listLocalUtcOffsetSteps(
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
  const parsedStart = Date.parse(sinceIso);
  let cursor = Number.isFinite(parsedStart)
    ? Math.min(parsedStart, endMs)
    : endMs - 400 * 86_400_000;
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

// ---------------------------------------------------------------------------
// Dialect & Query Builder (SQLite + PostgreSQL 16 parity)
// ---------------------------------------------------------------------------

export type DeepDiveParamType = 'text' | 'timestamp' | 'int' | 'float';

export interface DeepDiveParam {
  value: string | number;
  type: DeepDiveParamType;
}

export interface DeepDiveSqlQuery {
  sql: string;
  params: Array<string | number>;
}

type AddParam = (value: string | number, type?: DeepDiveParamType) => string;

export interface DeepDiveDialect {
  kind: 'sqlite' | 'postgres';
  placeholder(index: number, type: DeepDiveParamType): string;
  localDay(columnSql: string, timeZone: string | undefined, sinceIso: string): string;
  epochSeconds(columnSql: string): string;
  epochDayFromDayKey(dayKeyExpr: string): string;
  boolTrue(columnSql: string): string;
  boolFalse(columnSql: string): string;
  stringAggDistinct(columnSql: string): string;
  stripThoughtSuffix(expr: string): string;
  percentile: ((columnSql: string, pct: number) => string) | null;
}

export interface DeepDiveDbAdapter {
  dialect: DeepDiveDialect;
  query(sql: string, params: ReadonlyArray<string | number>): Promise<Record<string, unknown>[]>;
  listModels(): Promise<ModelCatalogEntry[]>;
  listOrganizations(): Promise<Organization[]>;
  listBusinessUnits(): Promise<BusinessUnit[]>;
  listTeams(): Promise<Team[]>;
  listBudgetPolicies(): Promise<BudgetPolicy[]>;
}

/** UTC-offset CASE expression bound to an arbitrary timestamp column name. */
export function utcOffsetCaseForColumn(
  columnSql: string,
  timeZone: string | undefined,
  sinceIso: string,
  toLiteral: (iso: string) => string,
  toValue: (minutes: number) => string,
): string | null {
  const steps = listLocalUtcOffsetSteps(timeZone, sinceIso);
  if (steps.length === 0) return null;
  if (steps.length <= 1) return toValue(steps[0]?.offsetMinutes ?? 0);
  const branches = steps
    .slice(1)
    .reverse()
    .map((s) => `WHEN ${columnSql} >= ${toLiteral(s.fromIso)} THEN ${toValue(s.offsetMinutes)}`)
    .join(' ');
  return `CASE ${branches} ELSE ${toValue(steps[0].offsetMinutes)} END`;
}

export const SQLITE_DEEP_DIVE_DIALECT: DeepDiveDialect = {
  kind: 'sqlite',
  placeholder: () => '?',
  localDay(columnSql, timeZone, sinceIso) {
    const utcSql = `substr(${columnSql}, 1, 10)`;
    const shiftSql = utcOffsetCaseForColumn(
      columnSql,
      timeZone,
      sinceIso,
      (iso) => `'${iso}'`,
      (minutes) => `'${minutes} minutes'`,
    );
    if (!shiftSql) return utcSql;
    return `COALESCE(strftime('%Y-%m-%d', ${columnSql}, ${shiftSql}), ${utcSql})`;
  },
  epochSeconds: (col) => `CAST(strftime('%s', ${col}) AS REAL)`,
  epochDayFromDayKey: (dayExpr) =>
    `CAST(CAST(strftime('%s', (${dayExpr}) || 'T00:00:00Z') AS INTEGER) / 86400 AS INTEGER)`,
  boolTrue: (col) => `COALESCE(${col}, 0) = 1`,
  boolFalse: (col) => `COALESCE(${col}, 0) = 0`,
  stringAggDistinct: (col) => `GROUP_CONCAT(DISTINCT ${col})`,
  stripThoughtSuffix: (expr) =>
    `CASE WHEN INSTR(${expr}, '__thought__') > 0 THEN substr(${expr}, 1, INSTR(${expr}, '__thought__') - 1) ELSE ${expr} END`,
  percentile: null,
};

export const POSTGRES_DEEP_DIVE_DIALECT: DeepDiveDialect = {
  kind: 'postgres',
  placeholder(index, type) {
    if (type === 'timestamp') return `$${index}::timestamptz`;
    if (type === 'int') return `$${index}::int`;
    if (type === 'float') return `$${index}::double precision`;
    return `$${index}`;
  },
  localDay(columnSql, timeZone, sinceIso) {
    const utcSql = `${columnSql} AT TIME ZONE 'UTC'`;
    const shiftSql = utcOffsetCaseForColumn(
      columnSql,
      timeZone,
      sinceIso,
      (iso) => `'${iso}'::timestamptz`,
      (minutes) => String(minutes),
    );
    const localSql = shiftSql ? `(${utcSql}) + (${shiftSql}) * INTERVAL '1 minute'` : utcSql;
    return `TO_CHAR(${localSql}, 'YYYY-MM-DD')`;
  },
  epochSeconds: (col) => `EXTRACT(EPOCH FROM ${col})::double precision`,
  epochDayFromDayKey: (dayExpr) =>
    `FLOOR(EXTRACT(EPOCH FROM TO_DATE(${dayExpr}, 'YYYY-MM-DD')) / 86400)::int`,
  boolTrue: (col) => `COALESCE(${col}, FALSE) = TRUE`,
  boolFalse: (col) => `COALESCE(${col}, FALSE) = FALSE`,
  stringAggDistinct: (col) => `STRING_AGG(DISTINCT (${col})::text, ',')`,
  stripThoughtSuffix: (expr) => `SPLIT_PART(${expr}, '__thought__', 1)`,
  percentile: (col, pct) => `PERCENTILE_DISC(${pct / 100}) WITHIN GROUP (ORDER BY ${col})`,
};

export function buildQuery(
  dialect: DeepDiveDialect,
  write: (addParam: AddParam) => string,
): DeepDiveSqlQuery {
  const collected: DeepDiveParam[] = [];
  const draft = write((value, type = 'text') => {
    collected.push({ value, type });
    return `{{${collected.length - 1}}}`;
  });
  const params: Array<string | number> = [];
  const sql = draft.replace(/\{\{(\d+)\}\}/g, (_, at: string) => {
    const p = collected[Number(at)];
    params.push(p.value);
    return dialect.placeholder(params.length, p.type);
  });
  return { sql, params };
}

// ---------------------------------------------------------------------------
// Exported Result Shapes (route-ready data payloads)
// ---------------------------------------------------------------------------

export type ExtendedGatewaySloSummary = GatewaySloSummary & {
  modelArmorChecksCount?: number | null;
  modelArmorFailuresCount?: number | null;
  availabilityPct: number;
  governanceBlocksCount: number;
  success2xxSharePct: number;
};

export interface GatewaySloScopeOptions {
  windowHours?: number;
  orgId?: string;
  buId?: string;
  teamId?: string;
  userId?: string;
}

export interface DeepDiveSessionsData {
  summary: DeepDiveSessionsResponse['summary'];
  items: DeepDiveSessionRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface DeepDiveAttributionData {
  dimension: AttributionDimension;
  coverage: DeepDiveAttributionResponse['coverage'];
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

export interface GovernanceBacktestOptions {
  dailyCapUsd?: number | null;
  monthlyCapUsd?: number | null;
  maxInputTokens?: number | null;
  maxCostPerRequestUsd?: number | null;
  alertPct?: number | null;
  downgradePct?: number | null;
  hardStopPct?: number | null;
}

export interface DeepDiveGovernanceData {
  summary: DeepDiveGovernanceResponse['summary'];
  downgradeTransitions: DowngradeTransitionRow[];
  scopeActions: ScopeActionRow[];
  errorCodePareto: ErrorCodeParetoRow[];
  longContextOffenders: LongContextOffenderRow[];
  thresholdBacktest: ThresholdBacktestResult | null;
}

export interface DeepDiveReliabilityData {
  sloTargetPct: number;
  summary: DeepDiveReliabilityResponse['summary'];
  sloDaily: SloDailyPoint[];
  byModel: ModelReliabilityRow[];
  bySurface: SurfaceReliabilityRow[];
  errorCodes: ErrorCodeParetoRow[];
}

export interface DeepDiveCohortsData {
  granularity: 'week' | 'month';
  seatBenchmarkUsd: number;
  summary: CohortRetentionResponse['summary'];
  cohorts: CohortRow[];
  stickiness: StickinessPoint[];
  seatBreakevenBins: SeatBreakevenBin[];
}

export interface DeepDiveRunwayOptions {
  targetScopeType?: ScopeType;
  billingMonth?: string;
  billingCycleStartDay?: number;
  todayKey?: string;
  trailing7dSinceIso?: string;
}

export interface DeepDiveRunwayData {
  billingMonth: string;
  daysElapsed: number;
  daysRemaining: number;
  daysInMonth: number;
  targetScopeType: ScopeType;
  summary: BudgetRunwayResponse['summary'];
  items: BudgetRunwayRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface DeepDiveCompareData {
  days: string[];
  scorecards: CompareScopeScorecard[];
  series: CompareScopeSeries[];
}

export interface ToolDeepDiveDiagnosticsData {
  coverage: ClientTelemetryCoverage;
  mcpQuadrant: McpQuadrantPoint[];
  toolErrorCodes: ToolErrorCodeRow[];
  retryLoops: ToolRetryLoopRow[];
  schemaBloat: ToolSchemaBloatRow[];
  languageUsage: LanguageUsageRow[];
  terminationReasons: TerminationReasonRow[];
  modelToolMatrix: ModelToolMatrixCell[];
}

export interface PersonalDeepDiveResult {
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

// ---------------------------------------------------------------------------
// Internal Utilities
// ---------------------------------------------------------------------------

type RawRow = Record<string, unknown>;

const toStr = (v: unknown, fallback = ''): string =>
  v === null || v === undefined ? fallback : String(v);
const toNullStr = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s.length > 0 ? s : null;
};
const toIso = (v: unknown): string => {
  if (v instanceof Date) return v.toISOString();
  return v === null || v === undefined ? '' : String(v);
};
const toNullIso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
};
const toNum = (v: unknown, fallback = 0): number => {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const toOptNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const roundTo = (v: number, decimals = 6): number => {
  if (!Number.isFinite(v)) return 0;
  const factor = 10 ** decimals;
  return Math.round(v * factor) / factor;
};
const roundUsd = (v: number): number => roundTo(Math.max(0, v), 6);
const roundPct = (v: number, decimals = 1): number => roundTo(v, decimals);

function isActiveFilter(value: string | undefined): value is string {
  if (!value) return false;
  const t = value.trim();
  return t.length > 0 && t.toLowerCase() !== 'all';
}

function clampPagination(filter: Pick<DeepDiveFilter, 'page' | 'pageSize'>): {
  page: number;
  pageSize: number;
  offset: number;
} {
  const page = Math.max(1, Math.floor(filter.page ?? 1));
  const pageSize = Math.max(1, Math.min(100, Math.floor(filter.pageSize ?? 25)));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function finopsWhereClauses(
  filter: DeepDiveFilter,
  addParam: AddParam,
  alias = '',
): string {
  const p = alias ? `${alias}.` : '';
  const clauses: string[] = [
    `${p}event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`,
    alias
      ? `substr(lower(COALESCE(${p}served_model, '')), 1, 12) <> '__agy_probe_'
         AND substr(lower(COALESCE(${p}requested_model, '')), 1, 12) <> '__agy_probe_'
         AND lower(COALESCE(${p}client_surface, '')) NOT IN ('ops-model-preflight', 'ops-eval-runner')`
      : EXCLUDE_MODEL_CHECKS_SQL,
  ];
  if (filter.untilIso) {
    clauses.push(`${p}event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
  }
  if (filter.orgId) clauses.push(`${p}org_id = ${addParam(filter.orgId)}`);
  if (filter.buId) clauses.push(`${p}bu_id = ${addParam(filter.buId)}`);
  if (filter.teamId) clauses.push(`${p}team_id = ${addParam(filter.teamId)}`);
  if (filter.userId) clauses.push(`${p}user_id = ${addParam(filter.userId)}`);
  if (isActiveFilter(filter.provider)) {
    clauses.push(`LOWER(COALESCE(${p}provider, '')) = ${addParam(filter.provider.trim().toLowerCase())}`);
  }
  if (isActiveFilter(filter.modelId)) {
    const m = filter.modelId.trim();
    clauses.push(`(${p}served_model = ${addParam(m)} OR ${p}requested_model = ${addParam(m)})`);
  }
  if (isActiveFilter(filter.clientSurface)) {
    const spellings = clientSurfaceSpellings(filter.clientSurface.trim());
    const surfaceExpr = `LOWER(REPLACE(COALESCE(NULLIF(${p}client_surface, ''), 'antigravity'), '_', '-'))`;
    clauses.push(`${surfaceExpr} IN (${spellings.map((s) => addParam(s)).join(', ')})`);
  }
  if (isActiveFilter(filter.repoSlug)) {
    const repo = filter.repoSlug.trim();
    clauses.push(
      repo === 'unattributed'
        ? `(${p}repo_slug IS NULL OR TRIM(${p}repo_slug) = '')`
        : `${p}repo_slug = ${addParam(repo)}`,
    );
  }
  if (isActiveFilter(filter.projectTag)) {
    const proj = filter.projectTag.trim();
    clauses.push(
      proj === 'unattributed'
        ? `(${p}project_tag IS NULL OR TRIM(${p}project_tag) = '')`
        : `${p}project_tag = ${addParam(proj)}`,
    );
  }
  if (isActiveFilter(filter.workflowType)) {
    const wf = filter.workflowType.trim();
    clauses.push(
      wf === 'unattributed'
        ? `(${p}workflow_type IS NULL OR TRIM(${p}workflow_type) = '')`
        : `${p}workflow_type = ${addParam(wf)}`,
    );
  }
  return clauses.join('\n          AND ');
}

function toolWhereClauses(filter: DeepDiveFilter, addParam: AddParam, alias = ''): string {
  const p = alias ? `${alias}.` : '';
  const clauses: string[] = [`${p}event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`];
  if (filter.untilIso) {
    clauses.push(`${p}event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
  }
  if (filter.orgId) clauses.push(`${p}org_id = ${addParam(filter.orgId)}`);
  if (filter.buId) clauses.push(`${p}bu_id = ${addParam(filter.buId)}`);
  if (filter.teamId) clauses.push(`${p}team_id = ${addParam(filter.teamId)}`);
  if (filter.userId) clauses.push(`${p}user_id = ${addParam(filter.userId)}`);
  if (isActiveFilter(filter.provider)) {
    const prov = filter.provider.trim().toLowerCase();
    const modelCol = `LOWER(COALESCE(${p}served_model, ''))`;
    if (prov === 'anthropic') {
      clauses.push(`${modelCol} LIKE '%claude%'`);
    } else if (prov === 'openai' || prov === 'azure_openai') {
      clauses.push(
        `(${modelCol} LIKE '%gpt%' OR ${modelCol} LIKE '%o1%' OR ${modelCol} LIKE '%o3%' OR ${modelCol} LIKE '%o4%')`,
      );
    } else if (prov === 'xai') {
      clauses.push(`${modelCol} LIKE '%grok%'`);
    } else if (prov === 'deepseek') {
      clauses.push(`${modelCol} LIKE '%deepseek%'`);
    } else if (prov === 'mistral') {
      clauses.push(`${modelCol} LIKE '%mistral%'`);
    } else if (prov === 'meta') {
      clauses.push(`${modelCol} LIKE '%llama%'`);
    } else if (prov === 'qwen') {
      clauses.push(`${modelCol} LIKE '%qwen%'`);
    } else if (prov === 'google') {
      clauses.push(
        `(${modelCol} LIKE '%gemini%' OR ${modelCol} LIKE '%palm%' OR ${modelCol} LIKE '%imagen%' OR ${modelCol} LIKE '%veo%' OR (${modelCol} <> '' AND ${modelCol} NOT LIKE '%claude%' AND ${modelCol} NOT LIKE '%gpt%' AND ${modelCol} NOT LIKE '%grok%' AND ${modelCol} NOT LIKE '%deepseek%' AND ${modelCol} NOT LIKE '%mistral%' AND ${modelCol} NOT LIKE '%llama%' AND ${modelCol} NOT LIKE '%qwen%'))`,
      );
    } else {
      clauses.push(`${modelCol} LIKE ${addParam(`%${prov}%`)}`);
    }
  }
  if (isActiveFilter(filter.modelId)) {
    clauses.push(`${p}served_model = ${addParam(filter.modelId.trim())}`);
  }
  if (isActiveFilter(filter.clientSurface)) {
    const spellings = clientSurfaceSpellings(filter.clientSurface.trim());
    const surfaceExpr = `LOWER(REPLACE(COALESCE(NULLIF(${p}client_surface, ''), 'antigravity'), '_', '-'))`;
    clauses.push(`${surfaceExpr} IN (${spellings.map((s) => addParam(s)).join(', ')})`);
  }
  if (isActiveFilter(filter.repoSlug)) {
    const repo = filter.repoSlug.trim();
    clauses.push(
      repo === 'unattributed'
        ? `(${p}repo_slug IS NULL OR TRIM(${p}repo_slug) = '')`
        : `${p}repo_slug = ${addParam(repo)}`,
    );
  }
  if (isActiveFilter(filter.projectTag)) {
    const proj = filter.projectTag.trim();
    clauses.push(
      proj === 'unattributed'
        ? `(${p}project_tag IS NULL OR TRIM(${p}project_tag) = '')`
        : `${p}project_tag = ${addParam(proj)}`,
    );
  }
  if (isActiveFilter(filter.workflowType)) {
    const wf = filter.workflowType.trim();
    clauses.push(
      wf === 'unattributed'
        ? `(${p}workflow_type IS NULL OR TRIM(${p}workflow_type) = '')`
        : `${p}workflow_type = ${addParam(wf)}`,
    );
  }
  return clauses.join('\n          AND ');
}

function buildCatalogMap(models: readonly ModelCatalogEntry[]): Map<string, ModelCatalogEntry> {
  const map = new Map<string, ModelCatalogEntry>();
  for (const m of models) {
    map.set(m.modelId, m);
    map.set(resolveModelAlias(m.modelId), m);
  }
  return map;
}

function inferProvider(
  modelId: string,
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): string {
  const resolved = resolveModelAlias(modelId);
  const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (entry?.provider) return entry.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3') || lower.includes('o4')) {
    return 'openai';
  }
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('mistral')) return 'mistral';
  if (lower.includes('llama')) return 'meta';
  if (lower.includes('qwen')) return 'qwen';
  return 'google';
}

function formatIsoDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function getIsoWeekInfo(mondayEpochDay: number): { cohortKey: string; cohortLabel: string } {
  // mondayEpochDay * 86400_000 is the UTC midnight of the Monday (epochDay 0 = 1970-01-01 Thu,
  // so Monday week index `w` starts at epochDay = w * 7 - 3).
  const mondayMs = mondayEpochDay * 86_400_000;
  const d = new Date(mondayMs);
  // ISO week number: Thursday of the same week determines the ISO year
  const thu = new Date(mondayMs + 3 * 86_400_000);
  const isoYear = thu.getUTCFullYear();
  const jan4 = Date.UTC(isoYear, 0, 4);
  const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
  const week1Monday = jan4 - jan4Dow * 86_400_000;
  const weekNo = Math.floor((mondayMs - week1Monday) / (7 * 86_400_000)) + 1;
  const cohortKey = `${isoYear}-W${String(Math.max(1, weekNo)).padStart(2, '0')}`;
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const cohortLabel = `Week of ${monthNames[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return { cohortKey, cohortLabel };
}

function formatMonthInfo(monthIdx: number): { cohortKey: string; cohortLabel: string } {
  const year = Math.floor((monthIdx - 1) / 12);
  const month = ((monthIdx - 1) % 12) + 1;
  const cohortKey = `${year}-${String(month).padStart(2, '0')}`;
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return { cohortKey, cohortLabel: `${monthNames[month - 1]} ${year}` };
}

function buildContiguousDays(sinceIso: string, untilIso?: string, maxDays = 366): string[] {
  const startKey = sinceIso.slice(0, 10);
  const endMs = untilIso ? Date.parse(untilIso) - 1 : Date.now();
  const endKey = Number.isFinite(endMs) ? formatIsoDateUtc(endMs) : formatIsoDateUtc(Date.now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startKey) || !/^\d{4}-\d{2}-\d{2}$/.test(endKey) || startKey > endKey) {
    return [];
  }
  const days: string[] = [];
  let cursor = startKey;
  while (cursor <= endKey && days.length < maxDays) {
    days.push(cursor);
    cursor = addDaysToDateKey(cursor, 1);
  }
  return days;
}

const WORKFLOW_LABELS: Record<string, string> = {
  interactive_ide: 'Interactive IDE',
  ci_agent: 'CI Agent',
  background_subagent: 'Background Subagent',
  api: 'API',
  unattributed: 'Unattributed',
};

const ERROR_CODE_EXPR = `COALESCE(
  NULLIF(TRIM(error_code), ''),
  CASE
    WHEN COALESCE(http_status, 200) = 429 THEN 'HTTP_429_LIMIT_EXCEEDED'
    WHEN COALESCE(http_status, 200) = 403 THEN 'HTTP_403_FORBIDDEN'
    WHEN COALESCE(http_status, 200) = 400 THEN 'HTTP_400_BAD_REQUEST'
    WHEN COALESCE(http_status, 200) = 401 THEN 'HTTP_401_UNAUTHORIZED'
    WHEN COALESCE(http_status, 200) = 499 THEN 'HTTP_499_CLIENT_CANCELED'
    WHEN COALESCE(http_status, 200) >= 500 THEN 'HTTP_5XX_UPSTREAM_ERROR'
    ELSE 'HTTP_' || CAST(COALESCE(http_status, 400) AS TEXT)
  END
)`;

/** Computes exact single-column percentiles (`[p50, p95, p99]`) for a SQLite WHERE filter. */
async function queryGlobalPercentilesSqlite(
  adapter: DeepDiveDbAdapter,
  table: string,
  colSql: string,
  whereSql: string,
  params: ReadonlyArray<string | number>,
): Promise<{ p50: number | null; p95: number | null; p99: number | null }> {
  const sql = `
    WITH vals AS (
      SELECT ${colSql} AS v,
             ROW_NUMBER() OVER (ORDER BY ${colSql}) AS rn,
             COUNT(*) OVER () AS cnt
      FROM ${table}
      WHERE ${whereSql}
        AND ${colSql} IS NOT NULL
    )
    SELECT
      MAX(CASE WHEN rn = (cnt * 50 + 99) / 100 THEN v END) AS p50,
      MAX(CASE WHEN rn = (cnt * 95 + 99) / 100 THEN v END) AS p95,
      MAX(CASE WHEN rn = (cnt * 99 + 99) / 100 THEN v END) AS p99
    FROM vals
  `;
  const rows = await adapter.query(sql, params);
  const r = rows[0];
  return {
    p50: r ? toOptNum(r.p50) : null,
    p95: r ? toOptNum(r.p95) : null,
    p99: r ? toOptNum(r.p99) : null,
  };
}

// ---------------------------------------------------------------------------
// 0. Gateway SLO Summary Fallback (SQLite + PostgreSQL)
// ---------------------------------------------------------------------------

export async function runGatewaySloSummary(
  adapter: DeepDiveDbAdapter,
  sinceIso: string,
  scopeOrWindowHours?: number | GatewaySloScopeOptions,
): Promise<ExtendedGatewaySloSummary> {
  const opts: GatewaySloScopeOptions =
    typeof scopeOrWindowHours === 'number'
      ? { windowHours: scopeOrWindowHours }
      : (scopeOrWindowHours ?? {});
  const windowHours = Math.max(1, Math.round(opts.windowHours ?? 24));
  const d = adapter.dialect;

  const filter: DeepDiveFilter = {
    sinceIso,
    orgId: opts.orgId,
    buId: opts.buId,
    teamId: opts.teamId,
    userId: opts.userId,
  };

  const mainQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pctCols = d.percentile
      ? `,
         ${d.percentile('CASE WHEN latency_ms > 0 THEN latency_ms END', 50)} AS p50_latency_ms,
         ${d.percentile('CASE WHEN latency_ms > 0 THEN latency_ms END', 95)} AS p95_latency_ms,
         ${d.percentile('CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN ttft_ms END', 50)} AS p50_ttft_ms,
         ${d.percentile('CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN ttft_ms END', 95)} AS p95_ttft_ms`
      : '';
    return `
      SELECT
        COUNT(*) AS total_requests,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300 THEN 1 ELSE 0 END) AS success_count,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 500 THEN 1 ELSE 0 END) AS error_5xx_count,
        SUM(CASE WHEN COALESCE(http_status, 200) = 429 OR (budget_action = 'BLOCK' AND COALESCE(http_status, 200) < 400) THEN 1 ELSE 0 END) AS budget_block_429_count,
        SUM(CASE WHEN COALESCE(http_status, 200) = 403 THEN 1 ELSE 0 END) AS policy_block_403_count,
        SUM(CASE WHEN COALESCE(http_status, 200) = 400 THEN 1 ELSE 0 END) AS model_armor_block_400_count,
        SUM(CASE WHEN budget_action = 'DOWNGRADE' THEN 1 ELSE 0 END) AS downgrade_count,
        AVG(CASE WHEN budget_check_ms IS NOT NULL AND budget_check_ms >= 0 THEN budget_check_ms END) AS avg_budget_check_ms,
        AVG(CASE WHEN model_armor_ms IS NOT NULL AND model_armor_ms >= 0 THEN model_armor_ms END) AS avg_model_armor_ms,
        SUM(CASE WHEN model_armor_ms > 0 AND COALESCE(error_code, '') <> 'MODEL_ARMOR_UNAVAILABLE' THEN 1 ELSE 0 END) AS model_armor_checks_count,
        SUM(CASE WHEN error_code = 'MODEL_ARMOR_UNAVAILABLE' THEN 1 ELSE 0 END) AS model_armor_failures_count
        ${pctCols}
      FROM finops_events
      WHERE ${where}
    `;
  });

  const authQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT COALESCE(NULLIF(TRIM(auth_method), ''), 'virtual_key') AS auth_method,
             COUNT(*) AS req_count
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
    `;
  });

  const [mainRows, authRows] = await Promise.all([
    adapter.query(mainQ.sql, mainQ.params),
    adapter.query(authQ.sql, authQ.params),
  ]);

  const r = mainRows[0];
  let p50LatencyMs = r ? toOptNum(r.p50_latency_ms) : null;
  let p95LatencyMs = r ? toOptNum(r.p95_latency_ms) : null;
  let p50TtftMs = r ? toOptNum(r.p50_ttft_ms) : null;
  let p95TtftMs = r ? toOptNum(r.p95_ttft_ms) : null;

  if (!d.percentile && toNum(r?.total_requests) > 0) {
    const latWhereQ = buildQuery(d, (addParam) => `${finopsWhereClauses(filter, addParam)} AND latency_ms > 0`);
    const ttftWhereQ = buildQuery(d, (addParam) => `${finopsWhereClauses(filter, addParam)} AND ttft_ms IS NOT NULL AND ttft_ms >= 0`);
    const [latP, ttftP] = await Promise.all([
      queryGlobalPercentilesSqlite(adapter, 'finops_events', 'latency_ms', latWhereQ.sql, latWhereQ.params),
      queryGlobalPercentilesSqlite(adapter, 'finops_events', 'ttft_ms', ttftWhereQ.sql, ttftWhereQ.params),
    ]);
    p50LatencyMs = latP.p50;
    p95LatencyMs = latP.p95;
    p50TtftMs = ttftP.p50;
    p95TtftMs = ttftP.p95;
  }

  const totalRequests = Math.round(toNum(r?.total_requests));
  const successCount = Math.round(toNum(r?.success_count));
  const error5xxCount = Math.round(toNum(r?.error_5xx_count));
  const budgetBlock429Count = Math.round(toNum(r?.budget_block_429_count));
  const policyBlock403Count = Math.round(toNum(r?.policy_block_403_count));
  const modelArmorBlock400Count = Math.round(toNum(r?.model_armor_block_400_count));
  const availabilityPct =
    totalRequests > 0
      ? roundTo(((totalRequests - error5xxCount) / totalRequests) * 100, 2)
      : 100;
  const success2xxSharePct =
    totalRequests > 0 ? roundTo((successCount / totalRequests) * 100, 2) : 100;
  const governanceBlocksCount =
    budgetBlock429Count + policyBlock403Count + modelArmorBlock400Count;

  const authMethodCounts: Record<string, number> = {};
  for (const ar of authRows) {
    authMethodCounts[toStr(ar.auth_method, 'virtual_key')] = Math.round(toNum(ar.req_count));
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
    downgradeCount: Math.round(toNum(r?.downgrade_count)),
    p50LatencyMs: p50LatencyMs !== null ? Math.round(p50LatencyMs) : null,
    p95LatencyMs: p95LatencyMs !== null ? Math.round(p95LatencyMs) : null,
    p50TtftMs: p50TtftMs !== null ? Math.round(p50TtftMs) : null,
    p95TtftMs: p95TtftMs !== null ? Math.round(p95TtftMs) : null,
    avgBudgetCheckMs: r && toOptNum(r.avg_budget_check_ms) !== null ? roundTo(toNum(r.avg_budget_check_ms), 1) : null,
    avgModelArmorMs: r && toOptNum(r.avg_model_armor_ms) !== null ? roundTo(toNum(r.avg_model_armor_ms), 1) : null,
    modelArmorChecksCount: Math.round(toNum(r?.model_armor_checks_count)),
    modelArmorFailuresCount: Math.round(toNum(r?.model_armor_failures_count)),
    authMethodCounts,
  };
}

// ---------------------------------------------------------------------------
// 1. Deep-Dive Sessions (`GROUP BY conversation_id`)
// ---------------------------------------------------------------------------

const SESSION_SORT_ORDER: Record<string, string> = {
  totalUsd: 'total_usd DESC, last_event_at DESC',
  spend: 'total_usd DESC, last_event_at DESC',
  turnsCount: 'turns_count DESC, total_usd DESC',
  turns: 'turns_count DESC, total_usd DESC',
  totalTokens: 'total_tokens DESC, total_usd DESC',
  tokens: 'total_tokens DESC, total_usd DESC',
  durationSec: 'duration_sec DESC, total_usd DESC',
  duration: 'duration_sec DESC, total_usd DESC',
  toolCallCount: 'tool_call_count DESC, total_usd DESC',
  toolCalls: 'tool_call_count DESC, total_usd DESC',
  errorCount: 'error_count DESC, total_usd DESC',
  errors: 'error_count DESC, total_usd DESC',
  cacheHitRatePct: 'cache_hit_pct DESC, total_usd DESC',
  cacheHit: 'cache_hit_pct DESC, total_usd DESC',
  lastEventAt: 'last_event_at DESC, total_usd DESC',
  recent: 'last_event_at DESC, total_usd DESC',
};

export async function runDeepDiveSessions(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
): Promise<DeepDiveSessionsData> {
  const d = adapter.dialect;
  const { page, pageSize, offset } = clampPagination(filter);
  const orderBy = SESSION_SORT_ORDER[filter.sortBy ?? 'totalUsd'] ?? SESSION_SORT_ORDER.totalUsd;
  const searchNeedle = filter.search?.trim().toLowerCase() || null;

  const sessionSearchClause = (addParam: AddParam, alias: string): string => {
    if (!searchNeedle) return '';
    const like = `%${searchNeedle}%`;
    return ` AND (
      LOWER(${alias}.conversation_id) LIKE ${addParam(like)}
      OR LOWER(${alias}.user_email) LIKE ${addParam(like)}
      OR LOWER(COALESCE(${alias}.repo_slug, '')) LIKE ${addParam(like)}
      OR LOWER(COALESCE(${alias}.project_tag, '')) LIKE ${addParam(like)}
      OR LOWER(${alias}.served_model) LIKE ${addParam(like)}
    )`;
  };

  // Query 1: Aggregate summary across all matching sessions + unattributed count
  const summaryQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam, 'f');
    const searchSql = sessionSearchClause(addParam, 'f');
    const pctCols = d.percentile
      ? `, ${d.percentile('session_usd', 50)} AS median_cost, ${d.percentile('session_usd', 95)} AS p95_cost`
      : '';
    return `
      WITH sess AS (
        SELECT
          f.conversation_id,
          COUNT(*) AS turns_count,
          COALESCE(SUM(f.estimated_usd), 0) AS session_usd,
          COALESCE(SUM(f.input_tokens + f.output_tokens + f.thinking_tokens), 0) AS session_tokens
        FROM finops_events f
        WHERE ${where}
          AND NULLIF(TRIM(COALESCE(f.conversation_id, '')), '') IS NOT NULL
          ${searchSql}
        GROUP BY f.conversation_id
      )
      SELECT
        COUNT(*) AS total_sessions,
        COALESCE(SUM(turns_count), 0) AS total_turns,
        COALESCE(SUM(session_usd), 0) AS total_spend_usd,
        COALESCE(SUM(session_tokens), 0) AS total_tokens
        ${pctCols}
      FROM sess
    `;
  });

  const unattributedQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT COUNT(*) AS cnt
      FROM finops_events
      WHERE ${where}
        AND NULLIF(TRIM(COALESCE(conversation_id, '')), '') IS NULL
    `;
  });

  // Query 2: Paginated session rows
  const pageQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam, 'f');
    const searchSql = sessionSearchClause(addParam, 'f');
    const p95Col = d.percentile
      ? `${d.percentile("CASE WHEN f.latency_ms > 0 AND COALESCE(f.budget_action, 'ALLOW') <> 'BLOCK' THEN f.latency_ms END", 95)} AS p95_latency_ms`
      : 'NULL AS p95_latency_ms';
    return `
      SELECT
        f.conversation_id,
        MAX(f.user_id) AS user_id,
        MAX(f.user_email) AS user_email,
        MAX(u.display_name) AS display_name,
        MAX(f.org_id) AS org_id,
        MAX(f.bu_id) AS bu_id,
        MAX(f.team_id) AS team_id,
        MIN(f.event_ts) AS started_at,
        MAX(f.event_ts) AS last_event_at,
        MAX(${d.epochSeconds('f.event_ts')}) - MIN(${d.epochSeconds('f.event_ts')}) AS duration_sec,
        COUNT(*) AS turns_count,
        COALESCE(SUM(COALESCE(f.tool_call_count, 0)), 0) AS tool_call_count,
        COALESCE(SUM(f.estimated_usd), 0) AS total_usd,
        COALESCE(SUM(f.cache_savings_usd), 0) AS cache_savings_usd,
        COALESCE(SUM(f.input_tokens), 0) AS input_tokens,
        COALESCE(SUM(f.cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(f.output_tokens), 0) AS output_tokens,
        COALESCE(SUM(f.thinking_tokens), 0) AS thinking_tokens,
        COALESCE(SUM(f.input_tokens + f.output_tokens + f.thinking_tokens), 0) AS total_tokens,
        CASE WHEN COALESCE(SUM(f.input_tokens), 0) > 0
             THEN (100.0 * COALESCE(SUM(f.cached_input_tokens), 0)) / SUM(f.input_tokens)
             ELSE 0 END AS cache_hit_pct,
        AVG(CASE WHEN f.latency_ms > 0 AND COALESCE(f.budget_action, 'ALLOW') <> 'BLOCK' THEN f.latency_ms END) AS avg_latency_ms,
        ${p95Col},
        SUM(CASE WHEN ${d.boolTrue('f.was_downgraded')} OR f.budget_action = 'DOWNGRADE' THEN 1 ELSE 0 END) AS downgraded_count,
        SUM(CASE WHEN f.budget_action = 'BLOCK' THEN 1 ELSE 0 END) AS blocked_count,
        SUM(CASE WHEN COALESCE(f.http_status, 200) >= 400 THEN 1 ELSE 0 END) AS error_count,
        ${d.stringAggDistinct('f.served_model')} AS models_csv,
        MAX(f.served_model) AS fallback_model,
        MAX(f.client_surface) AS client_surface,
        MAX(NULLIF(TRIM(COALESCE(f.repo_slug, '')), '')) AS repo_slug,
        MAX(NULLIF(TRIM(COALESCE(f.project_tag, '')), '')) AS project_tag,
        MAX(NULLIF(TRIM(COALESCE(f.workflow_type, '')), '')) AS workflow_type,
        MAX(NULLIF(f.trace_id, '')) AS sample_trace_id
      FROM finops_events f
      LEFT JOIN users u ON CAST(u.user_id AS TEXT) = f.user_id
      WHERE ${where}
        AND NULLIF(TRIM(COALESCE(f.conversation_id, '')), '') IS NOT NULL
        ${searchSql}
      GROUP BY f.conversation_id
      ORDER BY ${orderBy}
      LIMIT ${addParam(pageSize, 'int')} OFFSET ${addParam(offset, 'int')}
    `;
  });

  const [summaryRows, unattrRows, pageRows, bus, teams] = await Promise.all([
    adapter.query(summaryQ.sql, summaryQ.params),
    adapter.query(unattributedQ.sql, unattributedQ.params),
    adapter.query(pageQ.sql, pageQ.params),
    adapter.listBusinessUnits(),
    adapter.listTeams(),
  ]);

  const sRow = summaryRows[0];
  const totalSessions = Math.round(toNum(sRow?.total_sessions));
  const totalTurns = Math.round(toNum(sRow?.total_turns));
  const totalSpendUsd = roundUsd(toNum(sRow?.total_spend_usd));
  const totalTokens = Math.round(toNum(sRow?.total_tokens));

  let medianCostPerSessionUsd = sRow ? toOptNum(sRow.median_cost) : null;
  let p95CostPerSessionUsd = sRow ? toOptNum(sRow.p95_cost) : null;

  if (!d.percentile && totalSessions > 0) {
    const costPctQ = buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam, 'f');
      const searchSql = sessionSearchClause(addParam, 'f');
      return `
        WITH sess AS (
          SELECT COALESCE(SUM(f.estimated_usd), 0) AS session_usd
          FROM finops_events f
          WHERE ${where}
            AND NULLIF(TRIM(COALESCE(f.conversation_id, '')), '') IS NOT NULL
            ${searchSql}
          GROUP BY f.conversation_id
        ),
        ranked AS (
          SELECT session_usd,
                 ROW_NUMBER() OVER (ORDER BY session_usd) AS rn,
                 COUNT(*) OVER () AS cnt
          FROM sess
        )
        SELECT
          MAX(CASE WHEN rn = (cnt * 50 + 99) / 100 THEN session_usd END) AS median_cost,
          MAX(CASE WHEN rn = (cnt * 95 + 99) / 100 THEN session_usd END) AS p95_cost
        FROM ranked
      `;
    });
    const pctRows = await adapter.query(costPctQ.sql, costPctQ.params);
    if (pctRows[0]) {
      medianCostPerSessionUsd = toOptNum(pctRows[0].median_cost);
      p95CostPerSessionUsd = toOptNum(pctRows[0].p95_cost);
    }
  }

  // Enrich ONLY the <=100 conversationIds on the current page: primaryModel, p95 latency (SQLite),
  // and tool_usage_events terminationReason / tool call count fallback.
  const convIds = pageRows.map((r) => toStr(r.conversation_id)).filter(Boolean);
  const primaryModelByConv = new Map<string, string>();
  const p95ByConv = new Map<string, number>();
  const toolInfoByConv = new Map<string, { toolCalls: number; terminationReason: string | null }>();

  if (convIds.length > 0) {
    const primaryModelQ = buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam);
      const inList = convIds.map((id) => addParam(id)).join(', ');
      return `
        SELECT conversation_id, served_model,
               COALESCE(SUM(estimated_usd), 0) AS usd,
               COUNT(*) AS cnt
        FROM finops_events
        WHERE ${where}
          AND conversation_id IN (${inList})
        GROUP BY conversation_id, served_model
        ORDER BY conversation_id ASC, usd DESC, cnt DESC
      `;
    });

    const toolEnrichQ = buildQuery(d, (addParam) => {
      const scopeClauses: string[] = [`event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`];
      if (filter.untilIso) scopeClauses.push(`event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
      if (filter.orgId) scopeClauses.push(`org_id = ${addParam(filter.orgId)}`);
      if (filter.buId) scopeClauses.push(`bu_id = ${addParam(filter.buId)}`);
      if (filter.teamId) scopeClauses.push(`team_id = ${addParam(filter.teamId)}`);
      if (filter.userId) scopeClauses.push(`user_id = ${addParam(filter.userId)}`);
      const inList = convIds.map((id) => addParam(id)).join(', ');
      return `
        SELECT conversation_id,
               COUNT(DISTINCT CASE WHEN event_kind = 'tool_execution' THEN ${d.stripThoughtSuffix("COALESCE(NULLIF(tool_call_id, ''), event_id)")} END) AS tool_calls,
               MAX(NULLIF(TRIM(COALESCE(termination_reason, '')), '')) AS termination_reason
        FROM tool_usage_events
        WHERE ${scopeClauses.join('\n          AND ')}
          AND conversation_id IN (${inList})
        GROUP BY conversation_id
      `;
    });

    const enrichPromises: Array<Promise<RawRow[]>> = [
      adapter.query(primaryModelQ.sql, primaryModelQ.params),
      adapter.query(toolEnrichQ.sql, toolEnrichQ.params),
    ];

    if (!d.percentile) {
      const p95ConvQ = buildQuery(d, (addParam) => {
        const where = finopsWhereClauses(filter, addParam);
        const inList = convIds.map((id) => addParam(id)).join(', ');
        return `
          WITH vals AS (
            SELECT conversation_id,
                   latency_ms AS ms,
                   ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY latency_ms) AS rn,
                   COUNT(*) OVER (PARTITION BY conversation_id) AS cnt
            FROM finops_events
            WHERE ${where}
              AND conversation_id IN (${inList})
              AND latency_ms > 0
              AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'
          )
          SELECT conversation_id,
                 MAX(CASE WHEN rn = (cnt * 95 + 99) / 100 THEN ms END) AS p95_ms
          FROM vals
          GROUP BY conversation_id
        `;
      });
      enrichPromises.push(adapter.query(p95ConvQ.sql, p95ConvQ.params));
    }

    const [pmRows, toolRows, p95Rows] = await Promise.all(enrichPromises);
    for (const r of pmRows) {
      const cid = toStr(r.conversation_id);
      if (!primaryModelByConv.has(cid)) {
        primaryModelByConv.set(cid, resolveModelAlias(toStr(r.served_model)));
      }
    }
    for (const r of toolRows) {
      toolInfoByConv.set(toStr(r.conversation_id), {
        toolCalls: Math.round(toNum(r.tool_calls)),
        terminationReason: toNullStr(r.termination_reason),
      });
    }
    for (const r of p95Rows ?? []) {
      const v = toOptNum(r.p95_ms);
      if (v !== null) p95ByConv.set(toStr(r.conversation_id), Math.round(v));
    }
  }

  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
  const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));

  const items: DeepDiveSessionRow[] = pageRows.map((r) => {
    const cid = toStr(r.conversation_id);
    const buId = toStr(r.bu_id);
    const teamId = toStr(r.team_id);
    const userEmail = toStr(r.user_email);
    const inputTokens = Math.round(toNum(r.input_tokens));
    const cachedInputTokens = Math.round(toNum(r.cached_input_tokens));
    const outputTokens = Math.round(toNum(r.output_tokens));
    const thinkingTokens = Math.round(toNum(r.thinking_tokens));
    const modelsUsed = Array.from(
      new Set(
        toStr(r.models_csv)
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean)
          .map((m) => resolveModelAlias(m)),
      ),
    );
    const primaryModel =
      primaryModelByConv.get(cid) ??
      modelsUsed[0] ??
      resolveModelAlias(toStr(r.fallback_model));
    const toolInfo = toolInfoByConv.get(cid);
    const finopsToolCalls = Math.round(toNum(r.tool_call_count));
    const p95Raw = toOptNum(r.p95_latency_ms) ?? p95ByConv.get(cid) ?? null;
    const avgLat = toOptNum(r.avg_latency_ms);

    return {
      conversationId: cid,
      userId: toStr(r.user_id),
      userEmail,
      displayName: toNullStr(r.display_name) ?? userEmail,
      orgId: toStr(r.org_id),
      buId,
      buName: buNameById.get(buId) ?? buId,
      teamId,
      teamName: teamNameById.get(teamId) ?? teamId,
      startedAt: toIso(r.started_at),
      lastEventAt: toIso(r.last_event_at),
      durationSec: Math.max(0, Math.round(toNum(r.duration_sec))),
      turnsCount: Math.round(toNum(r.turns_count)),
      toolCallCount: Math.max(finopsToolCalls, toolInfo?.toolCalls ?? 0),
      totalUsd: roundUsd(toNum(r.total_usd)),
      cacheSavingsUsd: roundUsd(toNum(r.cache_savings_usd)),
      inputTokens,
      cachedInputTokens,
      outputTokens,
      thinkingTokens,
      totalTokens: Math.round(toNum(r.total_tokens)),
      cacheHitRatePct: inputTokens > 0 ? roundPct((cachedInputTokens / inputTokens) * 100, 1) : 0,
      avgLatencyMs: avgLat !== null ? Math.round(avgLat) : null,
      p95LatencyMs: p95Raw !== null ? Math.round(p95Raw) : null,
      downgradedCount: Math.round(toNum(r.downgraded_count)),
      blockedCount: Math.round(toNum(r.blocked_count)),
      errorCount: Math.round(toNum(r.error_count)),
      primaryModel,
      modelsUsed,
      clientSurface: normalizeClientSurface(toStr(r.client_surface, 'antigravity')),
      repoSlug: toNullStr(r.repo_slug),
      projectTag: toNullStr(r.project_tag),
      workflowType: toNullStr(r.workflow_type),
      terminationReason: toolInfo?.terminationReason ?? null,
      sampleTraceId: toNullStr(r.sample_trace_id),
    };
  });

  return {
    summary: {
      totalSessions,
      totalTurns,
      totalSpendUsd,
      totalTokens,
      avgCostPerSessionUsd: totalSessions > 0 ? roundUsd(totalSpendUsd / totalSessions) : 0,
      avgTurnsPerSession: totalSessions > 0 ? roundTo(totalTurns / totalSessions, 1) : 0,
      medianCostPerSessionUsd:
        medianCostPerSessionUsd !== null ? roundUsd(medianCostPerSessionUsd) : null,
      p95CostPerSessionUsd: p95CostPerSessionUsd !== null ? roundUsd(p95CostPerSessionUsd) : null,
      unattributedRequestsCount: Math.round(toNum(unattrRows[0]?.cnt)),
    },
    items,
    total: totalSessions,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalSessions / pageSize)),
  };
}

// ---------------------------------------------------------------------------
// 2. Deep-Dive Attribution (Repo / Project / Workflow + Daily Trend)
// ---------------------------------------------------------------------------

const ATTRIBUTION_SORT_ORDER: Record<string, string> = {
  totalUsd: 'total_usd DESC, req_count DESC, group_key ASC',
  spend: 'total_usd DESC, req_count DESC, group_key ASC',
  requestCount: 'req_count DESC, total_usd DESC, group_key ASC',
  requests: 'req_count DESC, total_usd DESC, group_key ASC',
  totalTokens: 'total_tokens DESC, total_usd DESC, group_key ASC',
  tokens: 'total_tokens DESC, total_usd DESC, group_key ASC',
  activeUsersCount: 'active_users DESC, total_usd DESC, group_key ASC',
  users: 'active_users DESC, total_usd DESC, group_key ASC',
  sessionCount: 'session_count DESC, total_usd DESC, group_key ASC',
  sessions: 'session_count DESC, total_usd DESC, group_key ASC',
  cacheHitRatePct: 'cache_hit_pct DESC, total_usd DESC, group_key ASC',
  cacheHit: 'cache_hit_pct DESC, total_usd DESC, group_key ASC',
  avgCostPerRequestUsd: 'avg_cost_per_req DESC, total_usd DESC, group_key ASC',
  avgCost: 'avg_cost_per_req DESC, total_usd DESC, group_key ASC',
  label: 'group_key ASC',
  key: 'group_key ASC',
};

const DIMENSION_KEY_SQL: Record<AttributionDimension, string> = {
  repo: ATTRIBUTION_KEY_SQL.repo,
  project: ATTRIBUTION_KEY_SQL.project,
  workflow: "COALESCE(NULLIF(TRIM(workflow_type), ''), 'unattributed')",
};

export async function runDeepDiveAttribution(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter & { dimension?: AttributionDimension },
  timeZone?: string,
): Promise<DeepDiveAttributionData> {
  const d = adapter.dialect;
  const dimension: AttributionDimension = filter.dimension ?? 'repo';
  const { page, pageSize, offset } = clampPagination(filter);
  const orderBy =
    ATTRIBUTION_SORT_ORDER[filter.sortBy ?? 'totalUsd'] ?? ATTRIBUTION_SORT_ORDER.totalUsd;
  const searchNeedle = filter.search?.trim().toLowerCase() || null;

  // Query 1: Coverage & totals
  const coverageQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        COUNT(*) AS total_reqs,
        COALESCE(SUM(estimated_usd), 0) AS total_usd,
        SUM(CASE WHEN NULLIF(TRIM(COALESCE(repo_slug, '')), '') IS NOT NULL THEN 1 ELSE 0 END) AS repo_reqs,
        COALESCE(SUM(CASE WHEN NULLIF(TRIM(COALESCE(repo_slug, '')), '') IS NOT NULL THEN estimated_usd ELSE 0 END), 0) AS repo_usd,
        SUM(CASE WHEN NULLIF(TRIM(COALESCE(project_tag, '')), '') IS NOT NULL THEN 1 ELSE 0 END) AS proj_reqs,
        COALESCE(SUM(CASE WHEN NULLIF(TRIM(COALESCE(project_tag, '')), '') IS NOT NULL THEN estimated_usd ELSE 0 END), 0) AS proj_usd,
        SUM(CASE WHEN NULLIF(TRIM(COALESCE(workflow_type, '')), '') IS NOT NULL THEN 1 ELSE 0 END) AS wf_reqs,
        COALESCE(SUM(CASE WHEN NULLIF(TRIM(COALESCE(workflow_type, '')), '') IS NOT NULL THEN estimated_usd ELSE 0 END), 0) AS wf_usd
      FROM finops_events
      WHERE ${where}
    `;
  });

  const buildDimQuery = (
    dim: AttributionDimension,
    limit: number,
    off: number,
    withSearch: boolean,
    sortSql: string,
  ) =>
    buildQuery(d, (addParam) => {
      const keySql = DIMENSION_KEY_SQL[dim];
      const where = finopsWhereClauses(filter, addParam);
      const searchCond =
        withSearch && searchNeedle
          ? ` AND LOWER(${keySql}) LIKE ${addParam(`%${searchNeedle}%`)}`
          : '';
      return `
        SELECT
          ${keySql} AS group_key,
          COALESCE(SUM(estimated_usd), 0) AS total_usd,
          COUNT(*) AS req_count,
          COUNT(DISTINCT NULLIF(TRIM(COALESCE(conversation_id, '')), '')) AS session_count,
          COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
          COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens,
          CASE WHEN COALESCE(SUM(input_tokens), 0) > 0
               THEN (100.0 * COALESCE(SUM(cached_input_tokens), 0)) / SUM(input_tokens)
               ELSE 0 END AS cache_hit_pct,
          COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd,
          SUM(CASE WHEN ${d.boolTrue('was_downgraded')} OR budget_action = 'DOWNGRADE' THEN 1 ELSE 0 END) AS downgraded_count,
          SUM(CASE WHEN budget_action = 'BLOCK' THEN 1 ELSE 0 END) AS blocked_count,
          CASE WHEN COUNT(*) > 0 THEN COALESCE(SUM(estimated_usd), 0) / COUNT(*) ELSE 0 END AS avg_cost_per_req,
          MAX(served_model) AS fallback_model,
          MAX(team_id) AS fallback_team_id
        FROM finops_events
        WHERE ${where}${searchCond}
        GROUP BY 1
        ORDER BY ${sortSql}
        LIMIT ${addParam(limit, 'int')} OFFSET ${addParam(off, 'int')}
      `;
    });

  const dimCountQ = buildQuery(d, (addParam) => {
    const keySql = DIMENSION_KEY_SQL[dimension];
    const where = finopsWhereClauses(filter, addParam);
    const searchCond = searchNeedle
      ? ` AND LOWER(${keySql}) LIKE ${addParam(`%${searchNeedle}%`)}`
      : '';
    return `
      SELECT COUNT(DISTINCT ${keySql}) AS cnt
      FROM finops_events
      WHERE ${where}${searchCond}
    `;
  });

  const wfTrendQ = buildQuery(d, (addParam) => {
    const daySql = d.localDay('event_ts', timeZone, filter.sinceIso);
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        ${daySql} AS day_key,
        COALESCE(NULLIF(TRIM(workflow_type), ''), 'unattributed') AS wf_key,
        COALESCE(SUM(estimated_usd), 0) AS total_usd,
        COUNT(*) AS req_count
      FROM finops_events
      WHERE ${where}
      GROUP BY 1, 2
      ORDER BY 1 ASC
    `;
  });

  const repoQ = buildDimQuery('repo', 20, 0, false, ATTRIBUTION_SORT_ORDER.totalUsd);
  const projQ = buildDimQuery('project', 20, 0, false, ATTRIBUTION_SORT_ORDER.totalUsd);
  const wfQ = buildDimQuery('workflow', 10, 0, false, ATTRIBUTION_SORT_ORDER.totalUsd);
  const itemsQ = buildDimQuery(dimension, pageSize, offset, true, orderBy);

  const [covRows, repoRows, projRows, wfRows, itemRows, countRows, trendRows, teams] =
    await Promise.all([
      adapter.query(coverageQ.sql, coverageQ.params),
      adapter.query(repoQ.sql, repoQ.params),
      adapter.query(projQ.sql, projQ.params),
      adapter.query(wfQ.sql, wfQ.params),
      adapter.query(itemsQ.sql, itemsQ.params),
      adapter.query(dimCountQ.sql, dimCountQ.params),
      adapter.query(wfTrendQ.sql, wfTrendQ.params),
      adapter.listTeams(),
    ]);

  const cov = covRows[0];
  const totalRequests = Math.round(toNum(cov?.total_reqs));
  const totalSpendUsd = roundUsd(toNum(cov?.total_usd));
  const repoTaggedRequests = Math.round(toNum(cov?.repo_reqs));
  const repoTaggedSpendUsd = roundUsd(toNum(cov?.repo_usd));
  const projectTaggedRequests = Math.round(toNum(cov?.proj_reqs));
  const projectTaggedSpendUsd = roundUsd(toNum(cov?.proj_usd));
  const workflowTaggedRequests = Math.round(toNum(cov?.wf_reqs));
  const workflowTaggedSpendUsd = roundUsd(toNum(cov?.wf_usd));

  const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));

  // Enrich topModel + topTeamName for the selected page's keys (bounded <=100 keys)
  const itemKeys = itemRows.map((r) => toStr(r.group_key)).filter(Boolean);
  const topModelByKey = new Map<string, string>();
  const topTeamByKey = new Map<string, string>();
  if (itemKeys.length > 0) {
    const keySql = DIMENSION_KEY_SQL[dimension];
    const topMetaQ = buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam);
      const inList = itemKeys.map((k) => addParam(k)).join(', ');
      return `
        SELECT ${keySql} AS group_key, served_model, team_id,
               COALESCE(SUM(estimated_usd), 0) AS usd,
               COUNT(*) AS cnt
        FROM finops_events
        WHERE ${where}
          AND ${keySql} IN (${inList})
        GROUP BY 1, 2, 3
        ORDER BY 1 ASC, usd DESC, cnt DESC
      `;
    });
    const metaRows = await adapter.query(topMetaQ.sql, topMetaQ.params);
    for (const r of metaRows) {
      const k = toStr(r.group_key);
      if (!topModelByKey.has(k) && r.served_model) {
        topModelByKey.set(k, resolveModelAlias(toStr(r.served_model)));
      }
      if (!topTeamByKey.has(k) && r.team_id) {
        const tid = toStr(r.team_id);
        topTeamByKey.set(k, teamNameById.get(tid) ?? tid);
      }
    }
  }

  const mapAttrRow = (
    dim: AttributionDimension,
    r: RawRow,
    useEnrichedMeta: boolean,
  ): DeepDiveAttributionRow => {
    const key = toStr(r.group_key, 'unattributed');
    const isUnattributed = key === 'unattributed';
    const usd = roundUsd(toNum(r.total_usd));
    const reqCount = Math.round(toNum(r.req_count));
    const inputTokens = Math.round(toNum(r.input_tokens));
    const cachedInputTokens = Math.round(toNum(r.cached_input_tokens));
    const label =
      dim === 'workflow'
        ? (WORKFLOW_LABELS[key] ?? key)
        : isUnattributed
          ? 'Unattributed'
          : key;
    const fallbackModel = toNullStr(r.fallback_model);
    const fallbackTeam = toNullStr(r.fallback_team_id);

    return {
      dimension: dim,
      key,
      label,
      isUnattributed,
      totalUsd: usd,
      sharePct:
        totalSpendUsd > 0
          ? roundPct((usd / totalSpendUsd) * 100, 1)
          : totalRequests > 0
            ? roundPct((reqCount / totalRequests) * 100, 1)
            : 0,
      requestCount: reqCount,
      sessionCount: Math.round(toNum(r.session_count)),
      activeUsersCount: Math.round(toNum(r.active_users)),
      inputTokens,
      cachedInputTokens,
      outputTokens: Math.round(toNum(r.output_tokens)),
      thinkingTokens: Math.round(toNum(r.thinking_tokens)),
      totalTokens: Math.round(toNum(r.total_tokens)),
      cacheHitRatePct: inputTokens > 0 ? roundPct((cachedInputTokens / inputTokens) * 100, 1) : 0,
      cacheSavingsUsd: roundUsd(toNum(r.cache_savings_usd)),
      downgradedCount: Math.round(toNum(r.downgraded_count)),
      blockedCount: Math.round(toNum(r.blocked_count)),
      avgCostPerRequestUsd: reqCount > 0 ? roundUsd(usd / reqCount) : 0,
      topModel:
        (useEnrichedMeta ? topModelByKey.get(key) : null) ??
        (fallbackModel ? resolveModelAlias(fallbackModel) : null),
      topTeamName:
        (useEnrichedMeta ? topTeamByKey.get(key) : null) ??
        (fallbackTeam ? (teamNameById.get(fallbackTeam) ?? fallbackTeam) : null),
    };
  };

  // Assemble daily workflow trend
  const trendByDay = new Map<string, DeepDiveWorkflowTrendPoint>();
  for (const r of trendRows) {
    const date = toStr(r.day_key);
    const wf = toStr(r.wf_key, 'unattributed');
    const usd = roundUsd(toNum(r.total_usd));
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
    pt.totalUsd = roundUsd(pt.totalUsd + usd);
    pt.totalRequests += reqs;
    pt.byWorkflow![wf] = roundUsd((pt.byWorkflow![wf] ?? 0) + usd);
    if (wf === 'interactive_ide') pt.interactiveIdeUsd = roundUsd(pt.interactiveIdeUsd + usd);
    else if (wf === 'ci_agent') pt.ciAgentUsd = roundUsd(pt.ciAgentUsd + usd);
    else if (wf === 'background_subagent') {
      pt.backgroundSubagentUsd = roundUsd(pt.backgroundSubagentUsd + usd);
    } else if (wf === 'api') pt.apiUsd = roundUsd(pt.apiUsd + usd);
    else pt.unattributedUsd = roundUsd(pt.unattributedUsd + usd);
  }

  const total = Math.round(toNum(countRows[0]?.cnt));

  return {
    dimension,
    coverage: {
      totalRequests,
      totalSpendUsd,
      repoTaggedRequests,
      repoTaggedSpendUsd,
      repoCoveragePct: totalRequests > 0 ? roundPct((repoTaggedRequests / totalRequests) * 100, 1) : 0,
      projectTaggedRequests,
      projectTaggedSpendUsd,
      projectCoveragePct:
        totalRequests > 0 ? roundPct((projectTaggedRequests / totalRequests) * 100, 1) : 0,
      workflowTaggedRequests,
      workflowTaggedSpendUsd,
      workflowCoveragePct:
        totalRequests > 0 ? roundPct((workflowTaggedRequests / totalRequests) * 100, 1) : 0,
    },
    byRepo: repoRows.map((r) => mapAttrRow('repo', r, dimension === 'repo')),
    byProject: projRows.map((r) => mapAttrRow('project', r, dimension === 'project')),
    byWorkflow: wfRows.map((r) => mapAttrRow('workflow', r, dimension === 'workflow')),
    workflowTrend: [...trendByDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    items: itemRows.map((r) => mapAttrRow(dimension, r, true)),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

// ---------------------------------------------------------------------------
// 3. Deep-Dive Governance (Downgrades, Scope Actions, Error Pareto, Long Context, Backtest)
// ---------------------------------------------------------------------------

async function queryErrorCodePareto(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
): Promise<ErrorCodeParetoRow[]> {
  const d = adapter.dialect;
  const q = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        ${ERROR_CODE_EXPR} AS err_code,
        COALESCE(http_status, 400) AS http_status,
        COUNT(*) AS cnt,
        COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
        MAX(served_model) AS top_model,
        MAX(client_surface) AS top_surface
      FROM finops_events
      WHERE ${where}
        AND (COALESCE(http_status, 200) >= 400 OR NULLIF(TRIM(COALESCE(error_code, '')), '') IS NOT NULL)
      GROUP BY 1, 2
      ORDER BY cnt DESC, err_code ASC
      LIMIT 30
    `;
  });
  const rows = await adapter.query(q.sql, q.params);
  const totalErrors = rows.reduce((acc, r) => acc + Math.round(toNum(r.cnt)), 0);
  let cumulative = 0;
  return rows.map((r) => {
    const count = Math.round(toNum(r.cnt));
    const sharePct = totalErrors > 0 ? roundPct((count / totalErrors) * 100, 1) : 0;
    cumulative = Math.min(100, roundPct(cumulative + sharePct, 1));
    const topModel = toNullStr(r.top_model);
    const topSurface = toNullStr(r.top_surface);
    return {
      errorCode: toStr(r.err_code, 'UNKNOWN_ERROR'),
      httpStatus: toOptNum(r.http_status),
      count,
      sharePct,
      cumulativePct: cumulative,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      topModel: topModel ? resolveModelAlias(topModel) : null,
      topSurface: topSurface ? normalizeClientSurface(topSurface) : null,
    };
  });
}

function estimateLongContextSurchargeUsd(
  servedModel: string,
  over100kUsd: number,
  over200kUsd: number,
  over272kUsd: number,
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): number {
  const resolved = resolveModelAlias(servedModel);
  const pricing = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (!pricing || pricing.longContextMultiplier <= 1 || pricing.longContextThreshold <= 0) {
    return 0;
  }
  const eligibleUsd =
    pricing.longContextThreshold <= 100_000
      ? over100kUsd
      : pricing.longContextThreshold <= 200_000
        ? over200kUsd
        : over272kUsd;
  return eligibleUsd * ((pricing.longContextMultiplier - 1) / pricing.longContextMultiplier);
}

export async function runDeepDiveGovernance(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  backtestThresholds?: GovernanceBacktestOptions | null,
  timeZone?: string,
): Promise<DeepDiveGovernanceData> {
  const d = adapter.dialect;

  const summaryQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pctCols = d.percentile
      ? `,
        ${d.percentile('CASE WHEN COALESCE(input_tokens, 0) > 0 THEN input_tokens END', 50)} AS p50_input_tokens,
        ${d.percentile('CASE WHEN COALESCE(input_tokens, 0) > 0 THEN input_tokens END', 95)} AS p95_input_tokens,
        ${d.percentile('CASE WHEN COALESCE(estimated_usd, 0) > 0 THEN estimated_usd END', 95)} AS p95_request_usd,
        ${d.percentile('CASE WHEN COALESCE(tool_schema_est_tokens, 0) > 0 THEN tool_schema_est_tokens END', 95)} AS p95_schema_est_tokens`
      : '';
    return `
      SELECT
        COUNT(*) AS total_reqs,
        SUM(CASE WHEN COALESCE(budget_action, 'ALLOW') = 'ALLOW' THEN 1 ELSE 0 END) AS allow_cnt,
        SUM(CASE WHEN ${d.boolTrue('was_downgraded')} OR budget_action = 'DOWNGRADE' THEN 1 ELSE 0 END) AS downgrade_cnt,
        SUM(CASE WHEN budget_action = 'BLOCK' THEN 1 ELSE 0 END) AS block_cnt,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 400 THEN 1 ELSE 0 END) AS error_cnt,
        SUM(CASE WHEN COALESCE(input_tokens, 0) > 100000 THEN 1 ELSE 0 END) AS long_ctx_reqs,
        COALESCE(MAX(COALESCE(input_tokens, 0)), 0) AS max_input_tokens,
        COALESCE(MAX(COALESCE(estimated_usd, 0)), 0) AS max_request_usd${pctCols}
      FROM finops_events
      WHERE ${where}
    `;
  });

  const peakRateQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const minuteBucketExpr =
      d.kind === 'postgres'
        ? "TO_CHAR(event_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI')"
        : 'substr(event_ts, 1, 16)';
    return `
      WITH per_min AS (
        SELECT
          ${minuteBucketExpr} AS minute_bucket,
          COUNT(*) AS rpm,
          COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)), 0) AS tpm
        FROM finops_events
        WHERE ${where}
        GROUP BY 1
      )
      SELECT
        COALESCE(MAX(rpm), 0) AS peak_rpm,
        COALESCE(MAX(tpm), 0) AS peak_tpm
      FROM per_min
    `;
  });

  const downgradeQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        requested_model,
        served_model,
        NULLIF(TRIM(COALESCE(triggered_scope, '')), '') AS triggered_scope,
        COUNT(*) AS req_count,
        COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
        COALESCE(SUM(estimated_usd), 0) AS actual_usd,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens
      FROM finops_events
      WHERE ${where}
        AND (${d.boolTrue('was_downgraded')} OR budget_action = 'DOWNGRADE')
      GROUP BY 1, 2, 3
      ORDER BY req_count DESC, actual_usd DESC
      LIMIT 50
    `;
  });

  const scopeActionQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        COALESCE(NULLIF(TRIM(triggered_scope), ''), 'none') AS triggered_scope,
        COALESCE(NULLIF(TRIM(budget_action), ''), 'ALLOW') AS budget_action,
        COUNT(*) AS req_count,
        COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
        COALESCE(SUM(estimated_usd), 0) AS total_usd
      FROM finops_events
      WHERE ${where}
      GROUP BY 1, 2
      ORDER BY req_count DESC
      LIMIT 50
    `;
  });

  const longCtxByModelQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        served_model,
        COALESCE(SUM(CASE WHEN COALESCE(input_tokens, 0) > 100000 THEN estimated_usd ELSE 0 END), 0) AS over_100k_usd,
        COALESCE(SUM(CASE WHEN COALESCE(input_tokens, 0) > 200000 THEN estimated_usd ELSE 0 END), 0) AS over_200k_usd,
        COALESCE(SUM(CASE WHEN COALESCE(input_tokens, 0) > 272000 THEN estimated_usd ELSE 0 END), 0) AS over_272k_usd
      FROM finops_events
      WHERE ${where}
        AND COALESCE(input_tokens, 0) > 100000
      GROUP BY 1
    `;
  });

  const offendersQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam, 'f');
    return `
      SELECT
        f.user_id,
        MAX(f.user_email) AS user_email,
        MAX(u.display_name) AS display_name,
        MAX(f.bu_id) AS bu_id,
        MAX(f.team_id) AS team_id,
        COUNT(*) AS long_ctx_reqs,
        SUM(CASE WHEN COALESCE(f.input_tokens, 0) > 200000 THEN 1 ELSE 0 END) AS over_200k_reqs,
        SUM(CASE WHEN COALESCE(f.input_tokens, 0) > 272000 THEN 1 ELSE 0 END) AS over_272k_reqs,
        MAX(f.input_tokens) AS max_input_tokens,
        AVG(f.input_tokens) AS avg_input_tokens,
        COALESCE(SUM(f.estimated_usd), 0) AS total_usd,
        MAX(f.served_model) AS fallback_model,
        MAX(NULLIF(f.trace_id, '')) AS sample_trace_id
      FROM finops_events f
      LEFT JOIN users u ON CAST(u.user_id AS TEXT) = f.user_id
      WHERE ${where}
        AND COALESCE(f.input_tokens, 0) > 100000
      GROUP BY f.user_id
      ORDER BY total_usd DESC, long_ctx_reqs DESC
      LIMIT 25
    `;
  });

  const [
    summaryRows,
    peakRateRows,
    dgRows,
    saRows,
    errPareto,
    lcModelRows,
    offenderRows,
    models,
    bus,
    teams,
  ] = await Promise.all([
    adapter.query(summaryQ.sql, summaryQ.params),
    adapter.query(peakRateQ.sql, peakRateQ.params),
    adapter.query(downgradeQ.sql, downgradeQ.params),
    adapter.query(scopeActionQ.sql, scopeActionQ.params),
    queryErrorCodePareto(adapter, filter),
    adapter.query(longCtxByModelQ.sql, longCtxByModelQ.params),
    adapter.query(offendersQ.sql, offendersQ.params),
    adapter.listModels(),
    adapter.listBusinessUnits(),
    adapter.listTeams(),
  ]);

  const catalogById = buildCatalogMap(models);
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
  const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));

  const sr = summaryRows[0];
  const peakRow = peakRateRows[0];
  const totalRequests = Math.round(toNum(sr?.total_reqs));
  const allowCount = Math.round(toNum(sr?.allow_cnt));
  const downgradeCount = Math.round(toNum(sr?.downgrade_cnt));
  const blockCount = Math.round(toNum(sr?.block_cnt));
  const errorCount = Math.round(toNum(sr?.error_cnt));
  const longContextRequests = Math.round(toNum(sr?.long_ctx_reqs));

  let p50InputTokens = sr ? toOptNum(sr.p50_input_tokens) : null;
  let p95InputTokens = sr ? toOptNum(sr.p95_input_tokens) : null;
  let p95RequestUsd = sr ? toOptNum(sr.p95_request_usd) : null;
  let p95SchemaEstTokens = sr ? toOptNum(sr.p95_schema_est_tokens) : null;
  if (!d.percentile && totalRequests > 0) {
    const whereQ = buildQuery(d, (addParam) => finopsWhereClauses(filter, addParam));
    const [inP, usdP, schemaP] = await Promise.all([
      queryGlobalPercentilesSqlite(
        adapter,
        'finops_events',
        'CASE WHEN COALESCE(input_tokens, 0) > 0 THEN input_tokens END',
        whereQ.sql,
        whereQ.params,
      ),
      queryGlobalPercentilesSqlite(
        adapter,
        'finops_events',
        'CASE WHEN COALESCE(estimated_usd, 0) > 0 THEN estimated_usd END',
        whereQ.sql,
        whereQ.params,
      ),
      queryGlobalPercentilesSqlite(
        adapter,
        'finops_events',
        'CASE WHEN COALESCE(tool_schema_est_tokens, 0) > 0 THEN tool_schema_est_tokens END',
        whereQ.sql,
        whereQ.params,
      ),
    ]);
    p50InputTokens = inP.p50;
    p95InputTokens = inP.p95;
    p95RequestUsd = usdP.p95;
    p95SchemaEstTokens = schemaP.p95;
  }

  // Downgrade transitions + savings
  const totalDgReqs = dgRows.reduce((acc, r) => acc + Math.round(toNum(r.req_count)), 0);
  let estimatedDowngradeSavingsUsd = 0;
  const downgradeTransitions: DowngradeTransitionRow[] = dgRows.map((r) => {
    const reqModel = resolveModelAlias(toStr(r.requested_model));
    const srvModel = resolveModelAlias(toStr(r.served_model));
    const reqCount = Math.round(toNum(r.req_count));
    const actualUsd = roundUsd(toNum(r.actual_usd));
    const reqPricing = catalogById.get(reqModel) ?? getDefaultModelPricing(reqModel);
    const srvPricing = catalogById.get(srvModel) ?? getDefaultModelPricing(srvModel);
    const savingsMicro = computeDowngradeSavingsMicroUsd({
      requestedModel: reqModel,
      servedModel: srvModel,
      inputTokens: Math.round(toNum(r.input_tokens)),
      cachedTokens: Math.round(toNum(r.cached_input_tokens)),
      outputTokens: Math.round(toNum(r.output_tokens)),
      thinkingTokens: Math.round(toNum(r.thinking_tokens)),
      catalogById,
    });
    const savingsUsd = roundUsd(microUsdToUsd(savingsMicro));
    estimatedDowngradeSavingsUsd += savingsUsd;
    return {
      requestedModel: reqModel,
      requestedDisplayName: reqPricing?.displayName ?? reqModel,
      servedModel: srvModel,
      servedDisplayName: srvPricing?.displayName ?? srvModel,
      requestCount: reqCount,
      sharePct: totalDgReqs > 0 ? roundPct((reqCount / totalDgReqs) * 100, 1) : 0,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      actualUsd,
      estimatedSavingsUsd: savingsUsd,
      triggeredScope: toNullStr(r.triggered_scope) as EnforcementScope | string | null,
    };
  });

  // Scope x Action breakdown
  const scopeActions: ScopeActionRow[] = saRows.map((r) => {
    const reqCount = Math.round(toNum(r.req_count));
    return {
      triggeredScope: toStr(r.triggered_scope, 'none'),
      budgetAction: toStr(r.budget_action, 'ALLOW') as BudgetDecision,
      requestCount: reqCount,
      sharePct: totalRequests > 0 ? roundPct((reqCount / totalRequests) * 100, 1) : 0,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      totalUsd: roundUsd(toNum(r.total_usd)),
    };
  });

  // Total long-context surcharge across all models
  const longContextSurchargeUsd = roundUsd(
    lcModelRows.reduce(
      (acc, r) =>
        acc +
        estimateLongContextSurchargeUsd(
          toStr(r.served_model),
          toNum(r.over_100k_usd),
          toNum(r.over_200k_usd),
          toNum(r.over_272k_usd),
          catalogById,
        ),
      0,
    ),
  );

  // Per-offender top model & exact surcharge (bounded <=25 users)
  const offenderIds = offenderRows.map((r) => toStr(r.user_id)).filter(Boolean);
  const offenderTopModel = new Map<string, string>();
  const offenderSurcharge = new Map<string, number>();
  if (offenderIds.length > 0) {
    const offModelQ = buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam);
      const inList = offenderIds.map((id) => addParam(id)).join(', ');
      return `
        SELECT user_id, served_model,
               COALESCE(SUM(estimated_usd), 0) AS over_100k_usd,
               COALESCE(SUM(CASE WHEN COALESCE(input_tokens, 0) > 200000 THEN estimated_usd ELSE 0 END), 0) AS over_200k_usd,
               COALESCE(SUM(CASE WHEN COALESCE(input_tokens, 0) > 272000 THEN estimated_usd ELSE 0 END), 0) AS over_272k_usd,
               COUNT(*) AS cnt
        FROM finops_events
        WHERE ${where}
          AND COALESCE(input_tokens, 0) > 100000
          AND user_id IN (${inList})
        GROUP BY user_id, served_model
        ORDER BY user_id ASC, over_100k_usd DESC, cnt DESC
      `;
    });
    const omRows = await adapter.query(offModelQ.sql, offModelQ.params);
    for (const r of omRows) {
      const uid = toStr(r.user_id);
      const model = toStr(r.served_model);
      if (!offenderTopModel.has(uid)) {
        offenderTopModel.set(uid, resolveModelAlias(model));
      }
      const delta = estimateLongContextSurchargeUsd(
        model,
        toNum(r.over_100k_usd),
        toNum(r.over_200k_usd),
        toNum(r.over_272k_usd),
        catalogById,
      );
      offenderSurcharge.set(uid, (offenderSurcharge.get(uid) ?? 0) + delta);
    }
  }

  const longContextOffenders: LongContextOffenderRow[] = offenderRows.map((r) => {
    const uid = toStr(r.user_id);
    const buId = toStr(r.bu_id);
    const teamId = toStr(r.team_id);
    const email = toStr(r.user_email);
    return {
      userId: uid,
      userEmail: email,
      displayName: toNullStr(r.display_name) ?? email,
      buId,
      buName: buNameById.get(buId) ?? buId,
      teamId,
      teamName: teamNameById.get(teamId) ?? teamId,
      longContextRequests: Math.round(toNum(r.long_ctx_reqs)),
      over200kRequests: Math.round(toNum(r.over_200k_reqs)),
      over272kRequests: Math.round(toNum(r.over_272k_reqs)),
      maxInputTokens: Math.round(toNum(r.max_input_tokens)),
      avgInputTokens: Math.round(toNum(r.avg_input_tokens)),
      totalUsd: roundUsd(toNum(r.total_usd)),
      estimatedSurchargeUsd: roundUsd(offenderSurcharge.get(uid) ?? 0),
      topModel: offenderTopModel.get(uid) ?? resolveModelAlias(toStr(r.fallback_model)),
      sampleTraceId: toNullStr(r.sample_trace_id),
    };
  });

  // Historical threshold backtest (when candidate thresholds are supplied)
  let thresholdBacktest: ThresholdBacktestResult | null = null;
  const hasBacktest =
    backtestThresholds &&
    (backtestThresholds.dailyCapUsd != null ||
      backtestThresholds.monthlyCapUsd != null ||
      backtestThresholds.maxInputTokens != null ||
      backtestThresholds.maxCostPerRequestUsd != null ||
      backtestThresholds.alertPct != null ||
      backtestThresholds.downgradePct != null ||
      backtestThresholds.hardStopPct != null);

  if (hasBacktest && backtestThresholds) {
    thresholdBacktest = await runGovernanceThresholdBacktest(
      adapter,
      filter,
      backtestThresholds,
      timeZone,
    );
  }

  return {
    summary: {
      totalRequests,
      allowCount,
      downgradeCount,
      blockCount,
      errorCount,
      downgradeRatePct: totalRequests > 0 ? roundPct((downgradeCount / totalRequests) * 100, 2) : 0,
      blockRatePct: totalRequests > 0 ? roundPct((blockCount / totalRequests) * 100, 2) : 0,
      estimatedDowngradeSavingsUsd: roundUsd(estimatedDowngradeSavingsUsd),
      longContextRequests,
      longContextSurchargeUsd,
      requestEnvelope: {
        p50InputTokens: Math.round(p50InputTokens ?? 0),
        p95InputTokens: Math.round(p95InputTokens ?? 0),
        maxInputTokens: Math.round(toNum(sr?.max_input_tokens)),
        p95RequestUsd: roundUsd(p95RequestUsd ?? 0),
        maxRequestUsd: roundUsd(toNum(sr?.max_request_usd)),
        p95SchemaEstTokens: Math.round(p95SchemaEstTokens ?? 0),
        peakRpm: Math.round(toNum(peakRow?.peak_rpm)),
        peakTpm: Math.round(toNum(peakRow?.peak_tpm)),
      },
    },
    downgradeTransitions,
    scopeActions,
    errorCodePareto: errPareto,
    longContextOffenders,
    thresholdBacktest,
  };
}

async function runGovernanceThresholdBacktest(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  opts: GovernanceBacktestOptions,
  timeZone?: string,
): Promise<ThresholdBacktestResult> {
  const d = adapter.dialect;
  const dailyCap = opts.dailyCapUsd ?? null;
  const monthlyCap = opts.monthlyCapUsd ?? null;
  const maxInputTokens = opts.maxInputTokens ?? null;
  const maxCostPerReq = opts.maxCostPerRequestUsd ?? null;
  const alertPct = opts.alertPct ?? null;
  const downgradePct = opts.downgradePct ?? null;
  const hardStopPct = opts.hardStopPct ?? null;

  // Baseline totals
  const baseQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT COUNT(*) AS total_reqs,
             COUNT(DISTINCT NULLIF(user_id, '')) AS total_users
      FROM finops_events
      WHERE ${where}
    `;
  });
  const baseRows = await adapter.query(baseQ.sql, baseQ.params);
  const totalRequestsEvaluated = Math.round(toNum(baseRows[0]?.total_reqs));
  const totalUsersEvaluated = Math.round(toNum(baseRows[0]?.total_users));

  let impactedRequestsCount = 0;
  let impactedUsersCount = 0;
  let impactedSpendUsd = 0;
  let estimatedSavingsUsd = 0;
  let wouldDowngradeUsersCount = 0;
  let wouldBlockUsersCount = 0;

  // 1) Per-request caps (maxInputTokens / maxCostPerRequestUsd)
  if (maxInputTokens !== null || maxCostPerReq !== null) {
    const reqConds: string[] = [];
    const reqQ = buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam);
      if (maxInputTokens !== null) {
        reqConds.push(`COALESCE(input_tokens, 0) > ${addParam(maxInputTokens, 'int')}`);
      }
      if (maxCostPerReq !== null) {
        reqConds.push(`COALESCE(estimated_usd, 0) > ${addParam(maxCostPerReq, 'float')}`);
      }
      return `
        SELECT COUNT(*) AS req_cnt,
               COUNT(DISTINCT NULLIF(user_id, '')) AS user_cnt,
               COALESCE(SUM(estimated_usd), 0) AS spend_usd
        FROM finops_events
        WHERE ${where}
          AND (${reqConds.join(' OR ')})
      `;
    });
    const rr = (await adapter.query(reqQ.sql, reqQ.params))[0];
    impactedRequestsCount = Math.max(impactedRequestsCount, Math.round(toNum(rr?.req_cnt)));
    impactedUsersCount = Math.max(impactedUsersCount, Math.round(toNum(rr?.user_cnt)));
    impactedSpendUsd += toNum(rr?.spend_usd);
    estimatedSavingsUsd += toNum(rr?.spend_usd) * 0.7;
  }

  // 2) Daily cap simulation (GROUP BY user_id, local_day)
  if (dailyCap !== null && dailyCap >= 0) {
    const dailyQ = buildQuery(d, (addParam) => {
      const daySql = d.localDay('event_ts', timeZone, filter.sinceIso);
      const where = finopsWhereClauses(filter, addParam);
      const capParam1 = addParam(dailyCap, 'float');
      const capParam2 = addParam(dailyCap, 'float');
      return `
        WITH user_days AS (
          SELECT user_id,
                 ${daySql} AS day_key,
                 COUNT(*) AS req_cnt,
                 COALESCE(SUM(estimated_usd), 0) AS day_usd
          FROM finops_events
          WHERE ${where}
            AND NULLIF(user_id, '') IS NOT NULL
          GROUP BY 1, 2
          HAVING COALESCE(SUM(estimated_usd), 0) > ${capParam1}
        )
        SELECT COUNT(DISTINCT user_id) AS user_cnt,
               COALESCE(SUM(req_cnt), 0) AS req_cnt,
               COALESCE(SUM(day_usd), 0) AS spend_usd,
               COALESCE(SUM(day_usd - ${capParam2}), 0) AS excess_usd
        FROM user_days
      `;
    });
    const dr = (await adapter.query(dailyQ.sql, dailyQ.params))[0];
    const uCnt = Math.round(toNum(dr?.user_cnt));
    impactedUsersCount = Math.max(impactedUsersCount, uCnt);
    wouldBlockUsersCount = Math.max(wouldBlockUsersCount, uCnt);
    impactedRequestsCount = Math.max(impactedRequestsCount, Math.round(toNum(dr?.req_cnt)));
    impactedSpendUsd = Math.max(impactedSpendUsd, toNum(dr?.spend_usd));
    estimatedSavingsUsd = Math.max(estimatedSavingsUsd, toNum(dr?.excess_usd));
  }

  // 3) Monthly cap OR pct thresholds evaluated against per-user spend & policy limits
  if (monthlyCap !== null || alertPct !== null || downgradePct !== null || hardStopPct !== null) {
    const monthlyQ = buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam, 'f');
      const nowIso = addParam(new Date().toISOString(), 'timestamp');
      const effLimitExpr =
        monthlyCap !== null
          ? addParam(monthlyCap, 'float')
          : `COALESCE(bp.monthly_usd_limit, 100.0) + CASE WHEN bp.temp_topup_expires_at IS NOT NULL AND bp.temp_topup_expires_at > ${nowIso} THEN COALESCE(bp.temp_topup_usd, 0) ELSE 0 END`;
      const alertFactor = (alertPct ?? downgradePct ?? 90) / 100;
      const dgFactor = (downgradePct ?? 90) / 100;
      const hsFactor = (hardStopPct ?? 100) / 100;
      const alP = addParam(alertFactor, 'float');
      const dgP = addParam(dgFactor, 'float');
      const hsP1 = addParam(hsFactor, 'float');
      const hsP2 = addParam(hsFactor, 'float');
      return `
        WITH user_totals AS (
          SELECT f.user_id,
                 COUNT(*) AS req_cnt,
                 COALESCE(SUM(f.estimated_usd), 0) AS user_usd,
                 ${effLimitExpr} AS eff_limit,
                 MAX(CASE WHEN ${d.boolTrue('bp.monthly_uncapped')} THEN 1 ELSE 0 END) AS is_uncapped
          FROM finops_events f
          LEFT JOIN budget_policies bp
            ON bp.scope_type = 'user' AND bp.scope_id = f.user_id
          WHERE ${where}
            AND NULLIF(f.user_id, '') IS NOT NULL
          GROUP BY f.user_id, bp.monthly_usd_limit, bp.temp_topup_usd, bp.temp_topup_expires_at
        )
        SELECT
          SUM(CASE WHEN (${monthlyCap !== null ? '1 = 1' : 'is_uncapped = 0'}) AND eff_limit > 0 AND user_usd >= eff_limit * ${alP} THEN 1 ELSE 0 END) AS alert_users,
          SUM(CASE WHEN (${monthlyCap !== null ? '1 = 1' : 'is_uncapped = 0'}) AND eff_limit > 0 AND user_usd >= eff_limit * ${dgP} THEN 1 ELSE 0 END) AS dg_users,
          SUM(CASE WHEN (${monthlyCap !== null ? '1 = 1' : 'is_uncapped = 0'}) AND eff_limit > 0 AND user_usd >= eff_limit * ${hsP1} THEN 1 ELSE 0 END) AS block_users,
          COALESCE(SUM(CASE WHEN (${monthlyCap !== null ? '1 = 1' : 'is_uncapped = 0'}) AND eff_limit > 0 AND user_usd >= eff_limit * ${hsP2} THEN req_cnt ELSE 0 END), 0) AS req_cnt,
          COALESCE(SUM(CASE WHEN (${monthlyCap !== null ? '1 = 1' : 'is_uncapped = 0'}) AND eff_limit > 0 AND user_usd > eff_limit * ${addParam(hsFactor, 'float')} THEN user_usd ELSE 0 END), 0) AS spend_usd,
          COALESCE(SUM(CASE WHEN (${monthlyCap !== null ? '1 = 1' : 'is_uncapped = 0'}) AND eff_limit > 0 AND user_usd > eff_limit * ${addParam(hsFactor, 'float')} THEN user_usd - (eff_limit * ${addParam(hsFactor, 'float')}) ELSE 0 END), 0) AS excess_usd
        FROM user_totals
      `;
    });
    const mr = (await adapter.query(monthlyQ.sql, monthlyQ.params))[0];
    const alU = Math.round(toNum(mr?.alert_users));
    const dgU = Math.round(toNum(mr?.dg_users));
    const blU = Math.round(toNum(mr?.block_users));
    wouldDowngradeUsersCount = Math.max(wouldDowngradeUsersCount, dgU);
    wouldBlockUsersCount = Math.max(wouldBlockUsersCount, blU);
    impactedUsersCount = Math.max(impactedUsersCount, blU, dgU, alertPct !== null ? alU : 0);
    impactedRequestsCount = Math.max(impactedRequestsCount, Math.round(toNum(mr?.req_cnt)));
    impactedSpendUsd = Math.max(impactedSpendUsd, toNum(mr?.spend_usd));
    estimatedSavingsUsd = Math.max(estimatedSavingsUsd, toNum(mr?.excess_usd));
  }

  return {
    simulatedDailyCapUsd: dailyCap,
    simulatedMonthlyCapUsd: monthlyCap,
    simulatedMaxInputTokens: maxInputTokens,
    simulatedMaxCostPerRequestUsd: maxCostPerReq,
    totalRequestsEvaluated,
    totalUsersEvaluated,
    impactedRequestsCount,
    impactedRequestsPct:
      totalRequestsEvaluated > 0
        ? roundPct((impactedRequestsCount / totalRequestsEvaluated) * 100, 1)
        : 0,
    impactedUsersCount,
    impactedUsersPct:
      totalUsersEvaluated > 0
        ? roundPct((impactedUsersCount / totalUsersEvaluated) * 100, 1)
        : 0,
    impactedSpendUsd: roundUsd(impactedSpendUsd),
    estimatedSavingsUsd: roundUsd(estimatedSavingsUsd),
    wouldDowngradeUsersCount,
    wouldBlockUsersCount,
  };
}

// ---------------------------------------------------------------------------
// 4. Deep-Dive Reliability & SLO (Daily SLO, By Model, By Surface)
// ---------------------------------------------------------------------------

async function queryGroupedPercentilesSqlite(
  adapter: DeepDiveDbAdapter,
  groupSql: string,
  colSql: string,
  whereSql: string,
  params: ReadonlyArray<string | number>,
): Promise<Map<string, { p50: number | null; p95: number | null; p99: number | null }>> {
  const sql = `
    WITH vals AS (
      SELECT ${groupSql} AS grp,
             ${colSql} AS v,
             ROW_NUMBER() OVER (PARTITION BY ${groupSql} ORDER BY ${colSql}) AS rn,
             COUNT(*) OVER (PARTITION BY ${groupSql}) AS cnt
      FROM finops_events
      WHERE ${whereSql}
        AND ${colSql} IS NOT NULL
    )
    SELECT grp,
           MAX(CASE WHEN rn = (cnt * 50 + 99) / 100 THEN v END) AS p50,
           MAX(CASE WHEN rn = (cnt * 95 + 99) / 100 THEN v END) AS p95,
           MAX(CASE WHEN rn = (cnt * 99 + 99) / 100 THEN v END) AS p99
    FROM vals
    GROUP BY grp
  `;
  const rows = await adapter.query(sql, params);
  const out = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();
  for (const r of rows) {
    out.set(toStr(r.grp), {
      p50: toOptNum(r.p50),
      p95: toOptNum(r.p95),
      p99: toOptNum(r.p99),
    });
  }
  return out;
}

export async function runDeepDiveReliability(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  timeZone?: string,
  sloTargetPct = 99.5,
): Promise<DeepDiveReliabilityData> {
  const d = adapter.dialect;
  const latExpr = "CASE WHEN latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK' THEN latency_ms END";
  const ttftExpr = 'CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN ttft_ms END';
  const budgetMsExpr = 'CASE WHEN budget_check_ms IS NOT NULL AND budget_check_ms >= 0 THEN budget_check_ms END';
  const armorMsExpr = 'CASE WHEN model_armor_ms IS NOT NULL AND model_armor_ms >= 0 THEN model_armor_ms END';

  const summaryQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pctCols = d.percentile
      ? `,
        ${d.percentile(latExpr, 50)} AS p50_lat,
        ${d.percentile(latExpr, 95)} AS p95_lat,
        ${d.percentile(latExpr, 99)} AS p99_lat,
        ${d.percentile(ttftExpr, 50)} AS p50_ttft,
        ${d.percentile(ttftExpr, 95)} AS p95_ttft,
        ${d.percentile(budgetMsExpr, 95)} AS p95_budget_ms,
        ${d.percentile(armorMsExpr, 95)} AS p95_armor_ms`
      : '';
    return `
      SELECT
        COUNT(*) AS total_reqs,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300 THEN 1 ELSE 0 END) AS success_cnt,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 400 AND COALESCE(http_status, 200) < 500 THEN 1 ELSE 0 END) AS err_4xx,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 500 THEN 1 ELSE 0 END) AS err_5xx,
        AVG(${budgetMsExpr}) AS avg_budget_ms,
        AVG(${armorMsExpr}) AS avg_armor_ms
        ${pctCols}
      FROM finops_events
      WHERE ${where}
    `;
  });

  const daySql = d.localDay('event_ts', timeZone, filter.sinceIso);
  const dailyQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pctCols = d.percentile
      ? `,
        ${d.percentile(latExpr, 50)} AS p50_lat,
        ${d.percentile(latExpr, 95)} AS p95_lat,
        ${d.percentile(latExpr, 99)} AS p99_lat,
        ${d.percentile(ttftExpr, 50)} AS p50_ttft,
        ${d.percentile(ttftExpr, 95)} AS p95_ttft`
      : '';
    return `
      SELECT
        ${daySql} AS day_key,
        COUNT(*) AS total_reqs,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300 THEN 1 ELSE 0 END) AS success_cnt,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 400 AND COALESCE(http_status, 200) < 500 THEN 1 ELSE 0 END) AS err_4xx,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 500 THEN 1 ELSE 0 END) AS err_5xx,
        AVG(${budgetMsExpr}) AS avg_budget_ms,
        AVG(${armorMsExpr}) AS avg_armor_ms
        ${pctCols}
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
      ORDER BY 1 ASC
    `;
  });

  const byModelQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pctCols = d.percentile
      ? `,
        ${d.percentile(latExpr, 50)} AS p50_lat,
        ${d.percentile(latExpr, 95)} AS p95_lat,
        ${d.percentile(latExpr, 99)} AS p99_lat,
        ${d.percentile(ttftExpr, 50)} AS p50_ttft,
        ${d.percentile(ttftExpr, 95)} AS p95_ttft`
      : '';
    return `
      SELECT
        served_model,
        COUNT(*) AS req_cnt,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 200 AND COALESCE(http_status, 200) < 300 THEN 1 ELSE 0 END) AS success_cnt,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 400 AND COALESCE(http_status, 200) < 500 THEN 1 ELSE 0 END) AS err_4xx,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 500 THEN 1 ELSE 0 END) AS err_5xx,
        COALESCE(SUM(output_tokens + thinking_tokens), 0) AS gen_tokens,
        COALESCE(SUM(CASE WHEN latency_ms > 0 THEN latency_ms ELSE 0 END), 0) AS total_lat_ms,
        COALESCE(SUM(estimated_usd), 0) AS total_usd
        ${pctCols}
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
      ORDER BY req_cnt DESC
      LIMIT 50
    `;
  });

  const bySurfaceQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pctCols = d.percentile
      ? `,
        ${d.percentile(latExpr, 50)} AS p50_lat,
        ${d.percentile(latExpr, 95)} AS p95_lat,
        ${d.percentile(latExpr, 99)} AS p99_lat,
        ${d.percentile(ttftExpr, 50)} AS p50_ttft,
        ${d.percentile(ttftExpr, 95)} AS p95_ttft`
      : '';
    return `
      SELECT
        ${APP_KEY_SQL} AS surface_key,
        COUNT(*) AS req_cnt,
        COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 500 THEN 1 ELSE 0 END) AS err_5xx,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 400 THEN 1 ELSE 0 END) AS err_all,
        COALESCE(SUM(estimated_usd), 0) AS total_usd
        ${pctCols}
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
      ORDER BY req_cnt DESC
      LIMIT 30
    `;
  });

  const [sumRows, dailyRows, modelRows, surfaceRows, errorCodes, models] = await Promise.all([
    adapter.query(summaryQ.sql, summaryQ.params),
    adapter.query(dailyQ.sql, dailyQ.params),
    adapter.query(byModelQ.sql, byModelQ.params),
    adapter.query(bySurfaceQ.sql, bySurfaceQ.params),
    queryErrorCodePareto(adapter, filter),
    adapter.listModels(),
  ]);

  const catalogById = buildCatalogMap(models);
  const sr = sumRows[0];
  const totalRequests = Math.round(toNum(sr?.total_reqs));
  const successCount = Math.round(toNum(sr?.success_cnt));
  const error4xxCount = Math.round(toNum(sr?.err_4xx));
  const error5xxCount = Math.round(toNum(sr?.err_5xx));
  const availabilityPct =
    totalRequests > 0 ? roundTo(((totalRequests - error5xxCount) / totalRequests) * 100, 3) : 100;
  const errorRatePct =
    totalRequests > 0 ? roundTo(((error4xxCount + error5xxCount) / totalRequests) * 100, 3) : 0;
  const allowed5xxPct = Math.max(0.001, 100 - sloTargetPct);
  const actual5xxPct = 100 - availabilityPct;
  const errorBudgetRemainingPct = roundTo(
    Math.max(0, Math.min(100, ((allowed5xxPct - actual5xxPct) / allowed5xxPct) * 100)),
    1,
  );

  // SQLite percentile enrichment (PG already computed inline via PERCENTILE_DISC)
  let sumLat = { p50: toOptNum(sr?.p50_lat), p95: toOptNum(sr?.p95_lat), p99: toOptNum(sr?.p99_lat) };
  let sumTtft = { p50: toOptNum(sr?.p50_ttft), p95: toOptNum(sr?.p95_ttft) };
  let p95BudgetCheckMs = toOptNum(sr?.p95_budget_ms);
  let p95ModelArmorMs = toOptNum(sr?.p95_armor_ms);

  let dayLatMap = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();
  let dayTtftMap = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();
  let modelLatMap = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();
  let modelTtftMap = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();
  let surfLatMap = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();
  let surfTtftMap = new Map<string, { p50: number | null; p95: number | null; p99: number | null }>();

  if (!d.percentile && totalRequests > 0) {
    const latWQ = buildQuery(d, (addParam) => `${finopsWhereClauses(filter, addParam)} AND latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'`);
    const ttftWQ = buildQuery(d, (addParam) => `${finopsWhereClauses(filter, addParam)} AND ttft_ms IS NOT NULL AND ttft_ms >= 0`);
    const bgtWQ = buildQuery(d, (addParam) => `${finopsWhereClauses(filter, addParam)} AND budget_check_ms IS NOT NULL AND budget_check_ms >= 0`);
    const armWQ = buildQuery(d, (addParam) => `${finopsWhereClauses(filter, addParam)} AND model_armor_ms IS NOT NULL AND model_armor_ms >= 0`);

    const [gLat, gTtft, gBgt, gArm, dLat, dTtft, mLat, mTtft, sLat, sTtft] = await Promise.all([
      queryGlobalPercentilesSqlite(adapter, 'finops_events', 'latency_ms', latWQ.sql, latWQ.params),
      queryGlobalPercentilesSqlite(adapter, 'finops_events', 'ttft_ms', ttftWQ.sql, ttftWQ.params),
      queryGlobalPercentilesSqlite(adapter, 'finops_events', 'budget_check_ms', bgtWQ.sql, bgtWQ.params),
      queryGlobalPercentilesSqlite(adapter, 'finops_events', 'model_armor_ms', armWQ.sql, armWQ.params),
      queryGroupedPercentilesSqlite(adapter, daySql, 'latency_ms', latWQ.sql, latWQ.params),
      queryGroupedPercentilesSqlite(adapter, daySql, 'ttft_ms', ttftWQ.sql, ttftWQ.params),
      queryGroupedPercentilesSqlite(adapter, 'served_model', 'latency_ms', latWQ.sql, latWQ.params),
      queryGroupedPercentilesSqlite(adapter, 'served_model', 'ttft_ms', ttftWQ.sql, ttftWQ.params),
      queryGroupedPercentilesSqlite(adapter, APP_KEY_SQL, 'latency_ms', latWQ.sql, latWQ.params),
      queryGroupedPercentilesSqlite(adapter, APP_KEY_SQL, 'ttft_ms', ttftWQ.sql, ttftWQ.params),
    ]);
    sumLat = gLat;
    sumTtft = { p50: gTtft.p50, p95: gTtft.p95 };
    p95BudgetCheckMs = gBgt.p95;
    p95ModelArmorMs = gArm.p95;
    dayLatMap = dLat;
    dayTtftMap = dTtft;
    modelLatMap = mLat;
    modelTtftMap = mTtft;
    surfLatMap = sLat;
    surfTtftMap = sTtft;
  }

  const optRound = (v: number | null, dec = 0): number | null =>
    v === null ? null : dec === 0 ? Math.round(v) : roundTo(v, dec);

  const sloDaily: SloDailyPoint[] = dailyRows.map((r) => {
    const date = toStr(r.day_key);
    const reqs = Math.round(toNum(r.total_reqs));
    const ok = Math.round(toNum(r.success_cnt));
    const c4 = Math.round(toNum(r.err_4xx));
    const c5 = Math.round(toNum(r.err_5xx));
    const dLat = dayLatMap.get(date);
    const dTtft = dayTtftMap.get(date);
    return {
      date,
      totalRequests: reqs,
      successCount: ok,
      clientErrorCount: c4,
      serverErrorCount: c5,
      availabilityPct: reqs > 0 ? roundTo(((reqs - c5) / reqs) * 100, 3) : 100,
      errorRatePct: reqs > 0 ? roundTo(((c4 + c5) / reqs) * 100, 3) : 0,
      p50LatencyMs: optRound(toOptNum(r.p50_lat) ?? dLat?.p50 ?? null),
      p95LatencyMs: optRound(toOptNum(r.p95_lat) ?? dLat?.p95 ?? null),
      p99LatencyMs: optRound(toOptNum(r.p99_lat) ?? dLat?.p99 ?? null),
      p50TtftMs: optRound(toOptNum(r.p50_ttft) ?? dTtft?.p50 ?? null),
      p95TtftMs: optRound(toOptNum(r.p95_ttft) ?? dTtft?.p95 ?? null),
      avgBudgetCheckMs: optRound(toOptNum(r.avg_budget_ms), 1),
      avgModelArmorMs: optRound(toOptNum(r.avg_armor_ms), 1),
    };
  });

  const byModel: ModelReliabilityRow[] = modelRows.map((r) => {
    const rawModel = toStr(r.served_model);
    const resolved = resolveModelAlias(rawModel);
    const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
    const reqs = Math.round(toNum(r.req_cnt));
    const ok = Math.round(toNum(r.success_cnt));
    const c4 = Math.round(toNum(r.err_4xx));
    const c5 = Math.round(toNum(r.err_5xx));
    const genTokens = toNum(r.gen_tokens);
    const totalLatMs = toNum(r.total_lat_ms);
    const mLat = modelLatMap.get(rawModel);
    const mTtft = modelTtftMap.get(rawModel);
    return {
      modelId: resolved,
      displayName: entry?.displayName ?? resolved,
      provider: inferProvider(resolved, catalogById),
      requestCount: reqs,
      successCount: ok,
      error4xxCount: c4,
      error5xxCount: c5,
      availabilityPct: reqs > 0 ? roundTo(((reqs - c5) / reqs) * 100, 3) : 100,
      errorRatePct: reqs > 0 ? roundTo(((c4 + c5) / reqs) * 100, 3) : 0,
      p50LatencyMs: optRound(toOptNum(r.p50_lat) ?? mLat?.p50 ?? null),
      p95LatencyMs: optRound(toOptNum(r.p95_lat) ?? mLat?.p95 ?? null),
      p99LatencyMs: optRound(toOptNum(r.p99_lat) ?? mLat?.p99 ?? null),
      p50TtftMs: optRound(toOptNum(r.p50_ttft) ?? mTtft?.p50 ?? null),
      p95TtftMs: optRound(toOptNum(r.p95_ttft) ?? mTtft?.p95 ?? null),
      avgTokensPerSec: totalLatMs > 0 ? roundTo(genTokens / (totalLatMs / 1000), 1) : null,
      totalUsd: roundUsd(toNum(r.total_usd)),
    };
  });

  const bySurface: SurfaceReliabilityRow[] = surfaceRows.map((r) => {
    const rawKey = toStr(r.surface_key, 'antigravity');
    const reqs = Math.round(toNum(r.req_cnt));
    const c5 = Math.round(toNum(r.err_5xx));
    const cAll = Math.round(toNum(r.err_all));
    const sLat = surfLatMap.get(rawKey);
    const sTtft = surfTtftMap.get(rawKey);
    return {
      clientSurface: normalizeClientSurface(rawKey),
      requestCount: reqs,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      availabilityPct: reqs > 0 ? roundTo(((reqs - c5) / reqs) * 100, 3) : 100,
      errorRatePct: reqs > 0 ? roundTo((cAll / reqs) * 100, 3) : 0,
      p50LatencyMs: optRound(toOptNum(r.p50_lat) ?? sLat?.p50 ?? null),
      p95LatencyMs: optRound(toOptNum(r.p95_lat) ?? sLat?.p95 ?? null),
      p99LatencyMs: optRound(toOptNum(r.p99_lat) ?? sLat?.p99 ?? null),
      p50TtftMs: optRound(toOptNum(r.p50_ttft) ?? sTtft?.p50 ?? null),
      p95TtftMs: optRound(toOptNum(r.p95_ttft) ?? sTtft?.p95 ?? null),
      totalUsd: roundUsd(toNum(r.total_usd)),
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
      p50LatencyMs: optRound(sumLat.p50),
      p95LatencyMs: optRound(sumLat.p95),
      p99LatencyMs: optRound(sumLat.p99),
      p50TtftMs: optRound(sumTtft.p50),
      p95TtftMs: optRound(sumTtft.p95),
      avgBudgetCheckMs: optRound(toOptNum(sr?.avg_budget_ms), 1),
      p95BudgetCheckMs: optRound(p95BudgetCheckMs, 1),
      avgModelArmorMs: optRound(toOptNum(sr?.avg_armor_ms), 1),
      p95ModelArmorMs: optRound(p95ModelArmorMs, 1),
    },
    sloDaily,
    byModel,
    bySurface,
    errorCodes,
  };
}

// ---------------------------------------------------------------------------
// 5. Deep-Dive Cohort Retention, Stickiness (DAU/WAU/MAU) & Seat Breakeven
// ---------------------------------------------------------------------------

export async function runDeepDiveCohorts(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  seatPriceUsd = 30,
  options?: { granularity?: 'week' | 'month'; timeZone?: string },
): Promise<DeepDiveCohortsData> {
  const d = adapter.dialect;
  const granularity: 'week' | 'month' = options?.granularity ?? 'week';
  const timeZone = options?.timeZone;
  const seatPrice = seatPriceUsd > 0 ? seatPriceUsd : 30;
  const daySql = d.localDay('event_ts', timeZone, filter.sinceIso);
  const dayNumSql = d.epochDayFromDayKey(daySql);

  const periodIdxSql =
    granularity === 'month'
      ? `(CAST(substr(${daySql}, 1, 4) AS INTEGER) * 12 + CAST(substr(${daySql}, 6, 2) AS INTEGER))`
      : d.kind === 'postgres'
        ? `FLOOR((${dayNumSql} + 3) / 7.0)::int`
        : `CAST(((${dayNumSql}) + 3) / 7 AS INTEGER)`;

  // Query 1: Cohort retention matrix (pure SQL push-down)
  const cohortQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      WITH user_periods AS (
        SELECT user_id,
               ${periodIdxSql} AS period_idx,
               COALESCE(SUM(estimated_usd), 0) AS period_usd
        FROM finops_events
        WHERE ${where}
          AND NULLIF(TRIM(user_id), '') IS NOT NULL
        GROUP BY user_id, 2
      ),
      user_cohorts AS (
        SELECT user_id, MIN(period_idx) AS cohort_idx
        FROM user_periods
        GROUP BY user_id
      )
      SELECT uc.cohort_idx AS cohort_idx,
             (up.period_idx - uc.cohort_idx) AS period_offset,
             COUNT(DISTINCT up.user_id) AS active_users,
             COALESCE(SUM(up.period_usd), 0) AS spend_usd
      FROM user_periods up
      JOIN user_cohorts uc ON uc.user_id = up.user_id
      GROUP BY uc.cohort_idx, (up.period_idx - uc.cohort_idx)
      ORDER BY uc.cohort_idx ASC, period_offset ASC
    `;
  });

  // Query 2: Daily DAU / rolling 7d WAU / rolling 30d MAU stickiness (pure SQL push-down)
  const stickinessQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      WITH daily_users AS (
        SELECT DISTINCT
               ${daySql} AS day_key,
               ${dayNumSql} AS day_num,
               user_id
        FROM finops_events
        WHERE ${where}
          AND NULLIF(TRIM(user_id), '') IS NOT NULL
      ),
      days AS (
        SELECT DISTINCT day_key, day_num FROM daily_users
      )
      SELECT d.day_key,
             (SELECT COUNT(DISTINCT du.user_id) FROM daily_users du WHERE du.day_num = d.day_num) AS dau,
             (SELECT COUNT(DISTINCT du.user_id) FROM daily_users du WHERE du.day_num BETWEEN d.day_num - 6 AND d.day_num) AS wau,
             (SELECT COUNT(DISTINCT du.user_id) FROM daily_users du WHERE du.day_num BETWEEN d.day_num - 29 AND d.day_num) AS mau
      FROM days d
      ORDER BY d.day_key ASC
    `;
  });

  // Query 3: Seat breakeven histogram (pure SQL push-down, <=5 bins)
  const halfSeat = roundTo(seatPrice * 0.5, 2);
  const twoX = roundTo(seatPrice * 2, 2);
  const fiveX = roundTo(seatPrice * 5, 2);
  const breakevenQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const pHalf = addParam(halfSeat, 'float');
    const pSeat = addParam(seatPrice, 'float');
    const pTwo = addParam(twoX, 'float');
    const pFive = addParam(fiveX, 'float');
    return `
      WITH user_spend AS (
        SELECT user_id, COALESCE(SUM(estimated_usd), 0) AS spend_usd
        FROM finops_events
        WHERE ${where}
          AND NULLIF(TRIM(user_id), '') IS NOT NULL
        GROUP BY user_id
      )
      SELECT
        CASE
          WHEN spend_usd < ${pHalf} THEN 0
          WHEN spend_usd < ${pSeat} THEN 1
          WHEN spend_usd < ${pTwo} THEN 2
          WHEN spend_usd < ${pFive} THEN 3
          ELSE 4
        END AS bin_idx,
        COUNT(*) AS user_count,
        COALESCE(SUM(spend_usd), 0) AS total_spend_usd
      FROM user_spend
      GROUP BY 1
      ORDER BY 1 ASC
    `;
  });

  // Query 4: Provisioned users count within scope
  const provisionedQ = buildQuery(d, (addParam) => {
    const clauses = ["status = 'active'"];
    if (filter.orgId) clauses.push(`org_id = ${addParam(filter.orgId)}`);
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userId) clauses.push(`CAST(user_id AS TEXT) = ${addParam(filter.userId)}`);
    return `SELECT COUNT(*) AS cnt FROM users WHERE ${clauses.join(' AND ')}`;
  });

  const [cohortRows, stickRows, binRows, provRows] = await Promise.all([
    adapter.query(cohortQ.sql, cohortQ.params),
    adapter.query(stickinessQ.sql, stickinessQ.params),
    adapter.query(breakevenQ.sql, breakevenQ.params),
    adapter.query(provisionedQ.sql, provisionedQ.params),
  ]);

  // Assemble cohort rows
  const cohortMap = new Map<
    number,
    { maxOffset: number; byOffset: Map<number, number>; totalSpend: number }
  >();
  let globalMaxCohortIdx = -Infinity;
  for (const r of cohortRows) {
    const cIdx = Math.round(toNum(r.cohort_idx));
    const offset = Math.max(0, Math.round(toNum(r.period_offset)));
    const active = Math.round(toNum(r.active_users));
    const usd = toNum(r.spend_usd);
    globalMaxCohortIdx = Math.max(globalMaxCohortIdx, cIdx + offset);
    let entry = cohortMap.get(cIdx);
    if (!entry) {
      entry = { maxOffset: 0, byOffset: new Map(), totalSpend: 0 };
      cohortMap.set(cIdx, entry);
    }
    entry.maxOffset = Math.max(entry.maxOffset, offset);
    entry.byOffset.set(offset, active);
    entry.totalSpend += usd;
  }

  const cohorts: CohortRow[] = [...cohortMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([cIdx, data]) => {
      const info =
        granularity === 'month'
          ? formatMonthInfo(cIdx)
          : getIsoWeekInfo(cIdx * 7 - 3);
      const cohortSize = data.byOffset.get(0) ?? 0;
      const horizon = Math.min(12, Math.max(data.maxOffset, globalMaxCohortIdx - cIdx));
      const activeCounts: number[] = [];
      const retentionPct: number[] = [];
      for (let off = 0; off <= horizon; off += 1) {
        const cnt = data.byOffset.get(off) ?? 0;
        activeCounts.push(cnt);
        retentionPct.push(cohortSize > 0 ? roundPct((cnt / cohortSize) * 100, 1) : 0);
      }
      return {
        cohortKey: info.cohortKey,
        cohortLabel: info.cohortLabel,
        cohortSize,
        activeCounts,
        retentionPct,
        avgSpendUsd: cohortSize > 0 ? roundUsd(data.totalSpend / cohortSize) : 0,
        totalSpendUsd: roundUsd(data.totalSpend),
      };
    });

  // Assemble stickiness points
  const stickiness: StickinessPoint[] = stickRows.map((r) => {
    const dau = Math.round(toNum(r.dau));
    const wau = Math.round(toNum(r.wau));
    const mau = Math.round(toNum(r.mau));
    return {
      date: toStr(r.day_key),
      dau,
      wau,
      mau,
      dauMauRatioPct: mau > 0 ? roundPct((dau / mau) * 100, 1) : 0,
      dauWauRatioPct: wau > 0 ? roundPct((dau / wau) * 100, 1) : 0,
    };
  });

  // Assemble seat breakeven bins
  const binSpecs: Array<{
    idx: number;
    id: string;
    label: string;
    minUsd: number;
    maxUsd: number | null;
    isBelowSeatPrice: boolean;
  }> = [
    { idx: 0, id: '0_half_seat', label: `$0 - $${halfSeat}`, minUsd: 0, maxUsd: halfSeat, isBelowSeatPrice: true },
    { idx: 1, id: 'half_to_seat', label: `$${halfSeat} - $${seatPrice}`, minUsd: halfSeat, maxUsd: seatPrice, isBelowSeatPrice: true },
    { idx: 2, id: 'seat_to_2x', label: `$${seatPrice} - $${twoX}`, minUsd: seatPrice, maxUsd: twoX, isBelowSeatPrice: false },
    { idx: 3, id: '2x_to_5x', label: `$${twoX} - $${fiveX}`, minUsd: twoX, maxUsd: fiveX, isBelowSeatPrice: false },
    { idx: 4, id: 'gt_5x', label: `> $${fiveX}`, minUsd: fiveX, maxUsd: null, isBelowSeatPrice: false },
  ];
  const rawBinMap = new Map(
    binRows.map((r) => [
      Math.round(toNum(r.bin_idx)),
      { userCount: Math.round(toNum(r.user_count)), totalSpendUsd: toNum(r.total_spend_usd) },
    ]),
  );
  const activeUsers = [...rawBinMap.values()].reduce((acc, b) => acc + b.userCount, 0);
  const totalPaygSpendUsd = [...rawBinMap.values()].reduce((acc, b) => acc + b.totalSpendUsd, 0);

  const seatBreakevenBins: SeatBreakevenBin[] = binSpecs.map((spec) => {
    const hit = rawBinMap.get(spec.idx) ?? { userCount: 0, totalSpendUsd: 0 };
    return {
      id: spec.id,
      label: spec.label,
      minUsd: spec.minUsd,
      maxUsd: spec.maxUsd,
      userCount: hit.userCount,
      userSharePct: activeUsers > 0 ? roundPct((hit.userCount / activeUsers) * 100, 1) : 0,
      totalSpendUsd: roundUsd(hit.totalSpendUsd),
      isBelowSeatPrice: spec.isBelowSeatPrice,
    };
  });

  const usersBelowSeatBreakeven = seatBreakevenBins
    .filter((b) => b.isBelowSeatPrice)
    .reduce((acc, b) => acc + b.userCount, 0);
  const usersAboveSeatBreakeven = Math.max(0, activeUsers - usersBelowSeatBreakeven);
  const provisionedUsers = Math.round(toNum(provRows[0]?.cnt));

  const avgDau =
    stickiness.length > 0
      ? roundTo(stickiness.reduce((a, p) => a + p.dau, 0) / stickiness.length, 1)
      : 0;
  const avgWau =
    stickiness.length > 0
      ? roundTo(stickiness.reduce((a, p) => a + p.wau, 0) / stickiness.length, 1)
      : 0;
  const mau = stickiness.reduce((m, p) => Math.max(m, p.mau), 0);
  const stickinessPct = mau > 0 ? roundPct((avgDau / mau) * 100, 1) : 0;

  // Median Period+1 retention across cohorts with at least 2 periods
  const p1Values = cohorts
    .filter((c) => c.retentionPct.length > 1)
    .map((c) => c.retentionPct[1])
    .sort((a, b) => a - b);
  const medianRetentionPeriod1Pct =
    p1Values.length === 0
      ? null
      : p1Values.length % 2 === 1
        ? p1Values[Math.floor(p1Values.length / 2)]
        : roundPct((p1Values[p1Values.length / 2 - 1] + p1Values[p1Values.length / 2]) / 2, 1);

  const paygVsSeatSavingsUsd = roundTo(activeUsers * seatPrice - totalPaygSpendUsd, 2);

  return {
    granularity,
    seatBenchmarkUsd: seatPrice,
    summary: {
      provisionedUsers,
      activeUsers,
      avgDau,
      avgWau,
      mau,
      stickinessPct,
      usersBelowSeatBreakeven,
      usersAboveSeatBreakeven,
      paygVsSeatSavingsUsd,
      medianRetentionPeriod1Pct,
    },
    cohorts,
    stickiness,
    seatBreakevenBins,
  };
}

// ---------------------------------------------------------------------------
// 6. Deep-Dive Budget Runway (Paginated BU / Team / User MTD Burn & Projection)
// ---------------------------------------------------------------------------

function makeDefaultPolicy(scopeType: ScopeType, scopeId: string): BudgetPolicy {
  return {
    policyId: `fallback-${scopeType}-${scopeId}`,
    scopeType,
    scopeId,
    monthlyUsdLimit: scopeType === 'user' ? 100 : scopeType === 'team' ? 2000 : 10000,
    monthlyUncapped: false,
    dailyUsdLimit: null,
    alertPct1: DEFAULT_BUDGET_THRESHOLDS.alertPct1,
    alertPct2: DEFAULT_BUDGET_THRESHOLDS.alertPct2,
    downgradePct: DEFAULT_BUDGET_THRESHOLDS.downgradePct,
    hardStopPct: DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    updatedBy: null,
    updatedAt: new Date(0).toISOString(),
  };
}

function computeRunwayRow(params: {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  parentId: string | null;
  parentName: string | null;
  costCenter: string | null;
  policy: BudgetPolicy;
  mtdSpendUsd: number;
  trailing7dSpendUsd: number;
  activeUsersCount: number;
  requestCount: number;
  daysElapsed: number;
  daysRemaining: number;
  todayKey: string;
  now: Date;
}): BudgetRunwayRow {
  const { policy, mtdSpendUsd, trailing7dSpendUsd, daysElapsed, daysRemaining, todayKey, now } =
    params;
  const monthlyUncapped = Boolean(policy.monthlyUncapped);
  const baseLimitUsd = policy.monthlyUsdLimit;
  const activeTopupUsd = computeActiveTopupUsd(policy, now);
  const effectiveLimitUsd = monthlyUncapped ? 0 : computeEffectiveLimitUsd(policy, now);
  const utilizationPct = monthlyUncapped ? 0 : computeUtilizationPct(mtdSpendUsd, effectiveLimitUsd);
  const status = computeBudgetStatus(utilizationPct, policy);
  const dailyBurnRateUsd = roundUsd(mtdSpendUsd / Math.max(1, daysElapsed));
  const trailing7dBurnRateUsd = roundUsd(
    trailing7dSpendUsd / Math.max(1, Math.min(7, daysElapsed)),
  );
  const pace = trailing7dBurnRateUsd > 0 ? trailing7dBurnRateUsd : dailyBurnRateUsd;
  const projectedEomUsd = roundUsd(mtdSpendUsd + pace * daysRemaining);
  const projectedOverrunUsd = monthlyUncapped
    ? 0
    : roundUsd(Math.max(0, projectedEomUsd - effectiveLimitUsd));
  const remainingUsd = monthlyUncapped ? null : roundUsd(Math.max(0, effectiveLimitUsd - mtdSpendUsd));

  let daysToDowngrade: number | null = null;
  let daysToHardStop: number | null = null;
  let projectedDowngradeDate: string | null = null;
  let projectedHardStopDate: string | null = null;

  if (!monthlyUncapped && effectiveLimitUsd > 0 && pace > 0) {
    const dgTarget = effectiveLimitUsd * (policy.downgradePct / 100);
    const hsTarget = effectiveLimitUsd * (policy.hardStopPct / 100);
    if (mtdSpendUsd >= dgTarget) {
      daysToDowngrade = 0;
      projectedDowngradeDate = todayKey;
    } else {
      const dToDg = (dgTarget - mtdSpendUsd) / pace;
      daysToDowngrade = roundTo(dToDg, 1);
      if (dToDg <= daysRemaining) {
        projectedDowngradeDate = addDaysToDateKey(todayKey, Math.ceil(dToDg));
      }
    }
    if (mtdSpendUsd >= hsTarget) {
      daysToHardStop = 0;
      projectedHardStopDate = todayKey;
    } else {
      const dToHs = (hsTarget - mtdSpendUsd) / pace;
      daysToHardStop = roundTo(dToHs, 1);
      if (dToHs <= daysRemaining) {
        projectedHardStopDate = addDaysToDateKey(todayKey, Math.ceil(dToHs));
      }
    }
  }

  let risk: BudgetRunwayRisk;
  if (monthlyUncapped) {
    risk = 'uncapped';
  } else if (utilizationPct >= policy.hardStopPct || (effectiveLimitUsd <= 0 && mtdSpendUsd > 0)) {
    risk = 'exhausted';
  } else if (
    utilizationPct >= policy.downgradePct ||
    (daysToHardStop !== null && daysToHardStop <= 3) ||
    (effectiveLimitUsd > 0 && projectedEomUsd > effectiveLimitUsd * 1.15)
  ) {
    risk = 'critical';
  } else if (
    utilizationPct >= policy.alertPct1 ||
    (effectiveLimitUsd > 0 && projectedEomUsd > effectiveLimitUsd)
  ) {
    risk = 'warning';
  } else {
    risk = 'healthy';
  }

  return {
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    scopeName: params.scopeName,
    parentId: params.parentId,
    parentName: params.parentName,
    costCenter: params.costCenter,
    mtdSpendUsd: roundUsd(mtdSpendUsd),
    baseLimitUsd: roundUsd(baseLimitUsd),
    activeTopupUsd: roundUsd(activeTopupUsd),
    effectiveLimitUsd: roundUsd(effectiveLimitUsd),
    monthlyUncapped,
    utilizationPct: roundPct(utilizationPct, 1),
    downgradePct: policy.downgradePct,
    hardStopPct: policy.hardStopPct,
    enforcementMode: (policy.enforcementMode ?? 'enforce') as BudgetEnforcementMode,
    status,
    risk,
    dailyBurnRateUsd,
    trailing7dBurnRateUsd,
    remainingUsd,
    projectedEomUsd,
    projectedOverrunUsd,
    daysToDowngrade,
    daysToHardStop,
    projectedDowngradeDate,
    projectedHardStopDate,
    activeUsersCount: params.activeUsersCount,
    requestCount: params.requestCount,
  };
}

export async function runDeepDiveRunway(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter & DeepDiveRunwayOptions,
): Promise<DeepDiveRunwayData> {
  const d = adapter.dialect;
  const now = new Date();
  const targetScopeType: ScopeType = filter.targetScopeType ?? 'team';
  const todayKey = filter.todayKey ?? formatIsoDateUtc(now.getTime());
  const billingMonth = filter.billingMonth ?? todayKey.slice(0, 7);
  const billingCycleStartDay = filter.billingCycleStartDay ?? 1;
  const bounds = getBillingMonthBounds(billingMonth, billingCycleStartDay);
  const daysInMonth = bounds.days;
  const elapsedRaw =
    Math.floor((Date.parse(`${todayKey}T00:00:00Z`) - Date.parse(`${bounds.startDate}T00:00:00Z`)) / 86_400_000) +
    1;
  const daysElapsed = Math.max(1, Math.min(daysInMonth, Number.isFinite(elapsedRaw) ? elapsedRaw : 1));
  const daysRemaining = Math.max(0, daysInMonth - daysElapsed);
  const trailing7dSinceIso =
    filter.trailing7dSinceIso ??
    new Date(Math.max(Date.parse(filter.sinceIso), now.getTime() - 7 * 86_400_000)).toISOString();
  const { page, pageSize, offset } = clampPagination(filter);
  const searchNeedle = filter.search?.trim().toLowerCase() || null;

  // User-level runway: fully SQL-joined and SQL-paginated so 10k+ users never load into JS!
  if (targetScopeType === 'user') {
    const nowIso = now.toISOString();
    const userClauses = (addParam: AddParam): string => {
      const c = ["u.status = 'active'"];
      if (filter.orgId) c.push(`u.org_id = ${addParam(filter.orgId)}`);
      if (filter.buId) c.push(`u.bu_id = ${addParam(filter.buId)}`);
      if (filter.teamId) c.push(`u.team_id = ${addParam(filter.teamId)}`);
      if (filter.userId) c.push(`CAST(u.user_id AS TEXT) = ${addParam(filter.userId)}`);
      if (searchNeedle) {
        const like = `%${searchNeedle}%`;
        c.push(`(LOWER(u.email) LIKE ${addParam(like)} OR LOWER(COALESCE(u.display_name, '')) LIKE ${addParam(like)})`);
      }
      return c.join(' AND ');
    };

    const userRunwayCte = (addParam: AddParam): string => {
      const fWhere = finopsWhereClauses(filter, addParam);
      const t7 = addParam(trailing7dSinceIso, 'timestamp');
      const nowP = addParam(nowIso, 'timestamp');
      const uWhere = userClauses(addParam);
      const dEl = Math.max(1, daysElapsed);
      const d7 = Math.max(1, Math.min(7, daysElapsed));
      const dRem = daysRemaining;
      return `
        WITH spend AS (
          SELECT user_id,
                 COALESCE(SUM(estimated_usd), 0) AS mtd_usd,
                 COALESCE(SUM(CASE WHEN event_ts >= ${t7} THEN estimated_usd ELSE 0 END), 0) AS t7_usd,
                 COUNT(*) AS req_cnt
          FROM finops_events
          WHERE ${fWhere}
            AND NULLIF(user_id, '') IS NOT NULL
          GROUP BY user_id
        ),
        scoped AS (
          SELECT
            CAST(u.user_id AS TEXT) AS scope_id,
            COALESCE(NULLIF(TRIM(u.display_name), ''), u.email) AS scope_name,
            u.email AS user_email,
            u.team_id AS parent_id,
            COALESCE(s.mtd_usd, 0) AS mtd_usd,
            COALESCE(s.t7_usd, 0) AS t7_usd,
            COALESCE(s.req_cnt, 0) AS req_cnt,
            COALESCE(bp.monthly_usd_limit, 100.0) AS base_limit,
            CASE WHEN bp.temp_topup_expires_at IS NOT NULL AND bp.temp_topup_expires_at > ${nowP}
                 THEN COALESCE(bp.temp_topup_usd, 0) ELSE 0 END AS active_topup,
            CASE WHEN ${d.boolTrue('bp.monthly_uncapped')} THEN 1 ELSE 0 END AS is_uncapped,
            COALESCE(bp.alert_pct_1, 70) AS alert_pct_1,
            COALESCE(bp.downgrade_pct, 90) AS downgrade_pct,
            COALESCE(bp.hard_stop_pct, 100) AS hard_stop_pct
          FROM users u
          LEFT JOIN spend s ON s.user_id = CAST(u.user_id AS TEXT)
          LEFT JOIN budget_policies bp ON bp.scope_type = 'user' AND bp.scope_id = CAST(u.user_id AS TEXT)
          WHERE ${uWhere}
        ),
        enriched AS (
          SELECT *,
                 CASE WHEN is_uncapped = 1 THEN 0.0 ELSE base_limit + active_topup END AS eff_limit,
                 CASE WHEN is_uncapped = 1 THEN 0.0
                      WHEN (base_limit + active_topup) > 0 THEN (100.0 * mtd_usd) / (base_limit + active_topup)
                      WHEN mtd_usd > 0 THEN 100.0 ELSE 0.0 END AS util_pct,
                 CASE WHEN t7_usd > 0 THEN t7_usd / ${d7}.0 ELSE mtd_usd / ${dEl}.0 END AS pace_usd,
                 mtd_usd + (CASE WHEN t7_usd > 0 THEN t7_usd / ${d7}.0 ELSE mtd_usd / ${dEl}.0 END) * ${dRem}.0 AS proj_eom
          FROM scoped
        ),
        ranked AS (
          SELECT *,
                 CASE
                   WHEN is_uncapped = 1 THEN 999999.0
                   WHEN eff_limit <= 0 AND mtd_usd > 0 THEN 0.0
                   WHEN eff_limit <= 0 THEN 999999.0
                   WHEN mtd_usd >= eff_limit * (hard_stop_pct / 100.0) THEN 0.0
                   WHEN pace_usd > 0 THEN ((eff_limit * (hard_stop_pct / 100.0)) - mtd_usd) / pace_usd
                   ELSE 999999.0
                 END AS days_to_hs
          FROM enriched
        )
      `;
    };

    const userSortBy = filter.sortBy ?? 'daysToHardStop';
    const safeSortCol =
      userSortBy === 'mtdSpendUsd' || userSortBy === 'spend'
        ? 'mtd_usd DESC, util_pct DESC'
        : userSortBy === 'projectedOverrunUsd' || userSortBy === 'overrun'
          ? '(CASE WHEN is_uncapped = 1 THEN 0.0 WHEN proj_eom > eff_limit THEN proj_eom - eff_limit ELSE 0.0 END) DESC, util_pct DESC'
          : userSortBy === 'dailyBurnRateUsd' || userSortBy === 'burn'
            ? 't7_usd DESC, mtd_usd DESC'
            : userSortBy === 'utilizationPct'
              ? 'util_pct DESC, mtd_usd DESC'
              : 'days_to_hs ASC, util_pct DESC, mtd_usd DESC';

    const sumQ = buildQuery(d, (addParam) => `${userRunwayCte(addParam)}
      SELECT
        COUNT(*) AS total_scopes,
        SUM(CASE WHEN is_uncapped = 1 THEN 1 ELSE 0 END) AS uncapped_cnt,
        SUM(CASE WHEN is_uncapped = 0 AND (util_pct >= hard_stop_pct OR (eff_limit <= 0 AND mtd_usd > 0)) THEN 1 ELSE 0 END) AS exhausted_cnt,
        SUM(CASE WHEN is_uncapped = 0 AND NOT (util_pct >= hard_stop_pct OR (eff_limit <= 0 AND mtd_usd > 0)) AND (util_pct >= downgrade_pct OR days_to_hs <= 3 OR (eff_limit > 0 AND proj_eom > eff_limit * 1.15)) THEN 1 ELSE 0 END) AS critical_cnt,
        SUM(CASE WHEN is_uncapped = 0 AND NOT (util_pct >= hard_stop_pct OR (eff_limit <= 0 AND mtd_usd > 0)) AND NOT (util_pct >= downgrade_pct OR days_to_hs <= 3 OR (eff_limit > 0 AND proj_eom > eff_limit * 1.15)) AND (util_pct >= alert_pct_1 OR (eff_limit > 0 AND proj_eom > eff_limit)) THEN 1 ELSE 0 END) AS warning_cnt,
        COALESCE(SUM(mtd_usd), 0) AS total_mtd,
        COALESCE(SUM(eff_limit), 0) AS total_limit,
        COALESCE(SUM(proj_eom), 0) AS total_proj,
        COALESCE(SUM(CASE WHEN is_uncapped = 0 AND proj_eom > eff_limit THEN proj_eom - eff_limit ELSE 0 END), 0) AS total_overrun
      FROM ranked
    `);

    const pageQ = buildQuery(d, (addParam) => `${userRunwayCte(addParam)}
      SELECT scope_id, scope_name, parent_id, mtd_usd, t7_usd, req_cnt
      FROM ranked
      ORDER BY ${safeSortCol}, scope_name ASC
      LIMIT ${addParam(pageSize, 'int')} OFFSET ${addParam(offset, 'int')}
    `);

    const [sumRows, pageRows, teams, policies] = await Promise.all([
      adapter.query(sumQ.sql, sumQ.params),
      adapter.query(pageQ.sql, pageQ.params),
      adapter.listTeams(),
      adapter.listBudgetPolicies(),
    ]);

    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const policyByUser = new Map(
      policies.filter((p) => p.scopeType === 'user').map((p) => [p.scopeId, p]),
    );
    const sr = sumRows[0];
    const total = Math.round(toNum(sr?.total_scopes));
    const uncappedCount = Math.round(toNum(sr?.uncapped_cnt));
    const exhaustedCount = Math.round(toNum(sr?.exhausted_cnt));
    const criticalCount = Math.round(toNum(sr?.critical_cnt));
    const warningCount = Math.round(toNum(sr?.warning_cnt));
    const healthyCount = Math.max(
      0,
      total - uncappedCount - exhaustedCount - criticalCount - warningCount,
    );

    const items = pageRows.map((r) => {
      const uid = toStr(r.scope_id);
      const tid = toStr(r.parent_id);
      const policy = policyByUser.get(uid) ?? makeDefaultPolicy('user', uid);
      return computeRunwayRow({
        scopeType: 'user',
        scopeId: uid,
        scopeName: toStr(r.scope_name),
        parentId: tid || null,
        parentName: teamById.get(tid)?.name ?? null,
        costCenter: null,
        policy,
        mtdSpendUsd: toNum(r.mtd_usd),
        trailing7dSpendUsd: toNum(r.t7_usd),
        activeUsersCount: toNum(r.req_cnt) > 0 ? 1 : 0,
        requestCount: Math.round(toNum(r.req_cnt)),
        daysElapsed,
        daysRemaining,
        todayKey,
        now,
      });
    });

    return {
      billingMonth,
      daysElapsed,
      daysRemaining,
      daysInMonth,
      targetScopeType,
      summary: {
        totalScopes: total,
        exhaustedCount,
        criticalCount,
        warningCount,
        healthyCount,
        uncappedCount,
        totalMtdSpendUsd: roundUsd(toNum(sr?.total_mtd)),
        totalEffectiveLimitUsd: roundUsd(toNum(sr?.total_limit)),
        totalProjectedEomUsd: roundUsd(toNum(sr?.total_proj)),
        totalProjectedOverrunUsd: roundUsd(toNum(sr?.total_overrun)),
      },
      items,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  // Org / BU / Team runway: SQL GROUP BY scope_col (bounded to tens/hundreds of scopes)
  const scopeCol =
    targetScopeType === 'org' ? 'org_id' : targetScopeType === 'bu' ? 'bu_id' : 'team_id';
  const spendQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    const t7 = addParam(trailing7dSinceIso, 'timestamp');
    return `
      SELECT ${scopeCol} AS scope_id,
             COALESCE(SUM(estimated_usd), 0) AS mtd_usd,
             COALESCE(SUM(CASE WHEN event_ts >= ${t7} THEN estimated_usd ELSE 0 END), 0) AS t7_usd,
             COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
             COUNT(*) AS req_cnt
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
    `;
  });

  const [spendRows, orgs, bus, teams, policies] = await Promise.all([
    adapter.query(spendQ.sql, spendQ.params),
    adapter.listOrganizations(),
    adapter.listBusinessUnits(),
    adapter.listTeams(),
    adapter.listBudgetPolicies(),
  ]);

  const spendByScope = new Map(
    spendRows.map((r) => [
      toStr(r.scope_id),
      {
        mtdUsd: toNum(r.mtd_usd),
        t7Usd: toNum(r.t7_usd),
        activeUsers: Math.round(toNum(r.active_users)),
        reqCount: Math.round(toNum(r.req_cnt)),
      },
    ]),
  );
  const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
  const orgNameById = new Map(orgs.map((o) => [o.orgId, o.name]));
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));

  interface ScopeMeta {
    id: string;
    name: string;
    parentId: string | null;
    parentName: string | null;
    costCenter: string | null;
  }

  let scopes: ScopeMeta[] = [];
  if (targetScopeType === 'org') {
    scopes = orgs
      .filter((o) => !filter.orgId || o.orgId === filter.orgId)
      .map((o) => ({
        id: o.orgId,
        name: o.name,
        parentId: null,
        parentName: null,
        costCenter: o.costCenter,
      }));
  } else if (targetScopeType === 'bu') {
    const teamBuId = filter.teamId
      ? teams.find((t) => t.teamId === filter.teamId)?.buId ?? '__none__'
      : null;
    scopes = bus
      .filter(
        (b) =>
          (!filter.orgId || b.orgId === filter.orgId) &&
          (!filter.buId || b.buId === filter.buId) &&
          (!teamBuId || b.buId === teamBuId),
      )
      .map((b) => ({
        id: b.buId,
        name: b.name,
        parentId: b.orgId,
        parentName: orgNameById.get(b.orgId) ?? null,
        costCenter: b.costCenter,
      }));
  } else {
    scopes = teams
      .filter(
        (t) =>
          (!filter.orgId || t.orgId === filter.orgId) &&
          (!filter.buId || t.buId === filter.buId) &&
          (!filter.teamId || t.teamId === filter.teamId),
      )
      .map((t) => ({
        id: t.teamId,
        name: t.name,
        parentId: t.buId,
        parentName: buNameById.get(t.buId) ?? null,
        costCenter: null,
      }));
  }

  if (searchNeedle) {
    scopes = scopes.filter(
      (s) =>
        s.name.toLowerCase().includes(searchNeedle) ||
        s.id.toLowerCase().includes(searchNeedle) ||
        (s.costCenter?.toLowerCase().includes(searchNeedle) ?? false),
    );
  }

  const allRows: BudgetRunwayRow[] = scopes.map((s) => {
    const sp = spendByScope.get(s.id) ?? { mtdUsd: 0, t7Usd: 0, activeUsers: 0, reqCount: 0 };
    const policy =
      policyByKey.get(`${targetScopeType}:${s.id}`) ?? makeDefaultPolicy(targetScopeType, s.id);
    return computeRunwayRow({
      scopeType: targetScopeType,
      scopeId: s.id,
      scopeName: s.name,
      parentId: s.parentId,
      parentName: s.parentName,
      costCenter: s.costCenter,
      policy,
      mtdSpendUsd: sp.mtdUsd,
      trailing7dSpendUsd: sp.t7Usd,
      activeUsersCount: sp.activeUsers,
      requestCount: sp.reqCount,
      daysElapsed,
      daysRemaining,
      todayKey,
      now,
    });
  });

  const sortBy = filter.sortBy ?? 'daysToHardStop';
  allRows.sort((a, b) => {
    if (sortBy === 'mtdSpendUsd' || sortBy === 'spend') return b.mtdSpendUsd - a.mtdSpendUsd;
    if (sortBy === 'projectedOverrunUsd' || sortBy === 'overrun') {
      return b.projectedOverrunUsd - a.projectedOverrunUsd || b.utilizationPct - a.utilizationPct;
    }
    if (sortBy === 'dailyBurnRateUsd' || sortBy === 'burn') {
      return b.trailing7dBurnRateUsd - a.trailing7dBurnRateUsd || b.mtdSpendUsd - a.mtdSpendUsd;
    }
    if (sortBy === 'utilizationPct') {
      return b.utilizationPct - a.utilizationPct || b.mtdSpendUsd - a.mtdSpendUsd;
    }
    const da = a.daysToHardStop ?? Number.POSITIVE_INFINITY;
    const db = b.daysToHardStop ?? Number.POSITIVE_INFINITY;
    return da - db || b.utilizationPct - a.utilizationPct || b.mtdSpendUsd - a.mtdSpendUsd;
  });

  const summary: BudgetRunwayResponse['summary'] = {
    totalScopes: allRows.length,
    exhaustedCount: allRows.filter((r) => r.risk === 'exhausted').length,
    criticalCount: allRows.filter((r) => r.risk === 'critical').length,
    warningCount: allRows.filter((r) => r.risk === 'warning').length,
    healthyCount: allRows.filter((r) => r.risk === 'healthy').length,
    uncappedCount: allRows.filter((r) => r.risk === 'uncapped').length,
    totalMtdSpendUsd: roundUsd(allRows.reduce((s, r) => s + r.mtdSpendUsd, 0)),
    totalEffectiveLimitUsd: roundUsd(allRows.reduce((s, r) => s + r.effectiveLimitUsd, 0)),
    totalProjectedEomUsd: roundUsd(allRows.reduce((s, r) => s + r.projectedEomUsd, 0)),
    totalProjectedOverrunUsd: roundUsd(allRows.reduce((s, r) => s + r.projectedOverrunUsd, 0)),
  };

  return {
    billingMonth,
    daysElapsed,
    daysRemaining,
    daysInMonth,
    targetScopeType,
    summary,
    items: allRows.slice(offset, offset + pageSize),
    total: allRows.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(allRows.length / pageSize)),
  };
}

// ---------------------------------------------------------------------------
// 7. Deep-Dive Side-by-Side Scope Comparison
// ---------------------------------------------------------------------------

export async function runDeepDiveCompare(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  scopeType: ScopeType,
  scopeIds: readonly string[],
  months?: number,
  timeZone?: string,
): Promise<DeepDiveCompareData> {
  const uniqueIds = Array.from(new Set(scopeIds.map((id) => id.trim()).filter(Boolean))).slice(0, 10);
  if (uniqueIds.length === 0) {
    return { days: [], scorecards: [], series: [] };
  }

  const d = adapter.dialect;
  const effectiveSinceIso =
    filter.sinceIso ||
    new Date(Date.now() - Math.max(1, months ?? 1) * 30 * 86_400_000).toISOString();
  const effectiveFilter: DeepDiveFilter = { ...filter, sinceIso: effectiveSinceIso };
  const scopeCol =
    scopeType === 'org'
      ? 'org_id'
      : scopeType === 'bu'
        ? 'bu_id'
        : scopeType === 'team'
          ? 'team_id'
          : 'user_id';
  const userScopeCol =
    scopeType === 'user' ? 'CAST(user_id AS TEXT)' : scopeCol;

  const latExpr = "CASE WHEN latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK' THEN latency_ms END";

  // Query 1: Scorecard aggregates per scope
  const scoreQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(effectiveFilter, addParam);
    const inList = uniqueIds.map((id) => addParam(id)).join(', ');
    const p95Col = d.percentile ? `, ${d.percentile(latExpr, 95)} AS p95_lat` : '';
    return `
      SELECT
        ${scopeCol} AS scope_id,
        COALESCE(SUM(estimated_usd), 0) AS total_usd,
        COUNT(*) AS req_cnt,
        COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
        COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens,
        COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd,
        SUM(CASE WHEN ${d.boolTrue('was_downgraded')} OR budget_action = 'DOWNGRADE' THEN 1 ELSE 0 END) AS downgraded_cnt,
        SUM(CASE WHEN budget_action = 'BLOCK' THEN 1 ELSE 0 END) AS blocked_cnt,
        SUM(CASE WHEN COALESCE(http_status, 200) >= 400 THEN 1 ELSE 0 END) AS error_cnt
        ${p95Col}
      FROM finops_events
      WHERE ${where}
        AND ${scopeCol} IN (${inList})
      GROUP BY 1
    `;
  });

  // Query 2: Per-scope model breakdown for topModel, frontierSharePct & thinkingCostSharePct
  const modelQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(effectiveFilter, addParam);
    const inList = uniqueIds.map((id) => addParam(id)).join(', ');
    return `
      SELECT
        ${scopeCol} AS scope_id,
        served_model,
        COALESCE(SUM(estimated_usd), 0) AS usd,
        COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
        COUNT(*) AS req_cnt
      FROM finops_events
      WHERE ${where}
        AND ${scopeCol} IN (${inList})
      GROUP BY 1, 2
      ORDER BY 1 ASC, usd DESC, req_cnt DESC
    `;
  });

  // Query 3: Provisioned active user counts per scope
  const provQ = buildQuery(d, (addParam) => {
    const inList = uniqueIds.map((id) => addParam(id)).join(', ');
    return `
      SELECT ${userScopeCol} AS scope_id, COUNT(*) AS cnt
      FROM users
      WHERE status = 'active'
        AND ${userScopeCol} IN (${inList})
      GROUP BY 1
    `;
  });

  // Query 4: Aligned daily series per scope
  const daySql = d.localDay('event_ts', timeZone, effectiveSinceIso);
  const dailyQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(effectiveFilter, addParam);
    const inList = uniqueIds.map((id) => addParam(id)).join(', ');
    return `
      SELECT
        ${scopeCol} AS scope_id,
        ${daySql} AS day_key,
        COALESCE(SUM(estimated_usd), 0) AS spend_usd,
        COUNT(*) AS req_cnt,
        COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_tokens
      FROM finops_events
      WHERE ${where}
        AND ${scopeCol} IN (${inList})
      GROUP BY 1, 2
      ORDER BY 2 ASC
    `;
  });

  // Optional names for user scope
  const userNamesQ =
    scopeType === 'user'
      ? buildQuery(d, (addParam) => {
          const inList = uniqueIds.map((id) => addParam(id)).join(', ');
          return `SELECT CAST(user_id AS TEXT) AS uid, COALESCE(NULLIF(TRIM(display_name), ''), email) AS name FROM users WHERE CAST(user_id AS TEXT) IN (${inList})`;
        })
      : null;

  const [scoreRows, modelRows, provRows, dailyRows, userNameRows, orgs, bus, teams, policies, models] =
    await Promise.all([
      adapter.query(scoreQ.sql, scoreQ.params),
      adapter.query(modelQ.sql, modelQ.params),
      adapter.query(provQ.sql, provQ.params),
      adapter.query(dailyQ.sql, dailyQ.params),
      userNamesQ ? adapter.query(userNamesQ.sql, userNamesQ.params) : Promise.resolve([]),
      adapter.listOrganizations(),
      adapter.listBusinessUnits(),
      adapter.listTeams(),
      adapter.listBudgetPolicies(),
      adapter.listModels(),
    ]);

  // SQLite p95 latency per scope
  let p95ByScope = new Map<string, number>();
  if (!d.percentile && scoreRows.length > 0) {
    const latWQ = buildQuery(d, (addParam) => {
      const inList = uniqueIds.map((id) => addParam(id)).join(', ');
      return `${finopsWhereClauses(effectiveFilter, addParam)} AND ${scopeCol} IN (${inList}) AND latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'`;
    });
    const latMap = await queryGroupedPercentilesSqlite(adapter, scopeCol, 'latency_ms', latWQ.sql, latWQ.params);
    for (const [sid, pct] of latMap.entries()) {
      if (pct.p95 !== null) p95ByScope.set(sid, Math.round(pct.p95));
    }
  }

  const catalogById = buildCatalogMap(models);
  const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
  const scoreById = new Map(scoreRows.map((r) => [toStr(r.scope_id), r]));
  const provById = new Map(provRows.map((r) => [toStr(r.scope_id), Math.round(toNum(r.cnt))]));

  const metaById = new Map<string, { name: string; costCenter: string | null }>();
  if (scopeType === 'org') {
    for (const o of orgs) metaById.set(o.orgId, { name: o.name, costCenter: o.costCenter });
  } else if (scopeType === 'bu') {
    for (const b of bus) metaById.set(b.buId, { name: b.name, costCenter: b.costCenter });
  } else if (scopeType === 'team') {
    for (const t of teams) metaById.set(t.teamId, { name: t.name, costCenter: null });
  } else {
    for (const r of userNameRows) metaById.set(toStr(r.uid), { name: toStr(r.name), costCenter: null });
  }

  // Per-scope model intelligence
  const topModelByScope = new Map<string, string>();
  const frontierUsdByScope = new Map<string, number>();
  const thinkingUsdByScope = new Map<string, number>();
  for (const r of modelRows) {
    const sid = toStr(r.scope_id);
    const resolved = resolveModelAlias(toStr(r.served_model));
    const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
    const usd = toNum(r.usd);
    if (!topModelByScope.has(sid)) topModelByScope.set(sid, resolved);
    if (entry?.tier === 'frontier') {
      frontierUsdByScope.set(sid, (frontierUsdByScope.get(sid) ?? 0) + usd);
    }
    const thinkingTokens = toNum(r.thinking_tokens);
    if (thinkingTokens > 0) {
      const rate = entry?.thinkingOutputUsdPer1m || entry?.outputUsdPer1m || 0;
      thinkingUsdByScope.set(
        sid,
        (thinkingUsdByScope.get(sid) ?? 0) + (thinkingTokens / 1_000_000) * rate,
      );
    }
  }

  const now = new Date();
  const scorecards: CompareScopeScorecard[] = uniqueIds.map((scopeId) => {
    const r = scoreById.get(scopeId);
    const meta = metaById.get(scopeId) ?? { name: scopeId, costCenter: null };
    const policy = policyByKey.get(`${scopeType}:${scopeId}`);
    const monthlyUncapped = Boolean(policy?.monthlyUncapped);
    const effectiveLimitUsd = policy
      ? monthlyUncapped
        ? null
        : roundUsd(computeEffectiveLimitUsd(policy, now))
      : null;
    const totalUsd = roundUsd(toNum(r?.total_usd));
    const requestCount = Math.round(toNum(r?.req_cnt));
    const activeUsersCount = Math.round(toNum(r?.active_users));
    const provisionedUsersCount = provById.get(scopeId) ?? activeUsersCount;
    const inputTokens = Math.round(toNum(r?.input_tokens));
    const cachedTokens = Math.round(toNum(r?.cached_tokens));
    const totalTokens = Math.round(toNum(r?.total_tokens));
    const errorCount = Math.round(toNum(r?.error_cnt));
    const p95Raw = toOptNum(r?.p95_lat) ?? p95ByScope.get(scopeId) ?? null;

    return {
      scopeType,
      scopeId,
      scopeName: meta.name,
      costCenter: meta.costCenter,
      totalUsd,
      effectiveLimitUsd,
      monthlyUncapped,
      utilizationPct:
        effectiveLimitUsd !== null && effectiveLimitUsd > 0
          ? roundPct((totalUsd / effectiveLimitUsd) * 100, 1)
          : null,
      requestCount,
      activeUsersCount,
      provisionedUsersCount,
      adoptionRatePct:
        provisionedUsersCount > 0
          ? roundPct((activeUsersCount / provisionedUsersCount) * 100, 1)
          : 0,
      avgCostPerActiveUserUsd: activeUsersCount > 0 ? roundUsd(totalUsd / activeUsersCount) : 0,
      avgCostPerRequestUsd: requestCount > 0 ? roundUsd(totalUsd / requestCount) : 0,
      totalTokens,
      blendedUsdPer1mTokens: totalTokens > 0 ? roundTo((totalUsd / totalTokens) * 1_000_000, 4) : 0,
      cacheHitRatePct: inputTokens > 0 ? roundPct((cachedTokens / inputTokens) * 100, 1) : 0,
      cacheSavingsUsd: roundUsd(toNum(r?.cache_savings_usd)),
      thinkingCostSharePct:
        totalUsd > 0
          ? roundPct(Math.min(100, ((thinkingUsdByScope.get(scopeId) ?? 0) / totalUsd) * 100), 1)
          : 0,
      frontierSharePct:
        totalUsd > 0 ? roundPct(((frontierUsdByScope.get(scopeId) ?? 0) / totalUsd) * 100, 1) : 0,
      downgradedCount: Math.round(toNum(r?.downgraded_cnt)),
      blockedCount: Math.round(toNum(r?.blocked_cnt)),
      errorRatePct: requestCount > 0 ? roundPct((errorCount / requestCount) * 100, 2) : 0,
      p95LatencyMs: p95Raw !== null ? Math.round(p95Raw) : null,
      topModel: topModelByScope.get(scopeId) ?? null,
    };
  });

  // Align daily series across all scopes
  const observedDays = Array.from(new Set(dailyRows.map((r) => toStr(r.day_key)).filter(Boolean))).sort();
  const contiguous = buildContiguousDays(effectiveSinceIso, effectiveFilter.untilIso);
  const days = contiguous.length > 0 ? contiguous : observedDays;
  const dailyByScopeDay = new Map<
    string,
    { usd: number; reqs: number; activeUsers: number; inputTok: number; cachedTok: number }
  >();
  for (const r of dailyRows) {
    dailyByScopeDay.set(`${toStr(r.scope_id)}::${toStr(r.day_key)}`, {
      usd: roundUsd(toNum(r.spend_usd)),
      reqs: Math.round(toNum(r.req_cnt)),
      activeUsers: Math.round(toNum(r.active_users)),
      inputTok: Math.round(toNum(r.input_tokens)),
      cachedTok: Math.round(toNum(r.cached_tokens)),
    });
  }

  const series: CompareScopeSeries[] = uniqueIds.map((scopeId) => {
    const meta = metaById.get(scopeId) ?? { name: scopeId, costCenter: null };
    const dailyUsd: number[] = [];
    const dailyRequests: number[] = [];
    const dailyActiveUsers: number[] = [];
    const dailyCacheHitPct: number[] = [];
    for (const day of days) {
      const cell = dailyByScopeDay.get(`${scopeId}::${day}`);
      dailyUsd.push(cell?.usd ?? 0);
      dailyRequests.push(cell?.reqs ?? 0);
      dailyActiveUsers.push(cell?.activeUsers ?? 0);
      dailyCacheHitPct.push(
        cell && cell.inputTok > 0 ? roundPct((cell.cachedTok / cell.inputTok) * 100, 1) : 0,
      );
    }
    return {
      scopeType,
      scopeId,
      scopeName: meta.name,
      dailyUsd,
      dailyRequests,
      dailyActiveUsers,
      dailyCacheHitPct,
    };
  });

  return { days, scorecards, series };
}

// ---------------------------------------------------------------------------
// 8. Tool & Agent Deep-Dive Diagnostics (100% SQL Push-Down, Zero 20k Truncation)
// ---------------------------------------------------------------------------

export async function runToolDeepDiveDiagnostics(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
): Promise<ToolDeepDiveDiagnosticsData> {
  const d = adapter.dialect;
  const dedupKeyExpr = `org_id || ':' || user_id || ':' || ${d.stripThoughtSuffix("COALESCE(NULLIF(tool_call_id, ''), event_id)")}`;

  const unifiedCte = (addParam: AddParam): string => {
    const where = toolWhereClauses(filter, addParam);
    return `
      WITH unified AS (
        SELECT
          ${dedupKeyExpr} AS dedup_key,
          MIN(event_ts) AS event_ts,
          MAX(org_id) AS org_id,
          MAX(bu_id) AS bu_id,
          MAX(team_id) AS team_id,
          MAX(user_id) AS user_id,
          MAX(user_email) AS user_email,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(tool_name, '') END), MAX(tool_name)) AS tool_name,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(tool_category, '') END), MAX(tool_category)) AS tool_category,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(mcp_server, '') END), MAX(mcp_server)) AS mcp_server,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(event_kind, '') END), MAX(event_kind)) AS event_kind,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(status, '') END), MAX(status)) AS status,
          MAX(NULLIF(TRIM(COALESCE(error_code, '')), '')) AS error_code,
          MAX(duration_ms) AS duration_ms,
          MAX(arg_bytes) AS arg_bytes,
          MAX(result_bytes) AS result_bytes,
          MAX(result_est_tokens) AS result_est_tokens,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' AND declared_tool_count > 0 THEN declared_tool_count END), MAX(declared_tool_count)) AS declared_tool_count,
          MAX(tool_schema_est_tokens) AS tool_schema_est_tokens,
          MAX(attributed_usd) AS attributed_usd,
          MAX(NULLIF(TRIM(COALESCE(served_model, '')), '')) AS served_model,
          COALESCE(MAX(NULLIF(TRIM(client_surface), '')), 'antigravity') AS client_surface,
          MAX(NULLIF(TRIM(COALESCE(client_version, '')), '')) AS client_version,
          MAX(NULLIF(TRIM(COALESCE(conversation_id, '')), '')) AS conversation_id,
          MAX(generator_invocations) AS generator_invocations,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(TRIM(COALESCE(programming_language, '')), '') END), MAX(NULLIF(TRIM(COALESCE(programming_language, '')), ''))) AS programming_language,
          COALESCE(MAX(CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(TRIM(COALESCE(termination_reason, '')), '') END), MAX(NULLIF(TRIM(COALESCE(termination_reason, '')), ''))) AS termination_reason
        FROM tool_usage_events
        WHERE ${where}
        GROUP BY 1
      )
    `;
  };

  // 1) Coverage totals + bySurface
  const covTotalQ = buildQuery(d, (addParam) => {
    const where = toolWhereClauses(filter, addParam);
    return `
      SELECT
        COUNT(DISTINCT NULLIF(user_id, '')) AS total_users,
        COUNT(DISTINCT CASE WHEN telemetry_source = 'gateway_wire' THEN NULLIF(user_id, '') END) AS wire_users,
        COUNT(DISTINCT CASE WHEN telemetry_source = 'client_otlp' THEN NULLIF(user_id, '') END) AS otlp_users,
        SUM(CASE WHEN telemetry_source = 'gateway_wire' THEN 1 ELSE 0 END) AS wire_events,
        SUM(CASE WHEN telemetry_source = 'client_otlp' THEN 1 ELSE 0 END) AS otlp_events,
        COUNT(*) AS raw_events,
        COUNT(DISTINCT ${dedupKeyExpr}) AS unified_events
      FROM tool_usage_events
      WHERE ${where}
    `;
  });

  const covSurfaceQ = buildQuery(d, (addParam) => {
    const where = toolWhereClauses(filter, addParam);
    return `
      SELECT
        ${APP_KEY_SQL} AS surface_key,
        COALESCE(NULLIF(TRIM(client_version), ''), 'unknown') AS client_version,
        SUM(CASE WHEN telemetry_source = 'gateway_wire' THEN 1 ELSE 0 END) AS wire_events,
        SUM(CASE WHEN telemetry_source = 'client_otlp' THEN 1 ELSE 0 END) AS otlp_events,
        COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users
      FROM tool_usage_events
      WHERE ${where}
      GROUP BY 1, 2
      ORDER BY (SUM(CASE WHEN telemetry_source = 'gateway_wire' THEN 1 ELSE 0 END) + SUM(CASE WHEN telemetry_source = 'client_otlp' THEN 1 ELSE 0 END)) DESC
      LIMIT 40
    `;
  });

  // 2) MCP Quadrant
  const mcpQ = buildQuery(d, (addParam) => {
    const pctCols = d.percentile
      ? `, ${d.percentile('CASE WHEN duration_ms > 0 THEN duration_ms END', 50)} AS p50_ms,
           ${d.percentile('CASE WHEN duration_ms > 0 THEN duration_ms END', 95)} AS p95_ms`
      : `, AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS avg_ms`;
    return `${unifiedCte(addParam)}
      SELECT
        mcp_server,
        COUNT(*) AS invocations,
        COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
        COUNT(DISTINCT tool_name) AS distinct_tools,
        SUM(CASE WHEN status IN ('ERROR', 'DENIED') THEN 1 ELSE 0 END) AS error_cnt,
        COALESCE(AVG(COALESCE(result_est_tokens, 0)), 0) AS avg_result_tokens,
        COALESCE(SUM(COALESCE(result_est_tokens, 0)), 0) AS total_result_tokens,
        COALESCE(SUM(COALESCE(attributed_usd, 0)), 0) AS attributed_usd
        ${pctCols}
      FROM unified
      WHERE event_kind = 'tool_execution'
        AND NULLIF(TRIM(COALESCE(mcp_server, '')), '') IS NOT NULL
      GROUP BY mcp_server
      ORDER BY invocations DESC
      LIMIT 40
    `;
  });

  // SQLite exact p50/p95 for MCP servers
  const mcpPctSqliteQ = !d.percentile
    ? buildQuery(d, (addParam) => `${unifiedCte(addParam)},
        ranked AS (
          SELECT mcp_server, duration_ms AS ms,
                 ROW_NUMBER() OVER (PARTITION BY mcp_server ORDER BY duration_ms) AS rn,
                 COUNT(*) OVER (PARTITION BY mcp_server) AS cnt
          FROM unified
          WHERE event_kind = 'tool_execution'
            AND NULLIF(TRIM(COALESCE(mcp_server, '')), '') IS NOT NULL
            AND duration_ms > 0
        )
        SELECT mcp_server,
               MAX(CASE WHEN rn = (cnt * 50 + 99) / 100 THEN ms END) AS p50_ms,
               MAX(CASE WHEN rn = (cnt * 95 + 99) / 100 THEN ms END) AS p95_ms
        FROM ranked
        GROUP BY mcp_server
      `)
    : null;

  // 3) Tool error code Pareto
  const toolErrQ = buildQuery(d, (addParam) => `${unifiedCte(addParam)}
    SELECT
      COALESCE(error_code, status, 'UNKNOWN') AS err_code,
      tool_name,
      COALESCE(tool_category, 'other') AS tool_category,
      mcp_server,
      status,
      COUNT(*) AS cnt,
      COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
      MAX(event_ts) AS last_seen_at
    FROM unified
    WHERE status IN ('ERROR', 'DENIED', 'CANCELED')
       OR error_code IS NOT NULL
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY cnt DESC
    LIMIT 40
  `);

  // 4) Retry loops (>= 3 invocations of same tool in same conversation)
  const retryQ = buildQuery(d, (addParam) => `${unifiedCte(addParam)}
    SELECT
      u.conversation_id,
      u.user_id,
      MAX(u.user_email) AS user_email,
      MAX(usr.display_name) AS display_name,
      MAX(u.team_id) AS team_id,
      u.tool_name,
      u.mcp_server,
      COUNT(*) AS attempts,
      SUM(CASE WHEN u.status IN ('ERROR', 'DENIED') THEN 1 ELSE 0 END) AS error_cnt,
      MIN(u.event_ts) AS first_ts,
      MAX(u.event_ts) AS last_ts,
      COALESCE(SUM(COALESCE(u.attributed_usd, 0)), 0) AS attributed_usd,
      COALESCE(SUM(COALESCE(u.result_est_tokens, 0)), 0) AS result_est_tokens
    FROM unified u
    LEFT JOIN users usr ON CAST(usr.user_id AS TEXT) = u.user_id
    WHERE u.event_kind = 'tool_execution'
      AND u.conversation_id IS NOT NULL
    GROUP BY u.conversation_id, u.user_id, u.tool_name, u.mcp_server
    HAVING COUNT(*) >= 3
    ORDER BY COUNT(*) DESC, SUM(CASE WHEN u.status IN ('ERROR', 'DENIED') THEN 1 ELSE 0 END) DESC
    LIMIT 50
  `);

  // 5) Schema bloat across surfaces, models, and teams (from finops_events + tool_usage_events)
  const schemaFinopsQuery = (
    groupType: 'surface' | 'model' | 'team',
    groupExpr: string,
  ) =>
    buildQuery(d, (addParam) => {
      const where = finopsWhereClauses(filter, addParam);
      const p95Col = d.percentile
        ? `, ${d.percentile('tool_schema_est_tokens', 95)} AS p95_schema_tokens`
        : '';
      return `
        SELECT
          '${groupType}' AS group_type,
          ${groupExpr} AS group_key,
          COUNT(*) AS req_cnt,
          COALESCE(AVG(COALESCE(declared_tool_count, 0)), 0) AS avg_declared_tools,
          COALESCE(MAX(COALESCE(declared_tool_count, 0)), 0) AS max_declared_tools,
          COALESCE(AVG(COALESCE(tool_schema_est_tokens, 0)), 0) AS avg_schema_tokens,
          COALESCE(SUM(COALESCE(tool_schema_est_tokens, 0)), 0) AS total_schema_tokens
          ${p95Col}
        FROM finops_events
        WHERE ${where}
          AND (COALESCE(declared_tool_count, 0) > 0 OR COALESCE(tool_schema_est_tokens, 0) > 0)
        GROUP BY 2
        ORDER BY total_schema_tokens DESC, req_cnt DESC
        LIMIT 15
      `;
    });

  const schemaMcpQ = buildQuery(d, (addParam) => {
    const p95Col = d.percentile
      ? `, ${d.percentile('COALESCE(tool_schema_est_tokens, result_est_tokens)', 95)} AS p95_schema_tokens`
      : '';
    return `${unifiedCte(addParam)}
      SELECT
        'mcp_server' AS group_type,
        mcp_server AS group_key,
        COUNT(*) AS req_cnt,
        COALESCE(AVG(COALESCE(declared_tool_count, 0)), 0) AS avg_declared_tools,
        COALESCE(MAX(COALESCE(declared_tool_count, 0)), 0) AS max_declared_tools,
        COALESCE(AVG(COALESCE(tool_schema_est_tokens, result_est_tokens, 0)), 0) AS avg_schema_tokens,
        COALESCE(SUM(COALESCE(tool_schema_est_tokens, result_est_tokens, 0)), 0) AS total_schema_tokens
        ${p95Col}
      FROM unified
      WHERE mcp_server IS NOT NULL
        AND (COALESCE(tool_schema_est_tokens, 0) > 0 OR COALESCE(result_est_tokens, 0) > 0 OR COALESCE(arg_bytes, 0) > 0 OR COALESCE(result_bytes, 0) > 0)
      GROUP BY mcp_server
      ORDER BY total_schema_tokens DESC, req_cnt DESC
      LIMIT 15
    `;
  });

  // 6) Programming language usage
  const langQ = buildQuery(d, (addParam) => `${unifiedCte(addParam)}
    SELECT
      LOWER(programming_language) AS lang,
      COUNT(*) AS invocations,
      COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
      SUM(CASE WHEN status IN ('ERROR', 'DENIED') THEN 1 ELSE 0 END) AS error_cnt,
      COALESCE(SUM(COALESCE(attributed_usd, 0)), 0) AS attributed_usd,
      AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS avg_ms
    FROM unified
    WHERE programming_language IS NOT NULL
    GROUP BY 1
    ORDER BY invocations DESC
    LIMIT 30
  `);

  // 7) Agent turn termination reasons
  const termQ = buildQuery(d, (addParam) => `${unifiedCte(addParam)}
    SELECT
      termination_reason,
      COUNT(*) AS turn_cnt,
      COUNT(DISTINCT NULLIF(user_id, '')) AS unique_users,
      AVG(CASE WHEN generator_invocations > 0 THEN generator_invocations END) AS avg_gen,
      AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS avg_ms,
      COALESCE(SUM(COALESCE(attributed_usd, 0)), 0) AS attributed_usd
    FROM unified
    WHERE termination_reason IS NOT NULL
    GROUP BY 1
    ORDER BY turn_cnt DESC
    LIMIT 20
  `);

  // 8) Model x Tool Category matrix
  const matrixQ = buildQuery(d, (addParam) => `${unifiedCte(addParam)}
    SELECT
      served_model,
      COALESCE(tool_category, 'other') AS tool_category,
      COUNT(*) AS invocations,
      SUM(CASE WHEN status IN ('ERROR', 'DENIED') THEN 1 ELSE 0 END) AS error_cnt,
      AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS avg_ms,
      COALESCE(SUM(COALESCE(attributed_usd, 0)), 0) AS attributed_usd
    FROM unified
    WHERE event_kind = 'tool_execution'
      AND served_model IS NOT NULL
    GROUP BY 1, 2
    ORDER BY invocations DESC
    LIMIT 100
  `);

  const schemaSurfaceQ = schemaFinopsQuery('surface', APP_KEY_SQL);
  const schemaModelQ = schemaFinopsQuery('model', 'served_model');
  const schemaTeamQ = schemaFinopsQuery('team', 'team_id');

  const [
    covTotalRows,
    covSurfaceRows,
    mcpRows,
    mcpPctRows,
    toolErrRows,
    retryRows,
    schemaSurfRows,
    schemaModRows,
    schemaTeamRows,
    schemaMcpRows,
    langRows,
    termRows,
    matrixRows,
    teams,
    models,
  ] = await Promise.all([
    adapter.query(covTotalQ.sql, covTotalQ.params),
    adapter.query(covSurfaceQ.sql, covSurfaceQ.params),
    adapter.query(mcpQ.sql, mcpQ.params),
    mcpPctSqliteQ ? adapter.query(mcpPctSqliteQ.sql, mcpPctSqliteQ.params) : Promise.resolve([]),
    adapter.query(toolErrQ.sql, toolErrQ.params),
    adapter.query(retryQ.sql, retryQ.params),
    adapter.query(schemaSurfaceQ.sql, schemaSurfaceQ.params),
    adapter.query(schemaModelQ.sql, schemaModelQ.params),
    adapter.query(schemaTeamQ.sql, schemaTeamQ.params),
    adapter.query(schemaMcpQ.sql, schemaMcpQ.params),
    adapter.query(langQ.sql, langQ.params),
    adapter.query(termQ.sql, termQ.params),
    adapter.query(matrixQ.sql, matrixQ.params),
    adapter.listTeams(),
    adapter.listModels(),
  ]);

  const catalogById = buildCatalogMap(models);
  const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));

  // Coverage
  const ct = covTotalRows[0];
  const totalActiveToolUsers = Math.round(toNum(ct?.total_users));
  const gatewayWireUsers = Math.round(toNum(ct?.wire_users));
  const clientOtlpUsers = Math.round(toNum(ct?.otlp_users));
  const gatewayWireEvents = Math.round(toNum(ct?.wire_events));
  const clientOtlpEvents = Math.round(toNum(ct?.otlp_events));
  const rawEvents = Math.round(toNum(ct?.raw_events));
  const unifiedEvents = Math.round(toNum(ct?.unified_events));
  const deduplicatedEvents = Math.max(0, rawEvents - unifiedEvents);

  const coverage: ClientTelemetryCoverage = {
    totalActiveToolUsers,
    gatewayWireUsers,
    clientOtlpUsers,
    otlpUserCoveragePct:
      totalActiveToolUsers > 0 ? roundPct((clientOtlpUsers / totalActiveToolUsers) * 100, 1) : 0,
    gatewayWireEvents,
    clientOtlpEvents,
    deduplicatedEvents,
    coalesceOverlapPct:
      rawEvents > 0 ? roundPct((deduplicatedEvents / rawEvents) * 100, 1) : 0,
    bySurface: covSurfaceRows.map((r) => {
      const wire = Math.round(toNum(r.wire_events));
      const otlp = Math.round(toNum(r.otlp_events));
      const total = wire + otlp;
      return {
        clientSurface: normalizeClientSurface(toStr(r.surface_key, 'antigravity')),
        clientVersion: toStr(r.client_version, 'unknown'),
        gatewayWireEvents: wire,
        clientOtlpEvents: otlp,
        uniqueUsers: Math.round(toNum(r.unique_users)),
        otlpCoveragePct: total > 0 ? roundPct((otlp / total) * 100, 1) : 0,
      };
    }),
  };

  // MCP Quadrant
  const mcpPctMap = new Map(
    mcpPctRows.map((r) => [
      toStr(r.mcp_server),
      { p50: toOptNum(r.p50_ms), p95: toOptNum(r.p95_ms) },
    ]),
  );
  const invCounts = mcpRows.map((r) => Math.round(toNum(r.invocations))).sort((a, b) => a - b);
  const medianInv = invCounts.length > 0 ? invCounts[Math.floor(invCounts.length / 2)] : 0;

  const mcpQuadrant: McpQuadrantPoint[] = mcpRows.map((r) => {
    const server = toStr(r.mcp_server);
    const invocations = Math.round(toNum(r.invocations));
    const errorCount = Math.round(toNum(r.error_cnt));
    const errorRatePct = invocations > 0 ? roundPct((errorCount / invocations) * 100, 1) : 0;
    const pct = mcpPctMap.get(server);
    const p50 = toOptNum(r.p50_ms) ?? pct?.p50 ?? null;
    const p95 = toOptNum(r.p95_ms) ?? pct?.p95 ?? null;
    const isHighUsage = invocations >= Math.max(5, medianInv);
    const isProblematic = errorRatePct >= 5 || (p95 !== null && p95 >= 3000);
    const quadrant: McpQuadrantPoint['quadrant'] = isHighUsage
      ? isProblematic
        ? 'noisy_bottleneck'
        : 'high_value'
      : isProblematic
        ? 'watch_list'
        : 'niche_reliable';
    return {
      mcpServer: server,
      invocations,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      distinctTools: Math.round(toNum(r.distinct_tools)),
      errorCount,
      errorRatePct,
      p50DurationMs: p50 !== null ? Math.round(p50) : null,
      p95DurationMs: p95 !== null ? Math.round(p95) : null,
      avgResultEstTokens: Math.round(toNum(r.avg_result_tokens)),
      totalResultEstTokens: Math.round(toNum(r.total_result_tokens)),
      attributedUsd: roundUsd(toNum(r.attributed_usd)),
      quadrant,
    };
  });

  // Tool error code Pareto
  const totalToolErrs = toolErrRows.reduce((s, r) => s + Math.round(toNum(r.cnt)), 0);
  const toolErrorCodes: ToolErrorCodeRow[] = toolErrRows.map((r) => {
    const count = Math.round(toNum(r.cnt));
    return {
      errorCode: toStr(r.err_code, 'ERROR'),
      toolName: toStr(r.tool_name, 'unknown_tool'),
      toolCategory: normalizeToolCategory(toStr(r.tool_category)),
      mcpServer: toNullStr(r.mcp_server),
      status: toStr(r.status, 'ERROR') as ToolExecutionStatus,
      count,
      sharePct: totalToolErrs > 0 ? roundPct((count / totalToolErrs) * 100, 1) : 0,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      lastSeenAt: toNullIso(r.last_seen_at),
    };
  });

  // Retry loops
  const retryLoops: ToolRetryLoopRow[] = retryRows.map((r) => {
    const attempts = Math.round(toNum(r.attempts));
    const errorCount = Math.round(toNum(r.error_cnt));
    const teamId = toStr(r.team_id);
    const email = toStr(r.user_email);
    return {
      conversationId: toStr(r.conversation_id),
      userId: toStr(r.user_id),
      userEmail: email,
      displayName: toNullStr(r.display_name) ?? email,
      teamId,
      teamName: teamNameById.get(teamId) ?? teamId,
      toolName: toStr(r.tool_name, 'unknown_tool'),
      mcpServer: toNullStr(r.mcp_server),
      attempts,
      errorCount,
      errorRatePct: attempts > 0 ? roundPct((errorCount / attempts) * 100, 1) : 0,
      firstTs: toIso(r.first_ts),
      lastTs: toIso(r.last_ts),
      attributedUsd: roundUsd(toNum(r.attributed_usd)),
      resultEstTokens: Math.round(toNum(r.result_est_tokens)),
    };
  });

  // Schema bloat
  const enabledModels = models.filter((m) => m.enabled);
  const avgInputRate =
    enabledModels.length > 0
      ? enabledModels.reduce((s, m) => s + Math.max(0, m.inputUsdPer1m), 0) / enabledModels.length
      : computeCostBreakdown({ modelId: 'gemini-2.5-flash', inputTokens: 1_000_000, outputTokens: 0 }).inputCostUsd;

  const mapSchemaRow = (r: RawRow): ToolSchemaBloatRow => {
    const groupType = toStr(r.group_type) as ToolSchemaBloatRow['groupType'];
    const rawKey = toStr(r.group_key);
    let label = rawKey;
    let rateUsdPer1m = avgInputRate;
    if (groupType === 'surface') {
      label = normalizeClientSurface(rawKey || 'antigravity');
    } else if (groupType === 'model') {
      const resolved = resolveModelAlias(rawKey);
      const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
      label = entry?.displayName ?? resolved;
      if (entry?.inputUsdPer1m) rateUsdPer1m = entry.inputUsdPer1m;
    } else if (groupType === 'team') {
      label = teamNameById.get(rawKey) ?? rawKey;
    }
    const totalSchemaEstTokens = Math.round(toNum(r.total_schema_tokens));
    const p95 = toOptNum(r.p95_schema_tokens);
    return {
      groupKey: rawKey,
      label,
      groupType,
      requestCount: Math.round(toNum(r.req_cnt)),
      avgDeclaredTools: roundTo(toNum(r.avg_declared_tools), 1),
      maxDeclaredTools: Math.round(toNum(r.max_declared_tools)),
      avgSchemaEstTokens: Math.round(toNum(r.avg_schema_tokens)),
      p95SchemaEstTokens: p95 !== null ? Math.round(p95) : null,
      totalSchemaEstTokens,
      estimatedSchemaTaxUsd: roundUsd((totalSchemaEstTokens / 1_000_000) * rateUsdPer1m),
    };
  };

  const schemaBloat: ToolSchemaBloatRow[] = [
    ...schemaSurfRows.map(mapSchemaRow),
    ...schemaModRows.map(mapSchemaRow),
    ...schemaTeamRows.map(mapSchemaRow),
    ...schemaMcpRows.map(mapSchemaRow),
  ];

  // Language usage
  const totalLangInv = langRows.reduce((s, r) => s + Math.round(toNum(r.invocations)), 0);
  const languageUsage: LanguageUsageRow[] = langRows.map((r) => {
    const invocations = Math.round(toNum(r.invocations));
    const errorCount = Math.round(toNum(r.error_cnt));
    const avgMs = toOptNum(r.avg_ms);
    return {
      language: toStr(r.lang),
      invocations,
      sharePct: totalLangInv > 0 ? roundPct((invocations / totalLangInv) * 100, 1) : 0,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      errorCount,
      errorRatePct: invocations > 0 ? roundPct((errorCount / invocations) * 100, 1) : 0,
      attributedUsd: roundUsd(toNum(r.attributed_usd)),
      avgDurationMs: avgMs !== null ? Math.round(avgMs) : null,
    };
  });

  // Termination reasons
  const totalTurns = termRows.reduce((s, r) => s + Math.round(toNum(r.turn_cnt)), 0);
  const terminationReasons: TerminationReasonRow[] = termRows.map((r) => {
    const turnCount = Math.round(toNum(r.turn_cnt));
    const avgGen = toOptNum(r.avg_gen);
    const avgMs = toOptNum(r.avg_ms);
    return {
      terminationReason: toStr(r.termination_reason),
      turnCount,
      sharePct: totalTurns > 0 ? roundPct((turnCount / totalTurns) * 100, 1) : 0,
      uniqueUsers: Math.round(toNum(r.unique_users)),
      avgGeneratorInvocations: avgGen !== null ? roundTo(avgGen, 1) : null,
      avgDurationMs: avgMs !== null ? Math.round(avgMs) : null,
      attributedUsd: roundUsd(toNum(r.attributed_usd)),
    };
  });

  // Model x Tool Category matrix
  const modelToolMatrix: ModelToolMatrixCell[] = matrixRows.map((r) => {
    const resolved = resolveModelAlias(toStr(r.served_model));
    const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
    const invocations = Math.round(toNum(r.invocations));
    const errorCount = Math.round(toNum(r.error_cnt));
    const avgMs = toOptNum(r.avg_ms);
    return {
      modelId: resolved,
      displayName: entry?.displayName ?? resolved,
      toolCategory: normalizeToolCategory(toStr(r.tool_category)),
      invocations,
      errorCount,
      errorRatePct: invocations > 0 ? roundPct((errorCount / invocations) * 100, 1) : 0,
      avgDurationMs: avgMs !== null ? Math.round(avgMs) : null,
      attributedUsd: roundUsd(toNum(r.attributed_usd)),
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
}

// ---------------------------------------------------------------------------
// 9. Personal Deep-Dive (Developer Portal `/api/v1/me` Enrichment)
// ---------------------------------------------------------------------------

export async function runPersonalDeepDive(
  adapter: DeepDiveDbAdapter,
  userId: string,
  sinceIso: string,
  untilIso?: string,
  timeZone?: string,
): Promise<PersonalDeepDiveResult> {
  const d = adapter.dialect;
  const filter: DeepDiveFilter = { sinceIso, untilIso, userId };
  const daySql = d.localDay('event_ts', timeZone, sinceIso);

  // Query 1: Daily spend & cache hit series
  const dailyQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        ${daySql} AS day_key,
        COALESCE(SUM(estimated_usd), 0) AS daily_usd,
        COUNT(*) AS req_cnt,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_tokens
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
      ORDER BY 1 ASC
    `;
  });

  // Query 2: Personal spend by repo
  const repoQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        ${ATTRIBUTION_KEY_SQL.repo} AS repo_slug,
        COALESCE(SUM(estimated_usd), 0) AS cost_usd,
        COUNT(*) AS req_cnt
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
      ORDER BY cost_usd DESC, req_cnt DESC
      LIMIT 15
    `;
  });

  // Query 3: Personal spend by workflow
  const wfQ = buildQuery(d, (addParam) => {
    const where = finopsWhereClauses(filter, addParam);
    return `
      SELECT
        ${ATTRIBUTION_KEY_SQL.workflow} AS workflow_type,
        COALESCE(SUM(estimated_usd), 0) AS cost_usd,
        COUNT(*) AS req_cnt
      FROM finops_events
      WHERE ${where}
      GROUP BY 1
      ORDER BY cost_usd DESC, req_cnt DESC
      LIMIT 10
    `;
  });

  // Query 4: Telemetry health (latest OTLP timestamp + chronologically newest client metadata)
  const otlpTsQ = buildQuery(d, (addParam) => {
    const uParam = addParam(userId);
    return `
      SELECT MAX(event_ts) AS last_otlp_at
      FROM tool_usage_events
      WHERE user_id = ${uParam}
        AND telemetry_source = 'client_otlp'
    `;
  });

  const latestOtlpMetaQ = buildQuery(d, (addParam) => {
    const uParam = addParam(userId);
    return `
      SELECT client_version, client_surface, repo_slug
      FROM tool_usage_events
      WHERE user_id = ${uParam}
      ORDER BY CASE WHEN telemetry_source = 'client_otlp' THEN 0 ELSE 1 END ASC, event_ts DESC
      LIMIT 1
    `;
  });

  const latestFinopsQ = buildQuery(d, (addParam) => {
    const uParam = addParam(userId);
    return `
      SELECT client_surface, repo_slug
      FROM finops_events
      WHERE user_id = ${uParam}
        AND ${EXCLUDE_MODEL_CHECKS_SQL}
      ORDER BY event_ts DESC
      LIMIT 1
    `;
  });

  const [dailyRows, repoRows, wfRows, otlpTsRows, latestToolRows, latestFinopsRows, policies] =
    await Promise.all([
      adapter.query(dailyQ.sql, dailyQ.params),
      adapter.query(repoQ.sql, repoQ.params),
      adapter.query(wfQ.sql, wfQ.params),
      adapter.query(otlpTsQ.sql, otlpTsQ.params),
      adapter.query(latestOtlpMetaQ.sql, latestOtlpMetaQ.params),
      adapter.query(latestFinopsQ.sql, latestFinopsQ.params),
      adapter.listBudgetPolicies(),
    ]);

  const now = new Date();
  const todayKey = formatIsoDateUtc(now.getTime());
  const contiguous = buildContiguousDays(sinceIso, untilIso);
  const byDayMap = new Map(
    dailyRows.map((r) => [
      toStr(r.day_key),
      {
        usd: roundUsd(toNum(r.daily_usd)),
        reqs: Math.round(toNum(r.req_cnt)),
        inputTok: Math.round(toNum(r.input_tokens)),
        cachedTok: Math.round(toNum(r.cached_tokens)),
      },
    ]),
  );
  const days =
    contiguous.length > 0
      ? contiguous
      : dailyRows.map((r) => toStr(r.day_key)).filter(Boolean);

  const dailyUsd: number[] = [];
  const cumulativeUsd: number[] = [];
  const cacheHitSeries: PortalCacheHitPoint[] = [];
  const dailySeries: PersonalDeepDiveResult['dailySeries'] = [];
  let running = 0;

  for (const day of days) {
    const hit = byDayMap.get(day);
    const usd = hit?.usd ?? 0;
    const reqs = hit?.reqs ?? 0;
    const cacheHitPct =
      hit && hit.inputTok > 0 ? roundPct((hit.cachedTok / hit.inputTok) * 100, 1) : 0;
    running = roundUsd(running + usd);
    dailyUsd.push(usd);
    cumulativeUsd.push(running);
    cacheHitSeries.push({ day, cacheHitPct, requests: reqs });
    dailySeries.push({ day, dailyUsd: usd, cumulativeUsd: running, requests: reqs, cacheHitPct });
  }

  const userPolicy = policies.find((p) => p.scopeType === 'user' && p.scopeId === userId);
  const monthlyUncapped = Boolean(userPolicy?.monthlyUncapped);
  const monthlyCapUsd = userPolicy
    ? monthlyUncapped
      ? 0
      : roundUsd(computeEffectiveLimitUsd(userPolicy, now))
    : 100;
  const downgradeUsd =
    userPolicy && !monthlyUncapped && monthlyCapUsd > 0
      ? roundUsd(monthlyCapUsd * (userPolicy.downgradePct / 100))
      : null;

  const monthBounds = getBillingMonthBounds(todayKey.slice(0, 7), 1);
  const forecast = forecastMonthEnd({
    dailySpend: days.map((date, idx) => ({ date, spendUsd: dailyUsd[idx] })),
    todayKey,
    monthStartDate: monthBounds.startDate,
    nextMonthStartDate: monthBounds.nextStartDate,
    monthlyCapUsd: monthlyUncapped ? null : monthlyCapUsd,
    downgradePct: userPolicy?.downgradePct ?? 90,
    hardStopPct: userPolicy?.hardStopPct ?? 100,
  });

  const otlpTs = otlpTsRows[0];
  const latestTool = latestToolRows[0];
  const fin = latestFinopsRows[0];
  const lastOtlpAt = toNullIso(otlpTs?.last_otlp_at);
  const sevenDaysAgoMs = now.getTime() - 7 * 86_400_000;
  const otlpActive = Boolean(lastOtlpAt && Date.parse(lastOtlpAt) >= sevenDaysAgoMs);
  const rawSurface = toNullStr(latestTool?.client_surface) ?? toNullStr(fin?.client_surface);

  return {
    dailySeries,
    runningTotal: {
      days,
      cumulativeUsd,
      dailyUsd,
      projectedEomUsd: roundUsd(forecast.projectedEomUsd ?? running),
      monthlyCapUsd,
      downgradeUsd,
    },
    cacheHitSeries,
    byRepo: repoRows.map((r) => ({
      repoSlug: toStr(r.repo_slug, 'unattributed'),
      costUsd: roundUsd(toNum(r.cost_usd)),
      requests: Math.round(toNum(r.req_cnt)),
    })),
    byWorkflow: wfRows.map((r) => ({
      workflowType: toStr(r.workflow_type, 'interactive_ide'),
      costUsd: roundUsd(toNum(r.cost_usd)),
      requests: Math.round(toNum(r.req_cnt)),
    })),
    telemetryHealth: {
      otlpActive,
      lastOtlpAt,
      lastClientVersion: toNullStr(latestTool?.client_version),
      lastClientSurface: rawSurface ? normalizeClientSurface(rawSurface) : null,
      lastRepoSlug: toNullStr(latestTool?.repo_slug) ?? toNullStr(fin?.repo_slug),
    },
  };
}
