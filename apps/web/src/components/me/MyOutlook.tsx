import { useEffect, useId, useMemo, useState } from 'react';
import { Briefcase, CalendarClock, CircleSlash, Clock3, Gauge, Hourglass, Plus, TriangleAlert, UserX, type LucideIcon } from 'lucide-react';
import { describeMyLimits, type MyLimitId, type PersonalUsageTeamOption } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { formatRoleLabel, formatUsdSubtitle } from '../../utils/format';
import { Marked, Outlook } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Face } from '../ui/Face';
import type { Tone } from '../ui/tones';
import type { MyFormat } from './format';
import {
  formatSharedPoolNoticeText,
  readPortalTeams,
  readSharedPoolNotice,
  type ExtendedSharedPoolNotice,
  type MyGauge,
} from './myLimits';

/** Below this a month-end forecast says nothing. */
const FORECAST_FROM_USD = 1;

export interface ProjectBudgetState {
  visible: boolean;
  activeTeamId: string;
  activeTeamName: string;
  teams: PersonalUsageTeamOption[];
}

export interface ProjectTeamBudgetSummary {
  text: string;
  utilizationPct: number | null;
  expiresLabel: string | null;
}

/** Resolves whether to display the project budget indicator and which team is active. */
export function resolveProjectBudgetState(me: PortalMeResponse): ProjectBudgetState {
  const teams = Array.isArray(me.availableTeams) ? me.availableTeams : [];
  const selectedName = me.selectedTeamName?.trim() || '';
  const selectedId = me.selectedTeamId?.trim() || '';
  const primaryTeamId = teams.find((t) => t.isPrimary)?.teamId || me.team.teamId;
  const visible = teams.length > 1 || (selectedId.length > 0 && selectedId !== primaryTeamId);
  const activeTeamId =
    selectedId ||
    primaryTeamId ||
    teams[0]?.teamId ||
    me.team.teamId;
  const activeTeamName =
    selectedName ||
    teams.find((t) => t.teamId === activeTeamId)?.teamName ||
    me.team.name;
  return { visible, activeTeamId, activeTeamName, teams };
}

/** Formats one team's monthly budget readout while honoring redaction flags. */
export function formatProjectTeamBudgetSummary(
  option: PersonalUsageTeamOption | null | undefined,
  format: MyFormat,
): ProjectTeamBudgetSummary | null {
  if (!option) return null;
  const isTh = format.locale === 'th';
  const expiresLabel = option.expiresAt
    ? isTh
      ? `สิ้นสุด ${format.time(option.expiresAt)}`
      : `Ends ${format.time(option.expiresAt)}`
    : null;
  const hasPct = typeof option.utilizationPct === 'number' && Number.isFinite(option.utilizationPct);

  if (option.redacted) {
    if (hasPct) {
      return {
        text: isTh
          ? `ใช้แล้ว ${format.percent(option.utilizationPct!)} ในเดือนนี้ (ซ่อนยอดเงิน)`
          : `${format.percent(option.utilizationPct!)} used this month (amounts hidden)`,
        utilizationPct: option.utilizationPct!,
        expiresLabel,
      };
    }
    return {
      text: isTh ? 'ซ่อนยอดงบประมาณสำหรับสิทธิ์ของคุณ' : 'Budget amounts hidden for your role',
      utilizationPct: null,
      expiresLabel,
    };
  }

  const hasSpent = typeof option.monthlySpentUsd === 'number' && Number.isFinite(option.monthlySpentUsd);
  const hasLimit =
    typeof option.monthlyLimitUsd === 'number' &&
    Number.isFinite(option.monthlyLimitUsd) &&
    option.monthlyLimitUsd > 0;

  if (option.monthlyUncapped) {
    const text = hasSpent
      ? isTh
        ? `ใช้ไป ${format.money(option.monthlySpentUsd!)} เดือนนี้ · ไม่จำกัดรายเดือน`
        : `${format.money(option.monthlySpentUsd!)} spent this month · No monthly cap`
      : isTh
        ? 'ไม่จำกัดรายเดือน'
        : 'No monthly cap';
    return { text, utilizationPct: null, expiresLabel };
  }

  if (hasLimit) {
    const spent = hasSpent ? Math.max(0, option.monthlySpentUsd!) : 0;
    const pct = hasPct ? Math.max(0, option.utilizationPct!) : (100 * spent) / option.monthlyLimitUsd!;
    const text = isTh
      ? `ใช้ไป ${format.money(spent)} จาก ${format.money(option.monthlyLimitUsd!)} เดือนนี้ (${format.percent(pct)})`
      : `${format.money(spent)} of ${format.money(option.monthlyLimitUsd!)} this month (${format.percent(pct)})`;
    return { text, utilizationPct: pct, expiresLabel };
  }

  return expiresLabel ? { text: expiresLabel, utilizationPct: null, expiresLabel: null } : null;
}

