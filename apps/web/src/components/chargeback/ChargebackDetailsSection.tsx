import { useState } from 'react';
import type {
  ChargebackReportResponse,
  CommitmentType,
  DisplayCurrency,
  FinOpsDigestPayload,
} from '@agy/shared';
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import {
  sendFinOpsDigest,
  type EnrichedCommitmentPool,
  type EnrichedRateCardEntry,
  type ListCommitmentsResponse,
} from '../../api/client';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { formatModelRate, formatPercent, formatUsdSubtitle } from '../../utils/format';
import {
  formatHumanDate,
  formatSummaryMoney,
  formatTableMoney,
  formatUnitMoney,
  sanitizePlainText,
} from '../finops/finopsFormat';
import { useToast } from '../ToastProvider';
import { Section, linkClass } from '../ui/Page';

const COMMITMENT_TYPE_LABELS: Record<CommitmentType, string> = {
  gcp_cud: 'Committed use discount',
  provisioned_throughput_gsu: 'Provisioned throughput',
  enterprise_commit: 'Enterprise commit',
};

export function ChargebackDetailsSection({
  report,
  digest,
  commitmentsData,
  rateCards,
  canReadOrgFinopsAdmin,
  isOrgAdmin,
  canSendDigest,
  cbScopeType,
  cbScopeId,
  effectiveMonth,
  displayCurrency,
  exchangeRateToUsd,
  onOpenAddCommitment,
  onOpenDeleteCommitment,
  onOpenAddRateCard,
}: {
  report: ChargebackReportResponse;
  digest: FinOpsDigestPayload | null;
  commitmentsData: ListCommitmentsResponse | null;
  rateCards: EnrichedRateCardEntry[];
  canReadOrgFinopsAdmin: boolean;
  isOrgAdmin: boolean;
  canSendDigest: boolean;
  cbScopeType: 'org' | 'bu' | 'team';
  cbScopeId: string;
  effectiveMonth: string | null;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onOpenAddCommitment: () => void;
  onOpenDeleteCommitment: (pool: EnrichedCommitmentPool) => void;
  onOpenAddRateCard: () => void;
}) {
  const { access } = useSession();
  const { pushToast } = useToast();

  const [digestTarget, setDigestTarget] = useState<'all' | 'slack' | 'teams'>('all');
  const [sendingDigest, setSendingDigest] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);

  const fmtSummary = (usd: number) => formatSummaryMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtTable = (usd: number) => formatTableMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtUnit = (usd: number) => formatUnitMoney(usd, displayCurrency, exchangeRateToUsd);

  const webhookReady = Boolean(digest?.slackConfigured || digest?.teamsConfigured);
  const canOpenSettings = canOpenPage('settings', access);

  async function handleSendDigest() {
    setSendingDigest(true);
    try {
      const res = await sendFinOpsDigest({
        target: digestTarget,
        scopeType: cbScopeType,
        scopeId: cbScopeId,
        range: 'mtd',
        month: effectiveMonth ?? undefined,
      });
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Monthly summary sent' : 'Summary partially delivered',
        description: res.deliveries.map((d) => `${d.channel}: ${d.message}`).join(' · '),
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Summary could not be sent',
        description: err instanceof Error ? err.message : 'Check webhook settings and try again.',
      });
    } finally {
      setSendingDigest(false);
    }
  }

  return (
    <div className="space-y-8">
      {/* Commitments and Contracted Rate Cards (org_admin / bu_admin / finops_viewer) */}
      {canReadOrgFinopsAdmin ? (
        <div
          data-testid="commitments-rate-cards-section"
          className="grid grid-cols-1 gap-10 border-t border-line pt-6 lg:grid-cols-12"
        >
          {/* Commitments */}
          <Section
            title="Commitments"
            hint="Monthly committed spend pools tracked against usage this month."
            action={
              isOrgAdmin ? (
                <button
                  type="button"
                  data-testid="btn-add-commitment"
                  onClick={onOpenAddCommitment}
                  className="ledger-btn-secondary"
                >
                  Add commitment
                </button>
              ) : undefined
            }
            className="lg:col-span-7"
          >
            {commitmentsData && commitmentsData.commitments.length > 0 ? (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-4 border-y border-line py-3 text-small">
                  <div>
                    <p className="text-muted">Committed / month</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                      {fmtSummary(commitmentsData.summary.totalMonthlyCommitmentUsd)}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted">Utilised</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-plot">
                      {formatPercent(commitmentsData.summary.overallUtilizationPct)}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted">Estimated discount</p>
                    <p className="mt-0.5 font-mono-tabular text-body font-semibold text-positive">
                      {fmtSummary(commitmentsData.summary.totalEstimatedDiscountSavingsUsd)}
                    </p>
                  </div>
                </div>

                <ul className="divide-y divide-line">
                  {commitmentsData.commitments.map((pool) => (
                    <li
                      key={pool.commitmentId}
                      data-testid={`commitment-row-${pool.commitmentId}`}
                      className="space-y-2 py-3 first:pt-0"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-body font-semibold text-ink">{pool.name}</span>
                          <span className="ml-2 text-small text-muted">
                            {COMMITMENT_TYPE_LABELS[pool.commitmentType]}
                            {pool.discountPct > 0 ? ` · ${pool.discountPct}% off` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono-tabular text-body font-semibold text-ink">
                            {fmtSummary(pool.realizedSpendUsd)} /{' '}
                            {fmtSummary(pool.monthlyCommitmentUsd)}
                          </span>
                          {isOrgAdmin ? (
                            <button
                              type="button"
                              aria-label={`Remove commitment ${pool.name}`}
                              onClick={() => onOpenDeleteCommitment(pool)}
                              className="grid size-10 sm:size-8 place-items-center rounded-lg text-muted hover:bg-status-blocked-bg hover:text-status-blocked"
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-well">
                        <div
                          className="h-full rounded-full bg-blue-4"
                          style={{ width: `${Math.min(100, Math.max(0, pool.utilizationPct))}%` }}
                        />
                      </div>
                      <div className="flex flex-wrap justify-between gap-2 font-mono-tabular text-caption text-muted">
                        <span>{formatPercent(pool.utilizationPct)} used</span>
                        <span>
                          {pool.overageUsd > 0
                            ? `${fmtSummary(pool.overageUsd)} above commitment`
                            : `${fmtSummary(pool.idleWasteUsd)} remaining`}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="border-t border-line pt-4 text-body text-muted">
                No spend commitments added yet. Add committed use discounts or provisioned
                throughput pools to track utilisation.
              </p>
            )}
          </Section>

          {/* Contracted Rate Cards */}
          <Section
            title="Contracted rate cards"
            hint="Effective-dated discounts applied to FOCUS 1.2 effective costs."
            action={
              isOrgAdmin ? (
                <button
                  type="button"
                  data-testid="btn-add-rate-card"
                  onClick={onOpenAddRateCard}
                  className="ledger-btn-secondary"
                >
                  Add rate card
                </button>
              ) : undefined
            }
            className="lg:col-span-5"
          >
            {rateCards.length > 0 ? (
              <ul className="divide-y divide-line border-t border-line">
                {rateCards.slice(0, 8).map((rc) => (
                  <li
                    key={rc.pricingId}
                    data-testid={`rate-card-row-${rc.pricingId}`}
                    className="py-3 text-body"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-semibold text-ink">
                        {rc.displayName || rc.modelId}
                      </span>
                      <span className="font-mono-tabular text-small font-semibold text-positive">
                        {rc.contractedDiscountPct}% off · {rc.pricingCategory}
                      </span>
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-small text-muted">
                      Input {formatModelRate(rc.inputUsdPer1m)} · Output{' '}
                      {formatModelRate(rc.outputUsdPer1m)} · from {rc.effectiveFrom.slice(0, 10)}
                    </p>
                    {rc.note ? <p className="mt-0.5 text-small text-mid">{rc.note}</p> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="border-t border-line pt-4 text-body text-muted">
                Using standard list prices. Add a contracted rate card to reflect negotiated model
                discounts in exports.
              </p>
            )}
          </Section>
        </div>
      ) : null}

      {/* Monthly summary message */}
      <Section
        title="Monthly summary message"
        hint="Send a concise spend and savings briefing to your finance or engineering Slack or Teams channel."
        action={
          !webhookReady ? (
            canOpenSettings ? (
              <Link to={{ page: 'settings', view: 'notifications' }} className={linkClass}>
                Configure Slack or Teams
              </Link>
            ) : undefined
          ) : canSendDigest ? (
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Summary destination channel"
                value={digestTarget}
                onChange={(e) => setDigestTarget(e.target.value as 'all' | 'slack' | 'teams')}
                className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-body text-ink focus:border-plot focus:outline-none"
              >
                <option value="all">All configured channels</option>
                {digest?.slackConfigured ? <option value="slack">Slack only</option> : null}
                {digest?.teamsConfigured ? <option value="teams">Teams only</option> : null}
              </select>
              <button
                type="button"
                data-testid="btn-send-finops-digest"
                disabled={sendingDigest}
                onClick={() => void handleSendDigest()}
                className="ledger-btn-secondary"
              >
                {sendingDigest ? 'Sending…' : 'Send summary'}
              </button>
            </div>
          ) : undefined
        }
        className="border-t border-line pt-6"
        testId="finops-digest-section"
      >
        {digest ? (
          <div className="border-t border-line pt-4 text-body text-mid">
            <p className="font-semibold text-ink">
              {digest.scopeName} ·{' '}
              {report.billingPeriodStart && report.billingPeriodEnd
                ? `${formatHumanDate(report.billingPeriodStart, report.timezone)} to ${formatHumanDate(new Date(Date.parse(report.billingPeriodEnd) - 1).toISOString(), report.timezone)}`
                : digest.periodLabel}
            </p>
            <ul className="mt-2 space-y-1.5 tabular-nums">
              <li>
                Spend so far:{' '}
                <strong className="font-mono-tabular text-ink">
                  {fmtTable(digest.mtdSpendUsd)}
                </strong>
                {digest.effectiveBudgetUsd
                  ? ` of ${fmtSummary(digest.effectiveBudgetUsd)} (${digest.utilizationPct?.toFixed(0)}%)`
                  : ''}
                {digest.projectedEomUsd > 0
                  ? ` · Month-end forecast ${fmtSummary(digest.projectedEomUsd)}`
                  : ''}
              </li>
              <li>
                Savings kept:{' '}
                <strong className="font-mono-tabular text-positive">
                  {fmtSummary(digest.cacheSavingsUsd + digest.downgradeSavingsUsd)}
                </strong>{' '}
                (cache hits {fmtSummary(digest.cacheSavingsUsd)}, cheaper models{' '}
                {fmtSummary(digest.downgradeSavingsUsd)})
              </li>
              <li>
                Active people:{' '}
                <strong className="font-mono-tabular text-ink">
                  {digest.activeUsersCount.toLocaleString('en-US')} of{' '}
                  {digest.provisionedUsersCount.toLocaleString('en-US')}
                </strong>
                {digest.pendingTopupsCount > 0
                  ? ` · ${digest.pendingTopupsCount} budget ${digest.pendingTopupsCount === 1 ? 'request' : 'requests'} waiting`
                  : ''}
              </li>
              {digest.topRecommendation ? (
                <li>
                  Top opportunity:{' '}
                  <strong className="text-ink">
                    {sanitizePlainText(digest.topRecommendation.title)}
                  </strong>
                </li>
              ) : null}
            </ul>
          </div>
        ) : (
          <p className="text-body text-muted">
            Summary preview is not available for this selection.
          </p>
        )}
      </Section>

      {/* Expandable FOCUS 1.2 line-item preview */}
      <section className="border-t border-line pt-5" data-testid="focus-preview-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={focusOpen}
            onClick={() => setFocusOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 text-body font-medium text-ink hover:text-plot"
          >
            {focusOpen ? (
              <ChevronDown className="size-4 text-muted" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-4 text-muted" aria-hidden="true" />
            )}
            Preview FOCUS 1.2 line items ({report.summary.totalFocusRows.toLocaleString('en-US')})
          </button>
          <span className="text-small text-muted">
            Use the Export menu at the top to download the complete FOCUS 1.2 CSV.
          </span>
        </div>

        {focusOpen ? (
          report.focusPreview.length === 0 ? (
            <p className="mt-3 text-small text-muted">
              No FOCUS 1.2 line items in this billing month yet.
            </p>
          ) : (
            <div className="mt-3 overflow-hidden rounded-xl border border-line bg-card">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-small">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">
                        Date
                      </th>
                      <th scope="col" className="ledger-th">
                        Unit
                      </th>
                      <th scope="col" className="ledger-th">
                        SKU
                      </th>
                      <th scope="col" className="ledger-th text-right">
                        Quantity (1M tok)
                      </th>
                      <th scope="col" className="ledger-th text-right">
                        List cost
                      </th>
                      <th scope="col" className="ledger-th text-right">
                        Effective cost
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line font-mono-tabular">
                    {report.focusPreview.slice(0, 10).map((r, idx) => (
                      <tr
                        key={`${r.ChargePeriodStart}-${r.SkuPriceId}-${idx}`}
                        className="hover:bg-surface-hover"
                      >
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-mid">
                          {r.ChargePeriodStart.slice(0, 10)}
                        </td>
                        <td className="px-3.5 py-2.5 font-sans text-ink">{r.SubAccountName}</td>
                        <td className="px-3.5 py-2.5 text-mid">{r.SkuPriceId}</td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right text-mid">
                          {r.PricingQuantity.toFixed(4)}
                        </td>
                        <td
                          title={formatUsdSubtitle(r.ListCost, 4) ?? undefined}
                          className="whitespace-nowrap px-3.5 py-2.5 text-right text-muted"
                        >
                          {fmtUnit(r.ListCost)}
                        </td>
                        <td
                          title={formatUsdSubtitle(r.EffectiveCost, 4) ?? undefined}
                          className="whitespace-nowrap px-3.5 py-2.5 text-right font-semibold text-ink"
                        >
                          {fmtUnit(r.EffectiveCost)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}
