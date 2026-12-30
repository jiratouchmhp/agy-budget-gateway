import { CalendarClock, CircleSlash, Clock3, Gauge, Hourglass, Plus, TriangleAlert, UserX, type LucideIcon } from 'lucide-react';
import { describeMyLimits, type MyLimitId, type SharedPoolNotice } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { formatRoleLabel, formatUsdSubtitle } from '../../utils/format';
import { Marked, Outlook } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Face } from '../ui/Face';
import type { Tone } from '../ui/tones';
import type { MyFormat } from './format';
import { readSharedPoolNotice, type MyGauge } from './myLimits';

/** Below this a month-end forecast says nothing. */
const FORECAST_FROM_USD = 1;

export function limitName(id: MyLimitId, tp: PortalCopy['portal']): string {
  return { day: tp.scopeNameUserDaily, month: tp.scopeNameUserMonthly, team: tp.scopeNameTeamMonthly, unit: tp.scopeNameBuMonthly }[id];
}

/** Resolves the real month-to-date request count across all models, preferring the server total. */
export function resolvePersonalMonthRequests(me: PortalMeResponse): number {
  if (typeof me.personalReqsMtd === 'number' && Number.isFinite(me.personalReqsMtd)) {
    return Math.max(0, Math.round(me.personalReqsMtd));
  }
  const topModelRequests = (me.coaching?.topModels ?? []).reduce(
    (sum, m) => sum + (Number.isFinite(m.requests) ? Math.max(0, m.requests) : 0),
    0,
  );
  const isMtdSeries = !me.periodRange || me.periodRange === 'mtd';
  if (isMtdSeries && Array.isArray(me.cacheHitSeries) && me.cacheHitSeries.length > 0) {
    const seriesRequests = me.cacheHitSeries.reduce(
      (sum, pt) => sum + (Number.isFinite(pt.requests) ? Math.max(0, pt.requests) : 0),
      0,
    );
    if (seriesRequests >= topModelRequests) {
      return Math.round(seriesRequests);
    }
  }
  return Math.round(topModelRequests);
}

function sharedPoolBannerText(notice: SharedPoolNotice, tp: PortalCopy['portal']): string {
  const scopeLabel =
    notice.scope === 'team'
      ? tp.sharedPoolTeamName
      : notice.scope === 'bu'
        ? tp.sharedPoolBuName
        : tp.sharedPoolOrgName;
  if (notice.state === 'blocked') {
    return fill(tp.sharedPoolBlocked, { scope: scopeLabel });
  }
  if (notice.downgradeModelName) {
    return fill(tp.sharedPoolDowngradedWithModel, { scope: scopeLabel, model: notice.downgradeModelName });
  }
  return fill(tp.sharedPoolDowngradedGeneric, { scope: scopeLabel });
}

