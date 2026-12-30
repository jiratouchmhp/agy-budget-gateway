import { useEffect, useState } from 'react';
import type { CohortRetentionResponse } from '@agy/shared';
import { Armchair, RotateCcw, Settings } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { Figure } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { BarList, Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { linkClass } from '../ui/Page';
import { ColumnChart, formatCount, formatMoney, formatPercentWhole } from '../viz';

const BENCHMARK_PRESETS = [20, 30, 50, 100] as const;

const num = (n: number) => Math.round(n).toLocaleString('en-US');

/**
 * Compares pay-as-you-go spend against an interactive fixed-seat benchmark price,
 * plotting the exact developer spend distribution below vs above seat breakeven.
 */
export function SeatPriceCard({
  data,
  cohorts,
  seatPriceUsd,
  onSeatPriceChange,
}: {
  data: ExtendedTokenUsageAnalyticsResponse;
  cohorts?: Request<CohortRetentionResponse>;
  seatPriceUsd?: number | null;
  onSeatPriceChange?: (next: number | null) => void;
}) {
  const { can } = useSession();
  const { roi, summary, adoption } = data;
  const active = adoption?.activeUsersCount ?? summary.activeUsersCount;
  const maySet = can.canManageSettingsAndGuardrails;

  const configuredPrice =
    roi && roi.seatBenchmarkUsdPerUser > 0 ? roi.seatBenchmarkUsdPerUser : null;
  const effectiveDefault = configuredPrice ?? cohorts?.data?.seatBenchmarkUsd ?? 30;
  const currentPrice = seatPriceUsd ?? effectiveDefault;

  const [draftPrice, setDraftPrice] = useState<number>(currentPrice);

  // Keep local slider draft synced when default changes externally (e.g. scope/settings reload)
  useEffect(() => {
    setDraftPrice(currentPrice);
  }, [currentPrice]);

  // Debounce slider/numeric changes to avoid request storms
  useEffect(() => {
    if (!onSeatPriceChange) return;
    if (draftPrice === currentPrice) return;
    const handle = window.setTimeout(() => {
      const clamped = Math.max(1, Math.min(1000, Math.round(draftPrice)));
      onSeatPriceChange(clamped === effectiveDefault ? null : clamped);
    }, 240);
    return () => window.clearTimeout(handle);
  }, [draftPrice, currentPrice, effectiveDefault, onSeatPriceChange]);

  const bins = cohorts?.data?.seatBreakevenBins ?? [];
  const binsTotalSpendUsd = bins.reduce(
    (sum, b) => sum + (Number.isFinite(b.totalSpendUsd) && b.totalSpendUsd > 0 ? b.totalSpendUsd : 0),
    0,
  );
  const cohortSummary = cohorts?.data?.summary;
  const hasBins = bins.length > 0 && (cohortSummary?.activeUsers ?? 0) > 0;
  const hasConfiguredRoi = Boolean(
    roi &&
      summary.requestCount > 0 &&
      active > 0 &&
      roi.seatBenchmarkUsdPerUser > 0 &&
      typeof roi.equivalentSeatCostUsd === 'number' &&
      typeof roi.paygVsSeatsSavingsUsd === 'number',
  );

  if (summary.requestCount <= 0 || active <= 0 || (!hasConfiguredRoi && !hasBins)) {
    return (
      <div
        data-testid="seat-price-settings-hint"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-small text-mid"
      >
        <Settings className="size-4 text-muted" strokeWidth={1.75} aria-hidden="true" />
        <span>Compare against per-seat pricing</span>
        {maySet ? (
          <Link to={{ page: 'settings' }} className={linkClass}>
            Set seat price
          </Link>
        ) : (
          <span>An organization admin can configure a seat benchmark in Settings.</span>
        )}
      </div>
    );
  }

  const isCustomDraft = Math.round(draftPrice) !== Math.round(effectiveDefault);
  const usingServerRoi =
    hasConfiguredRoi && !isCustomDraft && seatPriceUsd == null && roi != null;

  const activeCount = cohortSummary?.activeUsers ?? active;
  const actualSpendUsd = usingServerRoi
    ? summary.totalUsd
    : binsTotalSpendUsd || summary.totalUsd;
  const equivalentSeatUsd = usingServerRoi
    ? (roi?.equivalentSeatCostUsd ?? activeCount * draftPrice)
    : activeCount * draftPrice;
  const savingsDeltaUsd =
    !isCustomDraft &&
    cohorts?.data &&
    Math.round(cohorts.data.seatBenchmarkUsd) === Math.round(draftPrice) &&
    !usingServerRoi
      ? cohorts.data.summary.paygVsSeatSavingsUsd
      : equivalentSeatUsd - actualSpendUsd;

  const belowCount = cohortSummary?.usersBelowSeatBreakeven ?? 0;
  const aboveCount = cohortSummary?.usersAboveSeatBreakeven ?? 0;
  const belowPct = activeCount > 0 ? (100 * belowCount) / activeCount : 0;
  const abovePct = activeCount > 0 ? (100 * aboveCount) / activeCount : 0;

  return (
    <Card
      span={12}
      wide
      icon={Armchair}
      tone={savingsDeltaUsd >= 0 ? 'good' : 'warn'}
      title="Pay-as-you-go vs. per-seat pricing"
      finding={`Pay-as-you-go is **${formatMoney(Math.abs(savingsDeltaUsd))} ${savingsDeltaUsd >= 0 ? 'less' : 'more'}** than ${formatMoney(draftPrice)}/month fixed seats for ${num(activeCount)} active ${activeCount === 1 ? 'user' : 'users'}.`}
      info="Adjust the monthly seat benchmark to see what share of active users cost less on pay-as-you-go compared with a fixed per-seat license."
      action={
        <div className="flex flex-wrap items-center gap-2">
          {isCustomDraft && onSeatPriceChange ? (
            <button
              type="button"
              data-testid="seat-benchmark-reset"
              onClick={() => {
                setDraftPrice(effectiveDefault);
                onSeatPriceChange(null);
              }}
              className="ledger-btn-secondary ledger-btn-sm inline-flex items-center gap-1"
            >
              <RotateCcw className="size-3" strokeWidth={2} aria-hidden="true" />
              Reset ({formatMoney(effectiveDefault)})
            </button>
          ) : null}
          {maySet ? (
            <Link to={{ page: 'settings' }} className={linkClass}>
              {configuredPrice ? 'Change default' : 'Set seat price'}
            </Link>
          ) : null}
        </div>
      }
      testId="seat-price-comparison-card"
    >
      <div className="space-y-4">
        {/* Interactive benchmark slider & presets */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-well/45 px-3.5 py-2.5">
          <div className="flex min-w-[220px] flex-1 flex-wrap items-center gap-3">
            <label htmlFor="seat-benchmark-slider" className="text-small font-medium text-ink">
              Seat benchmark
            </label>
            <input
              id="seat-benchmark-slider"
              data-testid="seat-benchmark-slider"
              type="range"
              min={5}
              max={200}
              step={5}
              value={Math.min(200, Math.max(5, draftPrice))}
              onChange={(e) => setDraftPrice(Number(e.target.value))}
              aria-label="Seat price benchmark per user per month"
              className="h-2 min-w-[140px] flex-1 cursor-pointer accent-plot"
            />
            <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1">
              <span className="text-caption text-muted">$</span>
              <input
                type="number"
                data-testid="seat-benchmark-input"
                aria-label="Seat price in USD per user per month"
                min={1}
                max={1000}
                step={1}
                value={draftPrice}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 1 && v <= 1000) setDraftPrice(v);
                }}
                className="w-14 bg-transparent font-mono-tabular text-small font-semibold text-ink focus:outline-none"
              />
              <span className="text-caption text-muted">/ user</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {BENCHMARK_PRESETS.map((preset) => {
              const activePreset = Math.round(draftPrice) === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setDraftPrice(preset)}
                  className={cn(
                    'rounded-lg border px-2.5 py-1 font-mono-tabular text-caption font-medium transition-colors',
                    activePreset
                      ? 'border-plot bg-accent-subtle text-plot'
                      : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  {formatMoney(preset)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Live breakeven metrics */}
        {hasBins ? (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3" data-testid="seat-breakeven-summary">
            <Figure
              label="Below seat price"
              value={formatPercentWhole(belowPct)}
              note={`${num(belowCount)} of ${num(activeCount)} active ${activeCount === 1 ? 'user' : 'users'}`}
            />
            <Figure
              label="Above seat price"
              value={formatPercentWhole(abovePct)}
              note={`${num(aboveCount)} ${aboveCount === 1 ? 'user' : 'users'} over ${formatMoney(draftPrice)}`}
            />
            <Figure
              label={savingsDeltaUsd >= 0 ? 'Estimated savings vs. seats' : 'Additional cost vs. seats'}
              value={formatMoney(Math.abs(savingsDeltaUsd))}
              note={
                cohorts?.loading
                  ? 'Updating distribution…'
                  : `vs. ${formatMoney(equivalentSeatUsd)} fixed seats`
              }
            />
          </div>
        ) : null}

        {/* Breakeven distribution curve + direct cost comparison */}
        <div className="grid gap-5 lg:grid-cols-12">
          {hasBins ? (
            <div
              className={cn(
                'min-w-0 lg:col-span-7',
                cohorts?.loading && 'opacity-70 transition-opacity',
              )}
              data-testid="seat-breakeven-chart"
            >
              <p className="mb-2 text-small font-medium text-ink">
                Active user spend distribution vs. {formatMoney(draftPrice)} seat benchmark
              </p>
              <ColumnChart
                label="Active users grouped by spend compared with seat benchmark"
                height={196}
                stacked
                track
                topLabels
                format={formatCount}
                x={bins.map((b) => b.label)}
                titles={bins.map((b) => `${b.label} (${formatMoney(b.totalSpendUsd)} total spend)`)}
                series={[
                  {
                    id: 'below-seat',
                    label: 'Below seat price',
                    values: bins.map((b) => (b.isBelowSeatPrice ? b.userCount : 0)),
                    color: 'var(--good-fill)',
                  },
                  {
                    id: 'above-seat',
                    label: 'Above seat price',
                    values: bins.map((b) => (!b.isBelowSeatPrice ? b.userCount : 0)),
                    color: 'var(--hot-fill)',
                  },
                ]}
                header={
                  <Legend
                    items={[
                      { label: 'Below seat price', color: 'var(--good-fill)' },
                      { label: 'Above seat price', color: 'var(--hot-fill)' },
                    ]}
                  />
                }
                table={{
                  columns: [
                    { label: 'Spend band', align: 'left' },
                    { label: 'Users', align: 'right' },
                    { label: 'User share', align: 'right' },
                    { label: 'Total spend', align: 'right' },
                    { label: 'vs. seat', align: 'left' },
                  ],
                  rows: bins.map((b) => [
                    b.label,
                    formatCount(b.userCount),
                    formatPercentWhole(b.userSharePct),
                    formatMoney(b.totalSpendUsd),
                    b.isBelowSeatPrice ? 'Below seat price' : 'Above seat price',
                  ]),
                }}
              />
            </div>
          ) : null}

          <div className={cn('min-w-0 flex flex-col justify-center', hasBins ? 'lg:col-span-5' : 'lg:col-span-12')}>
            <p className="mb-2 text-small font-medium text-ink">Total spend comparison</p>
            <BarList
              label="Pay-as-you-go spend versus fixed-seat cost"
              items={[
                {
                  id: 'paid',
                  label: 'Actual pay-as-you-go spend',
                  value: actualSpendUsd,
                  display: formatMoney(actualSpendUsd),
                  color: 'var(--viz-1)',
                },
                {
                  id: 'seats',
                  label: `Equivalent seats (${num(activeCount)} ${activeCount === 1 ? 'user' : 'users'})`,
                  value: equivalentSeatUsd,
                  display: formatMoney(equivalentSeatUsd),
                  color: 'var(--viz-0)',
                },
              ]}
            />
            {hasBins ? (
              <div className="mt-4 border-t border-line pt-3">
                <p className="mb-1.5 text-caption text-muted">Spend by band</p>
                <BarList
                  label="Total spend in each breakeven band"
                  items={bins.map((b) => {
                    const spendUsd =
                      Number.isFinite(b.totalSpendUsd) && b.totalSpendUsd > 0 ? b.totalSpendUsd : 0;
                    const spendSharePct =
                      binsTotalSpendUsd > 0 ? (100 * spendUsd) / binsTotalSpendUsd : 0;
                    return {
                      id: b.id,
                      label: b.label,
                      value: spendUsd,
                      display: formatMoney(spendUsd),
                      right: `${formatPercentWhole(spendSharePct)} of spend`,
                      color: b.isBelowSeatPrice ? 'var(--good-fill)' : 'var(--hot-fill)',
                    };
                  })}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </Card>
  );
}
