import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BillingPeriodClosure,
  ChargebackReportResponse,
  CostCenterBvaRow,
  DisplayCurrency,
  FinOpsDigestPayload,
} from '@agy/shared';
import { Check, Copy } from 'lucide-react';
import {
  buildExecutiveReportUrl,
  buildFocusExportCsvUrl,
  buildUsageExportCsvUrl,
  getFinOpsChargeback,
  getFinOpsDigestPreview,
  listCommitments,
  listPeriodLocks,
  listRateCards,
  type EnrichedCommitmentPool,
  type EnrichedRateCardEntry,
  type ListCommitmentsResponse,
} from '../api/client';
import { ChargebackDetailsSection } from '../components/chargeback/ChargebackDetailsSection';
import {
  AddCommitmentDialog,
  AddRateCardDialog,
  DeleteCommitmentDialog,
  PeriodCloseDialog,
  RebalanceBudgetDialog,
} from '../components/chargeback/ChargebackDialogs';
import {
  formatExactMoney,
  formatHumanDate,
  formatMonthNameOnly,
  formatSummaryMoney,
  formatTableMoney,
  getBillingMonthEndDateKey,
  getTodayDateKeyInTz,
} from '../components/finops/finopsFormat';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { EmptyNote, LoadError, PageHeader, Section, Skeleton, Stat, linkClass } from '../components/ui/Page';
import { ScopeBar, usePeriod, useScope } from '../components/ui/ScopeBar';
import { Link, useRoute } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatPercent, formatUsdSubtitle } from '../utils/format';

function describeRowStatus(
  row: CostCenterBvaRow,
  hasSpend: boolean,
): { label: string; tone: 'bad' | 'watch' | 'plain' } | null {
  if (!hasSpend) return null;
  if (row.utilizationPct === null && row.effectiveBudgetUsd === 0) {
    return { label: 'No cap', tone: 'plain' };
  }
  if (row.allocationHealth === 'constrained') {
    return { label: 'Near limit', tone: 'bad' };
  }
  if (row.allocationHealth === 'under_utilized') {
    return { label: 'Under-used', tone: 'watch' };
  }
  // Balanced rows stay clean with no redundant "Healthy" mark.
  return null;
}

