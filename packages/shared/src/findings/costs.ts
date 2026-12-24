import type { PeopleSpread, OutcomeSeries } from '../series.js';
import type { TokenCostBreakdown } from '../types.js';
import { countOf, wholePercent, type Finding } from './format.js';
import { selectPeopleOutliers } from './people.js';

export interface NamedAmount {
  label: string;
  value: number;
}

const total = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const largest = (rows: readonly NamedAmount[]): NamedAmount | null =>
  rows.reduce<NamedAmount | null>((top, r) => (r.value > 0 && (!top || r.value > top.value) ? r : top), null);

/** Which kind of token costs more than its share of the tokens. */
export function describeTokenCost(t: TokenCostBreakdown): Finding {
  if (!(t.totalTokens > 0) || !(t.totalUsd > 0)) return null;
  const parts: Array<[name: string, tokens: number, usd: number]> = [
    ['Output is', t.outputTokens, t.outputCostUsd],
    ['Reasoning is', t.thinkingTokens, t.thinkingCostUsd],
    ['New input is', t.uncachedInputTokens, t.inputCostUsd],
  ];
  const [name, tokens, cost] = parts
    .map(([n, tok, usd]) => [n, wholePercent(tok, t.totalTokens) ?? 0, wholePercent(usd, t.totalUsd) ?? 0] as const)
    .reduce((a, b) => (b[2] - b[1] > a[2] - a[1] ? b : a));
  if (cost - tokens < 10) return null;
  return `${name} **${tokens}% of tokens** but **${cost}% of the bill**.`;
}

/** Where most of the spend comes from. */
export function describeApps(rows: readonly NamedAmount[]): Finding {
  const positive = rows.filter((r) => r.value > 0);
  const top = largest(positive);
  const share = top && wholePercent(top.value, total(positive.map((r) => r.value)));
  if (!top || !share) return null;
  if (positive.length === 1) return `All of the spend comes from **${top.label}**.`;
  return `**${Math.min(99, share)}%** of the spend comes from **${top.label}**.`;
}

const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

export function describeVendors(rows: readonly NamedAmount[]): Finding {
  const used = rows.filter((r) => r.value > 0);
  const top = largest(used);
  if (!top) return null;
  if (used.length === 1) return `All of the spend is with **${top.label}**.`;
  const rawShare = wholePercent(top.value, total(used.map((r) => r.value)));
  if (rawShare === null) return null;
  const share = Math.min(99, rawShare);
  return `${NUMBER_WORDS[used.length] ?? used.length} vendors, one bill. **${top.label}** is ${share}%.`;
}

const clock = (hour: number) => `${String(((hour % 24) + 24) % 24).padStart(2, '0')}:00`;

/**
 * The shortest run of hours that holds at least 90% of the requests, and whether weekends are quiet.
 * `weekends` says whether the period has any. `viewer` adds the same hours where the reader is, when that is another time zone.
 */
export function describeWorkHours(
  grid: ReadonlyArray<readonly number[]>,
  timezone: string,
  viewer?: { offsetHours: number; place: string } | null,
  weekends = true,
): Finding {
  const hours = Array.from({ length: 24 }, (_, h) => total(grid.map((day) => day[h] ?? 0)));
  const all = total(hours);
  if (all < 50) return null;
  let best: { from: number; length: number } | null = null;
  for (let length = 1; length <= 14 && !best; length++) {
    let most = 0;
    for (let from = 0; from < 24; from++) {
      const inside = total(Array.from({ length }, (_, i) => hours[(from + i) % 24]));
      if (inside >= all * 0.9 && inside > most) {
        most = inside;
        best = { from, length };
      }
    }
  }
  // A quiet weekend can only be seen when there was one. Below this a weekend day has less than a third of the requests of a weekday.
  const weekday = total(grid.slice(0, 5).flat()) / 5;
  const weekend = total(grid.slice(5, 7).flat()) / 2;
  const quiet = weekends && weekday > 0 && weekend < weekday / 3 ? ' Quiet at weekends.' : '';
  if (!best) return quiet ? 'Busy around the clock on weekdays. Quiet at weekends.' : null;
  const { from, length } = best;
  const place = timezone.split('/').pop()!.replace(/_/g, ' ');
  if (viewer && viewer.offsetHours % 24 !== 0) {
    const at = from + viewer.offsetHours;
    return `Busiest from ${clock(from)} to ${clock(from + length)} ${place}, which is **${clock(at)} to ${clock(at + length)} in ${viewer.place}**.${quiet}`;
  }
  return `Busiest from **${clock(from)} to ${clock(from + length)}** ${place}.${quiet}`;
}

