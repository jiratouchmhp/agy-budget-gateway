import { useEffect, useMemo, useRef, useState } from 'react';
import { HandCoins } from 'lucide-react';
import type { PrimaryDistributionChannel } from '@agy/shared';
import { AdminPreviewPicker } from '../components/me/AdminPreviewPicker';
import { BudgetRequestsCard } from '../components/me/BudgetRequestsCard';
import { ConnectLaptopCard } from '../components/me/connect/ConnectLaptopCard';
import { LegacyKeysCard } from '../components/me/connect/LegacyKeysCard';
import {
  normalizeEditorChoice,
  readLaptopConnection,
  writeStoredEditorChoice,
  type IdeEditorChoice,
} from '../components/me/connect/connection';
import { EnrollCard } from '../components/me/EnrollCard';
import { makeMyFormat } from '../components/me/format';
import { MyDevicesCard } from '../components/me/MyDevicesCard';
import { MyEfficiencyCard } from '../components/me/MyEfficiencyCard';
import { MyGauges } from '../components/me/MyGauges';
import { readMyLimits } from '../components/me/myLimits';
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
import { limitingBudget, myTopUpTarget, topUpFromAddress } from '../components/me/topUpTargets';
import { usePortalData } from '../components/me/usePortalData';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { Grid } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PeriodPicker } from '../components/ui/PeriodPicker';
import { UiWords } from '../components/ui/words';
import { PortalLocaleToggle, fill, formatNextMonthlyResetDate, usePortalLocale } from '../i18n/portalCopy';
import { useRoute } from '../router';
import { useSession } from '../session';

export interface ConnectLaunchIntent {
  channel: PrimaryDistributionChannel;
  editor?: IdeEditorChoice;
  fromExtension: boolean;
}

const TRANSIENT_CONNECT_PARAMS = ['connect', 'editor', 'from'] as const;

/** Parses `?connect=ide|desktop`, `?editor=vscode|antigravity|vscode-insiders`, and `?from=extension`. */
export function parseConnectLaunchIntent(
  search: string,
  routeParams?: Record<string, string | undefined>,
): ConnectLaunchIntent | null {
  const qs = new URLSearchParams(search);
  const rawConnect = (qs.get('connect') ?? routeParams?.connect ?? '').trim().toLowerCase();
  const rawEditor = qs.get('editor') ?? routeParams?.editor ?? '';
  const rawFrom = (qs.get('from') ?? routeParams?.from ?? '').trim().toLowerCase();

  let channel: PrimaryDistributionChannel | null = null;
  if (rawConnect === 'ide' || rawConnect === 'ide_extension') channel = 'ide_extension';
  else if (rawConnect === 'desktop' || rawConnect === 'desktop_installer') channel = 'desktop_installer';
  else if (rawConnect === 'browser' || rawConnect === 'browser_workspace') channel = 'browser_workspace';
  else if (rawConnect === 'shell' || rawConnect === 'pipe_to_shell') channel = 'pipe_to_shell';

  const editor = normalizeEditorChoice(rawEditor) ?? undefined;
  const fromExtension = rawFrom === 'extension';

  if (!channel && !editor && !fromExtension) return null;
  return {
    channel: channel ?? 'ide_extension',
    editor,
    fromExtension,
  };
}

/** Strips transient connect query parameters while preserving period and other filters. */
export function stripTransientConnectSearch(search: string): string {
  const qs = new URLSearchParams(search);
  let changed = false;
  for (const key of TRANSIENT_CONNECT_PARAMS) {
    if (qs.has(key)) {
      qs.delete(key);
      changed = true;
    }
  }
  if (!changed) return search;
  const next = qs.toString();
  return next ? `?${next}` : '';
}

