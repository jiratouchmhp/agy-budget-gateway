import type { ReactNode } from 'react';
import { Ban, Check, CircleSlash, Clock, Search, ShieldAlert, Shuffle, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatMoney } from '../viz';
import { CapMeter } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import type { Tone } from '../ui/tones';
import type { Limits } from './periods';
import { formatShare } from './costsUtils';

export function SearchBox({
  label,
  placeholder,
  value,
  onChange,
  testId,
  className,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  testId?: string;
  className?: string;
}) {
  return (
    <div className={cn('relative w-full', className || 'sm:w-60')}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" strokeWidth={1.75} aria-hidden="true" />
      <input
        type="text"
        data-testid={testId}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="preline-search-soft h-10 w-full py-1 pr-8 pl-8 text-small sm:h-9"
      />
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange('')}
          className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function FilterSelect({
  label,
  value,
  options,
  onChange,
  testId,
  className,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (next: string) => void;
  testId?: string;
  className?: string;
}) {
  return (
    <select
      aria-label={label}
      data-testid={testId}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={cn(
        'h-10 max-w-full rounded-lg border border-line bg-card px-2.5 text-small text-ink shadow-[var(--elevation-button)] transition-colors hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 sm:h-9',
        className || 'sm:max-w-[220px]',
      )}
    >
      {options.map((o) => (
        <option key={o.value || 'all'} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** A filter that is on. Click to remove it. */
export function FilterPill({ name, value, onRemove, testId }: { name: string; value: string; onRemove: () => void; testId: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={`Remove ${name.toLowerCase()} filter ${value}`}
      onClick={onRemove}
      className="anim-fade inline-flex min-h-10 items-center gap-1.5 rounded-full border border-accent-border bg-accent-subtle px-3 text-small font-medium text-plot transition-colors hover:border-plot sm:min-h-8"
    >
      {name}: {value}
      <X className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}

export interface ShareRow {
  id: string;
  label: string;
  color: string;
  display: string;
  right?: string;
  mark?: ReactNode;
  /** Not a filter, although the others are. */
  fixed?: boolean;
}

/** The parts of a whole, one per line. With `onPick`, a line is a filter that can be switched on and off. */
export function ShareList({ rows, picked, onPick, className }: { rows: readonly ShareRow[]; picked?: string | null; onPick?: (id: string) => void; className?: string }) {
  return (
    <ul className={cn('min-w-0 divide-y divide-line', className)}>
      {rows.map((r) => {
        const inner = (
          <>
            {r.mark}
            <span className="min-w-0 truncate text-small text-ink" title={r.label}>
              {r.label}
            </span>
            <span aria-hidden="true" style={{ background: r.color }} className={cn('size-[9px] shrink-0 rounded-[3px]', !r.mark && 'order-first')} />
            <span className="ml-auto shrink-0 font-mono-tabular text-body font-semibold text-ink">{r.display}</span>
            {r.right ? <span className="min-w-9 shrink-0 text-right font-mono-tabular text-caption whitespace-nowrap text-muted">{r.right}</span> : null}
          </>
        );
        return (
          <li key={r.id} className="flex items-center">
            {onPick && !r.fixed ? (
              <button
                type="button"
                aria-pressed={picked === r.id}
                title={picked === r.id ? 'Show all again' : `Show only ${r.label}`}
                onClick={() => onPick(r.id)}
                className="-mx-2 flex min-h-10 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-row-hover aria-pressed:bg-accent-subtle sm:min-h-9"
              >
                {inner}
              </button>
            ) : (
              <div className="flex min-h-9 w-full items-center gap-2.5 py-1.5">{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const RESULT_ICONS: Record<string, LucideIcon> = {
  Answered: Check,
  Allowed: Check,
  Completed: Check,
  Downgraded: Shuffle,
  'Moved to a cheaper model': Shuffle,
  'Blocked (limit)': Ban,
  'Stopped at cap': Ban,
  'Blocked by Model Armor': ShieldAlert,
  'Denied by policy': CircleSlash,
  'Not allowed by policy': CircleSlash,
  Denied: CircleSlash,
  Canceled: CircleSlash,
  Proposed: Clock,
};

export function ResultChip({ label, tone }: { label: string; tone: Tone }) {
  return (
    <Chip tone={tone} icon={RESULT_ICONS[label] ?? TriangleAlert}>
      {label}
    </Chip>
  );
}

/** Share of a cap as words and a meter. */
export function CapCell({
  name,
  usedPct,
  capUsd,
  projectedPct,
  limits,
  status,
}: {
  name: string;
  usedPct: number;
  /** Null when there is no cap. */
  capUsd: number | null;
  projectedPct?: number | null;
  limits: Limits;
  /** Shown beside the words, when there is something to say. */
  status?: ReactNode;
}) {
  if (capUsd === null) return <span className="text-small text-muted">Uncapped</span>;
  return (
    <div className="min-w-32">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <p className="font-mono-tabular text-caption whitespace-nowrap text-muted">
          <span className="font-semibold text-ink">{formatShare(usedPct)}</span> of {formatMoney(capUsd)}
        </p>
        {status}
      </div>
      <CapMeter usedPct={usedPct} projectedPct={projectedPct} thresholds={limits} label={name} />
    </div>
  );
}

/** The share of a total as a bar in a table row. */
export function ShareBar({ pct, color = 'var(--viz-1)' }: { pct: number; color?: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <div className="h-2 min-w-16 flex-1 overflow-hidden rounded-full bg-well">
        {pct > 0 ? <div className="anim-grow-x h-full rounded-full" style={{ width: `${Math.min(100, Math.max(1.5, pct))}%`, background: color }} /> : null}
      </div>
      <span className="w-14 shrink-0 font-mono-tabular text-caption whitespace-nowrap text-mid">{formatShare(pct)}</span>
    </div>
  );
}
