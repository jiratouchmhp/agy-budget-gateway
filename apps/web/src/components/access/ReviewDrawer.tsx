import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { countOf } from '@agy/shared';
import { Check, ShieldOff, UserMinus } from 'lucide-react';
import {
  ApiError,
  bulkDecideAccessReviewItems,
  decideAccessReviewItem,
  getAccessReviewCampaign,
  listAccessReviewItems,
  type EnrichedAccessReviewItem,
  type EnrichedAccessReviewWithItems,
  type PaginatedAccessReviewItemsResponse,
} from '../../api/client';
import { formatDisplayCurrency, formatRoleLabel, pluralize } from '../../utils/format';
import { useSession } from '../../session';
import { PaginationBar } from '../PaginationBar';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { SplitBar } from '../ui/Bars';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { MenuButton } from '../ui/Menu';
import { LoadError, Skeleton } from '../ui/Page';
import type { Tone } from '../ui/tones';
import { SearchField } from './controls';

type Decision = EnrichedAccessReviewItem['decision'];
type Change = 'certify' | 'downgrade' | 'revoke';

/** What can happen to a person in a review, in the order of the ring. */
export const REVIEW_PARTS = [
  { id: 'certify', label: 'Certified', color: 'var(--good-fill)' },
  { id: 'downgrade', label: 'Downgraded', color: 'var(--warn-fill)' },
  { id: 'revoke', label: 'Revoked', color: 'var(--bad-fill)' },
  { id: 'pending', label: 'Pending', color: 'var(--viz-0)' },
] as const satisfies ReadonlyArray<{ id: Decision; label: string; color: string }>;

const TONES: Record<Decision, Tone> = { certify: 'good', downgrade: 'warn', revoke: 'bad', pending: 'plain' };
const PAGE_SIZE = 25;

