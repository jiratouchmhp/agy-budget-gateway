import type { FastifyBaseLogger } from 'fastify';
import {
  addDaysToDateKey,
  type FinOpsAnomaly,
  type FinOpsAnomalySeverity,
  type ScopeType,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import { dispatchSpendRiseNotification } from './alertDispatcher.js';
import { getDateKeyInTz, getLocalMidnightIsoInTz, normalizeTimeZone } from './budgetEngine.js';

export interface DailySpendPoint {
  date: string;
  spendUsd: number;
}

export interface SeasonalAnomalyOptions {
  /** Minimum observed USD required before flagging a spike (default: 10). */
  minUsd?: number;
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
 * Separates Mon–Fri (`weekday`) and Sat–Sun (`weekend`) baselines so normal Monday
 * work-week ramp-ups never false-positive after quiet weekends. Uses median + MAD
 * (scaled by 1.4826) for outlier-resistant location and dispersion, falling back to
 * stdDev / a 10% relative floor when a baseline is constant (MAD === 0).
 */
export function detectSeasonalSpendAnomalies(
  dailyPoints: DailySpendPoint[],
  options: SeasonalAnomalyOptions = {},
): DetectedSeasonalAnomaly[] {
  const minUsd = options.minUsd ?? 10;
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

      if (current.spendUsd >= minUsd && current.spendUsd > baselineUsd) {
        const floorSigma = Math.max(baselineUsd * 0.1, 1.0);
        const effectiveScale =
          madSigma > 1e-6 ? madSigma : Math.max(stdDevUsd, floorSigma);
        const rawZ = (current.spendUsd - baselineUsd) / effectiveScale;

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
  log?: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  now?: Date;
}

/** Smallest scope first. */
const SCOPE_ORDER: ScopeType[] = ['user', 'team', 'bu', 'org'];
/** Smaller scopes that make up this share of a rise are its cause. */
const MAIN_CAUSE_SHARE = 0.5;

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
  existing: FinOpsAnomaly | undefined;
  /** Today or yesterday. Older days are saved, but nobody needs a message about them. */
  isRecent: boolean;
  continuesReportedRise: boolean;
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
    const spikes = detectSeasonalSpendAnomalies(dailyPoints, {
      minUsd: options.minUsd,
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

  // Phase 2: single batched SQL lookup for all candidate + preceding anomaly IDs
  const savedAll = new Map<string, FinOpsAnomaly>();
  if (candidateAnomalyIds.size > 0) {
    const existingRows = await services.repo.listFinOpsAnomaliesByIds(
      Array.from(candidateAnomalyIds),
    );
    for (const anomaly of existingRows) {
      savedAll.set(anomaly.anomalyId, anomaly);
    }
  }

  const rises: Rise[] = [];
  for (const { key, series, spikes, sortedDates } of detectedByScope) {
    const savedOn = (date: string) =>
      savedAll.get(buildSeasonalAnomalyId(series.scopeType, series.scopeId, date));
    const reportedInThisRun = new Set<string>();

    for (const spike of spikes) {
      const existing = savedOn(spike.date);
      const isRecent = spike.date >= yesterday;
      const continuesReportedRise = precedingDays(sortedDates, spike.date).some((date) => {
        const earlier = savedOn(date);
        return earlier ? isOpenNews(earlier) : reportedInThisRun.has(date);
      });
      if (isRecent || continuesReportedRise) reportedInThisRun.add(spike.date);
      rises.push({ key, series, spike, existing, isRecent, continuesReportedRise });
    }
  }

  const news = new Set(selectNews(rises));
  const persisted: FinOpsAnomaly[] = [];
  const savedRise = new Map<Rise, FinOpsAnomaly>();
  const toNotify: Rise[] = [];
  let newlyPersistedCount = 0;

  for (const rise of rises) {
    const { series, spike, existing, isRecent, continuesReportedRise } = rise;
    if (existing && !isRecent) {
      // That day is over, so its amount no longer changes.
      persisted.push(existing);
      continue;
    }

    // The database keeps the first `detectedAt`, so getting our own value back proves that this
    // run saved the anomaly, even when another run looked at the same moment.
    const detectedAt = isRecent ? now.toISOString() : `${spike.date}T23:59:59.000Z`;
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
      detailJson: JSON.stringify({
        date: spike.date,
        dayBucket: spike.dayBucket,
        madUsd: spike.madUsd,
        stdDevUsd: spike.stdDevUsd,
        baselineSampleSize: spike.baselineSampleSize,
        // A recent rise is either news itself or part of a rise that people hear about.
        notified: existing ? wasNotified(existing) : isRecent || continuesReportedRise,
      }),
      detectedAt,
    });
    persisted.push(row);
    savedRise.set(rise, row);
    if (existing || Date.parse(row.detectedAt) !== Date.parse(detectedAt)) continue;
    newlyPersistedCount += 1;
    if (news.has(rise)) toNotify.push(rise);
  }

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
    const rowsOf = (list: Rise[]) =>
      list.map((rise) => savedRise.get(rise)).filter((row) => row !== undefined);
    await dispatchSpendRiseNotification(
      services,
      {
        causes: rowsOf(toNotify.sort((a, b) => extraUsd(b) - extraUsd(a))),
        group: (group && savedRise.get(group)) ?? null,
        alsoHigher: rowsOf(connected.filter((r) => r !== group)),
      },
      { log: options.log },
    );
  }

  return {
    evaluatedScopes: seriesByScope.size,
    detectedCount: persisted.length,
    newlyPersistedCount,
    anomalies: persisted,
  };
}
