import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import {
  formatDisplayCurrency,
  type DisplayCurrency,
  type InboxItemDetail,
} from '@agy/shared';
import { ApiError, applyEmergencyTopUp, decideTopUp } from '../../api/client';
import { closeInboxItem } from '../../api/inbox';
import { Link } from '../../router';
import { parseRoute, type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { FactList, LoadError, Skeleton, linkClass } from '../ui/Page';
import { InboxDailyBars } from './InboxDailyBars';

export interface InboxDetailPaneProps {
  detail: InboxItemDetail | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onBackMobile?: () => void;
  onCompleted: (opts: { reloadTree?: boolean }) => void;
  currency: DisplayCurrency;
  exchangeRateToUsd: number;
}

function parseOpenPath(openPath: string): RouteInput {
  const [pathname = '/home', search = ''] = openPath.split('?');
  const parsed = parseRoute(pathname, search ? `?${search}` : '');
  return parsed ?? { page: 'home' };
}

function parseDurationDaysFromHeadline(headline: string): number {
  const m = /\bfor\s+(\d+)\s+day/i.exec(headline);
  if (!m) return 7;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 31 ? n : 7;
}

function formatRecordTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

export function InboxDetailPane({
  detail,
  loading,
  error,
  onRetry,
  onBackMobile,
  onCompleted,
  currency,
  exchangeRateToUsd,
}: InboxDetailPaneProps) {
  const { can } = useSession();
  const { pushToast } = useToast();

  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [customAmount, setCustomAmount] = useState('');
  const [customNote, setCustomNote] = useState('');
  const [customError, setCustomError] = useState<string | null>(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [declineError, setDeclineError] = useState<string | null>(null);

  const itemId = detail?.item.id ?? null;

  useEffect(() => {
    setNote('');
    setCustomOpen(false);
    setDeclineOpen(false);
    setCustomError(null);
    setDeclineError(null);
  }, [itemId]);

  const fmtMoney = (usd: number) =>
    formatDisplayCurrency(usd, { currency, exchangeRateToUsd, summary: true });

  const openRoute = useMemo(
    () => (detail ? parseOpenPath(detail.item.openPath) : null),
    [detail],
  );

  if (loading && !detail) {
    return (
      <div className="space-y-5 pt-1">
        <Skeleton className="h-7 w-3/4" />
        <Skeleton className="h-5 w-11/12" />
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-10 w-64" />
      </div>
    );
  }

  if (error && !detail) {
    return (
      <div>
        {onBackMobile ? (
          <button
            type="button"
            onClick={onBackMobile}
            className="mb-4 inline-flex items-center gap-1.5 text-body font-medium text-plot hover:underline lg:hidden"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            Back to list
          </button>
        ) : null}
        <LoadError what="Item details" detail={error} onRetry={onRetry} />
      </div>
    );
  }

  if (!detail) {
    return null;
  }

  const { item } = detail;
  const isRequest = item.kind === 'request';
  const canApprove = isRequest && item.actions.includes('approve');
  const canDecline = isRequest && item.actions.includes('decline');
  const canAcknowledge = item.actions.includes('acknowledge');
  const canResolve = item.actions.includes('resolve');
  const canTakeAction = canApprove || canAcknowledge || canResolve;
  const canApproveAnother =
    canApprove &&
    can.canIssueEmergencyTopUp &&
    item.scopeType !== null &&
    item.scopeId !== null;

  const approveButtonLabel =
    item.amountUsd !== null ? `Approve ${fmtMoney(item.amountUsd)}` : 'Approve';

  function handleStaleOrError(err: unknown, fallbackTitle: string) {
    if (err instanceof ApiError && (err.status === 409 || err.status === 404)) {
      pushToast({
        variant: 'info',
        title: 'Someone else already decided this',
        description: 'The inbox list has been updated.',
      });
      onCompleted({ reloadTree: false });
      return;
    }
    pushToast({
      variant: 'error',
      title: fallbackTitle,
      description: err instanceof Error ? err.message : 'Try again in a moment.',
    });
  }

  async function handleDirectApprove() {
    if (!canApprove || busy) return;
    const requestId = item.id.replace(/^request:/, '');
    setBusy(true);
    try {
      await decideTopUp(requestId, {
        decision: 'approved',
        decisionNote: note.trim() || undefined,
      });
      const amtStr = item.amountUsd !== null ? fmtMoney(item.amountUsd) : '';
      pushToast({
        variant: 'success',
        title: `Approved ${amtStr} for ${item.scopeName ?? 'request'}`.replace(/\s+/g, ' '),
        description: 'The updated cap is active now.',
      });
      onCompleted({ reloadTree: true });
    } catch (err) {
      handleStaleOrError(err, 'Approval did not go through');
    } finally {
      setBusy(false);
    }
  }

  async function handleCustomApproveSubmit() {
    if (!detail || !canApproveAnother || !item.scopeType || !item.scopeId) return;
    const currentDetail = detail;
    const parsed = Number(customAmount);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setCustomError('Enter an amount greater than zero.');
      return;
    }
    if (parsed > 500_000) {
      setCustomError('Amount cannot exceed $500,000.');
      return;
    }
    if (currentDetail.maxApproveUsd !== null && parsed > currentDetail.maxApproveUsd) {
      setCustomError(
        `Your role can approve up to ${fmtMoney(currentDetail.maxApproveUsd)}.`,
      );
      return;
    }

    const requestId = item.id.replace(/^request:/, '');
    const trimmedNote = customNote.trim();
    setCustomError(null);
    setBusy(true);
    try {
      if (item.amountUsd !== null && Math.abs(parsed - item.amountUsd) < 0.005) {
        await decideTopUp(requestId, {
          decision: 'approved',
          decisionNote: trimmedNote || undefined,
        });
      } else {
        const requestedStr = item.amountUsd !== null ? fmtMoney(item.amountUsd) : 'original request';
        const grantedStr = fmtMoney(parsed);
        const durationDays = parseDurationDaysFromHeadline(currentDetail.headline);
        // Close the pending request atomically first so a concurrent approver cannot double-credit.
        await decideTopUp(requestId, {
          decision: 'rejected',
          decisionNote: `Granted ${grantedStr} instead of ${requestedStr}.${trimmedNote ? ` ${trimmedNote}` : ''}`,
        });
        await applyEmergencyTopUp({
          scopeType: item.scopeType,
          scopeId: item.scopeId,
          amountUsd: parsed,
          durationDays,
          reason: trimmedNote || `Adjusted approval (${grantedStr} instead of ${requestedStr})`,
        });
      }
      pushToast({
        variant: 'success',
        title: `Approved ${fmtMoney(parsed)} for ${item.scopeName ?? 'request'}`,
        description: 'The updated cap is active now.',
      });
      setCustomOpen(false);
      onCompleted({ reloadTree: true });
    } catch (err) {
      handleStaleOrError(err, 'Could not approve custom amount');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeclineSubmit() {
    if (!canDecline || busy) return;
    const reason = declineReason.trim();
    if (reason.length < 3) {
      setDeclineError('Write a short reason so the requester knows why.');
      return;
    }
    const requestId = item.id.replace(/^request:/, '');
    setDeclineError(null);
    setBusy(true);
    try {
      await decideTopUp(requestId, {
        decision: 'rejected',
        decisionNote: reason,
      });
      pushToast({
        variant: 'success',
        title: `Declined request for ${item.scopeName ?? 'budget increase'}`,
      });
      setDeclineOpen(false);
      onCompleted({ reloadTree: false });
    } catch (err) {
      handleStaleOrError(err, 'Could not decline request');
    } finally {
      setBusy(false);
    }
  }

  async function handleCloseItem(action: 'acknowledge' | 'resolve') {
    if (busy) return;
    setBusy(true);
    try {
      const res = await closeInboxItem(item.id, {
        action,
        note: note.trim() || undefined,
      });
      if (res.closed === 0) {
        pushToast({
          variant: 'info',
          title: 'Already closed',
          description: 'Someone else already closed this item.',
        });
      } else {
        const verb = action === 'acknowledge' ? 'Acknowledged' : 'Resolved';
        pushToast({
          variant: 'success',
          title: `${verb}: ${item.title}`,
        });
      }
      onCompleted({ reloadTree: false });
    } catch (err) {
      handleStaleOrError(
        err,
        action === 'acknowledge' ? 'Could not acknowledge item' : 'Could not resolve item',
      );
    } finally {
      setBusy(false);
    }
  }

  const hasChartOrBreakdown = detail.daily.length > 0 || detail.breakdown.length > 0;
  // For requests, facts only need to surface when someone else asked on behalf of a scope
  // (current spend is already inside the effects cap change and breakdown).
  const visibleFacts = isRequest
    ? detail.facts.filter((f) => f.label === 'Asked by')
    : detail.facts;

  return (
    <article
      aria-labelledby="inbox-detail-headline"
      className="min-w-0 space-y-5"
      data-testid="inbox-detail-pane"
    >
      {onBackMobile ? (
        <button
          type="button"
          onClick={onBackMobile}
          className="inline-flex min-h-10 items-center gap-1.5 text-body font-medium text-plot hover:underline lg:hidden"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to list
        </button>
      ) : null}

      <header>
        <h2
          id="inbox-detail-headline"
          className="text-title font-semibold text-balance text-ink"
        >
          {detail.headline}
        </h2>
        {detail.quote ? (
          <p className="mt-2 max-w-[66ch] text-body text-mid">“{detail.quote}”</p>
        ) : null}
      </header>

      {/* 14-day daily spend chart + breakdown side by side */}
      {hasChartOrBreakdown ? (
        <div
          className={
            detail.daily.length > 0 && detail.breakdown.length > 0
              ? 'grid grid-cols-1 gap-6 sm:grid-cols-2'
              : 'grid grid-cols-1 gap-6'
          }
        >
          {detail.daily.length > 0 ? (
            <InboxDailyBars
              title={detail.dailyTitle ?? 'Last 14 days'}
              daily={detail.daily}
              currency={currency}
              exchangeRateToUsd={exchangeRateToUsd}
            />
          ) : null}

          {detail.breakdown.length > 0 ? (
            <div className="min-w-0">
              <h3 className="text-body font-semibold text-ink">
                {detail.breakdownTitle ?? 'Where it went this month'}
              </h3>
              <dl className="mt-2 space-y-1.5">
                {detail.breakdown.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-baseline justify-between gap-4 text-body"
                  >
                    <dt className="min-w-0 text-mid">{row.label}</dt>
                    <dd className="shrink-0 font-mono-tabular font-semibold text-ink">
                      {fmtMoney(row.usd)}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Facts for alerts, spend anomalies, security findings, access items, or requester metadata */}
      {visibleFacts.length > 0 ? (
        <div className="border-t border-line pt-4">
          <FactList
            items={visibleFacts.map((f) => ({
              label: f.label,
              value: f.value,
            }))}
          />
        </div>
      ) : null}

      {/* "If you approve" effects */}
      {detail.effects.length > 0 ? (
        <section aria-labelledby="inbox-effects-heading" className="border-t border-line pt-4">
          <h3 id="inbox-effects-heading" className="text-body font-semibold text-ink">
            {detail.effectsTitle ?? 'If you approve'}
          </h3>
          <FactList
            className="mt-1"
            items={detail.effects.map((ef) => ({
              label: ef.label,
              value: ef.before ? `${ef.before} → ${ef.after}` : ef.after,
            }))}
          />
        </section>
      ) : null}

      {/* Grouped records (e.g. security occurrences, grouped budget alerts, pending access reviews) */}
      {detail.records.length > 0 ? (
        <section aria-labelledby="inbox-records-heading" className="border-t border-line pt-4">
          <h3 id="inbox-records-heading" className="text-body font-semibold text-ink">
            Recent activity ({detail.records.length})
          </h3>
          <ul className="mt-2 divide-y divide-line">
            {detail.records.map((rec, idx) => (
              <li
                key={`${rec.at}-${rec.who}-${idx}`}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2 text-small"
              >
                <div className="min-w-0">
                  <span className="font-medium text-ink">{rec.who}</span>
                  <span className="mx-1.5 text-muted">·</span>
                  <span className="text-mid">{rec.what}</span>
                </div>
                <div className="flex shrink-0 items-baseline gap-2 text-muted">
                  <span>{rec.where}</span>
                  <span className="font-mono-tabular">{formatRecordTimestamp(rec.at)}</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Missing-action explanation (e.g. Segregation of Duties / approval ceiling) */}
      {item.note ? (
        <p
          role="note"
          className="rounded-lg border border-line bg-paper px-3.5 py-2.5 text-body text-mid"
        >
          {item.note}
        </p>
      ) : null}

      {/* Audit note input + action buttons */}
      <div className="space-y-3 pt-1">
        {canTakeAction ? (
          <div>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={busy}
              aria-label="Add a note for the audit log (optional)"
              placeholder="Add a note for the audit log (optional)"
              className="ledger-input"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2.5">
          {canApprove ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDirectApprove()}
                className="ledger-btn-primary"
              >
                {busy ? 'Approving…' : approveButtonLabel}
              </button>
              {canApproveAnother ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setCustomAmount(item.amountUsd !== null ? String(item.amountUsd) : '');
                    setCustomNote(note);
                    setCustomError(null);
                    setCustomOpen(true);
                  }}
                  className="ledger-btn-secondary"
                >
                  Approve another amount
                </button>
              ) : null}
              {canDecline ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setDeclineReason(note);
                    setDeclineError(null);
                    setDeclineOpen(true);
                  }}
                  className="ledger-btn-secondary"
                >
                  Decline
                </button>
              ) : null}
              {openRoute ? (
                <Link to={openRoute} className={`${linkClass} ml-1 text-body`}>
                  {item.openLabel}
                </Link>
              ) : null}
            </>
          ) : canAcknowledge ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCloseItem('acknowledge')}
                className="ledger-btn-primary"
              >
                {busy ? 'Saving…' : 'Acknowledge'}
              </button>
              {openRoute ? (
                <Link to={openRoute} className="ledger-btn-secondary">
                  {item.openLabel}
                </Link>
              ) : null}
            </>
          ) : canResolve ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCloseItem('resolve')}
                className="ledger-btn-primary"
              >
                {busy ? 'Saving…' : 'Resolve'}
              </button>
              {openRoute ? (
                <Link to={openRoute} className="ledger-btn-secondary">
                  {item.openLabel}
                </Link>
              ) : null}
            </>
          ) : openRoute ? (
            <Link to={openRoute} className="ledger-btn-primary">
              {item.openLabel}
            </Link>
          ) : null}
        </div>
      </div>

      {/* Approve another amount dialog */}
      {customOpen ? (
        <Dialog
          title="Approve another amount"
          busy={busy}
          onClose={() => setCustomOpen(false)}
          testId="inbox-custom-approve-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => setCustomOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCustomApproveSubmit()}
                className="ledger-btn-primary"
              >
                {busy ? 'Saving…' : 'Approve amount'}
              </button>
            </>
          }
        >
          <div className="space-y-4 pt-1">
            <p className="text-body text-mid">
              {item.scopeName ?? 'This scope'} asked for{' '}
              <strong className="font-mono-tabular font-semibold text-ink">
                {item.amountUsd !== null ? fmtMoney(item.amountUsd) : 'more budget'}
              </strong>
              . Enter the amount you want to grant instead.
            </p>
            <div>
              <label htmlFor="inbox-custom-amount" className="ledger-label">
                Amount in US dollars
              </label>
              <input
                id="inbox-custom-amount"
                type="number"
                min="1"
                step="1"
                value={customAmount}
                onChange={(e) => setCustomAmount(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              {detail.maxApproveUsd !== null ? (
                <p className="ledger-hint">
                  Your approval ceiling is {fmtMoney(detail.maxApproveUsd)}.
                </p>
              ) : null}
            </div>
            <div>
              <label htmlFor="inbox-custom-note" className="ledger-label">
                Note for the audit log (optional)
              </label>
              <input
                id="inbox-custom-note"
                type="text"
                value={customNote}
                onChange={(e) => setCustomNote(e.target.value)}
                placeholder="Reason for adjusting the amount"
                className="ledger-input"
              />
            </div>
            {customError ? (
              <p role="alert" className="text-small text-status-blocked">
                {customError}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      {/* Decline request dialog */}
      {declineOpen ? (
        <Dialog
          title="Decline budget request"
          busy={busy}
          onClose={() => setDeclineOpen(false)}
          testId="inbox-decline-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => setDeclineOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDeclineSubmit()}
                className="ledger-btn-danger"
              >
                {busy ? 'Declining…' : 'Decline request'}
              </button>
            </>
          }
        >
          <div className="space-y-3 pt-1">
            <p className="text-body text-mid">
              Add a short reason. The person who asked will read this note.
            </p>
            <div>
              <label htmlFor="inbox-decline-reason" className="ledger-label">
                Reason for declining
              </label>
              <textarea
                id="inbox-decline-reason"
                value={declineReason}
                onChange={(e) => setDeclineReason(e.target.value)}
                placeholder="For example: Please switch to Gemini 4 Hydrogen until the cycle resets."
                className="ledger-input"
              />
            </div>
            {declineError ? (
              <p role="alert" className="text-small text-status-blocked">
                {declineError}
              </p>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </article>
  );
}