/** Everyone in one access review, with server pagination and bulk certification/revocation. */
export function ReviewDrawer({
  reviewId,
  started,
  canWrite,
  onClose,
  onDecided,
}: {
  reviewId: string | null;
  /** A review that was just started, so it does not have to be read again. */
  started: EnrichedAccessReviewWithItems | null;
  canWrite: boolean;
  onClose: () => void;
  onDecided: () => void;
}) {
  const { role: sessionRole, userId: currentUserId } = useSession();
  const { pushToast } = useToast();
  const isBuAdmin = sessionRole === 'bu_admin';
  const [review, setReview] = useState<EnrichedAccessReviewWithItems | null>(() =>
    reviewId && started?.reviewId === reviewId ? started : null,
  );
  const [serverItems, setServerItems] = useState<PaginatedAccessReviewItemsResponse | null>(null);
  const [serverItemsSupported, setServerItemsSupported] = useState(true);
  const [itemsLoading, setItemsLoading] = useState(false);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filter, setFilter] = useState<'all' | Decision>('all');
  const [page, setPage] = useState(1);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkConfirm, setBulkConfirm] = useState<'certify' | 'revoke' | null>(null);
  const [toConfirm, setToConfirm] = useState<{ item: EnrichedAccessReviewItem; decision: 'downgrade' | 'revoke' } | null>(null);
  const activeReviewIdRef = useRef<string | null>(reviewId);
  activeReviewIdRef.current = reviewId;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadCampaign = useCallback(
    async (
      id: string,
      isCurrent: () => boolean,
      opts?: { includeItems?: boolean; signal?: AbortSignal },
    ) => {
      setError(null);
      try {
        const full = await getAccessReviewCampaign(id, {
          includeItems: opts?.includeItems ?? false,
          signal: opts?.signal,
        });
        if (isCurrent()) setReview(full);
      } catch (err) {
        if (opts?.signal?.aborted) return;
        if (isCurrent()) setError(err instanceof Error ? err.message : 'Unable to load this review.');
      }
    },
    [],
  );

  const loadServerPage = useCallback(
    async (
      id: string,
      opts: { page: number; status: 'all' | Decision; search: string; signal?: AbortSignal },
      isCurrent: () => boolean,
    ) => {
      setItemsLoading(true);
      setItemsError(null);
      try {
        const res = await listAccessReviewItems(
          id,
          {
            page: opts.page,
            pageSize: PAGE_SIZE,
            status: opts.status,
            search: opts.search || undefined,
          },
          { signal: opts.signal },
        );
        if (isCurrent()) {
          setServerItems(res);
          setServerItemsSupported(true);
          setItemsError(null);
        }
      } catch (err) {
        if (opts.signal?.aborted || !isCurrent()) return;
        if (err instanceof ApiError && err.status === 404) {
          setServerItemsSupported(false);
          setServerItems(null);
          setItemsError(null);
          // Legacy server without `/items`: load full review once for client-side pagination.
          void loadCampaign(id, () => activeReviewIdRef.current === id, { includeItems: true });
          return;
        }
        setItemsError(err instanceof Error ? err.message : 'Unable to load review items.');
      } finally {
        if (!opts.signal?.aborted && isCurrent()) setItemsLoading(false);
      }
    },
    [loadCampaign],
  );

  const startedRef = useRef(started);
  startedRef.current = started;
  useEffect(() => {
    setReview(null);
    setServerItems(null);
    setServerItemsSupported(true);
    setItemsError(null);
    setError(null);
    setSearch('');
    setDebouncedSearch('');
    setFilter('all');
    setPage(1);
    setSelectedIds(new Set());
    if (!reviewId) return;
    if (startedRef.current?.reviewId === reviewId) {
      setReview(startedRef.current);
      return;
    }
    const ctrl = new AbortController();
    void loadCampaign(reviewId, () => !ctrl.signal.aborted && activeReviewIdRef.current === reviewId, {
      includeItems: false,
      signal: ctrl.signal,
    });
    return () => {
      ctrl.abort();
    };
  }, [reviewId, loadCampaign]);

  useEffect(() => {
    if (!reviewId || !serverItemsSupported) return;
    const ctrl = new AbortController();
    void loadServerPage(
      reviewId,
      { page, status: filter, search: debouncedSearch, signal: ctrl.signal },
      () => !ctrl.signal.aborted && activeReviewIdRef.current === reviewId,
    );
    return () => {
      ctrl.abort();
    };
  }, [reviewId, serverItemsSupported, page, filter, debouncedSearch, loadServerPage]);

  const refreshAll = useCallback(async () => {
    if (!reviewId) return;
    const isCurrent = () => activeReviewIdRef.current === reviewId;
    await loadCampaign(reviewId, isCurrent, { includeItems: !serverItemsSupported });
    if (serverItemsSupported) {
      await loadServerPage(reviewId, { page, status: filter, search: debouncedSearch }, isCurrent);
    }
  }, [reviewId, loadCampaign, serverItemsSupported, loadServerPage, page, filter, debouncedSearch]);

  async function decide(item: EnrichedAccessReviewItem, decision: Change) {
    if (!review || !canWrite) return;
    setSavingId(item.itemId);
    try {
      const res = await decideAccessReviewItem(review.reviewId, item.itemId, {
        decision,
        ...(decision === 'downgrade' ? { newRole: 'developer' } : {}),
      });
      setToConfirm(null);
      setSelectedIds((prev) => {
        if (!prev.has(item.itemId)) return prev;
        const next = new Set(prev);
        next.delete(item.itemId);
        return next;
      });
      const targetReviewId = review.reviewId;
      const isCurrent = () => activeReviewIdRef.current === targetReviewId;
      if (res.review) setReview(res.review);
      else await loadCampaign(targetReviewId, isCurrent, { includeItems: !serverItemsSupported });
      if (serverItemsSupported) {
        await loadServerPage(targetReviewId, { page, status: filter, search: debouncedSearch }, isCurrent);
      }
      pushToast({
        variant: decision === 'revoke' ? 'warning' : 'success',
        title:
          decision === 'certify'
            ? `Certified ${item.displayName}`
            : decision === 'downgrade'
              ? `Downgraded ${item.displayName} to developer`
              : `Revoked access for ${item.displayName}`,
        description:
          decision === 'revoke'
            ? `Account suspended; ${pluralize(res.revokedKeysCount ?? 0, 'key')} and ${pluralize(res.revokedDevicesCount ?? 0, 'device')} revoked.`
            : 'Recorded in the audit log.',
      });
      onDecided();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not save decision', description: err instanceof Error ? err.message : 'Try again in a moment.' });
    } finally {
      setSavingId(null);
    }
  }

  async function runBulkDecision(decision: 'certify' | 'revoke') {
    if (!review || !canWrite || selectedIds.size === 0) return;
    const itemIds = Array.from(selectedIds);
    setBulkBusy(true);
    try {
      let decidedCount = 0;
      let skippedCount = 0;
      let revokedKeysCount = 0;
      let revokedDevicesCount = 0;
      try {
        const res = await bulkDecideAccessReviewItems(review.reviewId, {
          itemIds,
          decision,
        });
        decidedCount = res.updatedCount ?? res.decidedCount ?? 0;
        skippedCount = res.skippedCount ?? 0;
        revokedKeysCount = res.revokedKeysCount ?? 0;
        revokedDevicesCount = res.revokedDevicesCount ?? 0;
        if (res.review) {
          setReview((prev) => (prev ? { ...prev, ...res.review, items: prev.items } : prev));
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
        // Graceful fallback when backend bulk endpoint is not yet deployed.
        for (const itemId of itemIds) {
          const single = await decideAccessReviewItem(review.reviewId, itemId, { decision });
          decidedCount += 1;
          revokedKeysCount += single.revokedKeysCount ?? 0;
          revokedDevicesCount += single.revokedDevicesCount ?? 0;
        }
      }
      setBulkConfirm(null);
      setSelectedIds(new Set());
      await refreshAll();
      pushToast({
        variant: decision === 'revoke' ? 'warning' : 'success',
        title:
          decision === 'certify'
            ? `Certified ${pluralize(decidedCount, 'user')}`
            : `Revoked access for ${pluralize(decidedCount, 'user')}`,
        description:
          decision === 'revoke'
            ? `${pluralize(revokedKeysCount, 'key')} and ${pluralize(revokedDevicesCount, 'device')} revoked.${skippedCount > 0 ? ` ${pluralize(skippedCount, 'item')} skipped.` : ''}`
            : skippedCount > 0
              ? `Recorded in the audit log (${pluralize(skippedCount, 'item')} skipped).`
              : 'All selected decisions are recorded in the audit log.',
      });
      onDecided();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Bulk decision could not complete',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBulkBusy(false);
    }
  }

  const counts = useMemo(() => {
    const byDecision = new Map<Decision, number>();
    if (serverItems?.counts) {
      for (const p of REVIEW_PARTS) {
        const n = serverItems.counts[p.id];
        if (typeof n === 'number') byDecision.set(p.id, n);
      }
      return byDecision;
    }
    if (review && review.items.length === 0) {
      if (typeof review.certifiedItems === 'number') byDecision.set('certify', review.certifiedItems);
      if (typeof review.downgradedItems === 'number') byDecision.set('downgrade', review.downgradedItems);
      if (typeof review.revokedItems === 'number') byDecision.set('revoke', review.revokedItems);
      if (typeof review.pendingItems === 'number') byDecision.set('pending', review.pendingItems);
      return byDecision;
    }
    for (const i of review?.items ?? []) byDecision.set(i.decision, (byDecision.get(i.decision) ?? 0) + 1);
    return byDecision;
  }, [review, serverItems]);

  const fallbackShown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (review?.items ?? []).filter(
      (i) =>
        (filter === 'all' || i.decision === filter) &&
        `${i.displayName} ${i.userEmail} ${i.currentRole} ${formatRoleLabel(i.currentRole)}`.toLowerCase().includes(q),
    );
  }, [review, search, filter]);

  const usingServer = serverItemsSupported && serverItems !== null;
  const totalFiltered = usingServer ? serverItems.total : fallbackShown.length;
  const pages = usingServer ? Math.max(1, serverItems.totalPages) : Math.max(1, Math.ceil(fallbackShown.length / PAGE_SIZE));
  const at = Math.min(page, pages);
  const pageItems = usingServer
    ? serverItems.items
    : fallbackShown.slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE);
  const total =
    review?.totalItems ??
    Array.from(counts.values()).reduce((sum, n) => sum + n, 0) ??
    review?.items.length ??
    0;

  const isProtectedForBuAdmin = useCallback(
    (item: EnrichedAccessReviewItem) =>
      isBuAdmin && (item.currentRole === 'org_admin' || Boolean(currentUserId && item.userId === currentUserId)),
    [isBuAdmin, currentUserId],
  );

  const pendingOnPage = useMemo(
    () => pageItems.filter((item) => item.decision === 'pending' && !isProtectedForBuAdmin(item)),
    [pageItems, isProtectedForBuAdmin],
  );
  const allPendingOnPageSelected =
    pendingOnPage.length > 0 && pendingOnPage.every((item) => selectedIds.has(item.itemId));

  function toggleItemSelection(itemId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  }

  function toggleSelectAllOnPage() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allPendingOnPageSelected) {
        for (const item of pendingOnPage) next.delete(item.itemId);
      } else {
        for (const item of pendingOnPage) next.add(item.itemId);
      }
      return next;
    });
  }

  const confirming = toConfirm && savingId === toConfirm.item.itemId;
  const campaignOpen = review?.status !== 'completed' && review?.status !== 'canceled';

  return (
    <>
      <SlideOverDrawer
        open={reviewId !== null}
        onClose={onClose}
        title={review?.name ?? 'Access review'}
        subtitle={review ? `${review.quarterLabel} · ${countOf(total, 'user', 'users')}` : undefined}
        widthClass="max-w-3xl"
        testId="access-review-detail-drawer"
      >
        {error && !review ? (
          <LoadError
            what="Access review"
            detail={error}
            onRetry={() =>
              reviewId &&
              void loadCampaign(reviewId, () => activeReviewIdRef.current === reviewId, {
                includeItems: !serverItemsSupported,
              })
            }
          />
        ) : !review ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : (
          <div className="space-y-4">
            {error ? (
              <LoadError
                what="Latest review summary"
                detail={error}
                onRetry={() => void refreshAll()}
              />
            ) : null}
            <div>
              <SplitBar
                label="Decisions"
                height={12}
                parts={REVIEW_PARTS.map((p) => {
                  const n = counts.get(p.id) ?? 0;
                  return { ...p, value: n, display: `${n} of ${total}` };
                })}
              />
              <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {REVIEW_PARTS.map((p) => (
                  <div key={p.id}>
                    <dt className="flex items-center gap-1.5 text-small text-mid">
                      <span aria-hidden="true" className="size-[9px] rounded-[3px]" style={{ background: p.color }} />
                      {p.label}
                    </dt>
                    <dd className="font-mono-tabular text-title font-semibold text-secondary-ink">
                      {(counts.get(p.id) ?? 0).toLocaleString('en-US')}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <SearchField
                label="Search users in this review"
                placeholder="Search name, email, or role"
                clearLabel="Clear review search"
                className="min-w-[200px] flex-1"
                value={search}
                onChange={(next) => {
                  setSearch(next);
                  setPage(1);
                }}
              />
              <Segmented
                label="Filter users by decision"
                value={filter}
                onChange={(next) => {
                  setFilter(next);
                  setPage(1);
                }}
                options={[{ id: 'all', label: 'All' }, { id: 'pending', label: 'Pending' }, ...REVIEW_PARTS.slice(0, 3)]}
              />
            </div>

            {canWrite && campaignOpen && selectedIds.size > 0 ? (
              <div
                data-testid="access-review-bulk-bar"
                className="anim-fade flex flex-wrap items-center justify-between gap-2 rounded-xl border border-plot/30 bg-accent-subtle px-3.5 py-2.5 text-small"
              >
                <span className="font-medium text-ink">
                  {pluralize(selectedIds.size, 'user')} selected
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="btn-bulk-certify-review-items"
                    disabled={bulkBusy}
                    onClick={() => void runBulkDecision('certify')}
                    className="ledger-btn-primary ledger-btn-sm"
                  >
                    <Check className="size-3.5" strokeWidth={2} aria-hidden="true" />
                    {bulkBusy ? 'Saving…' : 'Certify selected'}
                  </button>
                  <button
                    type="button"
                    data-testid="btn-bulk-revoke-review-items"
                    disabled={bulkBusy}
                    onClick={() => setBulkConfirm('revoke')}
                    className="ledger-btn-secondary ledger-btn-sm text-status-blocked"
                  >
                    <ShieldOff className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                    Revoke selected
                  </button>
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => setSelectedIds(new Set())}
                    className="text-small text-mid hover:text-ink"
                  >
                    Clear
                  </button>
                </div>
              </div>
            ) : null}

            {itemsError ? (
              <LoadError
                what={usingServer ? 'Latest review items' : 'Review items'}
                detail={itemsError}
                onRetry={() =>
                  reviewId &&
                  void loadServerPage(
                    reviewId,
                    { page, status: filter, search: debouncedSearch },
                    () => activeReviewIdRef.current === reviewId,
                  )
                }
              />
            ) : null}

            {pageItems.length === 0 && itemsLoading ? (
              <div className="space-y-2 rounded-xl border border-line bg-card p-4" aria-busy="true">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : pageItems.length === 0 && !itemsLoading ? (
              itemsError ? null : <EmptyArt size="sm" scene="search" title="No users match this filter" />
            ) : (
              <div
                className={`overflow-hidden rounded-xl border border-line bg-card transition-opacity${itemsError ? ' opacity-60' : ''}`}
                aria-busy={itemsLoading || undefined}
              >
                {canWrite && campaignOpen && pendingOnPage.length > 0 ? (
                  <div className="flex items-center justify-between gap-2 border-b border-line bg-head/60 px-4 py-2 text-caption text-mid">
                    <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-ink">
                      <input
                        type="checkbox"
                        data-testid="access-review-select-all-page"
                        checked={allPendingOnPageSelected}
                        onChange={toggleSelectAllOnPage}
                        className="size-4 accent-plot"
                      />
                      Select all pending on this page ({pendingOnPage.length})
                    </label>
                  </div>
                ) : null}
                <ul className="divide-y divide-line">
                  {pageItems.map((item) => {
                    const saving = savingId === item.itemId;
                    const isPending = item.decision === 'pending';
                    const isSelfRow = Boolean(currentUserId && item.userId === currentUserId);
                    const isOrgAdminRow = item.currentRole === 'org_admin';
                    const protectedBuRow = isBuAdmin && (isOrgAdminRow || isSelfRow);
                    const protectedCaption = protectedBuRow
                      ? isSelfRow
                        ? 'Your account'
                        : 'Managed by org admin'
                      : null;
                    const canRevokeThisRow = !protectedBuRow && !isSelfRow;
                    const canDowngradeThisRow = !protectedBuRow && item.currentRole !== 'developer';
                    const facts = [
                      formatRoleLabel(item.currentRole),
                      pluralize(item.activeDeviceCount, 'device'),
                      pluralize(item.activeKeyCount, 'key'),
                      item.monthlyUncapped
                        ? 'Uncapped'
                        : typeof item.monthlyUsdLimit === 'number'
                          ? `${formatDisplayCurrency(item.monthlyUsdLimit)}/mo`
                          : '',
                    ].filter(Boolean);
                    return (
                      <li
                        key={item.itemId}
                        data-testid={`access-review-item-${item.itemId}`}
                        className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-row-hover"
                      >
                        {canWrite && campaignOpen ? (
                          protectedBuRow ? (
                            <span aria-hidden="true" className="size-4 shrink-0" />
                          ) : (
                            <input
                              type="checkbox"
                              data-testid={`access-review-select-${item.itemId}`}
                              aria-label={`Select ${item.displayName}`}
                              disabled={!isPending || bulkBusy}
                              checked={selectedIds.has(item.itemId)}
                              onChange={() => toggleItemSelection(item.itemId)}
                              className="size-4 shrink-0 accent-plot disabled:opacity-30"
                            />
                          )
                        ) : null}
                        <Face name={item.displayName} size={34} />
                        <div className="min-w-0 flex-1 basis-52">
                          <p className="flex flex-wrap items-center gap-2 text-body font-medium text-ink">
                            {item.displayName}
                            <Chip tone={TONES[item.decision]}>
                              {item.decision === 'downgrade' && item.newRole
                                ? `Downgraded to ${formatRoleLabel(item.newRole).toLowerCase()}`
                                : REVIEW_PARTS.find((p) => p.id === item.decision)?.label}
                            </Chip>
                          </p>
                          <p className="truncate text-caption text-muted" title={item.userEmail}>
                            {item.userEmail}
                          </p>
                          <p className="text-caption text-mid">{facts.join(' · ')}</p>
                        </div>
                        {canWrite && campaignOpen && isPending ? (
                          <div className="flex shrink-0 items-center gap-2">
                            {protectedCaption ? (
                              <span
                                data-testid={`review-item-protected-${item.itemId}`}
                                className="text-caption text-muted"
                              >
                                {protectedCaption}
                              </span>
                            ) : null}
                            <button
                              type="button"
                              data-testid={`btn-certify-${item.itemId}`}
                              disabled={saving || bulkBusy}
                              onClick={() => void decide(item, 'certify')}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              <Check className="size-3.5 text-good" strokeWidth={2} aria-hidden="true" />
                              Certify
                            </button>
                            {canDowngradeThisRow || canRevokeThisRow ? (
                              <MenuButton
                                label={`More actions for ${item.displayName}`}
                                icon
                                items={[
                                  ...(canDowngradeThisRow
                                    ? [
                                        {
                                          id: 'demote',
                                          label: 'Downgrade to developer',
                                          hint: 'Removes administrator or manager privileges',
                                          icon: UserMinus,
                                          disabled: saving || bulkBusy,
                                          onSelect: () => setToConfirm({ item, decision: 'downgrade' }),
                                        },
                                      ]
                                    : []),
                                  ...(canRevokeThisRow
                                    ? [
                                        {
                                          id: 'revoke',
                                          label: 'Revoke access',
                                          hint: 'Suspends the account and revokes active keys and devices',
                                          icon: ShieldOff,
                                          danger: true,
                                          disabled: saving || bulkBusy,
                                          onSelect: () => setToConfirm({ item, decision: 'revoke' }),
                                        },
                                      ]
                                    : []),
                                ]}
                              />
                            ) : null}
                          </div>
                        ) : protectedCaption ? (
                          <span
                            data-testid={`review-item-protected-${item.itemId}`}
                            className="shrink-0 text-caption text-muted"
                          >
                            {protectedCaption}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                {totalFiltered > PAGE_SIZE || page > 1 ? (
                  <PaginationBar
                    page={at}
                    pageSize={PAGE_SIZE}
                    total={totalFiltered}
                    totalPages={pages}
                    itemLabel="users"
                    onPageChange={setPage}
                  />
                ) : null}
              </div>
            )}
          </div>
        )}
      </SlideOverDrawer>

      {toConfirm ? (
        <Dialog
          title={
            toConfirm.decision === 'revoke'
              ? `Revoke access for ${toConfirm.item.displayName}?`
              : `Downgrade ${toConfirm.item.displayName} to developer?`
          }
          icon={toConfirm.decision === 'revoke' ? ShieldOff : UserMinus}
          tone={toConfirm.decision === 'revoke' ? 'bad' : 'warn'}
          busy={Boolean(confirming)}
          onClose={() => setToConfirm(null)}
          testId="access-review-confirm-dialog"
          footer={
            <>
              <button type="button" disabled={Boolean(confirming)} onClick={() => setToConfirm(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid={`btn-confirm-${toConfirm.decision === 'revoke' ? 'revoke' : 'demote'}-${toConfirm.item.itemId}`}
                disabled={Boolean(confirming)}
                onClick={() => void decide(toConfirm.item, toConfirm.decision)}
                className={toConfirm.decision === 'revoke' ? 'ledger-btn-danger' : 'ledger-btn-primary'}
              >
                {confirming ? 'Saving…' : toConfirm.decision === 'revoke' ? 'Revoke access' : 'Downgrade to developer'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            {toConfirm.decision === 'revoke' ? (
              <>
                This suspends <strong className="font-semibold text-ink">{toConfirm.item.userEmail}</strong> and revokes their active
                keys and enrolled devices immediately.
              </>
            ) : (
              <>
                Their role changes from {formatRoleLabel(toConfirm.item.currentRole).toLowerCase()} to developer. This decision is
                recorded in the audit log.
              </>
            )}
          </p>
        </Dialog>
      ) : null}

      {bulkConfirm === 'revoke' ? (
        <Dialog
          title={`Revoke access for ${pluralize(selectedIds.size, 'user')}?`}
          icon={ShieldOff}
          tone="bad"
          busy={bulkBusy}
          onClose={() => setBulkConfirm(null)}
          testId="access-review-bulk-confirm-dialog"
          footer={
            <>
              <button type="button" disabled={bulkBusy} onClick={() => setBulkConfirm(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-confirm-bulk-revoke"
                disabled={bulkBusy}
                onClick={() => void runBulkDecision('revoke')}
                className="ledger-btn-danger"
              >
                {bulkBusy ? 'Revoking…' : `Revoke ${pluralize(selectedIds.size, 'user')}`}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This suspends all {pluralize(selectedIds.size, 'selected account')} and revokes their active keys and enrolled devices immediately.
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
