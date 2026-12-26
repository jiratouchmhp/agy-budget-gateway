import type { EnforcementScope } from '@agy/shared';
import { Gauge } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { GaugeChart, formatMoney, formatPercentWhole } from '../../viz';
import type { TestPerson } from './useModelTest';

/** The five budgets a request must pass, from the person up to the organization. */
export function BudgetGauges({ person, triggered }: { person: TestPerson; triggered: EnforcementScope | null }) {
  const { user, team, bu, org } = person;
  const budgets: Array<{ scope: EnforcementScope; label: string; name: string; spent: number; cap: number | null; pct: number }> = [
    { scope: 'user_daily', label: 'Today', name: user.displayName, spent: user.dailySpendUsd, cap: user.dailyLimitUsd, pct: user.dailyUtilizationPct ?? 0 },
    ...(
      [
        ['user_monthly', 'This month', user.displayName, user],
        ['team_monthly', 'Team', team.name, team],
        ['bu_monthly', 'Business unit', bu.name, bu],
        ['org_monthly', 'Organization', org.name, org],
      ] as const
    ).map(([scope, label, name, m]) => ({
      scope,
      label,
      name,
      spent: m.monthlySpendUsd,
      cap: m.monthlyUncapped ? null : m.effectiveLimitUsd,
      pct: m.utilizationPct,
    })),
  ];
  const capped = budgets.filter((b) => b.cap !== null);
  const fullest = capped.length > 0 ? capped.reduce((a, b) => (b.pct > a.pct ? b : a)) : null;

  return (
    <Card
      icon={Gauge}
      title="Budgets checked"
      finding={
        fullest
          ? fullest.pct >= 100
            ? `**${fullest.label}** cap reached.`
            : `Highest utilization: **${fullest.label.toLowerCase()}** (${formatPercentWhole(fullest.pct)}).`
          : 'All scopes uncapped.'
      }
      info="Every request is evaluated against all five budget scopes; the most constrained scope governs enforcement."
      testId="sim-five-scopes"
    >
      <ul className="grid grid-cols-2 gap-x-3 gap-y-5 sm:grid-cols-3 lg:grid-cols-5">
        {budgets.map((b) => (
          <li key={b.scope} className={cn('min-w-0 rounded-xl pt-2 pb-3 text-center sm:px-2 transition-colors', triggered === b.scope && 'bg-bad-soft/50 ring-1 ring-status-blocked-border')}>
            <GaugeChart
              label={`${b.label}: ${b.name}`}
              value={b.cap === null ? 0 : b.pct}
              height={92}
              thickness={9}
              centre={
                <span className="font-mono-tabular text-lead font-semibold">
                  {b.cap === null ? <span className="text-small font-medium text-muted">Uncapped</span> : formatPercentWhole(b.pct)}
                </span>
              }
            />
            <p className="mt-1.5 text-small font-semibold text-ink">{b.label}</p>
            <p className="truncate text-caption text-muted" title={b.name}>
              {b.name}
            </p>
            <p className="mt-0.5 font-mono-tabular text-caption text-mid">
              {formatMoney(b.spent)}
              {b.cap === null ? ' spent' : ` of ${formatMoney(b.cap)}`}
            </p>
            {triggered === b.scope ? (
              <Chip tone="bad" className="mt-1.5">
                Triggering scope
              </Chip>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}
