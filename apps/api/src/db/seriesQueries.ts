/**
 * Grouped queries behind `GET /api/v1/analytics/series`.
 *
 * The wording is the same for SQLite, PostgreSQL and BigQuery. What differs (parameters, dates and
 * percentiles) sits in a small `SeriesDialect` next to each database. Every query groups in the
 * database and returns a few hundred rows at most, however many requests or people there are.
 */
import {
  adminChangeKindPrefixes,
  clientSurfaceSpellings,
  getDefaultModelPricing,
  resolveModelAlias,
  type AdminChangeKind,
  type AlertsByDaySeries,
  type ModelArmorVerdict,
  type ModelCatalogEntry,
  type PromptLengthGranularBucket,
  type PromptLengths,
  type SpendByModelDaySeries,
  type TopupsByDaySeries,
} from '@agy/shared';
import type { UsageAnalyticsFilter } from './repository.js';

export type SpendGroupKey = 'day' | 'bu' | 'team' | 'user' | 'model' | 'app';

/** The app of a request, written the way `clientSurfaceSpellings` writes it. Works in every database. */
export const APP_KEY_SQL =
  "LOWER(REPLACE(COALESCE(NULLIF(client_surface, ''), 'antigravity'), '_', '-'))";

export interface SeriesFilter extends UsageAnalyticsFilter {
  /** Only these people, on top of the scope. */
  userIds?: readonly string[];
  /** Optional provider filter (e.g. `google`, `anthropic`, `openai`). */
  provider?: string;
  /** Optional repository attribution filter. */
  repoSlug?: string;
  /** Optional project attribution filter. */
  projectTag?: string;
  /** Optional workflow type attribution filter. */
  workflowType?: string;
}

/** One group. A column that was not asked for is an empty string. */
export interface SpendGroupRow {
  usageDate: string;
  buId: string;
  teamId: string;
  userId: string;
  servedModel: string;
  clientSurface: string;
  requestCount: number;
  spendUsd: number;
}

export type RequestOutcome =
  | 'answered'
  | 'cheaper'
  | 'stopped'
  | 'protected'
  | 'failed'
  | 'other';

export interface OutcomeGroupRow {
  /** `YYYY-MM-DD`, or the number of hours since the first hour. */
  key: string;
  counts: Record<RequestOutcome, number>;
  p50Ms: number | null;
  p95Ms: number | null;
}

/** Group by local day, or by hour counted from the start of the first hour. */
export type OutcomeGrouping = { by: 'day' } | { by: 'hour'; firstHourMs: number };

export interface WeekHourRow {
  /** 0 is Monday. */
  weekday: number;
  hour: number;
  requestCount: number;
  costUsd: number;
  totalTokens: number;
  p95LatencyMs: number | null;
}

export type PromptLengthTierId = 'le_100k' | '100k_200k' | '200k_272k' | 'gt_272k';

export interface PromptLengthGroupRow {
  bucketId: PromptLengthTierId;
  servedModel: string;
  requestCount: number;
  costUsd: number;
  inputTokens: number;
}

export interface AlertDayThresholdRow {
  usageDate: string;
  thresholdPct: number;
  alertCount: number;
  unacknowledgedCount: number;
}

export interface AnomalyDayRow {
  usageDate: string;
  anomalyCount: number;
  openCount: number;
}

export interface TopupDayStatusRow {
  usageDate: string;
  status: string;
  requestCount: number;
  requestedUsd: number;
  approvedUsd: number;
}

export interface TopupDecisionLatencyRow {
  bucketLabel: string;
  sortOrder: number;
  requestCount: number;
}

export interface FindingFilter {
  sinceIso: string;
  untilIso?: string;
  buId?: string;
  teamId?: string;
  userEmail?: string;
  includeTest?: boolean;
  includeEval?: boolean;
}

export interface FindingGroupRow {
  usageDate: string;
  verdict: ModelArmorVerdict;
  /** The finding names as stored: a JSON list, or names separated by commas. */
  findings: string;
  promptCount: number;
}

export type RecordStampSource = 'alerts' | 'requests';

/** Connected devices that share a system, an app version and how long ago they were last seen. */
export interface ActiveDeviceGroup {
  os: string;
  version: string;
  lastSeen: 'day' | 'week' | 'month' | 'older';
  count: number;
}

/** When a record was made and whom it is about. No amounts, names or reasons. */
export interface RecordStamp {
  id: string;
  eventTs: string;
  scopeType: string;
  scopeId: string;
  userEmail: string | null;
}

export interface SeriesDialect {
  /** SQL for one parameter, given its place in the list of values. */
  placeholder(index: number, type: SeriesParamType): string;
  /** Local day (`YYYY-MM-DD`), hour (0-23) or weekday (0 is Monday) of `event_ts`. */
  localTime(
    part: 'day' | 'hour' | 'weekday',
    timeZone: string | undefined,
    sinceIso: string,
    addParam: AddParam,
  ): string;
  /** Whole hours between a fixed moment, in seconds since 1970, and `event_ts`. */
  hoursSince(startSeconds: number): string;
  /** Leaves out the checks an admin runs when adding a model. */
  excludeModelChecks: string;
  /** A request that prompt protection blocked. */
  protectedRequest: string;
  /** Percentile inside a group. Null when the database needs the ranked form instead. */
  percentile: ((column: string, pct: number) => string) | null;
  /** Literal substring match without LIKE wildcards. */
  contains: (columnSql: string, needleParam: string) => string;
  /** Optional provider filter clause; falls back to model-name inference when omitted. */
  providerClause?: (provider: string, addParam: AddParam) => string;
  /** Optional local day (`YYYY-MM-DD`) expression for an arbitrary timestamp column. */
  localDayForColumn?: (
    columnSql: string,
    timeZone: string | undefined,
    sinceIso: string,
    addParam: AddParam,
  ) => string;
  /** Optional SQL predicate for a boolean column being false (`col = 0` in SQLite, `NOT col` in PG). */
  boolFalse?: (columnSql: string) => string;
  /** Optional SQL expression computing elapsed hours from `startCol` to `endCol`. */
  hoursBetween?: (startCol: string, endCol: string) => string;
}

