import type { AdminChangeKind } from '../adminChanges.js';
import type { FindingSeries } from '../series.js';
import type { TopUpStatus } from '../types.js';
import { countOf, wholePercent, type Finding } from './format.js';

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** "22 December" for `2026-12-22`. */
function dayName(day: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

/** Which day stands out in a chart of records by day. `totals` lines up with `days`. */
export function describeRecordDays(days: readonly string[], totals: readonly number[], one: string, many: string): Finding {
  const total = sum(totals);
  if (total === 0) return null;
  const top = Math.max(...totals);
  const busiest = totals.indexOf(top);
  if (top === total) return total === 1 ? `One ${one}, on **${dayName(days[busiest])}**.` : `All ${countOf(total, one, many)} came on **${dayName(days[busiest])}**.`;
  const isAlone = totals.lastIndexOf(top) === busiest;
  if (isAlone && top >= (1.3 * total) / days.length) return `Busiest on **${dayName(days[busiest])}**, with ${countOf(top, one, many)}.`;
  return `**${countOf(total, one, many)}** in ${countOf(days.length, 'day', 'days')}.`;
}

/** What happened to the prompts with a finding. */
export function describeFindingKinds(series: Pick<FindingSeries, 'types' | 'hiddenCount' | 'blockedCount'>): Finding {
  const total = series.hiddenCount + series.blockedCount;
  if (total === 0) return null;
  if (series.blockedCount === 0) return 'All were **hidden** before the model saw them.';
  if (series.hiddenCount === 0) return 'All were **blocked**.';
  return `**${series.blockedCount.toLocaleString('en-US')} blocked**, the rest hidden before the model saw them.`;
}

/** How far budgets got, from the limit each alert is about. */
export function describeLimitsPassed(alerts: ReadonlyArray<{ thresholdPct: number }>): Finding {
  if (alerts.length === 0) return null;
  const atCap = alerts.filter((a) => a.thresholdPct >= 100).length;
  if (atCap === 0) return 'Nobody reached a cap.';
  if (atCap === alerts.length) return 'Every alert is about a **full cap**.';
  return `**${atCap.toLocaleString('en-US')} of ${alerts.length.toLocaleString('en-US')}** are about a full cap.`;
}

/** How decided requests ended. Requests that still wait are left out. */
export function describeRequestResults(requests: ReadonlyArray<{ status: TopUpStatus }>): Finding {
  const count = (s: TopUpStatus) => requests.filter((r) => r.status === s).length;
  const waiting = count('pending');
  // An approved budget that has run out was still approved.
  const approved = count('approved') + count('expired');
  const decided = approved + count('rejected');
  if (decided === 0) return waiting > 0 ? `**${waiting.toLocaleString('en-US')}** still waiting, none decided yet.` : null;
  if (approved === decided) return 'Every decision was a **yes**.';
  return `**${approved.toLocaleString('en-US')} of ${decided.toLocaleString('en-US')}** decisions were a yes.`;
}

export const DECISION_TIME_STEPS = [
  { label: 'Under 1 hour', maxHours: 1 },
  { label: '1 to 4 hours', maxHours: 4 },
  { label: '4 to 24 hours', maxHours: 24 },
  { label: '1 to 3 days', maxHours: 72 },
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
  if (hours * 60 < 1) return 'a minute';
  if (hours < 1) return countOf(Math.round(hours * 60), 'minute', 'minutes');
  if (hours < 48) return countOf(Math.round(hours), 'hour', 'hours');
  return countOf(Math.round(hours / 24), 'day', 'days');
}

export function describeDecisionTimes(hours: readonly number[]): Finding {
  if (hours.length === 0) return null;
  const sorted = [...hours].sort((a, b) => a - b);
  if (sorted.length < 3) return `The slowest took **${duration(sorted[sorted.length - 1])}**.`;
  return `Half are decided within **${duration(sorted[Math.floor((sorted.length - 1) / 2)])}**.`;
}

export const ADMIN_CHANGE_KIND_LABELS: Record<AdminChangeKind, string> = {
  budgets: 'Budgets',
  people: 'People and teams',
  access: 'Sign-in and access',
  models: 'Models',
  other: 'Everything else',
};

/** Who makes the changes. `total` counts all people, `top` the first few. */
export function describeChangePeople(people: { total: number; top: ReadonlyArray<{ count: number; name: string }> }, changes: number): Finding {
  const first = people.top[0];
  if (!first || changes === 0) return null;
  if (people.total === 1) return `All by **${first.name}**.`;
  const rawShare = wholePercent(first.count, changes) ?? 0;
  const share = first.count < changes ? Math.min(99, rawShare) : rawShare;
  return share >= 40 ? `**${first.name}** made ${share}% of them.` : `**${countOf(people.total, 'person', 'people')}** made changes.`;
}
