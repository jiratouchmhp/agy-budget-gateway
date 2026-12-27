import { useMemo } from 'react';
import { ShieldAlert } from 'lucide-react';
import {
  formatCapMoney,
  personalDailyPercent,
  usedPercent,
  type DirectoryPerson,
} from '../budgets/budgetsUtils';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import {
  QuadrantScatterChart,
  formatCount,
  formatMoney,
  formatPercentWhole,
  type QuadrantScatterPoint,
  type QuadrantTone,
} from '../viz';

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function pointTone(
  spend: number,
  utilPct: number,
  spendThreshold: number,
  warnPct: number,
  downgradePct: number,
): QuadrantTone {
  if (utilPct >= 100) return 'bad';
  if (utilPct >= downgradePct) return 'hot';
  if (utilPct >= warnPct) return 'warn';
  if (spend >= spendThreshold) return 'cobalt';
  return 'good';
}

/**
 * Daily Spend vs Allowance Utilization Risk Quadrant plotting Today's Spend ($) vs Daily Allowance Used (%)
 * for visible capped people (including daily-only users with `monthlyUncapped: true`).
 * Click any bubble to inspect or edit their cap policy.
 */
export function PeopleRiskQuadrantCard({
  people,
  onSelectPerson,
}: {
  people: readonly DirectoryPerson[];
  onSelectPerson: (person: DirectoryPerson) => void;
}) {
  const { points, xThreshold, yThreshold, capRiskCount, cappedCount, usingDailyAxes } = useMemo(() => {
    const capped = people.filter((p) => {
      const hasDaily = p.dailyLimitUsd !== null && p.dailyLimitUsd !== undefined;
      const hasMonthly = !p.monthlyUncapped && !p.policy.monthlyUncapped && p.effectiveLimitUsd > 0;
      return hasDaily || hasMonthly;
    });

    const anyDaily = capped.some((p) => p.dailyLimitUsd !== null && p.dailyLimitUsd !== undefined);
    const spends = capped.map((p) => (anyDaily ? p.dailySpendUsd : p.monthlySpendUsd));
    const medianSpend = medianOf(spends);
    const xThr = Math.max(anyDaily ? 5 : 10, Number((medianSpend > 0 ? medianSpend : anyDaily ? 10 : 25).toFixed(2)));
    const yThr = 70;

    let riskCount = 0;
    const pts: QuadrantScatterPoint[] = capped.map((p) => {
      const dailyPct = personalDailyPercent(p);
      const useDaily = dailyPct !== null;
      const spend = useDaily ? p.dailySpendUsd : p.monthlySpendUsd;
      const pct = useDaily ? dailyPct : usedPercent(p);
      const size = useDaily ? Math.max(1, p.dailyLimitUsd ?? 25) : p.effectiveLimitUsd;
      const warnPct = p.policy.alertPct1 || yThr;
      const downPct = p.policy.downgradePct || 90;
      if (pct >= warnPct) riskCount += 1;

      const meta: Array<{ label: string; value: string }> = [
        { label: 'Team', value: p.teamName },
        ...(useDaily
          ? [
              { label: 'Daily allowance', value: `${formatCapMoney(p.dailyLimitUsd)}/day` },
              { label: 'Spent this month', value: formatMoney(p.monthlySpendUsd) },
            ]
          : [{ label: 'Monthly cap', value: formatCapMoney(p.effectiveLimitUsd) }]),
        ...(!p.monthlyUncapped && !p.policy.monthlyUncapped && p.effectiveLimitUsd > 0 && useDaily
          ? [{ label: 'Monthly ceiling', value: formatCapMoney(p.effectiveLimitUsd) }]
          : []),
        { label: 'Requests', value: formatCount(p.requestCount) },
      ];

      return {
        id: p.userId,
        label: p.displayName,
        x: spend,
        y: Number(pct.toFixed(1)),
        size,
        tone: pointTone(spend, pct, xThr, warnPct, downPct),
        meta,
      };
    });

    return {
      points: pts,
      xThreshold: xThr,
      yThreshold: yThr,
      capRiskCount: riskCount,
      cappedCount: capped.length,
      usingDailyAxes: anyDaily,
    };
  }, [people]);

  const byUserId = useMemo(() => new Map(people.map((p) => [p.userId, p])), [people]);

  const finding =
    cappedCount === 0
      ? null
      : capRiskCount > 0
        ? `**${capRiskCount.toLocaleString('en-US')}** of ${cappedCount.toLocaleString('en-US')} ${cappedCount === 1 ? 'user' : 'users'} in this view ${capRiskCount === 1 ? 'is' : 'are'} near or above the warning threshold today.`
        : `All **${cappedCount.toLocaleString('en-US')}** ${cappedCount === 1 ? 'user' : 'users'} in this view have healthy daily allowance headroom.`;

  return (
    <Card
      span={12}
      wide
      icon={ShieldAlert}
      tone={capRiskCount > 0 ? 'warn' : 'good'}
      title={usingDailyAxes ? 'Today’s spend vs. daily allowance' : 'Spend vs. cap utilization'}
      finding={finding}
      info={
        usingDailyAxes
          ? 'Plots today’s spend against share of daily allowance used for visible users. Bubble size reflects each user’s daily allowance. Select any user to edit their cap.'
          : 'Plots monthly spend against share of personal cap used for visible capped users. Select any user to open their budget policy.'
      }
      testId="people-risk-quadrant-card"
    >
      {points.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="chart"
          title="No capped users in this view"
          detail="Users with a daily allowance appear here so you can spot cap pressure early."
        />
      ) : (
        <QuadrantScatterChart
          label={
            usingDailyAxes
              ? 'Today’s spend versus daily allowance used'
              : 'Monthly spend versus personal cap utilization'
          }
          height={292}
          points={points}
          xLabel={usingDailyAxes ? 'Today’s spend' : 'Monthly spend'}
          yLabel={usingDailyAxes ? 'Daily allowance used' : 'Cap used'}
          xFormat={formatMoney}
          yFormat={formatPercentWhole}
          sizeLabel={usingDailyAxes ? 'Daily allowance' : 'Monthly cap'}
          sizeFormat={formatCapMoney}
          xThreshold={xThreshold}
          yThreshold={yThreshold}
          quadrantLabels={['Tight cap', 'At risk', 'Low usage', 'Active, within cap']}
          onSelect={(userId) => {
            const match = byUserId.get(userId);
            if (match) onSelectPerson(match);
          }}
        />
      )}
    </Card>
  );
}
