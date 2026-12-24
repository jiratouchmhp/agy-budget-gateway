import { useMemo } from 'react';
import { Building2, Clock, Cpu, Laptop, Layers } from 'lucide-react';
import {
  describeApps,
  describeTokenCost,
  describeVendors,
  describeWhoUsedIt,
  describeWorkHours,
  type HourlyDemandPoint,
  type ModelUsageRow,
  type SurfaceUsageRow,
  type TokenCostBreakdown,
} from '@agy/shared';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { formatProviderLabel } from '../../utils/format';
import { BarList, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { NEUTRAL_COLOR, SERIES_COLORS, colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face, VendorMark } from '../ui/Face';
import { LoadError, Skeleton } from '../ui/Page';
import { ColumnChart, DonutChart, GaugeChart, HourGrid, formatCount, formatMoney } from '../viz';
import { TOKEN_KINDS } from './CostChartCard';
import { formatClientSurfaceLabel, formatMoneyRequest, formatShare, formatTokenCount, parseProviderFilter } from './costsUtils';
import type { SeriesState } from './hooks';
import type { Limits } from './periods';
import { ShareList, type ShareRow } from './parts';

const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** Tokens beside cost, because the two are split very differently. */
export function TokenCostCard({ summary }: { summary: TokenCostBreakdown }) {
  const kinds = TOKEN_KINDS.map((k) => ({ ...k, color: colorFor('kind', k.id), tokenCount: summary[k.tokens], cost: summary[k.usd] }));
  const shown = kinds.filter((k) => k.tokenCount > 0 || k.cost > 0);
  const rows = [
    { name: 'Tokens', parts: shown.map((k) => ({ ...k, value: k.tokenCount, display: formatTokenCount(k.tokenCount) })) },
    { name: 'Cost', parts: shown.map((k) => ({ ...k, value: k.cost, display: formatMoney(k.cost) })) },
  ];
  return (
    <Card
      span={7}
      icon={Layers}
      title="Token mix"
      finding={describeTokenCost(summary)}
      info="New input is what the model reads for the first time. Input from the cache was read before and costs much less. Output is the answer, and reasoning is what the model works out before it."
      testId="costs-token-mix"
    >
      {shown.length === 0 ? (
        <EmptyArt size="sm" title="No tokens in this period" />
      ) : (
        <>
          <div className="space-y-3">
            {rows.map((row) => {
              const all = total(row.parts.map((p) => p.value));
              const parts = row.parts.filter((p) => p.value > 0);
              return (
                <div key={row.name} className="flex items-start gap-3.5">
                  <span className="w-[52px] shrink-0 pt-1.5 text-small text-mid">{row.name}</span>
                  <div className="min-w-0 flex-1">
                    <SplitBar label={row.name} height={30} parts={parts} />
                    <div aria-hidden="true" className="mt-1 flex gap-[3px]">
                      {parts.map((p) => {
                        const pct = all > 0 ? (100 * p.value) / all : 0;
                        return (
                          <span key={p.id} style={{ flex: `${pct / 100} 1 0` }} className="min-w-[3px] overflow-visible font-mono-tabular text-caption whitespace-nowrap text-muted">
                            {pct >= 7 ? formatShare(pct) : ''}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          <dl className="mt-auto grid grid-cols-2 gap-x-4 gap-y-3 pt-4 sm:grid-cols-4">
            {shown.map((k) => (
              <div key={k.id} className="min-w-0">
                <dt className="flex items-center gap-1.5 text-small text-mid">
                  <span aria-hidden="true" style={{ background: k.color }} className="size-[9px] shrink-0 rounded-[3px]" />
                  {k.label}
                </dt>
                <dd className="mt-0.5 font-mono-tabular text-small whitespace-nowrap">
                  <span className="font-semibold text-ink">{formatMoney(k.cost)}</span>{' '}
                  <span className="ml-1.5 text-caption text-muted">{formatTokenCount(k.tokenCount)}</span>
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </Card>
  );
}

/** Spend by client app. Choosing one filters the page. */
export function AppsCard({ rows, picked, onPick }: { rows: readonly SurfaceUsageRow[]; picked: string | null; onPick: (app: string) => void }) {
  const apps = useMemo(() => {
    const sorted = [...rows].filter((r) => r.totalUsd > 0 || r.requestCount > 0).sort((a, b) => b.totalUsd - a.totalUsd);
    const main = sorted.slice(0, sorted.length > 5 ? 4 : 5);
    const rest = sorted.slice(main.length);
    const rawApps = [
      ...main.map((r, i) => ({ id: r.clientSurface, label: formatClientSurfaceLabel(r.clientSurface), value: r.totalUsd, color: SERIES_COLORS[i] ?? NEUTRAL_COLOR, fixed: false })),
      ...(rest.length > 0 ? [{ id: 'rest', label: `${rest.length} other apps`, value: total(rest.map((r) => r.totalUsd)), color: NEUTRAL_COLOR, fixed: true }] : []),
    ];
    const totalUsd = total(rawApps.map((a) => a.value));
    const fmt = totalUsd > 0 && totalUsd < 0.1 ? formatMoneyRequest : formatMoney;
    return rawApps.map((a) => ({ ...a, display: fmt(a.value) }));
  }, [rows]);
  const spend = total(apps.map((a) => a.value));
  return (
    <Card span={5} icon={Laptop} title="Apps" finding={describeApps(apps)} testId="costs-apps">
      {spend <= 0 ? (
        <EmptyArt size="sm" title="No spend by app yet" />
      ) : (
        <div className="@container my-auto">
          <div className="flex flex-col items-center gap-5 @sm:flex-row">
            <div className="w-[150px] shrink-0">
              <DonutChart
                label="Spend by app"
                height={150}
                parts={apps}
                centre={
                  <span className="text-center">
                    <span className="block text-title font-semibold text-ink">{formatShare((100 * apps[0].value) / spend)}</span>
                    <span className="block max-w-[84px] truncate text-caption text-muted">{apps[0].label.replace(/^Antigravity /, '')}</span>
                  </span>
                }
              />
            </div>
            <ShareList rows={apps} picked={picked} onPick={onPick} className="w-full flex-1" />
          </div>
        </div>
      )}
    </Card>
  );
}

/** Spend by vendor. Choosing one filters the page. */
export function VendorsCard({ rows, picked, onPick }: { rows: readonly ModelUsageRow[]; picked: string | null; onPick: (provider: string) => void }) {
  const vendors = useMemo(() => {
    const byVendor = new Map<string, number>();
    for (const r of rows) byVendor.set(r.provider, (byVendor.get(r.provider) ?? 0) + r.totalUsd);
    return [...byVendor]
      .filter(([, usd]) => usd > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([provider, usd]) => ({ id: provider, label: formatProviderLabel(provider), value: usd, color: colorFor('vendor', provider), display: formatMoney(usd) }));
  }, [rows]);
  const spend = total(vendors.map((v) => v.value));
  // With one or two vendors there is room for what was used from them.
  const models = [...rows].filter((m) => m.totalUsd > 0).sort((a, b) => b.totalUsd - a.totalUsd).slice(0, 4);
  const lines: ShareRow[] = vendors.map((v) => ({ ...v, right: formatShare((100 * v.value) / spend), mark: <VendorMark provider={v.id as ModelUsageRow['provider']} />, fixed: parseProviderFilter(v.id) === 'all' }));
  return (
    <Card span={5} icon={Cpu} title="Vendors" finding={describeVendors(vendors)} testId="costs-vendors">
      {vendors.length === 0 ? (
        <EmptyArt size="sm" title="No spend by vendor yet" />
      ) : (
        <>
          <SplitBar label="Spend by vendor" parts={vendors} />
          <ShareList rows={lines} picked={picked} onPick={onPick} className={vendors.length > 2 ? 'mt-2 grid flex-1 auto-rows-fr' : 'mt-2'} />
          {vendors.length <= 2 ? (
            <BarList
              className="mt-3 border-t border-line pt-3"
              label="Models"
              items={models.map((m) => ({ id: m.modelId, label: m.displayName, value: m.totalUsd, display: formatMoney(m.totalUsd), color: colorFor('vendor', m.provider) }))}
            />
          ) : null}
        </>
      )}
    </Card>
  );
}

/** The same hours where the reader is, when the organization uses another time zone. */
function readerPlace(timezone: string): { offsetHours: number; place: string } | null {
  try {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const now = new Date();
    const minutes = (timeZone: string) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(now);
      const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
      return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour') % 24, part('minute')) / 60_000;
    };
    const offsetHours = (minutes(here) - minutes(timezone)) / 60;
    if (!here || !here.includes('/') || !Number.isInteger(offsetHours) || offsetHours === 0) return null;
    return { offsetHours, place: here.split('/').pop()!.replace(/_/g, ' ') };
  } catch {
    return null;
  }
}

/** Requests by weekday and hour. With a filter on only the hours are known, so those become columns. */
export function HoursCard({ state, filtered, hourly, timezone }: { state: SeriesState; filtered: boolean; hourly: readonly HourlyDemandPoint[]; timezone: string }) {
  const week = state.data?.weekHours;
  const grid = week?.grid;
  const zone = week?.timezone ?? timezone;
  const weekends = (state.data?.days ?? []).some((d) => [0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));
  const finding = grid ? describeWorkHours(grid, zone, readerPlace(zone), weekends) : null;
  const byHour = Array.from({ length: 24 }, (_, h) => hourly.find((p) => p.hour === h)?.requests ?? 0);
  return (
    <Card span={7} icon={Clock} title="Work hours" finding={finding} testId="costs-hours">
      {filtered ? (
        total(byHour) === 0 ? (
          <EmptyArt size="sm" title="No requests with these filters" />
        ) : (
          <ColumnChart
            label="Requests by hour"
            height={206}
            format={formatCount}
            x={byHour.map((_, h) => `${String(h).padStart(2, '0')}:00`)}
            series={[{ id: 'requests', label: 'Requests', color: 'var(--viz-1)', values: byHour }]}
            mutedIndexes={byHour.flatMap((_, h) => (h < 9 || h >= 17 ? [h] : []))}
          />
        )
      ) : state.error || (state.data && !grid) ? (
        <LoadError what="Requests by hour" detail={state.error} onRetry={state.retry} />
      ) : !grid ? (
        <Skeleton className="h-[214px] w-full" />
      ) : total(grid.flat()) === 0 ? (
        <EmptyArt size="sm" title="No requests in this period" />
      ) : (
        <HourGrid
          label="Requests by weekday and hour"
          height={214}
          grid={grid}
          timezone={zone}
          table={{
            columns: [
              { label: 'Day' },
              { label: '9:00 to 17:00', align: 'right' },
              { label: 'Other hours', align: 'right' },
              { label: 'Total', align: 'right' },
            ],
            rows: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day, d) => {
              const row = grid[d] ?? [];
              const office = row.slice(9, 17).reduce((a, b) => a + b, 0);
              const all = row.reduce((a, b) => a + b, 0);
              return [day, formatCount(office), formatCount(all - office), formatCount(all)];
            }),
          }}
        />
      )}
    </Card>
  );
}

/** Who sent the few requests there are, and how far the cap still is. Only for a new installation. */
export function WhoUsedItCard({ data, limits, showCap }: { data: ExtendedTokenUsageAnalyticsResponse; limits: Limits; showCap: boolean }) {
  useColorVersion();
  const rows = (data.byChildScope ?? []).filter((r) => r.requestCount > 0).sort((a, b) => b.requestCount - a.requestCount);
  const items = rows.slice(0, 5).map((r) => ({
    id: r.scopeId,
    label: r.scopeName,
    value: r.requestCount,
    display: `${formatCount(r.requestCount)} ${r.requestCount === 1 ? 'request' : 'requests'}`,
    color: r.scopeType === 'user' ? undefined : colorFor('unit', r.scopeId),
    icon: r.scopeType === 'user' ? <Face name={r.scopeName} size={22} /> : undefined,
  }));
  const cap = data.scope.effectiveLimitUsd ?? 0;
  const usedPct = cap > 0 ? (100 * data.summary.totalUsd) / cap : 0;
  return (
    <Card span={4} icon={Building2} title="Who used it" finding={describeWhoUsedIt(items, data.summary.requestCount)} testId="costs-who">
      {items.length === 0 ? <EmptyArt size="sm" title="No requests yet" /> : <BarList items={items} label="Requests" />}
      {showCap ? (
        <div className="mt-auto border-t border-line pt-4">
          {usedPct < 25 ? (
            <div className="space-y-1 text-small">
              <p className="text-mid">Budget used this month</p>
              <p className="font-mono-tabular text-body font-semibold text-ink">
                {formatMoney(data.summary.totalUsd)} of {formatMoney(cap)}{' '}
                <span className="font-normal text-mid">({formatShare(usedPct)})</span>
              </p>
            </div>
          ) : (
            <GaugeChart
              label="Budget used"
              height={150}
              value={usedPct}
              marks={[{ value: limits.warn }, { value: limits.cheaper }]}
              centre={
                <span className="text-center">
                  <span className="block text-title font-semibold text-ink">{formatMoney(data.summary.totalUsd)}</span>
                  <span className="block text-caption text-muted">of {formatMoney(cap)}</span>
                </span>
              }
            />
          )}
          {data.forecast && data.forecast.projectedEomUsd > 0 ? (
            <p className={usedPct < 25 ? 'mt-1.5 text-small text-mid' : 'mt-2 text-center text-small text-mid'}>
              Likely <b className="font-semibold text-ink">{formatMoney(data.forecast.projectedEomUsd)}</b> at month end
            </p>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
