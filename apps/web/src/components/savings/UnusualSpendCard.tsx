import { useCallback, useEffect, useState } from 'react';
import type { FinOpsAnomaly, FinOpsAnomalyStatus, FinOpsEfficiencyResponse } from '@agy/shared';
import { Activity, ArrowRight, RefreshCw } from 'lucide-react';
import { listFinOpsAnomalies, updateFinOpsAnomalyStatus } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatHumanDate, formatHumanDateTime } from '../finops/finopsFormat';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { formatMoney } from '../viz';

const PER_PAGE = 10;

const STATUS: Record<FinOpsAnomalyStatus, string> = {
  open: 'Open',
  acked: 'Acknowledged',
  resolved: 'Resolved',
  false_positive: 'Dismissed',
};

function when(anomaly: FinOpsAnomaly, timeZone?: string): string {
  if (anomaly.anomalyType === 'daily_spike') {
    try {
      const { date } = JSON.parse(anomaly.detailJson ?? '{}') as { date?: unknown };
      if (typeof date === 'string') return formatHumanDate(date, timeZone);
    } catch {
      // Fall back to the time it was found.
    }
  }
  return formatHumanDateTime(anomaly.detectedAt, timeZone);
}

/** What was spent next to what is usual there. */
function Compare({ observed, usual }: { observed: number; usual: number }) {
  const full = Math.max(observed, usual) || 1;
  const row = (label: string, value: number, color: string) => (
    <span className="grid grid-cols-[52px_1fr_auto] items-center gap-2.5">
      <span className="text-caption text-muted">{label}</span>
      <span className="h-2 overflow-hidden rounded-full bg-well">
        <span
          style={{ width: `${Math.max(value > 0 ? 1.5 : 0, (100 * value) / full)}%`, background: color }}
          className="anim-grow-x block h-full rounded-full"
        />
      </span>
      <span className="w-16 text-right font-mono-tabular text-small font-semibold text-ink">{formatMoney(value)}</span>
    </span>
  );
  return (
    <span className="grid w-full max-w-[420px] gap-1">
      {row('Observed', observed, 'var(--hot-fill)')}
      {row('Baseline', usual, 'var(--viz-0)')}
    </span>
  );
}

