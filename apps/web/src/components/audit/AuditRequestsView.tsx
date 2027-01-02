import { useEffect, useMemo, useState } from 'react';
import {
  countOf,
  describeRecordDays,
  type TopUpRequest,
  type TopUpStatus,
  type TopupsByDaySeries,
  type UserRole,
} from '@agy/shared';
import { ChartColumn, CircleCheckBig, Clock, Download, ShieldCheck, Wallet } from 'lucide-react';
import {
  ApiError,
  buildTopUpsExportCsvUrl,
  getPaginatedUsers,
  getTopUpsPage,
} from '../../api/client';
import { getSeries } from '../../api/series';
import { decideTopUpRequest, withdrawTopUpRequest } from '../../api/topups';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatDisplayCurrency } from '../../utils/format';
import { downloadExportFile } from '../costs/costsUtils';
import { ExportErrorBanner } from '../costs/parts';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../TopUpDrawer';
import { DeclineDialog } from '../inbox/DecisionDialogs';
import { BarList, Legend } from '../ui/Bars';
import { Callout } from '../ui/Callout';
import { Card, Grid } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { DonutList } from '../ui/DonutList';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { ColumnChart } from '../viz';
import { AuditTopRow, DateRangeInputs, FilterRow, FilterSelect, RefreshButton, UnitFilter } from './AuditControls';
import { DayChartCard } from './DayChartCard';
import { RequestsTable } from './RequestsTable';
import { TimelineSkeleton } from './Timeline';
import {
  belongsToSelectedUnit,
  customAuditWindow,
  longDay,
  seriesWindowParams,
  shortDay,
} from './auditUtils';
import { useAuditFilters, usePage } from './useAuditFilters';

const STATUSES: ReadonlyArray<{ id: TopUpStatus; label: string; color: string }> = [
  { id: 'approved', label: 'Approved', color: 'var(--good-fill)' },
  { id: 'rejected', label: 'Declined', color: 'var(--bad-fill)' },
  { id: 'pending', label: 'Pending', color: 'var(--viz-1)' },
  { id: 'expired', label: 'Expired', color: 'var(--viz-0)' },
];

const LATENCY_BUCKET_ORDER: ReadonlyArray<{ serverKey: string; label: string }> = [
  { serverKey: '< 1h', label: 'Under 1 hour' },
  { serverKey: '1h - 4h', label: '1 to 4 hours' },
  { serverKey: '4h - 24h', label: '4 to 24 hours' },
  { serverKey: '1d - 3d', label: '1 to 3 days' },
  { serverKey: '> 3d', label: 'Over 3 days' },
];

export type TopupChartMetric = 'count' | 'volume';

/** Normalizes server-aggregated decision latency buckets into the 5 canonical buckets. */
export function normalizeDecisionLatencyBuckets(
  buckets: TopupsByDaySeries['decisionLatencyBuckets'],
): Array<{ id: string; label: string; value: number; display: string }> {
  const byKey = new Map(buckets.map((b) => [b.label.trim(), b.count]));
  return LATENCY_BUCKET_ORDER.map(({ serverKey, label }) => {
    const value = byKey.get(serverKey) ?? byKey.get(label) ?? 0;
    return { id: serverKey, label, value, display: value.toLocaleString('en-US') };
  });
}

/** Summarizes exact server status totals in plain language. */
export function describeServerRequestResults(statusCounts: Readonly<Record<string, number>>): string | null {
  const waiting = statusCounts.pending ?? 0;
  const approved = (statusCounts.approved ?? 0) + (statusCounts.expired ?? 0);
  const rejected = statusCounts.rejected ?? 0;
  const decided = approved + rejected;
  if (decided === 0) {
    return waiting > 0 ? `**${waiting.toLocaleString('en-US')}** pending review; none decided yet.` : null;
  }
  if (approved === decided) return `All **${decided.toLocaleString('en-US')}** requests approved.`;
  return `**${approved.toLocaleString('en-US')} of ${decided.toLocaleString('en-US')}** requests approved.`;
}

