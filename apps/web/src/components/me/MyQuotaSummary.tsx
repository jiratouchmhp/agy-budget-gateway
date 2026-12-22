import type { BudgetStatus, UserNode } from '@agy/shared';
import type { PortalScopeSummary } from '../../api/client';
import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';
import { formatDateTime, formatPercent, formatUsdSubtitle } from '../../utils/format';
import { BudgetBar } from '../BudgetBar';

export interface MyQuotaSummaryProps {
  user: UserNode;
  team: PortalScopeSummary & { teamId: string; expiresAt?: string | null };
  bu: PortalScopeSummary & { buId: string };
  resetDateLabel: string;
  resetTimeZone: string;
  activeTopupUsd: number;
  topupExpiresAt: string | null;
  locale: PortalLocale;
  copy: PortalCopy;
  fmtMoney: (usd: number | null | undefined, decimals?: number) => string;
}

function localizedStatus(status: BudgetStatus, tp: PortalCopy['portal']): string | null {
  switch (status) {
    case 'blocked':
      return tp.statusStoppedAtCap;
    case 'downgraded':
      return tp.statusCheaperModel;
    case 'alert':
      return tp.statusNearCap;
    default:
      return null;
  }
}

function localizedDate(iso: string, locale: PortalLocale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatDateTime(iso);
  return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

interface LimitCandidate {
  id: 'user_daily' | 'user_monthly' | 'team_monthly' | 'bu_monthly';
  label: string;
  pct: number;
  remainingUsd: number;
  status: BudgetStatus;
}

export function MyQuotaSummary({
  user,
  team,
  bu,
  resetDateLabel,
  resetTimeZone,
  activeTopupUsd,
  topupExpiresAt,
  locale,
  copy,
  fmtMoney,
}: MyQuotaSummaryProps) {
  const tp = copy.portal;

  const userMonthlyUncapped = Boolean(user.monthlyUncapped ?? user.policy?.monthlyUncapped);
  const teamMonthlyUncapped = Boolean(team.monthlyUncapped);
  const buMonthlyUncapped = Boolean(bu.monthlyUncapped);
  const dailyUncapped = user.dailyLimitUsd === null || user.dailyLimitUsd === undefined;

  const candidates: LimitCandidate[] = [];
  if (!dailyUncapped && user.dailyLimitUsd! > 0) {
    const pct = user.dailyUtilizationPct ?? (user.dailySpendUsd / user.dailyLimitUsd!) * 100;
    candidates.push({
      id: 'user_daily',
      label: tp.scopeNameUserDaily,
      pct,
      remainingUsd: Math.max(0, user.dailyLimitUsd! - user.dailySpendUsd),
      status: pct >= 100 ? 'blocked' : pct >= 90 ? 'downgraded' : pct >= 70 ? 'alert' : 'healthy',
    });
  }
  if (!userMonthlyUncapped && user.effectiveLimitUsd > 0) {
    candidates.push({
      id: 'user_monthly',
      label: tp.scopeNameUserMonthly,
      pct: user.utilizationPct,
      remainingUsd: Math.max(0, user.effectiveLimitUsd - user.monthlySpendUsd),
      status: user.status,
    });
  }
  if (!teamMonthlyUncapped && team.effectiveLimitUsd > 0) {
    candidates.push({
      id: 'team_monthly',
      label: `${tp.scopeNameTeamMonthly} (${team.name})`,
      pct: team.utilizationPct,
      remainingUsd: Math.max(0, team.effectiveLimitUsd - team.monthlySpendUsd),
      status: team.status,
    });
  }
  if (!buMonthlyUncapped && bu.effectiveLimitUsd > 0) {
    candidates.push({
      id: 'bu_monthly',
      label: `${tp.scopeNameBuMonthly} (${bu.name})`,
      pct: bu.utilizationPct,
      remainingUsd: Math.max(0, bu.effectiveLimitUsd - bu.monthlySpendUsd),
      status: bu.status,
    });
  }

  candidates.sort((a, b) => b.pct - a.pct);
  const closest = candidates[0] ?? null;

  const formatCap = (usd: number) => fmtMoney(usd, usd >= 100 ? 0 : 2);
  const formatSpend = (usd: number) => fmtMoney(usd, usd >= 100 ? 0 : 2);

  const tiles: Array<{
    id: LimitCandidate['id'];
    label: string;
    sublabel?: string;
    spendUsd: number;
    limitUsd: number | null;
    uncapped: boolean;
    pct: number;
    status: BudgetStatus;
    uncappedLabel: string;
    isPrimaryTotal?: boolean;
  }> = [
    {
      id: 'user_monthly',
      label: tp.thisMonthLabel,
      spendUsd: user.monthlySpendUsd,
      limitUsd: userMonthlyUncapped ? null : user.effectiveLimitUsd,
      uncapped: userMonthlyUncapped,
      pct: user.utilizationPct,
      status: user.status,
      uncappedLabel: copy.common.uncapped,
      isPrimaryTotal: true,
    },
    {
      id: 'user_daily',
      label: tp.todayLabel,
      spendUsd: user.dailySpendUsd,
      limitUsd: dailyUncapped ? null : user.dailyLimitUsd,
      uncapped: dailyUncapped,
      pct: user.dailyUtilizationPct ?? 0,
      status:
        !dailyUncapped && (user.dailyUtilizationPct ?? 0) >= 100
          ? 'blocked'
          : !dailyUncapped && (user.dailyUtilizationPct ?? 0) >= 90
            ? 'downgraded'
            : !dailyUncapped && (user.dailyUtilizationPct ?? 0) >= 70
              ? 'alert'
              : 'healthy',
      uncappedLabel: tp.noDailyCap,
    },
    {
      id: 'team_monthly',
      label: tp.teamCapLabel,
      sublabel: team.name,
      spendUsd: team.monthlySpendUsd,
      limitUsd: teamMonthlyUncapped ? null : team.effectiveLimitUsd,
      uncapped: teamMonthlyUncapped,
      pct: team.utilizationPct,
      status: team.status,
      uncappedLabel: copy.common.uncapped,
    },
    {
      id: 'bu_monthly',
      label: tp.unitCapLabel,
      sublabel: bu.name,
      spendUsd: bu.monthlySpendUsd,
      limitUsd: buMonthlyUncapped ? null : bu.effectiveLimitUsd,
      uncapped: buMonthlyUncapped,
      pct: bu.utilizationPct,
      status: bu.status,
      uncappedLabel: copy.common.uncapped,
    },
  ];

  const closestStatusText = closest ? localizedStatus(closest.status, tp) : null;

  return (
    <section
      aria-label={tp.quotaSectionTitle}
      data-testid="portal-quota-strip"
      className="space-y-4"
    >
      {/* Calm context line: reset date, closest limit, active extra budget, grant expiry */}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-small text-mid">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {closest ? (
            <span data-testid="portal-closest-limit">
              {tp.closestLimitPrefix}{' '}
              <strong className="font-medium text-ink">{closest.label}</strong>{' '}
              <span className="font-mono-tabular">
                ({formatPercent(closest.pct, 0)}
                {closest.remainingUsd > 0
                  ? ` · ${formatSpend(closest.remainingUsd)} ${tp.leftLabel}`
                  : ` · ${tp.overCapLabel}`}
                )
              </span>
              {closestStatusText ? (
                <span
                  className={
                    closest.status === 'blocked'
                      ? 'ml-2 font-medium text-status-blocked'
                      : closest.status === 'downgraded'
                        ? 'ml-2 font-medium text-status-downgraded'
                        : 'ml-2 font-medium text-status-alert'
                  }
                >
                  {closestStatusText}
                </span>
              ) : null}
            </span>
          ) : (
            <span>{tp.closestLimitAllClear}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-small">
          <span data-testid="portal-reset-date" className="font-mono-tabular text-mid">
            {tp.resetsLabel} {resetDateLabel} ({resetTimeZone})
          </span>
          {activeTopupUsd > 0 ? (
            <span
              data-testid="portal-active-topup-badge"
              title={formatUsdSubtitle(activeTopupUsd, 2) ?? undefined}
              className="rounded-full bg-positive-soft px-2.5 py-0.5 font-mono-tabular text-caption font-medium text-positive"
            >
              {tp.tempTopupPrefix} +{fmtMoney(activeTopupUsd, 0)}
              {topupExpiresAt ? ` · ${tp.topupExpiresPrefix} ${localizedDate(topupExpiresAt, locale)}` : ''}
            </span>
          ) : null}
          {team.expiresAt ? (
            <span
              data-testid="portal-grant-expiry"
              className="rounded-full bg-accent-subtle px-2.5 py-0.5 font-mono-tabular text-caption font-medium text-plot"
            >
              {tp.grantEndsLabel} {localizedDate(team.expiresAt, locale)}
            </span>
          ) : null}
        </div>
      </div>

      {/* 4-column hairline stat strip */}
      <div className="grid grid-cols-1 gap-6 border-y border-line py-5 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map((tile) => {
          const remaining =
            tile.limitUsd !== null ? Math.max(0, tile.limitUsd - tile.spendUsd) : null;
          const abnormal = tile.uncapped ? null : localizedStatus(tile.status, tp);
          const isClosest = closest?.id === tile.id && closest.pct >= 50;

          return (
            <div key={tile.id} className="min-w-0 space-y-2">
              <div className="flex min-h-[2.375rem] items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-small font-medium text-mid">{tile.label}</p>
                  {tile.sublabel ? (
                    <p
                      title={tile.sublabel}
                      className="truncate text-caption text-muted"
                    >
                      {tile.sublabel}
                    </p>
                  ) : null}
                </div>
                <span
                  className={
                    abnormal
                      ? tile.status === 'blocked'
                        ? 'shrink-0 text-caption font-medium text-status-blocked'
                        : tile.status === 'downgraded'
                          ? 'shrink-0 text-caption font-medium text-status-downgraded'
                          : 'shrink-0 text-caption font-medium text-status-alert'
                      : 'shrink-0 font-mono-tabular text-caption text-muted'
                  }
                >
                  {abnormal ?? (tile.uncapped ? tile.uncappedLabel : formatPercent(tile.pct, 0))}
                </span>
              </div>

              <p
                title={formatUsdSubtitle(tile.spendUsd, 2) ?? undefined}
                className="font-mono-tabular text-title font-semibold text-ink"
              >
                {formatSpend(tile.spendUsd)}{' '}
                <span className="text-small font-normal text-muted">
                  / {tile.limitUsd !== null ? formatCap(tile.limitUsd) : tile.uncappedLabel}
                </span>
              </p>

              {tile.uncapped ? (
                <div className="h-1.5 w-full rounded-full bg-well" />
              ) : (
                <BudgetBar
                  utilizationPct={tile.pct}
                  status={tile.status}
                  compact
                  ariaLabel={`${tile.label}: ${Math.round(tile.pct)}%`}
                />
              )}

              <p className="font-mono-tabular text-caption text-muted">
                {remaining !== null
                  ? remaining > 0
                    ? `${formatSpend(remaining)} ${tp.leftLabel}`
                    : tp.overCapLabel
                  : tile.uncappedLabel}
                {isClosest && !abnormal ? ` · ${tp.closestLimitPrefix.replace(/:$/, '')}` : ''}
              </p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