/** Days and hours with much more spend than usual, and what was decided about them. */
export function UnusualSpendCard({
  efficiency,
  span = 12,
  highlightedAnomalyId = null,
  highlightedAnomalyStatus = null,
  highlightSignal = 0,
  onAnomaliesChanged,
}: {
  efficiency: FinOpsEfficiencyResponse;
  span?: 6 | 12;
  highlightedAnomalyId?: string | null;
  highlightedAnomalyStatus?: FinOpsAnomalyStatus | null;
  highlightSignal?: number;
  onAnomaliesChanged?: () => void;
}) {
  const { role, refreshInbox } = useSession();
  const { pushToast } = useToast();
  const { scopeType, scopeId } = efficiency.scope;
  const canDecide = role === null || role === 'org_admin' || role === 'bu_admin';
  const canRunSweep = role === null || role === 'org_admin';

  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [items, setItems] = useState<FinOpsAnomaly[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const listKey = `${scopeType}:${scopeId}:${filter}`;
  const [paging, setPaging] = useState({ listKey, page: 1 });
  const page = paging.listKey === listKey ? paging.page : 1;

  const load = useCallback(
    async (evaluate = false, signal?: AbortSignal) => {
      if (evaluate) setChecking(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await listFinOpsAnomalies(
          { scopeType, scopeId, status: filter, evaluate, limit: PER_PAGE, offset: (page - 1) * PER_PAGE },
          { signal },
        );
        const found = res.anomalies ?? [];
        setItems(found);
        setTotal(res.total);
        if (found.length === 0 && page > 1) setPaging({ listKey, page: Math.max(1, Math.ceil(res.total / PER_PAGE)) });
        if (evaluate) {
          const fresh = res.newlyDetectedCount ?? res.newlyDetected ?? 0;
          pushToast({
            variant: fresh > 0 ? 'warning' : 'success',
            title: 'Anomaly check complete',
            description: fresh > 0 ? `Detected ${fresh} new spend ${fresh === 1 ? 'anomaly' : 'anomalies'}.` : 'No new spend anomalies detected.',
          });
          if (fresh > 0) {
            refreshInbox();
            onAnomaliesChanged?.();
          }
        }
      } catch (err) {
        if (signal?.aborted) return;
        const message = err instanceof Error ? err.message : 'Unable to load spend anomalies.';
        setError(message);
        if (evaluate) pushToast({ variant: 'error', title: 'Anomaly check failed', description: message });
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setChecking(false);
        }
      }
    },
    [scopeType, scopeId, filter, listKey, page, pushToast, refreshInbox, onAnomaliesChanged],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!highlightedAnomalyId) return;
    if (highlightedAnomalyStatus && highlightedAnomalyStatus !== 'open' && filter === 'open') {
      setFilter('all');
    }
    const frame = window.requestAnimationFrame(() => {
      const escapedId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(highlightedAnomalyId)
          : highlightedAnomalyId.replace(/["\\]/g, '\\$&');
      const target =
        document.querySelector(`[data-testid="anomaly-row-${escapedId}"]`) ??
        document.querySelector('[data-testid="savings-anomalies-section"]');
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [highlightedAnomalyId, highlightedAnomalyStatus, highlightSignal, filter, items.length]);

  async function decide(anomaly: FinOpsAnomaly, next: FinOpsAnomalyStatus) {
    setBusyId(anomaly.anomalyId);
    try {
      await updateFinOpsAnomalyStatus(anomaly.anomalyId, next);
      await load(false);
      refreshInbox();
      onAnomaliesChanged?.();
      pushToast({ variant: 'success', title: `Marked as ${STATUS[next].toLowerCase()}`, description: anomaly.scopeName });
    } catch (err) {
      pushToast({ variant: 'error', title: 'Status update failed', description: err instanceof Error ? err.message : 'Could not update this item.' });
    } finally {
      setBusyId((id) => (id === anomaly.anomalyId ? null : id));
    }
  }

  const actions: ReadonlyArray<{ id: string; label: string; next: FinOpsAnomalyStatus }> = [
    { id: 'ack', label: 'Acknowledge', next: 'acked' },
    { id: 'resolve', label: 'Resolve', next: 'resolved' },
    { id: 'fp', label: 'Dismiss', next: 'false_positive' },
  ];

  return (
    <Card
      flush={total > PER_PAGE}
      span={total > 0 ? 12 : span}
      wide
      icon={Activity}
      tone="warn"
      title="Spend anomalies"
      finding={total > 0 && !error ? `**${total}** ${filter === 'open' ? 'open' : 'total'}.` : null}
      info="Hourly or daily spend spikes significantly above baseline. Evaluated hourly."
      action={
        <span className="flex flex-wrap items-center gap-2.5">
          <Link to={{ page: 'inbox', params: { kind: 'spend' } }} className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap`}>
            Open in Inbox
            <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Link>
          <Segmented
            label="Filter spend anomalies"
            value={filter}
            onChange={setFilter}
            options={[
              { id: 'open', label: 'Open', testId: 'anomalies-filter-open' },
              { id: 'all', label: 'All', testId: 'anomalies-filter-all' },
            ]}
          />
          {canRunSweep ? (
            <button
              type="button"
              data-testid="btn-run-anomaly-check"
              disabled={checking}
              onClick={() => void load(true)}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
              {checking ? 'Checking…' : 'Run check'}
            </button>
          ) : null}
        </span>
      }
      testId="savings-anomalies-section"
    >
      {error ? (
        <LoadError what="Spend anomalies" detail={error} onRetry={() => void load(false)} />
      ) : loading && items.length === 0 ? (
        <Skeleton className="h-[180px] w-full" />
      ) : items.length === 0 ? (
        <EmptyArt size="sm" scene="done" title={filter === 'open' ? 'No open anomalies' : 'No anomalies detected'} detail="Spend remains within expected baseline." />
      ) : (
        <ul className={cn('divide-y divide-line', total > PER_PAGE ? 'border-t border-line px-[18px]' : '-my-3')}>
          {items.map((a) => {
            const isHighlighted = highlightedAnomalyId === a.anomalyId;
            return (
            <li
              key={a.anomalyId}
              data-testid={`anomaly-row-${a.anomalyId}`}
              data-highlighted={isHighlighted ? 'true' : undefined}
              className={cn(
                'flex flex-wrap items-center gap-x-6 gap-y-2.5 py-3 transition-colors',
                isHighlighted && '-mx-2.5 rounded-xl bg-accent-subtle px-2.5 ring-1 ring-inset ring-accent-border',
              )}
            >
              <div className="min-w-0 flex-[1_1_220px]">
                <p className="flex flex-wrap items-center gap-2 text-small font-semibold text-ink">
                  {a.scopeName}
                  <Chip tone={a.severity === 'critical' ? 'bad' : 'warn'}>{a.severity === 'critical' ? 'Critical' : 'Warning'}</Chip>
                  {a.status !== 'open' ? <Chip>{STATUS[a.status]}</Chip> : null}
                </p>
                <p className="mt-0.5 text-small text-mid">
                  {a.anomalyType === 'hourly_runaway' ? 'Hourly' : 'Daily'} · {when(a, efficiency.timezone)}
                  {a.baselineUsd > 0 ? ` · ${(a.observedUsd / a.baselineUsd).toFixed(1)}× baseline` : ''}
                </p>
              </div>
              <div className="flex flex-[1_1_300px]">
                <Compare observed={a.observedUsd} usual={a.baselineUsd} />
              </div>
              {canDecide && (a.status === 'open' || a.status === 'acked') ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {actions
                    .filter((x) => x.next !== 'acked' || a.status === 'open')
                    .map((x) => (
                      <button
                        key={x.id}
                        type="button"
                        data-testid={`anomaly-${x.id}-${a.anomalyId}`}
                        disabled={busyId === a.anomalyId}
                        onClick={() => void decide(a, x.next)}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        {x.label}
                      </button>
                    ))}
                </div>
              ) : null}
            </li>
            );
          })}
        </ul>
      )}
      {!error && total > PER_PAGE ? (
        <PaginationBar
          page={page}
          pageSize={PER_PAGE}
          total={total}
          totalPages={Math.ceil(total / PER_PAGE)}
          itemLabel="anomalies"
          onPageChange={(next) => setPaging({ listKey, page: next })}
        />
      ) : null}
    </Card>
  );
}