export type SeriesParamType = 'text' | 'timestamp';
type AddParam = (value: string, type?: SeriesParamType) => string;

export interface SeriesParam {
  value: string;
  type: SeriesParamType;
}

export interface SeriesQuery {
  sql: string;
  params: SeriesParam[];
}

/**
 * Collects values while a statement is written, then numbers them in the order they appear in the
 * text. SQLite reads parameters by position, so the order matters.
 */
function buildQuery(dialect: SeriesDialect, write: (addParam: AddParam) => string): SeriesQuery {
  const collected: SeriesParam[] = [];
  const draft = write((value, type = 'text') => {
    collected.push({ value, type });
    return `{{${collected.length - 1}}}`;
  });
  const params: SeriesParam[] = [];
  const sql = draft.replace(/\{\{(\d+)\}\}/g, (_, at: string) => {
    const param = collected[Number(at)];
    params.push(param);
    return dialect.placeholder(params.length, param.type);
  });
  return { sql, params };
}

/**
 * Fallback provider predicate for tables without an explicit `provider` column (such as BigQuery
 * `inference_usage_events`). Uses standard SQL `LOWER(COALESCE(served_model, '')) LIKE ...`.
 */
function defaultProviderClause(provider: string, addParam: AddParam): string {
  const p = provider.trim().toLowerCase();
  const modelCol = "LOWER(COALESCE(served_model, ''))";
  if (p === 'anthropic') return `${modelCol} LIKE '%claude%'`;
  if (p === 'openai' || p === 'azure_openai') {
    return `(${modelCol} LIKE '%gpt%' OR ${modelCol} LIKE '%o1%' OR ${modelCol} LIKE '%o3%' OR ${modelCol} LIKE '%o4%')`;
  }
  if (p === 'xai') return `${modelCol} LIKE '%grok%'`;
  if (p === 'deepseek') return `${modelCol} LIKE '%deepseek%'`;
  if (p === 'mistral') return `${modelCol} LIKE '%mistral%'`;
  if (p === 'meta') return `${modelCol} LIKE '%llama%'`;
  if (p === 'qwen') return `${modelCol} LIKE '%qwen%'`;
  if (p === 'google') {
    return `(${modelCol} LIKE '%gemini%' OR ${modelCol} LIKE '%palm%' OR ${modelCol} LIKE '%imagen%' OR ${modelCol} LIKE '%veo%' OR (${modelCol} NOT LIKE '%claude%' AND ${modelCol} NOT LIKE '%gpt%' AND ${modelCol} NOT LIKE '%grok%' AND ${modelCol} NOT LIKE '%deepseek%' AND ${modelCol} NOT LIKE '%mistral%' AND ${modelCol} NOT LIKE '%llama%' AND ${modelCol} NOT LIKE '%qwen%'))`;
  }
  return `${modelCol} LIKE ${addParam(`%${p}%`)}`;
}

function isActiveFilterValue(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'all';
}

function usageClauses(dialect: SeriesDialect, filter: SeriesFilter, addParam: AddParam): string {
  const clauses = [`event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`];
  if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
  clauses.push(dialect.excludeModelChecks);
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
  if (isActiveFilterValue(filter.provider)) {
    const provider = filter.provider.trim();
    clauses.push(
      dialect.providerClause
        ? dialect.providerClause(provider, addParam)
        : defaultProviderClause(provider, addParam),
    );
  }
  if (isActiveFilterValue(filter.modelId)) {
    const modelId = filter.modelId.trim();
    clauses.push(`(served_model = ${addParam(modelId)} OR requested_model = ${addParam(modelId)})`);
  }
  if (isActiveFilterValue(filter.clientSurface)) {
    const spellings = clientSurfaceSpellings(filter.clientSurface.trim());
    clauses.push(`${APP_KEY_SQL} IN (${spellings.map((s) => addParam(s)).join(', ')})`);
  }
  if (isActiveFilterValue(filter.repoSlug)) {
    const repo = filter.repoSlug.trim();
    clauses.push(
      repo === 'unattributed'
        ? "(repo_slug IS NULL OR TRIM(repo_slug) = '')"
        : `repo_slug = ${addParam(repo)}`,
    );
  }
  if (isActiveFilterValue(filter.projectTag)) {
    const project = filter.projectTag.trim();
    clauses.push(
      project === 'unattributed'
        ? "(project_tag IS NULL OR TRIM(project_tag) = '')"
        : `project_tag = ${addParam(project)}`,
    );
  }
  if (isActiveFilterValue(filter.workflowType)) {
    const wf = filter.workflowType.trim();
    clauses.push(
      wf === 'unattributed'
        ? "(workflow_type IS NULL OR TRIM(workflow_type) = '')"
        : `workflow_type = ${addParam(wf)}`,
    );
  }
  return clauses.join('\n           AND ');
}

