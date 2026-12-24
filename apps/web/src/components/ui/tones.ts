/** How something is going. `blue` and `plain` say nothing about it. */
export type Tone = 'blue' | 'good' | 'warn' | 'hot' | 'bad' | 'plain';

/** Soft background with readable text on it. */
export const TONE_SOFT: Record<Tone, string> = {
  blue: 'bg-accent-subtle text-plot',
  good: 'bg-good-soft text-good',
  warn: 'bg-warn-soft text-warn',
  hot: 'bg-hot-soft text-hot',
  bad: 'bg-bad-soft text-bad',
  plain: 'bg-well text-mid',
};

export const TONE_FILL: Record<Tone, string> = {
  blue: 'var(--viz-1)',
  good: 'var(--good-fill)',
  warn: 'var(--warn-fill)',
  hot: 'var(--hot-fill)',
  bad: 'var(--bad-fill)',
  plain: 'var(--viz-0)',
};
