import { useContext, useState } from 'react';
import { ArrowUpRight, Check, ShieldCheck, Undo2, X } from 'lucide-react';
import type { InboxItemDetail, UserRole } from '@agy/shared';
import { ApiError, updateFinOpsAnomalyStatus } from '../../api/client';
import { closeInboxItem, type RequestInboxItem } from '../../api/inbox';
import { decideTopUpRequest, withdrawTopUpRequest } from '../../api/topups';
import { Link } from '../../router';
import { parseRoute, type RouteInput } from '../../routes';
import { SessionContext } from '../../session';
import { useToast } from '../ToastProvider';
import { Callout } from '../ui/Callout';
import { linkClass } from '../ui/Page';
import { formatMoney } from '../viz';
import {
  AnotherAmountDialog,
  DeclineDialog,
  MAX_MONTHLY_CEILING_USD,
  getMonthlyCeilingBreakdown,
  hasMonthlyCeilingInfo,
  parseOptionalMonthlyCeiling,
  type RequestInboxItemDetailWithCeiling,
} from './DecisionDialogs';

function resolveOpenDestination(detail: InboxItemDetail): { route: RouteInput; label: string } {
  const { item } = detail;
  const rawLabel = item.openLabel;
  let openPath = item.openPath;

  if (item.scopeType === 'user' && openPath.startsWith('/people')) {
    const [, search = ''] = openPath.split('?');
    openPath = `/budgets/users${search ? `?${search}` : ''}`;
  }

  const label =
    rawLabel === 'Open person' || (rawLabel === 'Open people' && openPath.startsWith('/budgets/users'))
      ? 'Open in User caps'
      : rawLabel;

  const [pathname = '/home', search = ''] = openPath.split('?');
  const route = parseRoute(pathname, search ? `?${search}` : '') ?? { page: 'home' };
  return { route, label };
}

const FAILED = {
  approve: 'Approval failed',
  amount: 'Unable to approve custom amount',
  decline: 'Unable to decline request',
  withdraw: 'Unable to withdraw request',
  acknowledge: 'Unable to acknowledge item',
  resolve: 'Unable to resolve item',
  dismiss: 'Unable to dismiss spend anomaly',
};

