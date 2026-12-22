import { useMemo, useState } from 'react';
import type { PersonalRecentRequestItem, TopUpRequest, TopUpStatus } from '@agy/shared';
import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';
import { formatLatency, formatTokens, formatUsdSubtitle } from '../../utils/format';
import { StatusTag, type TagTone } from '../StatusTag';
import { EmptyNote, Section } from '../ui/Page';

export interface MyRecentActivityProps {
  recentRequests: PersonalRecentRequestItem[];
  recentTopups: TopUpRequest[];
  modelDisplayNames: ReadonlyMap<string, string>;
  isUsd: boolean;
  locale: PortalLocale;
  copy: PortalCopy;
  fmtMoney: (usd: number | null | undefined, decimals?: number) => string;
}

type RequestOutcomeKind = 'answered' | 'cheaper' | 'stopped_cap' | 'blocked_armor' | 'failed';

type ExtendedRequestItem = PersonalRecentRequestItem & {
  httpStatus?: number | null;
  errorCode?: string | null;
  modelArmorVerdict?: string | null;
};

function classifyRequestOutcome(req: ExtendedRequestItem): RequestOutcomeKind {
  const errCode = (req.errorCode ?? '').toUpperCase();
  const verdict = (req.modelArmorVerdict ?? '').toUpperCase();
  const action = String(req.budgetAction ?? '').toLowerCase();

  if (
    verdict === 'BLOCKED' ||
    req.httpStatus === 400 ||
    errCode.includes('MODEL_ARMOR') ||
    errCode.includes('PROMPT_BLOCKED') ||
    errCode.includes('CONTENT_BLOCKED')
  ) {
    return 'blocked_armor';
  }
  if (
    (typeof req.httpStatus === 'number' && req.httpStatus >= 500) ||
    action === 'failed' ||
    action === 'error' ||
    errCode.includes('FAILED') ||
    errCode.includes('UPSTREAM_ERROR')
  ) {
    return 'failed';
  }
  if (action === 'blocked' || req.httpStatus === 429) {
    return 'stopped_cap';
  }
  if (
    action === 'downgraded' ||
    (Boolean(req.servedModel) &&
      Boolean(req.requestedModel) &&
      req.servedModel !== req.requestedModel)
  ) {
    return 'cheaper';
  }
  return 'answered';
}

