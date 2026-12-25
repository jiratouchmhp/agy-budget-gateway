import { TrendingUp } from 'lucide-react';
import { describeChange, type HomeSummaryResponse } from '@agy/shared';
import { Link, useRoute } from '../../router';
import type { RouteInput } from '../../routes';
import { useSession } from '../../session';
import { Card } from '../ui/Card';
import { NEUTRAL_COLOR } from '../ui/colors';
import { linkClass } from '../ui/Page';
import { StepsChart, formatMoney, type ChartStep } from '../viz';
import { daySpan, monthName, placeColor, previousName } from './days';

/**
 * Resolves the navigation target when clicking a step in the "Since last month" waterfall.
 * - BU / Team drivers drill into `/home?scopeType=...&scopeId=...`
 * - Person drivers (at Team scope) drill into `/costs?scopeType=user&scopeId=...`
 * - Model drivers (at User scope) drill into `/costs?scopeType=user&scopeId=...&scope=model`
 * - Previous-period total opens that month on Home when billing cycles align to the 1st, else Costs.
 */
export function resolveChangeStepRoute(home: HomeSummaryResponse, stepId: string): RouteInput | null {
  const { scopeType, scopeId } = home.scope;
  if (stepId === 'before') {
    const prevDate = home.previousDays[0]?.date;
    if (home.billingCycleStartDay === 1 && prevDate && /^\d{4}-\d{2}-\d{2}$/.test(prevDate)) {
      return {
        page: 'home',
        params: { scopeType, scopeId, month: prevDate.slice(0, 7) },
      };
    }
    return { page: 'costs', params: { scopeType, scopeId } };
  }
  if (stepId === 'now' || stepId === 'rest') {
    return { page: 'costs', params: { scopeType, scopeId } };
  }

  const isDriver = home.changes.topDrivers.some((d) => d.id === stepId);
  if (!isDriver) return null;

  if (scopeType === 'org') {
    return { page: 'home', params: { scopeType: 'bu', scopeId: stepId } };
  }
  if (scopeType === 'bu') {
    return { page: 'home', params: { scopeType: 'team', scopeId: stepId } };
  }
  if (scopeType === 'team') {
    return { page: 'costs', params: { scopeType: 'user', scopeId: stepId } };
  }
  // User scope: drivers are model IDs -> open this person's Costs view on the model breakdown tab.
  return { page: 'costs', params: { scopeType: 'user', scopeId, scope: 'model' } };
}

/** From the month before to this one, one step for each of the largest changes. The steps add up exactly. */
export function ChangeCard({ home }: { home: HomeSummaryResponse }) {
  const { navigate } = useRoute();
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
  const driverHint =
    home.scope.scopeType === 'org'
      ? 'Select a unit bar to drill into that business unit on Home.'
      : home.scope.scopeType === 'bu'
        ? 'Select a team bar to drill into that team on Home.'
        : home.scope.scopeType === 'team'
          ? 'Select a person bar to inspect their detailed costs.'
          : 'Select a model bar to inspect model costs for this person.';

  return (
    <Card
      span={5}
      wide
      icon={TrendingUp}
      tone={totalDeltaUsd > 0 ? 'hot' : 'good'}
      title={`Since ${previousName(home)}`}
      finding={describeChange({ deltaUsd: totalDeltaUsd, days: wholeDays, wholeMonth: home.isPastMonth, money: formatMoney })}
      info={driverHint}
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
        onSelect={(step) => {
          const target = resolveChangeStepRoute(home, step.id);
          if (target) navigate(target);
        }}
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
