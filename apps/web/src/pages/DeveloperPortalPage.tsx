import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, HandCoins, Info, LaptopMinimal } from 'lucide-react';
import { AdminPreviewPicker } from '../components/me/AdminPreviewPicker';
import { BudgetRequestsCard } from '../components/me/BudgetRequestsCard';
import { EnrollCard } from '../components/me/EnrollCard';
import { makeMyFormat } from '../components/me/format';
import { MyEfficiencyCard } from '../components/me/MyEfficiencyCard';
import { MyGauges } from '../components/me/MyGauges';
import { readMyLimits, readSharedPoolNotice, resolvePersonalAllowanceMeta } from '../components/me/myLimits';
import { MyOutlook } from '../components/me/MyOutlook';
import { MyRunningTotalCard } from '../components/me/MyRunningTotalCard';
import { MyDaysCard, MyModelsCard, MyTokensCard } from '../components/me/MySpendCards';
import { MyTipsCard } from '../components/me/MyTipsCard';
import {
  getPortalRangeOptions,
  portalPeriodToRouteParams,
  recentPortalMonths,
  resolvePortalPeriod,
} from '../components/me/portalPeriod';
import { RecentRequestsCard, modelNames } from '../components/me/RecentRequestsCard';
import {
  isOrgBudgetExhausted,
  limitingBudget,
  myTopUpTarget,
  topUpFromAddress,
  type DailyAwareTopUpDrawerTarget,
} from '../components/me/topUpTargets';
import { usePortalData } from '../components/me/usePortalData';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer } from '../components/TopUpDrawer';
import { Grid } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PeriodPicker } from '../components/ui/PeriodPicker';
import { UiWords } from '../components/ui/words';
import { PortalLocaleToggle, fill, formatNextMonthlyResetDate, usePortalLocale } from '../i18n/portalCopy';
import { Link, useRoute } from '../router';
import { useSession } from '../session';
import {
  parseConnectLaunchIntent,
  stripTransientConnectSearch,
  type ConnectLaunchIntent,
} from './ConnectToolsPage';

export { parseConnectLaunchIntent, stripTransientConnectSearch, type ConnectLaunchIntent };

const DAY_MS = 86_400_000;

/** Counts elapsed days (inclusive of today) in the current billing month for `timeZone`. */
export function computeElapsedDaysInBillingMonth(
  timeZone: string,
  billingCycleStartDay = 1,
  now: Date = new Date(),
): number {
  const startDay = Number.isFinite(billingCycleStartDay)
    ? Math.min(28, Math.max(1, Math.floor(billingCycleStartDay)))
    : 1;
  const safeTz = (timeZone && timeZone.trim()) || 'UTC';
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth() + 1;
  let day = now.getUTCDate();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)) {
      year = y;
      month = m;
      day = d;
    }
  } catch {
    // Fall back to UTC date parts when timeZone is unrecognized.
  }
  const todayUtcMs = Date.UTC(year, month - 1, day);
  const cycleStartUtcMs =
    day >= startDay ? Date.UTC(year, month - 1, startDay) : Date.UTC(year, month - 2, startDay);
  return Math.max(1, Math.round((todayUtcMs - cycleStartUtcMs) / DAY_MS) + 1);
}

/** Computes the month-to-date daily average from spend divided by elapsed days in the billing month. */
export function computeMonthDailyAvgUsd(params: {
  monthlySpendUsd: number;
  elapsedDays: number;
  hasUsage?: boolean;
}): number | null {
  const spend = Number.isFinite(params.monthlySpendUsd) ? Math.max(0, params.monthlySpendUsd) : 0;
  const days = Number.isFinite(params.elapsedDays) ? Math.max(1, Math.floor(params.elapsedDays)) : 1;
  if (spend <= 0 && !params.hasUsage) return null;
  return spend / days;
}

