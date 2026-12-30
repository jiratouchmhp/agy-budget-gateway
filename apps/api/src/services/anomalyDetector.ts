import type { FastifyBaseLogger } from 'fastify';
import {
  addDaysToDateKey,
  type FinOpsAnomaly,
  type FinOpsAnomalySeverity,
  type ScopeType,
  type UpdateFinOpsAnomalyPatch,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import {
  dispatchSpendRiseNotification,
  isTransientAlertDeliveryFailure,
  type SpendRiseNews,
} from './alertDispatcher.js';
import { getDateKeyInTz, getLocalMidnightIsoInTz, normalizeTimeZone } from './budgetEngine.js';

export interface DailySpendPoint {
  date: string;
  spendUsd: number;
}

export interface SeasonalAnomalyOptions {
  /** Minimum observed USD required before flagging a spike (default: 10). */
  minUsd?: number;
  /** Minimum observed-to-baseline ratio required before flagging (e.g. 2.0 for single users). */
  minRatio?: number;
  /** Minimum USD above baseline required before flagging (e.g. 50 for single users). */
  minExtraUsd?: number;
  /** Minimum robust seasonal z-score required to trigger a warning anomaly (default: 3.0). */
  zThreshold?: number;
  /** Robust seasonal z-score threshold for critical severity (default: max(5.0, zThreshold + 2.0)). */
  criticalZThreshold?: number;
  /** Minimum number of prior same-bucket (weekday or weekend) days required (default: 3). */
  minBaselinePoints?: number;
  /** Maximum lookback points within the same seasonal bucket (default: 21). */
  lookbackWindow?: number;
  /** When true, only evaluate the latest chronological date in the series (default: false). */
  latestOnly?: boolean;
}

export interface DetectedSeasonalAnomaly {
  date: string;
  dayBucket: 'weekday' | 'weekend';
  observedUsd: number;
  baselineUsd: number;
  madUsd: number;
  stdDevUsd: number;
  zScore: number;
  severity: FinOpsAnomalySeverity;
  baselineSampleSize: number;
}

export interface SeasonalSweepResult {
  evaluatedScopes: number;
  detectedCount: number;
  newlyPersistedCount: number;
  updatedCount: number;
  autoClosedCount: number;
  anomalies: FinOpsAnomaly[];
}

const MAD_CONSISTENCY_FACTOR = 1.4826;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function classifyUtcDayBucket(dateStr: string): 'weekday' | 'weekend' | null {
  if (!ISO_DATE_REGEX.test(dateStr)) return null;
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  const dow = parsed.getUTCDay();
  return dow === 0 || dow === 6 ? 'weekend' : 'weekday';
}

function computeMedian(sortedValues: number[]): number {
  const n = sortedValues.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sortedValues[mid]!;
  }
  return (sortedValues[mid - 1]! + sortedValues[mid]!) / 2;
}

