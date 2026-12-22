import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AccessReviewCampaign,
  AccessReviewCampaignStatus,
  AccessReviewScopeType,
} from '@agy/shared';
import { RefreshCw, Search, X } from 'lucide-react';
import {
  createAccessReviewCampaign,
  decideAccessReviewItem,
  getAccessReviewCampaign,
  listAccessReviews,
  type EnrichedAccessReviewItem,
  type EnrichedAccessReviewWithItems,
} from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatRoleLabel,
  pluralize,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { MenuButton } from '../ui/Menu';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';

type ReviewStatusFilter = 'all' | AccessReviewCampaignStatus;

function parseStatus(raw: string | undefined): ReviewStatusFilter {
  if (raw === 'open' || raw === 'in_progress' || raw === 'completed' || raw === 'canceled') {
    return raw;
  }
  return 'all';
}

function getDefaultQuarterLabel(): string {
  const now = new Date();
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${now.getUTCFullYear()}-Q${q}`;
}

function reviewCampaignBadge(status: AccessReviewCampaignStatus): {
  label: string;
  tone: 'healthy' | 'alert' | 'cobalt' | 'neutral';
} {
  switch (status) {
    case 'completed':
      return { label: 'Completed', tone: 'healthy' };
    case 'in_progress':
      return { label: 'In progress', tone: 'cobalt' };
    case 'open':
      return { label: 'Open', tone: 'alert' };
    case 'canceled':
      return { label: 'Canceled', tone: 'neutral' };
  }
}

function reviewItemBadge(item: EnrichedAccessReviewItem): {
  label: string;
  tone: 'healthy' | 'alert' | 'blocked' | 'neutral';
} {
  switch (item.decision) {
    case 'certify':
      return { label: 'Certified', tone: 'healthy' };
    case 'downgrade':
      return {
        label: item.newRole ? `Demoted to ${formatRoleLabel(item.newRole)}` : 'Demoted',
        tone: 'alert',
      };
    case 'revoke':
      return { label: 'Revoked', tone: 'blocked' };
    default:
      return { label: 'Waiting', tone: 'neutral' };
  }
}

export interface AccessReviewsViewProps {
  launchOpen: boolean;
  onOpenLaunch: () => void;
  onCloseLaunch: () => void;
}

const ITEMS_PER_PAGE = 25;

export function AccessReviewsView({
  launchOpen,
  onOpenLaunch,
  onCloseLaunch,
}: AccessReviewsViewProps) {
  const { route, setParams } = useRoute();
  const { role, tree, refreshInbox } = useSession();
  const { pushToast } = useToast();

  const isBuAdmin = role === 'bu_admin';
  const canWrite = !role || role === 'org_admin' || isBuAdmin;
  const statusFilter = parseStatus(route.params.status);
  const selectedReviewId = route.params.item ?? null;

  const [campaigns, setCampaigns] = useState<AccessReviewCampaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  // Launch form state
  const [campaignName, setCampaignName] = useState('');
  const [quarterLabel, setQuarterLabel] = useState(getDefaultQuarterLabel);
  const [scopeType, setScopeType] = useState<AccessReviewScopeType>(isBuAdmin ? 'bu' : 'org');
  const [scopeId, setScopeId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  // Campaign detail drawer state
  const [activeReview, setActiveReview] = useState<EnrichedAccessReviewWithItems | null>(null);
  const [loadingReview, setLoadingReview] = useState(false);
  const [reviewLoadError, setReviewLoadError] = useState<string | null>(null);
  const [itemSearch, setItemSearch] = useState('');
  const [itemFilter, setItemFilter] = useState<'all' | 'pending' | 'certify' | 'downgrade' | 'revoke'>('all');
  const [itemPage, setItemPage] = useState(1);
  const [decidingItemId, setDecidingItemId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    item: EnrichedAccessReviewItem;
    decision: 'downgrade' | 'revoke';
  } | null>(null);

  const buOptions = useMemo(
    () => (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [tree],
  );
  const teamOptions = useMemo(
    () =>
      buOptions.flatMap((b) =>
        b.teams
          .filter((t) => t.active)
          .map((t) => ({ teamId: t.teamId, name: t.name, buName: b.name })),
      ),
    [buOptions],
  );

  const scopeNameLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const org of tree?.organizations ?? []) {
      map.set(`org:${org.orgId}`, org.name);
      for (const b of org.businessUnits) {
        map.set(`bu:${b.buId}`, b.name);
        for (const t of b.teams) {
          map.set(`team:${t.teamId}`, `${b.name} / ${t.name}`);
        }
      }
    }
    return map;
  }, [tree]);

  // Reset launch form when opened
  useEffect(() => {
    if (!launchOpen) return;
    const q = getDefaultQuarterLabel();
    setQuarterLabel(q);
    setCampaignName(`${q} access review`);
    setScopeType(isBuAdmin ? 'bu' : 'org');
    setScopeId(isBuAdmin ? (buOptions[0]?.buId ?? '') : '');
    setDueDate('');
    setLaunchError(null);
  }, [launchOpen, isBuAdmin, buOptions]);

  // Load campaigns list
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    listAccessReviews({ status: statusFilter })
      .then((list) => {
        if (active) setCampaigns(list);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load access reviews.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statusFilter, reloadTick]);

  // Load selected campaign when `?item=` is set in the URL
  useEffect(() => {
    if (!selectedReviewId) {
      setActiveReview(null);
      setReviewLoadError(null);
      setLoadingReview(false);
      return;
    }
    let active = true;
    setLoadingReview(true);
    setReviewLoadError(null);
    setItemSearch('');
    setItemFilter('all');
    setItemPage(1);
    getAccessReviewCampaign(selectedReviewId)
      .then((full) => {
        if (active) setActiveReview(full);
      })
      .catch((err) => {
        if (active) {
          setActiveReview(null);
          setReviewLoadError(
            err instanceof Error ? err.message : 'Unable to load access review details.',
          );
        }
      })
      .finally(() => {
        if (active) setLoadingReview(false);
      });
    return () => {
      active = false;
    };
  }, [selectedReviewId]);

  const openCampaign = useCallback(
    (reviewId: string) => {
      setParams({ item: reviewId }, { replace: false });
    },
    [setParams],
  );

  const closeCampaign = useCallback(() => {
    setParams({ item: undefined }, { replace: true });
  }, [setParams]);

  async function handleLaunchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLaunchError(null);
    if (campaignName.trim().length < 2) {
      setLaunchError('Enter a name for this review.');
      return;
    }
    if ((scopeType === 'bu' || scopeType === 'team') && !scopeId) {
      setLaunchError(`Select a ${scopeType === 'bu' ? 'business unit' : 'team'}.`);
      return;
    }
    setLaunching(true);
    try {
      const created = await createAccessReviewCampaign({
        name: campaignName.trim(),
        quarterLabel: quarterLabel.trim() || getDefaultQuarterLabel(),
        scopeType,
        ...(scopeId ? { scopeId } : {}),
        dueDate: dueDate.trim() || null,
      });
      onCloseLaunch();
      setActiveReview(created);
      setParams({ item: created.reviewId }, { replace: false });
      pushToast({
        variant: 'success',
        title: `Started "${created.name}"`,
        description: `Snapshotted ${pluralize(created.items.length, 'active person', 'active people')} for review.`,
      });
      setReloadTick((t) => t + 1);
      refreshInbox();
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : 'Unable to start access review.');
    } finally {
      setLaunching(false);
    }
  }

  async function handleDecideItem(
    item: EnrichedAccessReviewItem,
    decision: 'certify' | 'downgrade' | 'revoke',
  ) {
    if (!activeReview || !canWrite) return;
    setDecidingItemId(item.itemId);
    try {
      const res = await decideAccessReviewItem(activeReview.reviewId, item.itemId, {
        decision,
        ...(decision === 'downgrade' ? { newRole: 'developer' } : {}),
      });
      setPendingConfirm(null);
      if (res.review) {
        setActiveReview(res.review);
      } else {
        const refreshed = await getAccessReviewCampaign(activeReview.reviewId);
        setActiveReview(refreshed);
      }
      pushToast({
        variant: decision === 'revoke' ? 'warning' : 'success',
        title:
          decision === 'certify'
            ? `Certified ${item.displayName}`
            : decision === 'downgrade'
              ? `Demoted ${item.displayName} to Developer`
              : `Revoked access for ${item.displayName}`,
        description:
          decision === 'revoke'
            ? `Suspended account and revoked ${pluralize(res.revokedKeysCount ?? 0, 'key')} and ${pluralize(res.revokedDevicesCount ?? 0, 'device')}.`
            : 'Decision recorded in the audit log.',
      });
      setReloadTick((t) => t + 1);
      refreshInbox();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not save decision',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setDecidingItemId(null);
    }
  }

  const filteredItems = useMemo(() => {
    if (!activeReview) return [];
    const q = itemSearch.trim().toLowerCase();
    return activeReview.items.filter((it) => {
      if (itemFilter !== 'all' && it.decision !== itemFilter) return false;
      if (!q) return true;
      return `${it.displayName} ${it.userEmail} ${it.currentRole}`.toLowerCase().includes(q);
    });
  }, [activeReview, itemSearch, itemFilter]);

  const totalItemPages = Math.max(1, Math.ceil(filteredItems.length / ITEMS_PER_PAGE));
  const pagedItems = useMemo(
    () => filteredItems.slice((itemPage - 1) * ITEMS_PER_PAGE, itemPage * ITEMS_PER_PAGE),
    [filteredItems, itemPage],
  );

  return (
    <div className="space-y-5" data-testid="access-reviews-panel">
      <p className="max-w-[72ch] text-body text-mid">
        Periodic reviews of who has access, what role they hold, and how many devices or keys they
        use.
      </p>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <select
          id="access-reviews-status-filter"
          aria-label="Filter access reviews by status"
          value={statusFilter}
          onChange={(e) =>
            setParams(
              { status: e.target.value === 'all' ? undefined : e.target.value },
              { replace: true },
            )
          }
          className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          <option value="all">All reviews</option>
          <option value="open">Open</option>
          <option value="in_progress">In progress</option>
          <option value="completed">Completed</option>
        </select>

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

      {/* Campaigns list */}
      {error ? (
        <LoadError
          what="Access reviews"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && campaigns.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-44 w-full" />
        </div>
      ) : campaigns.length === 0 ? (
        <EmptyNote
          title="No access reviews yet"
          body="Start a quarterly access review to snapshot everyone's current role, devices, and keys, then certify, demote, or revoke access."
          action={
            canWrite ? (
              <button type="button" onClick={onOpenLaunch} className="ledger-btn-secondary">
                Start access review
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Review</th>
                  <th scope="col" className="ledger-th">Scope</th>
                  <th scope="col" className="ledger-th">Progress</th>
                  <th scope="col" className="ledger-th">Due</th>
                  <th scope="col" className="ledger-th">Status</th>
                  <th scope="col" className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {campaigns.map((c) => {
                  const badge = reviewCampaignBadge(c.status);
                  const total = c.totalItems ?? 0;
                  const pending = c.pendingItems ?? 0;
                  const decided = Math.max(0, total - pending);
                  const pct = total > 0 ? Math.round((decided / total) * 100) : 100;
                  const friendlyScope =
                    scopeNameLookup.get(`${c.scopeType}:${c.scopeId}`) ??
                    (c.scopeType === 'org' ? 'Whole organization' : c.scopeId);

                  return (
                    <tr
                      key={c.reviewId}
                      data-testid={`access-review-row-${c.reviewId}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3">
                        <p className="font-medium text-ink">{c.name}</p>
                        <p className="font-mono-tabular text-small text-muted">
                          {c.quarterLabel} · started by {c.createdBy}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                        {friendlyScope}
                      </td>
                      <td className="w-56 px-3.5 py-3">
                        <div className="flex items-center justify-between font-mono-tabular text-small">
                          <span className="font-medium text-ink">
                            {decided} of {total}
                          </span>
                          <span className="text-muted">{pct}%</span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-well">
                          <div
                            className="h-full rounded-full bg-plot"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <p className="mt-1 font-mono-tabular text-caption text-muted">
                          {c.certifiedItems ?? 0} certified · {c.downgradedItems ?? 0} demoted ·{' '}
                          {c.revokedItems ?? 0} revoked
                        </p>
                      </td>
                      <td className="px-3.5 py-3 font-mono-tabular text-small whitespace-nowrap">
                        <p className="text-ink">{c.dueDate ? c.dueDate.slice(0, 10) : 'No due date'}</p>
                        <p className="text-caption text-muted">{formatDateTime(c.createdAt)}</p>
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        <StatusTag label={badge.label} tone={badge.tone} />
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`open-access-review-${c.reviewId}`}
                          onClick={() => openCampaign(c.reviewId)}
                          className="ledger-btn-secondary h-9 sm:h-8 px-3 text-small"
                        >
                          {canWrite ? 'Review' : 'View'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Start access review drawer */}
      <SlideOverDrawer
        open={launchOpen}
        onClose={() => !launching && onCloseLaunch()}
        title="Start access review"
        subtitle="Snapshots active people, roles, caps, keys, and enrolled devices in scope."
        testId="launch-access-review-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={onCloseLaunch}
              disabled={launching}
              className="ledger-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="launch-access-review-form"
              data-testid="btn-submit-access-review"
              disabled={launching}
              className="ledger-btn-primary"
            >
              {launching ? 'Starting…' : 'Start review'}
            </button>
          </>
        }
      >
        <form id="launch-access-review-form" onSubmit={handleLaunchSubmit} className="space-y-4">
          {launchError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {launchError}
            </div>
          ) : null}

          <div>
            <label htmlFor="ar-name" className="ledger-label">
              Review name
            </label>
            <input
              id="ar-name"
              data-testid="ar-name"
              type="text"
              required
              minLength={2}
              maxLength={160}
              value={campaignName}
              onChange={(e) => setCampaignName(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="ar-quarter" className="ledger-label">
                Quarter label
              </label>
              <input
                id="ar-quarter"
                data-testid="ar-quarter"
                type="text"
                placeholder="2026-Q4"
                value={quarterLabel}
                onChange={(e) => setQuarterLabel(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="ar-due-date" className="ledger-label">
                Due date (optional)
              </label>
              <input
                id="ar-due-date"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="ar-scope-type" className="ledger-label">
                Scope
              </label>
              <select
                id="ar-scope-type"
                value={scopeType}
                onChange={(e) => {
                  const next = e.target.value as AccessReviewScopeType;
                  setScopeType(next);
                  if (next === 'bu') setScopeId(buOptions[0]?.buId ?? '');
                  else if (next === 'team') setScopeId(teamOptions[0]?.teamId ?? '');
                  else setScopeId('');
                }}
                className="ledger-input"
              >
                {!isBuAdmin ? <option value="org">Whole organization</option> : null}
                <option value="bu">Business unit</option>
                <option value="team">Team</option>
              </select>
            </div>

            {scopeType === 'bu' ? (
              <div>
                <label htmlFor="ar-scope-bu" className="ledger-label">
                  Business unit
                </label>
                <select
                  id="ar-scope-bu"
                  required
                  value={scopeId}
                  onChange={(e) => setScopeId(e.target.value)}
                  className="ledger-input"
                >
                  <option value="">Select unit…</option>
                  {buOptions.map((b) => (
                    <option key={b.buId} value={b.buId}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : scopeType === 'team' ? (
              <div>
                <label htmlFor="ar-scope-team" className="ledger-label">
                  Team
                </label>
                <select
                  id="ar-scope-team"
                  required
                  value={scopeId}
                  onChange={(e) => setScopeId(e.target.value)}
                  className="ledger-input"
                >
                  <option value="">Select team…</option>
                  {teamOptions.map((t) => (
                    <option key={t.teamId} value={t.teamId}>
                      {t.buName} / {t.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
        </form>
      </SlideOverDrawer>

      {/* Campaign Review Items Drawer */}
      <SlideOverDrawer
        open={selectedReviewId !== null}
        onClose={closeCampaign}
        title={activeReview ? activeReview.name : 'Access review'}
        subtitle={
          activeReview
            ? `${activeReview.quarterLabel} · ${pluralize(activeReview.items.length, 'person', 'people')} in review`
            : undefined
        }
        widthClass="max-w-3xl"
        testId="access-review-detail-drawer"
      >
        {loadingReview && !activeReview ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : reviewLoadError && !activeReview ? (
          <LoadError
            what="Access review"
            detail={reviewLoadError}
            onRetry={() => {
              if (selectedReviewId) {
                setLoadingReview(true);
                setReviewLoadError(null);
                getAccessReviewCampaign(selectedReviewId)
                  .then((full) => setActiveReview(full))
                  .catch((err) =>
                    setReviewLoadError(
                      err instanceof Error ? err.message : 'Unable to load access review.',
                    ),
                  )
                  .finally(() => setLoadingReview(false));
              }
            }}
          />
        ) : activeReview ? (
          <div className="space-y-4">
            {/* Summary counters */}
            <div className="grid grid-cols-2 gap-4 border-y border-line py-3.5 sm:grid-cols-4">
              <div>
                <p className="text-small text-muted">Waiting</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
                  {activeReview.items.filter((i) => i.decision === 'pending').length}
                </p>
              </div>
              <div>
                <p className="text-small text-muted">Certified</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-positive">
                  {activeReview.items.filter((i) => i.decision === 'certify').length}
                </p>
              </div>
              <div>
                <p className="text-small text-muted">Demoted</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-status-alert">
                  {activeReview.items.filter((i) => i.decision === 'downgrade').length}
                </p>
              </div>
              <div>
                <p className="text-small text-muted">Revoked</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-status-blocked">
                  {activeReview.items.filter((i) => i.decision === 'revoke').length}
                </p>
              </div>
            </div>

            {/* Search and decision filter */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  aria-label="Search people in this review"
                  placeholder="Search name, email, or role…"
                  value={itemSearch}
                  onChange={(e) => {
                    setItemSearch(e.target.value);
                    setItemPage(1);
                  }}
                  className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
                />
                {itemSearch ? (
                  <button
                    type="button"
                    aria-label="Clear review search"
                    onClick={() => {
                      setItemSearch('');
                      setItemPage(1);
                    }}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <select
                aria-label="Filter items by decision"
                value={itemFilter}
                onChange={(e) => {
                  setItemFilter(e.target.value as typeof itemFilter);
                  setItemPage(1);
                }}
                className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <option value="all">All ({activeReview.items.length})</option>
                <option value="pending">Waiting</option>
                <option value="certify">Certified</option>
                <option value="downgrade">Demoted</option>
                <option value="revoke">Revoked</option>
              </select>
            </div>

            {/* Items list */}
            {pagedItems.length === 0 ? (
              <EmptyNote
                title="No people match this filter"
                body="Clear the search or decision filter to see everyone in this review."
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-line bg-card">
                <div className="divide-y divide-line">
                  {pagedItems.map((it) => {
                    const badge = reviewItemBadge(it);
                    const busy = decidingItemId === it.itemId;
                    const canDemote = it.currentRole !== 'developer';
                    return (
                      <div
                        key={it.itemId}
                        data-testid={`access-review-item-${it.itemId}`}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-surface-hover"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-ink">{it.displayName}</span>
                            <span className="text-small text-mid">
                              {formatRoleLabel(it.currentRole)}
                            </span>
                            <StatusTag label={badge.label} tone={badge.tone} />
                          </div>
                          <p
                            className="mt-0.5 truncate font-mono-tabular text-caption text-muted"
                            title={it.userEmail}
                          >
                            {it.userEmail} · {pluralize(it.activeDeviceCount, 'device')} ·{' '}
                            {pluralize(it.activeKeyCount, 'key')}
                            {it.monthlyUncapped
                              ? ' · No cap'
                              : it.monthlyUsdLimit !== null && it.monthlyUsdLimit !== undefined
                                ? ` · ${formatDisplayCurrency(it.monthlyUsdLimit)}/mo`
                                : ''}
                          </p>
                        </div>

                        {canWrite ? (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`btn-certify-${it.itemId}`}
                              disabled={busy}
                              onClick={() => void handleDecideItem(it, 'certify')}
                              className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                            >
                              Certify
                            </button>
                            <MenuButton
                              label={`More actions for ${it.displayName}`}
                              icon
                              items={[
                                ...(canDemote
                                  ? [
                                      {
                                        id: 'demote',
                                        label: 'Demote to developer',
                                        hint: 'Removes admin or manager access',
                                        disabled: busy,
                                        onSelect: () =>
                                          setPendingConfirm({ item: it, decision: 'downgrade' }),
                                      },
                                    ]
                                  : []),
                                {
                                  id: 'revoke',
                                  label: 'Revoke access',
                                  hint: 'Suspends account and revokes keys and devices',
                                  danger: true,
                                  disabled: busy,
                                  onSelect: () =>
                                    setPendingConfirm({ item: it, decision: 'revoke' }),
                                },
                              ]}
                            />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {filteredItems.length > ITEMS_PER_PAGE ? (
                  <PaginationBar
                    page={itemPage}
                    pageSize={ITEMS_PER_PAGE}
                    total={filteredItems.length}
                    totalPages={totalItemPages}
                    itemLabel="people"
                    onPageChange={setItemPage}
                  />
                ) : null}
              </div>
            )}
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Demote / Revoke confirmation dialog */}
      {pendingConfirm ? (
        <Dialog
          title={
            pendingConfirm.decision === 'revoke'
              ? `Revoke access for ${pendingConfirm.item.displayName}?`
              : `Demote ${pendingConfirm.item.displayName} to Developer?`
          }
          busy={decidingItemId === pendingConfirm.item.itemId}
          onClose={() => setPendingConfirm(null)}
          testId="access-review-confirm-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={decidingItemId === pendingConfirm.item.itemId}
                onClick={() => setPendingConfirm(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={
                  pendingConfirm.decision === 'revoke'
                    ? `btn-confirm-revoke-${pendingConfirm.item.itemId}`
                    : `btn-confirm-demote-${pendingConfirm.item.itemId}`
                }
                disabled={decidingItemId === pendingConfirm.item.itemId}
                onClick={() =>
                  void handleDecideItem(pendingConfirm.item, pendingConfirm.decision)
                }
                className={
                  pendingConfirm.decision === 'revoke' ? 'ledger-btn-danger' : 'ledger-btn-primary'
                }
              >
                {decidingItemId === pendingConfirm.item.itemId
                  ? 'Saving…'
                  : pendingConfirm.decision === 'revoke'
                    ? 'Revoke access'
                    : 'Demote to developer'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            {pendingConfirm.decision === 'revoke' ? (
              <>
                This suspends{' '}
                <strong className="font-semibold text-ink">
                  {pendingConfirm.item.displayName}
                </strong>{' '}
                ({pendingConfirm.item.userEmail}) and immediately revokes their active keys and
                enrolled devices.
              </>
            ) : (
              <>
                This changes{' '}
                <strong className="font-semibold text-ink">
                  {pendingConfirm.item.displayName}
                </strong>{' '}
                from {formatRoleLabel(pendingConfirm.item.currentRole)} to Developer and records
                the decision in the audit log.
              </>
            )}
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