/** My usage: pure personal spend, budgets, models, tokens, efficiency, and recent requests. In English and Thai. */
export function DeveloperPortalPage() {
  const { route, navigate, setParams } = useRoute();
  const {
    capabilities,
    role,
    userId: sessionUserId,
    buId: sessionBuId,
    teamId: sessionTeamId,
    email: sessionEmail,
    tree,
    refresh,
  } = useSession();
  const { pushToast } = useToast();
  const { locale, setLocale, copy } = usePortalLocale();
  const tp = copy.portal;

  const period = useMemo(
    () => resolvePortalPeriod({ range: route.params.range, month: route.params.month }, locale),
    [route.params.range, route.params.month, locale],
  );
  const rangeOptions = useMemo(() => getPortalRangeOptions(locale), [locale]);
  const pastMonths = useMemo(() => recentPortalMonths(6), []);

  const routeParamsRecord = route.params as Record<string, string | undefined>;
  const connectParam = routeParamsRecord.connect;
  const editorParam = routeParamsRecord.editor;
  const fromParam = routeParamsRecord.from;

  const redirectIntent = useMemo(
    () =>
      parseConnectLaunchIntent(
        typeof window !== 'undefined' ? window.location.search : '',
        { connect: connectParam, editor: editorParam, from: fromParam },
      ),
    [connectParam, editorParam, fromParam],
  );

  // Backward-compatible redirect: legacy `/me?connect=...` deep links open `/connect` cleanly.
  useEffect(() => {
    if (!redirectIntent) return;
    const qs = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const rawConnect = (connectParam ?? qs?.get('connect') ?? '').trim();
    const rawEditor = (editorParam ?? qs?.get('editor') ?? '').trim();
    const rawFrom = (fromParam ?? qs?.get('from') ?? '').trim();
    const channelParam =
      rawConnect ||
      (redirectIntent.channel === 'desktop_installer'
        ? 'desktop'
        : redirectIntent.channel === 'browser_workspace'
          ? 'browser'
          : redirectIntent.channel === 'pipe_to_shell'
            ? 'shell'
            : 'ide');

    navigate(
      {
        page: 'connect',
        params: {
          connect: channelParam,
          ...(rawEditor ? { editor: rawEditor } : {}),
          ...(rawFrom ? { from: rawFrom } : {}),
        },
      },
      { replace: true },
    );
  }, [redirectIntent, connectParam, editorParam, fromParam, navigate]);

  const data = usePortalData(period);
  const { portalMe: me, usage, load } = data;
  const [topUp, setTopUp] = useState<DailyAwareTopUpDrawerTarget | null>(null);

  const timeZone = usage?.timezone || me?.user.policy?.resetTimezone || 'UTC';
  const format = useMemo(() => makeMyFormat(locale, timeZone), [locale, timeZone]);
  const words = useMemo(
    () => ({
      ...copy.ui,
      about: (title: string) => fill(copy.ui.about, { title }),
      notLoaded: (what: string) => fill(copy.ui.notLoaded, { what }),
      tryAgain: copy.common.tryAgain,
      close: copy.common.close,
      money: format.money,
      percent: format.percent,
    }),
    [copy, format],
  );

  const canRequestTopUp = role !== 'finops_viewer' && role !== 'security_auditor';
  const isOrgAdmin = role === 'org_admin';

  // Links from the command line, the editor extension and "over budget" answers open the request form.
  const { action, scope, scopeType, scopeId, teamId } = route.params;
  const searchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const rawTeamId = teamId ?? searchParams?.get('teamId') ?? undefined;
  const rawScopeType = scopeType ?? searchParams?.get('scopeType') ?? undefined;
  const rawScopeId = scopeId ?? rawTeamId ?? searchParams?.get('scopeId') ?? undefined;
  const scopeLower = scope?.toLowerCase();
  const preferredTeamId =
    rawScopeType?.toLowerCase() === 'team' ||
    Boolean(rawTeamId && (!rawScopeType || rawScopeType.toLowerCase() === 'team')) ||
    (!rawScopeType && rawScopeId && (scopeLower === 'team' || scopeLower === 'team_monthly'))
      ? rawScopeId
      : undefined;
  const orgExhausted = me ? isOrgBudgetExhausted(me) : false;

  useEffect(() => {
    if (!me) return;
    const asked = topUpFromAddress(
      { action, scope, scopeType: rawScopeType, scopeId: rawScopeId },
      window.location.hash,
    );
    if (!asked) return;
    const blockedByOrg = (asked.kind === 'org' || orgExhausted) && !isOrgAdmin;
    if (canRequestTopUp && !blockedByOrg) {
      setTopUp(myTopUpTarget(me, asked.kind, { isOrgAdmin, scopeId: asked.scopeId ?? preferredTeamId }));
    }
    if (action || scope) setParams({ action: undefined, scope: undefined });
    if (asked.fromHash) window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}`);
  }, [me, canRequestTopUp, isOrgAdmin, orgExhausted, action, scope, rawScopeType, rawScopeId, preferredTeamId, setParams]);

  const budget = me ? limitingBudget(me, preferredTeamId) : 'user';

  let body;
  if (redirectIntent) {
    body = <Loading />;
  } else if (me) {
    body = renderPage(me);
  } else if (data.needsEnrollment) {
    body = (
      <EnrollCard
        teams={data.teams}
        keysAllowed={false}
        copy={copy}
        format={format}
        onEnrolled={async (userId) => {
          await refresh();
          await load(true, userId);
        }}
      />
    );
  } else if (data.loading) {
    body = <Loading />;
  } else if (data.error) {
    body = <LoadError what={tp.loadErrorWhat} detail={data.error} onRetry={() => void load()} />;
  } else {
    body = (
      <div data-testid="portal-empty-state">
        <EmptyArt scene="list" title={tp.noProfileTitle} detail={data.isAdmin ? tp.noProfileAdminDesc : tp.noProfileDesc} />
      </div>
    );
  }

  function renderPage(me: NonNullable<typeof data.portalMe>) {
    const { user, coaching } = me;
    const limits = readMyLimits(me);
    const sharedPoolNotice = readSharedPoolNotice(me, preferredTeamId);
    const reset = formatNextMonthlyResetDate(timeZone, locale, capabilities.billingCycleStartDay);
    const allowanceMeta = resolvePersonalAllowanceMeta(me, timeZone, capabilities.billingCycleStartDay);
    const devices = me.enrolledDevices ?? [];
    const activeDevices = devices.filter((d) => d.status === 'active').length;
    const canConnect = me.zeroExposureBrokerEnabled ?? capabilities.zeroExposureBrokerEnabled ?? true;
    const viewingOwnAccount = !sessionUserId || user.userId === sessionUserId;
    const showConnectCallout = activeDevices === 0 && viewingOwnAccount && canConnect;
    const requests = me.recentRequests ?? [];
    const shared = { copy, format };
    const activePeriodRange = me.periodRange ?? period.portalRange;
    const burnDays = coaching?.dailyBurn14d ?? [];
    const elapsedDays =
      activePeriodRange === 'mtd' && (me.runningTotal?.days.length ?? 0) > 0
        ? me.runningTotal!.days.length
        : computeElapsedDaysInBillingMonth(timeZone, capabilities.billingCycleStartDay);
    const dailyAvgUsd = computeMonthDailyAvgUsd({
      monthlySpendUsd: user.monthlySpendUsd,
      elapsedDays,
      hasUsage: typeof me.personalReqsMtd === 'number' && me.personalReqsMtd > 0,
    });

    return (
      <div key={user.userId} className="space-y-[18px]">
        {showConnectCallout ? (
          <div
            data-testid="portal-connect-callout"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-border bg-accent-subtle px-4 py-2.5 text-small"
          >
            <span className="flex min-w-0 items-center gap-2 text-ink">
              <LaptopMinimal className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
              <span className="font-medium">{tp.noDeviceBannerText}</span>
              <span className="hidden text-mid sm:inline">{tp.noDeviceBannerHint}</span>
            </span>
            <Link
              to={{ page: 'connect' }}
              data-testid="btn-portal-go-connect"
              className="ledger-btn-secondary ledger-btn-sm shrink-0"
            >
              {tp.connectToolsBtn}
              <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </Link>
          </div>
        ) : null}
        <MyOutlook {...shared} me={me} limits={limits} sharedPoolNotice={sharedPoolNotice} reset={reset} />
        <MyGauges
          {...shared}
          limits={limits}
          allowanceMeta={allowanceMeta}
          reset={reset}
          activeTopupUsd={user.activeTopupUsd ?? 0}
          dailyAvgUsd={dailyAvgUsd}
          cacheSavingsUsd={usage?.summary.cacheSavingsUsd ?? null}
          cacheHitRatePct={coaching?.personalCacheHitRatePct ?? null}
          sharedPoolNotice={sharedPoolNotice}
        />
        <Grid>
          <MyDaysCard
            {...shared}
            days={burnDays}
            dailyLimitUsd={user.dailyLimitUsd ?? null}
            todaySpendUsd={user.dailySpendUsd}
            downgradePct={user.policy?.downgradePct ?? 90}
          />
          <MyRunningTotalCard
            {...shared}
            runningTotal={me.runningTotal}
            periodRange={activePeriodRange}
            periodLabel={period.label}
            policy={user.policy}
            dailyLimitUsd={user.dailyLimitUsd ?? null}
            downgradePct={user.policy?.downgradePct ?? 90}
          />
          <MyModelsCard {...shared} models={coaching?.topModels ?? []} allowed={me.effectiveAllowedModels ?? []} />
          <MyTokensCard {...shared} usage={usage} error={data.usageError} onRetry={data.retryUsage} coaching={coaching} policy={user.policy} />
          <MyEfficiencyCard
            {...shared}
            cacheHitSeries={me.cacheHitSeries}
            teamAvgCacheHitPct={coaching?.teamAvgCacheHitPct}
            personalCacheHitRatePct={coaching?.personalCacheHitRatePct}
            byRepo={me.byRepo}
            byWorkflow={me.byWorkflow}
            isCurrentPeriod={period.isCurrentMonth || period.portalRange === '7d' || period.portalRange === '14d' || period.portalRange === '30d'}
          />
          <MyTipsCard {...shared} coaching={coaching} />
          <BudgetRequestsCard {...shared} requests={me.recentTopups ?? []} />
          <RecentRequestsCard {...shared} requests={requests} names={modelNames(me)} role={role} />
        </Grid>
      </div>
    );
  }

  return (
    <UiWords.Provider value={words}>
      <div className="space-y-[18px]" data-testid="developer-portal-page" lang={locale}>
        <PageBar
          title={tp.pageTitle}
          actions={
            <>
              {data.isAdmin && me ? (
                <div data-testid="admin-portal-preview-bar" className="flex max-w-full min-w-0 items-center gap-2">
                  <span className="hidden text-small text-muted xl:inline">{tp.adminPreviewLabel}</span>
                  <AdminPreviewPicker
                    selectedUserId={me.user.userId}
                    selectedDisplayName={me.user.displayName}
                    selectedEmail={me.user.email}
                    excludeOrgAdmins={data.isUnitAdmin}
                    initialUsers={data.people}
                    copy={copy}
                    onSelect={(person) =>
                      void data.selectPerson(person.userId).catch((err) =>
                        pushToast({ variant: 'error', title: tp.toastSwitchFailed, description: err instanceof Error ? err.message : tp.toastTryAgain }),
                      )
                    }
                  />
                </div>
              ) : null}
              {me ? (
                <div data-testid="portal-period-picker" className="shrink-0">
                  <PeriodPicker
                    value={period.portalRange}
                    label={period.label}
                    ranges={rangeOptions}
                    months={pastMonths}
                    align="right"
                    onChange={(next) => setParams(portalPeriodToRouteParams(next), { replace: false })}
                  />
                </div>
              ) : null}
              <PortalLocaleToggle locale={locale} onChange={setLocale} />
              {me && canRequestTopUp ? (
                orgExhausted && !isOrgAdmin ? (
                  <span
                    role="status"
                    data-testid="portal-org-exhausted-badge"
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-status-blocked-border bg-bad-soft px-3 text-small font-medium text-bad"
                  >
                    <Info className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                    {tp.adminsToldBadge}
                  </span>
                ) : (
                  <button
                    type="button"
                    id="portal-request-topup-btn"
                    data-testid="portal-request-topup-btn"
                    onClick={() =>
                      setTopUp(
                        myTopUpTarget(me, budget === 'org' ? 'user' : budget, {
                          isOrgAdmin,
                          scopeId: budget === 'team' ? preferredTeamId : undefined,
                        }),
                      )
                    }
                    className="ledger-btn-primary"
                  >
                    <HandCoins className="size-4" strokeWidth={1.75} aria-hidden="true" />
                    {budget === 'team' ? tp.askTeamBudgetBtn : budget === 'bu' ? tp.askUnitBudgetBtn : tp.askMoreBudgetBtn}
                  </button>
                )
              ) : null}
            </>
          }
        />
        {body}
        <TopUpDrawer
          target={topUp}
          userRole={role}
          currentUserId={sessionUserId}
          currentBuId={sessionBuId}
          currentTeamId={sessionTeamId}
          currentEmail={sessionEmail}
          tree={tree}
          locale={locale}
          onClose={() => setTopUp(null)}
          onCompleted={() => void load(true, me?.user.userId)}
        />
      </div>
    </UiWords.Provider>
  );
}

/** The page's own shape while it loads, so nothing jumps. */
function Loading() {
  return (
    <div className="space-y-[18px]" aria-busy="true">
      <Skeleton className="h-[78px] w-full max-w-xl" />
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 sm:gap-[18px]">
        {[0, 1].map((i) => (
          <Skeleton key={i} className="h-[224px] rounded-2xl" />
        ))}
      </div>
      <Skeleton className="h-[330px] w-full rounded-2xl" />
    </div>
  );
}
