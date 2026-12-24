import { useMemo, useState } from 'react';
import {
  DECISION_TIME_STEPS,
  countDecisionTimes,
  countOf,
  decisionHours,
  describeDecisionTimes,
  describeRecordDays,
  describeRequestResults,
  type TopUpRequest,
  type TopUpStatus,
} from '@agy/shared';
import { CircleCheckBig, Clock, Download, Wallet } from 'lucide-react';
import { buildTopUpsExportCsvUrl, cancelOrRevokeTopUp, getTopUpsPage } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatDisplayCurrency } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { DonutList } from '../ui/DonutList';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { SearchBox } from '../ui/SearchBox';
import { useLoad } from '../ui/useLoad';
import { AuditTopRow, FilterRow, FilterSelect, RefreshButton } from './AuditControls';
import { BudgetRequestDrawer } from './BudgetRequestDrawer';
import { DayChartCard } from './DayChartCard';
import { RequestsTable } from './RequestsTable';
import { TimelineSkeleton } from './Timeline';
import { auditWindow, dayOf, lastDays } from './auditUtils';
import { useAuditFilters, usePage } from './useAuditFilters';

/** The most the server gives at once. The charts are drawn from these. */
const NEWEST = 200;
const CHART_DAYS = 30;

const STATUSES: ReadonlyArray<{ id: TopUpStatus; label: string; color: string }> = [
  { id: 'approved', label: 'Approved', color: 'var(--good-fill)' },
  { id: 'rejected', label: 'Declined', color: 'var(--bad-fill)' },
  { id: 'pending', label: 'Waiting', color: 'var(--viz-1)' },
  { id: 'expired', label: 'Approved (ended)', color: 'var(--viz-0)' },
];

