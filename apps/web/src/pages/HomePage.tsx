import { startTransition, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Check, Info, Share2, TriangleAlert } from 'lucide-react';
import { describeMonth, type HomeSummaryResponse, type MonthSummaryResult, type ScopeType, type SeriesKind } from '@agy/shared';
import { buildExecutiveReportUrl, getPaginatedUsers } from '../api/client';
import { getHomeSummary } from '../api/home';
import { getInbox } from '../api/inbox';
import { getSeries } from '../api/series';
import { AttentionCard, ATTENTION_ROWS } from '../components/home/AttentionCard';
import { ChangeCard } from '../components/home/ChangeCard';
import { ExecutiveCompareCard } from '../components/home/ExecutiveCompareCard';
import { SetupCard, isNewInstallation, setupSteps } from '../components/home/SetupCard';
import { ActivityCard, ModelsCard, OutcomesCard, SavingsCard } from '../components/home/SmallCards';
import { SpendCard } from '../components/home/SpendCard';
import { TeamsCard } from '../components/home/TeamsCard';
import { useLoad } from '../components/home/useLoad';
import { useToast } from '../components/ToastProvider';
import { Card, Grid, Outlook, type CardProps } from '../components/ui/Card';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { usePeriod } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { canOpenPage } from '../routes';
import { useSession } from '../session';

const SCOPES = new Set<string>(['org', 'bu', 'team', 'user']);

/** Days with requests from which the 90-day calendar has something to say. */
const DAYS_FOR_CALENDAR = 8;

/** The sentence under the headline with its amounts in bold. The first one carries the exact total for checks. */
function withTotals(summary: MonthSummaryResult, spentUsd: number): ReactNode {
  const amounts = [summary.spentFormatted, summary.capFormatted, summary.forecastFormatted].filter((a): a is string => a !== null);
  const parts = summary.subline.split(new RegExp(`(${amounts.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\d,])`));
  const first = parts.indexOf(summary.spentFormatted);
  return (
    <>
      {first < 0 ? (
        <span className="sr-only" data-total-usd={spentUsd}>
          {summary.spentFormatted}
        </span>
      ) : null}
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <b key={i} data-total-usd={i === first ? spentUsd : undefined}>
            {part}
          </b>
        ) : (
          part
        ),
      )}
    </>
  );
}

function outlookLook(home: HomeSummaryResponse, summary: MonthSummaryResult) {
  if (summary.tone === 'good') return { icon: Check, tone: 'good' as const };
  if (summary.tone === 'plain') return { icon: Info, tone: 'blue' as const };
  // Red is for a budget that is gone, amber for one that will be.
  const cap = home.scope.effectiveLimitUsd;
  const gone = summary.tone === 'bad' && (home.scope.budgetStatus === 'blocked' || (cap !== null && home.spend.totalUsd >= cap));
  return { icon: TriangleAlert, tone: gone ? ('bad' as const) : ('warn' as const) };
}

function LoadingCards() {
  return (
    <>
      <div className="flex items-center gap-3.5">
        <Skeleton className="size-11 rounded-[13px]" />
        <div className="space-y-1.5">
          <Skeleton className="h-6 w-80 max-w-[60vw]" />
          <Skeleton className="h-4 w-[30rem] max-w-[60vw]" />
        </div>
      </div>
      <Grid>
        <Card span={8} wide label="Loading">
          <Skeleton className="h-[420px] w-full" />
        </Card>
        <Card span={4} wide label="Loading">
          <Skeleton className="h-[420px] w-full" />
        </Card>
      </Grid>
    </>
  );
}

