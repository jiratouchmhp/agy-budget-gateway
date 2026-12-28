/**
 * Grouped reads behind the line charts that follow one thing through a few ordered steps:
 * a model through its effort levels, sessions through their length, a team through its months.
 * Everything is grouped in the database, so the answer stays small for any number of people.
 */
import { resolveModelAlias, type DeepDiveFilter } from '@agy/shared';
import { buildQuery, finopsWhereClauses, type DeepDiveDbAdapter } from './deepDiveQueries.js';

export interface ModelEffortRow {
  modelId: string;
  /** Null when the request did not say, or was made before effort was recorded. */
  effort: string | null;
  requestCount: number;
  avgCostUsd: number;
  avgTokens: number;
  typicalMs: number;
}

export interface SessionLengthRow {
  modelId: string;
  bucket: number;
  sessions: number;
  totalTurns: number;
  totalUsd: number;
}

export interface ScopeMonthRow {
  scopeId: string;
  month: string;
  activeUsers: number;
  totalUsd: number;
}

export interface DaySpendRow {
  day: string;
  totalUsd: number;
}

export interface MonthStart {
  month: string;
  startIso: string;
}

export const SESSION_LENGTH_BUCKETS = [
  { from: 1, to: 1, label: '1 turn' },
  { from: 2, to: 5, label: '2 to 5' },
  { from: 6, to: 10, label: '6 to 10' },
  { from: 11, to: 20, label: '11 to 20' },
  { from: 21, to: 50, label: '21 to 50' },
  { from: 51, to: null, label: 'Over 50' },
] as const;

type Raw = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

/** Answered requests only, so a refusal in a few milliseconds does not make a model look fast. */
export const ANSWERED_SQL = `COALESCE(http_status, 200) BETWEEN 200 AND 299
          AND COALESCE(latency_ms, 0) > 0
          AND COALESCE(budget_action, 'ALLOW') <> 'BLOCK'`;

/** `gemini-x-high` at effort `high` is the same model as `gemini-x`. */
export const BASE_MODEL_SQL = `CASE WHEN effort_key IS NOT NULL AND LOWER(served_model) LIKE '%-' || effort_key
             THEN SUBSTR(served_model, 1, LENGTH(served_model) - LENGTH(effort_key) - 1)
             ELSE served_model END`;

const TOKENS_SQL =
  'COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(thinking_tokens, 0)';

export function modelEffortSql(where: string): string {
  return `
      WITH ev AS (
        SELECT served_model, NULLIF(LOWER(TRIM(effort)), '') AS effort_key, latency_ms,
               COALESCE(estimated_usd, 0) AS usd, ${TOKENS_SQL} AS tokens
        FROM finops_events
        WHERE ${where}
          AND ${ANSWERED_SQL}
      ),
      named AS (
        SELECT ${BASE_MODEL_SQL} AS model_key, effort_key, latency_ms, usd, tokens
        FROM ev
      ),
      ranked AS (
        SELECT model_key, effort_key, latency_ms, usd, tokens,
               ROW_NUMBER() OVER (PARTITION BY model_key, effort_key ORDER BY latency_ms) AS rn,
               COUNT(*) OVER (PARTITION BY model_key, effort_key) AS cnt
        FROM named
      )
      SELECT model_key, effort_key, COUNT(*) AS req_cnt, AVG(usd) AS avg_usd, AVG(tokens) AS avg_tokens,
             MAX(CASE WHEN rn * 2 >= cnt AND (rn - 1) * 2 < cnt THEN latency_ms END) AS typical_ms
      FROM ranked
      GROUP BY model_key, effort_key
      ORDER BY req_cnt DESC
      LIMIT 200
    `;
}

/** The same text runs on SQLite, PostgreSQL and BigQuery. */
export function sessionLengthSql(table: string, where: string): string {
  const cases = SESSION_LENGTH_BUCKETS.flatMap((b, i) =>
    b.to === null ? [`ELSE ${i}`] : [`WHEN turns <= ${b.to} THEN ${i}`],
  ).join(' ');
  return `
      WITH per_model AS (
        SELECT TRIM(conversation_id) AS conv, COALESCE(served_model, '') AS model_key,
               COUNT(*) AS n, COALESCE(SUM(estimated_usd), 0) AS usd
        FROM ${table}
        WHERE ${where}
          AND NULLIF(TRIM(COALESCE(conversation_id, '')), '') IS NOT NULL
        GROUP BY 1, 2
      ),
      ranked AS (
        SELECT model_key,
               ROW_NUMBER() OVER (PARTITION BY conv ORDER BY n DESC, usd DESC, model_key) AS rn,
               SUM(n) OVER (PARTITION BY conv) AS turns,
               SUM(usd) OVER (PARTITION BY conv) AS usd
        FROM per_model
      )
      SELECT model_key, CASE ${cases} END AS bucket,
             COUNT(*) AS sessions, SUM(turns) AS total_turns, SUM(usd) AS total_usd
      FROM ranked
      WHERE rn = 1
      GROUP BY 1, 2
    `;
}