const SPEND_GROUP_COLUMNS: Record<Exclude<SpendGroupKey, 'day'>, string> = {
  bu: 'bu_id',
  team: 'team_id',
  user: 'user_id',
  model: 'served_model',
  app: 'client_surface',
};

/** Settled cost and number of requests for each combination of the chosen columns. */
export function spendGroupsQuery(
  dialect: SeriesDialect,
  table: string,
  filter: SeriesFilter,
  groupBy: readonly SpendGroupKey[],
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const columns = groupBy.map((key) =>
      key === 'day'
        ? `${dialect.localTime('day', timeZone, filter.sinceIso, addParam)} AS usage_date`
        : `${SPEND_GROUP_COLUMNS[key]} AS ${SPEND_GROUP_COLUMNS[key]}`,
    );
    const select = [
      ...columns,
      'COUNT(*) AS req_count',
      'SUM(COALESCE(estimated_usd, 0)) AS spend_usd',
    ].join(',\n                ');
    const groups = groupBy.map((_, i) => String(i + 1)).join(', ');
    return `SELECT ${select}
         FROM ${table}
         WHERE ${usageClauses(dialect, filter, addParam)}${groups ? `\n         GROUP BY ${groups}` : ''}`;
  });
}

/** Daily settled spend grouped by served model (`spend_by_model_day`). */
export function spendByModelDayQuery(
  dialect: SeriesDialect,
  table: string,
  filter: SeriesFilter,
  timeZone?: string,
): SeriesQuery {
  return spendGroupsQuery(dialect, table, filter, ['day', 'model'], timeZone);
}

/**
 * Counts every request once. The gateway marks each request it refuses as BLOCK, so any other
 * 4xx status came from the model or the caller: it was neither answered nor stopped by a budget.
 */
function outcomeSql(dialect: SeriesDialect): string {
  return `CASE
                  WHEN COALESCE(http_status, 200) >= 500 THEN 'failed'
                  WHEN ${dialect.protectedRequest} THEN 'protected'
                  WHEN COALESCE(budget_action, 'ALLOW') = 'BLOCK' THEN 'stopped'
                  WHEN COALESCE(http_status, 200) >= 400 THEN 'other'
                  WHEN COALESCE(budget_action, 'ALLOW') = 'DOWNGRADE' THEN 'cheaper'
                  ELSE 'answered'
                END`;
}

const OUTCOMES: readonly RequestOutcome[] = [
  'answered',
  'cheaper',
  'stopped',
  'protected',
  'failed',
  'other',
];

/**
 * Outcomes and response times for each day or hour. A refusal takes a few milliseconds, so the times
 * leave refused requests out: they would make a slow model look fast.
 */
export function outcomesQuery(
  dialect: SeriesDialect,
  table: string,
  filter: SeriesFilter,
  grouping: OutcomeGrouping,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const key =
      grouping.by === 'day'
        ? dialect.localTime('day', timeZone, filter.sinceIso, addParam)
        : dialect.hoursSince(Math.floor(grouping.firstHourMs / 1000));
    const requests = `SELECT ${key} AS bucket,
                ${outcomeSql(dialect)} AS outcome,
                CASE WHEN latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'
                     THEN latency_ms END AS ms
         FROM ${table}
         WHERE ${usageClauses(dialect, filter, addParam)}`;
    const counts = OUTCOMES.map(
      (o) => `SUM(CASE WHEN outcome = '${o}' THEN 1 ELSE 0 END) AS ${o}_count`,
    ).join(',\n              ');
    const { percentile } = dialect;
    if (percentile) {
      return `SELECT bucket,
              ${counts},
              ${percentile('ms', 50)} AS p50_ms,
              ${percentile('ms', 95)} AS p95_ms
       FROM (
         ${requests}
       ) requests
       GROUP BY bucket`;
    }
    const ranked = (pct: number) =>
      `MAX(CASE WHEN ms_rank = (ms_count * ${pct} + 99) / 100 THEN ms END)`;
    return `SELECT bucket,
              ${counts},
              ${ranked(50)} AS p50_ms,
              ${ranked(95)} AS p95_ms
       FROM (
         SELECT bucket, outcome, ms,
                ROW_NUMBER() OVER (PARTITION BY bucket ORDER BY ms IS NULL, ms) AS ms_rank,
                COUNT(ms) OVER (PARTITION BY bucket) AS ms_count
         FROM (
         ${requests}
         ) requests
       ) ranked
       GROUP BY bucket`;
  });
}

/**
 * Requests, settled cost, total tokens and p95 latency for each local weekday and hour.
 * At most 168 rows (7x24).
 */
export function weekHoursQuery(
  dialect: SeriesDialect,
  table: string,
  filter: SeriesFilter,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const inner = `SELECT ${dialect.localTime('weekday', timeZone, filter.sinceIso, addParam)} AS week_day,
                ${dialect.localTime('hour', timeZone, filter.sinceIso, addParam)} AS hr,
                COALESCE(estimated_usd, 0) AS estimated_usd,
                COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0) AS total_tokens,
                CASE WHEN latency_ms > 0 AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'
                     THEN latency_ms END AS ms
         FROM ${table}
         WHERE ${usageClauses(dialect, filter, addParam)}`;
    const { percentile } = dialect;
    if (percentile) {
      return `SELECT week_day, hr,
              COUNT(*) AS req_count,
              COALESCE(SUM(estimated_usd), 0) AS cost_usd,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              ${percentile('ms', 95)} AS p95_latency_ms
       FROM (
         ${inner}
       ) wh
       GROUP BY week_day, hr`;
    }
    return `SELECT week_day, hr,
            COUNT(*) AS req_count,
            COALESCE(SUM(estimated_usd), 0) AS cost_usd,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            MAX(CASE WHEN ms_rank = (ms_count * 95 + 99) / 100 THEN ms END) AS p95_latency_ms
     FROM (
       SELECT week_day, hr, estimated_usd, total_tokens, ms,
              ROW_NUMBER() OVER (PARTITION BY week_day, hr ORDER BY ms IS NULL, ms) AS ms_rank,
              COUNT(ms) OVER (PARTITION BY week_day, hr) AS ms_count
       FROM (
         ${inner}
       ) wh
     ) ranked
     GROUP BY week_day, hr`;
  });
}

