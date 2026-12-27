import type { InboxPicture } from '@agy/shared';
import { CapMeter } from '../ui/Bars';
import { GaugeChart, formatMoney } from '../viz';

export type BudgetNumbers = Extract<InboxPicture, { type: 'budget' }>;

const pct = (part: number, whole: number) => (whole > 0 ? (100 * part) / whole : 0);
const whole = (v: number) => (v > 0 && v < 1 ? '<1' : Math.round(v));

/** How full the budget is (daily allowance for people, monthly pool for teams/units), and how full it would be if approved. */
export function BudgetGauge({
  picture,
  isDaily = false,
  height = 172,
}: {
  picture: BudgetNumbers;
  isDaily?: boolean;
  height?: number;
}) {
  const daily = isDaily || picture.period === 'daily';
  const { spentUsd, capUsd, capAfterUsd, likelyEndUsd, warnPct, cheaperPct } = picture;
  const cap = capAfterUsd ?? capUsd;
  const now = pct(spentUsd, cap);
  const todayPct = pct(spentUsd, capUsd);
  const end = !daily && likelyEndUsd !== null ? pct(likelyEndUsd, cap) : null;
  const color =
    now >= 100
      ? 'var(--bad-fill)'
      : now >= cheaperPct
        ? 'var(--hot-fill)'
        : now >= warnPct
          ? 'var(--warn-fill)'
          : 'var(--viz-1)';

  const unit = daily ? '/day' : '';
  const heading = daily
    ? capAfterUsd === null
      ? "Today's daily allowance"
      : 'Daily allowance after approval'
    : capAfterUsd === null
      ? 'This month'
      : 'Monthly pool after approval';

  const ariaLabel = daily
    ? capAfterUsd === null
      ? `Today's spend: ${formatMoney(spentUsd)} of ${formatMoney(cap)}/day`
      : `Daily allowance after approval: ${formatMoney(spentUsd)} of ${formatMoney(cap)}/day`
    : capAfterUsd === null
      ? `Used this month: ${formatMoney(spentUsd)} of ${formatMoney(cap)}`
      : `Monthly pool after approval: ${formatMoney(spentUsd)} of ${formatMoney(cap)}`;

  return (
    <figure className="min-w-0" data-testid={daily ? 'inbox-daily-budget-gauge' : 'inbox-monthly-budget-gauge'}>
      <figcaption className="text-center text-small font-medium text-mid">{heading}</figcaption>
      <GaugeChart
        label={ariaLabel}
        value={now}
        color={color}
        height={height}
        marks={end !== null && end > now && end <= 100 ? [{ value: end, label: `${whole(end)}%` }] : []}
        centre={
          <>
            <span className="text-display font-semibold tracking-tight">{whole(now)}%</span>
            <span className="text-small text-mid">
              {formatMoney(spentUsd)} of {formatMoney(cap)}
              {unit}
            </span>
          </>
        }
      />
      <p className="text-center text-caption text-muted">
        {daily ? (
          capAfterUsd !== null ? (
            capUsd > 0 ? (
              <>
                Today: <span className="font-mono-tabular text-mid">{formatMoney(spentUsd)}</span> of{' '}
                <span className="font-mono-tabular text-mid">{formatMoney(capUsd)}/day</span>
                {' → '}
                <span className="font-mono-tabular font-semibold text-ink">{formatMoney(capAfterUsd)}/day</span>
              </>
            ) : (
              <>
                After approval:{' '}
                <span className="font-mono-tabular font-semibold text-ink">{formatMoney(capAfterUsd)}/day</span>
              </>
            )
          ) : (
            <>
              Today: <span className="font-mono-tabular text-mid">{formatMoney(spentUsd)}</span> of{' '}
              <span className="font-mono-tabular text-mid">{formatMoney(capUsd)}/day</span>
            </>
          )
        ) : capAfterUsd !== null ? (
          capUsd > 0 ? (
            `Current: ${whole(todayPct)}% of ${formatMoney(capUsd)}`
          ) : (
            'Current: uncapped'
          )
        ) : likelyEndUsd !== null ? (
          `Projected month end: ${formatMoney(likelyEndUsd)}`
        ) : null}
      </p>
    </figure>
  );
}

/** The monthly pool a request has to fit into. The dark mark shows it once the extra budget is spent. */
export function ParentRoom({ picture }: { picture: BudgetNumbers }) {
  const { parent } = picture;
  if (!parent || parent.capUsd <= 0) return null;
  const room = Math.max(0, parent.capUsd - parent.spentUsd);
  const after = pct(parent.spentUsd + parent.addUsd, parent.capUsd);
  return (
    <div className="rounded-xl border border-line bg-paper/70 px-3.5 py-3">
      <p className="mb-2 text-small text-mid">
        {parent.name} pool:{' '}
        <b className="font-mono-tabular font-semibold text-ink">{formatMoney(room)}</b> remaining of{' '}
        {formatMoney(parent.capUsd)} (+{formatMoney(parent.addUsd)}).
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
