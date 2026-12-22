import type { FastifyBaseLogger } from 'fastify';
import type {
  FinOpsAnomaly,
  FinOpsAnomalySeverity,
  ScopeType,
} from '@agy/shared';
import type { AppServices } from '../routes/context.js';
import { dispatchAnomalyAlertNotification } from './alertDispatcher.js';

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

/**
 * Evaluates weekday-aware seasonal daily spend anomalies across enterprise scopes,
 * persists deduplicated spikes into `finops_anomalies`, and dispatches alerts for
 * newly discovered anomalies via `alertDispatcher`.
 */
export async function evaluateAndPersistSeasonalAnomalies(
  services: AppServices,
  options: EvaluateSeasonalSweepOptions = {},
): Promise<SeasonalSweepResult> {
  const now = options.now ?? new Date();
  const lookbackDays = Math.max(10, Math.min(90, Math.floor(options.lookbackDays ?? 35)));
  const sinceIso = new Date(now.getTime() - lookbackDays * 86_400_000).toISOString();
  const scopeTypes = options.scopeTypes ?? (['org', 'bu', 'team', 'user'] as ScopeType[]);
  const scopeTypeSet = new Set<ScopeType>(scopeTypes);

  const [buckets, orgs, bus, teams, users, existingAnomalies] = await Promise.all([
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getUsageAnalyticsBuckets({ sinceIso })
          .catch(() => services.repo.getUsageAnalyticsBuckets({ sinceIso }))
      : services.repo.getUsageAnalyticsBuckets({ sinceIso }),
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(),
    services.repo.listFinOpsAnomalies({ anomalyType: 'daily_spike', limit: 500 }),
  ]);

  const orgNames = new Map(orgs.map((o) => [o.orgId, o.name]));
  const buNames = new Map(bus.map((b) => [b.buId, b.name]));
  const teamNames = new Map(teams.map((t) => [t.teamId, t.name]));
  const userNames = new Map(users.map((u) => [u.userId, `${u.displayName} (${u.email})`]));
  const existingIds = new Set(existingAnomalies.map((a) => a.anomalyId));

  type ScopeSeriesKey = string; // `${scopeType}:${scopeId}`
  const seriesByScope = new Map<
    ScopeSeriesKey,
    { scopeType: ScopeType; scopeId: string; scopeName: string; byDate: Map<string, number> }
  >();

  const addSpend = (scopeType: ScopeType, scopeId: string, scopeName: string, date: string, usd: number) => {
    if (!scopeTypeSet.has(scopeType) || !scopeId || usd <= 0) return;
    const key = `${scopeType}:${scopeId}`;
    let entry = seriesByScope.get(key);
    if (!entry) {
      entry = { scopeType, scopeId, scopeName, byDate: new Map() };
      seriesByScope.set(key, entry);
    }
    entry.byDate.set(date, (entry.byDate.get(date) ?? 0) + usd);
  };

  for (const row of buckets) {
    const date = String(row.usageDate ?? '').trim().slice(0, 10);
    if (!ISO_DATE_REGEX.test(date)) continue;
    const usd = Number(row.estimatedUsd ?? 0);
    if (!Number.isFinite(usd) || usd <= 0) continue;

    addSpend('org', row.orgId, orgNames.get(row.orgId) ?? row.orgId, date, usd);
    addSpend('bu', row.buId, buNames.get(row.buId) ?? row.buId, date, usd);
    addSpend('team', row.teamId, teamNames.get(row.teamId) ?? row.teamId, date, usd);
    addSpend(
      'user',
      row.userId,
      userNames.get(row.userId) ?? row.userEmail ?? row.userId,
      date,
      usd,
    );
  }

  const persisted: FinOpsAnomaly[] = [];
  const newlyPersisted: FinOpsAnomaly[] = [];

  for (const entry of seriesByScope.values()) {
    const dailyPoints: DailySpendPoint[] = Array.from(entry.byDate.entries()).map(
      ([date, spendUsd]) => ({ date, spendUsd }),
    );
    const spikes = detectSeasonalSpendAnomalies(dailyPoints, {
      minUsd: options.minUsd,
      zThreshold: options.zThreshold,
      criticalZThreshold: options.criticalZThreshold,
      minBaselinePoints: options.minBaselinePoints,
      lookbackWindow: options.lookbackWindow,
      latestOnly: options.latestOnly,
    });

    for (const spike of spikes) {
      const anomalyId = buildSeasonalAnomalyId(entry.scopeType, entry.scopeId, spike.date);
      const isNew = !existingIds.has(anomalyId);
      const saved = await services.repo.upsertFinOpsAnomaly({
        anomalyId,
        scopeType: entry.scopeType,
        scopeId: entry.scopeId,
        scopeName: entry.scopeName,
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
        }),
        detectedAt: `${spike.date}T23:59:59.000Z`,
      });
      persisted.push(saved);
      if (isNew) {
        existingIds.add(anomalyId);
        newlyPersisted.push(saved);
      }
    }
  }

  if (newlyPersisted.length > 0) {
    await Promise.allSettled(
      newlyPersisted.map((anomaly) =>
        dispatchAnomalyAlertNotification(services, anomaly, { log: options.log }),
      ),
    );
  }

  return {
    evaluatedScopes: seriesByScope.size,
    detectedCount: persisted.length,
    newlyPersistedCount: newlyPersisted.length,
    anomalies: persisted,
  };
}
