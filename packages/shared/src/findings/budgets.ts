import type { BudgetStatus } from '../types.js';
import { wholePercent, type Finding } from './format.js';

/** One cap on the Budgets page, with what is expected of it this month. */
export interface CapForecast {
  name: string;
  kind: 'org' | 'unit' | 'team';
  status: BudgetStatus;
  /** Null when there is no cap. */
  capUsd: number | null;
  usedUsd: number;
  projectedEndUsd: number | null;
  /** YYYY-MM-DD. */
  cheaperFrom: string | null;
  stopsOn: string | null;
}

export interface CapOutlook {
  tone: 'good' | 'warn' | 'bad' | 'blue';
  title: string;
}

const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

/** "Two teams", "12 units", or "3 budgets" when they are of different kinds. */
function countCaps(caps: readonly CapForecast[]): string {
  const kinds = new Set(caps.map((c) => c.kind));
  const noun = kinds.size > 1 || kinds.has('org') ? 'budgets' : kinds.has('unit') ? 'units' : 'teams';
  return `${NUMBER_WORDS[caps.length] ?? caps.length.toLocaleString('en-US')} ${noun}`;
}

/** "28 December" from "2026-12-28". */
function dayOfMonth(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
}

/** The caps that come first on this date. */
function earliest(caps: readonly CapForecast[], dateOf: (c: CapForecast) => string | null) {
  const dated = caps.filter((c) => dateOf(c) !== null);
  if (dated.length === 0) return null;
  const day = dated.map((c) => dateOf(c) as string).reduce((a, b) => (b < a ? b : a));
  return { day, caps: dated.filter((c) => dateOf(c) === day) };
}

/** Whether spend is expected to pass this cap before the month ends, or already has. */
export function willGoOver(cap: Pick<CapForecast, 'capUsd' | 'usedUsd' | 'projectedEndUsd' | 'stopsOn'>): boolean {
  if (cap.capUsd === null || cap.capUsd <= 0) return false;
  return cap.stopsOn !== null || Math.max(cap.usedUsd, cap.projectedEndUsd ?? 0) > cap.capUsd;
}

/** The first cap that runs out, in one line. A budget paused at zero is a decision, so it is left out. */
export function describeFirstCap(all: readonly CapForecast[]): CapOutlook {
  const caps = all.filter((c) => c.capUsd !== null && c.capUsd > 0);
  if (caps.length === 0) {
    return { tone: 'blue', title: all.some((c) => c.capUsd !== null) ? 'Every budget is paused' : 'No monthly caps are set' };
  }

  const stopped = caps.filter((c) => c.status === 'blocked');
  if (stopped.some((c) => c.kind === 'org')) return { tone: 'bad', title: 'The organization cap is used up' };
  if (stopped.length === 1) return { tone: 'bad', title: `${stopped[0].name} has used up its cap` };
  if (stopped.length > 1) return { tone: 'bad', title: `${countCaps(stopped)} have used up their caps` };

  const next = earliest(caps, (c) => c.stopsOn);
  if (next) {
    const day = dayOfMonth(next.day);
    if (next.caps.some((c) => c.kind === 'org')) return { tone: 'warn', title: `The organization cap runs out on ${day}` };
    return {
      tone: 'warn',
      title: next.caps.length === 1 ? `${next.caps[0].name} will use up its cap on ${day}` : `${countCaps(next.caps)} will use up their caps on ${day}`,
    };
  }

  const cheaperNow = caps.filter((c) => c.status === 'downgraded');
  if (cheaperNow.length > 0) {
    return { tone: 'warn', title: cheaperNow.length === 1 ? `${cheaperNow[0].name} is on cheaper models now` : `${countCaps(cheaperNow)} are on cheaper models now` };
  }
  const cheaper = earliest(caps, (c) => c.cheaperFrom);
  if (cheaper) {
    const day = dayOfMonth(cheaper.day);
    return { tone: 'warn', title: cheaper.caps.length === 1 ? `${cheaper.caps[0].name} moves to cheaper models on ${day}` : `${countCaps(cheaper.caps)} move to cheaper models on ${day}` };
  }

  const near = caps.filter((c) => c.status === 'alert');
  if (near.length > 0) {
    return { tone: 'warn', title: near.length === 1 ? `${near[0].name} is close to its cap` : `${countCaps(near)} are close to their caps` };
  }
  if (caps.every((c) => c.usedUsd < c.capUsd! / 2)) return { tone: 'good', title: 'Plenty of room in every budget' };
  return { tone: 'good', title: 'No budget is close to its cap' };
}

/** Says when units fill their caps at very different speeds, which is a reason to move budget. */
export function describeBudgetSplit(units: ReadonlyArray<{ name: string; capUsd: number | null; usedUsd: number }>): Finding {
  const used = units
    .filter((u) => u.capUsd !== null && u.capUsd > 0)
    .map((u) => ({
      name: u.name,
      usedUsd: u.usedUsd,
      ratio: u.usedUsd / u.capUsd!,
      pct: wholePercent(u.usedUsd, u.capUsd!) ?? 0,
    }))
    .sort((a, b) => b.ratio - a.ratio);
  if (used.length < 2) return null;
  const [most] = used;
  const least = used[used.length - 1];
  if (most.pct < 25 || most.pct - least.pct < 10) return null;
  const leastText = least.usedUsd > 0 && least.pct === 0 ? 'under 1%' : `${least.pct}%`;
  return `**${most.name}** has used **${most.pct}%** of its cap, ${least.name} **${leastText}**.`;
}
