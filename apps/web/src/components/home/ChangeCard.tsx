import { TrendingUp } from 'lucide-react';
import { describeChange, type HomeSummaryResponse } from '@agy/shared';
import { Link } from '../../router';
import { useSession } from '../../session';
import { Card } from '../ui/Card';
import { NEUTRAL_COLOR } from '../ui/colors';
import { linkClass } from '../ui/Page';
import { StepsChart, formatMoney, type ChartStep } from '../viz';
import { daySpan, monthName, placeColor, previousName } from './days';

/** From the month before to this one, one step for each of the largest changes. The steps add up exactly. */
export function ChangeCard({ home }: { home: HomeSummaryResponse }) {
  const { tree } = useSession();
  const { totalDeltaUsd, previousPeriodUsd, topDrivers } = home.changes;
  const rest = totalDeltaUsd - topDrivers.reduce((n, d) => n + d.deltaUsd, 0);
  const nowLabel = home.isPastMonth && home.billingCycleStartDay === 1 && home.dailySeries[0] ? monthName(home.dailySeries[0].date) : daySpan(home.dailySeries.map((d) => d.date));
  const colored = home.scope.scopeType === 'org' || home.scope.scopeType === 'bu';
  const steps: ChartStep[] = [
    {
      id: 'before',
      label: home.isPastMonth && home.billingCycleStartDay === 1 ? previousName(home) : daySpan(home.previousDays.map((d) => d.date)),
      value: previousPeriodUsd,
      kind: 'total',
      color: NEUTRAL_COLOR,
    },
    ...topDrivers.map((d): ChartStep => ({
      id: d.id,
      label: d.label,
      value: d.deltaUsd,
      kind: 'change',
      color: colored ? placeColor(home, tree, d.id) : 'var(--viz-1)',
    })),
    ...(Math.abs(rest) >= 0.01
      ? [{ id: 'rest', label: 'Everything else', value: rest, kind: 'change' as const, color: NEUTRAL_COLOR }]
      : []),
    { id: 'now', label: nowLabel, value: home.spend.totalUsd, kind: 'total', color: 'var(--viz-1-strong)' },
  ];
  const wholeDays = home.isPastMonth ? home.dailySeries : home.dailySeries.slice(0, -1);
  return (
    <Card
      span={5}
      wide
      icon={TrendingUp}
      tone={totalDeltaUsd > 0 ? 'hot' : 'good'}
      title={`Since ${previousName(home)}`}
      finding={describeChange({ deltaUsd: totalDeltaUsd, days: wholeDays, wholeMonth: home.isPastMonth, money: formatMoney })}
      action={
        <Link to={{ page: 'costs' }} className={linkClass}>
          See costs
        </Link>
      }
      testId="home-change-card"
    >
      <StepsChart
        label="Change in spend"
        steps={steps}
        height={286}
        table={{
          columns: [
            { label: 'Step' },
            { label: 'Amount', align: 'right' },
          ],
          rows: steps.map((s) => [
            s.label,
            s.kind === 'total' ? formatMoney(s.value) : `${s.value > 0 ? '+' : ''}${formatMoney(s.value)}`,
          ]),
        }}
      />
    </Card>
  );
}
