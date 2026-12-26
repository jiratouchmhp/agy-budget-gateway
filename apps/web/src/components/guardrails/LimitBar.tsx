import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { BudgetLimitRule } from '@agy/shared';
import { cn } from '../../utils/cn';
import { Legend } from '../ui/Bars';
import { onFontsLoaded, textWidth } from '../viz/text';

export type LimitKey = keyof BudgetLimitRule;
export const LIMITS: ReadonlyArray<{ key: LimitKey; name: string; color: string }> = [
  { key: 'alertPct1', name: 'Alert', color: 'var(--warn-fill)' },
  { key: 'downgradePct', name: 'Auto-downgrade', color: 'var(--hot-fill)' },
  { key: 'hardStopPct', name: 'Hard stop', color: 'var(--bad-fill)' },
];

/** The bar runs a little past 100%, so that "stop" has room at the end. */
const FULL = 108;
const TAG_GAP = 50;

/** The nearest allowed value for one limit. Limits never pass each other. */
export function clampLimit(rule: BudgetLimitRule, key: LimitKey, value: number): number {
  const at = LIMITS.findIndex((l) => l.key === key);
  const min = at === 0 ? 1 : rule[LIMITS[at - 1].key];
  const max = at === LIMITS.length - 1 ? 100 : rule[LIMITS[at + 1].key];
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** One bar from an empty to a full budget, with a marker where each thing starts to happen. */
export function LimitBar({
  rule,
  counts,
  stopName = 'Hard stop',
  cheaperName = 'Auto-downgrade',
  onChange,
}: {
  rule: BudgetLimitRule;
  /** People in each of the four parts. */
  counts: readonly [number, number, number, number];
  stopName?: string;
  cheaperName?: string;
  /** Leave out to show the limits without letting people move them. */
  onChange?: (key: LimitKey, value: number) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState<LimitKey | null>(null);
  const [, redraw] = useState(0);
  useEffect(() => onFontsLoaded(() => redraw((n) => n + 1)), []);
  useEffect(() => {
    const el = bar.current;
    if (!el) return;
    const watcher = new ResizeObserver(() => setWidth(el.clientWidth));
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);

  const names = ['Under limit', 'Alert', cheaperName, stopName];
  const edges = [0, rule.alertPct1, rule.downgradePct, rule.hardStopPct, FULL];
  const colors = ['var(--viz-1)', ...LIMITS.map((l) => l.color)];
  const px = (pct: number) => (pct / FULL) * width;
  const parts = names.map((name, i) => ({
    name,
    color: colors[i],
    count: counts[i],
    from: edges[i],
    size: edges[i + 1] - edges[i],
  }));
  // When a name does not fit under its part, a list with the numbers takes over.
  const roomy = parts.every((p) => p.size === 0 || textWidth(p.name) + 4 <= px(p.size));
  const text = (n: number) => n.toLocaleString('en-US');

  function drag(e: PointerEvent, key: LimitKey) {
    const box = bar.current?.getBoundingClientRect();
    if (box) onChange?.(key, clampLimit(rule, key, ((e.clientX - box.left) / box.width) * FULL));
  }
  function press(e: KeyboardEvent, key: LimitKey) {
    const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -5, PageUp: 5, Home: -100, End: 100 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    onChange?.(key, clampLimit(rule, key, rule[key] + step * (e.shiftKey && Math.abs(step) === 1 ? 5 : 1)));
  }

  return (
    <div data-viz="limit-bar" data-testid="limit-bar" className="px-1 pt-9 pb-1">
      <div ref={bar} className="relative h-[46px]">
        {width > 0
          ? parts.map((p, i) => (
              <div
                key={p.name}
                role="img"
                aria-label={`${p.name}: ${text(p.count)} ${p.count === 1 ? 'user' : 'users'}`}
                style={{
                  left: `${(p.from / FULL) * 100}%`,
                  width: `calc(${(p.size / FULL) * 100}% - ${i === parts.length - 1 || p.size === 0 ? 0 : 3}px)`,
                  background: `color-mix(in srgb, ${p.color} ${i === 0 ? 18 : 28}%, var(--card))`,
                }}
                className={cn(
                  'anim-fade absolute inset-y-0 grid place-content-center overflow-hidden rounded',
                  i === 0 && 'rounded-l-xl',
                  i === parts.length - 1 && 'rounded-r-xl',
                  !dragging && 'transition-[left,width] duration-200',
                )}
              >
                {px(p.size) >= textWidth(text(p.count), 600) + 6 ? (
                  <b data-testid={`limit-count-${i}`} className="font-mono-tabular text-small font-semibold text-secondary-ink">
                    {text(p.count)}
                  </b>
                ) : null}
              </div>
            ))
          : null}
        {width > 0
          ? LIMITS.map(({ key, name }, i) => {
              const at = rule[key];
              const before = i > 0 ? px(at) - px(rule[LIMITS[i - 1].key]) : Infinity;
              const after = i < 2 ? px(rule[LIMITS[i + 1].key]) - px(at) : Infinity;
              // Labels that would touch step aside: the middle one goes below the bar.
              const low = i === 1 && Math.min(before, after) < TAG_GAP;
              const aside = i === 2 && !low && px(at) - px(rule.alertPct1) < TAG_GAP ? 'left-0' : i === 0 && px(rule.hardStopPct) - px(at) < TAG_GAP ? 'right-0' : 'left-1/2 -translate-x-1/2';
              const tag = (
                <span
                  className={cn(
                    'absolute rounded-[7px] bg-secondary-ink px-[7px] py-0.5 font-mono-tabular text-caption font-semibold whitespace-nowrap text-card shadow-[var(--elevation-card)]',
                    aside,
                    low ? 'top-[calc(100%-2px)]' : '-top-1.5',
                  )}
                >
                  {at}%
                </span>
              );
              const line = <span className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-secondary-ink" />;
              const place = { left: `${(at / FULL) * 100}%`, zIndex: dragging === key ? 3 : i === 1 ? 2 : 1 };
              const box = cn('absolute -bottom-1.5 -translate-x-1/2', low ? 'top-0' : '-top-7', !dragging && 'transition-[left] duration-200');
              return onChange ? (
                <button
                  key={key}
                  type="button"
                  role="slider"
                  data-testid={`limit-marker-${key}`}
                  aria-label={name}
                  aria-valuemin={clampLimit(rule, key, 0)}
                  aria-valuemax={clampLimit(rule, key, 100)}
                  aria-valuenow={at}
                  aria-valuetext={`${at}% of budget`}
                  style={place}
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDragging(key);
                  }}
                  onPointerMove={(e) => dragging === key && drag(e, key)}
                  onPointerUp={() => setDragging(null)}
                  onPointerCancel={() => setDragging(null)}
                  onKeyDown={(e) => press(e, key)}
                  className={cn(
                    box,
                    'group w-10 touch-none cursor-ew-resize rounded-lg focus-visible:outline-2 focus-visible:outline-plot sm:w-7',
                  )}
                >
                  {line}
                  <span
                    aria-hidden="true"
                    className={cn(
                      'absolute left-1/2 h-5 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-secondary-ink bg-card transition-transform group-hover:scale-125',
                      low ? 'top-[23px]' : 'top-[51px]',
                      dragging === key && 'scale-125',
                    )}
                  />
                  {tag}
                </button>
              ) : (
                <div key={key} style={place} className={cn(box, 'pointer-events-none w-7')}>
                  {line}
                  {tag}
                </div>
              );
            })
          : null}
      </div>
      {width === 0 ? <div className="h-[30px]" /> : roomy ? (
        <div aria-hidden="true" className="relative mt-3 h-[18px] text-small text-muted">
          {parts.map((p) =>
            p.size === 0 ? null : (
              <span
                key={p.name}
                style={{ left: `${((p.from + p.size / 2) / FULL) * 100}%` }}
                className={cn('absolute -translate-x-1/2 whitespace-nowrap', !dragging && 'transition-[left] duration-200')}
              >
                {p.name}
              </span>
            ),
          )}
        </div>
      ) : (
        <Legend className="mt-5" items={parts.map((p) => ({ label: p.name, color: p.color, display: text(p.count) }))} />
      )}
    </div>
  );
}
