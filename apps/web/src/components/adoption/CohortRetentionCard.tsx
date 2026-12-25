import { useMemo } from 'react';
import type { CohortRetentionResponse } from '@agy/shared';
import { CalendarRange } from 'lucide-react';
import { formatShortDate } from '../../utils/format';
import { Figure, Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import {
  DualAxisChart,
  MatrixHeatmap,
  formatCount,
  formatMoney,
  formatPercentWhole,
  type MatrixAxisItem,
  type MatrixCell,
} from '../viz';

const MAX_OFFSET_PERIODS = 8;

const num = (n: number) => Math.round(n).toLocaleString('en-US');

export function CohortRetentionCard({
  request,
  granularity,
  onGranularity,
}: {
  request: Request<CohortRetentionResponse>;
  granularity: 'week' | 'month';
  onGranularity: (next: 'week' | 'month') => void;
}) {
  const data = request.data;
  const periodUnit = granularity === 'month' ? 'month' : 'week';

  const matrix = useMemo(() => {
    const cohorts = data?.cohorts ?? [];
    if (cohorts.length === 0) return null;

    const visibleCohorts = cohorts.slice(-8);
    const maxOffset = Math.min(
      MAX_OFFSET_PERIODS,
      Math.max(0, ...visibleCohorts.map((c) => Math.max(0, c.retentionPct.length - 1))),
    );

    const cols: MatrixAxisItem[] = Array.from({ length: maxOffset + 1 }, (_, idx) => ({
      key: `p${idx}`,
      label: idx === 0 ? '+0' : `+${idx}`,
    }));

    const rows: MatrixAxisItem[] = visibleCohorts.map((c) => ({
      key: c.cohortKey,
      label: c.cohortLabel,
      subtitle: `${num(c.cohortSize)} ${c.cohortSize === 1 ? 'person' : 'people'}`,
      summary: formatMoney(c.avgSpendUsd),
    }));

    const cells: MatrixCell[] = [];
    for (const c of visibleCohorts) {
      for (let off = 0; off <= maxOffset; off += 1) {
        const pct = off < c.retentionPct.length ? c.retentionPct[off] : null;
        const active = off < c.activeCounts.length ? c.activeCounts[off] : null;
        cells.push({
          rowKey: c.cohortKey,
          colKey: `p${off}`,
          value: pct,
          display: pct === null ? '—' : `${Math.round(pct)}%`,
          meta:
            active !== null
              ? [
                  {
                    label: 'Returning people',
                    value: `${num(active)} of ${num(c.cohortSize)}`,
                  },
                  {
                    label: 'Cohort spend',
                    value: formatMoney(c.totalSpendUsd),
                  },
                ]
              : undefined,
        });
      }
    }

    return { rows, cols, cells };
  }, [data?.cohorts]);

  const stickiness = data?.stickiness ?? [];
  const summary = data?.summary;
  const latestStickiness = stickiness.length > 0 ? stickiness[stickiness.length - 1] : null;

  const finding = useMemo(() => {
    if (!summary || summary.activeUsers === 0) return null;
    const ret1 = summary.medianRetentionPeriod1Pct;
    const stick = formatPercentWhole(summary.stickinessPct);
    if (ret1 !== null) {
      return `**${formatPercentWhole(ret1)}** median next-${periodUnit} return rate, with **${stick}** daily-to-monthly stickiness.`;
    }
    return `**${stick}** daily-to-monthly stickiness across **${num(summary.activeUsers)}** active people.`;
  }, [summary, periodUnit]);

  return (
    <Card
      span={12}
      wide
      icon={CalendarRange}
      title="Cohort retention and stickiness"
      finding={finding}
      info="Tracks what share of people who started in each cohort return in later periods (+0 through +8), paired with daily active people and daily-to-monthly return stickiness."
      action={
        <Segmented
          label="Cohort period"
          testId="cohort-granularity-toggle"
          value={granularity}
          onChange={onGranularity}
          options={[
            { id: 'week', label: 'Weekly' },
            { id: 'month', label: 'Monthly' },
          ]}
        />
      }
      testId="adoption-cohort-retention-card"
    >
      <Loaded request={request} what="Cohort retention" height={340}>
        {(res) => {
          const hasCohorts = res.cohorts.length > 0;
          const hasStickiness = res.stickiness.length > 0;
          if (!hasCohorts && !hasStickiness) {
            return (
              <EmptyArt
                size="sm"
                title="No cohort history yet"
                detail="Retention heatmaps and return stickiness appear once people send requests across multiple days."
              />
            );
          }

          return (
            <div className="space-y-5">
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                data-testid="cohort-stickiness-kpis"
              >
                <Figure
                  label="Daily active"
                  value={num(res.summary.avgDau)}
                  note="Daily average"
                />
                <Figure
                  label="Weekly active"
                  value={num(res.summary.avgWau)}
                  note="Rolling 7-day avg"
                />
                <Figure
                  label="Monthly active"
                  value={num(res.summary.mau)}
                  note={`of ${num(res.summary.provisionedUsers)} provisioned`}
                />
                <Figure
                  label="Return stickiness"
                  value={formatPercentWhole(res.summary.stickinessPct)}
                  note={
                    latestStickiness && latestStickiness.wau > 0
                      ? `${formatPercentWhole(latestStickiness.dauWauRatioPct)} daily / weekly`
                      : 'Daily / monthly ratio'
                  }
                />
              </div>

              <div className="grid gap-5 lg:grid-cols-12">
                <div className="min-w-0 lg:col-span-7" data-testid="cohort-retention-heatmap">
                  <p className="mb-2 text-small font-medium text-ink">
                    {granularity === 'month'
                      ? 'Monthly cohort retention (+0 to +8 months)'
                      : 'Weekly cohort retention (+0 to +8 weeks)'}
                  </p>
                  {matrix ? (
                    <MatrixHeatmap
                      label="Cohort retention percentage by offset period"
                      rows={matrix.rows}
                      cols={matrix.cols}
                      cells={matrix.cells}
                      tone="cobalt"
                      maxValue={100}
                      valueLabel="Still active"
                      format={(v) => `${Math.round(v)}%`}
                      showRowSummary
                      rowSummaryLabel="Avg spend"
                    />
                  ) : (
                    <EmptyArt
                      size="sm"
                      title="No cohort rows in this window"
                      detail="Try a wider period to compare cohorts over time."
                    />
                  )}
                </div>

                <div className="min-w-0 lg:col-span-5" data-testid="cohort-stickiness-chart">
                  <p className="mb-2 text-small font-medium text-ink">
                    Active people and stickiness trend
                  </p>
                  {hasStickiness ? (
                    <DualAxisChart
                      label="Daily active people and daily-to-monthly stickiness ratio"
                      height={276}
                      x={res.stickiness.map((s) => formatShortDate(s.date))}
                      titles={res.stickiness.map((s) => formatShortDate(s.date))}
                      left={{
                        id: 'daily-active',
                        label: 'Daily active',
                        values: res.stickiness.map((s) => s.dau),
                        kind: 'columns',
                        color: 'var(--viz-1)',
                        format: formatCount,
                      }}
                      right={{
                        id: 'stickiness-ratio',
                        label: 'Stickiness ratio',
                        values: res.stickiness.map((s) => s.dauMauRatioPct),
                        color: 'var(--viz-2)',
                        format: formatPercentWhole,
                        min: 0,
                        max: 100,
                      }}
                      table={{
                        columns: [
                          { label: 'Day', align: 'left' },
                          { label: 'Daily active', align: 'right' },
                          { label: 'Weekly active', align: 'right' },
                          { label: 'Monthly active', align: 'right' },
                          { label: 'Daily / monthly', align: 'right' },
                        ],
                        rows: res.stickiness.map((s) => [
                          formatShortDate(s.date),
                          formatCount(s.dau),
                          formatCount(s.wau),
                          formatCount(s.mau),
                          formatPercentWhole(s.dauMauRatioPct),
                        ]),
                      }}
                    />
                  ) : (
                    <EmptyArt
                      size="sm"
                      title="No daily activity series yet"
                      detail="Daily active counts appear as soon as requests are logged."
                    />
                  )}
                </div>
              </div>
            </div>
          );
        }}
      </Loaded>
    </Card>
  );
}
