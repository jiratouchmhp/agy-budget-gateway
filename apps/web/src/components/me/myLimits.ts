import {
  computeSafeDailyPace,
  type BudgetStatus,
  type MyLimit,
  type MyLimitState,
  type PersonalAllowanceMeta,
  type SharedPoolNotice,
} from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import type { PortalLocale } from '../../i18n/portalCopy';

export interface MyGauge extends MyLimit {
  /** Only personal limits are shown on My usage. */
  id: 'day' | 'month';
  /** From this share of the cap on, cheaper models answer. */
  cheaperPct: number;
}

const STATE: Record<BudgetStatus, MyLimitState> = { healthy: 'ok', alert: 'near', downgraded: 'cheaper', blocked: 'stopped' };

/** Personal limits only: today (primary daily allowance) and optional monthly ceiling (null when monthlyUncapped). */
export function readMyLimits({ user }: PortalMeResponse): MyGauge[] {
  const cheaper = user.policy?.downgradePct ?? 90;
  const hardStop = user.policy?.hardStopPct ?? 100;
  const alertPct = user.policy?.alertPct1 ?? 70;
  const day = user.dailyLimitUsd ?? null;
  const dayPct =
    day === null
      ? 0
      : day <= 0
        ? 100
        : Math.max(user.dailyUtilizationPct ?? 0, (100 * user.dailySpendUsd) / day);
  const monthlyUncapped = Boolean(user.monthlyUncapped ?? user.policy?.monthlyUncapped) || user.effectiveLimitUsd <= 0;

  return [
    {
      id: 'day',
      usedUsd: user.dailySpendUsd,
      capUsd: day,
      usedPct: dayPct,
      state:
        day === null
          ? 'ok'
          : day <= 0 || dayPct >= hardStop
            ? 'stopped'
            : dayPct >= cheaper
              ? 'cheaper'
              : dayPct >= alertPct
                ? 'near'
                : 'ok',
      cheaperPct: cheaper,
    },
    {
      id: 'month',
      usedUsd: user.monthlySpendUsd,
      capUsd: monthlyUncapped ? null : user.effectiveLimitUsd,
      usedPct: monthlyUncapped ? 0 : user.utilizationPct,
      state: monthlyUncapped ? 'ok' : (STATE[user.status] ?? 'ok'),
      cheaperPct: cheaper,
    },
  ];
}

/** Computes a crisp countdown string until the next midnight reset in `timeZone` (e.g. `13h 36m`). */
export function formatMidnightCountdown(
  timeZone: string,
  locale: PortalLocale,
  now: Date = new Date(),
): string | null {
  try {
    const safeTz = (timeZone && timeZone.trim()) || 'UTC';
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: safeTz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    const elapsedMins = (hour % 24) * 60 + minute;
    const leftMins = Math.max(1, 24 * 60 - elapsedMins);
    const h = Math.floor(leftMins / 60);
    const m = leftMins % 60;
    if (locale === 'th') {
      if (h > 0 && m > 0) return `${h} ชม. ${m} นาที`;
      if (h > 0) return `${h} ชม.`;
      return `${m} นาที`;
    }
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
  } catch {
    return null;
  }
}

/**
 * Non-dollar shared-pool constraint notice. Returns null whenever Team/BU/Org guardrails are healthy
 * so regular developers only see shared-pool status if it actively downgrades or pauses their requests.
 */
export function readSharedPoolNotice(me: PortalMeResponse): SharedPoolNotice | null {
  if (me.sharedPoolNotice) {
    return me.sharedPoolNotice;
  }
  const scopes: Array<{ scope: 'team' | 'bu' | 'org'; status?: BudgetStatus }> = [
    { scope: 'team', status: me.team?.status },
    { scope: 'bu', status: me.bu?.status },
    { scope: 'org', status: me.org?.status },
  ];
  const blocked = scopes.find((s) => s.status === 'blocked');
  if (blocked) {
    return { scope: blocked.scope, state: 'blocked' };
  }
  const downgraded = scopes.find((s) => s.status === 'downgraded');
  if (downgraded) {
    return { scope: downgraded.scope, state: 'downgraded' };
  }
  return null;
}

/** Resolves personal allowance inheritance source and safe daily pace, with client-side fallback. */
export function resolvePersonalAllowanceMeta(
  me: PortalMeResponse,
  timeZone: string,
  billingCycleStartDay = 1,
): PersonalAllowanceMeta {
  if (me.allowanceMeta) {
    return me.allowanceMeta;
  }
  const monthlyUncapped = Boolean(me.user.monthlyUncapped ?? me.user.policy?.monthlyUncapped);
  const pace = computeSafeDailyPace({
    monthlySpendUsd: me.user.monthlySpendUsd,
    monthlyLimitUsd: monthlyUncapped ? null : me.user.effectiveLimitUsd,
    monthlyUncapped,
    timeZone,
    billingCycleStartDay,
  });
  const isCustom = me.user.policy?.allowanceSource === 'custom';
  return {
    source: isCustom ? 'custom' : 'org',
    sourceScopeName: isCustom ? 'Custom' : me.org?.name || 'Company default',
    safeDailyPaceUsd: pace.safeDailyPaceUsd,
    daysRemainingInPeriod: pace.daysRemainingInPeriod,
  };
}