/**
 * Prompt-length distribution across the 4 long-context pricing tiers (`<=100k`, `100k-200k`,
 * `200k-272k`, `>272k`), grouped with `served_model` so per-model long-context surcharges can
 * be computed accurately without scanning raw requests.
 */
export function promptLengthsQuery(
  dialect: SeriesDialect,
  table: string,
  filter: SeriesFilter,
): SeriesQuery {
  return buildQuery(
    dialect,
    (addParam) => `SELECT
                CASE
                  WHEN COALESCE(input_tokens, 0) > 272000 THEN 'gt_272k'
                  WHEN COALESCE(input_tokens, 0) > 200000 THEN '200k_272k'
                  WHEN COALESCE(input_tokens, 0) > 100000 THEN '100k_200k'
                  ELSE 'le_100k'
                END AS bucket_id,
                COALESCE(served_model, '') AS served_model,
                COUNT(*) AS req_count,
                COALESCE(SUM(estimated_usd), 0) AS cost_usd,
                COALESCE(SUM(input_tokens), 0) AS input_tokens
         FROM ${table}
         WHERE ${usageClauses(dialect, filter, addParam)}
         GROUP BY 1, 2`,
  );
}

/** Scope clauses shared by `budget_alerts`, `finops_anomalies`, and `topup_requests`. */
function scopeEntityClauses(
  filter: Pick<SeriesFilter, 'buId' | 'teamId' | 'userId'>,
  addParam: AddParam,
  options: { includeUserEmail?: boolean; includeRequesterUserId?: boolean },
): string[] {
  const clauses: string[] = [];
  if (filter.userId) {
    const parts = [`(scope_type LIKE 'user%' AND scope_id = ${addParam(filter.userId)})`];
    if (options.includeUserEmail) {
      parts.push(
        `(user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE CAST(user_id AS TEXT) = ${addParam(filter.userId)}))`,
      );
    }
    if (options.includeRequesterUserId) {
      parts.push(`CAST(requester_user_id AS TEXT) = ${addParam(filter.userId)}`);
    }
    clauses.push(`(${parts.join(' OR ')})`);
  } else if (filter.teamId) {
    const parts = [
      `(scope_type LIKE 'team%' AND scope_id = ${addParam(filter.teamId)})`,
      `(scope_type LIKE 'user%' AND scope_id IN (SELECT CAST(user_id AS TEXT) FROM users WHERE team_id = ${addParam(filter.teamId)}))`,
    ];
    if (options.includeUserEmail) {
      parts.push(
        `(user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE team_id = ${addParam(filter.teamId)}))`,
      );
    }
    if (options.includeRequesterUserId) {
      parts.push(
        `CAST(requester_user_id AS TEXT) IN (SELECT CAST(user_id AS TEXT) FROM users WHERE team_id = ${addParam(filter.teamId)})`,
      );
    }
    clauses.push(`(${parts.join(' OR ')})`);
  } else if (filter.buId) {
    const parts = [
      `(scope_type LIKE 'bu%' AND scope_id = ${addParam(filter.buId)})`,
      `(scope_type LIKE 'team%' AND scope_id IN (SELECT team_id FROM teams WHERE bu_id = ${addParam(filter.buId)}))`,
      `(scope_type LIKE 'user%' AND scope_id IN (SELECT CAST(user_id AS TEXT) FROM users WHERE bu_id = ${addParam(filter.buId)}))`,
    ];
    if (options.includeUserEmail) {
      parts.push(
        `(user_email IS NOT NULL AND LOWER(user_email) IN (SELECT LOWER(email) FROM users WHERE bu_id = ${addParam(filter.buId)}))`,
      );
    }
    if (options.includeRequesterUserId) {
      parts.push(
        `CAST(requester_user_id AS TEXT) IN (SELECT CAST(user_id AS TEXT) FROM users WHERE bu_id = ${addParam(filter.buId)})`,
      );
    }
    clauses.push(`(${parts.join(' OR ')})`);
  }
  return clauses;
}

function dayExprForColumn(
  dialect: SeriesDialect,
  columnSql: string,
  timeZone: string | undefined,
  sinceIso: string,
  addParam: AddParam,
): string {
  if (dialect.localDayForColumn) {
    return dialect.localDayForColumn(columnSql, timeZone, sinceIso, addParam);
  }
  if (columnSql === 'event_ts') {
    return dialect.localTime('day', timeZone, sinceIso, addParam);
  }
  return `substr(${columnSql}, 1, 10)`;
}