function computeStdDev(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Deterministic weekday-aware seasonal z-score / MAD daily spend spike detector.
 *
 * Separates Mon-Fri (`weekday`) and Sat-Sun (`weekend`) baselines so normal Monday
 * work-week ramp-ups never false-positive after quiet weekends. Uses median + MAD
 * (scaled by 1.4826) for outlier-resistant location and dispersion, with a minimum 10%
 * relative scale floor so small day-to-day drift on tight baselines is never flagged.
 */
export function detectSeasonalSpendAnomalies(
  dailyPoints: DailySpendPoint[],
  options: SeasonalAnomalyOptions = {},
): DetectedSeasonalAnomaly[] {
  const minUsd = options.minUsd ?? 10;
  const minRatio = options.minRatio;
  const minExtraUsd = options.minExtraUsd;
  const zThreshold = options.zThreshold ?? 3.0;
  const criticalZThreshold = options.criticalZThreshold ?? Math.max(5.0, zThreshold + 2.0);
  const minBaselinePoints = Math.max(2, Math.floor(options.minBaselinePoints ?? 3));
  const lookbackWindow = Math.max(minBaselinePoints, Math.floor(options.lookbackWindow ?? 21));
  const latestOnly = options.latestOnly ?? false;

  // Deduplicate & aggregate by YYYY-MM-DD, then sort chronologically
  const byDate = new Map<string, number>();
  for (const pt of dailyPoints) {
    const cleanDate = String(pt.date ?? '').trim().slice(0, 10);
    if (!ISO_DATE_REGEX.test(cleanDate)) continue;
    const spend = Number(pt.spendUsd);
    if (!Number.isFinite(spend) || spend < 0) continue;
    byDate.set(cleanDate, (byDate.get(cleanDate) ?? 0) + spend);
  }

  const ordered = Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, spendUsd]) => ({
      date,
      spendUsd,
      dayBucket: classifyUtcDayBucket(date),
    }))
    .filter(
      (entry): entry is { date: string; spendUsd: number; dayBucket: 'weekday' | 'weekend' } =>
        entry.dayBucket !== null,
    );

  if (ordered.length === 0) return [];

  const historyByBucket: Record<'weekday' | 'weekend', number[]> = {
    weekday: [],
    weekend: [],
  };

  const detected: DetectedSeasonalAnomaly[] = [];
  const startEvalIdx = latestOnly ? ordered.length - 1 : 0;

  for (let i = 0; i < ordered.length; i += 1) {
    const current = ordered[i]!;
    const bucketHistory = historyByBucket[current.dayBucket];

    if (i >= startEvalIdx && bucketHistory.length >= minBaselinePoints) {
      const windowValues = bucketHistory.slice(-lookbackWindow);
      const sorted = [...windowValues].sort((a, b) => a - b);
      const baselineUsd = computeMedian(sorted);
      const absDeviations = sorted.map((v) => Math.abs(v - baselineUsd)).sort((a, b) => a - b);
      const madUsd = computeMedian(absDeviations);
      const madSigma = MAD_CONSISTENCY_FACTOR * madUsd;
      const stdDevUsd = computeStdDev(windowValues);

      const deltaUsd = current.spendUsd - baselineUsd;
      const meetsRatio = minRatio === undefined || current.spendUsd >= baselineUsd * minRatio;
      const meetsExtra = minExtraUsd === undefined || deltaUsd >= minExtraUsd;

      if (current.spendUsd >= minUsd && deltaUsd > 0 && meetsRatio && meetsExtra) {
        const floorSigma = Math.max(baselineUsd * 0.1, 1.0);
        const dispersion = madSigma > 1e-6 ? madSigma : stdDevUsd;
        const effectiveScale = Math.max(dispersion, floorSigma);
        const rawZ = deltaUsd / effectiveScale;

        if (Number.isFinite(rawZ) && rawZ >= zThreshold) {
          const zScore = Number(rawZ.toFixed(2));
          const severity: FinOpsAnomalySeverity =
            zScore >= criticalZThreshold ? 'critical' : 'warning';
          detected.push({
            date: current.date,
            dayBucket: current.dayBucket,
            observedUsd: Number(current.spendUsd.toFixed(4)),
            baselineUsd: Number(baselineUsd.toFixed(4)),
            madUsd: Number(madUsd.toFixed(4)),
            stdDevUsd: Number(stdDevUsd.toFixed(4)),
            zScore,
            severity,
            baselineSampleSize: windowValues.length,
          });
        }
      }
    }

    bucketHistory.push(current.spendUsd);
  }

  return detected;
}

export function buildSeasonalAnomalyId(scopeType: ScopeType, scopeId: string, date: string): string {
  const safeScopeId = scopeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  return `anm-daily-${scopeType}-${safeScopeId}-${date}`;
}

export interface EvaluateSeasonalSweepOptions extends SeasonalAnomalyOptions {
  /** Number of days of daily history to query (default: 35). */
  lookbackDays?: number;
  /** Optional scopes to restrict evaluation to (defaults to org, bu, team, user). */
  scopeTypes?: ScopeType[];
  /**
   * When true, retries transiently failed alert channel deliveries for open recent anomalies.
   * Defaults to false so interactive HTTP requests never block on webhook retries.
   */
  retryFailedChannels?: boolean;
  log?: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  now?: Date;
}

/** Smallest scope first. */
const SCOPE_ORDER: ScopeType[] = ['user', 'team', 'bu', 'org'];
/** Smaller scopes that make up this share of a rise are its cause. */
const MAIN_CAUSE_SHARE = 0.5;
/** Single-person spikes must be at least twice normal AND at least $50 above normal. */
export const USER_ANOMALY_MIN_RATIO = 2.0;
export const USER_ANOMALY_MIN_EXTRA_USD = 50;
const MAX_OPEN_DAILY_ANOMALIES = 10_000;
const MAX_TRACKED_RISE_DAYS = 60;
const RETRY_DELIVERY_WINDOW_MS = 24 * 60 * 60_000;

interface SpendSeries {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  /** Keys of the team, unit and organization whose totals include this spend. */
  partOf: Set<string>;
  byDate: Map<string, number>;
}

/** One unusual day of one person, team, unit or organization. */
interface Rise {
  key: string;
  series: SpendSeries;
  spike: DetectedSeasonalAnomaly;
  /** Existing row for this exact date (by ID or merged `detailJson.days`). */
  exactExisting: FinOpsAnomaly | undefined;
  /** Existing row or currently open scope row (used by `selectNews` to suppress duplicate alerts). */
  existing: FinOpsAnomaly | undefined;
  /** Today or yesterday. Older days are saved as closed history, and nobody gets a message about them. */
  isRecent: boolean;
  continuesReportedRise: boolean;
}

function parseDetailObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return {};
  }
  return {};
}

