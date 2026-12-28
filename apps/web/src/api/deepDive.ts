/**
 * Strongly typed client wrappers for the push-down deep-dive analytics endpoints
 * (`/api/v1/analytics/deep-dive/*` and `/api/v1/analytics/tools/deep-dive`).
 * Zero mock data — every call executes live against the control plane API.
 */

import type {
  AttributionDimension,
  BudgetRunwayResponse,
  CohortRetentionResponse,
  CompareScopesResponse,
  DeepDiveAttributionResponse,
  DeepDiveGovernanceResponse,
  DeepDiveReliabilityResponse,
  DeepDiveSessionsResponse,
  ModelProvider,
  ScopeType,
  ToolDeepDiveDiagnosticsResponse,
  UsageTimeRange,
} from '@agy/shared';
import { requestJson, toQueryString } from './client';

export type {
  AttributionDimension,
  BudgetRunwayResponse,
  CohortRetentionResponse,
  CompareScopesResponse,
  DeepDiveAttributionResponse,
  DeepDiveGovernanceResponse,
  DeepDiveReliabilityResponse,
  DeepDiveSessionsResponse,
  ToolDeepDiveDiagnosticsResponse,
};

export type DeepDiveRequestOptions = AbortSignal | { signal?: AbortSignal };

export interface BaseDeepDiveParams {
  scopeType?: ScopeType;
  scopeId?: string;
  range?: UsageTimeRange;
  /** `YYYY-MM` for a specific billing month. */
  month?: string | null;
  /** `YYYY-MM-DD` start date for a custom range. */
  from?: string | null;
  /** `YYYY-MM-DD` end date for a custom range. */
  to?: string | null;
  provider?: 'all' | ModelProvider | string;
  modelId?: string;
  clientSurface?: string;
  repoSlug?: string;
  projectTag?: string;
  workflowType?: string;
}

export interface DeepDiveSessionsParams extends BaseDeepDiveParams {
  search?: string;
  sortBy?: string;
  page?: number;
  pageSize?: number;
}

export interface DeepDiveAttributionParams extends BaseDeepDiveParams {
  dimension?: AttributionDimension;
  search?: string;
  sortBy?: string;
  page?: number;
  pageSize?: number;
}

export interface DeepDiveGovernanceParams extends BaseDeepDiveParams {
  alertPct?: number;
  downgradePct?: number;
  hardStopPct?: number;
  dailyCapUsd?: number;
  monthlyCapUsd?: number;
  maxInputTokens?: number;
  maxCostPerRequestUsd?: number;
}

export interface DeepDiveReliabilityParams extends BaseDeepDiveParams {
  sloTargetPct?: number;
}

export interface DeepDiveCohortsParams extends BaseDeepDiveParams {
  granularity?: 'week' | 'month';
  seatPriceUsd?: number;
  seatBenchmarkUsd?: number;
}

export type DeepDiveRunwaySortBy =
  | 'daysToHardStop'
  | 'utilizationPct'
  | 'mtdSpendUsd'
  | 'spend'
  | 'projectedOverrunUsd'
  | 'overrun'
  | 'dailyBurnRateUsd'
  | 'burn';

export interface DeepDiveRunwayParams extends BaseDeepDiveParams {
  level?: 'bu' | 'team' | 'user';
  targetScopeType?: ScopeType;
  billingMonth?: string | null;
  search?: string;
  sortBy?: DeepDiveRunwaySortBy;
  page?: number;
  pageSize?: number;
}

export interface DeepDiveCompareParams {
  scopeType?: 'bu' | 'team';
  scopeIds?: readonly string[];
  months?: number;
  range?: UsageTimeRange;
  month?: string | null;
  from?: string | null;
  to?: string | null;
  provider?: 'all' | ModelProvider | string;
  modelId?: string;
  clientSurface?: string;
  repoSlug?: string;
  projectTag?: string;
  workflowType?: string;
}

export type ToolDeepDiveDiagnosticsParams = BaseDeepDiveParams;

function resolveSignal(options?: DeepDiveRequestOptions): AbortSignal | undefined {
  if (!options) return undefined;
  return 'aborted' in options ? options : options.signal;
}

function cleanFilter(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return undefined;
  return trimmed;
}

