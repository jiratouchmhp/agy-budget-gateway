import { useState } from 'react';
import type { InboxPicture, TopUpTargetPeriod } from '@agy/shared';
import type { RequestInboxItemDetail } from '../../api/inbox';
import { Dialog } from '../ui/Dialog';
import { formatMoney } from '../viz';

const MOST_USD = 500_000;
export const MAX_MONTHLY_CEILING_USD = MOST_USD;

export type RequestInboxItemDetailWithCeiling = RequestInboxItemDetail & {
  baseMonthlyCeilingUsd?: number;
  activeMonthlyTopupUsd?: number;
};

export interface MonthlyCeilingBreakdown {
  baseCeilingUsd: number;
  activeTopupUsd: number;
  effectiveCeilingUsd: number;
  spentUsd: number;
}

export interface MonthlyCeilingProjection {
  /** Effective monthly limit before this approval (base ceiling plus active extras). */
  ceilingUsd: number;
  /** Base monthly ceiling before temporary extras. */
  baseCeilingUsd: number;
  /** Active temporary monthly extras already applied. */
  activeTopupUsd: number;
  spentUsd: number;
  grantUsd: number;
  effectiveAfterUsd: number;
  remainingAfterUsd: number;
  blockedNow: boolean;
  blockedAfter: boolean;
  raisedCeilingUsd: number | null;
}

export function hasMonthlyCeilingInfo(
  detail: RequestInboxItemDetailWithCeiling,
): detail is RequestInboxItemDetailWithCeiling & { monthlyCeilingUsd: number; monthlySpentUsd: number } {
  return (
    detail.item.kind === 'request' &&
    detail.item.scopeType === 'user' &&
    typeof detail.monthlyCeilingUsd === 'number' &&
    Number.isFinite(detail.monthlyCeilingUsd) &&
    typeof detail.monthlySpentUsd === 'number' &&
    Number.isFinite(detail.monthlySpentUsd)
  );
}

export function getMonthlyCeilingBreakdown(
  detail: RequestInboxItemDetailWithCeiling & { monthlyCeilingUsd: number; monthlySpentUsd: number },
): MonthlyCeilingBreakdown {
  const baseCeilingUsd =
    typeof detail.baseMonthlyCeilingUsd === 'number' &&
    Number.isFinite(detail.baseMonthlyCeilingUsd)
      ? detail.baseMonthlyCeilingUsd
      : detail.monthlyCeilingUsd;
  const activeTopupUsd =
    typeof detail.activeMonthlyTopupUsd === 'number' &&
    Number.isFinite(detail.activeMonthlyTopupUsd)
      ? Math.max(0, detail.activeMonthlyTopupUsd)
      : Math.max(0, Number((detail.monthlyCeilingUsd - baseCeilingUsd).toFixed(2)));
  return {
    baseCeilingUsd,
    activeTopupUsd,
    effectiveCeilingUsd: Number((baseCeilingUsd + activeTopupUsd).toFixed(2)),
    spentUsd: detail.monthlySpentUsd,
  };
}

export function parseOptionalMonthlyCeiling(
  raw: string,
  currentCeilingUsd: number,
): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { error: 'Enter a valid dollar amount.' };
  }
  if (parsed < currentCeilingUsd) {
    return {
      error: `Enter at least ${formatMoney(currentCeilingUsd)}. Use User caps to lower a ceiling.`,
    };
  }
  if (parsed > MOST_USD) {
    return { error: `The monthly ceiling cannot be more than ${formatMoney(MOST_USD)}.` };
  }
  const rounded = Number(parsed.toFixed(4));
  return rounded > currentCeilingUsd ? { value: rounded } : {};
}

