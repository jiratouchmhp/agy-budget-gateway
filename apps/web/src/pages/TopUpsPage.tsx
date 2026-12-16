import { useCallback, useEffect, useState } from 'react';
import type {
  HierarchyTreeResponse,
  ScopeType,
  TopUpRequest,
  TopUpScopeType,
  UserRole,
} from '@agy/shared';
import { Check, Clock, Lock, Plus, RefreshCw, X, Zap } from 'lucide-react';
import {
  applyEmergencyTopUp,
  createTopUp,
  decideTopUp,
  getHierarchy,
  getTopUpsPage,
} from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { BudgetBar } from '../components/BudgetBar';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { TopUpStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  formatCurrency,
  formatDateTime,
  formatScopeLabel,
} from '../utils/format';

type TabFilter = 'pending' | 'approved' | 'rejected' | 'expired' | 'all';

interface TopUpsPageProps {
  operatorEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  onPendingCountChange?: (count: number) => void;
  onDecided?: () => void;
}

function formatPendingAge(createdAtIso: string): { label: string; isStale: boolean } {
  const ts = Date.parse(createdAtIso);
  if (!Number.isFinite(ts)) return { label: 'Pending', isStale: false };
  const diffMs = Math.max(0, Date.now() - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return { label: 'Pending <1m', isStale: false };
  if (diffMin < 60) return { label: `Pending ${diffMin}m`, isStale: false };
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return { label: `Pending ${diffHrs}h`, isStale: diffHrs >= 12 };
  const diffDays = Math.floor(diffHrs / 24);
  return { label: `Pending ${diffDays}d`, isStale: true };
}

export function TopUpsPage({
  operatorEmail = null,
  userRole = null,
  userTeamId = null,
  onPendingCountChange,
  onDecided,
}: TopUpsPageProps) {
  const isAdmin = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const isTeamManager = userRole === 'team_manager';
  const { pushToast } = useToast();
  const [requests, setRequests] = useState<TopUpRequest[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabFilter>('pending');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [pendingTotal, setPendingTotal] = useState(0);
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create / Emergency drawer (1,000+ user scalable AsyncScopePicker)
  const [drawerMode, setDrawerMode] = useState<'request' | 'emergency' | null>(null);
  const [scopeSelection, setScopeSelection] = useState<ScopeSelection>({
    scopeType: 'user',
    scopeId: '',
    label: 'Select target…',
  });
  const [amountUsd, setAmountUsd] = useState('150');
  const [durationDays, setDurationDays] = useState('7');
  const [justification, setJustification] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((tree) => {
        if (active) setHierarchy(tree);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const [pageRes, pendingRes] = await Promise.all([
          getTopUpsPage({
            status: activeTab === 'all' ? undefined : activeTab,
            page,
            pageSize,
          }),
          activeTab === 'pending'
            ? Promise.resolve(null)
            : getTopUpsPage({ status: 'pending', page: 1, pageSize: 1 }).catch(() => null),
        ]);
        setRequests(pageRes.topups);
        setTotal(pageRes.total);
        setTotalPages(pageRes.totalPages);
        const resolvedPending =
          activeTab === 'pending' ? pageRes.total : (pendingRes?.total ?? pendingTotal);
        setPendingTotal(resolvedPending);
        onPendingCountChange?.(resolvedPending);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load top-up requests');
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeTab, page, pageSize, onPendingCountChange],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  function isSelfAuthoredRequest(req: TopUpRequest): boolean {
    if (!operatorEmail) return false;
    return req.requesterEmail.trim().toLowerCase() === operatorEmail.trim().toLowerCase();
  }

  function canDecideRequest(req: TopUpRequest): boolean {
    if (req.status !== 'pending') return false;
    if (isSelfAuthoredRequest(req)) return false;
    if (typeof req.canDecide === 'boolean') return req.canDecide;
    if (isAdmin) return true;
    if (!isTeamManager || !userTeamId) return false;
    return req.scopeType === 'user';
  }

  function openDrawer(mode: 'request' | 'emergency') {
    setDrawerMode(mode);
    const defaultTeam = hierarchy?.organizations[0]?.businessUnits[0]?.teams[0];
    setScopeSelection(
      defaultTeam
        ? { scopeType: 'team', scopeId: defaultTeam.teamId, label: defaultTeam.name }
        : { scopeType: 'user', scopeId: '', label: 'Search engineer or team…' },
    );
    setAmountUsd(mode === 'emergency' ? '200' : '125');
    setDurationDays('7');
    setJustification('');
    setFormError(null);
  }

  async function handleDecide(req: TopUpRequest, decision: 'approved' | 'rejected') {
    setBusyId(req.requestId);
    try {
      await decideTopUp(req.requestId, {
        decision,
        decisionNote:
          decisionNotes[req.requestId]?.trim() ||
          (decision === 'approved'
            ? 'Approved by Operations Console'
            : 'Rejected by Operations Console'),
      });
      pushToast({
        variant: decision === 'approved' ? 'success' : 'info',
        title:
          decision === 'approved'
            ? `Approved +${formatCurrency(req.requestedUsd, 0)} for ${req.scopeName}`
            : `Rejected top-up for ${req.scopeName}`,
        description:
          decision === 'approved'
            ? `Temporary cap extended for ${req.durationDays}d and synced to gateway immediately.`
            : 'Request closed without modifying budget ceiling.',
      });
      onDecided?.();
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Decision failed',
        description: err instanceof Error ? err.message : 'Unable to process decision',
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!drawerMode) return;
    if (!scopeSelection.scopeId) {
      setFormError('Select a target scope or engineer first.');
      return;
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
          title: 'Emergency Ops Top-Up activated',
          description: `Added +${formatCurrency(parsedUsd, 2)} for ${parsedDays}d immediately.`,
        });
        onDecided?.();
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
          title: 'Top-Up request submitted',
          description: 'Added to the Pending approval queue.',
        });
      }
      setDrawerMode(null);
      await loadData(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to submit top-up');
    } finally {
      setSubmitting(false);
    }
  }

  if (loading && requests.length === 0) return <LoadingLedger rows={5} />;
  if (error && requests.length === 0) {
    return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  }

  const tabs: Array<{ id: TabFilter; label: string; badge?: number }> = [
    { id: 'pending', label: 'Pending', badge: pendingTotal },
    { id: 'approved', label: 'Approved' },
    { id: 'rejected', label: 'Rejected' },
    { id: 'expired', label: 'Expired' },
    { id: 'all', label: 'All History' },
  ];

  return (
    <div className="space-y-5" data-testid="topups-page">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Top-up status tabs"
          className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5"
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              id={`topups-tab-${tab.id}`}
              data-testid={`topups-tab-${tab.id}`}
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => {
                setActiveTab(tab.id);
                setPage(1);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === tab.id
                  ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                  : 'text-ink-secondary hover:text-ink-primary'
              }`}
            >
              {tab.label}
              {tab.badge !== undefined ? (
                <span className="ml-1.5 font-mono-tabular text-[11px] text-ink-muted">
                  {tab.badge}
                </span>
              ) : null}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            id="topups-refresh-btn"
            onClick={() => void loadData(true)}
            className="ledger-btn-secondary"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <button
            type="button"
            id="btn-new-topup-request"
            data-testid="btn-new-topup-request"
            onClick={() => openDrawer('request')}
            className="ledger-btn-secondary"
          >
            <Plus className="h-3.5 w-3.5" />
            New Request
          </button>
          {isAdmin ? (
            <button
              type="button"
              id="btn-emergency-topup"
              data-testid="btn-emergency-topup"
              onClick={() => openDrawer('emergency')}
              className="ledger-btn-primary"
            >
              <Zap className="h-3.5 w-3.5" />
              Emergency Top-Up
            </button>
          ) : null}
        </div>
      </div>

      {/* Queue Ledger */}
      <section className="ledger-surface overflow-hidden">
        {requests.length === 0 ? (
          <EmptyState
            title={`No ${activeTab === 'all' ? '' : activeTab} top-up requests`}
            description="Submit a new quota request or apply an immediate Ops emergency override when a developer or team hits 100%."
          />
        ) : (
          <>
          <div className="divide-y divide-border">
            {requests.map((req) => {
              const selfRequest = isSelfAuthoredRequest(req);
              const canDecide = canDecideRequest(req);
              const pendingAge = req.status === 'pending' ? formatPendingAge(req.createdAt) : null;
              return (
              <article
                key={req.requestId}
                data-testid={`topup-row-${req.requestId}`}
                className="flex flex-col gap-4 p-5 transition-colors hover:bg-surface-hover lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[14px] font-semibold text-ink-primary">
                      {req.scopeName}
                    </span>
                    <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-ink-secondary uppercase">
                      {formatScopeLabel(req.scopeType)}
                    </span>
                    <TopUpStatusTag status={req.status} />
                    {pendingAge ? (
                      <span
                        data-testid={`topup-age-${req.requestId}`}
                        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium ${
                          pendingAge.isStale
                            ? 'bg-status-alert-bg text-status-alert'
                            : 'bg-well text-mid'
                        }`}
                      >
                        <Clock className="h-3 w-3" />
                        {pendingAge.label}
                      </span>
                    ) : null}
                    <span className="font-mono-tabular text-xs font-semibold text-accent">
                      +{formatCurrency(req.requestedUsd, 2)} · {req.durationDays}d
                    </span>
                  </div>

                  <p className="text-xs leading-relaxed text-ink-secondary">{req.justification}</p>

                  {req.status === 'pending' &&
                  req.scopeEffectiveLimitUsd !== undefined &&
                  req.scopeMonthlySpendUsd !== undefined &&
                  req.scopeUtilizationPct !== undefined ? (
                    <div className="max-w-sm rounded-lg border border-border bg-paper px-3 py-2">
                      <div className="flex items-center justify-between font-mono-tabular text-[11px]">
                        <span className="text-ink-muted">Current MTD utilization</span>
                        <span className="font-semibold text-ink-primary">
                          {formatCurrency(req.scopeMonthlySpendUsd, 2)} /{' '}
                          {formatCurrency(req.scopeEffectiveLimitUsd, 0)} (
                          {req.scopeUtilizationPct.toFixed(0)}%)
                        </span>
                      </div>
                      <BudgetBar utilizationPct={req.scopeUtilizationPct} compact className="mt-1.5" />
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-tabular text-[11px] text-ink-muted">
                    <span>
                      Requested by {req.requesterName} ({req.requesterEmail})
                    </span>
                    <span>Created {formatDateTime(req.createdAt)}</span>
                    {req.decidedAt ? (
                      <span>
                        Decided {formatDateTime(req.decidedAt)} by {req.approverEmail ?? 'Ops'}
                      </span>
                    ) : null}
                    {req.expiresAt ? <span>Expires {formatDateTime(req.expiresAt)}</span> : null}
                  </div>
                  {req.decisionNote ? (
                    <p className="text-[11.5px] text-ink-secondary">
                      <span className="font-medium text-ink-muted">Decision note:</span>{' '}
                      {req.decisionNote}
                    </p>
                  ) : null}
                </div>

                {req.status === 'pending' ? (
                  canDecide ? (
                    <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
                      <input
                        id={`topup-note-${req.requestId}`}
                        type="text"
                        placeholder="Optional audit note…"
                        value={decisionNotes[req.requestId] ?? ''}
                        onChange={(e) =>
                          setDecisionNotes((prev) => ({
                            ...prev,
                            [req.requestId]: e.target.value,
                          }))
                        }
                        className="ledger-input w-full py-1.5 text-xs sm:w-48"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          id={`topup-approve-${req.requestId}`}
                          data-testid={`topup-approve-${req.requestId}`}
                          disabled={busyId === req.requestId}
                          onClick={() => void handleDecide(req, 'approved')}
                          className="ledger-btn-primary"
                        >
                          <Check className="h-3.5 w-3.5" />
                          Approve
                        </button>
                        <button
                          type="button"
                          id={`topup-reject-${req.requestId}`}
                          data-testid={`topup-reject-${req.requestId}`}
                          disabled={busyId === req.requestId}
                          onClick={() => void handleDecide(req, 'rejected')}
                          className="ledger-btn-secondary"
                        >
                          <X className="h-3.5 w-3.5" />
                          Reject
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      data-testid={`topup-sod-disabled-${req.requestId}`}
                      className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end"
                    >
                      <button
                        type="button"
                        disabled
                        title={
                          selfRequest
                            ? 'Segregation of duties: you cannot approve your own top-up request'
                            : 'Segregation of duties: higher-tier admin approval required'
                        }
                        className="ledger-btn-secondary cursor-not-allowed opacity-55"
                      >
                        <Lock className="h-3.5 w-3.5" />
                        {selfRequest ? 'Self-approval disabled' : 'Approval restricted'}
                      </button>
                      <span className="text-[11px] text-ink-muted">
                        {selfRequest
                          ? 'Requires approval from another manager or admin'
                          : 'Requires approval from a higher-tier administrator'}
                      </span>
                    </div>
                  )
                ) : null}
              </article>
              );
            })}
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
          </>
        )}
      </section>

      {/* New Request / Emergency Override Drawer */}
      <SlideOverDrawer
        open={drawerMode !== null}
        onClose={() => setDrawerMode(null)}
        title={
          drawerMode === 'emergency'
            ? 'Emergency Ops Budget Top-Up'
            : 'Submit Budget Top-Up Request'
        }
        subtitle={
          drawerMode === 'emergency'
            ? 'Immediately applies temporary USD headroom and lifts HTTP 429 hard stops.'
            : 'Queues a manager approval ticket with automatic expiration.'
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
              id="topups-create-submit"
              data-testid="topups-create-submit"
              className="ledger-btn-primary"
              disabled={submitting}
            >
              {submitting
                ? 'Submitting…'
                : drawerMode === 'emergency'
                  ? 'Apply Emergency Top-Up'
                  : 'Submit Request'}
            </button>
          </>
        }
      >
        <form id="topups-create-form" onSubmit={handleCreateSubmit} className="space-y-4">
          {formError ? (
            <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
              {formError}
            </div>
          ) : null}

          <div>
            <label className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Target Scope or Engineer
            </label>
            <AsyncScopePicker
              tree={hierarchy}
              value={scopeSelection}
              allowedScopeTypes={
                drawerMode === 'emergency'
                  ? (['user', 'team', 'bu', 'org'] as ScopeType[])
                  : isTeamManager
                    ? (['user', 'team'] as ScopeType[])
                    : (['user', 'team', 'bu'] as ScopeType[])
              }
              userTeamId={isTeamManager ? userTeamId : null}
              onChange={setScopeSelection}
            />
            <p className="ledger-hint mt-1.5">
              Searches live across all organizations, teams, and engineers.
            </p>
          </div>

          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="tu-amount" className="ledger-label">
                Additional USD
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
                Duration (Days)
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
            <label htmlFor="tu-justification" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Justification
            </label>
            <textarea
              id="tu-justification"
              data-testid="tu-justification"
              rows={3}
              required
              minLength={5}
              placeholder={
                drawerMode === 'emergency'
                  ? 'e.g. Incident triage override — explain why immediate headroom is needed'
                  : 'e.g. Release sprint refactoring quota increase'
              }
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              className="ledger-input resize-none"
            />
          </div>
        </form>
      </SlideOverDrawer>
    </div>
  );
}
