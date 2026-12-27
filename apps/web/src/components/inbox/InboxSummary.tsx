import { useState } from 'react';
import { Check } from 'lucide-react';
import type { InboxKind, InboxResponse } from '@agy/shared';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { CountUp } from '../ui/CountUp';
import { formatCount } from '../viz';
import { ClearRoutineDialog } from './ClearRoutineDialog';
import { KIND_LABELS, kindParts } from './kinds';

/** Everything that waits, by category. Category pills filter the queue with live counts. */
export function InboxSummary({
  list,
  kinds,
  active,
  onCleared,
}: {
  list: InboxResponse;
  kinds: readonly InboxKind[];
  active: InboxKind | null;
  onCleared: () => void;
}) {
  const [clearing, setClearing] = useState(false);
  const { counts, urgent, routine } = list;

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