function formatModelName(id: string, displayNames: ReadonlyMap<string, string>): string {
  if (!id) return '—';
  const exact = displayNames.get(id) ?? displayNames.get(id.toLowerCase());
  if (exact) return exact;
  return id
    .replace(/^vertex_ai\//, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

function formatLocalizedDateTime(iso: string | null | undefined, locale: PortalLocale): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function topUpStatusMeta(status: TopUpStatus, tp: PortalCopy['portal']): { label: string; tone: TagTone } {
  switch (status) {
    case 'pending':
      return { label: tp.reqStatusPending, tone: 'alert' };
    case 'approved':
      return { label: tp.reqStatusApproved, tone: 'healthy' };
    case 'rejected':
      return { label: tp.reqStatusRejected, tone: 'blocked' };
    case 'expired':
      return { label: tp.reqStatusExpired, tone: 'neutral' };
  }
}

export function MyRecentActivity({
  recentRequests,
  recentTopups,
  modelDisplayNames,
  isUsd,
  locale,
  copy,
  fmtMoney,
}: MyRecentActivityProps) {
  const tp = copy.portal;
  const [showAllRequests, setShowAllRequests] = useState(false);

  const visibleRequests = useMemo(
    () => (showAllRequests ? recentRequests.slice(0, 20) : recentRequests.slice(0, 6)),
    [recentRequests, showAllRequests],
  );

  return (
    <div className="space-y-8">
      {/* Open & decided budget requests */}
      {recentTopups.length > 0 ? (
        <Section
          title={tp.budgetRequestsTitle}
          hint={tp.budgetRequestsSubtitle}
          testId="portal-topups-history"
        >
          <div className="divide-y divide-line border-y border-line">
            {recentTopups.slice(0, 6).map((req) => {
              const st = topUpStatusMeta(req.status, tp);
              const daysLabel =
                req.durationDays === 1 ? tp.reqDurationSingular : tp.reqDurationSuffix;
              return (
                <div
                  key={req.requestId}
                  className="flex flex-wrap items-start justify-between gap-3 py-3 text-body"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        title={formatUsdSubtitle(req.requestedUsd, 2) ?? undefined}
                        className="font-mono-tabular font-semibold text-ink"
                      >
                        +{fmtMoney(req.requestedUsd, 0)} · {req.durationDays} {daysLabel}
                      </span>
                      <StatusTag label={st.label} tone={st.tone} />
                      <span className="text-small text-muted">{req.scopeName}</span>
                    </div>
                    <p className="text-small text-mid">{req.justification}</p>
                    {req.decisionNote ? (
                      <p className="text-small text-muted">
                        {tp.reqNotePrefix} <span className="text-mid">{req.decisionNote}</span>
                      </p>
                    ) : null}
                  </div>
                  <div className="shrink-0 text-right font-mono-tabular text-caption text-muted">
                    <div>{formatLocalizedDateTime(req.createdAt, locale)}</div>
                    {req.expiresAt ? (
                      <div>
                        {copy.common.expires} {formatLocalizedDateTime(req.expiresAt, locale)}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </Section>
      ) : null}

      {/* Recent requests */}
      <Section
        title={tp.recentRequestsTitle}
        hint={tp.recentRequestsSubtitle}
        action={
          recentRequests.length > 6 ? (
            <button
              type="button"
              onClick={() => setShowAllRequests((v) => !v)}
              className="rounded text-small font-medium text-plot hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              {showAllRequests
                ? tp.showFewerRequests
                : `${tp.showMoreRequests} (${Math.min(20, recentRequests.length)})`}
            </button>
          ) : null
        }
        testId="portal-recent-requests"
      >
        {recentRequests.length === 0 ? (
          <EmptyNote title={tp.recentRequestsEmptyTitle} body={tp.recentRequestsEmptyBody} />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="w-full min-w-[680px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">
                    {tp.colTime}
                  </th>
                  <th scope="col" className="ledger-th">
                    {tp.colModel}
                  </th>
                  <th scope="col" className="ledger-th">
                    {tp.colResult}
                  </th>
                  <th scope="col" className="ledger-th text-right">
                    {tp.colTokens}
                  </th>
                  <th scope="col" className="ledger-th text-right">
                    {tp.colCost}
                  </th>
                  <th scope="col" className="ledger-th text-right">
                    {tp.colLatency}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visibleRequests.map((req, idx) => {
                  const outcome = classifyRequestOutcome(req as ExtendedRequestItem);
                  const requestedLabel = formatModelName(req.requestedModel, modelDisplayNames);
                  const servedLabel = formatModelName(
                    req.servedModel || req.requestedModel,
                    modelDisplayNames,
                  );

                  return (
                    <tr
                      key={req.traceId ? `${req.traceId}-${idx}` : `${req.timestamp}-${idx}`}
                      data-testid="portal-recent-request-row"
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono-tabular text-small text-mid">
                        {formatLocalizedDateTime(req.timestamp, locale)}
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="text-body text-ink">
                          {outcome === 'cheaper' && requestedLabel !== servedLabel ? (
                            <span>
                              <span className="text-muted line-through">{requestedLabel}</span>
                              {' → '}
                              <span className="font-medium text-ink">{servedLabel}</span>
                            </span>
                          ) : (
                            <span className="font-medium text-ink">{servedLabel}</span>
                          )}
                        </div>
                        {req.clientSurface ? (
                          <span className="block text-caption text-muted">{req.clientSurface}</span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        {outcome === 'answered' ? (
                          <span className="text-small text-mid">{tp.resultAnswered}</span>
                        ) : outcome === 'cheaper' ? (
                          <StatusTag label={tp.resultCheaperModel} tone="downgraded" />
                        ) : outcome === 'stopped_cap' ? (
                          <StatusTag label={tp.resultStoppedAtCap} tone="blocked" />
                        ) : outcome === 'blocked_armor' ? (
                          <StatusTag label={tp.resultBlockedArmor} tone="blocked" />
                        ) : (
                          <StatusTag label={tp.resultFailed} tone="blocked" />
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-small text-mid">
                        <span className="text-ink">{formatTokens(req.inputTokens)}</span>
                        {' / '}
                        <span className="text-ink">{formatTokens(req.outputTokens)}</span>
                        {' / '}
                        <span className={req.cachedInputTokens > 0 ? 'text-positive' : 'text-muted'}>
                          {formatTokens(req.cachedInputTokens)}
                        </span>
                      </td>
                      <td
                        title={formatUsdSubtitle(req.costUsd, 4) ?? undefined}
                        className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular font-medium text-ink"
                      >
                        {fmtMoney(req.costUsd, isUsd && req.costUsd > 0 && req.costUsd < 0.01 ? 4 : 2)}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-small text-mid">
                        {req.latencyMs > 0 ? formatLatency(req.latencyMs) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {/* Budget requests empty section only when zero requests so section anchor still exists */}
      {recentTopups.length === 0 ? (
        <Section
          title={tp.budgetRequestsTitle}
          hint={tp.budgetRequestsSubtitle}
          testId="portal-topups-history"
        >
          <p className="border-y border-line py-4 text-small text-muted">
            {tp.budgetRequestsEmptyBody}
          </p>
        </Section>
      ) : null}
    </div>
  );
}
