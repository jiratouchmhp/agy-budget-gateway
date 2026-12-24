import type { AccessSummary } from '../series.js';
import { countOf, wholePercent, type Finding } from './format.js';

type Roles = AccessSummary['roles'];

const add = (values: readonly number[]): number => values.reduce((total, n) => total + n, 0);

/** Who can see or change more than their own use. */
export function describeExtraAccess(roles: Roles): Finding {
  const everyone = add(roles.map((r) => r.count));
  if (everyone === 0) return null;
  const others = roles.find((r) => r.role === 'developer')?.count ?? 0;
  const more = everyone - others;
  if (more === 0) return 'Everyone only sees their own use.';
  if (others === 0) return `**${countOf(more, 'person', 'people')}**, and nobody else has an account yet.`;
  return `**${countOf(more, 'person', 'people')}**. The other ${others.toLocaleString('en-US')} only see their own use.`;
}

/** When keys run out. The first week is this week and the last entry holds everything later. */
export function describeKeyExpiry(weeks: AccessSummary['keysByWeek'], withoutExpiry: number): Finding {
  const total = add(weeks.map((w) => w.count));
  if (total + withoutExpiry === 0) return null;
  const now = weeks[0]?.count ?? 0;
  const later = weeks.slice(1, -1);
  const soon = add(later.map((w) => w.count));
  const next = later.find((w) => w.count > 0);
  if (now > 0) {
    const rest = next ? `, ${soon.toLocaleString('en-US')} more from ${next.label}` : '';
    return `**${countOf(now, 'key', 'keys')}** ${now === 1 ? 'expires' : 'expire'} this week${rest}.`;
  }
  if (next) return `**${countOf(soon, 'key', 'keys')}** ${soon === 1 ? 'expires' : 'expire'} soon, the first in the week of ${next.label}.`;
  if (total === 0) return `**${countOf(withoutExpiry, 'key', 'keys')}** without an end date.`;
  return `No key expires in the next ${countOf(Math.max(1, weeks.length - 1), 'week', 'weeks')}.`;
}

/** How far the laptops are on one version of the app. */
export function describeDeviceVersions(versions: AccessSummary['devicesByVersion']): Finding {
  const total = add(versions.map((v) => v.count));
  const known = versions.filter((v) => v.version);
  if (total === 0 || known.length === 0) return null;
  if (known.length === 1 && known[0].count === total) return `All run version **${known[0].version}**.`;
  const first = known.reduce((a, b) => (b.count > a.count ? b : a));
  const rawShare = wholePercent(first.count, total) ?? 0;
  const share = first.count < total ? Math.min(99, rawShare) : rawShare;
  return `**${share}%** run version ${first.version}.`;
}

/** How many laptops are really in use. */
export function describeLastSeen(groups: AccessSummary['devicesByLastSeen']): Finding {
  const total = add(groups.map((g) => g.count));
  if (total === 0) return null;
  const at = (name: string) => groups.find((g) => g.lastSeen === name)?.count ?? 0;
  if (at('older') > 0) return `**${countOf(at('older'), 'laptop', 'laptops')}** not seen for more than 30 days.`;
  const week = at('day') + at('week');
  return week === total ? 'All were used in the last 7 days.' : `**${week} of ${total}** were used in the last 7 days.`;
}

/** The workload that is closest to its budget. */
export function describeWorkloadBudgets(items: ReadonlyArray<{ name: string; spentUsd: number; capUsd: number }>): Finding {
  const capped = items.filter((i) => i.capUsd > 0);
  if (capped.length === 0) return null;
  if (capped.every((i) => i.spentUsd === 0)) return 'Nothing spent this month.';
  const top = capped.reduce((a, b) => (b.spentUsd / b.capUsd > a.spentUsd / a.capUsd ? b : a));
  const pct = (100 * top.spentUsd) / top.capUsd;
  if (pct >= 100) return `**${top.name}** has used all of its budget.`;
  return `**${top.name}** is closest, with ${pct < 1 ? 'under 1' : Math.floor(pct)}% used.`;
}

/** Tokens that run out soon or never. `daysLeft` is null when a token has no end date. */
export function describeTokenExpiry(tokens: ReadonlyArray<{ daysLeft: number | null }>): Finding {
  if (tokens.length === 0) return null;
  const soon = tokens.filter((t) => t.daysLeft !== null && t.daysLeft <= 30).length;
  const never = tokens.filter((t) => t.daysLeft === null).length;
  if (soon > 0) return `**${countOf(soon, 'token', 'tokens')}** ${soon === 1 ? 'runs' : 'run'} out within 30 days.`;
  if (never > 0) return `**${countOf(never, 'token', 'tokens')}** ${never === 1 ? 'has' : 'have'} no end date.`;
  return 'None run out within 30 days.';
}

/** What is left to decide over all reviews. */
export function describeReviewsLeft(reviews: ReadonlyArray<{ waiting: number }>): Finding {
  if (reviews.length === 0) return null;
  const waiting = add(reviews.map((r) => r.waiting));
  if (waiting === 0) return 'Every decision is made.';
  return `**${countOf(waiting, 'person', 'people')}** still to check.`;
}
