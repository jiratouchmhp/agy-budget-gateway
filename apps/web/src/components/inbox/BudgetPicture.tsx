import type { InboxPicture } from '@agy/shared';
import { CapMeter } from '../ui/Bars';
import { GaugeChart, formatMoney } from '../viz';

export type BudgetNumbers = Extract<InboxPicture, { type: 'budget' }>;

const pct = (part: number, whole: number) => (whole > 0 ? (100 * part) / whole : 0);
const whole = (v: number) => (v > 0 && v < 1 ? '<1' : Math.round(v));

/** How full the budget is, and for a request how full it would be. */
export function BudgetGauge({ picture, height = 172 }: { picture: BudgetNumbers; height?: number }) {
  const { spentUsd, capUsd, capAfterUsd, likelyEndUsd, warnPct, cheaperPct } = picture;
  const cap = capAfterUsd ?? capUsd;
  const now = pct(spentUsd, cap);
  const today = pct(spentUsd, capUsd);
  const end = likelyEndUsd === null ? null : pct(likelyEndUsd, cap);
  const color =
    now >= 100 ? 'var(--bad-fill)' : now >= cheaperPct ? 'var(--hot-fill)' : now >= warnPct ? 'var(--warn-fill)' : 'var(--viz-1)';
  return (
    <figure className="min-w-0">
      <figcaption className="text-center text-small text-mid">{capAfterUsd === null ? 'This month' : 'If approved'}</figcaption>
      <GaugeChart
        label={capAfterUsd === null ? 'Used this month' : 'Cap used after approval'}
        value={now}
        color={color}
        height={height}
        marks={end !== null && end > now && end <= 100 ? [{ value: end, label: `${whole(end)}%` }] : []}
        centre={
          <>
            <span className="text-display font-semibold tracking-tight">{whole(now)}%</span>
            <span className="text-small text-mid">
              {formatMoney(spentUsd)} of {formatMoney(cap)}
            </span>
          </>
        }
      />
      <p className="text-center text-caption text-muted">
        {capAfterUsd !== null
          ? capUsd > 0
            ? `Current: ${whole(today)}% of ${formatMoney(capUsd)}`
            : 'Current: uncapped'
          : likelyEndUsd !== null
            ? `Projected month end: ${formatMoney(likelyEndUsd)}`
            : null}
      </p>
    </figure>
  );
}

/** The budget a request has to fit into. The dark mark shows it once the extra money is spent. */
export function ParentRoom({ picture }: { picture: BudgetNumbers }) {
  const { parent } = picture;
  if (!parent || parent.capUsd <= 0) return null;
  const room = Math.max(0, parent.capUsd - parent.spentUsd);
  const after = pct(parent.spentUsd + parent.addUsd, parent.capUsd);
  return (
    <div>
      <p className="mb-2.5 text-small text-mid">
        {parent.name}: <b className="font-mono-tabular font-semibold text-ink">{formatMoney(room)}</b> remaining of {formatMoney(parent.capUsd)} (+{formatMoney(parent.addUsd)}).
      </p>
      <CapMeter
        usedPct={pct(parent.spentUsd, parent.capUsd)}
        projectedPct={after}
        markLabel="After approval"
        label={parent.name}
      />
    </div>
  );
}