/** How much of the spend the highest spenders make up. */
export function describeTopSpenders(
  spread: Pick<PeopleSpread, 'top' | 'activeCount' | 'totalUsd'> & Partial<Pick<PeopleSpread, 'bins'>>,
): Finding {
  const { activeCount, totalUsd } = spread;
  if (activeCount < 4 || !(totalUsd > 0)) return null;
  const outliers = selectPeopleOutliers(spread);
  if (outliers.length === 0) return null;
  const n = Math.min(12, outliers.length, Math.max(1, Math.floor(activeCount / 4)));
  const topUsd = total(outliers.slice(0, n).map((p) => p.spendUsd));
  const rawShare = wholePercent(topUsd, totalUsd);
  if (!rawShare) return null;
  const share = n < activeCount && topUsd < totalUsd ? Math.min(99, rawShare) : rawShare;
  const who = n === 1 ? 'The highest spender makes' : `The top ${n} of ${activeCount.toLocaleString('en-US')} people with spend make`;
  return `${who} up **${share}% of the spend**.`;
}

/** Which unit, team or person sent the most requests. */
export function describeWhoUsedIt(rows: readonly NamedAmount[], requests: number): Finding {
  const top = largest(rows);
  if (!top || requests < 1) return null;
  if (top.value >= requests) return `**${top.label}** sent ${requests === 1 ? 'the only request' : `all ${requests.toLocaleString('en-US')} requests`}.`;
  return `**${top.label}** sent ${top.value.toLocaleString('en-US')} of ${countOf(requests, 'request', 'requests')}.`;
}

/** What happened to requests, as totals for the period. */
export function outcomeTotals(o: OutcomeSeries) {
  const sums = {
    answered: total(o.answered),
    cheaper: total(o.cheaper),
    stopped: total(o.stopped),
    protected: total(o.protected),
    failed: total(o.failed),
    other: total(o.other),
  };
  return { ...sums, all: total(Object.values(sums)) };
}

export function describeRequestOutcomes(o: OutcomeSeries): Finding {
  const t = outcomeTotals(o);
  if (t.all === 0) return null;
  const answered = wholePercent(t.answered, t.all)!;
  if (t.answered === t.all) return `All ${countOf(t.all, 'request was', 'requests were')} **answered as asked**.`;
  const reasons: Array<[number, string]> = [
    [t.cheaper, 'moved to a cheaper model'],
    [t.stopped, 'stopped by a budget or rule'],
    [t.protected, 'blocked to protect data'],
    [t.failed, 'failed'],
  ];
  const [count, what] = reasons.reduce((a, b) => (b[0] > a[0] ? b : a));
  // Rounding must not hide the ones that were not answered.
  const share = answered === 100 ? 'Over 99%' : `${answered}%`;
  const rest = count > 0 ? ` ${count.toLocaleString('en-US')} ${what}.` : '';
  return `**${share} answered as asked**.${rest}`;
}

const seconds = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

function middle(values: ReadonlyArray<number | null>): number | null {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const at = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[at] : (sorted[at - 1] + sorted[at]) / 2;
}

export function describeSpeed(typicalMs: ReadonlyArray<number | null>): Finding {
  const typical = middle(typicalMs);
  return typical === null ? null : `On most days, half the answers arrive within **${seconds(typical)}**.`;
}

/** The part of a request that took the longest. */
export function describeSlowestStep(steps: readonly NamedAmount[], totalMs: number): Finding {
  const top = largest(steps);
  const share = top && wholePercent(Math.min(top.value, totalMs), totalMs);
  return !top || !share || share < 30 ? null : `**${top.label}** took ${share}% of the time.`;
}

/** The kind of tool that agents call most. */
export function describeToolMix(rows: readonly NamedAmount[]): Finding {
  const positive = rows.filter((r) => r.value > 0);
  const top = largest(positive);
  const share = top && wholePercent(top.value, total(positive.map((r) => r.value)));
  if (!top || !share) return null;
  if (positive.length === 1) return `Every call is for **${top.label}**.`;
  return `**${top.label}** leads with ${Math.min(99, share)}% of the calls.`;
}

export function describeToolFailureCount(failed: number, all: number): Finding {
  if (all === 0) return null;
  if (failed === 0) return all === 1 ? 'The only tool call worked.' : `None of the ${all.toLocaleString('en-US')} tool calls failed.`;
  const share = wholePercent(failed, all)!;
  return `**${share === 0 ? 'Under 1%' : `${share}%`} failed**: ${failed.toLocaleString('en-US')} of ${all.toLocaleString('en-US')}.`;
}

export function describeSlowTools(tools: ReadonlyArray<{ label: string; ms: number }>): Finding {
  const top = largest(tools.map((t) => ({ label: t.label, value: t.ms })));
  return top && `1 in 20 calls to **${top.label}** takes longer than ${seconds(top.value)}.`;
}
