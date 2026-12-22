import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  getRoleCapabilities,
  type HierarchyTreeResponse,
  type PaginatedUsersResponse,
  type ScopeType,
  type TopUpRequest,
  type TopUpScopeType,
  type UserRole,
} from '@agy/shared';
import {
  Building2,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  DollarSign,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  User,
  Users,
  X,
  Zap,
} from 'lucide-react';
import {
  applyEmergencyTopUp,
  cancelOrRevokeTopUp,
  createTopUp,
  decideTopUp,
  getHierarchy,
  getPaginatedUsers,
  getTopUpsPage,
} from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import {
  PrelineEmptyState,
  PropertyGridRow,
  SegmentedMicroMeter,
} from '../components/preline/PrelinePrimitives';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag, TopUpStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatDateTime,
  formatScopeLabel,
  formatSpendPrecise,
} from '../utils/format';

type TabFilter = 'pending' | 'approved' | 'rejected' | 'expired' | 'all';

interface TopUpsPageProps {
  operatorEmail?: string | null;
  userRole?: UserRole | null;
  isOrgAdmin?: boolean;
  currentUserId?: string | null;
  currentBuId?: string | null;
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

function scopeIcon(scopeType: TopUpScopeType) {
  switch (scopeType) {
    case 'bu':
      return <Building2 className="size-4" strokeWidth={1.75} />;
    case 'team':
      return <Users className="size-4" strokeWidth={1.75} />;
    case 'user':
    default:
      return <User className="size-4" strokeWidth={1.75} />;
  }
}

export function TopUpsPage({
  operatorEmail = null,
  userRole = null,
  isOrgAdmin: isOrgAdminProp,
  currentUserId = null,
  currentBuId = null,
  userTeamId = null,
  onPendingCountChange,
  onDecided,
}: TopUpsPageProps) {
  const roleCaps = getRoleCapabilities(userRole);
  const isOrgAdmin = isOrgAdminProp ?? userRole === 'org_admin';
  const isBuAdmin = userRole === 'bu_admin';
  const isTeamManager = userRole === 'team_manager';
  const isReadOnlyViewer = userRole === 'finops_viewer' || userRole === 'security_auditor';
  const canRequestTopUp = !isReadOnlyViewer && userRole !== null;
  const canIssueEmergency = roleCaps.canIssueEmergencyTopUp;
  const useBuScopedEmergencyPicker = isBuAdmin;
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
  const [confirmCancelOrRevokeId, setConfirmCancelOrRevokeId] = useState<string | null>(null);
  const [revokeReasonById, setRevokeReasonById] = useState<Record<string, string>>({});

  // Create / Emergency drawer (1,000+ user scalable AsyncScopePicker + BU Admin SoD-filtered picker)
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

  // BU-scoped teams for BU Admin emergency picker (excludes org & bu scopes completely)
  const buEmergencyTeams = useMemo(() => {
    const out: Array<{ teamId: string; name: string; buName: string; userCount: number }> = [];
    for (const org of hierarchy?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        if (currentBuId && bu.buId !== currentBuId) continue;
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
  }, [hierarchy, currentBuId, buEmergencyQuery]);

  // Async server-backed user search for BU Admin emergency top-ups (excludes self & org_admin)
  useEffect(() => {
    if (drawerMode !== 'emergency' || !useBuScopedEmergencyPicker || buEmergencyTab !== 'user') {
      return;
    }
    let active = true;
    setBuEmergencyLoadingUsers(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({
        q: buEmergencyQuery.trim() || undefined,
        buId: currentBuId || undefined,
        userStatus: 'active',
        sortBy: 'spend_desc',
        page: 1,
        pageSize: 20,
      })
        .then((res) => {
          if (!active) return;
          const filtered = res.items.filter(
            (u) =>
              u.userId !== currentUserId &&
              (!operatorEmail ||
                u.email.trim().toLowerCase() !== operatorEmail.trim().toLowerCase()) &&
              u.role !== 'org_admin',
          );
          setBuEmergencyUsers(filtered);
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
  }, [
    drawerMode,
    useBuScopedEmergencyPicker,
    buEmergencyTab,
    buEmergencyQuery,
    currentBuId,
    currentUserId,
    operatorEmail,
  ]);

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
    if (currentUserId && req.requesterUserId === currentUserId) return true;
    if (
      operatorEmail &&
      req.requesterEmail.trim().toLowerCase() === operatorEmail.trim().toLowerCase()
    ) {
      return true;
    }
    return false;
  }

  function isSelfTargetRequest(req: TopUpRequest): boolean {
    return req.scopeType === 'user' && Boolean(currentUserId) && req.scopeId === currentUserId;
  }

  function canDecideRequest(req: TopUpRequest): boolean {
    if (req.status !== 'pending') return false;
    if (!roleCaps.canApproveTopUps) return false;
    if (isSelfAuthoredRequest(req)) return false;
    if (isSelfTargetRequest(req)) return false;
    if (typeof req.canDecide === 'boolean') return req.canDecide;
    if (isOrgAdmin) return true;
    if (isBuAdmin) {
      if (req.scopeType === 'bu' && currentBuId && req.scopeId === currentBuId) return false;
      return true;
    }
    if (!isTeamManager || !userTeamId) return false;
    return req.scopeType === 'user';
  }

  function openDrawer(mode: 'request' | 'emergency') {
    if (isReadOnlyViewer) return;
    if (mode === 'emergency' && !canIssueEmergency) return;
    setDrawerMode(mode);
    setBuEmergencyTab('team');
    setBuEmergencyQuery('');
    const candidateBus =
      isBuAdmin && currentBuId
        ? (hierarchy?.organizations[0]?.businessUnits ?? []).filter((b) => b.buId === currentBuId)
        : (hierarchy?.organizations[0]?.businessUnits ?? []);
    const defaultTeam = isTeamManager && userTeamId
      ? candidateBus.flatMap((b) => b.teams).find((t) => t.teamId === userTeamId)
      : candidateBus[0]?.teams[0];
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

  async function handleCancelOrRevoke(req: TopUpRequest) {
    const isRevoke = req.status === 'approved';
    const reason = revokeReasonById[req.requestId]?.trim() || undefined;
    setBusyId(req.requestId);
    try {
      await cancelOrRevokeTopUp(req.requestId, reason);
      setConfirmCancelOrRevokeId(null);
      setRevokeReasonById((prev) => {
        const next = { ...prev };
        delete next[req.requestId];
        return next;
      });
      pushToast({
        variant: isRevoke ? 'info' : 'success',
        title: isRevoke
          ? `Revoked +${formatCurrency(req.requestedUsd, 0)} grant for ${req.scopeName}`
          : `Cancelled pending top-up for ${req.scopeName}`,
        description: isRevoke
          ? 'Active temporary headroom removed and synced immediately to Gateway Redis.'
          : 'Pending request withdrawn from the approval queue.',
      });
      onDecided?.();
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: isRevoke ? 'Revoke grant failed' : 'Cancel request failed',
        description: err instanceof Error ? err.message : 'Unable to update top-up request',
      });
    } finally {
      setBusyId(null);
    }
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
    if (drawerMode === 'emergency' && isBuAdmin) {
      if (scopeSelection.scopeType === 'org' || scopeSelection.scopeType === 'bu') {
        setFormError(
          'Segregation of duties: BU Admins cannot issue emergency top-ups to Org or Business Unit scopes.',
        );
        return;
      }
      if (
        scopeSelection.scopeType === 'user' &&
        ((currentUserId && scopeSelection.scopeId === currentUserId) ||
          scopeSelection.user?.role === 'org_admin')
      ) {
        setFormError(
          'Segregation of duties: BU Admins cannot issue emergency top-ups to themselves or Org Admins.',
        );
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

  const rangeFrom = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeTo = Math.min(page * pageSize, total);

  return (
    <div className="space-y-4" data-testid="topups-page">
      {/* Preline CRM Underline Status Tabs + Action Toolbar */}
      <div className="preline-card flex flex-wrap items-center justify-between gap-3 px-5">
        <div
          role="tablist"
          aria-label="Top-up status tabs"
          className="flex max-w-full items-center gap-1 overflow-x-auto whitespace-nowrap no-scrollbar"
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                id={`topups-tab-${tab.id}`}
                data-testid={`topups-tab-${tab.id}`}
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  setActiveTab(tab.id);
                  setPage(1);
                }}
                className={cn(
                  'relative -mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-3 text-[13px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                  isActive
                    ? 'border-plot text-plot'
                    : 'border-transparent text-muted hover:border-line-strong hover:text-ink',
                )}
              >
                <span>{tab.label}</span>
                {tab.badge !== undefined ? (
                  <span
                    className={cn(
                      'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono-tabular text-[11px] leading-none font-semibold',
                      tab.badge > 0
                        ? 'border border-status-alert-border bg-status-alert-bg text-status-alert'
                        : 'bg-well text-mid',
                    )}
                  >
                    {tab.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 py-2.5">
          <button
            type="button"
            id="topups-refresh-btn"
            onClick={() => void loadData(true)}
            className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
          >
            <RefreshCw className="size-3.5" strokeWidth={1.75} />
            Refresh
          </button>
          {canRequestTopUp ? (
            <button
              type="button"
              id="btn-new-topup-request"
              data-testid="btn-new-topup-request"
              onClick={() => openDrawer('request')}
              className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
            >
              <Plus className="size-3.5" strokeWidth={2} />
              New Request
            </button>
          ) : null}
          {canIssueEmergency ? (
            <button
              type="button"
              id="btn-emergency-topup"
              data-testid="btn-emergency-topup"
              onClick={() => openDrawer('emergency')}
              className="ledger-btn-primary h-8 px-3 text-[12px]"
            >
              <Zap className="size-3.5" strokeWidth={2} />
              Emergency Top-Up
            </button>
          ) : null}
        </div>
      </div>

      {/* Queue Cards (Preline CRM Invoices / Tasks Pattern) */}
      {requests.length === 0 ? (
        <section className="preline-card">
          <PrelineEmptyState
            title={
              activeTab === 'pending'
                ? 'No pending top-up approvals'
                : activeTab === 'all'
                  ? 'No top-up history yet'
                  : `No ${activeTab} top-up requests`
            }
            description={
              activeTab === 'pending'
                ? isReadOnlyViewer
                  ? 'All budget override requests are clear. Read-only viewers have visibility into top-up approvals without mutating privileges.'
                  : 'All budget override requests are clear. Submit a new quota request or apply an emergency Ops override if a scope reaches 100%.'
                : 'No quota top-up tickets match this lifecycle filter.'
            }
            actionLabel={
              canIssueEmergency
                ? 'Emergency Top-Up'
                : canRequestTopUp
                  ? 'New Request'
                  : undefined
            }
            onAction={
              canIssueEmergency
                ? () => openDrawer('emergency')
                : canRequestTopUp
                  ? () => openDrawer('request')
                  : undefined
            }
          />
        </section>
      ) : (
        <div className="space-y-3">
          {requests.map((req) => {
            const selfRequest = isSelfAuthoredRequest(req) || isSelfTargetRequest(req);
            const canDecide = canDecideRequest(req);
            const isApprovedActive =
              req.status === 'approved' &&
              (!req.expiresAt || Date.parse(req.expiresAt) > Date.now());
            const canCancelPending =
              req.status === 'pending' &&
              !isReadOnlyViewer &&
              (isSelfAuthoredRequest(req) || isOrgAdmin || isBuAdmin || canDecide);
            const canRevokeApproved =
              isApprovedActive &&
              !isReadOnlyViewer &&
              (isOrgAdmin || isBuAdmin || roleCaps.canIssueEmergencyTopUp || roleCaps.canApproveTopUps);
            const isConfirmingCancelOrRevoke = confirmCancelOrRevokeId === req.requestId;
            const pendingAge = req.status === 'pending' ? formatPendingAge(req.createdAt) : null;
            const hasScopeMetrics =
              req.status === 'pending' &&
              req.scopeEffectiveLimitUsd !== undefined &&
              req.scopeMonthlySpendUsd !== undefined &&
              req.scopeUtilizationPct !== undefined;
            const meterTone =
              (req.scopeUtilizationPct ?? 0) >= 100
                ? 'blocked'
                : (req.scopeUtilizationPct ?? 0) >= 85
                  ? 'alert'
                  : 'primary';

            return (
              <article
                key={req.requestId}
                data-testid={`topup-row-${req.requestId}`}
                className="overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-ledger)] transition-colors hover:border-line-strong"
              >
                {/* Card Header Band */}
                <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-well text-mid">
                      {scopeIcon(req.scopeType)}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-[14.5px] font-semibold text-ink">
                          {req.scopeName}
                        </h3>
                        <span className="rounded-md border border-line bg-paper px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid uppercase">
                          {formatScopeLabel(req.scopeType)}
                        </span>
                        <TopUpStatusTag status={req.status} />
                        {pendingAge ? (
                          <span
                            data-testid={`topup-age-${req.requestId}`}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium',
                              pendingAge.isStale
                                ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                                : 'border-line bg-well text-mid',
                            )}
                          >
                            <Clock className="size-3" strokeWidth={1.75} />
                            {pendingAge.label}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-mid">{req.justification}</p>
                    </div>
                  </div>

                  <div className="shrink-0 text-left font-mono-tabular sm:text-right">
                    <p className="text-[16px] leading-5 font-semibold text-plot">
                      +{formatCurrency(req.requestedUsd, 2)}
                    </p>
                    <p className="mt-0.5 text-[11px] text-muted">
                      {req.durationDays}d temporary window
                    </p>
                  </div>
                </div>

                {/* Card Metadata & Scope Impact Band */}
                <div className="space-y-3 border-t border-line/80 bg-paper/45 px-5 py-3.5">
                  {hasScopeMetrics ? (
                    <div className="grid grid-cols-1 items-center gap-3 rounded-lg border border-line bg-card px-3.5 py-2.5 sm:grid-cols-2">
                      <div className="min-w-0">
                        <div className="flex items-center justify-between gap-2 text-[11.5px]">
                          <span className="text-muted">Current MTD utilization</span>
                          <span className="font-mono-tabular font-semibold text-ink">
                            {formatSpendPrecise(req.scopeMonthlySpendUsd)} /{' '}
                            {formatCurrency(req.scopeEffectiveLimitUsd, 0)} (
                            {(req.scopeUtilizationPct ?? 0).toFixed(0)}%)
                          </span>
                        </div>
                        <SegmentedMicroMeter
                          valuePct={req.scopeUtilizationPct ?? 0}
                          segments={5}
                          tone={meterTone}
                          className="mt-1.5"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2 border-t border-line/70 pt-2 text-[11.5px] sm:justify-end sm:border-t-0 sm:border-l sm:pt-0 sm:pl-3.5">
                        <span className="text-muted">Post-approval ceiling</span>
                        <span className="rounded-md border border-accent-border bg-accent-subtle px-2 py-0.5 font-mono-tabular font-semibold text-plot">
                          {formatCurrency(
                            (req.scopeEffectiveLimitUsd ?? 0) + req.requestedUsd,
                            0,
                          )}
                        </span>
                      </div>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-tabular text-[11px] text-muted">
                    <span>
                      Requested by <strong className="font-medium text-ink">{req.requesterName}</strong> (
                      {req.requesterEmail})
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
                    <p className="text-[11.5px] text-mid">
                      <span className="font-medium text-muted">Decision note:</span>{' '}
                      {req.decisionNote}
                    </p>
                  ) : null}
                </div>

                {/* Pending Approval Decision / SoD Guardrail Footer */}
                {req.status === 'pending' && !isReadOnlyViewer ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-card px-5 py-3">
                    {canDecide ? (
                      <>
                        <div className="min-w-[200px] flex-1 sm:max-w-sm">
                          <input
                            id={`topup-note-${req.requestId}`}
                            type="text"
                            aria-label={`Audit decision note for ${req.scopeName}`}
                            placeholder="Optional audit note…"
                            value={decisionNotes[req.requestId] ?? ''}
                            onChange={(e) =>
                              setDecisionNotes((prev) => ({
                                ...prev,
                                [req.requestId]: e.target.value,
                              }))
                            }
                            className="preline-search-soft py-1.5 text-xs"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {canCancelPending ? (
                            isConfirmingCancelOrRevoke ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`topup-confirm-cancel-${req.requestId}`}
                                  disabled={busyId === req.requestId}
                                  onClick={() => void handleCancelOrRevoke(req)}
                                  className="rounded-lg bg-red-600 px-2.5 py-1.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                                >
                                  {busyId === req.requestId ? 'Cancelling…' : 'Confirm Cancel'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmCancelOrRevokeId(null)}
                                  className="ledger-btn-secondary h-8 px-2.5 text-[11.5px]"
                                >
                                  Keep
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                data-testid={`topup-cancel-${req.requestId}`}
                                disabled={busyId === req.requestId}
                                onClick={() => setConfirmCancelOrRevokeId(req.requestId)}
                                className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium text-muted transition-colors hover:bg-well hover:text-ink"
                              >
                                Cancel
                              </button>
                            )
                          ) : null}
                          <button
                            type="button"
                            id={`topup-reject-${req.requestId}`}
                            data-testid={`topup-reject-${req.requestId}`}
                            disabled={busyId === req.requestId}
                            onClick={() => void handleDecide(req, 'rejected')}
                            className="ledger-btn-secondary h-8 px-3 text-[12px]"
                          >
                            <X className="size-3.5" strokeWidth={1.75} />
                            Reject
                          </button>
                          <button
                            type="button"
                            id={`topup-approve-${req.requestId}`}
                            data-testid={`topup-approve-${req.requestId}`}
                            disabled={busyId === req.requestId}
                            onClick={() => void handleDecide(req, 'approved')}
                            className="ledger-btn-primary h-8 px-3 text-[12px]"
                          >
                            <Check className="size-3.5" strokeWidth={2} />
                            Approve
                          </button>
                        </div>
                      </>
                    ) : (
                      <div
                        data-testid={`topup-sod-disabled-${req.requestId}`}
                        className="flex w-full flex-wrap items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-2 text-xs text-muted">
                          <Lock className="size-3.5 shrink-0 text-status-alert" strokeWidth={1.75} />
                          <span>
                            {selfRequest
                              ? 'Segregation of duties: requires approval from another manager or admin.'
                              : 'Segregation of duties: requires approval from a higher-tier administrator.'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {canCancelPending ? (
                            isConfirmingCancelOrRevoke ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`topup-confirm-cancel-${req.requestId}`}
                                  disabled={busyId === req.requestId}
                                  onClick={() => void handleCancelOrRevoke(req)}
                                  className="rounded-lg bg-red-600 px-2.5 py-1.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                                >
                                  {busyId === req.requestId ? 'Cancelling…' : 'Confirm Cancel'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmCancelOrRevokeId(null)}
                                  className="ledger-btn-secondary h-8 px-2.5 text-[11.5px]"
                                >
                                  Keep
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                data-testid={`topup-cancel-${req.requestId}`}
                                disabled={busyId === req.requestId}
                                onClick={() => setConfirmCancelOrRevokeId(req.requestId)}
                                className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                              >
                                Cancel
                              </button>
                            )
                          ) : null}
                          <button
                            type="button"
                            disabled
                            title={
                              selfRequest
                                ? 'Segregation of duties: you cannot approve your own top-up request'
                                : 'Segregation of duties: higher-tier admin approval required'
                            }
                            className="ledger-btn-secondary h-8 cursor-not-allowed px-3 text-[12px] opacity-55"
                          >
                            <Lock className="size-3.5" strokeWidth={1.75} />
                            {selfRequest ? 'Self-approval disabled' : 'Approval restricted'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : canRevokeApproved ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-card px-5 py-2.5">
                    {isConfirmingCancelOrRevoke ? (
                      <>
                        <div className="min-w-[200px] flex-1 sm:max-w-sm">
                          <input
                            type="text"
                            aria-label={`Revocation reason for ${req.scopeName}`}
                            placeholder="Optional revocation reason…"
                            value={revokeReasonById[req.requestId] ?? ''}
                            onChange={(e) =>
                              setRevokeReasonById((prev) => ({
                                ...prev,
                                [req.requestId]: e.target.value,
                              }))
                            }
                            className="preline-search-soft py-1.5 text-xs"
                          />
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setConfirmCancelOrRevokeId(null)}
                            className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                          >
                            Keep Grant
                          </button>
                          <button
                            type="button"
                            data-testid={`topup-confirm-revoke-${req.requestId}`}
                            disabled={busyId === req.requestId}
                            onClick={() => void handleCancelOrRevoke(req)}
                            className="rounded-lg bg-red-600 px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                          >
                            {busyId === req.requestId ? 'Revoking…' : 'Confirm Revoke Grant'}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <span className="text-[11.5px] text-muted">
                          Active temporary grant — revoking immediately removes this headroom from
                          the effective ceiling.
                        </span>
                        <button
                          type="button"
                          data-testid={`topup-revoke-${req.requestId}`}
                          disabled={busyId === req.requestId}
                          onClick={() => setConfirmCancelOrRevokeId(req.requestId)}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-[11.5px] font-medium text-status-blocked transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg"
                        >
                          <ShieldOff className="size-3" strokeWidth={1.75} />
                          Revoke Grant
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </article>
            );
          })}

          {total > pageSize || page > 1 ? (
            <div className="preline-card flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-[12.5px] text-mid">
              <span className="font-mono-tabular">
                Showing{' '}
                <strong className="font-semibold text-ink">
                  {rangeFrom.toLocaleString('en-US')}
                </strong>
                –
                <strong className="font-semibold text-ink">
                  {rangeTo.toLocaleString('en-US')}
                </strong>{' '}
                of{' '}
                <strong className="font-semibold text-ink">
                  {total.toLocaleString('en-US')}
                </strong>{' '}
                requests
              </span>

              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1.5 text-[12px] text-muted">
                  <span>Rows</span>
                  <select
                    aria-label="Rows per page"
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                    className="h-8 rounded-lg border border-line bg-card px-2 font-mono-tabular text-[12px] text-ink focus:border-plot focus:outline-none"
                  >
                    <option value={25}>25</option>
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                  </select>
                </label>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage(Math.max(1, page - 1))}
                    aria-label="Previous page"
                    className="grid size-8 place-items-center rounded-lg border border-line bg-card text-ink transition-colors hover:bg-well disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <ChevronLeft className="size-3.5" strokeWidth={1.75} />
                  </button>
                  <span className="inline-flex h-8 min-w-8 items-center justify-center rounded-lg border border-line bg-paper px-2.5 font-mono-tabular text-[12px] font-semibold text-ink">
                    {page}
                  </span>
                  <span className="text-[12px] text-muted">
                    of <span className="font-mono-tabular text-mid">{Math.max(1, totalPages)}</span>
                  </span>
                  <button
                    type="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage(Math.min(totalPages, page + 1))}
                    aria-label="Next page"
                    className="grid size-8 place-items-center rounded-lg border border-line bg-card text-ink transition-colors hover:bg-well disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <ChevronRight className="size-3.5" strokeWidth={1.75} />
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}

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
        <form id="topups-create-form" onSubmit={handleCreateSubmit} className="space-y-5">
          {/* Notion-Style PropertyGridRow Summary Header */}
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-1.5">
            <PropertyGridRow icon={<Layers className="size-3.5" />} label="Scope">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid uppercase">
                  {formatScopeLabel(scopeSelection.scopeType)}
                </span>
                <span className="truncate font-medium text-ink">
                  {scopeSelection.scopeId ? scopeSelection.label : 'Select target below'}
                </span>
              </div>
            </PropertyGridRow>
            <PropertyGridRow icon={<DollarSign className="size-3.5" />} label="Headroom">
              <span className="font-mono-tabular font-semibold text-plot">
                +{formatCurrency(Number(amountUsd) || 0, 2)}
              </span>
            </PropertyGridRow>
            <PropertyGridRow icon={<Calendar className="size-3.5" />} label="Auto-Expire">
              <span className="font-mono-tabular text-mid">
                {Math.max(1, Math.round(Number(durationDays) || 1))} days from activation
              </span>
            </PropertyGridRow>
            <PropertyGridRow
              icon={<ShieldCheck className="size-3.5" />}
              label="Guardrail Mode"
            >
              <StatusTag
                label={drawerMode === 'emergency' ? 'Immediate Override' : 'Manager Approval'}
                tone={drawerMode === 'emergency' ? 'alert' : 'cobalt'}
              />
            </PropertyGridRow>
          </div>

          {formError ? (
            <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
              {formError}
            </div>
          ) : null}

          <div>
            <label className="mb-1.5 block text-xs font-medium text-mid">
              Target Scope or Engineer
            </label>
            {drawerMode === 'emergency' && useBuScopedEmergencyPicker ? (
              <div
                data-testid="bu-admin-emergency-target-picker"
                className="space-y-2.5 rounded-xl border border-line bg-paper/60 p-3"
              >
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-well p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setBuEmergencyTab('team');
                      setBuEmergencyQuery('');
                    }}
                    className={cn(
                      'rounded-md py-1 text-xs font-medium transition-colors',
                      buEmergencyTab === 'team'
                        ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                        : 'text-mid hover:text-ink',
                    )}
                  >
                    Team (Own BU)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBuEmergencyTab('user');
                      setBuEmergencyQuery('');
                    }}
                    className={cn(
                      'rounded-md py-1 text-xs font-medium transition-colors',
                      buEmergencyTab === 'user'
                        ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                        : 'text-mid hover:text-ink',
                    )}
                  >
                    Engineer (Own BU)
                  </button>
                </div>

                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
                    strokeWidth={1.75}
                  />
                  <input
                    type="text"
                    value={buEmergencyQuery}
                    onChange={(e) => setBuEmergencyQuery(e.target.value)}
                    placeholder={
                      buEmergencyTab === 'user'
                        ? 'Search engineers in your BU (excludes self & Org Admins)…'
                        : 'Filter teams in your BU…'
                    }
                    className="w-full rounded-lg border border-line bg-card py-1.5 pr-3 pl-8 text-xs text-ink placeholder:text-muted focus:border-plot focus:outline-none"
                  />
                </div>

                <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-card p-1">
                  {buEmergencyTab === 'team' ? (
                    buEmergencyTeams.length === 0 ? (
                      <p className="px-2.5 py-4 text-center text-xs text-muted">
                        No teams found in your Business Unit
                      </p>
                    ) : (
                      <ul className="space-y-0.5">
                        {buEmergencyTeams.map((tm) => {
                          const selected =
                            scopeSelection.scopeType === 'team' &&
                            scopeSelection.scopeId === tm.teamId;
                          return (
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
                                  'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors',
                                  selected ? 'bg-accent-subtle text-ink font-medium' : 'hover:bg-well/70',
                                )}
                              >
                                <span className="truncate">{tm.name}</span>
                                <span className="shrink-0 font-mono-tabular text-[11px] text-muted">
                                  {tm.userCount} users
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )
                  ) : buEmergencyLoadingUsers ? (
                    <p className="px-2.5 py-4 text-center text-xs text-muted">
                      Searching directory…
                    </p>
                  ) : buEmergencyUsers.length === 0 ? (
                    <p className="px-2.5 py-4 text-center text-xs text-muted">
                      No eligible engineers found
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {buEmergencyUsers.map((u) => {
                        const selected =
                          scopeSelection.scopeType === 'user' &&
                          scopeSelection.scopeId === u.userId;
                        return (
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
                                'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors',
                                selected ? 'bg-accent-subtle text-ink font-medium' : 'hover:bg-well/70',
                              )}
                            >
                              <div className="min-w-0">
                                <p className="truncate font-medium text-ink">{u.displayName}</p>
                                <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                                  {u.email} · {u.teamName}
                                </p>
                              </div>
                              <span className="shrink-0 font-mono-tabular text-[11px] text-mid">
                                ${u.monthlySpendUsd.toFixed(0)}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
                <p className="text-[11px] text-muted">
                  Segregation of duties: BU Admins may issue emergency top-ups to teams and non-admin
                  members within their own Business Unit only (Org, own BU, self, and Org Admins are
                  excluded).
                </p>
              </div>
            ) : (
              <>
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
              </>
            )}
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
            <label htmlFor="tu-justification" className="mb-1.5 block text-xs font-medium text-mid">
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
