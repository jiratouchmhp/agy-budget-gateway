import { useMemo, useState } from 'react';
import {
  formatClientSurfaceLabel,
  formatMs,
  type DeepDiveReliabilityResponse,
  type ModelReliabilityRow,
  type SurfaceReliabilityRow,
} from '@agy/shared';
import { ServerCrash } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatPercent, formatProviderLabel } from '../../utils/format';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import { formatCount } from '../viz';
import { formatAvailabilityPct } from './ReliabilityDeepDiveCards';

export type BreakdownTab = 'models' | 'surfaces';
export type ProviderOriginFilter = 'all' | 'vertex' | 'partner';
export type ReliabilitySortKey = 'errors' | 'availability' | 'requests' | 'p50' | 'p95' | 'p99';

/** True when a model is a first-party Google Vertex AI model rather than a third-party partner model. */
export function isVertexFirstPartyProvider(provider: string): boolean {
  return (provider ?? '').trim().toLowerCase() === 'google';
}

function availabilityTone(availabilityPct: number, targetPct: number): Tone {
  if (availabilityPct >= targetPct) return 'good';
  if (availabilityPct >= targetPct - 1) return 'warn';
  return 'bad';
}

function tailToneClass(ms: number | null): string {
  if (ms === null) return 'text-muted';
  if (ms >= 10_000) return 'text-bad font-semibold';
  if (ms >= 5_000) return 'text-warn font-semibold';
  return 'text-ink font-semibold';
}

export function sortModelReliabilityRows(
  rows: readonly ModelReliabilityRow[],
  sortKey: ReliabilitySortKey,
  dir: 'asc' | 'desc',
): ModelReliabilityRow[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    let diff = 0;
    switch (sortKey) {
      case 'errors':
        diff = a.error5xxCount - b.error5xxCount || a.errorRatePct - b.errorRatePct;
        break;
      case 'availability':
        diff = a.availabilityPct - b.availabilityPct;
        break;
      case 'requests':
        diff = a.requestCount - b.requestCount;
        break;
      case 'p50':
        diff = (a.p50LatencyMs ?? -1) - (b.p50LatencyMs ?? -1);
        break;
      case 'p95':
        diff = (a.p95LatencyMs ?? -1) - (b.p95LatencyMs ?? -1);
        break;
      case 'p99':
        diff = (a.p99LatencyMs ?? -1) - (b.p99LatencyMs ?? -1);
        break;
    }
    if (diff !== 0) return diff * mult;
    return (b.p99LatencyMs ?? 0) - (a.p99LatencyMs ?? 0) || b.requestCount - a.requestCount;
  });
}

export function sortSurfaceReliabilityRows(
  rows: readonly SurfaceReliabilityRow[],
  sortKey: ReliabilitySortKey,
  dir: 'asc' | 'desc',
): SurfaceReliabilityRow[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    let diff = 0;
    switch (sortKey) {
      case 'errors':
        diff = a.errorRatePct - b.errorRatePct;
        break;
      case 'availability':
        diff = a.availabilityPct - b.availabilityPct;
        break;
      case 'requests':
        diff = a.requestCount - b.requestCount;
        break;
      case 'p50':
        diff = (a.p50LatencyMs ?? -1) - (b.p50LatencyMs ?? -1);
        break;
      case 'p95':
        diff = (a.p95LatencyMs ?? -1) - (b.p95LatencyMs ?? -1);
        break;
      case 'p99':
        diff = (a.p99LatencyMs ?? -1) - (b.p99LatencyMs ?? -1);
        break;
    }
    if (diff !== 0) return diff * mult;
    return (b.p99LatencyMs ?? 0) - (a.p99LatencyMs ?? 0) || b.requestCount - a.requestCount;
  });
}

function TailLatencyCell({ ms, peakMs }: { ms: number | null; peakMs: number }) {
  if (ms === null) return <span className="text-muted">—</span>;
  const pct = peakMs > 0 ? Math.max(4, Math.min(100, (100 * ms) / peakMs)) : 0;
  const fill =
    ms >= 10_000 ? 'var(--bad-fill)' : ms >= 5_000 ? 'var(--warn-fill)' : 'var(--viz-1)';
  return (
    <div className="inline-flex min-w-[104px] flex-col items-end gap-1">
      <span className={cn('font-mono-tabular text-small whitespace-nowrap', tailToneClass(ms))}>
        {formatMs(ms)}
      </span>
      <span aria-hidden="true" className="block h-1.5 w-20 overflow-hidden rounded-full bg-well">
        <span
          className="block h-full rounded-full"
          style={{ width: `${pct}%`, backgroundColor: fill }}
        />
      </span>
    </div>
  );
}