/** Summarizes server decision latency buckets cleanly. */
export function describeServerLatencyFinding(
  buckets: ReadonlyArray<{ label: string; value: number }>,
): string | null {
  const total = buckets.reduce((sum, b) => sum + b.value, 0);
  if (total === 0) return null;
  let running = 0;
  const midpoint = total / 2;
  for (const bucket of buckets) {
    running += bucket.value;
    if (running >= midpoint) {
      return `Half of **${total.toLocaleString('en-US')}** decisions finish in **${bucket.label.toLowerCase()}**.`;
    }
  }
  return `**${total.toLocaleString('en-US')}** decided requests in this period.`;
}

/** Summarizes total requested vs approved dollar volume across the selected period. */
export function describeServerVolumeFinding(
  requestedUsd: readonly number[],
  approvedUsd: readonly number[],
): string | null {
  const totalRequested = requestedUsd.reduce((sum, v) => sum + v, 0);
  const totalApproved = approvedUsd.reduce((sum, v) => sum + v, 0);
  if (totalRequested <= 0 && totalApproved <= 0) return null;
  const pct = totalRequested > 0 ? Math.round((totalApproved / totalRequested) * 100) : 0;
  return `**${formatDisplayCurrency(totalApproved)}** approved of **${formatDisplayCurrency(totalRequested)}** requested (${pct}%).`;
}

function formatRequestDelta(req: TopUpRequest): string {
  const usd = req.approvedUsd ?? req.requestedUsd;
  const isDaily = req.targetPeriod === 'daily' || (req.scopeType === 'user' && req.targetPeriod !== 'monthly');
  return `+${formatDisplayCurrency(usd)}${isDaily ? '/day' : ''}`;
}

