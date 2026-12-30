import { useContext, useState } from 'react';
import { Check } from 'lucide-react';
import type { InboxKind, InboxResponse } from '@agy/shared';
import { closeAllSpendItems } from '../../api/inbox';
import { Link } from '../../router';
import { SessionContext } from '../../session';
import { cn } from '../../utils/cn';
import { useToast } from '../ToastProvider';
import { SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { CountUp } from '../ui/CountUp';
import { formatCount } from '../viz';
import { ClearRoutineDialog } from './ClearRoutineDialog';
import { KIND_LABELS, kindParts } from './kinds';

/** True when the bulk "Close all" control for open spend anomaly items should be displayed. */
export function shouldShowCloseAllSpend(
  spendCount: number,
  active: InboxKind | null,
  canCloseAllSpend: boolean,
): boolean {
  return canCloseAllSpend && ((active === 'spend' && spendCount > 0) || spendCount >= 2);
}

/** Everything that waits, by category. Category pills filter the queue with live counts. */
export function InboxSummary({
  list,
  kinds,
  active,
  canCloseAllSpend,
  isBuScoped,
  onCleared,
}: {
  list: InboxResponse;
  kinds: readonly InboxKind[];
  active: InboxKind | null;
  canCloseAllSpend?: boolean;
  isBuScoped?: boolean;
  onCleared: () => void;
}) {
  const session = useContext(SessionContext);
  const { pushToast } = useToast();
  const [clearing, setClearing] = useState(false);
  const [confirmingSpend, setConfirmingSpend] = useState(false);
  const [closingSpend, setClosingSpend] = useState(false);
  const { counts, urgent, routine } = list;

  const allowedToCloseSpend =
    canCloseAllSpend ??
    (session ? session.role === null || session.role === 'org_admin' || session.role === 'bu_admin' : false);
  const buScoped = isBuScoped ?? session?.role === 'bu_admin';
  const showCloseAllSpend = shouldShowCloseAllSpend(counts.spend, active, allowedToCloseSpend);

  async function handleConfirmCloseAllSpend() {
    if (closingSpend) return;
    setClosingSpend(true);
    try {
      const res = await closeAllSpendItems({});
      pushToast(
        res.closed === 0
          ? {
              variant: 'info',
              title: 'Already closed',
              description: 'Another administrator already closed these spend items.',
            }
          : {
              variant: 'success',
              title: `Closed ${formatCount(res.closed)} spend ${res.closed === 1 ? 'item' : 'items'}`,
              description: 'Recorded in the audit log.',
            },
      );
      setConfirmingSpend(false);
      setClosingSpend(false);
      onCleared();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Unable to close spend items',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
      setClosingSpend(false);
    }
  }

  const filterPill = (kind: InboxKind | null, label: string, count: number) => {
    const isActive = active === kind;
    return (
      <Link
        key={kind ?? 'all'}
        to={{ page: 'inbox', params: kind ? { kind } : undefined }}
        aria-current={isActive ? 'page' : undefined}
        data-testid={`inbox-filter-${kind ?? 'all'}`}
        className={cn(
          'inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-small whitespace-nowrap transition-colors sm:min-h-[30px]',
          isActive
            ? 'border-accent-border bg-accent-subtle font-medium text-plot'
            : 'border-line bg-paper text-mid hover:border-line-strong hover:bg-well hover:text-ink',
        )}
      >
        {kind ? (
          <span
            aria-hidden="true"
            style={{ background: colorFor('kind', kind) }}
            className="size-2 rounded-full"
          />
        ) : null}
        <span>{label}</span>
        <span
          className={cn(
            'rounded-full px-1.5 py-px font-mono-tabular text-caption font-semibold',
            isActive ? 'bg-card/80 text-plot' : 'bg-well text-ink',
          )}
        >
          {formatCount(count)}
        </span>
      </Link>
    );
  };

  return (
    <Card flush label="Pending items by category" testId="inbox-summary" className="lg:col-span-12">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-[18px] py-4">
        <div className="shrink-0">
          <p className="text-small text-mid">
            <span className="mr-1.5 text-display font-semibold tracking-[-0.025em] text-secondary-ink">
              <CountUp value={counts.all} format={formatCount} />
            </span>{' '}
            pending
          </p>
          {urgent > 0 ? (
            <p className="mt-0.5 flex items-center gap-1.5 text-caption font-medium text-bad">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-bad-fill" />
              {formatCount(urgent)} urgent
            </p>
          ) : null}
        </div>
        <div className="min-w-0 flex-[1_1_360px] space-y-2.5">
          <SplitBar label="Pending items by category" parts={kindParts(counts)} height={10} />
          <nav aria-label="Inbox filters" className="flex flex-wrap gap-1.5">
            {filterPill(null, 'All', counts.all)}
            {kinds.map((kind) => filterPill(kind, KIND_LABELS[kind], counts[kind]))}
          </nav>
        </div>
        {showCloseAllSpend || routine ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {showCloseAllSpend ? (
              <button
                type="button"
                onClick={() => setConfirmingSpend(true)}
                disabled={confirmingSpend || closingSpend}
                aria-expanded={confirmingSpend}
                data-testid="inbox-close-all-spend"
                className="ledger-btn-secondary shrink-0"
              >
                <Check className="size-3.5" aria-hidden="true" />
                Close all spend ({formatCount(counts.spend)})
              </button>
            ) : null}
            {routine ? (
              <button
                type="button"
                onClick={() => setClearing(true)}
                data-testid="inbox-clear-routine"
                className="ledger-btn-secondary shrink-0"
              >
                <Check className="size-3.5" aria-hidden="true" />
                Close {formatCount(routine.items)} routine
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {confirmingSpend && showCloseAllSpend ? (
        <div
          role="region"
          aria-label="Confirm closing all spend items"
          data-testid="inbox-close-all-spend-confirm"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/75 px-[18px] py-2.5"
        >
          <p className="text-small text-mid">
            Close {formatCount(counts.spend)} open spend {counts.spend === 1 ? 'item' : 'items'}
            {buScoped ? ' in your business unit' : ''}? Budget requests and security items stay
            open.
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={closingSpend}
              onClick={() => setConfirmingSpend(false)}
              data-testid="inbox-close-all-spend-cancel"
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={closingSpend}
              aria-busy={closingSpend || undefined}
              onClick={() => void handleConfirmCloseAllSpend()}
              data-testid="inbox-close-all-spend-confirm-btn"
              className="ledger-btn-primary ledger-btn-sm"
            >
              Confirm close all
            </button>
          </div>
        </div>
      ) : null}
      {clearing && routine ? (
        <ClearRoutineDialog
          routine={routine}
          seenAt={list.generatedAt}
          onClose={() => setClearing(false)}
          onDone={() => {
            setClearing(false);
            onCleared();
          }}
        />
      ) : null}
    </Card>
  );
}