/** Push-down budget alerts grouped by local day and threshold percentage (`alerts_by_day`). */
export function alertsByDayQuery(
  dialect: SeriesDialect,
  filter: SeriesFilter,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const day = dayExprForColumn(dialect, 'event_ts', timeZone, filter.sinceIso, addParam);
    const clauses = [`event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`];
    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
    clauses.push(...scopeEntityClauses(filter, addParam, { includeUserEmail: true }));
    const isUnack = dialect.boolFalse ? dialect.boolFalse('acknowledged') : 'COALESCE(acknowledged, 0) = 0';
    return `SELECT ${day} AS usage_date,
                COALESCE(threshold_pct, 0) AS threshold_pct,
                COUNT(*) AS alert_count,
                SUM(CASE WHEN ${isUnack} THEN 1 ELSE 0 END) AS unack_count
         FROM budget_alerts
         WHERE ${clauses.join('\n           AND ')}
         GROUP BY 1, 2`;
  });
}

/** Push-down FinOps anomalies grouped by local day (`alerts_by_day`). */
export function anomaliesByDayQuery(
  dialect: SeriesDialect,
  filter: SeriesFilter,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const day = dayExprForColumn(dialect, 'detected_at', timeZone, filter.sinceIso, addParam);
    const clauses = [`detected_at >= ${addParam(filter.sinceIso, 'timestamp')}`];
    if (filter.untilIso) clauses.push(`detected_at < ${addParam(filter.untilIso, 'timestamp')}`);
    clauses.push(...scopeEntityClauses(filter, addParam, {}));
    return `SELECT ${day} AS usage_date,
                COUNT(*) AS anomaly_count,
                SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count
         FROM finops_anomalies
         WHERE ${clauses.join('\n           AND ')}
         GROUP BY 1`;
  });
}

/** Push-down top-up requests grouped by local day and status (`topups_by_day`). */
export function topupsByDayQuery(
  dialect: SeriesDialect,
  filter: SeriesFilter,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const day = dayExprForColumn(dialect, 'created_at', timeZone, filter.sinceIso, addParam);
    const clauses = [`created_at >= ${addParam(filter.sinceIso, 'timestamp')}`];
    if (filter.untilIso) clauses.push(`created_at < ${addParam(filter.untilIso, 'timestamp')}`);
    clauses.push(...scopeEntityClauses(filter, addParam, { includeRequesterUserId: true }));
    return `SELECT ${day} AS usage_date,
                COALESCE(status, 'pending') AS status,
                COUNT(*) AS req_count,
                COALESCE(SUM(requested_usd), 0) AS requested_usd,
                COALESCE(SUM(CASE WHEN status = 'approved' THEN COALESCE(approved_usd, requested_usd) ELSE 0 END), 0) AS approved_usd
         FROM topup_requests
         WHERE ${clauses.join('\n           AND ')}
         GROUP BY 1, 2`;
  });
}

/** Push-down top-up decision latency histogram (`topups_by_day`). */
export function topupDecisionLatencyQuery(
  dialect: SeriesDialect,
  filter: SeriesFilter,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const clauses = [
      `created_at >= ${addParam(filter.sinceIso, 'timestamp')}`,
      'decided_at IS NOT NULL',
    ];
    if (filter.untilIso) clauses.push(`created_at < ${addParam(filter.untilIso, 'timestamp')}`);
    clauses.push(...scopeEntityClauses(filter, addParam, { includeRequesterUserId: true }));
    const hrs = dialect.hoursBetween
      ? dialect.hoursBetween('created_at', 'decided_at')
      : "(CAST(strftime('%s', decided_at) AS REAL) - CAST(strftime('%s', created_at) AS REAL)) / 3600.0";
    return `SELECT
                CASE
                  WHEN (${hrs}) < 1 THEN '< 1h'
                  WHEN (${hrs}) < 4 THEN '1h - 4h'
                  WHEN (${hrs}) < 24 THEN '4h - 24h'
                  WHEN (${hrs}) < 72 THEN '1d - 3d'
                  ELSE '> 3d'
                END AS bucket_label,
                CASE
                  WHEN (${hrs}) < 1 THEN 1
                  WHEN (${hrs}) < 4 THEN 2
                  WHEN (${hrs}) < 24 THEN 3
                  WHEN (${hrs}) < 72 THEN 4
                  ELSE 5
                END AS sort_order,
                COUNT(*) AS req_count
         FROM topup_requests
         WHERE ${clauses.join('\n           AND ')}
         GROUP BY 1, 2
         ORDER BY 2 ASC`;
  });
}

/**
 * Prompts with a finding for each day. Reads the names of the findings only, never the text.
 * `findingsColumn` is written by the caller, because the databases store the list differently.
 */
export function findingsQuery(
  dialect: SeriesDialect,
  table: string,
  findingsColumn: string,
  filter: FindingFilter,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const day = dialect.localTime('day', timeZone, filter.sinceIso, addParam);
    const clauses = [`event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`];
    if (filter.untilIso) clauses.push(`event_ts < ${addParam(filter.untilIso, 'timestamp')}`);
    clauses.push(`model_armor_verdict IN ('MASKED', 'BLOCKED')`);
    // FALSE is valid across SQLite (3.23+, where FALSE = 0), PostgreSQL, and BigQuery.
    if (!filter.includeTest) clauses.push('COALESCE(is_test, FALSE) = FALSE');
    if (!filter.includeEval) clauses.push('COALESCE(is_eval, FALSE) = FALSE');
    if (filter.buId) clauses.push(`bu_id = ${addParam(filter.buId)}`);
    if (filter.teamId) clauses.push(`team_id = ${addParam(filter.teamId)}`);
    if (filter.userEmail) {
      clauses.push(`LOWER(user_email) = ${addParam(filter.userEmail.toLowerCase())}`);
    }
    return `SELECT ${day} AS usage_date,
                model_armor_verdict AS verdict,
                ${findingsColumn} AS findings,
                COUNT(*) AS prompt_count
         FROM ${table}
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, 2, 3`;
  });
}

