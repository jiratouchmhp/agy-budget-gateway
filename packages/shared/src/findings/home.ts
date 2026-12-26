import { countOf, wholePercent, type Finding } from './format.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_MS = 86_400_000;

/** "December 28" for a YYYY-MM-DD date. */
function dayAndMonth(date: string): string {
  const [, month, day] = date.split('-').map(Number);
  return `${MONTHS[month - 1]} ${day}`;
}

function listOf(parts: readonly string[]): string {
  return parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const mean = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

export interface HomeCapOutlook {
  name: string;
  /** Null without a cap. */
  usedPct: number | null;
  /** YYYY-MM-DD when the cap is used up at the current pace. */
  stopsOn: string | null;
}

/** Which budgets have reached their cap, or are projected to reach it first. */
export function describeCapsRunningOut(rows: readonly HomeCapOutlook[], noun = 'budgets'): Finding {
  const names = (list: readonly HomeCapOutlook[]) =>
    list.length > 2 ? `**${list.length.toLocaleString('en-US')} ${noun}**` : listOf(list.map((r) => `**${r.name}**`));
  const empty = rows.filter((r) => r.usedPct !== null && r.usedPct >= 100);
  if (empty.length > 0) {
    return `${names(empty)} ${empty.length === 1 ? 'has' : 'have'} reached ${empty.length === 1 ? 'its' : 'their'} monthly cap.`;
  }
  const next = rows.filter((r) => r.stopsOn !== null).sort((a, b) => a.stopsOn!.localeCompare(b.stopsOn!));
  if (next.length === 0) return null;
  const first = next.filter((r) => r.stopsOn === next[0].stopsOn);
  return `${names(first)} ${first.length === 1 ? 'is' : 'are'} projected to reach ${first.length === 1 ? 'its' : 'their'} cap on ${dayAndMonth(next[0].stopsOn!)}.`;
}

/** The largest share of spend, when it stands out and there is something to compare it with. */
export function describeLargestShare(rows: ReadonlyArray<{ name: string; usd: number }>, totalUsd: number): Finding {
  const positive = rows.filter((r) => r.usd > 0);
  const top = [...positive].sort((a, b) => b.usd - a.usd)[0];
  const share = top ? wholePercent(top.usd, totalUsd) : null;
  if (!top || share === null || share < 10 || rows.length < 2) return null;
  if (positive.length === 1 && top.usd >= totalUsd - 1e-9) return `**${top.name}** accounts for 100% of spend.`;
  return `**${top.name}** accounts for **${Math.min(99, share)}%** of spend.`;
}

/**
 * The day from which daily spend is at least twice what it was, or null when there is no clear step. Needs three days
 * on each side. Leave out a day that is not over yet.
 */
export function findStepUp(days: ReadonlyArray<{ date: string; totalUsd: number }>): string | null {
  let best: { date: string; score: number } | null = null;
  for (let i = 3; i <= days.length - 3; i += 1) {
    const before = mean(days.slice(0, i).map((d) => d.totalUsd));
    const after = mean(days.slice(i).map((d) => d.totalUsd));
    if (after <= 0 || after < before * 2) continue;
    const score = (after - before) * Math.sqrt((i * (days.length - i)) / days.length);
    if (!best || score > best.score) best = { date: days[i].date, score };
  }
  return best?.date ?? null;
}

/** What changed since the month before, on the same days of both. */
export function describeChange(input: {
  deltaUsd: number;
  days: ReadonlyArray<{ date: string; totalUsd: number }>;
  /** A finished month is compared as a whole. */
  wholeMonth: boolean;
  money: (usd: number) => string;
}): Finding {
  if (input.deltaUsd === 0) return null;
  const absText = input.money(Math.abs(input.deltaUsd));
  if (!/[1-9]/.test(absText)) return null;
  const phrase = /^(?:under|less than)\b/i.test(absText);
  const amount = phrase
    ? `**${input.deltaUsd > 0 ? 'Up' : 'Down'} ${absText}**`
    : `**${input.deltaUsd > 0 ? '+' : '−'}${absText}**`;
  const since = input.deltaUsd > 0 ? findStepUp(input.days) : null;
  const span = input.wholeMonth ? 'vs. prior month' : 'vs. same period last month';
  return `${amount} ${span}.${since ? ` Daily spend increased starting ${dayAndMonth(since)}.` : ''}`;
}

/** The estimated savings available, as one amount. */
export function describeSavings(monthlyUsd: number, changes: number, money: (usd: number) => string): Finding {
  if (changes === 0 || monthlyUsd <= 0) return null;
  return `Estimated **${money(monthlyUsd)}/month** from ${countOf(changes, 'optimization', 'optimizations')}.`;
}

/**
 * Whether users are more active on working days. Compares the first three weeks with the last three and leaves weekends
 * out. `days` are YYYY-MM-DD without the day that is not over yet.
 */
export function describeWeekdayUse(days: readonly string[], values: readonly number[]): Finding {
  const weekdays = days
    .map((date, i) => ({ date, value: values[i] ?? 0, weekday: new Date(Date.parse(date)).getUTCDay() }))
    .filter((d) => d.weekday !== 0 && d.weekday !== 6);
  if (weekdays.length < 40) return null;
  const before = mean(weekdays.slice(0, 15).map((d) => d.value));
  const after = mean(weekdays.slice(-15).map((d) => d.value));
  if (before <= 0) return null;
  const change = Math.round((100 * (after - before)) / before);
  if (Math.abs(change) < 10) return null;
  const middle = new Date(Date.parse(weekdays[0].date) + 10 * DAY_MS);
  const part = middle.getUTCDate() <= 10 ? 'early' : middle.getUTCDate() <= 20 ? 'mid' : 'late';
  const month = MONTHS[middle.getUTCMonth()];
  return `Weekday activity is ${change > 0 ? 'up' : 'down'} **${Math.abs(change)}%** since ${part}${part === 'mid' ? '-' : ' '}${month}.`;
}

export interface OutcomeCounts {
  answered: number;
  cheaper: number;
  stopped: number;
  protected: number;
  failed: number;
  other: number;
}

/** "8 completed, 1 routed to fallback, 4 blocked by budget." */
export function describeHomeOutcomes(c: OutcomeCounts): Finding {
  const n = (value: number) => value.toLocaleString('en-US');
  const parts = [
    c.answered > 0 ? `${n(c.answered)} completed` : null,
    c.cheaper > 0 ? `${n(c.cheaper)} routed to fallback` : null,
    c.stopped > 0 ? `${n(c.stopped)} blocked by budget` : null,
    c.protected > 0 ? `${n(c.protected)} blocked by Model Armor` : null,
    c.failed > 0 ? `${n(c.failed)} failed` : null,
  ].filter((p): p is string => p !== null);
  return parts.length < 2 ? null : `${parts.slice(0, 3).join(', ')}.`;
}

/** "62 open items (**11 urgent**)." */
export function describeWaiting(waiting: number, urgent: number): Finding {
  if (waiting === 0) return null;
  return `${countOf(waiting, 'open item', 'open items')}${urgent > 0 ? ` (**${urgent.toLocaleString('en-US')} urgent**)` : ''}.`;
}
