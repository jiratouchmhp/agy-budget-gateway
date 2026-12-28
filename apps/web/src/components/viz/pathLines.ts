/** Small shared pieces for cards that draw a SeriesPathChart. */
import { formatDisplayCurrency } from '../../utils/format';
import { money } from './text';

/** More lines than this cannot be told apart. */
export const MOST_LINES = 8;

export const LINE_COLORS = [
  'var(--viz-1)',
  'var(--viz-2)',
  'var(--viz-3)',
  'var(--viz-4)',
  'var(--chart-orange)',
  'var(--heat-3)',
  'var(--viz-1-strong)',
  'var(--subtle)',
] as const;

export const lineColor = (i: number): string => LINE_COLORS[i % LINE_COLORS.length];

/** Like `money`, but a tenth of a cent stays readable. One request often costs less than a cent. */
export function smallMoney(usd: number): string {
  if (!(usd > 0) || usd >= 0.1) return money(usd);
  if (usd < 0.0001) return `<${formatDisplayCurrency(0.0001, { decimals: 4 })}`;
  return formatDisplayCurrency(usd, { decimals: usd < 0.01 ? 4 : 3 });
}

/** "3.1× the cost", "40% more cost", "the same time". */
export function ratioText(now: number, before: number, noun: string): string {
  if (!(before > 0) || !(now >= 0)) return `the same ${noun}`;
  const r = now / before;
  if (r >= 1.95) return `${r >= 9.95 ? Math.round(r) : Number(r.toFixed(1))}× the ${noun}`;
  const pct = Math.round(Math.abs(r - 1) * 100);
  if (pct < 3) return `the same ${noun}`;
  return `${pct}% ${r > 1 ? 'more' : 'less'} ${noun}`;
}

/** "Top 8 of 21 models by spend." Nothing when every line is shown. */
export function shownOf(shown: number, all: number, nouns: string): string {
  return all > shown ? `Top ${shown} of ${all.toLocaleString('en-US')} ${nouns} by spend.` : '';
}