/** `action` belongs to a kind of change. The beginnings are fixed names, so they need no parameters. */
export function adminChangeKindClause(kind: AdminChangeKind): string {
  const { exclude, prefixes } = adminChangeKindPrefixes(kind);
  return `${exclude ? 'NOT ' : ''}(${prefixes.map((p) => `action LIKE '${p}%'`).join(' OR ')})`;
}

/** Admin changes for each local day, action and person. A unit has the same changes as in the list. */
export function adminChangesQuery(
  dialect: SeriesDialect,
  filter: { sinceIso: string; untilIso: string; buId?: string },
  timeZone?: string,
): SeriesQuery {
  return buildQuery(dialect, (addParam) => {
    const day = dialect.localTime('day', timeZone, filter.sinceIso, addParam);
    const clauses = [
      `event_ts >= ${addParam(filter.sinceIso, 'timestamp')}`,
      `event_ts < ${addParam(filter.untilIso, 'timestamp')}`,
    ];
    if (filter.buId) {
      const { buId } = filter;
      const inUnit = `(SELECT user_id FROM users WHERE bu_id = ${addParam(buId)})`;
      const mentions = `"buId":"${buId}"`;
      clauses.push(
        `(bu_id = ${addParam(buId)}
          OR (target_type = 'bu' AND target_id = ${addParam(buId)})
          OR (target_type = 'team' AND target_id IN (SELECT team_id FROM teams WHERE bu_id = ${addParam(buId)}))
          OR (target_type = 'user' AND target_id IN (SELECT CAST(user_id AS TEXT) FROM users WHERE bu_id = ${addParam(buId)}))
          OR (target_type = 'enrolled_device' AND target_id IN (SELECT device_id FROM enrolled_devices WHERE user_id IN ${inUnit}))
          OR (target_type = 'issued_key' AND target_id IN (SELECT CAST(key_id AS TEXT) FROM issued_keys WHERE user_id IN ${inUnit}))
          OR ${dialect.contains("COALESCE(after_json, '')", addParam(mentions))}
          OR ${dialect.contains("COALESCE(before_json, '')", addParam(mentions))})`,
      );
    }
    return `SELECT ${day} AS usage_date, action, LOWER(actor_email) AS actor_email, COUNT(*) AS change_count
         FROM admin_audit_events
         WHERE ${clauses.join(' AND ')}
         GROUP BY 1, 2, 3`;
  });
}

export interface AdminChangeGroupRow {
  usageDate: string;
  action: string;
  actorEmail: string;
  changeCount: number;
}

export function mapAdminChangeGroup(r: Record<string, unknown>): AdminChangeGroupRow {
  return {
    usageDate: String(r.usage_date),
    action: String(r.action),
    actorEmail: String(r.actor_email),
    changeCount: Number(r.change_count),
  };
}

/** Budget alerts or budget requests made in a period, newest first. */
export function recordStampsQuery(
  dialect: SeriesDialect,
  source: RecordStampSource,
  filter: { sinceIso: string; untilIso: string },
): SeriesQuery {
  const [table, id, ts, email] =
    source === 'alerts'
      ? ['budget_alerts', 'alert_id', 'event_ts', 'user_email']
      : ['topup_requests', 'request_id', 'created_at', 'NULL'];
  return buildQuery(
    dialect,
    (addParam) => `SELECT ${id} AS id, ${ts} AS event_ts, scope_type, scope_id, ${email} AS user_email
         FROM ${table}
         WHERE ${ts} >= ${addParam(filter.sinceIso, 'timestamp')}
           AND ${ts} < ${addParam(filter.untilIso, 'timestamp')}
         ORDER BY 2 DESC`,
  );
}

// ---------------------------------------------------------------------------
// Row Mappers & Series Builders
// ---------------------------------------------------------------------------

type RawRow = Record<string, unknown>;

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const optionalNum = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : num(v);
const roundUsd = (usd: number): number => Number(Math.max(0, usd).toFixed(6));

export function toSpendGroups(rows: readonly RawRow[]): SpendGroupRow[] {
  return rows.map((r) => ({
    usageDate: text(r.usage_date),
    buId: text(r.bu_id),
    teamId: text(r.team_id),
    userId: text(r.user_id),
    servedModel: text(r.served_model),
    clientSurface: text(r.client_surface),
    requestCount: num(r.req_count),
    spendUsd: Math.max(0, num(r.spend_usd)),
  }));
}

export function toOutcomeGroups(rows: readonly RawRow[]): OutcomeGroupRow[] {
  return rows.map((r) => ({
    key: text(r.bucket),
    counts: Object.fromEntries(OUTCOMES.map((o) => [o, num(r[`${o}_count`])])) as Record<
      RequestOutcome,
      number
    >,
    p50Ms: optionalNum(r.p50_ms),
    p95Ms: optionalNum(r.p95_ms),
  }));
}

export function toWeekHours(rows: readonly RawRow[]): WeekHourRow[] {
  return rows.map((r) => ({
    weekday: num(r.week_day),
    hour: num(r.hr),
    requestCount: num(r.req_count),
    costUsd: Math.max(0, num(r.cost_usd)),
    totalTokens: Math.max(0, Math.round(num(r.total_tokens))),
    p95LatencyMs: optionalNum(r.p95_latency_ms),
  }));
}

