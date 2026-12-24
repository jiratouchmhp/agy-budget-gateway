import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { countOf } from '@agy/shared';
import { Check, ShieldOff, UserMinus } from 'lucide-react';
import {
  decideAccessReviewItem,
  getAccessReviewCampaign,
  type EnrichedAccessReviewItem,
  type EnrichedAccessReviewWithItems,
} from '../../api/client';
import { formatDisplayCurrency, formatRoleLabel, pluralize } from '../../utils/format';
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
  { id: 'certify', label: 'Kept', color: 'var(--good-fill)' },
  { id: 'downgrade', label: 'Reduced', color: 'var(--warn-fill)' },
  { id: 'revoke', label: 'Removed', color: 'var(--bad-fill)' },
  { id: 'pending', label: 'Waiting', color: 'var(--viz-0)' },
] as const satisfies ReadonlyArray<{ id: Decision; label: string; color: string }>;

const TONES: Record<Decision, Tone> = { certify: 'good', downgrade: 'warn', revoke: 'bad', pending: 'plain' };
const PAGE_SIZE = 25;

/** Everyone in one access review, with the decision for each. */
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
  const { pushToast } = useToast();
  const [review, setReview] = useState<EnrichedAccessReviewWithItems | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | Decision>('all');
  const [page, setPage] = useState(1);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [toConfirm, setToConfirm] = useState<{ item: EnrichedAccessReviewItem; decision: 'downgrade' | 'revoke' } | null>(null);

  const load = useCallback(async (id: string, isCurrent: () => boolean) => {
    setError(null);
    try {
      const full = await getAccessReviewCampaign(id);
      if (isCurrent()) setReview(full);
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : 'Unable to load this review.');
    }
  }, []);

  const startedRef = useRef(started);
  startedRef.current = started;
  useEffect(() => {
    setReview(null);
    setError(null);
    setSearch('');
    setFilter('all');
    setPage(1);
    if (!reviewId) return;
    if (startedRef.current?.reviewId === reviewId) {
      setReview(startedRef.current);
      return;
    }
    let current = true;
    void load(reviewId, () => current);
    return () => {
      current = false;
    };
  }, [reviewId, load]);

  async function decide(item: EnrichedAccessReviewItem, decision: Change) {
    if (!review || !canWrite) return;
    setSavingId(item.itemId);
    try {
      const res = await decideAccessReviewItem(review.reviewId, item.itemId, {
        decision,
        ...(decision === 'downgrade' ? { newRole: 'developer' } : {}),
      });
      setToConfirm(null);
      setReview(res.review ?? (await getAccessReviewCampaign(review.reviewId)));
      pushToast({
        variant: decision === 'revoke' ? 'warning' : 'success',
        title:
          decision === 'certify'
            ? `${item.displayName} keeps access`
            : decision === 'downgrade'
              ? `${item.displayName} is now a developer`
              : `Removed access for ${item.displayName}`,
        description:
          decision === 'revoke'
            ? `Account suspended, ${pluralize(res.revokedKeysCount ?? 0, 'key')} and ${pluralize(res.revokedDevicesCount ?? 0, 'laptop')} revoked.`
            : 'The decision is in the audit log.',
      });
      onDecided();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not save decision', description: err instanceof Error ? err.message : 'Try again in a moment.' });
    } finally {
      setSavingId(null);
    }
  }

  const counts = useMemo(() => {
    const byDecision = new Map<Decision, number>();
    for (const i of review?.items ?? []) byDecision.set(i.decision, (byDecision.get(i.decision) ?? 0) + 1);
    return byDecision;
  }, [review]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (review?.items ?? []).filter(
      (i) =>
        (filter === 'all' || i.decision === filter) &&
        `${i.displayName} ${i.userEmail} ${i.currentRole} ${formatRoleLabel(i.currentRole)}`.toLowerCase().includes(q),
    );
  }, [review, search, filter]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const at = Math.min(page, pages);
  const total = review?.items.length ?? 0;
  const confirming = toConfirm && savingId === toConfirm.item.itemId;

  return (
    <>
      <SlideOverDrawer
        open={reviewId !== null}
        onClose={onClose}
        title={review?.name ?? 'Access review'}
        subtitle={review ? `${review.quarterLabel} · ${countOf(total, 'person', 'people')}` : undefined}
        widthClass="max-w-3xl"
        testId="access-review-detail-drawer"
      >
        {error && !review ? (
          <LoadError what="Access review" detail={error} onRetry={() => reviewId && void load(reviewId, () => true)} />
        ) : !review ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : (
          <div className="space-y-4">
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
                label="Search people in this review"
                placeholder="Search name, email or role"
                clearLabel="Clear review search"
                className="min-w-[200px] flex-1"
                value={search}
                onChange={(next) => {
                  setSearch(next);
                  setPage(1);
                }}
              />
              <Segmented
                label="Filter people by decision"
                value={filter}
                onChange={(next) => {
                  setFilter(next);
                  setPage(1);
                }}
                options={[{ id: 'all', label: 'All' }, { id: 'pending', label: 'Waiting' }, ...REVIEW_PARTS.slice(0, 3)]}
              />
            </div>

            {shown.length === 0 ? (
              <EmptyArt size="sm" scene="search" title="No people match this filter" />
            ) : (
              <div className="overflow-hidden rounded-xl border border-line bg-card">
                <ul className="divide-y divide-line">
                  {shown.slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE).map((item) => {
                    const saving = savingId === item.itemId;
                    const facts = [
                      formatRoleLabel(item.currentRole),
                      pluralize(item.activeDeviceCount, 'laptop'),
                      pluralize(item.activeKeyCount, 'key'),
                      item.monthlyUncapped
                        ? 'no cap'
                        : typeof item.monthlyUsdLimit === 'number'
                          ? `${formatDisplayCurrency(item.monthlyUsdLimit)} a month`
                          : '',
                    ].filter(Boolean);
                    return (
                      <li
                        key={item.itemId}
                        data-testid={`access-review-item-${item.itemId}`}
                        className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-row-hover"
                      >
                        <Face name={item.displayName} size={34} />
                        <div className="min-w-0 flex-1 basis-52">
                          <p className="flex flex-wrap items-center gap-2 text-body font-medium text-ink">
                            {item.displayName}
                            <Chip tone={TONES[item.decision]}>
                              {item.decision === 'downgrade' && item.newRole
                                ? `Now ${formatRoleLabel(item.newRole).toLowerCase()}`
                                : REVIEW_PARTS.find((p) => p.id === item.decision)?.label}
                            </Chip>
                          </p>
                          <p className="truncate text-caption text-muted" title={item.userEmail}>
                            {item.userEmail}
                          </p>
                          <p className="text-caption text-mid">{facts.join(' · ')}</p>
                        </div>
                        {canWrite ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              data-testid={`btn-certify-${item.itemId}`}
                              disabled={saving}
                              onClick={() => void decide(item, 'certify')}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              <Check className="size-3.5 text-good" strokeWidth={2} aria-hidden="true" />
                              Keep
                            </button>
                            <MenuButton
                              label={`More actions for ${item.displayName}`}
                              icon
                              items={[
                                ...(item.currentRole !== 'developer'
                                  ? [
                                      {
                                        id: 'demote',
                                        label: 'Reduce to developer',
                                        hint: 'Takes away admin or manager access',
                                        icon: UserMinus,
                                        disabled: saving,
                                        onSelect: () => setToConfirm({ item, decision: 'downgrade' }),
                                      },
                                    ]
                                  : []),
                                {
                                  id: 'revoke',
                                  label: 'Remove access',
                                  hint: 'Suspends the account, revokes keys and laptops',
                                  icon: ShieldOff,
                                  danger: true,
                                  disabled: saving,
                                  onSelect: () => setToConfirm({ item, decision: 'revoke' }),
                                },
                              ]}
                            />
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                {shown.length > PAGE_SIZE ? (
                  <PaginationBar page={at} pageSize={PAGE_SIZE} total={shown.length} totalPages={pages} itemLabel="people" onPageChange={setPage} />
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
              ? `Remove access for ${toConfirm.item.displayName}?`
              : `Reduce ${toConfirm.item.displayName} to developer?`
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
                {confirming ? 'Saving…' : toConfirm.decision === 'revoke' ? 'Remove access' : 'Reduce to developer'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            {toConfirm.decision === 'revoke' ? (
              <>
                This suspends <strong className="font-semibold text-ink">{toConfirm.item.userEmail}</strong> and revokes their keys and
                laptops at once.
              </>
            ) : (
              <>
                Their role changes from {formatRoleLabel(toConfirm.item.currentRole).toLowerCase()} to developer. The audit log
                records it.
              </>
            )}
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