/** Top decision bar for the selected Inbox item: approve, adjust, decline, withdraw, or close without scrolling. */
export function ItemActions({
  detail,
  newMonthlyCeilingInput,
  onNewMonthlyCeilingChange,
  onCompleted,
}: {
  detail: RequestInboxItemDetailWithCeiling;
  newMonthlyCeilingInput?: string;
  onNewMonthlyCeilingChange?: (value: string) => void;
  onCompleted: (opts: { reloadTree?: boolean }) => void;
}) {
  const { pushToast } = useToast();
  const { item } = detail;
  const [note, setNote] = useState('');
  const [localCeiling, setLocalCeiling] = useState('');
  const [ceilingError, setCeilingError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<'amount' | 'decline' | null>(null);

  const ceilingValue = newMonthlyCeilingInput ?? localCeiling;
  const setCeilingValue = (value: string) => {
    setCeilingError(null);
    if (onNewMonthlyCeilingChange) {
      onNewMonthlyCeilingChange(value);
    } else {
      setLocalCeiling(value);
    }
  };
  const ceilingInfo = hasMonthlyCeilingInfo(detail) ? getMonthlyCeilingBreakdown(detail) : null;

  const isRequest = item.kind === 'request';
  const targetPeriod = detail.targetPeriod ?? item.targetPeriod ?? (item.scopeType === 'user' ? 'daily' : 'monthly');
  const isDailyRequest = isRequest && targetPeriod === 'daily';
  const session = useContext(SessionContext);
  const actorRole: UserRole | null = session?.role ?? null;
  const targetUserRole: UserRole | null =
    detail.targetUserRole ?? (item as RequestInboxItem).targetUserRole ?? null;
  const blockedByHigherRole =
    isRequest &&
    item.scopeType === 'user' &&
    targetUserRole !== null &&
    ((actorRole === 'bu_admin' && targetUserRole === 'org_admin') ||
      (actorRole === 'team_manager' &&
        (targetUserRole === 'org_admin' || targetUserRole === 'bu_admin')));
  const canApprove = isRequest && !blockedByHigherRole && item.actions.includes('approve');
  const canDecline = isRequest && !blockedByHigherRole && item.actions.includes('decline');
  const canWithdraw = isRequest && Boolean(detail.canWithdraw ?? item.canWithdraw);
  const selfAdminOverride = isRequest && Boolean(detail.selfAdminOverride ?? item.selfAdminOverride);
  const close = item.actions.includes('acknowledge')
    ? 'acknowledge'
    : item.actions.includes('resolve')
      ? 'resolve'
      : null;
  const canDismissFalsePositive = item.kind === 'spend' && close === 'resolve';
  const canAct = canApprove || close !== null;

  const { route: openRoute, label: openLabel } = resolveOpenDestination(detail);
  const name = item.scopeName ?? 'this request';
  const amountTag =
    item.amountUsd === null
      ? null
      : isDailyRequest
        ? `+${formatMoney(item.amountUsd)}/day`
        : `+${formatMoney(item.amountUsd)}`;

  async function run(
    kind: keyof typeof FAILED,
    work: () => Promise<{ title: string; description?: string; info?: boolean }>,
    reloadTree = false,
  ) {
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
      } else if (err instanceof ApiError && err.code === 'APPROVAL_LIMIT_EXCEEDED') {
        const msg = err.message.trim();
        pushToast({
          variant: 'error',
          title: FAILED[kind],
          description:
            msg && !msg.includes('APPROVAL_LIMIT_EXCEEDED') && /admin/i.test(msg)
              ? msg
              : 'This amount is above your approval limit. Ask a business unit or organization admin instead.',
        });
      } else {
        pushToast({
          variant: 'error',
          title: FAILED[kind],
          description: err instanceof Error ? err.message : 'Please try again.',
        });
      }
    } finally {
      setBusy(false);
    }
  }

  const requestId = item.id.replace(/^request:/, '');

  const approve = (
    approvedUsd?: number,
    decisionNote = note,
    overrideCeiling?: { provided: true; value?: number | null },
  ) => {
    let nextMonthlyCeilingUsd: number | undefined;
    if (overrideCeiling?.provided) {
      nextMonthlyCeilingUsd =
        typeof overrideCeiling.value === 'number' ? overrideCeiling.value : undefined;
    } else if (ceilingInfo) {
      const checked = parseOptionalMonthlyCeiling(ceilingValue, ceilingInfo.baseCeilingUsd);
      if (checked.error) {
        setCeilingError(checked.error);
        return;
      }
      nextMonthlyCeilingUsd = checked.value;
    }
    setCeilingError(null);

    return run(
      approvedUsd === undefined ? 'approve' : 'amount',
      async () => {
        const result = await decideTopUpRequest(requestId, {
          decision: 'approved',
          approvedUsd,
          ...(nextMonthlyCeilingUsd !== undefined
            ? { newMonthlyCeilingUsd: nextMonthlyCeilingUsd }
            : {}),
          decisionNote: decisionNote.trim() || undefined,
        });
        const usd = approvedUsd ?? item.amountUsd;
        const formatted =
          usd === null ? 'the request' : isDailyRequest ? `+${formatMoney(usd)}/day` : `+${formatMoney(usd)}`;
        const raisedTo = result.monthlyCeilingChange?.newMonthlyUsdLimit ?? nextMonthlyCeilingUsd;
        const baseDescription = selfAdminOverride
          ? 'Recorded in the audit log as an org admin self-approval.'
          : 'The updated limit is now active.';
        return {
          title: `Approved ${formatted} for ${name}`,
          description:
            raisedTo !== undefined
              ? `${baseDescription} Monthly ceiling raised to ${formatMoney(raisedTo)}.`
              : baseDescription,
        };
      },
      true,
    );
  };

  const decline = (reason: string) =>
    run('decline', async () => {
      await decideTopUpRequest(requestId, { decision: 'rejected', decisionNote: reason });
      return { title: `Declined the request for ${name}` };
    });

  const withdraw = () =>
    run('withdraw', async () => {
      await withdrawTopUpRequest(requestId, note.trim() || undefined);
      return {
        title: `Withdrew request for ${name}`,
        description: 'The pending request was removed from the queue.',
      };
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

  const openLink = (
    <Link
      to={openRoute}
      data-testid="inbox-open-link"
      className={
        canAct || canWithdraw
          ? `${linkClass} inline-flex items-center gap-1 px-1 text-small sm:ml-auto`
          : 'ledger-btn-primary'
      }
    >
      {openLabel}
      {canAct || canWithdraw ? <ArrowUpRight className="size-3.5" aria-hidden="true" /> : null}
    </Link>
  );

  // Own pending request where this role cannot self-approve: show clear explanation + Withdraw right at the top.
  if (canWithdraw && !canAct) {
    return (
      <section data-testid="inbox-decision-bar" aria-label="Request actions" className="space-y-2.5">
        <Callout
          tone="info"
          title="Waiting for approval"
          testId="inbox-own-request-callout"
          action={
            <button
              type="button"
              data-testid="inbox-withdraw-request"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void withdraw()}
              className="ledger-btn-secondary ledger-btn-sm shrink-0"
            >
              <Undo2 className="size-3.5" aria-hidden="true" />
              Withdraw request
            </button>
          }
        >
          <p className="text-small text-mid">
            {item.note ?? 'An administrator needs to approve this request before the higher limit applies.'}
          </p>
        </Callout>
        <div className="flex items-center justify-end">{openLink}</div>
      </section>
    );
  }

  // Non-actionable item that cannot be withdrawn (e.g. needs higher admin or read-only viewer).
  if (!canAct) {
    const noteText =
      item.note ??
      (blockedByHigherRole
        ? 'An administrator with a higher role must review requests for this account.'
        : null);
    return (
      <section data-testid="inbox-decision-bar" aria-label="Item actions" className="space-y-2.5">
        {noteText ? (
          <Callout tone="info" testId="inbox-readonly-note">
            <p className="text-small text-mid">{noteText}</p>
          </Callout>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">{openLink}</div>
      </section>
    );
  }

  return (
    <section
      data-testid="inbox-decision-bar"
      aria-label="Decision actions"
      className="space-y-2.5 rounded-xl border border-line bg-paper/75 p-3.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        {canApprove ? (
          <>
            <button
              type="button"
              data-testid="inbox-approve-btn"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void approve()}
              className="ledger-btn-primary"
            >
              {busy ? null : selfAdminOverride ? (
                <ShieldCheck className="size-3.5" aria-hidden="true" />
              ) : (
                <Check className="size-3.5" aria-hidden="true" />
              )}
              {selfAdminOverride
                ? amountTag
                  ? `Approve as org admin (${amountTag})`
                  : 'Approve as org admin'
                : amountTag
                  ? `Approve ${amountTag}`
                  : 'Approve'}
            </button>
            <button
              type="button"
              data-testid="inbox-custom-amount-btn"
              disabled={busy}
              onClick={() => setOpen('amount')}
              className="ledger-btn-secondary"
            >
              Custom amount
            </button>
            {canDecline ? (
              <button
                type="button"
                data-testid="inbox-decline-btn"
                disabled={busy}
                onClick={() => setOpen('decline')}
                className="ledger-btn-secondary"
              >
                <X className="size-3.5" aria-hidden="true" />
                Decline
              </button>
            ) : null}
            {canWithdraw ? (
              <button
                type="button"
                data-testid="inbox-withdraw-request"
                disabled={busy}
                aria-busy={busy}
                onClick={() => void withdraw()}
                className="ledger-btn-secondary"
              >
                <Undo2 className="size-3.5" aria-hidden="true" />
                Withdraw
              </button>
            ) : null}
          </>
        ) : close ? (
          <>
            <button
              type="button"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void closeItem(close)}
              className="ledger-btn-primary"
            >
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
        {openLink}
      </div>

      {selfAdminOverride ? (
        <p data-testid="inbox-self-admin-helper" className="text-caption text-muted">
          Recorded in the audit log as an org admin self-approval.
        </p>
      ) : null}

      {canApprove && ceilingInfo ? (
        <div
          data-testid="inbox-monthly-ceiling-field"
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-line bg-card px-3 py-2"
        >
          <label htmlFor="inbox-new-monthly-ceiling" className="text-small font-medium text-ink">
            New monthly ceiling in USD (optional)
          </label>
          <input
            id="inbox-new-monthly-ceiling"
            data-testid="inbox-monthly-ceiling-input"
            type="number"
            min={String(ceilingInfo.baseCeilingUsd)}
            max={String(MAX_MONTHLY_CEILING_USD)}
            step="1"
            disabled={busy}
            value={ceilingValue}
            onChange={(e) => setCeilingValue(e.target.value)}
            placeholder={String(ceilingInfo.baseCeilingUsd)}
            className="ledger-input h-8 w-36 font-mono-tabular text-small"
          />
          <span className="text-caption text-muted">
            {ceilingInfo.activeTopupUsd > 0
              ? `Current base ceiling is ${formatMoney(ceilingInfo.baseCeilingUsd)} (plus ${formatMoney(ceilingInfo.activeTopupUsd)} in active extras). Leave blank to keep it.`
              : `Leave blank to keep ${formatMoney(ceilingInfo.baseCeilingUsd)}.`}
          </span>
          {ceilingError ? (
            <p role="alert" data-testid="inbox-monthly-ceiling-error" className="w-full text-caption text-bad">
              {ceilingError}
            </p>
          ) : null}
        </div>
      ) : null}

      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        disabled={busy}
        aria-label="Note for the audit log (optional)"
        placeholder="Add an optional note for the audit log…"
        className="ledger-input h-9 bg-card text-small"
      />

      {open === 'amount' ? (
        <AnotherAmountDialog
          name={name}
          askedUsd={item.amountUsd}
          maxUsd={detail.maxApproveUsd}
          targetPeriod={targetPeriod}
          monthlyCeilingUsd={ceilingInfo ? ceilingInfo.effectiveCeilingUsd : null}
          baseMonthlyCeilingUsd={ceilingInfo ? ceilingInfo.baseCeilingUsd : null}
          activeMonthlyTopupUsd={ceilingInfo ? ceilingInfo.activeTopupUsd : 0}
          monthlySpentUsd={ceilingInfo ? ceilingInfo.spentUsd : null}
          initialNewMonthlyCeiling={ceilingValue}
          note={note}
          busy={busy}
          onClose={() => setOpen(null)}
          onSubmit={(usd, text, nextCeiling) =>
            void approve(usd, text, { provided: true, value: nextCeiling })
          }
        />
      ) : null}
      {open === 'decline' ? (
        <DeclineDialog
          note={note}
          busy={busy}
          onClose={() => setOpen(null)}
          onSubmit={(reason) => void decline(reason)}
        />
      ) : null}
    </section>
  );
}