function readCoveredDates(anomaly: FinOpsAnomaly): string[] {
  const detail = parseDetailObject(anomaly.detailJson);
  const dates = new Set<string>();
  if (typeof detail.date === 'string' && ISO_DATE_REGEX.test(detail.date)) {
    dates.add(detail.date);
  }
  if (typeof detail.latestDate === 'string' && ISO_DATE_REGEX.test(detail.latestDate)) {
    dates.add(detail.latestDate);
  }
  if (Array.isArray(detail.days)) {
    for (const entry of detail.days) {
      if (typeof entry === 'string' && ISO_DATE_REGEX.test(entry)) {
        dates.add(entry);
      }
    }
  }
  return Array.from(dates).sort();
}

function readAnomalyLatestDate(anomaly: FinOpsAnomaly): string {
  const detail = parseDetailObject(anomaly.detailJson);
  if (typeof detail.latestDate === 'string' && ISO_DATE_REGEX.test(detail.latestDate)) {
    return detail.latestDate;
  }
  if (typeof detail.date === 'string' && ISO_DATE_REGEX.test(detail.date)) {
    return detail.date;
  }
  return anomaly.detectedAt.slice(0, 10);
}

function isNewerAnomaly(candidate: FinOpsAnomaly, current: FinOpsAnomaly): boolean {
  const detDiff = Date.parse(candidate.detectedAt) - Date.parse(current.detectedAt);
  if (Number.isFinite(detDiff) && detDiff !== 0) return detDiff > 0;
  const updDiff = Date.parse(candidate.updatedAt) - Date.parse(current.updatedAt);
  if (Number.isFinite(updDiff) && updDiff !== 0) return updDiff > 0;
  return candidate.anomalyId.localeCompare(current.anomalyId) > 0;
}

function buildMergedOpenAnomalyPatch(
  openRow: FinOpsAnomaly,
  scopeName: string,
  spike: DetectedSeasonalAnomaly,
  nowIso: string,
): UpdateFinOpsAnomalyPatch | null {
  const prevDetail = parseDetailObject(openRow.detailJson);
  const prevDays = readCoveredDates(openRow);
  const mergedDays = Array.from(new Set([...prevDays, spike.date]))
    .sort()
    .slice(-MAX_TRACKED_RISE_DAYS);
  const startedDate =
    typeof prevDetail.startedDate === 'string' && ISO_DATE_REGEX.test(prevDetail.startedDate)
      ? prevDetail.startedDate
      : mergedDays[0] ?? spike.date;
  const prevLatestDate = readAnomalyLatestDate(openRow);
  const isNewerOrSameDay = !prevLatestDate || spike.date >= prevLatestDate;

  const prevPeak =
    typeof prevDetail.peakObservedUsd === 'number' && Number.isFinite(prevDetail.peakObservedUsd)
      ? prevDetail.peakObservedUsd
      : openRow.observedUsd;
  const prevPeakDate =
    typeof prevDetail.peakDate === 'string' && ISO_DATE_REGEX.test(prevDetail.peakDate)
      ? prevDetail.peakDate
      : prevLatestDate || spike.date;
  const peakObservedUsd = Math.max(prevPeak, spike.observedUsd);
  const peakDate = spike.observedUsd >= prevPeak ? spike.date : prevPeakDate;

  const nextObservedUsd = isNewerOrSameDay ? spike.observedUsd : openRow.observedUsd;
  const nextBaselineUsd = isNewerOrSameDay ? spike.baselineUsd : openRow.baselineUsd;
  const nextZScore = isNewerOrSameDay ? spike.zScore : openRow.zScore;
  const nextSeverity: FinOpsAnomalySeverity =
    openRow.severity === 'critical' || spike.severity === 'critical' ? 'critical' : 'warning';
  const nextDate = isNewerOrSameDay ? spike.date : prevLatestDate;

  const nextDetail: Record<string, unknown> = {
    ...prevDetail,
    date: nextDate,
    startedDate,
    latestDate: nextDate,
    latestObservedUsd: nextObservedUsd,
    peakObservedUsd,
    peakDate,
    days: mergedDays,
    ...(isNewerOrSameDay
      ? {
          dayBucket: spike.dayBucket,
          madUsd: spike.madUsd,
          stdDevUsd: spike.stdDevUsd,
          baselineSampleSize: spike.baselineSampleSize,
        }
      : {}),
    notified: prevDetail.notified !== false,
  };
  const nextDetailJson = JSON.stringify(nextDetail);

  const unchanged =
    openRow.scopeName === scopeName &&
    openRow.severity === nextSeverity &&
    openRow.observedUsd === nextObservedUsd &&
    openRow.baselineUsd === nextBaselineUsd &&
    openRow.zScore === nextZScore &&
    prevDays.length === mergedDays.length &&
    prevDays.every((d, i) => d === mergedDays[i]) &&
    prevPeak === peakObservedUsd &&
    prevLatestDate === nextDate &&
    openRow.detailJson === nextDetailJson;
  if (unchanged) return null;

  return {
    scopeName,
    severity: nextSeverity,
    observedUsd: nextObservedUsd,
    baselineUsd: nextBaselineUsd,
    zScore: nextZScore,
    detailJson: nextDetailJson,
    updatedAt: nowIso,
  };
}