export function toPromptLengthGroups(rows: readonly RawRow[]): PromptLengthGroupRow[] {
  return rows.map((r) => {
    const rawId = text(r.bucket_id);
    const bucketId: PromptLengthTierId =
      rawId === 'gt_272k' || rawId === '200k_272k' || rawId === '100k_200k'
        ? rawId
        : 'le_100k';
    return {
      bucketId,
      servedModel: text(r.served_model),
      requestCount: Math.max(0, Math.round(num(r.req_count))),
      costUsd: Math.max(0, num(r.cost_usd)),
      inputTokens: Math.max(0, Math.round(num(r.input_tokens))),
    };
  });
}

export function toAlertDayThresholdRows(rows: readonly RawRow[]): AlertDayThresholdRow[] {
  return rows.map((r) => ({
    usageDate: text(r.usage_date),
    thresholdPct: Math.round(num(r.threshold_pct)),
    alertCount: Math.max(0, Math.round(num(r.alert_count))),
    unacknowledgedCount: Math.max(0, Math.round(num(r.unack_count))),
  }));
}

export function toAnomalyDayRows(rows: readonly RawRow[]): AnomalyDayRow[] {
  return rows.map((r) => ({
    usageDate: text(r.usage_date),
    anomalyCount: Math.max(0, Math.round(num(r.anomaly_count))),
    openCount: Math.max(0, Math.round(num(r.open_count))),
  }));
}

export function toTopupDayStatusRows(rows: readonly RawRow[]): TopupDayStatusRow[] {
  return rows.map((r) => ({
    usageDate: text(r.usage_date),
    status: text(r.status) || 'pending',
    requestCount: Math.max(0, Math.round(num(r.req_count))),
    requestedUsd: Math.max(0, num(r.requested_usd)),
    approvedUsd: Math.max(0, num(r.approved_usd)),
  }));
}

export function toTopupDecisionLatencyRows(rows: readonly RawRow[]): TopupDecisionLatencyRow[] {
  return rows.map((r) => ({
    bucketLabel: text(r.bucket_label),
    sortOrder: Math.round(num(r.sort_order)),
    requestCount: Math.max(0, Math.round(num(r.req_count))),
  }));
}

export function toFindingGroups(rows: readonly RawRow[]): FindingGroupRow[] {
  return rows.map((r) => ({
    usageDate: text(r.usage_date),
    verdict: text(r.verdict) as ModelArmorVerdict,
    findings: text(r.findings),
    promptCount: num(r.prompt_count),
  }));
}

const PROMPT_TIER_META: ReadonlyArray<{
  id: PromptLengthTierId;
  label: string;
  minExclusiveTokens: number;
}> = [
  { id: 'le_100k', label: '<= 100k', minExclusiveTokens: 0 },
  { id: '100k_200k', label: '100k-200k', minExclusiveTokens: 100_000 },
  { id: '200k_272k', label: '200k-272k', minExclusiveTokens: 200_000 },
  { id: 'gt_272k', label: '> 272k', minExclusiveTokens: 272_000 },
];

/**
 * Turns grouped prompt-length rows into a backwards-compatible `PromptLengths` response with both
 * legacy 2-tier `buckets` (`under_100k` / `over_100k`) and 4-tier `granularBuckets` with
 * per-model long-context surcharge estimates.
 */
export function buildPromptLengthsFromGroups(
  rows: readonly PromptLengthGroupRow[],
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): PromptLengths {
  const tierTotals = new Map<
    PromptLengthTierId,
    { requests: number; costUsd: number; surchargeUsd: number }
  >(PROMPT_TIER_META.map((t) => [t.id, { requests: 0, costUsd: 0, surchargeUsd: 0 }]));

  let pastReqs = 0;
  let pastUsd = 0;

  for (const row of rows) {
    const tier = tierTotals.get(row.bucketId)!;
    tier.requests += row.requestCount;
    tier.costUsd += row.costUsd;

    const resolved = resolveModelAlias(row.servedModel);
    const pricing = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
    const mult = pricing?.longContextMultiplier ?? 1;
    const threshold = pricing?.longContextThreshold ?? 0;

    if (mult > 1 && threshold > 0) {
      const meta = PROMPT_TIER_META.find((t) => t.id === row.bucketId)!;
      const exceeds =
        meta.minExclusiveTokens >= threshold ||
        (threshold <= 100_000 && row.bucketId !== 'le_100k') ||
        (threshold <= 200_000 && (row.bucketId === '200k_272k' || row.bucketId === 'gt_272k')) ||
        (threshold <= 272_000 && row.bucketId === 'gt_272k');
      if (exceeds) {
        const surcharge = row.costUsd * ((mult - 1) / mult);
        tier.surchargeUsd += surcharge;
        pastReqs += row.requestCount;
        pastUsd += row.costUsd;
      }
    }
  }

  const granularBuckets: PromptLengthGranularBucket[] = PROMPT_TIER_META.map((t) => {
    const agg = tierTotals.get(t.id)!;
    return {
      id: t.id,
      label: t.label,
      requests: agg.requests,
      costUsd: roundUsd(agg.costUsd),
      surchargeUsd: roundUsd(agg.surchargeUsd),
    };
  });

  const under = tierTotals.get('le_100k')!;
  const overReqs =
    tierTotals.get('100k_200k')!.requests +
    tierTotals.get('200k_272k')!.requests +
    tierTotals.get('gt_272k')!.requests;
  const overUsd =
    tierTotals.get('100k_200k')!.costUsd +
    tierTotals.get('200k_272k')!.costUsd +
    tierTotals.get('gt_272k')!.costUsd;
  const overSurcharge =
    tierTotals.get('100k_200k')!.surchargeUsd +
    tierTotals.get('200k_272k')!.surchargeUsd +
    tierTotals.get('gt_272k')!.surchargeUsd;

  return {
    buckets: [
      {
        id: 'under_100k',
        label: 'Up to 100,000 tokens',
        requests: under.requests,
        costUsd: roundUsd(under.costUsd),
        surchargeUsd: 0,
      },
      {
        id: 'over_100k',
        label: 'Over 100,000 tokens',
        requests: overReqs,
        costUsd: roundUsd(overUsd),
        surchargeUsd: roundUsd(overSurcharge),
      },
    ],
    pastPriceStep: { requests: pastReqs, costUsd: roundUsd(pastUsd) },
    granularBuckets,
  };
}

