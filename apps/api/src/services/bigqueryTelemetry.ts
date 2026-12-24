import {
  normalizeToolCategory,
  computeCostBreakdown,
  getDefaultModelPricing,
  isValidBigQueryTableFqn,
  normalizeSecurityFindingCode,
  parseWifOrCloudIdentityPrincipal,
  resolveModelAlias,
  usdToMicroUsd,
  type BudgetDecision,
  type EnforcementScope,
  type FinOpsEvent,
  type FinOpsStatusClass,
  type GatewaySloSummary,
  type HourlyDemandPoint,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type ModelProvider,
  type ScopeType,
  type SocAuditEvent,
  type ToolCategory,
  type ToolEventKind,
  type ToolExecutionStatus,
  type ToolTelemetrySource,
  type ToolUsageEvent,
  type User,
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
  outcomesQuery,
  spendGroupsQuery,
  toFindingGroups,
  toOutcomeGroups,
  toSpendGroups,
  toWeekHours,
  weekHoursQuery,
  type FindingFilter,
  type FindingGroupRow,
  type OutcomeGroupRow,
  type OutcomeGrouping,
  type SeriesDialect,
  type SeriesFilter,
  type SeriesQuery,
  type SpendGroupKey,
  type SpendGroupRow,
  type WeekHourRow,
  APP_KEY_SQL,
} from '../db/seriesQueries.js';

const GCP_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const TOKEN_CACHE_TTL_MS = 45 * 60 * 1000; // 45 minutes
const METADATA_TIMEOUT_MS = 5_000;
const BQ_QUERY_TIMEOUT_MS = 25_000;
const BQ_MAX_POLL_ATTEMPTS = 12;
const BQ_MAX_RESULT_PAGES = 200;
const BQ_SUMMARY_CACHE_TTL_MS = 45_000;
const BQ_SOC_FINDINGS_CACHE_TTL_MS = 60_000;
const BQ_BILLING_RECON_CACHE_TTL_MS = 5 * 60 * 1000;
export const BQ_CACHE_MAX_ENTRIES = 256;

export interface GroupedSocFindingRecord {
  auditId: string;
  eventTs: string;
  servedModel: string;
  modelArmorVerdict: ModelArmorVerdict;
}

export interface GroupedSocFindingBucket {
  userEmail: string;
  buId: string;
  teamId: string;
  findingCode: string;
  totalCount: number;
  latestEventTs: string;
  hasBlocked: boolean;
  auditIds: string[];
  records: GroupedSocFindingRecord[];
}

/**
 * Leaves out the checks an admin runs when adding a model. They are kept in the request log but
 * are not anyone's usage.
 */