/** True when people were told about this anomaly, or about the rise that it belongs to. */
function wasNotified(anomaly: FinOpsAnomaly): boolean {
  try {
    const detail = JSON.parse(anomaly.detailJson ?? '{}') as { notified?: boolean } | null;
    // Anomalies saved before this flag existed always came with a message.
    return detail?.notified !== false;
  } catch {
    return true;
  }
}

/** True when people were told and nobody has closed it since. */
function isOpenNews(anomaly: FinOpsAnomaly): boolean {
  return (anomaly.status === 'open' || anomaly.status === 'acked') && wasNotified(anomaly);
}

/**
 * Days that a rise could be carrying on from: the last day with spend, and the last day of the same
 * kind. The second one keeps a quiet weekend from splitting one rise into two.
 */
function precedingDays(sortedDates: string[], date: string): string[] {
  const bucket = classifyUtcDayBucket(date);
  const earlier = sortedDates.filter((d) => d < date);
  return [earlier.at(-1), earlier.filter((d) => classifyUtcDayBucket(d) === bucket).at(-1)].filter(
    (d): d is string => d !== undefined,
  );
}

function extraUsd({ spike }: Rise): number {
  return spike.observedUsd - spike.baselineUsd;
}

function bySmallestScope(a: Rise, b: Rise): number {
  return SCOPE_ORDER.indexOf(a.series.scopeType) - SCOPE_ORDER.indexOf(b.series.scopeType);
}

/**
 * One person's spike also lifts the totals of their team, unit and organization. Of all rises on one
 * day, returns those that started it: smaller scopes explain less than half of their extra spend.
 */
function findCauses(sameDay: readonly Rise[]): Set<Rise> {
  const causes = new Set<Rise>();
  const explainedUsd = new Map<string, number>();
  for (const rise of [...sameDay].sort(bySmallestScope)) {
    const fromWithin = explainedUsd.get(rise.key) ?? 0;
    if (fromWithin >= MAIN_CAUSE_SHARE * extraUsd(rise)) continue;
    causes.add(rise);
    for (const outer of rise.series.partOf) {
      explainedUsd.set(outer, (explainedUsd.get(outer) ?? 0) + extraUsd(rise) - fromWithin);
    }
  }
  return causes;
}

/**
 * Picks the new rises that people should hear about. Left out are totals that only went up because
 * of someone inside them, and people or teams with a small share in a rise of the whole group.
 */
function selectNews(rises: readonly Rise[]): Rise[] {
  const news: Rise[] = [];
  for (const date of new Set(rises.filter((r) => r.isRecent).map((r) => r.spike.date))) {
    const sameDay = rises.filter((r) => r.spike.date === date);
    const causes = findCauses(sameDay);
    const groupRises = [...causes].filter(
      (r) => r.series.scopeType !== 'user' && (r.existing ? isOpenNews(r.existing) : true),
    );
    for (const rise of causes) {
      if (rise.existing || rise.continuesReportedRise) continue;
      const isPartOfGroupRise = groupRises.some(
        (group) =>
          rise.series.partOf.has(group.key) &&
          extraUsd(rise) < MAIN_CAUSE_SHARE * extraUsd(group),
      );
      if (!isPartOfGroupRise) news.push(rise);
    }
  }
  return news;
}

function isFinOpsAnomalyRecord(value: unknown): value is FinOpsAnomaly {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.anomalyId === 'string' &&
    typeof record.scopeType === 'string' &&
    typeof record.scopeId === 'string' &&
    typeof record.scopeName === 'string' &&
    typeof record.observedUsd === 'number' &&
    typeof record.baselineUsd === 'number'
  );
}

async function resolveRetrySpendRiseNews(
  services: Pick<AppServices, 'repo'>,
  openRow: FinOpsAnomaly,
  openByScope: ReadonlyMap<string, FinOpsAnomaly>,
  persistedById: ReadonlyMap<string, FinOpsAnomaly>,
): Promise<SpendRiseNews> {
  const detail = parseDetailObject(openRow.detailJson);
  const hasGroupedMeta =
    Array.isArray(detail.causes) ||
    detail.group !== undefined ||
    Array.isArray(detail.alsoHigher);
  if (!hasGroupedMeta) {
    return { causes: [openRow], group: null, alsoHigher: [] };
  }

  const byId = new Map<string, FinOpsAnomaly>();
  for (const row of openByScope.values()) byId.set(row.anomalyId, row);
  for (const [id, row] of persistedById.entries()) byId.set(id, row);
  byId.set(openRow.anomalyId, openRow);

  const resolveEntry = async (entry: unknown): Promise<FinOpsAnomaly | null> => {
    if (isFinOpsAnomalyRecord(entry)) {
      const existing = byId.get(entry.anomalyId);
      if (!existing) byId.set(entry.anomalyId, entry);
      return existing ?? entry;
    }
    if (typeof entry === 'string' && entry.trim()) {
      const id = entry.trim();
      const cached = byId.get(id);
      if (cached) return cached;
      const loaded = await services.repo.getFinOpsAnomalyById(id).catch(() => null);
      if (loaded) byId.set(id, loaded);
      return loaded;
    }
    return null;
  };
  const resolveList = async (raw: unknown): Promise<FinOpsAnomaly[]> => {
    if (!Array.isArray(raw)) return [];
    const out: FinOpsAnomaly[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const row = await resolveEntry(item);
      if (!row || seen.has(row.anomalyId)) continue;
      seen.add(row.anomalyId);
      out.push(row);
    }
    return out;
  };

  const causes = await resolveList(detail.causes);
  const group = detail.group != null ? await resolveEntry(detail.group) : null;
  const alsoHigher = await resolveList(detail.alsoHigher);
  return {
    causes: causes.length > 0 ? causes : [openRow],
    group,
    alsoHigher,
  };
}

