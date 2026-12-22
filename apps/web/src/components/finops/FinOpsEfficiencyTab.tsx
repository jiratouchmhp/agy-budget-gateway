import { useState } from 'react';
import type {
  DisplayCurrency,
  FinOpsEfficiencyResponse,
  FinOpsRecommendation,
  ScopeType,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  Brain,
  Database,
  Flame,
  Gauge,
  Layers,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatPercent,
  formatTokens,
  formatUsdSubtitle,
} from '../../utils/format';
import {
  ModelEfficiencyMatrixChart,
  ParetoConcentrationCard,
  UnitEconomicsTrendPanel,
} from '../charts/FinOpsCharts';
import { EmptyState } from '../PageState';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';

interface FinOpsEfficiencyTabProps {
  data: FinOpsEfficiencyResponse;
  canEditPolicy: boolean;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onJumpToSimulator: () => void;
  onOpenScopePolicy: (scopeType: ScopeType, scopeId: string) => void;
  onNavigate: (
    section: 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: 'structure' | 'people' | 'approvals';
      accessTab?: 'identity' | 'keys' | 'audit';
      auditPlane?: 'finops' | 'soc' | 'alerts' | 'admin';
    },
  ) => void;
}

const REASON_LABELS: Record<string, string> = {
  hourly_spend: 'Spend burst',
  hourly_requests: 'Req velocity',
  context_bloat: '>120k context',
  retry_storm: 'Retry storm',
};