function projectBarFillClass(pct: number): string {
  if (pct >= 100) return 'bg-bad-fill';
  if (pct >= 90) return 'bg-hot-fill';
  if (pct >= 70) return 'bg-warn-fill';
  return 'bg-plot-fill';
}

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
  sharedPoolNotice?: ExtendedSharedPoolNotice | null;
  reset: { dateLabel: string; timeZone: string };
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { user, team, bu, coaching } = me;
  const notice: ExtendedSharedPoolNotice | null =
    sharedPoolNotice !== undefined ? sharedPoolNotice : readSharedPoolNotice(me);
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
  } else if (notice?.state === 'blocked') {
    if (notice.scope === 'org') {
      view = {
        icon: CircleSlash,
        tone: 'bad',
        title: tp.outlookStoppedOrgTitle,
        detail: fill(tp.outlookStoppedOrgDetail, { date: reset.dateLabel }),
      };
    } else if (notice.scope === 'bu') {
      view = {
        icon: CircleSlash,
        tone: 'bad',
        title: tp.outlookStoppedBuTitle,
        detail: fill(tp.outlookStoppedPoolDetail, { date: reset.dateLabel }),
      };
    } else {
      const noticeTeamId = (notice.teamId ?? notice.scopeId ?? '').trim();
      const matchedTeam = noticeTeamId ? readPortalTeams(me).find((t) => t.teamId === noticeTeamId) : undefined;
      const blockedTeamName =
        notice.teamName?.trim() || notice.scopeName?.trim() || matchedTeam?.teamName || team.name;
      view = {
        icon: CircleSlash,
        tone: 'bad',
        title: fill(tp.outlookStoppedTeamTitle, { team: blockedTeamName }),
        detail: fill(tp.outlookStoppedPoolDetail, { date: reset.dateLabel }),
      };
    }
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

  const projectBudget = useMemo(() => resolveProjectBudgetState(me), [me]);
  const [inspectedTeamId, setInspectedTeamId] = useState(projectBudget.activeTeamId);
  const teamSelectId = useId();
  useEffect(() => {
    setInspectedTeamId(projectBudget.activeTeamId);
  }, [projectBudget.activeTeamId, user.userId]);
  const inspectedTeam =
    projectBudget.teams.find((t) => t.teamId === inspectedTeamId) ??
    projectBudget.teams.find((t) => t.teamId === projectBudget.activeTeamId) ??
    projectBudget.teams[0] ??
    null;
  const inspectedSummary = useMemo(
    () => formatProjectTeamBudgetSummary(inspectedTeam, format),
    [inspectedTeam, format],
  );
  const hintTeamId = inspectedTeam?.teamId || projectBudget.activeTeamId;
  const isTh = format.locale === 'th';
  const primarySuffix = isTh ? ' (ทีมหลัก)' : ' (Primary)';
  const inspectingOther = Boolean(inspectedTeam && inspectedTeam.teamId !== projectBudget.activeTeamId);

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
          <span className="min-w-0">{formatSharedPoolNoticeText(notice, tp)}</span>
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

      {projectBudget.visible ? (
        <div
          data-testid="portal-project-budget-row"
          className="anim-fade flex flex-col gap-2 rounded-xl border border-line bg-paper/70 px-3.5 py-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Chip tone="blue" icon={Briefcase}>
                <span data-testid="portal-project-budget-pill">
                  {isTh ? 'งบโปรเจกต์' : 'Project budget'}: {projectBudget.activeTeamName}
                </span>
              </Chip>
              {inspectedSummary ? (
                <span
                  data-testid="portal-project-budget-summary"
                  className="inline-flex min-w-0 flex-wrap items-center gap-2 text-caption text-mid"
                >
                  {inspectingOther && inspectedTeam ? (
                    <span className="font-medium text-ink">{inspectedTeam.teamName}:</span>
                  ) : null}
                  <span>{inspectedSummary.text}</span>
                  {inspectedSummary.utilizationPct !== null ? (
                    <span
                      aria-hidden="true"
                      className="inline-block h-1.5 w-20 overflow-hidden rounded-full bg-well"
                    >
                      <span
                        className={cn(
                          'block h-full rounded-full transition-[width] duration-300',
                          projectBarFillClass(inspectedSummary.utilizationPct),
                        )}
                        style={{
                          width: `${Math.min(100, Math.max(0, inspectedSummary.utilizationPct))}%`,
                        }}
                      />
                    </span>
                  ) : null}
                  {inspectedSummary.expiresLabel ? (
                    <span className="text-muted">· {inspectedSummary.expiresLabel}</span>
                  ) : null}
                </span>
              ) : null}
            </div>

            {projectBudget.teams.length > 1 ? (
              <div className="flex items-center gap-2">
                <label htmlFor={teamSelectId} className="shrink-0 text-caption text-muted">
                  {isTh ? 'ดูงบทีม' : 'Inspect team'}
                </label>
                <select
                  id={teamSelectId}
                  data-testid="portal-project-budget-select"
                  value={inspectedTeam?.teamId ?? projectBudget.activeTeamId}
                  onChange={(e) => setInspectedTeamId(e.target.value)}
                  className="ledger-input w-auto min-w-[160px] py-1 text-caption"
                >
                  {projectBudget.teams.map((opt) => (
                    <option key={opt.teamId} value={opt.teamId}>
                      {opt.teamName}
                      {opt.isPrimary ? primarySuffix : ''}
                      {opt.buName ? ` · ${opt.buName}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>

          <p data-testid="portal-project-budget-hint" className="text-caption text-muted">
            {isTh ? (
              <>
                ตั้งค่า <span className="font-code text-ink">team: {hintTeamId}</span> ใน{' '}
                <span className="font-code text-ink">.agy-project</span>{' '}
                เพื่อตัดค่าใช้จ่ายของโฟลเดอร์นี้เข้าสู่งบโปรเจกต์
              </>
            ) : (
              <>
                Set <span className="font-code text-ink">team: {hintTeamId}</span> in{' '}
                <span className="font-code text-ink">.agy-project</span> to charge a folder to a
                project budget.
              </>
            )}
          </p>
        </div>
      ) : null}
    </div>
  );
}
