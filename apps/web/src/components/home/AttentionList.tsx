import { useEffect, useState } from 'react';
import {
  formatDisplayCurrency,
  type DisplayCurrency,
  type InboxItem,
  type InboxItemDetail,
} from '@agy/shared';
import { ApiError, decideTopUp } from '../../api/client';
import { getInboxItem } from '../../api/inbox';
import { Link } from '../../router';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { FactList, LoadError, Skeleton, linkClass } from '../ui/Page';

export interface AttentionListProps {
  items: InboxItem[];
  totalWaiting: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onMutated: () => void;
  suppressPrimaryButton?: boolean;
  currency: DisplayCurrency;
  exchangeRateToUsd: number;
}

function actionLabelForRow(item: InboxItem): string {
  if (item.kind === 'request' && item.actions.includes('approve')) return 'Approve';
  if (item.kind === 'security' || item.kind === 'access') return 'Open';
  return 'Review';
}

export function AttentionList({
  items,
  totalWaiting,
  loading,
  error,
  onRetry,
  onMutated,
  suppressPrimaryButton = false,
  currency,
  exchangeRateToUsd,
}: AttentionListProps) {
  const { refreshInbox, reloadTree } = useSession();
  const { pushToast } = useToast();
  const [confirmItem, setConfirmItem] = useState<InboxItem | null>(null);
  const [detail, setDetail] = useState<InboxItemDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!confirmItem) {
      setDetail(null);
      setDetailError(null);
      setNote('');
      return;
    }
    const ctrl = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    getInboxItem(confirmItem.id, ctrl.signal)
      .then((res) => setDetail(res))
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setDetailError(err instanceof Error ? err.message : 'Details could not be loaded.');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDetailLoading(false);
      });
    return () => ctrl.abort();
  }, [confirmItem]);

  // At most ONE primary button on the entire Home page: the first urgent approvable request,
  // or the first approvable request if none is urgent (suppressed when setup guide is primary).
  let primaryApproveIdx = suppressPrimaryButton
    ? -1
    : items.findIndex((it) => it.kind === 'request' && it.actions.includes('approve') && it.urgent);
  if (!suppressPrimaryButton && primaryApproveIdx < 0) {
    primaryApproveIdx = items.findIndex(
      (it) => it.kind === 'request' && it.actions.includes('approve'),
    );
  }

  async function handleConfirmApprove() {
    if (!confirmItem) return;
    const requestId = confirmItem.id.replace(/^request:/, '');
    setSubmitting(true);
    try {
      await decideTopUp(requestId, {
        decision: 'approved',
        decisionNote: note.trim() || undefined,
      });
      const amountLabel =
        confirmItem.amountUsd !== null
          ? formatDisplayCurrency(confirmItem.amountUsd, {
              currency,
              exchangeRateToUsd,
              summary: true,
            })
          : '';
      pushToast({
        variant: 'success',
        title: `Approved ${amountLabel} for ${confirmItem.scopeName ?? 'request'}`.replace(/\s+/g, ' '),
        description: 'The updated cap is active immediately.',
      });
      setConfirmItem(null);
      refreshInbox();
      void reloadTree();
      onMutated();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        pushToast({
          variant: 'info',
          title: 'Someone else already decided this',
          description: 'The list has been refreshed.',
        });
        setConfirmItem(null);
        refreshInbox();
        onMutated();
      } else {
        pushToast({
          variant: 'error',
          title: 'Approval did not go through',
          description: err instanceof Error ? err.message : 'Try again in a moment.',
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section aria-labelledby="home-attention-heading" className="min-w-0">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="home-attention-heading" className="text-lead font-semibold text-ink">
          Needs your attention
        </h2>
        <Link to={{ page: 'inbox' }} className={`${linkClass} text-body whitespace-nowrap`}>
          {totalWaiting > 0 ? `All ${totalWaiting.toLocaleString('en-US')}` : 'Open inbox'}
        </Link>
      </div>

      <div className="mt-2.5 border-t border-line">
        {loading ? (
          <div className="divide-y divide-line">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center justify-between gap-4 py-3.5">
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-3.5 w-11/12" />
                </div>
                <Skeleton className="h-9 w-20 shrink-0" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="pt-2">
            <LoadError what="Inbox items" detail={error} onRetry={onRetry} />
          </div>
        ) : items.length === 0 ? (
          <div className="py-5">
            <p className="text-body font-semibold text-ink">Nothing is waiting for you</p>
            <p className="mt-1 text-small text-mid">
              Requests for more budget, limit alerts, unusual spend, and security findings appear
              here when they need a decision.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {items.slice(0, 3).map((item, idx) => {
              const canApprove = item.kind === 'request' && item.actions.includes('approve');
              const isPrimary = idx === primaryApproveIdx;
              const btnLabel = actionLabelForRow(item);

              return (
                <li key={item.id} className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-body font-semibold text-ink">{item.title}</p>
                    <p className="mt-0.5 text-small text-mid">{item.detail}</p>
                  </div>
                  {canApprove ? (
                    <button
                      type="button"
                      onClick={() => setConfirmItem(item)}
                      className={isPrimary ? 'ledger-btn-primary shrink-0' : 'ledger-btn-secondary shrink-0'}
                    >
                      {btnLabel}
                    </button>
                  ) : (
                    <Link
                      to={{ page: 'inbox', params: { item: item.id } }}
                      className="ledger-btn-secondary shrink-0"
                    >
                      {btnLabel}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {confirmItem ? (
        <Dialog
          title={detail?.headline ?? confirmItem.title}
          busy={submitting}
          onClose={() => setConfirmItem(null)}
          testId="home-approve-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setConfirmItem(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submitting || detailLoading}
                onClick={() => void handleConfirmApprove()}
                className="ledger-btn-primary"
              >
                {submitting
                  ? 'Approving…'
                  : confirmItem.amountUsd !== null
                    ? `Approve ${formatDisplayCurrency(confirmItem.amountUsd, {
                        currency,
                        exchangeRateToUsd,
                        summary: true,
                      })}`
                    : 'Approve'}
              </button>
            </>
          }
        >
          {detailLoading ? (
            <div className="space-y-2.5 py-3">
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-4/5" />
            </div>
          ) : detailError ? (
            <p className="py-2 text-body text-mid">
              {detailError} You can still approve this request or open it in the Inbox.
            </p>
          ) : detail ? (
            <div className="space-y-4 pt-1">
              {detail.quote ? (
                <p className="text-body text-mid">“{detail.quote}”</p>
              ) : null}
              {detail.effects.length > 0 ? (
                <div>
                  <p className="text-small font-semibold text-ink">
                    {detail.effectsTitle ?? 'If you approve'}
                  </p>
                  <FactList
                    className="mt-1"
                    items={detail.effects.map((ef) => ({
                      label: ef.label,
                      value: ef.before ? `${ef.before} → ${ef.after}` : ef.after,
                    }))}
                  />
                </div>
              ) : null}
              <div>
                <label htmlFor="home-approve-note" className="ledger-label">
                  Note for the audit log (optional)
                </label>
                <input
                  id="home-approve-note"
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Optional context for this approval"
                  className="ledger-input"
                />
              </div>
            </div>
          ) : null}
        </Dialog>
      ) : null}
    </section>
  );
}
