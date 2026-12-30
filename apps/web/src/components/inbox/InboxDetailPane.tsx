import { useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { BarList } from '../ui/Bars';
import { Callout } from '../ui/Callout';
import { FactList, LoadError, Skeleton } from '../ui/Page';
import { formatMoney } from '../viz';
import {
  computeMonthlyCeilingProjection,
  getMonthlyCeilingBreakdown,
  hasMonthlyCeilingInfo,
  parseOptionalMonthlyCeiling,
  resolveModelAccessAfterApproval,
  type RequestInboxItemDetailWithCeiling,
} from './DecisionDialogs';
import { ItemActions } from './ItemActions';
import { ItemPicture, factsLeftToTell, isDailyBudgetDetail } from './ItemPicture';
import { ItemMark } from './kinds';

function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-mt-1 inline-flex min-h-10 items-center gap-1.5 self-start text-body font-medium text-plot hover:underline lg:hidden"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      Back to list
    </button>
  );
}

const Heading = ({ children }: { children: React.ReactNode }) => (
  <h3 className="text-small font-semibold text-ink">{children}</h3>
);

/** One item: header, immediate top decision bar, visual budget picture, and supporting facts. */
export function InboxDetailPane({
  detail,
  loading,
  error,
  onRetry,
  onBackMobile,
  onCompleted,
}: {
  detail: RequestInboxItemDetailWithCeiling | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onBackMobile?: () => void;
  onCompleted: (opts: { reloadTree?: boolean }) => void;
}) {
  const [ceilingDraft, setCeilingDraft] = useState<{ itemId: string; value: string }>({
    itemId: '',
    value: '',
  });
  if (!detail) {
    return (
      <div className="flex flex-col gap-4">
        {onBackMobile ? <BackButton onClick={onBackMobile} /> : null}
        {error ? (
          <LoadError what="This item" detail={error} onRetry={onRetry} />
        ) : loading ? (
          <>
            <div className="flex items-center gap-3">
              <Skeleton className="size-[34px] shrink-0" />
              <Skeleton className="h-10 w-3/4" />
            </div>
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-52 w-full" />
            <Skeleton className="h-24 w-full" />
          </>
        ) : null}
      </div>
    );
  }

  const { item, picture } = detail;
  const isRequest = item.kind === 'request';
  const isDaily = isDailyBudgetDetail(detail);
  const ceilingInput = ceilingDraft.itemId === item.id ? ceilingDraft.value : '';
  const setCeilingInput = (value: string) => setCeilingDraft({ itemId: item.id, value });
  const ceilingInfo = hasMonthlyCeilingInfo(detail) ? getMonthlyCeilingBreakdown(detail) : null;
  const monthlyProjection = ceilingInfo
    ? computeMonthlyCeilingProjection({
        ceilingUsd: ceilingInfo.baseCeilingUsd,
        activeTopupUsd: ceilingInfo.activeTopupUsd,
        spentUsd: ceilingInfo.spentUsd,
        grantUsd: item.amountUsd ?? 0,
        serverRemainingAfterUsd: detail.monthlyRemainingAfterApprovalUsd,
        serverBlockedNow: detail.blockedByMonthlyCeiling,
        newMonthlyCeilingUsd:
          parseOptionalMonthlyCeiling(ceilingInput, ceilingInfo.baseCeilingUsd).value ?? null,
        usingRequestedGrant: true,
      })
    : null;
  // The gauge and the bar below it already show parent room, so only the other effects are written out.
  const parentName = picture?.type === 'budget' ? picture.parent?.name : undefined;
  const baseEffects = detail.effects.filter(
    (ef) =>
      !(monthlyProjection && ef.label === 'Monthly ceiling') &&
      !(
        parentName &&
        (ef.label === `Remaining ${parentName} budget` ||
          ef.label === `Room left in the ${parentName} budget`)
      ),
  );
  const effects = (() => {
    if (!monthlyProjection) return baseEffects;
    const accessIdx = baseEffects.findIndex((ef) => ef.label === 'Model access after approval');
    const serverAccess = accessIdx >= 0 ? baseEffects[accessIdx].after : null;
    const resolvedAccess = resolveModelAccessAfterApproval(serverAccess, monthlyProjection, picture);
    if (!resolvedAccess) return baseEffects;
    if (accessIdx >= 0) {
      if (resolvedAccess === serverAccess) return baseEffects;
      return baseEffects.map((ef, idx) =>
        idx === accessIdx ? { ...ef, before: null, after: resolvedAccess } : ef,
      );
    }
    return [...baseEffects, { label: 'Model access after approval', before: null, after: resolvedAccess }];
  })();
  // For daily-allowance user requests, keep "Requested by" and informational "Spent this month" alongside effects.
  const known = isRequest
    ? detail.facts.filter(
        (f) =>
          f.label === 'Requested by' ||
          f.label === 'Asked by' ||
          (isDaily && f.label === 'Spent this month'),
      )
    : factsLeftToTell(detail);
  const isSentence = (value: string) => value.length > 60 && value.endsWith('.');
  const facts = known.filter((f) => !isSentence(f.value));
  const breakdown = detail.breakdown.filter((b) => b.usd > 0).slice(0, 6);

  return (
    <article
      key={item.id}
      aria-labelledby="inbox-detail-headline"
      className="anim-fade flex min-h-full flex-1 flex-col gap-5 [--d:0ms]"
      data-testid="inbox-detail-pane"
    >
      {onBackMobile ? <BackButton onClick={onBackMobile} /> : null}

      <header className="flex items-start gap-3.5">
        <ItemMark item={item} size={34} />
        <div className="min-w-0">
          <h2 id="inbox-detail-headline" className="text-lead font-semibold text-balance text-secondary-ink">
            {detail.headline}
          </h2>
          <p className="mt-0.5 max-w-[66ch] text-small text-mid">
            {item.detail}
            {detail.quote ? `${item.detail.trim().endsWith('.') ? ' ' : '. '}“${detail.quote}”` : ''}
          </p>
        </div>
      </header>

      {/* Action-first decision bar pinned right under the title header before charts and details. */}
      <ItemActions
        key={item.id}
        detail={detail}
        newMonthlyCeilingInput={ceilingInput}
        onNewMonthlyCeilingChange={setCeilingInput}
        onCompleted={onCompleted}
      />

      {monthlyProjection ? (
        <Callout
          tone={
            monthlyProjection.blockedAfter
              ? 'bad'
              : monthlyProjection.raisedCeilingUsd !== null
                ? 'info'
                : monthlyProjection.blockedNow
                  ? 'warn'
                  : 'info'
          }
          title={
            monthlyProjection.blockedAfter
              ? 'Monthly ceiling will still block access'
              : monthlyProjection.raisedCeilingUsd !== null
                ? 'Monthly ceiling will be raised on approval'
                : monthlyProjection.blockedNow
                  ? 'Monthly ceiling reached'
                  : 'Monthly ceiling'
          }
          testId="inbox-monthly-ceiling-callout"
        >
          <p className="font-mono-tabular font-medium text-ink">
            This month: {formatMoney(monthlyProjection.spentUsd)} of{' '}
            {formatMoney(monthlyProjection.ceilingUsd)}
          </p>
          <p className="font-mono-tabular text-mid">
            Can spend at most {formatMoney(monthlyProjection.remainingAfterUsd)} more this month
          </p>
          {monthlyProjection.activeTopupUsd > 0 ? (
            <p className="text-caption text-mid">
              Current base ceiling is {formatMoney(monthlyProjection.baseCeilingUsd)} (plus{' '}
              {formatMoney(monthlyProjection.activeTopupUsd)} in active extras).
            </p>
          ) : null}
          {monthlyProjection.raisedCeilingUsd !== null ? (
            <p className="text-caption text-mid">
              With the new {formatMoney(monthlyProjection.raisedCeilingUsd)}{' '}
              {monthlyProjection.activeTopupUsd > 0 ? 'base ceiling' : 'ceiling'}, the effective
              limit this month becomes {formatMoney(monthlyProjection.effectiveAfterUsd)}.
            </p>
          ) : isDaily && monthlyProjection.grantUsd > 0 ? (
            <p className="text-caption text-mid">
              Approving adds {formatMoney(monthlyProjection.grantUsd)} to the monthly ceiling once,
              not per day.
            </p>
          ) : null}
        </Callout>
      ) : null}

      <ItemPicture detail={detail} />

      {known
        .filter((f) => isSentence(f.value))
        .map((f) => (
          <p key={f.label} className="text-small text-pretty text-mid">
            {f.value}
          </p>
        ))}

      {effects.length > 0 || facts.length > 0 ? (
        <FactList
          className="border-t border-line"
          items={[
            ...facts,
            ...effects.map((ef) => ({
              label: ef.label,
              value: ef.before && ef.before !== ef.after ? `${ef.before} → ${ef.after}` : ef.after,
            })),
          ]}
        />
      ) : null}

      {breakdown.length > 0 ? (
        <section className="space-y-3.5">
          <Heading>{detail.breakdownTitle ?? 'Spend breakdown (this month)'}</Heading>
          <BarList
            label={detail.breakdownTitle ?? 'Spend breakdown (this month)'}
            items={breakdown.map((b, i) => ({
              id: `${i}`,
              label: b.label,
              value: b.usd,
              display: formatMoney(b.usd),
            }))}
          />
        </section>
      ) : null}

      {detail.records.length > 0 ? (
        <section>
          <Heading>Recent events ({detail.records.length})</Heading>
          <ul className="mt-1.5 max-h-72 divide-y divide-line overflow-y-auto">
            {detail.records.map((rec, i) => (
              <li
                key={`${rec.at}-${i}`}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2 text-small"
              >
                <span className="min-w-0 text-mid">
                  <b className="font-medium text-ink">{rec.who}</b> {rec.what}
                </span>
                <span className="flex shrink-0 items-baseline gap-2.5 text-caption text-muted">
                  <span>{rec.where}</span>
                  <span className="font-mono-tabular">{shortTime(rec.at)}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}
