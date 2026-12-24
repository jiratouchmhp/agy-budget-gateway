import type { ReactNode } from 'react';
import { ChartColumn } from 'lucide-react';
import { Legend } from '../ui/Bars';
import { Card, type CardProps } from '../ui/Card';
import { LoadError, Skeleton } from '../ui/Page';
import { ColumnChart, type ColumnSeries } from '../viz';
import { longDay, shortDay } from './auditUtils';
import type { AuditFilters } from './useAuditFilters';

const count = (v: number) => v.toLocaleString('en-US');

/**
 * Records by day. A name in the legend shows only that kind in the list below, and a column shows only that day.
 * With `unselectable` the legend is plain text.
 */
export function DayChartCard({
  title,
  days,
  series,
  selected,
  onSelect,
  filters,
  finding,
  info,
  span = 8,
  height = 224,
  loading,
  error,
  onRetry,
  action,
}: {
  title: string;
  days: readonly string[];
  series: readonly ColumnSeries[];
  /** The kind the list is limited to. */
  selected: string | null;
  onSelect: (id: string | null) => void;
  filters: AuditFilters;
  finding: string | null;
  info: ReactNode;
  span?: CardProps['span'];
  height?: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  action?: ReactNode;
}) {
  const totals = days.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const at = filters.day ? days.indexOf(filters.day) : -1;
  return (
    <Card span={span} wide icon={ChartColumn} title={title} finding={error ? null : finding} info={info} action={action}>
      {error ? (
        <LoadError what="The chart" detail={error} onRetry={onRetry} />
      ) : loading && days.length === 0 ? (
        <Skeleton className="w-full" style={{ height: height + 40 }} />
      ) : (
        <ColumnChart
          stacked
          label={title}
          height={height}
          x={days.map(shortDay)}
          titles={days.map(longDay)}
          series={series.map((s) => ({
            ...s,
            color: selected && selected !== s.id ? `color-mix(in srgb, ${s.color} 22%, var(--card))` : s.color,
          }))}
          format={count}
          // Only the last two days can hold something from the last 24 hours.
          mutedIndexes={filters.range === '24h' && !filters.day ? days.map((_, i) => i).slice(0, -2) : undefined}
          selected={at >= 0 ? at : null}
          onSelect={(i) => filters.setDay(i === at ? null : days[i])}
          header={<Legend className="-ml-2.5" items={series.map((s) => ({ id: s.id, label: s.label, color: s.color }))} selected={selected} onSelect={onSelect} />}
          table={{
            columns: ['Day', ...series.map((s) => s.label), ...(series.length > 1 ? ['Total'] : [])],
            rows: days.map((d, i) => [shortDay(d), ...series.map((s) => count(s.values[i] ?? 0)), ...(series.length > 1 ? [count(totals[i])] : [])]),
          }}
        />
      )}
    </Card>
  );
}