export function computeMonthlyCeilingProjection(params: {
  ceilingUsd: number;
  activeTopupUsd?: number;
  spentUsd: number;
  grantUsd: number;
  serverRemainingAfterUsd?: number;
  serverBlockedNow?: boolean;
  newMonthlyCeilingUsd?: number | null;
  usingRequestedGrant?: boolean;
}): MonthlyCeilingProjection {
  const {
    ceilingUsd,
    activeTopupUsd = 0,
    spentUsd,
    grantUsd,
    serverRemainingAfterUsd,
    serverBlockedNow,
    newMonthlyCeilingUsd,
    usingRequestedGrant = true,
  } = params;
  const baseCeilingUsd = ceilingUsd;
  const safeActiveTopupUsd =
    typeof activeTopupUsd === 'number' && Number.isFinite(activeTopupUsd)
      ? Math.max(0, activeTopupUsd)
      : 0;
  const effectiveBeforeUsd = Number((baseCeilingUsd + safeActiveTopupUsd).toFixed(4));
  const raisedCeilingUsd =
    typeof newMonthlyCeilingUsd === 'number' &&
    Number.isFinite(newMonthlyCeilingUsd) &&
    newMonthlyCeilingUsd > baseCeilingUsd
      ? newMonthlyCeilingUsd
      : null;
  const effectiveAfterUsd = Number(
    ((raisedCeilingUsd ?? baseCeilingUsd) + safeActiveTopupUsd + Math.max(0, grantUsd)).toFixed(4),
  );
  const useServerRemaining =
    raisedCeilingUsd === null &&
    usingRequestedGrant &&
    typeof serverRemainingAfterUsd === 'number' &&
    Number.isFinite(serverRemainingAfterUsd);
  const remainingAfterUsd = useServerRemaining
    ? Math.max(0, serverRemainingAfterUsd)
    : Number(Math.max(0, effectiveAfterUsd - spentUsd).toFixed(2));
  const blockedNow =
    typeof serverBlockedNow === 'boolean'
      ? serverBlockedNow
      : effectiveBeforeUsd >= 0 && spentUsd >= effectiveBeforeUsd;
  return {
    ceilingUsd: effectiveBeforeUsd,
    baseCeilingUsd,
    activeTopupUsd: safeActiveTopupUsd,
    spentUsd,
    grantUsd,
    effectiveAfterUsd,
    remainingAfterUsd,
    blockedNow,
    blockedAfter: remainingAfterUsd <= 0,
    raisedCeilingUsd,
  };
}

