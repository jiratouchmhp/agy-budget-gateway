import type { AdminChangeKind } from '../adminChanges.js';
import type { FindingSeries } from '../series.js';
import type { TopUpStatus } from '../types.js';
import { countOf, wholePercent, type Finding } from './format.js';

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** "December 22" for `2026-12-22`. */
function dayName(day: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

/** Which day stands out in a chart of records by day. `totals` lines up with `days`. */
export function describeRecordDays(days: readonly string[], totals: readonly number[], one: string, many: string): Finding {
  const total = sum(totals);
  if (total === 0) return null;
  const top = Math.max(...totals);
  const busiest = totals.indexOf(top);
  if (top === total) {
    return total === 1
      ? `1 ${one} occurred on **${dayName(days[busiest])}**.`
      : `All ${countOf(total, one, many)} occurred on **${dayName(days[busiest])}**.`;
  }
  const isAlone = totals.lastIndexOf(top) === busiest;
  if (isAlone && top >= (1.3 * total) / days.length) return `Peak volume on **${dayName(days[busiest])}** (${countOf(top, one, many)}).`;
  return `**${countOf(total, one, many)}** across ${countOf(days.length, 'day', 'days')}.`;
}

/** What happened to the prompts with a finding. */
export function describeFindingKinds(series: Pick<FindingSeries, 'types' | 'hiddenCount' | 'blockedCount'>): Finding {
  const total = series.hiddenCount + series.blockedCount;
  if (total === 0) return null;
  if (series.blockedCount === 0) return 'All findings were **masked** before reaching the model.';
  if (series.hiddenCount === 0) return 'All flagged prompts were **blocked**.';
  return `**${series.blockedCount.toLocaleString('en-US')} blocked**; ${series.hiddenCount.toLocaleString('en-US')} masked before reaching the model.`;
}

/** How many budget alerts reached a 100% cap threshold. */
export function describeLimitsPassed(alerts: ReadonlyArray<{ thresholdPct: number }>): Finding {
  if (alerts.length === 0) return null;
  const atCap = alerts.filter((a) => a.thresholdPct >= 100).length;
  if (atCap === 0) return 'No alerts reached a 100% budget cap.';
  if (atCap === alerts.length) return 'All alerts were triggered at **100% of cap**.';
  return `**${atCap.toLocaleString('en-US')} of ${alerts.length.toLocaleString('en-US')}** alerts hit a 100% budget cap.`;
}

/** How decided requests ended. Pending requests are counted separately when none are decided. */
export function describeRequestResults(requests: ReadonlyArray<{ status: TopUpStatus }>): Finding {
  const count = (s: TopUpStatus) => requests.filter((r) => r.status === s).length;
  const waiting = count('pending');
  // An approved budget that has expired was still approved.
  const approved = count('approved') + count('expired');
  const decided = approved + count('rejected');
  if (decided === 0) return waiting > 0 ? `**${countOf(waiting, 'request', 'requests')}** pending review; none decided yet.` : null;
  if (approved === decided) return 'All reviewed requests were **approved**.';
  return `**${approved.toLocaleString('en-US')} of ${decided.toLocaleString('en-US')}** reviewed requests were approved.`;
}

export const DECISION_TIME_STEPS = [
  { label: 'Under 1 hour', maxHours: 1 },
  { label: '1–4 hours', maxHours: 4 },
  { label: '4–24 hours', maxHours: 24 },
  { label: '1–3 days', maxHours: 72 },
  { label: 'Over 3 days', maxHours: Infinity },
] as const;

/** Hours between asking and the decision, for requests a person decided. */
export function decisionHours(requests: ReadonlyArray<{ createdAt: string; decidedAt: string | null }>): number[] {
  return requests.flatMap((r) => {
    const hours = r.decidedAt ? (Date.parse(r.decidedAt) - Date.parse(r.createdAt)) / 3_600_000 : NaN;
    return Number.isFinite(hours) && hours >= 0 ? [hours] : [];
  });
}

export function countDecisionTimes(hours: readonly number[]): number[] {
  return DECISION_TIME_STEPS.map((step, i) => hours.filter((h) => h < step.maxHours && (i === 0 || h >= DECISION_TIME_STEPS[i - 1].maxHours)).length);
}

function duration(hours: number): string {
  if (hours * 60 < 1) return 'under 1 minute';
  if (hours < 1) return countOf(Math.round(hours * 60), 'minute', 'minutes');
  if (hours < 48) return countOf(Math.round(hours), 'hour', 'hours');
  return countOf(Math.round(hours / 24), 'day', 'days');
}

export function describeDecisionTimes(hours: readonly number[]): Finding {
  if (hours.length === 0) return null;
  const sorted = [...hours].sort((a, b) => a - b);
  if (sorted.length < 3) return `Longest review time: **${duration(sorted[sorted.length - 1])}**.`;
  return `Median review time: **${duration(sorted[Math.floor((sorted.length - 1) / 2)])}**.`;
}

export const ADMIN_CHANGE_KIND_LABELS: Record<AdminChangeKind, string> = {
  budgets: 'Budgets',
  people: 'Users and teams',
  access: 'Identity and access',
  models: 'Models',
  other: 'Other',
};

/** Who makes the changes. `total` counts all actors, `top` the most frequent actors. */
export function describeChangePeople(people: { total: number; top: ReadonlyArray<{ count: number; name: string }> }, changes: number): Finding {
  const first = people.top[0];
  if (!first || changes === 0) return null;
  if (people.total === 1) return `All changes were made by **${first.name}**.`;
  const rawShare = wholePercent(first.count, changes) ?? 0;
  const share = first.count < changes ? Math.min(99, rawShare) : rawShare;
  return share >= 40 ? `**${first.name}** made **${share}%** of all changes.` : `**${countOf(people.total, 'user', 'users')}** made changes.`;
}
