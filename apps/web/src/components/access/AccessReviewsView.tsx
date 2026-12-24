import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeReviewsLeft, type AccessReviewCampaign, type AccessReviewCampaignStatus } from '@agy/shared';
import { CalendarClock, ListChecks } from 'lucide-react';
import { cn } from '../../utils/cn';
import { listAccessReviews, type EnrichedAccessReviewWithItems } from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import { DonutChart, formatCount } from '../viz';
import { REVIEW_PARTS, ReviewDrawer } from './ReviewDrawer';
import { ReviewStartDrawer } from './ReviewStartDrawer';
import { FilterSelect, RefreshButton, Toolbar } from './controls';
import { useWhen } from './useWhen';

type Status = 'all' | AccessReviewCampaignStatus;
const STATUSES = [
  { value: 'all', label: 'All reviews' },
  { value: 'open', label: 'Open' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'completed', label: 'Completed' },
] as const;
const STATUS_CHIP: Record<AccessReviewCampaignStatus, { label: string; tone: Tone }> = {
  completed: { label: 'Completed', tone: 'good' },
  in_progress: { label: 'In progress', tone: 'blue' },
  open: { label: 'Open', tone: 'warn' },
  canceled: { label: 'Canceled', tone: 'plain' },
};
/** Rings above the list. Older reviews are only in the list. */
const MAX_RINGS = 3;

const toStatus = (raw: string | undefined): Status =>
  raw === 'open' || raw === 'in_progress' || raw === 'completed' || raw === 'canceled' ? raw : 'all';

function progressOf(c: AccessReviewCampaign) {
  const total = c.totalItems ?? 0;
  const count = {
    certify: c.certifiedItems ?? 0,
    downgrade: c.downgradedItems ?? 0,
    revoke: c.revokedItems ?? 0,
    pending: c.pendingItems ?? 0,
  };
  // Rounded down, so 100% means that nobody is waiting.
  const pct = total > 0 ? Math.floor((100 * (total - count.pending)) / total) : 100;
  const parts = REVIEW_PARTS.map((p) => ({ ...p, value: count[p.id], display: `${formatCount(count[p.id])} of ${formatCount(total)}` }));
  return { total, waiting: count.pending, decided: Math.max(0, total - count.pending), pct, parts };
}

/** "Due 12 January", red once it has passed while people are still waiting. */
function DueChip({ review, day }: { review: AccessReviewCampaign; day: (iso: string) => string }) {
  if (!review.dueDate) return null;
  const date = review.dueDate.slice(0, 10);
  const open = review.status === 'open' || review.status === 'in_progress';
  const late = open && date < new Date().toISOString().slice(0, 10);
  return (
    <Chip icon={CalendarClock} tone={late ? 'bad' : 'plain'}>
      {late ? 'Was due' : 'Due'} {day(date)}
    </Chip>
  );
}