/** Keeps the "Model access after approval" text aligned with the user's monthly ceiling and any planned raise. */
export function resolveModelAccessAfterApproval(
  serverText: string | null,
  projection: MonthlyCeilingProjection,
  picture: InboxPicture | null,
): string | null {
  const isDailyStillBlocked =
    picture?.type === 'budget' &&
    picture.period === 'daily' &&
    picture.capAfterUsd !== null &&
    picture.capAfterUsd > 0 &&
    picture.spentUsd >= picture.capAfterUsd;
  const isParentBlocked =
    picture?.type === 'budget' &&
    picture.parent !== null &&
    picture.parent.capUsd > 0 &&
    picture.parent.spentUsd >= picture.parent.capUsd;

  if (projection.blockedAfter) {
    if (
      serverText &&
      projection.raisedCeilingUsd === null &&
      /paused|blocked/i.test(serverText) &&
      /monthly/i.test(serverText)
    ) {
      return serverText;
    }
    if (isParentBlocked || (serverText && /until .* budget is increased/i.test(serverText))) {
      return (
        serverText ??
        `Remains paused until ${picture?.type === 'budget' && picture.parent ? picture.parent.name : 'parent'} budget is increased`
      );
    }
    return `Remains paused at monthly ceiling (${formatMoney(projection.spentUsd)} of ${formatMoney(projection.effectiveAfterUsd)}). Raise the monthly ceiling to resume access.`;
  }

  if (
    projection.raisedCeilingUsd !== null &&
    serverText &&
    /paused at monthly ceiling/i.test(serverText)
  ) {
    if (isParentBlocked && picture?.type === 'budget' && picture.parent) {
      return `Remains paused until ${picture.parent.name} budget is increased`;
    }
    if (isDailyStillBlocked) {
      return 'Remains paused at limit - this amount does not cover current spend';
    }
    const cheaperPct = picture?.type === 'budget' ? picture.cheaperPct : 90;
    const utilPct =
      projection.effectiveAfterUsd > 0
        ? (100 * projection.spentUsd) / projection.effectiveAfterUsd
        : 0;
    return utilPct < cheaperPct
      ? `Requested model restored (monthly ceiling raised to ${formatMoney(projection.raisedCeilingUsd)})`
      : `Access resumed once saved (monthly ceiling raised to ${formatMoney(projection.raisedCeilingUsd)})`;
  }

  if (serverText) return serverText;
  if (projection.blockedNow) return 'Requested model restored';
  return null;
}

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
  monthlyCeilingUsd = null,
  baseMonthlyCeilingUsd = null,
  activeMonthlyTopupUsd = null,
  monthlySpentUsd = null,
  initialNewMonthlyCeiling = '',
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
  monthlyCeilingUsd?: number | null;
  baseMonthlyCeilingUsd?: number | null;
  activeMonthlyTopupUsd?: number | null;
  monthlySpentUsd?: number | null;
  initialNewMonthlyCeiling?: string;
  note: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (usd: number, note: string, newMonthlyCeilingUsd?: number | null) => void;
}) {
  const [amount, setAmount] = useState(askedUsd === null ? '' : String(askedUsd));
  const [ceiling, setCeiling] = useState(initialNewMonthlyCeiling);
  const [text, setText] = useState(note);
  const [problem, setProblem] = useState<string | null>(null);
  const isDaily = targetPeriod === 'daily';
  const suffix = isDaily ? '/day' : '';
  const resolvedBaseCeilingUsd =
    typeof baseMonthlyCeilingUsd === 'number' && Number.isFinite(baseMonthlyCeilingUsd)
      ? baseMonthlyCeilingUsd
      : typeof monthlyCeilingUsd === 'number' && Number.isFinite(monthlyCeilingUsd)
        ? monthlyCeilingUsd
        : null;
  const resolvedActiveTopupUsd =
    typeof activeMonthlyTopupUsd === 'number' && Number.isFinite(activeMonthlyTopupUsd)
      ? Math.max(0, activeMonthlyTopupUsd)
      : 0;
  const hasCeiling =
    resolvedBaseCeilingUsd !== null &&
    typeof monthlySpentUsd === 'number' &&
    Number.isFinite(monthlySpentUsd);
  const parsedAmount = Number(amount);
  const validGrant = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;
  const parsedCeiling =
    hasCeiling && resolvedBaseCeilingUsd !== null
      ? parseOptionalMonthlyCeiling(ceiling, resolvedBaseCeilingUsd)
      : {};
  const projection =
    hasCeiling && resolvedBaseCeilingUsd !== null && typeof monthlySpentUsd === 'number'
      ? computeMonthlyCeilingProjection({
          ceilingUsd: resolvedBaseCeilingUsd,
          activeTopupUsd: resolvedActiveTopupUsd,
          spentUsd: monthlySpentUsd,
          grantUsd: validGrant,
          newMonthlyCeilingUsd: parsedCeiling.value ?? null,
          usingRequestedGrant: false,
        })
      : null;

  function submit() {
    const usd = Number(amount);
    if (!Number.isFinite(usd) || usd <= 0) return setProblem('Enter an amount greater than zero.');
    if (usd > MOST_USD) return setProblem(`The amount cannot be more than ${formatMoney(MOST_USD)}.`);
    if (maxUsd !== null && usd > maxUsd) return setProblem(`You can approve up to ${formatMoney(maxUsd)}.`);
    let nextCeiling: number | undefined;
    if (hasCeiling && resolvedBaseCeilingUsd !== null) {
      const checked = parseOptionalMonthlyCeiling(ceiling, resolvedBaseCeilingUsd);
      if (checked.error) return setProblem(checked.error);
      nextCeiling = checked.value;
    }
    setProblem(null);
    onSubmit(usd, text, nextCeiling);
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
        {hasCeiling && projection && resolvedBaseCeilingUsd !== null ? (
          <div className="space-y-2 rounded-xl border border-line bg-paper p-3">
            <div className="text-small text-ink">
              <p className="font-mono-tabular font-medium">
                This month: {formatMoney(projection.spentUsd)} of {formatMoney(projection.ceilingUsd)}
              </p>
              <p className="font-mono-tabular text-mid">
                Can spend at most {formatMoney(projection.remainingAfterUsd)} more this month
              </p>
              {projection.activeTopupUsd > 0 ? (
                <p className="text-caption text-mid">
                  Current base ceiling is {formatMoney(projection.baseCeilingUsd)} (plus{' '}
                  {formatMoney(projection.activeTopupUsd)} in active extras).
                </p>
              ) : null}
            </div>
            <div>
              <label htmlFor="inbox-custom-monthly-ceiling" className="ledger-label">
                New monthly ceiling in USD (optional)
              </label>
              <input
                id="inbox-custom-monthly-ceiling"
                data-testid="inbox-custom-monthly-ceiling-input"
                type="number"
                min={String(resolvedBaseCeilingUsd)}
                max={String(MOST_USD)}
                step="1"
                value={ceiling}
                onChange={(e) => setCeiling(e.target.value)}
                placeholder={String(resolvedBaseCeilingUsd)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                {projection.activeTopupUsd > 0
                  ? `Leave blank to keep the ${formatMoney(projection.baseCeilingUsd)} base ceiling.`
                  : `Leave blank to keep ${formatMoney(resolvedBaseCeilingUsd)}.`}
              </p>
              {projection.raisedCeilingUsd !== null && projection.activeTopupUsd > 0 ? (
                <p className="ledger-hint">
                  With the new {formatMoney(projection.raisedCeilingUsd)} base ceiling, the effective
                  limit this month becomes {formatMoney(projection.effectiveAfterUsd)}.
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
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