function baseQuery(params?: BaseDeepDiveParams): Record<string, string | number | undefined | null> {
  if (!params) return {};
  return {
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    range: params.range,
    month: params.month,
    from: params.from,
    to: params.to,
    provider: cleanFilter(params.provider),
    modelId: cleanFilter(params.modelId),
    clientSurface: cleanFilter(params.clientSurface),
    repoSlug: cleanFilter(params.repoSlug),
    projectTag: cleanFilter(params.projectTag),
    workflowType: cleanFilter(params.workflowType),
  };
}

/** Multi-turn agent session ledger & summary metrics (`GET /api/v1/analytics/deep-dive/sessions`). */
export function getDeepDiveSessions(
  params?: DeepDiveSessionsParams,
  options?: DeepDiveRequestOptions,
): Promise<DeepDiveSessionsResponse> {
  const qs = toQueryString({
    ...baseQuery(params),
    search: params?.search?.trim() || undefined,
    sortBy: params?.sortBy,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  return requestJson<DeepDiveSessionsResponse>(`/api/v1/analytics/deep-dive/sessions${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Workspace repo/project/workflow attribution & coverage (`GET /api/v1/analytics/deep-dive/attribution`). */
export function getDeepDiveAttribution(
  params?: DeepDiveAttributionParams,
  options?: DeepDiveRequestOptions,
): Promise<DeepDiveAttributionResponse> {
  const qs = toQueryString({
    ...baseQuery(params),
    dimension: params?.dimension,
    search: params?.search?.trim() || undefined,
    sortBy: params?.sortBy,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  return requestJson<DeepDiveAttributionResponse>(`/api/v1/analytics/deep-dive/attribution${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Guardrail enforcement transitions, error Pareto, long-context offenders & threshold backtest (`GET /api/v1/analytics/deep-dive/governance`). */
export function getDeepDiveGovernance(
  params?: DeepDiveGovernanceParams,
  options?: DeepDiveRequestOptions,
): Promise<DeepDiveGovernanceResponse> {
  const qs = toQueryString({
    ...baseQuery(params),
    alertPct: params?.alertPct,
    downgradePct: params?.downgradePct,
    hardStopPct: params?.hardStopPct,
    dailyCapUsd: params?.dailyCapUsd,
    monthlyCapUsd: params?.monthlyCapUsd,
    maxInputTokens: params?.maxInputTokens,
    maxCostPerRequestUsd: params?.maxCostPerRequestUsd,
  });
  return requestJson<DeepDiveGovernanceResponse>(`/api/v1/analytics/deep-dive/governance${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Availability SLO, latency percentiles & overhead breakdown (`GET /api/v1/analytics/deep-dive/reliability`). */
export function getDeepDiveReliability(
  params?: DeepDiveReliabilityParams,
  options?: DeepDiveRequestOptions,
): Promise<DeepDiveReliabilityResponse> {
  const qs = toQueryString({
    ...baseQuery(params),
    sloTargetPct: params?.sloTargetPct,
  });
  return requestJson<DeepDiveReliabilityResponse>(`/api/v1/analytics/deep-dive/reliability${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Cohort retention matrix, stickiness & pay-as-you-go seat breakeven (`GET /api/v1/analytics/deep-dive/cohorts`). */
export function getDeepDiveCohorts(
  params?: DeepDiveCohortsParams,
  options?: DeepDiveRequestOptions,
): Promise<CohortRetentionResponse> {
  const qs = toQueryString({
    ...baseQuery(params),
    granularity: params?.granularity,
    seatPriceUsd: params?.seatPriceUsd,
    seatBenchmarkUsd: params?.seatBenchmarkUsd,
  });
  return requestJson<CohortRetentionResponse>(`/api/v1/analytics/deep-dive/cohorts${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Budget runway countdown projections by BU, team, or user (`GET /api/v1/analytics/deep-dive/runway`). */
export function getDeepDiveRunway(
  params?: DeepDiveRunwayParams,
  options?: DeepDiveRequestOptions,
): Promise<BudgetRunwayResponse> {
  const qs = toQueryString({
    ...baseQuery(params),
    level: params?.level,
    targetScopeType: params?.targetScopeType,
    billingMonth: params?.billingMonth,
    search: params?.search?.trim() || undefined,
    sortBy: params?.sortBy,
    page: params?.page,
    pageSize: params?.pageSize,
  });
  return requestJson<BudgetRunwayResponse>(`/api/v1/analytics/deep-dive/runway${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Side-by-side BU or team comparison scorecards & daily series (`GET /api/v1/analytics/deep-dive/compare`). */
export function getDeepDiveCompare(
  params?: DeepDiveCompareParams,
  options?: DeepDiveRequestOptions,
): Promise<CompareScopesResponse> {
  const scopeIds = params?.scopeIds?.map((s) => s.trim()).filter(Boolean);
  const qs = toQueryString({
    scopeType: params?.scopeType,
    scopeIds: scopeIds?.length ? scopeIds.join(',') : undefined,
    months: params?.months,
    range: params?.range,
    month: params?.month,
    from: params?.from,
    to: params?.to,
    provider: cleanFilter(params?.provider),
    modelId: cleanFilter(params?.modelId),
    clientSurface: cleanFilter(params?.clientSurface),
    repoSlug: cleanFilter(params?.repoSlug),
    projectTag: cleanFilter(params?.projectTag),
    workflowType: cleanFilter(params?.workflowType),
  });
  return requestJson<CompareScopesResponse>(`/api/v1/analytics/deep-dive/compare${qs}`, {
    signal: resolveSignal(options),
  });
}

/** Tool & MCP server diagnostics, retry loops, schema bloat & model-tool matrix (`GET /api/v1/analytics/tools/deep-dive`). */
export function getToolDeepDiveDiagnostics(
  params?: ToolDeepDiveDiagnosticsParams,
  options?: DeepDiveRequestOptions,
): Promise<ToolDeepDiveDiagnosticsResponse> {
  const qs = toQueryString(baseQuery(params));
  return requestJson<ToolDeepDiveDiagnosticsResponse>(`/api/v1/analytics/tools/deep-dive${qs}`, {
    signal: resolveSignal(options),
  });
}

export interface ModelEffortRow {
  modelId: string;
  displayName: string;
  /** Null when the request did not say, or was made before effort was recorded. */
  effort: string | null;
  requestCount: number;
  avgCostUsd: number;
  avgTokens: number;
  typicalMs: number;
}

export interface ModelEffortsResponse {
  rows: ModelEffortRow[];
}

/** Cost, tokens and typical response time of each model at each effort level. */
export function getModelEfforts(params?: BaseDeepDiveParams, options?: DeepDiveRequestOptions): Promise<ModelEffortsResponse> {
  return requestJson<ModelEffortsResponse>(`/api/v1/analytics/deep-dive/model-efforts${toQueryString(baseQuery(params))}`, {
    signal: resolveSignal(options),
  });
}

export interface SessionLengthsResponse {
  /** Names of the session lengths, short to long. `bucket` is a place in this list. */
  buckets: string[];
  rows: Array<{
    modelId: string;
    displayName: string;
    bucket: number;
    sessions: number;
    totalTurns: number;
    totalUsd: number;
  }>;
}

/** Every session in scope, grouped by main model and number of turns. */
export function getSessionLengths(params?: BaseDeepDiveParams, options?: DeepDiveRequestOptions): Promise<SessionLengthsResponse> {
  return requestJson<SessionLengthsResponse>(`/api/v1/analytics/deep-dive/session-lengths${toQueryString(baseQuery(params))}`, {
    signal: resolveSignal(options),
  });
}

export interface TeamMonthsResponse {
  level: 'bu' | 'team';
  /** Oldest first. The last month is still running. */
  months: string[];
  /** Teams with spend, of which only the largest are in `items`. */
  total: number;
  items: Array<{
    scopeId: string;
    scopeName: string;
    months: Array<{ month: string; activeUsers: number; totalUsd: number }>;
  }>;
}

/** People and spend per unit or team over the last billing months. */
export function getTeamMonths(
  params: { scopeType?: ScopeType; scopeId?: string; level?: 'bu' | 'team' },
  options?: DeepDiveRequestOptions,
): Promise<TeamMonthsResponse> {
  return requestJson<TeamMonthsResponse>(`/api/v1/analytics/deep-dive/team-months${toQueryString({ ...params })}`, {
    signal: resolveSignal(options),
  });
}

export interface MonthPaceResponse {
  currentMonth: string;
  /** Oldest first. Months without spend are left out. */
  months: Array<{ month: string; startDate: string; days: number; runningUsd: number[] }>;
}

/** Running total of this billing month and the two before it. */
export function getMonthPace(
  params: { scopeType?: ScopeType; scopeId?: string },
  options?: DeepDiveRequestOptions,
): Promise<MonthPaceResponse> {
  return requestJson<MonthPaceResponse>(`/api/v1/analytics/deep-dive/month-pace${toQueryString({ ...params })}`, {
    signal: resolveSignal(options),
  });
}