/** My usage: what is left, where it went, and how to connect a laptop. In English and Thai. */
export function DeveloperPortalPage() {
  const { route, setParams } = useRoute();
  const { capabilities, role, userId: sessionUserId, buId: sessionBuId, refresh } = useSession();
  const { pushToast } = useToast();
  const { locale, setLocale, copy } = usePortalLocale();
  const tp = copy.portal;

  const period = useMemo(
    () => resolvePortalPeriod({ range: route.params.range, month: route.params.month }, locale),
    [route.params.range, route.params.month, locale],
  );
  const rangeOptions = useMemo(() => getPortalRangeOptions(locale), [locale]);
  const pastMonths = useMemo(() => recentPortalMonths(6), []);

  const data = usePortalData(period);
  const { portalMe: me, usage, manifest, load } = data;
  const [topUp, setTopUp] = useState<TopUpDrawerTarget | null>(null);
  const routeParamsRecord = route.params as Record<string, string | undefined>;
  const [pendingConnect, setPendingConnect] = useState<ConnectLaunchIntent | null>(() =>
    typeof window !== 'undefined' ? parseConnectLaunchIntent(window.location.search, routeParamsRecord) : null,
  );
  const [appliedConnect, setAppliedConnect] = useState<(ConnectLaunchIntent & { nonce: number }) | null>(null);
  const connectNonceRef = useRef(0);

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

  // Links from the command line, the editor extension and "over budget" answers open the request form.
  const { action, scope } = route.params;
  useEffect(() => {
    if (!me) return;
    const asked = topUpFromAddress({ action, scope }, window.location.hash);
    if (!asked) return;
    if (canRequestTopUp) setTopUp(myTopUpTarget(me, asked.kind));
    if (action || scope) setParams({ action: undefined, scope: undefined });
    if (asked.fromHash) window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}`);
  }, [me, canRequestTopUp, action, scope, setParams]);

  // Capture connect deep-link params arriving via SPA route transitions as well as direct page loads.
  const connectParam = routeParamsRecord.connect;
  const editorParam = routeParamsRecord.editor;
  const fromParam = routeParamsRecord.from;
  useEffect(() => {
    const intent = parseConnectLaunchIntent(
      typeof window !== 'undefined' ? window.location.search : '',
      { connect: connectParam, editor: editorParam, from: fromParam },
    );
    if (intent) setPendingConnect(intent);
  }, [connectParam, editorParam, fromParam]);

  // Apply `?connect=ide|desktop` & `?editor=...` once the portal renders and strip transient params.
  useEffect(() => {
    if (!me || !pendingConnect) return;
    const nextNonce = ++connectNonceRef.current;
    if (pendingConnect.editor) writeStoredEditorChoice(pendingConnect.editor);
    setAppliedConnect({ ...pendingConnect, nonce: nextNonce });
    setPendingConnect(null);

    const paramPatch: Record<string, undefined> = {};
    for (const key of TRANSIENT_CONNECT_PARAMS) {
      if (routeParamsRecord[key] !== undefined) paramPatch[key] = undefined;
    }
    if (Object.keys(paramPatch).length > 0) {
      setParams(paramPatch as Parameters<typeof setParams>[0], { replace: true });
    }
    if (typeof window !== 'undefined') {
      const cleanedSearch = stripTransientConnectSearch(window.location.search);
      if (cleanedSearch !== window.location.search) {
        window.history.replaceState({}, '', `${window.location.pathname}${cleanedSearch}${window.location.hash}`);
      }
    }
  }, [me, pendingConnect, routeParamsRecord, setParams]);

  // Smoothly scroll to `#portal-zero-exposure-connect` after the card expands for a connect link.
  const appliedConnectNonce = appliedConnect?.nonce ?? 0;
  useEffect(() => {
    if (appliedConnectNonce <= 0 || typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame?.(() => {
      document.getElementById('portal-zero-exposure-connect')?.scrollIntoView?.({
        behavior: 'smooth',
        block: 'start',
      });
    });
    return () => {
      if (typeof raf === 'number') window.cancelAnimationFrame?.(raf);
    };
  }, [appliedConnectNonce]);

  const profile = manifest?.deploymentProfile ?? me?.deploymentProfile ?? capabilities.deploymentProfile ?? 'enterprise';
  const keysAllowed =
    (me?.allowPhase1StaticKeys ?? capabilities.allowPhase1StaticKeys ?? true) && profile !== 'government_citizen';
  const budget = me ? limitingBudget(me) : 'user';

  let body;
  if (me) body = renderPage(me);
  else if (data.needsEnrollment) {
    body = (
      <EnrollCard
        teams={data.teams}
        keysAllowed={keysAllowed}
        copy={copy}
        format={format}
        onEnrolled={async (userId) => {
          await refresh();
          await load(true, userId);
        }}
      />
    );
  } else if (data.loading) body = <Loading />;
  else if (data.error) body = <LoadError what={tp.loadErrorWhat} detail={data.error} onRetry={() => void load()} />;
  else {
    body = (
      <div data-testid="portal-empty-state">
        <EmptyArt title={tp.noProfileTitle} detail={data.isAdmin ? tp.noProfileAdminDesc : tp.noProfileDesc} />
      </div>
    );
  }

  function renderPage(me: NonNullable<typeof data.portalMe>) {
    const { user, coaching } = me;
    const limits = readMyLimits(me);
    const reset = formatNextMonthlyResetDate(timeZone, locale, capabilities.billingCycleStartDay);
    const devices = me.enrolledDevices ?? [];
    const activeDevices = devices.filter((d) => d.status === 'active').length;
    const connection = readLaptopConnection(me, manifest, capabilities);
    const canConnect = me.zeroExposureBrokerEnabled ?? capabilities.zeroExposureBrokerEnabled ?? true;
    const requests = me.recentRequests ?? [];
    const shared = { copy, format };
    const connect = canConnect ? (
      <ConnectLaptopCard
        key="connect"
        {...shared}
        connection={connection}
        activeDevices={activeDevices}
        devices={devices}
        allowed={user.userStatus === 'active'}
        onRefreshDevices={() => load(true, user.userId)}
        requestedChannel={appliedConnect?.channel ?? null}
        requestedEditor={appliedConnect?.editor ?? null}
        expandNonce={appliedConnect?.nonce ?? 0}
        fromExtension={appliedConnect?.fromExtension ?? false}
      />
    ) : null;
    /** Anyone without an active connected device sees Connect a device prominently at the top. */
    const isNew = activeDevices === 0;
    const activePeriodRange = me.periodRange ?? period.portalRange;

    return (
      <div key={user.userId} className="space-y-[18px]">
        <MyOutlook {...shared} me={me} limits={limits} reset={reset} />
        <MyGauges {...shared} limits={limits} />
        <Grid>
          {isNew ? connect : null}
          <MyRunningTotalCard
            {...shared}
            runningTotal={me.runningTotal}
            periodRange={activePeriodRange}
            periodLabel={period.label}
            policy={user.policy}
          />
          <MyDaysCard {...shared} days={coaching?.dailyBurn14d ?? []} />
          <MyModelsCard {...shared} models={coaching?.topModels ?? []} allowed={me.effectiveAllowedModels ?? []} />
          <MyEfficiencyCard
            {...shared}
            cacheHitSeries={me.cacheHitSeries}
            teamAvgCacheHitPct={coaching?.teamAvgCacheHitPct}
            personalCacheHitRatePct={coaching?.personalCacheHitRatePct}
            byRepo={me.byRepo}
            byWorkflow={me.byWorkflow}
            isCurrentPeriod={period.isCurrentMonth || period.portalRange === '7d' || period.portalRange === '14d' || period.portalRange === '30d'}
          />
          <MyTokensCard {...shared} usage={usage} error={data.usageError} onRetry={data.retryUsage} coaching={coaching} policy={user.policy} />
          <MyTipsCard {...shared} coaching={coaching} />
          <RecentRequestsCard {...shared} requests={requests} names={modelNames(me)} role={role} />
          <BudgetRequestsCard {...shared} requests={me.recentTopups ?? []} />
          {canConnect ? (
            <MyDevicesCard
              {...shared}
              userId={user.userId}
              initial={devices}
              max={me.maxDevicesPerUser ?? capabilities.maxDevicesPerUser ?? 2}
              canDisconnect={role !== 'finops_viewer' && role !== 'security_auditor'}
              telemetryHealth={me.telemetryHealth}
              onChanged={() => void load(true, user.userId)}
            />
          ) : null}
          {isNew ? null : connect}
          {keysAllowed ? (
            <LegacyKeysCard
              {...shared}
              user={user}
              models={me.effectiveAllowedModels ?? []}
              keys={data.keys}
              onKeysChanged={data.refreshKeys}
              connection={connection}
              isDemo={capabilities.seedMode === 'demo'}
            />
          ) : null}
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
                <button
                  type="button"
                  id="portal-request-topup-btn"
                  data-testid="portal-request-topup-btn"
                  onClick={() => setTopUp(myTopUpTarget(me, budget))}
                  className="ledger-btn-primary"
                >
                  <HandCoins className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  {budget === 'team' ? tp.askTeamBudgetBtn : budget === 'bu' ? tp.askUnitBudgetBtn : tp.askMoreBudgetBtn}
                </button>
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
      <div className="grid grid-cols-2 gap-3.5 sm:gap-[18px] xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-[215px] rounded-2xl" />
        ))}
      </div>
      <Skeleton className="h-[330px] w-full rounded-2xl" />
    </div>
  );
}
