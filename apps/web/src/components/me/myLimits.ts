import {
  computeSafeDailyPace,
  type BudgetStatus,
  type MyLimit,
  type MyLimitState,
  type PersonalAllowanceMeta,
  type PersonalUsageTeamOption,
  type SharedPoolNotice,
} from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy, type PortalLocale } from '../../i18n/portalCopy';

export type ExtendedSharedPoolNotice = SharedPoolNotice & {
  scopeId?: string | null;
  teamId?: string | null;
  teamName?: string | null;
};

export type PortalTeamOption = PersonalUsageTeamOption & {
  status?: BudgetStatus;
};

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

interface CompactPortalTeamEntry {
  teamId: string;
  name?: string;
  teamName?: string;
  status?: BudgetStatus;
  isPrimary?: boolean;
}

/**
 * Returns primary and secondary teams attached to the portal payload, merging compact `me.teams`
 * status entries into `me.availableTeams` so redacted project teams keep their live status.
 */
export function readPortalTeams(me: PortalMeResponse): PortalTeamOption[] {
  const compact = (me as unknown as { teams?: CompactPortalTeamEntry[] }).teams;
  const available = Array.isArray(me.availableTeams) ? (me.availableTeams as PortalTeamOption[]) : [];
  const compactById = new Map<string, CompactPortalTeamEntry>();
  if (Array.isArray(compact)) {
    for (const entry of compact) {
      if (entry?.teamId && !compactById.has(entry.teamId)) {
        compactById.set(entry.teamId, entry);
      }
    }
  }
  const seen = new Set<string>();
  const out: PortalTeamOption[] = [];
  for (const item of available) {
    if (!item?.teamId || seen.has(item.teamId)) continue;
    seen.add(item.teamId);
    const meta = compactById.get(item.teamId);
    out.push({
      ...item,
      teamName: item.teamName || meta?.name || meta?.teamName || item.teamId,
      isPrimary: item.isPrimary ?? Boolean(meta?.isPrimary),
      status: item.status ?? meta?.status,
    });
  }
  for (const meta of compactById.values()) {
    if (!meta?.teamId || seen.has(meta.teamId)) continue;
    seen.add(meta.teamId);
    out.push({
      teamId: meta.teamId,
      teamName: meta.name || meta.teamName || meta.teamId,
      isPrimary: Boolean(meta.isPrimary),
      status: meta.status,
      redacted: true,
    });
  }
  return out;
}

/** Infers whether a team membership entry is currently blocked or downgraded. */
export function inferTeamConstraintState(
  option: PortalTeamOption | null | undefined,
): 'blocked' | 'downgraded' | null {
  if (!option || option.monthlyUncapped) return null;
  if (option.status === 'blocked') return 'blocked';
  if (option.status === 'downgraded') return 'downgraded';
  if (
    typeof option.monthlyLimitUsd === 'number' &&
    Number.isFinite(option.monthlyLimitUsd) &&
    option.monthlyLimitUsd > 0 &&
    typeof option.monthlySpentUsd === 'number' &&
    Number.isFinite(option.monthlySpentUsd) &&
    option.monthlySpentUsd >= option.monthlyLimitUsd
  ) {
    return 'blocked';
  }
  if (typeof option.utilizationPct === 'number' && Number.isFinite(option.utilizationPct)) {
    if (option.utilizationPct >= 100) return 'blocked';
    if (option.utilizationPct >= 90) return 'downgraded';
  }
  return null;
}

/**
 * Non-dollar shared-pool constraint notice. Returns null whenever Team/BU/Org guardrails are healthy
 * so regular developers only see shared-pool status if it actively downgrades or pauses their requests.
 */
export function readSharedPoolNotice(
  me: PortalMeResponse,
  preferredTeamId?: string | null,
): ExtendedSharedPoolNotice | null {
  const serverNotice = (me.sharedPoolNotice ?? null) as ExtendedSharedPoolNotice | null;
  if (me.org?.status === 'blocked' && !(serverNotice?.scope === 'org' && serverNotice?.state === 'blocked')) {
    return { scope: 'org', state: 'blocked' };
  }

  const activeTeamId = preferredTeamId?.trim() || me.selectedTeamId?.trim() || '';
  const teams = readPortalTeams(me);
  const selectedSecondary =
    activeTeamId && activeTeamId !== me.team?.teamId
      ? teams.find((t) => t.teamId === activeTeamId)
      : undefined;
  const secondaryState = inferTeamConstraintState(selectedSecondary);

  if (serverNotice) {
    if (
      secondaryState === 'blocked' &&
      selectedSecondary &&
      !(serverNotice.state === 'blocked' && (serverNotice.scope === 'org' || serverNotice.scope === 'bu')) &&
      (serverNotice.teamId ?? serverNotice.scopeId) !== selectedSecondary.teamId
    ) {
      return {
        scope: 'team',
        state: 'blocked',
        scopeName: selectedSecondary.teamName,
        scopeId: selectedSecondary.teamId,
        teamId: selectedSecondary.teamId,
      };
    }
    return serverNotice;
  }

  const scopes: Array<{ scope: 'org' | 'bu' | 'team'; status?: BudgetStatus }> = [
    { scope: 'org', status: me.org?.status },
    { scope: 'bu', status: me.bu?.status },
    { scope: 'team', status: me.team?.status },
  ];
  const blocked = scopes.find((s) => s.status === 'blocked');
  if (blocked) {
    return { scope: blocked.scope, state: 'blocked' };
  }
  if (secondaryState === 'blocked' && selectedSecondary) {
    return {
      scope: 'team',
      state: 'blocked',
      scopeName: selectedSecondary.teamName,
      scopeId: selectedSecondary.teamId,
      teamId: selectedSecondary.teamId,
    };
  }
  const downgraded = scopes.find((s) => s.status === 'downgraded');
  if (downgraded) {
    return { scope: downgraded.scope, state: 'downgraded' };
  }
  if (secondaryState === 'downgraded' && selectedSecondary) {
    return {
      scope: 'team',
      state: 'downgraded',
      scopeName: selectedSecondary.teamName,
      scopeId: selectedSecondary.teamId,
      teamId: selectedSecondary.teamId,
    };
  }
  return null;
}

/** Formats plain-language shared-pool notice copy in English or Thai without em-dashes. */
export function formatSharedPoolNoticeText(
  notice: ExtendedSharedPoolNotice,
  tp: PortalCopy['portal'],
): string {
  if (notice.scope === 'org' && notice.state === 'blocked') {
    return tp.sharedPoolOrgBlocked.replace(/\s*—\s*/g, '. ');
  }
  const teamLabel = notice.teamName?.trim() || notice.scopeName?.trim() || '';
  if (notice.scope === 'team' && notice.state === 'blocked' && teamLabel) {
    return fill(tp.sharedPoolTeamBlocked, { team: teamLabel }).replace(/\s*—\s*/g, '. ');
  }
  const scopeLabel =
    notice.scope === 'team'
      ? tp.sharedPoolTeamName
      : notice.scope === 'bu'
        ? tp.sharedPoolBuName
        : tp.sharedPoolOrgName;
  const raw =
    notice.state === 'blocked'
      ? fill(tp.sharedPoolBlocked, { scope: scopeLabel })
      : notice.downgradeModelName
        ? fill(tp.sharedPoolDowngradedWithModel, { scope: scopeLabel, model: notice.downgradeModelName })
        : fill(tp.sharedPoolDowngradedGeneric, { scope: scopeLabel });
  return raw.replace(/\s*—\s*/g, '. ');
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
