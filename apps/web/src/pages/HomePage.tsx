import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  describeMonth,
  type DisplayCurrency,
  type InboxResponse,
  type ScopeType,
} from '@agy/shared';
import { buildExecutiveReportUrl } from '../api/client';
import { getInbox } from '../api/inbox';
import { getHomeSummary, type HomeSummaryResponse } from '../components/home/api';
import { AttentionList } from '../components/home/AttentionList';
import { HomeBottomSummaries } from '../components/home/HomeBottomSummaries';
import { MonthPaceChart } from '../components/home/MonthPaceChart';
import { SetupChecklist } from '../components/home/SetupChecklist';
import { useToast } from '../components/ToastProvider';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton } from '../components/ui/Page';
import { ScopeBar, usePeriod } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { useSession } from '../session';

/**
 * Renders `describeMonth(...).subline` with bold emphasis on actual spend, cap, and rounded
 * forecast — and attaches `data-total-usd` to the actual spend figure so checks verify parity
 * against the database.
 */
function renderSublineWithTotals(
  subline: string,
  spentFormatted: string,
  spentUsd: number,
  capFormatted: string | null,
  forecastFormatted: string | null,
): ReactNode {
  const tokens: Array<{ text: string; isTotal: boolean }> = [
    { text: spentFormatted, isTotal: true },
  ];
  if (capFormatted && capFormatted !== spentFormatted) {
    tokens.push({ text: capFormatted, isTotal: false });
  }
  if (
    forecastFormatted &&
    forecastFormatted !== spentFormatted &&
    forecastFormatted !== capFormatted
  ) {
    tokens.push({ text: forecastFormatted, isTotal: false });
  }

  let cursor = 0;
  let totalTagged = false;
  const nodes: ReactNode[] = [];
  let keyIdx = 0;

  while (cursor < subline.length) {
    let bestPos = -1;
    let bestToken: { text: string; isTotal: boolean } | null = null;
    for (const tok of tokens) {
      const idx = subline.indexOf(tok.text, cursor);
      if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
        bestPos = idx;
        bestToken = tok;
      }
    }
    if (bestPos < 0 || !bestToken) {
      nodes.push(<Fragment key={keyIdx++}>{subline.slice(cursor)}</Fragment>);
      break;
    }
    if (bestPos > cursor) {
      nodes.push(<Fragment key={keyIdx++}>{subline.slice(cursor, bestPos)}</Fragment>);
    }
    if (bestToken.isTotal && !totalTagged) {
      totalTagged = true;
      nodes.push(
        <strong
          key={keyIdx++}
          data-total-usd={spentUsd}
          className="font-mono-tabular font-semibold text-ink"
        >
          {bestToken.text}
        </strong>,
      );
    } else {
      nodes.push(
        <strong key={keyIdx++} className="font-mono-tabular font-semibold text-ink">
          {bestToken.text}
        </strong>,
      );
    }
    cursor = bestPos + bestToken.text.length;
  }

  if (!totalTagged) {
    return (
      <>
        <span className="sr-only" data-total-usd={spentUsd}>
          {spentFormatted}
        </span>
        {nodes}
      </>
    );
  }
  return nodes;
}

const VALID_SCOPES = new Set<ScopeType>(['org', 'bu', 'team', 'user']);

