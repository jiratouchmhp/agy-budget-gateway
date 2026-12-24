/**
 * Grouped queries behind `GET /api/v1/analytics/series`.
 *
 * The wording is the same for SQLite, PostgreSQL and BigQuery. What differs (parameters, dates and
 * percentiles) sits in a small `SeriesDialect` next to each database. Every query groups in the
 * database and returns a few hundred rows at most, however many requests or people there are.
 */
import { adminChangeKindPrefixes, type AdminChangeKind, type ModelArmorVerdict } from '@agy/shared';
import type { UsageAnalyticsFilter } from './repository.js';

export type SpendGroupKey = 'day' | 'bu' | 'team' | 'user' | 'model' | 'app';

/** The app of a request, written the way `clientSurfaceSpellings` writes it. Works in every database. */
export const APP_KEY_SQL =
  "LOWER(REPLACE(COALESCE(NULLIF(client_surface, ''), 'antigravity'), '_', '-'))";

export interface SeriesFilter extends UsageAnalyticsFilter {
  /** Only these people, on top of the scope. */
  userIds?: readonly string[];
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
}

export interface FindingFilter {
  sinceIso: string;
  untilIso?: string;
  buId?: string;
  teamId?: string;
  userEmail?: string;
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

/** Number of requests for each local weekday and hour. At most 168 rows. */
export function weekHoursQuery(
  dialect: SeriesDialect,
  table: string,
  filter: SeriesFilter,
  timeZone?: string,
): SeriesQuery {
  return buildQuery(
    dialect,
    (addParam) => `SELECT ${dialect.localTime('weekday', timeZone, filter.sinceIso, addParam)} AS week_day,
                ${dialect.localTime('hour', timeZone, filter.sinceIso, addParam)} AS hr,
                COUNT(*) AS req_count
         FROM ${table}
         WHERE ${usageClauses(dialect, filter, addParam)}
         GROUP BY 1, 2`,
  );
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
// Rows
// ---------------------------------------------------------------------------

type RawRow = Record<string, unknown>;

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const optionalNum = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : num(v);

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