export function ChargebackPage() {
  const { route, setParams } = useRoute();
  const { tree, role, buId, teamId, can, capabilities, reloadTree } = useSession();
  const scope = useScope();
  const period = usePeriod();

  // Monthly chargeback never uses rolling ranges; clean a stray sticky `range` param without triggering a refetch.
  useEffect(() => {
    if (route.params.range) {
      setParams({ range: undefined }, { replace: true });
    }
  }, [route.params.range, setParams]);

  const effectiveMonth = period.month;

  // Chargeback API accepts org, bu, or team (never user).
  const cbTarget = useMemo<{ scopeType: 'org' | 'bu' | 'team'; scopeId: string } | null>(() => {
    if (!scope || !tree) return null;
    if (scope.scopeType === 'org' || scope.scopeType === 'bu' || scope.scopeType === 'team') {
      return { scopeType: scope.scopeType, scopeId: scope.scopeId };
    }
    if (role === 'team_manager' && teamId) return { scopeType: 'team', scopeId: teamId };
    if (role === 'bu_admin' && buId) return { scopeType: 'bu', scopeId: buId };
    const orgId = tree.organizations[0]?.orgId;
    return orgId ? { scopeType: 'org', scopeId: orgId } : null;
  }, [scope, tree, role, buId, teamId]);

  const isOrgAdmin = role === null || role === 'org_admin';
  const canReadOrgFinopsAdmin =
    role === null || role === 'org_admin' || role === 'bu_admin' || role === 'finops_viewer';
  const canSendDigest = role === null || role === 'org_admin' || role === 'bu_admin';

  const displayCurrency: DisplayCurrency = capabilities.displayCurrency ?? 'USD';
  const exchangeRateToUsd =
    typeof capabilities.exchangeRateToUsd === 'number' &&
    Number.isFinite(capabilities.exchangeRateToUsd) &&
    capabilities.exchangeRateToUsd > 0
      ? capabilities.exchangeRateToUsd
      : 1;

  const [report, setReport] = useState<ChargebackReportResponse | null>(null);
  const [digest, setDigest] = useState<FinOpsDigestPayload | null>(null);
  const [periodLocks, setPeriodLocks] = useState<BillingPeriodClosure[]>([]);
  const [commitmentsData, setCommitmentsData] = useState<ListCommitmentsResponse | null>(null);
  const [rateCards, setRateCards] = useState<EnrichedRateCardEntry[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [copiedChecksum, setCopiedChecksum] = useState(false);

  // Dialog states
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [rebalanceOpen, setRebalanceOpen] = useState(false);
  const [addCommitOpen, setAddCommitOpen] = useState(false);
  const [deleteCommitTarget, setDeleteCommitTarget] = useState<EnrichedCommitmentPool | null>(null);
  const [addRateOpen, setAddRateOpen] = useState(false);

  const cbScopeType = cbTarget?.scopeType;
  const cbScopeId = cbTarget?.scopeId;

  // Single load per visit: each endpoint fires strictly ONCE per scope/month.
  useEffect(() => {
    if (!cbScopeType || !cbScopeId) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const reqReport = getFinOpsChargeback(
      {
        scopeType: cbScopeType,
        scopeId: cbScopeId,
        range: 'mtd',
        month: effectiveMonth ?? undefined,
      },
      { signal: controller.signal },
    );
    const reqDigest = getFinOpsDigestPreview(
      {
        scopeType: cbScopeType,
        scopeId: cbScopeId,
        range: 'mtd',
        month: effectiveMonth ?? undefined,
      },
      { signal: controller.signal },
    ).catch(() => null);

    const reqLocks = canReadOrgFinopsAdmin
      ? listPeriodLocks().catch(() => [] as BillingPeriodClosure[])
      : Promise.resolve([] as BillingPeriodClosure[]);
    const reqCommits = canReadOrgFinopsAdmin
      ? listCommitments().catch(() => null)
      : Promise.resolve(null);
    const reqRates = canReadOrgFinopsAdmin
      ? listRateCards().catch(() => [] as EnrichedRateCardEntry[])
      : Promise.resolve([] as EnrichedRateCardEntry[]);

    Promise.all([reqReport, reqDigest, reqLocks, reqCommits, reqRates])
      .then(([cb, dg, locks, commits, cards]) => {
        if (controller.signal.aborted) return;
        setReport(cb);
        setDigest(dg);
        setPeriodLocks(locks);
        setCommitmentsData(commits);
        setRateCards(cards);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Chargeback data could not be loaded.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [cbScopeType, cbScopeId, effectiveMonth, canReadOrgFinopsAdmin, reloadTick]);

  const handleRefresh = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  const activeBillingMonth = effectiveMonth || report?.billingPeriodStart.slice(0, 7) || '';
  const currentLock = useMemo(
    () => periodLocks.find((p) => p.billingMonth === activeBillingMonth) ?? null,
    [periodLocks, activeBillingMonth],
  );
  const isPeriodClosed = currentLock?.status === 'locked';

  // Period close is offered ONLY after the full billing month has ended (e.g. December closes from 1 January).
  const billingMonthEndDateKey = useMemo(
    () =>
      activeBillingMonth
        ? getBillingMonthEndDateKey(activeBillingMonth, capabilities.billingCycleStartDay ?? 1)
        : null,
    [activeBillingMonth, capabilities.billingCycleStartDay],
  );
  const periodHasEnded = useMemo(() => {
    if (!billingMonthEndDateKey) return false;
    const todayKey = getTodayDateKeyInTz(report?.timezone);
    return todayKey >= billingMonthEndDateKey;
  }, [billingMonthEndDateKey, report?.timezone]);

  const monthNameOnly = activeBillingMonth ? formatMonthNameOnly(activeBillingMonth) : 'this month';
  const closeAvailableDate = billingMonthEndDateKey
    ? formatHumanDate(billingMonthEndDateKey, report?.timezone)
    : null;

  const canRebalance = useMemo(() => {
    if (!isOrgAdmin || !tree) return false;
    const bus = (tree.organizations[0]?.businessUnits ?? []).filter(
      (b) => b.active && !b.policy.monthlyUncapped,
    );
    const teams = (tree.organizations[0]?.businessUnits ?? []).flatMap((b) =>
      b.teams.filter((t) => t.active && !t.policy.monthlyUncapped),
    );
    return bus.length >= 2 || teams.length >= 2;
  }, [isOrgAdmin, tree]);

  const exportItems = useMemo<MenuItem[]>(() => {
    if (!cbScopeType || !cbScopeId) return [];
    const items: MenuItem[] = [
      {
        id: 'focus-csv',
        label: 'Download FOCUS 1.2 CSV',
        hint: report
          ? `${report.summary.totalFocusRows.toLocaleString('en-US')} FinOps Foundation FOCUS 1.2 rows`
          : 'Normalized FinOps Foundation FOCUS 1.2 rows',
        href: buildFocusExportCsvUrl({
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: 'mtd',
          month: effectiveMonth ?? undefined,
        }),
      },
      {
        id: 'billing-csv',
        label: 'Download billing CSV',
        hint: 'Spend and savings summary by unit or team',
        href: buildUsageExportCsvUrl({
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: 'mtd',
          month: effectiveMonth ?? undefined,
        }),
      },
    ];
    if (canReadOrgFinopsAdmin) {
      items.push({
        id: 'executive-report',
        label: 'Open printable report',
        hint: 'Monthly summary formatted for finance close',
        href: buildExecutiveReportUrl({
          format: 'html',
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: 'mtd',
          month: effectiveMonth ?? undefined,
        }),
      });
    }
    return items;
  }, [cbScopeType, cbScopeId, effectiveMonth, report, canReadOrgFinopsAdmin]);

  const fmtSummary = (usd: number) => formatSummaryMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtTable = (usd: number) => formatTableMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtExact = (usd: number) => formatExactMoney(usd, displayCurrency, exchangeRateToUsd);

  const hasSpend = Boolean(
    report &&
      (report.summary.totalActualSpendUsd > 0 ||
        report.costCenterRows.some((r) => r.activeUsers > 0)),
  );
  const showSeatComparison = Boolean(
    hasSpend &&
      report?.costCenterRows.some((r) => typeof r.paygVsSeatsSavingsUsd === 'number'),
  );

  // Last day included in the billing period (billingPeriodEnd is exclusive).
  const lastBilledDate = report?.billingPeriodEnd
    ? formatHumanDate(
        new Date(Date.parse(report.billingPeriodEnd) - 1).toISOString(),
        report.timezone,
      )
    : null;
  const firstBilledDate = report?.billingPeriodStart
    ? formatHumanDate(report.billingPeriodStart, report.timezone)
    : null;

  return (
    <div className="space-y-6" data-testid="chargeback-page">
      <PageHeader
        title="Chargeback"
        lede="Monthly spend by cost centre, budget variance, and exports for finance close."
        actions={
          <>
            {exportItems.length > 0 ? (
              <MenuButton label="Export" items={exportItems} testId="chargeback-export-menu" />
            ) : null}
            {/* Single primary button ONLY when viewing a finished month that is still open */}
            {report && isOrgAdmin && periodHasEnded && !isPeriodClosed ? (
              <button
                type="button"
                data-testid="btn-close-month"
                onClick={() => setCloseDialogOpen(true)}
                className="ledger-btn-primary"
              >
                Close {monthNameOnly}
              </button>
            ) : null}
            {report && isOrgAdmin && isPeriodClosed ? (
              <button
                type="button"
                data-testid="btn-reopen-month"
                onClick={() => setCloseDialogOpen(true)}
                className="ledger-btn-secondary"
              >
                Reopen {monthNameOnly}
              </button>
            ) : null}
          </>
        }
      />

      <ScopeBar periods="months" />

      {scope?.scopeType === 'user' && cbTarget ? (
        <p className="text-small text-muted">
          Monthly chargeback is tracked by unit and team. Showing{' '}
          <strong className="text-ink">{report?.scope.scopeName ?? 'organization'}</strong>.
        </p>
      ) : null}

      {!cbTarget || (loading && !report) ? (
        <div className="space-y-6 pt-2">
          <div className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
          <Skeleton className="h-64 w-full" />
        </div>
      ) : error && !report ? (
        <LoadError what="Chargeback" detail={error} onRetry={handleRefresh} />
      ) : report ? (
        <div className="space-y-8">
          {/* Top summary figures — exact month total with cents + data-total-usd */}
          <section
            aria-label="Monthly chargeback summary"
            className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-2">
                <p className="text-small text-mid">Total spend ({monthNameOnly})</p>
                <span
                  data-testid="chargeback-period-status"
                  className={cn(
                    'text-caption font-semibold',
                    isPeriodClosed ? 'text-positive' : 'text-mid',
                  )}
                >
                  {isPeriodClosed ? 'Closed' : 'Open'}
                </span>
              </div>
              <p
                data-testid="chargeback-month-total"
                data-total-usd={report.summary.totalActualSpendUsd}
                title={formatUsdSubtitle(report.summary.totalActualSpendUsd, 2) ?? undefined}
                className="mt-0.5 font-mono-tabular text-title font-semibold text-ink"
              >
                {fmtExact(report.summary.totalActualSpendUsd)}
              </p>
              <p className="mt-0.5 text-small text-muted">
                {!hasSpend
                  ? 'No spend recorded in this month'
                  : report.summary.unallocatedDirectVertexUsd > 0
                    ? `Includes ${fmtTable(report.summary.unallocatedDirectVertexUsd)} without a cost centre`
                    : `${firstBilledDate} to ${lastBilledDate}`}
              </p>
            </div>

            <Stat
              label="Effective budget"
              value={fmtSummary(report.summary.totalEffectiveBudgetUsd)}
              note={
                report.summary.totalTopUpsGrantedUsd > 0
                  ? `Base ${fmtSummary(report.summary.totalAllocatedBudgetUsd)} + ${fmtSummary(report.summary.totalTopUpsGrantedUsd)} extra budget`
                  : 'Base allocation (no extra budget granted)'
              }
            />

            <Stat
              label="Budget variance"
              value={
                hasSpend
                  ? `${report.summary.netVarianceUsd <= 0 ? '-' : '+'}${fmtSummary(Math.abs(report.summary.netVarianceUsd))}`
                  : 'No spend yet'
              }
              note={
                !hasSpend
                  ? 'Appears after the first spend'
                  : report.summary.netVarianceUsd <= 0
                    ? 'Under effective budget'
                    : 'Over effective budget'
              }
              tone={
                !hasSpend
                  ? 'plain'
                  : report.summary.netVarianceUsd <= 0
                    ? 'good'
                    : 'watch'
              }
            />

            <Stat
              label="Unused allocation"
              value={hasSpend ? fmtSummary(report.summary.strandedBudgetUsd) : 'No spend yet'}
              note={
                hasSpend
                  ? `${report.summary.underUtilizedCount} under-used · ${report.summary.constrainedCount} near limit`
                  : 'Appears after the first spend'
              }
            />
          </section>

          {/* Calm period close status line */}
          {canReadOrgFinopsAdmin ? (
            <div
              data-testid="period-close-note"
              className="flex flex-wrap items-center justify-between gap-3 text-small text-mid"
            >
              {isPeriodClosed ? (
                <div className="flex flex-wrap items-center gap-3">
                  <span>
                    <strong className="font-semibold text-ink">{monthNameOnly} is closed.</strong>{' '}
                    Currency frozen at {currentLock?.frozenCurrency ?? displayCurrency}
                    {currentLock && currentLock.frozenCurrency !== 'USD'
                      ? ` (${currentLock.frozenFxRate})`
                      : ''}
                    .
                  </span>
                  {currentLock?.exportSha256 ? (
                    <button
                      type="button"
                      data-testid="period-lock-sha256-badge"
                      aria-label={`Copy verification checksum ${currentLock.exportSha256}`}
                      onClick={() => {
                        if (typeof navigator !== 'undefined' && navigator.clipboard) {
                          void navigator.clipboard.writeText(currentLock.exportSha256 ?? '');
                        }
                        setCopiedChecksum(true);
                        window.setTimeout(() => setCopiedChecksum(false), 1800);
                      }}
                      className="inline-flex items-center gap-1.5 font-mono-tabular text-caption text-plot hover:underline"
                    >
                      {copiedChecksum ? (
                        <Check className="size-3.5 text-positive" aria-hidden="true" />
                      ) : (
                        <Copy className="size-3.5" aria-hidden="true" />
                      )}
                      {copiedChecksum
                        ? 'Checksum copied'
                        : `Checksum ${currentLock.exportSha256.slice(0, 12)}…`}
                    </button>
                  ) : null}
                </div>
              ) : !periodHasEnded && closeAvailableDate ? (
                <p>
                  {monthNameOnly} is still in progress and can be closed from{' '}
                  <strong className="font-medium text-ink">{closeAvailableDate}</strong>.
                </p>
              ) : (
                <p>
                  {monthNameOnly} has ended and is ready to close once finance checks are complete.
                </p>
              )}
            </div>
          ) : null}

          {/* Cost centre / unit table */}
          <Section
            title="Spend by cost centre"
            hint={`${firstBilledDate} to ${lastBilledDate} (${report.timezone}) · ${report.costCenterRows.length} ${report.costCenterRows.length === 1 ? 'cost centre' : 'cost centres'}`}
            action={
              canRebalance ? (
                <button
                  type="button"
                  data-testid="btn-open-rebalance-modal"
                  onClick={() => setRebalanceOpen(true)}
                  className="ledger-btn-secondary"
                >
                  Rebalance budget
                </button>
              ) : undefined
            }
            testId="cost-center-bva-table"
          >
            {report.costCenterRows.length === 0 ? (
              <EmptyNote
                title="No cost centres configured"
                body="Add cost centre codes to business units in Budgets to break down monthly spend for finance close."
                action={
                  <Link to={{ page: 'budgets' }} className={linkClass}>
                    Open Budgets
                  </Link>
                }
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-line bg-card">
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-body">
                    <thead>
                      <tr>
                        <th scope="col" className="ledger-th">
                          Cost centre
                        </th>
                        <th scope="col" className="ledger-th text-right">
                          Budget
                        </th>
                        <th scope="col" className="ledger-th text-right">
                          Extra budget
                        </th>
                        <th scope="col" className="ledger-th text-right">
                          Actual spend
                        </th>
                        <th scope="col" className="ledger-th text-right">
                          Variance
                        </th>
                        {showSeatComparison ? (
                          <th scope="col" className="ledger-th text-right">
                            Compared with seats
                          </th>
                        ) : null}
                        <th scope="col" className="ledger-th">
                          Status
                        </th>
                        {can.canManageOrgAndBus || can.canManageTeams ? (
                          <th scope="col" className="ledger-th text-right">
                            Cap
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {report.costCenterRows.map((row) => {
                        const status = describeRowStatus(row, hasSpend);
                        const isUncapped =
                          row.utilizationPct === null && row.effectiveBudgetUsd === 0;
                        return (
                          <tr
                            key={row.costCenter}
                            className="transition-colors hover:bg-surface-hover"
                          >
                            <td className="px-3.5 py-3">
                              <div className="whitespace-nowrap font-mono-tabular font-semibold text-ink">
                                {row.costCenter}
                              </div>
                              <div className="mt-0.5 text-small text-muted">
                                {row.buNames.join(', ')}
                              </div>
                            </td>

                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-ink">
                              {isUncapped ? (
                                <span className="font-sans text-small text-muted">No cap</span>
                              ) : (
                                <span
                                  title={formatUsdSubtitle(row.allocatedBudgetUsd, 0) ?? undefined}
                                >
                                  {fmtSummary(row.allocatedBudgetUsd)}
                                </span>
                              )}
                            </td>

                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                              {row.topUpsGrantedUsd > 0 ? (
                                <span
                                  title={formatUsdSubtitle(row.topUpsGrantedUsd, 0) ?? undefined}
                                >
                                  +{fmtSummary(row.topUpsGrantedUsd)}
                                </span>
                              ) : (
                                <span className="font-sans text-small text-muted">None</span>
                              )}
                            </td>

                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                              <div
                                title={formatUsdSubtitle(row.actualSpendUsd, 2) ?? undefined}
                                className="font-semibold text-ink"
                              >
                                {fmtTable(row.actualSpendUsd)}
                              </div>
                              {row.utilizationPct !== null ? (
                                <div className="mt-0.5 text-caption text-muted">
                                  {formatPercent(row.utilizationPct)} used
                                </div>
                              ) : null}
                            </td>

                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                              {!hasSpend || isUncapped ? (
                                <span className="font-sans text-small text-muted">No cap</span>
                              ) : (
                                <span
                                  title={formatUsdSubtitle(row.varianceUsd, 0) ?? undefined}
                                  className={cn(
                                    'font-medium',
                                    row.varianceUsd <= 0 ? 'text-positive' : 'text-status-alert',
                                  )}
                                >
                                  {row.varianceUsd <= 0 ? '-' : '+'}
                                  {fmtSummary(Math.abs(row.varianceUsd))}
                                </span>
                              )}
                            </td>

                            {showSeatComparison ? (
                              <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                                {typeof row.paygVsSeatsSavingsUsd === 'number' ? (
                                  <span
                                    title={
                                      formatUsdSubtitle(row.paygVsSeatsSavingsUsd, 0) ?? undefined
                                    }
                                    className={cn(
                                      'font-semibold',
                                      row.paygVsSeatsSavingsUsd >= 0
                                        ? 'text-positive'
                                        : 'text-status-alert',
                                    )}
                                  >
                                    {row.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}
                                    {fmtSummary(Math.abs(row.paygVsSeatsSavingsUsd))}
                                  </span>
                                ) : (
                                  <span className="font-sans text-small text-muted">Not set</span>
                                )}
                              </td>
                            ) : null}

                            <td className="whitespace-nowrap px-3.5 py-3 text-small">
                              {status ? (
                                <span
                                  className={cn(
                                    'font-medium',
                                    status.tone === 'bad' && 'text-status-blocked',
                                    status.tone === 'watch' && 'text-status-alert',
                                    status.tone === 'plain' && 'text-muted',
                                  )}
                                >
                                  {status.label}
                                </span>
                              ) : null}
                            </td>

                            {can.canManageOrgAndBus || can.canManageTeams ? (
                              <td className="whitespace-nowrap px-3.5 py-3 text-right">
                                <Link to={{ page: 'budgets' }} className={cn(linkClass, 'text-small')}>
                                  Adjust
                                </Link>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </Section>

          {/* Commitments, Rate cards, Monthly summary message, FOCUS 1.2 preview */}
          <ChargebackDetailsSection
            report={report}
            digest={digest}
            commitmentsData={commitmentsData}
            rateCards={rateCards}
            canReadOrgFinopsAdmin={canReadOrgFinopsAdmin}
            isOrgAdmin={isOrgAdmin}
            canSendDigest={canSendDigest}
            cbScopeType={cbTarget.scopeType}
            cbScopeId={cbTarget.scopeId}
            effectiveMonth={effectiveMonth}
            displayCurrency={displayCurrency}
            exchangeRateToUsd={exchangeRateToUsd}
            onOpenAddCommitment={() => setAddCommitOpen(true)}
            onOpenDeleteCommitment={(pool) => setDeleteCommitTarget(pool)}
            onOpenAddRateCard={() => setAddRateOpen(true)}
          />
        </div>
      ) : null}

      {/* Dialogs */}
      {closeDialogOpen && activeBillingMonth ? (
        <PeriodCloseDialog
          billingMonth={activeBillingMonth}
          currentlyClosed={isPeriodClosed}
          displayCurrency={displayCurrency}
          exchangeRateToUsd={exchangeRateToUsd}
          onClose={() => setCloseDialogOpen(false)}
          onCompleted={handleRefresh}
        />
      ) : null}

      {rebalanceOpen ? (
        <RebalanceBudgetDialog
          tree={tree}
          displayCurrency={displayCurrency}
          exchangeRateToUsd={exchangeRateToUsd}
          onClose={() => setRebalanceOpen(false)}
          onApplied={() => {
            void reloadTree();
            handleRefresh();
          }}
        />
      ) : null}

      {addCommitOpen ? (
        <AddCommitmentDialog
          onClose={() => setAddCommitOpen(false)}
          onSaved={handleRefresh}
        />
      ) : null}

      {deleteCommitTarget ? (
        <DeleteCommitmentDialog
          commitment={deleteCommitTarget}
          onClose={() => setDeleteCommitTarget(null)}
          onDeleted={handleRefresh}
        />
      ) : null}

      {addRateOpen ? (
        <AddRateCardDialog
          onClose={() => setAddRateOpen(false)}
          onSaved={handleRefresh}
        />
      ) : null}
    </div>
  );
}
