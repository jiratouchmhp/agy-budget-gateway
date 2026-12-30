import { useState } from 'react';
import { describeBillShare, describeBudgets, describeVendorMix, type ChargebackReportResponse, type SeriesResponse } from '@agy/shared';
import { ChartNoAxesColumn, ChartPie, Cpu } from 'lucide-react';
import { Link } from '../../router';
import { formatProviderLabel } from '../../utils/format';
import { Figure, KeyList, Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { CapMeter, Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { SERIES_COLORS, colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { linkClass } from '../ui/Page';
import { DonutChart, formatPercentWhole } from '../viz';
import {
  formatChargebackMoney,
  resolveChargebackRemaining,
  type ChargebackCurrencyOverride,
  type ChargebackRemainingSummary,
  type ChargebackReportWithMeta,
  type CostCentre,
} from './costCentres';

const FIRST = 5;

/** One bar per cost centre: spent, what is left, and where it will likely end. */
export function BudgetCard({
  rows,
  report,
  finished,
  loading,
  currencyOverride,
  remainingSummary,
}: {
  rows: readonly CostCentre[];
  report: ChargebackReportResponse;
  finished: boolean;
  loading: boolean;
  currencyOverride?: ChargebackCurrencyOverride | null;
  remainingSummary?: ChargebackRemainingSummary;
}) {
  const [all, setAll] = useState(false);
  const extReport = report as ChargebackReportWithMeta;
  const { summary: s } = extReport;
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const fallbackScopeType =
    report.scope.scopeType === 'org' ? 'org' : report.scope.scopeType === 'bu' ? 'bu' : 'team';
  const remaining = remainingSummary ?? resolveChargebackRemaining(extReport, fallbackScopeType);
  const left = remaining.remainingUsd;
  const budgetsReflectCurrentConfig = Boolean(extReport.budgetsReflectCurrentConfig);
  const used = (r: CostCentre) => (r.budgetUsd ? Math.max(r.spentUsd, r.likelyUsd ?? 0) / r.budgetUsd : 0);
  // With many cost centres the ones closest to their budget come first. A few stay in their usual order.
  const sorted = rows.length > FIRST ? [...rows].sort((a, b) => used(b) - used(a)) : rows;
  const shown = all ? sorted : sorted.slice(0, FIRST);
  const likely = !finished && rows.some((r) => r.likelyUsd !== null && r.budgetUsd && r.likelyUsd / r.budgetUsd >= 0.01);
  return (
    <Card
      span={7}
      wide
      icon={ChartNoAxesColumn}
      title="Budgets"
      finding={loading ? null : describeBudgets(rows)}
      info="Filled bars show current spend against allocated budget; markers indicate projected month-end spend."
    >
      {rows.length === 0 ? (
        <EmptyArt
          size="sm"
          title="No cost centers yet"
          detail="Assign cost center codes to business units in Units & teams to allocate monthly spend."
          action={
            <Link to={{ page: 'organization' }} className="ledger-btn-secondary ledger-btn-sm">
              Add cost center codes
            </Link>
          }
        />
      ) : (
        <>
          <ul className="grid gap-4">
            {shown.map((r) => (
              <li key={r.id}>
                <p className="mb-2 flex flex-wrap items-baseline gap-x-2.5">
                  <span className="text-small font-semibold text-ink">{r.name}</span>
                  {r.code ? <span className="text-caption text-muted">{r.code}</span> : null}
                  <span className="ml-auto text-small whitespace-nowrap text-mid">
                    <strong className="font-mono-tabular font-semibold text-ink">{fmt(r.spentUsd)}</strong>{' '}
                    {r.budgetUsd === null ? 'uncapped' : `of ${fmt(r.budgetUsd)}`}
                  </span>
                </p>
                <CapMeter
                  size="lg"
                  label={r.name}
                  thresholds={null}
                  color={r.budgetUsd !== null && r.spentUsd > r.budgetUsd ? 'var(--bad-fill)' : r.color}
                  usedPct={r.budgetUsd ? (100 * r.spentUsd) / r.budgetUsd : null}
                  projectedPct={r.budgetUsd && r.likelyUsd !== null && !finished ? (100 * r.likelyUsd) / r.budgetUsd : null}
                />
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <Legend
              items={[
                { label: 'Spent', color: 'var(--viz-1)' },
                { label: 'Remaining', color: 'var(--line-strong)' },
                ...(likely ? [{ label: 'Projected month-end', color: 'var(--secondary-ink)' }] : []),
              ]}
            />
            {rows.length > FIRST ? (
              <button type="button" onClick={() => setAll((v) => !v)} className={`${linkClass} text-small`}>
                {all ? 'Show fewer' : `Show all ${rows.length}`}
              </button>
            ) : null}
          </div>
          <div className="mt-auto grid grid-cols-1 gap-2.5 pt-4 sm:grid-cols-3">
            <Figure
              label={budgetsReflectCurrentConfig ? 'Budget (as set today)' : 'Budget'}
              value={fmt(s.totalEffectiveBudgetUsd)}
              note={s.totalTopUpsGrantedUsd > 0 ? `+${fmt(s.totalTopUpsGrantedUsd)} top-ups` : 'Base allocation only'}
            />
            <Figure
              label={!remaining.hasRemaining ? 'Remaining' : left >= 0 ? 'Remaining' : 'Over budget'}
              value={!remaining.hasRemaining ? 'Uncapped' : fmt(Math.abs(left))}
              tone={!remaining.hasRemaining ? 'plain' : left >= 0 ? 'good' : 'bad'}
              note={
                remaining.buCapsExceedOrgCap && remaining.orgCapUsd !== null
                  ? `Capped by ${fmt(remaining.orgCapUsd)} organization cap`
                  : remaining.orgCapUsd !== null && s.totalEffectiveBudgetUsd === 0
                    ? `Of ${fmt(remaining.orgCapUsd)} organization cap`
                    : undefined
              }
            />
            <Figure
              label="Underutilized budget"
              value={s.underUtilizedCount > 0 ? fmt(s.strandedBudgetUsd) : 'None'}
              note={`${s.underUtilizedCount} under 25% · ${s.constrainedCount} near limit`}
            />
          </div>
        </>
      )}
    </Card>
  );
}

/** Who carries how much of the bill. The parts add up to the total of the month. */
export function ShareCard({
  rows,
  report,
  series,
  scopeType,
  monthName,
  currencyOverride,
}: {
  rows: readonly CostCentre[];
  report: ChargebackReportResponse;
  series: Request<SeriesResponse>;
  scopeType: 'org' | 'bu' | 'team';
  monthName: string;
  currencyOverride?: ChargebackCurrencyOverride | null;
}) {
  useColorVersion();
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const total = report.summary.totalActualSpendUsd;
  // A unit or a team is one cost centre, so its bill is split over its teams or people instead.
  const below = scopeType === 'org' ? [] : (series.data?.vendorsByChild ?? []).filter((c) => c.totalUsd > 0);
  const split = below.length > 1;
  const sorted = (
    split
      ? below.map((c) => ({
          id: c.scopeId,
          name: c.scopeName,
          code: null as string | null,
          spentUsd: c.totalUsd,
          color: scopeType === 'bu' ? colorFor('team', c.scopeId) : '',
        }))
      : rows.filter((r) => r.spentUsd > 0)
  )
    .slice()
    .sort((a, b) => b.spentUsd - a.spentUsd);
  const most = split ? SERIES_COLORS.length : FIRST;
  const few = sorted.length <= most + (split ? 0 : 1);
  const parts = (few ? sorted : sorted.slice(0, most)).map((r, i) => ({
    id: r.id,
    name: r.name,
    note: r.code ?? r.name,
    value: r.spentUsd,
    color: r.color || SERIES_COLORS[i],
  }));
  if (!few) {
    const rest = sorted.slice(most);
    parts.push({ id: 'rest', name: 'All others', note: `${rest.length} others`, value: rest.reduce((n, r) => n + r.spentUsd, 0), color: split ? 'var(--viz-0)' : 'var(--heat-2)' });
  }
  const realUnallocated = !split ? (report.summary.unallocatedDirectVertexUsd ?? 0) : 0;
  const splitGap = split ? total - sorted.reduce((n, r) => n + r.spentUsd, 0) : 0;
  const without = split ? (splitGap > Math.max(0.02, 0.005 * sorted.length) ? splitGap : 0) : realUnallocated;
  if (without > 0.005) {
    parts.push({
      id: 'without',
      name: split ? 'Others' : 'No cost center',
      note: split ? 'Others' : 'No cost center',
      value: without,
      color: 'var(--viz-0)',
    });
  }
  const forFinding = [
    ...sorted.map((r) => ({ name: r.name, usd: r.spentUsd })),
    ...(without > 0.005 ? [{ name: split ? 'Others' : 'No cost center', usd: without }] : []),
  ];
  const text = fmt(total);
  return (
    <Card span={5} wide icon={ChartPie} title="Spend by cost center" finding={describeBillShare(forFinding)}>
      {parts.length === 0 ? (
        <EmptyArt size="sm" title="No spend this month" detail="Cost center spend allocation appears once requests are recorded." />
      ) : (
        <div className="flex flex-1 flex-wrap items-center gap-x-5 gap-y-4">
          <div className="w-[176px] shrink-0 max-sm:mx-auto">
            <DonutChart
              label="Spend by cost center"
              height={176}
              thickness={22}
              format={fmt}
              parts={parts.map((p) => ({ id: p.id, label: p.name, value: p.value, color: p.color }))}
              centre={
                <>
                  <span className="text-title font-semibold">{text}</span>
                  <span className="text-caption text-muted">in {monthName}</span>
                </>
              }
            />
          </div>
          <KeyList
            className="min-w-[170px] flex-1"
            rows={parts.map((p) => ({ id: p.id, color: p.color, label: formatPercentWhole((100 * p.value) / total), note: p.note, value: fmt(p.value) }))}
          />
        </div>
      )}
    </Card>
  );
}

const MOST = 8;
const TITLES = { org: 'Providers by business unit', bu: 'Providers by team', team: 'Providers by user' } as const;

/** Providers behind the spend of each business unit, team, or user. */
export function VendorCard({
  series,
  scopeType,
  currencyOverride,
}: {
  series: Request<SeriesResponse>;
  scopeType: 'org' | 'bu' | 'team';
  currencyOverride?: ChargebackCurrencyOverride | null;
}) {
  const fmt = (usd: number) => formatChargebackMoney(usd, currencyOverride);
  const rows = [...(series.data?.vendorsByChild ?? [])].filter((r) => r.totalUsd > 0).sort((a, b) => b.totalUsd - a.totalUsd);
  const most = rows[0]?.totalUsd ?? 0;
  const spendByVendor = new Map<string, number>();
  for (const v of rows.flatMap((r) => r.vendors)) spendByVendor.set(v.provider, (spendByVendor.get(v.provider) ?? 0) + v.usd);
  const vendors = [...spendByVendor].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  return (
    <Card
      icon={Cpu}
      title={TITLES[scopeType]}
      finding={describeVendorMix(rows.map((r) => ({ name: r.scopeName, totalUsd: r.totalUsd, vendors: r.vendors })))}
      action={
        <Link to={{ page: 'costs' }} className={linkClass}>
          View costs
        </Link>
      }
    >
      <Loaded request={series} what="Providers" height={150}>
        {() =>
          rows.length === 0 ? (
            <EmptyArt size="sm" title="No provider spend this month" detail="Provider breakdown appears once model requests are recorded." />
          ) : (
            <>
              {(() => {
                const shown = rows.slice(0, MOST);
                // When spend is heavily skewed (e.g. $1,202 vs $9.95 on a team), scale bars to 100%
                // so every row's vendor mix stays readable while dollar totals sit on the right.
                const skewed = most > 0 && shown.some((r) => r.totalUsd / most < 0.15);
                return (
                  <ul className="grid gap-3.5">
                    {shown.map((r) => (
                      <li key={r.scopeId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 sm:grid-cols-[190px_minmax(0,1fr)_72px]">
                        <span className="truncate text-small font-semibold text-ink" title={r.scopeName}>
                          {r.scopeName}
                        </span>
                        <span className="col-span-2 row-start-2 sm:col-span-1 sm:col-start-2 sm:row-start-1">
                          <span className="block" style={{ width: skewed ? '100%' : `${Math.max(15, (100 * r.totalUsd) / most)}%` }}>
                            <SplitBar
                              height={26}
                              label={r.scopeName}
                              parts={vendors
                                .map((id) => {
                                  const usd = r.vendors.find((v) => v.provider === id)?.usd ?? 0;
                                  return { id, label: formatProviderLabel(id), value: usd, color: colorFor('vendor', id), display: fmt(usd) };
                                })
                                .filter((p) => p.value > 0 && (r.vendors.length <= 1 || r.totalUsd <= 0 || p.value / r.totalUsd >= 0.01))}
                            />
                          </span>
                        </span>
                        <span className="text-right font-mono-tabular text-small font-semibold text-ink">{fmt(r.totalUsd)}</span>
                      </li>
                    ))}
                  </ul>
                );
              })()}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <Legend items={vendors.map((id) => ({ label: formatProviderLabel(id), color: colorFor('vendor', id) }))} />
                {rows.length > MOST ? (
                  <span className="text-small text-muted">
                    Top {MOST} of {rows.length}
                  </span>
                ) : null}
              </div>
            </>
          )
        }
      </Loaded>
    </Card>
  );
}