export function HomePage() {
  const { route } = useRoute();
  const session = useSession();
  const { access, capabilities, openSetup, role, treeError, reloadTree, refreshInbox } = session;
  const { pushToast } = useToast();
  const period = usePeriod();
  const month = period.month ?? undefined;

  // The address is read directly, so the figures do not wait for the list of units and teams.
  const scopeType = SCOPES.has(route.params.scopeType ?? '') ? (route.params.scopeType as ScopeType) : undefined;
  const scopeId = scopeType ? route.params.scopeId : undefined;

  const summaryLoad = useLoad(
    [scopeType, scopeId, month].join('|'),
    (signal) => getHomeSummary({ scopeType, scopeId, month }, signal),
    'Spend could not be loaded.',
    true,
  );
  const home = summaryLoad.data;
  const inbox = useLoad('inbox', (signal) => getInbox({ pageSize: ATTENTION_ROWS }, signal), 'Inbox items could not be loaded.');

  // The headline and the first chart are painted before the other cards are drawn.
  const [showRest, setShowRest] = useState(false);
  const ready = home !== null;
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() => startTransition(() => setShowRest(true)));
    return () => cancelAnimationFrame(frame);
  }, [ready]);

  const scope = home?.scope;
  const spentDays = home ? [...home.dailySeries, ...home.previousDays].filter((d) => d.totalUsd > 0).length : 0;
  const hasChange = home !== null && home.changes.previousPeriodUsd > 0;
  const showCalendar = home !== null && !home.isPastMonth && spentDays >= DAYS_FOR_CALENDAR;
  const showOutcomes = home !== null && (!hasChange || !showCalendar);
  const currentTeam = scope?.scopeType === 'team' && !home?.isPastMonth;

  const include: SeriesKind[] = [
    ...(scope?.scopeType === 'org' || scope?.scopeType === 'bu' ? (['spend_by_child'] as const) : []),
    ...(scope?.scopeType === 'team' && home?.isPastMonth ? (['vendors_by_child'] as const) : []),
    ...(showOutcomes ? (['outcomes_by_day'] as const) : []),
  ];
  const place = scope ? { scopeType: scope.scopeType, scopeId: scope.scopeId } : {};
  const series = useLoad(
    scope && include.length > 0 ? [scope.scopeId, home?.billingMonth, include.join()].join('|') : null,
    (signal) => getSeries(include, { ...place, range: 'mtd', month: home?.isPastMonth ? month : undefined }, signal),
    'This breakdown could not be loaded.',
  );
  const people = useLoad(
    scope && currentTeam ? scope.scopeId : null,
    (signal) => getPaginatedUsers({ teamId: scope?.scopeId, userStatus: 'active', sortBy: 'spend_desc', pageSize: 12 }, { signal }),
    'People could not be loaded.',
  );
  const calendar = useLoad(
    scope && showCalendar ? scope.scopeId : null,
    (signal) => getSeries(['outcomes_by_day'], { ...place, range: '90d' }, signal),
    'Activity could not be loaded.',
  );

  const { displayCurrency: currency, exchangeRateToUsd } = capabilities;
  const summary = useMemo(
    () =>
      home &&
      describeMonth({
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
        ...home.forecast,
        currency: currency ?? 'USD',
        exchangeRateToUsd: exchangeRateToUsd ?? 1,
      }),
    [home, currency, exchangeRateToUsd],
  );

  const reportScopeType = scope?.scopeType ?? scopeType;
  const reportScopeId = scope?.scopeId ?? scopeId;
  const canPrint = role === null || role === 'org_admin' || role === 'bu_admin' || role === 'finops_viewer';
  const shareItems: MenuItem[] = [
    {
      id: 'copy-link',
      label: 'Copy link',
      hint: 'Opens this scope, month and chart',
      onSelect: () => {
        const failed = () =>
          pushToast({ variant: 'error', title: 'Could not copy link', description: 'Copy the address from your browser bar instead.' });
        if (!navigator.clipboard) return failed();
        navigator.clipboard.writeText(window.location.href).then(() => pushToast({ variant: 'success', title: 'Link copied' }), failed);
      },
    },
    ...(canPrint && reportScopeType && reportScopeId && reportScopeType !== 'user'
      ? [
          {
            id: 'executive-report',
            label: 'Open printable report',
            hint: 'A summary to print or save as PDF',
            href: buildExecutiveReportUrl({ scopeType: reportScopeType, scopeId: reportScopeId, range: 'mtd', month, format: 'html' }),
          },
        ]
      : []),
  ];

  function handleDecided() {
    refreshInbox();
    void reloadTree();
    inbox.reload();
    summaryLoad.reload();
    if (currentTeam) people.reload();
    else series.reload();
  }

  function cards(home: HomeSummaryResponse, summary: MonthSummaryResult) {
    const isOrgAdmin = role === null || role === 'org_admin';
    const steps = isOrgAdmin && isNewInstallation(home) ? setupSteps(session, home.spend.requestCount) : [];
    const showSetup = steps.some((s) => !s.done);
    const empty = home.spend.requestCount === 0 && home.spend.totalUsd === 0;
    const setupFirst = showSetup && empty && openSetup !== null;
    const isPerson = home.scope.scopeType === 'user';

    const small: Array<(span: CardProps['span'], wide: boolean) => ReactNode> = [];
    if (showSetup) {
      small.push((span) => <AttentionCard key="attention" inbox={inbox} onDecided={handleDecided} noPrimary={setupFirst} span={span} rows={4} />);
    }
    if (!empty && !isPerson) small.push((span, wide) => <ModelsCard key="models" home={home} span={span} wide={wide} />);
    if (!empty && canOpenPage('savings', access)) small.push((span, wide) => <SavingsCard key="savings" home={home} span={span} wide={wide} />);
    if (showCalendar) small.push((span, wide) => <ActivityCard key="activity" home={home} calendar={calendar} span={span} wide={wide} />);
    else if (hasChange) small.push((span, wide) => <OutcomesCard key="outcomes" series={series} span={span} wide={wide} />);
    const smallSpan: CardProps['span'] = small.length === 1 ? 12 : small.length === 3 ? 4 : 6;

    return (
      <Grid>
        <SpendCard home={home} summary={summary} height={showSetup ? 360 : undefined} />
        {showSetup ? (
          <SetupCard steps={steps} primary={setupFirst} />
        ) : (
          <AttentionCard inbox={inbox} onDecided={handleDecided} noPrimary={false} span={4} />
        )}
        {showRest ? (
          <>
            {isPerson ? <ModelsCard home={home} span={7} wide /> : <TeamsCard home={home} series={series} people={currentTeam ? people : null} />}
            {hasChange ? <ChangeCard home={home} /> : <OutcomesCard series={series} span={5} wide />}
            <ExecutiveCompareCard home={home} />
            {small.map((card, i) => card(smallSpan, small.length === 3 && i === 2))}
          </>
        ) : null}
      </Grid>
    );
  }

  return (
    <div className="space-y-[18px]" data-testid="home-page">
      <PageBar
        title="Home"
        scope="months"
        scopeLabel={scope?.scopeType === 'user' ? scope.scopeName : undefined}
        actions={<MenuButton label="Share" leadIcon={Share2} items={shareItems} testId="home-share-menu" />}
      />
      {treeError && !home ? <LoadError what="Units and teams" detail={treeError} onRetry={() => void reloadTree()} /> : null}
      {home && summary ? (
        <>
          <Outlook {...outlookLook(home, summary)} title={summary.headline} detail={withTotals(summary, home.spend.totalUsd)} testId="home-outlook" />
          {cards(home, summary)}
        </>
      ) : summaryLoad.error ? (
        <LoadError what="This month" detail={summaryLoad.error} onRetry={summaryLoad.reload} />
      ) : (
        <LoadingCards />
      )}
    </div>
  );
}