/** Personal allowance headline, reset chips, and optional non-dollar shared-pool notice when constrained. */
export function MyOutlook({
  me,
  limits,
  sharedPoolNotice,
  reset,
  copy,
  format,
}: {
  me: PortalMeResponse;
  limits: readonly MyGauge[];
  sharedPoolNotice?: SharedPoolNotice | null;
  reset: { dateLabel: string; timeZone: string };
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { user, team, bu, coaching } = me;
  const notice = sharedPoolNotice !== undefined ? sharedPoolNotice : readSharedPoolNotice(me);
  const day = limits.find((l) => l.id === 'day');
  const month = limits.find((l) => l.id === 'month');
  const hasDailyCap = day?.capUsd != null;
  const hasMonthlyCap = month?.capUsd != null;
  const dailyOnly = !hasMonthlyCap && hasDailyCap;
  const activeLimits = dailyOnly && day ? [day] : limits;
  const found = describeMyLimits(activeLimits);
  const fullest = found?.fullest;

  const requests = (coaching?.dailyBurn14d ?? []).reduce((sum, d) => sum + d.requests, 0);
  const monthEnd = coaching?.projectedEomUsd ?? 0;
  const countText = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? tp.dayTooltipRequest : tp.dayTooltipRequests}`;
  const monthRequests = resolvePersonalMonthRequests(me);
  const pace: string[] = [];
  if (!hasMonthlyCap) {
    if (hasDailyCap) pace.push(fill(tp.resetsDailyNote, { tz: reset.timeZone }) + '.');
    if (monthRequests > 0) pace.push(fill(tp.outlookFewRequests, { n: countText(monthRequests) }));
    else if (requests === 0 || me.personalReqsMtd === 0) pace.push(tp.outlookNoRequests);
  } else {
    if (user.monthlySpendUsd >= FORECAST_FROM_USD && monthEnd > 0) {
      pace.push(
        month?.capUsd == null
          ? fill(tp.outlookPaceNoCap, { end: format.money(monthEnd) })
          : fill(tp.outlookPace, { end: format.money(monthEnd), cap: format.money(month.capUsd) }),
      );
    } else if (monthRequests > 0) pace.push(fill(tp.outlookFewRequests, { n: countText(monthRequests) }));
    else if (requests === 0 || me.personalReqsMtd === 0) pace.push(tp.outlookNoRequests);
    if (coaching?.projectedCrossingDate) {
      const lead = coaching.projectedCrossingKind === 'hard_stop' ? tp.reachesCapAround : tp.cheaperModelsAround;
      pace.push(`${lead} **${format.day(coaching.projectedCrossingDate)}**${format.locale === 'th' ? '' : '.'}`);
    }
  }

  let view: { icon: LucideIcon; tone: Tone; title: string; detail: string };
  const name = fullest ? limitName(fullest.id, tp) : '';
  if (user.userStatus !== 'active') {
    view = { icon: UserX, tone: 'bad', title: tp.outlookInactiveTitle, detail: tp.outlookInactiveDetail };
  } else if (fullest?.state === 'stopped') {
    const date = fullest.id === 'day' ? tp.untilTomorrow : reset.dateLabel;
    view = { icon: CircleSlash, tone: 'bad', title: fill(tp.outlookStoppedTitle, { limit: name }), detail: fill(tp.outlookStoppedDetail, { date }) };
  } else if (fullest?.state === 'cheaper') {
    const used = fill(tp.outlookCheaperDetail, { pct: format.percent(fullest.usedPct), limit: name });
    view = { icon: TriangleAlert, tone: 'hot', title: tp.outlookCheaperTitle, detail: [used, ...pace].join(' ') };
  } else if (fullest?.state === 'near') {
    const left = format.money(Math.max(0, (fullest.capUsd ?? 0) - fullest.usedUsd));
    view = { icon: TriangleAlert, tone: 'warn', title: fill(tp.outlookNearTitle, { limit: name }), detail: [fill(tp.outlookNearDetail, { left }), ...pace].join(' ') };
  } else if (found) {
    const text = found.tightest.id === 'day' || dailyOnly ? tp.outlookTodayTitle : tp.outlookMonthTitle;
    view = { icon: Gauge, tone: 'blue', title: fill(text, { left: format.money(found.leftUsd) }), detail: pace.join(' ') };
  } else {
    view = { icon: Gauge, tone: 'blue', title: fill(tp.outlookNoCapTitle, { used: format.money(user.monthlySpendUsd) }), detail: pace.join(' ') };
  }

  const extraUsd = user.activeTopupUsd ?? 0;
  const extraEnds = user.topupExpiresAt ?? user.policy?.tempTopupExpiresAt ?? user.policy?.activeTopupGrants?.[0]?.expiresAt ?? null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-[420px]">
          <Outlook testId="portal-outlook" icon={view.icon} tone={view.tone} title={view.title} detail={<Marked text={view.detail} />} />
        </div>
        <div data-testid="portal-identity" aria-label={tp.identityAria} role="group" className="flex max-w-full min-w-0 items-center gap-2.5">
          <Face name={user.displayName || user.email} size={34} />
          <div className="min-w-0">
            <p className="truncate text-small text-mid">
              <span className="font-semibold text-ink">{user.displayName || user.email}</span>
              {' · '}
              {tp.roles[user.role as keyof typeof tp.roles] ?? formatRoleLabel(user.role)}
            </p>
            <p className="truncate text-caption text-muted" title={`${user.email} · ${team.name} (${bu.name})`}>
              {user.email} · {team.name} ({bu.name})
            </p>
          </div>
        </div>
      </div>

      {notice ? (
        <div
          role="status"
          data-testid="portal-shared-pool-notice"
          data-state={notice.state}
          className={cn(
            'anim-fade flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-small font-medium',
            notice.state === 'blocked'
              ? 'border-status-blocked-border bg-bad-soft text-bad'
              : 'border-status-alert-border bg-warn-soft text-warn',
          )}
        >
          {notice.state === 'blocked' ? (
            <CircleSlash className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <TriangleAlert className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          )}
          <span className="min-w-0">{sharedPoolBannerText(notice, tp)}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {fullest && fullest.state !== 'ok' ? (
          <Chip icon={Hourglass}>
            <span data-testid="portal-closest-limit" className="truncate">
              {tp.closestLimitPrefix} {name}, {format.percent(fullest.usedPct)}
            </span>
          </Chip>
        ) : null}
        <Chip icon={dailyOnly ? Clock3 : CalendarClock}>
          <span data-testid="portal-reset-date">
            {dailyOnly
              ? fill(tp.resetsDailyNote, { tz: reset.timeZone })
              : `${tp.resetsLabel} ${reset.dateLabel} (${reset.timeZone})`}
          </span>
        </Chip>
        {extraUsd > 0 ? (
          <Chip tone="good" icon={Plus} title={formatUsdSubtitle(extraUsd, 2) ?? undefined}>
            <span data-testid="portal-active-topup-badge">
              {tp.tempTopupPrefix} {format.money(extraUsd)}
              {extraEnds ? ` ${tp.topupExpiresPrefix} ${format.time(extraEnds)}` : ''}
            </span>
          </Chip>
        ) : null}
        {team.expiresAt ? (
          <Chip tone="blue" icon={Clock3}>
            <span data-testid="portal-grant-expiry">
              {tp.grantEndsLabel} {format.time(team.expiresAt)}
            </span>
          </Chip>
        ) : null}
      </div>
    </div>
  );
}