export function AuditRequestsView() {
  const { access, role, can, userId, email, buId, teamId, tree, reloadTree, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const filters = useAuditFilters('all');
  const { q, range, day, unitId, timeZone, fromDate, toDate, setFromDate, setToDate, clearDates } = filters;
  const status = STATUSES.find((s) => s.id === filters.status)?.id ?? null;

  const isReadOnly = role === 'finops_viewer' || role === 'security_auditor';
  const canViewSeries = role !== 'developer' && role !== 'security_auditor';
  const canRequest = !isReadOnly && role !== null;
  const canIssueEmergency = can.canIssueEmergencyTopUp;

  const [chartMetric, setChartMetric] = useState<TopupChartMetric>('count');
  const [pageSize, setPageSize] = useState(25);
  const filterKey = JSON.stringify([q, status, range, day, unitId, fromDate, toDate]);
  const [page, setPage] = usePage(filterKey);

  const effectiveBounds = useMemo(
    () => customAuditWindow(range, day, timeZone, fromDate, toDate),
    [range, day, timeZone, fromDate, toDate],
  );
  const seriesParams = useMemo(
    () => ({
      ...seriesWindowParams(range, fromDate, toDate),
      ...(unitId ? { scopeType: 'bu' as const, scopeId: unitId } : {}),
    }),
    [range, fromDate, toDate, unitId],
  );

  const seriesLoad = useLoad(
    canViewSeries && filters.ready
      ? `topups-series:${JSON.stringify([seriesParams, timeZone])}`
      : null,
    (signal) => getSeries(['topups_by_day'], seriesParams, signal),
    'The budget requests summary could not be read.',
    true,
  );

  const paged = useLoad(
    filters.ready
      ? JSON.stringify([status, q, day, effectiveBounds.from, effectiveBounds.to, page, pageSize])
      : null,
    (signal) =>
      getTopUpsPage(
        {
          status: status ?? undefined,
          search: q.trim() || undefined,
          day: day ?? undefined,
          from: effectiveBounds.from,
          to: effectiveBounds.to,
          page,
          pageSize,
        },
        { signal },
      ),
    'The budget requests could not be read.',
    true,
  );

  const list = paged;
  const total = paged.data?.total ?? 0;
  const rows = useMemo(
    () => (paged.data?.topups ?? []).filter((r) => belongsToSelectedUnit(r.scopeType, r.scopeId, unitId, tree)),
    [paged.data, unitId, tree],
  );

  const exportCsvHref = useMemo(
    () =>
      buildTopUpsExportCsvUrl({
        status: status ?? undefined,
        search: q.trim() || undefined,
        day: day ?? undefined,
        from: effectiveBounds.from,
        to: effectiveBounds.to,
      }),
    [status, q, day, effectiveBounds.from, effectiveBounds.to],
  );

  const [approveTarget, setApproveTarget] = useState<TopUpRequest | null>(null);
  const [approveNote, setApproveNote] = useState('');
  const [declineTarget, setDeclineTarget] = useState<TopUpRequest | null>(null);
  const [deciding, setDeciding] = useState(false);

  const [confirmTarget, setConfirmTarget] = useState<TopUpRequest | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revoking, setRevoking] = useState(false);
  const [topUpDrawerTarget, setTopUpDrawerTarget] = useState<TopUpDrawerTarget | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const [higherRoleByUserId, setHigherRoleByUserId] = useState<ReadonlyMap<string, UserRole>>(
    () => new Map(),
  );
  const [higherRolesLoading, setHigherRolesLoading] = useState(false);

  const needsHigherRoleLookup = useMemo(() => {
    if (role !== 'team_manager' && role !== 'bu_admin') return false;
    return rows.some((r) => {
      if (r.scopeType !== 'user') return false;
      const actionable =
        r.status === 'pending' ||
        (r.status === 'approved' && (!r.expiresAt || Date.parse(r.expiresAt) > Date.now()));
      if (!actionable) return false;
      const inlineRole = (r as TopUpRequest & { targetUserRole?: UserRole | null; userRole?: UserRole | null });
      return !inlineRole.targetUserRole && !inlineRole.userRole;
    });
  }, [role, rows]);

  useEffect(() => {
    if (!needsHigherRoleLookup) {
      setHigherRolesLoading(false);
      return;
    }
    const controller = new AbortController();
    setHigherRolesLoading(true);
    const reqs =
      role === 'team_manager'
        ? [
            getPaginatedUsers(
              { teamId: teamId ?? undefined, role: 'org_admin', page: 1, pageSize: 100 },
              { signal: controller.signal },
            ).catch(() => null),
            getPaginatedUsers(
              { teamId: teamId ?? undefined, role: 'bu_admin', page: 1, pageSize: 100 },
              { signal: controller.signal },
            ).catch(() => null),
          ]
        : [
            getPaginatedUsers(
              { buId: buId ?? undefined, role: 'org_admin', page: 1, pageSize: 100 },
              { signal: controller.signal },
            ).catch(() => null),
          ];

    Promise.all(reqs).then((results) => {
      if (controller.signal.aborted) return;
      const next = new Map<string, UserRole>();
      for (const res of results) {
        for (const u of res?.items ?? []) {
          next.set(u.userId, u.role);
        }
      }
      setHigherRoleByUserId(next);
      setHigherRolesLoading(false);
    });
    return () => controller.abort();
  }, [needsHigherRoleLookup, role, buId, teamId]);

  function reload() {
    seriesLoad.reload();
    paged.reload();
  }

  function openUnifiedDrawer(mode: 'request' | 'emergency') {
    const isBuAdmin = role === 'bu_admin';
    const isTeamManager = role === 'team_manager';
    const units = (tree?.organizations?.[0]?.businessUnits ?? []).filter(
      (b) => !isBuAdmin || !buId || b.buId === buId,
    );
    const firstTeam =
      isTeamManager && teamId
        ? units.flatMap((b) => b.teams).find((t) => t.teamId === teamId)
        : units[0]?.teams[0];

    setTopUpDrawerTarget({
      mode,
      allowScopePicker: true,
      scopeType: firstTeam ? 'team' : 'user',
      scopeId: firstTeam ? firstTeam.teamId : '',
      scopeName: firstTeam ? firstTeam.name : 'Select person or team…',
      requesterUserId: userId ?? undefined,
    });
  }

  async function handleConfirmApprove() {
    if (!approveTarget || deciding) return;
    const req = approveTarget;
    setDeciding(true);
    try {
      await decideTopUpRequest(req.requestId, {
        decision: 'approved',
        decisionNote: approveNote.trim() || undefined,
      });
      setApproveTarget(null);
      setApproveNote('');
      pushToast({
        variant: 'success',
        title: `Approved ${formatRequestDelta(req)} for ${req.scopeName}`,
        description: req.selfAdminOverride
          ? 'Recorded in the audit log as an org admin self-approval.'
          : 'The updated limit is now active.',
      });
      reload();
      refreshInbox();
      void reloadTree();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        setApproveTarget(null);
        pushToast({
          variant: 'info',
          title: 'Already resolved',
          description: 'Another administrator already acted on this request. The list has been refreshed.',
        });
        reload();
        refreshInbox();
      } else {
        pushToast({
          variant: 'error',
          title: 'Approval failed',
          description: err instanceof Error ? err.message : 'Try again in a moment.',
        });
      }
    } finally {
      setDeciding(false);
    }
  }

  async function handleConfirmDecline(reason: string) {
    if (!declineTarget || deciding) return;
    const req = declineTarget;
    setDeciding(true);
    try {
      await decideTopUpRequest(req.requestId, {
        decision: 'rejected',
        decisionNote: reason,
      });
      setDeclineTarget(null);
      pushToast({
        variant: 'success',
        title: `Declined the request for ${req.scopeName}`,
      });
      reload();
      refreshInbox();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        setDeclineTarget(null);
        pushToast({
          variant: 'info',
          title: 'Already resolved',
          description: 'Another administrator already acted on this request. The list has been refreshed.',
        });
        reload();
        refreshInbox();
      } else {
        pushToast({
          variant: 'error',
          title: 'Unable to decline request',
          description: err instanceof Error ? err.message : 'Try again in a moment.',
        });
      }
    } finally {
      setDeciding(false);
    }
  }

  async function handleConfirmCancelOrRevoke() {
    if (!confirmTarget) return;
    const req = confirmTarget;
    const isRevoke = req.status === 'approved';
    const isOwnPending =
      req.status === 'pending' &&
      (Boolean(req.canWithdraw) ||
        (userId !== null && req.requesterUserId === userId) ||
        (email !== null && req.requesterEmail.trim().toLowerCase() === email.trim().toLowerCase()));
    setRevoking(true);
    try {
      await withdrawTopUpRequest(req.requestId, revokeReason.trim() || undefined);
      setConfirmTarget(null);
      setRevokeReason('');
      pushToast({
        variant: isRevoke ? 'info' : 'success',
        title: isRevoke
          ? `Revoked ${formatRequestDelta(req)} grant for ${req.scopeName}`
          : isOwnPending
            ? `Withdrew request for ${req.scopeName}`
            : `Canceled request for ${req.scopeName}`,
        description: isRevoke
          ? 'The temporary budget top-up was removed immediately.'
          : 'The pending request was removed from the queue.',
      });
      reload();
      refreshInbox();
      if (isRevoke) void reloadTree();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: isRevoke ? 'Could not revoke grant' : isOwnPending ? 'Could not withdraw request' : 'Could not cancel request',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRevoking(false);
    }
  }

  const topupsSeries = seriesLoad.data?.topupsByDay ?? null;
  const days = topupsSeries?.days ?? [];
  const countSeries = useMemo(
    () =>
      topupsSeries
        ? [
            { id: 'approved', label: 'Approved', color: 'var(--good-fill)', values: topupsSeries.approvedCount },
            { id: 'rejected', label: 'Declined', color: 'var(--bad-fill)', values: topupsSeries.deniedCount },
            { id: 'pending', label: 'Pending', color: 'var(--viz-1)', values: topupsSeries.pendingCount },
          ]
        : [],
    [topupsSeries],
  );
  const byDayCount = useMemo(
    () => days.map((_, i) => countSeries.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)),
    [days, countSeries],
  );
  const volumeSeries = useMemo(
    () =>
      topupsSeries
        ? [
            { id: 'requested', label: 'Requested ($)', color: 'var(--viz-2)', values: topupsSeries.requestedUsd },
            { id: 'approved', label: 'Approved ($)', color: 'var(--good-fill)', values: topupsSeries.approvedUsd },
          ]
        : [],
    [topupsSeries],
  );

  const latencyBuckets = useMemo(
    () => (topupsSeries ? normalizeDecisionLatencyBuckets(topupsSeries.decisionLatencyBuckets) : []),
    [topupsSeries],
  );
  const decidedCount = latencyBuckets.reduce((sum, b) => sum + b.value, 0);
  const statusCounts = topupsSeries?.statusCounts ?? {};
  const totalSeriesCount = topupsSeries?.totalCount ?? 0;
  const waiting = statusCounts.pending ?? 0;
  const hasAnyFilter = filters.hasFilters || Boolean(fromDate || toDate);
  const isEmpty =
    topupsSeries !== null && totalSeriesCount === 0 && paged.data !== null && paged.data.total === 0 && !hasAnyFilter;
  const chartError =
    seriesLoad.error ?? (seriesLoad.data && !topupsSeries ? 'The budget requests summary could not be read.' : null);
  const selectedDayIdx = day ? days.indexOf(day) : -1;
  const confirmIsOwnPending = Boolean(
    confirmTarget &&
      confirmTarget.status === 'pending' &&
      (Boolean(confirmTarget.canWithdraw) ||
        (userId !== null && confirmTarget.requesterUserId === userId) ||
        (email !== null && confirmTarget.requesterEmail.trim().toLowerCase() === email.trim().toLowerCase())),
  );

  const metricToggle = (
    <Segmented
      label="Chart metric"
      testId="topups-chart-metric-toggle"
      options={[
        { id: 'count', label: 'Count', testId: 'topups-metric-count' },
        { id: 'volume', label: 'Dollar volume ($)', testId: 'topups-metric-volume' },
      ]}
      value={chartMetric}
      onChange={setChartMetric}
    />
  );

  return (
    <div className="space-y-[18px]" data-testid="audit-requests-view">
      <AuditTopRow filters={filters}>
        {access.role !== 'finops_viewer' ? (
          <Link to={{ page: 'inbox', params: { kind: 'request' } }} className={`${linkClass} whitespace-nowrap text-small`}>
            {waiting > 0 ? `${waiting.toLocaleString('en-US')} pending in Inbox` : 'Open Inbox'}
          </Link>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-label="Export CSV"
            data-testid="audit-requests-export-csv"
            disabled={exporting || total === 0}
            onClick={() => {
              if (exporting) return;
              setExporting(true);
              setExportError(null);
              void downloadExportFile(exportCsvHref, 'agy-budget-requests.csv').then((result) => {
                setExporting(false);
                if (!result.ok) setExportError(result.error);
              });
            }}
            className="ledger-btn-secondary"
          >
            <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            {exporting ? 'Exporting…' : 'Export'}
          </button>
          <RefreshButton loading={list.loading || seriesLoad.loading} onClick={reload} />
          {canRequest ? (
            <button
              type="button"
              data-testid="btn-new-topup-request"
              onClick={() => openUnifiedDrawer('request')}
              className="ledger-btn-secondary"
            >
              Request top-up
            </button>
          ) : null}
          {canIssueEmergency ? (
            <button
              type="button"
              data-testid="btn-emergency-topup"
              onClick={() => openUnifiedDrawer('emergency')}
              className="ledger-btn-primary"
            >
              Grant top-up
            </button>
          ) : null}
        </div>
      </AuditTopRow>

      {exportError ? (
        <ExportErrorBanner
          message={exportError}
          onDismiss={() => setExportError(null)}
          testId="audit-requests-export-error"
        />
      ) : null}

      <Grid>
        {isEmpty ? null : (
          <>
            {chartMetric === 'count' ? (
              <DayChartCard
                span={12}
                height={224}
                title="Requests by day"
                days={topupsSeries ? days : []}
                series={countSeries}
                selected={status}
                onSelect={(id) => filters.set({ status: id ?? undefined })}
                filters={filters}
                action={metricToggle}
                finding={topupsSeries ? describeRecordDays(days, byDayCount, 'request', 'requests') : null}
                info="Covers all requests in the selected period. Switch to Dollar volume ($) to compare requested vs. approved budget grants."
                loading={seriesLoad.loading}
                error={chartError}
                onRetry={seriesLoad.reload}
              />
            ) : (
              <Card
                span={12}
                wide
                icon={ChartColumn}
                title="Requested vs approved ($)"
                testId="topups-volume-chart-card"
                finding={
                  topupsSeries
                    ? describeServerVolumeFinding(topupsSeries.requestedUsd, topupsSeries.approvedUsd)
                    : null
                }
                info="Compares total budget requested against total budget approved each day across the entire selected period."
                action={metricToggle}
              >
                {chartError ? (
                  <LoadError what="Dollar volume" detail={chartError} onRetry={seriesLoad.reload} />
                ) : !topupsSeries ? (
                  <Skeleton className="h-[264px] w-full" />
                ) : (
                  <ColumnChart
                    label="Requested vs approved budget volume by day"
                    height={224}
                    x={days.map(shortDay)}
                    titles={days.map(longDay)}
                    series={volumeSeries}
                    format={(v) => formatDisplayCurrency(v)}
                    selected={selectedDayIdx >= 0 ? selectedDayIdx : null}
                    onSelect={(i) => filters.setDay(i === selectedDayIdx ? null : days[i])}
                    header={
                      <Legend
                        items={volumeSeries.map((s) => ({
                          label: s.label,
                          color: s.color,
                          display: formatDisplayCurrency(s.values.reduce((sum, v) => sum + v, 0)),
                        }))}
                      />
                    }
                    table={{
                      columns: ['Day', 'Requested ($)', 'Approved ($)'],
                      rows: days.map((d, i) => [
                        shortDay(d),
                        formatDisplayCurrency(topupsSeries.requestedUsd[i] ?? 0),
                        formatDisplayCurrency(topupsSeries.approvedUsd[i] ?? 0),
                      ]),
                    }}
                  />
                )}
              </Card>
            )}

            <Card
              span={6}
              icon={CircleCheckBig}
              title="Request outcomes"
              testId="topups-status-donut-card"
              finding={topupsSeries ? describeServerRequestResults(statusCounts) : null}
              info="Covers all requests in the selected period. Expired indicates a temporary budget top-up whose duration has ended."
            >
              {chartError ? (
                <LoadError what="Request outcomes" detail={chartError} onRetry={seriesLoad.reload} />
              ) : topupsSeries ? (
                totalSeriesCount === 0 ? (
                  <EmptyArt size="sm" scene="list" title="No requests in this period" />
                ) : (
                  <DonutList
                    size={142}
                    label="Budget requests by outcome"
                    parts={STATUSES.map((s) => ({ ...s, value: statusCounts[s.id] ?? 0 }))}
                    centre={
                      <>
                        <b className="font-mono-tabular text-title leading-6 font-semibold">
                          {totalSeriesCount.toLocaleString('en-US')}
                        </b>
                        <span className="text-caption text-muted">
                          {totalSeriesCount === 1 ? 'request' : 'requests'}
                        </span>
                      </>
                    }
                  />
                )
              ) : (
                <Skeleton className="h-[200px] w-full" />
              )}
            </Card>

            <Card
              span={6}
              icon={Clock}
              title="Decision time"
              testId="topups-decision-latency-card"
              finding={topupsSeries ? describeServerLatencyFinding(latencyBuckets) : null}
              info="Time elapsed from submission to approval or decline for decided requests in the selected period."
            >
              {chartError ? (
                <LoadError what="Decision latency" detail={chartError} onRetry={seriesLoad.reload} />
              ) : !topupsSeries ? (
                <Skeleton className="h-[200px] w-full" />
              ) : decidedCount === 0 ? (
                <EmptyArt size="sm" scene="list" title="No decided requests yet" />
              ) : (
                <div className="my-auto">
                  <BarList label="Decisions by review duration" items={latencyBuckets} />
                </div>
              )}
            </Card>
          </>
        )}

        <Card
          flush
          icon={Wallet}
          tone="plain"
          title="Budget requests"
          finding={
            list.data && total > 0
              ? `**${countOf(total, 'request', 'requests')}**${hasAnyFilter ? ' match' : ', newest first'}.`
              : null
          }
          info="Covers all budget requests across the selected date range."
        >
          {isEmpty ? null : (
            <FilterRow filters={filters}>
              <SearchBox
                value={q}
                onChange={(next) => filters.set({ q: next || undefined })}
                label="Search budget requests by user, scope, or reason"
                placeholder="User or reason…"
                className="sm:max-w-[200px]"
              />
              <FilterSelect
                label="Filter budget requests by status"
                value={status ?? ''}
                options={[
                  { value: '', label: 'All requests' },
                  { value: 'pending', label: 'Pending' },
                  { value: 'approved', label: 'Approved' },
                  { value: 'rejected', label: 'Declined' },
                  { value: 'expired', label: 'Expired' },
                ]}
                onChange={(next) => filters.set({ status: next })}
              />
              <UnitFilter filters={filters} />
              <DateRangeInputs
                fromDate={fromDate}
                toDate={toDate}
                onFromChange={setFromDate}
                onToChange={setToDate}
                onClear={clearDates}
                testIdPrefix="audit-requests"
                itemName="budget requests"
              />
            </FilterRow>
          )}

          {list.error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Budget requests" detail={list.error} onRetry={reload} />
            </div>
          ) : !list.data ? (
            <TimelineSkeleton />
          ) : rows.length === 0 ? (
            <EmptyArt
              scene={isEmpty ? 'list' : 'search'}
              title={isEmpty ? 'No budget requests yet' : 'No requests match these filters'}
              detail={isEmpty ? 'Budget top-up requests and their approval decisions appear here.' : undefined}
              action={
                isEmpty && canRequest ? (
                  <button
                    type="button"
                    onClick={() => openUnifiedDrawer('request')}
                    className="ledger-btn-secondary"
                  >
                    Request budget top-up
                  </button>
                ) : undefined
              }
            />
          ) : (
            <RequestsTable
              rows={rows}
              timeZone={timeZone}
              userRoleById={higherRoleByUserId}
              rolesLoading={higherRolesLoading}
              onApprove={(req) => {
                setApproveNote('');
                setApproveTarget(req);
              }}
              onDecline={(req) => setDeclineTarget(req)}
              onCancelOrRevoke={(req) => {
                setRevokeReason('');
                setConfirmTarget(req);
              }}
            />
          )}

          {list.data && (total > pageSize || page > 1) ? (
            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={total}
              totalPages={Math.max(1, Math.ceil(total / pageSize))}
              itemLabel="requests"
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          ) : null}
        </Card>
      </Grid>

      {approveTarget ? (
        <Dialog
          title={
            approveTarget.selfAdminOverride
              ? `Approve ${formatRequestDelta(approveTarget)} as org admin?`
              : `Approve ${formatRequestDelta(approveTarget)} for ${approveTarget.scopeName}?`
          }
          busy={deciding}
          onClose={() => setApproveTarget(null)}
          testId="confirm-topup-approve-dialog"
          footer={
            <>
              <button type="button" disabled={deciding} onClick={() => setApproveTarget(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid={`topup-confirm-approve-${approveTarget.requestId}`}
                disabled={deciding}
                aria-busy={deciding}
                onClick={() => void handleConfirmApprove()}
                className="ledger-btn-primary"
              >
                {deciding ? null : approveTarget.selfAdminOverride ? (
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                ) : null}
                {deciding
                  ? 'Approving…'
                  : approveTarget.selfAdminOverride
                    ? 'Approve as org admin'
                    : `Approve ${formatRequestDelta(approveTarget)}`}
              </button>
            </>
          }
        >
          <div className="space-y-4">
            <p className="text-body text-mid">
              Adds <b className="font-semibold text-ink">{formatRequestDelta(approveTarget)}</b> to{' '}
              <b className="font-semibold text-ink">{approveTarget.scopeName}</b> for{' '}
              {approveTarget.durationDays} {approveTarget.durationDays === 1 ? 'day' : 'days'}.
            </p>
            {approveTarget.selfAdminOverride ? (
              <Callout tone="info">
                <p className="text-small text-mid">
                  Recorded in the audit log as an org admin self-approval.
                </p>
              </Callout>
            ) : null}
            <div>
              <label htmlFor="approve-request-note" className="ledger-label">
                Note for the audit log (optional)
              </label>
              <input
                id="approve-request-note"
                type="text"
                value={approveNote}
                onChange={(e) => setApproveNote(e.target.value)}
                placeholder="Optional note"
                className="ledger-input"
              />
            </div>
          </div>
        </Dialog>
      ) : null}

      {declineTarget ? (
        <DeclineDialog
          note=""
          busy={deciding}
          onClose={() => setDeclineTarget(null)}
          onSubmit={(reason) => void handleConfirmDecline(reason)}
        />
      ) : null}

      {confirmTarget ? (
        <Dialog
          title={
            confirmTarget.status === 'approved'
              ? `Revoke ${formatRequestDelta(confirmTarget)} grant?`
              : confirmIsOwnPending
                ? `Withdraw request for ${confirmTarget.scopeName}?`
                : `Cancel request for ${confirmTarget.scopeName}?`
          }
          busy={revoking}
          onClose={() => setConfirmTarget(null)}
          testId="confirm-topup-revoke-dialog"
          footer={
            <>
              <button type="button" disabled={revoking} onClick={() => setConfirmTarget(null)} className="ledger-btn-secondary">
                Keep
              </button>
              <button
                type="button"
                data-testid={
                  confirmTarget.status === 'approved'
                    ? `topup-confirm-revoke-${confirmTarget.requestId}`
                    : confirmIsOwnPending
                      ? `topup-confirm-withdraw-${confirmTarget.requestId}`
                      : `topup-confirm-cancel-${confirmTarget.requestId}`
                }
                disabled={revoking}
                onClick={() => void handleConfirmCancelOrRevoke()}
                className="ledger-btn-danger"
              >
                {revoking
                  ? 'Saving…'
                  : confirmTarget.status === 'approved'
                    ? 'Revoke grant'
                    : confirmIsOwnPending
                      ? 'Withdraw request'
                      : 'Cancel request'}
              </button>
            </>
          }
        >
          <div className="space-y-4">
            <p className="text-body text-mid">
              {confirmTarget.status === 'approved'
                ? `This removes the temporary ${formatRequestDelta(confirmTarget)} budget top-up for ${confirmTarget.scopeName} immediately.`
                : `This withdraws the pending request for ${confirmTarget.scopeName}.`}
            </p>
            <div>
              <label htmlFor="revoke-grant-reason" className="ledger-label">
                Reason for the audit log (optional)
              </label>
              <input
                id="revoke-grant-reason"
                type="text"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                placeholder="Optional note"
                className="ledger-input"
              />
            </div>
          </div>
        </Dialog>
      ) : null}

      <TopUpDrawer
        target={topUpDrawerTarget}
        userRole={role}
        currentUserId={userId}
        currentBuId={buId}
        currentTeamId={teamId}
        currentEmail={email}
        tree={tree}
        onClose={() => setTopUpDrawerTarget(null)}
        onCompleted={() => {
          setTopUpDrawerTarget(null);
          reload();
          refreshInbox();
          void reloadTree();
        }}
      />
    </div>
  );
}
