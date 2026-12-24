import { countOf, wholePercent, type Finding } from './format.js';

/** How far below the list price the bill already is. */
export function describeListPrice(paidUsd: number, savedUsd: number): Finding {
  const less = wholePercent(savedUsd, paidUsd + savedUsd);
  return less !== null && less >= 1 ? `You already paid **${less}% less** than list price.` : null;
}

const longDay = (dateKey: string): string =>
  new Date(`${dateKey}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

const mean = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0) / values.length;

/**
 * The day after which a daily percentage stayed on another level, when the difference is at least four points.
 * Both levels are the plain average of the days on that side. Days without requests are left out.
 */
export function describeLevelChange(days: readonly { date: string; pct: number | null }[]): Finding {
  const known = days.filter((d): d is { date: string; pct: number } => d.pct !== null);
  let best: { at: number; before: number; after: number } | null = null;
  for (let i = 3; i <= known.length - 3; i++) {
    const before = mean(known.slice(0, i).map((d) => d.pct));
    const after = mean(known.slice(i).map((d) => d.pct));
    if (!best || Math.abs(after - before) > Math.abs(best.after - best.before)) best = { at: i, before, after };
  }
  if (!best || Math.abs(best.after - best.before) < 4) return null;
  const verb = best.after < best.before ? 'Fell' : 'Rose';
  return `${verb} from ${Math.round(best.before)}% to ${Math.round(best.after)}% on ${longDay(known[best.at].date)}.`;
}

export interface ModelShare {
  displayName: string;
  requestSharePct: number;
  spendSharePct: number;
}

/** The model that takes much more of the spend than of the requests. */
export function describeModelShare(models: readonly ModelShare[]): Finding {
  if (models.length < 2) return null;
  const gap = (m: ModelShare) => m.spendSharePct - m.requestSharePct;
  const top = models.reduce((a, b) => (gap(b) > gap(a) ? b : a));
  if (gap(top) < 5) return null;
  return `**${top.displayName}** gets ${Math.round(top.requestSharePct)}% of requests but ${Math.round(top.spendSharePct)}% of spend.`;
}

/** How far apart the real prices of models are. */
export function describePriceSpread(models: readonly { displayName: string; usdPer1m: number }[]): Finding {
  const priced = models.filter((m) => m.usdPer1m > 0);
  if (priced.length < 2) return null;
  const high = priced.reduce((a, b) => (b.usdPer1m > a.usdPer1m ? b : a));
  const low = priced.reduce((a, b) => (b.usdPer1m < a.usdPer1m ? b : a));
  const times = high.usdPer1m / low.usdPer1m;
  if (times < 2) return null;
  return `**${high.displayName}** cost ${times < 10 ? times.toFixed(1).replace(/\.0$/, '') : Math.round(times)} times as much as ${low.displayName}.`;
}

/** Prompts past the point where a model charges more per token. */
export function describeLongPrompts(requests: number, longRequests: number): Finding {
  if (requests <= 0) return longRequests > 0 ? `${countOf(longRequests, 'prompt was', 'prompts were')} over 100,000 tokens.` : null;
  return `${countOf(requests, 'request', 'requests')} paid the higher price for very long prompts.`;
}
