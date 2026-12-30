import { useMemo, useState } from 'react';
import type { ChargebackReportResponse, CommitmentType } from '@agy/shared';
import { CalendarClock, Handshake, Percent, Plus, Tags, Trash2 } from 'lucide-react';
import type { EnrichedCommitmentPool, EnrichedRateCardEntry, ListCommitmentsResponse } from '../../api/client';
import { cn } from '../../utils/cn';
import { formatModelRate, formatPercent } from '../../utils/format';
import { getTelemetryUnavailableState, type TelemetryHealthLike } from '../costs/costsUtils';
import { UsageUnavailableBanner } from '../costs/parts';
import { formatHumanDate, getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Figure, Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { CapMeter, Legend, SplitBar, type SplitPart } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import type { Tone } from '../ui/tones';
import { StepsChart, formatMoney, formatPercentWhole, type ChartStep } from '../viz';
import { formatChargebackMoney, type ChargebackCurrencyOverride } from './costCentres';

const TYPES: Record<CommitmentType, string> = {
  gcp_cud: 'Committed use discount',
  provisioned_throughput_gsu: 'Provisioned throughput',
  enterprise_commit: 'Enterprise spend commitment',
};

export interface DiscountWaterfallSummary {
  listCostUsd: number;
  rateCardDiscountUsd: number;
  contractedCostUsd: number;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
  commitmentSavingsUsd: number;
  effectiveCostUsd: number;
  totalSavedUsd: number;
  effectiveDiscountPct: number;
  steps: ChartStep[];
  stepNotes: Record<string, string>;
}

export interface CommitmentCoverageSummary {
  committedUsd: number;
  negotiatedUsd: number;
  onDemandUsd: number;
  totalUsd: number;
  committedPct: number;
  negotiatedPct: number;
  onDemandPct: number;
  parts: SplitPart[];
}

export interface ContractBurnDown {
  totalDays: number | null;
  elapsedDays: number | null;
  daysRemaining: number | null;
  termElapsedPct: number | null;
  isExpired: boolean;
  isRolling: boolean;
  tone: Tone;
}

/**
 * Computes real List → Contracted → Effective discount waterfall from FOCUS 1.2 records,
 * chargeback cost-center savings, and active commitment pool discount savings.
 */
export function computeDiscountWaterfall(
  report: ChargebackReportResponse,
  commitments: ListCommitmentsResponse | null,
  currencyOverride?: ChargebackCurrencyOverride | null,
): DiscountWaterfallSummary {
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const settledSpendUsd = Math.max(0, report.summary.totalActualSpendUsd);
  const cacheSavingsUsd = report.costCenterRows.reduce(
    (sum, r) => sum + Math.max(0, r.cacheSavingsUsd ?? 0),
    0,
  );
  const downgradeSavingsUsd = report.costCenterRows.reduce(
    (sum, r) => sum + Math.max(0, r.downgradeSavingsUsd ?? 0),
    0,
  );
  const commitmentSavingsUsd = Math.min(
    settledSpendUsd,
    Math.max(0, commitments?.summary.totalEstimatedDiscountSavingsUsd ?? 0),
  );

  // Negotiated rate-card discounts observed in FOCUS 1.2 rows (excluding cached input delta already counted in cacheSavingsUsd).
  const rateCardDiscountUsd = (report.focusPreview ?? []).reduce((sum, rec) => {
    if (rec.PricingCategory !== 'Negotiated') return sum;
    if (rec.SkuPriceId.endsWith(':input_cached')) return sum;
    const contracted = typeof rec.ContractedCost === 'number' ? rec.ContractedCost : rec.EffectiveCost;
    return sum + Math.max(0, rec.ListCost - contracted);
  }, 0);

  const listCostUsd = Number(
    (settledSpendUsd + rateCardDiscountUsd + cacheSavingsUsd + downgradeSavingsUsd).toFixed(4),
  );
  const contractedCostUsd = Number(Math.max(0, listCostUsd - rateCardDiscountUsd).toFixed(4));
  const effectiveCostUsd = Number(Math.max(0, settledSpendUsd - commitmentSavingsUsd).toFixed(4));
  const totalSavedUsd = Number(Math.max(0, listCostUsd - effectiveCostUsd).toFixed(4));
  const effectiveDiscountPct = listCostUsd > 0 ? (totalSavedUsd / listCostUsd) * 100 : 0;

  const steps: ChartStep[] = [];
  const stepNotes: Record<string, string> = {};

  if (listCostUsd > 0 || effectiveCostUsd > 0) {
    steps.push({
      id: 'list',
      label: 'List cost',
      value: listCostUsd,
      kind: 'total',
      color: 'var(--viz-0)',
    });
    stepNotes.list = `Gross usage priced at standard list rates before negotiated rate cards, caching, downgrades, or commitment discounts.`;

    if (rateCardDiscountUsd > 0.005) {
      steps.push({
        id: 'rate-cards',
        label: 'Rate cards',
        value: -rateCardDiscountUsd,
        kind: 'change',
        color: 'var(--viz-2)',
      });
      stepNotes['rate-cards'] = `Contracted unit-rate reductions applied from effective-dated FOCUS 1.2 rate cards.`;
    }

    steps.push({
      id: 'contracted',
      label: 'Contracted',
      value: contractedCostUsd,
      kind: 'total',
      color: 'var(--viz-1)',
    });
    stepNotes.contracted = `Spend after contracted rate cards (${fmt(contractedCostUsd)}).`;

    if (cacheSavingsUsd > 0.005) {
      steps.push({
        id: 'cache',
        label: 'Prompt cache',
        value: -cacheSavingsUsd,
        kind: 'change',
        color: 'var(--good-fill)',
      });
      stepNotes.cache = `Realized prompt-caching savings across all cost centers this period.`;
    }

    if (downgradeSavingsUsd > 0.005) {
      steps.push({
        id: 'downgrade',
        label: 'Downgrades',
        value: -downgradeSavingsUsd,
        kind: 'change',
        color: 'var(--viz-3)',
      });
      stepNotes.downgrade = `Automatic routing to economy models when scopes crossed their downgrade threshold.`;
    }

    if (commitmentSavingsUsd > 0.005) {
      steps.push({
        id: 'commitments',
        label: 'Commitments',
        value: -commitmentSavingsUsd,
        kind: 'change',
        color: 'var(--teal)',
      });
      stepNotes.commitments = `Estimated discount savings across ${commitments?.summary.activePoolsCount ?? 0} active commitment pools.`;
    }

    steps.push({
      id: 'effective',
      label: 'Effective cost',
      value: effectiveCostUsd,
      kind: 'total',
      color: 'var(--plot)',
    });
    stepNotes.effective =
      totalSavedUsd > 0.005
        ? `Net effective spend is ${formatPercent(effectiveDiscountPct)} below gross list cost (${fmt(totalSavedUsd)} saved).`
        : `Net effective spend equals list cost; add rate cards or commitment pools to capture enterprise discounts.`;
  }

  return {
    listCostUsd,
    rateCardDiscountUsd,
    contractedCostUsd,
    cacheSavingsUsd,
    downgradeSavingsUsd,
    commitmentSavingsUsd,
    effectiveCostUsd,
    totalSavedUsd,
    effectiveDiscountPct,
    steps,
    stepNotes,
  };
}

/**
 * Computes Committed vs Negotiated vs On-Demand coverage split strictly from
 * live FOCUS 1.2 pricing categories and realized commitment pool totals.
 */
export function computeCommitmentCoverage(
  report: ChargebackReportResponse,
  commitments: ListCommitmentsResponse | null,
  scopeType: 'org' | 'bu' | 'team',
  currencyOverride?: ChargebackCurrencyOverride | null,
): CommitmentCoverageSummary {
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const totalUsd = Math.max(0, report.summary.totalActualSpendUsd);
  const preview = report.focusPreview ?? [];
  const allRowsInPreview =
    preview.length > 0 && report.summary.totalFocusRows > 0 && report.summary.totalFocusRows <= preview.length;

  let previewCommitted = 0;
  let previewNegotiated = 0;
  let previewStandard = 0;
  for (const r of preview) {
    const eff = Math.max(0, r.EffectiveCost);
    if (r.PricingCategory === 'Committed') previewCommitted += eff;
    else if (r.PricingCategory === 'Negotiated') previewNegotiated += eff;
    else previewStandard += eff;
  }
  const previewTotal = previewCommitted + previewNegotiated + previewStandard;

  let committedUsd = 0;
  let negotiatedUsd = 0;
  let onDemandUsd = 0;

  if (allRowsInPreview && previewTotal > 0) {
    committedUsd = previewCommitted;
    negotiatedUsd = previewNegotiated;
    onDemandUsd = previewStandard;
  } else if (scopeType === 'org' && commitments && commitments.summary.totalRealizedSpendUsd > 0) {
    committedUsd = Math.min(totalUsd, Math.max(0, commitments.summary.totalRealizedSpendUsd));
    const remaining = Math.max(0, totalUsd - committedUsd);
    const nonCommitPreview = previewNegotiated + previewStandard;
    if (nonCommitPreview > 0 && previewNegotiated > 0) {
      negotiatedUsd = remaining * (previewNegotiated / nonCommitPreview);
      onDemandUsd = Math.max(0, remaining - negotiatedUsd);
    } else {
      negotiatedUsd = 0;
      onDemandUsd = remaining;
    }
  } else if (previewTotal > 0 && totalUsd > 0) {
    committedUsd = totalUsd * (previewCommitted / previewTotal);
    negotiatedUsd = totalUsd * (previewNegotiated / previewTotal);
    onDemandUsd = Math.max(0, totalUsd - committedUsd - negotiatedUsd);
  } else {
    onDemandUsd = totalUsd;
  }

  const denom = committedUsd + negotiatedUsd + onDemandUsd;
  const committedPct = denom > 0 ? (100 * committedUsd) / denom : 0;
  const negotiatedPct = denom > 0 ? (100 * negotiatedUsd) / denom : 0;
  const onDemandPct = denom > 0 ? (100 * onDemandUsd) / denom : 0;

  const parts: SplitPart[] = [
    {
      id: 'committed',
      label: 'Committed',
      value: committedUsd,
      color: 'var(--viz-1)',
      display: `${fmt(committedUsd)} (${formatPercentWhole(committedPct)})`,
    },
    {
      id: 'negotiated',
      label: 'Negotiated',
      value: negotiatedUsd,
      color: 'var(--viz-2)',
      display: `${fmt(negotiatedUsd)} (${formatPercentWhole(negotiatedPct)})`,
    },
    {
      id: 'on-demand',
      label: 'On-demand',
      value: onDemandUsd,
      color: 'var(--viz-0)',
      display: `${fmt(onDemandUsd)} (${formatPercentWhole(onDemandPct)})`,
    },
  ];

  return {
    committedUsd,
    negotiatedUsd,
    onDemandUsd,
    totalUsd: denom,
    committedPct,
    negotiatedPct,
    onDemandPct,
    parts,
  };
}

/** Computes contract term elapsed progress and days remaining until a commitment pool's `effectiveTo` end date. */
export function computeContractBurnDown(
  pool: Pick<EnrichedCommitmentPool, 'effectiveFrom' | 'effectiveTo' | 'status'>,
  todayKey: string,
): ContractBurnDown {
  if (!pool.effectiveTo) {
    return {
      totalDays: null,
      elapsedDays: null,
      daysRemaining: null,
      termElapsedPct: null,
      isExpired: pool.status === 'expired',
      isRolling: true,
      tone: pool.status === 'expired' ? 'plain' : 'blue',
    };
  }
  const startMs = Date.parse(`${pool.effectiveFrom.slice(0, 10)}T00:00:00Z`);
  const endMs = Date.parse(`${pool.effectiveTo.slice(0, 10)}T00:00:00Z`);
  const todayMs = Date.parse(`${todayKey.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(todayMs) || endMs <= startMs) {
    return {
      totalDays: null,
      elapsedDays: null,
      daysRemaining: null,
      termElapsedPct: null,
      isExpired: pool.status === 'expired',
      isRolling: false,
      tone: 'plain',
    };
  }

  const totalDays = Math.max(1, Math.round((endMs - startMs) / 86_400_000));
  const elapsedDays = Math.max(0, Math.min(totalDays, Math.round((todayMs - startMs) / 86_400_000)));
  const daysRemaining = Math.max(0, Math.ceil((endMs - todayMs) / 86_400_000));
  const termElapsedPct = Math.min(100, Math.max(0, (elapsedDays / totalDays) * 100));
  const isExpired = pool.status === 'expired' || daysRemaining <= 0;
  const tone: Tone = isExpired ? 'bad' : daysRemaining <= 14 ? 'hot' : daysRemaining <= 30 ? 'warn' : 'good';

  return {
    totalDays,
    elapsedDays,
    daysRemaining,
    termElapsedPct,
    isExpired,
    isRolling: false,
    tone,
  };
}

/**
 * List → Contracted → Effective Cost Discount Waterfall alongside
 * Commitment Coverage Split (Committed / Negotiated / On-Demand) and contract end burn-down.
 */
export function DiscountCoverageCard({
  report,
  commitments,
  scopeType,
  mayEditCommitments,
  onAddCommitment,
  currencyOverride,
}: {
  report: ChargebackReportResponse;
  commitments: Request<ListCommitmentsResponse>;
  scopeType: 'org' | 'bu' | 'team';
  mayEditCommitments?: boolean;
  onAddCommitment?: () => void;
  currencyOverride?: ChargebackCurrencyOverride | null;
}) {
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const today = getTodayDateKeyInTz(report.timezone);
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);

  const waterfall = useMemo(
    () => computeDiscountWaterfall(report, commitments.data, currencyOverride),
    [report, commitments.data, currencyOverride],
  );
  const coverage = useMemo(
    () => computeCommitmentCoverage(report, commitments.data, scopeType, currencyOverride),
    [report, commitments.data, scopeType, currencyOverride],
  );

  const activePools = useMemo(
    () => (commitments.data?.commitments ?? []).filter((c) => c.status === 'active'),
    [commitments.data],
  );

  const finding =
    waterfall.listCostUsd <= 0
      ? null
      : waterfall.totalSavedUsd > 0.005
        ? `Effective cost is **${fmt(waterfall.effectiveCostUsd)}**, which is **${formatPercentWhole(waterfall.effectiveDiscountPct)}** below **${fmt(waterfall.listCostUsd)}** list cost.`
        : `Effective cost matches **${fmt(waterfall.effectiveCostUsd)}** list cost (no active rate-card or commitment discounts).`;

  const inspectedStep = selectedStep !== null ? waterfall.steps[selectedStep] : null;

  return (
    <Card
      span={12}
      icon={Percent}
      tone={waterfall.totalSavedUsd > 0.005 ? 'good' : 'blue'}
      title="Discount waterfall and commitment coverage"
      finding={finding}
      info="Bridges gross list cost through negotiated rate cards, prompt caching, model downgrades, and commitment discounts to net effective cost. Select any bar to inspect."
      testId="discount-coverage-card"
    >
      {waterfall.listCostUsd <= 0 && activePools.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No billing activity yet"
          detail="Discount waterfall and commitment coverage appear once requests settle in this period."
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left 7 cols: List → Contracted → Effective Waterfall */}
          <div className="min-w-0 lg:col-span-7">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-small font-semibold text-secondary-ink">
                List → contracted → effective cost
              </h3>
              {waterfall.totalSavedUsd > 0.005 ? (
                <Chip tone="good">
                  {formatPercent(waterfall.effectiveDiscountPct)} effective discount
                </Chip>
              ) : null}
            </div>
            <StepsChart
              label="List to contracted to effective cost discount waterfall"
              steps={waterfall.steps}
              format={fmt}
              selected={selectedStep}
              onSelect={(_step, idx) => setSelectedStep((prev) => (prev === idx ? null : idx))}
            />
            {inspectedStep ? (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper/70 px-3 py-2 text-caption text-mid">
                <span>
                  <strong className="font-semibold text-ink">{inspectedStep.label}:</strong>{' '}
                  {waterfall.stepNotes[inspectedStep.id] ?? fmt(Math.abs(inspectedStep.value))}
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedStep(null)}
                  className="font-medium text-plot hover:underline"
                >
                  Clear
                </button>
              </div>
            ) : null}
          </div>

          {/* Right 5 cols: Coverage SplitBar + Burn-down to Contract End */}
          <div className="flex min-w-0 flex-col gap-4 border-t border-line pt-4 lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-small font-semibold text-secondary-ink">
                  Commitment coverage split
                </h3>
                <span className="font-mono-tabular text-caption text-muted">
                  {formatPercentWhole(coverage.committedPct + coverage.negotiatedPct)} discounted
                </span>
              </div>
              <SplitBar
                height={20}
                label="Spend split between committed, negotiated, and on-demand"
                parts={coverage.parts}
              />
              <Legend
                className="mt-3"
                items={[
                  {
                    label: 'Committed',
                    color: 'var(--viz-1)',
                    display: formatPercentWhole(coverage.committedPct),
                  },
                  {
                    label: 'Negotiated',
                    color: 'var(--viz-2)',
                    display: formatPercentWhole(coverage.negotiatedPct),
                  },
                  {
                    label: 'On-demand',
                    color: 'var(--viz-0)',
                    display: formatPercentWhole(coverage.onDemandPct),
                  },
                ]}
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <Figure
                label="Total saved"
                value={fmt(waterfall.totalSavedUsd)}
                tone={waterfall.totalSavedUsd > 0.005 ? 'good' : 'plain'}
              />
              <Figure
                label="Effective discount"
                value={formatPercent(waterfall.effectiveDiscountPct)}
                tone={waterfall.effectiveDiscountPct > 0 ? 'good' : 'plain'}
              />
            </div>

            <div className="mt-auto border-t border-line pt-3.5">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-small font-semibold text-secondary-ink">
                  <CalendarClock className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  Contract burn-down
                </span>
                {activePools.length === 0 && mayEditCommitments && onAddCommitment ? (
                  <button
                    type="button"
                    onClick={onAddCommitment}
                    className="text-caption font-medium text-plot hover:underline"
                  >
                    + Add commitment
                  </button>
                ) : null}
              </div>

              {activePools.length === 0 ? (
                <p className="text-caption text-muted">
                  No active commitment pools configured. Spend is billed at negotiated rate cards or on-demand list prices.
                </p>
              ) : (
                <ul className="space-y-3" data-testid="commitment-burndown-list">
                  {activePools.slice(0, 3).map((pool) => {
                    const term = computeContractBurnDown(pool, today);
                    return (
                      <li key={pool.commitmentId} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-small font-medium text-ink" title={pool.name}>
                            {pool.name}
                          </span>
                          <Chip tone={term.tone}>
                            {term.isRolling
                              ? 'Rolling term'
                              : term.isExpired
                                ? 'Ended'
                                : `${term.daysRemaining}d remaining`}
                          </Chip>
                        </div>
                        <CapMeter
                          label={`${pool.name} monthly commitment utilization`}
                          usedPct={pool.utilizationPct}
                          projectedPct={term.termElapsedPct}
                          markLabel="Contract term elapsed"
                          thresholds={null}
                          color={pool.utilizationPct >= 95 ? 'var(--good-fill)' : 'var(--viz-1)'}
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
                          <span className="font-mono-tabular">
                            {formatPercentWhole(pool.utilizationPct)} utilized ({formatMoney(pool.realizedSpendUsd)} / {formatMoney(pool.monthlyCommitmentUsd)})
                          </span>
                          <span>
                            {pool.effectiveTo
                              ? `Ends ${formatHumanDate(pool.effectiveTo.slice(0, 10))}`
                              : `Since ${formatHumanDate(pool.effectiveFrom.slice(0, 10))}`}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}

/** Amounts the company agreed to spend each month, and how much of them is used. */
export function CommitmentsCard({
  request,
  mayEdit,
  onAdd,
  onRemove,
}: {
  request: Request<ListCommitmentsResponse>;
  mayEdit: boolean;
  onAdd: () => void;
  onRemove: (pool: EnrichedCommitmentPool) => void;
}) {
  const health = getTelemetryUnavailableState(request.data as TelemetryHealthLike | null);
  const s = request.data?.summary;
  const any = !health.unavailable && (request.data?.commitments ?? []).length > 0;
  const today = getTodayDateKeyInTz();
  return (
    <Card
      span={6}
      icon={Handshake}
      title="Commitments"
      finding={any && s ? `**${formatPercentWhole(s.overallUtilizationPct)}** used this month.` : null}
      info="Monthly vendor commitments compared against current-month usage."
      action={
        mayEdit ? (
          <button type="button" data-testid="btn-add-commitment" onClick={onAdd} className="ledger-btn-secondary ledger-btn-sm">
            <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Add commitment
          </button>
        ) : undefined
      }
      testId="commitments-rate-cards-section"
    >
      {health.unavailable ? (
        <UsageUnavailableBanner
          title={health.title}
          detail={health.detail}
          onRetry={request.reload}
          testId="chargeback-commitments-unavailable"
        />
      ) : (
      <Loaded request={request} what="Commitments" height={200}>
        {({ commitments, summary }) =>
          (commitments ?? []).length === 0 ? (
            <EmptyArt size="sm" scene="list" title="No commitments yet" />
          ) : (
            <>
              <ul className="grid gap-4">
                {commitments.map((pool) => {
                  const term = computeContractBurnDown(pool, today);
                  return (
                    <li key={pool.commitmentId} data-testid={`commitment-row-${pool.commitmentId}`}>
                      <div className="flex items-start gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="text-small font-semibold text-ink">{pool.name}</p>
                            {pool.effectiveTo ? (
                              <Chip tone={term.tone}>
                                {term.isExpired ? 'Ended' : `${term.daysRemaining}d remaining`}
                              </Chip>
                            ) : null}
                          </div>
                          <p className="text-caption text-muted">
                            {TYPES[pool.commitmentType]}
                            {pool.discountPct > 0 ? `, ${pool.discountPct}% off` : ''}
                            {pool.effectiveTo ? ` · ends ${formatHumanDate(pool.effectiveTo.slice(0, 10))}` : ''}
                          </p>
                        </div>
                        <p className="text-small whitespace-nowrap text-mid">
                          <strong className="font-mono-tabular font-semibold text-ink">{formatMoney(pool.realizedSpendUsd)}</strong> of {formatMoney(pool.monthlyCommitmentUsd)}
                        </p>
                        {mayEdit ? (
                          <button
                            type="button"
                            aria-label={`Remove commitment ${pool.name}`}
                            onClick={() => onRemove(pool)}
                            className="-mt-1.5 -mr-1 grid size-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-bad-soft hover:text-bad sm:size-8"
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      <CapMeter
                        size="lg"
                        className="mt-2"
                        label={pool.name}
                        usedPct={pool.utilizationPct}
                        projectedPct={term.termElapsedPct}
                        markLabel="Contract term elapsed"
                        thresholds={null}
                        color="var(--viz-1)"
                      />
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
                        <span>
                          {pool.overageUsd > 0 ? `${formatMoney(pool.overageUsd)} above commitment` : `${formatMoney(pool.idleWasteUsd)} unused commitment`}
                        </span>
                        {term.termElapsedPct !== null ? (
                          <span className={cn('font-mono-tabular', term.tone === 'hot' || term.tone === 'bad' ? 'text-hot' : undefined)}>
                            {formatPercentWhole(term.termElapsedPct)} of term elapsed
                          </span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="mt-auto grid grid-cols-2 gap-2.5 pt-4">
                <Figure label="Monthly commitment" value={formatMoney(summary.totalMonthlyCommitmentUsd)} />
                <Figure label="Estimated savings" value={formatMoney(summary.totalEstimatedDiscountSavingsUsd)} tone="good" />
              </div>
            </>
          )
        }
      </Loaded>
      )}
    </Card>
  );
}

/** Negotiated prices by model. */
export function RateCardsCard({ request, mayEdit, onAdd }: { request: Request<EnrichedRateCardEntry[]>; mayEdit: boolean; onAdd: () => void }) {
  return (
    <Card
      span={6}
      icon={Tags}
      title="Contracted rate cards"
      info="Negotiated rate cards adjust effective cost in FOCUS 1.2 exports from their effective date."
      action={
        mayEdit ? (
          <button type="button" data-testid="btn-add-rate-card" onClick={onAdd} className="ledger-btn-secondary ledger-btn-sm">
            <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Add rate card
          </button>
        ) : undefined
      }
    >
      <Loaded request={request} what="Contracted rate cards" height={200}>
        {(cards) =>
          cards.length === 0 ? (
            <EmptyArt size="sm" scene="list" title="List prices apply" />
          ) : (
            <ul className="-my-3 divide-y divide-line">
              {cards.slice(0, 8).map((c) => (
                <li key={c.pricingId} data-testid={`rate-card-row-${c.pricingId}`} className="flex items-start gap-3 py-3">
                  <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg border border-line bg-card">
                    <ModelVendorIcon modelId={c.modelId} size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-small font-semibold text-ink">{c.displayName || c.modelId}</p>
                    <p className="text-small text-mid">
                      Input {formatModelRate(c.inputUsdPer1m)}, output {formatModelRate(c.outputUsdPer1m)}, from {formatHumanDate(c.effectiveFrom.slice(0, 10))}
                    </p>
                    {c.note ? <p className="text-caption text-muted">{c.note}</p> : null}
                  </div>
                  <Chip tone="good">{c.contractedDiscountPct}% off</Chip>
                  <span className="hidden pt-0.5 text-caption text-muted sm:block">{c.pricingCategory}</span>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
    </Card>
  );
}