export function AccessReviewsView({ open, onOpen, onClose }: { open: boolean; onOpen: () => void; onClose: () => void }) {
  const { route, setParams } = useRoute();
  const { role, tree, refreshInbox } = useSession();
  const when = useWhen();
  const canWrite = !role || role === 'org_admin' || role === 'bu_admin';
  const status = toStatus(route.params.status);

  const [reviews, setReviews] = useState<AccessReviewCampaign[] | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [started, setStarted] = useState<EnrichedAccessReviewWithItems | null>(null);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError(null);
    listAccessReviews({ status })
      .then((list) => current && setReviews(list))
      .catch((err) => current && setError(err instanceof Error ? err.message : 'Unable to load access reviews.'))
      .finally(() => current && setBusy(false));
    return () => {
      current = false;
    };
  }, [status, tick]);

  const scopeNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const org of tree?.organizations ?? []) {
      names.set(`org:${org.orgId}`, org.name);
      for (const unit of org.businessUnits) {
        names.set(`bu:${unit.buId}`, unit.name);
        for (const team of unit.teams) names.set(`team:${team.teamId}`, `${unit.name} / ${team.name}`);
      }
    }
    return names;
  }, [tree]);
  const scopeText = (c: AccessReviewCampaign) =>
    scopeNames.get(`${c.scopeType}:${c.scopeId}`) ?? (c.scopeType === 'org' ? 'Whole organization' : c.scopeId);

  const openReview = (id: string) => setParams({ item: id }, { replace: false });
  const rings = (reviews ?? []).filter((c) => c.status !== 'canceled').slice(0, MAX_RINGS);

  return (
    <div data-testid="access-reviews-panel">
      <Grid>
        {rings.map((c, i) => {
          const p = progressOf(c);
          return (
            <Card key={c.reviewId} wide={i === 2} span={rings.length === 1 ? 12 : rings.length === 2 ? 6 : 4} title={c.name} finding={scopeText(c)}>
              <button
                type="button"
                onClick={() => openReview(c.reviewId)}
                aria-label={`Open ${c.name}`}
                className={cn(
                  '-m-2 flex flex-1 flex-col rounded-xl p-2 text-left transition-colors hover:bg-row-hover',
                  rings.length < 3 && 'sm:flex-row sm:items-center sm:gap-7',
                )}
              >
                <span className={cn('w-full', rings.length < 3 && 'sm:w-44 sm:shrink-0')}>
                  <DonutChart
                    label={`Decisions in ${c.name}`}
                    height={164}
                    thickness={16}
                    format={formatCount}
                    parts={p.parts}
                    centre={
                      <>
                        <b className="block text-title font-semibold text-secondary-ink">{p.pct}%</b>
                        <span className="text-caption text-muted">decided</span>
                      </>
                    }
                  />
                </span>
                <span className="flex-1">
                  <Legend className="mt-3.5" items={p.parts.filter((x) => x.value > 0).map((x) => ({ label: x.label, color: x.color, display: formatCount(x.value) }))} />
                  <span className="mt-3 flex flex-wrap items-center gap-1.5">
                    <Chip tone={STATUS_CHIP[c.status].tone}>{STATUS_CHIP[c.status].label}</Chip>
                    <DueChip review={c} day={when.day} />
                  </span>
                </span>
              </button>
            </Card>
          );
        })}

        <Card
          span={12}
          flush
          icon={ListChecks}
          title="Reviews"
          finding={reviews ? describeReviewsLeft(reviews.filter((c) => c.status !== 'canceled').map((c) => ({ waiting: c.pendingItems ?? 0 }))) : null}
          info="Check from time to time who has access, which role they hold and which laptops and keys they use."
        >
          <div className="-mt-3.5">
            <Toolbar end={<RefreshButton label="Refresh access reviews" busy={busy} onClick={reload} />}>
              <FilterSelect
                id="access-reviews-status-filter"
                label="Filter access reviews by status"
                value={status}
                onChange={(next) => setParams({ status: next === 'all' ? undefined : next }, { replace: true })}
                options={STATUSES}
              />
            </Toolbar>
          </div>

          {error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Access reviews" detail={error} onRetry={reload} />
            </div>
          ) : !reviews ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-60 w-full" />
            </div>
          ) : reviews.length === 0 ? (
            <EmptyArt
              className="border-t border-line"
              scene={status === 'all' ? 'done' : 'search'}
              title={status === 'all' ? 'No access reviews yet' : 'No reviews with this status'}
              detail={status === 'all' ? 'Go through everyone with an account and keep, reduce or remove their access.' : undefined}
              action={
                status !== 'all' ? (
                  <button type="button" onClick={() => setParams({ status: undefined }, { replace: true })} className="ledger-btn-secondary">
                    Show all reviews
                  </button>
                ) : canWrite ? (
                  <button type="button" onClick={onOpen} className="ledger-btn-secondary">
                    Start access review
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Table bare label="Access reviews" minWidth={860}>
              <thead>
                <tr>
                  <Th>Review</Th>
                  <Th>Who</Th>
                  <Th className="w-60">Progress</Th>
                  <Th>Due</Th>
                  <Th>Status</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {reviews.map((c) => {
                  const p = progressOf(c);
                  return (
                    <tr key={c.reviewId} data-testid={`access-review-row-${c.reviewId}`}>
                      <td>
                        <p className="font-medium text-ink">{c.name}</p>
                        <p className="text-caption text-muted">
                          {c.quarterLabel}, started by {c.createdBy}
                        </p>
                      </td>
                      <td className="text-mid">{scopeText(c)}</td>
                      <td>
                        <p className="mb-1.5 flex justify-between gap-2 font-mono-tabular text-ink">
                          <span>
                            {formatCount(p.decided)} of {formatCount(p.total)}
                          </span>
                          <span className="text-muted">{p.pct}%</span>
                        </p>
                        <SplitBar height={8} label={`Decisions in ${c.name}`} parts={p.parts} />
                      </td>
                      <td className="whitespace-nowrap">
                        <p className="text-ink">{c.dueDate ? when.day(c.dueDate.slice(0, 10)) : 'No due date'}</p>
                        <p className="text-caption text-muted">Started {when.day(c.createdAt)}</p>
                      </td>
                      <td className="whitespace-nowrap">
                        <Chip tone={STATUS_CHIP[c.status].tone}>{STATUS_CHIP[c.status].label}</Chip>
                      </td>
                      <td className="text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`open-access-review-${c.reviewId}`}
                          onClick={() => openReview(c.reviewId)}
                          className="ledger-btn-secondary ledger-btn-sm"
                        >
                          {canWrite ? 'Review' : 'View'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>
      </Grid>

      <ReviewStartDrawer
        open={open}
        onClose={onClose}
        onStarted={(review) => {
          setStarted(review);
          openReview(review.reviewId);
          reload();
          refreshInbox();
        }}
      />
      <ReviewDrawer
        reviewId={route.params.item ?? null}
        started={started}
        canWrite={canWrite}
        onClose={() => setParams({ item: undefined }, { replace: true })}
        onDecided={() => {
          setStarted(null);
          reload();
          refreshInbox();
        }}
      />
    </div>
  );
}
