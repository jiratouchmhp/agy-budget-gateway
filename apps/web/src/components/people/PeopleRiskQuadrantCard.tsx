import { useMemo } from 'react';
import { ShieldAlert } from 'lucide-react';
import { formatCapMoney, usedPercent, type DirectoryPerson } from '../budgets/budgetsUtils';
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
 * Spend vs Cap-Utilization Risk Quadrant plotting Monthly Spend ($) vs Cap Utilization (%)
 * for visible/top capped people. Click any bubble to inspect or edit their cap policy.
 */
export function PeopleRiskQuadrantCard({
  people,
  onSelectPerson,
}: {
  people: readonly DirectoryPerson[];
  onSelectPerson: (person: DirectoryPerson) => void;
}) {
  const { points, xThreshold, yThreshold, capRiskCount, cappedCount } = useMemo(() => {
    const capped = people.filter(
      (p) => !p.monthlyUncapped && !p.policy.monthlyUncapped && p.effectiveLimitUsd > 0,
    );
    const spends = capped.map((p) => p.monthlySpendUsd);
    const medianSpend = medianOf(spends);
    const xThr = Math.max(5, Number((medianSpend > 0 ? medianSpend : 25).toFixed(2)));
    const yThr = 70;

    let riskCount = 0;
    const pts: QuadrantScatterPoint[] = capped.map((p) => {
      const pct = usedPercent(p);
      const warnPct = p.policy.alertPct1 || yThr;
      const downPct = p.policy.downgradePct || 90;
      if (pct >= warnPct) riskCount += 1;
      return {
        id: p.userId,
        label: p.displayName,
        x: p.monthlySpendUsd,
        y: Number(pct.toFixed(1)),
        size: p.effectiveLimitUsd,
        tone: pointTone(p.monthlySpendUsd, pct, xThr, warnPct, downPct),
        meta: [
          { label: 'Team', value: p.teamName },
          { label: 'Monthly cap', value: formatCapMoney(p.effectiveLimitUsd) },
          { label: 'Requests', value: formatCount(p.requestCount) },
        ],
      };
    });

    return {
      points: pts,
      xThreshold: xThr,
      yThreshold: yThr,
      capRiskCount: riskCount,
      cappedCount: capped.length,
    };
  }, [people]);

  const byUserId = useMemo(() => new Map(people.map((p) => [p.userId, p])), [people]);

  const finding =
    cappedCount === 0
      ? null
      : capRiskCount > 0
        ? `**${capRiskCount.toLocaleString('en-US')}** of ${cappedCount.toLocaleString('en-US')} capped ${cappedCount === 1 ? 'user' : 'users'} in this view ${capRiskCount === 1 ? 'is' : 'are'} near or above the warning threshold.`
        : `All **${cappedCount.toLocaleString('en-US')}** capped ${cappedCount === 1 ? 'user' : 'users'} in this view are within healthy cap headroom.`;

  return (
    <Card
      span={12}
      wide
      icon={ShieldAlert}
      tone={capRiskCount > 0 ? 'warn' : 'good'}
      title="Spend vs. cap utilization"
      finding={finding}
      info="Plots monthly spend against share of personal cap used for visible capped users. Bubble size reflects the monthly cap. Select any user to open their budget policy."
      testId="people-risk-quadrant-card"
    >
      {points.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="chart"
          title="No capped users in this view"
          detail="Users with a monthly personal cap appear here so you can spot cap pressure early."
        />
      ) : (
        <QuadrantScatterChart
          label="Monthly spend versus personal cap utilization"
          height={292}
          points={points}
          xLabel="Monthly spend"
          yLabel="Cap used"
          xFormat={formatMoney}
          yFormat={formatPercentWhole}
          sizeLabel="Monthly cap"
          sizeFormat={formatCapMoney}
          xThreshold={xThreshold}
          yThreshold={yThreshold}
          quadrantLabels={['Tight cap', 'At risk', 'Underutilized', 'High spend, within cap']}
          onSelect={(userId) => {
            const match = byUserId.get(userId);
            if (match) onSelectPerson(match);
          }}
        />
      )}
    </Card>
  );
}
