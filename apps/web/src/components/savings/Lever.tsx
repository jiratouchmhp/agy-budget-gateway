import type { ReactNode } from 'react';
import { formatMoney } from '../viz';

/** One change with its slider, what it is worth, and where things stand today. */
export function Lever({
  id,
  label,
  color,
  value,
  display,
  min,
  max,
  step,
  today,
  savesUsd,
  off = false,
  children,
  onChange,
}: {
  id: string;
  label: ReactNode;
  color: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  /** Draws a mark on the slider for how it is now. */
  today?: { value: number; label: string };
  savesUsd: number;
  /** The change is switched off, so there is no slider. */
  off?: boolean;
  children?: ReactNode;
  onChange: (value: number) => void;
}) {
  const at = (v: number) => (100 * (Math.min(max, Math.max(min, v)) - min)) / (max - min);
  // The middle of the round handle moves from 9 px to 9 px before the end.
  const place = (v: number) => `calc(${at(v)}% + ${9 - (18 * at(v)) / 100}px)`;
  return (
    <div className="py-3.5 first:pt-0 last:pb-0">
      <div className="flex items-center gap-2.5 text-body">
        <span aria-hidden="true" style={{ background: color }} className="size-[9px] shrink-0 rounded-[3px]" />
        {typeof label === 'string' ? (
          <label htmlFor={id} className="font-medium text-ink">
            {label}
          </label>
        ) : (
          label
        )}
        <span className="ml-auto font-mono-tabular font-semibold text-secondary-ink">{display}</span>
      </div>
      {off ? null : (
        <div className="relative mt-2 h-[22px]">
          <span aria-hidden="true" className="absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 overflow-hidden rounded-full bg-well">
            <span style={{ width: place(value), background: color }} className="block h-full rounded-full" />
          </span>
          {today ? (
            <span aria-hidden="true" style={{ left: `calc(${place(today.value)} - 1px)` }} className="absolute top-0.5 h-[18px] w-0.5 rounded-sm bg-secondary-ink/70" />
          ) : null}
          <input
            id={id}
            aria-label={typeof label === 'string' ? undefined : 'Monthly limit per person'}
            aria-valuetext={display}
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            onChange={(e) => onChange(Number(e.target.value))}
            className="plan-range absolute inset-0 h-full w-full"
          />
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-small text-mid">
        <span className="min-w-0">{children ?? (today ? today.label : null)}</span>
        <span className={savesUsd > 0 ? 'font-mono-tabular font-semibold text-good' : 'text-muted'}>
          {savesUsd > 0 ? `saves ${formatMoney(savesUsd)}` : 'no effect'}
        </span>
      </div>
    </div>
  );
}