export function FinOpsEfficiencyTab({
  data,
  canEditPolicy,
  displayCurrency,
  exchangeRateToUsd,
  onJumpToSimulator,
  onOpenScopePolicy,
  onNavigate,
}: FinOpsEfficiencyTabProps) {
  const [inspectTraceId, setInspectTraceId] = useState<string | null>(null);
  const { kpis, varianceAttribution, runawayBursts, recommendations, thresholds } = data;
  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });

  const rateDeltaPct =
    kpis.previousBlendedUsdPer1mTokens && kpis.previousBlendedUsdPer1mTokens > 0
      ? ((kpis.blendedUsdPer1mTokens - kpis.previousBlendedUsdPer1mTokens) /
          kpis.previousBlendedUsdPer1mTokens) *
        100
      : null;

  function handleRecommendationAction(rec: FinOpsRecommendation) {
    if (rec.actionTarget === 'simulator') {
      onJumpToSimulator();
    } else if (rec.actionTarget === 'active_keys') {
      onNavigate('access', { accessTab: 'keys' });
    } else if (rec.actionTarget === 'audit_logs') {
      onNavigate('access', { accessTab: 'audit', auditPlane: 'finops' });
    } else if (rec.actionTarget === 'topups') {
      onNavigate('budgets', { budgetsTab: 'approvals' });
    } else {
      onOpenScopePolicy(rec.scopeType, rec.scopeId);
    }
  }

  return (
    <div className="space-y-5" data-testid="finops-efficiency-tab">
      {/* Band 1: 4 Diagnostic Efficiency KPIs */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* KPI 1: Blended Unit Cost ($/1M Tokens) */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Blended unit cost</span>
            <Gauge className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span
              title={formatUsdSubtitle(kpis.blendedUsdPer1mTokens, 2) ?? undefined}
              className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink"
            >
              {fmtMoney(kpis.blendedUsdPer1mTokens)}
            </span>
            <span className="text-[12px] text-muted">/ 1M tok</span>
            {rateDeltaPct !== null ? (
              <span
                className={cn(
                  'ml-auto inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold',
                  rateDeltaPct <= 0 ? 'bg-positive-soft text-positive' : 'bg-well text-mid',
                )}
              >
                {rateDeltaPct <= 0 ? (
                  <TrendingDown className="size-3" />
                ) : (
                  <TrendingUp className="size-3" />
                )}
                {Math.abs(rateDeltaPct).toFixed(0)}%
              </span>
            ) : null}
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            {kpis.previousBlendedUsdPer1mTokens !== null
              ? `Prior period ${fmtMoney(kpis.previousBlendedUsdPer1mTokens)} / 1M tok`
              : 'Effective rate across all models & cache reads'}
          </p>
        </article>

        {/* KPI 2: Hidden Reasoning / Thinking Tax */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Reasoning / thinking tax</span>
            <Brain className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
              {formatPercent(kpis.thinkingCostSharePct)}
            </span>
            <span className="text-[12px] text-muted">of output spend</span>
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            <strong
              title={formatUsdSubtitle(kpis.thinkingTaxUsd, 2) ?? undefined}
              className="text-ink"
            >
              {fmtMoney(kpis.thinkingTaxUsd)}
            </strong>{' '}
            hidden reasoning · {kpis.thinkingToOutputRatio.toFixed(1)}× think:output ratio
          </p>
        </article>

        {/* KPI 3: Missed Prompt Cache Opportunity */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Missed cache opportunity</span>
            <Database className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span
              title={formatUsdSubtitle(kpis.missedCacheOpportunityUsd, 2) ?? undefined}
              className={cn(
                'font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em]',
                kpis.missedCacheOpportunityUsd > 0 ? 'text-plot' : 'text-positive',
              )}
            >
              {fmtMoney(kpis.missedCacheOpportunityUsd)}
            </span>
            <span className="text-[12px] text-muted">recoverable</span>
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            Actual <strong className="text-ink">{formatPercent(kpis.cacheHitRatePct)}</strong> vs.{' '}
            {thresholds.cacheTargetPct}% target
          </p>
        </article>

        {/* KPI 4: Long-Context Cliffs & Gateway Friction */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Long-context &amp; friction</span>
            <Layers className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
              {kpis.longContextCliffRequests.toLocaleString('en-US')}
            </span>
            <span className="text-[12px] text-muted">cliff calls</span>
            {kpis.frictionEventsCount > 0 ? (
              <span className="ml-auto rounded-md bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-mid">
                {kpis.frictionEventsCount} errors/blocks
              </span>
            ) : null}
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            {kpis.contextBloat100kRequests} calls &gt;100k in · 429:{kpis.frictionBreakdown.budget429} ·
            499:{kpis.frictionBreakdown.disconnect499} · 5xx:{kpis.frictionBreakdown.upstream5xx}
          </p>
        </article>
      </section>

      {/* Band 2: Model Cost-vs-Volume Matrix & Pareto Spend Concentration */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <ModelEfficiencyMatrixChart
          models={data.modelEfficiency}
          displayCurrency={displayCurrency}
          exchangeRateToUsd={exchangeRateToUsd}
        />
        <ParetoConcentrationCard
          concentration={data.concentration}
          displayCurrency={displayCurrency}
          exchangeRateToUsd={exchangeRateToUsd}
        />
      </section>

      {/* Band 3: Daily Unit Economics Trend */}
      <UnitEconomicsTrendPanel
        daily={data.unitEconomicsDaily}
        cacheTargetPct={thresholds.cacheTargetPct}
        displayCurrency={displayCurrency}
        exchangeRateToUsd={exchangeRateToUsd}
      />

      {/* Band 4: Period Variance Drivers + Runaway Agent Burst Watchlist */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Spend Variance Attribution */}
        <article className="ledger-surface p-6" data-testid="variance-attribution-card">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
                Period spend drivers
              </h2>
              <p className="mt-0.5 text-[12px] text-muted">
                Top scope and model movers driving period-over-period delta.
              </p>
            </div>
            <span
              title={formatUsdSubtitle(varianceAttribution.totalDeltaUsd, 2) ?? undefined}
              className={cn(
                'rounded-md px-2 py-0.5 font-mono-tabular text-[12px] font-semibold',
                varianceAttribution.totalDeltaUsd <= 0
                  ? 'bg-positive-soft text-positive'
                  : 'bg-well text-ink',
              )}
            >
              {varianceAttribution.totalDeltaUsd >= 0 ? '+' : '-'}
              {fmtMoney(Math.abs(varianceAttribution.totalDeltaUsd))}
              {varianceAttribution.totalDeltaPct !== null
                ? ` (${varianceAttribution.totalDeltaPct >= 0 ? '+' : ''}${varianceAttribution.totalDeltaPct.toFixed(0)}%)`
                : ''}
            </span>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                Top scope movers
              </h3>
              {varianceAttribution.topScopeDrivers.length === 0 ? (
                <p className="mt-2 text-[12px] text-muted">No scope spend variance</p>
              ) : (
                <ul className="mt-2 divide-y divide-line text-[12.5px]">
                  {varianceAttribution.topScopeDrivers.slice(0, 4).map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                      <span className="truncate font-medium text-ink">{d.label}</span>
                      <span className="shrink-0 font-mono-tabular text-[12px]">
                        <span className={d.deltaUsd > 0 ? 'text-ink' : 'text-positive'}>
                          {d.deltaUsd >= 0 ? '+' : '-'}
                          {fmtMoney(Math.abs(d.deltaUsd))}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                Top model movers
              </h3>
              {varianceAttribution.topModelDrivers.length === 0 ? (
                <p className="mt-2 text-[12px] text-muted">No model spend variance</p>
              ) : (
                <ul className="mt-2 divide-y divide-line text-[12.5px]">
                  {varianceAttribution.topModelDrivers.slice(0, 4).map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                      <span className="truncate font-medium text-ink">{d.label}</span>
                      <span className="shrink-0 font-mono-tabular text-[12px]">
                        <span className={d.deltaUsd > 0 ? 'text-ink' : 'text-positive'}>
                          {d.deltaUsd >= 0 ? '+' : '-'}
                          {fmtMoney(Math.abs(d.deltaUsd))}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {data.effortBreakdown.length > 1 ? (
            <div className="mt-4 border-t border-line pt-3.5">
              <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                Reasoning effort distribution
              </h3>
              <div className="mt-2 flex flex-wrap gap-2">
                {data.effortBreakdown.map((ef) => (
                  <span
                    key={ef.tier}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 py-1 font-mono-tabular text-[11.5px] text-ink"
                  >
                    <span className="font-sans font-medium text-mid">{ef.label}</span>
                    <strong>{fmtMoney(ef.totalUsd)}</strong>
                    <span className="text-muted">({ef.sharePct.toFixed(0)}%)</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </article>

        {/* Runaway Agent Burst & Outlier Watchlist */}
        <article className="ledger-surface p-6" data-testid="runaway-bursts-card">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-1.5 text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
                <Flame className="size-4 text-muted" strokeWidth={1.75} />
                Runaway agent burst watch
              </h2>
              <p className="mt-0.5 text-[12px] text-muted">
                Flags single-user hourly bursts (≥{fmtMoney(thresholds.runawayHourlyUsdThreshold, 0)}/hr,
                ≥{thresholds.runawayHourlyReqThreshold} req/hr, &gt;120k input bloat, or retry storms).
              </p>
            </div>
            <span
              className={cn(
                'rounded-md px-2 py-0.5 font-mono-tabular text-[11.5px] font-semibold',
                runawayBursts.length > 0
                  ? 'bg-status-alert-bg text-status-alert'
                  : 'bg-positive-soft text-positive',
              )}
            >
              {runawayBursts.length} flagged
            </span>
          </div>

          {runawayBursts.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-[13px] font-medium text-ink">No runaway bursts detected</p>
              <p className="mt-1 text-[12px] text-muted">
                Hourly spend, velocity, and context size stayed within guardrails over the last 14 days.
              </p>
            </div>
          ) : (
            <div className="mt-4 divide-y divide-line">
              {runawayBursts.slice(0, 5).map((b) => (
                <div
                  key={`${b.userId}-${b.hourIso}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0 text-[12.5px]"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-ink">{b.displayName}</span>
                      <span className="text-[11px] text-muted">{b.teamName}</span>
                      {b.triggerReasons.map((r) => (
                        <span
                          key={r}
                          className="rounded bg-status-alert-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-alert"
                        >
                          {REASON_LABELS[r] ?? r}
                        </span>
                      ))}
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                      {formatDateTime(b.hourIso)} · {b.requestCount} req ·{' '}
                      {formatTokens(b.avgInputTokens)} avg in · {b.topModel}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      title={formatUsdSubtitle(b.spendUsd, 2) ?? undefined}
                      className="font-mono-tabular font-semibold text-ink"
                    >
                      {fmtMoney(b.spendUsd)}/hr
                    </span>
                    {b.sampleTraceId ? (
                      <button
                        type="button"
                        onClick={() => setInspectTraceId(b.sampleTraceId)}
                        className="rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-plot hover:bg-well"
                      >
                        Trace
                      </button>
                    ) : null}
                    {canEditPolicy ? (
                      <button
                        type="button"
                        onClick={() => onOpenScopePolicy('team', b.teamId)}
                        className="rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-mid hover:bg-well hover:text-ink"
                      >
                        <SlidersHorizontal className="inline size-3 mr-1" />
                        Cap
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </article>
      </section>

      {/* Band 5: Deterministic Actionable Optimization Playbook */}
      <section className="ledger-surface overflow-hidden" data-testid="finops-recommendations-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-6 py-4">
          <div>
            <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
              FinOps optimization playbook
            </h2>
            <p className="mt-0.5 text-[12px] text-muted">
              Deterministic recommendations derived strictly from live gateway telemetry and budget utilization.
            </p>
          </div>
          <span className="font-mono-tabular text-[12px] text-mid">
            {recommendations.length} action{recommendations.length === 1 ? '' : 's'}
          </span>
        </div>

        {recommendations.length === 0 ? (
          <EmptyState
            title="Operating efficiently"
            description="No high-impact token waste, chronic top-up friction, or stranded allocation issues detected in this window."
          />
        ) : (
          <div className="divide-y divide-line">
            {recommendations.map((rec) => (
              <div
                key={rec.id}
                className="flex flex-wrap items-center justify-between gap-4 px-6 py-4 transition-colors hover:bg-surface-hover"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {rec.severity === 'high' ? (
                      <AlertTriangle className="size-3.5 shrink-0 text-status-alert" />
                    ) : null}
                    <span className="text-[13.5px] font-semibold text-ink">{rec.title}</span>
                    {rec.estimatedMonthlySavingsUsd !== null && rec.estimatedMonthlySavingsUsd > 0 ? (
                      <span
                        title={formatUsdSubtitle(rec.estimatedMonthlySavingsUsd, 0) ?? undefined}
                        className="rounded-md bg-positive-soft px-2 py-0.5 font-mono-tabular text-[11.5px] font-semibold text-positive"
                      >
                        Est. +{fmtMoney(rec.estimatedMonthlySavingsUsd, 0)}/mo
                      </span>
                    ) : null}
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-mid">{rec.detail}</p>
                </div>

                <button
                  type="button"
                  onClick={() => handleRecommendationAction(rec)}
                  className="ledger-btn-secondary shrink-0 text-[12px]"
                >
                  {rec.actionLabel}
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <TraceWaterfallDrawer
        traceId={inspectTraceId}
        onClose={() => setInspectTraceId(null)}
      />
    </div>
  );
}
