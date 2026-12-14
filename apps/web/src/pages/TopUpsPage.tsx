import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  HierarchyTreeResponse,
  ScopeType,
  TopUpRequest,
  TopUpScopeType,
  TopUpStatus,
  UserRole,
} from '@agy/shared';
import { Check, Plus, RefreshCw, X, Zap } from 'lucide-react';
import {
  applyEmergencyTopUp,
  createTopUp,
  decideTopUp,
  getHierarchy,
  getTopUps,
} from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { TopUpStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  formatCurrency,
  formatDateTime,
  formatScopeLabel,
} from '../utils/format';

type TabFilter = 'pending' | 'approved' | 'rejected' | 'all';

interface TopUpsPageProps {
  operatorEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  onPendingCountChange?: (count: number) => void;
}

export function TopUpsPage({
  operatorEmail,
  userRole = null,
  userTeamId = null,
  onPendingCountChange,
}: TopUpsPageProps) {
  const isAdmin = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const isTeamManager = userRole === 'team_manager';
  const { pushToast } = useToast();
  const [requests, setRequests] = useState<TopUpRequest[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabFilter>('pending');
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create / Emergency drawer
  const [drawerMode, setDrawerMode] = useState<'request' | 'emergency' | null>(null);
  const [scopeType, setScopeType] = useState<ScopeType>('user');
  const [scopeId, setScopeId] = useState('');
  const [amountUsd, setAmountUsd] = useState('150');
  const [durationDays, setDurationDays] = useState('7');
  const [justification, setJustification] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const [topups, tree] = await Promise.all([
          getTopUps(),
          getHierarchy().catch(() => null),
        ]);
        setRequests(topups);
        if (tree) setHierarchy(tree);
        const pendingCount = topups.filter((r) => r.status === 'pending').length;
        onPendingCountChange?.(pendingCount);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load top-up requests');
      } finally {
        setLoading(false);
      }
    },
    [onPendingCountChange],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const userTeamById = useMemo(() => {
    const map: Record<string, string> = {};
    if (!hierarchy) return map;
    for (const org of hierarchy.organizations) {
      for (const bu of org.businessUnits) {
        for (const team of bu.teams) {
          for (const user of team.users) {
            map[user.userId] = team.teamId;
          }
        }
      }
    }
    return map;
  }, [hierarchy]);

  function canDecideRequest(req: TopUpRequest): boolean {
    if (isAdmin) return true;
    if (!isTeamManager || !userTeamId) return false;
    if (req.scopeType === 'team') return req.scopeId === userTeamId;
    if (req.scopeType === 'user') return userTeamById[req.scopeId] === userTeamId;
    return false;
  }

  const scopeOptions = useMemo(() => {
    const out: Record<ScopeType, Array<{ id: string; label: string }>> = {
      org: [],
      bu: [],
      team: [],
      user: [],
    };
    if (!hierarchy) return out;
    for (const org of hierarchy.organizations) {
      out.org.push({ id: org.orgId, label: `${org.name} (${org.utilizationPct.toFixed(1)}%)` });
      for (const bu of org.businessUnits) {
        out.bu.push({ id: bu.buId, label: `${bu.name} (${bu.utilizationPct.toFixed(1)}%)` });
        for (const team of bu.teams) {
          out.team.push({
            id: team.teamId,
            label: `${team.name} — ${bu.name} (${team.utilizationPct.toFixed(1)}%)`,
          });
          for (const user of team.users) {
            out.user.push({
              id: user.userId,
              label: `${user.displayName} (${user.email} · ${user.utilizationPct.toFixed(1)}%)`,
            });
          }
        }
      }
    }
    return out;
  }, [hierarchy]);

  function openDrawer(mode: 'request' | 'emergency') {
    setDrawerMode(mode);
    setScopeType('user');
    setScopeId(scopeOptions.user[0]?.id ?? '');
    setAmountUsd(mode === 'emergency' ? '200' : '125');
    setDurationDays('7');
    setJustification(
      mode === 'emergency'
        ? 'Emergency Ops override to unblock production incident triage'
        : 'Temporary headroom needed for release sprint agentic refactoring',
    );
    setFormError(null);
  }

  useEffect(() => {
    if (!drawerMode) return;
    const opts = scopeOptions[scopeType];
    if (opts.length > 0 && !opts.some((o) => o.id === scopeId)) {
      setScopeId(opts[0].id);
    }
  }, [scopeType, scopeOptions, scopeId, drawerMode]);

  async function handleDecide(req: TopUpRequest, decision: 'approved' | 'rejected') {
    setBusyId(req.requestId);
    try {
      await decideTopUp(req.requestId, {
        decision,
        approverEmail: operatorEmail || 'finops-approver@company.example.com',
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
    setFormError(null);
    setSubmitting(true);
    try {
      const parsedUsd = Number(amountUsd);
      const parsedDays = Math.round(Number(durationDays));
      if (drawerMode === 'emergency') {
        await applyEmergencyTopUp({
          scopeType,
          scopeId,
          amountUsd: parsedUsd,
          durationDays: parsedDays,
          reason: justification.trim(),
          operatorEmail: operatorEmail || 'ops-oncall@company.example.com',
        });
        pushToast({
          variant: 'success',
          title: 'Emergency Ops Top-Up activated',
          description: `Added +${formatCurrency(parsedUsd, 2)} for ${parsedDays}d immediately.`,
        });
      } else {
        const reqScopeType: TopUpScopeType =
          scopeType === 'org' ? 'bu' : (scopeType as TopUpScopeType);
        await createTopUp({
          scopeType: reqScopeType,
          scopeId,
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

  const counts = useMemo(() => {
    const map: Record<TopUpStatus, number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      expired: 0,
    };
    for (const r of requests) map[r.status] = (map[r.status] ?? 0) + 1;
    return map;
  }, [requests]);

  const filtered = useMemo(() => {
    if (activeTab === 'all') return requests;
    return requests.filter((r) => r.status === activeTab);
  }, [requests, activeTab]);

  if (loading && requests.length === 0) return <LoadingLedger rows={5} />;
  if (error && requests.length === 0) {
    return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  }

  const tabs: Array<{ id: TabFilter; label: string; count: number }> = [
    { id: 'pending', label: 'Pending', count: counts.pending },
    { id: 'approved', label: 'Approved', count: counts.approved },
    { id: 'rejected', label: 'Rejected', count: counts.rejected },
    { id: 'all', label: 'All History', count: requests.length },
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
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === tab.id
                  ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                  : 'text-ink-secondary hover:text-ink-primary'
              }`}
            >
              {tab.label}
              <span className="ml-1.5 font-mono-tabular text-[11px] text-ink-muted">
                {tab.count}
              </span>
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
        {filtered.length === 0 ? (
          <EmptyState
            title={`No ${activeTab === 'all' ? '' : activeTab} top-up requests`}
            description="Submit a new quota request or apply an immediate Ops emergency override when a developer or team hits 100%."
          />
        ) : (
          <div className="divide-y divide-border">
            {filtered.map((req) => (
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
                    <span className="font-mono-tabular text-xs font-semibold text-accent">
                      +{formatCurrency(req.requestedUsd, 2)} · {req.durationDays}d
                    </span>
                  </div>

                  <p className="text-xs leading-relaxed text-ink-secondary">{req.justification}</p>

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

                {req.status === 'pending' && canDecideRequest(req) ? (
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
                ) : null}
              </article>
            ))}
          </div>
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
            <label htmlFor="tu-scope-type" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Target Scope Level
            </label>
            <select
              id="tu-scope-type"
              value={scopeType}
              onChange={(e) => setScopeType(e.target.value as ScopeType)}
              className="ledger-input"
            >
              <option value="user">Individual Engineer</option>
              <option value="team">Engineering Team</option>
              <option value="bu">Business Unit</option>
              {drawerMode === 'emergency' ? <option value="org">Organization</option> : null}
            </select>
          </div>

          <div>
            <label htmlFor="tu-scope-id" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Target Entity
            </label>
            <select
              id="tu-scope-id"
              data-testid="tu-scope-id"
              value={scopeId}
              onChange={(e) => setScopeId(e.target.value)}
              required
              className="ledger-input"
            >
              {scopeOptions[scopeType].map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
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
