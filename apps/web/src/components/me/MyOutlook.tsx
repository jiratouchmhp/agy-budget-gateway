import { CalendarClock, CircleSlash, Clock3, Gauge, Hourglass, Plus, TriangleAlert, UserX, type LucideIcon } from 'lucide-react';
import { describeMyLimits, type MyLimitId } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { formatRoleLabel, formatUsdSubtitle } from '../../utils/format';
import { Marked, Outlook } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Face } from '../ui/Face';
import type { Tone } from '../ui/tones';
import type { MyFormat } from './format';
import type { MyGauge } from './myLimits';

/** Below this a month-end forecast says nothing. */
const FORECAST_FROM_USD = 1;

export function limitName(id: MyLimitId, tp: PortalCopy['portal']): string {
  return { day: tp.scopeNameUserDaily, month: tp.scopeNameUserMonthly, team: tp.scopeNameTeamMonthly, unit: tp.scopeNameBuMonthly }[id];
}

/** How much is left, or what is in the way, in one line. Below it: when things reset and what ends soon. */
export function MyOutlook({
  me,
  limits,
  reset,
  copy,
  format,
}: {
  me: PortalMeResponse;
  limits: readonly MyGauge[];
  reset: { dateLabel: string; timeZone: string };
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { user, team, bu, coaching } = me;
  const found = describeMyLimits(limits);
  const fullest = found?.fullest;
  const month = limits.find((l) => l.id === 'month');

  const requests = (coaching?.dailyBurn14d ?? []).reduce((sum, d) => sum + d.requests, 0);
  const monthEnd = coaching?.projectedEomUsd ?? 0;
  const countText = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? tp.dayTooltipRequest : tp.dayTooltipRequests}`;
  const monthRequests = (coaching?.topModels ?? []).reduce((sum, m) => sum + m.requests, 0);
  const pace: string[] = [];
  if (user.monthlySpendUsd >= FORECAST_FROM_USD && monthEnd > 0) {
    pace.push(
      month?.capUsd == null
        ? fill(tp.outlookPaceNoCap, { end: format.money(monthEnd) })
        : fill(tp.outlookPace, { end: format.money(monthEnd), cap: format.money(month.capUsd) }),
    );
  } else if (monthRequests > 0) pace.push(fill(tp.outlookFewRequests, { n: countText(monthRequests) }));
  else if (requests === 0) pace.push(tp.outlookNoRequests);
  if (coaching?.projectedCrossingDate) {
    const lead = coaching.projectedCrossingKind === 'hard_stop' ? tp.reachesCapAround : tp.cheaperModelsAround;
    pace.push(`${lead} **${format.day(coaching.projectedCrossingDate)}**${format.locale === 'th' ? '' : '.'}`);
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
    const text = found.tightest.id === 'day' ? tp.outlookTodayTitle : tp.outlookMonthTitle;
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
      <div className="flex flex-wrap gap-2">
        {fullest && fullest.state !== 'ok' ? (
          <Chip icon={Hourglass}>
            <span data-testid="portal-closest-limit" className="truncate">
              {tp.closestLimitPrefix} {name}, {format.percent(fullest.usedPct)}
            </span>
          </Chip>
        ) : null}
        <Chip icon={CalendarClock}>
          <span data-testid="portal-reset-date">
            {tp.resetsLabel} {reset.dateLabel} ({reset.timeZone})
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
