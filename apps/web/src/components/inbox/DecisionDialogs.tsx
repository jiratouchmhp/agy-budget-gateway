import { useState } from 'react';
import type { TopUpTargetPeriod } from '@agy/shared';
import { Dialog } from '../ui/Dialog';
import { formatMoney } from '../viz';

const MOST_USD = 500_000;

function Problem({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="text-small text-bad">
      {text}
    </p>
  ) : null;
}

/** Approves a request for more or less than was asked. */
export function AnotherAmountDialog({
  name,
  askedUsd,
  maxUsd,
  targetPeriod = 'monthly',
  note,
  busy,
  onClose,
  onSubmit,
}: {
  name: string;
  askedUsd: number | null;
  /** Most this person may approve. */
  maxUsd: number | null;
  targetPeriod?: TopUpTargetPeriod | null;
  note: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (usd: number, note: string) => void;
}) {
  const [amount, setAmount] = useState(askedUsd === null ? '' : String(askedUsd));
  const [text, setText] = useState(note);
  const [problem, setProblem] = useState<string | null>(null);
  const isDaily = targetPeriod === 'daily';
  const suffix = isDaily ? '/day' : '';

  function submit() {
    const usd = Number(amount);
    if (!Number.isFinite(usd) || usd <= 0) return setProblem('Enter an amount greater than zero.');
    if (usd > MOST_USD) return setProblem(`The amount cannot be more than ${formatMoney(MOST_USD)}.`);
    if (maxUsd !== null && usd > maxUsd) return setProblem(`You can approve up to ${formatMoney(maxUsd)}.`);
    setProblem(null);
    onSubmit(usd, text);
  }

  return (
    <Dialog
      title="Approve custom amount"
      busy={busy}
      onClose={onClose}
      testId="inbox-custom-approve-dialog"
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button type="button" disabled={busy} aria-busy={busy} onClick={submit} className="ledger-btn-primary">
            Approve
          </button>
        </>
      }
    >
      <div className="space-y-4 pt-1">
        <p className="text-body text-mid">
          {name} requested{' '}
          <b className="font-semibold text-ink">
            {askedUsd === null ? 'a budget top-up' : `+${formatMoney(askedUsd)}${suffix}`}
          </b>
          .
        </p>
        <div>
          <label htmlFor="inbox-custom-amount" className="ledger-label">
            {isDaily ? 'Daily allowance boost (USD/day)' : 'Amount in US dollars'}
          </label>
          <input
            id="inbox-custom-amount"
            type="number"
            min="1"
            step="1"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="ledger-input font-mono-tabular"
          />
          {maxUsd !== null ? <p className="ledger-hint">You can approve up to {formatMoney(maxUsd)}.</p> : null}
        </div>
        <div>
          <label htmlFor="inbox-custom-note" className="ledger-label">
            Note for the audit log (optional)
          </label>
          <input
            id="inbox-custom-note"
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Reason for adjusting the requested amount"
            className="ledger-input"
          />
        </div>
        <Problem text={problem} />
      </div>
    </Dialog>
  );
}

export function DeclineDialog({
  note,
  busy,
  onClose,
  onSubmit,
}: {
  note: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState(note);
  const [problem, setProblem] = useState<string | null>(null);

  function submit() {
    if (reason.trim().length < 3) return setProblem('Enter a brief reason for declining this request.');
    setProblem(null);
    onSubmit(reason.trim());
  }

  return (
    <Dialog
      title="Decline budget request"
      busy={busy}
      onClose={onClose}
      testId="inbox-decline-dialog"
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button type="button" disabled={busy} aria-busy={busy} onClick={submit} className="ledger-btn-danger">
            Decline request
          </button>
        </>
      }
    >
      <div className="space-y-3 pt-1">
        <div>
          <label htmlFor="inbox-decline-reason" className="ledger-label">
            Reason for declining
          </label>
          <textarea
            id="inbox-decline-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Example: Use economy-tier models until the next billing cycle."
            className="ledger-input"
          />
          <p className="ledger-hint">Visible to the requester.</p>
        </div>
        <Problem text={problem} />
      </div>
    </Dialog>
  );
}
