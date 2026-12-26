import type { CSSProperties } from 'react';
import { cn } from '../../../utils/cn';
import { formatMoney, formatPercentWhole } from '../../viz';

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export interface CapLimits {
  firstAlert: number;
  secondAlert: number;
  cheaper: number;
  stop: number;
}

/** One cap from empty to full: where people are told, moved to a cheaper model and stopped, and where spend is now. */
export function CapLimitsBar({ limits, usedPct, usedUsd }: { limits: CapLimits; usedPct: number; usedUsd: number }) {
  const { firstAlert, secondAlert, cheaper, stop } = limits;
  // A little past the last limit, and further when more than that is already spent.
  const end = Math.max(stop * 1.08, Math.min(usedPct * 1.04, stop * 1.6), 1);
  const at = (pct: number) => `${clamp((100 * pct) / end, 0, 100)}%`;
  const zones = [
    { id: 'fine', from: 0, to: firstAlert, color: 'var(--viz-1)', tint: 18 },
    { id: 'told', from: firstAlert, to: cheaper, color: 'var(--warn-fill)', tint: 30 },
    { id: 'cheaper', from: cheaper, to: stop, color: 'var(--hot-fill)', tint: 34 },
    { id: 'stopped', from: stop, to: end, color: 'var(--bad-fill)', tint: 34 },
  ].filter((z) => z.to > z.from);
  // Labels need room. The last limit matters most, so labels are placed from the right.
  const labels = [stop, cheaper, firstAlert, secondAlert].reduce<number[]>((kept, pct) => (kept.every((k) => Math.abs(k - pct) / end > 0.09) ? [...kept, pct] : kept), []);
  const now = clamp((100 * usedPct) / end, 0, 100);
  const text = `First alert at ${firstAlert}%, second alert at ${secondAlert}%, downgrade at ${cheaper}%, hard stop at ${stop}%. ${formatPercentWhole(usedPct)} of the cap is currently used.`;

  return (
    <div data-viz="CapLimits" role="img" aria-label={text} className="pt-7 pb-6">
      <div className="relative h-9">
        <div className="absolute inset-0 flex overflow-hidden rounded-xl">
          {zones.map((z) => (
            <span
              key={z.id}
              className="block h-full min-w-0 transition-[flex-grow] duration-300 ease-smooth"
              style={{ flex: `${z.to - z.from} 1 0`, background: `color-mix(in srgb, ${z.color} ${z.tint}%, var(--card))` }}
            />
          ))}
        </div>
        {[firstAlert, secondAlert, cheaper, stop].map((pct, i) => (
          <span key={i} aria-hidden="true" className="absolute -top-1 -bottom-1 w-0.5 -translate-x-1/2 rounded-full bg-secondary-ink/70 transition-[left] duration-300" style={{ left: at(pct) }}>
            {labels.includes(pct) ? (
              <span
                className={cn(
                  'absolute bottom-full left-1/2 mb-0.5 -translate-x-1/2 rounded-md bg-secondary-ink px-1.5 text-caption font-semibold text-card',
                  // On a phone the labels of close limits would lie on top of each other.
                  pct !== stop && (stop - pct) / end < 0.16 && 'max-sm:hidden',
                )}
              >
                {pct}%
              </span>
            ) : null}
          </span>
        ))}
        <span
          aria-hidden="true"
          className="anim-grow-x absolute bottom-2 left-2 h-1.5 rounded-full bg-viz-1 transition-[width] duration-300"
          style={{ width: `max(6px, calc(${now}% - 12px))` } as CSSProperties}
        />
        <span
          aria-hidden="true"
          className="absolute top-full mt-1.5 text-caption whitespace-nowrap text-mid transition-[left] duration-300"
          style={{ left: `${now}%`, transform: `translateX(-${clamp(now, 0, 100)}%)` }}
        >
          Current: <b className="font-semibold text-ink">{formatPercentWhole(usedPct)}</b> ({formatMoney(usedUsd)})
        </span>
      </div>
    </div>
  );
}
