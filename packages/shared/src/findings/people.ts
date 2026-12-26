import type { PeopleSpread } from '../series.js';
import type { PaginatedUsersFacets } from '../types.js';
import { countOf, wholePercent, type Finding } from './format.js';

/** Users near a budget cap, on fallback models, or blocked, versus users within limits. */
export function describePeopleNeedingALook(
  facets: Pick<PaginatedUsersFacets, 'healthy' | 'alert' | 'downgraded' | 'blocked'>,
): Finding {
  const look = facets.alert + facets.downgraded + facets.blocked;
  if (look + facets.healthy === 0) return null;
  if (look === 0) {
    return facets.healthy === 1 ? '1 user is within budget thresholds.' : 'All users are within budget thresholds.';
  }
  const rest = facets.healthy;
  if (rest === 0) return `**${countOf(look, 'user', 'users')}** at or nearing a budget cap.`;
  return `**${countOf(look, 'user', 'users')}** at or nearing a budget cap; ${rest.toLocaleString('en-US')} within limits.`;
}

/**
 * Picks the top spenders that stand strictly apart above the main crowd in `PeopleDots`,
 * so the chart and its findings always count and sum the exact same people.
 */
export function selectPeopleOutliers<T extends { spendUsd: number }>(spread: {
  bins?: ReadonlyArray<{ toUsd: number; count: number }>;
  top: readonly T[];
}): T[] {
  const bins = (spread.bins ?? []).filter((b) => Number.isFinite(b.toUsd) && b.toUsd > 0);
  if (bins.length === 0) return [...spread.top];
  const counts = bins.map((b) => Math.max(0, Math.round(Number.isFinite(b.count) ? b.count : 0)));
  const everyone = counts.reduce((a, b) => a + b, 0);
  if (everyone <= spread.top.length) return [...spread.top];
  let peakIdx = 0;
  for (let i = 1; i < counts.length; i += 1) {
    if (counts[i] > counts[peakIdx]) peakIdx = i;
  }
  let endCluster = peakIdx;
  for (let i = peakIdx; i < counts.length; i += 1) {
    if (counts[i] >= 3) endCluster = i;
    else if (i > endCluster + 1) break;
  }
  const crowdCapUsd = bins[endCluster]?.toUsd ?? 0;
  if (!(crowdCapUsd > 0)) return [...spread.top];
  return spread.top.filter((t) => Number.isFinite(t.spendUsd) && t.spendUsd >= crowdCapUsd);
}

/** What the highest spenders, drawn as large dots, make up together. */
export function describePeopleSpread(
  spread: Pick<PeopleSpread, 'top' | 'activeCount' | 'totalUsd'> & Partial<Pick<PeopleSpread, 'bins'>>,
): Finding {
  const outliers = selectPeopleOutliers(spread);
  const count = outliers.length;
  if (count === 0 || spread.activeCount <= count) return null;
  const outlierUsd = outliers.reduce((sum, p) => sum + p.spendUsd, 0);
  const rawShare = wholePercent(outlierUsd, spread.totalUsd);
  if (rawShare === null) return null;
  const share = outlierUsd < spread.totalUsd ? Math.min(99, rawShare) : rawShare;
  if (share < 25 || share <= (200 * count) / spread.activeCount) return null;
  return `**${countOf(count, 'user', 'users')}** ${count === 1 ? 'accounts' : 'account'} for **${share}%** of total spend.`;
}