/**
 * Per-model and per-client-app error rate and tail-latency breakdown table
 * so operators can rapidly isolate Google Vertex vs partner model outages or client-surface regressions.
 */
export function ReliabilityBreakdownCard({
  reliability,
  loading,
  error,
  onRetry,
  windowLabel,
  where,
}: {
  reliability: DeepDiveReliabilityResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  windowLabel: string;
  where: string;
}) {
  const [tab, setTab] = useState<BreakdownTab>('models');
  const [origin, setOrigin] = useState<ProviderOriginFilter>('all');
  const [sortKey, setSortKey] = useState<ReliabilitySortKey>('errors');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const targetPct = reliability?.sloTargetPct ?? 99.9;
  const allModels = reliability?.byModel ?? [];
  const allSurfaces = reliability?.bySurface ?? [];

  const hasVertex = allModels.some((m) => isVertexFirstPartyProvider(m.provider));
  const hasPartner = allModels.some((m) => !isVertexFirstPartyProvider(m.provider));

  const filteredModels = useMemo(() => {
    const base =
      origin === 'vertex'
        ? allModels.filter((m) => isVertexFirstPartyProvider(m.provider))
        : origin === 'partner'
          ? allModels.filter((m) => !isVertexFirstPartyProvider(m.provider))
          : allModels;
    return sortModelReliabilityRows(base, sortKey, sortDir);
  }, [allModels, origin, sortKey, sortDir]);

  const sortedSurfaces = useMemo(
    () => sortSurfaceReliabilityRows(allSurfaces, sortKey, sortDir),
    [allSurfaces, sortKey, sortDir],
  );

  const peakModelTail = useMemo(
    () => Math.max(0, ...filteredModels.map((m) => m.p99LatencyMs ?? m.p95LatencyMs ?? 0)),
    [filteredModels],
  );
  const peakSurfaceTail = useMemo(
    () => Math.max(0, ...sortedSurfaces.map((s) => s.p99LatencyMs ?? s.p95LatencyMs ?? 0)),
    [sortedSurfaces],
  );

  const toggleSort = (key: ReliabilitySortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'availability' ? 'asc' : 'desc');
    }
  };

  const finding = useMemo(() => {
    if (tab === 'surfaces') {
      if (allSurfaces.length === 0) return null;
      const degraded = [...allSurfaces]
        .filter((s) => s.availabilityPct < targetPct)
        .sort((a, b) => a.availabilityPct - b.availabilityPct)[0];
      if (degraded) {
        return `**${formatClientSurfaceLabel(degraded.clientSurface)}** is below the **${targetPct.toFixed(1)}%** target at **${formatAvailabilityPct(degraded.availabilityPct)}**.`;
      }
      const slowest = [...allSurfaces].sort((a, b) => (b.p99LatencyMs ?? 0) - (a.p99LatencyMs ?? 0))[0];
      return slowest && slowest.p99LatencyMs !== null
        ? `All client apps meet target; **${formatClientSurfaceLabel(slowest.clientSurface)}** has the longest tail at **${formatMs(slowest.p99LatencyMs)}** (slowest 1%).`
        : `All ${allSurfaces.length} active client apps meet the ${targetPct.toFixed(1)}% target.`;
    }
    if (allModels.length === 0) return null;
    const degraded = [...allModels]
      .filter((m) => m.availabilityPct < targetPct)
      .sort((a, b) => a.availabilityPct - b.availabilityPct)[0];
    if (degraded) {
      const originLabel = isVertexFirstPartyProvider(degraded.provider) ? 'Vertex AI' : 'partner';
      return `**${degraded.displayName || degraded.modelId}** (${originLabel}) is at **${formatAvailabilityPct(degraded.availabilityPct)}** with **${formatCount(degraded.error5xxCount)}** server errors.`;
    }
    const slowest = [...allModels].sort((a, b) => (b.p99LatencyMs ?? 0) - (a.p99LatencyMs ?? 0))[0];
    return slowest && slowest.p99LatencyMs !== null
      ? `Every active model meets target; **${slowest.displayName || slowest.modelId}** reaches **${formatMs(slowest.p99LatencyMs)}** in the slowest 1%.`
      : `All ${allModels.length} active models meet the ${targetPct.toFixed(1)}% target.`;
  }, [tab, allModels, allSurfaces, targetPct]);

  const anyBelowTarget =
    allModels.some((m) => m.availabilityPct < targetPct) ||
    allSurfaces.some((s) => s.availabilityPct < targetPct);

  const sortedFor = (key: ReliabilitySortKey) => (sortKey === key ? sortDir : null);

  return (
    <Card
      span={12}
      flush
      icon={ServerCrash}
      tone={anyBelowTarget ? 'warn' : 'blue'}
      title={`Errors & tail latency by model and client app${where}`}
      finding={!error ? finding : null}
      info={`Isolates availability, server and client errors, and slowest 1% response tails across individual models and client apps over ${windowLabel}.`}
      testId="health-reliability-breakdown-card"
      action={
        <div className="flex flex-wrap items-center gap-2">
          {tab === 'models' && hasVertex && hasPartner ? (
            <Segmented
              label="Filter model origin"
              testId="health-reliability-origin-filter"
              value={origin}
              onChange={setOrigin}
              options={[
                { id: 'all', label: 'All' },
                { id: 'vertex', label: 'Google Vertex' },
                { id: 'partner', label: 'Partner' },
              ]}
            />
          ) : null}
          <Segmented
            label="Reliability breakdown dimension"
            testId="health-reliability-tab"
            value={tab}
            onChange={setTab}
            options={[
              { id: 'models', label: 'By model', count: allModels.length },
              { id: 'surfaces', label: 'By client app', count: allSurfaces.length },
            ]}
          />
        </div>
      }
    >
      {error ? (
        <div className="p-[18px]">
          <LoadError what="Reliability breakdown" detail={error} onRetry={onRetry} />
        </div>
      ) : loading && !reliability ? (
        <div className="p-[18px]">
          <Skeleton className="h-[240px] w-full" />
        </div>
      ) : tab === 'models' ? (
        filteredModels.length === 0 ? (
          <div className="p-[18px]">
            <EmptyArt
              size="sm"
              title="No model telemetry in this window"
              detail="Per-model availability and tail latency appear once requests complete."
            />
          </div>
        ) : (
          <Table bare label="Reliability by model" minWidth={880} testId="health-reliability-models-table">
            <thead>
              <tr>
                <Th>Model</Th>
                <Th align="right" sorted={sortedFor('requests')} onSort={() => toggleSort('requests')}>
                  Requests
                </Th>
                <Th align="right" sorted={sortedFor('availability')} onSort={() => toggleSort('availability')}>
                  Availability
                </Th>
                <Th align="right" sorted={sortedFor('errors')} onSort={() => toggleSort('errors')}>
                  Errors
                </Th>
                <Th align="right" sorted={sortedFor('p50')} onSort={() => toggleSort('p50')}>
                  Typical
                </Th>
                <Th align="right" sorted={sortedFor('p95')} onSort={() => toggleSort('p95')}>
                  Slowest 5%
                </Th>
                <Th align="right" sorted={sortedFor('p99')} onSort={() => toggleSort('p99')}>
                  Slowest 1%
                </Th>
                <Th align="right">First response</Th>
              </tr>
            </thead>
            <tbody>
              {filteredModels.map((row) => {
                const isVertex = isVertexFirstPartyProvider(row.provider);
                const ttftMs = row.p95TtftMs ?? row.p50TtftMs;
                return (
                  <tr key={row.modelId} data-testid={`health-model-row-${row.modelId}`}>
                    <td>
                      <div className="flex items-center gap-2.5">
                        <VendorMark provider={row.provider} size={28} />
                        <div className="min-w-0">
                          <p className="truncate text-body font-semibold text-ink">
                            {row.displayName || row.modelId}
                          </p>
                          <p className="text-caption text-muted">
                            {formatProviderLabel(row.provider)} · {isVertex ? 'Vertex AI (1P)' : 'Partner model'}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="text-right font-mono-tabular text-small text-ink">
                      {formatCount(row.requestCount)}
                    </td>
                    <td className="text-right">
                      <Chip tone={availabilityTone(row.availabilityPct, targetPct)}>
                        {formatAvailabilityPct(row.availabilityPct)}
                      </Chip>
                    </td>
                    <td className="text-right font-mono-tabular text-small whitespace-nowrap">
                      {row.error5xxCount === 0 && row.error4xxCount === 0 ? (
                        <span className="text-muted">None</span>
                      ) : (
                        <span className="inline-flex flex-col items-end">
                          {row.error5xxCount > 0 ? (
                            <span className="font-semibold text-bad">
                              {formatCount(row.error5xxCount)} server
                            </span>
                          ) : null}
                          {row.error4xxCount > 0 ? (
                            <span className="text-caption text-muted">
                              {formatCount(row.error4xxCount)} client
                            </span>
                          ) : null}
                        </span>
                      )}
                    </td>
                    <td className="text-right font-mono-tabular text-small text-mid">
                      {row.p50LatencyMs !== null ? formatMs(row.p50LatencyMs) : '—'}
                    </td>
                    <td className="text-right font-mono-tabular text-small text-ink">
                      {row.p95LatencyMs !== null ? formatMs(row.p95LatencyMs) : '—'}
                    </td>
                    <td className="text-right">
                      <TailLatencyCell ms={row.p99LatencyMs} peakMs={peakModelTail} />
                    </td>
                    <td className="text-right font-mono-tabular text-small text-mid">
                      {ttftMs !== null ? formatMs(ttftMs) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )
      ) : sortedSurfaces.length === 0 ? (
        <div className="p-[18px]">
          <EmptyArt
            size="sm"
            title="No client-app telemetry in this window"
            detail="Per-app reliability and tail latency appear once editors or CLI agents send traffic."
          />
        </div>
      ) : (
        <Table bare label="Reliability by client app" minWidth={860} testId="health-reliability-surfaces-table">
          <thead>
            <tr>
              <Th>Client app</Th>
              <Th align="right">Users</Th>
              <Th align="right" sorted={sortedFor('requests')} onSort={() => toggleSort('requests')}>
                Requests
              </Th>
              <Th align="right" sorted={sortedFor('availability')} onSort={() => toggleSort('availability')}>
                Availability
              </Th>
              <Th align="right" sorted={sortedFor('errors')} onSort={() => toggleSort('errors')}>
                Error rate
              </Th>
              <Th align="right" sorted={sortedFor('p50')} onSort={() => toggleSort('p50')}>
                Typical
              </Th>
              <Th align="right" sorted={sortedFor('p95')} onSort={() => toggleSort('p95')}>
                Slowest 5%
              </Th>
              <Th align="right" sorted={sortedFor('p99')} onSort={() => toggleSort('p99')}>
                Slowest 1%
              </Th>
              <Th align="right">First response</Th>
            </tr>
          </thead>
          <tbody>
            {sortedSurfaces.map((row) => {
              const ttftMs = row.p95TtftMs ?? row.p50TtftMs;
              return (
                <tr key={row.clientSurface} data-testid={`health-surface-row-${row.clientSurface}`}>
                  <td className="text-body font-semibold text-ink">
                    {formatClientSurfaceLabel(row.clientSurface)}
                  </td>
                  <td className="text-right font-mono-tabular text-small text-mid">
                    {formatCount(row.uniqueUsers)}
                  </td>
                  <td className="text-right font-mono-tabular text-small text-ink">
                    {formatCount(row.requestCount)}
                  </td>
                  <td className="text-right">
                    <Chip tone={availabilityTone(row.availabilityPct, targetPct)}>
                      {formatAvailabilityPct(row.availabilityPct)}
                    </Chip>
                  </td>
                  <td
                    className={cn(
                      'text-right font-mono-tabular text-small',
                      row.errorRatePct > 1 ? 'font-semibold text-bad' : row.errorRatePct > 0 ? 'text-warn' : 'text-muted',
                    )}
                  >
                    {formatPercent(row.errorRatePct, 2)}
                  </td>
                  <td className="text-right font-mono-tabular text-small text-mid">
                    {row.p50LatencyMs !== null ? formatMs(row.p50LatencyMs) : '—'}
                  </td>
                  <td className="text-right font-mono-tabular text-small text-ink">
                    {row.p95LatencyMs !== null ? formatMs(row.p95LatencyMs) : '—'}
                  </td>
                  <td className="text-right">
                    <TailLatencyCell ms={row.p99LatencyMs} peakMs={peakSurfaceTail} />
                  </td>
                  <td className="text-right font-mono-tabular text-small text-mid">
                    {ttftMs !== null ? formatMs(ttftMs) : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