export function scopeMonthSql(
  table: string,
  where: string,
  scopeCol: 'bu_id' | 'team_id',
  months: readonly MonthStart[],
  timestamp: (iso: string) => string,
): string {
  const cases = [...months]
    .reverse()
    .map((m) => `WHEN event_ts >= ${timestamp(m.startIso)} THEN '${m.month}'`)
    .join(' ');
  return `
      SELECT ${scopeCol} AS scope_key, CASE ${cases} END AS month_key,
             COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
             COALESCE(SUM(estimated_usd), 0) AS total_usd
      FROM ${table}
      WHERE ${where}
        AND NULLIF(${scopeCol}, '') IS NOT NULL
      GROUP BY 1, 2
    `;
}

/** Spellings of one model are put together. Averages stay exact, and the typical time is that of the larger group. */
export function readModelEfforts(rows: readonly Raw[]): ModelEffortRow[] {
  const byKey = new Map<string, ModelEffortRow & { largest: number }>();
  for (const r of rows) {
    const modelId = resolveModelAlias(text(r.model_key));
    const requestCount = Math.round(num(r.req_cnt));
    if (!modelId || requestCount <= 0) continue;
    const effort = text(r.effort_key) || null;
    const next = {
      modelId,
      effort,
      requestCount,
      avgCostUsd: num(r.avg_usd),
      avgTokens: num(r.avg_tokens),
      typicalMs: num(r.typical_ms),
      largest: requestCount,
    };
    const key = `${modelId}|${effort ?? ''}`;
    const had = byKey.get(key);
    if (!had) {
      byKey.set(key, next);
      continue;
    }
    const all = had.requestCount + requestCount;
    const mean = (a: number, b: number) => (a * had.requestCount + b * requestCount) / all;
    byKey.set(key, {
      ...had,
      requestCount: all,
      avgCostUsd: mean(had.avgCostUsd, next.avgCostUsd),
      avgTokens: mean(had.avgTokens, next.avgTokens),
      typicalMs: requestCount > had.largest ? next.typicalMs : had.typicalMs,
      largest: Math.max(had.largest, requestCount),
    });
  }
  return [...byKey.values()].map(({ largest: _largest, ...row }) => row);
}

export function readSessionLengths(rows: readonly Raw[]): SessionLengthRow[] {
  const byKey = new Map<string, SessionLengthRow>();
  for (const r of rows) {
    const modelId = resolveModelAlias(text(r.model_key)) || 'unknown';
    const bucket = Math.round(num(r.bucket));
    const key = `${modelId}|${bucket}`;
    const row = byKey.get(key) ?? { modelId, bucket, sessions: 0, totalTurns: 0, totalUsd: 0 };
    row.sessions += Math.round(num(r.sessions));
    row.totalTurns += Math.round(num(r.total_turns));
    row.totalUsd += num(r.total_usd);
    byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => a.modelId.localeCompare(b.modelId) || a.bucket - b.bucket);
}

export function readScopeMonths(rows: readonly Raw[]): ScopeMonthRow[] {
  return rows
    .filter((r) => text(r.scope_key) && text(r.month_key))
    .map((r) => ({
      scopeId: text(r.scope_key),
      month: text(r.month_key),
      activeUsers: Math.round(num(r.active_users)),
      totalUsd: num(r.total_usd),
    }));
}

export function readDaySpend(rows: readonly Raw[]): DaySpendRow[] {
  return rows
    .filter((r) => text(r.day_key))
    .map((r) => ({ day: text(r.day_key), totalUsd: num(r.total_usd) }));
}

export async function runModelEfforts(adapter: DeepDiveDbAdapter, filter: DeepDiveFilter): Promise<ModelEffortRow[]> {
  const q = buildQuery(adapter.dialect, (add) => modelEffortSql(finopsWhereClauses(filter, add)));
  return readModelEfforts(await adapter.query(q.sql, q.params));
}

export async function runSessionLengths(adapter: DeepDiveDbAdapter, filter: DeepDiveFilter): Promise<SessionLengthRow[]> {
  const q = buildQuery(adapter.dialect, (add) =>
    sessionLengthSql('finops_events', finopsWhereClauses(filter, add)),
  );
  return readSessionLengths(await adapter.query(q.sql, q.params));
}

export async function runScopeMonths(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  level: 'bu' | 'team',
  months: readonly MonthStart[],
): Promise<ScopeMonthRow[]> {
  const q = buildQuery(adapter.dialect, (add) =>
    scopeMonthSql('finops_events', finopsWhereClauses(filter, add), level === 'bu' ? 'bu_id' : 'team_id', months, (iso) =>
      add(iso, 'timestamp'),
    ),
  );
  return readScopeMonths(await adapter.query(q.sql, q.params));
}

export async function runDaySpend(
  adapter: DeepDiveDbAdapter,
  filter: DeepDiveFilter,
  timeZone?: string,
): Promise<DaySpendRow[]> {
  const day = adapter.dialect.localDay('event_ts', timeZone, filter.sinceIso);
  const q = buildQuery(
    adapter.dialect,
    (add) => `
      SELECT ${day} AS day_key, COALESCE(SUM(estimated_usd), 0) AS total_usd
      FROM finops_events
      WHERE ${finopsWhereClauses(filter, add)}
      GROUP BY 1
      ORDER BY 1
    `,
  );
  return readDaySpend(await adapter.query(q.sql, q.params));
}
