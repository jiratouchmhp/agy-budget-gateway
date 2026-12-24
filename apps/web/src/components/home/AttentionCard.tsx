import { useState } from 'react';
import { Bell } from 'lucide-react';
import { describeWaiting, type InboxItem, type InboxResponse } from '@agy/shared';
import { Link } from '../../router';
import { ItemMark, kindParts } from '../inbox/kinds';
import { SplitBar } from '../ui/Bars';
import { Card, type CardProps } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { ApproveDialog } from './ApproveDialog';
import type { Loaded } from './useLoad';

export const ATTENTION_ROWS = 5;

const canApprove = (item: InboxItem) => item.kind === 'request' && item.actions.includes('approve');

/** What waits for a decision, most urgent first. Requests can be approved from here. */
export function AttentionCard({
  inbox,
  onDecided,
  noPrimary,
  span,
  rows = ATTENTION_ROWS,
}: {
  inbox: Loaded<InboxResponse>;
  onDecided: () => void;
  /** Another card has the page's main button. */
  noPrimary: boolean;
  span: CardProps['span'];
  rows?: number;
}) {
  const [asked, setAsked] = useState<InboxItem | null>(null);
  const items = (inbox.data?.items ?? []).slice(0, rows);
  const counts = inbox.data?.counts;
  const main = noPrimary ? undefined : (items.find((i) => canApprove(i) && i.urgent) ?? items.find(canApprove));

  return (
    <Card
      span={span}
      wide
      icon={Bell}
      tone="hot"
      title="Needs attention"
      finding={counts ? describeWaiting(counts.all, inbox.data?.urgent ?? 0) : null}
      action={
        <Link to={{ page: 'inbox' }} className={linkClass}>
          {counts && counts.all > 0 ? 'See all' : 'Open inbox'}
        </Link>
      }
      testId="home-attention-card"
    >
      {inbox.error && !inbox.data ? (
        <LoadError what="Inbox items" detail={inbox.error} onRetry={inbox.reload} />
      ) : !counts ? (
        <div className="space-y-4">
          <Skeleton className="h-2 w-full" />
          {Array.from({ length: rows }, (_, i) => (
            <Skeleton key={i} className="h-11 w-full" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyArt size="sm" scene="done" title="Nothing is waiting for you" detail="Requests, limits, unusual spend and security findings show up here." />
      ) : (
        <>
          <SplitBar label="Waiting by kind" parts={kindParts(counts)} height={8} />
          <ul className="mt-2 divide-y divide-line">
            {items.map((item) => (
              <li key={item.id} className="flex items-center gap-3 py-2.5">
                <ItemMark item={item} />
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-small font-semibold text-ink">{item.title}</p>
                  <p className="line-clamp-2 text-small text-mid">{item.detail}</p>
                </div>
                {canApprove(item) ? (
                  <button
                    type="button"
                    onClick={() => setAsked(item)}
                    className={`${item === main ? 'ledger-btn-primary' : 'ledger-btn-secondary'} ledger-btn-sm shrink-0`}
                  >
                    Approve
                  </button>
                ) : (
                  <Link to={{ page: 'inbox', params: { item: item.id } }} className="ledger-btn-secondary ledger-btn-sm shrink-0">
                    {item.kind === 'security' || item.kind === 'access' ? 'Open' : 'Review'}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {asked ? <ApproveDialog item={asked} onClose={() => setAsked(null)} onDecided={onDecided} /> : null}
    </Card>
  );
}
