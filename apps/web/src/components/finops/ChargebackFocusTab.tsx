import { useState } from 'react';
import type {
  ChargebackReportResponse,
  DisplayCurrency,
  FinOpsDigestPayload,
  ScopeType,
  UsageTimeRange,
} from '@agy/shared';
import {
  FileSpreadsheet,
  Layers,
  Scale,
  Send,
  SlidersHorizontal,
  TrendingDown,
  Wallet,
} from 'lucide-react';
import {
  buildFocusExportCsvUrl,
  sendFinOpsDigest,
} from '../../api/client';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatPercent,
  formatUsdSubtitle,
  pluralize,
} from '../../utils/format';
import { DownloadIcon } from '../icons/ShadcnIcons';
import {
  PrelineEmptyState,
  SegmentedMicroMeter,
} from '../preline/PrelinePrimitives';
import { useToast } from '../ToastProvider';

interface ChargebackFocusTabProps {
  report: ChargebackReportResponse;
  digest: FinOpsDigestPayload | null;
  range: UsageTimeRange;
  month: string | null;
  source: 'all' | 'custom_logs' | 'litellm' | 'antigravity_direct';
  provider: string;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  canSendDigest: boolean;
  canEditPolicy: boolean;
  onOpenScopePolicy: (scopeType: ScopeType, scopeId: string) => void;
  onOpenSettings: () => void;
}

