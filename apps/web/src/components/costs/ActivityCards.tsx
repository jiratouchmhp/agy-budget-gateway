import { CalendarDays, Landmark } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { formatShortDate } from '../../utils/format';
import { ReconciliationStatusTag } from '../StatusTag';
import { Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Table, Th } from '../ui/Table';
import type { SelectedPeriod } from '../ui/ScopeBar';
import { CalendarChart, ColumnChart, formatCount, formatMoney } from '../viz';
import { formatShare } from './costsUtils';

/** The last months by day, weekdays against weekends, and office hours against the rest. */
export function DailyActivityCard({ data, period }: { data: ExtendedTokenUsageAnalyticsResponse; period?: SelectedPeriod }) {
  const { activityHeatmap = [], engagement, forecast, hourlySeries = [] } = data;
  const tz = data.timezone ?? 'UTC';
  const office = hourlySeries.filter((h) => h.isOfficeHour).reduce((a, h) => a + h.requests, 0);
  const after = hourlySeries.filter((h) => !h.isOfficeHour).reduce((a, h) => a + h.requests, 0);
  const facts: Array<{ label: string; value: string }> = [];
  // Two weeks of use are needed before an average day means anything.
  if (forecast && (engagement?.activeDays ?? 0) >= 14 && ((forecast.weekdayAvgUsd ?? 0) > 0 || (forecast.weekendAvgUsd ?? 0) > 0)) {
    facts.push({ label: 'Weekday (14d)', value: formatMoney(forecast.weekdayAvgUsd ?? 0) });
    facts.push({ label: 'Weekend (14d)', value: formatMoney(forecast.weekendAvgUsd ?? 0) });
  }
  if (engagement) {
    facts.push({ label: `Active (${engagement.windowDays}d)`, value: `${engagement.activeDays} of ${engagement.windowDays}` });
    if (engagement.peakDayDate) facts.push({ label: `Peak (${engagement.windowDays}d)`, value: `${formatShortDate(engagement.peakDayDate)}, ${formatMoney(engagement.peakDayCostUsd)}` });
  }
  if (activityHeatmap.length === 0 && facts.length === 0) return null;
  const periodHint = period ? ` (${period.month ? period.label : period.label.toLowerCase()})` : '';
  const parts = [
    { id: 'office', label: `9:00–17:00 ${tz}${periodHint}`, value: office, color: 'var(--viz-1)' },
    { id: 'after', label: 'Other hours', value: after, color: 'var(--heat-2)' },
  ].map((p) => ({ ...p, display: `${formatCount(p.value)} (${formatShare((100 * p.value) / Math.max(1, office + after))})` }));
  return (
    <Card
      span={12}
      icon={CalendarDays}
      title="Daily activity"
      info={`The calendar shows the last ${activityHeatmap.length || 90} days. Weekday and weekend averages cover the last 14 days, and office hours cover the selected period in ${tz}.`}
      testId="costs-usage-patterns"
    >
      <div className="grid items-center gap-x-10 gap-y-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        {activityHeatmap.length > 0 ? (
          <CalendarChart
            label="Spend by day"
            days={activityHeatmap.map((d) => d.date)}
            values={activityHeatmap.map((d) => d.costUsd)}
            valueLabel="Spend"
            format={formatMoney}
            height={176}
            table={{
              columns: [
                { label: 'Day' },
                { label: 'Spend', align: 'right' },
              ],
              rows: activityHeatmap
                .filter((d) => d.costUsd > 0)
                .map((d) => [formatShortDate(d.date), formatMoney(d.costUsd)])
                .reverse(),
            }}
          />
        ) : null}
        <div className="min-w-0 space-y-5">
          <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            {facts.map((f) => (
              <div key={f.label} className="rounded-xl bg-well/60 px-3.5 py-2.5">
                <dt className="text-caption text-mid">{f.label}</dt>
                <dd className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">{f.value}</dd>
              </div>
            ))}
          </dl>
          {office + after > 0 ? (
            <div className="space-y-2.5">
              <SplitBar label="Requests by time of day" height={10} parts={parts} />
              <Legend items={parts} />
            </div>
          ) : null}
        </div>
      </div>
    </Card>
  );
}

/** What the gateway counted beside what Google Cloud billed. Only when the billing export is connected. */
export function BillingMatchCard({
  data,
  testId = 'costs-billing-match',
}: {
  data: ExtendedTokenUsageAnalyticsResponse;
  testId?: string;
}) {
  const rows = data.reconciliation?.rows ?? [];
  if (!data.reconciliation || rows.length === 0) return null;
  return (
    <Card span={12} icon={Landmark} title="Cloud Billing reconciliation" info="The last 7 days. Google Cloud can take a day or two to export its charges." action={<ReconciliationStatusTag status={data.reconciliation.status} />} testId={testId}>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <ColumnChart
          label="Gateway estimate vs. Cloud Billing"
          height={220}
          x={rows.map((r) => formatShortDate(r.usageDate))}
          series={[
            { id: 'gateway', label: 'Gateway', color: 'var(--viz-1)', values: rows.map((r) => r.gatewayEstimatedUsd) },
            { id: 'billed', label: 'Cloud Billing', color: 'var(--viz-2)', values: rows.map((r) => r.gcpBilledNetUsd ?? 0) },
          ]}
          header={<Legend items={[{ label: 'Gateway', color: 'var(--viz-1)' }, { label: 'Cloud Billing', color: 'var(--viz-2)' }]} />}
        />
        <Table label="Cloud Billing reconciliation by day" minWidth={460}>
          <thead>
            <tr>
              <Th>Date</Th>
              <Th align="right">Gateway</Th>
              <Th align="right">Cloud Billing</Th>
              <Th align="right">Difference</Th>
            </tr>
          </thead>
          <tbody className="font-mono-tabular">
            {rows.map((r) => (
              <tr key={r.usageDate}>
                <td className="whitespace-nowrap">{formatShortDate(r.usageDate)}</td>
                <td className="text-right">{formatMoney(r.gatewayEstimatedUsd)}</td>
                <td className="text-right">{r.gcpBilledNetUsd === null ? 'Pending export' : formatMoney(r.gcpBilledNetUsd)}</td>
                <td className="text-right text-mid">{r.variancePct === null ? '—' : `${r.variancePct > 0 ? '+' : ''}${r.variancePct.toFixed(1)}%`}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </Card>
  );
}