export function HomePage() {
  const { route } = useRoute();
  const { access, capabilities, openSetup, role, treeError, reloadTree } = useSession();
  const { pushToast } = useToast();
  const period = usePeriod();

  const currency: DisplayCurrency = capabilities.displayCurrency ?? 'USD';
  const exchangeRateToUsd = capabilities.exchangeRateToUsd ?? 1;

  // Read explicit URL scope params directly so Home loads in parallel with the shell's tree
  // instead of waiting for `getHierarchy` to finish first.
  const urlScopeType = VALID_SCOPES.has(route.params.scopeType as ScopeType)
    ? (route.params.scopeType as ScopeType)
    : undefined;
  const urlScopeId = urlScopeType ? route.params.scopeId : undefined;
  const selectedMonth = period.month ?? undefined;

  const [home, setHome] = useState<HomeSummaryResponse | null>(null);
  const [homeLoading, setHomeLoading] = useState(true);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [homeReloadKey, setHomeReloadKey] = useState(0);

  const [inbox, setInbox] = useState<InboxResponse | null>(null);
  const [inboxLoading, setInboxLoading] = useState(true);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [inboxReloadKey, setInboxReloadKey] = useState(0);

  // Single lightweight summary call per scope + month
  useEffect(() => {
    const ctrl = new AbortController();
    setHomeLoading(true);
    setHomeError(null);
    getHomeSummary(
      {
        scopeType: urlScopeType,
        scopeId: urlScopeId,
        month: selectedMonth,
      },
      ctrl.signal,
    )
      .then((res) => setHome(res))
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setHomeError(err instanceof Error ? err.message : 'Spend data could not be loaded.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setHomeLoading(false);
      });
    return () => ctrl.abort();
  }, [urlScopeType, urlScopeId, selectedMonth, homeReloadKey]);

  // Top 3 Inbox items (distinct pageSize=3 from App shell's pageSize=1 count poll)
  useEffect(() => {
    const ctrl = new AbortController();
    setInboxLoading(true);
    setInboxError(null);
    getInbox({ pageSize: 3 }, ctrl.signal)
      .then((res) => setInbox(res))
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setInboxError(err instanceof Error ? err.message : 'Inbox items could not be loaded.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setInboxLoading(false);
      });
    return () => ctrl.abort();
  }, [inboxReloadKey]);

  const handleInboxMutated = useCallback(() => {
    setInboxReloadKey((k) => k + 1);
    setHomeReloadKey((k) => k + 1);
  }, []);

  const monthSummary = useMemo(() => {
    if (!home) return null;
    return describeMonth({
      billingMonth: home.billingMonth,
      billingCycleStartDay: home.billingCycleStartDay,
      isPastMonth: home.isPastMonth,
      spentUsd: home.spend.totalUsd,
      capUsd: home.scope.effectiveLimitUsd,
      monthlyUncapped: home.scope.monthlyUncapped,
      enforcementMode: home.scope.enforcementMode,
      budgetStatus: home.scope.budgetStatus,
      downgradePct: home.scope.downgradePct,
      hardStopPct: home.scope.hardStopPct,
      daysElapsed: home.forecast.daysElapsed,
      daysInMonth: home.forecast.daysInMonth,
      historyDaysWithSpend: home.forecast.historyDaysWithSpend,
      projectedEndUsd: home.forecast.projectedEndUsd,
      likelyLowUsd: home.forecast.likelyLowUsd,
      likelyHighUsd: home.forecast.likelyHighUsd,
      projectedCapDate: home.forecast.projectedCapDate,
      projectedDowngradeDate: home.forecast.projectedDowngradeDate,
      currency,
      exchangeRateToUsd,
    });
  }, [home, currency, exchangeRateToUsd]);

  const canOpenExecutiveReport =
    role === null || role === 'org_admin' || role === 'bu_admin' || role === 'finops_viewer';

  const resolvedScopeType = home?.scope.scopeType ?? urlScopeType;
  const resolvedScopeId = home?.scope.scopeId ?? urlScopeId;

  const shareItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [
      {
        id: 'copy-link',
        label: 'Copy link',
        hint: 'Copies this view with the selected scope and month',
        onSelect: () => {
          void navigator.clipboard
            ?.writeText(window.location.href)
            .then(() => {
              pushToast({ variant: 'success', title: 'Link copied' });
            })
            .catch(() => {
              pushToast({
                variant: 'error',
                title: 'Could not copy link',
                description: 'Copy the address from your browser bar instead.',
              });
            });
        },
      },
    ];
    if (canOpenExecutiveReport && resolvedScopeType && resolvedScopeId && resolvedScopeType !== 'user') {
      items.push({
        id: 'executive-report',
        label: 'Open printable report',
        hint: 'Opens a summary ready to print or save as PDF',
        href: buildExecutiveReportUrl({
          scopeType: resolvedScopeType,
          scopeId: resolvedScopeId,
          range: 'mtd',
          month: selectedMonth,
          format: 'html',
        }),
      });
    }
    return items;
  }, [canOpenExecutiveReport, pushToast, resolvedScopeId, resolvedScopeType, selectedMonth]);

  const isEmptyInstallation =
    home !== null &&
    !home.isPastMonth &&
    home.scope.scopeType === 'org' &&
    home.spend.totalUsd === 0 &&
    home.spend.requestCount === 0;

  const canShowForecastOnChart =
    monthSummary !== null &&
    monthSummary.forecastFormatted !== null &&
    home !== null &&
    !home.isPastMonth;

  return (
    <div className="space-y-6" data-testid="home-page">
      {/* Top row: Scope & Month on the left, Share menu on the right */}
      <ScopeBar
        periods="months"
        scopeLabel={resolvedScopeType === 'user' ? home?.scope.scopeName : undefined}
      >
        <MenuButton label="Share" items={shareItems} testId="home-share-menu" />
      </ScopeBar>

      {treeError && !home ? (
        <LoadError
          what="Organization scopes"
          detail={treeError}
          onRetry={() => void reloadTree()}
        />
      ) : null}

      {/* Headline & plain-language summary */}
      <header className="space-y-1.5">
        {homeLoading && !home ? (
          <>
            <h1 className="sr-only">Home</h1>
            <Skeleton className="h-9 w-96 max-w-full" />
            <Skeleton className="h-5 w-[34rem] max-w-full" />
          </>
        ) : homeError && !home ? (
          <>
            <h1 className="text-display font-semibold text-ink">Home</h1>
            <div className="pt-2">
              <LoadError
                what="Month summary"
                detail={homeError}
                onRetry={() => setHomeReloadKey((k) => k + 1)}
              />
            </div>
          </>
        ) : monthSummary && home ? (
          <>
            <h1 className="text-display font-semibold text-balance text-ink">
              {monthSummary.headline}
            </h1>
            <p className="max-w-[74ch] text-lead text-mid">
              {renderSublineWithTotals(
                monthSummary.subline,
                monthSummary.spentFormatted,
                home.spend.totalUsd,
                monthSummary.capFormatted,
                monthSummary.forecastFormatted,
              )}
            </p>
          </>
        ) : (
          <h1 className="text-display font-semibold text-ink">Home</h1>
        )}
      </header>

      {/* Middle 2-column split: cumulative spend chart (or setup checklist) + Needs your attention */}
      <div className="grid grid-cols-1 items-start gap-8 rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)] lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-7">
          {homeLoading && !home ? (
            <Skeleton className="h-[226px] w-full" />
          ) : isEmptyInstallation && home ? (
            <SetupChecklist requestCount={home.spend.requestCount} />
          ) : home && monthSummary ? (
            <MonthPaceChart
              billingMonth={home.billingMonth}
              billingCycleStartDay={home.billingCycleStartDay}
              isPastMonth={home.isPastMonth}
              dailySeries={home.dailySeries}
              spentUsd={home.spend.totalUsd}
              capUsd={home.scope.effectiveLimitUsd}
              monthlyUncapped={home.scope.monthlyUncapped}
              projectedEndUsd={home.forecast.projectedEndUsd}
              likelyLowUsd={home.forecast.likelyLowUsd}
              likelyHighUsd={home.forecast.likelyHighUsd}
              showForecast={canShowForecastOnChart}
              currency={currency}
              exchangeRateToUsd={exchangeRateToUsd}
            />
          ) : null}
        </div>

        <div className="min-w-0 lg:col-span-5">
          <AttentionList
            items={inbox?.items ?? []}
            totalWaiting={inbox?.counts.all ?? 0}
            loading={inboxLoading && !inbox}
            error={inboxError}
            onRetry={() => setInboxReloadKey((k) => k + 1)}
            onMutated={handleInboxMutated}
            suppressPrimaryButton={isEmptyInstallation && Boolean(openSetup)}
            currency={currency}
            exchangeRateToUsd={exchangeRateToUsd}
          />
        </div>
      </div>

      {/* Bottom 3-column summary (omitted on a brand-new $0 installation) */}
      {!isEmptyInstallation && home ? (
        <HomeBottomSummaries
          access={access}
          home={home}
          currency={currency}
          exchangeRateToUsd={exchangeRateToUsd}
        />
      ) : null}
    </div>
  );
}