export function ChargebackFocusTab({
  report,
  digest,
  range,
  month,
  source,
  provider,
  displayCurrency,
  exchangeRateToUsd,
  canSendDigest,
  canEditPolicy,
  onOpenScopePolicy,
  onOpenSettings,
}: ChargebackFocusTabProps) {
  const { pushToast } = useToast();
  const [exportingFocus, setExportingFocus] = useState(false);
  const [digestTarget, setDigestTarget] = useState<'all' | 'slack' | 'teams'>('all');
  const [sendingDigest, setSendingDigest] = useState(false);

  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });
  const isUsd = !displayCurrency || displayCurrency === 'USD';

  const { summary, costCenterRows, focusPreview } = report;
  const effectiveCalendarRange: UsageTimeRange =
    month ? 'mtd' : range === 'last_month' ? 'last_month' : 'mtd';
  const wasRollingRange = !month && range !== 'mtd' && range !== 'last_month';
  const effectiveCbScopeType: 'org' | 'bu' | 'team' =
    report.scope.scopeType === 'team'
      ? 'team'
      : report.scope.scopeType === 'bu'
        ? 'bu'
        : 'org';

  async function handleDownloadFocusCsv() {
    setExportingFocus(true);
    try {
      const url = buildFocusExportCsvUrl({
        scopeType: effectiveCbScopeType,
        scopeId: report.scope.scopeId,
        range: effectiveCalendarRange,
        month: month || undefined,
        source,
        provider,
      });
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error(`FOCUS 1.2 export failed (${res.status})`);
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `agy-focus-1.2-${report.scope.scopeType}-${month || range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(dlUrl);
      pushToast({
        variant: 'success',
        title: 'FOCUS 1.2 CSV downloaded',
        description: `${summary.totalFocusRows.toLocaleString('en-US')} normalized FinOps Foundation FOCUS 1.2 rows exported.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'FOCUS export failed',
        description: err instanceof Error ? err.message : 'Unable to export FOCUS 1.2 CSV',
      });
    } finally {
      setExportingFocus(false);
    }
  }

  async function handleSendDigest() {
    setSendingDigest(true);
    try {
      const res = await sendFinOpsDigest({
        target: digestTarget,
        scopeType: effectiveCbScopeType,
        scopeId: report.scope.scopeId,
        range: effectiveCalendarRange,
        month: month || undefined,
      });
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Executive FinOps Digest sent' : 'Partial digest delivery',
        description: res.deliveries.map((d) => `${d.channel}: ${d.message}`).join(' · '),
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Digest delivery failed',
        description: err instanceof Error ? err.message : 'Configure Slack or Teams webhook first',
      });
    } finally {
      setSendingDigest(false);
    }
  }

  const webhookReady = Boolean(digest?.slackConfigured || digest?.teamsConfigured);

  return (
    <div className="space-y-5" data-testid="chargeback-focus-tab">
      {/* Band 1: 4 Preline v5 Finance / Budget-vs-Actuals KPIs */}
      <section
        aria-label="Budget versus actuals summary"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      >
        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Effective budget pool
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-well text-muted">
              <Wallet className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <p
            title={formatUsdSubtitle(summary.totalEffectiveBudgetUsd, 0) ?? undefined}
            className="mt-2.5 text-[24px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
          >
            {fmtMoney(summary.totalEffectiveBudgetUsd, 0)}
          </p>
          <p className="mt-2 text-xs text-muted tabular-nums-strict">
            Base {fmtMoney(summary.totalAllocatedBudgetUsd, 0)} +{' '}
            {fmtMoney(summary.totalTopUpsGrantedUsd, 0)} top-ups
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Actual PAYG spend
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-blue-1 text-plot">
              <Layers className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <p
            title={formatUsdSubtitle(summary.totalActualSpendUsd, 2) ?? undefined}
            className="mt-2.5 text-[24px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
          >
            {fmtMoney(summary.totalActualSpendUsd)}
          </p>
          <p className="mt-2 text-xs text-muted tabular-nums-strict">
            {summary.unallocatedDirectVertexUsd > 0
              ? `Includes ${fmtMoney(summary.unallocatedDirectVertexUsd)} unallocated direct Vertex`
              : '100% attributed to enterprise cost centers'}
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Budget variance (BvA)
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-well text-muted">
              <Scale className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <p
            title={formatUsdSubtitle(summary.netVarianceUsd, 0) ?? undefined}
            className={cn(
              'mt-2.5 text-[24px] leading-tight font-semibold tracking-tight tabular-nums-strict',
              summary.netVarianceUsd <= 0 ? 'text-positive' : 'text-status-alert',
            )}
          >
            {summary.netVarianceUsd <= 0 ? '-' : '+'}
            {fmtMoney(Math.abs(summary.netVarianceUsd), 0)}
          </p>
          <p className="mt-2 text-xs text-muted">
            {summary.netVarianceUsd <= 0 ? 'Under allocated budget' : 'Over base allocation'}
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Stranded allocation
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-well text-muted">
              <TrendingDown className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <p
            title={formatUsdSubtitle(summary.strandedBudgetUsd, 0) ?? undefined}
            className="mt-2.5 text-[24px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
          >
            {fmtMoney(summary.strandedBudgetUsd, 0)}
          </p>
          <p className="mt-2 text-xs text-muted tabular-nums-strict">
            {summary.underUtilizedCount} under-utilized (&lt;25%) · {summary.constrainedCount}{' '}
            constrained (≥90%)
          </p>
        </article>
      </section>

      {/* Band 2: Cost-Center Budget vs. Actual (BvA) Ledger */}
      <section className="preline-card overflow-hidden" data-testid="cost-center-bva-table">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">
                Cost-center showback &amp; chargeback (BvA)
              </h2>
              <span
                data-testid="chargeback-calendar-scope-pill"
                className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid"
              >
                {month
                  ? `Calendar month ${month}`
                  : range === 'last_month'
                    ? 'Previous calendar month'
                    : 'Current calendar month (MTD)'}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted">
              Period {report.billingPeriodStart.slice(0, 10)} to {report.billingPeriodEnd.slice(0, 10)}{' '}
              ({report.timezone}) ·{' '}
              {wasRollingRange
                ? 'BvA always aligns to full calendar months rather than rolling windows.'
                : 'Ready for monthly ERP / Finance close.'}
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-line bg-paper px-2.5 py-0.5 font-mono-tabular text-xs font-medium text-mid">
            {pluralize(costCenterRows.length, 'cost center')}
          </span>
        </div>

        {costCenterRows.length === 0 ? (
          <PrelineEmptyState
            title="No cost centers configured"
            description="Assign Cost Center codes to Business Units under Budgets → Structure to enable ERP showback and chargeback."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px] xl:min-w-0">
              <thead>
                <tr>
                  <th className="ledger-th">Cost Center &amp; BU</th>
                  <th className="ledger-th text-right">Active / Prov.</th>
                  <th className="ledger-th text-right">Effective Cap</th>
                  <th className="ledger-th text-right">Actual PAYG</th>
                  <th className="ledger-th text-right">Variance (BvA)</th>
                  <th className="ledger-th text-right">PAYG vs Seats</th>
                  <th className="ledger-th">Allocation Health</th>
                  {canEditPolicy ? <th className="ledger-th text-right">Action</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {costCenterRows.map((row) => (
                  <tr key={row.costCenter} className="transition-colors hover:bg-surface-hover">
                    <td className="px-3.5 py-3">
                      <div className="font-mono-tabular font-semibold text-ink">
                        {row.costCenter}
                      </div>
                      <div
                        className="max-w-[200px] truncate text-[11.5px] text-muted"
                        title={row.buNames.join(', ')}
                      >
                        {row.buNames.join(', ')}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                      {row.activeUsers} / {row.provisionedUsers}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-ink">
                      {row.utilizationPct === null && row.effectiveBudgetUsd === 0 ? (
                        <span className="rounded-full border border-line bg-well px-2 py-0.5 text-[11px] font-medium text-mid">
                          Uncapped
                        </span>
                      ) : (
                        <>
                          <div title={formatUsdSubtitle(row.effectiveBudgetUsd, 0) ?? undefined}>
                            {fmtMoney(row.effectiveBudgetUsd, 0)}
                          </div>
                          {row.topUpsGrantedUsd > 0 ? (
                            <div className="text-[11px] text-muted">
                              +{fmtMoney(row.topUpsGrantedUsd, 0)} top-up
                            </div>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink">
                      <div title={formatUsdSubtitle(row.actualSpendUsd, 2) ?? undefined}>
                        {fmtMoney(row.actualSpendUsd)}
                      </div>
                      {row.utilizationPct !== null ? (
                        <div className="mt-1 ml-auto flex max-w-[96px] flex-col items-end gap-1">
                          <span className="text-[10.5px] font-normal text-muted">
                            {formatPercent(row.utilizationPct)} used
                          </span>
                          <SegmentedMicroMeter
                            valuePct={row.utilizationPct}
                            segments={8}
                            tone={
                              row.utilizationPct >= 100
                                ? 'blocked'
                                : row.utilizationPct >= 85
                                  ? 'alert'
                                  : 'primary'
                            }
                            className="w-full"
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                      {row.utilizationPct === null && row.effectiveBudgetUsd === 0 ? (
                        <span className="text-muted">—</span>
                      ) : (
                        <span
                          title={formatUsdSubtitle(row.varianceUsd, 0) ?? undefined}
                          className={cn(
                            'font-medium',
                            row.varianceUsd <= 0 ? 'text-positive' : 'text-status-alert',
                          )}
                        >
                          {row.varianceUsd <= 0 ? '-' : '+'}
                          {fmtMoney(Math.abs(row.varianceUsd), 0)}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                      {row.paygVsSeatsSavingsUsd !== null ? (
                        <span
                          title={formatUsdSubtitle(row.paygVsSeatsSavingsUsd, 0) ?? undefined}
                          className={cn(
                            'font-semibold',
                            row.paygVsSeatsSavingsUsd >= 0 ? 'text-positive' : 'text-status-alert',
                          )}
                        >
                          {row.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}
                          {fmtMoney(Math.abs(row.paygVsSeatsSavingsUsd), 0)}
                        </span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium',
                          row.allocationHealth === 'constrained'
                            ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                            : row.allocationHealth === 'under_utilized'
                              ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                              : 'border-status-healthy-border bg-positive-soft text-positive',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'size-1.5 rounded-full',
                            row.allocationHealth === 'constrained'
                              ? 'bg-status-blocked'
                              : row.allocationHealth === 'under_utilized'
                                ? 'bg-status-alert'
                                : 'bg-positive',
                          )}
                        />
                        {row.allocationHealth === 'constrained'
                          ? 'Constrained'
                          : row.allocationHealth === 'under_utilized'
                            ? 'Under-utilized'
                            : 'Balanced'}
                      </span>
                    </td>
                    {canEditPolicy ? (
                      <td className="whitespace-nowrap px-3.5 py-3 text-right">
                        {row.buIds[0] ? (
                          <button
                            type="button"
                            onClick={() => onOpenScopePolicy('bu', row.buIds[0])}
                            className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11.5px] font-medium text-mid transition-colors hover:border-line-strong hover:bg-well hover:text-ink"
                          >
                            <SlidersHorizontal className="size-3" aria-hidden="true" />
                            Cap
                          </button>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Band 3: FOCUS 1.2 Standard Export + Executive FinOps Digest */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* FOCUS 1.2 Export & Preview (Strictly non-clipping 6 columns at 1440px) */}
        <article className="preline-card flex flex-col overflow-hidden lg:col-span-7" data-testid="focus-12-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div className="min-w-0 flex-1">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                <FileSpreadsheet className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">FinOps Foundation FOCUS 1.2 export</span>
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Normalized daily × cost center × model × token SKU (ListCost vs EffectiveCost) for
                BigQuery, Looker, Power BI, and ERP pipelines.
              </p>
            </div>
            <button
              type="button"
              id="btn-download-focus-csv"
              data-testid="btn-download-focus-csv"
              disabled={exportingFocus}
              onClick={() => void handleDownloadFocusCsv()}
              className="ledger-btn-primary h-9 shrink-0 text-xs"
            >
              <DownloadIcon size={14} />
              {exportingFocus ? 'Exporting…' : `Download FOCUS 1.2 (${summary.totalFocusRows})`}
            </button>
          </div>

          {focusPreview.length === 0 ? (
            <PrelineEmptyState
              title="No FOCUS rows in period"
              description="Usage events in the selected range will appear here normalized to FinOps Foundation FOCUS 1.2."
            />
          ) : (
            <div className="flex-1 overflow-x-auto">
              <table className="w-full min-w-[540px] border-collapse text-left text-[11.5px] lg:min-w-0 lg:table-fixed">
                <thead>
                  <tr>
                    <th className="ledger-th w-[15%] px-2.5 py-2.5" title="Charge Date">
                      Date
                    </th>
                    <th className="ledger-th w-[17%] px-2.5 py-2.5" title="SubAccount (Business Unit)">
                      BU
                    </th>
                    <th className="ledger-th w-[26%] px-2.5 py-2.5" title="SkuPriceId">
                      SKU
                    </th>
                    <th className="ledger-th w-[13%] px-2.5 py-2.5 text-right" title="Pricing Quantity (1M tokens)">
                      Qty
                    </th>
                    <th className="ledger-th w-[14%] px-2.5 py-2.5 text-right" title="ListCost (USD)">
                      List
                    </th>
                    <th className="ledger-th w-[15%] px-2.5 py-2.5 text-right" title="EffectiveCost (USD)">
                      Effective
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line font-mono-tabular">
                  {focusPreview.slice(0, 8).map((r, idx) => (
                    <tr
                      key={`${r.ChargePeriodStart}-${r.SkuPriceId}-${idx}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="truncate whitespace-nowrap px-2.5 py-2.5 tabular-nums text-mid">
                        {r.ChargePeriodStart.slice(0, 10)}
                      </td>
                      <td className="px-2.5 py-2.5 font-sans text-ink">
                        <div className="truncate" title={r.SubAccountName}>
                          {r.SubAccountName}
                        </div>
                      </td>
                      <td className="px-2.5 py-2.5 text-mid">
                        <div className="truncate" title={r.SkuPriceId}>
                          {r.SkuPriceId}
                        </div>
                      </td>
                      <td className="truncate whitespace-nowrap px-2.5 py-2.5 text-right tabular-nums text-mid">
                        {r.PricingQuantity.toFixed(4)}
                      </td>
                      <td
                        title={formatUsdSubtitle(r.ListCost, 4) ?? undefined}
                        className="truncate whitespace-nowrap px-2.5 py-2.5 text-right tabular-nums text-muted"
                      >
                        {fmtMoney(r.ListCost, isUsd ? 4 : undefined)}
                      </td>
                      <td
                        title={formatUsdSubtitle(r.EffectiveCost, 4) ?? undefined}
                        className="truncate whitespace-nowrap px-2.5 py-2.5 text-right font-semibold tabular-nums text-ink"
                      >
                        {fmtMoney(r.EffectiveCost, isUsd ? 4 : undefined)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>

        {/* Executive FinOps Digest Preview & Send */}
        <article
          className="preline-card flex flex-col justify-between p-5 lg:col-span-5"
          data-testid="finops-digest-card"
        >
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">Executive FinOps digest</h2>
              <span className="rounded-full border border-line bg-well px-2.5 py-0.5 text-[11px] font-medium text-mid">
                Slack / Teams
              </span>
            </div>
            <p className="mt-1 text-xs text-muted">
              Concise weekly briefing for Finance and Engineering leadership.
            </p>

            {digest ? (
              <div className="mt-4 space-y-2.5 rounded-xl border border-line bg-paper p-4 text-xs">
                <p className="font-semibold text-ink">
                  {digest.scopeName} · {digest.periodLabel}
                </p>
                <ul className="space-y-1.5 text-mid tabular-nums-strict">
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-plot" aria-hidden="true" />
                    <span>
                      MTD Spend:{' '}
                      <strong className="text-ink">{fmtMoney(digest.mtdSpendUsd)}</strong>
                      {digest.effectiveBudgetUsd
                        ? ` / ${fmtMoney(digest.effectiveBudgetUsd, 0)} (${digest.utilizationPct?.toFixed(0)}%)`
                        : ''}{' '}
                      · EOM{' '}
                      <strong className="text-ink">{fmtMoney(digest.projectedEomUsd, 0)}</strong>
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-teal" aria-hidden="true" />
                    <span>
                      Savings: Cache{' '}
                      <strong className="text-positive">
                        {fmtMoney(digest.cacheSavingsUsd)}
                      </strong>{' '}
                      + Downgrade{' '}
                      <strong className="text-positive">
                        {fmtMoney(digest.downgradeSavingsUsd)}
                      </strong>
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-blue-3" aria-hidden="true" />
                    <span>
                      Adoption:{' '}
                      <strong className="text-ink">
                        {digest.activeUsersCount}/{digest.provisionedUsersCount}
                      </strong>{' '}
                      active · Top-ups:{' '}
                      <strong className="text-ink">{digest.pendingTopupsCount}</strong> · Bursts:{' '}
                      <strong className="text-ink">{digest.runawayBurstsCount}</strong>
                    </span>
                  </li>
                  {digest.topMovers.length > 0 ? (
                    <li className="flex items-start gap-2">
                      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-previous" aria-hidden="true" />
                      <span>
                        Top drivers:{' '}
                        {digest.topMovers
                          .map((m) => `${m.label} (${fmtMoney(m.spendUsd)})`)
                          .join(', ')}
                      </span>
                    </li>
                  ) : null}
                  {digest.topRecommendation ? (
                    <li className="flex items-start gap-2 text-ink">
                      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-plot" aria-hidden="true" />
                      <span>
                        Next action: <strong>{digest.topRecommendation.title}</strong>
                      </span>
                    </li>
                  ) : null}
                </ul>
              </div>
            ) : (
              <div className="mt-4 rounded-xl border border-line bg-paper p-5 text-xs text-muted">
                Loading digest preview…
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
            {!webhookReady ? (
              <>
                <span className="text-xs text-muted">No webhook configured yet.</span>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="text-xs font-medium text-plot hover:underline"
                >
                  Configure Slack / Teams →
                </button>
              </>
            ) : canSendDigest ? (
              <>
                <select
                  aria-label="Digest channel"
                  value={digestTarget}
                  onChange={(e) => setDigestTarget(e.target.value as 'all' | 'slack' | 'teams')}
                  className="h-9 rounded-lg border border-line bg-card px-2.5 text-xs text-ink focus:border-plot focus:outline-none"
                >
                  <option value="all">All configured</option>
                  {digest?.slackConfigured ? <option value="slack">Slack only</option> : null}
                  {digest?.teamsConfigured ? <option value="teams">Teams only</option> : null}
                </select>
                <button
                  type="button"
                  id="btn-send-finops-digest"
                  disabled={sendingDigest}
                  onClick={() => void handleSendDigest()}
                  className="ledger-btn-primary h-9 text-xs"
                >
                  <Send className="size-3.5" aria-hidden="true" />
                  {sendingDigest ? 'Sending…' : 'Send digest now'}
                </button>
              </>
            ) : (
              <span className="text-xs text-muted">
                Org/BU Admins can deliver digests to Slack &amp; Teams.
              </span>
            )}
          </div>
        </article>
      </section>
    </div>
  );
}