export function AuditRequestsView() {
  const { role, can, reloadTree, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const filters = useAuditFilters('all');
  const { q, day, timeZone } = filters;
  const status = STATUSES.find((s) => s.id === filters.status)?.id ?? null;

  const isReadOnly = role === 'finops_viewer' || role === 'security_auditor';
  const canRequest = !isReadOnly && role !== null;
  const canIssueEmergency = can.canIssueEmergencyTopUp;

  const [pageSize, setPageSize] = useState(25);
  const filterKey = JSON.stringify([q, status, day]);
  const [page, setPage] = usePage(filterKey);

  const newest = useLoad('newest', () => getTopUpsPage({ page: 1, pageSize: NEWEST }), 'The budget requests could not be read.', true);
  const known = useMemo(() => newest.data?.topups ?? [], [newest.data]);
  const hasMore = newest.data !== null && newest.data.total > known.length;
  const dayBounds = useMemo(() => (day ? auditWindow('all', day, timeZone) : {}), [day, timeZone]);

  // Always drive table results from server pagination with search & day filters forwarded.
  const useServer = true;
  const paged = useLoad(
    JSON.stringify([status, q, day, dayBounds.from, dayBounds.to, page, pageSize]),
    () =>
      getTopUpsPage({
        status: status ?? undefined,
        search: q.trim() || undefined,
        day: day ?? undefined,
        from: dayBounds.from,
        to: dayBounds.to,
        page,
        pageSize,
      }),
    'The budget requests could not be read.',
    true,
  );

  const list = paged;
  const total = paged.data?.total ?? 0;
  const rows = paged.data?.topups ?? [];
  const exportCsvHref = useMemo(
    () =>
      buildTopUpsExportCsvUrl({
        status: status ?? undefined,
        search: q.trim() || undefined,
        day: day ?? undefined,
        from: dayBounds.from,
        to: dayBounds.to,
      }),
    [status, q, day, dayBounds.from, dayBounds.to],
  );

  const [confirmTarget, setConfirmTarget] = useState<TopUpRequest | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revoking, setRevoking] = useState(false);
  const [drawerMode, setDrawerMode] = useState<'request' | 'emergency' | null>(null);

  function reload() {
    newest.reload();
    if (useServer) paged.reload();
  }

  async function handleConfirmCancelOrRevoke() {
    if (!confirmTarget) return;
    const req = confirmTarget;
    const isRevoke = req.status === 'approved';
    setRevoking(true);
    try {
      await cancelOrRevokeTopUp(req.requestId, revokeReason.trim() || undefined);
      setConfirmTarget(null);
      setRevokeReason('');
      pushToast({
        variant: isRevoke ? 'info' : 'success',
        title: isRevoke
          ? `Revoked ${formatDisplayCurrency(req.approvedUsd ?? req.requestedUsd)} grant for ${req.scopeName}`
          : `Canceled request for ${req.scopeName}`,
        description: isRevoke ? 'The extra budget was removed immediately.' : 'The waiting request was withdrawn.',
      });
      reload();
      refreshInbox();
      if (isRevoke) void reloadTree();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: isRevoke ? 'Could not revoke grant' : 'Could not cancel request',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRevoking(false);
    }
  }

  const days = useMemo(() => lastDays(CHART_DAYS, timeZone), [timeZone]);
  const createdOn = known.map((r) => ({ status: r.status, day: dayOf(r.createdAt, timeZone) }));
  const series = STATUSES.map((s) => ({ ...s, values: days.map((d) => createdOn.filter((r) => r.status === s.id && r.day === d).length) }));
  const byDay = days.map((_, i) => series.reduce((n, s) => n + s.values[i], 0));
  const hours = decisionHours(known);
  const times = countDecisionTimes(hours);
  const isEmpty = newest.data !== null && newest.data.total === 0;
  const waiting = known.filter((r) => r.status === 'pending').length;
  const scopeNote = hasMore ? `The newest ${NEWEST} requests.` : 'All requests so far.';
  const grantUsd = confirmTarget ? (confirmTarget.approvedUsd ?? confirmTarget.requestedUsd) : 0;

  return (
    <div className="space-y-[18px]" data-testid="audit-requests-view">
      <AuditTopRow>
        <Link to={{ page: 'inbox', params: { kind: 'request' } }} className={`${linkClass} text-small`}>
          {waiting > 0 ? `${waiting.toLocaleString('en-US')} waiting in Inbox` : 'Open Inbox'}
        </Link>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <a
            href={exportCsvHref}
            download
            data-testid="audit-requests-export-csv"
            className="ledger-btn-secondary"
          >
            <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Export CSV
          </a>
          <RefreshButton loading={list.loading} onClick={reload} />
          {canRequest ? (
            <button type="button" data-testid="btn-new-topup-request" onClick={() => setDrawerMode('request')} className="ledger-btn-secondary">
              Request more budget
            </button>
          ) : null}
          {canIssueEmergency ? (
            <button type="button" data-testid="btn-emergency-topup" onClick={() => setDrawerMode('emergency')} className="ledger-btn-primary">
              Grant emergency budget
            </button>
          ) : null}
        </div>
      </AuditTopRow>

      <Grid>
        {isEmpty || newest.error ? null : (
          <>
            <DayChartCard
              span={6}
              height={272}
              title={`Requests, last ${CHART_DAYS} days`}
              days={newest.data ? days : []}
              series={series}
              selected={status}
              onSelect={(id) => filters.set({ status: id ?? undefined })}
              filters={filters}
              finding={newest.data ? describeRecordDays(days, byDay, 'request', 'requests') : null}
              info="Each request is on the day it was made, in the color of how it stands now. Select a color or a day to see only those in the list."
              loading={newest.loading}
              error={null}
              onRetry={newest.reload}
            />
            <Card span={3} icon={CircleCheckBig} title="How they ended" finding={describeRequestResults(known)} info={`${scopeNote} Expired means the extra budget has run out.`}>
              {newest.data ? (
                <DonutList
                  size={128}
                  label="Budget requests by result"
                  parts={STATUSES.map((s) => ({ ...s, value: known.filter((r) => r.status === s.id).length }))}
                  centre={
                    <>
                      <b className="font-mono-tabular text-title leading-6 font-semibold">{known.length.toLocaleString('en-US')}</b>
                      <span className="text-caption text-muted">{known.length === 1 ? 'request' : 'requests'}</span>
                    </>
                  }
                />
              ) : (
                <Skeleton className="h-[240px] w-full" />
              )}
            </Card>
            <Card span={3} icon={Clock} title="Time to a decision" finding={describeDecisionTimes(hours)} info={`${scopeNote} From asking to the answer, for requests that were decided.`}>
              {!newest.data ? (
                <Skeleton className="h-[240px] w-full" />
              ) : hours.length === 0 ? (
                <EmptyArt size="sm" title="Nothing decided yet" />
              ) : (
                <div className="my-auto">
                  <BarList
                    label="Decisions by how long they took"
                    items={DECISION_TIME_STEPS.map((step, i) => ({ id: step.label, label: step.label, value: times[i], display: String(times[i]) }))}
                  />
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
          finding={list.data && total > 0 ? `**${countOf(total, 'request', 'requests')}**${filters.hasFilters ? ' match' : ', newest first'}.` : null}
          info={hasMore ? `Charts summarize the newest ${NEWEST} requests; table search and filters page across the full history.` : undefined}
        >
          {isEmpty ? null : (
            <FilterRow filters={filters}>
              <SearchBox
                value={q}
                onChange={(next) => filters.set({ q: next || undefined })}
                label="Search budget requests by person, scope, or reason"
                placeholder="Search person or reason…"
              />
              <FilterSelect
                label="Filter budget requests by status"
                value={status ?? ''}
                options={[
                  { value: '', label: 'All requests' },
                  { value: 'pending', label: 'Waiting for decision' },
                  { value: 'approved', label: 'Approved' },
                  { value: 'rejected', label: 'Declined' },
                  { value: 'expired', label: 'Expired' },
                ]}
                onChange={(next) => filters.set({ status: next })}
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
              title={isEmpty ? 'No budget requests yet' : 'Nothing matches these filters'}
              detail={isEmpty ? 'When someone asks for more budget, the request and its answer appear here.' : undefined}
              action={
                isEmpty && canRequest ? (
                  <button type="button" onClick={() => setDrawerMode('request')} className="ledger-btn-secondary">
                    Request more budget
                  </button>
                ) : undefined
              }
            />
          ) : (
            <RequestsTable
              rows={rows}
              timeZone={timeZone}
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

      {confirmTarget ? (
        <Dialog
          title={confirmTarget.status === 'approved' ? `Revoke ${formatDisplayCurrency(grantUsd)} grant?` : `Cancel request for ${confirmTarget.scopeName}?`}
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
                    : `topup-confirm-cancel-${confirmTarget.requestId}`
                }
                disabled={revoking}
                onClick={() => void handleConfirmCancelOrRevoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Saving…' : confirmTarget.status === 'approved' ? 'Revoke grant' : 'Cancel request'}
              </button>
            </>
          }
        >
          <div className="space-y-4">
            <p className="text-body text-mid">
              {confirmTarget.status === 'approved'
                ? `This removes the temporary ${formatDisplayCurrency(grantUsd)} increase for ${confirmTarget.scopeName} immediately.`
                : `This withdraws the waiting request for ${confirmTarget.scopeName}.`}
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

      {drawerMode ? (
        <BudgetRequestDrawer
          mode={drawerMode}
          onClose={() => setDrawerMode(null)}
          onSaved={() => {
            setDrawerMode(null);
            reload();
          }}
        />
      ) : null}
    </div>
  );
}