/**
 * Compares each scope's daily spend with its own normal weekday or weekend, saves unusual days, and
 * tells people about new ones. Days are the organization's local days, as in every report.
 *
 * This runs every hour, and a rise can last for hours or carry on over the next days. People hear
 * about it once, in one message. A day only triggers a message when
 *  - it is today or yesterday (the first run looks back over weeks that nobody needs an email about),
 *  - this run is the one that saved it,
 *  - it does not carry on from an earlier day that was reported and is still open, and
 *  - it is not the same rise seen from another level: see `selectNews`.
 *
 * Throws when the usage data cannot be read. Reporting "nothing unusual" would be wrong.
 */
export async function evaluateAndPersistSeasonalAnomalies(
  services: Pick<AppServices, 'repo' | 'config' | 'bqTelemetry'>,
  options: EvaluateSeasonalSweepOptions = {},
): Promise<SeasonalSweepResult> {
  const now = options.now ?? new Date();
  const lookbackDays = Math.max(10, Math.min(90, Math.floor(options.lookbackDays ?? 35)));
  const { defaultResetTimezone } = await services.repo.getOpsSettings();
  const timeZone = normalizeTimeZone(defaultResetTimezone);
  const today = getDateKeyInTz(now, timeZone);
  const yesterday = addDaysToDateKey(today, -1);
  const sinceIso = getLocalMidnightIsoInTz(addDaysToDateKey(today, -lookbackDays), timeZone);
  const scopeTypes = options.scopeTypes ?? (['org', 'bu', 'team', 'user'] as ScopeType[]);
  const scopeTypeSet = new Set<ScopeType>(scopeTypes);

  const [buckets, orgs, bus, teams] = await Promise.all([
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry.getUsageAnalyticsBuckets({ sinceIso }, timeZone)
      : services.repo.getUsageAnalyticsBuckets({ sinceIso }, timeZone),
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
  ]);

  const bucketUserIds = Array.from(
    new Set(buckets.map((b) => b.userId).filter((id): id is string => Boolean(id))),
  );
  const users =
    bucketUserIds.length > 0
      ? await services.repo.listUsersByIdsOrEmails({ userIds: bucketUserIds })
      : [];

  const orgNames = new Map(orgs.map((o) => [o.orgId, o.name]));
  const buNames = new Map(bus.map((b) => [b.buId, b.name]));
  const teamNames = new Map(teams.map((t) => [t.teamId, t.name]));
  const userNames = new Map(users.map((u) => [u.userId, `${u.displayName} (${u.email})`]));

  const seriesByScope = new Map<string, SpendSeries>();
  const keyOf = (scopeType: ScopeType, scopeId: string) => `${scopeType}:${scopeId}`;

  const addSpend = (
    scopeType: ScopeType,
    scopeId: string,
    scopeName: string,
    partOf: string[],
    date: string,
    usd: number,
  ) => {
    if (!scopeTypeSet.has(scopeType) || !scopeId || usd <= 0) return;
    const key = keyOf(scopeType, scopeId);
    let series = seriesByScope.get(key);
    if (!series) {
      series = { scopeType, scopeId, scopeName, partOf: new Set(), byDate: new Map() };
      seriesByScope.set(key, series);
    }
    for (const outer of partOf) series.partOf.add(outer);
    series.byDate.set(date, (series.byDate.get(date) ?? 0) + usd);
  };

  for (const row of buckets) {
    const date = String(row.usageDate ?? '').trim().slice(0, 10);
    if (!ISO_DATE_REGEX.test(date)) continue;
    const usd = Number(row.estimatedUsd ?? 0);
    if (!Number.isFinite(usd) || usd <= 0) continue;

    const org = keyOf('org', row.orgId);
    const bu = keyOf('bu', row.buId);
    const team = keyOf('team', row.teamId);
    addSpend('org', row.orgId, orgNames.get(row.orgId) ?? row.orgId, [], date, usd);
    addSpend('bu', row.buId, buNames.get(row.buId) ?? row.buId, [org], date, usd);
    addSpend('team', row.teamId, teamNames.get(row.teamId) ?? row.teamId, [org, bu], date, usd);
    addSpend(
      'user',
      row.userId,
      userNames.get(row.userId) ?? row.userEmail ?? row.userId,
      [org, bu, team],
      date,
      usd,
    );
  }

  // Phase 1 (pure in-memory): compute candidate spikes across all scopes and collect
  // every deterministic anomalyId we need to check, avoiding N+1 per-scope SQL queries.
  const detectedByScope: Array<{
    key: string;
    series: SpendSeries;
    spikes: DetectedSeasonalAnomaly[];
    sortedDates: string[];
  }> = [];
  const candidateAnomalyIds = new Set<string>();

  for (const [key, series] of seriesByScope) {
    const dailyPoints: DailySpendPoint[] = Array.from(series.byDate, ([date, spendUsd]) => ({
      date,
      spendUsd,
    }));
    const isUserScope = series.scopeType === 'user';
    const spikes = detectSeasonalSpendAnomalies(dailyPoints, {
      minUsd: options.minUsd,
      minRatio: options.minRatio ?? (isUserScope ? USER_ANOMALY_MIN_RATIO : undefined),
      minExtraUsd: options.minExtraUsd ?? (isUserScope ? USER_ANOMALY_MIN_EXTRA_USD : undefined),
      zThreshold: options.zThreshold,
      criticalZThreshold: options.criticalZThreshold,
      minBaselinePoints: options.minBaselinePoints,
      lookbackWindow: options.lookbackWindow,
      latestOnly: options.latestOnly,
    });
    if (spikes.length === 0) continue;

    const sortedDates = dailyPoints.map((p) => p.date).sort();
    for (const spike of spikes) {
      candidateAnomalyIds.add(buildSeasonalAnomalyId(series.scopeType, series.scopeId, spike.date));
      for (const prevDate of precedingDays(sortedDates, spike.date)) {
        candidateAnomalyIds.add(buildSeasonalAnomalyId(series.scopeType, series.scopeId, prevDate));
      }
    }
    detectedByScope.push({ key, series, spikes, sortedDates });
  }

  // Phase 2: batched SQL lookup for candidate/preceding anomaly IDs plus currently open daily spikes
  // (one open item per scope, plus auto-close detection when spend returns to normal).
  const [existingRows, openRows] = await Promise.all([
    candidateAnomalyIds.size > 0
      ? services.repo.listFinOpsAnomaliesByIds(Array.from(candidateAnomalyIds))
      : Promise.resolve<FinOpsAnomaly[]>([]),
    services.repo.listFinOpsAnomalies({
      status: 'open',
      anomalyType: 'daily_spike',
      limit: MAX_OPEN_DAILY_ANOMALIES,
    }),
  ]);

  const savedAll = new Map<string, FinOpsAnomaly>();
  const coveredRowByScopeDate = new Map<string, Map<string, FinOpsAnomaly>>();
  const recordCovered = (anomaly: FinOpsAnomaly) => {
    const scopeKey = keyOf(anomaly.scopeType, anomaly.scopeId);
    let dateMap = coveredRowByScopeDate.get(scopeKey);
    if (!dateMap) {
      dateMap = new Map();
      coveredRowByScopeDate.set(scopeKey, dateMap);
    }
    for (const coveredDate of readCoveredDates(anomaly)) {
      const prior = dateMap.get(coveredDate);
      if (!prior || isNewerAnomaly(anomaly, prior)) {
        dateMap.set(coveredDate, anomaly);
      }
    }
  };
  for (const anomaly of existingRows) {
    savedAll.set(anomaly.anomalyId, anomaly);
    recordCovered(anomaly);
  }
  const openByScope = new Map<string, FinOpsAnomaly>();
  for (const anomaly of openRows) {
    savedAll.set(anomaly.anomalyId, anomaly);
    recordCovered(anomaly);
    const scopeKey = keyOf(anomaly.scopeType, anomaly.scopeId);
    const prior = openByScope.get(scopeKey);
    if (!prior || isNewerAnomaly(anomaly, prior)) {
      openByScope.set(scopeKey, anomaly);
    }
  }
  const initialOpenScopes = new Map(openByScope);

  const rises: Rise[] = [];
  const recentSpikingScopes = new Set<string>();
  for (const { key, series, spikes, sortedDates } of detectedByScope) {
    const savedOn = (date: string) =>
      savedAll.get(buildSeasonalAnomalyId(series.scopeType, series.scopeId, date)) ??
      coveredRowByScopeDate.get(key)?.get(date);
    const reportedInThisRun = new Set<string>();

    for (const spike of spikes) {
      const exactExisting = savedOn(spike.date);
      const isRecent = spike.date >= yesterday;
      if (isRecent) recentSpikingScopes.add(key);
      const openForScope = isRecent ? openByScope.get(key) : undefined;
      const existing = exactExisting ?? openForScope;
      const continuesReportedRise =
        (openForScope !== undefined && wasNotified(openForScope)) ||
        precedingDays(sortedDates, spike.date).some((date) => {
          const earlier = savedOn(date);
          return earlier ? isOpenNews(earlier) : reportedInThisRun.has(date);
        });
      if (isRecent || continuesReportedRise) reportedInThisRun.add(spike.date);
      rises.push({ key, series, spike, exactExisting, existing, isRecent, continuesReportedRise });
    }
  }

  const news = new Set(selectNews(rises));
  const nowIso = now.toISOString();
  const persistedById = new Map<string, FinOpsAnomaly>();
  const savedRise = new Map<Rise, FinOpsAnomaly>();
  const createdRiseByAnomalyId = new Map<string, Rise>();
  const toNotify: Rise[] = [];
  let newlyPersistedCount = 0;
  let updatedCount = 0;

  for (const rise of rises) {
    const { key, series, spike, exactExisting, isRecent, continuesReportedRise } = rise;
    if (!isRecent) {
      // Older days stay out of the Inbox: keep existing records untouched and save unseen days as closed history.
      if (exactExisting) {
        persistedById.set(exactExisting.anomalyId, exactExisting);
        continue;
      }
      const detectedAt = `${spike.date}T23:59:59.000Z`;
      const row = await services.repo.upsertFinOpsAnomaly({
        anomalyId: buildSeasonalAnomalyId(series.scopeType, series.scopeId, spike.date),
        scopeType: series.scopeType,
        scopeId: series.scopeId,
        scopeName: series.scopeName,
        anomalyType: 'daily_spike',
        severity: spike.severity,
        observedUsd: spike.observedUsd,
        baselineUsd: spike.baselineUsd,
        zScore: spike.zScore,
        status: 'resolved',
        updatedBy: 'system',
        detailJson: JSON.stringify({
          date: spike.date,
          startedDate: spike.date,
          latestDate: spike.date,
          latestObservedUsd: spike.observedUsd,
          peakObservedUsd: spike.observedUsd,
          peakDate: spike.date,
          days: [spike.date],
          dayBucket: spike.dayBucket,
          madUsd: spike.madUsd,
          stdDevUsd: spike.stdDevUsd,
          baselineSampleSize: spike.baselineSampleSize,
          notified: false,
          historical: true,
          closedReason: 'historical_backfill',
          closedBy: 'system',
          closedAt: nowIso,
        }),
        detectedAt,
      });
      persistedById.set(row.anomalyId, row);
      recordCovered(row);
      if (Date.parse(row.detectedAt) === Date.parse(detectedAt)) {
        newlyPersistedCount += 1;
      }
      continue;
    }

    // Recent spike (today or yesterday): never reopen a day that was already closed or acknowledged.
    if (exactExisting && exactExisting.status !== 'open') {
      persistedById.set(exactExisting.anomalyId, exactExisting);
      savedRise.set(rise, exactExisting);
      continue;
    }

    let currentOpen = openByScope.get(key);
    if (!currentOpen && openRows.length >= MAX_OPEN_DAILY_ANOMALIES) {
      currentOpen =
        (await services.repo.findOpenAnomalyByScope(
          series.scopeType,
          series.scopeId,
          'daily_spike',
        )) ?? undefined;
      if (currentOpen) openByScope.set(key, currentOpen);
    }

    if (currentOpen) {
      const patch = buildMergedOpenAnomalyPatch(currentOpen, series.scopeName, spike, nowIso);
      const updated = patch
        ? ((await services.repo.updateAnomalyEvent(currentOpen.anomalyId, patch)) ?? currentOpen)
        : currentOpen;
      if (patch) updatedCount += 1;
      openByScope.set(key, updated);
      persistedById.set(updated.anomalyId, updated);
      savedRise.set(rise, updated);
      recordCovered(updated);
      const createdRise = createdRiseByAnomalyId.get(updated.anomalyId);
      if (createdRise) savedRise.set(createdRise, updated);
      continue;
    }

    // No open anomaly exists for this scope yet. The database keeps the first `detectedAt`, so
    // getting our own value back proves that this run created it even under concurrent sweeps.
    const row = await services.repo.upsertFinOpsAnomaly({
      anomalyId: buildSeasonalAnomalyId(series.scopeType, series.scopeId, spike.date),
      scopeType: series.scopeType,
      scopeId: series.scopeId,
      scopeName: series.scopeName,
      anomalyType: 'daily_spike',
      severity: spike.severity,
      observedUsd: spike.observedUsd,
      baselineUsd: spike.baselineUsd,
      zScore: spike.zScore,
      status: 'open',
      detailJson: JSON.stringify({
        date: spike.date,
        startedDate: spike.date,
        latestDate: spike.date,
        latestObservedUsd: spike.observedUsd,
        peakObservedUsd: spike.observedUsd,
        peakDate: spike.date,
        days: [spike.date],
        dayBucket: spike.dayBucket,
        madUsd: spike.madUsd,
        stdDevUsd: spike.stdDevUsd,
        baselineSampleSize: spike.baselineSampleSize,
        // A recent rise is either news itself or part of a rise that people hear about.
        notified: isRecent || continuesReportedRise,
      }),
      detectedAt: nowIso,
    });
    if (row.status === 'open') openByScope.set(key, row);
    persistedById.set(row.anomalyId, row);
    savedRise.set(rise, row);
    recordCovered(row);
    if (Date.parse(row.detectedAt) !== Date.parse(nowIso)) continue;
    newlyPersistedCount += 1;
    createdRiseByAnomalyId.set(row.anomalyId, rise);
    if (news.has(rise)) toNotify.push(rise);
  }

  // Auto-close open daily anomalies whose scope has returned to normal across today and yesterday.
  let autoClosedCount = 0;
  for (const [key, openRow] of initialOpenScopes) {
    if (!scopeTypeSet.has(openRow.scopeType)) continue;
    if (recentSpikingScopes.has(key)) continue;
    if (options.latestOnly && readAnomalyLatestDate(openRow) >= yesterday) continue;
    const closed = await services.repo.closeOpenAnomalyByScope(
      openRow.scopeType,
      openRow.scopeId,
      'returned_to_normal',
      nowIso,
      'daily_spike',
    );
    if (closed > 0) {
      autoClosedCount += closed;
      openByScope.delete(key);
    }
  }

  const dispatchedAnomalyIds = new Set<string>();
  if (toNotify.length > 0) {
    const isAround = (outer: Rise, inner: Rise) =>
      outer.spike.date === inner.spike.date && inner.series.partOf.has(outer.key);
    const connected = rises
      .filter((r) => !news.has(r) && toNotify.some((c) => isAround(r, c) || isAround(c, r)))
      .sort(bySmallestScope);
    // Several causes in one group are one story about that group.
    const group =
      toNotify.length > 1
        ? connected.find((r) => toNotify.every((cause) => isAround(r, cause)))
        : undefined;
    const rowsOf = (list: Rise[]) => {
      const seen = new Set<string>();
      const out: FinOpsAnomaly[] = [];
      for (const rise of list) {
        const row = savedRise.get(rise);
        if (!row || seen.has(row.anomalyId)) continue;
        seen.add(row.anomalyId);
        out.push(row);
      }
      return out;
    };
    const causes = rowsOf([...toNotify].sort((a, b) => extraUsd(b) - extraUsd(a)));
    const groupRow = (group && savedRise.get(group)) ?? null;
    if (causes.length > 0) {
      await dispatchSpendRiseNotification(
        services,
        {
          causes,
          group: groupRow,
          alsoHigher: rowsOf(connected.filter((r) => r !== group)),
        },
        { log: options.log },
      );
      dispatchedAnomalyIds.add((groupRow ?? causes[0]!).anomalyId);
    }
  }

  // Retry transiently failed channel deliveries for still-open recent daily spikes only when opted in.
  if (options.retryFailedChannels) {
    const recentHealth = await services.repo.listRecentChannelHealth().catch(() => []);
    if (recentHealth.some((entry) => entry.recentFailureCount > 0)) {
      for (const openRow of openByScope.values()) {
        if (dispatchedAnomalyIds.has(openRow.anomalyId)) continue;
        if (!wasNotified(openRow)) continue;
        const ageMs = now.getTime() - Date.parse(openRow.detectedAt);
        if (Number.isFinite(ageMs) && ageMs > RETRY_DELIVERY_WINDOW_MS) continue;
        const deliveries = await services.repo
          .getAlertChannelDeliveries(openRow.anomalyId)
          .catch(() => ({}));
        const entries = Object.entries(deliveries);
        const hasTransientFailure = entries.some(
          ([, entry]) => entry.status === 'failed' && isTransientAlertDeliveryFailure(entry),
        );
        if (!hasTransientFailure) continue;
        const permanentFailedChannels = entries
          .filter(
            ([, entry]) => entry.status === 'failed' && !isTransientAlertDeliveryFailure(entry),
          )
          .map(([channel]) => channel);
        const retryNews = await resolveRetrySpendRiseNews(
          services,
          openRow,
          openByScope,
          persistedById,
        );
        await dispatchSpendRiseNotification(services, retryNews, {
          log: options.log,
          alertId: openRow.anomalyId,
          ...(permanentFailedChannels.length > 0 ? { skipChannels: permanentFailedChannels } : {}),
        });
        dispatchedAnomalyIds.add(openRow.anomalyId);
      }
    }
  }

  const persisted = Array.from(persistedById.values());
  return {
    evaluatedScopes: seriesByScope.size,
    detectedCount: persisted.length,
    newlyPersistedCount,
    updatedCount,
    autoClosedCount,
    anomalies: persisted,
  };
}
