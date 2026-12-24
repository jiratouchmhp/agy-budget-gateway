import type { BudgetStatus, MyLimit, MyLimitState } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';

export interface MyGauge extends MyLimit {
  /** The team or unit the cap belongs to. */
  owner?: string;
  /** From this share of the cap on, cheaper models answer. */
  cheaperPct: number;
}

const STATE: Record<BudgetStatus, MyLimitState> = { healthy: 'ok', alert: 'near', downgraded: 'cheaper', blocked: 'stopped' };

/** The four limits a request passes: today, this month, the team and the unit. */
export function readMyLimits({ user, team, bu }: PortalMeResponse): MyGauge[] {
  const cheaper = user.policy?.downgradePct ?? 90;
  const dayPct = user.dailyUtilizationPct ?? 0;
  const day = user.dailyLimitUsd ?? null;
  const shared = (id: 'team' | 'unit', scope: PortalMeResponse['team'] | PortalMeResponse['bu']): MyGauge => ({
    id,
    owner: scope.name,
    usedUsd: scope.monthlySpendUsd,
    capUsd: scope.monthlyUncapped ? null : scope.effectiveLimitUsd,
    usedPct: scope.utilizationPct,
    state: STATE[scope.status] ?? 'ok',
    cheaperPct: scope.downgradePct ?? 90,
  });
  return [
    {
      id: 'day',
      usedUsd: user.dailySpendUsd,
      capUsd: day,
      usedPct: dayPct,
      state:
        day === null
          ? 'ok'
          : dayPct >= (user.policy?.hardStopPct ?? 100)
            ? 'stopped'
            : dayPct >= cheaper
              ? 'cheaper'
              : dayPct >= (user.policy?.alertPct1 ?? 70)
                ? 'near'
                : 'ok',
      cheaperPct: cheaper,
    },
    {
      id: 'month',
      usedUsd: user.monthlySpendUsd,
      capUsd: (user.monthlyUncapped ?? user.policy?.monthlyUncapped) ? null : user.effectiveLimitUsd,
      usedPct: user.utilizationPct,
      state: STATE[user.status] ?? 'ok',
      cheaperPct: cheaper,
    },
    shared('team', team),
    shared('unit', bu),
  ];
}
