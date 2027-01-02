import { useState } from 'react';
import type { InboxItem } from '@agy/shared';
import { ApiError, decideTopUp } from '../../api/client';
import { getInboxItem, type RequestInboxItem } from '../../api/inbox';
import { BudgetGauge, ParentRoom } from '../inbox/BudgetPicture';
import { isDecidedInboxDetail } from '../inbox/InboxDetailPane';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { FactList, Skeleton } from '../ui/Page';
import { formatMoney } from '../viz';
import { useLoad } from '../ui/useLoad';

/** Shows what an approval would do before it is given. */
export function ApproveDialog({ item, onClose, onDecided }: { item: InboxItem; onClose: () => void; onDecided: () => void }) {
  const { pushToast } = useToast();
  const { data: detail, loading, error } = useLoad(item.id, (signal) => getInboxItem(item.id, signal), 'Details could not be loaded.');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const decided = isDecidedInboxDetail(detail);
  const requesterCount = detail?.requesterCount ?? (item as RequestInboxItem).requesterCount ?? 1;
  const picture = !decided && detail?.picture?.type === 'budget' ? detail.picture : null;

  async function approve() {
    setBusy(true);
    try {
      await decideTopUp(item.id.replace(/^request:/, ''), { decision: 'approved', decisionNote: note.trim() || undefined });
      pushToast({
        variant: 'success',
        title: `Approved ${item.amountUsd === null ? 'the request' : formatMoney(item.amountUsd)} for ${item.scopeName ?? 'this request'}`,
        description: 'The updated limit is now active.',
      });
      onClose();
      onDecided();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        pushToast({
          variant: 'info',
          title: 'Already resolved',
          description: 'Another administrator already acted on this request. The list has been refreshed.',
        });
        onClose();
        onDecided();
        return;
      }
      if (err instanceof ApiError && err.code === 'APPROVAL_LIMIT_EXCEEDED') {
        const msg = err.message.trim();
        pushToast({
          variant: 'error',
          title: 'Approval failed',
          description:
            msg && !msg.includes('APPROVAL_LIMIT_EXCEEDED') && /admin/i.test(msg)
              ? msg
              : 'This amount is above your approval limit. Ask a business unit or organization admin instead.',
        });
        setBusy(false);
        return;
      }
      pushToast({ variant: 'error', title: 'Approval failed', description: err instanceof Error ? err.message : 'Please try again.' });
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={detail?.headline ?? item.title}
      busy={busy}
      onClose={onClose}
      testId="home-approve-dialog"
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            {decided ? 'Close' : 'Cancel'}
          </button>
          {decided ? null : (
            <button type="button" disabled={busy || loading} aria-busy={busy} onClick={() => void approve()} className="ledger-btn-primary">
              {item.amountUsd === null ? 'Approve' : `Approve ${formatMoney(item.amountUsd)}`}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4 pt-1">
        {loading ? (
          <Skeleton className="h-64 w-full" />
        ) : error ? (
          <p className="text-body text-mid">{error} You can still approve the request, or open it in the Inbox.</p>
        ) : detail && decided ? (
          <Callout
            tone={detail.status === 'approved' ? 'good' : detail.status === 'rejected' ? 'bad' : 'info'}
            title={
              detail.status === 'approved'
                ? `Approved by ${detail.approverName?.trim() || detail.approverEmail?.trim() || 'an administrator'}`
                : detail.status === 'rejected'
                  ? `Declined by ${detail.approverName?.trim() || detail.approverEmail?.trim() || 'an administrator'}`
                  : 'Already decided'
            }
            testId="inbox-request-decided"
          >
            {detail.decisionNote ? <p className="text-small text-mid">{detail.decisionNote}</p> : null}
          </Callout>
        ) : detail ? (
          <>
            {requesterCount > 1 ? (
              <Chip tone="blue">
                <span data-testid="inbox-requester-count">{requesterCount} people asked</span>
              </Chip>
            ) : null}
            {detail.quote ? <p className="text-body text-mid">“{detail.quote}”</p> : null}
            {picture ? (
              <>
                <BudgetGauge picture={picture} height={150} />
                <ParentRoom picture={picture} />
              </>
            ) : null}
            <FactList
              items={(detail.effects ?? [])
                .filter((ef) => !(picture?.parent && ef.label === `Room left in the ${picture.parent.name} budget`))
                .map((ef) => ({ label: ef.label, value: ef.before && ef.before !== ef.after ? `${ef.before} → ${ef.after}` : ef.after }))}
            />
          </>
        ) : null}
        {decided ? null : (
          <div>
            <label htmlFor="home-approve-note" className="ledger-label">
              Note for the audit log (optional)
            </label>
            <input id="home-approve-note" type="text" value={note} onChange={(e) => setNote(e.target.value)} className="ledger-input" />
          </div>
        )}
      </div>
    </Dialog>
  );
}
