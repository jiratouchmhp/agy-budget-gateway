import { useMemo } from 'react';
import { describeModelShare, type FinOpsEfficiencyResponse, type ModelEfficiencyRow } from '@agy/shared';
import { Target } from 'lucide-react';
import { Link } from '../../router';
import { formatShortDate } from '../../utils/format';
import { Card } from '../ui/Card';
import { linkClass } from '../ui/Page';
import { SeriesPathChart, formatMoney, formatPercentWhole, type PathSeries } from '../viz';
import { MOST_LINES, lineColor, shownOf } from '../viz/pathLines';

export interface PreviousModelShare {
  modelId: string;
  displayName: string;
  requestCount: number;
  totalUsd: number;
  requestSharePct: number;
  spendSharePct: number;
}

/** Older servers do not send the period before. */
export type EfficiencyWithPrevious = FinOpsEfficiencyResponse & {
  previousModelShares?: PreviousModelShare[];
  previousPeriod?: { from: string; to: string } | null;
};

interface ShiftModel {
  id: string;
  label: string;
  before: PreviousModelShare | null;
  now: ModelEfficiencyRow | null;
}

const spendShare = (m: ShiftModel) => Math.max(m.before?.spendSharePct ?? 0, m.now?.spendSharePct ?? 0);

/** Every model used in either period, largest share of spend first. */
export function shiftModels(efficiency: EfficiencyWithPrevious): ShiftModel[] {
  const now = efficiency.modelEfficiency.filter((m) => m.requestCount > 0);
  const before = efficiency.previousModelShares ?? [];
  const ids = new Set([...now, ...before].map((m) => m.modelId));
  return [...ids]
    .map((id) => {
      const n = now.find((m) => m.modelId === id) ?? null;
      const b = before.find((m) => m.modelId === id) ?? null;
      return { id, label: n?.displayName ?? b?.displayName ?? id, before: b, now: n };
    })
    .sort((a, b) => spendShare(b) - spendShare(a));
}

export function describeShift(models: readonly ShiftModel[]): string | null {
  const compared = models.some((m) => m.before) && models.some((m) => m.now);
  const change = (m: ShiftModel) => (m.now?.spendSharePct ?? 0) - (m.before?.spendSharePct ?? 0);
  if (compared) {
    const top = models.reduce((a, b) => (Math.abs(change(b)) > Math.abs(change(a)) ? b : a));
    if (Math.abs(change(top)) >= 5) {
      const pct = (v?: number) => `${Math.round(v ?? 0)}%`;
      return `**${top.label}** went from **${pct(top.before?.spendSharePct)}** to **${pct(top.now?.spendSharePct)}** of spend, and from **${pct(top.before?.requestSharePct)}** to **${pct(top.now?.requestSharePct)}** of requests.`;
    }
  }
  return (
    describeModelShare(models.flatMap((m) => (m.now ? [m.now] : []))) ??
    (compared ? 'The mix of models is about the same as in the period before.' : null)
  );
}

export function shiftPaths(models: readonly ShiftModel[], beforeLabel: string): PathSeries[] {
  return models.slice(0, MOST_LINES).map((m, i) => ({
    id: m.id,
    label: m.label,
    color: lineColor(i),
    points: [
      ...(m.before
        ? [
            {
              id: 'before',
              label: '',
              x: m.before.requestSharePct,
              y: m.before.spendSharePct,
              detail: [
                { label: 'Period', value: beforeLabel },
                { label: 'Spend', value: formatMoney(m.before.totalUsd) },
              ],
            },
          ]
        : []),
      // A model that was dropped really is at zero now.
      {
        id: 'now',
        label: '',
        x: m.now?.requestSharePct ?? 0,
        y: m.now?.spendSharePct ?? 0,
        ring: true,
        detail: [
          { label: 'Period', value: 'This period' },
          { label: 'Spend', value: formatMoney(m.now?.totalUsd ?? 0) },
          ...(m.now
            ? [
                { label: 'Rate per 1M tokens', value: formatMoney(m.now.effectiveUsdPer1mTokens) },
                { label: 'Cache hit', value: formatPercentWhole(m.now.cacheHitRatePct) },
                { label: 'Reasoning', value: formatPercentWhole(m.now.thinkingCostSharePct) },
              ]
            : []),
        ],
      },
    ],
  }));
}

/** Where each model stood before and where it stands now, by share of requests and share of spend. */
export function ModelShiftCard({ efficiency }: { efficiency: EfficiencyWithPrevious }) {
  const models = useMemo(() => shiftModels(efficiency), [efficiency]);
  const period = efficiency.previousPeriod;
  const beforeLabel = period
    ? period.from === period.to
      ? formatShortDate(period.from)
      : `${formatShortDate(period.from)} to ${formatShortDate(period.to)}`
    : 'Period before';
  const series = useMemo(() => shiftPaths(models, beforeLabel), [models, beforeLabel]);
  const compared = models.some((m) => m.before);
  const cut = shownOf(series.length, models.length, 'models');
  return (
    <Card
      span={6}
      wide
      icon={Target}
      title="Spend vs. request share"
      finding={describeShift(models)}
      info={`Each line runs from the period before${period ? ` (${beforeLabel})` : ''} to this one, which has a ring. A model above the dashed line takes more of the spend than of the requests.${cut ? ` ${cut}` : ''}`}
      action={
        <Link to={{ page: 'models' }} className={linkClass}>
          Models
        </Link>
      }
      testId="model-efficiency-matrix"
    >
      <SeriesPathChart
        label="Share of requests against share of spend, by model"
        testId="model-shift-chart"
        height={352}
        series={series}
        xLabel="Share of requests"
        yLabel="Share of spend"
        xKind="percent"
        yKind="percent"
        xFormat={formatPercentWhole}
        yFormat={formatPercentWhole}
        equalLine="Equal share"
        seriesHead="Model"
        header={
          <p className="text-small text-muted">
            {compared ? 'From the period before to now (ring)' : 'No requests in the period before'}
          </p>
        }
      />
      {cut ? <p className="mt-2 text-small text-muted">{cut}</p> : null}
    </Card>
  );
}
