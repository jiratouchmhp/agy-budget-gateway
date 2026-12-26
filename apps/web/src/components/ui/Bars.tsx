import type { CSSProperties, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Link } from '../../router';
import type { RouteInput } from '../../routes';
import { cn } from '../../utils/cn';
import { useColorVersion } from './colors';
import { TipRow, useHoverTip } from './HoverTip';
import { useUiWords } from './words';

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Red at the cap, orange once cheaper models take over, amber at the first warning, blue before that. */
export function capColor(usedPct: number, thresholds: { warn: number; cheaper: number }): string {
  if (usedPct >= 100) return 'var(--bad-fill)';
  if (usedPct >= thresholds.cheaper) return 'var(--hot-fill)';
  if (usedPct >= thresholds.warn) return 'var(--warn-fill)';
  return 'var(--viz-1)';
}

/** How much of a cap is used. Light marks show the limits, the dark mark shows the likely month end. */
export function CapMeter({
  usedPct,
  projectedPct,
  thresholds = { warn: 70, cheaper: 90 },
  color,
  label,
  markLabel = 'Projected month end',
  size = 'sm',
  className,
}: {
  /** `null` when there is no cap. */
  usedPct: number | null;
  projectedPct?: number | null;
  /** `null` draws no limit marks, for a budget that nothing is switched off at. */
  thresholds?: { warn: number; cheaper: number } | null;
  color?: string;
  /** Name for screen readers, for example "Core Payments Ledger". */
  label?: string;
  /** What the dark mark stands for, when it is not the likely month end. */
  markLabel?: string;
  /** `lg` is a tall bar for a card about budgets. What is left is striped. */
  size?: 'sm' | 'lg';
  className?: string;
}) {
  const tip = useHoverTip();
  const large = size === 'lg';
  if (usedPct === null || !Number.isFinite(usedPct)) {
    return (
      <div
        role="img"
        aria-label={`${label ? `${label}: ` : ''}uncapped`}
        className={cn('hatch-soft w-full', large ? 'h-[22px] rounded-[7px]' : 'h-[9px] rounded-full', className)}
      />
    );
  }
  const used = Math.max(0, usedPct);
  const end = projectedPct != null && Number.isFinite(projectedPct) && projectedPct >= 1 ? projectedPct : null;
  const text = `${label ? `${label}: ` : ''}${used > 0 && used < 1 ? '<1' : Math.round(used)}% of limit used${
    end === null ? '' : `, ${markLabel.toLowerCase()} ${Math.round(end)}%`
  }`;
  return (
    <div
      role="meter"
      aria-label={text}
      aria-valuenow={Math.round(Math.min(100, used))}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={text}
      className={cn('relative w-full', large ? 'hatch-soft h-[22px] rounded-[7px]' : 'h-[9px] rounded-full bg-well', className)}
      {...tip.bind(
        <>
          <TipRow label="Used" value={`${used > 0 && used < 1 ? '<1' : Math.round(used)}%`} />
          {end === null ? null : <TipRow label={markLabel} value={`${Math.round(end)}%`} />}
          {thresholds ? (
            <>
              <TipRow label="First alert" value={`${thresholds.warn}%`} />
              <TipRow label="Downgrade threshold" value={`${thresholds.cheaper}%`} />
            </>
          ) : null}
        </>,
      )}
    >
      {used > 0 ? (
        <span
          style={{ width: `${clamp(used, 0.6, 100)}%`, background: color ?? capColor(used, thresholds ?? { warn: 100, cheaper: 100 }) }}
          className={cn(
            'anim-grow-x absolute inset-y-0 left-0 transition-[width,background-color] duration-300',
            large ? 'rounded-[7px]' : 'rounded-full',
          )}
        />
      ) : null}
      {(thresholds ? [thresholds.warn, thresholds.cheaper] : [])
        .filter((at) => at > 0 && at < 100)
        .map((at) => (
          <span key={at} style={{ left: `${at}%` }} className="absolute inset-y-0 w-[1.5px] bg-card/90" />
        ))}
      {end === null ? null : (
        <span
          style={{ left: `calc(${Math.min(100, end)}% - 1px)` }}
          className={cn(
            'anim-fade absolute -top-[3px] rounded-sm',
            large ? 'h-[28px] w-[3px] bg-secondary-ink ring-2 ring-card' : 'h-[15px] w-0.5 bg-secondary-ink/75',
          )}
        />
      )}
      {tip.node}
    </div>
  );
}

export interface BarItem {
  id: string;
  label: string;
  value: number;
  display: string;
  /** A second, quieter figure, for example a share. */
  right?: string;
  icon?: ReactNode | LucideIcon;
  color?: string;
  to?: RouteInput;
}