function inferProviderName(modelId: string, catalogById: ReadonlyMap<string, ModelCatalogEntry>): string {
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

export function buildSpendByModelDaySeries(
  rows: readonly SpendGroupRow[],
  days: readonly string[],
  catalogById: ReadonlyMap<string, ModelCatalogEntry>,
): SpendByModelDaySeries {
  const dayList = [...days];
  const byModel = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.spendUsd <= 0) continue;
    const modelId = resolveModelAlias(r.servedModel || 'unknown');
    let dayMap = byModel.get(modelId);
    if (!dayMap) byModel.set(modelId, (dayMap = new Map()));
    dayMap.set(r.usageDate, (dayMap.get(r.usageDate) ?? 0) + r.spendUsd);
  }
  const models = [...byModel.entries()]
    .map(([modelId, dayMap]) => {
      const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
      const dailyUsd = dayList.map((d) => roundUsd(dayMap.get(d) ?? 0));
      const totalUsd = roundUsd(dailyUsd.reduce((acc, v) => acc + v, 0));
      return {
        modelId,
        displayName: entry?.displayName ?? modelId,
        provider: inferProviderName(modelId, catalogById),
        totalUsd,
        dailyUsd,
      };
    })
    .filter((m) => m.totalUsd > 0)
    .sort((a, b) => b.totalUsd - a.totalUsd);

  return { days: dayList, models };
}

export function buildAlertsByDaySeries(
  alertRows: readonly AlertDayThresholdRow[],
  anomalyRows: readonly AnomalyDayRow[],
  days: readonly string[],
): AlertsByDaySeries {
  const dayList = [...days];
  const dayIdx = new Map(dayList.map((d, i) => [d, i]));
  const budgetAlerts = dayList.map(() => 0);
  const anomalies = dayList.map(() => 0);
  const byThresholdMap = new Map<number, number>();
  let totalAlerts = 0;
  let unacknowledgedAlerts = 0;
  let totalAnomalies = 0;
  let openAnomalies = 0;

  for (const r of alertRows) {
    totalAlerts += r.alertCount;
    unacknowledgedAlerts += r.unacknowledgedCount;
    byThresholdMap.set(r.thresholdPct, (byThresholdMap.get(r.thresholdPct) ?? 0) + r.alertCount);
    const idx = dayIdx.get(r.usageDate);
    if (idx !== undefined) budgetAlerts[idx] += r.alertCount;
  }
  for (const r of anomalyRows) {
    totalAnomalies += r.anomalyCount;
    openAnomalies += r.openCount;
    const idx = dayIdx.get(r.usageDate);
    if (idx !== undefined) anomalies[idx] += r.anomalyCount;
  }

  const byThreshold = [...byThresholdMap.entries()]
    .map(([pct, count]) => ({ pct, count }))
    .sort((a, b) => a.pct - b.pct);

  return {
    days: dayList,
    budgetAlerts,
    anomalies,
    totalAlerts,
    totalAnomalies,
    unacknowledgedAlerts,
    openAnomalies,
    byThreshold,
  };
}

export function buildTopupsByDaySeries(
  dayRows: readonly TopupDayStatusRow[],
  latencyRows: readonly TopupDecisionLatencyRow[],
  days: readonly string[],
): TopupsByDaySeries {
  const dayList = [...days];
  const dayIdx = new Map(dayList.map((d, i) => [d, i]));
  const approvedCount = dayList.map(() => 0);
  const deniedCount = dayList.map(() => 0);
  const pendingCount = dayList.map(() => 0);
  const requestedUsd = dayList.map(() => 0);
  const approvedUsd = dayList.map(() => 0);
  const statusCounts: Record<string, number> = {};
  let totalCount = 0;

  for (const r of dayRows) {
    totalCount += r.requestCount;
    statusCounts[r.status] = (statusCounts[r.status] ?? 0) + r.requestCount;
    const idx = dayIdx.get(r.usageDate);
    if (idx !== undefined) {
      if (r.status === 'approved') approvedCount[idx] += r.requestCount;
      else if (r.status === 'rejected') deniedCount[idx] += r.requestCount;
      else if (r.status === 'pending') pendingCount[idx] += r.requestCount;
      requestedUsd[idx] = roundUsd(requestedUsd[idx] + r.requestedUsd);
      approvedUsd[idx] = roundUsd(approvedUsd[idx] + r.approvedUsd);
    }
  }

  const decisionLatencyBuckets = [...latencyRows]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((r) => ({ label: r.bucketLabel, count: r.requestCount }));

  return {
    days: dayList,
    approvedCount,
    deniedCount,
    pendingCount,
    requestedUsd,
    approvedUsd,
    totalCount,
    statusCounts,
    decisionLatencyBuckets,
  };
}
