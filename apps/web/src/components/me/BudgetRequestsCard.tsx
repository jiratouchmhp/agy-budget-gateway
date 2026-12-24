import { Ban, Check, Clock3, HandCoins, Hourglass, type LucideIcon } from 'lucide-react';
import type { TopUpRequest, TopUpStatus } from '@agy/shared';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { formatUsdSubtitle } from '../../utils/format';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import type { Tone } from '../ui/tones';
import type { MyFormat } from './format';

const LOOK: Record<TopUpStatus, { icon: LucideIcon; tone: Tone; word: 'reqStatusPending' | 'reqStatusApproved' | 'reqStatusRejected' | 'reqStatusExpired' }> = {
  pending: { icon: Hourglass, tone: 'warn', word: 'reqStatusPending' },
  approved: { icon: Check, tone: 'good', word: 'reqStatusApproved' },
  rejected: { icon: Ban, tone: 'bad', word: 'reqStatusRejected' },
  expired: { icon: Clock3, tone: 'plain', word: 'reqStatusExpired' },
};

/** Requests for extra budget and what became of them. */
export function BudgetRequestsCard({ requests, copy, format }: { requests: readonly TopUpRequest[]; copy: PortalCopy; format: MyFormat }) {
  const tp = copy.portal;
  const shown = requests.slice(0, 6);
  const waiting = shown.filter((r) => r.status === 'pending').length;
  return (
    <Card
      span={6}
      wide
      icon={HandCoins}
      title={tp.budgetRequestsTitle}
      info={tp.budgetRequestsSubtitle}
      finding={waiting === 0 ? null : waiting === 1 ? tp.budgetWaitingOne : fill(tp.budgetWaitingMany, { n: waiting })}
      testId="portal-topups-history"
    >
      {shown.length === 0 ? (
        <EmptyArt size="sm" scene="list" title={tp.budgetRequestsEmptyTitle} detail={tp.budgetRequestsEmptyBody} />
      ) : (
        <ul className="-my-3 divide-y divide-line">
          {shown.map((req) => {
            const { icon, tone, word } = LOOK[req.status];
            const amount = req.approvedUsd ?? req.requestedUsd;
            return (
              <li key={req.requestId} className="flex gap-3 py-3">
                <IconTile icon={icon} tone={tone} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span title={formatUsdSubtitle(amount, 2) ?? undefined} className="font-mono-tabular text-body font-semibold text-ink">
                      {format.money(amount)}
                    </span>
                    <span className="text-small text-mid">
                      {req.durationDays} {req.durationDays === 1 ? tp.reqDurationSingular : tp.reqDurationSuffix}
                      {req.scopeType === 'user' ? '' : ` · ${req.scopeName}`}
                      {amount !== req.requestedUsd ? ` · ${fill(tp.budgetAsked, { amount: format.money(req.requestedUsd) })}` : ''}
                    </span>
                    <Chip tone={tone} className="ml-auto">
                      {tp[word]}
                    </Chip>
                  </div>
                  <p className="mt-0.5 text-small break-words text-mid">{req.justification}</p>
                  {req.decisionNote ? (
                    <p className="mt-0.5 text-small break-words text-muted">
                      {tp.reqNotePrefix} <span className="text-mid">{req.decisionNote}</span>
                    </p>
                  ) : null}
                  <p className="mt-0.5 font-mono-tabular text-caption text-muted">
                    {format.time(req.createdAt)}
                    {req.expiresAt ? ` · ${copy.common.expires} ${format.time(req.expiresAt)}` : ''}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
