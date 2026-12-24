import { describeDepth } from '@agy/shared';
import { Gauge } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { ColumnChart, formatCount, formatMoney } from '../viz';

const people = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`;

/** How much people use it: three groups, and the spend steps behind them. */
export function DepthCard({ data, span }: { data: ExtendedTokenUsageAnalyticsResponse; span: 6 | 12 }) {
  const buckets = data.adoption?.spendDistribution ?? [];
  const sum = (ids: (id: string) => boolean) => buckets.filter((b) => ids(b.id)).reduce((n, b) => n + b.userCount, 0);
  const notActive = sum((id) => id === 'zero');
  const occasional = sum((id) => id === '1_10');
  const regular = sum((id) => id !== 'zero' && id !== '1_10');
  const total = notActive + occasional + regular;
  const line = formatMoney(10);
  const groups = [
    { id: 'regular', label: 'Regular', value: regular, color: 'var(--viz-1)' },
    { id: 'occasional', label: 'Occasional', value: occasional, color: 'var(--heat-2)' },
    { id: 'none', label: 'Not active yet', value: notActive, color: 'var(--viz-0)' },
  ];
  /** The upper end of a step. Short, because seven of them stand side by side on a phone. */
  const step = (b: (typeof buckets)[number]) =>
    b.id === 'zero' ? formatMoney(0) : b.maxUsd === null ? `over ${formatMoney(b.minUsd)}` : `to ${formatMoney(b.maxUsd)}`;
  const inFull = (b: (typeof buckets)[number]) =>
    b.id === 'zero'
      ? 'Spent nothing'
      : b.maxUsd === null
        ? `Spent ${formatMoney(b.minUsd)} or more`
        : b.id === '1_10'
          ? `Spent less than ${formatMoney(b.maxUsd)}`
          : `Spent ${formatMoney(b.minUsd)} to ${formatMoney(b.maxUsd)}`;
  return (
    <Card
      span={span}
      icon={Gauge}
      title="Usage depth"
      finding={describeDepth({ regular, occasional, notActive })}
      info={`Regular people spent ${line} or more in this period. Occasional people spent less than ${line}. The others have access and sent nothing.`}
      testId="adoption-depth-section"
    >
      {total === 0 ? (
        <EmptyArt size="sm" title="No people with access yet" detail="Add people to a team to see how much they use it." />
      ) : (
        <>
          <SplitBar height={14} label="People" parts={groups.map((g) => ({ ...g, display: people(g.value) }))} />
          <Legend className="mt-2.5 mb-3" items={groups.map((g) => ({ label: g.label, color: g.color, display: g.value.toLocaleString('en-US') }))} />
          <ColumnChart
            label="People by what they spent"
            height={150}
            x={buckets.map(step)}
            titles={buckets.map(inFull)}
            series={[{ id: 'people', label: 'People', values: buckets.map((b) => b.userCount), color: 'var(--viz-1)' }]}
            format={formatCount}
            topLabels
            track
            hideAxis
            table={{
              columns: [
                { label: 'Spend band' },
                { label: 'People', align: 'right' },
              ],
              rows: buckets.map((b) => [inFull(b), formatCount(b.userCount)]),
            }}
          />
        </>
      )}
    </Card>
  );
}
