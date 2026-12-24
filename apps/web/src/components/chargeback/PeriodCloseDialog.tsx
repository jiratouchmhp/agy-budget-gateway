import { useState } from 'react';
import type { DisplayCurrency } from '@agy/shared';
import { upsertPeriodLock } from '../../api/client';
import { formatMonthAndYear, formatMonthNameOnly } from '../finops/finopsFormat';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';

/** Closes a finished billing month, or opens a closed one again. */
export function PeriodCloseDialog({
  billingMonth,
  currentlyClosed,
  displayCurrency,
  exchangeRateToUsd,
  onClose,
  onCompleted,
}: {
  billingMonth: string;
  currentlyClosed: boolean;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onClose: () => void;
  onCompleted: () => void;
}) {
  const { pushToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const monthName = formatMonthNameOnly(billingMonth);
  const monthFull = formatMonthAndYear(billingMonth);

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      const nextStatus = currentlyClosed ? 'open' : 'locked';
      const saved = await upsertPeriodLock({
        billingMonth,
        status: nextStatus,
        ...(displayCurrency ? { frozenCurrency: displayCurrency } : {}),
        ...(exchangeRateToUsd ? { frozenFxRate: exchangeRateToUsd } : {}),
      });
      pushToast({
        variant: 'success',
        title:
          nextStatus === 'locked' ? `${monthFull} closed` : `${monthFull} reopened`,
        description:
          nextStatus === 'locked' && saved.exportSha256
            ? `Exchange rate frozen (${saved.frozenCurrency}) with verification checksum ${saved.exportSha256.slice(0, 12)}…`
            : 'The month is open again for billing adjustments.',
      });
      onCompleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the month status.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={currentlyClosed ? `Reopen ${monthFull}` : `Close ${monthFull}`}
      testId="period-close-dialog"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-confirm-period-lock"
            disabled={busy}
            onClick={() => void handleConfirm()}
            className={currentlyClosed ? 'ledger-btn-secondary' : 'ledger-btn-primary'}
          >
            {busy
              ? 'Updating…'
              : currentlyClosed
                ? `Reopen ${monthName}`
                : `Close ${monthName}`}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-body text-mid">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}
        {currentlyClosed ? (
          <p>
            Reopening {monthFull} allows billing adjustments and clears the closed state until you
            close the month again.
          </p>
        ) : (
          <p>
            Closing {monthFull} freezes the display currency exchange rate
            {displayCurrency && displayCurrency !== 'USD'
              ? ` (${displayCurrency} at ${exchangeRateToUsd ?? 1})`
              : ''}{' '}
            and creates a verification checksum for your finance export.
          </p>
        )}
      </div>
    </Dialog>
  );
}