/** Things compared by length, largest first unless the order means something. */
export function BarList({
  items,
  max,
  label,
  className,
}: {
  items: readonly BarItem[];
  /** Value of a full bar. The largest item when left out. */
  max?: number;
  /** What the list compares, for screen readers. */
  label?: string;
  className?: string;
}) {
  useColorVersion();
  const full = max ?? Math.max(0, ...items.map((i) => i.value));
  return (
    <ul data-viz="bar-list" aria-label={label} className={cn('-my-[7px]', className)}>
      {items.map((item, i) => {
        const pct = full > 0 ? clamp((100 * item.value) / full, 0, 100) : 0;
        const Icon = item.icon as LucideIcon;
        const isComponent = typeof item.icon === 'function' || (typeof item.icon === 'object' && item.icon !== null && 'render' in item.icon);
        const row = (
          <>
            <span className="flex items-center gap-2 text-small text-ink">
              {item.icon ? (
                <span aria-hidden="true" className="grid shrink-0 place-items-center">
                  {isComponent ? <Icon className="size-3.5 text-muted" strokeWidth={1.75} /> : (item.icon as ReactNode)}
                </span>
              ) : null}
              <span className="min-w-0 truncate" title={item.label}>
                {item.label}
              </span>
              <span className="ml-auto shrink-0 font-mono-tabular font-semibold">{item.display}</span>
              {item.right ? (
                <span className="min-w-9 shrink-0 text-right font-mono-tabular text-caption text-muted">{item.right}</span>
              ) : null}
            </span>
            <span className="mt-1.5 block h-2 overflow-hidden rounded-full bg-well">
              {item.value > 0 ? (
                <span
                  style={{ width: `${Math.max(pct, 0.8)}%`, background: item.color ?? 'var(--viz-1)', '--d': `${Math.min(i, 10) * 40}ms` } as CSSProperties}
                  className="anim-grow-x block h-full rounded-full transition-[width] duration-300"
                />
              ) : null}
            </span>
          </>
        );
        return (
          <li key={item.id}>
            {item.to ? (
              <Link to={item.to} className="-mx-2 block rounded-lg px-2 py-[7px] transition-colors hover:bg-row-hover">
                {row}
              </Link>
            ) : (
              <div className="py-[7px]">{row}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export interface SplitPart {
  id: string;
  label: string;
  value: number;
  color: string;
  display: string;
}

/** One bar cut into parts of a whole. Put a `Legend` with the same colours next to it. */
export function SplitBar({
  parts,
  height = 12,
  label,
  className,
}: {
  parts: readonly SplitPart[];
  height?: number;
  label?: string;
  className?: string;
}) {
  useColorVersion();
  const words = useUiWords();
  const tip = useHoverTip();
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((sum, p) => sum + p.value, 0);
  const text = `${label ? `${label}: ` : ''}${shown.map((p) => `${p.label} ${p.display}`).join(', ') || words.nothingToShow}`;
  return (
    <div
      data-viz="split-bar"
      role="img"
      aria-label={text}
      style={{ height }}
      className={cn('flex w-full gap-[3px]', shown.length === 0 && 'rounded bg-well', className)}
    >
      {shown.map((p, i) => (
        <span
          key={p.id}
          style={{ flex: `${p.value / total} 1 0`, background: p.color, '--d': `${i * 60}ms` } as CSSProperties}
          className="anim-grow-x min-w-[3px] rounded-[4px] transition-[flex-grow,filter] duration-300 hover:brightness-110 hover:saturate-110"
          {...tip.bind(<TipRow label={p.label} value={p.display} color={p.color} />)}
        />
      ))}
      {tip.node}
    </div>
  );
}

/** Names the colours of a chart. With `onSelect` every name is a button that shows only that part. */
export function Legend({
  items,
  selected,
  onSelect,
  className,
}: {
  items: ReadonlyArray<{ id?: string; label: string; color: string; display?: string }>;
  /** The `id` in use, or `null` for all. */
  selected?: string | null;
  /** Gets `null` when the selected name is pressed again. */
  onSelect?: (id: string | null) => void;
  className?: string;
}) {
  useColorVersion();
  if (onSelect) {
    return (
      <div role="group" aria-label="Filter series" className={cn('flex flex-wrap gap-1', className)}>
        {items.map((item) => {
          const id = item.id ?? item.label;
          const active = selected === id;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(active ? null : id)}
              className={cn(
                'inline-flex min-h-10 items-center gap-1.5 rounded-lg border px-2.5 text-small transition-[color,background-color,border-color,opacity] duration-200 hover:bg-well hover:text-ink sm:min-h-[30px]',
                active ? 'border-line-strong bg-well font-medium text-ink' : 'border-transparent text-mid',
              )}
            >
              {item.color && item.color !== 'transparent' ? (
                <span
                  aria-hidden="true"
                  style={{ background: item.color }}
                  className={cn('size-[9px] shrink-0 rounded-[3px] transition-opacity duration-200', selected && !active && 'opacity-35')}
                />
              ) : null}
              {item.label}
              {item.display ? <span className="font-mono-tabular font-semibold text-ink">{item.display}</span> : null}
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <ul className={cn('flex flex-wrap gap-x-4 gap-y-1.5 text-small text-mid', className)}>
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5">
          {item.color && item.color !== 'transparent' ? (
            <span aria-hidden="true" style={{ background: item.color }} className="size-[9px] shrink-0 rounded-[3px]" />
          ) : null}
          <span>{item.label}</span>
          {item.display ? <span className="font-mono-tabular font-semibold text-ink">{item.display}</span> : null}
        </li>
      ))}
    </ul>
  );
}
