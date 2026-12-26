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

/** Everything that waits, by kind. The kinds are filters, and routine findings can be closed together. */
export function InboxSummary({ list, kinds, active, onCleared }: { list: InboxResponse; kinds: readonly InboxKind[]; active: InboxKind | null; onCleared: () => void }) {
  const [clearing, setClearing] = useState(false);
  const { counts, urgent, routine } = list;
  const order = [...kinds].sort((a, b) => counts[b] - counts[a]);

  const filter = (kind: InboxKind | null, label: string, count: number) => (
    <Link
      key={label}
      to={{ page: 'inbox', params: kind ? { kind } : undefined }}
      aria-current={active === kind ? 'page' : undefined}
      className={cn(
        'inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-[9px] px-2.5 text-small whitespace-nowrap transition-colors sm:min-h-[30px]',
        active === kind ? 'bg-accent-subtle font-medium text-plot' : 'text-mid hover:bg-well hover:text-ink',
      )}
    >
      {kind ? <span aria-hidden="true" style={{ background: colorFor('kind', kind) }} className="size-[9px] rounded-[3px]" /> : null}
      {label}{' '}
      <span className={cn('font-mono-tabular font-semibold', active === kind ? 'text-plot' : 'text-ink')}>{formatCount(count)}</span>
    </Link>
  );

  return (
    <Card flush label="Pending items by category" testId="inbox-summary" className="lg:col-span-12">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-[18px] py-4">
        <p className="shrink-0 text-small text-mid">
          <span className="mr-1.5 text-display font-semibold tracking-[-0.025em] text-secondary-ink">
            <CountUp value={counts.all} format={formatCount} />
          </span>{' '}
          pending{urgent > 0 ? `, ${formatCount(urgent)} urgent` : ''}
        </p>
        <div className="min-w-0 flex-[1_1_320px]">
          <SplitBar label="Pending items by category" parts={kindParts(counts)} height={12} />
          <nav aria-label="Inbox filters" className="-mx-2.5 mt-1.5 flex flex-wrap gap-0.5">
            {filter(null, 'All', counts.all)}
            {order.map((kind) => filter(kind, KIND_LABELS[kind], counts[kind]))}
          </nav>
        </div>
        {routine ? (
          <button type="button" onClick={() => setClearing(true)} data-testid="inbox-clear-routine" className="ledger-btn-secondary shrink-0">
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
