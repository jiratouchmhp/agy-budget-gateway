import { useMemo } from 'react';
import type {
  ActivityEngagementSummary,
  ActivityHeatmapDay,
  BillingReconciliationRow,
  HourlyDemandPoint,
  ReconciliationStatus,
  SpendForecast,
} from '@agy/shared';
import { ChevronRight } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatPercent, formatShortDate, formatTokens } from '../../utils/format';
import { ReconciliationStatusTag } from '../StatusTag';
import { EmptyNote } from '../ui/Page';
import { formatMoneySummary, formatMoneyTable } from './costsUtils';

interface UsagePatternsDisclosureProps {
  hourlySeries: HourlyDemandPoint[];
  activityHeatmap?: ActivityHeatmapDay[];
  engagement?: ActivityEngagementSummary;
  forecast?: SpendForecast;
  reconciliation?: {
    status: ReconciliationStatus;
    rows: BillingReconciliationRow[];
  };
  timezone: string;
}

const HEATMAP_CELL_CLASSES: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'bg-well',
  1: 'bg-blue-1',
  2: 'bg-blue-2',
  3: 'bg-blue-3',
  4: 'bg-blue-5',
};

export function UsagePatternsDisclosure({
  hourlySeries,
  activityHeatmap = [],
  engagement,
  forecast,
  reconciliation,
  timezone,
}: UsagePatternsDisclosureProps) {
  const safeHours = useMemo<HourlyDemandPoint[]>(
    () =>
      hourlySeries.length === 24
        ? hourlySeries
        : Array.from({ length: 24 }, (_, hour) => ({
            hour,
            requests: 0,
            usd: 0,
            tokens: 0,
            isOfficeHour: hour >= 9 && hour < 17,
          })),
    [hourlySeries],
  );

  const { maxReqs, officeReqs, afterReqs, totalReqs, afterPct } = useMemo(() => {
    let max = 1;
    let office = 0;
    let after = 0;
    for (const h of safeHours) {
      if (h.requests > max) max = h.requests;
      if (h.isOfficeHour) office += h.requests;
      else after += h.requests;
    }
    const total = office + after;
    return {
      maxReqs: max,
      officeReqs: office,
      afterReqs: after,
      totalReqs: total,
      afterPct: total > 0 ? Math.round((after / total) * 100) : 0,
    };
  }, [safeHours]);

  const hasWeekdayStats =
    forecast &&
    typeof forecast.weekdayAvgUsd === 'number' &&
    typeof forecast.weekendAvgUsd === 'number' &&
    (forecast.weekdayAvgUsd > 0 || forecast.weekendAvgUsd > 0);

  return (
    <details
      data-testid="costs-usage-patterns"
      className="group border-t border-line pt-4"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-1 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded-lg [&::-webkit-details-marker]:hidden">
        <div>
          <span className="text-lead font-semibold text-ink">When people use it</span>
          <span className="mt-0.5 block text-small text-muted">
            Hourly activity, weekday vs weekend rhythm, and billing match ({timezone})
          </span>
        </div>
        <ChevronRight
          className="size-4 shrink-0 text-mid transition-transform group-open:rotate-90"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </summary>

      <div className="mt-5 space-y-8 pb-2">
        {/* Hourly demand */}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-body font-semibold text-ink">Requests by hour ({timezone})</h3>
              {totalReqs > 0 ? (
                <span className="font-mono-tabular text-small text-mid">
                  {formatPercent(afterPct, 0)} outside 9 am–5 pm
                </span>
              ) : null}
            </div>

            {totalReqs === 0 ? (
              <EmptyNote
                title="No hourly pattern yet"
                body="Hourly request distribution appears once requests are recorded in this period."
              />
            ) : (
              <div className="mt-4">
                <div
                  role="img"
                  aria-label={`24-hour request distribution in ${timezone}`}
                  className="flex h-32 items-end gap-1"
                >
                  {safeHours.map((h) => {
                    const pctH =
                      h.requests > 0 ? Math.max(8, Math.round((h.requests / maxReqs) * 100)) : 4;
                    const label = `${String(h.hour).padStart(2, '0')}:00 ${timezone}`;
                    return (
                      <span
                        key={h.hour}
                        title={`${label}: ${h.requests.toLocaleString('en-US')} requests · ${formatMoneyTable(h.usd)}`}
                        className={cn(
                          'block flex-1 rounded-t-sm',
                          h.requests === 0
                            ? 'bg-well'
                            : h.isOfficeHour
                              ? 'bg-blue-4'
                              : 'bg-blue-2',
                        )}
                        style={{ height: `${pctH}%` }}
                      />
                    );
                  })}
                </div>
                <div className="mt-2 flex justify-between text-caption text-muted">
                  <span>12 am</span>
                  <span>9 am</span>
                  <span>5 pm</span>
                  <span>12 am</span>
                </div>
                <div className="mt-3 flex flex-wrap gap-5 text-small text-mid font-mono-tabular">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="size-2.5 rounded-sm bg-blue-4" />
                    Work hours (9 am–5 pm): {officeReqs.toLocaleString('en-US')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="size-2.5 rounded-sm bg-blue-2" />
                    After hours: {afterReqs.toLocaleString('en-US')}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Weekday / Weekend & recent activity summary */}
          <div className="lg:col-span-5 space-y-4">
            <h3 className="text-body font-semibold text-ink">Daily pace</h3>
            <dl className="divide-y divide-line">
              {hasWeekdayStats ? (
                <>
                  <div className="flex items-baseline justify-between gap-4 py-2">
                    <dt className="text-body text-mid">Average weekday spend</dt>
                    <dd className="font-mono-tabular text-body font-semibold text-ink">
                      {formatMoneySummary(forecast!.weekdayAvgUsd)}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4 py-2">
                    <dt className="text-body text-mid">Average weekend spend</dt>
                    <dd className="font-mono-tabular text-body font-semibold text-ink">
                      {formatMoneySummary(forecast!.weekendAvgUsd)}
                    </dd>
                  </div>
                </>
              ) : null}
              {engagement ? (
                <>
                  <div className="flex items-baseline justify-between gap-4 py-2">
                    <dt className="text-body text-mid">Active days</dt>
                    <dd className="font-mono-tabular text-body font-semibold text-ink">
                      {engagement.activeDays} of {engagement.windowDays} days
                    </dd>
                  </div>
                  {engagement.peakDayDate ? (
                    <div className="flex items-baseline justify-between gap-4 py-2">
                      <dt className="text-body text-mid">Busiest day</dt>
                      <dd className="font-mono-tabular text-body font-semibold text-ink">
                        {formatShortDate(engagement.peakDayDate)} ·{' '}
                        {formatMoneySummary(engagement.peakDayCostUsd)}
                      </dd>
                    </div>
                  ) : null}
                </>
              ) : null}
            </dl>

            {activityHeatmap.length > 0 ? (() => {
              const recentDays = activityHeatmap.slice(-60);
              return (
                <div>
                  <p className="text-small text-muted">
                    Last {recentDays.length} days activity
                  </p>
                  <div
                    role="img"
                    aria-label={`Daily activity intensity over the last ${recentDays.length} days`}
                    className="mt-2 flex flex-wrap gap-1"
                  >
                    {recentDays.map((day) => (
                      <span
                        key={day.date}
                        title={`${formatShortDate(day.date)}: ${formatMoneyTable(day.costUsd)} · ${formatTokens(day.tokens)} tokens`}
                        className={cn(
                          'size-3 rounded-[3px]',
                          HEATMAP_CELL_CLASSES[day.costIntensity],
                        )}
                      />
                    ))}
                  </div>
                </div>
              );
            })() : null}
          </div>
        </div>

        {/* Cloud Billing reconciliation (only when rows exist) */}
        {reconciliation && reconciliation.rows.length > 0 ? (
          <div className="space-y-3 border-t border-line pt-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-body font-semibold text-ink">
                Cloud Billing match (last 7 days)
              </h3>
              <ReconciliationStatusTag status={reconciliation.status} />
            </div>
            <div className="overflow-x-auto rounded-xl border border-line bg-card">
              <table className="w-full min-w-[520px] border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">Date</th>
                    <th scope="col" className="ledger-th text-right">Gateway estimate</th>
                    <th scope="col" className="ledger-th text-right">Cloud Billing net</th>
                    <th scope="col" className="ledger-th text-right">Difference</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {reconciliation.rows.map((row) => (
                    <tr key={row.usageDate}>
                      <td className="px-3.5 py-2.5 font-mono-tabular text-ink whitespace-nowrap">
                        {formatShortDate(row.usageDate)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono-tabular text-mid whitespace-nowrap">
                        {formatMoneyTable(row.gatewayEstimatedUsd)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono-tabular text-ink whitespace-nowrap">
                        {row.gcpBilledNetUsd === null
                          ? 'Waiting for export'
                          : formatMoneyTable(row.gcpBilledNetUsd)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono-tabular text-mid whitespace-nowrap">
                        {row.variancePct === null
                          ? 'Not measured'
                          : `${row.variancePct > 0 ? '+' : ''}${row.variancePct.toFixed(1)}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>
    </details>
  );
}
