import { useCallback, useEffect, useMemo, useState } from 'react';
import { monthCloseStep } from '@agy/shared';
import { CalendarCheck, Download, FileCheck2, FileSpreadsheet, Handshake } from 'lucide-react';
import {
  buildExecutiveReportUrl,
  buildFocusExportCsvUrl,
  buildUsageExportCsvUrl,
  getFinOpsChargeback,
  getFinOpsDigestPreview,
  getUsageAnalytics,
  listCommitments,
  listPeriodLocks,
  listRateCards,
  type EnrichedCommitmentPool,
} from '../api/client';
import { getSeries } from '../api/series';
import { AddRateCardDialog } from '../components/chargeback/AddRateCardDialog';
import { BudgetCard, ShareCard, VendorCard } from '../components/chargeback/BillCards';
import { ChargebackHistoryCard } from '../components/chargeback/ChargebackHistoryCard';
import { AddCommitmentDialog, DeleteCommitmentDialog } from '../components/chargeback/CommitmentDialogs';
import { CommitmentsCard, DiscountCoverageCard, RateCardsCard } from '../components/chargeback/ContractCards';
import { FocusCard, SummaryMessageCard } from '../components/chargeback/FinanceCards';
import { MonthEndSteps } from '../components/chargeback/MonthEndSteps';
import { PeriodCloseDialog } from '../components/chargeback/PeriodCloseDialog';
import { StatementCard } from '../components/chargeback/StatementCard';
import {
  costCentresOf,
  formatChargebackExactMoney,
  formatChargebackMoney,
  formatChargebackUsdSubtitle,
  resolveChargebackCurrency,
  resolveChargebackRemaining,
  type ChargebackReportWithMeta,
} from '../components/chargeback/costCentres';
import { BillingMatchCard } from '../components/costs/ActivityCards';
import { downloadExportFile, getTelemetryUnavailableState } from '../components/costs/costsUtils';
import { ExportErrorBanner, UsageUnavailableBanner } from '../components/costs/parts';
import {
  formatHumanDate,
  formatMonthNameOnly,
  getBillingMonthEndDateKey,
  getTodayDateKeyInTz,
} from '../components/finops/finopsFormat';
import { useRequest } from '../components/finops/useRequest';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { Chip } from '../components/ui/Chip';
import { useColorVersion } from '../components/ui/colors';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

type OpenDialog = 'close' | 'commitment' | 'rate-card' | null;