const EXCLUDE_MODEL_CHECKS_CLAUSES = [
  "NOT STARTS_WITH(LOWER(COALESCE(served_model, '')), '__agy_probe_')",
  "NOT STARTS_WITH(LOWER(COALESCE(requested_model, '')), '__agy_probe_')",
  "LOWER(COALESCE(client_surface, '')) != 'ops-model-preflight'",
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
  downgradedCount: number;
  blockedCount: number;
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

export interface BigQueryTelemetryOptions {
  fetchImpl?: FetchImpl;
  tokenFetcher?: () => Promise<string>;
  now?: () => number;
}

interface BqQueryParameter {
  name: string;
  parameterType: { type: 'STRING' | 'INT64' | 'TIMESTAMP' | 'DATE' };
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
  return 'google';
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
  private readonly monthlyRollupCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: MonthlyUsageRollupRow[];
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly attributionOutcomesCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: AttributionAndOutcomes;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly seriesCache = new BoundedTtlLruCache<{
    expiresAtMs: number;
    value: Promise<Array<Record<string, unknown>>>;
  }>(BQ_CACHE_MAX_ENTRIES);
  private readonly socFindingsCache = new BoundedTtlLruCache<{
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

  public invalidateQueryCaches(): void {
    this.scopeSummaryCache.clear();
    this.dailySeriesCache.clear();
    this.efficiencySignalCache.clear();
    this.runawayBurstCache.clear();
    this.toolUsageCache.clear();
    this.toolRollupCache.clear();
    this.monthlyRollupCache.clear();
    this.attributionOutcomesCache.clear();
    this.socFindingsCache.clear();
    this.seriesCache.clear();
    this.billingReconCache.clear();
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

  private async runQuery(
    projectId: string,
    sql: string,
    queryParameters: BqQueryParameter[] = [],
  ): Promise<Array<Record<string, unknown>>> {
    const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(projectId)}/queries`;
    const body = JSON.stringify({
      query: sql,
      useLegacySql: false,
      parameterMode: 'NAMED',
      queryParameters,
      timeoutMs: 15_000,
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
        throw new Error(`BigQuery query job '${jobId}' did not complete within polling window`);
      }
      pollCount += 1;
      const pollUrl = new URL(
        `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(jobProjectId)}/queries/${encodeURIComponent(jobId)}`,
      );
      pollUrl.searchParams.set('timeoutMs', '5000');
      if (jobLocation) {
        pollUrl.searchParams.set('location', jobLocation);
      }
      payload = await this.fetchBqJson(pollUrl.toString(), { method: 'GET' });
    }

    const schemaFields = payload.schema?.fields;
    const allRows = parseBqRows(payload, schemaFields);

    // 2. Follow `pageToken` across all result pages so large 1,000+ user queries never truncate silently
    let pageToken = payload.pageToken?.trim() || '';
    let pagesFetched = 1;
    while (pageToken) {
      if (!jobId) {
        throw new Error('BigQuery returned a pageToken without a jobId');
      }
      if (pagesFetched >= BQ_MAX_RESULT_PAGES) {
        throw new Error(
          `BigQuery query exceeded safety limit of ${BQ_MAX_RESULT_PAGES} result pages`,
        );
      }
      const pageUrl = new URL(
        `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(jobProjectId)}/queries/${encodeURIComponent(jobId)}`,
      );
      pageUrl.searchParams.set('pageToken', pageToken);
      if (jobLocation) {
        pageUrl.searchParams.set('location', jobLocation);
      }
      const nextPayload = await this.fetchBqJson(pageUrl.toString(), { method: 'GET' });
      allRows.push(...parseBqRows(nextPayload, schemaFields));
      pageToken = nextPayload.pageToken?.trim() || '';
      pagesFetched += 1;
    }

    return allRows;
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
          SUM(COALESCE(estimated_usd, 0)) AS spend_usd,
          COUNT(*) AS req_count,
          COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
          COUNTIF(budget_action = 'BLOCK') AS blocked_count
        FROM \`${this.finopsTable}\`
        WHERE event_ts >= @monthStartTs
          AND ${EXCLUDE_MODEL_CHECKS_CLAUSES.join(' AND ')}
        GROUP BY org_id, bu_id, team_id, user_id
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
        addAgg(monthlyByUser, toStr(r.user_id), r);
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
   * Lightweight 90-day day-only heatmap rollup (`GROUP BY usage_date`, <= 90 rows)
   * so Overview/Usage never widen per-user×model×surface buckets across 90 days at 1,000+ users.
   */
  public async getDailyHeatmapSummary(
    filter: UsageAnalyticsFilter,
    timeZone?: string,
  ): Promise<Array<{ date: string; tokens: number; costUsd: number; requests: number; activeTimeMs: number }>> {
    if (!this.finopsTable) return [];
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
  }): Promise<{
    dailyModelBuckets: UsageAnalyticsBucketRow[];
    childSpend: Array<{ period: 'current' | 'previous'; childId: string; usd: number }>;
    dailyActiveUsers: Map<string, number>;
    dailyActiveUserIds: Map<string, Set<string>>;
    userSummary: Array<{ userId: string; monthSpendUsd: number; hadMonthEvent: boolean; had7dEvent: boolean }>;
  }> {
    if (!this.finopsTable) {
      return {
        dailyModelBuckets: [],
        childSpend: [],
        dailyActiveUsers: new Map(),
        dailyActiveUserIds: new Map(),
        userSummary: [],
      };
    }
    const projectId = this.finopsTable.split('.')[0];
    const tz = normalizeIanaTimeZone(params.timeZone);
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
    const nowMs = this.now();
    const cached = this.monthlyRollupCache.get(cacheKey);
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
        COUNTIF(budget_action = 'DOWNGRADE') AS downgraded_count,
        COUNTIF(budget_action = 'BLOCK') AS blocked_count
      FROM \`${this.finopsTable}\`
      WHERE ${clauses.join(' AND ')}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const rows = await this.runQuery(projectId, sql, params);
    const result: MonthlyUsageRollupRow[] = rows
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
          downgradedCount: Math.round(toNum(r.downgraded_count)),
          blockedCount: Math.round(toNum(r.blocked_count)),
        };
      });

    this.monthlyRollupCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
      value: result,
    });
    return result;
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
    buId?: string;
    teamId?: string;
    userId?: string;
    modelId?: string;
    budgetAction?: BudgetDecision;
    httpStatusClass?: FinOpsStatusClass;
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
    if (filter?.budgetAction) {
      clauses.push('budget_action = @budgetAction');
      params.push({
        name: 'budgetAction',
        parameterType: { type: 'STRING' },
        parameterValue: { value: filter.budgetAction },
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
        '(LOWER(user_email) LIKE @search OR LOWER(requested_model) LIKE @search OR LOWER(served_model) LIKE @search OR LOWER(COALESCE(trace_id, "")) LIKE @search OR LOWER(request_id) LIKE @search OR LOWER(COALESCE(error_code, "")) LIKE @search)',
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
    const sql = `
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
        COUNT(*) OVER() AS _total_count
      FROM \`${this.finopsTable}\`
      ${where}
      ORDER BY event_ts DESC
      LIMIT @limit OFFSET @offset
    `;

    const rows = await this.runQuery(projectId, sql, params);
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
    const sql = `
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
        error_code
      FROM \`${this.finopsTable}\`
      WHERE trace_id = @traceId OR request_id = @traceId
      ORDER BY event_ts DESC
      LIMIT 1
    `;
    const rows = await this.runQuery(projectId, sql, [
      {
        name: 'traceId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: traceId.trim() },
      },
    ]);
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
    };
  }

  public async getSocAuditByTraceId(traceId: string): Promise<SocAuditEvent | null> {
    if (!this.socTable || !traceId.trim()) return null;
    const projectId = this.socTable.split('.')[0];
    const sql = `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        user_email,
        bu_id,
        team_id,
        served_model,
        COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
        detected_findings,
        COALESCE(redacted_prompt_json, '[]') AS redacted_prompt_json,
        COALESCE(redacted_response_text, '') AS redacted_response_text,
        client_ip_hash
      FROM \`${this.socTable}\`
      WHERE trace_id = @traceId OR request_id = @traceId
      ORDER BY event_ts DESC
      LIMIT 1
    `;
    const rows = await this.runQuery(projectId, sql, [
      {
        name: 'traceId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: traceId.trim() },
      },
    ]);
    if (rows.length === 0) return null;
    const r = rows[0];
    const requestId = toStr(r.request_id);
    const verdict = toStr(r.model_armor_verdict, 'PASS') as ModelArmorVerdict;
    const redactedPromptJson = toStr(r.redacted_prompt_json, '[]');
    const redactedResponseText = toStr(r.redacted_response_text, '');
    const storedFindings = parseStoredSocFindings(r.detected_findings);
    return {
      auditId: `aud-${requestId}`,
      requestId,
      traceId: toStr(r.trace_id) || traceId.trim(),
      eventTs: parseBqTimestamp(r.event_ts),
      userEmail: toStr(r.user_email),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      servedModel: toStr(r.served_model),
      modelArmorVerdict: verdict,
      detectedFindings:
        storedFindings ?? inferSocFindings(verdict, redactedPromptJson, redactedResponseText),
      redactedPromptJson,
      redactedResponseText,
      clientIpHash: toNullStr(r.client_ip_hash),
    };
  }

  public async getSocAuditEventById(auditId: string): Promise<SocAuditEvent | null> {
    if (!this.socTable || !auditId.trim()) return null;
    const rawId = auditId.trim();
    const requestId = rawId.startsWith('aud-') ? rawId.slice(4) : rawId;
    const projectId = this.socTable.split('.')[0];
    const sql = `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        user_email,
        bu_id,
        team_id,
        served_model,
        COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
        detected_findings,
        COALESCE(redacted_prompt_json, '[]') AS redacted_prompt_json,
        COALESCE(redacted_response_text, '') AS redacted_response_text,
        client_ip_hash
      FROM \`${this.socTable}\`
      WHERE request_id = @requestId
      ORDER BY event_ts DESC
      LIMIT 1
    `;
    const rows = await this.runQuery(projectId, sql, [
      {
        name: 'requestId',
        parameterType: { type: 'STRING' },
        parameterValue: { value: requestId },
      },
    ]);
    if (rows.length === 0) return null;
    const r = rows[0];
    const reqId = toStr(r.request_id);
    const verdict = toStr(r.model_armor_verdict, 'PASS') as ModelArmorVerdict;
    const redactedPromptJson = toStr(r.redacted_prompt_json, '[]');
    const redactedResponseText = toStr(r.redacted_response_text, '');
    const storedFindings = parseStoredSocFindings(r.detected_findings);
    return {
      auditId: `aud-${reqId}`,
      requestId: reqId,
      traceId: toStr(r.trace_id),
      eventTs: parseBqTimestamp(r.event_ts),
      userEmail: toStr(r.user_email),
      buId: toStr(r.bu_id),
      teamId: toStr(r.team_id),
      servedModel: toStr(r.served_model),
      modelArmorVerdict: verdict,
      detectedFindings:
        storedFindings ?? inferSocFindings(verdict, redactedPromptJson, redactedResponseText),
      redactedPromptJson,
      redactedResponseText,
      clientIpHash: toNullStr(r.client_ip_hash),
    };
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
    includeFullBody?: boolean;
  }): Promise<{ events: SocAuditEvent[]; total: number }> {
    if (!this.socTable) return { events: [], total: 0 };
    const projectId = this.socTable.split('.')[0];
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
        '(LOWER(user_email) LIKE @search OR LOWER(served_model) LIKE @search OR LOWER(COALESCE(redacted_prompt_json, "")) LIKE @search OR LOWER(COALESCE(detected_findings, "")) LIKE @search OR LOWER(COALESCE(trace_id, "")) LIKE @search)',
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
    const includeFullBody = filter?.includeFullBody === true;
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

    const promptExpr = includeFullBody
      ? `COALESCE(redacted_prompt_json, '[]')`
      : `SUBSTR(COALESCE(redacted_prompt_json, '[]'), 1, 512)`;
    const responseExpr = includeFullBody
      ? `COALESCE(redacted_response_text, '')`
      : `SUBSTR(COALESCE(redacted_response_text, ''), 1, 512)`;

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT
        FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS event_ts,
        request_id,
        COALESCE(trace_id, '') AS trace_id,
        user_email,
        bu_id,
        team_id,
        served_model,
        COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
        COALESCE(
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
        ) AS detected_findings,
        ${promptExpr} AS redacted_prompt_json,
        ${responseExpr} AS redacted_response_text,
        client_ip_hash,
        COUNT(*) OVER() AS _total_count
      FROM \`${this.socTable}\`
      ${where}
      ORDER BY event_ts DESC
      LIMIT @limit OFFSET @offset
    `;

    const rows = await this.runQuery(projectId, sql, params);
    const total = rows.length > 0 ? toNum(rows[0]._total_count, rows.length) : 0;

    const events: SocAuditEvent[] = rows.map((r) => {
      const requestId = toStr(r.request_id);
      const verdict = toStr(r.model_armor_verdict, 'PASS') as ModelArmorVerdict;
      const redactedPromptJson = toStr(r.redacted_prompt_json, '[]');
      const redactedResponseText = toStr(r.redacted_response_text, '');
      const storedFindings = parseStoredSocFindings(r.detected_findings);
      return {
        auditId: `aud-${requestId}`,
        requestId,
        traceId: toStr(r.trace_id),
        eventTs: parseBqTimestamp(r.event_ts),
        userEmail: toStr(r.user_email),
        buId: toStr(r.bu_id),
        teamId: toStr(r.team_id),
        servedModel: toStr(r.served_model),
        modelArmorVerdict: verdict,
        detectedFindings:
          storedFindings ?? inferSocFindings(verdict, redactedPromptJson, redactedResponseText),
        redactedPromptJson,
        redactedResponseText,
        clientIpHash: toNullStr(r.client_ip_hash),
      };
    });

    return { events, total };
  }

  /**
   * One grouped, 7-day partition-limited metadata-only query for Inbox security findings,
   * cached for 60 seconds. Never selects or returns prompt or response text.
   */
  public async getGroupedSocFindingsLast7Days(options?: {
    buId?: string;
    now?: Date;
  }): Promise<GroupedSocFindingBucket[]> {
    if (!this.socTable) return [];
    const buId = options?.buId?.trim() || '';
    const cacheKey = buId || '__all__';
    const nowMs = options?.now ? options.now.getTime() : this.now();
    const cached = this.socFindingsCache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    const existingInflight = this.socFindingsInflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const sinceIso = new Date(nowMs - 7 * 86_400_000).toISOString();
    const job = (async (): Promise<GroupedSocFindingBucket[]> => {
      const projectId = this.socTable.split('.')[0];
      const clauses: string[] = [
        'event_ts >= @sinceTs',
        "COALESCE(model_armor_verdict, 'PASS') != 'PASS'",
      ];
      const params: BqQueryParameter[] = [
        {
          name: 'sinceTs',
          parameterType: { type: 'TIMESTAMP' },
          parameterValue: { value: sinceIso },
        },
      ];
      if (buId) {
        clauses.push('bu_id = @buId');
        params.push({
          name: 'buId',
          parameterType: { type: 'STRING' },
          parameterValue: { value: buId },
        });
      }

      const sql = `
        WITH recent AS (
          SELECT
            CONCAT('aud-', request_id) AS audit_id,
            event_ts,
            LOWER(TRIM(COALESCE(user_email, ''))) AS user_email,
            COALESCE(bu_id, '') AS bu_id,
            COALESCE(team_id, '') AS team_id,
            COALESCE(served_model, '') AS served_model,
            COALESCE(model_armor_verdict, 'PASS') AS model_armor_verdict,
            COALESCE(
              NULLIF(TRIM(SPLIT(REGEXP_REPLACE(COALESCE(detected_findings, ''), r'[\\[\\]"\\s]', ''), ',')[SAFE_OFFSET(0)]), ''),
              CASE
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)PROMPT_INJECTION|PI_AND_JAILBREAK') THEN 'PROMPT_INJECTION'
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)PRIVATE_KEY_REDACTED') THEN 'PRIVATE_KEY_BLOCK'
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)API_KEY_REDACTED|GCP_API_KEY|AUTH_TOKEN') THEN 'API_KEY_SECRET'
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)CREDIT_CARD_REDACTED|CREDIT_CARD_NUMBER') THEN 'CREDIT_CARD'
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)SSN_REDACTED|US_SOCIAL_SECURITY_NUMBER') THEN 'US_SSN'
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)EMAIL_REDACTED|EMAIL_ADDRESS') THEN 'EMAIL_ADDRESS'
                WHEN REGEXP_CONTAINS(CONCAT(COALESCE(redacted_prompt_json, ''), ' ', COALESCE(redacted_response_text, '')), r'(?i)PHONE_REDACTED|PHONE_NUMBER') THEN 'PHONE_NUMBER'
                WHEN COALESCE(model_armor_verdict, 'PASS') = 'BLOCKED' THEN 'MODEL_ARMOR_POLICY'
                ELSE 'MODEL_ARMOR_SDP'
              END
            ) AS finding_code
          FROM \`${this.socTable}\`
          WHERE ${clauses.join(' AND ')}
        )
        SELECT
          user_email,
          ANY_VALUE(bu_id) AS bu_id,
          ANY_VALUE(team_id) AS team_id,
          finding_code,
          COUNT(*) AS total_count,
          FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', MAX(event_ts), 'UTC') AS latest_event_ts,
          LOGICAL_OR(model_armor_verdict = 'BLOCKED') AS has_blocked,
          TO_JSON_STRING(ARRAY_AGG(audit_id ORDER BY event_ts DESC LIMIT 500)) AS audit_ids_json,
          TO_JSON_STRING(
            ARRAY_AGG(
              STRUCT(
                audit_id AS auditId,
                FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E3SZ', event_ts, 'UTC') AS eventTs,
                served_model AS servedModel,
                model_armor_verdict AS modelArmorVerdict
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

      const rows = await this.runQuery(projectId, sql, params);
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
            latestEventTs: rowLatestTs,
            hasBlocked: rowHasBlocked,
            auditIds,
            records,
          });
        } else {
          const mergedAuditIds = Array.from(new Set([...existing.auditIds, ...auditIds])).slice(0, 500);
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
          mergedByKey.set(bucketKey, {
            userEmail,
            buId: existing.buId || rowBuId,
            teamId: existing.teamId || rowTeamId,
            findingCode,
            totalCount: Math.max(mergedAuditIds.length, existing.totalCount + rowCount),
            latestEventTs,
            hasBlocked: existing.hasBlocked || rowHasBlocked,
            auditIds: mergedAuditIds,
            records: mergedRecords,
          });
        }
      }

      const buckets: GroupedSocFindingBucket[] = Array.from(mergedByKey.values()).sort((a, b) => {
        if (a.hasBlocked !== b.hasBlocked) return a.hasBlocked ? -1 : 1;
        return Date.parse(b.latestEventTs) - Date.parse(a.latestEventTs);
      });

      this.socFindingsCache.set(cacheKey, {
        expiresAtMs: this.now() + BQ_SOC_FINDINGS_CACHE_TTL_MS,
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
  private runSeries(table: string, query: SeriesQuery): Promise<Array<Record<string, unknown>>> {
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
    );
    this.seriesCache.set(cacheKey, { expiresAtMs: nowMs + BQ_SUMMARY_CACHE_TTL_MS, value });
    value.catch(() => this.seriesCache.delete(cacheKey));
    return value;
  }

  public async getSpendGroups(
    filter: SeriesFilter,
    groupBy: readonly SpendGroupKey[],
    timeZone?: string,
  ): Promise<SpendGroupRow[]> {
    if (!this.finopsTable) return [];
    const table = `\`${this.finopsTable}\``;
    return toSpendGroups(
      await this.runSeries(
        this.finopsTable,
        spendGroupsQuery(BIGQUERY_SERIES, table, filter, groupBy, timeZone),
      ),
    );
  }

  public async getOutcomeGroups(
    filter: SeriesFilter,
    grouping: OutcomeGrouping,
    timeZone?: string,
  ): Promise<OutcomeGroupRow[]> {
    if (!this.finopsTable) return [];
    const table = `\`${this.finopsTable}\``;
    return toOutcomeGroups(
      await this.runSeries(
        this.finopsTable,
        outcomesQuery(BIGQUERY_SERIES, table, filter, grouping, timeZone),
      ),
    );
  }

  public async getWeekHours(filter: SeriesFilter, timeZone?: string): Promise<WeekHourRow[]> {
    if (!this.finopsTable) return [];
    const table = `\`${this.finopsTable}\``;
    return toWeekHours(
      await this.runSeries(
        this.finopsTable,
        weekHoursQuery(BIGQUERY_SERIES, table, filter, timeZone),
      ),
    );
  }

  public async getFindingGroups(
    filter: FindingFilter,
    timeZone?: string,
  ): Promise<FindingGroupRow[]> {
    if (!this.socTable) return [];
    const table = `\`${this.socTable}\``;
    return toFindingGroups(
      await this.runSeries(
        this.socTable,
        findingsQuery(BIGQUERY_SERIES, table, 'detected_findings', filter, timeZone),
      ),
    );
  }

  /**
   * Computes rolling Gateway SLO metrics (reliability, p50/p95 latency & TTFT, stage overhead, auth split)
   * over the requested lookback window from Plane A BigQuery FinOps.
   */
  public async getGatewaySloSummary(
    sinceIso: string,
    windowHours = 24,
  ): Promise<ExtendedGatewaySloSummary> {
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
    const projectId = this.finopsTable.split('.')[0];
    const params: BqQueryParameter[] = [
      {
        name: 'sinceTs',
        parameterType: { type: 'TIMESTAMP' },
        parameterValue: { value: sinceIso },
      },
    ];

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
      WHERE event_ts >= @sinceTs
    `;

    const authSql = `
      SELECT
        COALESCE(NULLIF(auth_method, ''), 'virtual_key') AS auth_method,
        COUNT(*) AS req_count
      FROM \`${this.finopsTable}\`
      WHERE event_ts >= @sinceTs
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
        ROUND(SUM(cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)), 4) AS gcp_billed_net_usd
      FROM \`${candidate}\`
      WHERE DATE(usage_start_time, 'UTC') >= @sinceDate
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
      await this.runQuery(projectId, sql, [
        {
          name: 'retentionDays',
          parameterType: { type: 'INT64' },
          parameterValue: { value: String(safeDays) },
        },
      ]);
      this.socFindingsCache.clear();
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

    const projectId = trimmed.split('.')[0];
    try {
      const rows = await this.runQuery(projectId, `SELECT 1 AS ok FROM \`${trimmed}\` LIMIT 1`);
      return {
        ok: true,
        tableFqn: trimmed,
        rowCountSampled: rows.length,
        message:
          rows.length > 0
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
    };
  }

  private buildToolFilterClauses(filter?: ToolUsageQueryFilter): {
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
      clauses.push('LOWER(COALESCE(mcp_server, "")) = LOWER(@mcpServer)');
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
    if (filter?.search) {
      clauses.push(
        '(LOWER(COALESCE(tool_name, "")) LIKE @search OR LOWER(COALESCE(mcp_server, "")) LIKE @search OR LOWER(user_email) LIKE @search OR LOWER(COALESCE(trace_id, "")) LIKE @search OR LOWER(COALESCE(error_code, "")) LIKE @search)',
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

  private buildUnifiedToolFilterClauses(
    filter?: ToolUsageQueryFilter,
    extraClauses: string[] = [],
  ): {
    where: string;
    params: BqQueryParameter[];
  } {
    const clauses: string[] = [...extraClauses];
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
      clauses.push('LOWER(COALESCE(mcp_server, "")) = LOWER(@mcpServer)');
      params.push({ name: 'mcpServer', parameterType: { type: 'STRING' }, parameterValue: { value: filter.mcpServer } });
    }
    if (filter?.status) {
      clauses.push('status = @status');
      params.push({ name: 'status', parameterType: { type: 'STRING' }, parameterValue: { value: filter.status } });
    }
    if (filter?.telemetrySource) {
      clauses.push('primary_source = @telemetrySource');
      params.push({ name: 'telemetrySource', parameterType: { type: 'STRING' }, parameterValue: { value: filter.telemetrySource } });
    }
    if (filter?.eventKind) {
      clauses.push('event_kind = @eventKind');
      params.push({ name: 'eventKind', parameterType: { type: 'STRING' }, parameterValue: { value: filter.eventKind } });
    }
    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  /**
   * SQL push-down rollup over `v_tool_usage_unified` + raw coverage counts from `tool_usage_events`.
   * Eliminates the 20,000-row Node memory truncation ceiling on `GET /api/v1/analytics/tools`.
   * Throws when the `v_tool_usage_unified` view is not yet deployed so callers can fall back cleanly.
   */
  public async getToolAnalyticsRollup(params: {
    currentFilter: ToolUsageQueryFilter;
    previousFilter: ToolUsageQueryFilter;
    timeZone?: string;
    childScopeType: ScopeType;
  }): Promise<BigQueryToolAnalyticsRollup | null> {
    if (!this.toolUsageTable || !this.toolUsageUnifiedView) {
      return null;
    }

    const tz = normalizeIanaTimeZone(params.timeZone);
    const cacheKey = JSON.stringify({
      currentFilter: params.currentFilter,
      previousFilter: params.previousFilter,
      tz,
      childScopeType: params.childScopeType,
    });
    const cached = this.toolRollupCache.get(cacheKey);
    if (cached && this.now() < cached.expiresAtMs) {
      return cached.value;
    }

    const projectId = this.toolUsageTable.split('.')[0];
    const viewFqn = this.toolUsageUnifiedView;
    const rawFqn = this.toolUsageTable;

    const rawCoverageFilter = this.buildToolFilterClauses(params.currentFilter);
    const unifiedAllFilter = this.buildUnifiedToolFilterClauses(params.currentFilter);
    const unifiedToolExecFilter = this.buildUnifiedToolFilterClauses(params.currentFilter, [
      "event_kind = 'tool_execution'",
    ]);
    const unifiedMcpFilter = this.buildUnifiedToolFilterClauses(params.currentFilter, [
      "event_kind = 'tool_execution'",
      "NULLIF(mcp_server, '') IS NOT NULL",
    ]);
    const unifiedHookFilter = this.buildUnifiedToolFilterClauses(params.currentFilter, [
      "event_kind = 'hook_execution'",
    ]);
    const unifiedPrevFilter = this.buildUnifiedToolFilterClauses(params.previousFilter, [
      "event_kind = 'tool_execution'",
    ]);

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
      FROM \`${viewFqn}\`
      ${unifiedAllFilter.where}
    `;

    const prevSql = `
      SELECT COUNT(*) AS prev_invocations
      FROM \`${viewFqn}\`
      ${unifiedPrevFilter.where}
    `;

    const dailySql = `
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
      FROM \`${viewFqn}\`
      ${unifiedToolExecFilter.where}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const categorySql = `
      SELECT
        COALESCE(tool_category, 'other') AS tool_category,
        COUNT(*) AS invocations,
        COUNTIF(status IN ('ERROR', 'DENIED')) AS error_count,
        COALESCE(SUM(GREATEST(COALESCE(attributed_usd, 0), 0)), 0) AS attributed_usd
      FROM \`${viewFqn}\`
      ${unifiedToolExecFilter.where}
      GROUP BY 1
      ORDER BY invocations DESC
    `;

    const toolsSql = `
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
      FROM \`${viewFqn}\`
      ${unifiedToolExecFilter.where}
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
        FROM \`${viewFqn}\`
        ${unifiedMcpFilter.where}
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
      SELECT
        COALESCE(tool_name, 'unknown_hook') AS hook_name,
        COUNT(*) AS invocations,
        COUNTIF(status = 'DENIED') AS denied_count,
        COUNTIF(status = 'ERROR') AS error_count,
        ROUND(AVG(IF(duration_ms IS NOT NULL AND duration_ms >= 0, duration_ms, NULL))) AS avg_duration_ms
      FROM \`${viewFqn}\`
      ${unifiedHookFilter.where}
      GROUP BY 1
      ORDER BY invocations DESC
    `;

    const fleetSql = `
      SELECT
        COALESCE(NULLIF(client_surface, ''), 'antigravity') AS client_surface,
        COALESCE(NULLIF(client_version, ''), 'gateway-wire-only') AS client_version,
        COUNT(*) AS events,
        COUNT(DISTINCT user_email) AS unique_users,
        LOGICAL_OR(primary_source = 'client_otlp') AS otlp_enabled
      FROM \`${viewFqn}\`
      ${unifiedAllFilter.where}
      GROUP BY 1, 2
      ORDER BY events DESC
      LIMIT 12
    `;

    const scopeSql = `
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
      FROM \`${viewFqn}\`
      ${unifiedToolExecFilter.where}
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

    const result: BigQueryToolAnalyticsRollup = {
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

    this.toolRollupCache.set(cacheKey, {
      expiresAtMs: this.now() + BQ_SUMMARY_CACHE_TTL_MS,
      value: result,
    });
    return result;
  }

  /**
   * Lists paginated Plane A tool usage rows from `ag_finops.tool_usage_events`.
   */
  public async listToolUsageEvents(
    filter?: ToolUsageQueryFilter,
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
    filter: ToolUsageQueryFilter,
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
        termination_reason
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
}
