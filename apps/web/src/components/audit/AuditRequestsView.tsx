import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PaginatedUsersResponse,
  ScopeType,
  TopUpRequest,
  TopUpScopeType,
  TopUpStatus,
} from '@agy/shared';
import { RefreshCw, Search, X } from 'lucide-react';
import {
  applyEmergencyTopUp,
  cancelOrRevokeTopUp,
  createTopUp,
  getPaginatedUsers,
  getTopUpsPage,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatScopeLabel,
} from '../../utils/format';
import { AsyncScopePicker, type ScopeSelection } from '../AsyncScopePicker';
import { PaginationBar } from '../PaginationBar';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { TopUpStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { EmptyNote, LoadError, Skeleton, linkClass } from '../ui/Page';

type RequestStatusFilter = 'all' | TopUpStatus;

function parseStatus(raw: string | undefined): RequestStatusFilter {
  if (raw === 'pending' || raw === 'approved' || raw === 'rejected' || raw === 'expired') {
    return raw;
  }
  return 'all';
}

function cleanScopeTitle(scopeName: string): string {
  const match = /^(.*?)\s*\([^()]+@[^()]+\)$/.exec(scopeName.trim());
  return match ? match[1].trim() : scopeName;
}

export function AuditRequestsView() {
  const { route, setParams } = useRoute();
  const { role, can, userId, email, buId, teamId, tree, reloadTree, refreshInbox } = useSession();
  const { pushToast } = useToast();

  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const isReadOnly = role === 'finops_viewer' || role === 'security_auditor';
  const canRequest = !isReadOnly && role !== null;
  const canIssueEmergency = can.canIssueEmergencyTopUp;

  const urlQ = route.params.q ?? '';
  const statusFilter = parseStatus(route.params.status);

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [reloadTick, setReloadTick] = useState(0);

  const [requests, setRequests] = useState<TopUpRequest[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Revoke / cancel confirmation dialog
  const [confirmTarget, setConfirmTarget] = useState<TopUpRequest | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revoking, setRevoking] = useState(false);

  // Create / Emergency drawer
  const [drawerMode, setDrawerMode] = useState<'request' | 'emergency' | null>(null);
  const [scopeSelection, setScopeSelection] = useState<ScopeSelection>({
    scopeType: 'user',
    scopeId: '',
    label: 'Select target…',
  });
  const [buEmergencyTab, setBuEmergencyTab] = useState<'team' | 'user'>('team');
  const [buEmergencyQuery, setBuEmergencyQuery] = useState('');
  const [buEmergencyUsers, setBuEmergencyUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [buEmergencyLoadingUsers, setBuEmergencyLoadingUsers] = useState(false);
  const [amountUsd, setAmountUsd] = useState('150');
  const [durationDays, setDurationDays] = useState('7');
  const [justification, setJustification] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  useEffect(() => {
    setPage(1);
  }, [statusFilter]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    getTopUpsPage({
      status: statusFilter === 'all' ? undefined : statusFilter,
      page,
      pageSize,
    })
      .then((res) => {
        if (!active) return;
        setRequests(res.topups);
        setTotal(res.total);
        setTotalPages(res.totalPages);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load budget requests.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statusFilter, page, pageSize, reloadTick]);

  // Unit-scoped teams for unit admin emergency picker (separation of duties)
  const buEmergencyTeams = useMemo(() => {
    const out: Array<{ teamId: string; name: string; buName: string; userCount: number }> = [];
    for (const org of tree?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        if (buId && bu.buId !== buId) continue;
        for (const tm of bu.teams) {
          out.push({
            teamId: tm.teamId,
            name: tm.name,
            buName: bu.name,
            userCount: tm.userCount,
          });
        }
      }
    }
    const q = buEmergencyQuery.trim().toLowerCase();
    return q
      ? out.filter(
          (t) =>
            t.name.toLowerCase().includes(q) ||
            t.buName.toLowerCase().includes(q) ||
            t.teamId.toLowerCase().includes(q),
        )
      : out;
  }, [tree, buId, buEmergencyQuery]);

  // Async server-backed people search for unit admin emergency grants (excludes self & org_admin)
  useEffect(() => {
    if (drawerMode !== 'emergency' || !isBuAdmin || buEmergencyTab !== 'user') return;
    let active = true;
    setBuEmergencyLoadingUsers(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({
        q: buEmergencyQuery.trim() || undefined,
        buId: buId || undefined,
        userStatus: 'active',
        sortBy: 'spend_desc',
        page: 1,
        pageSize: 20,
      })
        .then((res) => {
          if (!active) return;
          setBuEmergencyUsers(
            res.items.filter(
              (u) =>
                u.userId !== userId &&
                (!email || u.email.trim().toLowerCase() !== email.trim().toLowerCase()) &&
                u.role !== 'org_admin',
            ),
          );
        })
        .catch(() => {
          if (active) setBuEmergencyUsers([]);
        })
        .finally(() => {
          if (active) setBuEmergencyLoadingUsers(false);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [drawerMode, isBuAdmin, buEmergencyTab, buEmergencyQuery, buId, userId, email]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 180);
    },
    [setParams],
  );

  const visibleRequests = useMemo(() => {
    const q = urlQ.trim().toLowerCase();
    if (!q) return requests;
    return requests.filter((req) =>
      [
        req.scopeName,
        req.requesterName,
        req.requesterEmail,
        req.approverEmail ?? '',
        req.justification,
        req.decisionNote ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [requests, urlQ]);

  function openDrawer(mode: 'request' | 'emergency') {
    if (isReadOnly) return;
    if (mode === 'emergency' && !canIssueEmergency) return;
    setDrawerMode(mode);
    setBuEmergencyTab('team');
    setBuEmergencyQuery('');
    const candidateBus =
      isBuAdmin && buId
        ? (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.buId === buId)
        : (tree?.organizations?.[0]?.businessUnits ?? []);
    const defaultTeam =
      isTeamManager && teamId
        ? candidateBus.flatMap((b) => b.teams).find((t) => t.teamId === teamId)
        : candidateBus[0]?.teams[0];
    setScopeSelection(
      defaultTeam
        ? { scopeType: 'team', scopeId: defaultTeam.teamId, label: defaultTeam.name }
        : { scopeType: 'user', scopeId: '', label: 'Search person or team…' },
    );
    setAmountUsd(mode === 'emergency' ? '200' : '125');
    setDurationDays('7');
    setJustification('');
    setFormError(null);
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
          ? `Revoked ${formatDisplayCurrency(req.requestedUsd)} grant for ${req.scopeName}`
          : `Canceled request for ${req.scopeName}`,
        description: isRevoke
          ? 'The extra budget headroom was removed immediately.'
          : 'The waiting request was withdrawn.',
      });
      setReloadTick((t) => t + 1);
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

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!drawerMode) return;
    if (!scopeSelection.scopeId) {
      setFormError('Select a target person, team, or unit first.');
      return;
    }
    if (drawerMode === 'emergency' && isBuAdmin) {
      if (scopeSelection.scopeType === 'org' || scopeSelection.scopeType === 'bu') {
        setFormError('Unit admins cannot grant emergency budget to organization or unit caps.');
        return;
      }
      if (
        scopeSelection.scopeType === 'user' &&
        ((userId && scopeSelection.scopeId === userId) ||
          scopeSelection.user?.role === 'org_admin')
      ) {
        setFormError('Unit admins cannot grant emergency budget to themselves or org admins.');
        return;
      }
    }
    setFormError(null);
    setSubmitting(true);
    try {
      const parsedUsd = Number(amountUsd);
      const parsedDays = Math.round(Number(durationDays));
      if (drawerMode === 'emergency') {
        await applyEmergencyTopUp({
          scopeType: scopeSelection.scopeType,
          scopeId: scopeSelection.scopeId,
          amountUsd: parsedUsd,
          durationDays: parsedDays,
          reason: justification.trim(),
        });
        pushToast({
          variant: 'success',
          title: `Granted ${formatDisplayCurrency(parsedUsd)} to ${scopeSelection.label}`,
          description: `Active immediately for ${parsedDays} days.`,
        });
        void reloadTree();
      } else {
        const reqScopeType: TopUpScopeType =
          scopeSelection.scopeType === 'org'
            ? 'bu'
            : (scopeSelection.scopeType as TopUpScopeType);
        await createTopUp({
          scopeType: reqScopeType,
          scopeId: scopeSelection.scopeId,
          requestedUsd: parsedUsd,
          durationDays: parsedDays,
          justification: justification.trim(),
        });
        pushToast({
          variant: 'success',
          title: 'Budget request submitted',
          description: 'Added to the Inbox for review.',
        });
      }
      setDrawerMode(null);
      setReloadTick((t) => t + 1);
      refreshInbox();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to submit request.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5" data-testid="audit-requests-view">
      {/* Intro + actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[70ch] text-body text-mid">
          Open and decided requests for extra budget, plus active temporary grants.{' '}
          <Link to={{ page: 'inbox', params: { kind: 'request' } }} className={linkClass}>
            Decide waiting requests in Inbox
          </Link>
        </p>

        <div className="flex flex-wrap items-center gap-2">
          {canRequest ? (
            <button
              type="button"
              data-testid="btn-new-topup-request"
              onClick={() => openDrawer('request')}
              className="ledger-btn-secondary h-10 sm:h-9"
            >
              Request more budget
            </button>
          ) : null}
          {canIssueEmergency ? (
            <button
              type="button"
              data-testid="btn-emergency-topup"
              onClick={() => openDrawer('emergency')}
              className="ledger-btn-primary h-10 sm:h-9"
            >
              Grant emergency budget
            </button>
          ) : null}
        </div>
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="Search budget requests by person, scope, or reason"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search person or reason…"
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            aria-label="Filter budget requests by status"
            value={statusFilter}
            onChange={(e) =>
              setParams(
                { status: e.target.value === 'all' ? undefined : e.target.value },
                { replace: true },
              )
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
          >
            <option value="all">All requests</option>
            <option value="pending">Waiting for decision</option>
            <option value="approved">Approved</option>
            <option value="rejected">Declined</option>
            <option value="expired">Expired</option>
          </select>
        </div>

        <button
          type="button"
          onClick={() => setReloadTick((t) => t + 1)}
          disabled={loading}
          className="ledger-btn-secondary h-10 sm:h-9"
        >
          <RefreshCw
            className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {/* Table */}
      {error ? (
        <LoadError
          what="Budget requests"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && requests.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : visibleRequests.length === 0 ? (
        <EmptyNote
          title="No budget requests match these filters"
          body="Submitted requests and approved temporary increases appear here."
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th px-2.5">For</th>
                  <th scope="col" className="ledger-th px-2.5">Requested by</th>
                  <th scope="col" className="ledger-th px-2.5 text-right">Amount</th>
                  <th scope="col" className="ledger-th px-2.5">Reason</th>
                  <th scope="col" className="ledger-th px-2.5">Decision and duration</th>
                  <th scope="col" className="ledger-th px-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visibleRequests.map((req) => {
                  const isApprovedActive =
                    req.status === 'approved' &&
                    (!req.expiresAt || Date.parse(req.expiresAt) > Date.now());
                  const isSelfAuthored =
                    (userId && req.requesterUserId === userId) ||
                    (email &&
                      req.requesterEmail.trim().toLowerCase() === email.trim().toLowerCase());
                  const canCancelPending =
                    req.status === 'pending' &&
                    !isReadOnly &&
                    (isSelfAuthored || isOrgAdmin || isBuAdmin);
                  const canRevokeActive =
                    isApprovedActive &&
                    !isReadOnly &&
                    (isOrgAdmin || isBuAdmin || can.canIssueEmergencyTopUp || can.canApproveTopUps);
                  const displayTarget = cleanScopeTitle(req.scopeName);

                  return (
                    <tr
                      key={req.requestId}
                      data-testid={`topup-row-${req.requestId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="max-w-[136px] px-2.5 py-2.5">
                        <p className="font-medium text-ink" title={req.scopeName}>
                          {displayTarget}
                        </p>
                        <p className="text-caption text-muted">{formatScopeLabel(req.scopeType)}</p>
                      </td>
                      <td className="max-w-[152px] px-2.5 py-2.5">
                        <p className="truncate font-medium text-ink" title={req.requesterName}>
                          {req.requesterName}
                        </p>
                        <p className="truncate text-caption text-muted" title={req.requesterEmail}>
                          {req.requesterEmail}
                        </p>
                      </td>
                      <td className="px-2.5 py-2.5 text-right font-mono-tabular font-semibold text-ink whitespace-nowrap">
                        +{formatDisplayCurrency(req.requestedUsd)}
                      </td>
                      <td className="min-w-[160px] max-w-[260px] px-2.5 py-2.5 text-small">
                        <p className="text-ink">{req.justification}</p>
                        {req.decisionNote ? (
                          <p className="mt-0.5 text-caption text-muted">Note: {req.decisionNote}</p>
                        ) : null}
                      </td>
                      <td className="max-w-[195px] px-2.5 py-2.5 text-small">
                        <div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
                          <TopUpStatusTag status={req.status} />
                          <span className="font-mono-tabular text-caption text-mid">
                            {req.expiresAt
                              ? `until ${formatDateTime(req.expiresAt)}`
                              : `${req.durationDays} ${req.durationDays === 1 ? 'day' : 'days'}`}
                          </span>
                        </div>
                        {req.decidedAt ? (
                          <p
                            className="mt-0.5 truncate text-caption text-muted"
                            title={`${req.approverEmail ?? 'Admin'} · ${formatDateTime(req.decidedAt)}`}
                          >
                            {req.approverEmail ?? 'Admin'} · {formatDateTime(req.decidedAt)}
                          </p>
                        ) : (
                          <p className="mt-0.5 truncate text-caption text-muted">
                            Asked {formatDateTime(req.createdAt)}
                          </p>
                        )}
                      </td>
                      <td className="px-2.5 py-2.5 text-right whitespace-nowrap">
                        {req.status === 'pending' && (!isReadOnly || canCancelPending) ? (
                          <div className="inline-flex items-center gap-2">
                            {!isReadOnly ? (
                              <Link
                                to={{
                                  page: 'inbox',
                                  params: { kind: 'request', item: `request:${req.requestId}` },
                                }}
                                className={`${linkClass} text-small`}
                              >
                                Decide
                              </Link>
                            ) : null}
                            {canCancelPending ? (
                              <button
                                type="button"
                                data-testid={`topup-cancel-${req.requestId}`}
                                onClick={() => {
                                  setRevokeReason('');
                                  setConfirmTarget(req);
                                }}
                                className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                              >
                                Cancel
                              </button>
                            ) : null}
                          </div>
                        ) : canRevokeActive ? (
                          <button
                            type="button"
                            data-testid={`topup-revoke-${req.requestId}`}
                            onClick={() => {
                              setRevokeReason('');
                              setConfirmTarget(req);
                            }}
                            className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small text-status-blocked"
                          >
                            Revoke
                          </button>
                        ) : (
                          <span className="text-small text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {total > pageSize || page > 1 ? (
            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={total}
              totalPages={totalPages}
              itemLabel="requests"
              onPageChange={setPage}
              onPageSizeChange={(sz) => {
                setPageSize(sz);
                setPage(1);
              }}
            />
          ) : null}
        </div>
      )}

      {/* Revoke / Cancel confirmation dialog */}
      {confirmTarget ? (
        <Dialog
          title={
            confirmTarget.status === 'approved'
              ? `Revoke ${formatDisplayCurrency(confirmTarget.requestedUsd)} grant?`
              : `Cancel request for ${confirmTarget.scopeName}?`
          }
          busy={revoking}
          onClose={() => setConfirmTarget(null)}
          testId="confirm-topup-revoke-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={revoking}
                onClick={() => setConfirmTarget(null)}
                className="ledger-btn-secondary"
              >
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
                {revoking
                  ? 'Saving…'
                  : confirmTarget.status === 'approved'
                    ? 'Revoke grant'
                    : 'Cancel request'}
              </button>
            </>
          }
        >
          <div className="space-y-4">
            <p className="text-body text-mid">
              {confirmTarget.status === 'approved'
                ? `This removes the temporary ${formatDisplayCurrency(confirmTarget.requestedUsd)} increase for ${confirmTarget.scopeName} immediately.`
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

      {/* New Request / Emergency Grant drawer */}
      <SlideOverDrawer
        open={drawerMode !== null}
        onClose={() => !submitting && setDrawerMode(null)}
        title={
          drawerMode === 'emergency' ? 'Grant emergency budget' : 'Request more budget'
        }
        subtitle={
          drawerMode === 'emergency'
            ? 'Adds temporary headroom immediately and lifts budget stops.'
            : 'Submits a request for approval in Inbox.'
        }
        testId="topups-create-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setDrawerMode(null)}
              className="ledger-btn-secondary"
              disabled={submitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="topups-create-form"
              data-testid="topups-create-submit"
              className="ledger-btn-primary"
              disabled={submitting}
            >
              {submitting
                ? 'Saving…'
                : drawerMode === 'emergency'
                  ? 'Grant budget now'
                  : 'Submit request'}
            </button>
          </>
        }
      >
        <form id="topups-create-form" onSubmit={handleCreateSubmit} className="space-y-4">
          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          <div>
            <span className="ledger-label">Target person, team, or unit</span>
            {drawerMode === 'emergency' && isBuAdmin ? (
              <div
                data-testid="bu-admin-emergency-target-picker"
                className="space-y-2.5 rounded-xl border border-line bg-paper p-3"
              >
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-well p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setBuEmergencyTab('team');
                      setBuEmergencyQuery('');
                    }}
                    className={cn(
                      'rounded-md py-1.5 text-small font-medium transition-colors',
                      buEmergencyTab === 'team' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                    )}
                  >
                    Team in your unit
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBuEmergencyTab('user');
                      setBuEmergencyQuery('');
                    }}
                    className={cn(
                      'rounded-md py-1.5 text-small font-medium transition-colors',
                      buEmergencyTab === 'user' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                    )}
                  >
                    Person in your unit
                  </button>
                </div>

                <input
                  type="text"
                  aria-label="Filter emergency grant targets"
                  value={buEmergencyQuery}
                  onChange={(e) => setBuEmergencyQuery(e.target.value)}
                  placeholder={
                    buEmergencyTab === 'user' ? 'Search people in your unit…' : 'Filter teams…'
                  }
                  className="ledger-input"
                />

                <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-card p-1">
                  {buEmergencyTab === 'team' ? (
                    buEmergencyTeams.length === 0 ? (
                      <p className="px-2.5 py-4 text-center text-small text-muted">
                        No teams found in your unit.
                      </p>
                    ) : (
                      <ul className="space-y-0.5">
                        {buEmergencyTeams.map((tm) => (
                          <li key={tm.teamId}>
                            <button
                              type="button"
                              onClick={() =>
                                setScopeSelection({
                                  scopeType: 'team',
                                  scopeId: tm.teamId,
                                  label: tm.name,
                                })
                              }
                              className={cn(
                                'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-small',
                                scopeSelection.scopeType === 'team' &&
                                  scopeSelection.scopeId === tm.teamId
                                  ? 'bg-accent-subtle font-medium text-ink'
                                  : 'hover:bg-well',
                              )}
                            >
                              <span className="truncate">{tm.name}</span>
                              <span className="shrink-0 font-mono-tabular text-caption text-muted">
                                {tm.userCount} people
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : buEmergencyLoadingUsers ? (
                    <p className="px-2.5 py-4 text-center text-small text-muted">Searching…</p>
                  ) : buEmergencyUsers.length === 0 ? (
                    <p className="px-2.5 py-4 text-center text-small text-muted">
                      No eligible people found.
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {buEmergencyUsers.map((u) => (
                        <li key={u.userId}>
                          <button
                            type="button"
                            onClick={() =>
                              setScopeSelection({
                                scopeType: 'user',
                                scopeId: u.userId,
                                label: u.displayName,
                                user: u,
                              })
                            }
                            className={cn(
                              'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-small',
                              scopeSelection.scopeType === 'user' &&
                                scopeSelection.scopeId === u.userId
                                ? 'bg-accent-subtle font-medium text-ink'
                                : 'hover:bg-well',
                            )}
                          >
                            <div className="min-w-0">
                              <p className="truncate font-medium text-ink">{u.displayName}</p>
                              <p className="truncate text-caption text-muted">
                                {u.email} · {u.teamName}
                              </p>
                            </div>
                            <span className="shrink-0 font-mono-tabular text-caption text-mid">
                              {formatDisplayCurrency(u.monthlySpendUsd)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ) : (
              <AsyncScopePicker
                tree={tree}
                value={scopeSelection}
                allowedScopeTypes={
                  drawerMode === 'emergency'
                    ? (['user', 'team', 'bu', 'org'] as ScopeType[])
                    : isTeamManager
                      ? (['user', 'team'] as ScopeType[])
                      : (['user', 'team', 'bu'] as ScopeType[])
                }
                userTeamId={isTeamManager ? teamId : null}
                onChange={setScopeSelection}
              />
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="tu-amount" className="ledger-label">
                Extra budget (USD)
              </label>
              <input
                id="tu-amount"
                data-testid="tu-amount"
                type="number"
                min="1"
                step="1"
                required
                value={amountUsd}
                onChange={(e) => setAmountUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="tu-days" className="ledger-label">
                Duration (days)
              </label>
              <input
                id="tu-days"
                type="number"
                min="1"
                max="31"
                required
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div>
            <label htmlFor="tu-justification" className="ledger-label">
              Reason
            </label>
            <textarea
              id="tu-justification"
              data-testid="tu-justification"
              rows={3}
              required
              minLength={5}
              placeholder="Explain why temporary headroom is needed."
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              className="ledger-input"
            />
          </div>
        </form>
      </SlideOverDrawer>
    </div>
  );
}