export function ChargebackPage() {
  const { route, setParams } = useRoute();
  const { access, tree, treeError, reloadTree, role, buId, teamId, can, capabilities } = useSession();
  const colorVersion = useColorVersion();
  const scope = useScope();
  const period = usePeriod();
  const views = useMemo(() => allowedViews('chargeback', access), [access]);
  const view = resolveActiveView(route, views, 'close');

  // Chargeback is by month. Remove a leftover range from the address.
  useEffect(() => {
    if (route.params.range) setParams({ range: undefined }, { replace: true });
  }, [route.params.range, setParams]);

  // There is no statement for one person, so the page then shows the widest scope they belong to.
  const target = useMemo<{ scopeType: 'org' | 'bu' | 'team'; scopeId: string } | null>(() => {
    if (!scope || !tree) return null;
    if (scope.scopeType !== 'user') return { scopeType: scope.scopeType, scopeId: scope.scopeId };
    if (role === 'team_manager' && teamId) return { scopeType: 'team', scopeId: teamId };
    if (role === 'bu_admin' && buId) return { scopeType: 'bu', scopeId: buId };
    const orgId = tree.organizations[0]?.orgId;
    return orgId ? { scopeType: 'org', scopeId: orgId } : null;
  }, [scope, tree, role, buId, teamId]);

  const isOrgAdmin = role === null || role === 'org_admin';
  const mayReadContracts = isOrgAdmin || role === 'bu_admin' || role === 'finops_viewer';
  const maySend = isOrgAdmin || role === 'bu_admin';

  const query = { ...target, range: 'mtd' as const, month: period.month ?? undefined };
  const key = target ? JSON.stringify(query) : null;
  const orgKey = target && mayReadContracts ? 'org' : null;
  const isClose = view === 'close';
  const isContracts = view === 'contracts';
  const isHistory = view === 'history';

  const report = useRequest(key, (signal) => getFinOpsChargeback(query, { signal }));
  const series = useRequest(isClose || isHistory ? key : null, (signal) =>
    getSeries(['spend_by_child', 'vendors_by_child'], query, signal),
  );
  const usage = useRequest(isClose ? key : null, (signal) =>
    getUsageAnalytics({ ...query, childPageSize: 1 }, { signal }),
  );
  const digest = useRequest(isClose || isHistory ? key : null, (signal) =>
    getFinOpsDigestPreview(query, { signal }),
  );
  const locks = useRequest(orgKey, (signal) => listPeriodLocks({ signal }));
  const commitments = useRequest(isContracts ? orgKey : null, (signal) =>
    listCommitments(undefined, { signal }),
  );
  const rateCards = useRequest(isContracts ? orgKey : null, (signal) =>
    listRateCards(undefined, { signal }),
  );

  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [removing, setRemoving] = useState<EnrichedCommitmentPool | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const handleExport = useCallback(
    async (url: string, fallbackFilename: string, openInNewTab?: boolean) => {
      setExportError(null);
      setExporting(true);
      try {
        const result = await downloadExportFile(url, fallbackFilename, { openInNewTab });
        if (!result.ok) {
          setExportError(result.error);
        }
      } finally {
        setExporting(false);
      }
    },
    [],
  );

  useEffect(() => {
    setExportError(null);
  }, [key, view]);

  const data = report.data as ChargebackReportWithMeta | null;
  const reportHealth = getTelemetryUnavailableState(data);
  const usageHealth = getTelemetryUnavailableState(usage.data);
  const zone = data?.timezone;
  const today = getTodayDateKeyInTz(zone);
  const month = period.month || data?.billingPeriodStart.slice(0, 7) || '';
  const monthName = month ? formatMonthNameOnly(month) : 'This month';
  const endsOn = month ? getBillingMonthEndDateKey(month, capabilities.billingCycleStartDay ?? 1) : null;
  const lock = locks.data?.find((p) => p.billingMonth === month) ?? null;
  const isLockedFromReport = Boolean(
    data?.isClosedSnapshot || data?.snapshotUsed || data?.lockedDisplayCurrency,
  );
  const step = monthCloseStep(lock?.status === 'locked' || isLockedFromReport, today, endsOn);
  const locksKnown = mayReadContracts && locks.data !== null;
  const lockedCurrency = useMemo(() => resolveChargebackCurrency(data, lock), [data, lock]);
  const remaining = useMemo(
    () => (data && target ? resolveChargebackRemaining(data, target.scopeType, tree) : null),
    [data, target, tree],
  );

  const rows = useMemo(
    () => (data && target ? costCentresOf(data, target, series.data, step === 'collecting' ? digest.data : null) : []),
    [data, target, series.data, digest.data, step, colorVersion],
  );

  const canRebalance = useMemo(() => {
    if (!isOrgAdmin) return false;
    const units = tree?.organizations[0]?.businessUnits ?? [];
    const capped = (n: { active: boolean; policy: { monthlyUncapped?: boolean } }) => n.active && !n.policy.monthlyUncapped;
    return units.filter(capped).length >= 2 || units.flatMap((b) => b.teams).filter(capped).length >= 2;
  }, [isOrgAdmin, tree]);

  const billingCsv = target ? buildUsageExportCsvUrl(query) : undefined;
  const focusCsv = target ? buildFocusExportCsvUrl(query) : undefined;
  const executiveReportUrl = target ? buildExecutiveReportUrl({ format: 'html', ...query }) : undefined;
  const exportItems: MenuItem[] = target
    ? [
        {
          id: 'focus-csv',
          label: 'Download FOCUS 1.2 CSV',
          hint: data && !reportHealth.unavailable ? `${data.summary.totalFocusRows.toLocaleString('en-US')} FinOps Foundation FOCUS 1.2 rows` : 'FinOps Foundation FOCUS 1.2 rows',
          disabled: exporting,
          onSelect: () => focusCsv && void handleExport(focusCsv, 'focus-1.2.csv'),
        },
        {
          id: 'billing-csv',
          label: 'Download billing CSV',
          hint: 'Spend and savings summary by business unit or team',
          disabled: exporting,
          onSelect: () => billingCsv && void handleExport(billingCsv, 'billing-summary.csv'),
        },
        ...(mayReadContracts
          ? [
              {
                id: 'executive-report',
                label: 'Open printable report',
                hint: 'Monthly summary formatted for finance close',
                disabled: exporting,
                onSelect: () => executiveReportUrl && void handleExport(executiveReportUrl, 'executive-report.html', true),
              },
            ]
          : []),
      ]
    : [];

  const spent = data?.summary.totalActualSpendUsd ?? 0;
  const left = remaining ? remaining.remainingUsd : 0;
  const centres = rows.length;
  const closed = step === 'closed';
  const fmt = (usd: number) => formatChargebackMoney(usd, lockedCurrency);
  const headline = closed
    ? `${monthName} is closed`
    : !locksKnown
      ? `${monthName} (in progress)`
      : step === 'review'
        ? `${monthName} is ready to close`
        : `${monthName} is open until ${formatHumanDate(endsOn, zone)}`;

  return (
    <div className="space-y-[18px]" data-testid="chargeback-page">
      <PageBar
        title="Chargeback"
        scope="months"
        actions={
          <>
            {exportItems.length > 0 ? (
              <MenuButton
                label="Export"
                leadIcon={Download}
                items={exportItems}
                align="right"
                testId="chargeback-export-menu"
              />
            ) : null}
            {data && !reportHealth.unavailable && isOrgAdmin && locksKnown && step === 'review' ? (
              <button type="button" data-testid="btn-close-month" onClick={() => setDialog('close')} className="ledger-btn-primary">
                Close {monthName}
              </button>
            ) : null}
            {data && isOrgAdmin && closed ? (
              <button type="button" data-testid="btn-reopen-month" onClick={() => setDialog('close')} className="ledger-btn-secondary">
                Reopen {monthName}
              </button>
            ) : null}
          </>
        }
      />

      <ViewTabs page="chargeback" views={views} active={view} params={route.params} />

      {exportError ? (
        <ExportErrorBanner
          message={exportError}
          onDismiss={() => setExportError(null)}
          testId="chargeback-export-error"
        />
      ) : null}

      {!target && treeError ? (
        <LoadError what="Organization hierarchy" detail={treeError} onRetry={() => void reloadTree()} />
      ) : report.error && !data ? (
        <LoadError what="Chargeback" detail={report.error} onRetry={report.reload} />
      ) : !data || !target ? (
        <>
          {isClose ? <Skeleton className="h-[52px] w-full max-w-[520px]" /> : null}
          <Grid>
            {(isClose ? [12, 7, 5, 12] : [12, 12]).map((span, i) => (
              <Card key={i} span={span as 5 | 7 | 12} label="Loading">
                <Skeleton className={isClose && i === 0 ? 'h-[52px] w-full' : 'h-[250px] w-full'} />
              </Card>
            ))}
          </Grid>
        </>
      ) : (
        <div className="space-y-[18px]">
          {report.error ? (
            <LoadError what="Latest chargeback figures" detail={report.error} onRetry={report.reload} />
          ) : null}
          <div
            aria-busy={report.loading}
            className={
              report.loading || report.error
                ? 'space-y-[18px] opacity-60 transition-opacity'
                : 'space-y-[18px] transition-opacity'
            }
          >
          {isClose ? (
            reportHealth.unavailable ? (
              <UsageUnavailableBanner
                title={reportHealth.title}
                detail={reportHealth.detail}
                onRetry={report.reload}
                testId="chargeback-usage-unavailable"
              />
            ) : (
            <>
              {reportHealth.partial ? (
                <UsageUnavailableBanner
                  title={reportHealth.title}
                  detail={reportHealth.detail}
                  onRetry={report.reload}
                  testId="chargeback-usage-degraded"
                />
              ) : null}
              <Outlook
                icon={closed ? FileCheck2 : step === 'review' && locksKnown ? CalendarCheck : FileSpreadsheet}
                tone={closed ? 'good' : 'blue'}
                title={headline}
                detail={
                  <>
                    <b
                      data-testid="chargeback-month-total"
                      data-total-usd={spent}
                      title={formatChargebackUsdSubtitle(spent, lockedCurrency, 2) ?? undefined}
                      className="font-mono-tabular"
                    >
                      {formatChargebackExactMoney(spent, lockedCurrency, capabilities.displayCurrency, capabilities.exchangeRateToUsd)}
                    </b>{' '}
                    spent{target.scopeType !== 'org' ? '' : centres === 1 ? ' across 1 cost center' : ` across ${centres.toLocaleString('en-US')} cost centers`}
                    {remaining?.hasRemaining ? (
                      <>
                        , <b data-testid="chargeback-month-remaining" className="font-mono-tabular">{fmt(Math.abs(left))}</b> {left >= 0 ? 'remaining' : 'over budget'}
                      </>
                    ) : null}
                    .{scope?.scopeType === 'user' ? ` Showing ${data.scope.scopeName} (chargeback statements apply to business units and teams).` : ''}
                    {remaining?.buCapsExceedOrgCap && remaining.orgCapUsd !== null ? (
                      <span data-testid="chargeback-org-cap-note" className="mt-0.5 block text-small text-muted">
                        Business unit caps add up to {fmt(data.summary.totalEffectiveBudgetUsd)}, which is {fmt(remaining.overOrgCapByUsd)} more than the {fmt(remaining.orgCapUsd)} organization cap.
                      </span>
                    ) : null}
                  </>
                }
                action={
                  locksKnown ? (
                    <span data-testid="chargeback-period-status">
                      <Chip tone={closed ? 'good' : 'blue'}>{closed ? 'Closed' : 'Open'}</Chip>
                    </span>
                  ) : undefined
                }
              />

              <Grid>
                {locksKnown && endsOn ? (
                  <MonthEndSteps
                    step={step}
                    month={month}
                    endsOn={endsOn}
                    today={today}
                    startDay={capabilities.billingCycleStartDay ?? 1}
                    lock={lock}
                    lockedCurrency={lockedCurrency}
                    timezone={zone}
                  />
                ) : null}
                <BudgetCard
                  rows={rows}
                  report={data}
                  finished={step !== 'collecting'}
                  loading={series.loading && !series.data}
                  currencyOverride={lockedCurrency}
                  remainingSummary={remaining ?? undefined}
                />
                <ShareCard
                  rows={rows}
                  report={data}
                  series={series}
                  scopeType={target.scopeType}
                  monthName={monthName}
                  currencyOverride={lockedCurrency}
                />
                <StatementCard
                  rows={rows}
                  report={data}
                  finished={step !== 'collecting'}
                  mayAdjust={can.canManageOrgAndBus}
                  canRebalance={canRebalance}
                  downloadHref={billingCsv}
                  onDownload={billingCsv ? () => void handleExport(billingCsv, 'billing-summary.csv') : undefined}
                  series={series.data}
                  tree={tree}
                  target={target}
                  month={period.month}
                  currencyOverride={lockedCurrency}
                />
                {usage.data && !usageHealth.unavailable ? (
                  <BillingMatchCard data={usage.data} testId="chargeback-billing-match" />
                ) : null}
                <FocusCard report={data} currencyOverride={lockedCurrency} />
              </Grid>
            </>
            )
          ) : isContracts ? (
            <>
              {reportHealth.unavailable || reportHealth.partial ? (
                <UsageUnavailableBanner
                  title={reportHealth.title}
                  detail={reportHealth.detail}
                  onRetry={report.reload}
                  testId="chargeback-contracts-unavailable"
                />
              ) : null}
              <Grid>
                {!reportHealth.unavailable ? (
                  <DiscountCoverageCard
                    report={data}
                    commitments={commitments}
                    scopeType={target.scopeType}
                    mayEditCommitments={isOrgAdmin}
                    onAddCommitment={isOrgAdmin ? () => setDialog('commitment') : undefined}
                    currencyOverride={lockedCurrency}
                  />
                ) : null}
                {mayReadContracts ? (
                  <>
                    <CommitmentsCard request={commitments} mayEdit={isOrgAdmin} onAdd={() => setDialog('commitment')} onRemove={setRemoving} />
                    <RateCardsCard request={rateCards} mayEdit={isOrgAdmin} onAdd={() => setDialog('rate-card')} />
                  </>
                ) : (
                  <Card
                    span={12}
                    icon={Handshake}
                    title="Organization contracts and rate cards"
                    finding="Commitment pools and custom rate cards are managed at the organization level."
                  >
                    <p className="text-small text-mid">
                      Ask an organization administrator or FinOps viewer to review committed spend pools and negotiated unit rates.
                    </p>
                  </Card>
                )}
              </Grid>
            </>
          ) : (
            <Grid>
              <ChargebackHistoryCard target={target} tree={tree} rows={rows} currentMonth={today.slice(0, 7)} />
              <VendorCard series={series} scopeType={target.scopeType} currencyOverride={lockedCurrency} />
              <SummaryMessageCard
                request={digest}
                report={data}
                maySend={maySend}
                target={target}
                month={period.month}
                finished={step !== 'collecting'}
                currencyOverride={lockedCurrency}
              />
            </Grid>
          )}
          </div>
        </div>
      )}

      {dialog === 'close' && month ? (
        <PeriodCloseDialog
          billingMonth={month}
          currentlyClosed={closed}
          displayCurrency={capabilities.displayCurrency ?? 'USD'}
          exchangeRateToUsd={capabilities.exchangeRateToUsd || 1}
          onClose={() => setDialog(null)}
          onCompleted={() => {
            locks.reload();
            report.reload();
          }}
        />
      ) : null}
      {dialog === 'commitment' ? <AddCommitmentDialog onClose={() => setDialog(null)} onSaved={commitments.reload} /> : null}
      {removing ? <DeleteCommitmentDialog commitment={removing} onClose={() => setRemoving(null)} onDeleted={commitments.reload} /> : null}
      {dialog === 'rate-card' ? (
        <AddRateCardDialog
          onClose={() => setDialog(null)}
          onSaved={() => {
            rateCards.reload();
            report.reload();
          }}
        />
      ) : null}
    </div>
  );
}
