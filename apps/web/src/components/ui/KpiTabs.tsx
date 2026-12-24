import { useEffect, useId, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Chip } from './Chip';
import { CountUp } from './CountUp';
import { useScrollFade, useSlider } from './motion';
import type { Tone } from './tones';

export interface KpiItem {
  id: string;
  icon: LucideIcon;
  label: string;
  value: number;
  /** Formats the figure, also while it counts up. */
  format: (value: number) => string;
  /** Final text, when it says more than `format(value)`. */
  display?: string;
  /** A comparison under the figure. */
  chip?: { text: string; shortText?: string; tone?: Tone; icon?: LucideIcon } | null;
  spark?: readonly number[];
  sparkColor?: string;
}

const W = 72;
const H = 26;

/** A line without axes, so the figure has a direction. The chart below has the detail. */
function MiniLine({ values, color }: { values: readonly number[]; color: string }) {
  const id = `mini${useId().replace(/\W/g, '')}`;
  if (values.length < 2) return null;
  const max = Math.max(...values, 0) * 1.05 || 1;
  const points = values.map((v, i) => [2 + ((W - 6) * i) / (values.length - 1), H - 3 - ((H - 7) * Math.max(0, v)) / max]);
  const line = points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
  const [ex, ey] = points[points.length - 1];
  return (
    <svg aria-hidden="true" width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="min-w-0 flex-[0_1_72px] overflow-visible">
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity=".28" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <g className="anim-reveal">
        <path d={`${line}L${ex} ${H}L2 ${H}Z`} fill={`url(#${id})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <circle className="anim-fade [--d:550ms]" cx={ex} cy={ey} r="2.5" fill={color} />
    </svg>
  );
}

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.matchMedia('(max-width: 639px)').matches : false));
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 639px)');
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

/** Figures that switch the chart below them. Goes at the top of a `Card flush`. */
export function KpiTabs({
  items,
  active,
  onChange,
  label = 'Figures',
}: {
  items: readonly KpiItem[];
  active: string;
  onChange: (id: string) => void;
  label?: string;
}) {
  const narrow = useNarrow();
  const { ref, box } = useSlider<HTMLDivElement>('[aria-pressed="true"]', `${active}:${items.length}`);
  return (
    <div className="card-grid-box">
      <div
        ref={ref}
        role="group"
        aria-label={label}
        style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
        className="kpi-tabs relative grid overflow-hidden rounded-t-[15px] border-b border-line"
      >
        {box ? (
          <span
            aria-hidden="true"
            style={{ left: box.left, top: box.top, width: box.width }}
            className="absolute z-[1] h-[3px] bg-plot-fill transition-[left,top,width] duration-300 ease-smooth"
          />
        ) : null}
        {items.map((item) => {
          const text = item.display ?? item.format(item.value);
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === active}
              data-kpi={item.id}
              onClick={() => onChange(item.id)}
              className="group min-w-0 border-line px-4 pt-3.5 pb-3 text-left transition-colors hover:bg-well/60 focus-visible:-outline-offset-2 active:bg-well"
            >
              <span className="flex items-center gap-1.5 text-small text-mid">
                <item.icon className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">{item.label}</span>
              </span>
              <span
                className={cn(
                  'mt-0.5 block font-semibold tracking-[-0.025em] whitespace-nowrap text-secondary-ink',
                  text.length > 9 ? 'text-title leading-9' : 'text-display',
                )}
              >
                <CountUp value={item.value} format={item.format} display={item.display} />
              </span>
              <span className="mt-1 flex h-[26px] items-center justify-between gap-2">
                {item.chip ? (
                  <Chip tone={item.chip.tone} icon={item.chip.icon} title={item.chip.text} className={item.spark ? 'max-w-[78%] shrink-0' : undefined}>
                    {narrow && item.chip.shortText ? item.chip.shortText : item.chip.text}
                  </Chip>
                ) : (
                  <span />
                )}
                {item.spark ? <MiniLine values={item.spark} color={item.sparkColor ?? 'var(--viz-1)'} /> : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** A short choice between views of the same thing. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  testId,
  className,
}: {
  options: ReadonlyArray<{ id: T; label: string; testId?: string; count?: number }>;
  value: T;
  onChange: (id: T) => void;
  label: string;
  testId?: string;
  className?: string;
}) {
  const { ref, box } = useSlider<HTMLDivElement>('[aria-pressed="true"]', `${value}:${options.length}`);
  const fade = useScrollFade(ref, `${value}:${options.length}`);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      data-testid={testId}
      style={fade}
      className={cn('no-scrollbar relative inline-flex max-w-full overflow-x-auto rounded-[10px] bg-well p-[3px]', className)}
    >
      {box ? (
        <span
          aria-hidden="true"
          style={{ left: box.left, width: box.width }}
          className="absolute inset-y-[3px] rounded-[7px] bg-card shadow-[0_1px_2px_rgb(16_24_40/0.14)] transition-[left,width] duration-200 ease-smooth dark:bg-line-strong"
        />
      ) : null}
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={o.id === value}
          data-testid={o.testId}
          onClick={() => onChange(o.id)}
          className={cn(
            'relative z-[1] inline-flex min-h-10 shrink-0 items-center justify-center rounded-[7px] px-[11px] text-small font-medium whitespace-nowrap transition-colors focus-visible:-outline-offset-2 max-sm:min-w-10 sm:min-h-7',
            o.id === value ? 'text-ink' : 'text-mid hover:text-ink',
          )}
        >
          {o.label}
          {o.count !== undefined ? (
            <>
              {' '}
              <span className="ml-1.5 font-mono-tabular text-muted">{o.count.toLocaleString('en-US')}</span>
            </>
          ) : null}
        </button>
      ))}
    </div>
  );
}
