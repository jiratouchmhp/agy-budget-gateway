import { useState } from 'react';
import { Check } from 'lucide-react';
import type { InboxItemDetail } from '@agy/shared';
import { ApiError, decideTopUp, updateFinOpsAnomalyStatus } from '../../api/client';
import { closeInboxItem } from '../../api/inbox';
import { Link } from '../../router';
import { parseRoute, type RouteInput } from '../../routes';
import { useToast } from '../ToastProvider';
import { linkClass } from '../ui/Page';
import { formatMoney } from '../viz';
import { AnotherAmountDialog, DeclineDialog } from './DecisionDialogs';

function parseOpenPath(openPath: string): RouteInput {
  const [pathname = '/home', search = ''] = openPath.split('?');
  return parseRoute(pathname, search ? `?${search}` : '') ?? { page: 'home' };
}

const FAILED = {
  approve: 'Approval failed',
  amount: 'Unable to approve custom amount',
  decline: 'Unable to decline request',
  acknowledge: 'Unable to acknowledge item',
  resolve: 'Unable to resolve item',
  dismiss: 'Unable to dismiss spend anomaly',
};

/** The note for the audit log and the buttons this person may use. One set for every kind of item. */
export function ItemActions({ detail, onCompleted }: { detail: InboxItemDetail; onCompleted: (opts: { reloadTree?: boolean }) => void }) {
  const { pushToast } = useToast();
  const { item } = detail;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<'amount' | 'decline' | null>(null);

  const isRequest = item.kind === 'request';
  const canApprove = isRequest && item.actions.includes('approve');
  const canDecline = isRequest && item.actions.includes('decline');
  const close = item.actions.includes('acknowledge') ? 'acknowledge' : item.actions.includes('resolve') ? 'resolve' : null;
  const canDismissFalsePositive = item.kind === 'spend' && close === 'resolve';
  const canAct = canApprove || close !== null;
  const openRoute = parseOpenPath(item.openPath);
  const name = item.scopeName ?? 'this request';

  /** Runs one decision. When someone else was faster, says so and moves on. */
  async function run(kind: keyof typeof FAILED, work: () => Promise<{ title: string; description?: string; info?: boolean }>, reloadTree = false) {
    if (busy) return;
    setBusy(true);
    try {
      const { info, ...text } = await work();
      pushToast({ variant: info ? 'info' : 'success', ...text });
      setOpen(null);
      onCompleted({ reloadTree });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
        pushToast({
          variant: 'info',
          title: 'Already resolved',
          description: 'Another administrator already acted on this item. The list has been refreshed.',
        });
        onCompleted({ reloadTree: false });
      } else {
        pushToast({ variant: 'error', title: FAILED[kind], description: err instanceof Error ? err.message : 'Please try again.' });
      }
    } finally {
      setBusy(false);
    }
  }

  const requestId = item.id.replace(/^request:/, '');
  const approve = (approvedUsd?: number, decisionNote = note) =>
    run(
      approvedUsd === undefined ? 'approve' : 'amount',
      async () => {
        await decideTopUp(requestId, { decision: 'approved', approvedUsd, decisionNote: decisionNote.trim() || undefined });
        const usd = approvedUsd ?? item.amountUsd;
        return { title: `Approved ${usd === null ? 'the request' : formatMoney(usd)} for ${name}`, description: 'The updated limit is now active.' };
      },
      true,
    );
  const decline = (reason: string) =>
    run('decline', async () => {
      await decideTopUp(requestId, { decision: 'rejected', decisionNote: reason });
      return { title: `Declined the request for ${name}` };
    });
  const closeItem = (action: 'acknowledge' | 'resolve') =>
    run(action, async () => {
      const res = await closeInboxItem(item.id, { action, note: note.trim() || undefined });
      return res.closed === 0
        ? { title: 'Already resolved', description: 'Another reviewer already closed this item.', info: true }
        : { title: `${action === 'acknowledge' ? 'Acknowledged' : 'Resolved'}: ${item.title}` };
    });
  const anomalyId = item.id.replace(/^spend:/, '');
  const dismissFalsePositive = () =>
    run('dismiss', async () => {
      await updateFinOpsAnomalyStatus(anomalyId, 'false_positive');
      return { title: `Dismissed as false positive: ${item.title}` };
    });

  return (
    <div className="mt-auto space-y-3 border-t border-line pt-4">
      {item.note ? (
        <p role="note" className="rounded-xl border border-line bg-well/60 px-3.5 py-2.5 text-small text-mid">
          {item.note}
        </p>
      ) : null}
      {canAct ? (
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={busy}
          aria-label="Note for the audit log (optional)"
          placeholder="Note for the audit log (optional)"
          className="ledger-input"
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {canApprove ? (
          <>
            <button type="button" disabled={busy} aria-busy={busy} onClick={() => void approve()} className="ledger-btn-primary">
              {busy ? null : <Check className="size-3.5" aria-hidden="true" />}
              {item.amountUsd === null ? 'Approve' : `Approve ${formatMoney(item.amountUsd)}`}
            </button>
            <button type="button" disabled={busy} onClick={() => setOpen('amount')} className="ledger-btn-secondary">
              Custom amount
            </button>
            {canDecline ? (
              <button type="button" disabled={busy} onClick={() => setOpen('decline')} className="ledger-btn-secondary">
                Decline
              </button>
            ) : null}
          </>
        ) : close ? (
          <>
            <button type="button" disabled={busy} aria-busy={busy} onClick={() => void closeItem(close)} className="ledger-btn-primary">
              {busy ? null : <Check className="size-3.5" aria-hidden="true" />}
              {close === 'acknowledge' ? 'Acknowledge' : 'Resolve'}
            </button>
            {canDismissFalsePositive ? (
              <button
                type="button"
                data-testid="inbox-dismiss-false-positive"
                disabled={busy}
                aria-busy={busy}
                onClick={() => void dismissFalsePositive()}
                className="ledger-btn-secondary"
              >
                Dismiss as false positive
              </button>
            ) : null}
          </>
        ) : null}
        <Link to={openRoute} className={canAct ? `${linkClass} px-1.5 text-small` : 'ledger-btn-primary'}>
          {item.openLabel}
        </Link>
      </div>

      {open === 'amount' ? (
        <AnotherAmountDialog
          name={name}
          askedUsd={item.amountUsd}
          maxUsd={detail.maxApproveUsd}
          note={note}
          busy={busy}
          onClose={() => setOpen(null)}
          onSubmit={(usd, text) => void approve(usd, text)}
        />
      ) : null}
      {open === 'decline' ? (
        <DeclineDialog note={note} busy={busy} onClose={() => setOpen(null)} onSubmit={(reason) => void decline(reason)} />
      ) : null}
    </div>
  );
}
